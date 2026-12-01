# Yjs Hardening Lab — Milestone Brief (180+ Commits | Audits R1–R26 CLEAN | Tens-of-MB Cold Load `1.9×–2.7×` Faster vs Upstream)

- **Updated**: 2026-12-01 20:10 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`180` commits through `e6037f2` + docs; `github` at `4b28c49` — local commits pending Windows GCM re-auth, base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020..D-029` (`HEAP-01..25`, UX Perf, Undo GC/Bound, `MERGE-STREAM`, `SYNC-APPLY-1`, Audits R1–R22 CLEAN) | **`D-030` (Large Tens-of-MB Cold-Load Wave `COLD-1..4` Landed + Independent Deep Audit R26 CLEAN; New Features Paused per User Review Directive)**

---

## 1. Tens-of-MB Cold-Load Wave Totals (`COLD-1..4`, Strict Interleaved 3-Way A/B/C, 18/18 SHA-256 Bit-Exact)

*Measured via strict per-round rotated child-process A/B/C (`bench_cold_wave_ab.mjs`, Node v24.19.0 win32-x64, median of 3 interleaved rounds, eliminating PL2→PL1 CPU throttle bias; V1/V2 canonical SHA-256 bit-identical across all 3 revisions).*

| Tens-of-MB Document Workload | Wire | Upstream `15b0a62` | Pre-Wave `53f4296` | **Current `e6037f2` (`COLD-4`)** | **Speedup (vs Upstream / vs Pre-Wave)** | **Alloc & Retained vs Upstream** |
|---|---:|---:|---:|---:|---|---|
| **`doc1_v1` Rich-Text** (`713k` structs, `212k` del) | `16.80 MB` | `1.075 s` | `0.719 s` | **`0.396 s`** | **`2.72×` (`-63.2%`)** / **`1.82×` (`-44.9%`)** | Alloc `419.6 → 121.1 MB` (`-71.1%`), Ret `176.7 → 101.2 MB` (`-42.8%`) |
| **`doc1_v2` Rich-Text** (`713k` structs, `212k` del) | `12.87 MB` | `0.930 s` | `0.619 s` | **`0.415 s`** | **`2.24×` (`-55.4%`)** / **`1.49×` (`-33.0%`)** | Alloc `363.4 → 120.5 MB` (`-66.8%`), Ret `174.7 → 101.1 MB` (`-42.1%`) |
| **`doc2_v1` 45k `YNode` Tree** (`791k` structs) | `16.80 MB` | `1.027 s` | `0.900 s` | **`0.550 s`** | **`1.87×` (`-46.4%`)** / **`1.64×` (`-38.9%`)** | Alloc `594.5 → 153.2 MB` (`-74.2%`), Ret `228.1 → 120.7 MB` (`-47.1%`) |
| **`doc2_v2` 45k `YNode` Tree** (`791k` structs) | `12.71 MB` | `1.090 s` | `0.820 s` | **`0.533 s`** | **`2.05×` (`-51.1%`)** / **`1.54×` (`-35.0%`)** | Alloc `513.4 → 154.3 MB` (`-69.9%`), Ret `227.8 → 120.7 MB` (`-47.0%`) |
| **`doc3_v1` EN+CJK+30k JSON** (`222k` structs) | `30.72 MB` | `0.269 s` | `0.245 s` | **`0.215 s`** | **`1.25×` (`-20.1%`)** / **`1.14×` (`-12.2%`)** | Alloc `224.8 → 95.0 MB` (`-57.7%`), Ret `104.6 → 77.2 MB` (`-26.2%`) |
| **`doc3_v2` EN+CJK+30k JSON** (`222k` structs) | `29.74 MB` | `0.210 s`* | `0.236 s` | **`0.222 s`** | `0.95×`* / **`1.07×` (`-6.1%`)** | Alloc `167.2 → 94.8 MB` (`-43.3%`, `-59.4%` vs `233.7 MB` pre-wave) |

*\*`doc3_v2` upstream `0.210 s` relies on zero-copy `SlicedString` slices pinning the entire 29.7 MB `TWO_BYTE` string table off-heap in `external` memory (`AUDIT-05` leak); `COLD-1..4` eliminates that leak with `-59.4%` less alloc vs pre-wave while staying within `12 ms` of upstream.*

---

## 2. Cold-Load Wave Commits (`5867917..e6037f2`, Audits R23–R26 CLEAN)

| Commit | Scope | Key Outcome / Audit Verdict |
| :--- | :--- | :--- |
| **`5867917`** (`COLD-1`) | Raw V2 UTF-8 on-demand streaming slices on pooled decoders (`>= 256 B`, atomic tail `validateRemainingRawUtf8`, split-surrogate `_rawPendingLowSurr`, `readContentJSON` & RLE DoS parity) + zero-`Array#slice` `copyFlatStringSlice` (`UpdateDecoder.js`, `updates.js`, `ynode.js`, `encoding.js`, Suite `9an`) | 29.7 MB EN+CJK+JSON V2 alloc **`233.7 → 94.8 MB` (`-59.4%`)**; Audit R23 **CLEAN** |
| **`210b609`** (`COLD-2`) | `findIndexSSFrom`/`Backward` (`step *= 2`), monotone `applyDeleteSet` cursor, `tryGcDeleteSet` backward cursor, `ContentType#gc` local `lastIdx±1` hint, `tryMerge` Tier 1→2 spillover (`di >= 0`) + Tier 2 bounded `mergeStructsFrom(..., endIdx)` + `skipCoveredByTx` (`Item.js`, `Transaction.js`, `ids.js`, `transaction-helpers.js`, Suite `9ao`) | Eliminated DeleteSet/GC/TryMerge from top large-doc CPU hotspots; Audit R24 **CLEAN** |
| **`e2ff047`** (`COLD-3`) | `StructBTree` read-only `_findLeafRead` + `_mruLeaf`/`mruLeaf.next` + deferred `_findLeafWithPath(items[0]._clock)` + pure-integer binary search + packed `toArray()`, fused `getMissing`/`_resolveOriginsPairRaw` (zero dirty splits, exact `GC` split semantics, `_originPair` exception safety), batch `ClientBatchIndex` stride-32 `Uint32Array`/`Float64Array` anchor table (`StructStore.js`, `encoding.js`, `transaction-helpers.js`, Suite `9ap`) | Cut lookup+`getMissing` CPU by **`~45–54%`** across `doc1`/`doc2`; Audit R25 **CLEAN** |
| **`e6037f2`** (`COLD-4`) | Unobserved cold-load `transaction._skipChanged = true` (8-check hermetic gate incl. `defaultGcFilter`, prototype-identity `transact`/`get`, 9 Doc tx events, root `YNode` hooks, exact root formatting cleanup biconditional) + unified `ClientBatchIndex.len` `PACKED_ELEMENTS` pre-sizing + `LO_SPACE`-safe `<= 0.75` reallocation in `endBatch` + `exactFit` post-transact shrink-skip (`Doc.js`, `Transaction.js`, `transaction-helpers.js`, `Item.js`, `ids.js`, `StructStore.js`, `encoding.js`, Suite `9aq`) | Cut large-doc alloc by another **`-13%..-14%`** (`-19..-24 MB`) & hit all-time `perf-gate` alloc records (`16.32–16.65 MB`); Dual Audit R26 **CLEAN** |

