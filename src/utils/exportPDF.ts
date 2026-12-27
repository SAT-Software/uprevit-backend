import { PDFDocument } from "pdf-lib";
import { Product } from "../models/product";
import transformUniverExcelData, { columnToLetter } from "./transformUniverExcelData";
import { logError } from "./logger";
import { formatExportDate, listText, statusLabel, statusTone, yesNo } from "./exportFormatting";
import { CONTENT_WIDTH, PdfCell, PdfColumn, PdfImageAsset, createPdfLayout } from "./pdfLayout";
import {
	fetchExportImage,
	getPreferredLabelTagImageUrl,
	isLikelyWebpUrl,
	isWebpBytes,
	loadSignedUrlMap,
	resolveImageUrl,
	WORKBOOK_TAB_SOURCES,
	type WorkbookTabTarget,
} from "./productExportAssets";

const IMAGE_EMBED_CONCURRENCY = 5;
const MIN_WORKBOOK_COLUMN_WIDTH = 64;
const MAX_WORKBOOK_COLUMN_WIDTH = 260;
const COLUMN_TYPE_LABELS: Record<string, string> = { constant: "Constant", variable: "Variable", na: "N/A" };


const getImageFormat = (
	bytes: Uint8Array,
	contentType: string | null,
	url: string,
): "png" | "jpg" | "webp" | null => {
	const normalizedContentType = (contentType || "").toLowerCase();

	if (normalizedContentType.includes("image/webp") || isLikelyWebpUrl(url) || isWebpBytes(bytes)) {
		return "webp";
	}

	if (normalizedContentType.includes("image/png")) return "png";
	if (normalizedContentType.includes("image/jpeg") || normalizedContentType.includes("image/jpg")) return "jpg";

	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "png";
	}

	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";

	return null;
};


const embedImageAsset = async (
	pdfDoc: PDFDocument,
	url: string,
): Promise<PdfImageAsset> => {
	if (isLikelyWebpUrl(url)) return { placeholderText: "Image format not supported" };

	try {
		const fetched = await fetchExportImage(url);
		if (!fetched) return { placeholderText: "Image unavailable" };

		const { bytes } = fetched;
		const format = getImageFormat(bytes, fetched.contentType, url);

		if (format === "webp") return { placeholderText: "Image format not supported" };
		if (format === "png") return { image: await pdfDoc.embedPng(bytes) };
		if (format === "jpg") return { image: await pdfDoc.embedJpg(bytes) };

		return { placeholderText: "Unsupported image" };
	} catch {
		return { placeholderText: "Image unavailable" };
	}
};

const preloadEmbeddedAssets = async (
	pdfDoc: PDFDocument,
	urls: string[],
): Promise<Map<string, PdfImageAsset>> => {
	const uniqueUrls = [...new Set(urls.filter(Boolean))];
	const entries: Array<readonly [string, PdfImageAsset]> = [];

	for (let i = 0; i < uniqueUrls.length; i += IMAGE_EMBED_CONCURRENCY) {
		const chunk = uniqueUrls.slice(i, i + IMAGE_EMBED_CONCURRENCY);
		const chunkEntries = await Promise.all(
			chunk.map(async (url) => [url, await embedImageAsset(pdfDoc, url)] as const),
		);
		entries.push(...chunkEntries);
	}

	return new Map(entries);
};

const groupWorkbookColumns = (widths: number[]): number[][] => {
	const minWidths = widths.map((width) => Math.max(MIN_WORKBOOK_COLUMN_WIDTH, width * 0.65));
	const groups: number[][] = [];
	let current: number[] = [];
	let used = 0;
	minWidths.forEach((width, col) => {
		if (current.length && used + width > CONTENT_WIDTH) {
			groups.push(current);
			current = col > 0 ? [0] : [];
			used = current.reduce((sum, index) => sum + minWidths[index], 0);
		}
		current.push(col);
		used += width;
	});
	if (current.length) groups.push(current);
	return groups;
};

type PdfWorkbookSection = { title: string; sheets: ReturnType<typeof transformUniverExcelData>["sheets"] };

