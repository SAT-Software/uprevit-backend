import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getDb } from '../../utils/db';
import type { ExcelData, LabelTags, Product, SymbolsGraphics, ProductInformation, ComplianceInformation, LabelComponents, ProductData, LanguagesInformation, ProductTeamMember } from '../../models/product';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { validateAllObjectIds, validateEnum } from '../../utils/validationUtils';
import { requireTenantContext, tenantObjectIdFilter } from '../../utils/tenantContext';
import { buildLegacyAuditLookupStage } from '../../utils/auditLogV2Aggregation';
import { getProductCapabilities, productTeamLookupStages, signProductTeamAvatars } from '../../utils/productAccess';
import { addProductReleaseInfo } from '../../utils/productLifecycle';
import {
	createPresignedGetUrlMap,
	createStandardSymbolPresignedGetUrlMap,
	enrichItemsWithSignedUrls,
	type TenantUploadSigningOptions,
} from '../../utils/s3-storage';
import { withTelemetry } from '../../utils/telemetry';

const enrichLabelComponentsWithSignedUrls = async (
	labelComponents: LabelComponents['data'],
	signingOptions: TenantUploadSigningOptions,
): Promise<LabelComponents['data']> => {
	return enrichItemsWithSignedUrls({
		items: labelComponents,
		signingOptions,
		getKey: (item) => item.key,
		setSignedUrl: (item, signedUrl) => ({
			...item,
			image: signedUrl,
		}),
	});
};

const enrichSymbolsGraphicsWithSignedUrls = async (
	symbolsGraphics: SymbolsGraphics['data'],
	signingOptions: TenantUploadSigningOptions,
): Promise<SymbolsGraphics['data']> => {
	if (!symbolsGraphics.length) return symbolsGraphics;

	const isStandardSymbol = (item: SymbolsGraphics['data'][number]) =>
		Boolean(item.standard_symbol_id || item.standard_ref_number);
	const uploadKeys = symbolsGraphics
		.filter((item) => !isStandardSymbol(item))
		.map((item) => item.key || (item.image?.startsWith('uploads/') ? item.image : undefined))
		.filter((key): key is string => Boolean(key));
	const standardSymbolKeys = symbolsGraphics
		.filter(isStandardSymbol)
		.map((item) => item.key)
		.filter((key): key is string => Boolean(key));

	const [uploadUrlMap, standardSymbolUrlMap] = await Promise.all([
		createPresignedGetUrlMap(uploadKeys, signingOptions),
		createStandardSymbolPresignedGetUrlMap(standardSymbolKeys),
	]);

	return symbolsGraphics.map((item) => {
		const key = item.key || (item.image?.startsWith('uploads/') ? item.image : undefined);
		if (!key) return item;

		const signedUrl = isStandardSymbol(item)
			? standardSymbolUrlMap.get(key)
			: uploadUrlMap.get(key);

		if (!signedUrl) return item;

		return {
			...item,
			image: signedUrl,
		};
	});
};

const enrichLabelTagsWithSignedUrls = async (
	labelTags: LabelTags['data'],
	signingOptions: TenantUploadSigningOptions,
): Promise<LabelTags['data']> => {
	const withImageUrls = await enrichItemsWithSignedUrls({
		items: labelTags,
		signingOptions,
		getKey: (item) => item.key,
		setSignedUrl: (item, signedUrl) => ({
			...item,
			image: signedUrl,
		}),
	});

	return enrichItemsWithSignedUrls({
		items: withImageUrls,
		signingOptions,
		getKey: (item) => item.tagged_image_key,
		setSignedUrl: (item, signedUrl) => ({
			...item,
			tagged_image: signedUrl,
		}),
	});
};

/**
 * Get product data
 * @param {APIGatewayProxyEvent} event - API Gateway Lambda Proxy Input Format
 * @return {Promise<APIGatewayProxyResult>} API Gateway Lambda Proxy Output Format
 */

