# PR 4: `perf(memory): compact 9-field (96B) Item layout with BIT12-15 implicit origins & 11/19-bit Smi packing (MEM-ITEM-1)`

> **Local Reference**: Commit `3a205a8` | **Dependencies**: None (fully standalone) | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

V8 heap snapshots of single loaded tens-of-MB documents (`Doc({ gc: true })`) showed that **`object:Item` (`120.0 B` = 12 own fields on 64-bit V8) accounts for `65.6%–72.5%` of all retained memory**, while every other non-string class is `< 5%`:

- `doc1` (`100.23 MB` retained): `object:Item` = **`81.5 MB` (`72.5%`, `712,587` items)**
- `doc2` (`118.79 MB` retained): `object:Item` = **`90.5 MB` (`65.6%`, `790,917` items)**
- `doc3` (`75.42 MB` retained): `object:Item` = **`25.4 MB` (`24.3%`, `222,035` items)**

Empirical field-distribution profiling across `doc1`, `doc2`, `doc3`, and `perf112p` revealed that the 4 origin fields (`_originClient`, `_originClock`, `_rightOriginClient`, `_rightOriginClock` = **`32 B` / `26.7%`** of every `Item`) are overwhelmingly redundant after integration:
- `68.7%–85.6%` of items have `origin === null` or `origin === left`'s last ID;
- `99.4%–100.0%` of non-implicit `origin`s belong to the item's own client;
- By Lamport causality, **`100.0%`** of same-client `rightOrigin`s satisfy `rightOriginClock <= item._clock` (`dR >= 0`), so paired same-client deltas fit unsigned inside a single positive 30-bit V8 Smi;
- `90.9%–99.0%` of cross-client explicit `rightOrigin`s match the exact same immutable `ID` as an immediately adjacent linked neighbor (`item.left` or `item.right`).

*(Note: A simpler 10-field `104 B` non-implicit prototype was evaluated and discarded because cross-client `origin`/`rightOrigin` allocations would have regressed `doc2` by `+6.0%`.)*

---

## Summary of Changes

- **Files**: `src/structs/Item.js`, `src/utils/encoding-helpers.js`, `src/utils/encoding.js`, `src/utils/Renderer.js`, `src/utils/UndoManager.js`, `src/utils/updates.js`, `benchmarks/lab/heap-profile.js`
- **9-Field (`96 B`) Monomorphic `Item` Layout (`src/structs/Item.js`)**:
  - Replaced `_originClient`, `_originClock`, `_rightOriginClient`, `_rightOriginClock` (4 slots = `32 B`) with a single Tagged `_origins` slot (`8 B`), reducing `Item` base size from **`120 B` → `96 B` (`-20.0%`)**.
  - Encoded origin/rightOrigin storage modes in 4 free positive-Smi bits of `Item#info`:
    - `BIT12` (`ORIGIN_IMPLICIT`): `origin === (left._client, left._clock + left.length - 1)` — zero extra storage, enabled only after linking into a live `YNode`.
    - `BIT14` (`RIGHT_IMPLICIT`): `rightOrigin === (right._client, right._clock)` — zero extra storage.
    - `BIT13` / `BIT15` (`ORIGIN_SAME_CLIENT` / `RIGHT_SAME_CLIENT`): single same-client clock stored as a direct V8 Smi (`0..0x3fffffff`); paired same-client origins pack 11-bit unsigned `dO = _clock - oClock` (`0..2047`) and 19-bit unsigned `dR = _clock - rClock` (`0..524287`) into a single positive 30-bit Smi (`dO | (dR << 11)`).
    - Fallback: immutable standalone `ID` (deduplicated strictly across linked neighbors via `tryShareNeighborId` — zero hash maps, zero cross-doc sharing) or immutable `OriginPair(oc, ok, rc, rk)`.
  - Both `Item._origins` and `OriginPair` are `Tagged`-warmed in `_warmItemMap` so `uint53` client IDs and `> 2^30` clocks never trigger V8 `Representation::Double` `HeapNumber` boxing.
- **Strict Lazy Materialization & Fast-Path Inlining (`Item.js`, `encoding-helpers.js`, `encoding.js`, `Renderer.js`, `UndoManager.js`, `updates.js`)**:
  - `materializeOrigin` / `materializeRightOrigin` run before every link, length, or ID redirect: `Item#integrate` (including reading `rightOrigin` before `this._clock += offset` when `offset > 0`), `Item#split` (both integrated `transaction != null` and linked `split(null, diff)`), `Item#mergeWith` (with `ORIGIN_IMPLICIT ? right.left === this` fast check + opportunistic `BIT14` re-compaction), and `Item#set id` override.
  - Exported monomorphic `getItemOriginClient`/`Clock` and `getItemRightOriginClient`/`Clock`, with branch-minimal `BIT12..BIT15` fast paths in `writeItemHeader`, `writeStructV2Fast`, `writeFullClientStructsV2`, and `getMissing`.

