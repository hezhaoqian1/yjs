# PR 7: `perf(memory): per-decoder bounded SLRU-2 ASCII string interning & SlicedString detachment (MEM-STR-1+2)`

> **Local Reference**: Commits `5931f98` (`MEM-STR-1`) + `84668c1` (`MEM-STR-2` ASCII-only) + `854ff5f` (Audit R63 F4 fix) | **Dependencies**: **None (fully standalone — independently verified on clean upstream `15b0a62`, `353/353 PASS`)** | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

V8 heap snapshots of loaded tens-of-MB documents (`Doc({ gc: true })`) uncovered two large string-memory sinks in `UpdateDecoderV1` and `UpdateDecoderV2`:

1. **Duplicate Short ASCII Strings (`#1` Actionable Retainer)**: Every decoded `ContentString`, `ContentAny` string (tag 119), object key, and `BlockSet` `parentSub` / root key allocated a brand-new JS string even when repeated tens of thousands of times inside the same update (`doc1`: `12.86 MB` dupes across `365k` strings; `doc2`: `9.68 MB` dupes across `427k` strings; `doc3`: `7.79 MB` dupes across `346k` strings).
2. **Off-Heap `SlicedString` Pinning in `UpdateDecoderV2`**: `lib0/decoding.StringDecoder` decodes the entire V2 string table into one monolithic `ExternalString` (`TextDecoder.decode()`), and `str.slice(spos, end)` for `len >= 13` returns V8 `SlicedString`s that **permanently pin the entire multi-megabyte C++ `external` buffer** (`+33.48 MB` pinned `external` on `doc3.v2`, `+6.64 MB` on `doc1.v2`, `+5.59 MB` on `doc2.v2` — invisible to `heapUsed` alone, inflating total process memory!).

---

## Summary of Changes

