/**
 * `pnpm e2e`: every end-to-end scenario against Stellar testnet, side by side.
 *
 *   muster    `pnpm e2e:muster`    sealed bids, coalitions, disputes, multisig roles
 *   umbra     `pnpm umbra:e2e`     the attestation relay, enclaves, revocation drill
 *   attested  `pnpm e2e:attested`  the two together: an attested coalition whose
 *                                  enclave measurement is revoked mid-coalition
 *
 * The three deploy their own contracts into separate state directories
 * (`.muster/`, `.umbra/`, `.muster/attested-run/`) and listen on disjoint
 * ports, so they run as three parallel processes. Each one's output is
 * prefixed on the console and kept whole in `.muster/e2e-all/<name>.log`,
 * with absolute paths written as relative ones. `summary.json` records each
 * exit code and duration; the run fails if any scenario fails or the whole
 * run takes 30 minutes or more.
 *
 * Flags: --only muster,attested   run a subset.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, createWriteStream } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve('.');
const OUT = resolve(ROOT, '.muster', 'e2e-all');
const LIMIT_MIN = 30;

const SCENARIOS = [
  { name: 'muster', script: 'packages/e2e/src/run.ts', args: [] as string[] },
  { name: 'umbra', script: 'scripts/e2e.ts', args: [] as string[] },
  { name: 'attested', script: 'packages/e2e/src/attested.ts', args: [] as string[] },
];

const onlyFlag = process.argv.indexOf('--only');
const only = onlyFlag >= 0 ? new Set((process.argv[onlyFlag + 1] ?? '').split(',')) : null;
const chosen = SCENARIOS.filter((s) => !only || only.has(s.name));
if (chosen.length === 0) throw new Error(`--only matched nothing; scenarios: ${SCENARIOS.map((s) => s.name).join(', ')}`);

const redact = (text: string) => text.split(`${ROOT}/`).join('').split(ROOT).join('.');
const width = Math.max(...chosen.map((s) => s.name.length));

interface Outcome {
  name: string;
  command: string;
  exitCode: number;
  minutes: number;
  log: string;
}

function runScenario(s: (typeof SCENARIOS)[number]): Promise<Outcome> {
  const started = Date.now();
  const logPath = resolve(OUT, `${s.name}.log`);
  const file = createWriteStream(logPath);
  const child = spawn(process.execPath, [resolve(ROOT, s.script), ...s.args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `[${s.name.padEnd(width)}] `;
  const pipe = (stream: NodeJS.ReadableStream, to: NodeJS.WriteStream) => {
    let rest = '';
    stream.on('data', (b: Buffer) => {
      const text = redact(rest + b.toString());
      const lines = text.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        file.write(`${line}\n`);
        to.write(`${tag}${line}\n`);
      }
    });
    stream.on('end', () => {
      if (rest) {
        file.write(`${rest}\n`);
        to.write(`${tag}${rest}\n`);
      }
    });
  };
  pipe(child.stdout!, process.stdout);
  pipe(child.stderr!, process.stderr);
  return new Promise((res) => {
    child.once('close', (code) => {
      file.end();
      res({
        name: s.name,
        command: `node ${s.script}`,
        exitCode: code ?? 1,
        minutes: Number(((Date.now() - started) / 60_000).toFixed(1)),
        log: `.muster/e2e-all/${s.name}.log`,
      });
    });
  });
}

async function main(): Promise<void> {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const t0 = Date.now();
  console.log(`started ${new Date(t0).toISOString().slice(0, 19)}Z: ${chosen.map((s) => s.name).join(', ')} side by side on Stellar testnet`);
  const outcomes = await Promise.all(chosen.map(runScenario));
  const minutes = Number(((Date.now() - t0) / 60_000).toFixed(1));
  const ok = outcomes.every((o) => o.exitCode === 0) && minutes < LIMIT_MIN;
  writeFileSync(
    resolve(OUT, 'summary.json'),
    JSON.stringify({ startedAt: new Date(t0).toISOString(), minutes, limitMinutes: LIMIT_MIN, ok, scenarios: outcomes }, null, 2),
  );
  console.log('');
  for (const o of outcomes) console.log(`${o.exitCode === 0 ? 'PASS' : 'FAIL'}  ${o.name.padEnd(width)}  ${o.minutes} min  (exit ${o.exitCode}, ${o.log})`);
  console.log(`${minutes < LIMIT_MIN ? 'PASS' : 'FAIL'}  whole run ${minutes} min (limit ${LIMIT_MIN})`);
  console.log(`summary: .muster/e2e-all/summary.json`);
  process.exit(ok ? 0 : 1);
}

void main();
