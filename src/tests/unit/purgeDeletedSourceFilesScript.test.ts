import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/assetReferences', () => ({ assetReferences: jest.fn() }));
jest.mock('../../utils/sourceFileProtection', () => ({ protectedSourceFolderIds: jest.fn() }));

const { assetReferences } = jest.requireMock('../../utils/assetReferences') as any;
const { protectedSourceFolderIds } = jest.requireMock('../../utils/sourceFileProtection') as any;
const purgeUtils = require('../../utils/deletedSourceFilesPurge');
const { buildPurgePlan, applyPurgePlan } = require('../../scripts/purgeDeletedSourceFiles');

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
	}
	return sameId(value, cond);
});

const makeDb = (initial: Record<string, Row[]>, hooks: { failAuditInsert?: boolean } = {}) => {
	const collections: Record<string, Row[]> = {};
	for (const [name, rows] of Object.entries(initial)) collections[name] = rows.map((row) => ({ ...row }));
	const collection = (name: string) => {
		collections[name] ??= [];
		const rows = () => collections[name];
		return {
			find: (filter: Row = {}) => {
				const found = rows().filter((row) => matches(row, filter));
				return {
					sort: () => ({ toArray: async () => found }),
					toArray: async () => found,
				};
			},
			findOne: async (filter: Row) => rows().find((row) => matches(row, filter)) ?? null,
			updateMany: async (filter: Row, update: Row) => {
				const matched = rows().filter((row) => matches(row, filter));
				for (const row of matched) {
					for (const [key, value] of Object.entries(update.$set ?? {})) setPath(row, key, cloneValue(value));
					for (const [key, value] of Object.entries(update.$inc ?? {})) setPath(row, key, Number(getPath(row, key) ?? 0) + Number(value));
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
			insertOne: async (doc: Row) => {
				if (name === 'platformAuditLogs' && hooks.failAuditInsert) throw new Error('audit write failed');
				rows().push({ ...doc });
				return { insertedId: doc._id ?? new ObjectId() };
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

describe('purge deleted source files script', () => {
	const workspaceId = new ObjectId();
	const deletionId = new ObjectId();
	const recordId = new ObjectId();
	const key = `uploads/${workspaceId}/source-files/file.pdf`;
	const deletedAt = new Date('2027-01-01T00:00:00.000Z');
	const record = {
		_id: recordId,
		workspace_id: workspaceId,
		name: 'file.pdf',
		type: 'file',
		parentId: null,
		key,
		deletionId,
		deletedAt,
		deletedBy: new ObjectId(),
	};
	const workspace = {
		_id: workspaceId,
		workspaceName: 'Acme',
		endedAt: new Date('2027-12-31T00:00:00.000Z'),
	};
	const s3 = { send: jest.fn() } as any;

	const planFor = async (db: any) => (await buildPurgePlan(db, workspaceId, deletionId)).plan;
	const applyWith = async (db: any, plan: any, overrides: Record<string, string> = {}) => applyPurgePlan(
		db,
		workspaceId,
		deletionId,
		{ reference: 'CASE-1', operator: 'amit', fingerprint: plan.fingerprint, ...overrides },
		s3,
		'uploads-bucket',
	);

	beforeEach(() => {
		jest.clearAllMocks();
		assetReferences.mockResolvedValue(new Set<string>());
		protectedSourceFolderIds.mockResolvedValue([]);
		s3.send.mockResolvedValue({ Errors: [] });
	});

	it('plans the deletion group and keeps referenced or other-group keys', async () => {
		const otherGroup = { ...record, _id: new ObjectId(), deletionId: new ObjectId() };
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record, otherGroup] });
		const plan = await planFor(db);
		expect(plan?.records).toHaveLength(1);
		expect(plan?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(plan?.keysToDelete).toEqual([]);
		expect(plan?.keptKeys[0].reason).toContain('another deleted source file');

		assetReferences.mockResolvedValue(new Set([key]));
		const referencedDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const referenced = await planFor(referencedDb.db);
		expect(referenced?.keysToDelete).toEqual([]);
		expect(referenced?.keptKeys[0].reason).toContain('referenced');
	});

	it('blocks holds, ended contracts, deletion locks, requested exports, protected trees, separate children and bad keys', async () => {
		const blockedWorkspaces = [
			{ ...workspace, offboarding: { hold: true } },
			{ ...workspace, endedAt: new Date('2020-01-01T00:00:00.000Z') },
			{ ...workspace, deletionJobId: new ObjectId() },
			{ ...workspace, offboarding: { exportStatus: 'requested' } },
		];
		for (const blocked of blockedWorkspaces) {
			const { db } = makeDb({ workspaces: [blocked], deletedSourceFiles: [record] });
			expect((await planFor(db))?.blockers.length).toBeGreaterThan(0);
		}

		const folderId = new ObjectId();
		const folder = { ...record, _id: folderId, name: 'Folder', type: 'folder', key: undefined };
		const child = { ...record, _id: new ObjectId(), deletionId: new ObjectId(), parentId: folderId, name: 'child.pdf' };
		protectedSourceFolderIds.mockResolvedValue([folderId]);
		const protectedDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [folder] });
		expect((await planFor(protectedDb.db))?.blockers.join(' ')).toContain('Protected tree');

		protectedSourceFolderIds.mockResolvedValue([]);
		const childDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [folder, child] });
		expect((await planFor(childDb.db))?.blockers.join(' ')).toContain('Separately deleted child');

		const keylessDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [{ ...record, key: undefined }] });
		expect((await planFor(keylessDb.db))?.blockers.join(' ')).toContain('no storage key');
		const outsideDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [{ ...record, key: 'uploads/other/source-files/x.pdf' }] });
		expect((await planFor(outsideDb.db))?.blockers.join(' ')).toContain('Unexpected key');
	});

	it('claims records, deletes only the planned keys and writes a success audit entry', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(db);
		const applied = await applyWith(db, plan);
		expect(applied).toEqual({ records: 1, objectsDeleted: 1, objectsKept: 0 });
		expect(s3.send).toHaveBeenCalledTimes(1);
		expect(collections.deletedSourceFiles).toHaveLength(0);
		expect(collections.platformAuditLogs[0]).toMatchObject({
			action: 'workspace.deleted_source_file.purge',
			status: 'success',
			target: { type: 'workspace', workspaceId, entityId: deletionId.toString() },
		});
	});

	it('refuses a stale dry-run fingerprint and a changed generation', async () => {
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(db);
		await expect(applyWith(db, plan, { fingerprint: '0'.repeat(64) })).rejects.toThrow('fingerprint does not match');
		const regenerated = { ...record, deletedAt: new Date('2027-01-02T00:00:00.000Z') };
		const changedDb = makeDb({ workspaces: [workspace], deletedSourceFiles: [regenerated] });
		await expect(applyWith(changedDb.db, plan)).rejects.toThrow('fingerprint does not match');
		expect(s3.send).not.toHaveBeenCalled();
	});

	it('keeps pending keys claimed after S3 failure and resumes with a guarded retry', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(db);
		s3.send.mockRejectedValueOnce(new Error('network'));
		await expect(applyWith(db, plan)).rejects.toThrow('guarded retry');
		const claim = collections.deletedSourceFiles[0].purgeClaim;
		expect(claim).toMatchObject({ reference: 'CASE-1', operator: 'amit', pendingKeys: [key], s3Started: true });
		expect(collections.platformAuditLogs[0].status).toBe('failed');
		expect(claim.leaseUntil.getTime()).toBeGreaterThan(Date.now());

		await expect(applyWith(db, plan)).rejects.toThrow('lease');
		collections.deletedSourceFiles[0].purgeClaim.leaseUntil = new Date(Date.now() - 1000);
		const resumed = await applyWith(db, plan);
		expect(resumed.objectsDeleted).toBe(1);
		expect(collections.deletedSourceFiles).toHaveLength(0);
		expect(collections.platformAuditLogs.map((entry) => entry.status)).toEqual(['failed', 'success']);
	});

	it('tracks mixed S3 results and retries only failed keys', async () => {
		const secondId = new ObjectId();
		const secondKey = `uploads/${workspaceId}/source-files/second.pdf`;
		const second = { ...record, _id: secondId, key: secondKey, name: 'second.pdf' };
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record, second] });
		const plan = await planFor(db);
		expect(plan?.pendingKeys).toHaveLength(2);
		s3.send.mockResolvedValueOnce({ Errors: [{ Key: secondKey }] });
		await expect(applyWith(db, plan)).rejects.toThrow('guarded retry');
		expect(collections.deletedSourceFiles[0].purgeClaim.pendingKeys).toEqual([secondKey]);
		expect(collections.deletedSourceFiles[0].purgeClaim.deletedObjects).toBe(1);
		expect(collections.deletedSourceFiles[0].purgeClaim.leaseUntil.getTime()).toBeGreaterThan(Date.now());
		for (const row of collections.deletedSourceFiles) row.purgeClaim.leaseUntil = new Date(Date.now() - 1000);
		const resumed = await applyWith(db, plan);
		expect(resumed).toEqual({ records: 2, objectsDeleted: 2, objectsKept: 0 });
		expect(s3.send).toHaveBeenCalledTimes(2);
		expect(s3.send.mock.calls[1][0].input.Delete.Objects).toEqual([{ Key: secondKey }]);
	});

	it('refuses a different reference or operator while a claim exists', async () => {
		const claimed = {
			...record,
			purgeClaim: {
				reference: 'CASE-1', operator: 'amit', claimedAt: new Date(), fingerprint: 'x', recordFingerprint: 'x', attemptId: 'a',
				leaseUntil: new Date(Date.now() + 60000), s3Started: false, keys: [key], pendingKeys: [key], deletedObjects: 0, keptCount: 0,
			},
		};
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [claimed] });
		const plan = await planFor(db);
		await expect(applyWith(db, plan, { reference: 'CASE-2' })).rejects.toThrow('already claimed');
		await expect(applyWith(db, plan, { fingerprint: '0'.repeat(64) })).rejects.toThrow('fingerprint');
		expect(s3.send).not.toHaveBeenCalled();
	});

	it('releases a new claim when a blocker appears before any S3 call, but never after S3 starts', async () => {
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(db);
		protectedSourceFolderIds.mockResolvedValueOnce([]).mockResolvedValueOnce([recordId]);
		await expect(applyWith(db, plan)).rejects.toThrow('Refusing to purge');
		expect(s3.send).not.toHaveBeenCalled();
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0].purgeClaim).toBeUndefined();
	});

	it('persists an empty pending list when a retry finds the key now referenced', async () => {
		const base = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(base.db);
		const claimed = {
			...record,
			purgeClaim: {
				reference: 'CASE-1', operator: 'amit', claimedAt: new Date(), fingerprint: plan.fingerprint, recordFingerprint: plan.recordFingerprint, attemptId: 'old',
				leaseUntil: new Date(Date.now() - 1000), s3Started: true, keys: [key], pendingKeys: [key], deletedObjects: 0, keptCount: 0,
			},
		};
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [claimed] });
		assetReferences.mockResolvedValue(new Set([key]));
		const applied = await applyWith(db, plan);
		expect(applied).toEqual({ records: 1, objectsDeleted: 0, objectsKept: 1 });
		expect(s3.send).not.toHaveBeenCalled();
		expect(collections.deletedSourceFiles).toHaveLength(0);
	});

	it('reads live and deleted references in one snapshot session', async () => {
		const spy = jest.spyOn(purgeUtils, 'keysUsedByOtherDeletedRecords');
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		await planFor(db);
		const liveSession = assetReferences.mock.calls[0][3];
		const deletedSession = spy.mock.calls[0][4];
		expect(liveSession).toBeDefined();
		expect(liveSession).toBe(deletedSession);
		spy.mockRestore();
	});

	it('rolls back record deletion when the final transaction fails and can retry', async () => {
		const hooks = { failAuditInsert: true };
		const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] }, hooks);
		const plan = await planFor(db);
		await expect(applyWith(db, plan)).rejects.toThrow('audit write failed');
		expect(collections.deletedSourceFiles).toHaveLength(1);
		expect(collections.deletedSourceFiles[0].purgeClaim.pendingKeys).toEqual([]);
		expect(collections.deletedSourceFiles[0].purgeClaim.leaseUntil.getTime()).toBeGreaterThan(Date.now());
		hooks.failAuditInsert = false;
		collections.deletedSourceFiles[0].purgeClaim.leaseUntil = new Date(Date.now() - 1000);
		const resumed = await applyWith(db, plan);
		expect(resumed).toEqual({ records: 1, objectsDeleted: 1, objectsKept: 0 });
		expect(collections.deletedSourceFiles).toHaveLength(0);
	});

	it('refuses a same-case attempt while the lease is still active', async () => {
		const base = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(base.db);
		const claimed = {
			...record,
			purgeClaim: {
				reference: 'CASE-1', operator: 'amit', claimedAt: new Date(), fingerprint: plan.fingerprint, recordFingerprint: plan.recordFingerprint, attemptId: 'other',
				leaseUntil: new Date(Date.now() + 60000), s3Started: true, keys: [key], pendingKeys: [key], deletedObjects: 0, keptCount: 0,
			},
		};
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [claimed] });
		await expect(applyWith(db, plan)).rejects.toThrow('lease');
		expect(s3.send).not.toHaveBeenCalled();
	});

	it('treats missing or out-of-batch S3 error keys as an unknown batch and keeps all pending keys', async () => {
		for (const error of [{}, { Key: 'uploads/other/source-files/unknown.pdf' }]) {
			const { db, collections } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
			const plan = await planFor(db);
			s3.send.mockResolvedValueOnce({ Errors: [error] });
			await expect(applyWith(db, plan)).rejects.toThrow('unexpected error entry');
			expect(collections.deletedSourceFiles).toHaveLength(1);
			expect(collections.deletedSourceFiles[0].purgeClaim.pendingKeys).toEqual([key]);
			expect(collections.deletedSourceFiles[0].purgeClaim.deletedObjects).toBe(0);
			expect(collections.platformAuditLogs[collections.platformAuditLogs.length - 1].status).toBe('failed');
		}
	});

	it('binds the dry-run fingerprint to the reviewed kept and deleted keys', async () => {
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		assetReferences.mockResolvedValueOnce(new Set([key]));
		const plan = await planFor(db);
		expect(plan?.keysToDelete).toEqual([]);
		assetReferences.mockResolvedValue(new Set());
		await expect(applyWith(db, plan)).rejects.toThrow('fingerprint does not match');
		expect(s3.send).not.toHaveBeenCalled();
	});

	it('rejects a claimed retry when the record generation changes between attempts', async () => {
		const base = makeDb({ workspaces: [workspace], deletedSourceFiles: [record] });
		const plan = await planFor(base.db);
		const claimed = {
			...record,
			purgeClaim: {
				reference: 'CASE-1', operator: 'amit', claimedAt: new Date(), fingerprint: plan.fingerprint,
				recordFingerprint: plan.recordFingerprint, attemptId: 'old', leaseUntil: new Date(Date.now() - 1000),
				s3Started: true, keys: [key], pendingKeys: [key], deletedObjects: 0, keptCount: 0,
			},
		};
		const changed = { ...claimed, deletedAt: new Date('2027-01-03T00:00:00.000Z') };
		const { db } = makeDb({ workspaces: [workspace], deletedSourceFiles: [changed] });
		await expect(applyWith(db, plan)).rejects.toThrow('record generation changed');
		expect(s3.send).not.toHaveBeenCalled();
	});
});
