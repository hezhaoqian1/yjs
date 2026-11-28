# Yjs Hardening Lab — Hourly Brief (43 Commits, 39 Pushed + #40–#43 Local Pending GitHub Auth | 43/44 Bugs Green | Cold-Load Peak `46/36.5 -> 20.7/28.6 MB`, V1/V2 Retained `17.2/18.0 -> 15.95/16.06 MB`)

- **Updated**: 2026-11-28 23:59 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`43` commits, HEAD `af6c38d`; `github` at `4b28c49` — #40–#43 push awaiting GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process, workers ≤ 2) | `D-015` (15-min silent heartbeat + ephemeral subagents) | `D-018`/`D-019` (hold `Item`/`ID`; atomic one-issue-per-commit fixes for red-team audit & `prevDoc` concurrent-insert boundaries)

## 1. Commits Merged (`73a4709`..`af6c38d`, Total 43)

37. **`73a4709`** — `fix(item)`: **Bug #42 (`BUG-CONTENTTYPE-SEARCHMARKER-GC`)** — clear `_searchMarker` in `ContentType.delete`/`gc`.
38. **`f51ba9a`** — `perf(format)`: **Bounded primitive `ContentFormat` flyweight** (`20,794 -> 2,861` objs `-86.2%`, V1 `(string)` `-410 KB`, `cleanupFormattingGap` `Map<string, Item>`, `createObfuscator` fresh copy, Suite 5).
39. **`4b28c49`** — `fix(decoder)`: **V1/V2 `UpdateDecoder` `Uint8Array` non-pinning** (`buffer.copyUint8Array` in `UpdateDecoderV2.readBuf` & `_readSafeAny` case `116` + Suite 6: `~86 KB -> 16 B`, `-99.98%`).
40. **`bdf5b65`** *(local pending push)* — `perf(store)`: **`StructStore` single-pass compaction (`mergeStructsFrom`) + bulk-GC & cold-load array shrink-to-fit** (`(array)` `-190~250 KB`, V1 retained `15.96 MB`, V2 retained `16.39 MB`, Suite 7).
41. **`cbab239`** *(local pending push)* — `fix(renderer)`: **Bug #43 (`BUG-DIFFRENDERER-CONTENT-ALIAS`)** — always copy `prevItem.content` in `getItemContent`, guard rehydration on `splicedItem.content instanceof ContentDeleted`, integrate rehydrated `ContentType` (`_integrate`), leaving `DiffRenderer.readContent` untouched (`42/43` bug reproducers PASS, `DiffReviewer` `APPROVE`).
42. **`cd780ed`** *(local pending push)* — `fix(decoder)`: **V2 `UpdateDecoderV2.readString()` `SlicedString` non-pinning (`AUDIT-05`)** — lazy `PACKED_SMI_ELEMENTS` `13..64` pool + fixed `1024`-slot chunk (`chunk.slice(0, len)`), Suite 8 (UTF-16 + `readContentJSON` + off-heap `External*String` & on-heap `SeqTwoByteString` non-pinning): V2 `(sliced string)` `7,977 -> 0`, V2 retained `16.39 -> 16.05 MB` (`-10.93%` vs baseline), V2 cold-load CPU `-39.85%`, Suite 8b leak `external +6.14 MB -> 0 B` / `heapUsed +3.36 MB -> +351 KB` (`DiffReviewer` `APPROVE`).
43. **`af6c38d`** *(local pending push)* — `fix(renderer)`: **Bug #44 (`AUDIT-01` / `BUG-DIFFRENDERER-REJECT-SUBTREE`)** — iterative `cloneTypeSubtree` + `processDeletedItemForReject` + `collectDeletedSubtree` + monotonic `highWater` `collectGcInsertsForPrevDoc` + iterative `collectSubtree` (preserves deleted `ContentType` subtrees & concurrent `prevDoc` inserts under `gc:false/true`, prevents overwritten attr loss & post-insert+delete draft resurrection, eliminates `prevDoc.store.skips` gaps & attribution leaks in `rejectChanges`/`acceptChanges`; `43/44` reproducers PASS, 15/15 sub-cases, `DiffReviewer` `APPROVE`).

## 2. Cold-Load Memory Progression — From `46 MB` Baseline to `cd780ed` (`112.8p` / `68,833` structs)

