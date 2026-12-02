# Yjs Hardening Lab — Milestone Brief (222 Commits | Audits R1–R43 CLEAN | `INTERACTIVE-8` Landed)

- **Updated**: 2026-12-02 23:01 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`222` commits through `60d0985`; `github` at `4b28c49` — `183` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..046` (`INTERACTIVE-1..7`, R36–R42) | **`D-047` (`INTERACTIVE-8` `60d0985`: `AttributionsRenderer` Full-State Render, Direct-Prelim `YNode#clone()`, & O(1) OOB `typeListGet`, Suite `9bg`, R43 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-8` (`60d0985`, Audit R43 APPROVE) — `AttributionsRenderer`, `clone()`, & `typeListGet`

*Strict same-machine 3-round interleaved A/B (`2f44ca4` → `60d0985`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact Delta/JSON SHA-256 across all 7 scenarios).*

| Scenario | Workload / Document Profile | p50 (`2f44ca4` → `60d0985`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **AR4 `doc2` 45k blame deep** | Real 45k-node / 728k-item (`42.8k` fmt) `toDeltaDeep` | `20,008.50 → 817.32 ms` | **`24.48×`** | **`21.39×`** | `21,574 → 1,037 ms` |
| **AR3 Rich-text time-travel+overlay** | 160k-char 6-author formatted `renderedContent` + blame | `19.27 → 6.86 ms` | **`2.81×`** | **`2.57×`** | `28.7 → 14.3 ms` |
| **AR2 Rich-text time-travel** | 160k-char 6-author formatted historical snapshot view | `5.40 → 2.14 ms` | **`2.53×`** | **`2.56×`** | `6.5 → 2.7 ms` |
| **CL1 Rich-text `clone()`** | 160k-char 12k-op formatted `YNode#clone()` | `1.53 → 0.62 ms` | **`2.45×`** | **`2.55×`** | `3.1 → 1.1 ms` |
| **AR1 Rich-text blame** | 160k-char 6-author formatted blame overlay `toDelta` | `20.12 → 9.45 ms` | **`2.13×`** | **`2.07×`** | `29.7 → 15.0 ms` |
| **CL2 `doc2` 45k root `clone()`** | Real 45k-node nested `YNode#clone()` | `212.50 → 204.15 ms` | **`1.04×`** | **`1.00×`** | `217.2 → 228.2 ms` |
| **GT1 `doc2` 5k random `get()`** | 5k random + OOB `YNode#get()` on 45k children | `72.36 → 72.58 ms` | **`1.00×`** | **`1.02×`** | `95.0 → 85.3 ms` |

- **`INTERACTIVE-8` Mechanics (`60d0985`)**: (a) `src/utils/ids.js` + `src/utils/Renderer.js` + `src/utils/renderer-helpers.js`: Internal single-range lookup helpers (`lookupIdSetCoverageInRanges`, `getSingleIdSetCoverage`, `lookupIdMapAttrsInRanges`, `getSingleIdMapAttrs`), `_isPlainAttributions` capability flag (`this.constructor === AttributionsRenderer`; `false` on `DiffRenderer` / `createOneShotDiffRenderer`), & allocation-free single-range `AttributionsRenderer#readContent`; (b) `src/ynode.js`: `extractIdSetMeta(idSet, needTotal = false)` O(1) `>16`-client bounds (eliminating a 20s O(N × |attributed|) cliff), dedicated full-state (`!retainInserts && !retainDeletes`) `toDeltaFullAttributions` pipeline (`AttributionsRenderCtx` 2-entry MRU + recursion-safe `mapPool`/`afPool`, zero-dict inline 0/1-key format tracking, lazy `FullAttrFmtState`, string & `<=4096` child coalescing, out-of-line `renderAttrMapFull` & `emitAttrItemFallback`), loop-based `createAttributionFromAttributionItems`, direct-prelim `YNode#clone()` via `buildDeltaFullPlain`, split bitmask `findMarker`, & O(1) OOB zero-wrapper `typeListGet`.
- **Audit R43 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 caught 1 real P0 (missing `!retainDeletes` guard in `YNode#toDelta`, fixed + Suite `9bg.1(e)`), 1 P2 (typed JSDoc cast in `AttributionsRenderCtx` + `_isPlainAttributions = false` on `createOneShotDiffRenderer`), and 1 empirically disproved P0 (confirmed `createAttributionFromAttributionItems` returns `undefined` iff `attrs == null` + locked down all 4 empty-list cases in `9bg.1(f)`). Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-7`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`60d0985`)

| Metric | Upstream (`15b0a62`) | `c185d58` (`INTERACTIVE-7`) | **`60d0985` (`INTERACTIVE-8`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 11.63 ms` | **`9.75 / 9.88 ms`** | **`-77.3% / -81.3%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `156 / 219 ms` | **`156 / 218 ms`** | **`-56.7% / -41.9%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.39 / 13.54 MB` | **`13.44 / 13.42 MB`** | **`-76.6% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.81 / 8.82 MB`** | **`-44.8% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`60d0985`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **67 / 67** (Suite `9bg` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R43 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-9`)**: Direct `diffInsertSetsFromStores` (accelerating `new DiffRenderer`, `diffDocsToDelta`, & `createContentIdsFromDocDiff`), V1/V2 inline `writeIdSet`/`readIdSet` (`encodeContentIds`/`decodeContentIds`/update DS), smaller-side `intersectSets` + sorted/coalesced `intersectMaps`/`diffIdMap`/`insertIntoIdMap`, and single-range `DiffRenderer#readContent`.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
