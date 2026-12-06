/**
 * The fixed A4 copies of the salesman app's DOCUMENTS — sale invoice, return,
 * order, receipt voucher and delivery note.
 *
 * Each one reproduces the A4 page the app drew by hand before the designer
 * existed (VoucherA4Document, ReceiptA4Document, DeliveryNoteA4 in FlowVan), so
 * a company that never opens the designer prints exactly what it printed
 * before. Admins edit them like the report copies (van-report-layouts.ts).
 *
 * Tokens the app fills (all pre-formatted strings):
 *   {{doc.*}}       the document: title, number, date, customer, totals, …
 *   {{company.*}}   name, phone1, taxNumber, logo
 *   {{page.*}}      sheet numbering
 * A text line whose tokens all come out empty is dropped, and a key/value row
 * with an empty value is skipped — that is how "Original invoice", "Discount",
 * cheque details and the like appear only when they apply.
 * REPORT_TABLE rows are the document's lines, keyed by the column keys below.
 */

export const VAN_DOCUMENT_TYPES = [
  'VAN_SALE_INVOICE',
  'VAN_RETURN_INVOICE',
  'VAN_ORDER',
  'VAN_RECEIPT',
  'VAN_DELIVERY_NOTE',
] as const;
export type VanDocumentType = (typeof VAN_DOCUMENT_TYPES)[number];

const W = 190;
const MUTED = '#666666';
const FAINT = '#999999';
const ACCENT = '#1565C0';

type El = Record<string, unknown>;

const text = (id: string, zone: string, x: number, y: number, width: number, height: number, content: string, props: El = {}): El => ({
  id, type: 'TEXT', zone, x, y, width, height, props: { content, fontSize: 9, align: 'left', ...props },
});

const kv = (id: string, zone: string, x: number, y: number, width: number, rows: Array<[string, string]>, props: El = {}): El => ({
  id, type: 'TOTALS_BLOCK', zone, x, y, width, height: null,
  props: { style: 'meta', direction: 'ltr', rows: rows.map(([label, value]) => ({ label, labelAr: label, value })), ...props },
});

const page = (header: number, footer: number) => ({
  width: 210, height: 297, unit: 'mm',
  margins: { top: 10, right: 10, bottom: 10, left: 10 },
  zones: { header: { minHeight: header }, body: { flex: true }, footer: { minHeight: footer } },
});

/** Date · number strip, logo, company block — the top of every English document. */
function companyHead(p: string): El[] {
  return [
    text(`${p}_date`, 'header', 0, 0, 95, 4, '{{doc.dateTime}}', { fontSize: 7, color: FAINT }),
    text(`${p}_num`, 'header', 95, 0, 95, 4, '{{doc.number}}', { fontSize: 7, align: 'right', color: ACCENT, fontWeight: 'bold' }),
    { id: `${p}_logo`, type: 'LOGO', zone: 'header', x: 0, y: 6, width: 40, height: 16, props: { fit: 'contain', align: 'left' } },
    text(`${p}_co`, 'header', 0, 23, 110, 7, '{{company.name}}', { fontSize: 14, fontWeight: 'bold' }),
    text(`${p}_co_meta`, 'header', 0, 30, 110, 10, '{{company.phone1}}\nTax No: {{company.taxNumber}}', { fontSize: 8.5, color: MUTED, lineHeight: 1.4 }),
  ];
}

function signatures(p: string, y: number, left: string, right: string): El[] {
  return [
    { id: `${p}_sig_l_rule`, type: 'DIVIDER', zone: 'body', x: 0, y, width: 75, height: 0.5, props: { color: '#111111', style: 'solid' } },
    text(`${p}_sig_l`, 'body', 0, y + 1.5, 75, 5, left, { align: 'center', color: MUTED }),
    { id: `${p}_sig_r_rule`, type: 'DIVIDER', zone: 'body', x: 115, y, width: 75, height: 0.5, props: { color: '#111111', style: 'solid' } },
    text(`${p}_sig_r`, 'body', 115, y + 1.5, 75, 5, right, { align: 'center', color: MUTED }),
  ];
}

