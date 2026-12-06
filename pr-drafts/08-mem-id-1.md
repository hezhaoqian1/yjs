# PR 8: `perf(memory): 12-bit clientIdx origin packing & 8/22 oSame_rCross Smi mode in Item#info (MEM-ID-1)`

> **Local Reference**: Commit `83f788e` + defense-in-depth `854ff5f` (`encoding.js`) | **Dependencies**: **Builds on PR #4 (`MEM-ITEM-1` `96 B` `Item._origins` + `BIT12–BIT15`)** | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

After PR #4 (`MEM-ITEM-1`) compacted `Item` to `96 B` and packed same-client origins into `Item#_origins`, V8 heap snapshots showed that **cross-client `ID` and `OriginPair` objects** remained the #3 actionable non-string retainer on collaborative multi-client documents:

- **`doc2`** (45k paragraphs, multi-client): `59,745` retained `ID`s + `2,742` `OriginPair`s = **`2.43 MB`**
- **`doc1`** (6.23M fragmented rich text): `34,244` retained `ID`s + `18,360` `OriginPair`s = **`2.29 MB`**
- **`perf112p` (`realistic`)**: **`0.25 MB`** (`2.9%` of post-`MEM-STR-1` heap)

In real collaborative documents, the number of distinct client IDs referenced as cross-client origins is tiny (typically `2..200`, far below `4,096`), and `Item#info` still had **15 unused positive-Smi bits** (`BIT16..BIT30`, keeping `BIT31` sign bit free).

---

## Summary of Changes

- **Files**: `src/utils/Doc.js`, `src/structs/Item.js`, `src/utils/encoding-helpers.js`, `src/utils/encoding.js`
- **Lazy Per-Doc Client Table (`src/utils/Doc.js`)**:
  - Added monomorphic lazy fields `this._originClients = null` (`Array<number>`) and `this._originClientMap = null` (`Map<number, number>`) on `Doc`.
  - Linear scan for `<= 16` clients (zero `Map` allocation), promoting to `Map` at the 17th distinct client, and cleanly returning `-1` beyond `4,096` clients (falling back seamlessly to `ID`/`OriginPair`).
  - Intentionally retained across `Doc#destroy()` so post-destroy `.origin`/`.rightOrigin` inspection and V1/V2 re-encoding stay exact.
- **Positive 30-Bit Smi `Item#info` Packing (`src/structs/Item.js`)**:
  - Extended `ORIGIN_MODE_MASK` to `0x3ffff800` (`BIT12..BIT30`, keeping `Item#info` strictly a non-negative 30-bit V8 Smi and leaving `BIT31` unused):
    - `BIT16` (`ORIGIN_PREV_CLOCK`): `origin === (originClient, left._clock - 1)` or adjacent-clock shorthand.
    - `BIT17` (`ORIGIN_ADJ_RIGHT`): right-origin cross-client shorthand.
    - `BIT18` (`HAS_CLIENT_IDX`): 12-bit `cIdx = info >>> 18` (`0..4,095`) indexing `doc._originClients[cIdx]` directly in `Item#info` while storing the clock in `_origins` as a direct Smi (`<= 0x3fffffff`).
    - Design A3 `8/22` `oSame_rCross` pack: when `origin` is same-client (`0 <= dO = clock - oClock <= 255`) and `rightOrigin` is cross-client (`cIdx < 4096`, `0 <= rk <= 0x3fffff`), packs `dO | (rk << 8)` into `_origins` as a single positive 30-bit Smi — eliminating `96.8%–99.9%` of `OriginPair` allocations!
  - `Item` remains exact **`96.0 B`** (`%HaveSameMap` verified); `Doc` stays `296 B`.
  - **Smi / Float64 Precision Safety**: `MAX_SMI_CLOCK = 0x3fffffff` (`1.07e9`) `+ 1 = 0x40000000` is evaluated in IEEE-754 float64 without `| 0` (23 bits headroom below `2^53`); `ok >= 0 && ok < clock && ok === clock - 1` rejects `clock >= 2^53 + 2` where `clock - 1 === clock`; `8/22` `dO = clock - ok` (`0..255`) is exact by Sterbenz's Lemma.
- **Inlined Encoding & `getMissing` Masks (`src/utils/encoding-helpers.js`, `src/utils/encoding.js`)**:
  - Inlined `BIT16..BIT18` & `8/22` decoding and hoisted per-client `originClients` lookup in `writeFullClientStructsV2`.
  - Updated `encoding.js` `getMissing` masks (`0x38800` / `0x3a800`) to cover `BIT16..BIT18`.

---

## Before / After Benchmarks

*Separate V8 heap snapshots & 5-run solo `perf-gate.js` (`c37dbcd` `MEM-STR-1` → `83f788e` `MEM-ID-1`, 100% V1/V2 SHA-256 exact).*

| Fixture | Retained Heap (Before → After) | Retained `ID` / `OriginPair` Count | Delta |
|---|---:|---:|---:|
| **`doc2.v2.bin`** (`791k` structs) | `93.43 → 91.03 MB` | `ID 59,745 → 0` (`-100%`); `Pair 2,742 → 2` (`-99.93%`) | **`-2.40 MB` (`-2.57%`)** |
| **`doc1.v2.bin`** (`713k` structs) | `77.09 → 74.86 MB` | `ID 34,244 → 0` (`-100%`); `Pair 18,360 → 580` (`-96.84%`) | **`-2.23 MB` (`-2.89%`)** |
| **`perf112p` (`realistic`)** | `7.93 → 7.68 MB` (`perf-gate 7.70/7.71 MB`) | `ID → 0`, `Pair → 28` | **`-0.25 MB` (`-3.15%`, `-52.02%` vs upstream)** |
| **`doc3.v2.bin`** (`222k` structs) | `66.61 → 66.60 MB` | `0 → 0` | Neutral (`0%` overhead) |

- **5-Run Solo `perf-gate.js` Median (`25` samples, `13/13 PASS`)**: `v1/v2.encodeCpuMs 23.50 / 25.50 ms` (`-1.75 ms` faster V2 vs pre-cut), `v1/v2.coldLoadCpuMs 360 / 375 ms` (`0.00%` delta), `v1/v2.coldLoadAlloc 12.59 / 12.51 MB` (`-0.21 MB` V2), `v1/v2.coldLoadRetainedHeap 7.70 / 7.71 MB` (**`-51.76% / -52.02%` vs upstream**).

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: `BIT16..BIT30` are strictly internal to `Item#info` and never emitted on V1 or V2 wire streams. `doc1`/`doc2`/`doc3` V1/V2 SHA-256 and `10/10` oracle SHA-256 digests are bit-exact.
- **Exhaustive Boundary & Scale Coverage (Suite `9bx`)**: Verified all 23 reachable bit patterns × 4 decoders, `0x3ffffffe..0x40000001` boundary torture + cross-boundary `split`/`mergeWith`/`set id`, `8/22` (`dO=255, rk=0x3fffff`), `2^53+4` float64 guard, `uint32 >= 2^30` & `uint53` client IDs, post-`Doc#destroy()` re-encode, and a **4,102-client causal V1/V2 roundtrip** crossing the `<=16` linear scan, `17` Map promotion, `4,095` Smi ceiling, and `4,096..4,101` `ID` fallback.
- **Verification**: Native `353/353`, `wire-compat-oracle` `84/84` (`86/86` after R63b), fuzzers `4/4 + 16/16`, `standard`/`tsc`/`dpdm` 0, Red-Team Audit R61 First-Round **`VERDICT: APPROVE`**.
