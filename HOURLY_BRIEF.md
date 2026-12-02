# Yjs Hardening Lab — Milestone Brief (208 Commits | Audits R1–R36 CLEAN | `INTERACTIVE-1` Landed)

- **Updated**: 2026-12-02 15:15 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`208` commits through `df0ae40`; `github` at `4b28c49` — `169` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..035` (Cold/V2/GC/PR wave, R23–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038..039` (`RECONNECT-1+2`, R34–R35) | **`D-040` (`INTERACTIVE-1` `df0ae40`: Incremental Non-Local `SearchMarker` Maintenance & Bounded Single-Closer `UndoManager` Format Protection, Suite `9az`, R36 APPROVE)**

---

## 1. Latest Cut: `INTERACTIVE-1` (`df0ae40`, Audit R36 APPROVE) — Live Collaborative Apply & Undo/Redo Before / After

*Strict same-machine 3-round interleaved A/B (`aa9b2b3` → `df0ae40`, median-of-3, Node v24.19.0 win32-x64). **`ALL_EXACT=true`** (100% bit-exact converged `toDelta()` SHA-256 & observer delta counts across all interactive scenarios) + **`R3b`/`R5a` `ALL_HASH_MATCH=true`** (zero bulk reconnect regression).*

| Scenario | Workload / Document Profile | p50 (`aa9b2b3` → `df0ae40`) | p50 Speedup | Mean (`aa9b2b3` → `df0ae40`) | p99 Before → After |
|---|---|---:|---:|---:|---:|
| **I4a Remote Keystroke (Live)** | `perf112p` 259k fmt, 300 remote V2 single-key + `obs`+`UM` | `1,208.9 → 17.5 μs` | **`69.08×`** | `1,262.0 → 32.1 μs` (**`39.34×`**) | `4,072 → 226 μs` (**`18.0×`**) |
| **I2b Redo Typing** | `perf112p` 259k fmt, 100× `um.redo()` + `obs`+`V2` | `1,237.3 → 28.6 μs` | **`43.26×`** | `1,393.1 → 46.9 μs` (**`29.67×`**) | `2,643 → 832 μs` (**`3.18×`**) |
| **I7 Paste 10k & Undo** | `perf112p` 259k fmt, 30× paste 10k bold + `um.undo()` | `6,307.5 → 203.8 μs` | **`30.95×`** | `6,228.9 → 422.9 μs` (**`14.73×`**) | `12,173 → 5,032 μs` (**`2.42×`**) |
| **I2a Undo Typing** | `perf112p` 259k fmt, 100× `um.undo()` + `obs`+`V2` | `1,056.5 → 34.6 μs` | **`30.53×`** | `1,443.6 → 73.4 μs` (**`19.68×`**) | `6,617 → 1,881 μs` (**`3.52×`**) |
| **I2c Undo Format** | `perf112p` 259k fmt, 100× `um.undo()` bold+underline | `3,707.8 → 179.6 μs` | **`20.64×`** | `3,823.2 → 707.8 μs` (**`5.40×`**) | `9,895 → 8,635 μs` (`1.15×`) |
| **I5a `doc2` Remote Keystroke** | `doc2` 45k paras, 300 remote V2 single-key + `obsDeep`+`UM` | `26.0 → 30.0 μs` | `0.87×` | `211.5 → 60.0 μs` (**`3.53×`**) | `346 → 202 μs` (**`1.71×`**) |
| **R3b / R5a Bulk Reconnect Guard** | `perf112p` 3k-op V2 / 8-peer conflict storm (`_markerOps > 32`) | `33.58→34.42` / `93.81→83.85 ms` | `0.98×` / **`1.12×`** | alloc `+0.6%` / **`-1.7%`** | `ALL_HASH_MATCH=true` |

- **`INTERACTIVE-1` Mechanics (`df0ae40`)**: (a) `src/structs/Item.js`: replaced blanket `clearParentSearchMarkers` in non-`_updatingMarkers` `Item#integrate`/`Item#delete` with bounded incremental updates (`<=2048`-step left offset resolution, `<=64`-step leftward repair over deleted items only without crossing live `ContentFormat`, `<=512`-step right-override format eviction pruning non-live markers on unformatted→formatted transitions, and `++transaction._markerOps > 32` bulk fallback); set `YNODE_FLAG_HAS_UNDEF_FORMAT` (bit 64 -> `80`) in `ContentFormat#integrate` when `value === undefined`; (b) `src/utils/Transaction.js` & `src/ynode.js`: removed redundant non-local marker wipes in `_callObserver` and unobserved-skip paths, guarded legacy `typeListInsertGenerics`/`typeListDelete` with `YNODE_FLAG_UPDATING_MARKERS`, raised left-walk caps `512 → 2048`, added periodic `(walkedSteps & 511) === 64` seeding in `renderFormattedPlainChange`, and blocked stripped-marker seeding when bit 64 is set; (c) `src/utils/UndoManager.js`: removed redundant `clearSearchMarkers` wipe, added O(1) bounded single-closer leftward walk + `ArraySearchMarker` short-circuit in `collectProtectedFormatDeletes`, and deferred verified net-zero single-closer deletions until after paired opener(s) under `parent._flags |= 8` so right markers survive format undo.
- **Audit R36 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 caught 2 real P1 bugs (deleted unformatted marker `M_del` surviving unformatted→formatted transition in `evictParentSearchMarkersForFormat`; double-shifting in legacy `typeListInsertGenerics`/`typeListDelete`) + 2 Suite `9az` coverage P2s (`bit 64` non-vacuous change-renderer checks; `>512` right-override cap & non-countable probe). All 4 fixed + regression-tested (`60/60`) → Round 2 **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `RECONNECT-2`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`RECONNECT-2`** `fdfe473` (R35) | `R5b` 8-peer V2 / `R3c`/`R5a`/`R1b` live reconnect | `13.1→8.1` / `56.7→39.6` / `129→92.7` / `289→207 ms` | **`1.39×–1.63×`** *(cum. `2.14×–2.19×`)* | **`-63.0%` (`R5b`) / `-17.9%` (`R4c`)** |
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`df0ae40`)

| Metric | Upstream (`15b0a62`) | `fdfe473` (`RECONNECT-2`) | **`df0ae40` (`INTERACTIVE-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `15.63 / 17.63 ms` | **`13.63 / 9.88 ms`** | **`-68.3% / -81.3%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `234 / 265 ms` | **`157 / 156 ms`** | **`-56.4% / -58.4%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.36 / 13.68 MB` | **`13.44 / 13.43 MB`** | **`-76.6% / -74.2%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.77 / 8.81 MB`** | **`-45.1% / -45.2%`** | PASS |

- **All Verification Gates 100% GREEN (`df0ae40`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **60 / 60** (Suite `9az` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R36 **CLEAN** ✅.
- **Next Cut Queued (`INTERACTIVE-2`)**: (1) `UndoManager#recordStackItemFormatMeta` bounded leftward + marker short-circuit (fixes 30% of `I1` multi-key `format()` + 14% of `I2c`); (2) `diffDocsToDelta` / `DiffRenderer` (`I8`, `17.1 ms` → O(1) `_createInsertSliceFromStructs(..., false)`, eliminate duplicate 4× full-store scans + 6 listener attach/detach, marker-assisted early exit); (3) `renderFormattedFull` (`I6a`, `3.4 ms`) same-format string coalescing.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
