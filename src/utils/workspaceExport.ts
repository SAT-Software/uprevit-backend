import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { json } from 'node:stream/consumers';
import archiver from 'archiver';
import { MongoServerError, ObjectId } from 'mongodb';
import { PDFDocument } from 'pdf-lib';
import type { Department } from '../models/department';
import {
	EXPORT_JOB_COLLECTION,
	type ExportJob,
	type ExportJobDocument,
	type WorkspaceArchive,
	type WorkspaceExportStage,
	type WorkspaceExportState,
} from '../models/exportJob';
import type { Product } from '../models/product';
import type { Project } from '../models/project';
import type { SourceFile } from '../models/sourceFiles';
import type { Workspace } from '../models/workspace';
import { streamAuditLogCsv } from './auditLogExport';
import { getDb } from './db';
import { getDeletedSourceFileKeys } from './deletedSourceFiles';
import { sendEmail } from './email';
import { generateTableExcelExport } from './exportExcel';
import { getExportWorkspaceName } from './exportFormatting';
import { createQueuedExportJob, markExportJobCompleted, markExportJobFailed } from './exportJobs';
import { generateProductPDFExport, generateTablePDFExport, type ExportTable } from './exportPDF';
import { enqueueExportJobMessage } from './exportQueue';
import { logError, logInfo, logWarn } from './logger';
import { generateReportsExcelExport } from './reports/exportReportsExcel';
import {
	createExportPresignedGetUrl,
	deleteExportObjects,
	getExportObjectStream,
	getUploadObjectStream,
	listWorkspaceObjects,
	streamExportObjectToKey,
	uploadExportObjectByKey,
} from './s3-storage';

const EXPORTS_PREFIX = (process.env.EXPORTS_PREFIX || 'exports').replace(/^\/+|\/+$/g, '');
const PRODUCT_BATCH_SIZE = 50;
const STEP_LEASE_MS = 16 * 60 * 1000;
const STALE_WORKSPACE_EXPORT_MS = 2 * 60 * 60 * 1000;
const PROGRESS_EVERY = 25;
const ARCHIVE_UPLOAD_BYTES = 5 * 1024 ** 3;
const ARCHIVE_UPLOAD_COUNT = 1000;
const OVERSIZED_UPLOAD = 'An individual upload exceeds the 10 GB automatic export limit. Contact support for help exporting this workspace.';
const DOWNLOAD_URL_TTL_SECONDS = 15 * 60;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export class WorkspaceExportConflict extends Error {}

type Part = { key: string; path: string };
type StepResult = { next: string; stage?: WorkspaceExportStage; processed?: number; total?: number; parts?: Part[]; warnings?: string[]; archives?: WorkspaceArchive[] };
type UploadEntry = Part & { etag?: string };
export class OversizedWorkspaceUpload extends Error {}

const jobs = async () => (await getDb()).collection<ExportJob>(EXPORT_JOB_COLLECTION);
const latestProducts = (workspaceId: ObjectId) => ({ workspace_id: workspaceId, is_latest: true });
const jobPrefix = (job: ExportJobDocument) => `${EXPORTS_PREFIX}/workspace/${job.workspaceId.toString()}/${job._id.toString()}`;
const safeName = (value: string) => value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'Workspace';
const pad = (value: number) => String(value).padStart(4, '0');

const writePart = async (job: ExportJobDocument, path: string, body: Buffer, contentType: string): Promise<Part> => {
	const key = `${jobPrefix(job)}/parts/${path}`;
	await uploadExportObjectByKey({ key, body, contentType });
	return { key, path };
};

const writeTable = async (job: ExportJobDocument, folder: string, table: ExportTable): Promise<Part[]> => {
	const workspaceName = await getExportWorkspaceName(job.workspaceId);
	return Promise.all([
		writePart(job, `${folder}/${table.title}.pdf`, await generateTablePDFExport(table, workspaceName), 'application/pdf'),
		writePart(job, `${folder}/${table.title}.xlsx`, await generateTableExcelExport(table), XLSX),
	]);
};

const countBy = async (workspaceId: ObjectId, field: 'department_id' | 'project_id') => {
	const db = await getDb();
	const groups = await db.collection<Product>('products')
		.aggregate<{ _id: ObjectId | null; count: number }>([{ $match: latestProducts(workspaceId) }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }])
		.toArray();
	return new Map(groups.map((group) => [String(group._id), group.count]));
};

