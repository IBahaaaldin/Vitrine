import { describe, expect, it } from 'vitest';
import { BTree } from '../src/engine/storage/btree.ts';
import { compareBytes, encodeKey, encodeRowid } from '../src/engine/storage/bytes.ts';
import { Pager } from '../src/engine/storage/pager.ts';
import { Random } from './support/random.ts';

const text = (s: string) => new TextEncoder().encode(s);
const setup = (pageSize = 512) => {
  const pager = Pager.create(pageSize, 64);
  return { pager, tree: BTree.create(pager) };
};
const keysOf = (tree: BTree, reverse = false, lo: Uint8Array | null = null, hi = lo) => {
  const out: string[] = [];
  const next = tree.scan(lo, hi, reverse);
  for (let e = next(); e; e = next()) out.push(new TextDecoder().decode(e.key));
  return out;
};

describe('BTree', () => {
  it('behaves like a sorted map through thousands of random changes', () => {
    for (const seed of [1, 2, 3, 4]) {
      const r = new Random(seed);
      const { pager, tree } = setup();
      const model = new Map<string, string>();
      for (let step = 0; step < 4000; step++) {
        // Grow for a while, then shrink, so that both splits and merges cascade.
        const growing = step % 2000 < 1200;
        const key = `k${r.int(0, 900)}`.padEnd(r.int(1, 40), 'x');
        if (r.chance(growing ? 0.8 : 0.15)) {
          const value = 'v'.repeat(r.chance(0.05) ? r.int(500, 3000) : r.int(0, 60));
          tree.insert(text(key), text(value));
          model.set(key, value);
        } else {
          const victim = r.chance(0.8) ? (r.pick([...model.keys()]) ?? key) : key;
          expect(tree.delete(text(victim))).toBe(model.delete(victim));
        }
        if (step % 100 === 0) expect(tree.check()).toBe(model.size);
      }
      const sorted = [...model.keys()].sort();
      expect(keysOf(tree)).toEqual(sorted);
      expect(keysOf(tree, true)).toEqual(sorted.toReversed());
      for (const [k, v] of model) expect(tree.get(text(k))).toEqual(text(v));

      // Emptying the tree has to give every page back.
      for (const k of model.keys()) tree.delete(text(k));
      expect(tree.check()).toBe(0);
      expect(tree.pages()).toHaveLength(1);
      expect(pager.freePages()).toHaveLength(pager.pageCount - 2);
    }
  });

  it('scans half-open ranges in both directions', () => {
    const { tree } = setup();
    const all = Array.from({ length: 300 }, (_, i) => String(i).padStart(3, '0'));
    for (const k of all) tree.insert(text(k), text(''));
    for (const [lo, hi] of [
      ['100', '200'],
      ['0995', '1005'],
      ['000', '000'],
      ['299', '999'],
    ]) {
      const expected = all.filter((k) => k >= lo && k < hi);
      expect(keysOf(tree, false, text(lo), text(hi))).toEqual(expected);
      expect(keysOf(tree, true, text(lo), text(hi))).toEqual(expected.toReversed());
    }
  });

  it('packs pages full when keys arrive in order', () => {
    const { tree } = setup(4096);
    for (let i = 0n; i < 5000n; i++) tree.insert(encodeRowid(i), new Uint8Array(20));
    const leaves = tree.pages().filter((p) => p.kind === 'leaf').length;
    const perPage = Math.floor((4096 - 16) / (8 + 20 + 4 + 2));
    expect(leaves).toBe(Math.ceil(5000 / perPage));
  });

  it('reads a key in as many pages as the tree is high', () => {
    const { pager, tree } = setup();
    for (let i = 0n; i < 5000n; i++) tree.insert(encodeRowid(i), new Uint8Array(20));
    pager.stats.reads = 0;
    tree.get(encodeRowid(2500n));
    expect(pager.stats.reads).toBe(tree.estimate().height);
  });

  it('refuses keys too long to split a page around', () => {
    const { tree } = setup();
    expect(() => tree.insert(new Uint8Array(200), text(''))).toThrow('too long');
  });
});

describe('key encoding', () => {
  it('sorts bytes the way SQL sorts values', () => {
    const ordered = {
      integers: [null, -(2n ** 63n), -256n, -1n, 0n, 1n, 255n, 256n, 2n ** 63n - 1n],
      reals: [null, -Infinity, -1e300, -1.5, -5e-324, 0, 5e-324, 1.5, 1e300, Infinity],
      text: [null, '', '\0', '\0a', 'a', 'a\0', 'a\0b', 'aa', 'b', 'é', '\uffee', '\u{1f600}'],
    };
    for (const values of Object.values(ordered)) {
      const keys = values.map((v) => encodeKey([v, 7n]));
      expect(keys.toSorted(compareBytes)).toEqual(keys);
    }
  });

  it('keeps multi-column keys apart', () => {
    const order = (a: Uint8Array, b: Uint8Array) => Math.sign(compareBytes(a, b));
    expect(order(encodeKey(['a', 'bc']), encodeKey(['ab', 'c']))).toBe(-1);
    expect(order(encodeKey(['a', null]), encodeKey(['a', '']))).toBe(-1);
  });
});

describe('Pager', () => {
  it('undoes nested levels independently', () => {
    const { pager, tree } = setup();
    tree.insert(text('a'), text('1'));
    pager.begin();
    tree.insert(text('b'), text('2'));
    pager.begin();
    for (let i = 0; i < 200; i++) tree.insert(text(`c${i}`), text('3'));
    pager.rollback();
    expect(keysOf(tree)).toEqual(['a', 'b']);
    pager.begin();
    tree.insert(text('d'), text('4'));
    pager.commit(); // committed inside, but the outer level still owns the decision
    pager.rollback();
    expect(keysOf(tree)).toEqual(['a']);
    expect(pager.pageCount).toBe(2);
  });

  it('evicts the least recently used page', () => {
    const pager = Pager.create(512, 2);
    const [a, b, c] = [1, 1, 1].map((t) => pager.allocate(t));
    pager.dropCache();
    pager.stats.hits = 0;
    for (const page of [a, b, a, c, a, b]) pager.read(page);
    expect(pager.stats.hits).toBe(2); // both repeat reads of `a`; `b` was evicted by `c`
  });
});
