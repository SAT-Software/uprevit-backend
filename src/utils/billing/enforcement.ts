import { ObjectId } from 'mongodb';
import type { Workspace } from '../../models/workspace';
import { getDb } from '../db';
import { sumPendingUploadGrantBytes } from './uploadGrants';
import { getBillingAccountByWorkspaceId, normalizeLimits } from './billingAccounts';
import { resolveEffectiveLimits } from './effectiveLimits';
import { bytesToGb, gbToBytes, resolveUsagePeriod } from './billingPeriod';
import { countActiveExportJobs } from '../exportJobs';
import { logError } from '../logger';
import { aggregateUsageForPeriod, countActiveSeatsByClass, getCurrentStorageUsage, type SeatClass } from './usageRecording';

export const MAX_INVITES_PER_DAY = 100;

export const INVITE_COUNTERS_COLLECTION = 'workspaceInviteCounters';

const inviteCounters = async () =>
	(await getDb()).collection<{ _id: string; count: number }>(INVITE_COUNTERS_COLLECTION);

const inviteCounterId = (workspaceId: ObjectId, at = new Date()) => `${workspaceId}:${at.toISOString().slice(0, 10)}`;

const reserveDailyInvites = async (
	workspaceId: ObjectId,
	quantity: number,
	reservedAt: Date,
	retried = false,
): Promise<boolean> => {
	if (quantity > MAX_INVITES_PER_DAY) return false;
	try {
		await (await inviteCounters()).updateOne(
			{ _id: inviteCounterId(workspaceId, reservedAt), count: { $lte: MAX_INVITES_PER_DAY - quantity } },
			{ $inc: { count: quantity } },
			{ upsert: true },
		);
		return true;
	} catch (error) {
		if ((error as { code?: number }).code !== 11000) throw error;
		return retried ? false : reserveDailyInvites(workspaceId, quantity, reservedAt, true);
	}
};

export const releaseDailyInvites = async (workspaceId: ObjectId, quantity: number, reservedAt: Date): Promise<void> => {
	if (quantity <= 0) return;
	try {
		await (await inviteCounters()).updateOne(
			{ _id: inviteCounterId(workspaceId, reservedAt), count: { $gte: quantity } },
			{ $inc: { count: -quantity } },
		);
	} catch (error) {
		logError('Failed to release daily invite slots', error, { workspaceId: workspaceId.toString(), quantity });
	}
};

type EnforceableUsageMetric = 'completed_export' | 'upload_bytes';

export type MetricLimitCheck = {
	allowed: boolean;
	limitsEnabled: boolean;
	enforcementMode: 'overage' | 'block';
	overage: boolean;
	used: number;
	limit: number;
	metric: EnforceableUsageMetric;
	reason?: string;
};

export const isContractEnded = (workspace: Workspace): boolean =>
	Boolean(workspace.endedAt && workspace.endedAt.getTime() <= Date.now());

export const isWorkspacePaused = (workspace: Workspace, now = Date.now()): boolean => {
	const pause = workspace.workspacePause;
	return Boolean(pause && (pause.status !== 'scheduled' || pause.startsAt.getTime() <= now));
};

export const isWorkspaceAccessFrozen = (workspace: Workspace): boolean =>
	isContractEnded(workspace) || Boolean(workspace.workspaceAccessFreeze?.enabled) || isWorkspacePaused(workspace);

const accessBlockedReason = (workspace: Workspace): string =>
	!isContractEnded(workspace) && !workspace.workspaceAccessFreeze?.enabled && isWorkspacePaused(workspace)
		? 'Workspace is paused'
		: 'Workspace access is frozen';

export const isWorkspaceUsageFrozen = (workspace: Workspace): boolean =>
	Boolean(workspace.workspaceUsageFreeze?.enabled);

export const getWorkspaceById = async (workspaceId: ObjectId): Promise<Workspace | null> => {
	const db = await getDb();
	return db.collection<Workspace>('workspaces').findOne({ _id: workspaceId });
};

export const assertWorkspaceAccessAllowed = async (
	workspaceId: ObjectId,
	allowAccessFrozen = false,
	readOnly = false,
): Promise<{ allowed: true; paused?: boolean } | { allowed: false; reason: string }> => {
	const workspace = await getWorkspaceById(workspaceId);
	if (!workspace) return { allowed: false, reason: 'Workspace not found' };
	const readOnlyWhilePaused = readOnly && !workspace.workspaceAccessFreeze?.enabled && isWorkspacePaused(workspace);
	if (isContractEnded(workspace) || (!allowAccessFrozen && !readOnlyWhilePaused && isWorkspaceAccessFrozen(workspace))) {
		return { allowed: false, reason: accessBlockedReason(workspace) };
	}
	return readOnlyWhilePaused ? { allowed: true, paused: true } : { allowed: true };
};

export const assertUsageActionAllowed = async (
	workspaceId: ObjectId,
	action: 'invite' | 'export' | 'upload',
	additionalQuantity?: number,
	reservedAt = new Date(),
): Promise<{ allowed: true } | { allowed: false; reason: string }> => {
	const workspace = await getWorkspaceById(workspaceId);
	if (!workspace) return { allowed: false, reason: 'Workspace not found' };
	if (isWorkspaceAccessFrozen(workspace)) {
		return { allowed: false, reason: accessBlockedReason(workspace) };
	}
	if (isWorkspaceUsageFrozen(workspace)) {
		return { allowed: false, reason: 'Workspace usage is frozen' };
	}

	if (action === 'invite') {
		if (!(await reserveDailyInvites(workspaceId, additionalQuantity ?? 1, reservedAt))) {
			return { allowed: false, reason: 'Daily invite limit reached for this workspace' };
		}
	}

	if (action === 'export') {
		const exportCheck = await checkMetricLimit(workspaceId, 'completed_export', additionalQuantity ?? 1);
		if (!exportCheck.allowed) return { allowed: false, reason: exportCheck.reason ?? 'Export limit reached' };
	}

	if (action === 'upload') {
		const uploadCheck = await checkMetricLimit(workspaceId, 'upload_bytes', additionalQuantity ?? 0);
		if (!uploadCheck.allowed) return { allowed: false, reason: uploadCheck.reason ?? 'Upload limit reached' };
	}

	return { allowed: true };
};

