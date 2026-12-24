import { Database } from '../engine/index.ts';

/** Small pages, so that a few thousand rows already make trees worth looking at. */
const PAGE_SIZE = 1024;

const FIRST =
  `Ada Bruno Clara Dario Elif Farid Greta Hugo Ines Jonas Kiran Leila Mateo Noor Oskar Petra
  Rafael Salma Tomas Uma Viktor Wanda Yara Zeno`.split(/\s+/);
const LAST = `Albrecht Bianchi Castellan Dufour Eskandar Ferreira Grauer Haddad Ivarsen Jansky Kowal
  Lindqvist Moreau Nakamura Okafor Petrov Quintero Rahman Sorensen Tanaka Ullmann Varga Weiss
  Yilmaz Zeller`.split(/\s+/);
const COUNTRIES =
  `Austria Brazil Czechia Denmark Egypt France Germany Hungary India Italy Japan Lebanon
  Mexico Morocco Netherlands Nigeria Norway Poland Portugal Spain Sweden Turkey`.split(/\s+/);
const FORMS = 'Study Composition Landscape Portrait Interior Still-life Nocturne Figure'.split(' ');
const SUBJECTS = `Ochre Rain Harbour Winter Glass Salt Iron Dusk Orchard Smoke Tide Marble Linen
  Copper Fog Ash`.split(/\s+/);
/** Skewed on purpose, so that an index on this column helps some searches and not others. */
const MEDIA: [string, number][] = [
  ['Oil on canvas', 0.62],
  ['Watercolour', 0.17],
  ['Bronze', 0.09],
  ['Lithograph', 0.07],
  ['Photograph', 0.04],
  ['Tapestry', 0.0101], // a hair over, so that the shares always add up past 1
];
const MUSEUMS = `Aldgate Bellevue Corvin Drumlin Eastgate Fairmont Glasshouse Harbourside Ilford
  Juniper Kestrel Longacre Meridian Northlight Old-Mint Parkside Quayside Riverbank Southmoor
  Tidewater`.split(/\s+/);

function generator(seed: number) {
  let s = seed;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
  };
}

let file: Uint8Array | null = null;

/** A fresh copy of the sample museum: 240 artists, 3,000 works, 5,000 loans. All invented. */
export function openMuseum(poolSize: number): Database {
  file ??= build();
  return Database.open(file, { poolSize });
}

function build(): Uint8Array {
  const db = Database.create({ pageSize: PAGE_SIZE, poolSize: 256 });
  const g = generator(1912);
  db.exec(`
    CREATE TABLE artists (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT, born INTEGER);
    CREATE TABLE works (
      id INTEGER PRIMARY KEY, artist_id INTEGER, title TEXT, year INTEGER, medium TEXT, value INTEGER
    );
    CREATE TABLE museums (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE loans (id INTEGER PRIMARY KEY, work_id INTEGER, museum_id INTEGER, days INTEGER);
    BEGIN;
  `);
  const born: number[] = [];
  for (let i = 0; i < 240; i++) {
    born.push(g.int(1820, 1950));
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 7 + Math.floor(i / 24)) % LAST.length]}`;
    db.query('INSERT INTO artists VALUES (?, ?, ?, ?)', i + 1, name, g.pick(COUNTRIES), born[i]);
  }
  for (let i = 0; i < 3000; i++) {
    const artist = g.int(0, 239);
    let roll = g.next();
    const medium = MEDIA.find(([, share]) => {
      roll -= share;
      return roll < 0;
    })![0];
    const title = `${g.pick(FORMS).replace('-', ' ')} in ${g.pick(SUBJECTS)}`;
    const value = Math.round(500 * 10 ** (g.next() * 3.4));
    db.query(
      'INSERT INTO works VALUES (?, ?, ?, ?, ?, ?)',
      i + 1,
      artist + 1,
      title,
      born[artist] + g.int(20, 65),
      medium,
      value,
    );
  }
  MUSEUMS.forEach((m, i) => {
    db.query('INSERT INTO museums VALUES (?, ?)', i + 1, `${m.replace('-', ' ')} Museum`);
  });
  for (let i = 0; i < 5000; i++) {
    db.query(
      'INSERT INTO loans VALUES (?, ?, ?, ?)',
      i + 1,
      g.int(1, 3000),
      g.int(1, 20),
      g.int(14, 400),
    );
  }
  db.exec(`
    COMMIT;
    CREATE INDEX works_artist ON works (artist_id);
    CREATE INDEX loans_work ON loans (work_id);
    ANALYZE;
  `);
  return db.export();
}
