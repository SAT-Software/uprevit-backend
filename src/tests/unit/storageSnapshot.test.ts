import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/db', () => ({
	getDb: jest.fn(),
}));

jest.mock('../../utils/s3-storage', () => ({
	...(jest.requireActual('../../utils/s3-storage') as object),
	sumStoredUploadBytes: jest.fn(),
}));

const dbModule = jest.requireMock('../../utils/db') as any;
const s3Storage = jest.requireMock('../../utils/s3-storage') as any;

const usageRecording = require('../../utils/billing/usageRecording');
const usageSync = require('../../utils/billing/usageEventChargebeeSync');
const {
	recordStorageSnapshot,
	reportStoredStorageUsage,
	storageSnapshotIdempotencyKey,
} = require('../../utils/billing/storageSnapshots');

describe('storage snapshots', () => {
	const originalFetch = global.fetch;
	const now = new Date('2026-06-15T00:15:00.000Z');
	const dayKey = '2026-06-15';

	const makeAccount = (workspaceId: ObjectId, overrides: Record<string, unknown> = {}) => ({
		_id: new ObjectId(),
		workspaceId,
		status: 'active',
		billingCadence: 'monthly',
		createdAt: new Date('2026-01-01T00:00:00.000Z'),
		chargebee: {
			subscriptionId: 'sub_123',
			subscriptionStatus: 'active',
			currentTermStart: new Date('2026-06-01T00:00:00.000Z'),
			currentTermEnd: new Date('2026-06-30T23:59:59.999Z'),
		},
		...overrides,
	});

	beforeEach(() => {
		jest.clearAllMocks();
		process.env.CHARGEBEE_SITE = 'test-site';
		process.env.CHARGEBEE_API_KEY = 'test-key';
	});

	afterEach(() => {
		jest.useRealTimers();
		global.fetch = originalFetch;
		delete process.env.CHARGEBEE_SITE;
		delete process.env.CHARGEBEE_API_KEY;
	});

	it('records one snapshot per workspace per UTC day and syncs billable subscriptions, including paused ones', async () => {
		const activeWorkspaceId = new ObjectId();
		const pausedWorkspaceId = new ObjectId();
		const deletedWorkspaceId = new ObjectId();
		const existingWorkspaceId = new ObjectId();
		const unlinkedWorkspaceId = new ObjectId();
		const activeAccount = makeAccount(activeWorkspaceId);
		const pausedAccount = makeAccount(pausedWorkspaceId, {
			chargebee: { subscriptionId: 'sub_paused', subscriptionStatus: 'paused' },
		});
		const deletedAccount = makeAccount(deletedWorkspaceId);
		const existingAccount = makeAccount(existingWorkspaceId);
		const unlinkedAccount = makeAccount(unlinkedWorkspaceId, { chargebee: undefined });

		const accountsFind = jest.fn((_query: unknown) => ({
			toArray: jest.fn(async () => [activeAccount, pausedAccount, deletedAccount, existingAccount, unlinkedAccount]),
		}));
		const eventsFind = jest.fn(() => ({
			toArray: jest.fn(async () => [
				{ idempotencyKey: storageSnapshotIdempotencyKey(existingWorkspaceId, dayKey) },
			]),
		}));
		const workspacesFind = jest.fn(() => ({
			toArray: jest.fn(async () => [
				{ _id: activeWorkspaceId },
				{ _id: pausedWorkspaceId },
				{ _id: existingWorkspaceId },
				{ _id: unlinkedWorkspaceId },
			]),
		}));

		dbModule.getDb.mockResolvedValue({
			collection: (name: string) => {
				if (name === 'billingAccounts') return { find: accountsFind };
				if (name === 'usageEvents') return { find: eventsFind };
				if (name === 'uploadGrants') return { find: () => ({ toArray: async () => [] }) };
				if (name === 'deletedSourceFiles') return { find: () => ({ toArray: async () => [] }) };
				if (name === 'workspaces') return { find: workspacesFind };
				throw new Error(`Unexpected collection ${name}`);
			},
		});
		s3Storage.sumStoredUploadBytes.mockImplementation(async (workspaceId: ObjectId) => (
			workspaceId.equals(activeWorkspaceId) ? 3 * 1024 * 1024 * 1024 : workspaceId.equals(unlinkedWorkspaceId) ? 512 : 0
		));

		const insertedEvents = new Map<string, unknown>();
		const recordUsageSpy = jest.spyOn(usageRecording, 'recordUsageEvent').mockImplementation(async (input: any) => {
			const event = { ...input, _id: new ObjectId() };
			insertedEvents.set(input.idempotencyKey, event);
			return event;
		});
		const syncSpy = jest.spyOn(usageSync, 'trySyncUsageEventToChargebee').mockResolvedValue(undefined);

		const result = await reportStoredStorageUsage(now);

		expect(result).toEqual({
			dayKey,
			candidates: 5,
			recorded: 3,
			existing: 1,
			skippedNoWorkspace: 1,
			failed: 0,
		});
		expect(accountsFind).toHaveBeenCalledWith({ status: { $ne: 'cancelled' } });
		expect(s3Storage.sumStoredUploadBytes).toHaveBeenCalledTimes(3);
		expect(s3Storage.sumStoredUploadBytes).toHaveBeenCalledWith(activeWorkspaceId, expect.any(Function), new Set());
		expect(s3Storage.sumStoredUploadBytes).toHaveBeenCalledWith(pausedWorkspaceId, expect.any(Function), new Set());

		expect(recordUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
			workspaceId: activeWorkspaceId,
			billingAccountId: activeAccount._id,
			metric: 'stored_bytes',
			quantity: 3 * 1024 * 1024 * 1024,
			unit: 'bytes',
			source: 'storage_snapshot',
			sourceId: dayKey,
			idempotencyKey: `storage:${activeWorkspaceId.toString()}:${dayKey}`,
			occurredAt: now,
			billingPeriodStart: new Date('2026-06-01T00:00:00.000Z'),
			billingPeriodEnd: new Date('2026-06-30T23:59:59.999Z'),
			chargebeeSync: expect.objectContaining({ status: 'pending', attempts: 0 }),
		}));
		expect(recordUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
			workspaceId: pausedWorkspaceId,
			metric: 'stored_bytes',
			quantity: 0,
			idempotencyKey: `storage:${pausedWorkspaceId.toString()}:${dayKey}`,
		}));
		expect(recordUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
			workspaceId: unlinkedWorkspaceId,
			metric: 'stored_bytes',
			quantity: 512,
			chargebeeSync: undefined,
		}));
		expect(syncSpy).toHaveBeenCalledTimes(2);
		expect(syncSpy).toHaveBeenCalledWith({
			event: insertedEvents.get(`storage:${activeWorkspaceId.toString()}:${dayKey}`),
			account: activeAccount,
		});
		expect(syncSpy).toHaveBeenCalledWith({
			event: insertedEvents.get(`storage:${pausedWorkspaceId.toString()}:${dayKey}`),
			account: pausedAccount,
		});

		recordUsageSpy.mockRestore();
		syncSpy.mockRestore();
	});

	it('does nothing when there are no billing accounts', async () => {
		const accountsFind = jest.fn(() => ({ toArray: jest.fn(async () => []) }));
		dbModule.getDb.mockResolvedValue({
			collection: () => ({ find: accountsFind }),
		});

		const result = await reportStoredStorageUsage(now);

		expect(result).toEqual({
			dayKey,
			candidates: 0,
			recorded: 0,
			existing: 0,
			skippedNoWorkspace: 0,
			failed: 0,
		});
		expect(s3Storage.sumStoredUploadBytes).not.toHaveBeenCalled();
	});

	it('keeps processing other workspaces when one snapshot fails', async () => {
		const failingWorkspaceId = new ObjectId();
		const workingWorkspaceId = new ObjectId();
		const failingAccount = makeAccount(failingWorkspaceId);
		const workingAccount = makeAccount(workingWorkspaceId);

		dbModule.getDb.mockResolvedValue({
			collection: (name: string) => {
				if (name === 'billingAccounts') {
					return { find: () => ({ toArray: jest.fn(async () => [failingAccount, workingAccount]) }) };
				}
				if (name === 'usageEvents') return { find: () => ({ toArray: jest.fn(async () => []) }) };
				if (name === 'uploadGrants') return { find: () => ({ toArray: async () => [] }) };
				if (name === 'deletedSourceFiles') return { find: () => ({ toArray: async () => [] }) };
				if (name === 'workspaces') {
					return { find: () => ({ toArray: jest.fn(async () => [{ _id: failingWorkspaceId }, { _id: workingWorkspaceId }]) }) };
				}
				throw new Error(`Unexpected collection ${name}`);
			},
		});
		s3Storage.sumStoredUploadBytes.mockImplementation(async (workspaceId: ObjectId) => {
			if (workspaceId.equals(failingWorkspaceId)) throw new Error('S3 unavailable');
			return 1024;
		});
		const recordUsageSpy = jest.spyOn(usageRecording, 'recordUsageEvent').mockImplementation(async (input: any) => ({
			...input,
			_id: new ObjectId(),
		}));
		const syncSpy = jest.spyOn(usageSync, 'trySyncUsageEventToChargebee').mockResolvedValue(undefined);

		const result = await reportStoredStorageUsage(now);

		expect(result.recorded).toBe(1);
		expect(result.failed).toBe(1);
		expect(recordUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
			workspaceId: workingWorkspaceId,
			quantity: 1024,
		}));

		recordUsageSpy.mockRestore();
		syncSpy.mockRestore();
	});

	it('records a zero stored-bytes reading and sends 0 GB-month to Chargebee', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;
		const workspaceId = new ObjectId();
		const account = makeAccount(workspaceId);
		const insertOne = jest.fn(async (doc: any) => ({ insertedId: new ObjectId() }));
		const updateOne = jest.fn(async () => ({ matchedCount: 1 }));

		dbModule.getDb.mockResolvedValue({
			collection: () => ({
				createIndex: jest.fn(async () => undefined),
				insertOne,
				updateOne,
			}),
		});

		const runAt = new Date();
		const runDayKey = runAt.toISOString().slice(0, 10);

		const event = await recordStorageSnapshot({
			workspaceId,
			account: account as any,
			storedBytes: 0,
			now: runAt,
		});

		expect(event?.metric).toBe('stored_bytes');
		expect(insertOne).toHaveBeenCalledWith(expect.objectContaining({
			workspaceId,
			billingAccountId: account._id,
			metric: 'stored_bytes',
			quantity: 0,
			unit: 'bytes',
			source: 'storage_snapshot',
			sourceId: runDayKey,
			idempotencyKey: `storage:${workspaceId.toString()}:${runDayKey}`,
		}));
		expect(fetchMock).toHaveBeenCalledWith(
			'https://test-site.ingest.chargebee.com/api/v2/usage_events',
			expect.objectContaining({ method: 'POST' }),
		);
		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody).toEqual({
			deduplication_id: usageSync.buildChargebeeDeduplicationId(`storage:${workspaceId.toString()}:${runDayKey}`),
			subscription_id: 'sub_123',
			usage_timestamp: runAt.getTime(),
			properties: { storage_gb_month: 0 },
		});
	});

	it('sums daily readings weighted by the billing period into GB-months and stays idempotent per day', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;
		const workspaceId = new ObjectId();
		const juneAccount = makeAccount(workspaceId);
		const julyTermStart = new Date('2026-07-01T00:00:00.000Z');
		const julyAccount = makeAccount(workspaceId, {
			chargebee: {
				subscriptionId: 'sub_123',
				subscriptionStatus: 'active',
				currentTermStart: julyTermStart,
				currentTermEnd: new Date('2026-07-31T23:59:59.999Z'),
			},
		});
		const storedByDay = new Map<string, number>();
		const insertedEvents: any[] = [];
		const insertOne = jest.fn(async (doc: any) => {
			if (storedByDay.has(doc.idempotencyKey)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
			storedByDay.set(doc.idempotencyKey, doc.quantity);
			insertedEvents.push(doc);
			return { insertedId: new ObjectId() };
		});
		const updateOne = jest.fn(async () => ({ matchedCount: 1 }));
		dbModule.getDb.mockResolvedValue({
			collection: () => ({ createIndex: jest.fn(async () => undefined), insertOne, updateOne }),
		});

		const gib = 1024 * 1024 * 1024;
		jest.useFakeTimers();
		for (let day = 1; day <= 30; day += 1) {
			jest.setSystemTime(Date.UTC(2026, 5, day, 0, 15));
			const storedBytes = (day <= 10 ? 120 : day <= 20 ? 180 : 60) * gib;
			await recordStorageSnapshot({
				workspaceId,
				account: juneAccount as any,
				storedBytes,
				now: new Date(Date.UTC(2026, 5, day, 0, 15)),
			});
		}

		const sentReadings = fetchMock.mock.calls.map((call) => {
			const body = JSON.parse((call as any)[1].body as string);
			return { day: new Date(body.usage_timestamp).getUTCDate(), gbMonth: body.properties.storage_gb_month, dedupId: body.deduplication_id };
		});
		expect(sentReadings).toHaveLength(30);
		expect(new Set(sentReadings.map((reading) => reading.dedupId)).size).toBe(30);
		expect(sentReadings[14].gbMonth).toBe(6);
		const monthGb = sentReadings.reduce((sum, reading) => sum + reading.gbMonth, 0);
		expect(Number(monthGb.toFixed(6))).toBe(120);
		expect(Number((monthGb * 0.1).toFixed(2))).toBe(12);
		const firstHalfGb = sentReadings.slice(0, 15).reduce((sum, reading) => sum + reading.gbMonth, 0);
		expect(Number(firstHalfGb.toFixed(6))).toBe(70);

		await recordStorageSnapshot({
			workspaceId,
			account: juneAccount as any,
			storedBytes: 999 * gib,
			now: new Date(Date.UTC(2026, 5, 15, 0, 15)),
		});
		expect(fetchMock).toHaveBeenCalledTimes(30);
		expect(insertOne).toHaveBeenCalledTimes(31);

		jest.setSystemTime(Date.UTC(2026, 6, 1, 0, 15));
		await recordStorageSnapshot({
			workspaceId,
			account: julyAccount as any,
			storedBytes: 60 * gib,
			now: new Date(Date.UTC(2026, 6, 1, 0, 15)),
		});
		const julyEvent = insertedEvents[insertedEvents.length - 1];
		expect(julyEvent.idempotencyKey).toBe(`storage:${workspaceId.toString()}:2026-07-01`);
		expect(julyEvent.billingPeriodStart).toEqual(julyTermStart);
		expect(fetchMock).toHaveBeenCalledTimes(31);
	});

	it('sums every stored version under the workspace uploads prefix across pages', async () => {
		const actualS3Storage = jest.requireActual('../../utils/s3-storage') as typeof import('../../utils/s3-storage');
		const workspaceId = new ObjectId();
		const key = `uploads/${workspaceId.toString()}/a.png`;
		const send = jest.spyOn(actualS3Storage.client, 'send')
			.mockImplementationOnce(async () => ({
				Versions: [{ Key: key, VersionId: 'v2', Size: 100 }, { Key: key, VersionId: 'v1', Size: 40 }],
				DeleteMarkers: [{ Key: `uploads/${workspaceId.toString()}/b.png`, VersionId: 'd1' }],
				IsTruncated: true,
				NextKeyMarker: key,
				NextVersionIdMarker: 'v1',
			}) as any)
			.mockImplementationOnce(async () => ({
				Versions: [{ Key: `uploads/${workspaceId.toString()}/b.png`, VersionId: 'b1', Size: 25 }],
				IsTruncated: false,
			}) as any);

		const totalBytes = await actualS3Storage.sumStoredUploadBytes(workspaceId);

		expect(totalBytes).toBe(165);
		expect(send).toHaveBeenCalledTimes(2);
		expect((send.mock.calls[0][0] as any).input).toEqual(expect.objectContaining({
			Prefix: `uploads/${workspaceId.toString()}/`,
			KeyMarker: undefined,
			VersionIdMarker: undefined,
		}));
		expect((send.mock.calls[1][0] as any).input).toEqual(expect.objectContaining({
			Prefix: `uploads/${workspaceId.toString()}/`,
			KeyMarker: key,
			VersionIdMarker: 'v1',
		}));
		send.mockRestore();
	});

	it('counts an empty workspace as zero stored bytes', async () => {
		const actualS3Storage = jest.requireActual('../../utils/s3-storage') as typeof import('../../utils/s3-storage');
		const send = jest.spyOn(actualS3Storage.client, 'send')
			.mockImplementationOnce(async () => ({ IsTruncated: false }) as any);

		await expect(actualS3Storage.sumStoredUploadBytes(new ObjectId())).resolves.toBe(0);
		expect(send).toHaveBeenCalledTimes(1);
		send.mockRestore();
	});

	it('scheduled retries only pick Chargebee-syncable metrics', async () => {
		const usageEventsFind = jest.fn((_query: unknown) => ({
			sort: () => ({ limit: () => ({ toArray: jest.fn(async () => []) }) }),
		}));
		dbModule.getDb.mockResolvedValue({
			collection: () => ({ find: usageEventsFind }),
		});

		await usageSync.processScheduledUsageEventRetries();

		expect(usageEventsFind).toHaveBeenCalledWith({
			metric: { $in: ['completed_export', 'stored_bytes'] },
			'chargebeeSync.status': { $in: ['pending', 'failed'] },
		});
	});
});