---

## Before / After Benchmarks

*Same-machine 3-round interleaved A/B (`a333cfd` → `3a205a8`, Node v24.19.0 win32-x64, median-of-3; **100% V1 & V2 SHA-256 bit-exact across all 5 fixtures**).*

| Fixture | Retained Heap (Before → After) | Effective `Item` Size (incl. `ID`+`OriginPair`) | Cold Load (Before → After) | Encode V2 / V1 (Before → After) | Retained V8 `HeapNumber`s |
|---|---:|---:|---:|---:|---:|
| **`doc1`** (`713k` items) | `109.8 → 95.8 MB` (**`-13.9 MB` / `-12.7%`**) | `120.0 → 99.4 B` (**`-17.2%`**) | `470.1 → 528.3 ms` (`0.89×`) | `152.4→145.8` / `135.2→128.6 ms` (**`1.05×`**) | `136 → 136` |
| **`doc2`** (`791k` items) | `128.2 → 112.7 MB` (**`-15.5 MB` / `-12.1%`**) | `120.0 → 99.2 B` (**`-17.3%`**) | `733.4 → 750.4 ms` (`0.98×`) | `189.1→216.7` / `195.1→204.8 ms` | `106 → 108` |
| **`doc3`** (`222k` items) | `86.4 → 81.5 MB` (**`-5.0 MB` / `-5.8%`**) | `120.0 → 96.0 B` (**`-20.0%`**) | `283.1 → 298.6 ms` (`0.95×`) | `114.5→125.0` / `172.3→179.5 ms` | `116 → 120` |
| **`perf112p`** (`68.8k` items) | `22.2 → 20.9 MB` (**`-1.3 MB` / `-5.8%`**) | `120.0 → 99.8 B` (**`-16.8%`**) | `98.5 → 112.6 ms` (`0.87×`) | `35.4→40.3` / `32.3→36.0 ms` | `2,931 → 2,936` |
| **`uint53_20k`** (10 `uint53` clients) | `15.6 → 15.2 MB` (**`-0.3 MB` / `-2.1%`**) | `120.0 → 114.5 B` (**`-4.6%`**) | `40.5 → 49.2 ms` (`0.82×`) | `12.6→14.0` / `11.2→13.7 ms` | **`57,443 → 30,208` (`-47.4%`)** |

- **Quiet `perf-gate.js` (`13/13 PASS`)**:
  - `v1 / v2.coldLoadRetainedHeap`: `10.11 / 10.11 MB →` **`8.83 / 8.77 MB`** (**`-12.7% / -13.3%`** vs pre-cut, **`-44.7% / -45.4%`** vs upstream `15.96 / 16.07 MB`).
  - `v1 / v2.coldLoadAlloc`: `16.35 / 16.53 MB →` **`15.88 / 15.95 MB`** (**`-72.4% / -69.3%`** vs upstream).
  - `v1 / v2.encodeCpuMs`: **`13.63 / 11.63 ms`** (**`-68.3% / -78.0%`** vs upstream), `3/3` SHA-256 exact.

---

## Wire-Format & Public API Compatibility

- **Zero Wire-Format Changes**: V1 and V2 headers mask `Item#info` strictly to `BIT7 | BIT8` + `(BIT10 >>> 4)`; `BIT12–BIT15` never appear on the wire. All `13/13` locked SHA-256 digests and all 5 large fixtures roundtrip bit-for-bit identically.
- **Public `Y.Item` API & Immutability Preserved**:
  - Public getters `item.origin`, `item.rightOrigin`, and `item.id` always allocate fresh `ID` instances — shared internal `_origins` `ID` objects are never exposed or mutated.
  - Public setters (`item.id = ...`, `item.origin = ...`, `item.rightOrigin = ...`) and `item.split(transaction, diff)` (both `transaction != null` and linked `transaction == null`) preserve all origin coordinates and linked-neighbor `BIT12`/`BIT14` invariants.
  - `uint53` client IDs (`> 2^52`), high clocks (`> 2^30`), negative/out-of-range deltas, and fractional/NaN synthetic clocks all fall back safely to `ID` / `OriginPair`.
- **Verification**: Native tests `353/353`, `wire-compat-oracle` `55/55` (added Suite `9au`, `9au.1–9au.4` covering exact 9-field layout, all 7 storage modes, `2047`/`2048` & `524287`/`524288` boundaries, linked `set id`/`split(null)`/dual-materialization upgrades, `integrate(offset>0)` with packed Smi, live `DiffRenderer#acceptChanges`, and 10 randomized multi-client `uint53` docs), `undo-gc-fuzzer` `4/4`, `idset-blockset-algebra-fuzzer` `16/16`, `standard`/`tsc`/`dpdm` 0 errors/cycles, Red-Team Audit R31 **`VERDICT: APPROVE`**.
