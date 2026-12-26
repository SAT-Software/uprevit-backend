import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ObjectId } from 'mongodb';

jest.mock('../../utils/db', () => ({ getDb: jest.fn() }));
jest.mock('../../config/chargebeeConfig', () => ({
	...(jest.requireActual('../../config/chargebeeConfig') as object),
	getChargebeeSite: () => 'test-site',
	getChargebeeApiKey: () => 'unused',
	isChargebeeConfigured: () => true,
}));
jest.mock('../../utils/billing/chargebeeClient', () => {
	const actual = jest.requireActual('../../utils/billing/chargebeeClient') as object;
	return {
		...actual,
		retrieveChargebeeSubscription: jest.fn(),
		retrieveChargebeeSubscriptionWithScheduledChanges: jest.fn(),
		updateChargebeeSubscriptionItems: jest.fn(),
		estimateChargebeeSubscriptionItems: jest.fn(),
		removeChargebeeScheduledChanges: jest.fn(),
		changeChargebeeTermEnd: jest.fn(),
		closePendingChargebeeInvoices: jest.fn(),
	};
});
jest.mock('../../utils/billing/billingAccounts', () => ({
	...(jest.requireActual('../../utils/billing/billingAccounts') as object),
	getBillingAccountByWorkspaceId: jest.fn(),
}));
jest.mock('../../utils/billing/usageRecording', () => ({
	...(jest.requireActual('../../utils/billing/usageRecording') as object),
	countActiveSeatsByClass: jest.fn(),
}));
jest.mock('../../utils/billing/chargebeeWebhooks', () => ({
	...(jest.requireActual('../../utils/billing/chargebeeWebhooks') as object),
	applyChargebeeSubscriptionMirror: jest.fn(async () => undefined),
}));

import { getDb } from '../../utils/db';
import * as client from '../../utils/billing/chargebeeClient';
import { getBillingAccountByWorkspaceId } from '../../utils/billing/billingAccounts';
import { countActiveSeatsByClass } from '../../utils/billing/usageRecording';
import { buildChargebeeMirrorUpdate } from '../../utils/billing/chargebeeWebhooks';
import { assertWorkspaceAccessAllowed, isWorkspacePaused } from '../../utils/billing/enforcement';
import {
	PauseConflictError,
	cancelWorkspacePause,
	previewWorkspaceResume,
	reconcileWorkspacePauses,
	requestWorkspacePause,
	resumeWorkspacePause,
} from '../../utils/billing/pause';

const mocked = (fn: unknown) => fn as jest.Mock<(...args: any[]) => any>;

const seatCoupon = (id: string, percent: number, priceId = 'user-USD-Monthly') => ({
	id, status: 'active', duration_type: 'forever', apply_on: 'each_specified_item',
	discount_type: 'percentage', discount_percentage: percent,
	item_constraints: [{ item_type: 'addon', constraint: 'specific', item_price_ids: [priceId] }],
});

const mockCoupons = (...coupons: ReturnType<typeof seatCoupon>[]) => {
	jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
		const [, itemPriceId] = String(url).match(/\/item_prices\/(.+)$/) ?? [];
		if (itemPriceId) {
			return Response.json({ item_price: {
				id: itemPriceId, status: 'active', currency_code: itemPriceId.split('-')[1], period: 1, period_unit: 'month',
			} });
		}
		const coupon = coupons.find(({ id }) => String(url).endsWith(`/coupons/${id}`));
		if (!coupon) throw new Error('Unexpected coupon request');
		return Response.json({ coupon });
	});
};

const previewQuote = async (workspaceId: ObjectId) => {
	mocked(client.estimateChargebeeSubscriptionItems).mockResolvedValue(null);
	return (await previewWorkspaceResume(workspaceId)).quote;
};

const getPath = (doc: any, path: string) => path.split('.').reduce((value, key) => value?.[key], doc);

