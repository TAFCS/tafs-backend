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

export type ImportNode = RunNode & { paper_code?: string | null };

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
};

export type PaperMatch = {
  paper: SoePaper;
  matches: PartMatch[];
  /** Parts of the paper's text that match no row. */
  unmatched: string[];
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

/** Match one paper's text against a class's rows. */
export function matchPaper(nodes: ImportNode[], paper: SoePaper): PaperMatch {
  const { by, hidden } = nameIndex(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kidsOf = (id: number) =>
    nodes.filter((n) => n.parent_id === id && !hidden.has(n.id));
  const find = (text: string): number | null => {
    for (const s of spellings(text)) {
      const ids = by.get(s);
      if (ids?.length === 1) return ids[0];
    }
    return null;
  };

  const parts = norm(paper.subject)
    .split(/\s*(?:\/|&|\bAND\b)\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  const lastWords = parts.length > 1 ? parts[parts.length - 1].split(' ') : [];
  const tail = lastWords.length > 1 ? lastWords[lastWords.length - 1] : null;

  const matches: PartMatch[] = [];
  const unmatched: string[] = [];
  parts.forEach((raw, i) => {
    const split = splitPaperNumbers(raw);
    const papers = split.papers;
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
      unmatched.push(raw);
      return;
    }

    // "PAKISTAN STUDIES P1": the part whose paper code ends /01, when the row has one per paper.
    if (papers.length) {
      const kids = kidsOf(id);
      const picked = papers.map((p) =>
        kids.filter((k) =>
          new RegExp(`/0?${p}$`).test(
            (byId.get(k.id)?.paper_code ?? '').trim(),
          ),
        ),
      );
      if (picked.every((list) => list.length === 1)) {
        papers.forEach((p, j) =>
          matches.push({
            text: raw,
            node_id: picked[j][0].id,
            partial: false,
            part_label: null,
          }),
        );
        return;
      }
      matches.push({
        text: raw,
        node_id: id,
        partial: true,
        part_label: papers.map((p) => `P${p}`).join(', '),
      });
      return;
    }
    matches.push({
      text: raw,
      node_id: id,
      partial: component != null,
      part_label: component,
    });
  });
  return { paper, matches, unmatched };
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
