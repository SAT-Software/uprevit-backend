import { ObjectId } from 'mongodb';
import type { BillingAccount } from '../../models/billing';
import type { Workspace, WorkspaceActor } from '../../models/workspace';
import { getDb } from '../db';
import { logError } from '../logger';
import {
	cancelChargebeeSubscriptionAtTermEnd,
	removeChargebeeScheduledCancellation,
	retrieveChargebeeSubscription,
	type ChargebeeSubscription,
} from './chargebeeClient';
import { getBillingAccountByWorkspaceId } from './billingAccounts';
import { CANCELLATION_MATCH_MS, applyChargebeeSubscriptionMirror, isCancellationOf } from './chargebeeWebhooks';
import { getWorkspaceById } from './enforcement';
import {
	BILLING_SYNCING,
	PauseConflictError,
	claimBillingSync,
	isDefinitiveRejection,
	loadPauseContext,
	releaseBillingSync,
} from './pause';
import { syncWorkspaceSeats } from './seatSync';
import { getAppCancellation, serializeWorkspaceCancellation } from './serializers';

const RENEWAL_MARGIN_MS = 60 * 1000;

const workspaces = async () => (await getDb()).collection<Workspace>('workspaces');

const withBillingLease = async <T>(
	workspaceId: ObjectId,
	run: (context: { workspace: Workspace; account: BillingAccount & { _id: ObjectId }; subscriptionId: string }) => Promise<T>,
): Promise<T> => {
	const { workspace: before, subscriptionId } = await loadPauseContext(workspaceId);
	const interrupted = before.workspacePause?.status === 'scheduled' && before.billingSyncUntil;
	const lease = interrupted ? null : await claimBillingSync(workspaceId, before);
	if (!lease) throw new PauseConflictError(BILLING_SYNCING);
	try {
		const [workspace, account] = await Promise.all([getWorkspaceById(workspaceId), getBillingAccountByWorkspaceId(workspaceId)]);
		if (!workspace || account?.chargebee?.subscriptionId !== subscriptionId) {
			throw new PauseConflictError('Workspace changed. Refresh and try again.');
		}
		return await run({ workspace, account, subscriptionId });
	} finally {
		await releaseBillingSync(workspaceId, lease);
	}
};

const confirmStatus = async (
	subscriptionId: string,
	status: string,
	change: () => Promise<ChargebeeSubscription>,
): Promise<ChargebeeSubscription> => {
	try {
		return await change();
	} catch (error) {
		if (isDefinitiveRejection(error)) throw error;
		const live = await retrieveChargebeeSubscription(subscriptionId).catch(() => null);
		if (live?.status === status) return live;
		throw new PauseConflictError('Billing has not confirmed the change. Check the subscription again in a few minutes.');
	}
};

/**
 * Schedules the subscription to end with the current paid month. Scheduled pauses and seat reductions stay in Chargebee,
 * so keeping the subscription later restores them.
 * @param {ObjectId} workspaceId Workspace with a linked subscription
 * @param {Date} endsAt Last moment of the paid month, as shown to the person who confirmed
 * @param {WorkspaceActor} actor Who asked for it
 * @return {Promise<boolean>} False when someone had already cancelled it in the app
 */
