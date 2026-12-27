import { createHash, randomUUID } from 'crypto';
import { ObjectId } from 'mongodb';
import { BILLING_ACCOUNTS_COLLECTION, type BillingAccount } from '../../models/billing';
import type { Workspace, WorkspacePause, WorkspacePauseItem } from '../../models/workspace';
import {
	getChargebeeApproverSeatAddonItemPriceIds,
	getChargebeeSeatAddonItemPriceIds,
	getChargebeeSsoAddonItemPriceIds,
} from '../../config/chargebeeConfig';
import { getDb } from '../db';
import { logError } from '../logger';
import {
	ChargebeeRequestError,
	changeChargebeeTermEnd,
	retrieveChargebeeCoupon,
	retrieveChargebeeItemPrice,
	closePendingChargebeeInvoices,
	estimateChargebeeSubscriptionItems,
	removeChargebeeScheduledChanges,
	retrieveChargebeeSubscription,
	retrieveChargebeeSubscriptionWithScheduledChanges,
	updateChargebeeSubscriptionItems,
	type ChargebeeSubscription,
} from './chargebeeClient';
import { getBillingAccountByWorkspaceId, normalizeLimits } from './billingAccounts';
import { applyChargebeeSubscriptionMirror, purchasedSeatCounts } from './chargebeeWebhooks';
import { endOfBillingPeriod } from './billingPeriod';
import { isWorkspacePaused } from './enforcement';
import { serializeWorkspacePause } from './serializers';
import { countActiveSeatsByClass, type SeatClassCounts } from './usageRecording';

export class PauseConflictError extends Error {}

export type PauseActor = WorkspacePause['requestedBy'];

const RESUME_RETRY_AFTER_MS = 2 * 60 * 1000;
const SCHEDULE_CONFIRM_GRACE_MS = 2 * 60 * 1000;
const TERM_START_TOLERANCE_MS = 60 * 1000;
const RESUME_RENEWAL_DELAY_MS = 5 * 60 * 1000;
const BILLING_SYNC_LEASE_MS = 5 * 60 * 1000;
export const BILLING_SYNCING = 'Billing is updating the subscription. Try again in a few minutes.';
const MISSING_PURCHASED_SEATS = 'Purchased seat counts are unavailable. Contact Uprevit support.';

const workspaces = async () => (await getDb()).collection<Workspace>('workspaces');

const seatItemPriceIds = (): Set<string> =>
	new Set([...getChargebeeSeatAddonItemPriceIds(), ...getChargebeeApproverSeatAddonItemPriceIds()]);

export const requireSeatPrices = () => {
	const full = getChargebeeSeatAddonItemPriceIds();
	const approver = getChargebeeApproverSeatAddonItemPriceIds();
	if (!full.length || !approver.length || full.some((id) => approver.includes(id))
		|| getChargebeeSsoAddonItemPriceIds().some((id) => seatItemPriceIds().has(id))) {
		throw new PauseConflictError('Seat prices are not configured correctly. Contact Uprevit support.');
	}
};

export const isDefinitiveRejection = (error: unknown) =>
	error instanceof ChargebeeRequestError && error.status < 500 && ![408, 409, 429].includes(error.status);

export const recurringItems = (subscription: ChargebeeSubscription): WorkspacePauseItem[] =>
	(subscription.subscription_items ?? [])
		.filter((item) => item.item_type !== 'charge')
		.map((item) => ({
			itemPriceId: item.item_price_id,
			...(typeof item.quantity === 'number' ? { quantity: item.quantity } : {}),
		}));

const matchesTarget = (subscription: ChargebeeSubscription, target: WorkspacePauseItem[]): boolean => {
	const items = recurringItems(subscription);
	const expected = new Set(target.map((item) => item.itemPriceId));
	return items.length === expected.size && items.every((item) => expected.has(item.itemPriceId));
};

export const matchesScheduledTarget = (subscription: ChargebeeSubscription, target: WorkspacePauseItem[]): boolean => {
	const expected = new Map(target.map((item) => [item.itemPriceId, item.quantity]));
	return matchesTarget(subscription, target) && recurringItems(subscription).every((item) =>
		expected.get(item.itemPriceId) === undefined || expected.get(item.itemPriceId) === item.quantity);
};

const isBillingSyncing = (workspace: Workspace): boolean =>
	Boolean(workspace.billingSyncUntil && workspace.billingSyncUntil.getTime() > Date.now());

