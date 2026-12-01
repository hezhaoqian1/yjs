# PR 3: `perf(gc,ids): deferred BIT11 GC coalescing, zero-closure delete/gc & K-way IdSet tournament (GC-MERGE-1)`

> **Local Reference**: Commit `e455750` | **Dependencies**: None (fully standalone) | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

Profiling bulk deletions, `UndoManager#clear()` releases, and large DeleteSet merges on tens-of-MB documents exposed two major bottlenecks:

1. **Per-Item Binary Search & Throwaway `GC` Storm During Bulk Subtree GC (`doc1_del50`, `doc2_del50`)**:
   - During a 50% bulk delete of nested `YNode` subtrees under `gc: true`, `ContentType#gc` called `replaceStruct` (`findIndexSS` + allocating ~400k throwaway `GC` structs + pushing them onto a 400k `_mergeStructs` array), only for `mergeStructsFrom` to compact them into ~100 `GC` structs milliseconds later — and run a redundant merge pass across the same clients.
   - `ContentType#delete`, `ContentType#gc`, and `hasProtectedDescendant` also allocated closures per visited subtree node, called `addChangedTypeToTransaction` redundantly on every deleted child, and failed to fast-path the default `gcFilter` (`() => true`).
2. **DeleteSet / `IdSet` Unsorted Sort & Multi-Way Merge Overhead**:
   - `IdRanges#add` under out-of-order delete storms allocated hundreds of thousands of throwaway `IdRange` objects before `getIds()` sorted and merged them.
   - `mergeIdSets` across many overlapping DeleteSets (`40 × 20k = 800k` ranges) spent **`151.7 ms`** sorting flat `IdRange` concatenations (and a 5-array binary min-heap prototype regressed to `150.9 ms` due to 56M heap element moves).

---

## Summary of Changes

- **Files**: `src/utils/transaction-helpers.js`, `src/utils/Transaction.js`, `src/structs/Item.js`, `src/utils/Doc.js`, `src/utils/ids.js`
- **Deferred `BIT11` (`gcPending`) GC Coalescing (`transaction-helpers.js`, `Transaction.js`, `Item.js`, `Doc.js`)**:
  - Exported `defaultGcFilter`, `recordGcMergeRange`, `flushGcMergeRanges` (`Doc.js` re-exports `defaultGcFilter`, 0 circular deps).
  - When `tryGcDeleteSet` invokes `Item#gc` / `ContentType#gc` with `deferGc = true`, dead subtree items are marked `item.info |= BIT11` (`gcPending`) and their client's `[min, maxEnd)` bounds are recorded in `tr._gcMergeRanges` (zero per-item `findIndexSS`, zero throwaway `GC` allocations).
  - A single bounded `mergeStructsFrom` sweep (folded into `tryMerge`, `flushGcMergeRanges`, and `Transaction.js` `insSet` cleanup — explicitly handling `structs.length === 1`) materializes and coalesces contiguous `BIT11` runs directly via `left.length += right.length`.
  - Public `Y.tryGc(tr, idset, gcFilter)` wraps in `try ... finally` to unconditionally flush `tr._gcMergeRanges`, guaranteeing zero `BIT11` items escape even when a caller catches a throwing `gcFilter` inside `doc.transact`. Direct `item.gc(tr, false)` retains immediate `GC` materialization.
- **Zero-Closure Iterative Delete & GC (`Item.js`)**:
  - Module-level re-entrancy-safe stacks (`_gcCheckStack`, `_deleteStack`, `_gcStack`, saving `base = stack.length`, nulling slots on pop and in `finally`), `isDefaultFilter` fast path in `hasProtectedDescendant`, deduped `addChangedTypeToTransaction(tr, type, null)`, local `(lastDsClient, lastDsRanges)` cache, and `_map.size > 0` guard.
- **`IdRanges` Flat-Pair Introsort & Bottom-Up Tournament `mergeIdSets` (`ids.js`)**:
  - Added in-place introsort (`sortFlatIdPairs` + `heapsortFlatPairs` adversarial-pivot guard) for `IdRanges#_pending` flat `[clock, len, ...]` spill (`>= 16` unsorted ranges) with backward-adjacent coalescing and `_flushPending()`.
  - Upgraded `mergeIdSets` with dedicated 2-way `mergeTwoSortedIdRanges` (`K = 2`) and a bottom-up flat pairwise numeric tournament `mergeKWaySortedIdRanges` (`K >= 3`) that collapses overlapping DeleteSets exponentially at each round while maintaining guaranteed `O(N log K)` worst-case bounds on disjoint inputs.
  - Zero-trash `_diffSet` & `_intersectSets` setting `sorted = true; _lastIsUsed = true` strictly when `_setRanges instanceof IdRanges && !_setRanges._hasAttrs`.

