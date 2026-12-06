# Upstream PR Drafts — Large-Document Performance & Memory Series (`@y/y` v14)

> **Status**: Local-only drafts on branch `ai-lab/yjs-hardening` (base: upstream `origin/main` `15b0a62` = `@y/y` `14.0.0-rc.30`; verified **0 new upstream commits** after `rc.30` on `2026-12-07`, 0 conflicts). Not pushed to upstream.

Each draft in this directory is scoped as an **independent, single-concern upstream PR** so maintainers can review, debate, or cherry-pick each optimization on its own merits without any rejected PR blocking the others.

---

## PR Index, Dependencies & Clean-Upstream (`15b0a62`) Verification Matrix

> **Verification rule**: A PR is marked **`✅ Standalone 15b0a62 Verified`** ONLY after its standalone patch was actually applied to a clean detached worktree of upstream `origin/main` (`15b0a62`) and individually passed `standard` (0), `tsc --noEmit --preserveSymlinks --skipLibCheck` (0), `dpdm` (0 cycles), unmodified official `NODE_ENV=development tests/index.js` (**`353 / 353 PASS`**), and V1/V2 SHA-256 wire parity.

| # | Draft File | Local Commit(s) | Focus | Cross-PR Dependency | Clean `15b0a62` Standalone Status | Primary User Impact |
|---|---|---|---|---|---|---|
| 1 | [01-encode-v2-fast.md](01-encode-v2-fast.md) | `6fec7af` | V2 server full & reconnect encode | **None** (needs rebase onto `15b0a62` `Item.id`) | ⏳ Branch-verified `353/353` (rebase pending) | V2 full encode **`1.84×–2.51×`** faster, **`-73%` to `-87%`** transient alloc |
| 2 | [02-diff-stream-1.md](02-diff-stream-1.md) | `43f9ee3` | Zero-`Item` streaming `diffUpdate` / `diffUpdateV2` | Optional synergy with PR #1 (`outStrBytes === null` supported) | ⏳ Branch-verified `353/353` (rebase pending) | Stateless `diffUpdateV2` `0%` **`1.80×–2.54×`** faster (**`2.77×–3.09×`** w/ PR #1), **`-83%` to `-90%`** alloc |
| 3 | [03-gc-merge-1.md](03-gc-merge-1.md) | `e455750` | Deferred `BIT11` GC coalescing & K-way `IdSet` tournament | **None** (needs rebase onto `15b0a62` `Item.id`) | ⏳ Branch-verified `353/353` (rebase pending) | Bulk 50% subtree delete **`1.53×–1.89×`** faster (**`-49%` to `-57%`** alloc); `mergeIdSets` 800k **`6.08×`** faster |
| 4 | [04-mem-item-1.md](04-mem-item-1.md) | `3a205a8` | Compact 9-field (`96 B`) `Item` layout (`BIT12–BIT15`) | Requires flat `Item` `_client`/`_clock` prerequisite on `15b0a62` | ⏳ Branch-verified `353/353` (rebase pending) | Loaded doc retained heap **`-13.9 to -15.5 MB`** (**`-12%` total / `-17%` to `-20%` `Item`**) |
| 5 | [05-mem-any-1.md](05-mem-any-1.md) (+ [patch](patches/05-mem-any-1.patch)) | `f0825d9` | Compact len-1 `ContentAny` without `[val]` wrapper array | **None** (3 files: `Item.js`, `ynode.js`, `updates.js`, `+237/-19`) | **🚀 Submit-Ready (`15b0a62` `353/353 PASS`)** | Direct `15b0a62` heap **`-8.39 MB (-38.2%)` `maps50k` / `-1.41 MB (-24.5%)` `tree2k` / `-5.05 MB` `doc3` / `-2.96 MB` `doc2`** |
| 6 | [06-mem-map-1.md](06-mem-map-1.md) | `7f70aec` + `854ff5f` | Lazy `EMPTY_YMAP` & `88 B` 4-slot `SmallYMap` + leak-free iterators | **None** (2 files: `Item.js`, `ynode.js`) | **✅ Standalone `15b0a62` `353/353 PASS`** | Direct `15b0a62` heap **`-6.56 MB` `doc2` / `-220 KB` `tree2k`**; `1.14×–1.9×` attr ops; `0/50` doc leaks |
| 7 | [07-mem-str-1-2.md](07-mem-str-1-2.md) | `5931f98` + `84668c1` + `854ff5f` | Per-decoder bounded `SLRU-2` ASCII interning & `SlicedString` detach | **None** (3 files: `UpdateDecoder.js`, `BlockSet.js`, `updates.js`) | **✅ Standalone `15b0a62` `353/353 PASS`** | Direct `15b0a62` total (`heap+ext`) **`-21.68 MB` `doc1` / `-24.62 MB` `doc2` / `-13.12 MB` `doc3`** (`-33.48 MB` pinned ext!) |
| 8 | [08-mem-id-1.md](08-mem-id-1.md) | `83f788e` + `854ff5f` | 12-bit `clientIdx` in `Item#info` & `8/22` `oSame_rCross` Smi pack | **Stacks on PR #4 (`MEM-ITEM-1`)** | ⏳ Branch-verified `353/353` (stacks on PR #4) | **`-2.40 MB` `doc2` / `-2.23 MB` `doc1`** (`ID → 0`, `Pair -96.8%..-99.9%`); `Item` stays `96 B` |
| 9 | [09-typing-1-2.md](09-typing-1-2.md) | `029d319` + `415869c` | Nested change-render early-exit, fmt single-insert & pooled tx encoders | Part B (encoder pool) standalone; Part A builds on change-render | ⏳ Branch-verified `353/353` (rebase pending) | `doc2` 45k nested typing **`272× / 180×`** (`6.76 ms → 25 µs`); fmt typing **`1.5×–2.4×`** (`-49%..-78%` alloc) |

