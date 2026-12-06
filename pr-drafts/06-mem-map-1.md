# PR 6: `perf(memory): lazy EMPTY_YMAP & 4-slot inline SmallYMap (88 B) with live-mutation & leak-free iteration (MEM-MAP-1)`

> **Local Reference**: Commits `7f70aec` (`MEM-MAP-1`) + `854ff5f` (Audit R63 F1–F3 fixes) | **Dependencies**: **None (fully standalone — independently verified on clean upstream `15b0a62`, `353/353 PASS`)** | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

On upstream `15b0a62`, **every single `YNode`** eagerly allocates `this._map = new Map()` (`184 B` = `Map` + `OrderedHashMap` backing table), even when:
1. The node has **0 attributes** (`30,000 / 45,000` paragraphs on `doc2` = `5.26 MB` pure waste); or
2. The node has only **1–4 attributes** (`100%` of the remaining `15,000` attributed nodes on `doc2` and `100%` of the `2,250` maps on `tree2k` — e.g. `align`, `style`, `author`, `checked`).

Replacing eager `new Map()` with a shared read-only `EMPTY_YMAP` sentinel (`0 B/node`) plus a compact 4-slot inline `SmallYMap` (`88.0 B` shallow, `0` owned arrays, automatically promoting to a native `Map` at `>= 5` distinct keys) saves **`-6.56 MB`** directly on vanilla upstream `15b0a62` `doc2` while speeding up attribute reads and iteration.

---

## Summary of Changes

- **Standalone Upstream Port (`15b0a62`, 2 files)**: `src/structs/Item.js`, `src/ynode.js`.
- **Lazy `EMPTY_YMAP` & 4-Slot Inline `SmallYMap` (`src/structs/Item.js`)**:
  - Added shared `EMPTY_YMAP = new Map()` (`0 B/node`, dev-mode mutator trap catching accidental writes) as initial `YNode._map` and `ContentType#gc` reset target.
  - Added `@private` `SmallYMap` (`@implements {Map<string, Item>}`, exact 8 inline fields `_k0.._k3`, `_v0.._v3` = **`88.0 B/obj`** vs `184 B` native `Map`, `0` sub-arrays, private `SMALL_MAP_EMPTY`/`SMALL_MAP_OVERFLOW` sentinels, SameValueZero `NaN`/`-0` semantics, full JS `Map` spec compatibility).
  - Added `getNodeMap`/`setNodeMap` wired at `Item#integrate` & `Item#split`: lazily allocates `SmallYMap` on `0 → 1` and promotes `parentNode._map` directly to a native `Map` on `4 → 5`, transitioning `SmallYMap` to `SMALL_MAP_OVERFLOW` and invoking `_notifySmallMapOverflow` so active iterators and `forEach` loops never drop overwritten or newly added keys (Audit R63 F2).
  - **Leak-Free Live-Mutation Iterator Tracking (Audit R63 F1)**: Active `SmallYMapIterator`s are tracked in a per-`SmallYMap` `WeakMap<SmallYMap, Array<WeakRef<SmallYMapIterator>>>` (`_smallMapIters` with `>= 16` dead-ref sweep and deletion on empty/overflow — zero strong global references, verified **`0/50` leaked `Y.Doc`s** on early `break` and abandoned raw `.next()`). `forEach` uses a zero-alloc depth-0 scalar frame (`_fe0*`) with a LIFO stack for re-entrant calls.
- **Spec-Compliant `YNodeAttrIterator` & Zero-Alloc `attrSize` (`src/ynode.js`)**:
  - Replaced `lib0/iterator` wrappers on `attrKeys`/`attrValues`/`attrEntries`/`createMapIterator` (removed unused `lib0/iterator` import) with `YNodeAttrIterator` (inheriting `%IteratorPrototype%`, lazily binding `type._map.entries()` on first `.next()` for exact `0 → 1` & pre-start `4 → 5` live parity, forwarding `.return()` to release underlying iterators immediately).
  - Replaced `[...createMapIterator(this)].length` in `YNode#attrSize` with zero-allocation `EMPTY_YMAP` / `SmallYMap` / `Map` counting. *(Full lab branch also adds direct inline-slot fast paths with 4-slot re-entrancy resume guards across `toString`/`toJSON`/`toDelta`/`AttributionsRenderer`/`DiffRenderer`, Audit R63 F3.)*

---

## Before / After Benchmarks

### 1. Standalone Port Directly on Clean Upstream `origin/main` (`15b0a62`)

*Isolated subprocesses (`--expose-gc`, `NODE_ENV` unset, V1 & V2 SHA-256 bit-exact vs vanilla `15b0a62`).*

| Fixture | Vanilla `15b0a62` Retained Heap | `15b0a62` + PR #6 Retained Heap | Direct Upstream Savings | V1 / V2 Wire SHA-256 |
|---|---:|---:|---:|:---:|
| **`doc2`** (45k paras: 30k 0-attr + 15k 1–4-attr) | `221.19 MB` | **`214.63 MB`** | **`-6.56 MB` (`-3.0%`)** | **EXACT (`2/2`)** |
| **`tree2k`** (2k attributed paras, 2,250 maps) | `5.77 MB` | **`5.55 MB`** | **`-220 KB` (`-3.8%`)** | **EXACT (`2/2`)** |

### 2. Full-Stack Branch Impact (`a493444` → `7f70aec` + Audit R63b `854ff5f`, on top of existing `EMPTY_YMAP`)

| Fixture / Operation | Before → After (`SmallYMap` `88 B` alone) | Delta |
|---|---:|---:|
| **`doc2.v2.bin`** (`15,000` 1–4-key maps) | `102.96 → 101.61 MB` (`-14,993` `OrderedHashMap`s) | **`-1.35 MB` (`-1.31%`)** |
| **`--tree` V2** (`2,250` 1–4-key maps) | `3.15 → 2.94 MB` (`-2,250` `OrderedHashMap`s) | **`-210 KB` (`-6.7%`)** |
| **`getAttrs` / `attrSize` / `delete+gc` / `toString`** (4k `<p>` × 3 attrs, 7-round A/B) | `-30~52%` / `-65%` / `-12~19%` / `-11.5~16.4%` | **`1.14×–1.9×` faster** |
| **`perf112p` (`perf-gate.js`, 0 attributed nodes)** | `8.67 / 8.69 → 8.67 / 8.67 MB` | **Neutral (`13/13 PASS`)** |

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: Pure in-memory `YNode._map` representation; `doc2`/`tree2k` V1/V2 SHA-256 and `10/10` oracle digests are bit-exact.
- **Full ECMAScript `Map` & Leak-Freedom Verification**:
  - **Standalone on clean `15b0a62`**: `standard` 0, `tsc --noEmit --preserveSymlinks --skipLibCheck` 0, `dpdm` 0 cycles, official Yjs test suite **`NODE_ENV=development tests/index.js`: `353 / 353 PASS`** in `33.2s`, verified **`0/25` leaked `Y.Doc`s** (`--expose-gc` across early `break` & raw abandoned `.next()`) and exact `0 → 1` / `4 → 5` live iteration semantics.
  - **Full-stack (`7f70aec` + `854ff5f`)**: `3,000/3,000` randomized differential fuzz trials vs native `Map`, **`0/50` leaked `Y.Doc`s** across 9 early-exit patterns, native `353/353`, `wire-compat-oracle` `86/86` (Suites `9bv` & `9bz`), fuzzers `4/4 + 16/16`, `perf-gate.js` `13/13 PASS`, Red-Team Audits R59b & R63b **`VERDICT: APPROVE`**.
