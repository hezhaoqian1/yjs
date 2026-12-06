import * as time from 'lib0/time'
import * as array from 'lib0/array'
import * as binary from 'lib0/binary'
import * as logging from 'lib0/logging'
import * as math from 'lib0/math'
import { ObservableV2 } from 'lib0/observable'

import { createIdSet, mergeIdSets, iterateStructsByIdSet, iterateStructsByIdSetWithoutSplits, diffIdSet, intersectSets } from './ids.js'
import { Item, createItemRaw, ContentType, ContentDeleted, ContentFormat, getItemOriginClient, getItemOriginClock, hasKeptChildren, evictParentSearchMarkersForFormat, clearParentSearchMarkers } from '../structs/Item.js'

import { transact } from './Transaction.js'
import { createID } from './ID.js'
import { isParentOf } from './isParentOf.js'
import { findIndexSS, getItemCleanStartRaw, getItemCleanEndRaw, equalFormats } from './transaction-helpers.js'
import { Doc } from './Doc.js'
import { YNode } from '../ynode.js'

/**
 * Registry of active UndoManagers per Doc so clearing or destroying one stack/UndoManager
 * never strips `keep = true` from items or ancestors still needed by another stack or UndoManager.
 *
 * @type {WeakMap<Doc, Set<UndoManager>>}
 */
const docUndoManagers = new WeakMap()

/**
 * @typedef {{ key: string, parent: YNode, val: any, openerClient: number, openerClock: number }} RemoteDeletedCloserRec
 */

/**
 * Private per-`StackItem` closing `ContentFormat` provenance recorded at capture/undo/redo time
 * (zero `StackItem` shape changes, zero leaks when a `StackItem` is collected).
 *
 * @type {WeakMap<StackItem, { closers: IdSet | null, closersByKey: Map<string, IdSet> | null, deletedClosers: IdSet | null, remoteDeletedCloserVals: Map<number, Map<number, RemoteDeletedCloserRec>> | null, hasFormats: boolean, hasFormatDeletes: boolean }>}
 */
const stackItemFormatMeta = new WeakMap()

/**
 * `YNode` parents onto which `redoItem` has integrated at least one redone map attribute.
 * Enables an O(1) fast-path skip in `recordConcurrentMapConflicts` on parents with no map redos.
 *
 * @type {WeakSet<YNode>}
 */
const parentsWithRedoneMapItems = new WeakSet()

/**
 * Shared read-only empty `Set<Item>` sentinel passed to `redoItem` on single-item redos.
 * @type {Set<Item>}
 */
const EMPTY_ITEM_SET = new Set()

/**
 * Default `UndoManagerOptions#captureTransaction` predicate so the default case can skip
 * an indirect closure call per transaction.
 *
 * @param {Transaction} _tr
 * @return {boolean}
 */
const defaultCaptureTransaction = _tr => true

export class StackItem {
  /**
   * @param {IdSet} insertions
   * @param {IdSet} deletions
   */
  constructor (insertions, deletions) {
    /**
     * Backing field for {@link StackItem#inserts} (`null` while represented inline in
     * `_insClient`/`_insClock`/`_insLen` prior to first external read).
     * @type {IdSet | null}
     */
    this._inserts = insertions
    /** @type {number} */
    this._insClient = -1
    /** @type {number} */
    this._insClock = 0
    /** @type {number} */
    this._insLen = 0
    /**
     * Backing field for {@link StackItem#deletes} (`null` while empty or represented inline in
     * `_delClient`/`_delClock`/`_delLen` prior to first external read).
     * @type {IdSet | null}
     */
    this._deletes = deletions
    /** @type {number} */
    this._delClient = -1
    /** @type {number} */
    this._delClock = 0
    /** @type {number} */
    this._delLen = 0
    /**
     * Backing field for {@link StackItem#meta} (lazily allocated on first access).
     * @type {Map<any, any> | null}
     */
    this._meta = null
  }

  /**
   * @type {IdSet}
   */
  get inserts () {
    let is = this._inserts
    if (is === null) {
      is = createIdSet()
      if (this._insClient !== -1) {
        is.add(this._insClient, this._insClock, this._insLen)
        this._insClient = -1
      }
      this._inserts = is
    }
    return is
  }

  /**
   * @param {IdSet} v
   */
  set inserts (v) {
    this._insClient = -1
    this._inserts = v
  }

  /**
   * @type {IdSet}
   */
  get deletes () {
    let ds = this._deletes
    if (ds === null) {
      ds = createIdSet()
      if (this._delClient !== -1) {
        ds.add(this._delClient, this._delClock, this._delLen)
        this._delClient = -1
      }
      this._deletes = ds
    }
    return ds
  }

  /**
   * @param {IdSet} v
   */
  set deletes (v) {
    this._delClient = -1
    this._deletes = v
  }

  /**
   * Use this to save and restore metadata like selection range
   *
   * @type {Map<any, any>}
   */
  get meta () {
    return this._meta ?? (this._meta = new Map())
  }

  /**
   * @param {Map<any, any>} v
   */
  set meta (v) {
    this._meta = v
  }
}

/**
 * Check whether `(client, clock)` was inserted by `stackItem` without materializing `_inserts`
 * on single-range stack items.
 *
 * @param {StackItem} stackItem
 * @param {number} client
 * @param {number} clock
 * @return {boolean}
 */
const stackItemHasInsert = (stackItem, client, clock) => {
  const ins = stackItem._inserts
  if (ins !== null) return ins.has(client, clock)
  return stackItem._insClient === client && clock >= stackItem._insClock && clock < stackItem._insClock + stackItem._insLen
}

/**
 * Check whether `[clock, clock + len)` for `client` is completely covered by `stackItem.inserts`
 * without materializing `_inserts`.
 *
 * @param {StackItem} stackItem
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {boolean}
 */
const stackItemCoversInsert = (stackItem, client, clock, len) => {
  const ins = stackItem._inserts
  if (ins !== null) return ins.covers(client, clock, len)
  return stackItem._insClient === client && clock >= stackItem._insClock && clock + len <= stackItem._insClock + stackItem._insLen
}

/**
 * Check whether `(client, clock)` was deleted by `stackItem` without materializing `_deletes`
 * on single-range stack items.
 *
 * @param {StackItem} stackItem
 * @param {number} client
 * @param {number} clock
 * @return {boolean}
 */
const stackItemHasDelete = (stackItem, client, clock) => {
  const del = stackItem._deletes
  if (del !== null) return del.has(client, clock)
  return stackItem._delClient === client && clock >= stackItem._delClock && clock < stackItem._delClock + stackItem._delLen
}

/**
 * Check whether `[clock, clock + len)` for `client` is completely covered by `stackItem.deletes`
 * without materializing `_deletes`.
 *
 * @param {StackItem} stackItem
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {boolean}
 */
const stackItemCoversDelete = (stackItem, client, clock, len) => {
  const del = stackItem._deletes
  if (del !== null) return del.covers(client, clock, len)
  return stackItem._delClient === client && clock >= stackItem._delClock && clock + len <= stackItem._delClock + stackItem._delLen
}

/**
 * Create a `StackItem` with optional inline single-range `inserts` (`insertions === null`) and
 * optional inline single-range or lazy empty `deletes` (`deletions === null`). Because the first
 * property read of `StackItem#inserts` / `StackItem#deletes` materializes the backing `IdSet`,
 * subsequent `captureTimeout` merges detect any external reference in O(1) and allocate a fresh `IdSet`.
 *
 * @param {IdSet | null} insertions
 * @param {number} insClient
 * @param {number} insClock
 * @param {number} insLen
 * @param {IdSet | null} deletions
 * @param {number} [delClient=-1]
 * @param {number} [delClock=0]
 * @param {number} [delLen=0]
 * @return {StackItem}
 */
const createInternalStackItem = (insertions, insClient, insClock, insLen, deletions, delClient = -1, delClock = 0, delLen = 0) => {
  const item = new StackItem(/** @type {any} */ (insertions), /** @type {any} */ (deletions))
  item._insClient = insClient
  item._insClock = insClock
  item._insLen = insLen
  item._delClient = delClient
  item._delClock = delClock
  item._delLen = delLen
  return item
}

/**
 * Normalize `UndoManager#maxStackSize` to a non-negative integer or `Infinity`.
 *
 * @param {number} maxStackSize
 * @return {number}
 */
const normalizeMaxStackSize = maxStackSize =>
  maxStackSize === Infinity ? Infinity : (Number.isFinite(maxStackSize) && maxStackSize > 0 ? math.floor(maxStackSize) : 0)

/**
 * Safely resolve `item.redone` to the next `Item` in `store`, or `null` if none / GC'd / out of bounds.
 *
 * @param {StructStore} store
 * @param {Item} item
 * @return {Item|null}
 */
const getNextRedoneItem = (store, item) => {
  const nextId = item.redone
  if (nextId === null) {
    return null
  }
  const structs = store.clients.get(nextId.client)
  if (structs === undefined || structs.length === 0) {
    return null
  }
  const lastStruct = structs[structs.length - 1]
  if (nextId.clock < structs[0]._clock || nextId.clock >= lastStruct._clock + lastStruct.length) {
    return null
  }
  const next = store.getRaw(nextId.client, nextId.clock)
  return next.isItem ? /** @type {Item} */ (next) : null
}

/**
 * Check whether `type` or any restored `YNode` along its `_item.redone` chain is present in
 * `changedParentTypes` (traversing intermediate GC'd `ContentDeleted` hops that preserve `.redone`).
 *
 * @param {StructStore} store
 * @param {YNode} type
 * @param {Map<YNode, Array<YEvent<any>>>} changedParentTypes
 * @return {boolean}
 */
const typeOrRedoneInMap = (store, type, changedParentTypes) => {
  if (changedParentTypes.has(type)) {
    return true
  }
  /** @type {Item|null} */
  let parentItem = type._item
  while (parentItem !== null && parentItem.redone !== null) {
    parentItem = getNextRedoneItem(store, parentItem)
    if (parentItem === null) {
      break
    }
    const pc = parentItem._content
    if (typeof pc !== 'string' && pc instanceof ContentType && changedParentTypes.has(pc.type)) {
      return true
    }
  }
  return false
}

/**
 * Check whether `type` or any restored `YNode` along its `_item.redone` chain is an ancestor of
 * `item` (traversing intermediate GC'd `ContentDeleted` hops that preserve `.redone`).
 *
 * @param {StructStore} store
 * @param {YNode} type
 * @param {Item} item
 * @return {boolean}
 */
const isParentOrRedoneOf = (store, type, item) => {
  if (isParentOf(type, item)) {
    return true
  }
  /** @type {Item|null} */
  let parentItem = type._item
  while (parentItem !== null && parentItem.redone !== null) {
    parentItem = getNextRedoneItem(store, parentItem)
    if (parentItem === null) {
      break
    }
    const pc = parentItem._content
    if (typeof pc !== 'string' && pc instanceof ContentType && isParentOf(pc.type, item)) {
      return true
    }
  }
  return false
}

/**
 * Check whether `item` falls inside `scope` (matching `doc`, any `YNode` in `scope`, or any
 * restored successor along a scoped `YNode`'s `_item.redone` chain).
 *
 * @param {Doc} doc
 * @param {Array<YNode | Doc>} scope
 * @param {Item} item
 * @return {boolean}
 */
const isItemInScope = (doc, scope, item) => {
  const store = doc.store
  for (let i = 0; i < scope.length; i++) {
    const type = scope[i]
    if (type === doc || (type instanceof YNode && isParentOrRedoneOf(store, type, item))) {
      return true
    }
  }
  return false
}

/**
 * Check whether `candidate` equals `target` or any ancestor of `target`.
 *
 * @param {YNode} target
 * @param {YNode} candidate
 * @return {boolean}
 */
const isNodeInAncestorChain = (target, candidate) => {
  /** @type {YNode | null} */
  let curr = target
  while (curr !== null) {
    if (curr === candidate) {
      return true
    }
    curr = curr._item !== null ? /** @type {YNode} */ (curr._item.parent) : null
  }
  return false
}

/**
 * Check whether `type` or any restored `YNode` along its `_item.redone` chain equals `target` or
 * any ancestor of `target` (allocation-free equivalent of `typeOrRedoneInMap` for single-target
 * transactions with deferred `changedParentTypes`).
 *
 * @param {StructStore} store
 * @param {YNode} type
 * @param {YNode} target
 * @return {boolean}
 */
const typeOrRedoneMatchesTarget = (store, type, target) => {
  if (isNodeInAncestorChain(target, type)) {
    return true
  }
  /** @type {Item|null} */
  let parentItem = type._item
  while (parentItem !== null && parentItem.redone !== null) {
    parentItem = getNextRedoneItem(store, parentItem)
    if (parentItem === null) {
      break
    }
    const pc = parentItem._content
    if (typeof pc !== 'string' && pc instanceof ContentType && isNodeInAncestorChain(target, pc.type)) {
      return true
    }
  }
  return false
}

/**
 * Check whether any type in `scope` (or a restored successor along its `_item.redone` chain)
 * appears in `changedParentTypes`.
 *
 * @param {Doc} doc
 * @param {Array<YNode | Doc>} scope
 * @param {Map<YNode, Array<YEvent<any>>>} changedParentTypes
 * @return {boolean}
 */
const isScopeChanged = (doc, scope, changedParentTypes) => {
  if (changedParentTypes.size === 0) {
    return false
  }
  const store = doc.store
  for (let i = 0; i < scope.length; i++) {
    const type = scope[i]
    if (type === doc || (type instanceof YNode && typeOrRedoneInMap(store, type, changedParentTypes))) {
      return true
    }
  }
  return false
}

/**
 * Check whether any type in `scope` was affected by `transaction` without materializing
 * `transaction.changedParentTypes` when deferred in `_singleCptEvent` or `_observersSkipped`.
 *
 * @param {Doc} doc
 * @param {Array<YNode | Doc>} scope
 * @param {Transaction} transaction
 * @return {boolean}
 */
