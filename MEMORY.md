# 会话交接（2026-12-02）

## 仓库与分支状态
- **工作目录**：`D:\oss-labs\yjs` | **分支**：`ai-lab/yjs-hardening`（基于上游 `origin/main` `15b0a62` = `@y/y` `14.0.0-rc.30`）
- **最新提交 `HEAD`**：`c185d58` + docs（已完成十五刀：`ENCODE-V2-FAST` `6fec7af` R28 → `DIFF-STREAM-1` `43f9ee3` R29 → `GC-MERGE-1` `e455750` R30 → `MEM-ITEM-1` `3a205a8` R31 → `TYPING-1` `029d319` R32 → `TYPING-2` `415869c` R33 → `RECONNECT-1` `cd34b4b` R34 → `RECONNECT-2` `fdfe473` R35 → `INTERACTIVE-1` `df0ae40` R36 → `INTERACTIVE-2` `35004c7` R37 → `INTERACTIVE-3` `b9a8a1e` R38 → `INTERACTIVE-4` `40bbd51` R39 → `INTERACTIVE-5` `99f3160` R40 → `INTERACTIVE-6` `50cffd7` R41 → **`INTERACTIVE-7` `c185d58` R42**，全部 `APPROVE`；前四刀独立 PR 草稿存于 `pr-drafts/`；领先上游 `220` 提交）。
- **推送限制**：**暂勿执行 `git push`**（Windows Git Credential Manager 凭据已过期，需用户确认重新认证后再推；且只能推 `github`，严禁推 `origin` 或 force-push）。

## 已完成的工作（全部过 8 步验证 + `perf-gate <= 5%` + 红队审计 R1–R42 `CLEAN`）
- **流式快照裁剪与 `IdMap`/`ContentMap` 加速第七刀 `INTERACTIVE-7`（`c185d58`，Suite `9bf`，Audit R42 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-046`）**：
  - `src/utils/updates.js`：TurboFan 拆分零 `Item` V1/V2 流式 `intersectUpdateWithContentIds` / `intersectUpdateWithContentIdsV2`（`skipClientStructsV1/V2`、`intersectClientV1/V2` 在 `(info & 192) !== 0 && ref === 4` 预读 `strLenDec`、冷路径 `intersectGeneralStructV1/V2`、`streamFixedItemV2ToV2`、`_rawStrMode`/`_rawStrAscii`、`enableV2KeyDiscard`、`validateRemainingRawUtf8`、精确 V2 RLE DoS 预算与自定义子类回退）。
  - `src/utils/ids.js`：顶层 `O(|a|+|b|)` 线性双指针 `mergeSortedAttrRangesMapped` + `singleAttrArrCache` 消除 `AttributionsRenderer` 构造中的 O(N²) `Array#splice`；`idmapAttrsEqual`/`idmapAttrRangeJoin` `>16` 属性 `Set` 防 DoS；`Object.freeze` 冻结 `EMPTY_ATTRS`；线性合并 `createIdSetFromIdMap`；V2 内联 `writeIdMap`/`readIdMap`（单调 `sorted = true` 检测与 `dsCurrVal` 同步）及缓存版 `diffIdMap`/`filterIdMap`。
  - **同机 3 轮交错 A/B（`c801916 → c185d58`，`ALL_EXACT=true`）**：`AttributionsRenderer` 构造 p50 **`16.53→3.22 ms (5.14×, mean 4.70×)`**、`decodeContentMap` **`2.59×`**、`doc1` V2 50%/稀疏裁剪 **`2.28×`/`2.28×`**、`doc2` 45k 可见快照 **`2.11×`**、`doc1` V1 50% **`1.93×`**、`ContentMap↔ContentIds` **`1.36×`**、`encodeContentMap` **`1.13×`**；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 9.75/11.63 ms`，`v1/v2.coldLoadAlloc 13.39/13.54 MB`，常驻堆 `8.82/8.82 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `66/66`。
- **属性快路径、`toJSON` 与 `ContentIds` 第六刀 `INTERACTIVE-6`（`50cffd7`，Suite `9be`，Audit R41 首轮 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-045`）**：
  - `src/ynode.js` + `src/utils/YEvent.js`：零 `Delta` 直写 `setAttr`/`deleteAttr`/`clearAttrs`（严守已挂载/未删/无 renderer/字符串/非 `'__proto__'`/未覆写 `applyDelta` & `forEachAttr`，保留事务次数与 `beforeTransaction` 变更）；`_toDeltaSingleAttr` & `_toDeltaSingleAttrNested` 单属性零 `IdSet`/零 `Map` 增量 delta 快路径（含 `<=16` 跳混合 list+map 祖先链与非重入事务守卫）；单遍 `nodeToJSONPlain` 保持精确 `['name','children','attrs']` 键序与自定义覆写兼容。
  - `src/utils/ids.js` + `src/utils/meta.js`：内部单遍 `createVisibleAndDeletedSetsFromStructStore`（未导出至 `src/index.js`，含 `Skip` 扣除）接入 `createContentIdsFromDoc(doc, false)`；`createContentIdsFromDocDiff` 直连 `diffDeleteSetsFromStores`。
  - **同机 3 轮交错 A/B（`fb05676 → 50cffd7`，`ALL_EXACT=true`）**：嵌套 `deleteAttr` p50 **`1.53×–2.15×`**、`createContentIdsFromDoc(false)` **`1.25×–2.09×`**、`setAttr` 有/无监听 **`1.48×–1.93×` / `1.29×–1.92×`**、`createContentIdsFromDocDiff` **`1.27×–1.83×`**、嵌套 `setAttr` **`1.24×–1.45×`**、`doc2 toJSON` **`1.05×`**；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 9.88/9.88 ms`，`v1/v2.coldLoadAlloc 13.66/13.46 MB`，常驻堆 `8.82/8.81 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `65/65`。
- **建议模式批量同步与大文档读路径第五刀 `INTERACTIVE-5`（`99f3160`，Suite `9bd`，Audit R40 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-044`）**：
  - `src/utils/Renderer.js`：`encodeDiffUpdateFromNextToPrev` 接入 `acceptAllChanges`/`rejectAllChanges`（仅编码 `prevStore` 连续 SV 后增量 struct + `O(|tx|)` 维护 `_pendingNextDeletes`，经 `_mirroringPrevDeletes = prevTr._deleteSet` 捕获镜像期间解封的 `pendingDs` 与 churn 建议删，对 `Skip`/pending/非零起始时钟与 `destroy()` 后安全回退）；`getCurrentFormatValue` 与 `getBaselineFormatValue`（16 步零开销近邻扫描 + 有界 `diffSet` 与右剪枝）接入存活可计数 `ArraySearchMarker` 短路。
  - `src/ynode.js`：零 Delta 格式化 `toArrayFormattedPlain`（0/1/2 内联键值槽+3 键升级/降级与 `equalFormats` 精确合并匹配 `lib0/delta`）+ 紧凑 `ConsString` `nodeToStringPlain`（`(item.info & 6) !== 2` 单掩码跳过非可计数/已删项、零 `{ forceTag: true }` 与单属性免排）。
  - **同机 3 轮交错 A/B（`312625e → 99f3160`，`ALL_EXACT=true`）**：`DR1 acceptAllChanges` p50 **`42,971.9→426.8 μs (100.68×, mean 81.79×)`**、`DR2 rejectAllChanges` **`32,785.0→445.7 μs (73.56×)`**、`DR4 rejectChanges` **`8.51×`**、`N2` 格式化 `toArray` **`2.34×`**、`N5 perf112p toString` **`1.35×`**、`N4 doc2 toString` **`1.27×`**、`DR3 acceptChanges` **`1.07×`/`1.53×`**；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 11.75/13.63 ms`，`v1/v2.coldLoadAlloc 13.33/13.35 MB`，常驻堆 `8.82/8.77 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `64/64`。
