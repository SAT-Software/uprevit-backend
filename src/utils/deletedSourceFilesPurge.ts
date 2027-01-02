import type { ClientSession, Db, ObjectId } from 'mongodb';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile } from '../models/sourceFiles';
import type { Workspace } from '../models/workspace';

/**
 * Reasons a deleted-source-file purge must stop for a workspace.
 * Shared by the daily purge job and the operator early-purge script.
 * @param {Workspace} workspace Workspace document
 * @return {string[]} Active blockers
 */
export const purgeGuardBlockers = (workspace: Workspace): string[] => {
	const blockers: string[] = [];
	if (workspace.offboarding?.hold) blockers.push('Legal hold is active');
	if (workspace.deletionJobId) blockers.push('Workspace deletion is in progress');
	if (workspace.endedAt && workspace.endedAt.getTime() <= Date.now()) {
		blockers.push('Contract has ended; use the offboarding deletion flow');
	}
	if (workspace.offboarding?.exportStatus === 'requested') blockers.push('Outstanding offboarding export is requested');
	return blockers;
};

/**
 * Finds upload keys still used by another deleted-source-file record, such as another deletion group.
 * @param {Db} db MongoDB database
 * @param {ObjectId} workspaceId Workspace id
 * @param {string[]} keys Candidate keys
 * @param {ObjectId[]} excludedRecordIds Records being removed by this operation
 * @return {Promise<Set<string>>} Keys that must not be deleted from S3
 */
export const keysUsedByOtherDeletedRecords = async (
	db: Db,
	workspaceId: ObjectId,
	keys: string[],
	excludedRecordIds: ObjectId[],
	session?: ClientSession,
): Promise<Set<string>> => {
	if (!keys.length) return new Set();
	const rows = await db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION).find({
		workspace_id: workspaceId,
		key: { $in: keys },
		_id: { $nin: excludedRecordIds },
	}, { projection: { key: 1 }, ...(session && { session }) }).toArray();
	return new Set(rows.flatMap(({ key }) => (key ? [key] : [])));
};
