/** What the order PDF prints, already formatted. Filled by invoicegenerator, drawn by orderPdf. */
import type { OrderApprovalRemark } from "@/lib/orderRemarks";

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
    /** "50%", or empty for a fixed-value discount. */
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
    /** Dealer who wrote `remarks`; unset when it is only a fallback reason. */
    remarksBy?: string;
    approvalRemarks?: OrderApprovalRemark[];
};
