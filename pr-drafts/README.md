# Upstream PR Drafts — Large-Document Performance & Memory Series (`@y/y` v14)

> **Status**: Local-only drafts on branch `ai-lab/yjs-hardening` (base: upstream `origin/main` `15b0a62` = `@y/y` `14.0.0-rc.30`). Not pushed.

Each draft in this directory is scoped as an **independent, single-concern upstream PR** so maintainers can review, debate, or cherry-pick each optimization on its own merits without any rejected PR blocking the others.

---

## PR Index & Independence Matrix

| # | Draft File | Local Commit | Focus | Cross-PR Dependency | Primary User Impact |
|---|---|---|---|---|---|
| 1 | [01-encode-v2-fast.md](01-encode-v2-fast.md) | `6fec7af` | V2 server full & reconnect encode | **None** (standalone) | V2 full encode **`1.84×–2.51×`** faster, **`-73%` to `-87%`** transient alloc |
| 2 | [02-diff-stream-1.md](02-diff-stream-1.md) | `43f9ee3` | Zero-`Item` streaming `diffUpdate` / `diffUpdateV2` | Optional fast-path synergy with PR #1 (`outStrBytes === null` fallback already tested & supported) | Stateless `diffUpdateV2` `0%` **`1.80×–2.54×`** faster (**`2.77×–3.09×`** with PR #1), **`-83%` to `-90%`** alloc |
| 3 | [03-gc-merge-1.md](03-gc-merge-1.md) | `e455750` | Deferred `BIT11` GC coalescing & K-way `IdSet` tournament | **None** (standalone) | Bulk 50% subtree delete **`1.53×–1.89×`** faster (**`-49%` to `-57%`** alloc); `mergeIdSets` 800k **`6.08×`** faster |
| 4 | [04-mem-item-1.md](04-mem-item-1.md) | `3a205a8` | Compact 9-field (`96 B`) `Item` layout (`BIT12–BIT15`) | **None** (standalone; adapts cleanly to upstream `Item` & `encoding-helpers`) | Loaded doc retained heap **`-13.9 to -15.5 MB`** (**`-12%` total / `-17%` to `-20%` `Item`**); `perf-gate` **`-12.9%`** on top of prior savings |

---

## Shared Benchmark Methodology & Fixtures

All before/after numbers across the 4 PR drafts were collected under the same strict harness:
- **Environment**: Node.js `v24.19.0` (`win32-x64`), strictly single active benchmark process, GC isolated (`--expose-gc`), `NODE_ENV` unset during benchmarks.
- **Interleaved Subprocess Protocol**: 3-round interleaved A/B (or 3-way A/B/C) runs (`A, B, B, A, A, B`) in fresh subprocesses against a detached `git worktree` of the immediate pre-cut commit, reporting median-of-3.
- **Memory Accounting**:
  - *Transient allocation*: V8 `HeapProfiler` sampling (`4 KiB` interval), capturing all allocations including Minor/Major GC'd temporary objects.
  - *Retained heap*: Real V8 `v8.getHeapSnapshot()` self-size breakdown + post-double-GC `process.memoryUsage().heapUsed`.
- **Real-Scale Fixtures**:
  - `doc1`: `16.8 MB` V1 / `12.9 MB` V2, `712,587` structs (multi-client rich text with heavy mid-doc edits & `29.8%` tombstones).
  - `doc2`: `16.8 MB` V1 / `12.7 MB` V2, `790,917` structs (`45k` nested `YNode` trees + map attributes + rich text).
  - `doc3`: `30.7 MB` V1 / `29.7 MB` V2, `222,035` structs (large CJK text + JSON / map payloads).
  - `perf112p` (`perf-gate.js` realistic scale): `~112.8` pages, `259,372` chars, `68,833` structs (`1.38 MB` V1 / `1.09 MB` V2).
  - `uint53_20k`: 10 concurrent `uint53` clients (`> 2^52`) validating zero V8 `HeapNumber` map-transition leaks.

---

## Shared Verification & Compatibility Standard

Every PR in this series independently satisfies the full verification matrix:
- **Zero wire-format changes**: 100% V1, V2, DeleteSet, and Delta SHA-256 bit-exact parity (`13/13` locked digests + all large fixtures + randomized multi-client fuzzers).
- **Zero dependency or hygiene regressions**: 0 new dependencies, 0 circular dependencies (`npx dpdm --circular --exit-code circular:1 src/index.js`), 0 `standard` lint issues, 0 `tsc --noEmit` errors, 0 new `@ts-ignore`/`eslint-disable`/`any` in `src/`.
- **Full test & regression suite**: Official Yjs suite (`NODE_ENV=development node ./tests/index.js`: **353 / 353 PASS**), dedicated wire-compatibility oracle (`tests/lab/wire-compat-oracle.js`: up to **55 / 55 PASS**), UndoManager/GC & IdSet/BlockSet property fuzzers (**100% PASS**), quiet `perf-gate.js` (`<= 5%` max regression, **13 / 13 PASS**), and an independent read-only red-team diff audit (`VERDICT: APPROVE`).

### Cumulative `perf-gate.js` Progression vs Upstream `15b0a62` (Median-of-5)

| Metric (`~112.8p`, 68.8k structs) | Upstream (`15b0a62`) | After PR #1 | After PR #2 | After PR #3 | After PR #4 | Delta vs Upstream |
|---|---:|---:|---:|---:|---:|---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | exact | exact | **exact (`3/3`)** | **`0%`** |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 9.88 ms` | `13.75 / 13.75 ms` | `13.63 / 13.63 ms` | **`13.63 / 11.63 ms`** | **`-68.3% / -78.0%`** |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `204.0 / 192.0 ms` | `204.0 / 187.0 ms` | `140.0 / 203.0 ms` | **`171.0 / 235.0 ms`** | **`-52.5% / -37.3%`** |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.36 / 16.22 MB` | `16.38 / 16.28 MB` | `16.35 / 16.53 MB` | **`15.88 / 15.95 MB`** | **`-72.4% / -69.3%`** |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `10.11 / 10.11 MB` | `10.11 / 10.11 MB` | `10.11 / 10.11 MB` | **`8.83 / 8.77 MB`** | **`-44.7% / -45.4%`** |
