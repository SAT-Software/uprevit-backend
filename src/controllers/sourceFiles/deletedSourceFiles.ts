import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ClientSession, Collection, ObjectId } from 'mongodb';
import { DELETED_SOURCE_FILES_COLLECTION, type DeletedSourceFile, type SourceFile } from '../../models/sourceFiles';
import { recordAuditEvent, type RecordAuditEventInput } from '../../utils/auditLogV2';
import { getDb, withTransaction } from '../../utils/db';
import { DAY_MS, RESTORE_WINDOW_DAYS } from '../../utils/deletedSourceFiles';
import { parseListQuery } from '../../utils/listQuery';
import { logError } from '../../utils/logger';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { withTelemetry } from '../../utils/telemetry';
import { requireTenantContext, tenantObjectIdFilter } from '../../utils/tenantContext';
import { validateAllObjectIds } from '../../utils/validationUtils';

const restorable = () => ({
	deletedAt: { $gt: new Date(Date.now() - RESTORE_WINDOW_DAYS * DAY_MS) },
	purgeClaim: { $exists: false },
});

const findFreeName = async (
	collection: Collection<SourceFile>,
	item: SourceFile,
	session: ClientSession,
): Promise<string> => {
	let name = item.name;
	for (let copy = 2; await collection.findOne({ workspace_id: item.workspace_id, parentId: item.parentId, name }, { session }); copy += 1) {
		name = item.name.replace(item.type === 'file' ? /(\.[^./]+)?$/ : /$/, (extension) => ` (${copy})${extension}`);
	}
	return name;
};

const listDeleted = async (event: APIGatewayProxyEvent, workspaceId: ObjectId): Promise<APIGatewayProxyResult> => {
	const listQuery = parseListQuery({
		query: event.queryStringParameters,
		allowedSortFields: ['deletedAt'],
		defaultSort: 'deletedAt',
		defaultOrder: 'desc',
	});
	if (listQuery.error) return listQuery.error;
	const { page, limit, skip, order } = listQuery.value!;

	const collection = (await getDb()).collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
	const match = { workspace_id: workspaceId, ...restorable(), $expr: { $eq: ['$_id', '$deletionId'] } };
	const [items, totalCount] = await Promise.all([
		collection.aggregate([
			{ $match: match },
			{ $sort: { deletedAt: order === 'asc' ? 1 : -1, _id: 1 } },
			{ $skip: skip },
			{ $limit: limit },
			{ $lookup: { from: 'sourceFiles', localField: 'parentId', foreignField: '_id', pipeline: [{ $match: { workspace_id: workspaceId } }], as: 'parent' } },
			{ $lookup: { from: DELETED_SOURCE_FILES_COLLECTION, localField: 'parentId', foreignField: '_id', pipeline: [{ $match: { workspace_id: workspaceId } }], as: 'deletedParent' } },
			{ $lookup: { from: 'users', localField: 'deletedBy', foreignField: '_id', pipeline: [{ $match: { workspaceId } }], as: 'user' } },
			{
				$project: {
					name: 1,
					type: 1,
					deletedAt: 1,
					expiresAt: { $add: ['$deletedAt', RESTORE_WINDOW_DAYS * DAY_MS] },
					deletedBy: { $ifNull: [{ $first: '$user.name' }, 'Former member'] },
					folderName: { $ifNull: [{ $first: '$parent.name' }, { $first: '$deletedParent.name' }] },
					folderDeleted: { $gt: [{ $size: '$deletedParent' }, 0] },
				},
			},
		]).toArray(),
		collection.countDocuments(match),
	]);
	const totalPages = Math.ceil(totalCount / limit);

	return ResponseWrapper.success({
		message: 'Deleted source files fetched successfully.',
		result: {
			items,
			pagination: { currentPage: page, totalPages, totalCount, limit, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
		},
	});
};

const restoreDeleted = async (
	event: APIGatewayProxyEvent,
	workspaceId: ObjectId,
	auth: RecordAuditEventInput['auth'],
): Promise<APIGatewayProxyResult> => {
	const id = event.pathParameters?.id;
	if (!id) return ResponseWrapper.badRequest('Missing required path parameter: id');
	const validationError = validateAllObjectIds({ id });
	if (validationError) return validationError;
	const deletionId = new ObjectId(id);

	return withTransaction(async (db, session) => {
		const sourceFiles = db.collection<SourceFile>('sourceFiles');
		const deletedFiles = db.collection<DeletedSourceFile>(DELETED_SOURCE_FILES_COLLECTION);
		const items = await deletedFiles.find(
			{ workspace_id: workspaceId, deletionId, ...restorable() },
			{ session, projection: { deletionId: 0, deletedAt: 0, deletedBy: 0 } },
		).toArray() as SourceFile[];
		const root = items.find(({ _id }) => _id.equals(deletionId));
		if (!root) return ResponseWrapper.notFound('This item can no longer be restored.');

		if (root.parentId) {
			// Writing to the parent makes a concurrent delete of that folder conflict instead of hiding the restored item.
			const parent = await sourceFiles.findOneAndUpdate(
				{ ...tenantObjectIdFilter(root.parentId, workspaceId), type: 'folder' },
				{ $set: { childRestoredAt: new Date() } },
				{ session },
			);
			if (!parent) {
				const deletedParent = await deletedFiles.findOne(tenantObjectIdFilter(root.parentId, workspaceId), { session });
				const deletedFolder = deletedParent
					&& await deletedFiles.findOne(tenantObjectIdFilter(deletedParent.deletionId, workspaceId), { session });
				return ResponseWrapper.conflict(deletedFolder
					? `Restore the folder "${deletedFolder.name}" first.`
					: 'The original folder no longer exists.');
			}
		}

		const name = await findFreeName(sourceFiles, root, session);
		await sourceFiles.insertMany(items.map((item) => (item === root ? { ...item, name } : item)), { session });
		await deletedFiles.deleteMany({ workspace_id: workspaceId, deletionId }, { session });

		const isFolder = root.type === 'folder';
		await recordAuditEvent({
			workspaceId: workspaceId.toString(),
			scope: { type: 'source-files', id: workspaceId.toString() },
			entity: { type: isFolder ? 'source_folder' : 'source_file', id },
			action: 'restore',
			eventKey: isFolder ? 'source_files.folder.restored' : 'source_files.file.restored',
			visibility: 'all',
			where: { module: 'source-files', parentId: root.parentId?.toString() },
			auth,
			changes: name === root.name ? [] : [{ path: 'name', from: root.name, to: name }],
			meta: { name },
			session,
		});

		return ResponseWrapper.success({ message: 'Restored successfully.', result: { _id: id, name, type: root.type, parentId: root.parentId } });
	});
};

/**
 * Lists recently deleted source files (GET) or restores one deleted file or folder (POST).
 * @param {APIGatewayProxyEvent} event
 * @return {Promise<APIGatewayProxyResult>}
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const isRestore = event.httpMethod === 'POST';
		const tenantResult = await requireTenantContext(event, { requireEditor: isRestore });
		if (!tenantResult.ok) return tenantResult.response;
		const { context, auth } = tenantResult;

		return isRestore
			? await restoreDeleted(event, context.workspaceId, auth.payload)
			: await listDeleted(event, context.workspaceId);
	} catch (error) {
		logError('Deleted source files handler failed', error);
		return ResponseWrapper.internalServerError('Failed to process deleted source files');
	}
});
