/**
 * Fills the purchase-order HTML templates in `public/data`.
 *
 * The templates are the design as authored - their <head>/CSS is untouched and
 * the body carries `{{TOKEN}}` slots and repeat markers:
 *
 *   <!--ROW-->…<!--/ROW-->               one line-item <tr>
 *   <!--TOTAL_ROW-->…<!--/TOTAL_ROW-->   the grid total, last sheet only
 *   <!--REMARKS_PAGE--> one continuation sheet of order remarks
 *   <!--ITEMS_PAGE-->…<!--/ITEMS_PAGE--> one sheet of line items (purchase1)
 *
 * Everything here is pure string work so it can be exercised without a browser.
 */

import { formatOrderRemarks, type OrderApprovalRemark } from "@/lib/orderRemarks";

export type InvoiceSheet = "purchase1" | "purchase2";

export type InvoiceTemplateRow = {
    srNo: string;
    catNo: string;
    description: string;
    /** Optional per-order note, printed under the product in bold italic. */
    productNote: string;
    capacity: string;
    qty: string;
    packSize: string;
    units: string;
    uom: string;
    unitPrice: string;
    discountPct: string;
    net: string;
};

export type InvoiceTemplateData = {
    logoSrc: string;
    titleLine1: string;
    titleLine2: string;
    docNoLabel: string;
    docNo: string;
    orderDate: string;
    docDateLabel: string;
    docDate: string;
    orderTime: string;
    customerName: string;
    outstandingDate: string;
    clientName: string;
    clientAddress: string;
    clientGst: string;
    clientPhone: string;
    clientEmail: string;
    shipName: string;
    shipAddress: string;
    shipPhone: string;
    rows: InvoiceTemplateRow[];
    lineItemCount: string;
    totalQuantity: string;
    totalNet: string;
    grossTotal: string;
    baseDiscountPct: string;
    baseDiscount: string;
    slabDiscountPct: string;
    slabDiscount: string;
    customDiscountPct: string;
    customDiscount: string;
    redeemRewards: string;
    totalDiscount: string;
    netAmount: string;
    amountInWords: string;
    paymentTerms: string;
    remarks: string;
    approvalRemarks?: OrderApprovalRemark[];
};

/* An items sheet in purchase1 is 1697px tall: 24px padding, a 242px letterhead,
   the "continued" note and section rule (~129px), a 48px table head, a 70px
   table margin and the page number. That leaves room for 24 rows of 45px plus
   the total row. */
export const ROWS_PER_ITEMS_SHEET = 24;

/* The sheet is a fixed 1697px with overflow hidden, so a sheet of tall rows
   (long product descriptions wrap) used to clip its last products. Sheets are
   filled by estimated height instead: a row is 45px until its description
   wraps past two lines, then 16.5px (15px x 1.1) per extra line. */
const ROW_HEIGHT = 45;
const ITEMS_SHEET_HEIGHT = ROWS_PER_ITEMS_SHEET * ROW_HEIGHT;
const ROW_LINE_HEIGHT = 16.5;
// ponytail: chars-per-line is a conservative average for the 33% column at
// 15px Arial (~50 mixed-case chars fit); measure the rendered rows if a font
// change makes this drift.
const DESCRIPTION_CHARS_PER_LINE = 40;

function wrappedLines(text: string): number {
    return String(text ?? "")
        .split(/\r?\n/)
        .reduce((lines, line) => lines + Math.max(1, Math.ceil(line.trim().length / DESCRIPTION_CHARS_PER_LINE)), 0);
}

export function estimateInvoiceRowHeight(row: Pick<InvoiceTemplateRow, "description" | "productNote">): number {
    const lines = wrappedLines(row.description) + (String(row.productNote ?? "").trim() ? wrappedLines(row.productNote) : 0);
    return ROW_HEIGHT + Math.max(0, lines - 2) * ROW_LINE_HEIGHT;
}

/** Splits rows into item sheets so each fits the sheet height; every row lands on exactly one sheet. */
export function paginateInvoiceRows<T extends Pick<InvoiceTemplateRow, "description" | "productNote">>(rows: T[]): T[][] {
    if (rows.length === 0) return [[]];
    const sheets: T[][] = [[]];
    let used = 0;
    for (const row of rows) {
        const height = estimateInvoiceRowHeight(row);
        const current = sheets[sheets.length - 1];
        if (current.length > 0 && used + height > ITEMS_SHEET_HEIGHT) {
            sheets.push([row]);
            used = height;
        } else {
            current.push(row);
            used += height;
        }
    }
    return sheets;
}

// purchase2 is a single sheet, so it only holds a short order.
export const SINGLE_SHEET_MAX_ITEMS = 8;