function pageFooter(p: string): El[] {
  return [text(`${p}_page`, 'footer', 95, 1, 95, 4, 'Page {{page.number}} / {{page.count}}', { fontSize: 7, align: 'right', color: FAINT })];
}

/** Sale invoice, return and order share one page; the title and settle rows change. */
function voucher(type: VanDocumentType): Record<string, unknown> {
  const p = type.toLowerCase();
  const body: El[] = [
    kv(`${p}_meta`, 'body', 0, 0, 120, [
      ['{{doc.numberLabel}}', '{{doc.number}}'],
      ['Original invoice', '{{doc.reference}}'],
      ['Tax QR', '{{doc.qrPending}}'],
      ['Date', '{{doc.date}}'],
      ['Salesman', '{{doc.salesman}}'],
      ['Payment', '{{doc.payment}}'],
    ]),
    {
      id: `${p}_lines`, type: 'REPORT_TABLE', zone: 'body', x: 0, y: 34, width: W, height: 60,
      props: {
        style: 'grid', direction: 'ltr', fontSize: 8.5, rowLines: 2,
        columns: [
          { key: 'sku', labelEn: 'SKU', labelAr: 'SKU', width: 24, align: 'left' },
          { key: 'name', labelEn: 'Description', labelAr: 'Description', width: 50, align: 'left' },
          { key: 'qty', labelEn: 'Qty', labelAr: 'Qty', width: 15, align: 'right' },
          { key: 'unit', labelEn: 'Unit', labelAr: 'Unit', width: 16, align: 'left' },
          { key: 'price', labelEn: 'Unit Price', labelAr: 'Unit Price', width: 24, align: 'right' },
          { key: 'tax', labelEn: 'Tax', labelAr: 'Tax', width: 14, align: 'right' },
          { key: 'discount', labelEn: 'Discount', labelAr: 'Discount', width: 21, align: 'right' },
          { key: 'total', labelEn: 'Total', labelAr: 'Total', width: 26, align: 'right' },
        ],
      },
    },
    // ── under the table, in this order ──
    {
      id: `${p}_totals`, type: 'TOTALS_BLOCK', zone: 'body', x: 100, y: 100, width: 90, height: null,
      props: {
        direction: 'ltr',
        rows: [
          { label: 'Subtotal', labelAr: 'Subtotal', value: '{{doc.subtotal}}' },
          { label: 'Discount', labelAr: 'Discount', value: '{{doc.discount}}' },
          { label: 'Tax', labelAr: 'Tax', value: '{{doc.tax}}' },
          { label: 'Total', labelAr: 'Total', value: '{{doc.total}}', style: 'bold' },
          { label: '{{doc.settle1Label}}', labelAr: '{{doc.settle1Label}}', value: '{{doc.settle1}}' },
          { label: '{{doc.settle2Label}}', labelAr: '{{doc.settle2Label}}', value: '{{doc.settle2}}', style: 'bold' },
        ],
      },
    },
    text(`${p}_exempt`, 'body', 0, 134, 120, 5, '{{doc.exemptNote}}', { fontSize: 9, fontWeight: 'bold', color: MUTED }),
    text(`${p}_notes_l`, 'body', 0, 140, 120, 4, 'NOTES', { fontSize: 7.5, fontWeight: 'bold', color: FAINT }),
    text(`${p}_notes`, 'body', 0, 144, W, 10, '{{doc.notes}}', { fontSize: 8.5, color: MUTED }),
    ...signatures(p, 168, 'Prepared By', 'Received By'),
  ];
  return {
    version: 1,
    layout: page(62, 6),
    elements: [
      ...companyHead(p),
      text(`${p}_title`, 'header', 95, 6, 60, 10, '{{doc.title}}', { fontSize: 18, fontWeight: 'bold', align: 'right' }),
      // JoFotara's QR, top-right; drawn only once the sale has one.
      { id: `${p}_qr`, type: 'QR_CODE', zone: 'header', x: 160, y: 6, width: 30, height: 30, props: { data: '{{doc.qr}}' } },
      text(`${p}_qr_cap`, 'header', 155, 37, 35, 6, '{{doc.qrCaption}}', { fontSize: 6, align: 'center', color: MUTED }),
      text(`${p}_bill_l`, 'header', 0, 43, 120, 4, '{{doc.partyLabel}}', { fontSize: 7.5, fontWeight: 'bold', color: FAINT }),
      text(`${p}_bill`, 'header', 0, 47, 150, 6, '{{doc.customer}}', { fontSize: 11.5, fontWeight: 'bold', direction: 'rtl' }),
      text(`${p}_bill_meta`, 'header', 0, 53, 150, 9, '{{doc.customerCode}}\nTax No: {{doc.customerTax}}', { fontSize: 8.5, color: MUTED, lineHeight: 1.35 }),
      ...body,
      ...pageFooter(p),
    ],
  };
}

