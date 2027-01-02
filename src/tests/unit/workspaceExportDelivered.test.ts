import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/db', () => ({ getDb: jest.fn() }));
jest.mock('../../utils/exportJobs', () => ({
	createQueuedExportJob: jest.fn(),
	markExportJobCompleted: jest.fn(),
	markExportJobFailed: jest.fn(),
}));
jest.mock('../../utils/exportQueue', () => ({ enqueueExportJobMessage: jest.fn() }));
jest.mock('../../utils/email', () => ({ sendEmail: jest.fn() }));
jest.mock('../../utils/exportFormatting', () => ({ getExportWorkspaceName: jest.fn(async () => 'Acme') }));
jest.mock('../../utils/exportPDF', () => ({ generateProductPDFExport: jest.fn(), generateTablePDFExport: jest.fn() }));
jest.mock('../../utils/exportExcel', () => ({ generateTableExcelExport: jest.fn() }));
jest.mock('../../utils/reports/exportReportsExcel', () => ({ generateReportsExcelExport: jest.fn() }));
jest.mock('../../utils/auditLogExport', () => ({ streamAuditLogCsv: jest.fn() }));
jest.mock('../../utils/s3-storage', () => ({
	createExportPresignedGetUrl: jest.fn(),
	createPresignedGetUrlMap: jest.fn(async () => new Map()),
	createStandardSymbolPresignedGetUrlMap: jest.fn(async () => new Map()),
	deleteExportObjects: jest.fn(),
	getExportObjectStream: jest.fn(),
	getUploadObjectStream: jest.fn(),
	listWorkspaceObjects: jest.fn(async () => []),
	streamExportObjectToKey: jest.fn(),
	uploadExportObjectByKey: jest.fn(),
	UPLOAD_MAX_BYTES: { 'product-assets': 1 },
}));

const { getDb } = jest.requireMock('../../utils/db') as any;
const { sendEmail } = jest.requireMock('../../utils/email') as any;
const { processWorkspaceExportStep } = require('../../utils/workspaceExport');

describe('workspace export delivery', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('does not mark a platform-admin offboarding export Delivered when the ZIP is ready', async () => {
		const jobId = new ObjectId();
		const workspaceId = new ObjectId();
		const job = {
			_id: jobId,
			workspaceId,
			target: 'workspace',
			status: 'completed',
			format: 'zip',
			s3Key: `exports/workspace/${workspaceId}/${jobId}/Acme.zip`,
			fileName: 'Acme.zip',
			expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			workspaceExport: {
				requestedBy: 'platform_admin',
				notifyEmail: 'ops@example.com',
				notificationPending: true,
			},
		};
		const updates: { name: string; filter: unknown; update: unknown }[] = [];
		getDb.mockResolvedValue({
			collection: (name: string) => ({
				findOneAndUpdate: async () => job,
				updateOne: async (filter: unknown, update: unknown) => {
					updates.push({ name, filter, update });
					return { matchedCount: 1, modifiedCount: 1 };
				},
			}),
		});

		await processWorkspaceExportStep(jobId, 'deliver');

		expect(sendEmail).toHaveBeenCalledTimes(1);
		expect(updates.some((entry) => entry.name === 'workspaces')).toBe(false);
		expect(updates.every((entry) => entry.name === 'exportJobs')).toBe(true);
	});
});
