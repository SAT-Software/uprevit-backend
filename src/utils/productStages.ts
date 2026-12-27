import { ClientSession, Db, Filter, ObjectId } from 'mongodb';
import type { Product } from '../models/product';
import type { ProductStage } from '../models/workspace';

export const PRODUCT_STAGE_LIMIT = 20;
export const PRODUCT_STAGE_NAME_MAX_LENGTH = 24;
export const STALE_PRODUCT_STAGES_MESSAGE = 'Product stages were changed by someone else. Reload and try again.';

export const PRODUCT_STAGE_COLORS = [
	'#4B5563', '#DC2626', '#EA580C', '#D97706',
	'#CA8A04', '#65A30D', '#16A34A', '#059669',
	'#0D9488', '#0891B2', '#0284C7', '#2563EB',
	'#4F46E5', '#7C3AED', '#9333EA', '#DB2777',
];

/**
 * Matches every version of a product, including a first version saved before lineage ids existed.
 * @param {Pick<Product, '_id' | 'workspace_id' | 'product_lineage_id'>} product Any version of the product
 * @return {Filter<Product>} Filter for all of its versions
 */
export const productVersionsFilter = (product: Pick<Product, '_id' | 'workspace_id' | 'product_lineage_id'>): Filter<Product> => {
	const lineageId = product.product_lineage_id ?? (product._id as ObjectId);
	return { workspace_id: product.workspace_id, $or: [{ product_lineage_id: lineageId }, { _id: lineageId }] };
};

/** Thrown inside a transaction when the stage list changed after the admin loaded it; maps to 409. */
export class StaleProductStagesError extends Error {}

/**
 * Validates a full replacement of the workspace's product stages. New stages get an id; existing ids must already exist.
 * @param {unknown} input Requested stages
 * @param {ProductStage[]} current Stages stored on the workspace
 * @return {{ stages?: ProductStage[], error?: string }} The stages to store, or why they are invalid
 */
export const parseProductStages = (input: unknown, current: ProductStage[]): { stages?: ProductStage[]; error?: string } => {
	if (!Array.isArray(input)) return { error: 'productStages must be an array' };
	if (input.length > PRODUCT_STAGE_LIMIT) return { error: `Add at most ${PRODUCT_STAGE_LIMIT} stages` };

	const currentIds = new Set(current.map((stage) => stage.id));
	const ids = new Set<string>();
	const names = new Set<string>();
	const stages: ProductStage[] = [];
	for (const item of input) {
		if (!item || typeof item !== 'object') return { error: 'Each stage must be an object' };
		const { id, name, color } = item as Partial<ProductStage>;
		const trimmed = typeof name === 'string' ? name.trim() : '';
		if (!trimmed) return { error: 'Each stage needs a name' };
		if (trimmed.length > PRODUCT_STAGE_NAME_MAX_LENGTH) return { error: `Stage names can be at most ${PRODUCT_STAGE_NAME_MAX_LENGTH} characters` };
		if (typeof color !== 'string' || !PRODUCT_STAGE_COLORS.includes(color.toUpperCase())) return { error: `Pick a colour for "${trimmed}"` };
		if (id !== undefined && (typeof id !== 'string' || !currentIds.has(id) || ids.has(id))) return { error: 'Unknown stage. Reload and try again.' };
		const key = trimmed.toLowerCase();
		if (names.has(key)) return { error: `There is already a stage called "${trimmed}"` };
		names.add(key);
		const stageId = id ?? new ObjectId().toString();
		ids.add(stageId);
		stages.push({ id: stageId, name: trimmed, color: color.toUpperCase() });
	}
	return { stages };
};

/**
 * Copies renamed stage names onto the products using them and removes deleted stages from every product version.
 * @param {Db} db Database handle inside the transaction
 * @param {ClientSession} session Transaction session
 * @param {ObjectId} workspaceId Workspace
 * @param {ProductStage[]} previous Stages before the change
 * @param {ProductStage[]} next Stages after the change
 */
export const applyProductStageChanges = async (
	db: Db,
	session: ClientSession,
	workspaceId: ObjectId,
	previous: ProductStage[],
	next: ProductStage[],
) => {
	const products = db.collection<Product>('products');
	const nextById = new Map(next.map((stage) => [stage.id, stage]));
	const removed = previous.filter((stage) => !nextById.has(stage.id)).map((stage) => stage.id);
	if (removed.length) {
		await products.updateMany({ 'workspace_id': workspaceId, 'stage.id': { $in: removed } }, { $unset: { stage: '' } }, { session });
	}
	for (const stage of previous) {
		const renamed = nextById.get(stage.id);
		if (renamed && renamed.name !== stage.name) {
			await products.updateMany({ 'workspace_id': workspaceId, 'stage.id': stage.id }, { $set: { 'stage.name': renamed.name } }, { session });
		}
	}
};
