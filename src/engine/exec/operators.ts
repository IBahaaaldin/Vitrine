import type { TableInfo } from '../catalog.ts';
import { SqlError } from '../errors.ts';
import type { Expr } from '../plan/expr.ts';
import type { Bound, HashJoinNode, NestedLoopNode, PlanNode, ScanNode } from '../plan/nodes.ts';
import {
  decodeKey,
  decodeRecord,
  decodeRowid,
  encodeKey,
  encodeRowid,
  prefixSuccessor,
} from '../storage/bytes.ts';
import {
  type ColumnType,
  compareValues,
  hashKey,
  hashRow,
  type Row,
  type Value,
} from '../value.ts';
import {
  type Build,
  type Context,
  compile,
  compileAll,
  type Fn,
  type Next,
  type Operator,
  spend,
} from './compile.ts';
import { accumulator } from './functions.ts';

/**
 * Builds the executable form of a plan. Execution is pull-based (the Volcano model): each
 * operator hands out one row at a time and asks its inputs for more only when needed, so
 * a LIMIT stops all work below it simply by not asking again.
 *
 * @param wrap sees every operator as it is built, which is how EXPLAIN ANALYZE and the
 *   tracer observe a query without the operators knowing about them
 */
export function buildPlan(root: PlanNode, wrap?: (node: PlanNode, op: Operator) => Operator) {
  const build: Build = (node) => {
    const op = operator(node, build);
    return wrap ? wrap(node, op) : op;
  };
  return build(root);
}

function drain(next: Next): Row[] {
  const out: Row[] = [];
  for (let r = next(); r; r = next()) out.push(r);
  return out;
}

function operator(node: PlanNode, build: Build): Operator {
  switch (node.k) {
    case 'scan':
      return scan(node, build);
    case 'loop':
      return nestedLoop(node, build);
    case 'hash':
      return hashJoin(node, build);
    case 'one':
      return {
        open() {
          let done = false;
          return () => {
            if (done) return null;
            done = true;
            return [];
          };
        },
      };
    case 'filter': {
      const input = build(node.input);
      const keep = compileAll(node.where, node.once ? [] : node.input.out, build);
      if (node.once) return { open: (cx) => (keep([], cx) ? input.open(cx) : () => null) };
      return {
        open(cx) {
          const next = input.open(cx);
          return () => {
            for (;;) {
              const row = next();
              if (!row || keep(row, cx)) return row;
            }
          };
        },
      };
    }
    case 'project': {
      const input = build(node.input);
      const exprs = node.exprs.map((e) => compile(e, node.input.out, build));
      return {
        open(cx) {
          const next = input.open(cx);
          return () => {
            const row = next();
            return row && exprs.map((f) => f(row, cx));
          };
        },
      };
    }
    case 'aggregate':
      return aggregate(node, build);
    case 'distinct': {
      const input = build(node.input);
      return {
        open(cx) {
          const next = input.open(cx);
          const seen = new Set<string>();
          return () => {
            for (;;) {
              const row = next();
              if (!row) return null;
              const key = hashRow(row);
              if (seen.has(key)) continue;
              seen.add(key);
              return row;
            }
          };
        },
      };
    }
    case 'sort':
      return sort(node, build);
    case 'limit': {
      const input = build(node.input);
      const window = limits(node.limit, node.offset, build);
      return {
        open(cx) {
          let { limit, offset } = window(cx);
          const next = limit === 0 ? () => null : input.open(cx);
          return () => {
            for (; offset > 0; offset--) if (!next()) return null;
            return limit-- > 0 ? next() : null;
          };
        },
      };
    }
  }
}

function limits(limit: Expr | null, offset: Expr | null, build: Build) {
  const count = (e: Expr | null, name: string, missing: number) => {
    if (!e) return () => missing;
    const f = compile(e, [], build);
    return (cx: Context) => {
      const v = f([], cx);
      if (typeof v !== 'bigint') throw new SqlError(`${name} must be an integer`);
      return v < 0n ? missing : Number(v);
    };
  };
  const l = count(limit, 'LIMIT', Infinity);
  const o = count(offset, 'OFFSET', 0);
  return (cx: Context) => ({ limit: l(cx), offset: o(cx) });
}

// ---------------------------------------------------------------- scans

