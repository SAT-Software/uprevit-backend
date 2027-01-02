import crypto from 'node:crypto';
import { ScheduledEvent } from 'aws-lambda';
import { Filter } from 'mongodb';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile } from '../../models/sourceFiles';
import type { Workspace } from '../../models/workspace';
import { getDb } from '../../utils/db';
import { DAY_MS, RESTORE_WINDOW_DAYS } from '../../utils/deletedSourceFiles';
import { keysUsedByOtherDeletedRecords, purgeGuardBlockers } from '../../utils/deletedSourceFilesPurge';
import { logError, logWarn } from '../../utils/logger';
import { assetReferences } from '../../utils/assetReferences';
import { deleteUploadObjects, sourceFileKeyPrefix } from '../../utils/s3-storage';
import { protectedSourceFolderIds } from '../../utils/sourceFileProtection';
import { withTelemetry } from '../../utils/telemetry';

const PURGE_AFTER_DAYS = RESTORE_WINDOW_DAYS + 1;
const WORKSPACE_BATCH_SIZE = 1000;
const STALE_CLAIM_MS = 60 * 60 * 1000;

/**
 * Permanently removes source files deleted more than 31 days ago. Restores stop at 30 days, so the two never overlap.
 * Claims the exact due set transactionally (recomputing guards, protection and the due predicate) before storage deletion,
 * reads live/deleted references sequentially in one snapshot, preserves stale S3-started state, and conditions
 * record deletion and release on the claim.
 * @param {Date} now Current time
 * @return {Promise<{removed: number; kept: number; skippedWorkspaces: number; failed: number}>} Run counts
 */
