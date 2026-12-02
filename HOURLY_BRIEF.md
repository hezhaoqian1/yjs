# Yjs Hardening Lab — Milestone Brief (210 Commits | Audits R1–R37 CLEAN | `INTERACTIVE-2` Landed)

- **Updated**: 2026-12-02 16:47 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`210` commits through `35004c7`; `github` at `4b28c49` — `171` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040` (`INTERACTIVE-1` `df0ae40`, R36) | **`D-041` (`INTERACTIVE-2` `35004c7`: `diffDocsToDelta`/`DiffRenderer` Fast Path, Bounded `recordStackItemFormatMeta`, & Full `toDelta` Coalescing, Suite `9ba`, R37 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-2` (`35004c7`, Audit R37 APPROVE) — Diff, Format+UM, & Full `toDelta` Before / After

*Strict same-machine 3-round interleaved A/B (`f7dac16` → `35004c7`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact converged `toDelta()` / `diffDocsToDelta()` SHA-256 across all scenarios).*

| Scenario | Workload / Document Profile | p50 (`f7dac16` → `35004c7`) | p50 Speedup | Mean (`f7dac16` → `35004c7`) | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **I8a `diffDocsToDelta` (Warm)** | `perf112p` 259k fmt, doc diff w/ text+format+delete | `15.12 → 2.12 ms` | **`7.12×`** | `15.59 → 2.06 ms` (**`7.55×`**) | `23.34 → 2.76 ms` (**`8.46×`**) |
| **I8c Live `DiffRenderer` Typing** | `perf112p` 259k fmt, suggestion-mode `insert`+`toDelta` | `5.63 → 1.02 ms` | **`5.51×`** | `6.49 → 1.32 ms` (**`4.91×`**) | `17.35 → 3.36 ms` (**`5.16×`**) |
| **I8b `diffDocsToDelta` (Cold)** | `perf112p` 259k fmt, empty `_searchMarker` cold diff | `18.99 → 4.55 ms` | **`4.17×`** | `19.48 → 4.78 ms` (**`4.08×`**) | `31.99 → 8.67 ms` (**`3.69×`**) |
| **I1b Format Rare Key + UM** | `perf112p` 259k fmt, `format()` rare key + `obs`+`UM` | `221.9 → 94.2 μs` | **`2.36×`** | `768.4 → 200.8 μs` (**`3.83×`**) | — |
| **I1 Format Multi-Key + UM** | `perf112p` 259k fmt, `format()` bold+underline + `UM` | `155.9 → 111.8 μs` | **`1.39×`** | `455.4 → 156.8 μs` (**`2.90×`**) | `3,231 → 647 μs` (**`4.99×`**) |
| **I2c Undo Format** | `perf112p` 259k fmt, `um.undo()` bold+underline | — | — | `633.9 → 327.0 μs` (**`1.94×`**, *cum. `11.7×`*) | `7,477 → 5,104 μs` (`1.46×`) |
| **I6a Full `toDelta()` (`perf112p`)** | `perf112p` 259k fmt, full `toDelta({ deep: true })` | `1.13×` | **`1.13×`** | `6.80 → 5.94 ms` (**`1.15×`**) | — |
| **I6b Full `toDelta()` (`doc2`)** | `doc2` 45k paras, deep full `toDelta({ deep: true })` | `1.02×` | `1.02×` | `181.8 → 178.6 ms` (`1.02×`) | `203.7 → 181.9 ms` (`1.12×`) |

- **`INTERACTIVE-2` Mechanics (`35004c7`)**: (a) `src/utils/ids.js`: O(1) `_createInsertSliceFromStructs(..., false)` and lockstep galloping `diffDeleteSetsFromStores(nextStore, prevStore)`; (b) `src/utils/renderer-helpers.js`, `Renderer.js`, `delta-helpers.js`: `_plainUnattributed` capability flag on un-subclassed `DiffRenderer` and `AttributionsRenderer(null)`, lazy `prevDocDeletes`, internal `createOneShotDiffRenderer` eliminating duplicate 4× store scans & 6 listener attach/detach pairs in `diffDocsToDelta`; (c) `src/ynode.js`: `findChangeRenderStart` `reusedPrev` + `4096` step cap, `renderFormattedChildren` O(1) attributed-range fast-reject, marker start + periodic seeding (strictly guarded by `exactIndexValid` & `d.usedAttribution == null`), `pendingStyledRetain` coalescing, zero-alloc unattributed `mode===0` `ContentFormat` fast path, O(1) early break emitting `node._length - visitedLiveCountable`, plus same-format string coalescing in `renderFormattedFull`/`renderUnformattedChildren`; (d) `src/utils/UndoManager.js`: bounded leftward walk + `ArraySearchMarker` short-circuit in `recordStackItemFormatMeta` (gated on single-closer-per-key, `!_updatingMarkers`, bit-64 clear, non-GC deletes).
- **Audit R37 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 cleared all of `ids.js`, `Renderer.js`, `delta-helpers.js`, `UndoManager.js` (0 P1s) and caught 1 real P0 in `src/ynode.js:4076` (`exactIndexValid = false` missing before `processContent` in `mode===0` `ContentFormat`, plus `d.usedAttribution == null` on 5 `seedSearchMarkerInternal` call sites) + 2 Suite `9ba` coverage P2s (`Object.defineProperty` own `'__proto__'`, cold marker assertion, `gc: true/false` + single-closer churn dedup). All 3 fixed + regression-tested (`61/61`) → Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-1`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-1`** `df0ae40` (R36) | `I4a` remote key / `I2b`/`I2a`/`I7`/`I2c` undo-redo | `1,209→17.5` / `1,237→28.6` / `1,057→34.6 μs` | **`20.6×–69.1×`** | `R3b/R5a` `0.98×/1.12×` |
| **`RECONNECT-2`** `fdfe473` (R35) | `R5b` 8-peer V2 / `R3c`/`R5a`/`R1b` live reconnect | `13.1→8.1` / `56.7→39.6` / `129→92.7` / `289→207 ms` | **`1.39×–1.63×`** *(cum. `2.14×–2.19×`)* | **`-63.0%` (`R5b`) / `-17.9%` (`R4c`)** |
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`35004c7`)

| Metric | Upstream (`15b0a62`) | `df0ae40` (`INTERACTIVE-1`) | **`35004c7` (`INTERACTIVE-2`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 9.88 ms` | **`7.88 / 9.75 ms`** | **`-81.7% / -81.6%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `157 / 156 ms` | **`140 / 125 ms`** | **`-61.1% / -66.7%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.44 / 13.43 MB` | **`13.51 / 13.25 MB`** | **`-76.5% / -74.5%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.77 / 8.81 MB` | **`8.79 / 8.81 MB`** | **`-44.9% / -45.2%`** | PASS |

- **All Verification Gates 100% GREEN (`35004c7`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **61 / 61** (Suite `9ba` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R37 **CLEAN** ✅.
- **Next Cut Queued (`INTERACTIVE-3`)**: (1) Marker-accelerated `applyDelta` under `renderer._plainUnattributed === true` (even with active suggested deletes, computing exact `renderedIndex(marker)` via bounded left-walk over local deleted-rendered items — target `I8c` `1.02 ms → ~30 μs`); (2) `renderFormattedFull` lazy 1-key inline slot (eliminates 45k `new Map()` allocs on `doc2`) + batched `pendingChildren` insert in `renderUnformattedChildren`/`renderFormattedFull` (`I6b` `178 ms` & `I6a` `5.9 ms`).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
