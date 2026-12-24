export interface Exhibit {
  id: string;
  title: string;
  /** What to look for while the query plays. */
  caption: string;
  sql: string;
  poolSize?: number;
}

export const exhibits: Exhibit[] = [
  {
    id: 'one-row',
    title: 'Find one row',
    caption:
      'The table is a tree sorted by id. Each page on the way down says which page to open next, so one row among 3,000 costs only as many pages as the tree has levels.',
    sql: `SELECT title, year, medium
FROM works
WHERE id = 1234;`,
  },
  {
    id: 'no-index',
    title: 'Search without an index',
    caption:
      'Nothing is sorted by year, so there is no way to know where 1912 is. The only option left is to open every page of the table and check every row.',
    sql: `SELECT title, medium
FROM works
WHERE year = 1912;`,
  },
  {
    id: 'index',
    title: 'The same search, indexed',
    caption:
      'An index is a second tree, sorted by year, that stores where each row lives. The search walks down the index first, then jumps into the table once for each match.',
    sql: `CREATE INDEX works_year ON works (year);

SELECT title, medium
FROM works
WHERE year = 1912;`,
  },
  {
    id: 'covering',
    title: 'Never open the table',
    caption:
      'Everything this query asks for is already in the index, so the table stays untouched. Index entries are small, and all 243 that match fit on a handful of pages.',
    sql: `CREATE INDEX works_year ON works (year);

SELECT year, COUNT(*) AS works
FROM works
WHERE year BETWEEN 1900 AND 1909
GROUP BY year
ORDER BY year;`,
  },
  {
    id: 'ignored',
    title: 'An index it refuses to use',
    caption:
      'There is an index on medium, but most works are oil on canvas. Jumping back and forth for 1,800 rows would cost more than reading the table straight through. Try it with Tapestry instead.',
    sql: `CREATE INDEX works_medium ON works (medium);
ANALYZE;

SELECT title, year
FROM works
WHERE medium = 'Oil on canvas';`,
  },
  {
    id: 'join-index',
    title: 'Join by looking up',
    caption:
      'Written loans first, but run the other way round. Starting from one artist leaves a handful of works, and each of those needs a single look into the loans index.',
    sql: `SELECT m.name AS museum, w.title, l.days
FROM loans l
JOIN museums m ON m.id = l.museum_id
JOIN works w ON w.id = l.work_id
JOIN artists a ON a.id = w.artist_id
WHERE a.name = 'Clara Kowal'
ORDER BY l.days DESC;`,
  },
  {
    id: 'join-hash',
    title: 'Join by hashing',
    caption:
      'When every row takes part, looking each one up is wasteful. The smaller table goes into a hash table in memory, and the larger one streams past it once.',
    sql: `SELECT a.country, COUNT(*) AS works, SUM(w.value) AS total
FROM works w
JOIN artists a ON a.id = w.artist_id
GROUP BY a.country
HAVING COUNT(*) > 100
ORDER BY total DESC;`,
  },
  {
    id: 'top-five',
    title: 'Sort without sorting',
    caption:
      'The index is already in order of value, so the five most valuable works are its last five entries. Read it backwards, and stop.',
    sql: `CREATE INDEX works_value ON works (value);

SELECT title, value
FROM works
ORDER BY value DESC
LIMIT 5;`,
  },
  {
    id: 'thrashing',
    title: 'Run out of memory',
    caption:
      'Only eight pages fit in memory here. Hollow cells were read, thrown out to make room, and may have to be read again. Raise the memory and the repeat reads disappear.',
    sql: `SELECT w.title,
  (SELECT SUM(l.days) FROM loans l WHERE l.work_id = w.id) AS days_away
FROM works w
WHERE w.year = 1912;`,
    poolSize: 8,
  },
];
