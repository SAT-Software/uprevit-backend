import { Db, ObjectId } from 'mongodb';
import { notArchivedFilter } from './productLifecycle';

export const startOfUtcMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

const objectIdSince = (since: Date) => ObjectId.createFromTime(Math.floor(since.getTime() / 1000));

export const createdSinceFilter = (since: Date) => ({ _id: { $gte: objectIdSince(since) } });

export type DashboardProductCounts = {
	archived: number;
	total: number;
	newThisMonth: number;
	inReview: number;
	inReviewNeedsYou: number;
};

export const countDashboardProducts = async (
	db: Db,
	workspaceId: ObjectId,
	{ archivedProjectIds, reviewWorkflowIds, since }: { archivedProjectIds: ObjectId[]; reviewWorkflowIds: ObjectId[]; since: Date },
): Promise<DashboardProductCounts> => {
	const monthBound = objectIdSince(since);
	const isNotArchived = { $ne: ['$is_archived', true] };
	const isActive = archivedProjectIds.length
		? { $and: [isNotArchived, { $not: [{ $in: ['$project_id', archivedProjectIds] }] }] }
		: isNotArchived;
	const isInReview = { $and: [isActive, { $eq: ['$status', 'in_review'] }] };
	const sumIf = (cond: Record<string, unknown>) => ({ $sum: { $cond: [cond, 1, 0] } });

	const [row] = await db.collection('products').aggregate<DashboardProductCounts>([
		{ $match: { workspace_id: workspaceId, is_latest: true } },
		{
			$group: {
				_id: null,
				archived: sumIf({ $eq: ['$is_archived', true] }),
				total: sumIf(isActive),
				newThisMonth: sumIf({ $and: [isActive, { $gte: [{ $ifNull: ['$product_lineage_id', '$_id'] }, monthBound] }] }),
				inReview: sumIf(isInReview),
				inReviewNeedsYou: reviewWorkflowIds.length
					? sumIf({ $and: [isInReview, { $in: ['$active_workflow_id', reviewWorkflowIds] }] })
					: { $sum: 0 },
			},
		},
	]).toArray();

	return row ?? { archived: 0, total: 0, newThisMonth: 0, inReview: 0, inReviewNeedsYou: 0 };
};

export const countProductsByProject = async (db: Db, workspaceId: ObjectId, projectIds: ObjectId[]) => {
	if (!projectIds.length) return new Map<string, number>();
	const rows = await db.collection('products').aggregate<{ _id: ObjectId; count: number }>([
		{ $match: { workspace_id: workspaceId, project_id: { $in: projectIds }, is_latest: true, ...notArchivedFilter } },
		{ $group: { _id: '$project_id', count: { $sum: 1 } } },
	]).toArray();
	return new Map(rows.map((row) => [row._id.toString(), row.count]));
};
