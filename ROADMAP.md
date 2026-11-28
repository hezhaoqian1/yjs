# Yjs Hardening & Evolution Lab — Roadmap

**Branch**: `ai-lab/yjs-hardening` (based on `main` @ `15b0a62`, Yjs `@y/y` `14.0.0-rc.30`)  
**Non-negotiable invariants**: 100% Yjs v1/v2 wire compatibility, 100% public API compatibility, zero new runtime dependencies, 100% green native+lab tests, `standard` + `tsc` + `dpdm` + `dist` clean, and mandatory read-only `reviewer-agent` `APPROVE` before every commit.

---

## Track A: Binary Security & Malformed Input Hardening (P0 — COMMIT #1 LANDED)
- **Commit #1 (`e6126fd`, MERGED — `reviewer-agent` `APPROVE`)**: Binary decoder & update parsing security hardening across 10 files (`+571/-143`): eliminated `BlockSet` `new Array(numberOfBlocks)` OOM, empty `BlockRange` crashes, duplicate clients, zero-length/overflow structs, V2 RLE bombs (`max(16384, bytes*256)` preserving 4k empty `Y.Node` V2 compat), `readSafeAny` (EOF/tag/len/depth-128/`__proto__` across V1/V2/`readIdMap`), atomic pre-transaction `readUpdateV2`, `applyDeleteSet` partial-`Skip` math (`BUG-8`), `writeStructs` skip count, `readRelativePosition` unknown tags, `readContentDoc` plain-Object check, `readID` safe-int guard, and `findIndexSS` bounds/NaN/`firstClock` pivot. Verified: `353/353` native + `7,579/7,579` security 0 findings.

## Track B: Atomic Core Convergence & Data-Corruption Bug Fixes (P0 — D-004 Priority ①)
- **Commit #2 (MERGED — `reviewer-agent` `APPROVE`)**: Lab verification & benchmark suites (`tests/lab/{invariants,convergence-fuzzer,malformed-binary,bug-reproducers}.js`, `benchmarks/lab/bench.js`).
- **Commit #3 (MERGED — `reviewer-agent` `APPROVE`)**: 11 deep CRDT/UndoManager/GC/Item/IdSet hazards fixed (`BUG-11`, `BUG-1a/1b`, `BUG-2/4/5/6`, `BUG-13-STACK`, `BUG-3/7/ID-COPY-1` — 12/12 target reproducers PASS, 353/353 native, 8/8 fuzzer).
  - *P2 Follow-ups logged from `reviewer-agent`*: (1) skip `rekeepDocUndoManagers` in `popStackItem` when `stackItem.deletes.isEmpty()` & use `iterateStructsByIdSetWithoutSplits` when `keep === true`; (2) clear `type._searchMarker` in `ContentType.gc`; (3) `try/finally` teardown nits in lab harnesses & bench CLI validation.
- **Atomic PR #3 (NEXT — 1 Bug, 1 Commit)**: **`BUG-PENDING-STUCK`** (`src/utils/encoding.js` ONLY — caught live by `undo-gc-fuzzer.js` seeds `20260202`/`20364931`): eliminate `integrateStructs`/`addStackToRestSS` head-of-line blocking of independent ready structs of the same client, restoring partial-sync commutativity & duplicate-replay idempotency (`BUG-PENDING-STUCK` + `undo-gc-fuzzer.js` seeds `20260202`/`20364931` → PASS!).

## Track C: Headline User-Visible O(N²) Performance Optimizations (P0 — D-004 Priority ②, Target ≥5x + Byte-Identical V1/V2)
- **Perf Commit 1 (`text_random_edit` 20k = 21.0s → ≥5x–50x faster)**: Restore `_searchMarker` seeking in `YNode.applyDelta` + fast-path `insert`/`delete`/`push`, `rendererContentLength` bitmask fast-path, remove double `rendererContentLength` in `formatText`/`forward`, gate `cleanupFormattingGap` on `parent._hasFormatting`. Verified byte-for-byte V1/V2 identical via `wire-compat-oracle.js`.
- **Perf Commit 2 (`ContentAny.mergeWith` / `ContentJSON.mergeWith` `array_seq_push` O(N²) `concat` → ≥5x faster)**: Copy-on-Write `_shared` append loop preserving `isDevMode` `deepFreeze`, `copy()` non-aliasing, `YNode._delta` fingerprint-memo safety, and byte-for-byte V1/V2 wire equivalence.
- **Perf Commit 3 (`mergeUpdates` / `BlockSet` / `StructStore` / `IdSet` throughput & memory)**: Single-pass streaming `mergeUpdatesV2` + `readIdSetInto` (-60% to -75% peak heap), O(N log N) multi-chunk `BlockSet` merge + safe coalescing, linear `mergeIdSets`, `readUpdateV2`/`integrateStructs` fast-paths, `Transaction.js:285-293` range-bounded merge + lazy `changedParentTypes`.

## Track D: Lifecycle, Renderer & Diagnostics Hardening (P1)
- **Lifecycle Commit**: `TX-1`/`TX-2` (`Transaction.js` exception deadlock recovery + iterative `cleanupTransactions`), `DOC-1`/`DOC-2` (`Doc.destroy()` subdoc GC corruption & `Doc.load()` re-entrancy), `TX-3` (`cleanupYTextAfterTransaction` remote origin).
- **Renderer/Meta Commit**: `R-1` (`diffDocsToDelta` `DiffRenderer` leak), `R-2` (`DiffRenderer.readContent` live `AttrRange.len` mutation), `R-3` (`collectSuggestedChanges` length mismatch), `P-1`..`P-3`, `META-1` (`createContentIdsFromDocDiff` reversed args).
- **Diagnostics Commit**: Pure read-only 4-layer `verifyDocIntegrity(doc, opts)` & `StructStore.add` guards (`BUG-9`).
