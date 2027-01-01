import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requireTenantContext } from '../../utils/tenantContext';
import { getBillingAccountByWorkspaceId } from '../../utils/billing/billingAccounts';
import { buildChargebeeBillingDetail } from '../../utils/billing/chargebeeBillingDetail';
import { parseListQuery } from '../../utils/listQuery';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Returns mirrored Chargebee profile and on-demand invoices for the Billing tab.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Chargebee billing payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event, { allowAccessFrozen: true });
		if (!tenantResult.ok) return tenantResult.response;

		const { context } = tenantResult;
		if (!context.isManager) {
			return ResponseWrapper.forbidden('Insufficient permissions');
		}

		const account = await getBillingAccountByWorkspaceId(context.workspaceId);
		if (!account) {
			return ResponseWrapper.notFound('Billing account not found');
		}

		const hasPaginationParams =
			event.queryStringParameters?.page !== undefined ||
			event.queryStringParameters?.limit !== undefined;
		let invoicePage = 1;
		let invoiceLimit = 10;

		if (hasPaginationParams) {
			const listQueryResult = parseListQuery({
				query: {
					page: event.queryStringParameters?.page,
					limit: event.queryStringParameters?.limit,
				},
				allowedSortFields: ['date'],
				defaultSort: 'date',
				defaultOrder: 'desc',
			});
			if (listQueryResult.error) return listQueryResult.error;

			invoicePage = listQueryResult.value!.page;
			invoiceLimit = listQueryResult.value!.limit;
		}

		const detail = await buildChargebeeBillingDetail(
			account,
			hasPaginationParams
				? { invoicePage, invoiceLimit }
				: { paginate: false },
		);

		return ResponseWrapper.success({
			message: 'Chargebee billing retrieved',
			data: detail,
		});
	} catch (error) {
		logError('Get billing chargebee failed', error);
		return ResponseWrapper.internalServerError('Failed to load billing information');
	}
});
