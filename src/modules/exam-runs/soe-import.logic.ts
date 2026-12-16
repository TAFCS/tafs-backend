/**
 * TAFSD-768: turn the papers of an SOE schedule (exam_schedule_papers, free text
 * like "ENGLISH & URDU COMPREHENSION" or "PAKISTAN STUDIES P1") into an exam run's
 * ticks and dates on a class subject tree. Pure, no database.
 *
 * The rule throughout: when unsure, leave it out and say why. A paper that names
 * no subject row is listed, never guessed. A row that sits several papers on
 * different days is ticked with no date. Marks are never set (an SOE has none).
 */
import {
  RunNode,
  ancestorIds,
  descendantIds,
  hiddenIds,
  slotTimeError,
} from './exam-run.logic';

export type ImportNode = RunNode & {
  paper_code?: string | null;
  subject_id?: number | null;
  /** The row's Cambridge syllabus code (subject_node_codes), e.g. "5070". */
  board_code?: string | null;
};

export type SoePaper = {
  /** exam_schedule_papers.id */
  id: number;
  subject: string;
  code: string | null;
  paper_date: string;
  time_text: string;
};

/** One subject row a paper was matched to. */
export type PartMatch = {
  /** The text of this part of the paper, e.g. "URDU COMPREHENSION". */
  text: string;
  node_id: number;
  /** True when the paper covers only part of the row (P1, THEORY, PRACTICAL...). */
  partial: boolean;
  /** What made it partial, e.g. "P1" or "PRACTICAL". */
  part_label: string | null;
  /** The components it sits, unresolved: paper numbers ("1", "4") or "THEORY" / "PRACTICAL". */
  keys: string[];
  /** The SOE's bracketed words, e.g. "MULTIPLE CHOICE". */
  qualifier: string | null;
  /** The component code when the paper is one subject, e.g. "9700/12". */
  component_code: string | null;
};

export type PaperMatch = {
  paper: SoePaper;
  matches: PartMatch[];
  /** Parts of the paper's text that match no row. */
  unmatched: string[];
  /** The same, with what else the paper says about them. */
  unmatched_parts: { text: string; code_prefix: string | null }[];
};

const STOP_TAILS = new Set(['THEORY', 'PRACTICAL']);
const WORD_ALIASES: Record<string, string> = {
  COMP: 'COMPUTER',
  B: 'BUSINESS',
  BIO: 'BIOLOGY',
  ISLAMIAT: 'ISLAMIYAT',
  PAK: 'PAKISTAN',
};

