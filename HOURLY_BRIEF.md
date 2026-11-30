# Yjs Hardening Lab — Milestone Brief (155 Commits | Audit R1–R15 CLEAN | Rich Live Delta `36×` | Live Typing `5.1×` / `toDelta` `0 B/key` | RelPos `30×–70×` | `toString` `14×` | V2 Merge Allocs `-49.7%`)

- **Updated**: 2026-11-30 21:16 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`155` commits incl. this docs refresh, HEAD `ea6f561` + docs; `github` at `4b28c49` — `116` local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-024` (`HEAP-01..22` complete, Audit R1–R12 CLEAN) | `D-025` (User-Experience Perf Wave #1 + Audit R13–R14b CLEAN) | `D-026` (`LIVE-DELTA-2a/2b` + Red-Team Audit Round 15 **CLEAN**)

## 1. Commits #153–#154 Summary (`e648386..ea6f561` — `LIVE-DELTA-2a/2b` & Red-Team Audit Round 15 CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`e648386`** (`LIVE-DELTA-2a`) | `findChangeRenderStart` scans `doc.store` items covered by `itemsToRender` (`<= 32` structs, `<= 512` walk-left steps) to compute exact `localIds` (short-circuiting on `0`) and jump directly to leftmost valid `ArraySearchMarker` `sm.p` with seeded `currentFormats`/`previousFormats` (`ynode.js`) + Suite `9ad.6` | `text_random_rich_3k (fmt+obs+delta)` **`376.97 → 46.66–48.43 ms` (`7.8×–8.1×`; `36×–37×` vs original `1,747 ms`!)**, `toDelta` CPU self-time `49.5% → 10.5%` |
| **`ea6f561`** (`LIVE-DELTA-2b`) | Extracted `renderFormattedChildren` from `YNode.prototype.toDelta` (zero V8 `FunctionContext`/`BlockContext` alloc on entry), added zero-closure/zero-format-object `renderUnformattedChildren` (`renderer === null && !_hasFormatting && !retainInserts`), closure-free `findChangeRenderStart` single-client path, synchronous zero-alloc `hasModifiedChildNode`/`_captureFirstClient`/`_accumulateClientIds` helpers, and `renderer !== null`-gated `processContent`/`cs`/attribution maps (`ynode.js`) + Suite `9ad.7` | Observed 25k typing V8 `HeapProfiler`: `toDelta` self-alloc **`1,167 → 0 B/key`**, total alloc **`122.55 → 73.56 MB` (`-40.0%`)**; `text_seq_insert_25k (obs+delta)` **`81.54 → 52.73 ms` (`1.55×`), net alloc `-47.1%`**; `toDeltaDeep (2000-p)` **`9.99 → 4.24 ms` (`2.36×`, `-35.3%` allocs)**; Audit R15 **CLEAN** |

## 2. Prior Wave #1 Highlights (`b4f78f4..0e24bb4` — Audit R13–R14b CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`b4f78f4`** (`LIVE-DELTA-1`) | Zero-alloc `YEvent.deletes`/`getDelta()`, `itemCoverage` single-client fast bounds, `pendingRetain` coalescing, `changedFormatsCount` & `canEarlyExit` in `YNode.toDelta` (`YEvent.js`, `ynode.js`) + Suite `9ad` | `text_random_rich_3k (fmt+obs+delta)` **`1747 → 377–460 ms` (`3.8×–4.6×`)**, allocs **`49.7 → 10.4–17.6 MB`**; `toDelta`/`toDeltaDeep` **`2.5×–2.75×`** |
| **`9e07183`** (`RELPOS`) | `ArraySearchMarker` & bidirectional walk in `createRelativePositionFromTypeIndex` & `createAbsolutePositionFromRelativePosition` (`RelativePosition.js`, `ynode.js`) + Suite `9ae` | 1k `createRelPosFromIndex` **`182.45 → 1.61–2.61 ms` (`70×+`)**, 1k `createAbsPosFromRelPos` **`173.86 → 3.16–5.76 ms` (`30×+`)** |
| **`cc81c2c`** (`FAST-EDIT-1`) | Direct zero-Delta `YNode.insert`/`format`/`delete`, `!hasFormatChanges` fast path, lazy `negatedFormats`, single-pass `insertContentHelper`, unformatted `deleteText` (`ynode.js`) + Suite `9af` | `text_random_edit_3k` allocs **`25.70 → 2.92–7.47 MB`**, `text_seq_insert_25k` `+55%`, `array_seq_push_5k` `+42%` |
| **`506f46d`** (`FAST-READ`) | Direct linked-list `YNode.toString` & unformatted `YNode.toArray` (`ynode.js`) + Suite `9ag` | 29k rich doc `toString()` **`15.18 ms / 3.43 MB → 0.51–1.17 ms / 0.21 MB` (`13×–30×`, `-93.9%` allocs)** |
| **`b93763a`** (`FAST-TX`) | Guarded `doc.emit` lifecycle checks (`doc._observers.size > 0 && .has(...)`), zero-`YEvent`/zero-closure unobserved `cleanupTransactions`, `_transactionCleanups` reuse (`Transaction.js`) + Suite `9ah` | `text_seq_insert_25k` **`153.47 → 21.57–30.09 ms` (`5.1×+`, `~1.8 KB/key`)**, `array_seq_push_5k` **`46.16 → 12.48 ms` (`3.7×`)**, `perf-gate buildMs` **`1109 → 247 ms` (`4.5×`)** |
| **`cad9ad0`** (Audit R13) | Formatted up-front `_findMarker` + `hitLeft`/`>= L/80` gating; unformatted `_seedSearchMarker` spacing guard, LRU eviction & `_refreshMarker` (`RelativePosition.js`, `ynode.js`) + `9ae.5`/`9ae.6` | Eliminated formatted backward/EOF O(N) marker scans & 80-slot clustering lockout; Audit R14–R15 **CLEAN** |
| **`569ac16`** (Audit R13) | `object.hasProperty` guards across `formatText`/`minimizeFormatChanges`/`insertFormats`/`insertContent`/`normalize*Formats`/`changedAttributedFormats`, null-proto internal maps & `setOwnProp`/`cloneFormatObj` (`ynode.js`) + `9ad.5` | Fixed silent deletion/inheritance of `toString`/`constructor`/`valueOf`/`hasOwnProperty` formats, `DiffRenderer` `TypeError`, and `__proto__` prototype mutation |
| **`9ec4d4c`** (`V2-MERGE-1`) | `EMPTY_UINT8ARRAY`, `readSubStream` (`subarray`), `readFastStringDecoder` (zero C++ `TextDecoder` on empty/short ASCII), streaming `resetUpdateDecoderV1`/`V2` reuse & empty/single-DS fast paths (`UpdateDecoder.js`, `encoding.js`) + Suite `9ai` | `merge_updates_v2_3k` **`17.39–20.68 ms / 11.03 MB → 10.14–11.43 ms / 5.55–5.91 MB` (`-49.7%` allocs)**, steady-state CPU **`-25%`**, GC `8.9% → 1.9%`; Audit R14–R15 **CLEAN** |
| **`0e24bb4`** (Audit R14) | Lazy on-demand `changedParentTypes` (`_observersSkipped`) for `'update'`/`'updateV2'`/`'subdocs'` + `'beforeObserverCalls'` eager guard; `__proto__`-safe `invFormat` & `useFormats` in `appendModifyFix` (`Transaction.js`, `ynode.js`) + `9ah.6`/`9ad.5(D)` | Preserved full `changedParentTypes` for `'update'`/`'subdocs'` listeners with zero-`YEvent` cost when unread; Audit R14b–R15 **CLEAN** |

## 3. Quiet `perf-gate.js` v2 Scorecard (`ea6f561` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Current (`ea6f561`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`buildMs` (112.8p / 68,833 structs)** | `1109 ms` | **`247.13 ms`** | **`-77.7%`** (**4.5×**) | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`9.88 ms`** | **`-77.02%`** (**4.4×**) | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`21.50 ms`** | **`-59.34%`** (**2.5×**) | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`156.00 ms`** | **`-56.67%`** (**2.3×**) | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`375.00 ms`** | **`0.00%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`18.52 MB`** | **`-67.81%`** (`-39.00 MB`) | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`18.98 MB`** | **`-63.45%`** (`-32.96 MB`) | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.98 MB`** | **`-31.23%`** | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.08 MB`** | **`-31.04%`** | PASS |

## 4. Quality & Verification Scorecard (100% GREEN at `ea6f561`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **43 / 43** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **83 / 84** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–15 **CLEAN** ✅.
- **Pending User Action**: Re-auth Windows Git Credential Manager so `116` local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
- **Paused for Quality Review**: Per user directive, no new optimization track started in this turn; next measured candidates when resumed are per-keystroke `Transaction` `Map`/`Set` allocation (`~1.1 KB/key`) and `BlockSet` streaming in `mergeUpdates`/`mergeUpdatesV2`.
