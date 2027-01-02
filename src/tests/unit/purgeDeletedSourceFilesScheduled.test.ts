import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/db', () => ({ getDb: jest.fn() }));
jest.mock('../../utils/billing/enforcement', () => ({ getWorkspaceById: jest.fn() }));
jest.mock('../../utils/assetReferences', () => ({ assetReferences: jest.fn() }));
jest.mock('../../utils/sourceFileProtection', () => ({ protectedSourceFolderIds: jest.fn() }));
jest.mock('../../utils/s3-storage', () => ({
	sourceFileKeyPrefix: (id: ObjectId) => `uploads/${id.toString()}/source-files/`,
	deleteUploadObjects: jest.fn(),
}));
jest.mock('../../utils/deletedSourceFilesPurge', () => ({
	purgeGuardBlockers: jest.fn(() => []),
	keysUsedByOtherDeletedRecords: jest.fn(async () => new Set<string>()),
}));

const { getDb } = jest.requireMock('../../utils/db') as any;
const { getWorkspaceById } = jest.requireMock('../../utils/billing/enforcement') as any;
const { assetReferences } = jest.requireMock('../../utils/assetReferences') as any;
const { protectedSourceFolderIds } = jest.requireMock('../../utils/sourceFileProtection') as any;
const { deleteUploadObjects } = jest.requireMock('../../utils/s3-storage') as any;
const { purgeGuardBlockers, keysUsedByOtherDeletedRecords } = jest.requireMock('../../utils/deletedSourceFilesPurge') as any;
const { purgeDeletedSourceFiles } = require('../../controllers/maintenance/purgeDeletedSourceFilesScheduled');

type Row = Record<string, any>;
const getPath = (row: Row, path: string) => path.split('.').reduce((value, key) => value?.[key], row);
const setPath = (row: Row, path: string, value: unknown) => {
	const keys = path.split('.');
	let target = row;
	for (const key of keys.slice(0, -1)) {
		target[key] ??= {};
		target = target[key];
	}
	target[keys[keys.length - 1]] = value;
};
const cloneValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(cloneValue);
	if (value && typeof value === 'object' && value.constructor === Object) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]));
	}
	return value;
};
const sameId = (left: unknown, right: unknown) => String(left) === String(right);
const matches = (row: Row, filter: Row): boolean => Object.entries(filter).every(([key, cond]) => {
	if (key === '$and') return (cond as Row[]).every((item) => matches(row, item));
	if (key === '$or') return (cond as Row[]).some((item) => matches(row, item));
	const value = getPath(row, key);
	if (cond instanceof ObjectId) return sameId(value, cond);
	if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
	if (cond && typeof cond === 'object') {
		if ('$in' in cond) return cond.$in.some((item: unknown) => sameId(value, item));
		if ('$nin' in cond) return !cond.$nin.some((item: unknown) => sameId(value, item));
		if ('$ne' in cond) return !sameId(value, cond.$ne);
		if ('$exists' in cond) return cond.$exists ? value !== undefined : value === undefined;
		if ('$size' in cond) return Array.isArray(value) && value.length === cond.$size;
		if ('$lte' in cond) return value instanceof Date && cond.$lte instanceof Date && value.getTime() <= cond.$lte.getTime();
		if ('$regex' in cond) return typeof value === 'string' && new RegExp(cond.$regex).test(value);
	}
	return sameId(value, cond);
});

