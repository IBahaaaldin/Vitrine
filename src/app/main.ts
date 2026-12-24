import '@fontsource-variable/familjen-grotesk/wght.css';
import '@fontsource-variable/spline-sans-mono/wght.css';
import './style.css';
import { type Database, describe, parseScript, SqlError, type Trace } from '../engine/index.ts';
import { openMuseum } from './dataset.ts';
import { byId, h, plural } from './dom.ts';
import { Editor } from './editor.ts';
import { type Exhibit, exhibits } from './exhibits.ts';
import { Inspector } from './inspector.ts';
import { PlanView } from './plan.ts';
import { Playback } from './playback.ts';
import { ResultsView, showValue } from './results.ts';
import { StorageView } from './storage.ts';
import { Transport } from './transport.ts';

/** Enough for any sensible query, and small enough that a runaway join cannot hang the tab. */
const MAX_WORK = 1_500_000;

const toggles = {
  indexes: byId<HTMLInputElement>('use-indexes'),
  hashJoin: byId<HTMLInputElement>('use-hash'),
  reorder: byId<HTMLInputElement>('use-reorder'),
};
const pool = byId<HTMLSelectElement>('pool');

let db: Database = openMuseum(64);
let trace: Trace | null = null;
let playback: Playback | null = null;

let exhibit: Exhibit | null = null;

const editor = new Editor(run);
const inspector = new Inspector();
const storage = new StorageView((page) => inspector.open(db, page, storage.owners));
const plan = new PlanView();
const results = new ResultsView();
const transport = new Transport(refresh);

// ---------------------------------------------------------------- running a query

function run(): void {
  editor.clearError();
  if (exhibit && editor.value.trim() !== exhibit.sql) {
    mark(null);
    byId('caption').textContent =
      'Your own query. Try it again with indexes off or with less memory, and see what changes.';
  }
  const poolSize = Number(pool.value);
  const sql = editor.value;
  let offset = 0;
  try {
    const statements = parseScript(sql);
    if (statements.length === 0) throw new SqlError('nothing to run', 0);
    // Work on a copy, so that a script with a mistake leaves the last good run on screen.
    const fresh = openMuseum(poolSize);
    for (const [name, box] of Object.entries(toggles)) {
      fresh.settings[name as keyof typeof toggles] = box.checked;
    }
    let result: Trace | null = null;
    let changes = 0;
    statements.forEach(({ stmt, text }, i) => {
      offset = sql.indexOf(text, offset);
      if (i === statements.length - 1 && stmt.k === 'select') {
        result = fresh.trace(text, { maxWork: MAX_WORK });
      } else {
        changes = fresh.query(text).changes;
      }
      offset += text.length;
    });
    db = fresh;
    trace = result;
    show(poolSize, changes);
  } catch (e) {
    if (!(e instanceof SqlError)) throw e;
    // Statements are parsed one at a time after the first pass, so shift their positions.
    const at = e.pos === undefined ? null : e.pos + offset;
    const line =
      at !== null && sql.trim().includes('\n')
        ? ` (line ${sql.slice(0, at).split('\n').length})`
        : '';
    editor.showError(`${e.message[0].toUpperCase()}${e.message.slice(1)}${line}.`, at);
  }
}

function show(poolSize: number, changes: number): void {
  playback = trace && new Playback(trace, poolSize);
  storage.load(db, trace);
  plan.load(trace);
  results.load(
    trace?.result ?? null,
    `Done${changes > 0 ? `, ${plural(changes, 'row')} changed` : ''}. End with a SELECT to see it run.`,
  );
  compare();
  transport.load(playback);
}

/** Runs the same query with indexes the other way round, to show what the choice was worth. */
function compare(): void {
  const el = byId('compare');
  el.replaceChildren();
  if (!trace) return;
  const { sql } = lastSelect()!;
  const misses = (t: Trace) => t.io.reads - t.io.hits;
  const mine = misses(trace);
  const using = db.settings.indexes;
  let other: number;
  try {
    db.settings.indexes = !using;
    other = misses(db.trace(sql, { maxEvents: 0, maxWork: MAX_WORK }));
  } catch (e) {
    if (!(e instanceof SqlError)) throw e;
    el.append(
      h('p', null, `${using ? 'Without' : 'With'} indexes this is too much work to finish.`),
    );
    return;
  } finally {
    db.settings.indexes = using;
  }
  if (mine === other) {
    if (mine === 0) return;
    el.append(h('p', null, `It takes ${plural(mine, 'page')} with or without indexes.`));
    return;
  }
  const bar = (label: string, n: number, kind: string) =>
    h(
      'div',
      { class: `bar ${kind}` },
      h('span', null, label),
      h('i', { style: `width:${(n / Math.max(mine, other)) * 100}%` }),
      h('b', null, n.toLocaleString('en-US')),
    );
  el.append(
    bar('This plan', mine, 'mine'),
    bar(using ? 'Without indexes' : 'With indexes', other, 'other'),
  );
}