---

## Verified Standalone-on-`15b0a62` Upstream Port Results (`PR #5`, `PR #6`, `PR #7`)

Each standalone patch below was applied to a clean detached worktree of upstream `origin/main` (`15b0a62`), validated in complete isolation (`standard` 0, `tsc --noEmit --preserveSymlinks --skipLibCheck` 0, `dpdm` 0 cycles, `NODE_ENV=development node ./tests/index.js` **`353 / 353 PASS`**, `git apply --check` exit `0`), and benchmarked in isolated `--expose-gc` subprocesses against vanilla `15b0a62`:

| Patch (Files / Diff) | `standard` / `tsc` / `dpdm` | Upstream `353` Tests | Direct Upstream `15b0a62` Memory Delta (Exact V1/V2 SHA-256) |
|---|:---:|:---:|---|
| **PR #5 `MEM-ANY-1` 🚀 Submit-Ready** ([patch](patches/05-mem-any-1.patch), `Item.js`, `ynode.js`, `updates.js`, `+237/-19`) | **0 / 0 / 0** | **`353 / 353 PASS`** (`33.4s`) | 5-rd interleaved vs vanilla `15b0a62`: `maps50k` `21.99 → 13.60 MB` (**`-8.39 MB / -38.2%`**, wall `-11.9%`); `tree2k` `5.75 → 4.34 MB` (**`-1.41 MB / -24.5%`**, CPU `-14.7%`); `doc2` `221.25 → 218.30 MB` (**`-2.96 MB`**, wall `-17.3%`); `doc3` `74.12 → 69.07 MB` (**`-5.05 MB / -6.8%`**) |
| **PR #6 `MEM-MAP-1`** (`Item.js`, `ynode.js`, `+1044/-26`) | **0 / 0 / 0** | **`353 / 353 PASS`** (`33.2s`) | `doc2` `221.19 → 214.63 MB` (**`-6.56 MB`**); `tree2k` `5.77 → 5.55 MB` (**`-220 KB`**); `0/25` doc leaks; exact `0→1`/`4→5` live iter |
| **PR #7 `MEM-STR-1+2`** (`UpdateDecoder.js`, `BlockSet.js`, `updates.js`, `+835/-12`) | **0 / 0 / 0** | **`353 / 353 PASS`** (`2m38s`) | Total (`heapUsed + external`): `doc1.v2` `177.07 → 155.39 MB` (**`-21.68 MB`**); `doc2.v2` `226.84 → 202.22 MB` (**`-24.62 MB`**); `doc3.v2` `105.49 → 92.37 MB` (**`-13.12 MB`**, eliminates **`33.48 MB`** pinned `TextDecoder` `external` buffer!); `doc3.v1` `101.66 → 94.43 MB` (**`-7.23 MB`**); `tree2k` `5.77 → 5.40 MB` (**`-0.37 MB`**) |

