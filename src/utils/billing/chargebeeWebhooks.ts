import { ObjectId, type ClientSession, type Db } from 'mongodb';
import {
	BILLING_ACCOUNTS_COLLECTION,
	type BillingAccount,
	type BillingAccountStatus,
	type BillingCadence,
} from '../../models/billing';
import type { SubscriptionCancellation, Workspace } from '../../models/workspace';
import { getDb, withTransaction } from '../db';
import { logError } from '../logger';
import {
	getChargebeeApproverSeatAddonItemPriceIds,
	getChargebeeSeatAddonItemPriceIds,
	getChargebeeSsoAddonItemPriceIds,
	isChargebeeConfigured,
} from '../../config/chargebeeConfig';
import {
	listChargebeeInvoicesForCustomer,
	retrieveChargebeeSubscription,
	type ChargebeeInvoice,
	type ChargebeeSubscription,
	type ChargebeeSubscriptionItem,
} from './chargebeeClient';
import { resolveInvoicePastDue, resolveNextInvoiceDeadline } from './chargebeeBillingDetail';
import { limitsToUsageLimits, normalizeLimits } from './billingAccounts';

export const CHARGEBEE_WEBHOOK_EVENTS_COLLECTION = 'chargebeeWebhookEvents';

let hasEnsuredWebhookIndexes = false;

export const ensureChargebeeWebhookIndexes = async (): Promise<void> => {
	if (hasEnsuredWebhookIndexes) return;

	const db = await getDb();
	await db.collection(CHARGEBEE_WEBHOOK_EVENTS_COLLECTION).createIndex(
		{ eventId: 1 },
		{ unique: true },
	);

	hasEnsuredWebhookIndexes = true;
};

const isDuplicateKeyError = (error: unknown): boolean =>
	typeof error === 'object'
	&& error !== null
	&& 'code' in error
	&& (error as { code?: number }).code === 11000;

const WEBHOOK_CLAIM_LEASE_MS = 5 * 60 * 1000;

export const claimChargebeeWebhook = async (
	eventId: string,
	eventType: string,
	now: Date = new Date(),
): Promise<'claimed' | 'duplicate' | 'in_progress'> => {
	await ensureChargebeeWebhookIndexes();
	const collection = (await getDb()).collection(CHARGEBEE_WEBHOOK_EVENTS_COLLECTION);
	try {
		await collection.insertOne({ eventId, eventType, status: 'processing', claimedAt: now });
		return 'claimed';
	} catch (error) {
		if (!isDuplicateKeyError(error)) throw error;
	}

	const reclaimed = await collection.findOneAndUpdate(
		{ eventId, status: 'processing', claimedAt: { $lt: new Date(now.getTime() - WEBHOOK_CLAIM_LEASE_MS) } },
		{ $set: { claimedAt: now } },
	);
	if (reclaimed) return 'claimed';

	const existing = await collection.findOne({ eventId }, { projection: { status: 1 } });
	return !existing || existing.status === 'processing' ? 'in_progress' : 'duplicate';
};

export const completeChargebeeWebhookClaim = async (eventId: string): Promise<void> => {
	const db = await getDb();
	await db.collection(CHARGEBEE_WEBHOOK_EVENTS_COLLECTION).updateOne(
		{ eventId },
		{ $set: { status: 'processed', processedAt: new Date() } },
	);
};

export const releaseChargebeeWebhookClaim = async (eventId: string): Promise<void> => {
	const db = await getDb();
	await db.collection(CHARGEBEE_WEBHOOK_EVENTS_COLLECTION).deleteOne({ eventId });
};

const unixToDate = (value?: number): Date | undefined => {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	return new Date(value * 1000);
};

const mapBillingCadence = (subscription: ChargebeeSubscription): BillingCadence | undefined => {
	if (subscription.billing_period_unit === 'month') return 'monthly';
	return undefined;
};

const mapAccountStatus = (subscriptionStatus: string, invoicePastDue = false): BillingAccountStatus => {
	if (invoicePastDue) return 'past_due';
	if (subscriptionStatus === 'cancelled') return 'cancelled';
	if (subscriptionStatus === 'active' || subscriptionStatus === 'non_renewing') return 'active';
	if (subscriptionStatus === 'in_trial') return 'pilot';
	return 'active';
};

