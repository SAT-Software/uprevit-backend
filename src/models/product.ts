import type { ProductCapabilities } from '../utils/productAccess';
import { ObjectId } from 'mongodb';
import { AuditLog } from './auditLog';
import type { User } from './user';

export type ProductStatus = 'draft' | 'submitted' | 'in_review' | 'released' | 'obsolete';

export type ProductStageRef = {
	id: string;
	name: string;
};

export type ProductTeamMember = {
	_id: ObjectId;
	name: string;
	email: string;
	profileAvatar?: string;
	status?: User['status'];
};

export type ProductData ={
	data: {
			_id?: ObjectId;
			workspace_id: ObjectId;
			project_id: ObjectId;
			department_id?: ObjectId;
			product_plan_number: string;
			product_name: string;
			product_description: string;
			version: number;
			product_lineage_id?: ObjectId;
			is_latest: boolean;
			parent_id?: ObjectId | null;
			target_date?: Date | null;
			actual_completion_date?: Date | null;
			status: ProductStatus;
			stage?: ProductStageRef | null;
			complete_count?: number;
			owner_user_id?: ObjectId;
			contributor_user_ids?: ObjectId[];
			owner?: ProductTeamMember | null;
			contributors?: ProductTeamMember[];
			active_workflow?: { id: ObjectId; numberLabel: string } | null;
			released_version?: { id: ObjectId; version: number } | null;
			is_archived?: boolean;
			capabilities?: ProductCapabilities;
		}
}

export type ProductInformation = {
	product_data: ProductData,
	data: {
			market_geography: string;
			country_of_origin: string;
			oem_contract_manufacturer: string;
			commercial_clinical: string;
			manufacturing_location: string;
			class_of_device?: string;
			basic_udi_di?: string;
			custom_fields?: Array<{
				_id: ObjectId;
				parent_id?: string | null;
				label: string;
				value: string;
			}>;
		};
	custom_fields?: Array<{
		_id: ObjectId;
		parent_id?: string | null;
		label: string;
		value: string;
	}>;
	tab_completed: boolean;
};

export type ComplianceInformation = {
	product_data: ProductData,
	data: Array<{
			_id: ObjectId;
			standard: string;
			standard_description: string;
	}>;
	tab_completed: boolean;
};

export type LanguagesInformation = {
	product_data: ProductData,
	data: Array<{
			code: string;
			name: string;
			country?: string;
	}>;
};

export type LabelComponents = {
	product_data: ProductData,
	data: Array<{
			_id: ObjectId;
			image?: string | null;
			key?: string;
			dimensions?: string;
			label_type?: string[];
			component_number: string;
			component_type: string;
			component_description: string;
			print_direction?: string;
	}>;
	tab_completed: boolean;
};

export type SymbolsGraphics = {
	product_data: ProductData,
	data: Array<{
			_id: ObjectId;
			image: string;
			key?: string;
			text: string;
			description?: string;
			text_present?: boolean;
			label_presence: string[];
			entity: 'Symbols' | 'Schematics' | 'Barcodes' | 'Other Components';
			count?: number;
			standard_symbol_id?: string;
			standard_ref_number?: string;
	}>;
	tab_completed: boolean;
};

export type ExcelData = {
	product_data: ProductData,
	data: {
			_id: ObjectId;
			workbook_data: {};
	};
	tab_completed: boolean;
};

export type LabelTags = {
	product_data: ProductData,
	data: Array<{
			_id: ObjectId;
			name?: string;
			description?: string;
			type?: string;
			image?: string;
			key?: string;
			tagged_image?: string;
			tagged_image_key?: string;
			annotation_state?: object;
			legend_items?: Array<{
				id: string;
				shape: string;
				strokeStyle?: string;
				strokeColor?: string;
				strokeWidth?: number;
				fillColor?: string;
				fillOpacity?: number;
				text: string;
			}>;
	}>;
	tab_completed: boolean;
};

export type Product = {
	_id?: ObjectId;
	workspace_id: ObjectId;
	project_id: ObjectId;
	department_id?: ObjectId;
	product_plan_number: string;
	product_name: string;
	product_description: string;
	version: number;
	is_latest: boolean;
	parent_id?: ObjectId | null;
	target_date?: Date | null;
	actual_completion_date?: Date | null;
	status: ProductStatus;
	stage?: ProductStageRef;
	product_lineage_id?: ObjectId;
	is_archived?: boolean;
	archived_at?: Date;
	archived_by?: ObjectId;
	released_at?: Date;
	obsoleted_at?: Date;
	legacy_release?: boolean;
	released_by_workflow_id?: ObjectId;
	active_workflow_id?: ObjectId;
	content_revision?: number;
	owner_user_id?: ObjectId;
	contributor_user_ids?: ObjectId[];
	complete_count?: number;
	product_information: ProductInformation;
	compliance_information: ComplianceInformation;
	languages_information: LanguagesInformation;
	label_components: LabelComponents;
	symbols_graphics: SymbolsGraphics;
	product_data: ExcelData;
	operational_parameters: ExcelData;
	label_tags: LabelTags;
	auditLogs?: AuditLog[];
};
