import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockSend = jest.fn<(command: { input: Record<string, any> }) => Promise<unknown>>();

jest.mock('@aws-sdk/lib-dynamodb', () => {
	const actual = jest.requireActual('@aws-sdk/lib-dynamodb') as Record<string, unknown>;
	return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

process.env.NEWSLETTER_SUBSCRIBERS_TABLE = 'subscribers';
process.env.NEWSLETTER_BROADCASTS_TABLE = 'broadcasts';

const db = require('../../utils/newsletter/db');
const { retentionDaysFor } = require('../../controllers/maintenance/enforceLogRetentionScheduled');

const NOW = '2026-01-01T00:00:00.000Z';
const NOW_EPOCH = Math.floor(new Date(NOW).getTime() / 1000);
const DAY = 24 * 60 * 60;
const lastInput = () => mockSend.mock.calls[mockSend.mock.calls.length - 1][0].input;

describe('newsletter retention', () => {
	beforeEach(() => {
		mockSend.mockReset();
		mockSend.mockResolvedValue({});
	});

	it('sets a 30 day expiry on pending subscribers', async () => {
		await db.upsertPendingSubscriber({
			email: 'a@example.com',
			nowIso: NOW,
			confirmTokenHash: 'hash',
			confirmTokenExpiresAt: NOW,
		});
		expect(lastInput().UpdateExpression).toContain('pendingExpiresAt = :pendingExp');
		expect(lastInput().ExpressionAttributeValues[':pendingExp']).toBe(NOW_EPOCH + 30 * DAY);
	});

	it.each([
		['confirm', () => db.confirmSubscriber('a@example.com', 'hash', NOW)],
		['unsubscribe', () => db.unsubscribeSubscriber('a@example.com', NOW)],
		['suppress', () => db.suppressSubscriber({ email: 'a@example.com', status: 'bounced', reason: 'r', nowIso: NOW })],
	])('removes the pending expiry on %s', async (_name, run) => {
		await run();
		expect(lastInput().UpdateExpression).toMatch(/REMOVE [^;]*pendingExpiresAt/);
	});

	it('sets a 90 day expiry on delivery records', async () => {
		await db.markBroadcastDeliveryQueued('post', 'a@example.com', NOW);
		expect(lastInput().Item.expiresAt).toBe(NOW_EPOCH + 90 * DAY);

		await db.markBroadcastDeliverySent('post', 'a@example.com', NOW);
		expect(lastInput().UpdateExpression).toContain('expiresAt = if_not_exists(expiresAt, :expiresAt)');
		expect(lastInput().ExpressionAttributeValues[':expiresAt']).toBe(NOW_EPOCH + 90 * DAY);
	});
});

describe('log retention', () => {
	it.each([
		['/aws/lambda/uprevit-prod-HealthFunction-abc', 365],
		['/aws/lambda/uprevit-test-HealthFunction-abc', 90],
		['/aws/lambda/uprevit-stage-HealthFunction-abc', 90],
		['/aws/lambda/uprevit-prod-DeviceFunction-abc', 365],
		['/aws/lambda/uprevit-cognito-PreSignUp', 365],
		['/aws/amplify/d1abc', 365],
	])('%s keeps logs for %i days', (name, days) => {
		expect(retentionDaysFor(name)).toBe(days);
	});
});
