/**
 * Draws the Sale Order / Purchase Order / Invoice PDF as real vector content
 * (selectable text, no screenshots), to the measurements of the approved design
 * "Sale_Order_Format_for_DMS_OMSONS_Blue".
 *
 * All positions are millimetres on A4, all text positions are baselines, and
 * every number below was read off that PDF. Two layouts share the same blocks:
 *   - single page, when everything really fits on one A4 sheet
 *   - overview page + line-item pages, when it does not
 *
 * Nothing here touches the DOM except the fallback in `drawUnsupported`, so the
 * layout can be rendered and checked from plain node.
 */
import jsPDF from "jspdf";
import { formatOrderRemarks } from "@/lib/orderRemarks";
import { ORDER_PDF_ICONS } from "@/lib/orderPdfIcons";
import type { InvoiceTemplateData, InvoiceTemplateRow } from "@/lib/invoiceTemplate";

// ─── Theme ────────────────────────────────────────────────────────────────────
const BLUE = "#006bb7";
const PANEL = "#f8fcfd";
const TABLE_HEAD = "#c7d4ed";
const BORDER = "#cccccc";
const GREY = "#666666";
const SIGN_LINE = "#2b2a29";
const BLACK = "#000000";
const WHITE = "#ffffff";

const PT = 25.4 / 72;
const BORDER_WIDTH = 0.57 * PT;
const LEFT = 10;
const RIGHT = 200;
const MIDDLE = 105;
const RADIUS = 2.31;

const BODY = 8;
const HEADING = 11;
const TITLE = 16;
const FOOTER = 7.5;
const LINE = 3.16; // wrapped 8pt text
const DETAIL_LINE = 5.043; // the airier client / terms lines

const PAGE_NUMBER_Y = 286.45;
const TABLE_BOTTOM = 280; // line items stop here, clear of the page number
const SIGNATURE_BOTTOM = 288.5; // lowest baseline allowed for "Signature & Date"

const FONT = "LiberationSans"; // metric-compatible with Arial, free to ship
type FontStyle = "normal" | "bold" | "italic" | "bolditalic";

export const ORDER_PDF_FONT_FILES: Record<FontStyle, string> = {
    normal: "LiberationSans-Regular.ttf",
    bold: "LiberationSans-Bold.ttf",
    italic: "LiberationSans-Italic.ttf",
    bolditalic: "LiberationSans-BoldItalic.ttf",
};

export type OrderPdfAssets = {
    /** Raw TTF bytes as a binary string, one per style. */
    fonts: Record<FontStyle, string>;
    /** Logo as a PNG data URL. */
    logo: string;
};

const COMPANY = {
    name: "Omsons Glassware Pvt. Ltd.",
    lines: [
        "Khata No. 278/364 and 285/372, Hadbast No. 66, Khuda Kalan to Sapehra Road,",
        "P.O. Pilkhani Ambala Cantt 133104, Haryana - INDIA",
        "Email: sales@omsonsnsi.com  |  Phone: +91 82210 01208",
        "GSTIN: 06AACCO7631A1ZV  |  PAN: AACCO7631A",
    ],
};

const TERMS = [
    "Goods once sold will not be taken back.",
    "Delivery timeline as discussed.",
    "Payment terms as agreed.",
    "GST and other applicable taxes are extra.",
    "Any damage must be reported within 48 hours.",
    "Subject to Ambala, Haryana jurisdiction.",
].map((term, index) => `${index + 1}.  ${term}`);

// ─── Drawing primitives ───────────────────────────────────────────────────────
type TextOptions = {
    size?: number;
    style?: FontStyle;
    color?: string;
    align?: "left" | "center" | "right";
    /** Shrinks just this text when it is wider than this. */
    maxWidth?: number;
    /** The design thickens regular Arial for the table headings. */
    thicken?: boolean;
};

type Corners = { tl?: number; tr?: number; br?: number; bl?: number };
const ALL_CORNERS: Corners = { tl: RADIUS, tr: RADIUS, br: RADIUS, bl: RADIUS };
const KAPPA = 0.5523;

class Sheet {
    constructor(readonly doc: jsPDF) {}

    font(size = BODY, style: FontStyle = "normal") {
        this.doc.setFont(FONT, style);
        this.doc.setFontSize(size);
    }

    private supports(value: string) {
        const glyphs = (this.doc.getFont() as unknown as { metadata: { characterToGlyph: (code: number) => number } }).metadata;
        return Array.from(value).every((char) => {
            const code = char.codePointAt(0) ?? 0;
            return code <= 0xffff && glyphs.characterToGlyph(code) > 0;
        });
    }

    wrap(value: string, width: number, size = BODY, style: FontStyle = "normal"): string[] {
        this.font(size, style);
        return clean(value).split("\n").flatMap((line) => this.doc.splitTextToSize(line.trimEnd(), width) as string[]);
    }

