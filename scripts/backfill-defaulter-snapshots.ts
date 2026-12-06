/**
 * TAFSD-675 one-off: backfill defaulter_snapshots for the days before the
 * nightly capture existed, from the DB backups in DigitalOcean Spaces.
 *
 * For each day D:
 *   1. pick the backup that best shows the END of day D — the latest one taken
 *      between 00:30 PKT on D and 00:30 PKT on D+1, which is normally the
 *      00:00 PKT backup of D+1 (taken right after D ended);
 *   2. load the eight tables the Defaulters computation reads (students,
 *      campuses, classes, sections, vouchers, voucher_heads,
 *      voucher_arrear_surcharges, student_fees) into a throwaway LOCAL
 *      database that has the current schema. Old columns are dropped and new
 *      ones take their defaults, so current code reads any old backup;
 *   3. run buildDefaulterSnapshotRows (the nightly cron's builder) with
 *      today = D;
 *   4. write the rows to <out>/<D>.json (dry run, the default).
 *
 * Backups come in two formats: plain pg_dump SQL (TAFS_SQL_*.sql.gz, from
 * 26 Oct 2026) and the older pretty-printed JSON dump (TAFS_JSON_*.json.gz).
 * Both are read as streams; only the eight tables are parsed.
 *
 * Usage (from tafs-backend; Spaces creds come from the env):
 *
 *   # once: a private local Postgres + work database
 *   initdb -D /tmp/pg-backfill -U postgres --auth=trust
 *   pg_ctl -D /tmp/pg-backfill -o "-p 56750 -k ''" start
 *   createdb -h localhost -p 56750 -U postgres defaulter_backfill
 *
 *   # dry run (no production writes): computes every day into ./defaulter-backfill
 *   (set -a; . ./.env; set +a; npx tsx scripts/backfill-defaulter-snapshots.ts \
 *      --work-db postgresql://postgres@localhost:56750/defaulter_backfill)
 *
 *   # sample: --dates 2026-08-05,2026-12-04   or   --from 2026-11-01 --to 2026-11-03
 *   # which backup each day uses, without downloading: --plan
 *   # spot check one day from a chosen backup: --dates 2026-09-14 --backup TAFS_SQL_2026-09-14_16-00-00.sql.gz --out /tmp/x
 *
 *   # load the computed days into DATABASE_URL (PRODUCTION) — only after the
 *   # migration has run and the go-ahead is given:
 *   (set -a; . ./.env; set +a; npx tsx scripts/backfill-defaulter-snapshots.ts --work-db … --load)
 *
 * Resumable: a day already in <out> is not recomputed; with --load, a day
 * already in defaulter_snapshot_runs is skipped. Never prints credentials.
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

/** 00:30 PKT on `day`, as an instant (PKT = UTC+5, no DST). */
const pktHalfPastMidnight = (day: string) => new Date(`${day}T00:30:00+05:00`);

/**
 * The backup that best shows the end of day D: the latest one uploaded in
 * (00:30 PKT D, 00:30 PKT D+1]. The upload time is used, not the file name —
 * the old JSON names said "<D+1>_24-00-00" for the midnight that started D+1.
 * A SQL dump wins over a JSON one taken within 15 minutes of it.
 */
export function pickBackup(backups: Backup[], day: string): Backup | null {
  const lo = pktHalfPastMidnight(day).getTime();
  const hi = pktHalfPastMidnight(addDays(day, 1)).getTime();
  const inWindow = backups.filter((b) => b.at.getTime() > lo && b.at.getTime() <= hi);
  if (inWindow.length === 0) return null;
  const latest = inWindow[inWindow.length - 1];
  const sqlNear = inWindow
    .filter((b) => b.format === 'SQL' && latest.at.getTime() - b.at.getTime() <= 15 * 60_000)
    .at(-1);
  return sqlNear ?? latest;
}

