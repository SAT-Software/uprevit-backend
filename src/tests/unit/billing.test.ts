import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/db', () => ({
	getDb: jest.fn(),
}));

jest.mock('../../utils/billing/uploadGrants', () => ({
	clearUploadGrant: jest.fn(async () => undefined),
	markUploadGrantMetered: jest.fn(async () => undefined),
	sumPendingUploadGrantBytes: jest.fn(async () => 0),
	getUploadGrants: jest.fn(),
}));

jest.mock('../../utils/s3-storage', () => ({
	...(jest.requireActual('../../utils/s3-storage') as object),
	headUploadObject: jest.fn(),
}));

const dbModule = jest.requireMock('../../utils/db') as any;
const s3Storage = jest.requireMock('../../utils/s3-storage') as any;

const groupUsage = (events: { metric: string; quantity: number }[]) => Object.entries(
	events.reduce<Record<string, number>>((totals, event) => ({ ...totals, [event.metric]: (totals[event.metric] ?? 0) + event.quantity }), {}),
).map(([_id, total]) => ({ _id, total }));

const defaultCollectionFallback = () => ({
	countDocuments: jest.fn(async () => 0),
	updateOne: jest.fn(async () => ({})),
	aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
	createIndex: jest.fn(async () => undefined),
	findOne: jest.fn(async () => null),
	find: jest.fn(() => ({ toArray: jest.fn(async () => []) })),
});

const {
	assertSeatActivationAllowed,
	assertUsageActionAllowed,
	checkMetricLimit,
	releaseDailyInvites,
	isWorkspaceAccessFrozen,
	isWorkspaceUsageFrozen,
	verifySeatLimitAfterActivation,
} = require('../../utils/billing/enforcement');
const {
	bytesToGb,
	gbToBytes,
	addUtcMonths,
	calendarMonthKey,
	computeBillingPeriodFromAnchor,
	defaultPeriodForCadence,
	endOfBillingPeriod,
	resolveBillingPeriod,
	resolveUsagePeriod,
} = require('../../utils/billing/billingPeriod');
const { createBillingAccountForWorkspace, DEFAULT_LIMITS, getBillingAccountByWorkspaceId } = require('../../utils/billing/billingAccounts');
const {
	assertNewUploadCommitsAllowed,
	collectUploadCommitsFromValue,
	normalizeSizeBytes,
	recordCommittedUploadBytes,
	recordCommittedUploadIfNew,
	sumNewUploadCommitBytes,
} = require('../../utils/billing/uploadCommit');
const { recordUsageEvent } = require('../../utils/billing/usageRecording');
const { buildBillingSummary } = require('../../utils/billing/serializers');