    text(value: string, x: number, y: number, options: TextOptions = {}) {
        const { style = "normal", color = BLACK, align = "left", maxWidth, thicken } = options;
        let size = options.size ?? BODY;
        const content = clean(value);
        if (!content.trim()) return 0;
        this.font(size, style);
        let width = this.doc.getTextWidth(content);
        if (maxWidth && width > maxWidth) {
            size *= maxWidth / width;
            width = maxWidth;
            this.doc.setFontSize(size);
        }
        if (!this.supports(content)) {
            this.drawUnsupported(content, x, y, size, style, color, align, maxWidth);
            return width;
        }
        this.doc.setTextColor(color);
        if (thicken) {
            this.doc.setDrawColor(color);
            this.doc.setLineWidth(0.35 * PT);
        }
        this.doc.text(content, x, y, { align, renderingMode: thicken ? "fillThenStroke" : "fill" });
        return width;
    }

    /**
     * Hindi, emoji and other scripts the embedded font has no glyphs for: let the
     * browser shape that one line and place it as a small picture, rather than
     * printing empty boxes. Everything else stays real text.
     */
    private drawUnsupported(
        value: string, x: number, y: number, size: number, style: FontStyle, color: string,
        align: "left" | "center" | "right", maxWidth?: number,
    ) {
        const canvas = typeof document === "undefined" ? null : document.createElement("canvas");
        const context = canvas?.getContext("2d");
        if (!canvas || !context) {
            this.doc.setTextColor(color);
            this.doc.text(Array.from(value).map((char) => (this.supports(char) ? char : "?")).join(""), x, y, { align });
            return;
        }
        const scale = 6; // pixels per point, about 430 dpi
        const css = `${style.includes("italic") ? "italic " : ""}${style.includes("bold") ? "bold " : ""}${size * scale}px Arial, sans-serif`;
        context.font = css;
        canvas.width = Math.ceil(context.measureText(value).width) + 2;
        canvas.height = Math.ceil(size * scale * 1.5);
        context.font = css;
        context.fillStyle = color;
        context.fillText(value, 0, size * scale * 1.1);
        const shrink = maxWidth ? Math.min(1, maxWidth / ((canvas.width / scale) * PT)) : 1;
        const width = (canvas.width / scale) * PT * shrink;
        const left = align === "center" ? x - width / 2 : align === "right" ? x - width : x;
        this.doc.addImage(canvas.toDataURL("image/png"), "PNG", left, y - size * 1.1 * PT * shrink, width, (canvas.height / scale) * PT * shrink);
    }

    line(x1: number, y1: number, x2: number, y2: number, color = BORDER) {
        this.doc.setDrawColor(color);
        this.doc.setLineWidth(BORDER_WIDTH);
        this.doc.line(x1, y1, x2, y2);
    }

    fillRect(x: number, y: number, width: number, height: number, color: string) {
        this.doc.setFillColor(color);
        this.doc.rect(x, y, width, height, "F");
    }

    /** Rectangle with each corner rounded (or not) on its own. */
    box(x: number, y: number, width: number, height: number, corners: Corners, fill?: string | null, stroke = true) {
        const { tl = 0, tr = 0, br = 0, bl = 0 } = corners;
        const right = x + width;
        const bottom = y + height;
        const k = (radius: number) => radius * (1 - KAPPA);
        this.doc.path([
            { op: "m", c: [x + tl, y] },
            { op: "l", c: [right - tr, y] },
            { op: "c", c: [right - k(tr), y, right, y + k(tr), right, y + tr] },
            { op: "l", c: [right, bottom - br] },
            { op: "c", c: [right, bottom - k(br), right - k(br), bottom, right - br, bottom] },
            { op: "l", c: [x + bl, bottom] },
            { op: "c", c: [x + k(bl), bottom, x, bottom - k(bl), x, bottom - bl] },
            { op: "l", c: [x, y + tl] },
            { op: "c", c: [x, y + k(tl), x + k(tl), y, x + tl, y] },
            { op: "h", c: [] },
        ]);
        if (fill) this.doc.setFillColor(fill);
        if (stroke) {
            this.doc.setDrawColor(BORDER);
            this.doc.setLineWidth(BORDER_WIDTH);
        }
        if (fill && stroke) this.doc.fillStroke();
        else if (fill) this.doc.fill();
        else this.doc.stroke();
    }

