import type { CognitoAccessTokenPayload } from 'aws-jwt-verify/jwt-model';
import { type ClientSession, type Db, ObjectId } from 'mongodb';
import {
	AUDIT_LOG_V2_COLLECTION,
	type AuditAction,
	type AuditEntityType,
	type AuditLogV2,
	type AuditLogV2Change,
	type AuditScopeType,
	type AuditVisibility,
} from '../models/auditLogV2';
import type { Product } from '../models/product';
import type { Project } from '../models/project';
import type { User } from '../models/user';
import { getDb } from './db';
import { buildAuditEventSummary } from './auditEventCatalog';
import { logError } from './logger';

let hasEnsuredAuditLogV2Indexes = false;

type ResolvedActorProfile = {
	email?: string;
	profileAvatar?: string;
};

const actorProfileCache = new Map<string, ResolvedActorProfile | null>();

type AuditWhere = {
	module: 'products' | 'projects' | 'departments' | 'source-files' | 'archive' | 'workflows' | 'users' | 'workspace';
	tab?: string;
	parentId?: string;
};

export type RecordAuditEventInput = {
	workspaceId: string;
	scope: {
		type: AuditScopeType;
		id: string;
	};
	entity?: {
		type: AuditEntityType;
		id: string;
	};
	action: AuditAction;
	eventKey: string;
	visibility: AuditVisibility;
	where: AuditWhere;
	auth: Partial<CognitoAccessTokenPayload>;
	before?: Record<string, unknown> | null;
	after?: Record<string, unknown> | null;
	changedPaths?: string[];
	changes?: AuditLogV2Change[];
	meta?: Record<string, unknown>;
	occurredAt?: Date;
	session?: ClientSession;
};

const parseGroups = (groups: unknown): string[] => {
	if (Array.isArray(groups)) return groups.filter((group): group is string => typeof group === 'string');
	if (typeof groups === 'string') return groups.split(',').map((group) => group.trim()).filter(Boolean);
	return [];
};

