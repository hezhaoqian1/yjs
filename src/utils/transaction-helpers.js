import * as math from 'lib0/math'
import * as binary from 'lib0/binary'
import * as error from 'lib0/error'
import * as fun from 'lib0/function'
import * as map from 'lib0/map'
import * as set from 'lib0/set'
import * as env from 'lib0/environment'

import { createID } from './ID.js'
import { GC, createGCRaw } from '../structs/GC.js'

const isDevMode = env.getVariable('node_env') === 'development'

/**
 * Default garbage-collection filter allowing every deleted non-kept `Item` to be GC'd.
 * Exported from `transaction-helpers.js` (and re-exported by `Doc.js`) so `Item#gc` and
 * `tryGcDeleteSet` can skip indirect filter calls on the default filter with zero circular deps.
 *
 * @return {boolean}
 */
export const defaultGcFilter = () => true

/**
 * Shared read-only 1-element `Set([null])` passed internally to `YNode._callObserver` / `YEvent`
 * for single-type child-list transactions so `Transaction.changed` does not allocate a throwaway
 * `Map` + `Set` on every keystroke. Never exposed through `Transaction#changed` (which always
 * materializes fresh mutable sets). In `development` mode, mutators throw loudly; production keeps
 * the pristine stock `Set` V8 hidden class.
 *
 * @type {Set<null | string>}
 */
export const NULL_SUB_SET = new Set([null])
if (isDevMode) {
  NULL_SUB_SET.add = () => { throw error.unexpectedCase() }
  NULL_SUB_SET.delete = () => { throw error.unexpectedCase() }
  NULL_SUB_SET.clear = () => { throw error.unexpectedCase() }
}

/**
 * These modules don't require any imports.
 * These helpers are used by items to integrate themselves
 */

/**
 * Perform a binary search on a sorted array
 * @param {Array<Item|GC|Skip>} structs
 * @param {number} clock
 * @return {number}
 *
 * @private
 * @function
 */
export const findIndexSS = (structs, clock) => {
  let left = 0
  let right = structs.length - 1
  if (right < 0) {
    throw error.unexpectedCase()
  }
  let mid = structs[right]
  let midclock = mid._clock
  const maxClock = midclock + mid.length - 1
  if (clock >= midclock) {
    if (clock <= maxClock) {
      return right
    }
    throw error.unexpectedCase()
  }
  const firstClock = structs[0]._clock
  if (!(clock >= firstClock)) {
    throw error.unexpectedCase()
  }
  // @todo does it even make sense to pivot the search?
  // If a good split misses, it might actually increase the time to find the correct item.
  // Currently, the only advantage is that search with pivoting might find the item on the first try.
  const span = maxClock - firstClock
  let midindex = span > 0 ? math.floor(((clock - firstClock) / span) * right) : 0 // pivoting the search
  if (midindex < 0) {
    midindex = 0
  } else if (midindex > right) {
    midindex = right
  }
  while (left <= right) {
    mid = structs[midindex]
    midclock = mid._clock
    if (midclock <= clock) {
      if (clock < midclock + mid.length) {
        return midindex
      }
      left = midindex + 1
    } else {
      right = midindex - 1
    }
    midindex = (left + right) >>> 1
  }
  // Always check state before looking for a struct in StructStore
  // Therefore the case of not finding a struct is unexpected
  throw error.unexpectedCase()
}

/**
 * Forward galloping search in a sorted StructStore array starting from `startIdx`, where the
 * caller guarantees `0 <= startIdx < structs.length` and `clock >= structs[startIdx]._clock`.
 * Exploits monotone ascending access (e.g. `applyDeleteSet`) for O(1) adjacent hits and
 * O(log(delta)) cache-local lookups instead of full-array binary search.
 *
 * @param {Array<Item|GC|Skip>} structs
 * @param {number} clock
 * @param {number} startIdx
 * @return {number}
 *
 * @private
 * @function
 */