- **大文档光标、选区与视口切片第四刀 `INTERACTIVE-4`（`40bbd51`，Suite `9bc`，Audit R39 首轮 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-043`）**：
  - `src/utils/RelativePosition.js`：内部 `preparePlainRendererCursorContext`（未导出至 `src/index.js`，零分配 `EMPTY_PLAIN_RENDERER_CURSOR_CTX` 单例、严格界限 `totalRanges<=128`/`delItems<64`/`walkSteps<=4096`、`lastSeen` 去重、`resolved` 缓存、严格停在存活可计数标 `(p.info & 6) === 2` 防 `M_del`+`M_live` 共存）+ `findBestPlainRendererMarker` 接入 `createRelativePositionFromTypeIndex` 与 `createAbsolutePositionFromRelativePosition`（0 删 O(1) 双向标、表尾 `O(|delItems|)` `type._length + ctx.totalDelLen`、有界 4096 步左扫回退零重算）。
  - `src/utils/position-helpers.js` + `src/ynode.js`：`contentTypeChild` 免 `ContentString` 包装；`createRelativePositionsFromDeltaPositions` 为 `renderer === null` 与 `_plainUnattributed` 渲染器接入 `ArraySearchMarker` 寻址；`typeListSlice`（`YNode#slice`）O(1) 空窗早退 + `findMarker` 寻址 + 跳过项不调用 `raw.getContent()`。
  - **同机 3 轮交错 A/B（`fa7adfc → 40bbd51`，`ALL_EXACT=true`）**：`P2` `doc2` 视口 `slice` p50 **`2,709.1→3.6 μs (752.5×, mean 495.0×)`**、`P8` `absPos` EOF **`2,124.1→3.6 μs (590.0×)`**、`P1` `doc2` `createRelPosFromDeltaPos` **`2,330.7→4.4 μs (529.7×)`**、`P3` `DiffRenderer` 0 删 `createRelPos` **`1,114.5→5.3 μs (210.3×)`**、`P4` `createAbsPos` **`371.8→6.0 μs (62.0×)`**、`P6`/`P5`/`P7` 有活跃删除下 **`24.7×`/`17.1×`/`16.8×`**；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 13.63/13.75 ms`，`v1/v2.coldLoadCpuMs 125/156 ms`，常驻堆 `8.77/8.77 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `63/63`。
- **大文档建议模式打字与全量 Delta 第三刀 `INTERACTIVE-3`（`b9a8a1e`，Suite `9bb`，Audit R38 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-042`）**：
  - `src/utils/renderer-helpers.js` + `src/utils/Renderer.js`：未子类化 `DiffRenderer`（含多端 `deletes = diffIdMap(...)` 重赋同步）与 `AttributionsRenderer(null)` 引入 `_renderedDeletes` 能力位、`rendererContentLength` O(1) 快路径、`DiffRenderer#_nextBOH` 空集跳过惰性全表扫描。
  - `src/ynode.js`：`findRenderedMarkerForPlainRenderer` + `computeRenderedOffsetBeforeMarker`（严格停在存活可计数标 `(p.info & 6) === 2` 防 `M_del`+`M_live` 同索引共存漏算）接入 `applyDelta`（长步寻址自动种标）与 `renderFormattedChildren` `narrowPlainExit`（对归因 `ContentFormat`/`ContentDeleted`/已删 `ContentType` 保守回退）；新增零 opts/零闭包 `toDeltaFullPlain`、`renderFormattedFull` 惰性 0/1-key 槽及 `<= 4096` 分块 `pendingChildren` 批量插入。
  - **同机 3 轮交错 A/B（`5c28e16 → b9a8a1e`，`ALL_EXACT=true`）**：`I8d` 活跃建议删除打字 p50 **`4,631.1→160.2 μs (28.91×, mean 15.12×)`**、`I8c` 建议模式打字 p50 **`836.2→42.8 μs (19.54×, mean 17.44×, 累计 131×)`**、`I6c` `doc2` 浅 `toDelta` **`1.35×`**、`I6b` `doc2` 深 `toDeltaDeep` **`1.09×`**（`151.4→139.2 ms`）；`perf-gate` `13/13 PASS`（`v1.coldLoadAlloc` 创新低 **`13.22 MB`** `-77.0%`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `62/62`。
