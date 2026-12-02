# Yjs Hardening Lab — Milestone Brief (218 Commits | Audits R1–R41 CLEAN | `INTERACTIVE-6` Landed)

- **Updated**: 2026-12-02 20:06 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`218` commits through `50cffd7`; `github` at `4b28c49` — `179` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..044` (`INTERACTIVE-1..5`, R36–R40) | **`D-045` (`INTERACTIVE-6` `50cffd7`: Zero-Delta Attr Writes, Single-Attr `YEvent#getDelta`, Single-Pass `toJSON` & `ContentIds`, Suite `9be`, R41 First-Pass APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-6` (`50cffd7`, Audit R41 First-Pass APPROVE) — Attr Fast Paths, `toJSON`, & `ContentIds`

*Strict same-machine 3-round interleaved A/B (`fb05676` → `50cffd7`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact converged state, `delta`, `toJSON()`, & `ContentIds` across all 7 scenarios).*

| Scenario | Workload / Document Profile | p50 (`fb05676` → `50cffd7`) | p50 Speedup | Mean Speedup |
|---|---|---:|---:|---:|
| **A4 Nested `deleteAttr` (`on('delta')`)** | `doc2` 45k nested node `deleteAttr` + `on('delta')` | `23.0 → 10.7 μs` | **`1.53×–2.15×`** | **`1.86×`** |
| **M1 `createContentIdsFromDoc(false)`** | `perf112p` 259k visible `ContentIds` snapshot | `1,838 → 880 μs` | **`1.25×–2.09×`** | **`1.86×`** |
| **A2 `setAttr` observed (`delta`)** | 1k canvas attrs `setAttr` + `YEvent#getDelta()` | `13.5 → 7.0 μs` | **`1.48×–1.93×`** | **`2.07×`** |
| **A1 `setAttr` unobserved** | 1k canvas attrs direct `setAttr` | `7.1 → 3.7 μs` | **`1.29×–1.92×`** | **`2.41×`** |
| **M2 `createContentIdsFromDocDiff`** | `perf112p` 259k `prev → next` `ContentIds` diff | `1,335 → 728 μs` | **`1.27×–1.83×`** | **`1.43×`** |
| **A3 Nested `setAttr` (`on('delta')`)** | `doc2` 45k nested node `setAttr` + `on('delta')` | `23.3 → 16.1 μs` | **`1.24×–1.45×`** | **`1.64×`** |
| **J1 `doc2` `root.toJSON()`** | `doc2` 45k nested paragraphs `toJSON()` | `77.2 → 73.4 ms` | **`1.05×`** *(p99 `1.09×`)* | **`1.05×`** |

- **`INTERACTIVE-6` Mechanics (`50cffd7`)**: (a) `src/ynode.js`: zero-`Delta` direct `setAttr`/`deleteAttr`/`clearAttrs` fast paths (guarded on attached/non-deleted/`renderer === null`/string/non-`'__proto__'`/standard `applyDelta` & `forEachAttr`, preserving exact tx counts & `beforeTransaction` mutations); `_toDeltaSingleAttr` & `_toDeltaSingleAttrNested` zero-`IdSet`/zero-`Map` single-attr delta fast paths (live `setAttr`, pure zero-insert `deleteAttr`, `<= 16`-hop mixed list+map ancestor chains); single-pass `nodeToJSONPlain` preserving exact `['name', 'children', 'attrs']` key order & custom overrides; (b) `src/utils/YEvent.js`: wired single-attr fast paths under strict single-sub & non-reentrant tx guards; (c) `src/utils/ids.js` + `src/utils/meta.js`: internal single-pass `createVisibleAndDeletedSetsFromStructStore` (with `Skip` subtraction) wired into `createContentIdsFromDoc(doc, false)`, and `createContentIdsFromDocDiff` wired directly to `diffDeleteSetsFromStores`.
- **Audit R41 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: First-pass **`VERDICT: APPROVE` (P0: 0 | P1: 0 | P2: 0)** across all 5 files + `src/index.js` export surface & `lib0/delta` parity.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-5`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`INTERACTIVE-5`** `99f3160` (R40) | `DR1/DR2` accept/rejectAll / `DR4` / `N2` fmt `toArray` / `N4..5` `toString` | `42.97→0.43` / `32.79→0.45 ms`; `6.46→2.76 ms` | **`1.27×–100.68×`** | `v1/v2.alloc 13.33 MB` |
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

## 3. Quiet `perf-gate.js` & Quality Gates (`50cffd7`)

| Metric | Upstream (`15b0a62`) | `99f3160` (`INTERACTIVE-5`) | **`50cffd7` (`INTERACTIVE-6`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `11.75 / 13.63 ms` | **`9.88 / 9.88 ms`** | **`-77.0% / -81.3%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `141 / 156 ms` | **`141 / 204 ms`** | **`-60.8% / -45.6%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.33 / 13.35 MB` | **`13.66 / 13.46 MB`** | **`-76.3% / -74.1%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.77 MB` | **`8.82 / 8.81 MB`** | **`-44.7% / -45.2%`** | PASS |

- **All Verification Gates 100% GREEN (`50cffd7`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **65 / 65** (Suite `9be` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R41 **CLEAN** ✅.
- **Next Cut Active (`INTERACTIVE-7`)**: Zero-`Item` streaming `intersectUpdateWithContentIds` / `intersectUpdateWithContentIdsV2` (`src/utils/updates.js`) + `IdMap`/`ContentMap` encode/decode/merge/conversion acceleration (`src/utils/ids.js`).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
