import {
  describe,
  formatCount,
  inputs,
  type PlanNode,
  subqueries,
  type Trace,
} from '../engine/index.ts';
import { byId, h } from './dom.ts';
import type { Playback } from './playback.ts';

/** What a step does, for someone who has never read a query plan. */
function inPlainWords(node: PlanNode): string {
  switch (node.k) {
    case 'scan': {
      const seek = node.keyCondition.length > 0;
      if (node.access === 'table')
        return seek ? 'Goes straight to the right place in the table' : 'Reads the whole table';
      if (node.access === 'covering')
        return seek
          ? 'Finds the matches in the index, which has everything it needs'
          : 'Reads the index, which has everything it needs';
      return seek
        ? 'Finds the matches in the index, then gets each row from the table'
        : 'Follows the index in order, getting each row from the table';
    }
    case 'loop':
      return node.params.length > 0
        ? 'For each row of the first step below, looks up its matches in the second'
        : 'Compares every row of the first step below with every row of the second';
    case 'hash':
      return 'Holds the second step below in memory, then matches the first against it';
    case 'filter':
      return 'Keeps only the rows that match';
    case 'project':
      return 'Picks the columns to show';
    case 'aggregate':
      return node.keys.length > 0
        ? 'Sorts rows into groups and adds up each'
        : 'Adds up all the rows';
    case 'distinct':
      return 'Drops rows it has already seen';
    case 'sort':
      return node.limit ? 'Keeps only the top few rows, in order' : 'Puts the rows in order';
    case 'limit':
      return 'Stops as soon as there are enough rows';
    case 'one':
      return 'Starts with nothing, because no table is involved';
  }
}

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
        ? `How the database chose to answer, out of ${trace.considered.toLocaleString('en-US')} ways it compared. Read it from the bottom up.`
        : 'How the database answers. Read it from the bottom up.'
      : 'Only SELECT has a plan to show.';
    this.root.replaceChildren(...(trace ? [h('ul', null, this.draw(trace.plan))] : []));
  }

  /** @param repeated the node runs once per row of another, and its estimate is for one run */
  private draw(node: PlanNode, repeated = false, note?: string): HTMLElement {
    const { title, subject, details } = describe(node);
    const rows = h('b', null, '0');
    const reads = h('b', null, '0');
    const el = h(
      'div',
      { class: 'node' },
      note ? h('p', { class: 'note' }, note) : null,
      h('p', { class: 'title' }, h('strong', null, title), subject ? ` ${subject}` : ''),
      h('p', { class: 'plain' }, inPlainWords(node)),
      ...details.map(([label, text]) =>
        h('p', { class: 'detail' }, `${label} `, h('code', null, text)),
      ),
      h(
        'p',
        { class: 'counts' },
        rows,
        ` rows, ${formatCount(node.rows)} expected${repeated ? ' each time' : ''}`,
        node.k === 'scan' ? ' · ' : '',
        node.k === 'scan' ? reads : '',
        node.k === 'scan' ? ' pages opened' : '',
      ),
    );
    this.views[node.id] = { el, rows, reads };
    const below = [
      ...inputs(node).map((n, i) =>
        this.draw(n, repeated || (node.k === 'loop' && node.params.length > 0 && i === 1)),
      ),
      ...subqueries(node).map((s) =>
        this.draw(
          s.plan!,
          repeated || s.select.free.size > 0,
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
