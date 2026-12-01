# Yjs Hardening Lab — Milestone Brief (197 Commits | Audits R1–R31 CLEAN | 4-Cut PR Wave Ready)

- **Updated**: 2026-12-02 06:43 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`197` commits through `3a205a8` + docs; `github` at `4b28c49` — `158` local commits pending Windows GCM re-auth; base `15b0a62` = upstream `origin/main` `14.0.0-rc.30`)
- **Upstream PR Drafts**: Split into 4 independent local drafts under [pr-drafts/README.md](pr-drafts/README.md) (`01-encode-v2-fast.md`, `02-diff-stream-1.md`, `03-gc-merge-1.md`, `04-mem-item-1.md`; local-only, not pushed).
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-030` (`COLD-1..4`) | `D-031` (V2/GC 7-commit audit wave, R27 CLEAN) | `D-032` (`ENCODE-V2-FAST` `6fec7af`, R28 APPROVE) | `D-033` (`DIFF-STREAM-1` `43f9ee3`, R29 APPROVE) | `D-034` (`GC-MERGE-1` `e455750`, R30 APPROVE) | **`D-035` (`MEM-ITEM-1` `3a205a8`: Compact 9-Field `96 B` `Item` Layout with `BIT12–BIT15` Implicit Origins & 11/19-bit Smi Packing, Suite `9au`, R31 APPROVE)**

---

## 1. Consolidated 4-Cut Before / After Table (Today's PR Wave)

*Strict same-machine 3-round interleaved A/B or 3-way A/B/C runs on Node v24.19.0 (win32-x64), median-of-3, across tens-of-MB fixtures (`doc1`: 16.8/12.9 MB 713k structs; `doc2`: 16.8/12.7 MB 45k YNodes; `doc3`: 30.7/29.7 MB CJK+JSON), `uint53_20k`, and 400k–800k DeleteSet stress suites. **100% V1/V2/DeleteSet SHA-256 bit-exact across every cut.***

| Cut & Commit (Audit) | Workload / Fixture | Latency: Before → After | Speedup | Memory: Before → After | Memory Delta |
|---|---|---:|---:|---:|---:|
| **`ENCODE-V2-FAST`** `6fec7af` (R28 APPROVE, `9ar`) | Stateful V2 full encode (`doc1` / `doc2` / `doc3`) | `282.2→138.8` / `291.2→158.6` / `250.9→133.8 ms` | **`1.84×–2.03×`** *(2.51× clean paired)* | Alloc: `28.0→7.6` / `40.0→8.6` / `53.1→6.7 MB` | **`-72.9%` to `-87.4%`** |
| **`ENCODE-V2-FAST`** `6fec7af` | Stateful V2 95% reconnect (`doc1` / `doc2` / `doc3`) | `75.5→35.5` / `71.6→40.6` / `83.3→64.0 ms` | **`1.30×–2.13×`** | Alloc: `5.6→4.5` / `3.8→2.3` / `14.5→8.7 MB` | **`-19.6%` to `-40.0%`** |
| **`DIFF-STREAM-1`** `43f9ee3` (R29 APPROVE, `9as`) | Stateless `diffUpdateV2` `0%` (`doc1` / `doc2` / `doc3`) | `285.2→158.2` / `439.0→196.5` / `464.7→182.8 ms` *(vs `6b75ca3`: `489/552/507`)* | **`1.80×–2.54×`** *(cumul. **`2.77×–3.09×`**)* | Alloc: `107→16.1` / `131→16.7` / `141→23.9 MB` *(vs `6b75ca3`: `127/162/185`)* | **`-83.1%` to `-87.3%`** *(cumul. **`-87.1%` to `-89.7%`**)* |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdateV2` `50%` / `95%` (`doc1..3`) | `244→161`, `258→223`, `334→180` / `140→108`, `225→142`, `197→150 ms` | **`1.16×–1.85×`** | Alloc `50%`: `-73.9%` to `-82.4%` (`95%`: `-23%` to `-43%`) | **`-73.9%` to `-82.4%`** |
| **`DIFF-STREAM-1`** `43f9ee3` | Stateless `diffUpdate` V1 `0%` (`doc1` / `doc2` / `doc3`) | `231.7→131.4` / `446.9→222.7` / `366.7→188.6 ms` | **`1.76×–2.01×`** | Alloc: `104→15.0` / `129→16.6` / `87.4→32.7 MB` | **`-62.6%` to `-87.1%`** |
| **`GC-MERGE-1`** `e455750` (R30 APPROVE, `9at`) | Bulk 50% delete + GC (`doc1_del50` / `doc2_del50`) | `242.2→158.6` / `443.9→235.3 ms` *(cleanup `1.68×`/`2.28×`)* | **`1.53×` / `1.89×`** | Alloc: `52.8→22.7` / `67.8→34.9 MB` | **`-57.0%` / `-48.5%`** |
| **`GC-MERGE-1`** `e455750` | `doc2_del50_filter` / `undoClear` / `heavyDel_mergeV2` | `482.1→309.5` / `7.5→6.7` / `6.5→5.5 ms` | **`1.56×` / `1.12×` / `1.18×`** | Alloc: — / `3.4→2.1` / `4.1→3.0 MB` | **`-38.2%` / `-26.8%`** |
| **`GC-MERGE-1`** `e455750` | `mergeIdSets_800k` / `diffIntersect_400k` | `151.7→25.0` / `36.0→21.2 ms` | **`6.08×` / `1.70×`** | Alloc: `39.7→43.0` / `49.6→36.6 MB` | `+8.3%` / **`-26.2%`** |
| **`MEM-ITEM-1`** `3a205a8` (R31 APPROVE, `9au`) | Loaded `doc1` retained heap (`713k` items) | Enc V2/V1: `152.4→145.8` / `135.2→128.6 ms` | **`1.05×`** *(load `0.89×`)* | Retained: `109.8 → 95.8 MB` (`EffItem`: `120.0 → 99.4 B`) | **`-13.9 MB` (`-12.7%` total / `-17.2%` Item)** |
| **`MEM-ITEM-1`** `3a205a8` | Loaded `doc2` retained heap (`791k` items) | Load: `733.4 → 750.4 ms` (`0.98×`) | `0.98×` | Retained: `128.2 → 112.7 MB` (`EffItem`: `120.0 → 99.2 B`) | **`-15.5 MB` (`-12.1%` total / `-17.3%` Item)** |
| **`MEM-ITEM-1`** `3a205a8` | Loaded `doc3` retained heap (`222k` items) | Load: `283.1 → 298.6 ms` (`0.95×`) | `0.95×` | Retained: `86.4 → 81.5 MB` (`EffItem`: `120.0 → 96.0 B`) | **`-5.0 MB` (`-5.8%` total / `-20.0%` Item)** |
| **`MEM-ITEM-1`** `3a205a8` | `uint53_20k` `HeapNumber` count (10 `uint53` clients) | Load: `40.5 → 49.2 ms` | — | Retained `HeapNumber`s: `57,443 → 30,208` | **`-47.4%` fewer `HeapNumber`s** |