export const findIndexSSFrom = (structs, clock, startIdx) => {
  const len = structs.length
  const s0 = structs[startIdx]
  if (clock < s0._clock + s0.length) {
    return startIdx
  }
  let lo = startIdx + 1
  if (lo < len) {
    const s1 = structs[lo]
    if (clock < s1._clock + s1.length) {
      return lo
    }
  }
  let step = 2
  let hi = lo + step
  while (hi < len && structs[hi]._clock <= clock) {
    lo = hi
    step *= 2
    hi = lo + step
  }
  if (hi >= len) {
    hi = len - 1
  }
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const s = structs[mid]
    const sc = s._clock
    if (sc <= clock) {
      if (clock < sc + s.length) {
        return mid
      }
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  throw error.unexpectedCase()
}

/**
 * Backward galloping search in a sorted StructStore array starting from `endIdx`, where the
 * caller guarantees `0 <= endIdx < structs.length` and `clock < structs[endIdx]._clock + structs[endIdx].length`.
 * Exploits monotone descending access (e.g. `tryGcDeleteSet`, `tryMerge`) for O(1) adjacent hits
 * and O(log(delta)) cache-local lookups.
 *
 * @param {Array<Item|GC|Skip>} structs
 * @param {number} clock
 * @param {number} endIdx
 * @return {number}
 *
 * @private
 * @function
 */
export const findIndexSSBackward = (structs, clock, endIdx) => {
  const s0 = structs[endIdx]
  if (clock >= s0._clock) {
    return endIdx
  }
  let hi = endIdx - 1
  if (hi >= 0) {
    const s1 = structs[hi]
    if (clock >= s1._clock) {
      return hi
    }
  }
  let step = 2
  let lo = hi - step
  while (lo > 0 && structs[lo]._clock > clock) {
    hi = lo
    step *= 2
    lo = hi - step
  }
  if (lo < 0) {
    lo = 0
  }
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const s = structs[mid]
    const sc = s._clock
    if (sc <= clock) {
      if (clock < sc + s.length) {
        return mid
      }
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  throw error.unexpectedCase()
}

/**
 * @param {Transaction?} transaction
 * @param {Array<Item|GC|Skip>} structs
 * @param {number} clock
 */
export const findIndexCleanStart = (transaction, structs, clock) => {
  const index = findIndexSS(structs, clock)
  const struct = structs[index]
  if (struct._clock < clock) {
    structs.splice(index + 1, 0, splitStruct(transaction, struct, clock - struct._clock))
    return index + 1
  }
  return index
}

/**
 * Expects that id is actually in store. This function throws or is an infinite loop otherwise.
 *
 * @param {Transaction} transaction
 * @param {ID} id
 * @return {Item}
 *
 * @private
 * @function
 */
export const getItemCleanStart = (transaction, id) => {
  const store = transaction.doc.store
  if (store._batchActive) {
    return store._getItemCleanStartRaw(transaction, id.client, id.clock)
  }
  const structs = /** @type {Array<Item>} */ (store.clients.get(id.client))
  return structs[findIndexCleanStart(transaction, structs, id.clock)]
}

/**
 * Allocation-free variant of `getItemCleanStart` taking primitive `(client, clock)`.
 *
 * @param {Transaction} transaction
 * @param {number} client
 * @param {number} clock
 * @return {Item}
 *
 * @private
 * @function
 */
export const getItemCleanStartRaw = (transaction, client, clock) => {
  const store = transaction.doc.store
  if (store._batchActive) {
    return store._getItemCleanStartRaw(transaction, client, clock)
  }
  const structs = /** @type {Array<Item>} */ (store.clients.get(client))
  return structs[findIndexCleanStart(transaction, structs, clock)]
}

/**
 * Expects that id is actually in store. This function throws or is an infinite loop otherwise.
 *
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @param {ID} id
 * @return {Item}
 *
 * @private
 * @function
 */
export const getItemCleanEnd = (transaction, store, id) => {
  if (store._batchActive) {
    return store._getItemCleanEndRaw(transaction, id.client, id.clock)
  }
  const structs = store.clients.get(id.client) || []
  const index = findIndexSS(structs, id.clock)
  const struct = structs[index]
  if (id.clock !== struct._clock + struct.length - 1 && struct.isItem) {
    structs.splice(index + 1, 0, /** @type {Item} */ (struct).split(transaction, id.clock - struct._clock + 1))
  }
  return /** @type {Item} */ (struct)
}

/**
 * Allocation-free variant of `getItemCleanEnd` taking primitive `(client, clock)`.
 *
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @return {Item}
 *
 * @private
 * @function
 */
export const getItemCleanEndRaw = (transaction, store, client, clock) => {
  if (store._batchActive) {
    return store._getItemCleanEndRaw(transaction, client, clock)
  }
  const structs = store.clients.get(client) || []
  const index = findIndexSS(structs, clock)
  const struct = structs[index]
  if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
    structs.splice(index + 1, 0, /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1))
  }
  return /** @type {Item} */ (struct)
}

/**
 * Replace `item` with `newitem` in store
 * @param {Transaction} tr
 * @param {GC|Item} struct
 * @param {GC|Item} newStruct
 *
 * @private
 * @function
 */
export const replaceStruct = (tr, struct, newStruct) => {
  const structs = /** @type {Array<GC|Item>} */ (tr.doc.store.clients.get(struct._client))
  structs[findIndexSS(structs, struct._clock)] = newStruct
  tr._mergeStructs.push(newStruct)
}

/**
 * Iterate over a range of structs
 *
 * @param {Transaction} transaction
 * @param {Array<Item|GC>} structs
 * @param {number} clockStart Inclusive start
 * @param {number} len
 * @param {function(GC|Item):void} f
 *
 * @function
 */
