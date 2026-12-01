# Upstream PR Draft — Large-Document Sync, GC, DeleteSet & Retained Memory Optimizations (`@y/y` v14)

> **Draft Status**: Local-only (`ai-lab/yjs-hardening`, base `origin/main` `15b0a62` = `@y/y` `14.0.0-rc.30`). Not pushed.
> **Recommended Submission Shape**: Can be submitted either as a cohesive 4-commit PR or as 4 independent, self-contained PRs in the order below (`PR 1` → `PR 4`). Every commit is 100% wire-format and public-API backward compatible, introduces zero new or circular dependencies, and passes all 353 native Yjs tests plus bit-exact V1/V2/DeleteSet SHA-256 verification.

---

## 1. Motivation

On tens-of-megabyte collaborative Yjs v14 documents (`12.7–30.7 MB` encoded updates, `220k–790k` structs, multi-client concurrent edits, nested `YNode` trees, rich-text formatting, CJK & JSON payloads), CPU profiling and V8 heap snapshots exposed four user-visible bottlenecks:

1. **V2 Server Full Encode `2.7×–3.6×` Slower Than V1 (`encodeStateAsUpdateV2`)**:
   - `UpdateEncoderV2#toUint8Array` accumulated hundreds of thousands of short strings in `sarr[]`, concatenated them into a massive `ConsString`, and ran two UTF-8 encoding passes (`21%–26%` of total CPU, plus `18.4%` `utf8ByteLengthNative` on CJK-heavy docs), allocating `28–53 MB` of transient garbage per call.
2. **Stateless Server Diff (`diffUpdate` / `diffUpdateV2`) Allocated `127–185 MB` of Throwaway `Item`s Per Call**:
   - Phase 2 of `diffStructsToWriter` decoded every emitted struct into full `Item` / `Content*` / `YNode` objects and UTF-16 JS strings, immediately re-encoded them to UTF-8, and threw them away (`489–552 ms` and `127–185 MB` transient allocation on `0%` full diffs).
3. **Bulk Subtree Deletion / GC & Large DeleteSet Merging**:
   - Deleting large nested `YNode` subtrees under `gc: true` performed per-item binary search (`findIndexSS`) and allocated ~400k throwaway `GC` structs only for `mergeStructsFrom` to compact them down milliseconds later; `ContentType#delete` and `ContentType#gc` also allocated per-node closures and re-scanned `defaultGcFilter`.
   - Merging many overlapping DeleteSets (`mergeIdSets` on 40 × 20k = 800k ranges) spent `151.7 ms` re-allocating and sorting unmerged `IdRange` arrays.
4. **`Item` Dominated `65.6%–72.5%` of Retained Heap on Loaded Large Documents**:
   - V8 heap snapshots of single loaded `Doc({ gc: true })` instances showed `object:Item` (`120.0 B` = 12 own slots on 64-bit V8) accounting for **`81.5 MB` (`72.5%`)** on `doc1` (`712,587` items) and **`90.5 MB` (`65.6%`)** on `doc2` (`790,917` items), with all other non-string classes `< 5%`.
   - Four of those twelve fields (`_originClient`, `_originClock`, `_rightOriginClient`, `_rightOriginClock` = `32 B` / `26.7%` of every `Item`) were redundant for `70%–94%` of items whose `origin` equals `left`'s last ID, `rightOrigin` equals `right`'s first ID, or whose explicit coordinates belong to the item's own client with small Lamport-causal deltas (`dR >= 0` holds `100.0%` of the time by causality).

---

## 2. Summary of the 4 Atomic Cuts

