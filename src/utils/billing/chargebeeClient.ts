import {
	getChargebeeApiKey,
	getChargebeeSite,
	isChargebeeConfigured,
} from '../../config/chargebeeConfig';

type ChargebeeListResponse<T> = {
	list: Array<{ [key: string]: T }>;
	next_offset?: string;
};

type ChargebeeEntityResponse<T> = {
	[key: string]: T;
};

const CHARGEBEE_REQUEST_TIMEOUT_MS = 10_000;

export class ChargebeeRequestError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

const getBaseUrl = (): string => {
	const site = getChargebeeSite();
	if (!site) throw new Error('Chargebee is not configured');
	return `https://${site}.chargebee.com/api/v2`;
};

const getAuthHeader = (): string => {
	const apiKey = getChargebeeApiKey();
	if (!apiKey) throw new Error('Chargebee is not configured');
	return `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
};

const encodeForm = (params: Record<string, string | number | boolean | undefined>): string => {
	const body = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined) continue;
		body.set(key, String(value));
	}
	return body.toString();
};

const chargebeeRequest = async <T>({
	method,
	path,
	query,
	body,
	idempotencyKey,
}: {
	method: 'GET' | 'POST';
	path: string;
	query?: Record<string, string | number | boolean | undefined>;
	body?: Record<string, string | number | boolean | undefined>;
	idempotencyKey?: string;
}): Promise<T> => {
	if (!isChargebeeConfigured()) {
		throw new Error('Chargebee is not configured');
	}

	const url = new URL(`${getBaseUrl()}${path}`);
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined) continue;
			url.searchParams.set(key, String(value));
		}
	}

	const response = await fetch(url.toString(), {
		method,
		headers: {
			Authorization: getAuthHeader(),
			Accept: 'application/json',
			...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
			...(idempotencyKey ? { 'chargebee-idempotency-key': idempotencyKey } : {}),
		},
		body: body ? encodeForm(body) : undefined,
		signal: AbortSignal.timeout(CHARGEBEE_REQUEST_TIMEOUT_MS),
	});

	if (!response.ok) {
		const text = await response.text().catch(() => '');
		throw new ChargebeeRequestError(text || `Chargebee API request failed (${response.status})`, response.status);
	}

	return response.json() as Promise<T>;
};

export type ChargebeeCustomer = {
	id: string;
	company?: string;
	email?: string;
	auto_collection?: string;
};

export type ChargebeeSubscriptionItem = {
	item_price_id: string;
	item_type?: string;
	quantity?: number;
	unit_price?: number;
};

export type ChargebeeSubscription = {
	id: string;
	customer_id: string;
	status: string;
	plan_id?: string;
	plan_quantity?: number;
	billing_period?: number;
	billing_period_unit?: string;
	current_term_start?: number;
	current_term_end?: number;
	next_billing_at?: number;
	cancelled_at?: number;
	cancel_schedule_created_at?: number;
	remaining_billing_cycles?: number;
	due_invoices_count?: number;
	currency_code?: string;
	has_scheduled_changes?: boolean;
	changes_scheduled_at?: number;
	coupons?: Array<{ coupon_id: string; apply_till?: number }>;
	discounts?: Array<{ id: string }>;
	resource_version?: number;
	subscription_items?: ChargebeeSubscriptionItem[];
};

export type ChargebeeInvoiceLineItem = {
	id: string;
	description?: string;
	amount?: number;
	unit_amount?: number;
	quantity?: number;
	date_from?: number;
	date_to?: number;
	entity_type?: string;
	entity_id?: string;
};

export type ChargebeeBillingAddress = {
	first_name?: string;
	last_name?: string;
	company?: string;
	line1?: string;
	line2?: string;
	city?: string;
	state?: string;
	zip?: string;
	country?: string;
};

export type ChargebeeInvoice = {
	id: string;
	customer_id: string;
	subscription_id?: string;
	status: string;
	date?: number;
	due_date?: number;
	total?: number;
	amount_paid?: number;
	amount_due?: number;
	sub_total?: number;
	currency_code?: string;
	line_items?: ChargebeeInvoiceLineItem[];
	billing_address?: ChargebeeBillingAddress;
};

export type ChargebeeDownload = {
	download_url: string;
	mime_type?: string;
	valid_till?: number;
	object?: string;
};

export const createChargebeeCustomer = async ({
	id,
	company,
	email,
}: {
	id: string;
	company: string;
	email?: string;
}): Promise<ChargebeeCustomer> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeCustomer>>({
		method: 'POST',
		path: '/customers',
		body: {
			id,
			company,
			email,
			auto_collection: 'off',
		},
	});

	return result.customer;
};

export const retrieveChargebeeCustomer = async (customerId: string): Promise<ChargebeeCustomer> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeCustomer>>({
		method: 'GET',
		path: `/customers/${encodeURIComponent(customerId)}`,
	});

	return result.customer;
};

export const isChargebeeDuplicateCustomerError = (error: unknown): boolean => {
	if (!(error instanceof Error)) return false;

	try {
		const parsed = JSON.parse(error.message) as {
			api_error_code?: string;
			error_code?: string;
		};
		if (parsed.api_error_code === 'duplicate_entry') return true;
		if (parsed.error_code === 'param_not_unique') return true;
	} catch {
		// Chargebee may return plain-text error bodies.
	}

	const message = error.message.toLowerCase();
	return message.includes('duplicate') || message.includes('already present');
};

export const retrieveChargebeeSubscription = async (
	subscriptionId: string,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'GET',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}`,
	});

	return result.subscription;
};