export function chooseInvoiceSheet(itemCount: number): InvoiceSheet {
    return itemCount > SINGLE_SHEET_MAX_ITEMS ? "purchase1" : "purchase2";
}

export function invoiceTemplateUrl(sheet: InvoiceSheet): string {
    return `/data/${sheet}.html`;
}

// Dealer names, addresses and notes are user data going into markup.
function escapeHtml(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function escapeMultiline(value: unknown): string {
    return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

/** Lifts a `<!--NAME-->…<!--/NAME-->` block out, leaving `replacement` behind. */
function block(template: string, name: string, replacement = ""): { body: string; rest: string } {
    const open = `<!--${name}-->`;
    const close = `<!--/${name}-->`;
    const start = template.indexOf(open);
    const end = template.indexOf(close);
    if (start === -1 || end === -1) return { body: "", rest: template };
    return {
        body: template.slice(start + open.length, end),
        rest: template.slice(0, start) + replacement + template.slice(end + close.length),
    };
}

function applyTokens(html: string, values: Record<string, string>): string {
    return html.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) =>
        Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
    );
}

function renderRow(rowTemplate: string, row: InvoiceTemplateRow): string {
    return applyTokens(rowTemplate, {
        SR_NO: escapeHtml(row.srNo),
        CAT_NO: escapeHtml(row.catNo),
        DESCRIPTION: escapeMultiline(row.description),
        // Styled inline so the design's own stylesheet stays untouched.
        PRODUCT_NOTE: String(row.productNote ?? "").trim()
            ? `<br><span style="font-style: italic; font-weight: 700;">${escapeMultiline(row.productNote)}</span>`
            : "",
        CAPACITY: escapeHtml(row.capacity),
        QTY: escapeHtml(row.qty),
        PACK_SIZE: escapeHtml(row.packSize),
        UNITS: escapeHtml(row.units),
        UOM: escapeHtml(row.uom),
        UNIT_PRICE: escapeHtml(row.unitPrice),
        DISCOUNT_PCT: escapeHtml(row.discountPct),
        NET: escapeHtml(row.net),
    });
}

// Keep densely annotated orders at a readable print size. The remarks box is
// half the sheet width; the continuation pages can fit much longer lines.
function takeRemarkLines(text: string, width: number, lineLimit: number) {
    let end = 0;
    for (let line = 0; line < lineLimit && end < text.length; line++) {
        const limit = Math.min(end + width, text.length);
        const newline = text.indexOf("\n", end);
        if (newline !== -1 && newline <= limit) {
            end = newline + 1;
        } else if (limit === text.length) {
            end = limit;
        } else {
            const space = text.lastIndexOf(" ", limit);
            end = space > end ? space + 1 : limit;
            // A forced break must not split a Unicode surrogate pair.
            const next = text.charCodeAt(end);
            if (next >= 0xdc00 && next <= 0xdfff) end++;
        }
    }
    return { content: text.slice(0, end).trimEnd(), rest: text.slice(end).trimStart() };
}

function paginateInvoiceRemarks(data: InvoiceTemplateData, enabled: boolean) {
    const text = formatOrderRemarks(data.remarks, data.approvalRemarks);
    if (!enabled || !data.approvalRemarks?.length) return { main: text, continuation: [] };

    const pages: string[] = [];
    const sections = [
        data.remarks === "N/A" ? "" : data.remarks.trim(),
        ...data.approvalRemarks.map((approval) => formatOrderRemarks("", [approval])),
    ].filter(Boolean);
    const fit = (value: string) => pages.length
        ? takeRemarkLines(value, 105, 46)
        : takeRemarkLines(value, 48, 15);
    let page = "";
    for (const original of sections) {
        let section = original.replace(/\r\n/g, "\n");
        // Leave the reviewer label with its note whenever the section fits on a fresh page.
        if (page && fit(page + "\n\n" + section).rest) {
            pages.push(page);
            page = "";
        }
        while (section) {
            const chunk = fit(page ? page + "\n\n" + section : section);
            if (chunk.rest) {
                pages.push(chunk.content);
                page = "";
            } else {
                page = chunk.content;
            }
            section = chunk.rest;
        }
    }
    if (page) pages.push(page);

    const [first, ...continuation] = pages;
    return {
        main: continuation.length ? first + "\n\nOrder remarks continue on a separate page." : first ?? text,
        continuation,
    };
}