- **大文档差异、格式撤销与全量 Delta 第二刀 `INTERACTIVE-2`（`35004c7`，Suite `9ba`，Audit R37 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-041`）**：
  - `src/utils/ids.js`：`O(1)` `_createInsertSliceFromStructs(..., false)` + 单遍双指针指数 gallop `diffDeleteSetsFromStores(nextStore, prevStore)`。
  - `src/utils/renderer-helpers.js` + `Renderer.js` + `delta-helpers.js`：未子类化 `DiffRenderer` 与 `AttributionsRenderer(null)` 引入 `_plainUnattributed` 能力位、`DiffRenderer#prevDocDeletes` 惰性化、内部 `createOneShotDiffRenderer` 消除 `diffDocsToDelta` 4 次重复全库扫描与 6 对临时 listener。
  - `src/ynode.js`：`findChangeRenderStart` 增加 `reusedPrev` + `4096` 步预算；`renderFormattedChildren` 增加 O(1) attributed 快拒、marker 起步与周期种标（严守 `exactIndexValid` 与 `d.usedAttribution == null`）、`pendingStyledRetain` 合并、无分配未归因 `mode===0` `ContentFormat` 快路径及 O(1) 尾段早退；`renderFormattedFull`/`renderUnformattedChildren` 连续同格式字符串合并。
  - `src/utils/UndoManager.js`：`recordStackItemFormatMeta` 有界左扫 + `ArraySearchMarker` 短路（严守单 closer、非 `_updatingMarkers`、非 bit 64、非 GC 墓碑）。
  - **同机 3 轮交错 A/B（`f7dac16 → 35004c7`，`ALL_EXACT=true`）**：`I8a` `diffDocsToDelta` p50 **`15.12→2.12 ms (7.12×, mean 7.55×, p99 8.46×)`**、`I8c` 实时 `DiffRenderer` p50 **`5.63→1.02 ms (5.51×)`**、`I8b` 冷 `diffDocsToDelta` p50 **`18.99→4.55 ms (4.17×)`**、`I1b` 稀缺键格式+UM mean **`768.4→200.8 μs (3.83×)`**、`I1` 多键格式+UM mean **`455.4→156.8 μs (2.90×, p99 4.99×)`**、`I2c` 格式撤销 mean **`633.9→327.0 μs (1.94×, 累计 11.7×)`**、`I6a` 全量 `toDelta` **`1.15×`**；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 7.88/9.75 ms`，`v1/v2.coldLoadCpuMs 140/125 ms`，常驻堆 `8.79/8.81 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `61/61`。
- **大文档实时协同与撤销重做第一刀 `INTERACTIVE-1`（`df0ae40`，Suite `9az`，Audit R36 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-040`）**：
  - `src/structs/Item.js`：将非 `_updatingMarkers` 的 `Item#integrate`/`Item#delete` 从全清 `clearParentSearchMarkers` 升级为有界增量维护（`<=2048` 步左扫定位、`<=64` 步删标跨已删项左修且不跨存活 `ContentFormat`、`<=512` 步右扫同名覆盖界定驱逐区间并在无格式化→格式化过渡时顺带清理非存活 `M_del`、单事务 `++transaction._markerOps > 32` 自动回退全清避免批量重连开销）；`ContentFormat#integrate` 在 `value === undefined` 时打 `YNODE_FLAG_HAS_UNDEF_FORMAT`（bit 64 -> `80`）。
  - `src/utils/Transaction.js` + `src/ynode.js`：移除 `_callObserver` 与无观察者快路径中冗余的非本地清标，用 `YNODE_FLAG_UPDATING_MARKERS` 守卫旧导出 `typeListInsertGenerics`/`typeListDelete` 防双移，将左扫上限由 `512 → 2048`，在 `renderFormattedPlainChange` 加周期种标 `(walkedSteps & 511) === 64`，并在 bit 64 置位时禁止 Delta 渲染器种脱壳 marker。
  - `src/utils/UndoManager.js`：移除 `popStackItem` 冗余清标；`collectProtectedFormatDeletes` 新增单 closer 有界左扫 + `ArraySearchMarker` 短路（`remainingToPass === 0` 且 `(parent._flags & 64) === 0`），并延迟净零单 closer 删除（`deferredRedundantClosers`）至配对 opener 之后以 `parent._flags |= 8` 删除，完整保住格式撤销右侧 marker。
  - **同机 3 轮交错 A/B（`aa9b2b3 → df0ae40`，`ALL_EXACT=true`）**：`I4a` 远程单键 p50 **`1,208.9→17.5 μs (69.08×, mean 39.34×, p99 18.0×)`**、`I2b` Redo 打字 p50 **`1,237.3→28.6 μs (43.26×)`**、`I7` 粘贴 10k+撤销 p50 **`6,307.5→203.8 μs (30.95×)`**、`I2a` Undo 打字 p50 **`1,056.5→34.6 μs (30.53×)`**、`I2c` Undo 格式 p50 **`3,707.8→179.6 μs (20.64×)`**、`I5a` `doc2` 远程 mean **`211.5→60.0 μs (3.53×)`**；批量重连回归门 `R3b 0.98× / R5a 1.12×`（`ALL_HASH_MATCH=true`）；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 13.63/9.88 ms`，`v1/v2.coldLoadCpuMs 157/156 ms`，常驻堆 `8.77/8.81 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `60/60`。
