import { Db, ObjectId } from 'mongodb';
import { UNDECIDED_DECISIONS, type Workflow } from '../models/workflow';
import { notArchivedFilter } from './productLifecycle';

export const startOfUtcMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

const objectIdSince = (since: Date) => ObjectId.createFromTime(Math.floor(since.getTime() / 1000));

export const createdSinceFilter = (since: Date) => ({ _id: { $gte: objectIdSince(since) } });

export type ReviewProductTarget = {
	workflowId: ObjectId;
	lineageId: ObjectId;
};

export type ReviewScope = {
	reviewWorkflowIds: ObjectId[];
	reviewProductTargets: ReviewProductTarget[];
};

export const extractReviewScope = (
	workflows: Array<Pick<Workflow, 'assignments'> & { _id: ObjectId }>,
	userId: ObjectId,
): ReviewScope => {
	const reviewWorkflowIds: ObjectId[] = [];
	const reviewProductTargets: ReviewProductTarget[] = [];
	const seenTargets = new Set<string>();

	for (const workflow of workflows) {
		const pending = workflow.assignments.filter(
			(assignment) => assignment.userId.equals(userId)
				&& UNDECIDED_DECISIONS.includes(assignment.decision)
				&& !assignment.needsReplacement,
		);
		if (!pending.length) continue;

		if (pending.some((assignment) => assignment.functionType === 'function' || !assignment.lineageId)) {
			reviewWorkflowIds.push(workflow._id);
			continue;
		}

		for (const assignment of pending) {
			if (!assignment.lineageId) continue;
			const key = `${workflow._id.toString()}:${assignment.lineageId.toString()}`;
			if (seenTargets.has(key)) continue;
			seenTargets.add(key);
			reviewProductTargets.push({ workflowId: workflow._id, lineageId: assignment.lineageId });
		}
	}

	return { reviewWorkflowIds, reviewProductTargets };
};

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
	{
		archivedProjectIds,
		reviewWorkflowIds,
		reviewProductTargets = [],
		since,
	}: {
		archivedProjectIds: ObjectId[];
		reviewWorkflowIds: ObjectId[];
		reviewProductTargets?: ReviewProductTarget[];
		since: Date;
	},
): Promise<DashboardProductCounts> => {
	const monthBound = objectIdSince(since);
	const lineageExpr = { $ifNull: ['$product_lineage_id', '$_id'] };
	const isNotArchived = { $ne: ['$is_archived', true] };
	const isActive = archivedProjectIds.length
		? { $and: [isNotArchived, { $not: [{ $in: ['$project_id', archivedProjectIds] }] }] }
		: isNotArchived;
	const isInReview = { $and: [isActive, { $eq: ['$status', 'in_review'] }] };
	const sumIf = (cond: Record<string, unknown>) => ({ $sum: { $cond: [cond, 1, 0] } });

	const needsYouBranches: Record<string, unknown>[] = [];
	if (reviewWorkflowIds.length) {
		needsYouBranches.push({ $in: ['$active_workflow_id', reviewWorkflowIds] });
	}
	for (const { workflowId, lineageId } of reviewProductTargets) {
		needsYouBranches.push({
			$and: [
				{ $eq: ['$active_workflow_id', workflowId] },
				{ $eq: [lineageExpr, lineageId] },
			],
		});
	}
	const needsYouMatch = needsYouBranches.length === 1
		? needsYouBranches[0]
		: { $or: needsYouBranches };

	const [row] = await db.collection('products').aggregate<DashboardProductCounts>([
		{ $match: { workspace_id: workspaceId, is_latest: true } },
		{
			$group: {
				_id: null,
				archived: sumIf({ $eq: ['$is_archived', true] }),
				total: sumIf(isActive),
				newThisMonth: sumIf({ $and: [isActive, { $gte: [lineageExpr, monthBound] }] }),
				inReview: sumIf(isInReview),
				inReviewNeedsYou: needsYouBranches.length
					? sumIf({ $and: [isInReview, needsYouMatch] })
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