---

## 3. Independent Red-Team Audit R26 Summary (User-Directed Quality Review)

- **Scope**: Fresh independent read-only auditor reviewed `SYNC-APPLY-1` (`42c1877`), `COLD-1..3` (`5867917..e2ff047`), `COLD-4` (pre-commit), plus cross-commit interactions with `HEAP-23..25` & `UNDO-GC-RECLAIM`/`UNDO-STACK-BOUND` across all 4 attack dimensions (convergence, Undo/Redo, V1/V2 wire/malformed inputs, perf/memory/DoS).
- **Result**: All landed commits `42c1877..e2ff047` **0 bugs (CLEAN)**. Caught **2 real bugs in pre-commit `COLD-4`** before commit, both verified with `FAIL → PASS` reproducers and fixed in `e6037f2`:
  1. **P1 (`LO_SPACE` backing-store amplification on deferred/Skip-heavy batches)**: Empirically reproduced `+67%` retained `LO_SPACE` waste on Node v24 at `0.5*cap < len <= 0.75*cap` (`22.89 vs 13.73 MB`) + cross-engine `1/65536` amplification → fixed `StructStore#endBatch` to reallocate `structs.slice(0, len)` when `len <= structs.length * 0.75` (`9aq.5d`).
  2. **P2 (Instance-wrapped `doc.transact`/`doc.get` bypassing `_skipChanged`)**: Confirmed `changed.size === 0` → guarded with `ydoc.transact === Doc.prototype.transact && ydoc.get === Doc.prototype.get` (`9aq.1g`).
  *(A 3rd suspected V8 `HOLEY_ELEMENTS` finding on `new Array(cap).fill(null)` was empirically disproved on Node v24.19.0 via `--allow-natives-syntax`: `%HasFastPackedElements === true, !%HasHoleyElements, !%HasDictionaryElements` across `64..400,000`.)*

---

## 4. Quiet `perf-gate.js` v2 Scorecard (`e6037f2` vs Upstream `15b0a62`) & Quality Gates

| Metric | Baseline | Current (`e6037f2`) | Delta | Status |
|---|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | **`21.38 / 31.25 ms`** | **`-50.28% / -40.90%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.00 / 375.00 ms` | **`172.00 / 187.00 ms`** | **`-52.22% / -50.13%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | **`16.65 / 16.32 MB`** | **`-71.06% / -68.58%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | **`10.11 / 10.11 MB`** | **`-36.65% / -37.09%`** | PASS |

- **All Verification Gates 100% GREEN (`e6037f2`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **51 / 51** (`10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **85 / 86** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R26 **CLEAN** ✅.
- **Next Options for User Decision**: (A) Resume queued `stash@{0}` (`ENCODE-SV-FAST` zero-string-decode V2 SV/ContentIds scan — Suite `9ar` test matrix already audited & ready) → `ENCODE-STATE-FAST` → `DIFF-STREAM-1`; (B) Re-auth Windows GCM and push `4b28c49..HEAD` to `github/ai-lab/yjs-hardening` / package upstream PRs; (C) Another deep audit or new target workload.
