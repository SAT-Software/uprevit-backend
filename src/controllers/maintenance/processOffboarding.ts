import { Db } from 'mongodb';
import type { OffboardingJob } from '../../models/offboarding';
import type { User } from '../../models/user';
import type { Workspace } from '../../models/workspace';
import type { PlatformAuditLog } from '../../models/platformAuditLog';
import { getDb, withTransaction } from '../../utils/db';
import { logError } from '../../utils/logger';
import { emitMonitoringMetric } from '../../utils/metrics';
import { checkTarget, DAY, digest, jobs, memberDigest, OffboardingConflict, requireSafe } from '../../utils/offboarding';
import { externalIdentities, removeFiles, storedFiles } from '../../utils/offboardingStores';
import {
	planHistoryRedaction, recordFilters, redactPlatformInvites, removeRecords, scrubHistory,
} from '../../utils/offboardingRecords';

const inventory = async (db: Db, job: OffboardingJob) => {
	const { workspaceId, memberId } = job;
	const members = await db.collection<User>('users').find({
		workspaceId, ...(memberId && { _id: memberId }),
	}).sort({ _id: 1 }).toArray();
	requireSafe(!memberId || members.length === 1, 'Member not found');
	const filters = await recordFilters(db, job, members);
	requireSafe(!await db.collection('exportJobs').findOne({
		...filters.exportJobs, status: { $in: ['queued', 'processing'] },
	}), 'Wait for active export jobs to finish');
	const counts: Record<string, number> = {};
	for (const [name, filter] of Object.entries(filters)) counts[name] = await db.collection(name).countDocuments(filter);
	const files = await storedFiles(db, job, members);
	for (const [bucket, entries] of files) counts[`S3: ${bucket}`] = entries.length;
	const identities = await externalIdentities(db, members);
	counts.Cognito = identities.logins.length;
	counts.PostHog = identities.persons.length;
	const memberScope = digest(members.map(memberDigest));
	const preview = { counts, digest: digest(job._id, job.target, counts, [...files], identities, memberScope) };
	return { members, memberScope, files, filters, preview };
};

const start = async (job: OffboardingJob, workspace: Workspace, memberScope: string) => {
	const { workspaceId, memberId, _id } = job;
	const now = new Date();
	await withTransaction(async (db, session) => {
		const locked = await db.collection<Workspace>('workspaces').updateOne({
			_id: workspaceId, deletionJobId: { $exists: false },
			'offboarding.revision': workspace.offboarding?.revision ?? { $exists: false },
			endedAt: workspace.endedAt ?? { $exists: false },
		}, { $set: { deletionJobId: _id } }, { session });
		requireSafe(locked.matchedCount, 'Workspace changed or another job started');
		if (memberId) {
			const user = await db.collection<User>('users').findOneAndUpdate({
				_id: memberId, workspaceId, status: 'inactive', erasureJobId: { $exists: false },
				$or: [{ reactivatingUntil: { $exists: false } }, { reactivatingUntil: { $lt: now } }],
			}, { $set: { erasureJobId: _id } }, { session });
			requireSafe(user && memberDigest(user) === job.target, 'Member changed before deletion');
		} else {
			const current = await db.collection<User>('users').find({ workspaceId }, { session }).sort({ _id: 1 }).toArray();
			requireSafe(digest(current.map(memberDigest)) === memberScope, 'Membership changed. Refresh the preview and approve again.');
		}
		const result = await jobs(db).updateOne({ _id, status: 'queued', startedAt: { $exists: false } },
			{ $set: { startedAt: now, memberScope } }, { session });
		requireSafe(result.matchedCount, 'Approval changed');
	});
};

