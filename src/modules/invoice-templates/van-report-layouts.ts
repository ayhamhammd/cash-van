/**
 * The fixed A4 copies of the salesman app's reports.
 *
 * Each report the app prints has one of these: what it prints with until an
 * admin saves their own layout in the Template Designer, and what "restore the
 * fixed copy" goes back to. They are ordinary designer layouts (zones +
 * elements in mm), so the designer opens them like any saved template.
 *
 * The app fills them with pre-formatted strings:
 *   {{report.*}}         one value for the whole report (period, totals, salesman)
 *   REPORT_TABLE rows    one object per line, keyed by the column keys below
 *   {{page.number}} / {{page.count}}  stamped per sheet
 * Column keys and report.* names are the contract with the app — FlowVan's
 * ReportPrintData builders use exactly these names.
 */

export const VAN_REPORT_TYPES = [
  'VAN_SALES_REPORT',
  'VAN_TXN_REPORT',
  'VAN_CASH_FLOW',
  'VAN_STOCK',
  'VAN_VOUCHER_SUMMARY',
  'VAN_ITEMS_SALES',
  'VAN_PAYMENTS',
  'VAN_RECEIVABLES',
  'VAN_VISITS',
] as const;
export type VanReportType = (typeof VAN_REPORT_TYPES)[number];

type Align = 'left' | 'center' | 'right';
interface Col { key: string; labelAr: string; labelEn: string; width: number; align: Align }
interface Kpi { labelAr: string; value: string }
interface Total { labelAr: string; label: string; value: string; bold?: boolean }

interface Spec {
  titleAr: string;
  titleEn: string;
  /** Lines under the title, Arabic, may use placeholders. */
  info: string[];
  kpis: Kpi[];
  columns: Col[];
  totals: Total[];
}

const W = 190; // A4 210 mm minus 10 mm margins each side

const c = (key: string, labelAr: string, labelEn: string, width: number, align: Align = 'right'): Col => ({
  key, labelAr, labelEn, width, align,
});

