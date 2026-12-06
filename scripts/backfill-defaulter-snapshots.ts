/**
 * TAFSD-675 one-off: backfill defaulter_snapshots from the DB backups in
 * DigitalOcean Spaces, for the time before the nightly capture existed.
 *
 * One saved list per BACKUP, stamped with the exact time that backup was
 * taken (its upload time floored to the minute):
 *   - every scheduled SQL backup, 00:00 and 16:00 PKT (from 26 Oct 2026, plus
 *     the few earlier 16:00 ones);
 *   - before that, the old JSON backups, one a day: the midnight one.
 *   Ad-hoc backups (13:52, 04:51, the JSON 12:00 / 16:00 copies) are left out.
 *
 * For each backup:
 *   1. load the eight tables the Defaulters computation reads (students,
 *      campuses, classes, sections, vouchers, voucher_heads,
 *      voucher_arrear_surcharges, student_fees) into a throwaway LOCAL
 *      database that has the current schema. Old columns are dropped and new
 *      ones take their defaults, so current code reads any old backup;
 *   2. run buildDefaulterSnapshotRows (the nightly cron's builder) with
 *      today = the Pakistan date the backup was taken;
 *   3. write <out>/<backup file name>.json (dry run, the default).
 *
 * Both formats are read as streams; only the eight tables are parsed.
 *
 * Usage (from tafs-backend; Spaces creds come from the env):
 *
 *   # once: a private local Postgres + work database
 *   initdb -D /tmp/pg-backfill -U postgres --auth=trust
 *   pg_ctl -D /tmp/pg-backfill -o "-p 56750 -k ''" start
 *   createdb -h localhost -p 56750 -U postgres defaulter_backfill
 *
 *   # dry run (no production writes), 1 Aug → yesterday, into ./defaulter-backfill
 *   (set -a; . ./.env; set +a; npx tsx scripts/backfill-defaulter-snapshots.ts \
 *      --work-db postgresql://postgres@localhost:56750/defaulter_backfill)
 *
 *   --from / --to YYYY-MM-DD     Pakistan days the backups were taken on
 *   --dates d1,d2                only these days
 *   --backup <file name>         one backup, whatever its time (spot checks)
 *   --plan                       list the backups that would be used; download nothing
 *   --cache-dir <dir>            read already-downloaded backups from here (never deleted)
 *   --load                       write the computed runs into DATABASE_URL (PRODUCTION):
 *                                only after the migration has run and the go-ahead is given
 *
 * Resumable: a backup already in <out> is not recomputed; with --load, a
 * backup whose taken_at is already in defaulter_snapshot_runs is skipped.
 * Never prints credentials.
 */
import { S3Client, GetObjectCommand, ListObjectsV2Command, type ListObjectsV2CommandOutput } from '@aws-sdk/client-s3';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { createInterface } from 'readline';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import {
  buildDefaulterSnapshotRows,
  floorToMinute,
  formatPktTime,
  pktDateOf,
  snapshotTotals,
  writeDefaulterSnapshot,
  type DefaulterSnapshotRow,
} from '../src/modules/financial-reports/defaulter-history';

const TABLES = [
  'campuses',
  'classes',
  'sections',
  'students',
  'student_fees',
  'vouchers',
  'voucher_heads',
  'voucher_arrear_surcharges',
] as const;
type Table = (typeof TABLES)[number];
const TABLE_SET = new Set<string>(TABLES);

// ---------------------------------------------------------------------------
// args

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const pktToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------
// backups

type Backup = { key: string; format: 'SQL' | 'JSON'; size: number; at: Date };

function spaces() {
  const region = process.env.DO_SPACES_REGION;
  const bucket = process.env.DO_SPACES_BUCKET;
  if (!region || !bucket || !process.env.DO_SPACES_KEY || !process.env.DO_SPACES_SECRET) {
    throw new Error('DO_SPACES_* env vars are missing (source the backend .env).');
  }
  const client = new S3Client({
    region,
    endpoint: `https://${region}.digitaloceanspaces.com`,
    credentials: { accessKeyId: process.env.DO_SPACES_KEY, secretAccessKey: process.env.DO_SPACES_SECRET },
  });
  return { client, bucket };
}