export function fillInvoiceTemplate(template: string, data: InvoiceTemplateData): string {
    // Both repeats leave a token behind, so the grid total stays inside <tbody>.
    const rowBlock = block(template, "ROW");
    const totalBlock = block(rowBlock.rest, "TOTAL_ROW", "{{TOTAL_ROW}}");
    const itemsPage = block(totalBlock.rest, "ITEMS_PAGE", "{{ITEMS_PAGES}}");
    const remarksPage = block(itemsPage.rest, "REMARKS_PAGE", "{{REMARKS_PAGES}}");
    const remarks = paginateInvoiceRemarks(data, Boolean(remarksPage.body));
    const renderRows = (rows: InvoiceTemplateRow[]) =>
        rows.map((row) => renderRow(rowBlock.body, row)).join("\n");

    let html: string;
    if (itemsPage.body) {
        // purchase1: the grid gets its own sheets, repeated until the rows run out.
        const sheets = paginateInvoiceRows(data.rows);
        html = applyTokens(remarksPage.rest, {
            ITEMS_PAGES: sheets.map((sheetRows, index) => applyTokens(itemsPage.body, {
                ITEM_ROWS: renderRows(sheetRows),
                TOTAL_ROW: index === sheets.length - 1 ? totalBlock.body : "",
                CONTINUED_FROM: index === 0
                    ? "Continued from Page 1"
                    : `Line items continued from Page ${index + 1}`,
            })).join("\n"),
        });
    } else {
        // purchase2: one sheet, every row on it.
        html = applyTokens(remarksPage.rest, {
            ITEM_ROWS: renderRows(data.rows),
            TOTAL_ROW: totalBlock.body,
        });
    }

    html = applyTokens(html, {
        REMARKS_PAGES: remarks.continuation.map((_, index) => applyTokens(remarksPage.body, {
            CONTINUED_REMARKS: "{{REMARKS_PAGE_" + index + "}}",
        })).join("\n"),
        REMARKS_PAGE_NUMBER: remarks.continuation.length
            ? '<div class="page-number">Page {{PAGE_NO}} of {{PAGE_COUNT}}</div>'
            : "",
    });

    // Number the pages before inserting user-provided remarks.
    const pageCount = (html.match(/\{\{PAGE_NO\}\}/g) ?? []).length;
    let pageNo = 0;
    html = html
        .replace(/\{\{PAGE_NO\}\}/g, () => String(++pageNo))
        .replace(/\{\{PAGE_COUNT\}\}/g, String(pageCount));

    return applyTokens(html, {
        ...Object.fromEntries(remarks.continuation.map((value, index) => ["REMARKS_PAGE_" + index, escapeMultiline(value)])),
        LOGO_SRC: escapeHtml(data.logoSrc),
        TITLE_1: escapeHtml(data.titleLine1),
        TITLE_2: escapeHtml(data.titleLine2),
        DOC_NO_LABEL: escapeHtml(data.docNoLabel),
        DOC_NO: escapeHtml(data.docNo),
        ORDER_DATE: escapeHtml(data.orderDate),
        DOC_DATE_LABEL: escapeHtml(data.docDateLabel),
        DOC_DATE: escapeHtml(data.docDate),
        ORDER_TIME: escapeHtml(data.orderTime),
        CUSTOMER_NAME: escapeHtml(data.customerName),
        OUTSTANDING_DATE: escapeHtml(data.outstandingDate),
        CLIENT_NAME: escapeHtml(data.clientName),
        CLIENT_ADDRESS: escapeMultiline(data.clientAddress),
        CLIENT_GST: escapeHtml(data.clientGst),
        CLIENT_PHONE: escapeHtml(data.clientPhone),
        CLIENT_EMAIL: escapeHtml(data.clientEmail),
        SHIP_NAME: escapeHtml(data.shipName),
        SHIP_ADDRESS: escapeMultiline(data.shipAddress),
        SHIP_PHONE: escapeHtml(data.shipPhone),
        LINE_ITEM_COUNT: escapeHtml(data.lineItemCount),
        TOTAL_QUANTITY: escapeHtml(data.totalQuantity),
        TOTAL_NET: escapeHtml(data.totalNet),
        GROSS_TOTAL: escapeHtml(data.grossTotal),
        BASE_DISCOUNT_PCT: escapeHtml(data.baseDiscountPct),
        BASE_DISCOUNT: escapeHtml(data.baseDiscount),
        SLAB_DISCOUNT_PCT: escapeHtml(data.slabDiscountPct),
        SLAB_DISCOUNT: escapeHtml(data.slabDiscount),
        CUSTOM_DISCOUNT_PCT: escapeHtml(data.customDiscountPct),
        CUSTOM_DISCOUNT: escapeHtml(data.customDiscount),
        REDEEM_REWARDS: escapeHtml(data.redeemRewards),
        TOTAL_DISCOUNT: escapeHtml(data.totalDiscount),
        NET_AMOUNT: escapeHtml(data.netAmount),
        AMOUNT_IN_WORDS: escapeMultiline(data.amountInWords),
        PAYMENT_TERMS: escapeMultiline(data.paymentTerms),
        REMARKS: escapeMultiline(remarks.main),
    });
}
