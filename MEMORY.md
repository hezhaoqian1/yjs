# 会话交接（2026-12-01）

## 仓库与分支状态
- **工作目录**：`D:\oss-labs\yjs` | **分支**：`ai-lab/yjs-hardening`（基于上游 `origin/main` `15b0a62` = `@y/y` `14.0.0-rc.30`）
- **最新提交 `HEAD`**：`5867917`（领先 `origin/main` 176 提交，领先 `github/ai-lab/yjs-hardening` `4b28c49` 共 137 提交；加上本次交接文档提交后为 177 / 138）。
- **推送限制**：**暂勿执行 `git push`**（Windows Git Credential Manager 凭据已过期，需用户确认重新认证后再推；且只能推 `github`，严禁推 `origin` 或 force-push）。

## 已完成的工作（全部过 8 步验证 + `perf-gate <= 5%` + 红队审计 `CLEAN`）
- **内存与增量同步整轮（`1fd539e..53f4296`，Audit R20–R22 `CLEAN`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-029`）**：
  - `a0ea6c6` + `53030f9`（`MERGE-STREAM` / `MERGE-STREAM-2`）：`mergeUpdates`/`V2` 流式合并，零中间 `BlockSet`/`IdSet` 分配。
  - `5ff5907`（`HEAP-23`）：`Item.parentSub` 稀疏化（`BIT10` + `WeakMap`），`Item` 降至 V8 x64 物理下限 `120 B`（`-8 B/Item`）。
  - `06da6f6` + `eb52132`（`HEAP-24` + R20 `Proxy` TOCTOU/`toJSON` 修复）：平对象 `ContentFormat` 有界享元（cap 256）+ V1/V2 字节切片缓存；富格式文档常驻堆较上游 **`-47.9%..-52.2%`**。
  - `db505bc`（`HEAP-25`）：`YNode` 瘦身（`EMPTY_OBSERVERS_MAP` + 位压缩 `_flags` + 懒加载 `_aux`），**`320 → 104 B/node`（`-67.5%`）**；6k 块树文档常驻堆 `15.87 MB`（较上游 **`-46.9%..-48.3%`**）。
  - `42c1877`（`SYNC-APPLY-1`）：V1/V2 解码器池 + 空 DS 零分配探测 + 单客户端直插，实时协同增量同步分配 **`-69.5%..-84.2%`**。
  - `53f4296`：上述整轮内存/同步汇总写入 `HOURLY_BRIEF.md` 和 `DECISIONS.md`（`D-029`）。
- **大文档冷加载优化第 1 步 — `5867917`（`COLD-1`，Audit R23 `CLEAN`）**：
  - 在 `src/utils/UpdateDecoder.js` / `updates.js` / `ynode.js` / `encoding.js` 为内部池化 V2 解码器实现 `>= 256 B` 字符串表的原始 UTF-8 按需流式切片（尾部 `validateRemainingRawUtf8` 保证 `TypeError` 原子性），并消除 `copyFlatStringSlice` 的 `chunk.slice` 数组分配（新增 Suite `9an`）。
  - 实测 29.7 MB 中英文大文本 V2 冷加载临时分配 **`232.7 → 100.3 MB`（`-56.9%`）**、耗时 **`468.7 → 361.0 ms`（`-23.0%`）**；`perf-gate` `13/13 PASS`，`wire-compat-oracle` `48/48 PASS`。

## 手上未做完的工作（工作区 + Stash + 子代理）
1. **工作区未提交：`COLD-2`（DeleteSet / GC / TryMerge 单调跳跃游标 + O(N) 区间紧缩）**
   - 修改的 5 个文件：
     - `src/utils/transaction-helpers.js`：新增 `findIndexSSFrom` / `findIndexSSBackward`；`mergeStructsFrom` 支持 `endIdx` 边界；`tryGcDeleteSet` 改用反向单调游标；`tryMerge` 改为小集合反向游标 + `shiftBudget` 溢出切单趟 O(N) + `>= 64` ranges 直走区间 `mergeStructsFrom`，并增加 `skipCoveredByTx` 参数跳过冷加载中与后续 `mergeStructsFrom` 完全重复的 `tryMerge`。
     - `src/utils/Transaction.js`：`cleanupTransactions` 调用 `tryMerge(ds/gcIds, store, capKeptMerge, transaction)`。
     - `src/utils/ids.js`：`applyDeleteSet` 在 `out === null` 路径维护单调 `cursor`（含多 range 命中同一 `GC`/`Skip`/`Item` 时的防过推进守卫）。
     - `src/structs/Item.js`：`ContentType#gc` 增加局部 `(lastClient, lastStructs, lastIdx)` 游标提示与懒加载 `tr._mergeStructs`。
     - `tests/lab/wire-compat-oracle.js`：新增 Suite `9ao`（刚修完 `9ao.2`：`ContentType#delete` 会删除子节点属性，改用 `YNode.name === 'keep_p'` 验证 `gcFilter`）。
   - **做到哪一步**：代码编写、大文档初测（6/6 SHA-256 `OK`）、`9ao.2` 修复均已完成；**待做**：重跑完整 8 步验证链 → 静默 `perf-gate.js` → 看 `DiffReviewer` 审查结论（见下）并修复任何意见 → 提交 `COLD-2` → 红队审计。
