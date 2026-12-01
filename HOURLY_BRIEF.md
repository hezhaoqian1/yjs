# Yjs Hardening Lab — Milestone Brief (176+ Commits | Audit R1–R23 CLEAN | Retained Heap `-37%..-52%` | `COLD-1` V2 Large-Text Alloc `-56.9%`)

- **Updated**: 2026-12-01 17:52 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`176` code commits through `5867917` + handoff docs; `github` at `4b28c49` — `137+` local commits pending Windows Git Credential Manager re-auth, base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-024` (`HEAP-01..22`, Audit R1–R12 CLEAN) | `D-025` (UX Perf Wave #1, Audit R13–R14b CLEAN) | `D-026` (`LIVE-DELTA-2a/2b`, Audit R15 CLEAN) | `D-027` (Typing + 1 MB Paste + Undo GC & `maxStackSize`, Audit R16–R18 CLEAN) | `D-028` (`MERGE-STREAM` + `MERGE-STREAM-2`, Audit R19–R19b CLEAN) | `D-029` (`HEAP-23..25` + R20 Proxy Fix + `SYNC-APPLY-1`, Audits R20–R22 CLEAN) | **Large-Doc Cold-Load Wave (`COLD-1` landed `5867917`, Audit R23 CLEAN; `COLD-2` in working tree)**

---

## 1. Full Memory & Incremental-Sync Optimization Round Totals (`1fd539e → 42c1877`, Audits R20–R22 CLEAN)

### 1A. Retained Heap Totals Across Real-World Documents (Post-GC, Identical Binary Payloads)

| Document Workload | Upstream `origin/main` (`15b0a62`) | Pre-Round (`1fd539e`) | **Current (`42c1877`)** | **This Round (`HEAP-23..25`)** | **Total vs Upstream (`15b0a62`)** |
|---|---:|---:|---:|---:|---:|
| **113p Rich-Text Doc** (`68,833` structs, 14 authors, links, `perf-gate` V1 / V2) | `15.96 / 16.07 MB` | `10.98 / 11.10 MB` | **`10.13 / 10.12 MB`** | **`-0.85 / -0.98 MB` (`-7.7% / -8.8%`)** | **`-5.83 / -5.95 MB` (`-36.6% / -37.0%`)** |
| **Large ProseMirror / Notion Block Tree** (`6,000` `YNode`s, `108,632` structs, 8 authors, V1 / V2) | `29.89 / 30.70 MB` | `18.87 / 19.09 MB` | **`15.87 / 15.87 MB`** | **`-3.00 / -3.22 MB` (`-15.9% / -16.9%`)** | **`-14.02 / -14.83 MB` (`-46.9% / -48.3%`)** |
| **Format-Heavy Wiki / Tech Spec** (`72,000` structs, `52,000` `ContentFormat` incl. `20k` link/highlight objs, V1 / V2) | `17.93 / 18.93 MB` | `11.48 / 12.42 MB` *(at `5ff5907`)* | **`9.35 / 9.36 MB`** | **`-2.13 / -3.06 MB` (`-18.6% / -24.6%`)** | **`-8.58 / -9.57 MB` (`-47.9% / -50.6%`)** |
| **ProseMirror / TipTap Object Marks Doc** (`57,500` structs, `40,000` `ContentFormat` incl. `22.5k` `{}` / link marks, V1 / V2) | `14.90 / 15.79 MB` | `9.94 / 10.47 MB` *(at `5ff5907`)* | **`7.54 / 7.54 MB`** | **`-2.40 / -2.93 MB` (`-24.1% / -28.0%`)** | **`-7.36 / -8.25 MB` (`-49.4% / -52.2%`)** |
| **10,000-Node Pure ProseMirror Tree** (`10k` `YNode`s, V1 / V2) | — | `6.32 / 6.67 MB` *(at `06da6f6`)* | **`4.02 / 4.27 MB`** | **`-2.30 / -2.40 MB` (`-36.4% / -36.0%`)** | **`YNode`: `320 → 104 B/node` (`-67.5%`)** |

- **Per-object physical floors achieved (Node v24 non-compressed x64 V8)**:
  - **`Item`**: `128 B → 120 B` (`-8 B/Item` via sparse `BIT10` + `_parentSubMap`, true V8 x64 `perf-gate <= 5%` physical floor).
  - **`YNode`**: `168 B` shallow + `152 B` eager `ObservableV2` `Map` (`320 B/node`) → **`104 B/node`** (`10` own slots, `-67.5%`; `Map` count on 10k-node docs `30,072 → 70`, `-99.8%`).
  - **`ContentFormat` (object marks)**: `52,000 → 17` distinct instances (`wiki_rich`) and `40,000 → 16` (`pm_marks`), converging V1 & V2 to identical minimal retained heaps (`9.35 / 9.36 MB`, `7.54 / 7.54 MB`) and `3.8×–5.2×` faster cold-load vs upstream.

### 1B. Live Incremental Sync Allocations (`SYNC-APPLY-1`, `42c1877`, 8/8 SHA-256 Bit-Exact)

| Live Sync Scenario | Before (`eb52132`) | **After (`42c1877`)** | **Alloc Reduction** |
|---|---:|---:|---:|
| **`v1_typing_2000`** (2,000 single-key V1 updates) | `7.34 MB` (`3,849 B/op`) | **`1.48 MB` (`777 B/op`)** | **`-79.8%` (5.0× less GC)** |
| **`v2_typing_2000`** (2,000 single-key V2 updates) | `9.54 MB` (`5,003 B/op`) | **`1.51 MB` (`794 B/op`)** | **`-84.1%` (6.3× less GC)** |
| **`v1_uint53_2000`** (real `random.uint53()` V1) | `7.81 MB` (`4,094 B/op`) | **`1.95 MB` (`1,022 B/op`)** | **`-75.0%` (4.0× less GC)** |
| **`v2_uint53_2000`** (real `random.uint53()` V2) | `10.70 MB` (`5,609 B/op`) | **`1.80 MB` (`944 B/op`)** | **`-83.2%` (5.9× less GC)** |
| **`v1_mixed_del_2000`** (inserts + deletes V1) | `7.28 MB` (`3,815 B/op`) | **`2.22 MB` (`1,164 B/op`)** | **`-69.5%` (3.3× less GC)** |
| **`v2_mixed_del_2000`** (inserts + deletes V2) | `9.64 MB` (`5,052 B/op`) | **`2.17 MB` (`1,136 B/op`)** | **`-77.5%` (4.4× less GC)** |
| **`v1_overlap_1000`** (overlapping prefix diffs V1) | `4.47 MB` (`4,687 B/op`) | **`0.88 MB` (`926 B/op`)** | **`-80.2%` (5.1× less GC)** |
| **`v2_overlap_1000`** (overlapping prefix diffs V2) | `5.71 MB` (`5,987 B/op`) | **`0.90 MB` (`944 B/op`)** | **`-84.2%` (6.3× less GC)** |

---

## 2. Commits #170–#174 Summary (`5ff5907..42c1877`)

| Commit | Scope | Key Outcome / Audit Verdict |
| :--- | :--- | :--- |
| **`5ff5907`** (`HEAP-23`) | Sparse `Item.parentSub` via `binary.BIT10` + `_parentSubMap` (`Item.js`, `encoding.js`, `transaction-helpers.js`, Suite `9ak`) | `Item` **`128 → 120 B`** (`-8 B/Item`, `-551 KB` on 68k structs), empty-string `''` key safe via `?? null`; Red-Team **CLEAN** |
| **`06da6f6`** + **`eb52132`** (`HEAP-24` + Audit R20 Fix) | Bounded flat plain-object `ContentFormat` flyweight (`256` cap independent of `512` primitive cap, bijective insertion-order signature, `copyShortString` + `Object.freeze`) + unified zero-alloc V1/V2 per-decoder byte-slice hit cache + R20 `Proxy` TOCTOU (`Object.is` + `v0..v3` pass-1 snapshot) & synthesized `toJSON` fix (`Item.js`, `UpdateDecoder.js`, `ynode.js`, Suite `5d`) | Eliminated `20k–22.5k` duplicate object `ContentFormat` + `Object` + string allocations (`-2.13..-3.06 MB` on format-heavy docs, `-340..-450 KB` on 113p doc, `-510/-480 KB` transient cold-load alloc); Red-Team **CLEAN** |
| **`db505bc`** (`HEAP-25`) | Slim `YNode` via `EMPTY_OBSERVERS_MAP` sentinel (override `on`/`off`/`emit`/`destroy`, zero-alloc 1-listener `emit`, throw-safe `destroy` without `super.destroy()`), packed Smi `_flags`, and lazy `_aux` with auto-release across all lifecycles (`ynode.js`, `Item.js`, `Transaction.js`, Suite `9al`) | `YNode` **`320 → 104 B/node`** (`-67.5%`), 10k ProseMirror tree **`-36%`** heap & `18–35%` faster load; Red-Team **CLEAN** |
| **`42c1877`** (`SYNC-APPLY-1`) | Recursion-safe V1/V2 decoder pool (`scrubUpdateDecoderV1`/`V2` before `transact`, strict identity keeping `TrustedUpdateDecoderV2` & custom decoders isolated), empty-DS zero-alloc peek (`readIdSetOrNull`) + lazy `unappliedDS`, zero-`BlockSet` `readUpdateStructs` (exact V2 RLE DoS fallback at `>= 1024`), zero-`knownState` prefix overlap trim & direct single-client integration (`UpdateDecoder.js`, `ids.js`, `BlockSet.js`, `encoding.js`, Suite `9am`) | Live incremental sync allocations **`-70%..-84.2%`** (`3,849→777 B/op` V1, `5,003→794 B/op` V2); all-time record `perf-gate` `v1.coldLoadCpuMs = 156 ms` (`-56.67%`) & `v1/v2.coldLoadAlloc = 18.59 / 18.77 MB`; Red-Team **CLEAN** |
| **`5867917`** (`COLD-1`) | Raw V2 UTF-8 on-demand streaming slices on internal pooled decoders (`>= 256 B` string table, atomic tail `validateRemainingRawUtf8`, split-surrogate `_rawPendingLowSurr`, `readContentJSON` & V2 RLE DoS parity) + zero-`Array#slice` power-of-2 `copyFlatStringSlice` (`UpdateDecoder.js`, `updates.js`, `ynode.js`, `encoding.js`, Suite `9an`) | 29.7 MB mixed EN+CJK+JSON V2 cold-load alloc **`232.7 → 100.3 MB` (`-56.9%`, `-132.4 MB`)**, CPU **`468.7 → 361.0 ms` (`-23.0%`)**; `perf-gate` `13/13 PASS` (`v2.coldLoadAlloc = 18.35–18.52 MB`); Red-Team R23 **CLEAN** |

