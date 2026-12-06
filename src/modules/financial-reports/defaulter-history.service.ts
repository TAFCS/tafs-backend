import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { PrismaService } from '../../../prisma/prisma.service';
import { applyStudentScope } from '../../common/staff-scope';
import { ScopeService } from '../../common/scope/scope.service';
import { buildGraduationFilterWhere } from '../../common/utils/graduation-filter.util';
import { createPaginationMeta } from '../../utils/serializer.util';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { categoryFlagWhere } from '../students/student-benefits';
import {
  buildDefaulterSnapshotRows,
  compareSnapshots,
  dateKey,
  dateOnly,
  filterSnapshotRows,
  rowFromStored,
  snapshotTotals,
  sortSnapshotRows,
  writeDefaulterSnapshot,
  type DefaulterChange,
  type DefaulterSnapshotRow,
  type SnapshotRowFilters,
  type SnapshotSource,
} from './defaulter-history';
import { SEVERITY_BANDS } from './defaulter-severity';
import type {
  DefaulterAsOfQueryDto,
  DefaulterCompareQueryDto,
  DefaulterHistoryFilterDto,
  ExportDefaulterAsOfQueryDto,
  ExportDefaulterCompareQueryDto,
} from './dto/defaulter-history.dto';
import type { ExportFile } from './financial-reports.service';

const NOT_SET_UP = 'Defaulter history is not set up yet. Ask an administrator to run the database update.';

/** Prisma's "table does not exist" — the migration hasn't run on this database. */
export function isMissingTableError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2021') return true;
    if (err.code === 'P2010' && /42P01/.test(JSON.stringify(err.meta ?? {}))) return true;
  }
  return /relation "?(public\.)?"?defaulter_snapshot/i.test(String((err as Error)?.message ?? ''));
}

type LoadedDay = { date: string; source: 'snapshot' | 'live'; rows: DefaulterSnapshotRow[] };

/**
 * TAFSD-675: the Defaulters list as it stood on a past day, and what changed
 * between two days. See defaulter-history.ts for why it is captured rather
 * than rebuilt.
 */
@Injectable()
export class DefaulterHistoryService {
  private readonly logger = new Logger(DefaulterHistoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
  ) {}

  /** Today as YYYY-MM-DD in Pakistan time, whatever the server's timezone. */
  todayPkt(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
  }

  /** Captured days, oldest first. A day missing from the list was never captured. */
  async snapshotDates() {
    const today = this.todayPkt();
    try {
      const runs = await this.prisma.defaulter_snapshot_runs.findMany({
        orderBy: { snapshot_date: 'asc' },
        select: { snapshot_date: true, row_count: true, source: true },
      });
      const dates = runs.map((r) => ({
        date: dateKey(r.snapshot_date),
        row_count: r.row_count,
        source: r.source,
      }));
      return { dates, first: dates[0]?.date ?? null, last: dates.at(-1)?.date ?? null, today };
    } catch (err) {
      if (isMissingTableError(err)) return { dates: [], first: null, last: null, today, set_up: false };
      throw err;
    }
  }

  /** Builds today's list and stores it. Used by the nightly cron. */
  async captureToday(source: SnapshotSource = 'nightly'): Promise<number | null> {
    const today = this.todayPkt();
    const rows = await buildDefaulterSnapshotRows(this.prisma, today);
    try {
      return await writeDefaulterSnapshot(this.prisma, today, rows, source);
    } catch (err) {
      if (isMissingTableError(err)) {
        this.logger.warn('defaulter_snapshots does not exist yet; skipping the nightly capture.');
        return null;
      }
      throw err;
    }
  }

  async asOf(query: DefaulterAsOfQueryDto, user: IJwtStaffPayload) {
    const { day, rows } = await this.filteredDay(query.date, query, user);
    const sorted = sortSnapshotRows(rows, query.sort_by, query.sort_dir);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    return {
      date: day.date,
      source: day.source,
      items: sorted.slice((page - 1) * limit, page * limit),
      pagination: createPaginationMeta(page, limit, sorted.length),
      totals: snapshotTotals(sorted),
    };
  }

