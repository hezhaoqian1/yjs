# Yjs Hardening Lab — Milestone Brief (234 Commits | Audits R1–R49 CLEAN | `INTERACTIVE-14` Landed)

- **Updated**: 2026-12-06 05:22 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`234` commits through `4e8d84f`; `github` at `4b28c49` — `195` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..052` (`INTERACTIVE-1..13`, R36–R48) | **`D-053` (`INTERACTIVE-14` `4e8d84f`: Renderer Change-Render Fast Paths, Cold Marker Preservation, Prefix-Sum Seeks & Inline `toString` Attrs, Suite `9bm`, R49b APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-14` (`4e8d84f`, Audit R49b APPROVE) — Suggestion/Blame Render Loop, Cold Markers & `toString`

*Strict same-machine 3-round interleaved A/B (`1465821` → `4e8d84f`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact SHA-256 across all 6 workloads).*

| Scenario | Workload / Document Profile | p50 (`1465821` → `4e8d84f`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **R6 5k-node tree `toString`** | 5,000 nested `<p id class>` nodes × 10 `toString()` | `214.06 → 20.94 ms` | **`10.22×`** | **`7.36×`** | `576.6 → 68.3 ms` |
| **R5 `AttributionsRenderer` 100 spans** | 120k rich text, 100 blame spans, editor inserts | `789.78 → 131.98 ms` | **`5.98×`** | **`6.66×`** | `1237.5 → 151.6 ms` |
| **R1 `DiffRenderer` 200 text sugs (ins)** | 120k doc, 200 text suggestions, editor inserts | `2319.50 → 468.94 ms` | **`4.95×`** | **`4.53×`** | `4353.2 → 1477.3 ms` |
| **R2 `DiffRenderer` 200 text sugs (del)** | 120k doc, 200 text suggestions, editor deletes | `1792.76 → 433.85 ms` | **`4.13×`** | **`4.21×`** | `2927.4 → 801.7 ms` |
| **R3 `DiffRenderer` 100 fmt sugs (ins)** | 120k rich text, 100 format suggestions, inserts | `510.70 → 153.74 ms` | **`3.32×`** | **`3.52×`** | `1063.8 → 267.1 ms` |
| **R4 `DiffRenderer` 100 fmt sugs (del)** | 120k rich text, 100 format suggestions, deletes | `457.69 → 139.77 ms` | **`3.27×`** | **`2.89×`** | `531.7 → 249.6 ms` |

- **`INTERACTIVE-14` Mechanics (`4e8d84f`)**: (a) `src/ynode.js` `renderFormattedChildren`: replaced dictionary-mode format objects with `currentFmtMap` (lazy immutable `currentFmtObj`) / `prevFmtMap` / `prevUnattrMap` / `currFmtAttrSet`, eliminated 12k×/key spurious `pendingStyledRetain` flushes & coalesced `retainContent`/`cov===2` into `pendingStyledRetain`, added O(1) `attrCovIdx` sequential cursor hint on `attrCovR`, added `mode===1` `iCov===0` direct string retain (`plainRendererDirect`) & zero-slice paths, and guarded instance-patched `hasItem`/`readContent`/`contentLength`; (b) `insertContent`/`insertDeltaNode`: preserved pre-seeded cold-doc markers under plain `DiffRenderer`/`AttributionsRenderer` via `YNODE_FLAG_UPDATING_MARKERS` around `insertFormats`/`insertNegatedFormats` (with `right.integrate` unwrapped, custom `ContentType`/renderer guards, and exception `clearSearchMarkers` cleanup); (c) `findRenderedMarkerForPlainRenderer` / `collectPlainRendererNodeDeletes` / `computeRenderedOffsetBeforeMarker`: raised caps (`2048`/`1024`/`16384`) and upgraded marker lookup + delete summation to O(M log M + D) `Float64Array` prefix sums + `Map` lookup; (d) `serializePlainNodeAttrs` + `stringifySimpleAttr`: closure-free `for..of` with inline 0/1/2-attr formatting and safe ASCII/number/boolean serialization; (e) `tests/lab/wire-compat-oracle.js`: folded R48b's 2 test strengthenings in `9bl.2(e)`/`9bl.5` (true mid-`redoItem` AUDIT-07 split) and added Suite `9bm` (including cold-doc pre-seeded marker regression).
- **Audit R49 / R49b (`Hardening Diff Reviewer` `53617c51`, `DiffReviewerV2`, retained)**: R49 caught 2 P1 instance-patch/re-entrancy guards (`readContent` check in `findRenderedMarkerForPlainRenderer`/`collectPlainRendererNodeDeletes`; `hasItem`/`readContent`/custom-`ContentType` guards in `deferRendererFormatMarkers`) + 2 P2 oracle additions; all fixed & verified → R49b **`VERDICT: APPROVE` (0 P0 / 0 P1 / 0 P2)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-13`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-13`** `2745751` (R48b) | `U6` 160k BS undo/redo / `U7` dual-UM / `U4b` / `U1..5` | `22.0→4.9` / `22.8→6.6` / `28.2→8.4 ms` | **`1.09×–4.51×`** | `v1/v2.alloc 13.19 MB` |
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

## 3. `perf-gate.js` & Quality Gates (`4e8d84f`)

| Metric | Upstream (`15b0a62`) | `2745751` (`INTERACTIVE-13`) | **`4e8d84f` (`INTERACTIVE-14`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`3/3`) | **exact (`3/3`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `19.38 / 23.50 ms` | **`25.38 / 25.38 ms`** | **`-41.0% / -52.0%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.19 / 13.42 MB` | **`13.32 / 13.38 MB`** | **`-76.8% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.81 / 8.81 MB`** | **`-44.8% / -45.2%`** | PASS |

- **All Verification Gates (`4e8d84f`)**: Native **353 / 353** (`NODE_ENV=development`) ✅ | `wire-compat-oracle` **73 / 73** (Suite `9bm` added, `10/10` SHA-256) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R49 **CLEAN** ✅ | `perf-gate` `3/3` SHA-256 + alloc/heap/encode PASS (cold-load decode untouched; transient host load jitter noted).
- **Next Steps**: Confirm `BUG-RT-2` direction (`D-009` diagnostic-only per [UPSTREAM_REPORT.md](UPSTREAM_REPORT.md#L290-L355) vs opt-in quiescent compaction) & continue `INTERACTIVE-15` (`DiffRenderer` selective `acceptChanges`/`rejectChanges`, `diffDocsToDelta`, and remaining rich-text/sync hot paths).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
