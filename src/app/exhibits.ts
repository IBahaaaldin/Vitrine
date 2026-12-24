export interface Exhibit {
  id: string;
  title: string;
  /** The question being asked, and what to look for while it is answered. */
  caption: string;
  sql: string;
  poolSize?: number;
}

/** A short course: each example builds on the ones before it. */
export const exhibits: Exhibit[] = [
  {
    id: 'no-index',
    title: 'Without an index',
    caption:
      'Which works were made in 1912? A database keeps its rows on pages, like a book, and each square below is one page. Nothing here is sorted by year, so it has to open every page of the table and check every row.',
    sql: `SELECT title, medium
FROM works
WHERE year = 1912;`,
  },
  {
    id: 'index',
    title: 'With an index',
    caption:
      'Same question, same answer, far fewer pages. An index works like the one at the back of a book: it lists every year and says where to find its works. Look up 1912 there, then open only the pages it points to.',
    sql: `CREATE INDEX works_year ON works (year);

SELECT title, medium
FROM works
WHERE year = 1912;`,
  },
  {
    id: 'one-row',
    title: 'Find by number',
    caption:
      'What is work number 1234? This needs no extra index, because the table itself is sorted by id. The page at the top says which page to open next, and that one says where the row is. Three pages, out of thousands of rows.',
    sql: `SELECT title, year, medium
FROM works
WHERE id = 1234;`,
  },
  {
    id: 'covering',
    title: 'Only the index',
    caption:
      'How many works are there from each year of the 1900s? The index already lists every year, so counting its 243 matching entries is enough. The table of works is never opened.',
    sql: `CREATE INDEX works_year ON works (year);

SELECT year, COUNT(*) AS works
FROM works
WHERE year BETWEEN 1900 AND 1909
GROUP BY year
ORDER BY year;`,
  },
  {
    id: 'ignored',
    title: 'Ignore the index',
    caption:
      'There is an index on medium, but most works are oil on canvas. Jumping back and forth for 1,800 rows would cost more than reading the table straight through, so the database ignores it. Change the query to Tapestry, and it changes its mind.',
    sql: `CREATE INDEX works_medium ON works (medium);
ANALYZE;

SELECT title, year
FROM works
WHERE medium = 'Oil on canvas';`,
  },
  {
    id: 'top-five',
    title: 'Already sorted',
    caption:
      'Which five works are worth the most? This index is in order of value, so the answer is its last five entries. The database reads it backwards and stops. Nothing has to be sorted.',
    sql: `CREATE INDEX works_value ON works (value);

SELECT title, value
FROM works
ORDER BY value DESC
LIMIT 5;`,
  },
  {
    id: 'join-index',
    title: 'Join one by one',
    caption:
      'Where has Clara Kowal been on show? The database starts from the artist, because that leaves only a handful of works, then looks up the loans of each one. It picked that order itself: the query mentions loans first.',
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
    title: 'Join all at once',
    caption:
      'Which countries made the most valuable art? Every work takes part, so looking up artists one by one would be slow. Instead, the database holds all the artists in memory and goes through the works once.',
    sql: `SELECT a.country, COUNT(*) AS works, SUM(w.value) AS total
FROM works w
JOIN artists a ON a.id = w.artist_id
GROUP BY a.country
HAVING COUNT(*) > 100
ORDER BY total DESC;`,
  },
  {
    id: 'thrashing',
    title: 'Short on memory',
    caption:
      'Only eight pages fit in memory here. A hollow square was read, then dropped to make room, and may have to be read all over again. Give it more memory under “The plan”, and the repeat reads disappear.',
    sql: `SELECT w.title,
  (SELECT SUM(l.days) FROM loans l WHERE l.work_id = w.id) AS days_away
FROM works w
WHERE w.year = 1912;`,
    poolSize: 8,
  },
];
