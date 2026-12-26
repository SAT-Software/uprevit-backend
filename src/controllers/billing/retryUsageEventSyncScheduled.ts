import { ScheduledEvent } from 'aws-lambda';
import { logError } from '../../utils/logger';
import { processScheduledUsageEventRetries } from '../../utils/billing/usageEventChargebeeSync';
import { ensureUsageEventIndexes } from '../../utils/billing/usageRecording';
import { refreshElapsedPastDueChecks } from '../../utils/billing/chargebeeWebhooks';
import { reconcileWorkspacePauses } from '../../utils/billing/pause';
import { syncLinkedWorkspaceSeats } from '../../utils/billing/seatSync';
import { withTelemetry } from '../../utils/telemetry';

const { BETTER_STACK_HEARTBEAT_URL } = process.env;

/**
 * Reports the job outcome to the Better Stack heartbeat, when configured.
 * @param {boolean} succeeded Whether the job run completed
 * @return {Promise<void>}
 */
const sendHeartbeat = async (succeeded: boolean): Promise<void> => {
	if (!BETTER_STACK_HEARTBEAT_URL) return;
	try {
		await fetch(succeeded ? BETTER_STACK_HEARTBEAT_URL : `${BETTER_STACK_HEARTBEAT_URL}/fail`, {
			signal: AbortSignal.timeout(5000),
		});
	} catch (error) {
		logError('Better Stack heartbeat failed', error);
	}
};

/**
 * Scheduled job that retries failed Chargebee usage event syncs
 * refreshes past due once an invoice deadline elapses, reconciles workspace pauses, and sends member counts.
 * @param {ScheduledEvent} _event EventBridge scheduled event
 * @return {Promise<void>}
 */
export const lambdaHandler = withTelemetry(async (_event: ScheduledEvent): Promise<void> => {
	try {
		await ensureUsageEventIndexes();
		const result = await processScheduledUsageEventRetries();
		const pastDueRefreshed = await refreshElapsedPastDueChecks().catch((error) => {
			logError('Scheduled past due refresh failed', error);
			return 0;
		});
		const pauses = await reconcileWorkspacePauses();
		const seats = await syncLinkedWorkspaceSeats();
		console.log(JSON.stringify({
			message: 'Chargebee usage event retry job completed',
			...result,
			pastDueRefreshed,
			pausesReconciled: pauses.reconciled,
			pausesFailed: pauses.failed,
			seatsChanged: seats.changed,
			seatsBlocked: seats.blocked,
			seatsFailed: seats.failed,
		}));
		await sendHeartbeat(pauses.failed === 0 && seats.failed === 0);
	} catch (error) {
		logError('Scheduled Chargebee usage event retry failed', error);
		await sendHeartbeat(false);
		throw error;
	}
});