- **Standalone Upstream Port (`15b0a62`, 3 files)**: `src/utils/UpdateDecoder.js`, `src/utils/BlockSet.js`, `src/utils/updates.js`.
- **Per-Decoder Bounded 2-Way Hot/Probation (`SLRU-2`) ASCII Interning (`src/utils/UpdateDecoder.js`)**:
  - Strictly scoped to a single `UpdateDecoderV1`/`UpdateDecoderV2` instance — **zero module-global string retention** (table is GC'd immediately when decode finishes; pooled decoders scrub caches on release).
  - Length caps tuned empirically: `CONTENT_STR_INTERN_MAX = 32` (`readString()`), `ANY_STR_INTERN_MAX = 48` (`readAny()` / `readJSON()` tag 119 strings, covering 36-byte UUIDs & 40-byte hashes), `PARENT_SUB_INTERN_MAX = 64` (`parentSub`, root `parent`, object keys, `readKey()`). Single-byte ASCII (`len === 1`) uses `String.fromCharCode` directly without polluting the table.
  - **Tiny-Update Zero-Allocation Staging (`_strLast`)**: Updates with remaining string budget `< 256 B` (`!(byteLen >= 256)`) never allocate `_strCache`, avoiding regression on incremental typing/sync updates.
  - **Stream-Budgeted Sizing (Audit R63 F4)**: Table size (`128..32,768` slots, i.e., `64..16,384` sets × 2 ways) is bounded by NaN-safe `Math.min(restLen, streamBudget)` (`arr.length - pos` in V1, `(str.length - spos) * 2` in V2), ensuring a 16 MB binary-blob update with a 6-byte string table allocates `null` (`0` slots) instead of `32,768` slots. Allocated in one step via `new Array(slots).fill('')` (`PACKED_ELEMENTS` verified on V8 / Node v24).
  - **Fast Non-ASCII Reject & Unpinned `copyFlatStringSlice`**: 1-byte `< 0x80` pre-check skips non-ASCII strings with near-zero overhead; V2 slices `>= 13` chars are materialized via pooled `_charCodePool` / power-of-2 chunks so `stringDecoder.str` is freed immediately after `applyUpdateV2`.
  - **Subclass & Monkey-Patch Safety**: Module-load-time prototype checks (`_defaultStringDecoderRead`, `_defaultUintOptRleDecoderRead`, `_defaultReadStringV1/V2`, `isStandardRestDecoder`) preserve 100% custom decoder subclass behavior; `readInternedAny` handles tags `119`/`118`/`117` (including `__proto__` via `Object.defineProperty` & bounds-checked lengths) and delegates all other tags directly to `lib0/decoding.readAny`.
- **Structural Identifier Hook (`src/utils/BlockSet.js`, `src/utils/updates.js`)**:
  - Wired `readParentString(decoder)` at the two `parent` / `parentSub` read sites in `readBlockSet` and `lazyStructReaderGenerator`.

### Why Non-ASCII (`_u16`) Interning Was Intentionally Excluded

A prototype adding lazy UTF-16 interning (`u16 <= 128`) for `doc3`'s CJK strings was evaluated via a **9-round balanced interleaved A/B ablation (`27` loads/variant/format, `ALL_EXACT=true`)**:
- `u16 = 128` caused a statistically consistent **9/9-round V2 wall-time slowdown** (`466.5 → 503.8 ms`, **`+8.00%` median / `+10.91%` paired**, sign-test `p = 0.002`, CPU `0.00%`) due to old-space write barriers and scavenge pauses on large non-ASCII caches.
- Keeping **ASCII-only** (`32/48/64` + `16K/32K` tiers) captured **`77.5%`** of the memory savings (`-4.77 MB` across `doc1`/`doc2`/`doc3` in `MEM-STR-2`, eliminating `doc1` duplicates to the `0.63 MB` V8 built-in floor) while speeding up CPU (`doc3` V2 `-4.0%`, V1 `-7.9%`) with minimal code complexity.

---

## Before / After Benchmarks

### 1. Standalone Port Directly on Clean Upstream `origin/main` (`15b0a62`)

*Isolated subprocesses (`--expose-gc`, `NODE_ENV` unset; measuring **total process memory = `heapUsed + external`** to capture vanilla `15b0a62`'s hidden `TextDecoder` `ExternalString` pinning; V1 & V2 SHA-256 bit-exact).*

| Fixture | Vanilla `15b0a62` (`heapUsed + ext = Total`) | `15b0a62` + PR #7 (`heapUsed + ext = Total`) | Direct Upstream Savings | V1 / V2 Wire SHA-256 |
|---|---:|---:|---:|:---:|
| **`doc1.v2`** (`713k` structs) | `170.43 + 6.64 = 177.07 MB` | **`155.37 + 0.02 = 155.39 MB`** | **`-21.68 MB` (`-12.2%`)** | **EXACT (`2/2`)** |
| **`doc2.v2`** (`791k` structs) | `221.25 + 5.59 = 226.84 MB` | **`202.22 + 0.00 = 202.22 MB`** | **`-24.62 MB` (`-10.9%`)** | **EXACT (`2/2`)** |
| **`doc3.v2`** (`222k` structs) | `72.01 + 33.48 = 105.49 MB` | **`92.37 + 0.00 = 92.37 MB`** | **`-13.12 MB` (`-12.4%`, `-33.48 MB` pinned ext!)** | **EXACT (`2/2`)** |
| **`doc3.v1`** (`222k` structs) | `101.66 + 0.00 = 101.66 MB` | **`94.43 + 0.00 = 94.43 MB`** | **`-7.23 MB` (`-7.1%`)** | **EXACT (`2/2`)** |
| **`tree2k`** (`14.9k` structs) | `5.77 MB` | **`5.40 MB`** | **`-0.37 MB` (`-6.4%`)** | **EXACT (`2/2`)** |

### 2. Full-Stack Branch Impact (`MEM-STR-1` `5931f98` + `MEM-STR-2` `84668c1`)

| Fixture | Combined String-Interning Delta | V8 String Nodes Eliminated | Latency / Perf-Gate Notes |
|---|---:|---:|---|
| **`doc1.v2`** | **`-12.18 MB`** (`-9.23` + `-2.95 MB`) | **`-340,081`** (`364,942 → 24,879`, dupes `0.63 MB` V8 floor) | `doc1` CPU `0.00%` neutral |
| **`doc2.v2`** | **`-8.56 MB`** (`-8.18` + `-0.38 MB`) | **`-331,021`** (`426,641 → 95,639`) | `doc2` CPU `-3.0%` paired; `S7/S8` typing `0` regr. |
| **`doc3.v2`** | **`-4.79 MB`** (`-3.35` + `-1.44 MB`) | **`-170,336`** (`346,312 → 175,994`) | `doc3` V2 CPU `-4.0%`, V1 `-7.9%` |
| **`perf112p` (`perf-gate.js`)** | **`-748 KB`** (`8.67 → 7.93 MB`, crossed `-50.65%` vs upstream) | **`-27,677`** | `3× 13/13 PASS`; tiny V1/V2 apply **`-4.0% / -3.5%`** |

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: Pure read-side deduplication & unpinning; `doc1`/`doc2`/`doc3`/`tree2k` V1/V2 SHA-256 and `10/10` oracle SHA-256 digests are bit-exact.
- **Verification**:
  - **Standalone on clean `15b0a62`**: `standard` 0, `tsc --noEmit --preserveSymlinks --skipLibCheck` 0, `dpdm` 0 cycles, official Yjs test suite **`NODE_ENV=development tests/index.js`: `353 / 353 PASS`**, exact `doc1`/`doc2`/`doc3`/`tree2k` V1/V2 SHA-256.
  - **Full-stack (`5931f98` + `84668c1` + `854ff5f`)**: Native `353/353`, `wire-compat-oracle` `86/86` (Suites `9bw`, `9by`, `9bz.4`), fuzzers `4/4 + 16/16`, `3×` solo `perf-gate.js` `39/39 PASS`, Red-Team Audits R60b / R62 / R63b **`VERDICT: APPROVE`**.
