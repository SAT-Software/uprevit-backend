import { Db, MongoClient, ServerApiVersion } from 'mongodb';
import { PLATFORM_AUDIT_LOG_RETENTION_SECONDS } from '../utils/platformAuditLog';
import { SUPPORT_ATTACHMENT_RETENTION_SECONDS } from '../utils/supportAttachments';

/**
 * Turns on TTL retention for platform audit logs and support attachment records.
 * Converts the existing platformAuditLogs occurredAt index in place, so it is safe to run twice.
 *
 * Usage: MONGODB_URI=... DB_NAME=... npm run migrate:retention-indexes -- [--dry-run]
 */

const TARGETS = [
	{ collection: 'platformAuditLogs', field: 'occurredAt', direction: -1 as const, seconds: PLATFORM_AUDIT_LOG_RETENTION_SECONDS },
	{ collection: 'supportAttachments', field: 'createdAt', direction: 1 as const, seconds: SUPPORT_ATTACHMENT_RETENTION_SECONDS },
];

export const migrateRetentionIndexes = async (db: Db, dryRun: boolean) => {
	for (const { collection: name, field, direction, seconds } of TARGETS) {
		const collection = db.collection(name);
		const keyPattern = { [field]: direction };
		const indexes = await collection.indexes().catch((error) => (error?.code === 26 ? [] : Promise.reject(error)));
		const existing = indexes.find((index) => JSON.stringify(index.key) === JSON.stringify(keyPattern));
		const expiring = await collection.countDocuments({ [field]: { $lt: new Date(Date.now() - seconds * 1000) } });

		if (existing?.expireAfterSeconds === seconds) {
			console.log(`${name}: TTL already set (${seconds}s)`);
			continue;
		}
		const action = existing ? 'convert existing index to TTL' : 'create TTL index';
		console.log(`${name}: ${dryRun ? 'would' : 'will'} ${action} on ${field} (${seconds}s); ${expiring} documents already past retention`);
		if (dryRun) continue;

		if (existing) {
			await db.command({ collMod: name, index: { keyPattern, expireAfterSeconds: seconds } });
		} else {
			await collection.createIndex(keyPattern, { expireAfterSeconds: seconds });
		}
	}
};

const main = async () => {
	const { MONGODB_URI, DB_NAME } = process.env;
	if (!MONGODB_URI || !DB_NAME) throw new Error('MONGODB_URI and DB_NAME are required');

	const client = new MongoClient(MONGODB_URI, { serverApi: ServerApiVersion.v1 });
	await client.connect();
	try {
		await migrateRetentionIndexes(client.db(DB_NAME), process.argv.includes('--dry-run'));
	} finally {
		await client.close();
	}
};

if (require.main === module) {
	main().catch((error) => {
		console.error('Retention index migration failed', error);
		process.exitCode = 1;
	});
}
