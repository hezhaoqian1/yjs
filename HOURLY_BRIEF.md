# Yjs Hardening Lab — Milestone Brief (166 Commits | Audit R1–R18 CLEAN | 1 MB Paste `37.9×` / `-99.6%` Alloc | Typing `-87.7%` Alloc | Undo GC `-99.9%` Heap | Bounded `maxStackSize` + `0.5 ms` Rolling GC)

- **Updated**: 2026-12-01 04:12 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`166` commits incl. this docs refresh, HEAD `aba4e45` + docs; `github` at `4b28c49` — `127` local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-024` (`HEAP-01..22` complete, Audit R1–R12 CLEAN) | `D-025` (UX Perf Wave #1, Audit R13–R14b CLEAN) | `D-026` (`LIVE-DELTA-2a/2b`, Audit R15 CLEAN) | `D-027` (Typing + 1 MB Paste + UndoManager GC Reclaim & Bounded `maxStackSize`, Audit R16–R18 **CLEAN**)

## 1. Commits #156–#165 Summary (`b866a7d..aba4e45` — Typing + 1 MB Paste + Undo GC/Stack-Bound & Audits R16–R18 CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`b866a7d`** (`FAST-TX-2a`) | Inline single-entry `Transaction` `insertSet`/`changed`, lazy `_mergeStructs`, closure-free cleanup (`Transaction.js`, `transaction-helpers.js`, `YEvent.js`) + `9ah.7` | Cut plain/observed 25k typing allocations by `-46%..-49%` (`1,373 → ~736 B/key`) |
| **`0a29dc4`** (`FAST-TX-2b`) | Lazy `YEvent.keysChanged`, single-insert delta fast path & deferred `changedParentTypes` (`YEvent.js`, `Transaction.js`, `ynode.js`) + `9ah.8` | Zero throwaway `Map`/`Set` allocations on observed single-type edits |
| **`93a7d9c`** (`FAST-TYPING-TAIL`) | Eliminated `O(N²)` V8 `ConsString` flattening on `update` encoding via `Item.info & BIT6` trailing high-surrogate cache + power-of-2 flatten + `prepareTailMergeHint` + `writeItemWithStringOverride` (`Item.js`, `Transaction.js`, `encoding-helpers.js`) + `9ah.9` | 1 MB paste + 1k typing (`+update`): **`385.88 ms / 1,004.15 MB → 10.18 ms / 3.78 MB` (`37.9×`, `-99.6%` alloc)**; 1 MB chunked `1024×1 KB` paste: **`188.64 ms / 516.63 MB → 14.66 ms / 6.35 MB` (`12.9×`, `-98.8%` alloc)**; Audit R16 **CLEAN** |
| **`8a45f46`** (`FAST-UNDO-1`) | Snapshot-safe zero-alloc `Doc.prototype.emit`, sorted-append `IdRanges#appendIds` + closure-free `mergeIdSets`, deferred `_singleCptEvent`, guarded `UndoManager` clears/format-meta/emits (`Doc.js`, `ids.js`, `ynode.js`, `UndoManager.js`) + `9ah.10` | Editor-realistic 25k typing (`obs+delta+update+UndoManager`): **`531.03 → 65.10 MB` (`-87.7%`, `8.16×` less garbage)**, wall `156.43 → 111.29 ms` |
| **`c58c206`** (`FIX-UNDO-COW`) | Fixed Audit R16 Bug #5 (P2): replaced `_lastOwnedInserts` with lazy inline single-range `StackItem#inserts` (`UndoManager.js`) + `9ah.10(A2)` | Closed both `StackItem#inserts` COW aliasing holes; 10k pure-typing `StackItem` heap `8.38 → 4.97 MB`; Audit R16 **CLEAN** |
| **`1781ac4`** (`FIX-LIVE-DELTA-DOUBLE-APPLY`) | Fixed Audit R16 Bug #1 (P1): monotonic `Doc._txSeq` / `Transaction._seq` / `YNode._deltaSeq` + `_syncDeltaCache` (`Doc.js`, `Transaction.js`, `ynode.js`) + `BUG-LIVE-DELTA-DOUBLE-APPLY` Variants A–H | Eliminated permanent live `YNode#delta` double-apply across top-level `transact`, `observe`, `observeDeep + 'delta'`, net-empty edits, and nested observer transactions; Audit R16 **CLEAN** |
| **`74cec82`** (`UNDO-GC-RECLAIM`) | Sparse O(1) `_keptChildCounts` / `hasKeptChildren` in `Item.js`, lazy `Transaction._gcIds` GC+merge pass in `cleanupTransactions`, coalesced `releaseStackItems` + bounding-box `rekeepOverlappingUndoManagers` (`Item.js`, `Transaction.js`, `UndoManager.js`) + `BUG-UM-CLEAR-GC-LEAK` Parts A–K (incl. Audit R16 Bugs #2–#4 & 3-peer concurrent undo convergence) | 5k rewrites `um.clear()`/`destroy()` retained heap **`123.09 → 0.11–0.15 MB` (`-99.9%`, `deletedChars: 2.52M → 0`)**; 200×100 KB churn `um.clear()` **`35.68 → 0.12 MB` (`-99.7%`)**; `100× undo` `770.51 → 25.66 ms`; Audit R16 **CLEAN** |
| **`227df8b`** (`UNDO-STACK-BOUND`) | Configurable `UndoManagerOptions.maxStackSize` (default `Infinity`, runtime-mutable) with rolling FIFO eviction + instant sliding-window GC, lazy `StackItem#meta`/`#deletes` slimming, and coalesced `rekeepOverlappingUndoManagers` (`UndoManager.js`) + `9ah.11(A–E)` | 10k pure-typing retained heap **`8.38 → 1.22 MB` (`-85.4%`, ~69 B/StackItem)**; `5k_rewrites cap=500` flat **`0.46 MB`** (`cap=100` **`0.21 MB`**) |
| **`fbc87d4`** (Audit R17 Bugs 1–3) | `Item.info` `binary.BIT9` (`keptBoundary`) + `capKeptMerge = doc.gc` 4096-unit kept-tombstone merge cap + O(1) `skipUm` self-scan bypass; post-`clearStacks` liveness & `stack` rebind in `afterTransactionHandler`; `maxSize === 0` conflict-set reset (`Item.js`, `transaction-helpers.js`, `Transaction.js`, `UndoManager.js`) + `9ah.11(E1,F–H)` | `1000×10 KB cap=500`: **`1,619.5 → 17.2 ms` (`94×`)**; `5k_rewrites cap=500`: **`7,776.9 → 25.3 ms` (`307×`)**; `200×100 KB cap=100`: **`6,607.6 → 0.5 ms` (`13,215×`)**; `100× undo`: **`9.54 ms` (`80.8×`)**; closed reentrant `'stack-cleared'` leak |
| **`aba4e45`** (Audit R18) | Closed two surgical `BIT9` bypasses: `prevOpDeletes`-aware `keepDeletedItemsInScope` for `captureTimeout`-merged deletes (`didAdd === false`) and per-item `BIT9` preservation in `rekeepOverlappingUndoManagers` on sibling `clear()`/`destroy()` (`UndoManager.js`) + `9ah.11(I1,I2,J)` | Eliminated `captureTimeout` `insert+delete` & sibling-`destroy` `BIT9` collapses while keeping intra-`StackItem` delete compaction intact; Red-Team Audit R18 **`AUDIT VERDICT: CLEAN`** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`aba4e45` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Current (`aba4e45`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`buildMs` (112.8p / 68,833 structs)** | `1109 ms` | **`268–347 ms`** | **`-68.7%..-75.8%`** (**3.2×–4.1×**) | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`15.50 ms`** | **`-63.95%`** (**2.8×**) | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`23.38 ms`** | **`-55.79%`** (**2.3×**) | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`250.00 ms`** | **`-30.56%`** | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`234.00 ms`** | **`-37.60%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`18.09 MB`** | **`-68.55%`** (`-39.43 MB`) | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`19.19 MB`** | **`-63.05%`** (`-32.75 MB`) | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.98 MB`** | **`-31.21%`** | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.08 MB`** | **`-31.01%`** | PASS |

## 3. Quality & Verification Scorecard (100% GREEN at `aba4e45`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **43 / 43** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **85 / 86** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–18 **CLEAN** ✅.
- **Pending User Action**: Re-auth Windows Git Credential Manager so `127` local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
- **Next Big-Bucket Candidate**: `MERGE-STREAM` (`BlockSet.js` + `encoding.js` — eliminate throwaway `BlockSet`/`Map`/`BlockRange` allocations in `mergeUpdates`/`mergeUpdatesV2`).
