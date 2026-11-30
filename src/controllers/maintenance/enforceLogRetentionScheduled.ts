import { ScheduledEvent } from 'aws-lambda';
import {
	CloudWatchLogsClient,
	DescribeLogGroupsCommand,
	PutRetentionPolicyCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { logError } from '../../utils/logger';
import { withTelemetry } from '../../utils/telemetry';

const client = new CloudWatchLogsClient({});
const PREFIXES = ['/aws/lambda/', '/aws/amplify/'];
const NON_PROD_PATTERN = /(?:^|[-_/])(test|stage|demo|dev)(?:[-_/]|$)/i;

export const retentionDaysFor = (logGroupName: string): number =>
	logGroupName.startsWith('/aws/lambda/') && NON_PROD_PATTERN.test(logGroupName.slice('/aws/lambda/'.length))
		? 90
		: 365;

/**
 * Weekly job that keeps Lambda and Amplify log groups on a fixed retention period.
 * @param {ScheduledEvent} _event EventBridge scheduled event
 * @return {Promise<void>}
 */
export const lambdaHandler = withTelemetry(async (_event: ScheduledEvent): Promise<void> => {
	let updated = 0;
	try {
		for (const prefix of PREFIXES) {
			let nextToken: string | undefined;
			do {
				const page = await client.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken }));
				for (const group of page.logGroups ?? []) {
					if (!group.logGroupName) continue;
					const retentionInDays = retentionDaysFor(group.logGroupName);
					if (group.retentionInDays === retentionInDays) continue;
					await client.send(new PutRetentionPolicyCommand({ logGroupName: group.logGroupName, retentionInDays }));
					updated++;
				}
				nextToken = page.nextToken;
			} while (nextToken);
		}
		console.log(JSON.stringify({ message: 'Log retention enforced', updated }));
	} catch (error) {
		logError('Scheduled log retention enforcement failed', error);
		throw error;
	}
});
