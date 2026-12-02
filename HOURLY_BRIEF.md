# Yjs Hardening Lab — Milestone Brief (230 Commits | Audits R1–R47 CLEAN | `INTERACTIVE-12` Landed)

- **Updated**: 2026-12-03 02:12 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`230` commits through `9c4890d`; `github` at `4b28c49` — `191` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..050` (`INTERACTIVE-1..11`, R36–R46) | **`D-051` (`INTERACTIVE-12` `9c4890d`: Single-Delete `getDelta` Fast Path, Tx Deep Cache, Marker-Accelerated `getPathTo` & Stride Breadcrumbs, Suite `9bk`, R47 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-12` (`9c4890d`, Audit R47 APPROVE) — Single-Delete, Deep Cache, `getPathTo` & Breadcrumbs

*Strict same-machine 3-round interleaved A/B (`593d849` → `9c4890d`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact Delta/path SHA-256 across all 5 workloads).*

| Scenario | Workload / Document Profile | p50 (`593d849` → `9c4890d`) | p50 Speedup | Mean Speedup | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **DM1 `doc2` multi-deep batch50** | 45k-node `doc2`, 50 nested edits, multiple `observeDeep` listeners | `25.64 → 6.35 ms` | **`4.04×`** | **`3.95×`** | `30.1 → 7.2 ms` |
| **BS3 Rich-text 500 Backspaces** | 160k-char formatted rich text, 500 single-char Backspaces + `delta` | `16.26 → 5.81 ms` | **`2.80×`** | **`2.37×`** | `19.5 → 10.8 ms` |
| **BS2 `doc2` Backspace `observeDeep`** | 45k-node `doc2`, 200 single-char Backspaces with `observeDeep` | `2.32 → 1.21 ms` | **`1.92×`** | **`1.18×`** | — |
| **BS1 `doc2` Backspace `delta`** | 45k-node `doc2`, 200 single-char Backspaces via `delta` channel | `2.10 → 1.29 ms` | **`1.63×`** | **`1.30×`** | `3.9 → 2.9 ms` |
| **GP1 `doc2` 500× `getPathTo`** | 45k-node `doc2`, 500 deep `getPathTo(root, leaf)` calls | `6.41 → 5.05 ms` | **`1.27×`** | **`1.44×`** | `7.9 → 5.5 ms` |

- **`INTERACTIVE-12` Mechanics (`9c4890d`)**: (a) `src/utils/Transaction.js`, `src/utils/YEvent.js`: Added zero-`IdSet`/zero-`Map` single-delete fast path in `YEvent#getDelta` dispatching to `_toDeltaSingleDelete`/`_toDeltaSingleDeleteNested`, transaction-cached read-only `_deepModified` & `_deepModifiedParents` (`size > 16`, invalidated via `doc._txSeq === tr._seq` and nulled in `cleanupTransactions`'s `finally`), and zero-allocation `getPathTo` via `resolveItemLeftRenderedLen` (preserving the exact invisible deleted-ancestor `0` guard); (b) `src/ynode.js`: Added bucket-aligned `overwriteMarker` + multi-stride breadcrumb seeding in `findMarker` (zero overhead on cold single lookups, eliminating the O(N) formatted Backspace cliff), bidirectional `findListItemIndex` & `findListItemIndexBounded`, `_cmcItems` cap `32 → 256` with direct sorted modified-children fast path in `renderUnformattedChildren`, `_toDeltaSingleDelete`/`_toDeltaSingleDeleteNested`, plus all 3 Audit R46 P2 hardening notes (dev-mode `EMPTY_FORMAT_MAP` mutator trap, `end != null`, `object.hasProperty`).
- **Audit R47 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Single-round **`VERDICT: APPROVE` (0 P0 / 0 P1 / 3 optional non-blocking P2 nits)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-11`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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
| **`RECONNECT-2`** `fdfe473` (R35) | `R5b` 8-peer V2 / `R3c`/`R5a`/`R1b` live reconnect | `13.1→8.1` / `56.7→39.6` / `129→92.7` / `289→207 ms` | **`1.39×–1.63×`** *(cum. `2.14×–2.19×`)* | **`-63.0%` (`R5b`) / `-17.9%` (`R4c`)** |
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`9c4890d`)

| Metric | Upstream (`15b0a62`) | `20f2ef4` (`INTERACTIVE-11`) | **`9c4890d` (`INTERACTIVE-12`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 15.75 ms` | **`9.75 / 11.75 ms`** | **`-77.3% / -77.8%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `203 / 235 ms` | **`156 / 203 ms`** | **`-56.7% / -45.9%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.33 / 13.31 MB` | **`13.34 / 13.68 MB`** | **`-76.8% / -73.7%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.83 / 8.82 MB`** | **`-44.7% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`9c4890d`)**: Native **353 / 353** (`NODE_ENV=development`) ✅ | `wire-compat-oracle` **71 / 71** (Suite `9bk` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R47 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-13`)**: Profiling `UndoManager` (`popStackItem` / `afterTransactionHandler` / `recordStackItemFormatMeta`) and remaining interactive/editor hot paths.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
