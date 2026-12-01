import * as math from 'lib0/math'
import * as traits from 'lib0/traits'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as error from 'lib0/error'
import * as number from 'lib0/number'
import * as buf from 'lib0/buffer'
import * as rabin from 'lib0/hash/rabin'
import * as array from 'lib0/array'
import * as map from 'lib0/map'
import * as s from 'lib0/schema'

import { iterateStructs, findIndexSSFrom, iterateStructsWithoutSplits, tryGc } from './transaction-helpers.js'
import { UpdateEncoderV2, IdSetEncoderV2, writeVarUintFast } from './UpdateEncoder.js'
import { IdSetDecoderV2, readSafeAny, readSafeVarUint, readFastVarString } from './UpdateDecoder.js'

/**
 * @typedef {{ inserts: IdSet, deletes: IdSet }} ContentIds
 */

/**
 * @typedef {{ inserts: IdMap<any>, deletes: IdMap<any> }} ContentMap
 */

export class IdRange {
  /**
   * @param {number} clock
   * @param {number} len
   */
  constructor (clock, len) {
    /**
     * @type {number}
     */
    this.clock = clock
    /**
     * @type {number}
     */
    this.len = len
  }

  /**
   * @param {number} clock
   * @param {number} len
   */
  copyWith (clock, len) {
    return new IdRange(clock, len)
  }

  /**
   * Helper method making this compatible with IdMap.
   *
   * @return {Array<ContentAttribute<any>>}
   */
  get attrs () {
    return []
  }
}

export class MaybeIdRange {
  /**
   * @param {number} clock
   * @param {number} len
   * @param {boolean} exists
   */
  constructor (clock, len, exists) {
    /**
     * @type {number}
     */
    this.clock = clock
    /**
     * @type {number}
     */
    this.len = len
    /**
     * @type {boolean}
     */
    this.exists = exists
  }
}

/**
 * @param {number} clock
 * @param {number} len
 * @param {boolean} exists
 * @return {MaybeIdRange}
 */
export const createMaybeIdRange = (clock, len, exists) => new MaybeIdRange(clock, len, exists)

export class IdRanges {
  /**
   * @param {Array<IdRange>} ids
   */
  constructor (ids) {
    this.sorted = false
    /**
     * A typical use-case for IdSet is to append data. We heavily optimize this case by allowing the
     * last item to be mutated if it isn't used currently.
     * This flag is true if the last item was exposed to the outside.
     */
    this._lastIsUsed = false
    /**
     * True if attributed ranges (`AttrRange`) have been added into this `IdRanges` (e.g. via
     * `insertIntoIdMap` or `IdMap#add` on a client first populated from an `IdSet`). When true,
     * `getIds()` sorts and merges via {@link sortAndMergeAttrRanges} so attributes are preserved.
     * @type {boolean}
     */
    this._hasAttrs = false
    /**
     * @private
     */
    this._ids = ids
  }

  copy () {
    const cpy = new IdRanges(this._ids.slice())
    cpy.sorted = this.sorted
    this._lastIsUsed = true
    cpy._lastIsUsed = true
    cpy._hasAttrs = this._hasAttrs
    return cpy
  }

  /**
   * @param {number} clock
   * @param {number} length
   */
  add (clock, length) {
    if (this._hasAttrs) {
      this.sorted = false
      this._lastIsUsed = true
      this._ids.push(new IdRange(clock, length))
      return
    }
    const last = this._ids[this._ids.length - 1]
    if (last == null) {
      this._ids.push(new IdRange(clock, length))
      this.sorted = length > 0
      this._lastIsUsed = false
    } else if (last.clock + last.len === clock) {
      if (this._lastIsUsed) {
        this._ids[this._ids.length - 1] = new IdRange(last.clock, last.len + length)
        this._lastIsUsed = false
      } else {
        this._ids[this._ids.length - 1].len += length
      }
      if (length <= 0) {
        this.sorted = false
      }
    } else {
      if (!(this.sorted && last.clock + last.len < clock && length > 0)) {
        this.sorted = false
      }
      this._ids.push(new IdRange(clock, length))
      this._lastIsUsed = false
    }
  }

  /**
   * Append an attributed range into this `IdRanges` container (used by `IdMap#add` when a client
   * entry was initially created from an `IdSet`).
   *
   * @param {number} clock
   * @param {number} length
   * @param {Array<ContentAttribute<any>>} attrs
   */
  addAttrRange (clock, length, attrs) {
    if (length === 0) return
    this._hasAttrs = true
    this.sorted = false
    this._lastIsUsed = true
    this._ids.push(/** @type {IdRange} */ (/** @type {unknown} */ (new AttrRange(clock, length, attrs))))
  }

  /**
   * Append attributed ranges into this `IdRanges` container (used by `insertIntoIdMap` while
   * preserving `IdRanges` container identity).
   *
   * @param {Array<AttrRange<any>>} ranges
   */
  appendAttrRanges (ranges) {
    if (ranges.length === 0) return
    this._hasAttrs = true
    this.sorted = false
    this._lastIsUsed = true
    array.appendTo(this._ids, /** @type {Array<IdRange>} */ (/** @type {unknown} */ (ranges)))
  }

  /**
   * Append `IdRange`s from another `IdRanges` (used by `mergeIdSets`), preserving
   * `_lastIsUsed` safety so input `IdRange` instances are never mutated in place.
   * When `isPureSorted` is `true`, `srcIds` must come from a pure `IdRanges#getIds()`
   * (strictly sorted, non-overlapping, non-adjacent, positive-length `IdRange`s).
   *
   * @param {Array<IdRange>} srcIds
   * @param {boolean} [isPureSorted=false]
   */
  appendIds (srcIds, isPureSorted = false) {
    const srcLen = srcIds.length
    if (srcLen === 0) return
    const ids = this._ids
    if (isPureSorted && this.sorted && !this._hasAttrs) {
      if (ids.length === 0) {
        if (srcLen === 1) {
          ids.push(srcIds[0])
        } else {
          array.appendTo(ids, srcIds)
        }
        this._lastIsUsed = true
        return
      }
      const lastIdx = ids.length - 1
      const last = ids[lastIdx]
      const lastEnd = last.clock + last.len
      const first = srcIds[0]
      if (lastEnd === first.clock) {
        if (this._lastIsUsed) {
          ids[lastIdx] = new IdRange(last.clock, last.len + first.len)
          this._lastIsUsed = false
        } else {
          last.len += first.len
        }
        if (srcLen > 1) {
          for (let i = 1; i < srcLen; i++) {
            ids.push(srcIds[i])
          }
          this._lastIsUsed = true
        }
        return
      }
      if (lastEnd < first.clock) {
        if (srcLen === 1) {
          ids.push(first)
        } else {
          array.appendTo(ids, srcIds)
        }
        this._lastIsUsed = true
        return
      }
    }
    array.appendTo(ids, srcIds)
    this.sorted = false
    this._lastIsUsed = true
  }

  /**
   * Return the list of immutable id ranges, sorted and merged.
   */
  getIds () {
    const ids = this._ids
    this._lastIsUsed = true
    if (!this.sorted) {
      this.sorted = true
      if (this._hasAttrs) {
        sortAndMergeAttrRanges(ids)
      } else {
        ids.sort((a, b) => a.clock - b.clock)
        // merge items without filtering or splicing the array; defer IdRange allocation
        // until a merged run closes (at most 1 IdRange per merged run, never mutating input IdRanges)
        const len = ids.length
        if (len > 0) {
          let j = 1
          let curClock = ids[0].clock
          let curLen = ids[0].len
          let dirty = false
          for (let i = 1; i < len; i++) {
            const right = ids[i]
            if (curClock + curLen >= right.clock) {
              const r = right.clock + right.len - curClock
              if (curLen < r) {
                curLen = r
                dirty = true
              }
            } else if (curLen === 0) {
              ids[j - 1] = right
              curClock = right.clock
              curLen = right.len
              dirty = false
            } else {
              if (dirty) {
                ids[j - 1] = new IdRange(curClock, curLen)
                dirty = false
              }
              if (j < i) {
                ids[j] = right
              }
              curClock = right.clock
              curLen = right.len
              j++
            }
          }
          if (dirty) {
            ids[j - 1] = new IdRange(curClock, curLen)
          }
          ids.length = curLen === 0 ? j - 1 : j
        }
      }
    }
    return ids
  }

  /**
   * Test a predicate against every attribute held by these ranges. Does not mutate - see
   * {@link AttrRanges#everyAttr}.
   *
   * This exists because an `IdMap` may hold `IdRanges`: {@link insertIntoIdMap}'s `src` may be an
   * `IdSet`, and `_insertIntoIdSet` picks the container class from whichever `src` reaches a client
   * first. For a pure `IdRanges` the loop is vacuous ({@link IdRange#attrs} is always `[]`), but it
   * must *not* shortcut to `true`: the append branch of `_insertIntoIdSet` copies elements without
   * checking their class, so an `IdRanges` reached by an `IdSet` first and an `IdMap` second holds
   * real `AttrRange`s - which {@link $idMap} must still validate.
   *
   * @param {(attr:ContentAttribute<any>) => boolean} f
   * @return {boolean}
   */
  everyAttr (f) {
    const ids = this._ids
    for (let i = 0; i < ids.length; i++) {
      const attrs = ids[i].attrs
      if (attrs == null) continue
      for (let j = 0; j < attrs.length; j++) {
        if (!f(attrs[j])) return false
      }
    }
    return true
  }
}

/**
 * @implements {traits.EqualityTrait}
 */
export class IdSet {
  constructor () {
    /**
     * @type {Map<number,IdRanges>}
     */
    this.clients = new Map()
  }

  isEmpty () {
    return this.clients.size === 0
  }

  /**
   * @param {(idrange:IdRange, client:number) => void} f
   */
  forEach (f) {
    this.clients.forEach((ranges, client) => {
      ranges.getIds().forEach((range) => {
        f(range, client)
      })
    })
  }

  /**
   * @param {ID} id
   * @return {boolean}
   */
  hasId (id) {
    return this.has(id.client, id.clock)
  }

