# Yjs Hardening Lab — Milestone Brief (272 Commits | COLD-6 Decode -13.2% doc3 CPU + R64b GC P1 Fix + PR #5 Submit-Ready)

- **Updated**: 2026-12-07 11:00 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`272` commits; synced to `github/ai-lab/yjs-hardening`; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30` — **0 new upstream commits / 0 conflicts**)
- **Upstream PR Drafts**: **9 local drafts** under [pr-drafts/README.md](pr-drafts/README.md) (`01`–`09`, local-only, not pushed to upstream); **PR #5 (`MEM-ANY-1`) polished to directly upstream-submittable package** ([05-mem-any-1.md](pr-drafts/05-mem-any-1.md) + [05-mem-any-1.patch](pr-drafts/patches/05-mem-any-1.patch), `3 files`, `+237/-19`, exact upstream `lint`/`dist`/`test 353/353 PASS` on clean `15b0a62`).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030..053` (Cold/Sync/GC/Typing/Interactive) | `D-054..071` (**Audits `9bn`–`9cb`, `MEM` wave, `D-058` Option B closed, PR #5 submit-ready, `COLD-6` landed w/ R64 APPROVE, R64b GC P1 fix landed w/ `143fb465` APPROVE**)

---

## 1. Upstream PR Drafts (`01`–`09`) & Clean `15b0a62` Standalone Port Checklist

*Upstream `origin/main` check (`2026-12-07`): `refs/heads/main` = `15b0a62` (`14.0.0-rc.30`), **0 new commits / 0 conflicts**. Rule: only patches individually applied to a clean `15b0a62` worktree passing `standard`/`tsc`/`dpdm` (0) + `NODE_ENV=development tests/index.js` (**353/353**) + exact V1/V2 SHA-256 are marked standalone-verified.*

| PR | Draft / Scope | Standalone `15b0a62` Port Result | Verified Direct `15b0a62` Savings (or Branch Delta) |
|---|---|---|---|
| **#5** | [05-mem-any-1.md](pr-drafts/05-mem-any-1.md) + [patch](pr-drafts/patches/05-mem-any-1.patch) — Compact len-1 `ContentAny` (`3 files`, `+237/-19`) | **🚀 Submit-Ready (`353/353 PASS`, `33.4s`, dev+prod edge parity)** | 5-rd standalone `15b0a62`: `maps50k` **`-8.39 MB (-38.2%)`**, `tree2k` **`-1.41 MB (-24.5%)`**, `doc3` **`-5.05 MB (-6.8%)`**, `doc2` **`-2.96 MB`** (exact V1/V2 SHA-256) |
| **#6** | [06-mem-map-1.md](pr-drafts/06-mem-map-1.md) — `EMPTY_YMAP` + `88 B` `SmallYMap` + R63/R64b (`Item.js`, `ynode.js`) | **✅ `353/353 PASS`** (`33.2s`, needs R64b 2-line fold into final patch) | `doc2` **`-6.56 MB`** (`221.19→214.63`), `tree2k` **`-220 KB`** (`5.77→5.55`); exact `0→1`/`4→5` live iter |
| **#7** | [07-mem-str-1-2.md](pr-drafts/07-mem-str-1-2.md) — Per-decoder `SLRU-2` ASCII + `SlicedString` detach + R63 F4 (`UpdateDecoder.js`, `BlockSet.js`, `updates.js`) | **✅ `353/353 PASS`** (`2m38s`, lint/tsc/dpdm 0, `git apply` 0) | Total (`heap+ext`): `doc1.v2` **`-21.68 MB`** (`177.07→155.39`), `doc2.v2` **`-24.62 MB`** (`226.84→202.22`), `doc3.v2` **`-13.12 MB`** (`105.49→92.37`, **eliminates `33.48 MB` pinned `external` leak!**), `doc3.v1` **`-7.23 MB`**, `tree2k` **`-0.37 MB`** |
| **#1** | [01-encode-v2-fast.md](pr-drafts/01-encode-v2-fast.md) — `ENCODE-V2-FAST` (`6fec7af`) | ⏳ Branch `353/353` (needs `15b0a62` `Item.id` rebase) | V2 full encode `1.84×–2.51×` faster, `-73%..-87%` alloc |
| **#2** | [02-diff-stream-1.md](pr-drafts/02-diff-stream-1.md) — `DIFF-STREAM-1` (`43f9ee3`) | ⏳ Branch `353/353` (needs `15b0a62` rebase) | Stateless `diffUpdateV2` `0%` `1.80×–2.54×` (`3.09×` w/ #1), `-83%..-90%` alloc |
| **#3** | [03-gc-merge-1.md](pr-drafts/03-gc-merge-1.md) — `GC-MERGE-1` (`e455750`) | ⏳ Branch `353/353` (needs `15b0a62` rebase) | Bulk 50% del+GC `1.53×–1.89×` (`-49%..-57%` alloc); `mergeIdSets` 800k `6.08×` |
| **#4** | [04-mem-item-1.md](pr-drafts/04-mem-item-1.md) — `MEM-ITEM-1` `96 B` `Item` (`3a205a8`) | ⏳ Branch `353/353` (requires flat `Item` `_client/_clock`) | `-13.9..-15.5 MB` (`-12%` total / `-17%..-20%` `Item`) |
| **#8** | [08-mem-id-1.md](pr-drafts/08-mem-id-1.md) — `MEM-ID-1` 12-bit `clientIdx` (`83f788e`+`854ff5f`) | ⏳ Branch `353/353` (**stacks on PR #4**) | `-2.40 MB` `doc2` / `-2.23 MB` `doc1` (`ID → 0`, `Pair -96.8%..-99.9%`) |
| **#9** | [09-typing-1-2.md](pr-drafts/09-typing-1-2.md) — `TYPING-1+2` (`029d319`+`415869c`) | ⏳ Branch `353/353` (Part B encoder pool standalone) | `doc2` 45k nested typing `272× / 180×` (`6.76ms→25µs`); fmt typing `1.5×–2.4×` |

---

## 2. Quality Hardening & Recent Wave Highlights

- **Audit R64b Cross-Commit Closure (Suite `9cb`, `143fb465` APPROVE)**: Closed pre-existing **P1** `hasProtectedDescendant` `SmallYMap` live-mutation bypass during custom `doc.gcFilter` (2-line `isDefaultFilter` gate routing custom filters to `SmallYMap#values()`, zero cost on default GC; covers `4→5` promotion on slot 0/3, nested `hasProtectedDescendant`, direct `.delete()`/`.clear()`, and exception unwind).
- **Audit R63 / R63b Cross-Commit Closure (`854ff5f`, Suite `9bz`, `93571fc4` APPROVE)**: Closed **P0** `SmallYMapIterator` global `_activeIters` `Y.Doc` leak via per-map `WeakMap<SmallYMap, WeakRef[]>` + `.return()`-forwarding `YNodeAttrIterator` (`0/50` leaked); closed **P1** `setNodeMap` `4→5` overflow bypass & `0→1` lazy binding; closed **P1** re-entrant `SmallYMap` attr drops across all 5 serializers (slots `0..3`); closed **P2** V2 binary-blob `_strCache` over-alloc (`Math.min(restLen, streamBudget)` + `new Array(slots).fill('')`) & `resetInternCaches <= 1024` reuse; hardened `encoding.js` `getMissing` masks (`0x38800`/`0x3a800`).
- **Prior Hardening Closures (`657488c`..`0996f11` + R56c, Suites `9bn`–`9bt`)**: Closed unclosed-format marker re-entrancy (`YNODE_FLAG_UNCLOSED_FORMAT`), plain-renderer prototype/monkey-patch guards, `DiffRenderer` churn coordinate drift & GC'd `ContentDeleted` resolution, `FAST-EDIT-1`/`FAST-TX` subclass override guards, and `Pre-151` deep fallback parity.

---

## 3. Cumulative Performance & Memory Cuts (`ENCODE-V2-FAST` → `Audit R63b`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`COLD-6`** (R64 `APPROVE`, Suite `9ca`) | `doc3.v2` / `realistic.v2` / `doc1-2` decode | `doc3` wall `-8.9%` / CPU `-13.2%` (5/5); `real` CPU `-8.5%` | **0 regr. (`3× 13/13`)** | **`v2.alloc 12.49→12.27MB`, 0 heap regr.** |
| **`MEM-STR-2`** `84668c1` (R62 sub) | ASCII `32/48` + `16K/32K` (`_u16` dropped) | `doc3` V2 CPU `-4.0%` / V1 `-7.9%`; wall `+2.9%` | **0 regr. (`3× 13/13`)** | **`-2.95MB` doc1 / `-1.44MB` doc3 / `-0.38MB` doc2** |
| **`MEM-ID-1`** `83f788e` (R61) | `Item#info` 12-bit `clientIdx` (`<=4096`) + `8/22` | `v2.encodeCpu 27.25→25.50ms`; `coldLoad 0%` med | **0 regr. (`5-run 13/13`)** | **`-2.40MB` doc2 / `-2.23MB` doc1 (`ID=0`)** |
| **`MEM-STR-1`** `5931f98` (R60b) | Per-decoder bounded `SLRU-2` ASCII interning | `tiny V1/V2 -4/-3.5%`, `v2.coldLoad -15ms` | **0 regr. (`3× 13/13`)** | **`-9.23MB` doc1 / `-8.18MB` doc2 / `-3.35MB` doc3** |
| **`MEM-MAP-1`** `7f70aec` (R59b) | `SmallYMap` `88 B` (`1–4` keys → `Map` at `5+`) | `getAttrs` `-30~52%`, `attrSize` `-65%`, `del+gc` `-12~19%` | **`1.14×–1.9×` attr ops** | **`-210KB (-6.7%)` tree / `-1.35MB` doc2** |
| **`MEM-ANY-1`** `f0825d9` (R57b) | `--tree` / `realistic` / `doc2` 45k-para E2E | `doc2` load `1071→953ms (-11%)`; `S8` p50 `31→28µs` | **`S7/S8` 0 regr.** | **`-420KB` tree / `-150KB` real / `-0.93MB` doc2** |
| **`INTERACTIVE-1..15c`** (`df0ae40`..`fc54060`) | Remote edits, cursors, blame, `DiffR`, undo, `toString` | Large-doc ops `O(N) → O(1)/O(log N)` | **`1.1×–1,308×`** | `v1/v2.alloc 13.60/13.73 MB` |
| **`RECONNECT-1+2`** `cd34b4b`+`fdfe473` | `doc1`/`doc2` headless & live reconnect, 8-peer V2 | `261→94` / `289→207` / `13.1→8.1 ms` | **`1.34×–2.78×`** | **`-17.9%` to `-63.0%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` | `doc2` 45k nested `obsDeep`/`delta`; fmt typing | `6,757→24.8` / `5,475→30.4` / `32.8→13.5 µs` | **`272×` / `180×` / `2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` | Loaded retained heap (`doc1`/`doc2`/`doc3`) | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** |
| **`GC-MERGE-1`** `e455750` | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets` 800k | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 4. Quiet Solo `perf-gate.js` & Quality Gates (`COLD-6` — 3-PASS Median, 15 Samples)

| Metric | Upstream (`15b0a62`) | **`HEAD` (`COLD-6`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`3/3`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | **`23.38 / 23.50 ms`** | **`-45.63% / -55.56%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | **`343.0 / 329.0 ms`** | **`-4.72% / -12.27%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | **`12.31 / 12.27 MB`** | **`-78.60% / -76.38%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | **`7.71 / 7.70 MB`** | **`-51.73% / -52.07%`** | PASS |

- **Total Retained Memory (`heapUsed + external`, Upstream `15b0a62` → `HEAD`)**: `doc1.v2` `177.07 → 71.91 MB` (**`-59.4%`**) | `doc2.v2` `226.84 → 90.65 MB` (**`-60.0%`**) | `doc3.v2` `105.49 → 65.20 MB` (**`-38.2%`**, eliminating upstream's `33.48 MB` pinned `TextDecoder` `external` leak) | `realistic` `15.96/16.07 → 7.71/7.70 MB` (**`-52.07%`**) | `--tree` `3.57 → 2.68 MB` (**`-25.0%`**).
- **All Verification Gates (`HEAD`)**: Native **353 / 353** (`NODE_ENV=development`, unmodified upstream `9.31s` — `D-058` Option B) ✅ | `wire-compat-oracle` **88 / 88** (`10/10` SHA-256, Suites `9ca` + `9cb`) ✅ | `doc1`/`doc2`/`doc3` V1/V2 SHA-256 exact ✅ | fuzzers **4/4 + 16/16** ✅ | `standard`/`tsc`/`dpdm` (0 cycles) ✅ | **solo `perf-gate.js` 13/13 PASS** (`v1/v2.encodeCpuMs 21.50/21.50ms`, `coldLoadCpuMs 329/359ms`, `alloc 12.37/12.14MB`, `ret 7.70/7.66MB`) ✅ | **R64 + R64b `APPROVE`** ✅.
- **D-058 (`gc:true`) 正式结案 — 方案 B（保持上游契约不动）**: 经拍板选定**方案 B**：不改 `tests/y-xml.tests.js:210/220/244` 断言、不引入偏离上游的 `gc:true` 语义改动（`r51_with_finding2a.patch` 仅归档参考）；**原因**：保持未修改官方套件 `353/353` 的 100% 契约兼容与上游 PR 零冲突基线，避免破坏现有下游对 `gc:true` 的预期。
- **`COLD-6` (`3ed5c27`) + Audit R64b 全部落袋，下一步**: `COLD-6`（单遍 RFC 3629 UTF-8 静态 `Buffer` 解码 + `readInternedVarString`/`_readSafeAny` 去回退直解 + `BlockSet.js` 提升 `fastInfoV2`/`readContentStringV2` + `readItemContentRaw` 直接 `switch(ref)`）实测 `doc3.v2` 墙钟 `-8.85%`/CPU `-13.23%`（5/5）、`realistic.v2` 墙钟 `-3.85%`/CPU `-8.53%`；R64b P1 `hasProtectedDescendant` GC 修复已同通过 `143fb465` 复审并推送。下一步按堆快照定位当前 `HEAD` 剩余最大内存/冷加载大头，并同步将 PR #6（含 R64b 修复）与 PR #7 打包为可直接向上游提交的包。
- **Open Upstream Policy Items**: `BUG-RT-2` (`#830`, `D-009`), `Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`.