    /** Icon outlines taken from the design, relative to their info cell. */
    icon(name: keyof typeof ORDER_PDF_ICONS, x: number, y: number) {
        const segments = ORDER_PDF_ICONS[name].match(/[MLCZ][^MLCZ]*/g) ?? [];
        this.doc.path(segments.map((segment) => ({
            op: segment[0] === "Z" ? "h" : segment[0].toLowerCase(),
            c: (segment.slice(1).match(/-?[\d.]+/g) ?? []).map((value, index) => Number(value) + (index % 2 ? y : x)),
        })));
        this.doc.setFillColor(GREY);
        this.doc.fillEvenOdd();
    }

    heading(title: string, baseline: number) {
        const width = this.text(title, 9.85, baseline, { size: HEADING, style: "bold" });
        const start = 9.85 + width + 2;
        this.fillRect(start, baseline - 0.62, RIGHT - start, 0.62, BLUE);
    }
}

// Tabs, control characters and narrow spaces have no glyph and would print as boxes.
function clean(value: unknown): string {
    return String(value ?? "")
        .normalize("NFC")
        .replace(/\r\n?/g, "\n")
        .replace(/[\t\u00a0\u2000-\u200a\u202f]/g, " ")
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u2060\ufe0f\ufeff]/g, "");
}

/** Baseline that centres one 8pt line in a box. */
const centred = (top: number, height: number) => top + height / 2 + 1.015;

// ─── Shared blocks ────────────────────────────────────────────────────────────
function documentHeader(sheet: Sheet, data: InvoiceTemplateData, logo: string, rule: boolean) {
    // The PNG carries a white margin; this places the artwork itself at 9.99–36.17mm.
    const scale = 26.18 / 446;
    sheet.doc.addImage(logo, "PNG", 9.99 - 14 * scale, 9.99 - 5 * scale, 474 * scale, 288 * scale, "logo");

    sheet.text(COMPANY.name, 46.18, 14.56, { size: TITLE, style: "bold" });
    COMPANY.lines.forEach((line, index) => sheet.text(line, 51.48, 22.46 + index * 4.413, { color: GREY }));

    const centre = 184.3;
    const maxWidth = 31.39;
    sheet.text(data.titleLine1, centre, 19.16, { size: TITLE, style: "bold", align: "center", maxWidth: maxWidth + 0.5 });
    sheet.text(data.titleLine2, centre, 26.1, { size: TITLE, style: "bold", color: BLUE, align: "center", maxWidth });
    sheet.fillRect(168.61, 27.98, maxWidth, 0.24, BLUE);
    sheet.box(168.61, 30.04, maxWidth, 10.19, { tl: 0.78, tr: 0.78, br: 0.78, bl: 0.78 }, PANEL, false);
    sheet.text(data.docNoLabel, centre, 34.4, { size: HEADING, style: "bold", color: BLUE, align: "center", maxWidth: maxWidth - 1 });
    sheet.text(data.docNo, centre, 38.64, { size: HEADING, style: "bold", align: "center", maxWidth: maxWidth - 1 });
    if (rule) sheet.fillRect(LEFT, 41.55, RIGHT - LEFT, 0.62, BLUE);
}

/** Returns the bottom edge. */
function orderInformation(sheet: Sheet, data: InvoiceTemplateData, top: number): number {
    const columns = [LEFT, 73.33, 136.67, RIGHT];
    const customer = sheet.wrap(data.customerName, 47);
    const rowHeight = 13.44;
    const extra = (customer.length - 1) * LINE; // a long customer name wraps
    const bottom = top + rowHeight * 2 + extra;
    sheet.box(LEFT, top, RIGHT - LEFT, bottom - top, { tl: 1.23, tr: 1.23, br: 1.23, bl: 1.23 });
    sheet.line(LEFT, top + rowHeight, RIGHT, top + rowHeight);

    const rows = [
        { y: top, height: rowHeight, cells: [
            { icon: "calendar", label: "Order Date", value: [data.orderDate] },
            { icon: "calendar", label: data.docDateLabel, value: [data.docDate] },
            { icon: "clock", label: "Order Time", value: [data.orderTime] },
        ] },
        { y: top + rowHeight, height: rowHeight + extra, cells: [
            { icon: "people", label: "Customer Name", value: customer },
            { icon: "calendarCheck", label: "Outstanding Date", value: [data.outstandingDate] },
        ] },
    ] as const;
    for (const row of rows) {
        for (const x of columns.slice(1, 3)) sheet.line(x, row.y + 2.08, x, row.y + row.height - 2.08);
        row.cells.forEach((cell, index) => {
            sheet.icon(cell.icon, columns[index], row.y);
            sheet.text(cell.label, columns[index] + 14.5, row.y + 5.52, { style: "bold" });
            cell.value.forEach((line, lineIndex) => sheet.text(line, columns[index] + 14.5, row.y + 9.94 + lineIndex * LINE));
        });
    }
    return bottom;
}

type DetailLine = { label: string; lines: string[] };

