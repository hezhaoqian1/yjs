# Yjs Hardening Lab — Milestone Brief (152 Commits | Audit R1–R14b CLEAN | Live Typing `5.1×` | RelPos `30×–69×` | `toString` `14.1×` | Rich Live Delta `4.6×` | V2 Merge Allocs `-49.7%`)

- **Updated**: 2026-11-30 17:55 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`152` commits incl. this docs refresh, HEAD `0e24bb4` + docs; `github` at `4b28c49` — `113` local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-024` (`HEAP-01..22` complete, Audit R1–R12 CLEAN) | `D-025` (End-to-End User-Experience Performance Wave `LIVE-DELTA-1` / `RELPOS` / `FAST-EDIT-1` / `FAST-READ` / `FAST-TX` / `V2-MERGE-1` + Audit R13–R14b **CLEAN**)

## 1. Commits #143–#151 Summary (`b4f78f4..0e24bb4` — User-Experience Performance Wave, Audit R13–R14b CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`b4f78f4`** (`LIVE-DELTA-1`) | Zero-alloc `YEvent.deletes`/`getDelta()`, `itemCoverage` single-client fast bounds, `pendingRetain` coalescing, `changedFormatsCount` & `canEarlyExit` in `YNode.toDelta` (`YEvent.js`, `ynode.js`) + Suite `9ad` | `text_random_rich_3k (fmt+obs+delta)` **`1747 → 377–460 ms` (`3.8×–4.6×`)**, allocs **`49.7 → 10.4–17.6 MB`**; `toDelta`/`toDeltaDeep` **`2.5×–2.75×`** |
| **`9e07183`** (`RELPOS`) | `ArraySearchMarker` & bidirectional walk in `createRelativePositionFromTypeIndex` & `createAbsolutePositionFromRelativePosition` (`RelativePosition.js`, `ynode.js`) + Suite `9ae` | 1k `createRelPosFromIndex` **`182.45 → 2.61 ms` (`70×`)**, 1k `createAbsPosFromRelPos` **`173.86 → 5.76–6.28 ms` (`28×–30×`)** |
| **`cc81c2c`** (`FAST-EDIT-1`) | Direct zero-Delta `YNode.insert`/`format`/`delete`, `!hasFormatChanges` fast path, lazy `negatedFormats`, single-pass `insertContentHelper`, unformatted `deleteText` (`ynode.js`) + Suite `9af` | `text_random_edit_3k` allocs **`25.70 → 2.92–6.85 MB`**, `text_seq_insert_25k` `+55%`, `array_seq_push_5k` `+42%` |
| **`506f46d`** (`FAST-READ`) | Direct linked-list `YNode.toString` & unformatted `YNode.toArray` (`ynode.js`) + Suite `9ag` | 29k rich doc `toString()` **`15.18 ms / 3.43 MB → 1.08–1.17 ms / 0.21 MB` (`13×–14×`, `-93.9%` allocs)** |
| **`b93763a`** (`FAST-TX`) | Guarded `doc.emit` lifecycle checks (`doc._observers.size > 0 && .has(...)`), zero-`YEvent`/zero-closure unobserved `cleanupTransactions`, `_transactionCleanups` reuse (`Transaction.js`) + Suite `9ah` | `text_seq_insert_25k` **`153.47 → 30.09–33.40 ms` (`4.6×–5.1×`, `~1.8 KB/key`)**, `array_seq_push_5k` **`46.16 → 12.48 ms` (`3.7×`)**, `perf-gate buildMs` **`1109 → 283 ms` (`3.9×`)** |
| **`cad9ad0`** (Audit R13) | Formatted up-front `_findMarker` + `hitLeft`/`>= L/80` gating; unformatted `_seedSearchMarker` spacing guard, LRU eviction & `_refreshMarker` (`RelativePosition.js`, `ynode.js`) + `9ae.5`/`9ae.6` | Eliminated formatted backward/EOF O(N) marker scans & 80-slot clustering lockout; Audit R14 **CLEAN** |
| **`569ac16`** (Audit R13) | `object.hasProperty` guards across `formatText`/`minimizeFormatChanges`/`insertFormats`/`insertContent`/`normalize*Formats`/`changedAttributedFormats`, null-proto internal maps & `setOwnProp`/`cloneFormatObj` (`ynode.js`) + `9ad.5` | Fixed silent deletion/inheritance of `toString`/`constructor`/`valueOf`/`hasOwnProperty` formats, `DiffRenderer` `TypeError`, and `__proto__` prototype mutation |
| **`9ec4d4c`** (`V2-MERGE-1`) | `EMPTY_UINT8ARRAY`, `readSubStream` (`subarray`), `readFastStringDecoder` (zero C++ `TextDecoder` on empty/short ASCII), streaming `resetUpdateDecoderV1`/`V2` reuse & empty/single-DS fast paths (`UpdateDecoder.js`, `encoding.js`) + Suite `9ai` | `merge_updates_v2_3k` **`17.39–20.68 ms / 11.03 MB → 11.43 ms / 5.55 MB` (`-49.7%` allocs)**, steady-state CPU **`-25%`**, GC `8.9% → 1.9%`; Audit R14 **CLEAN** |
| **`0e24bb4`** (Audit R14) | Lazy on-demand `changedParentTypes` (`_observersSkipped`) for `'update'`/`'updateV2'`/`'subdocs'` + `'beforeObserverCalls'` eager guard; `__proto__`-safe `invFormat` & `useFormats` in `appendModifyFix` (`Transaction.js`, `ynode.js`) + `9ah.6`/`9ad.5(D)` | Preserved full `changedParentTypes` for `'update'`/`'subdocs'` listeners with zero-`YEvent` cost when unread; Audit R14b **CLEAN** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`0e24bb4` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Current (`0e24bb4`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`buildMs` (112.8p / 68,833 structs)** | `1109 ms` | **`283.26 ms`** | **`-74.5%`** (**3.9×**) | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`11.75 ms`** | **`-72.67%`** (**3.7×**) | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`23.50 ms`** | **`-55.56%`** (**2.3×**) | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`171.00 ms`** | **`-52.50%`** (**2.1×**) | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`344.00 ms`** | **`-8.27%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`18.50 MB`** | **`-67.84%`** (`-39.02 MB`) | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`18.79 MB`** | **`-63.83%`** (`-33.15 MB`) | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.97 MB`** | **`-31.25%`** | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.08 MB`** | **`-31.02%`** | PASS |

## 3. Quality & Verification Scorecard (100% GREEN at `0e24bb4`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **43 / 43** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **83 / 84** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–14b **CLEAN** ✅.
- **Pending User Action**: Re-auth Windows Git Credential Manager so `113` local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
- **Next Profiled Priority (`LIVE-DELTA-2`)**: In `text_random_rich_3k (fmt+obs+delta)` (`377 ms`, `125.7 us/op`) and observed typing (`~5.1 KB/key`), `YNode.prototype.toDelta` accounts for **63.4%** of CPU because change renders still scan linearly from `this._start` (`0..pos`) before the first changed item and allocate 5 format tracking objects + closures even on unformatted `renderer === null` nodes. Using `ArraySearchMarker` to seek directly to the nearest marker strictly before `itemsToRender` + an unformatted `renderer === null` fast path targets another **5×–10×** speedup on live rich-text editing.
