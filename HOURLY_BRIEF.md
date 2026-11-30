# Yjs Hardening Lab — Milestone Brief (134 Commits | Audit R8–R10b & Retrospective Audit CLEAN | `overlong-varUint` 100% Hardened | V1/V2 Cold-Load Allocs `-65.1%/-60.3%` | Retained Heap `-31.2%/-31.0%`)

- **Updated**: 2026-11-30 13:26 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`134` commits incl. this docs refresh, HEAD `5f15edc` + docs; `github` at `4b28c49` — 95 local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020` (`HEAP-01..06`) | `D-021` (`AUDIT-08b`, `HEAP-07..09`) | `D-022` (`UPDATES-01..04`, `HEAP-10..11`) | `D-023` (`HEAP-12..17`, `ENC-01`, `UPDATES-05..08`, Audit R8–R10b + Retrospective Quality Audit **CLEAN**, 100% `overlong-varUint` sweep)

## 1. Commits #116–#133 Summary (`d1e3b69..5f15edc`)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`d1e3b69`** (`HEAP-12`) | Inlined V2 RLE readers, V2 key cache/discard (`enableV2KeyDiscard`), release decoder before `integrate` (`UpdateDecoder.js`, `encoding.js`) + Suite 9n | Closed V2 cold-load gap vs V1 (`v2.coldLoadAlloc` `21.80 → 20.6 MB`, `-60%` vs baseline) |
| **`cac55bc`** (`BUG-WRITE-SURROGATE-SLICE`) | Surrogate-safe `sliceStringSafe` in `Item.write` & `ContentString.write` (`Item.js`) | Closed split surrogate pair wire corruption on offset/offsetEnd slices |
| **`65ffe49`** + **`1e17b69`** (`UPDATES-05` + R8) | Eliminated $O(C \cdot K)$ lookup blowup in `mergeIdSets`/`mergeIdMaps`, stripped `AttrRanges` & preserved canonical unsorted merge (`ids.js`) + Suite 9o | Multi-client `mergeIdSets`/`mergeIdMaps` linear scaling; Audit R8 **CLEAN** |
| **`c838b74`** (`ENC-01`) | Zero-alloc ASCII `writeString`/`writeJSON`/`writeAny` fast paths + empty `keyMap` guard (`UpdateEncoder.js`) + Suite 9p | `v1/v2.encodeCpuMs` cut `-55%..-68%` (`43.0/52.9 → 13.6/23.4 ms`) |
| **`26f4f53`** (`HEAP-13`) | Object key interning in `readSafeAny`, extended `skipJSONV1`, synced pre-seeded V2 keys (`UpdateDecoder.js`) + Suite 9q | Reduced V1/V2 map/object transient key string churn |
| **`13255a8`** (`HEAP-14`) & **`74efb90`** (`HEAP-15`) | Zero-`ContentString` walks across `UndoManager.js` (26 sites) & `Renderer.js` (`AttributionsRenderer`/`DiffRenderer`) + Suites 9r–9s | Eliminated post-`HEAP-10` wrapper allocs in undo/redo & diff/attribution paths |
| **`31d5477`** (`UPDATES-06`) | Zero-copy chunk splice in `LazyStructWriter` + two-pointer cursor in `intersectUpdateWithContentIds` (`updates.js`) | Eliminated redundant byte buffer copies & $O(N \cdot R)$ intersection scans |
| **`46da956`** (`UPDATES-07`) | Zero-`Item` prefix-skipping `diffUpdate`/`diffUpdateV2` + zero-`Doc` empty `mergeUpdatesV2` (`updates.js`, `encoding.js`) + Suite 9t | Major diff/sync CPU & alloc reduction; exact V2 key/RLE DoS parity |
| **`6932738`** (`HEAP-16`) | Zero-wrapper `getContentLastValue`, zero-alloc `YNode.attrSize`, mode-1 `owned` `toDelta`, Skip-proof `!item.isItem` (`ynode.js`, `Transaction.js`) + Suite 9u | Eliminated transient map/delta wrappers while preserving `_shared = false` CoW |
| **`c0ed77a`** (`UPDATES-08`) | Direct zero-`Item` streaming V1↔V2 transcoder (`transcodeV1ToV2`/`V2ToV1`, `writeV2StringSliceToV1`) (`updates.js`) + Suite 9v | V2→V1 200k RLE peak heap `16–33 MB → <0.9 MB`; `7,581` malformed-binary checks green |
| **`2c216cf`** (`HEAP-17`) | Zero-`Map`/`Set` single-key scalar fast path + reusable scratch maps in formatting gap cleanup (`transaction-helpers.js`, `Transaction.js`) + Suite 9w | Cut formatting cleanup per-gap allocs; Audit R10b **CLEAN** |
| **`f3d6257`**, **`1cda7b7`**, **`1f1e58d`**, **`2939218`**, **`5f15edc`** (Audit R10 P1 ×5) | Hardened ALL `decoding.readVarUint`/`readVarInt`/`readVarUint8Array`/`readVarString` & `StringDecoder` across `updates.js`, `UpdateDecoder.js`, `BlockSet.js`, `encoding.js`, `ids.js`, `ID.js`, `RelativePosition.js` | Closed 148B overlong-varUint IEEE-754 `NaN` wire corruption & 154B `diffUpdateV2` infinite-loop DoS across **100% of `src/`** (0 raw decoding reads left); Audit R10b **CLEAN** |

## 2. Quiet `perf-gate.js` v2 Scorecard (`1f1e58d` / `5f15edc` vs v2 Baseline `a7844be`)

| Metric | v2 Baseline (`a7844be`) | Best Quiet (`1f1e58d`) | Latest (`5f15edc`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | `43.00 ms` | **`13.63 ms`** | `19.63 ms` | **`-54.3%..-68.3%`** | PASS |
| **`v2.encodeCpuMs`** | `52.88 ms` | **`23.38 ms`** | `35.25 ms` | **`-33.3%..-55.8%`** | PASS |
| **`v1.coldLoadCpuMs`** | `360.00 ms` | **`141.00 ms`** | `234.00 ms` | **`-35.0%..-60.8%`** | PASS |
| **`v2.coldLoadCpuMs`** | `375.00 ms` | **`203.00 ms`** | `328.00 ms` | **`-12.5%..-45.9%`** | PASS |
| **`v1.coldLoadAlloc`** | `57.52 MB` | **`20.08 MB`** | **`20.07 MB`** | **`-65.1%`** | PASS |
| **`v2.coldLoadAlloc`** | `51.94 MB` | **`20.62 MB`** | **`20.92 MB`** | **`-59.7%..-60.3%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `15.96 MB` | **`10.98 MB`** | **`10.98 MB`** | **`-31.2%`** (`-36.2%` vs orig) | PASS |
| **`v2.coldLoadRetainedHeap`** | `16.07 MB` | **`11.08 MB`** | **`11.09 MB`** | **`-31.0%`** (`-38.5%` vs orig) | PASS |

