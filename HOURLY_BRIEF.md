# Yjs Hardening Lab — Milestone Brief (224 Commits | Audits R1–R44 CLEAN | `INTERACTIVE-9` Landed)

- **Updated**: 2026-12-02 23:50 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`224` commits through `31b16fb`; `github` at `4b28c49` — `185` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..047` (`INTERACTIVE-1..8`, R36–R43) | **`D-048` (`INTERACTIVE-9` `31b16fb`: Store-Diff Shift Probe & Direct Insert Diff, Sorted/Canonical `IdMap` Algebra, `DiffRenderer#readContent` Fast Path, & `modeZeroCovZero`, Suite `9bh`, R44 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-9` (`31b16fb`, Audit R44 APPROVE) — Store Diffs, `IdMap` Algebra, & `DiffRenderer`

*Strict same-machine 3-round interleaved A/B (`ef67443` → `31b16fb`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact Delta/Wire SHA-256 across all workloads).*

| Scenario | Workload / Document Profile | p50 (`ef67443` → `31b16fb`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **S1b `intersectSets` 2k vs 3** | Asymmetric 2,000-client vs 3-client `IdSet` intersection | `59.00 → 1.40 μs` | **`42.14×`** | **`22.52×`** | `90.5 → 27.7 μs` |
| **S2 `intersectMaps` + `getIds`** | 40k-range 6-author `IdMap ∩ IdMap` + sorted read | `19.42 → 4.43 ms` | **`4.38×`** | **`3.56×`** | `28.5 → 11.5 ms` |
| **S4 `insertIntoIdMap` + `getIds`** | 40k-range 6-author `IdMap` insert + sorted read | `6.93 → 3.36 ms` | **`2.06×`** | **`1.76×`** | `12.8 → 8.7 ms` |
| **S1 `intersectSets` `doc2` vs 3** | 12-client 40k-range `doc2` vs 3-client `IdSet` | `2.30 → 1.20 μs` | **`1.92×`** | **`1.48×`** | `28.1 → 24.7 μs` |
| **D2 `doc2` 45k `diffDocsToDelta`** | Real 45k-node / 791k-struct doc diff → Delta | `24.75 → 14.29 ms` | **`1.73×`** | **`1.65×`** | `35.6 → 21.6 ms` |
| **S3 `diffIdMap` + `getIds`** | 40k-range 6-author `IdMap \ IdMap` + sorted read | `6.70 → 4.18 ms` | **`1.60×`** | **`1.87×`** | `18.2 → 6.8 ms` |
| **D3 `doc2` `ContentIds` diff** | Real 45k-node `createContentIdsFromDocDiff` | `9.90 → 7.22 ms` | **`1.37×`** | **`1.52×`** | `19.2 → 8.7 ms` |
| **D1 `doc2` `DiffRenderer` ctor** | Real 45k-node `new DiffRenderer(prev, next)` | `10.58 → 8.86 ms` | **`1.19×`** | **`1.15×`** | `13.1 → 16.6 ms` |
| **DR1 Rich-text `DiffRenderer`** | 4k-seg rich-text + 1.5k suggestions `toDelta` | `5.44 → 5.36 ms` | **`1.01×`** | **`1.01×`** | `6.5 → 6.8 ms` |

- **`INTERACTIVE-9` Mechanics (`31b16fb`)**: (a) `src/utils/ids.js`: Hoisted `diffClientDeleteSets` with O(1) aligned-shift probe (`cand = i - shift`, `cand >= pi && cand < pLen`, post-run `shift = i + 1 - pi`); added `@private` `diffInsertSetsFromStores` & `diffIdSetWithStructStoreInserts` (zero-alloc skip-free fast paths + exact `diffSortedIdRanges` `Skip` subtraction); smaller-side client iteration + `aHasAttrs`/`bHasAttrs` guard + 1-attr/join caches + `pushAttrSeg` + `sorted = true` in `_intersectSets`; single-pass lazy-interning `diffAttrRangesMapped` + immutable canonical `AttrRange` reuse via `pushAttrSegOrReuse` (`diffIdMap = _diffSet`); strictly-appending `sorted = true` + `EMPTY_ATTRS` in `insertIntoIdMap` (empirical note: speculative `writeIdSet`/`readIdSet` rewrite regressed 2-byte varUint branches `0.81×–0.94×` and was cleanly reverted); (b) `src/utils/Renderer.js`, `src/utils/delta-helpers.js`, `src/utils/meta.js`: Wired `diffInsertSetsFromStores` & `diffIdSetWithStructStoreInserts` (removing eager `_nextDocInserts`/`_prevDocInserts` in `DiffRenderer`) and added single-range `getSingleIdMapAttrs` fast path in `DiffRenderer#readContent`; (c) `src/ynode.js`: Added `modeZeroCovZero = plainRendererFast && _itemsSubsetOfAttributed` skipping redundant `itemCoverage` calls in `renderFormattedChildren` on `mode === 0` items.
- **Audit R44 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Single-round **`VERDICT: APPROVE` (0 P0 / 0 P1 / 0 P2)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-8`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`31b16fb`)

| Metric | Upstream (`15b0a62`) | `60d0985` (`INTERACTIVE-8`) | **`31b16fb` (`INTERACTIVE-9`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 9.88 ms` | **`13.63 / 13.63 ms`** | **`-68.3% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `156 / 218 ms` | **`172 / 203 ms`** | **`-52.2% / -45.9%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.44 / 13.42 MB` | **`13.34 / 13.26 MB`** | **`-76.8% / -74.5%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.81 / 8.82 MB` | **`8.82 / 8.81 MB`** | **`-44.7% / -45.2%`** | PASS |

- **All Verification Gates 100% GREEN (`31b16fb`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **68 / 68** (Suite `9bh` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R44 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-10`)**: Batched single-walk cursor & ancestor-path resolution in `createDeltaPositionsFromRelativePositions` (`src/utils/position-helpers.js`), eliminating duplicate `followRedone`, repeated `preparePlainRendererCursorContext` rebuilds, and O(M × N) per-mark walks across large nested docs and `AttributionsRenderer`/`DiffRenderer` views.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
