import { MongoClient, ServerApiVersion } from 'mongodb';
import { USAGE_EVENTS_COLLECTION, type UsageEvent } from '../models/billing';

/**
 * Requeues usage events that never reached a Chargebee meter: uploads sent with the old `upload_mb`
 * property (synced without a stored usage timestamp) and events that ran out of automatic retries.
 * The scheduled retry job then sends them again as late events at the current time.
 * Safe to run twice: resent events store their usage timestamp and no longer match.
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
		const filter = {
			$or: [
				{ 'metric': 'upload_bytes' as const, 'chargebeeSync.status': 'synced' as const, 'chargebeeSync.usageTimestamp': { $exists: false } },
				{ 'metric': { $in: ['completed_export' as const, 'upload_bytes' as const] }, 'chargebeeSync.status': 'manual_correction_required' as const },
			],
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

		const result = await collection.updateMany(filter, {
			$set: {
				'chargebeeSync.status': 'failed',
				'chargebeeSync.attempts': 0,
				'chargebeeSync.lastError': 'Requeued for Chargebee resync',
				'updatedAt': new Date(),
			},
		});
		console.log(`Requeued ${result.modifiedCount} usage events`);
	} finally {
		await client.close();
	}
};

main().catch((error) => {
	console.error('Requeue Chargebee usage sync failed', error);
	process.exit(1);
});
