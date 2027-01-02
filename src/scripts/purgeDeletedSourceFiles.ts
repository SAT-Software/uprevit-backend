import crypto from 'node:crypto';
import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { MongoClient, ObjectId, ServerApiVersion, type ClientSession, type Db } from 'mongodb';
import {
	PLATFORM_AUDIT_LOGS_COLLECTION,
	type PlatformAuditLog,
} from '../models/platformAuditLog';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile } from '../models/sourceFiles';
import type { Workspace } from '../models/workspace';
import { assetReferences } from '../utils/assetReferences';
import { keysUsedByOtherDeletedRecords, purgeGuardBlockers } from '../utils/deletedSourceFilesPurge';
import { protectedSourceFolderIds } from '../utils/sourceFileProtection';

/**
 * Permanently removes one deleted-source-file deletion group on a written customer request.
 * Dry-run by default; `--apply` requires the dry-run fingerprint, case reference and operator.
 * Claims the exact deletion generation before touching S3, holds an exclusive attempt lease,
 * keeps restore/list/scheduler from touching claimed rows, and leaves pending keys for a guarded retry.
 *
 * Usage:
 *   MONGODB_URI=... DB_NAME=... AWS_REGION=... UPLOADS_BUCKET=... EXPORTS_BUCKET=... \
 *   npm --prefix src run purge:deleted-source-files -- --workspace <id> --deletion <id> [--reference <caseId> --operator <name> --fingerprint <hash> --apply]
 */

const usage = [
	'Usage:',
	'  npm run purge:deleted-source-files -- --workspace <workspaceId> --deletion <deletionId>',
	'    [--reference <caseId> --operator <name> --fingerprint <dryRunHash> --apply]',
	'',
	'Required env:',
	'  MONGODB_URI, DB_NAME, AWS_REGION, UPLOADS_BUCKET, EXPORTS_BUCKET',
	'',
	'Dry-run unless --apply is passed. --reference, --operator and --fingerprint are required with --apply.',
].join('\n');

const LEASE_MS = 15 * 60 * 1000;

type Args = {
	workspaceId: ObjectId;
	deletionId: ObjectId;
	reference?: string;
	operator?: string;
	fingerprint?: string;
	apply: boolean;
};

const parseArgs = (argv: string[]): Args => {
	const values = new Map<string, string>();
	let apply = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--apply') {
			apply = true;
			continue;
		}
		if (!['--workspace', '--deletion', '--reference', '--operator', '--fingerprint'].includes(arg)) {
			console.error(`Unknown argument: ${arg}`);
			console.error(usage);
			process.exit(1);
		}
		const value = argv[index + 1];
		if (!value || value.startsWith('--')) {
			console.error(`Missing value for ${arg}`);
			console.error(usage);
			process.exit(1);
		}
		values.set(arg, value);
		index += 1;
	}
	const workspace = values.get('--workspace');
	const deletion = values.get('--deletion');
	if (!workspace || !ObjectId.isValid(workspace) || !deletion || !ObjectId.isValid(deletion)) {
		console.error(usage);
		process.exit(1);
	}
	const reference = values.get('--reference');
	const operator = values.get('--operator');
	const fingerprint = values.get('--fingerprint');
	if (apply && (!reference || !/^[a-zA-Z0-9_-]{3,80}$/.test(reference))) {
		console.error('--apply requires --reference <caseId> using letters, numbers, hyphens or underscores');
		console.error(usage);
		process.exit(1);
	}
	if (apply && (!operator || operator.trim().length < 2 || operator.trim().length > 120)) {
		console.error('--apply requires --operator <name> (2-120 characters)');
		console.error(usage);
		process.exit(1);
	}
	if (apply && (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint))) {
		console.error('--apply requires --fingerprint from a dry-run of the same records');
		console.error(usage);
		process.exit(1);
	}
	return {
		workspaceId: new ObjectId(workspace),
		deletionId: new ObjectId(deletion),
		reference,
		operator: operator?.trim(),
		fingerprint,
		apply,
	};
};

export type PurgeClaim = {
	reference: string;
	operator: string;
	claimedAt: Date;
	fingerprint: string;
	recordFingerprint: string;
	attemptId: string;
	leaseUntil: Date;
	s3Started: boolean;
	keys: string[];
	pendingKeys: string[];
	deletedObjects: number;
	keptCount: number;
};