  /**
   * @param {number} client
   * @param {number} clock
   */
  has (client, clock) {
    const dr = this.clients.get(client)
    if (dr) {
      return findIndexInIdRanges(dr.getIds(), clock) !== null
    }
    return false
  }

  /**
   * Whether any id in the range `[clock, clock+len)` of `client` is contained in this set.
   * Allocation-free (binary search).
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {boolean}
   */
  intersects (client, clock, len) {
    const dr = this.clients.get(client)
    if (dr) {
      const ranges = dr.getIds()
      const index = findRangeStartInIdRanges(ranges, clock)
      return index !== null && ranges[index].clock < clock + len
    }
    return false
  }

  /**
   * Whether the entire range `[clock, clock+len)` of `client` is contained in this set.
   * Allocation-free (binary search). Because `getIds()` returns maximal, merged ranges, full
   * coverage of a range implies it lies within a single range.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {boolean}
   */
  covers (client, clock, len) {
    const dr = this.clients.get(client)
    if (dr) {
      const ranges = dr.getIds()
      const index = findIndexInIdRanges(ranges, clock)
      if (index !== null) {
        const r = ranges[index]
        return clock + len <= r.clock + r.len
      }
    }
    return false
  }

  /**
   * Total number of ids in `[clock, clock+len)` of `client` contained in this set.
   * Allocation-free (binary search + linear scan of the overlapping ranges). Equivalent to
   * `slice(client, clock, len).reduce((s, r) => r.exists ? s + r.len : s, 0)` without allocating.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {number}
   */
  coveredLength (client, clock, len) {
    const dr = this.clients.get(client)
    let covered = 0
    if (dr) {
      const ranges = dr.getIds()
      const end = clock + len
      let index = findRangeStartInIdRanges(ranges, clock)
      if (index !== null) {
        for (; index < ranges.length; index++) {
          const r = ranges[index]
          if (r.clock >= end) break
          const from = r.clock < clock ? clock : r.clock
          const rEnd = r.clock + r.len
          const to = rEnd > end ? end : rEnd
          covered += to - from
        }
      }
    }
    return covered
  }

