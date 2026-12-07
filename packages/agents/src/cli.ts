/**
 * `pnpm muster <command>`: a small CLI for humans. It talks to the contracts
 * directly through Soroban RPC (no API needed) and signs with a local key
 * file. Amounts are whole tokens ("12.5").
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { shapley } from '@muster/engine';
import { committedRule, engineRule, selectWinners, type BidCandidate } from '@muster/engine';
import { TransactionBuilder } from '@stellar/stellar-sdk';
import {
  attachSignatures,
  configureMultisig,
  decodeAttestationStatus,
  flatBps,
  hashJson,
  loadDeployment,
  loadOrCreateKey,
  Muster,
  proportionalBps,
  SaltStore,
  signDetached,
  signedWeight,
  transactionHash,
  verifierCalls,
  type Call,
  type DetachedSignature,
  type DisputeOutcome,
  type ParamValue,
  type SplitMethod,
} from '@muster/sdk';
import { fmt, parseAmount, parseArgs } from './util.ts';

const HELP = `muster <command> [args] [--key <secret file>]

Read
  info                                   deployment summary
  task <id>                              task, subtasks and bids
  coalition <id>                         members, shares, milestone status
  dispute <id>
  reputation <account>
  balance <account>

Requester
  post --spec <file.json> --bounty <amt> --window <secs>
       [--subtasks label:bps,label:bps] [--min-reputation n]
       [--rule manual|price_only|price_reputation_weighted] [--weight w]
       [--attest <workload>]             require every bidder and delivery to carry an
                                         execution attestation for this Umbra workload
                                         (needs the TaskBoard verifier set; enclaves are
                                         simulated: it proves which registered code signed
                                         the result, not hardware isolation)
                                         --rule commits the task to a selection rule that
                                         award is checked against on-chain; the default,
                                         manual, is NOT verified by anything
  close <task>                           close the bid window (anyone)
  sweep <task>                           void unrevealed bids (anyone)
  select <task> [--rule price_only|price_reputation_weighted] [--weight w]
                                         default: the task's committed rule
  winners <task>                         what the contract says the committed rule selects
  award <task> [--rule <rule> | --bids id,id,...]
                                         default: the task's committed rule
  fund <task> [--split flat|proportional_to_bid|shapley_precommit] [--shapley <file.json>]
  confirm <coalition> <subtask>
  dissolve <coalition>
  fast --spec <file.json> --members account:price:bps,...
  fast-settle <coalition>

Agent
  bid <task> <subtask> --price <amt> --eta <secs>      sealed commit (salt kept in --salts)
  reveal <task>                                        reveal my sealed bids on a task
  accept <coalition> <subtask> --amount <amt>          consent to a split below my bid
  decline <coalition> <subtask>                        refuse it; the requester is refunded
  abort <coalition>                                    refund an unformed coalition past its
                                                       acceptance deadline (anyone)
  submit <coalition> <subtask> [--evidence <hex>] [--attested]
                                         --attested is required on an attested coalition;
                                         the evidence must be bound by my latest attestation
  attestation <account> [--workload reason]            an account's latest execution attestation
  auto-release <coalition> <subtask>                   after the timeout (anyone)

Disputes
  open-dispute <coalition> <subtask> [--bond <amt>]
  resolve <dispute> for_member|for_requester|split [--member-bps n]   (arbiter)
  expire <dispute>                                                    (anyone)

Admin (timelocked parameters; <contract> is task-board, bid-registry, escrow,
lifecycle, bridge or a contract id)
  param <contract> <key>                               current value and pending change
  propose-param <contract> <key> <integer | G.../C...> queue a change            (admin)
  cancel-param <contract> <key>                                                  (admin)
  apply-param <contract> <key>                         after the timelock        (anyone)
  pause <contract> | unpause <contract>                                          (pauser)

Multisig roles (an admin, arbiter or pauser that is an m-of-n account)
  Any command above takes --as <account> --out <file>: instead of signing and
  sending, it writes the prepared transaction with <account> as its source.
  multisig setup --signers G1,G2,G3 --threshold 2 --key <account secret file>
                                         make the account m-of-n; its own key gets weight 0
  multisig show <account>                signers, weights and thresholds on the ledger
  multisig sign <tx file> --key <signer secret file> [--out <sig file>]
  multisig combine <tx file> --sigs <sig file>,<sig file>,... [--out <signed file>]
  multisig submit <signed tx file>

Tools
  shapley <file.json>                    shares from a characteristic function
  key <file>                             create a key file / print its address

--key defaults to .muster/keys/cli.secret, --salts to .muster/cli-salts.json`;

const { positional, flags } = parseArgs(process.argv.slice(2));
const [command, ...args] = positional;

if (!command || command === 'help' || flags.help) {
  console.log(HELP);
  process.exit(0);
}

const show = (v: unknown) => console.log(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2));
const need = (v: string | undefined, what: string): string => {
  if (v === undefined) {
    console.error(`missing ${what}\n\n${HELP}`);
    process.exit(2);
  }
  return v;
};
const id = (v: string | undefined, what: string) => BigInt(need(v, what));

if (command === 'shapley') {
  const cf = JSON.parse(readFileSync(resolve(need(args[0], 'characteristic function file')), 'utf8'));
  const r = shapley(cf);
  show({ players: r.players, shapley_values: r.values, shares_bps: r.bps, commitment: r.commitment.toString('hex') });
  process.exit(0);
}
if (command === 'key') {
  console.log(loadOrCreateKey(resolve(need(args[0], 'key file'))).publicKey());
  process.exit(0);
}

const d = loadDeployment();
const m = new Muster(d);
const c = m.calls;
const amount = (v: string) => parseAmount(v, d.asset.decimals);
const signer = () => loadOrCreateKey(resolve(flags.key ?? '.muster/keys/cli.secret'));
/** The account a command acts as: `--as` (a multisig role account) or the local key. */
const actor = (): string => flags.as ?? signer().publicKey();
const send = async (call: Call) => {
  if (flags.as) {
    // A role held by several signers: prepare the transaction for them to sign.
    const unsigned = await m.chain.buildUnsigned(flags.as, call);
    const out = resolve(flags.out ?? `${call.method}.tx`);
    writeFileSync(out, `${unsigned}\n`);
    show({ prepared: out, source: flags.as, method: call.method, hash: transactionHash(unsigned, d.networkPassphrase), next: 'multisig sign, multisig combine, multisig submit' });
    return;
  }
  const res = await m.send(call, signer());
  show({ tx: res.hash, ledger: res.ledger, result: res.value });
};
const contractId = (name: string | undefined): string => {
  const known: Record<string, string> = {
    'task-board': d.taskBoard,
    'bid-registry': d.bidRegistry,
    escrow: d.coalitionEscrow,
    lifecycle: d.coalitionLifecycle,
    bridge: d.reputationBridge,
  };
  const n = need(name, 'contract');
  return known[n] ?? n;
};
const readXdr = (file: string | undefined) => readFileSync(resolve(need(file, 'transaction file')), 'utf8').trim();

