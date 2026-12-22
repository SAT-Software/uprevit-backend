import { ScheduledEvent } from 'aws-lambda';
import { Filter, ObjectId } from 'mongodb';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile } from '../../models/sourceFiles';
import { getWorkspaceById, isContractEnded } from '../../utils/billing/enforcement';
import { getDb } from '../../utils/db';
import { DAY_MS, RESTORE_WINDOW_DAYS } from '../../utils/deletedSourceFiles';
import { logError, logWarn } from '../../utils/logger';
import { assetReferences } from '../../utils/assetReferences';
import { deleteUploadObjects, sourceFileKeyPrefix } from '../../utils/s3-storage';
import { protectedSourceFolderIds } from '../../utils/sourceFileProtection';
import { withTelemetry } from '../../utils/telemetry';

const PURGE_AFTER_DAYS = RESTORE_WINDOW_DAYS + 1;
const WORKSPACE_BATCH_SIZE = 1000;

const isPurgeAllowed = async (workspaceId: ObjectId): Promise<boolean> => {
	const workspace = await getWorkspaceById(workspaceId);
	return Boolean(workspace && !isContractEnded(workspace) && !workspace.offboarding?.hold && !workspace.deletionJobId);
};

/**
 * Permanently removes source files deleted more than 31 days ago. Restores stop at 30 days, so the two never overlap.
 * References, records and workspace state are read again right before the single storage delete of each workspace.
 * @param {Date} now Current time
 * @return {Promise<{removed: number, kept: number, skippedWorkspaces: number, failed: number}>} Run counts
 */
export const purgeDeletedSourceFiles = async (now = new Date()) => {
	const db = await getDb();
	const collection = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const expired = { deletedAt: { $lte: new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS) } };
	const result = { removed: 0, kept: 0, skippedWorkspaces: 0, failed: 0 };

	for (const workspaceId of await collection.distinct('workspace_id', expired)) {
		try {
			if (!(await isPurgeAllowed(workspaceId))) {
				result.skippedWorkspaces += 1;
				continue;
			}
			const protectedIds = await protectedSourceFolderIds(db, workspaceId);
			const due: Filter<DeletedSourceFile> = {
				...expired,
				workspace_id: workspaceId,
				_id: { $nin: protectedIds },
				parentId: { $nin: protectedIds },
				$or: [{ type: 'folder' }, { key: { $regex: `^${sourceFileKeyPrefix(workspaceId)}` } }],
			};
			const records = await collection.find(due).sort({ deletedAt: 1 }).limit(WORKSPACE_BATCH_SIZE).toArray();
			if (!records.length) continue;
			const keys = records.flatMap(({ type, key }) => (type === 'file' && key ? [key] : []));
			const references = keys.length ? await assetReferences(db, workspaceId) : new Set<string>();
			const unusedKeys = keys.filter((key) => !references.has(key));
			if (!(await isPurgeAllowed(workspaceId))) continue;

			await deleteUploadObjects(unusedKeys);
			await collection.deleteMany({ ...expired, workspace_id: workspaceId, _id: { $in: records.map(({ _id }) => _id) } });

			const kept = keys.length - unusedKeys.length;
			if (kept) logWarn('Kept expired source file objects that are still in use', { workspaceId: workspaceId.toString(), kept });
			result.removed += unusedKeys.length;
			result.kept += kept;
		} catch (error) {
			result.failed += 1;
			logError('Failed to purge deleted source files', error, { workspaceId: workspaceId.toString() });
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