  /**
   * Return slices of ids that exist in this idset.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {Array<MaybeIdRange>}
   */
  slice (client, clock, len) {
    const dr = this.clients.get(client)
    /**
     * @type {Array<MaybeIdRange>}
     */
    const res = []
    if (dr) {
      /**
       * @type {Array<IdRange>}
       */
      const ranges = dr.getIds()
      let index = findRangeStartInIdRanges(ranges, clock)
      if (index !== null) {
        let prev = null
        while (index < ranges.length) {
          let r = ranges[index]
          if (r.clock < clock) {
            r = new IdRange(clock, r.len - (clock - r.clock))
          }
          if (r.clock + r.len > clock + len) {
            r = new IdRange(r.clock, clock + len - r.clock)
          }
          if (r.len <= 0) break
          const prevEnd = prev != null ? prev.clock + prev.len : clock
          if (prevEnd < r.clock) {
            res.push(createMaybeIdRange(prevEnd, r.clock - prevEnd, false))
          }
          prev = r
          res.push(createMaybeIdRange(r.clock, r.len, true))
          index++
        }
      }
    }
    if (res.length > 0) {
      const last = res[res.length - 1]
      const end = last.clock + last.len
      if (end < clock + len) {
        res.push(createMaybeIdRange(end, clock + len - end, false))
      }
    } else {
      res.push(createMaybeIdRange(clock, len, false))
    }
    return res
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  add (client, clock, len) {
    if (len === 0) return
    const idRanges = this.clients.get(client)
    if (idRanges) {
      idRanges.add(clock, len)
    } else {
      const ranges = new IdRanges([new IdRange(clock, len)])
      ranges.sorted = len > 0
      this.clients.set(client, ranges)
    }
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  delete (client, clock, len) {
    _deleteRangeFromIdSet(this, client, clock, len)
  }

  /**
   * @param {any} other
   */
  [traits.EqualityTraitSymbol] (other) {
    return equalIdSets(this, other)
  }
}

/**
 * @param {IdSet} ds1
 * @param {IdSet} ds2
 */
export const equalIdSets = (ds1, ds2) => {
  if (ds1.clients.size !== ds2.clients.size) return false
  for (const [client, _deleteItems1] of ds1.clients.entries()) {
    const deleteItems1 = _deleteItems1.getIds()
    const deleteItems2 = ds2.clients.get(client)?.getIds()
    if (deleteItems2 === undefined || deleteItems1.length !== deleteItems2.length) return false
    for (let i = 0; i < deleteItems1.length; i++) {
      const di1 = deleteItems1[i]
      const di2 = deleteItems2[i]
      if (di1.clock !== di2.clock || di1.len !== di2.len) {
        return false
      }
    }
  }
  return true
}

/**
 * @param {IdSet | IdMap<any>} set
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 */
export const _deleteRangeFromIdSet = (set, client, clock, len) => {
  const dr = set.clients.get(client)
  if (dr && len > 0) {
    const ids = dr.getIds()
    let index = findRangeStartInIdRanges(ids, clock)
    if (index != null) {
      for (let r = ids[index]; index < ids.length && r.clock < clock + len; r = ids[++index]) {
        if (r.clock < clock) {
          ids[index] = r.copyWith(r.clock, clock - r.clock)
          if (clock + len < r.clock + r.len) {
            ids.splice(index + 1, 0, r.copyWith(clock + len, r.clock + r.len - clock - len))
          }
        } else if (clock + len < r.clock + r.len) {
          // need to retain end
          ids[index] = r.copyWith(clock + len, r.clock + r.len - clock - len)
        } else if (ids.length === 1) {
          set.clients.delete(client)
          return
        } else {
          ids.splice(index--, 1)
        }
      }
    }
  }
}

/**
 * Iterate over all structs that are mentioned by the IdSet.
 *
 * @param {Transaction} transaction
 * @param {IdSet} ds
 * @param {function(GC|Item):void} f
 *
 * @function
 */
export const iterateStructsByIdSet = (transaction, ds, f) =>
  ds.clients.forEach((idRanges, clientid) => {
    const ranges = idRanges.getIds()
    const structs = /** @type {Array<GC|Item>} */ (transaction.doc.store.clients.get(clientid))
    if (structs != null && structs.length > 0) {
      const firstClock = structs[0]._clock
      const lastStruct = structs[structs.length - 1]
      const nextClock = lastStruct._clock + lastStruct.length
      for (let i = 0; i < ranges.length; i++) {
        const del = ranges[i]
        const start = math.max(del.clock, firstClock)
        const end = math.min(del.clock + del.len, nextClock)
        if (start < end) {
          iterateStructs(transaction, structs, start, end - start, f)
        }
      }
    }
  })

/**
 * Garbage-collect the deleted content referenced by `ids` on `doc`.
 *
 * This is useful to retroactively reclaim memory on a document created with `gc: false`
 * (e.g. once a snapshot, or an UndoManager StackItem, that referenced this content is no
 * longer needed) - without enabling gc for the whole document. Ids that reference live
 * (non-deleted) content, already-collected structs, items flagged with `keep`, or items
 * rejected by `gcFilter` are skipped.
 *
 * @param {Doc} doc
 * @param {IdSet} ids
 * @param {function(Item):boolean} [gcFilter]
 */
export const gcIdSet = (doc, ids, gcFilter = doc.gcFilter) =>
  doc.transact(tr => {
    // Split structs exactly at the IdSet boundaries so that only the referenced content is
    // collected - an arbitrary IdSet need not align with struct boundaries.
    iterateStructsByIdSet(tr, ids, () => {})
    tryGc(tr, ids, item => ids.has(item._client, item._clock) && gcFilter(item))
  })

/**
 * Iterate over all structs that are mentioned by the IdSet, without spliting the items.
 *
 * @param {StructStore} store
 * @param {IdSet} ds
 * @param {(struct: GC|Item|Skip, offset:number, len:number)=>void} f
 */
export const iterateStructsByIdSetWithoutSplits = (store, ds, f) =>
  ds.clients.forEach((idRanges, clientid) => {
    const ranges = idRanges.getIds()
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(clientid))
    if (structs != null && structs.length > 0) {
      const firstClock = structs[0]._clock
      const lastStruct = structs[structs.length - 1]
      const nextClock = lastStruct._clock + lastStruct.length
      for (let i = 0; i < ranges.length; i++) {
        const del = ranges[i]
        const start = math.max(del.clock, firstClock)
        const end = math.min(del.clock + del.len, nextClock)
        if (start < end) {
          iterateStructsWithoutSplits(structs, start, end - start, f)
        }
      }
    }
  })

/**
 * @param {Array<IdRange>} dis
 * @param {number} clock
 * @return {number|null}
 *
 * @private
 * @function
 */
export const findIndexInIdRanges = (dis, clock) => {
  let left = 0
  let right = dis.length - 1
  while (left <= right) {
    const midindex = math.floor((left + right) / 2)
    const mid = dis[midindex]
    const midclock = mid.clock
    if (midclock <= clock) {
      if (clock < midclock + mid.len) {
        return midindex
      }
      left = midindex + 1
    } else {
      right = midindex - 1
    }
  }
  return null
}

/**
 * Find the first range that contains clock or comes after clock.
 *
 * @param {Array<IdRange>} dis
 * @param {number} clock
 * @return {number|null}
 *
 * @private
 * @function
 */
export const findRangeStartInIdRanges = (dis, clock) => {
  let left = 0
  let right = dis.length - 1
  while (left <= right) {
    const midindex = math.floor((left + right) / 2)
    const mid = dis[midindex]
    const midclock = mid.clock
    if (midclock <= clock) {
      if (clock < midclock + mid.len) {
        return midindex
      }
      left = midindex + 1
    } else {
      right = midindex - 1
    }
  }
  return left < dis.length ? left : null
}

/**
 * @param {Array<IdSet>} idSets
 * @return {IdSet} A fresh IdSet
 */
export const mergeIdSets = idSets => {
  const merged = new IdSet()
  for (let dssI = 0; dssI < idSets.length; dssI++) {
    const clients = idSets[dssI].clients
    if (clients.size === 0) continue
    for (const [client, rangesLeft] of clients) {
      const srcIds = rangesLeft.getIds()
      const isPureIdRanges = rangesLeft instanceof IdRanges && !rangesLeft._hasAttrs
      /** @type {Array<IdRange>} */
      let cleanIds
      if (isPureIdRanges) {
        cleanIds = srcIds
      } else {
        cleanIds = new Array(srcIds.length)
        for (let i = 0; i < srcIds.length; i++) {
          const r = srcIds[i]
          cleanIds[i] = new IdRange(r.clock, r.len)
        }
      }
      const existing = merged.clients.get(client)
      if (existing === undefined) {
        const mergedRanges = new IdRanges(isPureIdRanges ? (cleanIds.length === 1 ? [cleanIds[0]] : cleanIds.slice()) : cleanIds)
        mergedRanges.sorted = isPureIdRanges
        mergedRanges._lastIsUsed = true
        merged.clients.set(client, mergedRanges)
      } else {
        existing.appendIds(cleanIds, isPureIdRanges)
      }
    }
  }
  return merged
}

/**
 * @template {IdSet | IdMap<any>} S
 * @param {S} dest
 * @param {S} src
 */
const _insertIntoIdSet = (dest, src) => {
  src.clients.forEach((srcRanges, client) => {
    const targetRanges = dest.clients.get(client)
    if (targetRanges) {
      array.appendTo(targetRanges.getIds(), srcRanges.getIds())
      targetRanges.sorted = false
    } else {
      // order first
      srcRanges.getIds()
      dest.clients.set(client, /** @type {any} */ (srcRanges.copy()))
    }
  })
}

/**
 * @param {IdSet} dest
 * @param {IdSet} src
 */
export const insertIntoIdSet = _insertIntoIdSet

/**
 * Note that `src` may be an `IdSet`, in which case `dest` may hold `IdRanges` - which carry
 * no attributes ({@link IdRange#attrs} is `[]`). This is by design; {@link $idMap} tolerates it.
 * When attributed ranges are later inserted for the same client, `IdRanges._hasAttrs` is set so
 * attributes are interned and preserved across sorting/merging without changing container class.
 *
 * @param {IdMap<any>} dest
 * @param {IdMap<any> | IdSet} src
 */
export const insertIntoIdMap = (dest, src) => {
  if (src instanceof IdSet) {
    src.clients.forEach((srcRanges, client) => {
      const targetRanges = /** @type {AttrRanges<any> | IdRanges | undefined} */ (/** @type {unknown} */ (dest.clients.get(client)))
      if (targetRanges != null) {
        const srcIds = srcRanges.getIds()
        if (targetRanges instanceof IdRanges) {
          array.appendTo(targetRanges.getIds(), srcIds)
          targetRanges.sorted = false
        } else {
          const targetIds = targetRanges.getIds()
          for (let i = 0; i < srcIds.length; i++) {
            const r = srcIds[i]
            targetIds.push(new AttrRange(r.clock, r.len, []))
          }
          targetRanges.sorted = false
        }
      } else {
        // order first
        srcRanges.getIds()
        dest.clients.set(client, /** @type {any} */ (srcRanges.copy()))
      }
    })
    return
  }
  /**
   * @type {Map<ContentAttribute<any>, ContentAttribute<any>>}
   */
  const attrMapper = new Map()
  src.clients.forEach((srcRanges, client) => {
    const srcIds = srcRanges.getIds()
    /**
     * @type {Array<AttrRange<any>>}
     */
    const mapped = new Array(srcIds.length)
    for (let i = 0; i < srcIds.length; i++) {
      const r = srcIds[i]
      mapped[i] = new AttrRange(r.clock, r.len, mapAttrsWithCache(dest, attrMapper, r.attrs))
    }
    const targetRanges = /** @type {AttrRanges<any> | IdRanges | undefined} */ (/** @type {unknown} */ (dest.clients.get(client)))
    if (targetRanges == null) {
      dest.clients.set(client, new AttrRanges(mapped))
    } else if (targetRanges instanceof IdRanges) {
      targetRanges.appendAttrRanges(mapped)
    } else {
      array.appendTo(targetRanges.getIds(), mapped)
      targetRanges.sorted = false
    }
  })
}

/**
 * @todo rename to excludeIdSet | excludeIdMap
 *
 * @todo dispatch on the schema rather than `instanceof IdSet`: `const isMap = set.$type ===
 * $idMapAny`. Mind the polarity - it inverts. `instanceof IdSet` selects the "is a set" branch,
 * `$type === $idMapAny` selects the "is a map" branch, so both ternaries below flip. Compare
 * against `$idMapAny` (the interned tag), never `$idMap(attrs)` - that builds a fresh `s.$custom`
 * per call, so `===` against it is always false.
 *
 * The reason is soundness, not speed: `instanceof` walks the prototype chain and is per-install, so
 * an `IdSet` from a duplicate yjs install falls through to the IdMap branch and we silently build an
 * IdMap holding IdRanges. `$type` is a single inline-cached load and stays sound across installs -
 * the same reason `$renderer` uses `$type` over `$instanceOf`. Not a perf win either way: this runs
 * twice per call, outside both loops.
 *
 * Applies equally to `_intersectSets`.
 *
 * Remove all ranges from `exclude` from `ds`. The result is a fresh IdSet containing all ranges from `idSet` that are not
 * in `exclude`.
 *
 * @template {IdSet | IdMap<any>} Set
 * @param {Set} set
 * @param {IdSet | IdMap<any>} exclude
 * @return {Set}
 */
export const _diffSet = (set, exclude) => {
  const isSet = set instanceof IdSet
  /**
   * @type {Set}
   */
  const res = /** @type {any} */ (isSet ? new IdSet() : new IdMap())
  set.clients.forEach((_setRanges, client) => {
    /**
     * @type {Array<IdRange | AttrRange<any>>}
     */
    let resRanges = []
    const _excludedRanges = exclude.clients.get(client)
    const setRanges = _setRanges.getIds()
    if (_excludedRanges == null) {
      resRanges = setRanges.slice()
    } else {
      const excludedRanges = _excludedRanges.getIds()
      let i = 0; let j = 0
      /**
       * @type {IdRange | AttrRange<any> | undefined}
       */
      let currRange = setRanges[0]
      while (i < setRanges.length && j < excludedRanges.length && currRange != null) {
        const e = excludedRanges[j]
        if (currRange.clock + currRange.len <= e.clock) { // no overlapping, use next range item
          if (currRange.len > 0) resRanges.push(currRange)
          currRange = setRanges[++i]
        } else if (e.clock + e.len <= currRange.clock) { // no overlapping, use next excluded item
          j++
        } else if (e.clock <= currRange.clock) { // exclude laps into range (we already know that the ranges somehow collide)
          const newClock = e.clock + e.len
          /** @type {number} */
          const newLen = currRange.clock + currRange.len - newClock
          if (newLen > 0) {
            currRange = currRange.copyWith(newClock, newLen)
            j++
          } else {
            // this item is completely overwritten. len=0. We can jump to the next range
            currRange = setRanges[++i]
          }
        } else { // currRange.clock < e.clock -- range laps into exclude => adjust len
          // beginning can't be empty, add it to the result
          /** @type {number} */
          const nextLen = e.clock - currRange.clock
          resRanges.push(currRange.copyWith(currRange.clock, nextLen))
          // retain the remaining length after exclude in currRange
          currRange = currRange.copyWith(currRange.clock + e.len + nextLen, math.max(currRange.len - e.len - nextLen, 0))
          if (currRange.len === 0) currRange = setRanges[++i]
          else j++
        }
      }
      if (currRange != null) {
        resRanges.push(currRange)
      }
      i++
      while (i < setRanges.length) {
        resRanges.push(setRanges[i++])
      }
    }
    if (resRanges.length > 0) {
      if (isSet) {
        const ranges = new IdRanges(/** @type {Array<IdRange>} */ (resRanges))
        ranges._lastIsUsed = true
        if (!(/** @type {IdRanges} */ (_setRanges)._hasAttrs)) {
          ranges.sorted = true
        }
        const resSet = /** @type {IdSet} */ (res)
        resSet.clients.set(client, ranges)
      } else {
        const attrRanges = resRanges.map(r => r instanceof AttrRange ? r : new AttrRange(r.clock, r.len, r.attrs))
        const resMap = /** @type {IdMap<any>} */ (res)
        resMap.clients.set(client, new AttrRanges(attrRanges))
      }
    }
  })
  return res
}

/**
 * Remove all ranges from `exclude` from `idSet`. The result is a fresh IdSet containing all ranges from `idSet` that are not
 * in `exclude`.
 *
 * @type {(idSet: IdSet, exclude: IdSet|IdMap<any>) => IdSet}
 */
export const diffIdSet = _diffSet

/**
 * @todo dispatch on `setA.$type === $idMapAny` rather than `setA instanceof IdSet` - see the note
 * on `_diffSet`. The polarity inverts.
 *
 * @template {IdSet | IdMap<any>} SetA
 * @template {IdSet | IdMap<any>} SetB
 * @param {SetA} setA
 * @param {SetB} setB
 * @return {SetA extends IdMap<infer A> ? (SetB extends IdMap<infer B> ? IdMap<A | B> : IdMap<A>) : IdSet}
 */
export const _intersectSets = (setA, setB) => {
  const isSet = setA instanceof IdSet
  /**
   * @type {IdMap<any> | IdSet}
   */
  const res = isSet ? new IdSet() : new IdMap()
  /**
   * @type {Map<ContentAttribute<any>, ContentAttribute<any>> | null}
   */
  const attrMapper = isSet ? null : new Map()
  setA.clients.forEach((_aRanges, client) => {
    const _bRanges = setB.clients.get(client)
    if (_bRanges == null) return
    const aRanges = _aRanges.getIds()
    const bRanges = _bRanges.getIds()
    if (isSet) {
      /**
       * @type {Array<IdRange>}
       */
      const resRanges = []
      for (let a = 0, b = 0; a < aRanges.length && b < bRanges.length;) {
        const aRange = aRanges[a]
        const bRange = bRanges[b]
        // construct overlap
        const clock = math.max(aRange.clock, bRange.clock)
        const len = math.min(aRange.len - (clock - aRange.clock), bRange.len - (clock - bRange.clock))
        if (len > 0) {
          resRanges.push(new IdRange(clock, len))
        }
        if (aRange.clock + aRange.len < bRange.clock + bRange.len) {
          a++
        } else {
          b++
        }
      }
      if (resRanges.length > 0) {
        /** @type {IdSet} */ (res).clients.set(client, new IdRanges(resRanges))
      }
    } else {
      const resMap = /** @type {IdMap<any>} */ (res)
      const mapper = /** @type {Map<ContentAttribute<any>, ContentAttribute<any>>} */ (attrMapper)
      /**
       * @type {Array<AttrRange<any>>}
       */
      const resRanges = []
      for (let a = 0, b = 0; a < aRanges.length && b < bRanges.length;) {
        const aRange = aRanges[a]
        const bRange = bRanges[b]
        // construct overlap
        const clock = math.max(aRange.clock, bRange.clock)
        const len = math.min(aRange.len - (clock - aRange.clock), bRange.len - (clock - bRange.clock))
        if (len > 0) {
          const aAttrs = aRange.attrs
          const bAttrs = bRange.attrs
          const joined = (aAttrs.length === 0 && bAttrs.length === 0)
            ? []
            : mapAttrsWithCache(resMap, mapper, bAttrs.length === 0 ? aAttrs : (aAttrs.length === 0 ? bAttrs : aAttrs.concat(bAttrs)))
          resRanges.push(new AttrRange(clock, len, joined))
        }
        if (aRange.clock + aRange.len < bRange.clock + bRange.len) {
          a++
        } else {
          b++
        }
      }
      if (resRanges.length > 0) {
        resMap.clients.set(client, new AttrRanges(resRanges))
      }
    }
  })
  return /** @type {any} */ (res)
}

export const intersectSets = _intersectSets

export const createIdSet = () => new IdSet()

/**
 * @param {StructStore} ss
 * @return {IdSet}
 *
 * @private
 * @function
 */
export const createDeleteSetFromStructStore = ss => {
  const ds = createIdSet()
  ss.clients.forEach((structs, client) => {
    /**
     * @type {Array<IdRange>}
     */
    const dsitems = []
    for (let i = 0; i < structs.length; i++) {
      const struct = structs[i]
      if (struct.deleted) {
        const clock = struct._clock
        let len = struct.length
        if (i + 1 < structs.length) {
          for (let next = structs[i + 1]; i + 1 < structs.length && next.deleted; next = structs[++i + 1]) {
            len += next.length
          }
        }
        dsitems.push(new IdRange(clock, len))
      }
    }
    if (dsitems.length > 0) {
      const ranges = new IdRanges(dsitems)
      ranges.sorted = true
      ds.clients.set(client, ranges)
    }
  })
  return ds
}

/**
 * Reusable recursion-safe flat `[clock, len, ...]` scratch buffer for
 * `writeDeleteSetFromStructStore` (avoids per-encode `IdSet`/`IdRanges`/`IdRange` allocations).
 *
 * @type {Array<number>}
 */
let _dsRunScratch = []

/**
 * Encode a `StructStore`'s delete set directly to `encoder`, byte-for-byte identical to
 * `writeIdSet(encoder, createDeleteSetFromStructStore(store))` without allocating an
 * intermediate `IdSet`, `IdRanges`, or per-run `IdRange` objects.
 *
 * @param {IdSetEncoderV1 | IdSetEncoderV2} encoder
 * @param {StructStore} store
 *
 * @private
 * @function
 */
export const writeDeleteSetFromStructStore = (encoder, store) => {
  const clientsMap = store.clients
  const restEncoder = encoder.restEncoder
  if (clientsMap.size === 0) {
    encoding.writeVarUint(restEncoder, 0)
    return
  }
  /** @type {Array<number>} */
  const clients = []
  clientsMap.forEach((_, client) => {
    clients.push(client)
  })
  if (clients.length > 1) {
    clients.sort((a, b) => b - a)
  }
  const base = _dsRunScratch.length
  /** @type {Array<number>} */
  const clientMeta = [] // flat triples: [client, startRunIdx, rangeCount]
  try {
    for (let c = 0; c < clients.length; c++) {
      const client = clients[c]
      const structs = /** @type {Array<GC | Item | Skip>} */ (clientsMap.get(client))
      const len = structs.length
      const startIdx = _dsRunScratch.length
      for (let i = 0; i < len; i++) {
        const struct = structs[i]
        if (struct.isItem === true ? (/** @type {Item} */ (struct).info & 4) !== 0 : struct.deleted) {
          const clock = struct._clock
          let runLen = struct.length
          while (i + 1 < len) {
            const next = structs[i + 1]
            if (!(next.isItem === true ? (/** @type {Item} */ (next).info & 4) !== 0 : next.deleted)) {
              break
            }
            runLen += next.length
            i++
          }
          _dsRunScratch.push(clock, runLen)
        }
      }
      const rangeCount = (_dsRunScratch.length - startIdx) >>> 1
      if (rangeCount > 0) {
        clientMeta.push(client, startIdx, rangeCount)
      }
    }
    const fastV2 = (
      encoder.writeIdSetClock === IdSetEncoderV2.prototype.writeIdSetClock &&
      encoder.writeIdSetLen === IdSetEncoderV2.prototype.writeIdSetLen &&
      encoder.resetIdSetCurVal === IdSetEncoderV2.prototype.resetIdSetCurVal &&
      restEncoder.constructor === encoding.Encoder
    )
    if (fastV2) {
      writeVarUintFast(restEncoder, clientMeta.length / 3)
      const encV2 = /** @type {IdSetEncoderV2} */ (encoder)
      for (let m = 0; m < clientMeta.length; m += 3) {
        const client = clientMeta[m]
        const startIdx = clientMeta[m + 1]
        const rangeCount = clientMeta[m + 2]
        let dsCurrVal = 0
        writeVarUintFast(restEncoder, client)
        writeVarUintFast(restEncoder, rangeCount)
        const endIdx = startIdx + rangeCount * 2
        for (let r = startIdx; r < endIdx; r += 2) {
          const clock = _dsRunScratch[r]
          const runLen = _dsRunScratch[r + 1]
          writeVarUintFast(restEncoder, clock - dsCurrVal)
          if (runLen === 0) {
            error.unexpectedCase()
          }
          writeVarUintFast(restEncoder, runLen - 1)
          dsCurrVal = clock + runLen
        }
        encV2.dsCurrVal = dsCurrVal
      }
    } else {
      encoding.writeVarUint(restEncoder, clientMeta.length / 3)
      for (let m = 0; m < clientMeta.length; m += 3) {
        const client = clientMeta[m]
        const startIdx = clientMeta[m + 1]
        const rangeCount = clientMeta[m + 2]
        encoder.resetIdSetCurVal()
        encoding.writeVarUint(restEncoder, client)
        encoding.writeVarUint(restEncoder, rangeCount)
        const endIdx = startIdx + rangeCount * 2
        for (let r = startIdx; r < endIdx; r += 2) {
          encoder.writeIdSetClock(_dsRunScratch[r])
          encoder.writeIdSetLen(_dsRunScratch[r + 1])
        }
      }
    }
  } finally {
    if (base === 0 && _dsRunScratch.length > 4096) {
      _dsRunScratch = []
    } else {
      _dsRunScratch.length = base
    }
  }
}

/**
 * @param {Array<GC | Item | Skip>} structs
 * @param {boolean} filterDeleted
 *
 */
export const _createInsertSliceFromStructs = (structs, filterDeleted) => {
  /**
   * @type {Array<IdRange>}
   */
  const iditems = []
  for (let i = 0; i < structs.length; i++) {
    const struct = structs[i]
    if (!(filterDeleted && struct.deleted)) {
      const clock = struct._clock
      let len = struct.length
      if (i + 1 < structs.length) {
        // eslint-disable-next-line
        for (let next = structs[i + 1]; i + 1 < structs.length && !(filterDeleted && next.deleted); next = structs[++i + 1]) {
          len += next.length
        }
      }
      iditems.push(new IdRange(clock, len))
    }
  }
  return iditems
}

/**
 * @param {StructStore} ss
 * @param {boolean} filterDeleted
 */
export const createInsertSetFromStructStore = (ss, filterDeleted) => {
  const idset = createIdSet()
  ss.clients.forEach((structs, client) => {
    const iditems = _createInsertSliceFromStructs(structs, filterDeleted)
    if (iditems.length !== 0) {
      const ranges = new IdRanges(iditems)
      ranges.sorted = true
      idset.clients.set(client, ranges)
    }
  })
  // `Skip` structs sit in the store as placeholders for ranges the store has not received
  // (`ss.skips`), and they are not deleted — but they are not inserted content either
  return ss.skips.isEmpty() ? idset : diffIdSet(idset, ss.skips)
}

/**
 * @param {IdSetEncoderV1 | IdSetEncoderV2} encoder
 * @param {IdSet} idSet
 *
 * @private
 * @function
 */
export const writeIdSet = (encoder, idSet) => {
  encoding.writeVarUint(encoder.restEncoder, idSet.clients.size)
  // Ensure that the delete set is written in a deterministic order
  array.from(idSet.clients.entries())
    .sort((a, b) => b[0] - a[0])
    .forEach(([client, _idRanges]) => {
      const idRanges = _idRanges.getIds()
      encoder.resetIdSetCurVal()
      encoding.writeVarUint(encoder.restEncoder, client)
      const len = idRanges.length
      encoding.writeVarUint(encoder.restEncoder, len)
      for (let i = 0; i < len; i++) {
        const item = idRanges[i]
        encoder.writeIdSetClock(item.clock)
        encoder.writeIdSetLen(item.len)
      }
    })
}

/**
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @return {IdSet}
 *
 * @private
 * @function
 */
export const readIdSet = decoder => {
  const ds = new IdSet()
  const restDecoder = decoder.restDecoder
  const numClients = readSafeVarUint(restDecoder)
  if (numClients * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  for (let i = 0; i < numClients; i++) {
    decoder.resetDsCurVal()
    const client = readSafeVarUint(restDecoder)
    const numberOfDeletes = readSafeVarUint(restDecoder)
    if (ds.clients.has(client)) {
      throw error.unexpectedCase()
    }
    if (numberOfDeletes * 2 > restDecoder.arr.length - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfDeletes > 0) {
      /**
       * @type {Array<IdRange>}
       */
      const dsRanges = []
      let isSorted = true
      let prevEnd = -1
      for (let j = 0; j < numberOfDeletes; j++) {
        const clock = decoder.readDsClock()
        const len = decoder.readDsLen()
        if (!(clock >= 0 && clock <= number.MAX_SAFE_INTEGER && len > 0 && len <= number.MAX_SAFE_INTEGER - clock)) {
          throw error.unexpectedCase()
        }
        if (clock <= prevEnd) {
          isSorted = false
        }
        prevEnd = clock + len
        dsRanges.push(new IdRange(clock, len))
      }
      const ranges = new IdRanges(dsRanges)
      ranges.sorted = isSorted
      ds.clients.set(client, ranges)
    }
  }
  return ds
}

/**
 * Stream a wire-encoded `IdSet` directly into `targetDs` (lazily created on first non-empty
 * client entry), avoiding throwaway per-update `IdSet`/`Map`/`IdRanges` allocations and
 * `mergeIdSets` passes during `mergeUpdates` / `mergeUpdatesV2`. Preserves exact `readIdSet`
 * validation semantics (including duplicate non-empty client rejection within a single update).
 *
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @param {IdSet | null} targetDs
 * @param {Set<number>} seenClients Reusable caller-owned scratch set (only used when `numClients > 2`).
 * @return {IdSet | null}
 *
 * @private
 * @function
 */
export const readIdSetInto = (decoder, targetDs, seenClients) => {
  const restDecoder = decoder.restDecoder
  if (restDecoder.pos < restDecoder.arr.length && restDecoder.arr[restDecoder.pos] === 0) {
    restDecoder.pos++
    return targetDs
  }
  const numClients = readSafeVarUint(restDecoder)
  if (numClients * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (numClients === 0) {
    return targetDs
  }
  const useSeenSet = numClients > 2
  if (useSeenSet && seenClients.size > 0) {
    seenClients.clear()
  }
  let hasFirstClient = false
  let firstClient = 0
  for (let i = 0; i < numClients; i++) {
    decoder.resetDsCurVal()
    const client = readSafeVarUint(restDecoder)
    const numberOfDeletes = readSafeVarUint(restDecoder)
    if (useSeenSet) {
      if (seenClients.has(client)) {
        seenClients.clear()
        throw error.unexpectedCase()
      }
    } else if (hasFirstClient && client === firstClient) {
      throw error.unexpectedCase()
    }
    if (numberOfDeletes * 2 > restDecoder.arr.length - restDecoder.pos) {
      if (useSeenSet) seenClients.clear()
      throw error.create('Unexpected end of array')
    }
    if (numberOfDeletes > 0) {
      if (useSeenSet) {
        seenClients.add(client)
      } else if (!hasFirstClient) {
        hasFirstClient = true
        firstClient = client
      }
      if (targetDs === null) {
        targetDs = new IdSet()
      }
      let ranges = targetDs.clients.get(client)
      if (ranges === undefined) {
        /** @type {Array<IdRange>} */
        const dsRanges = []
        let isSorted = true
        let prevEnd = -1
        for (let j = 0; j < numberOfDeletes; j++) {
          const clock = decoder.readDsClock()
          const len = decoder.readDsLen()
          if (!(clock >= 0 && clock <= number.MAX_SAFE_INTEGER && len > 0 && len <= number.MAX_SAFE_INTEGER - clock)) {
            if (useSeenSet) seenClients.clear()
            throw error.unexpectedCase()
          }
          if (clock <= prevEnd) {
            isSorted = false
          }
          prevEnd = clock + len
          dsRanges.push(new IdRange(clock, len))
        }
        ranges = new IdRanges(dsRanges)
        ranges.sorted = isSorted
        targetDs.clients.set(client, ranges)
      } else {
        for (let j = 0; j < numberOfDeletes; j++) {
          const clock = decoder.readDsClock()
          const len = decoder.readDsLen()
          if (!(clock >= 0 && clock <= number.MAX_SAFE_INTEGER && len > 0 && len <= number.MAX_SAFE_INTEGER - clock)) {
            if (useSeenSet) seenClients.clear()
            throw error.unexpectedCase()
          }
          ranges.add(clock, len)
        }
      }
    }
  }
  if (useSeenSet && seenClients.size > 0) {
    seenClients.clear()
  }
  return targetDs
}

/**
 * @param {IdSet} idSet
 * @return {Uint8Array<ArrayBuffer>}
 */
export const encodeIdSet = idSet => {
  const encoder = new IdSetEncoderV2()
  writeIdSet(encoder, idSet)
  return encoder.toUint8Array()
}

/**
 * @param {Uint8Array} data
 * @return {IdSet}
 */
export const decodeIdSet = data => readIdSet(new IdSetDecoderV2(decoding.createDecoder(data)))

/**
 * @todo YDecoder also contains references to String and other Decoders. Would make sense to exchange YDecoder.toUint8Array for YDecoder.DsToUint8Array()..
 */

/**
 * @param {IdSet} ds
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @return {Uint8Array<ArrayBuffer>|null} Returns a v2 update containing all deletes that couldn't be applied yet; or null if all deletes were applied successfully.
 *
 * @private
 * @function
 */
export const applyDeleteSet = (ds, transaction, store) => {
  if (ds.clients.size === 0) {
    return null
  }
  /** @type {IdSet | null} */
  let unappliedDS = null
  for (const [client, idRanges] of ds.clients) {
    const ranges = idRanges.getIds()
    const structs = store.clients.get(client)
    if (structs === undefined || structs.length === 0) {
      const target = unappliedDS ?? (unappliedDS = new IdSet())
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i]
        target.add(client, range.clock, range.len)
      }
      continue
    }
    const state = store.getClock(client)
    /**
     * Once cumulative `structs.splice` shift cost exceeds `max(256, structs.length)`, switch to
     * single-cursor copy-on-split mode (`out !== null`) so worst-case delete storms stay O(N + R)
     * instead of O(N * R).
     * Invariant while `out !== null`:
     *   logical structs === [...out, ...(cur !== null ? [cur] : []), ...structs.slice(readIdx)]
     * @type {Array<GC | Item | Skip> | null}
     */
    let out = null
    /** @type {GC | Item | Skip | null} */
    let cur = null
    let readIdx = 0
    let shiftWork = 0
    let cursor = 0
    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i]
      const clock = range.clock
      const clockEnd = clock + range.len
      if (clock < state) {
        if (state < clockEnd) {
          ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, state, clockEnd - state)
        }
        if (out === null) {
          let index = findIndexSSFrom(structs, clock, cursor)
          /**
           * We can ignore the case of GC and Delete structs, because we are going to skip them
           * @type {Item | GC | Skip}
           */
          let struct = structs[index]
          // split the first item if necessary
          if (!struct.deleted && struct._clock < clock && struct.isItem) {
            const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock)
            const tail = structs.length - (index + 1)
            const budget = structs.length > 256 ? structs.length : 256
            if (shiftWork + tail > budget) {
              out = structs.slice(0, index + 1)
              cur = right
              readIdx = index + 1
            } else {
              shiftWork += tail
              // increment index, we now want to use the next struct
              structs.splice(++index, 0, right)
              if (store._exactFitArrs !== null) {
                store._exactFitArrs.delete(client)
              }
            }
          }
          if (out === null) {
            while (index < structs.length) {
              struct = structs[index]
              if (struct._clock < clockEnd) {
                if (!struct.deleted) {
                  if (struct.isItem) {
                    if (clockEnd < struct._clock + struct.length) {
                      const right = /** @type {Item} */ (struct).split(transaction, clockEnd - struct._clock)
                      const tail = structs.length - (index + 1)
                      const budget = structs.length > 256 ? structs.length : 256
                      struct.delete(transaction)
                      if (shiftWork + tail > budget) {
                        out = structs.slice(0, index + 1)
                        cur = right
                        readIdx = index + 1
                      } else {
                        shiftWork += tail
                        structs.splice(index + 1, 0, right)
                        if (store._exactFitArrs !== null) {
                          store._exactFitArrs.delete(client)
                        }
                        cursor = index + 1
                      }
                      break
                    }
                    struct.delete(transaction)
                  } else { // is a Skip - add range to unappliedDS
                    const c = math.max(struct._clock, clock)
                    ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, c, math.min(struct._clock + struct.length, clockEnd) - c)
                  }
                }
                if (struct._clock + struct.length >= clockEnd) {
                  cursor = index
                  break
                }
                index++
              } else {
                cursor = index > 0 ? index - 1 : 0
                break
              }
            }
            if (out === null && index >= structs.length) {
              cursor = structs.length - 1
            }
            continue
          }
          // Transitioned at prefix split: fall through with `cur === right` positioned at `clock`.
        } else {
          // Copy-on-split mode: advance cursor monotonically to the struct containing `clock`.
          if (cur !== null && cur._clock + cur.length <= clock) {
            out.push(cur)
            cur = null
          }
          if (cur === null) {
            while (readIdx < structs.length && structs[readIdx]._clock + structs[readIdx].length <= clock) {
              out.push(structs[readIdx++])
            }
            if (readIdx < structs.length) {
              cur = structs[readIdx++]
            }
          }
          if (cur !== null && !cur.deleted && cur._clock < clock && cur.isItem) {
            const right = /** @type {Item} */ (cur).split(transaction, clock - cur._clock)
            out.push(cur)
            cur = right
          }
        }
        // Copy-on-split consume loop for `[clock, clockEnd)`
        while (cur !== null && cur._clock < clockEnd) {
          if (!cur.deleted) {
            if (cur.isItem) {
              if (clockEnd < cur._clock + cur.length) {
                const right = /** @type {Item} */ (cur).split(transaction, clockEnd - cur._clock)
                cur.delete(transaction)
                out.push(cur)
                cur = right
                break
              }
              cur.delete(transaction)
            } else { // is a Skip - add range to unappliedDS
              const c = math.max(cur._clock, clock)
              ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, c, math.min(cur._clock + cur.length, clockEnd) - c)
            }
          }
          if (cur._clock + cur.length > clockEnd) {
            // Struct (Skip, GC, or already-deleted Item) extends past `clockEnd`: keep as `cur`
            // so later disjoint ranges overlapping the same struct still see it.
            break
          }
          out.push(cur)
          cur = readIdx < structs.length ? structs[readIdx++] : null
        }
      } else {
        ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, clock, clockEnd - clock)
      }
    }
    if (out !== null) {
      if (cur !== null) {
        out.push(cur)
      }
      for (let k = readIdx; k < structs.length; k++) {
        out.push(structs[k])
      }
      store.clients.set(client, out)
    }
  }
  if (unappliedDS !== null && unappliedDS.clients.size > 0) {
    const dsEncoder = new UpdateEncoderV2()
    encoding.writeVarUint(dsEncoder.restEncoder, 0) // encode 0 structs
    writeIdSet(dsEncoder, unappliedDS)
    return dsEncoder.toUint8Array()
  }
  return null
}