- **大文档离线重连同步合并第二刀 `RECONNECT-2`（`fdfe473`，Suite `9ay`，Audit R35 `APPROVE` 0/0/0，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-039`）**：
  - `src/ynode.js`：将 `renderer === null && !retainInserts && _prevStore === null` 的富文本渲染拆为紧凑可被 V8 TurboFan 秒编译的 `renderFormattedFull` + `renderFormattedPlainChange` + 外提冷路径辅助函数，采用保序 `Map#delete`（100% 锁死 `JSON.stringify` / `wire.deltaSha256` 属性插入顺序）+ 惰性不可变 `cachedFmtObj` + 惰性 `PlainDiffState` + 内联 client 范围过滤与 1-entry MRU；并把 `_splitRender`/`_liveSet`/`_delSet` 与 `_modifiedParents` 同时接入 `renderFormattedPlainChange` 与 `renderUnformattedChildren`。
  - `src/utils/Transaction.js` + `src/utils/YEvent.js`：在 `cleanupTransactions` observer 分发窗口内为单事务惰性缓存 `_plainRenderCache`（分离 `liveSet = I \ D` 与 `delSet = D \ I`）与 `_modifiedParents`（`doc._txSeq === tr._seq && doc._transaction === null` 严格守卫重入变更回退，`finally` 内在格式化清理/GC/合并前无条件清零）。
  - `src/utils/ids.js` + `src/utils/encoding.js`：`readIdSetInto` 新增指数 gallop（`step *= 2`）subsumption 游标（`incomingCount >= 16 && eLen >= 16` 门控避免单条日志回退，零分配跳过已覆盖区间、乱序安全回退、纯尾部 `appendIds`、均摊线性 `_mergePureSorted`）+ `IdRanges#_flushPending` 已排序 `_ids` 二路归并；`mergeUpdatesV2` 放宽大字节快速编码器启发至 `n >= 4 || totalInputBytes >= 4096`。
  - **同机 3 轮交错 A/B（`b2dab07 → fdfe473`，`ALL_HASH_MATCH=true`）**：`R5b` **`13.11→8.05 ms (1.63×, -63.0% alloc)`**、`R3c` **`56.73→39.58 ms (1.43×, 累计 1.84×)`**、`R5a` **`129.39→92.70 ms (1.40×, 累计 2.19×)`**、`R1b` **`288.95→207.31 ms (1.39×, 累计 2.14×)`**、`R4a` `1.17×`、`R4d` `1.12× (-17.3% alloc)`、`R4c` `1.10× (-17.9% alloc)`、`R3b` `1.08×`、`R4b` `1.08× (-13.2% alloc)`、`R2b` `1.00× (累计 1.98×)`；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 15.63/17.63 ms`，`v1.coldLoadAlloc 13.36 MB` 新低，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `59/59`。
- **大文档离线重连同步合并第一刀 `RECONNECT-1`（`cd34b4b`，Suite `9ax`，Audit R34 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-038`）**：
  - `src/utils/ids.js`（`applyDeleteSet`）：移除 copy-on-split `out.push` 模式与多态 `.deleted` getter，改用零拷贝只读 `findIndexSSFrom` 游标扫描（`(info & 4) === 0` / `ref === 10`）+ `(tailIdx, tailStruct)` 追踪单 Item 多次切分与跨项尾段，收集 `(splitPositions, splitItems)` 并在 `finally` 内按移位代价走反向 `splice` 或一次性精确大小打包数组拷贝合并。
  - `src/utils/transaction-helpers.js` + `src/utils/Transaction.js`（`tryMerge` & `tryMergeClocks`）：替换 `tryMerge`（`deleteItems.length >= 64`）与 `mergeStructs`（`> 8`）的全区间 `mergeStructsFrom`（原在 `doc1`/`doc2` 触发 527k 次无效 `Item#mergeWith`），改为定点空洞压实（仅合并受影响 `[pos-1..pos+1]` / `[startIdx-1..endPos+1]`，类型别名 `arr` 标 `null`、`finally` 单遍线性压实 + `>=25%` 缩容；保留 `gcRange !== undefined` 的 `BIT11` 路径）。
  - `src/structs/Item.js` + `src/ynode.js` + `src/utils/Transaction.js`（`cleanupYTextFormatting`）：启用 `YNode#_flags` bit 5（`32`，`YNODE_FLAG_HAS_NONCOUNTABLE`，在 `Item#integrate` 中严格置于 `this._content.integrate(...)` 之后避免 `ContentDeleted` 误标）；`(type._flags & 32) === 0` 时清完头部空隙即 `O(1)` 返回（100% 保持上游 `BUG-RT-2` 行为与事务事件，消除 `doc1` `33%` CPU / `22 MB`）；回退路径改用 `null` 原地覆写与惰性脏键同步。
  - **同机 3 轮交错 A/B（`6d70126 → cd34b4b`，`ALL_HASH_MATCH=true`）**：`R1c`（`doc1` 6.23M 无头重连 V2）**`260.55→93.80 ms (2.78×, -61.6% alloc)`**、`R2c`（`doc2` 45k 无头重连 V2）**`209.24→107.27 ms (1.95×, -58.4% alloc)`**、`R5a`（8 端并发冲突风暴 live）**`203.01→128.94 ms (1.57×, -43.2% alloc)`**、`R2b`（`doc2` live）**`289.28→193.87 ms (1.49×, -54.6% alloc)`**、`R1b`（`doc1` live）**`444.04→332.45 ms (1.34×, -59.6% alloc)`**、`R3c`/`R3b`（`perf112p` V1/V2 live）**`1.22×`/`1.15×` (`-36.1%`/`-32.6%` alloc)**；`perf-gate` `13/13 PASS`（`v1/v2.coldLoadAlloc` 创历史新低 **`13.41/13.36 MB`** `-76.7%/-74.3%`，`v1/v2.coldLoadCpuMs 233/234 ms`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `58/58`。