type KeyRange = { lo: Uint8Array | null; hi: Uint8Array | null };

/**
 * Converts a value to the type a key column is stored as, for an equality seek. Returns
 * undefined if nothing in the column could be equal, as with `integer_column = 1.5`.
 */
function exactKey(v: Value, type: ColumnType): Value | undefined {
  if (v === null) return undefined;
  if (type === 'TEXT') return typeof v === 'string' ? v : undefined;
  if (typeof v === 'string') return undefined;
  if (type === 'REAL') {
    const n = Number(v);
    return typeof v === 'number' || BigInt(n) === v ? n : undefined;
  }
  if (typeof v === 'bigint') return v;
  return Number.isInteger(v) && Math.abs(v) < 2 ** 63 ? BigInt(v) : undefined;
}

/**
 * Converts a range bound to a key column's type. The result may admit slightly too much,
 * which is safe because scans recheck their conditions. 'all' means the bound excludes no
 * value of the column, and 'none' that it excludes every one.
 */
function boundKey(v: Value, type: ColumnType, side: 'lower' | 'upper'): Value | 'all' | 'none' {
  if (v === null) return 'none';
  // Numbers sort before text, whatever their values.
  if (type === 'TEXT' && typeof v !== 'string') return side === 'lower' ? 'all' : 'none';
  if (type !== 'TEXT' && typeof v === 'string') return side === 'lower' ? 'none' : 'all';
  if (type === 'INTEGER' && typeof v === 'number') {
    if (v >= 2 ** 63) return side === 'lower' ? 'none' : 'all';
    if (v < -(2 ** 63)) return side === 'lower' ? 'all' : 'none';
    return BigInt(side === 'lower' ? Math.ceil(v) : Math.floor(v));
  }
  if (type === 'REAL' && typeof v === 'bigint') return Number(v);
  return v;
}

function scan(node: ScanNode, build: Build): Operator {
  const { table, index, access } = node;
  const keyColumns = index ? index.columns : [-1];
  const typeAt = (i: number): ColumnType =>
    keyColumns[i] === -1 ? 'INTEGER' : table.columns[keyColumns[i]].type;
  const equal = node.equal.map((e) => compile(e, [], build));
  const bound = (b: Bound | null) => b && { f: compile(b.expr, [], build), inclusive: b.inclusive };
  const lower = bound(node.lower);
  const upper = bound(node.upper);
  const recheck = compileAll(node.keyCondition, node.out, build);
  const keep = compileAll(node.filter, node.out, build);
  const encode = (values: Value[]) =>
    index
      ? encodeKey(values)
      : values.length > 0
        ? encodeRowid(values[0] as bigint)
        : new Uint8Array();

  /** The span of keys to read, or null if no row can match. */
  const range = (cx: Context): KeyRange | null => {
    const prefix: Value[] = [];
    for (let i = 0; i < equal.length; i++) {
      const v = exactKey(equal[i]([], cx), typeAt(i));
      if (v === undefined) return null;
      prefix.push(v);
    }
    const start = encode(prefix);
    let lo: Uint8Array | null = start.length > 0 ? start : null;
    let hi: Uint8Array | null = start.length > 0 ? prefixSuccessor(start) : null;
    if (!lower && !upper) return { lo, hi };

    const type = typeAt(prefix.length);
    // Comparisons are never true for NULL, and NULL sorts first, so start after it.
    if (index) lo = prefixSuccessor(encodeKey([...prefix, null]));
    if (lower) {
      const raw = lower.f([], cx);
      const v = boundKey(raw, type, 'lower');
      if (v === 'none') return null;
      if (v !== 'all') {
        const key = encode([...prefix, v]);
        // An exclusive bound can skip its own value, but only if converting changed nothing.
        lo = !lower.inclusive && compareValues(raw, v) === 0 ? prefixSuccessor(key) : key;
        if (!lo) return null;
      }
    }
    if (upper) {
      const raw = upper.f([], cx);
      const v = boundKey(raw, type, 'upper');
      if (v === 'none') return null;
      if (v !== 'all') {
        const key = encode([...prefix, v]);
        hi = !upper.inclusive && compareValues(raw, v) === 0 ? key : prefixSuccessor(key);
      }
    }
    return { lo, hi };
  };

  const fromTable = tableReader(table, node.columns);
  const fromIndex = index && indexReader(table, index.columns, node.columns);

  return {
    open(cx) {
      const span = range(cx);
      if (!span) return () => null;
      const tree = index ? index.tree : table.tree;
      const next = tree.scan(span.lo, span.hi, node.reverse);
      return () => {
        for (;;) {
          const entry = next();
          if (!entry) return null;
          spend(cx);
          let row: Row;
          if (access === 'table') {
            row = fromTable(entry.key, entry.value);
          } else if (access === 'covering') {
            row = fromIndex!(entry.key);
          } else {
            const key = entry.key.slice(-8);
            const record = table.tree.get(key);
            if (!record) throw new Error(`index ${index!.name} points at a missing row`);
            row = fromTable(key, record);
          }
          if (recheck(row, cx) && keep(row, cx)) return row;
        }
      };
    },
  };
}

