# Yjs Hardening Lab — Milestone Brief (204 Commits | Audits R1–R34 CLEAN | `RECONNECT-1` Landed)

- **Updated**: 2026-12-02 10:27 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`204` commits through `cd34b4b`; `github` at `4b28c49` — `165` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC wave, R27) | `D-032..035` (PR wave `6fec7af`/`43f9ee3`/`e455750`/`3a205a8`, R28–R31) | `D-036..037` (`TYPING-1+2` `029d319`/`415869c`, R32–R33) | **`D-038` (`RECONNECT-1` `cd34b4b`: Zero-Copy `applyDeleteSet` Cursor Scan, Targeted `tryMerge`/`tryMergeClocks` Gap Compaction, & `O(1)` Post-Head `cleanupYTextFormatting`, Suite `9ax`, R34 APPROVE)**

---

## 1. Latest Cut: `RECONNECT-1` (`cd34b4b`, Audit R34 APPROVE) — Offline-Reconnect Sync & Merge Before / After

*Strict same-machine 3-round interleaved A/B (`6d70126` → `cd34b4b`, median-of-3, Node v24.19.0 win32-x64, clean un-instrumented Pass 1 timing + Pass 2 `includeObjectsCollectedByMinorGC` allocation). **`ALL_HASH_MATCH=true`** (100% bit-exact converged V1/V2 updates & live delta op counts across all 7 scenarios).*

| Scenario | Workload / Document Profile | Latency: Before → After | Speedup | Alloc: Before → After | Alloc Delta |
|---|---|---:|---:|---:|---:|
| **R1c `doc1` Reconnect (Headless)** | `doc1` 6.23M doc, merge 1.5k diverged offline ops (V2) | `260.55 → 93.80 ms` | **`2.78×`** | `128.92 → 49.46 MB` | **`-61.6%`** |
| **R2c `doc2` Reconnect (Headless)** | `doc2` 45k paras, merge 1.5k diverged offline ops (V2) | `209.24 → 107.27 ms` | **`1.95×`** | `103.45 → 43.07 MB` | **`-58.4%`** |
| **R5a 8-Peer Conflict Storm (Live)** | `perf112p` 259k fmt, 8 offline peers × 400 conflicting ops + `obs`+`UM` | `203.01 → 128.94 ms` | **`1.57×`** | `63.23 → 35.89 MB` | **`-43.2%`** |
| **R2b `doc2` Reconnect (Live UI)** | `doc2` 45k paras, merge 2.5k online ops + `observeDeep`+`UM` | `289.28 → 193.87 ms` | **`1.49×`** | `110.50 → 50.11 MB` | **`-54.6%`** |
| **R1b `doc1` Reconnect (Live UI)** | `doc1` 6.23M doc, merge 2.5k online ops + `observeDeep`+`UM` | `444.04 → 332.45 ms` | **`1.34×`** | `139.48 → 56.39 MB` | **`-59.6%`** |
| **R3c `perf112p` Reconnect V1 (Live)** | `perf112p` 259k fmt, merge 3k online ops + `observe`+`UM` (V1) | `73.00 → 59.72 ms` | **`1.22×`** | `23.39 → 14.94 MB` | **`-36.1%`** |
| **R3b `perf112p` Reconnect V2 (Live)** | `perf112p` 259k fmt, merge 3k online ops + `observe`+`UM` (V2) | `69.11 → 60.20 ms` | **`1.15×`** | `22.70 → 15.30 MB` | **`-32.6%`** |