export const updateChargebeeSubscriptionOfflineBilling = async (
	subscriptionId: string,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/update_for_items`,
		body: {
			auto_collection: 'off',
			invoice_immediately: false,
		},
	});

	return result.subscription;
};

export type ChargebeeItemsUpdate = {
	items: Array<{ itemPriceId: string; quantity?: number }>;
	changeOption: 'immediately' | 'end_of_term';
	couponIds?: string[];
	prorate?: boolean;
	forceTermReset?: boolean;
};

const buildItemsUpdateBody = ({ items, changeOption, couponIds, prorate, forceTermReset }: ChargebeeItemsUpdate) => {
	const body: Record<string, string | number | boolean | undefined> = {
		replace_items_list: true,
		change_option: changeOption,
		prorate,
		force_term_reset: forceTermReset,
		invoice_immediately: changeOption === 'immediately' && !forceTermReset ? false : undefined,
	};
	items.forEach((item, index) => {
		body[`subscription_items[item_price_id][${index}]`] = item.itemPriceId;
		body[`subscription_items[quantity][${index}]`] = item.quantity;
	});
	couponIds?.forEach((couponId, index) => {
		body[`coupon_ids[${index}]`] = couponId;
	});
	return body;
};

export const updateChargebeeSubscriptionItems = async (
	subscriptionId: string,
	update: ChargebeeItemsUpdate,
	idempotencyKey: string,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/update_for_items`,
		body: buildItemsUpdateBody(update),
		idempotencyKey,
	});

	return result.subscription;
};

export type ChargebeeUpdateEstimate = {
	invoice_estimate?: { total?: number; amount_due?: number; currency_code?: string; line_items?: ChargebeeInvoiceLineItem[] };
	credit_note_estimates?: Array<{ total?: number }>;
	subscription_estimate?: { next_billing_at?: number };
};

export const estimateChargebeeSubscriptionItems = async (
	subscriptionId: string,
	update: ChargebeeItemsUpdate,
): Promise<ChargebeeUpdateEstimate> => {
	const result = await chargebeeRequest<{ estimate: ChargebeeUpdateEstimate }>({
		method: 'POST',
		path: '/estimates/update_subscription_for_items',
		body: { 'subscription[id]': subscriptionId, ...buildItemsUpdateBody(update) },
	});

	return result.estimate;
};

