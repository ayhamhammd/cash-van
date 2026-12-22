import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import { InvoiceTemplate } from './entities/invoice-template.entity';
import {
  CreateInvoiceTemplateDto,
  UpdateInvoiceTemplateDto,
  type DocumentType,
  type PaperSize,
} from './dto/invoice-template.dto';
import {
  BUILTIN_BARCODE_LABEL,
  BUILTIN_INVOICE,
  BUILTIN_SCALE_LABEL,
} from './builtin-layouts';
import { VAN_REPORT_LAYOUTS, VAN_REPORT_TITLES, isVanReport } from './van-report-layouts';
import {
  VAN_DOCUMENT_LAYOUTS,
  VAN_DOCUMENT_THERMAL_LAYOUTS,
  VAN_DOCUMENT_TITLES,
  VAN_DOCUMENT_TYPES,
  isVanDocument,
} from './van-document-layouts';
import { VAN_REPORT_TYPES } from './van-report-layouts';

/** True for the salesman app's types: their default is per paper size. */
export function isVanType(t: string): boolean {
  return isVanReport(t) || isVanDocument(t);
}

/**
 * The salesman app's fixed copy of a document type on a paper, if it has one.
 * Documents come on the roll and on A4; reports on A4 only.
 */
function vanFixed(t: string, paper: PaperSize): { title: string; paper: PaperSize; layout: Record<string, unknown> } | null {
  if (isVanReport(t)) return { title: VAN_REPORT_TITLES[t].ar, paper: 'A4', layout: VAN_REPORT_LAYOUTS[t] };
  if (isVanDocument(t)) {
    return paper === 'THERMAL_80'
      ? { title: VAN_DOCUMENT_TITLES[t].ar, paper, layout: VAN_DOCUMENT_THERMAL_LAYOUTS[t] }
      : { title: VAN_DOCUMENT_TITLES[t].ar, paper: 'A4', layout: VAN_DOCUMENT_LAYOUTS[t] };
  }
  return null;
}

/** Every (type, paper) the salesman app prints — what is seeded as a ready template. */
export const VAN_FIXED_COPIES: Array<{ documentType: DocumentType; paperSize: PaperSize }> = [
  ...VAN_DOCUMENT_TYPES.flatMap((documentType) => [
    { documentType, paperSize: 'THERMAL_80' as PaperSize },
    { documentType, paperSize: 'A4' as PaperSize },
  ]),
  ...VAN_REPORT_TYPES.map((documentType) => ({ documentType, paperSize: 'A4' as PaperSize })),
];

/**
 * A short fingerprint of a fixed copy, stored on the ready template seeded from
 * it (`layout.fixedCopy`). Its presence means "untouched since seeding" — the
 * designer saves only version/layout/elements, so any save drops it — and its
 * value says which fixed copy it was, so a changed copy can be rolled out.
 */