export type PurgePlan = {
	workspaceName: string;
	fingerprint: string;
	recordFingerprint: string;
	records: { id: string; name: string; type: string; key?: string; deletedAt?: Date }[];
	keysToDelete: string[];
	pendingKeys: string[];
	keptKeys: { key: string; reason: string }[];
	blockers: string[];
	claim?: PurgeClaim;
};

const claimsEqual = (left: PurgeClaim, right: PurgeClaim): boolean =>
	left.reference === right.reference
	&& left.operator === right.operator
	&& left.fingerprint === right.fingerprint
	&& left.recordFingerprint === right.recordFingerprint
	&& left.attemptId === right.attemptId
	&& left.claimedAt.getTime() === right.claimedAt.getTime()
	&& left.leaseUntil.getTime() === right.leaseUntil.getTime()
	&& left.s3Started === right.s3Started
	&& left.deletedObjects === right.deletedObjects
	&& left.keptCount === right.keptCount
	&& left.keys.join('\n') === right.keys.join('\n')
	&& left.pendingKeys.join('\n') === right.pendingKeys.join('\n');

const buildRecordFingerprint = (
	workspaceId: ObjectId,
	deletionId: ObjectId,
	records: DeletedSourceFile[],
): string => crypto.createHash('sha256').update(JSON.stringify([
	workspaceId.toString(),
	deletionId.toString(),
	records.map((record) => [
		record._id.toString(),
		record.deletedAt?.toISOString() ?? null,
		record.type,
		record.name,
		record.key ?? null,
	]),
])).digest('hex');

const buildPlanFingerprint = (
	recordFingerprint: string,
	keysToDelete: string[],
	keptKeys: { key: string }[],
): string => crypto.createHash('sha256').update(JSON.stringify([
	recordFingerprint,
	[...keysToDelete].sort(),
	keptKeys.map(({ key }) => key).sort(),
])).digest('hex');

const sameRecords = (
	left: { id: string; name: string; type: string; key?: string; deletedAt?: Date }[],
	right: { id: string; name: string; type: string; key?: string; deletedAt?: Date }[],
): boolean => left.length === right.length && left.every((record, index) => {
	const other = right[index];
	return record.id === other.id
		&& record.deletedAt?.getTime() === other.deletedAt?.getTime()
		&& record.type === other.type
		&& record.name === other.name
		&& record.key === other.key;
});

/**
 * Builds the preview and safety checks for one deletion group.
 * @param {Db} db MongoDB database
 * @param {ObjectId} workspaceId Workspace id
 * @param {ObjectId} deletionId Deletion group id shared by records deleted together
 * @return {Promise<{workspace: Workspace | null; plan: PurgePlan | null}>} Workspace and plan, or null when no records match
 */
