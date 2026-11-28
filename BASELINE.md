# Yjs Hardening Lab — Baseline Report

- **Timestamp**: 2026-11-27 12:20 (+08:00)
- **Repository**: `https://github.com/yjs/yjs` (`@y/y` `14.0.0-rc.30`)
- **Base Commit (`main`)**: `15b0a62` (`Merge pull request #846 from magnuslundstedt/readme-y-jsflow`)
- **Active Lab Branch**: `ai-lab/yjs-hardening`
- **Runtime**: Node.js `v24.19.0`, npm `11.17.0` (Windows PowerShell; invoke via `npm.cmd` / `node` / `.\node_modules\.bin\*.cmd`)

## 1. Native Verification Gate Baseline (All Green)

| Check | Command | Exit Code | Result / Duration |
| :--- | :--- | :---: | :--- |
| Native Test Suite | `$env:NODE_ENV="development"; node ./tests/index.js --repetition-time 50` | `0` | **353 / 353 passed** in **31.84s** (32,628 ms wall) |
| Markdown Lint | `.\node_modules\.bin\markdownlint.cmd README.md` | `0` | Clean |
| StandardJS Lint | `.\node_modules\.bin\standard.cmd` | `0` | Clean |
| TypeScript Check (`checkJs` + `strict` + `noImplicitAny`) | `.\node_modules\.bin\tsc.cmd` | `0` | Clean |
| Circular Dependency Check | `.\node_modules\.bin\dpdm.cmd --exit-code circular:1 --warning false --tree false src/index.js` | `0` | 31 / 31 modules, **0 circular deps** |
| Declaration Build (`dist`) | `$env:PRODUCTION="1"; .\node_modules\.bin\tsc.cmd --noEmit false` | `0` | `dist/src/index.d.ts` generated |

## 2. Initial Microbenchmark Baseline (Pre-Optimization, Single Run)

Measured via Node.js v24.19.0 against `main` (`15b0a62`), before introducing the full warmup/p50/p95 suite in `benchmarks/lab/bench.js`:

| Workload | Wall Time (ms) | Heap Delta (MB) | Notes / Size |
| :--- | ---: | ---: | :--- |
| `100k_seq_char_inserts` | 719.57 | +56.62 | 100,000 sequential 1-char inserts (`text.length = 100000`) |
| `encodeStateAsUpdate_v1_100k` | 3.36 | +0.13 | 100,022 bytes (V1) |
| `encodeStateAsUpdate_v2_100k` | 1.65 | +0.16 | 100,037 bytes (V2) |
| `applyUpdate_v1_100k` | 2.58 | +0.13 | Reconstructed `len = 100000` |
| `applyUpdate_v2_100k` | 0.79 | +0.15 | Reconstructed `len = 100000` |
| `10k_fragmented_inserts_capture_updates` | 372.60 | -42.43 (GC) | 10,000 single-op updates emitted (both V1 & V2 listeners active) |
| `mergeUpdates_v1_10k` | 25.44 | +14.33 | Merged 10k V1 updates → 129,881 bytes |
| `mergeUpdates_v2_10k` | 57.23 | +5.61 | Merged 10k V2 updates → 10,044 bytes |
| `50k_random_pos_inserts` | **70,950.32** | +55.46 | 50,000 random-position inserts (`finalLen = 49998`, `structs = 49998`) — **major hotspot alert!** |

> Also observed inside native test `[114/353] text: incremental updates performance on large fragmented document`:
> - insert 100k items: `544.92ms`
> - merge 100k updates (differential): `34.5μs`
> - merge 100k updates (ydoc updates): `108.74ms`

## 3. Initial Codebase Architecture Notes (Yjs v14 `@y/y`)