### Cut 1 — `ENCODE-V2-FAST` (`6fec7af`): Single-Pass V2 UTF-8 Streaming & Monomorphic Encoding
- **Files**: `src/utils/UpdateEncoder.js`, `src/utils/encoding-helpers.js`, `src/utils/encoding.js`, `src/utils/updates.js`, `src/utils/Transaction.js`, `src/utils/ids.js`
- **Mechanism**:
  - Dedicated monomorphic `Utf8ByteStream` (`allocStrSlab` 1 MiB slab cap) wired through internal `createFastUpdateEncoderV2(largeHint)` into `encodeStateAsUpdateV2`, `mergeUpdatesV2`, `diffUpdateV2`, `cloneDoc`, `convertUpdateFormat`, `intersectUpdateWithContentIdsV2`, and `Transaction` `'updateV2'`.
  - Single-pass RFC 3629 UTF-8 encoding (`<= 64` ASCII fast loop + Node `Buffer.write` SIMD / Browser `TextEncoder.encodeInto`) with automatic boundary lone-surrogate sanitization (preventing V2 `StringEncoder` cross-entry surrogate fusion).
  - Split-cold inlined V2 sub-encoders (`writeVarUintFast`, `writeSignedVarIntFast` preserving `-0` `[0x40]`, `writeUintOptRleFast`, `writeIntDiffOptRleFast`, `writeRleUint8Fast`) and monomorphic `writeFullClientStructsV2`/`writeStructV2Fast` (zero `ynode.js` cycle, 1-entry root-key cache), plus direct `writeDeleteSetFromStructStore`.
  - Public `new UpdateEncoderV2()` keeps `_strBytes === null` so subclasses inspecting `stringEncoder` remain 100% observable while gaining Node `Buffer` SIMD in `toUint8Array()`.

