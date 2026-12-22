import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { ResponseWrapper } from "../../utils/responseWrapper";
import { logError } from '../../utils/logger';
import { requireTenantContext, tenantObjectIdFilter } from '../../utils/tenantContext';
import { withTransaction } from "../../utils/db";
import { validateAllObjectIds } from "../../utils/validationUtils";
import { ClientSession, Collection, ObjectId } from "mongodb";
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile, type SourceFile } from "../../models/sourceFiles";
import { recordAuditEvent } from "../../utils/auditLogV2";
import type { AuditLogV2Change } from "../../models/auditLogV2";
import { resolveWorkspaceProductName } from "../../utils/sourceFilesAudit";
import { protectedSourceProducts } from '../../utils/sourceFileProtection';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Recursively finds all descendant node IDs for a given parent folder.
 * @param {Collection<SourceFile>} collection The MongoDB collection to search.
 * @param {ObjectId} parentId The ID of the parent folder.
 * @param {ObjectId} workspaceId The workspace scope for descendant lookup.
 * @param {ClientSession} session The transaction session.
 * @return {Promise<ObjectId[]>} A promise that resolves to an array of descendant IDs.
 */
async function findDescendantIds(
	collection: Collection<SourceFile>,
	parentId: ObjectId,
	workspaceId: ObjectId,
	session: ClientSession,
): Promise<ObjectId[]> {
	let idsToDelete = [parentId];
	const children = await collection.find({ parentId, workspace_id: workspaceId }, { session }).toArray();
	for (const child of children) {
		if (child.type === 'folder') {
			const descendantIds = await findDescendantIds(collection, child._id, workspaceId, session);
			idsToDelete = idsToDelete.concat(descendantIds);
		} else {
			idsToDelete.push(child._id);
		}
	}
	return idsToDelete;
}

/**
 * Moves a file, or a folder with everything in it, to the recently deleted source files. Stored objects are kept until they expire.
 * @param {APIGatewayProxyEvent} event 
 * @return {Promise<APIGatewayProxyResult>}
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event, { requireEditor: true });
		if (!tenantResult.ok) return tenantResult.response;

		const { context, auth } = tenantResult;

		const id = event.pathParameters?.id;
		if (!id) return ResponseWrapper.badRequest('Missing required path parameter: id');

		const validateId = validateAllObjectIds({ id });
		if (validateId) return validateId;

		const deletionId = new ObjectId(id);
		const deletedAt = new Date();

		const deleted = await withTransaction(async (db, session) => {
			const sourceFilesCollection = db.collection<SourceFile>('sourceFiles');
			const fileOrFolder = await sourceFilesCollection.findOne(
				tenantObjectIdFilter(id, context.workspaceId),
				{ session },
			);
			if (!fileOrFolder) return false;

			const idsToDelete = fileOrFolder.type === 'folder'
				? await findDescendantIds(sourceFilesCollection, deletionId, context.workspaceId, session)
				: [deletionId];
			const itemsFilter = { _id: { $in: idsToDelete }, workspace_id: context.workspaceId };
			const items = await sourceFilesCollection.find(itemsFilter, { session }).toArray();
			const folders = items.filter((item) => item.type === 'folder');
			const visited = new Set<string>();
			let parentId = fileOrFolder.parentId;
			while (parentId && !visited.has(parentId.toString())) {
				visited.add(parentId.toString());
				const parent = await sourceFilesCollection.findOne(
					{ _id: parentId, workspace_id: context.workspaceId, type: 'folder' },
					{ session, projection: { parentId: 1, product_id: 1 } },
				);
				if (!parent) break;
				folders.push(parent);
				parentId = parent.parentId;
			}
			const products = await protectedSourceProducts(db, context.workspaceId, folders, session);
			if (products.length) {
				const names = products.map((product) => `"${product.product_name}"`).join(', ');
				return ResponseWrapper.conflict(`Cannot delete this item. Its folder is linked to a protected product version: ${names}. Unlink the folder first.`);
			}

			await db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION).insertMany(
				items.map((item) => ({ ...item, deletionId, deletedAt, deletedBy: context.userId })),
				{ session },
			);
			await sourceFilesCollection.deleteMany(itemsFilter, { session });

			const isFolder = fileOrFolder.type === 'folder';
			let linkedProductName: string | null = null;

			if (isFolder && fileOrFolder.product_id) {
				linkedProductName = await resolveWorkspaceProductName(
					db,
					fileOrFolder.product_id,
					context.workspaceId,
				);
			}

			if (isFolder) {
				const changes: AuditLogV2Change[] = [{
					path: 'name',
					from: fileOrFolder.name,
					to: null,
				}];

				if (linkedProductName) {
					changes.push({
						path: 'product',
						from: linkedProductName,
						to: null,
					});
				}

				await recordAuditEvent({
					workspaceId: fileOrFolder.workspace_id.toString(),
					scope: { type: 'source-files', id: fileOrFolder.workspace_id.toString() },
					entity: { type: 'source_folder', id },
					action: 'delete',
					eventKey: 'source_files.folder.deleted',
					visibility: 'all',
					where: {
						module: 'source-files',
						parentId: fileOrFolder.parentId?.toString() ?? undefined,
					},
					auth: auth.payload,
					changes,
					meta: { folderName: fileOrFolder.name },
					session,
				});
			} else {
				await recordAuditEvent({
					workspaceId: fileOrFolder.workspace_id.toString(),
					scope: { type: 'source-files', id: fileOrFolder.workspace_id.toString() },
					entity: { type: 'source_file', id },
					action: 'delete',
					eventKey: 'source_files.file.deleted',
					visibility: 'all',
					where: {
						module: 'source-files',
						parentId: fileOrFolder.parentId?.toString() ?? undefined,
					},
					auth: auth.payload,
					changes: [],
					meta: { fileName: fileOrFolder.name },
					session,
				});
			}
			return true;
		});
		if (!deleted) return ResponseWrapper.notFound('File or folder not found.');
		if (deleted !== true) return deleted;

		return ResponseWrapper.success({
			message: 'Source file or folder and its contents deleted successfully.',
		})
        
	} catch (error) {
		logError('Delete source file/folder handler failed', error);
		return ResponseWrapper.internalServerError('Failed to delete source file or folder');
	}
})
