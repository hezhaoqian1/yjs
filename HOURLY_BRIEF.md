# Yjs Hardening Lab — Milestone Brief (202 Commits | Audits R1–R33 CLEAN | `TYPING-1+2` Landed)

- **Updated**: 2026-12-02 08:40 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`202` commits through `415869c`; `github` at `4b28c49` — `163` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC wave, R27) | `D-032` (`ENCODE-V2-FAST` `6fec7af`, R28) | `D-033` (`DIFF-STREAM-1` `43f9ee3`, R29) | `D-034` (`GC-MERGE-1` `e455750`, R30) | `D-035` (`MEM-ITEM-1` `3a205a8`, R31) | `D-036` (`TYPING-1` `029d319`, R32) | **`D-037` (`TYPING-2` `415869c`: Pooled Small-Tx V1/V2 Encoders, Zero-`Map` Single-Event Deep Dispatch, & Nested Single-Insert Ancestor Path, Suite `9aw`, R33 APPROVE 0/0/0)**

---

## 1. Latest Cut: `TYPING-2` (`415869c`, Audit R33 APPROVE) & Cumulative `TYPING-1+2` Before / After

*Strict same-machine 3-round interleaved A/B (median-of-3, Node v24.19.0 win32-x64, clean un-instrumented Pass 1 timing + Pass 2 `includeObjectsCollectedByMinorGC` nursery allocation). **`ALL_HASH_MATCH=true`** (100% bit-exact emitted V1/V2 updates & delta ops across all 9 scenarios).*

### 1a. Cumulative Typing Latency (`8c6fd37` → `415869c`, `TYPING-1` + `TYPING-2`)

| Scenario | Document / Listener Profile | Mean: Before → After | Speedup | p50: Before → After | p99: Before → After | Max: Before → After | Alloc / Keystroke |
|---|---|---:|---:|---:|---:|---:|---:|
| **S7 Nested `observeDeep`** | `doc2` 45k paras, mid `#22,500`, `root.observeDeep`+`UM`+`V2` | `6,756.8 → 24.8 μs` | **`271.95×`** | `6,710.3 → 21.7 μs` | `9,802.8 → 135.7 μs` (**`72.24×`**) | `15.27 → 0.33 ms` | `15.41 → 3.71 KB` (**`-75.9%`**) |
| **S8 Nested `on('delta')`** | `doc2` 45k paras, mid `#22,500`, `root.on('delta')`+`UM`+`V2` | `5,474.6 → 30.4 μs` | **`180.02×`** | `5,617.8 → 22.7 μs` | `8,327.4 → 136.7 μs` (**`60.92×`**) | `11.73 → 0.47 ms` | `15.89 → 4.19 KB` (**`-73.7%`**) |
| **S1 `doc1` Chapter `observe`+`UM`+`V2`** | `doc1` 6.23M doc, 84.5k fmt chapter w/ attrs | `32.8 → 13.5 μs` | **`2.44×`** | `19.8 → 9.1 μs` | `204.9 → 73.3 μs` (**`2.80×`**) | `1.00 → 0.67 ms` | `12.85 → 3.10 KB` (**`-75.9%`**) |
| **S2 Formatted `observe`+`V2`** | `perf112p` 259k fmt text, plain typing | `31.9 → 15.0 μs` | **`2.12×`** | `27.3 → 13.1 μs` | `151.6 → 73.6 μs` (**`2.06×`**) | `0.50 → 0.33 ms` | `9.65 → 2.45 KB` (**`-74.6%`**) |
| **S4 Formatted `on('delta')`+`UM`+`V2`** | `perf112p` 259k fmt text, plain typing | `40.5 → 21.4 μs` | **`1.89×`** | `31.7 → 13.0 μs` | `183.7 → 134.3 μs` (**`1.37×`**) | `1.11 → 0.67 ms` | `13.62 → 3.05 KB` (**`-77.6%`**) |
| **S3 Formatted `observe`+`UM`+`V1`** | `perf112p` 259k fmt text, plain typing | `26.6 → 17.6 μs` | **`1.51×`** | `20.5 → 14.3 μs` | `140.2 → 113.9 μs` (**`1.23×`**) | `2.10 → 0.33 ms` | `8.95 → 3.20 KB` (**`-64.3%`**) |
| **S6 Random Cursor-Jump Bursts** | `perf112p` 259k fmt text, 100 jumps × 20 ops (`V2`+`UM`) | `62.7 → 46.2 μs` | **`1.36×`** | `34.2 → 16.4 μs` | `p95: 128.5 → 97.2 μs` | — | `15.25 → 7.52 KB` (**`-50.7%`**) |
| **S5 Formatted Mixed + Backspace** | `perf112p` 259k fmt text, bold/italic + del/10 (`V1`+`UM`) | `35.4 → 29.1 μs` | **`1.22×`** | `25.8 → 17.5 μs` | — | `1.64 → 0.83 ms` | `9.55 → 4.85 KB` (**`-49.3%`**) |
| **S9 Bare CRDT Floor** | `perf112p` 259k fmt text, no obs/update/UM | `4.4 → 4.7 μs` | `0.94×` | — | — | — | `1.22 → 1.29 KB` |

### 1b. Incremental `TYPING-2` Delta Alone (`029d319` → `415869c`)