const subscriptionItems = (subscription: ChargebeeSubscription): ChargebeeSubscriptionItem[] =>
	subscription.subscription_items ?? [];

const findAddonQuantityForId = (
	items: ChargebeeSubscriptionItem[],
	itemPriceId: string,
): number | undefined => {
	if (!itemPriceId) return undefined;
	const match = items.find((item) => item.item_price_id === itemPriceId);
	return typeof match?.quantity === 'number' ? match.quantity : undefined;
};

const findAddonQuantity = (
	items: ChargebeeSubscriptionItem[],
	itemPriceIds: string[],
): number | undefined => {
	for (const itemPriceId of itemPriceIds) {
		const quantity = findAddonQuantityForId(items, itemPriceId);
		if (quantity !== undefined) return quantity;
	}
	return undefined;
};

const hasAddon = (items: ChargebeeSubscriptionItem[], itemPriceIds: string[]): boolean =>
	itemPriceIds.some((itemPriceId) => items.some((item) => item.item_price_id === itemPriceId));

export const resolveSubscriptionSeatQuantity = (
	items: ChargebeeSubscriptionItem[],
	seatItemPriceIds: string[],
	fallbackSeats: number,
): number => {
	const configuredQuantity = findAddonQuantity(items, seatItemPriceIds);
	if (configuredQuantity !== undefined) return configuredQuantity;
	return fallbackSeats;
};

export const purchasedSeatCounts = (subscription: ChargebeeSubscription) => {
	const quantity = (ids: string[]) => subscriptionItems(subscription)
		.filter((item) => ids.includes(item.item_price_id))
		.reduce((total, item) => total + (item.quantity ?? 0), 0);
	return { full: quantity(getChargebeeSeatAddonItemPriceIds()), approver: quantity(getChargebeeApproverSeatAddonItemPriceIds()) };
};

export const isStaleChargebeeSubscriptionEvent = (
	account: BillingAccount,
	subscription: ChargebeeSubscription,
): boolean => {
	const storedVersion = account.chargebee?.resourceVersion;
	const incomingVersion = subscription.resource_version;
	if (storedVersion === undefined || incomingVersion === undefined) return false;
	return incomingVersion < storedVersion;
};

export const resolveChargebeeSubscriptionForMirror = async (
	account: BillingAccount,
	subscription: ChargebeeSubscription,
): Promise<ChargebeeSubscription> => {
	const missingEnd = ['cancelled', 'non_renewing'].includes(subscription.status)
		&& !(subscription.cancelled_at ?? subscription.current_term_end);
	if ((subscription.resource_version != null || !account.chargebee?.subscriptionId)
		&& !missingEnd && !isStaleChargebeeSubscriptionEvent(account, subscription)) {
		return subscription;
	}

	return retrieveChargebeeSubscription(subscription.id);
};

