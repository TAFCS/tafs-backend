import {
  ImportNode,
  SoePaper,
  matchPaper,
  norm,
  parseTimes,
  planClass,
} from './soe-import.logic';

let nextId = 1;
const node = (
  name: string,
  parent: number | null = null,
  extra: Partial<ImportNode> = {},
): ImportNode => ({
  id: nextId++,
  parent_id: parent,
  name,
  grading_kind: 'MARKS',
  is_removed: false,
  sort_order: 0,
  counts_toward_parent: true,
  counts_toward_total: true,
  excluded_campus_ids: [],
  paper_code: null,
  ...extra,
});

/** A JR-I-like tree: English and Urdu with parts, Computer Science with a practical. */
function jrTree() {
  nextId = 1;
  const english = node('ENGLISH');
  const urdu = node('URDU');
  const cs = node('COMPUTER SCIENCE');
  const nodes = [
    english,
    node('ENGLISH COMPREHENSION', english.id),
    node('ENGLISH CREATIVE', english.id),
    node('ENGLISH GRAMMAR', english.id),
    node('ENGLISH LITERATURE', english.id),
    node('ENGLISH SPELLING COMPETITION', english.id, {
      grading_kind: 'GRADES',
    }),
    urdu,
    node('URDU COMPREHENSION', urdu.id),
    node('URDU CREATIVE', urdu.id),
    node('URDU GRAMMAR', urdu.id),
    node('URDU LITERATURE', urdu.id),
    cs,
    node('COMPUTER PRACTICAL', cs.id),
    node('MATHEMATICS'),
    node('SCIENCE'),
    node('ART', null, { grading_kind: 'REMARKS' }),
  ];
  const id = (name: string) => nodes.find((n) => n.name === name)!.id;
  return { nodes, id };
}

let paperId = 1;
const paper = (
  subject: string,
  date: string,
  time = '8:00 – 11:30',
): SoePaper => ({
  id: paperId++,
  subject,
  code: null,
  paper_date: date,
  time_text: time,
});

describe('SOE import — reading paper text', () => {
  it('normalises abbreviations and punctuation', () => {
    expect(norm('Comp. Science')).toBe('COMPUTER SCIENCE');
    expect(norm('B. STUDIES P1')).toBe('BUSINESS STUDIES P1');
    expect(norm('ISLAMIAT')).toBe('ISLAMIYAT');
  });

  it('reads school times as 24-hour, afternoon when the hour is early', () => {
    expect(parseTimes('8:00 – 11:30')).toEqual({
      start: '08:00',
      end: '11:30',
    });
    expect(parseTimes('11:00 - 1:00')).toEqual({
      start: '11:00',
      end: '13:00',
    });
    expect(parseTimes('12:00 – 2:00')).toEqual({
      start: '12:00',
      end: '14:00',
    });
    expect(parseTimes('Morning')).toEqual({ start: null, end: null });
  });

  it('splits "&" papers and lends the last word to a one-word part', () => {
    const { nodes, id } = jrTree();
    const m = matchPaper(
      nodes,
      paper('ENGLISH & URDU COMPREHENSION', '2026-12-11'),
    );
    expect(m.matches.map((x) => x.node_id)).toEqual([
      id('ENGLISH COMPREHENSION'),
      id('URDU COMPREHENSION'),
    ]);
    expect(m.unmatched).toEqual([]);
  });

  it('matches "CREATIVE WRITING" to the CREATIVE row and keeps two-word parts whole', () => {
    const { nodes, id } = jrTree();
    expect(
      matchPaper(nodes, paper('ENGLISH CREATIVE WRITING', '2026-12-09'))
        .matches[0].node_id,
    ).toBe(id('ENGLISH CREATIVE'));
    const m = matchPaper(
      nodes,
      paper('COMPUTER PRACTICAL & URDU LITERATURE', '2026-12-10'),
    );
    expect(m.matches.map((x) => x.node_id)).toEqual([
      id('COMPUTER PRACTICAL'),
      id('URDU LITERATURE'),
    ]);
  });

  it('lists a part that names no row instead of guessing', () => {
    const { nodes } = jrTree();
    const m = matchPaper(nodes, paper('SINDHI / MATHEMATICS', '2026-12-10'));
    expect(m.unmatched).toEqual(['SINDHI']);
    expect(m.matches).toHaveLength(1);
  });

  it('uses the part whose paper code ends /01 for "P1"', () => {
    nextId = 100;
    const ps = node('PAKISTAN STUDIES');
    const hist = node('HISTORY', ps.id, { paper_code: '2059/01' });
    const geo = node('GEOGRAPHY', ps.id, { paper_code: '2059/02' });
    const nodes = [ps, hist, geo];
    expect(
      matchPaper(nodes, paper('PAKISTAN STUDIES P1', '2026-12-11')).matches,
    ).toEqual([
      {
        text: 'PAKISTAN STUDIES P1',
        node_id: hist.id,
        partial: false,
        part_label: null,
      },
    ]);
    expect(
      matchPaper(nodes, paper('PAKISTAN STUDIES P2', '2026-12-14')).matches[0]
        .node_id,
    ).toBe(geo.id);
  });

  it('does not use a name two rows share', () => {
    nextId = 200;
    const a = node('ENGLISH');
    const nodes = [
      a,
      node('GRAMMAR', a.id),
      node('URDU'),
      node('GRAMMAR', 202),
    ];
    expect(matchPaper(nodes, paper('GRAMMAR', '2026-12-09')).unmatched).toEqual(
      ['GRAMMAR'],
    );
  });
});

