import { describe, expect, it } from '@jest/globals';
import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import type { WorkflowAssignment } from '../../models/workflow';
import {
	countDashboardProducts,
	countProductsByProject,
	createdSinceFilter,
	extractReviewScope,
	startOfUtcMonth,
} from '../../utils/dashboardStats';

type Doc = Record<string, unknown>;

const sameValue = (a: unknown, b: unknown): boolean => {
	if (a instanceof ObjectId && b instanceof ObjectId) return a.equals(b);
	return a === b;
};

const compareValues = (a: unknown, b: unknown): number => {
	const left = a instanceof ObjectId ? a.toHexString() : String(a ?? '');
	const right = b instanceof ObjectId ? b.toHexString() : String(b ?? '');
	return left < right ? -1 : left > right ? 1 : 0;
};

const evalExpr = (expr: unknown, doc: Doc): unknown => {
	if (typeof expr === 'string' && expr.startsWith('$')) return doc[expr.slice(1)];
	if (typeof expr !== 'object' || expr === null || expr instanceof ObjectId || Array.isArray(expr)) return expr;

	const record = expr as Record<string, unknown>;
	if ('$eq' in record) {
		const [a, b] = record.$eq as [unknown, unknown];
		return sameValue(evalExpr(a, doc), evalExpr(b, doc));
	}
	if ('$ne' in record) {
		const [a, b] = record.$ne as [unknown, unknown];
		return !sameValue(evalExpr(a, doc), evalExpr(b, doc));
	}
	if ('$gte' in record) {
		const [a, b] = record.$gte as [unknown, unknown];
		return compareValues(evalExpr(a, doc), evalExpr(b, doc)) >= 0;
	}
	if ('$in' in record) {
		const [needle, haystack] = record.$in as [unknown, unknown];
		const value = evalExpr(needle, doc);
		const list = evalExpr(haystack, doc) as unknown[];
		return Array.isArray(list) && list.some((item) => sameValue(value, item));
	}
	if ('$and' in record) return (record.$and as unknown[]).every((part) => Boolean(evalExpr(part, doc)));
	if ('$or' in record) return (record.$or as unknown[]).some((part) => Boolean(evalExpr(part, doc)));
	if ('$not' in record) return !(record.$not as unknown[]).every((part) => Boolean(evalExpr(part, doc)));
	if ('$ifNull' in record) {
		const [primary, fallback] = record.$ifNull as [unknown, unknown];
		const value = evalExpr(primary, doc);
		return value !== undefined && value !== null ? value : evalExpr(fallback, doc);
	}
	if ('$cond' in record) {
		const [cond, whenTrue, whenFalse] = record.$cond as [unknown, unknown, unknown];
		return evalExpr(cond, doc) ? evalExpr(whenTrue, doc) : evalExpr(whenFalse, doc);
	}
	throw new Error(`Unsupported aggregation expression in test: ${JSON.stringify(record)}`);
};

const matchesFilter = (doc: Doc, filter: Doc): boolean => Object.entries(filter).every(([key, cond]) => {
	const value = doc[key];
	if (typeof cond === 'object' && cond !== null && !(cond instanceof ObjectId) && !Array.isArray(cond)) {
		const ops = cond as Record<string, unknown>;
		if ('$ne' in ops && sameValue(value, ops.$ne)) return false;
		if ('$in' in ops && !(ops.$in as unknown[]).some((item) => sameValue(value, item))) return false;
		return true;
	}
	return sameValue(value, cond);
});

const runPipeline = (docs: Doc[], stages: Record<string, unknown>[]): Doc[] => {
	let current = docs;
	for (const stage of stages) {
		if ('$match' in stage) {
			const filter = stage.$match as Doc;
			current = current.filter((doc) => matchesFilter(doc, filter));
		} else if ('$group' in stage) {
			const spec = stage.$group as Record<string, unknown>;
			const buckets = new Map<string, { id: unknown; docs: Doc[] }>();
			for (const doc of current) {
				const id = evalExpr(spec._id, doc);
				const key = id instanceof ObjectId ? id.toHexString() : String(id);
				const bucket = buckets.get(key) ?? { id, docs: [] };
				bucket.docs.push(doc);
				buckets.set(key, bucket);
			}
			current = [...buckets.values()].map(({ id, docs: groupDocs }) => {
				const row: Doc = { _id: id };
				for (const [field, acc] of Object.entries(spec)) {
					if (field === '_id') continue;
					const sumExpr = (acc as { $sum: unknown }).$sum;
					row[field] = groupDocs.reduce((total, doc) => total + Number(evalExpr(sumExpr, doc)), 0);
				}
				return row;
			});
		} else {
			throw new Error(`Unsupported pipeline stage in test: ${JSON.stringify(stage)}`);
		}
	}
	return current;
};

