import type { IndexInfo, TableInfo } from '../catalog.ts';
import type { Expr } from './expr.ts';

export interface Cost {
  /** Work before the first row can come out. */
  startup: number;
  /** Work until the last row has come out. */
  total: number;
}

interface NodeBase {
  /** Position in a depth-first walk of the finished plan. */
  id: number;
  /** Column ids of the rows this node produces, in order. */
  out: number[];
  /** Estimated rows per execution. */
  rows: number;
  cost: Cost;
}

export interface Bound {
  expr: Expr;
  inclusive: boolean;
}

export interface ScanNode extends NodeBase {
  k: 'scan';
  table: TableInfo;
  alias: string;
  /** What each output column is: a position in the table, or -1 for the rowid. */
  columns: number[];
  /**
   * 'table' reads the table's tree, either all of it or a rowid range. 'index' finds rowids
   * in an index and fetches each row. 'covering' answers from the index alone.
   */
  access: 'table' | 'index' | 'covering';
  index: IndexInfo | null;
  /** Values for the leading key columns. */
  equal: Expr[];
  /** Bounds on the key column after those. */
  lower: Bound | null;
  upper: Bound | null;
  /** The conditions the key range was derived from. */
  keyCondition: Expr[];
  filter: Expr[];
  reverse: boolean;
}

export interface NestedLoopNode extends NodeBase {
  k: 'loop';
  type: 'inner' | 'left';
  left: PlanNode;
  right: PlanNode;
  on: Expr[];
  /** Left columns the right side reads. Empty: the right side runs once and is kept. */
  params: number[];
}

export interface HashJoinNode extends NodeBase {
  k: 'hash';
  type: 'inner' | 'left';
  /** Probed, one row at a time, in order. */
  left: PlanNode;
  /** Loaded into the hash table. */
  right: PlanNode;
  leftKeys: Expr[];
  rightKeys: Expr[];
  on: Expr[];
}

export interface SortKey {
  expr: Expr;
  desc: boolean;
}

export type PlanNode =
  | ScanNode
  | NestedLoopNode
  | HashJoinNode
  | (NodeBase & { k: 'one' })
  | (NodeBase & {
      k: 'filter';
      input: PlanNode;
      where: Expr[];
      /** The condition reads nothing from the input, so it is checked once, up front. */
      once: boolean;
    })
  | (NodeBase & { k: 'project'; input: PlanNode; exprs: Expr[]; names: string[] })
  | (NodeBase & {
      k: 'aggregate';
      input: PlanNode;
      keys: Expr[];
      aggregates: (Expr & { k: 'agg' })[];
    })
  | (NodeBase & { k: 'distinct'; input: PlanNode })
  | (NodeBase & {
      k: 'sort';
      input: PlanNode;
      keys: SortKey[];
      /** With a limit this keeps only the best rows (a Top-N heap) instead of all of them. */
      limit: Expr | null;
      offset: Expr | null;
    })
  | (NodeBase & { k: 'limit'; input: PlanNode; limit: Expr | null; offset: Expr | null });

export function inputs(node: PlanNode): PlanNode[] {
  if (node.k === 'loop' || node.k === 'hash') return [node.left, node.right];
  return 'input' in node ? [node.input] : [];
}

/** Expressions a node evaluates itself, as opposed to its inputs. */
export function expressions(node: PlanNode): Expr[] {
  switch (node.k) {
    case 'scan':
      return [
        ...node.equal,
        ...(node.lower ? [node.lower.expr] : []),
        ...(node.upper ? [node.upper.expr] : []),
        ...node.keyCondition,
        ...node.filter,
      ];
    case 'loop':
      return node.on;
    case 'hash':
      return [...node.leftKeys, ...node.rightKeys, ...node.on];
    case 'filter':
      return node.where;
    case 'project':
      return node.exprs;
    case 'aggregate':
      return [...node.keys, ...node.aggregates];
    case 'sort':
      return node.keys.map((k) => k.expr);
    default:
      return [];
  }
}