export const checkMetricLimit = async (
	workspaceId: ObjectId,
	metric: EnforceableUsageMetric,
	additionalQuantity = 0,
	committingUploadKeys: string[] = [],
): Promise<MetricLimitCheck> => {
	const account = await getBillingAccountByWorkspaceId(workspaceId);
	if (!account) {
		return {
			allowed: true,
			limitsEnabled: false,
			enforcementMode: 'overage',
			overage: false,
			used: 0,
			limit: 0,
			metric,
		};
	}

	const limits = normalizeLimits(account);

	let used = 0;
	let limit = 0;

	if (metric === 'completed_export') {
		const { periodStart, periodEnd } = resolveUsagePeriod(account);
		const usage = await aggregateUsageForPeriod({ workspaceId, periodStart, periodEnd });
		const pendingExports = await countActiveExportJobs({ workspaceId, periodStart, periodEnd });
		used = usage.exports + pendingExports;
		limit = limits.exports;
	} else {
		const { storedBytes, coveredUploads } = await getCurrentStorageUsage(workspaceId);
		const excludedKeys = [...committingUploadKeys, ...coveredUploads.keys()];
		used = storedBytes + await sumPendingUploadGrantBytes(workspaceId, excludedKeys);
		const alreadyStored = committingUploadKeys.reduce((total, key) => total + (coveredUploads.get(key) ?? 0), 0);
		additionalQuantity = Math.max(0, additionalQuantity - alreadyStored);
		limit = gbToBytes(limits.uploadGb);
	}

	const projected = used + additionalQuantity;
	const overage = projected > limit;

	if (!limits.enabled) {
		return {
			allowed: true,
			limitsEnabled: false,
			enforcementMode: limits.enforcementMode,
			overage,
			used,
			limit,
			metric,
		};
	}

	if (limits.enforcementMode === 'overage') {
		return {
			allowed: true,
			limitsEnabled: true,
			enforcementMode: limits.enforcementMode,
			overage,
			used,
			limit,
			metric,
		};
	}

	if (overage) {
		return {
			allowed: false,
			limitsEnabled: true,
			enforcementMode: limits.enforcementMode,
			overage: true,
			used,
			limit,
			metric,
			reason: metric === 'completed_export'
				? 'export limit reached for this billing period'
				: 'storage limit reached for this workspace',
		};
	}

	return {
		allowed: true,
		limitsEnabled: true,
		enforcementMode: limits.enforcementMode,
		overage: false,
		used,
		limit,
		metric,
	};
};

const findSeatLimitReason = async (
	workspaceId: ObjectId,
	seatClass: SeatClass,
	additionalActiveSeats: number,
): Promise<string | null> => {
	if (seatClass === 'manager') return null;
	const account = await getBillingAccountByWorkspaceId(workspaceId);
	if (!account) return null;
	const limits = await resolveEffectiveLimits(account);
	if (!limits.enabled || limits.enforcementMode === 'overage') return null;

	const activeSeats = await countActiveSeatsByClass(workspaceId);
	if (seatClass === 'approver') {
		return activeSeats.approver + additionalActiveSeats > limits.approverSeats
			? 'Approver seat limit reached for this workspace'
			: null;
	}
	return activeSeats.full + additionalActiveSeats > limits.seats ? 'Seat limit reached for this workspace' : null;
};

export const assertSeatActivationAllowed = async (
	workspaceId: ObjectId,
	seatClass: SeatClass,
	additionalActiveSeats = 1,
): Promise<{ allowed: true } | { allowed: false; reason: string }> => {
	const workspace = await getWorkspaceById(workspaceId);
	if (!workspace) return { allowed: false, reason: 'Workspace not found' };
	if (isWorkspaceAccessFrozen(workspace)) {
		return { allowed: false, reason: accessBlockedReason(workspace) };
	}
	if (isWorkspaceUsageFrozen(workspace)) {
		return { allowed: false, reason: 'Workspace usage is frozen' };
	}

	const reason = await findSeatLimitReason(workspaceId, seatClass, additionalActiveSeats);
	return reason ? { allowed: false, reason } : { allowed: true };
};

export const verifySeatLimitAfterActivation = async (
	workspaceId: ObjectId,
	seatClass: SeatClass,
): Promise<{ allowed: true } | { allowed: false; reason: string }> => {
	const reason = await findSeatLimitReason(workspaceId, seatClass, 0);
	return reason ? { allowed: false, reason } : { allowed: true };
};

export const checkUploadWouldExceedLimit = async (
	workspaceId: ObjectId,
	sizeBytes: number,
	committingUploadKeys: string[] = [],
): Promise<MetricLimitCheck> => checkMetricLimit(workspaceId, 'upload_bytes', sizeBytes, committingUploadKeys);

export const formatUploadLimit = (bytes: number): string => `${bytesToGb(bytes).toFixed(2)} GB`;