function receipt(): Record<string, unknown> {
  const p = 'van_receipt';
  return {
    version: 1,
    layout: page(62, 6),
    elements: [
      ...companyHead(p),
      text(`${p}_title`, 'header', 110, 6, 80, 10, 'RECEIPT', { fontSize: 18, fontWeight: 'bold', align: 'right' }),
      text(`${p}_title_ar`, 'header', 110, 16, 80, 6, 'سند قبض', { fontSize: 11, align: 'right', direction: 'rtl', color: MUTED }),
      text(`${p}_from_l`, 'header', 0, 43, 120, 4, 'RECEIVED FROM', { fontSize: 7.5, fontWeight: 'bold', color: FAINT }),
      text(`${p}_from`, 'header', 0, 47, 150, 6, '{{doc.customer}}', { fontSize: 11.5, fontWeight: 'bold', direction: 'rtl' }),
      text(`${p}_from_code`, 'header', 0, 53, 150, 5, '{{doc.customerCode}}', { fontSize: 8.5, color: MUTED }),
      kv(`${p}_meta`, 'body', 0, 0, 120, [
        ['Receipt No.', '{{doc.number}}'],
        ['Date', '{{doc.date}}'],
        ['Salesman', '{{doc.salesman}}'],
        ['Method', '{{doc.method}}'],
      ]),
      // The amount, in a box of its own: a receipt is one number.
      text(`${p}_amount_box`, 'body', 0, 27, W, 16, '', { style: 'box' }),
      text(`${p}_amount_l`, 'body', 4, 30, 90, 10, 'AMOUNT RECEIVED\nالمبلغ المستلم', { fontSize: 8, fontWeight: 'bold', color: FAINT, lineHeight: 1.4 }),
      text(`${p}_amount`, 'body', 96, 30, 90, 10, '{{doc.amount}}', { fontSize: 17, fontWeight: 'bold', align: 'right' }),
      text(`${p}_detail_l`, 'body', 0, 49, 120, 4, '{{doc.detailHeading}}', { fontSize: 7.5, fontWeight: 'bold', color: FAINT }),
      kv(`${p}_detail`, 'body', 0, 54, 120, [
        ['Bank', '{{doc.chequeBank}}'],
        ['Cheque No.', '{{doc.chequeNumber}}'],
        ['Due Date', '{{doc.chequeDate}}'],
        ['Reference', '{{doc.transferRef}}'],
      ]),
      text(`${p}_notes_l`, 'body', 0, 76, 120, 4, 'NOTES', { fontSize: 7.5, fontWeight: 'bold', color: FAINT }),
      text(`${p}_notes`, 'body', 0, 80, W, 10, '{{doc.notes}}', { fontSize: 8.5, color: MUTED }),
      ...signatures(p, 104, 'Received By', 'Customer'),
      ...pageFooter(p),
    ],
  };
}

