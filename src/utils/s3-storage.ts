import { CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ObjectId } from "mongodb";
import crypto from "node:crypto";
import type { Readable } from "node:stream";
import { WORKFLOW_ATTACHMENT_MAX_BYTES } from "../models/workflowDiscussion";
import { logWarn } from "./logger";

export type TenantUploadSigningOptions = {
	workspaceId: string | ObjectId;
	pendingOwnerId?: string;
};

/** Raised when an upload key is outside the caller's workspace scope. */
export class TenantUploadKeyError extends Error {
	/**
	 * @param {string} message Error message
	 */
	constructor(message: string) {
		super(message);
		this.name = "TenantUploadKeyError";
	}
}

const region = process.env.AWS_REGION;
const uploadsBucket = process.env.UPLOADS_BUCKET;
const exportsBucket = process.env.EXPORTS_BUCKET;
const standardSymbolsBucket = process.env.STANDARD_SYMBOLS_BUCKET;
const documentationFilesBucket = process.env.DOCUMENTATION_FILES_BUCKET;

const parsePositiveInteger = (value: string | undefined, fallback: number): number => {
	const parsed = Number.parseInt(value ?? "", 10);
	if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
	return parsed;
};

const DOCS_FILE_URL_EXPIRES_IN_SECONDS = parsePositiveInteger(
	process.env.DOCS_VIDEO_URL_EXPIRES_IN_SECONDS,
	900,
);

if (!region) throw new Error("Missing required environment variable: AWS_REGION");
if (!uploadsBucket) throw new Error("Missing required environment variable: UPLOADS_BUCKET");
if (!exportsBucket) throw new Error("Missing required environment variable: EXPORTS_BUCKET");

const VIEW_URL_EXPIRES_IN_SECONDS = parsePositiveInteger(process.env.S3_VIEW_URL_EXPIRES_IN_SECONDS, 43200);
const SIGNING_CONCURRENCY = parsePositiveInteger(process.env.S3_SIGNING_CONCURRENCY, 25);

export const client = new S3Client({ region });

export type UploadScope = "workspace-assets" | "product-assets" | "source-files" | "workflow-attachments";

export const UPLOAD_URL_EXPIRES_IN_SECONDS = 3600;

export const UPLOAD_MAX_BYTES: Record<UploadScope, number> = {
	"workspace-assets": 10 * 1024 * 1024,
	"product-assets": 25 * 1024 * 1024,
	"source-files": 100 * 1024 * 1024,
	"workflow-attachments": WORKFLOW_ATTACHMENT_MAX_BYTES,
};

type CreatePresignedUploadOptions = {
	workspaceId?: string;
	productId?: string;
	workflowId?: string;
	userId?: string;
	uploadScope?: UploadScope;
	pendingOwnerId?: string;
	sizeBytes: number;
};

export const workflowAttachmentKeyPrefix = (workspaceId: string, workflowId: string, userId: string) =>
	`uploads/${workspaceId}/workflow/${workflowId}/${userId}/`;

export const sourceFileKeyPrefix = (workspaceId: string | ObjectId) => `uploads/${workspaceId.toString()}/source-files/`;

const sanitizeFilename = (filename: string): string => filename.replace(/[^a-zA-Z0-9._-]/g, "_");

const buildUniqueFilename = (filename: string): string => `${crypto.randomUUID()}-${sanitizeFilename(filename)}`;

export const buildUploadKey = ({
	filename,
	workspaceId,
	productId,
	workflowId,
	userId,
	uploadScope = "workspace-assets",
	pendingOwnerId,
}: Omit<CreatePresignedUploadOptions, "sizeBytes"> & { filename: string }): string => {
	const uniqueFilename = buildUniqueFilename(filename);

	if (uploadScope === "workflow-attachments" && workspaceId && workflowId && userId) {
		return `${workflowAttachmentKeyPrefix(workspaceId, workflowId, userId)}${uniqueFilename}`;
	}

	if (uploadScope === "source-files" && workspaceId) {
		return `${sourceFileKeyPrefix(workspaceId)}${uniqueFilename}`;
	}

	if (uploadScope === "product-assets" && workspaceId && productId) {
		return `uploads/${workspaceId}/product/${productId}/${uniqueFilename}`;
	}

	if (uploadScope === "workspace-assets" && workspaceId) {
		return `uploads/${workspaceId}/workspace/${uniqueFilename}`;
	}

	if (uploadScope === "workspace-assets" && pendingOwnerId) {
		return `uploads/pending/${pendingOwnerId}/${uniqueFilename}`;
	}

	return `uploads/${uniqueFilename}`;
};

