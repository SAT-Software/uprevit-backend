import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requireTenantContext } from '../../utils/tenantContext';
import { getWorkspaceById } from '../../utils/billing/enforcement';
import {
	PauseConflictError,
	parsePauseAction,
	runWorkspacePauseAction,
} from '../../utils/billing/pause';
import { serializeWorkspacePause } from '../../utils/billing/serializers';
import { ChargebeeRequestError } from '../../utils/billing/chargebeeClient';
import { recordAuditEvent } from '../../utils/auditLogV2';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Returns or changes the workspace pause: workspace admins can request, cancel, preview and resume it.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Workspace pause payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event, { allowAccessFrozen: true });
		if (!tenantResult.ok) return tenantResult.response;

		const { context, auth } = tenantResult;
		if (event.httpMethod === 'GET') {
			const workspace = await getWorkspaceById(context.workspaceId);
			return ResponseWrapper.success({ data: {
				pause: workspace ? serializeWorkspacePause(workspace) : null,
				canManage: context.userType === 'admin',
			} });
		}

		if (context.userType !== 'admin') return ResponseWrapper.forbidden('Only workspace admins can pause or resume');
		const input = parsePauseAction(event.body);
		if (!input) return ResponseWrapper.badRequest("action must be 'request', 'cancel', 'preview' or 'resume'");

		const data = await runWorkspacePauseAction(context.workspaceId, input, { kind: 'workspace_admin', id: context.userId });
		if (input.action !== 'preview') {
			await recordAuditEvent({
				workspaceId: context.workspaceId.toString(),
				scope: { type: 'workspace', id: context.workspaceId.toString() },
				entity: { type: 'workspace', id: context.workspaceId.toString() },
				action: 'update',
				eventKey: 'workspace.updated',
				visibility: 'admin',
				where: { module: 'workspace' },
				auth: auth.payload,
				changes: [{
					path: 'pause',
					from: input.action === 'request' ? null : input.action === 'cancel' ? 'scheduled' : 'paused',
					to: data.pause?.status ?? null,
				}],
			});
		}
		return ResponseWrapper.success({ data });
	} catch (error) {
		if (error instanceof PauseConflictError) return ResponseWrapper.conflict(error.message);
		if (error instanceof ChargebeeRequestError && [400, 404, 409, 422].includes(error.status)) {
			logError('Workspace pause rejected by Chargebee', error);
			return ResponseWrapper.conflict('Billing could not apply this change. Contact Uprevit support.');
		}
		logError('Workspace pause failed', error);
		return ResponseWrapper.internalServerError('Failed to update workspace pause');
	}
});