---

## 2B. Large Tens-of-MB Cold-Load Wave Progress (`COLD-1`..`COLD-4`, Baseline `53f4296`)
- **Profiled 3 tens-of-MB archetypes (`profile_large_cold_load.mjs`)**:
  - `doc1` (`16.80 / 12.87 MB`, `712,587` structs, `212k` deleted): `1,036.8 / 1,048.4 ms` baseline — `findIndexSS` (`36%`) + `getMissing` (`6–8%`) + DeleteSet/GC/TryMerge (`10–12%`).
  - `doc2` (`16.80 / 12.71 MB`, `790,917` structs, `45,000` `YNode`s): `1,339.5 / 1,443.0 ms` baseline — `_getItemCleanEndRaw` + `findIndexSS` (`37%`) + `getMissing` (`6.5%`) + `addChangedTypeToTransaction` (`3.4–4.9%`, `10.9 MB`) + `StructStore.add` growth (`21.4 MB`).
  - `doc3` (`30.72 / 29.74 MB`, `222,035` structs, EN+CJK+30k JSON): `393.6 / 468.7 ms` (`99.8 / 232.7 MB` alloc) → after **`COLD-1` (`5867917`)**: V2 **`361.0 ms`** (`-23.0%`), alloc **`100.3 MB`** (`-56.9%`, matching V1).