### `MEM-ITEM-1` (`3a205a8`) Highlights
- **9-field (`96 B`) monomorphic `Item`**: Collapsed `_originClient`/`_originClock`/`_rightOriginClient`/`_rightOriginClock` (32 B) into 1 Tagged `_origins` slot (8 B) governed by `BIT12–BIT15` in `Item#info`: zero-byte implicit neighbor links (`BIT12`/`BIT14`), unsigned `11/19-bit` Lamport-causal Smi packing (`BIT13|BIT15`), neighbor immutable `ID` sharing (`tryShareNeighborId`), and `Tagged`-warmed `OriginPair` fallback.
- **Audit R31 (`Sync V2 Encode Reviewer` `7e26739f`, retained)**: **0 P0 / 0 P1**; caught 2 P2 hardening items (linked `Item#split(null, diff)` right-neighbor `BIT12` materialization + Suite `9au.3`/`9au.4` linked `set id`/`split(null)`/materialization upgrades & live `DiffRenderer#acceptChanges`) — both fixed, re-validated, and re-verified **`VERDICT: APPROVE`**.

---

## 2. Quiet `perf-gate.js` Progression (vs Upstream `15b0a62`) & Quality Gates

| Metric | Upstream (`15b0a62`) | `6fec7af` (`ENCODE-V2`) | `43f9ee3` (`DIFF-STREAM`) | `e455750` (`GC-MERGE-1`) | **`3a205a8` (`MEM-ITEM-1`)** | Delta vs Upstream | Status |
|---|---:|---:|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1 / v2.encodeCpuMs`** | `43.00 / 52.88 ms` | `9.75 / 9.88 ms` | `13.75 / 13.75 ms` | `13.63 / 13.63 ms` | **`13.63 / 11.63 ms`** | **`-68.3% / -78.0%`** | PASS |
| **`v1 / v2.coldLoadCpuMs`** | `360.0 / 375.0 ms` | `204.0 / 192.0 ms` | `204.0 / 187.0 ms` | `140.0 / 203.0 ms` | **`171.0 / 235.0 ms`** | **`-52.5% / -37.3%`** | PASS |
| **`v1 / v2.coldLoadAlloc`** | `57.52 / 51.94 MB` | `16.36 / 16.22 MB` | `16.38 / 16.28 MB` | `16.35 / 16.53 MB` | **`15.88 / 15.95 MB`** | **`-72.4% / -69.3%`** | PASS |
| **`v1 / v2.coldLoadRetainedHeap`** | `15.96 / 16.07 MB` | `10.11 / 10.11 MB` | `10.11 / 10.11 MB` | `10.11 / 10.11 MB` | **`8.83 / 8.77 MB`** | **`-44.7% / -45.4%`** | PASS |

- **All Verification Gates 100% GREEN (`3a205a8`)**: Native **353 / 353** ✅ | `wire-compat-oracle` **55 / 55** (Suite `9au` added, `10/10` SHA-256) ✅ | `perf-gate` **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **92 / 93** (ONLY deferred `BUG-RT-2`) ✅ | `undo-gc-fuzzer` **4 / 4** ✅ | `idset-blockset-algebra-fuzzer` **16 / 16** ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅ | Red-Team Audits R1–R31 **CLEAN** ✅.
- **Open User Decisions**: (1) Review [pr-drafts/README.md](pr-drafts/README.md) (4 standalone PR drafts); (2) 3 upstream wire/API trade-offs (`Date → {}`, out-of-`int64` `BigInt` wrap, V2 vs V1 `ContentFormat`/`ContentEmbed`); (3) Windows GCM re-auth before pushing `github`.
