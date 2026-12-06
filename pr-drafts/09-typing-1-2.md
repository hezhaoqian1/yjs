# PR 9: `perf(typing): O(1) nested change-render early-exit, formatted single-insert delta & pooled small-tx encoders (TYPING-1+2)`

> **Local Reference**: Commits `029d319` (`TYPING-1`) + `415869c` (`TYPING-2`) | **Dependencies**: Can be submitted together or split into **(A)** standalone 1-slot small-tx `UpdateEncoderV1/V2` pool (`UpdateEncoder.js` + `Transaction.js`, zero cross-PR dependency) and **(B)** change-render early-exit & formatted/nested single-insert delta (builds on change-render `findChangeRenderStart` & `_toDeltaSingleInsert`) | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

Profiling live per-keystroke latency (`Y.Text` continuous typing with `observe` / `observeDeep` / `on('delta')`, `UndoManager`, and live `'update'`/`'updateV2'` listeners) on large documents exposed three severe interactive bottlenecks:

1. **`O(N)` 45k-Sibling Walk on Nested `observeDeep` / `on('delta')` (`92%–93%` CPU)**: Typing 1 character inside a paragraph of `doc2` (45,000 paragraphs) took **`6.76 ms` mean (`p99 9.80 ms`, max `15.27 ms`)**, nearly blowing the 16 ms 60fps budget because `renderUnformattedChildren` walked all 45,000 sibling nodes to find the single modified child.
2. **4-Stage Formatted-Text Domino Failure**: `YEvent` gated single-insert fast deltas on `!_hasFormatting && _map.size === 0`, forcing every keystroke inside any formatted document (`doc1`, `perf112p`) to materialize `tr.insertSet` + `tr.changed`, fall into `renderFormattedChildren`, lose single-range encoding, and push `UndoManager` into `mergeIdSets`.
3. **Per-Keystroke `UpdateEncoderV1/V2` & Ancestor-Map Allocation Storm**: Every keystroke allocated fresh encoder buffers + 9 RLE sub-encoders (`~5–14 KB/op`) and built a `changedParentTypes` `Map` even when only a single `YNode` changed.

---

## Summary of Changes

- **Files**: `src/ynode.js`, `src/utils/YEvent.js`, `src/utils/UndoManager.js`, `src/utils/UpdateEncoder.js`, `src/utils/Transaction.js`
- **Part A — Modified-Child Early-Exit & Formatted Single-Insert (`TYPING-1`, `029d319`)**:
  - `src/ynode.js`: Replaced `hasModifiedChildNode` with `collectModifiedChildren` (bounded `_cmcItems` cap 32, exact disjoint live direct-child count `remainingModifiedChildren`, exception-safe cleanup), extended `findChangeRenderStart` to anchor on the leftmost marker across both `itemsToRender` and `_cmcItems`, seeded search markers on walks `>= 64` steps, and exited `renderUnformattedChildren` / `renderFormattedChildren` immediately once `remainingRenderIds <= 0 && remainingModifiedChildren <= 0`.
  - `src/ynode.js` & `src/utils/YEvent.js`: Extended `_toDeltaSingleInsert` to formatted `YNode`s and unchanged `_map` attributes whenever `!tr._hasFormatChange`, initializing `currentFormats` from `sm.formats` and tracking `dHasFormats` independently from COW `usingCurrentFormats` (preserving exact multi-insert cross-format deltas).
  - `src/utils/UndoManager.js`: Extracted scalar single-range `(client, clock, len)` even when `txInsSet !== null` (`ids.length === 1 && !r._hasAttrs`) and avoided set materialization in `recordStackItemFormatMeta` / `findRightmostRemoteDeletedCloserClock`.