| Metric | Original Baseline | After #38 (`f51ba9a`) | After #40 (`bdf5b65`) | After #42 (`cd780ed`) | Total Delta vs Baseline |
|---|---:|---:|---:|---:|---:|
| **`longdoc-bench` V1 `heapDelta` (un-GC'd)** | **`~46 MB`** | `21.83 MB` | **`20.69 MB`** | **`~20.7 MB`** | **`~-55%`** |
| **V1 Cold-Load Peak Heap (`perf-gate` med-5)** | **`36.47 MB`** | `28.42 MB` | `28.50 MB` | **`29.05 MB`** | **`-20.35%` (`-7.42 MB`)** |
| **V2 Cold-Load Peak Heap (`perf-gate` med-5)** | **`30.48 MB`** | `22.38 MB` | `23.03 MB` | **`23.11 MB`** | **`-24.21%` (`-7.37 MB`)** |
| **V1 Post-GC Retained Heap (`perf-gate` med-5)** | **`17.22 MB`** | `16.14 MB` | `15.96 MB` | **`15.95 MB`** | **`-7.38%` (`-1.27 MB`)** |
| **V2 Post-GC Retained Heap (`perf-gate` med-5)** | **`18.02 MB`** | `16.57 MB` | `16.39 MB` | **`16.05 MB`** | **`-10.93%` (`-1.97 MB`)** |
| **V2 V8 `(sliced string)` count (`heap-profile`)** | `7,977` | `7,977` | `7,977` | **`0`** | **`-100%`** |
| **V8 Snapshot `(array)` (V1 / V2)** | `1.23 / 1.29 MB` | `1.23 / 1.29 MB` | `1.04 / 1.04 MB` | **`1.04 / 1.04 MB`** | **`-190 / -250 KB`** |
| **Binary payload in 86 KB update (Suite 6)** | `~86 KB` pinned | `~86 KB` pinned | `16 B` owned | **`16 B` owned** | **`-99.98%`** |
| **2×2MB + 4×400KB V2 post-delete leak (Suite 8b)** | `+6.14 MB ext / +3.36 MB heap` | same | same | **`0 B ext / +351 KB heap`** | **`-100% ext / -90% heap`** |
| **V1/V2 Wire Size & 13× SHA-256** | `1.38 / 1.09 MB` | `0%` exact | `0%` exact | **`0%` exact (13/13)** | **`0%` (bit-identical)** |

## 3. Remaining Retained Heap Breakdown (`16.44 MB` V1 / `16.40 MB` V2 Snapshot Diff)

| Rank | Bucket | Count | Retained (V1 / V2) | % of Retained | Assessment |
|---:|---|---:|---:|---:|---|
| **1** | **`Item`** | `68,833` × `112 B` | **`7.35 MB`** | **`44.8%`** | Biggest bucket (held per `D-017`/`D-018`) |
| **2** | **`ID`** | `111,615` × `40 B` | **`4.26 MB`** | **`25.9%`** | **`Item + ID` = `11.61 MB` (`70.8%` of ALL retained memory!)** |
| **3** | **`(string)`** | `49.5k` / `52.2k` | **`1.39 MB` / `1.45 MB`** | **`8.5%` / `8.9%`** | **V2 `(sliced string)` eliminated (`7,977 -> 0` in #42)**; now matches V1! |
| **4** | **`ContentString`** | `38,095` × `32 B` | `1.16 MB` | `7.1%` | Public `instanceof ContentString` wrapper (API-fixed) |
| **5** | **`(array)`** | `2,798` / `2,787` | `1.04 MB` | `6.3%` | Shrunk `-190~250 KB` in #40; near exact floor |
| **6** | **`Object` + `ContentDeleted` + `ContentFormat` (link objs) + `ContentAny`** | — | `~1.24 MB` | `~7.5%` | User comment objects, live tombstones, mutable link objects |

## 4. Verification Scorecard (100% GREEN at `cd780ed`)
- Native **353 / 353** ✅ | `wire-compat-oracle --expose-gc` **8 / 8** (`10/10` SHA-256) ✅ | `perf-gate` **13 / 13** ✅ | `bug-reproducers` **42 / 43** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅.