/** `minLines` keeps the design's panel height; 0 lets short addresses take less room. */
function customerDetails(sheet: Sheet, data: InvoiceTemplateData, top: number, minLines: number, draw = true, pitch = DETAIL_LINE): number {
    const field = (label: string, value: string): DetailLine => ({ label, lines: sheet.wrap(value, 58.5) });
    const panels = [
        { x: LEFT, title: "CLIENT DETAILS", fields: [
            field("Name", data.clientName), field("Address", data.clientAddress), field("GST No.", data.clientGst),
            field("Phone", data.clientPhone), field("Email", data.clientEmail),
        ] },
        { x: 107.24, title: "SHIP TO DETAILS", fields: [
            field("Name", data.shipName), field("Address", data.shipAddress), field("Phone", data.shipPhone),
        ] },
    ];
    const lineCount = Math.max(minLines, ...panels.map((panel) => panel.fields.reduce((sum, item) => sum + item.lines.length, 0)));
    const height = 15.23 + (lineCount - 1) * pitch + 4.36;
    if (!draw) return top + height;

    for (const { x, title, fields } of panels) {
        sheet.box(x, top, 92.76, height, ALL_CORNERS, PANEL);
        // Ribbon: rounded top-left, slanted right edge easing into the bottom.
        const k = RADIUS * (1 - KAPPA);
        sheet.doc.path([
            { op: "m", c: [x, top + 9.08] },
            { op: "l", c: [x, top + RADIUS] },
            { op: "c", c: [x, top + k, x + k, top, x + RADIUS, top] },
            { op: "l", c: [x + 56.83, top] },
            { op: "l", c: [x + 53.2, top + 7.85] },
            { op: "c", c: [x + 52.85, top + 8.6, x + 52.3, top + 9.08, x + 51.4, top + 9.08] },
            { op: "h", c: [] },
        ]);
        sheet.doc.setFillColor(BLUE);
        sheet.doc.fill();
        sheet.text(title, x + 3.24, top + 5.95, { size: HEADING, style: "bold", color: WHITE });

        let y = top + 15.23;
        for (const { label, lines } of fields) {
            sheet.text(label, x + 3.4, y, { style: "bold" });
            sheet.text(":", x + 27.57, y);
            for (const line of lines) {
                sheet.text(line, x + 31.98, y);
                y += pitch;
            }
        }
    }
    return top + height;
}

// ─── Line items ───────────────────────────────────────────────────────────────
const COLUMNS: Array<{ heading: string[]; key: keyof InvoiceTemplateRow; left: number; right: number; fit?: boolean }> = [
    { heading: ["Sr.", "No."], key: "srNo", left: 10, right: 17.78, fit: true },
    { heading: ["Cat No."], key: "catNo", left: 17.78, right: 34.76 },
    { heading: ["Product Description"], key: "description", left: 34.76, right: 97.06 },
    { heading: ["Capacity"], key: "capacity", left: 97.06, right: 109.8 },
    { heading: ["Qty."], key: "qty", left: 109.8, right: 122.54, fit: true },
    { heading: ["Pack", "Size"], key: "packSize", left: 122.54, right: 135.28, fit: true },
    { heading: ["No. of", "Units"], key: "units", left: 135.28, right: 146.24, fit: true },
    { heading: ["UOM"], key: "uom", left: 146.24, right: 157.2 },
    { heading: ["Unit", "Price"], key: "unitPrice", left: 157.2, right: 169.94, fit: true },
    { heading: ["Discount", "(%)"], key: "discountPct", left: 169.94, right: 182.67, fit: true },
    { heading: ["Net Amount"], key: "net", left: 182.67, right: 200, fit: true },
];
const ROW_HEIGHT = 8.87;
const TOTAL_HEIGHT = 7.11; // single page; on item pages the TOTAL row is a full row
const CONTINUATION_TABLE_TOP = 65.45;

type CellLine = { text: string; style: FontStyle };
type MeasuredRow = { cells: CellLine[][]; height: number; size: number };

function measureRow(sheet: Sheet, row: InvoiceTemplateRow): MeasuredRow {
    const tallest = TABLE_BOTTOM - CONTINUATION_TABLE_TOP - ROW_HEIGHT * 2;
    for (let size = BODY; ; size -= 0.5) {
        const cells = COLUMNS.map(({ key, left, right, fit }) => {
            const value = String(row[key] ?? "");
            // Numbers stay on one line (shrunk if huge); words wrap.
            const lines: CellLine[] = (fit ? [value] : sheet.wrap(value, right - left - 2, size)).map((text) => ({ text, style: "normal" }));
            if (key === "description" && row.productNote.trim()) {
                lines.push(...sheet.wrap(row.productNote, right - left - 2, size, "bolditalic").map((text) => ({ text, style: "bolditalic" as const })));
            }
            return lines;
        });
        const lineCount = Math.max(...cells.map((lines) => lines.length));
        const height = Math.max(ROW_HEIGHT, lineCount * LINE * (size / BODY) + 2.55);
        // A row is never split, so text longer than a whole page is set smaller.
        if (height <= tallest || size <= 2) return { cells, height, size };
    }
}

