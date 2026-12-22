import { Db, Document, ObjectId, WithId } from 'mongodb';
import type { User } from '../models/user';
import type { OffboardingJob } from '../models/offboarding';
import { DELETED_SOURCE_FILES_COLLECTION } from '../models/sourceFiles';
import { loginIds } from './offboardingStores';
import { requireSafe } from './offboarding';

const tenantCollections = ['products', 'projects', 'departments', 'sourceFiles', DELETED_SOURCE_FILES_COLLECTION, 'bookmarks'];
const workspaceCollections = [
	'workflows', 'workflowCounters', 'workflowDiscussion', 'workflowEvents', 'notifications', 'auditLogV2',
	'savedQueries', 'supportAttachments', 'exportJobs', 'uploadGrants', 'workspaceOnboarding', 'users',
];

const legacyScope = async (db: Db, workspaceId: ObjectId) => {
	const ids = (await Promise.all(['products', 'projects', 'departments', 'sourceFiles', DELETED_SOURCE_FILES_COLLECTION].map((name) =>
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

const former = 'Former member';

export const planHistoryRedaction = async (db: Db, member: WithId<User>, retainName: boolean) => {
	const { workspaceId, _id } = member;
	const redact = (name: string) => name && name !== former && (!retainName || name.includes('@'));
	const updates: { workflowId: ObjectId; names: string[] }[] = [];
	const workflows = db.collection('workflows').find({
		workspaceId, $or: [{ 'assignments.userId': _id }, { 'replacedAssignments.userId': _id }],
	}, { projection: { assignments: 1, replacedAssignments: 1 } });
	for await (const workflow of workflows) {
		const assignments = [...workflow.assignments, ...(workflow.replacedAssignments ?? [])];
		const names = assignments.filter((a) => _id.equals(a.userId) && redact(a.userSnapshot.name))
			.map((a) => a.userSnapshot.name as string);
		if (!names.length) continue;
		const tokens = (name: string) => name.split(', ');
		const shared = assignments.some((a) => !_id.equals(a.userId) && names.some((name) => name === a.userSnapshot.name
			|| tokens(a.userSnapshot.name ?? '').includes(name) || tokens(name).includes(a.userSnapshot.name)));
		requireSafe(!shared, 'Ambiguous approver history. Review the shared display name before erasure.');
		updates.push({ workflowId: workflow._id, names });
	}
	return updates;
};

const scrubWorkflowCopies = async (
	db: Db, member: WithId<User>, retainName: boolean, plan: Awaited<ReturnType<typeof planHistoryRedaction>>,
) => {
	const { workspaceId, _id } = member;
	const events = db.collection('workflowEvents');
	const notices = db.collection('notifications');
	const neutral = { $set: { title: 'Workspace activity' }, $unset: { body: '' as const } };
	const discussions = await db.collection('workflowDiscussion').distinct('_id', { workspaceId, 'authorSnapshot.userId': _id });
	for (const field of ['data.repliedTo', 'data.requestedBy']) {
		await events.updateMany({
			workspaceId, 'data.discussionItemId': { $in: discussions }, [field]: retainName ? /@/ : { $type: 'string', $nin: ['', former] },
		}, { $set: { [field]: former } });
	}
	for (const { workflowId, names } of plan) {
		await events.updateMany({ workspaceId, workflowId, 'data.notified': { $in: names } },
			{ $set: { 'data.notified.$[entry]': former } }, { arrayFilters: [{ entry: { $in: names } }] });
		const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
		await notices.updateMany({
			workspaceId, 'meta.workflowId': String(workflowId),
			$or: [
				{ type: 'workflow.approver_unavailable', title: new RegExp(`(?:^|, )(?:${alternatives})(?:, | can no longer approve )`) },
				{ type: 'workflow.approval_requested', body: new RegExp(` instead of (?:${alternatives}) on "`) },
				{ type: 'workflow.approver_replaced', body: new RegExp(`^(?:${alternatives}) now approves as `) },
				{ type: 'workflow.change_request_addressed', body: new RegExp(`^(?:${alternatives})'s request, now yours`) },
			],
		}, neutral);
	}
	for (const side of ['from', 'to']) {
		const actor = `data.${side}`;
		const replacements = events.find({
			workspaceId, type: 'approver_replaced', [`${actor}.userId`]: _id, ...(retainName && { [`${actor}.name`]: /@/ }),
		});
		for await (const event of replacements) {
			await db.collection('auditLogV2').updateMany({
				workspaceId, eventKey: 'workflow.approver_replaced', 'entity.id': String(event.workflowId),
				occurredAt: event.createdAt, changes: { $elemMatch: { path: 'assignments.userId', [side]: event.data[side].name } },
			}, { $set: { [`changes.$[entry].${side}`]: former, summary: 'Replaced workflow approver' } },
			{ arrayFilters: [{ 'entry.path': 'assignments.userId', [`entry.${side}`]: event.data[side].name }] });
		}
	}
	await notices.updateMany({ workspaceId, $or: [
		{ 'meta.removedUserId': String(_id) },
		{ 'meta.actorUserId': String(_id), ...(retainName && { $or: [{ title: /@/ }, { body: /@/ }] }) },
	] }, neutral);
};

export const scrubHistory = async (
	db: Db, member: WithId<User>, retainName: boolean, plan: Awaited<ReturnType<typeof planHistoryRedaction>>,
) => {
	const { workspaceId, _id } = member;
	const subs = loginIds(member);
	const actors = [...subs, _id.toString()];
	requireSafe(member.email.trim(), 'Missing member email');
	const email = member.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const address = new RegExp(`^${email}$`, 'i');
	await scrubWorkflowCopies(db, member, retainName, plan);
	await db.collection('audit_log').updateMany({
		...await legacyScope(db, workspaceId!), actionBy: { $in: [...actors, address] },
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
	await audit.updateMany({
		workspaceId, 'legacy.source': 'audit_log', 'actor.name': { $in: [...actors, address] },
	}, { $set: { 'actor.name': former } });
	const byActor = { workspaceId, 'actor.userId': { $in: actors } };
	await audit.updateMany(byActor, {
		$unset: { 'actor.email': '', 'actor.profileAvatar': '' },
		...(!retainName && { $set: { 'actor.name': 'Former member' } }),
	});
	await audit.updateMany({ ...byActor, 'actor.name': /@/ }, { $set: { 'actor.name': 'Former member' } });
	if (!retainName || member.name.includes('@')) {
		const ids = [_id, String(_id)];
		const has = (value: unknown) => [value].flat().some((id) => String(id) === String(_id));
		for await (const row of audit.find({
			workspaceId, eventKey: { $in: ['product.owner.changed', 'product.contributor.added', 'product.contributor.removed'] },
			$or: [{ 'changes.from': { $in: ids } }, { 'changes.to': { $in: ids } }],
		})) {
			const change = row.changes?.find((c: { path: string }) => ['owner_user_id', 'contributor_user_ids'].includes(c.path));
			const target = row.eventKey === 'product.contributor.removed'
				? has(change?.from) && !has(change?.to) : has(change?.to) && !has(change?.from);
			if (!target) continue;
			await audit.updateOne({ _id: row._id }, {
				$set: { summary: String(row.summary).replace(/^(made|added|removed) .+? (the Product Owner|as a contributor)/, `$1 ${former} $2`) },
			});
		}
	}
	await audit.updateMany({ workspaceId, 'entity.type': 'user', 'entity.id': String(_id) }, {
		$unset: { changes: '' },
		$set: { summary: retainName && !member.name.includes('@') ? `Member event: ${member.name}` : 'Former member event' },
	});
	await db.collection<{ adminIds: ObjectId[]; userIds: ObjectId[] }>('workspaces')
		.updateOne({ _id: workspaceId! }, { $pull: { adminIds: _id, userIds: _id } });
};