2. **后台子代理状态**：
   - 全部子代理已 `idle`：`DiffReviewer`（`7c5915c7`）已对工作区 `COLD-2` 的 5 个文件返回 **`VERDICT: APPROVE`**（零阻塞缺陷；附 3 条可选打磨：将 `findIndexSSFrom`/`Backward` 的 `step <<= 1` 改为 `step *= 2`、复用导出 `getTxFirstInsertedClock` 与 `Transaction.js` 的 `getFirstInsertedClock`、在 Suite `9ao` 补一个 `10..63` ranges 触发 Tier 1→2 溢出的用例）。新会话可直接跑 8 步验证链 + 静默 `perf-gate` 后提交 `COLD-2`。
3. **Git Stash**：
   - `stash@{0}`（`wip: ENCODE-SV-FAST`）：已完成代码但未补测试的 `encodeStateVectorFromUpdateV2` / `createContentIdsFromUpdateV2` 零字符串解码与池化扫描（`src/utils/UpdateDecoder.js`, `src/utils/updates.js`，初测分配 `-70%..-95.5%`），等 `COLD-1..4` 完成后再弹出收尾。
4. **已缓存的大文档冷加载基准与二进制样本**（直接秒级复测，无需重花 3 分钟构建）：
   - 样本目录：`C:\Users\hezha\.gemini\antigravity-cli\brain\2b5b5edc-ca2d-462c-af59-1d3c418a876d\scratch\cold_fixtures\`（`doc1` 16.8/12.9 MB 71.3 万 structs 富文本、`doc2` 16.8/12.7 MB 4.5 万 `YNode` 块树、`doc3` 30.7/29.7 MB 中英文+JSON + `manifest.json` 含 SHA-256 锁）。
   - 基准脚本：`...\scratch\bench_cold_load.mjs`（`--run` / `--profile`）与 `...\scratch\profile_large_cold_load.mjs`。

## 踩过的坑（避免重踩）
- **`NODE_ENV` 陷阱**：跑 `wire-compat-oracle.js`、`perf-gate.js` 和基准前必须清除 `Env:NODE_ENV`（`development` 会触发 `lib0/delta` `deepFreeze` 在 `Uint8Array` 上抛错）；**仅**在跑 `tests/index.js` 时设为 `development` 并在 `finally` 中清除。
- **主机资源互斥（`D-001`）**：严格一次只跑一个重型进程；子代理只做只读审查/设计，禁止跑测试或修改文件。
- **`bug-reproducers.js --report` 必须检查 `Summary:`**：唯一允许的已知延后失败是 `BUG-RT-2`（`85 passed, 1 failed`）。
- **V8 语义陷阱**：
  - 禁止用 `ConsString + indexOf` 技巧去断 V8 `SlicedString` 引用（TurboFan 会 DCE 掉 `indexOf` 导致 post-JIT 仍钉住 73 MB 堆）。
  - 禁止用 `new Array(cap); arr.length = 0` 预分配（V8 会丢弃 backing store），需用 `new Array(cap).fill(null)` + 独立写游标并防止 `endBatch()` 留下 `null` 或空数组（`getStateVector` 假设 `store.clients` 无空数组）。
  - `new Doc()` 构造自带 `'load'` 与 `'sync'` 两个 listener（`doc._observers.size === 2`），判断无事务观察者必须显式检查 9 个带 `Transaction` 的事件名，不能查 `size === 0`。
  - `getMissing` 在 `hasOrigin && hasRightOrigin` 时绝不能在确认 `rightOrigin` 存在前 split `origin`（否则 deferred 时残留脏 split）；`_resolveCleanStartRaw` 会 split `GC`，`_resolveCleanEndRaw` 绝不 split `GC`。
- **线格式与门禁铁律**：13/13 SHA-256 指纹必须位级一致（10 个在 `wire-compat-oracle.js`，3 个在 `perf-gate.js`）；零新依赖、零循环依赖、零 `@ts-ignore`/`eslint-disable`/`any` 回归、`perf-gate` 回归门 `<= 5%`。

## 下一步计划（用户已确认顺序：`COLD-2` → `COLD-3` → `COLD-4`）
1. **收尾并提交 `COLD-2`**：跑完 8 步验证链 + 静默 `perf-gate` + `DiffReviewer APPROVE` → 提交并红队审计。
2. **`COLD-3`（直击 40%–45% 最大头瓶颈：`findIndexSS` + `_getItemCleanEndRaw` + `getMissing`）**：
   - `StructBTree.getCleanEnd/Start`：增加最右叶快路径，先 `_findLeafRead` 下沉，仅 `items.length > 128`（1/64 概率）时才 `_findLeafWithPath(items[0]._clock)`；叶内改无浮点除法的整型二分。
   - `getMissing`（`encoding.js`）与 `StructStore` 原子融合查找（单次 `clients.get` / `_trees.get`，`hasOrigin && hasRightOrigin` 先无 split 查 `origin` 再解析 `rightOrigin`）。
   - 批处理期 per-client MRU 命中提示 + stride-32 紧凑时钟锚点索引（`Uint32Array`/`Float64Array`，`<= 37.5 KB` 驻 L1/L2，split/replaceSkip/BTree 晋升时精确失效，`endBatch()` 置 `null` 零常驻堆）。
3. **`COLD-4`**：
   - `wasEmptyStore` 且顶层事务、无 9 类 `Doc` 事务监听、无根 `YNode` 观察者时设置 `transaction._skipChanged = true`，跳过 `addChangedTypeToTransaction` 与 `_insertedTypes` `Set`（保留根类型 `cleanupYTextAfterTransaction` 触发）。
   - `StructStore` 批处理 `_batchLens` 预分配（`PACKED_ELEMENTS`，覆盖多客户端与单客户端路径），并在 `endBatch()` 跳过已精确分配数组的冗余 `structs.slice()`。
4. **冷加载总账汇总**：用干净主机环境同屏对比 `53f4296` 与最终提交在 3 类几十 MB 文档上的冷加载耗时与分配，汇报“打开几十 MB 文档从多少秒降到多少秒”，并更新 `HOURLY_BRIEF.md` 和 `DECISIONS.md`（`D-030`）。
5. **后续队列**：弹出 `stash@{0}` 完成 `ENCODE-SV-FAST` → `ENCODE-STATE-FAST` → `DIFF-STREAM-1`。

## 常用测试与基准命令（PowerShell 5.1，单进程串行）
```powershell
# 1. 完整 8 步验证链（每个代码提交必跑）
Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
npx.cmd standard; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npx.cmd tsc --noEmit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npx.cmd dpdm --circular --exit-code circular:1 src/index.js; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node ./tests/lab/wire-compat-oracle.js; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node ./tests/lab/bug-reproducers.js --report | Select-String -Pattern "Summary:|FAIL|BUG-RT-2"
node ./tests/lab/undo-gc-fuzzer.js; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node ./tests/lab/idset-blockset-algebra-fuzzer.js; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:NODE_ENV='development'; try { node ./tests/index.js; $ec = $LASTEXITCODE } finally { Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue }; exit $ec

# 2. 静默回归门（必须单独运行，13/13 PASS，<= 5% 回归，3/3 SHA-256）
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
node --expose-gc ./benchmarks/lab/perf-gate.js

# 3. 几十 MB 大文档冷加载复测（用已缓存二进制样本，~20 秒，含 6/6 SHA-256 校验；加 --profile 输出 CPU 热点）
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
node --expose-gc "C:\Users\hezha\.gemini\antigravity-cli\brain\2b5b5edc-ca2d-462c-af59-1d3c418a876d\scratch\bench_cold_load.mjs" --run
```

---

# Yjs Hardening Lab — Persistent Memory & Workflow State (Archive)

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
