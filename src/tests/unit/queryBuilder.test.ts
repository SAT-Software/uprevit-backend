import { ObjectId } from 'mongodb';
import { describe, expect, it } from '@jest/globals';
import {
	buildAggregationPipeline,
	buildConditionsMatch,
	buildExportPipeline,
	validateCondition,
} from '../../utils/reports/queryBuilder';

describe('buildExportPipeline', () => {
	it('projects label tag completion state for report exports', () => {
		const pipeline = buildExportPipeline({
			workspaceId: new ObjectId().toString(),
			conditions: [],
		}, new ObjectId(), 1000);

		expect(pipeline[3]).toEqual({
			$project: expect.objectContaining({
				'label_tags.tab_completed': 1,
			}),
		});
	});

	it('filters report exports by Product Information device class', () => {
		const pipeline = buildExportPipeline({
			workspaceId: new ObjectId().toString(),
			conditions: [{
				id: 'class-filter',
				tab: 'product_information',
				field: 'class_of_device',
				operator: 'equals',
				value: 'EU MDR - Class IIa',
			}],
		}, new ObjectId(), 1000);

		expect(pipeline[1]).toEqual({
			$match: {
				$and: [{
					'product_information.data.class_of_device': /^EU MDR - Class IIa$/i,
				}],
			},
		});
	});
});

describe('buildAggregationPipeline', () => {
	it('filters reports by Product Information Basic UDI-DI', () => {
		const pipeline = buildAggregationPipeline({
			workspaceId: new ObjectId().toString(),
			conditions: [{
				id: 'udi-filter',
				tab: 'product_information',
				field: 'basic_udi_di',
				operator: 'contains',
				value: 'BUDI-123',
			}],
			pagination: {
				page: 1,
				limit: 10,
			},
		}, new ObjectId());

		expect(pipeline[1]).toEqual({
			$match: {
				$and: [{
					'product_information.data.basic_udi_di': /BUDI-123/i,
				}],
			},
		});
	});

	it('looks up department manager and archive state', () => {
		const pipeline = buildAggregationPipeline({
			workspaceId: new ObjectId().toString(),
			conditions: [{
				id: 'dept-mgr',
				tab: 'root',
				field: 'department_manager',
				operator: 'starts_with',
				value: 'Jane',
			}, {
				id: 'dept-arch',
				tab: 'root',
				field: 'department_is_archived',
				operator: 'equals',
				value: 'false',
			}],
			pagination: { page: 1, limit: 10 },
		}, new ObjectId());

		expect(pipeline[1]).toEqual({
			$lookup: expect.objectContaining({ from: 'departments', as: 'report_department' }),
		});
		expect(pipeline[3]).toEqual({
			$match: {
				$and: [
					{ department_manager: /^Jane/i },
					{ department_is_archived: { $ne: true } },
				],
			},
		});
	});

	it('looks up project manager and archive state', () => {
		const pipeline = buildAggregationPipeline({
			workspaceId: new ObjectId().toString(),
			conditions: [{
				id: 'proj-mgr',
				tab: 'root',
				field: 'project_manager',
				operator: 'ends_with',
				value: 'Smith',
			}, {
				id: 'proj-arch',
				tab: 'root',
				field: 'project_is_archived',
				operator: 'equals',
				value: 'true',
			}],
			pagination: { page: 1, limit: 10 },
		}, new ObjectId());

		expect(pipeline[1]).toEqual({
			$lookup: expect.objectContaining({ from: 'projects', as: 'report_project' }),
		});
		expect(pipeline[3]).toEqual({
			$match: {
				$and: [
					{ project_manager: /Smith$/i },
					{ project_is_archived: true },
				],
			},
		});
	});
});