export const claimBillingSync = async (workspaceId: ObjectId, workspace: Workspace): Promise<Date | null> => {
	if (isBillingSyncing(workspace)) return null;
	const until = new Date(Date.now() + BILLING_SYNC_LEASE_MS);
	const claimed = await (await workspaces()).updateOne(
		{
			_id: workspaceId,
			billingSyncUntil: workspace.billingSyncUntil ?? { $exists: false },
			'workspacePause.operationId': workspace.workspacePause?.operationId ?? { $exists: false },
		},
		{ $set: { billingSyncUntil: until } },
	);
	return claimed.modifiedCount ? until : null;
};

export const releaseBillingSync = async (workspaceId: ObjectId, until: Date): Promise<void> => {
	await (await workspaces()).updateOne(
		{ _id: workspaceId, billingSyncUntil: until },
		{ $unset: { billingSyncUntil: '' } },
	);
};

export const isSeatLimitBlocking = (account: BillingAccount): boolean => {
	const limits = normalizeLimits(account);
	return limits.enabled && limits.enforcementMode === 'block';
};

/**
 * Tells whether a change scheduled for the next renewal touches only seat and SSO quantities, leaving other items, prices
 * and discounts alone.
 * Chargebee drops the discounts of an item that is removed, so a missing discount is expected only then.
 * @param {ChargebeeSubscription} current Subscription as billed now
 * @param {ChargebeeSubscription} scheduled Subscription as it will be after the scheduled change
 * @return {boolean} Whether nothing else changes
 */
export const changesOnlySeats = (current: ChargebeeSubscription, scheduled: ChargebeeSubscription): boolean => {
	const counted = new Set([...seatItemPriceIds(), ...getChargebeeSsoAddonItemPriceIds()]);
	const prices = new Map(current.subscription_items?.map((item) => [item.item_price_id, item.unit_price]));
	const others = (subscription: ChargebeeSubscription) => JSON.stringify((subscription.subscription_items ?? [])
		.filter((item) => item.item_type !== 'charge' && !counted.has(item.item_price_id))
		.map((item) => [item.item_price_id, item.quantity ?? 1, item.unit_price])
		.sort());
	const removesItem = [...prices.keys()].some((id) => counted.has(id)
		&& !scheduled.subscription_items?.some((item) => item.item_price_id === id));
	const discounts = (subscription: ChargebeeSubscription) =>
		[...(subscription.coupons ?? []).map((coupon) => coupon.coupon_id), ...(subscription.discounts ?? []).map((discount) => discount.id)];
	return (scheduled.changes_scheduled_at ?? current.current_term_end) === current.current_term_end
		&& others(current) === others(scheduled)
		&& (scheduled.subscription_items ?? []).every((item) => !counted.has(item.item_price_id)
			|| !prices.has(item.item_price_id) || prices.get(item.item_price_id) === item.unit_price)
		&& discounts(scheduled).every((id) => discounts(current).includes(id))
		&& (removesItem || discounts(scheduled).length === discounts(current).length);
};

export const isOwnSeatChange = (
	account: BillingAccount,
	current: ChargebeeSubscription,
	scheduled: ChargebeeSubscription,
): boolean => changesOnlySeats(current, scheduled)
	&& account.seatSync?.renewsAt === current.current_term_end
	&& Boolean(account.seatSync?.targets?.some((target) => matchesScheduledTarget(scheduled, target)));

/**
 * Picks the configured item price that matches the subscription's own currency and billing period.
 * @param {string[]} itemPriceIds Configured item price ids
 * @param {ChargebeeSubscription} subscription Subscription the item is added to
 * @param {string} label Item name for the error
 * @return {Promise<string>} Matching item price id
 */
export const findSubscriptionItemPriceId = async (
	itemPriceIds: string[],
	subscription: ChargebeeSubscription,
	label: string,
): Promise<string> => {
	for (const itemPriceId of itemPriceIds) {
		const price = await retrieveChargebeeItemPrice(itemPriceId).catch((error) => {
			if (error instanceof ChargebeeRequestError && error.status === 404) return null;
			throw error;
		});
		if (price?.status === 'active' && price.currency_code === subscription.currency_code
			&& price.period === subscription.billing_period && price.period_unit === subscription.billing_period_unit) {
			return itemPriceId;
		}
	}
	throw new PauseConflictError(
		`No ${label} price is set up in ${subscription.currency_code ?? 'the subscription currency'}. Contact Uprevit support.`,
	);
};

const hasStarted = (subscription: ChargebeeSubscription, pause: WorkspacePause): boolean =>
	(subscription.current_term_start ?? 0) * 1000 + TERM_START_TOLERANCE_MS >= pause.startsAt.getTime();