export const buildChargebeeMirrorUpdate = (
	account: BillingAccount,
	subscription: ChargebeeSubscription,
	options: { invoicePastDue?: boolean; paused?: boolean } = {},
): Partial<BillingAccount> => {
	const invoicePastDue = options.invoicePastDue ?? account.pastDue;
	const limits = normalizeLimits(account);
	const items = subscriptionItems(subscription);
	const seatItemPriceIds = getChargebeeSeatAddonItemPriceIds();
	const ssoItemPriceIds = getChargebeeSsoAddonItemPriceIds();
	const planItem = items.find((item) => item.item_type === 'plan') ?? items[0];
	const approverSeatItemPriceIds = getChargebeeApproverSeatAddonItemPriceIds();
	const keepSeats = Boolean(options.paused) && !hasAddon(items, [...seatItemPriceIds, ...approverSeatItemPriceIds]);
	const resolvedSeats = keepSeats ? limits.seats : resolveSubscriptionSeatQuantity(items, seatItemPriceIds, limits.seats);
	const resolvedApproverSeats = approverSeatItemPriceIds.length > 0 && !keepSeats
		? findAddonQuantity(items, approverSeatItemPriceIds) ?? 0
		: limits.approverSeats;
	const ssoPresent = hasAddon(items, ssoItemPriceIds);
	const sso = account.sso ?? { enabled: false };
	const now = new Date();

	return {
		status: mapAccountStatus(subscription.status, invoicePastDue),
		pastDue: invoicePastDue,
		billingCadence: mapBillingCadence(subscription) ?? account.billingCadence,
		limits: {
			...limits,
			seats: resolvedSeats,
			approverSeats: resolvedApproverSeats,
			ssoAllowed: ssoPresent,
		},
		sso: ssoPresent
			? {
				enabled: true,
				enabledAt: sso.enabled ? sso.enabledAt ?? now : now,
				disabledAt: undefined,
			}
			: {
				enabled: false,
				enabledAt: sso.enabledAt,
				disabledAt: sso.enabled ? now : sso.disabledAt,
			},
		chargebee: {
			...(account.chargebee ?? {}),
			customerId: subscription.customer_id,
			subscriptionId: subscription.id,
			subscriptionStatus: subscription.status,
			planId: planItem?.item_price_id ?? subscription.plan_id,
			billingCadence: mapBillingCadence(subscription),
			currentTermStart: unixToDate(subscription.current_term_start),
			currentTermEnd: unixToDate(subscription.current_term_end),
			nextBillingAt: unixToDate(subscription.next_billing_at),
			resourceVersion: subscription.resource_version,
			addOns: items
				.filter((item) => item.item_type === 'addon' || item.item_price_id !== planItem?.item_price_id)
				.map((item) => ({
					itemPriceId: item.item_price_id,
					quantity: item.quantity,
				})),
			lastSyncedAt: now,
			lastSyncError: undefined,
		},
		updatedAt: now,
	};
};

const CHARGEBEE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export const asChargebeeId = (value: unknown): string | null =>
	typeof value === 'string' && CHARGEBEE_ID_PATTERN.test(value) ? value : null;

export const findBillingAccountByChargebeeCustomerId = async (
	customerId: string,
): Promise<(BillingAccount & { _id: ObjectId }) | null> => {
	if (!asChargebeeId(customerId)) return null;
	const db = await getDb();
	const account = await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).findOne({
		'chargebee.customerId': customerId,
	});
	return account?._id ? account as BillingAccount & { _id: ObjectId } : null;
};

export const findBillingAccountByChargebeeSubscriptionId = async (
	subscriptionId: string,
): Promise<(BillingAccount & { _id: ObjectId }) | null> => {
	if (!asChargebeeId(subscriptionId)) return null;
	const db = await getDb();
	const account = await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).findOne({
		'chargebee.subscriptionId': subscriptionId,
	});
	return account?._id ? account as BillingAccount & { _id: ObjectId } : null;
};

export const applyChargebeeSubscriptionMirror = async ({
	account,
	subscription,
	invoices,
}: {
	account: BillingAccount & { _id: ObjectId };
	subscription: ChargebeeSubscription;
	invoices?: ChargebeeInvoice[];
}): Promise<BillingAccount & { _id: ObjectId }> => {
	return withTransaction(async (db, session) => {
		const accounts = db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION);
		const current = await accounts.findOne({ _id: account._id }, { session });
		if (!current || current.chargebee?.subscriptionId !== account.chargebee?.subscriptionId
			|| current.chargebee?.customerId !== subscription.customer_id) {
			throw new Error('Chargebee subscription link changed');
		}
		if (current.chargebee?.subscriptionId === subscription.id) {
			if (isStaleChargebeeSubscriptionEvent(current, subscription)) return current;
			if (current.chargebee.resourceVersion != null && subscription.resource_version == null) {
				throw new Error('Missing Chargebee subscription version');
			}
		} else if (current.chargebee?.subscriptionId) {
			const relink = await db.collection<Workspace>('workspaces').updateOne(
				{ _id: current.workspaceId, workspacePause: { $exists: false }, deletionJobId: { $exists: false },
					billingSyncUntil: { $not: { $gt: new Date() } } },
				{ $set: { contractUpdatedAt: new Date() } },
				{ session },
			);
			if (!relink.matchedCount) throw new Error('Cannot relink a paused workspace or one being deleted');
		}
		await markWorkspacePauseStarted(db, session, current.workspaceId, subscription);
		const update = buildChargebeeMirrorUpdate(current, subscription, {
			invoicePastDue: resolveInvoicePastDue(current, invoices),
			paused: await hasWorkspacePause(db, current.workspaceId, session),
		});
		if (invoices) update.pastDueCheckAt = resolveNextInvoiceDeadline(invoices, current.netTermDays);
		const relinked = current.chargebee?.subscriptionId !== subscription.id;
		await accounts.updateOne(
			{ _id: current._id },
			{ $set: update, ...(relinked && { $unset: { seatSync: '' as const } }) },
			{ session },
		);
		await syncContractEndFromChargebee(db, session, current.workspaceId, subscription);
		return { ...current, ...update };
	});
};