describe('billing period helpers', () => {
	it('converts bytes and gb', () => {
		expect(bytesToGb(gbToBytes(2))).toBeCloseTo(2);
	});

	it('builds calendar month keys', () => {
		expect(calendarMonthKey(new Date('2026-03-15T00:00:00.000Z'))).toBe('2026-03');
	});

	it('anchors monthly periods to account creation time', () => {
		const anchor = new Date('2026-06-06T10:30:00.000Z');
		const now = new Date('2026-06-20T12:00:00.000Z');
		const { periodStart, periodEnd } = computeBillingPeriodFromAnchor(anchor, 'monthly', now);

		expect(periodStart.toISOString()).toBe(anchor.toISOString());
		expect(periodEnd.toISOString()).toBe('2026-07-06T10:29:59.999Z');
	});

	it('rolls monthly periods forward from the anchor', () => {
		const anchor = new Date('2026-06-06T10:30:00.000Z');
		const now = new Date('2026-08-01T00:00:00.000Z');
		const { periodStart, periodEnd } = computeBillingPeriodFromAnchor(anchor, 'monthly', now);

		expect(periodStart.toISOString()).toBe('2026-07-06T10:30:00.000Z');
		expect(periodEnd.toISOString()).toBe('2026-08-06T10:29:59.999Z');
	});

	it('creates default monthly periods from the creation timestamp', () => {
		const now = new Date('2026-06-06T10:30:00.000Z');
		const { periodStart, periodEnd } = defaultPeriodForCadence('monthly', now);

		expect(periodStart.toISOString()).toBe(now.toISOString());
		expect(periodEnd.toISOString()).toBe(endOfBillingPeriod(now, 'monthly').toISOString());
	});

	it('prefers Chargebee term dates when subscription is linked', () => {
		const termStart = new Date('2026-06-01T00:00:00.000Z');
		const termEnd = new Date('2026-06-30T23:59:59.999Z');
		const period = resolveUsagePeriod({
			billingCadence: 'monthly',
			createdAt: new Date('2025-01-01T00:00:00.000Z'),
			chargebee: {
				currentTermStart: termStart,
				currentTermEnd: termEnd,
			},
		}, new Date('2026-06-15T00:00:00.000Z'));

		expect(period.source).toBe('chargebee');
		expect(period.periodStart.toISOString()).toBe(termStart.toISOString());
		expect(period.periodEnd.toISOString()).toBe(termEnd.toISOString());
	});

	it('rolls an expired monthly Chargebee term forward', () => {
		const period = resolveUsagePeriod({
			billingCadence: 'monthly',
			createdAt: new Date('2025-01-01T00:00:00.000Z'),
			chargebee: {
				currentTermStart: new Date('2026-06-01T00:00:00.000Z'),
				currentTermEnd: new Date('2026-06-30T23:59:59.999Z'),
			},
		}, new Date('2026-08-10T00:00:00.000Z'));

		expect(period.source).toBe('chargebee');
		expect(period.periodStart.toISOString()).toBe('2026-08-01T00:00:00.000Z');
		expect(period.periodEnd.toISOString()).toBe('2026-08-31T23:59:59.999Z');
	});

	it('rolls an expired yearly Chargebee term forward', () => {
		const period = resolveUsagePeriod({
			billingCadence: 'yearly',
			createdAt: new Date('2025-01-01T00:00:00.000Z'),
			chargebee: {
				currentTermStart: new Date('2025-03-01T00:00:00.000Z'),
				currentTermEnd: new Date('2026-02-28T23:59:59.999Z'),
			},
		}, new Date('2026-05-01T00:00:00.000Z'));

		expect(period.periodStart.toISOString()).toBe('2026-03-01T00:00:00.000Z');
	});

	it('resolves the current period from stored anchor and createdAt fallback', () => {
		const createdAt = new Date('2026-06-06T10:30:00.000Z');
		const now = new Date('2026-06-20T12:00:00.000Z');

		const fromAnchor = resolveBillingPeriod({
			billingCadence: 'monthly',
			periodStart: createdAt,
			periodEnd: new Date('2026-07-01T00:00:00.000Z'),
			createdAt,
		}, now);
		const fromCreatedAt = resolveBillingPeriod({
			billingCadence: 'monthly',
			createdAt,
		}, now);

		expect(fromAnchor.periodStart.toISOString()).toBe(createdAt.toISOString());
		expect(fromCreatedAt.periodStart.toISOString()).toBe(createdAt.toISOString());
	});

	it('clamps month-end anchors when advancing monthly periods', () => {
		const jan31 = new Date('2026-01-31T12:00:00.000Z');
		const febAnchor = addUtcMonths(jan31, 1);
		const mar31 = new Date('2026-03-31T12:00:00.000Z');
		const aprAnchor = addUtcMonths(mar31, 1);

		expect(febAnchor.toISOString()).toBe('2026-02-28T12:00:00.000Z');
		expect(aprAnchor.toISOString()).toBe('2026-04-30T12:00:00.000Z');
	});

	it('advances monthly periods from a Jan 31 anchor without skipping February', () => {
		const anchor = new Date('2026-01-31T12:00:00.000Z');
		const now = new Date('2026-03-15T12:00:00.000Z');
		const { periodStart, periodEnd } = computeBillingPeriodFromAnchor(anchor, 'monthly', now);

		expect(periodStart.toISOString()).toBe('2026-02-28T12:00:00.000Z');
		expect(periodEnd.toISOString()).toBe('2026-03-28T11:59:59.999Z');
	});
});

describe('workspace freezes', () => {
	it('detects access and usage freezes independently', () => {
		expect(isWorkspaceAccessFrozen({ workspaceAccessFreeze: { enabled: true, updatedAt: new Date() } } as any)).toBe(true);
		expect(isWorkspaceUsageFrozen({ workspaceUsageFreeze: { enabled: true, updatedAt: new Date() } } as any)).toBe(true);
		expect(isWorkspaceAccessFrozen({} as any)).toBe(false);
	});
});