describe('validateCondition and buildConditionsMatch', () => {
	it('validates and builds status in / not_in conditions', () => {
		const condition = {
			id: 'status-in',
			tab: 'root',
			field: 'status',
			operator: 'in' as const,
			value: ['draft', 'in_review'],
		};
		expect(validateCondition(condition)).toBeNull();
		expect(buildConditionsMatch([condition])).toEqual({
			$and: [{ status: { $in: [/^draft$/i, /^in_review$/i] } }],
		});

		expect(validateCondition({ ...condition, value: ['draft', 'invalid'] })).not.toBeNull();

		const notIn = { ...condition, operator: 'not_in' as const };
		expect(buildConditionsMatch([notIn])).toEqual({
			$and: [{ $nor: [{ status: { $in: [/^draft$/i, /^in_review$/i] } }] }],
		});
	});

	it('supports on_or_before and on_or_after date operators', () => {
		const onOrBefore = {
			id: 'date-1',
			tab: 'dates',
			field: 'target_date',
			operator: 'on_or_before' as const,
			value: '2026-06-15T00:00:00.000Z/2026-06-16T00:00:00.000Z',
		};
		const onOrAfter = {
			id: 'date-2',
			tab: 'dates',
			field: 'target_date',
			operator: 'on_or_after' as const,
			value: '2026-06-01T00:00:00.000Z/2026-06-02T00:00:00.000Z',
		};
		expect(validateCondition(onOrBefore)).toBeNull();
		expect(validateCondition(onOrAfter)).toBeNull();
		expect(buildConditionsMatch([onOrBefore, onOrAfter])).toEqual({
			$and: [
				{ $expr: { $and: [{ $ne: [expect.any(Object), null] }, { $lt: [expect.any(Object), new Date('2026-06-16T00:00:00.000Z')] }] } },
				{ $expr: { $gte: [expect.any(Object), new Date('2026-06-01T00:00:00.000Z')] } },
			],
		});
	});

	it('supports product specifications and operational parameters workbook filters', () => {
		const specCompleted = {
			id: 'spec-1',
			tab: 'product_data',
			field: 'tab_completed',
			operator: 'equals' as const,
			value: 'true',
		};
		const specHasData = {
			id: 'spec-2',
			tab: 'product_data',
			field: 'has_data',
			operator: 'equals' as const,
			value: 'true',
		};
		const opText = {
			id: 'op-1',
			tab: 'operational_parameters',
			field: 'cell_text',
			operator: 'contains' as const,
			value: 'voltage',
		};
		expect(validateCondition(specCompleted)).toBeNull();
		expect(validateCondition(specHasData)).toBeNull();
		expect(validateCondition(opText)).toBeNull();

		const match = buildConditionsMatch([specCompleted, specHasData, opText]);
		expect(match.$and[0]).toEqual({ 'product_data.tab_completed': true });
		expect(match.$and[1]).toHaveProperty('$expr.$gt');
		expect(JSON.stringify(match.$and[1])).toContain('$$wb.sheets');
		expect(match.$and[2]).toHaveProperty('$expr.$anyElementTrue');
		expect(JSON.stringify(match.$and[2])).toContain('$$this.data.cells');
	});

	it('supports contributor_count, label_components.has_image, and label_tags.has_tagged_image', () => {
		const countCond = {
			id: 'contrib-count',
			tab: 'team',
			field: 'contributor_count',
			operator: 'gte' as const,
			value: '2',
		};
		const hasImg = {
			id: 'comp-img',
			tab: 'label_components',
			field: 'has_image',
			operator: 'equals' as const,
			value: 'true',
		};
		const hasTagged = {
			id: 'tag-img',
			tab: 'label_tags',
			field: 'has_tagged_image',
			operator: 'equals' as const,
			value: 'true',
		};
		expect(validateCondition(countCond)).toBeNull();
		expect(validateCondition(hasImg)).toBeNull();
		expect(validateCondition(hasTagged)).toBeNull();

		expect(buildConditionsMatch([countCond])).toEqual({
			$and: [{ $expr: { $gte: [{ $size: { $ifNull: ['$contributor_user_ids', []] } }, 2] } }],
		});
		expect(buildConditionsMatch([hasImg])).toEqual({
			$and: [{
				'label_components.data': {
					$elemMatch: {
						$or: [
							{ image: { $type: 'string', $regex: /\S/ } },
							{ key: { $type: 'string', $regex: /\S/ } },
						],
					},
				},
			}],
		});
		expect(buildConditionsMatch([hasTagged])).toEqual({
			$and: [{
				'label_tags.data': {
					$elemMatch: {
						$or: [
							{ tagged_image: { $type: 'string', $regex: /\S/ } },
							{ tagged_image_key: { $type: 'string', $regex: /\S/ } },
						],
					},
				},
			}],
		});
	});
});
