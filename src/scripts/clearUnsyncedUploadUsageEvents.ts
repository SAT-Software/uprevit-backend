import { MongoClient, ServerApiVersion } from 'mongodb';
import { USAGE_EVENTS_COLLECTION, type UsageEvent } from '../models/billing';

/**
 * Removes Chargebee sync state from upload byte events that never reached Chargebee.
 * Uploads are no longer sent to Chargebee because storage is billed per GB stored each month,
 * so these events are internal upload-volume tracking only. Already-synced upload events keep their history.
 * Safe to run twice: cleared events no longer match.
 *
 * Usage: MONGODB_URI=... DB_NAME=... npm run clear:unsynced-upload-usage -- [--dry-run]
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
			metric: 'upload_bytes' as const,
			chargebeeSync: { $exists: true },
			'chargebeeSync.status': { $ne: 'synced' as const },
		};

		const summary = await collection.aggregate([
			{ $match: filter },
			{ $group: { _id: { workspaceId: '$workspaceId', status: '$chargebeeSync.status' }, count: { $sum: 1 } } },
			{ $sort: { '_id.workspaceId': 1 } },
		]).toArray();
		for (const row of summary) {
			console.log(`${row._id.workspaceId} upload_bytes ${row._id.status}: ${row.count}`);
		}
		const total = summary.reduce((sum, row) => sum + row.count, 0);

		if (dryRun) {
			console.log(`Dry run: ${total} unsynced upload usage events would be cleared`);
			return;
		}

		const result = await collection.updateMany(filter, {
			$unset: { chargebeeSync: '' },
			$set: { updatedAt: new Date() },
		});
		console.log(`Cleared Chargebee sync state on ${result.modifiedCount} upload usage events`);
	} finally {
		await client.close();
	}
};

main().catch((error) => {
	console.error('Clear unsynced upload usage events failed', error);
	process.exit(1);
});
