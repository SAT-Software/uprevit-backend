import ExcelJS, { type Workbook, type Worksheet } from "exceljs";
import { Product } from "../models/product";
import { applyStandardStyling } from "./exportExcelStyling";
import transformUniverExcelData from "./transformUniverExcelData";
import { logError } from "./logger";
import { applyWorkbookCellFormats, type WorkbookRawCellMeta } from "./workbookCellFormat";
import { WORKBOOK_TAB_SOURCES, type WorkbookTabTarget } from "./productExportAssets";
import type { ExportTable } from "./exportPDF";

const META_SHEET_NAME = "_uprevit_meta";
const META_CHUNK_SIZE = 30000;

interface WorkbookMetaSheetPayload {
	version: 1;
	sheets: Record<string, { layout: number; raw?: Record<string, WorkbookRawCellMeta> }>;
}

const applyWorkbookSizing = (
	sheet: Worksheet,
	sheetData: { rowHeights?: Record<number, number>; columnWidths?: Record<number, number> },
) => {
	Object.entries(sheetData.rowHeights ?? {}).forEach(([row, height]) => {
		sheet.getRow(Number(row) + 1).height = height * 0.75;
	});
	Object.entries(sheetData.columnWidths ?? {}).forEach(([col, width]) => {
		sheet.getColumn(Number(col) + 1).width = Math.max(8, Math.round(((width - 5) / 7) * 100) / 100);
	});
};

const writeWorkbookMetaSheet = (workbook: Workbook, meta: WorkbookMetaSheetPayload) => {
	const existing = workbook.getWorksheet(META_SHEET_NAME);
	if (existing) workbook.removeWorksheet(existing.id);
	const metaSheet = workbook.addWorksheet(META_SHEET_NAME, { state: "veryHidden" });
	const serialized = JSON.stringify(meta);
	for (let offset = 0, row = 1; offset < serialized.length; offset += META_CHUNK_SIZE, row += 1) {
		metaSheet.getCell(row, 1).value = serialized.slice(offset, offset + META_CHUNK_SIZE);
	}
};

/**
 * Adds one documentation workbook tab to an Excel workbook, storing round-trip layout/raw metadata
 * in a veryHidden _uprevit_meta sheet instead of visible cell comments.
 * @param {Workbook} workbook Workbook
 * @param {string} title Fallback sheet title when the workbook has only a default Sheet1
 * @param {unknown} source Tab workbook data
 * @param {string} footerLabel Optional print footer label
 */
export const appendWorkbookSheet = (
	workbook: Workbook,
	title: string,
	source: unknown,
	footerLabel?: string,
): void => {
	const transformed = transformUniverExcelData(source);
	const sheets = transformed.sheets.length ? transformed.sheets : [{ name: "Sheet1", data: [], merges: [] }];
	const meta: WorkbookMetaSheetPayload = { version: 1, sheets: {} };

	for (const sheetData of sheets) {
		const rawName = sheets.length === 1 && sheetData.name === "Sheet1" ? title : sheetData.name;
		const base = rawName
			.replace(/[\\/?:*[\]]/g, " ")
			.trim()
			.slice(0, 31)
			.replace(/^'+|'+$/g, "")
			.trim() || "Sheet";
		let name = base;
		let suffix = 2;
		while (
			name.toLowerCase() === META_SHEET_NAME ||
			workbook.worksheets.some((sheet: Worksheet) => sheet.name.toLowerCase() === name.toLowerCase())
		) {
			const tail = ` (${suffix++})`;
			name = base.slice(0, 31 - tail.length).replace(/^'+|'+$/g, "").trim() + tail;
		}

		const headerOffset = "headerOffset" in sheetData ? (sheetData.headerOffset ?? 0) : 0;
		const sheet = workbook.addWorksheet(name, { pageSetup: { paperSize: 9, orientation: "landscape" } });
		sheetData.data.forEach((row) => sheet.addRow(row));
		sheetData.merges.forEach((merge) => sheet.mergeCells(merge));
		applyStandardStyling(sheet, { headerOffset, footerLabel });
		const rawMeta: Record<string, WorkbookRawCellMeta> = {};
		applyWorkbookCellFormats(sheet, "formats" in sheetData ? sheetData.formats : undefined, rawMeta);
		applyWorkbookSizing(sheet, sheetData);

		meta.sheets[name] = {
			layout: headerOffset,
			...(Object.keys(rawMeta).length ? { raw: rawMeta } : {}),
		};
	}

	writeWorkbookMetaSheet(workbook, meta);
};

/**
 * Exports one documentation tab as a workbook.
 * @param {Product} product Product version
 * @param {WorkbookTabTarget} target Tab to export
 * @return {Promise<Buffer | null>} Workbook buffer, or null when generation fails
 */
export async function generateWorkbookTabExcelExport(product: Product, target: WorkbookTabTarget) {
	try {
		const workbook = new ExcelJS.Workbook();
		workbook.creator = "Uprevit";
		workbook.created = new Date();
		const { title, source } = WORKBOOK_TAB_SOURCES[target];
		const footerLabel = [product.product_name, title].filter(Boolean).join(" · ");
		appendWorkbookSheet(workbook, title, source(product), footerLabel);
		return Buffer.from(await workbook.xlsx.writeBuffer());
	} catch (error) {
		logError("Workbook tab Excel export failed", error, { target });
		return null;
	}
}

/**
 * Exports a simple titled table as a single-sheet workbook.
 * @param {ExportTable} table Title, column headers and rows
 * @return {Promise<Buffer>} Workbook buffer
 */
export async function generateTableExcelExport({ title, headers, rows }: ExportTable) {
	const workbook = new ExcelJS.Workbook();
	workbook.creator = "Uprevit";
	const sheet = workbook.addWorksheet(title);
	sheet.addRow(headers);
	rows.forEach((row) => sheet.addRow(row));
	sheet.columns.forEach((column) => { column.width = 24; });
	applyStandardStyling(sheet, { footerLabel: title });
	return Buffer.from(await workbook.xlsx.writeBuffer());
}
