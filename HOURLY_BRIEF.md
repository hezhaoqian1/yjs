# Yjs Hardening Lab — Milestone Brief (220 Commits | Audits R1–R42 CLEAN | `INTERACTIVE-7` Landed)

- **Updated**: 2026-12-02 21:12 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`220` commits through `c185d58`; `github` at `4b28c49` — `181` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..045` (`INTERACTIVE-1..6`, R36–R41) | **`D-046` (`INTERACTIVE-7` `c185d58`: Zero-`Item` V1/V2 Streaming `intersectUpdateWithContentIds` & `IdMap`/`ContentMap` Acceleration, Suite `9bf`, R42 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-7` (`c185d58`, Audit R42 APPROVE) — Streaming Snapshot Intersect & `IdMap`/`ContentMap`

*Strict same-machine 3-round interleaved A/B (`c801916` → `c185d58`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact V1/V2 wire & `ContentMap`/`IdSet` SHA-256 across all 8 scenarios).*

| Scenario | Workload / Document Profile | p50 (`c801916` → `c185d58`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **IM3 `AttributionsRenderer` ctor** | 40k-range multi-author `ContentMap` (`mergeIdMaps`+`IdSet`) | `16.53 → 3.22 ms` | **`5.14×`** | **`4.70×`** | `21.3 → 5.8 ms` |
| **IM2 `decodeContentMap`** | 40k-range multi-author `ContentMap` decode + `getIds()` | `3.90 → 1.51 ms` | **`2.59×`** | **`2.41×`** | `8.0 → 5.1 ms` |
| **IX1 `doc1` V2 intersect (50%)** | `13.5 MB` V2 `intersectUpdateWithContentIdsV2` (50% straddle) | `173.37 → 76.14 ms` | **`2.28×`** | **`2.02×`** | `184.4 → 123.9 ms` |
| **IX2 `doc1` V2 intersect (sparse)** | `13.5 MB` V2 selective client/range extraction | `119.33 → 52.39 ms` | **`2.28×`** | **`2.24×`** | `158.6 → 83.6 ms` |
| **IX4 `doc2` V2 visible snapshot** | `13.3 MB` 45k-node V2 `inserts \ deletes` snapshot | `335.84 → 158.80 ms` | **`2.11×`** | **`1.98×`** | `423.0 → 212.4 ms` |
| **IX3 `doc1` V1 intersect (50%)** | `17.6 MB` V1 `intersectUpdateWithContentIds` (50% straddle) | `162.01 → 84.05 ms` | **`1.93×`** | **`1.77×`** | `185.2 → 123.6 ms` |
| **IM4 `ContentMap` ↔ `ContentIds`** | `doc2` visible `ContentIds` roundtrip conversion | `3.62 → 2.66 ms` | **`1.36×`** | **`1.12×`** | `15.2 → 13.9 ms` |
| **IM1 `encodeContentMap`** | 40k-range multi-author `ContentMap` encode | `3.61 → 3.20 ms` | **`1.13×`** | **`1.12×`** | `7.5 → 6.4 ms` |

- **`INTERACTIVE-7` Mechanics (`c185d58`)**: (a) `src/utils/updates.js`: TurboFan-split zero-`Item` V1/V2 streaming intersection (`skipClientStructsV1/V2`, `intersectClientV1/V2` reading `strLenDec` ahead on the 85%+ `(info & 192) !== 0 && ref === 4` fast path, out-of-line `intersectGeneralStructV1/V2`, `streamFixedItemV2ToV2`, `copyV2StringLenToV2`, `copyV2SavedStringToV2`, `emitStructIntersections`, `_rawStrMode`/`_rawStrAscii`, `enableV2KeyDiscard`, `validateRemainingRawUtf8`, exact V2 RLE DoS budget, & custom-subclass fallback); (b) `src/utils/ids.js`: O(|a|+|b|) linear two-pointer `mergeSortedAttrRangesMapped` + `singleAttrArrCache` in `mergeIdMaps` (eliminating O(N²) `Array#splice` in `AttributionsRenderer` construction), `Set`-backed `>16`-attr DoS guards in `idmapAttrsEqual` & `idmapAttrRangeJoin`, frozen `EMPTY_ATTRS`, linear contiguous-collapse `createIdSetFromIdMap`, V2-inline `writeIdMap`/`readIdMap` (monotonic `sorted = true` detection & `dsCurrVal` sync), & cached `diffIdMap`/`filterIdMap`.
- **Audit R42 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 cleared **all of `src/utils/updates.js` (0 P0 / 0 P1 / 0 P2)** and caught 2 P1s (`>16`-attr `Set` DoS guard in `idmapAttrsEqual`/`idmapAttrRangeJoin`, `Object.freeze(EMPTY_ATTRS)`) + 2 P2s (`>=256B` `_rawStrMode`/`validateRemainingRawUtf8` & `>=4096B` `largeHint` non-vacuity in Suite `9bf`, `PACKED_ELEMENTS` arrays). All fixed & re-verified → Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-6`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`c185d58`)

| Metric | Upstream (`15b0a62`) | `50cffd7` (`INTERACTIVE-6`) | **`c185d58` (`INTERACTIVE-7`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.88 / 9.88 ms` | **`9.75 / 11.63 ms`** | **`-77.3% / -78.0%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `141 / 204 ms` | **`156 / 219 ms`** | **`-56.7% / -41.6%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.66 / 13.46 MB` | **`13.39 / 13.54 MB`** | **`-76.7% / -73.9%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.81 MB` | **`8.82 / 8.82 MB`** | **`-44.8% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`c185d58`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **66 / 66** (Suite `9bf` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R42 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-8`)**: `AttributionsRenderer` blame/time-travel rendering acceleration (zero-alloc single-range `IdMap`/`IdSet` lookups, attribution object memoization, consecutive same-format/attribution string coalescing), single-pass `YNode#clone()` (eliminating double deep-delta copy), and zero-wrapper `typeListGet` (`YNode#get`).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
