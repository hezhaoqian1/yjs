# Yjs Hardening Lab — Milestone Brief (206 Commits | Audits R1–R35 CLEAN | `RECONNECT-2` Landed)

- **Updated**: 2026-12-02 13:08 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`206` commits through `fdfe473`; `github` at `4b28c49` — `167` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC wave, R27) | `D-032..035` (PR wave, R28–R31) | `D-036..037` (`TYPING-1+2`, R32–R33) | `D-038` (`RECONNECT-1` `cd34b4b`, R34) | **`D-039` (`RECONNECT-2` `fdfe473`: Split Plain Formatted Render + Observer Render-Set Cache + Galloping Subsumption `readIdSetInto`, Suite `9ay`, R35 APPROVE)**

---

## 1. Latest Cut: `RECONNECT-2` (`fdfe473`, Audit R35 APPROVE) — Live UI Reconnect & Offline Compaction Before / After

*Strict same-machine 3-round interleaved A/B (`b2dab07` → `fdfe473`, median-of-3, Node v24.19.0 win32-x64, clean un-instrumented Pass 1 timing + Pass 2 `includeObjectsCollectedByMinorGC` allocation). **`ALL_HASH_MATCH=true`** (100% bit-exact converged V1/V2 updates & live delta op counts across all 10 scenarios).*

| Scenario | Workload / Document Profile | Incremental (`b2dab07` → `fdfe473`) | Speedup | Alloc Delta | Cumulative (`6d70126` → `fdfe473`) |
|---|---|---:|---:|---:|---:|
| **R5b 8-Peer Merge V2** | `perf112p`, `mergeUpdatesV2` 8 diverged peers | `13.11 → 8.05 ms` | **`1.63×`** | **`-63.0%`** (`7.98→2.95 MB`) | **`1.63×`** |
| **R3c `perf112p` Reconnect V1 (Live)** | `perf112p` 259k fmt, merge 3k ops + `obs`+`UM` | `56.73 → 39.58 ms` | **`1.43×`** | `+1.1%` (`15.24→15.41 MB`) | **`1.84×`** (`73.0→39.6 ms`) |
| **R5a 8-Peer Conflict (Live)** | `perf112p` 259k fmt, 8 peers × 400 ops + `obs`+`UM` | `129.39 → 92.70 ms` | **`1.40×`** | `+7.6%` (`25.45→27.38 MB`) | **`2.19×`** (`203.0→92.7 ms`) |
| **R1b `doc1` Reconnect (Live UI)** | `doc1` 6.23M (80 fmt ch), merge 2.5k ops + `obs`+`UM` | `288.95 → 207.31 ms` | **`1.39×`** | `+6.1%` (`56.77→60.23 MB`) | **`2.14×`** (`444.0→207.3 ms`) |
| **R4a `mergeUpdatesV2` 1.5k Log** | 1,500 individual offline V2 updates | `7.03 → 5.99 ms` | **`1.17×`** | `+5.4%` (`0.81→0.85 MB`) | **`1.17×`** |
| **R4d `mergeUpdatesV1` `doc1`+Off** | Stateless V1 compaction (`doc1` + server + client) | `384.59 → 343.61 ms` | **`1.12×`** | **`-17.3%`** (`136.9→113.2 MB`) | **`1.12×`** |
| **R4c `mergeUpdatesV2` `doc1`+Off** | Stateless V2 compaction (`doc1` + server + client) | `427.97 → 390.22 ms` | **`1.10×`** | **`-17.9%`** (`143.9→118.1 MB`) | **`1.10×`** |
| **R3b `perf112p` Reconnect V2 (Live)** | `perf112p` 259k fmt, merge 3k ops + `obs`+`UM` | `51.87 → 47.89 ms` | **`1.08×`** | `+2.1%` (`14.98→15.30 MB`) | **`1.44×`** (`69.1→47.9 ms`) |
| **R4b `mergeUpdatesV1` 1.5k Log** | 1,500 individual offline V1 updates | `4.39 → 4.05 ms` | **`1.08×`** | **`-13.2%`** (`0.83→0.72 MB`) | **`1.08×`** |
| **R2b `doc2` Reconnect (Live UI)** | `doc2` 45k paras, merge 2.5k ops + `obsDeep`+`UM` | `146.05 → 145.83 ms` | **`1.00×`** | `+0.7%` (`49.94→50.27 MB`) | **`1.98×`** (`289.3→145.8 ms`) |

- **`RECONNECT-2` Mechanics (`fdfe473`)**: (a) Split plain formatted `YNode#toDelta` (`renderer === null && !retainInserts && _prevStore === null`) into compact V8-TurboFan-friendly `renderFormattedFull` + `renderFormattedPlainChange` + out-of-line cold helpers (`src/ynode.js`), using order-preserving `Map` (`Map#delete`, locking exact `JSON.stringify` / `wire.deltaSha256` key order), lazy immutable fast-properties `cachedFmtObj`, lazy `PlainDiffState` (`FMT_SYNCED`), and inline client-range fast-reject + 1-entry MRU; (b) Cached per-transaction plain render sets (`_plainRenderCache` with disjoint `_liveSet` / `_delSet`) and O(1) leaf skip (`_modifiedParents`) strictly during `cleanupTransactions` observer dispatch (`src/utils/Transaction.js`, `src/utils/YEvent.js`), guarded by `doc._txSeq === tr._seq && doc._transaction === null` and unconditionally cleared in `finally` before formatting cleanup / GC / merges; (c) Added exponential galloping subsumption cursor (`step *= 2`) in `readIdSetInto` + sorted-`_ids` 2-way merge in `IdRanges#_flushPending` (`src/utils/ids.js`) and `totalInputBytes >= 4096` fast encoder hint in `mergeUpdatesV2` (`src/utils/encoding.js`).
- **Audit R35 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 cleared all `src/` semantics with **0 P0 / 0 P1** and flagged 2 P2 items (`step <<= 1` → `step *= 2` hygiene; 4 tightened sub-cases in Suite `9ay`: cleared-marker `seedSearchMarkerFromMap`, shallow `root.observe` `_modifiedParents`, untouched `CF(k, undefined)` -> rendered `CF(k, null)`, and non-subsumed out-of-order bailout + duplicate-client rejection). Re-verified (`59/59`) → **`VERDICT: APPROVE` (0/0/0)**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `RECONNECT-1`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`RECONNECT-1`** `cd34b4b` (R34) | `doc1`/`doc2` headless & live reconnect (`R1c`/`R2c`/`R5a`/`R2b`/`R1b`) | `261→94` / `209→107` / `203→129 ms` | **`1.34×–2.78×`** | **`-32.6%` to `-61.6%` alloc** |
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`fdfe473`)

| Metric | Upstream (`15b0a62`) | `cd34b4b` (`RECONNECT-1`) | **`fdfe473` (`RECONNECT-2`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `19.50 / 21.63 ms` | **`15.63 / 17.63 ms`** | **`-63.7% / -66.7%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `233 / 234 ms` | **`234 / 265 ms`** | **`-35.0% / -29.3%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `13.41 / 13.36 MB` | **`13.36 / 13.68 MB`** *(V1 new low!)* | **`-76.8% / -73.7%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.82 / 8.82 MB`** | **`-44.8% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`fdfe473`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **59 / 59** (Suite `9ay` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R35 **CLEAN** ✅.
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
