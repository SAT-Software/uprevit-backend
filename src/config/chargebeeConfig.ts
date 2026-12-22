const parseChargebeeItemPriceIds = (...sources: Array<string | undefined>): string[] => {
	const ids = new Set<string>();
	for (const source of sources) {
		if (!source?.trim()) continue;
		for (const part of source.split(',')) {
			const trimmed = part.trim();
			if (trimmed) ids.add(trimmed);
		}
	}
	return [...ids];
};

export const getChargebeeSite = (): string => {
	const site = process.env.CHARGEBEE_SITE?.trim() ?? '';
	return site.replace(/^(?:https:\/\/)?([a-z0-9-]+)\.chargebee\.com\/?$/i, '$1');
};

export const getChargebeeApiKey = (): string => process.env.CHARGEBEE_API_KEY?.trim() ?? '';

export const getChargebeeWebhookUsername = (): string =>
	process.env.CHARGEBEE_WEBHOOK_USERNAME?.trim() ?? '';

export const getChargebeeWebhookPassword = (): string =>
	process.env.CHARGEBEE_WEBHOOK_PASSWORD?.trim() ?? '';

/** All configured seat add-on item price IDs (monthly). */
export const getChargebeeSeatAddonItemPriceIds = (): string[] =>
	parseChargebeeItemPriceIds(
		process.env.CHARGEBEE_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY,
	);

/** All configured Approver seat add-on item price IDs (monthly). */
export const getChargebeeApproverSeatAddonItemPriceIds = (): string[] =>
	parseChargebeeItemPriceIds(
		process.env.CHARGEBEE_APPROVER_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY,
	);

/** All configured SSO add-on item price IDs (monthly). */
export const getChargebeeSsoAddonItemPriceIds = (): string[] =>
	parseChargebeeItemPriceIds(
		process.env.CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY,
	);

export const isChargebeeConfigured = (): boolean =>
	Boolean(getChargebeeSite() && getChargebeeApiKey());

export const isChargebeeWebhookConfigured = (): boolean =>
	Boolean(getChargebeeWebhookUsername() && getChargebeeWebhookPassword());