function tableReader(table: TableInfo, columns: number[]) {
  const needsRecord = columns.some((c) => c !== -1 && c !== table.rowidColumn);
  return (key: Uint8Array, record: Uint8Array): Row => {
    const values = needsRecord ? decodeRecord(record) : [];
    return columns.map((c) => (c === -1 || c === table.rowidColumn ? decodeRowid(key) : values[c]));
  };
}

function indexReader(table: TableInfo, keyColumns: number[], columns: number[]) {
  const at = columns.map((c) => (c === table.rowidColumn ? -1 : keyColumns.indexOf(c)));
  return (key: Uint8Array): Row => {
    const values = decodeKey(key, keyColumns.length);
    return at.map((i) => (i === -1 ? decodeRowid(key) : values[i]));
  };
}

// ---------------------------------------------------------------- joins

function nestedLoop(node: NestedLoopNode, build: Build): Operator {
  const left = build(node.left);
  const right = build(node.right);
  const on = compileAll(node.on, node.out, build);
  const nulls: Row = node.right.out.map(() => null);
  const params = node.params.map((id) => [id, node.left.out.indexOf(id)] as const);

  return {
    open(cx) {
      const nextLeft = left.open(cx);
      let kept: Row[] | null = null;
      let current: Row | null = null;
      let nextRight: Next = () => null;
      let matched = false;
      return () => {
        for (;;) {
          if (!current) {
            current = nextLeft();
            if (!current) return null;
            matched = false;
            if (params.length > 0) {
              for (const [id, at] of params) cx.outer[id] = current[at];
              nextRight = right.open(cx);
            } else {
              kept ??= drain(right.open(cx));
              const rows = kept;
              let i = 0;
              nextRight = () => rows[i++] ?? null;
            }
          }
          const r = nextRight();
          if (r) {
            spend(cx);
            const row = [...current, ...r];
            if (!on(row, cx)) continue;
            matched = true;
            return row;
          }
          const l: Row = current;
          current = null;
          if (node.type === 'left' && !matched) return [...l, ...nulls];
        }
      };
    },
  };
}

function hashJoin(node: HashJoinNode, build: Build): Operator {
  const left = build(node.left);
  const right = build(node.right);
  const leftKeys = node.leftKeys.map((e) => compile(e, node.left.out, build));
  const rightKeys = node.rightKeys.map((e) => compile(e, node.right.out, build));
  const on = compileAll(node.on, node.out, build);
  const nulls: Row = node.right.out.map(() => null);

  /** The hash key of a row, or null if some part is NULL and so cannot equal anything. */
  const keyOf = (fns: Fn[], row: Row, cx: Context): Value => {
    if (fns.length === 1) return hashKey(fns[0](row, cx));
    const parts: Row = [];
    for (const f of fns) {
      const v = f(row, cx);
      if (v === null) return null;
      parts.push(v);
    }
    return hashRow(parts);
  };

  return {
    open(cx) {
      let buckets: Map<Value, Row[]> | null = null;
      const nextLeft = left.open(cx);
      let current: Row | null = null;
      let bucket: Row[] = [];
      let i = 0;
      let matched = false;
      return () => {
        if (!buckets) {
          buckets = new Map();
          const next = right.open(cx);
          for (let r = next(); r; r = next()) {
            const key = keyOf(rightKeys, r, cx);
            if (key === null) continue;
            const rows = buckets.get(key);
            if (rows) rows.push(r);
            else buckets.set(key, [r]);
          }
        }
        for (;;) {
          if (!current) {
            current = nextLeft();
            if (!current) return null;
            const key = keyOf(leftKeys, current, cx);
            bucket = (key !== null && buckets.get(key)) || [];
            i = 0;
            matched = false;
          }
          if (i < bucket.length) {
            spend(cx);
            const row = [...current, ...bucket[i++]];
            if (!on(row, cx)) continue;
            matched = true;
            return row;
          }
          const l: Row = current;
          current = null;
          if (node.type === 'left' && !matched) return [...l, ...nulls];
        }
      };
    },
  };
}

