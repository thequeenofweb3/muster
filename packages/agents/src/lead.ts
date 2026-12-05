/**
 * Run the lead / requester agent on one job, as its own process:
 *
 *   node packages/agents/src/lead.ts --job job.json --out result.json \
 *        --key .muster/keys/requester.secret
 *
 * The job file is a `Job` (see requester.ts) with `bounty` as a string in
 * the asset's smallest unit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDeployment, loadOrCreateKey } from '@muster/sdk';
import { Requester, type Job } from './requester.ts';
import { parseArgs } from './util.ts';

const { flags } = parseArgs(process.argv.slice(2));
if (!flags.job) {
  console.error('usage: lead.ts --job <job.json> [--out <result.json>] [--key <secret file>] [--api <url>] [--name <name>]');
  process.exit(2);
}
const raw = JSON.parse(readFileSync(resolve(flags.job), 'utf8'));
const job: Job = { ...raw, bounty: BigInt(raw.bounty) };
const name = flags.name ?? 'requester';
const requester = new Requester({
  name,
  keypair: loadOrCreateKey(resolve(flags.key ?? `.muster/keys/${name}.secret`)),
  deployment: loadDeployment(),
  apiUrl: flags.api ?? process.env.MUSTER_API_URL ?? 'http://127.0.0.1:4310',
});
try {
  const result = await requester.run(job);
  const text = JSON.stringify(result, null, 2);
  if (flags.out) writeFileSync(resolve(flags.out), text);
  else console.log(text);
  process.exit(result.dissolved ? 0 : 1);
} catch (err) {
  console.error(`[${name}] job failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
}