export const cancelWorkspaceSubscription = async (workspaceId: ObjectId, endsAt: Date, actor: WorkspaceActor): Promise<boolean> =>
	withBillingLease(workspaceId, async ({ workspace, account, subscriptionId }) => {
		const live = await retrieveChargebeeSubscription(subscriptionId);
		if (getAppCancellation(workspace)) {
			if (live.status !== 'active') return false;
			await applyChargebeeSubscriptionMirror({ account, subscription: live });
			throw new PauseConflictError('The subscription was just kept. Refresh and cancel it again if you still want it to end.');
		}
		if (workspace.deletionJobId || workspace.endedAt) {
			throw new PauseConflictError('This workspace already has an end date. Contact Uprevit support to change it.');
		}
		const pause = workspace.workspacePause;
		if (pause?.status === 'resuming' || (pause?.status === 'scheduled' && !pause.confirmedAt)) {
			throw new PauseConflictError('Billing is still updating the workspace pause. Try again in a few minutes.');
		}

		const saved = workspace.subscriptionCancellation;
		if (live.status === 'non_renewing' && saved && isCancellationOf(saved, live)) {
			await applyChargebeeSubscriptionMirror({ account, subscription: live });
			return saved.requestedBy.id.equals(actor.id);
		}
		if (saved && !saved.chargebeeScheduledAt && !saved.requestedBy.id.equals(actor.id)
			&& Date.now() - saved.requestedAt.getTime() < CANCELLATION_MATCH_MS) {
			throw new PauseConflictError(BILLING_SYNCING);
		}
		if (live.status !== 'active' || !live.current_term_end) {
			throw new PauseConflictError('Only an active subscription can be cancelled. Contact Uprevit support.');
		}
		if (live.current_term_end * 1000 !== endsAt.getTime()) {
			await applyChargebeeSubscriptionMirror({ account, subscription: live });
			throw new PauseConflictError('The billing month changed. Check the new last day and try again.');
		}
		if (endsAt.getTime() <= Date.now() + RENEWAL_MARGIN_MS) {
			throw new PauseConflictError('The subscription is renewing. Try again after renewal.');
		}

		await (await workspaces()).updateOne({ _id: workspaceId }, { $set: { subscriptionCancellation: {
			subscriptionId,
			endsAt,
			requestedAt: new Date(),
			requestedBy: actor,
			...(live.remaining_billing_cycles && { remainingBillingCycles: live.remaining_billing_cycles }),
		} } });
		const subscription = await confirmStatus(
			subscriptionId, 'non_renewing', () => cancelChargebeeSubscriptionAtTermEnd(subscriptionId),
		).catch(async (error) => {
			if (isDefinitiveRejection(error)) {
				await (await workspaces()).updateOne({ _id: workspaceId }, { $unset: { subscriptionCancellation: '' } });
			}
			throw error;
		});
		await applyChargebeeSubscriptionMirror({ account, subscription });
		return true;
	});

/**
 * Removes a cancellation made in the app, so the subscription renews as before. Dates set in Chargebee, by hand, or by a
 * one-month free trial cannot be removed here, and workspace admins cannot undo a cancellation made by staff.
 * @param {ObjectId} workspaceId Workspace with a cancelled subscription
 * @param {WorkspaceActor} actor Who asked for it
 * @return {Promise<boolean>} False when the subscription was not set to end
 */
export const keepWorkspaceSubscription = async (workspaceId: ObjectId, actor: WorkspaceActor): Promise<boolean> => {
	const kept = await withBillingLease(workspaceId, async ({ workspace, account, subscriptionId }) => {
		if (!workspace.endedAt) return false;
		const cancellation = getAppCancellation(workspace);
		if (!cancellation || workspace.deletionJobId
			|| (actor.kind === 'workspace_admin' && cancellation.requestedBy.kind !== 'workspace_admin')) {
			throw new PauseConflictError('This end date cannot be removed here. Contact Uprevit support.');
		}
		if (cancellation.endsAt.getTime() <= Date.now() + RENEWAL_MARGIN_MS) {
			throw new PauseConflictError('The subscription is ending now and can no longer be kept here. Contact Uprevit support.');
		}

		let live = await retrieveChargebeeSubscription(subscriptionId);
		if (live.status !== 'active') {
			if (live.status !== 'non_renewing' || !isCancellationOf(cancellation, live)) {
				throw new PauseConflictError('The subscription changed in billing. Contact Uprevit support.');
			}
			live = await confirmStatus(
				subscriptionId, 'active', () => removeChargebeeScheduledCancellation(subscriptionId, cancellation.remainingBillingCycles),
			);
		}
		await applyChargebeeSubscriptionMirror({ account, subscription: live });
		return true;
	});
	if (kept) {
		await syncWorkspaceSeats(workspaceId).catch((error) => {
			logError('Seat sync after keeping the subscription failed; it will be retried', error, { workspaceId: workspaceId.toString() });
		});
	}
	return kept;
};

export type CancellationInput = { action: 'cancel'; endsAt: Date } | { action: 'keep' };

export const parseCancellationInput = (body: string | null): CancellationInput | null => {
	try {
		const { action, endsAt } = JSON.parse(body ?? '') as { action?: unknown; endsAt?: unknown };
		if (action === 'keep') return { action };
		const date = typeof endsAt === 'string' ? new Date(endsAt) : null;
		return action === 'cancel' && date && !Number.isNaN(date.getTime()) ? { action, endsAt: date } : null;
	} catch {
		return null;
	}
};

export const runCancellationAction = async (workspaceId: ObjectId, input: CancellationInput, actor: WorkspaceActor) => {
	const changed = input.action === 'cancel'
		? await cancelWorkspaceSubscription(workspaceId, input.endsAt, actor)
		: await keepWorkspaceSubscription(workspaceId, actor);
	const workspace = await (await workspaces()).findOne({ _id: workspaceId });
	return { changed, cancellation: workspace ? serializeWorkspaceCancellation(workspace) : null };
};
