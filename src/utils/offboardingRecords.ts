import { Db, Document, ObjectId, WithId } from 'mongodb';
import type { User } from '../models/user';
import type { OffboardingJob } from '../models/offboarding';
import { loginIds } from './offboardingStores';
import { requireSafe } from './offboarding';

const tenantCollections = ['products', 'projects', 'departments', 'sourceFiles', 'bookmarks'];
const workspaceCollections = [
	'workflows', 'workflowCounters', 'workflowDiscussion', 'workflowEvents', 'notifications', 'auditLogV2',
	'savedQueries', 'supportAttachments', 'exportJobs', 'uploadGrants', 'workspaceOnboarding', 'users',
];

const legacyScope = async (db: Db, workspaceId: ObjectId) => {
	const ids = (await Promise.all(['products', 'projects', 'departments', 'sourceFiles'].map((name) =>
		db.collection(name).distinct('_id', { workspace_id: workspaceId })))).flat();
	return { entityId: { $in: ids.flatMap((id) => [id, id.toString()]) } };
};

export const recordFilters = async (db: Db, job: OffboardingJob, members: WithId<User>[]) => {
	const { workspaceId, memberId } = job;
	const supportAttachmentQuotas = { userId: { $in: members.map((user) => user._id) } };
	const filters: Record<string, Document> = { supportAttachmentQuotas };
	if (memberId) {
		const subs = loginIds(members[0]);
		return Object.assign(filters, {
			users: { workspaceId, _id: memberId, status: 'inactive' },
			notifications: { workspaceId, userId: memberId },
			savedQueries: { workspaceId, ownerUserId: memberId },
			bookmarks: { workspace_id: workspaceId, user_id: memberId },
			exportJobs: { workspaceId, $or: [{ requestedByUserId: memberId }, { requestedBySub: { $in: subs } }] },
			supportAttachments: { workspaceId, userId: memberId },
			workspaceOnboarding: { workspaceId, userId: memberId },
		});
	}
	for (const name of tenantCollections) filters[name] = { workspace_id: workspaceId };
	for (const name of workspaceCollections) filters[name] = { workspaceId };
	filters.product_import_locks = { _id: workspaceId };
	filters.workspaceInviteCounters = { _id: { $regex: `^${workspaceId}:` } };
	filters.audit_log = await legacyScope(db, workspaceId);
	filters.workspaces = { _id: workspaceId };
	return filters;
};

export const redactPlatformInvites = async (db: Db, job: OffboardingJob, members: WithId<User>[]) => {
	await db.collection('platformAuditLogs').updateMany({
		$or: [
			{ action: 'workspace_admin.invite.create', 'target.workspaceId': job.workspaceId,
				...(job.memberId && { 'target.entityId': String(job.memberId) }) },
			{ action: 'workspace.provision_invite.create', 'target.entityId': { $in: members.flatMap(loginIds) } },
		],
	}, { $set: { summary: 'Invitation sent' }, $unset: { changes: '', 'target.entityId': '' } });
};

export const removeRecords = async (db: Db, filters: Record<string, Document>) => {
	const names = Object.keys(filters).filter((name) => name !== 'users' && name !== 'workspaces');
	if (filters.audit_log) names.unshift('audit_log');
	for (const name of new Set(names)) {
		const collection = db.collection(name);
		const scope = filters[name];
		for (;;) {
			const batch = await collection.find(scope, { projection: { _id: 1 } }).limit(500).toArray();
			if (!batch.length) break;
			const result = await collection.deleteMany({ $and: [scope, { _id: { $in: batch.map((row) => row._id) } }] });
			requireSafe(result.deletedCount, 'Could not remove all scoped records');
		}
	}
};

const snapshotUpdates = (doc: Document, member: WithId<User>, retainName: boolean) => {
	const changes: Document = {};
	const id = String(member._id);
	const visit = (value: unknown, path: string) => {
		if (!value || typeof value !== 'object' || value instanceof Date || value instanceof ObjectId) return;
		const obj = value as Document;
		if (String(obj.userId) === id) {
			const snapshot = obj.userSnapshot ?? obj;
			const prefix = obj.userSnapshot ? `${path}userSnapshot.` : path;
			if (typeof snapshot.email === 'string' && snapshot.email) changes[`${prefix}email`] = '';
			if (typeof snapshot.name === 'string' && (!retainName || snapshot.name.includes('@')) && snapshot.name !== 'Former member') {
				changes[`${prefix}name`] = 'Former member';
			}
		}
		for (const [key, child] of Object.entries(obj)) {
			if (!key.startsWith('$') && !key.includes('.')) visit(child, `${path}${key}.`);
		}
	};
	visit(doc, '');
	return changes;
};

const redactsName = (member: User, retainName: boolean) => !retainName || member.name.includes('@');

