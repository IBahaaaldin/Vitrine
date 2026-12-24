import { formatReal, type Result, type Value } from '../engine/index.ts';
import { byId, h, plural } from './dom.ts';

const SHOWN = 100;

export const showValue = (v: Value): string =>
  v === null ? 'NULL' : typeof v === 'number' ? formatReal(v) : String(v);

/** The answer. Rows the playback has not reached yet are there, but faded. */
export class ResultsView {
  private readonly root = byId('results');
  private rows: HTMLElement[] = [];
  private total = 0;
  private revealed = 0;
  private readonly found = h('span');

  load(result: Result | null, message = ''): void {
    this.rows = [];
    this.revealed = 0;
    if (!result) {
      this.root.replaceChildren(h('p', null, message));
      return;
    }
    const { columns, rows } = result;
    this.rows = rows
      .slice(0, SHOWN)
      .map((row) =>
        h(
          'tr',
          { class: 'pending' },
          ...row.map((v) =>
            h(
              'td',
              { class: v === null ? 'null' : typeof v === 'string' ? null : 'number' },
              showValue(v),
            ),
          ),
        ),
      );
    this.total = rows.length;
    this.root.replaceChildren(
      h('h2', null, this.found),
      h(
        'div',
        { class: 'scroll', tabindex: 0, role: 'region', 'aria-label': 'Query result' },
        h(
          'table',
          null,
          h('thead', null, h('tr', null, ...columns.map((c) => h('th', { scope: 'col' }, c)))),
          h('tbody', null, ...this.rows),
        ),
      ),
    );
  }

  reveal(count: number): void {
    const to = Math.min(count, this.rows.length);
    for (let i = Math.min(to, this.revealed); i < Math.max(to, this.revealed); i++) {
      this.rows[i].classList.toggle('pending', i >= to);
    }
    this.revealed = to;
    this.found.textContent =
      count < this.total
        ? `${count.toLocaleString('en-US')} of ${plural(this.total, 'row')} found`
        : `${plural(this.total, 'row')}${this.total > SHOWN ? `, first ${SHOWN} shown` : ''}`;
  }
}
