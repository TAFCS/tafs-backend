/**
 * TAFSD-736: first draft of the subject catalogue and subject trees, from the
 * school's SUBJECT LIST (Sr.I–O-III, VI–X, Jr.I–V, Early Years; 13 Dec 2026).
 *
 * For one academic year it:
 *   1. adds every subject on the lists to the catalogue (missing names only; types set);
 *   2. builds a template for each segment that has none yet;
 *   3. builds each class's tree from its segment's template, if it has none yet.
 * Anything that already exists is left alone, so it is safe to run twice.
 *
 * Weights are left empty (children split evenly) except Pakistan Studies' two
 * papers: real weights, labels and electives come from each segment's
 * coordinator and are edited on the Subjects page.
 *
 * Dry run (prints the plan):  npx ts-node scripts/seed-subject-trees-tafsd736.ts 2026-2027
 * Write:                      npx ts-node scripts/seed-subject-trees-tafsd736.ts 2026-2027 --apply
 */
import { SubjectGradingKind, SubjectType, SorChildrenMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SubjectTreesService } from '../src/modules/subject-trees/subject-trees.service';

interface Spec {
  subject: string;
  label?: string;
  codes?: Record<string, string>;
  paper_code?: string;
  weight?: number;
  elective?: boolean;
  rolled?: boolean;
  not_in_parent?: boolean;
  grading?: SubjectGradingKind;
  counts_total?: boolean;
  children?: Spec[];
}

const TYPES: Record<string, SubjectType> = {
  SPORTS: 'ACTIVITY',
  GYMNASTIC: 'ACTIVITY',
  TAEKWONDO: 'ACTIVITY',
  'PLAY AREA': 'ACTIVITY',
  'STORY TIME': 'ACTIVITY',
  'ROBOTICS / STEM': 'CO_CURRICULAR',
  SCOUTS: 'CO_CURRICULAR',
  MUSIC: 'CO_CURRICULAR',
  ART: 'CO_CURRICULAR',
  READING: 'CO_CURRICULAR',
  'ENGLISH SPELLING COMPETITION': 'CO_CURRICULAR',
};

const C = (code: string) => ({ Cambridge: code });
const L = (code: string) => ({ Local: code });

/** Graded with remarks, not counted in the total: activities and co-curriculars. */
const extra = (subject: string, label?: string): Spec => ({ subject, label, grading: 'REMARKS', counts_total: false });
const SPELLING: Spec = { subject: 'ENGLISH SPELLING COMPETITION', not_in_parent: true, grading: 'GRADES', counts_total: false };
const ACTIVITIES = ['SPORTS', 'GYMNASTIC', 'TAEKWONDO', 'ROBOTICS / STEM', 'SCOUTS'].map((s) => extra(s));

const parts = (prefix: 'ENGLISH' | 'URDU', names: string[]): Spec[] => names.map((n) => ({ subject: `${prefix} ${n}` }));

/** Sr.I–Sr.III and O-I–O-III share one list; History and Geography sit differently. */
function seniorList(olevel: boolean): Spec[] {
  const humanities: Spec[] = olevel
    ? [{
        subject: 'PAKISTAN STUDIES',
        codes: C('2059'),
        rolled: true,
        children: [
          { subject: 'HISTORY', paper_code: '2059/01', weight: 50 },
          { subject: 'GEOGRAPHY', paper_code: '2059/02', weight: 50 },
        ],
      }]
    : [
        { subject: 'HISTORY', codes: C('2059') },
        { subject: 'GEOGRAPHY', codes: C('2059') },
        { subject: 'PAKISTAN STUDIES', codes: C('2059') },
      ];
  return [
    { subject: 'ISLAMIYAT', codes: C('2058') },
    ...humanities,
    { subject: 'URDU', codes: C('3248'), children: parts('URDU', ['LITERATURE', 'CREATIVE', 'LANGUAGE', 'GRAMMAR']) },
    { subject: 'ENGLISH', codes: C('1123'), children: [...parts('ENGLISH', ['LITERATURE', 'CREATIVE', 'LANGUAGE', 'GRAMMAR']), SPELLING] },
    { subject: 'MATHEMATICS', codes: C('4024') },
    { subject: 'BIOLOGY', codes: C('5090'), elective: true },
    { subject: 'CHEMISTRY', codes: C('5070'), elective: true },
    { subject: 'PHYSICS', codes: C('5054'), elective: true },
    { subject: 'COMPUTER SCIENCE', codes: C('2210'), elective: true },
    { subject: 'ACCOUNTING', codes: C('7707'), elective: true },
    { subject: 'BUSINESS STUDIES', codes: C('7115'), elective: true },
    { subject: 'ECONOMICS', codes: C('2281'), elective: true },
    ...ACTIVITIES,
  ];
}

