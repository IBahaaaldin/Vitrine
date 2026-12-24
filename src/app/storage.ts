import type { Database, Trace, TreeInfo, TreePage } from '../engine/index.ts';
import { byId, h, plural } from './dom.ts';
import type { Playback } from './playback.ts';

export interface PageOwner {
  tree: TreeInfo;
  page: TreePage;
}

/** Draws every B+tree in the file as a glass case, one cell per page, root on top. */
export class StorageView {
  readonly owners = new Map<number, PageOwner>();
  private readonly root = byId('storage');
  private readonly unused = byId<HTMLDetailsElement>('unused');
  private readonly cells = new Map<number, HTMLElement>();
  private readonly cases = new Map<string, HTMLElement>();
  private shown = new Map<number, string>();

  constructor(onInspect: (page: number) => void) {
    for (const root of [this.root, this.unused]) {
      root.addEventListener('click', (e) => {
        const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-page]');
        if (cell) onInspect(Number(cell.dataset.page));
      });
      root.addEventListener('keydown', (e) => this.moveFocus(e));
    }
  }

  load(db: Database, trace: Trace | null): void {
    this.cells.clear();
    this.cases.clear();
    this.owners.clear();
    this.shown.clear();
    const trees = db.trees().filter((t) => t.kind !== 'catalog');
    trees.sort((a, b) => b.pages.length - a.pages.length);
    for (const t of trees) this.drawCase(t, db);

    // Show the trees the query opens, in that order, and fold away the rest.
    const opened = new Set<string>();
    for (const e of trace?.events ?? []) {
      const owner = e.k === 'page' && this.owners.get(e.page);
      if (owner) opened.add(owner.tree.name);
    }
    if (opened.size === 0) for (const t of trees) opened.add(t.name);
    this.root.replaceChildren(...[...opened].map((name) => this.cases.get(name)!));

    const rest = trees.filter((t) => !opened.has(t.name));
    const pages = rest.reduce((n, t) => n + t.pages.length, 0);
    this.unused.hidden = rest.length === 0;
    this.unused.querySelector('summary')!.textContent =
      `Never opened: ${rest.map((t) => t.name).join(', ')} (${plural(pages, 'page')})`;
    this.unused.querySelector('div')!.replaceChildren(...rest.map((t) => this.cases.get(t.name)!));
  }

  private drawCase(tree: TreeInfo, db: Database): void {
    const levels: TreePage[][] = [];
    for (const p of tree.pages) {
      levels[p.level] ??= [];
      levels[p.level].push(p);
    }
    let first = true;
    const rows = levels.map((pages) =>
      h(
        'div',
        { class: 'level' },
        ...pages.map((p) => {
          const cell = h('button', {
            type: 'button',
            'data-page': p.id,
            tabindex: first ? 0 : -1,
          });
          first = false;
          this.cells.set(p.id, cell);
          this.owners.set(p.id, { tree, page: p });
          this.label(p.id, 0);
          return cell;
        }),
      ),
    );
    const about =
      tree.kind === 'table'
        ? `table of ${plural(db.catalog.table(tree.name).stats?.rows ?? 0, 'row')}`
        : `index on ${tree.table}`;
    const columns = Math.ceil(Math.sqrt(tree.pages.length * 4));
    const el = h(
      'figure',
      { class: `case ${tree.kind}`, style: `--columns:${Math.max(columns, 7)}` },
      h('div', { class: 'glass' }, ...rows),
      h(
        'figcaption',
        null,
        h('b', null, tree.name),
        ` ${about}, on ${plural(tree.pages.length, 'page')}`,
      ),
    );
    this.cases.set(tree.name, el);
  }

  private label(id: number, reads: number): void {
    const { tree, page } = this.owners.get(id)!;
    const kind = page.level === 0 && page.kind === 'interior' ? 'root' : page.kind;
    const text = `Page ${id}, ${kind} of ${tree.name}, ${reads === 0 ? 'not read' : `read ${plural(reads, 'time')}`}`;
    const cell = this.cells.get(id)!;
    cell.title = text;
    cell.setAttribute('aria-label', text);
  }

  /** Brings the cells in line with a moment of the playback, touching only those that changed. */
  update(p: Playback): void {
    const now = p.current?.k === 'page' && p.at < p.length ? p.current.page : null;
    const next = new Map<number, string>();
    for (const [id, reads] of p.pages) {
      const heat = reads === 1 ? 'r1' : reads < 6 ? 'r2' : 'r3';
      const state = `${heat}${p.cached.has(id) ? '' : ' evicted'}${id === now ? ' now' : ''}`;
      next.set(id, state);
      if (this.shown.get(id) !== state || now === id) {
        const cell = this.cells.get(id);
        if (!cell) continue;
        cell.className = state;
        this.label(id, reads);
      }
    }
    for (const id of this.shown.keys()) {
      if (next.has(id)) continue;
      const cell = this.cells.get(id);
      if (!cell) continue;
      cell.className = '';
      this.label(id, 0);
    }
    this.shown = next;
  }

  /** Arrow keys walk through the pages, so that Tab only has to stop once per case. */
  private moveFocus(e: KeyboardEvent): void {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 1, ArrowUp: -1 }[e.key];
    const from = (e.target as HTMLElement).closest<HTMLElement>('[data-page]');
    if (!step || !from) return;
    e.preventDefault();
    const all = [...from.closest('.case')!.querySelectorAll<HTMLElement>('[data-page]')];
    let i = all.indexOf(from) + step;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const { left, top } = from.getBoundingClientRect();
      const inRow = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        return Math.sign(r.top - top) === step && Math.abs(r.left - left) < r.width;
      };
      while (all[i] && !inRow(all[i])) i += step;
      if (!all[i]) i = all.indexOf(from) + step;
    }
    const to = all[i];
    if (!to) return;
    from.tabIndex = -1;
    to.tabIndex = 0;
    to.focus();
  }
}
