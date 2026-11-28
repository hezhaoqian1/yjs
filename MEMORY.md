# Yjs Hardening Lab — Persistent Memory & Workflow State

- **Last Updated**: 2026-11-28 21:24 (+08:00)
- **Branch**: `ai-lab/yjs-hardening` (base `15b0a62` = live `origin/main` `14.0.0-rc.30`)
- **HEAD**: `cbab239` (`41` atomic commits merged on `ai-lab/yjs-hardening`, all red-team `APPROVE`; `39` pushed to `github` through `4b28c49`, #40 `bdf5b65` & #41 `cbab239` awaiting GitHub GCM re-auth to push)
- **Remotes**: Push ONLY to `github` (`https://github.com/hezhaoqian1/yjs.git`); NEVER push to `origin` (`https://github.com/yjs/yjs.git`); NEVER force-push or bypass git hooks.

## 1. Active Execution Workflow (`D-015`, `D-016`)
- **Heartbeat**: 15-minute daemon cron (`*/15 * * * *`, task `task-2332`). On heartbeat wakeup with nothing actionable to do, emit minimal quiet marker with ZERO tool calls and ZERO progress recap. Only update `HOURLY_BRIEF.md` on new commits, milestones, or decisions.
- **Ephemeral Subagents (`Model: 'inherit'`)**: Spawn fresh per-task subagents via `invoke_subagent` and let them end upon completion (parallelize independent tasks freely):
  - `DeepCoder`: Code implementation (writes `src/`, `tests/lab/`, `benchmarks/lab/`; NEVER commits/pushes; NEVER runs heavy suites locally per `D-001`).
  - `DeepInvestigator`: Read-only deep analysis, profiling investigation, call-site audits.
  - `DiffReviewer`: Read-only pre-commit red-team diff auditor (`VERDICT: APPROVE` required before every `git commit` + `git push github ai-lab/yjs-hardening`).
- **Resource Mutex (`D-001`)**: Strictly ONE heavy process (`tests/index.js`, `tsc`, `standard`, `dpdm`, fuzzers, benchmarks, `perf-gate.js`, `heap-profile.js`, `dist`) at any time; concurrency `<= 2`; coordinator executes serialized verification gates.
- **Env Gotcha**: Clear `$env:NODE_ENV` before running `wire-compat-oracle.js` / benchmarks (`NODE_ENV=development` enables `lib0/delta` `deepFreeze` which throws on `Uint8Array` elements).

## 2. Retired Persistent Subagents (DO NOT Reuse per `D-015`)
- Legacy persistent subagents (`crdt-core-agent` `2014d529...`, `crdt-fuzz-agent` `56537033...`, `reviewer-agent` `e248cbcd...`) are permanently retired.

## 3. Memory Optimization Wave Progress & Verified Blueprints

### Landed — Commit #38 (`f51ba9a`, `D-016`): `ContentFormat` Bounded Primitive Flyweight
- `createContentFormat(key, value)` in `src/structs/Item.js` (512-entry cap, `<= 64`-char flat-copied strings via `copyShortString` preventing V2 `SlicedString` pinning, finite non-`-0` numbers, `null`, booleans, `Object.freeze`, `copy()` fast-path).
- Safety prerequisites: `cleanupFormattingGap` `Map<string, Item>` lazy init (`src/utils/transaction-helpers.js`), `createObfuscator` fresh `new ContentFormat(...)` (`src/utils/updates.js`), Suite 5 tests (`tests/lab/wire-compat-oracle.js`).
- **Measured on `112.8p` doc (`perf-gate.js` med-5, `13/13 PASS`, `13/13` SHA-256 bit-identical)**:
  - `ContentFormat` objects: `20,794 -> 2,861` (`-86.2%`, `-700.5 KB`; remaining `2,861` are mutable object `{ href, target }` links)
  - V1 `(string)` retained: `67,390 -> 49,459` (`-410 KB` duplicate format keys eliminated)
  - V1 peak heap: `36.47 -> 28.42 MB` (`-22.06%`) | V1 retained: `17.22 -> 16.14 MB` (`-6.28%`)
  - V2 peak heap: `30.48 -> 22.38 MB` (`-26.57%`) | V2 retained: `18.02 -> 16.57 MB` (`-8.08%`)
  - V1/V2 cold-load CPU: `485 -> 406 ms` (`-16.3%`) / `547 -> 328 ms` (`-40.0%`)

### Landed — Commit #39 (`4b28c49`, `D-017`): V1/V2 `UpdateDecoder` `Uint8Array` Non-Pinning
- Wrapped `decoding.readVarUint8Array(...)` with `buffer.copyUint8Array(...)` in `_readSafeAny` case `116` and `UpdateDecoderV2.readBuf()` (`src/utils/UpdateDecoder.js`) + Suite 6 (`tests/lab/wire-compat-oracle.js`).
- 16B `Uint8Array` inside ~86 KB transport update drops retained `ArrayBuffer` `~86 KB -> 16 B` (`-99.98%`); zero aliasing on caller buffer reuse; `perf-gate` 13/13 PASS.

### Landed — Commit #40 (`bdf5b65`, `D-017`): `StructStore` Single-Pass Compaction & Shrink-to-Fit
- Exported single-pass O(N) `mergeStructsFrom` (`src/utils/transaction-helpers.js`), wired into `cleanupTransactions` (`src/utils/Transaction.js`), added `>=25%` shrink in `tryMerge`, added empty-store fast path & post-transact cold-load `>=64` array shrink (`ydoc._transaction === null && ydoc._transactionCleanups.length === 0`) in `readUpdateV2` (`src/utils/encoding.js`) + Suite 7 (`tests/lab/wire-compat-oracle.js`).
- V8 `(array)` dropped `1.23/1.29 MB -> 1.04/1.04 MB` (`-190/-250 KB`); `perf-gate` V1 retained `15.96 MB (-7.36%)`, V2 retained `16.39 MB (-9.08%)`, V1/V2 peak `28.50/23.03 MB (-21.85%/-24.47%)`; `longdoc-bench` V1 `heapDelta` `~46 MB -> 20.69 MB`.

### Remaining Retained Heap Breakdown at `bdf5b65` (`16.44 MB` V1 / `16.74 MB` V2 snapshot diff)
1. **`Item`**: `68,833` × `112 B` = **`7.35 MB` (`44.7%`)**
2. **`ID`**: `111,615` × `40 B` = **`4.26 MB` (`25.9%`)** — **`Item + ID` = `11.61 MB` (`70.6%` of ALL retained memory!)**
3. **`(string)` + V2 `(sliced string)`**: `1.39 MB` V1 / `1.79 MB` V2 (`8.5%–10.6%`; investigating V2 `readString` `SlicedString` pinning `+400 KB` / multi-MB post-delete leak!)
4. **`ContentString`**: `38,095` × `32 B` = `1.16 MB` (`7.1%`)
5. **`(array)`**: `2,798` = `1.04 MB` (`6.3%`, near floor)
6. **`Object` + `PropertyArray` / `ContentDeleted` / `ContentFormat` (link objects) / `ContentAny`**: remaining `~7.5%`.

### Queued Follow-Up A — Verified High-Impact Non-`Item`/`ID` Memory & Cold-Load Findings (`DeepInvestigator`, Node v24.19.0)
1. **V2 `UpdateDecoderV2.readString()` `SlicedString` Non-Pinning (`src/utils/UpdateDecoder.js:379-389`, Very Low Risk, ~25 LOC)**:
   - `strDec.str` is `356,884` chars (`348.5 KB`) on 112.8p; `7,977` `len >= 13` slices pin all `348.5 KB` forever (incl. `232 KB` already copied into `<13`-char strings!). Above `1 MiB`, Node `TextDecoder` allocates off-heap `external` string (invisible to `heapUsed`!). Even a single char `> 0xFF` (em-dash/CJK/emoji) doubles `strDec.str` to `TWO_BYTE` (`4.0 MB` pinned for 2MB doc, even after 100% text deletion via `>=13`-char `doc.share` key!).
   - **Optimal fix (`A-Packed`)**: keep `len < 13 || (spos === 0 && end === str.length)` on `str.slice`; for `len >= 13` use lazy `PACKED_SMI_ELEMENTS` fixed-length array pool (`13..64`, `<=16 KB` static; NEVER `new Array(len)` or `.length=` which deopt to `HOLEY_SMI_ELEMENTS` 2.2× slower!) + `1024`-slot packed chunk array + `String.fromCharCode.apply`.
   - **Measured**: `-346 KB` retained on 112.8p (`16.34 -> 16.01 MB`, matching V1!), `-2.7%` CPU, `0` `SlicedString`s; on 2MB Unicode/CJK doc **`4.00 MB -> 2.06 MB (-48.7%)` on load and `4.00 MB -> 89 KB (-97.8%)` after delete**!
2. **Third Hidden O(N²) Cliff — `integrateStructs` Cold-Load `Skip`-Splice Storm (`encoding.js:90-256`, `StructStore.js:32-57`, `ids.js:189,476`)**:
   - **80% (~225ms) of cold-load time** & **`~22–24 MB` transient churn** on 112.8p comes from DFS jumping across clients -> inserting `Skip`s -> **`57,098` `structs.splice()` calls moving `151,688,291` elements** + **`2,675` `Array.sort()` calls (`360,887` elems, `~4.7 MB`)** on `store.skips`!
   - *(Note: `Item.integrate` conflict `Set`s allocated only `2` `Set`s total on 112.8p cold load — empirically refuted, DO NOT pool!)*
   - Also low-risk bonus: `cleanupYTextFormatting` redundant `Map` copies (`~10.6 MB` nursery churn), `ContentDeleted` flyweight (`224 KB`, 100% `len ∈ 1..20`), `getMissing` duplicate `ID` (`1.39 MB` churn at `encoding.js:749`).

### Queued Follow-Up B (Deferred per `D-016` Until Approved) — Zero-ID Inline Primitives on `AbstractStruct`/`Item` + `BIT5` `redone` `WeakMap`
Complete empirically-verified blueprint (from `DeepInvestigator` on Node `v24.19.0 win32-x64`):
- **`Item.info` bits**: `BIT5` (`HAS_REDONE`), `BIT7` (`HAS_RIGHT_ORIGIN`), `BIT8` (`HAS_ORIGIN`) are 100% FREE across `src/`/`tests/`/`benchmarks/`; `BIT6` remains free.
- **Exact Mutations**: Only 3 sites in repo mutate `.id.clock += offset` (`Item.js:187`, `GC.js:34`, `Skip.js:36`); ZERO `ID` reference-equality checks in `src/`/`tests/`; only `benchmarks/lab/heap-profile.js:307-350` needs updating to read raw fields.
- **CRITICAL V8 DISCOVERY (`Representation::Double` `HeapNumber` Trap on Real `uint53` Client IDs)**:
  - Yjs v14 `generateNewClientId = random.uint53`, so `99.999976%` of real client IDs exceed 32-bit Smi (`> 2^31 - 1`).
  - On Node v24 x64 (no in-object unboxed doubles), a single `> 2^31 - 1` transitions a numeric slot to `Representation::Double`, allocating **3 × 16 B mutable `HeapNumber` boxes per `Item` (`176.1 B/Item`, `+3.15 MB` wasted even for Smi `0`!)**.
  - **4-Part Zero-Leak Protocol (verified `128.0 B/Item`, `48.0 B/GC`, `48.0 B/Skip`, `21` delta `HeapNumber`s = `336 B` across `70,833` structs, `18%` faster construction)**:
    1. Module-load **8-iteration** `Tagged` warmup (`client = null` on throwaway `Item`/`GC`/`Skip`/`ID`; V8 slack tracking finishes on 8th iter).
    2. `Doc.js:59`: `/** @type {number} */ this.clientID = /** @type {any} */ (null); this.clientID = generateNewClientId()` (explicit `@type {number}` preserves `Doc.d.ts`!).
    3. Lazy local `clientCache` (`let clientCache = null`) in `readBlockSet` (`BlockSet.js`) and `lazyStructReaderGenerator` (`updates.js`) — mandatory for BOTH V1 AND V2 (verified `lib0` `UintOptRleDecoder` also allocates fresh `HeapNumber` per `d.read()` on `uint53`!).
    4. Store canonicalization in `StructStore.add` (`struct._client = structs[0]._client` when `> 0x7fffffff`) and `getMissing` (`_originClient`/`_rightOriginClient` from `left._client`/`right._client`).
  - **Raw factories (NO `_rawItem` scratchpad!)**: Share ONE `ID` instance `_rawStructId = createID(0, 0)` across `createGCRaw`/`createSkipRaw`/`createItemRaw` and post-assign `_origin*`/`_rightOrigin*` only when present (`%HaveSameMap === true`, 100% monomorphic `AbstractStruct.constructor`, avoids `_rawItem` polymorphic/high-clock poisoning & ScriptContext `MutableHeapNumber` traps).
  - **Edge-case catches**: `Item.integrate(offset > 0)` sets `_originClient = this._client; _originClock = this._clock - 1; info |= BIT8` (exact even if `left` is an unsplit `GC`!); `Item.mergeWith` checks `this.constructor === right.constructor` FIRST; `heap-profile.js:399` must track `storedStructIds` via `hasOwnProperty(s, 'id')`; test warming `_clock` to `Tagged` vs `Smi` against `perf-gate` (high-clock poisoning protection).
  - **KEEP `this.parentSub` as direct own slot** (never `WeakMap`).
  - **Measured Net Savings**: **`-3.21 MB` on Smi benchmark** (`11.61 -> 8.40 MB`, `-111,615` live nodes) and **`-4.91 MB` (`-36.9%` on `Item+ID`) on real `uint53` docs**!

### D-019 Strict Red-Team Audit Findings (`b89839c9` L0+L1 Complete — 11 Real Executed Bugs Ranked P0 -> P1)
- Verified `bdf5b65` (`StructStore` shrink) & `f51ba9a` (`ContentFormat` flyweight) themselves have ZERO correctness/convergence bugs; disproved `BlockSet.toIdSet` zero-len (`IdSet.add` returns early on `len === 0`).
1. **`AUDIT-05` (P1 — Off-Heap/On-Heap `SlicedString` Leak, LANDED Commit #42 `cd780ed`)**: `src/utils/UpdateDecoder.js` `UpdateDecoderV2.readString()` — V2 `(sliced string)` `7,977 -> 0`, V2 retained `16.39 -> 16.05 MB` (`-10.93%` vs baseline), V2 cold-load CPU `-39.85%`, Suite 8b leak `6.14 MB ext -> 0 B`.
2. **`AUDIT-02` (P0 — `211k–457k×` V2 RLE Padding/Zero-Pad OOM DoS, IN FLIGHT Commit #43)**: `src/utils/BlockSet.js:21-22,64,78-81` & `src/utils/updates.js:35-36,48,66-69`. **L1 catch**: check 0-pad (`maxV2BlocksBase`), trailing-pad, AND unused sub-stream (`rightClockEncoder`) pad; consumed-byte + weighted `ContentType` budget kills all 3.
3. **`AUDIT-04` (P1 — `ContentType.gc` `gcFilter` Bypass & `item.redone` Wipe, IN FLIGHT Commit #44)**: `src/structs/Item.js:420-436,1579-1613,1729-1765`, `src/utils/transaction-helpers.js:334-336`. **L1 catch**: do NOT put `item.redone !== null` in `hasProtectedDescendant` (permanent memory leak on `gc:true`!); instead downgrade `item.redone !== null` descendants in `ContentType.gc` to `item.content = new ContentDeleted(item.length)`.
4. **`AUDIT-03` + `AUDIT-07` (P0/P1 — `UndoManager` Nested `transact` Corruption & `redoItem` Split Leak, IN FLIGHT Commit #45)**: `src/utils/UndoManager.js:149,162-229,314-363,452-477`. **L1 catches**: (a) `AUDIT-07` affects BOTH `itemsToDelete` AND `itemsToRedo`! (b) `AUDIT-03` must reset `currStackItem = null` per `popStackItem` call so `doc.transact(() => { um.undo(); um.undo() })` works, and handle untracked outer origins.
5. **`AUDIT-01` (P0 — `DiffRenderer.rejectChanges` Subtree Wipe on Deleted `ContentType` + Insert-Rejection Attribution Leak, LANDED Commit #43 `af6c38d`)**: `src/utils/Renderer.js` — iterative `cloneTypeSubtree`, `processDeletedItemForReject`, `collectDeletedSubtree`, `highWater` `collectGcInsertsForPrevDoc`, `collectSubtree`; 15/15 sub-cases PASS (`BUG-DIFFRENDERER-REJECT-SUBTREE`), `DiffReviewer` `APPROVE`.
6. **`AUDIT-11` (P1 — `DiffRenderer` Deleted `ContentDoc` Renders `[null]` under `gc:false` & `rejectChanges` Wipes `prevDoc` Subdoc)**: `src/utils/Doc.js:256-258`, `src/utils/Renderer.js:578-591,609-627`.
7. **`AUDIT-08` (P0 — 42B/625B V2 O(N²) `Skip`-Splice CPU DoS, `8.7s` Freeze at `N=80k`)**: `src/utils/encoding.js:228-236`, `src/utils/StructStore.js:38-53`.
8. **`AUDIT-09` (P1 — `Object.prototype` Format Keys `toString`/`constructor` Erased & Teleported)**: `src/ynode.js:104,182-194,311,364`.
9. **`AUDIT-10` (P1 — V1 vs V2 Wire Divergence on Non-Finite `ContentFormat` `NaN`/`±Infinity`)**: `src/utils/UpdateEncoder.js:111-113,281-283`.
10. **`AUDIT-06` (P1 — `RelativePosition` Renderer End-of-Type & Partial-Item / Merged-Format `ContentDeleted` Out-of-Bounds)**: `src/utils/RelativePosition.js:163-168,304,329-333`.

## 4. Environment & Locked SHA-256 Fingerprints (13/13)
- PowerShell 5.1: chain with `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
- `perf-gate`: V1 (`1,444,062 B`) `c082a9b4a84aa12083ba84aeae188e47d65a515cf31d55f4b1f822caee6ae1bc`, V2 (`1,145,996 B`) `699a1e052e48ba44c414116b18dc972ef4d0ed2c470735c4a3bcee3920757eb1`, Delta `0ab06886f46ee366a370fdaa52796ca034c3c7236c07599c779429b6fae10c4e`.
- Plus 10 locked digests in `tests/lab/wire-compat-oracle.js` (`5/5 PASS`).

**Subagent Policy (2026-11-29)**: 每个角色一个长期会话，**不按时间轮换**；只有上下文吃紧、连续两轮零产出、角色换赛道这三种情况才换，换之前在 MEMORY.md 写交接。详见 `D:oss-labsSUBAGENT_POLICY.md`。