const SECONDARY: Spec[] = [
  { subject: 'ENGLISH', codes: L('H'), children: [...parts('ENGLISH', ['LITERATURE', 'CREATIVE', 'LANGUAGE']), SPELLING] },
  { subject: 'URDU', codes: L('UC'), children: parts('URDU', ['LITERATURE', 'CREATIVE', 'LANGUAGE']) },
  { subject: 'ISLAMIYAT', label: 'ISLAMIAT', codes: L('IS') },
  { subject: 'MATHEMATICS', codes: L('MA') },
  { subject: 'PAKISTAN STUDIES', codes: L('K') },
  { subject: 'SINDHI', codes: L('S') },
  { subject: 'SCIENCE' },
  { subject: 'COMPUTER STUDIES', codes: L('P') },
  { subject: 'PHYSICS', codes: L('PT') },
  { subject: 'CHEMISTRY', codes: L('C') },
  { subject: 'BIOLOGY', codes: L('B') },
  ...ACTIVITIES,
];

const JUNIOR: Spec[] = [
  { subject: 'ENGLISH', codes: C('1123'), children: [...parts('ENGLISH', ['LITERATURE', 'CREATIVE', 'GRAMMAR', 'COMPREHENSION']), SPELLING] },
  { subject: 'MATHEMATICS', codes: C('4024') },
  { subject: 'SCIENCE' },
  { subject: 'COMPUTER SCIENCE', codes: C('2210'), children: [{ subject: 'COMPUTER PRACTICAL' }] },
  { subject: 'URDU', codes: C('3248'), children: parts('URDU', ['LITERATURE', 'CREATIVE', 'GRAMMAR', 'COMPREHENSION']) },
  { subject: 'SOCIAL STUDIES', codes: C('2059') },
  { subject: 'ISLAMIYAT', codes: C('2058') },
  ...['READING', 'ROBOTICS / STEM', 'SCOUTS', 'MUSIC', 'SPORTS', 'ART', 'TAEKWONDO'].map((s) => extra(s)),
];

const EARLY_YEARS: Spec[] = [
  { subject: 'ENGLISH', codes: C('1123') },
  { subject: 'MATHEMATICS', codes: C('4024') },
  { subject: 'URDU', codes: C('3248') },
  extra('MUSIC'),
  extra('ROBOTICS / STEM'),
  extra('ART', 'ART & CRAFT'),
  extra('PLAY AREA'),
  extra('TAEKWONDO'),
  extra('SPORTS'),
  extra('COMPUTER SCIENCE', 'COMPUTER (LAB)'),
  extra('READING'),
  extra('STORY TIME'),
];

/** Segment code → template. A-Levels (AS/A2) are left for their own decision. */
const TEMPLATES: Record<string, Spec[]> = {
  EARLY_YEARS,
  JUNIOR_CAMBRIDGE: JUNIOR,
  SENIOR_CAMBRIDGE: seniorList(false),
  OLEVELS: seniorList(true),
  SECONDARY,
};

function allSubjects(list: Spec[], out = new Set<string>()): Set<string> {
  for (const s of list) {
    out.add(s.subject);
    if (s.children) allSubjects(s.children, out);
  }
  return out;
}

