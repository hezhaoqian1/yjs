# Yjs Hardening Lab — Milestone Brief (237 Commits | Audits R1–R50 CLEAN | Retro Quality Audit Landed)

- **Updated**: 2026-12-06 07:20 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`237` commits through `657488c` + docs; synced to `github/ai-lab/yjs-hardening`; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed to upstream).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..039` (`TYPING/RECONNECT`, R32–R35) | `D-040..053` (`INTERACTIVE-1..14`, R36–R49) | **`D-054` (12-Commit Dual-Auditor Retro Quality Audit & Fixes `657488c`, Suite `9bn`, R50 APPROVE)**

---

## 1. Latest Milestone: 12-Commit Dual-Auditor Retrospective Quality Audit & Fixes (`657488c`, R50 APPROVE)

- **Scope**: Two independent read-only subagents audited 12 non-overlapping high-risk commits across **Class A** (multi-peer convergence/CRDT/markers), **Class B** (post-undo state consistency), **Class C** (V1/V2 wire format), and **Class D** (memory/perf regressions):
  - `RetroQualityAuditor` (fresh `Model: inherit`): `4e8d84f` (`INTERACTIVE-14`), `2745751` (`INTERACTIVE-13`), `9c4890d` (`INTERACTIVE-12`), `20f2ef4` (`INTERACTIVE-11`), `31b16fb` (`INTERACTIVE-9`), `c185d58` (`INTERACTIVE-7`) → **`0 P0 / 0 P1 / 0 P2` (CLEAN)**.
  - `DiffReviewerV2` (`53617c51`, retained): `99f3160` (`INTERACTIVE-5`), `df0ae40` (`INTERACTIVE-1`), `cd34b4b` (`RECONNECT-1`), `43f9ee3` (`DIFF-STREAM-1`), `e455750` (`GC-MERGE-1`), `3a205a8` (`MEM-ITEM-1`) → **`0 P0 / 1 P1 / 3 P2`**.
- **Reproduced-First Fixes (`657488c` + Suite `9bn`)**:
  1. **`CORE-AUD-1` (P1, Class A — `src/ynode.js`)**: Re-entrant `YNode` subclass `_integrate`/`applyDelta` mutating `parent` could prematurely clear `YNODE_FLAG_UPDATING_MARKERS` (double-shifting markers) or shift/re-seed markers against stale outer `currPos.index`. Fixed via `prevUpdating` preservation + `_reentrantMarkerEpoch` invalidation across all 6 marker-updating entrypoints (`9bn.1a/b/c/d`).
  2. **`CORE-AUD-2` (P2, Class D — `src/utils/Renderer.js`)**: External pre-registered `prevDoc -> nextDoc` sync listeners leaked already-committed deletes permanently in `DiffRenderer#_pendingNextDeletes`. Fixed in `_nextBOH` by pre-filtering with `diffIdSet(tr.deleteSet, getPrevDocDeletes())` (`9bn.2`).
  3. **`CORE-AUD-3` (P2, Class A/C — `src/utils/updates.js`)**: Cleared `leftItem.info &= ~binary.BIT6` after `splitStringLeft` in `sliceStruct` to match `Item#split` (`9bn.3`).
  4. **`CORE-AUD-4` (P2, Class C — `src/utils/updates.js`)**: Documented `streamV2KeyToV2` canonical-input passthrough invariant and added non-canonical duplicate-key semantic decode parity test (`9bn.4`).

---

## 2. Prior Performance Cuts (`ENCODE-V2-FAST` → `INTERACTIVE-14`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-14`** `4e8d84f` (R49b) | `R6` 5k `toString` / `R5` AttrR / `R1..R4` DiffR | `214→20.9` / `790→132` / `2320→469 ms` | **`3.27×–10.22×`** | `v1/v2.alloc 13.32 MB` |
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

## 3. Quiet Solo `perf-gate.js` & Quality Gates (`657488c`)

| Metric | Upstream (`15b0a62`) | `4e8d84f` (`INTERACTIVE-14`) | **`657488c` (Retro Audit Fixes)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`3/3`) | **exact (`3/3`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `25.38 / 25.38 ms` | **`23.50 / 25.38 ms`** | **`-45.35% / -52.00%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `328.0 / 392.0 ms` | **`359.0 / 360.0 ms`** | **`-0.28% / -4.00%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.32 / 13.38 MB` | **`13.40 / 13.49 MB`** | **`-76.71% / -74.03%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.81 / 8.81 MB` | **`8.83 / 8.83 MB`** | **`-44.69% / -45.07%`** | PASS |

- **All Verification Gates (`657488c`)**: Native **353 / 353** (`NODE_ENV=development`) ✅ | `wire-compat-oracle` **74 / 74** (Suite `9bn`, `10/10` SHA-256) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R50 **CLEAN** ✅ | Quiet solo `perf-gate.js` **13 / 13 PASS** ✅.
- **Next Steps**: Pop stashed `INTERACTIVE-15` WIP (`DiffRenderer` selective `acceptChanges`/`rejectChanges`, `encoding.js` batch threshold, `diffDocsToDelta`, `nodeToJSONPlain`) once user is ready to resume forward optimization.
- **Open Upstream Policy Items** (unchanged): `BUG-RT-2` (`#830`, `D-009`), `Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`.
