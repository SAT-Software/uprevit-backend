import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import type { User } from '../../models/user';
import { getDb } from '../../utils/db';
import { getWorkspaceById, isWorkspaceUsageFrozen } from '../../utils/billing/enforcement';
import { logError } from '../../utils/logger';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { isWorkspaceAdmin, requireTenantContext } from '../../utils/tenantContext';
import { withTelemetry } from '../../utils/telemetry';
import { getLatestWorkspaceExport, startWorkspaceExport, WorkspaceExportConflict } from '../../utils/workspaceExport';

/**
 * Starts a full workspace export (POST) or returns the latest export with its progress and download link (GET). Admin only.
 * @param {APIGatewayProxyEvent} event - API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Export summary
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event);
		if (!tenantResult.ok) return tenantResult.response;
		const { context } = tenantResult;
		if (!isWorkspaceAdmin(context.cognitoGroups)) return ResponseWrapper.forbidden('Insufficient permissions');

		if (event.httpMethod === 'POST') {
			const workspace = await getWorkspaceById(context.workspaceId);
			if (!workspace || workspace.deletionJobId || isWorkspaceUsageFrozen(workspace)) {
				return ResponseWrapper.forbidden('Workspace exports are currently blocked');
			}
			const db = await getDb();
			const user = await db.collection<User>('users').findOne({ _id: context.userId, workspaceId: context.workspaceId }, { projection: { email: 1 } });
			await startWorkspaceExport({
				workspaceId: context.workspaceId,
				requestedBySub: context.cognitoSub,
				requestedByUserId: context.userId,
				requestedBy: 'workspace_admin',
				notifyEmail: user?.email,
			});
			return ResponseWrapper.accepted({
				message: 'Workspace export queued successfully',
				result: await getLatestWorkspaceExport(context.workspaceId, { withDownloads: false }),
			});
		}

		return ResponseWrapper.success({
			message: 'Workspace export retrieved successfully',
			result: await getLatestWorkspaceExport(context.workspaceId, { withDownloads: !context.paused }),
		});
	} catch (error) {
		if (error instanceof WorkspaceExportConflict) return ResponseWrapper.conflict(error.message);
		logError('Failed to handle workspace export', error);
		return ResponseWrapper.internalServerError('Failed to handle workspace export');
	}
});