export const createPresignedUrl = async (
	filename: string,
	contentType: string,
	options: CreatePresignedUploadOptions,
) => {
	const key = buildUploadKey({ filename, ...options });

	const command = new PutObjectCommand({
		Bucket: uploadsBucket,
		Key: key,
		ContentType: contentType,
		ContentLength: options.sizeBytes,
		// Workflow attachments are part of discussion history, so the signed URL can create the object but never replace it.
		...(options.uploadScope === "workflow-attachments" ? { IfNoneMatch: "*" } : {}),
	});

	const uploadUrl = await getSignedUrl(client, command, {
		expiresIn: UPLOAD_URL_EXPIRES_IN_SECONDS,
		signableHeaders: new Set(["content-type"]),
	});

	return {uploadUrl, key};
};

const toWorkspaceIdString = (workspaceId: string | ObjectId): string => {
	return workspaceId instanceof ObjectId ? workspaceId.toString() : workspaceId;
};

const normalizeKey = (key: unknown): string | null => {
	if (typeof key !== "string") return null;
	const trimmed = key.trim();
	return trimmed.length > 0 ? trimmed : null;
};

/**
 * Returns true when the uploads-bucket key is scoped to the workspace or an allowed pending path.
 * @param {string} key Uploads-bucket object key
 * @param {TenantUploadSigningOptions} options Workspace and pending-owner scope
 * @return {boolean} True when the key is allowed
 */
export const isTenantUploadKeyAllowed = (
	key: string,
	{ workspaceId, pendingOwnerId }: TenantUploadSigningOptions,
): boolean => {
	const normalizedKey = normalizeKey(key);
	if (!normalizedKey || !normalizedKey.startsWith("uploads/")) return false;

	const workspacePrefix = `uploads/${toWorkspaceIdString(workspaceId)}/`;
	if (normalizedKey.startsWith(workspacePrefix)) return true;

	if (pendingOwnerId) {
		const pendingPrefix = `uploads/pending/${pendingOwnerId}/`;
		if (normalizedKey.startsWith(pendingPrefix)) return true;
	}

	return false;
};

export const assertTenantUploadKeyAllowed = (
	key: string,
	signingOptions: TenantUploadSigningOptions,
): void => {
	if (!isTenantUploadKeyAllowed(key, signingOptions)) {
		throw new TenantUploadKeyError(
			`Upload key is not allowed for workspace ${toWorkspaceIdString(signingOptions.workspaceId)}`,
		);
	}
};

const safeSigningErrorDetails = (error: unknown) => {
	const record = error && typeof error === "object"
		? error as { Code?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } }
		: {};
	const code = typeof record.Code === "string"
		? record.Code
		: typeof record.code === "string" ? record.code : undefined;
	const statusCode = typeof record.$metadata?.httpStatusCode === "number"
		? record.$metadata.httpStatusCode
		: undefined;
	return {
		errorName: error instanceof Error ? error.name : "UnknownError",
		...(code && { errorCode: code }),
		...(statusCode !== undefined && { statusCode }),
	};
};

const signUploadGetUrl = async (
	key: string,
	signingOptions: TenantUploadSigningOptions,
) => {
	const normalizedKey = normalizeKey(key);
	if (!normalizedKey) {
		throw new TenantUploadKeyError("Upload key is required");
	}

	assertTenantUploadKeyAllowed(normalizedKey, signingOptions);

	const command = new GetObjectCommand({
		Bucket: uploadsBucket,
		Key: normalizedKey,
	});

	return getSignedUrl(client, command, { expiresIn: VIEW_URL_EXPIRES_IN_SECONDS });
};

export const createPresignedGetUrl = async (
	key: string,
	signingOptions: TenantUploadSigningOptions,
) => {
	try {
		return await signUploadGetUrl(key, signingOptions);
	} catch (error) {
		logWarn("Failed to sign private upload URL", {
			operation: "presign_get_upload",
			...safeSigningErrorDetails(error),
		});
		throw error;
	}
};

/**
 * Reads an uploaded object's stored type and size, or null when it does not exist. Without ListBucket, S3 reports a
 * missing key as 403.
 * @param {string} key Uploads-bucket object key
 */