export function fixedCopyMark(layout: Record<string, unknown>): string {
  const text = JSON.stringify(layout);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** What a seeded ready template is called: the fixed copy's name without "fixed copy". */
const seededName = (b: BuiltinTemplate) => b.name.replace(' — النسخة الثابتة', '');

const paperLabel = (p: PaperSize) => (p === 'THERMAL_80' ? 'حراري' : p);

const SPECIAL_LABEL_LAYOUTS: Partial<Record<DocumentType, Record<string, unknown>>> = {
  SCALE_LABEL: BUILTIN_SCALE_LABEL,
  BARCODE_LABEL: BUILTIN_BARCODE_LABEL,
};
const SPECIAL_LABEL_PAPER: Partial<Record<DocumentType, PaperSize>> = {
  SCALE_LABEL: 'THERMAL_80',
  BARCODE_LABEL: 'A4',
};

/** What `resolve` returns when nothing is saved: a template with no row behind it. */
export interface BuiltinTemplate {
  id: null;
  name: string;
  documentType: DocumentType;
  paperSize: PaperSize;
  isDefault: true;
  branchId: null;
  layout: Record<string, unknown>;
  createdAt: null;
  updatedAt: null;
}

export function toBuiltin(documentType: DocumentType, paperSize: PaperSize = 'A4'): BuiltinTemplate {
  const van = vanFixed(documentType, paperSize);
  return {
    id: null,
    name: van ? `${van.title} — ${paperLabel(van.paper)} — النسخة الثابتة` : 'Built-in Default',
    documentType,
    paperSize: van ? van.paper : SPECIAL_LABEL_PAPER[documentType] ?? paperSize,
    isDefault: true,
    branchId: null,
    // A fresh copy each time: the designer edits what it is handed.
    layout: van
      ? structuredClone(van.layout)
      : SPECIAL_LABEL_LAYOUTS[documentType] ?? BUILTIN_INVOICE,
    createdAt: null,
    updatedAt: null,
  };
}

/**
 * The designer's JSON is stored as-is, but it has to at least be a layout:
 * an `elements` array and a `layout` page block. Anything else would render
 * as a blank page and crash the designer on load.
 */
export function assertLayoutShape(layout: Record<string, unknown>): void {
  const page = layout['layout'];
  if (!Array.isArray(layout['elements']) || typeof page !== 'object' || page === null) {
    throw new BadRequestException({
      message: 'layout must contain an elements array and a layout page block',
      code: 'invalid_template_layout',
    });
  }
}

@Injectable()
export class InvoiceTemplatesService implements OnModuleInit {
  private readonly log = new Logger(InvoiceTemplatesService.name);

  constructor(
    @InjectRepository(InvoiceTemplate)
    private readonly templates: Repository<InvoiceTemplate>,
  ) {}

  list(branchId?: string): Promise<InvoiceTemplate[]> {
    return this.templates.find({
      where: branchId ? { branchId } : {},
      order: { createdAt: 'DESC' },
    });
  }

  async findOne(id: string): Promise<InvoiceTemplate> {
    const t = await this.templates.findOne({ where: { id } });
    if (!t) throw new NotFoundException(`Template ${id} not found`);
    return t;
  }

  /**
   * Fallback chain:
   *   1. branch-specific template for this documentType
   *   2. global default (branchId null, isDefault true)
   *   3. built-in layout
   */
  /**
   * @param userId the caller. When no branch is asked for, a salesman's own van
   *   is used — a template the office pinned to that van («تصميم الفواتير», per
   *   branch/van) is what the van prints. The app never sent a branch, so every
   *   rep printed the global template (APP-4).
   */
  async resolve(
    documentType: DocumentType,
    branchId?: string,
    paperSize?: PaperSize,
    userId?: string,
  ): Promise<InvoiceTemplate | BuiltinTemplate> {
    if (!branchId && userId) branchId = await this.vanOf(userId);
    // The salesman app asks for a paper: its roll and its A4 sheet are two templates.
    const paper = paperSize && isVanType(documentType) ? { paperSize } : {};
    if (branchId) {
      const pinned = await this.templates.findOne({ where: { documentType, branchId, ...paper } });
      if (pinned) return pinned;
    }
    const def = await this.templates.findOne({
      where: { documentType, isDefault: true, branchId: IsNull(), ...paper },
    });
    if (def) return def;
    return toBuiltin(documentType, paperSize);
  }

  /** The warehouse id of a salesman's van (reps.van_id), or undefined. Never fails a print. */
  private async vanOf(userId: string): Promise<string | undefined> {
    try {
      const rows: Array<{ van_id: string | null }> = await this.templates.manager.query(
        `SELECT van_id FROM reps WHERE user_id = $1 AND van_id IS NOT NULL LIMIT 1`,
        [userId],
      );
      return rows[0]?.van_id ?? undefined;
    } catch (err) {
      this.log.warn(`van lookup for template failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Every document and report the salesman app prints gets a READY template —
   * its fixed copy, saved as the global default for its paper — so the office
   * opens and edits a real template instead of building one from nothing.
   * Only what is missing is added: an edited template is never overwritten.
   */
  async onModuleInit(): Promise<void> {
    try {
      const added = await this.seedVanTemplates();
      if (added) this.log.log(`Seeded or refreshed ${added} salesman print template(s)`);
    } catch (err) {
      // Printing still works from the built-in copies; never block startup on this.
      this.log.warn(`Could not seed salesman print templates: ${(err as Error).message}`);
    }
  }

  async seedVanTemplates(): Promise<number> {
    return this.templates.manager.transaction(async (em) => {
      // One instance seeds at a time (several app replicas start together).
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['invoice_templates.van_seed']);
      const repo = em.getRepository(InvoiceTemplate);
      let added = 0;
      for (const { documentType, paperSize } of VAN_FIXED_COPIES) {
        const exists = await repo.findOne({ where: { documentType, paperSize, branchId: IsNull() } });
        const b = toBuiltin(documentType, paperSize);
        const mark = fixedCopyMark(b.layout);
        if (exists) {
          // Only a ready copy still carrying its mark is ours to refresh. The designer
          // drops the mark on any save, so anything the office saved is left alone.
          // Seeded before marks existed: never updated, and still the seeded name.
          const legacySeed = exists.name === seededName(b) &&
            exists.createdAt?.getTime?.() === exists.updatedAt?.getTime?.();
          const seeded = (exists.layout as { fixedCopy?: string } | null)?.fixedCopy ?? (legacySeed ? '' : undefined);
          if (seeded !== undefined && seeded !== mark) {
            exists.layout = { ...b.layout, fixedCopy: mark };
            await repo.save(exists);
            added++;
          }
          continue;
        }
        await repo.save(repo.create({
          name: seededName(b),
          documentType,
          paperSize,
          isDefault: true,
          branchId: null,
          layout: { ...b.layout, fixedCopy: mark },
        }));
        added++;
      }
      return added;
    });
  }

  async create(dto: CreateInvoiceTemplateDto): Promise<InvoiceTemplate> {
    assertLayoutShape(dto.layout);
    const branchId = dto.branchId || null;
    if (dto.isDefault && !branchId) {
      await this.clearGlobalDefault(dto.documentType, dto.paperSize ?? 'A4');
    }
    return this.templates.save(
      this.templates.create({
        name: dto.name,
        documentType: dto.documentType,
        paperSize: dto.paperSize ?? 'A4',
        isDefault: Boolean(dto.isDefault),
        branchId,
        layout: dto.layout,
      }),
    );
  }

  async update(id: string, dto: UpdateInvoiceTemplateDto): Promise<InvoiceTemplate> {
    const existing = await this.findOne(id);
    if (dto.layout !== undefined) assertLayoutShape(dto.layout);
    // documentType is immutable: the fallback chain keys on it.
    const nextBranch = dto.branchId === undefined ? existing.branchId : dto.branchId || null;
    const becomesDefault = dto.isDefault === true && !existing.isDefault;
    if (becomesDefault && !nextBranch) {
      await this.clearGlobalDefault(existing.documentType as DocumentType, (dto.paperSize ?? existing.paperSize) as PaperSize);
    }
    if (dto.name !== undefined) existing.name = dto.name;
    if (dto.paperSize !== undefined) existing.paperSize = dto.paperSize;
    if (dto.isDefault !== undefined) existing.isDefault = Boolean(dto.isDefault);
    if (dto.branchId !== undefined) existing.branchId = nextBranch;
    if (dto.layout !== undefined) existing.layout = dto.layout;
    return this.templates.save(existing);
  }

  async remove(id: string): Promise<void> {
    const res = await this.templates.delete({ id });
    if (!res.affected) throw new NotFoundException(`Template ${id} not found`);
  }

  /** Only one global default per document type — per paper, for the salesman app's types. */
  private async clearGlobalDefault(documentType: DocumentType, paperSize: PaperSize): Promise<void> {
    await this.templates.update(
      { documentType, isDefault: true, branchId: IsNull(), ...(isVanType(documentType) ? { paperSize } : {}) },
      { isDefault: false },
    );
  }
}