### Cut 2 — `DIFF-STREAM-1` (`43f9ee3`): Zero-`Item` V1/V2 Streaming `diffUpdate` & `diffUpdateV2`
- **Files**: `src/utils/updates.js`, `src/utils/UpdateDecoder.js`, `src/utils/UpdateEncoder.js`, `src/utils/encoding.js`
- **Mechanism**:
  - Zero-`Item` V1→V1 (`streamStructV1ToV1`, `copyV1StringDirect`, `validateUtf8SliceV1`) and V2→V2 Phase 2 streaming (split per-client `streamClientStructsV2` + out-of-line cold `emitStraddleItemV2` + `copyV2StringToV2` + `streamV2KeyToV2`, staying within TurboFan's inlining budget so `0%` and `95%` diffs never cross-deopt).
  - Raw-UTF-8 streaming (`_rawStrMode`) + upfront 8-byte unrolled pure-ASCII fast path (`_rawStrAscii`) + `enableV2KeyDiscard` + unread-tail RFC 3629 validation (`validateRemainingRawUtf8`) in `diffUpdateV2`, routing cross-slice split surrogates through `readRawStringSlice` + `writeV2StringDirect`.
  - Split-cold RLE refills (`readUintOptRleRefill`, `readIntDiffOptRleRefill` with 1/2/3-byte signed varInt fast paths, `readRleUint8Refill`) and 32-bit shift fast path in `writeSignedVarIntSlow`.

### Cut 3 — `GC-MERGE-1` (`e455750`): Deferred `BIT11` GC Coalescing, Zero-Closure Delete/GC & K-Way `IdSet` Tournament
- **Files**: `src/utils/transaction-helpers.js`, `src/utils/Transaction.js`, `src/structs/Item.js`, `src/utils/Doc.js`, `src/utils/ids.js`
- **Mechanism**:
  - **Deferred `BIT11` (`gcPending`) Coalescing**: `ContentType#gc(..., deferGc=true)` marks `item.info |= BIT11` and records per-client `[min, maxEnd)` bounds in `tr._gcMergeRanges`, deferring materialization to a single bounded `mergeStructsFrom` / `flushGcMergeRanges` sweep (handling `structs.length === 1` and `insSet` overlap cleanly) — eliminating per-item `findIndexSS` and ~400k throwaway `GC` objects. Public `tryGc` wraps in `try ... finally` to unconditionally flush `tr._gcMergeRanges` even if a custom `gcFilter` throws mid-pass.
  - **Zero-Closure Iterative Delete & GC**: Re-entrancy-safe module stacks (`_gcCheckStack`, `_deleteStack`, `_gcStack`, saving `base = stack.length`, nulling slots on pop and in `finally`), `defaultGcFilter` fast path (re-exported by `Doc.js`, 0 cycles), deduped `addChangedTypeToTransaction`, and local DeleteSet client caching.
  - **`IdRanges` & `IdSet` Algebra**: In-place introsort (`sortFlatIdPairs` + heapsort fallback) for `IdRanges#_pending` flat-pair spill (`>= 16` unsorted ranges) with backward-adjacent coalescing; bottom-up flat pairwise tournament in `mergeIdSets` (`K >= 3`) + `mergeTwoSortedIdRanges` (`K = 2`) collapsing overlapping ranges exponentially; zero-trash `_diffSet` & `_intersectSets` strictly guarding `sorted = true` with `_setRanges instanceof IdRanges && !_setRanges._hasAttrs`.

### Cut 4 — `MEM-ITEM-1` (`3a205a8`): Compact 9-Field (`96 B`) `Item` Layout (`BIT12–BIT15` Implicit Origins & 11/19-bit Smi Packing)
- **Files**: `src/structs/Item.js`, `src/utils/encoding-helpers.js`, `src/utils/encoding.js`, `src/utils/Renderer.js`, `src/utils/UndoManager.js`, `src/utils/updates.js`
- **Mechanism**:
  - Replaced `_originClient`, `_originClock`, `_rightOriginClient`, `_rightOriginClock` (4 slots = `32 B`) with a single Tagged `_origins` slot (`8 B`), shrinking `Item` from **12 fields (`120 B`) → 9 fields (`96 B`, `-20%` base)**.
  - Governed by 4 free Smi bits in `Item#info`:
    - `BIT12` (`ORIGIN_IMPLICIT`): `origin === (left._client, left._clock + left.length - 1)` — zero storage, enabled only after linking into a live `YNode`.
    - `BIT14` (`RIGHT_IMPLICIT`): `rightOrigin === (right._client, right._clock)` — zero storage.
    - `BIT13` / `BIT15` (`ORIGIN_SAME_CLIENT` / `RIGHT_SAME_CLIENT`): single same-client clock stored as a direct V8 Smi (`0..0x3fffffff`); paired same-client origins pack 11-bit unsigned `dO = _clock - oClock` (`0..2047`) and 19-bit unsigned `dR = _clock - rClock` (`0..524287`) into one non-negative 30-bit V8 Smi (`dO | (dR << 11)`).
    - Fallback: immutable standalone `ID` (deduplicated across linked neighbors via `tryShareNeighborId` with zero hash tables or cross-doc sharing) or immutable `OriginPair(oc, ok, rc, rk)`. Both `Item._origins` and `OriginPair` are `Tagged`-warmed in `_warmItemMap` to prevent `HeapNumber` boxing on `uint53` client IDs.
  - Strict lazy materialization (`materializeOrigin` / `materializeRightOrigin`) runs before every link/length/id redirect (`Item#integrate`, `Item#split` incl. linked `split(null, diff)`, `Item#mergeWith`, `Item#set id`), with opportunistic `BIT14` re-compaction on `Item#mergeWith`.

---

## 3. Verified Before / After Benchmarks

*Methodology: Strict same-machine 3-round interleaved A/B or 3-way A/B/C subprocess benchmarks on Node v24.19.0 (win32-x64), median-of-3, across tens-of-MB real-scale fixtures (`doc1`: 16.8/12.9 MB, 713k structs; `doc2`: 16.8/12.7 MB, 45k nested YNodes; `doc3`: 30.7/29.7 MB, CJK+JSON), `perf112p` (`112.8p`, 68.8k structs), `uint53_20k` (10 `uint53` clients), and 400k–800k DeleteSet stress suites. **100% V1, V2, and DeleteSet SHA-256 bit-exact across every cut.***

### 3a. Per-Cut Headline Results

| Cut | Workload / Fixture | Latency (Before → After) | Speedup | Memory (Before → After) | Memory Delta |
|---|---|---:|---:|---:|---:|
| **`ENCODE-V2-FAST`** | Stateful V2 full encode (`doc1` / `doc2` / `doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean paired)* | Alloc: `28.0→7.6` / `40.0→8.6` / `53.1→6.7 MB` | **`-72.9%` to `-87.4%`** |
| **`ENCODE-V2-FAST`** | Stateful V2 95% reconnect (`doc1` / `doc2` / `doc3`) | `75.5→35.5` / `71.6→40.6` / `83.3→64.0 ms` | **`1.30×–2.13×`** | Alloc: `5.6→4.5` / `3.8→2.3` / `14.5→8.7 MB` | **`-19.6%` to `-40.0%`** |
| **`DIFF-STREAM-1`** | Stateless `diffUpdateV2` `0%` (`doc1` / `doc2` / `doc3`) | `285→158` / `439→197` / `465→183 ms` *(vs pre-wave: `489/552/507 ms`)* | **`1.80×–2.54×`** *(cumul. **`2.77×–3.09×`**)* | Alloc: `107→16.1` / `131→16.7` / `141→23.9 MB` *(vs pre-wave: `127/162/185 MB`)* | **`-83.1%` to `-87.3%`** *(cumul. **`-87.1%` to `-89.7%`**)* |
| **`DIFF-STREAM-1`** | Stateless `diffUpdateV2` `50%` (`doc1` / `doc2` / `doc3`) | `244→161` / `258→223` / `334→180 ms` | **`1.16×–1.85×`** | Alloc: `53.9→11.6` / `69.7→12.3` / `82.9→21.6 MB` | **`-73.9%` to `-82.4%`** |
| **`DIFF-STREAM-1`** | Stateless `diffUpdateV2` `95%` (`doc1` / `doc2` / `doc3`) | `140→108` / `225→142` / `197→150 ms` | **`1.29×–1.59×`** | Alloc: `14.8→11.4` / `10.5→6.7` / `31.6→18.1 MB` | **`-23.0%` to `-42.7%`** |
| **`DIFF-STREAM-1`** | Stateless `diffUpdate` V1 `0%` (`doc1` / `doc2` / `doc3`) | `232→131` / `447→223` / `367→189 ms` | **`1.76×–2.01×`** | Alloc: `104→15.0` / `129→16.6` / `87.4→32.7 MB` | **`-62.6%` to `-87.1%`** |
| **`GC-MERGE-1`** | Bulk 50% text delete + GC (`doc1_del50`) | `242.2 → 158.6 ms` *(cleanup `1.68×`)* | **`1.53×`** | Alloc: `52.8 → 22.7 MB` | **`-57.0%`** |
| **`GC-MERGE-1`** | Bulk 50% nested subtree delete + GC (`doc2_del50`) | `443.9 → 235.3 ms` *(cleanup `2.28×`)* | **`1.89×`** | Alloc: `67.8 → 34.9 MB` | **`-48.5%`** |
| **`GC-MERGE-1`** | Bulk 50% delete + custom `gcFilter` (`doc2_del50_filter`) | `482.1 → 309.5 ms` *(cleanup `1.68×`)* | **`1.56×`** | *(protected-subtree scan)* | — |
| **`GC-MERGE-1`** | `mergeIdSets` 800k ranges, 40×20k (`mergeIdSets_800k`) | `151.7 → 25.0 ms` | **`6.08×`** | Alloc: `39.7 → 43.0 MB` *(flat tournament scratch)* | `+8.3%` |
| **`GC-MERGE-1`** | `diffIdSet` + `intersectSets` 400k (`diffIntersect_400k`) | `36.0 → 21.2 ms` | **`1.70×`** | Alloc: `49.6 → 36.6 MB` | **`-26.2%`** |
| **`GC-MERGE-1`** | `UndoManager#clear()` / heavy-del `mergeUpdatesV2` | `7.5→6.7` / `6.5→5.5 ms` | **`1.12×` / `1.18×`** | Alloc: `3.4→2.1` / `4.1→3.0 MB` | **`-38.2%` / `-26.8%`** |
| **`MEM-ITEM-1`** | Loaded `doc1` retained heap (`713k` items) | Enc V2/V1: `152→146` / `135→129 ms` (**`1.05×`**) | **`1.05×`** *(load `0.89×`)* | Retained: `109.8 → 95.8 MB` (`EffItem`: `120.0 → 99.4 B`) | **`-13.9 MB` (`-12.7%` total / `-17.2%` Item)** |
| **`MEM-ITEM-1`** | Loaded `doc2` retained heap (`791k` items) | Load: `733.4 → 750.4 ms` (`0.98×`) | `0.98×` | Retained: `128.2 → 112.7 MB` (`EffItem`: `120.0 → 99.2 B`) | **`-15.5 MB` (`-12.1%` total / `-17.3%` Item)** |
| **`MEM-ITEM-1`** | Loaded `doc3` retained heap (`222k` items) | Load: `283.1 → 298.6 ms` (`0.95×`) | `0.95×` | Retained: `86.4 → 81.5 MB` (`EffItem`: `120.0 → 96.0 B`) | **`-5.0 MB` (`-5.8%` total / `-20.0%` Item)** |
| **`MEM-ITEM-1`** | `uint53` multi-client `HeapNumber` count (`uint53_20k`) | Load: `40.5 → 49.2 ms` | — | Retained `HeapNumber`s: `57,443 → 30,208` | **`-47.4%` fewer `HeapNumber`s** |

### 3b. Automated Regression Gate Progression (`perf-gate.js` vs Upstream `15b0a62`, Median-of-5)

| Metric (`~112.8p`, 259k chars, 68.8k structs) | Upstream (`15b0a62`) | After `ENCODE-V2-FAST` | After `DIFF-STREAM-1` | After `GC-MERGE-1` | **After `MEM-ITEM-1` (`3a205a8`)** | Delta vs Upstream |
|---|---:|---:|---:|---:|---:|---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | exact | exact | **exact (`3/3`)** | **`0%` (bit-exact)** |
| **`v1.encodeCpuMs`** | `43.00 ms` | `9.75 ms` | `13.75 ms` | `13.63 ms` | **`13.63 ms`** | **`-68.30%`** |
| **`v2.encodeCpuMs`** | `52.88 ms` | `9.88 ms` | `13.75 ms` | `13.63 ms` | **`11.63 ms`** | **`-78.01%`** |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | `204.00 ms` | `204.00 ms` | `140.00 ms` | **`171.00 ms`** | **`-52.50%`** |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | `192.00 ms` | `187.00 ms` | `203.00 ms` | **`235.00 ms`** | **`-37.33%`** |
| **`v1.coldLoadAlloc`** | `57.52 MB` | `16.36 MB` | `16.38 MB` | `16.35 MB` | **`15.88 MB`** | **`-72.39%`** |
| **`v2.coldLoadAlloc`** | `51.94 MB` | `16.22 MB` | `16.28 MB` | `16.53 MB` | **`15.95 MB`** | **`-69.30%`** |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | `10.11 MB` | `10.11 MB` | `10.11 MB` | **`8.83 MB`** | **`-44.69%`** |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | `10.11 MB` | `10.11 MB` | `10.11 MB` | **`8.77 MB`** | **`-45.41%`** |

---

## 4. Wire-Format & Public API Compatibility

1. **100% V1, V2, and DeleteSet Byte-for-Byte Compatibility**:
   - **Zero wire-format changes**: V1 and V2 struct headers strictly mask `Item#info` to existing wire bits (`BIT7 | BIT8` + `(BIT10 >>> 4)`); internal `BIT11` (`gcPending`) and `BIT12–BIT15` (origin storage modes) never reach the wire.
   - **13 / 13 locked SHA-256 digests** (`10` in `wire-compat-oracle.js` + `3` in `perf-gate.js`) plus **all 5 large fixtures (`doc1`/`doc2`/`doc3`/`perf112p`/`uint53_20k`)** produce byte-identical V1, V2, DeleteSet, and Delta outputs against upstream `15b0a62` and independent legacy reference encoders/decoders (`SlowRefUpdateEncoderV2`, legacy `diffUpdate`).
   - **Surrogate & RFC 3629 UTF-8 Safety**: Lone high/low surrogate boundary sanitization matches legacy V2 `StringEncoder` exactly; all 10 RFC 3629 invalid UTF-8 sequences and BOMs in V1/V2 streaming diff and unread tails are validated identically; V2 RLE padding DoS caps remain enforced across both streamed and straddled paths.
2. **Public API & Subclass Contract Preserved**:
   - `new UpdateEncoderV2()` keeps `_strBytes === null` and full `stringEncoder` / `infoEncoder` / `parentInfoEncoder` observability for custom subclasses (`ENCODE-V2-FAST`).
   - `Y.tryGc(tr, idset, gcFilter)` is exception-safe (`try ... finally` flushes `_gcMergeRanges`), guaranteeing zero `BIT11` items escape even when a caller catches a throwing `gcFilter` inside `doc.transact`.
   - `Y.diffIdSet`, `Y.intersectSets`, and `Y.mergeIdSets` preserve exact `IdSet` / `IdMap` / `AttrRanges` interoperability (including `IdSet`s populated via `insertIntoIdSet(idSet, idMap)` with adjacent differing-attr ranges) and never mutate input `IdRange` instances (`_lastIsUsed = true`).
   - `Y.Item` preserves all public getters and setters (`id`, `origin`, `rightOrigin`, `content`, `left`, `right`, `parent`, `parentSub`, `length`, `deleted`, `keep`, `countable`, `marker`, `redone`, `split(transaction, diff)`), always returning fresh `ID` instances from `origin`/`rightOrigin`/`id` getters so internal shared `ID`s are never observable or mutable by callers.
3. **Code Hygiene & Verification Matrix (`3a205a8`)**:
   - **Dependencies**: Zero new dependencies, zero circular dependencies (`npx dpdm --circular --exit-code circular:1 src/index.js`).
   - **Static Checks**: `npx standard` (0 warnings/errors), `npx tsc --noEmit` (0 errors; zero new `@ts-ignore`, `eslint-disable`, or `any` in `src/`).
   - **Test Suites**:
     - Official Yjs test suite (`NODE_ENV=development node ./tests/index.js`): **353 / 353 PASS**.
     - Wire-compatibility oracle (`tests/lab/wire-compat-oracle.js`, incl. dedicated Suites `9ar`, `9as`, `9at`, `9au`): **55 / 55 PASS** (`10 / 10` SHA-256 exact).
     - Audited bug reproducers (`tests/lab/bug-reproducers.js --report`): **92 / 93 PASS** (only deferred pre-existing `BUG-RT-2`).
     - Property fuzzers (`undo-gc-fuzzer.js` **4 / 4**, `idset-blockset-algebra-fuzzer.js` **16 / 16**): **100% PASS**.
     - Automated perf & memory gate (`perf-gate.js` SOLO): **13 / 13 PASS** (`3 / 3` SHA-256 exact).
     - Independent Read-Only Red-Team Audits: **R28 (`ENCODE-V2-FAST`), R29 (`DIFF-STREAM-1`), R30 (`GC-MERGE-1`), R31 (`MEM-ITEM-1`) — all `VERDICT: APPROVE`**.