const namePattern = (name: string) => {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return { contains: new RegExp(escaped), word: new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu') };
};

export const assertNameRedactable = async (db: Db, member: WithId<User>, retainName: boolean) => {
	if (!redactsName(member, retainName)) return;
	requireSafe(member.name.trim(), 'Missing member name');
	const { contains, word } = namePattern(member.name);
	const others = await db.collection<User>('users').find({
		workspaceId: member.workspaceId, name: contains, _id: { $ne: member._id },
	}, { projection: { name: 1 } }).toArray();
	requireSafe(!others.some((user) => user.name.match(word)),
		'Another member has the same or an overlapping name. Review history manually before erasure.');
};

const scrubNameCopies = async (db: Db, member: WithId<User>) => {
	const { workspaceId, name } = member;
	await assertNameRedactable(db, member, false);
	const { contains, word } = namePattern(name);
	const swap = (value: unknown) => typeof value === 'string' ? value.replace(word, 'Former member') : value;
	const events = db.collection('workflowEvents');
	for (const field of ['data.repliedTo', 'data.requestedBy']) {
		await events.updateMany({ workspaceId, [field]: name }, { $set: { [field]: 'Former member' } });
	}
	await events.updateMany({ workspaceId, 'data.notified': name }, { $set: { 'data.notified.$[entry]': 'Former member' } },
		{ arrayFilters: [{ entry: name }] });
	const texts: [string, string[]][] = [['auditLogV2', ['summary', 'actor.name']], ['notifications', ['title', 'body']]];
	for (const [collection, fields] of texts) {
		const records = db.collection(collection);
		const query = { workspaceId, $or: [...fields.map((field) => ({ [field]: contains })),
			...(collection === 'auditLogV2' ? [{ 'changes.from': name }, { 'changes.to': name }] : [])] };
		for await (const row of records.find(query)) {
			const set: Document = {};
			for (const field of fields) {
				const [head, tail] = field.split('.');
				const value = tail ? row[head]?.[tail] : row[head];
				if (swap(value) !== value) set[field] = swap(value);
			}
			if (Array.isArray(row.changes)) {
				const changes = row.changes.map((change: Document) => ({ ...change, from: swap(change.from), to: swap(change.to) }));
				if (JSON.stringify(changes) !== JSON.stringify(row.changes)) set.changes = changes;
			}
			if (Object.keys(set).length) await records.updateOne({ _id: row._id, workspaceId }, { $set: set });
		}
	}
};

export const scrubHistory = async (db: Db, member: WithId<User>, retainName: boolean) => {
	const { workspaceId, _id } = member;
	const subs = loginIds(member);
	const actors = [...subs, _id.toString()];
	requireSafe(member.email.trim(), 'Missing member email');
	const email = member.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const emails = new RegExp(email, 'i');
	await db.collection('audit_log').updateMany({
		...await legacyScope(db, workspaceId!), actionBy: { $in: [...actors, member.email] },
	}, { $set: { actionBy: 'Former member' } });
	for (const name of ['workflows', 'workflowDiscussion', 'workflowEvents']) {
		const records = db.collection(name);
		for await (const row of records.find({ workspaceId })) {
			const changes = snapshotUpdates(row, member, retainName);
			if (!Object.keys(changes).length) continue;
			const guard = name === 'workflows'
				? { assignments: row.assignments, replacedAssignments: row.replacedAssignments ?? null } : {};
			const result = await records.updateOne({ _id: row._id, workspaceId, ...guard }, { $set: changes });
			requireSafe(result.matchedCount, 'Workflow changed. Retry to finish redaction.');
		}
	}
	const audit = db.collection('auditLogV2');
	if (redactsName(member, retainName)) await scrubNameCopies(db, member);
	await audit.updateMany({ workspaceId, 'actor.name': emails }, { $set: { 'actor.name': 'Former member' } });
	const byActor = { workspaceId, 'actor.userId': { $in: actors } };
	await audit.updateMany(byActor, {
		$unset: { 'actor.email': '', 'actor.profileAvatar': '' },
		...(!retainName && { $set: { 'actor.name': 'Former member' } }),
	});
	await audit.updateMany({ ...byActor, 'actor.name': /@/ }, { $set: { 'actor.name': 'Former member' } });
	await audit.updateMany({ workspaceId, 'entity.type': 'user', 'entity.id': String(_id) }, {
		$unset: { changes: '' },
		$set: { summary: retainName && !member.name.includes('@') ? `Member event: ${member.name}` : 'Former member event' },
	});
	await audit.updateMany({ workspaceId, summary: emails }, { $set: { summary: 'Member event' } });
	await db.collection('notifications').updateMany({
		workspaceId, userId: { $ne: _id },
		$or: [{ 'meta.removedUserId': String(_id) }, { title: emails }, { body: emails }],
	}, { $set: { title: 'Workspace activity' }, $unset: { body: '', meta: '' } });
	await db.collection<{ adminIds: ObjectId[]; userIds: ObjectId[] }>('workspaces')
		.updateOne({ _id: workspaceId! }, { $pull: { adminIds: _id, userIds: _id } });
};
