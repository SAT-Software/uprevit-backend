import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ObjectId } from 'mongodb';
import { ACTIVE_WORKFLOW_STATUSES, WORKFLOWS_COLLECTION, type Workflow } from '../../models/workflow';
import { WORKFLOW_DISCUSSION_COLLECTION, type WorkflowDiscussionItem, type WorkflowDiscussionReply } from '../../models/workflowDiscussion';
import { assertNewUploadCommitsAllowed } from '../../utils/billing/uploadCommit';
import { withTransaction } from '../../utils/db';
import { logError } from '../../utils/logger';
import { ResponseWrapper } from '../../utils/responseWrapper';
import {
	canComment,
	getProductTeamIds,
	lockActiveWorkflow,
	markFormerMembers,
	parseDiscussionAttachments,
	recordAttachmentUploads,
	scopeLabel,
	withAttachmentUrls,
	workflowDiscussion,
} from '../../utils/workflowDiscussion';
import { parseJsonObject } from '../../utils/workflowInput';
import {
	WorkflowConflictError,
	getActorSnapshot,
	notifyWorkflow,
	parseWorkflowText,
	workflowEvents,
} from '../../utils/workflowLifecycle';
import { findWorkflow, requireWorkflowContext } from '../../utils/workflows';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Replies to a comment or change request while the workflow is active, optionally with images uploaded to this workflow.
 * Anyone who may comment may reply. A reply never changes a change request's status. Notifies the thread's author, the
 * people who replied or addressed it, and, for a change request, the approver who now holds it.
 * @param {APIGatewayProxyEvent} event - API Gateway Lambda Proxy Input Format
 * @return {Promise<APIGatewayProxyResult>} API Gateway Lambda Proxy Output Format
 */
export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const workflowResult = await requireWorkflowContext(event);
		if (!workflowResult.ok) return workflowResult.response;

		const { context, db } = workflowResult;
		if (!event.body) return ResponseWrapper.badRequest('Request body is required');
		const input = parseJsonObject(event.body);
		if (!input) return ResponseWrapper.badRequest('Request body must be a JSON object');
		const body = parseWorkflowText(input.body, { label: 'Reply', required: true });
		if ('error' in body) return ResponseWrapper.badRequest(body.error!);

		const workflow = await findWorkflow(db, context.workspaceId, event.pathParameters?.workflowId);
		if (!workflow) return ResponseWrapper.notFound('Workflow not found');

		const itemId = event.pathParameters?.itemId;
		const discussion = await workflowDiscussion(db);
		const item = itemId && ObjectId.isValid(itemId)
			? await discussion.findOne({ _id: new ObjectId(itemId), workspaceId: context.workspaceId, workflowId: workflow._id })
			: null;
		if (!item) return ResponseWrapper.notFound('Discussion item not found');
		if (!ACTIVE_WORKFLOW_STATUSES.includes(workflow.status)) {
			return ResponseWrapper.conflict('Replies can only be added while the workflow is active');
		}
		if (!canComment(context, workflow, await getProductTeamIds(db, workflow))) {
			return ResponseWrapper.forbidden('Only people involved in this workflow can reply');
		}

		const actor = await getActorSnapshot(db, context.workspaceId, context.userId);
		if (!actor) return ResponseWrapper.forbidden('Only active members can reply');
		const attachments = await parseDiscussionAttachments(input.attachments, workflow, context.userId);
		if ('error' in attachments) return ResponseWrapper.badRequest(attachments.error);
		const uploadCheck = await assertNewUploadCommitsAllowed(context.workspaceId, attachments.value);
		if (!uploadCheck.allowed) return ResponseWrapper.forbidden(uploadCheck.reason);

		const reply: WorkflowDiscussionReply = {
			_id: new ObjectId(),
			authorSnapshot: actor,
			body: body.value!,
			...(attachments.value.length > 0 && { attachments: attachments.value }),
			createdAt: new Date(),
		};
		const events = await workflowEvents(db);
		const { updated, current } = await withTransaction(async (txDb, session) => {
			await lockActiveWorkflow(txDb, workflow, session, reply.createdAt);
			const result = await txDb.collection<WorkflowDiscussionItem>(WORKFLOW_DISCUSSION_COLLECTION).findOneAndUpdate(
				{ _id: item._id, workspaceId: context.workspaceId, workflowId: workflow._id },
				{ $push: { replies: reply } },
				{ returnDocument: 'after', session },
			);
			if (!result) throw new WorkflowConflictError('This discussion item no longer exists');

			await events.insertOne({
				workspaceId: context.workspaceId,
				workflowId: workflow._id!,
				type: 'discussion_replied',
				actorSnapshot: actor,
				...(result.assignmentId && { assignmentId: result.assignmentId }),
				...(item.scope.type === 'product' && { lineageId: item.scope.lineageId }),
				comment: reply.body,
				data: { discussionItemId: item._id, replyId: reply._id, kind: item.kind, repliedTo: item.authorSnapshot.name },
				createdAt: reply.createdAt,
			}, { session });
			const current = await txDb.collection<Workflow>(WORKFLOWS_COLLECTION).findOne({ _id: workflow._id }, { session });
			return { updated: result, current: current ?? workflow };
		});

		await recordAttachmentUploads(context.workspaceId, attachments.value);

		const holder = current.assignments.find((assignment) => updated.assignmentId?.equals(assignment._id));
		const subject = item.kind === 'change_request' ? 'a change request' : 'a comment';
		await notifyWorkflow({
			workflow: current,
			actorId: actor.userId,
			recipients: [
				updated.authorSnapshot.userId,
				holder?.userId,
				updated.addressedBySnapshot?.userId,
				...(updated.replies ?? []).map((entry) => entry.authorSnapshot.userId),
			].filter((id): id is ObjectId => !!id),
			type: 'workflow.discussion_reply',
			title: `${actor.name} replied to ${subject} on ${workflow.numberLabel}`,
			body: `On ${scopeLabel(workflow, item.scope)}: "${reply.body}"`,
			tab: 'discussion',
		});

		const [withUrls] = await withAttachmentUrls(await markFormerMembers(db, context.workspaceId, [updated]), context.workspaceId);
		return ResponseWrapper.created({ message: 'Reply added', item: withUrls });
	} catch (err) {
		if (err instanceof SyntaxError) return ResponseWrapper.badRequest('Invalid JSON in request body');
		if (err instanceof WorkflowConflictError) return ResponseWrapper.conflict(err.message);
		logError('Reply to workflow discussion handler failed', err);
		return ResponseWrapper.internalServerError('Failed to add reply');
	}
});
