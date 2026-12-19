import { BILLING_ACCOUNTS_COLLECTION, type BillingAccount } from '../models/billing';
import { computeBillingPeriodFromAnchor } from '../utils/billing/billingPeriod';
import { getDb } from '../utils/db';

const dryRun = process.argv.includes('--dry-run');

const main = async () => {
	const db = await getDb();
	const collection = db.collection<BillingAccount>(BILLING_ACCOUNTS_COLLECTION);
	const accountFilter = { billingCadence: 'yearly' as unknown as BillingAccount['billingCadence'] };
	const mirrorFilter = { 'chargebee.billingCadence': 'yearly' };

	const yearlyAccounts = await collection.find(accountFilter).toArray();
	const mirrors = await collection.countDocuments(mirrorFilter);
	console.log(`${dryRun ? '[dry-run] ' : ''}Yearly accounts: ${yearlyAccounts.length}, yearly Chargebee mirrors: ${mirrors}`);

	if (!dryRun) {
		const now = new Date();
		let updatedAccounts = 0;

		for (const account of yearlyAccounts) {
			const anchor = account.periodStart ?? account.createdAt ?? now;
			const { periodStart, periodEnd } = computeBillingPeriodFromAnchor(anchor, 'monthly', now);
			const result = await collection.updateOne(
				{ _id: account._id },
				{
					$set: {
						billingCadence: 'monthly',
						periodStart,
						periodEnd,
						updatedAt: now,
					},
				},
			);
			updatedAccounts += result.modifiedCount;
		}

		// Clear stale annual Chargebee term bounds so resolveUsagePeriod uses the monthly window
		// until Chargebee syncs a monthly subscription.
		const mirrorResult = await collection.updateMany(mirrorFilter, {
			$set: { 'chargebee.billingCadence': 'monthly', updatedAt: now },
			$unset: { 'chargebee.currentTermStart': '', 'chargebee.currentTermEnd': '' },
		});
		console.log(`Updated accounts: ${updatedAccounts}, Chargebee mirrors: ${mirrorResult.modifiedCount}`);
	}
	process.exit(0);
};

main().catch((error) => {
	console.error('Billing cadence migration failed', error);
	process.exit(1);
});