export const buildPauseTarget = (subscription: ChargebeeSubscription, counts: SeatClassCounts): WorkspacePauseItem[] => {
	const seats = seatItemPriceIds();
	const sso = new Set(getChargebeeSsoAddonItemPriceIds());
	const people = counts.full + counts.approver + counts.manager;
	return recurringItems(subscription)
		.filter((item) => !seats.has(item.itemPriceId))
		.map((item) => (sso.has(item.itemPriceId) ? { ...item, quantity: people } : item));
};

const pauseBlocker = (workspace: Workspace): string | null =>
	workspace.deletionJobId || workspace.endedAt
		|| workspace.workspaceAccessFreeze?.enabled || workspace.workspaceUsageFreeze?.enabled
		? 'Pause is not available while the workspace is frozen or being offboarded'
		: null;

const pauseGuard = (workspace: Workspace) => ({
	deletionJobId: { $exists: false },
	endedAt: { $exists: false },
	contractUpdatedAt: workspace.contractUpdatedAt ?? { $exists: false },
	billingSyncUntil: workspace.billingSyncUntil ?? { $exists: false },
	'workspaceAccessFreeze.enabled': workspace.workspaceAccessFreeze?.enabled ?? { $exists: false },
	'workspaceUsageFreeze.enabled': workspace.workspaceUsageFreeze?.enabled ?? { $exists: false },
});

export const loadPauseContext = async (workspaceId: ObjectId) => {
	const workspace = await (await workspaces()).findOne({ _id: workspaceId });
	if (!workspace) throw new PauseConflictError('Workspace not found');
	if (isBillingSyncing(workspace)) throw new PauseConflictError(BILLING_SYNCING);
	const account = await getBillingAccountByWorkspaceId(workspaceId);
	const subscriptionId = account?.chargebee?.subscriptionId?.trim();
	if (!account || !subscriptionId) throw new PauseConflictError('Workspace has no linked subscription');
	if (workspace.workspacePause && workspace.workspacePause.subscriptionId !== subscriptionId) {
		throw new PauseConflictError('The linked subscription changed during the pause. Contact Uprevit support.');
	}
	return { workspace, account, subscriptionId };
};

const findScheduledChange = async (pause: WorkspacePause): Promise<'started' | 'none' | 'pause' | 'edited' | 'other'> => {
	const current = await retrieveChargebeeSubscription(pause.subscriptionId);
	if (hasStarted(current, pause)) return 'started';
	if (!current.has_scheduled_changes) return 'none';
	const scheduled = await retrieveChargebeeSubscriptionWithScheduledChanges(pause.subscriptionId);
	if (!matchesScheduledTarget(scheduled, pause.target)) return 'other';
	return changesOnlySeats(current, scheduled) ? 'pause' : 'edited';
};

const confirmPause = async (workspaceId: ObjectId, operationId: string): Promise<void> => {
	await (await workspaces()).updateOne(
		{ _id: workspaceId, 'workspacePause.operationId': operationId },
		{ $set: { 'workspacePause.confirmedAt': new Date() } },
	);
};

const isAwaitingConfirmation = (pause: WorkspacePause, now = Date.now()): boolean =>
	!pause.confirmedAt && now - pause.requestedAt.getTime() < SCHEDULE_CONFIRM_GRACE_MS;

const clearScheduledPause = async (workspaceId: ObjectId, operationId?: string, beforeStart = true, lease?: Date): Promise<boolean> => {
	const result = await (await workspaces()).updateOne(
		{
			_id: workspaceId,
			'workspacePause.operationId': operationId,
			'workspacePause.status': 'scheduled',
			billingSyncUntil: lease ?? { $exists: false },
			...(beforeStart ? { 'workspacePause.startsAt': { $gt: new Date(Date.now() + TERM_START_TOLERANCE_MS) } } : {}),
		},
		{ $unset: { workspacePause: '' } },
	);
	return result.modifiedCount > 0;
};