const matches = (doc: any, filter: Record<string, any>) => Object.entries(filter).every(([path, condition]) => {
	const value = getPath(doc, path);
	if (condition && typeof condition === 'object' && '$exists' in condition) return (value !== undefined) === condition.$exists;
	if (condition && typeof condition === 'object' && '$gt' in condition) return value?.getTime?.() > condition.$gt.getTime();
	if (condition && typeof condition === 'object' && '$lt' in condition) return value?.getTime?.() < condition.$lt.getTime();
	if (condition instanceof ObjectId) return condition.equals(value);
	if (Object.prototype.toString.call(condition) === '[object Date]') return value?.getTime?.() === condition.getTime();
	return value === condition;
});

const applyUpdate = (doc: any, update: any) => {
	for (const [path, value] of Object.entries(update.$set ?? {})) {
		const keys = path.split('.');
		const parent = keys.slice(0, -1).reduce((node, key) => (node[key] ??= {}), doc);
		parent[keys[keys.length - 1]] = value;
	}
	for (const path of Object.keys(update.$unset ?? {})) {
		const keys = path.split('.');
		const parent = keys.slice(0, -1).reduce((node, key) => node?.[key], doc);
		if (parent) delete parent[keys[keys.length - 1]];
	}
};

const workspaceId = new ObjectId();
const userId = new ObjectId();
let workspace: any;

const subscription = (overrides: Record<string, unknown> = {}) => ({
	id: 'sub_1',
	customer_id: 'cus_1',
	status: 'active',
	current_term_start: 1_800_000_000,
	current_term_end: 1_802_592_000,
	currency_code: 'USD',
	billing_period: 1,
	billing_period_unit: 'month',
	has_scheduled_changes: false,
	subscription_items: [
		{ item_price_id: 'plan-USD-Monthly', item_type: 'plan', quantity: 1 },
		{ item_price_id: 'user-USD-Monthly', item_type: 'addon', quantity: 10 },
		{ item_price_id: 'approver-USD-Monthly', item_type: 'addon', quantity: 2 },
		{ item_price_id: 'sso-USD-Monthly', item_type: 'addon', quantity: 12 },
		{ item_price_id: 'storage-USD-Monthly', item_type: 'addon' },
		{ item_price_id: 'setup-USD', item_type: 'charge', quantity: 1 },
	],
	...overrides,
});

const pausedItems = [
	{ item_price_id: 'plan-USD-Monthly', item_type: 'plan', quantity: 1 },
	{ item_price_id: 'sso-USD-Monthly', item_type: 'addon', quantity: 12 },
	{ item_price_id: 'storage-USD-Monthly', item_type: 'addon' },
];

const target = [
	{ itemPriceId: 'plan-USD-Monthly', quantity: 1 },
	{ itemPriceId: 'sso-USD-Monthly', quantity: 12 },
	{ itemPriceId: 'storage-USD-Monthly' },
];

const startedPause = (overrides: Record<string, unknown> = {}) => ({
	status: 'paused',
	requestedAt: new Date('2027-01-01T00:00:00Z'),
	requestedBy: { kind: 'workspace_admin', id: userId },
	subscriptionId: 'sub_1',
	startsAt: new Date(1_800_000_000 * 1000),
	target,
	coupons: [
		{ id: 'seat-20' },
		{ id: 'intro-10', applyTill: new Date('2099-01-01T00:00:00Z') },
	],
	operationId: 'op-1',
	updatedAt: new Date('2027-01-01T00:00:00Z'),
	...overrides,
});

