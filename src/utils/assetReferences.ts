import { ClientSession, Db, ObjectId } from 'mongodb';
import { WORKFLOW_DISCUSSION_COLLECTION } from '../models/workflowDiscussion';
import { toPersistedUploadKey } from './s3-storage';

export const assetReferences = async (db: Db, workspaceId: ObjectId, excludedMember?: ObjectId, session?: ClientSession) => {
	const keys = new Set<string>();
	const sources = [
		db.collection('workspaces').find({ _id: workspaceId }, { projection: { logo: 1 }, ...(session && { session }) }),
		db.collection('users').find({ workspaceId, ...(excludedMember && { _id: { $ne: excludedMember } }) }, { projection: { profileAvatar: 1 }, ...(session && { session }) }),
		...['projects', 'departments', 'sourceFiles'].map((name) =>
			db.collection(name).find({ workspace_id: workspaceId }, { projection: { image: 1, key: 1, url: 1 }, ...(session && { session }) })),
		db.collection('products').find({ workspace_id: workspaceId }, {
			projection: { label_components: 1, symbols_graphics: 1, label_tags: 1 }, ...(session && { session }),
		}),
		db.collection(WORKFLOW_DISCUSSION_COLLECTION).find({ workspaceId }, {
			projection: { 'attachments.key': 1, 'replies.attachments.key': 1 }, ...(session && { session }),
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