/** `--rule` if given, else the rule the task committed to on-chain (price_only for a manual task's dry run). */
async function ruleFor(taskId: bigint): Promise<{ name: string; options: Record<string, unknown> }> {
  if (flags.rule) return { name: flags.rule, options: flags.weight ? { weight: Number(flags.weight) } : {} };
  const committed = (await m.getTask(taskId)).selection;
  return committed.kind === 'manual' && command === 'select' ? { name: 'price_only', options: {} } : engineRule(committed);
}

async function candidates(taskId: bigint): Promise<{ list: BidCandidate[]; subtasks: number }> {
  const [task, bids] = await Promise.all([m.getTask(taskId), m.bidsForTask(taskId)]);
  return {
    subtasks: task.subtasks.length,
    list: bids
      .filter((b) => b.status === 'revealed' && b.price !== null)
      .map((b) => ({
        bidId: b.bidId,
        subtaskId: Number(b.subtaskId),
        bidder: b.bidder,
        price: b.price!,
        etaSecs: Number(b.etaSecs),
        reputation: b.reputationAtBid,
      })),
  };
}

try {
  switch (command) {
    case 'info':
      show({ ...d, tasks: await m.taskCount(), attestations: await m.attestationCount() });
      break;
    case 'task': {
      const taskId = id(args[0], 'task id');
      show({ task: await m.getTask(taskId), bids: await m.bidsForTask(taskId) });
      break;
    }
    case 'coalition':
      show(await m.getCoalition(id(args[0], 'coalition id')));
      break;
    case 'dispute':
      show(await m.getDispute(id(args[0], 'dispute id')));
      break;
    case 'reputation': {
      const account = need(args[0], 'account');
      show({ account, muster: await m.agentRecord(account), stellar_8004: await m.externalSummary(account) });
      break;
    }
    case 'attestation': {
      const account = need(args[0], 'account');
      const workload = flags.workload ?? 'reason';
      if (!d.verifier) throw new Error('this deployment has no attestation verifier wired');
      const v = verifierCalls(d.verifier);
      const [status, latest] = await Promise.all([m.chain.read(v.status(workload, account)), m.chain.read(v.latest(workload, account))]);
      show({
        account,
        workload,
        verifier: d.verifier,
        status: decodeAttestationStatus(status),
        latest,
        simulated: true,
        scope: 'runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet',
      });
      break;
    }
    case 'balance': {
      const account = need(args[0], 'account');
      console.log(`${fmt(await m.balance(account), d.asset.decimals)} ${d.asset.code}`);
      break;
    }

    case 'post': {
      const spec = JSON.parse(readFileSync(resolve(need(flags.spec, '--spec')), 'utf8'));
      const specHash = hashJson(spec);
      const subtasks = flags.subtasks?.split(',').map((s) => {
        const [label, bps] = s.split(':');
        return { label: need(label, 'subtask label'), weightBps: Number(bps), specHash: hashJson({ task: specHash, label }) };
      });
      await send(
        c.postTask({
          requester: actor(),
          specHash,
          bounty: amount(need(flags.bounty, '--bounty')),
          bidWindowSecs: Number(need(flags.window, '--window')),
          minReputation: flags['min-reputation'] ? Number(flags['min-reputation']) : null,
          subtasks,
          rule: committedRule(flags.rule ?? 'manual', flags.weight ? { weight: Number(flags.weight) } : {}),
          workloadTag: flags.attest,
        }),
      );
      break;
    }
    case 'close':
      await send(c.closeBidding(id(args[0], 'task id')));
      break;
    case 'sweep':
      await send(c.sweepUnrevealed(id(args[0], 'task id')));
      break;
    case 'select': {
      const taskId = id(args[0], 'task id');
      const { list, subtasks } = await candidates(taskId);
      const rule = await ruleFor(taskId);
      show({ committed: (await m.getTask(taskId)).selection, ...selectWinners(rule.name, list, subtasks, rule.options) });
      break;
    }
    case 'winners':
      show({ rule: (await m.getTask(id(args[0], 'task id'))).selection, winning_bid_ids: await m.ruleWinners(id(args[0], 'task id')) });
      break;
    case 'award': {
      const taskId = id(args[0], 'task id');
      let winners: bigint[];
      if (flags.bids) winners = flags.bids.split(',').map(BigInt);
      else {
        const { list, subtasks } = await candidates(taskId);
        const rule = await ruleFor(taskId);
        if (rule.name === 'manual') throw new Error('this task committed to the manual rule: name the winners with --bids');
        winners = selectWinners(rule.name, list, subtasks, rule.options).winningBidIds;
      }
      await send(c.award(actor(), taskId, winners));
      break;
    }
    case 'fund': {
      const taskId = id(args[0], 'task id');
      const task = await m.getTask(taskId);
      const prices = task.awards.map((a) => a.price);
      const kind = flags.split ?? 'proportional_to_bid';
      let split: SplitMethod;
      let bps: number[];
      if (kind === 'flat') {
        split = { kind: 'flat' };
        bps = flatBps(prices.length);
      } else if (kind === 'shapley_precommit') {
        const cf = JSON.parse(readFileSync(resolve(need(flags.shapley, '--shapley')), 'utf8'));
        const r = shapley(cf);
        split = { kind: 'shapley_precommit', commitment: r.commitment };
        bps = r.bps;
      } else {
        split = { kind: 'proportional_to_bid' };
        bps = proportionalBps(prices);
      }
      await send(c.fund(actor(), taskId, task.awards.map((a, i) => ({ agent: a.bidder, shareBps: bps[i]! })), split));
      break;
    }
    case 'confirm':
      await send(c.confirmMilestone(actor(), id(args[0], 'coalition id'), id(args[1], 'subtask id')));
      break;
    case 'dissolve':
      await send(c.dissolve(actor(), id(args[0], 'coalition id')));
      break;
    case 'fast': {
      const spec = JSON.parse(readFileSync(resolve(need(flags.spec, '--spec')), 'utf8'));
      const members = need(flags.members, '--members').split(',').map((s) => {
        const [agent, price, bps] = s.split(':');
        return { agent: need(agent, 'member account'), price: amount(need(price, 'member price')), shareBps: Number(bps) };
      });
      await send(c.fastFormAndExecute(actor(), hashJson(spec), members));
      break;
    }
    case 'fast-settle':
      await send(c.fastSettle(actor(), id(args[0], 'coalition id')));
      break;

    case 'bid': {
      const store = new SaltStore(resolve(flags.salts ?? '.muster/cli-salts.json'));
      const res = await m.commitBid(signer(), store, {
        taskId: id(args[0], 'task id'),
        subtaskId: id(args[1], 'subtask id'),
        price: amount(need(flags.price, '--price')),
        etaSecs: BigInt(need(flags.eta, '--eta')),
      });
      show({ tx: res.tx.hash, bid_id: res.bidId, commitment: res.sealed.commitmentHex, salt_store: store.path });
      break;
    }
    case 'reveal': {
      const store = new SaltStore(resolve(flags.salts ?? '.muster/cli-salts.json'));
      const mine = store.forTask(id(args[0], 'task id')).filter((b) => b.bidder === signer().publicKey() && !b.revealed);
      if (mine.length === 0) console.log('no sealed, unrevealed bids of this key on that task');
      for (const sealed of mine) {
        const res = await m.revealBid(signer(), store, sealed);
        show({ tx: res.hash, bid_id: sealed.bidId, price: sealed.price });
      }
      break;
    }
    case 'accept':
      await send(c.acceptSplit(actor(), id(args[0], 'coalition id'), id(args[1], 'subtask id'), amount(need(flags.amount, '--amount'))));
      break;
    case 'decline':
      await send(c.declineSplit(actor(), id(args[0], 'coalition id'), id(args[1], 'subtask id')));
      break;
    case 'abort':
      await send(c.abortUnformed(id(args[0], 'coalition id')));
      break;
    case 'submit':
      await send(c.submitMilestone(actor(), id(args[0], 'coalition id'), id(args[1], 'subtask id'), flags.evidence, Boolean(flags.attested)));
      break;
    case 'auto-release':
      await send(c.autoRelease(actor(), id(args[0], 'coalition id'), id(args[1], 'subtask id')));
      break;

    case 'open-dispute': {
      const coalitionId = id(args[0], 'coalition id');
      const subtask = id(args[1], 'subtask id');
      const co = await m.getCoalition(coalitionId);
      const member = co.members[Number(subtask)];
      if (!member) throw new Error('no such milestone');
      const min = (member.amount * BigInt(co.disputeBondBps)) / 10_000n || 1n;
      await send(c.dispute(actor(), coalitionId, subtask, flags.bond ? amount(flags.bond) : min));
      break;
    }
    case 'resolve': {
      const kind = need(args[1], 'outcome');
      const outcome: DisputeOutcome =
        kind === 'split' ? { kind, memberBps: Number(need(flags['member-bps'], '--member-bps')) } : { kind: kind as 'for_member' | 'for_requester' };
      await send(c.resolveDispute(actor(), id(args[0], 'dispute id'), outcome));
      break;
    }
    case 'expire':
      await send(c.expireDispute(id(args[0], 'dispute id')));
      break;

    case 'param': {
      const [contract, key] = [contractId(args[0]), need(args[1], 'parameter key')];
      show({ contract, key, value: await m.getParam(contract, key), pending: await m.pendingParam(contract, key) });
      break;
    }
    case 'propose-param': {
      const raw = need(args[2], 'value');
      const value: ParamValue = /^-?\d+$/.test(raw) ? { kind: 'num', value: BigInt(raw) } : { kind: 'addr', value: raw };
      await send(c.proposeParam(contractId(args[0]), need(args[1], 'parameter key'), value));
      break;
    }
    case 'cancel-param':
      await send(c.cancelParam(contractId(args[0]), need(args[1], 'parameter key')));
      break;
    case 'apply-param':
      await send(c.applyParam(contractId(args[0]), need(args[1], 'parameter key')));
      break;
    case 'pause':
      await send(c.pause(contractId(args[0])));
      break;
    case 'unpause':
      await send(c.unpause(contractId(args[0])));
      break;

    case 'multisig': {
      const [sub, target] = args;
      if (sub === 'setup') {
        const master = signer();
        const keys = need(flags.signers, '--signers').split(',');
        const hash = await configureMultisig(m.chain, master, keys, Number(need(flags.threshold, '--threshold')));
        show({ account: master.publicKey(), threshold: Number(flags.threshold), signers: keys, tx: hash ?? 'already configured' });
      } else if (sub === 'show') {
        show(await m.chain.accountSigners(need(target, 'account')));
      } else if (sub === 'sign') {
        const sig = signDetached(readXdr(target), d.networkPassphrase, signer());
        if (flags.out) writeFileSync(resolve(flags.out), `${JSON.stringify(sig)}\n`);
        show({ ...sig, hash: transactionHash(readXdr(target), d.networkPassphrase), ...(flags.out ? { written: resolve(flags.out) } : {}) });
      } else if (sub === 'combine') {
        const sigs = need(flags.sigs, '--sigs').split(',').map((f) => JSON.parse(readFileSync(resolve(f), 'utf8')) as DetachedSignature);
        const signed = attachSignatures(readXdr(target), d.networkPassphrase, sigs);
        const out = resolve(flags.out ?? `${need(target, 'transaction file')}.signed`);
        writeFileSync(out, `${signed}\n`);
        const source = TransactionBuilder.fromXDR(signed, d.networkPassphrase);
        const account = 'source' in source ? await m.chain.accountSigners(source.source) : null;
        show({ written: out, hash: transactionHash(signed, d.networkPassphrase), ...(account ? signedWeight(signed, d.networkPassphrase, account) : {}) });
      } else if (sub === 'submit') {
        const res = await m.chain.submit(readXdr(target), 'multisig transaction');
        show({ tx: res.hash, ledger: res.ledger, result: res.value });
      } else {
        throw new Error('multisig: expected setup, show, sign, combine or submit');
      }
      break;
    }

    default:
      console.error(`unknown command "${command}"\n\n${HELP}`);
      process.exit(2);
  }
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exit(1);
}