- **大文档打字延迟第二刀 `TYPING-2`（`415869c`，Suite `9aw`，Audit R33 首轮 0/0/0 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-037`）**：
  - `src/utils/UpdateEncoder.js` + `src/utils/Transaction.js`：内部 1 槽可重入安全小事务 V1/V2 编码器池（`TX_POOL_MAX_BUF = 16384`，全量重置含 `infoEncoder.s = null`/`parentInfoEncoder.s = null`/`dsCurrVal`/`keyClock`/`keyMap`/`_strBytes`，`finally` 内严格在 `doc.emit` 前归还，绝不导出到 `src/index.js`）。
  - `src/utils/Transaction.js` + `src/ynode.js` + `src/utils/YEvent.js`：单事件零 `Map` 祖先遍历（移除 `callTypeObservers` 冗余 `hasAncestorDeepOrDelta` 提前物化，完整保留惰性 `tr.changedParentTypes` 及遍历中 `.delete()`）+ `findListItemIndex` / `YNode#_toDeltaSingleInsertNested` 零 `IdSet`/零 `Map` 祖先深层 delta。
  - **同机 3 轮交错 A/B（`ALL_HASH_MATCH=true`）**：
    - 增量（`029d319 → 415869c`）：`S8` **`71.8→25.5 μs (2.82×, -73.7% alloc)`**、`S7` **`65.6→27.0 μs (2.43×, p99 5.76×, -72.8% alloc)`**、`S2` **`29.0→16.0 μs (1.82×, -61.4% alloc)`**、`S4` **`33.8→21.6 μs (1.56×, -59.5% alloc)`**、`S5` `39.5→25.4 μs (1.55×)`、`S1` **`24.5→16.0 μs (1.53×, -57.3% alloc)`**、`S6` `67.8→49.2 μs (1.38×, -33.4% alloc)`、`S3` p50 `16.2→12.3 μs (1.32×)`。
    - 累计（`8c6fd37 → 415869c`，`TYPING-1+2`）：`S7` **`6,756.8→24.8 μs (271.95×, p99 72.24×, -75.9% alloc)`**、`S8` **`5,474.6→30.4 μs (180.02×, p99 60.92×, -73.7% alloc)`**、`S1` **`32.8→13.5 μs (2.44×, -75.9% alloc)`**、`S2` **`31.9→15.0 μs (2.12×, -74.6% alloc)`**、`S4` **`40.5→21.4 μs (1.89×, -77.6% alloc)`**、`S3` **`26.6→17.6 μs (1.51×, -64.3% alloc)`**、`S6` `62.7→46.2 μs (1.36×, -50.7% alloc)`、`S5` `35.4→29.1 μs (1.22×, -49.3% alloc)`；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs 15.63/19.50 ms`，常驻堆 `8.82/8.82 MB`，`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `57/57`。
- **大文档打字延迟第一刀 `TYPING-1`（`029d319`，Suite `9av`，Audit R32 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-036`）**：
  - `src/ynode.js`：`collectModifiedChildren`（`_cmcItems` 上限 32 + 精确统计直接存活 list 子节点数 `remainingModifiedChildren` + `catch` 清理）+ 扩展 `findChangeRenderStart`（联合 `itemsToRender` 与 `_cmcItems` 找最左 marker，无 marker 时仍算精确 `localIds`）+ `seedSearchMarkerInternal`（`exactIndexValid && walkedSteps >= 64` 自动种标）+ 双路径早退；扩展 `_toDeltaSingleInsert` 覆盖富文本无格式变更单次插入（独立 `dHasFormats` 与 COW `usingCurrentFormats` 分离，由 R32 捕获 P0-1 并彻底修复）。
  - `src/utils/YEvent.js`：放宽单次插入快路径门控为 `!tr._hasFormatChange`（同时兼容有 `_map` 属性的节点，解除 4 级多米诺退化）。
  - `src/utils/UndoManager.js`：即便 `txInsSet !== null` 仍提取单段非属性区间走标量拼接，并在 `recordStackItemFormatMeta`/`findRightmostRemoteDeletedCloserClock` 避免无谓物化 `StackItem`/`Transaction` 集合。
  - **同机 3 轮交错 A/B（`8c6fd37` → `TYPING-1`，`ALL_HASH_MATCH=true`）**：`S7`（`doc2` 45k 段落嵌套 `observeDeep`+`UM`+`V2`）**`6,479.6→53.2 μs (121.89×)`**（p99 `10.91→0.16 ms`，max `15.54→0.52 ms`）；`S8`（`on('delta')`）**`5,719.3→45.7 μs (125.21×)`**；`S3` `32.8→16.5 μs (1.99×, -62.0% alloc)`、`S1` `29.7→17.9 μs (1.66×, -45.0% alloc)`、`S4` `43.9→27.5 μs (1.60×, -43.9% alloc)`、`S2` `26.1→17.1 μs (1.53×, -33.7% alloc)`、`S5` `35.6→26.2 μs (1.36×, -46.1% alloc)`、`S6` `67.1→58.7 μs (1.14×, -25.0% alloc)`；`perf-gate` `13/13 PASS`（`3/3` SHA-256）、Native `353/353`、`wire-compat-oracle` `56/56`。
- **大文档常驻内存核心一刀 `MEM-ITEM-1`（`3a205a8`，Suite `9au`，Audit R31 `APPROVE`，详数见 `HOURLY_BRIEF.md`、`UPSTREAM_PR_DRAFT.md` 与 `DECISIONS.md` `D-035`）**：
  - 将 `Item` 从 12 槽（`120 B`）压到 9 槽（`96 B`，基线 `-20%`）：4 个 origin 槽收拢为 1 个 Tagged `_origins` 槽 + `Item#info` `BIT12–BIT15` 状态机（邻接隐式 `ORIGIN_IMPLICIT`/`RIGHT_IMPLICIT`、`11/19 bit` 无符号 Lamport 因果 Smi 打包、链表邻居不可变 `ID` 共享 `tryShareNeighborId`、`Tagged` 预热 `OriginPair` 回退）；全量覆盖 `integrate`/`split`（含链接 `split(null)`）/`mergeWith`（含 `BIT14` 机会重压缩）/`set id` 的按需物化。
  - **同机 3 轮交错 A/B（`a333cfd` → `3a205a8`，`ALL_SHA_MATCH=true`）**：`doc1` `109.8→95.8 MB`（`-13.9 MB` / `-12.7%`，`EffItem` `120→99.4 B`，V1/V2 编码反快 `1.05×`）；`doc2` `128.2→112.7 MB`（`-15.5 MB` / `-12.1%`，`EffItem` `120→99.2 B`）；`doc3` `86.4→81.5 MB`（`-5.0 MB`，`EffItem` `96.0 B`）；`uint53_20k` `HeapNumber` 数 `57,443→30,208`（`-47.4%`）；`perf-gate` `13/13 PASS`（常驻堆 `10.11→8.83/8.77 MB`，较上游 `-44.7%/-45.4%`；`v1/v2.encodeCpuMs` `13.63/11.63 ms`；`3/3` SHA-256）；Native `353/353`、`wire-compat-oracle` `55/55`。