export const requestWorkspacePause = async (workspaceId: ObjectId, actor: PauseActor): Promise<Workspace> => {
	const { workspace, account, subscriptionId } = await loadPauseContext(workspaceId);
	if (workspace.workspacePause) throw new PauseConflictError('A pause is already scheduled or active');
	if (workspace.billingSyncUntil) throw new PauseConflictError(BILLING_SYNCING);
	const blocker = pauseBlocker(workspace);
	if (blocker) throw new PauseConflictError(blocker);
	requireSeatPrices();

	const subscription = await retrieveChargebeeSubscription(subscriptionId);
	if (subscription.status !== 'active' || !subscription.current_term_end) {
		throw new PauseConflictError('Only an active subscription can be paused');
	}
	if (subscription.has_scheduled_changes && !isOwnSeatChange(
		account, subscription, await retrieveChargebeeSubscriptionWithScheduledChanges(subscriptionId),
	)) {
		throw new PauseConflictError('The subscription already has a scheduled change. Contact Uprevit support.');
	}
	const ssoItems = recurringItems(subscription).filter((item) => getChargebeeSsoAddonItemPriceIds().includes(item.itemPriceId));
	if (ssoItems.length > 1 || (account.sso && account.sso.enabled !== Boolean(ssoItems.length))) {
		throw new PauseConflictError('The subscription does not match workspace SSO settings. Contact Uprevit support.');
	}

	const counts = await countActiveSeatsByClass(workspaceId);
	const now = new Date();
	if (subscription.current_term_end * 1000 <= now.getTime() + TERM_START_TOLERANCE_MS) {
		throw new PauseConflictError('The subscription is renewing. Try again after renewal.');
	}
	const pause: WorkspacePause = {
		status: 'scheduled',
		requestedAt: now,
		requestedBy: actor,
		subscriptionId,
		startsAt: new Date(subscription.current_term_end * 1000),
		target: buildPauseTarget(subscription, counts),
		purchasedSeats: purchasedSeatCounts(subscription),
		coupons: (subscription.coupons ?? []).map((coupon) => ({
			id: coupon.coupon_id,
			...(coupon.apply_till ? { applyTill: new Date(coupon.apply_till * 1000) } : {}),
		})),
		operationId: randomUUID(),
		updatedAt: now,
	};
	await (await getDb()).collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).updateOne(
		{ workspaceId, seatSync: { $exists: true } },
		{ $set: { 'seatSync.checkedAt': new Date(0) } },
	);
	const claimed = await (await workspaces()).findOneAndUpdate(
		{ _id: workspaceId, workspacePause: { $exists: false }, ...pauseGuard(workspace) },
		{ $set: { workspacePause: pause } },
		{ returnDocument: 'after' },
	);
	if (!claimed) throw new PauseConflictError('Workspace changed. Refresh and try again.');

	try {
		await updateChargebeeSubscriptionItems(
			subscriptionId,
			{ items: pause.target, changeOption: 'end_of_term' },
			`pause:${pause.operationId}`,
		);
	} catch (error) {
		if (isDefinitiveRejection(error)) {
			await clearScheduledPause(workspaceId, pause.operationId, false);
			throw error;
		}
		const applied = await findScheduledChange(pause).catch(() => 'unknown');
		if (applied !== 'pause') {
			throw new PauseConflictError('Billing has not confirmed the pause. Check its status again in a few minutes.');
		}
	}
	await confirmPause(workspaceId, pause.operationId as string);
	return claimed;
};

export const cancelWorkspacePause = async (workspaceId: ObjectId): Promise<void> => {
	const { workspace } = await loadPauseContext(workspaceId);
	const pause = workspace.workspacePause;
	if (!pause || isWorkspacePaused(workspace)) {
		throw new PauseConflictError('Only a pause that has not started can be cancelled');
	}
	if (workspace.endedAt) throw new PauseConflictError('The subscription is set to end. Keep it before cancelling the pause.');

	if (pause.startsAt.getTime() <= Date.now() + TERM_START_TOLERANCE_MS) {
		throw new PauseConflictError('The pause starts within a minute. Resume it once it has started.');
	}
	const lease = workspace.billingSyncUntil ? null : await claimBillingSync(workspaceId, workspace);
	if (!lease) throw new PauseConflictError(BILLING_SYNCING);
	try {
		await cancelScheduledPause(workspaceId, pause, lease);
	} finally {
		await releaseBillingSync(workspaceId, lease);
	}
};

const cancelScheduledPause = async (workspaceId: ObjectId, pause: WorkspacePause, lease: Date): Promise<void> => {
	const scheduled = await findScheduledChange(pause);
	if (scheduled === 'started') throw new PauseConflictError('The pause has already started. Resume it instead.');
	if (scheduled === 'none' && isAwaitingConfirmation(pause)) {
		throw new PauseConflictError('The pause is still being scheduled. Try again in a minute.');
	}
	if (scheduled === 'other' || scheduled === 'edited') {
		throw new PauseConflictError('The subscription has a different scheduled change. Contact Uprevit support.');
	}
	if (scheduled === 'pause') await removeChargebeeScheduledChanges(pause.subscriptionId);
	if (!await clearScheduledPause(workspaceId, pause.operationId, scheduled !== 'pause', lease)) {
		throw new PauseConflictError('The pause has already started. Resume it instead.');
	}
};