function build(type: VanReportType, s: Spec): Record<string, unknown> {
  const p = type.toLowerCase();
  const kpiW = s.kpis.length ? W / s.kpis.length : W;
  const tableY = s.kpis.length ? 20 : 2;
  const elements: Record<string, unknown>[] = [
    // ── header: company on the right (Arabic reads from there), title on the left
    { id: `${p}_logo`, type: 'LOGO', zone: 'header', x: 165, y: 0, width: 25, height: 18,
      props: { fit: 'contain', align: 'right' } },
    { id: `${p}_co_ar`, type: 'TEXT', zone: 'header', x: 75, y: 0, width: 88, height: 8,
      props: { content: '{{company.nameAr}}', fontSize: 14, fontWeight: 'bold', align: 'right', direction: 'rtl', fontFamily: 'arabic' } },
    { id: `${p}_co_en`, type: 'TEXT', zone: 'header', x: 75, y: 8, width: 88, height: 5,
      props: { content: '{{company.nameEn}}', fontSize: 9, align: 'right', color: '#555555' } },
    { id: `${p}_co_tax`, type: 'TEXT', zone: 'header', x: 75, y: 13, width: 88, height: 5,
      props: { content: 'الرقم الضريبي: {{company.taxNumber}}', fontSize: 8, align: 'right', direction: 'rtl', color: '#555555' } },
    { id: `${p}_title`, type: 'TEXT', zone: 'header', x: 0, y: 0, width: 72, height: 9,
      props: { content: s.titleAr, fontSize: 16, fontWeight: 'bold', align: 'left', direction: 'rtl', fontFamily: 'arabic' } },
    { id: `${p}_info`, type: 'TEXT', zone: 'header', x: 0, y: 10, width: 72, height: 5 * s.info.length + 1,
      props: { content: s.info.join('\n'), fontSize: 9, align: 'left', direction: 'rtl', lineHeight: 1.5, color: '#333333' } },
    { id: `${p}_rule`, type: 'DIVIDER', zone: 'header', x: 0, y: 30, width: W, height: 0.5,
      props: { color: '#222222', style: 'solid' } },
  ];

  // ── KPI strip: label over figure, equal boxes across the page
  s.kpis.forEach((k, i) => {
    const x = W - kpiW * (i + 1); // first KPI on the right
    elements.push(
      { id: `${p}_kpi${i}_l`, type: 'TEXT', zone: 'body', x, y: 1, width: kpiW, height: 5,
        props: { content: k.labelAr, fontSize: 8, align: 'center', direction: 'rtl', color: '#666666' } },
      { id: `${p}_kpi${i}_v`, type: 'TEXT', zone: 'body', x, y: 6, width: kpiW, height: 8,
        props: { content: k.value, fontSize: 13, fontWeight: 'bold', align: 'center' } },
    );
  });

  elements.push({
    id: `${p}_table`, type: 'REPORT_TABLE', zone: 'body', x: 0, y: tableY, width: W, height: 90,
    props: { fontSize: 8.5, columns: s.columns },
  });

  if (s.totals.length) {
    // Below the table: the app stacks everything under the table after its last row.
    elements.push({
      id: `${p}_totals`, type: 'TOTALS_BLOCK', zone: 'body', x: 0, y: tableY + 94, width: 80, height: null,
      props: {
        rows: s.totals.map((t) => ({ label: t.label, labelAr: t.labelAr, value: t.value, style: t.bold ? 'bold' : 'normal' })),
      },
    });
  }

  elements.push(
    { id: `${p}_f_rule`, type: 'DIVIDER', zone: 'footer', x: 0, y: 0, width: W, height: 0.5,
      props: { color: '#cccccc', style: 'solid' } },
    { id: `${p}_f_printed`, type: 'TEXT', zone: 'footer', x: 60, y: 2, width: 130, height: 5,
      props: { content: 'طُبع في {{report.printedAt}} · {{report.salesman}}', fontSize: 8, align: 'right', direction: 'rtl', color: '#666666' } },
    { id: `${p}_f_page`, type: 'TEXT', zone: 'footer', x: 0, y: 2, width: 55, height: 5,
      props: { content: 'صفحة {{page.number}} من {{page.count}}', fontSize: 8, align: 'left', direction: 'rtl', color: '#666666' } },
    { id: `${p}_f_note`, type: 'TEXT', zone: 'footer', x: 0, y: 7, width: W, height: 5,
      props: { content: '{{company.footerNoteAr}}', fontSize: 8, align: 'center', direction: 'rtl', color: '#777777' } },
  );

  return {
    version: 1,
    layout: {
      width: 210,
      height: 297,
      unit: 'mm',
      margins: { top: 10, right: 10, bottom: 10, left: 10 },
      zones: { header: { minHeight: 32 }, body: { flex: true }, footer: { minHeight: 13 } },
    },
    elements,
  };
}

const PERIOD = 'الفترة: {{report.dateFrom}} – {{report.dateTo}}';
const SALESMAN = 'المندوب: {{report.salesman}}';