export const iterateStructs = (transaction, structs, clockStart, len, f) => {
  if (len === 0) {
    return
  }
  const clockEnd = clockStart + len
  let index = findIndexCleanStart(transaction, structs, clockStart)
  let struct
  do {
    struct = structs[index++]
    if (clockEnd < struct._clock + struct.length) {
      findIndexCleanStart(transaction, structs, clockEnd)
    }
    f(struct)
  } while (index < structs.length && structs[index]._clock < clockEnd)
}

/**
 * Iterate over a range of structs without splitting the structs. You will get content that you did
 * not expect.
 *
 * @param {Array<Item|GC>} structs
 * @param {number} clockStart Inclusive start
 * @param {number} len
 * @param {(struct: GC|Item|Skip, offset:number, len:number)=>void} f
 *
 * @function
 */
export const iterateStructsWithoutSplits = (structs, clockStart, len, f) => {
  if (len === 0) {
    return
  }
  const clockEnd = clockStart + len
  for (
    let index = findIndexSS(structs, clockStart), struct = structs[index], clock = struct._clock;
    clock < clockEnd;
    struct = structs[++index], clock = struct._clock
  ) {
    const offset = clock < clockStart ? clockStart - clock : 0
    f(struct, offset, math.min(clock + struct.length, clockEnd) - clock - offset)
    if (index + 1 === structs.length) break
  }
}

/**
 * More generalized version of splitItem. Split leftStruct into two structs
 * @param {Transaction?} transaction
 * @param {Item|GC|Skip} leftStruct
 * @param {number} diff
 * @return {GC|Item|Skip}
 *
 * @function
 * @private
 */
export const splitStruct = (transaction, leftStruct, diff) => {
  if (leftStruct.isItem) {
    return /** @type {Item} */ (leftStruct).split(transaction, diff)
  } else {
    const rightItem = leftStruct.splice(diff)
    transaction?._mergeStructs.push(rightItem)
    return rightItem
  }
}

/**
 * @param {Transaction} transaction
 *
 * @private
 * @function
 */
export const nextID = transaction => {
  const y = transaction.doc
  return createID(y.clientID, y.store.getClock(y.clientID))
}

/**
 * If `type.parent` was added in current transaction, `type` technically
 * did not change, it was just added and we should not fire events for `type`.
 *
 * @param {Transaction} transaction
 * @param {YNode} type
 * @param {string|null} parentSub
 */
export const addChangedTypeToTransaction = (transaction, type, parentSub) => {
  if (transaction._skipChanged) return
  if (type._item === null || transaction._insertedTypes === null || !transaction._insertedTypes.has(type)) {
    const ch = transaction._changed
    if (ch !== null) {
      map.setIfUndefined(ch, type, set.create).add(parentSub)
    } else {
      const ct = transaction._changedType
      if (ct === null) {
        transaction._changedType = type
        transaction._changedSub = parentSub
      } else if (ct !== type || transaction._changedSub !== parentSub) {
        /** @type {Map<YNode, Set<string | null>>} */
        const m = new Map()
        /** @type {Set<string | null>} */
        const s0 = new Set()
        s0.add(transaction._changedSub)
        m.set(ct, s0)
        map.setIfUndefined(m, type, set.create).add(parentSub)
        transaction._changed = m
        transaction._changedType = null
        transaction._changedSub = null
      }
    }
  }
}

/**
 * @param {Array<GC | Item | Skip>} structs
 * @param {number} pos
 * @param {boolean} [capKeptMerge=false]
 * @return {number} # of merged structs
 */
export const tryToMergeWithLefts = (structs, pos, capKeptMerge = false) => {
  let right = structs[pos]
  let left = structs[pos - 1]
  let i = pos
  for (; i > 0; right = left, left = structs[--i - 1]) {
    if (left.deleted === right.deleted && left.constructor === right.constructor) {
      if (/** @type {any} */ (left).mergeWith(right, capKeptMerge)) {
        if (right.isItem && (/** @type {Item} */ (right).info & binary.BIT10) !== 0) {
          const ps = /** @type {string} */ (/** @type {Item} */ (right).parentSub)
          const pMap = /** @type {YNode} */ (/** @type {Item} */ (right).parent)._map
          if (pMap.get(ps) === right) {
            pMap.set(ps, /** @type {Item} */ (left))
          }
        }
        continue
      }
    }
    break
  }
  const merged = pos - i
  if (merged) {
    // remove all merged structs from the array
    structs.splice(pos + 1 - merged, merged)
  }
  return merged
}

/**
 * Single-pass left-to-right compaction of mergeable adjacent structs over
 * `[max(firstIdx - 1, 0) .. endIdx]` (defaulting to the end of `structs`). Returns `true` when
 * the array shrank significantly enough (`oldLen >= 64 && newLen <= oldLen * 0.75`) that the
 * caller should shrink backing storage via `structs.slice()`.
 *
 * @param {Array<GC | Item | Skip>} structs
 * @param {number} firstIdx
 * @param {boolean} [capKeptMerge=false]
 * @param {number} [endIdx=structs.length - 1]
 * @return {boolean}
 */