- **大文档 GC 与删除集合并 `GC-MERGE-1`（`e455750`，Suite `9at`，Audit R30 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-034`）**：
  - 延迟 `BIT11`（`gcPending`）GC 合并（`transaction-helpers.js` / `Transaction.js` / `Item.js` / `Doc.js`）：`ContentType#gc(..., deferGc=true)` 仅打 `BIT11` 并记录 `[min, maxEnd)` 到 `tr._gcMergeRanges`，由单遍有界 `mergeStructsFrom` / `flushGcMergeRanges` 直接合并为 `GC`，消除海量逐项 `findIndexSS` 与 ~400k 临时 `GC` 分配；公开 `tryGc` 以 `try...finally` 保证 `gcFilter` 抛错零 `BIT11` 泄漏。
  - 零闭包迭代 `ContentType#delete` / `ContentType#gc` / `hasProtectedDescendant`（模块级可重入栈、`defaultGcFilter` 快速路径、`addChangedTypeToTransaction` 去重、局部 DeleteSet 缓存）。
  - `IdRanges#_pending` 原地 introsort 溢出（`>=16` 无序对 + 后向邻接合并）、`mergeIdSets` 自底向上扁平两两淘汰赛（`K>=3`）+ `mergeTwoSortedIdRanges`（`K=2`）、零垃圾 `_diffSet` / `_intersectSets`（严守 `instanceof IdRanges && !_hasAttrs`）。
  - **同机 3 轮交错 A/B（`e9acc37` → `e455750`，100% SHA-256 精确一致）**：`doc1_del50` `242.2→158.6 ms (1.53×, -57.0% alloc)`、`doc2_del50` `443.9→235.3 ms (1.89×, cleanup 2.28×, -48.5% alloc)`、`doc2_del50_filter` `482.1→309.5 ms (1.56×)`、`undoClear_subtrees` `7.5→6.7 ms (-38.2% alloc)`、`mergeIdSets_800k` `151.7→25.0 ms (6.08×)`、`diffIntersect_400k` `36.0→21.2 ms (1.70×, -26.2% alloc)`、`heavyDel_mergeV2` `6.5→5.5 ms (-26.8% alloc)`；`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs` `-68.3%/-74.2%`，`v1/v2.coldLoadCpuMs` `-61.1%/-45.9%`，`3/3` SHA-256）；Native `353/353`、`wire-compat-oracle` `54/54`、`bug-reproducers` `92/93`（仅 `BUG-RT-2`）、双 fuzzer 全绿。
- **首次同步第二刀 `DIFF-STREAM-1`（`43f9ee3`，Suite `9as`，Audit R29 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-033`）**：
  - V1/V2 零 `Item` 流式 `diffUpdate`/`diffUpdateV2`、拆分按 client 的 `streamClientStructsV2` + 冷路径 `emitStraddleItemV2`、原始 UTF-8 + 8 字节展开 `_rawStrAscii` 快路径、冷热分离 RLE refill；V2 `0%` diff 加速 `1.80×–2.54×`（较 `6b75ca3` 累计 `2.77×–3.09×`），瞬时分配暴降 `-87.1%` 到 `-89.7%`（`127–185 MB → 16–24 MB`）。
- **首次同步第一刀 `ENCODE-V2-FAST`（`6fec7af`，Suite `9ar`，Audit R28 `APPROVE`，详数见 `HOURLY_BRIEF.md` 与 `DECISIONS.md` `D-032`）**：
  - 单遍直写 UTF-8 `Utf8ByteStream` + `createFastUpdateEncoderV2(largeHint)`（零 `sarr`/`ConsString`/`join`/两遍扫描，自动防 `1A-P1-3` 跨条目代理融合；公开 `new UpdateEncoderV2()` 保持 `_strBytes === null` 与 `stringEncoder` 100% 可观测并获 Node `Buffer` SIMD 加速）；内联 `writeVarUintFast`/`writeSignedVarIntFast`（保留 `-0` `[0x40]`）/`writeUintOptRleFast`/`writeIntDiffOptRleFast`/`writeRleUint8Fast` + 非 ASCII `writeFastVarString`/`writeFastAny`；单态 `writeFullClientStructsV2`/`writeStructV2Fast`（零 `ynode.js` 循环依赖、`structs[0]._clock` 保留、全 9 种 `Content*` + `GC` + `Skip` + `tailItem`/`tailStr`）接入全量/增量/`LazyStructWriter`/`transcodeV1ToV2`；优化 `writeDeleteSetFromStructStore`。
  - **同机交错 A/B（`6b75ca3` → `6fec7af`，3 份大文档 SHA-256 精确一致）**：V2 服务端全量编码 `doc1` **`193.8→91.2 ms (2.13×)`**、`doc2` **`531.4→211.4 ms (2.51×)`**、`doc3` **`210.5→106.6 ms (1.97×)`**，全面追平或反超 V1；无状态 `diffUpdateV2` 同步快 `1.30×–2.18×`；95% 重连 V2 编码快 `1.43×–1.88×`；`perf-gate` `v2.encodeCpuMs` `15.63→9.88 ms`（较上游 `-81.3%`，13/13 PASS，3/3 SHA-256）。
  - **全部门禁 (`6fec7af`)**：Native `353/353`、`wire-compat-oracle` `52/52`（含 Suite `9ar`）、`bug-reproducers` `92/93`（仅 `BUG-RT-2`）、双 fuzzer 全绿、`standard`/`tsc`/`dpdm` 0 错。
- **V2 编解码 & GC 老代码定向排查与原子修复整波（`e14f1a4..ab43adc`，10 个线协议无损实锤 Bug，Audit R27 `CLEAN`，详数见 `DECISIONS.md` `D-031`）**：
  - `e14f1a4`（`BUG-V2-AUDIT` 4/4）：修 `splitStringRight` & `ContentString#splice` 误杀孤立高代理后正常字符、`UpdateEncoderV2#writeString`/`writeKey` `sanitizeBoundarySurrogates` 防跨条目代理融合、`encodeStateAsUpdateV2` `instanceof` 保留子类 `pendingStructs`/`pendingDs`、`UpdateDecoderV2`/`resetUpdateDecoderV2` 拒绝非零 `featureFlag`。
  - `cf25784`（`BUG-GC-KEEP`，GC 1/6）：`Item#mergeWith` 要求 `BIT1`（`keep`）一致（保留 `right.keep = false` 维护 `_keptChildCounts`），`Item#gc` & `hasProtectedDescendant` 同步清 `BIT2` 对齐线解码 `ContentDeleted`。
  - `5496068`（`BUG-GC-FMT-DEL`，GC 2/6）：修 `gc: true` 下删除带格式文本/纯取消加粗在 `diffDocsToDelta(..., { renderer: null })` 与 `DiffRenderer#acceptAllChanges` 误删活字符的高危 Bug（新增 `_rehydratesDeleted` 能力位保护 `AbstractRenderer#hasItem` 契约、加固 `DiffRenderer#readContent` 混合前缀切分、`renderFormattedChildren` `_prevStore` 回查 + 绕过 `renderUnformattedChildren`）。
  - `9f45868`（`BUG-GC-REJECT`，GC 3/6）：`DiffRenderer#rejectChanges` 用 `IdSet`（`rehydratedDeletes`）追踪被临时恢复的 `ContentDeleted` 并在 `finally` 内无条件还原（分离空壳 `ContentType._item`、恢复 `ContentDeleted`、清 `BIT2 | BIT6`、保留 `.redone`），覆盖拆分、多跳 `.redone`、`withheldLive` 及异常路径。
  - `c5726e3`（`BUG-GC-RELPOS`，GC 4/6）：抽共享 `resolveRenderedItemClock` 供 `createRelativePositionFromTypeIndex` 与 `createRelativePositionsFromDeltaPositions` 共用，修 `createAbsolutePositionFromRelativePosition` 在 `mode === 1` 段内渲染偏移及 `rpos.item === null && assoc >= 0 && renderer !== null` 表尾渲染长度。
  - `6f42ba2`（`BUG-GC-SUBDOC`，GC 5/6）：`ContentDoc#delete` 同步清理 `transaction._subdocsLoaded` 且避免惰性分配 `_subdocsAdded`，`Doc#load` 守卫 `!item.deleted`。
  - `ab43adc`（`BUG-GC-ROOTJSON`，GC 6/6）：`relativePositionToJSON` 改 `rpos.tname != null`，保留默认空名根节点 `''`。
  - **全部门禁 (`ab43adc`)**：Native `353/353`、`wire-compat-oracle` `51/51`、`bug-reproducers` `92/93`（仅 `BUG-RT-2`）、两个 fuzzer 全绿、`perf-gate` `13/13 PASS`（`v1/v2.encodeCpuMs = 9.75/15.63 ms`，`v1/v2.coldLoadCpuMs = 109/140 ms`，`v1/v2.coldLoadAlloc = 16.44/16.70 MB`，`3/3` SHA-256 精确一致）、全新独立红队整波复审 R27 **`CLEAN`**。
