import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SubjectTreeKind } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { currentAcademicYear, deriveAcademicYear } from '../../common/utils/academic-labels';
import {
  ACADEMIC_YEAR,
  ChoiceSpan,
  FIELD_COLUMNS,
  NodeField,
  OfferNode,
  dayKey,
  isNodeField,
  liveIds,
  nest,
  offeredNodeIds,
  studentNodeIds,
  studentWarnings,
  subtreeIds,
  treeOrder,
  weightWarnings,
  withMissingAncestors,
  wouldCycle,
} from './subject-tree.logic';
import { isElective } from './student-subjects.logic';
import {
  AddFromSisterDto,
  CopyYearDto,
  CreateNodeDto,
  CreateTreeDto,
  MoveNodeDto,
  NodeCodeDto,
  NodeSettingsDto,
  OptionGroupDto,
  SetChoiceDto,
  UpdateTreeDto,
} from './subject-trees.dto';

type Tx = Prisma.TransactionClient;

type MatchRow = {
  id: number;
  parent_id: number | null;
  subject_id: number | null;
  paper_name: string | null;
  template_node_id: number | null;
  is_removed: boolean;
  sort_order: number;
  overridden_fields: string[];
};
type TreeRows = { kind: SubjectTreeKind; rows: MatchRow[] };
type SpreadTarget = { id: number; kind: SubjectTreeKind; label: string };

/** TAFSD-783: one other class's subjects and papers that this class lacks. */
export type MissingFromSister = {
  tree_id: number;
  class: { id: number; description: string } | null;
  items: {
    source_node_id: number;
    parent_source_node_id: number | null;
    label: string;
    parent_label: string | null;
    codes: string[];
    kind: 'subject' | 'part';
    removed_here: boolean;
  }[];
};

/** The settings without the list of other classes. */
function withoutAlso<T extends { also_tree_ids?: number[] }>(dto: T): T {
  const out = { ...dto };
  delete out.also_tree_ids;
  return out;
}

/**
 * Building or changing a tree writes one row per node, and a template change
 * writes into every linked class tree too. Each write is a round trip to the
 * production database, so Prisma's 5-second default ran out part-way through
 * building the first class tree (P2028, 2026-12-14).
 */
const TREE_TX = { maxWait: 10_000, timeout: 60_000 };

const NODE_INCLUDE = {
  codes: { orderBy: { board: 'asc' } },
  campus_exclusions: { select: { campus_id: true } },
  subjects: { select: { id: true, name: true, subject_type: true, is_active: true } },
} satisfies Prisma.subject_tree_nodesInclude;

type NodeRow = Prisma.subject_tree_nodesGetPayload<{ include: typeof NODE_INCLUDE }>;

/** Scalar settings copied from a template node onto a class node, keyed by setting. */
const SCALAR_FIELDS = Object.keys(FIELD_COLUMNS) as (keyof typeof FIELD_COLUMNS)[];

/** DTO key → setting it changes. */
const DTO_FIELD: Record<string, NodeField> = {
  paper_name: 'name',
  sor_label: 'sor_label',
  sort_order: 'sort_order',
  children_on_sor: 'children_on_sor',
  weight: 'weight',
  counts_toward_parent: 'counts_toward_parent',
  counts_toward_total: 'counts_toward_total',
  grading_kind: 'grading_kind',
  is_compulsory: 'is_compulsory',
  option_group_id: 'option_group',
  short_code: 'short_code',
  paper_code: 'paper_code',
  is_taught: 'is_taught',
  codes: 'codes',
  excluded_campus_ids: 'campuses',
  parent_id: 'parent',
};

const BOARD_ORDER = (a: { board: string }, b: { board: string }) => a.board.localeCompare(b.board);

/**
 * TAFSD-736: subject trees. A segment template and one tree per class, per
 * academic year; a class tree inherits its template node by node (see
 * subject-tree.logic.ts), plus the electives each student takes, with dates.
 */