describe('metric enforcement', () => {
	const workspaceId = new ObjectId();
	const phase3BillingAccount = (
		limits: Partial<typeof DEFAULT_LIMITS> = {},
		overrides: Record<string, unknown> = {},
	) => ({
		_id: new ObjectId(),
		workspaceId,
		billingCadence: 'monthly',
		createdAt: new Date(),
		limits: { ...DEFAULT_LIMITS, ...limits },
		...overrides,
	});

	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('allows usage when limits are disabled', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({ enabled: false, enforcementMode: 'block' })),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => groupUsage([{ metric: 'completed_export', quantity: 999 }])) })),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 0),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await checkMetricLimit(workspaceId, 'completed_export');
		expect(result.allowed).toBe(true);
		expect(result.limitsEnabled).toBe(false);
	});

	it('blocks only the exceeded metric when enforcement is block', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 1,
							approverSeats: 0,
							exports: 1,
							uploadGb: 1,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'completed_export', quantity: 1 },
								{ metric: 'upload_bytes', quantity: 0 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 0),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const exportResult = await checkMetricLimit(workspaceId, 'completed_export', 1);
		const uploadResult = await checkMetricLimit(workspaceId, 'upload_bytes', 1);

		expect(exportResult.allowed).toBe(false);
		expect(uploadResult.allowed).toBe(true);
	});

	it('blocks a new export when completed exports are already at the limit', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 5,
							approverSeats: 0,
							exports: 5,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'completed_export', quantity: 5 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 1),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 1 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await assertUsageActionAllowed(workspaceId, 'export');

		expect(result.allowed).toBe(false);
	});

	it('blocks a new export when completed and queued exports reach the limit', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount(
							{
								enabled: true,
								enforcementMode: 'block',
								seats: 5,
								approverSeats: 0,
								exports: 5,
								uploadGb: 10,
								ssoAllowed: false,
							},
							{
								periodStart: new Date('2026-06-01T00:00:00.000Z'),
								periodEnd: new Date('2026-06-30T23:59:59.999Z'),
								createdAt: new Date('2026-06-01T00:00:00.000Z'),
							},
						)),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'completed_export', quantity: 3 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'exportJobs') {
					return {
						countDocuments: jest.fn(async () => 3),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 3 }]) })),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 0),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await checkMetricLimit(workspaceId, 'completed_export', 1);

		expect(result.allowed).toBe(false);
		expect(result.used).toBe(6);
	});

	it('does not block workspace-member invites at the seat limit', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 2,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'activated_seat_month', quantity: 2 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const atLimit = await assertUsageActionAllowed(workspaceId, 'invite', 1);
		const underLimit = await assertUsageActionAllowed(workspaceId, 'invite', 0);

		expect(atLimit.allowed).toBe(true);
		expect(underLimit.allowed).toBe(true);
	});

	it('reserves invites atomically against the daily workspace cap', async () => {
		const updateOne = jest.fn(async (..._args: unknown[]) => ({}))
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce({ code: 11000 })
			.mockRejectedValueOnce({ code: 11000 })
			.mockRejectedValueOnce({ code: 11000 })
			.mockResolvedValueOnce({});
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => (name === 'workspaces'
				? { findOne: jest.fn(async () => ({ _id: workspaceId })) }
				: { ...defaultCollectionFallback(), updateOne })),
		});

		await expect(assertUsageActionAllowed(workspaceId, 'invite', 2)).resolves.toEqual({ allowed: true });
		await expect(assertUsageActionAllowed(workspaceId, 'invite', 2)).resolves.toEqual({
			allowed: false,
			reason: 'Daily invite limit reached for this workspace',
		});
		await expect(assertUsageActionAllowed(workspaceId, 'invite', 101)).resolves.toMatchObject({ allowed: false });
		await expect(assertUsageActionAllowed(workspaceId, 'invite', 1)).resolves.toEqual({ allowed: true });
		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({ count: { $lte: 98 } }),
			{ $inc: { count: 2 } },
			{ upsert: true },
		);
	});

	it('releases unused invite slots on the day they were reserved', async () => {
		const updateOne = jest.fn(async (..._args: unknown[]) => ({}));
		dbModule.getDb.mockResolvedValue({ collection: jest.fn(() => ({ updateOne })) });
		const reservedAt = new Date('2026-11-16T23:59:59.000Z');

		await releaseDailyInvites(workspaceId, 0, reservedAt);
		await releaseDailyInvites(workspaceId, 3, reservedAt);

		expect(updateOne).toHaveBeenCalledTimes(1);
		expect(updateOne).toHaveBeenCalledWith(
			{ _id: `${workspaceId}:2026-11-16`, count: { $gte: 3 } },
			{ $inc: { count: -3 } },
		);
	});

	it('reserves and releases invites on the same counter day', async () => {
		const updateOne = jest.fn(async (..._args: unknown[]) => ({}));
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => (name === 'workspaces'
				? { findOne: jest.fn(async () => ({ _id: workspaceId })) }
				: { updateOne })),
		});
		const reservedAt = new Date('2026-11-16T23:59:59.000Z');

		await assertUsageActionAllowed(workspaceId, 'invite', 2, reservedAt);

		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({ _id: `${workspaceId}:2026-11-16` }),
			{ $inc: { count: 2 } },
			{ upsert: true },
		);
		await releaseDailyInvites(workspaceId, 2, reservedAt);
		expect(updateOne).toHaveBeenLastCalledWith(
			{ _id: `${workspaceId}:2026-11-16`, count: { $gte: 2 } },
			{ $inc: { count: -2 } },
		);
	});

	it('does not throw when releasing invite slots fails', async () => {
		dbModule.getDb.mockResolvedValue({ collection: jest.fn(() => ({ updateOne: jest.fn(async () => { throw new Error('down'); }) })) });

		await expect(releaseDailyInvites(workspaceId, 1, new Date())).resolves.toBeUndefined();
	});

	it('blocks activation at the active-seat limit in block mode', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 2,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 2),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 2 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await assertSeatActivationAllowed(workspaceId, 'full');

		expect(result.allowed).toBe(false);
	});

	it('allows activation over the active-seat limit in overage mode', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'overage',
							seats: 2,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 2),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 2 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await assertSeatActivationAllowed(workspaceId, 'full');

		expect(result.allowed).toBe(true);
	});

	it('bypasses active-seat activation limits when limits are disabled', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: false,
							enforcementMode: 'block',
							seats: 2,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 2),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 2 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await assertSeatActivationAllowed(workspaceId, 'full');

		expect(result.allowed).toBe(true);
	});

	it('allows replacement activation after an active member is removed', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'workspaces') {
					return {
						findOne: jest.fn(async () => ({ _id: workspaceId })),
					};
				}
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 5,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 4),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 4 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await assertSeatActivationAllowed(workspaceId, 'full');

		expect(result.allowed).toBe(true);
	});

	it('rejects post-activation verification when concurrent activations exceed the seat limit', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 1,
							approverSeats: 0,
							exports: 10,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 2),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 2 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await verifySeatLimitAfterActivation(workspaceId, 'full');

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain('Seat limit reached');
	});

	it('enforces phase 3 export limits', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'billingAccounts') {
					return {
						findOne: jest.fn(async () => phase3BillingAccount({
							enabled: true,
							enforcementMode: 'block',
							seats: 5,
							approverSeats: 0,
							exports: 1,
							uploadGb: 10,
							ssoAllowed: false,
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([{ metric: 'completed_export', quantity: 1 }])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 0),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
					};
				}
				return defaultCollectionFallback();
			}),
		});

		const result = await checkMetricLimit(workspaceId, 'completed_export', 1);

		expect(result.allowed).toBe(false);
	});
});