export const hasWorkspacePause = async (db: Db, workspaceId: ObjectId, session?: ClientSession): Promise<boolean> =>
	Boolean(await db.collection<Workspace>('workspaces').findOne(
		{ _id: workspaceId, $or: [
			{ 'workspacePause.status': { $in: ['paused', 'resuming'] } },
			{ 'workspacePause.status': 'scheduled', 'workspacePause.startsAt': { $lte: new Date() } },
		] },
		{ projection: { _id: 1 }, session },
	));

const markWorkspacePauseStarted = async (
	db: Db,
	session: ClientSession,
	workspaceId: ObjectId,
	subscription: ChargebeeSubscription,
): Promise<void> => {
	const termStart = unixToDate(subscription.current_term_start);
	if (!termStart) return;
	if (subscription.has_scheduled_changes) {
		await db.collection<Workspace>('workspaces').updateOne({
			_id: workspaceId,
			'workspacePause.status': 'scheduled',
			'workspacePause.subscriptionId': subscription.id,
			'workspacePause.startsAt': { $gt: termStart },
		}, { $set: { 'workspacePause.purchasedSeats': purchasedSeatCounts(subscription) } }, { session });
		return;
	}
	const seatItemPriceIds = [...getChargebeeSeatAddonItemPriceIds(), ...getChargebeeApproverSeatAddonItemPriceIds()];
	if (hasAddon(subscriptionItems(subscription), seatItemPriceIds)) return;
	await db.collection<Workspace>('workspaces').updateOne({
		_id: workspaceId,
		'workspacePause.status': 'scheduled',
		'workspacePause.subscriptionId': subscription.id,
		'workspacePause.startsAt': { $lte: new Date(termStart.getTime() + 60_000) },
	}, { $set: { 'workspacePause.status': 'paused', 'workspacePause.startedAt': termStart, 'workspacePause.updatedAt': new Date() } }, { session });
};

export const chargebeeContractEnd = (subscription: ChargebeeSubscription): Date | null | undefined => {
	if (['active', 'in_trial'].includes(subscription.status)) return null;
	if (!['cancelled', 'non_renewing'].includes(subscription.status)) return undefined;
	const end = unixToDate(subscription.cancelled_at ?? subscription.current_term_end);
	if (!end || !(end.getTime() > 0)) throw new Error('Missing Chargebee cancellation date');
	return end;
};

export const CANCELLATION_MATCH_MS = 2 * 60 * 1000;

/**
 * Tells whether the end Chargebee has scheduled comes from this app cancellation and not from a later change made elsewhere.
 * @param {SubscriptionCancellation} cancellation Cancellation saved by the app just before it called Chargebee
 * @param {ChargebeeSubscription} subscription Subscription set to end
 * @return {boolean} Whether they are the same cancellation
 */
export const isCancellationOf = (cancellation: SubscriptionCancellation, subscription: ChargebeeSubscription): boolean => {
	const scheduledAt = subscription.cancel_schedule_created_at ?? 0;
	return cancellation.subscriptionId === subscription.id && (cancellation.chargebeeScheduledAt
		? cancellation.chargebeeScheduledAt === scheduledAt
		: Math.abs(scheduledAt * 1000 - cancellation.requestedAt.getTime()) < CANCELLATION_MATCH_MS);
};

