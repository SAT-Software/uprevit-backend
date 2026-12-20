import { createHash, randomUUID } from 'crypto';
import { ObjectId } from 'mongodb';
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
	closePendingChargebeeInvoices,
	estimateChargebeeSubscriptionItems,
	removeChargebeeScheduledChanges,
	retrieveChargebeeSubscription,
	retrieveChargebeeSubscriptionWithScheduledChanges,
	updateChargebeeSubscriptionItems,
	type ChargebeeSubscription,
} from './chargebeeClient';
import { getBillingAccountByWorkspaceId } from './billingAccounts';
import { applyChargebeeSubscriptionMirror } from './chargebeeWebhooks';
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

const workspaces = async () => (await getDb()).collection<Workspace>('workspaces');

const seatItemPriceIds = (): Set<string> =>
	new Set([...getChargebeeSeatAddonItemPriceIds(), ...getChargebeeApproverSeatAddonItemPriceIds()]);

const recurringItems = (subscription: ChargebeeSubscription): WorkspacePauseItem[] =>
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

const matchesScheduledTarget = (subscription: ChargebeeSubscription, target: WorkspacePauseItem[]): boolean => {
	const expected = new Map(target.map((item) => [item.itemPriceId, item.quantity]));
	return matchesTarget(subscription, target) && recurringItems(subscription).every((item) =>
		expected.get(item.itemPriceId) === undefined || expected.get(item.itemPriceId) === item.quantity);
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

const loadPauseContext = async (workspaceId: ObjectId) => {
	const workspace = await (await workspaces()).findOne({ _id: workspaceId });
	if (!workspace) throw new PauseConflictError('Workspace not found');
	const account = await getBillingAccountByWorkspaceId(workspaceId);
	const subscriptionId = account?.chargebee?.subscriptionId?.trim();
	if (!account || !subscriptionId) throw new PauseConflictError('Workspace has no linked subscription');
	if (workspace.workspacePause && workspace.workspacePause.subscriptionId !== subscriptionId) {
		throw new PauseConflictError('The linked subscription changed during the pause. Contact Uprevit support.');
	}
	return { workspace, account, subscriptionId };
};

const findScheduledChange = async (pause: WorkspacePause): Promise<'started' | 'none' | 'pause' | 'other'> => {
	const current = await retrieveChargebeeSubscription(pause.subscriptionId);
	if (hasStarted(current, pause)) return 'started';
	if (!current.has_scheduled_changes) return 'none';
	const scheduled = await retrieveChargebeeSubscriptionWithScheduledChanges(pause.subscriptionId);
	return matchesScheduledTarget(scheduled, pause.target) ? 'pause' : 'other';
};

const confirmPause = async (workspaceId: ObjectId, operationId: string): Promise<void> => {
	await (await workspaces()).updateOne(
		{ _id: workspaceId, 'workspacePause.operationId': operationId },
		{ $set: { 'workspacePause.confirmedAt': new Date() } },
	);
};

const isAwaitingConfirmation = (pause: WorkspacePause, now = Date.now()): boolean =>
	!pause.confirmedAt && now - pause.requestedAt.getTime() < SCHEDULE_CONFIRM_GRACE_MS;

const clearPause = async (workspaceId: ObjectId, operationId?: string): Promise<void> => {
	await (await workspaces()).updateOne(
		{ _id: workspaceId, 'workspacePause.operationId': operationId },
		{ $unset: { workspacePause: '' } },
	);
};

const clearScheduledPause = async (workspaceId: ObjectId, operationId?: string, beforeStart = true): Promise<boolean> => {
	const result = await (await workspaces()).updateOne(
		{
			_id: workspaceId,
			'workspacePause.operationId': operationId,
			'workspacePause.status': 'scheduled',
			...(beforeStart ? { 'workspacePause.startsAt': { $gt: new Date(Date.now() + TERM_START_TOLERANCE_MS) } } : {}),
		},
		{ $unset: { workspacePause: '' } },
	);
	return result.modifiedCount > 0;
};

export const requestWorkspacePause = async (workspaceId: ObjectId, actor: PauseActor): Promise<Workspace> => {
	const { workspace, subscriptionId } = await loadPauseContext(workspaceId);
	if (workspace.workspacePause) throw new PauseConflictError('A pause is already scheduled or active');
	const blocker = pauseBlocker(workspace);
	if (blocker) throw new PauseConflictError(blocker);

	const subscription = await retrieveChargebeeSubscription(subscriptionId);
	if (subscription.status !== 'active' || !subscription.current_term_end) {
		throw new PauseConflictError('Only an active subscription can be paused');
	}
	if (subscription.has_scheduled_changes) {
		throw new PauseConflictError('The subscription already has a scheduled change. Contact Uprevit support.');
	}

	const now = new Date();
	const pause: WorkspacePause = {
		status: 'scheduled',
		requestedAt: now,
		requestedBy: actor,
		subscriptionId,
		startsAt: new Date(subscription.current_term_end * 1000),
		target: buildPauseTarget(subscription, await countActiveSeatsByClass(workspaceId)),
		coupons: (subscription.coupons ?? []).map((coupon) => ({
			id: coupon.coupon_id,
			...(coupon.apply_till ? { applyTill: new Date(coupon.apply_till * 1000) } : {}),
		})),
		operationId: randomUUID(),
		updatedAt: now,
	};
	const claimed = await (await workspaces()).findOneAndUpdate(
		{ _id: workspaceId, workspacePause: { $exists: false }, deletionJobId: { $exists: false }, endedAt: { $exists: false } },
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
		const applied = (!(error instanceof ChargebeeRequestError) || error.status >= 500)
			&& await findScheduledChange(pause).catch(() => 'unknown');
		if (applied === 'unknown') return claimed;
		if (applied !== 'pause') {
			await clearScheduledPause(workspaceId, pause.operationId);
			throw error;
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

	if (pause.startsAt.getTime() <= Date.now() + TERM_START_TOLERANCE_MS) {
		throw new PauseConflictError('The pause starts within a minute. Resume it once it has started.');
	}
	const scheduled = await findScheduledChange(pause);
	if (scheduled === 'started') throw new PauseConflictError('The pause has already started. Resume it instead.');
	if (scheduled === 'none' && isAwaitingConfirmation(pause)) {
		throw new PauseConflictError('The pause is still being scheduled. Try again in a minute.');
	}
	if (scheduled === 'other') {
		throw new PauseConflictError('The subscription has a different scheduled change. Contact Uprevit support.');
	}
	if (scheduled === 'pause') await removeChargebeeScheduledChanges(pause.subscriptionId);
	if (!await clearScheduledPause(workspaceId, pause.operationId, scheduled !== 'pause')) {
		throw new PauseConflictError('The pause has already started. Resume it instead.');
	}
};

const buildResumeItems = async (workspaceId: ObjectId, subscription: ChargebeeSubscription): Promise<WorkspacePauseItem[]> => {
	const counts = await countActiveSeatsByClass(workspaceId);
	const [userItemPriceId] = getChargebeeSeatAddonItemPriceIds();
	const [approverItemPriceId] = getChargebeeApproverSeatAddonItemPriceIds();
	return [
		...buildPauseTarget(subscription, counts),
		...(userItemPriceId && counts.full > 0 ? [{ itemPriceId: userItemPriceId, quantity: counts.full }] : []),
		...(approverItemPriceId && counts.approver > 0 ? [{ itemPriceId: approverItemPriceId, quantity: counts.approver }] : []),
	];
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
	for (const coupon of pause.coupons ?? []) {
		if (coupon.applyTill) {
			if (coupon.applyTill.getTime() > now) support.push(coupon.id);
			continue;
		}
		const { status } = await retrieveChargebeeCoupon(coupon.id);
		(status === 'active' ? apply : support).push(coupon.id);
	}
	return { apply, support };
};

const resumeQuote = (items: WorkspacePauseItem[], couponIds: string[]): string =>
	createHash('sha256').update(JSON.stringify({ items, couponIds })).digest('hex').slice(0, 16);

const isPendingInvoiceError = (error: unknown): boolean =>
	error instanceof ChargebeeRequestError && error.status < 500 && error.message.includes('needs to be closed');

export const previewWorkspaceResume = async (workspaceId: ObjectId) => {
	const { workspace } = await loadPauseContext(workspaceId);
	const { pause, subscription } = await assertResumable(workspace);
	const items = pause.resumeItems ?? await buildResumeItems(workspaceId, subscription as ChargebeeSubscription);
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
	const seats = new Map(items.map((item) => [item.itemPriceId, item.quantity ?? 0]));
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
			full: seats.get(getChargebeeSeatAddonItemPriceIds()[0] ?? '') ?? 0,
			approver: seats.get(getChargebeeApproverSeatAddonItemPriceIds()[0] ?? '') ?? 0,
		},
	};
};

const isTermMovedTo = (subscription: ChargebeeSubscription, termEndsAt: Date): boolean => {
	const target = Math.floor(termEndsAt.getTime() / 1000);
	return subscription.current_term_end === target || (subscription.current_term_start ?? 0) >= target;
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

	if (pause.status === 'resuming') {
		if (!retry) throw new PauseConflictError('Resume is already in progress');
		const leased = await (await workspaces()).updateOne(
			{
				_id: workspaceId,
				'workspacePause.operationId': operationId,
				'workspacePause.status': 'resuming',
				'workspacePause.updatedAt': { $lt: new Date(Date.now() - RESUME_RETRY_AFTER_MS) },
			},
			{ $set: { 'workspacePause.updatedAt': new Date() } },
		);
		if (!leased.modifiedCount) return;
	} else {
		if (pause.ssoSyncStartedAt && !pause.ssoSyncedAt && Date.now() - pause.ssoSyncStartedAt.getTime() < RESUME_RETRY_AFTER_MS) {
			throw new PauseConflictError('Billing is updating the paused subscription. Try again in a minute.');
		}
		operationId = randomUUID();
		items = await buildResumeItems(workspaceId, current as ChargebeeSubscription);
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
		const claimed = await (await workspaces()).updateOne(
			{
				_id: workspaceId,
				'workspacePause.operationId': pause.operationId,
				'workspacePause.status': pause.status,
				'workspacePause.updatedAt': pause.updatedAt,
			},
			{ $set: {
				'workspacePause.status': 'resuming',
				'workspacePause.operationId': operationId,
				'workspacePause.resumeItems': items,
				'workspacePause.resumeCouponIds': couponIds,
				'workspacePause.updatedAt': new Date(),
			} },
		);
		if (!claimed.modifiedCount) throw new PauseConflictError('Resume is already in progress');
	}

	let termMoved = Boolean(pause.resumeTermMoved);
	let subscription: ChargebeeSubscription;
	try {
		if (!termMoved && pause.resumeTermEndsAt) {
			termMoved = isTermMovedTo(await retrieveChargebeeSubscription(pause.subscriptionId), pause.resumeTermEndsAt);
		}
		if (!termMoved) {
			const termEndsAt = new Date(Date.now() + RESUME_RENEWAL_DELAY_MS);
			await (await workspaces()).updateOne(
				{ _id: workspaceId, 'workspacePause.operationId': operationId },
				{ $set: { 'workspacePause.resumeTermEndsAt': termEndsAt } },
			);
			await closePendingChargebeeInvoices(pause.subscriptionId);
			await changeChargebeeTermEnd(
				pause.subscriptionId,
				termEndsAt,
				`resume-term:${operationId}:${Math.floor(termEndsAt.getTime() / 1000)}`,
			);
			termMoved = true;
			await (await workspaces()).updateOne(
				{ _id: workspaceId, 'workspacePause.operationId': operationId },
				{ $set: { 'workspacePause.resumeTermMoved': true } },
			);
		}
		await closePendingChargebeeInvoices(pause.subscriptionId);
		subscription = await updateChargebeeSubscriptionItems(
			pause.subscriptionId,
			{ items, changeOption: 'immediately', prorate: true, couponIds },
			`resume:${operationId}`,
		);
	} catch (error) {
		if (error instanceof ChargebeeRequestError && error.status < 500) {
			await (await workspaces()).updateOne(
				{ _id: workspaceId, 'workspacePause.operationId': operationId },
				{
					$set: { 'workspacePause.status': 'paused', 'workspacePause.updatedAt': new Date() },
					$unset: {
						'workspacePause.resumeItems': '',
						'workspacePause.resumeCouponIds': '',
						'workspacePause.resumeTermEndsAt': '',
						'workspacePause.resumeTermMoved': '',
					},
				},
			);
		}
		throw error;
	}

	await clearPause(workspaceId, operationId);
	await applyChargebeeSubscriptionMirror({ account, subscription }).catch((error) => {
		logError('Mirror after resume failed', error, { workspaceId: workspaceId.toString() });
	});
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

/**
 * Confirms scheduled pauses against Chargebee and finishes resumes whose outcome was not confirmed.
 * @param {Date} now Current time
 * @return {Promise<number>} Workspaces reconciled
 */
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

export const reconcileWorkspacePauses = async (now = new Date()): Promise<number> => {
	const pending = await (await workspaces()).find(
		{ workspacePause: { $exists: true } },
		{ projection: { _id: 1, workspacePause: 1 } },
	).toArray();
	let reconciled = 0;

	for (const { _id: workspaceId, workspacePause: pause } of pending) {
		if (!workspaceId || !pause) continue;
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
				if (!account) continue;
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
				if (!pause.ssoSyncedAt) await syncPausedSso(workspaceId, pause, subscription);
			} else if (pause.status === 'paused' && !pause.ssoSyncedAt) {
				await syncPausedSso(workspaceId, pause, await retrieveChargebeeSubscription(pause.subscriptionId));
			} else {
				continue;
			}
			reconciled += 1;
		} catch (error) {
			logError('Workspace pause reconcile failed', error, { workspaceId: workspaceId.toString() });
		}
	}

	return reconciled;
};
