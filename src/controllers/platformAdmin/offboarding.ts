import type { APIGatewayProxyEvent } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import type { User } from '../../models/user';
import type { Workspace } from '../../models/workspace';
import type { OffboardingJob } from '../../models/offboarding';
import { getDb } from '../../utils/db';
import { logError } from '../../utils/logger';
import {
	assertOperator, checkTarget, DAY, jobs, memberDigest, OffboardingConflict, requireSafe, submitJob, workspaceDigest,
} from '../../utils/offboarding';
import { requirePlatformOperator } from '../../utils/platformAdminContext';
import { recordPlatformAuditEvent } from '../../utils/platformAuditLog';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { withTelemetry } from '../../utils/telemetry';
import { getLatestWorkspaceExport, startWorkspaceExport, WorkspaceExportConflict } from '../../utils/workspaceExport';

const reference = (value: unknown) => {
	if (!value) return undefined;
	if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{3,80}$/.test(value)) {
		throw new OffboardingConflict('Enter a case ID using letters, numbers, hyphens or underscores');
	}
	return value;
};

export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent) => {
	try {
		const auth = await requirePlatformOperator(event);
		if (!auth.ok) return auth.response;
		const { operator } = auth.context;
		const id = event.pathParameters?.workspaceId;
		if (!id || !ObjectId.isValid(id) || !operator._id) return ResponseWrapper.badRequest('Invalid workspace or operator');
		const workspaceId = new ObjectId(id);
		const db = await getDb();
		await assertOperator(db, workspaceId, operator);
		const workspaces = db.collection<Workspace>('workspaces');
		const workspace = await workspaces.findOne({ _id: workspaceId });
		if (!workspace) {
			const receipt = event.httpMethod === 'GET' && await db.collection('platformAuditLogs').findOne({
				action: 'workspace.offboarding', 'target.type': 'workspace', 'target.workspaceId': workspaceId,
				summary: 'Workspace deletion verified',
			});
			return receipt ? ResponseWrapper.success({ data: { deletedAt: receipt.occurredAt } }) : ResponseWrapper.notFound('Workspace not found');
		}
		const end = workspace.endedAt?.getTime();
		const policy = workspace.offboarding;
		if (event.httpMethod === 'GET') {
			const requests = await jobs(db).find({ workspaceId }).sort({ createdAt: 1 }).toArray();
			const members = await db.collection<User>('users').find({
				workspaceId, _id: { $in: requests.flatMap((job) => job.memberId ? [job.memberId] : []) },
			}).toArray();
			return ResponseWrapper.success({
				data: {
					workspaceName: workspace.workspaceName, endedAt: workspace.endedAt,
					exportBy: end && new Date(end + 45 * DAY), deleteBy: end && new Date(end + 90 * DAY),
					policy: policy ?? {}, locked: Boolean(workspace.deletionJobId),
					contractEnded: Boolean(end && end <= Date.now()),
					export: await getLatestWorkspaceExport(workspaceId),
					requests: requests.map((job) => {
						const member = members.find((user) => user._id.equals(job.memberId));
						const unchanged = member?.status === 'inactive' && memberDigest(member) === job.target;
						const approved = job.approvers.some((approver) => approver.equals(operator._id));
						const finalFrom = job.firstApprovedAt && job.firstApprovedAt.getTime() + DAY;
						return {
							id: job._id, status: job.status, error: job.error, started: Boolean(job.startedAt),
							kind: job.memberId ? 'member' : 'workspace', createdAt: job.createdAt,
							member: unchanged ? { name: member.name, email: member.email } : undefined,
							preview: job.preview, approvals: job.approvers.length,
							alreadyApproved: approved,
							finalApprovalFrom: approved && finalFrom && finalFrom > Date.now() ? new Date(finalFrom) : undefined,
						};
					}),
				},
			});
		}
		const input = JSON.parse(event.body || '{}');
		const requests = jobs(db);
		if (input?.action === 'policy') {
			const { hold, exportStatus } = input;
			const earlyRequest = reference(input.earlyRequest);
			requireSafe(typeof hold === 'boolean' && ['none', 'requested', 'delivered'].includes(exportStatus)
				&& (input.revision ?? '') === (policy?.revision.toString() ?? ''), 'Review the latest offboarding settings');
			requireSafe(policy?.exportStatus !== 'requested' || exportStatus !== 'none', 'Mark the outstanding export delivered first');
			requireSafe(!earlyRequest || (end && end <= Date.now()), 'Contract has not ended');
			const updated = await workspaces.updateOne({
				_id: workspaceId, deletionJobId: { $exists: false }, 'offboarding.revision': policy?.revision ?? { $exists: false },
			}, { $set: { offboarding: { hold, exportStatus, earlyRequest, revision: new ObjectId() } } });
			requireSafe(updated.modifiedCount, 'Settings changed or deletion is in progress');
		} else if (input?.action === 'export') {
			requireSafe(end && end <= Date.now(), 'Contract has not ended');
			requireSafe(!workspace.deletionJobId, 'Deletion is in progress');
			const marked = await workspaces.updateOne({ _id: workspaceId, deletionJobId: { $exists: false } }, {
				$set: { 'offboarding.exportStatus': 'requested', 'offboarding.revision': new ObjectId() },
			});
			requireSafe(marked.matchedCount, 'Deletion is in progress');
			try {
				await startWorkspaceExport({
					workspaceId, requestedBySub: operator.cognitoSub, requestedBy: 'platform_admin', notifyEmail: operator.email,
				});
			} catch (startError) {
				if (startError instanceof WorkspaceExportConflict) throw startError;
				await workspaces.updateOne({ _id: workspaceId }, { $set: { 'offboarding.exportStatus': policy?.exportStatus ?? 'none' } });
				throw startError;
			}
		} else if (input?.action === 'preview') {
			const job: OffboardingJob = {
				_id: new ObjectId(), workspaceId, target: workspaceDigest(workspace), status: 'preparing',
				createdAt: new Date(), approvers: [],
			};
			await checkTarget(db, workspace, job);
			await submitJob(db, job);
		} else {
			if (typeof input?.id !== 'string' || !ObjectId.isValid(input.id)) return ResponseWrapper.badRequest('Invalid request');
			const job = await requests.findOne({ _id: new ObjectId(input.id), workspaceId });
			if (!job) return ResponseWrapper.notFound('Request not found');
			const filter = { _id: job._id, workspaceId, status: job.status, approvers: job.approvers };
			if (input.action === 'cancel') {
				requireSafe(!job.startedAt && ['review', 'failed'].includes(job.status), 'Cannot cancel this request');
				requireSafe((await requests.deleteOne(filter)).deletedCount, 'Request changed');
			} else if (input.action === 'retry' && job.status === 'failed') {
				await checkTarget(db, workspace, job);
				requireSafe((await requests.updateOne(filter, {
					$set: { status: job.startedAt ? 'queued' : 'preparing', ...(!job.startedAt && { approvers: [] }) },
					$unset: {
						leaseUntil: '', error: '', retries: '', claims: '',
						...(!job.startedAt && { preview: '' as const, retentionReference: '' as const, firstApprovedAt: '' as const }),
					},
				})).modifiedCount, 'Request changed');
			} else if (input.action === 'approve' && job.status === 'review') {
				await checkTarget(db, workspace, job);
				requireSafe(job.preview && input.digest === job.preview.digest && input.confirmed === true,
					'Review the current preview and confirm');
				requireSafe(input.approvals === job.approvers.length, 'Approvals changed. Review the request again.');
				requireSafe(!job.approvers.some((approver) => approver.equals(operator._id))
					|| (job.firstApprovedAt && Date.now() >= job.firstApprovedAt.getTime() + DAY),
				'Wait 24 hours or ask another operator to approve');
				requireSafe(job.memberId || input.workspaceName === workspace.workspaceName, 'Workspace name does not match');
				const approvers = [...job.approvers, operator._id];
				const retentionReference = job.memberId ? reference(input.retentionReference) : undefined;
				const approved = await requests.updateOne({ ...filter, 'preview.digest': job.preview!.digest }, {
					$set: {
						approvers, retentionReference, firstApprovedAt: job.firstApprovedAt ?? new Date(),
						status: job.memberId || approvers.length === 2 ? 'queued' : 'review',
					},
				});
				requireSafe(approved.modifiedCount, 'Request changed');
			} else return ResponseWrapper.conflict('Action unavailable or request changed');
		}
		await recordPlatformAuditEvent({
			action: 'workspace.offboarding', targetType: 'workspace', workspaceId,
			entityId: typeof input.id === 'string' && ObjectId.isValid(input.id) ? input.id : undefined,
			summary: `Offboarding: ${input.action}`, operator, auth: auth.context.auth.payload, source: 'platform-admin-portal',
		});
		return ResponseWrapper.success({ data: { saved: true } });
	} catch (error) {
		if (error instanceof SyntaxError) return ResponseWrapper.badRequest('Invalid request');
		if (error instanceof OffboardingConflict || error instanceof WorkspaceExportConflict) return ResponseWrapper.conflict(error.message);
		if ((error as { code?: number }).code === 11000) return ResponseWrapper.conflict('A deletion request already exists');
		logError('Workspace offboarding failed', error);
		return ResponseWrapper.internalServerError('Unable to process offboarding');
	}
});