- **Part B — Re-Entrancy-Safe Small-Tx Encoder Pool & Nested Single-Insert (`TYPING-2`, `415869c`)**:
  - `src/utils/UpdateEncoder.js` & `src/utils/Transaction.js`: Added a private 1-slot re-entrancy-safe encoder pool (`acquireTxUpdateEncoderV1/V2`, `releaseTxUpdateEncoderV1/V2`, `TX_POOL_MAX_BUF = 16384`, resetting all 14 V2 sub-encoder fields and releasing in `finally` strictly before `doc.emit` so nested transactions and throwing listeners never alias buffers).
  - `src/utils/Transaction.js`, `src/ynode.js`, `src/utils/YEvent.js`: Added zero-`Map` single-event ancestor dispatch (`_changedParentTypes === null && _singleCptEvent !== null`, preserving lazy materialization and mid-walk `.delete(ancestor)`) plus `YNode#_toDeltaSingleInsertNested` for zero-`IdSet`/zero-`Map` ancestor deep deltas.

---

## Before / After Benchmarks

*3-round interleaved cumulative A/B (`8c6fd37` → `415869c`, `ALL_HASH_MATCH=true`, Node v24.19.0 win32-x64, median-of-3).*

| Scenario | Mean Latency (Before → After) | `p99` Latency (Before → After) | Speedup | Alloc / Keystroke |
|---|---:|---:|---:|---:|
| **`S7`** `doc2` 45k nested `observeDeep` + UM + V2 | `6,756.8 → 24.8 µs` | `9,802.8 → 135.7 µs` (`72.2×`) | **`271.95×`** | `15.41 → 3.71 KB` (**`-75.9%`**) |
| **`S8`** `doc2` 45k nested `on('delta')` + UM + V2 | `5,474.6 → 30.4 µs` | `8,327.4 → 136.7 µs` (`60.9×`) | **`180.02×`** | `15.89 → 4.19 KB` (**`-73.7%`**) |
| **`S1`** `doc1` 84.5k fmt chapter `observe` + UM + V2 | `32.8 → 13.5 µs` | `204.9 → 73.3 µs` (`2.80×`) | **`2.44×`** | `12.85 → 3.10 KB` (**`-75.9%`**) |
| **`S2`** `perf112p` fmt `observe` + V2 | `31.9 → 15.0 µs` | `151.6 → 73.6 µs` (`2.06×`) | **`2.12×`** | `9.65 → 2.45 KB` (**`-74.6%`**) |
| **`S4`** `perf112p` fmt `on('delta')` + UM + V2 | `40.5 → 21.4 µs` | `183.7 → 134.3 µs` (`1.37×`) | **`1.89×`** | `13.62 → 3.05 KB` (**`-77.6%`**) |
| **`S3`** `perf112p` fmt `observe` + UM + V1 | `26.6 → 17.6 µs` | max `2.10 → 0.33 ms` | **`1.51×`** | `8.95 → 3.20 KB` (**`-64.3%`**) |
| **`S6`** `perf112p` random cursor jumps + UM + V2 | `62.7 → 46.2 µs` | `p50` `34.2 → 16.4 µs` | **`1.36×`** | `15.25 → 7.52 KB` (**`-50.7%`**) |
| **`S5`** `perf112p` fmt mixed + backspace + UM + V1 | `35.4 → 29.1 µs` | max `1.64 → 0.83 ms` | **`1.22×`** | `9.55 → 4.85 KB` (**`-49.3%`**) |

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: Pooled V1/V2 encoders emit bit-identical update payloads (including `parentInfo=0`, `dsCurrVal`, `keyClock`, lone-surrogate non-fusion, and `> 16 KiB` discard). Output buffers returned to listeners are always fresh `Uint8Array` copies (mutation-isolated from pooled buffers).
- **Observer & UndoManager Semantics Preserved**: Deep/shallow `YEvent#delta`, lazy `tr.changedParentTypes` mutation/deletion mid-dispatch, multi-insert cross-format transactions, and held `stackItem.inserts` immutability match baseline 100%.
- **Verification**: Native `353/353`, `wire-compat-oracle` `57/57` (Suites `9av` & `9aw`), fuzzers `4/4 + 16/16`, `perf-gate.js` `13/13 PASS`, `standard`/`tsc`/`dpdm` 0, Red-Team Audits R32 & R33 **`VERDICT: APPROVE`**.