/**
 * Renders documentation workbook tabs as PDF sections.
 * @param {Awaited<ReturnType<typeof createPdfLayout>>} layout PDF layout
 * @param {PdfWorkbookSection[]} workbooks Tabs to render
 */
const renderWorkbookSections = (layout: Awaited<ReturnType<typeof createPdfLayout>>, workbooks: PdfWorkbookSection[]) => {
	workbooks.forEach(({ title, sheets }) => {
		layout.heading(title);
		if (!sheets.length) layout.table([{ label: "Data", weight: 1 }], [], { emptyText: `No ${title.toLowerCase()} added.` });
		sheets.forEach((sheet) => {
			const headerOffset = sheet.headerOffset ?? 1;
			const colCount = Math.max(1, ...sheet.data.map((row) => row.length));
			const widths = Array.from({ length: colCount }, (_, col) => Math.min(MAX_WORKBOOK_COLUMN_WIDTH, Math.max(MIN_WORKBOOK_COLUMN_WIDTH, (sheet.columnWidths?.[col] ?? 150) * 0.75)));
			const typeRow = headerOffset > 1 ? sheet.data[1] : undefined;
			const hasTypes = Boolean(typeRow?.some((value) => value !== null && value !== ""));
			const bodyRows = sheet.data.slice(headerOffset);
			const groups = groupWorkbookColumns(widths);
			groups.forEach((group, groupIndex) => {
				const start = group[groupIndex === 0 ? 0 : 1] ?? group[0];
				const end = group[group.length - 1];
				const rangeLabel = start === end
					? `Column ${columnToLetter(start)} of ${colCount}`
					: `Columns ${columnToLetter(start)}–${columnToLetter(end)} of ${colCount}`;
				const caption = groups.length > 1
					? `${rangeLabel}${groupIndex > 0 ? " (with Col A)" : ""}`
					: `${bodyRows.length} ${bodyRows.length === 1 ? "row" : "rows"}`;
				layout.subheading(sheet.name, caption);
				layout.table(
					group.map((col) => ({
						label: String(sheet.data[0]?.[col] ?? "") || `Column ${columnToLetter(col)}`,
						weight: widths[col],
						format: headerOffset > 0 ? sheet.formats?.[`0,${col}`] : undefined,
					})),
					bodyRows.map((row, index) => group.map((col) => ({ text: row[col] === null || row[col] === undefined ? "" : String(row[col]), format: sheet.formats?.[`${index + headerOffset},${col}`] }))),
					{
						subHeader: hasTypes ? group.map((col) => ({ text: COLUMN_TYPE_LABELS[String(typeRow?.[col] ?? "")] ?? String(typeRow?.[col] ?? ""), format: sheet.formats?.[`1,${col}`] })) : undefined,
						minRowHeights: bodyRows.map((_, index) => (sheet.rowHeights?.[index + headerOffset] ?? 0) * 0.75),
						emptyText: "No rows in this sheet.",
						hideHeader: headerOffset === 0,
						repeatSubheading: { label: `${sheet.name} (cont.)`, caption },
					},
				);
			});
		});
	});
};

/**
 * Exports one documentation tab as a PDF.
 * @param {Product} product Product version
 * @param {WorkbookTabTarget} target Tab to export
 * @param {string} workspaceName Workspace name for the header
 * @return {Promise<Buffer | null>} PDF buffer, or null when generation fails
 */
export async function generateWorkbookTabPDFExport(product: Product, target: WorkbookTabTarget, workspaceName = "") {
	try {
		const productName = product.product_name || "Untitled product";
		const { title, source } = WORKBOOK_TAB_SOURCES[target];
		const layout = await createPdfLayout(`${productName} — ${title}`, workspaceName, { hideFirstPageChromeTitle: true });
		layout.titleBlock({
			heading: productName,
			meta: [
				title,
				product.product_plan_number ? `Plan ${product.product_plan_number}` : "",
				product.version ? `v${product.version}` : "",
			],
			...(product.status ? { statusPill: { text: statusLabel(product.status), tone: statusTone(product.status) } } : {}),
		});
		renderWorkbookSections(layout, [{ title, sheets: transformUniverExcelData(source(product), true).sheets }]);
		return await layout.finish();
	} catch (error) {
		logError("Workbook tab PDF export failed", error, { target });
		return null;
	}
}