export const mergeStructsFrom = (structs, firstIdx, capKeptMerge = false, endIdx = structs.length - 1) => {
  const oldLen = structs.length
  if (oldLen === 0) {
    return false
  }
  if (oldLen === 1) {
    const s0 = structs[0]
    if (s0.isItem && (/** @type {Item} */ (s0).info & binary.BIT11) !== 0) {
      structs[0] = createGCRaw(s0._client, s0._clock, s0.length)
    }
    return false
  }
  let writeIdx = math.max(firstIdx - 1, 0)
  const limit = endIdx < oldLen - 1 ? endIdx : oldLen - 1
  let left = structs[writeIdx]
  if (left.isItem && (/** @type {Item} */ (left).info & binary.BIT11) !== 0) {
    left = createGCRaw(left._client, left._clock, left.length)
    structs[writeIdx] = left
  }
  if (writeIdx >= limit) {
    return false
  }
  for (let readIdx = writeIdx + 1; readIdx <= limit; readIdx++) {
    let right = structs[readIdx]
    const wasDeferredGc = right.isItem && (/** @type {Item} */ (right).info & binary.BIT11) !== 0
    if (wasDeferredGc) {
      if (left.constructor === GC && left._clock + left.length === right._clock) {
        left.length += right.length
        continue
      }
      right = createGCRaw(right._client, right._clock, right.length)
    }
    if (
      left.deleted === right.deleted &&
      left.constructor === right.constructor &&
      left._clock + left.length === right._clock &&
      /** @type {any} */ (left).mergeWith(right, capKeptMerge)
    ) {
      if (right.isItem && (/** @type {Item} */ (right).info & binary.BIT10) !== 0) {
        const ps = /** @type {string} */ (/** @type {Item} */ (right).parentSub)
        const pMap = /** @type {YNode} */ (/** @type {Item} */ (right).parent)._map
        if (pMap.get(ps) === right) {
          pMap.set(ps, /** @type {Item} */ (left))
        }
      }
    } else {
      writeIdx++
      if (writeIdx !== readIdx || wasDeferredGc) {
        structs[writeIdx] = right
      }
      left = right
    }
  }
  if (writeIdx < limit) {
    for (let k = limit + 1; k < oldLen; k++) {
      structs[++writeIdx] = structs[k]
    }
    const newLen = writeIdx + 1
    structs.length = newLen
    return oldLen >= 64 && newLen <= oldLen * 0.75
  }
  return false
}

/**
 * Record a GC'd `[clock, endClock)` range for `client` on `tr._gcMergeRanges` so
 * `cleanupTransactions` / `tryMerge` can merge all GC'd subtree structs in a single
 * bounded `mergeStructsFrom` pass without pushing every GC struct into `tr._mergeStructs`.
 *
 * @param {Transaction} tr
 * @param {number} client
 * @param {number} clock
 * @param {number} endClock
 */
export const recordGcMergeRange = (tr, client, clock, endClock) => {
  let ranges = tr._gcMergeRanges
  if (ranges === null) {
    ranges = new Map()
    tr._gcMergeRanges = ranges
  }
  const existing = ranges.get(client)
  if (existing === undefined) {
    ranges.set(client, { min: clock, maxEnd: endClock })
  } else {
    if (clock < existing.min) existing.min = clock
    if (endClock > existing.maxEnd) existing.maxEnd = endClock
  }
}

/**
 * Flush remaining per-client GC merge ranges (`tr._gcMergeRanges`) in bounded single-pass
 * `mergeStructsFrom` sweeps, skipping any client fully covered by `skipCoveredByTx`'s insert range.
 *
 * @param {Map<number, { min: number, maxEnd: number }>} gcMergeRanges
 * @param {StructStore} store
 * @param {boolean} capKeptMerge
 * @param {Transaction | null} skipCoveredByTx
 */
export const flushGcMergeRanges = (gcMergeRanges, store, capKeptMerge, skipCoveredByTx) => {
  for (const [client, r] of gcMergeRanges) {
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
    if (structs == null || structs.length === 0) continue
    if (structs.length === 1) {
      const s0 = structs[0]
      if (s0.isItem && (/** @type {Item} */ (s0).info & binary.BIT11) !== 0) {
        structs[0] = createGCRaw(s0._client, s0._clock, s0.length)
      }
      continue
    }
    if (skipCoveredByTx !== null && getTxFirstInsertedClock(skipCoveredByTx, client) <= r.min) {
      continue
    }
    const oldLen = structs.length
    const firstClock = structs[0]._clock
    const lastStruct = structs[oldLen - 1]
    const nextClock = lastStruct._clock + lastStruct.length
    const startClock = math.max(r.min, firstClock)
    const endClock = math.min(r.maxEnd, nextClock)
    if (startClock >= endClock) continue
    const firstIdx = findIndexSS(structs, startClock)
    const endIdx = math.min(oldLen - 1, 1 + findIndexSS(structs, endClock - 1))
    if (mergeStructsFrom(structs, firstIdx, capKeptMerge, endIdx)) {
      store.clients.set(client, structs.slice())
    }
  }
  gcMergeRanges.clear()
}

