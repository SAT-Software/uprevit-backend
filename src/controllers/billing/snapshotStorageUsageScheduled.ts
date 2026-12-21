import { ScheduledEvent } from 'aws-lambda';
import { logError } from '../../utils/logger';
import { reportStoredStorageUsage } from '../../utils/billing/storageSnapshots';
import { ensureUsageEventIndexes } from '../../utils/billing/usageRecording';
import { withTelemetry } from '../../utils/telemetry';

/**
 * Scheduled job that reports each linked workspace's stored bytes to Chargebee once per day.
 * @param {ScheduledEvent} event EventBridge scheduled event
 * @return {Promise<void>}
 */
export const lambdaHandler = withTelemetry(async (event: ScheduledEvent): Promise<void> => {
	try {
		await ensureUsageEventIndexes();
		const result = await reportStoredStorageUsage(new Date(event.time));
		console.log(JSON.stringify({ message: 'Storage snapshot job completed', ...result }));
		if (result.failed > 0) {
			throw new Error(`Storage snapshot failed for ${result.failed} workspaces`);
		}
	} catch (error) {
		logError('Scheduled storage snapshot failed', error);
		throw error;
	}
});
