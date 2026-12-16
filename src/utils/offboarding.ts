import { createHash } from 'node:crypto';
import { Db, ObjectId } from 'mongodb';
import type { PlatformAdmin } from '../models/platformAdmin';
import type { Workspace } from '../models/workspace';
import type { User } from '../models/user';
import { OFFBOARDING_JOBS, type OffboardingJob } from '../models/offboarding';

export const DAY = 86400000;
export const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const jobs = (db: Db) => db.collection<OffboardingJob>(OFFBOARDING_JOBS);
export const memberDigest = (user: User) => digest(user.workspaceId, user._id, user.cognitoSub,
	user.previousSubs, user.email, user.name, user.profileAvatar, user.status, user.removedAt, user.removedByUserId);
export const workspaceDigest = (workspace: Workspace) => digest(workspace._id, workspace.workspaceName,
	workspace.endedAt, workspace.offboarding?.revision, workspace.contractUpdatedAt);

export class OffboardingConflict extends Error {}

export const requireSafe = (condition: unknown, reason: string): void => {
	if (!condition) throw new OffboardingConflict(reason);
};

export const assertOperator = async (db: Db, workspaceId: ObjectId, operator: PlatformAdmin | null) => {
	if (!operator || operator.status !== 'active' || !['owner', 'operator'].includes(operator.role)) {
		throw new OffboardingConflict('An active platform operator is required');
	}
	const identities = await db.collection<User>('users').find({
		$or: [{ cognitoSub: operator.cognitoSub }, { email: operator.email.trim().toLowerCase() }],
	}, { projection: { workspaceId: 1, status: 1, cognitoSub: 1 } }).toArray();
	requireSafe(identities.length === 1 && identities[0].status === 'active'
		&& identities[0].cognitoSub === operator.cognitoSub && identities[0].workspaceId
		&& !workspaceId.equals(identities[0].workspaceId), 'Approval requires an independent operator outside this workspace');
};

export const checkTarget = async (db: Db, workspace: Workspace, job: OffboardingJob) => {
	const { workspaceId, memberId } = job;
	requireSafe(!workspace.offboarding?.hold, 'Legal hold is active');
	requireSafe(!workspace.deletionJobId || job._id.equals(workspace.deletionJobId), 'Another deletion is being processed');
	if (memberId) {
		const member = await db.collection<User>('users').findOne({ _id: memberId, workspaceId });
		requireSafe(job.status === 'preparing' || (member?.removedAt && member.removedAt.getTime() <= Date.now() - 3600000),
			'Wait one hour after removal for outstanding uploads to expire');
		requireSafe(member?.status === 'inactive' && member.removedAt && memberDigest(member) === job.target
			&& (!member.reactivatingUntil || member.reactivatingUntil.getTime() < Date.now()),
		'Membership changed. Cancel and request again.');
		requireSafe(job.startedAt || (job.requesterId && await db.collection('users').findOne({
			_id: job.requesterId, workspaceId, status: 'active', userType: 'admin',
		})), 'Requesting admin is no longer authorized');
	} else {
		const end = workspace.endedAt?.getTime();
		requireSafe(end && end <= Date.now() && workspaceDigest(workspace) === job.target, 'Contract details changed or not yet ended');
		requireSafe(workspace.offboarding?.exportStatus !== 'requested', 'Complete outstanding exports first');
		requireSafe(workspace.offboarding?.earlyRequest || Date.now() >= end! + 45 * DAY, 'Export window is still open');
		requireSafe(Date.now() >= Math.max(end!, workspace.contractUpdatedAt?.getTime() ?? 0) + 3600000,
			'Wait one hour after closing access for outstanding uploads to expire');
	}
	if (job.startedAt) {
		requireSafe(job._id.equals(workspace.deletionJobId), 'Deletion lock lost');
		return;
	}
	for (const id of job.approvers) {
		await assertOperator(db, workspaceId, await db.collection<PlatformAdmin>('platformAdmins').findOne({ _id: id }));
	}
};

export const submitJob = async (db: Db, job: OffboardingJob) => {
	await jobs(db).createIndex({ workspaceId: 1, memberId: 1 }, { unique: true });
	await jobs(db).insertOne(job);
};
