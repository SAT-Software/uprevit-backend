import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PDFFont, PDFImage, PDFPage, RGB, degrees, rgb } from 'pdf-lib';
import geistRegular from '../assets/fonts/Geist-Regular.ttf';
import geistSemiBold from '../assets/fonts/Geist-SemiBold.ttf';
import { EXPORT_TONES, ExportTone, ReportFilter, formatExportTimestamp } from './exportFormatting';
import type { WorkbookCellFormat } from './workbookCellFormat';

export const PAGE_WIDTH = 842;
export const PAGE_HEIGHT = 595;
const MARGIN_X = 28;
const CHROME_BAND = 20;
const CHROME_SIZE = 8;
export const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const CONTENT_TOP = PAGE_HEIGHT - MARGIN_X - CHROME_BAND - 16;
const CONTENT_BOTTOM = MARGIN_X + CHROME_BAND + 16;
const CELL_PAD_X = 6;
const CELL_PAD_Y = 6;
const BODY_SIZE = 8.5;
const SMALL_SIZE = 7.5;
const MIN_ROW_HEIGHT = 22;
const MAX_WRAP_CHARS = 6000;
const MAX_FILTER_CHIPS = 24;

const hex = (value: string): RGB => rgb(parseInt(value.slice(1, 3), 16) / 255, parseInt(value.slice(3, 5), 16) / 255, parseInt(value.slice(5, 7), 16) / 255);
const workbookColor = (value?: string) => (typeof value === 'string' && /^#[a-f\d]{6}$/i.test(value) ? hex(value) : undefined);

const COLORS = {
	ink: hex('#171717'),
	body: hex('#3F3F3F'),
	muted: hex('#5B5B5B'),
	faint: hex('#737373'),
	border: hex('#E5E5E5'),
	zebra: hex('#FAFAFA'),
	surface: hex('#F6F6F6'),
	headerFill: hex('#F6F6F6'),
	headerRule: hex('#D4D4D4'),
	headerText: hex('#171717'),
	subHeaderFill: hex('#FAFAFA'),
};

const A1_LOGO = {
	tileBg: hex('#1A1A1A'),
	white: hex('#FFFFFF'),
	arrowPurple: hex('#A56BFF'),
	chevronPurple: hex('#7F22FE'),
	wordmarkInk: hex('#171717'),
	markU: 'M7.23 18.03V35.78C7.23 37.56 7.67 38.93 8.54 39.88C9.41 40.84 10.7 41.32 12.39 41.32C14.08 41.32 15.37 40.84 16.28 39.88C17.18 38.93 17.63 37.56 17.63 35.78V18.03H24.86V35.74C24.86 38.39 24.29 40.63 23.17 42.46C22.04 44.29 20.52 45.68 18.6 46.61C16.71 47.54 14.6 48 12.26 48C9.92 48 7.82 47.55 5.96 46.65C4.13 45.72 2.68 44.34 1.61 42.5C0.54 40.65 0 38.39 0 35.74V18.03H7.23Z',
	markStem: 'M33.85 47.1H26.9V26.77C26.9 26.03 26.95 25.29 27.09 24.56C28.55 17.32 33.05 15.36 35.36 14.49C39.03 13.11 43.21 13.99 45.02 14.79V22.64C39.65 18.62 35.47 21.99 34.19 25.12C33.89 25.86 33.85 26.66 33.85 27.46V47.1Z',
	markArrow: 'M35.96 32.61V40.16C47.19 43.98 52.33 35.55 53.8 29.9C54.01 29.1 54.07 28.26 54.07 27.43V9.96H57.4L50.45 0L43.81 9.96H47.13V27.38C47.13 28.25 46.99 29.11 46.61 29.89C43.76 35.71 38.7 34.03 35.96 32.61Z',
	wordmarkPaths: [
		'M78.4 37.98Q75.09 37.98 72.5 36.55Q69.91 35.13 68.45 32.62Q67 30.120 67 26.84V12.21H73.86V26.67Q73.86 28.24 74.39 29.35Q74.93 30.47 75.96 31.06Q76.99 31.66 78.42 31.66Q80.56 31.66 81.74 30.35Q82.93 29.05 82.93 26.67V12.21H89.8V26.84Q89.8 30.16 88.35 32.66Q86.9 35.17 84.33 36.57Q81.76 37.98 78.4 37.98Z',
		'M107.65 37.95Q104.92 37.95 102.73 36.84Q100.54 35.73 99.23 33.79Q97.91 31.84 97.81 29.36V20.41Q97.91 17.93 99.25 15.95Q100.58 13.98 102.77 12.83Q104.96 11.69 107.65 11.69Q111.15 11.69 113.92 13.43Q116.68 15.16 118.27 18.13Q119.87 21.1 119.87 24.86Q119.87 28.58 118.27 31.54Q116.68 34.5 113.92 36.23Q111.15 37.95 107.65 37.95ZM93.63 48V12.21H100.5V18.84L99.34 24.98L100.43 31.09V48ZM106.46 31.63Q108.35 31.63 109.79 30.77Q111.23 29.9 112.05 28.36Q112.87 26.82 112.87 24.82Q112.87 22.81 112.05 21.28Q111.23 19.74 109.79 18.88Q108.35 18.01 106.48 18.01Q104.6 18.01 103.14 18.87Q101.69 19.74 100.88 21.27Q100.08 22.81 100.08 24.82Q100.08 26.82 100.88 28.36Q101.67 29.9 103.13 30.77Q104.58 31.63 106.46 31.63Z',
		'M122.76 37.43V12.21H129.63V37.43ZM129.63 23.5 126.95 21.7Q127.45 17.09 129.69 14.39Q131.94 11.69 136.14 11.69Q138 11.69 139.45 12.3Q140.91 12.92 142.08 14.25L137.83 19.18Q137.23 18.53 136.42 18.22Q135.62 17.92 134.56 17.92Q132.37 17.92 131 19.28Q129.63 20.65 129.63 23.5Z',
		'M154.31 37.98Q150.37 37.98 147.27 36.28Q144.17 34.58 142.38 31.59Q140.59 28.59 140.59 24.82Q140.59 21.06 142.35 18.09Q144.1 15.12 147.12 13.39Q150.15 11.66 153.87 11.66Q157.49 11.66 160.28 13.29Q163.07 14.91 164.66 17.76Q166.25 20.61 166.25 24.25Q166.25 24.91 166.17 25.62Q166.1 26.32 165.91 27.2L144.69 27.24V22.15L162.73 22.11L159.93 24.21Q159.86 21.96 159.15 20.46Q158.43 18.95 157.11 18.15Q155.78 17.36 153.84 17.36Q151.8 17.36 150.3 18.26Q148.8 19.16 147.99 20.79Q147.17 22.43 147.17 24.72Q147.17 27.01 148.04 28.7Q148.91 30.39 150.51 31.3Q152.12 32.21 154.27 32.21Q156.18 32.21 157.76 31.55Q159.33 30.89 160.48 29.58L164.5 33.63Q162.65 35.78 160.01 36.88Q157.38 37.98 154.31 37.98Z',
		'M176.71 37.43 165.61 12.21H173.1L181.12 32.99H177.37L185.41 12.21H192.69L181.6 37.43Z',
		'M194.23 37.43V12.21H201.1V37.43Z',
		'M209.27 37.43V1.75H216.13V37.43ZM203.4 18.22V12.21H222.01V18.22Z',
	],
	chevron: 'M197.67 5.02 L201.63 8.74 L202.19 9.11 L202.83 9.3 L203.49 9.27 L204.12 9.05 L204.64 8.64 L205.02 8.09 L205.2 7.45 L205.18 6.78 L204.95 6.16 L204.54 5.63 L199.12 0.55 L198.6 0.19 L197.99 0 L197.35 0 L196.74 0.19 L196.21 0.55 L190.79 5.63 L190.38 6.16 L190.15 6.78 L190.13 7.45 L190.32 8.09 L190.69 8.64 L191.22 9.05 L191.84 9.27 L192.51 9.3 L193.15 9.11 L193.7 8.74 Z',
};

export type PdfImageAsset = { image?: PDFImage; placeholderText?: string };

export type PdfCell = {
	text?: string;
	subtext?: string;
	format?: WorkbookCellFormat;
	image?: PdfImageAsset;
	pill?: { text: string; tone: ExportTone };
	muted?: boolean;
};

export type PdfColumn = {
	label: string;
	weight: number;
	align?: 'left' | 'center' | 'right';
	format?: WorkbookCellFormat;
	maxLines?: number;
	imageHeight?: number;
};

type TableOptions = {
	subHeader?: PdfCell[];
	hideHeader?: boolean;
	minRowHeights?: number[];
	emptyText?: string;
	repeatSubheading?: { label: string; caption?: string };
};

type LayoutOptions = {
	hideFirstPageChromeTitle?: boolean;
};

const roundedRectPath = (width: number, height: number, radius: number): string => {
	const r = Math.min(radius, width / 2, height / 2);
	return `M${r} 0H${width - r}Q${width} 0 ${width} ${r}V${height - r}Q${width} ${height} ${width - r} ${height}H${r}Q0 ${height} 0 ${height - r}V${r}Q0 0 ${r} 0Z`;
};

const drawUprevitLockup = (target: PDFPage, x: number, topY: number, height: number): number => {
	const unit = height / 28;
	const tileSize = 25 * unit;
	target.drawSvgPath(roundedRectPath(tileSize, tileSize, 6.2 * unit), {
		x: x + 0.5 * unit,
		y: topY - 1.5 * unit,
		color: A1_LOGO.tileBg,
	});
	const markScale = (15.6 / 57.4) * unit;
	const markX = x + 5.2 * unit;
	const markY = topY - 7.7 * unit;
	target.drawSvgPath(A1_LOGO.markU, { x: markX, y: markY, scale: markScale, color: A1_LOGO.white });
	target.drawSvgPath(A1_LOGO.markStem, { x: markX, y: markY, scale: markScale, color: A1_LOGO.white });
	target.drawSvgPath(A1_LOGO.markArrow, { x: markX, y: markY, scale: markScale, color: A1_LOGO.arrowPurple });

	const wordScale = (67.5 / 155.01) * unit;
	const wordX = x + 33.5 * unit - 67 * wordScale;
	const wordY = topY - 4.8 * unit;
	A1_LOGO.wordmarkPaths.forEach((path) => {
		target.drawSvgPath(path, { x: wordX, y: wordY, scale: wordScale, color: A1_LOGO.wordmarkInk });
	});
	target.drawSvgPath(A1_LOGO.chevron, { x: wordX, y: wordY, scale: wordScale, color: A1_LOGO.chevronPurple });
	return 104 * unit;
};

/**
 * Creates a neutral monochrome landscape PDF builder with Geist typography, A1 brand footer, headings, cards and wrapped tables.
 * @param {string} title - Document title shown in the page header and metadata
 * @param {string} workspaceName - Workspace name shown on the left of the page header
 * @param {LayoutOptions} options - Optional layout settings
 * @return {Promise<object>} Layout helpers and a finish function returning the PDF buffer
 */
export async function createPdfLayout(title: string, workspaceName = '', options: LayoutOptions = {}) {
	const doc = await PDFDocument.create();
	doc.registerFontkit(fontkit);
	doc.setTitle(title);
	doc.setCreator('Uprevit');
	doc.setProducer('Uprevit');
	const regular = await doc.embedFont(geistRegular, { subset: true, features: { tnum: true } });
	const bold = await doc.embedFont(geistSemiBold, { subset: true, features: { tnum: true } });
	const glyphs = fontkit.create(Buffer.from(geistRegular));
	const generatedAt = formatExportTimestamp();
	const pages: PDFPage[] = [];
	const widthCache = new Map<string, number>();
	let page!: PDFPage;
	let y = CONTENT_TOP;

	const measure = (text: string, font: PDFFont, size: number): number => {
		if (text.length > 80) return font.widthOfTextAtSize(text, size);
		const key = `${font === bold ? 'b' : 'r'}${size}|${text}`;
		let width = widthCache.get(key);
		if (width === undefined) {
			width = font.widthOfTextAtSize(text, size);
			widthCache.set(key, width);
		}
		return width;
	};

	const clean = (value: unknown): string => {
		const text = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').trim();
		return Array.from(text, (char) => (char === '\n' || glyphs.hasGlyphForCodePoint(char.codePointAt(0)!) ? char : '?')).join('');
	};

	const ellipsize = (text: string, font: PDFFont, size: number, maxWidth: number): string => {
		if (measure(text, font, size) <= maxWidth) return text;
		let end = text.length;
		while (end > 0 && measure(`${text.slice(0, end)}…`, font, size) > maxWidth) end -= 1;
		return `${text.slice(0, end).trimEnd()}…`;
	};

	const wrap = (value: unknown, font: PDFFont, size: number, maxWidth: number, maxLines = Infinity): string[] => {
		const lines: string[] = [];
		const maxChars = Math.ceil(maxWidth / (size * 0.2));
		for (const paragraph of clean(value).slice(0, MAX_WRAP_CHARS).split('\n')) {
			if (lines.length > maxLines) break;
			let line = '';
			for (const word of paragraph.split(' ')) {
				if (lines.length > maxLines) break;
				const candidate = line ? `${line} ${word}` : word;
				if (candidate.length <= maxChars && measure(candidate, font, size) <= maxWidth) {
					line = candidate;
					continue;
				}
				if (line) lines.push(line);
				line = word;
				while (line.length > 1 && lines.length <= maxLines && (line.length > maxChars || measure(line, font, size) > maxWidth)) {
					let low = 1;
					let high = Math.min(line.length - 1, maxChars);
					while (low < high) {
						const mid = Math.ceil((low + high) / 2);
						if (measure(line.slice(0, mid), font, size) <= maxWidth) low = mid;
						else high = mid - 1;
					}
					const cut = low;
					lines.push(line.slice(0, cut));
					line = line.slice(cut);
				}
			}
			lines.push(line);
		}
		if (lines.length <= maxLines) return lines;
		const kept = lines.slice(0, Math.max(1, maxLines));
		kept[kept.length - 1] = ellipsize(`${kept[kept.length - 1]} ${lines[kept.length]}`.slice(0, 400), font, size, maxWidth);
		return kept;
	};

	const lineHeight = (size: number) => size * 1.35;

	const text = (value: string, x: number, baseline: number, options: { size?: number; font?: PDFFont; color?: RGB; italic?: boolean; underline?: boolean; target?: PDFPage } = {}) => {
		const { size = BODY_SIZE, font = regular, color = COLORS.body, italic, underline, target = page } = options;
		if (!value) return;
		target.drawText(value, { x, y: baseline, size, font, color, ...(italic ? { ySkew: degrees(12) } : {}) });
		if (underline) target.drawLine({ start: { x, y: baseline - 1.2 }, end: { x: x + measure(value, font, size), y: baseline - 1.2 }, thickness: 0.5, color });
	};

	const roundedRect = (x: number, top: number, width: number, height: number, radius: number, options: { fill?: RGB; border?: RGB }) => {
		page.drawSvgPath(roundedRectPath(width, height, radius), {
			x,
			y: top,
			...(options.fill ? { color: options.fill } : {}),
			...(options.border ? { borderColor: options.border, borderWidth: 0.75 } : {}),
		});
	};

	const pillWidth = (label: string) => measure(clean(label), bold, SMALL_SIZE) + 12;

	const pill = (label: string, tone: ExportTone, x: number, top: number) => {
		const colors = EXPORT_TONES[tone];
		const value = clean(label);
		roundedRect(x, top, pillWidth(value), 14, 6, { fill: hex(colors.fill) });
		text(value, x + 6, top - 10, { size: SMALL_SIZE, font: bold, color: hex(colors.text) });
	};

	const drawPageHeader = (target: PDFPage, isFirstPage: boolean) => {
		const baseline = PAGE_HEIGHT - MARGIN_X - CHROME_SIZE * 0.73;
		text(ellipsize(clean(workspaceName), bold, CHROME_SIZE, CONTENT_WIDTH / 2 - 12), MARGIN_X, baseline, { size: CHROME_SIZE, font: bold, color: COLORS.ink, target });
		if (!isFirstPage || !options.hideFirstPageChromeTitle) {
			const label = ellipsize(clean(title), regular, CHROME_SIZE, CONTENT_WIDTH / 2 - 12);
			text(label, PAGE_WIDTH - MARGIN_X - measure(label, regular, CHROME_SIZE), baseline, { size: CHROME_SIZE, color: COLORS.muted, target });
		}
		target.drawLine({ start: { x: MARGIN_X, y: PAGE_HEIGHT - MARGIN_X - CHROME_BAND }, end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - MARGIN_X - CHROME_BAND }, thickness: 0.75, color: COLORS.border });
	};

	const newPage = () => {
		page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
		const isFirstPage = pages.length === 0;
		pages.push(page);
		drawPageHeader(page, isFirstPage);
		y = CONTENT_TOP;
	};

	const ensureSpace = (height: number) => {
		if (y - height < CONTENT_BOTTOM) newPage();
	};

	newPage();

	const titleBlock = ({ heading, meta = [], statusPill }: { heading: string; meta?: string[]; statusPill?: { text: string; tone: ExportTone } }) => {
		const headingLines = wrap(heading, bold, 20, statusPill ? CONTENT_WIDTH - pillWidth(statusPill.text) - 16 : CONTENT_WIDTH, 3);
		headingLines.forEach((line, index) => {
			text(line, MARGIN_X, y - 18, { size: 20, font: bold, color: COLORS.ink });
			if (index === 0 && statusPill) {
				pill(statusPill.text, statusPill.tone, MARGIN_X + measure(line, bold, 20) + 12, y - 5);
			}
			y -= 26;
		});
		y -= 2;
		const metaText = meta.filter(Boolean).map(clean).join('   ·   ');
		if (metaText) {
			text(ellipsize(metaText, regular, 9, CONTENT_WIDTH), MARGIN_X, y - 10, { size: 9, color: COLORS.muted });
			y -= 24;
		} else {
			y -= 8;
		}
	};

	const stats = (items: Array<{ label: string; value: string | number }>) => {
		if (!items.length) return;
		const gap = 8;
		const height = 46;
		const width = (CONTENT_WIDTH - gap * (items.length - 1)) / items.length;
		ensureSpace(height + 12);
		items.forEach((item, index) => {
			const x = MARGIN_X + index * (width + gap);
			roundedRect(x, y, width, height, 6, { fill: COLORS.surface, border: COLORS.border });
			text(ellipsize(clean(item.label), regular, SMALL_SIZE, width - 20), x + 10, y - 14, { size: SMALL_SIZE, color: COLORS.muted });
			text(clean(String(item.value)), x + 10, y - 35, { size: 15, font: bold, color: COLORS.ink });
		});
		y -= height + 14;
	};

	const filters = (items: ReportFilter[]) => {
		const pad = 10;
		const chipHeight = 16;
		const gap = 6;
		const maxRight = MARGIN_X + CONTENT_WIDTH - pad;
		const parts = (item: ReportFilter) => [
			{ value: ellipsize(clean(item.field).slice(0, 400), bold, SMALL_SIZE + 0.5, CONTENT_WIDTH / 4), font: bold, color: COLORS.ink },
			{ value: clean(item.operator), font: regular, color: COLORS.muted },
			...(item.value ? [{ value: ellipsize(clean(item.value).slice(0, 400), bold, SMALL_SIZE + 0.5, CONTENT_WIDTH / 2), font: bold, color: COLORS.ink }] : []),
		];
		const hidden = Math.max(0, items.length - MAX_FILTER_CHIPS);
		const more = `+${hidden} more`;
		const tokens: Array<{ width: number; join?: string; chip?: ReturnType<typeof parts> }> = items.length
			? items.slice(0, MAX_FILTER_CHIPS).flatMap((item) => {
				const chip = parts(item);
				const width = chip.reduce((sum, part) => sum + measure(part.value, part.font, SMALL_SIZE + 0.5), 0) + (chip.length - 1) * 4 + 16;
				return [{ chip, width: Math.min(width, CONTENT_WIDTH - pad * 2) }, ...(item.join ? [{ join: item.join, width: measure(item.join, bold, SMALL_SIZE) }] : [])];
			})
			: [{ join: 'All products (no filters)', width: measure('All products (no filters)', regular, SMALL_SIZE + 0.5) }];
		if (hidden) tokens.push({ join: more, width: measure(more, bold, SMALL_SIZE) });
		const positions: Array<{ x: number; line: number }> = [];
		let x = MARGIN_X + pad;
		let line = 0;
		tokens.forEach((token) => {
			if (x > MARGIN_X + pad && x + token.width > maxRight) {
				x = MARGIN_X + pad;
				line += 1;
			}
			positions.push({ x, line });
			x += token.width + gap;
		});
		const height = pad * 2 + 12 + (line + 1) * (chipHeight + gap) - gap;
		ensureSpace(height + 12);
		roundedRect(MARGIN_X, y, CONTENT_WIDTH, height, 6, { fill: COLORS.surface, border: COLORS.border });
		text('FILTERS', MARGIN_X + pad, y - pad - 6, { size: SMALL_SIZE - 0.5, font: bold, color: COLORS.muted });
		tokens.forEach((token, index) => {
			const top = y - pad - 12 - positions[index].line * (chipHeight + gap);
			let cursor = positions[index].x;
			if (!token.chip) {
				const isPlaceholder = !items.length;
				text(token.join ?? '', cursor, top - 11, { size: isPlaceholder ? SMALL_SIZE + 0.5 : SMALL_SIZE, font: isPlaceholder ? regular : bold, color: COLORS.muted });
				return;
			}
			roundedRect(cursor, top, token.width, chipHeight, 6, { fill: hex('#FFFFFF'), border: COLORS.border });
			cursor += 8;
			token.chip.forEach((part) => {
				text(part.value, cursor, top - 11, { size: SMALL_SIZE + 0.5, font: part.font, color: part.color });
				cursor += measure(part.value, part.font, SMALL_SIZE + 0.5) + 4;
			});
		});
		y -= height + 12;
	};

	const heading = (label: string, count?: number) => {
		ensureSpace(90);
		y -= 10;
		const value = clean(label);
		text(value, MARGIN_X, y - 11, { size: 12.5, font: bold, color: COLORS.ink });
		if (count !== undefined) pill(String(count), 'gray', MARGIN_X + 8 + measure(value, bold, 12.5), y);
		y -= 24;
	};

	const subheading = (label: string, caption?: string) => {
		ensureSpace(70);
		const value = clean(label);
		text(value, MARGIN_X, y - 9, { size: 10, font: bold, color: COLORS.body });
		if (caption) text(clean(caption), MARGIN_X + measure(value, bold, 10) + 8, y - 9, { size: SMALL_SIZE, color: COLORS.faint });
		y -= 18;
	};

	const emptyNote = (message: string) => {
		ensureSpace(36);
		roundedRect(MARGIN_X, y, CONTENT_WIDTH, 28, 6, { fill: COLORS.surface });
		text(clean(message), MARGIN_X + 12, y - 17.5, { size: BODY_SIZE, color: COLORS.muted });
		y -= 40;
	};

	const cellFont = (cell: PdfCell, fallbackBold = false) => {
		const size = [10, 12, 14, 16, 18, 20, 24].includes(cell.format?.fontSize ?? 0) ? cell.format!.fontSize! * 0.75 : BODY_SIZE;
		return { size, font: cell.format?.bold ?? fallbackBold ? bold : regular };
	};

	const table = (columns: PdfColumn[], rows: PdfCell[][], options: TableOptions = {}) => {
		const totalWeight = columns.reduce((sum, column) => sum + column.weight, 0) || 1;
		const widths = columns.map((column) => (column.weight / totalWeight) * CONTENT_WIDTH);
		const innerWidth = (index: number) => Math.max(1, widths[index] - CELL_PAD_X * 2);
		const available = CONTENT_TOP - CONTENT_BOTTOM;

		type Layout = { height: number; cells: Array<{ lines: string[]; subLines: string[]; size: number; font: PDFFont; image?: { width: number; height: number } }> };

		const layoutRow = (cells: PdfCell[], header: boolean, cap: number, minHeight = 0): Layout => {
			const laidOut = columns.map((column, index) => {
				const cell = cells[index] ?? {};
				const { size, font } = header ? { size: cell.format?.fontSize ? cellFont(cell, true).size : SMALL_SIZE + 0.5, font: cell.format?.bold === false ? regular : bold } : cellFont(cell);
				const fit = Math.max(1, Math.floor((cap - CELL_PAD_Y * 2) / lineHeight(size)));
				const maxLines = header ? Math.min(4, fit) : fit;
				const image = cell.image?.image;
				if (image) {
					const scale = Math.min(innerWidth(index) / image.width, (column.imageHeight ?? 90) / image.height, 1.5);
					return { lines: [], subLines: [], size, font, image: { width: image.width * scale, height: image.height * scale } };
				}
				const value = cell.image ? cell.image.placeholderText ?? 'Image unavailable' : cell.pill ? '' : cell.text;
				return {
					lines: value ? wrap(value, font, size, innerWidth(index), Math.min(column.maxLines ?? Infinity, maxLines)) : [],
					subLines: cell.subtext ? wrap(cell.subtext, regular, SMALL_SIZE, innerWidth(index), 2) : [],
					size,
					font,
				};
			});
			const contentHeight = Math.max(
				...laidOut.map((cell, index) => {
					if (cell.image) return cell.image.height;
					if (cells[index]?.pill) return 14;
					return cell.lines.length * lineHeight(cell.size) + cell.subLines.length * lineHeight(SMALL_SIZE);
				}),
				0,
			);
			return { height: Math.min(cap, Math.max(header ? 20 : MIN_ROW_HEIGHT, minHeight, contentHeight + CELL_PAD_Y * 2)), cells: laidOut };
		};

		const drawRow = (cells: PdfCell[], layout: Layout, kind: 'header' | 'subheader' | 'body', zebra: boolean) => {
			const top = y;
			const bottom = y - layout.height;
			const rowFill = kind === 'header' ? COLORS.headerFill : kind === 'subheader' ? COLORS.subHeaderFill : zebra ? COLORS.zebra : undefined;
			if (rowFill) page.drawRectangle({ x: MARGIN_X, y: bottom, width: CONTENT_WIDTH, height: layout.height, color: rowFill });
			let x = MARGIN_X;
			columns.forEach((column, index) => {
				const cell = cells[index] ?? {};
				const laid = layout.cells[index];
				const width = widths[index];
				const fill = workbookColor(cell.format?.bgColor);
				page.drawRectangle({ x, y: bottom, width, height: layout.height, ...(fill ? { color: fill } : {}), borderColor: COLORS.border, borderWidth: 0.5 });
				const align = cell.format?.alignment ?? column.align ?? 'left';
				const vertical = cell.format?.verticalAlignment ?? 'middle';
				const blockHeight = laid.image?.height ?? (cell.pill ? 14 : laid.lines.length * lineHeight(laid.size) + laid.subLines.length * lineHeight(SMALL_SIZE));
				const blockTop = vertical === 'top' ? top - CELL_PAD_Y : vertical === 'bottom' ? bottom + CELL_PAD_Y + blockHeight : top - (layout.height - blockHeight) / 2;
				const alignX = (contentWidth: number) => (align === 'right' ? x + width - CELL_PAD_X - contentWidth : align === 'center' ? x + (width - contentWidth) / 2 : x + CELL_PAD_X);
				if (laid.image && cell.image?.image) {
					page.drawImage(cell.image.image, { x: alignX(laid.image.width), y: blockTop - laid.image.height, width: laid.image.width, height: laid.image.height });
				} else if (cell.pill) {
					pill(cell.pill.text, cell.pill.tone, alignX(pillWidth(cell.pill.text)), blockTop);
				} else {
					const color = workbookColor(cell.format?.textColor) ?? (kind === 'header' ? COLORS.headerText : kind === 'subheader' || cell.muted || cell.image ? COLORS.muted : COLORS.ink);
					let baseline = blockTop - laid.size * 1.05;
					laid.lines.forEach((line) => {
						text(line, alignX(measure(line, laid.font, laid.size)), baseline, { size: laid.size, font: laid.font, color, italic: cell.format?.italic || kind === 'subheader', underline: cell.format?.underline });
						baseline -= lineHeight(laid.size);
					});
					laid.subLines.forEach((line) => {
						text(line, alignX(measure(line, regular, SMALL_SIZE)), baseline + (laid.size - SMALL_SIZE) * 0.3, { size: SMALL_SIZE, color: COLORS.muted });
						baseline -= lineHeight(SMALL_SIZE);
					});
				}
				x += width;
			});
			page.drawLine({ start: { x: MARGIN_X, y: bottom }, end: { x: PAGE_WIDTH - MARGIN_X, y: bottom }, thickness: kind === 'body' ? 0.5 : 0.75, color: kind === 'header' ? COLORS.headerRule : COLORS.border });
			y = bottom;
		};

		const headerCells = columns.map((column) => ({ text: column.label, format: column.format }));
		const headerLayout = layoutRow(headerCells, true, available / 4);
		const subHeaderLayout = options.subHeader ? layoutRow(options.subHeader, false, available / 4) : undefined;
		const headerHeight = options.hideHeader ? 0 : headerLayout.height + (subHeaderLayout?.height ?? 0);
		const drawHeader = () => {
			if (options.hideHeader) return;
			drawRow(headerCells, headerLayout, 'header', false);
			if (options.subHeader && subHeaderLayout) drawRow(options.subHeader, subHeaderLayout, 'subheader', false);
		};

		const rowCap = available - headerHeight - (options.repeatSubheading ? 18 : 0);
		const firstLayout = rows[0] ? layoutRow(rows[0], false, rowCap, options.minRowHeights?.[0]) : undefined;
		ensureSpace(headerHeight + (firstLayout?.height ?? MIN_ROW_HEIGHT));
		drawHeader();
		if (!rows.length) {
			text(clean(options.emptyText ?? 'No rows'), MARGIN_X + CELL_PAD_X, y - 14.5, { size: BODY_SIZE, color: COLORS.muted });
			y -= MIN_ROW_HEIGHT;
			page.drawRectangle({ x: MARGIN_X, y, width: CONTENT_WIDTH, height: MIN_ROW_HEIGHT, borderColor: COLORS.border, borderWidth: 0.5 });
		}
		rows.forEach((row, index) => {
			const layout = index === 0 && firstLayout ? firstLayout : layoutRow(row, false, rowCap, options.minRowHeights?.[index]);
			if (y - layout.height < CONTENT_BOTTOM) {
				newPage();
				if (options.repeatSubheading) {
					subheading(options.repeatSubheading.label, options.repeatSubheading.caption);
				}
				drawHeader();
			}
			drawRow(row, layout, 'body', index % 2 === 1);
		});
		y -= 18;
	};

	const finish = async (): Promise<Buffer> => {
		pages.forEach((target, index) => {
			const label = `Page ${index + 1} of ${pages.length}`;
			target.drawLine({ start: { x: MARGIN_X, y: MARGIN_X + CHROME_BAND }, end: { x: PAGE_WIDTH - MARGIN_X, y: MARGIN_X + CHROME_BAND }, thickness: 0.75, color: COLORS.border });
			text(generatedAt, MARGIN_X, MARGIN_X + 2, { size: CHROME_SIZE, color: COLORS.muted, target });
			const prefix = 'Generated with';
			const prefixWidth = measure(prefix, regular, CHROME_SIZE);
			const logoHeight = 11.5;
			const logoWidth = (104 / 28) * logoHeight;
			const centerX = MARGIN_X + (CONTENT_WIDTH - (prefixWidth + 5 + logoWidth)) / 2;
			text(prefix, centerX, MARGIN_X + 2, { size: CHROME_SIZE, color: COLORS.faint, target });
			drawUprevitLockup(target, centerX + prefixWidth + 5, MARGIN_X + 10.5, logoHeight);
			text(label, PAGE_WIDTH - MARGIN_X - measure(label, regular, CHROME_SIZE), MARGIN_X + 2, { size: CHROME_SIZE, color: COLORS.muted, target });
		});
		return Buffer.from(await doc.save());
	};

	return { doc, generatedAt, titleBlock, filters, stats, heading, subheading, emptyNote, table, finish };
}
