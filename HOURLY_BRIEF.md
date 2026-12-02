# Yjs Hardening Lab — Milestone Brief (232 Commits | Audits R1–R48 CLEAN | `INTERACTIVE-13` Landed)

- **Updated**: 2026-12-03 03:36 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`232` commits through `2745751`; `github` at `4b28c49` — `193` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..051` (`INTERACTIVE-1..12`, R36–R47) | **`D-052` (`INTERACTIVE-13` `2745751`: `UndoManager` Inline Deletes/Fast Paths, Deferred Redo Format Markers & Bidirectional Marker Maintenance, Suite `9bl`, R48b APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-13` (`2745751`, Audit R48b APPROVE) — `UndoManager` & Incremental Marker Maintenance

*Strict same-machine 3-round interleaved A/B (`b426e12` → `2745751`, median-of-3, 6 warmup + 15 steady-state iters, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact V1 wire + Delta + final state SHA-256 across all 8 workloads).*

| Scenario | Workload / Document Profile | p50 (`b426e12` → `2745751`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **U6 160k Backspace undo/redo/undo** | 160k doc, 500 Backspaces → 500× undo/redo/undo | `21.99 → 4.88 ms` | **`4.51×`** | **`5.22×`** | `38.5 → 7.8 ms` |
| **U7 Dual-UM `maxStack=500` GC** | `gc: true`, 2 overlapping UMs, 1,000 Backspaces | `22.84 → 6.57 ms` | **`3.47×`** | **`3.42×`** | `36.7 → 11.8 ms` |
| **U4b Rich-text redo → edits** | 160k rich text, 150× `format→undo→redo→insert` | `28.15 → 8.36 ms` | **`3.37×`** | **`2.69×`** | `41.3 → 20.6 ms` |
| **U5 Backspace `captureTimeout` merge** | 40k doc, 2,000 Backspaces coalescing in 1 StackItem | `4.53 → 2.46 ms` | **`1.84×`** | **`1.75×`** | `14.4 → 5.5 ms` |
| **U1 160k typing undo/redo** | 160k doc, 500 inserts → 500× undo + 500× redo | `6.84 → 3.89 ms` | **`1.76×`** | **`1.49×`** | `13.8 → 12.0 ms` |
| **U2 Remote edits with UM** | 40k doc, 2,000 untracked remote edits (non-empty UM) | `1.82 → 1.45 ms` | **`1.26×`** | **`1.48×`** | `5.3 → 2.6 ms` |
| **U3 Map 1k overwrites undo/redo** | 1,000 `setAttr` overwrites → 1k undo + 1k redo | `18.62 → 16.53 ms` | **`1.13×`** | **`1.29×`** | `43.9 → 28.1 ms` |
| **U4 Rich-text 300× format undo/redo** | 160k rich text, 300 `format` → 300× undo + 300× redo | `9.83 → 8.99 ms` | **`1.09×`** | **`1.07×`** | `20.8 → 21.3 ms` |

- **`INTERACTIVE-13` Mechanics (`2745751`)**: (a) `src/structs/Item.js`: Upgraded `resolveOffsetFromLeftMarkers` to bidirectional `resolveOffsetFromMarkers`, seeded unformatted `_seedSearchMarker` on deep (`>= 64`-hop) tombstone-cluster inserts, and added `maxMarkerIdx` pre-pass + strict-`>` early break to `evictParentSearchMarkersForFormat`; (b) `src/utils/Transaction.js`: Removed `hasDocAfterListeners` from `anyObserved` so unobserved `UndoManager` edits use `_observersSkipped = true` with exact lazy `changedParentTypes`; (c) `src/utils/UndoManager.js`: Added inline single-range `StackItem#deletes` (`_delClient`/`_delClock`/`_delLen`) with O(1) backward/forward `captureTimeout` coalescing, lazy `popStackItem` containers & single-range inline paths, `flushDeferredRedoneFormatMarkers` (guarded by `struct.redone === null`, `mapRedoByParent === null`, and `!transaction._hasInsert`), zero-materialization `recordConcurrentMapConflicts`, `!hasOtherUms` zero-`unkeptIds` `releaseSingleStackItem`, inline `rekeepOverlappingUndoManagers` with `fullyCovered` early break, and WeakMap-skipping counters (`_pendingTxOpsCount`/`_savedTxStateCount`/`_isAlive`); (d) `src/ynode.js` & `tests/lab/wire-compat-oracle.js`: Folded all 3 R47 P2 cleanups + added Suite `9bl`.
- **Audit R48b (`Hardening Diff Reviewer` `53617c51`, `DiffReviewerV2`, retained)**: R48 caught 1 P0 (`struct.redone === null` in `redoOne`) + 1 P1 (`transaction._hasInsert` in `flushDeferredRedoneFormatMarkers`) + 4 P2s; all fixed & regression-tested → R48b **`VERDICT: APPROVE` (0 P0 / 0 P1 / 2 optional test-strength notes)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-12`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-12`** `9c4890d` (R47) | `DM1` multi-deep / `BS3` richText BS / `BS2/1` / `GP1` | `25.6→6.4` / `16.3→5.8` / `2.3→1.2` / `6.4→5.1 ms` | **`1.27×–4.04×`** | `v1/v2.alloc 13.34 MB` |
| **`INTERACTIVE-11`** `20f2ef4` (R46) | `DR2/3` `DiffRenderer` / `AD2` 5k nested `applyDelta` / `DR1` | `10.1→3.0` / `48.3→18.8` / `291→148 ms` | **`1.09×–3.37×`** | `v1/v2.alloc 13.33 MB` |
| **`INTERACTIVE-10`** `ec9eb0e` (R45) | `P3` `doc2` 45k 500 marks / `P6` / `P5` / `P7` / `P4` / `P2` | `14,109→10.8` / `407→1.8` / `125→0.87 ms` | **`1.23×–1,308.7×`** | `v1/v2.alloc 13.51 MB` |
| **`INTERACTIVE-9`** `31b16fb` (R44) | `S1b` `intersectSets` / `S2` `intersectMaps` / `S4` / `D2` `diffDocsToDelta` | `59→1.4 μs`; `19.4→4.4` / `24.8→14.3 ms` | **`1.19×–42.14×`** | `v1/v2.alloc 13.34 MB` |
| **`INTERACTIVE-8`** `60d0985` (R43) | `AR4` `doc2` 45k blame / `AR1..3` / `CL1` `clone()` | `20,009→817` / `19.3→6.9` / `1.53→0.62 ms` | **`2.13×–24.48×`** | `v1/v2.alloc 13.44 MB` |
| **`INTERACTIVE-7`** `c185d58` (R42) | `AttributionsRenderer` ctor / `decodeContentMap` / `doc1/doc2` intersect | `16.5→3.2` / `3.9→1.5` / `336→159 ms` | **`1.13×–5.14×`** | `v1/v2.alloc 13.39 MB` |
| **`INTERACTIVE-6`** `50cffd7` (R41) | `setAttr`/`deleteAttr` / `ContentIds` / `doc2` `toJSON` | `23.0→10.7 μs`; `1,838→880 μs`; `77.2→73.4 ms` | **`1.05×–2.15×`** | `v1/v2.encode 9.88 ms` |
| **`INTERACTIVE-5`** `99f3160` (R40) | `DR1/DR2` accept/rejectAll / `DR4` / `N2` fmt `toArray` / `N4..5` | `42.97→0.43` / `32.79→0.45 ms`; `6.46→2.76 ms` | **`1.27×–100.68×`** | `v1/v2.alloc 13.33 MB` |
| **`INTERACTIVE-4`** `40bbd51` (R39) | `P2` `doc2` slice / `P8` EOF / `P1` deltaPos / `P3..P7` cursors | `2,709→3.6` / `2,124→3.6` / `2,331→4.4 μs` | **`16.8×–752.5×`** | `v1/v2.heap 8.77 MB` |
| **`INTERACTIVE-3`** `b9a8a1e` (R38) | `I8d` dels typing / `I8c` `DiffRenderer` / `I6c`/`I6b` | `4,631→160` / `836→42.8 μs`; `7.8→5.8 ms` | **`1.09×–28.91×`** *(I8c `131×`)* | `v1.alloc 13.22 MB` |
| **`INTERACTIVE-2`** `35004c7` (R37) | `I8a` `diffDocsToDelta` / `I8c` / `I8b` / `I1b`/`I1`/`I2c` | `15.1→2.1` / `5.6→1.0 ms`; `768→201 μs` | **`1.94×–7.12×`** | `I6a` `1.15×`, `3/3` SHA |
| **`INTERACTIVE-1`** `df0ae40` (R36) | `I4a` remote key / `I2b`/`I2a`/`I7`/`I2c` undo-redo | `1,209→17.5` / `1,237→28.6` / `1,057→34.6 μs` | **`20.6×–69.1×`** | `R3b/R5a` `0.98×/1.12×` |
| **`RECONNECT-1+2`** `cd34b4b`+`fdfe473` (R34–35) | `doc1`/`doc2` headless & live reconnect, 8-peer V2 | `261→94` / `289→207` / `13.1→8.1 ms` | **`1.34×–2.78×`** | **`-17.9%` to `-63.0%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`2745751`)

| Metric | Upstream (`15b0a62`) | `9c4890d` (`INTERACTIVE-12`) | **`2745751` (`INTERACTIVE-13`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 11.75 ms` | **`19.38 / 23.50 ms`** | **`-54.9% / -55.6%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `156 / 203 ms` | **`218 / 266 ms`** | **`-39.4% / -29.1%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.34 / 13.68 MB` | **`13.19 / 13.42 MB`** | **`-77.1% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.83 / 8.82 MB` | **`8.82 / 8.82 MB`** | **`-44.7% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`2745751`)**: Native **353 / 353** (`NODE_ENV=development`) ✅ | `wire-compat-oracle` **72 / 72** (Suite `9bl` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R48 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-14`)**: Profiling `DiffRenderer` selective `acceptChanges`/`rejectChanges`, `diffDocsToDelta`, and remaining core read/sync/format hot paths (plus folding R48b's 2 optional test-strength notes).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