describe('billing account creation', () => {
	it('creates a draft billing account with defaults', async () => {
		const workspaceId = new ObjectId();
		const insertedId = new ObjectId();

		dbModule.getDb.mockResolvedValue({
			collection: jest.fn(() => ({
				findOne: jest.fn(async () => null),
				insertOne: jest.fn(async (doc: { status?: string; limits?: { enabled?: boolean } }) => {
					expect(doc.status).toBe('draft');
					expect(doc.limits?.enabled).toBe(false);
					return { insertedId };
				}),
				createIndex: jest.fn(async () => undefined),
			})),
		});

		const account = await createBillingAccountForWorkspace(workspaceId);
		expect(account._id?.toString()).toBe(insertedId.toString());
		expect(account.limits.seats).toBe(DEFAULT_LIMITS.seats);
	});
});

describe('upload commit helpers', () => {
	const workspaceId = new ObjectId();
	const billingAccountId = new ObjectId();
	let getAccountSpy: jest.SpiedFunction<typeof getBillingAccountByWorkspaceId>;
	let recordUsageSpy: jest.SpiedFunction<typeof recordUsageEvent>;

	beforeEach(() => {
		getAccountSpy = jest.spyOn(
			require('../../utils/billing/billingAccounts'),
			'getBillingAccountByWorkspaceId',
		).mockResolvedValue({
			_id: billingAccountId,
			workspaceId,
			billingCadence: 'monthly',
			createdAt: new Date(),
		} as any);
		recordUsageSpy = jest.spyOn(
			require('../../utils/billing/usageRecording'),
			'recordUsageEvent',
		).mockResolvedValue(null);
	});

	afterEach(() => {
		getAccountSpy.mockRestore();
		recordUsageSpy.mockRestore();
	});

	it('normalizes size bytes', () => {
		expect(normalizeSizeBytes(1024)).toBe(1024);
		expect(normalizeSizeBytes(0)).toBeUndefined();
		expect(normalizeSizeBytes(-1)).toBeUndefined();
	});

	it('collects upload commits from nested payloads', () => {
		const commits = collectUploadCommitsFromValue([
			{ key: 'uploads/ws/product/a.png', sizeBytes: 100 },
			{ tagged_image_key: 'uploads/ws/product/tagged.png', sizeBytes: 250 },
		]);

		expect(commits).toEqual([
			{ key: 'uploads/ws/product/a.png' },
			{ key: 'uploads/ws/product/tagged.png' },
		]);
	});

	it('records committed upload bytes with S3 key idempotency', async () => {
		await recordCommittedUploadBytes({
			workspaceId,
			uploadKey: 'uploads/ws/source-files/doc.pdf',
			sizeBytes: 4096,
		});

		expect(recordUsageSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				metric: 'upload_bytes',
				quantity: 4096,
				sourceId: 'uploads/ws/source-files/doc.pdf',
				idempotencyKey: 'upload:uploads/ws/source-files/doc.pdf',
			}),
		);
	});

	it('skips recording an upload that is already recorded', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn(() => ({ findOne: jest.fn(async () => ({ _id: new ObjectId() })) })),
		});

		await recordCommittedUploadIfNew({ workspaceId, newKey: `uploads/${workspaceId.toString()}/logo.png` });

		expect(s3Storage.headUploadObject).not.toHaveBeenCalled();
		expect(recordUsageSpy).not.toHaveBeenCalled();
	});

	it('sums only upload commits that have not been recorded yet', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn(() => ({
				findOne: jest.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => (
					idempotencyKey === `upload:uploads/${workspaceId.toString()}/product/existing.png`
						? { idempotencyKey }
						: null
				)),
			})),
		});

		s3Storage.headUploadObject.mockResolvedValue({ contentType: 'image/png', sizeBytes: 250 });

		const total = await sumNewUploadCommitBytes(workspaceId, [
			{ key: `uploads/${workspaceId.toString()}/product/existing.png`, sizeBytes: 100 },
			{ key: `uploads/${workspaceId.toString()}/product/new.png` },
			{ key: `uploads/${new ObjectId().toString()}/product/foreign.png` },
		]);

		expect(total).toBe(250);
	});

	it('blocks new upload commits that would exceed the limit', async () => {
		const getAccountSpy = jest.spyOn(
			require('../../utils/billing/billingAccounts'),
			'getBillingAccountByWorkspaceId',
		).mockResolvedValue({
			_id: billingAccountId,
			workspaceId,
			billingCadence: 'monthly',
			createdAt: new Date(),
			limits: {
				...DEFAULT_LIMITS,
				enabled: true,
				enforcementMode: 'block',
				seats: 1,
				approverSeats: 0,
				exports: 1,
				uploadGb: 0.001,
				ssoAllowed: false,
			},
		} as any);

		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'usageEvents') {
					return {
						findOne: jest.fn(async () => null),
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'upload_bytes', quantity: gbToBytes(0.001) - 1 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 0),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 0 }]) })),
					};
				}
				return {
					findOne: jest.fn(async () => null),
				};
			}),
		});

		s3Storage.headUploadObject.mockResolvedValue({ contentType: 'image/png', sizeBytes: 2048 });

		const result = await assertNewUploadCommitsAllowed(workspaceId, [
			{ key: `uploads/${workspaceId.toString()}/product/new.png`, sizeBytes: 2048 },
		]);

		expect(result.allowed).toBe(false);
		getAccountSpy.mockRestore();
	});

	it('records when asset key changes', async () => {
		s3Storage.headUploadObject.mockResolvedValue({ contentType: 'image/png', sizeBytes: 2048 });

		await recordCommittedUploadIfNew({
			workspaceId,
			newKey: `uploads/${workspaceId.toString()}/logo-new.png`,
		});

		expect(recordUsageSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				quantity: 2048,
				idempotencyKey: `upload:uploads/${workspaceId.toString()}/logo-new.png`,
			}),
		);
	});

	it('records the stored object size, not a client size', async () => {
		s3Storage.headUploadObject.mockResolvedValue({ contentType: 'image/png', sizeBytes: 5000 });

		await recordCommittedUploadIfNew({ workspaceId, newKey: `uploads/${workspaceId.toString()}/avatar.png` });

		expect(recordUsageSpy).toHaveBeenCalledWith(expect.objectContaining({ quantity: 5000 }));
	});

	it('skips recording when the object is not in storage', async () => {
		s3Storage.headUploadObject.mockResolvedValue(null);

		await recordCommittedUploadIfNew({ workspaceId, newKey: `uploads/${workspaceId.toString()}/missing.png` });

		expect(recordUsageSpy).not.toHaveBeenCalled();
	});
});