/** "Comp. Science" → "COMPUTER SCIENCE". */
export function norm(s: string): string {
  return s
    .toUpperCase()
    .replace(/[.()]/g, ' ')
    .replace(/[–—-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => WORD_ALIASES[w] ?? w)
    .join(' ');
}

/** Whole-row names a part may be written as: "X CREATIVE WRITING" is the row "X CREATIVE". */
function spellings(text: string): string[] {
  const out = [text];
  if (/ CREATIVE WRITING$/.test(text)) out.push(text.replace(/ WRITING$/, ''));
  if (text === 'COMPUTER') out.push('COMPUTER SCIENCE', 'COMPUTER STUDIES');
  if (text === 'BUSINESS') out.push('BUSINESS STUDIES');
  return out;
}

/** "CHEMISTRY P1, P4" → { base: "CHEMISTRY", papers: [1, 4] }. */
function splitPaperNumbers(text: string): { base: string; papers: number[] } {
  const m = text.match(/^(.*?)\s+P\s*(\d)((?:\s*,\s*P?\s*\d)*)$/);
  if (!m) return { base: text, papers: [] };
  const rest = (m[3] ?? '').match(/\d/g) ?? [];
  return { base: m[1].trim(), papers: [Number(m[2]), ...rest.map(Number)] };
}

/**
 * The paper number in a component code: "2059/01" → "1" (O Level), "9700/12" →
 * "1" (A Level: paper 1, variant 2), "9702/4" → "4". Anything else: null.
 */
export function componentOf(code: string | null | undefined): string | null {
  const last = (code ?? '').split('/').pop()?.trim() ?? '';
  if (/^0\d$/.test(last)) return last[1];
  if (/^\d\d$/.test(last)) return last[0];
  if (/^\d$/.test(last)) return last;
  return null;
}

/** "9700/33" → { prefix: "9700", keys: ["3"] }; "9618/32/42" → keys ["3", "4"]. One subject's code only. */
function readCode(code: string | null): { prefix: string | null; keys: string[] } {
  const m = (code ?? '').replace(/\s+/g, '').match(/^(\d{4})((?:\/\d{1,2})*)$/);
  if (!m) return { prefix: null, keys: [] };
  const keys = (m[2] ?? '')
    .split('/')
    .filter(Boolean)
    .map((c) => componentOf(`/${c}`))
    .filter((k): k is string => k != null);
  return { prefix: m[1], keys };
}

/**
 * Parse "8:00 – 11:30" into 24-hour HH:MM. School papers run in the day, so an
 * hour before 7 is afternoon and an end before the start is past noon. Anything
 * that does not read cleanly gives no times.
 */
export function parseTimes(text: string): {
  start: string | null;
  end: string | null;
} {
  const m = (text ?? '').match(
    /(\d{1,2})[:.](\d{2})\s*(?:[–—-]|TO)\s*(\d{1,2})[:.](\d{2})/i,
  );
  if (!m) return { start: null, end: null };
  let sh = Number(m[1]);
  let eh = Number(m[3]);
  const sm = Number(m[2]);
  const em = Number(m[4]);
  if (sh < 7) sh += 12;
  if (eh * 60 + em <= sh * 60 + sm && eh + 12 < 24) eh += 12;
  const fmt = (h: number, mm: number) =>
    `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  const start = fmt(sh, sm);
  const end = fmt(eh, em);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59 || slotTimeError(start, end))
    return { start: null, end: null };
  return { start, end };
}

/** Visible rows by normalised name. A name used by two rows is ambiguous and not used. */
function nameIndex(nodes: ImportNode[]) {
  const hidden = hiddenIds(nodes, null);
  const by = new Map<string, number[]>();
  for (const n of nodes) {
    if (hidden.has(n.id)) continue;
    const k = norm(n.name);
    by.set(k, [...(by.get(k) ?? []), n.id]);
  }
  return { by, hidden };
}

/** The visible part of a row that is component `key`, if exactly one is. */
function partFor(kids: ImportNode[], key: string): ImportNode | null {
  const hits = /^\d$/.test(key)
    ? kids.filter((k) => componentOf(k.paper_code) === key || new RegExp(`^PAPER ${key}( |$)`).test(norm(k.name)))
    : kids.filter((k) => norm(k.name) === key || norm(k.name).endsWith(` ${key}`));
  return hits.length === 1 ? hits[0] : null;
}

/** Match one paper's text against a class's rows. */
export function matchPaper(nodes: ImportNode[], paper: SoePaper): PaperMatch {
  const { by, hidden } = nameIndex(nodes);
  const kidsOf = (id: number) => nodes.filter((n) => n.parent_id === id && !hidden.has(n.id));
  const find = (text: string): number | null => {
    for (const s of spellings(text)) {
      const ids = by.get(s);
      if (ids?.length === 1) return ids[0];
    }
    return null;
  };

  // "BIOLOGY (MULTIPLE CHOICE)": the brackets qualify a one-subject paper.
  const bracket = paper.subject.match(/\(([^)]*)\)/);
  const subject = bracket ? paper.subject.replace(bracket[0], ' ') : paper.subject;
  const qualifier = bracket ? norm(bracket[1]) || null : null;

  const parts = norm(subject)
    .split(/\s*(?:\/|&|\bAND\b)\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  const single = parts.length === 1;
  const code = single ? readCode(paper.code) : { prefix: null, keys: [] };
  const lastWords = parts.length > 1 ? parts[parts.length - 1].split(' ') : [];
  const tail = lastWords.length > 1 ? lastWords[lastWords.length - 1] : null;

  const matches: PartMatch[] = [];
  const unmatched: string[] = [];
  const unmatchedParts: PaperMatch['unmatched_parts'] = [];
  parts.forEach((raw, i) => {
    const split = splitPaperNumbers(raw);
    let base = split.base;
    let component: string | null = null;

    // "ENGLISH & URDU COMPREHENSION": a one-word part borrows the last part's last word.
    if (tail && i < parts.length - 1 && !base.includes(' ')) {
      const joined = `${base} ${tail}`;
      if (find(joined) != null) base = joined;
      else if (STOP_TAILS.has(tail)) component = tail;
    }

    let id = find(base);
    if (id == null) {
      const words = base.split(' ');
      const last = words[words.length - 1];
      if (words.length > 1 && STOP_TAILS.has(last)) {
        id = find(words.slice(0, -1).join(' '));
        if (id != null) component = last;
      }
    }
    if (id == null) {
      unmatched.push(bracket && single ? `${raw} (${qualifier})` : raw);
      unmatchedParts.push({ text: base, code_prefix: code.prefix });
      return;
    }

    // Which components of the row it sits: P1, P4 / the code's paper number / THEORY.
    let keys: string[] = split.papers.map(String);
    if (!keys.length && code.keys.length) keys = code.keys;
    if (!keys.length && component) keys = [component];
    if (!keys.length && qualifier && STOP_TAILS.has(qualifier)) keys = [qualifier];
    const componentCode = single && code.prefix && code.keys.length === 1 ? (paper.code ?? '').replace(/\s+/g, '') : null;

    if (keys.length) {
      const kids = kidsOf(id);
      const picked = keys.map((k) => partFor(kids, k));
      if (kids.length && picked.every((x) => x != null)) {
        for (const k of picked) {
          matches.push({ text: raw, node_id: k!.id, partial: false, part_label: null, keys: [], qualifier, component_code: componentCode });
        }
        return;
      }
    }
    matches.push({
      text: raw,
      node_id: id,
      partial: keys.length > 0,
      part_label: keys.length ? keys.map((k) => (/^\d$/.test(k) ? `P${k}` : k)).join(', ') : null,
      keys,
      qualifier,
      component_code: componentCode,
    });
  });
  return { paper, matches, unmatched, unmatched_parts: unmatchedParts };
}

export type CatalogueSubject = { id: number; name: string; code: string | null };

/** A row the import would add to the class's subjects. id is negative until saved. */
export type FillRow = {
  id: number;
  parent_id: number | null;
  name: string;
  subject_id: number | null;
  paper_code: string | null;
  /** Cambridge code for a new subject row (subject_node_codes). */
  board_code: string | null;
  kind: 'SUBJECT' | 'PART';
  why: string;
};

const sittingKey = (p: SoePaper) => `${p.paper_date}|${p.time_text.trim()}`;

/**
 * What to add to a class's subjects so its papers can be dated. Two cases only,
 * both read straight off the SOE:
 *  1. A paper names a catalogue subject the class has no row for, and its code
 *     agrees (9700 → BIOLOGY): add that subject.
 *  2. A row with no parts sits several papers at different times, each saying
 *     which component it is (P1 / P2, 9700/12 / 9700/22, THEORY / PRACTICAL):
 *     add one part per component, coded like the school's existing parts.
 * Anything else (a name and code that disagree, a row that already has parts,
 * a paper that doesn't say which component) is left alone.
 */
export function proposeFill(nodes: ImportNode[], papers: SoePaper[], catalogue: CatalogueSubject[]): FillRow[] {
  const out: FillRow[] = [];
  let next = -1;
  const usedSubjects = new Set(nodes.map((n) => n.subject_id).filter((x): x is number => x != null));
  const catByName = new Map(catalogue.map((c) => [norm(c.name), c]));
  const catByCode = new Map(catalogue.filter((c) => c.code).map((c) => [c.code!.trim(), c]));

  // 1. Subjects the class is missing.
  for (const p of papers) {
    for (const u of matchPaper(nodes, p).unmatched_parts) {
      const words = u.text.split(' ');
      const bases = STOP_TAILS.has(words[words.length - 1]) && words.length > 1 ? [u.text, words.slice(0, -1).join(' ')] : [u.text];
      const byName = bases.flatMap(spellings).map((s) => catByName.get(s)).find((c) => c != null) ?? null;
      const byCode = u.code_prefix ? (catByCode.get(u.code_prefix) ?? null) : null;
      if (!byName || (byCode && byCode.id !== byName.id) || usedSubjects.has(byName.id)) continue;
      usedSubjects.add(byName.id);
      out.push({
        id: next--,
        parent_id: null,
        name: byName.name,
        subject_id: byName.id,
        paper_code: null,
        board_code: u.code_prefix,
        kind: 'SUBJECT',
        why: byCode ? `On the SOE as "${u.text}" with code ${u.code_prefix}` : `On the SOE as "${u.text}"`,
      });
    }
  }
  const withSubjects: ImportNode[] = [...nodes, ...out.map((r) => fillNode(r, nodes.length))];

  // 2. Parts for rows that sit several components at different times.
  const hidden = hiddenIds(withSubjects, null);
  const sittings = new Map<number, { paper: SoePaper; m: PartMatch }[]>();
  for (const p of papers) {
    for (const m of matchPaper(withSubjects, p).matches) sittings.set(m.node_id, [...(sittings.get(m.node_id) ?? []), { paper: p, m }]);
  }
  for (const [nodeId, list] of sittings) {
    const node = withSubjects.find((n) => n.id === nodeId)!;
    if (withSubjects.some((n) => n.parent_id === nodeId && !hidden.has(n.id))) continue;
    if (new Set(list.map((x) => sittingKey(x.paper))).size < 2) continue;
    if (!list.every((x) => x.m.keys.length > 0)) continue;
    const keys = [...new Set(list.flatMap((x) => x.m.keys))];
    const digits = keys.every((k) => /^\d$/.test(k));
    if (!digits && !keys.every((k) => STOP_TAILS.has(k))) continue;
    keys.sort();
    const board = node.board_code ?? out.find((r) => r.id === nodeId)?.board_code ?? null;
    for (const k of keys) {
      const alone = list.filter((x) => x.m.keys.length === 1 && x.m.keys[0] === k);
      const quals = [...new Set(alone.map((x) => x.m.qualifier))];
      const qual = quals.length === 1 && quals[0] && !STOP_TAILS.has(quals[0]) ? ` (${quals[0]})` : quals[0] === 'PRACTICAL' ? ' (PRACTICAL)' : '';
      const codes = [...new Set(alone.map((x) => x.m.component_code).filter(Boolean))];
      out.push({
        id: next--,
        parent_id: nodeId,
        name: digits ? `PAPER ${k}${qual}` : `${node.name} ${k}`,
        subject_id: null,
        paper_code: digits ? (codes.length === 1 ? codes[0] : board ? `${board}/0${k}` : null) : null,
        board_code: null,
        kind: 'PART',
        why: `${node.name} sits ${list.length} papers at different times (${list.map((x) => x.m.part_label).join(', ')})`,
      });
    }
  }
  return out;
}

/** A proposed row as a tree node, after the existing ones. */
export function fillNode(r: FillRow, order: number): ImportNode {
  return {
    id: r.id,
    parent_id: r.parent_id,
    name: r.name,
    grading_kind: 'MARKS',
    is_removed: false,
    sort_order: 10_000 + order - r.id,
    counts_toward_parent: true,
    counts_toward_total: true,
    excluded_campus_ids: [],
    paper_code: r.paper_code,
    subject_id: r.subject_id,
    board_code: r.board_code,
  };
}

export type PlannedSlot = {
  node_id: number;
  paper_date: string;
  start_time: string | null;
  end_time: string | null;
};

export type UndatedRow = { node_id: number; reason: string };

export type ClassPlan = {
  /** Rows to tick: matched rows, their parents, and the marked parts under a whole-paper row. */
  ticked: number[];
  /** Dates per campus (null = the date every campus uses). */
  slots: (PlannedSlot & { campus_id: number | null })[];
  /** Ticked rows left without a date, and why. */
  undated: UndatedRow[];
  papers: PaperMatch[];
};

const fmtDay = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/**
 * One class's plan from its papers at each campus. papersByCampus: the papers each
 * campus sits (a campus may come from several schedules). classCampusIds: the
 * campuses that run the class.
 */
export function planClass(
  nodes: ImportNode[],
  papersByCampus: Map<number, SoePaper[]>,
  classCampusIds: number[],
): ClassPlan {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const hidden = hiddenIds(nodes, null);
  const ticked = new Set<number>();
  const undated = new Map<number, string>();
  const perCampus = new Map<number, Map<number, PlannedSlot>>();
  const matchCache = new Map<number, PaperMatch>();
  const matchOf = (p: SoePaper) => {
    if (!matchCache.has(p.id)) matchCache.set(p.id, matchPaper(nodes, p));
    return matchCache.get(p.id)!;
  };

  for (const [campusId, papers] of papersByCampus) {
    const sittings = new Map<number, { paper: SoePaper; m: PartMatch }[]>();
    for (const p of papers) {
      for (const m of matchOf(p).matches) {
        sittings.set(m.node_id, [
          ...(sittings.get(m.node_id) ?? []),
          { paper: p, m },
        ]);
      }
    }
    const slots = new Map<number, PlannedSlot>();
    for (const [nodeId, list] of sittings) {
      const node = byId.get(nodeId)!;
      ticked.add(nodeId);
      for (const a of ancestorIds(nodes, nodeId)) ticked.add(a);
      const wholePaper = list.length === 1 && !list[0].m.partial;
      if (wholePaper) {
        for (const d of descendantIds(nodes, nodeId)) {
          if (!hidden.has(d) && byId.get(d)!.grading_kind === 'MARKS')
            ticked.add(d);
        }
      }
      const dates = [...new Set(list.map((x) => x.paper.paper_date))];
      if (dates.length > 1) {
        const seen = list
          .map(
            (x) =>
              `${x.m.part_label ?? x.m.text} ${fmtDay(x.paper.paper_date)}`,
          )
          .join(', ');
        undated.set(
          nodeId,
          `${node.name} sits ${list.length} papers on different days (${seen}). Give it parts in Subjects, or set its date yourself.`,
        );
        continue;
      }
      if (node.excluded_campus_ids.includes(campusId)) continue;
      const times = [...new Set(list.map((x) => x.paper.time_text.trim()))];
      const t =
        times.length === 1 ? parseTimes(times[0]) : { start: null, end: null };
      slots.set(nodeId, {
        node_id: nodeId,
        paper_date: dates[0],
        start_time: t.start,
        end_time: t.end,
      });
    }
    perCampus.set(campusId, slots);
  }

  // A row whose date differs between campuses never collapses; a row that is
  // undated anywhere stays undated everywhere.
  const out: ClassPlan['slots'] = [];
  const nodeIds = new Set(
    [...perCampus.values()].flatMap((m) => [...m.keys()]),
  );
  for (const nodeId of nodeIds) {
    if (undated.has(nodeId)) continue;
    const node = byId.get(nodeId)!;
    const offering = classCampusIds.filter(
      (c) => !node.excluded_campus_ids.includes(c),
    );
    const at = offering.map((c) => perCampus.get(c)?.get(nodeId));
    const first = at[0];
    const same =
      first != null &&
      at.every(
        (s) =>
          s != null &&
          s.paper_date === first.paper_date &&
          s.start_time === first.start_time &&
          s.end_time === first.end_time,
      );
    if (same && offering.length > 0) {
      out.push({ ...first, campus_id: null });
      continue;
    }
    for (const [campusId, m] of perCampus) {
      const s = m.get(nodeId);
      if (s && classCampusIds.includes(campusId))
        out.push({ ...s, campus_id: campusId });
    }
  }

  const allPapers = [
    ...new Map(
      [...papersByCampus.values()].flat().map((p) => [p.id, p]),
    ).values(),
  ].sort((a, b) => a.paper_date.localeCompare(b.paper_date) || a.id - b.id);
  return {
    ticked: [...ticked].filter((id) => !hidden.has(id)),
    slots: out,
    undated: [...undated.entries()].map(([node_id, reason]) => ({
      node_id,
      reason,
    })),
    papers: allPapers.map(matchOf),
  };
}