const buildPurgePlanInSession = async (
	db: Db,
	session: ClientSession,
	workspaceId: ObjectId,
	deletionId: ObjectId,
): Promise<{ workspace: Workspace | null; plan: PurgePlan | null }> => {
	const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId }, { session });
	if (!workspace) return { workspace: null, plan: null };
	const collection = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const records = await collection.find({ workspace_id: workspaceId, deletionId }, { session }).sort({ _id: 1 }).toArray();
	if (!records.length) return { workspace, plan: null };

	const blockers = purgeGuardBlockers(workspace);
	const recordIds = records.map(({ _id }) => _id);
	const protectedIds = new Set((await protectedSourceFolderIds(db, workspaceId, session)).map((id) => id.toString()));
	for (const record of records) {
		if (protectedIds.has(record._id.toString()) || (record.parentId && protectedIds.has(record.parentId.toString()))) {
			blockers.push(`Protected tree: "${record.name}" is linked to an in-review, released or obsolete product`);
		}
	}

	const folderIds = records.filter(({ type }) => type === 'folder').map(({ _id }) => _id);
	if (folderIds.length) {
		const children = await collection.find({
			workspace_id: workspaceId,
			parentId: { $in: folderIds },
			deletionId: { $ne: deletionId },
		}, { projection: { name: 1, deletionId: 1 }, session }).toArray();
		for (const child of children) {
			blockers.push(`Separately deleted child "${child.name}" (deletion ${child.deletionId.toString()}) would lose restore`);
		}
	}

	const prefix = `uploads/${workspaceId.toString()}/source-files/`;
	const keys: string[] = [];
	for (const record of records) {
		if (record.type !== 'file') continue;
		if (!record.key) {
			blockers.push(`File "${record.name}" has no storage key; review it manually`);
			continue;
		}
		if (!record.key.startsWith(prefix)) {
			blockers.push(`Unexpected key outside workspace source-files: ${record.key}`);
			continue;
		}
		keys.push(record.key);
	}

	const uniqueKeys = [...new Set(keys)];
	const references = uniqueKeys.length ? await assetReferences(db, workspaceId, undefined, session) : new Set<string>();
	const otherDeletedKeys = await keysUsedByOtherDeletedRecords(db, workspaceId, uniqueKeys, recordIds, session);
	const keptKeys: { key: string; reason: string }[] = [];
	const keysToDelete: string[] = [];
	for (const key of uniqueKeys) {
		if (otherDeletedKeys.has(key)) keptKeys.push({ key, reason: 'used by another deleted source file' });
		else if (references.has(key)) keptKeys.push({ key, reason: 'still referenced by live workspace data' });
		else keysToDelete.push(key);
	}

	const claims = records.flatMap(({ purgeClaim }) => (purgeClaim ? [purgeClaim] : []));
	let claim: PurgeClaim | undefined;
	if (claims.length) {
		const first = claims[0];
		if (claims.length !== records.length || !claims.every((item) => claimsEqual(item, first))) {
			blockers.push('Conflicting or partial purge claims on this deletion group; review before continuing');
		} else {
			claim = first;
		}
	}
	const pendingKeys = claim
		? claim.pendingKeys.filter((key) => keysToDelete.includes(key))
		: keysToDelete;
	const recordFingerprint = buildRecordFingerprint(workspaceId, deletionId, records);

	return {
		workspace,
		plan: {
			workspaceName: workspace.workspaceName,
			fingerprint: buildPlanFingerprint(recordFingerprint, keysToDelete, keptKeys),
			recordFingerprint,
			records: records.map((record) => ({
				id: record._id.toString(),
				name: record.name,
				type: record.type,
				key: record.key,
				deletedAt: record.deletedAt,
			})),
			keysToDelete,
			pendingKeys,
			keptKeys,
			blockers,
			claim,
		},
	};
};

/**
 * Reads live references, deleted groups and workspace state in one snapshot so a concurrent restore
 * cannot move a shared key between live and deleted collections while the plan is built.
 * @param {Db} db MongoDB database
 * @param {ObjectId} workspaceId Workspace id
 * @param {ObjectId} deletionId Deletion group id
 * @return {Promise<{workspace: Workspace | null; plan: PurgePlan | null}>} Workspace and plan
 */
export const buildPurgePlan = async (
	db: Db,
	workspaceId: ObjectId,
	deletionId: ObjectId,
): Promise<{ workspace: Workspace | null; plan: PurgePlan | null }> => {
	const session = db.client.startSession();
	try {
		let result: { workspace: Workspace | null; plan: PurgePlan | null } = { workspace: null, plan: null };
		await session.withTransaction(async () => {
			result = await buildPurgePlanInSession(db, session, workspaceId, deletionId);
		}, { readConcern: { level: 'snapshot' } });
		return result;
	} finally {
		await session.endSession();
	}
};

const printPlan = (workspaceId: ObjectId, deletionId: ObjectId, plan: PurgePlan) => {
	console.log(`Workspace: ${plan.workspaceName} (${workspaceId.toString()})`);
	console.log(`Deletion group: ${deletionId.toString()}`);
	console.log(`Fingerprint: ${plan.fingerprint}`);
	console.log(`Records: ${plan.records.length}`);
	for (const record of plan.records) {
		console.log(`  - ${record.type} ${record.id} "${record.name}"${record.key ? ` key=${record.key}` : ''}${record.deletedAt ? ` deleted=${record.deletedAt.toISOString()}` : ''}`);
	}
	console.log(`Objects to delete: ${plan.pendingKeys.length}`);
	for (const key of plan.pendingKeys) console.log(`  - ${key}`);
	if (plan.keptKeys.length) {
		console.log(`Objects kept: ${plan.keptKeys.length}`);
		for (const { key, reason } of plan.keptKeys) console.log(`  - ${key} (${reason})`);
	}
	if (plan.claim) {
		console.log(`Existing claim: reference=${plan.claim.reference} operator=${plan.claim.operator} attempt=${plan.claim.attemptId} leaseUntil=${plan.claim.leaseUntil.toISOString()} pending=${plan.claim.pendingKeys.length}`);
	}
	for (const blocker of plan.blockers) console.log(`BLOCKED: ${blocker}`);
};

