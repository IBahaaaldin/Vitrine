import { type ChildProcess, fork } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { differentialRound, Mismatch, type Report } from '../test/support/differential.ts';

/*
 * npm run fuzz                          200 random databases
 * npm run fuzz -- --seconds 60          as many as fit in a minute
 * npm run fuzz -- --seed 7 --rounds 1   replay one
 *
 * Work is spread over one process per core. Process k of n takes every n-th seed, so the
 * set of seeds covered does not depend on the number of cores.
 */
const { values } = parseArgs({
  options: {
    seed: { type: 'string' },
    rounds: { type: 'string', default: '200' },
    seconds: { type: 'string' },
    jobs: { type: 'string', default: String(availableParallelism()) },
  },
});

interface Task {
  first: number;
  step: number;
  end: number;
  deadline: number;
}
type Outcome = { done: number; totals: Report } | { failed: string; seed: number };

if (process.send) {
  process.once('message', (task: Task) => {
    process.send!(work(task), () => process.exit(0));
  });
} else {
  await main();
}

function work({ first, step, end, deadline }: Task): Outcome {
  const totals: Report = { queries: 0, writes: 0, rows: 0, skipped: 0 };
  let done = 0;
  for (let seed = first; seed < end && Date.now() < deadline; seed += step, done++) {
    try {
      const report = differentialRound(seed);
      totals.queries += report.queries;
      totals.writes += report.writes;
      totals.rows += report.rows;
      totals.skipped += report.skipped;
    } catch (e) {
      const failed = e instanceof Mismatch ? e.message : `crashed: ${(e as Error).stack}`;
      return { failed, seed };
    }
  }
  return { done, totals };
}

async function main() {
  const first = values.seed ? Number(values.seed) : Math.floor(Math.random() * 1e9);
  const rounds = values.seconds ? Number.MAX_SAFE_INTEGER : Number(values.rounds);
  const seconds = values.seconds ? Number(values.seconds) : 86_400;
  const jobs = Math.min(Number(values.jobs), rounds);
  console.log(`Comparing Vitrine with SQLite from seed ${first}, ${jobs} at a time`);

  const children: ChildProcess[] = [];
  const outcomes = await Promise.all(
    Array.from({ length: jobs }, (_, k) => {
      const child = fork(import.meta.filename, { execArgv: process.execArgv });
      children.push(child);
      child.send({
        first: first + k,
        step: jobs,
        end: first + rounds,
        deadline: Date.now() + seconds * 1000,
      } satisfies Task);
      return new Promise<Outcome>((resolve, reject) => {
        child.once('message', (o: Outcome) => {
          if ('failed' in o) for (const c of children) c.kill(); // one failure is enough
          resolve(o);
        });
        child.once('exit', (code) => {
          if (code) reject(new Error(`worker exited with code ${code}`));
          resolve({ done: 0, totals: { queries: 0, writes: 0, rows: 0, skipped: 0 } });
        });
      });
    }),
  );

  const totals = { done: 0, queries: 0, writes: 0, rows: 0, skipped: 0 };
  for (const o of outcomes) {
    if ('failed' in o) {
      console.error(`\n${o.failed}\n\nReplay with: npm run fuzz -- --seed ${o.seed} --rounds 1`);
      process.exit(1);
    }
    totals.done += o.done;
    totals.queries += o.totals.queries;
    totals.writes += o.totals.writes;
    totals.rows += o.totals.rows;
    totals.skipped += o.totals.skipped;
  }
  const n = (x: number) => x.toLocaleString('en-US');
  console.log(
    `${n(totals.done)} databases, ${n(totals.queries)} queries under 4 planner settings each, ` +
      `${n(totals.writes)} writes, ${n(totals.rows)} rows compared: no differences`,
  );
  if (totals.skipped > 0) console.log(`${n(totals.skipped)} runs skipped as too large`);
}