// ---------------------------------------------------------------- grouping and sorting

function aggregate(node: PlanNode & { k: 'aggregate' }, build: Build): Operator {
  const input = build(node.input);
  const schema = node.input.out;
  const keys = node.keys.map((e) => compile(e, schema, build));
  const args = node.aggregates.map((a) => a.arg && compile(a.arg, schema, build));
  const start = () => node.aggregates.map((a) => accumulator(a.fn, a.distinct));

  return {
    open(cx) {
      let output: Iterator<Row> | null = null;
      const run = (): Iterator<Row> => {
        const groups = new Map<string, { key: Row; state: ReturnType<typeof start> }>();
        // Without GROUP BY there is always one group, even over no rows at all.
        if (keys.length === 0) groups.set('', { key: [], state: start() });
        const next = input.open(cx);
        for (let row = next(); row; row = next()) {
          const r = row;
          const key = keys.map((f) => f(r, cx));
          const id = hashRow(key);
          let group = groups.get(id);
          if (!group) {
            group = { key, state: start() };
            groups.set(id, group);
          }
          for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            const v = arg ? arg(r, cx) : 1n; // COUNT(*) counts rows, NULLs and all
            if (v !== null) group.state[i].add(v);
          }
        }
        return [...groups.values()]
          .map((g) => [...g.key, ...g.state.map((s) => s.result())])
          .values();
      };
      return () => {
        output ??= run();
        const r = output.next();
        return r.done ? null : r.value;
      };
    },
  };
}

interface Ranked {
  row: Row;
  key: Row;
  /** Arrival order, which breaks ties and so keeps the sort stable. */
  seq: number;
}

function sort(node: PlanNode & { k: 'sort' }, build: Build): Operator {
  const input = build(node.input);
  const keys = node.keys.map((k) => compile(k.expr, node.input.out, build));
  const desc = node.keys.map((k) => k.desc);
  const window = limits(node.limit, node.offset, build);

  const compare = (a: Ranked, b: Ranked): number => {
    for (let i = 0; i < keys.length; i++) {
      const o = compareValues(a.key[i], b.key[i]);
      if (o !== 0) return desc[i] ? -o : o;
    }
    return a.seq - b.seq;
  };

  return {
    open(cx) {
      const { limit, offset } = window(cx);
      const size = limit + offset;
      let sorted: Ranked[] | null = null;
      let at = offset;
      const run = (): Ranked[] => {
        const rows: Ranked[] = [];
        if (limit === 0) return rows;
        const next = input.open(cx);
        let seq = 0;
        for (let row = next(); row; row = next()) {
          const r = row;
          const item = { row, key: keys.map((f) => f(r, cx)), seq: seq++ };
          if (rows.length < size) {
            rows.push(item);
            if (rows.length === size) heapify(rows, compare);
          } else if (compare(item, rows[0]) < 0) {
            rows[0] = item;
            siftDown(rows, 0, compare);
          }
        }
        return rows.sort(compare);
      };
      return () => {
        sorted ??= run();
        return sorted[at++]?.row ?? null;
      };
    },
  };
}

/** A max-heap: the worst row we are still keeping is on top, ready to be replaced. */
function heapify<T>(heap: T[], compare: (a: T, b: T) => number): void {
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(heap, i, compare);
}

function siftDown<T>(heap: T[], i: number, compare: (a: T, b: T) => number): void {
  for (;;) {
    let top = i;
    for (const child of [2 * i + 1, 2 * i + 2]) {
      if (child < heap.length && compare(heap[child], heap[top]) > 0) top = child;
    }
    if (top === i) return;
    [heap[i], heap[top]] = [heap[top], heap[i]];
    i = top;
  }
}
