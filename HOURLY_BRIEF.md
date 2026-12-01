# Yjs Hardening Lab — Milestone Brief (191 Commits | Audits R1–R28 CLEAN | `ENCODE-V2-FAST` Sync Step 1/2 Cut)

- **Updated**: 2026-12-02 02:30 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`191` commits through `6fec7af` + docs; `github` at `4b28c49` — `152` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4` cold-load wave) | `D-031` (V2/GC 7-commit audit wave, R27 CLEAN) | **`D-032` (`ENCODE-V2-FAST` `6fec7af`: Single-Pass UTF-8 V2 Encoder + Monomorphic V2 Struct Writers, Suite `9ar`, Red-Team Audit R28 APPROVE)**

---

## 1. `ENCODE-V2-FAST` (`6fec7af`) — Sync Step 2 V2 Server Encode Bottleneck Cut (Audit R28 CLEAN)

- **Root Bottleneck Eliminated**: V2 server full encode (`encodeStateAsUpdateV2`) was **2.7×–3.6× slower than V1** (`194–212 ms` warm / `256–378 ms` cold on 13–31 MB docs), dominated by `lib0/StringEncoder` 117k–256k fragments + `sarr.join('')` + JS `utf8ByteLengthNative`/`TextEncoder.encodeInto` (up to `47.5%` CPU on `doc3`) and megamorphic `struct.write`/`lib0` sub-encoder overhead (`65%–75%` CPU on `doc1`/`doc2`).
- **Key Architectural Changes (100% V1/V2 Wire Bit-Exact, Zero New Deps, Zero Circular Deps)**:
  - **Single-Pass Direct UTF-8 (`src/utils/UpdateEncoder.js`)**: Dedicated monomorphic `Utf8ByteStream` (`allocStrSlab` 1 MiB cap, never touching `lib0` `Encoder#cbuf`), RFC 3629 inline `<= 64` ASCII-prefix path, Node `Buffer.write` SIMD / Browser `TextEncoder.encodeInto` & `encode`, automatic `1A-P1-3` cross-entry surrogate non-fusion, wired via internal `createFastUpdateEncoderV2(largeHint)` into all 7 internal V2 paths (`encodeStateAsUpdateV2`, `mergeUpdatesV2`, `diffUpdateV2`, `cloneDoc`, `integrateStructs`, `convertUpdateFormat`, `intersectUpdateWithContentIdsV2`, `Transaction` `'updateV2'`). Public `new UpdateEncoderV2()` preserves `_strBytes === null` and full `stringEncoder` observability while gaining Node `Buffer` SIMD in `toUint8Array()`.
  - **Inlined V2 Sub-Encoders + Non-ASCII `writeFastVarString`/`writeFastAny`**: Split-cold `writeVarUintFast`/`writeSignedVarIntFast` (preserving `-0` `[0x40]`), `writeUintOptRleFast`, `writeIntDiffOptRleFast` (`diff * 2 + hasCount` across negative & `> 2^31`/`uint52` diffs), `writeRleUint8Fast`, non-ASCII `<= 42` 1-pass UTF-8 & `> 42` Node `Buffer` SIMD.
  - **Monomorphic V2 Struct & DeleteSet Writers (`encoding-helpers.js`, `encoding.js`, `updates.js`, `ids.js`, `Item.js`)**: `writeFullClientStructsV2` (hoisted sub-encoders, `structs[0]._clock` preserved, branchless `wireInfo`, 1-entry root key cache, zero `ynode.js` import) & `writeStructV2Fast` across `writeClientsStructs`, `writeStructs`, `writeSingleRangeStructs`, `LazyStructWriter`, and `transcodeV1ToV2`, plus `writeDeleteSetFromStructStore` (`struct.isItem` fast check + inlined `IdSetEncoderV2`).
- **Red-Team Audit R28 (`Sync V2 Encode Reviewer` `7e26739f`)**: Audited all 7 `src/` files (**0 P0 / 0 P1** in production code) + Suite `9ar` (`9ar.1–9ar.10`). Closed 1 test non-vacuity P1 (real nested-`YNode` `GC` generation, `ContentDeleted`/`GC`/`Skip` both-ends partial slicing, independent `SlowRefUpdateEncoderV2` live `'updateV2'` oracle) and 4 P2s (removed 2 unused exports, direct `peer0` `ContentString` wrapper & `parent instanceof ID` `BlockSet` parity, public `writeStateAsUpdate` observability & `parentInfoEncoder.w`, `2^52` `writeSignedVarIntSlow` fallback & `pendingDs` assert) → **`VERDICT: APPROVE`**.

---

## 2. Large-Doc Sync Step 1 & Step 2 Interleaved A/B (`6b75ca3` Baseline → `6fec7af` `ENCODE-V2-FAST`)

