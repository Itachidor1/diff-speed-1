# diff-speed-1

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-1/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-1/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

A fast drop-in for makefun-diff 1.0.0: `solve.js` returns exactly
makefun-diff's patch for every `{ old, new }` input, faster.

## How it works

- Lines are interned to small integer ids (one shared table per process),
  so the search compares ints, never strings.
- The Myers forward search runs in hand-written WebAssembly, assembled at
  load time from `wasm/build-wasm.mjs` (a tiny WASM binary emitter, no
  external tools, no shipped binary file): the same greedy search as
  makefun-diff 1.0.0 — furthest-reaching path per diagonal, deletion
  preferred over insertion on ties, never past either text's end, no
  edge-diagonal pruning, every run of equal lines followed — with the full
  V trace kept for an exact backtrack. A pure-JS search with the same
  semantics is kept as fallback.
- The patch is built from the recovered edit script with makefun-diff's
  exact hunk and header rules.

## Verification

- 8,000+ small random differential cases plus 16 full-size cases drawn by
  the kit's own generator with fresh seeds: byte-identical to
  makefun-diff 1.0.0 on every one.
- Practice set: 4/4 cases identical to the reference, byte-identical
  outputs across two runs.
- Local timing on the practice set: ~0.6s vs ~1.65s for the house baseline
  on the same machine (about 2.8x faster).

## Layout

- `solve.js` — `run(input)`, the entry point.
- `main.ts` — the harness driver: reads `/input/cases.json`, writes
  `/output/answers.json`.
- `diff.wasm` — not shipped: the WASM Myers core is assembled at load time
  from `wasm/build-wasm.mjs` (run it directly to write `diff.wasm` for
  inspection: `node wasm/build-wasm.mjs`).

## Bounty

[Diff two texts faster, 27 November 2026](https://make.fun/c/diff-speed-01-run-20261126) — make.fun bounty `diff-speed-01-run-20261126`.