export const headUploadObject = async (key: string) => {
	try {
		const head = await client.send(new HeadObjectCommand({ Bucket: uploadsBucket, Key: key }));
		return { contentType: head.ContentType ?? "", sizeBytes: head.ContentLength ?? 0, lastModified: head.LastModified };
	} catch (error) {
		const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
		if (status === 403 || status === 404) return null;
		throw error;
	}
};

/**
 * Sums the size of every stored version under a workspace's uploads prefix, including old versions of edited files.
 * @param {string | ObjectId} workspaceId Workspace id
 * @param {Function} onLatest Receives current objects for matching outstanding upload grants
 * @param {Set<string>} excludedKeys Keys that do not count, such as recently deleted source files
 * @return {Promise<number>} Stored bytes
 */
export const sumStoredUploadBytes = async (
	workspaceId: string | ObjectId,
	onLatest?: (key: string, sizeBytes: number, lastModified?: Date) => void,
	excludedKeys = new Set<string>(),
): Promise<number> => {
	let totalBytes = 0;
	let keyMarker: string | undefined;
	let versionIdMarker: string | undefined;

	do {
		const page = await client.send(new ListObjectVersionsCommand({
			Bucket: uploadsBucket,
			Prefix: `uploads/${workspaceId.toString()}/`,
			KeyMarker: keyMarker,
			VersionIdMarker: versionIdMarker,
		}));
		for (const version of page.Versions ?? []) {
			if (version.Key && excludedKeys.has(version.Key)) continue;
			totalBytes += version.Size ?? 0;
			if (version.IsLatest && version.Key) onLatest?.(version.Key, version.Size ?? 0, version.LastModified);
		}
		keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
		versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
	} while (keyMarker);

	return totalBytes;
};

/**
 * Deletes the onboarding uploads left under a new account's pending prefix, such as replaced or unused logos.
 * @param {string} pendingOwnerId Cognito sub that owned the pending uploads
 * @return {Promise<void>}
 */