- Unified CRDT type model: `YNode` (`src/ynode.js`, exported as `Node`), accessed via `doc.get(key, name)`.
- Generalized deletion/insertion sets: `IdSet` / `IdMap` (`src/utils/ids.js`) and `BlockSet` (`src/utils/BlockSet.js`).
- Snapshots migrated to `ContentIds` (`createContentIdsFromDoc`, `intersectUpdateWithContentIds`, `AttributionsRenderer`), while v13 `Snapshot` encode/decode remains supported for backward compatibility.
- Baseline security/correctness observations identified during Round 0 reconnaissance (scheduled for PR #1+):
  - `src/utils/BlockSet.js:34`: `new Array(numberOfBlocks)` pre-allocates untrusted varUint length (RangeError / OOM DoS vector) and allows empty `refs = []` entries that crash `exclude`/`insertInto`.
  - `src/utils/encoding.js:273-298`: `readUpdateV2` integrates structs before decoding the trailing DeleteSet, risking half-applied doc state on truncated updates.
  - `src/utils/encoding-helpers.js:43`: `writeStructs` adds `idranges.length - 1` instead of actual skips written between `indexRanges`.
  - `src/utils/RelativePosition.js:225`: `readRelativePosition` lacks a `default:` branch for unknown tag bytes.
  - `src/utils/transaction-helpers.js:22-50`: `findIndexSS` lacks empty-array/range guards and can divide by `0` producing `NaN` when `midclock + mid.length - 1 === 0`.
  - `50k_random_pos_inserts` taking **70.95s** indicates a major algorithmic bottleneck on fragmented random inserts in `YNode` / search markers / `StructStore`.


## Realistic 112.8-Page Collaborative Long-Doc Baseline (`c41c35f`, 2026-11-27 23:27 +08:00)
- Command: `node --expose-gc ./benchmarks/lab/longdoc-bench.js --scale realistic` (seed=`20261001`, 14 editors + Editor #15, 259,372 chars / 112.8 pages, 26,000 formatted text ops + 2,800 comments, 68,833 structs).
- Wire size: V1 = `1,410.2 KB` (`1,444,062 B`), V2 = `1,119.1 KB` (`1,145,996 B`, `0.794x`).
- Full-doc encode: V1 = `20.61 ms` (p50 `19.01`, p95 `25.12`), V2 = `24.65 ms` (p50 `24.55`, p95 `26.09`).
- Cold binary load: V1 = `154.91 ms` (p50 `145.9`, p95 `172.81`, heapΔ `+44.58 MB`, RSS `232.6 MB`); V2 = `154.88 ms` (p50 `155.2`, p95 `163.12`, heapΔ `+38.89 MB`, RSS `274.6 MB`); initial `toDeltaDeep()` = `15.77 ms` (16,288 ops).
- 95%-synced joiner catch-up sync: V1 = `32.63 ms` (`sv=0.28`, `diff=6.67`, `apply=25.67`, `83.5 KB`); V2 = `30.41 ms` (`sv=0.08`, `diff=5.96`, `apply=24.37`, `58.2 KB`).
- 14-peer incremental fanout: V1 = `20.47 ms/peer` (`~286.58 ms`, `539.9 KB`), V2 = `20.49 ms/peer` (`~286.86 ms`, `528.5 KB`).
- **O(N²) Hot Paths**:
  - Build 26,000 formatted ops (14 editors): **`19,933.94 ms`**
  - Live 1,000 random formatted edits across 112.8 pages: **`1,580.0 ms`** (`1.58 ms/op`, `633 ops/s`, heapΔ `+59.32 MB`)
  - Live 5,000 annotation pushes (`ContentAny.mergeWith`): **`155.53 ms`** (`32,148 ops/s`, heapΔ `+27.48 MB`)
- **Locked Fingerprints**:
  - `V1 SHA-256`: `c082a9b4a84aa12083ba84aeae188e47d65a515cf31d55f4b1f822caee6ae1bc`
  - `V2 SHA-256`: `699a1e052e48ba44c414116b18dc972ef4d0ed2c470735c4a3bcee3920757eb1`
  - `Delta SHA-256`: `0ab06886f46ee366a370fdaa52796ca034c3c7236c07599c779429b6fae10c4e`


## Post-Perf PR #1 + PR #2 Results (`7d997e9`, 2026-11-28 02:39 +08:00)
- **Commits**: `2b8a862` (formatting-aware `_searchMarker` + `applyDelta` `retain - 1` seek + `rendererContentLength` fast-path) & `7d997e9` (`ContentAny`/`ContentJSON` CoW `_shared` append loop).
- **112.8-Page Collaborative Document (`longdoc-bench.js --scale realistic`)**:
  - Build 26,000 formatted ops + 2,800 comments (14 editors): **`19,933.94 ms -> 461.35 ms` (`43.2x faster`)**
  - Live 1,000 random formatted edits: **`1,580.0 ms -> 62.38 ms` (`25.3x faster`, `633 -> 16,030 ops/s`, heapΔ `+59.32 MB -> +25.49 MB`)**
  - Live 5,000 annotation pushes: **`155.53 ms -> 42.62 ms` (`3.65x faster`, `32,148 -> 117,317 ops/s`)**
  - Full-doc encode: V1 `18.40 ms`, V2 `22.18 ms`; Cold binary load: V1 `146.75 ms` (`+46.15 MB`), V2 `159.65 ms` (`+38.77 MB`); 95% joiner catchup: V1 `30.14 ms` (`83.5 KB`), V2 `32.61 ms` (`58.2 KB`).
  - **All 3 SHA-256 fingerprints 100% bit-identical to `c41c35f`**: V1 `c082a9b4...`, V2 `699a1e05...`, Delta `0ab06886...`.
- **20k Scale Microbenchmarks**:
  - `text_random_edit_20k`: **`21,000 ms -> 357.3 ms` (`58.8x faster`)**
  - `array_seq_push_20k`: **`183.7 ms`** (`_shared = false`, `structs = 1`, true O(N) linear scaling vs prior ~1.6 GB O(N²) concat churn).
  - **All 10 `wire-compat-oracle.js` SHA-256 digests 100% bit-identical.**