const processJob = async (db: Db, job: OffboardingJob) => {
	const { _id, workspaceId, memberId, approvers } = job;
	const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId });
	if (!workspace) throw new OffboardingConflict('Missing workspace');
	await checkTarget(db, workspace, job);
	const { members, memberScope, files, filters, preview } = await inventory(db, job);
	if (job.status === 'preparing') {
		await jobs(db).updateOne({ _id, status: 'preparing' }, {
			$set: { preview, status: 'review' }, $unset: { leaseUntil: '', claims: '' },
		});
		return;
	}
	requireSafe(job.preview && approvers.length === (memberId ? 1 : 2), 'Missing approval');
	const plan = memberId ? await planHistoryRedaction(db, members[0], Boolean(job.retentionReference)) : [];
	await checkTarget(db, workspace, job);
	if (!job.startedAt) {
		requireSafe(job.preview!.digest === preview.digest, 'Inventory changed. Refresh the preview and approve again.');
		await start(job, workspace, memberScope);
	} else requireSafe(memberScope === job.memberScope, 'Membership changed since approval. Manual review required.');
	await externalIdentities(db, members, true);
	await removeFiles(files);
	let remaining = await externalIdentities(db, members);
	if (remaining.persons.length) {
		await new Promise((resolve) => setTimeout(resolve, 3000));
		remaining = await externalIdentities(db, members);
	}
	requireSafe(!remaining.logins.length && !remaining.persons.length, 'Identity removal not yet verified');
	const remainingFiles = await storedFiles(db, job, members);
	requireSafe([...remainingFiles.values()].every((entries) => !entries.length), 'Files remain. Retry to verify.');
	if (memberId) await scrubHistory(db, members[0], Boolean(job.retentionReference), plan);
	await redactPlatformInvites(db, job, members);
	await removeRecords(db, filters);
	await withTransaction(async (tx, session) => {
		const current = await tx.collection<User>('users').find({
			workspaceId, ...(memberId && { _id: memberId, erasureJobId: _id }),
		}, { session }).sort({ _id: 1 }).toArray();
		requireSafe(digest(current.map(memberDigest)) === memberScope, 'Membership changed during deletion');
		const deleted = await tx.collection('users').deleteMany(filters.users, { session });
		requireSafe(deleted.deletedCount === members.length, 'Member count changed');
		if (memberId) {
			const unlocked = await tx.collection('workspaces').updateOne({ _id: workspaceId, deletionJobId: _id },
				{ $unset: { deletionJobId: '' } }, { session });
			requireSafe(unlocked.modifiedCount, 'Workspace lock lost');
		} else {
			const result = await tx.collection('workspaces').deleteOne({ _id: workspaceId, deletionJobId: _id }, { session });
			requireSafe(result.deletedCount, 'Workspace lock lost');
		}
		await jobs(tx).deleteMany(memberId ? { _id } : { workspaceId }, { session });
		await tx.collection<PlatformAuditLog>('platformAuditLogs').insertOne({
			schemaVersion: 1, action: 'workspace.offboarding', status: 'success', occurredAt: new Date(),
			target: { type: memberId ? 'user' : 'workspace', workspaceId, entityId: String(_id) },
			actor: { groups: [], cognitoSub: 'offboarding-worker' }, metadata: { source: 'job' },
			summary: memberId ? 'Member erasure verified' : 'Workspace deletion verified',
			changes: [
				{ path: 'deleted', to: job.preview!.counts },
				{ path: 'approvals', to: approvers.length },
				...(memberId ? [{ path: 'expiredExportCleanup', to: 'Deferred to export bucket lifecycle' }] : []),
				{ path: 'retentionReference', to: job.retentionReference },
			],
		}, { session });
	});
};

export const lambdaHandler = async () => {
	const db = await getDb();
	const now = new Date();
	const due = await db.collection('workspaces').countDocuments({ endedAt: { $lte: new Date(now.getTime() - 75 * DAY) } });
	const stalled = await jobs(db).countDocuments({ $or: [
		{ status: 'failed' }, { createdAt: { $lte: new Date(now.getTime() - 7 * DAY) } },
	] });
	emitMonitoringMetric('OffboardingNeedsAttention', due + stalled);
	const job = await jobs(db).findOneAndUpdate({
		status: { $in: ['preparing', 'queued'] },
		$or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }],
	}, { $set: { leaseUntil: new Date(now.getTime() + 16 * 60000) }, $inc: { claims: 1 } },
	{ sort: { createdAt: 1 }, returnDocument: 'after' });
	if (!job) return;
	if (job.claims! > 5) {
		await jobs(db).updateOne({ _id: job._id, leaseUntil: job.leaseUntil },
			{ $set: { status: 'failed', error: 'Runs keep timing out. Review the job before retrying.' }, $unset: { leaseUntil: '' } });
		emitMonitoringMetric('OffboardingNeedsAttention');
		return;
	}
	try {
		await processJob(db, job);
	} catch (error) {
		const message = error instanceof OffboardingConflict ? error.message : 'Verification failed. Review the job and retry.';
		logError('Offboarding stopped', new Error(message), { jobId: String(job._id) });
		emitMonitoringMetric('OffboardingNeedsAttention');
		const current = await jobs(db).findOne({ _id: job._id, leaseUntil: job.leaseUntil });
		if (!current) return;
		const attempts = current.retries ?? 0;
		if (current.startedAt && attempts < 3) {
			await jobs(db).updateOne({ _id: job._id, leaseUntil: job.leaseUntil }, {
				$set: { leaseUntil: new Date(Date.now() + 60000 * 2 ** attempts), error: `${message} Retrying automatically.` },
				$inc: { retries: 1 },
			});
		} else {
			await jobs(db).updateOne({ _id: job._id, leaseUntil: job.leaseUntil },
				{ $set: { status: 'failed', error: message }, $unset: { leaseUntil: '' } });
		}
	}
};