export const deletePendingUploads = async (pendingOwnerId: string): Promise<void> => {
	let continuationToken: string | undefined;

	do {
		const page = await client.send(new ListObjectsV2Command({
			Bucket: uploadsBucket,
			Prefix: `uploads/pending/${pendingOwnerId}/`,
			ContinuationToken: continuationToken,
		}));
		for (const object of page.Contents ?? []) {
			if (object.Key) await deleteObjectByKey(object.Key);
		}
		continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (continuationToken);
};

export const readUploadObjectPrefix = async (key: string, length = 16): Promise<Uint8Array | null> => {
	const object = await client.send(new GetObjectCommand({ Bucket: uploadsBucket, Key: key, Range: `bytes=0-${length - 1}` }));
	return (await object.Body?.transformToByteArray()) ?? null;
};

export const deleteObjectByKey = async (key: string) => {
	if (!key) return;

	await client.send(
		new DeleteObjectCommand({
			Bucket: uploadsBucket,
			Key: key,
		}),
	);
};

const buildCopySource = (bucket: string, key: string): string => {
	const encodedKey = key.split('/').map(encodeURIComponent).join('/');
	return `${bucket}/${encodedKey}`;
};

const toWorkspaceAssetKey = (key: string, workspaceId: string): string => {
	const normalizedKey = normalizeKey(key);
	const fileName = normalizedKey?.startsWith("uploads/pending/") ? normalizedKey.split('/').pop() : undefined;
	return fileName ? `uploads/${workspaceId}/workspace/${fileName}` : key;
};

/**
 * Returns true when a workspace asset exists at its pending key or at the workspace key it moves to.
 * @param {string} key Uploads-bucket object key
 * @param {string} workspaceId Workspace the asset belongs to
 */
export const isWorkspaceAssetAvailable = async (key: string, workspaceId: string): Promise<boolean> => {
	if (await headUploadObject(key)) return true;
	const targetKey = toWorkspaceAssetKey(key, workspaceId);
	return targetKey !== key && Boolean(await headUploadObject(targetKey));
};

export const movePendingWorkspaceAssetToWorkspace = async (
	key: string,
	workspaceId: string,
): Promise<string> => {
	const normalizedKey = normalizeKey(key);
	const targetKey = toWorkspaceAssetKey(key, workspaceId);
	if (!normalizedKey || targetKey === key) return key;

	try {
		await client.send(
			new CopyObjectCommand({
				Bucket: uploadsBucket,
				CopySource: buildCopySource(uploadsBucket, normalizedKey),
				Key: targetKey,
			}),
		);
	} catch (error) {
		const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
		if ((status !== 403 && status !== 404) || !(await headUploadObject(targetKey))) throw error;
	}

	await deleteObjectByKey(normalizedKey);

	return targetKey;
};

type UploadObjectInput = {
	key: string;
	body: Uint8Array | Buffer;
	contentType: string;
};

export const uploadExportObjectByKey = async ({ key, body, contentType }: UploadObjectInput): Promise<void> => {
	await client.send(
		new PutObjectCommand({
			Bucket: exportsBucket,
			Key: key,
			Body: body,
			ContentType: contentType,
		}),
	);
};

export const streamExportObjectToKey = async ({ key, body, contentType }: { key: string; body: Readable; contentType: string }): Promise<void> => {
	await new Upload({ client, params: { Bucket: exportsBucket, Key: key, Body: body, ContentType: contentType } }).done();
};

export const getExportObjectStream = async (key: string): Promise<Readable> => {
	const object = await client.send(new GetObjectCommand({ Bucket: exportsBucket, Key: key }));
	if (!object.Body) throw new Error("Export object has no body");
	return object.Body as Readable;
};

const deleteObjects = async (bucket: string, keys: string[]): Promise<void> => {
	for (let index = 0; index < keys.length; index += 1000) {
		const result = await client.send(new DeleteObjectsCommand({
			Bucket: bucket,
			Delete: { Objects: keys.slice(index, index + 1000).map((Key) => ({ Key })), Quiet: true },
		}));
		if (result.Errors?.length) throw new Error("Could not remove all files");
	}
};

export const deleteExportObjects = async (keys: string[]): Promise<void> => deleteObjects(exportsBucket, keys);

export const deleteUploadObjects = async (keys: string[]): Promise<void> => deleteObjects(uploadsBucket, keys);

export const listWorkspaceObjects = async (prefix: string, bucket: "uploads" | "exports") => {
	const objects: Array<{ key: string; size: number; etag?: string }> = [];
	let token: string | undefined;
	do {
		const page = await client.send(new ListObjectsV2Command({ Bucket: bucket === "uploads" ? uploadsBucket : exportsBucket, Prefix: prefix, ContinuationToken: token }));
		for (const item of page.Contents ?? []) {
			if (item.Key && !item.Key.endsWith("/")) objects.push({ key: item.Key, size: item.Size ?? 0, etag: item.ETag });
		}
		token = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (token);
	return objects;
};

export const getUploadObjectStream = async (key: string, etag?: string): Promise<Readable> => {
	const object = await client.send(new GetObjectCommand({ Bucket: uploadsBucket, Key: key, IfMatch: etag }));
	if (!object.Body) throw new Error("Upload object has no body");
	return object.Body as Readable;
};

const buildAttachmentDisposition = (fileName: string): string => {
	const sanitized = fileName.replace(/[\r\n"]/g, "_").trim();
	const safeFileName = sanitized || "export";
	const encoded = encodeURIComponent(safeFileName);

	return `attachment; filename="${safeFileName}"; filename*=UTF-8''${encoded}`;
};

const normalizePresignedUrlTtl = (ttlSeconds?: number): number => {
	const requestedTtl = typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds)
		? Math.floor(ttlSeconds)
		: VIEW_URL_EXPIRES_IN_SECONDS;

	return Math.max(1, Math.min(requestedTtl, VIEW_URL_EXPIRES_IN_SECONDS));
};

export const createExportPresignedGetUrl = async (
	key: string,
	fileName?: string,
	ttlSeconds?: number,
): Promise<string> => {
	const command = new GetObjectCommand({
		Bucket: exportsBucket,
		Key: key,
		...(fileName ? { ResponseContentDisposition: buildAttachmentDisposition(fileName) } : {}),
	});

	const url = await getSignedUrl(client, command, { expiresIn: normalizePresignedUrlTtl(ttlSeconds) });

	return url;
};

export const createStandardSymbolPresignedGetUrl = async (key: string): Promise<string> => {
	if (!standardSymbolsBucket) {
		throw new Error("Missing required environment variable: STANDARD_SYMBOLS_BUCKET");
	}

	const command = new GetObjectCommand({
		Bucket: standardSymbolsBucket,
		Key: key,
	});

	return getSignedUrl(client, command, { expiresIn: VIEW_URL_EXPIRES_IN_SECONDS });
};

export type DocumentationFilePresignedUrl = {
	url: string;
	expiresAt: string;
};

export const createDocumentationFilePresignedGetUrl = async (
	key: string,
): Promise<DocumentationFilePresignedUrl> => {
	if (!documentationFilesBucket) {
		throw new Error("Missing required environment variable: DOCUMENTATION_FILES_BUCKET");
	}

	const command = new GetObjectCommand({
		Bucket: documentationFilesBucket,
		Key: key,
	});

	const expiresIn = DOCS_FILE_URL_EXPIRES_IN_SECONDS;
	const url = await getSignedUrl(client, command, { expiresIn });
	const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

	return { url, expiresAt };
};

export const createPresignedGetUrlMap = async (
	keys: string[],
	signingOptions: TenantUploadSigningOptions,
): Promise<Map<string, string>> => {
	const uniqueKeys = [...new Set(keys.map(normalizeKey).filter((key): key is string => Boolean(key)))];
	const signedUrlMap = new Map<string, string>();
	let failedCount = 0;
	let firstError: unknown;

	for (let i = 0; i < uniqueKeys.length; i += SIGNING_CONCURRENCY) {
		const keyChunk = uniqueKeys.slice(i, i + SIGNING_CONCURRENCY);
		const chunkResults = await Promise.all(
			keyChunk.map(async (key) => {
				try {
					const url = await signUploadGetUrl(key, signingOptions);
					return { key, url };
				} catch (error) {
					failedCount += 1;
					if (firstError === undefined) firstError = error;
					return null;
				}
			}),
		);

		for (const result of chunkResults) {
			if (!result) continue;
			const { key, url } = result;
			signedUrlMap.set(key, url);
		}
	}

	if (failedCount > 0) {
		logWarn("Failed to sign some private upload image URLs", {
			operation: "presign_get_upload_map",
			requested: uniqueKeys.length,
			failed: failedCount,
			...safeSigningErrorDetails(firstError),
		});
	}

	return signedUrlMap;
};

export const createStandardSymbolPresignedGetUrlMap = async (keys: string[]): Promise<Map<string, string>> => {
	const uniqueKeys = [...new Set(keys.map(normalizeKey).filter((key): key is string => Boolean(key)))];
	const signedUrlMap = new Map<string, string>();
	let failedCount = 0;
	let firstError: unknown;

	for (let i = 0; i < uniqueKeys.length; i += SIGNING_CONCURRENCY) {
		const keyChunk = uniqueKeys.slice(i, i + SIGNING_CONCURRENCY);
		const chunkResults = await Promise.all(
			keyChunk.map(async (key) => {
				try {
					const url = await createStandardSymbolPresignedGetUrl(key);
					return { key, url };
				} catch (error) {
					failedCount += 1;
					if (firstError === undefined) firstError = error;
					return null;
				}
			}),
		);

		for (const result of chunkResults) {
			if (!result) continue;
			signedUrlMap.set(result.key, result.url);
		}
	}

	if (failedCount > 0) {
		logWarn("Failed to sign some standard symbol image URLs", {
			operation: "presign_get_standard_symbol_map",
			requested: uniqueKeys.length,
			failed: failedCount,
			...safeSigningErrorDetails(firstError),
		});
	}

	return signedUrlMap;
};

type EnrichItemsWithSignedUrlParams<T> = {
	items: T[];
	getKey: (item: T) => string | undefined | null;
	setSignedUrl: (item: T, signedUrl: string) => T;
	signingOptions: TenantUploadSigningOptions;
};

export const enrichItemsWithSignedUrls = async <T>({
	items,
	getKey,
	setSignedUrl,
	signingOptions,
}: EnrichItemsWithSignedUrlParams<T>): Promise<T[]> => {
	if (!items.length) return items;

	const keys = items
		.map((item) => normalizeKey(getKey(item)))
		.filter((key): key is string => Boolean(key));

	if (!keys.length) return items;

	const signedUrlMap = await createPresignedGetUrlMap(keys, signingOptions);

	return items.map((item) => {
		const key = normalizeKey(getKey(item));
		if (!key) return item;

		const signedUrl = signedUrlMap.get(key);
		if (!signedUrl) return item;

		return setSignedUrl(item, signedUrl);
	});
};

type UserAvatarShape = {
	profileAvatar?: string;
};

type WorkspaceLogoShape = {
	logo?: string;
};

type ProjectImageShape = {
	image?: string;
};

type DepartmentImageShape = {
	image?: string;
};

const extractS3AssetKey = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (!trimmed.startsWith("uploads/")) return undefined;
	return trimmed;
};

const decodeUriSafe = (value: string): string => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

const extractUploadsKeyFromText = (value: string): string | undefined => {
	const decodedValue = decodeUriSafe(value.trim());
	const normalizedValue = decodedValue.replace(/\\/g, "/");
	const uploadsIndex = normalizedValue.indexOf("uploads/");
	if (uploadsIndex === -1) return undefined;

	const keyCandidate = normalizedValue
		.slice(uploadsIndex)
		.split("?")[0]
		.split("#")[0]
		.trim();

	if (!keyCandidate.startsWith("uploads/")) return undefined;
	return keyCandidate.length > "uploads/".length ? keyCandidate : undefined;
};

export const normalizePersistedAssetReference = (
	value: unknown,
	fallback = "",
): string => {
	if (typeof value !== "string") return fallback;

	const trimmed = value.trim();
	if (!trimmed) return "";

	const directKey = extractS3AssetKey(trimmed);
	if (directKey) return directKey;

	try {
		const parsedUrl = new URL(trimmed);
		const keyFromPath = extractUploadsKeyFromText(parsedUrl.pathname);
		if (keyFromPath) return keyFromPath;
	} catch {
		// Not a valid URL; continue with raw value parsing.
	}

	const keyFromRawText = extractUploadsKeyFromText(trimmed);
	if (keyFromRawText) return keyFromRawText;

	return trimmed;
};

export const toPersistedUploadKey = (value: unknown): string | undefined => {
	if (value === undefined) return undefined;
	const reference = normalizePersistedAssetReference(value);
	return reference.startsWith("uploads/") ? reference : "";
};

export const withPersistedUploadKeys = <T extends object>(item: T, fields: readonly string[]): T => {
	const source = item as Record<string, unknown>;
	const sanitized = { ...source };
	for (const field of fields) {
		if (field in source) sanitized[field] = toPersistedUploadKey(source[field]);
	}
	return sanitized as T;
};

export const enrichUsersWithProfileAvatarUrls = async <T extends UserAvatarShape>(
	users: T[],
	signingOptions: TenantUploadSigningOptions,
): Promise<T[]> => {
	return enrichItemsWithSignedUrls({
		items: users,
		signingOptions,
		getKey: (item) => extractS3AssetKey(item.profileAvatar),
		setSignedUrl: (item, signedUrl) => ({
			...item,
			profileAvatar: signedUrl,
		}),
	});
};

export const enrichWorkspaceWithLogoUrl = async <T extends WorkspaceLogoShape>(
	workspace: T | null,
	signingOptions: TenantUploadSigningOptions,
): Promise<T | null> => {
	if (!workspace) return workspace;

	const [workspaceWithSignedLogo] = await enrichItemsWithSignedUrls({
		items: [workspace],
		signingOptions,
		getKey: (item) => extractS3AssetKey(item.logo),
		setSignedUrl: (item, signedUrl) => ({
			...item,
			logo: signedUrl,
		}),
	});

	return workspaceWithSignedLogo ?? workspace;
};

export const enrichProjectsWithImageUrls = async <T extends ProjectImageShape>(
	projects: T[],
	signingOptions: TenantUploadSigningOptions,
): Promise<T[]> => {
	return enrichItemsWithSignedUrls({
		items: projects,
		signingOptions,
		getKey: (item) => extractS3AssetKey(item.image),
		setSignedUrl: (item, signedUrl) => ({
			...item,
			image: signedUrl,
		}),
	});
};

export const enrichDepartmentsWithImageUrls = async <T extends DepartmentImageShape>(
	departments: T[],
	signingOptions: TenantUploadSigningOptions,
): Promise<T[]> => {
	return enrichItemsWithSignedUrls({
		items: departments,
		signingOptions,
		getKey: (item) => extractS3AssetKey(item.image),
		setSignedUrl: (item, signedUrl) => ({
			...item,
			image: signedUrl,
		}),
	});
};
