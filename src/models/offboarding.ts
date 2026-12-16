import type { ObjectId } from 'mongodb';

export const OFFBOARDING_JOBS = 'offboardingJobs';

export type OffboardingJob = {
	_id: ObjectId;
	workspaceId: ObjectId;
	memberId?: ObjectId;
	requesterId?: ObjectId;
	target: string;
	createdAt: Date;
	status: 'preparing' | 'review' | 'queued' | 'failed';
	approvers: ObjectId[];
	firstApprovedAt?: Date;
	retentionReference?: string;
	preview?: { counts: Record<string, number>; digest: string };
	startedAt?: Date;
	memberScope?: string;
	retries?: number;
	claims?: number;
	leaseUntil?: Date;
	error?: string;
};
