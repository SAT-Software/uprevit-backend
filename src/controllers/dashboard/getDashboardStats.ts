import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getDb } from '../../utils/db';
import { ObjectId } from 'mongodb';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { logError } from '../../utils/logger';
import { assertWorkspaceMatch, requireTenantContext } from '../../utils/tenantContext';
import { withTelemetry } from '../../utils/telemetry';
import { countDashboardProducts, createdSinceFilter, extractReviewScope, startOfUtcMonth } from '../../utils/dashboardStats';
import { ACTIVE_WORKFLOW_STATUSES, UNDECIDED_DECISIONS, WORKFLOWS_COLLECTION, type Workflow } from '../../models/workflow';
import { WORKFLOW_DISCUSSION_COLLECTION } from '../../models/workflowDiscussion';

/**
 * API endpoint to get dashboard statistics for a workspace
 * @param event - API Gateway Lambda Proxy Input Format
 * @returns Dashboard statistics including counts for departments, projects, products, source files, and archives
 */

export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenantResult = await requireTenantContext(event);
		if (!tenantResult.ok) return tenantResult.response;

		const { context } = tenantResult;
		const requestedWorkspaceId = event.queryStringParameters?.id;

		if (requestedWorkspaceId) {
			if (!ObjectId.isValid(requestedWorkspaceId)) {
				return ResponseWrapper.badRequest('Invalid workspace id');
			}

			const workspaceMismatch = assertWorkspaceMatch(requestedWorkspaceId, context.workspaceId);
			if (workspaceMismatch) return workspaceMismatch;
		}

		const db = await getDb();
		const workspaceObjectId = context.workspaceId;

		const departmentsPromise = db.collection('departments').countDocuments({
			workspace_id: workspaceObjectId,
			isArchived: { $ne: true },
		});

		const sourceFilesPromise = db.collection('sourceFiles').countDocuments({
			workspace_id: workspaceObjectId,
			type: 'file',
		});

		const archivedDepartmentsPromise = db.collection('departments').countDocuments({
			workspace_id: workspaceObjectId,
			isArchived: true,
		});

		const projectsPromise = db.collection('projects').countDocuments({
			workspace_id: workspaceObjectId,
			isArchived: { $ne: true },
		});

		const archivedProjectIdsPromise = db.collection('projects')
			.distinct('_id', { workspace_id: workspaceObjectId, isArchived: true });

		const monthStart = startOfUtcMonth();
		const newDepartmentsPromise = db.collection('departments').countDocuments({
			workspace_id: workspaceObjectId,
			isArchived: { $ne: true },
			...createdSinceFilter(monthStart),
		});
		const newProjectsPromise = db.collection('projects').countDocuments({
			workspace_id: workspaceObjectId,
			isArchived: { $ne: true },
			...createdSinceFilter(monthStart),
		});

		const workflows = db.collection<Workflow>(WORKFLOWS_COLLECTION);
		const reviewWorkflowsPromise = workflows
			.find(
				{
					workspaceId: workspaceObjectId,
					status: 'in_review',
					assignments: { $elemMatch: { userId: context.userId, decision: { $in: UNDECIDED_DECISIONS }, needsReplacement: { $exists: false } } },
				},
				{ projection: { assignments: 1 } },
			)
			.toArray();

		const productCountsPromise = Promise.all([archivedProjectIdsPromise, reviewWorkflowsPromise])
			.then(([archivedProjectIds, reviewWorkflows]) => {
				const { reviewWorkflowIds, reviewProductTargets } = extractReviewScope(reviewWorkflows, context.userId);
				return countDashboardProducts(db, workspaceObjectId, {
					archivedProjectIds,
					reviewWorkflowIds,
					reviewProductTargets,
					since: monthStart,
				});
			});

		const initiatedWorkflowsPromise = workflows
			.find(
				{ 'workspaceId': workspaceObjectId, 'status': { $in: ACTIVE_WORKFLOW_STATUSES }, 'initiator.userId': context.userId },
				{ projection: { status: 1 } },
			)
			.toArray();

		const openChangeRequestsPromise = initiatedWorkflowsPromise.then((initiated) => (initiated.length
			? db.collection(WORKFLOW_DISCUSSION_COLLECTION).countDocuments({
				workspaceId: workspaceObjectId,
				workflowId: { $in: initiated.map((workflow) => workflow._id) },
				kind: 'change_request',
				status: 'open',
			})
			: 0));

		const [
			totalDepartments,
			totalSourceFiles,
			archivedDepartments,
			archivedProjectIds,
			totalProjects,
			newDepartments,
			newProjects,
			productCounts,
			reviewWorkflows,
			initiatedWorkflows,
			openChangeRequests,
		] = await Promise.all([
			departmentsPromise,
			sourceFilesPromise,
			archivedDepartmentsPromise,
			archivedProjectIdsPromise,
			projectsPromise,
			newDepartmentsPromise,
			newProjectsPromise,
			productCountsPromise,
			reviewWorkflowsPromise,
			initiatedWorkflowsPromise,
			openChangeRequestsPromise,
		]);

		return ResponseWrapper.success({
			message: 'Dashboard statistics retrieved successfully',
			data: {
				total_departments: totalDepartments,
				total_projects: totalProjects,
				total_products: productCounts.total,
				total_source_files: totalSourceFiles,
				total_archives: archivedDepartments + archivedProjectIds.length + productCounts.archived,
				new_this_month: { departments: newDepartments, projects: newProjects, products: productCounts.newThisMonth },
				in_review: { products: productCounts.inReview, needs_you: productCounts.inReviewNeedsYou },
				my_todos: {
					pending_reviews: reviewWorkflows.length,
					ready_to_complete: initiatedWorkflows.filter((workflow) => workflow.status === 'ready_to_complete').length,
					open_change_requests: openChangeRequests,
				},
			},
		});
	} catch (err) {
		logError('Get dashboard stats handler failed', err);
		return ResponseWrapper.internalServerError('Failed to get dashboard stats');
	}
});