const acquireClaim = async (
	db: Db,
	workspaceId: ObjectId,
	deletionId: ObjectId,
	request: { reference: string; operator: string; fingerprint: string },
	plan: PurgePlan,
): Promise<PurgeClaim> => {
	const { reference, operator, fingerprint } = request;
	const collection = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const recordIds = plan.records.map(({ id }) => new ObjectId(id));
	const attemptId = crypto.randomUUID();
	const now = new Date();
	const leaseUntil = new Date(now.getTime() + LEASE_MS);
	const existing = plan.claim;
	if (existing && (existing.reference !== reference || existing.operator !== operator)) {
		throw new Error(`Deletion group is already claimed by ${existing.operator} (${existing.reference})`);
	}
	if (existing && existing.fingerprint !== fingerprint) {
		throw new Error('Deleted source file generation fingerprint changed; stop and review');
	}
	if (existing && existing.recordFingerprint !== plan.recordFingerprint) {
		throw new Error('Deleted source file record generation changed; stop and review');
	}
	if (existing && existing.leaseUntil.getTime() > now.getTime()) {
		throw new Error(`Another purge attempt holds the lease until ${existing.leaseUntil.toISOString()}; retry later`);
	}

	const session = db.client.startSession();
	let acquired: PurgeClaim | undefined;
	try {
		await session.withTransaction(async () => {
			const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId }, { session });
			if (!workspace) throw new Error('Workspace not found');
			const blockers = purgeGuardBlockers(workspace);
			if (blockers.length) throw new Error(`Refusing to purge: ${blockers.join('; ')}`);
			const records = await collection.find({ workspace_id: workspaceId, deletionId }, { session }).sort({ _id: 1 }).toArray();
			const currentRecords = records.map((record) => ({
				id: record._id.toString(),
				name: record.name,
				type: record.type,
				key: record.key,
				deletedAt: record.deletedAt,
			}));
			if (!records.length || !sameRecords(currentRecords, plan.records)
				|| buildRecordFingerprint(workspaceId, deletionId, records) !== plan.recordFingerprint) {
				throw new Error('Deleted source file records changed; refresh and retry');
			}

			if (existing) {
				if (existing.fingerprint !== fingerprint) throw new Error('Deleted source file generation changed; stop and review');
				const sameClaim = records.every(({ purgeClaim }) => purgeClaim && claimsEqual(purgeClaim, existing));
				if (!sameClaim) throw new Error('Purge claim changed; stop and review');
				acquired = { ...existing, attemptId, leaseUntil };
				const result = await collection.updateMany({
					workspace_id: workspaceId,
					deletionId,
					_id: { $in: recordIds },
					'purgeClaim.reference': reference,
					'purgeClaim.operator': operator,
					'purgeClaim.fingerprint': fingerprint,
					'purgeClaim.leaseUntil': { $lte: now },
				}, { $set: { 'purgeClaim.attemptId': attemptId, 'purgeClaim.leaseUntil': leaseUntil } }, { session });
				if (result.modifiedCount !== records.length) throw new Error('Another purge attempt started; retry later');
			} else {
				if (records.some(({ purgeClaim }) => purgeClaim)) throw new Error('Deleted source file records changed; refresh and retry');
				acquired = {
					reference,
					operator,
					claimedAt: now,
					fingerprint,
					recordFingerprint: plan.recordFingerprint,
					attemptId,
					leaseUntil,
					s3Started: false,
					keys: plan.keysToDelete,
					pendingKeys: plan.pendingKeys,
					deletedObjects: 0,
					keptCount: plan.keptKeys.length,
				};
				const result = await collection.updateMany({
					workspace_id: workspaceId,
					deletionId,
					_id: { $in: recordIds },
					purgeClaim: { $exists: false },
				}, { $set: { purgeClaim: acquired } }, { session });
				if (result.modifiedCount !== records.length) throw new Error('Deleted source file records changed; refresh and retry');
			}
		});
	} finally {
		await session.endSession();
	}
	if (!acquired) throw new Error('Could not claim deleted source file records');
	return acquired;
};