const exportDepartments = async (job: ExportJobDocument): Promise<StepResult> => {
	const db = await getDb();
	const [departments, projects, products] = await Promise.all([
		db.collection<Department>('departments').find({ workspace_id: job.workspaceId }).sort({ department_name: 1 }).toArray(),
		db.collection<Project>('projects').find({ workspace_id: job.workspaceId }, { projection: { department_id: 1 } }).toArray(),
		countBy(job.workspaceId, 'department_id'),
	]);
	const parts = await writeTable(job, 'departments', {
		title: 'Departments',
		headers: ['Name', 'Description', 'Manager', 'Members', 'Projects', 'Products', 'Status'],
		rows: departments.map((department) => [
			department.department_name,
			department.department_description ?? '',
			department.manager ?? '',
			department.users?.length ?? 0,
			projects.filter((project) => project.department_id?.equals(department._id!)).length,
			products.get(String(department._id)) ?? 0,
			department.isArchived ? 'Archived' : 'Active',
		]),
	});
	return { next: 'projects', stage: 'projects', parts };
};

const exportProjects = async (job: ExportJobDocument): Promise<StepResult> => {
	const db = await getDb();
	const [projects, departments, products] = await Promise.all([
		db.collection<Project>('projects').find({ workspace_id: job.workspaceId }).sort({ project_name: 1 }).toArray(),
		db.collection<Department>('departments').find({ workspace_id: job.workspaceId }, { projection: { department_name: 1 } }).toArray(),
		countBy(job.workspaceId, 'project_id'),
	]);
	const departmentNames = new Map(departments.map((department) => [String(department._id), department.department_name]));
	const parts = await writeTable(job, 'projects', {
		title: 'Projects',
		headers: ['Name', 'Number', 'Department', 'Description', 'Manager', 'Members', 'Products', 'Status'],
		rows: projects.map((project) => [
			project.project_name,
			project.project_number ?? '',
			departmentNames.get(String(project.department_id)) ?? '',
			project.project_description ?? '',
			project.project_manager ?? '',
			project.users?.length ?? 0,
			products.get(String(project._id)) ?? 0,
			project.isArchived ? 'Archived' : 'Active',
		]),
	});
	return { next: 'products:', stage: 'products', processed: 0, total: job.workspaceExport!.productsTotal, parts };
};

const exportProductBatch = async (job: ExportJobDocument, afterId: string): Promise<StepResult> => {
	const db = await getDb();
	const products = await db.collection<Product>('products')
		.find({ ...latestProducts(job.workspaceId), ...(afterId ? { _id: { $gt: new ObjectId(afterId) } } : {}) })
		.sort({ _id: 1 })
		.limit(PRODUCT_BATCH_SIZE)
		.toArray();
	if (!products.length) return { next: 'audit_log', stage: 'audit_log', processed: 0, total: 0 };

	const state = job.workspaceExport!;
	const workspaceName = await getExportWorkspaceName(job.workspaceId);
	const merged = await PDFDocument.create();
	const warnings: string[] = [];
	for (const product of products) {
		const pdf = await generateProductPDFExport(product, workspaceName);
		if (!pdf) {
			warnings.push(`Product ${product.product_plan_number || product._id.toString()} (${product.product_name}) could not be exported as PDF.`);
			continue;
		}
		const source = await PDFDocument.load(pdf);
		(await merged.copyPages(source, source.getPageIndices())).forEach((page) => merged.addPage(page));
	}
	const excel = await generateReportsExcelExport(products, { workspaceName });
	if (!excel) throw new Error('Failed to generate products workbook');

	const first = state.processed + 1;
	const name = `products/Products_${pad(first)}-${pad(state.processed + products.length)}`;
	const parts = [await writePart(job, `${name}.xlsx`, excel, XLSX)];
	if (merged.getPageCount()) parts.push(await writePart(job, `${name}.pdf`, Buffer.from(await merged.save()), 'application/pdf'));

	const processed = state.processed + products.length;
	return {
		next: `products:${products[products.length - 1]._id.toString()}`,
		stage: 'products',
		processed,
		total: Math.max(state.productsTotal, processed),
		parts,
		warnings,
	};
};