function deliveryNote(): Record<string, unknown> {
  const p = 'van_delivery_note';
  return {
    version: 1,
    layout: page(58, 6),
    elements: [
      text(`${p}_co`, 'header', 120, 2, 70, 8, '{{company.nameAr}}', { fontSize: 14, fontWeight: 'bold', align: 'right', direction: 'rtl' }),
      text(`${p}_tax`, 'header', 120, 10, 70, 5, '{{company.taxNumber}}', { fontSize: 8.5, align: 'right', color: '#444444' }),
      text(`${p}_title`, 'header', 40, 4, 80, 10, 'سند تسليم / Delivery note', { fontSize: 16, fontWeight: 'bold', align: 'center', direction: 'rtl' }),
      { id: `${p}_qr`, type: 'QR_CODE', zone: 'header', x: 0, y: 0, width: 26, height: 26, props: { data: '{{doc.qr}}' } },
      {
        id: `${p}_meta`, type: 'TOTALS_BLOCK', zone: 'header', x: 70, y: 30, width: 120, height: null,
        props: {
          style: 'meta', direction: 'rtl',
          rows: [
            { label: 'رقم الفاتورة', labelAr: 'رقم الفاتورة', value: '{{doc.number}}' },
            { label: 'العميل', labelAr: 'العميل', value: '{{doc.customer}}' },
            { label: 'المندوب', labelAr: 'المندوب', value: '{{doc.salesman}}' },
            { label: 'وقت التسليم', labelAr: 'وقت التسليم', value: '{{doc.deliveredAt}}' },
          ],
        },
      },
      {
        id: `${p}_lines`, type: 'REPORT_TABLE', zone: 'body', x: 0, y: 2, width: W, height: 70,
        props: {
          style: 'grid', direction: 'rtl', fontSize: 8.5, rowLines: 2,
          columns: [
            { key: 'item', labelAr: 'الصنف', labelEn: 'Item', width: 66, align: 'right' },
            { key: 'invoiced', labelAr: 'المفوترة', labelEn: 'Invoiced', width: 28, align: 'center' },
            { key: 'delivered', labelAr: 'الكمية المسلّمة', labelEn: 'Delivered', width: 28, align: 'center' },
            { key: 'difference', labelAr: 'الفرق', labelEn: 'Difference', width: 20, align: 'center' },
            { key: 'reason', labelAr: 'السبب', labelEn: 'Reason', width: 48, align: 'right' },
          ],
        },
      },
      text(`${p}_pending`, 'body', 0, 76, W, 6, '{{doc.pendingNote}}', { fontSize: 9.5, fontWeight: 'bold', align: 'right', direction: 'rtl' }),
      { id: `${p}_sig`, type: 'SIGNATURE', zone: 'body', x: 120, y: 84, width: 70, height: 30, props: { align: 'right' } },
      text(`${p}_signer`, 'body', 90, 116, 100, 5, 'اسم الموقّع: {{doc.signer}}', { fontSize: 9, align: 'right', direction: 'rtl' }),
      ...pageFooter(p),
    ],
  };
}

export const VAN_DOCUMENT_TITLES: Record<VanDocumentType, { ar: string; en: string }> = {
  VAN_SALE_INVOICE: { ar: 'فاتورة البيع', en: 'Sale invoice' },
  VAN_RETURN_INVOICE: { ar: 'فاتورة المرتجع', en: 'Return invoice' },
  VAN_ORDER: { ar: 'الطلبية', en: 'Order' },
  VAN_RECEIPT: { ar: 'سند القبض', en: 'Receipt voucher' },
  VAN_DELIVERY_NOTE: { ar: 'سند تسليم الفاتورة', en: 'Delivery note' },
};

export const VAN_DOCUMENT_LAYOUTS: Record<VanDocumentType, Record<string, unknown>> = {
  VAN_SALE_INVOICE: voucher('VAN_SALE_INVOICE'),
  VAN_RETURN_INVOICE: voucher('VAN_RETURN_INVOICE'),
  VAN_ORDER: voucher('VAN_ORDER'),
  VAN_RECEIPT: receipt(),
  VAN_DELIVERY_NOTE: deliveryNote(),
};