const buildAudit = (
	workspaceId: ObjectId,
	deletionId: ObjectId,
	reference: string,
	operator: string,
	fingerprint: string,
	status: 'success' | 'failed',
	changes: PlatformAuditLog['changes'],
	errorMessage?: string,
): PlatformAuditLog => ({
	schemaVersion: 1,
	actor: { cognitoSub: 'operator-script', name: operator, groups: [] },
	action: 'workspace.deleted_source_file.purge',
	target: { type: 'workspace', workspaceId, entityId: deletionId.toString() },
	summary: status === 'success'
		? `Deleted source file purge completed (${reference})`
		: `Deleted source file purge needs retry (${reference})`,
	changes,
	metadata: { source: 'job' },
	status,
	...(errorMessage ? { errorMessage } : {}),
	occurredAt: new Date(),
});

const recordFailedAudit = async (db: Db, audit: PlatformAuditLog) => {
	try {
		await db.collection<PlatformAuditLog>(PLATFORM_AUDIT_LOGS_COLLECTION).insertOne(audit);
	} catch (error) {
		console.error('Could not write failed purge audit entry', error);
	}
};

/**
 * Claims and removes the records and unreferenced S3 objects for one deletion group.
 * Requires the dry-run fingerprint; holds an exclusive lease; stops on blockers, membership changes or S3 errors;
 * pending keys remain claimed for a guarded retry by the same reference/operator/fingerprint.
 * @param {Db} db MongoDB database
 * @param {ObjectId} workspaceId Workspace id
 * @param {ObjectId} deletionId Deletion group id
 * @param {{reference: string; operator: string; fingerprint: string}} request Dry-run fingerprint, case reference and operator
 * @param {S3Client} s3 S3 client
 * @param {string} bucket Uploads bucket
 * @return {Promise<{records: number; objectsDeleted: number; objectsKept: number}>} Applied counts
 */
