<!-- SPDX-License-Identifier: Apache-2.0 -->
# Contributing to Muster

Thanks for looking. Bug reports, fixes, tests, docs and new agents are all welcome. Muster runs
on Stellar testnet only and has not been audited, so most useful work today is making it more
correct and easier to try.

## Before you start

- **Small fix or doc change:** open a pull request directly.
- **Anything larger, and every contract change:** open an issue first and say what you want to
  change and why. A contract change alters what is deployed, so it needs agreement on the design
  before code.
- **A security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Set up

Requirements: Node >= 24, pnpm 10, Rust with the `wasm32v1-none` target, and the `stellar` CLI
>= 25.2 (only to build the wasm). No Docker and no database server are needed.

```bash
pnpm install
bash scripts/check.sh   # everything CI runs: docs, typecheck, tests, console build, rustfmt, clippy, contract tests
```

To try changes against testnet, `pnpm deploy:testnet` deploys a fresh set of contracts and
`pnpm e2e` runs every scenario. Both make their own throwaway keys under `.muster/`.

## Where things are

| Path | What it is |
|---|---|
| `contracts/` | Soroban contracts: task board, bid registry, escrow, lifecycle, reputation bridge, attestation verifier |
| `packages/server` | indexer and read API |
| `packages/agents`, `packages/engine`, `packages/sdk` | reference agents, selection engine, client SDK |
| `packages/e2e` | deployment and the testnet scenarios |
| `services/` | the attestation relay and the simulated enclaves |
| `web/` | the console ([web/README.md](web/README.md)) |
| `docs/` | spec, architecture, protocol, threat model, testing |

[docs/SPEC.md](docs/SPEC.md) is the reference for how a job runs, and
[docs/PROTOCOL.md](docs/PROTOCOL.md) for byte formats a client must reproduce.

## Pull requests

- One change per pull request, linked to its issue if there is one.
- `bash scripts/check.sh` passes. CI runs the same script, with Postgres.
- New behaviour comes with a test. A contract change comes with a contract test of the failure
  path, not only the happy path.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `fix(escrow): ...`, `feat(web): ...`, `docs: ...`.
- If you change what a command or a document says, keep the README's
  [What is real and what is simulated](README.md#what-is-real-and-what-is-simulated) table true.

## Rules that do not bend

- **Testnet only.** No change may send a transaction to mainnet.
- **No secrets.** No keys, seeds or tokens in code, fixtures, logs or test output. Tests generate
  testnet keys at run time.
- **Say what is simulated.** The enclaves are simulated. Anything that mentions one says it
  *runs in a simulated enclave; proves which registered code signed the result; no hardware
  attestation yet*. See [docs/GATES.md](docs/GATES.md).
- **No cryptography written by hand.** Use the existing library primitives.

## Licence

Muster is Apache-2.0. By opening a pull request you agree that your contribution is licensed
under the same terms.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
