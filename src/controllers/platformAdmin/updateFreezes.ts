import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import { Workspace } from '../../models/workspace';
import { getDb } from '../../utils/db';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requirePlatformOperator } from '../../utils/platformAdminContext';
import { recordPlatformAuditEvent } from '../../utils/platformAuditLog';
import { serializeWorkspaceFreezes } from '../../utils/billing/serializers';
import { withTelemetry } from '../../utils/telemetry';

type FreezeInput = {
	usageFreezeEnabled?: boolean;
	accessFreezeEnabled?: boolean;
	endedAt?: string | null;
};

/**
 * Updates workspace usage and access freeze flags and the date the workspace contract ended.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Updated workspace freeze state payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const operatorResult = await requirePlatformOperator(event);
		if (!operatorResult.ok) return operatorResult.response;
		if (!['owner', 'operator'].includes(operatorResult.context.operator.role)) return ResponseWrapper.forbidden('Read-only access');

		const workspaceId = event.pathParameters?.workspaceId;
		if (!workspaceId || !ObjectId.isValid(workspaceId)) {
			return ResponseWrapper.badRequest('workspaceId must be a valid ObjectId');
		}

		if (!event.body) return ResponseWrapper.badRequest('Request body is required');

		let input: FreezeInput;
		try {
			input = JSON.parse(event.body);
		} catch {
			return ResponseWrapper.badRequest('Invalid JSON in request body');
		}

		if (
			typeof input.usageFreezeEnabled !== 'boolean' &&
			typeof input.accessFreezeEnabled !== 'boolean' &&
			input.endedAt === undefined
		) {
			return ResponseWrapper.badRequest('At least one freeze flag or endedAt is required');
		}

		const endedAt = typeof input.endedAt === 'string' ? new Date(input.endedAt) : null;
		if (input.endedAt !== undefined && input.endedAt !== null && (!endedAt || Number.isNaN(endedAt.getTime()))) {
			return ResponseWrapper.badRequest('endedAt must be a valid date or null');
		}

		const workspaceObjectId = new ObjectId(workspaceId);
		const db = await getDb();
		const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceObjectId });
		if (!workspace) return ResponseWrapper.notFound('Workspace not found');

		const now = new Date();
		const { operator } = operatorResult.context;
		const updates: Record<string, unknown> = {};
		const unsets: Record<string, ''> = {};

		if (typeof input.usageFreezeEnabled === 'boolean') {
			updates.workspaceUsageFreeze = {
				enabled: input.usageFreezeEnabled,
				updatedAt: now,
				updatedByPlatformAdminId: operator._id,
			};
		}
		if (typeof input.accessFreezeEnabled === 'boolean') {
			updates.workspaceAccessFreeze = {
				enabled: input.accessFreezeEnabled,
				updatedAt: now,
				updatedByPlatformAdminId: operator._id,
			};
		}

		if (endedAt) updates.endedAt = endedAt;
		if (input.endedAt === null) unsets.endedAt = '';
		if (input.endedAt !== undefined && endedAt?.getTime() !== workspace.endedAt?.getTime()) {
			updates.contractUpdatedAt = now;
			unsets.contractEndSource = '';
			unsets['offboarding.earlyRequest'] = '';
			updates['offboarding.revision'] = new ObjectId();
		}

		const updated = await db.collection<Workspace>('workspaces').findOneAndUpdate(
			{ _id: workspaceObjectId, deletionJobId: { $exists: false } },
			{ ...(Object.keys(updates).length ? { $set: updates } : {}), ...(Object.keys(unsets).length ? { $unset: unsets } : {}) },
			{ returnDocument: 'after' },
		);

		if (!updated) return ResponseWrapper.conflict('Deletion is already in progress');

		const { auth } = operatorResult.context;
		await recordPlatformAuditEvent({
			action: 'workspace.freeze.update',
			targetType: 'workspace',
			workspaceId: workspaceObjectId,
			entityId: workspaceObjectId.toString(),
			summary: `Updated workspace freezes for ${workspace.workspaceName}`,
			changes: [
				...Object.entries(updates).map(([path, value]) => ({ path, to: value })),
				...Object.keys(unsets).map((path) => ({ path, to: null })),
			],
			auth: auth.payload,
			operator,
			event,
			source: 'platform-admin-portal',
		});

		return ResponseWrapper.success({
			message: 'Workspace freezes updated',
			data: serializeWorkspaceFreezes(updated),
		});
	} catch (error) {
		logError('Platform admin update freezes failed', error);
		return ResponseWrapper.internalServerError('Failed to update workspace freezes');
	}
});
