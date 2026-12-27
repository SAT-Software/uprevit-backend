import { ObjectId } from 'mongodb';
import type { BillingAccount, UsageEvent } from '../../models/billing';
import type { SubscriptionCancellation, Workspace } from '../../models/workspace';
import { bytesToGb, resolveUsagePeriod } from './billingPeriod';
import { limitsToUsageLimits, normalizeLimits } from './billingAccounts';
import { resolveEffectiveLimits } from './effectiveLimits';
import { buildLimitStatus } from './limitStatus';
import { isWorkspacePaused } from './enforcement';
import { aggregateUsageForPeriod, getCurrentStorageUsage } from './usageRecording';

export const serializeBillingAccount = (account: BillingAccount & { _id: ObjectId }) => {
	const limits = normalizeLimits(account);

	return {
		id: account._id.toString(),
		workspaceId: account.workspaceId.toString(),
		status: account.status,
		limits,
		limitsEnabled: limits.enabled,
		billingCadence: account.billingCadence,
		currency: account.currency,
		netTermDays: account.netTermDays,
		paymentMode: account.paymentMode,
		periodStart: account.periodStart?.toISOString() ?? null,
		periodEnd: account.periodEnd?.toISOString() ?? null,
		usageLimits: limitsToUsageLimits(limits),
		chargebee: account.chargebee
			? {
				customerId: account.chargebee.customerId ?? null,
				subscriptionId: account.chargebee.subscriptionId ?? null,
				subscriptionStatus: account.chargebee.subscriptionStatus ?? null,
				planId: account.chargebee.planId ?? null,
				planName: account.chargebee.planName ?? null,
				billingCadence: account.chargebee.billingCadence ?? null,
				currentTermStart: account.chargebee.currentTermStart?.toISOString() ?? null,
				currentTermEnd: account.chargebee.currentTermEnd?.toISOString() ?? null,
				nextBillingAt: account.chargebee.nextBillingAt?.toISOString() ?? null,
			}
			: null,
		sso: {
			enabled: account.sso.enabled,
			enabledAt: account.sso.enabledAt?.toISOString() ?? null,
			disabledAt: account.sso.disabledAt?.toISOString() ?? null,
		},
		pastDue: account.pastDue,
		createdAt: account.createdAt.toISOString(),
		updatedAt: account.updatedAt.toISOString(),
	};
};

export const serializeWorkspaceBillingPreview = (account: BillingAccount | null) => {
	if (!account) {
		return {
			status: 'not_set' as const,
			limitsEnabled: null,
			billingCadence: null,
			currency: null,
			pastDue: null,
		};
	}

	const limits = normalizeLimits(account);

	return {
		status: account.status,
		limitsEnabled: limits.enabled,
		billingCadence: account.billingCadence,
		currency: account.currency,
		pastDue: account.pastDue,
	};
};

export const serializeWorkspacePause = (workspace: Workspace) => {
	const pause = workspace.workspacePause;
	if (!pause) return null;
	return {
		status: isWorkspacePaused(workspace) ? (pause.status === 'resuming' ? 'resuming' : 'paused') : 'scheduled',
		...(pause.status === 'scheduled' && !pause.confirmedAt && { pendingConfirmation: true }),
		requestedAt: pause.requestedAt.toISOString(),
		requestedBy: pause.requestedBy.kind,
		startsAt: pause.startsAt.toISOString(),
	};
};

export const getAppCancellation = (workspace: Workspace): SubscriptionCancellation | null => {
	const cancellation = workspace.subscriptionCancellation;
	return cancellation && workspace.contractEndSource === 'chargebee'
		&& workspace.endedAt?.getTime() === cancellation.endsAt.getTime()
		? cancellation
		: null;
};

export const serializeWorkspaceCancellation = (workspace: Workspace) => (workspace.endedAt
	? {
		endsAt: workspace.endedAt.toISOString(),
		requestedBy: getAppCancellation(workspace)?.requestedBy.kind ?? null,
	}
	: null);

export const serializeWorkspaceFreezes = (workspace: Workspace) => ({
	usageFreeze: workspace.workspaceUsageFreeze
		? {
			enabled: workspace.workspaceUsageFreeze.enabled,
			updatedAt: workspace.workspaceUsageFreeze.updatedAt.toISOString(),
		}
		: { enabled: false, updatedAt: null },
	accessFreeze: workspace.workspaceAccessFreeze
		? {
			enabled: workspace.workspaceAccessFreeze.enabled,
			updatedAt: workspace.workspaceAccessFreeze.updatedAt.toISOString(),
		}
		: { enabled: false, updatedAt: null },
	endedAt: workspace.endedAt ? workspace.endedAt.toISOString() : null,
	pause: serializeWorkspacePause(workspace),
	cancellation: serializeWorkspaceCancellation(workspace),
});

export const buildBillingSummary = async ({
	account,
	workspaceId,
}: {
	account: BillingAccount & { _id: ObjectId };
	workspaceId: ObjectId;
}) => {
	const { periodStart, periodEnd, source } = resolveUsagePeriod(account);
	const [limits, usage, { storedBytes }] = await Promise.all([
		resolveEffectiveLimits(account),
		aggregateUsageForPeriod({ workspaceId, periodStart, periodEnd }),
		getCurrentStorageUsage(workspaceId),
	]);
	const uploadGb = bytesToGb(storedBytes);
	const usageLimits = limitsToUsageLimits(limits);
	const limitStatus = buildLimitStatus({
		activeSeats: usage.activeSeats,
		activeApproverSeats: usage.seatClasses.approver,
		exports: usage.exports,
		uploadGb,
		usageLimits,
	});

	return {
		account: serializeBillingAccount(account),
		period: {
			start: periodStart.toISOString(),
			end: periodEnd.toISOString(),
			source,
		},
		usage: {
			activeSeats: usage.activeSeats,
			seatClasses: usage.seatClasses,
			exports: usage.exports,
			uploadBytes: storedBytes,
			uploadGb,
		},
		limits,
		usageLimits,
		limitStatus,
		addOns: {
			ssoEnabled: account.sso.enabled,
		},
		enforcementMode: limits.enforcementMode,
		limitsEnabled: limits.enabled,
	};
};

export const serializeUsageEvent = (event: UsageEvent & { _id: ObjectId }) => ({
	id: event._id.toString(),
	metric: event.metric,
	quantity: event.quantity,
	unit: event.unit,
	source: event.source,
	sourceId: event.sourceId,
	occurredAt: event.occurredAt.toISOString(),
	billingPeriodStart: event.billingPeriodStart.toISOString(),
	billingPeriodEnd: event.billingPeriodEnd.toISOString(),
	chargebeeSync: event.chargebeeSync
		? {
			status: event.chargebeeSync.status,
			deduplicationId: event.chargebeeSync.deduplicationId,
			attempts: event.chargebeeSync.attempts,
			lastError: event.chargebeeSync.lastError ?? null,
		}
		: null,
});