/**
 * @param {Transaction} tr
 * @param {IdSet} ds
 * @param {function(Item):boolean} gcFilter
 */
export const tryGcDeleteSet = (tr, ds, gcFilter) => {
  const isDefaultFilter = gcFilter === defaultGcFilter
  /**
   * Lazily allocated memo of YNodes proven to have a protected descendant in this pass,
   * preventing O(depth^2) rescans on deeply nested deleted ContentType chains.
   *
   * @type {Set<YNode>|null}
   */
  let protectedTypes = null
  for (const [client, _deleteItems] of ds.clients) {
    const deleteItems = _deleteItems.getIds()
    const structs = /** @type {Array<Item>} */ (tr.doc.store.clients.get(client))
    if (structs == null || structs.length === 0) continue
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const nextClock = lastStruct._clock + lastStruct.length
    let cursor = structs.length - 1
    for (let di = deleteItems.length - 1; di >= 0; di--) {
      const deleteItem = deleteItems[di]
      const startClock = math.max(deleteItem.clock, firstClock)
      const endDeleteItemClock = math.min(deleteItem.clock + deleteItem.len, nextClock)
      if (startClock >= endDeleteItemClock) continue
      const firstSi = findIndexSSBackward(structs, startClock, cursor)
      cursor = firstSi
      for (
        let si = firstSi, struct = structs[si];
        si < structs.length && struct._clock < endDeleteItemClock;
        struct = structs[++si]
      ) {
        if (struct.isItem && (struct.info & (binary.BIT3 | binary.BIT1 | binary.BIT11)) === binary.BIT3) {
          const c = /** @type {Item} */ (struct)._content
          if (protectedTypes === null && typeof c !== 'string' && c.getRef() === 7) {
            protectedTypes = new Set()
          }
          /** @type {Item} */ (struct).gc(tr, false, gcFilter, protectedTypes, isDefaultFilter, true)
        }
      }
    }
  }
}

/**
 * Smallest inserted clock for `client` in `tr`, or `Infinity` if none.
 *
 * @param {Transaction} tr
 * @param {number} client
 * @return {number}
 */
export const getTxFirstInsertedClock = (tr, client) => {
  const insSet = tr._insertSet
  if (insSet === null) {
    return tr._insClient === client ? tr._insClock : Infinity
  }
  const insIds = insSet.clients.get(client)
  if (insIds === undefined) return Infinity
  const ranges = insIds.getIds()
  return ranges.length > 0 ? ranges[0].clock : Infinity
}

/**
 * @param {IdSet} ds
 * @param {StructStore} store
 * @param {boolean} [capKeptMerge=false]
 * @param {Transaction | null} [skipCoveredByTx=null]
 * @param {Map<number, { min: number, maxEnd: number }> | null} [gcMergeRanges=null]
 */