describe('SOE import — planning a class', () => {
  it('ticks matched rows and their parents, dates each paper, leaves spelling and art alone', () => {
    const { nodes, id } = jrTree();
    const plan = planClass(
      nodes,
      new Map([
        [
          1,
          [
            paper('ENGLISH CREATIVE WRITING', '2026-12-09'),
            paper('ENGLISH & URDU COMPREHENSION', '2026-12-11'),
            paper('COMPUTER SCIENCE', '2026-12-17'),
          ],
        ],
      ]),
      [1],
    );
    expect(plan.ticked).toEqual(
      expect.arrayContaining([
        id('ENGLISH'),
        id('ENGLISH CREATIVE'),
        id('ENGLISH COMPREHENSION'),
        id('URDU'),
        id('URDU COMPREHENSION'),
        id('COMPUTER SCIENCE'),
        id('COMPUTER PRACTICAL'),
      ]),
    );
    expect(plan.ticked).not.toContain(id('ENGLISH SPELLING COMPETITION'));
    expect(plan.ticked).not.toContain(id('ENGLISH GRAMMAR'));
    expect(plan.ticked).not.toContain(id('ART'));
    expect(
      plan.slots.find((s) => s.node_id === id('ENGLISH CREATIVE')),
    ).toEqual({
      node_id: id('ENGLISH CREATIVE'),
      campus_id: null,
      paper_date: '2026-12-09',
      start_time: '08:00',
      end_time: '11:30',
    });
    expect(plan.slots.some((s) => s.node_id === id('ENGLISH'))).toBe(false);
  });

  it('leaves a row with papers on two days ticked but undated', () => {
    nextId = 300;
    const phy = node('PHYSICS');
    const plan = planClass(
      [phy],
      new Map([
        [
          1,
          [
            paper('PHYSICS PRACTICAL', '2026-12-09'),
            paper('PHYSICS THEORY', '2026-12-12'),
          ],
        ],
      ]),
      [1],
    );
    expect(plan.ticked).toEqual([phy.id]);
    expect(plan.slots).toEqual([]);
    expect(plan.undated[0].reason).toMatch(
      /PHYSICS sits 2 papers on different days/,
    );
  });

  it('gives one date for every campus when they agree, campus dates when they differ', () => {
    const { nodes, id } = jrTree();
    const plan = planClass(
      nodes,
      new Map([
        [
          1,
          [paper('MATHEMATICS', '2026-12-14'), paper('SCIENCE', '2026-12-18')],
        ],
        [
          2,
          [paper('MATHEMATICS', '2026-12-14'), paper('SCIENCE', '2026-12-19')],
        ],
      ]),
      [1, 2],
    );
    expect(plan.slots.filter((s) => s.node_id === id('MATHEMATICS'))).toEqual([
      {
        node_id: id('MATHEMATICS'),
        campus_id: null,
        paper_date: '2026-12-14',
        start_time: '08:00',
        end_time: '11:30',
      },
    ]);
    expect(
      plan.slots
        .filter((s) => s.node_id === id('SCIENCE'))
        .map((s) => [s.campus_id, s.paper_date]),
    ).toEqual([
      [1, '2026-12-18'],
      [2, '2026-12-19'],
    ]);
  });

  it('dates only the campuses on the schedule when it does not cover every campus', () => {
    const { nodes, id } = jrTree();
    const plan = planClass(
      nodes,
      new Map([[1, [paper('MATHEMATICS', '2026-12-14')]]]),
      [1, 2],
    );
    expect(plan.slots).toEqual([
      {
        node_id: id('MATHEMATICS'),
        campus_id: 1,
        paper_date: '2026-12-14',
        start_time: '08:00',
        end_time: '11:30',
      },
    ]);
  });

  it('ticks the marked parts under a whole-subject paper', () => {
    const { nodes, id } = jrTree();
    const plan = planClass(
      nodes,
      new Map([[1, [paper('ENGLISH', '2026-12-15')]]]),
      [1],
    );
    expect(plan.ticked).toEqual(
      expect.arrayContaining([
        id('ENGLISH'),
        id('ENGLISH GRAMMAR'),
        id('ENGLISH LITERATURE'),
      ]),
    );
    expect(plan.ticked).not.toContain(id('ENGLISH SPELLING COMPETITION'));
  });
});