const buildResumeItems = async (
	account: BillingAccount,
	pause: WorkspacePause,
	subscription: ChargebeeSubscription,
): Promise<WorkspacePauseItem[]> => {
	requireSeatPrices();
	const counts = await countActiveSeatsByClass(account.workspaceId);
	const seats = isSeatLimitBlocking(account) ? pause.purchasedSeats : counts;
	if (!seats) throw new PauseConflictError(MISSING_PURCHASED_SEATS);
	const items = buildPauseTarget(subscription, counts);
	if (seats.full > 0) {
		items.push({
			itemPriceId: await findSubscriptionItemPriceId(getChargebeeSeatAddonItemPriceIds(), subscription, 'User seat'),
			quantity: seats.full,
		});
	}
	if (seats.approver > 0) {
		items.push({
			itemPriceId: await findSubscriptionItemPriceId(getChargebeeApproverSeatAddonItemPriceIds(), subscription, 'Approver seat'),
			quantity: seats.approver,
		});
	}
	return items;
};

const assertResumable = async (workspace: Workspace): Promise<{ pause: WorkspacePause; subscription?: ChargebeeSubscription }> => {
	const pause = workspace.workspacePause;
	if (!pause) throw new PauseConflictError('Workspace is not paused');
	const blocker = pauseBlocker(workspace);
	if (blocker) throw new PauseConflictError(blocker.replace('Pause is', 'Resume is'));
	if (!isWorkspacePaused(workspace)) throw new PauseConflictError('The pause has not started yet. Cancel it instead.');
	if (pause.status === 'resuming') return { pause };

	const subscription = await retrieveChargebeeSubscription(pause.subscriptionId);
	if (subscription.status !== 'active' || subscription.has_scheduled_changes || !hasStarted(subscription, pause)
		|| !matchesTarget(subscription, pause.target)) {
		throw new PauseConflictError('The pause is still being applied. Try again in a few minutes.');
	}
	return { pause, subscription };
};

const resolveResumeCoupons = async (pause: WorkspacePause, now = Date.now()) => {
	const apply: string[] = [];
	const support: string[] = [];
	const discounts = new Map<string, number>();
	const seats = seatItemPriceIds();
	for (const coupon of pause.coupons ?? []) {
		if (coupon.applyTill) {
			if (coupon.applyTill.getTime() > now) support.push(coupon.id);
			continue;
		}
		const live = await retrieveChargebeeCoupon(coupon.id);
		const amounts = Object.entries(live?.discounts ?? {});
		if (live?.status === 'active' && amounts.every(([id, percent]) =>
			seats.has(id) && (discounts.get(id) ?? 0) + percent <= 20)) {
			apply.push(coupon.id);
			for (const [id, percent] of amounts) discounts.set(id, (discounts.get(id) ?? 0) + percent);
		} else support.push(coupon.id);
	}
	return { apply, support };
};

const resumeQuote = (items: WorkspacePauseItem[], couponIds: string[]): string =>
	createHash('sha256').update(JSON.stringify({ items, couponIds })).digest('hex').slice(0, 16);

const isPendingInvoiceError = (error: unknown): boolean =>
	error instanceof ChargebeeRequestError && error.status < 500 && error.message.includes('needs to be closed');

export const previewWorkspaceResume = async (workspaceId: ObjectId) => {
	const { workspace, account } = await loadPauseContext(workspaceId);
	const { pause, subscription } = await assertResumable(workspace);
	if (isSeatLimitBlocking(account) && !pause.purchasedSeats) throw new PauseConflictError(MISSING_PURCHASED_SEATS);
	const items = pause.resumeItems ?? await buildResumeItems(account, pause, subscription as ChargebeeSubscription);
	const coupons = pause.resumeCouponIds
		? { apply: pause.resumeCouponIds, support: [] }
		: await resolveResumeCoupons(pause);
	const estimate = await estimateChargebeeSubscriptionItems(pause.subscriptionId, {
		items,
		changeOption: 'immediately',
		prorate: true,
		forceTermReset: true,
		couponIds: coupons.apply,
	}).catch((error) => {
		if (isPendingInvoiceError(error)) return null;
		throw error;
	});
	const seatsFor = (itemPriceIds: string[]) => items.find((item) => itemPriceIds.includes(item.itemPriceId))?.quantity ?? 0;
	return {
		currencyCode: estimate?.invoice_estimate?.currency_code ?? null,
		amountDue: estimate ? estimate.invoice_estimate?.amount_due ?? 0 : null,
		credits: estimate
			? (estimate.credit_note_estimates ?? []).reduce((sum, note) => sum + (note.total ?? 0), 0)
			: null,
		discountsForSupport: coupons.support.length,
		quote: resumeQuote(items, coupons.apply),
		nextBillingAt: new Date(endOfBillingPeriod(new Date(Date.now() + RESUME_RENEWAL_DELAY_MS), 'monthly').getTime() + 1).toISOString(),
		seats: {
			full: seatsFor(getChargebeeSeatAddonItemPriceIds()),
			approver: seatsFor(getChargebeeApproverSeatAddonItemPriceIds()),
		},
	};
};

