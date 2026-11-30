# Yjs Hardening Lab — Human Decisions Log

Records all architectural, prioritization, and engineering decisions from human check-ins. Every new entry here MUST immediately be synchronized to all 3 persistent subagents (`crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`) via `send_message`.

| Date / Time (+08:00) | Decision ID | Topic | Human Decision | Synced to Subagents |
| :--- | :---: | :--- | :--- | :---: |
| 2026-11-27 12:14 | D-000 | Lab Kickoff & Iron Rules | Execute on isolated branch `ai-lab/yjs-hardening`; maintain 100% Yjs v1/v2 wire compatibility & zero dep bloat; enforce red-team `reviewer-agent` `APPROVE` + full green tests/lint/types before every commit; update `HOURLY_BRIEF.md` every ~1h or 3–4 commits. | Yes (Initial System Prompts & Round 1 Briefs) |
| 2026-11-27 13:06 | D-001 | Host Resource Cap & Heavy-Task Serialization | Machine running 10 concurrent projects (~93% commit RAM, 100% CPU). Mandatory throughout session: (1) Cap all test/build concurrency (workers/threads ≤ 2; at most ONE `tsc` or `standard`/eslint process at a time). (2) Strict project-wide mutex: ONLY ONE heavy task (full `tests/index.js`, `benchmarks/lab/bench.js`, `tsc`, `standard`, `dist` build) may run at any moment — subagents MUST queue with Main Thread before running any heavy task (prefer Main Thread running serialized verification gates). (3) Zero lingering servers/watch/browsers; scale benchmarks down to small/lightweight parameters to keep RAM & CPU footprint minimal. | Yes (Synced via `send_message` to all 3 subagents @ 13:06) |
| 2026-11-27 13:16 | D-002 | Hour 1 Inspection & Hour 2 Focus | Strictly uphold 100% Yjs v1/v2 wire-format compatibility and CRDT algebraic invariants (commutativity / associativity / idempotency). In Hour 2, prioritize: (1) intensifying **10+ client disconnect/out-of-order + duplicate delivery + UndoManager interleaved with GC** fuzzing (within D-001 resource mutex & lightweight batches); and (2) quantifiable memory & throughput optimizations on **`YNode` / `StructStore` / `mergeUpdates`** hot paths, plus landing PR #1 (after red-team `readSafeAny` rework) and targeted bug-fix PRs. | Yes (Synced via `send_message` to all 3 subagents @ 13:16) |
| 2026-11-27 16:03 | D-003 | Anti-Slop Spot-Check & Hour 2 Re-Alignment (Post-429 Recovery) | (1) Present exact real diffs of top 2 core changes + matching security/convergence tests; (2) Have `reviewer-agent` complete PR #1 final review AND line-by-line audit targeting ≥3 deep CRDT/GC/Item/binary hazards (`BUG-1b` `UndoManager` `followRedone` split under-deletion, `BUG-2` `UndoManager` + `gc:true` `keep` clobber + `ContentType.gc` tombstone destruction, `BUG-11` `Item.mergeWith` doubly-linked list / `_searchMarker` `BIT4` corruption, plus `BUG-3`/`BUG-4`/`BUG-7` & PR #1 binary edge cases); (3) Lock minimal counterexample reproducer tests (`tests/lab/bug-reproducers.js`) and thoroughly fix them, passing red-team `APPROVE` before moving on; (4) Continue intensifying 10+ client out-of-order/duplicate/Undo+GC fuzzing and `YNode`/`StructStore`/`mergeUpdates` memory & throughput optimization under D-001 resource mutex & 100% v1/v2 wire compatibility. | Yes (Synced @ 16:03; Commit #1 `e6126fd` landed @ 16:17) |
| 2026-11-27 16:24 | D-004 | Director Guidance: Fast Atomic Commits, User-Value Priority & Full-Throttle Quality | (1) **Fast Atomic Commit Cadence**: Stop bundling large multi-bug PRs; Commit #1 (`e6126fd`) is already landed. Keep each PR/commit small, surgical, and reviewable (**1 real bug / 1 perf target per commit** + reproducer `FAIL → PASS`). `reviewer-agent` does deep line-by-line review but blocks ONLY on P0/P1 defects; P2 suggestions are logged as follow-ups and NEVER block merge. (2) **User-Value Priority Order**: ① Fix real convergence/data-corruption bugs first (`BUG-11` `_searchMarker`/`Item.mergeWith`, `BUG-1a/1b` `followRedone`, `BUG-2/5/6` GC+UndoManager tombstone safety, `BUG-13-STACK`, `BUG-3`/`BUG-4`/`BUG-7`/`ID-COPY-1`, plus any new fuzzer-caught bug like seed `20260202`); ② Immediately attack the **2 verified user-visible O(N²) cliffs**: `text_random_edit` (`20k = 21s`) and `ContentAny.mergeWith` `concat`, targeting **≥5x speedup** with **byte-for-byte identical v1/v2 binary wire output**; ③ Maintain 100% wire compat & zero new deps. (3) **Full-Throttle Depth**: Do NOT skimp on thinking/tokens/parallel archaeology/red-team depth/fuzz rounds — ONLY hard constraint remains **D-001** (at most 1 heavy process at a time, concurrency ≤ 2). | Yes (Synced via `send_message` to all 3 subagents @ 16:24) |
| 2026-11-27 16:54 | D-005 | Finish ALL Reproducible Core Bugs (1 Commit Each) Before Perf + Upstream v14-rc.30 Report | (1) **All Real Core Bugs First (1 Atomic Commit per Bug)**: Keep `wire-compat-oracle.js` ready for the perf phase later, and FIRST fix **every single remaining failing core bug in `tests/lab/bug-reproducers.js`** one atomic commit at a time (`FAIL → PASS` + deep `reviewer-agent` `APPROVE`): `BUG-DELTA-LEN1` (Commit #4) → `BUG-PENDING-STUCK` (Commit #5) → `TX-1`/`TX-2` (Commit #6) → `DOC-1`/`DOC-2` (Commit #7) → `R-1` (Commit #8) → `R-2` (Commit #9) → `META-1` (Commit #10), plus any newly reproduced P0/P1 core bugs (`TX-3`, `R-3`, `P-1`, `P-3`). ONLY AFTER all reproduced core bugs are fixed, return to the 2 headline O(N²) performance PRs (`text_random_edit` 20k=21s + `ContentAny.mergeWith`). (2) **Upstream Pre-GA Contribution (`UPSTREAM_REPORT.md`)**: Search upstream `github.com/yjs/yjs` Issues & PRs for every bug we found on `14.0.0-rc.30`; compile all unreported bugs with exact `file:line`, minimal reproducers, and fixes into root `UPSTREAM_REPORT.md`. (3) Keep `HOURLY_BRIEF.md` continuously accurate; go full-throttle on deep red-team review & fuzzing (respecting only D-001 host RAM mutex). | Yes (Synced via `send_message` to all 3 subagents @ 16:55) |

---

## D-006 (2026-11-27 17:25 +08:00) — Latest-`main` Upstream Audit + 10× Fuzz Scale-Up + Rich-Text Fuzzer
- **Source**: User Director Guidance (`17:24`).
- **Decisions**: Cross-check `UPSTREAM_REPORT.md` against latest `origin/main` (`15b0a62`) in 3 sections; 10× fuzz scale-up + new `richtext-fuzzer.js`; finish all core bugs before O(N²) perf.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-007 (2026-11-27 21:12 +08:00) — Push Every Commit to `github` + Rich-Text/Attribution Bugs First + Split Uncommitted Lab Diffs
- **Source**: User Director Guidance (`21:11`).
- **Decisions**: Push `git push github ai-lab/yjs-hardening` after every approved commit; split lab diffs cleanly; prioritize `BUG-ATTR-STALE-INSERT`, `BUG-RT-1`, `BUG-RT-3` + 10× rich-text fuzzer before remaining bugs & O(N²) perf.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-008 (2026-11-27 21:42 +08:00) — Rich-Text 10× Green Gate + Realistic 100-Page Long-Document Benchmark Before O(N²) Perf
- **Source**: User Director Guidance (`21:41`).
- **Decisions**: Run 10× `richtext-fuzzer.js` to 100% green, finish remaining bugs, then run realistic 100-page collaborative long-doc benchmark (`benchmarks/lab/longdoc-bench.js`) capturing V1/V2 wire size, encode, cold load, heap/RSS, and catch-up sync to guide O(N²) perf.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-009 (2026-11-27 22:12 +08:00) — 10× Rich-Text Verified, BUG-RT-2 Tracking, Long-Doc Pain-Point Scaling & Atomic #16–#20 Execution
- **Context**: `richtext-fuzzer.js` passed **40 / 40 (0 FAIL)** across 720 clients.
- **Decisions**: Keep `BUG-RT-2` (`#830`) unaltered due to proven `#828` commutativity break; execute Commits #16–#20 atomically and push each; escalate long-doc scale if neither O(N²) hurts at 100 pages.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-010 (2026-11-27 22:42 +08:00) — Dedicated Upstream Analysis Section for BUG-RT-2 (`#830`/`#828`), Complete #19–#20 & Run Long-Doc Benchmark
- **Decisions**: Add standalone technical Section 4 in `UPSTREAM_REPORT.md` proving why naive `#830` breaks 2-peer commutativity (`#828`) + native `testRepeatGenerateQuillChanges2Repeat` + safe alternatives; finish #19–#20 and run `longdoc-bench.js --scale realistic`.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-011 (2026-11-27 23:12 +08:00) — Merge #20 -> Run Realistic 100-Page Long-Doc Benchmark Immediately (Full V1+V2 Table) & Refresh HOURLY_BRIEF.md
- **Decisions**: Finish Commit #20 (`ids.js` -> 38/39 PASS), immediately publish full V1 + V2 realistic 100-page benchmark table into `HOURLY_BRIEF.md`, then optimize both O(N²) cliffs.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-012 (2026-11-28 03:13 +08:00) — `<= 5%` Perf Regression Gate, Per-Struct Cold-Load Heap Reduction (46 MB / 30×+ Inflation), & O(N²) Benchmarks in `UPSTREAM_REPORT.md`
- **Praise**: Long-doc realistic benchmark wins confirmed (`43×` faster build `19.9s -> 0.46s`, `25×` faster live random formatted edits & `-57%` heap, `20k` text edit `21s -> 0.36s`, `13/13` SHA-256 bit-identical).
- **Decisions**:
  1. Build fixed repeatable `<= 5%` performance & memory regression gate (`benchmarks/lab/perf-gate.js` + `perf-baseline.json`) using multi-run medians across V1/V2 encode, cold-load latency, and memory.
  2. Profile exact per-struct heap breakdown via real V8 heap snapshot (`benchmarks/lab/heap-profile.js`) and optimize the biggest contributors with 100% bit-identical V1/V2 wire format and zero new dependencies.
  3. Add both O(N²) fixes + benchmark tables to `UPSTREAM_REPORT.md`; push every approved commit to `github`.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-013 (2026-11-28 03:43 +08:00) — Director Check-In: Confirm `<= 5%` Median Perf Gate -> Exact V8 Heap Snapshot Breakdown -> Data-Driven Memory Optimization
- **Confirmed**: 10× soak green after Bugs #40 & #41 (`503cebe`, `f7268ac`); `UPSTREAM_REPORT.md` updated with #40/#41 minimal reproducers + Section 5 O(N²) benchmarks.
- **Exact Sequence Confirmed**:
  1. Lock repeatable `<= 5%` multi-run median regression gate (`benchmarks/lab/perf-gate.js` + `perf-baseline.json`) first.
  2. Capture artifact-free V8 heap snapshot breakdown (`benchmarks/lab/heap-profile.js`) splitting cold-load heap across `Item`, `ID`, `Content*`, arrays, strings, and DeleteSet before touching `src/` for memory optimization.
  3. Optimize highest-impact buckets based strictly on snapshot telemetry while keeping **100% bit-identical V1/V2 wire format (`13/13` SHA-256)** and pushing every approved commit to `github`.
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.

## D-014 (2026-11-28 04:43–05:13 +08:00) — CRDT Strictness Spot-Check (Forced >=3 Deep Hazard Audit) + Wire/CRDT Iron Rules + Strict GitHub Push Hygiene
- **Sources**: Director Check-Ins (`04:43` & `05:13` queued during API 400 outage).
- **Decisions**:
  1. **Immediate Core-Diff Transparency**: Present real diffs of the top 2 core kernel changes + their convergence/security tests, plus a concise ≤15-line sitrep (`git diff --stat`, native `353/353`, cumulative multi-client out-of-order fuzzer seeds, benchmark deltas).
  2. **Forced Red-Team >=3 Deep-Hazard Audit (`reviewer-agent`)**: Line-by-line adversarial re-audit of recent commits & core kernel (`Item` split/merge doubly-linked list boundary pointers, `GC` + `UndoManager` tombstone collection races, malformed V1/V2 `update` OOM/pinning/infinite-loop/DoS, and V1/V2 binary compatibility) with exact `file:line` citations.
  3. **Fix-First Discipline**: Before resuming the `StructStore`/`Item`/`ID` memory & throughput optimization wave (Commits #37/#38), write minimal `FAIL -> PASS` counterexample reproducers for every confirmed deep hazard, fix each atomically, re-pass `reviewer-agent` `APPROVE` + full gates (`<= 5%` perf gate + `13/13` SHA-256 + `353/353` native), and intensify 10+ client disconnect/out-of-order + duplicate replay + UndoManager+GC fuzzing.
  4. **Strict Git Remote Hygiene**: Push EVERY approved commit to `github` (`hezhaoqian1/yjs`, `git push github ai-lab/yjs-hardening`); NEVER force push, NEVER bypass repository git hooks, NEVER push anything to upstream `origin` (`yjs/yjs`).
- **Synced To**: `crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`.


## D-015 (2026-11-28 18:38 +08:00) — 15-Min Silent Heartbeat, Ephemeral `DeepCoder`/`DeepInvestigator`/`DiffReviewer` Workflow & Heap-Driven Memory Wave
- **Source**: User Director Guidance (`18:38`).
- **Decisions**:
  1. **15-Minute Silent Heartbeat**: Replaced old 5-min cron with 15-min daemon cron (`*/15 * * * *`). If nothing actionable exists on heartbeat wakeup, end turn immediately with ZERO tool calls and ZERO chat progress recaps. Update `HOURLY_BRIEF.md` ONLY on new commits, milestones, or new decisions.
  2. **Ephemeral Subagents (`Model: 'inherit'`)**: Persist all retired persistent subagent (`crdt-core-agent`, `crdt-fuzz-agent`, `reviewer-agent`) state into `MEMORY.md` and stop reusing them. Spawn fresh per-task subagents via `invoke_subagent` with `Model: 'inherit'` (`DeepCoder` for code, `DeepInvestigator` for read-only investigation, `DiffReviewer` read-only for mandatory pre-commit `VERDICT: APPROVE` audit); parallelize independent tasks while upholding `D-001`.
  3. **Memory Wave Execution**: Drive cold-load memory optimizations strictly from the V8 heap snapshot breakdown (`Item` 41.5%, `ID` 24.0%, strings, arrays, `ContentFormat` 99.94% duplicates), targeting ONLY the biggest buckets, keeping 100% bit-identical V1/V2 wire format (`13/13` SHA-256), passing `perf-gate.js` (`<= 5%`), and pushing every approved commit to `github` (`ai-lab/yjs-hardening`).

## D-016 (2026-11-28 19:00 +08:00) — Surgical `ContentFormat` Sharing First, Defer `Item` Structural Changes
- **Source**: User Director Guidance (`19:00`).
- **Decisions**:
  1. Isolate **`ContentFormat` sharing (bounded primitive flyweight)** + its mandatory safety prerequisites (`cleanupFormattingGap` `Map<string, Item>`, `createObfuscator` non-mutating replacement) as the **first standalone, lowest-risk commit** (`Commit #38`).
  2. Measure exact before/after cold-load memory (peak & retained heap against the 46MB/36MB/18MB baseline), confirm 100% bit-identical V1/V2 wire format (`13/13` SHA-256), pass `perf-gate.js` (`<= 5%`), pass fresh read-only `DiffReviewer` `APPROVE`, commit, push to `github`, and report exact numbers.
  3. Defer larger `Item` / `ID` / `StructStore` structural changes until after this commit is landed and reviewed.

## D-017 (2026-11-28 19:34 +08:00) — Low-Risk `StructStore` Shrink + V2 Buffer Non-Pinning Next; Hold `Item`/`ID` Until Real Data Proves Net Win
- **Source**: User Director Guidance (`19:34`).
- **Decisions**:
  1. Keep `HOURLY_BRIEF.md` updated with the exact drop from the 46MB cold-load baseline.
  2. Next commit (`Commit #39`): implement ONLY the low-risk **`StructStore` single-pass compaction & array shrink-to-fit** + **V1/V2 `UpdateDecoder` `Uint8Array` non-pinning (`buffer.copyUint8Array`)** + targeted regression tests; pass `<= 5%` regression gate, `13/13` SHA-256 wire identity, and read-only `DiffReviewer` `APPROVE`, then push to `github`.
  3. Keep `Item` / `ID` structural rewrites deferred; before ever touching `Item`/`ID`, verify real-world `uint53` clientID boxing behavior with empirical numbers and proceed ONLY if net savings are clearly worthwhile.

## D-018 (2026-11-28 20:41 +08:00) — Wrap Low-Risk Memory Wave; Hold `Item`/`ID` Pending Clear Real-World Proof; Clear Remaining Core Bug Reproducers & `UPSTREAM_REPORT.md` Gaps
- **Source**: User Director Guidance (`20:41`).
- **Decisions**:
  1. Low-risk memory wave (`#38` `ContentFormat` flyweight, `#39` V1/V2 `UpdateDecoder` `Uint8Array` non-pinning, `#40` `StructStore` single-pass compaction & shrink-to-fit) delivered solid verified wins (`~46 MB -> 20.7 MB`, V1/V2 peak `-22%/-24%`, retained `-7.4%/-9.1%`, 86 KB binary pinning `-> 16 B`, `13/13` SHA-256 bit-identical).
  2. Keep `Item` / `ID` structural rewrite deferred unless real-world `uint53` end-to-end measurement justifies the invasive ~18-file diff (already archived full empirical `Tagged`-warmup blueprint in `MEMORY.md`).
  3. Pivot back to clearing the **5 remaining confirmed P0/P1 core kernel bugs (#43–#47)** atomically (minimal `FAIL -> PASS` reproducer in `bug-reproducers.js` + surgical fix + `perf-gate` 13/13 + `DiffReviewer` `APPROVE`) and completing `UPSTREAM_REPORT.md` (adding Bug #42, Bugs #43–#47, and the verified low-risk memory/perf findings).

## D-019 (2026-11-28 21:11 +08:00) — Quality Spot-Check: Top-2 Real Diffs + Tests & Forced Strict Read-Team Audit (>=3 Real Issues Fix-First)
- **Source**: User Director Guidance (`21:11`).
- **Decisions**:
  1. Present real verbatim `git show` diffs and matching tests for the 2 most core recent changes (`f51ba9a` `ContentFormat` flyweight + `cleanupFormattingGap` `Item`-keying; `bdf5b65` `StructStore` `mergeStructsFrom` single-pass compaction + `readUpdateV2` empty-store fast path & cold-load shrink).
  2. Spawn a fresh read-only auditor (`DeepInvestigator`, `Model: 'inherit'`) to strictly re-audit recent commits (`73a4709..bdf5b65` + uncommitted `Renderer.js:230`) and surrounding CRDT/UndoManager/GC/Decoder/Renderer kernel, finding **>= 3 real, concrete, verifiable issues** (multi-peer divergence, post-undo inconsistency, binary wire/DoS, perf/memory regressions) with exact `file:line`.
  3. Hold new optimization features until every confirmed issue from the audit has a minimal `FAIL -> PASS` reproducer, surgical fix, full verification (`353/353`, `perf-gate` `13/13`, `wire-compat-oracle`), and fresh read-only `DiffReviewer` `VERDICT: APPROVE`.

## D-020 (2026-11-29 21:20 +08:00) — Heap-Snapshot Memory Wave (`HEAP-01..06`) Completed, `HEAP-04` Empirically Rejected, Audit R1–R3 Closed
- **Outcome**: Executed V8 heap-snapshot-driven memory queue in tight atomic commits (`50ba3e1..0b42741`) with `perf-gate` v2 (`<= 5%`), `13/13` wire SHA-256 bit-identity, and persistent read-only `DiffReviewer` (`7c5915c7`) + `StrictReadOnlyAuditor` (`987b5318`) sign-off.
- **Empirical Rejections / Lessons**:
  1. **`HEAP-04` (`Item.parentSub` → `BIT6`-gated `WeakMap`) REJECTED**: Saved `-0.52 MB` on rich-text docs, but caused `+141%` cold-load latency (`38.2 → 91.9 ms`), `+53%` write regression, and `+1.80 MB` retained heap regression (`13.25 → 15.05 MB`) on `YMap`-heavy (`map-50k`) workloads due to V8 `EphemeronHashTable` (~40 B/entry). Reverted cleanly; never ship workload-specific regressions.
  2. **`HEAP-05` (`readContentAny`/`readContentJSON` exact-sized arrays) LANDED (`4074fc4`)**: Eliminated V8's 17-slot (`152 B`) empty-array push growth slack — `-330 KB` on rich-text AND `-6.11 MB` (`-35.4%`) / `-22.4%` load time on `map-50k` cold load while keeping `len > 256` OOM protection.
  3. **`HEAP-06` (`ContentDeleted` `1..64` flyweights) LANDED (`0b42741`)**: Unconditional `Object.freeze` caused a V8 hidden-class deopt caught by `perf-gate` (`v2.coldLoadCpuMs 313 → 406 ms`); switching to dev-only `Object.freeze` + runtime cache write-guards in `ContentDeleted#splice`/`#mergeWith` recovered full speed (`-16.5%`) while eliminating all `7,169` retained `ContentDeleted` instances.
  4. **Audit Rounds 1–3 (`987b5318`)**: Verified all `HEAP-01..06` memory commits CLEAN; found & fixed 4 real P1/P2 kernel issues (`889b0cf`, `bebc191`, `9dccfac`, `c133f7e`, `e08cda1`).
- **Next**: Proceed to `AUDIT-08b` (`applyDeleteSet` $O(N)$ copy-on-split + worst-case $O(N \log N)$ `StructBTree` batch promotion & deferred `store.skips`).

## D-021 (2026-11-30 01:08 +08:00) — `AUDIT-08b` & `HEAP-07..09` Completed, Audit Round 4/4d CLEAN (100 Commits), Pivot to `src/utils/updates.js`
- **Outcome**:
  1. **Worst-Case DoS Hardening (`AUDIT-08b1` `a4537c9`, `AUDIT-08b2` `b985957`)**: Closed remaining $O(N^2)$ `structs.splice` DoS vectors in `applyDeleteSet` (42×–90× faster) and `StructStore` cold-load / Skip-fill / reverse-split via lazy batch `StructBTree` promotion and deferred linear `store.skips` rebuild. Both audited **CLEAN**.
  2. **Cold-Load Allocation Wave (`HEAP-07` `8079420`, `HEAP-08` `54781fe`, `HEAP-09` `8e05631`)**: Cut `v1/v2.coldLoadAlloc` from `57.52/51.94 MB` down to **`22.39/23.10 MB` (`-61.1% / -55.5%`)** — within `1.8×` of retained heap (`12.20/12.32 MB`) — while cutting `v1/v2.encodeCpuMs` by `-59.3% / -62.9%` and `v1/v2.coldLoadCpuMs` by `-61.1% / -33.3%`. All three audited **CLEAN**.
  3. **Audit Round 4 / 4b / 4c / 4d Closure (`1fb17e1`, `dc5d393`, `79bb83e`)**: Resolved all 5 P1 collaborative rich-text undo edge cases in `refreshRemoteDeletedClosers` / `recordRemoteDeletedClosers` with `BUG-COLLAB-02` `J9`–`J17` coverage (`68/69` reproducers green; only deferred `BUG-RT-2`). `StrictReadOnlyAuditor` (`987b5318`) issued **`AUDIT VERDICT: CLEAN`** across the entire `0b42741..79bb83e` wave.
  4. **Rule Adopted**: Always inspect `bug-reproducers.js --report` `Summary:` counts explicitly (since `--report` exits 0); never preallocate `StructStore.clients` with `new Array(N)` (creates V8 `HOLEY_ELEMENTS` and breaks `structs.length` during `integrateStructs`).
- **Next Priority Track**: Cold-load retained heap and transient allocations are at their practical floor. Empirical full-doc timing (`112.8p`) shows the next largest user-perceptible CPU + memory bottleneck is **`src/utils/updates.js`** (`mergeUpdates`/`mergeUpdatesV2`, `diffUpdate`/`diffUpdateV2`, `convertUpdateFormatV1ToV2`/`V2ToV1`: `26.8–46.9 ms` & `5.4–10.1 MB/iter`), plus server/sync compaction across `K = 500..2,000` incremental updates. Profile `updates.js` first and execute strictly one verified atomic optimization per round.

## D-022 (2026-11-30 07:02 +08:00) — `UPDATES-01..04`, `PERF-SEARCHMARKER`, `HEAP-10..11` Physical Retained-Heap Floor Reached, Audit R5–R7 CLEAN (115 Commits)
- **Outcome**:
  1. **Audit Rounds 5, 6, 6b, 6c, 7 Closure (`9f6af1f`, `55fab57`, `c5eadcd`, `78353da`, `42f46e1`)**: Closed all P0/P1 findings across `StructStore.add`/`StructBTree.add` split-Skip overlap, `DiffRenderer.collectSuggestedChanges`/`rejectChanges` live/baseline format sync & multi-hop `.redone` delete pairing, `UndoManager` same-`StackItem` opener barrier, and `cleanupTransactions` $O(N^2)$ `mergeStructs` splice storm. `StrictReadOnlyAuditor` (`987b5318`) issued **`AUDIT VERDICT: CLEAN`** through `42bdc12`.
  2. **`updates.js` & `ynode.js` Algorithmic + Codec Wave (`UPDATES-01..04`, `PERF-SEARCHMARKER`)**:
     - `bd636ca`: K-way min-heap `mergeUpdates`/`mergeUpdatesV2` ($O(K^2) \to O(K \log K)$).
     - `7d53bf0`: Single-pass two-pointer `BlockSet.exclude` ($O(N^2) \to O(N)$).
     - `179fe59`: Removed obsolete `findMarker` walk-left loop (`YArray.push` in `transact` **97×**, `YArray<Y.Node>` / formatted `YText` **~20×**).
     - `d97b1d3`: Replaced `LazyStructReader` generator with explicit state machine (**-20% to -46%** across all 12 codec ops).
     - `d5508b9`: Zero-`Item` metadata fast scan for `encodeStateVectorFromUpdate` & `createContentIdsFromUpdate` (**4.9×–5.4×** faster vs baseline).
  3. **Physical Retained-Heap Floor & V1 Decode Alloc Wave (`HEAP-10` `2cc06d9`, `HEAP-11` `42bdc12`)**:
     - Inlining `ContentString` as raw `string` in `Item._content` (`HEAP-10`, single monomorphic 13-slot `128.00 B/Item` hidden class via `_warmItemMap`) cut retained heap by **`-1.15 / -1.16 MB`** down to **`10.98 / 11.15 MB`** (**`-36.2% / -38.1%`** vs original `17.22 / 18.02 MB`), reaching the true V8 64-bit physical floor without breaking public APIs.
     - `UpdateDecoderV1` zero-alloc JSON primitive/ASCII fast path + 64-slot direct-mapped ASCII key cache (`HEAP-11`) pushed `v1.coldLoadAlloc` below 20 MB (**`19.98 MB`**, `-65.3%` vs v2 baseline) and `v1.coldLoadCpuMs` to **`219 ms`** (`-39.2%`).
- **Next Priority Track**:
  1. Close the **V2 cold-load gap vs V1** (`265 ms` / `21.80 MB` vs `219 ms` / `19.98 MB`) in `UpdateDecoderV2` / V2 string & JSON decoding.
  2. Eliminate post-`HEAP-10` transient `ContentString` allocations in `UndoManager.js` & `Renderer.js` linked-list walks (Audit R7 P2 finding).
  3. Optimize remaining `updates.js` (`diffUpdate`, `convertUpdateFormatV1ToV2`/`V2ToV1`, `LazyStructWriter`) and `UpdateEncoder.js` hot paths, keeping commits tight (2–3 files each).

## D-023 (2026-11-30 13:26 +08:00) — Quality-First Retrospective Audit & Audit R8–R10b CLEAN, 100% `overlong-varUint` Hardening Sweep (134 Commits), Resume V8 Heap Big-Bucket Queue (`HEAP-18..21`)
- **Outcome**:
  1. **Codec, Transcoder & Alloc Wave (`d1e3b69..2c216cf`)**: Landed `HEAP-12..17`, `ENC-01`, `UPDATES-05..08`, `BUG-WRITE-SURROGATE-SLICE`, and Audit R8 fix (`1e17b69`). Closed V2 cold-load alloc gap (`21.80 → 20.62 MB`, `-60.3%` vs baseline), cut `v1/v2.encodeCpuMs` by `-55%..-68%`, added zero-`Item` streaming `diffUpdate(V2)` and V1↔V2 `convertUpdateFormat` (200k RLE peak heap `16–33 MB → <0.9 MB`), and eliminated transient `ContentString` / map-delta / formatting-gap wrappers.
  2. **Audit R10 `overlong-varUint` Root Cause & 100% `src/` Sweep (`f3d6257..5f15edc`)**:
     - Root cause: `lib0/decoding.js` `readVarUint`/`readVarInt` overflow `mult` to `+Infinity` on 148-byte `[147×0x80, 0x00]` inputs, producing `0 * Infinity = NaN`; `lib0` `subarray` then checks `begin + len > arr.length` (`false` on `NaN`), returning `Uint8Array(0)` and poisoning `decoder.pos = NaN`, causing corrupt `GC(0)`/`Skip(0)` wire output, infinite RLE runs, and a 154-byte `diffUpdateV2` infinite-loop CPU DoS.
     - Fixed systematically across 5 atomic 2–3 file commits (`updates.js`, `UpdateDecoder.js`, `BlockSet.js` + `encoding.js`, `ids.js`, `ID.js` + `RelativePosition.js`) with `FAIL -> PASS` reproducers (`83/84` passing; only deferred `BUG-RT-2`). **Zero** raw `decoding.readVarUint`/`readVarInt`/`readVarUint8Array`/`readVarString` calls remain in `src/`.
  3. **Dual Read-Only Quality Sign-Off**: Both `StrictReadOnlyAuditor` (`987b5318`, Audit R10b over `2c216cf..5f15edc`) and an independent `StrictQualityAuditor` (`c9ee4e87`, retrospective 4-class audit over `d1e3b69..HEAD` covering multi-peer convergence, undo/redo consistency, V1/V2 wire parity, and perf/memory) confirmed all perf/memory/wire commits **CLEAN** (with `BUG-RT-2` remaining explicitly deferred to preserve 100% upstream wire parity).
- **Next Priority Track**: Execute the V8-heap-snapshot-backed big-bucket queue (`HEAP-18` `UpdateEncoderV2.toUint8Array()` single-buffer assembly → `HEAP-19` `BlockSet.refs` / redundant `StructStore` `.slice()` → `HEAP-20` `IdRanges.getIds()` & lazy `Transaction` containers → `HEAP-21` lazy `YNode` handler/marker slots), strictly 2–3 files per commit and every code commit gated by 8-step tests + `DiffReviewer` `APPROVE` + quiet `perf-gate` `<= 5%`.

## D-024 (2026-11-30 14:20 +08:00) — Heap Big-Bucket Wave (`HEAP-18..21`) Completed, V8 `PACKED_ELEMENTS` Pre-Sizing Lesson, Audit R11 CLEAN (140 Commits)
- **Outcome**:
  1. **Completed Entire Big-Bucket Queue (`c76b9ea..cb3e6eb`, 5 atomic 2–3 file commits)**:
     - `HEAP-18` (`c76b9ea`): `UpdateEncoderV2.toUint8Array()` single-buffer zero-copy assembly (`v2.encodeCpuMs` down to **`17.50 ms`**, `-66.9%`).
     - `HEAP-18b` (`acdcbb8`): direct `writeDeleteSetFromStructStore` bypassing `doc.store.ds` getter's throwaway `IdSet` + thousands of `IdRange`s, plus `sorted = true` on StructStore/`_diffSet` `IdSet`s and single-alloc `IdRanges.getIds()` merging (`v1.encodeCpuMs` **`11.75 ms`**, `-72.7%`).
     - `HEAP-21` (`54dfcbe`): lazy `YNode._eH`/`_dEH` + shared frozen `EMPTY_SEARCH_MARKERS` sentinel (`~1.9–2.2 MB` retained heap saved per 10k tree nodes).
     - `HEAP-20` (`587f1e8`): lazy `Transaction` containers (`deleteSet`, `cleanUps`, `changedParentTypes`, `meta`, `subdocsAdded/Removed/Loaded`) + zero-alloc empty-DS `writeUpdateMessageFromTransaction`.
     - `HEAP-19` (`cb3e6eb`): `PACKED_ELEMENTS` (`new Array(n).fill(null)`) pre-sizing in `readBlockSet` & `concatDisjointRuns` (`v1/v2.coldLoadAlloc` down to **`18.24 / 19.08 MB`** / `-68.3% / -63.3%`, `v1/v2.coldLoadCpuMs` **`171 / 172 ms`** / `-52.5% / -54.1%` — V2 cold load now matches V1!).
     - `HEAP-22` (`8fab902`): shared read-only `EMPTY_YMAP` sentinel (`Item.js`, `ynode.js`) with dev-only write guards and pristine prod `Map` V8 hidden class, plus `ContentType.gc` reset to `EMPTY_YMAP` and `hasProtectedDescendant` `size > 0` guard. Together with `HEAP-21`, 10,000 ProseMirror-like `Y.Node('p')` nodes V2 cold-load in **`22.0 ms`** at **`6.91 MB`** (`724 B/node`, ~33% tree retained-heap reduction).
  2. **Key V8 Engineering Lesson (`HEAP-19`)**: Bare `new Array(n)` starts as `HOLEY_SMI_ELEMENTS` and transitions to `HOLEY_ELEMENTS`, creating ElementsKind polymorphism against small `[]` (`PACKED_ELEMENTS`) clients and regressing `v2.coldLoadCpuMs` to `360–406 ms` (`perf-gate` caught `+8.27% FAIL`). Replacing `new Array(n)` with `new Array(n).fill(null)` produces monomorphic `PACKED_ELEMENTS` matching `[]` + sequential `refs[j] = block` (`--allow-natives-syntax` verified), recovering **`172 ms`** (`-54.1%`) while keeping the full **`-1.6 MB`** cold-load allocation win.
  3. **Audit R11–R12 CLEAN (`987b5318`) & Fresh V8 Heap Snapshot (`heap-profile.js` at `cb3e6eb`)**: Confirmed all 6 commits (`c76b9ea..8fab902`) **CLEAN** across all 4 risk classes; retained heap at **`10.96 MB`** (`167 B/struct`, `15.11 MB` pre-GC peak, `104.9 MB` RSS, `0` `ID` / `0` `ContentString` / `0` `ContentDeleted`).
- **Next Priority Track**: V8 heap-snapshot big-bucket queue (`HEAP-01..22`) is 100% cleared. Profile live editing / `toDelta` / `applyDelta` / `diffDocsToDelta` / `UndoManager` / `RelativePosition` end-to-end workloads to identify the next genuine user-perceptible bottleneck before making changes.

## D-025 (2026-11-30 17:55 +08:00) — End-to-End User-Experience Performance Wave (`LIVE-DELTA-1`, `RELPOS`, `FAST-EDIT-1`, `FAST-READ`, `FAST-TX`, `V2-MERGE-1`) Completed, Audit R13–R14b CLEAN (152 Commits)
- **Outcome**:
  1. **Six Profile-Driven User-Perceptible Optimizations (`b4f78f4..9ec4d4c`)**:
     - `LIVE-DELTA-1` (`b4f78f4`): zero-alloc `YEvent.deletes`/`getDelta()`, `itemCoverage` single-client bounds, `pendingRetain` coalescing, `changedFormatsCount` & `canEarlyExit` in `YNode.toDelta` (`text_random_rich_3k` **`1747 → 377 ms` / `4.6×`**, `toDelta`/`toDeltaDeep` **`2.5×–2.75×`**).
     - `RELPOS` (`9e07183` + Audit R13 fix `cad9ad0`): `ArraySearchMarker` + bidirectional walk in `RelativePosition` (**`70×`** create, **`28×–30×`** resolve), hardened with up-front single-pass formatted `_findMarker`, `hitLeft`/`>= L/80` gating, `_seedSearchMarker` spacing guard + LRU eviction, and `_refreshMarker` timestamp refresh.
     - `FAST-EDIT-1` (`cc81c2c`): direct zero-Delta `YNode.insert`/`format`/`delete`, lazy `negatedFormats`, single-pass `insertContentHelper`, and unformatted `deleteText` (`text_random_edit_3k` allocs **`-73%..-88%`**).
     - `FAST-READ` (`506f46d`): direct linked-list `YNode.toString` (**`14.1×`**, **`-93.9%`** allocs) and unformatted `YNode.toArray`.
     - `FAST-TX` (`b93763a` + Audit R14 fix `0e24bb4`): guarded `doc.emit` lifecycle checks (`doc._observers.size > 0 && .has(...)`), zero-`YEvent` unobserved `cleanupTransactions` with lazy on-demand `get changedParentTypes()` for `'update'`/`'updateV2'`/`'subdocs'` listeners (`text_seq_insert_25k` **`153.47 → 30.09–33.40 ms` / `4.6×–5.1×`**, `~1.8 KB/key`; `perf-gate buildMs` **`1109 → 283 ms` / `3.9×`**).
     - `V2-MERGE-1` (`9ec4d4c`): `EMPTY_UINT8ARRAY`, `readSubStream` using `arr.subarray(...)` (avoiding V8 on-heap TypedArray `.buffer` off-heap promotion!), `readFastStringDecoder`, streaming `resetUpdateDecoderV1`/`V2` reuse in `mergeUpdatesV2`, and empty/single-DS fast paths (`merge_updates_v2_3k` **`17.39–20.68 ms / 11.03 MB → 11.43 ms / 5.55 MB`**, **`-49.7%`** allocs, GC `8.9% → 1.9%`).
  2. **Adversarial Dual-Auditor Closure (Audit Rounds 13, 14, 14b)**:
     - Two independent read-only auditors (`987b5318` + `c9ee4e87`) caught 7 real edge-case bugs across `a8f6b1f..9ec4d4c`: 2× P1 `RELPOS` marker-seeding perf regressions (`cad9ad0`), 2× P1 + 2× P2 prototype-named (`toString`/`constructor`/`valueOf`/`hasOwnProperty`) & `__proto__` format-key bugs across `formatText`/`insertContent`/`minimizeFormatChanges`/`toDelta`/`DiffRenderer`/`applyDelta` (`569ac16`, `0e24bb4`), and 1× P1 empty `tr.changedParentTypes` in `'update'`/`'updateV2'`/`'subdocs'` listeners (`0e24bb4`).
     - Every finding received a deterministic `FAIL -> PASS` reproducer (`9ae.5`/`9ae.6`, `9ad.5(A–D)`, `9ah.6`), full 8-step verification, `DiffReviewer` `APPROVE`, and quiet `perf-gate` `13/13 PASS`. `StrictQualityAuditor` (`c9ee4e87`) issued **`AUDIT VERDICT: CLEAN`** across the entire `a8f6b1f..0e24bb4` wave.
  3. **Key V8 Engineering Lessons**:
     - `new Uint8Array(arr.buffer, arr.byteOffset + off, len)` forces V8 to materialize an off-heap `JSArrayBuffer` + `ArrayBufferExtension` on every small (`<= 64 B`) on-heap `Uint8Array`, causing major GC tail-latency spikes; `arr.subarray(off, off + len)` avoids promotion (`2.4×` faster median, `6.2×` lower max latency).
     - `Object.assign({}, src)` invokes `Object.prototype.__proto__` when `src` carries an own enumerable `'__proto__'`, and `lib0/delta`'s `mergeShallow` uses `r[k] = v` on `{}` — routing format-object writes/clones through `setOwnProp`/`cloneFormatObj` and passing `invFormat` via `f.useFormats(...)` avoids `[[Prototype]]` mutation inside Yjs.
- **Next Priority Track (`LIVE-DELTA-2`)**: V8 CPU & sampling-heap profiles pinpoint **`YNode.prototype.toDelta`** as the #1 remaining live-editing bottleneck (`63.4%` CPU in `text_random_rich_3k (fmt+obs+delta)` at `377 ms`, and `22.7%` / `1,167 B/key` in observed typing): (a) skip the leading `0..pos` scan on change renders by jumping to the leftmost `ArraySearchMarker` strictly before `itemsToRender`, and (b) add a lightweight unformatted `renderer === null` change/full-render path avoiding the 5 format tracking objects + closures.

## D-026 (2026-11-30 21:16 +08:00) — `LIVE-DELTA-2a/2b` Landed & Deep Red-Team Audit Round 15 CLEAN (155 Commits)
- **Outcome**:
  1. **`LIVE-DELTA-2a` (`e648386`) & `LIVE-DELTA-2b` (`ea6f561`)**:
     - Added bounded `findChangeRenderStart` (`<= 4` clients, `<= 32` structs, `<= 512` walk-left steps) to compute exact `localIds` (skipping list walks when `localIds === 0`) and jump directly to the leftmost valid `ArraySearchMarker` `sm.p` with seeded `currentFormats`/`previousFormats` (`text_random_rich_3k (fmt+obs+delta)` **`376.97 → 46.66–48.43 ms`**, **`7.8×–8.1×`** faster; **`36×–37×`** faster than original `1,747 ms`).
     - Extracted `renderFormattedChildren` out of `YNode.prototype.toDelta` and added zero-closure, zero-format-object `renderUnformattedChildren` (`renderer === null && !_hasFormatting && !retainInserts`), closure-free single-client `findChangeRenderStart`, zero-alloc synchronous `hasModifiedChildNode`/`_captureFirstClient`/`_accumulateClientIds` helpers, and `renderer !== null`-gated `processContent`/`cs`/attribution maps.
     - **Key V8 Lesson**: Leaving inner closures inside an untaken `else` branch of `YNode.prototype.toDelta` still forces V8 to allocate a `264 B` `FunctionContext` + `BlockContext` at function prologue (`31` captured slots) before returning from the fast path. Extracting `renderFormattedChildren` eliminated `toDelta`'s self-allocation completely (**`1,167 → 0 B/key`**, total observed 25k typing alloc **`122.55 → 73.56 MB` / `-40.0%`**, `text_seq_insert_25k (obs+delta)` **`81.54 → 52.73 ms` / `1.55×`**, `toDeltaDeep (2000-p)` **`9.99 → 4.24 ms` / `2.36×`**).
  2. **Deep Red-Team Audit Round 15 (`c9ee4e87`) — `AUDIT VERDICT: CLEAN`**:
     - Audited both Tier 1 (`e648386` `LIVE-DELTA-2a` + `ea6f561` `LIVE-DELTA-2b`) and Tier 2 cross-commit interactions across the entire recent wave (`8fab902..ea6f561`: `EMPTY_YMAP`, `LIVE-DELTA-1`, `RELPOS`, `FAST-EDIT-1`, `FAST-READ`, `FAST-TX`, `V2-MERGE-1`, R13/R14 fixes) across all 4 mandatory dimensions: (1) multi-peer convergence & CRDT/delta/marker consistency, (2) Undo/Redo post-state consistency, (3) V1/V2 wire format parity & malformed-input safety, and (4) performance/memory/exception safety. Zero triggerable `P0`/`P1`/`P2` issues found; all 7 module-level scratch slots verified non-reentrant and zero-pinning.
- **Status**: Paused new optimizations per user directive after landing audited `ea6f561` + docs refresh (`116` local commits awaiting Windows GCM re-auth for `github` push).