function tableHead(sheet: Sheet, top: number) {
    COLUMNS.forEach(({ left, right }, index) => {
        const corners = index === 0 ? { tl: RADIUS } : index === COLUMNS.length - 1 ? { tr: RADIUS } : {};
        sheet.box(left, top, right - left, ROW_HEIGHT, corners, TABLE_HEAD);
    });
    COLUMNS.forEach(({ heading, left, right }) => {
        const first = centred(top, ROW_HEIGHT) - ((heading.length - 1) * LINE) / 2;
        heading.forEach((line, index) => sheet.text(line, (left + right) / 2, first + index * LINE, {
            align: "center", thicken: true, maxWidth: right - left - 0.8,
        }));
    });
}

/** Draws rows and, with `total`, the TOTAL row. Returns the table's bottom edge. */
function lineItemsTable(sheet: Sheet, rows: MeasuredRow[], top: number, total: InvoiceTemplateData | null, totalHeight = TOTAL_HEIGHT): number {
    tableHead(sheet, top);
    let y = top + ROW_HEIGHT;
    rows.forEach((row, rowIndex) => {
        const closing = !total && rowIndex === rows.length - 1;
        const lineHeight = LINE * (row.size / BODY);
        COLUMNS.forEach(({ left, right }, index) => {
            const corners = !closing ? {} : index === 0 ? { bl: RADIUS } : index === COLUMNS.length - 1 ? { br: RADIUS } : {};
            sheet.box(left, y, right - left, row.height, corners);
            const lines = row.cells[index];
            const first = centred(y, row.height) - ((lines.length - 1) * lineHeight) / 2;
            lines.forEach((line, lineIndex) => sheet.text(line.text, (left + right) / 2, first + lineIndex * lineHeight, {
                align: "center", size: row.size, style: line.style, maxWidth: right - left - 1,
            }));
        });
        y += row.height;
    });
    if (!total) return y;

    sheet.box(LEFT, y, 97.06 - LEFT, totalHeight, { bl: RADIUS }, PANEL);
    const baseline = centred(y, totalHeight);
    sheet.text("TOTAL", (LEFT + 97.06) / 2, baseline, { style: "bold", align: "center" });
    COLUMNS.slice(3).forEach(({ key, left, right }) => {
        sheet.box(left, y, right - left, totalHeight, key === "net" ? { br: RADIUS } : {}, PANEL);
        const value = key === "qty" ? total.totalQuantity : key === "net" ? total.totalNet : "";
        sheet.text(value, (left + right) / 2, baseline, { style: "bold", align: "center", maxWidth: right - left - 1 });
    });
    return y + totalHeight;
}

/** Fills pages greedily; the last page always keeps room for the TOTAL row next to a product. */
export function paginateRowHeights(heights: number[], available: number, totalHeight: number): number[][] {
    const pages: number[][] = [[]];
    let used = 0;
    heights.forEach((height, index) => {
        const needed = height + (index === heights.length - 1 ? totalHeight : 0);
        if (pages[pages.length - 1].length && used + needed > available) {
            pages.push([]);
            used = 0;
        }
        pages[pages.length - 1].push(index);
        used += height;
    });
    return pages;
}

// ─── Totals, terms and signatures ─────────────────────────────────────────────
function summaryRows(data: InvoiceTemplateData): Array<[string, string]> {
    const label = (name: string, percent: string) => (percent ? `${name} (${percent})` : name);
    return [
        ["Gross Total", data.grossTotal],
        [label("Standard Discount", data.baseDiscountPct), data.baseDiscount],
        [label("Slab Discount", data.slabDiscountPct), data.slabDiscount],
        [label("Custom Discount", data.customDiscountPct), data.customDiscount],
        ["Redeem Rewards", data.redeemRewards],
        ["TOTAL DISCOUNT", data.totalDiscount],
        ["NET AMOUNT", data.netAmount],
    ];
}

function summaryText(sheet: Sheet, rows: Array<[string, string]>, top: number, rowHeight: number, labelX: number, valueX: number) {
    rows.forEach(([label, value], index) => {
        const net = index === rows.length - 1;
        const style = index >= rows.length - 2 ? "bold" : "normal";
        const size = net ? HEADING : BODY;
        const y = centred(top + index * rowHeight, rowHeight) + (net ? 0.37 : 0);
        sheet.text(label, labelX, y, { size, style, color: net ? BLUE : BLACK });
        sheet.text(value, valueX, y, { size, style, align: "right", maxWidth: 29 });
    });
}

