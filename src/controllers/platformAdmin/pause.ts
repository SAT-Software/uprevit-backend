import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requirePlatformOperator } from '../../utils/platformAdminContext';
import { recordPlatformAuditEvent } from '../../utils/platformAuditLog';
import { PauseConflictError, parsePauseAction, runWorkspacePauseAction } from '../../utils/billing/pause';
import { ChargebeeRequestError } from '../../utils/billing/chargebeeClient';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Lets platform operators request, cancel, preview and resume a workspace pause.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Workspace pause payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const operatorResult = await requirePlatformOperator(event);
		if (!operatorResult.ok) return operatorResult.response;
		const { operator, auth } = operatorResult.context;
		if (!['owner', 'operator'].includes(operator.role)) return ResponseWrapper.forbidden('Read-only access');

		const workspaceId = event.pathParameters?.workspaceId;
		if (!workspaceId || !ObjectId.isValid(workspaceId)) {
			return ResponseWrapper.badRequest('workspaceId must be a valid ObjectId');
		}
		const input = parsePauseAction(event.body);
		if (!input) return ResponseWrapper.badRequest("action must be 'request', 'cancel', 'preview' or 'resume'");

		const workspaceObjectId = new ObjectId(workspaceId);
		const data = await runWorkspacePauseAction(workspaceObjectId, input, { kind: 'platform_admin', id: operator._id as ObjectId });
		if (input.action !== 'preview') {
			await recordPlatformAuditEvent({
				action: 'workspace.pause.update',
				targetType: 'workspace',
				workspaceId: workspaceObjectId,
				entityId: workspaceId,
				summary: `Workspace pause: ${input.action}`,
				changes: [{ path: 'pause', to: input.action }],
				auth: auth.payload,
				operator,
				event,
				source: 'platform-admin-portal',
			});
		}
		return ResponseWrapper.success({ data });
	} catch (error) {
		if (error instanceof PauseConflictError) return ResponseWrapper.conflict(error.message);
		if (error instanceof ChargebeeRequestError && [400, 404, 409, 422].includes(error.status)) {
			logError('Platform admin pause rejected by Chargebee', error);
			return ResponseWrapper.conflict('Chargebee could not apply this change. Check the subscription before trying again.');
		}
		logError('Platform admin pause failed', error);
		return ResponseWrapper.internalServerError('Failed to update workspace pause');
	}
});
