# Yjs Hardening Lab — Milestone Brief (140 Commits | Audit R1–R11 CLEAN | V1/V2 Encode `-72.7%/-66.9%` | Cold-Load CPU `-52.5%/-54.1%` | Allocs `-68.3%/-63.3%` | Retained Heap `-31.3%/-31.0%`)

- **Updated**: 2026-11-30 14:20 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`140` commits incl. this docs refresh, HEAD `cb3e6eb` + docs; `github` at `4b28c49` — `101` local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-023` (Audit R1–R10b + Retrospective Audit CLEAN, `overlong-varUint` 100% hardened) | `D-024` (`HEAP-18..21` big-bucket wave + V8 `PACKED_ELEMENTS` lesson, Audit R11 **CLEAN**)

## 1. Commits #135–#139 Summary (`c76b9ea..cb3e6eb` — Heap Big-Bucket Wave, Audit R11 CLEAN)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`c76b9ea`** (`HEAP-18`) | Single-buffer zero-copy assembly in `UpdateEncoderV2.prototype.toUint8Array()` (`UpdateEncoder.js`) + Suite 9x | Eliminates 4× V2 payload copies & pure-ASCII `sarr.join('')` (`v2.encodeCpuMs` down to **`17.50 ms`**, `-66.9%`); Audit R11 **CLEAN** |
| **`acdcbb8`** (`HEAP-18b`) | Direct `writeDeleteSetFromStructStore` (`ids.js`, `encoding.js`), `sorted=true` on StructStore/diff `IdSet`s, single-alloc `IdRanges.getIds()` merge + Suite 9y | Eliminates throwaway `IdSet` + thousands of `IdRange`s per encode (`v1.encodeCpuMs` **`11.75 ms`**, `-72.7%`); Audit R11 **CLEAN** |
| **`54dfcbe`** (`HEAP-21`) | Lazy `YNode._eH` / `_dEH` + shared frozen `EMPTY_SEARCH_MARKERS` sentinel + zero-alloc `typeListPushGenerics` (`ynode.js`, `Transaction.js`) + Suite 9z | Eliminates 2 `EventHandler`s + 3 `Array`s per un-observed/un-indexed `YNode` (`~1.9–2.2 MB` retained heap saved per 10k tree nodes); Audit R11 **CLEAN** |
| **`587f1e8`** (`HEAP-20`) | Lazy `Transaction` containers (`deleteSet`, `cleanUps`, `changedParentTypes`, `meta`, `subdocsAdded/Removed/Loaded`) + zero-alloc empty-DS update emit (`Transaction.js`, `encoding-helpers.js`) + Suite 9aa | Eliminates 7 container allocations (~72% per-tx allocs) and empty `tryGcDeleteSet`/`tryMerge` on pure-insert edits; Audit R11 **CLEAN** |
| **`cb3e6eb`** (`HEAP-19`) | Monomorphic `PACKED_ELEMENTS` (`new Array(n).fill(null)`) pre-sizing in `readBlockSet` & `concatDisjointRuns` (`BlockSet.js`) + Suite 9ab | Eliminated V8 `HOLEY_ELEMENTS` polymorphism (`v2.coldLoadCpuMs` **`360 → 172 ms`**, matching V1 `171 ms`!) & cut cold-load allocs **`-1.6 MB`** to **`18.24 / 19.08 MB`**; Audit R11 **CLEAN** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`cb3e6eb` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Current (`cb3e6eb`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`11.75 ms`** | **`-72.67%`** (**3.7×**) | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`17.50 ms`** | **`-66.91%`** (**3.0×**) | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`171.00 ms`** | **`-52.50%`** (**2.1×**) | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`172.00 ms`** | **`-54.13%`** (**2.2×**, matches V1) | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`18.24 MB`** | **`-68.28%`** (`-39.28 MB`) | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`19.08 MB`** | **`-63.27%`** (`-32.86 MB`) | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.97 MB`** | **`-31.27%`** (`-36.3%` vs orig) | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.08 MB`** | **`-31.03%`** (`-38.5%` vs orig) | PASS |

## 3. Fresh V8 Heap Snapshot (`heap-profile.js` at `cb3e6eb`, 112.8p / 68,833 structs)
- **Pre-GC Peak Heap**: **`15.11 MB`** | **Post-GC Retained**: **`10.96 MB`** (`167 B/struct`, Process RSS **`104.89 MB`**).
- **Retained Breakdown**: `Item` (`68,833 × 128 B` = `8.40 MB`, `73.2%`), `(string)` (`1.33 MB`, `11.6%`), `(array)` (`716.6 KB`, `6.1%`), user `Object` (`424.9 KB`, `3.6%`), every other constructor `< 1%`. **0** live `ID`, **0** `ContentString`, **0** `ContentDeleted`.

## 4. Quality & Verification Scorecard (100% GREEN at `cb3e6eb`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **36 / 36** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **83 / 84** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–11 **CLEAN** ✅.
- **Pending User Action**: Re-auth Windows Git Credential Manager so `101` local commits (`4b28c49..HEAD`) can push cleanly to `github/ai-lab/yjs-hardening`.
- **Next Optional Big-Bucket Candidate**: **`HEAP-22`** — lazy `YNode._map` (`~1.2 MB` additional retained heap saved per 10k attribute-free pure-text/list `YNode`s in ProseMirror/Tiptap/YXml trees), pending scope/safety audit.