describe('billing summaries', () => {
	const workspaceId = new ObjectId();
	const billingAccountId = new ObjectId();
	const periodStart = new Date('2026-06-01T00:00:00.000Z');
	const periodEnd = new Date('2026-06-30T23:59:59.999Z');
	const billingAccount = {
		_id: billingAccountId,
		workspaceId,
		status: 'active',
		limits: {
			enabled: true,
			enforcementMode: 'block',
			seats: 5,
			approverSeats: 0,
			exports: 100,
			uploadGb: 10,
			ssoAllowed: false,
		},
		billingCadence: 'monthly',
		currency: 'USD',
		netTermDays: 30,
		paymentMode: 'offline_wire',
		periodStart,
		periodEnd,
		createdAt: periodStart,
		updatedAt: periodStart,
		sso: { enabled: false },
		pastDue: false,
	};

	it('builds summaries from active seats and ignores legacy seat-month events', async () => {
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'usageEvents') {
					return {
						aggregate: jest.fn(() => ({
							toArray: jest.fn(async () => groupUsage([
								{ metric: 'activated_seat_month', quantity: 99 },
								{ metric: 'completed_export', quantity: 2 },
							])),
						})),
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 3),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'admin', count: 1 }, { _id: 'approver', count: 1 }, { _id: null, count: 1 }]) })),
					};
				}
				return {
					findOne: jest.fn(async () => null),
					createIndex: jest.fn(async () => undefined),
				};
			}),
		});

		const summary = await buildBillingSummary({
			workspaceId,
			account: billingAccount,
		});

		expect(summary.usage.activeSeats).toBe(1);
		expect(summary.usage.seatClasses).toEqual({ full: 1, approver: 1, manager: 1 });
		expect(summary.usage.exports).toBe(2);
		expect(summary.limitStatus.seats.used).toBe(1);
	});

	it('aggregates events by occurredAt when stored billing period differs from current term', async () => {
		const { aggregateUsageForPeriod } = require('../../utils/billing/usageRecording');
		const stalePeriodStart = new Date('2025-01-01T00:00:00.000Z');
		const stalePeriodEnd = new Date('2025-12-31T23:59:59.999Z');

		const usageAggregate = jest.fn((_pipeline: unknown[]) => ({
			toArray: jest.fn(async () => [
				{ _id: 'completed_export', total: 5 },
				{ _id: 'upload_bytes', total: 2048 },
				{ _id: 'ignored_metric', total: 999 },
			]),
		}));
		dbModule.getDb.mockResolvedValue({
			collection: jest.fn((name: string) => {
				if (name === 'usageEvents') {
					return {
						aggregate: usageAggregate,
						createIndex: jest.fn(async () => undefined),
					};
				}
				if (name === 'users') {
					return {
						countDocuments: jest.fn(async () => 1),
						aggregate: jest.fn(() => ({ toArray: jest.fn(async () => [{ _id: 'user', count: 1 }]) })),
					};
				}
				return {
					createIndex: jest.fn(async () => undefined),
				};
			}),
		});

		const totals = await aggregateUsageForPeriod({ workspaceId, periodStart, periodEnd });

		expect(totals.exports).toBe(5);
		expect(totals.uploadBytes).toBe(2048);
		expect(usageAggregate).toHaveBeenCalledWith([
			{
				$match: {
					workspaceId,
					$or: [
						{ billingPeriodStart: periodStart, billingPeriodEnd: periodEnd },
						{ occurredAt: { $gte: periodStart, $lte: periodEnd } },
					],
				},
			},
			{ $group: { _id: '$metric', total: { $sum: '$quantity' } } },
		]);
	});
});
