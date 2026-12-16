import { BadRequestException, Injectable } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../../prisma/prisma.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { StudentsService } from '../students/students.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { GetStudentsDto } from '../students/dto/get-students.dto';
import {
  campusLine,
  defaulterSheetHeading,
  sessionLine,
} from '../financial-reports/defaulter-sheet-heading';
import {
  writeSchoolSheets,
  type SchoolSheet,
  type SchoolSheetColumn,
  type SchoolSheetGroup,
} from '../financial-reports/school-report-sheet';
import {
  schoolWorkbookFile,
  writeEmptySheet,
} from '../financial-reports/school-sheet-common';
import { StudentReportsService } from './student-reports.service';
import { sessionStartFor, type StrengthRow } from './strength.util';
import {
  DEPARTURE_TYPES,
  MAX_PERIODS,
  buildMovementGrid,
  eventInCell,
  eventsFor,
  periodsBetween,
  type DepartureType,
  type MovementEvent,
  type MovementOptions,
} from './movement.util';
import {
  GLANCE_ACTION_LABEL,
  buildGlanceGrid,
  eventInGlanceCell,
  glanceActions,
  weekday,
  type GlanceAction,
  type GlanceCampus,
  type GlanceClass,
  type GlanceColumns,
} from './glance.util';
import type {
  ExportGlanceQueryDto,
  ExportMovementQueryDto,
  GlanceCellQueryDto,
  GlanceQueryDto,
  MovementCellQueryDto,
  MovementQueryDto,
} from './dto/movement-query.dto';

/** An admission's class is the first one on record, if recorded within this many days of the date of admission. */
const ADMISSION_CLASS_WINDOW_DAYS = 120;
const CELL_STUDENT_CAP = 1000;
const GLANCE_ACTION_COUNT = Object.keys(GLANCE_ACTION_LABEL).length;
const PDF_LIST_CAP = 2_000;

const TYPE_LABEL: Record<MovementEvent['type'], string> = GLANCE_ACTION_LABEL;

/** TAFSD-734: the actions read from student history (a period opened with that change). */
const HISTORY_ACTIONS = [
  'ENROLLED',
  'READMITTED',
  'REINSTATED',
  'TRANSFERRED',
  'PROMOTED',
  'LEFT',
  'EXPELLED',
  'GRADUATED',
] as const satisfies readonly GlanceAction[];
type HistoryAction = (typeof HISTORY_ACTIONS)[number];

/** History written in bulk when it began: no one recorded it, or the backfill did. */
const isBulk = (changedBy: string | null) =>
  !changedBy || changedBy === 'system-backfill';

const pktDate = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(d);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};
/** "SESSION 2026–2027", or "SESSIONS 2016–2017 TO 2026–2027" across several. */
const sessionsLine = (from: string, to: string) => {
  const a = sessionLine(from).replace('SESSION ', '');
  const b = sessionLine(to).replace('SESSION ', '');
  return a === b ? `SESSION ${a}` : `SESSIONS ${a} TO ${b}`;
};
/** "03-11-2026". */
const dmy = (date: string) => date.split('-').reverse().join('-');

type GlanceLink = {
  campus_id: number;
  class_id: number;
  classes: { description: string };
};

/** The classes run at one campus (or any campus), in class order. */
function glanceClassesOf(
  links: GlanceLink[],
  campusId?: number,
): GlanceClass[] {
  const out = new Map<number, string>();
  for (const l of links)
    if (campusId == null || l.campus_id === campusId)
      out.set(l.class_id, l.classes.description.trim());
  return [...out].sort(([a], [b]) => a - b).map(([id, name]) => ({ id, name }));
}

/** TAFSD-730: one Admissions at a Glance sheet: DATE, DAY, a column per class, TOTAL. */
function glanceSheet(
  grid: ReturnType<typeof buildGlanceGrid>,
  tab: string,
  campus: string,
): SchoolSheet {
  return {
    tab,
    campus,
    columns: [
      { header: 'DATE', key: 'date', width: 12 },
      { header: 'DAY', key: 'day', width: 6 },
      ...grid.columns.map((c) => ({
        header: c.label.toUpperCase(),
        key: c.key,
        width: 6,
        total: true,
        group: c.group?.toUpperCase(),
      })),
      { header: 'TOTAL', key: 'total', width: 7, total: true },
    ],
    rows: grid.rows.map((r) => {
      const out: Record<string, string | number> = {
        date: dmy(r.date),
        day: weekday(r.date).toUpperCase(),
        total: r.total,
      };
      for (const c of grid.columns) out[c.key] = r.counts[c.key] ?? 0;
      return out;
    }),
    rowNoun: ['DAY', 'DAYS'],
  };
}