describe('workspace pause', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	beforeEach(() => {
		jest.clearAllMocks();
		process.env.CHARGEBEE_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY = 'user-USD-Monthly';
		process.env.CHARGEBEE_APPROVER_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY = 'approver-USD-Monthly';
		delete process.env.CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY;
		workspace = { _id: workspaceId, workspaceName: 'Acme' };
		const collection = {
			find: jest.fn(() => ({ toArray: async () => (workspace.workspacePause ? [{ ...structuredClone(workspace), _id: workspaceId }] : []) })),
			findOne: jest.fn(async (filter: any) => (matches(workspace, filter) ? structuredClone(workspace) : null)),
			findOneAndUpdate: jest.fn(async (filter: any, update: any) => {
				if (!matches(workspace, filter)) return null;
				applyUpdate(workspace, update);
				return structuredClone(workspace);
			}),
			updateOne: jest.fn(async (filter: any, update: any) => {
				if (!matches(workspace, filter)) return { matchedCount: 0, modifiedCount: 0 };
				applyUpdate(workspace, update);
				return { matchedCount: 1, modifiedCount: 1 };
			}),
		};
		mocked(getDb).mockResolvedValue({ collection: () => collection });
		mocked(getBillingAccountByWorkspaceId).mockResolvedValue({ _id: new ObjectId(), workspaceId, chargebee: { subscriptionId: 'sub_1' } });
		mocked(countActiveSeatsByClass).mockResolvedValue({ full: 8, approver: 0, manager: 1 });
		mockCoupons(seatCoupon('seat-20', 20));
	});

	it('bills SSO for every current member while paused', async () => {
		process.env.CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY = 'sso-USD-Monthly';
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription());
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());

		await requestWorkspacePause(workspaceId, { kind: 'workspace_admin', id: userId });

		const [, update] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(update.items).toContainEqual({ itemPriceId: 'sso-USD-Monthly', quantity: 9 });
	});

	it('corrects the SSO count once the pause starts', async () => {
		process.env.CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY = 'sso-USD-Monthly';
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());

		await reconcileWorkspacePauses();
		await reconcileWorkspacePauses();

		expect(client.updateChargebeeSubscriptionItems).toHaveBeenCalledTimes(1);
		const [, update, key] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(update).toEqual({
			items: [{ itemPriceId: 'plan-USD-Monthly', quantity: 1 }, { itemPriceId: 'sso-USD-Monthly', quantity: 9 }, { itemPriceId: 'storage-USD-Monthly' }],
			changeOption: 'immediately',
			prorate: true,
		});
		expect(key).toBe('pause-sso:op-1');
		expect(workspace.workspacePause.ssoSyncedAt).toBeInstanceOf(Date);
	});

	it('leaves the SSO count to staff when the paused subscription has another scheduled change', async () => {
		process.env.CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY = 'sso-USD-Monthly';
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems, has_scheduled_changes: true }));

		await reconcileWorkspacePauses();

		expect(client.updateChargebeeSubscriptionItems).not.toHaveBeenCalled();
		expect(workspace.workspacePause.ssoSyncedAt).toBeInstanceOf(Date);
	});

	it('asks to retry a resume while the SSO count is being corrected', async () => {
		workspace.workspacePause = startedPause({ ssoSyncStartedAt: new Date() });
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));

		await expect(resumeWorkspacePause(workspaceId, { quote: await previewQuote(workspaceId) })).rejects.toThrow('Try again in a minute');
		expect(client.changeChargebeeTermEnd).not.toHaveBeenCalled();
	});

	it('keeps a paused workspace readable but blocks changes', async () => {
		workspace.workspacePause = startedPause();
		expect(await assertWorkspaceAccessAllowed(workspaceId, false, true)).toEqual({ allowed: true, paused: true });
		expect(await assertWorkspaceAccessAllowed(workspaceId)).toEqual({ allowed: false, reason: 'Workspace is paused' });

		workspace.workspaceAccessFreeze = { enabled: true };
		expect(await assertWorkspaceAccessAllowed(workspaceId, false, true)).toEqual({ allowed: false, reason: 'Workspace access is frozen' });
	});

	it('schedules removal of seat add-ons at term end and keeps platform, SSO and storage', async () => {
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription());
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());

		await requestWorkspacePause(workspaceId, { kind: 'workspace_admin', id: userId });

		const [subscriptionId, update, key] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(subscriptionId).toBe('sub_1');
		expect(update).toEqual({ items: target, changeOption: 'end_of_term' });
		expect(key).toBe(`pause:${workspace.workspacePause.operationId}`);
		expect(workspace.workspacePause.confirmedAt).toBeInstanceOf(Date);
		expect(workspace.workspacePause).toEqual(expect.objectContaining({
			coupons: [],
			status: 'scheduled',
			startsAt: new Date(1_802_592_000 * 1000),
			target,
		}));
		expect(isWorkspacePaused(workspace, 1_802_591_000 * 1000)).toBe(false);
		expect(isWorkspacePaused(workspace, 1_802_592_000 * 1000)).toBe(true);
	});

	it('refuses to pause over another scheduled change or during offboarding', async () => {
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ has_scheduled_changes: true }));
		mocked(client.retrieveChargebeeSubscriptionWithScheduledChanges).mockResolvedValue(subscription({
			subscription_items: [{ item_price_id: 'other-plan-USD-Monthly', item_type: 'plan', quantity: 1 }],
		}));
		await expect(requestWorkspacePause(workspaceId, { kind: 'workspace_admin', id: userId }))
			.rejects.toBeInstanceOf(PauseConflictError);

		workspace.endedAt = new Date('2030-01-01T00:00:00Z');
		await expect(requestWorkspacePause(workspaceId, { kind: 'workspace_admin', id: userId }))
			.rejects.toThrow('frozen or being offboarded');
		expect(client.updateChargebeeSubscriptionItems).not.toHaveBeenCalled();
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('clears the pause when Chargebee rejects the scheduled change', async () => {
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription());
		mocked(client.updateChargebeeSubscriptionItems).mockRejectedValue(new client.ChargebeeRequestError('bad', 400));

		await expect(requestWorkspacePause(workspaceId, { kind: 'workspace_admin', id: userId })).rejects.toThrow('bad');
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('does not cancel a pause whose schedule may still be in flight', async () => {
		workspace.workspacePause = startedPause({ status: 'scheduled', requestedAt: new Date(), startsAt: new Date(Date.now() + 86_400_000) });
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ current_term_start: Math.floor(Date.now() / 1000) - 86_400 }));

		await expect(cancelWorkspacePause(workspaceId)).rejects.toThrow('still being scheduled');
		expect(workspace.workspacePause).toBeDefined();
	});

	it('rejects a different linked subscription', async () => {
		workspace.workspacePause = startedPause({ subscriptionId: 'sub_old' });

		await expect(resumeWorkspacePause(workspaceId)).rejects.toThrow('linked subscription changed');
		expect(client.changeChargebeeTermEnd).not.toHaveBeenCalled();
	});

	it('cancels only its own scheduled change', async () => {
		workspace.workspacePause = startedPause({ status: 'scheduled', startsAt: new Date(Date.now() + 86_400_000) });
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({
			has_scheduled_changes: true,
			current_term_start: Math.floor(Date.now() / 1000) - 86_400,
		}));
		mocked(client.retrieveChargebeeSubscriptionWithScheduledChanges).mockResolvedValue(
			subscription({ subscription_items: pausedItems.map((item) => (
				item.item_price_id === 'sso-USD-Monthly' ? { ...item, quantity: 20 } : { quantity: 1, ...item }
			)) }),
		);
		await expect(cancelWorkspacePause(workspaceId)).rejects.toThrow('different scheduled change');
		expect(client.removeChargebeeScheduledChanges).not.toHaveBeenCalled();

		mocked(client.retrieveChargebeeSubscriptionWithScheduledChanges).mockResolvedValue(
			subscription({ subscription_items: pausedItems.map((item) => ({ quantity: 1, ...item })) }),
		);
		await cancelWorkspacePause(workspaceId);
		expect(client.removeChargebeeScheduledChanges).toHaveBeenCalledWith('sub_1');
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('resumes by moving the term end to now and adding current seats and live coupons back', async () => {
		workspace.workspacePause = startedPause();
		workspace.workspacePause.coupons.push({ id: 'extra-5' });
		mockCoupons(seatCoupon('seat-20', 20), seatCoupon('extra-5', 5));
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());
		const before = Date.now();

		const quote = await previewQuote(workspaceId);
		expect(mocked(client.estimateChargebeeSubscriptionItems).mock.calls[0][1].couponIds).toEqual(['seat-20']);
		await resumeWorkspacePause(workspaceId, { quote });

		expect(client.closePendingChargebeeInvoices).toHaveBeenCalledWith('sub_1');
		const [termSubscriptionId, termEndsAt, termKey] = mocked(client.changeChargebeeTermEnd).mock.calls[0];
		expect(termSubscriptionId).toBe('sub_1');
		expect(termEndsAt.getTime()).toBeGreaterThanOrEqual(before + 5 * 60 * 1000);
		expect(termEndsAt.getTime()).toBeLessThan(before + 6 * 60 * 1000);
		const [, update, key] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(update).toEqual({
			items: [...target, { itemPriceId: 'user-USD-Monthly', quantity: 8 }],
			changeOption: 'immediately',
			prorate: true,
			couponIds: ['seat-20'],
		});
		expect(termKey).toBe(`resume-term:${key.slice('resume:'.length)}:${Math.floor(termEndsAt.getTime() / 1000)}`);
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('resumes on seat prices in the subscription currency and stops when none is set up', async () => {
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems, currency_code: 'INR' }));
		await expect(previewWorkspaceResume(workspaceId)).rejects.toThrow('No User seat price is set up in INR');

		process.env.CHARGEBEE_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY = 'user-USD-Monthly,user-INR-Monthly';
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());
		await resumeWorkspacePause(workspaceId, { quote: await previewQuote(workspaceId) });

		const [, update] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(update.items).toEqual([...target, { itemPriceId: 'user-INR-Monthly', quantity: 8 }]);
	});

	it('asks for a fresh preview when a discount lapses after the preview', async () => {
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		const quote = await previewQuote(workspaceId);
		mockCoupons({ ...seatCoupon('seat-20', 20), status: 'archived' });

		await expect(resumeWorkspacePause(workspaceId, { quote })).rejects.toThrow('changed since the preview');
		expect(workspace.workspacePause.status).toBe('paused');
		expect(client.changeChargebeeTermEnd).not.toHaveBeenCalled();
	});

	it('waits while the scheduled pause has not been applied by Chargebee', async () => {
		workspace.workspacePause = startedPause({ status: 'scheduled', startsAt: new Date(Date.now() - 60_000) });
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({
			current_term_start: Math.floor(Date.now() / 1000) - 30 * 86_400,
			has_scheduled_changes: true,
		}));

		await expect(resumeWorkspacePause(workspaceId)).rejects.toThrow('still being applied');
		expect(client.updateChargebeeSubscriptionItems).not.toHaveBeenCalled();
	});

	it('retries an unconfirmed resume with the same key and items', async () => {
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		mocked(client.updateChargebeeSubscriptionItems).mockRejectedValueOnce(new Error('timeout'));

		await expect(resumeWorkspacePause(workspaceId, { quote: await previewQuote(workspaceId) })).rejects.toThrow('timeout');
		expect(workspace.workspacePause.status).toBe('resuming');

		mocked(countActiveSeatsByClass).mockResolvedValue({ full: 20, approver: 5, manager: 0 });
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());
		await expect(resumeWorkspacePause(workspaceId)).rejects.toThrow('already in progress');
		await resumeWorkspacePause(workspaceId, { retry: true });
		expect(mocked(client.updateChargebeeSubscriptionItems).mock.calls).toHaveLength(1);
		workspace.workspacePause.updatedAt = new Date(Date.now() - 5 * 60 * 1000);
		await resumeWorkspacePause(workspaceId, { retry: true });

		const [first, second] = mocked(client.updateChargebeeSubscriptionItems).mock.calls;
		expect(second[2]).toBe(first[2]);
		expect(second[1]).toEqual(first[1]);
		expect(client.changeChargebeeTermEnd).toHaveBeenCalledTimes(1);
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('moves the term again with a fresh time when an earlier term change never landed', async () => {
		workspace.workspacePause = startedPause({
			status: 'resuming',
			operationId: 'op-2',
			resumeItems: target,
			resumeTermEndsAt: new Date(Date.now() - 10 * 60 * 1000),
			updatedAt: new Date(Date.now() - 10 * 60 * 1000),
		});
		const nowSeconds = Math.floor(Date.now() / 1000);
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({
			subscription_items: pausedItems,
			current_term_start: nowSeconds - 15 * 86_400,
			current_term_end: nowSeconds + 15 * 86_400,
		}));
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());

		await resumeWorkspacePause(workspaceId, { retry: true });

		const [, termEndsAt, termKey] = mocked(client.changeChargebeeTermEnd).mock.calls[0];
		expect(termEndsAt.getTime()).toBeGreaterThan(Date.now() + 4 * 60 * 1000);
		expect(termKey).toBe(`resume-term:op-2:${Math.floor(termEndsAt.getTime() / 1000)}`);
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('leaves inactive and time-limited coupons for support instead of re-applying them', async () => {
		workspace.workspacePause = startedPause();
		workspace.workspacePause.coupons.push({ id: 'sso' }, { id: 'limited' }, { id: 'invoice' });
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		mockCoupons(
			{ ...seatCoupon('seat-20', 20), status: 'archived' },
			seatCoupon('sso', 10, 'sso-USD-Monthly'),
			{ ...seatCoupon('limited', 10), duration_type: 'limited_period' },
			{ ...seatCoupon('invoice', 10), apply_on: 'invoice_amount' },
		);
		mocked(client.updateChargebeeSubscriptionItems).mockResolvedValue(subscription());

		mocked(client.estimateChargebeeSubscriptionItems).mockResolvedValue(null);
		const preview = await previewWorkspaceResume(workspaceId);
		expect(preview.discountsForSupport).toBe(5);
		await resumeWorkspacePause(workspaceId, { quote: preview.quote });

		const [, update] = mocked(client.updateChargebeeSubscriptionItems).mock.calls[0];
		expect(update.couponIds).toEqual([]);
		expect(workspace.workspacePause).toBeUndefined();
	});

	it('refuses to cancel inside the minute before the pause starts', async () => {
		workspace.workspacePause = startedPause({ status: 'scheduled', confirmedAt: new Date(), startsAt: new Date(Date.now() + 30_000) });

		await expect(cancelWorkspacePause(workspaceId)).rejects.toThrow('starts within a minute');
		expect(client.removeChargebeeScheduledChanges).not.toHaveBeenCalled();
	});

	it('does not clear a pause that started while cancel was in flight', async () => {
		workspace.workspacePause = startedPause({
			status: 'scheduled',
			confirmedAt: new Date(),
			startsAt: new Date(Date.now() + 86_400_000),
		});
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({
			subscription_items: pausedItems,
			current_term_start: Math.floor(Date.now() / 1000) + 86_400,
		}));

		await expect(cancelWorkspacePause(workspaceId)).rejects.toThrow('already started');
		expect(workspace.workspacePause).toBeDefined();
	});

	it('returns to paused when Chargebee rejects the term change', async () => {
		workspace.workspacePause = startedPause();
		mocked(client.retrieveChargebeeSubscription).mockResolvedValue(subscription({ subscription_items: pausedItems }));
		mocked(client.changeChargebeeTermEnd).mockRejectedValue(new client.ChargebeeRequestError('nope', 400));

		await expect(resumeWorkspacePause(workspaceId, { quote: await previewQuote(workspaceId) })).rejects.toThrow('nope');
		expect(workspace.workspacePause.status).toBe('paused');
		expect(workspace.workspacePause.resumeItems).toBeUndefined();
		expect(client.updateChargebeeSubscriptionItems).not.toHaveBeenCalled();
	});

	it('keeps seat limits only while the workspace is paused', () => {
		const account: any = {
			limits: { seats: 10, approverSeats: 2, ssoAllowed: true },
			sso: { enabled: true },
			billingCadence: 'monthly',
			pastDue: false,
		};
		const paused = buildChargebeeMirrorUpdate(account, subscription({ subscription_items: pausedItems }) as any, { paused: true });
		expect(paused.limits).toEqual(expect.objectContaining({ seats: 10, approverSeats: 2 }));

		const removed = buildChargebeeMirrorUpdate(account, subscription({ subscription_items: pausedItems }) as any);
		expect(removed.limits).toEqual(expect.objectContaining({ approverSeats: 0 }));

		const resumed = buildChargebeeMirrorUpdate(account, subscription({
			subscription_items: [...pausedItems, { item_price_id: 'user-USD-Monthly', item_type: 'addon', quantity: 8 }],
		}) as any, { paused: true });
		expect(resumed.limits).toEqual(expect.objectContaining({ seats: 8, approverSeats: 0 }));
	});
});