- **`RECONNECT-1` Mechanics (`cd34b4b`)**: (a) `applyDeleteSet` (`ids.js`) replaced copy-on-split `out.push` + polymorphic `.deleted` getter with a zero-copy read-only `findIndexSSFrom` cursor scan (`(info & 4) === 0` / `ref === 10`), buffering `(splitPositions, splitItems)` with `(tailIdx, tailStruct)` for multi-split same-`Item` & cross-struct tail spans and flushing in `finally` via reverse splice or exact-sized packed array copy-merge; (b) `tryMerge` & `tryMergeClocks` (`transaction-helpers.js`, `Transaction.js`) replaced full-span `mergeStructsFrom` (which ran 527k wasted `Item#mergeWith` calls on 45k–495k client arrays) with targeted in-place gap compaction (`[pos-1..pos+1]` / `[startIdx-1..endPos+1]`, `null`-marking + single linear compaction in `finally`); (c) `YNode#_flags` bit 5 (`32`, `YNODE_FLAG_HAS_NONCOUNTABLE`) set post-`content.integrate` in `Item#integrate` lets `cleanupYTextFormatting` exit in `O(1)` right after cleaning the leading gap (exact parity with upstream `BUG-RT-2`, wiping `33%` CPU / `22 MB` on `doc1`).
- **Audit R34 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: Round 1 approved all `src/` changes with **0 P0 / 0 P1** and flagged P2-1 (3 vacuous sub-cases in Suite `9ax`: Skip-hole root separation, `capKeptMerge` `keep` timing + `<= 4096` control, and bit-32 fallback actual cleanup); all 3 tightened, re-verified (`58/58`), and signed off **`VERDICT: APPROVE`**.

---

## 2. Prior Cuts Summary (`ENCODE-V2-FAST` → `TYPING-2`)

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory / Alloc Delta |
|---|---|---:|---:|---:|
| **`TYPING-1+2`** `029d319`+`415869c` (R32–R33) | `doc2` 45k nested `obsDeep`/`delta`; `doc1`/`perf112p` fmt typing | `6,757→24.8` / `5,475→30.4 μs`; `32.8→13.5 μs` | **`272×` / `180×` / `1.5×–2.4×`** | **`-49%` to `-78%` alloc/key** |
| **`MEM-ITEM-1`** `3a205a8` (R31, `pr-drafts/04`) | Loaded retained heap (`doc1`/`doc2`/`doc3`) + `uint53` | Enc V2/V1 `1.05×` faster (`doc1`) | `1.05×` | **`-12.7% / -12.1% / -5.8%`** (`-47.4%` HNs) |
| **`GC-MERGE-1`** `e455750` (R30, `pr-drafts/03`) | Bulk 50% del+GC (`doc1`/`doc2`) & `mergeIdSets_800k` | `242→159` / `444→235` / `151.7→25.0 ms` | **`1.53× / 1.89× / 6.08×`** | **`-57.0% / -48.5%` alloc** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29, `pr-drafts/02`) | Stateless `diffUpdateV2` `0%` (`doc1`/`doc2`/`doc3`) | `285→158` / `439→197` / `465→183 ms` | **`1.80×–2.54×`** *(3.09× cum.)* | **`-83.1%` to `-87.3%` alloc** |
| **`ENCODE-V2-FAST`** `6fec7af` (R28, `pr-drafts/01`) | Stateful V2 full encode (`doc1`/`doc2`/`doc3`) | `282→139` / `291→159` / `251→134 ms` | **`1.84×–2.03×`** *(2.51× clean)* | **`-72.9%` to `-87.4%` alloc** |

---

## 3. Quiet `perf-gate.js` & Quality Gates (`cd34b4b`)

| Metric | Upstream (`15b0a62`) | `415869c` (`TYPING-2`) | **`cd34b4b` (`RECONNECT-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact (`13/13`) | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `15.63 / 19.50 ms` | **`19.50 / 21.63 ms`** | **`-54.7% / -59.1%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360 / 375 ms` | `250 / 266 ms` | **`233 / 234 ms`** | **`-35.3% / -37.6%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.01 / 15.96 MB` | **`13.41 / 13.36 MB`** *(new low!)* | **`-76.7% / -74.3%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `8.82 / 8.82 MB` | **`8.82 / 8.82 MB`** | **`-44.7% / -45.1%`** | PASS |

- **All Verification Gates 100% GREEN (`cd34b4b`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **58 / 58** (Suite `9ax` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R34 **CLEAN** ✅.
- **Next Reconnect Follow-Up Candidates (`RECONNECT-2`)**: (a) `R1b`/`R5a` live UI reconnect `renderFormattedChildren` (`42%` CPU on `doc1` live reconnect — preserve/seed markers or bound formatted change rendering); (b) `R1c`/`R2c` remaining `fromArray` (`13%–21%` CPU on `doc2` 495k client) & `R4c/R4d` stateless `mergeUpdatesV2/V1` (`360–447 ms / 140 MB` on `doc1 + offline`).
- **Open User Decisions**: (1) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (2) Windows GCM re-auth before pushing `github`.
