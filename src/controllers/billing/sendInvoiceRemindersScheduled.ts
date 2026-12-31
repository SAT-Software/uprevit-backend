import type { ScheduledEvent } from 'aws-lambda';
import { createHash } from 'node:crypto';
import { isChargebeeConfigured } from '../../config/chargebeeConfig';
import { BILLING_ACCOUNTS_COLLECTION, type BillingAccount } from '../../models/billing';
import type { User } from '../../models/user';
import { invoiceDeadlineMs } from '../../utils/billing/chargebeeBillingDetail';
import { listChargebeeInvoicesForCustomer } from '../../utils/billing/chargebeeClient';
import { getDb } from '../../utils/db';
import { sendEmail } from '../../utils/email';
import { logError } from '../../utils/logger';
import { withTelemetry } from '../../utils/telemetry';

const DAY = 86_400_000;
const reminderDays = new Set([1, 3, 5, 7, 15, 25, 26, 27, 28, 29, 30]);

const isConfirmedRejection = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') return false;
	const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	const status = $metadata?.httpStatusCode;
	return (status !== undefined && status >= 400 && status < 500) ||
		['Throttling', 'ThrottlingException', 'TooManyRequestsException', 'LimitExceededException', 'MessageRejected'].includes(name ?? '');
};

const sendReminder = (to: string, invoiceId: string, deadline: number, day: number) => {
	const title = Date.now() > deadline ? 'Invoice past due' : 'Payment reminder';
	return sendEmail({
		to,
		subject: `${title}: ${invoiceId}`,
		title,
		fields: [
			{ label: 'Invoice', value: invoiceId },
			{ label: 'Due date (UTC)', value: new Date(deadline).toISOString().slice(0, 10) },
		],
		body: day >= 25
			? 'This invoice is still unpaid. Please review it now or contact support if you have already paid.'
			: 'Please review this invoice in workspace billing. If you have already paid, contact support.',
		link: `/settings/billing/invoices/${encodeURIComponent(invoiceId)}`,
	});
};

export const lambdaHandler = withTelemetry(async (event: ScheduledEvent): Promise<void> => {
	if (!isChargebeeConfigured() || !process.env.SES_FROM_ADDRESS) return;
	const scheduledAt = Date.parse(event.time);
	if (!Number.isFinite(scheduledAt) || Date.now() - scheduledAt >= DAY) return;
	const db = await getDb();
	const claims = db.collection<{ _id: string; expiresAt: Date }>('invoiceReminderClaims');
	await claims.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
	const accounts = db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION).find({
		'chargebee.customerId': { $type: 'string', $ne: '' },
	});
	let failed = 0;
	for await (const account of accounts) {
		try {
			const customerId = account.chargebee?.customerId?.trim();
			if (!customerId) continue;
			const invoices = await listChargebeeInvoicesForCustomer(customerId);
			for (const invoice of invoices) {
				if (invoice.customer_id !== customerId || !invoice.date) continue;
				const day = Math.floor((scheduledAt - invoice.date * 1000) / DAY);
				const deadline = invoiceDeadlineMs(invoice, account.netTermDays);
				if (!reminderDays.has(day) || deadline === null || !Number.isFinite(deadline)) continue;

				const managers = db.collection<User>('users').find({
					workspaceId: account.workspaceId, status: 'active', isManager: true,
				}, { projection: { email: 1 } });
				for await (const manager of managers) {
					const recipient = manager.email.trim().toLowerCase();
					const key = createHash('sha256').update(JSON.stringify([invoice.id, recipient, day])).digest('hex');
					const claim = await claims.updateOne({ _id: key }, {
						$setOnInsert: { expiresAt: new Date(invoice.date * 1000 + 45 * DAY) },
					}, { upsert: true, writeConcern: { w: 'majority' } });
					if (!claim.upsertedCount) continue;

					try {
						await sendReminder(recipient, invoice.id, deadline, day);
					} catch (error) {
						if (isConfirmedRejection(error)) await claims.deleteOne({ _id: key });
						failed++;
					}
				}
			}
		} catch {
			failed++;
		}
	}
	if (failed) {
		const error = new Error(`Invoice reminder job had ${failed} failures`);
		logError('Scheduled invoice reminders failed', error);
		throw error;
	}
});
