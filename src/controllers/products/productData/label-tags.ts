import { APIGatewayProxyResult } from "aws-lambda";
import { LabelTag, LegendItem } from "../../../types/products/label-tags";
import { ResponseWrapper } from "../../../utils/responseWrapper";
import { validateAllObjectIds, validateMissingFields, validateObjectIds, validateTab } from "../../../utils/validationUtils";
import { ObjectId } from "mongodb";
import { toPersistedUploadKey, withPersistedUploadKeys } from "../../../utils/s3-storage";

type LabelTagReturn = {
    updateQuery: Record<string, unknown>;
    updatedData: LabelTag | LabelTag[];
    error: APIGatewayProxyResult | null;
}

/**
 * @param {LabelTag} newLabelTag - The data for the label tag to add.
 * @param {string} tab - The current tab being updated.
 * @param {string} action - The action being performed.
 * @return {LabelTagReturn} An object containing the update query and updated data.
 */
export function addLabelTag(
	newLabelTag: LabelTag[],
	tab: string,
	action: string,
): LabelTagReturn {
	try {
		const isValidatedTab = validateTab(tab, 'label-tags', action);
		if (isValidatedTab) throw new Error(isValidatedTab.body);

		if (!Array.isArray(newLabelTag)) {
			throw new Error('Data for addLabelTag must be an array of label tags.');
		}

		const componentsWithIds = newLabelTag.map(label => ({
			...withPersistedUploadKeys(label, ['image', 'key', 'tagged_image', 'tagged_image_key']),
			_id: new ObjectId(),
		}));

		const updateQuery = { $push: { 'label_tags.data': { $each: componentsWithIds } } }
		const updatedData = componentsWithIds;

		return { updateQuery, updatedData, error: null }
	} catch (error) {
		if (error instanceof Error) return {
			updateQuery: {},
			updatedData: [],
			error: ResponseWrapper.badRequest(error.message),
		}

		return {
			updateQuery: {},
			updatedData: [],
			error: ResponseWrapper.internalServerError('Failed to add label tag'),
		}
	}
}

const labelArtworkKey = (tag: Pick<LabelTag, 'key' | 'image'>) =>
	toPersistedUploadKey(tag.key) || toPersistedUploadKey(tag.image) || '';

export const labelArtworkId = (tag: Pick<LabelTag, 'key' | 'image'>) =>
	labelArtworkKey(tag) || tag.image?.trim() || '';

/**
 * @param {LabelTag} updatedLabelTag - The updated data for the label tag.
 * @param {string} tab - The current tab being updated.
 * @param {string} action - The action being performed.
 * @param {LabelTag} existing - The stored label tag.
 * @return {LabelTagReturn} An object containing the update query and updated data.
 */
export function updateLabelTag(
	updatedLabelTag: Required<LabelTag>,
	tab: string,
	action: string,
	existing: LabelTag,
): LabelTagReturn {
	try {
		const isValidatedTab = validateTab(tab, 'label-tags', action);
		if (isValidatedTab) throw new Error(isValidatedTab.body);
        
		const missingFieldsValidation = validateMissingFields({
			id: updatedLabelTag.id,
			name: updatedLabelTag.name,
			type: updatedLabelTag.type,
		})
		if(missingFieldsValidation) throw new Error(missingFieldsValidation.body);

		const objectIdValidation =validateAllObjectIds({id: updatedLabelTag.id})
		if(objectIdValidation) throw new Error(objectIdValidation.body);

		const key = labelArtworkKey(updatedLabelTag);
		const artworkChanged = (updatedLabelTag.key !== undefined || updatedLabelTag.image !== undefined)
			&& labelArtworkId(updatedLabelTag) !== labelArtworkId(existing);
		const updateQuery = {
			$set: {
				'label_tags.data.$[elem].name': updatedLabelTag.name,
				...(updatedLabelTag.description !== undefined && {
					'label_tags.data.$[elem].description': updatedLabelTag.description,
				}),
				'label_tags.data.$[elem].type': updatedLabelTag.type,
				...(artworkChanged && {
					'label_tags.data.$[elem].image': '',
					'label_tags.data.$[elem].key': key,
				}),
			},
			...(artworkChanged && {
				$unset: {
					'label_tags.data.$[elem].tagged_image': '',
					'label_tags.data.$[elem].tagged_image_key': '',
					'label_tags.data.$[elem].annotation_state': '',
				},
			}),
			arrayFilters: [{ 'elem._id': new ObjectId(updatedLabelTag.id) }],
		};

		const updatedData = artworkChanged
			? { ...updatedLabelTag, key, image: '', tagged_image: '', tagged_image_key: '', annotation_state: undefined }
			: updatedLabelTag;

		return {updateQuery, updatedData, error: null}
	} catch (error) {
		if(error instanceof Error) return {updateQuery:{}, updatedData: {} as LabelTag, error: ResponseWrapper.badRequest(error.message)}

		return {updateQuery:{}, updatedData: {} as LabelTag, error: ResponseWrapper.internalServerError('Failed to update label tag')}
	}
}

/**
 * Handles the deletion of an existing label tag.
 * @param {LabelTag} labelTagId - The ID of the label tag to delete.
 * @param {string} tab - The current tab being updated.
 * @param {string} action - The action being performed.
 * @return {LabelTagReturn} An object containing the update query and any validation error.
 */
