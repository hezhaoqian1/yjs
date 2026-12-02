# Yjs Hardening Lab — Milestone Brief (228 Commits | Audits R1–R46 CLEAN | `INTERACTIVE-11` Landed)

- **Updated**: 2026-12-03 01:25 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`228` commits through `20f2ef4`; `github` at `4b28c49` — `189` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..049` (`INTERACTIVE-1..10`, R36–R45) | **`D-050` (`INTERACTIVE-11` `20f2ef4`: Full-State `DiffRenderer` Fast Path & `YNode#applyDelta` Bulk/Nested/Small-Edit Hot Paths, Suite `9bj`, R46 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-11` (`20f2ef4`, Audit R46 APPROVE) — Full-State `DiffRenderer` & `YNode#applyDelta`

*Strict same-machine 3-round interleaved A/B (`2e3897f` → `20f2ef4`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact Delta/toString SHA-256 across all 6 workloads).*

| Scenario | Workload / Document Profile | p50 (`2e3897f` → `20f2ef4`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **DR2 Rich-text `DiffRenderer`** | 160k-char 6-author + 600 suggestions `toDelta` (non-GC) | `10.05 → 2.98 ms` | **`3.37×`** | **`2.65×`** | `15.0 → 7.9 ms` |
| **DR3 Rich-text `DiffRenderer` GC** | 160k-char 6-author + 600 suggestions `toDelta` (`gc: true`) | `10.72 → 3.59 ms` | **`2.98×`** | **`2.67×`** | `12.7 → 5.1 ms` |
| **AD2 5k-node nested `applyDelta`** | 5,000 paragraphs (attrs + formatted text) `applyDelta` | `48.25 → 18.78 ms` | **`2.57×`** | **`2.37×`** | `63.4 → 38.4 ms` |
| **DR1 `doc2` 45k `DiffRenderer`** | 45k-node `doc2` + 50 suggested edits `toDeltaDeep` | `291.49 → 147.85 ms` | **`1.97×`** | **`1.97×`** | `318.2 → 151.2 ms` |
| **AD1 Rich-text bulk `applyDelta`** | 160k-char 12k-op formatted Delta import | `3.63 → 2.53 ms` | **`1.43×`** | **`1.23×`** | `5.2 → 4.6 ms` |
| **AD3 Rich-text 1k small `applyDelta`** | 1,000 editor `retain+insert/delete` deltas on 160k doc | `7.79 → 7.12 ms` | **`1.09×`** | **`1.05×`** | `8.8 → 8.3 ms` |

- **`INTERACTIVE-11` Mechanics (`20f2ef4`)**: (a) `src/utils/renderer-helpers.js`, `src/utils/Renderer.js`: Added internal `_isPlainDiff` flag (`DiffRenderer` + `createOneShotDiffRenderer`); (b) `src/ynode.js` Part A: Added `DiffRenderCtx` (single-client fast-reject + 2-entry MRU + pooled `Map`/`FullAttrFmtState`), `renderDiffMapFull`, `renderUnformattedFullDiff`, `renderFormattedFullDiff`, `toDeltaFullDiff`, and GC `ContentDeleted` / straddle fallbacks (`emitDiffUnformattedFallback`/`emitDiffFormattedFallback`), plus `hasOwn` `readContent`/`hasItem` guards on both `toDeltaFullDiff` and `toDeltaFullAttributions`; (c) `src/ynode.js` Part B: Added `deltaIsEmpty`, `appendModifyFixToDelta`, `applyModifyAttrOp`, `applyDeltaInTransaction` (direct `d.children` `.start`/`.next` walk, generator-free `for..in` on `d.attrs`, `$type` identity op dispatch, CoW `EMPTY_FORMAT_MAP` guarded at all 3 write sites), direct `insertDeltaNode` (zero `YNodeAux`/prelim clone/nested `transact`, preserving exact `openFmt -> ContentType -> child -> closeFmt` clocks), 0/1-key append fast path in `insertContent`, and direct `renderer === null` loop in `formatText`.
- **Audit R46 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Single-round **`VERDICT: APPROVE` (0 P0 / 0 P1 / 3 optional non-blocking P2)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-10`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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
| **`RECONNECT-2`** `fdfe473` (R35) | `R5b` 8-peer V2 / `R3c`/`R5a`/`R1b` live reconnect | `13.1→8.1` / `56.7→39.6` / `129→92.7` / `289→207 ms` | **`1.39×–1.63×`** *(cum. `2.14×–2.19×`)* | **`-63.0%` (`R5b`) / `-17.9%` (`R4c`)** |
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`20f2ef4`)

| Metric | Upstream (`15b0a62`) | `ec9eb0e` (`INTERACTIVE-10`) | **`20f2ef4` (`INTERACTIVE-11`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `17.63 / 19.50 ms` | **`13.63 / 15.75 ms`** | **`-68.3% / -70.2%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `173 / 219 ms` | **`203 / 235 ms`** | **`-43.6% / -37.3%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.51 / 13.27 MB` | **`13.33 / 13.31 MB`** | **`-76.8% / -74.4%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.75 / 8.82 MB` | **`8.82 / 8.82 MB`** | **`-44.8% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`20f2ef4`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **70 / 70** (Suite `9bj` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R46 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-12`)**: Single-delete (`_toDeltaSingleDelete` / `_toDeltaSingleDeleteNested`) Backspace fast path, transaction-cached `deepModified` / `modifiedParents` in `YEvent#getDelta`, and marker-accelerated `getPathTo` (plus R46 P2 hardening notes).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
