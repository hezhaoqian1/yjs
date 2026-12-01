# Yjs Hardening Lab — Milestone Brief (193 Commits | Audits R1–R29 CLEAN | Sync Wave: `ENCODE-V2-FAST` + `DIFF-STREAM-1`)

- **Updated**: 2026-12-02 04:12 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`193` commits through `43f9ee3` + docs; `github` at `4b28c49` — `154` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC 7-commit audit wave, R27 CLEAN) | `D-032` (`ENCODE-V2-FAST` `6fec7af`, R28 APPROVE) | **`D-033` (`DIFF-STREAM-1` `43f9ee3`: Zero-`Item` V1/V2 Streaming `diffUpdate`/`diffUpdateV2` + Raw-UTF-8 ASCII Fast Path, Suite `9as`, R29 APPROVE)**

---

## 1. Sync Wave Summary (`6b75ca3` → `6fec7af` `ENCODE-V2-FAST` → `43f9ee3` `DIFF-STREAM-1`)

- **`ENCODE-V2-FAST` (`6fec7af`, Audit R28 APPROVE)**: Eliminated V2 server full-encode bottleneck (`2.7×–3.6×` slower than V1) via single-pass `Utf8ByteStream` + `createFastUpdateEncoderV2(largeHint)` (with `1A-P1-3` surrogate safety), split-cold inlined V2 sub-encoders, monomorphic `writeFullClientStructsV2`/`writeStructV2Fast`, and fast `writeDeleteSetFromStructStore`. Public `new UpdateEncoderV2()` keeps full `stringEncoder` observability + Node `Buffer` SIMD.
- **`DIFF-STREAM-1` (`43f9ee3`, Audit R29 APPROVE)**: Eliminated throwaway `Item`/`Content*`/`YNode` allocations and UTF-8→UTF-16→UTF-8 re-encoding across stateless `diffUpdate` & `diffUpdateV2`:
  - **V1→V1 & V2→V2 Zero-`Item` Phase 2 Streaming (`updates.js`, `UpdateEncoder.js`)**: `streamStructV1ToV1` + `copyV1StringDirect` (`validateUtf8SliceV1`); split per-client `streamClientStructsV2` + out-of-line `emitStraddleItemV2` + `copyV2StringToV2` + `streamV2KeyToV2` (keeps Phase 1 & Phase 2 within TurboFan's inlining budget without cross-deopting `0%` vs `95%`).
  - **Raw-UTF-8 + Pure-ASCII Fast Path (`UpdateDecoder.js`, `encoding.js`)**: `diffUpdateV2` runs standard `UpdateDecoderV2` with `_rawStrMode`, upfront 8-byte unrolled `_rawStrAscii` check, `scanRawUtf8Units` (routing cross-slice split surrogates through `readRawStringSlice` + `writeV2StringDirect`), and unread-tail `validateRemainingRawUtf8`.
  - **Codec Polish**: Split-cold `readUintOptRleRefill`/`readIntDiffOptRleRefill` (1/2/3B signed varInt fast paths)/`readRleUint8Refill`, plus 32-bit shift path in `writeSignedVarIntSlow`.
  - **Audit R29 (`Sync V2 Encode Reviewer` `7e26739f`, reused)**: **0 P0 / 0 P1** in `src/`; hardened Suite `9as` (`9as.1–9as.6`, non-vacuous 64 KiB-padded sliding-window & `ContentType` extra-cost DoS bombs, strict `_rawStrMode`/`_rawStrAscii` probes, all 10 RFC 3629 invalid UTF-8 sequences + BOM in V1/V2, 2B/3B signed varInt boundaries, 12 randomized multi-client docs) → **`VERDICT: APPROVE`**.

---

## 2. Combined Sync Latency & Memory Before / After (`6b75ca3` → `d95e7ad` → `43f9ee3`)

*Same-machine 3-way interleaved A/B/C across 3 tens-of-MB fixtures (Node v24.19.0 win32-x64, median-of-3; **100% SHA-256 bit-exact across all 3 commits AND 100% parity vs legacy `SlowRef`**). Memory = V8 `HeapProfiler` total transient allocation (4 KiB sampling, incl. Minor/Major GC'd objects).*

### 2a. Sync Latency (`6b75ca3` pre-wave → `d95e7ad` `ENCODE-V2-FAST` → `43f9ee3` `DIFF-STREAM-1`)

| Sync Operation | `doc1` (16.8/12.9 MB, 713k) | `doc2` (16.8/12.7 MB, 45k YNodes) | `doc3` (30.7/29.7 MB, CJK+JSON) |
|---|---:|---:|---:|
| **Stateful Encode V2 (Full `0%`)** | `282.2 → 138.8 → 155.9 ms` (**`1.81×`**) | `291.2 → 158.6 → 177.4 ms` (**`1.64×`**) | `250.9 → 133.8 → 136.3 ms` (**`1.84×`**) |
| **Stateful Encode V2 (`95%` Reconnect)** | `75.5 → 35.5 → 44.5 ms` (**`1.70×`**) | `71.6 → 40.6 → 42.1 ms` (**`1.70×`**) | `83.3 → 64.0 → 58.3 ms` (**`1.43×`**) |
| **Stateless `diffUpdateV2` (`0%` Full)** | `488.7 → 285.2 →` **`158.2 ms` (`3.09×`)** | `552.4 → 439.0 →` **`196.5 ms` (`2.81×`)** | `506.7 → 464.7 →` **`182.8 ms` (`2.77×`)** |
| **Stateless `diffUpdateV2` (`50%`)** | `325.9 → 244.0 →` **`160.5 ms` (`2.03×`)** | `376.2 → 257.8 →` **`223.1 ms` (`1.69×`)** | `376.3 → 334.1 →` **`180.3 ms` (`2.09×`)** |
| **Stateless `diffUpdateV2` (`95%`)** | `153.1 → 139.5 →` **`108.0 ms` (`1.42×`)** | `210.2 → 224.9 →` **`141.7 ms` (`1.48×`)** | `232.1 → 197.4 →` **`149.7 ms` (`1.55×`)** |
| **Stateless `diffUpdateV2` (`100%`)** | `100.5 → 111.0 →` **`86.5 ms` (`1.16×`)** | `101.8 → 95.5 →` `101.7 ms` (`1.00×`) | `85.8 → 74.0 →` **`64.7 ms` (`1.33×`)** |
| **Stateless `diffUpdate` V1 (`0%` Full)** | `294.9 → 231.7 →` **`131.4 ms` (`2.24×`)** | `355.4 → 446.9 →` **`222.7 ms` (`1.60×`)** | `405.3 → 366.7 →` **`188.6 ms` (`2.15×`)** |
| **Stateless `diffUpdate` V1 (`50%` / `95%`)** | `237.5→149.2` / `128.8→113.1 ms` | `286.7→183.8` / `152.6→172.8 ms` | `341.9→166.3` / `194.1→126.9 ms` |

### 2b. Total Transient Heap Allocation (`HeapProfiler` Sampling, `6b75ca3` → `d95e7ad` → `43f9ee3`)

| Sync Operation (Total Allocated MB / Call) | `doc1` | `doc2` | `doc3` |
|---|---:|---:|---:|
| **Stateful Encode V2 (Full `0%`)** | `28.0 → 7.6 →` **`7.6 MB` (`-72.9%`)** | `40.0 → 8.6 →` **`8.4 MB` (`-79.0%`)** | `53.1 → 6.7 →` **`6.2 MB` (`-88.3%`)** |
| **Stateful Encode V2 (`95%` Reconnect)** | `5.6 → 4.5 →` **`4.5 MB` (`-19.6%`)** | `3.8 → 2.3 →` **`2.3 MB` (`-39.5%`)** | `14.5 → 8.7 →` **`8.6 MB` (`-40.7%`)** |
| **Stateless `diffUpdateV2` (`0%` Full)** | `126.9 → 107.2 →` **`16.1 MB` (`-87.3%`)** | `162.0 → 131.2 →` **`16.7 MB` (`-89.7%`)** | `184.8 → 141.3 →` **`23.9 MB` (`-87.1%`)** |
| **Stateless `diffUpdateV2` (`50%`)** | `65.7 → 53.9 →` **`11.6 MB` (`-82.3%`)** | `85.5 → 69.7 →` **`12.3 MB` (`-85.6%`)** | `106.4 → 82.9 →` **`21.6 MB` (`-79.7%`)** |
| **Stateless `diffUpdateV2` (`95%`)** | `15.2 → 14.8 →` **`11.4 MB` (`-25.0%`)** | `14.2 → 10.5 →` **`6.7 MB` (`-52.8%`)** | `35.8 → 31.6 →` **`18.1 MB` (`-49.4%`)** |
| **Stateless `diffUpdate` V1 (`0%` / `95%`)** | `104.0→15.0` (**`-85.6%`**) / `17.6→15.1 MB` | `128.5→16.6` (**`-87.1%`**) / `17.6→11.5 MB` | `87.4→32.7` (**`-62.6%`**) / `28.3→17.6 MB` |

---

## 3. Quiet `perf-gate.js` Scorecard (`43f9ee3` vs Upstream `15b0a62`) & Quality Gates

| Metric | Baseline (`15b0a62`) | `6fec7af` (`ENCODE-V2-FAST`) | **`43f9ee3` (`DIFF-STREAM-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 9.88 ms` | **`13.75 / 13.75 ms`** | **`-68.0% / -74.0%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `204.0 / 192.0 ms` | **`204.0 / 187.0 ms`** | **`-43.3% / -50.1%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.36 / 16.22 MB` | **`16.38 / 16.28 MB`** | **`-71.5% / -68.7%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `10.11 / 10.11 MB` | **`10.11 / 10.11 MB`** | **`-36.7% / -37.1%`** | PASS |

- **All Verification Gates 100% GREEN (`43f9ee3`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **53 / 53** (Suite `9as` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R29 **CLEAN** ✅.
- **Next Investigation (User-Directed)**: Profile large-doc **GC & DeleteSet merge** CPU hotspots AND capture **V8 heap snapshots** of loaded tens-of-MB docs (`doc1`/`doc2`/`doc3`) so the next optimization targets strictly dominant user-perceivable hotspots and top retained-memory contributors under the `<= 5%` `perf-gate.js` rule.
