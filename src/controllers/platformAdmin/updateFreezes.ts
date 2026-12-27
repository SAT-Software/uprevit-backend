import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import { Workspace } from '../../models/workspace';
import { getDb, withTransaction } from '../../utils/db';
import { BILLING_ACCOUNTS_COLLECTION, type BillingAccount } from '../../models/billing';
import { retrieveChargebeeSubscription } from '../../utils/billing/chargebeeClient';
import { buildChargebeeMirrorUpdate, chargebeeContractEnd, isStaleChargebeeSubscriptionEvent } from '../../utils/billing/chargebeeWebhooks';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { requirePlatformOperator } from '../../utils/platformAdminContext';
import { recordPlatformAuditEvent } from '../../utils/platformAuditLog';
import { serializeWorkspaceFreezes } from '../../utils/billing/serializers';
import { isWorkspacePaused } from '../../utils/billing/enforcement';
import { cancelWorkspacePause, PauseConflictError } from '../../utils/billing/pause';
import { withTelemetry } from '../../utils/telemetry';

type FreezeInput = {
	usageFreezeEnabled?: boolean;
	accessFreezeEnabled?: boolean;
	endedAt?: string | null;
	previewChargebee?: boolean;
	chargebeeSubscriptionId?: string;
	previousEndedAt?: string | null;
};

class WorkspaceUpdateConflict extends Error {}

/**
 * Updates workspace usage and access freeze flags and the date the workspace contract ended.
 * @param {APIGatewayProxyEvent} event API Gateway request event
 * @return {Promise<APIGatewayProxyResult>} Updated workspace freeze state payload
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	let cancelledPause = false;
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

		if (!input || typeof input !== 'object') return ResponseWrapper.badRequest('Invalid freeze settings');
		const preview = input.previewChargebee === true;
		const restore = input.chargebeeSubscriptionId !== undefined;
		if (!preview && (
			typeof input.usageFreezeEnabled !== 'boolean' &&
			typeof input.accessFreezeEnabled !== 'boolean' &&
			input.endedAt === undefined
		)) {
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
		const account = preview || restore || input.endedAt === null
			? await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).findOne({ workspaceId: workspaceObjectId }) : null;
		const subscriptionId = account?.chargebee?.subscriptionId;
		let subscription: Awaited<ReturnType<typeof retrieveChargebeeSubscription>> | undefined;
		let unchanged = false;
		if (preview || restore) {
			if (!account || !subscriptionId || subscriptionId !== input.chargebeeSubscriptionId) {
				return ResponseWrapper.conflict('Subscription changed. Refresh the workspace.');
			}
			subscription = await retrieveChargebeeSubscription(subscriptionId);
			if (subscription.id !== subscriptionId || subscription.customer_id !== account.chargebee?.customerId
				|| (account.chargebee?.resourceVersion != null && subscription.resource_version == null)
				|| isStaleChargebeeSubscriptionEvent(account, subscription)) {
				return ResponseWrapper.conflict('Could not verify the current subscription. Refresh and try again.');
			}
			let end: Date | null | undefined;
			try {
				end = chargebeeContractEnd(subscription);
			} catch {
				end = undefined;
			}
			if (end === undefined) return ResponseWrapper.conflict('Chargebee has no confirmed contract status.');
			const effective = end?.toISOString() ?? null;
			const previous = workspace.endedAt?.toISOString() ?? null;
			unchanged = effective === previous && (!effective || workspace.contractEndSource === 'chargebee');
			if (preview) return ResponseWrapper.success({ data: { endedAt: effective, previousEndedAt: previous, chargebeeSubscriptionId: subscriptionId, unchanged } });
			if (input.endedAt !== effective || input.previousEndedAt !== previous) {
				return ResponseWrapper.conflict('Contract date changed. Review the Chargebee date again.');
			}
		} else if (subscriptionId && input.endedAt === null) {
			return ResponseWrapper.conflict('Use the Chargebee date instead of clearing a linked contract.');
		}

		if (workspace.workspacePause && !isWorkspacePaused(workspace) && !workspace.endedAt
			&& (input.usageFreezeEnabled || input.accessFreezeEnabled || endedAt)) {
			if (workspace.deletionJobId) throw new WorkspaceUpdateConflict();
			await cancelWorkspacePause(workspaceObjectId);
			cancelledPause = true;
			workspace.workspacePause = undefined;
		}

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
		if ((restore && !unchanged) || (!restore && input.endedAt !== undefined && endedAt?.getTime() !== workspace.endedAt?.getTime())) {
			updates.contractUpdatedAt = now;
			if (restore && endedAt) updates.contractEndSource = 'chargebee';
			else unsets.contractEndSource = '';
			unsets['offboarding.earlyRequest'] = '';
			updates['offboarding.revision'] = new ObjectId();
		}

		const updated = await withTransaction(async (tx, session) => {
			if (account) {
				const lock = {
					_id: account._id, workspaceId: workspaceObjectId,
					'chargebee.subscriptionId': subscriptionId ?? null,
					'chargebee.resourceVersion': account.chargebee?.resourceVersion ?? null,
				};
				const accounts = tx.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION);
				const current = await accounts.findOne(lock, { session });
				if (!current) throw new WorkspaceUpdateConflict();
				const mirror = subscription ? buildChargebeeMirrorUpdate(current, subscription, { paused: isWorkspacePaused(workspace) }) : {};
				await accounts.updateOne(lock, { $set: { ...mirror, updatedAt: now } }, { session });
			}
			const result = await tx.collection<Workspace>('workspaces').findOneAndUpdate(
				{
					_id: workspaceObjectId, deletionJobId: { $exists: false }, contractUpdatedAt: workspace.contractUpdatedAt ?? { $exists: false },
					'workspacePause.operationId': workspace.workspacePause?.operationId ?? { $exists: false },
					...(updates.contractUpdatedAt ? { billingSyncUntil: { $not: { $gt: now } } } : {}),
				},
				{ ...(Object.keys(updates).length ? { $set: updates } : {}), ...(Object.keys(unsets).length ? { $unset: unsets } : {}) },
				{ returnDocument: 'after', session },
			);
			if (!result) throw new WorkspaceUpdateConflict();
			return result;
		});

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
		if (cancelledPause) {
			logError('Freeze update failed after cancelling the scheduled pause', error);
			return ResponseWrapper.conflict('The scheduled pause was cancelled. Refresh to verify the freeze before trying again.');
		}
		if (error instanceof PauseConflictError) return ResponseWrapper.conflict(error.message);
		if (error instanceof WorkspaceUpdateConflict) {
			return ResponseWrapper.conflict('Workspace changed or deletion started. Refresh and try again.');
		}
		logError('Platform admin update freezes failed', error);
		return ResponseWrapper.internalServerError('Failed to update workspace freezes');
	}
});
