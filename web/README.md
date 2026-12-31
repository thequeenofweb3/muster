<!-- SPDX-License-Identifier: Apache-2.0 -->
# Muster console

A static web page. Its front page, **Hire a team**, runs a job live on Stellar testnet: it makes
throwaway keys in the tab, buys testnet USDC, hires three scripted agents with one signature and
settles each part on its own. The other pages show a recorded or running Muster deployment:

- the job board;
- each job's timeline, from the first sealed bid to the last payment;
- agent profiles, with their execution attestations;
- the attestation verifier's registry;
- disputes;
- a replay of the run, one transaction at a time (`#/replay/<step>`), with the money and the
  board rebuilt from the steps so far.

Every figure carries a provenance chip, and every on-chain step links to its transaction on
stellar.expert.

Testnet only. Enclaves are simulated: an execution attestation *runs in a simulated enclave;
proves which registered code signed the result; no hardware attestation yet* (gate G-TEE).

```bash
pnpm web:dev     # http://localhost:4373, opens on the latest recorded run
pnpm web:build   # static files in web/dist/ (relative paths: serve from any directory)
```

## Where the data comes from

The console reads one document format, `muster-run-export/v1`: the API's `GET /v1/export`. It
has three sources, chosen from the menu in the header:

| Source | What it is | Chip |
|---|---|---|
| Recorded run (default) | The exports `pnpm e2e` saved under `docs/evidence/`. They are copied into `public/runs/` by `scripts/copy-runs.ts` at `dev` and `build`. No network | Testnet run, with the export's last ledger and time |
| Live API | `GET <url>/v1/export` on a running `pnpm server`, polled every 5 s. If a poll fails, the last good data stays on screen under a notice | Live read while polls succeed; the last read's time once they fail |
| Export file | Any `muster-run-export/v1` file opened from disk | Provenance unknown: the page cannot check where a file came from |

The source is kept in the address (`?run=<id>` or `?api=<url>`), so a view can be linked.

The live page uses none of these. It reads and writes testnet directly, through the contracts
in `src/live/deployment.json`.

## Code

- `src/live/` is the live page's engine. `run.ts` drives one run, `chain.ts` is a small Soroban
  client for the browser, `brief.ts` is the job and its three scripts, and `state.ts` rebuilds
  the page from events, the same way for a live run and a recorded one. `pnpm web:live` runs it
  from the command line; `--fail none` or `--fail 0,1,2` picks who disappears, and `--record`
  replaces the recording. `scripts/live-deployment.ts` points the page at a new deployment.
  `test/live.test.ts` checks the state against the recorded run.
- `src/lib/model.ts` holds the views over an export: board stages, timelines, agent profiles
  and plain-language event descriptions. Its event selection mirrors the server's read model
  (`packages/server/src/read-model.ts`).
- `src/lib/replay.ts` rebuilds the run's state from its events alone, step by step.
- `test/model.test.ts` checks the model against the two recorded runs; it runs in `pnpm test`.
  `test/replay.test.ts` checks that the replay's last step agrees with the exported snapshot.
- `src/ui/kit/` and `src/styles/kit/` are copies of the Stellar Institutional Kit design
  system. The kit's accent registry has no slot for Muster, so `src/main.css` derives Muster's
  accent with the kit's own maths, at hue 345.

## The demo video

`docs/evidence/demo/` holds a capture of this console at 1440 x 900 in light mode: the overview,
the replay at Fast speed from step 0 to the end, the timeline of job #4, the attested agent's
profile, the verifier and the job board. The console reads only the bundled exports, so any
screen recorder pointed at `pnpm web:dev` gives the same result.