export const tryMerge = (ds, store, capKeptMerge = false, skipCoveredByTx = null, gcMergeRanges = null) => {
  // try to merge deleted / gc'd items
  // merge from right to left for small delete sets, switching to single-pass O(N) range
  // compaction (`mergeStructsFrom`) on bulk deletes or high splice shift cost.
  for (const [client, _deleteItems] of ds.clients) {
    const deleteItems = _deleteItems.getIds()
    if (deleteItems.length === 0) continue
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
    if (structs == null || structs.length === 0) continue
    const gcRange = gcMergeRanges !== null ? gcMergeRanges.get(client) : undefined
    if (structs.length === 1) {
      if (gcRange !== undefined && gcMergeRanges !== null) {
        gcMergeRanges.delete(client)
        const s0 = structs[0]
        if (s0.isItem && (/** @type {Item} */ (s0).info & binary.BIT11) !== 0) {
          structs[0] = createGCRaw(s0._client, s0._clock, s0.length)
        }
      }
      continue
    }
    const minNeededClock = gcRange !== undefined && gcRange.min < deleteItems[0].clock
      ? gcRange.min
      : deleteItems[0].clock
    if (skipCoveredByTx !== null && getTxFirstInsertedClock(skipCoveredByTx, client) <= minNeededClock) {
      // cleanupTransactions will immediately run `mergeStructsFrom(structs, firstChangePos)`
      // starting at `max(firstChangePos - 1, 0)`, which is a strict superset of all ranges in `ds`
      // and `gcRange`.
      if (gcRange !== undefined && gcMergeRanges !== null) {
        gcMergeRanges.delete(client)
      }
      continue
    }
    const oldLen = structs.length
    const firstClock = structs[0]._clock
    const lastStruct = structs[oldLen - 1]
    const nextClock = lastStruct._clock + lastStruct.length
    if (gcRange !== undefined && gcMergeRanges !== null) {
      gcMergeRanges.delete(client)
      const lastDi = deleteItems[deleteItems.length - 1]
      const dsEnd = lastDi.clock + lastDi.len
      const startClock = math.max(minNeededClock, firstClock)
      const endClock = math.min(gcRange.maxEnd > dsEnd ? gcRange.maxEnd : dsEnd, nextClock)
      if (startClock < endClock) {
        const firstIdx = findIndexSS(structs, startClock)
        const endIdx = math.min(oldLen - 1, 1 + findIndexSS(structs, endClock - 1))
        if (mergeStructsFrom(structs, firstIdx, capKeptMerge, endIdx)) {
          store.clients.set(client, structs.slice())
        }
      }
      continue
    }
    const firstStartClock = math.max(deleteItems[0].clock, firstClock)
    if (firstStartClock >= nextClock) continue
    // Targeted in-place gap compaction: merge only within `[startIdx - 1 .. endPos + 1]`
    // around each delete range, marking absorbed slots `null` and running a single linear
    // compaction pass at the end if any struct merged. Avoids both O(D * N) `structs.splice`
    // storms and O(N) `mergeStructsFrom` scans across hundreds of thousands of untouched structs.
    /** @type {Array<GC | Item | null>} */
    const arr = structs
    let firstHole = -1
    let lastCheckedIdx = -1
    let lastLiveIdx = -1
    let lastLiveEnd = -1
    try {
      for (let di = 0; di < deleteItems.length; di++) {
        const deleteItem = deleteItems[di]
        const startClock = deleteItem.clock > firstClock ? deleteItem.clock : firstClock
        const rawEnd = deleteItem.clock + deleteItem.len
        const endClock = rawEnd < nextClock ? rawEnd : nextClock
        if (startClock >= endClock) continue
        let lo = 0
        let hi = 0
        if (lastLiveIdx >= 0 && startClock < lastLiveEnd) {
          lo = lastCheckedIdx
          if (endClock <= lastLiveEnd) {
            hi = lastCheckedIdx + 1 < oldLen ? lastCheckedIdx + 1 : oldLen - 1
          } else {
            const endPos = findIndexSSFrom(structs, endClock - 1, lastCheckedIdx + 1)
            hi = endPos + 1 < oldLen ? endPos + 1 : oldLen - 1
          }
        } else {
          const searchFrom = lastCheckedIdx + 1 < oldLen ? lastCheckedIdx + 1 : oldLen - 1
          const startIdx = findIndexSSFrom(structs, startClock, searchFrom)
          const sStart = structs[startIdx]
          const endPos = endClock <= sStart._clock + sStart.length
            ? startIdx
            : findIndexSSFrom(structs, endClock - 1, startIdx)
          lo = startIdx > 0 ? startIdx - 1 : 0
          hi = endPos + 1 < oldLen ? endPos + 1 : oldLen - 1
        }
        let leftIdx
        let readIdx
        if (lo <= lastCheckedIdx) {
          leftIdx = lastLiveIdx
          readIdx = lastCheckedIdx + 1
        } else {
          leftIdx = lo
          readIdx = lo + 1
        }
        let left = structs[leftIdx]
        for (; readIdx <= hi; readIdx++) {
          const right = structs[readIdx]
          if (
            left.deleted === right.deleted &&
            left.constructor === right.constructor &&
            left._clock + left.length === right._clock &&
            (left.isItem ? /** @type {Item} */ (left).mergeWith(/** @type {Item} */ (right), capKeptMerge) : /** @type {GC} */ (left).mergeWith(right))
          ) {
            if (right.isItem && (/** @type {Item} */ (right).info & binary.BIT10) !== 0) {
              const ps = /** @type {string} */ (/** @type {Item} */ (right).parentSub)
              const pMap = /** @type {YNode} */ (/** @type {Item} */ (right).parent)._map
              if (pMap.get(ps) === right) {
                pMap.set(ps, /** @type {Item} */ (left))
              }
            }
            arr[readIdx] = null
            if (firstHole === -1) {
              firstHole = readIdx
            }
          } else {
            leftIdx = readIdx
            left = right
          }
        }
        if (hi > lastCheckedIdx) {
          lastCheckedIdx = hi
        }
        lastLiveIdx = leftIdx
        lastLiveEnd = left._clock + left.length
      }
    } finally {
      if (firstHole !== -1) {
        let w = firstHole
        for (let r = firstHole + 1; r < oldLen; r++) {
          const s = arr[r]
          if (s !== null) {
            structs[w++] = s
          }
        }
        structs.length = w
        if (oldLen >= 64 && w <= oldLen * 0.75) {
          store.clients.set(client, structs.slice())
        }
      }
    }
  }
}

