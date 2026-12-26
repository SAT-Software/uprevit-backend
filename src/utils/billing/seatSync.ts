import { ObjectId } from 'mongodb';
import {
	getChargebeeApproverSeatAddonItemPriceIds,
	getChargebeeSeatAddonItemPriceIds,
	getChargebeeSsoAddonItemPriceIds,
	isChargebeeConfigured,
} from '../../config/chargebeeConfig';
import { BILLING_ACCOUNTS_COLLECTION, type BillingAccount } from '../../models/billing';
import type { Workspace, WorkspacePauseItem } from '../../models/workspace';
import { getDb } from '../db';
import { logError } from '../logger';
import {
	removeChargebeeScheduledChanges,
	retrieveChargebeeSubscription,
	retrieveChargebeeSubscriptionWithScheduledChanges,
	updateChargebeeSubscriptionItems,
	type ChargebeeSubscription,
} from './chargebeeClient';
import { getBillingAccountByWorkspaceId } from './billingAccounts';
import { applyChargebeeSubscriptionMirror, isCancellationOf } from './chargebeeWebhooks';
import { getWorkspaceById, isContractEnded, isWorkspacePaused } from './enforcement';
import {
	PauseConflictError,
	buildPauseTarget,
	changesOnlySeats,
	claimBillingSync,
	findSubscriptionItemPriceId,
	isOwnSeatChange,
	isSeatLimitBlocking,
	matchesScheduledTarget,
	recurringItems,
	releaseBillingSync,
	requireSeatPrices,
} from './pause';
import { countActiveSeatsByClass, type SeatClassCounts } from './usageRecording';

type LinkedAccount = BillingAccount & { _id: ObjectId };

const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
const RENEWAL_MARGIN_MS = 60 * 1000;
const RESCHEDULE_MARGIN_MS = 25 * 60 * 1000;

const billingAccounts = async () => (await getDb()).collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION);

const buildSyncKey = (account: BillingAccount, workspace: Workspace, counts: SeatClassCounts): string => JSON.stringify([
	account.chargebee?.subscriptionId,
	account.chargebee?.subscriptionStatus,
	counts.full,
	counts.approver,
	counts.manager,
	workspace.workspacePause?.operationId ?? null,
	account.sso?.enabled ?? false,
	isSeatLimitBlocking(account),
]);

const planItemChanges = async (account: BillingAccount, subscription: ChargebeeSubscription, counts: SeatClassCounts) => {
	const keepSeats = isSeatLimitBlocking(account);
	const now = recurringItems(subscription);
	const wanted = new Map<string, number>();
	let raises = false;
	let lowers = false;
	const classes = [
		{ label: 'User seat', ids: getChargebeeSeatAddonItemPriceIds(), count: counts.full, seat: true },
		{ label: 'Approver seat', ids: getChargebeeApproverSeatAddonItemPriceIds(), count: counts.approver, seat: true },
		{ label: 'SSO', ids: getChargebeeSsoAddonItemPriceIds(), count: counts.full + counts.approver + counts.manager, seat: false },
	];
	for (const { label, ids, count, seat } of classes) {
		const present = now.filter((item) => ids.includes(item.itemPriceId));
		if (present.length > 1) throw new PauseConflictError(`The subscription has more than one ${label} item`);
		let [item]: Array<WorkspacePauseItem | undefined> = present;
		if (seat ? keepSeats : !item) continue;
		if (!item) {
			if (count === 0) continue;
			item = { itemPriceId: await findSubscriptionItemPriceId(ids, subscription, label), quantity: 0 };
			now.push(item);
		}
		const quantity = item.quantity ?? 0;
		wanted.set(item.itemPriceId, count);
		raises ||= count > quantity;
		lowers ||= count < quantity;
		item.quantity = Math.max(count, quantity);
	}
	const later = now
		.map((item) => (wanted.has(item.itemPriceId) ? { ...item, quantity: wanted.get(item.itemPriceId) } : item))
		.filter((item) => item.quantity !== 0);
	return { now, later, raises, lowers };
};

