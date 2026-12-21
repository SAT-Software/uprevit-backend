import { createHash } from 'crypto';
import { ObjectId } from 'mongodb';
import {
	BILLING_ACCOUNTS_COLLECTION,
	USAGE_EVENTS_COLLECTION,
	type BillingAccount,
	type BillingUsageMetric,
	type UsageEvent,
	type UsageEventChargebeeSyncStatus,
} from '../../models/billing';
import { getDb } from '../db';
import { endOfBillingPeriod } from './billingPeriod';
import { logError } from '../logger';
import { emitMonitoringMetric } from '../metrics';
import {
	ingestExportUsageEvent,
	ingestStorageUsageEvent,
	isChargebeeConfigured,
} from './chargebeeUsageEvents';

export const CHARGEBEE_USAGE_WINDOW_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AUTOMATIC_ATTEMPTS = 72;
const SCHEDULED_RETRY_STATUSES: UsageEventChargebeeSyncStatus[] = ['pending', 'failed'];
const RETRYABLE_STATUSES: UsageEventChargebeeSyncStatus[] = [
	'pending',
	'failed',
	'pending_link',
	'manual_correction_required',
];
const BULK_RETRY_STATUSES: UsageEventChargebeeSyncStatus[] = ['pending', 'failed', 'pending_link'];

