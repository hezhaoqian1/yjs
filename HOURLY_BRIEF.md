# Yjs Hardening Lab — Milestone Brief (216 Commits | Audits R1–R40 CLEAN | `INTERACTIVE-5` Landed)

- **Updated**: 2026-12-02 19:34 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`216` commits through `99f3160`; `github` at `4b28c49` — `177` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..043` (`INTERACTIVE-1..4`, R36–R39) | **`D-044` (`INTERACTIVE-5` `99f3160`: Delta-Synced `DiffRenderer` Accept/RejectAll, Marker Format Lookups, & Fast `toArray`/`toString`, Suite `9bd`, R40 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-5` (`99f3160`, Audit R40 APPROVE) — Suggestion Bulk Sync & Fast Read Paths

*Strict same-machine 3-round interleaved A/B (`312625e` → `99f3160`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact converged state, `toDelta()`, `toString()`, & `toArray()` SHA-256 across all 7 scenarios).*

| Scenario | Workload / Document Profile | p50 (`312625e` → `99f3160`) | p50 Speedup | Mean (`312625e` → `99f3160`) | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **DR1 `acceptAllChanges()`** | `perf112p` 259k fmt `DiffRenderer` accept all | `42,971.9 → 426.8 μs` | **`100.68×`** | `53,006.2 → 648.1 μs` (**`81.79×`**) | `152,034 → 2,077 μs` |
| **DR2 `rejectAllChanges()`** | `perf112p` 259k fmt `DiffRenderer` reject all | `32,785.0 → 445.7 μs` | **`73.56×`** | `35,036.4 → 667.3 μs` (**`52.50×`**) | `57,738 → 3,524 μs` |
| **DR4 `rejectChanges()` (rare key)** | `perf112p` 259k fmt single format reject | `2,209.1 → 259.5 μs` | **`8.51×`** | `2,280.4 → 437.1 μs` (**`5.22×`**) | `8,580 → 5,259 μs` |
| **N2 Formatted `YNode#toArray()`** | `perf112p` 259k fmt `text.toArray()` | `6,458.4 → 2,760.3 μs` | **`2.34×`** | `6,852.6 → 3,469.2 μs` (**`1.98×`**) | `11,832 → 7,228 μs` |
| **N5 `perf112p` `text.toString()`** | `perf112p` 259k fmt `text.toString()` | `2,392.1 → 1,773.6 μs` | **`1.35×`** | `2,094.3 → 1,899.7 μs` (**`1.10×`**) | `3,470 → 3,046 μs` |
| **N4 `doc2` `root.toString()`** | `doc2` 45k paras nested `root.toString()` | `93.09 → 73.13 ms` | **`1.27×`** | `92.33 → 68.09 ms` (**`1.36×`**) | `126.2 → 89.6 ms` |
| **DR3 `acceptChanges()` (rare key)** | `perf112p` 259k fmt single format accept | `102.3 → 96.0 μs` | **`1.07×`** | `281.0 → 183.9 μs` (**`1.53×`**) | `4,522 → 1,589 μs` |

- **`INTERACTIVE-5` Mechanics (`99f3160`)**: (a) `src/utils/Renderer.js`: `encodeDiffUpdateFromNextToPrev` encodes ONLY delta structs after `prevStore`'s contiguous SV + O(|tx|)-maintained `this._pendingNextDeletes` (tracking churned suggested inserts & unblocked `nextDoc.store.pendingDs` via `_mirroringPrevDeletes = prevTr._deleteSet`, falling back to `encodeStateAsUpdate` on `Skip`/pending/non-zero clock and to `diffDeleteSetsFromStores` post-`destroy()`); `getCurrentFormatValue` & `getBaselineFormatValue` (with 16-step zero-overhead local walk + bounded `diffSet` collection/right-pruning) short-circuit at live countable `ArraySearchMarker`s (`(cur.info & 6) === 2`, `(parent._flags & 64) === 0`); (b) `src/ynode.js`: `toArrayFormattedPlain` (0/1/2 inline key-value slots promoting/demoting cleanly at 3 keys + exact `equalFormats` snapshot coalescing matching `lib0/delta`, guarded by `this.toDelta === YNode.prototype.toDelta`) & compact `ConsString` `nodeToStringPlain` skipping deleted/`ContentFormat`/`ContentDeleted` via `(item.info & 6) !== 2` and avoiding `{ forceTag: true }` / single-attr sort overhead.
- **Audit R40 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 cleared **all production `src/` with 0 P0 / 0 P1** and flagged 1 test-only P2 (Suite `9bd.2` non-vacuity on `walked >= 16` under `gc: true`, `totalRanges > 64` bailout, & bit-64 synthetic `undefined` test). Fixed & re-verified (`64/64`, `353/353`) → Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-4`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`99f3160`)

| Metric | Upstream (`15b0a62`) | `40bbd51` (`INTERACTIVE-4`) | **`99f3160` (`INTERACTIVE-5`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 13.75 ms` | **`11.75 / 13.63 ms`** | **`-72.7% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `125 / 156 ms` | **`141 / 156 ms`** | **`-60.8% / -58.4%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.46 / 13.29 MB` | **`13.33 / 13.35 MB`** | **`-76.8% / -74.3%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.77 / 8.77 MB` | **`8.82 / 8.77 MB`** | **`-44.8% / -45.4%`** | PASS |

- **All Verification Gates 100% GREEN (`99f3160`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **64 / 64** (Suite `9bd` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R40 **CLEAN** ✅.
- **Next Cut Queued (`INTERACTIVE-6`)**: Zero-Delta `YNode#setAttr`/`deleteAttr`/`clearAttrs` + O(1) single-attr `YEvent#getDelta()` (flat & nested `observeDeep`/`on('delta')` on 45k-node trees), single-pass `YNode#toJSON()`, and `createContentIdsFromDoc`/`createContentIdsFromDocDiff` single-pass & direct `diffDeleteSetsFromStores`.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