const syncSubscription = async (
	account: LinkedAccount,
	workspace: Workspace,
	counts: SeatClassCounts,
	operationId: string,
): Promise<{ changed: boolean; targets?: WorkspacePauseItem[][]; renewsAt?: number } | null> => {
	const pause = workspace.workspacePause;
	const subscriptionId = account.chargebee?.subscriptionId as string;
	let subscription = await retrieveChargebeeSubscription(subscriptionId);
	const cancellation = workspace.subscriptionCancellation;
	const ending = subscription.status === 'non_renewing' && Boolean(cancellation && isCancellationOf(cancellation, subscription));
	const unchanged = { changed: false, targets: account.seatSync?.targets, renewsAt: account.seatSync?.renewsAt };
	if (subscription.status !== 'active' && !ending) return unchanged;

	let problem: PauseConflictError | undefined;
	const plan = await planItemChanges(account, subscription, counts).catch((error) => {
		if (!pause || !(error instanceof PauseConflictError)) throw error;
		problem = error;
		return { now: [], later: [], raises: false, lowers: false };
	});
	const scheduled = subscription.has_scheduled_changes
		? await retrieveChargebeeSubscriptionWithScheduledChanges(subscriptionId)
		: null;
	const renewsAt = subscription.current_term_end ?? 0;
	const renewsIn = renewsAt * 1000 - Date.now();
	if (renewsIn <= RENEWAL_MARGIN_MS) return null;
	const protectsSchedule = Boolean(pause || scheduled) || plan.lowers;
	const chargeNow = plan.raises && (ending || !protectsSchedule || renewsIn > RESCHEDULE_MARGIN_MS);
	const target = pause ? buildPauseTarget(subscription, counts) : plan.later;
	const needsSchedule = !ending && (Boolean(pause) || plan.lowers || (plan.raises && !chargeNow));
	if (scheduled && !(pause && matchesScheduledTarget(scheduled, pause.target) && changesOnlySeats(subscription, scheduled))
		&& !isOwnSeatChange(account, subscription, scheduled)) {
		if (!plan.raises && !needsSchedule) return { changed: false };
		throw new PauseConflictError('The subscription has another scheduled change');
	}

	if (ending && !chargeNow) return unchanged;

	const reschedule = needsSchedule && (chargeNow || !scheduled || !matchesScheduledTarget(scheduled, target));
	const removeSchedule = Boolean(scheduled) && !needsSchedule && !chargeNow;
	if (reschedule) {
		const saved = account.seatSync?.renewsAt === renewsAt ? account.seatSync?.targets ?? [] : [];
		const earlier = [...saved, ...(pause ? [pause.target] : [])].filter((items) => JSON.stringify(items) !== JSON.stringify(target));
		await (await billingAccounts()).updateOne({ _id: account._id }, { $set: { seatSync: {
			key: '', checkedAt: new Date(0), targets: [...earlier, target], renewsAt,
		} } });
	}
	if (pause && !ending) {
		const saved = await (await getDb()).collection<Workspace>('workspaces').updateOne(
			{ _id: account.workspaceId, 'workspacePause.operationId': pause.operationId, 'workspacePause.status': 'scheduled' },
			{ $set: { 'workspacePause.target': target } },
		);
		if (!saved.matchedCount) throw new Error('Workspace pause changed during the seat sync');
	}
	if (chargeNow) {
		subscription = await updateChargebeeSubscriptionItems(
			subscriptionId,
			{ items: plan.now, changeOption: 'immediately', prorate: true },
			`seats-now:${operationId}`,
		);
	}
	if (reschedule) {
		subscription = await updateChargebeeSubscriptionItems(
			subscriptionId,
			{ items: target, changeOption: 'end_of_term' },
			`seats-later:${operationId}`,
		);
		if (!pause && target.length < plan.now.length && (subscription.coupons?.length || subscription.discounts?.length)) {
			logError('A seat type drops to zero at renewal; check its discounts in Chargebee', new Error('Discount needs support'), {
				workspaceId: account.workspaceId.toString(),
			});
		}
	}
	if (removeSchedule) subscription = await removeChargebeeScheduledChanges(subscriptionId);

	const changed = chargeNow || reschedule || removeSchedule;
	if (changed) await applyChargebeeSubscriptionMirror({ account, subscription });
	if (problem) throw problem;
	if (ending) return { ...unchanged, changed };
	return { changed, ...(needsSchedule && !pause && { targets: [target], renewsAt }) };
};