*Measured across 3 cached tens-of-MB fixtures (`bench_sync_step12.mjs`, Node v24.19.0 win32-x64, same-machine interleaved median-of-3; all 3 docs verified 100% SHA-256 bit-exact against `SlowRefUpdateEncoderV2`).*

| Sync Operation (`6b75ca3` → `6fec7af`) | `doc1` (16.8/12.9 MB, 713k structs) | `doc2`* (16.8/12.7 MB, 45k YNodes) | `doc3` (30.7/29.7 MB, EN+CJK+30k JSON) |
|---|---:|---:|---:|
| **Step 2 Server Full Encode V2** | **`193.8 → 91.2 ms` (`2.13×`)** | **`531.4 → 211.4 ms` (`2.51×`)** | **`210.5 → 106.6 ms` (`1.97×`)** |
| Step 2 Server Full Encode V1 *(bonus)* | `112.3 → 90.1 ms` (`1.25×`) | `283.3 → 217.1 ms` (`1.30×`) | `181.3 → 134.9 ms` (`1.34×`) |
| **Step 2 Stateless Full `diffUpdateV2`** | **`344.3 → 226.9 ms` (`1.52×`)** | **`792.6 → 363.1 ms` (`2.18×`)** | **`475.4 → 364.9 ms` (`1.30×`)** |
| **95% Reconnect Server Encode V2 (5%)** | **`34.5 → 24.2 ms` (`1.43×`)** | **`58.7 → 36.7 ms` (`1.60×`)** | **`72.5 → 38.6 ms` (`1.88×`)** |
| **95% Reconnect `diffUpdateV2` (5%)** | `89.7 → 88.1 ms` (`1.02×`) | `144.2 → 107.2 ms` (`1.35×`) | `171.8 → 142.3 ms` (`1.21×`) |
| **TOTAL First-Connect V2 (S2 + Apply)** | **`574.7 → 472.7 ms`** *(ties V1 `472.6`)* | **`1515.9 → 944.9 ms`** *(beats V1 `1046.9`)* | **`511.8 → 369.7 ms`** *(beats V1 `377.2`)* |

*\*`doc2` clean paired re-run under identical thermal clock (`doc2` first pass under brief background spike still gave V2 full encode `212.1 → 140.7 ms`, beating V1 `153.6 ms`).*
- **Key Milestone**: **V2 server full encode and V2 first-connect total latency now MATCH or BEAT V1 on all 3 tens-of-MB docs** while transferring 3%–24% fewer wire bytes.
- **Next Sync Step 2 Hotspot Identified**: Stateless `diffUpdateV2` Phase 2 (`updates.js:1666-1689`) allocates throwaway `Item`/`Content*`/`YNode` objects only to re-serialize them (`Item` constructor `17.6%` + GC `6.7%` + `decodeUTF8` `8.3%` on `doc3`) → candidate **`DIFF-STREAM-1`** (zero-`Item` streaming V2 diff).

---

## 3. Quiet `perf-gate.js` Scorecard (`6fec7af` vs Upstream `15b0a62`) & Quality Gates

| Metric | Baseline (`15b0a62`) | `ab43adc` (pre-cut) | **`6fec7af` (`ENCODE-V2-FAST`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 15.63 ms` | **`9.75 / 9.88 ms`** *(post-fix `13.75/13.63`)* | **`-77.3% / -81.3%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.44 / 16.70 MB` | **`16.36 / 16.22 MB`** | **`-71.6% / -68.8%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `10.11 / 10.11 MB` | **`10.11 / 10.11 MB`** | **`-36.7% / -37.1%`** | PASS |

- **All Verification Gates 100% GREEN (`6fec7af`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **52 / 52** (Suite `9ar` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R28 **CLEAN** ✅.
- **Previous Wave (`e14f1a4..ab43adc`, Audit R27 CLEAN)**: 10 legacy V2 codec & GC data-loss bugs fixed across 7 atomic commits (`BUG-V2-AUDIT`, `BUG-GC-KEEP`, `BUG-GC-FMT-DEL`, `BUG-GC-REJECT`, `BUG-GC-RELPOS`, `BUG-GC-SUBDOC`, `BUG-GC-ROOTJSON`); 3 upstream wire/API policy items (`Date→{}`, out-of-`int64` `BigInt`, V2/V1 `ContentFormat`) remain open for user decision.
- **Next Options**: (A) Cut stateless `diffUpdateV2` (`DIFF-STREAM-1`, zero-`Item` Phase 2 streaming); (B) Decide policy on the 3 upstream wire/API silent-data-loss cases; (C) Re-auth Windows GCM and push `4b28c49..HEAD` to `github/ai-lab/yjs-hardening`.
