import type { ObjectId } from 'mongodb';
import type { Workspace } from '../models/workspace';
import { REPORT_SECTIONS, type ConditionLogic, type QueryCondition, type QueryOperator } from '../types/reports';
import { getDb } from './db';
import { PRODUCT_TABS } from './productTabs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type ExportTone = 'gray' | 'blue' | 'amber' | 'green' | 'red' | 'violet';

export const EXPORT_TONES: Record<ExportTone, { fill: string; text: string }> = {
	gray: { fill: '#F6F6F6', text: '#525252' },
	blue: { fill: '#EFF4FF', text: '#1D4ED8' },
	amber: { fill: '#FFFBEB', text: '#B45309' },
	green: { fill: '#ECFDF5', text: '#047857' },
	red: { fill: '#FEF2F2', text: '#B91C1C' },
	violet: { fill: '#F6F6F6', text: '#171717' },
};

export const PRODUCT_STATUSES = ['draft', 'submitted', 'in_review', 'released', 'obsolete'];

const STATUS_TONES: Record<string, ExportTone> = {
	draft: 'gray',
	submitted: 'blue',
	in_review: 'amber',
	released: 'green',
	obsolete: 'red',
};

export const statusTone = (status?: string): ExportTone => STATUS_TONES[status ?? ''] ?? 'gray';

export const statusLabel = (status?: string): string => {
	const text = (status ?? '').replace(/_/g, ' ').trim();
	return text ? text[0].toUpperCase() + text.slice(1) : '';
};

const toDate = (value?: Date | string | null): Date | undefined => {
	if (!value) return undefined;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date;
};

export const formatExportDate = (value?: Date | string | null): string => {
	const date = toDate(value);
	return date ? `${String(date.getUTCDate()).padStart(2, '0')} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}` : '';
};

export const formatExportTimestamp = (value: Date = new Date()): string =>
	`${formatExportDate(value)}, ${String(value.getUTCHours()).padStart(2, '0')}:${String(value.getUTCMinutes()).padStart(2, '0')} UTC`;

export const listText = (value: unknown): string => (Array.isArray(value) ? value.filter(Boolean).join(', ') : '');

export const yesNo = (value: unknown): string => (value === undefined || value === null ? '' : value ? 'Yes' : 'No');

export type ReportExportContext = {
	workspaceName?: string;
	conditions?: QueryCondition[];
	conditionLogic?: ConditionLogic;
};

export const getExportWorkspaceName = async (workspaceId: ObjectId): Promise<string> => {
	const db = await getDb();
	const workspace = await db.collection<Workspace>('workspaces').findOne({ _id: workspaceId }, { projection: { workspaceName: 1 } });
	return workspace?.workspaceName ?? '';
};

const PRODUCT_TAB_LABELS: Record<string, string> = Object.fromEntries(
	PRODUCT_TABS.map((tab) => [tab.field, tab.label]),
);

