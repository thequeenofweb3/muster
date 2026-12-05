/**
 * Reproducible demonstration (PRD Phase 3 exit metric): a case where
 * reputation-weighted bid selection changes the outcome versus price-only
 * selection. Deterministic; run with `pnpm demo:selection`.
 */
import { selectWinners, type BidCandidate } from './selection.ts';
import { shapley } from './shapley.ts';

const UNIT = 10_000_000n;

/** Two bidders compete for the "scrape" subtask of the same task. */
export const demoBids: BidCandidate[] = [
  // A veteran with one delivered coalition on record (native score 20).
  { bidId: 1n, subtaskId: 0, bidder: 'veteran-scraper', price: 100n * UNIT, etaSecs: 60, reputation: 20 },
  // A newcomer with no history undercutting by 12%.
  { bidId: 2n, subtaskId: 0, bidder: 'newcomer-scraper', price: 88n * UNIT, etaSecs: 60, reputation: 0 },
  { bidId: 3n, subtaskId: 1, bidder: 'reasoner', price: 150n * UNIT, etaSecs: 120, reputation: 40 },
];

export function runDemo() {
  const byPrice = selectWinners('price_only', demoBids, 2);
  const byReputation = selectWinners('price_reputation_weighted', demoBids, 2, { weight: 1 });
  return { byPrice, byReputation };
}

if (import.meta.main) {
  const { byPrice, byReputation } = runDemo();
  const show = (label: string, r: typeof byPrice) => {
    console.log(`\n${label}`);
    for (const s of r.selections) {
      console.log(`  subtask ${s.subtaskId}: winner ${s.winner.bidder} at ${Number(s.winner.price) / 1e7}`);
      for (const { bid, score } of s.ranking) {
        console.log(
          `    - ${bid.bidder.padEnd(18)} price ${String(Number(bid.price) / 1e7).padEnd(6)} reputation ${String(bid.reputation).padEnd(3)} score ${Number(score) / 1e7}`,
        );
      }
    }
    console.log(`  total ${Number(r.total) / 1e7}`);
  };
  show('price_only', byPrice);
  show('price_reputation_weighted (weight 1: effective = price / (1 + reputation/100))', byReputation);
  const a = byPrice.selections[0]!.winner.bidder;
  const b = byReputation.selections[0]!.winner.bidder;
  console.log(`\nSubtask 0 winner changed: ${a} -> ${b}  (${a !== b ? 'outcome differs' : 'NO DIFFERENCE'})`);

  const s = shapley({
    players: ['scraper', 'reasoner', 'formatter'],
    values: { scraper: 20, reasoner: 0, formatter: 0, 'scraper+reasoner': 80, 'scraper+formatter': 30, 'scraper+reasoner+formatter': 100 },
  });
  console.log('\nShapley precommit for v(scraper)=20, v(scraper+reasoner)=80, v(scraper+formatter)=30, v(all)=100:');
  s.players.forEach((p, i) => console.log(`  ${p.padEnd(10)} phi=${s.values[i]}  share=${s.bps[i]} bps`));
  console.log(`  sum = ${s.bps.reduce((x, y) => x + y, 0)} bps, commitment ${s.commitment.toString('hex')}`);
  if (a === b) process.exit(1);
}