  async exportAsOf(query: ExportDefaulterAsOfQueryDto, user: IJwtStaffPayload): Promise<ExportFile> {
    const { day, rows } = await this.filteredDay(query.date, query, user);
    const sorted = sortSnapshotRows(rows, query.sort_by, query.sort_dir);
    const base = `defaulters-as-of-${day.date}`;
    const title = `Defaulters as of ${formatDay(day.date)}`;
    if (query.format === 'csv') {
      return csvFile(`${base}.csv`, [ROW_HEADERS, ...sorted.map((r, i) => rowCells(r, i + 1))]);
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Defaulters');
    writeHeading(ws, title, day.source === 'live' ? 'Live list' : 'As captured at the end of that day', ROW_HEADERS.length);
    writeTable(ws, ROW_HEADERS, sorted.map((r, i) => rowCells(r, i + 1)), ROW_WIDTHS, ROW_MONEY_COLUMNS);
    const totals = snapshotTotals(sorted);
    ws.addRow([]);
    ws.addRow(['', '', 'TOTAL', '', '', '', '', '', '', '', totals.arrears_outstanding, totals.lps]).font = { bold: true };
    return xlsxFile(`${base}.xlsx`, wb);
  }

  async compare(query: DefaulterCompareQueryDto, user: IJwtStaffPayload) {
    const { from, to, result } = await this.compareDays(query, user);
    return { from: from.date, to: to.date, from_source: from.source, to_source: to.source, ...result };
  }

  async exportCompare(query: ExportDefaulterCompareQueryDto, user: IJwtStaffPayload): Promise<ExportFile> {
    const { from, to, result } = await this.compareDays(query, user);
    const base = `defaulters-compare-${from.date}-to-${to.date}`;
    const groups: Array<{ label: string; sheet: string; items: DefaulterChange[] }> = [
      { label: 'Became defaulter', sheet: 'Became defaulters', items: result.became },
      { label: 'Cleared', sheet: 'Cleared', items: result.cleared },
      { label: 'Amount changed', sheet: 'Amount changed', items: result.changed },
    ];
    if (query.format === 'csv') {
      const lines: Array<Array<string | number>> = [['Change', ...CHANGE_HEADERS]];
      for (const g of groups) g.items.forEach((c, i) => lines.push([g.label, ...changeCells(c, i + 1)]));
      return csvFile(`${base}.csv`, lines);
    }
    const wb = new ExcelJS.Workbook();
    const subtitle = `${formatDay(from.date)} compared with ${formatDay(to.date)}`;
    for (const g of groups) {
      const ws = wb.addWorksheet(g.sheet);
      writeHeading(ws, `Defaulters — ${g.sheet.toLowerCase()} (${g.items.length})`, subtitle, CHANGE_HEADERS.length);
      writeTable(ws, CHANGE_HEADERS, g.items.map((c, i) => changeCells(c, i + 1)), CHANGE_WIDTHS, CHANGE_MONEY_COLUMNS);
    }
    return xlsxFile(`${base}.xlsx`, wb);
  }

  // ---------------------------------------------------------------------------

  private async compareDays(query: DefaulterCompareQueryDto, user: IJwtStaffPayload) {
    if (query.from > query.to) throw new BadRequestException('The first date must be on or before the second.');
    const filters = await this.rowFilters(query, user);
    const [from, to] = await Promise.all([this.loadDay(query.from), this.loadDay(query.to)]);
    return { from, to, result: compareSnapshots(from.rows, to.rows, filters) };
  }

  private async filteredDay(date: string | undefined, query: DefaulterHistoryFilterDto, user: IJwtStaffPayload) {
    const filters = await this.rowFilters(query, user);
    const day = await this.loadDay(date);
    return { day, rows: filterSnapshotRows(day.rows, filters) };
  }

  /** Today (or no date) is computed live; a past day is read from the snapshot. */
  private async loadDay(date: string | undefined): Promise<LoadedDay> {
    const today = this.todayPkt();
    const day = date ?? today;
    if (day > today) throw new BadRequestException('That date is in the future.');
    if (day === today) {
      return { date: day, source: 'live', rows: await buildDefaulterSnapshotRows(this.prisma, today) };
    }
    try {
      const run = await this.prisma.defaulter_snapshot_runs.findUnique({
        where: { snapshot_date: dateOnly(day) },
        select: { snapshot_date: true },
      });
      if (!run) {
        throw new NotFoundException(`No defaulter list was saved for ${formatDay(day)}. Pick another date.`);
      }
      const stored = await this.prisma.defaulter_snapshots.findMany({ where: { snapshot_date: dateOnly(day) } });
      return { date: day, source: 'snapshot', rows: stored.map(rowFromStored) };
    } catch (err) {
      if (isMissingTableError(err)) throw new BadRequestException(NOT_SET_UP);
      throw err;
    }
  }

  /**
   * The caller's scope and the filters a stored row can't answer (fee
   * endowment, complementary, graduation) become a set of allowed students,
   * read from the students table. applyStudentScope still throws for an
   * out-of-scope campus / class filter, as on the live list.
   */
  private async rowFilters(query: DefaulterHistoryFilterDto, user: IJwtStaffPayload): Promise<SnapshotRowFilters> {
    const legacy = applyStudentScope(user, {}, { campus_id: query.campus_id, class_id: query.class_id });
    const universal = this.scope.whereForStudents(user);
    const extra: Prisma.studentsWhereInput[] = [
      ...buildGraduationFilterWhere(query.graduated_from_class_id, query.graduated_year_range),
      ...(query.is_fee_endowment !== undefined ? [categoryFlagWhere('FEE_ENDOWMENT', query.is_fee_endowment)] : []),
      ...(query.is_complementary !== undefined ? [categoryFlagWhere('COMPLEMENTARY', query.is_complementary)] : []),
    ];
    const restricted = Object.keys(legacy).length > 0 || Object.keys(universal).length > 0 || extra.length > 0;
    let allowed: Set<number> | null = null;
    if (restricted) {
      const students = await this.prisma.students.findMany({
        where: { AND: [legacy, universal, ...extra] },
        select: { cc: true },
      });
      allowed = new Set(students.map((s) => s.cc));
    }
    return {
      campus_id: query.campus_id,
      class_id: query.class_id,
      section_id: query.section_id,
      segment_id: query.segment_id,
      student_status: query.student_status,
      category: query.category,
      severity: query.severity,
      min_months_behind: query.min_months_behind,
      max_months_behind: query.max_months_behind,
      allowed_student_ids: allowed,
    };
  }
}

// --- export helpers -----------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function monthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m - 1]} ${String(y).slice(-2)}`;
}

