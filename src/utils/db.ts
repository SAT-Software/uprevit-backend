import { MongoClient, Db, ServerApiVersion, ClientSession } from 'mongodb';
import { logError, logInfo } from './logger';

const { MONGODB_URI, DB_NAME } = process.env;

let dbPromise: Promise<Db> | null = null;

const connect = async (): Promise<Db> => {
	try {
		if (!MONGODB_URI) {
			throw new Error('MONGODB_URI environment variable is not set');
		}

		const db = new MongoClient(MONGODB_URI, {
			serverApi: { version: ServerApiVersion.v1 },
			maxPoolSize: 10,
			maxIdleTimeMS: 60_000,
		}).db(DB_NAME);

		await db.client.connect();
		logInfo('MongoDB connection established', { dbName: DB_NAME });
		return db;
	} catch (err) {
		logError('MongoDB connection failed', err, { dbName: DB_NAME });
		throw err;
	}
};

/**
 * Gets a MongoDB database connection.
 * Caches the connection across Lambda invocations and shares an in-progress connect between callers;
 * a failed connect is cleared so the next call retries.
 * @return {Promise<Db>} MongoDB database instance
 * @throws {Error} If MONGODB_URI environment variable is not set or connection fails
 */
export const getDb = (): Promise<Db> => {
	dbPromise ??= connect().catch((err) => {
		dbPromise = null;
		throw err;
	});
	return dbPromise;
};

/**
 * Runs the callback in a MongoDB transaction; every operation must pass the given session.
 * @param {Function} fn Callback receiving the database and session
 * @return {Promise<T>} The callback result once the transaction commits
 */
export const withTransaction = async <T>(fn: (db: Db, session: ClientSession) => Promise<T>): Promise<T> => {
	const db = await getDb();
	const session = db.client.startSession();
	try {
		return await session.withTransaction(() => fn(db, session));
	} finally {
		await session.endSession();
	}
};