- **大文档首次同步（Sync Step 1 & Step 2）实测（`bench_sync_step12.mjs`，`15b0a62` → 当前）**：
  - 首次全量连接（Step 2 编码 + 应用）：V1 `doc1` **`2.31s→0.69s (3.33×)`**、`doc2` **`2.64s→1.00s (2.63×)`**、`doc3` **`0.78s→0.57s (1.37×)`**；V2 `doc1` **`2.19s→0.94s (2.33×)`**、`doc2` **`2.56s→1.28s (1.99×)`**、`doc3` **`0.87s→0.67s (1.30×)`**。
  - 挖出大瓶颈：V2 服务端全量编码比 V1 慢 `2.7×–3.6×`（`UpdateEncoderV2#toUint8Array` 占 21.4%–25.8% CPU，`doc3` 上 `utf8ByteLengthNative` 另占 18.4%），无状态 V2 提 SV 在 `doc3` 上 33%–40% 浪费在多余 `decodeUTF8`。
- **内存与增量同步整轮（`1fd539e..53f4296`，Audit R20–R22 `CLEAN`）+ 大文档冷加载整波（`5867917..e6037f2`，Audits R23–R26 `CLEAN`）**：详见 `DECISIONS.md` `D-029` / `D-030`。

## 当前挂起与后续队列（待用户拍板）
1. **工作区与子代理状态**：工作区干净；按 `D:\oss-labs\SUBAGENT_POLICY.md` **保留 `Sync V2 Encode Reviewer`（`7e26739f-fe92-417a-9a90-afe76287f834`，`DiffReviewer`）继续复用**（已完成 Audits R28–R42，全部 `APPROVE`）；15 分钟静默心跳守护任务（`task-4277`）正在运行。**双线并行节奏（用户 2026-12-02 指示）**：等红队审查结论期间不干等，先行推进下一块不相关方向的研究/设计与基线画像。
2. **下一步已锁定（`INTERACTIVE-8`）**：`AttributionsRenderer` 归因/历史时光机渲染加速（零分配单区间 `IdMap`/`IdSet` 查询、归因对象记忆化、连续同格式同归因文本合并）、单遍 `YNode#clone()`（消除 `toDeltaDeep` + `applyDelta` 双重深拷贝）、零包装 `typeListGet`（`YNode#get`）。
3. **上游 PR 草稿**：已拆为 4 份独立本地 PR 草稿放在 `pr-drafts/`（`README.md` 共用背景 + `01-encode-v2-fast.md` / `02-diff-stream-1.md` / `03-gc-merge-1.md` / `04-mem-item-1.md`，仅本地落盘，未推）。
4. **3 项涉及上游线协议/公开 API 取舍的静默丢数据问题**（`lib0` `readAny` 无 `Date` / `BigUint64` 标签）：`Date → {}`、超 `int64` `BigInt` 截断回绕、V2/V1 `ContentFormat`/`ContentEmbed`（`NaN`/`Uint8Array`/`BigInt`）差异 — 待用户决定是否 fail-fast 抛错或保持上游静默兼容。
5. **已缓存的大文档基准与二进制样本**：
   - 样本目录：`C:\Users\hezha\.gemini\antigravity-cli\brain\2b5b5edc-ca2d-462c-af59-1d3c418a876d\scratch\cold_fixtures\`（`doc1` / `doc2` / `doc3` + `manifest.json`）。
   - 基准脚本目录：`C:\Users\hezha\.gemini\antigravity-cli\brain\532c3148-42d6-4f8e-bbc7-f25c7d317c85\scratch\`（`bench_cold_wave_ab.mjs`、`bench_sync_step12.mjs`、`bench_diff_stream.mjs`、`bench_sync_alloc.mjs`、`bench_gc_merge.mjs`、`bench_mem_item.mjs`、`bench_typing_latency.mjs`、`profile_gc_ds_heap.mjs`）。

## 踩过的坑（避免重踩）
- **`NODE_ENV` 陷阱**：跑 `wire-compat-oracle.js`、`perf-gate.js` 和基准前必须清除 `Env:NODE_ENV`（`development` 会触发 `lib0/delta` `deepFreeze` 在 `Uint8Array` 上抛错）；**仅**在跑 `tests/index.js` 时设为 `development` 并在 `finally` 中清除。
- **主机资源互斥（`D-001`）**：严格一次只跑一个重型进程；子代理只做只读审查/设计，禁止跑测试或修改文件。
- **`bug-reproducers.js --report` 必须检查 `Summary:`**：唯一允许的已知延后失败是 `BUG-RT-2`（当前 `92 passed, 1 failed`）。
- **V8 语义陷阱**：
  - 禁止用 `ConsString + indexOf` 技巧去断 V8 `SlicedString` 引用（TurboFan 会 DCE 掉 `indexOf` 导致 post-JIT 仍钉住 73 MB 堆）。
  - 禁止用 `new Array(cap); arr.length = 0` 预分配（V8 会丢弃 backing store），需用 `new Array(cap).fill(null)` + 独立写游标并防止 `endBatch()` 留下 `null` 或空数组。
  - `new Doc()` 构造自带 `'load'` 与 `'sync'` 两个 listener（`doc._observers.size === 2`），判断无事务观察者必须显式检查 9 个带 `Transaction` 的事件名。
  - `getMissing` 在 `hasOrigin && hasRightOrigin` 时绝不能在确认 `rightOrigin` 存在前 split `origin`；`_resolveCleanStartRaw` 会 split `GC`，`_resolveCleanEndRaw` 绝不 split `GC`。
  - `AbstractRenderer` 契约：自定义子类从 `hasItem` 返回 `0` 时绝不可强行路由到 `readContent`，需用显式能力位（如 `_rehydratesDeleted`）；且 `RelativePosition.js` 与 `position-helpers.js` 必须共享 `resolveRenderedItemClock`。
- **线格式与门禁铁律**：13/13 SHA-256 指纹必须位级一致（10 个在 `wire-compat-oracle.js`，3 个在 `perf-gate.js`）；零新依赖、零循环依赖、零 `@ts-ignore`/`eslint-disable`/`any` 回归、`perf-gate` 回归门 `<= 5%`。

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
- Plus 10 locked digests in `tests/lab/wire-compat-oracle.js` (`55/55 PASS` as of `3a205a8`).

## 5. Today's 4-Cut PR Wave & Retained Subagents (2026-12-02)
- **4-Cut PR Wave Complete (`6fec7af` `ENCODE-V2-FAST` + `43f9ee3` `DIFF-STREAM-1` + `e455750` `GC-MERGE-1` + `3a205a8` `MEM-ITEM-1`, Audits R28–R31 APPROVE; 4 independent drafts in `pr-drafts/`)**:
  - Stateful V2 full encode: `1.84×–2.51×` faster (`-73%` to `-88%` transient alloc, `28–53 MB → 6–8 MB`), matching/beating V1 on all 3 tens-of-MB fixtures.
  - Stateless `diffUpdateV2` `0%`: `1.80×–2.54×` vs `d95e7ad` (`2.77×–3.09×` cumulative vs `6b75ca3`), slashing transient heap alloc by **`-87%` to `-90%`** (`127–185 MB → 16–24 MB`); V1 `0%` diff `-63%` to `-87%` alloc.
  - Large-doc GC & DeleteSet merge (`GC-MERGE-1`): `doc1_del50` `1.53×` (`-57.0%` alloc), `doc2_del50` `1.89×` (`cleanup` `2.28×`, `-48.5%` alloc), `mergeIdSets_800k` **`6.08×`** (`151.7 → 25.0 ms`), `diffIntersect_400k` `1.70×` (`-26.2%` alloc).
  - Large-doc retained heap (`MEM-ITEM-1`): `Item` `120 B → 96 B` base (`EffItem` `96–99.4 B`), saving **`-13.9 MB`** (`-12.7%`, V1/V2 encode `1.05×` faster) on `doc1`, **`-15.5 MB`** (`-12.1%`) on `doc2`, **`-5.0 MB`** on `doc3`, `perf-gate` retained heap `10.11 → 8.83/8.77 MB` (`-45.4%` vs upstream), and cutting `uint53` `HeapNumber`s by `-47.4%`.
  - Key lessons: (a) keep Phase 1 / Phase 2 / cold helpers separate and avoid duplicating encoder calls across branches inside large loops (TurboFan inlining budget); (b) bottom-up flat pairwise tournament beats 5-array min-heap by `6×` on overlapping DeleteSets (`25 ms` vs `151 ms`); (c) Lamport causality guarantees `dR >= 0` `100%` of the time (enabling unsigned 11/19-bit positive 30-bit Smi packing), and `91%–99%` of cross-client `rightOrigin` `ID`s match linked neighbors.
- **Retained Subagent**: `Sync V2 Encode Reviewer` (`7e26739f-fe92-417a-9a90-afe76287f834`, `DiffReviewer`, read-only) — completed Audits R28, R29, R30, & R31 cleanly; keep alive per `D:\oss-labs\SUBAGENT_POLICY.md`.
- **Subagent Policy (2026-12-02)**: 每个角色一个长期会话，**不按时间轮换**；只有上下文吃紧、连续两轮零产出、角色换赛道这三种情况才换，换之前在 MEMORY.md 写交接。详见 `D:\oss-labs\SUBAGENT_POLICY.md`。
