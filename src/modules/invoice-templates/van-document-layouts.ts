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
  props: { style: 'meta', direction: 'rtl', rows: rows.map(([label, value]) => ({ label, labelAr: label, value })), ...props },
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

// The roll's type scale, in pt — the slip's own sizes (sp on its 320 dp paper, 4 dp per mm).
const PT = { company: 21.26, title: 15.59, total: 15.59, totalValue: 17.01, row: 12.76, sub: 12.76, head: 12.05, min: 11.34 };
const RW = 73; // 80 mm less 3.5 mm each side (the slip's 14 dp padding)

/**
 * Lays blocks top to bottom. On the roll the app stacks them in this order at
 * their natural height; y and height here only give the designer's canvas a
 * faithful picture. Spacing is SPACER blocks and divider heights, as on the slip.
 */
function stack() {
  let y = 0;
  const els: El[] = [];
  const add = (zone: string, el: El, height: number): El => {
    const out = { ...el, zone, y, height: el.height === null ? null : height };
    els.push(out);
    y += height;
    return out;
  };
  return { els, add, reset: () => { y = 0; } };
}

const rText = (id: string, content: string, fontSize: number, props: El = {}): El => ({
  id, type: 'TEXT', x: 0, width: RW,
  props: { content, fontSize, fontWeight: 'bold', align: 'center', direction: 'rtl', color: BLACK, ...props },
});
const rRule = (id: string, style: 'solid' | 'dashed', props: El = {}): El => ({
  id, type: 'DIVIDER', x: 0, width: RW, props: { color: BLACK, style, thickness: 0.5, ...props },
});
const rSpace = (id: string): El => ({ id, type: 'SPACER', x: 0, width: RW, props: {} });
const rKv = (id: string, rows: Array<[string, string, string?]>, props: El = {}): El => ({
  id, type: 'TOTALS_BLOCK', x: 0, width: RW,
  props: {
    style: 'meta', direction: 'rtl', fontSize: PT.row, rowPadding: 0.5,
    rows: rows.map(([label, value, style]) => ({ label, labelAr: label, value, ...(style ? { style } : {}) })),
    ...props,
  },
});