/**
 * Targeted in-place gap compaction for a sorted ascending list of split `clocks` on a single
 * client's `structs` array, merging only adjacent structs touching `[pos - 1 .. pos + 1]` for
 * clocks in `[firstClock, min(firstInserted, nextClock))`.
 *
 * @param {Array<GC | Item | Skip>} structs
 * @param {Array<number>} clocks Sorted ascending clock values
 * @param {number} firstInserted Exclusive upper bound already covered by `mergeStructsFrom`
 * @param {boolean} capKeptMerge
 * @return {boolean} True when `structs` shrank enough (`oldLen >= 64 && newLen <= oldLen * 0.75`) that caller should shrink via `structs.slice()`.
 */
export const tryMergeClocks = (structs, clocks, firstInserted, capKeptMerge) => {
  const oldLen = structs.length
  if (oldLen <= 1 || clocks.length === 0) return false
  const firstClock = structs[0]._clock
  const lastStruct = structs[oldLen - 1]
  const nextClock = lastStruct._clock + lastStruct.length
  const upperClock = firstInserted < nextClock ? firstInserted : nextClock
  if (clocks[0] >= upperClock) return false
  /** @type {Array<GC | Item | Skip | null>} */
  const arr = structs
  let firstHole = -1
  let lastCheckedIdx = -1
  let lastLiveIdx = -1
  let lastLiveEnd = -1
  let prevClock = -1
  try {
    for (let i = 0; i < clocks.length; i++) {
      const c = clocks[i]
      if (c >= upperClock) break
      if (c === prevClock || c < firstClock) continue
      prevClock = c
      let lo = 0
      let hi = 0
      if (lastLiveIdx >= 0 && c < lastLiveEnd) {
        lo = lastCheckedIdx
        hi = lastCheckedIdx + 1 < oldLen ? lastCheckedIdx + 1 : oldLen - 1
      } else {
        const searchFrom = lastCheckedIdx + 1 < oldLen ? lastCheckedIdx + 1 : oldLen - 1
        const pos = findIndexSSFrom(structs, c, searchFrom)
        lo = pos > 0 ? pos - 1 : 0
        hi = pos + 1 < oldLen ? pos + 1 : oldLen - 1
      }
      let leftIdx
      let readIdx
      if (lo <= lastCheckedIdx) {
        leftIdx = lastLiveIdx
        readIdx = lastCheckedIdx + 1
      } else {
        leftIdx = lo
        readIdx = lo + 1
      }
      let left = structs[leftIdx]
      for (; readIdx <= hi; readIdx++) {
        const right = structs[readIdx]
        if (
          left.deleted === right.deleted &&
          left.constructor === right.constructor &&
          left._clock + left.length === right._clock &&
          (left.isItem
            ? /** @type {Item} */ (left).mergeWith(/** @type {Item} */ (right), capKeptMerge)
            : left.constructor === GC
              ? /** @type {GC} */ (left).mergeWith(right)
              : /** @type {Skip} */ (left).mergeWith(/** @type {Skip} */ (right)))
        ) {
          if (right.isItem && (/** @type {Item} */ (right).info & binary.BIT10) !== 0) {
            const ps = /** @type {string} */ (/** @type {Item} */ (right).parentSub)
            const pMap = /** @type {YNode} */ (/** @type {Item} */ (right).parent)._map
            if (pMap.get(ps) === right) {
              pMap.set(ps, /** @type {Item} */ (left))
            }
          }
          arr[readIdx] = null
          if (firstHole === -1) {
            firstHole = readIdx
          }
        } else {
          leftIdx = readIdx
          left = right
        }
      }
      if (hi > lastCheckedIdx) {
        lastCheckedIdx = hi
      }
      lastLiveIdx = leftIdx
      lastLiveEnd = left._clock + left.length
    }
  } finally {
    if (firstHole !== -1) {
      let w = firstHole
      for (let r = firstHole + 1; r < oldLen; r++) {
        const s = arr[r]
        if (s !== null) {
          structs[w++] = s
        }
      }
      structs.length = w
    }
  }
  return firstHole !== -1 && oldLen >= 64 && structs.length <= oldLen * 0.75
}

/**
 * @param {Transaction} tr
 * @param {IdSet} idset
 * @param {function(Item):boolean} gcFilter
 */
export const tryGc = (tr, idset, gcFilter) => {
  try {
    tryGcDeleteSet(tr, idset, gcFilter)
    tryMerge(idset, tr.doc.store, false, null, tr._gcMergeRanges)
  } finally {
    const gcRanges = tr._gcMergeRanges
    if (gcRanges !== null && gcRanges.size > 0) {
      flushGcMergeRanges(gcRanges, tr.doc.store, false, null)
    }
  }
}

/**
 * @param {Transaction} transaction
 * @param {Item | null} item
 * @param {Set<string> | null} [scratchAttrs=null]
 */