---

## Before / After Benchmarks

*Same-machine 3-round interleaved A/B (`e9acc37` → `e455750`, Node v24.19.0 win32-x64, median-of-3; **100% V1, V2, and DeleteSet SHA-256 bit-exact across every workload**).*

| Workload | Latency: Before → After | Speedup | Transient Alloc: Before → After | Alloc Delta |
|---|---:|---:|---:|---:|
| **`doc1_del50`** (50% bulk text delete + GC) | `242.2 → 158.6 ms` *(cleanup `185.9→110.6 ms`)* | **`1.53×`** *(cleanup **`1.68×`**)* | `52.8 → 22.7 MB` | **`-57.0%`** |
| **`doc2_del50`** (50% nested subtree delete + GC) | `443.9 → 235.3 ms` *(cleanup `361.8→158.7 ms`)* | **`1.89×`** *(cleanup **`2.28×`**)* | `67.8 → 34.9 MB` | **`-48.5%`** |
| **`doc2_del50_filter`** (50% delete + custom `gcFilter`) | `482.1 → 309.5 ms` *(cleanup `363.2→215.6 ms`)* | **`1.56×`** *(cleanup **`1.68×`**)* | — | — |
| **`undoClear_subtrees`** (`UndoManager#clear()` bulk GC) | `7.5 → 6.7 ms` | **`1.12×`** | `3.4 → 2.1 MB` | **`-38.2%`** |
| **`mergeIdSets_800k`** (`40 × 20k` overlapping DeleteSets) | `151.7 → 25.0 ms` | **`6.08×`** | `39.7 → 43.0 MB` *(flat tournament scratch)* | `+8.3%` |
| **`diffIntersect_400k`** (`diffIdSet` + `intersectSets`) | `36.0 → 21.2 ms` | **`1.70×`** | `49.6 → 36.6 MB` | **`-26.2%`** |
| **`heavyDel_mergeV2`** (heavy-delete `mergeUpdatesV2`) | `6.5 → 5.5 ms` | **`1.18×`** | `4.1 → 3.0 MB` | **`-26.8%`** |

- **Quiet `perf-gate.js` (`13/13 PASS`)**: Zero regressions; `v1.coldLoadCpuMs` `140 ms` (`-61.1%`), `v1/v2.encodeCpuMs` `13.63 / 13.63 ms`, `3/3` SHA-256 exact.

---

## Wire-Format & Public API Compatibility

- **100% Legacy DeleteSet & V1/V2 Wire Compatibility**: Deferred `BIT11` is strictly transient inside a transaction / `tryGc` call and is materialized into standard `Y.GC` structs before transaction cleanup or `Y.tryGc` returns (verified on normal paths, length-1 clients, same-tx insert+subtree-delete `skipCoveredByTx` clients, re-entrant `gcFilter`, and throwing `gcFilter` caught inside `doc.transact`).
- **`IdSet` / `IdMap` / `AttrRanges` Safety**: `mergeIdSets`, `diffIdSet`, and `intersectSets` preserve exact interoperability with `IdMap` and `IdSet`s populated via `insertIntoIdSet(idSet, idMap)` (which may hold `AttrRanges`), canonically collapsing adjacent differing-attr ranges and never mutating input `IdRange` instances (`_lastIsUsed = true`). `IdRanges#copy()` clones `_pending` independently.
- **Verification**: Native tests `353/353`, `wire-compat-oracle` `54/54` (added Suite `9at`, `9at.1–9at.4` incl. adversarial introsort patterns, `K = 0..65` tournament, throwing `Y.tryGc`, `IdMap`-backed `diffIdSet`/`intersectSets`, and 10 randomized multi-client docs), `undo-gc-fuzzer` `4/4`, `idset-blockset-algebra-fuzzer` `16/16`, `standard`/`tsc`/`dpdm` 0 errors/cycles, Red-Team Audit R30 **`VERDICT: APPROVE`**.
