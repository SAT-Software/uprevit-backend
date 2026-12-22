import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/db', () => ({
	getDb: jest.fn(),
}));

const dbModule = jest.requireMock('../../utils/db') as any;

const {
	ingestExportUsageEvent,
	ingestStorageUsageEvent,
	isChargebeeConfigured,
} = require('../../utils/billing/chargebeeUsageEvents');
const { bytesToGb } = require('../../utils/billing/billingPeriod');
const {
	buildChargebeeDeduplicationId,
	isChargebeeSyncableMetric,
	requeuePendingLinkUsageEventsForWorkspace,
	trySyncUsageEventToChargebee,
} = require('../../utils/billing/usageEventChargebeeSync');

describe('chargebee usage events', () => {
	const originalFetch = global.fetch;
	const updateOne = jest.fn(async (..._args: unknown[]) => ({ matchedCount: 1 }));
	const recentOccurredAt = () => new Date();

	beforeEach(() => {
		jest.clearAllMocks();
		process.env.CHARGEBEE_SITE = 'test-site';
		process.env.CHARGEBEE_API_KEY = 'test-key';
		dbModule.getDb.mockResolvedValue({
			collection: () => ({ updateOne }),
		});
	});

	afterEach(() => {
		global.fetch = originalFetch;
		delete process.env.CHARGEBEE_SITE;
		delete process.env.CHARGEBEE_API_KEY;
	});

	it('detects Chargebee configuration from env', () => {
		expect(isChargebeeConfigured()).toBe(true);
		delete process.env.CHARGEBEE_API_KEY;
		expect(isChargebeeConfigured()).toBe(false);
	});

	it('converts stored bytes to fractional GB', () => {
		expect(bytesToGb(3 * 1024 * 1024 * 1024)).toBe(3);
		expect(bytesToGb(512 * 1024 * 1024)).toBe(0.5);
		expect(bytesToGb(1024 * 1024)).toBeCloseTo(1 / 1024);
	});

	it('builds stable unique Chargebee deduplication IDs within the length limit', () => {
		const firstKey = 'upload:uploads/69174ada552dcbbf657f8/shared-prefix/first.pdf';
		const secondKey = 'upload:uploads/69174ada552dcbbf657f8/shared-prefix/second.pdf';
		const firstId = buildChargebeeDeduplicationId(firstKey);

		expect(firstId).toHaveLength(36);
		expect(firstId).toBe(buildChargebeeDeduplicationId(firstKey));
		expect(firstId).not.toBe(buildChargebeeDeduplicationId(secondKey));
	});

	it('marks export usage events pending_link when subscription is not linked', async () => {
		const eventId = new ObjectId();
		const workspaceId = new ObjectId();
		const accountId = new ObjectId();

		await trySyncUsageEventToChargebee({
			event: {
				_id: eventId,
				workspaceId,
				metric: 'completed_export',
				idempotencyKey: 'export:abc123',
				occurredAt: recentOccurredAt(),
			},
			account: {
				_id: accountId,
				workspaceId,
			},
		});

		expect(updateOne).toHaveBeenCalledWith(
			{ _id: eventId },
			expect.objectContaining({
				$set: expect.objectContaining({
					chargebeeSync: expect.objectContaining({
						status: 'pending_link',
						deduplicationId: buildChargebeeDeduplicationId('export:abc123'),
						attempts: 0,
					}),
				}),
			}),
		);
	});

	it('posts export usage to Chargebee when subscription is linked', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;

		const eventId = new ObjectId();
		const workspaceId = new ObjectId();
		const accountId = new ObjectId();
		const occurredAt = recentOccurredAt();

		await trySyncUsageEventToChargebee({
			event: {
				_id: eventId,
				workspaceId,
				metric: 'completed_export',
				idempotencyKey: 'export:abc123',
				occurredAt,
			},
			account: {
				_id: accountId,
				workspaceId,
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		expect(fetchMock).toHaveBeenCalledWith(
			'https://test-site.ingest.chargebee.com/api/v2/usage_events',
			expect.objectContaining({
				method: 'POST',
			}),
		);

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody).toEqual({
			deduplication_id: buildChargebeeDeduplicationId('export:abc123'),
			subscription_id: 'sub_123',
			usage_timestamp: occurredAt.getTime(),
			properties: { exports: 1 },
		});
	});

	it('replaces legacy truncated deduplication IDs when retrying', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;
		const idempotencyKey = 'storage:69174ada552dcbbf657f8:2026-06-01';

		await trySyncUsageEventToChargebee({
			event: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				metric: 'stored_bytes',
				quantity: 1024 * 1024,
				idempotencyKey,
				occurredAt: recentOccurredAt(),
				billingPeriodStart: new Date('2026-06-01T00:00:00.000Z'),
				billingPeriodEnd: new Date('2026-07-01T00:00:00.000Z'),
				chargebeeSync: {
					status: 'failed',
					deduplicationId: idempotencyKey.slice(0, 36),
					attempts: 1,
				},
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.deduplication_id).toBe(buildChargebeeDeduplicationId(idempotencyKey));
	});

	it('posts stored usage to Chargebee as GB-month for one day of the billing period', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;

		const eventId = new ObjectId();
		const workspaceId = new ObjectId();
		const accountId = new ObjectId();
		const occurredAt = recentOccurredAt();
		const storedBytes = 3 * 1024 * 1024 * 1024;

		await trySyncUsageEventToChargebee({
			event: {
				_id: eventId,
				workspaceId,
				metric: 'stored_bytes',
				quantity: storedBytes,
				idempotencyKey: 'storage:abc123',
				occurredAt,
				billingPeriodStart: new Date('2026-06-01T00:00:00.000Z'),
				billingPeriodEnd: new Date('2026-07-01T00:00:00.000Z'),
			},
			account: {
				_id: accountId,
				workspaceId,
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.properties).toEqual({ storage_gb_month: 0.1 });
	});

	it('posts a zero stored usage reading so deleted files stop adding to the month', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;

		await trySyncUsageEventToChargebee({
			event: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				metric: 'stored_bytes',
				quantity: 0,
				idempotencyKey: 'storage:empty-day',
				occurredAt: recentOccurredAt(),
				billingPeriodStart: new Date('2026-06-01T00:00:00.000Z'),
				billingPeriodEnd: new Date('2026-07-01T00:00:00.000Z'),
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.properties).toEqual({ storage_gb_month: 0 });
	});

	it('does not sync upload_bytes events to Chargebee', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;

		expect(isChargebeeSyncableMetric('upload_bytes')).toBe(false);
		expect(isChargebeeSyncableMetric('completed_export')).toBe(true);
		expect(isChargebeeSyncableMetric('stored_bytes')).toBe(true);

		await trySyncUsageEventToChargebee({
			event: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				metric: 'upload_bytes',
				quantity: 1024 * 1024,
				idempotencyKey: 'upload:abc123',
				occurredAt: recentOccurredAt(),
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(updateOne).not.toHaveBeenCalled();
	});

	it('sends events older than the Chargebee window with the current timestamp', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;
		const eventId = new ObjectId();
		const before = Date.now();

		await trySyncUsageEventToChargebee({
			event: {
				_id: eventId,
				workspaceId: new ObjectId(),
				metric: 'completed_export',
				source: 'export_job',
				idempotencyKey: 'export:late',
				occurredAt: new Date(before - 13 * 60 * 60 * 1000),
				chargebeeSync: { status: 'manual_correction_required', deduplicationId: 'x', attempts: 72 },
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.usage_timestamp).toBeGreaterThanOrEqual(before);
		expect(updateOne).toHaveBeenCalledWith(
			{ _id: eventId },
			expect.objectContaining({
				$set: expect.objectContaining({
					chargebeeSync: expect.objectContaining({
						status: 'synced',
						usageTimestamp: new Date(requestBody.usage_timestamp),
					}),
				}),
			}),
		);
	});

	it('reuses the stored late-sync timestamp while it is inside the window', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;
		const usageTimestamp = new Date(Date.now() - 60 * 60 * 1000);

		await trySyncUsageEventToChargebee({
			event: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				metric: 'completed_export',
				source: 'export_job',
				idempotencyKey: 'export:late',
				occurredAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
				chargebeeSync: { status: 'failed', deduplicationId: 'x', attempts: 1, usageTimestamp },
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.usage_timestamp).toBe(usageTimestamp.getTime());
	});

	it('marks events manual_correction_required when Chargebee config is missing on the 72nd attempt', async () => {
		delete process.env.CHARGEBEE_API_KEY;
		const eventId = new ObjectId();

		await trySyncUsageEventToChargebee({
			event: {
				_id: eventId,
				workspaceId: new ObjectId(),
				metric: 'completed_export',
				source: 'export_job',
				idempotencyKey: 'export:unconfigured',
				occurredAt: recentOccurredAt(),
				chargebeeSync: {
					status: 'failed',
					deduplicationId: buildChargebeeDeduplicationId('export:unconfigured'),
					attempts: 71,
				},
			},
			account: {
				_id: new ObjectId(),
				workspaceId: new ObjectId(),
				chargebee: { subscriptionId: 'sub_123' },
			},
		});

		expect(updateOne).toHaveBeenCalledWith(
			{ _id: eventId },
			expect.objectContaining({
				$set: expect.objectContaining({
					chargebeeSync: expect.objectContaining({
						status: 'manual_correction_required',
						attempts: 72,
						lastError: 'Chargebee is not configured',
					}),
				}),
			}),
		);
	});

	it('requeues pending_link usage events to pending for a workspace', async () => {
		const updateMany = jest.fn(async (..._args: unknown[]) => ({ modifiedCount: 3 }));
		dbModule.getDb.mockResolvedValue({
			collection: () => ({ updateMany }),
		});
		const workspaceId = new ObjectId();

		await expect(requeuePendingLinkUsageEventsForWorkspace(workspaceId)).resolves.toBe(3);
		expect(updateMany).toHaveBeenCalledWith(
			{
				workspaceId,
				metric: { $in: ['completed_export', 'stored_bytes'] },
				'chargebeeSync.status': 'pending_link',
			},
			expect.objectContaining({
				$set: expect.objectContaining({
					'chargebeeSync.status': 'pending',
				}),
			}),
		);
	});

	it('ingestExportUsageEvent throws when Chargebee is not configured', async () => {
		delete process.env.CHARGEBEE_API_KEY;
		await expect(ingestExportUsageEvent({
			subscriptionId: 'sub_123',
			deduplicationId: 'export:abc123',
			usageTimestamp: new Date(),
		})).rejects.toThrow('Chargebee is not configured');
	});

	it('ingestStorageUsageEvent sends stored GB divided by the billing period days', async () => {
		const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, text: async () => '' }));
		global.fetch = fetchMock as any;

		await ingestStorageUsageEvent({
			subscriptionId: 'sub_123',
			deduplicationId: 'storage:abc123',
			usageTimestamp: new Date('2026-06-01T00:00:00.000Z'),
			storedBytes: 150 * 1024 * 1024 * 1024,
			billingDays: 30,
		});

		const requestBody = JSON.parse((fetchMock.mock.calls[0] as any)[1].body as string);
		expect(requestBody.properties).toEqual({ storage_gb_month: 5 });
	});
});
