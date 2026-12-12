const FONT_FAMILY = 'Calibri';
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F6F6' } };
const SUBHEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAFAFA' } };
const BORDER_SIDE = { style: 'thin', color: { argb: 'FFE5E5E5' } };
const HEADER_BOTTOM = { style: 'thin', color: { argb: 'FFD4D4D4' } };
const CELL_BORDER = { top: BORDER_SIDE, left: BORDER_SIDE, bottom: BORDER_SIDE, right: BORDER_SIDE };

export interface StandardStylingOptions {
	headerOffset?: number;
	footerLabel?: string;
}

export const applyStandardStyling = (worksheet: any, options: StandardStylingOptions = {}) => {
	const headerOffset = options.headerOffset ?? 1;
	const colCount = worksheet.columnCount || 0;
	const rowCount = worksheet.rowCount || 0;

	if (headerOffset >= 1 && rowCount >= 1) {
		const headerRow = worksheet.getRow(1);
		headerRow.height = 24;
		headerRow.eachCell({ includeEmpty: true }, (cell: any) => {
			cell.font = { name: FONT_FAMILY, size: 11, bold: true, color: { argb: 'FF171717' } };
			cell.fill = HEADER_FILL;
			cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
			cell.border = { ...CELL_BORDER, bottom: HEADER_BOTTOM };
		});
	}

	if (headerOffset >= 2 && rowCount >= 2) {
		const subHeaderRow = worksheet.getRow(2);
		subHeaderRow.height = 20;
		subHeaderRow.eachCell({ includeEmpty: true }, (cell: any) => {
			cell.font = { name: FONT_FAMILY, size: 10, italic: true, color: { argb: 'FF5B5B5B' } };
			cell.fill = SUBHEADER_FILL;
			cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
			cell.border = CELL_BORDER;
		});
	}

	worksheet.eachRow((row: any, rowNumber: number) => {
		if (rowNumber <= headerOffset) return;
		row.eachCell({ includeEmpty: true }, (cell: any) => {
			cell.font = { name: FONT_FAMILY, size: 11, color: { argb: 'FF171717' } };
			cell.border = CELL_BORDER;
			cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
		});
	});

	if (headerOffset >= 1 && colCount >= 1) {
		worksheet.views = [{ state: 'frozen', ySplit: headerOffset }];
		if (rowCount >= headerOffset) {
			worksheet.autoFilter = {
				from: { row: headerOffset, column: 1 },
				to: { row: Math.max(rowCount, headerOffset), column: colCount },
			};
		}
	}

	worksheet.pageSetup = {
		...worksheet.pageSetup,
		paperSize: 9,
		orientation: 'landscape',
		fitToPage: true,
		fitToWidth: 1,
		fitToHeight: 0,
		margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
		...(headerOffset >= 1 ? { printTitlesRow: `1:${headerOffset}` } : {}),
	};

	if (options.footerLabel) {
		worksheet.headerFooter = {
			oddFooter: `&L&8${options.footerLabel.replace(/&/g, '&&')}&R&8Page &P of &N`,
		};
	}

	const columns = Array.isArray(worksheet.columns) ? worksheet.columns : [];
	columns.forEach((column: any) => {
		if (typeof column.width === 'number' && column.width > 0) return;

		let maxLength = 0;
		if (column.header) {
			maxLength = column.header.toString().length;
		}

		column.eachCell && column.eachCell({ includeEmpty: false }, (cell: any, rowNumber: number) => {
			if (rowNumber > 20) return;
			const len = cell.value ? cell.value.toString().length : 0;
			if (len > maxLength) maxLength = len;
		});

		column.width = Math.min(Math.max(maxLength + 3, 12), 50);
	});
};