const loadSyncState = async (workspaceId: ObjectId) => {
	const [account, workspace] = await Promise.all([getBillingAccountByWorkspaceId(workspaceId), getWorkspaceById(workspaceId)]);
	if (!account?.chargebee?.subscriptionId || !workspace || workspace.deletionJobId
		|| isContractEnded(workspace) || isWorkspacePaused(workspace)) return null;
	const pause = workspace.workspacePause;
	if (pause && (!pause.confirmedAt || pause.subscriptionId !== account.chargebee.subscriptionId)) return null;
	return { account, workspace };
};

/**
 * Brings one workspace's Chargebee seat and SSO quantities in line with its current members when the counts changed
 * since the last check, the last sync did not finish, or a day has passed. Added people are charged pro rata now and
 * removed people come off at the next renewal. With a blocking seat limit the purchased seats stay as they are and only
 * SSO people are updated. A subscription cancelled in the app is only charged for added people; its scheduled changes
 * stay as they are until it is kept. A workspace nobody has joined yet keeps the subscription as staff set it up.
 * @param {ObjectId} workspaceId Workspace with a linked subscription
 * @return {Promise<string>} Whether the subscription was changed, already right, or could not be synced
 */
export const syncWorkspaceSeats = async (workspaceId: ObjectId): Promise<'changed' | 'unchanged' | 'skipped' | 'blocked'> => {
	const before = await loadSyncState(workspaceId);
	if (!before) return 'skipped';
	const { seatSync } = before.account;
	const members = await countActiveSeatsByClass(workspaceId);
	if (members.full + members.approver + members.manager === 0) return 'skipped';
	if (!before.workspace.billingSyncUntil && seatSync && Date.now() - seatSync.checkedAt.getTime() < RECHECK_AFTER_MS
		&& seatSync.key === buildSyncKey(before.account, before.workspace, members)) return 'unchanged';

	requireSeatPrices();
	const lease = await claimBillingSync(workspaceId, before.workspace);
	if (!lease) return 'skipped';
	const current = await loadSyncState(workspaceId);
	if (!current) {
		await releaseBillingSync(workspaceId, lease);
		return 'skipped';
	}
	const { account, workspace } = current;
	const counts = await countActiveSeatsByClass(workspaceId);
	let result: Awaited<ReturnType<typeof syncSubscription>>;
	let blocked = false;
	try {
		result = await syncSubscription(account, workspace, counts, `${workspaceId}:${lease.getTime()}`);
	} catch (error) {
		if (!(error instanceof PauseConflictError)) throw error;
		logError('Seat counts not sent to Chargebee; fix the subscription or price settings', error, {
			workspaceId: workspaceId.toString(),
		});
		blocked = true;
		result = { changed: false, targets: account.seatSync?.targets, renewsAt: account.seatSync?.renewsAt };
	}
	if (!result) return 'skipped';
	await (await billingAccounts()).updateOne({ _id: account._id }, { $set: { seatSync: {
		key: buildSyncKey(account, workspace, counts),
		checkedAt: new Date(),
		...(result.targets && { targets: result.targets, renewsAt: result.renewsAt }),
	} } });
	await releaseBillingSync(workspaceId, lease);
	if (blocked) return 'blocked';
	return result.changed ? 'changed' : 'unchanged';
};

/**
 * Sends changed member counts to Chargebee for every linked workspace and rechecks each one daily.
 * @return {Promise<object>} Workspaces changed, blocked and failed
 */
export const syncLinkedWorkspaceSeats = async () => {
	const totals = { changed: 0, blocked: 0, failed: 0 };
	if (!isChargebeeConfigured()) return totals;
	const accounts = await (await billingAccounts())
		.find({ 'chargebee.subscriptionId': { $type: 'string', $ne: '' } }, { projection: { workspaceId: 1 } })
		.toArray();
	for (const { workspaceId } of accounts) {
		try {
			const outcome = await syncWorkspaceSeats(workspaceId);
			if (outcome === 'changed' || outcome === 'blocked') totals[outcome] += 1;
		} catch (error) {
			totals.failed += 1;
			logError('Seat sync failed; it will be retried', error, { workspaceId: workspaceId.toString() });
		}
	}
	return totals;
};