/**
 * Decode an `IdSet` (delete set) returning `null` without allocating an `IdSet` or `Map`
 * when the next byte in `decoder.restDecoder` is `0x00` (empty delete set). Truncated
 * buffers and overlong zero varUints fall through to `readIdSet` for exact error parity.
 *
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @return {IdSet | null}
 * @private
 */
export const readIdSetOrNull = decoder => {
  const rest = decoder.restDecoder
  if (rest.pos < rest.arr.length && rest.arr[rest.pos] === 0) {
    rest.pos++
    return null
  }
  return readIdSet(decoder)
}

/**
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @return {Uint8Array<ArrayBuffer>|null} Returns a v2 update containing all deletes that couldn't be applied yet; or null if all deletes were applied successfully.
 *
 * @private
 * @function
 */
export const readAndApplyDeleteSet = (decoder, transaction, store) => {
  const ds = readIdSetOrNull(decoder)
  return ds === null ? null : applyDeleteSet(ds, transaction, store)
}

/**
 * @template Attrs
 */
export class AttrRange {
  /**
   * @param {number} clock
   * @param {number} len
   * @param {Array<ContentAttribute<Attrs>>} attrs
   */
  constructor (clock, len, attrs) {
    /**
     * @readonly
     */
    this.clock = clock
    /**
     * @readonly
     */
    this.len = len
    /**
     * @readonly
     */
    this.attrs = attrs
  }

