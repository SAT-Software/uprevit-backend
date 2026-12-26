import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { canManageBilling, requireTenantContext } from '../../utils/tenantContext';
import { getWorkspaceById } from '../../utils/billing/enforcement';
import { parseCancellationInput, runCancellationAction } from '../../utils/billing/cancellation';
import { PauseConflictError } from '../../utils/billing/pause';
import { serializeWorkspaceCancellation } from '../../utils/billing/serializers';
import { ChargebeeRequestError } from '../../utils/billing/chargebeeClient';
import { recordAuditEvent } from '../../utils/auditLogV2';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Returns when the subscription ends, and lets workspace admins cancel it at the end of the paid month or keep it.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Subscription cancellation payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event, { allowAccessFrozen: true });
		if (!tenantResult.ok) return tenantResult.response;

		const { context, auth } = tenantResult;
		if (event.httpMethod === 'GET') {
			if (!canManageBilling(context)) return ResponseWrapper.forbidden('Insufficient permissions');
			const workspace = await getWorkspaceById(context.workspaceId);
			return ResponseWrapper.success({ data: {
				cancellation: workspace ? serializeWorkspaceCancellation(workspace) : null,
				canManage: context.userType === 'admin',
			} });
		}

		if (context.userType !== 'admin') return ResponseWrapper.forbidden('Only workspace admins can cancel or keep the subscription');
		const input = parseCancellationInput(event.body);
		if (!input) return ResponseWrapper.badRequest("action must be 'keep', or 'cancel' with the endsAt date");

		const { changed, cancellation } = await runCancellationAction(
			context.workspaceId, input, { kind: 'workspace_admin', id: context.userId },
		);
		if (changed) {
			await recordAuditEvent({
				workspaceId: context.workspaceId.toString(),
				scope: { type: 'workspace', id: context.workspaceId.toString() },
				entity: { type: 'workspace', id: context.workspaceId.toString() },
				action: 'update',
				eventKey: input.action === 'cancel' ? 'workspace.subscription.cancelled' : 'workspace.subscription.kept',
				visibility: 'admin',
				where: { module: 'workspace' },
				auth: auth.payload,
				changes: [{ path: 'subscription_ends_at', to: input.action === 'cancel' ? input.endsAt.toISOString() : null }],
			});
		}
		return ResponseWrapper.success({ data: { cancellation } });
	} catch (error) {
		if (error instanceof PauseConflictError) return ResponseWrapper.conflict(error.message);
		if (error instanceof ChargebeeRequestError && [400, 404, 409, 422].includes(error.status)) {
			logError('Subscription cancellation rejected by Chargebee', error);
			return ResponseWrapper.conflict('Billing could not apply this change. Contact Uprevit support.');
		}
		logError('Subscription cancellation failed', error);
		return ResponseWrapper.internalServerError('Failed to update the subscription');
	}
});