export const applyPurgePlan = async (
	db: Db,
	workspaceId: ObjectId,
	deletionId: ObjectId,
	request: { reference: string; operator: string; fingerprint: string },
	s3: S3Client,
	bucket: string,
): Promise<{ records: number; objectsDeleted: number; objectsKept: number }> => {
	const { reference, operator, fingerprint } = request;
	const collection = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const initial = await buildPurgePlan(db, workspaceId, deletionId);
	if (!initial.workspace) throw new Error('Workspace not found');
	if (!initial.plan) throw new Error('No deleted source file records found for this workspace and deletion group');
	const initialPlan = initial.plan;
	if (initialPlan.blockers.length) throw new Error(`Refusing to purge: ${initialPlan.blockers.join('; ')}`);
	if (!initialPlan.claim && initialPlan.fingerprint !== fingerprint) {
		throw new Error('Dry-run fingerprint does not match current records; run dry-run again');
	}

	const createdClaim = !initialPlan.claim;
	const claim = await acquireClaim(db, workspaceId, deletionId, request, initialPlan);
	const recordIds = initialPlan.records.map(({ id }) => new ObjectId(id));
	const attemptId = claim.attemptId;
	const claimKeys = claim.keys;
	let pending = claim.pendingKeys.filter((key) => initialPlan.keysToDelete.includes(key));
	let deletedObjects = claim.deletedObjects;
	let s3Started = claim.s3Started;

	const ownedFilter = (extra: Record<string, unknown> = {}) => ({
		workspace_id: workspaceId,
		deletionId,
		_id: { $in: recordIds },
		'purgeClaim.reference': reference,
		'purgeClaim.operator': operator,
		'purgeClaim.fingerprint': fingerprint,
		'purgeClaim.attemptId': attemptId,
		...extra,
	});

	const updateGroupOwned = async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
		const session = db.client.startSession();
		try {
			await session.withTransaction(async () => {
				const result = await collection.updateMany(filter, update, { session });
				if (result.matchedCount !== recordIds.length) throw new Error('Lost purge claim ownership; stop and review');
			});
		} finally {
			await session.endSession();
		}
	};

	const persistProgress = async (keys: string[], incDeleted: number) => {
		const update: Record<string, unknown> = {
			$set: { 'purgeClaim.pendingKeys': keys, 'purgeClaim.leaseUntil': new Date(Date.now() + LEASE_MS) },
		};
		if (incDeleted) update.$inc = { 'purgeClaim.deletedObjects': incDeleted };
		await updateGroupOwned(ownedFilter(), update);
	};

	const failedChanges = (): PlatformAuditLog['changes'] => [
		{ path: 'records', from: recordIds.length, to: recordIds.length },
		{ path: 'objectsDeleted', from: 0, to: deletedObjects },
		{ path: 'pendingKeys', to: pending },
		{ path: 'reference', to: reference },
		{ path: 'operator', to: operator },
		{ path: 'fingerprint', to: fingerprint },
	];

	try {
		await persistProgress(pending, 0);
		while (pending.length) {
			const fresh = await buildPurgePlan(db, workspaceId, deletionId);
			if (!fresh.workspace) throw new Error('Workspace not found');
			if (!fresh.plan) throw new Error('Deleted source file records changed; refresh and retry');
			if (fresh.plan.blockers.length) throw new Error(`Refusing to purge: ${fresh.plan.blockers.join('; ')}`);
			const currentClaim = fresh.plan.claim;
			if (!currentClaim || currentClaim.reference !== reference || currentClaim.operator !== operator
				|| currentClaim.attemptId !== attemptId || currentClaim.fingerprint !== fingerprint
				|| currentClaim.recordFingerprint !== initialPlan.recordFingerprint) {
				throw new Error('Purge claim changed; stop and review');
			}
			if (fresh.plan.recordFingerprint !== initialPlan.recordFingerprint
				|| !sameRecords(fresh.plan.records, initialPlan.records)) {
				throw new Error('Deleted source file records changed; refresh and retry');
			}
			const allowed = new Set(fresh.plan.keysToDelete);
			pending = pending.filter((key) => allowed.has(key));
			await persistProgress(pending, 0);
			if (!pending.length) break;

			if (!s3Started) {
				await updateGroupOwned(ownedFilter({ 'purgeClaim.s3Started': false }), {
					$set: { 'purgeClaim.s3Started': true, 'purgeClaim.leaseUntil': new Date(Date.now() + LEASE_MS) },
				});
				s3Started = true;
			}

			const batch = pending.slice(0, 1000);
			let result;
			try {
				result = await s3.send(new DeleteObjectsCommand({
					Bucket: bucket,
					Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
				}));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await recordFailedAudit(db, buildAudit(
					workspaceId, deletionId, reference, operator, fingerprint, 'failed', failedChanges(), message,
				));
				throw new Error(`Object deletion outcome unknown (${message}). Pending keys kept for guarded retry: ${pending.join(', ')}`);
			}
			const errors = result.Errors ?? [];
			const batchKeys = new Set(batch);
			if (errors.some(({ Key }) => !Key || !batchKeys.has(Key))) {
				const message = 'S3 returned an unexpected error entry; batch outcome unknown';
				await recordFailedAudit(db, buildAudit(
					workspaceId, deletionId, reference, operator, fingerprint, 'failed', failedChanges(), message,
				));
				throw new Error(`${message}. Pending keys kept for guarded retry: ${pending.join(', ')}`);
			}
			const failedKeys = new Set(errors.flatMap(({ Key }) => (Key ? [Key] : [])));
			const succeeded = batch.filter((key) => !failedKeys.has(key));
			deletedObjects += succeeded.length;
			pending = pending.filter((key) => !succeeded.includes(key));
			await persistProgress(pending, succeeded.length);
			if (failedKeys.size) {
				const message = `Could not remove ${failedKeys.size} object(s)`;
				await recordFailedAudit(db, buildAudit(
					workspaceId, deletionId, reference, operator, fingerprint, 'failed', failedChanges(), message,
				));
				throw new Error(`${message}. Pending keys kept for guarded retry: ${pending.join(', ')}`);
			}
		}

		const objectsKept = claim.keptCount + (claimKeys.length - deletedObjects);
		const session = db.client.startSession();
		try {
			await session.withTransaction(async () => {
				const finalCheck = await buildPurgePlanInSession(db, session, workspaceId, deletionId);
				if (!finalCheck.workspace) throw new Error('Workspace not found');
				if (!finalCheck.plan) throw new Error('Deleted source file records changed; refresh and retry');
				if (finalCheck.plan.blockers.length) throw new Error(`Refusing to finalize: ${finalCheck.plan.blockers.join('; ')}`);
				const finalClaim = finalCheck.plan.claim;
				if (!finalClaim || finalClaim.attemptId !== attemptId || finalClaim.reference !== reference
					|| finalClaim.operator !== operator || finalClaim.fingerprint !== fingerprint
					|| finalClaim.recordFingerprint !== initialPlan.recordFingerprint) {
					throw new Error('Purge claim changed; stop and review');
				}
				if (finalCheck.plan.recordFingerprint !== initialPlan.recordFingerprint
					|| !sameRecords(finalCheck.plan.records, initialPlan.records)) {
					throw new Error('Deleted source file records changed; refresh and retry');
				}
				const ownedPending = ownedFilter({ 'purgeClaim.pendingKeys': { $size: 0 } });
				const remaining = await collection.find(ownedPending, { session }).toArray();
				if (remaining.length !== recordIds.length) {
					throw new Error('Deleted source file records changed; refresh and retry');
				}
				const result = await collection.deleteMany(ownedPending, { session });
				if (result.deletedCount !== recordIds.length) {
					throw new Error('Deleted source file records changed; refresh and retry');
				}
				const audit = buildAudit(workspaceId, deletionId, reference, operator, fingerprint, 'success', [
					{ path: 'records', from: recordIds.length, to: 0 },
					{ path: 'objectsDeleted', from: 0, to: deletedObjects },
					{ path: 'objectsKept', from: 0, to: objectsKept },
					{ path: 'reference', to: reference },
					{ path: 'operator', to: operator },
					{ path: 'fingerprint', to: fingerprint },
				]);
				await db.collection<PlatformAuditLog>(PLATFORM_AUDIT_LOGS_COLLECTION).insertOne(audit, { session });
			}, { readConcern: { level: 'snapshot' } });
		} finally {
			await session.endSession();
		}
		return { records: recordIds.length, objectsDeleted: deletedObjects, objectsKept };
	} catch (error) {
		if (createdClaim && !s3Started) {
			try {
				await updateGroupOwned(ownedFilter({ 'purgeClaim.s3Started': false }), { $unset: { purgeClaim: '' } });
			} catch {
				// Ownership was lost or records changed; leave the claim for review.
			}
		}
		throw error;
	}
};