// ── Thermal (80 mm roll) — the slips the app prints on the rep's belt printer ──
// Pure black only (the head prints 1-bit: grey becomes speckle) and nothing
// under ~11 pt (smaller prints unreadable). One continuous strip: no pages.

const TW = 74; // 80 mm roll minus 3 mm each side
const BLACK = '#000000';

const tt = (id: string, zone: string, y: number, height: number, content: string, props: El = {}): El =>
  text(id, zone, 0, y, TW, height, content, { fontSize: 11.5, align: 'center', direction: 'rtl', color: BLACK, fontWeight: 'bold', ...props });
const rule = (id: string, zone: string, y: number, style: 'solid' | 'dashed' = 'solid'): El => ({
  id, type: 'DIVIDER', zone, x: 0, y, width: TW, height: 0.5, props: { color: BLACK, style },
});
const tkv = (id: string, zone: string, y: number, rows: Array<[string, string]>, props: El = {}): El => ({
  id, type: 'TOTALS_BLOCK', zone, x: 0, y, width: TW, height: null,
  props: { style: 'meta', direction: 'rtl', thermal: true, rows: rows.map(([label, value]) => ({ label, labelAr: label, value })), ...props },
});
const thermalPage = (header: number) => ({
  width: 80, height: null, unit: 'mm',
  margins: { top: 3, right: 3, bottom: 4, left: 3 },
  zones: { header: { minHeight: header }, body: { flex: true }, footer: { minHeight: 0 } },
});

function thermalHead(p: string): El[] {
  return [
    { id: `${p}_logo`, type: 'LOGO', zone: 'header', x: 0, y: 0, width: TW, height: 14, props: { fit: 'contain', align: 'center' } },
    tt(`${p}_co`, 'header', 15, 7, '{{company.name}}', { fontSize: 15 }),
    tt(`${p}_co_sub`, 'header', 22, 10, '{{doc.companySub}}\n{{doc.companyPhone}}', { fontSize: 10.5, lineHeight: 1.45 }),
  ];
}

