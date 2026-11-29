# Yjs Hardening Lab — Milestone Brief (115 Commits | Audit R5–R7 CLEAN | Retained Heap `-31.2%/-30.6%` (`-36.2%/-38.1%` vs orig) | Cold-Load Allocs `-65.3%/-58.0%` | `UPDATES-01..04` + `PERF-SEARCHMARKER`)

- **Updated**: 2026-11-30 07:02 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`115` commits incl. this docs refresh, HEAD `42bdc12` + docs; `github` at `4b28c49` — 76 local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020` (`HEAP-01..06`) | `D-021` (`AUDIT-08b`, `HEAP-07..09`, Audit R4 CLEAN) | `D-022` (Audit R5–R7 CLEAN, `UPDATES-01..04`, `PERF-SEARCHMARKER`, `HEAP-10..11` physical V8 64-bit retained floor reached)

## 1. Commits #102–#114 Summary (`9f6af1f..42bdc12`)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`9f6af1f`** (Audit R5 F1 P0) | Consume adjacent split Skips in `StructStore.add` & `StructBTree.add` (`StructStore.js`) | Closed overlapping-clock store corruption on split-Skip replacement (`BUG-AUDIT-R5-SPLIT-SKIP-ADD`); Audit R6 **CLEAN** |
| **`55fab57`** (Audit R5 F3 P0) | Handle attributed `ContentFormat(null)` openers & GC baseline in `collectSuggestedChanges` (`Renderer.js`) | Closed wedged `pendingStructs` on accept & divergence on reject (`BUG-AUDIT-R5-RENDERER-FORMAT-NULL`); Audit R6 **CLEAN** |
| **`c5eadcd`** (Audit R5 F2 P1) | Treat live same-`StackItem` openers as gap cleanup in `recordRemoteDeletedClosers` (`UndoManager.js`) | Preserved collaborative rich-text undo barrier invariants; Audit R6 **CLEAN** |
| **`78353da`** (Audit R5 F5 P1) | Bulk `mergeStructsFrom` per-client compaction in `cleanupTransactions` (`Transaction.js`) | Eliminated $O(N^2)$ `structs.splice` storm on descending GC splits & YNode deletion (`BUG-AUDIT-R5-MERGESTRUCTS-DOS`); Audit R6 **CLEAN** |
| **`bd636ca`** (`UPDATES-01`) | K-way min-heap merge & streaming decode in `mergeUpdates`/`mergeUpdatesV2` (`updates.js`) + Suite 9i | Eliminated $O(K^2)$ multi-update server compaction collapse (`BUG-UPDATES-01-MERGE-QUADRATIC`); Audit R6 **CLEAN** |
| **`7d53bf0`** (`UPDATES-02`) | Single-pass two-pointer `BlockSet.exclude` (`BlockSet.js`) | Eliminated $O(N^2)$ `structs.splice` DoS on disjoint excluded ranges (`BUG-UPDATES-02-EXCLUDE-SPLICE`); Audit R6 **CLEAN** |
| **`179fe59`** (`PERF-SEARCHMARKER`) | Removed obsolete `findMarker` walk-left loop (`ynode.js`) | `YArray<Y.Node>` `N=12k` **~20×**, `YArray.push` in `transact` `N=20k` `6,649 → 68.2 ms` (**97×**), formatted `YText` in `transact` **~20×** (`BUG-PERF-SEARCHMARKER-QUADRATIC`); Audit R6 **CLEAN** |
| **`d97b1d3`** (`UPDATES-03`) | Replaced `LazyStructReader` generator with explicit state machine (`updates.js`) + Suite 9j | **-20% to -46%** across all 12 `updates.js` codec ops (`decodeUpdate` `50 → 27.5 ms`, `createContentIds` `-35%`, `encodeSVFromUpdate` `-29%`); Audit R6 **CLEAN** |
| **`42f46e1`** (Audit R6 F1–2 + R6b P1) | Unified `(baselineFormats, currentFormats)` tracking & multi-hop `followRedoneRange` in `collectSuggestedChanges`/`rejectChanges` (`Renderer.js`) | Closed live/baseline format sync & multi-hop undo/redo `renderer.deletes` leak (`BUG-AUDIT-R6-RENDERER-FORMAT-SYNC`); Audit R6c **CLEAN** |
| **`2cc06d9`** (`HEAP-10`) | Inlined `ContentString` as raw `string` directly in `Item._content` (`Item.js`, `ynode.js`, `BlockSet.js`, `updates.js`, `Transaction.js`, `transaction-helpers.js`) + Suite 9k | Retained heap **`-1.15 / -1.16 MB`** (`12.20/12.31 → 11.05/11.15 MB`), RSS `-11.2 / -17.9 MB`, zero hidden-class transition (`128.00 B/Item`); Audit R7 **CLEAN** |
| **`d5508b9`** (`UPDATES-04`) | Zero-`Item` metadata fast scan for `encodeStateVectorFromUpdate` & `createContentIdsFromUpdate` (`UpdateDecoder.js`, `updates.js`) + Suite 9l | `encodeSVFromUpdate` V1/V2 **`6.16 / 7.47 ms`** (**4.9× / 5.3×** vs baseline); `createContentIds` V1/V2 **`5.74 / 7.79 ms`** (**5.2× / 5.4×**); Audit R7 **CLEAN** |
| **`42bdc12`** (`HEAP-11`) | Zero-alloc JSON primitive/ASCII fast path + 64-slot direct-mapped ASCII key cache in `UpdateDecoderV1` (`UpdateDecoder.js`) + Suite 9m | `v1.coldLoadAlloc` **`21.03 → 19.98 MB`** (`-65.3%` vs v2 baseline), `v1.coldLoadCpuMs` **`265 → 219 ms`**, `v1.coldLoadRetainedHeap` **`10.98 MB`**; Audit R7 **CLEAN** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`42bdc12` vs v2 Baseline `a7844be` & Original Baseline)

| Metric | Original Baseline | v2 Baseline (`a7844be`) | Current (`42bdc12`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | — | `43.00 ms` | **`25.50 ms`** | **`-40.70%`** | PASS |
| **`v2.encodeCpuMs`** | — | `52.88 ms` | **`27.38 ms`** | **`-48.22%`** | PASS |
| **`v1.coldLoadCpuMs`** | — | `360.00 ms` | **`219.00 ms`** | **`-39.17%`** | PASS |
| **`v2.coldLoadCpuMs`** | — | `375.00 ms` | **`265.00 ms`** | **`-29.33%`** | PASS |
| **`v1.coldLoadAlloc`** | — | `57.52 MB` | **`19.98 MB`** | **`-65.27%`** | PASS |
| **`v2.coldLoadAlloc`** | — | `51.94 MB` | **`21.80 MB`** | **`-58.04%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `17.22 MB` | `15.96 MB` | **`10.98 MB`** | **`-31.20%`** (`-36.2%` vs orig) | PASS |
| **`v2.coldLoadRetainedHeap`** | `18.02 MB` | `16.07 MB` | **`11.15 MB`** | **`-30.63%`** (`-38.1%` vs orig) | PASS |

