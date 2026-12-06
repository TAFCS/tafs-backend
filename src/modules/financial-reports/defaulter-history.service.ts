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
  formatPktTime,
  pktDateOf,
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

type LoadedList = {
  snapshot_id: number | null;
  date: string;
  taken_at: Date;
  source: 'live' | SnapshotSource;
  rows: DefaulterSnapshotRow[];
};

const listInfo = (l: LoadedList) => ({
  snapshot_id: l.snapshot_id,
  date: l.date,
  taken_at: l.taken_at.toISOString(),
  source: l.source,
});

/**
 * TAFSD-675: the Defaulters list as it stood at a saved moment, and what
 * changed between two. See defaulter-history.ts for why lists are saved
 * rather than rebuilt. A day can hold several saved lists (the 00:00 and
 * 16:00 backups, the 23:30 nightly capture); each carries its exact time.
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
    return pktDateOf(new Date());
  }

  /** Every saved list, grouped by Pakistan day, oldest first. */
  async snapshots() {
    const now = new Date();
    const base = { today: pktDateOf(now), now: now.toISOString() };
    try {
      const runs = await this.prisma.defaulter_snapshot_runs.findMany({
        orderBy: { taken_at: 'asc' },
        select: { id: true, snapshot_date: true, taken_at: true, source: true, row_count: true },
      });
      const days: Array<{ date: string; snapshots: Array<{ id: number; taken_at: string; source: string; row_count: number }> }> = [];
      for (const r of runs) {
        const date = dateKey(r.snapshot_date);
        if (days.at(-1)?.date !== date) days.push({ date, snapshots: [] });
        days.at(-1)!.snapshots.push({ id: r.id, taken_at: r.taken_at.toISOString(), source: r.source, row_count: r.row_count });
      }
      return { set_up: true, ...base, days };
    } catch (err) {
      if (isMissingTableError(err)) return { set_up: false, ...base, days: [] };
      throw err;
    }
  }

  /** Builds the list as it stands now and saves it. Used by the nightly cron. */
  async captureNow(source: SnapshotSource = 'nightly') {
    const takenAt = new Date();
    const rows = await buildDefaulterSnapshotRows(this.prisma, pktDateOf(takenAt));
    try {
      return await writeDefaulterSnapshot(this.prisma, { takenAt, source }, rows);
    } catch (err) {
      if (isMissingTableError(err)) {
        this.logger.warn('defaulter_snapshots does not exist yet; skipping the nightly capture.');
        return null;
      }
      throw err;
    }
  }

  async asOf(query: DefaulterAsOfQueryDto, user: IJwtStaffPayload) {
    const { list, rows } = await this.filteredList(query, user);
    const sorted = sortSnapshotRows(rows, query.sort_by, query.sort_dir);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    return {
      ...listInfo(list),
      items: sorted.slice((page - 1) * limit, page * limit),
      pagination: createPaginationMeta(page, limit, sorted.length),
      totals: snapshotTotals(sorted),
    };
  }

  async exportAsOf(query: ExportDefaulterAsOfQueryDto, user: IJwtStaffPayload): Promise<ExportFile> {
    const { list, rows } = await this.filteredList(query, user);
    const sorted = sortSnapshotRows(rows, query.sort_by, query.sort_dir);
    const base = `defaulters-as-of-${fileStamp(list.taken_at)}`;
    if (query.format === 'csv') {
      return csvFile(`${base}.csv`, [ROW_HEADERS, ...sorted.map((r, i) => rowCells(r, i + 1))]);
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Defaulters');
    writeHeading(ws, `AS OF ${formatPktTime(list.taken_at).toUpperCase()}`, sourceLine(list), ROW_HEADERS.length);
    writeTable(ws, ROW_HEADERS, sorted.map((r, i) => rowCells(r, i + 1)), ROW_WIDTHS, ROW_MONEY_COLUMNS);
    const totals = snapshotTotals(sorted);
    ws.addRow([]);
    ws.addRow(['', '', 'TOTAL', '', '', '', '', '', '', '', totals.arrears_outstanding, totals.lps]).font = { bold: true };
    return xlsxFile(`${base}.xlsx`, wb);
  }

  async compare(query: DefaulterCompareQueryDto, user: IJwtStaffPayload) {
    const { from, to, result } = await this.compareLists(query, user);
    return { from: listInfo(from), to: listInfo(to), ...result };
  }

  async exportCompare(query: ExportDefaulterCompareQueryDto, user: IJwtStaffPayload): Promise<ExportFile> {
    const { from, to, result } = await this.compareLists(query, user);
    const base = `defaulters-compare-${fileStamp(from.taken_at)}-to-${fileStamp(to.taken_at)}`;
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
    const subtitle =
      `${formatPktTime(from.taken_at).toUpperCase()} (${sourceLine(from)}) COMPARED WITH ` +
      `${formatPktTime(to.taken_at).toUpperCase()} (${sourceLine(to)})`;
    for (const g of groups) {
      const ws = wb.addWorksheet(g.sheet);
      writeHeading(ws, `DEFAULTERS — ${g.sheet.toUpperCase()} (${g.items.length})`, subtitle, CHANGE_HEADERS.length);
      writeTable(ws, CHANGE_HEADERS, g.items.map((c, i) => changeCells(c, i + 1)), CHANGE_WIDTHS, CHANGE_MONEY_COLUMNS);
    }
    return xlsxFile(`${base}.xlsx`, wb);
  }

  // ---------------------------------------------------------------------------

  private async compareLists(query: DefaulterCompareQueryDto, user: IJwtStaffPayload) {
    if (query.from_id == null && !query.from) throw new BadRequestException('Pick the first list (from_id or from).');
    if (query.to_id == null && !query.to) throw new BadRequestException('Pick the second list (to_id or to).');
    const filters = await this.rowFilters(query, user);
    const [from, to] = await Promise.all([
      this.loadList(query.from_id, query.from),
      this.loadList(query.to_id, query.to),
    ]);
    if (from.taken_at.getTime() > to.taken_at.getTime()) {
      throw new BadRequestException('The first list must be the earlier one.');
    }
    return { from, to, result: compareSnapshots(from.rows, to.rows, filters) };
  }

  private async filteredList(query: DefaulterAsOfQueryDto, user: IJwtStaffPayload) {
    const filters = await this.rowFilters(query, user);
    const list = await this.loadList(query.snapshot_id, query.date);
    return { list, rows: filterSnapshotRows(list.rows, filters) };
  }

  /**
   * A saved list by id; else by day — today (or no day) is computed live, a
   * past day is the latest list saved that day.
   */
  private async loadList(snapshotId: number | undefined, date: string | undefined): Promise<LoadedList> {
    const now = new Date();
    const today = pktDateOf(now);
    if (snapshotId == null) {
      const day = date ?? today;
      if (day > today) throw new BadRequestException('That date is in the future.');
      if (day === today) {
        return {
          snapshot_id: null,
          date: today,
          taken_at: now,
          source: 'live',
          rows: await buildDefaulterSnapshotRows(this.prisma, today),
        };
      }
    }
    try {
      const run = await this.prisma.defaulter_snapshot_runs.findFirst({
        where: snapshotId != null ? { id: snapshotId } : { snapshot_date: dateOnly(date!) },
        orderBy: { taken_at: 'desc' },
        select: { id: true, snapshot_date: true, taken_at: true, source: true },
      });
      if (!run) {
        throw new NotFoundException(
          snapshotId != null
            ? 'That saved defaulter list does not exist. Pick another one.'
            : `No defaulter list was saved for ${formatDay(date!)}. Pick another date.`,
        );
      }
      const stored = await this.prisma.defaulter_snapshots.findMany({ where: { run_id: run.id } });
      return {
        snapshot_id: run.id,
        date: dateKey(run.snapshot_date),
        taken_at: run.taken_at,
        source: run.source as SnapshotSource,
        rows: stored.map(rowFromStored),
      };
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

/** "FROM THE 4:00 PM BACKUP" / "SAVED NIGHTLY" / "LIVE". */
export function sourceLine(l: { source: string; taken_at: Date }): string {
  switch (l.source) {
    case 'live':
      return 'LIVE';
    case 'nightly':
      return 'SAVED NIGHTLY';
    case 'backup':
      return `FROM THE ${formatPktTime(l.taken_at).split(', ')[1]} BACKUP`;
    default:
      return 'SAVED BY HAND';
  }
}

/** 2026-11-15-1600 (Pakistan time) for file names. */
function fileStamp(instant: Date): string {
  const t = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
  return `${pktDateOf(instant)}-${t.replace(':', '')}`;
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
