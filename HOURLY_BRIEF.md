# Yjs Hardening Lab — Milestone Brief (100 Commits | Audit R4 CLEAN | Cold-Load Allocs `-61.1%/-55.5%` | Retained `-23.6%/-23.4%` | `AUDIT-08` DoS Closed)

- **Updated**: 2026-11-30 01:08 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`101` commits incl. this docs refresh, HEAD `79bb83e`; `github` at `4b28c49` — 62 local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020` (`HEAP-01..06` retained heap wave) | `D-021` (`AUDIT-08b1/b2` worst-case DoS closure, `HEAP-07..09` cold-load allocation floor, Audit R4/4b/4c/4d CLEAN, pivot to `src/utils/updates.js`)

## 1. Commits #91–#100 Summary (`a4537c9..79bb83e`)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`a4537c9`** (`AUDIT-08b1`) | Copy-on-split in `applyDeleteSet` (`src/utils/ids.js`) + `invariants.js` `String(s.parent)` $O(N^2)$ fix | `BUG-AUDIT-08B1-APPLYDS-SPLICE`: Part A `2374.5 → 26.3 ms` (**90×**), Part B `831.6 → 19.6 ms` (**42×**); Audit R4 **CLEAN** |
| **`4f99f76`** | Separate `J8` purple span from `O3(red)` in `BUG-COLLAB-02` | Eliminated false YATA gap collision in `J8` fixture; restored `67/68` reproducers |
| **`8079420`** (`HEAP-07`) | Reuse format Maps in `cleanupYTextFormatting` (`Transaction.js`) + Suite 9f | Eliminated `38,095` `map.copy` allocs: `v1/v2.coldLoadAlloc` **`-8.4 / -8.8 MB`**; Audit R4 **CLEAN** |
| **`54781fe`** (`HEAP-08`) | Eliminate closure, `ID`, `softFrame`, and conflict-`Set` churn (`encoding.js`, `Item.js`) + Suite 9g | Single-sibling fast path + flat DFS arrays + scratch `missingId`: `v1/v2.coldLoadAlloc` **`-6.7 / -6.5 MB`**; Audit R4 **CLEAN** |
| **`b985957`** (`AUDIT-08b2`) | `StructBTree` lazy batch promotion + deferred linear `skips` rebuild (`StructStore.js`, `Skip.js`, `encoding.js`, `Item.js`, `transaction-helpers.js`) | Closed all worst-case `StructStore`/Skip/reverse-split $O(N^2)$ DoS vectors (`BUG-AUDIT-08B2-BTREE-DOS` Parts A–E); Audit R4 **CLEAN** |
| **`8e05631`** (`HEAP-09`) | Zero-subarray ASCII `readFastVarString` (0..64B pooled) + exact nested arrays in `UpdateDecoder.js` + Suite 9h | `v1/v2.coldLoadAlloc` **`-10.6 / -3.7 MB`** (`22.39 / 23.10 MB` — within `1.8×` of retained heap!); Audit R4b **CLEAN** |
| **`1fb17e1` / `dc5d393` / `79bb83e`** (Audit R4/4b/4c P1) | Hardened `refreshRemoteDeletedClosers` (`sawLiveLocalNonCloser` + `firstRestoredExternal`) & `recordRemoteDeletedClosers` (`UndoManager.js`) + `BUG-COLLAB-02` `J9`–`J17` | Closed all 5 P1 edge cases from Audit R4/4b/4c (live format barriers, coalesced closers, split-tx `R2+R3`, Ordering B, remote unformat-to-`null`); Audit R4d **CLEAN** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`79bb83e` vs v2 Baseline `a7844be` & Original Baseline)

| Metric | Original Baseline | v2 Baseline (`a7844be`) | Current (`79bb83e`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | — | `43.00 ms` | **`17.50 ms`** | **`-59.30%`** | PASS |
| **`v2.encodeCpuMs`** | — | `52.88 ms` | **`19.63 ms`** | **`-62.88%`** | PASS |
| **`v1.coldLoadCpuMs`** | — | `360.00 ms` | **`140.00 ms`** | **`-61.11%`** | PASS |
| **`v2.coldLoadCpuMs`** | — | `375.00 ms` | **`250.00 ms`** | **`-33.33%`** | PASS |
| **`v1.coldLoadAlloc`** | — | `57.52 MB` | **`22.39 MB`** | **`-61.08%`** | PASS |
| **`v2.coldLoadAlloc`** | — | `51.94 MB` | **`23.10 MB`** | **`-55.52%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `17.22 MB` | `15.96 MB` | **`12.20 MB`** | **`-23.55%`** (`-29.2%` vs orig) | PASS |
| **`v2.coldLoadRetainedHeap`** | `18.02 MB` | `16.07 MB` | **`12.32 MB`** | **`-23.35%`** (`-31.6%` vs orig) | PASS |

## 3. Cold-Load Memory Floor Reached (`HEAP-01..09`)
- **Retained heap (`12.20 / 12.32 MB`)**: `99.3%` irreducible (`Item` `8.40 MB`, `(string)` `1.40 MB`, `ContentString` `1.16 MB`, `(array)` `717 KB`, `Object` `422 KB`; `ID = 0`, `ContentDeleted = 0`).
- **Transient cold-load allocations (`22.39 / 23.10 MB`)**: Cut by **`-35.1 / -28.8 MB` (`-61.1% / -55.5%`)** down to `1.8×` retained heap; remaining sampled allocations (`8.65 / 8.99 MB`) are live `Item` (`3.54 MB`), UTF-16 text (`1.47–1.85 MB`), `ContentString` (`0.82 MB`), `StructStore.add` packed growth (`0.81 MB`), and `readBlockSet` (`0.70–0.77 MB`).

## 4. Verification Scorecard (100% GREEN at `79bb83e`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **16 / 16** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **68 / 69** (only deferred `BUG-RT-2` / `#830`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–4d **CLEAN** ✅.
- **Next Priority Track**: Profile and optimize **`src/utils/updates.js`** (`mergeUpdates` / `mergeUpdatesV2` / `diffUpdate` / `diffUpdateV2` / `convertUpdateFormatV1ToV2` / `V2ToV1` — currently `26.8–46.9 ms` and `5.4–10.1 MB/iter` on the 112.8p doc, plus multi-update server compaction scaling at `K = 500..2,000` incremental updates).