const getClaimString = (claims: Partial<CognitoAccessTokenPayload>, keys: string[]): string | undefined => {
	const rawClaims = claims as Record<string, unknown>;
	for (const key of keys) {
		const value = rawClaims[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}

	return undefined;
};

const isLikelyEmail = (value: string) => /^\S+@\S+\.\S+$/.test(value);

const resolveActorProfile = async ({
	db,
	workspaceId,
	auth,
}: {
	db: Db;
	workspaceId: string;
	auth: Partial<CognitoAccessTokenPayload>;
}): Promise<ResolvedActorProfile> => {
	const emailClaim = getClaimString(auth, ['email']);
	const usernameClaim = getClaimString(auth, ['username', 'cognito:username']);
	const emailFromUsername = usernameClaim && isLikelyEmail(usernameClaim) ? usernameClaim : undefined;
	const fallbackEmail = emailClaim ?? emailFromUsername;

	const sub = getClaimString(auth, ['sub']);
	if (!sub || !ObjectId.isValid(workspaceId)) {
		return { email: fallbackEmail };
	}

	const cacheKey = `${workspaceId}:${sub}`;
	if (actorProfileCache.has(cacheKey)) {
		const cached = actorProfileCache.get(cacheKey);
		if (!cached) return { email: fallbackEmail };
		return {
			email: cached.email ?? fallbackEmail,
			profileAvatar: cached.profileAvatar,
		};
	}

	try {
		const user = await db.collection<User>('users').findOne(
			{
				cognitoSub: sub,
				workspaceId: new ObjectId(workspaceId),
			},
			{
				projection: { email: 1, profileAvatar: 1 },
			},
		);

		const resolvedEmail = typeof user?.email === 'string' && user.email.trim()
			? user.email.trim()
			: fallbackEmail;
		const resolvedProfileAvatar = typeof user?.profileAvatar === 'string' && user.profileAvatar.trim()
			? user.profileAvatar.trim()
			: undefined;
		const profile: ResolvedActorProfile = {
			email: resolvedEmail,
			profileAvatar: resolvedProfileAvatar,
		};

		actorProfileCache.set(cacheKey, profile);
		return profile;
	} catch {
		return { email: fallbackEmail };
	}
};

const resolveProductPlacement = async (
	db: Db,
	workspaceId: string,
	productId: string,
	session?: ClientSession,
): Promise<Pick<AuditLogV2, 'departmentId' | 'projectId'>> => {
	if (!ObjectId.isValid(productId)) return {};

	try {
		const workspaceObjectId = new ObjectId(workspaceId);
		const product = await db.collection<Product>('products').findOne(
			{ _id: new ObjectId(productId), workspace_id: workspaceObjectId },
			{ projection: { department_id: 1, project_id: 1 }, session },
		);
		if (!product?.project_id) return {};

		const project = await db.collection<Project>('projects').findOne(
			{ _id: product.project_id, workspace_id: workspaceObjectId },
			{ projection: { department_id: 1 }, session },
		);
		const departmentId = project?.department_id ?? product.department_id;

		return { projectId: product.project_id, ...(departmentId && { departmentId }) };
	} catch (error) {
		if (session) throw error;
		logError('Failed to resolve audit event product placement', error, { workspaceId, productId });
		return {};
	}
};

const normalizeValue = (value: unknown): unknown => {
	if (value instanceof ObjectId) return value.toString();
	if (value instanceof Date) return value.toISOString();

	if (Array.isArray(value)) return value.map((item) => normalizeValue(item));

	if (value && typeof value === 'object') {
		const normalizedEntries = Object.entries(value as Record<string, unknown>).map(([key, entryValue]) => [key, normalizeValue(entryValue)]);
		return Object.fromEntries(normalizedEntries);
	}

	return value;
};

const getValueByPath = (source: Record<string, unknown> | null | undefined, path: string): unknown => {
	if (!source) return undefined;

	const tokens = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
	let current: unknown = source;

	for (const token of tokens) {
		if (current == null || typeof current !== 'object') return undefined;
		current = (current as Record<string, unknown>)[token];
	}

	return normalizeValue(current);
};

const normalizeEmptyValue = (value: unknown): unknown => {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string' && value.trim() === '') return null;
	return value;
};

const valuesDiffer = (first: unknown, second: unknown) =>
	JSON.stringify(normalizeEmptyValue(first)) !== JSON.stringify(normalizeEmptyValue(second));

export const buildChangesFromPaths = ({
	before,
	after,
	paths,
}: {
	before?: Record<string, unknown> | null;
	after?: Record<string, unknown> | null;
	paths?: string[];
}): AuditLogV2Change[] => {
	if (!before && !after) return [];

	const candidatePaths = paths && paths.length
		? paths
		: Array.from(new Set([
			...Object.keys((before ?? {}) as Record<string, unknown>),
			...Object.keys((after ?? {}) as Record<string, unknown>),
		]));

	const changes: AuditLogV2Change[] = [];

	for (const path of candidatePaths) {
		const from = getValueByPath(before ?? undefined, path);
		const to = getValueByPath(after ?? undefined, path);

		if (!valuesDiffer(from, to)) continue;

		changes.push({ path, from, to });
	}

	return changes;
};

const ensureAuditLogV2Indexes = async () => {
	if (hasEnsuredAuditLogV2Indexes) return;

	const db = await getDb();
	const collection = db.collection<AuditLogV2>(AUDIT_LOG_V2_COLLECTION);

	await Promise.all([
		collection.createIndex({ workspaceId: 1, 'scope.type': 1, 'scope.id': 1, occurredAt: -1 }),
		collection.createIndex({ 'scope.type': 1, 'scope.id': 1, action: 1, occurredAt: -1 }),
		collection.createIndex({ workspaceId: 1, action: 1, occurredAt: -1 }),
		collection.createIndex({ workspaceId: 1, visibility: 1, occurredAt: -1 }),
		collection.createIndex({ workspaceId: 1, occurredAt: -1 }),
		collection.createIndex({ 'entity.type': 1, 'entity.id': 1, occurredAt: -1 }),
		collection.createIndex({ 'legacy.source': 1, 'legacy.legacyId': 1 }, { unique: true, sparse: true }),
	]);

	hasEnsuredAuditLogV2Indexes = true;
};

export const recordAuditEvent = async (input: RecordAuditEventInput) => {
	try {
		await ensureAuditLogV2Indexes();

		const db = await getDb();
		const collection = db.collection<AuditLogV2>(AUDIT_LOG_V2_COLLECTION);

		const groups = parseGroups(input.auth['cognito:groups']);
		const actorRole: 'admin' | 'user' = groups.includes('admin') ? 'admin' : 'user';
		const usernameClaim = getClaimString(input.auth, ['username', 'cognito:username']);
		const actorProfile = await resolveActorProfile({
			db,
			workspaceId: input.workspaceId,
			auth: input.auth,
		});
		const actorName = getClaimString(input.auth, ['name']) ?? actorProfile.email ?? usernameClaim ?? 'Unknown User';

		const computedChanges = input.changes ?? buildChangesFromPaths({
			before: input.before,
			after: input.after,
			paths: input.changedPaths,
		});

		const summary = buildAuditEventSummary({
			eventKey: input.eventKey,
			action: input.action,
			changes: computedChanges,
			meta: input.meta,
		});

		const placement = input.scope.type === 'product'
			? await resolveProductPlacement(db, input.workspaceId, input.scope.id, input.session)
			: {};

		const payload: AuditLogV2 = {
			schemaVersion: 2,
			workspaceId: new ObjectId(input.workspaceId),
			scope: input.scope,
			entity: input.entity,
			...placement,
			action: input.action,
			eventKey: input.eventKey,
			summary,
			actor: {
				userId: input.auth.sub,
				name: actorName,
				email: actorProfile.email,
				profileAvatar: actorProfile.profileAvatar,
				role: actorRole,
			},
			where: input.where,
			changes: computedChanges,
			visibility: input.visibility,
			occurredAt: input.occurredAt ?? new Date(),
		};

		await collection.insertOne(payload, { session: input.session });
	} catch (error) {
		const actor = getClaimString(input.auth, ['sub', 'email', 'username', 'cognito:username', 'name']) ?? 'unknown';
		logError('Failed to record audit event', error, {
			eventKey: input.eventKey,
			workspaceId: input.workspaceId,
			action: input.action,
			actor,
		});
		if (input.session) throw error;
	}
};
