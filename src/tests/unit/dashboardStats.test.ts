import { describe, expect, it } from '@jest/globals';
import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { countDashboardProducts, countProductsByProject, createdSinceFilter, startOfUtcMonth } from '../../utils/dashboardStats';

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

describe('countDashboardProducts', () => {
	const workspaceId = new ObjectId();
	const since = new Date('2026-11-01T00:00:00.000Z');

	it('returns zeroes when the workspace has no latest products', async () => {
		const collection = { aggregate: () => ({ toArray: async () => [] }) };
		const db = { collection: () => collection } as unknown as Db;
		expect(await countDashboardProducts(db, workspaceId, { archivedProjectIds: [], reviewWorkflowIds: [], since })).toEqual({
			archived: 0,
			total: 0,
			newThisMonth: 0,
			inReview: 0,
			inReviewNeedsYou: 0,
		});
	});

	it('aggregates all product metrics in a single workspace-scoped pass', async () => {
		const archivedProjectId = new ObjectId();
		const workflowId = new ObjectId();
		let pipeline: Record<string, unknown>[] = [];
		const row = { archived: 4, total: 10, newThisMonth: 3, inReview: 2, inReviewNeedsYou: 1 };
		const collection = {
			aggregate: (stages: Record<string, unknown>[]) => {
				pipeline = stages;
				return { toArray: async () => [row] };
			},
		};
		const db = { collection: () => collection } as unknown as Db;
		const result = await countDashboardProducts(db, workspaceId, {
			archivedProjectIds: [archivedProjectId],
			reviewWorkflowIds: [workflowId],
			since,
		});

		expect(result).toEqual(row);
		expect(pipeline[0]).toEqual({ $match: { workspace_id: workspaceId, is_latest: true } });
		const group = pipeline[1].$group as Record<string, unknown>;
		expect(Object.keys(group)).toEqual(['_id', 'archived', 'total', 'newThisMonth', 'inReview', 'inReviewNeedsYou']);
		expect(JSON.stringify(group.newThisMonth)).toContain('"$ifNull":["$product_lineage_id","$_id"]');
	});

	it('short-circuits inReviewNeedsYou and omits archived-project filter when ids are empty', async () => {
		let pipeline: Record<string, unknown>[] = [];
		const collection = {
			aggregate: (stages: Record<string, unknown>[]) => {
				pipeline = stages;
				return { toArray: async () => [] };
			},
		};
		const db = { collection: () => collection } as unknown as Db;
		await countDashboardProducts(db, workspaceId, { archivedProjectIds: [], reviewWorkflowIds: [], since });

		const group = pipeline[1].$group as Record<string, unknown>;
		expect(group.inReviewNeedsYou).toEqual({ $sum: 0 });
		expect(JSON.stringify(group.total)).not.toContain('$project_id');
	});
});

describe('countProductsByProject', () => {
	const workspaceId = new ObjectId();

	it('skips the query when there are no projects', async () => {
		const collection = { aggregate: () => { throw new Error('unexpected query'); } };
		const db = { collection: () => collection } as unknown as Db;
		expect((await countProductsByProject(db, workspaceId, [])).size).toBe(0);
	});

	it('scopes the count to the workspace and keys it by project id', async () => {
		const projectId = new ObjectId();
		let pipeline: Record<string, unknown>[] = [];
		const collection = {
			aggregate: (stages: Record<string, unknown>[]) => {
				pipeline = stages;
				return { toArray: async () => [{ _id: projectId, count: 3 }] };
			},
		};
		const db = { collection: () => collection } as unknown as Db;
		const counts = await countProductsByProject(db, workspaceId, [projectId]);
		expect(counts.get(projectId.toString())).toBe(3);
		expect(pipeline[0]).toEqual({
			$match: { workspace_id: workspaceId, project_id: { $in: [projectId] }, is_latest: true, is_archived: { $ne: true } },
		});
	});
});
