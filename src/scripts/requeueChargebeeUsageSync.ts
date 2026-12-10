import { MongoClient, ServerApiVersion } from 'mongodb';
import { USAGE_EVENTS_COLLECTION, type UsageEvent } from '../models/billing';
import { buildChargebeeDeduplicationId } from '../utils/billing/usageEventChargebeeSync';

/**
 * Requeues usage events that never reached a Chargebee meter: uploads sent with the old `upload_mb`
 * property (synced without a stored usage timestamp) and events that ran out of automatic retries.
 * Legacy synced uploads receive a separate deterministic deduplication ID so recent ones within
 * Chargebee's 12-hour window are not ignored as duplicates of the old `upload_mb` event.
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
		const legacyUploadFilter = {
			'metric': 'upload_bytes' as const,
			'chargebeeSync.status': 'synced' as const,
			'chargebeeSync.usageTimestamp': { $exists: false },
		};
		const manualCorrectionFilter = {
			'metric': { $in: ['completed_export' as const, 'upload_bytes' as const] },
			'chargebeeSync.status': 'manual_correction_required' as const,
		};
		const filter = { $or: [legacyUploadFilter, manualCorrectionFilter] };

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
		const legacyUploads = await collection
			.find(legacyUploadFilter, { projection: { _id: 1, idempotencyKey: 1 } })
			.toArray();
		let requeued = 0;
		if (legacyUploads.length > 0) {
			const bulkResult = await collection.bulkWrite(
				legacyUploads.map((event) => ({
					updateOne: {
						filter: { _id: event._id, ...legacyUploadFilter },
						update: {
							$set: {
								'chargebeeSync.status': 'failed' as const,
								'chargebeeSync.attempts': 0,
								'chargebeeSync.deduplicationId': buildChargebeeDeduplicationId(`${event.idempotencyKey}:upload_gb_resync`),
								'chargebeeSync.lastError': 'Requeued for Chargebee resync',
								'updatedAt': now,
							},
						},
					},
				})),
			);
			requeued += bulkResult.modifiedCount;
		}

		const manualResult = await collection.updateMany(manualCorrectionFilter, {
			$set: {
				'chargebeeSync.status': 'failed',
				'chargebeeSync.attempts': 0,
				'chargebeeSync.lastError': 'Requeued for Chargebee resync',
				'updatedAt': now,
			},
		});
		requeued += manualResult.modifiedCount;
		console.log(`Requeued ${requeued} usage events`);
	} finally {
		await client.close();
	}
};

main().catch((error) => {
	console.error('Requeue Chargebee usage sync failed', error);
	process.exit(1);
});