const createMockDb = (docs: Doc[]): Db => ({
	collection: () => ({
		aggregate: (stages: Record<string, unknown>[]) => ({
			toArray: async () => runPipeline(docs, stages),
		}),
	}),
}) as unknown as Db;

const makeAssignment = (overrides: Partial<WorkflowAssignment> & { userId: ObjectId }): WorkflowAssignment => ({
	_id: new ObjectId(),
	functionType: 'function',
	functionLabel: 'Quality',
	userSnapshot: { name: 'Reviewer', email: 'reviewer@example.com' },
	decision: 'pending',
	...overrides,
});

describe('startOfUtcMonth', () => {
	it('returns the first instant of the current UTC month', () => {
		expect(startOfUtcMonth(new Date('2026-11-28T15:30:00.000Z')).toISOString()).toBe('2026-11-01T00:00:00.000Z');
	});

	it('uses UTC even when the local day has already rolled over', () => {
		expect(startOfUtcMonth(new Date('2026-11-30T23:59:59.999Z')).toISOString()).toBe('2026-11-01T00:00:00.000Z');
		expect(startOfUtcMonth(new Date('2027-01-01T00:00:00.000Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
	});
});

describe('createdSinceFilter', () => {
	const since = new Date('2026-11-01T00:00:00.000Z');
	const before = ObjectId.createFromTime(since.getTime() / 1000 - 1);
	const after = ObjectId.createFromTime(since.getTime() / 1000);

	it('compares ids against an ObjectId built from the date', () => {
		const bound = createdSinceFilter(since)._id.$gte;
		expect(bound.getTimestamp().toISOString()).toBe(since.toISOString());
		expect(after.toHexString() >= bound.toHexString()).toBe(true);
		expect(before.toHexString() >= bound.toHexString()).toBe(false);
	});
});

describe('extractReviewScope', () => {
	const userId = new ObjectId();
	const otherUserId = new ObjectId();

	it('covers the whole workflow for function assignments and scopes product_team assignments to their lineage', () => {
		const fnWorkflowId = new ObjectId();
		const productWorkflowId = new ObjectId();
		const decidedWorkflowId = new ObjectId();
		const lineageA = new ObjectId();
		const lineageB = new ObjectId();

		const scope = extractReviewScope(
			[
				{
					_id: fnWorkflowId,
					assignments: [
						makeAssignment({ userId, functionType: 'product_team', lineageId: lineageA }),
						makeAssignment({ userId, functionType: 'function' }),
					],
				},
				{
					_id: productWorkflowId,
					assignments: [
						makeAssignment({ userId, functionType: 'product_team', lineageId: lineageA }),
						makeAssignment({ userId, functionType: 'product_team', lineageId: lineageA }),
						makeAssignment({ userId, functionType: 'product_team', lineageId: lineageB, decision: 'approved' }),
						makeAssignment({ userId, functionType: 'product_team', lineageId: lineageB, needsReplacement: 'left_product_team' }),
						makeAssignment({ userId: otherUserId, functionType: 'product_team', lineageId: lineageB }),
					],
				},
				{
					_id: decidedWorkflowId,
					assignments: [makeAssignment({ userId, functionType: 'function', decision: 'approved' })],
				},
			],
			userId,
		);

		expect(scope.reviewWorkflowIds).toEqual([fnWorkflowId]);
		expect(scope.reviewProductTargets).toEqual([{ workflowId: productWorkflowId, lineageId: lineageA }]);
	});
});

describe('countDashboardProducts', () => {
	const workspaceId = new ObjectId();
	const otherWorkspaceId = new ObjectId();
	const since = new Date('2026-11-01T00:00:00.000Z');
	const oldId = (offset = 0) => ObjectId.createFromTime(Math.floor(since.getTime() / 1000) - 3600 - offset);
	const newId = (offset = 0) => ObjectId.createFromTime(Math.floor(since.getTime() / 1000) + 3600 + offset);

	it('returns zeroes when the workspace has no latest products', async () => {
		expect(await countDashboardProducts(createMockDb([]), workspaceId, { archivedProjectIds: [], reviewWorkflowIds: [], since })).toEqual({
			archived: 0,
			total: 0,
			newThisMonth: 0,
			inReview: 0,
			inReviewNeedsYou: 0,
		});
	});

	it('accurately counts archived projects, old lineages with new versions, and scoped review assignments', async () => {
		const activeProjectId = new ObjectId();
		const archivedProjectId = new ObjectId();
		const fnWorkflowId = new ObjectId();
		const productWorkflowId = new ObjectId();
		const otherWorkflowId = new ObjectId();

		const lineageAssigned = oldId(10);
		const lineageUnassigned = oldId(20);
		const oldLineageWithNewVersion = oldId(30);

		const products: Doc[] = [
			// Brand-new active product in function-reviewed workflow (counts in total, newThisMonth, inReview, inReviewNeedsYou)
			{ _id: newId(1), workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: fnWorkflowId },
			// Old product in product_team workflow for assigned lineage (counts in total, inReview, inReviewNeedsYou)
			{ _id: newId(2), product_lineage_id: lineageAssigned, workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: productWorkflowId },
			// Sibling product in the SAME product_team workflow for unassigned lineage (counts in total, inReview — NOT inReviewNeedsYou)
			{ _id: newId(3), product_lineage_id: lineageUnassigned, workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: productWorkflowId },
			// Old lineage with a new v2 created this month (counts in total, NOT newThisMonth)
			{ _id: newId(4), product_lineage_id: oldLineageWithNewVersion, workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'draft' },
			// In-review product in another workflow (counts in total, inReview, NOT inReviewNeedsYou)
			{ _id: oldId(40), workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: otherWorkflowId },
			// Active product inside an archived project (excluded from total, newThisMonth, inReview, inReviewNeedsYou, archived)
			{ _id: newId(5), workspace_id: workspaceId, project_id: archivedProjectId, is_latest: true, status: 'in_review', active_workflow_id: fnWorkflowId },
			// Directly archived product (counts in archived only)
			{ _id: newId(6), workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, is_archived: true, status: 'draft' },
			// Non-latest version (ignored)
			{ _id: newId(7), workspace_id: workspaceId, project_id: activeProjectId, is_latest: false, status: 'in_review', active_workflow_id: fnWorkflowId },
			// Different workspace (ignored)
			{ _id: newId(8), workspace_id: otherWorkspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: fnWorkflowId },
		];

		const counts = await countDashboardProducts(createMockDb(products), workspaceId, {
			archivedProjectIds: [archivedProjectId],
			reviewWorkflowIds: [fnWorkflowId],
			reviewProductTargets: [{ workflowId: productWorkflowId, lineageId: lineageAssigned }],
			since,
		});

		expect(counts).toMatchObject({
			archived: 1,
			total: 5,
			newThisMonth: 1,
			inReview: 4,
			inReviewNeedsYou: 2,
		});
	});

	it('short-circuits inReviewNeedsYou when no review workflows or targets match', async () => {
		const activeProjectId = new ObjectId();
		const workflowId = new ObjectId();
		const products: Doc[] = [
			{ _id: newId(1), workspace_id: workspaceId, project_id: activeProjectId, is_latest: true, status: 'in_review', active_workflow_id: workflowId },
		];

		expect(await countDashboardProducts(createMockDb(products), workspaceId, {
			archivedProjectIds: [],
			reviewWorkflowIds: [],
			since,
		})).toMatchObject({
			archived: 0,
			total: 1,
			newThisMonth: 1,
			inReview: 1,
			inReviewNeedsYou: 0,
		});

		expect(await countDashboardProducts(createMockDb(products), workspaceId, {
			archivedProjectIds: [],
			reviewWorkflowIds: [workflowId],
			since,
		})).toMatchObject({
			inReviewNeedsYou: 1,
		});
	});
});

describe('countProductsByProject', () => {
	const workspaceId = new ObjectId();
	const otherWorkspaceId = new ObjectId();

	it('skips the query when there are no projects', async () => {
		const collection = { aggregate: () => { throw new Error('unexpected query'); } };
		const db = { collection: () => collection } as unknown as Db;
		expect((await countProductsByProject(db, workspaceId, [])).size).toBe(0);
	});

	it('counts only latest non-archived workspace products per project', async () => {
		const projectA = new ObjectId();
		const projectB = new ObjectId();
		const products: Doc[] = [
			{ _id: new ObjectId(), workspace_id: workspaceId, project_id: projectA, is_latest: true },
			{ _id: new ObjectId(), workspace_id: workspaceId, project_id: projectA, is_latest: true, is_archived: false },
			{ _id: new ObjectId(), workspace_id: workspaceId, project_id: projectA, is_latest: true, is_archived: true },
			{ _id: new ObjectId(), workspace_id: workspaceId, project_id: projectA, is_latest: false },
			{ _id: new ObjectId(), workspace_id: otherWorkspaceId, project_id: projectA, is_latest: true },
			{ _id: new ObjectId(), workspace_id: workspaceId, project_id: projectB, is_latest: true },
		];

		const counts = await countProductsByProject(createMockDb(products), workspaceId, [projectA, projectB]);
		expect(counts.get(projectA.toString())).toBe(2);
		expect(counts.get(projectB.toString())).toBe(1);
	});
});