const SEVERITY_LABEL = new Map<string, string>(SEVERITY_BANDS.map((b) => [b.id, b.label]));

const ROW_HEADERS = [
  'S.No', 'CC', 'GR', 'Name', 'Campus', 'Class', 'Section', 'Status', 'Severity',
  'Months behind', 'Arrears outstanding', 'LPS', 'Arrear months',
];
const ROW_WIDTHS = [6, 8, 10, 28, 18, 10, 9, 12, 13, 9, 14, 10, 30];
const ROW_MONEY_COLUMNS = [11, 12];

function rowCells(r: DefaulterSnapshotRow, sno: number): Array<string | number> {
  return [
    sno, r.student_id, r.gr_number ?? '', r.student_name, r.campus, r.class_name, r.section,
    r.student_status ?? '', SEVERITY_LABEL.get(r.severity) ?? r.severity, r.months_behind,
    r.arrears_outstanding, r.lps, r.arrear_months.map(monthLabel).join(', '),
  ];
}

const CHANGE_HEADERS = [
  'S.No', 'CC', 'GR', 'Name', 'Campus', 'Class', 'Section',
  'Months behind (before)', 'Months behind (after)', 'Owed (before)', 'Owed (after)', 'Change',
  'Severity (before)', 'Severity (after)',
];
const CHANGE_WIDTHS = [6, 8, 10, 28, 18, 10, 9, 11, 11, 14, 14, 14, 13, 13];
const CHANGE_MONEY_COLUMNS = [10, 11, 12];

function changeCells(c: DefaulterChange, sno: number): Array<string | number> {
  return [
    sno, c.student_id, c.gr_number ?? '', c.student_name, c.campus, c.class_name, c.section,
    c.from?.months_behind ?? '', c.to?.months_behind ?? '',
    c.from?.arrears_outstanding ?? 0, c.to?.arrears_outstanding ?? 0, c.arrears_change,
    c.from ? SEVERITY_LABEL.get(c.from.severity) ?? c.from.severity : '',
    c.to ? SEVERITY_LABEL.get(c.to.severity) ?? c.to.severity : '',
  ];
}

function writeHeading(ws: ExcelJS.Worksheet, title: string, subtitle: string, span: number) {
  ws.addRow([title]).font = { bold: true, size: 14 };
  ws.addRow([subtitle]).font = { italic: true, color: { argb: 'FF555555' } };
  ws.mergeCells(1, 1, 1, span);
  ws.mergeCells(2, 1, 2, span);
  ws.addRow([]);
}

function writeTable(
  ws: ExcelJS.Worksheet,
  headers: string[],
  rows: Array<Array<string | number>>,
  widths: number[],
  moneyColumns: number[],
) {
  const header = ws.addRow(headers);
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
    cell.border = { bottom: { style: 'thin' } };
    cell.alignment = { wrapText: true, vertical: 'middle' };
  });
  for (const r of rows) ws.addRow(r);
  widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  for (const c of moneyColumns) ws.getColumn(c).numFmt = '#,##0;[Red]-#,##0';
  ws.views = [{ state: 'frozen', ySplit: header.number }];
  if (rows.length === 0) ws.addRow(['Nobody.']);
}

async function xlsxFile(filename: string, wb: ExcelJS.Workbook): Promise<ExportFile> {
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return {
    buffer,
    filename,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
}

function csvFile(filename: string, lines: Array<Array<string | number>>): ExportFile {
  const cell = (v: string | number) => {
    const text = String(v ?? '');
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const body = lines.map((l) => l.map(cell).join(',')).join('\r\n');
  return { buffer: Buffer.from(`﻿${body}\r\n`, 'utf8'), filename, contentType: 'text/csv; charset=utf-8' };
}