- **In-Progress / Queued**: `COLD-2` (DeleteSet/GC/TryMerge monotone gallop + O(N) range compaction + cold-load `skipCoveredByTx`) staged in working tree (see `MEMORY.md` handoff), followed by `COLD-3` (`StructBTree` read-only descent + fused `getMissing` + batch stride-32 clock index) and `COLD-4` (unobserved cold-load `_skipChanged` + `StructStore` `_batchLens` pre-sizing), then `stash@{0}` (`ENCODE-SV-FAST`).

---

## 3. Quiet `perf-gate.js` v2 Scorecard (`42c1877` vs Upstream Baseline `15b0a62` / `a7844be`)

| Metric | Baseline | Current (`42c1877`) | Delta | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`13.50 ms`** | **`-68.60%`** | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`19.50 ms`** | **`-63.12%`** | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`156.00 ms`** | **`-56.67%`** | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`249.00 ms`** | **`-33.60%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`18.59 MB`** | **`-67.67%`** | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`18.77 MB`** | **`-63.86%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.13 MB`** | **`-36.57%`** | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`10.12 MB`** | **`-37.00%`** | PASS |

## 4. Quality & Verification Scorecard (100% GREEN at `5867917`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **48 / 48** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **85 / 86** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–23 **CLEAN** ✅.
- **Session Handoff (2026-12-01)**: See top of [MEMORY.md](file:///D:/oss-labs/yjs/MEMORY.md) for full handoff covering `COLD-2` working-tree WIP (5 files), `stash@{0}` (`ENCODE-SV-FAST`), cached large-doc fixtures, and next steps (`COLD-2` → `COLD-3` → `COLD-4`).
- **Pending User Action**: Re-auth Windows Git Credential Manager so local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
