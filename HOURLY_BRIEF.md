# Yjs Hardening Lab — Milestone Brief (214 Commits | Audits R1–R39 CLEAN | `INTERACTIVE-4` Landed)

- **Updated**: 2026-12-02 18:39 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`214` commits through `40bbd51`; `github` at `4b28c49` — `175` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..042` (`INTERACTIVE-1..3`, R36–R38) | **`D-043` (`INTERACTIVE-4` `40bbd51`: O(1) Cursor, Selection & Viewport Slice under Plain Renderers, Suite `9bc`, R39 1st-Pass APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-4` (`40bbd51`, Audit R39 First-Pass APPROVE) — Cursor, Selection & Viewport Windowing

*Strict same-machine 3-round interleaved A/B (`fa7adfc` → `40bbd51`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact relative/absolute positions & slice values across all 8 scenarios).*

| Scenario | Workload / Document Profile | p50 (`fa7adfc` → `40bbd51`) | p50 Speedup | Mean (`fa7adfc` → `40bbd51`) | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **P2 `doc2` Viewport `slice(mid, +20)`** | `doc2` 45k paras, viewport slice | `2,709.1 → 3.6 μs` | **`752.5×`** | `4,341.6 → 8.8 μs` (**`495.0×`**) | `54,540 → 184.8 μs` |
| **P8 `absPos` EOF (`DiffRenderer` + dels)** | `perf112p` 259k fmt, end-of-doc cursor | `2,124.1 → 3.6 μs` | **`590.0×`** | `2,205.9 → 4.1 μs` (**`535.0×`**) | `9,578 → 46.7 μs` |
| **P1 `doc2` `createRelPosFromDeltaPos`** | `doc2` 45k paras, delta selection map | `2,330.7 → 4.4 μs` | **`529.7×`** | `2,657.4 → 19.8 μs` (**`134.2×`**) | `6,674 → 734.4 μs` |
| **P3 `createRelPos` (`DiffRenderer`, 0 del)** | `perf112p` 259k fmt, suggestion cursor | `1,114.5 → 5.3 μs` | **`210.3×`** | `1,136.3 → 24.3 μs` (**`46.7×`**) | `3,011 → 573.0 μs` |
| **P4 `createAbsPos` (`DiffRenderer`, 0 del)** | `perf112p` 259k fmt, remote cursor | `371.8 → 6.0 μs` | **`62.0×`** | `519.2 → 17.9 μs` (**`29.0×`**) | `1,337 → 556.3 μs` |
| **P6 `createAbsPos` (`DiffRenderer` + dels)** | `perf112p` 259k fmt w/ active dels | `1,128.0 → 45.7 μs` | **`24.7×`** | `1,432.8 → 43.3 μs` (**`33.1×`**) | `11,512 → 128.9 μs` |
| **P5 `createRelPos` (`DiffRenderer` + dels)** | `perf112p` 259k fmt w/ active dels | `1,224.4 → 71.6 μs` | **`17.1×`** | `1,855.8 → 118.7 μs` (**`15.6×`**) | `12,683 → 2,060 μs` |
| **P7 `deltaPos` (`DiffRenderer` + dels)** | `perf112p` 259k fmt w/ active dels | `1,788.8 → 106.7 μs` | **`16.8×`** | `2,464.7 → 161.6 μs` (**`15.2×`**) | `31,969 → 2,367 μs` |

- **`INTERACTIVE-4` Mechanics (`40bbd51`)**: (a) `src/utils/RelativePosition.js`: internal `preparePlainRendererCursorContext` (zero-alloc `EMPTY_PLAIN_RENDERER_CURSOR_CTX`, bounded `totalRanges <= 128` / `delItems < 64` / `walkSteps <= 4096`, `lastSeen` dedup, `resolved` Map cache, strict live countable marker termination `p.marker && (p.info & 6) === 2` immune to `M_del`+`M_live` coexistence) + `findBestPlainRendererMarker` wired into `createRelativePositionFromTypeIndex` & `createAbsolutePositionFromRelativePosition` (O(1) bidirectional live-marker path at 0 deletes, O(|delItems|) EOF `type._length + ctx.totalDelLen`, bounded left-walk `<= 4096` steps finishing cleanly from `n` on bailout); (b) `src/utils/position-helpers.js`: wrapper-free `contentTypeChild` check + `ArraySearchMarker` seeking in `createRelativePositionsFromDeltaPositions` for both `renderer === null` and `_plainUnattributed` renderers; (c) `src/ynode.js`: `typeListSlice` O(1) early empty return, `findMarker` seek (`start > 0 && !type._updatingMarkers`), and skip-by-`n.length` before `raw.getContent()`.
- **Audit R39 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: **First-pass `VERDICT: APPROVE` (P0: 0 | P1: 0 | P2: 0)** across all 4 files + `src/index.js` export surface check.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-3`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`40bbd51`)

| Metric | Upstream (`15b0a62`) | `b9a8a1e` (`INTERACTIVE-3`) | **`40bbd51` (`INTERACTIVE-4`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `15.63 / 15.63 ms` | **`13.63 / 13.75 ms`** | **`-68.3% / -74.0%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `219 / 172 ms` | **`125 / 156 ms`** | **`-65.3% / -58.4%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.22 / 13.48 MB` | **`13.46 / 13.29 MB`** | **`-76.6% / -74.4%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.77 MB` | **`8.77 / 8.77 MB`** | **`-45.1% / -45.4%`** | PASS |

- **All Verification Gates 100% GREEN (`40bbd51`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **63 / 63** (Suite `9bc` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R39 **CLEAN** ✅.
- **Next Cut Queued (`INTERACTIVE-5`)**: Delta-encoded `DiffRenderer#acceptAllChanges`/`rejectAllChanges` (`31.4`/`24.6 ms` → `~0.4 ms`, `~60×–70×`), marker-bounded `getCurrentFormatValue` in `Renderer.js`, zero-opts flat `YNode#toString()` (`doc2` `80.2 ms`), and zero-Delta formatted `YNode#toArray()` (`perf112p` `8.41 ms`).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