async function main() {
  const year = process.argv[2];
  const apply = process.argv.includes('--apply');
  if (!/^\d{4}-\d{4}$/.test(year ?? '')) throw new Error('Usage: seed-subject-trees-tafsd736.ts 2026-2027 [--apply]');
  const prisma = new PrismaService();
  const audit = { log: async () => null } as never;
  const service = new SubjectTreesService(prisma, audit, undefined);
  const by = 'seed:TAFSD-736';

  // 1. Catalogue
  const wanted = new Set<string>();
  Object.values(TEMPLATES).forEach((l) => allSubjects(l, wanted));
  const existing = await prisma.subjects.findMany();
  const byName = new Map(existing.map((s) => [s.name, s]));
  const missing = [...wanted].filter((n) => !byName.has(n)).sort();
  console.log(`Catalogue: ${existing.length} subjects; ${missing.length} to add: ${missing.join(', ') || '—'}`);
  const retype = [...wanted].filter((n) => byName.has(n) && TYPES[n] && byName.get(n)!.subject_type !== TYPES[n]);
  if (retype.length) console.log(`Type to set: ${retype.join(', ')}`);

  const segments = await prisma.segments.findMany();
  const trees = await prisma.subject_trees.findMany({ where: { academic_year: year } });
  const classes = await prisma.classes.findMany({ orderBy: { id: 'asc' } });
  for (const [code, list] of Object.entries(TEMPLATES)) {
    const seg = segments.find((s) => s.code === code);
    if (!seg) { console.log(`Segment ${code}: not found, skipped`); continue; }
    const has = trees.find((t) => t.kind === 'TEMPLATE' && t.segment_id === seg.id);
    const segClasses = classes.filter((c) => c.segment_id === seg.id);
    const withTree = segClasses.filter((c) => trees.some((t) => t.kind === 'CLASS' && t.class_id === c.id));
    console.log(`${seg.name}: template ${has ? `exists (#${has.id})` : `to build (${count(list)} nodes)`}; class trees to build: ${segClasses.filter((c) => !withTree.includes(c)).map((c) => c.class_code).join(', ') || '—'}`);
  }
  if (!apply) {
    console.log('\nDry run. Add --apply to write.');
    await prisma.$disconnect();
    return;
  }

  for (const name of missing) {
    const s = await prisma.subjects.create({ data: { name, subject_type: TYPES[name] ?? 'ACADEMIC', is_active: true } });
    byName.set(name, s);
  }
  for (const name of retype) {
    await prisma.subjects.update({ where: { name }, data: { subject_type: TYPES[name] } });
  }

  for (const [code, list] of Object.entries(TEMPLATES)) {
    const seg = segments.find((s) => s.code === code);
    if (!seg) continue;
    let tpl = trees.find((t) => t.kind === 'TEMPLATE' && t.segment_id === seg.id);
    if (!tpl) {
      const made = await service.createTree({ academic_year: year, kind: 'TEMPLATE', segment_id: seg.id, start_from: 'EMPTY' }, by);
      const add = async (specs: Spec[], parentId: number | null) => {
        let order = 0;
        for (const s of specs) {
          order += 10;
          const view = await service.addNode(made.tree.id, {
            subject_id: byName.get(s.subject)!.id,
            parent_id: parentId,
            sort_order: order,
            sor_label: s.label ?? null,
            codes: Object.entries(s.codes ?? {}).map(([board, c]) => ({ board, code: c })),
            paper_code: s.paper_code ?? null,
            weight: s.weight ?? null,
            is_compulsory: !s.elective,
            children_on_sor: (s.rolled ? 'ROLLED_UP' : 'LISTED') as SorChildrenMode,
            counts_toward_parent: !s.not_in_parent,
            counts_toward_total: s.counts_total ?? true,
            grading_kind: s.grading ?? 'MARKS',
          }, by);
          const node = view.nodes.find((n) => n.parent_id === parentId && n.sort_order === order)!;
          if (s.children) await add(s.children, node.id);
        }
      };
      await add(list, null);
      tpl = await prisma.subject_trees.findUniqueOrThrow({ where: { id: made.tree.id } });
      console.log(`Built the ${seg.name} template #${tpl.id}`);
    }
    for (const c of classes.filter((x) => x.segment_id === seg.id)) {
      if (trees.some((t) => t.kind === 'CLASS' && t.class_id === c.id)) continue;
      const ct = await service.createTree({ academic_year: year, kind: 'CLASS', class_id: c.id, start_from: 'TEMPLATE' }, by);
      console.log(`  ${c.class_code}: tree #${ct.tree.id}`);
    }
  }
  await prisma.$disconnect();
}

function count(list: Spec[]): number {
  return list.reduce((n, s) => n + 1 + (s.children ? count(s.children) : 0), 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