const SPECS: Record<VanReportType, Spec> = {
  VAN_SALES_REPORT: {
    titleAr: 'تقرير المبيعات', titleEn: 'Sales report',
    info: [PERIOD, SALESMAN, 'عدد المستندات: {{report.count}}'],
    kpis: [
      { labelAr: 'المبيعات', value: '{{report.salesTotal}}' },
      { labelAr: 'المرتجعات', value: '{{report.returnsTotal}}' },
      { labelAr: 'نقداً', value: '{{report.cashTotal}}' },
      { labelAr: 'ذمم', value: '{{report.creditTotal}}' },
    ],
    columns: [
      c('number', 'رقم المستند', 'Document', 30),
      c('date', 'التاريخ', 'Date', 30, 'center'),
      c('customer', 'العميل', 'Customer', 62),
      c('type', 'النوع', 'Type', 20, 'center'),
      c('payment', 'الدفع', 'Payment', 20, 'center'),
      c('total', 'المبلغ', 'Amount', 28, 'left'),
    ],
    totals: [
      { labelAr: 'المبيعات', label: 'Sales', value: '{{report.salesTotal}}' },
      { labelAr: 'المرتجعات', label: 'Returns', value: '{{report.returnsTotal}}' },
      { labelAr: 'الطلبات', label: 'Requests', value: '{{report.requestsTotal}}' },
      { labelAr: 'الصافي', label: 'Net', value: '{{report.netTotal}}', bold: true },
    ],
  },
  VAN_TXN_REPORT: {
    titleAr: 'تقرير الحركات', titleEn: 'Transactions report',
    info: ['العميل: {{report.customer}} ({{report.customerCode}})', PERIOD, SALESMAN],
    kpis: [
      { labelAr: 'المبيعات', value: '{{report.salesTotal}}' },
      { labelAr: 'المرتجعات', value: '{{report.returnsTotal}}' },
      { labelAr: 'التحصيلات', value: '{{report.collectionsTotal}}' },
      { labelAr: 'على الحساب', value: '{{report.creditTotal}}' },
    ],
    columns: [
      c('date', 'التاريخ', 'Date', 32, 'center'),
      c('number', 'رقم المستند', 'Document', 36),
      c('kind', 'الحركة', 'Movement', 32, 'center'),
      c('method', 'طريقة الدفع', 'Method', 30, 'center'),
      c('credit', 'على الحساب', 'On account', 30, 'left'),
      c('total', 'المبلغ', 'Amount', 30, 'left'),
    ],
    totals: [
      { labelAr: 'صافي المبيعات', label: 'Net sales', value: '{{report.netTotal}}' },
      { labelAr: 'نقداً', label: 'Cash', value: '{{report.cashTotal}}' },
      { labelAr: 'على الحساب', label: 'On account', value: '{{report.creditTotal}}', bold: true },
    ],
  },
  VAN_CASH_FLOW: {
    titleAr: 'الكشف اليومي', titleEn: 'Daily cash statement',
    info: [PERIOD, SALESMAN],
    kpis: [
      { labelAr: 'المبيعات', value: '{{report.salesTotal}}' },
      { labelAr: 'المرتجعات', value: '{{report.returnsTotal}}' },
      { labelAr: 'التحصيلات', value: '{{report.collectionsTotal}}' },
      { labelAr: 'النقد في الصندوق', value: '{{report.totalCash}}' },
    ],
    columns: [
      c('section', 'البند', 'Line', 60),
      c('count', 'العدد', 'Count', 22, 'center'),
      c('cash', 'نقداً', 'Cash', 36, 'left'),
      c('other', 'ذمم / شيكات', 'Credit / cheques', 36, 'left'),
      c('total', 'الإجمالي', 'Total', 36, 'left'),
    ],
    totals: [
      { labelAr: 'نقد المبيعات', label: 'Sales cash', value: '{{report.salesCash}}' },
      { labelAr: 'نقد التحصيلات', label: 'Collections cash', value: '{{report.collectionsCash}}' },
      { labelAr: 'نقد المرتجعات', label: 'Returns cash', value: '{{report.returnsCash}}' },
      { labelAr: 'النقد المطلوب تسليمه', label: 'Cash to hand over', value: '{{report.totalCash}}', bold: true },
    ],
  },
  VAN_STOCK: {
    titleAr: 'جرد السيارة', titleEn: 'Van stock',
    info: [SALESMAN, 'التاريخ: {{report.printedAt}}'],
    kpis: [
      { labelAr: 'عدد الأصناف', value: '{{report.itemCount}}' },
      { labelAr: 'مجموع القطع', value: '{{report.totalQty}}' },
      { labelAr: 'القيمة', value: '{{report.totalValue}}' },
    ],
    columns: [
      c('itemNumber', 'رقم الصنف', 'Item no.', 26),
      c('name', 'الصنف', 'Item', 70),
      c('barcode', 'الباركود', 'Barcode', 34, 'center'),
      c('qty', 'الكمية', 'Qty', 20, 'center'),
      c('unit', 'الوحدة', 'Unit', 16, 'center'),
      c('value', 'القيمة', 'Value', 24, 'left'),
    ],
    totals: [
      { labelAr: 'مجموع القطع', label: 'Pieces', value: '{{report.totalQty}}' },
      { labelAr: 'القيمة الإجمالية', label: 'Total value', value: '{{report.totalValue}}', bold: true },
    ],
  },
  VAN_VOUCHER_SUMMARY: {
    titleAr: 'ملخص الفواتير', titleEn: 'Voucher summary',
    info: [PERIOD, SALESMAN, 'الفرع: {{report.branch}}'],
    kpis: [
      { labelAr: 'المبيعات', value: '{{report.totalSales}}' },
      { labelAr: 'المرتجعات', value: '{{report.totalReturns}}' },
      { labelAr: 'الصافي', value: '{{report.net}}' },
    ],
    columns: [
      c('number', 'رقم الفاتورة', 'Invoice', 32),
      c('date', 'التاريخ', 'Date', 30, 'center'),
      c('customer', 'العميل', 'Customer', 62),
      c('type', 'النوع', 'Type', 20, 'center'),
      c('payment', 'الدفع', 'Payment', 20, 'center'),
      c('total', 'المبلغ', 'Amount', 26, 'left'),
    ],
    totals: [
      { labelAr: 'مبيعات نقدية', label: 'Cash sales', value: '{{report.cashSales}}' },
      { labelAr: 'مبيعات ذمم', label: 'Credit sales', value: '{{report.creditSales}}' },
      { labelAr: 'مرتجعات نقدية', label: 'Cash returns', value: '{{report.cashReturns}}' },
      { labelAr: 'مرتجعات ذمم', label: 'Credit returns', value: '{{report.creditReturns}}' },
      { labelAr: 'الصافي', label: 'Net', value: '{{report.net}}', bold: true },
    ],
  },
  VAN_ITEMS_SALES: {
    titleAr: 'مبيعات الأصناف', titleEn: 'Item sales',
    info: [PERIOD, SALESMAN],
    kpis: [
      { labelAr: 'عدد الأصناف', value: '{{report.itemCount}}' },
      { labelAr: 'الكمية', value: '{{report.totalQty}}' },
      { labelAr: 'المبلغ', value: '{{report.totalAmount}}' },
    ],
    columns: [
      c('sku', 'رقم الصنف', 'SKU', 26),
      c('name', 'الصنف', 'Item', 66),
      c('unit', 'الوحدة', 'Unit', 18, 'center'),
      c('qty', 'الكمية', 'Qty', 20, 'center'),
      c('freeQty', 'مجاني', 'Free', 16, 'center'),
      c('invoices', 'الفواتير', 'Invoices', 18, 'center'),
      c('total', 'المبلغ', 'Amount', 26, 'left'),
    ],
    totals: [
      { labelAr: 'الكمية', label: 'Quantity', value: '{{report.totalQty}}' },
      { labelAr: 'المبلغ', label: 'Amount', value: '{{report.totalAmount}}', bold: true },
    ],
  },
  VAN_PAYMENTS: {
    titleAr: 'تقرير التحصيلات', titleEn: 'Collections report',
    info: [PERIOD, SALESMAN, 'عدد السندات: {{report.count}}'],
    kpis: [
      { labelAr: 'نقداً', value: '{{report.cashTotal}}' },
      { labelAr: 'شيكات', value: '{{report.chequeTotal}}' },
      { labelAr: 'تحويل', value: '{{report.transferTotal}}' },
      { labelAr: 'الإجمالي', value: '{{report.total}}' },
    ],
    columns: [
      c('number', 'رقم السند', 'Receipt', 30),
      c('date', 'التاريخ', 'Date', 30, 'center'),
      c('customer', 'العميل', 'Customer', 58),
      c('method', 'الطريقة', 'Method', 22, 'center'),
      c('reference', 'المرجع', 'Reference', 24, 'center'),
      c('amount', 'المبلغ', 'Amount', 26, 'left'),
    ],
    totals: [
      { labelAr: 'نقداً', label: 'Cash', value: '{{report.cashTotal}}' },
      { labelAr: 'شيكات', label: 'Cheques', value: '{{report.chequeTotal}}' },
      { labelAr: 'تحويل', label: 'Transfer', value: '{{report.transferTotal}}' },
      { labelAr: 'الإجمالي', label: 'Total', value: '{{report.total}}', bold: true },
    ],
  },
  VAN_RECEIVABLES: {
    titleAr: 'تقرير الذمم', titleEn: 'Receivables',
    info: [SALESMAN, 'عدد العملاء: {{report.count}}'],
    kpis: [
      { labelAr: 'العملاء المدينون', value: '{{report.count}}' },
      { labelAr: 'المتأخر', value: '{{report.totalOverdue}}' },
      { labelAr: 'إجمالي الذمم', value: '{{report.totalBalance}}' },
    ],
    columns: [
      c('code', 'رقم العميل', 'Code', 24),
      c('customer', 'العميل', 'Customer', 66),
      c('phone', 'الهاتف', 'Phone', 30, 'center'),
      c('creditLimit', 'سقف الائتمان', 'Credit limit', 24, 'left'),
      c('overdue', 'المتأخر', 'Overdue', 22, 'left'),
      c('balance', 'الرصيد', 'Balance', 24, 'left'),
    ],
    totals: [
      { labelAr: 'المتأخر', label: 'Overdue', value: '{{report.totalOverdue}}' },
      { labelAr: 'إجمالي الذمم', label: 'Total due', value: '{{report.totalBalance}}', bold: true },
    ],
  },
  VAN_VISITS: {
    titleAr: 'تقرير الزيارات', titleEn: 'Visits report',
    info: [PERIOD, SALESMAN],
    kpis: [
      { labelAr: 'المخطط', value: '{{report.plannedCount}}' },
      { labelAr: 'تمت زيارته', value: '{{report.visitedCount}}' },
      { labelAr: 'نسبة الزيارة', value: '{{report.visitRate}}' },
      { labelAr: 'المبيعات', value: '{{report.totalSales}}' },
    ],
    columns: [
      c('code', 'رقم العميل', 'Code', 26),
      c('customer', 'العميل', 'Customer', 74),
      c('visited', 'الزيارة', 'Visited', 26, 'center'),
      c('invoices', 'الفواتير', 'Invoices', 24, 'center'),
      c('sales', 'المبيعات', 'Sales', 40, 'left'),
    ],
    totals: [
      { labelAr: 'المبيعات', label: 'Sales', value: '{{report.totalSales}}', bold: true },
    ],
  },
};

export const VAN_REPORT_TITLES: Record<VanReportType, { ar: string; en: string }> = Object.fromEntries(
  VAN_REPORT_TYPES.map((t) => [t, { ar: SPECS[t].titleAr, en: SPECS[t].titleEn }]),
) as Record<VanReportType, { ar: string; en: string }>;

export const VAN_REPORT_LAYOUTS: Record<VanReportType, Record<string, unknown>> = Object.fromEntries(
  VAN_REPORT_TYPES.map((t) => [t, build(t, SPECS[t])]),
) as Record<VanReportType, Record<string, unknown>>;

export function isVanReport(t: string): t is VanReportType {
  return (VAN_REPORT_TYPES as readonly string[]).includes(t);
}