function lastSelect(): { sql: string } | null {
  const last = parseScript(editor.value).at(-1);
  return last ? { sql: last.text } : null;
}

// ---------------------------------------------------------------- following the playback

function refresh(): void {
  byId('figure').textContent = (playback?.misses ?? 0).toLocaleString('en-US');
  byId('figure-label').textContent =
    `${playback?.misses === 1 ? 'page' : 'pages'} read from disk, of ${db.pager.pageCount} in the file`;
  byId('position').textContent = playback
    ? `${playback.at.toLocaleString('en-US')} of ${playback.length.toLocaleString('en-US')}`
    : '';
  byId('narration').textContent = narrate();
  if (!playback || !trace) return;
  storage.update(playback);
  plan.update(playback);
  results.reveal(playback.rows[trace.plan.id]);
}

function narrate(): string {
  if (!playback || !trace) return 'There is no query to play back.';
  const e = playback.current;
  if (trace.io.reads === 0) return 'This query needs nothing from the file.';
  if (!e) return 'Memory is empty, and nothing has been read yet.';
  if (playback.at === playback.length) {
    const cut = trace.truncated ? ' The recording stops here, though the query went on.' : '';
    const saved =
      playback.hits > 0
        ? ` Another ${plural(playback.hits, 'read')} found the page still in memory.`
        : '';
    return `Done: ${plural(trace.result.rows.length, 'row')} from ${plural(playback.misses, 'page')} read from disk.${saved}${cut}`;
  }
  const { title } = describe(trace.nodes[e.node]);
  if (e.k === 'page') {
    const owner = storage.owners.get(e.page);
    const kind =
      owner?.page.level === 0 && owner.page.kind === 'interior'
        ? 'the root'
        : `a ${owner?.page.kind ?? 'page'}`;
    const article = kind === 'a interior' ? 'an interior page' : kind;
    const from = e.hit ? 'still in memory' : 'from disk';
    return `${title} reads page ${e.page}, ${article} of ${owner?.tree.name ?? 'the catalog'}, ${from}.`;
  }
  const row = e.row.map(showValue).join(', ');
  return `${title} passes on ${row.length > 90 ? `${row.slice(0, 90)}…` : row || 'a row'}.`;
}

// ---------------------------------------------------------------- examples

/** Highlights an example, or none of them. */
function mark(next: Exhibit | null): void {
  exhibit = next;
  const list = byId('exhibits');
  for (const a of list.querySelectorAll('a')) {
    if (a.hash !== `#${next?.id}`) {
      a.removeAttribute('aria-current');
      continue;
    }
    a.setAttribute('aria-current', 'true');
    // On a phone the examples are one long row. Move only that row, never the page.
    list.scrollLeft = a.offsetLeft - 40;
  }
}

function choose(next: Exhibit): void {
  mark(next);
  byId('caption').textContent = next.caption;
  for (const box of Object.values(toggles)) box.checked = true;
  pool.value = String(next.poolSize ?? 64);
  editor.value = next.sql;
  run();
}

const fromHash = () => exhibits.find((e) => `#${e.id}` === location.hash);

byId('exhibits').append(
  ...exhibits.map((e) => {
    const link = h('a', { href: `#${e.id}` }, e.title);
    // Following a link to where you already are fires no hashchange, but should start over.
    link.addEventListener('click', () => {
      if (location.hash === `#${e.id}`) choose(e);
    });
    return link;
  }),
);
addEventListener('hashchange', () => {
  const next = fromHash();
  if (next) choose(next);
});

byId('run').addEventListener('click', run);
for (const control of [...Object.values(toggles), pool]) control.addEventListener('change', run);

byId('key').append(
  ...[
    ['', 'Not read'],
    ['r1', 'Read once'],
    ['r2', 'Read again'],
    ['r3', 'Read 6 times or more'],
    ['r2 evicted', 'Dropped from memory'],
    ['r1 now', 'Being read'],
  ].map(([state, label]) => h('span', null, h('i', { class: `cell ${state}` }), label)),
);
byId('schema').append(
  ...[...db.catalog.tables.values()].flatMap((t) => [
    h('dt', null, t.name),
    h('dd', null, t.columns.map((c) => c.name).join(', ')),
  ]),
);

choose(fromHash() ?? exhibits[2]);