const exportAuditLog = async (job: ExportJobDocument): Promise<StepResult> => {
	const path = `audit-log/Audit_Log_${job.createdAt.toISOString().slice(0, 10)}.csv`;
	const key = `${jobPrefix(job)}/parts/${path}`;
	await streamExportObjectToKey({ key, body: Readable.from(streamAuditLogCsv(job.workspaceId)), contentType: 'text/csv; charset=utf-8' });
	const part = { key, path };
	return { next: 'plan', stage: 'uploads', processed: 0, total: 0, parts: [part] };
};

const safeZipPath = (path: string) => path.split('/').map((segment) => (/^\.*$/.test(segment.trim()) ? '_' : segment)).join('/');

const uniquePath = (used: Set<string>, path: string): string => {
	let candidate = safeZipPath(path);
	for (let copy = 2; used.has(candidate.toLowerCase()); copy += 1) {
		candidate = safeZipPath(path).replace(/(\.[^./]+)?$/, (extension) => ` (${copy})${extension}`);
	}
	used.add(candidate.toLowerCase());
	return candidate;
};

const uploadPaths = async (workspaceId: ObjectId, keys: string[]): Promise<Map<string, string>> => {
	const db = await getDb();
	const entries = await db.collection<SourceFile>('sourceFiles')
		.find({ workspace_id: workspaceId }, { projection: { name: 1, type: 1, parentId: 1, key: 1 } })
		.toArray();
	const byId = new Map(entries.map((entry) => [entry._id.toString(), entry]));
	const folderPath = (entry: SourceFile, depth = 0): string => {
		const parent = entry.parentId ? byId.get(entry.parentId.toString()) : undefined;
		const segment = entry.name.replace(/[\\/]+/g, '_');
		return parent && depth < 50 ? `${folderPath(parent, depth + 1)}/${segment}` : segment;
	};
	const named = new Map(entries.flatMap((entry) => (entry.type === 'file' && entry.key ? [[entry.key, folderPath(entry)] as const] : [])));
	const root = `uploads/${workspaceId.toString()}/`;
	const used = new Set<string>();
	return new Map(keys.map((key) => {
		const path = named.has(key) ? `uploads/source-files/${named.get(key)}` : `uploads/${key.slice(root.length).replace(/\\/g, '_')}`;
		return [key, uniquePath(used, path)];
	}));
};

const updateProgress = async (job: ExportJobDocument, stage: WorkspaceExportStage, processed: number, total: number) => {
	await (await jobs()).updateOne(
		{ _id: job._id, 'workspaceExport.cursor': job.workspaceExport!.cursor },
		{ $set: { 'workspaceExport.stage': stage, 'workspaceExport.processed': processed, 'workspaceExport.total': total, updatedAt: new Date() } },
	);
};

const notifyReady = async (job: ExportJobDocument, expiresAt: Date) => {
	const state = job.workspaceExport!;
	if (!state.notifyEmail) return;
	const workspaceName = await getExportWorkspaceName(job.workspaceId);
	const link = state.requestedBy === 'platform_admin'
		? `/platform-admin/workspaces/${job.workspaceId.toString()}?tab=offboarding`
		: '/settings?tab=workspace';
	await sendEmail({
		to: state.notifyEmail,
		subject: `Workspace export ready: ${workspaceName}`,
		title: 'Your workspace export is ready',
		body: `The full export of ${workspaceName} is ready to download in Uprevit. The download expires on ${expiresAt.toUTCString()}.`,
		link,
	});
};

const markDelivered = async (job: ExportJobDocument) => {
	const db = await getDb();
	await db.collection<Workspace>('workspaces').updateOne(
		{
			_id: job.workspaceId, deletionJobId: { $exists: false }, endedAt: { $lte: new Date() },
			'offboarding.exportStatus': 'requested', 'offboarding.exportJobId': job._id,
		},
		{
			$set: { 'offboarding.exportStatus': 'delivered', 'offboarding.revision': new ObjectId() },
			$unset: { 'offboarding.exportJobId': '' },
		},
	);
};

