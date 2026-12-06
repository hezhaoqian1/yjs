# Yjs Hardening Lab — Milestone Brief (266 Commits | Retained Heap -52.07% vs Upstream! Audit R63b APPROVE)

- **Updated**: 2026-12-07 06:04 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`266` commits through Audit R63b `854ff5f`; synced to `github/ai-lab/yjs-hardening`; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01`–`04`, expanding to `05`–`09` with standalone `15b0a62` `353/353` verification next; local-only, not pushed to upstream).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave) | `D-036..039` (`TYPING/RECONNECT`) | `D-040..053` (`INTERACTIVE-1..14`) | `D-054..067` (**Audit `9bn`–`9bt` + `INTERACTIVE-15a/b/c` + 5-cut `MEM` wave + Audit R63b `9bz` + `D-058` Option B closed**)

---

## 1. Quality Hardening Wave (`657488c` + `8a14dfa` + `d5d72db` + `e4e166e` + `c2be32f` + `0996f11` + R56c)

- **Audit R63 / R63b Cross-Commit Fixes (`854ff5f`, Suite `9bz`, `93571fc4` APPROVE)**: Closed **P0** `SmallYMapIterator` global `_activeIters` `Y.Doc` leak via per-map `WeakMap<SmallYMap, WeakRef[]>` + `.return()`-forwarding `YNodeAttrIterator` (`0/50` leaked); closed **P1** `setNodeMap` `4→5` overflow bypass & `0→1` lazy binding; closed **P1** re-entrant `SmallYMap` attr drops across `toString`/`toJSON`/`toDelta`/`AttributionsRenderer`/`DiffRenderer` (slots `0..3`); closed **P2** V2 binary-blob `_strCache` over-allocation (`Math.min(restLen, streamBudget)` + `new Array(slots).fill('')`) & `resetInternCaches <= 1024` reuse; hardened `encoding.js` `getMissing` masks (`0x38800`/`0x3a800`).
- **Audit R55 / R56 / R56c Fixes (Suite `9bt`, `8d56f280` APPROVE)**: Closed P0/P1 `ArraySearchMarker` unclosed-format re-entrancy poisoning across `insertFormats`/`formatText`/`insertContent`/`insertDeltaNode` + all marker readers (`YNODE_FLAG_UNCLOSED_FORMAT = 128` across `ynode.js`, `Renderer.js`, `UndoManager.js`); guarded `UndoManager#emit` & `YNode#destroy` (`_defaultYNodeEmit`) for 0-listener overrides; replaced `3× hasOwnProperty` plain-renderer checks with module-init method-identity checks (`renderer-helpers.js` / `Renderer.js`, closing prototype-chain & monkey-patch bypasses) + `isStandardRestDecoder` in `readContentFormat`.
- **Audit R52 / R52b / R52c Fixes (`0996f11`, Suite `9bs`, `e1532b0a` APPROVE)**: Fixed 4 Class A/C override-bypass defects across `renderer-helpers.js`, `RelativePosition.js`, `position-helpers.js`, `YEvent.js`, `ynode.js`, `UpdateDecoder.js`, `updates.js`, and `BlockSet.js`.
- **Audit R51 / R51b Fixes (`c2be32f`, Suite `9br`, `fe07a484` APPROVE)**: Fixed **P0** `diffDocsToDelta`/`DiffRenderer` churn coordinate drift & phantom `{ delete: [] }` (`pureDeleteDiff` in `delta-helpers.js` / `Renderer.js`), **P1** merged map `ContentDeleted` newest-piece resolution (`resolveDeletedRenderedType(..., true)` in `ynode.js`), **P1** `FAST-TX` `doc.emit` check (`registerDefaultDocEmit(Doc.prototype.emit)` restoring `_transactionCleanups` reuse and `-52.0%` V2 encode / `-29.1%` V2 cold load), and **P2** `YNode` subclass `_callObserver` guards (`Transaction.js` / `encoding.js` / `ynode.js`).
- **Early Pre-151 (#1–#132) Deep Oracle Closure (`e4e166e`, Suite `9bq`, 0 new defects)**: Verified true fallback-subclass parity across `ENC-01`, `HEAP-09..13`, `UPDATES-01..08`, `_rawStrMode` emoji straddles + invalid UTF-8 tail, V2 `keyClock` back-refs/OOB, `BUG-WRITE-SURROGATE-SLICE`, `AUDIT-04`, `StructBTree >2^32`, `TX-1/3`, `DOC-2`, `BUG-RT-1/3`, `BUG-DELTA-MODIFY-*`, `P-3`, `COLLAB-02/11/12`, and `DiffRenderer` selective `rejectChanges`.
- **Pre-151 (#1–#132) Subclass Override Fixes (`d5d72db`, Suite `9bp`)**: Fixed 2 P1 API regressions — `FAST-EDIT-1` (`src/ynode.js` `insert`/`format`/`delete` bypassing `applyDelta` overrides) and `FAST-TX` (`src/utils/Transaction.js` / `encoding.js` dropping 7 lifecycle events on custom `Doc#emit` with 0 listeners).
- **Pre-Sync-Wave (#133–#158) Fix (`8a14dfa`, Suite `9bo`)**: Fixed P1 `applyDelta` `$modifyOp`/`modifyAttr` crash (`Unexpected case`) on GC'd `ContentDeleted` child `YNode`s under `DiffRenderer` + default `gc: true` (`resolveDeletedRenderedType`).
- **Post-151 12-Commit Dual-Auditor Fixes (`657488c`, Suite `9bn`, R50 APPROVE)**: Fixed P1 re-entrant `YNode` subclass marker corruption (`src/ynode.js`), P2 `DiffRenderer#_pendingNextDeletes` leak (`src/utils/Renderer.js`), and P2 `sliceStruct` stale `BIT6` (`src/utils/updates.js`).

---

## 2. Prior Performance Cuts (`ENCODE-V2-FAST` → `INTERACTIVE-14`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`MEM-STR-2`** `84668c1` (R62 sub) | ASCII `32/48` + `16K/32K` (`_u16` dropped) | `doc3` V2 CPU `-4.0%` / V1 `-7.9%`; wall `+2.9%` | **0 regr. (`3× 13/13`)** | **`-2.95MB` doc1 / `-1.44MB` doc3 / `-0.38MB` doc2** |
| **`MEM-ID-1`** `83f788e` (R61) | `Item#info` 12-bit `clientIdx` (`<=4096`) + `8/22` pack | `v2.encodeCpu 27.25→25.50ms`; `coldLoad 0%` med | **0 regr. (`5-run med 13/13`)** | **`-2.40MB` doc2 / `-2.23MB` doc1 (`ID=0`)** |
| **`MEM-STR-1`** `5931f98` (R60b) | Per-decoder bounded `SLRU-2` ASCII interning | `tiny V1/V2 -4/-3.5%`, `v2.coldLoad -15ms` | **0 regr. (`3× 13/13`)** | **`-9.23MB` doc1 / `-8.18MB` doc2 / `-3.35MB` doc3** |
| **`MEM-MAP-1`** `7f70aec` (R59b) | `SmallYMap` `88 B` (`1–4` keys → `Map` at `5+`) | `getAttrs` `-30~52%`, `attrSize` `-65%`, `del+gc` `-12~19%` | **`1.14×–1.9×` attr ops** | **`-210KB (-6.7%)` tree / `-1.35MB` doc2** |
| **`MEM-ANY-1`** `f0825d9` (R57b) | `--tree` / `realistic` / `doc2` 45k-para E2E | `doc2` load `1071→953ms (-11%)`; `S8` p50 `31→28µs` | **`S7/S8` 0 regr.** | **`-420KB` tree / `-150KB` real / `-0.93MB` doc2** |
| **`INTERACTIVE-15a/b/c`** `de44248`..`fc54060` (R58) | `DiffRenderer` echo/evict, `diffDocsToDelta`, `collectSuggestedChanges`, `<16` batch, `toJSON` | Atomic `S1..S6` split (`S7` held) | **3× R58 APPROVE** | `v1/v2.alloc 13.60/13.73 MB` |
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

## 3. Quiet Solo `perf-gate.js` & Quality Gates (`Audit R63b` `854ff5f` — 3-Run Median, 15 Samples)

| Metric | Upstream (`15b0a62`) | `MEM-STR-2` (`84668c1`) | **`Audit R63b` (`854ff5f`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`3/3`) | **exact (`3/3`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `21.50 / 23.50 ms` | **`23.50 / 29.25 ms`** | **`-45.35% / -44.69%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `375.0 / 344.0 ms` | **`359.0 / 343.0 ms`** | **`-0.28% / -8.53%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `12.52 / 12.48 MB` | **`12.53 / 12.49 MB`** | **`-78.21% / -75.95%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `7.69 / 7.71 MB` | **`7.71 / 7.70 MB`** | **`-51.70% / -52.07%`** | PASS |

- **All Verification Gates (`854ff5f`)**: Native **353 / 353** (`NODE_ENV=development`, unmodified upstream) ✅ | `wire-compat-oracle` **86 / 86** (`10/10` SHA-256, Suite `9bz` added) ✅ | `doc1`/`doc2`/`doc3` V1/V2 SHA-256 byte-exact ✅ | fuzzers **4/4 + 16/16** ✅ | `standard` / `tsc` / `dpdm` (0 cycles) ✅ | **3-run solo `perf-gate.js` median 13/13 PASS** ✅.
- **Complete 5-Cut Heap-Snapshot Progression (`ANY-1` → `MAP-1` → `STR-1` → `ID-1` → `STR-2` → `R63b`)**:
  - `doc1` (6.23M): `170.09` upstream (`86.32` pre-wave) → **`71.91 MB` (`-57.7%` vs upstream / `-16.69%` wave; dupes at `0.63 MB` V8 floor!)**
  - `doc2` (45k paras): `221.19` upstream (`103.89` pre-wave) → **`90.65 MB` (`-59.0%` vs upstream / `-12.74%` wave; `ID=0, Pair=2`)**
  - `doc3` (CJK+comments): `71.95` upstream (`69.96` pre-wave) → **`65.20 MB` (`-9.4%` vs upstream; `_u16` skipped after 9-round ablation showed `u16=128` V2 wall `+8.00%`, 9/9 rounds slower)**
  - `realistic` / `--tree`: `realistic` `15.96/16.07` upstream → **`7.71/7.70 MB` (`-52.07%`!)** | `--tree` `3.57` → **`2.68 MB` (`-25.0%`)**.
- **Memory Wave Closed (Structural Floor)**: `Item` (`96 B`) is `90.7%` of `doc1`, `79.9%` of `doc2`, `81.7%` of `realistic`. Next: (1) standalone `15b0a62` upstream PR ports (`353/353` each) & `pr-drafts/05–09`; (2) `origin/main` post-`rc.30` update check; (3) `applyUpdateV2` cold-load CPU hotspot wave.
- **Open Upstream Policy Items**: `BUG-RT-2` (`#830`, `D-009`), `Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed` *(note: `D-058` `gc:true` formally closed Option B — keep unmodified `353/353` upstream contract)*.
