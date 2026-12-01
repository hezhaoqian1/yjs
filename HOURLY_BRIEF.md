# Yjs Hardening Lab — Milestone Brief (169 Commits | Audit R1–R19 CLEAN | `MERGE-STREAM` `-73%..-83%` Alloc | 1 MB Paste `37.9×` | Typing `-87.7%` Alloc | Undo GC `-99.9%` Heap & `maxStackSize`)

- **Updated**: 2026-12-01 14:28 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`169` commits incl. this docs refresh, HEAD `53030f9` + docs; `github` at `4b28c49` — `130` local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-024` (`HEAP-01..22`, Audit R1–R12 CLEAN) | `D-025` (UX Perf Wave #1, Audit R13–R14b CLEAN) | `D-026` (`LIVE-DELTA-2a/2b`, Audit R15 CLEAN) | `D-027` (Typing + 1 MB Paste + Undo GC & `maxStackSize`, Audit R16–R18 CLEAN) | `D-028` (`MERGE-STREAM` + `MERGE-STREAM-2`, Audit R19 **CLEAN**)

## 1. Commits #167–#168 Summary (`a0ea6c6..53030f9` — `MERGE-STREAM` & Red-Team Audit R19 CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`a0ea6c6`** (`MERGE-STREAM`) | Streaming `readBlockSetIntoRuns` + `writeMergedRuns` (zero throwaway `BlockSet`/`Map`/`BlockRange`/closures/single-run `refs[]`, inline forward-disjoint append onto `runs[0]`, shared read-only `ALL_IDS_FILTER`), streaming `readIdSetInto` (zero throwaway `IdSet`/`Map`/`IdRanges` + in-place contiguous `IdRange` coalescing), and `createSubStreamPool` / `readPooledSubStream` (9 disjoint 64 B pooled exact-length V2 sub-stream views eliminating `subarray` churn) (`UpdateDecoder.js`, `ids.js`, `BlockSet.js`, `encoding.js`) + Suite `9aj` (`44/44`) | 3,000-update server compaction (`bench_merge_updates.mjs`, 6/6 SHA-256 bit-exact): `v1_multi_8c_3000` **`3.11 → 0.81–0.86 MB` (`-72%..-74%`)**; `v2_multi_8c_3000` **`4.27 → 1.00–1.12 MB` (`-74%..-77%`)**; `v1_single_1c_3000` **`2.64 → 0.57 MB` (`-78.4%`)**; `v2_single_1c_3000` **`3.78 → 0.64–0.68 MB` (`-82%..-83%`)**; `v2_shuf_overlap_2400` **`4.39 → 1.90–1.96 MB` (`-55%..-57%`)**; `v1_heavy_del_2000` **`2.40 → 0.66–0.70 MB` (`-71%..-73%`)**; Audit R19 **CLEAN** |
| **`53030f9`** (`MERGE-STREAM-2`) | Wrapper-free `canonClient(c, clientCache)` returning primitive `number` + `originClient === client` / `rightOriginClient === client` fast path skipping `Map.get()` for real `random.uint53()` clientIDs; gated `subPool` on `n >= 4` so 2–3 update merges avoid 5 KB pool setup (`BlockSet.js`, `encoding.js`) + `9aj.4` `n=2, 3` parity | Real `uint53()` V2 3,000-update merge **`22.11 ms / 1.21 MB → 10.15 ms / 0.71 MB` (`2.18×`, `-41.3%` alloc)**; `v1_uint53_3000` **`0.91 → 0.70 MB` (`-23.1%`)**; `v2_pair_2000x` **`12.28 → 9.41 MB` (`-23.4%`)**; Audit R19b **CLEAN** |

## 2. Prior Wave Highlights (`b866a7d..aba4e45` — Typing + 1 MB Paste + Undo GC & `maxStackSize`, Audits R16–R18 CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`93a7d9c`** (`FAST-TYPING-TAIL`) | Eliminated `O(N²)` V8 `ConsString` flattening on `update` encoding via `BIT6` + tail hint (`Item.js`, `Transaction.js`, `encoding-helpers.js`) | 1 MB paste + 1k typing (`+update`): **`385.88 ms / 1,004.15 MB → 10.18 ms / 3.78 MB` (`37.9×`, `-99.6%` alloc)**; 1 MB chunked paste **`-98.8%` alloc** |
| **`8a45f46`** (`FAST-UNDO-1`) + **`c58c206`** + **`1781ac4`** | Zero-alloc `Doc.emit`, sorted `mergeIdSets`, lazy `StackItem#inserts` COW (`c58c206`), monotonic `_txSeq`/`_deltaSeq` live `YNode#delta` fix (`1781ac4`) | Realistic 25k typing (`obs+delta+update+UndoManager`): **`531.03 → 65.10 MB` (`-87.7%`)**; Audit R16 **CLEAN** |
| **`74cec82`** (`UNDO-GC-RECLAIM`) | Sparse O(1) `_keptChildCounts` / `hasKeptChildren`, lazy `Transaction._gcIds`, coalesced `releaseStackItems` | 5k rewrites `um.clear()`/`destroy()` heap **`123.09 → 0.11–0.15 MB` (`-99.9%`)**; 200×100 KB churn **`35.68 → 0.12 MB` (`-99.7%`)**; Audit R16 **CLEAN** |
| **`227df8b`** + **`fbc87d4`** + **`aba4e45`** (`UNDO-STACK-BOUND` + R17/R18) | Configurable `maxStackSize = Infinity`, lazy `StackItem#meta`/`#deletes`, `Item.info & BIT9` (`keptBoundary`) + 4096-unit `doc.gc` merge cap + O(1) `skipUm`, reentrant `'stack-cleared'` fix | 10k pure-typing heap **`8.38 → 1.22 MB` (`-85.4%`)**; `5k_rewrites cap=500` flat **`0.46 MB` / `25.3 ms` (`307×`)**; `200×100 KB cap=100` **`0.5 ms`**; `100× undo` **`9.54 ms` (`80.8×`)**; Audits R17–R18 **CLEAN** |

## 3. Quiet `perf-gate.js` v2 Scorecard (`53030f9` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Current (`53030f9`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`11.75–17.63 ms`** | **`-59%..-73%`** | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`15.50–29.38 ms`** | **`-44%..-71%`** | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`172–234 ms`** | **`-35%..-52%`** | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`187–265 ms`** | **`-29%..-50%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`19.86 MB`** | **`-65.48%`** | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`20.64 MB`** | **`-60.27%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.98 MB`** | **`-31.22%`** | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.09 MB`** | **`-31.00%`** | PASS |

## 4. Quality & Verification Scorecard (100% GREEN at `53030f9`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **44 / 44** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **85 / 86** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–19b **CLEAN** ✅.
- **Pending User Action**: Re-auth Windows Git Credential Manager so `130` local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