const makeDb = (initial: Record<string, Row[]>) => {
	const collections: Record<string, Row[]> = {};
	for (const [name, rows] of Object.entries(initial)) collections[name] = rows.map((row) => ({ ...row }));
	const collection = (name: string) => {
		collections[name] ??= [];
		const rows = () => collections[name];
		return {
			find: (filter: Row = {}) => {
				const found = rows().filter((row) => matches(row, filter));
				return {
					sort: () => ({ limit: () => ({ toArray: async () => found }) }),
					toArray: async () => found,
				};
			},
			findOne: async (filter: Row) => rows().find((row) => matches(row, filter)) ?? null,
			distinct: async (field: string, filter: Row) => [...new Set(rows().filter((row) => matches(row, filter)).map((row) => getPath(row, field)))],
			updateMany: async (filter: Row, update: Row) => {
				const matched = rows().filter((row) => matches(row, filter));
				for (const row of matched) {
					for (const [key, value] of Object.entries(update.$set ?? {})) setPath(row, key, cloneValue(value));
					for (const key of Object.keys(update.$unset ?? {})) {
						const keys = key.split('.');
						const parent = keys.slice(0, -1).reduce((obj: Row | undefined, part) => obj?.[part], row);
						if (parent) delete parent[keys[keys.length - 1]];
					}
				}
				return { matchedCount: matched.length, modifiedCount: matched.length };
			},
			deleteMany: async (filter: Row) => {
				const before = rows().length;
				collections[name] = rows().filter((row) => !matches(row, filter));
				return { deletedCount: before - collections[name].length };
			},
		};
	};
	return {
		collections,
		db: {
			collection,
			client: {
				startSession: () => ({
					withTransaction: async (fn: () => Promise<unknown>) => {
						const snapshot = Object.fromEntries(Object.entries(collections).map(([name, rows]) => [name, rows.map((row) => cloneValue(row) as Row)]));
						try {
							return await fn();
						} catch (error) {
							for (const name of Object.keys(collections)) collections[name] = snapshot[name] ?? [];
							throw error;
						}
					},
					endSession: async () => undefined,
				}),
			},
		},
	};
};