function amountInWords(sheet: Sheet, data: InvoiceTemplateData, top: number, filled: boolean, draw = true): number {
    const words = sheet.wrap(data.amountInWords, 89.5);
    const terms = sheet.wrap(data.paymentTerms, 87);
    const height = 14.7 + (Math.max(words.length, terms.length) - 1) * LINE;
    if (!draw) return top + height;
    sheet.box(LEFT, top, RIGHT - LEFT, height, ALL_CORNERS, filled ? PANEL : null);
    const inset = filled ? 0 : 1.62;
    sheet.line(MIDDLE, top + inset, MIDDLE, top + height - inset);
    sheet.text("Amount in Words", 13.4, top + 5.21, { size: HEADING, style: "bold", color: BLUE });
    sheet.text("Payment Terms", 110.35, top + 5.21, { size: HEADING, style: "bold", color: BLUE });
    words.forEach((line, index) => sheet.text(line, 13.17, top + 11.67 + index * LINE));
    terms.forEach((line, index) => sheet.text(line, 110.42, top + 11.67 + index * LINE));
    return top + height;
}

const SIGNATURE_HEIGHT = 15.14; // "Checked by" baseline to "Signature & Date" baseline

function signatures(sheet: Sheet, baseline: number) {
    [["Checked by", 13.16], ["Accepted by", 127.4]].forEach(([label, x]) => {
        sheet.text(String(label), Number(x), baseline);
        sheet.line(Number(x) + 0.16, baseline + 10.61, Number(x) + 69.28, baseline + 10.61, SIGN_LINE);
        sheet.text("Signature & Date", Number(x), baseline + SIGNATURE_HEIGHT);
    });
}

function remarksText(data: InvoiceTemplateData): string {
    return formatOrderRemarks(data.remarks, data.approvalRemarks, data.remarksBy) || "N/A";
}

// ─── Layout 1: everything on one page ─────────────────────────────────────────
/** Draws the single-page document, or returns false untouched when it would not fit. */
function singlePage(sheet: Sheet, data: InvoiceTemplateData, logo: string, rows: MeasuredRow[]): boolean {
    const remarks = sheet.wrap(remarksText(data), 74.5);
    const remarksHeight = 9.72 + (remarks.length - 1) * LINE;
    const panelHeight = 56.52 + remarksHeight - 9.72;
    const infoTop = 47.25;
    const infoBottom = infoTop + 26.88 + (sheet.wrap(data.customerName, 47).length - 1) * LINE;
    const tableHeight = ROW_HEIGHT + rows.reduce((sum, row) => sum + row.height, 0) + TOTAL_HEIGHT;
    const signatureEnd = (minLines: number) => {
        const tableBottom = customerDetails(sheet, data, infoBottom + 2.93, minLines, false) + 12.85 + tableHeight;
        return amountInWords(sheet, data, tableBottom + 3.27 + panelHeight + 4.4, false, false) + 4.98 + SIGNATURE_HEIGHT;
    };
    // Keep the design's panel height if it fits, else let short addresses give up their blank lines.
    const minLines = [8, 0].find((lines) => signatureEnd(lines) <= SIGNATURE_BOTTOM);
    if (minLines === undefined) return false;

    documentHeader(sheet, data, logo, true);
    orderInformation(sheet, data, infoTop);
    const detailsBottom = customerDetails(sheet, data, infoBottom + 2.93, minLines);
    sheet.heading("Line Items", detailsBottom + 7.8);
    const top = lineItemsTable(sheet, rows, detailsBottom + 12.85, data) + 3.27;

    // Remarks and Terms & Conditions
    sheet.box(LEFT, top, 92.76, panelHeight, ALL_CORNERS);
    sheet.text("Remarks", 15.35, top + 6.28, { size: HEADING, style: "bold", color: BLUE });
    sheet.box(15.64, top + 10.13, 79.58, remarksHeight, ALL_CORNERS);
    remarks.forEach((line, index) => sheet.text(line, 17.86, top + 16 + index * LINE));
    const termsTop = top + 10.13 + remarksHeight;
    sheet.text("Terms & Conditions", 15.55, termsTop + 8.45, { size: HEADING, style: "bold", color: BLUE });
    TERMS.forEach((term, index) => sheet.text(term, 15.6, termsTop + 15.85 + index * 3.626));

    // Order Summary
    const split = 159.23;
    const right = { x: 107.24, width: RIGHT - 107.24 };
    const summaryTop = top + 10.54;
    const summaryRowHeight = (panelHeight - 10.54) / 7;
    sheet.box(right.x, top, right.width, 10.54, { tl: RADIUS, tr: RADIUS }, WHITE);
    sheet.text("Order Summary", 112.71, top + 6.28, { size: HEADING, style: "bold", color: BLUE });
    const summary = summaryRows(data);
    summary.forEach((_, index) => {
        const y = summaryTop + index * summaryRowHeight;
        const last = index === summary.length - 1;
        sheet.box(right.x, y, split - right.x, summaryRowHeight, last ? { bl: RADIUS } : {}, PANEL);
        sheet.box(split, y, RIGHT - split, summaryRowHeight, last ? { br: RADIUS } : {}, last ? PANEL : WHITE);
    });
    summaryText(sheet, summary, summaryTop, summaryRowHeight, 112.73, 190.2);

    signatures(sheet, amountInWords(sheet, data, top + panelHeight + 4.4, false) + 4.98);
    return true;
}

