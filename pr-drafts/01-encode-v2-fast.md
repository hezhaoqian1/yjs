# PR 1: `perf(encoding): single-pass V2 UTF-8 streaming & monomorphic struct encoding (ENCODE-V2-FAST)`

> **Local Reference**: Commit `6fec7af` | **Dependencies**: None (fully standalone) | Shared benchmark methodology & fixtures: [README.md](README.md)

---

## Motivation

During Sync Step 2 on tens-of-MB documents (`doc1`, `doc2`, `doc3`), profiling revealed that **V2 full state encoding (`encodeStateAsUpdateV2`) was `2.7×–3.6×` slower than V1** (`307–378 ms` vs `106–115 ms`), negating V2's wire-size advantage on high-throughput sync servers:

- `UpdateEncoderV2#toUint8Array` consumed **`21.4%–25.8%`** of total encode CPU by pushing hundreds of thousands of short strings into `sarr[]`, joining them into a giant `ConsString`, and scanning the combined string twice to encode UTF-8 (`+18.4%` extra `utf8ByteLengthNative` on CJK-heavy `doc3`), allocating **`28–53 MB`** of transient garbage per encode call.
- Per-struct V2 encoding invoked polymorphic `struct.write(encoder, ...)` and `lib0` RLE/varInt sub-encoders on every struct, preventing TurboFan inlining across large multi-client stores.

---

## Summary of Changes

- **Files**: `src/utils/UpdateEncoder.js`, `src/utils/encoding-helpers.js`, `src/utils/encoding.js`, `src/utils/updates.js`, `src/utils/Transaction.js`, `src/utils/ids.js`
- **Single-Pass `Utf8ByteStream` & Internal Fast V2 Encoder (`UpdateEncoder.js`)**:
  - Added a dedicated monomorphic `Utf8ByteStream` (`allocStrSlab` with `1 MiB` slab cap, never mutating `lib0/encoding.Encoder#cbuf`) with a single-pass RFC 3629 UTF-8 writer (`<= 64`-char ASCII-prefix fast path + Node `Buffer.write` SIMD / Browser `TextEncoder.encodeInto`).
  - Automatic lone-surrogate boundary sanitization ensures cross-entry lone high/low surrogates never fuse across adjacent string entries (preserving exact legacy `StringEncoder` byte output).
  - Exposed internal `createFastUpdateEncoderV2(largeHint)` and wired it into `encodeStateAsUpdateV2`, `mergeUpdatesV2`, `diffUpdateV2`, `cloneDoc`, `integrateStructs`, `convertUpdateFormat`, `intersectUpdateWithContentIdsV2`, and `Transaction` `'updateV2'`.
  - Public `new UpdateEncoderV2()` keeps `_strBytes === null` (100% `stringEncoder` observability for subclasses) while upgrading its `toUint8Array()` assembly with Node `Buffer` SIMD.
- **Split-Cold V2 Sub-Encoders & Monomorphic Struct Writers (`UpdateEncoder.js`, `encoding-helpers.js`, `ids.js`)**:
  - Added split-cold `writeVarUintFast`, `writeSignedVarIntFast` (preserving IEEE-754 `-0` `[0x40]`), `writeUintOptRleFast`, `writeIntDiffOptRleFast` (`diff * 2 + hasCount` across negative & `> 2^31`/`uint52` diffs), `writeRleUint8Fast`, and upgraded non-ASCII `writeFastVarString`/`writeFastAny`.
  - Added monomorphic `writeFullClientStructsV2` & `writeStructV2Fast` (zero `ynode.js` circular dependency, 1-entry root-key cache, branchless `wireInfo`, full coverage of all 9 `Content*` types + `GC` + `Skip` + `tailItem`/`tailStr`) and direct `writeDeleteSetFromStructStore`.

---

## Before / After Benchmarks

*Same-machine interleaved A/B (`6b75ca3` → `6fec7af`, Node v24.19.0 win32-x64, median-of-3; **100% V1 & V2 SHA-256 bit-exact across all 3 docs**).*

| Workload | `doc1` (12.9 MB V2, 713k) | `doc2` (12.7 MB V2, 45k YNodes) | `doc3` (29.7 MB V2, CJK+JSON) |
|---|---:|---:|---:|
| **Stateful V2 Full Encode (Clean Paired Latency)** | `193.8 → 91.2 ms` (**`2.13×`**) | `531.4 → 211.4 ms` (**`2.51×`**) | `210.5 → 106.6 ms` (**`1.97×`**) |
| **Stateful V2 Full Encode (3-Way Interleaved Latency)** | `282.2 → 138.8 ms` (**`2.03×`**) | `291.2 → 158.6 ms` (**`1.84×`**) | `250.9 → 133.8 ms` (**`1.88×`**) |
| **Stateful V2 Full Encode (Transient Alloc)** | `28.0 → 7.6 MB` (**`-72.9%`**) | `40.0 → 8.6 MB` (**`-78.5%`**) | `53.1 → 6.7 MB` (**`-87.4%`**) |
| **Stateful V2 95% Reconnect (Latency)** | `75.5 → 35.5 ms` (**`2.13×`**) | `71.6 → 40.6 ms` (**`1.76×`**) | `83.3 → 64.0 ms` (**`1.30×`**) |
| **Stateful V2 95% Reconnect (Transient Alloc)** | `5.6 → 4.5 MB` (**`-19.6%`**) | `3.8 → 2.3 MB` (**`-39.5%`**) | `14.5 → 8.7 MB` (**`-40.0%`**) |
| **Stateless `diffUpdateV2` `0%` Bonus (Latency)** | `488.7 → 285.2 ms` (**`1.71×`**) | `552.4 → 439.0 ms` (**`1.26×`**) | `506.7 → 464.7 ms` (**`1.09×`**) |

- **V2 vs V1 Parity Restored**: V2 full encode now matches or beats V1 on all 3 large fixtures (`doc1` `91.2` vs `90.1 ms`, `doc2` `211.4` vs `217.1 ms`, `doc3` `106.6` vs `134.9 ms`).
- **Quiet `perf-gate.js` (`13/13 PASS`)**: `v2.encodeCpuMs` dropped from `15.63 ms` (and `52.88 ms` upstream) to **`9.88 ms` (`-81.3%` vs upstream)**; `3/3` SHA-256 exact.

---

## Wire-Format & Public API Compatibility

- **100% V2 Wire Bit-Exactness**: Identical byte output against legacy `UpdateEncoderV2` (`SlowRefUpdateEncoderV2`) across all 9 `Content*` types, `GC`, `Skip`, partial `offset`/`offsetEnd` slicing, `ContentFormat`/`ContentAny` with `-0` & `2^52` diffs, lone surrogate boundaries, and all `13/13` locked SHA-256 digests.
- **Public Subclass Observability Preserved**: External code constructing `new UpdateEncoderV2()` or passing custom `UpdateEncoderV2` subclasses into `writeStateAsUpdate` continues to populate `stringEncoder`, `infoEncoder`, `parentInfoEncoder`, and `restEncoder` without bypassing overrides.
- **Verification**: Native tests `353/353`, `wire-compat-oracle` `52/52` (added Suite `9ar`, 10 sub-suites incl. live `'updateV2'` parity vs `SlowRefUpdateEncoderV2`), `standard`/`tsc`/`dpdm` 0 errors/cycles, Red-Team Audit R28 **`VERDICT: APPROVE`**.