*(Note: PR #5 and PR #6 share only a 1-line import addition in `src/ynode.js` when stacked together; PR #7 is 100% file-disjoint from PR #6 and touches only 2 lines in `updates.js` separate from PR #5.)*

---

## Shared Benchmark Methodology & Fixtures

All before/after numbers across the PR drafts were collected under the same strict harness:
- **Environment**: Node.js `v24.19.0` (`win32-x64`), strictly single active benchmark process (`D-001`), GC isolated (`--expose-gc`), `NODE_ENV` unset during benchmarks.
- **Interleaved Subprocess Protocol**: Multi-round balanced interleaved A/B (or 3-way A/B/C) runs in fresh subprocesses against a detached `git worktree` of the immediate pre-cut commit, reporting both wall-time and `process.cpuUsage()` medians.
- **Memory Accounting**:
  - *Transient allocation*: V8 `HeapProfiler` sampling (`4 KiB` interval), capturing all allocations including Minor/Major GC'd temporary objects.
  - *Retained memory*: Real V8 `v8.getHeapSnapshot()` self-size breakdown + post-double-GC `process.memoryUsage()` (`heapUsed` + `external`).
- **Real-Scale Fixtures**:
  - `doc1`: `16.8 MB` V1 / `12.9 MB` V2, `712,587` structs (multi-client rich text with heavy mid-doc edits & `29.8%` tombstones).
  - `doc2`: `16.8 MB` V1 / `12.7 MB` V2, `790,917` structs (`45k` nested `YNode` trees + `15k` map attributes + rich text).
  - `doc3`: `30.7 MB` V1 / `29.7 MB` V2, `222,035` structs (large CJK text + 30k JSON comments).
  - `perf112p` (`perf-gate.js` realistic scale): `~112.8` pages, `259,372` chars, `68,833` structs (`1.38 MB` V1 / `1.09 MB` V2).
  - `tree2k` / `--tree`: `2,000` attributed `<p>` paragraphs (`2,252` `YNode`s, `2,250` 1–4-key maps, `14.9k` structs).
  - `uint53_20k`: 10 concurrent `uint53` clients (`> 2^52`) validating zero V8 `HeapNumber` map-transition leaks.

---

## Shared Verification & Compatibility Standard

Every PR in this series independently satisfies the full verification matrix:
- **Zero wire-format changes**: 100% V1, V2, DeleteSet, and Delta SHA-256 bit-exact parity (`10/10` locked oracle digests + `doc1`/`doc2`/`doc3`/`tree2k` + randomized multi-client fuzzers).
- **Zero dependency or hygiene regressions**: 0 new dependencies, 0 circular dependencies (`npx dpdm --circular --exit-code circular:1 src/index.js`), 0 `standard` lint issues, 0 `tsc --noEmit` errors, 0 new `@ts-ignore`/`eslint-disable`/`any` in `src/`.
- **Full test & regression suite**: Official Yjs suite (`NODE_ENV=development node ./tests/index.js`: **353 / 353 PASS**, unmodified upstream contract — `D-058` Option B), wire-compatibility oracle (`tests/lab/wire-compat-oracle.js`: up to **86 / 86 PASS**), UndoManager/GC & IdSet/BlockSet property fuzzers (**4/4 + 16/16 PASS**), quiet solo `perf-gate.js` (`<= 5%` max regression, **13 / 13 PASS**), and independent read-only red-team diff audits (`VERDICT: APPROVE`).

### Cumulative `perf-gate.js` Progression vs Upstream `15b0a62` (Median-of-5)

| Metric (`~112.8p`, 68.8k structs) | Upstream (`15b0a62`) | After PR #1–#4 (`3a205a8`) | After PR #5 (`f0825d9`) | After PR #6 (`7f70aec`) | After PR #7a (`5931f98`) | After PR #8 (`83f788e`) | **After PR #7b + R63b (`854ff5f`)** | Delta vs Upstream |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | exact | exact | exact | exact | **exact (`3/3`)** | **`0%`** |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `13.63 / 11.63 ms` | `25.50 / 25.50 ms` | `25.38 / 35.25 ms` | `23.50 / 27.25 ms` | `23.50 / 25.50 ms` | **`23.50 / 29.25 ms`** | **`-45.4% / -44.7%`** |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `171.0 / 235.0 ms` | `280.0 / 375.0 ms` | `359.0 / 375.0 ms` | `359.0 / 360.0 ms` | `360.0 / 375.0 ms` | **`359.0 / 343.0 ms`** | **`-0.3% / -8.5%`** |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `15.88 / 15.95 MB` | `13.63 / 13.52 MB` | `13.37 / 13.28 MB` | `12.57 / 12.72 MB` | `12.59 / 12.51 MB` | **`12.53 / 12.49 MB`** | **`-78.2% / -76.0%`** |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.83 / 8.77 MB` | `8.67 / 8.69 MB` | `8.67 / 8.67 MB` | `7.94 / 7.93 MB` | `7.70 / 7.71 MB` | **`7.71 / 7.70 MB`** | **`-51.7% / -52.1%`** |

### Cumulative Real-Scale Total Retained Memory (`heapUsed + external`, Upstream `15b0a62` → `854ff5f`)

| Fixture | Vanilla `15b0a62` (`heap + ext = Total`) | Branch `HEAD` (`854ff5f`) | Total Reduction |
|---|---:|---:|---:|
| **`doc1.v2`** (`713k` structs) | `170.43 + 6.64 = 177.07 MB` | **`71.91 MB`** | **`-105.16 MB` (`-59.4%`)** |
| **`doc2.v2`** (`791k` structs) | `221.25 + 5.59 = 226.84 MB` | **`90.65 MB`** | **`-136.19 MB` (`-60.0%`)** |
| **`doc3.v2`** (`222k` structs) | `72.01 + 33.48 = 105.49 MB` | **`65.20 MB`** | **`-40.29 MB` (`-38.2%`)** |
| **`perf112p`** (`68.8k` structs) | `15.96 / 16.07 MB` | **`7.71 / 7.70 MB`** | **`-8.25 / -8.37 MB` (`-51.7% / -52.1%`)** |