export const buildChargebeeDeduplicationId = (idempotencyKey: string): string =>
	`evt:${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;

const isHashedDeduplicationId = (value: string | undefined): boolean =>
	/^evt:[a-f0-9]{32}$/.test(value ?? '');

const isWithinChargebeeWindow = (timestamp: Date | undefined, now: Date): timestamp is Date =>
	Boolean(timestamp) && now.getTime() - (timestamp as Date).getTime() < CHARGEBEE_USAGE_WINDOW_MS;

const resolveUsageTimestamp = (event: UsageEvent, now: Date): Date => {
	if (isWithinChargebeeWindow(event.occurredAt, now)) return event.occurredAt;
	const stored = event.chargebeeSync?.usageTimestamp;
	return isWithinChargebeeWindow(stored, now) ? stored : now;
};

export const CHARGEBEE_USAGE_METRICS: BillingUsageMetric[] = ['completed_export', 'stored_bytes'];

export const isChargebeeSyncableMetric = (metric: BillingUsageMetric): boolean =>
	CHARGEBEE_USAGE_METRICS.includes(metric);

const buildChargebeeQuantity = (event: UsageEvent): number | null => {
	if (event.metric === 'completed_export') {
		return event.source === 'export_job' ? 1 : event.quantity;
	}

	if (event.metric === 'stored_bytes') {
		return event.quantity;
	}

	return null;
};

const sendToChargebee = async ({
	event,
	subscriptionId,
	deduplicationId,
	usageTimestamp,
}: {
	event: UsageEvent;
	subscriptionId: string;
	deduplicationId: string;
	usageTimestamp: Date;
}): Promise<void> => {
	const quantity = buildChargebeeQuantity(event);
	if (quantity === null) return;

	if (event.metric === 'completed_export') {
		await ingestExportUsageEvent({
			subscriptionId,
			deduplicationId,
			usageTimestamp,
			quantity,
		});
		return;
	}

	await ingestStorageUsageEvent({
		subscriptionId,
		deduplicationId,
		usageTimestamp,
		storedBytes: quantity,
		billingDays: Math.round((Math.max(
			endOfBillingPeriod(event.billingPeriodStart, 'monthly').getTime(),
			event.billingPeriodEnd.getTime(),
		) + 1 - event.billingPeriodStart.getTime()) / DAY_MS),
	});
};

const updateChargebeeSync = async ({
	eventId,
	chargebeeSync,
	metric,
}: {
	eventId: ObjectId;
	chargebeeSync: NonNullable<UsageEvent['chargebeeSync']>;
	metric: BillingUsageMetric;
}): Promise<void> => {
	const db = await getDb();
	const now = new Date();
	await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).updateOne(
		{ _id: eventId, ...(metric === 'stored_bytes' && { 'chargebeeSync.status': { $ne: 'synced' } }) },
		{
			$set: {
				chargebeeSync,
				updatedAt: now,
			},
		},
	);
};

const recordFailedSyncAttempt = async ({
	eventId,
	metric,
	deduplicationId,
	previousAttempts,
	usageTimestamp,
	now,
	lastError,
}: {
	eventId: ObjectId;
	metric: BillingUsageMetric;
	deduplicationId: string;
	previousAttempts: number;
	usageTimestamp: Date;
	now: Date;
	lastError: string;
}): Promise<void> => {
	const attempts = previousAttempts + 1;
	const exhausted = attempts >= MAX_AUTOMATIC_ATTEMPTS;
	await updateChargebeeSync({
		eventId,
		metric,
		chargebeeSync: {
			status: exhausted ? 'manual_correction_required' : 'failed',
			deduplicationId,
			attempts,
			usageTimestamp,
			lastAttemptAt: now,
			lastError,
		},
	});
	emitMonitoringMetric(exhausted ? 'UsageEventManualCorrectionRequired' : 'UsageEventSyncFailed');
};

export const trySyncUsageEventToChargebee = async ({
	event,
	account,
}: {
	event: UsageEvent & { _id: ObjectId };
	account: BillingAccount & { _id: ObjectId };
}): Promise<void> => {
	if (!isChargebeeSyncableMetric(event.metric)) return;

	const storedDeduplicationId = event.chargebeeSync?.deduplicationId;
	const deduplicationId = isHashedDeduplicationId(storedDeduplicationId)
		? storedDeduplicationId as string
		: buildChargebeeDeduplicationId(event.idempotencyKey);
	const subscriptionId = account.chargebee?.subscriptionId?.trim();
	const previousAttempts = event.chargebeeSync?.attempts ?? 0;
	const now = new Date();
	const subscriptionChanged = event.source === 'storage_snapshot'
		&& (!event.storageSubscriptionId || event.storageSubscriptionId !== subscriptionId);
	if (event.metric === 'stored_bytes' && (subscriptionChanged || !isWithinChargebeeWindow(event.occurredAt, now))) {
		await updateChargebeeSync({
			eventId: event._id,
			metric: event.metric,
			chargebeeSync: {
				status: 'manual_correction_required',
				deduplicationId,
				attempts: previousAttempts,
				usageTimestamp: event.occurredAt,
				lastAttemptAt: now,
				lastError: subscriptionChanged
					? 'Storage subscription changed or is unknown. Reconcile the original subscription in Chargebee.'
					: 'Storage reading is outside the 12-hour ingest window. Reconcile the original billing period in Chargebee.',
			},
		});
		emitMonitoringMetric('UsageEventManualCorrectionRequired');
		return;
	}
	const usageTimestamp = resolveUsageTimestamp(event, now);

	if (!subscriptionId) {
		await updateChargebeeSync({
			eventId: event._id,
			metric: event.metric,
			chargebeeSync: {
				status: 'pending_link',
				deduplicationId,
				attempts: previousAttempts,
				lastAttemptAt: now,
			},
		});
		return;
	}

	if (!isChargebeeConfigured()) {
		await recordFailedSyncAttempt({
			eventId: event._id,
			metric: event.metric,
			deduplicationId,
			previousAttempts,
			usageTimestamp,
			now,
			lastError: 'Chargebee is not configured',
		});
		return;
	}

	try {
		await sendToChargebee({ event, subscriptionId, deduplicationId, usageTimestamp });

		await updateChargebeeSync({
			eventId: event._id,
			metric: event.metric,
			chargebeeSync: {
				status: 'synced',
				deduplicationId,
				attempts: previousAttempts + 1,
				usageTimestamp,
				lastAttemptAt: now,
				syncedAt: now,
			},
		});
	} catch (error) {
		const lastError = error instanceof Error ? error.message : 'Chargebee sync failed';
		logError('Failed to sync usage event to Chargebee', error, {
			usageEventId: event._id.toString(),
			workspaceId: event.workspaceId.toString(),
		});

		await recordFailedSyncAttempt({
			eventId: event._id,
			metric: event.metric,
			deduplicationId,
			previousAttempts,
			usageTimestamp,
			now,
			lastError,
		});
	}
};

export const requeuePendingLinkUsageEventsForWorkspace = async (workspaceId: ObjectId): Promise<number> => {
	const db = await getDb();
	const result = await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).updateMany(
		{
			workspaceId,
			metric: { $in: CHARGEBEE_USAGE_METRICS },
			'chargebeeSync.status': 'pending_link',
		},
		{
			$set: {
				'chargebeeSync.status': 'pending',
				updatedAt: new Date(),
			},
		},
	);
	return result.modifiedCount;
};

export const countFailedUsageEventSyncs = async (workspaceId: ObjectId): Promise<number> => {
	const db = await getDb();
	return db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).countDocuments({
		workspaceId,
		metric: { $in: CHARGEBEE_USAGE_METRICS },
		'chargebeeSync.status': { $in: RETRYABLE_STATUSES },
	});
};

export const retryUsageEventSyncById = async ({
	workspaceId,
	eventId,
	account,
}: {
	workspaceId: ObjectId;
	eventId: ObjectId;
	account: BillingAccount & { _id: ObjectId };
}): Promise<UsageEvent & { _id: ObjectId }> => {
	const db = await getDb();
	const event = await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).findOne({
		_id: eventId,
		workspaceId,
	});

	if (!event?._id) {
		throw new Error('Usage event not found');
	}

	if (!isChargebeeSyncableMetric(event.metric)) {
		throw new Error('Usage event metric is not syncable to Chargebee');
	}

	if (event.chargebeeSync?.status === 'synced') {
		return event as UsageEvent & { _id: ObjectId };
	}

	await trySyncUsageEventToChargebee({
		event: event as UsageEvent & { _id: ObjectId },
		account,
	});

	const updated = await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).findOne({ _id: eventId });
	if (!updated?._id) {
		throw new Error('Usage event not found after retry');
	}

	return updated as UsageEvent & { _id: ObjectId };
};

export const retryPendingUsageEventsForWorkspace = async (
	workspaceId: ObjectId,
	account: BillingAccount & { _id: ObjectId },
): Promise<number> => {
	const db = await getDb();
	const cutoff = new Date(Date.now() - CHARGEBEE_USAGE_WINDOW_MS);

	const events = await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).find({
		workspaceId,
		metric: { $in: CHARGEBEE_USAGE_METRICS },
		$or: [
			{ 'chargebeeSync.status': { $in: BULK_RETRY_STATUSES } },
			{ metric: 'completed_export', chargebeeSync: { $exists: false }, occurredAt: { $gte: cutoff } },
		],
	}).toArray();

	let retried = 0;
	for (const event of events) {
		if (!event._id) continue;
		if (event.chargebeeSync?.status === 'synced') continue;
		await trySyncUsageEventToChargebee({
			event: event as UsageEvent & { _id: ObjectId },
			account,
		});
		retried += 1;
	}

	return retried;
};

export const processScheduledUsageEventRetries = async (): Promise<{ retried: number }> => {
	const db = await getDb();
	const events = await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).find({
		metric: { $in: CHARGEBEE_USAGE_METRICS },
		'chargebeeSync.status': { $in: SCHEDULED_RETRY_STATUSES },
	}).sort({ 'chargebeeSync.lastAttemptAt': 1, occurredAt: 1 }).limit(100).toArray();

	let retried = 0;
	for (const event of events) {
		if (!event._id) continue;

		const account = event.billingAccountId && await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).findOne({
			_id: event.billingAccountId,
		});
		if (!account?._id) {
			await db.collection<UsageEvent>(USAGE_EVENTS_COLLECTION).updateOne(
				{ _id: event._id, 'chargebeeSync.status': { $in: SCHEDULED_RETRY_STATUSES } },
				{
					$set: {
						'chargebeeSync.status': 'manual_correction_required',
						'chargebeeSync.lastError': 'Billing account not found',
						updatedAt: new Date(),
					},
				},
			);
			emitMonitoringMetric('UsageEventManualCorrectionRequired');
			continue;
		}

		await trySyncUsageEventToChargebee({
			event: event as UsageEvent & { _id: ObjectId },
			account: account as BillingAccount & { _id: ObjectId },
		});
		retried += 1;
	}

	return { retried };
};
