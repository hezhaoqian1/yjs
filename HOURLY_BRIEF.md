# Yjs Hardening Lab — Milestone Brief (195 Commits | Audits R1–R30 CLEAN | Today's 3-Cut PR Table)

- **Updated**: 2026-12-02 05:40 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`195` commits through `e455750` + docs; `github` at `4b28c49` — `156` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC 7-commit audit wave, R27 CLEAN) | `D-032` (`ENCODE-V2-FAST` `6fec7af`, R28 APPROVE) | `D-033` (`DIFF-STREAM-1` `43f9ee3`, R29 APPROVE) | **`D-034` (`GC-MERGE-1` `e455750`: Deferred `BIT11` GC Coalescing + Zero-Closure Delete/GC + `IdRanges` Flat Introsort & K-Way Tournament `mergeIdSets`, Suite `9at`, R30 APPROVE)**

---

## 1. Upstream PR-Ready Consolidated Before / After Table (Today's 3 Cuts)

*All numbers from strict same-machine interleaved A/B or 3-way A/B/C runs on Node v24.19.0 (win32-x64), median-of-3, across tens-of-MB fixtures (`doc1`: 16.8/12.9 MB 713k structs; `doc2`: 16.8/12.7 MB 45k YNodes; `doc3`: 30.7/29.7 MB CJK+JSON) and 400k–800k DeleteSet stress suites. **100% V1/V2 & DeleteSet SHA-256 bit-exact across every cut.** Memory = V8 `HeapProfiler` total transient allocation (4 KiB sampling, incl. Minor/Major GC'd objects).*

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Transient Alloc: Before → After | Alloc Delta |
|---|---|---:|---:|---:|---:|
| **`ENCODE-V2-FAST`** `6fec7af` (R28 APPROVE, Suite `9ar`) | Stateful V2 full encode (`doc1` / `doc2` / `doc3`) | `282.2→138.8` / `291.2→158.6` / `250.9→133.8 ms` | **`1.84×–2.03×`** *(2.51× clean paired)* | `28.0→7.6` / `40.0→8.6` / `53.1→6.7 MB` | **`-72.9%` to `-87.4%`** |
| **`ENCODE-V2-FAST`** `6fec7af` | Stateful V2 95% reconnect (`doc1` / `doc2` / `doc3`) | `75.5→35.5` / `71.6→40.6` / `83.3→64.0 ms` | **`1.30×–2.13×`** | `5.6→4.5` / `3.8→2.3` / `14.5→8.7 MB` | **`-19.6%` to `-40.0%`** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29 APPROVE, Suite `9as`) | Stateless `diffUpdateV2` `0%` (`doc1` / `doc2` / `doc3`) | `285.2→158.2` / `439.0→196.5` / `464.7→182.8 ms` *(vs `6b75ca3`: `489/552/507 ms`)* | **`1.80×–2.54×`** *(cumul. **`2.77×–3.09×`**)* | `107.2→16.1` / `131.2→16.7` / `141.3→23.9 MB` *(vs `6b75ca3`: `127/162/185 MB`)* | **`-83.1%` to `-87.3%`** *(cumul. **`-87.1%` to `-89.7%`**)* |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdateV2` `50%` (`doc1` / `doc2` / `doc3`) | `244.0→160.5` / `257.8→223.1` / `334.1→180.3 ms` | **`1.16×–1.85×`** *(cumul. **`1.69×–2.09×`**)* | `53.9→11.6` / `69.7→12.3` / `82.9→21.6 MB` | **`-73.9%` to `-82.4%`** *(cumul. **`-79.7%` to `-85.6%`**)* |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdateV2` `95%` (`doc1` / `doc2` / `doc3`) | `139.5→108.0` / `224.9→141.7` / `197.4→149.7 ms` | **`1.29×–1.59×`** *(cumul. **`1.42×–1.55×`**)* | `14.8→11.4` / `10.5→6.7` / `31.6→18.1 MB` | **`-23.0%` to `-42.7%`** *(cumul. **`-25.0%` to `-52.8%`**)* |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdate` V1 `0%` (`doc1` / `doc2` / `doc3`) | `231.7→131.4` / `446.9→222.7` / `366.7→188.6 ms` | **`1.76×–2.01×`** *(cumul. **`1.60×–2.24×`**)* | `104.0→15.0` / `128.5→16.6` / `87.4→32.7 MB` *(vs `6b75ca3`)* | **`-62.6%` to `-87.1%`** |
| **`GC-MERGE-1`** `e455750` (R30 APPROVE, Suite `9at`) | Bulk 50% delete + GC (`doc1_del50` / cleanup) | `242.2→158.6 ms` *(cleanup `185.9→110.6 ms`)* | **`1.53×`** *(cleanup **`1.68×`**)* | `52.8 → 22.7 MB` | **`-57.0%`** |
| **`GC-MERGE-1`** `e455750` | Bulk 50% subtree delete + GC (`doc2_del50` / cleanup) | `443.9→235.3 ms` *(cleanup `361.8→158.7 ms`)* | **`1.89×`** *(cleanup **`2.28×`**)* | `67.8 → 34.9 MB` | **`-48.5%`** |
| **`GC-MERGE-1`** `e455750` | Bulk 50% delete + custom `gcFilter` (`doc2_del50_filter`) | `482.1→309.5 ms` *(cleanup `363.2→215.6 ms`)* | **`1.56×`** *(cleanup **`1.68×`**)* | *(custom filter protected scan)* | — |
| **`GC-MERGE-1`** `e455750` | `UndoManager#clear()` nested subtrees (`undoClear_subtrees`) | `7.5 → 6.7 ms` | **`1.12×`** | `3.4 → 2.1 MB` | **`-38.2%`** |
| **`GC-MERGE-1`** `e455750` | `mergeIdSets` 800k ranges, 40×20k (`mergeIdSets_800k`) | `151.7 → 25.0 ms` | **`6.08×`** | `39.7 → 43.0 MB` *(flat tournament scratch)* | `+8.3%` |
| **`GC-MERGE-1`** `e455750` | `diffIdSet` + `intersectSets` 400k (`diffIntersect_400k`) | `36.0 → 21.2 ms` | **`1.70×`** | `49.6 → 36.6 MB` | **`-26.2%`** |
| **`GC-MERGE-1`** `e455750` | Heavy-delete `mergeUpdatesV2` (`heavyDel_mergeV2`) | `6.5 → 5.5 ms` | **`1.18×`** | `4.1 → 3.0 MB` | **`-26.8%`** |