function thermalVoucher(type: VanDocumentType): Record<string, unknown> {
  const p = `${type.toLowerCase()}_t`;
  return {
    version: 1,
    layout: thermalPage(106),
    elements: [
      ...thermalHead(p),
      rule(`${p}_r1`, 'header', 33),
      text(`${p}_title`, 'header', 22, 35, 30, 8, '{{doc.typeTag}}', { fontSize: 13, fontWeight: 'bold', align: 'center', direction: 'rtl', color: BLACK, style: 'box' }),
      rule(`${p}_r2`, 'header', 45, 'dashed'),
      tkv(`${p}_meta`, 'header', 46, [
        ['{{doc.numberLabel}}', '{{doc.numberHash}}'],
        ['الفاتورة الأصلية', '{{doc.referenceHash}}'],
        ['التاريخ', '{{doc.dateTime}}'],
        ['المندوب', '{{doc.salesman}}'],
        ['هاتف المندوب', '{{doc.salesmanPhone}}'],
      ]),
      rule(`${p}_r3`, 'header', 73, 'dashed'),
      tkv(`${p}_cust`, 'header', 74, [
        ['العميل', '{{doc.customer}}'],
        ['رمز العميل', '{{doc.customerCode}}'],
        ['الرقم الضريبي', '{{doc.customerTax}}'],
      ]),
      rule(`${p}_r4`, 'header', 91, 'dashed'),
      tkv(`${p}_pay`, 'header', 92, [['طريقة الدفع', '{{doc.payment}}']]),
      rule(`${p}_r5`, 'header', 99),
      {
        id: `${p}_lines`, type: 'REPORT_TABLE', zone: 'body', x: 0, y: 0, width: TW, height: 40,
        props: {
          direction: 'rtl', fontSize: 11, rowLines: 2, thermal: true,
          columns: [
            { key: 'name', labelAr: 'الصنف', labelEn: 'Item', width: 24, align: 'right' },
            { key: 'qty', labelAr: 'الكمية', labelEn: 'Qty', width: 9, align: 'center' },
            { key: 'price', labelAr: 'السعر', labelEn: 'Price', width: 11, align: 'center' },
            { key: 'tax', labelAr: 'الضريبة', labelEn: 'Tax', width: 9, align: 'center' },
            { key: 'discount', labelAr: 'الخصم', labelEn: 'Disc.', width: 9, align: 'center' },
            { key: 'total', labelAr: 'الإجمالي', labelEn: 'Total', width: 12, align: 'left' },
          ],
        },
      },
      rule(`${p}_r6`, 'body', 44, 'dashed'),
      tkv(`${p}_totals`, 'body', 46, [
        ['المجموع الفرعي', '{{doc.subtotalGross}}'],
        ['إجمالي خصم العروض', '{{doc.offers}}'],
        ['خصم الأصناف', '{{doc.lineDiscount}}'],
        ['إجمالي الخصم', '{{doc.discountSigned}}'],
        ['{{doc.taxLabel}}', '{{doc.taxSigned}}'],
        ['عدد الأصناف', '{{doc.itemCount}}'],
        ['طريقة الدفع', '{{doc.payment}}'],
      ]),
      text(`${p}_total_box`, 'body', 0, 84, TW, 10, '', { style: 'box' }),
      text(`${p}_total_l`, 'body', 40, 86, 32, 6, 'الإجمالي', { fontSize: 13, fontWeight: 'bold', align: 'right', direction: 'rtl', color: BLACK }),
      text(`${p}_total`, 'body', 2, 85.5, 38, 7, '{{doc.total}}', { fontSize: 16, fontWeight: 'bold', align: 'left', color: BLACK }),
      tt(`${p}_notes`, 'body', 96, 8, 'ملاحظات: {{doc.notes}}', { fontSize: 10.5, align: 'right' }),
      rule(`${p}_sig_rule`, 'body', 114),
      tt(`${p}_sig`, 'body', 115, 6, 'توقيع المستلم', { fontSize: 10.5 }),
      { id: `${p}_qr`, type: 'QR_CODE', zone: 'body', x: 20, y: 123, width: 34, height: 34, props: { data: '{{doc.qr}}' } },
      tt(`${p}_qr_cap`, 'body', 158, 6, '{{doc.qrCaption}}', { fontSize: 10.5 }),
      tt(`${p}_qr_pending`, 'body', 164, 6, '{{doc.qrPending}}', { fontSize: 10.5 }),
      tt(`${p}_stars`, 'body', 171, 6, '* * * * * * * *', { fontSize: 12 }),
      tt(`${p}_thanks`, 'body', 177, 6, 'شكراً لتعاملكم معنا', { fontSize: 12 }),
      tt(`${p}_powered`, 'body', 183, 5, 'Powered by 7Software', { fontSize: 10.5, direction: 'ltr' }),
    ],
  };
}

function thermalReceipt(): Record<string, unknown> {
  const p = 'van_receipt_t';
  return {
    version: 1,
    layout: thermalPage(42),
    elements: [
      ...thermalHead(p),
      tt(`${p}_title`, 'header', 33, 8, 'سند قبض', { fontSize: 15 }),
      rule(`${p}_r1`, 'header', 41),
      tkv(`${p}_meta`, 'body', 1, [
        ['رقم السند', '{{doc.number}}'],
        ['التاريخ', '{{doc.dateTime}}'],
        ['العميل', '{{doc.customer}}'],
        ['المندوب', '{{doc.salesman}}'],
        ['طريقة الدفع', '{{doc.methodAr}}'],
      ]),
      rule(`${p}_r2`, 'body', 28, 'dashed'),
      tt(`${p}_amount_l`, 'body', 30, 6, 'المبلغ', { fontSize: 12 }),
      tt(`${p}_amount`, 'body', 36, 9, '{{doc.amount}}', { fontSize: 18, direction: 'ltr' }),
      tt(`${p}_detail_l`, 'body', 47, 6, '{{doc.detailHeadingAr}}', { fontSize: 12 }),
      tkv(`${p}_detail`, 'body', 53, [
        ['البنك', '{{doc.chequeBank}}'],
        ['رقم الشيك', '{{doc.chequeNumber}}'],
        ['تاريخ الاستحقاق', '{{doc.chequeDate}}'],
        ['رقم المرجع', '{{doc.transferRef}}'],
        ['ملاحظة', '{{doc.notes}}'],
      ]),
      rule(`${p}_r3`, 'body', 80),
      tt(`${p}_thanks`, 'body', 82, 6, 'شكراً لتعاملكم معنا', { fontSize: 12 }),
    ],
  };
}

