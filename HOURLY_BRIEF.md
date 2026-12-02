# Yjs Hardening Lab — Milestone Brief (226 Commits | Audits R1–R45 CLEAN | `INTERACTIVE-10` Landed)

- **Updated**: 2026-12-03 00:24 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`226` commits through `ec9eb0e`; `github` at `4b28c49` — `187` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..048` (`INTERACTIVE-1..9`, R36–R44) | **`D-049` (`INTERACTIVE-10` `ec9eb0e`: Batched Single-Walk Cursor/Ancestor-Path Resolution & Bounded `preparePlainRendererCursorContext`, Suite `9bi`, R45 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-10` (`ec9eb0e`, Audit R45 APPROVE) — Batched Position & Cursor Resolution

*Strict same-machine 3-round interleaved A/B (`58d5eed` → `ec9eb0e`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact DeltaPosition/RelativePosition SHA-256 across all 8 workloads).*

| Scenario | Workload / Document Profile | p50 (`58d5eed` → `ec9eb0e`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **P3 `doc2` 45k 500 marks `AttrR`** | 500 marks across 45k-node `doc2` (`AttributionsRenderer`) | `14,108.78 → 10.78 ms` | **`1,308.72×`** | **`1,343.49×`** | `14,109 → 10.8 ms` |
| **P6 Rich-text 500 marks `AttrR`** | 160k-char 6-author time-travel `rpos → deltaPos` | `407.29 → 1.81 ms` | **`224.93×`** | **`210.57×`** | `441.1 → 2.8 ms` |
| **P5 Rich-text 500 marks `DiffR`** | 160k-char + 200 suggestions `rpos → deltaPos` | `124.64 → 0.87 ms` | **`143.46×`** | **`135.33×`** | `141.8 → 1.2 ms` |
| **P7 Rich-text 500 fwd `AttrR`** | 160k-char 6-author forward `deltaPos → rpos` | `3.17 → 0.73 ms` | **`4.33×`** | **`3.36×`** | `4.3 → 1.6 ms` |
| **P4 Rich-text 500 marks plain** | 160k-char formatted `rpos → deltaPos` (`renderer=null`) | `2.19 → 1.14 ms` | **`1.92×`** | **`2.93×`** | `5.8 → 1.4 ms` |
| **P2 `doc2` 45k 500 marks `DiffR`** | 500 marks across 45k-node `doc2` (`DiffRenderer`) | `13.02 → 8.04 ms` | **`1.62×`** | **`1.60×`** | `19.4 → 9.7 ms` |
| **P1 `doc2` 45k 500 marks plain** | 500 marks across 45k-node `doc2` (`renderer=null`) | `8.98 → 7.32 ms` | **`1.23×`** | **`1.20×`** | `10.1 → 10.1 ms` |
| **P8 `doc2` 45k 1 mark plain** | Single-cursor guard (`rposs.length === 1`) | `3.20 → 2.60 μs` | **`1.23×`** | **`0.91×`** | `94.2 → 68.9 μs` |

- **`INTERACTIVE-10` Mechanics (`ec9eb0e`)**: (a) `src/utils/ids.js`: Added internal `@private` `coveredLengthInRanges` (NOT exported from `src/index.js`) and widened `findRangeStartInIdRanges` JSDoc; (b) `src/utils/RelativePosition.js`: Bounded `preparePlainRendererCursorContext` with two-step `totalRanges > 128` pre-check + strict `scannedStructs > 2048` cap (eliminating a 17.5 ms × N = 14s O(N × |store|) cliff on wide deleted ranges) and extracted `@private` `resolveItemWithinOffset` & `resolveItemLeftRenderedLen`; (c) `src/utils/position-helpers.js`: Added zero-Map `n === 1` fast path (`resolveSingleDeltaPosition`) and unified batched `createDeltaPositionsFromRelativePositions` resolving both leaf cursors and shared ancestor path indices in a single walk per node (`Item | Set<Item>` `batchItemSets`, 1-entry client-range cached `_isPlainAttributions`/`_plainUnattributed` walks with `hasOwn` monkey-patch guards), plus 1-client-cached `_isPlainAttributions` `getStepLen` in `createRelativePositionsFromDeltaPositions`.
- **Audit R45 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Single-round **`VERDICT: APPROVE` (0 P0 / 0 P1 / 0 P2)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-9`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-9`** `31b16fb` (R44) | `S1b` `intersectSets` / `S2` `intersectMaps` / `S4` / `D2` `diffDocsToDelta` | `59→1.4 μs`; `19.4→4.4` / `24.8→14.3 ms` | **`1.19×–42.14×`** | `v1/v2.alloc 13.34 MB` |
| **`INTERACTIVE-8`** `60d0985` (R43) | `AR4` `doc2` 45k blame / `AR1..3` / `CL1` `clone()` | `20,009→817` / `19.3→6.9` / `1.53→0.62 ms` | **`2.13×–24.48×`** | `v1/v2.alloc 13.44 MB` |
| **`INTERACTIVE-7`** `c185d58` (R42) | `AttributionsRenderer` ctor / `decodeContentMap` / `doc1/doc2` intersect | `16.5→3.2` / `3.9→1.5` / `336→159 ms` | **`1.13×–5.14×`** | `v1/v2.alloc 13.39 MB` |
| **`INTERACTIVE-6`** `50cffd7` (R41) | `setAttr`/`deleteAttr` / `ContentIds` / `doc2` `toJSON` | `23.0→10.7 μs`; `1,838→880 μs`; `77.2→73.4 ms` | **`1.05×–2.15×`** | `v1/v2.encode 9.88 ms` |
| **`INTERACTIVE-5`** `99f3160` (R40) | `DR1/DR2` accept/rejectAll / `DR4` / `N2` fmt `toArray` / `N4..5` | `42.97→0.43` / `32.79→0.45 ms`; `6.46→2.76 ms` | **`1.27×–100.68×`** | `v1/v2.alloc 13.33 MB` |
| **`INTERACTIVE-4`** `40bbd51` (R39) | `P2` `doc2` slice / `P8` EOF / `P1` deltaPos / `P3..P7` cursors | `2,709→3.6` / `2,124→3.6` / `2,331→4.4 μs` | **`16.8×–752.5×`** | `v1/v2.heap 8.77 MB` |
| **`INTERACTIVE-3`** `b9a8a1e` (R38) | `I8d` dels typing / `I8c` `DiffRenderer` / `I6c`/`I6b` | `4,631→160` / `836→42.8 μs`; `7.8→5.8 ms` | **`1.09×–28.91×`** *(I8c `131×`)* | `v1.alloc 13.22 MB` |
| **`INTERACTIVE-2`** `35004c7` (R37) | `I8a` `diffDocsToDelta` / `I8c` / `I8b` / `I1b`/`I1`/`I2c` | `15.1→2.1` / `5.6→1.0 ms`; `768→201 μs` | **`1.94×–7.12×`** | `I6a` `1.15×`, `3/3` SHA |
| **`INTERACTIVE-1`** `df0ae40` (R36) | `I4a` remote key / `I2b`/`I2a`/`I7`/`I2c` undo-redo | `1,209→17.5` / `1,237→28.6` / `1,057→34.6 μs` | **`20.6×–69.1×`** | `R3b/R5a` `0.98×/1.12×` |
| **`RECONNECT-2`** `fdfe473` (R35) | `R5b` 8-peer V2 / `R3c`/`R5a`/`R1b` live reconnect | `13.1→8.1` / `56.7→39.6` / `129→92.7` / `289→207 ms` | **`1.39×–1.63×`** *(cum. `2.14×–2.19×`)* | **`-63.0%` (`R5b`) / `-17.9%` (`R4c`)** |
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`ec9eb0e`)

| Metric | Upstream (`15b0a62`) | `31b16fb` (`INTERACTIVE-9`) | **`ec9eb0e` (`INTERACTIVE-10`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 13.63 ms` | **`17.63 / 19.50 ms`** | **`-59.0% / -63.1%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `172 / 203 ms` | **`173 / 219 ms`** | **`-51.9% / -41.6%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.34 / 13.26 MB` | **`13.51 / 13.27 MB`** | **`-76.5% / -74.5%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.81 MB` | **`8.75 / 8.82 MB`** | **`-45.2% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`ec9eb0e`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **69 / 69** (Suite `9bi` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R45 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-11`)**: Full-state `DiffRenderer` `toDelta`/`toDeltaDeep` fast path (`src/ynode.js`, suggestion-mode initial load counterpart to `INTERACTIVE-8`) & `YNode#applyDelta` bulk/nested delta ingestion.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
