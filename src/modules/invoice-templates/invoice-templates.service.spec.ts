import { BadRequestException, NotFoundException } from '@nestjs/common';
import { InvoiceTemplatesService, VAN_FIXED_COPIES, assertLayoutShape, fixedCopyMark, toBuiltin } from './invoice-templates.service';
import { VAN_REPORT_LAYOUTS, VAN_REPORT_TYPES } from './van-report-layouts';
import { VAN_DOCUMENT_LAYOUTS, VAN_DOCUMENT_THERMAL_LAYOUTS, VAN_DOCUMENT_TYPES } from './van-document-layouts';

/**
 * The fallback chain and the "one global default" rule, exercised against a
 * hand-rolled repository mock — no Nest context, no database.
 */
const LAYOUT = { version: 1, layout: { width: 210 }, elements: [] };

describe('InvoiceTemplatesService', () => {
  function build(rows: Array<Record<string, unknown>> = []) {
    const findOne = jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      return (
        rows.find((r) =>
          Object.entries(where).every(([k, v]) => {
            // TypeORM's IsNull() operator: match a null column.
            if (typeof v === 'object' && v !== null && '_type' in (v as object)) return r[k] == null;
            return r[k] === v;
          }),
        ) ?? null
      );
    });
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const create = jest.fn((x: unknown) => x);
    const save = jest.fn(async (x: unknown) => ({ id: 'saved', ...(x as object) }));
    const del = jest.fn(async ({ id }: { id: string }) => ({ affected: rows.some((r) => r.id === id) ? 1 : 0 }));
    const repo = { findOne, update, create, save, delete: del, find: jest.fn() };
    return { svc: new InvoiceTemplatesService(repo as never), repo };
  }

  it('resolves the branch-pinned template first', async () => {
    const pinned = { id: 'p', documentType: 'SALE_INVOICE', branchId: 'wh-1', isDefault: false };
    const global = { id: 'g', documentType: 'SALE_INVOICE', branchId: null, isDefault: true };
    const { svc } = build([global, pinned]);
    expect((await svc.resolve('SALE_INVOICE', 'wh-1')).id).toBe('p');
  });

  it('falls back to the global default when the branch has none', async () => {
    const global = { id: 'g', documentType: 'SALE_INVOICE', branchId: null, isDefault: true };
    const { svc } = build([global]);
    expect((await svc.resolve('SALE_INVOICE', 'wh-9')).id).toBe('g');
  });

  it('falls back to the built-in layout when nothing is saved', async () => {
    const { svc } = build([]);
    const t = await svc.resolve('SALE_INVOICE');
    expect(t.id).toBeNull();
    expect(t.paperSize).toBe('A4');
    expect((t.layout as { elements: unknown[] }).elements.length).toBeGreaterThan(0);
  });

  it('gives label document types their own built-in paper size', () => {
    expect(toBuiltin('SCALE_LABEL').paperSize).toBe('THERMAL_80');
    expect(toBuiltin('BARCODE_LABEL').paperSize).toBe('A4');
  });

  it('unsets the previous global default when creating a new one', async () => {
    const { svc, repo } = build([]);
    await svc.create({ name: 'x', documentType: 'SALE_INVOICE', isDefault: true, layout: LAYOUT });
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({ documentType: 'SALE_INVOICE', isDefault: true }),
      { isDefault: false },
    );
  });

  it('does not touch the global default when creating a branch template', async () => {
    const { svc, repo } = build([]);
    await svc.create({ name: 'x', documentType: 'SALE_INVOICE', isDefault: true, branchId: 'wh-1', layout: LAYOUT });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a layout with no elements array', async () => {
    const { svc } = build([]);
    await expect(svc.create({ name: 'x', documentType: 'SALE_INVOICE', layout: {} })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.create({ name: 'x', documentType: 'SALE_INVOICE', layout: { elements: [] } })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('404s on a missing delete', async () => {
    const { svc } = build([]);
    await expect(svc.remove('nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('salesman report fixed copies', () => {
    it('gives every van report an A4 layout with a data table', () => {
      for (const t of VAN_REPORT_TYPES) {
        const b = toBuiltin(t, 'THERMAL_80');
        expect(b.paperSize).toBe('A4');
        expect(b.name).toContain('النسخة الثابتة');
        const els = b.layout.elements as Array<{ type: string; zone: string; x: number; width: number }>;
        expect(els.filter((e) => e.type === 'REPORT_TABLE')).toHaveLength(1);
        // Nothing hangs off the 190 mm printable width.
        for (const e of els) expect(e.x + e.width).toBeLessThanOrEqual(190.01);
        expect(() => assertLayoutShape(b.layout)).not.toThrow();
      }
    });

    it('table columns fill the printable width', () => {
      for (const t of VAN_REPORT_TYPES) {
        const table = (VAN_REPORT_LAYOUTS[t].elements as Array<{ type: string; props: { columns: Array<{ width: number }> } }>)
          .find((e) => e.type === 'REPORT_TABLE')!;
        expect(table.props.columns.reduce((a, c) => a + c.width, 0)).toBe(190);
      }
    });

    it('hands out a copy, so editing it never touches the fixed one', () => {
      const a = toBuiltin('VAN_STOCK');
      (a.layout.elements as unknown[]).length = 0;
      expect((toBuiltin('VAN_STOCK').layout.elements as unknown[]).length).toBeGreaterThan(0);
    });

    it('resolves to the fixed copy when nothing is saved', async () => {
      const { svc } = build([]);
      const r = await svc.resolve('VAN_SALES_REPORT');
      expect(r.id).toBeNull();
      expect(r.paperSize).toBe('A4');
    });
  });

  describe('salesman document fixed copies', () => {
    it('every document is an A4 page that stays inside the printable width', () => {
      for (const t of VAN_DOCUMENT_TYPES) {
        const b = toBuiltin(t);
        expect(b.paperSize).toBe('A4');
        expect(b.name).toContain('النسخة الثابتة');
        const els = b.layout.elements as Array<{ x: number; width: number; id: string }>;
        for (const e of els) expect(e.x + e.width).toBeLessThanOrEqual(190.01);
        expect(new Set(els.map((e) => e.id)).size).toBe(els.length);
        expect(() => assertLayoutShape(b.layout)).not.toThrow();
      }
    });

    it('invoices, orders and delivery notes list their lines; the receipt has none', () => {
      const tables = (t: (typeof VAN_DOCUMENT_TYPES)[number]) =>
        (VAN_DOCUMENT_LAYOUTS[t].elements as Array<{ type: string; props: { columns?: Array<{ width: number }> } }>)
          .filter((e) => e.type === 'REPORT_TABLE');
      for (const t of ['VAN_SALE_INVOICE', 'VAN_RETURN_INVOICE', 'VAN_ORDER', 'VAN_DELIVERY_NOTE'] as const) {
        const [table] = tables(t);
        expect(table.props.columns!.reduce((a, c) => a + c.width, 0)).toBe(190);
      }
      expect(tables('VAN_RECEIPT')).toHaveLength(0);
    });
  });

  describe('ready templates for the salesman app', () => {
    it('every document has a roll copy and an A4 copy, each inside its paper', () => {
      for (const t of VAN_DOCUMENT_TYPES) {
        const roll = toBuiltin(t, 'THERMAL_80');
        expect(roll.paperSize).toBe('THERMAL_80');
        expect((roll.layout.layout as { width: number }).width).toBe(80);
        for (const e of roll.layout.elements as Array<{ x: number; width: number; props: { color?: string } }>) {
          expect(e.x + e.width).toBeLessThanOrEqual(74.01);
          // The head prints 1-bit: anything but black is speckle.
          if (e.props.color) expect(e.props.color).toBe('#000000');
        }
        expect(toBuiltin(t, 'A4').paperSize).toBe('A4');
        expect(VAN_DOCUMENT_THERMAL_LAYOUTS[t]).not.toBe(VAN_DOCUMENT_LAYOUTS[t]);
      }
    });

    function seedRig(rows: Array<Record<string, unknown>>) {
      const saved: Array<Record<string, unknown>> = [];
      const repo = {
        findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          rows.find((r) => r.documentType === where.documentType && r.paperSize === where.paperSize) ?? null),
        create: jest.fn((x: Record<string, unknown>) => x),
        save: jest.fn(async (x: Record<string, unknown>) => { saved.push(x); return x; }),
      };
      const em = { query: jest.fn(), getRepository: () => repo };
      const svc = new InvoiceTemplatesService({ manager: { transaction: (cb: (e: unknown) => unknown) => cb(em) } } as never);
      return { svc, saved };
    }

    it('seeds only the copies that are missing, marked as untouched', async () => {
      // Saved by the office (no mark): left exactly as it is.
      const edited = { documentType: 'VAN_SALE_INVOICE', paperSize: 'A4', layout: { elements: [], layout: {} } };
      const { svc, saved } = seedRig([edited]);
      expect(await svc.seedVanTemplates()).toBe(VAN_FIXED_COPIES.length - 1);
      expect(saved.every((r) => r.isDefault === true && r.branchId === null)).toBe(true);
      expect(saved.every((r) => typeof (r.layout as { fixedCopy?: string }).fixedCopy === 'string')).toBe(true);
      expect(saved).not.toContain(edited);
    });

    it('rolls a changed fixed copy out to untouched templates only', async () => {
      const rows = VAN_FIXED_COPIES.map(({ documentType, paperSize }) => {
        const layout = toBuiltin(documentType, paperSize).layout;
        return { documentType, paperSize, layout: { ...layout, fixedCopy: fixedCopyMark(layout) } };
      });
      rows[0].layout = { ...rows[0].layout, fixedCopy: 'stale' }; // an older fixed copy, untouched
      delete (rows[1].layout as { fixedCopy?: string }).fixedCopy; // saved by the office
      const { svc, saved } = seedRig(rows);
      expect(await svc.seedVanTemplates()).toBe(1);
      expect(saved).toEqual([rows[0]]);
      expect((rows[0].layout as { fixedCopy: string }).fixedCopy).not.toBe('stale');
    });

    it('resolves the roll and the sheet separately', async () => {
      const roll = { id: 'r', documentType: 'VAN_SALE_INVOICE', branchId: null, isDefault: true, paperSize: 'THERMAL_80' };
      const sheet = { id: 's', documentType: 'VAN_SALE_INVOICE', branchId: null, isDefault: true, paperSize: 'A4' };
      const { svc } = build([roll, sheet]);
      expect((await svc.resolve('VAN_SALE_INVOICE', undefined, 'A4')).id).toBe('s');
      expect((await svc.resolve('VAN_SALE_INVOICE', undefined, 'THERMAL_80')).id).toBe('r');
    });
  });
});