/** The slip the app printed before the designer: reproduced block for block. */
function thermalVoucher(type: VanDocumentType): Record<string, unknown> {
  const p = `${type.toLowerCase()}_t`;
  const { els, add, reset } = stack();
  // ── header: logo, company, branch | tax, phone ──
  add('header', { id: `${p}_logo`, type: 'LOGO', x: 0, width: RW, props: { fit: 'contain', align: 'center' } }, 37.5);
  add('header', rSpace(`${p}_s0`), 2);
  add('header', rText(`${p}_co`, '{{company.name}}', PT.company, { fontWeight: 'extrabold', letterSpacing: 0.35 }), 10);
  add('header', rText(`${p}_co_sub`, '{{doc.companySub}}', PT.sub, { lineHeight: 1.22 }), 6);
  add('header', rText(`${p}_co_phone`, '{{doc.companyPhone}}', PT.sub, { lineHeight: 1.22 }), 6);
  reset();
  // ── body ──
  add('body', rRule(`${p}_r1`, 'solid'), 4.5);
  add('body', rText(`${p}_tag`, '{{doc.typeTag}}', PT.title, { fontWeight: 'extrabold', style: 'tag' }), 9);
  add('body', rRule(`${p}_r2`, 'dashed'), 4);
  add('body', rKv(`${p}_meta`, [
    ['{{doc.numberLabel}}', '{{doc.numberHash}}'],
    ['الفاتورة الأصلية', '{{doc.referenceHash}}'],
    ['التاريخ', '{{doc.dateTime}}'],
    ['المندوب', '{{doc.salesman}}'],
    ['هاتف المندوب', '{{doc.salesmanPhone}}'],
  ]), 27);
  add('body', rRule(`${p}_r3`, 'dashed'), 4);
  add('body', rKv(`${p}_cust`, [
    ['العميل', '{{doc.customer}}'],
    ['رمز العميل', '{{doc.customerCode}}'],
    ['الرقم الضريبي', '{{doc.customerTax}}'],
  ]), 16);
  add('body', rRule(`${p}_r4`, 'dashed', { showIf: '{{doc.paymentHeader}}' }), 4);
  add('body', rKv(`${p}_pay`, [['طريقة الدفع', '{{doc.paymentHeader}}', 'boxed']]), 7);
  add('body', rRule(`${p}_r5`, 'solid'), 4.5);
  add('body', {
    id: `${p}_lines`, type: 'REPORT_TABLE', x: 0, width: RW,
    props: {
      // The item's name on its own line, the figures in a row under it, then its
      // code and barcode — the only way six columns fit 80 mm at a readable size.
      style: 'stacked', direction: 'rtl', fontSize: PT.min, headerFontSize: PT.head, titleFontSize: PT.row,
      subLines: ['sku', 'barcode'], boldKeys: ['unit', 'total'],
      columns: [
        { key: 'name', labelAr: 'الصنف', labelEn: 'Item', width: RW, align: 'right' },
        { key: 'qty', labelAr: 'الكمية', labelEn: 'Qty', width: 9.5, align: 'center' },
        { key: 'unit', labelAr: 'الوحدة', labelEn: 'Unit', width: 9.5, align: 'center' },
        { key: 'tax', labelAr: 'الضريبة', labelEn: 'Tax', width: 10, align: 'center' },
        { key: 'price', labelAr: 'السعر', labelEn: 'Price', width: 11, align: 'center' },
        { key: 'discount', labelAr: 'خصم', labelEn: 'Disc.', width: 10, align: 'center' },
        { key: 'total', labelAr: 'الإجمالي', labelEn: 'Total', width: 12.5, align: 'center' },
      ],
    },
  }, 40);
  add('body', rRule(`${p}_r6`, 'dashed'), 4);
  add('body', rKv(`${p}_totals`, [
    ['المجموع الفرعي', '{{doc.subtotalGross}}'],
    ['{{doc.offer1Label}}', '{{doc.offer1}}'],
    ['{{doc.offer2Label}}', '{{doc.offer2}}'],
    ['{{doc.offer3Label}}', '{{doc.offer3}}'],
    ['{{doc.offer4Label}}', '{{doc.offer4}}'],
    ['{{doc.offer5Label}}', '{{doc.offer5}}'],
    ['إجمالي خصم العروض', '{{doc.offersTotal}}'],
    ['خصم الأصناف', '{{doc.lineDiscount}}'],
    ['إجمالي الخصم', '{{doc.discountSigned}}'],
    ['{{doc.taxLabel}}', '{{doc.taxSigned}}'],
    ['عدد الأصناف', '{{doc.itemCount}}'],
    ['طريقة الدفع', '{{doc.paymentFooter}}'],
  ], { rowPadding: 0.75 }), 30);
  add('body', rSpace(`${p}_s1`), 1);
  add('body', rKv(`${p}_grand`, [['الإجمالي', '{{doc.total}}', 'grand']]), 12);
  add('body', rSpace(`${p}_s2`), 1.5);
  add('body', rText(`${p}_notes`, 'ملاحظات: {{doc.notes}}', PT.min, { align: 'right', lineHeight: 1.25 }), 6);
  add('body', rSpace(`${p}_s3`), 3);
  add('body', { ...rText(`${p}_sig`, 'توقيع المستلم', PT.row), x: 8, width: RW - 16 }, 6);
  add('body', rSpace(`${p}_s4`), 4);
  add('body', { ...rRule(`${p}_sig_rule`, 'solid'), x: 8, width: RW - 16 }, 0.5);
  add('body', rSpace(`${p}_s5`), 2.5);
  add('body', { id: `${p}_qr`, type: 'QR_CODE', x: 18.5, width: 36, props: { data: '{{doc.qr}}' } }, 36);
  add('body', rSpace(`${p}_s6`), 1);
  add('body', rText(`${p}_qr_cap`, '{{doc.qrCaption}}', PT.min, { lineHeight: 1.25 }), 6);
  add('body', rText(`${p}_qr_pending`, '{{doc.qrPending}}', PT.min, { lineHeight: 1.25 }), 6);
  add('body', rSpace(`${p}_s7`), 2);
  add('body', rText(`${p}_stars`, '* * * * * * * *', PT.row, { fontWeight: 'extrabold', letterSpacing: 2.13, direction: 'ltr' }), 6);
  add('body', rSpace(`${p}_s8`), 1);
  add('body', rText(`${p}_thanks`, 'شكراً لتعاملكم معنا', PT.row, { fontWeight: 'extrabold' }), 6);
  add('body', rSpace(`${p}_s9`), 0.5);
  add('body', rText(`${p}_powered`, 'Powered by 7Software', PT.min, { direction: 'ltr', lineHeight: 1.25 }), 5);
  return {
    version: 1,
    layout: { ...thermalPage(68), margins: { top: 3.5, right: 3.5, bottom: 4.5, left: 3.5 } },
    elements: els,
  };
}

/**
 * The receipt voucher slip the app printed before the designer, block for block.
 * It is laid out on 340 dp of paper (4.25 dp per mm), so its sizes are its own:
 * 30 sp → 20 pt, 22 sp → 14.67 pt, 20 sp → 13.34 pt, 18 sp → 12 pt, 16 sp → 10.67 pt.
 */