export function deleteLabelTag(
	labelTagId: LabelTag & { id: string },
	tab: string,
	action: string,
): LabelTagReturn {
	try {
		const isValidatedTab = validateTab(tab, 'label-tags', action);
		if (isValidatedTab) throw new Error(isValidatedTab.body);

		const missingFieldsValidation = validateMissingFields({
			id: labelTagId.id,
		});
		if (missingFieldsValidation) throw new Error(missingFieldsValidation.body);

		const objectIdValidation = validateObjectIds({
			id: labelTagId.id,
		});

		if (objectIdValidation) throw new Error(objectIdValidation.body);

		const updateQuery = {
			$pull: {
				'label_tags.data': { _id: new ObjectId(labelTagId.id) },
			},
		};

		return { updateQuery, updatedData: labelTagId, error: null };
	} catch (error) {
		if (error instanceof Error)
			return {
				updateQuery: {},
				updatedData: { id: labelTagId.id },
				error: ResponseWrapper.badRequest(error.message),
			};
		return {
			updateQuery: {},
			updatedData: { id: labelTagId.id },
			error: ResponseWrapper.internalServerError('Failed to delete label tag'),
		};
	}
}

/**
 * @param {object} inputData
 * @param {string} tab
 * @param {string} action
 * @return {LabelTagReturn}
 */
export function updateLabelTagTaggedImage(
	inputData: { id: string; tagged_image?: string; tagged_image_key?: string; annotation_state?: object },
	tab: string,
	action: string,
): Omit<LabelTagReturn, 'updatedData'> & { updatedData: { id: string; tagged_image?: string; tagged_image_key?: string; annotation_state?: object } } {
	try {
		const isValidatedTab = validateTab(tab, 'label-tags', action);
		if (isValidatedTab) throw new Error(isValidatedTab.body);

		const missingFieldsValidation = validateMissingFields({ id: inputData.id });
		if (missingFieldsValidation) throw new Error(missingFieldsValidation.body);

		const taggedImage = toPersistedUploadKey(inputData.tagged_image);
		const taggedImageKey = toPersistedUploadKey(inputData.tagged_image_key);

		if (!taggedImage && !taggedImageKey) {
			throw new Error('At least one of tagged_image or tagged_image_key is required.');
		}

		const objectIdValidation = validateAllObjectIds({ id: inputData.id });
		if (objectIdValidation) throw new Error(objectIdValidation.body);

		const setFields: Record<string, unknown> = {};

		if (taggedImage !== undefined) {
			setFields['label_tags.data.$[elem].tagged_image'] = taggedImage;
		}

		if (taggedImageKey !== undefined) {
			setFields['label_tags.data.$[elem].tagged_image_key'] = taggedImageKey;
		}

		if (inputData.annotation_state !== undefined) {
			setFields['label_tags.data.$[elem].annotation_state'] = inputData.annotation_state;
		}

		const updateQuery = {
			$set: setFields,
			arrayFilters: [{ 'elem._id': new ObjectId(inputData.id) }],
		};

		const updatedData = {
			id: inputData.id,
			tagged_image: taggedImage,
			tagged_image_key: taggedImageKey,
			annotation_state: inputData.annotation_state,
		};

		return { updateQuery, updatedData, error: null };
	} catch (error) {
		if (error instanceof Error)
			return {
				updateQuery: {},
				updatedData: { id: inputData.id, tagged_image: '', tagged_image_key: '', annotation_state: undefined },
				error: ResponseWrapper.badRequest(error.message),
			};
		return {
			updateQuery: {},
			updatedData: { id: inputData.id, tagged_image: '', tagged_image_key: '', annotation_state: undefined },
			error: ResponseWrapper.internalServerError('Failed to update label tag tagged image'),
		};
	}
}

/**
 * @param {object} inputData
 * @param {string} tab
 * @param {string} action
 * @return {LabelTagReturn}
 */
export function updateLabelTagLegend(
	inputData: { id: string; legend_items: LegendItem[] },
	tab: string,
	action: string,
): Omit<LabelTagReturn, 'updatedData'> & { updatedData: { id: string; legend_items: LegendItem[] } } {
	try {
		const isValidatedTab = validateTab(tab, 'label-tags', action);
		if (isValidatedTab) throw new Error(isValidatedTab.body);

		const missingFieldsValidation = validateMissingFields({
			id: inputData.id,
		});
		if (missingFieldsValidation) throw new Error(missingFieldsValidation.body);

		if (!inputData.legend_items) {
			throw new Error('Missing required field(s): legend_items');
		}

		if (!Array.isArray(inputData.legend_items)) {
			throw new Error('legend_items must be an array');
		}

		const objectIdValidation = validateAllObjectIds({ id: inputData.id });
		if (objectIdValidation) throw new Error(objectIdValidation.body);

		const updateQuery = {
			$set: {
				'label_tags.data.$[elem].legend_items': inputData.legend_items,
			},
			arrayFilters: [{ 'elem._id': new ObjectId(inputData.id) }],
		};

		const updatedData = { id: inputData.id, legend_items: inputData.legend_items };

		return { updateQuery, updatedData, error: null };
	} catch (error) {
		if (error instanceof Error)
			return {
				updateQuery: {},
				updatedData: { id: inputData.id, legend_items: [] },
				error: ResponseWrapper.badRequest(error.message),
			};
		return {
			updateQuery: {},
			updatedData: { id: inputData.id, legend_items: [] },
			error: ResponseWrapper.internalServerError('Failed to update label tag legend'),
		};
	}
}