function thermalDeliveryNote(): Record<string, unknown> {
  const p = 'van_delivery_note_t';
  return {
    version: 1,
    layout: thermalPage(76),
    elements: [
      ...thermalHead(p),
      text(`${p}_title`, 'header', 0, 33, TW, 8, 'سند تسليم / Delivery note', { fontSize: 13, fontWeight: 'bold', align: 'center', direction: 'rtl', color: BLACK, style: 'box' }),
      tkv(`${p}_meta`, 'header', 43, [
        ['رقم الفاتورة', '{{doc.numberHash}}'],
        ['التاريخ', '{{doc.date}}'],
        ['العميل', '{{doc.customer}}'],
        ['رمز العميل', '{{doc.customerCode}}'],
        ['المندوب', '{{doc.salesman}}'],
      ]),
      rule(`${p}_r1`, 'header', 70),
      {
        id: `${p}_lines`, type: 'REPORT_TABLE', zone: 'body', x: 0, y: 0, width: TW, height: 40,
        props: {
          direction: 'rtl', fontSize: 11, rowLines: 2, thermal: true,
          columns: [
            { key: 'item', labelAr: 'الصنف', labelEn: 'Item', width: 29, align: 'right' },
            { key: 'invoiced', labelAr: 'المفوترة', labelEn: 'Invoiced', width: 15, align: 'center' },
            { key: 'delivered', labelAr: 'المسلّمة', labelEn: 'Delivered', width: 15, align: 'center' },
            { key: 'difference', labelAr: 'الفرق', labelEn: 'Diff.', width: 15, align: 'center' },
          ],
        },
      },
      tt(`${p}_pending`, 'body', 44, 12, '{{doc.pendingNote}}', { fontSize: 10.5 }),
      { id: `${p}_sig`, type: 'SIGNATURE', zone: 'body', x: 7, y: 58, width: 60, height: 24, props: { align: 'center' } },
      tt(`${p}_signer`, 'body', 83, 6, 'اسم الموقّع: {{doc.signer}}', { fontSize: 11 }),
      { id: `${p}_qr`, type: 'QR_CODE', zone: 'body', x: 20, y: 90, width: 34, height: 34, props: { data: '{{doc.qr}}' } },
      tt(`${p}_qr_pending`, 'body', 125, 6, '{{doc.qrPending}}', { fontSize: 10.5 }),
      tt(`${p}_thanks`, 'body', 131, 6, 'شكراً لتعاملكم معنا', { fontSize: 11 }),
    ],
  };
}

/** The roll copies, by document. */
export const VAN_DOCUMENT_THERMAL_LAYOUTS: Record<VanDocumentType, Record<string, unknown>> = {
  VAN_SALE_INVOICE: thermalVoucher('VAN_SALE_INVOICE'),
  VAN_RETURN_INVOICE: thermalVoucher('VAN_RETURN_INVOICE'),
  VAN_ORDER: thermalVoucher('VAN_ORDER'),
  VAN_RECEIPT: thermalReceipt(),
  VAN_DELIVERY_NOTE: thermalDeliveryNote(),
};

export function isVanDocument(t: string): t is VanDocumentType {
  return (VAN_DOCUMENT_TYPES as readonly string[]).includes(t);
}
