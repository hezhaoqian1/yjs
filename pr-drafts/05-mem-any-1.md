# PR 5: `perf(memory): compact single-element ContentAny without wrapper array (MEM-ANY-1)`

> **Local Reference**: Commit `f0825d9` | **Dependencies**: **None (fully standalone — independently verified on clean upstream `15b0a62`, `353/353 PASS`)** | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

In real-world structured Yjs documents (rich nested trees, `YMap` attributes, comments, and `YArray` primitives), the overwhelming majority of `ContentAny` items have **`length === 1`** (`100%` of map attributes and scalar array entries). Previously, every single-element `ContentAny` retained **3 separate V8 heap objects (`96 B`)**:

- `ContentAny` wrapper (`40 B`)
- `Array` object (`32 B`, `this.arr = [val]`)
- 1-element `FixedArray` backing store (`24 B`)

On clean upstream `15b0a62`, this wrapper overhead accounts for **`2.89 MB`** on `doc2` (45k paragraphs), **`2.87 MB`** on `doc3` (30k JSON comments), and **`1.38 MB` (`23.9%` of total retained heap!)** on `tree2k` (2,000 attributed paragraphs).

---

## Summary of Changes

- **Standalone Upstream Port (`15b0a62`, `+239/-21` across 3 files)**: `src/structs/Item.js`, `src/ynode.js`, `src/utils/updates.js` *(full lab branch also wires zero-materialization helpers in `src/utils/encoding-helpers.js`)*.
- **Monomorphic `40.0 B` 2-Slot `ContentAny` Layout (`src/structs/Item.js`)**:
  - Replaced `this.arr` with 2 tagged fields (`_d`, `_f`; bit 0 = `IS_ARRAY`, bit 1 = `IS_SHARED`) keeping a single V8 hidden class (`40.0 B` shallow size, verified monomorphic across both single-element and array modes).
  - Added `createContentAny1(val)` factory (`_d = val, _f = 0`) avoiding `[val]` allocation entirely on `readContentAny`, `nodeMapSet`, and 1-element `YArray` inserts.
  - Preserved 100% backwards compatibility for external callers via lazy `get arr ()` / `set arr (arr)` accessors (materializing `[this._d]` on demand and setting `IS_ARRAY`, while copying shared arrays only if mutated), non-materializing `getContent()`, compact `copy()`, hardened `splice(offset)` (exact `Array#slice` parity on negative/fractional/`NaN` offsets via `!(offset >= 1)` & `(offset | 0) === offset`), compact `mergeWith()`, and direct `write()`.
- **Zero-Materialization Fast Paths (`src/ynode.js`, `src/utils/updates.js`)**:
  - Added fast paths for compact len-1 `ContentAny` across `nodeMapGet`, `nodeMapGetAll`, `attrValues`/`attrEntries`, `forEachAttr`, `toArray`, `slice`, `toDelta`, `obfuscateUpdate`, and `readContentAny` (`len === 1` directly returns `createContentAny1(decoder.readAny())`).

---

## Before / After Benchmarks

### 1. Standalone Port Directly on Clean Upstream `origin/main` (`15b0a62`)

*Isolated subprocesses (`--expose-gc`, `NODE_ENV` unset, V1 & V2 SHA-256 bit-exact vs vanilla `15b0a62`).*

| Fixture | Vanilla `15b0a62` Retained Heap | `15b0a62` + PR #5 Retained Heap | Direct Upstream Savings | V1 / V2 Wire SHA-256 |
|---|---:|---:|---:|:---:|
| **`doc2`** (45k paras, `791k` structs) | `221.19 MB` | **`218.30 MB`** | **`-2.89 MB` (`-1.3%`)** | **EXACT (`2/2`)** |
| **`doc3`** (CJK + 30k comments, `222k` structs) | `71.95 MB` | **`69.08 MB`** | **`-2.87 MB` (`-4.0%`)** | **EXACT (`2/2`)** |
| **`tree2k`** (2k attributed paras, `14.9k` structs) | `5.77 MB` | **`4.39 MB`** | **`-1.38 MB` (`-23.9%`)** | **EXACT (`2/2`)** |

### 2. Full-Stack Branch Impact (`caa5af3` → `f0825d9`, on top of PR #1–#4)

| Fixture | Retained Heap (Before → After) | Latency / Typing Impact |
|---|---:|---|
| **`--tree`** (`2,000p` / `7,650` len-1 `ContentAny`) | `3.57 → 3.15 MB` (**`-420 KB / -11.8%`**, `-15,291` heap nodes) | Pre-GC peak `5.59 → 5.18 MB` |
| **`doc2.v2.bin`** (5-round solo interleaved A/B) | `103.05 → 102.12 MB` (**`-0.93 MB`**, `-35,250` heap nodes) | Cold-load V2 **`1071.1 → 953.2 ms` (`-11.0%`)**; `S8` typing `p50` `31.2 → 28.2 µs` (`-9.6%`) |
| **`perf112p` (`perf-gate.js`)** | `8.82 → 8.67 / 8.69 MB` (**`-130 to -150 KB`**, `-45.9%` vs upstream) | `v2.coldLoadAlloc 13.73 → 13.52 MB`; **13/13 PASS** |

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: Identical V1/V2 encoding for both `len === 1` (`_f === 0`) and `len > 1` (`IS_ARRAY`) `ContentAny` instances.
- **Public `ContentAny#arr` & `getContent()` Contract Preserved**: Reading `content.arr` lazily materializes and caches `[val]`; mutating `content.arr = newArr` updates `_d` and `IS_ARRAY`; `copy()` + `mergeWith()` never alias mutable user arrays across items (`IS_SHARED` copy-on-write).
- **Verification**:
  - **Standalone on clean `15b0a62`**: `standard` 0, `tsc --noEmit --preserveSymlinks --skipLibCheck` 0, `dpdm` 0 cycles, official Yjs test suite **`NODE_ENV=development tests/index.js`: `353 / 353 PASS`**, exact `doc2`/`doc3`/`tree2k` V1/V2 SHA-256.
  - **Full-stack (`f0825d9`)**: Native `353/353`, `wire-compat-oracle` `81/81` (Suite `9bu`), fuzzers `4/4 + 16/16`, `2×` solo `perf-gate.js` `13/13 PASS`, Red-Team Audit R57b **`VERDICT: APPROVE`**.