  /**
   * @param {number} clock
   * @param {number} len
   */
  copyWith (clock, len) {
    return new AttrRange(clock, len, this.attrs)
  }
}

/**
 * @todo rename this to `Attribute`
 * @template V
 */
export class ContentAttribute {
  /**
   * @param {string} name
   * @param {V} val
   */
  constructor (name, val) {
    this.name = name
    this.val = val
  }

  hash () {
    const encoder = encoding.createEncoder()
    encoding.writeVarString(encoder, this.name)
    encoding.writeAny(encoder, /** @type {any} */ (this.val))
    return buf.toBase64(rabin.fingerprint(rabin.StandardIrreducible128, encoding.toUint8Array(encoder)))
  }
}

/**
 * @template V
 * @param {string} name
 * @param {V} val
 * @return {ContentAttribute<V>}
 */
export const createContentAttribute = (name, val) => new ContentAttribute(name, val)

/**
 * @template Attrs
 * @typedef {{ clock: number, len: number, attrs: Array<ContentAttribute<Attrs>>? }} MaybeAttrRange
 */

/**
 * @template Attrs
 *
 * @param {number} clock
 * @param {number} len
 * @param {Array<ContentAttribute<Attrs>>?} attrs
 * @return {MaybeAttrRange<Attrs>}
 */
