# Yjs Hardening Lab — Milestone Brief (190 Commits | Audits R1–R27 CLEAN | V2/GC Data-Loss Wave + Sync Step 1/2)

- **Updated**: 2026-12-02 00:50 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`190` commits through `ab43adc` + docs; `github` at `4b28c49` — `151` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-029` (`HEAP-23..25` + `SYNC-APPLY-1`) | `D-030` (`COLD-1..4` tens-of-MB cold-load wave, R23–R26 CLEAN) | **`D-031` (Targeted Legacy V2 Codec & GC Audit → 10 Wire-Safe Bugs Fixed Across 7 Atomic Commits `e14f1a4..ab43adc` + Independent Audit R27 CLEAN + Large-Doc Sync Step 1/2 Telemetry)**

---

## 1. Targeted Legacy V2 Codec & GC Hardening Wave (`e14f1a4..ab43adc`, 7 Atomic Commits, Audit R27 CLEAN)

*Every fix strictly followed `FAIL → PASS` reproducer-first discipline, passed the full 8-step validation chain + quiet `perf-gate.js` (`13/13 PASS`, `3/3` SHA-256 exact), obtained per-commit read-only red-team `APPROVE`, and passed a fresh independent whole-wave cross-commit audit (**Audit R27: `AUDIT VERDICT: CLEAN`**).*

| Commit | Reproducer (`FAIL→PASS`) | Root Cause Fixed (100% V1/V2 Wire-Compatible) |
| :--- | :--- | :--- |
| **`e14f1a4`** | `BUG-V2-AUDIT` (4/4) | **4 V2 codec bugs**: (1) `splitStringRight` & `ContentString#splice` checking `0xDC00..0xDFFF` so lone high surrogates never destroy following valid chars / diverge across peers; (2) `UpdateEncoderV2#writeString`/`writeKey` `sanitizeBoundarySurrogates` preventing cross-entry surrogate fusion in `StringEncoder`; (3) `encodeStateAsUpdateV2` `instanceof` preserving `pendingStructs`/`pendingDs` for custom encoder subclasses; (4) `UpdateDecoderV2` & `resetUpdateDecoderV2` rejecting unsupported `featureFlag !== 0`. |
| **`cf25784`** | `BUG-GC-KEEP` | **`Item#mergeWith` (`BIT1`/`keep`)**: require matching `binary.BIT1` alongside `BIT3 \| BIT7` so `UndoManager`-kept deleted items never merge with adjacent `gcFilter`-protected items (preventing silent erasure on `clear`/`destroy`/`maxStackSize` and `keep` leaks on `undo`); keep `right.keep = false` on `keep+keep` merges for `_keptChildCounts`; clear `BIT2` alongside `BIT6 \| BIT9` on `ContentDeleted` downgrade (`Item#gc`, `hasProtectedDescendant`). |
| **`5496068`** | `BUG-GC-FMT-DEL` | **CRITICAL silent live text deletion under `gc: true`**: add `_rehydratesDeleted` capability flag (`DiffRenderer` only, preserving `AbstractRenderer#hasItem` contract), harden `DiffRenderer#readContent` suffix splitting on mixed prefixes, pass `_prevStore` from `diffDocsToDelta(..., { renderer: null })` and walk `_prevStore` in `renderFormattedChildren` (bypassing `renderUnformattedChildren` when `_prevStore !== null`) so GC'd `ContentFormat` tombstones never emit bogus `delete` ops eating live text. |
| **`9f45868`** | `BUG-GC-REJECT` | **`DiffRenderer#rejectChanges` tombstone leak**: track mutated `ContentDeleted` spans in an `IdSet` (`rehydratedDeletes`, covering mid-`um.undo()` splits) across `rehydrateDeletedSlice` & `resolveRedoneDeletesForReject`, and restore them via `restoreRehydratedDeletes` in `finally` before observers/cleanup (detaching empty `ContentType` shells, restoring `ContentDeleted`, clearing `BIT2 \| BIT6`, preserving `BIT3`/`BIT5`/`.redone`). |
| **`c5726e3`** | `BUG-GC-RELPOS` | **Renderer-aware `RelativePosition` & `DeltaPosition`**: extract shared `resolveRenderedItemClock` used by `createRelativePositionFromTypeIndex` & `createRelativePositionsFromDeltaPositions`; compute rendered intra-item offset via `cutoff` in `createAbsolutePositionFromRelativePosition` and rendered end-of-type length when `rpos.item === null && assoc >= 0 && renderer !== null` (removing redundant `position-helpers.js` workaround). |
| **`6f42ba2`** | `BUG-GC-SUBDOC` | **Phantom `subdocs.loaded` on same-tx delete**: prune `transaction._subdocsLoaded` in `ContentDoc#delete` (avoiding lazy `_subdocsAdded` Set alloc) and guard `Doc#load` with `!item.deleted` across local, remote merged (`gc: false/true`), and both `load()+delete` / `delete()+load` orders. |
| **`ab43adc`** | `BUG-GC-ROOTJSON` | **`relativePositionToJSON` empty root key `''`**: check `rpos.tname != null` instead of truthy `if (rpos.tname)` so `doc.get()` (`tname === ''`) roundtrips cleanly through JSON and matches binary codec parity. |