async function listBackups(): Promise<Backup[]> {
  const { client, bucket } = spaces();
  const out: Backup[] = [];
  let token: string | undefined;
  do {
    const r: ListObjectsV2CommandOutput = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: 'backups/', ContinuationToken: token }),
    );
    for (const o of r.Contents ?? []) {
      const m = /^backups\/TAFS_(SQL|JSON)_.*\.(sql|json)\.gz$/.exec(o.Key ?? '');
      if (!m || !o.LastModified) continue;
      out.push({ key: o.Key!, format: m[1] as 'SQL' | 'JSON', size: o.Size ?? 0, at: o.LastModified });
    }
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Pakistan date and "HH:MM" of an instant. */
function pktClock(at: Date): { date: string; hour: number; minute: number } {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(at);
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(at)
    .split(':')
    .map(Number);
  return { date, hour, minute };
}

/**
 * The scheduled backups, by upload time (file names are not trusted: the old
 * JSON ones said "<D>_24-00-00" for the midnight that started D):
 *   - SQL uploaded 00:00–00:29 or 16:00–16:29 PKT;
 *   - JSON uploaded 00:00–00:29 PKT, one a day (the earliest), unless a SQL
 *     backup was taken within 15 minutes of it.
 */
export function scheduledBackups(backups: Backup[]): Backup[] {
  const sql = backups.filter((b) => {
    if (b.format !== 'SQL') return false;
    const c = pktClock(b.at);
    return (c.hour === 0 || c.hour === 16) && c.minute < 30;
  });
  const jsonByDay = new Map<string, Backup>();
  for (const b of backups) {
    if (b.format !== 'JSON') continue;
    const c = pktClock(b.at);
    if (c.hour !== 0 || c.minute >= 30) continue;
    if (sql.some((x) => Math.abs(x.at.getTime() - b.at.getTime()) <= 15 * 60_000)) continue;
    const prev = jsonByDay.get(c.date);
    if (!prev || b.at < prev.at) jsonByDay.set(c.date, b);
  }
  return [...sql, ...jsonByDay.values()].sort((x, y) => x.at.getTime() - y.at.getTime());
}

const takenAtOf = (b: Backup) => floorToMinute(b.at);
const baseName = (b: Backup) => b.key.replace('backups/', '');

async function download(b: Backup, dir: string, cacheDir?: string): Promise<{ file: string; cached: boolean }> {
  if (cacheDir) {
    const cached = join(cacheDir, baseName(b));
    if (existsSync(cached) && statSync(cached).size === b.size) return { file: cached, cached: true };
  }
  const file = join(dir, baseName(b));
  if (existsSync(file) && statSync(file).size === b.size) return { file, cached: false };
  const { client, bucket } = spaces();
  const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: b.key }));
  await pipeline(r.Body as Readable, createWriteStream(file));
  return { file, cached: false };
}

// ---------------------------------------------------------------------------
// work database

function assertLocal(url: string) {
  const u = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(u.hostname)) {
    throw new Error(`--work-db must be a local database (got host ${u.hostname}).`);
  }
  if (process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).host === u.host && new URL(process.env.DATABASE_URL).pathname === u.pathname) {
    throw new Error('--work-db must not be DATABASE_URL.');
  }
}