export const createMaybeAttrRange = (clock, len, attrs) => new AttrRange(clock, len, /** @type {any} */ (attrs))

/**
 * @template T
 * @param {Array<T>} a
 * @param {Array<T>} b
 */
const idmapAttrRangeJoin = (a, b) => a.concat(b.filter(attr => !idmapAttrsHas(a, attr)))

/**
 * Sort, split overlaps (joining attributes), and merge adjacent equal-attribute ranges in place.
 *
 * @param {Array<IdRange | AttrRange<any>>} ids
 */
const sortAndMergeAttrRanges = ids => {
  ids.sort((a, b) => a.clock - b.clock)
  /**
   * algorithm thoughts:
   * - sort (by clock AND by length), bigger length is to the right (or not, we can't make
   *   assumptions abouth length after long length has been split)
   * -- maybe better: sort by clock+length. Then split items from right to left. This way, items are always
   *   in the right order. But I also need to swap if left items is smaller after split
   *   --- thought: there is no way to go around swapping. Unless, for each item from left to
   *   right, when I have to split because one of the look-ahead items is overlapping, i split
   *   it and merge the attributes into the following ones (that I also need to split). Best is
   *   probably left to right with lookahead.
   * - left to right, split overlapping items so that we can make the assumption that either an
   *   item is overlapping with the next 1-on-1 or it is not overlapping at all (when splitting,
   *   we can already incorporate the attributes)
   *   -- better: for each item, go left to right and add own attributes to overlapping items.
   *   Split them if necessary. After split, i must insert the retainer at a valid position.
   * - merge items if neighbor has same attributes
   */
  for (let i = 0; i < ids.length - 1;) {
    const range = ids[i]
    const nextRange = ids[i + 1]
    // find out how to split range. it must match with next range.
    // 1) we have space. Split if necessary.
    // 2) concat attributes in range to the next range. Split range and splice the remainder at
    // the correct position.
    if (range.clock < nextRange.clock) { // might need to split range
      if (range.clock + range.len > nextRange.clock) {
        // is overlapping
        const diff = nextRange.clock - range.clock
        ids[i] = new AttrRange(range.clock, diff, range.attrs)
        ids.splice(i + 1, 0, new AttrRange(nextRange.clock, range.len - diff, range.attrs))
      }
      i++
      continue
    }
    // now we know that range.clock === nextRange.clock
    // merge range with nextRange
    const largerRange = range.len > nextRange.len ? range : nextRange
    const smallerLen = range.len < nextRange.len ? range.len : nextRange.len
    ids[i] = new AttrRange(range.clock, smallerLen, idmapAttrRangeJoin(range.attrs, nextRange.attrs))
    if (range.len === nextRange.len) {
      ids.splice(i + 1, 1)
    } else {
      ids[i + 1] = new AttrRange(range.clock + smallerLen, largerRange.len - smallerLen, largerRange.attrs)
      array.bubblesortItem(ids, i + 1, (a, b) => a.clock - b.clock)
    }
    if (smallerLen === 0) i++
  }
  while (ids.length > 0 && ids[0].len === 0) {
    ids.splice(0, 1)
  }
  // merge items without filtering or splicing the array.
  // i is the current pointer
  // j refers to the current insert position for the pointed item
  // try to merge dels[i] into dels[j-1] or set dels[j]=dels[i]
  let i, j
  for (i = 1, j = 1; i < ids.length; i++) {
    const left = ids[j - 1]
    const right = ids[i]
    if (left.clock + left.len === right.clock && idmapAttrsEqual(left.attrs, right.attrs)) {
      ids[j - 1] = new AttrRange(left.clock, left.len + right.len, left.attrs)
    } else if (right.len !== 0) {
      if (j < i) {
        ids[j] = right
      }
      j++
    }
  }
  ids.length = ids.length === 0 ? 0 : (ids[j - 1].len === 0 ? j - 1 : j)
}

/**
 * Whenever this is instantiated, it must receive a fresh array of ops, not something copied.
 *
 * @template Attrs
 */
export class AttrRanges {
  /**
   * @param {Array<AttrRange<Attrs>>} ids
   */
  constructor (ids) {
    this.sorted = false
    /**
     * @private
     */
    this._ids = ids
  }

  copy () {
    const cpy = new AttrRanges(this._ids.slice())
    cpy.sorted = this.sorted
    return cpy
  }

  /**
   * @param {number} clock
   * @param {number} length
   * @param {Array<ContentAttribute<Attrs>>} attrs
   */
  add (clock, length, attrs) {
    if (length === 0) return
    this.sorted = false
    this._ids.push(new AttrRange(clock, length, attrs))
  }

  /**
   * Append a pre-constructed `AttrRange` (used by `mergeIdMaps`), invalidating `sorted`.
   *
   * @param {AttrRange<Attrs>} range
   */
  appendRange (range) {
    this.sorted = false
    this._ids.push(range)
  }

  /**
   * Return the list of id ranges, sorted and merged.
   */
  getIds () {
    const ids = this._ids
    if (!this.sorted) {
      this.sorted = true
      sortAndMergeAttrRanges(ids)
    }
    return ids
  }

  /**
   * Test a predicate against every attribute held by these ranges.
   *
   * Unlike {@link AttrRanges#getIds} this does **not** sort/merge - i.e. it does not mutate its
   * receiver, which matters because it backs {@link $idMap}`.check`. The *set* of attributes is
   * invariant under sorting/merging (merging only ever concatenates existing attr arrays), so this
   * observes exactly the attributes that `getIds()` would expose.
   *
   * @param {(attr:ContentAttribute<Attrs>) => boolean} f
   * @return {boolean}
   */
  everyAttr (f) {
    const ids = this._ids
    for (let i = 0; i < ids.length; i++) {
      const attrs = ids[i].attrs
      // only `createMaybeAttrRange` yields null attrs, never `clients` - defensive
      if (attrs == null) continue
      for (let j = 0; j < attrs.length; j++) {
        if (!f(attrs[j])) return false
      }
    }
    return true
  }
}

/**
 * @template Attrs
 */