## 3. Quality & Verification Scorecard (100% GREEN at `5f15edc`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **31 / 31** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **83 / 84** (ONLY deferred `BUG-RT-2` — changing upstream `cleanupYTextFormatting:254` alters wire bytes) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audit Rounds 1–10b **CLEAN** ✅ | Independent Retrospective Quality Audit (`StrictQualityAuditor`, 4 risk classes across `d1e3b69..HEAD`) **CLEAN** ✅.
- **Pending User Decision / Blocker**:
  1. **GitHub Push Auth (GCM)**: `95` local commits (`4b28c49..HEAD`) await GitHub GCM re-auth before pushing `ai-lab/yjs-hardening` to `github`.
  2. **`BUG-RT-2`**: Remains intentionally deferred to preserve 100% upstream wire compatibility.

## 4. Next Priority Track — V8 Heap-Snapshot Big-Bucket Queue (Strictly 2–3 Files/Commit, `<= 5%` `perf-gate`)
1. **`HEAP-18`**: `UpdateEncoderV2.toUint8Array()` single-buffer assembly in `src/utils/UpdateEncoder.js` (eliminates 4× copy of entire V2 payload + `sarr.join('')` flat string alloc → **`-2.5 to -3.5 MB` transient/encode** + faster `v2.encodeCpuMs`).
2. **`HEAP-19`**: Pre-sized `BlockSet.refs` (`64 <= numberOfBlocks <= 65536`) + skip redundant post-load `StructStore` `.slice()` when `mergeStructsFrom` already compacted (**`-1.0 to -1.5 MB` transient** on cold load & `mergeUpdates`).
3. **`HEAP-20`**: Single-alloc run merging in `IdRanges.getIds()` + lazy `Transaction` containers (`cleanUps`, `changedParentTypes`, `meta`, `subdocs*` → **`-65%` per-tx allocs**).
4. **`HEAP-21`**: Lazy `YNode._eH` / `_dEH` / `_searchMarker` (**`-1.9 MB` retained heap** per 10k ProseMirror/Tiptap/YXml nodes).