function thermalReceipt(): Record<string, unknown> {
  const p = 'van_receipt_t';
  const W = 80 - 6.6; // 14 dp each side
  const R = { company: 20, title: 14.67, total: 14.67, section: 13.34, row: 12, min: 10.67 };
  const { els, add, reset } = stack();
  const row = (id: string, rows: Array<[string, string]>, fontSize = R.row, props: El = {}): El => ({
    ...rKv(id, rows, { fontSize, rowPadding: 0.94, ...props }), width: W,
  });
  const text = (id: string, content: string, fontSize: number, props: El = {}): El => ({ ...rText(id, content, fontSize, props), width: W });
  const rule = (id: string, thickness: number, props: El = {}): El => ({ ...rRule(id, 'solid', { thickness, ...props }), width: W });
  const space = (id: string, props: El = {}): El => ({ ...rSpace(id), width: W, props });
  add('header', { id: `${p}_logo`, type: 'LOGO', x: 0, width: W, props: { fit: 'contain', align: 'center' } }, 35.3);
  add('header', space(`${p}_s0`), 1.88);
  add('header', text(`${p}_co`, '{{company.name}}', R.company, { fontWeight: 'extrabold' }), 9);
  add('header', space(`${p}_s1`), 1.88);
  add('header', text(`${p}_title`, 'سند قبض', R.title, { fontWeight: 'extrabold', style: 'inverse', padding: 1.18 }), 8);
  add('header', space(`${p}_s2`), 2.35);
  add('header', rule(`${p}_heavy`, 0.71), 0.71);
  reset();
  add('body', space(`${p}_s3`), 2.35);
  add('body', row(`${p}_meta`, [
    ['رقم السند', '{{doc.number}}'],
    ['التاريخ', '{{doc.dateTime}}'],
    ['العميل', '{{doc.customer}}'],
    ['المندوب', '{{doc.salesman}}'],
    ['طريقة الدفع', '{{doc.methodAr}}'],
  ]), 32);
  add('body', space(`${p}_s4`), 2.35);
  add('body', rule(`${p}_r1`, 0.47), 0.47);
  add('body', space(`${p}_s5`), 2.35);
  add('body', row(`${p}_amount`, [['المبلغ', '{{doc.amountAr}}']], R.total, { rowPadding: 0 }), 7);
  // Cheque particulars — only on a cheque.
  add('body', space(`${p}_s6`, { showIf: '{{doc.isCheque}}' }), 2.35);
  add('body', rule(`${p}_heavy2`, 0.71, { showIf: '{{doc.isCheque}}' }), 0.71);
  add('body', space(`${p}_s7`, { showIf: '{{doc.isCheque}}' }), 1.88);
  add('body', text(`${p}_cheque_h`, 'بيانات الشيك', R.section, { fontWeight: 'extrabold', align: 'right', showIf: '{{doc.isCheque}}' }), 6);
  add('body', space(`${p}_s8`, { showIf: '{{doc.isCheque}}' }), 0.94);
  add('body', row(`${p}_cheque`, [
    ['البنك', '{{doc.chequeBank}}'],
    ['رقم الشيك', '{{doc.chequeNumber}}'],
    ['تاريخ الاستحقاق', '{{doc.chequeDate}}'],
  ]), 19);
  add('body', space(`${p}_s9`, { showIf: '{{doc.transferRef}}' }), 1.88);
  add('body', row(`${p}_transfer`, [['رقم المرجع', '{{doc.transferRef}}']]), 6.5);
  add('body', space(`${p}_s10`, { showIf: '{{doc.notes}}' }), 1.88);
  add('body', row(`${p}_notes`, [['ملاحظة', '{{doc.notes}}']]), 6.5);
  add('body', space(`${p}_s11`), 3.3);
  add('body', rule(`${p}_r2`, 0.47), 0.47);
  add('body', space(`${p}_s12`), 2.35);
  add('body', text(`${p}_thanks`, 'شكراً لتعاملكم معنا', R.min), 5);
  return {
    version: 1,
    layout: { ...thermalPage(60), margins: { top: 4.7, right: 3.3, bottom: 4.7, left: 3.3 } },
    elements: els,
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
          style: 'stacked', direction: 'rtl', fontSize: 11, rowLines: 2,
          columns: [
            { key: 'item', labelAr: 'الصنف', labelEn: 'Item', width: TW, align: 'right' },
            { key: 'invoiced', labelAr: 'المفوترة', labelEn: 'Invoiced', width: 25, align: 'center' },
            { key: 'delivered', labelAr: 'المسلّمة', labelEn: 'Delivered', width: 25, align: 'center' },
            { key: 'difference', labelAr: 'الفرق', labelEn: 'Diff.', width: 24, align: 'center' },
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