/** Creates the current schema in the work database once (tables only; no triggers — rows load as they were). */
function ensureWorkSchema(workUrl: string) {
  const has = execFileSync('psql', [workUrl, '-tAc', "SELECT to_regclass('public.student_fees') IS NOT NULL"]).toString().trim();
  if (has === 't') return;
  console.log('› creating the current schema in the work database');
  const ddl = execFileSync('npx', ['prisma', 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('psql', [workUrl, '-v', 'ON_ERROR_STOP=1', '-q'], { input: ddl });
}

type ColumnTypes = Map<string, string>;

async function columnTypes(work: PrismaClient): Promise<Map<Table, ColumnTypes>> {
  const rows = await work.$queryRaw<Array<{ table_name: string; column_name: string; type: string }>>`
    SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped AND c.relname = ANY(${[...TABLES]})`;
  const out = new Map<Table, ColumnTypes>();
  for (const r of rows) {
    const t = r.table_name as Table;
    if (!out.has(t)) out.set(t, new Map());
    out.get(t)!.set(r.column_name, r.type);
  }
  return out;
}

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

/**
 * SQL dump: each table's `COPY public.<t> (cols) FROM stdin;` block goes into
 * an all-text staging table, then into the real table with every column that
 * still exists cast to its current type. Runs in one psql session with
 * triggers and FKs off (session_replication_role = replica).
 */
async function loadSqlDump(
  file: string,
  script: string,
  workUrl: string,
  types: Map<Table, ColumnTypes>,
): Promise<Record<string, number>> {
  const out = createWriteStream(script);
  const write = (s: string) => new Promise<void>((res) => (out.write(s) ? res() : out.once('drain', res)));
  await write(`SET client_min_messages = warning;\nSET session_replication_role = replica;\nTRUNCATE ${TABLES.map(q).join(', ')} CASCADE;\n`);
  const counts: Record<string, number> = {};
  const rl = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  let current: { table: Table; cols: string[] } | null = null;
  for await (const line of rl) {
    if (current) {
      await write(`${line}\n`);
      if (line === '\\.') {
        const cols = current.cols.filter((c) => types.get(current!.table)!.has(c));
        const tt = types.get(current.table)!;
        await write(
          `INSERT INTO ${q(current.table)} (${cols.map(q).join(', ')}) SELECT ${cols
            .map((c) => `${q(c)}::${tt.get(c)}`)
            .join(', ')} FROM stage_${current.table} ON CONFLICT DO NOTHING;\nDROP TABLE stage_${current.table};\n`,
        );
        current = null;
      } else {
        counts[current.table] = (counts[current.table] ?? 0) + 1;
      }
      continue;
    }
    const m = /^COPY public\.(?:"?)(\w+)(?:"?) \((.*)\) FROM stdin;$/.exec(line);
    if (m && TABLE_SET.has(m[1])) {
      const cols = m[2].split(', ').map((c) => c.replace(/^"|"$/g, ''));
      current = { table: m[1] as Table, cols };
      await write(
        `CREATE TEMP TABLE stage_${m[1]} (${cols.map((c) => `${q(c)} text`).join(', ')});\nCOPY stage_${m[1]} (${cols
          .map(q)
          .join(', ')}) FROM stdin;\n`,
      );
    }
  }
  await new Promise<void>((res) => out.end(res));
  execFileSync('psql', [workUrl, '-v', 'ON_ERROR_STOP=1', '-q', '-f', script], { stdio: ['ignore', 'ignore', 'inherit'] });
  rmSync(script, { force: true });
  return counts;
}

/**
 * Old JSON dump: pretty-printed `{ "<table>": [ {row}, … ], … }`, one key per
 * line at two spaces, each row an object opening at four spaces. Rows of the
 * eight tables are parsed and inserted through json_populate_recordset; other
 * tables are skipped line by line. The dump paged with LIMIT/OFFSET and no
 * ORDER BY, so a row can appear twice: ON CONFLICT DO NOTHING keeps one.
 */
async function loadJsonDump(file: string, work: PrismaClient, types: Map<Table, ColumnTypes>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const batches = new Map<Table, unknown[]>();
  await work.$executeRawUnsafe(`TRUNCATE ${TABLES.map(q).join(', ')} CASCADE`);

  const flush = async (table: Table) => {
    const rows = batches.get(table) ?? [];
    if (rows.length === 0) return;
    batches.set(table, []);
    const tt = types.get(table)!;
    const keys = new Set<string>();
    for (const r of rows) for (const k of Object.keys(r as object)) keys.add(k);
    const cols = [...keys].filter((k) => tt.has(k));
    const list = cols.map(q).join(', ');
    await work.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(
        `INSERT INTO ${q(table)} (${list}) SELECT ${list} FROM json_populate_recordset(NULL::${q(table)}, $1::json) ON CONFLICT DO NOTHING`,
        JSON.stringify(rows),
      );
    });
  };

  const rl = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  let table: Table | null = null;
  let buf: string[] | null = null;
  for await (const line of rl) {
    const head = /^ {2}"(\w+)": \[/.exec(line);
    if (head) {
      if (table) await flush(table);
      table = TABLE_SET.has(head[1]) ? (head[1] as Table) : null;
      continue;
    }
    if (!table) continue;
    if (buf === null) {
      if (line === '    {') buf = [line];
      continue;
    }
    if (line === '    }' || line === '    },') {
      buf.push('    }');
      const list = batches.get(table) ?? [];
      list.push(JSON.parse(buf.join('\n')));
      batches.set(table, list);
      counts[table] = (counts[table] ?? 0) + 1;
      buf = null;
      if (list.length >= 2000) await flush(table);
      continue;
    }
    buf.push(line);
  }
  if (table) await flush(table);
  return counts;
}

async function tableCounts(work: PrismaClient): Promise<Record<string, number>> {
  const sql = TABLES.map((t) => `SELECT '${t}' AS t, count(*)::int AS n FROM ${q(t)}`).join(' UNION ALL ');
  const rows = await work.$queryRawUnsafe<Array<{ t: string; n: number }>>(sql);
  return Object.fromEntries(rows.map((r) => [r.t, r.n]));
}

// ---------------------------------------------------------------------------
// main

type RunFile = {
  backup_key: string;
  uploaded_at: string;
  taken_at: string;
  date: string;
  computed_at: string;
  rows: DefaulterSnapshotRow[];
};

async function main() {
  const workUrl = arg('work-db');
  if (!workUrl) throw new Error('--work-db <local postgres url> is required');
  assertLocal(workUrl);
  const outDir = resolve(arg('out') ?? 'defaulter-backfill');
  const dlDir = join(outDir, 'downloads');
  mkdirSync(dlDir, { recursive: true });
  const cacheDir = arg('cache-dir') ? resolve(arg('cache-dir')!) : undefined;
  const load = flag('load');
  const keepDownloads = flag('keep-downloads');

  const from = arg('from') ?? '2026-08-01';
  const to = arg('to') ?? addDays(pktToday(), -1);
  const onlyDates = arg('dates') ? new Set(arg('dates')!.split(',').map((d) => d.trim())) : null;

  const all = await listBackups();
  let chosen: Backup[];
  if (arg('backup')) {
    const key = arg('backup')!;
    chosen = all.filter((b) => b.key === key || baseName(b) === key);
    if (!chosen.length) throw new Error(`No backup named ${key}`);
  } else {
    chosen = scheduledBackups(all).filter((b) => {
      const d = pktDateOf(takenAtOf(b));
      return d >= from && d <= to && (!onlyDates || onlyDates.has(d));
    });
  }
  const today = pktToday();
  chosen = chosen.filter((b) => pktDateOf(takenAtOf(b)) < today || arg('backup'));

  // Days in the range with no backup at all.
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (!onlyDates || onlyDates.has(d)) days.push(d);
  const perDay = new Map<string, number>(days.map((d) => [d, 0]));
  for (const b of chosen) {
    const d = pktDateOf(takenAtOf(b));
    if (perDay.has(d)) perDay.set(d, perDay.get(d)! + 1);
  }
  const noBackup = days.filter((d) => perDay.get(d) === 0);

  console.log(
    `Backfill ${from} → ${to}: ${chosen.length} backup(s) on ${days.length - noBackup.length} day(s), ` +
      `${load ? 'LOAD into DATABASE_URL' : 'dry run'}; output ${outDir}`,
  );
  if (flag('plan')) {
    for (const b of chosen) {
      console.log(`${formatPktTime(takenAtOf(b)).padEnd(22)} ${b.format.padEnd(4)} ${baseName(b)}  (${(b.size / 1e6).toFixed(0)} MB)`);
    }
    console.log(`\n${noBackup.length} day(s) with no backup${noBackup.length ? `: ${noBackup.join(', ')}` : ''}.`);
    return;
  }

  const prod = load ? new PrismaClient() : null;
  let alreadyLoaded = new Set<number>();
  if (prod) {
    const runs = await prod.defaulter_snapshot_runs.findMany({ select: { taken_at: true } });
    alreadyLoaded = new Set(runs.map((r) => r.taken_at.getTime()));
  }

  ensureWorkSchema(workUrl);
  const work = new PrismaClient({ datasources: { db: { url: workUrl } } });
  const types = await columnTypes(work);

  const summary = join(outDir, 'summary.csv');
  if (!existsSync(summary)) {
    writeFileSync(summary, 'backup_key,taken_at_pkt,date,format,students,arrears_outstanding,lps,seconds\n');
  }
  const failed: Array<{ key: string; error: string }> = [];
  const started = Date.now();
  let totalRows = 0;
  let computed = 0;
  let loaded = 0;

  for (const b of chosen) {
    const takenAt = takenAtOf(b);
    const label = `${formatPktTime(takenAt).padEnd(22)} ${baseName(b)}`;
    const runFile = join(outDir, `${baseName(b)}.json`);
    if (prod && alreadyLoaded.has(takenAt.getTime())) {
      console.log(`${label}  already loaded — skipped`);
      continue;
    }
    try {
      let run: RunFile;
      if (existsSync(runFile)) {
        run = JSON.parse(readFileSync(runFile, 'utf8'));
        console.log(`${label}  computed earlier (${run.rows.length} defaulters)`);
      } else {
        const t0 = Date.now();
        const { file, cached } = await download(b, dlDir, cacheDir);
        const tDl = Date.now();
        const counts =
          b.format === 'SQL'
            ? await loadSqlDump(file, join(outDir, `${baseName(b)}.load.sql`), workUrl, types)
            : await loadJsonDump(file, work, types);
        // A JSON dump wrote [] for a table it failed to read: never compute from a partial backup.
        const inDb = await tableCounts(work);
        const empty = TABLES.filter((t) => !inDb[t]);
        if (empty.length) throw new Error(`no rows for ${empty.join(', ')}`);
        const dupes = TABLES.filter((t) => (counts[t] ?? 0) !== inDb[t]).map((t) => `${t} ${counts[t]}→${inDb[t]}`);
        if (dupes.length) console.log(`${label}  duplicate rows in the dump dropped: ${dupes.join(', ')}`);
        const date = pktDateOf(takenAt);
        const rows = await buildDefaulterSnapshotRows(work, date);
        const secs = (Date.now() - t0) / 1000;
        run = {
          backup_key: b.key,
          uploaded_at: b.at.toISOString(),
          taken_at: takenAt.toISOString(),
          date,
          computed_at: new Date().toISOString(),
          rows,
        };
        writeFileSync(runFile, JSON.stringify(run));
        const tot = snapshotTotals(rows);
        appendFileSync(
          summary,
          `${b.key},"${formatPktTime(takenAt)}",${date},${b.format},${tot.students},${tot.arrears_outstanding},${tot.lps},${secs.toFixed(1)}\n`,
        );
        console.log(
          `${label}  ${tot.students} defaulters, Rs ${tot.arrears_outstanding.toLocaleString()} owed — ` +
            `${cached ? 'cached' : `download ${((tDl - t0) / 1000).toFixed(1)}s`}, total ${secs.toFixed(1)}s`,
        );
        if (!cached && !keepDownloads) rmSync(file, { force: true });
        computed += 1;
      }
      totalRows += run.rows.length;
      if (prod) {
        const saved = await writeDefaulterSnapshot(
          prod,
          { takenAt: new Date(run.taken_at), source: 'backup', backupKey: run.backup_key },
          run.rows,
        );
        loaded += 1;
        console.log(`${label}  loaded as run ${saved.runId} (${saved.rowCount} rows)`);
      }
    } catch (err) {
      const msg = (err as Error).message.split('\n')[0];
      failed.push({ key: b.key, error: msg });
      console.log(`${label}  FAILED: ${msg}`);
    }
  }

  await work.$disconnect();
  await prod?.$disconnect();
  const runsPerDay = [...perDay.values()].reduce<Record<number, number>>((m, n) => ((m[n] = (m[n] ?? 0) + 1), m), {});
  console.log(
    `\nDone in ${((Date.now() - started) / 60000).toFixed(1)} min: ${chosen.length - failed.length} run(s) ` +
      `(${computed} computed now${prod ? `, ${loaded} loaded` : ''}), ${totalRows} rows.`,
  );
  console.log(`Runs per day: ${Object.entries(runsPerDay).map(([n, d]) => `${d} day(s) with ${n}`).join(', ')}.`);
  console.log(`${noBackup.length} day(s) with no backup${noBackup.length ? `: ${noBackup.join(', ')}` : ''}.`);
  if (failed.length) console.log(`${failed.length} backup(s) failed: ${failed.map((f) => `${f.key} (${f.error})`).join('; ')}`);
  writeFileSync(
    join(outDir, 'last-run.json'),
    JSON.stringify({ from, to, load, runs: chosen.length, totalRows, runsPerDay, noBackup, failed }, null, 2),
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
