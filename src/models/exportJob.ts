import { ObjectId } from 'mongodb';
import type { PersistedReportExportRequest } from '../types/reports';
import type { AuditLogExportFilters } from './auditLogV2';

export const EXPORT_JOB_COLLECTION = 'exportJobs';

export const EXPORT_JOB_FORMATS = ['pdf', 'excel', 'csv', 'zip'] as const;
export type ExportJobFormat = typeof EXPORT_JOB_FORMATS[number];

export const EXPORT_JOB_STATUSES = ['queued', 'processing', 'completed', 'failed'] as const;
export type ExportJobStatus = typeof EXPORT_JOB_STATUSES[number];

export const EXPORT_JOB_TARGETS = [
	'product',
	'product_specifications',
	'operational_parameters',
	'report',
	'audit_log',
	'workspace',
] as const;
export type ExportJobTarget = typeof EXPORT_JOB_TARGETS[number];

export const WORKSPACE_EXPORT_STAGES = ['departments', 'projects', 'products', 'audit_log', 'uploads', 'archive'] as const;
export type WorkspaceExportStage = typeof WORKSPACE_EXPORT_STAGES[number];

export type WorkspaceArchive = {
	s3Key: string;
	fileName: string;
	manifestKey?: string;
	start: number;
};

export type WorkspaceExportState = {
	cursor: string;
	pendingFrom?: string;
	leaseUntil?: Date;
	notificationPending?: boolean;
	stage: WorkspaceExportStage;
	processed: number;
	total: number;
	productsTotal: number;
	parts: Array<{ key: string; path: string }>;
	archives?: WorkspaceArchive[];
	warnings?: string[];
	requestedBy: 'workspace_admin' | 'platform_admin';
	notifyEmail?: string;
};

export type ExportJob = {
	_id?: ObjectId;
	target: ExportJobTarget;
	targetId?: ObjectId;
	workspaceId: ObjectId;
	requestedBySub: string;
	requestedByUserId?: ObjectId;
	format: ExportJobFormat;
	reportParams?: PersistedReportExportRequest;
	auditLogFilters?: AuditLogExportFilters;
	workspaceExport?: WorkspaceExportState;
	activeWorkspaceExport?: true;
	status: ExportJobStatus;
	attempts: number;
	fileName?: string;
	contentType?: string;
	s3Key?: string;
	errorMessage?: string;
	createdAt: Date;
	updatedAt: Date;
	startedAt?: Date;
	completedAt?: Date;
	failedAt?: Date;
	expiresAt: Date;
};

export type ExportJobDocument = ExportJob & { _id: ObjectId };