const planArchives = async (job: ExportJobDocument): Promise<StepResult> => {
	const deletedKeys = await getDeletedSourceFileKeys(job.workspaceId);
	const uploads = (await listWorkspaceObjects(`uploads/${job.workspaceId}/`, 'uploads')).filter(({ key }) => !deletedKeys.has(key));
	if (uploads.some(({ size }) => size > 2 * ARCHIVE_UPLOAD_BYTES)) throw new OversizedWorkspaceUpload(OVERSIZED_UPLOAD);
	const paths = await uploadPaths(job.workspaceId, uploads.map(({ key }) => key));
	const workspaceName = await getExportWorkspaceName(job.workspaceId);
	const base = `${safeName(workspaceName)}_Export_${job.createdAt.toISOString().slice(0, 10)}`;
	const groups: UploadEntry[][] = [[]];
	let bytes = 0;
	for (const { key, size, etag } of uploads) {
		const current = groups[groups.length - 1];
		if (current.length >= ARCHIVE_UPLOAD_COUNT || bytes + size > ARCHIVE_UPLOAD_BYTES) {
			groups.push([]);
			bytes = 0;
		}
		groups[groups.length - 1].push({ key, path: paths.get(key)!, etag });
		bytes += size;
	}
	if (groups.length > 1 && groups[0].length) groups.unshift([]);
	const archives: WorkspaceArchive[] = [];
	let start = 0;
	for (const [index, group] of groups.entries()) {
		const suffix = groups.length === 1 ? '' : index === 0 ? '_Reports' : `_Uploads_${pad(index)}`;
		const fileName = `${base}${suffix}.zip`;
		const archive: WorkspaceArchive = { fileName, s3Key: `${jobPrefix(job)}/${fileName}`, start };
		if (group.length) {
			archive.manifestKey = `${jobPrefix(job)}/parts/uploads-${index}.json`;
			await uploadExportObjectByKey({ key: archive.manifestKey, body: Buffer.from(JSON.stringify(group)), contentType: 'application/json' });
		}
		archives.push(archive);
		start += group.length;
	}
	return { next: 'archive:0', archives, total: uploads.length, processed: 0, stage: 'uploads' };
};

const openUpload = async ({ key, etag }: UploadEntry): Promise<Readable | null> => {
	try {
		return await getUploadObjectStream(key, etag);
	} catch (error) {
		const current = (await listWorkspaceObjects(key, 'uploads')).find((object) => object.key === key);
		if (!current) return null;
		if (current.etag === etag) throw error;
		return getUploadObjectStream(key, current.etag);
	}
};

const buildArchive = async (job: ExportJobDocument, index: number): Promise<StepResult> => {
	const state = job.workspaceExport!;
	const archives = state.archives!;
	const { s3Key, manifestKey, start } = archives[index];
	const uploads = manifestKey ? await json(await getExportObjectStream(manifestKey)) as UploadEntry[] : [];
	const deletedKeys = await getDeletedSourceFileKeys(job.workspaceId);
	const warnings: string[] = [];

	const archive = archiver('zip', { zlib: { level: 6 } });
	const body = archive.pipe(new PassThrough());
	archive.on('error', (error) => body.destroy(error));
	const uploaded = streamExportObjectToKey({ key: s3Key, body, contentType: 'application/zip' });
	uploaded.catch(() => archive.abort());
	const add = async (source: Readable | Buffer, name: string, store = false) => {
		const added = once(archive, 'entry');
		if (!Buffer.isBuffer(source)) source.once('error', (error) => body.destroy(error));
		archive.append(source, { name, store });
		await Promise.race([added, uploaded]);
	};

	try {
		if (index === 0) {
			for (const part of state.parts) await add(await getExportObjectStream(part.key), part.path);
		}
		for (const [position, upload] of uploads.entries()) {
			if (!upload.key.startsWith(`uploads/${job.workspaceId}/`)) throw new Error('Invalid workspace upload');
			const source = deletedKeys.has(upload.key) ? null : await openUpload(upload);
			if (source) await add(source, upload.path, true);
			else warnings.push(`${upload.path} was deleted while the export was running.`);
			if ((position + 1) % PROGRESS_EVERY === 0) await updateProgress(job, 'uploads', start + position + 1, state.total);
		}
		const notes = [...(index === 0 ? state.warnings ?? [] : []), ...warnings];
		if (notes.length) await add(Buffer.from(`${notes.join('\n')}\n`), 'export-notes.txt');
		await archive.finalize();
		await uploaded;
	} catch (error) {
		archive.abort();
		body.destroy(error as Error);
		await uploaded.catch(() => undefined);
		throw error;
	}
	const last = index === archives.length - 1;
	return { next: last ? 'deliver' : `archive:${index + 1}`, stage: last ? 'archive' : 'uploads', processed: start + uploads.length, warnings };
};

