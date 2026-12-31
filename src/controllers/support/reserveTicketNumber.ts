import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getDb } from '../../utils/db';
import { logError } from '../../utils/logger';
import { ResponseWrapper } from '../../utils/responseWrapper';
import { withTelemetry } from '../../utils/telemetry';
import { requireTenantContext } from '../../utils/tenantContext';

export const lambdaHandler = withTelemetry(async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
	try {
		const tenant = await requireTenantContext(event);
		if (!tenant.ok) return tenant.response;

		const db = await getDb();
		const counter = await db.collection<{ _id: string; value: number }>('counters').findOneAndUpdate(
			{ _id: 'supportTicket' },
			{ $inc: { value: 1 } },
			{ upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' } },
		);
		if (!counter) throw new Error('Missing ticket sequence');
		return ResponseWrapper.created({ result: { number: `CS${String(counter.value).padStart(8, '0')}` } });
	} catch (error) {
		logError('Reserve support ticket number failed', error);
		return ResponseWrapper.internalServerError('Failed to reserve a support ticket number');
	}
});
