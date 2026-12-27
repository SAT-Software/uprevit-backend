import { ObjectId } from "mongodb";
import type { WorkflowCompletionMode } from './workflow';

export type WorkspaceFreeze = {
	enabled: boolean;
	updatedAt: Date;
	updatedByPlatformAdminId?: ObjectId;
};

export type WorkspacePauseItem = { itemPriceId: string; quantity?: number };

export type WorkspaceActor = { kind: 'workspace_admin' | 'platform_admin'; id: ObjectId };

export type SubscriptionCancellation = {
	subscriptionId: string;
	endsAt: Date;
	requestedAt: Date;
	requestedBy: WorkspaceActor;
	/** Chargebee's own time of the scheduled cancellation, once it confirmed it. */
	chargebeeScheduledAt?: number;
	remainingBillingCycles?: number;
};

export type WorkspacePause = {
	status: 'scheduled' | 'paused' | 'resuming';
	requestedAt: Date;
	requestedBy: WorkspaceActor;
	subscriptionId: string;
	startsAt: Date;
	confirmedAt?: Date;
	startedAt?: Date;
	ssoSyncStartedAt?: Date;
	ssoSyncedAt?: Date;
	target: WorkspacePauseItem[];
	purchasedSeats?: { full: number; approver: number };
	coupons: Array<{ id: string; applyTill?: Date }>;
	resumeItems?: WorkspacePauseItem[];
	resumeCouponIds?: string[];
	resumeTermEndsAt?: Date;
	resumeTermMoved?: boolean;
	operationId?: string;
	updatedAt: Date;
};

export type ProductStage = {
	id: string;
	name: string;
	color: string;
};

export type Workspace = {
	_id?: ObjectId;
	workspaceName: string;
	companyName: string;
	companyId?: string;
	description: string;
	logo: string;
	plan: string;
	planName: string;
	planId: string;
	planStart: Date | null;
	planEnd: Date | null;
	cost: number;
	adminIds?: ObjectId[];
	userIds?: ObjectId[];
	workspaceUsageFreeze?: WorkspaceFreeze;
	workspaceAccessFreeze?: WorkspaceFreeze;
	workspacePause?: WorkspacePause;
	/** Last cancellation made in the app; it applies only while `endedAt` still matches it. */
	subscriptionCancellation?: SubscriptionCancellation;
	/** Set while the app changes the Chargebee subscription; left behind when that change did not finish. */
	billingSyncUntil?: Date;
	endedAt?: Date;
	offboarding?: {
		hold?: boolean;
		exportStatus?: 'none' | 'requested' | 'delivered';
		exportJobId?: ObjectId;
		earlyRequest?: string;
		revision: ObjectId;
	};
	deletionJobId?: ObjectId;
	contractUpdatedAt?: Date;
	contractEndSource?: 'chargebee';
	memberListIncludeInactive?: boolean;
	workflowPrefix?: string;
	defaultWorkflowCompletionMode?: WorkflowCompletionMode;
	supportReplayEnabled?: boolean;
	productStages?: ProductStage[];
	productStagesRevision?: number;
	productStagesTouchCount?: number;
};