const isTermMovedTo = (subscription: ChargebeeSubscription, termEndsAt: Date): boolean => {
	const target = Math.floor(termEndsAt.getTime() / 1000);
	return subscription.current_term_end === target || (subscription.current_term_start ?? 0) >= target;
};

const canReuseMovedTerm = (pause: WorkspacePause, subscription?: ChargebeeSubscription): boolean => {
	if (!pause.resumeTermMoved || !pause.resumeTermEndsAt) return false;
	if (pause.status === 'resuming') return true;
	const end = pause.resumeTermEndsAt;
	return Boolean(subscription && isTermMovedTo(subscription, end)
		&& (end.getTime() >= Date.now() || end.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)));
};

export const resumeWorkspacePause = async (
	workspaceId: ObjectId,
	{ retry = false, quote }: { retry?: boolean; quote?: string } = {},
): Promise<void> => {
	const { workspace, account } = await loadPauseContext(workspaceId);
	const { pause, subscription: current } = await assertResumable(workspace);
	let operationId = pause.operationId as string;
	let items = pause.resumeItems ?? [];
	let couponIds = pause.resumeCouponIds ?? [];
	let termMoved = canReuseMovedTerm(pause, current);
	let leaseTime: Date;

	if (pause.status === 'resuming') {
		if (!retry) throw new PauseConflictError('Resume is already in progress');
		leaseTime = new Date();
		const leased = await (await workspaces()).updateOne(
			{
				_id: workspaceId,
				'workspacePause.operationId': operationId,
				'workspacePause.status': 'resuming',
				...pauseGuard(workspace),
				'workspacePause.updatedAt': { $lt: new Date(Date.now() - RESUME_RETRY_AFTER_MS) },
			},
			{ $set: { 'workspacePause.updatedAt': leaseTime } },
		);
		if (!leased.modifiedCount) return;
	} else {
		if (pause.ssoSyncStartedAt && !pause.ssoSyncedAt && Date.now() - pause.ssoSyncStartedAt.getTime() < RESUME_RETRY_AFTER_MS) {
			throw new PauseConflictError('Billing is updating the paused subscription. Try again in a minute.');
		}
		operationId = randomUUID();
		items = await buildResumeItems(account, pause, current as ChargebeeSubscription);
		const coupons = await resolveResumeCoupons(pause);
		couponIds = coupons.apply;
		if (quote !== resumeQuote(items, couponIds)) {
			throw new PauseConflictError('Seats or discounts changed since the preview. Review the amount again.');
		}
		if (coupons.support.length) {
			logError('Seat discounts were not re-applied on resume; re-apply them in Chargebee', new Error('Coupon needs support'), {
				workspaceId: workspaceId.toString(),
				couponIds: coupons.support,
			});
		}
		leaseTime = new Date();
		const claimed = await (await workspaces()).updateOne(
			{
				_id: workspaceId,
				'workspacePause.operationId': pause.operationId,
				'workspacePause.status': pause.status,
				'workspacePause.updatedAt': pause.updatedAt,
				...pauseGuard(workspace),
			},
			{ $set: {
				'workspacePause.status': 'resuming',
				'workspacePause.operationId': operationId,
				'workspacePause.resumeItems': items,
				'workspacePause.resumeCouponIds': couponIds,
				'workspacePause.updatedAt': leaseTime,
			}, ...(!termMoved && { $unset: { 'workspacePause.resumeTermMoved': '' as const, 'workspacePause.resumeTermEndsAt': '' as const } }) },
		);
		if (!claimed.modifiedCount) throw new PauseConflictError('Resume is already in progress');
	}

	const lease = { _id: workspaceId, 'workspacePause.operationId': operationId, 'workspacePause.updatedAt': leaseTime };
	const finish = async (subscription: ChargebeeSubscription) => {
		const cleared = await (await workspaces()).updateOne(lease, { $unset: { workspacePause: '' } });
		if (!cleared.modifiedCount) return;
		await applyChargebeeSubscriptionMirror({ account, subscription }).catch((error) => {
			logError('Mirror after resume failed', error, { workspaceId: workspaceId.toString() });
		});
	};
	if (pause.status === 'resuming') {
		const live = await retrieveChargebeeSubscription(pause.subscriptionId);
		if (live.status !== 'active' || live.has_scheduled_changes || !items.length) {
			throw new PauseConflictError('Subscription changed during resume. Contact Uprevit support.');
		}
		if (pause.resumeTermEndsAt) termMoved ||= isTermMovedTo(live, pause.resumeTermEndsAt);
		if (termMoved && matchesScheduledTarget(live, items)
			&& couponIds.every((id) => live.coupons?.some((coupon) => coupon.coupon_id === id))) {
			return finish(live);
		}
		if (isSeatLimitBlocking(account) && !pause.purchasedSeats) throw new PauseConflictError(MISSING_PURCHASED_SEATS);
		if (!matchesTarget(live, pause.target)) {
			throw new PauseConflictError('Subscription items changed during resume. Contact Uprevit support.');
		}
	}
	try {
		if (!termMoved) {
			const termEndsAt = new Date(Date.now() + RESUME_RENEWAL_DELAY_MS);
			const saved = await (await workspaces()).updateOne(
				lease,
				{ $set: { 'workspacePause.resumeTermEndsAt': termEndsAt } },
			);
			if (!saved.matchedCount) return;
			await closePendingChargebeeInvoices(pause.subscriptionId);
			await changeChargebeeTermEnd(
				pause.subscriptionId,
				termEndsAt,
				`resume-term:${operationId}:${Math.floor(termEndsAt.getTime() / 1000)}`,
			);
			termMoved = true;
			const moved = await (await workspaces()).updateOne(
				lease,
				{ $set: { 'workspacePause.resumeTermMoved': true } },
			);
			if (!moved.matchedCount) return;
		}
		await closePendingChargebeeInvoices(pause.subscriptionId);
		const subscription = await updateChargebeeSubscriptionItems(
			pause.subscriptionId,
			{ items, changeOption: 'immediately', prorate: true, couponIds },
			`resume:${operationId}`,
		);
		await finish(subscription);
	} catch (error) {
		if (isDefinitiveRejection(error)) {
			await (await workspaces()).updateOne(
				lease,
				{
					$set: { 'workspacePause.status': 'paused', 'workspacePause.updatedAt': new Date() },
					$unset: {
						'workspacePause.resumeItems': '',
						'workspacePause.resumeCouponIds': '',
						...(!termMoved && { 'workspacePause.resumeTermEndsAt': '' as const, 'workspacePause.resumeTermMoved': '' as const }),
					},
				},
			);
		}
		throw error;
	}
};

