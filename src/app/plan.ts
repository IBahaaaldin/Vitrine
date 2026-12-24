import {
  describe,
  formatCount,
  inputs,
  type PlanNode,
  subqueries,
  type Trace,
} from '../engine/index.ts';
import { byId, h, plural } from './dom.ts';
import type { Playback } from './playback.ts';

interface NodeView {
  el: HTMLElement;
  rows: HTMLElement;
  reads: HTMLElement;
}

/** The plan as a tree, with counters that follow the playback. */
export class PlanView {
  private readonly root = byId('plan');
  private views: NodeView[] = [];
  private active: HTMLElement | null = null;

  load(trace: Trace | null): void {
    this.views = [];
    this.active = null;
    byId('considered').textContent = trace
      ? trace.considered > 1
        ? `Picked from ${plural(trace.considered, 'priced alternative')}. Rows flow from the bottom up.`
        : 'There was only one way to do it.'
      : 'Only SELECT has a plan to show.';
    this.root.replaceChildren(...(trace ? [h('ul', null, this.draw(trace.plan))] : []));
  }

  private draw(node: PlanNode, note?: string): HTMLElement {
    const { title, subject, details } = describe(node);
    const rows = h('b', null, '0');
    const reads = h('b', null, '0');
    const el = h(
      'div',
      { class: 'node' },
      note ? h('p', { class: 'note' }, note) : null,
      h('p', { class: 'title' }, h('strong', null, title), subject ? ` ${subject}` : ''),
      ...details.map(([label, text]) =>
        h('p', { class: 'detail' }, `${label} `, h('code', null, text)),
      ),
      h(
        'p',
        { class: 'counts' },
        rows,
        ` rows, ${formatCount(node.rows)} expected`,
        node.k === 'scan' ? ' · ' : '',
        node.k === 'scan' ? reads : '',
        node.k === 'scan' ? ' page reads' : '',
      ),
    );
    this.views[node.id] = { el, rows, reads };
    const below = [
      ...inputs(node).map((n) => this.draw(n)),
      ...subqueries(node).map((s) =>
        this.draw(
          s.plan!,
          `Subquery ${s.select.label}${s.select.free.size > 0 ? ', run for every row' : ', run once'}`,
        ),
      ),
    ];
    return h('li', null, el, below.length > 0 ? h('ul', null, ...below) : null);
  }

  update(p: Playback): void {
    this.views.forEach((v, id) => {
      v.rows.textContent = p.rows[id].toLocaleString('en-US');
      v.reads.textContent = p.reads[id].toLocaleString('en-US');
    });
    const next = p.current && p.at < p.length ? this.views[p.current.node].el : null;
    if (next === this.active) return;
    this.active?.classList.remove('active');
    next?.classList.add('active');
    this.active = next;
  }
}