## 3. Physical V8 Retained Heap Floor Reached (`HEAP-01..11`)
- **Retained heap (`10.98 / 11.15 MB`)**: Cut by **`-6.24 / -6.87 MB` (`-36.2% / -38.1%`)** from original `17.22 / 18.02 MB`. After inlining `ContentString` (`HEAP-10`), `Item` (`68,833 × 128 B = 8.40 MiB`, 13/13 in-object slots, 0 slack, 0 `HeapNumber`) + raw UTF-16 text (`1.40 MiB`) + `StructStore` arrays (`~0.72 MiB`) + `YNode`/V8 map overhead represent the true physical V8 64-bit floor without breaking public `Item`/`YNode` APIs.
- **Transient cold-load allocations (`19.98 / 21.80 MB`)**: Cut by **`-37.54 / -30.14 MB` (`-65.3% / -58.0%`)** vs v2 baseline (`1.82×` / `1.96×` of retained heap).

## 4. Verification Scorecard (100% GREEN at `42bdc12`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **21 / 21** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **75 / 76** (only deferred `BUG-RT-2` / `#830`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–7 **CLEAN** ✅.
- **Next Priority Track**:
  1. Close the remaining **V2 cold-load gap vs V1** (`265 ms` / `21.80 MB` vs `219 ms` / `19.98 MB`: `UpdateDecoderV2` / `StringDecoder` / `readJSON` / `readKey` / `copyFlatStringSlice`).
  2. Eliminate post-`HEAP-10` transient `ContentString` wrapper allocations in **`UndoManager.js` & `Renderer.js`** linked-list walks (Audit R7 P2 finding).
  3. Optimize remaining **`updates.js` / `UpdateEncoder.js`** hot paths (`diffUpdate`, `convertUpdateFormatV1ToV2`/`V2ToV1`, `LazyStructWriter`, `writeStructs`).