| Scenario | Mean (`029d319` → `415869c`) | Speedup | p50 (`029d319` → `415869c`) | Tail Highlight | Alloc / Keystroke |
|---|---:|---:|---:|---|---:|
| **S8 Nested `on('delta')`** | `71.8 → 25.5 μs` | **`2.82×`** | `52.3 → 21.7 μs` | max `1.10 → 0.38 ms` | `14.03 → 3.69 KB` (**`-73.7%`**) |
| **S7 Nested `observeDeep`** | `65.6 → 27.0 μs` | **`2.43×`** | `39.3 → 20.6 μs` | p99 `610.8 → 106.0 μs` (**`5.76×`**) | `14.62 → 3.97 KB` (**`-72.8%`**) |
| **S2 Formatted `observe`+`V2`** | `29.0 → 16.0 μs` | **`1.82×`** | `21.7 → 10.2 μs` | p99 `181.0 → 63.9 μs` (**`2.83×`**) | `6.47 → 2.50 KB` (**`-61.4%`**) |
| **S4 Formatted `on('delta')`+`UM`+`V2`** | `33.8 → 21.6 μs` | **`1.56×`** | `22.3 → 12.0 μs` | max `3.60 → 0.67 ms` | `7.67 → 3.10 KB` (**`-59.5%`**) |
| **S5 Formatted Mixed + Backspace** | `39.5 → 25.4 μs` | **`1.55×`** | `18.2 → 14.0 μs` | p99 `211.5 → 138.1 μs` (**`1.53×`**) | `5.30 → 4.81 KB` (`-9.2%`) |
| **S1 `doc1` Chapter `observe`+`UM`+`V2`** | `24.5 → 16.0 μs` | **`1.53×`** | `16.1 → 8.9 μs` | p99 `132.5 → 85.1 μs` (**`1.56×`**) | `7.17 → 3.06 KB` (**`-57.3%`**) |
| **S6 Random Cursor-Jump Bursts** | `67.8 → 49.2 μs` | **`1.38×`** | `29.6 → 17.3 μs` | — | `11.40 → 7.59 KB` (**`-33.4%`**) |
| **S3 Formatted `observe`+`UM`+`V1`** | `20.9 → 22.5 μs` *(1 OS spike)* | p50 **`1.32×`** | `16.2 → 12.3 μs` | — | `3.46 → 3.09 KB` (`-10.8%`) |

- **`TYPING-2` Mechanics (`415869c`)**: (a) internal 1-slot re-entrancy-safe small-tx `UpdateEncoderV1`/`FastUpdateEncoderV2` pool (`TX_POOL_MAX_BUF = 16384`, full 14-sub-encoder reset incl. `infoEncoder.s = null` & `parentInfoEncoder.s = null`, always released in `finally` strictly before `doc.emit`); (b) zero-`Map` single-event ancestor walk in `Transaction.js` (`_changedParentTypes === null && _singleCptEvent !== null`, preserving lazy `tr.changedParentTypes` & mid-walk `.delete()`), removing redundant `hasAncestorDeepOrDelta` eager materialization in `src/ynode.js`; (c) `findListItemIndex` + `YNode#_toDeltaSingleInsertNested` zero-`IdSet`/zero-`Map` ancestor deep delta path wired into `YEvent#getDelta`.
- **Audit R33 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: First-round clean **`VERDICT: APPROVE`** (**0 P0 / 0 P1 / 0 P2**) across re-entrancy, buffer isolation, `RleEncoder.s = null`, lone-surrogate non-fusion, lazy `changedParentTypes`, and multi-level formatted/unformatted nested parity (Suite `9aw`).

---

## 2. Consolidated Prior 4-Cut PR Wave (`pr-drafts/01..04`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory: Before → After | Memory Delta |
|---|---|---:|---:|---:|---:|
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `9ar`) | Stateful V2 full encode (`doc1` / `doc2` / `doc3`) | `282.2→138.8` / `291.2→158.6` / `250.9→133.8 ms` | **`1.84×–2.03×`** *(2.51× clean)* | Alloc: `28.0→7.6` / `40.0→8.6` / `53.1→6.7 MB` | **`-72.9%` to `-87.4%`** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `9as`) | Stateless `diffUpdateV2` `0%` (`doc1` / `doc2` / `doc3`) | `285.2→158.2` / `439.0→196.5` / `464.7→182.8 ms` | **`1.80×–2.54×`** *(3.09× cumul.)* | Alloc: `107→16.1` / `131→16.7` / `141→23.9 MB` | **`-83.1%` to `-87.3%`** |
| **`GC-MERGE-1`** `e455750` (R30, `9at`) | Bulk 50% del+GC (`doc1` / `doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | Alloc: `52.8→22.7` / `67.8→34.9 MB` | **`-57.0%` / `-48.5%`** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `9au`) | Loaded retained heap (`doc1` / `doc2` / `doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | `109.8→95.8` / `128.2→112.7` / `86.4→81.5 MB` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`415869c`)

| Metric | Upstream (`15b0a62`) | `029d319` (`TYPING-1`) | **`415869c` (`TYPING-2`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `23.50 / 27.38 ms` | **`15.63 / 19.50 ms`** | **`-63.7% / -63.1%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `—` | **`250 / 266 ms`** | **`-30.6% / -29.1%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `15.88 / 16.34 MB` | **`16.01 / 15.96 MB`** | **`-72.2% / -69.3%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.83 MB` | **`8.82 / 8.82 MB`** | **`-44.7% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`415869c`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **57 / 57** (Suite `9aw` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R33 **CLEAN** ✅.
- **Next Target (Profiling Now)**: Real user-felt interactive large-doc operations — (1) Undo/Redo & formatted `UndoManager` `recordStackItemFormatMeta` `byParent` O(N) scan (`8.2%` CPU seen in `S6`); (2) live remote collaborative sync bursts (`applyUpdateV2` w/ `observe`/`observeDeep`/`on('delta')`/`UndoManager`/50 remote `RelativePosition` cursors); (3) large-doc paste / `format()` / `toDelta()` / `DiffRenderer`.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