export const cleanWorkspaceExport = async (job: ExportJobDocument) => {
	const prefix = `${jobPrefix(job)}/${job.status === 'completed' ? 'parts/' : ''}`;
	try {
		const objects = await listWorkspaceObjects(prefix, 'exports');
		await deleteExportObjects(objects.map(({ key }) => key));
	} catch (error) {
		logWarn('Failed to clean up workspace export parts', { jobId: job._id.toString(), error: String(error) });
	}
};

const deliverArchive = async (job: ExportJobDocument) => {
	if (!job.s3Key || !job.fileName) throw new Error('Missing workspace archive');
	if (job.status !== 'completed') {
		const completed = await markExportJobCompleted({
			jobId: job._id, workspaceId: job.workspaceId, s3Key: job.s3Key, fileName: job.fileName,
			contentType: 'application/zip',
		});
		if (!completed) return;
		job = completed;
	}
	const downloadable = job.expiresAt.getTime() - Date.now() >= 1000;
	if (downloadable && job.workspaceExport?.requestedBy === 'platform_admin') await markDelivered(job);
	await cleanWorkspaceExport(job);
	if (downloadable) await notifyReady(job, job.expiresAt);
	await (await jobs()).updateOne({ _id: job._id }, { $unset: { 'workspaceExport.notificationPending': '', 'workspaceExport.leaseUntil': '' } });
	logInfo('Workspace export completed', { jobId: job._id.toString() });
};

const runStep = (job: ExportJobDocument, cursor: string): Promise<StepResult> => {
	if (cursor === 'departments') return exportDepartments(job);
	if (cursor === 'projects') return exportProjects(job);
	if (cursor.startsWith('products:')) return exportProductBatch(job, cursor.slice('products:'.length));
	if (cursor === 'audit_log') return exportAuditLog(job);
	if (cursor === 'plan' || cursor === 'archive') return planArchives(job);
	if (cursor.startsWith('archive:')) return buildArchive(job, Number(cursor.slice('archive:'.length)));
	throw new Error(`Unknown workspace export step: ${cursor}`);
};

/**
 * Runs one step of a chunked workspace export and queues the next step.
 * @param {ObjectId} jobId Workspace export job id
 * @param {string | undefined} cursor Step the queue message was sent for
 */
export const processWorkspaceExportStep = async (jobId: ObjectId, cursor: string | undefined): Promise<void> => {
	if (!cursor) return;
	const collection = await jobs();
	const now = new Date();
	const leaseUntil = new Date(now.getTime() + STEP_LEASE_MS);
	const job = await collection.findOneAndUpdate(
		{
			_id: jobId, target: 'workspace', 'workspaceExport.cursor': cursor,
			$or: [{ 'workspaceExport.leaseUntil': { $exists: false } }, { 'workspaceExport.leaseUntil': { $lte: now } }],
			...(cursor === 'deliver' ? { 'workspaceExport.notificationPending': true, status: { $in: ['processing', 'completed'] } } : { status: { $in: ['queued', 'processing'] } }),
		},
		{
			$set: { 'workspaceExport.leaseUntil': leaseUntil, updatedAt: now, ...(cursor === 'departments' ? { status: 'processing', startedAt: now } : {}) },
			$unset: { 'workspaceExport.pendingFrom': '' },
			...(cursor === 'departments' ? { $inc: { attempts: 1 } } : {}),
		},
		{ returnDocument: 'after' },
	);
	if (!job) {
		const pending = await collection.findOne({ _id: jobId, status: 'processing', 'workspaceExport.pendingFrom': cursor });
		if (pending) await queueNextStep(pending, cursor);
		return;
	}
	try {
		if (cursor === 'deliver') return await deliverArchive(job);
		const result = await runStep(job, cursor);
		await advanceStep(job, cursor, result);
	} catch (error) {
		await collection.updateOne({ _id: jobId, 'workspaceExport.leaseUntil': leaseUntil, 'workspaceExport.cursor': cursor }, { $unset: { 'workspaceExport.leaseUntil': '' } });
		throw error;
	}
};

