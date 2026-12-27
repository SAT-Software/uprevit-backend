import { AuditAction, AuditLogV2Change } from '../models/auditLogV2';

type SummaryContext = {
	eventKey: string;
	action: AuditAction;
	changes: AuditLogV2Change[];
	meta?: Record<string, unknown>;
};

type SummaryBuilder = (context: SummaryContext) => string;

const pickText = (meta: Record<string, unknown> | undefined, keys: string[]): string | undefined => {
	if (!meta) return undefined;

	for (const key of keys) {
		const value = meta[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}

	return undefined;
};

const pickChangeText = (
	changes: AuditLogV2Change[],
	paths: string[],
	side: 'from' | 'to',
): string | undefined => {
	const change = changes.find((entry) => paths.includes(entry.path));
	if (!change) return undefined;

	const value = side === 'from' ? change.from : change.to;
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const formatFieldName = (path: string) => {
	const normalized = path
		.split('.')
		.at(-1)
		?.replace(/_/g, ' ')
		.replace(/\[(\d+)\]/g, '');

	return normalized ?? path;
};

const listChangedFields = (changes: AuditLogV2Change[]) => {
	if (!changes.length) return '';

	const labels = Array.from(new Set(changes.map((change) => formatFieldName(change.path)))).filter(Boolean);
	if (!labels.length) return '';

	return ` (${labels.slice(0, 4).join(', ')}${labels.length > 4 ? ', ...' : ''})`;
};

const subjectForScope = (eventKey: string) => {
	if (eventKey.startsWith('department.')) return 'department';
	if (eventKey.startsWith('project.')) return 'project';
	if (eventKey.startsWith('product.')) return 'product';
	if (eventKey.startsWith('source_files.')) return 'source item';
	if (eventKey.startsWith('workflow.')) return 'workflow';
	if (eventKey.startsWith('member.')) return 'member';
	if (eventKey.startsWith('workspace.')) return 'workspace';
	return 'record';
};

const productItemSummary = (
	verb: 'added' | 'updated' | 'deleted',
	label: string,
	changes: AuditLogV2Change[],
) => `${verb} ${label}${verb === 'updated' ? listChangedFields(changes) : ''}`;

const workflowLabel = (meta: Record<string, unknown> | undefined) => {
	const number = pickText(meta, ['workflowNumber']);
	const name = pickText(meta, ['workflowName']);
	return `${number ? ` ${number}` : ''}${name ? ` "${name}"` : ''}`;
};

const summaryBuilders: Record<string, SummaryBuilder> = {
	'department.created': ({ meta }) => {
		const name = pickText(meta, ['departmentName', 'name']);
		return `created department${name ? ` "${name}"` : ''}`;
	},
	'department.updated': ({ meta, changes }) => {
		const name = pickText(meta, ['departmentName', 'name']);
		return `updated department${name ? ` "${name}"` : ''}${listChangedFields(changes)}`;
	},
	'department.archived': ({ meta }) => {
		const name = pickText(meta, ['departmentName', 'name']);
		return `archived department${name ? ` "${name}"` : ''}`;
	},
	'department.restored': ({ meta }) => {
		const name = pickText(meta, ['departmentName', 'name']);
		return `restored department${name ? ` "${name}"` : ''}`;
	},
	'project.created': ({ meta }) => {
		const name = pickText(meta, ['projectName', 'name']);
		return `created project${name ? ` "${name}"` : ''}`;
	},
	'project.updated': ({ meta, changes }) => {
		const name = pickText(meta, ['projectName', 'name']);
		return `updated project${name ? ` "${name}"` : ''}${listChangedFields(changes)}`;
	},
	'project.archived': ({ meta }) => {
		const name = pickText(meta, ['projectName', 'name']);
		return `archived project${name ? ` "${name}"` : ''}`;
	},
	'project.restored': ({ meta }) => {
		const name = pickText(meta, ['projectName', 'name']);
		return `restored project${name ? ` "${name}"` : ''}`;
	},
	'product.created': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `created product${name ? ` "${name}"` : ''}`;
	},
	'product.updated': ({ meta, changes }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `updated product${name ? ` "${name}"` : ''}${listChangedFields(changes)}`;
	},
	'product.submitted': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `submitted product${name ? ` "${name}"` : ''}`;
	},
	'product.released': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `submitted and released product${name ? ` "${name}"` : ''}`;
	},
	'product.released_by_workflow': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		const number = pickText(meta, ['workflowNumber']);
		return `released product${name ? ` "${name}"` : ''}${number ? ` through workflow ${number}` : ''}`;
	},
	'product.stage.changed': ({ meta, changes }) => {
		const name = pickText(meta, ['productName', 'name']);
		const to = pickChangeText(changes, ['stage'], 'to');
		const product = name ? ` of "${name}"` : '';
		return to ? `set the stage${product} to "${to}"` : `cleared the stage${product}`;
	},
	'product.returned_to_draft': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `returned product${name ? ` "${name}"` : ''} to draft`;
	},
	'product.archived': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `archived product${name ? ` "${name}"` : ''}`;
	},
	'product.restored': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		return `restored product${name ? ` "${name}"` : ''}`;
	},
	'product.owner.changed': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		const member = pickText(meta, ['memberName']);
		return `made ${member ?? 'a member'} the Product Owner${name ? ` of "${name}"` : ''}`;
	},
	'product.contributor.added': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		const member = pickText(meta, ['memberName']);
		return `added ${member ?? 'a member'} as a contributor${name ? ` to "${name}"` : ''}`;
	},
	'product.contributor.removed': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		const member = pickText(meta, ['memberName']);
		return `removed ${member ?? 'a member'} as a contributor${name ? ` from "${name}"` : ''}`;
	},
	'product.version.created': ({ meta }) => {
		const name = pickText(meta, ['productName', 'name']);
		const fromVersion = meta?.fromVersion;
		const toVersion = meta?.toVersion;
		const versionText = typeof fromVersion === 'number' && typeof toVersion === 'number'
			? ` from v${fromVersion} to v${toVersion}`
			: '';
		return `created a new version${versionText}${name ? ` for product "${name}"` : ''}`;
	},
	'product.product_information.updated': ({ changes }) =>
		`updated product information${listChangedFields(changes)}`,
	'product.product_information.custom_field.added': () =>
		'added custom field in product information',
	'product.product_information.custom_field.updated': ({ changes }) =>
		`updated custom field in product information${listChangedFields(changes)}`,
	'product.product_information.custom_field.deleted': () =>
		'deleted custom field from product information',
	'product.product_information.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} product information tab as complete`,
	'product.compliance_item.added': () => productItemSummary('added', 'compliance item', []),
	'product.compliance_item.updated': ({ changes }) => productItemSummary('updated', 'compliance item', changes),
	'product.compliance_item.deleted': () => productItemSummary('deleted', 'compliance item', []),
	'product.compliance_information.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} compliance information tab as complete`,
	'product.languages_information.updated': ({ changes }) =>
		`updated languages information${listChangedFields(changes)}`,
	'product.label_component.added': () => productItemSummary('added', 'label component', []),
	'product.label_component.updated': ({ changes }) => productItemSummary('updated', 'label component', changes),
	'product.label_component.deleted': () => productItemSummary('deleted', 'label component', []),
	'product.label_components.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} label components tab as complete`,
	'product.symbol_graphic.added': () => productItemSummary('added', 'symbol/graphic item', []),
	'product.symbol_graphic.updated': ({ changes }) => productItemSummary('updated', 'symbol/graphic item', changes),
	'product.symbol_graphic.deleted': () => productItemSummary('deleted', 'symbol/graphic item', []),
	'product.symbol_graphics.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} symbols and graphics tab as complete`,
	'product.product_specification.added': () => productItemSummary('added', 'product specification data', []),
	'product.product_specification.updated': ({ changes }) => productItemSummary('updated', 'product specification data', changes),
	'product.product_specification.deleted': () => productItemSummary('deleted', 'product specification data', []),
	'product.product_specifications.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} product specifications tab as complete`,
	'product.operational_parameter.added': () => productItemSummary('added', 'operational parameter data', []),
	'product.operational_parameter.updated': ({ changes }) => productItemSummary('updated', 'operational parameter data', changes),
	'product.operational_parameter.deleted': () => productItemSummary('deleted', 'operational parameter data', []),
	'product.operational_parameters.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} operational parameters tab as complete`,
	'product.label_tag.added': () => productItemSummary('added', 'label tag', []),
	'product.label_tag.updated': ({ changes }) => productItemSummary('updated', 'label tag', changes),
	'product.label_tag.deleted': () => productItemSummary('deleted', 'label tag', []),
	'product.label_tag.tagged_image.updated': ({ changes }) =>
		`updated label tag tagged image${listChangedFields(changes)}`,
	'product.label_tag.legend.updated': ({ changes }) =>
		`updated label tag legend${listChangedFields(changes)}`,
	'product.label_tags.completion.updated': ({ meta }) =>
		`${meta?.tabCompleted ? 'marked' : 'unmarked'} label tags tab as complete`,
	'source_files.folder.created': ({ meta }) => {
		const folder = pickText(meta, ['folderName', 'name']);
		const product = pickText(meta, ['productName']);
		if (folder && product) return `created folder "${folder}" linked to "${product}"`;
		return `created folder${folder ? ` "${folder}"` : ''}`;
	},
	'source_files.folder.renamed': ({ meta }) => {
		const from = pickText(meta, ['fromName']);
		const to = pickText(meta, ['toName', 'folderName', 'name']);
		if (from && to) return `renamed folder from "${from}" to "${to}"`;
		return `renamed folder${to ? ` to "${to}"` : ''}`;
	},
	'source_files.folder.deleted': ({ meta }) => `deleted folder${pickText(meta, ['folderName', 'name']) ? ` "${pickText(meta, ['folderName', 'name'])}"` : ''}`,
	'source_files.folder.product_linked': ({ meta, changes }) => {
		const folder = pickText(meta, ['folderName', 'name']);
		const product = pickText(meta, ['toProductName', 'productName'])
			?? pickChangeText(changes, ['product', 'product_id'], 'to');
		if (folder && product) return `linked folder "${folder}" to "${product}"`;
		return `linked folder${folder ? ` "${folder}"` : ''} to a product`;
	},
	'source_files.folder.product_unlinked': ({ meta, changes }) => {
		const folder = pickText(meta, ['folderName', 'name']);
		const product = pickText(meta, ['fromProductName', 'productName'])
			?? pickChangeText(changes, ['product', 'product_id'], 'from');
		if (folder && product) return `unlinked folder "${folder}" from "${product}"`;
		return `unlinked folder${folder ? ` "${folder}"` : ''} from product`;
	},
	'source_files.file.uploaded': ({ meta }) => `uploaded file${pickText(meta, ['fileName', 'name']) ? ` "${pickText(meta, ['fileName', 'name'])}"` : ''}`,
	'workflow.started': ({ meta }) => `started workflow${workflowLabel(meta)}`,
	'workflow.completed': ({ meta }) => `completed workflow${workflowLabel(meta)}`,
	'workflow.rejected': ({ meta }) => `rejected workflow${workflowLabel(meta)}`,
	'workflow.cancelled': ({ meta }) => `cancelled workflow${workflowLabel(meta)}`,
	'workflow.approver_replaced': ({ meta, changes }) => {
		const from = pickChangeText(changes, ['assignments.userId'], 'from');
		const to = pickChangeText(changes, ['assignments.userId'], 'to');
		return `replaced approver${from ? ` ${from}` : ''}${to ? ` with ${to}` : ''} in workflow${workflowLabel(meta)}`;
	},
	'workflow.deleted': ({ meta }) => {
		const number = pickText(meta, ['workflowNumber']);
		const name = pickText(meta, ['workflowName']);
		return `deleted workflow draft${number ? ` ${number}` : ''}${name ? ` "${name}"` : ''}`;
	},
	'source_files.file.deleted': ({ meta }) => `deleted file${pickText(meta, ['fileName', 'name']) ? ` "${pickText(meta, ['fileName', 'name'])}"` : ''}`,
	'source_files.file.restored': ({ meta }) => `restored file "${pickText(meta, ['name'])}"`,
	'source_files.folder.restored': ({ meta }) => `restored folder "${pickText(meta, ['name'])}"`,
	'workspace.created': ({ meta }) => {
		const name = pickText(meta, ['workspaceName', 'name']);
		return `created workspace${name ? ` "${name}"` : ''}`;
	},
	'workspace.updated': ({ changes, meta }) => {
		const name = pickText(meta, ['workspaceName', 'name']);
		return `updated workspace settings${name ? ` for "${name}"` : ''}${listChangedFields(changes)}`;
	},
	'workspace.subscription.cancelled': ({ changes }) => {
		const endsAt = pickChangeText(changes, ['subscription_ends_at'], 'to');
		return `cancelled the subscription${endsAt ? `, ending ${endsAt.slice(0, 10)}` : ''}`;
	},
	'workspace.subscription.kept': () => 'kept the subscription',
	'member.created': ({ meta }) => `added ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'} to the workspace`,
	'member.invited': ({ meta }) => `invited ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'} to the workspace`,
	'member.reactivated': ({ meta }) => `re-invited ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'} to the workspace`,
	'member.profile.updated': ({ meta }) => `updated the profile of ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'}`,
	'member.profile.completed': ({ meta }) => `${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'} completed their profile`,
	'member.access.changed': ({ meta, changes }) =>
		`changed access for ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'}${listChangedFields(changes)}`,
	'member.removed': ({ meta }) => `removed ${pickText(meta, ['memberName', 'memberEmail']) ?? 'a member'} from the workspace`,
};

export const buildAuditEventSummary = (context: SummaryContext): string => {
	const builder = summaryBuilders[context.eventKey];
	const summary = builder
		? builder(context)
		: (() => {
			const subject = subjectForScope(context.eventKey);
			const changed = listChangedFields(context.changes);

			switch (context.action) {
			case 'create':
				return `created ${subject}`;
			case 'update':
				return `updated ${subject}${changed}`;
			case 'delete':
				return `deleted ${subject}`;
			case 'archive':
				return `archived ${subject}`;
			case 'restore':
				return `restored ${subject}`;
			case 'submit':
				return `submitted ${subject}`;
			case 'move':
				return `moved ${subject}`;
			case 'link':
				return `linked ${subject}`;
			case 'unlink':
				return `unlinked ${subject}`;
			default:
				return `updated ${subject}`;
			}
		})();

	return summary.charAt(0).toUpperCase() + summary.slice(1);
};