### Key Mechanism Summary for PR Descriptions
- **`ENCODE-V2-FAST` (`6fec7af`)**: Single-pass `Utf8ByteStream` + `createFastUpdateEncoderV2(largeHint)` (with `1A-P1-3` surrogate safety), split-cold inlined V2 sub-encoders, monomorphic `writeFullClientStructsV2`/`writeStructV2Fast`, fast `writeDeleteSetFromStructStore`. Public `new UpdateEncoderV2()` keeps full `stringEncoder` observability + Node `Buffer` SIMD.
- **`DIFF-STREAM-1` (`43f9ee3`)**: Zero-`Item` V1→V1 & V2→V2 Phase 2 streaming (`streamStructV1ToV1`, split per-client `streamClientStructsV2` + out-of-line `emitStraddleItemV2`), raw-UTF-8 + 8-byte unrolled `_rawStrAscii` fast path, unread-tail RFC 3629 validation, split-cold RLE refills (`1/2/3B` signed varInt).
- **`GC-MERGE-1` (`e455750`)**: Deferred `BIT11` (`gcPending`) GC coalescing in `tryGcDeleteSet`/`ContentType#gc`/`mergeStructsFrom`/`tryMerge`/`flushGcMergeRanges` (zero per-item `findIndexSS` & zero ~400k throwaway `GC` allocs; `tryGc` `try...finally` flush guarantees 0 `BIT11` leaks on throwing `gcFilter`); zero-closure iterative `ContentType#delete`/`gc`/`hasProtectedDescendant` with `defaultGcFilter` fast path; `IdRanges#_pending` in-place flat-pair introsort spill (`>=16` unsorted) + backward coalescing; bottom-up flat pairwise tournament `mergeIdSets` (`K>=3`) + `mergeTwoSortedIdRanges` (`K=2`); zero-trash `_diffSet`/`_intersectSets` (`instanceof IdRanges && !_hasAttrs` safe). Audit R30 caught 2 real edge-case P1s (`tryGc` throw flush & `_diffSet` `AttrRanges`-in-`IdSet` check) + 2 P2s — all fixed, regression-tested in Suite `9at`, and re-verified **`VERDICT: APPROVE`**.

---

## 2. Quiet `perf-gate.js` Progression (vs Upstream `15b0a62`) & Quality Gates

| Metric | Upstream (`15b0a62`) | `6fec7af` (`ENCODE-V2`) | `43f9ee3` (`DIFF-STREAM`) | **`e455750` (`GC-MERGE-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 9.88 ms` | `13.75 / 13.75 ms` | **`13.63 / 13.63 ms`** | **`-68.3% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `204.0 / 192.0 ms` | `204.0 / 187.0 ms` | **`140.0 / 203.0 ms`** | **`-61.1% / -45.9%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.36 / 16.22 MB` | `16.38 / 16.28 MB` | **`16.35 / 16.53 MB`** | **`-71.6% / -68.2%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `10.11 / 10.11 MB` | `10.11 / 10.11 MB` | **`10.11 / 10.11 MB`** | **`-36.7% / -37.1%`** | PASS |

- **All Verification Gates 100% GREEN (`e455750`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **54 / 54** (Suite `9at` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R30 **CLEAN** ✅.

---

## 3. Data-Backed Next Direction: Retained Heap Snapshot (`doc1`/`doc2`/`doc3`, Single Loaded `Doc({ gc: true })`)

| Fixture (Retained Heap) | #1 Retainer (`object:Item`, `120.0 B/Item`) | #2 (`str:string`) | #3 (`array:elements`) | All Other Types |
|---|---:|---:|---:|---:|
| **`doc1`** (`100.23 MB`) | **`81.5 MB` (`72.5%`, 712,587 items)** | `13.5%` | `4.9%` | `< 0.5%` each |
| **`doc2`** (`118.79 MB`) | **`90.5 MB` (`65.6%`, 790,917 items)** | `10.4%` | `4.7%` | `YNode` `3.2%`, `ContentType` `1.0%` |
| **`doc3`** (`75.42 MB`) | **`25.4 MB` (`24.3%`, 222,035 items)** | `40.2%` *(CJK/JSON payload)* | `3.5%` | `< 3.5%` each |

- **Next Memory Target (`MEM-ITEM-1`)**: `object:Item` (`120.0 B` = 15 × 8 B pointer-compressed V8 slots) is **65.6%–72.5%** of all retained heap on `doc1`/`doc2`, and **77–86%** of items have `origin == left` while **84–94%** have `rightOrigin == right || none`. Next step: prototype & measure whether `Item` slot count can be reduced cleanly without triggering V8 `HeapNumber` boxing, polymorphism, or `> 5%` `perf-gate` CPU regression.
