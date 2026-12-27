import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ANALYTICS_METRICS, AnalyticsMetric, buildDrillDownMatch, parseAnalyticsFilters } from '../../utils/analytics';
import { getDb } from '../../utils/db';
import { buildListFiltersMatch, ListFilterField, parseListQuery } from '../../utils/listQuery';
import { logError } from '../../utils/logger';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { requireTenantContext } from '../../utils/tenantContext';
import { withTelemetry } from '../../utils/telemetry';

const UNPAGED_LIMIT = 500;

const FILTER_FIELDS: Record<string, ListFilterField> = {
	product_name: { path: 'product_name', type: 'text' },
	product_plan_number: { path: 'product_plan_number', type: 'text' },
	project_name: { path: 'project_name', type: 'text' },
	department_name: { path: 'department_name', type: 'text' },
	status: { path: 'status', type: 'text' },
	stage: { path: 'stage.name', type: 'text' },
	version: { path: 'version', type: 'number' },
	target_date: { path: 'target_on', type: 'date' },
	released_at: { path: 'released_at', type: 'date' },
};

const SORT_FIELDS = Object.keys(FILTER_FIELDS);
const JOINED_FIELDS = ['project_name', 'department_name'];

/**
 * API endpoint to list the products behind an analytics chart segment.
 *
 * @param {APIGatewayProxyEvent} event - API Gateway Lambda Proxy Input Format
 * @return {Promise<APIGatewayProxyResult>} A page of product summaries matching the requested metric and value
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event);
		if (!tenantResult.ok) return tenantResult.response;

		const query = event.queryStringParameters;
		const parsed = parseAnalyticsFilters(tenantResult.context.workspaceId, query);
		if ('error' in parsed) return ResponseWrapper.badRequest(parsed.error);

		const metric = query?.metric as AnalyticsMetric;
		if (!ANALYTICS_METRICS.includes(metric)) return ResponseWrapper.badRequest('Invalid metric');

		const listQuery = parseListQuery({ query, allowedSortFields: SORT_FIELDS, defaultSort: 'product_name' });
		if (listQuery.error) return listQuery.error;
		const { page, skip, sort, order, filters } = listQuery.value!;
		const limit = query?.page || query?.limit ? listQuery.value!.limit : UNPAGED_LIMIT;

		const filtersMatch = buildListFiltersMatch(filters, FILTER_FIELDS);
		if (filtersMatch.error) return filtersMatch.error;

		const db = await getDb();
		const match = await buildDrillDownMatch(db, parsed.filters, metric, query?.value);
		if (!match) return ResponseWrapper.badRequest('Invalid value');

		const sortPath = FILTER_FIELDS[sort]?.path ?? sort;
		const needsJoin = [sort, ...filters.map((filter) => filter.field)].some((field) => JOINED_FIELDS.includes(field));
		const joinStages = [
			{ $lookup: { from: 'departments', localField: 'department_id', foreignField: '_id', as: 'department' } },
			{ $lookup: { from: 'projects', localField: 'project_id', foreignField: '_id', as: 'project' } },
			{
				$addFields: {
					department_name: { $arrayElemAt: ['$department.department_name', 0] },
					project_name: { $arrayElemAt: ['$project.project_name', 0] },
				},
			},
		];
		const [result] = await db
			.collection('products')
			.aggregate([
				{ $match: { ...match, workspace_id: parsed.filters.workspaceId } },
				{
					$project: {
						product_name: 1,
						product_plan_number: 1,
						status: 1,
						stage: 1,
						version: 1,
						is_latest: 1,
						target_date: 1,
						released_at: 1,
						complete_count: 1,
						department_id: 1,
						project_id: 1,
						target_on: { $convert: { input: '$target_date', to: 'date', onError: null, onNull: null } },
					},
				},
				...(needsJoin ? joinStages : []),
				...(filtersMatch.match ? [{ $match: filtersMatch.match }] : []),
				{
					$facet: {
						rows: [
							{ $sort: { [sortPath]: order === 'desc' ? -1 : 1, _id: 1 } },
							{ $skip: skip },
							{ $limit: limit },
							...(needsJoin ? [] : joinStages),
							{ $project: { target_on: 0, department: 0, project: 0 } },
						],
						total: [{ $count: 'count' }],
					},
				},
			])
			.toArray();
		const products = result?.rows ?? [];
		const totalCount = result?.total?.[0]?.count ?? 0;
		const totalPages = Math.ceil(totalCount / limit);

		return ResponseWrapper.success({
			message: 'Analytics products retrieved successfully',
			data: products,
			pagination: {
				currentPage: page,
				totalPages,
				totalCount,
				limit,
				hasNextPage: page < totalPages,
				hasPrevPage: page > 1,
			},
		});
	} catch (err) {
		logError('Get analytics products handler failed', err);
		return ResponseWrapper.internalServerError('Failed to get analytics products');
	}
});
