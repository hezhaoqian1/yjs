# Yjs Hardening Lab — Milestone Brief (200 Commits | Audits R1–R32 CLEAN | `TYPING-1` Landed)

- **Updated**: 2026-12-02 07:58 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`200` commits through `029d319`; `github` at `4b28c49` — `161` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC 7-commit audit wave, R27 CLEAN) | `D-032` (`ENCODE-V2-FAST` `6fec7af`, R28) | `D-033` (`DIFF-STREAM-1` `43f9ee3`, R29) | `D-034` (`GC-MERGE-1` `e455750`, R30) | `D-035` (`MEM-ITEM-1` `3a205a8`, R31) | **`D-036` (`TYPING-1` `029d319`: O(1) Modified-Child Delta Fast-Start/Early-Exit, Formatted `_toDeltaSingleInsert`, & `UndoManager` Scalar Append, Suite `9av`, R32 APPROVE)**

---

## 1. Latest Cut: `TYPING-1` (`029d319`, Audit R32 APPROVE) — Large-Doc Typing Latency Before / After

*Strict same-machine 3-round interleaved A/B (`8c6fd37` → `TYPING-1`, median-of-3, Node v24.19.0 win32-x64, clean un-instrumented Pass 1 timing + Pass 2 `includeObjectsCollectedByMinorGC` nursery allocation). **`ALL_HASH_MATCH=true`** (100% bit-exact emitted V1/V2 updates & delta ops across all 9 scenarios).*

| Scenario | Document / Listener Profile | Mean: Before → After | Speedup | p50: Before → After | p99: Before → After | Max: Before → After | Alloc / Keystroke |
|---|---|---:|---:|---:|---:|---:|---:|
| **S7 Nested `observeDeep`** | `doc2` 45k paras, mid `#22,500`, `root.observeDeep`+`UM`+`V2` | `6,479.6 → 53.2 μs` | **`121.89×`** | `6,430.4 → 46.8 μs` | `10,906 → 162.8 μs` (**`67.0×`**) | `15.54 → 0.52 ms` | `15.59 → 14.33 KB` (`-8.1%`) |
| **S8 Nested `on('delta')`** | `doc2` 45k paras, mid `#22,500`, `root.on('delta')`+`UM`+`V2` | `5,719.3 → 45.7 μs` | **`125.21×`** | `5,737.0 → 31.9 μs` | `11,359 → 231.3 μs` (**`49.1×`**) | `15.70 → 0.83 ms` | `15.84 → 14.21 KB` (`-10.3%`) |
| **S3 Formatted `observe`+`UM`+`V1`** | `perf112p` 259k fmt text, plain typing | `32.8 → 16.5 μs` | **`1.99×`** | `19.2 → 12.8 μs` | `150.6 → 85.9 μs` (**`1.75×`**) | `5.53 → 0.32 ms` | `8.97 → 3.41 KB` (**`-62.0%`**) |
| **S1 `doc1` Chapter `observe`+`UM`+`V2`** | `doc1` 6.23M doc, 84.5k fmt chapter w/ attrs | `29.7 → 17.9 μs` | **`1.66×`** | `18.6 → 11.7 μs` | `150.5 → 94.0 μs` (**`1.60×`**) | `0.87 → 2.18 ms` | `12.68 → 6.98 KB` (**`-45.0%`**) |
| **S4 Formatted `on('delta')`+`UM`+`V2`** | `perf112p` 259k fmt text, plain typing | `43.9 → 27.5 μs` | **`1.60×`** | `35.3 → 22.0 μs` | `190.0 → 124.3 μs` (**`1.53×`**) | `1.11 → 0.45 ms` | `13.54 → 7.60 KB` (**`-43.9%`**) |
| **S2 Formatted `observe`+`V2`** | `perf112p` 259k fmt text, plain typing | `26.1 → 17.1 μs` | **`1.53×`** | `20.6 → 14.3 μs` | `108.4 → 75.1 μs` (**`1.44×`**) | `0.50 → 0.30 ms` | `9.80 → 6.50 KB` (**`-33.7%`**) |
| **S5 Formatted Mixed + Backspace** | `perf112p` 259k fmt text, bold/italic + del/10 (`V1`+`UM`) | `35.6 → 26.2 μs` | **`1.36×`** | `26.8 → 17.8 μs` | `159.4 → 111.0 μs` (**`1.44×`**) | `0.60 → 0.50 ms` | `9.62 → 5.19 KB` (**`-46.1%`**) |
| **S6 Random Cursor-Jump Bursts** | `perf112p` 259k fmt text, 100 jumps × 20 ops (`V2`+`UM`) | `67.1 → 58.7 μs` | **`1.14×`** | `34.0 → 27.1 μs` | `426.0 → 438.1 μs` (`0.97×`) | `4.32 → 4.07 ms` | `15.25 → 11.43 KB` (**`-25.0%`**) |
| **S9 Bare CRDT Floor** | `perf112p` 259k fmt text, no obs/update/UM | `4.4 → 4.7 μs` | `0.94×` | `4.1 → 3.4 μs` | `20.4 → 31.7 μs` | `0.16 → 0.28 ms` | `1.29 → 1.26 KB` (`-2.5%`) |