export type WorkspacePauseAction = 'request' | 'cancel' | 'preview' | 'resume';

const PAUSE_ACTIONS: WorkspacePauseAction[] = ['request', 'cancel', 'preview', 'resume'];

export const parsePauseAction = (body: string | null): { action: WorkspacePauseAction; quote?: string } | null => {
	try {
		const { action, quote } = JSON.parse(body ?? '') as { action?: unknown; quote?: unknown };
		if (!PAUSE_ACTIONS.includes(action as WorkspacePauseAction)) return null;
		return { action: action as WorkspacePauseAction, ...(typeof quote === 'string' ? { quote } : {}) };
	} catch {
		return null;
	}
};

export const runWorkspacePauseAction = async (
	workspaceId: ObjectId,
	{ action, quote }: { action: WorkspacePauseAction; quote?: string },
	actor: PauseActor,
): Promise<{ pause: ReturnType<typeof serializeWorkspacePause>; preview?: Awaited<ReturnType<typeof previewWorkspaceResume>> }> => {
	if (action === 'preview') {
		const preview = await previewWorkspaceResume(workspaceId);
		const workspace = await (await workspaces()).findOne({ _id: workspaceId });
		return { pause: workspace ? serializeWorkspacePause(workspace) : null, preview };
	}
	if (action === 'request') await requestWorkspacePause(workspaceId, actor);
	if (action === 'cancel') await cancelWorkspacePause(workspaceId);
	if (action === 'resume') await resumeWorkspacePause(workspaceId, { quote });
	const workspace = await (await workspaces()).findOne({ _id: workspaceId });
	return { pause: workspace ? serializeWorkspacePause(workspace) : null };
};

