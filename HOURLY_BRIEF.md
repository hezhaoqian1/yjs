# Yjs Hardening Lab — Milestone Brief (90 Commits | 66/67 Reproducers Green | `ID` & `ContentDeleted` Eliminated | V1/V2 Retained `15.96/16.07 -> 12.20/12.30 MB`, Encode `-54%/-56%`, Cold-Load CPU `-44%/-46%`)

- **Updated**: 2026-11-29 21:20 (+08:00) | **Branch**: `ai-lab/yjs-hardening` (`90` commits, HEAD `e08cda1`; `github` at `4b28c49` — 51 local commits pending GitHub GCM re-auth, base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **Active Decisions**: `D-001` (≤1 heavy process) | `D-015` (15-min silent heartbeat) | `D-020` (V8 heap-snapshot memory wave `HEAP-01..06`, empirical rejection of `HEAP-04` `WeakMap` on `map-50k`, 3 rounds of read-only red-team audits closed)

## 1. Memory Wave (`HEAP-01..06`) & Red-Team Audit Rounds 1–3 Summary (`50ba3e1..e08cda1`)

| Commit | Scope | Impact / Verdict |
| :--- | :--- | :--- |
| **`889b0cf` / `bebc191`** | Audit R1 P1 map redone deletes + `iterateStructsWithoutSplits` slice length | Closed 100% of Audit Round 1 findings |
| **`50ba3e1`** (`HEAP-01`) | `Item.redone` → `BIT5`-gated `WeakMap` + Suite 9a | `Item` `112 → 104 B`, retained `-3.25%` (`0` entries without undo) |
| **`f982fe8` / `737bd63` / `4692138`** (`HEAP-02a/b/c`) | Inline `Item.origin`/`rightOrigin` (`BIT8`/`BIT7` + `Tagged` warmup) + raw codec helpers + Suite 9b | `-42,782` `ID`s, retained `-6.9%`, encode/load CPU halved |
| **`9dccfac` / `c133f7e`** | Audit R2 P1 pre-tx live openers + P2 `0x3fffffff` 31-bit Smi client canon ceiling | Closed 100% of Audit Round 2 findings |
| **`e27c1ea` / `8bd3a50` / `2c2d721` / `5b7b314`** (`HEAP-03a/b1/b2/c`) | Inline `_client`/`_clock` on `AbstractStruct`/`Item`/`GC`/`Skip` + all internal hot paths + Suite 9c + `heap-profile` zero-ID check | **`ID` count `111,615 → 0`**, retained `-20.1%` (`12.75 / 12.86 MB`) |
| *`HEAP-04` (Rejected)* | Tested `Item.parentSub` → `BIT6`-gated `WeakMap` | **Empirically rejected**: saved `-0.52 MB` on rich-text, but regressed `map-50k` cold-load `+141%` (`38.2 → 91.9 ms`) and heap `+1.80 MB` (`13.25 → 15.05 MB`) |
| **`4074fc4`** (`HEAP-05`) | Exact-sized arrays in `readContentAny`/`readContentJSON` (`[x]` / `[x,y]` / `new Array(<=256)` + `>256` OOM guard) + Suite 9d | Rich-text `-330 KB`; **`map-50k` cold-load `17.28 → 11.17 MB` (`-6.11 MB / -35.4%`) & `-22.4%` faster** |
| **`0b42741`** (`HEAP-06`) | Small-length `ContentDeleted(1..64)` flyweight singletons + CoW replacement + runtime write-guard + dev-only freeze + Suite 9e | **`ContentDeleted` delta `7,169 → 0`**, retained `-220 KB`; caught & fixed V8 frozen-Map deopt (`406 → 313 ms`) |
| **`e08cda1`** (Audit R3 P1) | `recordRemoteDeletedClosers` + `refreshRemoteDeletedClosers` (`sawLiveLocalOpener` guard) + `BUG-COLLAB-02` `J3`–`J8` | Closed 100% of Audit Round 3 findings (all 7 memory commits verified CLEAN) |

## 2. Quiet `perf-gate.js` v2 Scorecard (`e08cda1` vs v2 Baseline `a7844be` & Original Baseline)

| Metric | Original Baseline | v2 Baseline (`a7844be`) | Current (`e08cda1`) | Delta vs v2 Baseline | Status |
|---|---:|---:|---:|---:|:---:|
| **Wire V1 / V2 / Delta SHA-256** | exact | exact | **exact (`13/13`)** | **`0%`** | PASS |
| **`v1.encodeCpuMs`** | — | `43.00 ms` | **`19.63 ms`** | **`-54.35%`** | PASS |
| **`v2.encodeCpuMs`** | — | `52.88 ms` | **`23.38 ms`** | **`-55.79%`** | PASS |
| **`v1.coldLoadCpuMs`** | — | `360.00 ms` | **`203.00 ms`** | **`-43.61%`** | PASS |
| **`v2.coldLoadCpuMs`** | — | `375.00 ms` | **`203.00 ms`** | **`-45.87%`** | PASS |
| **`v1.coldLoadAlloc`** | — | `57.52 MB` | **`47.81 MB`** | **`-16.89%`** | PASS |
| **`v2.coldLoadAlloc`** | — | `51.94 MB` | **`42.40 MB`** | **`-18.37%`** | PASS |
| **`v1.coldLoadRetainedHeap`** | `17.22 MB` | `15.96 MB` | **`12.20 MB`** | **`-23.60%`** (`-29.2%` vs orig) | PASS |
| **`v2.coldLoadRetainedHeap`** | `18.02 MB` | `16.07 MB` | **`12.30 MB`** | **`-23.43%`** (`-31.7%` vs orig) | PASS |

## 3. Remaining Retained Heap Breakdown (`12.19 MB` V1 Post-GC, `185.6 B/struct`, `8.85x` Wire)

| Rank | Bucket | Count | Shallow Bytes | % Retained | Notes |
|---:|---|---:|---:|---:|---|
| 1 | `Item` | `68,833` × `128 B` | `8.40 MB` | `66.2%` | Monomorphic `Tagged`-warmed struct (0 `ID` boxes) |
| 2 | `(string)` | `49,519` | `1.40 MB` | `11.0%` | Document text (`506 KB` UTF-16) + comment strings |
| 3 | `ContentString` | `38,095` × `32 B` | `1.16 MB` | `9.2%` | Public `instanceof ContentString` API |
| 4 | `(array)` | `2,798` | `716.6 KB` | `5.5%` | 14 `StructStore.clients` arrays + exact-sized `ContentAny` |
| 5 | `Object` | `9,666` | `421.6 KB` | `3.2%` | User comment objects + `ContentFormat` link objects |
| — | `ID` / `ContentDeleted` | **`0` / `0`** | **`0 B`** | **`0.0%`** | **Completely eliminated from retained V8 heap!** |

## 4. Verification Scorecard (100% GREEN at `e08cda1`)
- Native **353 / 353** ✅ | `wire-compat-oracle` **13 / 13** (`10/10` SHA-256) ✅ | `perf-gate` v2 **13 / 13** (`3/3` SHA-256) ✅ | `bug-reproducers` **66 / 67** (only deferred `#830`) ✅ | `undo-gc-fuzzer` ✅ | `standard` / `tsc --noEmit` / `dpdm` (0 cycles) ✅.
- **Next Queue**: `AUDIT-08b` (worst-case $O(N \log N)$ `applyDeleteSet` copy-on-split + `StructBTree` lazy batch promotion & deferred `store.skips`).