@Injectable()
export class SubjectTreesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope?: ScopeService,
  ) {}

  // ---------------------------------------------------------------- views

  private nodeView(n: NodeRow) {
    const name = n.subjects?.name ?? n.paper_name ?? '';
    return {
      id: n.id,
      tree_id: n.tree_id,
      parent_id: n.parent_id,
      subject_id: n.subject_id,
      subject_type: n.subjects?.subject_type ?? null,
      subject_active: n.subjects?.is_active ?? null,
      paper_name: n.paper_name,
      name,
      label: n.sor_label?.trim() || name,
      sor_label: n.sor_label,
      sort_order: n.sort_order,
      children_on_sor: n.children_on_sor,
      weight: n.weight == null ? null : Number(n.weight),
      counts_toward_parent: n.counts_toward_parent,
      counts_toward_total: n.counts_toward_total,
      grading_kind: n.grading_kind,
      is_compulsory: n.is_compulsory,
      option_group_id: n.option_group_id,
      short_code: n.short_code,
      paper_code: n.paper_code,
      is_taught: n.is_taught,
      template_node_id: n.template_node_id,
      overridden_fields: n.overridden_fields,
      is_removed: n.is_removed,
      codes: [...n.codes].sort(BOARD_ORDER).map((c) => ({ board: c.board, code: c.code })),
      excluded_campus_ids: n.campus_exclusions.map((e) => e.campus_id).sort((a, b) => a - b),
    };
  }

  private async loadNodes(treeId: number, tx: Tx | PrismaService = this.prisma) {
    const rows = await tx.subject_tree_nodes.findMany({
      where: { tree_id: treeId },
      include: NODE_INCLUDE,
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => this.nodeView(r));
  }

  private async treeOr404(id: number, tx: Tx | PrismaService = this.prisma) {
    const tree = await tx.subject_trees.findUnique({
      where: { id },
      include: {
        segments: { select: { id: true, name: true, code: true } },
        classes: { select: { id: true, description: true, class_code: true, segment_id: true, academic_system: true } },
        template: { select: { id: true, academic_year: true, segment_id: true } },
      },
    });
    if (!tree) throw new NotFoundException('Subject tree not found');
    return tree;
  }

  /** Every segment and class, with the trees they have for a year. */
  async overview(year?: string) {
    const academicYear = year && ACADEMIC_YEAR.test(year) ? year : currentAcademicYear();
    const [segments, classes, trees, years] = await Promise.all([
      this.prisma.segments.findMany({ orderBy: [{ display_order: 'asc' }, { id: 'asc' }] }),
      this.prisma.classes.findMany({ orderBy: [{ id: 'asc' }], select: { id: true, description: true, class_code: true, segment_id: true, academic_system: true } }),
      this.prisma.subject_trees.findMany({
        where: { academic_year: academicYear },
        select: {
          id: true, kind: true, segment_id: true, class_id: true, template_id: true,
          nodes: { select: { is_removed: true, overridden_fields: true, template_node_id: true } },
        },
      }),
      this.prisma.subject_trees.findMany({ distinct: ['academic_year'], select: { academic_year: true } }),
    ]);
    const summary = (t: (typeof trees)[number]) => ({
      id: t.id,
      template_id: t.template_id,
      node_count: t.nodes.filter((n) => !n.is_removed).length,
      removed_count: t.nodes.filter((n) => n.is_removed).length,
      overridden_count: t.nodes.filter((n) => n.overridden_fields.length > 0).length,
      own_count: t.kind === 'CLASS' && t.template_id ? t.nodes.filter((n) => n.template_node_id == null).length : 0,
    });
    const allYears = new Set([academicYear, currentAcademicYear(), ...years.map((y) => y.academic_year)]);
    return {
      academic_year: academicYear,
      years: [...allYears].sort(),
      segments: segments.map((s) => {
        const tpl = trees.find((t) => t.kind === 'TEMPLATE' && t.segment_id === s.id);
        return {
          id: s.id,
          name: s.name,
          code: s.code,
          template: tpl ? summary(tpl) : null,
          classes: classes
            .filter((c) => c.segment_id === s.id)
            .map((c) => {
              const t = trees.find((x) => x.kind === 'CLASS' && x.class_id === c.id);
              return { ...c, tree: t ? summary(t) : null };
            }),
        };
      }),
      unsegmented_classes: classes
        .filter((c) => c.segment_id == null)
        .map((c) => {
          const t = trees.find((x) => x.kind === 'CLASS' && x.class_id === c.id);
          return { ...c, tree: t ? summary(t) : null };
        }),
    };
  }

  /** One tree: its nodes (flat and nested), option groups and warnings. */
  async getTree(id: number) {
    const tree = await this.treeOr404(id);
    const [nodes, groups, campuses, classTrees, choiceCounts] = await Promise.all([
      this.loadNodes(id),
      this.prisma.subject_option_groups.findMany({ where: { tree_id: id }, orderBy: { id: 'asc' } }),
      this.prisma.campuses.findMany({ select: { id: true, campus_name: true, campus_code: true }, orderBy: { id: 'asc' } }),
      tree.kind === 'TEMPLATE'
        ? this.prisma.subject_trees.findMany({
            where: { template_id: id },
            select: { id: true, classes: { select: { id: true, description: true } } },
            orderBy: { class_id: 'asc' },
          })
        : Promise.resolve([]),
      this.prisma.student_subject_choices.groupBy({
        by: ['node_id'],
        where: { subject_tree_nodes: { tree_id: id }, ends_on: null },
        _count: { _all: true },
      }),
    ]);
    const templateNodes = tree.template_id ? await this.loadNodes(tree.template_id) : [];
    const otherClasses: { id: number; classes: { id: number; description: string; class_code: string | null } | null }[] =
      tree.kind === 'CLASS' && tree.classes?.segment_id != null
      ? await this.prisma.subject_trees.findMany({
          where: { academic_year: tree.academic_year, kind: 'CLASS', id: { not: id }, classes: { segment_id: tree.classes.segment_id } },
          select: { id: true, classes: { select: { id: true, description: true, class_code: true } } },
          orderBy: { class_id: 'asc' },
        })
      : [];
    const takers = new Map(choiceCounts.map((c) => [c.node_id, c._count._all]));
    const withCounts = nodes.map((n) => ({ ...n, open_choices: takers.get(n.id) ?? 0 }));
    return {
      tree: {
        id: tree.id,
        academic_year: tree.academic_year,
        kind: tree.kind,
        segment: tree.segments,
        class: tree.classes,
        template_id: tree.template_id,
        copied_from_id: tree.copied_from_id,
        min_subjects: tree.min_subjects,
        max_subjects: tree.max_subjects,
        notes: tree.notes,
        updated_at: tree.updated_at,
      },
      nodes: withCounts,
      nested: nest(withCounts),
      option_groups: groups.map((g) => ({ id: g.id, name: g.name, pick_count: g.pick_count, template_group_id: g.template_group_id })),
      template_nodes: templateNodes,
      class_trees: classTrees.map((t) => ({ id: t.id, class: t.classes })),
      /** Other classes of the same segment and year that a change can also go to. */
      other_classes: otherClasses.map((t) => ({ tree_id: t.id, class: t.classes })),
      campuses,
      warnings: weightWarnings(
        nodes.map((n) => ({ id: n.id, parent_id: n.parent_id, sort_order: n.sort_order, is_removed: n.is_removed, weight: n.weight, counts_toward_parent: n.counts_toward_parent, label: n.label })),
      ),
    };
  }

  // ---------------------------------------------------------------- trees

  async createTree(dto: CreateTreeDto, by: string) {
    const startFrom = dto.start_from ?? (dto.kind === 'CLASS' ? 'TEMPLATE' : 'EMPTY');
    if (startFrom === 'COPY' && !dto.copy_from_tree_id) {
      throw new BadRequestException('Choose the tree to copy.');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      let segmentId: number | null = null;
      let classId: number | null = null;
      let templateId: number | null = null;
      if (dto.kind === 'TEMPLATE') {
        if (!dto.segment_id) throw new BadRequestException('A template needs a segment.');
        const seg = await tx.segments.findUnique({ where: { id: dto.segment_id } });
        if (!seg) throw new NotFoundException('Segment not found');
        segmentId = seg.id;
        await this.assertNoTree(tx, dto.academic_year, 'TEMPLATE', segmentId);
      } else {
        if (!dto.class_id) throw new BadRequestException('A class tree needs a class.');
        const cls = await tx.classes.findUnique({ where: { id: dto.class_id } });
        if (!cls) throw new NotFoundException('Class not found');
        classId = cls.id;
        await this.assertNoTree(tx, dto.academic_year, 'CLASS', classId);
        if (startFrom === 'TEMPLATE') {
          if (cls.segment_id == null) throw new BadRequestException(`${cls.description} has no segment, so there is no template to start from. Start empty instead.`);
          const tpl = await tx.subject_trees.findFirst({ where: { academic_year: dto.academic_year, kind: 'TEMPLATE', segment_id: cls.segment_id } });
          if (!tpl) throw new BadRequestException(`The ${dto.academic_year} template for this class's segment does not exist yet. Build it first, or start empty.`);
          templateId = tpl.id;
        }
      }
      let copySource: { id: number; kind: SubjectTreeKind } | null = null;
      if (startFrom === 'COPY') {
        const src = await tx.subject_trees.findUnique({ where: { id: dto.copy_from_tree_id! } });
        if (!src) throw new NotFoundException('The tree to copy was not found');
        copySource = src;
      }
      const tree = await tx.subject_trees.create({
        data: {
          academic_year: dto.academic_year,
          kind: dto.kind,
          segment_id: segmentId,
          class_id: classId,
          template_id: templateId,
          copied_from_id: copySource?.id ?? null,
          created_by: by,
        },
      });
      if (templateId) {
        await this.copyNodes(tx, templateId, tree.id, { linkToSource: true });
      } else if (copySource) {
        const src = await tx.subject_trees.findUniqueOrThrow({ where: { id: copySource.id } });
        await tx.subject_trees.update({ where: { id: tree.id }, data: { min_subjects: src.min_subjects, max_subjects: src.max_subjects, notes: src.notes } });
        await this.copyNodes(tx, copySource.id, tree.id, { linkToSource: false });
      }
      return tree;
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', result.id, 'CREATED', by, `Created the ${result.academic_year} ${result.kind === 'TEMPLATE' ? 'template' : 'class tree'} (start: ${startFrom.toLowerCase()}).`);
    return this.getTree(result.id);
  }

  private async assertNoTree(tx: Tx, year: string, kind: SubjectTreeKind, ownerId: number) {
    const existing = await tx.subject_trees.findFirst({
      where: { academic_year: year, kind, ...(kind === 'TEMPLATE' ? { segment_id: ownerId } : { class_id: ownerId }) },
      select: { id: true },
    });
    if (existing) throw new ConflictException(`A ${year} ${kind === 'TEMPLATE' ? 'template' : 'tree'} already exists for it (#${existing.id}).`);
  }

  /**
   * Copies every node, group, code and campus exclusion of one tree into another.
   * linkToSource: the new nodes and groups point back at the source's (template → class tree).
   * nodeMap / groupMap: when the source's own template links must be translated
   * (copying a class tree into a new year whose template is itself a copy).
   */
  private async copyNodes(
    tx: Tx,
    sourceId: number,
    targetId: number,
    opts: { linkToSource: boolean; templateNodeMap?: Map<number, number>; templateGroupMap?: Map<number, number> },
  ) {
    const groups = await tx.subject_option_groups.findMany({ where: { tree_id: sourceId }, orderBy: { id: 'asc' } });
    const groupMap = new Map<number, number>();
    for (const g of groups) {
      const created = await tx.subject_option_groups.create({
        data: {
          tree_id: targetId,
          name: g.name,
          pick_count: g.pick_count,
          template_group_id: opts.linkToSource
            ? g.id
            : g.template_group_id != null ? opts.templateGroupMap?.get(g.template_group_id) ?? null : null,
        },
      });
      groupMap.set(g.id, created.id);
    }
    const nodes = await tx.subject_tree_nodes.findMany({ where: { tree_id: sourceId }, include: NODE_INCLUDE });
    const nodeMap = new Map<number, number>();
    // Parents before children.
    const pending = [...nodes];
    let guard = 0;
    while (pending.length && guard++ < 10_000) {
      const n = pending.shift()!;
      if (n.parent_id != null && !nodeMap.has(n.parent_id)) {
        if (!nodes.some((x) => x.id === n.parent_id)) {
          // Parent outside the tree: should not happen, place at the top.
        } else {
          pending.push(n);
          continue;
        }
      }
      const created = await tx.subject_tree_nodes.create({
        data: {
          tree_id: targetId,
          parent_id: n.parent_id != null ? nodeMap.get(n.parent_id) ?? null : null,
          subject_id: n.subject_id,
          paper_name: n.paper_name,
          sor_label: n.sor_label,
          sort_order: n.sort_order,
          children_on_sor: n.children_on_sor,
          weight: n.weight,
          counts_toward_parent: n.counts_toward_parent,
          counts_toward_total: n.counts_toward_total,
          grading_kind: n.grading_kind,
          is_compulsory: n.is_compulsory,
          option_group_id: n.option_group_id != null ? groupMap.get(n.option_group_id) ?? null : null,
          short_code: n.short_code,
          paper_code: n.paper_code,
          is_taught: n.is_taught,
          template_node_id: opts.linkToSource
            ? n.id
            : n.template_node_id != null ? opts.templateNodeMap?.get(n.template_node_id) ?? null : null,
          overridden_fields: opts.linkToSource ? [] : n.overridden_fields,
          is_removed: opts.linkToSource ? false : n.is_removed,
          codes: { create: n.codes.map((c) => ({ board: c.board, code: c.code })) },
          campus_exclusions: { create: n.campus_exclusions.map((e) => ({ campus_id: e.campus_id })) },
        },
      });
      nodeMap.set(n.id, created.id);
    }
    return { nodeMap, groupMap };
  }

  /** Starts a new year from an old one: every template, then every class tree, linked to the new templates. */
  async copyYear(dto: CopyYearDto, by: string) {
    if (dto.from_year === dto.to_year) throw new BadRequestException('Pick two different years.');
    const created = await this.prisma.$transaction(
      async (tx) => {
        const source = await tx.subject_trees.findMany({ where: { academic_year: dto.from_year }, orderBy: { id: 'asc' } });
        if (!source.length) throw new BadRequestException(`There are no ${dto.from_year} trees to copy.`);
        const existing = await tx.subject_trees.findMany({ where: { academic_year: dto.to_year } });
        const nodeMap = new Map<number, number>();
        const groupMap = new Map<number, number>();
        const templateFor = new Map<number, number>(); // old template id → new template id
        let made = 0;
        for (const t of source.filter((x) => x.kind === 'TEMPLATE')) {
          const have = existing.find((e) => e.kind === 'TEMPLATE' && e.segment_id === t.segment_id);
          if (have) continue;
          const nt = await tx.subject_trees.create({
            data: { academic_year: dto.to_year, kind: 'TEMPLATE', segment_id: t.segment_id, copied_from_id: t.id, min_subjects: t.min_subjects, max_subjects: t.max_subjects, notes: t.notes, created_by: by },
          });
          const maps = await this.copyNodes(tx, t.id, nt.id, { linkToSource: false });
          maps.nodeMap.forEach((v, k) => nodeMap.set(k, v));
          maps.groupMap.forEach((v, k) => groupMap.set(k, v));
          templateFor.set(t.id, nt.id);
          made++;
        }
        for (const t of source.filter((x) => x.kind === 'CLASS')) {
          const have = existing.find((e) => e.kind === 'CLASS' && e.class_id === t.class_id);
          if (have) continue;
          const nt = await tx.subject_trees.create({
            data: {
              academic_year: dto.to_year,
              kind: 'CLASS',
              class_id: t.class_id,
              template_id: t.template_id != null ? templateFor.get(t.template_id) ?? null : null,
              copied_from_id: t.id,
              min_subjects: t.min_subjects,
              max_subjects: t.max_subjects,
              notes: t.notes,
              created_by: by,
            },
          });
          await this.copyNodes(tx, t.id, nt.id, { linkToSource: false, templateNodeMap: nodeMap, templateGroupMap: groupMap });
          made++;
        }
        return made;
      },
      { timeout: 120_000 },
    );
    await this.audit('SUBJECT_TREE', 0, 'COPIED_YEAR', by, `Copied ${created} subject tree(s) from ${dto.from_year} to ${dto.to_year}.`);
    return { created, academic_year: dto.to_year };
  }

  async updateTree(id: number, dto: UpdateTreeDto, by: string) {
    const tree = await this.treeOr404(id);
    const min = dto.min_subjects !== undefined ? dto.min_subjects : tree.min_subjects;
    const max = dto.max_subjects !== undefined ? dto.max_subjects : tree.max_subjects;
    if (min != null && max != null && min > max) throw new BadRequestException('The minimum is above the maximum.');
    await this.prisma.subject_trees.update({
      where: { id },
      data: {
        ...(dto.min_subjects !== undefined && { min_subjects: dto.min_subjects }),
        ...(dto.max_subjects !== undefined && { max_subjects: dto.max_subjects }),
        ...(dto.notes !== undefined && { notes: dto.notes?.trim() || null }),
      },
    });
    await this.audit('SUBJECT_TREE', id, 'UPDATED', by, `Tree settings: min ${min ?? '—'}, max ${max ?? '—'}.`);
    return this.getTree(id);
  }

  async deleteTree(id: number, by: string) {
    const tree = await this.treeOr404(id);
    const [choices, linked, runs] = await Promise.all([
      this.prisma.student_subject_choices.count({ where: { subject_tree_nodes: { tree_id: id } } }),
      this.prisma.subject_trees.count({ where: { template_id: id } }),
      this.prisma.exam_runs.count({ where: { tree_id: id } }),
    ]);
    if (choices) throw new ConflictException(`${choices} student subject choice(s) use this tree. A tree with history cannot be deleted.`);
    if (runs) throw new ConflictException(`${runs} exam run(s) are built on this tree. Delete them in Exams first.`);
    if (linked) throw new ConflictException(`${linked} class tree(s) inherit from this template. Delete those first.`);
    await this.prisma.$transaction(async (tx) => {
      // Children first is handled by the cascade on parent_id; the self-references are SetNull.
      await tx.subject_tree_nodes.deleteMany({ where: { tree_id: id } });
      await tx.subject_trees.delete({ where: { id } });
    });
    await this.audit('SUBJECT_TREE', id, 'DELETED', by, `Deleted the ${tree.academic_year} ${tree.kind === 'TEMPLATE' ? `template of ${tree.segments?.name}` : `tree of ${tree.classes?.description}`}.`);
    return { id, deleted: true };
  }

  // ---------------------------------------------------------------- nodes

  private async nodeOr404(id: number, tx: Tx | PrismaService = this.prisma) {
    const node = await tx.subject_tree_nodes.findUnique({
      where: { id },
      include: { ...NODE_INCLUDE, subject_trees: { select: { id: true, kind: true, academic_year: true } } },
    });
    if (!node) throw new NotFoundException('Subject node not found');
    return node;
  }

  private async validateSettings(tx: Tx, treeId: number, nodeId: number | null, dto: NodeSettingsDto) {
    if (dto.parent_id != null) {
      const parent = await tx.subject_tree_nodes.findUnique({ where: { id: dto.parent_id }, select: { tree_id: true } });
      if (!parent || parent.tree_id !== treeId) throw new BadRequestException('The parent is not in this tree.');
      if (nodeId != null) {
        const rows = await tx.subject_tree_nodes.findMany({ where: { tree_id: treeId }, select: { id: true, parent_id: true, sort_order: true } });
        if (wouldCycle(rows, nodeId, dto.parent_id)) throw new BadRequestException('A subject cannot go inside itself.');
      }
    }
    if (dto.option_group_id != null) {
      const g = await tx.subject_option_groups.findUnique({ where: { id: dto.option_group_id }, select: { tree_id: true } });
      if (!g || g.tree_id !== treeId) throw new BadRequestException('The option group is not in this tree.');
    }
    if (dto.codes) {
      const boards = dto.codes.map((c) => c.board.trim().toLowerCase());
      if (new Set(boards).size !== boards.length) throw new BadRequestException('One code per board.');
    }
    if (dto.excluded_campus_ids?.length) {
      const n = await tx.campuses.count({ where: { id: { in: dto.excluded_campus_ids } } });
      if (n !== new Set(dto.excluded_campus_ids).size) throw new BadRequestException('Unknown campus.');
    }
  }

  private scalarData(dto: NodeSettingsDto): Prisma.subject_tree_nodesUncheckedUpdateInput {
    const d: Prisma.subject_tree_nodesUncheckedUpdateInput = {};
    const text = (v: string | null | undefined) => (v == null ? null : v.trim() || null);
    if (dto.paper_name !== undefined) d.paper_name = text(dto.paper_name);
    if (dto.sor_label !== undefined) d.sor_label = text(dto.sor_label);
    if (dto.sort_order !== undefined) d.sort_order = dto.sort_order;
    if (dto.children_on_sor !== undefined) d.children_on_sor = dto.children_on_sor;
    if (dto.weight !== undefined) d.weight = dto.weight;
    if (dto.counts_toward_parent !== undefined) d.counts_toward_parent = dto.counts_toward_parent;
    if (dto.counts_toward_total !== undefined) d.counts_toward_total = dto.counts_toward_total;
    if (dto.grading_kind !== undefined) d.grading_kind = dto.grading_kind;
    if (dto.is_compulsory !== undefined) d.is_compulsory = dto.is_compulsory;
    if (dto.option_group_id !== undefined) d.option_group_id = dto.option_group_id;
    if (dto.short_code !== undefined) d.short_code = text(dto.short_code)?.toUpperCase() ?? null;
    if (dto.paper_code !== undefined) d.paper_code = text(dto.paper_code);
    if (dto.is_taught !== undefined) d.is_taught = dto.is_taught;
    if (dto.parent_id !== undefined) d.parent_id = dto.parent_id;
    return d;
  }

  private cleanCodes(codes: NodeCodeDto[]) {
    return codes.map((c) => ({ board: c.board.trim(), code: c.code.trim() })).filter((c) => c.board && c.code);
  }

  private async writeCodes(tx: Tx, nodeId: number, codes: { board: string; code: string }[]) {
    await tx.subject_node_codes.deleteMany({ where: { node_id: nodeId } });
    if (codes.length) await tx.subject_node_codes.createMany({ data: codes.map((c) => ({ node_id: nodeId, ...c })) });
  }

  private async writeExclusions(tx: Tx, nodeId: number, campusIds: number[]) {
    await tx.subject_node_campus_exclusions.deleteMany({ where: { node_id: nodeId } });
    const ids = [...new Set(campusIds)];
    if (ids.length) await tx.subject_node_campus_exclusions.createMany({ data: ids.map((campus_id) => ({ node_id: nodeId, campus_id })) });
  }

  /** Settings the DTO actually changes on this node. */
  private changed(node: NodeRow, dto: NodeSettingsDto): NodeField[] {
    const v = this.nodeView(node);
    const out: NodeField[] = [];
    const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
    for (const [key, field] of Object.entries(DTO_FIELD)) {
      const next = (dto as Record<string, unknown>)[key];
      if (next === undefined) continue;
      let differs: boolean;
      if (key === 'codes') {
        const a = JSON.stringify(this.cleanCodes(next as NodeCodeDto[]).sort(BOARD_ORDER));
        differs = a !== JSON.stringify(v.codes);
      } else if (key === 'excluded_campus_ids') {
        differs = JSON.stringify([...new Set(next as number[])].sort((a, b) => a - b)) !== JSON.stringify(v.excluded_campus_ids);
      } else if (key === 'weight') {
        differs = !same(next == null ? null : Number(next), v.weight);
      } else if (key === 'paper_name' || key === 'sor_label' || key === 'paper_code') {
        differs = !same(typeof next === 'string' ? next.trim() || null : next, (v as Record<string, unknown>)[key]);
      } else if (key === 'short_code') {
        differs = !same(typeof next === 'string' ? next.trim().toUpperCase() || null : next, v.short_code);
      } else {
        differs = !same(next, (v as Record<string, unknown>)[key]);
      }
      if (differs) out.push(field);
    }
    return out;
  }

  async addNode(treeId: number, dto: CreateNodeDto, by: string) {
    if (dto.also_tree_ids !== undefined) return this.addNodeAcross(treeId, dto, by);
    const created = await this.prisma.$transaction(async (tx) => {
      const tree = await this.treeOr404(treeId, tx);
      const paperName = dto.paper_name?.trim() || null;
      if (dto.subject_id == null && !paperName) throw new BadRequestException('Pick a subject, or name the paper.');
      if (dto.subject_id != null) {
        const s = await tx.subjects.findUnique({ where: { id: dto.subject_id } });
        if (!s) throw new NotFoundException('Subject not found');
      }
      await this.validateSettings(tx, treeId, null, dto);
      const sortOrder = dto.sort_order ?? (await this.nextSortOrder(tx, treeId, dto.parent_id ?? null));
      const base = {
        ...(this.scalarData({ ...dto, sort_order: sortOrder }) as Prisma.subject_tree_nodesUncheckedCreateInput),
        subject_id: dto.subject_id ?? null,
        paper_name: paperName,
      };
      const node = await tx.subject_tree_nodes.create({ data: { ...base, tree_id: treeId } });
      const codes = this.cleanCodes(dto.codes ?? []);
      await this.writeCodes(tx, node.id, codes);
      await this.writeExclusions(tx, node.id, dto.excluded_campus_ids ?? []);
      if (tree.kind === 'TEMPLATE') {
        // A new template node joins every class tree built on this template.
        const classTrees = await tx.subject_trees.findMany({ where: { template_id: treeId }, select: { id: true } });
        for (const ct of classTrees) {
          const parentId = dto.parent_id != null
            ? (await tx.subject_tree_nodes.findFirst({ where: { tree_id: ct.id, template_node_id: dto.parent_id }, select: { id: true } }))?.id ?? null
            : null;
          const groupId = dto.option_group_id != null
            ? (await tx.subject_option_groups.findFirst({ where: { tree_id: ct.id, template_group_id: dto.option_group_id }, select: { id: true } }))?.id ?? null
            : null;
          const child = await tx.subject_tree_nodes.create({
            data: { ...base, tree_id: ct.id, parent_id: parentId, option_group_id: groupId, template_node_id: node.id },
          });
          await this.writeCodes(tx, child.id, codes);
          await this.writeExclusions(tx, child.id, dto.excluded_campus_ids ?? []);
        }
      }
      return node;
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', treeId, 'NODE_ADDED', by, `Added node #${created.id} (${created.paper_name ?? `subject #${created.subject_id}`}).`);
    return this.getTree(treeId);
  }

  private async nextSortOrder(tx: Tx, treeId: number, parentId: number | null) {
    const last = await tx.subject_tree_nodes.findFirst({
      where: { tree_id: treeId, parent_id: parentId },
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    return (last?.sort_order ?? 0) + 10;
  }

  async updateNode(nodeId: number, dto: NodeSettingsDto, by: string) {
    if (dto.also_tree_ids !== undefined) return this.updateNodeAcross(nodeId, dto, by);
    const treeId = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const tree = node.subject_trees;
      const fields = await this.writeNode(tx, nodeId, dto);
      if (fields.length && tree.kind === 'TEMPLATE') await this.propagate(tx, nodeId, fields);
      return tree.id;
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', treeId, 'NODE_UPDATED', by, `Node #${nodeId} changed: ${Object.keys(dto).join(', ')}.`);
    return this.getTree(treeId);
  }

  /**
   * Writes the settings onto one node, marking them changed-here on a class node
   * built from the template. Does not reach any other tree. Returns what changed.
   */
  private async writeNode(tx: Tx, nodeId: number, dto: NodeSettingsDto): Promise<NodeField[]> {
    const node = await this.nodeOr404(nodeId, tx);
    const tree = node.subject_trees;
    if (dto.paper_name !== undefined && node.subject_id == null && !dto.paper_name?.trim()) {
      throw new BadRequestException('A paper needs a name.');
    }
    await this.validateSettings(tx, tree.id, nodeId, dto);
    const fields = this.changed(node, dto);
    if (!fields.length) return fields;
    const data = this.scalarData(dto);
    if (tree.kind === 'CLASS' && node.template_node_id != null) {
      data.overridden_fields = [...new Set([...node.overridden_fields, ...fields])];
    }
    await tx.subject_tree_nodes.update({ where: { id: nodeId }, data });
    if (dto.codes !== undefined) await this.writeCodes(tx, nodeId, this.cleanCodes(dto.codes));
    if (dto.excluded_campus_ids !== undefined) await this.writeExclusions(tx, nodeId, dto.excluded_campus_ids);
    return fields;
  }

  /** Copies the given settings of a template node onto every class node that has not overridden them. */
  private async propagate(tx: Tx, templateNodeId: number, fields: NodeField[]) {
    const tpl = await this.nodeOr404(templateNodeId, tx);
    const classNodes = await tx.subject_tree_nodes.findMany({ where: { template_node_id: templateNodeId } });
    for (const cn of classNodes) {
      const todo = fields.filter((f) => !cn.overridden_fields.includes(f));
      if (todo.length) await this.applyTemplateFields(tx, cn, tpl, todo);
    }
  }

  /** Writes a template node's value of each field onto one class node. */
  private async applyTemplateFields(
    tx: Tx,
    classNode: { id: number; tree_id: number },
    tpl: NodeRow,
    fields: NodeField[],
  ) {
    const data: Prisma.subject_tree_nodesUncheckedUpdateInput = {};
    for (const f of fields) {
      if (f in FIELD_COLUMNS) {
        for (const col of FIELD_COLUMNS[f as keyof typeof FIELD_COLUMNS]) {
          (data as Record<string, unknown>)[col] = (tpl as unknown as Record<string, unknown>)[col];
        }
      } else if (f === 'option_group') {
        data.option_group_id = tpl.option_group_id != null
          ? (await tx.subject_option_groups.findFirst({ where: { tree_id: classNode.tree_id, template_group_id: tpl.option_group_id }, select: { id: true } }))?.id ?? null
          : null;
      } else if (f === 'parent') {
        if (tpl.parent_id == null) {
          data.parent_id = null;
        } else {
          const p = await tx.subject_tree_nodes.findFirst({ where: { tree_id: classNode.tree_id, template_node_id: tpl.parent_id }, select: { id: true } });
          if (p) {
            const rows = await tx.subject_tree_nodes.findMany({ where: { tree_id: classNode.tree_id }, select: { id: true, parent_id: true, sort_order: true } });
            if (!wouldCycle(rows, classNode.id, p.id)) data.parent_id = p.id;
          }
        }
      } else if (f === 'codes') {
        await this.writeCodes(tx, classNode.id, tpl.codes.map((c) => ({ board: c.board, code: c.code })));
      } else if (f === 'campuses') {
        await this.writeExclusions(tx, classNode.id, tpl.campus_exclusions.map((e) => e.campus_id));
      }
    }
    if (Object.keys(data).length) await tx.subject_tree_nodes.update({ where: { id: classNode.id }, data });
  }

  /** A class goes back to the template's value of one setting (or all of them: field 'all'). */
  async resetField(nodeId: number, field: string, by: string) {
    const treeId = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      if (node.template_node_id == null) throw new BadRequestException('This node was added by the class; there is no template value to go back to.');
      const fields: NodeField[] = field === 'all' ? [...node.overridden_fields].filter(isNodeField) : isNodeField(field) ? [field] : [];
      if (!fields.length) throw new BadRequestException('Unknown setting.');
      const tpl = await this.nodeOr404(node.template_node_id, tx);
      await this.applyTemplateFields(tx, node, tpl, fields);
      await tx.subject_tree_nodes.update({
        where: { id: nodeId },
        data: { overridden_fields: node.overridden_fields.filter((f) => !fields.includes(f as NodeField)) },
      });
      return node.tree_id;
    });
    await this.audit('SUBJECT_TREE', treeId, 'NODE_RESET', by, `Node #${nodeId}: back to the template for ${field}.`);
    return this.getTree(treeId);
  }

  /**
   * Template node: deleted with its subtree, and with the class nodes built from it.
   * Class node from the template: marked removed (template edits won't bring it back).
   * Node the class added: deleted with its subtree.
   * Refused while any student has chosen a node that would go.
   */
  async removeNode(nodeId: number, by: string, alsoTreeIds?: number[]) {
    if (alsoTreeIds !== undefined) return this.removeNodeAcross(nodeId, alsoTreeIds, by);
    const treeId = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const tree = node.subject_trees;
      const rows = await tx.subject_tree_nodes.findMany({ where: { tree_id: tree.id }, select: { id: true, parent_id: true, sort_order: true } });
      const ids = [...subtreeIds(rows, nodeId)];
      if (tree.kind === 'TEMPLATE') {
        const linkedRoots = await tx.subject_tree_nodes.findMany({ where: { template_node_id: { in: ids } }, select: { id: true, tree_id: true, parent_id: true } });
        const doomed = new Set<number>(ids);
        for (const tid of new Set(linkedRoots.map((r) => r.tree_id))) {
          const trows = await tx.subject_tree_nodes.findMany({ where: { tree_id: tid }, select: { id: true, parent_id: true, sort_order: true } });
          for (const r of linkedRoots.filter((x) => x.tree_id === tid)) subtreeIds(trows, r.id).forEach((i) => doomed.add(i));
        }
        await this.assertNoChoices(tx, [...doomed], 'any');
        const classRoots = linkedRoots.filter((r) => !linkedRoots.some((o) => o.id === r.parent_id)).map((r) => r.id);
        // TAFSD-762: a class node an exam run uses is hidden, not deleted, so the run keeps its values.
        const keep: number[] = [];
        for (const r of classRoots) {
          const trows = await tx.subject_tree_nodes.findMany({ where: { tree_id: linkedRoots.find((x) => x.id === r)!.tree_id }, select: { id: true, parent_id: true, sort_order: true } });
          if (await this.usedByExamRuns(tx, [...subtreeIds(trows, r)])) keep.push(r);
        }
        if (keep.length) await tx.subject_tree_nodes.updateMany({ where: { id: { in: keep } }, data: { is_removed: true } });
        const drop = classRoots.filter((r) => !keep.includes(r));
        if (drop.length) await tx.subject_tree_nodes.deleteMany({ where: { id: { in: drop } } });
        await tx.subject_tree_nodes.delete({ where: { id: nodeId } });
      } else if (node.template_node_id != null) {
        await this.assertNoChoices(tx, ids, 'open');
        await tx.subject_tree_nodes.update({ where: { id: nodeId }, data: { is_removed: true } });
      } else if (await this.usedByExamRuns(tx, ids)) {
        // TAFSD-762: an exam run uses it; hide it so the run keeps its values.
        await this.assertNoChoices(tx, ids, 'open');
        await tx.subject_tree_nodes.update({ where: { id: nodeId }, data: { is_removed: true } });
      } else {
        await this.assertNoChoices(tx, ids, 'any');
        await tx.subject_tree_nodes.delete({ where: { id: nodeId } });
      }
      return tree.id;
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', treeId, 'NODE_REMOVED', by, `Removed node #${nodeId}.`);
    return this.getTree(treeId);
  }

  async restoreNode(nodeId: number, by: string) {
    const node = await this.nodeOr404(nodeId);
    if (!node.is_removed) return this.getTree(node.tree_id);
    await this.prisma.subject_tree_nodes.update({ where: { id: nodeId }, data: { is_removed: false } });
    await this.audit('SUBJECT_TREE', node.tree_id, 'NODE_RESTORED', by, `Restored node #${nodeId}.`);
    return this.getTree(node.tree_id);
  }

  /**
   * TAFSD-769: the exam runs that tick or date this node or anything under it,
   * here and in the classes a remove would also reach (a template's class copies,
   * or the ticked classes). Read only, for the warning before a remove.
   */
  async examUsageForNode(nodeId: number, alsoTreeIds?: number[]) {
    const affected = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const tree = node.subject_trees;
      const rowsOf = (tid: number) => tx.subject_tree_nodes.findMany({ where: { tree_id: tid }, select: { id: true, parent_id: true, sort_order: true } });
      const ids = new Set<number>(subtreeIds(await rowsOf(tree.id), nodeId));
      if (tree.kind === 'TEMPLATE') {
        const linked = await tx.subject_tree_nodes.findMany({ where: { template_node_id: { in: [...ids] } }, select: { id: true, tree_id: true } });
        for (const tid of new Set(linked.map((l) => l.tree_id))) {
          const trows = await rowsOf(tid);
          for (const l of linked.filter((x) => x.tree_id === tid)) subtreeIds(trows, l.id).forEach((i) => ids.add(i));
        }
      } else if (alsoTreeIds?.length) {
        const { source, targets } = await this.spreadTargets(tx, tree.id, alsoTreeIds);
        const src: TreeRows = { kind: source.kind, rows: await this.matchRows(tx, source.id) };
        for (const t of targets.filter((x) => x.kind === 'CLASS')) {
          const dst: TreeRows = { kind: t.kind, rows: await this.matchRows(tx, t.id) };
          const m = this.matchNode(src, nodeId, dst);
          if (m && !m.is_removed) subtreeIds(dst.rows, m.id).forEach((i) => ids.add(i));
        }
      }
      return [...ids];
    });
    return { runs: await this.runsUsing({ nodeIds: affected }) };
  }

  /** TAFSD-769: the exam runs built on a tree, for the warning before deleting it. */
  async examUsageForTree(treeId: number) {
    return { runs: await this.runsUsing({ treeId }) };
  }

  private async runsUsing(by: { nodeIds: number[] } | { treeId: number }) {
    const where: Prisma.exam_runsWhereInput =
      'treeId' in by
        ? { tree_id: by.treeId }
        : { OR: [{ items: { some: { node_id: { in: by.nodeIds } } } }, { slots: { some: { node_id: { in: by.nodeIds } } } }] };
    const runs = await this.prisma.exam_runs.findMany({
      where,
      select: {
        id: true,
        name: true,
        status: true,
        subject_trees: { select: { id: true, classes: { select: { description: true } } } },
      },
      orderBy: [{ tree_id: 'asc' }, { id: 'asc' }],
    });
    return runs.map((r) => ({ id: r.id, name: r.name, status: r.status, tree_id: r.subject_trees.id, class: r.subject_trees.classes?.description ?? null }));
  }

  /** TAFSD-762: whether any exam run ticks or dates one of these nodes (their FKs restrict deletes). */
  private async usedByExamRuns(tx: Tx, nodeIds: number[]) {
    if (!nodeIds.length) return false;
    const [items, slots] = await Promise.all([
      tx.exam_run_items.count({ where: { node_id: { in: nodeIds } } }),
      tx.exam_run_slots.count({ where: { node_id: { in: nodeIds } } }),
    ]);
    return items + slots > 0;
  }

  private async assertNoChoices(tx: Tx, nodeIds: number[], which: 'any' | 'open') {
    const n = await tx.student_subject_choices.count({
      where: { node_id: { in: nodeIds }, ...(which === 'open' ? { ends_on: null } : {}) },
    });
    if (n) {
      throw new ConflictException(
        which === 'open'
          ? `${n} student(s) are taking this as an elective. End their choices first.`
          : `${n} student subject choice(s) use this. Subjects with student history cannot be deleted; remove it from the class instead, or end the choices.`,
      );
    }
  }

  // ------------------------------------------- one change, several classes

  /**
   * TAFSD-736 (15 Dec): the Subjects page shows no templates. The admin edits
   * one class and ticks which other classes of the same segment and year get
   * the same change. When every class is ticked the segment template gets it
   * too, so a class set up later and next year's copy start from it. Each tree
   * is written directly; nothing propagates.
   */
  private async spreadTargets(tx: Tx, treeId: number, alsoIds: number[]) {
    const tree = await tx.subject_trees.findUnique({ where: { id: treeId }, include: { classes: { select: { segment_id: true } } } });
    if (!tree) throw new NotFoundException('Subject tree not found');
    if (tree.kind !== 'CLASS') throw new BadRequestException('Changes are made on a class.');
    const segmentId = tree.classes?.segment_id ?? null;
    const siblings = await this.sisterTrees(tx, treeId, tree.academic_year, segmentId);
    const want = new Set(alsoIds.filter((id) => id !== treeId));
    if ([...want].some((id) => !siblings.some((t) => t.id === id))) {
      throw new BadRequestException('Some of the chosen classes are not in this segment and year.');
    }
    const targets: SpreadTarget[] = [];
    if (segmentId != null && siblings.every((t) => want.has(t.id))) {
      const tpl = await tx.subject_trees.findFirst({ where: { academic_year: tree.academic_year, kind: 'TEMPLATE', segment_id: segmentId }, select: { id: true } });
      if (tpl) targets.push({ id: tpl.id, kind: 'TEMPLATE', label: 'template' });
    }
    for (const t of siblings) if (want.has(t.id)) targets.push({ id: t.id, kind: 'CLASS', label: t.classes?.description ?? `#${t.id}` });
    return { source: { id: tree.id, kind: tree.kind as SubjectTreeKind }, targets };
  }

  /** The other class trees of the same segment and year, by class. */
  private async sisterTrees(tx: Tx, treeId: number, year: string, segmentId: number | null) {
    if (segmentId == null) return [];
    return tx.subject_trees.findMany({
      where: { academic_year: year, kind: 'CLASS', id: { not: treeId }, classes: { segment_id: segmentId } },
      select: { id: true, classes: { select: { id: true, description: true } } },
      orderBy: { class_id: 'asc' },
    });
  }

  private async matchRows(tx: Tx, treeId: number): Promise<MatchRow[]> {
    return tx.subject_tree_nodes.findMany({
      where: { tree_id: treeId },
      select: { id: true, parent_id: true, subject_id: true, paper_name: true, template_node_id: true, is_removed: true, sort_order: true, overridden_fields: true },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
  }

  /** "s12/p:paper 1": the subjects and papers from the top of the tree down to this node. */
  private identityPath(rows: MatchRow[], id: number): string {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const parts: string[] = [];
    let cur = byId.get(id);
    let guard = 0;
    while (cur && guard++ < 100) {
      parts.unshift(cur.subject_id != null ? `s${cur.subject_id}` : `p:${(cur.paper_name ?? '').trim().toLowerCase()}`);
      cur = cur.parent_id != null ? byId.get(cur.parent_id) : undefined;
    }
    return parts.join('/');
  }

  /** The node in another tree that stands for this one: built from the same template node, else the same subjects down the same path. */
  private matchNode(src: TreeRows, id: number, dst: TreeRows): MatchRow | null {
    const n = src.rows.find((r) => r.id === id);
    if (!n) return null;
    const lineage = n.template_node_id ?? (src.kind === 'TEMPLATE' ? n.id : null);
    if (lineage != null) {
      const hit = dst.kind === 'TEMPLATE' ? dst.rows.find((r) => r.id === lineage) : dst.rows.find((r) => r.template_node_id === lineage);
      if (hit) return hit;
    }
    const path = this.identityPath(src.rows, id);
    const hits = dst.rows.filter((r) => this.identityPath(dst.rows, r.id) === path);
    return hits.find((r) => !r.is_removed) ?? hits[0] ?? null;
  }

  /** The same settings for another tree: the parent becomes that tree's matching node; option groups stay per class. Null when the parent is missing there. */
  private translateSettings<T extends NodeSettingsDto>(dto: T, src: TreeRows, dst: TreeRows): T | null {
    const out = withoutAlso(dto);
    delete out.option_group_id;
    if (dto.parent_id != null) {
      const p = this.matchNode(src, dto.parent_id, dst);
      if (!p) return null;
      out.parent_id = p.id;
    }
    return out;
  }

  private async updateNodeAcross(nodeId: number, dto: NodeSettingsDto, by: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const { source, targets } = await this.spreadTargets(tx, node.tree_id, dto.also_tree_ids ?? []);
      const src: TreeRows = { kind: source.kind, rows: await this.matchRows(tx, source.id) };
      const plan: { nodeId: number; dto: NodeSettingsDto }[] = [];
      const done: string[] = [];
      const skipped: string[] = [];
      for (const t of targets) {
        const dst: TreeRows = { kind: t.kind, rows: await this.matchRows(tx, t.id) };
        const m = this.matchNode(src, nodeId, dst);
        const tdto = m ? this.translateSettings(dto, src, dst) : null;
        if (!m || !tdto) {
          if (t.kind === 'CLASS') skipped.push(t.label);
          continue;
        }
        plan.push({ nodeId: m.id, dto: tdto });
        if (t.kind === 'CLASS') done.push(t.label);
      }
      await this.writeNode(tx, nodeId, withoutAlso(dto));
      for (const p of plan) await this.writeNode(tx, p.nodeId, p.dto);
      return { treeId: source.id, done, skipped };
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', result.treeId, 'NODE_UPDATED', by, `Node #${nodeId} changed (${Object.keys(withoutAlso(dto)).join(', ')}); also in: ${result.done.join(', ') || 'no other class'}.`);
    return { ...(await this.getTree(result.treeId)), spread: { done: result.done, skipped: result.skipped } };
  }

  /** Adds a node to one tree. A removed node of the same subject under the same parent comes back instead of a second copy. */
  private async insertNode(tx: Tx, treeId: number, dto: CreateNodeDto, templateNodeId: number | null) {
    const paperName = dto.paper_name?.trim() || null;
    const parentId = dto.parent_id ?? null;
    const same = dto.subject_id != null
      ? { subject_id: dto.subject_id }
      : { subject_id: null, paper_name: { equals: paperName ?? '', mode: 'insensitive' as const } };
    const removed = await tx.subject_tree_nodes.findFirst({ where: { tree_id: treeId, parent_id: parentId, is_removed: true, ...same } });
    if (removed) {
      await tx.subject_tree_nodes.update({ where: { id: removed.id }, data: { is_removed: false } });
      return removed;
    }
    await this.validateSettings(tx, treeId, null, dto);
    const sortOrder = dto.sort_order ?? (await this.nextSortOrder(tx, treeId, parentId));
    const node = await tx.subject_tree_nodes.create({
      data: {
        ...(this.scalarData({ ...withoutAlso(dto), sort_order: sortOrder }) as Prisma.subject_tree_nodesUncheckedCreateInput),
        subject_id: dto.subject_id ?? null,
        paper_name: paperName,
        tree_id: treeId,
        template_node_id: templateNodeId,
      },
    });
    await this.writeCodes(tx, node.id, this.cleanCodes(dto.codes ?? []));
    await this.writeExclusions(tx, node.id, dto.excluded_campus_ids ?? []);
    return node;
  }

  private async addNodeAcross(treeId: number, dto: CreateNodeDto, by: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const paperName = dto.paper_name?.trim() || null;
      if (dto.subject_id == null && !paperName) throw new BadRequestException('Pick a subject, or name the paper.');
      if (dto.subject_id != null && !(await tx.subjects.findUnique({ where: { id: dto.subject_id } }))) {
        throw new NotFoundException('Subject not found');
      }
      const { source, targets } = await this.spreadTargets(tx, treeId, dto.also_tree_ids ?? []);
      const src: TreeRows = { kind: source.kind, rows: await this.matchRows(tx, source.id) };
      const key = dto.subject_id != null ? `s${dto.subject_id}` : `p:${(paperName ?? '').toLowerCase()}`;
      const done: string[] = [];
      const skipped: string[] = [];
      let templateNodeId: number | null = null;
      for (const t of targets) {
        const dst: TreeRows = { kind: t.kind, rows: await this.matchRows(tx, t.id) };
        const tdto = this.translateSettings(dto, src, dst);
        if (!tdto) {
          if (t.kind === 'CLASS') skipped.push(t.label);
          continue;
        }
        const parentPath = tdto.parent_id != null ? `${this.identityPath(dst.rows, tdto.parent_id)}/` : '';
        const already = dst.rows.find((r) => !r.is_removed && r.parent_id === (tdto.parent_id ?? null) && this.identityPath(dst.rows, r.id) === parentPath + key);
        if (already) {
          if (t.kind === 'TEMPLATE') templateNodeId = already.id;
          else done.push(t.label);
          continue;
        }
        const linkTo = t.kind === 'CLASS' && templateNodeId != null ? templateNodeId : null;
        const made = await this.insertNode(tx, t.id, tdto, linkTo);
        if (t.kind === 'TEMPLATE') templateNodeId = made.id;
        else done.push(t.label);
      }
      const own = await this.insertNode(tx, source.id, withoutAlso(dto), templateNodeId);
      return { treeId: source.id, nodeId: own.id, done, skipped };
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', result.treeId, 'NODE_ADDED', by, `Added node #${result.nodeId}; also in: ${result.done.join(', ') || 'no other class'}.`);
    return { ...(await this.getTree(result.treeId)), spread: { done: result.done, skipped: result.skipped }, added_node_id: result.nodeId };
  }

  /**
   * Takes the node (and what sits under it) out of this class and the ticked ones.
   * Deleted where no student ever chose it; otherwise kept as removed so the history stays.
   * Refused while a student is still taking it.
   */
  private async removeNodeAcross(nodeId: number, alsoTreeIds: number[], by: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const { source, targets } = await this.spreadTargets(tx, node.tree_id, alsoTreeIds);
      const src: TreeRows = { kind: source.kind, rows: await this.matchRows(tx, source.id) };
      const work: { tree: SpreadTarget; rows: MatchRow[]; nodeId: number }[] = [
        { tree: { id: source.id, kind: source.kind, label: 'this class' }, rows: src.rows, nodeId },
      ];
      const skipped: string[] = [];
      for (const t of targets) {
        const dst: TreeRows = { kind: t.kind, rows: await this.matchRows(tx, t.id) };
        const m = this.matchNode(src, nodeId, dst);
        if (!m || m.is_removed) {
          if (t.kind === 'CLASS' && !m) skipped.push(t.label);
          continue;
        }
        work.push({ tree: t, rows: dst.rows, nodeId: m.id });
      }
      const ids = new Map(work.map((w) => [w, [...subtreeIds(w.rows, w.nodeId)]]));
      for (const w of work) {
        const open = await tx.student_subject_choices.count({ where: { node_id: { in: ids.get(w)! }, ends_on: null } });
        if (open) throw new ConflictException(`${open} student(s) in ${w.tree.label === 'this class' ? 'this class' : w.tree.label} are taking this as an elective. Untick them in Student electives first.`);
      }
      for (const w of work.filter((x) => x.tree.kind === 'CLASS')) {
        const history = (await tx.student_subject_choices.count({ where: { node_id: { in: ids.get(w)! } } })) || (await this.usedByExamRuns(tx, ids.get(w)!));
        if (history) await tx.subject_tree_nodes.update({ where: { id: w.nodeId }, data: { is_removed: true } });
        else await tx.subject_tree_nodes.delete({ where: { id: w.nodeId } });
      }
      for (const w of work.filter((x) => x.tree.kind === 'TEMPLATE')) await tx.subject_tree_nodes.delete({ where: { id: w.nodeId } });
      const done = work.filter((w) => w.tree.kind === 'CLASS' && w.tree.id !== source.id).map((w) => w.tree.label);
      return { treeId: source.id, done, skipped };
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', result.treeId, 'NODE_REMOVED', by, `Removed node #${nodeId}; also from: ${result.done.join(', ') || 'no other class'}.`);
    return { ...(await this.getTree(result.treeId)), spread: { done: result.done, skipped: result.skipped } };
  }

  /** Drag and drop: puts a node under a parent (or at the top), after a sibling (or first), here and in the ticked classes. */
  async moveNode(nodeId: number, dto: MoveNodeDto, by: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const node = await this.nodeOr404(nodeId, tx);
      const tree = node.subject_trees;
      const src: TreeRows = { kind: tree.kind, rows: await this.matchRows(tx, tree.id) };
      const parentId = dto.parent_id ?? null;
      const afterId = dto.after_id ?? null;
      if (parentId != null) {
        if (!src.rows.some((r) => r.id === parentId)) throw new BadRequestException('The parent is not in this tree.');
        if (wouldCycle(src.rows, nodeId, parentId)) throw new BadRequestException('A subject cannot go inside itself.');
      }
      if (afterId != null) {
        const a = src.rows.find((r) => r.id === afterId);
        if (!a || a.id === nodeId || a.parent_id !== parentId) throw new BadRequestException('It can only go after a subject at the same level.');
      }
      const targets = dto.also_tree_ids !== undefined ? (await this.spreadTargets(tx, tree.id, dto.also_tree_ids)).targets : [];
      const done: string[] = [];
      const skipped: string[] = [];
      for (const t of targets) {
        const dst: TreeRows = { kind: t.kind, rows: await this.matchRows(tx, t.id) };
        const m = this.matchNode(src, nodeId, dst);
        const p = parentId == null ? null : this.matchNode(src, parentId, dst);
        if (!m || (parentId != null && !p) || (p && wouldCycle(dst.rows, m.id, p.id))) {
          if (t.kind === 'CLASS') skipped.push(t.label);
          continue;
        }
        const a = afterId == null ? null : this.matchNode(src, afterId, dst);
        await this.placeNode(tx, dst, m.id, p?.id ?? null, afterId == null ? null : a && a.parent_id === (p?.id ?? null) ? a.id : 'end');
        if (t.kind === 'CLASS') done.push(t.label);
      }
      await this.placeNode(tx, src, nodeId, parentId, afterId);
      return { treeId: tree.id, done, skipped };
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', result.treeId, 'NODE_MOVED', by, `Moved node #${nodeId}; also in: ${result.done.join(', ') || 'no other class'}.`);
    return { ...(await this.getTree(result.treeId)), spread: { done: result.done, skipped: result.skipped } };
  }

  /** Renumbers the siblings 10, 20, 30 … with the node placed after `afterId` (null: first; 'end': last). */
  private async placeNode(tx: Tx, t: TreeRows, nodeId: number, parentId: number | null, afterId: number | null | 'end') {
    const node = t.rows.find((r) => r.id === nodeId)!;
    const sibs = t.rows.filter((r) => r.parent_id === parentId && r.id !== nodeId && !r.is_removed);
    let at = afterId === 'end' ? sibs.length : afterId == null ? 0 : sibs.findIndex((s) => s.id === afterId) + 1;
    if (at <= 0 && afterId != null) at = sibs.length;
    sibs.splice(at, 0, node);
    for (const [i, r] of sibs.entries()) {
      const order = (i + 1) * 10;
      const moved = r.id === nodeId && r.parent_id !== parentId;
      if (r.sort_order === order && !moved) continue;
      const data: Prisma.subject_tree_nodesUncheckedUpdateInput = { sort_order: order };
      if (moved) data.parent_id = parentId;
      if (t.kind === 'CLASS' && r.template_node_id != null) {
        data.overridden_fields = [...new Set([...r.overridden_fields, 'sort_order', ...(moved ? ['parent'] : [])])];
      }
      await tx.subject_tree_nodes.update({ where: { id: r.id }, data });
    }
  }

  // ---------------------------------------------------------- option groups

  async addGroup(treeId: number, dto: OptionGroupDto, by: string) {
    await this.prisma.$transaction(async (tx) => {
      const tree = await this.treeOr404(treeId, tx);
      const g = await tx.subject_option_groups.create({ data: { tree_id: treeId, name: dto.name.trim(), pick_count: dto.pick_count } });
      if (tree.kind === 'TEMPLATE') {
        const classTrees = await tx.subject_trees.findMany({ where: { template_id: treeId }, select: { id: true } });
        for (const ct of classTrees) {
          await tx.subject_option_groups.create({ data: { tree_id: ct.id, name: g.name, pick_count: g.pick_count, template_group_id: g.id } });
        }
      }
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', treeId, 'GROUP_ADDED', by, `Option group "${dto.name}" (pick ${dto.pick_count}).`);
    return this.getTree(treeId);
  }

  async updateGroup(groupId: number, dto: OptionGroupDto, by: string) {
    const g = await this.prisma.subject_option_groups.findUnique({ where: { id: groupId } });
    if (!g) throw new NotFoundException('Option group not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.subject_option_groups.update({ where: { id: groupId }, data: { name: dto.name.trim(), pick_count: dto.pick_count } });
      await tx.subject_option_groups.updateMany({ where: { template_group_id: groupId }, data: { name: dto.name.trim(), pick_count: dto.pick_count } });
    });
    await this.audit('SUBJECT_TREE', g.tree_id, 'GROUP_UPDATED', by, `Option group #${groupId}: "${dto.name}" (pick ${dto.pick_count}).`);
    return this.getTree(g.tree_id);
  }

  async removeGroup(groupId: number, by: string) {
    const g = await this.prisma.subject_option_groups.findUnique({ where: { id: groupId } });
    if (!g) throw new NotFoundException('Option group not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.subject_option_groups.deleteMany({ where: { template_group_id: groupId } });
      await tx.subject_option_groups.delete({ where: { id: groupId } });
    });
    await this.audit('SUBJECT_TREE', g.tree_id, 'GROUP_REMOVED', by, `Removed option group "${g.name}".`);
    return this.getTree(g.tree_id);
  }

  // ---------------------------------------------------------------- students

  private offerRows(nodes: Awaited<ReturnType<SubjectTreesService['loadNodes']>>): (OfferNode & { option_group_id: number | null })[] {
    return nodes.map((n) => ({
      id: n.id,
      parent_id: n.parent_id,
      sort_order: n.sort_order,
      is_removed: n.is_removed,
      is_compulsory: n.is_compulsory,
      is_taught: n.is_taught,
      excluded_campus_ids: n.excluded_campus_ids,
      option_group_id: n.option_group_id,
    }));
  }

  /**
   * A class tree's electives and the students of that class who are enrolled now,
   * each with the choices open on `on` (default today) and their rule warnings.
   */
  async classElectives(
    treeId: number,
    opts: { campusIds?: number[]; q?: string; on?: string; user?: IJwtStaffPayload } = {},
  ) {
    const { campusIds = [], q, on, user } = opts;
    const term = q?.trim();
    const tree = await this.treeOr404(treeId);
    if (tree.kind !== 'CLASS' || !tree.class_id) throw new BadRequestException('Electives are chosen on a class tree.');
    const date = on ? new Date(`${on}T00:00:00Z`) : new Date(`${dayKey(new Date())}T00:00:00Z`);
    const [nodes, groups, students] = await Promise.all([
      this.loadNodes(treeId),
      this.prisma.subject_option_groups.findMany({ where: { tree_id: treeId }, orderBy: { id: 'asc' } }),
      this.prisma.students.findMany({
        where: {
          AND: [
            { class_id: tree.class_id, status: 'ENROLLED' },
            campusIds.length ? { campus_id: { in: campusIds } } : {},
            term
              ? {
                  OR: [
                    { full_name: { contains: term, mode: 'insensitive' } },
                    { gr_number: { contains: term, mode: 'insensitive' } },
                    ...(/^\d+$/.test(term) ? [{ cc: Number(term) }] : []),
                  ],
                }
              : {},
            user && this.scope ? this.scope.whereForStudents(user) : {},
          ],
        },
        select: { cc: true, full_name: true, gr_number: true, campus_id: true, section_id: true, sections: { select: { description: true } } },
        orderBy: [{ full_name: 'asc' }],
      }),
    ]);
    const choices = await this.prisma.student_subject_choices.findMany({
      where: { student_id: { in: students.map((s) => s.cc) }, subject_tree_nodes: { tree_id: treeId } },
      orderBy: [{ starts_on: 'asc' }, { id: 'asc' }],
    });
    const rows = this.offerRows(nodes);
    const electiveIds = new Set(nodes.filter((n) => isElective(n) && !n.is_removed).map((n) => n.id));
    return {
      tree: { id: tree.id, academic_year: tree.academic_year, class: tree.classes, min_subjects: tree.min_subjects, max_subjects: tree.max_subjects },
      on: dayKey(date),
      electives: nodes.filter((n) => electiveIds.has(n.id)),
      nodes,
      option_groups: groups.map((g) => ({ id: g.id, name: g.name, pick_count: g.pick_count })),
      students: students.map((s) => {
        const mine = choices.filter((c) => c.student_id === s.cc);
        const taken = studentNodeIds(rows, s.campus_id, mine, date);
        return {
          cc: s.cc,
          full_name: s.full_name,
          gr_number: s.gr_number,
          campus_id: s.campus_id,
          section: s.sections?.description ?? null,
          offered_elective_ids: [...offeredNodeIds(rows, s.campus_id)].filter((id) => electiveIds.has(id)),
          choices: mine.map((c) => this.choiceView(c)),
          taken_node_ids: [...taken],
          warnings: studentWarnings(rows, taken, groups, tree.min_subjects, tree.max_subjects),
        };
      }),
    };
  }

  private choiceView(c: { id: number; node_id: number; starts_on: Date; ends_on: Date | null; note: string | null; created_by: string | null; ended_by: string | null }) {
    return { id: c.id, node_id: c.node_id, starts_on: dayKey(c.starts_on), ends_on: c.ends_on ? dayKey(c.ends_on) : null, note: c.note, created_by: c.created_by, ended_by: c.ended_by };
  }

  /** Refuses a student outside the caller's campus / class / section scope. */
  private async assertStudentInScope(cc: number, user?: IJwtStaffPayload) {
    if (!user || !this.scope) return;
    const s = await this.prisma.students.findUnique({
      where: { cc },
      select: { campus_id: true, class_id: true, section_id: true, classes: { select: { segment_id: true } } },
    });
    if (s && !this.scope.canSeeStudent(user, { ...s, segment_id: s.classes?.segment_id ?? null })) {
      throw new NotFoundException('Student not found');
    }
  }

  async setChoice(dto: SetChoiceDto, by: string, user?: IJwtStaffPayload) {
    await this.assertStudentInScope(dto.student_id, user);
    const node = await this.nodeOr404(dto.node_id);
    const tree = await this.treeOr404(node.tree_id);
    if (tree.kind !== 'CLASS') throw new BadRequestException('Electives are chosen on a class tree.');
    if (node.is_removed) throw new BadRequestException('This class no longer offers that subject.');
    if (!isElective(node)) throw new BadRequestException('That subject is compulsory: every student in the class takes it already.');
    const student = await this.prisma.students.findUnique({ where: { cc: dto.student_id }, select: { cc: true, full_name: true } });
    if (!student) throw new NotFoundException('Student not found');
    const open = await this.prisma.student_subject_choices.findFirst({ where: { student_id: dto.student_id, node_id: dto.node_id, ends_on: null } });
    if (open) throw new ConflictException('The student already takes it.');
    const starts = new Date(`${dto.starts_on}T00:00:00Z`);
    const overlap = await this.prisma.student_subject_choices.findFirst({
      where: { student_id: dto.student_id, node_id: dto.node_id, ends_on: { gte: starts } },
    });
    if (overlap) throw new ConflictException(`An earlier choice of this subject runs until ${dayKey(overlap.ends_on!)}; start after that.`);
    const c = await this.prisma.student_subject_choices.create({
      data: { student_id: dto.student_id, node_id: dto.node_id, starts_on: starts, note: dto.note?.trim() || null, created_by: by },
    });
    await this.audit('STUDENT_SUBJECT', c.id, 'CHOICE_STARTED', by, `${student.full_name} takes ${node.sor_label ?? node.subjects?.name ?? node.paper_name} from ${dto.starts_on}.`, student.cc);
    return this.choiceView(c);
  }

  async endChoice(choiceId: number, endsOn: string, by: string, user?: IJwtStaffPayload) {
    const c = await this.prisma.student_subject_choices.findUnique({ where: { id: choiceId } });
    if (!c) throw new NotFoundException('Choice not found');
    await this.assertStudentInScope(c.student_id, user);
    if (c.ends_on) throw new ConflictException(`Already ended on ${dayKey(c.ends_on)}.`);
    const ends = new Date(`${endsOn}T00:00:00Z`);
    if (dayKey(ends) < dayKey(c.starts_on)) throw new BadRequestException(`It started on ${dayKey(c.starts_on)}; the end cannot be earlier.`);
    const updated = await this.prisma.student_subject_choices.update({ where: { id: choiceId }, data: { ends_on: ends, ended_by: by } });
    await this.audit('STUDENT_SUBJECT', choiceId, 'CHOICE_ENDED', by, `Choice #${choiceId} (node #${c.node_id}) ended on ${endsOn}.`, c.student_id);
    return this.choiceView(updated);
  }

  /** Removes a choice entered by mistake (it leaves no history). */
  async deleteChoice(choiceId: number, by: string, user?: IJwtStaffPayload) {
    const c = await this.prisma.student_subject_choices.findUnique({ where: { id: choiceId } });
    if (!c) throw new NotFoundException('Choice not found');
    await this.assertStudentInScope(c.student_id, user);
    await this.prisma.student_subject_choices.delete({ where: { id: choiceId } });
    await this.audit('STUDENT_SUBJECT', choiceId, 'CHOICE_DELETED', by, `Deleted choice #${choiceId} (node #${c.node_id}, ${dayKey(c.starts_on)}–${c.ends_on ? dayKey(c.ends_on) : 'open'}).`, c.student_id);
    return { id: choiceId, deleted: true };
  }

  /**
   * What one student studies on a date: their class's tree for that date's
   * academic year, cut to the compulsory nodes and their electives, plus every
   * choice they have ever had in that tree. The base the timetable, attendance and
   * results build on.
   */
  async studentSubjects(cc: number, on?: string, user?: IJwtStaffPayload) {
    await this.assertStudentInScope(cc, user);
    const student = await this.prisma.students.findUnique({
      where: { cc },
      select: { cc: true, full_name: true, campus_id: true, class_id: true, classes: { select: { id: true, description: true, term_start_month: true } } },
    });
    if (!student) throw new NotFoundException('Student not found');
    const date = on ? new Date(`${on}T00:00:00Z`) : new Date(`${dayKey(new Date())}T00:00:00Z`);
    if (!student.class_id || !student.classes) return { student, academic_year: null, tree_id: null, subjects: [], choices: [], warnings: [] };
    const year = deriveAcademicYear(date.toISOString(), { termStartMonth: student.classes.term_start_month });
    const tree = await this.prisma.subject_trees.findFirst({ where: { academic_year: year, kind: 'CLASS', class_id: student.class_id } });
    if (!tree) return { student, academic_year: year, tree_id: null, subjects: [], choices: [], warnings: [] };
    const [nodes, groups, choices] = await Promise.all([
      this.loadNodes(tree.id),
      this.prisma.subject_option_groups.findMany({ where: { tree_id: tree.id } }),
      this.prisma.student_subject_choices.findMany({ where: { student_id: cc, subject_tree_nodes: { tree_id: tree.id } }, orderBy: { starts_on: 'asc' } }),
    ]);
    const rows = this.offerRows(nodes);
    const taken = studentNodeIds(rows, student.campus_id, choices as ChoiceSpan[], date);
    const mine = nodes.filter((n) => taken.has(n.id));
    return {
      student: { cc: student.cc, full_name: student.full_name, campus_id: student.campus_id, class: student.classes },
      academic_year: year,
      tree_id: tree.id,
      on: dayKey(date),
      subjects: nest(mine),
      choices: choices.map((c) => ({ ...this.choiceView(c), label: nodes.find((n) => n.id === c.node_id)?.label ?? null })),
      warnings: studentWarnings(rows, taken, groups, tree.min_subjects, tree.max_subjects),
    };
  }

  // ------------------------------- TAFSD-783: what another class has and this one doesn't

  /**
   * The sister's nodes that show (not removed there) and have no live match here,
   * in the sister's order. Matched the way a spread edit is (matchNode).
   * removed_here: the match exists here but was removed earlier.
   */
  private missingFrom(src: TreeRows, dst: TreeRows): { id: number; removedHere: boolean }[] {
    const live = liveIds(src.rows);
    const out: { id: number; removedHere: boolean }[] = [];
    for (const id of treeOrder(src.rows)) {
      if (!live.has(id)) continue;
      const m = this.matchNode(src, id, dst);
      if (m && !m.is_removed) continue;
      out.push({ id, removedHere: m != null });
    }
    return out;
  }

  /** For each other class of the segment and year: its subjects and papers this class lacks. Class trees only. */
  async missingFromSisters(treeId: number): Promise<MissingFromSister[]> {
    return this.prisma.$transaction(async (tx) => {
      const tree = await this.treeOr404(treeId, tx);
      if (tree.kind !== 'CLASS') return [];
      const sisters = await this.sisterTrees(tx, treeId, tree.academic_year, tree.classes?.segment_id ?? null);
      if (!sisters.length) return [];
      const dst: TreeRows = { kind: 'CLASS', rows: await this.matchRows(tx, treeId) };
      const out: MissingFromSister[] = [];
      for (const s of sisters) {
        const src: TreeRows = { kind: 'CLASS', rows: await this.matchRows(tx, s.id) };
        const missing = this.missingFrom(src, dst);
        if (!missing.length) continue;
        const views = new Map((await this.loadNodes(s.id, tx)).map((n) => [n.id, n]));
        out.push({
          tree_id: s.id,
          class: s.classes,
          items: missing.map(({ id, removedHere }) => {
            const n = views.get(id)!;
            const parent = n.parent_id != null ? views.get(n.parent_id) : undefined;
            return {
              source_node_id: n.id,
              parent_source_node_id: n.parent_id,
              label: n.label,
              parent_label: parent?.label ?? null,
              codes: [...new Set([n.paper_code, ...n.codes.map((c) => c.code)].filter((c): c is string => !!c))],
              kind: n.parent_id == null ? 'subject' : 'part',
              removed_here: removedHere,
            };
          }),
        });
      }
      return out;
    });
  }

  /**
   * Adds the chosen nodes of a sister class (same segment and year) to this class
   * only, parents first, with a missing subject above a chosen paper coming too.
   * Settings are copied as copyNodes copies them; option groups stay per class.
   * A node removed here earlier comes back with the sister's settings. Anything
   * already here is skipped, so a second run adds nothing.
   */
  async addFromSister(treeId: number, dto: AddFromSisterDto, by: string) {
    if (dto.source_tree_id === treeId) throw new BadRequestException('Pick another class.');
    const result = await this.prisma.$transaction(async (tx) => {
      // Refuses a tree that is not a class, or a source outside its segment and year.
      const { targets } = await this.spreadTargets(tx, treeId, [dto.source_tree_id]);
      const source = targets.find((t) => t.kind === 'CLASS' && t.id === dto.source_tree_id);
      if (!source) throw new BadRequestException('That class is not in this segment and year.');
      const src: TreeRows = { kind: 'CLASS', rows: await this.matchRows(tx, source.id) };
      const missing = new Set(this.missingFrom(src, { kind: 'CLASS', rows: await this.matchRows(tx, treeId) }).map((m) => m.id));
      const chosen = [...new Set(dto.source_node_ids)];
      const order = withMissingAncestors(src.rows, chosen.filter((id) => missing.has(id)), missing);
      let skipped = chosen.filter((id) => !missing.has(id)).length;
      const nodes = new Map(
        (await tx.subject_tree_nodes.findMany({ where: { tree_id: source.id }, include: NODE_INCLUDE })).map((n) => [n.id, n]),
      );
      let added = 0;
      for (const id of order) {
        const n = nodes.get(id)!;
        const dst: TreeRows = { kind: 'CLASS', rows: await this.matchRows(tx, treeId) };
        const m = this.matchNode(src, id, dst);
        if (m && !m.is_removed) {
          skipped++;
          continue;
        }
        const parent = n.parent_id != null ? this.matchNode(src, n.parent_id, dst) : null;
        if (n.parent_id != null && !parent) {
          skipped++;
          continue;
        }
        const settings: NodeSettingsDto = {
          paper_name: n.paper_name,
          sor_label: n.sor_label,
          children_on_sor: n.children_on_sor,
          weight: n.weight == null ? null : Number(n.weight),
          counts_toward_parent: n.counts_toward_parent,
          counts_toward_total: n.counts_toward_total,
          grading_kind: n.grading_kind,
          is_compulsory: n.is_compulsory,
          short_code: n.short_code,
          paper_code: n.paper_code,
          is_taught: n.is_taught,
          codes: n.codes.map((c) => ({ board: c.board, code: c.code })),
          excluded_campus_ids: n.campus_exclusions.map((e) => e.campus_id),
        };
        const made = await this.insertNode(
          tx,
          treeId,
          { ...settings, subject_id: n.subject_id, parent_id: parent?.id ?? null, sort_order: n.sort_order },
          n.template_node_id,
        );
        if (made.is_removed) {
          // insertNode brought back a node removed earlier: give it the sister's settings.
          await this.writeNode(tx, made.id, settings);
          if (made.template_node_id == null && n.template_node_id != null) {
            await tx.subject_tree_nodes.update({ where: { id: made.id }, data: { template_node_id: n.template_node_id } });
          }
        } else if (n.template_node_id != null && n.overridden_fields.length) {
          // Same template link as the sister, so it keeps the sister's own changes (as copyNodes does).
          await tx.subject_tree_nodes.update({ where: { id: made.id }, data: { overridden_fields: n.overridden_fields } });
        }
        added++;
      }
      return { added, skipped, label: source.label };
    }, TREE_TX);
    await this.audit('SUBJECT_TREE', treeId, 'NODES_ADDED_FROM_CLASS', by, `Added ${result.added} from ${result.label}.`);
    return { ...(await this.getTree(treeId)), added: result.added, skipped: result.skipped };
  }

  // ---------------------------------------------------------------- misc

  private async audit(entity: string, id: number, action: string, by: string, note: string, studentId?: number) {
    await this.auditLogs.log({
      entity_type: entity,
      entity_id: String(id),
      action,
      changed_by: by || 'system',
      note,
      section: 'Subjects',
      ...(studentId ? { student_id: studentId } : {}),
    });
  }
}