export const cleanupContextlessFormattingGap = (transaction, item, scratchAttrs = null) => {
  if (!transaction.doc.cleanupFormatting) return 0
  // iterate until item.right is null or content
  while (item && item.right && (item.right.deleted || !item.right.countable)) {
    item = item.right
  }
  /** @type {string | null} */
  let firstKey = null
  /** @type {Set<string> | null} */
  let attrs = null
  try {
    // iterate back until a content item is found
    while (item && (item.deleted || !item.countable)) {
      if (!item.deleted) {
        const c = item._content
        if (typeof c !== 'string' && c.getRef() === 6) { // is a ContentFormat
          const key = /** @type {ContentFormat} */ (c).key
          if (attrs !== null) {
            if (attrs.has(key)) {
              item.delete(transaction)
              transaction.cleanUps.add(item._client, item._clock, item.length)
            } else {
              attrs.add(key)
            }
          } else if (firstKey === null) {
            firstKey = key
          } else if (firstKey === key) {
            item.delete(transaction)
            transaction.cleanUps.add(item._client, item._clock, item.length)
          } else {
            attrs = scratchAttrs !== null ? scratchAttrs : new Set()
            if (attrs.size > 0) {
              attrs.clear()
            }
            attrs.add(firstKey)
            attrs.add(key)
          }
        }
      }
      item = item.left
    }
  } finally {
    if (attrs !== null && attrs === scratchAttrs) {
      attrs.clear()
    }
  }
}

/**
 * @param {Map<string,any>} currentFormats
 * @param {ContentFormat} format
 *
 * @private
 * @function
 */
export const updateCurrentFormats = (currentFormats, { key, value }) => {
  if (value === null) {
    currentFormats.delete(key)
  } else {
    currentFormats.set(key, value)
  }
}

/**
 * Compare two format values (primitives or nested objects/arrays such as ProseMirror/Tiptap marks).
 */
export const equalFormats = fun.equalityDeep

/**
 * Call this function after string content has been deleted in order to
 * clean up formatting Items.
 *
 * @param {Transaction} transaction
 * @param {Item} start
 * @param {Item|null} curr exclusive end, automatically iterates to the next Content Item
 * @param {Map<string,any>} startFormats
 * @param {Map<string,any>} currFormats
 * @param {Map<string,Item>|null} [scratchEndFormats=null]
 * @return {number} The amount of formatting Items deleted.
 *
 * @function
 */
export const cleanupFormattingGap = (transaction, start, curr, startFormats, currFormats, scratchEndFormats = null) => {
  if (!transaction.doc.cleanupFormatting) return 0
  /**
   * @type {Item|null}
   */
  let end = start
  /**
   * Single-key fast path (`firstKey`/`firstItem`) avoids allocating a `Map` on 0-key and
   * single-key formatting gaps (~85–90% of gaps); multi-key gaps reuse `scratchEndFormats`
   * when supplied (keyed by `Item` identity so flyweight `ContentFormat`s are deduplicated).
   *
   * @type {string|null}
   */
  let firstKey = null
  /** @type {Item|null} */
  let firstItem = null
  /** @type {Map<string,Item>|null} */
  let endFormats = null
  try {
    while (end && (!end.countable || end.deleted)) {
      if (!end.deleted) {
        const c = end._content
        if (typeof c !== 'string' && c.getRef() === 6) {
          const k = /** @type {ContentFormat} */ (c).key
          if (endFormats !== null) {
            endFormats.set(k, end)
          } else if (firstKey === null) {
            firstKey = k
            firstItem = end
          } else if (firstKey === k) {
            firstItem = end
          } else {
            endFormats = scratchEndFormats !== null ? scratchEndFormats : map.create()
            if (endFormats.size > 0) {
              endFormats.clear()
            }
            endFormats.set(firstKey, /** @type {Item} */ (firstItem))
            endFormats.set(k, end)
          }
        }
      }
      end = end.right
    }
    if (firstKey === null) {
      return 0
    }
    let cleanups = 0
    let reachedCurr = false
    while (start !== end) {
      if (curr === start) {
        reachedCurr = true
      }
      if (!start.deleted) {
        const content = start._content
        if (typeof content !== 'string' && content.getRef() === 6) { // is ContentFormat
          const { key, value } = /** @type {ContentFormat} */ (content)
          const startFormatValue = startFormats.get(key) ?? null
          if ((endFormats !== null ? endFormats.get(key) : firstItem) !== start || equalFormats(startFormatValue, value)) {
            // Either this format is overwritten or it is not necessary because the format already existed.
            start.delete(transaction)
            transaction.cleanUps.add(start._client, start._clock, start.length)
            cleanups++
            if (!reachedCurr && equalFormats(currFormats.get(key) ?? null, value) && !equalFormats(startFormatValue, value)) {
              if (startFormatValue === null) {
                currFormats.delete(key)
              } else {
                currFormats.set(key, startFormatValue)
              }
            }
          }
          if (!reachedCurr && !start.deleted) {
            updateCurrentFormats(currFormats, /** @type {ContentFormat} */ (content))
          }
        }
      }
      start = /** @type {Item} */ (start.right)
    }
    return cleanups
  } finally {
    if (endFormats !== null && endFormats === scratchEndFormats) {
      endFormats.clear()
    }
  }
}