export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event);
		if (!tenantResult.ok) return tenantResult.response;

		const { context } = tenantResult;

		const productId = event.queryStringParameters?.id;
		const tab = event.queryStringParameters?.tab;

		if (!productId) {
			return ResponseWrapper.badRequest("Product id - 'id' is required in query parameters");
		}

		if (!tab) {
			return ResponseWrapper.badRequest("Product data tab - 'tab' is required in query parameters");
		}

		const validationResult = validateAllObjectIds({
			'_id': productId,
		});

		if (validationResult) {
			return validationResult;
		}

		const enumValidation = validateEnum([
			'product-information',
			'compliance-information',
			'languages-information',
			'label-components',
			'symbols-graphics',
			'product-specifications',
			'operational-parameters',
			'label-tags',
			'all-tabs',
		], tab);
				
		if(enumValidation) {
			return enumValidation;
		}

		const db = await getDb();

		const includeAllWorkbooks = tab === 'all-tabs' && event.queryStringParameters?.workbooks !== 'false';
		const workbookProjection = {
			...(!includeAllWorkbooks && tab !== 'product-specifications' && { 'product_data.data.workbook_data': 0 }),
			...(!includeAllWorkbooks && tab !== 'operational-parameters' && { 'operational_parameters.data.workbook_data': 0 }),
		};

		const pipeline = [
			{ $match: tenantObjectIdFilter(productId, context.workspaceId) },
			...(Object.keys(workbookProjection).length ? [{ $project: workbookProjection }] : []),
			buildLegacyAuditLookupStage({
				scopeType: 'product',
				updateActions: ['update', 'submit', 'delete', 'move', 'link', 'unlink', 'restore'],
			}),
			...productTeamLookupStages,
		];

		const [foundProduct] = await db.collection<Product>('products').aggregate(pipeline).toArray();

		if (!foundProduct) {
			return ResponseWrapper.notFound('Product not found');
		}

		const auditLogs = foundProduct.auditLogs || [];
		const shouldEnrichLabelComponents = tab === 'all-tabs' || tab === 'label-components';
		const shouldEnrichSymbolsGraphics = tab === 'all-tabs' || tab === 'symbols-graphics';
		const shouldEnrichLabelTags = tab === 'all-tabs' || tab === 'label-tags';
		const signingOptions: TenantUploadSigningOptions = {
			workspaceId: context.workspaceId,
			pendingOwnerId: context.cognitoSub,
		};
		const [product] = await signProductTeamAvatars(
			await addProductReleaseInfo(db, context.workspaceId, [foundProduct as Product & {
				auditLogs: any[];
				owner: ProductTeamMember | null;
				contributors: ProductTeamMember[];
			}]),
			signingOptions,
		);

		const labelComponentsData = shouldEnrichLabelComponents
			? await enrichLabelComponentsWithSignedUrls(product.label_components.data, signingOptions)
			: product.label_components.data;
		const symbolsGraphicsData = shouldEnrichSymbolsGraphics
			? await enrichSymbolsGraphicsWithSignedUrls(product.symbols_graphics.data, signingOptions)
			: product.symbols_graphics.data;
		const labelTagsData = shouldEnrichLabelTags
			? await enrichLabelTagsWithSignedUrls(product.label_tags.data, signingOptions)
			: product.label_tags.data;

		// Create product_data object once - reused across all tabs
		const productData: ProductData = {
			data: {
				_id: product._id,
				workspace_id: product.workspace_id,
				project_id: product.project_id,
				department_id: product.department_id,
				product_plan_number: product.product_plan_number,
				product_name: product.product_name,
				product_description: product.product_description,
				version: product.version,
				product_lineage_id: product.product_lineage_id ?? product._id,
				is_latest: product.is_latest,
				parent_id: product.parent_id,
				target_date: product.target_date ?? null,
				actual_completion_date: product.actual_completion_date ?? null,
				status: product.status,
				stage: product.stage ?? null,
				complete_count: product.complete_count,
				owner_user_id: product.owner_user_id,
				contributor_user_ids: product.contributor_user_ids ?? [],
				owner: product.owner,
				contributors: product.contributors,
				is_archived: product.is_archived ?? false,
				active_workflow: product.active_workflow,
				released_version: product.released_version,
				capabilities: getProductCapabilities(context, product),
			}
		};

		if (tab === 'all-tabs') {
			const allTabsData = {
				product_information: {
					product_data: productData,
					data: product.product_information.data,
					custom_fields: product.product_information.custom_fields,
					tab_completed: product.product_information.tab_completed,
				},
				compliance_information: {
					product_data: productData,
					data: product.compliance_information.data,
					tab_completed: product.compliance_information.tab_completed,
				},
				languages_information: {
					product_data: productData,
					data: product.languages_information?.data || [],
				},
				label_components: {
					product_data: productData,
					data: labelComponentsData,
					tab_completed: product.label_components.tab_completed,
				},
				symbols_graphics: {
					product_data: productData,
					data: symbolsGraphicsData,
					tab_completed: product.symbols_graphics.tab_completed,
				},
				product_data: {
					product_data: productData,
					data: {
						_id: product.product_data.data._id,
						workbook_data: product.product_data.data.workbook_data,
					},
					tab_completed: product.product_data.tab_completed,
				},
				operational_parameters: {
					product_data: productData,
					data: {
						_id: product.operational_parameters.data._id,
						workbook_data: product.operational_parameters.data.workbook_data,
					},
					tab_completed: product.operational_parameters.tab_completed,
				},
				label_tags: {
					product_data: productData,
					data: labelTagsData,
					tab_completed: product.label_tags.tab_completed,
				},
			};

			return ResponseWrapper.success({
				message: 'Product data fetched successfully',
				result: {
					tab: tab,
					data: { ...allTabsData, auditLogs },
				},
			});
		}

		let tabData: ProductInformation | ComplianceInformation | LanguagesInformation | LabelComponents | SymbolsGraphics | ExcelData | LabelTags;

		switch (tab) {
		case 'product-information':
			tabData = {
				product_data: productData,
				data: product.product_information.data,
				custom_fields: product.product_information.custom_fields,
				tab_completed: product.product_information.tab_completed,
			};
			break;

		case 'compliance-information':
			tabData = {
				product_data: productData,
				data: product.compliance_information.data,
				tab_completed: product.compliance_information.tab_completed,
			};
			break;

		case 'languages-information':
			tabData = {
				product_data: productData,
				data: product.languages_information?.data || [],
			};
			break;

		case 'label-components':
			tabData = {
				product_data: productData,
				data: labelComponentsData,
				tab_completed: product.label_components.tab_completed,
			};
			break;

		case 'symbols-graphics':
			tabData = {
				product_data: productData,
				data: symbolsGraphicsData,
				tab_completed: product.symbols_graphics.tab_completed,
			};
			break;

		case 'product-specifications':
			tabData = {
				product_data: productData,
				data: {
					_id: product.product_data.data._id,
					workbook_data: product.product_data.data.workbook_data,
				},
				tab_completed: product.product_data.tab_completed,
			};
			break;

		case 'operational-parameters':
			tabData = {
				product_data: productData,
				data: {
					_id: product.operational_parameters.data._id,
					workbook_data: product.operational_parameters.data.workbook_data,
				},
				tab_completed: product.operational_parameters.tab_completed,
			};
			break;

		case 'label-tags':
			tabData = {
				product_data: productData,
				data: labelTagsData,
				tab_completed: product.label_tags.tab_completed,
			};
			break;

		default:
			return ResponseWrapper.badRequest(`Unknown tab: ${tab}`);
		}

		return ResponseWrapper.success({
			message: 'Product data fetched successfully',
			result: {
				tab: tab,
				data: { ...tabData, auditLogs },
			},
		});
	} catch (err) {
		if (err instanceof Error && err.message.includes('Missing required environment variable')) {
			logError('S3 configuration issue while signing product asset URLs', err);
		} else {
			logError('Get product data handler failed', err);
		}
		return ResponseWrapper.internalServerError('Failed to get product data');
	}
});
