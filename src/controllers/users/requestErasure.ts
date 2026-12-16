import { APIGatewayProxyEvent } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import type { User } from '../../models/user';
import { getDb } from '../../utils/db';
import { logError } from '../../utils/logger';
import { memberDigest, submitJob } from '../../utils/offboarding';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { withTelemetry } from '../../utils/telemetry';
import { isWorkspaceAdmin, requireTenantContext } from '../../utils/tenantContext';

export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent) => {
	try {
		const result = await requireTenantContext(event);
		if (!result.ok) return result.response;
		const { workspaceId, userId, cognitoGroups, userType } = result.context;
		if (userType !== 'admin' || !isWorkspaceAdmin(cognitoGroups)) return ResponseWrapper.forbidden('Admin access required');
		const id = event.pathParameters?.id;
		if (!id || !ObjectId.isValid(id) || userId.equals(id)) return ResponseWrapper.badRequest('Select a removed member');
		const body = JSON.parse(event.body || '{}');
		const db = await getDb();
		const memberId = new ObjectId(id);
		const user = await db.collection<User>('users').findOne({ workspaceId, _id: memberId, status: 'inactive' });
		if (!user?.removedAt || !user.name?.trim() || !user.email?.trim() || typeof body?.name !== 'string' || typeof body.email !== 'string'
			|| body.name.trim() !== user.name.trim() || body.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
			return ResponseWrapper.badRequest('Name and email must match the selected removed member');
		}
		await submitJob(db, {
			_id: new ObjectId(), workspaceId, memberId, requesterId: userId, target: memberDigest(user),
			createdAt: new Date(), status: 'preparing', approvers: [],
		});
		return ResponseWrapper.accepted({ message: 'Erasure requested' });
	} catch (error) {
		if (error instanceof SyntaxError) return ResponseWrapper.badRequest('Invalid request');
		if ((error as { code?: number }).code === 11000) return ResponseWrapper.conflict('A request already exists for this member');
		logError('Request member erasure failed', error);
		return ResponseWrapper.internalServerError('Could not request erasure');
	}
});
