import { ObjectId } from 'mongodb';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile } from '../models/sourceFiles';
import { getDb } from './db';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RESTORE_WINDOW_DAYS = 30;

/**
 * Returns the upload keys of a workspace's deleted source files, whose objects stay stored until they are permanently removed.
 * @param {ObjectId} workspaceId Workspace id
 * @return {Promise<Set<string>>} Upload keys
 */
export const getDeletedSourceFileKeys = async (workspaceId: ObjectId): Promise<Set<string>> => {
	const files = await (await getDb()).collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION)
		.find({ workspace_id: workspaceId, type: 'file' }, { projection: { key: 1 } })
		.toArray();
	return new Set(files.flatMap(({ key }) => (key ? [key] : [])));
};
