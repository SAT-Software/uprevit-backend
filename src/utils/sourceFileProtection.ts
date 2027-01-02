import type { ClientSession, Db, ObjectId } from 'mongodb';
import type { Product } from '../models/product';
import { DELETED_SOURCE_FILES_COLLECTION, type SourceFile } from '../models/sourceFiles';

export const protectedSourceProducts = async (
	db: Db,
	workspaceId: ObjectId,
	folders: SourceFile[],
	session?: ClientSession,
) => {
	const ids = folders.flatMap((folder) => folder.product_id ? [folder.product_id] : []);
	if (!ids.length) return [];
	return db.collection<Product>('products').find({
		workspace_id: workspaceId,
		_id: { $in: ids },
		status: { $in: ['in_review', 'released', 'obsolete'] },
	}, { session, projection: { product_name: 1 } }).toArray();
};

export const protectedSourceFolderIds = async (db: Db, workspaceId: ObjectId, session?: ClientSession) => {
	const folders: SourceFile[] = [];
	for (const name of ['sourceFiles', DELETED_SOURCE_FILES_COLLECTION]) {
		const cursor = db.collection<SourceFile>(name).find(
			{ workspace_id: workspaceId, type: 'folder' },
			{ projection: { parentId: 1, product_id: 1 }, ...(session && { session }) },
		);
		for await (const folder of cursor) folders.push(folder);
	}

	const products = await protectedSourceProducts(db, workspaceId, folders, session);
	const protectedIds = new Set(products.map(({ _id }) => _id.toString()));
	const children = new Map<string, ObjectId[]>();
	const result = new Map<string, ObjectId>();
	for (const folder of folders) {
		if (folder.product_id && protectedIds.has(folder.product_id.toString())) {
			result.set(folder._id.toString(), folder._id);
		}
		if (folder.parentId) {
			const parent = folder.parentId.toString();
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent)!.push(folder._id);
		}
	}
	for (const id of result.keys()) {
		for (const child of children.get(id) ?? []) result.set(child.toString(), child);
	}
	return [...result.values()];
};
