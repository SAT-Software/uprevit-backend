import { AdminDeleteUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { verifiedLogin } from './memberLogin';
import { DeleteObjectsCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { Db, ObjectId, WithId } from 'mongodb';
import type { User } from '../models/user';
import type { OffboardingJob } from '../models/offboarding';
import { DELETED_SOURCE_FILES_COLLECTION } from '../models/sourceFiles';
import { requireSafe } from './offboarding';
import { readSecureParameter } from './ssm';
import { toPersistedUploadKey } from './s3-storage';

const s3 = new S3Client({});
const cognito = new CognitoIdentityProviderClient({});
type Member = WithId<User>;
type FileVersion = { Key: string; VersionId: string };

const versions = async (Bucket: string, Prefix: string, exact: boolean) => {
	const entries: FileVersion[] = [];
	let KeyMarker: string | undefined;
	let VersionIdMarker: string | undefined;
	do {
		const page = await s3.send(new ListObjectVersionsCommand({ Bucket, Prefix, KeyMarker, VersionIdMarker }));
		for (const item of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
			if (!item.Key || (exact && item.Key !== Prefix)) continue;
			entries.push({ Key: item.Key, VersionId: item.VersionId ?? 'null' });
		}
		KeyMarker = page.NextKeyMarker;
		VersionIdMarker = page.NextVersionIdMarker;
	} while (KeyMarker);
	return entries;
};

export const assetReferences = async (db: Db, workspaceId: ObjectId, excludedMember?: ObjectId) => {
	const keys = new Set<string>();
	const sources = [
		db.collection('workspaces').find({ _id: workspaceId }, { projection: { logo: 1 } }),
		db.collection('users').find({ workspaceId, ...(excludedMember && { _id: { $ne: excludedMember } }) }, { projection: { profileAvatar: 1 } }),
		...['projects', 'departments', 'sourceFiles'].map((name) =>
			db.collection(name).find({ workspace_id: workspaceId }, { projection: { image: 1, key: 1 } })),
		db.collection('products').find({ workspace_id: workspaceId }, {
			projection: { label_components: 1, symbols_graphics: 1, label_tags: 1 },
		}),
	];
	const visit = (value: unknown) => {
		if (typeof value === 'string' && value.includes('uploads/')) {
			const key = toPersistedUploadKey(value);
			if (key) keys.add(key);
		} else if (value && typeof value === 'object' && !(value instanceof ObjectId)) {
			for (const child of Object.values(value)) visit(child);
		}
	};
	for (const source of sources) {
		for await (const row of source) visit(row);
	}
	return keys;
};

export const storedFiles = async (db: Db, job: OffboardingJob, members: Member[]) => {
	const { workspaceId, memberId } = job;
	const uploads = process.env.UPLOADS_BUCKET!;
	const exportsBucket = process.env.EXPORTS_BUCKET!;
	const support = process.env.SUPPORT_ATTACHMENTS_BUCKET!;
	const files = new Map<string, FileVersion[]>([[uploads, []], [exportsBucket, []], [support, []]]);
	const collect = async (bucket: string, prefix: string, exact = false) => {
		const found = await versions(bucket, prefix, exact);
		for (const entry of found) files.get(bucket)!.push(entry);
	};
	const base = `uploads/${workspaceId}/`;
	if (!memberId) {
		await collect(uploads, base);
		const deletedKeys = await db.collection(DELETED_SOURCE_FILES_COLLECTION).distinct('key', { workspace_id: workspaceId, key: { $gt: '' } });
		const refs = await assetReferences(db, workspaceId);
		for (const key of new Set<string>([...refs, ...deletedKeys])) {
			if (!key.startsWith(base) && !members.some((m) => loginIds(m).some((sub) => key.startsWith(`uploads/pending/${sub}/`)))) {
				requireSafe(!(await versions(uploads, key, true)).length, 'Unscoped upload found. Verify legacy ownership before deletion.');
			}
		}
	}
	for (const member of members) {
		for (const sub of loginIds(member)) {
			requireSafe(/^[a-zA-Z0-9_-]+$/.test(sub), 'Invalid login reference');
			await collect(uploads, `uploads/pending/${sub}/`);
		}
		if (!memberId) continue;
		const history = await db.collection('auditLogV2').find({
			workspaceId, 'entity.type': 'user', 'entity.id': String(memberId), 'changes.path': 'profileAvatar',
		}, { projection: { changes: 1 } }).toArray();
		const avatars = new Set([member.profileAvatar, ...history.flatMap((row) => (row.changes as { path: string; from?: unknown; to?: unknown }[])
			.filter((change) => change.path === 'profileAvatar').flatMap((change) => [change.from, change.to]))]
			.map((value) => typeof value === 'string' ? toPersistedUploadKey(value) : null).filter(Boolean) as string[]);
		const refs = avatars.size ? await assetReferences(db, workspaceId, memberId) : new Set<string>();
		for (const avatar of avatars) {
			requireSafe(avatar.startsWith(`${base}workspace/`), 'Review legacy avatar ownership');
			if (!refs.has(avatar)) await collect(uploads, avatar, true);
		}
	}
	const supportRecords = db.collection('supportAttachments').find({ workspaceId, ...(memberId && { userId: memberId }) });
	for await (const attachment of supportRecords) {
		requireSafe(attachment.key === `attachments/${attachment.attachmentId}`, 'Unverified support attachment');
		await collect(support, attachment.key, true);
	}
	const exportIds = memberId ? await db.collection('exportJobs').distinct('_id', {
		workspaceId, $or: [{ requestedByUserId: memberId }, { requestedBySub: { $in: loginIds(members[0]) } }],
	}) : [];
	for (const kind of ['products', 'reports', 'audit-logs', 'workspace']) {
		const prefix = `exports/${kind}/${workspaceId}/`;
		if (!memberId) await collect(exportsBucket, prefix);
		else for (const id of exportIds) await collect(exportsBucket, `${prefix}${id}/`);
	}
	return files;
};

export const removeFiles = async (files: Map<string, FileVersion[]>) => {
	for (const [Bucket, entries] of files) {
		for (let start = 0; start < entries.length; start += 1000) {
			const result = await s3.send(new DeleteObjectsCommand({
				Bucket, Delete: { Objects: entries.slice(start, start + 1000), Quiet: true },
			}));
			requireSafe(!result.Errors?.length, 'Storage deletion incomplete. Check version permissions and object holds.');
		}
	}
};

export const loginIds = (member: Member) => [member.cognitoSub, ...(member.previousSubs ?? [])].filter(Boolean);

const posthog = async (path: string, method = 'GET') => {
	const key = await readSecureParameter(process.env.OFFBOARDING_POSTHOG_KEY_PARAM);
	const project = process.env.OFFBOARDING_POSTHOG_PROJECT;
	requireSafe(key && project && /^\d+$/.test(project), 'Configure the PostHog deletion project and key');
	const result = await fetch(`https://us.posthog.com/api/projects/${project}/persons/${path}`, {
		method, headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000), redirect: 'error',
	});
	requireSafe(result.ok || (method === 'DELETE' && result.status === 404),
		'PostHog request failed. Check project, permissions and rate limits.');
	return result;
};

const personId = async (member: Member) => {
	const id = String(member._id);
	const { results, next } = await (await posthog(`?distinct_id=${id}`)).json() as {
		results: { id: string; distinct_ids: string[] }[];
		next: string | null;
	};
	requireSafe(Array.isArray(results) && results.length <= 1 && !next, 'Ambiguous PostHog identity');
	if (!results.length) return undefined;
	const person = results[0];
	requireSafe(/^[\da-f-]+$/i.test(String(person.id)) && person.distinct_ids?.includes(id)
		&& !person.distinct_ids.some((other: string) => other !== id && ObjectId.isValid(other)), 'Shared PostHog identity requires review');
	return String(person.id);
};

export const externalIdentities = async (db: Db, members: Member[], erase = false) => {
	const logins: string[] = [];
	const persons: string[] = [];
	for (const member of members) {
		const subs = loginIds(member);
		const matching = { $or: [{ cognitoSub: { $in: subs } }, { email: member.email }, { previousSubs: { $in: subs } }] };
		requireSafe(!await db.collection('users').findOne({ _id: { $ne: member._id }, ...matching })
			&& !await db.collection('platformAdmins').findOne(matching), 'Shared or platform login requires separate review');
		for (const sub of subs) {
			const Username = await verifiedLogin(member, sub);
			if (!Username) continue;
			logins.push(sub);
			if (erase) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: process.env.USER_POOL_ID!, Username }));
		}
		const person = await personId(member);
		if (person) {
			persons.push(person);
			if (erase) await posthog(`${person}/?delete_events=true`, 'DELETE');
		}
	}
	return { logins, persons };
};