- **Mechanics (`029d319`)**: (a) `collectModifiedChildren` + extended `findChangeRenderStart` + `seedSearchMarkerInternal` + `remainingModifiedChildren` early-exit in `renderUnformattedChildren`/`renderFormattedChildren` (eliminates 45k-sibling `O(N)` walk on every nested keystroke); (b) formatted-doc `_toDeltaSingleInsert` (`!tr._hasFormatChange`, independent `dHasFormats` vs COW `usingCurrentFormats`) keeping `tr._insertSet === null && tr._changed === null` (restores `writeSingleRangeStructs` + `UndoManager` O(1) append); (c) `UndoManager` single-range scalar append even when `txInsSet !== null` + zero-materialization `recordStackItemFormatMeta`.
- **Audit R32 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Caught a real **P0-1** in `_toDeltaSingleInsert` (`usingCurrentFormats` conflating COW aliasing with `d.usedFormats !== null` across multi-insert cross-`ContentFormat` tx) + 2 P2s (`collectModifiedChildren` `catch` cleanup & Suite `9av` regression tests) — all 3 fixed, re-validated, and re-verified **`VERDICT: APPROVE`**.

---

## 2. Consolidated Prior 4-Cut PR Wave (`pr-drafts/01..04`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory: Before → After | Memory Delta |
|---|---|---:|---:|---:|---:|
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `9ar`) | Stateful V2 full encode (`doc1` / `doc2` / `doc3`) | `282.2→138.8` / `291.2→158.6` / `250.9→133.8 ms` | **`1.84×–2.03×`** *(2.51× clean)* | Alloc: `28.0→7.6` / `40.0→8.6` / `53.1→6.7 MB` | **`-72.9%` to `-87.4%`** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `9as`) | Stateless `diffUpdateV2` `0%` (`doc1` / `doc2` / `doc3`) | `285.2→158.2` / `439.0→196.5` / `464.7→182.8 ms` | **`1.80×–2.54×`** *(3.09× cumul.)* | Alloc: `107→16.1` / `131→16.7` / `141→23.9 MB` | **`-83.1%` to `-87.3%`** |
| **`GC-MERGE-1`** `e455750` (R30, `9at`) | Bulk 50% del+GC (`doc1` / `doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | Alloc: `52.8→22.7` / `67.8→34.9 MB` | **`-57.0%` / `-48.5%`** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `9au`) | Loaded retained heap (`doc1` / `doc2` / `doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | `109.8→95.8` / `128.2→112.7` / `86.4→81.5 MB` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`029d319`)

| Metric | Upstream (`15b0a62`) | `3a205a8` (`MEM-ITEM-1`) | **`029d319` (`TYPING-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 11.63 ms` | **`23.50 / 27.38 ms`** *(11.6/13.8 idle)* | **`-45.4% / -48.2%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `15.88 / 15.95 MB` | **`15.88 / 16.34 MB`** | **`-72.4% / -68.5%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.83 / 8.77 MB` | **`8.82 / 8.83 MB`** | **`-44.7% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`029d319`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **56 / 56** (Suite `9av` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R32 **CLEAN** ✅.
- **Next Queued Cut (`TYPING-2`)**: Pooled re-entrancy-safe small-tx `UpdateEncoderV2`/`V1` (`~4.5–5.5 KB/op` remaining on `S1`/`S2`/`S4`/`S7`/`S8`) + zero-`Map` single-type `observeDeep`/`'delta'` dispatch in `Transaction.js`.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