const syncPausedSso = async (workspaceId: ObjectId, pause: WorkspacePause, subscription: ChargebeeSubscription): Promise<void> => {
	const seats = seatItemPriceIds();
	if (!hasStarted(subscription, pause) || recurringItems(subscription).some((item) => seats.has(item.itemPriceId))) return;
	if (pause.ssoSyncStartedAt && Date.now() - pause.ssoSyncStartedAt.getTime() < RESUME_RETRY_AFTER_MS) return;
	const claimed = await (await workspaces()).updateOne(
		{
			_id: workspaceId,
			'workspacePause.operationId': pause.operationId,
			'workspacePause.status': pause.status,
			'workspacePause.updatedAt': pause.updatedAt,
		},
		{ $set: { 'workspacePause.ssoSyncStartedAt': new Date(), 'workspacePause.updatedAt': new Date() } },
	);
	if (!claimed.modifiedCount) return;

	const live = await retrieveChargebeeSubscription(pause.subscriptionId);
	const items = recurringItems(live);
	const sso = new Set(getChargebeeSsoAddonItemPriceIds());
	const target = buildPauseTarget(live, await countActiveSeatsByClass(workspaceId));
	const quantities = new Map(target.map((item) => [item.itemPriceId, item.quantity]));
	const stale = items.some((item) => sso.has(item.itemPriceId) && item.quantity !== quantities.get(item.itemPriceId));
	if (stale && (live.status !== 'active' || live.has_scheduled_changes || !matchesTarget(live, pause.target))) {
		logError('Paused SSO count not corrected; the subscription changed in Chargebee', new Error('Subscription changed'), {
			workspaceId: workspaceId.toString(),
		});
	} else if (stale) {
		await updateChargebeeSubscriptionItems(
			pause.subscriptionId,
			{ items: target, changeOption: 'immediately', prorate: true },
			`pause-sso:${pause.operationId}`,
		);
	}
	await (await workspaces()).updateOne(
		{ _id: workspaceId, 'workspacePause.operationId': pause.operationId },
		{ $set: { 'workspacePause.ssoSyncedAt': new Date() } },
	);
};

/**
 * Confirms scheduled pauses against Chargebee and finishes resumes whose outcome was not confirmed.
 * @param {Date} now Current time
 * @return {Promise<object>} Workspaces reconciled and failed
 */
export const reconcileWorkspacePauses = async (now = new Date()) => {
	const pending = await (await workspaces()).find(
		{ workspacePause: { $exists: true } },
		{ projection: { _id: 1, workspacePause: 1, endedAt: 1 } },
	).toArray();
	let reconciled = 0;
	let failed = 0;

	for (const { _id: workspaceId, workspacePause: pause, endedAt } of pending) {
		if (!workspaceId || !pause || endedAt) continue;
		try {
			if (pause.status === 'resuming') {
				if (now.getTime() - pause.updatedAt.getTime() < RESUME_RETRY_AFTER_MS) continue;
				await resumeWorkspacePause(workspaceId, { retry: true });
			} else if (pause.status === 'scheduled' && pause.startsAt > now) {
				if (isAwaitingConfirmation(pause, now.getTime())) continue;
				const scheduled = await findScheduledChange(pause);
				if (scheduled === 'pause' && !pause.confirmedAt) await confirmPause(workspaceId, pause.operationId as string);
				if ((scheduled === 'none' || scheduled === 'other') && await clearScheduledPause(workspaceId, pause.operationId)) {
					logError('Scheduled pause no longer exists in Chargebee; pause cleared', new Error(scheduled), {
						workspaceId: workspaceId.toString(),
					});
				}
			} else if (pause.status === 'scheduled') {
				const account = await getBillingAccountByWorkspaceId(workspaceId);
				if (!account || account.chargebee?.subscriptionId !== pause.subscriptionId) continue;
				const subscription = await retrieveChargebeeSubscription(pause.subscriptionId);
				const seats = seatItemPriceIds();
				if (hasStarted(subscription, pause) && recurringItems(subscription).some((item) => seats.has(item.itemPriceId))) {
					await (await workspaces()).updateOne(
						{ _id: workspaceId, 'workspacePause.operationId': pause.operationId, 'workspacePause.status': 'scheduled' },
						{ $unset: { workspacePause: '' } },
					);
					logError('Pause did not apply in Chargebee; workspace unblocked', new Error('Subscription still has seats'), {
						workspaceId: workspaceId.toString(),
					});
					continue;
				}
				await applyChargebeeSubscriptionMirror({ account, subscription });
				const updated = await (await workspaces()).findOne({
					_id: workspaceId, 'workspacePause.operationId': pause.operationId, 'workspacePause.status': 'paused',
				}, { projection: { workspacePause: 1 } });
				if (updated?.workspacePause && !updated.workspacePause.ssoSyncedAt) {
					await syncPausedSso(workspaceId, updated.workspacePause, subscription);
				}
			} else if (pause.status === 'paused' && !pause.ssoSyncedAt) {
				await syncPausedSso(workspaceId, pause, await retrieveChargebeeSubscription(pause.subscriptionId));
			} else {
				continue;
			}
			reconciled += 1;
		} catch (error) {
			failed += 1;
			logError('Workspace pause reconcile failed', error, { workspaceId: workspaceId.toString() });
		}
	}

	return { reconciled, failed };
};
