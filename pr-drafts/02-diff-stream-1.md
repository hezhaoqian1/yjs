# PR 2: `perf(updates): zero-Item streaming V1/V2 diffUpdate & raw-UTF-8 ASCII fast path (DIFF-STREAM-1)`

> **Local Reference**: Commit `43f9ee3` | **Dependencies**: Standalone-capable (gracefully supports `outStrBytes === null` without PR #1; achieves full cumulative `2.77×–3.09×` V2 diff speedup when paired with PR #1) | Shared methodology & fixtures: [README.md](README.md)

---

## Motivation

Stateless sync servers and persistence layers frequently compute incremental catch-up diffs directly from stored updates using `diffUpdate(update, sv)` and `diffUpdateV2(update, sv)` without loading a `Y.Doc` into memory.

Even after PR #1 accelerated V2 encoding, stateless `diffUpdateV2` on tens-of-MB updates still took **`285–465 ms`** and allocated **`107–141 MB`** of transient garbage on `0%` full diffs (`127–185 MB` pre-wave) because Phase 2 of `diffStructsToWriter`:
- Decoded every emitted struct into full `Item`, `Content*`, and `YNode` instances (`17.6%` CPU in `Item` construction + `6.7%` GC on `doc3`);
- Decoded every UTF-8 string payload into a JS UTF-16 string (`8.3%` `decodeUTF8`) only to re-encode the exact same bytes back to UTF-8 and immediately discard both the string and the `Item`.

---

## Summary of Changes

- **Files**: `src/utils/updates.js`, `src/utils/UpdateDecoder.js`, `src/utils/UpdateEncoder.js`, `src/utils/encoding.js`
- **Zero-`Item` V1→V1 & V2→V2 Phase 2 Streaming (`updates.js`, `UpdateEncoder.js`)**:
  - V1→V1: Added `streamStructV1ToV1`, `copyV1StringDirect`, `validateUtf8SliceV1`, and `isStandardUpdateEncoderV1` to copy non-straddling structs and UTF-8 string payloads directly from decoder slice to encoder buffer without allocating `Item`s or UTF-16 strings.
  - V2→V2: Extracted per-client `streamClientStructsV2` + out-of-line cold `emitStraddleItemV2` + `copyV2StringToV2` + `streamV2KeyToV2` + `skipV2String`/`skipV2Key` + `writeRawUtf8Bytes`/`writeV2StringSliceDirect`. Keeping Phase 1, Phase 2, and straddle handling in separate functions stays within V8 TurboFan's inlining budget so `0%` full diffs and `95%` partial diffs never cross-deopt each other.
- **Raw-UTF-8 + Pure-ASCII Fast Path (`UpdateDecoder.js`, `encoding.js`)**:
  - `diffUpdateV2` enables `_rawStrMode` on standard `UpdateDecoderV2` with an upfront 8-byte unrolled pure-ASCII scan (`_rawStrAscii`), `enableV2KeyDiscard`, and unread-tail RFC 3629 validation (`validateRemainingRawUtf8`).
  - `scanRawUtf8Units` verifies UTF-8 validity and routes cross-slice split UTF-16 surrogates through `readRawStringSlice` + `writeV2StringDirect`, guaranteeing exact legacy surrogate parity.
- **Split-Cold RLE Refills (`UpdateDecoder.js`, `UpdateEncoder.js`)**:
  - Split cold refill branches in `readUintOptRleRefill`, `readIntDiffOptRleRefill` (1/2/3-byte signed varInt fast paths), and `readRleUint8Refill`, plus a 32-bit unsigned-shift fast path in `writeSignedVarIntSlow`.

---

## Before / After Benchmarks

*Same-machine 3-way interleaved A/B/C (`d95e7ad` → `43f9ee3`; cumulative vs pre-wave `6b75ca3` in parentheses; Node v24.19.0 win32-x64, median-of-3; **100% SHA-256 bit-exact AND 100% parity vs legacy reference `diffUpdate`/`diffUpdateV2`**).*

| Stateless Diff Workload | `doc1` (16.8/12.9 MB) | `doc2` (16.8/12.7 MB) | `doc3` (30.7/29.7 MB) |
|---|---:|---:|---:|
| **`diffUpdateV2` `0%` Latency** | `285.2 → 158.2 ms` (**`1.80×`** / cumul. **`3.09×`**) | `439.0 → 196.5 ms` (**`2.23×`** / cumul. **`2.81×`**) | `464.7 → 182.8 ms` (**`2.54×`** / cumul. **`2.77×`**) |
| **`diffUpdateV2` `0%` Transient Alloc** | `107.2 → 16.1 MB` (**`-85.0%`** / cumul. **`-87.3%`**) | `131.2 → 16.7 MB` (**`-87.3%`** / cumul. **`-89.7%`**) | `141.3 → 23.9 MB` (**`-83.1%`** / cumul. **`-87.1%`**) |
| **`diffUpdateV2` `50%` Latency** | `244.0 → 160.5 ms` (**`1.52×`**) | `257.8 → 223.1 ms` (**`1.16×`**) | `334.1 → 180.3 ms` (**`1.85×`**) |
| **`diffUpdateV2` `50%` Transient Alloc** | `53.9 → 11.6 MB` (**`-78.5%`**) | `69.7 → 12.3 MB` (**`-82.4%`**) | `82.9 → 21.6 MB` (**`-73.9%`**) |
| **`diffUpdateV2` `95%` Latency** | `139.5 → 108.0 ms` (**`1.29×`**) | `224.9 → 141.7 ms` (**`1.59×`**) | `197.4 → 149.7 ms` (**`1.32×`**) |
| **`diffUpdateV2` `95%` Transient Alloc** | `14.8 → 11.4 MB` (**`-23.0%`**) | `10.5 → 6.7 MB` (**`-36.2%`**) | `31.6 → 18.1 MB` (**`-42.7%`**) |
| **`diffUpdate` V1 `0%` Latency** | `231.7 → 131.4 ms` (**`1.76×`**) | `446.9 → 222.7 ms` (**`2.01×`**) | `366.7 → 188.6 ms` (**`1.94×`**) |
| **`diffUpdate` V1 `0%` Transient Alloc** | `104.0 → 15.0 MB` (**`-85.6%`**) | `128.5 → 16.6 MB` (**`-87.1%`**) | `87.4 → 32.7 MB` (**`-62.6%`**) |

- **Quiet `perf-gate.js` (`13/13 PASS`)**: Zero regressions; `v2.coldLoadCpuMs` improved `192 → 187 ms` (`-50.1%` vs upstream), `3/3` SHA-256 exact.

---

## Wire-Format & Security Compatibility

- **Byte-Exact Legacy V1/V2 Parity**: Verified bit-identical against the legacy `Item`-decoding `diffUpdate`/`diffUpdateV2` path across `doc1`/`doc2`/`doc3` at `0%`/`50%`/`95%`/`100%` state vectors, straddling multi-byte UTF-8 & surrogate-pair `ContentString` slices, `ContentType`, `ContentFormat`, `ContentAny`, `ContentJSON`, `ContentBinary`, `ContentEmbed`, `ContentDoc`, `GC`, `Skip`, and 12 randomized multi-client docs.
- **RFC 3629 UTF-8 & DoS Hardening**: All 10 RFC 3629 invalid UTF-8 byte sequences (overlongs, surrogate codepoints, truncated tails, `> U+10FFFF`) plus UTF-8 BOM handling produce identical replacement behavior in both streamed V1/V2 paths and unread V2 tails. V2 RLE padding and weighted `ContentType` DoS budgets remain strictly enforced (verified with 64 KiB-padded sliding-window & `ContentType` bombs).
- **Custom Encoder/Decoder Safety**: Subclasses of `UpdateEncoderV1`/`UpdateEncoderV2` or `UpdateDecoderV1`/`UpdateDecoderV2` bypass raw streaming and fall back cleanly to the standard virtual path (`outStrBytes === null` also explicitly covered).
- **Verification**: Native tests `353/353`, `wire-compat-oracle` `53/53` (added Suite `9as`, `9as.1–9as.6`), `standard`/`tsc`/`dpdm` 0 errors/cycles, Red-Team Audit R29 **`VERDICT: APPROVE`**.