const advanceStep = async (job: ExportJobDocument, cursor: string, result: StepResult) => {
	const collection = await jobs();
	const advanced = await collection.findOneAndUpdate(
		{ _id: job._id, status: 'processing', 'workspaceExport.cursor': cursor, 'workspaceExport.leaseUntil': job.workspaceExport!.leaseUntil },
		{
			$set: {
				'workspaceExport.cursor': result.next,
				'workspaceExport.pendingFrom': cursor,
				...(result.archives ? { 'workspaceExport.archives': result.archives, fileName: result.archives[0].fileName, s3Key: result.archives[0].s3Key } : {}),
				...(result.next === 'deliver' ? { 'workspaceExport.notificationPending': true } : {}),
				...(result.stage ? { 'workspaceExport.stage': result.stage } : {}),
				...(result.processed !== undefined ? { 'workspaceExport.processed': result.processed } : {}),
				...(result.total !== undefined ? { 'workspaceExport.total': result.total } : {}),
				updatedAt: new Date(),
			},
			$unset: { 'workspaceExport.leaseUntil': '' },
			$push: {
				'workspaceExport.parts': { $each: result.parts ?? [] },
				'workspaceExport.warnings': { $each: result.warnings ?? [] },
			},
		},
		{ returnDocument: 'after' },
	);
	if (advanced) await queueNextStep(advanced, cursor);
};

const queueNextStep = async (job: ExportJobDocument, previous: string) => {
	await enqueueExportJobMessage({
		schemaVersion: 1,
		jobId: job._id.toString(),
		target: 'workspace',
		workspaceId: job.workspaceId.toString(),
		requestedBySub: job.requestedBySub,
		...(job.requestedByUserId ? { requestedByUserId: job.requestedByUserId.toString() } : {}),
		format: 'zip',
		queuedAt: new Date().toISOString(),
		cursor: job.workspaceExport!.cursor,
	});
	await (await jobs()).updateOne(
		{ _id: job._id, 'workspaceExport.pendingFrom': previous },
		{ $unset: { 'workspaceExport.pendingFrom': '' } },
	).catch((error) => logError('Could not clear queued export handoff', error, { jobId: job._id.toString() }));
};

/**
 * Starts a full workspace export. Only one export per workspace can run at a time.
 * @param {object} input Workspace, requester and notification details
 * @return {Promise<ExportJobDocument>} The queued job
 */
export const startWorkspaceExport = async ({
	workspaceId,
	requestedBySub,
	requestedByUserId,
	requestedBy,
	notifyEmail,
}: {
	workspaceId: ObjectId;
	requestedBySub: string;
	requestedByUserId?: ObjectId;
	requestedBy: WorkspaceExportState['requestedBy'];
	notifyEmail?: string;
}): Promise<ExportJobDocument> => {
	const collection = await jobs();
	const staleBefore = new Date(Date.now() - STALE_WORKSPACE_EXPORT_MS);
	const stale = await collection.find({
		workspaceId, activeWorkspaceExport: true, updatedAt: { $lt: staleBefore },
	}, { projection: { _id: 1 } }).toArray();
	for (const { _id } of stale) await markExportJobFailed({ jobId: _id!, staleBefore, errorMessage: 'Export stopped responding' });

	const db = await getDb();
	const productsTotal = await db.collection<Product>('products').countDocuments(latestProducts(workspaceId));
	let job: ExportJobDocument;
	try {
		job = await createQueuedExportJob({
			target: 'workspace',
			workspaceId,
			requestedBySub,
			requestedByUserId,
			format: 'zip',
			workspaceExport: {
				cursor: 'departments', stage: 'departments', processed: 0, total: 0, productsTotal, parts: [], requestedBy,
				...(notifyEmail ? { notifyEmail } : {}),
			},
		});
	} catch (error) {
		if (error instanceof MongoServerError && error.code === 11000) throw new WorkspaceExportConflict('A workspace export is already in progress');
		throw error;
	}

	const workspaces = db.collection<Workspace>('workspaces');
	let previous: Workspace | null = null;
	try {
		if (requestedBy === 'platform_admin') {
			previous = await workspaces.findOneAndUpdate(
				{ _id: workspaceId, deletionJobId: { $exists: false }, endedAt: { $lte: new Date() } },
				{ $set: { 'offboarding.exportStatus': 'requested', 'offboarding.exportJobId': job._id, 'offboarding.revision': new ObjectId() } },
				{ returnDocument: 'before', projection: { offboarding: 1 } },
			);
			if (!previous) throw new WorkspaceExportConflict('Contract changed or deletion is in progress');
		}
		await enqueueExportJobMessage({
			schemaVersion: 1,
			jobId: job._id.toString(),
			target: 'workspace',
			workspaceId: workspaceId.toString(),
			requestedBySub,
			...(requestedByUserId ? { requestedByUserId: requestedByUserId.toString() } : {}),
			format: 'zip',
			queuedAt: job.createdAt.toISOString(),
			cursor: 'departments',
		});
	} catch (error) {
		const removed = await collection.deleteOne({ _id: job._id, status: 'queued' });
		if (previous && removed.deletedCount) {
			await workspaces.updateOne({ _id: workspaceId, 'offboarding.exportJobId': job._id }, {
				$set: { 'offboarding.exportStatus': previous.offboarding?.exportStatus ?? 'none', 'offboarding.revision': new ObjectId() },
				$unset: { 'offboarding.exportJobId': '' },
			});
		}
		throw error;
	}
	return job;
};