const isScopeChangedTransaction = (doc, scope, transaction) => {
  if (transaction._changedParentTypes !== null) {
    return isScopeChanged(doc, scope, transaction._changedParentTypes)
  }
  const singleEv = transaction._singleCptEvent
  if (singleEv !== null) {
    const target = singleEv.target
    const store = doc.store
    for (let i = 0; i < scope.length; i++) {
      const type = scope[i]
      if (type === doc || (type instanceof YNode && typeOrRedoneMatchesTarget(store, type, target))) {
        return true
      }
    }
    return false
  }
  if (transaction._observersSkipped) {
    const ch = transaction._changed
    const store = doc.store
    if (ch === null) {
      const target = transaction._changedType
      if (target === null) {
        return false
      }
      for (let i = 0; i < scope.length; i++) {
        const type = scope[i]
        if (type === doc || (type instanceof YNode && typeOrRedoneMatchesTarget(store, type, target))) {
          return true
        }
      }
      return false
    }
    if (ch.size === 0) {
      return false
    }
    for (const target of ch.keys()) {
      for (let i = 0; i < scope.length; i++) {
        const type = scope[i]
        if (type === doc || (type instanceof YNode && typeOrRedoneMatchesTarget(store, type, target))) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * Mark every deleted in-scope `Item` in `deleteSet` (or a single inline range
 * `[singleDelClock, singleDelClock + singleDelLen)` on `singleDelClient`) as `keep = true` so
 * GC does not reclaim it while referenced by an undo/redo stack item. When `markBoundary` is true
 * (bounded `maxStackSize` under `doc.gc === true`), stamps `binary.BIT9` on the leading item of
 * each contiguous kept range unless the immediately preceding clock `(client, clock - 1)` was
 * already deleted by the same `StackItem` (`sameOpDeletes` or `sameOpDel*`), preventing
 * cross-`StackItem` tombstone merges across both new and `captureTimeout`-merged transactions
 * while preserving intra-`StackItem` compaction.
 *
 * @param {Transaction} transaction
 * @param {Array<YNode | Doc>} scope
 * @param {IdSet} deleteSet
 * @param {boolean} [markBoundary=false]
 * @param {IdSet | null} [sameOpDeletes=null]
 * @param {number} [singleDelClient=-1]
 * @param {number} [singleDelClock=0]
 * @param {number} [singleDelLen=0]
 * @param {number} [sameOpDelClient=-1]
 * @param {number} [sameOpDelClock=0]
 * @param {number} [sameOpDelLen=0]
 */
const keepDeletedItemsInScope = (
  transaction,
  scope,
  deleteSet,
  markBoundary = false,
  sameOpDeletes = null,
  singleDelClient = -1,
  singleDelClock = 0,
  singleDelLen = 0,
  sameOpDelClient = -1,
  sameOpDelClock = 0,
  sameOpDelLen = 0
) => {
  const doc = transaction.doc
  if (singleDelClient !== -1) {
    const structs = doc.store.clients.get(singleDelClient)
    if (structs === undefined || structs.length === 0) return
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const nextClock = lastStruct._clock + lastStruct.length
    const startClock = math.max(singleDelClock, firstClock)
    const endClock = math.min(singleDelClock + singleDelLen, nextClock)
    if (startClock >= endClock) return
    let si = findIndexSS(structs, startClock)
    if (structs[si].isItem && structs[si]._clock < startClock) {
      getItemCleanStartRaw(transaction, singleDelClient, startClock)
      si = findIndexSS(structs, startClock)
    }
    let lastEnd = -1
    while (si < structs.length) {
      let struct = structs[si]
      if (struct._clock >= endClock) break
      if (struct.isItem && struct._clock + struct.length > endClock) {
        struct = getItemCleanEndRaw(transaction, doc.store, singleDelClient, endClock - 1)
      }
      if (struct.isItem) {
        const item = /** @type {Item} */ (struct)
        if (isItemInScope(doc, scope, item)) {
          keepItem(item, true)
          if (
            markBoundary &&
            item._clock !== lastEnd &&
            (item._clock === 0 || (
              (sameOpDeletes === null || !sameOpDeletes.has(singleDelClient, item._clock - 1)) &&
              !(sameOpDelClient === singleDelClient && item._clock - 1 >= sameOpDelClock && item._clock - 1 < sameOpDelClock + sameOpDelLen)
            ))
          ) {
            item.info |= binary.BIT9
          }
          lastEnd = item._clock + item.length
        }
      }
      si++
    }
    return
  }
  let lastClient = -1
  let lastEnd = -1
  iterateStructsByIdSet(transaction, deleteSet, /** @param {Item|GC} item */ item => {
    if (item instanceof Item && isItemInScope(doc, scope, item)) {
      keepItem(item, true)
      if (
        markBoundary &&
        (item._client !== lastClient || item._clock !== lastEnd) &&
        (item._clock === 0 || (
          (sameOpDeletes === null || !sameOpDeletes.has(item._client, item._clock - 1)) &&
          !(sameOpDelClient === item._client && item._clock - 1 >= sameOpDelClock && item._clock - 1 < sameOpDelClock + sameOpDelLen)
        ))
      ) {
        item.info |= binary.BIT9
      }
      lastClient = item._client
      lastEnd = item._clock + item.length
    }
  })
}

/**
 * Record deleted in-scope map attribute items from a cleared-target undo transaction into
 * `targetIdSet` (`um._evictedRedoDeletes`).
 *
 * @param {Doc} doc
 * @param {Array<YNode | Doc>} scope
 * @param {IdSet} deleteSet
 * @param {IdSet} targetIdSet
 */
const recordEvictedRedoMapDeletes = (doc, scope, deleteSet, targetIdSet) => {
  iterateStructsByIdSetWithoutSplits(doc.store, deleteSet, (struct, offset, len) => {
    if (struct.isItem && /** @type {Item} */ (struct).parentSub !== null && isItemInScope(doc, scope, /** @type {Item} */ (struct))) {
      targetIdSet.add(struct._client, struct._clock + offset, len)
    }
  })
}

/**
 * Test whether a candidate `StackItem#deletes` `IdSet` overlaps the coarse per-client bounding box
 * of `unkeptIds` without allocating.
 *
 * @param {IdSet} del
 * @param {number} singleClient
 * @param {number} singleMin
 * @param {number} singleMax
 * @param {Map<number, { min: number, max: number }> | null} multiBounds
 * @return {boolean}
 */
const deletesOverlapBounds = (del, singleClient, singleMin, singleMax, multiBounds) => {
  if (del.clients.size === 0) {
    return false
  }
  if (multiBounds === null) {
    const ranges = del.clients.get(singleClient)
    if (ranges === undefined) {
      return false
    }
    const ids = ranges.getIds()
    if (ids.length === 0) {
      return false
    }
    const last = ids[ids.length - 1]
    return last.clock + last.len > singleMin && ids[0].clock < singleMax
  }
  if (del.clients.size <= multiBounds.size) {
    for (const [client, ranges] of del.clients) {
      const b = multiBounds.get(client)
      if (b === undefined) continue
      const ids = ranges.getIds()
      if (ids.length === 0) continue
      const last = ids[ids.length - 1]
      if (last.clock + last.len > b.min && ids[0].clock < b.max) {
        return true
      }
    }
  } else {
    for (const [client, b] of multiBounds) {
      const ranges = del.clients.get(client)
      if (ranges === undefined) continue
      const ids = ranges.getIds()
      if (ids.length === 0) continue
      const last = ids[ids.length - 1]
      if (last.clock + last.len > b.min && ids[0].clock < b.max) {
        return true
      }
    }
  }
  return false
}

/**
 * Re-apply `keep = true` only on remaining `StackItem`s across active `UndoManager`s on `doc`
 * whose `deletes` overlap `unkeptIds`. Under `doc.gc === true`, splits only the exact sub-ranges
 * still owned by surviving `StackItem`s so evicted/unowned halves stay `keep = false` for GC.
 * When `skipUm` is non-null (no unkept struct extended beyond `releasedDeletes` and no ancestor
 * was unkept), skips scanning `skipUm`'s own stacks because per-`UndoManager` `StackItem#deletes`
 * are pairwise disjoint across transactions.
 *
 * @param {Transaction} tr
 * @param {Doc} doc
 * @param {IdSet} unkeptIds
 * @param {number} singleClient
 * @param {number} singleMin
 * @param {number} singleMax
 * @param {Map<number, { min: number, max: number }> | null} multiBounds
 * @param {UndoManager | null} [skipUm=null]
 */
const rekeepOverlappingUndoManagers = (tr, doc, unkeptIds, singleClient, singleMin, singleMax, multiBounds, skipUm = null) => {
  const ums = docUndoManagers.get(doc)
  if (ums === undefined) {
    return
  }
  const store = doc.store
  const gcEnabled = doc.gc
  const singleUnkeptRanges = multiBounds === null ? unkeptIds.clients.get(singleClient)?.getIds() : undefined
  const isSingleUnkeptRange = singleUnkeptRanges !== undefined && singleUnkeptRanges.length === 1
  const uStart = isSingleUnkeptRange ? singleUnkeptRanges[0].clock : 0
  const uEnd = isSingleUnkeptRange ? uStart + singleUnkeptRanges[0].len : 0
  for (const otherUm of ums) {
    if (otherUm === skipUm) {
      continue
    }
    /** @type {IdSet | null} */
    let rekeepSet = null
    /** @type {Array<IdSet> | null} */
    let overlappingDels = null
    /** @type {IdSet | null} */
    let overlappingInline = null
    let fullyCovered = false
    for (let si = 0; si < 2 && !fullyCovered; si++) {
      const stack = si === 0 ? otherUm.undoStack : otherUm.redoStack
      if (isSingleUnkeptRange) {
        for (let i = 0; i < stack.length; i++) {
          const item = stack[i]
          const del = item._deletes
          if (del === null) {
            if (item._delClient !== singleClient) continue
            const rStart = item._delClock
            const rEnd = rStart + item._delLen
            if (rEnd <= uStart || rStart >= uEnd) continue
            const ovStart = rStart > uStart ? rStart : uStart
            const ovEnd = rEnd < uEnd ? rEnd : uEnd
            if (rekeepSet === null) {
              rekeepSet = createIdSet()
            }
            rekeepSet.add(singleClient, ovStart, ovEnd - ovStart)
            if (ovStart === uStart && ovEnd === uEnd) {
              fullyCovered = true
              break
            }
            continue
          }
          if (del.clients.size === 0) continue
          const ranges = del.clients.get(singleClient)
          if (ranges === undefined) continue
          const ids = ranges.getIds()
          const idsLen = ids.length
          if (idsLen === 0) continue
          const last = ids[idsLen - 1]
          if (last.clock + last.len <= uStart || ids[0].clock >= uEnd) continue
          for (let ri = 0; ri < idsLen; ri++) {
            const r = ids[ri]
            const ovStart = r.clock > uStart ? r.clock : uStart
            const ovEnd = (r.clock + r.len) < uEnd ? (r.clock + r.len) : uEnd
            if (ovEnd > ovStart) {
              if (rekeepSet === null) {
                rekeepSet = createIdSet()
              }
              rekeepSet.add(singleClient, ovStart, ovEnd - ovStart)
              if (ovStart === uStart && ovEnd === uEnd) {
                fullyCovered = true
                break
              }
            }
          }
          if (fullyCovered) break
        }
      } else {
        for (let i = 0; i < stack.length; i++) {
          const item = stack[i]
          const del = item._deletes
          if (del === null) {
            const dc = item._delClient
            if (dc === -1) continue
            const rStart = item._delClock
            const rEnd = rStart + item._delLen
            let overlaps = false
            if (multiBounds === null) {
              overlaps = dc === singleClient && rEnd > singleMin && rStart < singleMax
            } else {
              const b = multiBounds.get(dc)
              overlaps = b !== undefined && rEnd > b.min && rStart < b.max
            }
            if (overlaps) {
              if (overlappingInline === null) {
                overlappingInline = createIdSet()
              }
              overlappingInline.add(dc, rStart, item._delLen)
            }
            continue
          }
          if (!deletesOverlapBounds(del, singleClient, singleMin, singleMax, multiBounds)) {
            continue
          }
          if (overlappingDels === null) {
            overlappingDels = [del]
          } else {
            overlappingDels.push(del)
          }
        }
      }
    }
    if (!isSingleUnkeptRange && (overlappingDels !== null || overlappingInline !== null)) {
      let mergedOverlaps
      if (overlappingDels === null) {
        mergedOverlaps = /** @type {IdSet} */ (overlappingInline)
      } else if (overlappingInline === null) {
        mergedOverlaps = overlappingDels.length === 1 ? overlappingDels[0] : mergeIdSets(overlappingDels)
      } else {
        overlappingDels.push(overlappingInline)
        mergedOverlaps = mergeIdSets(overlappingDels)
      }
      rekeepSet = intersectSets(mergedOverlaps, unkeptIds)
    }
    if (rekeepSet === null || rekeepSet.isEmpty()) {
      continue
    }
    const scope = otherUm.scope
    if (gcEnabled) {
      const markBoundary = normalizeMaxStackSize(otherUm.maxStackSize) < Infinity
      iterateStructsByIdSet(tr, rekeepSet, item => {
        if (item instanceof Item && isItemInScope(doc, scope, item)) {
          keepItem(item, true)
          if (markBoundary) {
            item.info |= binary.BIT9
          }
        }
      })
    } else {
      iterateStructsByIdSetWithoutSplits(store, rekeepSet, struct => {
        if (struct.isItem && isItemInScope(doc, scope, /** @type {Item} */ (struct))) {
          keepItem(/** @type {Item} */ (struct), true)
        }
      })
    }
  }
}

/**
 * Release `keep = true` for a single `StackItem` without allocating a wrapper `[stackItem]` array,
 * and without allocating `unkeptIds` when `um` is the only active `UndoManager` on `doc` and no
 * unkept struct extends beyond the released range (or unkeeps an ancestor).
 *
 * @param {Transaction} tr
 * @param {UndoManager} um
 * @param {StackItem} stackItem
 * @param {IdSet | null} [recordMapDeletes=null]
 */
const releaseSingleStackItem = (tr, um, stackItem, recordMapDeletes = null) => {
  const del = stackItem._deletes
  if (del === null) {
    if (stackItem._delClient === -1) {
      return
    }
    releaseInlineRange(tr, um, stackItem._delClient, stackItem._delClock, stackItem._delLen, recordMapDeletes)
    return
  }
  if (del.clients.size === 0) {
    return
  }
  releaseDeleteIdSet(tr, um, del, recordMapDeletes)
}

/**
 * Release `keep = true` over a single inline `[clock, clock + len)` range for `client`.
 *
 * @param {Transaction} tr
 * @param {UndoManager} um
 * @param {number} client
 * @param {number} rClock
 * @param {number} rLen
 * @param {IdSet | null} recordMapDeletes
 */
const releaseInlineRange = (tr, um, client, rClock, rLen, recordMapDeletes) => {
  const doc = tr.doc
  const store = doc.store
  const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
  if (structs == null || structs.length === 0) {
    return
  }
  const firstClock = structs[0]._clock
  const lastStruct = structs[structs.length - 1]
  const nextClock = lastStruct._clock + lastStruct.length
  const startClock = math.max(rClock, firstClock)
  const endClock = math.min(rClock + rLen, nextClock)
  if (startClock >= endClock) {
    return
  }
  const scope = um.scope
  const gcEnabled = doc.gc
  const ums = docUndoManagers.get(doc)
  const hasOtherUms = ums !== undefined && (ums.size > 1 || (ums.size === 1 && !ums.has(um)))
  /** @type {IdSet | null} */
  let unkeptIds = null
  let singleClient = -1
  let singleMin = 0
  let singleMax = 0
  /** @type {Map<number, { min: number, max: number }> | null} */
  let multiBounds = null
  /** @type {IdSet | null} */
  let gcSet = tr._gcIds
  let extendedBeyondReleased = false

  /**
   * @param {number} c
   * @param {number} clk
   * @param {number} len
   */
  const recordUnkept = (c, clk, len) => {
    const end = clk + len
    if (unkeptIds === null) {
      unkeptIds = createIdSet()
      singleClient = c
      singleMin = clk
      singleMax = end
    } else if (multiBounds === null) {
      if (c === singleClient) {
        if (clk < singleMin) singleMin = clk
        if (end > singleMax) singleMax = end
      } else {
        multiBounds = new Map()
        multiBounds.set(singleClient, { min: singleMin, max: singleMax })
        multiBounds.set(c, { min: clk, max: end })
      }
    } else {
      const b = multiBounds.get(c)
      if (b === undefined) {
        multiBounds.set(c, { min: clk, max: end })
      } else {
        if (clk < b.min) b.min = clk
        if (end > b.max) b.max = end
      }
    }
    unkeptIds.add(c, clk, len)
  }

  let si = findIndexSS(structs, startClock)
  while (si < structs.length) {
    const struct = structs[si]
    if (struct._clock >= endClock) break
    si++
    if (!struct.isItem) continue
    const item = /** @type {Item} */ (struct)
    if (!isItemInScope(doc, scope, item)) continue
    const sEnd = item._clock + item.length
    if (recordMapDeletes !== null && item.parentSub !== null) {
      const ovStart = math.max(item._clock, startClock)
      const ovEnd = math.min(sEnd, endClock)
      if (ovEnd > ovStart) {
        recordMapDeletes.add(client, ovStart, ovEnd - ovStart)
      }
    }
    if (item.keep) {
      if (typeof item._content !== 'string' && item._content instanceof ContentType && hasKeptChildren(item._content.type)) {
        continue
      }
      item.keep = false
      const itemExtended = item._clock < startClock || sEnd > endClock
      if (itemExtended) {
        extendedBeyondReleased = true
      }
      if (hasOtherUms || itemExtended) {
        recordUnkept(item._client, item._clock, item.length)
      }
      if (gcEnabled && item.deleted) {
        if (gcSet === null) {
          gcSet = createIdSet()
          tr._gcIds = gcSet
        }
        gcSet.add(item._client, item._clock, item.length)
      }
      /** @type {Item | null} */
      let anc = /** @type {YNode} */ (item.parent)._item
      while (anc !== null) {
        const ac = anc._content
        if (typeof ac !== 'string' && ac instanceof ContentType && hasKeptChildren(ac.type)) {
          break
        }
        if (anc.keep) {
          anc.keep = false
          extendedBeyondReleased = true
          recordUnkept(anc._client, anc._clock, anc.length)
          if (gcEnabled && anc.deleted) {
            if (gcSet === null) {
              gcSet = createIdSet()
              tr._gcIds = gcSet
            }
            gcSet.add(anc._client, anc._clock, anc.length)
          }
        } else if (gcEnabled && anc.deleted && typeof ac !== 'string' && ac instanceof ContentType) {
          if (gcSet === null) {
            gcSet = createIdSet()
            tr._gcIds = gcSet
          }
          gcSet.add(anc._client, anc._clock, anc.length)
        }
        anc = /** @type {YNode} */ (anc.parent)._item
      }
    }
  }

  if (unkeptIds !== null) {
    rekeepOverlappingUndoManagers(tr, doc, unkeptIds, singleClient, singleMin, singleMax, multiBounds, extendedBeyondReleased ? null : um)
  }
}

/**
 * Release `keep = true` over a coalesced `IdSet` `releasedDeletes`.
 *
 * @param {Transaction} tr
 * @param {UndoManager} um
 * @param {IdSet} releasedDeletes
 * @param {IdSet | null} recordMapDeletes
 */
const releaseDeleteIdSet = (tr, um, releasedDeletes, recordMapDeletes) => {
  const doc = tr.doc
  const store = doc.store
  const scope = um.scope
  const gcEnabled = doc.gc
  const ums = docUndoManagers.get(doc)
  const hasOtherUms = ums !== undefined && (ums.size > 1 || (ums.size === 1 && !ums.has(um)))
  /** @type {IdSet | null} */
  let unkeptIds = null
  let singleClient = -1
  let singleMin = 0
  let singleMax = 0
  /** @type {Map<number, { min: number, max: number }> | null} */
  let multiBounds = null
  /** @type {IdSet | null} */
  let gcSet = tr._gcIds
  let extendedBeyondReleased = false

  /**
   * @param {number} c
   * @param {number} clk
   * @param {number} len
   */
  const recordUnkept = (c, clk, len) => {
    const end = clk + len
    if (unkeptIds === null) {
      unkeptIds = createIdSet()
      singleClient = c
      singleMin = clk
      singleMax = end
    } else if (multiBounds === null) {
      if (c === singleClient) {
        if (clk < singleMin) singleMin = clk
        if (end > singleMax) singleMax = end
      } else {
        multiBounds = new Map()
        multiBounds.set(singleClient, { min: singleMin, max: singleMax })
        multiBounds.set(c, { min: clk, max: end })
      }
    } else {
      const b = multiBounds.get(c)
      if (b === undefined) {
        multiBounds.set(c, { min: clk, max: end })
      } else {
        if (clk < b.min) b.min = clk
        if (end > b.max) b.max = end
      }
    }
    unkeptIds.add(c, clk, len)
  }

  for (const [client, idRanges] of releasedDeletes.clients) {
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
    if (structs == null || structs.length === 0) continue
    const ranges = idRanges.getIds()
    if (ranges.length === 0) continue
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const nextClock = lastStruct._clock + lastStruct.length
    for (let ri = 0; ri < ranges.length; ri++) {
      const r = ranges[ri]
      const startClock = math.max(r.clock, firstClock)
      const endClock = math.min(r.clock + r.len, nextClock)
      if (startClock >= endClock) continue
      let si = findIndexSS(structs, startClock)
      while (si < structs.length) {
        const struct = structs[si]
        if (struct._clock >= endClock) break
        si++
        if (!struct.isItem) continue
        const item = /** @type {Item} */ (struct)
        if (!isItemInScope(doc, scope, item)) continue
        const sEnd = item._clock + item.length
        if (recordMapDeletes !== null && item.parentSub !== null) {
          const ovStart = math.max(item._clock, startClock)
          const ovEnd = math.min(sEnd, endClock)
          if (ovEnd > ovStart) {
            recordMapDeletes.add(client, ovStart, ovEnd - ovStart)
          }
        }
        if (item.keep) {
          if (typeof item._content !== 'string' && item._content instanceof ContentType && hasKeptChildren(item._content.type)) {
            continue
          }
          item.keep = false
          const itemExtended = item._clock < startClock || sEnd > endClock
          if (itemExtended) {
            extendedBeyondReleased = true
          }
          if (hasOtherUms || itemExtended) {
            recordUnkept(item._client, item._clock, item.length)
          }
          if (gcEnabled && item.deleted) {
            if (gcSet === null) {
              gcSet = createIdSet()
              tr._gcIds = gcSet
            }
            gcSet.add(item._client, item._clock, item.length)
          }
          /** @type {Item | null} */
          let anc = /** @type {YNode} */ (item.parent)._item
          while (anc !== null) {
            const ac = anc._content
            if (typeof ac !== 'string' && ac instanceof ContentType && hasKeptChildren(ac.type)) {
              break
            }
            if (anc.keep) {
              anc.keep = false
              extendedBeyondReleased = true
              recordUnkept(anc._client, anc._clock, anc.length)
              if (gcEnabled && anc.deleted) {
                if (gcSet === null) {
                  gcSet = createIdSet()
                  tr._gcIds = gcSet
                }
                gcSet.add(anc._client, anc._clock, anc.length)
              }
            } else if (gcEnabled && anc.deleted && typeof ac !== 'string' && ac instanceof ContentType) {
              if (gcSet === null) {
                gcSet = createIdSet()
                tr._gcIds = gcSet
              }
              gcSet.add(anc._client, anc._clock, anc.length)
            }
            anc = /** @type {YNode} */ (anc.parent)._item
          }
        }
      }
    }
  }

  if (unkeptIds !== null) {
    rekeepOverlappingUndoManagers(tr, doc, unkeptIds, singleClient, singleMin, singleMax, multiBounds, extendedBeyondReleased ? null : um)
  }
}

/**
 * Release `keep = true` on all in-scope deleted items referenced by `stackItems` (already removed
 * from `um.undoStack` / `um.redoStack`), re-keep any overlapping structs still protected by
 * remaining `StackItem`s across active `UndoManager`s on `tr.doc`, and schedule newly unkept
 * deleted structs for GC & merging in `cleanupTransactions` when `tr.doc.gc` is enabled.
 *
 * @param {Transaction} tr
 * @param {UndoManager} um
 * @param {Array<StackItem>} stackItems
 * @param {IdSet | null} [recordMapDeletes]
 */
const releaseStackItems = (tr, um, stackItems, recordMapDeletes = null) => {
  if (stackItems.length === 0) {
    return
  }
  if (stackItems.length === 1) {
    releaseSingleStackItem(tr, um, stackItems[0], recordMapDeletes)
    return
  }
  /** @type {IdSet | null} */
  let releasedDeletes = null
  /** @type {Array<IdSet> | null} */
  let nonEmptyList = null
  /** @type {IdSet | null} */
  let inlineSet = null
  for (let i = 0; i < stackItems.length; i++) {
    const si = stackItems[i]
    const del = si._deletes
    if (del === null) {
      if (si._delClient === -1) continue
      if (inlineSet === null) {
        inlineSet = createIdSet()
      }
      inlineSet.add(si._delClient, si._delClock, si._delLen)
      continue
    }
    if (del.clients.size === 0) continue
    if (releasedDeletes === null) {
      releasedDeletes = del
    } else {
      if (nonEmptyList === null) {
        nonEmptyList = [releasedDeletes]
      }
      nonEmptyList.push(del)
    }
  }
  if (inlineSet !== null) {
    if (releasedDeletes === null) {
      releasedDeletes = inlineSet
    } else {
      if (nonEmptyList === null) {
        nonEmptyList = [releasedDeletes]
      }
      nonEmptyList.push(inlineSet)
    }
  }
  if (releasedDeletes === null) {
    return
  }
  if (nonEmptyList !== null) {
    releasedDeletes = mergeIdSets(nonEmptyList)
  }
  releaseDeleteIdSet(tr, um, releasedDeletes, recordMapDeletes)
}

/**
 * Follow a chain of `redone` pointers starting at `(client, clock)` while clamping the covered span
 * against every hop's remaining length (so neither intermediate splits nor downstream merges
 * can widen the resolved range).
 *
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @param {number} maxLen
 * @return {{ item: Item | GC | Skip, diff: number, len: number }}
 */
const followRedoneRange = (store, client, clock, maxLen) => {
  let nextClient = client
  let nextClock = clock
  let diff = 0
  let len = maxLen
  /**
   * @type {Item | GC | Skip}
   */
  let item
  while (true) {
    item = store.getRaw(nextClient, nextClock)
    diff = nextClock - item._clock
    len = math.min(len, item.length - diff)
    const nextID = item.isItem ? /** @type {Item} */ (item).redone : null
    if (nextID === null) {
      break
    }
    nextClient = nextID.client
    nextClock = nextID.clock + diff
  }
  return {
    item, diff, len
  }
}

/**
 * Check whether any clock `c` in `[startClock, originClock]` recorded in `conflictedMapHeads`
 * is causally connected to `originClock` through contiguous intra-`stackItem` overwrites
 * (`[c, originClock]` covered by both `stackItem.inserts` and `stackItem.deletes`).
 *
 * @param {IdSet | null} conflictedMapHeads
 * @param {StackItem} stackItem
 * @param {number} client
 * @param {number} startClock
 * @param {number} originClock
 * @return {boolean}
 */
const hasConflictedOriginSuffix = (conflictedMapHeads, stackItem, client, startClock, originClock) => {
  if (conflictedMapHeads === null || conflictedMapHeads.isEmpty()) {
    return false
  }
  const span = originClock - startClock + 1
  if (!conflictedMapHeads.intersects(client, startClock, span)) {
    return false
  }
  const slices = conflictedMapHeads.slice(client, startClock, span)
  for (let i = slices.length - 1; i >= 0; i--) {
    const s = slices[i]
    if (s.exists) {
      const c = s.clock + s.len - 1
      if (stackItemCoversInsert(stackItem, client, c, originClock - c + 1) && stackItemCoversDelete(stackItem, client, c, originClock - c + 1)) {
        return true
      }
    }
  }
  return false
}

/**
 * Check whether a concurrent sibling from outside `stackItem` was integrated
 * between `item.origin` and map `item` via YATA LWW. When `origin` itself was both
 * created and deleted inside the same `stackItem` (e.g., `vA1 -> vA2` within one
 * transaction or `captureTimeout`), continue tracing past `cur.origin`. Also honors
 * `conflictedMapHeads` recorded when an untracked/remote LWW sibling arrived against
 * this head (or an overwritten intra-`stackItem` origin).
 *
 * @param {Item} item
 * @param {StackItem} stackItem
 * @param {IdSet | null} [conflictedMapHeads]
 * @return {boolean}
 */
const hasConcurrentMapSibling = (item, stackItem, conflictedMapHeads = null) => {
  if (conflictedMapHeads !== null && !conflictedMapHeads.isEmpty() && conflictedMapHeads.intersects(item._client, item._clock, item.length)) {
    return true
  }
  let hasOrigin = (item.info & binary.BIT8) !== 0
  let originClient = hasOrigin ? getItemOriginClient(item) : 0
  let originClock = hasOrigin ? getItemOriginClock(item) : 0
  let cur = item.left
  while (cur !== null) {
    const curLastClock = cur._clock + cur.length - 1
    if (hasOrigin && cur._client === originClient && cur._clock <= originClock && originClock <= curLastClock) {
      if (originClock < curLastClock && !stackItemHasInsert(stackItem, cur._client, curLastClock) && !stackItemHasDelete(stackItem, cur._client, curLastClock)) {
        return true
      }
      if (hasConflictedOriginSuffix(conflictedMapHeads, stackItem, cur._client, cur._clock, originClock)) {
        return true
      }
      if (stackItemCoversInsert(stackItem, cur._client, cur._clock, cur.length) && stackItemCoversDelete(stackItem, cur._client, cur._clock, cur.length)) {
        hasOrigin = (cur.info & binary.BIT8) !== 0
        originClient = hasOrigin ? getItemOriginClient(cur) : 0
        originClock = hasOrigin ? getItemOriginClock(cur) : 0
        cur = cur.left
        continue
      }
      return false
    }
    if (!stackItemHasInsert(stackItem, cur._client, curLastClock) && !stackItemHasDelete(stackItem, cur._client, curLastClock)) {
      return true
    }
    cur = cur.left
  }
  return false
}

/**
 * Walk every `Item` hop along a `redone` chain starting at `(client, clock)` and check whether any
 * hop (initial, intermediate, or final) has a concurrent remote map sibling integrated between
 * its `origin` and itself, or was recorded in `conflictedMapHeads`.
 *
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @param {StackItem} stackItem
 * @param {IdSet | null} [conflictedMapHeads]
 * @return {boolean}
 */
const hasConcurrentMapSiblingInRedoneChain = (store, client, clock, stackItem, conflictedMapHeads = null) => {
  let nextClient = client
  let nextClock = clock
  let diff = 0
  while (true) {
    const struct = store.getRaw(nextClient, nextClock)
    if (!struct.isItem) {
      break
    }
    const item = /** @type {Item} */ (struct)
    if (item.parentSub !== null && hasConcurrentMapSibling(item, stackItem, conflictedMapHeads)) {
      return true
    }
    diff = nextClock - item._clock
    const nextID = item.redone
    if (nextID === null) {
      break
    }
    nextClient = nextID.client
    nextClock = nextID.clock + diff
  }
  return false
}

/**
 * Check a single modified map `(parent, sub)` entry for a concurrent remote LWW sibling loss.
 *
 * @param {UndoManager} um
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {string} sub
 */
const recordConcurrentMapConflictForSub = (um, transaction, parent, sub) => {
  const head = parent._map.get(sub)
  if (head === undefined || transaction._hasInsert(head._client, head._clock)) {
    return
  }
  if (!isItemInScope(transaction.doc, um.scope, head)) {
    return
  }
  const insSet = transaction._insertSet
  const insClient = transaction._insClient
  const insClock = transaction._insClock
  const insEnd = insClock + transaction._insLen
  const headClient = head._client
  let hasOrigin = (head.info & binary.BIT8) !== 0
  let originClient = hasOrigin ? getItemOriginClient(head) : 0
  let originClock = hasOrigin ? getItemOriginClock(head) : 0
  let cur = head.left
  while (cur !== null) {
    const hitInsert = insSet !== null
      ? insSet.intersects(cur._client, cur._clock, cur.length)
      : (cur._client === insClient && cur._clock + cur.length > insClock && cur._clock < insEnd)
    if (hitInsert) {
      /** @type {Item | null} */
      let w = head
      /** @type {IdSet | null} */
      let overwrittenIds = null
      const checkRedoneDeletes = (head.deleted || head.left !== cur) && parentsWithRedoneMapItems.has(parent)
      while (w !== null && w !== cur) {
        if (w._client === headClient) {
          um._conflictedMapHeads.add(w._client, w._clock, w.length)
        }
        if (checkRedoneDeletes && (w !== head || head.deleted)) {
          if (overwrittenIds === null) {
            overwrittenIds = createIdSet()
          }
          overwrittenIds.add(w._client, w._clock, w.length)
        }
        w = w.left
      }
      if (overwrittenIds !== null) {
        const store = transaction.doc.store
        /** @type {Set<Item> | null} */
        let visitedRedone = null
        /** @type {Item | null} */
        let p = cur.left
        while (p !== null) {
          if (p.redone !== null) {
            /** @type {ID | null} */
            let nextID = p.redone
            let diff = 0
            while (nextID !== null) {
              const nextClient = nextID.client
              const nextClock = nextID.clock + diff
              if (overwrittenIds.has(nextClient, nextClock)) {
                um._conflictedRedoneDeletes.add(nextClient, nextClock, 1)
              }
              const structs = store.clients.get(nextClient)
              if (structs === undefined || structs.length === 0) {
                break
              }
              const lastStruct = structs[structs.length - 1]
              if (nextClock < structs[0]._clock || nextClock >= lastStruct._clock + lastStruct.length) {
                break
              }
              const hop = store.getRaw(nextClient, nextClock)
              if (!hop.isItem) {
                break
              }
              const hopItem = /** @type {Item} */ (hop)
              if (visitedRedone === null) {
                visitedRedone = new Set()
              } else if (visitedRedone.has(hopItem)) {
                break
              }
              visitedRedone.add(hopItem)
              diff = nextClock - hopItem._clock
              nextID = hopItem.redone
            }
          }
          p = p.left
        }
      }
      return
    }
    if (hasOrigin && cur._client === originClient && cur._clock <= originClock && originClock < cur._clock + cur.length) {
      if (cur.deleted && cur._client === headClient) {
        hasOrigin = (cur.info & binary.BIT8) !== 0
        originClient = hasOrigin ? getItemOriginClient(cur) : 0
        originClock = hasOrigin ? getItemOriginClock(cur) : 0
        cur = cur.left
        continue
      }
      return
    }
    cur = cur.left
  }
}

/**
 * When an untracked/remote transaction integrates a map attribute item that loses YATA LWW
 * to an existing map head `head` (sitting between `head`'s deleted same-client origin chain
 * and `head`), record `head`'s ID range in `um._conflictedMapHeads`. Distinguishes true
 * concurrent offline LWW conflicts across deleted local origins (both redo and non-redo)
 * from causally prior synced history without false-positiving on subsequent clean edits.
 *
 * @param {UndoManager} um
 * @param {Transaction} transaction
 */
const recordConcurrentMapConflicts = (um, transaction) => {
  if (um.undoStack.length === 0 && um.redoStack.length === 0) {
    return
  }
  if (transaction._insertSet === null ? transaction._insClient === -1 : transaction._insertSet.isEmpty()) {
    return
  }
  const changed = transaction._changed
  if (changed === null) {
    const singleSub = transaction._changedSub
    const singleParent = transaction._changedType
    if (singleSub === null || singleParent === null || singleParent._map.size === 0) {
      return
    }
    if (!isScopeChangedTransaction(transaction.doc, um.scope, transaction)) {
      return
    }
    recordConcurrentMapConflictForSub(um, transaction, singleParent, singleSub)
    return
  }
  if (changed.size === 0 || !isScopeChangedTransaction(transaction.doc, um.scope, transaction)) {
    return
  }
  changed.forEach((subs, parent) => {
    if (parent._map.size === 0) {
      return
    }
    subs.forEach(sub => {
      if (sub !== null) {
        recordConcurrentMapConflictForSub(um, transaction, parent, sub)
      }
    })
  })
}

/**
 * @param {Transaction} transaction
 * @param {ID} id
 * @return {Item|null}
 */
const getRedoneItem = (transaction, id) => {
  const store = transaction.doc.store
  if (id.clock >= store.getClock(id.client)) {
    return null
  }
  const struct = store.getRaw(id.client, id.clock)
  if (!struct.isItem) {
    return null
  }
  return getItemCleanStartRaw(transaction, id.client, id.clock)
}

/**
 * Internal non-null origin used by housekeeping stack-clearing transactions so `clear()` and
 * `destroy()` never pollute global `Doc`-scoped UndoManagers or wipe sibling `redoStack`s.
 */
const clearOrigin = Symbol('yjs-undomanager-clear')

/**
 * Clear undo and/or redo stacks, optionally suppressing inverse capture for matching pending
 * transactions in `doc._transactionCleanups`.
 *
 * @param {UndoManager} um
 * @param {boolean} clearUndoStack
 * @param {boolean} clearRedoStack
 * @param {boolean} clearPending
 */
const clearStacks = (um, clearUndoStack, clearRedoStack, clearPending) => {
  if (!clearPending && (!clearUndoStack || (!um.canUndo() && um._evictedRedoDeletes.isEmpty())) && (!clearRedoStack || !um.canRedo())) {
    return
  }
  /**
   * @type {Array<{ ops: Array<{ mode: 'undo'|'redo', stackItem: StackItem }>, clearUndo: boolean, clearRedo: boolean }>}
   */
  const pendingEntries = []
  let hasPendingUndo = false
  let hasPendingRedo = false
  if (clearPending) {
    const txCleanups = um.doc._transactionCleanups
    for (let i = 0; i < txCleanups.length; i++) {
      const entry = um._txOps.get(txCleanups[i])
      if (entry !== undefined && entry.ops.length > 0) {
        pendingEntries.push(entry)
        const lastOp = entry.ops[entry.ops.length - 1]
        if (!entry.clearUndo && lastOp.mode === 'redo') {
          hasPendingUndo = true
        }
        if (!entry.clearRedo && lastOp.mode === 'undo') {
          hasPendingRedo = true
        }
      }
    }
  }
  if ((clearUndoStack && (um.canUndo() || hasPendingUndo)) || (clearRedoStack && (um.canRedo() || hasPendingRedo))) {
    um.doc.transact(tr => {
      /** @type {Array<StackItem> | null} */
      let oldUndo = null
      /** @type {Array<StackItem> | null} */
      let oldRedo = null
      /** @type {IdSet | null} */
      let recordEvicted = null
      if (clearUndoStack) {
        oldUndo = um.undoStack
        um.undoStack = []
        for (let i = 0; i < pendingEntries.length; i++) {
          pendingEntries[i].clearUndo = true
        }
      }
      if (clearRedoStack) {
        recordEvicted = !clearUndoStack && (um.undoStack.length > 0 || hasPendingUndo) ? um._evictedRedoDeletes : null
        oldRedo = um.redoStack
        um.redoStack = []
        for (let i = 0; i < pendingEntries.length; i++) {
          pendingEntries[i].clearRedo = true
        }
      }
      if (clearUndoStack || (!hasPendingUndo && um.undoStack.length === 0)) {
        if (!um._evictedRedoDeletes.isEmpty()) {
          um._evictedRedoDeletes = createIdSet()
        }
      }
      if (um.undoStack.length === 0 && um.redoStack.length === 0 && (pendingEntries.length === 0 || (clearUndoStack && clearRedoStack))) {
        um._conflictedMapHeads = createIdSet()
        um._conflictedRedoneDeletes = createIdSet()
      }
      if (oldUndo !== null && oldUndo.length > 0 && oldRedo !== null && oldRedo.length > 0) {
        releaseStackItems(tr, um, oldUndo.concat(oldRedo), null)
      } else if (oldUndo !== null && oldUndo.length > 0) {
        releaseStackItems(tr, um, oldUndo, null)
      } else if (oldRedo !== null && oldRedo.length > 0) {
        releaseStackItems(tr, um, oldRedo, recordEvicted)
      }
    }, clearOrigin)
    um.emit('stack-cleared', [{ undoStackCleared: clearUndoStack, redoStackCleared: clearRedoStack }])
  } else if (clearUndoStack && !um._evictedRedoDeletes.isEmpty()) {
    um._evictedRedoDeletes = createIdSet()
  }
}

/**
 * Resolve every `Item` referenced by `idSet` through any `redone` chain without mutating `store`.
 *
 * @param {StructStore} store
 * @param {IdSet} idSet
 * @param {function(Item):void} cb
 */
const forEachResolvedFormatItem = (store, idSet, cb) => {
  iterateStructsByIdSetWithoutSplits(store, idSet, (struct, offset, len) => {
    if (!struct.isItem) {
      return
    }
    const sItem = /** @type {Item} */ (struct)
    if (sItem.redone !== null) {
      const origClient = sItem._client
      const origClock = sItem._clock + offset
      let off = 0
      while (off < len) {
        const { item, len: hopLen } = followRedoneRange(store, origClient, origClock + off, len - off)
        if (item.isItem) {
          cb(/** @type {Item} */ (item))
        }
        off += hopLen
      }
    } else {
      cb(sItem)
    }
  })
}

/**
 * Refresh already-recorded remotely deleted closer snapshots on `topStackItem` when a subsequent
 * untracked/remote transaction modifies `ContentFormat` items on the same parent `YNode`.
 * Walking left from each recorded closer:
 * - An external or closer (`metaClosers`) live `ContentFormat` for `rec.key` is an absolute barrier
 *   (updated iff inserted by `transaction` or exposed by a remote deletion to its right).
 * - A live local non-closer (`topStackItem.inserts` \ `metaClosers`) can never be copied into
 *   `rec.val` (it will be deleted on undo): it acts as a barrier unless an external/closer/opener
 *   format to its right was deleted by `transaction`, in which case we walk past it to refresh
 *   `rec` from the surviving external/closer state (or `null` if none).
 *
 * @param {Transaction} transaction
 * @param {StackItem} topStackItem
 * @param {IdSet} metaClosers
 * @param {Map<number, Map<number, RemoteDeletedCloserRec>>} recMap
 */
const refreshRemoteDeletedClosers = (transaction, topStackItem, metaClosers, recMap) => {
  const store = transaction.doc.store
  const changed = transaction.changed
  const insertSet = transaction.insertSet
  const deleteSet = transaction.deleteSet
  recMap.forEach((byClock, cClient) => {
    byClock.forEach((rec, cClock) => {
      if (!changed.has(rec.parent)) {
        return
      }
      const closerStruct = store.getRaw(cClient, cClock)
      if (!closerStruct.isItem) {
        byClock.delete(cClock)
        return
      }
      let sawRemoteDeleteForKey = false
      let sawExternalOrOpenerDelete = false
      let sawLiveLocalNonCloser = false
      /** @type {Item | null} */
      let firstRestoredExternal = null
      let updated = false
      let cur = /** @type {Item} */ (closerStruct).left
      while (cur !== null) {
        const isOldOpener = rec.openerClient !== -1 && cur._client === rec.openerClient && cur._clock <= rec.openerClock && rec.openerClock < cur._clock + cur.length
        const curContent = cur._content
        if (typeof curContent !== 'string' && curContent.constructor === ContentFormat && (/** @type {ContentFormat} */ (curContent)).key === rec.key) {
          if (!cur.deleted) {
            const isLocalNonCloser = stackItemHasInsert(topStackItem, cur._client, cur._clock) && !metaClosers.has(cur._client, cur._clock)
            if (!isLocalNonCloser) {
              if (sawLiveLocalNonCloser && firstRestoredExternal !== null) {
                rec.val = (/** @type {ContentFormat} */ (firstRestoredExternal._content)).value
                rec.openerClient = firstRestoredExternal._client
                rec.openerClock = firstRestoredExternal._clock
              } else if (sawRemoteDeleteForKey || insertSet.has(cur._client, cur._clock)) {
                rec.val = (/** @type {ContentFormat} */ (curContent)).value
                rec.openerClient = cur._client
                rec.openerClock = cur._clock
              }
              updated = true
              break
            } else if (!sawExternalOrOpenerDelete) {
              updated = true
              break
            } else if (firstRestoredExternal !== null) {
              rec.val = (/** @type {ContentFormat} */ (firstRestoredExternal._content)).value
              rec.openerClient = firstRestoredExternal._client
              rec.openerClock = firstRestoredExternal._clock
              updated = true
              break
            } else {
              sawLiveLocalNonCloser = true
            }
          } else if (deleteSet.has(cur._client, cur._clock)) {
            sawRemoteDeleteForKey = true
            if (isOldOpener || !stackItemHasInsert(topStackItem, cur._client, cur._clock) || metaClosers.has(cur._client, cur._clock)) {
              sawExternalOrOpenerDelete = true
            }
          } else if (isOldOpener && deleteSet.has(rec.openerClient, rec.openerClock)) {
            sawRemoteDeleteForKey = true
            sawExternalOrOpenerDelete = true
          } else if (
            firstRestoredExternal === null &&
            cur.redone === null &&
            stackItemHasDelete(topStackItem, cur._client, cur._clock) &&
            (!stackItemHasInsert(topStackItem, cur._client, cur._clock) || metaClosers.has(cur._client, cur._clock))
          ) {
            firstRestoredExternal = cur
          }
        } else if (isOldOpener) {
          if (!cur.deleted) {
            updated = true
            break
          }
          if (deleteSet.has(rec.openerClient, rec.openerClock)) {
            sawRemoteDeleteForKey = true
            sawExternalOrOpenerDelete = true
          }
        }
        cur = cur.left
      }
      if (!updated && sawRemoteDeleteForKey) {
        if (sawLiveLocalNonCloser && firstRestoredExternal !== null) {
          rec.val = (/** @type {ContentFormat} */ (firstRestoredExternal._content)).value
          rec.openerClient = firstRestoredExternal._client
          rec.openerClock = firstRestoredExternal._clock
        } else {
          rec.val = null
          rec.openerClient = -1
          rec.openerClock = -1
        }
      }
    })
    if (byClock.size === 0) {
      recMap.delete(cClient)
    }
  })
}

/**
 * When an untracked/remote transaction modifies formats while the top `undoStack` item is still
 * open to `captureTimeout` merges:
 * 1. Refresh any already-recorded remotely deleted closer snapshots on affected parents.
 * 2. For any closer of `topStackItem` deleted by `transaction`, detect pure same-`StackItem`
 *    span coalescing (e.g. a remote plain-text delete triggering `cleanupFormattingGap` to delete
 *    both the closer and an immediately adjacent opener of `topStackItem` across zero live
 *    countable items) and remove the coalesced closer instead of recording false adoption;
 *    otherwise record the exact format value and opener live immediately to its left.
 *
 * @param {UndoManager} um
 * @param {Transaction} transaction
 */
const recordRemoteDeletedClosers = (um, transaction) => {
  if (!transaction._hasFormatChange || um.lastChange === 0 || um.undoStack.length === 0) {
    return
  }
  const topStackItem = um.undoStack[um.undoStack.length - 1]
  const topMeta = stackItemFormatMeta.get(topStackItem)
  if (topMeta === undefined || topMeta.closers === null) {
    return
  }
  const metaClosers = topMeta.closers
  if (topMeta.remoteDeletedCloserVals !== null) {
    refreshRemoteDeletedClosers(transaction, topStackItem, metaClosers, topMeta.remoteDeletedCloserVals)
  }
  if (transaction.deleteSet.isEmpty()) {
    return
  }
  const deletedClosers = intersectSets(transaction.deleteSet, metaClosers)
  if (deletedClosers.isEmpty()) {
    return
  }
  const store = transaction.doc.store
  iterateStructsByIdSetWithoutSplits(store, deletedClosers, (struct, offset, len) => {
    if (!struct.isItem || len !== 1) {
      return
    }
    const closer = /** @type {Item} */ (struct)
    const closerContent = closer._content
    if (typeof closerContent === 'string' || closerContent.constructor !== ContentFormat) {
      return
    }
    const client = closer._client
    const clock = closer._clock + offset
    if (topMeta.remoteDeletedCloserVals !== null && topMeta.remoteDeletedCloserVals.get(client)?.has(clock)) {
      return
    }
    const key = (/** @type {ContentFormat} */ (closerContent)).key
    const parent = /** @type {YNode} */ (closer.parent)
    /** @type {any} */
    let adoptedVal = null
    let openerClient = -1
    let openerClock = -1
    let cur = closer.left
    while (cur !== null) {
      if (!cur.deleted) {
        const curContent = cur._content
        if (typeof curContent !== 'string' && curContent.constructor === ContentFormat && (/** @type {ContentFormat} */ (curContent)).key === key) {
          adoptedVal = (/** @type {ContentFormat} */ (curContent)).value
          openerClient = cur._client
          openerClock = cur._clock
          break
        }
      }
      cur = cur.left
    }
    // Distinguish remote plain-text delete coalescing / gap-cleaning two adjacent spans of
    // `topStackItem` from genuine remote format adoption:
    // - deleted same-StackItem opener in `transaction.deleteSet` with `value === adoptedVal`
    //   (sequential `cleanupFormattingGap` merging two identically formatted spans), OR
    // - any live same-StackItem non-closer opener across zero live countable items and zero
    //   live same-key barriers (sequential distinct-value gap cleanup or concurrent
    //   `cleanupContextlessFormattingGap`, exposing zero live characters to `adoptedVal`).
    let foundCoalescedOpener = false
    let r = closer.right
    while (r !== null && (r.deleted || !r.countable)) {
      const rContent = r._content
      if (typeof rContent !== 'string' && rContent.constructor === ContentFormat && (/** @type {ContentFormat} */ (rContent)).key === key) {
        if (
          stackItemHasInsert(topStackItem, r._client, r._clock) &&
          !metaClosers.has(r._client, r._clock) &&
          (!r.deleted || (transaction.deleteSet.has(r._client, r._clock) && equalFormats((/** @type {ContentFormat} */ (rContent)).value, adoptedVal)))
        ) {
          foundCoalescedOpener = true
          break
        }
        if (!r.deleted) {
          break
        }
      }
      r = r.right
    }
    if (foundCoalescedOpener) {
      metaClosers.delete(client, clock, 1)
      topMeta.closersByKey?.get(key)?.delete(client, clock, 1)
      return
    }
    if (topMeta.remoteDeletedCloserVals === null) {
      topMeta.remoteDeletedCloserVals = new Map()
    }
    let byClock = topMeta.remoteDeletedCloserVals.get(client)
    if (byClock === undefined) {
      byClock = new Map()
      topMeta.remoteDeletedCloserVals.set(client, byClock)
    }
    byClock.set(clock, { key, parent, val: adoptedVal, openerClient, openerClock })
  })
}

/**
 * Record exact external closing-marker provenance on `targetStackItem` from either:
 * - `txOps` (propagating `closers -> deletedClosers` and `deletedClosers -> closers` across undo/redo), and/or
 * - `transaction._closingFormats` / `transaction._hasFormatChange` (normal format/insert transactions).
 *
 * @param {Doc} doc
 * @param {Array<YNode | Doc>} scope
 * @param {Transaction} transaction
 * @param {StackItem} targetStackItem
 * @param {boolean} didAdd
 * @param {Array<{ mode: 'undo'|'redo', stackItem: StackItem }> | undefined} txOps
 */
const recordStackItemFormatMeta = (doc, scope, transaction, targetStackItem, didAdd, txOps) => {
  const hasTxClosings = transaction._closingFormats !== null
  const hasTxFormatChange = transaction._hasFormatChange
  const hasTxOps = txOps !== undefined && txOps.length > 0
  if (!hasTxClosings && !hasTxFormatChange && !hasTxOps) {
    return
  }
  let meta = stackItemFormatMeta.get(targetStackItem)
  const hadFormatsBeforeTx = !didAdd && meta !== undefined && meta.hasFormats
  const ensureMeta = () => {
    if (meta === undefined) {
      meta = { closers: null, closersByKey: null, deletedClosers: null, remoteDeletedCloserVals: null, hasFormats: false, hasFormatDeletes: false }
      stackItemFormatMeta.set(targetStackItem, meta)
    }
    return meta
  }
  /**
   * @param {{ closers: IdSet | null, closersByKey: Map<string, IdSet> | null, deletedClosers: IdSet | null, remoteDeletedCloserVals: Map<number, Map<number, RemoteDeletedCloserRec>> | null, hasFormats: boolean, hasFormatDeletes: boolean }} targetMeta
   * @param {string} key
   * @param {number} client
   * @param {number} clock
   */
  const addCloserToMeta = (targetMeta, key, client, clock) => {
    if (targetMeta.closers === null) {
      targetMeta.closers = createIdSet()
    }
    targetMeta.closers.add(client, clock, 1)
    if (targetMeta.closersByKey === null) {
      targetMeta.closersByKey = new Map()
    }
    let keySet = targetMeta.closersByKey.get(key)
    if (keySet === undefined) {
      keySet = createIdSet()
      targetMeta.closersByKey.set(key, keySet)
    }
    keySet.add(client, clock, 1)
  }
  /**
   * Return the rightmost clock in deleted `item` belonging to `closersForKey` that was NOT
   * deleted by `targetStackItem` (i.e. deleted remotely, including after GC merged it into a
   * `ContentDeleted` tombstone), or `-1` if none exists.
   *
   * @param {IdSet | null} closersForKey
   * @param {Item} item
   * @return {number}
   */
  const findRightmostRemoteDeletedCloserClock = (closersForKey, item) => {
    if (!item.deleted || closersForKey === null || !closersForKey.intersects(item._client, item._clock, item.length)) {
      return -1
    }
    const cSlices = closersForKey.slice(item._client, item._clock, item.length)
    for (let i = cSlices.length - 1; i >= 0; i--) {
      const cs = cSlices[i]
      if (cs.exists) {
        const del = targetStackItem._deletes
        if (del === null) {
          if (targetStackItem._delClient !== item._client) {
            return cs.clock + cs.len - 1
          }
          const dStart = targetStackItem._delClock
          const dEnd = dStart + targetStackItem._delLen
          const csEnd = cs.clock + cs.len
          if (csEnd > dEnd) {
            return csEnd - 1
          }
          if (cs.clock < dStart) {
            return (dStart < csEnd ? dStart : csEnd) - 1
          }
          continue
        }
        const dSlices = del.slice(item._client, cs.clock, cs.len)
        for (let j = dSlices.length - 1; j >= 0; j--) {
          if (!dSlices[j].exists) {
            return dSlices[j].clock + dSlices[j].len - 1
          }
        }
      }
    }
    return -1
  }
  if (hasTxOps) {
    const store = doc.store
    for (let i = 0; i < txOps.length; i++) {
      const opMeta = stackItemFormatMeta.get(txOps[i].stackItem)
      if (opMeta === undefined) {
        continue
      }
      if (opMeta.closers !== null) {
        forEachResolvedFormatItem(store, opMeta.closers, resolved => {
          if (transaction.deleteSet.has(resolved._client, resolved._clock)) {
            const m = ensureMeta()
            if (m.deletedClosers === null) {
              m.deletedClosers = createIdSet()
            }
            m.deletedClosers.add(resolved._client, resolved._clock, 1)
            m.hasFormats = true
          }
        })
      }
      if (opMeta.deletedClosers !== null) {
        forEachResolvedFormatItem(store, opMeta.deletedClosers, resolved => {
          const rc = resolved._content
          if (transaction._hasInsert(resolved._client, resolved._clock) && typeof rc !== 'string' && rc.constructor === ContentFormat) {
            const m = ensureMeta()
            addCloserToMeta(m, (/** @type {ContentFormat} */ (rc)).key, resolved._client, resolved._clock)
            m.hasFormats = true
          }
        })
      }
    }
  }
  if (hasTxFormatChange || hasTxClosings) {
    const m = ensureMeta()
    m.hasFormats = true
    if (transaction._hasFormatDelete) {
      m.hasFormatDeletes = true
    }
    if (hasTxClosings) {
      const closings = /** @type {Array<Item>} */ (transaction._closingFormats)
      const fastExternal = !hadFormatsBeforeTx && !m.hasFormatDeletes && !transaction._hasMultiFormatOps
      const isFreshFormatMeta = !hadFormatsBeforeTx && m.closers === null
      if (fastExternal) {
        for (let i = 0; i < closings.length; i++) {
          const closer = closings[i]
          const cc = closer._content
          if (typeof cc === 'string' || cc.constructor !== ContentFormat || !isItemInScope(doc, scope, closer)) {
            continue
          }
          addCloserToMeta(m, (/** @type {ContentFormat} */ (cc)).key, closer._client, closer._clock)
        }
      } else if (closings.length === 1 && !isFreshFormatMeta) {
        const closer = closings[0]
        const cc = closer._content
        if (typeof cc !== 'string' && cc.constructor === ContentFormat && isItemInScope(doc, scope, closer)) {
          const cf = /** @type {ContentFormat} */ (cc)
          const key = cf.key
          const closersForKey = m.closersByKey !== null ? (m.closersByKey.get(key) || null) : null
          let hitRemoteDeletedCloser = false
          /** @type {any} */
          let extVal = null
          let cur = closer.left
          while (cur !== null) {
            const curContent = cur._content
            if (typeof curContent !== 'string' && curContent.constructor === ContentFormat && (/** @type {ContentFormat} */ (curContent)).key === key) {
              if (hitRemoteDeletedCloser) {
                if (!transaction._hasInsert(cur._client, cur._clock) && (!cur.deleted || (cur.redone === null && transaction._deleteSet !== null && transaction._deleteSet.has(cur._client, cur._clock)))) {
                  extVal = (/** @type {ContentFormat} */ (curContent)).value
                  break
                }
              } else {
                const isCloser = closersForKey !== null && closersForKey.has(cur._client, cur._clock)
                const isExternal = !stackItemHasInsert(targetStackItem, cur._client, cur._clock)
                if (isExternal || isCloser) {
                  if (!cur.deleted) {
                    extVal = (/** @type {ContentFormat} */ (curContent)).value
                    break
                  } else if (isCloser && !stackItemHasDelete(targetStackItem, cur._client, cur._clock)) {
                    // A remote peer deleted this StackItem's earlier closer, adopting the exact
                    // format value that was live immediately before that closer at the moment of
                    // the remote deletion (falling back to pre-tx live value if unrecorded).
                    const rec = m.remoteDeletedCloserVals !== null ? m.remoteDeletedCloserVals.get(cur._client)?.get(cur._clock) : undefined
                    if (rec !== undefined) {
                      extVal = rec.val
                      break
                    }
                    hitRemoteDeletedCloser = true
                  } else if (cur.redone === null && stackItemHasDelete(targetStackItem, cur._client, cur._clock)) {
                    extVal = (/** @type {ContentFormat} */ (curContent)).value
                    break
                  }
                }
              }
            } else if (!hitRemoteDeletedCloser) {
              // Under gc:true a remotely deleted closer becomes ContentDeleted (and may merge).
              const remClock = findRightmostRemoteDeletedCloserClock(closersForKey, cur)
              if (remClock !== -1) {
                const rec = m.remoteDeletedCloserVals !== null ? m.remoteDeletedCloserVals.get(cur._client)?.get(remClock) : undefined
                if (rec !== undefined) {
                  extVal = rec.val
                  break
                }
                hitRemoteDeletedCloser = true
              }
            }
            cur = cur.left
          }
          if (equalFormats(cf.value, extVal)) {
            addCloserToMeta(m, key, closer._client, closer._clock)
          }
        }
      } else {
        /**
         * Group closer classifications by parent so single-closer-per-key fresh `StackItem`s
         * resolve in O(1) via bounded leftward walk + `ArraySearchMarker` short-circuit, and
         * general multi-closer batches classify all K closers in a single O(N + K) forward pass.
         * @type {Map<YNode, { keys: Set<string>, closers: Set<Item>, singleByKey: Map<string, Item>, hasMultiCloserForKey: boolean }>}
         */
        const byParent = new Map()
        let hasAnySingleCloserParent = false
        for (let i = 0; i < closings.length; i++) {
          const closer = closings[i]
          const cc = closer._content
          if (typeof cc === 'string' || cc.constructor !== ContentFormat || !isItemInScope(doc, scope, closer)) {
            continue
          }
          const parent = /** @type {YNode} */ (closer.parent)
          let entry = byParent.get(parent)
          if (entry === undefined) {
            entry = { keys: new Set(), closers: new Set(), singleByKey: new Map(), hasMultiCloserForKey: false }
            byParent.set(parent, entry)
          }
          const key = (/** @type {ContentFormat} */ (cc)).key
          if (!entry.closers.has(closer)) {
            entry.closers.add(closer)
            if (entry.keys.has(key)) {
              entry.hasMultiCloserForKey = true
            } else {
              entry.keys.add(key)
              entry.singleByKey.set(key, closer)
            }
          }
        }
        if (isFreshFormatMeta && byParent.size > 0) {
          byParent.forEach(entry => {
            if (!entry.hasMultiCloserForKey) {
              hasAnySingleCloserParent = true
            }
          })
        }
        /** @type {Map<YNode, Map<string, Set<Item>>> | null} */
        let txFmtByParent = null
        let canTrustMarkers = false
        if (isFreshFormatMeta && hasAnySingleCloserParent) {
          canTrustMarkers = true
          const storeClients = doc.store.clients
          /**
           * @param {Item} it
           */
          const recordTxFmt = it => {
            if (it.parentSub !== null) return
            const c = it._content
            if (typeof c === 'string' || c.constructor !== ContentFormat) return
            const parent = /** @type {YNode} */ (it.parent)
            const entry = byParent.get(parent)
            if (entry === undefined || entry.hasMultiCloserForKey) return
            const key = /** @type {ContentFormat} */ (c).key
            const closer = entry.singleByKey.get(key)
            if (closer === undefined || it === closer) return
            if (txFmtByParent === null) txFmtByParent = new Map()
            let byKey = txFmtByParent.get(parent)
            if (byKey === undefined) {
              byKey = new Map()
              txFmtByParent.set(parent, byKey)
            }
            let setForKey = byKey.get(key)
            if (setForKey === undefined) {
              setForKey = new Set()
              byKey.set(key, setForKey)
            }
            setForKey.add(it)
          }
          // Read-only scan of this transaction's inserted items (no splits, no _insertSet materialization)
          if (transaction._insertSet === null) {
            if (transaction._insClient !== -1 && transaction._insLen > 0) {
              const structs = storeClients.get(transaction._insClient)
              if (structs !== undefined && structs.length > 0) {
                const rEnd = transaction._insClock + transaction._insLen
                for (let si = findIndexSS(structs, transaction._insClock); si < structs.length; si++) {
                  const st = structs[si]
                  if (st._clock >= rEnd) break
                  if (st.isItem) recordTxFmt(/** @type {Item} */ (st))
                }
              }
            }
          } else {
            transaction._insertSet.clients.forEach((idr, client) => {
              const structs = storeClients.get(client)
              if (structs === undefined || structs.length === 0) return
              const ranges = idr.getIds()
              for (let r = 0; r < ranges.length; r++) {
                const rng = ranges[r]
                const rEnd = rng.clock + rng.len
                for (let si = findIndexSS(structs, rng.clock); si < structs.length; si++) {
                  const st = structs[si]
                  if (st._clock >= rEnd) break
                  if (st.isItem) recordTxFmt(/** @type {Item} */ (st))
                }
              }
            })
          }
          // Read-only scan of this transaction's deleted items; disable marker shortcut if any
          // deleted entry is already a GC or ContentDeleted struct.
          if (transaction._deleteSet !== null && !transaction._deleteSet.isEmpty()) {
            transaction._deleteSet.clients.forEach((idr, client) => {
              const structs = storeClients.get(client)
              if (structs === undefined || structs.length === 0) return
              const ranges = idr.getIds()
              for (let r = 0; r < ranges.length; r++) {
                const rng = ranges[r]
                const rEnd = rng.clock + rng.len
                for (let si = findIndexSS(structs, rng.clock); si < structs.length; si++) {
                  const st = structs[si]
                  if (st._clock >= rEnd) break
                  if (!st.isItem) {
                    canTrustMarkers = false
                  } else {
                    const it = /** @type {Item} */ (st)
                    const ic = it._content
                    if (typeof ic !== 'string' && ic.constructor === ContentDeleted) {
                      canTrustMarkers = false
                    } else {
                      recordTxFmt(it)
                    }
                  }
                }
              }
            })
          }
        }
        byParent.forEach((entry, parent) => {
          if (isFreshFormatMeta && !entry.hasMultiCloserForKey) {
            const sm = (canTrustMarkers && !parent._updatingMarkers && (parent._flags & (64 | 128)) === 0 && parent._searchMarker !== null && parent._searchMarker.length > 0)
              ? parent._searchMarker
              : null
            const parentTxFmt = txFmtByParent !== null ? (txFmtByParent.get(parent) || null) : null
            entry.singleByKey.forEach((closer, key) => {
              const cf = /** @type {ContentFormat} */ (closer._content)
              const txItems = parentTxFmt !== null ? (parentTxFmt.get(key) || null) : null
              let remaining = txItems !== null ? txItems.size : 0
              /** @type {any} */
              let extVal = null
              let cur = closer.left
              while (cur !== null) {
                const curContent = cur._content
                if (typeof curContent !== 'string' && curContent.constructor === ContentFormat && (/** @type {ContentFormat} */ (curContent)).key === key) {
                  if (txItems !== null && txItems.has(cur)) {
                    remaining--
                  }
                  const isExternal = !stackItemHasInsert(targetStackItem, cur._client, cur._clock)
                  if (isExternal) {
                    if ((cur.info & 4) === 0) {
                      extVal = (/** @type {ContentFormat} */ (curContent)).value
                      break
                    } else if (cur.redone === null && stackItemHasDelete(targetStackItem, cur._client, cur._clock)) {
                      extVal = (/** @type {ContentFormat} */ (curContent)).value
                      break
                    }
                  }
                } else if (remaining === 0 && sm !== null && (cur.info & 6) === 2 && cur.marker) {
                  /** @type {import('../ynode.js').ArraySearchMarker | null} */
                  let found = null
                  for (let mi = 0; mi < sm.length; mi++) {
                    if (sm[mi].p === cur) {
                      found = sm[mi]
                      break
                    }
                  }
                  if (found !== null) {
                    extVal = (found.formats !== null && found.formats.has(key)) ? found.formats.get(key) : null
                    break
                  }
                }
                cur = cur.left
              }
              if (equalFormats(cf.value, extVal)) {
                addCloserToMeta(m, key, closer._client, closer._clock)
              }
            })
            return
          }
          /** @type {Map<string, { preTxLiveVal: any, extVal: any }>} */
          const keyState = new Map()
          entry.keys.forEach(k => {
            keyState.set(k, { preTxLiveVal: null, extVal: null })
          })
          let remaining = entry.closers.size
          let cur = parent._start
          while (cur !== null && remaining > 0) {
            const curContent = cur._content
            if (typeof curContent !== 'string' && curContent.constructor === ContentFormat) {
              const cf = /** @type {ContentFormat} */ (curContent)
              const st = keyState.get(cf.key)
              if (st !== undefined) {
                if (entry.closers.has(cur)) {
                  remaining--
                  if (equalFormats(cf.value, st.extVal)) {
                    addCloserToMeta(m, cf.key, cur._client, cur._clock)
                  }
                }
                if (!transaction._hasInsert(cur._client, cur._clock) && (!cur.deleted || (cur.redone === null && transaction._deleteSet !== null && transaction._deleteSet.has(cur._client, cur._clock)))) {
                  st.preTxLiveVal = cf.value
                }
                const isCloser = m.closers !== null && m.closers.has(cur._client, cur._clock)
                const isExternal = !stackItemHasInsert(targetStackItem, cur._client, cur._clock)
                if (isExternal || isCloser) {
                  if (!cur.deleted) {
                    st.extVal = cf.value
                  } else if (isCloser && !stackItemHasDelete(targetStackItem, cur._client, cur._clock)) {
                    const rec = m.remoteDeletedCloserVals !== null ? m.remoteDeletedCloserVals.get(cur._client)?.get(cur._clock) : undefined
                    st.extVal = rec !== undefined ? rec.val : st.preTxLiveVal
                  } else if (cur.redone === null && stackItemHasDelete(targetStackItem, cur._client, cur._clock)) {
                    st.extVal = cf.value
                  }
                }
              }
            } else if (cur.deleted && m.closers !== null && m.closersByKey !== null && m.closers.intersects(cur._client, cur._clock, cur.length)) {
              const byKey = m.closersByKey
              const curItem = cur
              const recByClock = m.remoteDeletedCloserVals !== null ? m.remoteDeletedCloserVals.get(curItem._client) : undefined
              keyState.forEach((st, k) => {
                const remClock = findRightmostRemoteDeletedCloserClock(byKey.get(k) || null, curItem)
                if (remClock !== -1) {
                  const rec = recByClock !== undefined ? recByClock.get(remClock) : undefined
                  st.extVal = rec !== undefined ? rec.val : st.preTxLiveVal
                }
              })
            }
            cur = cur.right
          }
        })
      }
    }
  }
}

/**
 * Identify closing `ContentFormat` markers in `itemsToDelete` that MUST NOT be deleted because
 * they restore an external formatting state (`stackItemFormatMeta` `closers`) and an intervening
 * surviving `ContentFormat` for the same key leaves a different active value immediately before
 * the closing marker (deleting it would leak or strip formatting past the undone span all the way
 * to the next format marker or EOF).
 *
 * Also evaluates `undoManager.deleteFilter` once on non-closer `ContentFormat` items belonging to
 * any tracked `(parent, key)` so a filter-vetoed opening marker updates `postVal` and keeps its
 * paired closer protected without invoking `deleteFilter` twice.
 *
 * @param {Transaction} transaction
 * @param {Array<Item>} itemsToDelete
 * @param {StackItem} stackItem
 * @param {UndoManager} undoManager
 * @param {{ set: Set<Item>|null }} conflictedItems
 * @param {{ set: Set<Item>|null }} filteredDeleteItems
 * @param {{ set: Set<Item>|null }} approvedDeleteItems
 * @param {{ set: Set<Item>|null }} redundantSingleClosers
 * @return {Set<Item>|null}
 */
const collectProtectedFormatDeletes = (transaction, itemsToDelete, stackItem, undoManager, conflictedItems, filteredDeleteItems, approvedDeleteItems, redundantSingleClosers) => {
  const meta = stackItemFormatMeta.get(stackItem)
  if (meta === undefined || meta.closers === null) {
    return null
  }
  /** @type {Set<Item>} */
  const closingItems = new Set()
  forEachResolvedFormatItem(transaction.doc.store, meta.closers, resolved => {
    const rc = resolved._content
    if (!resolved.deleted && typeof rc !== 'string' && rc.constructor === ContentFormat) {
      closingItems.add(resolved)
    }
  })
  if (closingItems.size === 0) {
    return null
  }
  /**
   * @typedef {{ deleteSet: Set<Item>, postVal: any, closerCount: number, singleCloser: Item | null }} FormatKeyState
   */
  /** @type {Map<YNode, Map<string, FormatKeyState>> | null} */
  let byParent = null
  for (let i = 0; i < itemsToDelete.length; i++) {
    const item = itemsToDelete[i]
    if (!item.deleted && closingItems.has(item)) {
      const ic = item._content
      if (typeof ic === 'string' || ic.constructor !== ContentFormat) {
        continue
      }
      const parent = /** @type {YNode} */ (item.parent)
      if (byParent === null) {
        byParent = new Map()
      }
      let byKey = byParent.get(parent)
      if (byKey === undefined) {
        byKey = new Map()
        byParent.set(parent, byKey)
      }
      const key = /** @type {ContentFormat} */ (ic).key
      let st = byKey.get(key)
      if (st === undefined) {
        st = { deleteSet: new Set(), postVal: null, closerCount: 0, singleCloser: null }
        byKey.set(key, st)
      }
      if (!st.deleteSet.has(item)) {
        st.deleteSet.add(item)
        st.closerCount++
        st.singleCloser = st.closerCount === 1 ? item : null
      }
    }
  }
  if (byParent === null) {
    return null
  }
  for (let i = itemsToDelete.length - 1; i >= 0; i--) {
    const item = itemsToDelete[i]
    if (!item.deleted) {
      const ic = item._content
      if (typeof ic !== 'string' && ic.constructor === ContentFormat && !closingItems.has(item)) {
        const byKey = byParent.get(/** @type {YNode} */ (item.parent))
        if (byKey === undefined) {
          continue
        }
        const st = byKey.get(/** @type {ContentFormat} */ (ic).key)
        if (st === undefined) {
          continue
        }
        if (
          (conflictedItems.set !== null && conflictedItems.set.has(item)) ||
          (filteredDeleteItems.set !== null && filteredDeleteItems.set.has(item))
        ) {
          continue
        }
        if (undoManager.deleteFilter(item)) {
          if (approvedDeleteItems.set === null) {
            approvedDeleteItems.set = new Set()
          }
          approvedDeleteItems.set.add(item)
          st.deleteSet.add(item)
        } else {
          if (filteredDeleteItems.set === null) {
            filteredDeleteItems.set = new Set()
          }
          filteredDeleteItems.set.add(item)
        }
      }
    }
  }
  /** @type {Set<Item>|null} */
  let protectedSet = null
  byParent.forEach((byKey, parent) => {
    let hasMultiCloser = false
    let totalClosers = 0
    byKey.forEach(st => {
      totalClosers += st.closerCount
      if (st.closerCount > 1) {
        hasMultiCloser = true
      }
    })
    if (!hasMultiCloser) {
      // Fast path (99.9% of format undos): each tracked key has a single closing marker, so
      // `postVal` right before `closer` equals the nearest surviving same-key `ContentFormat`
      // strictly to its left (or `m.formats` at a valid `ArraySearchMarker` once all other
      // entries in `st.deleteSet` have been passed).
      const sm = (!parent._updatingMarkers && (parent._flags & (64 | 128)) === 0 && parent._searchMarker !== null && parent._searchMarker.length > 0)
        ? parent._searchMarker
        : null
      byKey.forEach((st, key) => {
        const closer = /** @type {Item} */ (st.singleCloser)
        let prevVal = null
        let remainingToPass = st.deleteSet.size - 1
        let p = closer.left
        while (p !== null) {
          if ((p.info & 4) === 0) {
            const pc = p._content
            if (typeof pc !== 'string' && pc.constructor === ContentFormat && /** @type {ContentFormat} */ (pc).key === key) {
              if (st.deleteSet.has(p)) {
                remainingToPass--
              } else {
                prevVal = /** @type {ContentFormat} */ (pc).value
                break
              }
            } else if (remainingToPass === 0 && sm !== null && p.marker) {
              /** @type {import('../ynode.js').ArraySearchMarker | null} */
              let found = null
              for (let mi = 0; mi < sm.length; mi++) {
                if (sm[mi].p === p) {
                  found = sm[mi]
                  break
                }
              }
              if (found !== null && (found.p.info & 6) === 2) {
                prevVal = (found.formats !== null && found.formats.has(key)) ? found.formats.get(key) : null
                break
              }
            }
          }
          p = p.left
        }
        if (!equalFormats(prevVal, /** @type {ContentFormat} */ (closer._content).value)) {
          if (protectedSet === null) {
            protectedSet = new Set()
          }
          protectedSet.add(closer)
        } else {
          // Single-closer key where active format to the left of `closer` already matches
          // `closer.value` once all non-closer deletes in `st.deleteSet` run: deleting `closer`
          // after those non-closer deletes leaves active formats to its right 100% unchanged.
          if (redundantSingleClosers.set === null) {
            redundantSingleClosers.set = new Set()
          }
          redundantSingleClosers.set.add(closer)
        }
      })
      return
    }
    let cur = parent._start
    while (cur !== null && totalClosers > 0) {
      if ((cur.info & 4) === 0) {
        const curContent = cur._content
        if (typeof curContent !== 'string' && curContent.constructor === ContentFormat) {
          const cf = /** @type {ContentFormat} */ (curContent)
          const st = byKey.get(cf.key)
          if (st !== undefined) {
            if (st.deleteSet.has(cur)) {
              if (closingItems.has(cur)) {
                totalClosers--
                if (!equalFormats(st.postVal, cf.value)) {
                  if (protectedSet === null) {
                    protectedSet = new Set()
                  }
                  protectedSet.add(cur)
                  st.postVal = cf.value
                }
              }
            } else {
              st.postVal = cf.value
            }
          }
        }
      }
      cur = cur.right
    }
  })
  return protectedSet
}

/**
 * Flush deferred `ContentFormat` search-marker evictions accumulated while redoing a `StackItem`
 * with known `deletedClosers`. Because both opening and closing `ContentFormat` markers are now
 * live in the linked list:
 * - For any `(parent, key)` with a single live redone `closer` where all other redone formats for
 *   that `(parent, key)` sit strictly to its left with no intervening external same-key format and
 *   the pre-redo active format strictly to the left equals `closer.value`, `closer` is proven
 *   net-zero to its right: skip evicting at `closer` and run `evictParentSearchMarkersForFormat`
 *   only on the opening marker(s), which now see `closer` as a bounded right override and preserve
 *   all `ArraySearchMarker`s outside `[opener, closer)`.
 * - Otherwise run `evictParentSearchMarkersForFormat` on every redone `ContentFormat` for that key.
 *
 * @param {Transaction} transaction
 * @param {Array<{ parent: YNode, item: Item, isCloser: boolean }>} deferredFormats
 */
const flushDeferredRedoneFormatMarkers = (transaction, deferredFormats) => {
  if (deferredFormats.length === 2) {
    const r0 = deferredFormats[0]
    const r1 = deferredFormats[1]
    if (r0.parent === r1.parent && r0.isCloser !== r1.isCloser) {
      const parent = r0.parent
      const sm = parent._searchMarker
      if (sm === null || sm.length === 0) return
      const key0 = /** @type {ContentFormat} */ (r0.item._content).key
      const key1 = /** @type {ContentFormat} */ (r1.item._content).key
      if (key0 === key1) {
        const closer = r0.isCloser ? r0.item : r1.item
        const opener = r0.isCloser ? r1.item : r0.item
        let skipCloser = false
        if ((closer.info & 4) === 0) {
          let sawOpener = false
          /** @type {any} */
          let prevVal = null
          let aborted = false
          const canUseMarkers = (parent._flags & (8 | 64 | 128)) === 0
          let p = closer.left
          while (p !== null) {
            if ((p.info & 4) === 0) {
              const pc = p._content
              if (typeof pc !== 'string' && pc.constructor === ContentFormat && /** @type {ContentFormat} */ (pc).key === key0) {
                if (p === opener) {
                  sawOpener = true
                } else if (!sawOpener) {
                  aborted = true
                  break
                } else {
                  if (transaction._hasInsert(p._client, p._clock)) {
                    aborted = true
                  } else {
                    prevVal = /** @type {ContentFormat} */ (pc).value
                  }
                  break
                }
              } else if (sawOpener && canUseMarkers && (p.info & 6) === 2 && p.marker) {
                /** @type {import('../ynode.js').ArraySearchMarker | null} */
                let found = null
                for (let mi = 0; mi < sm.length; mi++) {
                  if (sm[mi].p === p) {
                    found = sm[mi]
                    break
                  }
                }
                if (found !== null) {
                  prevVal = (found.formats !== null && found.formats.has(key0)) ? found.formats.get(key0) : null
                  break
                }
              }
            }
            p = p.left
          }
          if (!aborted && sawOpener && equalFormats(prevVal, /** @type {ContentFormat} */ (closer._content).value)) {
            skipCloser = true
          }
        }
        if ((opener.info & 4) === 0 && sm.length > 0) {
          if (++transaction._markerOps > 32) {
            clearParentSearchMarkers(parent)
            return
          }
          evictParentSearchMarkersForFormat(parent, sm, opener)
        }
        if (!skipCloser && (closer.info & 4) === 0 && sm.length > 0) {
          if (++transaction._markerOps > 32) {
            clearParentSearchMarkers(parent)
            return
          }
          evictParentSearchMarkersForFormat(parent, sm, closer)
        }
        return
      }
    }
  }
  /** @type {Map<YNode, Map<string, { items: Array<Item>, closerCount: number, singleCloser: Item | null }>>} */
  const byParent = new Map()
  for (let i = 0; i < deferredFormats.length; i++) {
    const rec = deferredFormats[i]
    const parent = rec.parent
    const sm = parent._searchMarker
    if (sm === null || sm.length === 0) continue
    let byKey = byParent.get(parent)
    if (byKey === undefined) {
      byKey = new Map()
      byParent.set(parent, byKey)
    }
    const key = /** @type {ContentFormat} */ (rec.item._content).key
    let entry = byKey.get(key)
    if (entry === undefined) {
      entry = { items: [], closerCount: 0, singleCloser: null }
      byKey.set(key, entry)
    }
    entry.items.push(rec.item)
    if (rec.isCloser) {
      entry.closerCount++
      entry.singleCloser = entry.closerCount === 1 ? rec.item : null
    }
  }
  byParent.forEach((byKey, parent) => {
    const sm = parent._searchMarker
    if (sm === null || sm.length === 0) return
    byKey.forEach((entry, key) => {
      if (sm.length === 0) return
      const items = entry.items
      /** @type {Item | null} */
      let skipCloser = null
      if (entry.closerCount === 1 && items.length >= 2 && entry.singleCloser !== null && (entry.singleCloser.info & 4) === 0) {
        const closer = entry.singleCloser
        const otherItem = items.length === 2 ? (items[0] === closer ? items[1] : items[0]) : null
        const itemSet = otherItem === null ? new Set(items) : null
        let remaining = items.length - 1
        /** @type {any} */
        let prevVal = null
        let aborted = false
        const canUseMarkers = (parent._flags & (8 | 64 | 128)) === 0
        let p = closer.left
        while (p !== null) {
          if ((p.info & 4) === 0) {
            const pc = p._content
            if (typeof pc !== 'string' && pc.constructor === ContentFormat && /** @type {ContentFormat} */ (pc).key === key) {
              if (otherItem !== null ? p === otherItem : /** @type {Set<Item>} */ (itemSet).has(p)) {
                remaining--
              } else if (remaining > 0) {
                aborted = true
                break
              } else {
                if (transaction._hasInsert(p._client, p._clock)) {
                  aborted = true
                } else {
                  prevVal = /** @type {ContentFormat} */ (pc).value
                }
                break
              }
            } else if (remaining === 0 && canUseMarkers && (p.info & 6) === 2 && p.marker) {
              /** @type {import('../ynode.js').ArraySearchMarker | null} */
              let found = null
              for (let mi = 0; mi < sm.length; mi++) {
                if (sm[mi].p === p) {
                  found = sm[mi]
                  break
                }
              }
              if (found !== null) {
                prevVal = (found.formats !== null && found.formats.has(key)) ? found.formats.get(key) : null
                break
              }
            }
          }
          p = p.left
        }
        if (!aborted && remaining === 0 && equalFormats(prevVal, /** @type {ContentFormat} */ (closer._content).value)) {
          skipCloser = closer
        }
      }
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (it === skipCloser || (it.info & 4) !== 0) continue
        if (sm.length === 0) break
        if (++transaction._markerOps > 32) {
          clearParentSearchMarkers(parent)
          break
        }
        evictParentSearchMarkersForFormat(parent, sm, it)
      }
    })
  })
}

/**
 * @param {UndoManager} undoManager
 * @param {Array<StackItem>} stack
 * @param {'undo'|'redo'} eventType
 * @return {StackItem?}
 */
const popStackItem = (undoManager, stack, eventType) => {
  const doc = undoManager.doc
  const scope = undoManager.scope
  const prevCurrStackItem = undoManager.currStackItem
  /**
   * Mutable state holder so TypeScript control-flow narrowing stays accurate across the
   * `transact` callback and `finally` still observes the popped item if `transact` throws.
   *
   * @type {{ stackItem: StackItem|null }}
   */
  const popState = { stackItem: null }
  try {
    transact(doc, transaction => {
      /**
       * @type {StackItem|null}
       */
      let activeStackItem = null
      let performedChange = false
      let clockBeforeRedo = doc.store.getClock(doc.clientID)
      try {
        while (stack.length > 0 && popState.stackItem === null) {
          const store = doc.store
          const stackItem = /** @type {StackItem} */ (stack.pop())
          activeStackItem = stackItem
          performedChange = false
          clockBeforeRedo = store.getClock(doc.clientID)
          /** @type {Set<Item> | null} */
          let itemsToRedo = null
          /**
           * Capture redo ranges by ID as well so that if `redoItem` (via `getRedoneItem` ->
           * `getItemCleanStart`) splits an `Item` already queued in `itemsToRedo`, the newly
           * split right-half is also redone instead of being dropped.
           *
           * @type {IdSet | null}
           */
          let redoIds = null
          /** @type {Item | null} */
          let singleRedoItem = null
          let singleRedoEnd = 0
          /**
           * Capture resolved live delete ranges by ID before `stackItem.deletes` or `redoItem`
           * (via `getItemCleanStart`) can split any of those items in `StructStore`.
           *
           * @type {IdSet | null}
           */
          let deleteIds = null
          /** @type {Item | null} */
          let singleDeleteItem = null
          let singleDeleteClient = -1
          let singleDeleteClock = 0
          let singleDeleteLen = 0
          /**
           * Specific live map head `Item`s whose own origin/redone chain conflicted with a
           * concurrent remote attribute write under `ignoreRemoteAttributeChanges === false`.
           *
           * @type {{ set: Set<Item>|null }}
           */
          const conflictedItems = { set: null }
          /**
           * @param {Item} item
           */
          const markConflictedItem = item => {
            if (conflictedItems.set === null) {
              conflictedItems.set = new Set()
            }
            conflictedItems.set.add(item)
          }
          /**
           * @param {Item | null} liveItem
           * @param {number} client
           * @param {number} clock
           * @param {number} len
           */
          const queueDeleteRange = (liveItem, client, clock, len) => {
            if (
              deleteIds === null &&
              singleDeleteClient === -1 &&
              liveItem !== null &&
              liveItem._clock === clock &&
              liveItem.length === len
            ) {
              singleDeleteItem = liveItem
              singleDeleteClient = client
              singleDeleteClock = clock
              singleDeleteLen = len
              return
            }
            if (deleteIds === null) {
              deleteIds = createIdSet()
              if (singleDeleteClient !== -1) {
                deleteIds.add(singleDeleteClient, singleDeleteClock, singleDeleteLen)
                singleDeleteItem = null
                singleDeleteClient = -1
              }
            }
            deleteIds.add(client, clock, len)
          }
          /**
           * @param {Item | GC | Skip} struct
           */
          const processInsertStruct = struct => {
            if (struct.isItem) {
              const item = /** @type {Item} */ (struct)
              if (item.redone !== null) {
                const origClient = item._client
                const origClock = item._clock
                const origLen = item.length
                let offset = 0
                while (offset < origLen) {
                  const hopClock = origClock + offset
                  const { item: resolved, diff, len } = followRedoneRange(store, origClient, hopClock, origLen - offset)
                  if (resolved.isItem && !resolved.deleted && isItemInScope(doc, scope, /** @type {Item} */ (resolved))) {
                    const liveItem = /** @type {Item} */ (resolved)
                    if (!undoManager.ignoreRemoteAttributeChanges && liveItem.parentSub !== null && liveItem.right === null && hasConcurrentMapSiblingInRedoneChain(store, origClient, hopClock, stackItem, undoManager._conflictedMapHeads)) {
                      markConflictedItem(liveItem)
                    } else {
                      queueDeleteRange(diff === 0 && len === liveItem.length ? liveItem : null, liveItem._client, liveItem._clock + diff, len)
                    }
                  }
                  offset += len
                }
              } else if (!item.deleted && isItemInScope(doc, scope, item)) {
                if (!undoManager.ignoreRemoteAttributeChanges && item.parentSub !== null && item.right === null && hasConcurrentMapSibling(item, stackItem, undoManager._conflictedMapHeads)) {
                  markConflictedItem(item)
                } else {
                  queueDeleteRange(item, item._client, item._clock, item.length)
                }
              }
            }
          }

          const sIns = stackItem._inserts
          const hasSingleIns = sIns === null && stackItem._insClient !== -1
          const insEmpty = sIns === null ? !hasSingleIns : sIns.isEmpty()
          if (hasSingleIns) {
            const insClient = stackItem._insClient
            const structs = store.clients.get(insClient)
            if (structs !== undefined && structs.length > 0) {
              const firstClock = structs[0]._clock
              const lastStruct = structs[structs.length - 1]
              const nextClock = lastStruct._clock + lastStruct.length
              const startClock = math.max(stackItem._insClock, firstClock)
              const endClock = math.min(stackItem._insClock + stackItem._insLen, nextClock)
              if (startClock < endClock) {
                let si = findIndexSS(structs, startClock)
                if (structs[si].isItem && structs[si]._clock < startClock) {
                  getItemCleanStartRaw(transaction, insClient, startClock)
                  si = findIndexSS(structs, startClock)
                }
                while (si < structs.length) {
                  let struct = structs[si]
                  if (struct._clock >= endClock) break
                  if (struct.isItem && struct._clock + struct.length > endClock) {
                    struct = getItemCleanEndRaw(transaction, store, insClient, endClock - 1)
                  }
                  processInsertStruct(struct)
                  si++
                }
              }
            }
          } else if (!insEmpty) {
            iterateStructsByIdSet(transaction, /** @type {IdSet} */ (sIns), processInsertStruct)
          }

          /**
           * When multiple deleted map items target the same `(canonicalParent, parentSub)` in one
           * `StackItem` (e.g. multiple remote overwrites deleted within `captureTimeout`), keep only
           * the newest/rightmost item so redo order is independent of JS `Map` clientID order.
           *
           * @type {Map<YNode, Map<string, { item: Item, hops: number }>> | null}
           */
          let mapRedoByParent = null
          /**
           * @param {Item | GC | Skip} struct
           */
          const processDeleteStruct = struct => {
            if (struct.isItem && isItemInScope(doc, scope, /** @type {Item} */ (struct))) {
              const item = /** @type {Item} */ (struct)
              const sc = item._content
              const isGcdUnredone = item.redone === null && typeof sc !== 'string' && sc instanceof ContentDeleted
              // Merged deleted map items represent multiple sequential overwrites; only the
              // last clock holds the winning value. Split off the last clock so `redoItem`
              // never creates a live `length > 1` map head or leaks superseded values.
              if (!isGcdUnredone && item.parentSub !== null && item.length > 1) {
                getItemCleanStartRaw(transaction, item._client, item._clock + item.length - 1)
                return
              }
              if (item.parentSub !== null) {
                const { type: canonParent, hops } = resolveParentRedone(store, /** @type {YNode} */ (item.parent))
                if (mapRedoByParent === null) {
                  mapRedoByParent = new Map()
                }
                let bySub = mapRedoByParent.get(canonParent)
                if (bySub === undefined) {
                  bySub = new Map()
                  mapRedoByParent.set(canonParent, bySub)
                }
                const prev = bySub.get(item.parentSub)
                if (prev !== undefined) {
                  let structIsNewer = false
                  if (hops !== prev.hops) {
                    structIsNewer = hops < prev.hops
                  } else {
                    let cur = prev.item.right
                    while (cur !== null && cur !== item) {
                      cur = cur.right
                    }
                    structIsNewer = cur === item
                  }
                  if (!structIsNewer) {
                    return
                  }
                  if (itemsToRedo !== null) itemsToRedo.delete(prev.item)
                  if (redoIds !== null) redoIds.delete(prev.item._client, prev.item._clock, prev.item.length)
                }
                bySub.set(item.parentSub, { item, hops })
              }
              if (isGcdUnredone) {
                return
              }
              if (itemsToRedo === null) {
                itemsToRedo = new Set()
                redoIds = createIdSet()
              }
              itemsToRedo.add(item)
              ;/** @type {IdSet} */ (redoIds).add(item._client, item._clock, item.length)
            }
          }

          const sDel = stackItem._deletes
          const hasSingleDel = sDel === null && stackItem._delClient !== -1
          const delEmpty = sDel === null ? !hasSingleDel : sDel.isEmpty()
          if (hasSingleDel) {
            const delClient = stackItem._delClient
            const delClock = stackItem._delClock
            const delLen = stackItem._delLen
            const delDisjoint = insEmpty || (
              hasSingleIns
                ? (delClient !== stackItem._insClient || delClock + delLen <= stackItem._insClock || stackItem._insClock + stackItem._insLen <= delClock)
                : !(/** @type {IdSet} */ (sIns)).intersects(delClient, delClock, delLen)
            )
            if (delDisjoint) {
              const structs = store.clients.get(delClient)
              if (structs !== undefined && structs.length > 0) {
                const firstClock = structs[0]._clock
                const lastStruct = structs[structs.length - 1]
                const nextClock = lastStruct._clock + lastStruct.length
                const startClock = math.max(delClock, firstClock)
                const endClock = math.min(delClock + delLen, nextClock)
                if (startClock < endClock) {
                  let si = findIndexSS(structs, startClock)
                  if (structs[si].isItem && structs[si]._clock < startClock) {
                    getItemCleanStartRaw(transaction, delClient, startClock)
                    si = findIndexSS(structs, startClock)
                  }
                  let firstStruct = structs[si]
                  if (firstStruct.isItem && firstStruct._clock + firstStruct.length > endClock) {
                    firstStruct = getItemCleanEndRaw(transaction, store, delClient, endClock - 1)
                  }
                  if (firstStruct._clock + firstStruct.length >= endClock) {
                    // Single struct covers the entire deleted range: skip Set/IdSet/mapRedoByParent.
                    if (firstStruct.isItem && isItemInScope(doc, scope, /** @type {Item} */ (firstStruct))) {
                      let item = /** @type {Item} */ (firstStruct)
                      const sc = item._content
                      const isGcdUnredone = item.redone === null && typeof sc !== 'string' && sc instanceof ContentDeleted
                      if (!isGcdUnredone) {
                        if (item.parentSub !== null && item.length > 1) {
                          item = getItemCleanStartRaw(transaction, item._client, item._clock + item.length - 1)
                        }
                        singleRedoItem = item
                        singleRedoEnd = item._clock + item.length
                      }
                    }
                  } else {
                    processDeleteStruct(firstStruct)
                    si++
                    while (si < structs.length) {
                      let struct = structs[si]
                      if (struct._clock >= endClock) break
                      if (struct.isItem && struct._clock + struct.length > endClock) {
                        struct = getItemCleanEndRaw(transaction, store, delClient, endClock - 1)
                      }
                      processDeleteStruct(struct)
                      si++
                    }
                  }
                }
              }
            } else {
              const deletesToRedo = diffIdSet(stackItem.deletes, stackItem.inserts)
              iterateStructsByIdSet(transaction, deletesToRedo, processDeleteStruct)
            }
          } else if (!delEmpty) {
            const deletesToRedo = insEmpty ? /** @type {IdSet} */ (sDel) : diffIdSet(/** @type {IdSet} */ (sDel), stackItem.inserts)
            iterateStructsByIdSet(transaction, deletesToRedo, processDeleteStruct)
          }

          /**
           * Live map head `Item`s rejected by `undoManager.deleteFilter` during `redoItem` so
           * recursive parent redos and the subsequent `itemsToDelete` loop do not invoke
           * `deleteFilter` a second time or delete a rejected item.
           *
           * @type {{ set: Set<Item>|null }}
           */
          const filteredDeleteItems = { set: null }
          const formatMeta = stackItemFormatMeta.get(stackItem)
          // Track actual `doc.clientID` clock advancement rather than `redoItem(...) !== null`.
          let mergeLenBefore = transaction._mergeStructsArr !== null ? transaction._mergeStructsArr.length : 0
          if (singleRedoItem !== null) {
            redoItem(transaction, singleRedoItem, EMPTY_ITEM_SET, stackItem._inserts, undoManager.ignoreRemoteAttributeChanges, undoManager, stackItem._deletes, filteredDeleteItems, stackItem)
            if (
              transaction._mergeStructsArr !== null &&
              transaction._mergeStructsArr.length > mergeLenBefore &&
              singleRedoItem._clock + singleRedoItem.length < singleRedoEnd
            ) {
              itemsToRedo = new Set()
              itemsToRedo.add(singleRedoItem)
              redoIds = createIdSet()
              redoIds.add(singleRedoItem._client, singleRedoItem._clock, singleRedoEnd - singleRedoItem._clock)
            }
          }
          if (itemsToRedo !== null) {
            const deletedClosers = (formatMeta !== undefined && mapRedoByParent === null) ? formatMeta.deletedClosers : null
            /** @type {Array<{ parent: YNode, item: Item, isCloser: boolean }> | null} */
            let deferredFormats = null
            let deferredSuccess = false
            /**
             * @param {Item} struct
             */
            const redoOne = struct => {
              if (
                deletedClosers !== null &&
                struct.redone === null &&
                struct.parentSub === null &&
                typeof struct._content !== 'string' &&
                struct._content.constructor === ContentFormat
              ) {
                const p = /** @type {YNode} */ (struct.parent)
                if ((p._item === null || !p._item.deleted) && p._searchMarker !== null && p._searchMarker.length > 0 && (p._flags & 8) === 0) {
                  p._flags |= 8
                  /** @type {Item | null} */
                  let redone = null
                  try {
                    redone = redoItem(transaction, struct, /** @type {Set<Item>} */ (itemsToRedo), stackItem._inserts, undoManager.ignoreRemoteAttributeChanges, undoManager, stackItem._deletes, filteredDeleteItems, stackItem)
                  } finally {
                    p._flags &= ~8
                  }
                  if (redone !== null && redone.parent === p && (redone.info & 4) === 0 && typeof redone._content !== 'string' && redone._content.constructor === ContentFormat) {
                    if (deferredFormats === null) {
                      deferredFormats = []
                    }
                    deferredFormats.push({ parent: p, item: redone, isCloser: deletedClosers.has(struct._client, struct._clock) })
                  }
                  return
                }
              }
              redoItem(transaction, struct, /** @type {Set<Item>} */ (itemsToRedo), stackItem._inserts, undoManager.ignoreRemoteAttributeChanges, undoManager, stackItem._deletes, filteredDeleteItems, stackItem)
            }
            try {
              if (singleRedoItem === null) {
                itemsToRedo.forEach(redoOne)
              }
              // If `redoItem` split any `Item` already queued in `itemsToRedo`, redo the newly split
              // right-halves too so no deleted range in `redoIds` is silently dropped.
              if (redoIds !== null && !redoIds.isEmpty()) {
                while (transaction._mergeStructsArr !== null && transaction._mergeStructsArr.length > mergeLenBefore) {
                  mergeLenBefore = transaction._mergeStructsArr.length
                  /**
                   * @type {Array<Item>}
                   */
                  const splitRedos = []
                  iterateStructsByIdSet(transaction, redoIds, struct => {
                    if (struct instanceof Item && !(/** @type {Set<Item>} */ (itemsToRedo)).has(struct) && struct.redone === null) {
                      const sc = struct._content
                      if (typeof sc === 'string' || !(sc instanceof ContentDeleted)) {
                        ;/** @type {Set<Item>} */ (itemsToRedo).add(struct)
                        splitRedos.push(struct)
                      }
                    }
                  })
                  if (splitRedos.length === 0) {
                    break
                  }
                  for (let i = 0; i < splitRedos.length; i++) {
                    redoOne(splitRedos[i])
                  }
                }
              }
              const df = /** @type {Array<{ parent: YNode, item: Item, isCloser: boolean }> | null} */ (deferredFormats)
              if (df !== null) {
                flushDeferredRedoneFormatMarkers(transaction, df)
              }
              deferredSuccess = true
            } finally {
              const df = /** @type {Array<{ parent: YNode, item: Item, isCloser: boolean }> | null} */ (deferredFormats)
              if (df !== null && !deferredSuccess) {
                for (let i = 0; i < df.length; i++) {
                  clearParentSearchMarkers(df[i].parent)
                }
              }
            }
          }
          if (store.getClock(doc.clientID) !== clockBeforeRedo) {
            performedChange = true
          }

          let sDelItem = /** @type {Item | null} */ (singleDeleteItem)
          let dIds = /** @type {IdSet | null} */ (deleteIds)
          // If `redoItem` split the queued `sDelItem`, promote it to `dIds` so both
          // halves are visited and deleted (AUDIT-07).
          if (sDelItem !== null && (sDelItem._clock !== singleDeleteClock || sDelItem.length !== singleDeleteLen)) {
            dIds = createIdSet()
            dIds.add(singleDeleteClient, singleDeleteClock, singleDeleteLen)
            sDelItem = null
          }

          if (sDelItem !== null && dIds === null && (formatMeta === undefined || formatMeta.closers === null)) {
            if (
              !sDelItem.deleted &&
              !(conflictedItems.set !== null && conflictedItems.set.has(sDelItem)) &&
              !(filteredDeleteItems.set !== null && filteredDeleteItems.set.has(sDelItem)) &&
              undoManager.deleteFilter(sDelItem)
            ) {
              sDelItem.delete(transaction)
              performedChange = true
            }
          } else if (sDelItem !== null || (dIds !== null && !dIds.isEmpty())) {
            /**
             * @type {Array<Item>}
             */
            const itemsToDelete = []
            if (sDelItem !== null) {
              if (!sDelItem.deleted) {
                itemsToDelete.push(sDelItem)
              }
            } else if (dIds !== null && !dIds.isEmpty()) {
              iterateStructsByIdSet(transaction, dIds, struct => {
                if (struct instanceof Item && !struct.deleted) {
                  itemsToDelete.push(struct)
                }
              })
            }
            if (itemsToDelete.length > 0) {
              /** @type {{ set: Set<Item>|null }} */
              const approvedDeleteItems = { set: null }
              /** @type {{ set: Set<Item>|null }} */
              const redundantSingleClosers = { set: null }
              const protectedFormatDeletes = (formatMeta !== undefined && formatMeta.closers !== null)
                ? collectProtectedFormatDeletes(transaction, itemsToDelete, stackItem, undoManager, conflictedItems, filteredDeleteItems, approvedDeleteItems, redundantSingleClosers)
                : null
              /** @type {Array<Item> | null} */
              let deferredRedundantClosers = null
              // We want to delete in reverse order so that children are deleted before
              // parents, so we have more information available when items are filtered.
              for (let i = itemsToDelete.length - 1; i >= 0; i--) {
                const item = itemsToDelete[i]
                if (
                  !item.deleted &&
                  !(conflictedItems.set !== null && conflictedItems.set.has(item)) &&
                  !(filteredDeleteItems.set !== null && filteredDeleteItems.set.has(item)) &&
                  !(protectedFormatDeletes !== null && protectedFormatDeletes.has(item)) &&
                  ((approvedDeleteItems.set !== null && approvedDeleteItems.set.has(item)) || undoManager.deleteFilter(item))
                ) {
                  if (redundantSingleClosers.set !== null && redundantSingleClosers.set.has(item) && item.parentSub === null) {
                    if (deferredRedundantClosers === null) {
                      deferredRedundantClosers = []
                    }
                    deferredRedundantClosers.push(item)
                  } else {
                    item.delete(transaction)
                    performedChange = true
                  }
                }
              }
              if (deferredRedundantClosers !== null) {
                for (let i = 0; i < deferredRedundantClosers.length; i++) {
                  const closer = deferredRedundantClosers[i]
                  if (!closer.deleted) {
                    const parent = /** @type {YNode} */ (closer.parent)
                    const prevUpdating = (parent._flags & 8) !== 0
                    if (!prevUpdating) parent._flags |= 8
                    try {
                      closer.delete(transaction)
                    } finally {
                      if (!prevUpdating) parent._flags &= ~8
                    }
                    performedChange = true
                  }
                }
              }
            }
          }
          releaseSingleStackItem(transaction, undoManager, stackItem)
          if (performedChange) {
            undoManager.currStackItem = stackItem
            popState.stackItem = stackItem
          }
          activeStackItem = null
        }
      } finally {
        if (activeStackItem !== null) {
          if (!performedChange && doc.store.getClock(doc.clientID) !== clockBeforeRedo) {
            performedChange = true
          }
          releaseSingleStackItem(transaction, undoManager, activeStackItem)
          if (popState.stackItem === null && performedChange) {
            undoManager.currStackItem = activeStackItem
            popState.stackItem = activeStackItem
          }
        }
        if (popState.stackItem !== null) {
          let entry = undoManager._txOps.get(transaction)
          if (entry === undefined) {
            entry = { ops: [], clearUndo: false, clearRedo: false }
            undoManager._txOps.set(transaction, entry)
            undoManager._pendingTxOpsCount++
          }
          entry.ops.push({ mode: eventType, stackItem: popState.stackItem })
          if (eventType === 'undo') {
            entry.clearRedo = false
          } else {
            entry.clearUndo = false
          }
        }
        if (eventType === 'undo' && undoManager.undoStack.length === 0 && !undoManager._evictedRedoDeletes.isEmpty()) {
          undoManager._evictedRedoDeletes = createIdSet()
        }
      }
    }, undoManager)
  } finally {
    undoManager.currStackItem = prevCurrStackItem
  }
  return popState.stackItem
}

/**
 * @typedef {Object} UndoManagerOptions
 * @property {number} [UndoManagerOptions.captureTimeout=500]
 * @property {number} [UndoManagerOptions.maxStackSize=Infinity] Maximum number of entries retained in `undoStack` (and `redoStack`). Oldest entries exceeding the cap are evicted and their released deleted content is immediately eligible for GC when `doc.gc` is enabled. Defaults to `Infinity` (unbounded, upstream Yjs default).
 * @property {function(Transaction):boolean} [UndoManagerOptions.captureTransaction] Do not capture changes of a Transaction if result false.
 * @property {function(Item):boolean} [UndoManagerOptions.deleteFilter=()=>true] Sometimes
 * it is necessary to filter what an Undo/Redo operation can delete. If this
 * filter returns false, the type/item won't be deleted even it is in the
 * undo/redo scope.
 * @property {Set<any>} [UndoManagerOptions.trackedOrigins=new Set([null])]
 * @property {boolean} [ignoreRemoteAttributeChanges] By default, the UndoManager will never overwrite remote changes. In some cases this might be the expected behavior. This property enables overwriting remote changes on attribute changes. (previously named `ignoreRemoteMapChanges`)
 * @property {Doc} [doc] The document that this UndoManager operates on. Only needed if typeScope is empty.
 */

/**
 * @typedef {Object} StackItemEvent
 * @property {StackItem} StackItemEvent.stackItem
 * @property {any} StackItemEvent.origin
 * @property {'undo'|'redo'} StackItemEvent.type
 * @property {Map<YNode,Array<YEvent<any>>>} StackItemEvent.changedParentTypes
 */

/**
 * Fires 'stack-item-added' event when a stack item was added to either the undo- or
 * the redo-stack. You may store additional stack information via the
 * metadata property on `event.stackItem.meta` (it is a `Map` of metadata properties).
 * Fires 'stack-item-popped' event when a stack item was popped from either the
 * undo- or the redo-stack. You may restore the saved stack information from `event.stackItem.meta`.
 *
 * @extends {ObservableV2<{'stack-item-added':function(StackItemEvent, UndoManager):void, 'stack-item-popped': function(StackItemEvent, UndoManager):void, 'stack-cleared': function({ undoStackCleared: boolean, redoStackCleared: boolean }):void, 'stack-item-updated': function(StackItemEvent, UndoManager):void }>}
 */
export class UndoManager extends ObservableV2 {
  /**
   * @param {Doc|YNode|Array<YNode>} typeScope Limits the scope of the UndoManager. If this is set to a ydoc instance, all changes on that ydoc will be undone. If set to a specific type, only changes on that type or its children will be undone. Also accepts an array of types.
   * @param {UndoManagerOptions} options
   */
  constructor (typeScope, {
    captureTimeout = 500,
    maxStackSize = Infinity,
    captureTransaction = defaultCaptureTransaction,
    deleteFilter = () => true,
    trackedOrigins = new Set([null]),
    ignoreRemoteAttributeChanges = false,
    doc = /** @type {Doc} */ (array.isArray(typeScope) ? typeScope[0].doc : typeScope instanceof Doc ? typeScope : typeScope.doc)
  } = {}) {
    super()
    /**
     * @type {Array<YNode | Doc>}
     */
    this.scope = []
    this.doc = doc
    this.addToScope(typeScope)
    this.deleteFilter = deleteFilter
    trackedOrigins.add(this)
    this.trackedOrigins = trackedOrigins
    this.captureTransaction = captureTransaction
    /**
     * @type {Array<StackItem>}
     */
    this.undoStack = []
    /**
     * @type {Array<StackItem>}
     */
    this.redoStack = []
    /**
     * Whether the client is currently undoing (calling UndoManager.undo)
     *
     * @type {boolean}
     */
    this.undoing = false
    this.redoing = false
    /**
     * The currently popped stack item if UndoManager.undoing or UndoManager.redoing
     *
     * @type {StackItem|null}
     */
    this.currStackItem = null
    /**
     * Per-transaction undo/redo operations recorded for every `popStackItem` call (both top-level
     * and nested/reentrant) so `clearStacks` and `afterTransactionHandler` handle inverse capture,
     * `clear()`, and chronological `stack-item-popped` emission identically across all call depths.
     *
     * @type {WeakMap<Transaction, { ops: Array<{ mode: 'undo'|'redo', stackItem: StackItem }>, clearUndo: boolean, clearRedo: boolean }>}
     */
    this._txOps = new WeakMap()
    /** @type {number} */
    this._pendingTxOpsCount = 0
    /**
     * Saved `(undoing, redoing, currStackItem)` state per transaction synced in `beforeObserverCalls`
     * so `observe`/`observeDeep`/`delta` listeners always observe the exact flags for the current
     * transaction (never stale flags from an enclosing top-level `undo()`/`redo()`), and restored
     * in `afterTransaction` (or `afterTransactionCleanup` if an earlier listener throws).
     *
     * @type {WeakMap<Transaction, { undoing: boolean, redoing: boolean, currStackItem: StackItem|null }>}
     */
    this._savedTxState = new WeakMap()
    /** @type {number} */
    this._savedTxStateCount = 0
    /** @type {boolean} */
    this._isAlive = true
    /**
     * IDs of map head `Item`s that defeated a concurrent untracked/remote sibling via YATA LWW
     * while tracked by this `UndoManager` (handles deleted local origin chains without false
     * positives on causally prior synced history).
     *
     * @type {IdSet}
     */
    this._conflictedMapHeads = createIdSet()
    /**
     * IDs of deleted redone map `Item` clocks cloned from a pre-conflict ancestor and
     * overwritten offline before a concurrent untracked/remote LWW sibling arrived.
     * Prevents `redoItem` from rolling a conflicted offline head back to a pre-conflict
     * value across offline `set -> undo -> redo` (or `set -> undo -> set`) chains.
     *
     * @type {IdSet}
     */
    this._conflictedRedoneDeletes = createIdSet()
    /**
     * IDs of in-scope map attribute items deleted by `this.redoStack` entries evicted via
     * branching edits or `clear(false, true)` while `this.undoStack` is non-empty. Preserves
     * single-user branching undo on root maps and restored parent `YNode`s without ever
     * authorizing remote/untracked writes or deletions. Cleared whenever `undoStack` empties,
     * `clear(true, ...)`, or `destroy()` is called.
     *
     * @type {IdSet}
     */
    this._evictedRedoDeletes = createIdSet()
    this.lastChange = 0
    this.ignoreRemoteAttributeChanges = ignoreRemoteAttributeChanges
    this.captureTimeout = captureTimeout
    /**
     * Maximum number of entries retained per stack (`Infinity` = unbounded).
     * @type {number}
     */
    this.maxStackSize = maxStackSize
    /**
     * @param {Transaction} transaction
     */
    this.beforeObserverCallsHandler = transaction => {
      const txEntry = this._pendingTxOpsCount > 0 ? this._txOps.get(transaction) : undefined
      if (txEntry === undefined && !this.undoing && !this.redoing && this.currStackItem === null) {
        return
      }
      if (!this._savedTxState.has(transaction)) {
        this._savedTxStateCount++
      }
      this._savedTxState.set(transaction, {
        undoing: this.undoing,
        redoing: this.redoing,
        currStackItem: this.currStackItem
      })
      const lastTxOp = txEntry !== undefined && txEntry.ops.length > 0 ? txEntry.ops[txEntry.ops.length - 1] : undefined
      this.undoing = lastTxOp !== undefined && lastTxOp.mode === 'undo'
      this.redoing = lastTxOp !== undefined && lastTxOp.mode === 'redo'
      this.currStackItem = lastTxOp !== undefined ? lastTxOp.stackItem : null
    }
    /**
     * @param {Transaction} transaction
     */
    this.afterTransactionCleanupHandler = transaction => {
      if (this._savedTxStateCount > 0) {
        const savedState = this._savedTxState.get(transaction)
        if (savedState !== undefined) {
          this._savedTxState.delete(transaction)
          this._savedTxStateCount--
          this.undoing = savedState.undoing
          this.redoing = savedState.redoing
          this.currStackItem = savedState.currStackItem
        }
      }
      if (this._pendingTxOpsCount > 0 && this._txOps.delete(transaction)) {
        this._pendingTxOpsCount--
      }
    }
    /**
     * @param {Transaction} transaction
     */
    this.afterTransactionHandler = transaction => {
      const savedState = this._savedTxStateCount > 0 ? this._savedTxState.get(transaction) : undefined
      if (savedState !== undefined) {
        this._savedTxState.delete(transaction)
        this._savedTxStateCount--
      }
      const prevUndoing = savedState !== undefined ? savedState.undoing : this.undoing
      const prevRedoing = savedState !== undefined ? savedState.redoing : this.redoing
      const prevCurrStackItem = savedState !== undefined ? savedState.currStackItem : this.currStackItem
      try {
        const txEntry = this._pendingTxOpsCount > 0 ? this._txOps.get(transaction) : undefined
        if (txEntry !== undefined && this._txOps.delete(transaction)) {
          this._pendingTxOpsCount--
        }
        const txOps = txEntry !== undefined ? txEntry.ops : undefined
        // Only track certain transactions (check trackedOrigins before scope ancestor walk)
        const shouldCapture =
          (this.captureTransaction === defaultCaptureTransaction || this.captureTransaction(transaction)) &&
          (txOps !== undefined || this.trackedOrigins.has(transaction.origin) || (Boolean(transaction.origin) && this.trackedOrigins.has(transaction.origin.constructor))) &&
          isScopeChangedTransaction(this.doc, this.scope, transaction)
        if (!shouldCapture && txOps === undefined) {
          recordConcurrentMapConflicts(this, transaction)
          recordRemoteDeletedClosers(this, transaction)
          return
        }
        const lastTxOp = txOps !== undefined && txOps.length > 0 ? txOps[txOps.length - 1] : undefined
        const undoing = lastTxOp !== undefined && lastTxOp.mode === 'undo'
        const redoing = lastTxOp !== undefined && lastTxOp.mode === 'redo'
        const clearedTarget = txEntry !== undefined && (undoing ? txEntry.clearRedo : txEntry.clearUndo)
        this.undoing = undoing
        this.redoing = redoing
        this.currStackItem = lastTxOp !== undefined ? lastTxOp.stackItem : null
        /** @type {unknown} */
        let firstErr = null
        let hasErr = false
        const txDs = transaction._deleteSet
        const hasTxDeletes = txDs !== null && !txDs.isEmpty()
        if (shouldCapture && !clearedTarget) {
          if (undoing) {
            this.stopCapturing() // next undo should not be appended to last stack item
          } else if (!redoing && this.redoStack.length > 0) {
            // neither undoing nor redoing: delete redoStack (do not poison future pending ops queued by observers)
            clearStacks(this, false, true, false)
          }
          // Re-check liveness and bind `stack` AFTER `clearStacks` because a `'stack-cleared'`
          // listener may have called `um.clear()` (replacing `this.undoStack`) or `um.destroy()`.
          if (this._isAlive) {
            const stack = undoing ? this.redoStack : this.undoStack
            const maxSize = normalizeMaxStackSize(this.maxStackSize)
            if (maxSize === 0) {
              if (stack.length > 0) {
                const evicted = stack.splice(0, stack.length)
                const recordEvicted = (stack === this.redoStack && this.undoStack.length > 0) ? this._evictedRedoDeletes : null
                releaseStackItems(transaction, this, evicted, recordEvicted)
              }
              if (undoing && this.undoStack.length > 0 && hasTxDeletes) {
                recordEvictedRedoMapDeletes(transaction.doc, this.scope, /** @type {IdSet} */ (txDs), this._evictedRedoDeletes)
              }
              if (this.undoStack.length === 0 && !this._evictedRedoDeletes.isEmpty()) {
                this._evictedRedoDeletes = createIdSet()
              }
              if (this.undoStack.length === 0 && this.redoStack.length === 0) {
                if (!this._conflictedMapHeads.isEmpty()) {
                  this._conflictedMapHeads = createIdSet()
                }
                if (!this._conflictedRedoneDeletes.isEmpty()) {
                  this._conflictedRedoneDeletes = createIdSet()
                }
              }
              if (!undoing && !redoing) {
                this.lastChange = 0
              }
            } else {
              const txInsSet = transaction._insertSet
              let hasSingleIns = false
              let singleInsClient = -1
              let singleInsClock = 0
              let singleInsLen = 0
              if (txInsSet === null) {
                if (transaction._insClient !== -1) {
                  hasSingleIns = true
                  singleInsClient = transaction._insClient
                  singleInsClock = transaction._insClock
                  singleInsLen = transaction._insLen
                }
              } else if (txInsSet.clients.size === 1) {
                for (const [c, r] of txInsSet.clients) {
                  const ids = r.getIds()
                  if (ids.length === 1 && !r._hasAttrs) {
                    hasSingleIns = true
                    singleInsClient = c
                    singleInsClock = ids[0].clock
                    singleInsLen = ids[0].len
                  }
                }
              }
              const hasAnyIns = hasSingleIns || (txInsSet !== null && !txInsSet.isEmpty())
              let hasSingleDel = false
              let singleDelClient = -1
              let singleDelClock = 0
              let singleDelLen = 0
              if (hasTxDeletes && /** @type {IdSet} */ (txDs).clients.size === 1) {
                for (const [c, r] of /** @type {IdSet} */ (txDs).clients) {
                  const ids = r.getIds()
                  if (ids.length === 1 && !r._hasAttrs) {
                    hasSingleDel = true
                    singleDelClient = c
                    singleDelClock = ids[0].clock
                    singleDelLen = ids[0].len
                  }
                }
              }
              const customEmit = this.emit !== ObservableV2.prototype.emit
              const hasStackObs = customEmit || (this._observers.size > 0 && (this._observers.has('stack-item-added') || this._observers.has('stack-item-updated')))
              const now = time.getUnixTime()
              let didAdd = false
              /** @type {IdSet | null} */
              let prevOpDeletes = null
              let prevDelInlineClient = -1
              let prevDelInlineClock = 0
              let prevDelInlineLen = 0
              if (this.lastChange > 0 && now - this.lastChange < this.captureTimeout && stack.length > 0 && !undoing && !redoing) {
                // append change to last stack op
                const lastOp = stack[stack.length - 1]
                if (hasTxDeletes) {
                  const delSet = /** @type {IdSet} */ (txDs)
                  if (!hasStackObs && hasSingleDel && lastOp._deletes === null) {
                    if (lastOp._delClient === -1) {
                      lastOp._delClient = singleDelClient
                      lastOp._delClock = singleDelClock
                      lastOp._delLen = singleDelLen
                    } else if (lastOp._delClient === singleDelClient && singleDelClock + singleDelLen === lastOp._delClock) {
                      prevDelInlineClient = lastOp._delClient
                      prevDelInlineClock = lastOp._delClock
                      prevDelInlineLen = lastOp._delLen
                      lastOp._delClock = singleDelClock
                      lastOp._delLen += singleDelLen
                    } else if (lastOp._delClient === singleDelClient && lastOp._delClock + lastOp._delLen === singleDelClock) {
                      prevDelInlineClient = lastOp._delClient
                      prevDelInlineClock = lastOp._delClock
                      prevDelInlineLen = lastOp._delLen
                      lastOp._delLen += singleDelLen
                    } else {
                      const prevDel = lastOp.deletes
                      prevOpDeletes = prevDel
                      lastOp.deletes = mergeIdSets([prevDel, delSet])
                    }
                  } else {
                    const prevDel = lastOp._deletes !== null ? lastOp._deletes : (lastOp._delClient !== -1 ? lastOp.deletes : null)
                    if (prevDel !== null && prevDel.clients.size > 0) {
                      prevOpDeletes = prevDel
                      lastOp.deletes = mergeIdSets([prevDel, delSet])
                    } else {
                      lastOp.deletes = mergeIdSets([delSet])
                    }
                  }
                } else if (hasStackObs) {
                  if (lastOp._deletes === null && lastOp._delClient === -1) {
                    lastOp.deletes = createIdSet()
                  } else {
                    lastOp.deletes = mergeIdSets([lastOp.deletes])
                  }
                }
                if (!hasAnyIns) {
                  if (hasStackObs) {
                    lastOp.inserts = mergeIdSets([lastOp.inserts])
                  }
                } else if (!hasStackObs && hasSingleIns && lastOp._inserts === null) {
                  if (lastOp._insClient === -1) {
                    lastOp._insClient = singleInsClient
                    lastOp._insClock = singleInsClock
                    lastOp._insLen = singleInsLen
                  } else if (lastOp._insClient === singleInsClient && lastOp._insClock + lastOp._insLen === singleInsClock) {
                    lastOp._insLen += singleInsLen
                  } else {
                    lastOp.inserts = mergeIdSets([lastOp.inserts, transaction.insertSet])
                  }
                } else {
                  lastOp.inserts = mergeIdSets([lastOp.inserts, transaction.insertSet])
                }
              } else {
                // create a new stack op
                const del = (hasTxDeletes && !hasSingleDel) ? /** @type {IdSet} */ (txDs) : null
                const dc = hasSingleDel ? singleDelClient : -1
                const dk = hasSingleDel ? singleDelClock : 0
                const dl = hasSingleDel ? singleDelLen : 0
                if (hasSingleIns || !hasAnyIns) {
                  stack.push(createInternalStackItem(
                    null,
                    hasSingleIns ? singleInsClient : -1,
                    hasSingleIns ? singleInsClock : 0,
                    hasSingleIns ? singleInsLen : 0,
                    del,
                    dc,
                    dk,
                    dl
                  ))
                } else {
                  stack.push(createInternalStackItem(txInsSet, -1, 0, 0, del, dc, dk, dl))
                }
                didAdd = true
              }
              if (!undoing && !redoing) {
                this.lastChange = now
              }
              let needsFormatMeta = transaction._closingFormats !== null || transaction._hasFormatChange
              if (!needsFormatMeta && txOps !== undefined) {
                for (let i = 0; i < txOps.length; i++) {
                  if (stackItemFormatMeta.has(txOps[i].stackItem)) {
                    needsFormatMeta = true
                    break
                  }
                }
              }
              if (needsFormatMeta) {
                recordStackItemFormatMeta(this.doc, this.scope, transaction, stack[stack.length - 1], didAdd, txOps)
              }
              // make sure that deleted structs are not gc'd
              if (hasTxDeletes) {
                keepDeletedItemsInScope(
                  transaction,
                  this.scope,
                  /** @type {IdSet} */ (txDs),
                  this.doc.gc && maxSize < Infinity,
                  prevOpDeletes,
                  singleDelClient,
                  singleDelClock,
                  singleDelLen,
                  prevDelInlineClient,
                  prevDelInlineClock,
                  prevDelInlineLen
                )
              }
              // Evict oldest StackItems exceeding maxStackSize directly on the active transaction
              // so released deleted structs are reclaimed in cleanupTransactions with zero extra tx.
              if (stack.length > maxSize) {
                const recordEvicted = (stack === this.redoStack && this.undoStack.length > 0) ? this._evictedRedoDeletes : null
                if (stack.length - maxSize === 1) {
                  const evictedItem = /** @type {StackItem} */ (stack.shift())
                  releaseSingleStackItem(transaction, this, evictedItem, recordEvicted)
                } else {
                  const evicted = stack.splice(0, stack.length - maxSize)
                  releaseStackItems(transaction, this, evicted, recordEvicted)
                }
              }
              const eventName = didAdd ? 'stack-item-added' : 'stack-item-updated'
              if (customEmit || (this._observers.size > 0 && this._observers.has(eventName))) {
                /**
                 * @type {[StackItemEvent, UndoManager]}
                 */
                const changeEvent = [{ stackItem: stack[stack.length - 1], origin: transaction.origin, type: undoing ? 'redo' : 'undo', changedParentTypes: transaction.changedParentTypes }, this]
                try {
                  this.emit(eventName, changeEvent)
                } catch (err) {
                  if (!hasErr) {
                    hasErr = true
                    firstErr = err
                  }
                }
              }
            }
          }
        } else if (shouldCapture && undoing && clearedTarget && this.undoStack.length > 0 && hasTxDeletes) {
          recordEvictedRedoMapDeletes(transaction.doc, this.scope, /** @type {IdSet} */ (txDs), this._evictedRedoDeletes)
        }
        if (txOps !== undefined) {
          const hasPopObs = this.emit !== ObservableV2.prototype.emit || (this._observers.size > 0 && this._observers.has('stack-item-popped'))
          for (let i = 0; i < txOps.length; i++) {
            const op = txOps[i]
            this.undoing = op.mode === 'undo'
            this.redoing = op.mode === 'redo'
            this.currStackItem = op.stackItem
            if (hasPopObs) {
              try {
                this.emit('stack-item-popped', [{ stackItem: op.stackItem, type: op.mode, changedParentTypes: transaction.changedParentTypes, origin: transaction.origin }, this])
              } catch (err) {
                if (!hasErr) {
                  hasErr = true
                  firstErr = err
                }
              }
            }
          }
        }
        if (hasErr) {
          throw firstErr
        }
      } finally {
        this.undoing = prevUndoing
        this.redoing = prevRedoing
        this.currStackItem = prevCurrStackItem
      }
    }
    this.destroy = this.destroy.bind(this)
    this.doc.on('beforeObserverCalls', this.beforeObserverCallsHandler)
    this.doc.on('afterTransaction', this.afterTransactionHandler)
    this.doc.on('afterTransactionCleanup', this.afterTransactionCleanupHandler)
    this.doc.on('destroy', this.destroy)
    let ums = docUndoManagers.get(this.doc)
    if (ums === undefined) {
      ums = new Set()
      docUndoManagers.set(this.doc, ums)
    }
    ums.add(this)
  }

  /**
   * Extend the scope.
   *
   * @param {Array<YNode | Doc> | YNode | Doc} ynodes
   */
  addToScope (ynodes) {
    const tmpSet = new Set(this.scope)
    ynodes = array.isArray(ynodes) ? ynodes : [ynodes]
    ynodes.forEach(ynode => {
      if (!tmpSet.has(ynode)) {
        tmpSet.add(ynode)
        if (ynode instanceof YNode ? ynode.doc !== this.doc : ynode !== this.doc) logging.warn('[yjs#509] Not same Y.Doc') // use MultiDocUndoManager instead. also see https://github.com/yjs/yjs/issues/509
        this.scope.push(ynode)
      }
    })
  }

  /**
   * @param {any} origin
   */
  addTrackedOrigin (origin) {
    this.trackedOrigins.add(origin)
  }

  /**
   * @param {any} origin
   */
  removeTrackedOrigin (origin) {
    this.trackedOrigins.delete(origin)
  }

  clear (clearUndoStack = true, clearRedoStack = true) {
    clearStacks(this, clearUndoStack, clearRedoStack, true)
  }

  /**
   * UndoManager merges Undo-StackItem if they are created within time-gap
   * smaller than `options.captureTimeout`. Call `um.stopCapturing()` so that the next
   * StackItem won't be merged.
   *
   *
   * @example
   *     // without stopCapturing
   *     ytext.insert(0, 'a')
   *     ytext.insert(1, 'b')
   *     um.undo()
   *     ytext.toString() // => '' (note that 'ab' was removed)
   *     // with stopCapturing
   *     ytext.insert(0, 'a')
   *     um.stopCapturing()
   *     ytext.insert(0, 'b')
   *     um.undo()
   *     ytext.toString() // => 'a' (note that only 'b' was removed)
   *
   */
  stopCapturing () {
    this.lastChange = 0
  }

  /**
   * Undo last changes on type.
   *
   * @return {StackItem?} Returns StackItem if a change was applied
   */
  undo () {
    const prevUndoing = this.undoing
    const prevRedoing = this.redoing
    this.undoing = true
    this.redoing = false
    let res
    try {
      res = popStackItem(this, this.undoStack, 'undo')
    } finally {
      this.undoing = prevUndoing
      this.redoing = prevRedoing
    }
    return res
  }

  /**
   * Redo last undo operation.
   *
   * @return {StackItem?} Returns StackItem if a change was applied
   */
  redo () {
    const prevUndoing = this.undoing
    const prevRedoing = this.redoing
    this.undoing = false
    this.redoing = true
    let res
    try {
      res = popStackItem(this, this.redoStack, 'redo')
    } finally {
      this.undoing = prevUndoing
      this.redoing = prevRedoing
    }
    return res
  }

  /**
   * Are undo steps available?
   *
   * @return {boolean} `true` if undo is possible
   */
  canUndo () {
    return this.undoStack.length > 0
  }

  /**
   * Are redo steps available?
   *
   * @return {boolean} `true` if redo is possible
   */
  canRedo () {
    return this.redoStack.length > 0
  }

  destroy () {
    this._isAlive = false
    const ums = docUndoManagers.get(this.doc)
    if (ums !== undefined) {
      ums.delete(this)
      if (ums.size === 0) {
        docUndoManagers.delete(this.doc)
      }
    }
    this.trackedOrigins.delete(this)
    this.doc.off('beforeObserverCalls', this.beforeObserverCallsHandler)
    this.doc.off('afterTransaction', this.afterTransactionHandler)
    this.doc.off('afterTransactionCleanup', this.afterTransactionCleanupHandler)
    this.doc.off('destroy', this.destroy)
    this.undoing = false
    this.redoing = false
    this.currStackItem = null
    if (!this.doc.isDestroyed && (this.undoStack.length > 0 || this.redoStack.length > 0)) {
      this.doc.transact(tr => {
        const oldUndo = this.undoStack
        const oldRedo = this.redoStack
        this.undoStack = []
        this.redoStack = []
        releaseStackItems(tr, this, oldUndo.length > 0 && oldRedo.length > 0 ? oldUndo.concat(oldRedo) : (oldUndo.length > 0 ? oldUndo : oldRedo))
      }, clearOrigin)
    } else {
      this.undoStack = []
      this.redoStack = []
    }
    this._conflictedMapHeads = createIdSet()
    this._conflictedRedoneDeletes = createIdSet()
    this._evictedRedoDeletes = createIdSet()
    super.destroy()
  }
}

/**
 * @experimental
 *
 * This is not guaranteed to work on documents with gc enabled!
 *
 * @param {Doc} ydoc
 * @param {ContentIds} contentIds
 * @param {UndoManagerOptions} opts
 */
export const undoContentIds = (ydoc, contentIds, opts = {}) => {
  const um = new UndoManager(ydoc, opts)
  try {
    um.undoStack.push(new StackItem(diffIdSet(contentIds.inserts, contentIds.deletes), diffIdSet(contentIds.deletes, contentIds.inserts)))
    um.undo()
  } finally {
    um.clear()
    um.destroy()
  }
}

/**
 * Follow any existing `parent._item.redone` chain without mutating the store (traversing
 * intermediate GC'd `ContentDeleted` hops that preserve `.redone`) to identify the canonical
 * target `YNode` and hop depth for comparing two map items in `itemsToRedo`.
 *
 * @param {StructStore} store
 * @param {YNode} parent
 * @return {{ type: YNode, hops: number }}
 */
const resolveParentRedone = (store, parent) => {
  let type = parent
  let hops = 0
  let step = 0
  let parentItem = type._item
  while (parentItem !== null && parentItem.redone !== null) {
    const next = getNextRedoneItem(store, parentItem)
    if (next === null) {
      break
    }
    parentItem = next
    step++
    const pc = parentItem._content
    if (typeof pc !== 'string' && pc instanceof ContentType) {
      type = pc.type
      hops = step
    }
  }
  return { type, hops }
}

/**
 * @param {Array<StackItem>} stack
 * @param {number} client
 * @param {number} clock
 */
const isClockDeletedByUndoStack = (stack, client, clock) => {
  for (let i = 0; i < stack.length; i++) {
    if (stackItemHasDelete(stack[i], client, clock)) {
      return true
    }
  }
  return false
}

/**
 * Check whether every clock of `item` (`[clock, clock + length)`) is contained in `itemsToDelete`
 * or `stackItem` inserts without materializing `stackItem._inserts`.
 *
 * @param {IdSet | null} idSet
 * @param {StackItem | null} stackItem
 * @param {Item} item
 * @return {boolean}
 */
const isMapItemCoveredByIdSet = (idSet, stackItem, item) => {
  if (stackItem !== null) {
    return item.length === 1
      ? stackItemHasInsert(stackItem, item._client, item._clock)
      : stackItemCoversInsert(stackItem, item._client, item._clock, item.length)
  }
  if (idSet === null) return false
  return item.length === 1
    ? idSet.has(item._client, item._clock)
    : idSet.covers(item._client, item._clock, item.length)
}

/**
 * Check whether a single clock `(client, clock)` is authorized by `itemsToDelete`
 * (`stackItem.inserts`) or by `um.undoStack`/`um.redoStack` deletes.
 *
 * @param {number} client
 * @param {number} clock
 * @param {IdSet | null} itemsToDelete
 * @param {StackItem | null} stackItem
 * @param {UndoManager} um
 * @return {boolean}
 */
const isClockAuthorized = (client, clock, itemsToDelete, stackItem, um) =>
  (stackItem !== null ? stackItemHasInsert(stackItem, client, clock) : (itemsToDelete !== null && itemsToDelete.has(client, clock))) ||
  isClockDeletedByUndoStack(um.undoStack, client, clock) ||
  isClockDeletedByUndoStack(um.redoStack, client, clock) ||
  um._evictedRedoDeletes.has(client, clock)

/**
 * Check whether every clock of `item` (`[clock, clock + length)`) is authorized to be stepped
 * past during `redoItem` under `ignoreRemoteAttributeChanges === false` — i.e., covered by
 * `itemsToDelete` (`stackItem.inserts`) or by `um.undoStack`/`um.redoStack` deletes.
 *
 * @param {Item} item
 * @param {IdSet | null} itemsToDelete
 * @param {StackItem | null} stackItem
 * @param {UndoManager} um
 * @return {boolean}
 */
const isMapItemAuthorized = (item, itemsToDelete, stackItem, um) => {
  const client = item._client
  const start = item._clock
  if (item.length === 1) {
    return isClockAuthorized(client, start, itemsToDelete, stackItem, um)
  }
  if (stackItem !== null ? stackItemCoversInsert(stackItem, client, start, item.length) : (itemsToDelete !== null && itemsToDelete.covers(client, start, item.length))) {
    return true
  }
  for (let c = start, end = start + item.length; c < end; c++) {
    if (!isClockAuthorized(client, c, itemsToDelete, stackItem, um)) {
      return false
    }
  }
  return true
}

/**
 * Check whether the winning clock (`item.lastId`) of a deleted map item was deleted by
 * `stackItemDeletes`, `um.undoStack`, or `um.redoStack` (distinguishing tracked/local
 * deletions from an untracked/remote `deleteAttr`).
 *
 * @param {UndoManager} um
 * @param {Item} item
 * @param {IdSet | null} stackItemDeletes
 * @param {StackItem | null} stackItem
 * @return {boolean}
 */
const isMapHeadDeletedByUm = (um, item, stackItemDeletes, stackItem) => {
  const client = item._client
  const lastClock = item._clock + item.length - 1
  return (stackItem !== null ? stackItemHasDelete(stackItem, client, lastClock) : (stackItemDeletes !== null && stackItemDeletes.has(client, lastClock))) ||
    isClockDeletedByUndoStack(um.undoStack, client, lastClock) ||
    isClockDeletedByUndoStack(um.redoStack, client, lastClock) ||
    um._evictedRedoDeletes.has(client, lastClock)
}

/**
 * Check whether an unauthorized concurrent map sibling was integrated between `item.origin`
 * and `item` (or recorded in `um._conflictedMapHeads`), catching remote writes that slid
 * under a `.redone` hop on either the same parent or a restored parent `YNode`.
 *
 * @param {Item} item
 * @param {IdSet | null} itemsToDelete
 * @param {StackItem | null} stackItem
 * @param {UndoManager} um
 * @return {boolean}
 */
const hasUnauthorizedConcurrentSibling = (item, itemsToDelete, stackItem, um) => {
  if (!um._conflictedMapHeads.isEmpty() && um._conflictedMapHeads.has(item._client, item._clock)) {
    return true
  }
  const hasOrigin = (item.info & binary.BIT8) !== 0
  const originClient = hasOrigin ? getItemOriginClient(item) : 0
  const originClock = hasOrigin ? getItemOriginClock(item) : 0
  let cur = item.left
  while (cur !== null) {
    if (hasOrigin && cur._client === originClient && cur._clock <= originClock && originClock < cur._clock + cur.length) {
      for (let c = originClock + 1, end = cur._clock + cur.length; c < end; c++) {
        if (!isClockAuthorized(cur._client, c, itemsToDelete, stackItem, um)) {
          return true
        }
      }
      return false
    }
    if (!isMapItemAuthorized(cur, itemsToDelete, stackItem, um)) {
      return true
    }
    cur = cur.left
  }
  return false
}

/**
 * Resolve any `.redone` chain starting at `cand` and verify that either some hop along
 * `[cand, ..., target)` is in `itemsToDelete` (`stackItem.inserts`) or the terminal `target`
 * is authorized by `itemsToDelete` / `um`'s stacks, that no unauthorized concurrent sibling
 * integrated under any `.redone` hop, and that any trailing clocks merged onto `target` via
 * `tryMerge` are also authorized. Returns the terminal `Item` if authorized, or `null` if
 * conflicted or GC'd.
 *
 * @param {Transaction} transaction
 * @param {Item} cand
 * @param {IdSet | null} itemsToDelete
 * @param {StackItem | null} stackItem
 * @param {UndoManager} um
 * @return {Item | null}
 */
const resolveAuthorizedMapTarget = (transaction, cand, itemsToDelete, stackItem, um) => {
  /** @type {Item | null} */
  let target = cand
  let inItemsToDelete = isMapItemCoveredByIdSet(itemsToDelete, stackItem, cand)
  while (target !== null && target.redone !== null) {
    if (!inItemsToDelete && isMapItemCoveredByIdSet(itemsToDelete, stackItem, target)) {
      inItemsToDelete = true
    }
    target = getRedoneItem(transaction, target.redone)
    if (target === null || hasUnauthorizedConcurrentSibling(target, itemsToDelete, stackItem, um)) {
      return null
    }
  }
  if (target === null) {
    return null
  }
  if (!inItemsToDelete) {
    if (!isMapItemAuthorized(target, itemsToDelete, stackItem, um)) {
      return null
    }
  } else if (target !== cand && target.length > 1) {
    // A 1-clock `.redone` hop authorizes `target._clock` only; verify any trailing
    // clocks merged onto `target` via `tryMerge`.
    const client = target._client
    const tailStart = target._clock + 1
    const tailLen = target.length - 1
    const tailCovered = stackItem !== null
      ? stackItemCoversInsert(stackItem, client, tailStart, tailLen)
      : (itemsToDelete !== null && itemsToDelete.covers(client, tailStart, tailLen))
    if (!tailCovered) {
      for (let c = tailStart, end = tailStart + tailLen; c < end; c++) {
        if (!isClockAuthorized(client, c, itemsToDelete, stackItem, um)) {
          return null
        }
      }
    }
  }
  return target
}

/**
 * Trace a list neighbor `startItem` through one or more `.redone` generations to find its
 * anchor `Item` inside `parentItem` (`parentType`).
 *
 * - `fromEnd === true` (resolving `left`): targets the rightmost surviving clock in
 *   `[0, startItem.length - 1]` and returns an `Item` ending cleanly at that clock via
 *   `getItemCleanEnd` (so `left.lastId` anchors right after the surviving suffix instead of
 *   mid-word or past later merged edits).
 * - `fromEnd === false` (resolving `right`): targets the leftmost surviving clock in
 *   `[0, startItem.length - 1]` and returns an `Item` starting cleanly at that clock via
 *   `getItemCleanStart`.
 * - On dead-end hops (`redone === null` or non-`Item`), jumps by the entire contiguous
 *   covered span so large deleted runs stay O(hops * runs) instead of O(length).
 *
 * @param {Transaction} transaction
 * @param {Item} startItem
 * @param {Item | null} parentItem
 * @param {boolean} fromEnd
 * @return {Item | null}
 */
const traceRedoneNeighborToParent = (transaction, startItem, parentItem, fromEnd) => {
  if (/** @type {YNode} */ (startItem.parent)._item === parentItem) {
    return startItem
  }
  const baseRedone = startItem.redone
  if (baseRedone === null) {
    return null
  }
  const store = transaction.doc.store
  const len = startItem.length
  let off = fromEnd ? len - 1 : 0
  while (fromEnd ? off >= 0 : off < len) {
    let span = fromEnd ? off + 1 : len - off
    let nextClient = baseRedone.client
    let nextClock = baseRedone.clock + off
    while (true) {
      const structs = store.clients.get(nextClient)
      if (structs == null || structs.length === 0) {
        return null
      }
      const lastStruct = structs[structs.length - 1]
      if (nextClock < structs[0]._clock || nextClock >= lastStruct._clock + lastStruct.length) {
        return null
      }
      const cur = store.getRaw(nextClient, nextClock)
      const diff = nextClock - cur._clock
      span = math.min(span, fromEnd ? diff + 1 : cur.length - diff)
      if (!cur.isItem) {
        break
      }
      const curItem = /** @type {Item} */ (cur)
      if (/** @type {YNode} */ (curItem.parent)._item === parentItem) {
        return fromEnd ? getItemCleanEndRaw(transaction, store, nextClient, nextClock) : getItemCleanStartRaw(transaction, nextClient, nextClock)
      }
      const nextRedone = curItem.redone
      if (nextRedone === null) {
        break
      }
      nextClient = nextRedone.client
      nextClock = nextRedone.clock + diff
    }
    if (fromEnd) {
      off -= span
    } else {
      off += span
    }
  }
  return null
}

/**
 * Redoes the effect of this operation.
 *
 * @param {Transaction} transaction The Yjs instance.
 * @param {Item} item
 * @param {Set<Item>} redoitems
 * @param {IdSet | null} itemsToDelete
 * @param {boolean} ignoreRemoteAttributeChanges
 * @param {import('../utils/UndoManager.js').UndoManager} um
 * @param {IdSet | null} [stackItemDeletes]
 * @param {{ set: Set<Item>|null } | null} [filteredDeleteItems]
 * @param {StackItem | null} [stackItem]
 *
 * @return {Item|null}
 *
 * @private
 */
export const redoItem = (transaction, item, redoitems, itemsToDelete, ignoreRemoteAttributeChanges, um, stackItemDeletes = null, filteredDeleteItems = null, stackItem = null) => {
  const doc = transaction.doc
  const store = doc.store
  const ownClientID = doc.clientID
  const redone = item.redone
  if (redone !== null) {
    return getRedoneItem(transaction, redone)
  }
  if (typeof item._content !== 'string' && item._content instanceof ContentDeleted) {
    return null
  }
  if (item.parentSub !== null && item.length > 1) {
    item = getItemCleanStartRaw(transaction, item._client, item._clock + item.length - 1)
  }
  let parentItem = /** @type {YNode} */ (item.parent)._item
  /**
   * @type {Item|null}
   */
  let left = null
  /**
   * @type {Item|null}
   */
  let right
  // make sure that parent is redone
  if (parentItem !== null && parentItem.deleted === true) {
    while (parentItem.redone !== null) {
      const nextParent = getRedoneItem(transaction, parentItem.redone)
      if (nextParent === null) {
        return null
      }
      parentItem = nextParent
    }
    if (parentItem.deleted === true) {
      // try to undo parent if it will be undone anyway
      if (!redoitems.has(parentItem) || redoItem(transaction, parentItem, redoitems, itemsToDelete, ignoreRemoteAttributeChanges, um, stackItemDeletes, filteredDeleteItems, stackItem) === null) {
        return null
      }
      while (parentItem.redone !== null) {
        const nextParent = getRedoneItem(transaction, parentItem.redone)
        if (nextParent === null) {
          return null
        }
        parentItem = nextParent
      }
    }
    if (parentItem.deleted || typeof parentItem._content === 'string' || !(parentItem._content instanceof ContentType)) {
      return null
    }
  }
  /**
   * @type {YNode}
   */
  const parentType = /** @type {YNode} */ (parentItem === null ? item.parent : /** @type {ContentType} */ (parentItem._content).type)

  if (item.parentSub === null) {
    // Is an array item. Insert at the old position
    left = item.left
    right = item
    // find next cloned_redo items
    while (left !== null) {
      const leftTrace = traceRedoneNeighborToParent(transaction, left, parentItem, true)
      if (leftTrace !== null) {
        left = leftTrace
        break
      }
      left = left.left
    }
    while (right !== null) {
      const rightTrace = traceRedoneNeighborToParent(transaction, right, parentItem, false)
      if (rightTrace !== null) {
        right = rightTrace
        break
      }
      right = right.right
    }
  } else {
    right = null
    if (!ignoreRemoteAttributeChanges) {
      if (!um._conflictedRedoneDeletes.isEmpty() && um._conflictedRedoneDeletes.has(item._client, item._clock)) {
        return null
      }
      left = item
      // Iterate right while every right sibling (following any redone chain) is authorized by
      // `itemsToDelete` or `um`'s stacks (never jumping blindly over a remote item solely
      // because `redone !== null`).
      while (left !== null && left.right !== null) {
        const target = resolveAuthorizedMapTarget(transaction, left.right, itemsToDelete, stackItem, um)
        if (target === null) {
          // It is not possible to redo this item because it conflicts with a
          // change from another client
          return null
        }
        left = target
      }
      if (left === null) {
        return null
      }
      // If we stepped past an overwritten item whose winning head was already deleted by an
      // untracked/remote `deleteAttr`, do not resurrect `item` over the remote deletion.
      if (left !== item && left.deleted && !isMapHeadDeletedByUm(um, left, stackItemDeletes, stackItem)) {
        return null
      }
      // If `left` still lives on an old deleted parent (`parentType !== item.parent`), verify
      // every item in `parentType`'s map chain for `item.parentSub` so we never clobber a
      // remote/untracked write or deletion on the restored parent.
      if (/** @type {YNode} */ (left.parent)._item !== parentItem) {
        const head = parentType._map.get(item.parentSub) || null
        if (head !== null) {
          /** @type {Item|null} */
          let cur = head
          while (cur.left !== null) {
            cur = cur.left
          }
          while (cur !== null) {
            if (resolveAuthorizedMapTarget(transaction, cur, itemsToDelete, stackItem, um) === null) {
              return null
            }
            cur = cur.right
          }
          if (head.deleted && !isMapHeadDeletedByUm(um, head, stackItemDeletes, stackItem)) {
            return null
          }
        }
        left = head
      }
    } else {
      left = parentType._map.get(item.parentSub) || null
    }
    // Integrating a map attribute at the head (`right === null`) unconditionally calls
    // `left.delete(transaction)` in `Item.integrate`; consult `um.deleteFilter(left)` first
    // so protected live map heads cannot be silently overwritten and deleted.
    if (left !== null && !left.deleted) {
      if (
        (filteredDeleteItems !== null && filteredDeleteItems.set !== null && filteredDeleteItems.set.has(left)) ||
        !um.deleteFilter(left)
      ) {
        if (filteredDeleteItems !== null) {
          if (filteredDeleteItems.set === null) {
            filteredDeleteItems.set = new Set()
          }
          filteredDeleteItems.set.add(left)
        }
        return null
      }
    }
  }
  const nextClock = store.getClock(ownClientID)
  const rawContent = item._content
  const redoneItem = createItemRaw(
    ownClientID,
    nextClock,
    left,
    left !== null ? left._client : 0,
    left !== null ? left._clock + left.length - 1 : 0,
    left !== null,
    right,
    right !== null ? right._client : 0,
    right !== null ? right._clock : 0,
    right !== null,
    parentType,
    item.parentSub,
    typeof rawContent === 'string' ? rawContent : rawContent.copy()
  )
  item.redone = createID(ownClientID, nextClock)
  redoneItem.integrate(transaction, 0)
  if (item.parentSub !== null) {
    parentsWithRedoneMapItems.add(parentType)
  }
  return redoneItem
}

/**
 * Make sure that neither item nor any of its parents is ever deleted.
 *
 * This property does not persist when storing it into a database or when
 * sending it to other peers
 *
 * @param {Item|null} item
 * @param {boolean} keep
 */
export const keepItem = (item, keep) => {
  while (item !== null) {
    item.keep = keep
    item = /** @type {YNode} */ (item.parent)._item
  }
}
