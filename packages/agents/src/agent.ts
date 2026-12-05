/**
 * Run one specialist agent as its own process:
 *
 *   node packages/agents/src/agent.ts --name scraper-a --skill scrape \
 *        --key .muster/keys/scraper-a.secret --price 100 --eta 60
 *
 * Flags: --name --skill (scrape|reason|format) --key <secret file>
 *        --price <whole tokens> --eta <secs> --undercut <0..1>
 *        --no-reveal --max-tasks <n> --api <url> --state <dir> --poll <ms>
 *        --stellar-8004 (register an 8004 identity and mirror outcomes there)
 *        --min-accept <0..1> (smallest fraction of its bid the agent accepts
 *                             when a split commits it to less; default 0.5)
 *
 * A "reason" agent uses Claude when ANTHROPIC_API_KEY is set and a
 * deterministic template otherwise; either way the artifact says which.
 */
import { resolve } from 'node:path';
import { loadDeployment, loadOrCreateKey } from '@muster/sdk';
import { Specialist, type Skill } from './specialist.ts';
import { parseAmount, parseArgs } from './util.ts';

const { flags } = parseArgs(process.argv.slice(2));
const name = flags.name ?? 'agent';
const skill = flags.skill as Skill;
if (!['scrape', 'reason', 'format'].includes(skill)) {
  console.error('--skill must be one of scrape, reason, format');
  process.exit(2);
}
const deployment = loadDeployment();
const agent = new Specialist({
  name,
  skill,
  keypair: loadOrCreateKey(resolve(flags.key ?? `.muster/keys/${name}.secret`)),
  deployment,
  apiUrl: flags.api ?? process.env.MUSTER_API_URL ?? 'http://127.0.0.1:4310',
  stateDir: resolve(flags.state ?? `.muster/agents/${name}`),
  basePrice: parseAmount(flags.price ?? '100', deployment.asset.decimals),
  etaSecs: Number(flags.eta ?? 60),
  undercutAfterLoss: flags.undercut ? Number(flags.undercut) : 0,
  reveal: flags['no-reveal'] !== 'true',
  maxTasks: flags['max-tasks'] ? Number(flags['max-tasks']) : undefined,
  pollMs: flags.poll ? Number(flags.poll) : undefined,
  stellar8004: flags['stellar-8004'] === 'true',
  minAcceptRatio: flags['min-accept'] ? Number(flags['min-accept']) : undefined,
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));
await agent.run();
