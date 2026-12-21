import { MongoClient, ServerApiVersion } from 'mongodb';
import { USAGE_EVENTS_COLLECTION, type UsageEvent } from '../models/billing';
import { CHARGEBEE_USAGE_WINDOW_MS } from '../utils/billing/usageEventChargebeeSync';

/**
 * Requeues completed exports and daily storage readings that ran out of automatic Chargebee retries.
 * Upload byte events are no longer sent to Chargebee because storage is billed per GB stored each month.
 * Safe to run twice: requeued events move out of manual_correction_required.
 *
 * Usage: MONGODB_URI=... DB_NAME=... npm run requeue:chargebee-usage-sync -- [--dry-run]
 */

const main = async () => {
	const { MONGODB_URI, DB_NAME } = process.env;
	if (!MONGODB_URI || !DB_NAME) throw new Error('MONGODB_URI and DB_NAME are required');
	const dryRun = process.argv.includes('--dry-run');

	const client = new MongoClient(MONGODB_URI, { serverApi: { version: ServerApiVersion.v1, strict: false } });
	await client.connect();
	try {
		const collection = client.db(DB_NAME).collection<UsageEvent>(USAGE_EVENTS_COLLECTION);
		const cutoff = new Date(Date.now() - CHARGEBEE_USAGE_WINDOW_MS);
		const manual = await collection.countDocuments({
			metric: 'stored_bytes',
			'chargebeeSync.status': 'manual_correction_required',
			$or: [{ occurredAt: { $lte: cutoff } }, { storageSubscriptionId: { $exists: false } }],
		});
		console.log(`${manual} expired or unbound storage readings require manual reconciliation and will not be requeued`);
		const filter = {
			$or: [
				{ metric: 'completed_export' as const },
				{ metric: 'stored_bytes' as const, occurredAt: { $gt: cutoff }, storageSubscriptionId: { $exists: true } },
			],
			'chargebeeSync.status': 'manual_correction_required' as const,
		};

		const summary = await collection.aggregate([
			{ $match: filter },
			{ $group: { _id: { workspaceId: '$workspaceId', metric: '$metric', status: '$chargebeeSync.status' }, count: { $sum: 1 } } },
			{ $sort: { '_id.workspaceId': 1 } },
		]).toArray();
		for (const row of summary) {
			console.log(`${row._id.workspaceId} ${row._id.metric} ${row._id.status}: ${row.count}`);
		}
		const total = summary.reduce((sum, row) => sum + row.count, 0);

		if (dryRun) {
			console.log(`Dry run: ${total} usage events would be requeued`);
			return;
		}

		const now = new Date();
		const manualResult = await collection.updateMany(filter, {
			$set: {
				'chargebeeSync.status': 'failed',
				'chargebeeSync.attempts': 0,
				'chargebeeSync.lastError': 'Requeued for Chargebee resync',
				'updatedAt': now,
			},
		});
		console.log(`Requeued ${manualResult.modifiedCount} usage events`);
	} finally {
		await client.close();
	}
};

main().catch((error) => {
	console.error('Requeue Chargebee usage sync failed', error);
	process.exit(1);
});