/**
 * TAFSD-453: Admissions and Withdrawals (report C).
 *
 * Admissions: every student whose date of admission falls in the range,
 * whatever their status now. Their class is the first class on record when
 * that was recorded near the admission (so for anyone admitted since class
 * history began); older admissions show "Class not recorded".
 *
 * Withdrawals: each time a student was marked Left (and, on request,
 * Expelled or Graduated), on the date it was recorded, in the campus and
 * class they left from. A departure that was undone (reinstated) doesn't count.
 */
@Injectable()
export class MovementReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly students: StudentsService,
    private readonly reports: StudentReportsService,
    private readonly scope: ScopeService,
  ) {}

  async movement(query: MovementQueryDto, user: IJwtStaffPayload) {
    const { opts, events, notes } = await this.load(query, user);
    return {
      ...buildMovementGrid(events, opts),
      options: opts,
      departures: this.departures(query),
      notes,
    };
  }

  async cellStudents(query: MovementCellQueryDto, user: IJwtStaffPayload) {
    const { opts, events } = await this.load(query, user);
    const hits = events
      .filter((e) => eventInCell(e, query, opts))
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          (a.full_name ?? '').localeCompare(b.full_name ?? ''),
      );
    return {
      total: hits.length,
      truncated: hits.length > CELL_STUDENT_CAP,
      items: hits.slice(0, CELL_STUDENT_CAP).map((e) => ({
        ...e,
        type_label: TYPE_LABEL[e.type],
      })),
    };
  }

  async export(query: ExportMovementQueryDto, user: IJwtStaffPayload) {
    const { opts, events, notes, today } = await this.load(query, user);
    const list = query.part === 'list';
    const title = 'ADMISSIONS AND WITHDRAWALS REPORT';
    const basename = `admissions-withdrawals${list ? '-list' : ''}-${opts.from}-to-${opts.to}`;
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'The American Foundation School';
    const counted = eventsFor(events, opts.measure);
    if (!counted.length) {
      writeEmptySheet(
        workbook,
        'Admissions and Withdrawals',
        'No admissions or withdrawals match the current filters.',
      );
      return schoolWorkbookFile(workbook, query, basename, title);
    }
    if (list && query.format === 'pdf' && counted.length > PDF_LIST_CAP)
      throw new BadRequestException(
        `PDF export lists at most ${PDF_LIST_CAP.toLocaleString()} students (this has ${counted.length.toLocaleString()}). Narrow the dates or filters, or export Excel.`,
      );

    const tabs = await this.reports.campusTabs();
    const sheets = list
      ? this.listSheets(counted, tabs)
      : this.summarySheets(buildMovementGrid(events, opts), opts, tabs);
    const classes = new Map<number, string>();
    for (const e of counted)
      if (e.class_id != null) classes.set(e.class_id, e.class_name ?? '');
    writeSchoolSheets(workbook, sheets, {
      reportTitle: title,
      heading: {
        ...defaulterSheetHeading(
          [...classes].map(([class_id, class_name]) => ({
            class_id,
            class_name,
          })),
          Boolean(query.class_id?.length),
          opts.to,
        ),
        // The sessions the dates cover, not just today's.
        session: sessionsLine(opts.from, opts.to),
      },
      periodLine: `FROM ${this.reports.longDate(opts.from)} TO ${this.reports.longDate(opts.to)}`,
      filterLines: [
        ...(await this.filterLines(query, opts, list)),
        ...notes.map((n) => n.toUpperCase()),
      ],
      exportDate: today,
      generatedLine: `GENERATED ON ${this.reports.pktDateTime(new Date())} BY ${this.reports.staffLabel(user)}`,
      columns: [],
    });
    return schoolWorkbookFile(
      workbook,
      query,
      basename,
      title,
      'Pick sessions instead of months, or a shorter date range.',
    );
  }

  // ─── At a Glance (TAFSD-730, TAFSD-734) ─────────────────────────────────────

  async glance(query: GlanceQueryDto, user: IJwtStaffPayload) {
    const { opts, events, notes, actions } = await this.loadGlance(query, user);
    return {
      ...buildGlanceGrid(events, await this.glanceLayout(query)),
      actions,
      columns_by: query.columns ?? 'class',
      from: opts.from,
      to: opts.to,
      notes,
    };
  }

  async glanceStudents(query: GlanceCellQueryDto, user: IJwtStaffPayload) {
    const { events } = await this.loadGlance(query, user);
    const hits = events
      .filter((e) => eventInGlanceCell(e, query, query.columns ?? 'class'))
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          (a.full_name ?? '').localeCompare(b.full_name ?? ''),
      );
    return {
      total: hits.length,
      truncated: hits.length > CELL_STUDENT_CAP,
      items: hits.slice(0, CELL_STUDENT_CAP).map((e) => ({
        ...e,
        type_label: TYPE_LABEL[e.type],
      })),
    };
  }

  /**
   * The register as a workbook: an "All Campuses" sheet (every campus chosen,
   * added together), then a sheet per campus with the classes that campus runs.
   * With actions at one campus only, just that campus's sheet. With campuses
   * as the columns, the one sheet.
   */
  async exportGlance(query: ExportGlanceQueryDto, user: IJwtStaffPayload) {
    const { opts, events, notes, today, actions } = await this.loadGlance(
      query,
      user,
    );
    const columnsBy = query.columns ?? 'class';
    const one = actions.length === 1 ? actions[0] : null;
    const title = one
      ? `${(one === 'ADMITTED' ? 'ADMISSIONS' : TYPE_LABEL[one]).toUpperCase()} AT A GLANCE`
      : 'STUDENTS AT A GLANCE';
    const basename = `${title.toLowerCase().replace(/ /g, '-')}-${opts.from}-to-${opts.to}`;
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'The American Foundation School';
    const layout = await this.glanceLayout(query);
    const grid = buildGlanceGrid(events, layout);
    if (!grid.student_count) {
      writeEmptySheet(
        workbook,
        'At a Glance',
        `No ${one ? TYPE_LABEL[one].toLowerCase() : 'student actions'} match the current filters.`,
      );
      return schoolWorkbookFile(workbook, query, basename, title);
    }

    let allLine = 'ALL CAMPUSES';
    if (query.campus_id?.length) {
      const rows = await this.prisma.campuses.findMany({
        where: { id: { in: query.campus_id } },
        select: { campus_name: true },
      });
      allLine = rows.map((r) => campusLine(r.campus_name)).join(', ');
    }

    let sheets: SchoolSheet[];
    if (columnsBy === 'campus') {
      sheets = [glanceSheet(grid, 'All Campuses', allLine)];
    } else {
      // One sheet per campus with actions, A–Z.
      const byCampus = new Map<number | null, MovementEvent[]>();
      for (const e of events)
        byCampus.set(e.campus_id, [...(byCampus.get(e.campus_id) ?? []), e]);
      const tabs = await this.reports.campusTabs();
      const links = await this.glanceLinks(query);
      const campusSheets = [...byCampus]
        .map(([campusId, list]) => ({
          name: list[0].campus ?? 'No campus',
          sheet: glanceSheet(
            buildGlanceGrid(list, {
              columns: columnsBy,
              classes: campusId == null ? [] : glanceClassesOf(links, campusId),
            }),
            '',
            '',
          ),
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ name, sheet }) => ({
          ...sheet,
          tab: tabs.get(name) ?? name.slice(0, 31),
          campus: campusLine(name),
        }));
      sheets =
        campusSheets.length > 1
          ? [glanceSheet(grid, 'All Campuses', allLine), ...campusSheets]
          : campusSheets;
    }

    const filterLines = [
      `${actions.length === GLANCE_ACTION_COUNT ? 'EVERY STUDENT ACTION' : actions.map((a) => TYPE_LABEL[a].toUpperCase()).join(', ')}, BY DATE, DAY BY ${
        columnsBy === 'campus'
          ? 'CAMPUS'
          : columnsBy === 'section'
            ? 'CLASS AND SECTION'
            : 'CLASS'
      }`,
    ];
    if (query.class_id?.length) {
      const rows = await this.prisma.classes.findMany({
        where: { id: { in: query.class_id } },
        select: { description: true },
      });
      filterLines.unshift(
        `CLASS: ${rows.map((r) => r.description.toUpperCase()).join(', ')}`,
      );
    }
    if (query.section_id?.length) {
      const rows = await this.prisma.sections.findMany({
        where: { id: { in: query.section_id } },
        select: { description: true },
      });
      filterLines.unshift(
        `SECTION: ${rows.map((r) => r.description.toUpperCase()).join(', ')}`,
      );
    }

    const classes = new Map<number, string>();
    for (const e of events)
      if (e.class_id != null) classes.set(e.class_id, e.class_name ?? '');
    writeSchoolSheets(workbook, sheets, {
      reportTitle: title,
      heading: {
        ...defaulterSheetHeading(
          [...classes].map(([class_id, class_name]) => ({
            class_id,
            class_name,
          })),
          Boolean(query.class_id?.length),
          opts.to,
        ),
        session: sessionsLine(opts.from, opts.to),
      },
      periodLine: `FROM ${this.reports.longDate(opts.from)} TO ${this.reports.longDate(opts.to)}`,
      filterLines: [...filterLines, ...notes.map((n) => n.toUpperCase())],
      exportDate: today,
      generatedLine: `GENERATED ON ${this.reports.pktDateTime(new Date())} BY ${this.reports.staffLabel(user)}`,
      columns: [],
    });
    return schoolWorkbookFile(
      workbook,
      query,
      basename,
      title,
      'Pick fewer classes, or export Excel.',
    );
  }

  /**
   * TAFSD-734: every chosen action in the dates, placed where it happened,
   * limited to the caller's scope and the campus / class / section filters.
   */
  private async loadGlance(query: GlanceQueryDto, user: IJwtStaffPayload) {
    const today = pktDate(new Date());
    const opts = {
      from: query.from ?? sessionStartFor(today),
      to: query.to ?? today,
    };
    if (opts.from > opts.to)
      throw new BadRequestException('The start date is after the end date.');
    const actions = glanceActions(query.action);
    const wanted = new Set<GlanceAction>(actions);
    const scope = await this.students.buildStudentsWhere({} as GetStudentsDto);
    const notes: string[] = [];
    const events: MovementEvent[] = [];

    if (wanted.has('ADMITTED')) {
      const admitted = await this.admissions(scope, {
        ...opts,
        measure: 'admissions',
        rows: 'class',
        period: 'session',
      });
      events.push(...admitted);
      if (admitted.some((e) => e.class_id == null))
        notes.push(
          'Class not recorded: admitted before class history was kept, so the class they joined is not known',
        );
    }
    if (wanted.has('SOFT_ADMISSION'))
      events.push(...(await this.softAdmissions(scope, opts)));

    const history = HISTORY_ACTIONS.filter((a) => wanted.has(a));
    if (history.length) {
      const found = await this.history(scope, opts, history);
      events.push(...found);
      const first = await this.prisma.student_progression_periods.aggregate({
        where: { change_type: { in: [...history] } },
        _min: { valid_from: true },
      });
      const since = first._min.valid_from
        ? pktDate(first._min.valid_from)
        : null;
      if (since && opts.from < since)
        notes.push(
          `${history.map((a) => TYPE_LABEL[a]).join(', ')}: recorded from ${dmy(since)}, so nothing before that is counted`,
        );
      const bulk = found.filter((e) => e.bulk);
      if (bulk.length) {
        const days = [...new Set(bulk.map((e) => dmy(e.date)))];
        notes.push(
          `${bulk.length.toLocaleString()} ${bulk.length === 1 ? 'was' : 'were'} recorded in bulk when student history began (${
            days.length > 3 ? `${days.length} days` : days.join(', ')
          }), so ${bulk.length === 1 ? 'it shows' : 'they show'} on the day recorded, not the day it happened`,
        );
      }
    }

    return {
      opts,
      today,
      notes,
      actions,
      events: this.visible(events, user, query),
    };
  }

  /** The events the caller may see, at the campuses / classes / sections chosen. */
  private visible(
    events: MovementEvent[],
    user: IJwtStaffPayload,
    query: { campus_id?: number[]; class_id?: number[]; section_id?: number[] },
  ): MovementEvent[] {
    const campusIds = query.campus_id?.length ? new Set(query.campus_id) : null;
    const classIds = query.class_id?.length ? new Set(query.class_id) : null;
    const sectionIds = query.section_id?.length
      ? new Set(query.section_id)
      : null;
    return events.filter(
      (e) =>
        this.scope.canSeeStudent(user, {
          campus_id: e.campus_id,
          class_id: e.class_id,
          section_id: e.section_id ?? null,
          segment_id: e.segment_id ?? null,
        }) &&
        (!campusIds || (e.campus_id != null && campusIds.has(e.campus_id))) &&
        (!classIds || (e.class_id != null && classIds.has(e.class_id))) &&
        (!sectionIds || (e.section_id != null && sectionIds.has(e.section_id))),
    );
  }

  /** What the columns are, and the classes / campuses shown even when empty. */
  private async glanceLayout(query: GlanceQueryDto) {
    const columns = query.columns ?? 'class';
    const links = await this.glanceLinks(query);
    let campuses: GlanceCampus[] = [];
    if (columns === 'campus') {
      const ids = [...new Set(links.map((l) => l.campus_id))];
      const rows = await this.prisma.campuses.findMany({
        where: { id: { in: query.campus_id?.length ? query.campus_id : ids } },
        select: { id: true, campus_name: true },
      });
      campuses = rows.map((r) => ({ id: r.id, name: r.campus_name.trim() }));
    }
    return {
      columns,
      classes: glanceClassesOf(links),
      campuses,
    } satisfies {
      columns: GlanceColumns;
      classes: GlanceClass[];
      campuses: GlanceCampus[];
    };
  }

  /** The classes each chosen campus runs (every campus when none chosen). */
  private glanceLinks(query: GlanceQueryDto): Promise<GlanceLink[]> {
    return this.prisma.campus_classes.findMany({
      where: {
        OR: [{ is_active: true }, { is_active: null }],
        ...(query.campus_id?.length
          ? { campus_id: { in: query.campus_id } }
          : {}),
        ...(query.class_id?.length ? { class_id: { in: query.class_id } } : {}),
      },
      select: {
        campus_id: true,
        class_id: true,
        classes: { select: { description: true } },
      },
    });
  }

  /**
   * TAFSD-734: soft admissions, each Form #1 registration on the day it was
   * made. Legacy students entered with an old CC, and students already
   * admitted before the form was filled (the bulk imports), are not soft
   * admissions and are left out. Placed in the class they first joined when
   * that was recorded soon after, else where the student is now.
   */
  private async softAdmissions(
    scope: object,
    o: { from: string; to: string },
  ): Promise<MovementEvent[]> {
    const rows = await this.prisma.student_admissions.findMany({
      where: {
        is_readmission: false,
        application_date: {
          gte: new Date(`${o.from}T00:00:00+05:00`),
          lte: new Date(`${o.to}T23:59:59.999+05:00`),
        },
        students: { is: scope },
      },
      orderBy: { application_date: 'asc' },
      select: {
        application_date: true,
        students: {
          select: {
            cc: true,
            full_name: true,
            gr_number: true,
            status: true,
            doa: true,
            campus_id: true,
            class_id: true,
            section_id: true,
            campuses: { select: { campus_name: true } },
            classes: { select: { description: true, segment_id: true } },
            sections: { select: { description: true } },
            student_progression_periods: {
              orderBy: { valid_from: 'asc' },
              take: 1,
              select: {
                valid_from: true,
                campus_id: true,
                class_id: true,
                section_id: true,
                campuses: { select: { campus_name: true } },
                classes: { select: { description: true, segment_id: true } },
                sections: { select: { description: true } },
              },
            },
          },
        },
      },
    });
    const legacy = new Set(
      (
        await this.prisma.audit_logs.findMany({
          where: {
            action: 'LEGACY_ENROLLMENT',
            student_id: { in: [...new Set(rows.map((r) => r.students.cc))] },
          },
          select: { student_id: true },
        })
      ).map((l) => l.student_id),
    );
    const seen = new Set<number>();
    const out: MovementEvent[] = [];
    for (const r of rows) {
      const s = r.students;
      if (!r.application_date || seen.has(s.cc) || legacy.has(s.cc)) continue;
      const date = pktDate(r.application_date);
      // Admitted before they applied: an imported student, not a soft admission.
      if (s.doa && ymd(s.doa) < date) continue;
      seen.add(s.cc);
      const first = s.student_progression_periods[0];
      const known =
        first &&
        pktDate(first.valid_from) <= addDays(date, ADMISSION_CLASS_WINDOW_DAYS);
      out.push({
        type: 'SOFT_ADMISSION',
        date,
        cc: s.cc,
        full_name: s.full_name,
        gr_number: s.gr_number ?? null,
        campus_id: known ? first.campus_id : s.campus_id,
        campus:
          (known
            ? first.campuses?.campus_name
            : s.campuses?.campus_name
          )?.trim() ?? null,
        class_id: known ? first.class_id : s.class_id,
        class_name: known
          ? (first.classes?.description ?? null)
          : (s.classes?.description ?? null),
        section: known
          ? (first.sections?.description ?? null)
          : (s.sections?.description ?? null),
        section_id: known ? first.section_id : s.section_id,
        segment_id: known
          ? (first.classes?.segment_id ?? null)
          : (s.classes?.segment_id ?? null),
        status: String(s.status),
        note: null,
      });
    }
    return out;
  }

  // ─── Loading ────────────────────────────────────────────────────────────────

  private departures(query: MovementQueryDto): DepartureType[] {
    return query.departures?.length ? query.departures : ['LEFT'];
  }

  private async load(query: MovementQueryDto, user: IJwtStaffPayload) {
    const today = pktDate(new Date());
    const opts: MovementOptions = {
      measure: query.measure ?? 'both',
      rows: query.rows ?? 'class',
      period: query.period ?? 'month',
      from: query.from ?? sessionStartFor(today),
      to: query.to ?? today,
    };
    if (opts.from > opts.to)
      throw new BadRequestException('The start date is after the end date.');
    const periods = periodsBetween(opts.from, opts.to, opts.period).length;
    if (periods > MAX_PERIODS)
      throw new BadRequestException(
        `That is ${periods} ${opts.period === 'month' ? 'months' : 'sessions'}; the most one report shows is ${MAX_PERIODS}. Pick sessions instead of months, or a shorter date range.`,
      );

    // Every status (a student who left still counts). TAFSD-573: the caller's
    // scope is checked on each event's own placement below (where the student
    // was admitted or left from), not on where the student is today.
    const scope = await this.students.buildStudentsWhere({} as GetStudentsDto);
    const campusIds = query.campus_id?.length ? query.campus_id : null;
    const classIds = query.class_id?.length ? new Set(query.class_id) : null;
    const notes: string[] = [];

    const events: MovementEvent[] = [];
    if (opts.measure !== 'withdrawals') {
      const admitted = await this.admissions(scope, opts);
      events.push(...admitted);
      if (opts.rows === 'class' && admitted.some((e) => e.class_id == null))
        notes.push(
          'Class not recorded: admitted before class history was kept, so the class they joined is not known',
        );
    }
    if (opts.measure !== 'admissions') {
      const departures = this.departures(query);
      events.push(...(await this.withdrawals(scope, opts, departures)));
      const first = await this.prisma.student_progression_periods.aggregate({
        where: { change_type: { in: [...DEPARTURE_TYPES] } },
        _min: { valid_from: true },
      });
      const since = first._min.valid_from
        ? pktDate(first._min.valid_from)
        : null;
      if (since && opts.from < since)
        notes.push(
          `Leaving dates are recorded from ${dmy(since)}; students who left before that are counted on the day they were marked as left`,
        );
    }

    return {
      opts,
      today,
      notes,
      events: events.filter(
        (e) =>
          this.scope.canSeeStudent(user, {
            campus_id: e.campus_id,
            class_id: e.class_id,
            section_id: e.section_id ?? null,
            segment_id: e.segment_id ?? null,
          }) &&
          (!campusIds ||
            (e.campus_id != null && campusIds.includes(e.campus_id))) &&
          (!classIds || (e.class_id != null && classIds.has(e.class_id))),
      ),
    };
  }

  private async admissions(
    scope: object,
    o: MovementOptions,
  ): Promise<MovementEvent[]> {
    const rows = await this.prisma.students.findMany({
      where: {
        AND: [
          scope,
          {
            doa: {
              gte: new Date(`${o.from}T00:00:00Z`),
              lte: new Date(`${o.to}T00:00:00Z`),
            },
          },
        ],
      },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        status: true,
        doa: true,
        campus_id: true,
        campuses: { select: { campus_name: true } },
        student_progression_periods: {
          orderBy: { valid_from: 'asc' },
          take: 1,
          select: {
            valid_from: true,
            campus_id: true,
            class_id: true,
            section_id: true,
            campuses: { select: { campus_name: true } },
            classes: { select: { description: true, segment_id: true } },
            sections: { select: { description: true } },
          },
        },
      },
    });
    return rows.map((s) => {
      const date = ymd(s.doa!);
      const first = s.student_progression_periods[0];
      const known =
        first &&
        pktDate(first.valid_from) <= addDays(date, ADMISSION_CLASS_WINDOW_DAYS);
      return {
        type: 'ADMITTED' as const,
        date,
        cc: s.cc,
        full_name: s.full_name,
        gr_number: s.gr_number ?? null,
        campus_id: known ? first.campus_id : s.campus_id,
        campus:
          (known
            ? first.campuses?.campus_name
            : s.campuses?.campus_name
          )?.trim() ?? null,
        class_id: known ? first.class_id : null,
        class_name: known ? (first.classes?.description ?? null) : null,
        section: known ? (first.sections?.description ?? null) : null,
        section_id: known ? first.section_id : null,
        segment_id: known ? (first.classes?.segment_id ?? null) : null,
        status: String(s.status),
        note: null,
      };
    });
  }

  private withdrawals(
    scope: object,
    o: MovementOptions,
    departures: DepartureType[],
  ): Promise<MovementEvent[]> {
    return this.history(scope, o, departures);
  }

  /**
   * Each time a student's history opened a period with one of these changes,
   * on the date it was recorded, in the campus and class it placed them in
   * (for a departure, the one they left from). A departure that was undone
   * (reinstated) doesn't count.
   */
  private async history(
    scope: object,
    o: { from: string; to: string },
    types: readonly HistoryAction[],
  ): Promise<MovementEvent[]> {
    const periods = await this.prisma.student_progression_periods.findMany({
      where: {
        change_type: { in: [...types] },
        valid_from: {
          gte: new Date(`${o.from}T00:00:00+05:00`),
          lte: new Date(`${o.to}T23:59:59.999+05:00`),
        },
        students: { is: scope },
      },
      select: {
        student_cc: true,
        change_type: true,
        changed_by: true,
        valid_from: true,
        valid_to: true,
        notes: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        campuses: { select: { campus_name: true } },
        classes: { select: { description: true, segment_id: true } },
        sections: { select: { description: true } },
        students: {
          select: { full_name: true, gr_number: true, status: true },
        },
      },
    });
    // A departure undone by a reinstatement (the next period) never happened.
    const reinstated = await this.prisma.student_progression_periods.findMany({
      where: {
        change_type: 'REINSTATED',
        student_cc: { in: [...new Set(periods.map((p) => p.student_cc))] },
      },
      select: { student_cc: true, valid_from: true },
    });
    const undone = new Set(
      reinstated.map((r) => `${r.student_cc}@${r.valid_from.getTime()}`),
    );
    const departure = new Set<string>(DEPARTURE_TYPES);
    return periods
      .filter(
        (p) =>
          !departure.has(p.change_type) ||
          !p.valid_to ||
          !undone.has(`${p.student_cc}@${p.valid_to.getTime()}`),
      )
      .map((p) => ({
        type: p.change_type as HistoryAction,
        date: pktDate(p.valid_from),
        cc: p.student_cc,
        full_name: p.students.full_name,
        gr_number: p.students.gr_number ?? null,
        campus_id: p.campus_id,
        campus: p.campuses?.campus_name?.trim() ?? null,
        class_id: p.class_id,
        class_name: p.classes?.description ?? null,
        section: p.sections?.description ?? null,
        section_id: p.section_id,
        segment_id: p.classes?.segment_id ?? null,
        status: String(p.students.status),
        note: p.notes?.trim() || null,
        bulk: isBulk(p.changed_by),
      }));
  }

  // ─── Excel / PDF ────────────────────────────────────────────────────────────

  private summarySheets(
    grid: ReturnType<typeof buildMovementGrid>,
    o: MovementOptions,
    tabs: Map<string, string>,
  ): SchoolSheet[] {
    const columns: SchoolSheetColumn[] = [
      ...grid.columns.map((c) => ({
        header: c.label.toUpperCase(),
        key: c.key,
        width: 9,
        total: true,
        group: c.group?.toUpperCase(),
      })),
      {
        header: o.measure === 'both' ? 'NET' : 'TOTAL',
        key: 'total',
        width: 10,
        total: true,
      },
    ];
    const toRecord = (r: StrengthRow) => {
      const out: Record<string, string | number> = {
        label: r.label.toUpperCase(),
        total: r.total,
      };
      for (const c of grid.columns) out[c.key] = r.counts[c.key] ?? 0;
      return out;
    };
    const campuses = grid.rows.filter((r) => r.level === 'campus');
    if (o.rows === 'campus')
      return [
        {
          tab: 'Admissions and Withdrawals',
          campus: 'ALL CAMPUSES',
          columns: [{ header: 'CAMPUS', key: 'label', width: 26 }, ...columns],
          rows: campuses.map(toRecord),
        },
      ];
    return campuses.map((c) => ({
      tab: tabs.get(c.label) ?? c.label.slice(0, 31),
      campus: campusLine(c.label),
      columns: [{ header: 'CLASS', key: 'label', width: 18 }, ...columns],
      rows: grid.rows
        .filter((r) => r.level === 'class' && r.campus_id === c.campus_id)
        .map(toRecord),
    }));
  }

  /** Per campus, class by class: every admission and withdrawal, by date. */
  private listSheets(
    events: MovementEvent[],
    tabs: Map<string, string>,
  ): SchoolSheet[] {
    const byCampus = new Map<string, MovementEvent[]>();
    for (const e of events) {
      const c = e.campus ?? 'No campus';
      byCampus.set(c, [...(byCampus.get(c) ?? []), e]);
    }
    const columns: SchoolSheetColumn[] = [
      { header: 'DATE', key: 'date', width: 12 },
      { header: 'ADMITTED / LEFT', key: 'type', width: 12 },
      { header: 'SECTION', key: 'section', width: 9 },
      { header: 'GR NO', key: 'gr', width: 10 },
      { header: 'CC', key: 'cc', width: 8 },
      { header: 'STUDENT NAME', key: 'name', width: 30 },
      { header: 'STATUS NOW', key: 'status', width: 12 },
      { header: 'REASON', key: 'note', width: 36 },
    ];
    return [...byCampus.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((campus) => {
        const list = byCampus
          .get(campus)!
          .sort(
            (a, b) =>
              (a.class_id ?? Number.MAX_SAFE_INTEGER) -
                (b.class_id ?? Number.MAX_SAFE_INTEGER) ||
              a.date.localeCompare(b.date) ||
              (a.full_name ?? '').localeCompare(b.full_name ?? ''),
          );
        const groups = new Map<string, SchoolSheetGroup>();
        for (const e of list) {
          const label = (e.class_name ?? 'Class not recorded').toUpperCase();
          const g = groups.get(label) ?? { label, rows: [] };
          g.rows.push({
            date: dmy(e.date),
            type: TYPE_LABEL[e.type].toUpperCase(),
            section: (e.section ?? '').toUpperCase(),
            gr: e.gr_number ?? '',
            cc: e.cc,
            name: (e.full_name ?? `CC ${e.cc}`).toUpperCase(),
            status: e.status.replace(/_/g, ' '),
            note: (e.note ?? '').toUpperCase(),
          });
          groups.set(label, g);
        }
        const out = [...groups.values()];
        return {
          tab: `${(tabs.get(campus) ?? campus).slice(0, 26)} LIST`,
          campus: campusLine(campus),
          columns,
          rows: out.flatMap((g) => g.rows),
          groups: out,
          rowNoun: ['STUDENT', 'STUDENTS'] as [string, string],
        };
      });
  }

  /** The filters and layout in words, under the title block. */
  private async filterLines(
    query: MovementQueryDto,
    o: MovementOptions,
    list: boolean,
  ): Promise<string[]> {
    const lines: string[] = [];
    if (query.campus_id?.length) {
      const rows = await this.prisma.campuses.findMany({
        where: { id: { in: query.campus_id } },
        select: { campus_name: true },
      });
      lines.push(
        `CAMPUS: ${rows.map((r) => r.campus_name.toUpperCase()).join(', ')}`,
      );
    }
    if (query.class_id?.length) {
      const rows = await this.prisma.classes.findMany({
        where: { id: { in: query.class_id } },
        select: { description: true },
      });
      lines.push(
        `CLASS: ${rows.map((r) => r.description.toUpperCase()).join(', ')}`,
      );
    }
    const left = this.departures(query)
      .map((d) => TYPE_LABEL[d].toUpperCase())
      .join(', ');
    lines.push(
      o.measure === 'admissions'
        ? 'ADMISSIONS (BY DATE OF ADMISSION)'
        : o.measure === 'withdrawals'
          ? `WITHDRAWALS: ${left}`
          : `ADMISSIONS AND WITHDRAWALS (${left}), WITH THE NET CHANGE`,
    );
    if (!list)
      lines.push(
        `BY ${o.rows === 'campus' ? 'CAMPUS' : 'CLASS'}, ${o.period === 'month' ? 'MONTH BY MONTH' : 'SESSION BY SESSION'}`,
      );
    else lines.push('STUDENT LIST');
    return lines;
  }
}