const main = async () => {
	const { MONGODB_URI, DB_NAME, AWS_REGION, UPLOADS_BUCKET, EXPORTS_BUCKET } = process.env;
	if (!MONGODB_URI || !DB_NAME || !AWS_REGION || !UPLOADS_BUCKET || !EXPORTS_BUCKET) {
		throw new Error('MONGODB_URI, DB_NAME, AWS_REGION, UPLOADS_BUCKET and EXPORTS_BUCKET are required');
	}
	const args = parseArgs(process.argv.slice(2));
	const client = new MongoClient(MONGODB_URI, { serverApi: ServerApiVersion.v1 });
	await client.connect();
	try {
		const db = client.db(DB_NAME);
		const { workspace, plan } = await buildPurgePlan(db, args.workspaceId, args.deletionId);
		if (!workspace) throw new Error('Workspace not found');
		if (!plan) throw new Error('No deleted source file records found for this workspace and deletion group');
		printPlan(args.workspaceId, args.deletionId, plan);
		if (!args.apply) {
			console.log('Dry run: no changes made. Pass --apply --reference <caseId> --operator <name> --fingerprint <hash> to remove these records and objects.');
			return;
		}
		if (plan.blockers.length) throw new Error('Refusing to purge while blockers are present');
		const applied = await applyPurgePlan(
			db,
			args.workspaceId,
			args.deletionId,
			{ reference: args.reference!, operator: args.operator!, fingerprint: args.fingerprint! },
			new S3Client({ region: AWS_REGION }),
			UPLOADS_BUCKET,
		);
		console.log(`Purged ${applied.records} record(s); deleted ${applied.objectsDeleted} object(s); kept ${applied.objectsKept} object(s).`);
	} finally {
		await client.close();
	}
};

if (require.main === module) {
	main().catch((error) => {
		console.error('Deleted source file purge failed', error);
		process.exit(1);
	});
}