export const purgeDeletedSourceFiles = async (now = new Date()) => {
	const db = await getDb();
	const collection = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const expired = { deletedAt: { $lte: new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS) } };
	const staleClaimFilter = {
		'purgeClaim.reference': 'scheduled-purge',
		'purgeClaim.operator': 'scheduler',
		'purgeClaim.fingerprint': 'scheduled',
		'purgeClaim.leaseUntil': { $lte: now },
	};
	const result = { removed: 0, kept: 0, skippedWorkspaces: 0, failed: 0 };

	for (const workspaceId of await collection.distinct('workspace_id', expired)) {
		let records: DeletedSourceFile[] | null = null;
		const claimSession = db.client.startSession();
		try {
			await claimSession.withTransaction(async () => {
				const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId }, { session: claimSession });
				if (!workspace || purgeGuardBlockers(workspace).length) {
					records = null;
					return;
				}
				const protectedIds = await protectedSourceFolderIds(db, workspaceId, claimSession);
				const due: Filter<DeletedSourceFile> = {
					...expired,
					workspace_id: workspaceId,
					_id: { $nin: protectedIds },
					parentId: { $nin: protectedIds },
					$and: [
						{ $or: [{ type: 'folder' }, { key: { $regex: `^${sourceFileKeyPrefix(workspaceId)}` } }] },
						{ $or: [{ purgeClaim: { $exists: false } }, staleClaimFilter] },
					],
				};
				const found = await collection.find(due, { session: claimSession }).sort({ deletedAt: 1 }).limit(WORKSPACE_BATCH_SIZE).toArray();
				if (!found.length) {
					records = [];
					return;
				}
				const recordIds = found.map(({ _id }) => _id);
				const attemptId = crypto.randomUUID();
				const claimedAt = new Date();
				const priorS3Started = found.some(({ purgeClaim }) => purgeClaim?.s3Started);
				const claim = {
					reference: 'scheduled-purge',
					operator: 'scheduler',
					claimedAt,
					fingerprint: 'scheduled',
					recordFingerprint: 'scheduled',
					attemptId,
					leaseUntil: new Date(claimedAt.getTime() + STALE_CLAIM_MS),
					s3Started: Boolean(priorS3Started),
					keys: [],
					pendingKeys: [],
					deletedObjects: 0,
					keptCount: 0,
				};
				const claimed = await collection.updateMany({
					_id: { $in: recordIds },
					workspace_id: workspaceId,
					$or: [{ purgeClaim: { $exists: false } }, staleClaimFilter],
				}, { $set: { purgeClaim: claim } }, { session: claimSession });
				if (claimed.matchedCount !== recordIds.length) throw new Error('Due rows changed before claim');
				records = found.map((row) => ({ ...row, purgeClaim: claim }));
			});
		} catch (error) {
			result.failed += 1;
			logError('Failed to claim expired deleted source files', error, { workspaceId: workspaceId.toString() });
			continue;
		} finally {
			await claimSession.endSession();
		}

		const claimedRows = records as DeletedSourceFile[] | null;
		if (!claimedRows) {
			result.skippedWorkspaces += 1;
			continue;
		}
		if (!claimedRows.length) continue;
		const claimedRecords: DeletedSourceFile[] = claimedRows;
		const recordIds = claimedRecords.map(({ _id }) => _id);
		const attemptId = claimedRecords[0].purgeClaim!.attemptId;
		const owned = { _id: { $in: recordIds }, workspace_id: workspaceId, 'purgeClaim.attemptId': attemptId };
		const keys = claimedRecords.flatMap(({ type, key }) => (type === 'file' && key ? [key] : []));

		let allowed = false;
		let unusedKeys: string[] = [];
		let s3Started = false;
		try {
			const snapshotSession = db.client.startSession();
			try {
				await snapshotSession.withTransaction(async () => {
					const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId }, { session: snapshotSession });
					const references = keys.length ? await assetReferences(db, workspaceId, undefined, snapshotSession) : new Set<string>();
					const otherDeleted = await keysUsedByOtherDeletedRecords(db, workspaceId, keys, recordIds, snapshotSession);
					allowed = Boolean(workspace && !purgeGuardBlockers(workspace).length);
					unusedKeys = keys.filter((key) => !references.has(key) && !otherDeleted.has(key));
				}, { readConcern: { level: 'snapshot' } });
			} finally {
				await snapshotSession.endSession();
			}
			if (!allowed) {
				await collection.updateMany(
					{ ...owned, 'purgeClaim.s3Started': false },
					{ $unset: { purgeClaim: '' } },
				);
				continue;
			}
			const kept = keys.length - unusedKeys.length;
			if (!unusedKeys.length) {
				const deleted = await collection.deleteMany(owned);
				if (deleted.deletedCount !== recordIds.length) throw new Error('Purge claim lost before record deletion');
				if (kept) logWarn('Kept expired source file objects that are still in use', { workspaceId: workspaceId.toString(), kept });
				result.kept += kept;
				continue;
			}
			const started = await collection.updateMany(owned, {
				$set: { 'purgeClaim.s3Started': true, 'purgeClaim.pendingKeys': unusedKeys },
			});
			if (started.matchedCount !== recordIds.length) throw new Error('Purge claim lost before storage deletion');
			s3Started = true;
			await deleteUploadObjects(unusedKeys);
			const deleted = await collection.deleteMany(owned);
			if (deleted.deletedCount !== recordIds.length) throw new Error('Purge claim lost before record deletion');
			if (kept) logWarn('Kept expired source file objects that are still in use', { workspaceId: workspaceId.toString(), kept });
			result.removed += unusedKeys.length;
			result.kept += kept;
		} catch (error) {
			result.failed += 1;
			logError('Failed to purge deleted source files', error, { workspaceId: workspaceId.toString() });
			if (!s3Started) {
				try {
					await collection.updateMany({ ...owned, 'purgeClaim.s3Started': false }, { $unset: { purgeClaim: '' } });
				} catch (releaseError) {
					logError('Failed to release deleted source file purge claim', releaseError, { workspaceId: workspaceId.toString() });
				}
			}
		}
	}

	return result;
};

/**
 * Daily job that permanently removes source files past their restore window.
 * @param {ScheduledEvent} _event EventBridge scheduled event
 * @return {Promise<void>}
 */
export const lambdaHandler = withTelemetry(async (_event: ScheduledEvent): Promise<void> => {
	const result = await purgeDeletedSourceFiles();
	console.log(JSON.stringify({ message: 'Deleted source files purge completed', ...result }));
	if (result.failed > 0) throw new Error(`Deleted source files purge failed for ${result.failed} workspaces`);
});