const syncContractEndFromChargebee = async (
	db: Db,
	session: ClientSession,
	workspaceId: ObjectId,
	subscription: ChargebeeSubscription,
): Promise<void> => {
	const endedAt = chargebeeContractEnd(subscription);
	if (endedAt === undefined) return;
	const workspaces = db.collection<Workspace>('workspaces');
	const workspace = await workspaces.findOne({ _id: workspaceId }, { session });
	if (subscription.status === 'cancelled' && workspace?.workspacePause?.subscriptionId === subscription.id
		&& (workspace.workspacePause.status === 'scheduled' || !workspace.endedAt || workspace.contractEndSource === 'chargebee')) {
		await workspaces.updateOne({ _id: workspaceId }, { $unset: { workspacePause: '' } }, { session });
	}
	if (subscription.status === 'non_renewing' && workspace?.subscriptionCancellation) {
		await workspaces.updateOne({ _id: workspaceId }, isCancellationOf(workspace.subscriptionCancellation, subscription)
			? { $set: { 'subscriptionCancellation.chargebeeScheduledAt': subscription.cancel_schedule_created_at } }
			: { $unset: { subscriptionCancellation: '' } }, { session });
	}
	if (!workspace || workspace.endedAt?.getTime() === endedAt?.getTime()) return;
	if (workspace.endedAt && workspace.contractEndSource !== 'chargebee') return;
	if (workspace.deletionJobId) throw new Error('Retry contract sync after offboarding unlocks');
	const changed = { contractUpdatedAt: new Date(), 'offboarding.revision': new ObjectId() };
	const result = await workspaces.updateOne({
		_id: workspaceId, deletionJobId: { $exists: false }, endedAt: workspace.endedAt ?? { $exists: false },
	}, endedAt
		? { $set: { endedAt, contractEndSource: 'chargebee', ...changed }, $unset: { 'offboarding.earlyRequest': '' } }
		: { $set: changed, $unset: { endedAt: '', contractEndSource: '', subscriptionCancellation: '', 'offboarding.earlyRequest': '' } }, { session });
	if (!result.matchedCount) throw new Error('Retry contract sync after workspace change');
};

export const syncPastDueFromChargebee = async (subscriptionId: string): Promise<boolean> => {
	const account = await findBillingAccountByChargebeeSubscriptionId(subscriptionId);
	if (!account) return false;

	const subscription = await retrieveChargebeeSubscription(subscriptionId);
	const customerId = account.chargebee?.customerId?.trim() ?? subscription.customer_id;
	const invoices = customerId
		? await listChargebeeInvoicesForCustomer(customerId)
		: undefined;

	if (subscription.resource_version == null) {
		const pastDue = resolveInvoicePastDue(account, invoices);
		const result = await (await getDb()).collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).updateOne(
			{ _id: account._id },
			{ $set: {
				pastDue, status: mapAccountStatus(account.chargebee?.subscriptionStatus ?? subscription.status, pastDue),
				...(invoices && { pastDueCheckAt: resolveNextInvoiceDeadline(invoices, account.netTermDays) }),
			} },
		);
		return result.acknowledged;
	}
	await applyChargebeeSubscriptionMirror({ account, subscription, invoices });
	return true;
};

export const refreshElapsedPastDueChecks = async (now = new Date()): Promise<number> => {
	const db = await getDb();
	const accounts = await db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION)
		.find({ pastDueCheckAt: { $lte: now } }, { projection: { 'chargebee.subscriptionId': 1 } })
		.toArray();
	let refreshed = 0;
	for (const account of accounts) {
		const subscriptionId = account.chargebee?.subscriptionId?.trim();
		if (!subscriptionId) continue;
		try {
			if (await syncPastDueFromChargebee(subscriptionId)) refreshed += 1;
		} catch (error) {
			logError('Past due refresh failed', error);
		}
	}
	return refreshed;
};

export const resolveLiveUsageLimits = async (
	account: BillingAccount & { _id: ObjectId },
) => {
	const subscriptionId = account.chargebee?.subscriptionId?.trim();
	if (!subscriptionId || !isChargebeeConfigured()) return null;

	try {
		const subscription = await retrieveChargebeeSubscription(subscriptionId);
		const mirror = buildChargebeeMirrorUpdate(account, subscription, {
			paused: await hasWorkspacePause(await getDb(), account.workspaceId),
		});
		if (!mirror.limits) return null;

		return limitsToUsageLimits({
			...normalizeLimits(account),
			...mirror.limits,
		});
	} catch {
		return null;
	}
};
