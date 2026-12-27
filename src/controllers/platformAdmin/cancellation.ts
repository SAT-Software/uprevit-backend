import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requirePlatformOperator } from '../../utils/platformAdminContext';
import { recordPlatformAuditEvent } from '../../utils/platformAuditLog';
import { parseCancellationInput, runCancellationAction } from '../../utils/billing/cancellation';
import { PauseConflictError } from '../../utils/billing/pause';
import { ChargebeeRequestError } from '../../utils/billing/chargebeeClient';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Lets platform operators cancel a workspace subscription at the end of the paid month, or keep it.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Subscription cancellation payload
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
		const input = parseCancellationInput(event.body);
		if (!input) return ResponseWrapper.badRequest("action must be 'keep', or 'cancel' with the endsAt date");

		const workspaceObjectId = new ObjectId(workspaceId);
		const { changed, cancellation } = await runCancellationAction(
			workspaceObjectId, input, { kind: 'platform_admin', id: operator._id as ObjectId },
		);
		if (changed) {
			await recordPlatformAuditEvent({
				action: 'workspace.subscription.update',
				targetType: 'workspace',
				workspaceId: workspaceObjectId,
				entityId: workspaceId,
				summary: input.action === 'cancel' ? 'Cancelled the workspace subscription' : 'Kept the workspace subscription',
				changes: [{ path: 'subscriptionEndsAt', to: input.action === 'cancel' ? input.endsAt : null }],
				auth: auth.payload,
				operator,
				event,
				source: 'platform-admin-portal',
			});
		}
		return ResponseWrapper.success({ data: { cancellation } });
	} catch (error) {
		if (error instanceof PauseConflictError) return ResponseWrapper.conflict(error.message);
		if (error instanceof ChargebeeRequestError && [400, 404, 409, 422].includes(error.status)) {
			logError('Platform admin cancellation rejected by Chargebee', error);
			return ResponseWrapper.conflict('Chargebee could not apply this change. Check the subscription before trying again.');
		}
		logError('Platform admin cancellation failed', error);
		return ResponseWrapper.internalServerError('Failed to update the subscription');
	}
});
