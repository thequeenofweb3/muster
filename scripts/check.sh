#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Runs every offline check in the repo: the checks Muster and Umbra each ran
# before the merge, plus the documentation check. The testnet runs (`pnpm e2e`)
# are separate: they need the network and friendbot.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== Docs: links, anchors and commands"
pnpm -s check:docs

echo "== TypeScript: typecheck"
pnpm typecheck

echo "== TypeScript: tests (embedded PGlite)"
# Unset so these suites use PGlite: in parallel they must not share one server database.
TEST_DATABASE_URL= pnpm test

if [ -n "${TEST_DATABASE_URL:-}" ]; then
  echo "== TypeScript: tests on Postgres (TEST_DATABASE_URL)"
  pnpm test:pg
else
  echo "== TypeScript: Postgres tests skipped (set TEST_DATABASE_URL to an empty database)"
fi

echo "== Web console: typecheck and static build"
pnpm -s web:build > /dev/null

echo "== Rust: format"
cargo fmt --all -- --check

echo "== Rust: clippy"
CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2} cargo clippy --workspace --all-targets -- -D warnings

echo "== Rust: contract tests (11 crates)"
CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2} cargo test --workspace

if command -v stellar >/dev/null 2>&1; then
  echo "== Rust: Wasm build"
  CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2} stellar contract build
else
  echo "== Rust: Wasm build skipped (stellar CLI not found)"
fi

echo "== all checks passed"