### Independent Red-Team Audit Summary (Per-Commit + Whole-Wave Audit R27)
- **Pre-Commit P1s Caught & Closed**: (1) In `5496068`, narrowed `mode 0 -> 1` tombstone promotion behind `renderer._rehydratesDeleted === true` (with `T2d` `StrictNoClaimRenderer` regression test) so custom `AbstractRenderer` subclasses keep their `hasItem === 0` guarantee and `AttributionsRenderer` stays on the zero-alloc fast path; (2) In `c5726e3`, fixed coupled sibling `createRelativePositionsFromDeltaPositions` (`position-helpers.js:173`) via shared `resolveRenderedItemClock` and added full `dpos` roundtrip assertions.
- **Whole-Wave Audit R27 (`6032f3ac`, fresh independent auditor)**: Audited all 7 commits `b8d2460..ab43adc` across multi-peer convergence, Undo/Redo/GC/`DiffRenderer` cross-commit interactions, V1/V2 wire compatibility, perf/memory hot paths, and test non-vacuity → **`AUDIT VERDICT: CLEAN` (0 P0/P1/P2 defects)**.
- **3 Upstream Wire/API Policy Items Open for User Decision** (`lib0/decoding.js` `readAny` tags `116..127` lack `Date` & `BigUint64` tags; zero native tests rely on them): (1) `Date` silently encodes to `{}` in V1/V2; (2) `BigInt` outside `[-2^63, 2^63-1]` silently wraps mod `2^64`; (3) V2 `ContentFormat`/`ContentEmbed` (`Any`) vs V1 (`JSON.stringify`) divergence (`NaN`→`null` format erasure, `Uint8Array`→object, `BigInt` throws on V2→V1).

---

## 2. Large-Doc Initial Sync (Sync Step 1 & Step 2) Telemetry (`15b0a62` Upstream → Current)

*Measured across 3 cached tens-of-MB fixtures (`bench_sync_step12.mjs`, Node v24.19.0 win32-x64, median rounds).*