export type WorkspaceExportSummary = {
	jobId: string;
	status: ExportJob['status'];
	stage: WorkspaceExportStage;
	processed: number;
	total: number;
	productsTotal: number;
	requestedBy: WorkspaceExportState['requestedBy'];
	createdAt: string;
	completedAt?: string;
	expiresAt: string;
	fileName?: string;
	warnings: number;
	downloadUrl?: string;
	downloads?: Array<{ fileName: string; downloadUrl: string }>;
	errorMessage?: string;
};

/**
 * Returns the newest workspace export with a short-lived download link once it is ready.
 * @param {ObjectId} workspaceId Workspace id
 * @return {Promise<WorkspaceExportSummary | null>} Export summary, or null when none exists
 */
export const getLatestWorkspaceExport = async (
	workspaceId: ObjectId,
	{ withDownloads, requestedBy = 'workspace_admin' }: {
		withDownloads: boolean;
		requestedBy?: WorkspaceExportState['requestedBy'];
	},
): Promise<WorkspaceExportSummary | null> => {
	const job = await (await jobs()).find({ workspaceId, target: 'workspace' }).sort({ createdAt: -1 }).limit(1).next() as ExportJobDocument | null;
	const state = job?.workspaceExport;
	if (!job || !state) return null;
	if (state.requestedBy !== requestedBy && !job.activeWorkspaceExport) return null;
	const remainingSeconds = Math.floor((job.expiresAt.getTime() - Date.now()) / 1000);
	const downloadable = withDownloads && state.requestedBy === requestedBy && job.status === 'completed' && job.s3Key && remainingSeconds > 0;
	const stale = job.activeWorkspaceExport && job.updatedAt.getTime() < Date.now() - STALE_WORKSPACE_EXPORT_MS;
	const archives = state.archives ?? [{ s3Key: job.s3Key!, fileName: job.fileName! }];
	const downloads = downloadable ? await Promise.all(archives.map(async ({ s3Key, fileName }) => ({
		fileName, downloadUrl: await createExportPresignedGetUrl(s3Key, fileName, Math.min(remainingSeconds, DOWNLOAD_URL_TTL_SECONDS)),
	}))) : [];
	return {
		jobId: job._id.toString(),
		status: stale ? 'failed' : job.status,
		stage: state.stage,
		processed: state.processed,
		total: state.total,
		productsTotal: state.productsTotal,
		requestedBy: state.requestedBy,
		createdAt: job.createdAt.toISOString(),
		...(job.completedAt ? { completedAt: job.completedAt.toISOString() } : {}),
		expiresAt: job.expiresAt.toISOString(),
		...(job.fileName ? { fileName: job.fileName } : {}),
		warnings: state.warnings?.length ?? 0,
		...(downloads.length ? { downloads, downloadUrl: downloads[0].downloadUrl } : {}),
		...(job.errorMessage === OVERSIZED_UPLOAD ? { errorMessage: job.errorMessage } : {}),
	};
};