describe('scheduled deleted source file purge', () => {
	const workspaceId = new ObjectId();
	const key = `uploads/${workspaceId}/source-files/file.pdf`;
	const oldDate = new Date('2026-01-01T00:00:00.000Z');
	const record = {
		_id: new ObjectId(),
		workspace_id: workspaceId,
		name: 'file.pdf',
		type: 'file',
		key,
		parentId: null,
		deletionId: new ObjectId(),
		deletedAt: oldDate,
		deletedBy: new ObjectId(),
	};
	const workspace = { _id: workspaceId, workspaceName: 'Acme' };
	const now = new Date('2027-01-02T00:00:00.000Z');

	beforeEach(() => {
		jest.clearAllMocks();
		getWorkspaceById.mockResolvedValue(workspace);
		protectedSourceFolderIds.mockResolvedValue([]);
		assetReferences.mockResolvedValue(new Set<string>());
		deleteUploadObjects.mockResolvedValue(undefined);
		purgeGuardBlockers.mockReturnValue([]);
	});

	it('claims and removes expired unclaimed records', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		getDb.mockResolvedValue(db);
		const result = await purgeDeletedSourceFiles(now);
		expect(result.removed).toBe(1);
		expect(deleteUploadObjects).toHaveBeenCalledWith([key]);
		expect(collections.deletedSourceFiles).toHaveLength(0);
	});

	it('skips active scheduler claims and expired manual claims that reuse the scheduler reference', async () => {
		const active = {
			...record,
			purgeClaim: {
				reference: 'scheduled-purge', operator: 'scheduler', fingerprint: 'scheduled', recordFingerprint: 'scheduled', attemptId: 'a',
				leaseUntil: new Date(now.getTime() + 60000), claimedAt: now, s3Started: false, keys: [], pendingKeys: [], deletedObjects: 0, keptCount: 0,
			},
		};
		const manual = {
			...record,
			_id: new ObjectId(),
			purgeClaim: {
				reference: 'scheduled-purge', operator: 'scheduler', fingerprint: 'manual', recordFingerprint: 'manual', attemptId: 'b',
				leaseUntil: new Date(now.getTime() - 60000), claimedAt: now, s3Started: false, keys: [], pendingKeys: [], deletedObjects: 0, keptCount: 0,
			},
		};
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [active, manual] });
		getDb.mockResolvedValue(db);
		const result = await purgeDeletedSourceFiles(now);
		expect(result.removed).toBe(0);
		expect(deleteUploadObjects).not.toHaveBeenCalled();
		expect(collections.deletedSourceFiles).toHaveLength(2);
	});

	it('resumes a stale scheduler claim and keeps it claimed if S3 deletion fails', async () => {
		const stale = {
			...record,
			purgeClaim: {
				reference: 'scheduled-purge', operator: 'scheduler', fingerprint: 'scheduled', recordFingerprint: 'scheduled', attemptId: 'old',
				leaseUntil: new Date(now.getTime() - 60000), claimedAt: new Date(now.getTime() - 7200000),
				s3Started: true, keys: [key], pendingKeys: [key], deletedObjects: 0, keptCount: 0,
			},
		};
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [stale] });
		getDb.mockResolvedValue(db);
		deleteUploadObjects.mockRejectedValueOnce(new Error('network'));
		const result = await purgeDeletedSourceFiles(now);
		expect(result.failed).toBe(1);
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0].purgeClaim.s3Started).toBe(true);
		expect(collections.deletedSourceFiles[0].purgeClaim.attemptId).not.toBe('old');
	});

	it('releases a new scheduler claim when a guard blocks before S3 starts', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		getDb.mockResolvedValue(db);
		purgeGuardBlockers.mockReturnValueOnce([]).mockReturnValueOnce(['Legal hold is active']);
		const result = await purgeDeletedSourceFiles(now);
		expect(result.removed).toBe(0);
		expect(deleteUploadObjects).not.toHaveBeenCalled();
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0].purgeClaim).toBeUndefined();
	});

	it('uses one snapshot session for live and deleted reference reads', async () => {
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		getDb.mockResolvedValue(db);
		await purgeDeletedSourceFiles(now);
		const liveSession = assetReferences.mock.calls[0][3];
		const deletedSession = keysUsedByOtherDeletedRecords.mock.calls[0][4];
		expect(liveSession).toBeDefined();
		expect(liveSession).toBe(deletedSession);
	});

	it('recomputes protection inside the claim transaction and skips newly protected rows', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		getDb.mockResolvedValue(db);
		let seenSession: unknown;
		protectedSourceFolderIds.mockImplementation(async (_db: unknown, _ws: unknown, session: unknown) => {
			seenSession = session;
			return [record._id];
		});
		const result = await purgeDeletedSourceFiles(now);
		expect(seenSession).toBeDefined();
		expect(result.failed).toBe(0);
		expect(result.removed).toBe(0);
		expect(deleteUploadObjects).not.toHaveBeenCalled();
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0].purgeClaim).toBeUndefined();
	});

	it('releases the claim and continues with later tenants when a snapshot read fails', async () => {
		const otherWorkspace = new ObjectId();
		const otherRecord = {
			...record,
			_id: new ObjectId(),
			workspace_id: otherWorkspace,
			key: `uploads/${otherWorkspace}/source-files/file.pdf`,
		};
		const otherWorkspaceDoc = { _id: otherWorkspace, workspaceName: 'Beta' };
		const { db, collections } = makeDb({
			workspaces: [workspace, otherWorkspaceDoc],
			deletedSourceFiles: [record, otherRecord],
		});
		getDb.mockResolvedValue(db);
		assetReferences.mockRejectedValueOnce(new Error('snapshot failed')).mockResolvedValue(new Set<string>());
		const result = await purgeDeletedSourceFiles(now);
		expect(result.failed).toBe(1);
		expect(result.removed).toBe(1);
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0]._id).toEqual(record._id);
		expect(collections.deletedSourceFiles[0].purgeClaim).toBeUndefined();
	});

	it('counts and logs the original failure and continues when claim release also fails', async () => {
		const otherWorkspace = new ObjectId();
		const otherRecord = {
			...record,
			_id: new ObjectId(),
			workspace_id: otherWorkspace,
			key: `uploads/${otherWorkspace}/source-files/file.pdf`,
		};
		const otherWorkspaceDoc = { _id: otherWorkspace, workspaceName: 'Beta' };
		const { db, collections } = makeDb({
			workspaces: [workspace, otherWorkspaceDoc],
			deletedSourceFiles: [record, otherRecord],
		});
		const baseCollection = db.collection;
		const wrappedDb = {
			...db,
			collection: (name: string) => {
				const col = baseCollection(name);
				if (name !== 'deletedSourceFiles') return col;
				const originalUpdate = col.updateMany;
				return {
					...col,
					updateMany: async (filter: Row, update: Row) => {
						if (update.$unset && !update.$set) throw new Error('release failed');
						return originalUpdate(filter, update);
					},
				};
			},
		};
		getDb.mockResolvedValue(wrappedDb);
		assetReferences.mockRejectedValueOnce(new Error('snapshot failed')).mockResolvedValue(new Set<string>());
		const result = await purgeDeletedSourceFiles(now);
		expect(result.failed).toBe(1);
		expect(result.removed).toBe(1);
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0]._id).toEqual(record._id);
	});
});