/**
 * Generates a PDF export of product data.
 * Creates a branded multi-page PDF document with a summary, product information,
 * compliance, languages, label components, symbols and graphics, workbook data and label tags.
 * @param {Product} productData - The product data to export
 * @param {string} workspaceName - Workspace name shown in the page header
 * @return {Promise<Buffer | null>} PDF buffer on success, null on failure
 */
export async function generateProductPDFExport(productData: Product, workspaceName = "") {
	try {
		const productName = productData.product_name || "Untitled product";
		const layout = await createPdfLayout(productName, workspaceName, { hideFirstPageChromeTitle: true });
		const signedUrlMap = await loadSignedUrlMap(productData);
		const graphics = productData.symbols_graphics?.data || [];
		const byEntity = (...entities: string[]) => graphics.filter((item) => entities.includes(item.entity));
		layout.titleBlock({
			heading: productName,
			meta: [
				productData.product_plan_number ? `Plan ${productData.product_plan_number}` : "",
				productData.version ? `v${productData.version}` : "",
				productData.target_date ? `Target ${formatExportDate(productData.target_date)}` : "",
			],
			...(productData.status ? { statusPill: { text: statusLabel(productData.status), tone: statusTone(productData.status) } } : {}),
		});
		const labelComponents = productData.label_components?.data || [];
		const labelTags = productData.label_tags?.data || [];
		const imageUrls = new Map<object, string | undefined>([
			...labelComponents.map((item) => [item, resolveImageUrl(item.image, item.key, signedUrlMap)] as const),
			...graphics.map((item) => [item, resolveImageUrl(item.image, item.key, signedUrlMap)] as const),
			...labelTags.map((item) => [item, getPreferredLabelTagImageUrl(item, signedUrlMap)] as const),
		]);
		const assets = await preloadEmbeddedAssets(layout.doc, [...imageUrls.values()].filter((url): url is string => Boolean(url)));
		const imageCell = (item: object): PdfCell => {
			const url = imageUrls.get(item);
			return url ? { image: assets.get(url) ?? { placeholderText: "Image unavailable" } } : { text: "No image", muted: true };
		};

		const workbooks = [
			{ title: "Product specifications", source: productData.product_data?.data },
			{ title: "Operational parameters", source: productData.operational_parameters?.data },
		].map(({ title, source }) => ({ title, sheets: transformUniverExcelData(source, true).sheets }));

		const info = productData.product_information?.data;
		const infoRows: Array<[string, unknown]> = [
			["Product name", productData.product_name],
			["Product description", productData.product_description],
			["Product plan number", productData.product_plan_number],
			["Status", statusLabel(productData.status)],
			["Stage", productData.stage?.name],
			["Version", productData.version],
			["Target date", formatExportDate(productData.target_date)],
			["Market geography", info?.market_geography],
			["Country of origin", info?.country_of_origin],
			["OEM / contract manufacturer", info?.oem_contract_manufacturer],
			["Commercial / clinical", info?.commercial_clinical],
			["Manufacturing location", info?.manufacturing_location],
			["Class of device", info?.class_of_device],
			["Basic UDI-DI", info?.basic_udi_di],
			...(productData.product_information?.custom_fields || []).map((field): [string, unknown] => [field.label, field.value]),
		];
		layout.heading("Product information");
		layout.table(
			[{ label: "Field", weight: 0.28 }, { label: "Value", weight: 0.72 }],
			infoRows.map(([label, value]) => [{ text: label, format: { bold: true } }, { text: value === undefined || value === null ? "" : String(value) }]),
		);

		const section = (title: string, columns: PdfColumn[], rows: PdfCell[][], emptyText: string) => {
			layout.heading(title, rows.length);
			layout.table(columns, rows, { emptyText });
		};

		section(
			"Compliance information",
			[{ label: "Standard", weight: 0.3 }, { label: "Description", weight: 0.7 }],
			(productData.compliance_information?.data || []).map((item) => [{ text: item.standard }, { text: item.standard_description }]),
			"No compliance standards added.",
		);

		section(
			"Languages",
			[{ label: "Code", weight: 0.14 }, { label: "Language", weight: 0.4 }, { label: "Country", weight: 0.46 }],
			(productData.languages_information?.data || []).map((item) => [{ text: item.code }, { text: item.name }, { text: item.country }]),
			"No languages added.",
		);

		section(
			"Label components",
			[
				{ label: "Image", weight: 0.16, imageHeight: 90 },
				{ label: "Component #", weight: 0.12 },
				{ label: "Description", weight: 0.24 },
				{ label: "Label type", weight: 0.13 },
				{ label: "Dimensions", weight: 0.12 },
				{ label: "Component type", weight: 0.12 },
				{ label: "Print direction", weight: 0.11 },
			],
			labelComponents.map((item) => [
				imageCell(item),
				{ text: item.component_number },
				{ text: item.component_description },
				{ text: listText(item.label_type) },
				{ text: item.dimensions },
				{ text: item.component_type },
				{ text: item.print_direction },
			]),
			"No label components added.",
		);

		section(
			"Symbols",
			[{ label: "Symbol", weight: 0.1, imageHeight: 40, align: "center" }, { label: "Name", weight: 0.35 }, { label: "Text present", weight: 0.15 }, { label: "Label presence", weight: 0.4 }],
			byEntity("Symbols").map((item) => [imageCell(item), { text: item.text }, { text: yesNo(item.text_present) }, { text: listText(item.label_presence) }]),
			"No symbols added.",
		);

		section(
			"Schematics",
			[{ label: "Image", weight: 0.18, imageHeight: 90 }, { label: "Name", weight: 0.22 }, { label: "Label presence", weight: 0.25 }, { label: "Description", weight: 0.35 }],
			byEntity("Schematics").map((item) => [imageCell(item), { text: item.text }, { text: listText(item.label_presence) }, { text: item.description }]),
			"No schematics added.",
		);

		section(
			"Barcodes",
			[{ label: "Image", weight: 0.18, imageHeight: 90 }, { label: "Type", weight: 0.2 }, { label: "Label presence", weight: 0.2 }, { label: "Count", weight: 0.08, align: "right" }, { label: "Description", weight: 0.34 }],
			byEntity("Barcodes").map((item) => [imageCell(item), { text: item.text }, { text: listText(item.label_presence) }, { text: String(item.count ?? 1) }, { text: item.description }]),
			"No barcodes added.",
		);

		section(
			"Other components",
			[{ label: "Image", weight: 0.18, imageHeight: 90 }, { label: "Name", weight: 0.22 }, { label: "Label presence", weight: 0.25 }, { label: "Description", weight: 0.35 }],
			byEntity("Other Components", "OtherComponents").map((item) => [imageCell(item), { text: item.text }, { text: listText(item.label_presence) }, { text: item.description }]),
			"No other components added.",
		);

		renderWorkbookSections(layout, workbooks);

		section(
			"Label tags",
			[{ label: "Image", weight: 0.18, imageHeight: 90 }, { label: "Name", weight: 0.22 }, { label: "Description", weight: 0.4 }, { label: "Type", weight: 0.2 }],
			labelTags.map((item) => [imageCell(item), { text: item.name }, { text: item.description }, { text: item.type }]),
			"No label tags added.",
		);

		return await layout.finish();
	} catch (error) {
		logError("PDF export failed", error);
		return null;
	}
}

export type ExportTable = { title: string; headers: string[]; rows: Array<Array<string | number>> };

/**
 * Exports a simple titled table as a PDF.
 * @param {ExportTable} table Title, column headers and rows
 * @param {string} workspaceName Workspace name for the header
 * @return {Promise<Buffer>} PDF buffer
 */
export async function generateTablePDFExport({ title, headers, rows }: ExportTable, workspaceName = "") {
	const layout = await createPdfLayout(title, workspaceName, { hideFirstPageChromeTitle: true });
	layout.titleBlock({ heading: title, meta: [`${rows.length} ${rows.length === 1 ? "record" : "records"}`] });
	layout.table(
		headers.map((label) => ({ label, weight: 1 / headers.length })),
		rows.map((row) => row.map((value) => ({ text: String(value ?? "") }))),
		{ emptyText: `No ${title.toLowerCase()}.` },
	);
	return layout.finish();
}
