import { type Database, inspectPage, type PageView, type Value } from '../engine/index.ts';
import { byId, h, plural } from './dom.ts';
import { showValue } from './results.ts';
import type { PageOwner } from './storage.ts';

/** Opens one page and shows what each of its bytes is for. */
export class Inspector {
  private readonly dialog = byId<HTMLDialogElement>('inspector');

  constructor() {
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close(); // the backdrop
    });
  }

  open(db: Database, id: number, owners: ReadonlyMap<number, PageOwner>): void {
    const owner = owners.get(id);
    if (!owner) return;
    const { tree } = owner;
    const table = db.catalog.table(tree.table ?? tree.name);
    const index = tree.kind === 'index' ? table.indexes.find((i) => i.name === tree.name)! : null;
    const view = inspectPage(db, id, { table, index });
    const go = (to: number) => () => this.open(db, to, owners);

    const used = view.regions
      .filter((r) => r.kind !== 'free' && r.kind !== 'dead')
      .reduce((n, r) => n + r.end - r.start, 0);
    const kind = owner.page.level === 0 && view.type === 'interior' ? 'root' : view.type;
    const summary =
      `A ${kind} page of ${tree.name}, ${Math.round((used / view.bytes.length) * 100)}% full. ` +
      (view.type === 'interior'
        ? `It holds no rows, only directions to ${plural(view.cells.length + 1, 'page')} below.`
        : `It holds ${plural(view.cells.length, tree.kind === 'index' ? 'entry' : 'row', tree.kind === 'index' ? 'entries' : 'rows')}.`);

    const columns = index ? index.columns.map((c) => table.columns[c].name) : ['id'];
    const close = h('button', { type: 'button', onclick: () => this.dialog.close() }, 'Close');
    this.dialog.replaceChildren(
      h('header', null, h('h2', { id: 'inspector-title' }, `Page ${id}`), close),
      h('p', null, summary),
      h(
        'p',
        { class: 'links' },
        owner.page.parent ? pageLink('Up', owner.page.parent, go) : null,
        view.left ? pageLink('Previous', view.left, go) : null,
        view.right ? pageLink('Next', view.right, go) : null,
      ),
      view.type === 'interior'
        ? directions(view, columns, go)
        : contents(view, index ? [...columns, 'row id'] : table.columns.map((c) => c.name), !index),
      h('h3', null, `All ${view.bytes.length.toLocaleString('en-US')} bytes`),
      h(
        'p',
        { class: 'key' },
        ...(['header', 'slots', 'free', 'cell'] as const).map((k) =>
          h('span', null, h('i', { class: `region ${k}` }), regionNames[k]),
        ),
      ),
      hexdump(view),
    );
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.scrollTop = 0;
  }
}

const regionNames = {
  header: 'Header',
  slots: 'Slots, pointing at the cells in key order',
  free: 'Free space',
  cell: 'Cells, in the order they arrived',
};

type Go = (page: number) => () => void;

const pageLink = (label: string, page: number, go: Go) =>
  h('button', { type: 'button', onclick: go(page) }, `${label}: page ${page}`);

function directions(view: PageView, columns: string[], go: Go): HTMLElement {
  const key = (v: Value[]) => v.map(showValue).join(', ');
  const name = columns.join(', ');
  const { cells } = view;
  const row = (range: string, page: number) =>
    h(
      'tr',
      null,
      h('td', null, range),
      h('td', null, h('button', { type: 'button', onclick: go(page) }, `Page ${page}`)),
    );
  return grid(
    ['If the key is', 'Go to'],
    [
      ...cells.map((c, i) =>
        row(
          i === 0
            ? `${name} below ${key(c.key)}`
            : `${name} from ${key(cells[i - 1].key)}, below ${key(c.key)}`,
          c.child!,
        ),
      ),
      row(
        cells.length > 0 ? `${name} from ${key(cells.at(-1)!.key)}` : 'anything',
        view.lastChild!,
      ),
    ],
  );
}

function contents(view: PageView, columns: string[], isTable: boolean): HTMLElement {
  const rows = view.cells.map((c) => {
    const values = isTable ? c.row : c.key;
    if (!values)
      return h('tr', null, h('td', { colspan: columns.length }, 'Continues on overflow pages'));
    return h('tr', null, ...values.map((v) => h('td', { class: cellClass(v) }, showValue(v))));
  });
  return grid(columns, rows);
}

const cellClass = (v: Value) => (v === null ? 'null' : typeof v === 'string' ? null : 'number');

const grid = (head: string[], rows: HTMLElement[]) =>
  h(
    'div',
    { class: 'scroll', tabindex: 0, role: 'region', 'aria-label': 'Page contents' },
    h(
      'table',
      null,
      h('thead', null, h('tr', null, ...head.map((c) => h('th', { scope: 'col' }, c)))),
      h('tbody', null, ...rows),
    ),
  );

function hexdump(view: PageView): HTMLElement {
  let cells = 0;
  return h(
    'div',
    { class: 'hex' },
    ...view.regions.map((r) => {
      const bytes = [...view.bytes.subarray(r.start, r.end)];
      const text = bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ');
      const alternate = r.kind === 'cell' && cells++ % 2 === 1 ? ' alternate' : '';
      const slot = r.slot === null ? '' : `, slot ${r.slot}`;
      return h(
        'span',
        {
          class: `region ${r.kind}${alternate}`,
          title: `${r.kind}${slot}, bytes ${r.start} to ${r.end - 1}`,
        },
        `${text} `,
      );
    }),
  );
}