async function download(b: Backup, dir: string): Promise<string> {
  const file = join(dir, b.key.replace('backups/', ''));
  if (existsSync(file) && statSync(file).size === b.size) return file;
  const { client, bucket } = spaces();
  const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: b.key }));
  await pipeline(r.Body as Readable, createWriteStream(file));
  return file;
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
async function loadSqlDump(file: string, workUrl: string, types: Map<Table, ColumnTypes>): Promise<Record<string, number>> {
  const script = `${file}.load.sql`;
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

type DayFile = { date: string; backup_key: string; backup_at: string; computed_at: string; rows: DefaulterSnapshotRow[] };

async function main() {
  const workUrl = arg('work-db');
  if (!workUrl) throw new Error('--work-db <local postgres url> is required');
  assertLocal(workUrl);
  const outDir = resolve(arg('out') ?? 'defaulter-backfill');
  const dlDir = join(outDir, 'downloads');
  mkdirSync(dlDir, { recursive: true });
  const load = flag('load');
  const keepDownloads = flag('keep-downloads');

  let dates: string[];
  if (arg('dates')) {
    dates = arg('dates')!.split(',').map((d) => d.trim()).filter(Boolean);
  } else {
    const from = arg('from') ?? '2026-08-01';
    const to = arg('to') ?? addDays(pktToday(), -1);
    dates = [];
    for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
    if (arg('days')) dates = dates.slice(0, Number(arg('days')));
  }
  if (dates.some((d) => d >= pktToday())) throw new Error('Only past days can be backfilled; today is captured by the nightly cron.');

  console.log(`Backfill ${dates[0]} → ${dates.at(-1)} (${dates.length} day(s)), ${load ? 'LOAD into DATABASE_URL' : 'dry run'}; output ${outDir}`);
  const backups = await listBackups();
  if (flag('plan')) {
    // Which backup each day would use, without downloading anything.
    for (const d of dates) {
      const b = pickBackup(backups, d);
      console.log(`${d}  ${b ? `${b.key.replace('backups/', '')}  uploaded ${b.at.toISOString()}` : 'NO BACKUP'}`);
    }
    return;
  }

  const prod = load ? new PrismaClient() : null;
  let alreadyLoaded = new Set<string>();
  if (prod) {
    const runs = await prod.defaulter_snapshot_runs.findMany({ select: { snapshot_date: true } });
    alreadyLoaded = new Set(runs.map((r) => r.snapshot_date.toISOString().slice(0, 10)));
  }

  ensureWorkSchema(workUrl);
  const work = new PrismaClient({ datasources: { db: { url: workUrl } } });
  const types = await columnTypes(work);

  const summary = join(outDir, 'summary.csv');
  if (!existsSync(summary)) writeFileSync(summary, 'date,backup_key,backup_at,students,arrears_outstanding,lps,seconds\n');
  const missing: string[] = [];
  const failed: Array<{ date: string; error: string }> = [];

  for (const date of dates) {
    const dayFile = join(outDir, `${date}.json`);
    if (prod && alreadyLoaded.has(date)) {
      console.log(`${date}  already loaded — skipped`);
      continue;
    }
    try {
      let day: DayFile;
      if (existsSync(dayFile)) {
        day = JSON.parse(readFileSync(dayFile, 'utf8'));
        console.log(`${date}  computed earlier from ${day.backup_key} (${day.rows.length} defaulters)`);
      } else {
        // --backup <key>: force one backup (a spot check of a single --dates day).
        const forced = arg('backup');
        const b = forced ? backups.find((x) => x.key === forced || x.key === `backups/${forced}`) ?? null : pickBackup(backups, date);
        if (!b) {
          missing.push(date);
          console.log(`${date}  NO BACKUP — skipped`);
          continue;
        }
        const t0 = Date.now();
        const file = await download(b, dlDir);
        const tDl = Date.now();
        const counts = b.format === 'SQL' ? await loadSqlDump(file, workUrl, types) : await loadJsonDump(file, work, types);
        const tLoad = Date.now();
        // A JSON dump wrote [] for a table it failed to read: never compute a day from a partial backup.
        const loaded = await tableCounts(work);
        const empty = TABLES.filter((t) => !loaded[t]);
        if (empty.length) throw new Error(`${b.key} has no rows for ${empty.join(', ')}`);
        const dupes = TABLES.filter((t) => (counts[t] ?? 0) !== loaded[t]).map((t) => `${t} ${counts[t]}→${loaded[t]}`);
        if (dupes.length) console.log(`${date}  duplicate rows in the dump dropped: ${dupes.join(', ')}`);
        const rows = await buildDefaulterSnapshotRows(work, date);
        const secs = (Date.now() - t0) / 1000;
        day = { date, backup_key: b.key, backup_at: b.at.toISOString(), computed_at: new Date().toISOString(), rows };
        writeFileSync(dayFile, JSON.stringify(day));
        const tot = snapshotTotals(rows);
        appendFileSync(summary, `${date},${b.key},${b.at.toISOString()},${tot.students},${tot.arrears_outstanding},${tot.lps},${secs.toFixed(1)}\n`);
        console.log(
          `${date}  ${b.key.replace('backups/', '')} (${(b.size / 1e6).toFixed(0)} MB, ${b.at.toISOString()}): ` +
            `${tot.students} defaulters, Rs ${tot.arrears_outstanding.toLocaleString()} owed — ` +
            `download ${((tDl - t0) / 1000).toFixed(1)}s, load ${((tLoad - tDl) / 1000).toFixed(1)}s ` +
            `[${TABLES.map((t) => `${t}=${counts[t] ?? 0}`).join(' ')}], total ${secs.toFixed(1)}s`,
        );
        if (!keepDownloads) rmSync(file, { force: true });
      }
      if (prod) {
        const n = await writeDefaulterSnapshot(prod, date, day.rows, 'backfill', day.backup_key);
        console.log(`${date}  loaded ${n} row(s)`);
      }
    } catch (err) {
      failed.push({ date, error: (err as Error).message.split('\n')[0] });
      console.log(`${date}  FAILED: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  await work.$disconnect();
  await prod?.$disconnect();
  console.log(`\nDone. ${missing.length} day(s) with no backup${missing.length ? `: ${missing.join(', ')}` : ''}.`);
  if (failed.length) console.log(`${failed.length} day(s) failed: ${failed.map((f) => `${f.date} (${f.error})`).join('; ')}`);
  writeFileSync(join(outDir, 'last-run.json'), JSON.stringify({ dates: [dates[0], dates.at(-1)], load, missing, failed }, null, 2));
}

if (require.main === module) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}