export const changeChargebeeTermEnd = async (
	subscriptionId: string,
	termEndsAt: Date,
	idempotencyKey: string,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/change_term_end`,
		body: {
			term_ends_at: Math.floor(termEndsAt.getTime() / 1000),
			prorate: true,
			invoice_immediately: true,
		},
		idempotencyKey,
	});

	return result.subscription;
};

export const closePendingChargebeeInvoices = async (subscriptionId: string): Promise<void> => {
	const ids = new Set<string>();
	let offset: string | undefined;
	do {
		const result: ChargebeeListResponse<ChargebeeInvoice> = await chargebeeRequest({
			method: 'GET',
			path: '/invoices',
			query: { 'subscription_id[is]': subscriptionId, 'status[is]': 'pending', limit: 100, offset },
		});
		for (const { invoice } of result.list) ids.add(invoice.id);
		offset = result.next_offset;
	} while (offset);
	for (const id of ids) {
		await chargebeeRequest({ method: 'POST', path: `/invoices/${encodeURIComponent(id)}/close`, idempotencyKey: `close:${id}` });
	}
};

type ChargebeeCoupon = {
	id: string;
	status: string;
	duration_type: string;
	apply_on: string;
	discount_type: string;
	discount_percentage?: number;
	item_constraints?: Array<{ item_type: string; constraint: string; item_price_ids?: string[] }>;
};

export const retrieveChargebeeCoupon = async (couponId: string) => {
	const result = await chargebeeRequest<{ coupon: ChargebeeCoupon }>({
		method: 'GET',
		path: `/coupons/${encodeURIComponent(couponId)}`,
	});

	const coupon = result.coupon;
	const constraints = coupon.item_constraints?.filter((item) => item.constraint !== 'none') ?? [];
	const percent = coupon.discount_percentage;
	if (coupon.id !== couponId || coupon.duration_type !== 'forever' || coupon.apply_on !== 'each_specified_item'
		|| coupon.discount_type !== 'percentage' || typeof percent !== 'number' || !(percent > 0)
		|| !constraints.length || constraints.some((item) => item.item_type !== 'addon'
			|| item.constraint !== 'specific' || !item.item_price_ids?.length)) return null;
	const priceIds = constraints.flatMap((item) => item.item_price_ids ?? []);
	return {
		id: coupon.id, status: coupon.status,
		discounts: Object.fromEntries(priceIds.map((id) => [id, percent])),
	};
};

type ChargebeeItemPrice = {
	id: string;
	status: string;
	currency_code: string;
	period?: number;
	period_unit?: string;
};

export const retrieveChargebeeItemPrice = async (itemPriceId: string): Promise<ChargebeeItemPrice> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeItemPrice>>({
		method: 'GET',
		path: `/item_prices/${encodeURIComponent(itemPriceId)}`,
	});

	return result.item_price;
};

export const retrieveChargebeeSubscriptionWithScheduledChanges = async (
	subscriptionId: string,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'GET',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/retrieve_with_scheduled_changes`,
	});

	return result.subscription;
};

export const removeChargebeeScheduledChanges = async (subscriptionId: string): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/remove_scheduled_changes`,
	});

	return result.subscription;
};

export const cancelChargebeeSubscriptionAtTermEnd = async (subscriptionId: string): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel_for_items`,
		body: { cancel_option: 'end_of_term' },
	});

	return result.subscription;
};

export const removeChargebeeScheduledCancellation = async (
	subscriptionId: string,
	billingCycles?: number,
): Promise<ChargebeeSubscription> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeSubscription>>({
		method: 'POST',
		path: `/subscriptions/${encodeURIComponent(subscriptionId)}/remove_scheduled_cancellation`,
		body: { billing_cycles: billingCycles },
	});

	return result.subscription;
};

export const listChargebeeInvoicesForCustomer = async (
	customerId: string,
	limit = 100,
): Promise<ChargebeeInvoice[]> => {
	const invoices: ChargebeeInvoice[] = [];
	let offset: string | undefined;
	const maxPages = 100;

	for (let page = 0; page < maxPages; page += 1) {
		const result = await chargebeeRequest<ChargebeeListResponse<ChargebeeInvoice>>({
			method: 'GET',
			path: '/invoices',
			query: {
				'customer_id[is]': customerId,
				limit,
				'sort_by[desc]': 'date',
				...(offset ? { offset } : {}),
			},
		});

		invoices.push(...result.list.map((entry) => entry.invoice));
		if (!result.next_offset) return invoices;
		if (result.next_offset === offset) {
			throw new Error('Chargebee invoice pagination did not advance');
		}
		offset = result.next_offset;
	}

	throw new Error('Chargebee invoice pagination exceeded the supported page limit');
};

export const retrieveChargebeeInvoice = async (
	invoiceId: string,
): Promise<ChargebeeInvoice> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeInvoice>>({
		method: 'GET',
		path: `/invoices/${encodeURIComponent(invoiceId)}`,
	});

	return result.invoice;
};

export const recordChargebeeInvoicePayment = async (
	invoiceId: string,
	{ amount, referenceNumber }: { amount: number; referenceNumber?: string },
): Promise<ChargebeeInvoice> => {
	const result = await chargebeeRequest<ChargebeeEntityResponse<ChargebeeInvoice>>({
		method: 'POST',
		path: `/invoices/${encodeURIComponent(invoiceId)}/record_payment`,
		body: {
			'transaction[amount]': amount,
			'transaction[payment_method]': 'bank_transfer',
			'transaction[date]': Math.floor(Date.now() / 1000),
			'transaction[reference_number]': referenceNumber,
		},
	});

	return result.invoice;
};

export const retrieveChargebeeInvoicePdf = async (
	invoiceId: string,
): Promise<ChargebeeDownload> => {
	const result = await chargebeeRequest<{ download: ChargebeeDownload }>({
		method: 'POST',
		path: `/invoices/${encodeURIComponent(invoiceId)}/pdf`,
		body: {
			disposition_type: 'attachment',
		},
	});

	if (!result.download?.download_url) {
		throw new Error('Invoice PDF download not available');
	}

	return result.download;
};
