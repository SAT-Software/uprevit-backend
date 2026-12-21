import { getChargebeeApiKey, getChargebeeSite, isChargebeeConfigured } from '../../config/chargebeeConfig';
import { bytesToGb } from './billingPeriod';

export { isChargebeeConfigured };

const CHARGEBEE_INGEST_TIMEOUT_MS = 10_000;

export const ingestUsageEvent = async ({
	subscriptionId,
	deduplicationId,
	usageTimestamp,
	properties,
}: {
	subscriptionId: string;
	deduplicationId: string;
	usageTimestamp: Date;
	properties: Record<string, number>;
}): Promise<void> => {
	if (!isChargebeeConfigured()) {
		throw new Error('Chargebee is not configured');
	}

	const site = getChargebeeSite();
	const apiKey = getChargebeeApiKey();

	const response = await fetch(`https://${site}.ingest.chargebee.com/api/v2/usage_events`, {
		method: 'POST',
		headers: {
			Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			deduplication_id: deduplicationId,
			subscription_id: subscriptionId,
			usage_timestamp: usageTimestamp.getTime(),
			properties,
		}),
		signal: AbortSignal.timeout(CHARGEBEE_INGEST_TIMEOUT_MS),
	});

	if (!response.ok) {
		const body = await response.text().catch(() => '');
		throw new Error(body || `Chargebee usage event ingest failed (${response.status})`);
	}
};

export const ingestExportUsageEvent = async ({
	subscriptionId,
	deduplicationId,
	usageTimestamp,
	quantity = 1,
}: {
	subscriptionId: string;
	deduplicationId: string;
	usageTimestamp: Date;
	quantity?: number;
}): Promise<void> => {
	await ingestUsageEvent({
		subscriptionId,
		deduplicationId,
		usageTimestamp,
		properties: { exports: quantity },
	});
};

export const ingestStorageUsageEvent = async ({
	subscriptionId,
	deduplicationId,
	usageTimestamp,
	storedBytes,
	billingDays,
}: {
	subscriptionId: string;
	deduplicationId: string;
	usageTimestamp: Date;
	storedBytes: number;
	billingDays: number;
}): Promise<void> => {
	if (!Number.isFinite(storedBytes) || storedBytes < 0 || !Number.isFinite(billingDays) || billingDays <= 0) {
		throw new Error('Invalid storage reading or billing period');
	}
	await ingestUsageEvent({
		subscriptionId,
		deduplicationId,
		usageTimestamp,
		properties: { storage_gb_month: bytesToGb(storedBytes) / billingDays },
	});
};