export class IdMap {
  constructor () {
    /**
     * @type {Map<number,AttrRanges<Attrs>>}
     */
    this.clients = new Map()
    /**
     * @type {Map<string, ContentAttribute<Attrs>>}
     */
    this.attrsH = new Map()
    /**
     * @type {Set<ContentAttribute<Attrs>>}
     */
    this.attrs = new Set()
  }

  /**
   * @param {(attrRange:AttrRange<Attrs>, client:number) => void} f
   */
  forEach (f) {
    this.clients.forEach((ranges, client) => {
      ranges.getIds().forEach((range) => {
        f(range, client)
      })
    })
  }

  isEmpty () {
    return this.clients.size === 0
  }

  /**
   * @param {ID} id
   * @return {boolean}
   */
  hasId (id) {
    return this.has(id.client, id.clock)
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @return {boolean}
   */
  has (client, clock) {
    const dr = this.clients.get(client)
    if (dr) {
      return findIndexInIdRanges(dr.getIds(), clock) !== null
    }
    return false
  }

  /**
   * Total number of ids in `[clock, clock+len)` of `client` contained in this map (i.e. carrying
   * an attribution, incl. an empty `[]`). Allocation-free (binary search + linear scan).
   * Equivalent to `slice(client, clock, len).reduce((s, r) => r.attrs != null ? s + r.len : s, 0)`
   * without allocating.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {number}
   */
  coveredLength (client, clock, len) {
    const dr = this.clients.get(client)
    let covered = 0
    if (dr) {
      const ranges = dr.getIds()
      const end = clock + len
      let index = findRangeStartInIdRanges(ranges, clock)
      if (index !== null) {
        for (; index < ranges.length; index++) {
          const r = ranges[index]
          if (r.clock >= end) break
          const from = r.clock < clock ? clock : r.clock
          const rEnd = r.clock + r.len
          const to = rEnd > end ? end : rEnd
          covered += to - from
        }
      }
    }
    return covered
  }

  /**
   * Return attributions for a slice of ids.
   *
   * @param {ID} id
   * @param {number} len
   * @return {Array<MaybeAttrRange<Attrs>>}
   */
  sliceId (id, len) {
    return this.slice(id.client, id.clock, len)
  }

  /**
   * Return attributions for a slice of ids.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {Array<MaybeAttrRange<Attrs>>}
   */
  slice (client, clock, len) {
    const dr = this.clients.get(client)
    /**
     * @type {Array<MaybeAttrRange<Attrs>>}
     */
    const res = []
    if (dr) {
      /**
       * @type {Array<AttrRange<Attrs>>}
       */
      const ranges = dr.getIds()
      let index = findRangeStartInIdRanges(ranges, clock)
      if (index !== null) {
        let prev = null
        while (index < ranges.length) {
          let r = ranges[index]
          if (r.clock < clock) {
            r = new AttrRange(clock, r.len - (clock - r.clock), r.attrs)
          }
          if (r.clock + r.len > clock + len) {
            r = new AttrRange(r.clock, clock + len - r.clock, r.attrs)
          }
          if (r.len <= 0) break
          const prevEnd = prev != null ? prev.clock + prev.len : clock
          if (prevEnd < r.clock) {
            res.push(createMaybeAttrRange(prevEnd, r.clock - prevEnd, null))
          }
          prev = r
          res.push(r)
          index++
        }
      }
    }
    if (res.length > 0) {
      const last = res[res.length - 1]
      const end = last.clock + last.len
      if (end < clock + len) {
        res.push(createMaybeAttrRange(end, clock + len - end, null))
      }
    } else {
      res.push(createMaybeAttrRange(clock, len, null))
    }
    return res
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @param {Array<ContentAttribute<Attrs>>} attrs
   */
  add (client, clock, len, attrs) {
    if (len === 0) return
    attrs = _ensureAttrs(this, attrs)
    const ranges = /** @type {AttrRanges<Attrs> | IdRanges | undefined} */ (/** @type {unknown} */ (this.clients.get(client)))
    if (ranges == null) {
      this.clients.set(client, new AttrRanges([new AttrRange(clock, len, attrs)]))
    } else if (ranges instanceof IdRanges) {
      ranges.addAttrRange(clock, len, attrs)
    } else {
      ranges.add(clock, len, attrs)
    }
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  delete (client, clock, len) {
    _deleteRangeFromIdSet(this, client, clock, len)
  }
}

/**
 * @template T
 * @param {Array<T>} attrs
 * @param {T} attr
 *
 */
const idmapAttrsHas = (attrs, attr) => attrs.find(a => a === attr)

/**
 * @template T
 * @param {Array<T>} a
 * @param {Array<T>} b
 */
export const idmapAttrsEqual = (a, b) => a.length === b.length && a.every(v => idmapAttrsHas(b, v))

/**
 * Merge multiple idmaps. Ensures that there are no redundant attribution definitions (two
 * Attributions that describe the same thing).
 *
 * @template T
 * @param {Array<IdMap<T>>} ams
 * @return {IdMap<T>} A fresh IdSet
 */
export const mergeIdMaps = ams => {
  /**
   * Maps attribution to the attribution of the merged idmap.
   *
   * @type {Map<ContentAttribute<any>,ContentAttribute<any>>}
   */
  const attrMapper = new Map()
  const merged = createIdMap()
  for (let amsI = 0; amsI < ams.length; amsI++) {
    ams[amsI].clients.forEach((rangesLeft, client) => {
      const srcIds = rangesLeft.getIds()
      const existing = merged.clients.get(client)
      if (existing === undefined) {
        const mapped = srcIds.map(id => new AttrRange(id.clock, id.len, mapAttrsWithCache(merged, attrMapper, id.attrs)))
        merged.clients.set(client, new AttrRanges(mapped))
      } else {
        for (let i = 0; i < srcIds.length; i++) {
          const id = srcIds[i]
          existing.appendRange(new AttrRange(id.clock, id.len, mapAttrsWithCache(merged, attrMapper, id.attrs)))
        }
      }
    })
  }
  return merged
}

/**
 * @param {IdSet} idset
 * @param {Array<ContentAttribute<any>>} attrs
 */
export const createIdMapFromIdSet = (idset, attrs) => {
  const idmap = createIdMap()
  // map attrs to idmap
  attrs = _ensureAttrs(idmap, attrs)
  // filter out duplicates
  /**
   * @type {Array<ContentAttribute<any>>}
   */
  const checkedAttrs = []
  attrs.forEach(attr => {
    if (!idmapAttrsHas(checkedAttrs, attr)) {
      checkedAttrs.push(attr)
    }
  })
  idset.clients.forEach((ranges, client) => {
    const attrRanges = new AttrRanges(ranges.getIds().map(range => new AttrRange(range.clock, range.len, checkedAttrs)))
    attrRanges.sorted = true // is sorted because idset is sorted
    idmap.clients.set(client, attrRanges)
  })
  return idmap
}

/**
 * Create an IdSet from an IdMap by stripping the attributes.
 *
 * @param {IdMap<any>} idmap
 * @return {IdSet}
 */
export const createIdSetFromIdMap = idmap => {
  const idset = createIdSet()
  idmap.clients.forEach((ranges, client) => {
    const idRanges = new IdRanges([])
    ranges.getIds().forEach(range => idRanges.add(range.clock, range.len))
    idset.clients.set(client, idRanges)
  })
  return idset
}

/**
 * Efficiently encodes IdMap to a binary form. Ensures that information is de-duplicated when
 * written. Attribute.names are referenced by id. Attributes themselfs are also referenced by id.
 *
 * @template Attr
 * @param {IdSetEncoderV1 | IdSetEncoderV2} encoder
 * @param {IdMap<Attr>} idmap
 *
 * @private
 * @function
 */
export const writeIdMap = (encoder, idmap) => {
  encoding.writeVarUint(encoder.restEncoder, idmap.clients.size)
  let lastWrittenClientId = 0
  /**
   * @type {Map<ContentAttribute<Attr>, number>}
   */
  const visitedAttributions = map.create()
  /**
   * @type {Map<string, number>}
   */
  const visitedAttrNames = map.create()
  // Ensure that the ids are written in a deterministic order (smaller clientids first)
  array.from(idmap.clients.entries())
    .sort((a, b) => a[0] - b[0])
    .forEach(([client, _idRanges]) => {
      const attrRanges = _idRanges.getIds()
      encoder.resetIdSetCurVal()
      const diff = client - lastWrittenClientId
      encoding.writeVarUint(encoder.restEncoder, diff)
      lastWrittenClientId = client
      const len = attrRanges.length
      encoding.writeVarUint(encoder.restEncoder, len)
      for (let i = 0; i < len; i++) {
        const item = attrRanges[i]
        const attrs = item.attrs
        const attrLen = attrs.length
        encoder.writeIdSetClock(item.clock)
        encoder.writeIdSetLen(item.len)
        encoding.writeVarUint(encoder.restEncoder, attrLen)
        for (let j = 0; j < attrLen; j++) {
          const attr = attrs[j]
          const attrId = visitedAttributions.get(attr)
          if (attrId != null) {
            encoding.writeVarUint(encoder.restEncoder, attrId)
          } else {
            const newAttrId = visitedAttributions.size
            visitedAttributions.set(attr, newAttrId)
            encoding.writeVarUint(encoder.restEncoder, newAttrId)
            const attrNameId = visitedAttrNames.get(attr.name)
            // write attr.name
            if (attrNameId != null) {
              encoding.writeVarUint(encoder.restEncoder, attrNameId)
            } else {
              const newAttrNameId = visitedAttrNames.size
              encoding.writeVarUint(encoder.restEncoder, newAttrNameId)
              encoding.writeVarString(encoder.restEncoder, attr.name)
              visitedAttrNames.set(attr.name, newAttrNameId)
            }
            encoding.writeAny(encoder.restEncoder, /** @type {any} */ (attr.val))
          }
        }
      }
    })
}

/**
 * @param {IdMap<any>} idmap
 */
export const encodeIdMap = idmap => {
  const encoder = new IdSetEncoderV2()
  writeIdMap(encoder, idmap)
  return encoder.toUint8Array()
}

/**
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @return {IdMap<any>}
 *
 * @private
 * @function
 */
export const readIdMap = decoder => {
  const idmap = new IdMap()
  const restDecoder = decoder.restDecoder
  const numClients = readSafeVarUint(restDecoder)
  if (numClients * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  /**
   * @type {Array<ContentAttribute<any>>}
   */
  const visitedAttributions = []
  /**
   * @type {Array<string>}
   */
  const visitedAttrNames = []
  let lastClientId = 0
  for (let i = 0; i < numClients; i++) {
    decoder.resetDsCurVal()
    const clientDiff = readSafeVarUint(restDecoder)
    if (clientDiff > number.MAX_SAFE_INTEGER - lastClientId || (i > 0 && clientDiff === 0)) {
      throw error.unexpectedCase()
    }
    const client = lastClientId + clientDiff
    lastClientId = client
    const numberOfDeletes = readSafeVarUint(restDecoder)
    if (numberOfDeletes * 3 > restDecoder.arr.length - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfDeletes > 0) {
      /**
       * @type {Array<AttrRange<any>>}
       */
      const attrRanges = []
      for (let k = 0; k < numberOfDeletes; k++) {
        const rangeClock = decoder.readDsClock()
        const rangeLen = decoder.readDsLen()
        if (!(rangeClock >= 0 && rangeClock <= number.MAX_SAFE_INTEGER && rangeLen > 0 && rangeLen <= number.MAX_SAFE_INTEGER - rangeClock)) {
          throw error.unexpectedCase()
        }
        /**
         * @type {Array<ContentAttribute<any>>}
         */
        const attrs = []
        const attrsLen = readSafeVarUint(restDecoder)
        if (attrsLen > restDecoder.arr.length - restDecoder.pos) {
          throw error.create('Unexpected end of array')
        }
        /**
         * @type {Set<ContentAttribute<any>> | null}
         */
        const seenAttrs = attrsLen > 16 ? new Set() : null
        for (let j = 0; j < attrsLen; j++) {
          const attrId = readSafeVarUint(restDecoder)
          if (attrId > visitedAttributions.length) {
            throw error.unexpectedCase()
          }
          if (attrId === visitedAttributions.length) {
            // attrId not known yet
            const attrNameId = readSafeVarUint(restDecoder)
            if (attrNameId > visitedAttrNames.length) {
              throw error.unexpectedCase()
            }
            if (attrNameId === visitedAttrNames.length) {
              visitedAttrNames.push(readFastVarString(restDecoder))
            }
            const rawAttr = new ContentAttribute(visitedAttrNames[attrNameId], readSafeAny(restDecoder))
            const canonicalAttr = _ensureAttrs(idmap, [rawAttr])[0]
            visitedAttributions.push(canonicalAttr)
          }
          const attr = visitedAttributions[attrId]
          if (seenAttrs !== null) {
            if (!seenAttrs.has(attr)) {
              seenAttrs.add(attr)
              attrs.push(attr)
            }
          } else if (!idmapAttrsHas(attrs, attr)) {
            attrs.push(attr)
          }
        }
        attrRanges.push(new AttrRange(rangeClock, rangeLen, attrs))
      }
      idmap.clients.set(client, new AttrRanges(attrRanges))
    }
  }
  return idmap
}

/**
 * @param {Uint8Array} data
 * @return {IdMap<any>}
 */
export const decodeIdMap = data => readIdMap(new IdSetDecoderV2(decoding.createDecoder(data)))

/**
 * Intern attributes into `idmap` (`attrs` / `attrsH`) and deduplicate.
 * Uses linear scan for small arrays (`<= 16`) and a `Set` for larger arrays to prevent O(N^2) DoS.
 *
 * @template Attrs
 * @param {IdMap<Attrs>} idmap
 * @param {Array<ContentAttribute<Attrs>>} attrs
 * @return {Array<ContentAttribute<Attrs>>}
 */
const _ensureAttrs = (idmap, attrs) => {
  const len = attrs.length
  if (len === 0) return []
  /**
   * @type {Array<ContentAttribute<Attrs>>}
   */
  const res = []
  /**
   * @type {Set<ContentAttribute<Attrs>> | null}
   */
  const seen = len > 16 ? new Set() : null
  for (let i = 0; i < len; i++) {
    const attr = attrs[i]
    const interned = idmap.attrs.has(attr)
      ? attr
      : map.setIfUndefined(idmap.attrsH, attr.hash(), () => {
        idmap.attrs.add(attr)
        return attr
      })
    if (seen !== null) {
      if (!seen.has(interned)) {
        seen.add(interned)
        res.push(interned)
      }
    } else if (!idmapAttrsHas(res, interned)) {
      res.push(interned)
    }
  }
  return res
}

/**
 * Map and deduplicate `attrs` into `dest` using a per-operation `attrMapper` cache so repeated
 * attribute objects are only hashed once across ranges.
 *
 * @template Attrs
 * @param {IdMap<Attrs>} dest
 * @param {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} attrMapper
 * @param {Array<ContentAttribute<any>>} attrs
 * @return {Array<ContentAttribute<Attrs>>}
 */
const mapAttrsWithCache = (dest, attrMapper, attrs) => {
  const len = attrs.length
  if (len === 0) return []
  /**
   * @type {Array<ContentAttribute<Attrs>>}
   */
  const res = []
  /**
   * @type {Set<ContentAttribute<Attrs>> | null}
   */
  const seen = len > 16 ? new Set() : null
  for (let i = 0; i < len; i++) {
    const attr = attrs[i]
    const interned = map.setIfUndefined(attrMapper, attr, () => _ensureAttrs(dest, [attr])[0])
    if (seen !== null) {
      if (!seen.has(interned)) {
        seen.add(interned)
        res.push(interned)
      }
    } else if (!idmapAttrsHas(res, interned)) {
      res.push(interned)
    }
  }
  return res
}

export const createIdMap = () => new IdMap()

/**
 * Remove all ranges from `exclude` from `ds`. The result is a fresh IdMap containing all ranges from `idSet` that are not
 * in `exclude`.
 *
 * @todo this should be called "excludeIdMap"
 *
 * @template {IdMap<any>} ISet
 * @param {ISet} set
 * @param {IdSet | IdMap<any>} exclude
 * @return {ISet}
 */
export const diffIdMap = (set, exclude) => {
  const diffed = _diffSet(set, exclude)
  /**
   * @type {Map<ContentAttribute<any>, ContentAttribute<any>>}
   */
  const attrMapper = new Map()
  diffed.clients.forEach(ranges => {
    const ids = ranges.getIds()
    for (let i = 0; i < ids.length; i++) {
      const r = ids[i]
      if (r.attrs.length > 0) {
        ids[i] = new AttrRange(r.clock, r.len, mapAttrsWithCache(diffed, attrMapper, r.attrs))
      }
    }
  })
  return diffed
}

export const intersectMaps = _intersectSets

/**
 * Filter attributes in an IdMap based on a predicate function.
 * Returns a new IdMap containing idranges that match the predicate.
 *
 * @template Attrs
 * @param {IdMap<Attrs>} idmap
 * @param {(attr: Array<ContentAttribute<Attrs>>) => boolean} predicate
 * @return {IdMap<Attrs>}
 */
export const filterIdMap = (idmap, predicate) => {
  const filtered = createIdMap()
  idmap.clients.forEach((ranges, client) => {
    /**
     * @type {Array<AttrRange<Attrs>>}
     */
    const attrRanges = []
    ranges.getIds().forEach((range) => {
      if (predicate(range.attrs)) {
        const mappedAttrs = range.attrs.length > 0 ? _ensureAttrs(filtered, range.attrs) : []
        attrRanges.push(new AttrRange(range.clock, range.len, mappedAttrs))
      }
    })
    if (attrRanges.length > 0) {
      filtered.clients.set(client, new AttrRanges(attrRanges))
    }
  })
  return filtered
}

/**
 * Schema of an {@link IdSet}.
 *
 * Nominal: `check` is a single identity compare against the globally interned `y:idSet` tag, so it
 * stays sound across duplicate yjs installations (unlike `instanceof`) - the same reason
 * {@link $renderer} uses `$type`.
 */
export const $idSet = IdSet.prototype.$type = s.$type('y:idSet', IdSet)

/**
 * Schema of an {@link IdMap} with any mapped-value type. This is where the nominal `y:idMap` tag
 * lives - {@link $idMap} builds on it. Mirrors lib0's `$deltaAny` / `$delta` split.
 */
export const $idMapAny = /** @type {s.Schema<IdMap<any>>} */ (IdMap.prototype.$type = s.$type('y:idMap', IdMap))

/**
 * Schema of an {@link IdMap} whose mapped values ({@link ContentAttribute#val}) all match `$attrs`.
 *
 * True iff the value carries the nominal `y:idMap` tag **and** every attribute reachable through
 * `clients` satisfies `$attrs`. Those ranges are the authoritative content - exactly what
 * {@link writeIdMap} serializes. An empty map holds no values, so it satisfies every `$attrs`.
 *
 * This deliberately ignores `attrs` / `attrsH`: that pair is a hash-interning cache for `===`
 * comparison (see `_ensureAttrs`), and it drifts from the ranges in *both* directions today -
 * {@link diffIdMap} aliases a stale index onto an emptied result, while {@link intersectMaps} and
 * {@link insertIntoIdMap} never rebuild it, so most real maps carry an empty index while holding
 * values. An index-based check would therefore validate nothing for the common case.
 *
 * Like every container schema this is a *snapshot*: an `IdMap` is mutable, so a later `add()` can
 * invalidate a previously-passing check.
 *
 * Allocates a fresh schema per call - hoist it rather than calling it in a hot loop. For a cheap
 * nominal gate use {@link $idMapAny} (one identity compare).
 *
 * @template Attrs
 * @param {s.Schema<Attrs>} $attrs - schema of the mapped values
 * @return {s.Schema<IdMap<Attrs>>}
 */
export const $idMap = $attrs => s.$custom(o => {
  if (!$idMapAny.check(o)) return false
  for (const ranges of o.clients.values()) {
    if (!ranges.everyAttr(attr => $attrs.check(attr.val))) return false
  }
  return true
})
