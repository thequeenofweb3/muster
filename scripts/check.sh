#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Runs every offline check in the repo: the checks Muster and Umbra each ran
# before the merge. Testnet runs (`pnpm e2e`, `pnpm umbra:e2e`) are separate:
# they need the network and friendbot.
#
# Not yet here: `cargo fmt --check` and `cargo clippy -D warnings`. Neither
# source project was clean on them at the merge (2026-11-28); they join this
# script in M3, after one formatting change.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== TypeScript: typecheck"
pnpm typecheck

echo "== TypeScript: tests (embedded PGlite)"
pnpm test

if [ -n "${TEST_DATABASE_URL:-}" ]; then
  echo "== TypeScript: tests on Postgres (TEST_DATABASE_URL)"
  pnpm test:pg
else
  echo "== TypeScript: Postgres tests skipped (set TEST_DATABASE_URL to an empty database)"
fi

echo "== Rust: contract tests (11 crates)"
CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2} cargo test --workspace

if command -v stellar >/dev/null 2>&1; then
  echo "== Rust: Wasm build"
  CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2} stellar contract build
else
  echo "== Rust: Wasm build skipped (stellar CLI not found)"
fi

echo "== all checks passed"