// ─── Layout 2: overview page, then line-item pages ────────────────────────────
/** Draws page one and returns the remark lines that did not fit on it. */
function overviewPage(sheet: Sheet, data: InvoiceTemplateData, logo: string): string[] {
    documentHeader(sheet, data, logo, true);
    const infoBottom = orderInformation(sheet, data, 47.89);
    const detailsTop = infoBottom + 5.73;

    const body = remarksText(data);
    const remarkLayout = (size: number, gap: number) => {
        const lines = sheet.wrap(body, 88, size);
        const pitch = LINE * (size / BODY);
        const offsets: number[] = [];
        let end = 0;
        for (const line of lines) {
            offsets.push(end);
            end += line.trim() ? pitch : gap;
        }
        // The remarks cell is five of the summary's seven rows.
        return { lines, size, offsets, wanted: ((11 + offsets[offsets.length - 1]) * 7) / 5 };
    };
    // Everything under the summary, from its bottom edge to the last signature line.
    const below = amountInWords(sheet, data, 2.65, true, false) + 13.62 + 25.96 + 7.79 + SIGNATURE_HEIGHT;
    const room = (minLines: number, pitch?: number) => SIGNATURE_BOTTOM - 3 - below - (customerDetails(sheet, data, detailsTop, minLines, false, pitch) + 13.61);
    // All remarks belong on this page: close the gaps between them, then set them slightly smaller.
    // Only what is still too long continues after the items, at full size.
    const layouts = [[BODY, LINE], [BODY, 1], [7.5, 1], [7, 1], [6.5, 1], [6, 1]].map(([size, gap]) => remarkLayout(size, gap));
    const fitting = layouts.find((layout) => layout.wanted <= Math.max(54.89, room(0)));
    const { lines: remarks, size: remarkSize, offsets, wanted } = fitting ?? layouts[0];
    // Long remarks first take the blank address lines.
    const minLines = room(8) >= Math.max(54.89, wanted) ? 8 : 0;
    // ponytail: a very long address closes up its lines; past 16 lines (~600 characters) page one would still overflow.
    const pitch = room(minLines) >= 40 ? DETAIL_LINE : LINE + 0.1;
    const height = Math.max(33, Math.min(Math.max(54.89, wanted), room(minLines, pitch)));

    const detailsBottom = customerDetails(sheet, data, detailsTop, minLines, true, pitch);
    sheet.heading("Order Summary", detailsBottom + 8.56);
    const top = detailsBottom + 13.61;
    const rowHeight = height / 7;
    sheet.box(LEFT, top, RIGHT - LEFT, height, ALL_CORNERS, PANEL);
    sheet.line(MIDDLE, top, MIDDLE, top + height);
    for (let row = 1; row < 7; row += 1) sheet.line(row < 3 ? LEFT : MIDDLE, top + row * rowHeight, RIGHT, top + row * rowHeight);
    sheet.line(70.32, top, 70.32, top + rowHeight * 2);
    sheet.line(156.99, top, 156.99, top + height);
    [["Total Line Items", data.lineItemCount], ["Total Item Quantity", data.totalQuantity]].forEach(([label, value], index) => {
        const y = centred(top + index * rowHeight, rowHeight);
        sheet.text(label, 13.33, y);
        sheet.text(value, 87.66, y, { align: "center", maxWidth: 32 });
    });
    summaryText(sheet, summaryRows(data), top, rowHeight, 110.5, 187.95);

    const remarksTop = top + rowHeight * 2;
    sheet.text("Order Remarks", 13.23, remarksTop + 4.92, { size: HEADING, style: "bold", color: BLUE });
    const space = top + height - remarksTop - 11;
    const fits = offsets[offsets.length - 1] <= space + 0.01;
    const capacity = Math.floor(space / LINE) + 1;
    const shown = fits ? remarks : remarks.slice(0, capacity - 1);
    shown.forEach((line, index) => sheet.text(line, 13.33, remarksTop + 9.6 + (fits ? offsets[index] : index * LINE), { size: fits ? remarkSize : BODY }));
    if (!fits) sheet.text("Order remarks continue after the line items.", 13.33, remarksTop + 9.6 + (capacity - 1) * LINE, { style: "italic" });

    const amountBottom = amountInWords(sheet, data, top + height + 2.65, true);
    sheet.heading("Terms & Conditions", amountBottom + 8.57);
    const termsTop = amountBottom + 13.62;
    sheet.box(LEFT, termsTop, RIGHT - LEFT, 25.96, ALL_CORNERS, PANEL);
    TERMS.forEach((term, index) => sheet.text(term, index < 3 ? 17.6 : 110.6, termsTop + 4.84 + (index % 3) * DETAIL_LINE));
    sheet.text("Items Details on next Page", 104.95, termsTop + 22.58, { align: "center" });
    sheet.doc.setLineCap("round");
    sheet.doc.setDrawColor("#808080");
    sheet.doc.setLineWidth(0.85 * PT);
    sheet.doc.setLineDashPattern([0.85 * PT, 4.25 * PT], 0);
    sheet.doc.line(85.9, termsTop + 21.86, 54.51, termsTop + 21.86);
    sheet.doc.line(155.55, termsTop + 21.86, 124.16, termsTop + 21.86);
    sheet.doc.setLineDashPattern([], 0);
    sheet.doc.setLineCap("butt");

    signatures(sheet, termsTop + 25.96 + 7.79);
    return fits ? [] : remarks.slice(capacity - 1); // wrapped at 8pt whenever they do not fit
}

