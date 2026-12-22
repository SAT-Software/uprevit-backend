import { ObjectId } from 'mongodb';
import {
	BILLING_ACCOUNTS_COLLECTION,
	USAGE_EVENTS_COLLECTION,
	type BillingAccount,
	type UsageEvent,
} from '../../models/billing';
import { getDb } from '../db';
import { getDeletedSourceFileKeys } from '../deletedSourceFiles';
import { logError } from '../logger';
import { sumStoredUploadBytes } from '../s3-storage';
import { resolveUsagePeriod } from './billingPeriod';
import { UPLOAD_GRANTS_COLLECTION, type UploadGrant } from './uploadGrants';
import { recordUsageEvent } from './usageRecording';
import { buildChargebeeDeduplicationId, trySyncUsageEventToChargebee } from './usageEventChargebeeSync';

const NON_BILLABLE_SUBSCRIPTION_STATUSES = ['cancelled', 'transferred', 'future'];

const hasBillableSubscription = (account: BillingAccount): boolean =>
	account.status !== 'cancelled' && Boolean(account.chargebee?.subscriptionId?.trim())
	&& !NON_BILLABLE_SUBSCRIPTION_STATUSES.includes(account.chargebee?.subscriptionStatus ?? '');

export const storageSnapshotDayKey = (now: Date): string => now.toISOString().slice(0, 10);

export const storageSnapshotIdempotencyKey = (workspaceId: ObjectId, dayKey: string): string =>
	`storage:${workspaceId.toString()}:${dayKey}`;

export const recordStorageSnapshot = async ({
	workspaceId,
	account,
	storedBytes,
	coveredUploads,
	now = new Date(),
}: {
	workspaceId: ObjectId;
	account: BillingAccount & { _id: ObjectId };
	storedBytes: number;
	coveredUploads?: UsageEvent['coveredUploads'];
	now?: Date;
}): Promise<UsageEvent | null> => {
	const dayKey = storageSnapshotDayKey(now);
	const idempotencyKey = storageSnapshotIdempotencyKey(workspaceId, dayKey);
	const { periodStart, periodEnd } = resolveUsagePeriod(account, now);
	const billable = hasBillableSubscription(account);

	const insertedEvent = await recordUsageEvent({
		workspaceId,
		billingAccountId: account._id,
		metric: 'stored_bytes',
		quantity: storedBytes,
		coveredUploads,
		storageSubscriptionId: billable ? account.chargebee?.subscriptionId?.trim() : undefined,
		unit: 'bytes',
		source: 'storage_snapshot',
		sourceId: dayKey,
		idempotencyKey,
		occurredAt: now,
		billingPeriodStart: periodStart,
		billingPeriodEnd: periodEnd,
		chargebeeSync: billable
			? {
				status: 'pending',
				deduplicationId: buildChargebeeDeduplicationId(idempotencyKey),
				attempts: 0,
			}
			: undefined,
	});

	if (billable && insertedEvent?._id) {
		await trySyncUsageEventToChargebee({
			event: insertedEvent as UsageEvent & { _id: ObjectId },
			account,
		});
	}

	return insertedEvent;
};

export type StorageSnapshotRunResult = {
	dayKey: string;
	candidates: number;
	recorded: number;
	existing: number;
	skippedNoWorkspace: number;
	failed: number;
};

/**
 * Records one stored-bytes snapshot per workspace billing account for the current UTC day.
 * Every reading feeds the workspace storage limit; readings for billable subscriptions also go to Chargebee,
 * as GB divided by the days in the billing period, so the summed meter gives GB stored per month even when a term is cut short.
 * @param {Date} now Current time
 * @return {Promise<StorageSnapshotRunResult>} Run counts
 */
export const reportStoredStorageUsage = async (now = new Date()): Promise<StorageSnapshotRunResult> => {
	const db = await getDb();
	const dayKey = storageSnapshotDayKey(now);
	const result: StorageSnapshotRunResult = {
		dayKey,
		candidates: 0,
		recorded: 0,
		existing: 0,
		skippedNoWorkspace: 0,
		failed: 0,
	};

	const accounts = await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).find({
		status: { $ne: 'cancelled' },
	}).toArray();
	result.candidates = accounts.length;
	if (accounts.length === 0) return result;

	const [existingEvents, workspaces] = await Promise.all([
		db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).find({
			idempotencyKey: { $in: accounts.map((account) => storageSnapshotIdempotencyKey(account.workspaceId, dayKey)) },
		}, { projection: { idempotencyKey: 1 } }).toArray(),
		db.collection<{ _id: ObjectId }>('workspaces').find(
			{ _id: { $in: accounts.map((account) => account.workspaceId) } },
			{ projection: { _id: 1 } },
		).toArray(),
	]);
	const existingKeys = new Set(existingEvents.map((event) => event.idempotencyKey));
	const liveWorkspaceIds = new Set(workspaces.map((workspace) => workspace._id.toString()));

	for (const account of accounts) {
		if (!account._id) continue;
		const idempotencyKey = storageSnapshotIdempotencyKey(account.workspaceId, dayKey);
		if (existingKeys.has(idempotencyKey)) {
			result.existing += 1;
			continue;
		}
		if (!liveWorkspaceIds.has(account.workspaceId.toString())) {
			result.skippedNoWorkspace += 1;
			continue;
		}

		try {
			const grants = await db.collection<UploadGrant>(UPLOAD_GRANTS_COLLECTION).find(
				{ workspaceId: account.workspaceId },
				{ projection: { key: 1 } },
			).toArray();
			const grantKeys = new Set(grants.map(({ key }) => key));
			const coveredUploads: NonNullable<UsageEvent['coveredUploads']> = [];
			const deletedKeys = await getDeletedSourceFileKeys(account.workspaceId);
			const scanStart = Math.floor(now.getTime() / 1000) * 1000;
			const storedBytes = await sumStoredUploadBytes(account.workspaceId, (key, sizeBytes, lastModified) => {
				if (grantKeys.has(key) || (lastModified && lastModified.getTime() >= scanStart)) {
					coveredUploads.push({ key, sizeBytes });
				}
			}, deletedKeys);
			const event = await recordStorageSnapshot({
				workspaceId: account.workspaceId,
				account: account as BillingAccount & { _id: ObjectId },
				storedBytes,
				coveredUploads,
				now,
			});
			if (event) result.recorded += 1;
			else result.existing += 1;
		} catch (error) {
			result.failed += 1;
			logError('Failed to record storage snapshot', error, { workspaceId: account.workspaceId.toString() });
		}
	}

	return result;
};