const FILTER_FIELD_LABELS: Record<string, string> = {
	status: 'Status',
	stage: 'Stage',
	is_archived: 'Archived',
	is_latest: 'Latest Version',
	product_name: 'Product Name',
	product_description: 'Product Description',
	product_plan_number: 'Product Plan Number',
	version: 'Version',
	department_name: 'Department Name',
	department_description: 'Department Description',
	department_manager: 'Department Manager',
	department_is_archived: 'Department Archived',
	project_name: 'Project Name',
	project_description: 'Project Description',
	project_number: 'Project Number',
	project_manager: 'Project Manager',
	project_is_archived: 'Project Archived',
	created_at: 'Created Date',
	target_date: 'Target Date',
	actual_completion_date: 'Completion Date',
	released_at: 'Released Date',
	obsoleted_at: 'Obsoleted Date',
	archived_at: 'Archived Date',
	owner: 'Owner',
	contributors: 'Contributors',
	contributor_count: 'Contributor Count',
	in_active_workflow: 'In Active Workflow',
	released_by_workflow: 'Released by Workflow',
	legacy_release: 'Legacy Release',
	completed_tab: 'Completed Tab',
	complete_count: 'Completed Sections',
	market_geography: 'Market / Geography',
	country_of_origin: 'Country of Origin',
	commercial_clinical: 'Commercial / Clinical',
	manufacturing_location: 'Manufacturing Location',
	oem_contract_manufacturer: 'OEM / Contract Manufacturer',
	class_of_device: 'Class of Device',
	basic_udi_di: 'Basic UDI-DI',
	label: 'Custom Field Label',
	value: 'Custom Field Value',
	standard: 'Standard',
	standard_description: 'Standard Description',
	code: 'Language Code',
	name: 'Name',
	country: 'Country',
	entity: 'Entity Type',
	text: 'Symbol / Graphic Text',
	description: 'Description',
	label_presence: 'Label Presence',
	text_present: 'Text Present',
	standard_ref_number: 'Standard Ref Number',
	is_standard: 'Standard Symbol',
	count: 'Count',
	component_type: 'Component Type',
	component_number: 'Component Number',
	component_description: 'Component Description',
	label_type: 'Label Type',
	dimensions: 'Dimensions',
	print_direction: 'Print Direction',
	has_image: 'Has Image',
	tab_completed: 'Tab Completed',
	has_data: 'Has Data',
	cell_text: 'Workbook Cell Text',
	type: 'Type',
	legend_text: 'Legend Text',
	has_tagged_image: 'Has Tagged Image',
	item_count: 'Item Count',
};

const FILTER_OPERATOR_LABELS: Record<QueryOperator, string> = {
	equals: 'equals',
	not_equals: 'does not equal',
	contains: 'contains',
	not_contains: 'does not contain',
	starts_with: 'starts with',
	ends_with: 'ends with',
	in: 'is one of',
	not_in: 'is not one of',
	exists: 'has a value',
	not_exists: 'is empty',
	contains_any: 'contains any of',
	contains_all: 'contains all of',
	gt: 'is greater than',
	gte: 'is at least',
	lt: 'is less than',
	lte: 'is at most',
	on: 'is on',
	before: 'is before',
	after: 'is after',
	on_or_before: 'is on or before',
	on_or_after: 'is on or after',
};

const BOOLEAN_FIELD_TYPES = new Set(['boolean', 'presence', 'asset_presence', 'workbook_presence']);

const FIELD_TYPES: Record<string, string> = Object.fromEntries(
	Object.values(REPORT_SECTIONS).flatMap((section) =>
		Object.entries(section.fields).map(([field, def]) => [field, def.type]),
	),
);

const humanizeKey = (key: string): string =>
	key
		.replace(/_/g, ' ')
		.trim()
		.replace(/\b\w/g, (char) => char.toUpperCase());

export type ReportFilter = { field: string; operator: string; value: string; join?: ConditionLogic };

export const describeReportFilters = ({ conditions = [], conditionLogic }: ReportExportContext): ReportFilter[] => {
	const perCondition = conditions.some((condition) => condition.logic);
	return conditions.map((condition, index) => {
		const fieldType = FIELD_TYPES[condition.field];
		const values = (Array.isArray(condition.value) ? condition.value : [condition.value ?? '']).map((raw) => {
			const value = String(raw);
			if (condition.field === 'status') return statusLabel(value);
			if (fieldType === 'tab') return PRODUCT_TAB_LABELS[value] ?? humanizeKey(value);
			if (BOOLEAN_FIELD_TYPES.has(fieldType ?? '')) {
				if (value === 'true') return 'Yes';
				if (value === 'false') return 'No';
			}
			return value;
		});
		const next = conditions[index + 1];
		return {
			field: FILTER_FIELD_LABELS[condition.field] ?? humanizeKey(condition.field),
			operator: FILTER_OPERATOR_LABELS[condition.operator] ?? humanizeKey(condition.operator).toLowerCase(),
			value: ['exists', 'not_exists'].includes(condition.operator) ? '' : values.filter(Boolean).join(', '),
			...(next ? { join: (perCondition ? next.logic : conditionLogic) || 'AND' } : {}),
		};
	});
};
