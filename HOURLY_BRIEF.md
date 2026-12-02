# Yjs Hardening Lab — Milestone Brief (212 Commits | Audits R1–R38 CLEAN | `INTERACTIVE-3` Landed)

- **Updated**: 2026-12-02 18:14 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`212` commits through `b9a8a1e`; `github` at `4b28c49` — `173` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | `D-040..041` (`INTERACTIVE-1+2`, R36–R37) | **`D-042` (`INTERACTIVE-3` `b9a8a1e`: Plain-Renderer `applyDelta`/Narrow-Exit Marker Fast Paths & Zero-Opts Full `toDelta`, Suite `9bb`, R38 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-3` (`b9a8a1e`, Audit R38 APPROVE) — Suggestion-Mode Typing & Full `toDelta` Before / After

*Strict same-machine 3-round interleaved A/B (`5c28e16` → `b9a8a1e`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact converged `toDelta()` & observer delta SHA-256 across all scenarios).*

| Scenario | Workload / Document Profile | p50 (`5c28e16` → `b9a8a1e`) | p50 Speedup | Mean (`5c28e16` → `b9a8a1e`) | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **I8d Live `DiffRenderer` (w/ 8 Active Dels)** | `perf112p` 259k fmt, typing w/ 8 suggested deletes before & after cursor | `4,631.1 → 160.2 μs` | **`28.91×`** | `5,062.7 → 334.8 μs` (**`15.12×`**) | `10,713 → 6,212 μs` (`1.72×`) |
| **I8c Live `DiffRenderer` Typing** | `perf112p` 259k fmt, suggestion-mode `insert` + `observe` | `836.2 → 42.8 μs` | **`19.54×`** *(cum. **`131×`**)* | `1,199.1 → 68.8 μs` (**`17.44×`**) | `5,610 → 379 μs` (**`14.78×`**) |
| **I6c `doc2` Shallow Full `toDelta()`** | `doc2` 45k paras, root shallow `toDelta()` | `7.80 → 5.79 ms` | **`1.35×`** | `8.91 → 7.60 ms` (**`1.17×`**) | — |
| **I6b `doc2` Deep Full `toDeltaDeep()`** | `doc2` 45k paras, deep full `toDeltaDeep()` | `151.38 → 139.18 ms` | **`1.09×`** | `150.50 → 140.31 ms` (**`1.07×`**) | `155.5 → 152.1 ms` |

- **`INTERACTIVE-3` Mechanics (`b9a8a1e`)**: (a) `src/utils/renderer-helpers.js` & `src/utils/Renderer.js`: added `_renderedDeletes` live capability field on un-subclassed `DiffRenderer` (synced on multi-client `this.deletes = diffIdMap(...)` reassignment) & `AttributionsRenderer(null)`, O(1) `rendererContentLength` fast path, and skipped empty `insertSet`/`deleteSet` lazy scans in `DiffRenderer#_nextBOH`; (b) `src/ynode.js`: `findRenderedMarkerForPlainRenderer` & `computeRenderedOffsetBeforeMarker` (computing exact `renderedIndex(m) = m.index + sum_{bucket(d) < m.index} len(d)` while strictly stopping leftward walks on live countable markers `(p.info & 6) === 2` so coexisting `M_del`+`M_live` stay exact) wired into `applyDelta` (with live-index `seedSearchMarkerFromMap` on long seeks) and `renderFormattedChildren` `narrowPlainExit` (conservatively bailing out on attributed `ContentFormat`, `ContentDeleted`, or deleted `ContentType`); (c) `src/ynode.js`: `toDeltaFullPlain` zero-opts/zero-closure full render, lazy 0/1-key inline format slot in `renderFormattedFull` (zero `Map` alloc for 0–1 active keys), and stack-safe `<= 4096` chunked `pendingChildren` batching in `renderUnformattedFull`/`renderFormattedFull`.
- **Audit R38 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 caught 1 real P0 (coexisting `M_del`+`M_live` at the same index on unformatted `YNode` causing `findRenderedMarkerForPlainRenderer` & `computeRenderedOffsetBeforeMarker` to omit intermediate deleted-rendered items — fixed via `p.marker && (p.info & 6) === 2` + exact public-API Case 8b regression) + 2 P2s (`toDeltaDeep` override guard, `YNODE_FLAG_UPDATING_MARKERS` guard, non-vacuous `bigF` >4096 chunking & `deletes` reassignment assertion). All 3 fixed & re-verified (`62/62`, `353/353`, `13/13`) → Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `INTERACTIVE-2`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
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

## 3. Quiet `perf-gate.js` & Quality Gates (`b9a8a1e`)

| Metric | Upstream (`15b0a62`) | `35004c7` (`INTERACTIVE-2`) | **`b9a8a1e` (`INTERACTIVE-3`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `7.88 / 9.75 ms` | **`15.63 / 15.63 ms`** | **`-63.7% / -70.4%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `140 / 125 ms` | **`219 / 172 ms`** | **`-39.2% / -54.1%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.51 / 13.25 MB` | **`13.22 / 13.48 MB`** | **`-77.0% / -74.1%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.79 / 8.81 MB` | **`8.82 / 8.77 MB`** | **`-44.7% / -45.4%`** | PASS |

- **All Verification Gates 100% GREEN (`b9a8a1e`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **62 / 62** (Suite `9bb` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R38 **CLEAN** ✅.
- **Next Cut Queued (`INTERACTIVE-4`)**: O(1) cursor, selection, & viewport windowing on large docs (`createRelativePositionsFromDeltaPositions` `2.45 ms` on `doc2`, `YNode#slice(mid, mid+20)` `2.54 ms` on `doc2`, `createRelativePositionFromTypeIndex` & `createAbsolutePositionFromRelativePosition` under `_plainUnattributed` `DiffRenderer`/`AttributionsRenderer(null)` `0.40–1.66 ms` on `perf112p` — 7 × `60×–800×` targets).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
