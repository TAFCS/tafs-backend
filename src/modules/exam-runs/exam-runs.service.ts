import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { currentAcademicYear } from '../../common/utils/academic-labels';
import { ACADEMIC_YEAR } from '../subject-trees/subject-tree.logic';
import {
  ClosedDay,
  RunItem,
  RunSlot,
  ancestorIds,
  buildRun,
  checkRun,
  descendantIds,
  hiddenIds,
  isDate,
  matchByPath,
  papersFor,
  slotTimeError,
} from './exam-run.logic';
import { CopyRunDto, CreateRunDto, SaveRowsDto, SoeImportDto, UpdateRunDto } from './exam-runs.dto';
import { CatalogueSubject, FillRow, ImportNode, SoePaper, fillNode, planClass, proposeFill } from './soe-import.logic';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaService;

const RUN_TX = { maxWait: 10_000, timeout: 60_000 };

/** TAFSD-768: one class's line in the SOE import preview. */
type SoeImportClass = {
  class_id: number;
  class: string;
  name: string;
  schedule_ids: number[];
  tree_id: number | null;
  status: 'READY' | 'EXISTS' | 'NO_TREE' | 'NO_PAPERS' | 'NOTHING_MATCHED';
  reason?: string;
  existing_run_id?: number | null;
  campuses?: string[];
  ignored_campuses?: string[];
  ticked_count?: number;
  papers?: { subject: string; paper_date: string; time_text: string; rows: { node_id: number; label: string; part: string | null }[]; unmatched: string[] }[];
  dates?: { label: string; campus: string | null; paper_date: string; start_time: string | null; end_time: string | null }[];
  undated?: { label: string; reason: string }[];
  /** TAFSD-768: rows the import adds to the class's subjects (fill on). */
  fill?: { kind: 'SUBJECT' | 'PART'; label: string; paper_code: string | null; why: string }[];
  fillRows?: FillRow[];
  plan?: ReturnType<typeof planClass>;
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const num = (d: Prisma.Decimal | null) => (d == null ? null : Number(d));

/**
 * TAFSD-762: exam runs. One exam for one class, laid over that class's subject
 * tree for a year: which rows are examined, their marks and their paper dates,
 * with per-campus dates. Rules live in exam-run.logic.ts.
 */
@Injectable()
export class ExamRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  // ------------------------------------------------------------------ loading

  private async classTreeOr404(treeId: number, db: Db = this.prisma) {
    const tree = await db.subject_trees.findUnique({
      where: { id: treeId },
      include: { classes: { select: { id: true, description: true, class_code: true, segment_id: true } } },
    });
    if (!tree) throw new NotFoundException('Subject tree not found');
    if (tree.kind !== 'CLASS' || !tree.classes) throw new BadRequestException('Exam runs are built on a class subject tree, not a segment template.');
    return tree as typeof tree & { classes: NonNullable<typeof tree.classes> };
  }

  private async runOr404(id: number, db: Db = this.prisma) {
    const run = await db.exam_runs.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('Exam run not found');
    return run;
  }

  private async loadNodes(treeId: number, db: Db = this.prisma): Promise<ImportNode[]> {
    const rows = await db.subject_tree_nodes.findMany({
      where: { tree_id: treeId },
      include: {
        subjects: { select: { name: true } },
        campus_exclusions: { select: { campus_id: true } },
        codes: { where: { board: 'Cambridge' }, select: { code: true } },
      },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    return rows.map((n) => ({
      id: n.id,
      parent_id: n.parent_id,
      name: n.subjects?.name ?? n.paper_name ?? '',
      grading_kind: n.grading_kind,
      is_removed: n.is_removed,
      sort_order: n.sort_order,
      counts_toward_parent: n.counts_toward_parent,
      counts_toward_total: n.counts_toward_total,
      excluded_campus_ids: n.campus_exclusions.map((e) => e.campus_id),
      weight: num(n.weight),
      paper_code: n.paper_code,
      subject_id: n.subject_id,
      board_code: n.codes[0]?.code ?? null,
    }));
  }

  private async loadValues(runId: number, db: Db = this.prisma): Promise<{ items: RunItem[]; slots: RunSlot[] }> {
    const [items, slots] = await Promise.all([
      db.exam_run_items.findMany({ where: { run_id: runId }, orderBy: { id: 'asc' } }),
      db.exam_run_slots.findMany({ where: { run_id: runId }, orderBy: { id: 'asc' } }),
    ]);
    return {
      items: items.map((i) => ({ node_id: i.node_id, max_marks: num(i.max_marks), counts_as: num(i.counts_as) })),
      slots: slots.map((s) => ({ node_id: s.node_id, campus_id: s.campus_id, paper_date: ymd(s.paper_date), start_time: s.start_time, end_time: s.end_time })),
    };
  }

  /** Campuses that run the class. */
  private async classCampuses(classId: number, db: Db = this.prisma) {
    const rows = await db.campus_classes.findMany({
      where: { class_id: classId, is_active: true },
      select: { campuses: { select: { id: true, campus_name: true, campus_code: true } } },
      orderBy: { campus_id: 'asc' },
    });
    return rows.map((r) => ({ id: r.campuses.id, name: r.campuses.campus_name, code: r.campuses.campus_code }));
  }

  /** Student holidays and weekends at these campuses on these dates (class-wide or for this class). */
  private async closedDays(campusIds: number[], classId: number, dates: string[]): Promise<ClosedDay[]> {
    if (!campusIds.length || !dates.length) return [];
    const rows = await this.prisma.academic_calendar_days.findMany({
      where: {
        campus_id: { in: campusIds },
        date: { in: [...new Set(dates)].map((d) => new Date(`${d}T00:00:00Z`)) },
        applies_to: 'STUDENT',
        day_type: { in: ['HOLIDAY', 'WEEKEND'] },
        section_id: null,
        OR: [{ class_id: null }, { class_id: classId }],
      },
      select: { campus_id: true, date: true, day_type: true, description: true },
    });
    return rows.map((r) => ({
      campus_id: r.campus_id,
      date: ymd(r.date),
      label: r.description?.trim() || (r.day_type === 'WEEKEND' ? 'a weekend day' : 'a holiday'),
    }));
  }

  // -------------------------------------------------------------------- views

  /** Every segment's classes for a year, with each class tree and how many runs it has. */
  async overview(year?: string) {
    const academicYear = year && ACADEMIC_YEAR.test(year) ? year : currentAcademicYear();
    const [segments, classes, trees, years] = await Promise.all([
      this.prisma.segments.findMany({ orderBy: [{ display_order: 'asc' }, { id: 'asc' }] }),
      this.prisma.classes.findMany({ orderBy: [{ id: 'asc' }], select: { id: true, description: true, class_code: true, segment_id: true } }),
      this.prisma.subject_trees.findMany({
        where: { academic_year: academicYear, kind: 'CLASS' },
        select: {
          id: true,
          class_id: true,
          nodes: { where: { is_removed: false }, select: { id: true } },
          exam_runs: { select: { status: true } },
        },
      }),
      this.prisma.subject_trees.findMany({ distinct: ['academic_year'], select: { academic_year: true } }),
    ]);
    const card = (c: (typeof classes)[number]) => {
      const t = trees.find((x) => x.class_id === c.id);
      return {
        ...c,
        tree: t
          ? {
              id: t.id,
              node_count: t.nodes.length,
              run_count: t.exam_runs.length,
              published_count: t.exam_runs.filter((r) => r.status === 'PUBLISHED').length,
            }
          : null,
      };
    };
    const allYears = new Set([academicYear, currentAcademicYear(), ...years.map((y) => y.academic_year)]);
    return {
      academic_year: academicYear,
      years: [...allYears].sort(),
      segments: segments.map((s) => ({ id: s.id, name: s.name, code: s.code, classes: classes.filter((c) => c.segment_id === s.id).map(card) })),
      unsegmented_classes: classes.filter((c) => c.segment_id == null).map(card),
    };
  }

  /** One class's runs for the tree's year, and names used in other classes that year. */
  async treeRuns(treeId: number) {
    const tree = await this.classTreeOr404(treeId);
    const [runs, yearRuns, nodes] = await Promise.all([
      this.prisma.exam_runs.findMany({
        where: { tree_id: treeId },
        include: {
          items: { select: { node_id: true } },
          slots: { select: { paper_date: true } },
        },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.exam_runs.findMany({
        where: { subject_trees: { academic_year: tree.academic_year, kind: 'CLASS' } },
        select: { name: true, tree_id: true },
      }),
      this.loadNodes(treeId),
    ]);
    const hidden = hiddenIds(nodes, null);
    const topLevel = new Set(nodes.filter((n) => n.parent_id == null && !hidden.has(n.id)).map((n) => n.id));
    const own = new Set(runs.map((r) => r.name.toUpperCase()));
    const counts = new Map<string, { name: string; classes: Set<number> }>();
    for (const r of yearRuns) {
      const k = r.name.toUpperCase();
      const e = counts.get(k) ?? { name: r.name, classes: new Set<number>() };
      e.classes.add(r.tree_id);
      counts.set(k, e);
    }
    return {
      tree: { id: tree.id, academic_year: tree.academic_year, class: tree.classes },
      runs: runs.map((r) => {
        const dates = r.slots.map((s) => ymd(s.paper_date)).sort();
        return {
          id: r.id,
          name: r.name,
          status: r.status,
          subject_count: r.items.filter((i) => topLevel.has(i.node_id)).length,
          first_date: dates[0] ?? null,
          last_date: dates[dates.length - 1] ?? null,
          published_at: r.published_at,
          updated_at: r.updated_at,
        };
      }),
      suggestions: [...counts.entries()]
        .filter(([k]) => !own.has(k))
        .map(([, v]) => ({ name: v.name, class_count: v.classes.size }))
        .sort((a, b) => b.class_count - a.class_count || a.name.localeCompare(b.name)),
    };
  }

  /** The run as every campus (campusId omitted) or one campus sees it. */
  async get(id: number, campusId?: number) {
    const run = await this.runOr404(id);
    const tree = await this.classTreeOr404(run.tree_id);
    const [nodes, values, campuses, others] = await Promise.all([
      this.loadNodes(tree.id),
      this.loadValues(id),
      this.classCampuses(tree.classes.id),
      this.prisma.subject_trees.findMany({
        where: { academic_year: tree.academic_year, kind: 'CLASS', id: { not: tree.id } },
        select: {
          id: true,
          classes: { select: { id: true, description: true, class_code: true, segment_id: true } },
          exam_runs: { where: { name: { equals: run.name, mode: 'insensitive' } }, select: { id: true } },
        },
        orderBy: { class_id: 'asc' },
      }),
    ]);
    if (campusId != null && !campuses.some((c) => c.id === campusId)) {
      throw new BadRequestException('That campus does not run this class.');
    }
    const view = buildRun(nodes, values.items, values.slots, campusId ?? null);
    return {
      run: {
        id: run.id,
        name: run.name,
        status: run.status,
        notes: run.notes,
        copied_from_run_id: run.copied_from_run_id,
        published_at: run.published_at,
        published_by: run.published_by,
        updated_at: run.updated_at,
        updated_by: run.updated_by,
      },
      tree: { id: tree.id, academic_year: tree.academic_year, class: tree.classes },
      campuses,
      campus_id: campusId ?? null,
      ...view,
      copy_targets: others
        .filter((o) => o.classes)
        .map((o) => ({ tree_id: o.id, class: o.classes!, has_same_name: o.exam_runs.length > 0 })),
    };
  }

  // ------------------------------------------------------------------- writes

  async create(dto: CreateRunDto, by: string) {
    const tree = await this.classTreeOr404(dto.tree_id);
    const name = dto.name.trim().replace(/\s+/g, ' ');
    if (!name) throw new BadRequestException('Give the run a name.');
    await this.assertNameFree(tree.id, name);
    const run = await this.prisma.exam_runs.create({ data: { tree_id: tree.id, name, created_by: by, updated_by: by } });
    await this.audit(run.id, 'CREATED', by, `Created "${name}" for ${tree.classes.description} ${tree.academic_year}.`);
    return this.get(run.id);
  }

  private async assertNameFree(treeId: number, name: string, exceptId?: number, db: Db = this.prisma) {
    const clash = await db.exam_runs.findFirst({
      where: { tree_id: treeId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (clash) throw new ConflictException(`This class already has a run called "${name}".`);
  }

  async update(id: number, dto: UpdateRunDto, by: string) {
    const run = await this.runOr404(id);
    const data: Prisma.exam_runsUpdateInput = { updated_by: by };
    if (dto.name !== undefined) {
      const name = dto.name.trim().replace(/\s+/g, ' ');
      if (!name) throw new BadRequestException('Give the run a name.');
      await this.assertNameFree(run.tree_id, name, id);
      data.name = name;
    }
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;
    await this.prisma.exam_runs.update({ where: { id }, data });
    await this.audit(id, 'UPDATED', by, `Changed ${Object.keys(dto).join(', ')}.`);
    return this.get(id);
  }

  async remove(id: number, by: string) {
    const run = await this.runOr404(id);
    if (run.status !== 'DRAFT') throw new ConflictException('Only a draft run can be deleted. Unpublish it first.');
    await this.prisma.exam_runs.delete({ where: { id } });
    await this.audit(id, 'DELETED', by, `Deleted "${run.name}".`);
    return { id };
  }

  /**
   * Save several rows at once. Ticking a row ticks its parents and every row
   * under it; unticking clears the row and everything under it. Marks go only on
   * the lowest ticked MARKS rows; a date needs a ticked row.
   */
  async saveRows(id: number, dto: SaveRowsDto, by: string, viewCampusId?: number) {
    await this.prisma.$transaction(async (tx) => {
      const run = await this.runOr404(id, tx);
      const tree = await this.classTreeOr404(run.tree_id, tx);
      const [nodes, values, campuses] = await Promise.all([this.loadNodes(tree.id, tx), this.loadValues(id, tx), this.classCampuses(tree.classes.id, tx)]);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const removed = hiddenIds(nodes, null);
      const campusIds = new Set(campuses.map((c) => c.id));

      const ticked = new Set(values.items.map((i) => i.node_id));
      const marks = new Map(values.items.map((i) => [i.node_id, i.max_marks]));
      const countsAs = new Map(values.items.map((i) => [i.node_id, i.counts_as ?? null]));
      const slotKey = (nodeId: number, campusId: number | null) => `${nodeId}:${campusId ?? 'all'}`;
      const slots = new Map(values.slots.map((s) => [slotKey(s.node_id, s.campus_id), s]));
      const dropNode = (nodeId: number) => {
        ticked.delete(nodeId);
        marks.delete(nodeId);
        countsAs.delete(nodeId);
        for (const k of [...slots.keys()]) if (k.startsWith(`${nodeId}:`)) slots.delete(k);
      };

      for (const r of dto.rows) {
        if (!byId.has(r.node_id)) throw new BadRequestException(`Row #${r.node_id} is not in this class's subject tree.`);
        if (removed.has(r.node_id)) throw new BadRequestException(`${byId.get(r.node_id)!.name} has been removed from this class's subjects.`);
      }

      // 1. Ticks, in the order sent.
      for (const r of dto.rows) {
        if (r.ticked === true && !ticked.has(r.node_id)) {
          for (const a of ancestorIds(nodes, r.node_id)) if (!ticked.has(a)) ticked.add(a);
          ticked.add(r.node_id);
          for (const d of descendantIds(nodes, r.node_id)) if (!removed.has(d)) ticked.add(d);
        } else if (r.ticked === false) {
          for (const d of [r.node_id, ...descendantIds(nodes, r.node_id)]) if (!removed.has(d)) dropNode(d);
        }
      }

      // 2. Marks, checked against the ticks.
      const after = () => buildRun(nodes, [...ticked].map((n) => ({ node_id: n, max_marks: marks.get(n) ?? null })), [], null);
      const editable = new Set(after().rows.filter((x) => x.marks_editable).map((x) => x.node_id));
      for (const r of dto.rows) {
        if (r.max_marks === undefined) continue;
        if (r.max_marks === null) {
          marks.set(r.node_id, null);
          continue;
        }
        const n = byId.get(r.node_id)!;
        if (!ticked.has(n.id)) throw new BadRequestException(`Tick ${n.name} before giving it marks.`);
        if (n.grading_kind !== 'MARKS') throw new BadRequestException(`${n.name} is graded, not marked.`);
        if (!editable.has(n.id)) throw new BadRequestException(`${n.name}'s marks are the sum of its ticked parts. Enter marks on the parts.`);
        marks.set(n.id, r.max_marks);
      }

      // 2b. Counts as (TAFSD-780): only on a marked part with a ticked parent.
      for (const r of dto.rows) {
        if (r.counts_as === undefined) continue;
        if (r.counts_as === null) {
          countsAs.set(r.node_id, null);
          continue;
        }
        const n = byId.get(r.node_id)!;
        if (!ticked.has(n.id)) throw new BadRequestException(`Tick ${n.name} before setting what it counts as.`);
        if (n.grading_kind !== 'MARKS') throw new BadRequestException(`${n.name} is graded, not marked.`);
        if (!editable.has(n.id)) throw new BadRequestException(`${n.name} adds up its parts. Set Counts as on the parts.`);
        if (n.parent_id == null || !ticked.has(n.parent_id)) throw new BadRequestException(`${n.name} is a whole subject, so it has nothing to count towards.`);
        countsAs.set(n.id, r.counts_as);
      }

      // 3. Dates.
      for (const r of dto.rows) {
        if (!r.slot) continue;
        const n = byId.get(r.node_id)!;
        const campusId = r.slot.campus_id ?? null;
        if (campusId != null) {
          if (!campusIds.has(campusId)) throw new BadRequestException('That campus does not run this class.');
          if (hiddenIds(nodes, campusId).has(n.id)) throw new BadRequestException(`${n.name} is not offered at that campus.`);
        }
        if (r.slot.paper_date === null) {
          slots.delete(slotKey(n.id, campusId));
          continue;
        }
        if (!ticked.has(n.id)) throw new BadRequestException(`Tick ${n.name} before giving it a date.`);
        if (!isDate(r.slot.paper_date)) throw new BadRequestException(`${r.slot.paper_date} is not a date.`);
        const start = r.slot.start_time ?? null;
        const end = r.slot.end_time ?? null;
        const err = slotTimeError(start, end);
        if (err) throw new BadRequestException(`${n.name}: ${err}`);
        slots.set(slotKey(n.id, campusId), { node_id: n.id, campus_id: campusId, paper_date: r.slot.paper_date, start_time: start, end_time: end });
      }

      // 4. Tidy: marks only where they can be typed, dates only on ticked rows.
      //    Rows removed from the tree keep what they had, in case they come back.
      const finalEditable = new Set(after().rows.filter((x) => x.marks_editable).map((x) => x.node_id));
      for (const n of [...marks.keys()]) {
        if (removed.has(n)) continue;
        if (!finalEditable.has(n)) marks.set(n, null);
      }
      for (const n of [...countsAs.keys()]) {
        if (removed.has(n)) continue;
        const node = byId.get(n);
        if (!finalEditable.has(n) || node?.parent_id == null || !ticked.has(node.parent_id)) countsAs.set(n, null);
      }
      for (const [k, s] of [...slots.entries()]) {
        if (!removed.has(s.node_id) && !ticked.has(s.node_id)) slots.delete(k);
      }

      await tx.exam_run_slots.deleteMany({ where: { run_id: id } });
      await tx.exam_run_items.deleteMany({ where: { run_id: id } });
      if (ticked.size) {
        await tx.exam_run_items.createMany({
          data: [...ticked].map((nodeId) => ({
            run_id: id,
            node_id: nodeId,
            max_marks: marks.get(nodeId) ?? null,
            counts_as: countsAs.get(nodeId) ?? null,
          })),
        });
      }
      if (slots.size) {
        await tx.exam_run_slots.createMany({
          data: [...slots.values()].map((s) => ({
            run_id: id,
            node_id: s.node_id,
            campus_id: s.campus_id,
            paper_date: new Date(`${s.paper_date}T00:00:00Z`),
            start_time: s.start_time,
            end_time: s.end_time,
          })),
        });
      }
      await tx.exam_runs.update({ where: { id }, data: { updated_by: by } });
    }, RUN_TX);
    await this.audit(id, 'ROWS_SAVED', by, `Saved ${dto.rows.length} row(s).`);
    return this.get(id, viewCampusId);
  }

  // ------------------------------------------------------------ publish/check

  async check(id: number) {
    const run = await this.runOr404(id);
    const tree = await this.classTreeOr404(run.tree_id);
    const [nodes, values, campuses] = await Promise.all([this.loadNodes(tree.id), this.loadValues(id), this.classCampuses(tree.classes.id)]);
    const closed = await this.closedDays(campuses.map((c) => c.id), tree.classes.id, values.slots.map((s) => s.paper_date));
    return checkRun(nodes, values.items, values.slots, campuses, closed);
  }

  async publish(id: number, by: string) {
    const run = await this.runOr404(id);
    const result = await this.check(id);
    if (result.blocked.length) throw new BadRequestException(result.blocked.join(' '));
    if (run.status !== 'PUBLISHED') {
      await this.prisma.exam_runs.update({ where: { id }, data: { status: 'PUBLISHED', published_at: new Date(), published_by: by, updated_by: by } });
      await this.audit(id, 'PUBLISHED', by, `Published "${run.name}" with ${result.warnings.length} warning(s).`);
    }
    return { ...(await this.get(id)), warnings: result.warnings };
  }

  async unpublish(id: number, by: string) {
    const run = await this.runOr404(id);
    if (run.status === 'DRAFT') return this.get(id);
    await this.prisma.exam_runs.update({ where: { id }, data: { status: 'DRAFT', published_at: null, published_by: null, updated_by: by } });
    await this.audit(id, 'UNPUBLISHED', by, `Unpublished "${run.name}".`);
    return this.get(id);
  }

  // --------------------------------------------------------------------- copy

  /**
   * Copy the run's name, ticks, marks and dates into other classes' trees for the
   * same year, matching rows by name path. Each copy is a separate Draft run. A
   * class that already has a run with this name is skipped.
   */
  async copy(id: number, dto: CopyRunDto, by: string) {
    const run = await this.runOr404(id);
    const tree = await this.classTreeOr404(run.tree_id);
    const [srcNodes, values] = await Promise.all([this.loadNodes(tree.id), this.loadValues(id)]);
    const srcHidden = hiddenIds(srcNodes, null);
    const srcTicked = values.items.filter((i) => !srcHidden.has(i.node_id));
    const results: {
      tree_id: number;
      class: string;
      status: 'CREATED' | 'SKIPPED';
      reason?: string;
      run_id?: number;
      matched: number;
      unmatched: string[];
    }[] = [];

    for (const targetId of [...new Set(dto.tree_ids)]) {
      if (targetId === tree.id) continue;
      const target = await this.prisma.subject_trees.findUnique({
        where: { id: targetId },
        include: { classes: { select: { id: true, description: true } } },
      });
      if (!target || target.kind !== 'CLASS' || !target.classes) {
        results.push({ tree_id: targetId, class: `tree #${targetId}`, status: 'SKIPPED', reason: 'Not a class subject tree.', matched: 0, unmatched: [] });
        continue;
      }
      const label = target.classes.description;
      if (target.academic_year !== tree.academic_year) {
        results.push({ tree_id: targetId, class: label, status: 'SKIPPED', reason: `Its subjects are for ${target.academic_year}.`, matched: 0, unmatched: [] });
        continue;
      }
      const clash = await this.prisma.exam_runs.findFirst({ where: { tree_id: targetId, name: { equals: run.name, mode: 'insensitive' } }, select: { id: true } });
      if (clash) {
        results.push({ tree_id: targetId, class: label, status: 'SKIPPED', reason: `It already has "${run.name}".`, run_id: clash.id, matched: 0, unmatched: [] });
        continue;
      }
      const [dstNodes, dstCampuses] = await Promise.all([this.loadNodes(targetId), this.classCampuses(target.classes.id)]);
      const { matched, unmatched } = matchByPath(srcNodes, dstNodes, srcTicked.map((i) => i.node_id));
      const dstById = new Map(dstNodes.map((n) => [n.id, n]));
      const tickedDst = new Set<number>();
      for (const t of matched.values()) {
        tickedDst.add(t);
        for (const a of ancestorIds(dstNodes, t)) tickedDst.add(a);
      }
      const marksDst = new Map<number, number | null>();
      const countsAsDst = new Map<number, number | null>();
      for (const i of srcTicked) {
        const t = matched.get(i.node_id);
        if (t != null) {
          marksDst.set(t, i.max_marks);
          countsAsDst.set(t, i.counts_as ?? null);
        }
      }
      const editable = new Set(
        buildRun(dstNodes, [...tickedDst].map((n) => ({ node_id: n, max_marks: null })), [], null).rows.filter((r) => r.marks_editable).map((r) => r.node_id),
      );
      const dstCampusIds = new Set(dstCampuses.map((c) => c.id));
      const slotRows = values.slots
        .map((s) => ({ s, t: matched.get(s.node_id) }))
        .filter(({ s, t }) => t != null && (s.campus_id == null || (dstCampusIds.has(s.campus_id) && !dstById.get(t)!.excluded_campus_ids.includes(s.campus_id))));

      const created = await this.prisma.$transaction(async (tx) => {
        const r = await tx.exam_runs.create({ data: { tree_id: targetId, name: run.name, notes: run.notes, copied_from_run_id: run.id, created_by: by, updated_by: by } });
        if (tickedDst.size) {
          await tx.exam_run_items.createMany({
            data: [...tickedDst].map((n) => {
              const parent = dstById.get(n)?.parent_id;
              const canCount = editable.has(n) && parent != null && tickedDst.has(parent);
              return {
                run_id: r.id,
                node_id: n,
                max_marks: editable.has(n) ? (marksDst.get(n) ?? null) : null,
                counts_as: canCount ? (countsAsDst.get(n) ?? null) : null,
              };
            }),
          });
        }
        if (slotRows.length) {
          await tx.exam_run_slots.createMany({
            data: slotRows.map(({ s, t }) => ({
              run_id: r.id,
              node_id: t!,
              campus_id: s.campus_id,
              paper_date: new Date(`${s.paper_date}T00:00:00Z`),
              start_time: s.start_time,
              end_time: s.end_time,
            })),
          });
        }
        return r;
      }, RUN_TX);
      results.push({ tree_id: targetId, class: label, status: 'CREATED', run_id: created.id, matched: matched.size, unmatched });
      await this.audit(created.id, 'COPIED', by, `Copied from run #${run.id} (${tree.classes.description}): ${matched.size} row(s) matched, ${unmatched.length} not.`);
    }
    return { source_run_id: id, results };
  }

  // --------------------------------------------------------- SOE import (768)

  /**
   * TAFSD-768: what importing the year's SOE schedules would create. One Draft run
   * per class and schedule title, built from the schedule's papers. Nothing is
   * written. scheduleIds: only these schedules (default: all of the year's).
   */
  async soeImportPlan(year?: string, scheduleIds?: number[], fill = false) {
    const academicYear = year && ACADEMIC_YEAR.test(year) ? year : currentAcademicYear();
    const schedules = await this.prisma.exam_schedules.findMany({
      where: { academic_year: academicYear, ...(scheduleIds ? { id: { in: scheduleIds } } : {}) },
      include: {
        exam_schedule_campuses: { include: { campuses: { select: { id: true, campus_name: true } } } },
        exam_schedule_classes: { include: { classes: { select: { id: true, description: true } } } },
        exam_schedule_papers: { orderBy: [{ paper_date: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }] },
      },
      orderBy: { id: 'asc' },
    });
    const classIds = [...new Set(schedules.flatMap((s) => s.exam_schedule_classes.map((c) => c.class_id)))];
    const trees = await this.prisma.subject_trees.findMany({
      where: { academic_year: academicYear, kind: 'CLASS', class_id: { in: classIds } },
      select: { id: true, class_id: true, exam_runs: { select: { id: true, name: true, status: true } } },
    });
    const treeOf = new Map(trees.map((t) => [t.class_id!, t]));
    const runName = (title: string) => title.trim().replace(/\s+/g, ' ').slice(0, 150);

    // One group per class and title; several schedules with the same title for a
    // class (one per campus) feed the same run.
    type Group = { key: string; classId: number; className: string; name: string; scheduleIds: number[]; papersByCampus: Map<number, SoePaper[]>; campusNames: Map<number, string> };
    const groups = new Map<string, Group>();
    for (const s of schedules) {
      for (const sc of s.exam_schedule_classes) {
        const name = runName(s.title);
        const key = `${sc.class_id}|${name.toUpperCase()}`;
        const g: Group = groups.get(key) ?? { key, classId: sc.class_id, className: sc.classes.description, name, scheduleIds: [], papersByCampus: new Map(), campusNames: new Map() };
        g.scheduleIds.push(s.id);
        const papers: SoePaper[] = s.exam_schedule_papers
          .filter((p) => p.class_id === sc.class_id)
          .map((p) => ({ id: p.id, subject: p.subject, code: p.code, paper_date: ymd(p.paper_date), time_text: p.time_text }));
        for (const c of s.exam_schedule_campuses) {
          g.papersByCampus.set(c.campus_id, [...(g.papersByCampus.get(c.campus_id) ?? []), ...papers]);
          g.campusNames.set(c.campus_id, c.campuses.campus_name);
        }
        groups.set(key, g);
      }
    }

    const catalogue: CatalogueSubject[] = fill
      ? await this.prisma.subjects.findMany({ where: { is_active: true }, select: { id: true, name: true, code: true } })
      : [];
    const classes: SoeImportClass[] = [];
    for (const g of groups.values()) {
      const tree = treeOf.get(g.classId);
      const base = { class_id: g.classId, class: g.className, name: g.name, schedule_ids: g.scheduleIds, tree_id: tree?.id ?? null };
      if (!tree) {
        classes.push({ ...base, status: 'NO_TREE', reason: `${g.className} has no subjects set up for ${academicYear}.` });
        continue;
      }
      const existing = tree.exam_runs.find((r) => r.name.toUpperCase() === g.name.toUpperCase());
      const [treeNodes, campuses] = await Promise.all([this.loadNodes(tree.id), this.classCampuses(g.classId)]);
      const classCampusIds = campuses.map((c) => c.id);
      const papersByCampus = new Map([...g.papersByCampus].filter(([c]) => classCampusIds.includes(c)));
      const ignoredCampuses = [...g.papersByCampus.keys()].filter((c) => !classCampusIds.includes(c)).map((c) => g.campusNames.get(c)!);
      // TAFSD-768: with fill on, the subjects and parts the SOE shows are missing (proposeFill).
      const allPapers = [...new Map([...papersByCampus.values()].flat().map((p) => [p.id, p])).values()];
      const fillRows: FillRow[] = fill && !existing ? proposeFill(treeNodes, allPapers, catalogue) : [];
      const nodes = [...treeNodes, ...fillRows.map((r) => fillNode(r, treeNodes.length))];
      const plan = planClass(nodes, papersByCampus, classCampusIds);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const pathOf = (id: number) => {
        const names: string[] = [];
        let n = byId.get(id);
        while (n) {
          names.unshift(n.name);
          n = n.parent_id != null ? byId.get(n.parent_id) : undefined;
        }
        return names.join(' › ');
      };
      const campusName = new Map(campuses.map((c) => [c.id, c.name]));
      classes.push({
        ...base,
        status: existing ? 'EXISTS' : plan.papers.length === 0 ? 'NO_PAPERS' : plan.ticked.length === 0 ? 'NOTHING_MATCHED' : 'READY',
        reason: existing
          ? `${g.className} already has "${existing.name}".`
          : plan.papers.length === 0
            ? 'The schedule has no papers for this class.'
            : plan.ticked.length === 0
              ? `None of its papers match a row in ${g.className}'s subjects.`
              : undefined,
        existing_run_id: existing?.id ?? null,
        campuses: [...papersByCampus.keys()].map((c) => campusName.get(c) ?? `#${c}`),
        ignored_campuses: ignoredCampuses,
        ticked_count: plan.ticked.length,
        papers: plan.papers.map((p) => ({
          subject: p.paper.subject,
          paper_date: p.paper.paper_date,
          time_text: p.paper.time_text,
          rows: p.matches.map((m) => ({ node_id: m.node_id, label: pathOf(m.node_id), part: m.part_label })),
          unmatched: p.unmatched,
        })),
        dates: plan.slots
          .map((s) => ({ label: pathOf(s.node_id), campus: s.campus_id == null ? null : (campusName.get(s.campus_id) ?? `#${s.campus_id}`), paper_date: s.paper_date, start_time: s.start_time, end_time: s.end_time }))
          .sort((a, b) => a.paper_date.localeCompare(b.paper_date) || a.label.localeCompare(b.label)),
        undated: plan.undated.map((u) => ({ label: pathOf(u.node_id), reason: u.reason })),
        fill: fillRows.map((r) => ({ kind: r.kind, label: pathOf(r.id), paper_code: r.paper_code ?? r.board_code, why: r.why })),
        fillRows,
        plan,
      });
    }

    return {
      academic_year: academicYear,
      schedules: schedules.map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        campuses: s.exam_schedule_campuses.map((c) => c.campuses.campus_name),
        classes: s.exam_schedule_classes.map((c) => c.classes.description),
        paper_count: s.exam_schedule_papers.length,
        looks_like_test: /\b(test|ignore)\b/i.test(s.title),
      })),
      classes,
    };
  }

  /** The preview, without the internal plan. */
  async soeImportPreview(year?: string, fill = false) {
    const r = await this.soeImportPlan(year, undefined, fill);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    return { ...r, classes: r.classes.map(({ plan, fillRows, ...c }) => c) };
  }

  /**
   * Create the Draft runs the preview shows as READY for the chosen schedules.
   * A class that has gained a run with the same name since is skipped.
   */
  async soeImport(dto: SoeImportDto, by: string) {
    const { academic_year, classes } = await this.soeImportPlan(dto.academic_year, dto.schedule_ids, dto.fill_subjects === true);
    const results: { class: string; name: string; status: 'CREATED' | 'SKIPPED'; reason?: string; run_id?: number | null; added_rows?: number }[] = [];
    for (const c of classes) {
      if (c.status !== 'READY' || !c.plan || c.tree_id == null) {
        results.push({ class: c.class, name: c.name, status: 'SKIPPED', reason: c.reason, run_id: c.existing_run_id ?? null });
        continue;
      }
      const plan = c.plan;
      const treeId = c.tree_id;
      const fillRows = c.fillRows ?? [];
      const note = `Imported from SOE schedule${c.schedule_ids.length > 1 ? 's' : ''} #${c.schedule_ids.join(', #')}.`;
      try {
        const run = await this.prisma.$transaction(async (tx) => {
          await this.assertNameFree(treeId, c.name, undefined, tx);
          // Subject rows first (parents before parts), then the run on the real ids.
          const real = new Map<number, number>();
          const idOf = (id: number) => (id < 0 ? real.get(id)! : id);
          for (const f of fillRows) {
            const parentId = f.parent_id == null ? null : idOf(f.parent_id);
            const last = await tx.subject_tree_nodes.aggregate({ where: { tree_id: treeId, parent_id: parentId }, _max: { sort_order: true } });
            const n = await tx.subject_tree_nodes.create({
              data: {
                tree_id: treeId,
                parent_id: parentId,
                subject_id: f.subject_id,
                paper_name: f.subject_id ? null : f.name,
                paper_code: f.paper_code,
                sort_order: (last._max.sort_order ?? 0) + 1,
                ...(f.board_code ? { codes: { create: [{ board: 'Cambridge', code: f.board_code }] } } : {}),
              },
            });
            real.set(f.id, n.id);
          }
          const r = await tx.exam_runs.create({ data: { tree_id: treeId, name: c.name, notes: note, created_by: by, updated_by: by } });
          if (plan.ticked.length) {
            await tx.exam_run_items.createMany({ data: plan.ticked.map((n) => ({ run_id: r.id, node_id: idOf(n), max_marks: null })) });
          }
          if (plan.slots.length) {
            await tx.exam_run_slots.createMany({
              data: plan.slots.map((s) => ({
                run_id: r.id,
                node_id: idOf(s.node_id),
                campus_id: s.campus_id,
                paper_date: new Date(`${s.paper_date}T00:00:00Z`),
                start_time: s.start_time,
                end_time: s.end_time,
              })),
            });
          }
          return r;
        }, RUN_TX);
        const unmatched = (c.papers ?? []).reduce((n, p) => n + p.unmatched.length, 0);
        await this.audit(
          run.id,
          'IMPORTED',
          by,
          `${note} ${c.class} ${academic_year}: ${plan.ticked.length} row(s) ticked, ${plan.slots.length} date(s), ${plan.undated.length} left undated, ${unmatched} paper part(s) not matched.`,
        );
        if (fillRows.length) {
          await this.auditLogs.log({
            entity_type: 'SUBJECT_TREE',
            entity_id: String(treeId),
            action: 'NODES_ADDED_FROM_SOE',
            changed_by: by || 'system',
            note: `Added from the SOE for exam run #${run.id}: ${(c.fill ?? []).map((f) => f.label + (f.paper_code ? ` (${f.paper_code})` : '')).join('; ')}.`,
            section: 'Subjects',
          });
        }
        results.push({ class: c.class, name: c.name, status: 'CREATED', run_id: run.id, added_rows: fillRows.length });
      } catch (e) {
        if (!(e instanceof ConflictException)) throw e;
        results.push({ class: c.class, name: c.name, status: 'SKIPPED', reason: e.message });
      }
    }
    return { academic_year, results };
  }

  // ---------------------------------------------------------------- timetable

  /** The run's papers by date, one block per campus that runs the class. */
  async timetable(id: number) {
    const run = await this.runOr404(id);
    const tree = await this.classTreeOr404(run.tree_id);
    const [nodes, values, campuses] = await Promise.all([this.loadNodes(tree.id), this.loadValues(id), this.classCampuses(tree.classes.id)]);
    const blocks = (campuses.length ? campuses : [null]).map((c) => ({
      campus: c,
      papers: papersFor(nodes, values.items, values.slots, c?.id ?? null),
    }));
    return {
      run: { id: run.id, name: run.name, status: run.status, published_at: run.published_at },
      tree: { id: tree.id, academic_year: tree.academic_year, class: tree.classes },
      grand_total: buildRun(nodes, values.items, values.slots, null).grand_total,
      blocks,
    };
  }

  private async audit(id: number, action: string, by: string, note: string) {
    await this.auditLogs.log({
      entity_type: 'EXAM_RUN',
      entity_id: String(id),
      action,
      changed_by: by || 'system',
      note,
      section: 'Exams',
    });
  }
}
