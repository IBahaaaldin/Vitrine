import { expect, it } from 'vitest';
import { Database, inspectPage } from '../src/engine/index.ts';

it('accounts for every byte of every page', () => {
  const db = Database.create({ pageSize: 512 });
  db.exec(
    'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n REAL); CREATE INDEX i ON t (name, n)',
  );
  for (let k = 0; k < 400; k++) {
    const name = k % 90 === 0 ? 'long '.repeat(200) : `name ${k % 37}`;
    // Long names go on overflow pages, and are too long to index.
    if (k % 90 === 0) db.query('INSERT INTO t (n) VALUES (?)', k / 4);
    else db.query('INSERT INTO t (name, n) VALUES (?, ?)', name, k / 4);
  }
  db.exec('DELETE FROM t WHERE id % 5 = 0; CREATE TABLE big (body TEXT)');
  db.query('INSERT INTO big VALUES (?)', 'x'.repeat(3000));

  const table = db.catalog.table('t');
  const kinds = new Set<string>();
  for (const tree of db.trees()) {
    const owner =
      tree.kind === 'catalog'
        ? null
        : tree.kind === 'table'
          ? { table: db.catalog.table(tree.name), index: null }
          : { table, index: table.indexes[0] };
    for (const { id } of tree.pages) {
      const view = inspectPage(db, id, owner);
      let at = 0;
      for (const r of view.regions) {
        expect(r.start).toBe(at);
        at = r.end;
        kinds.add(r.kind);
      }
      expect(at).toBe(512);
      expect(view.regions.filter((r) => r.kind === 'cell')).toHaveLength(view.cells.length);
    }
  }
  expect([...kinds].sort()).toEqual(['cell', 'data', 'dead', 'free', 'header', 'slots']);

  const root = inspectPage(db, table.tree.root, { table, index: null });
  expect(root.type).toBe('interior');
  const first = inspectPage(db, root.cells[0].child!, { table, index: null });
  expect(first.cells[1].row).toEqual([2n, 'name 1', 0.25]);
});