| Sync Phase / Operation | `doc1` (16.8/12.9 MB, 713k structs) | `doc2` (16.8/12.7 MB, 45k YNodes) | `doc3` (30.7/29.7 MB, EN+CJK+30k JSON) |
|---|---:|---:|---:|
| **Step 1**: Client empty SV / Server RAM SV | `0.08 / 0.10 ms` | `0.08 / 0.09 ms` | `0.09 / 0.10 ms` |
| **Step 1**: Stateless SV from V1 / V2 blob | `51.7 / 50.2 ms` (`6.2× / 7.7×`) | `54.7 / 34.0 ms` (`9.0× / 11.6×`) | `39.8 / 35.1 ms` (`2.8× / 2.8×`) |
| **Step 2**: Server full encode V1 / V2 | `115.3 / 307.4 ms` (`3.4× / 1.4×`) | `106.3 / 377.8 ms` (`4.0× / 1.1×`) | `138.5 / 256.4 ms` (`1.1× / 1.4×`) |
| **Step 2**: Stateless full diff V1 / V2 | `310.3 / 589.4 ms` (`2.5× / 1.3×`) | `421.2 / 672.5 ms` (`2.1× / 1.2×`) | `525.1 / 580.8 ms` (`1.1× / 1.0×`) |
| **Step 2**: Client full apply V1 / V2 | `577.4 / 632.8 ms` (`3.3× / 2.8×`) | `896.2 / 905.0 ms` (`2.5× / 2.4×`) | `429.1 / 415.4 ms` (`1.5× / 1.2×`) |
| **TOTAL First-Connect V1 (S2 + Apply)** | **`2.31s → 0.69s` (`3.33×`)** | **`2.64s → 1.00s` (`2.63×`)** | **`0.78s → 0.57s` (`1.37×`)** |
| **TOTAL First-Connect V2 (S2 + Apply)** | **`2.19s → 0.94s` (`2.33×`)** | **`2.56s → 1.28s` (`1.99×`)** | **`0.87s → 0.67s` (`1.30×`)** |
| **95% Reconnect (5% delta)**: Srv V1 / V2 | `33.6 / 68.4 ms` | `42.9 / 70.7 ms` | `66.2 / 104.5 ms` |
| **95% Reconnect (5% delta)**: Diff V1 / V2 | `124.8 / 155.2 ms` | `130.9 / 165.5 ms` | `179.3 / 206.0 ms` |

- **Top Sync Bottleneck Found**: V2 server full encode is **2.7×–3.6× slower than V1** (`307–378 ms` vs `106–115 ms`). CPU profiles show `UpdateEncoderV2#toUint8Array` (`src/utils/UpdateEncoder.js`) consumes **21.4%–25.8% total CPU** (`utf8ByteLengthNative` another **18.4%** on `doc3`), while stateless V2 SV extraction spends **33%–40%** in avoidable `decodeUTF8` on `doc3` (addressed by queued `stash@{0}` `ENCODE-SV-FAST`).

---

## 3. Quiet `perf-gate.js` Scorecard (`ab43adc` vs Upstream `15b0a62`) & Quality Gates

| Metric | Baseline | Current (`ab43adc`) | Delta | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | **`9.75 / 15.63 ms`** | **`-77.33% / -70.44%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.00 / 375.00 ms` | **`109.00 / 140.00 ms`** | **`-69.72% / -62.67%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | **`16.44 / 16.70 MB`** | **`-71.42% / -67.86%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | **`10.11 / 10.11 MB`** | **`-36.66% / -37.09%`** | PASS |

- **All Verification Gates 100% GREEN (`ab43adc`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **51 / 51** (`10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`, `+7` new suites) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R27 **CLEAN** ✅.
- **Cold-Load Wave Totals (`COLD-1..4`, interleaved 3-way A/B/C)**: `doc1` V1/V2 `1.075s→0.396s` (`2.72×`) / `0.930s→0.415s` (`2.24×`), `doc2` V1/V2 `1.027s→0.550s` (`1.87×`) / `1.090s→0.533s` (`2.05×`), `doc3` V1 `0.269s→0.215s` (`1.25×`), V2 alloc `-59.4%` vs pre-wave (`233.7→94.8 MB`).
- **Next Options for User**: (A) Attack Sync Step 1/2 V2 server bottlenecks (`stash@{0}` `ENCODE-SV-FAST` → `ENCODE-V2-FAST` `UpdateEncoderV2#toUint8Array` → `DIFF-STREAM-1`); (B) Decide policy on the 3 upstream wire/API silent-data-loss cases (`Date`, out-of-range `BigInt`, V2/V1 `ContentFormat`); (C) Re-auth Windows GCM and push `4b28c49..HEAD` to `github/ai-lab/yjs-hardening`.