function continuationHeader(sheet: Sheet, data: InvoiceTemplateData, logo: string, title: string) {
    sheet.doc.addPage();
    documentHeader(sheet, data, logo, false);
    sheet.text(`Continued from Page ${sheet.doc.getNumberOfPages() - 1}`, RIGHT, 50.09, { style: "italic", align: "right" });
    sheet.heading(title, 60.4);
}

function multiPage(sheet: Sheet, data: InvoiceTemplateData, logo: string, rows: MeasuredRow[]) {
    let remarks = overviewPage(sheet, data, logo);

    const pages = paginateRowHeights(rows.map((row) => row.height), TABLE_BOTTOM - CONTINUATION_TABLE_TOP - ROW_HEIGHT, ROW_HEIGHT);
    let y = 0;
    pages.forEach((indexes, page) => {
        continuationHeader(sheet, data, logo, "Line Items");
        y = lineItemsTable(sheet, indexes.map((index) => rows[index]), CONTINUATION_TABLE_TOP, page === pages.length - 1 ? data : null, ROW_HEIGHT);
    });

    // Remarks that outgrew page one: under the last item if there is room, else on their own page.
    if (remarks.length && y + 9 + 5 + 6 * LINE <= TABLE_BOTTOM) {
        y += 9;
        sheet.heading("Order Remarks (continued)", y);
    } else if (remarks.length) {
        y = 60.4;
        continuationHeader(sheet, data, logo, "Order Remarks (continued)");
    }
    while (remarks.length) {
        const count = Math.max(1, Math.floor((TABLE_BOTTOM - y - 6) / LINE));
        remarks.slice(0, count).forEach((line, index) => sheet.text(line, 13.33, y + 6 + index * LINE));
        remarks = remarks.slice(count);
        if (remarks.length) {
            y = 60.4;
            continuationHeader(sheet, data, logo, "Order Remarks (continued)");
        }
    }

    const pageCount = sheet.doc.getNumberOfPages();
    for (let page = 1; page <= pageCount; page += 1) {
        sheet.doc.setPage(page);
        sheet.text(`Page ${page} of ${pageCount}`, RIGHT, PAGE_NUMBER_Y, { size: FOOTER, style: "italic", align: "right" });
    }
}

// ─── Entry point ──────────────────────────────────────────────────────────────
export function renderOrderPdf(data: InvoiceTemplateData, assets: OrderPdfAssets): jsPDF {
    const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true, putOnlyUsedFonts: true });
    (Object.keys(ORDER_PDF_FONT_FILES) as FontStyle[]).forEach((style) => {
        doc.addFileToVFS(ORDER_PDF_FONT_FILES[style], assets.fonts[style]);
        doc.addFont(ORDER_PDF_FONT_FILES[style], FONT, style);
    });
    doc.setProperties({ title: `${data.titleLine1} ${data.titleLine2} ${data.docNo}`.trim(), author: COMPANY.name });

    const sheet = new Sheet(doc);
    const rows = data.rows.map((row) => measureRow(sheet, row));
    if (!singlePage(sheet, data, assets.logo, rows)) multiPage(sheet, data, assets.logo, rows);
    return doc;
}
