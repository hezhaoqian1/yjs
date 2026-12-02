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
import { UpdateEncoderV2, IdSetEncoderV2, writeVarUintFast, writeFastVarString, writeFastAny } from './UpdateEncoder.js'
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

/**
 * Sift down a flat `(clock, len)` pair at `root` within max-heap `[base .. base + size - 1]`.
 *
 * @param {Array<number>} arr
 * @param {number} base
 * @param {number} root
 * @param {number} size
 */
const siftDownFlatPair = (arr, base, root, size) => {
  const rootC = arr[(base + root) * 2]
  const rootL = arr[(base + root) * 2 + 1]
  while (true) {
    let child = (root << 1) + 1
    if (child >= size) break
    let child2 = (base + child) * 2
    if (child + 1 < size && arr[child2 + 2] > arr[child2]) {
      child++
      child2 += 2
    }
    if (arr[child2] <= rootC) break
    const root2 = (base + root) * 2
    arr[root2] = arr[child2]
    arr[root2 + 1] = arr[child2 + 1]
    root = child
  }
  const final2 = (base + root) * 2
  arr[final2] = rootC
  arr[final2 + 1] = rootL
}

/**
 * In-place heapsort fallback on flat `(clock, len)` pairs `[lo .. hi]` guaranteeing O(N log N)
 * worst-case time even on adversarial pivot patterns.
 *
 * @param {Array<number>} arr
 * @param {number} lo
 * @param {number} hi
 */
const heapsortFlatPairs = (arr, lo, hi) => {
  const size = hi - lo + 1
  for (let i = (size >>> 1) - 1; i >= 0; i--) {
    siftDownFlatPair(arr, lo, i, size)
  }
  for (let end = size - 1; end > 0; end--) {
    const lo2 = lo * 2
    const end2 = (lo + end) * 2
    const tc = arr[lo2]
    const tl = arr[lo2 + 1]
    arr[lo2] = arr[end2]
    arr[lo2 + 1] = arr[end2 + 1]
    arr[end2] = tc
    arr[end2 + 1] = tl
    siftDownFlatPair(arr, lo, 0, end)
  }
}

/**
 * In-place introsort (median-of-3 Hoare quicksort + insertion sort `<= 16` + heapsort depth guard)
 * on flat `[clock0, len0, clock1, len1, ...]` pairs. Eliminates per-range `IdRange` allocations
 * and JS comparator callbacks on large unsorted `IdSet#add` storms.
 *
 * @param {Array<number>} arr
 * @param {number} nPairs
 */
const sortFlatIdPairs = (arr, nPairs) => {
  if (nPairs <= 1) return
  /** @type {Array<number>} */
  const stack = []
  let lo = 0
  let hi = nPairs - 1
  let depth = 2 * (31 - Math.clz32(nPairs))
  while (true) {
    while (hi - lo > 16) {
      if (depth === 0) {
        heapsortFlatPairs(arr, lo, hi)
        lo = hi
        break
      }
      depth--
      const mid = (lo + hi) >>> 1
      const cLo = arr[lo * 2]
      const cMid = arr[mid * 2]
      const cHi = arr[hi * 2]
      const pivot = cLo < cMid
        ? (cMid < cHi ? cMid : (cLo < cHi ? cHi : cLo))
        : (cLo < cHi ? cLo : (cMid < cHi ? cHi : cMid))
      let i = lo - 1
      let j = hi + 1
      while (true) {
        do { i++ } while (arr[i * 2] < pivot)
        do { j-- } while (arr[j * 2] > pivot)
        if (i >= j) break
        const i2 = i * 2
        const j2 = j * 2
        const tc = arr[i2]
        const tl = arr[i2 + 1]
        arr[i2] = arr[j2]
        arr[i2 + 1] = arr[j2 + 1]
        arr[j2] = tc
        arr[j2 + 1] = tl
      }
      // Push larger partition onto explicit stack, iterate on smaller (bounded O(log N) stack)
      if (j - lo < hi - (j + 1)) {
        stack.push(j + 1, hi, depth)
        hi = j
      } else {
        stack.push(lo, j, depth)
        lo = j + 1
      }
    }
    // Insertion sort on small slice [lo .. hi]
    for (let i = lo + 1; i <= hi; i++) {
      const c = arr[i * 2]
      const l = arr[i * 2 + 1]
      let j = i - 1
      while (j >= lo && arr[j * 2] > c) {
        const j2 = j * 2
        arr[j2 + 2] = arr[j2]
        arr[j2 + 3] = arr[j2 + 1]
        j--
      }
      const dst2 = (j + 1) * 2
      arr[dst2] = c
      arr[dst2 + 1] = l
    }
    if (stack.length === 0) break
    depth = /** @type {number} */ (stack.pop())
    hi = /** @type {number} */ (stack.pop())
    lo = /** @type {number} */ (stack.pop())
  }
}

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
     * Lazy flat `[clock0, len0, ...]` spill buffer used only when unsorted pure `IdRanges#add`
     * storms exceed 16 unmerged ranges, avoiding hundreds of thousands of throwaway `IdRange`
     * allocations before `getIds()` collapses them.
     * @type {Array<number> | null}
     */
    this._pending = null
    /**
     * @private
     */
    this._ids = ids
  }

  /**
   * Flush `this._pending` flat `[clock, len, ...]` pairs together with any existing `this._ids`
   * into sorted, maximally merged minimal `IdRange` objects.
   */
  _flushPending () {
    const pending = /** @type {Array<number>} */ (this._pending)
    this._pending = null
    const ids = this._ids
    const oldLen = ids.length
    const nPending = pending.length >>> 1
    // Fast path: when existing `this._ids` is already strictly sorted and larger than the pending
    // spill, sort only `pending` (O(P log P)) and 2-way merge via `mergeTwoSortedIdRanges`
    // (O(oldLen + P)), reusing immutable existing `IdRange` objects without re-sorting `ids`.
    if (oldLen >= 16 && nPending > 0 && nPending < oldLen) {
      let idsStrictlySorted = ids[0].len > 0
      if (idsStrictlySorted) {
        let prevEnd = ids[0].clock + ids[0].len
        for (let i = 1; i < oldLen; i++) {
          const r = ids[i]
          if (r.len <= 0 || r.clock <= prevEnd) {
            idsStrictlySorted = false
            break
          }
          prevEnd = r.clock + r.len
        }
      }
      if (idsStrictlySorted) {
        if (nPending > 1) {
          sortFlatIdPairs(pending, nPending)
        }
        /** @type {Array<IdRange>} */
        const pendingRanges = []
        let curClock = pending[0]
        let curLen = pending[1]
        for (let i = 1; i < nPending; i++) {
          const c = pending[i * 2]
          const l = pending[i * 2 + 1]
          if (curClock + curLen >= c) {
            const r = c + l - curClock
            if (curLen < r) {
              curLen = r
            }
          } else if (curLen <= 0) {
            curClock = c
            curLen = l
          } else {
            pendingRanges.push(new IdRange(curClock, curLen))
            curClock = c
            curLen = l
          }
        }
        if (curLen > 0) {
          pendingRanges.push(new IdRange(curClock, curLen))
        }
        this._ids = mergeTwoSortedIdRanges(ids, pendingRanges, true)
        this.sorted = true
        this._lastIsUsed = true
        return
      }
    }
    for (let i = 0; i < oldLen; i++) {
      const r = ids[i]
      pending.push(r.clock, r.len)
    }
    ids.length = 0
    const nPairs = pending.length >>> 1
    if (nPairs > 1) {
      sortFlatIdPairs(pending, nPairs)
    }
    if (nPairs > 0) {
      let curClock = pending[0]
      let curLen = pending[1]
      for (let i = 1; i < nPairs; i++) {
        const c = pending[i * 2]
        const l = pending[i * 2 + 1]
        if (curClock + curLen >= c) {
          const r = c + l - curClock
          if (curLen < r) {
            curLen = r
          }
        } else if (curLen === 0) {
          curClock = c
          curLen = l
        } else {
          ids.push(new IdRange(curClock, curLen))
          curClock = c
          curLen = l
        }
      }
      if (curLen !== 0) {
        ids.push(new IdRange(curClock, curLen))
      }
    }
    this.sorted = true
    this._lastIsUsed = true
  }

  /**
   * Internal helper for `readIdSetInto`: true when galloping subsumption against sorted `getIds()`
   * is amortized linear and avoids overhead on tiny 1-few-range streaming updates.
   *
   * @param {number} incomingCount
   * @return {boolean}
   */
  _canScanSubsumption (incomingCount) {
    return !this._hasAttrs && incomingCount >= 16 && this._ids.length >= 16 && (this._pending === null || incomingCount >= (this._ids.length >>> 2))
  }

  /**
   * Internal helper for `readIdSetInto`: 2-way merge strictly sorted, non-overlapping, non-adjacent
   * positive-length `newRanges` into this already-sorted pure `IdRanges`.
   *
   * @param {Array<IdRange>} newRanges
   */
  _mergePureSorted (newRanges) {
    this._ids = mergeTwoSortedIdRanges(this._ids, newRanges, true)
    this.sorted = true
    this._lastIsUsed = true
  }

  copy () {
    const cpy = new IdRanges(this._ids.slice())
    cpy.sorted = this.sorted
    this._lastIsUsed = true
    cpy._lastIsUsed = true
    cpy._hasAttrs = this._hasAttrs
    cpy._pending = this._pending !== null ? this._pending.slice() : null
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
    const pending = this._pending
    if (pending !== null) {
      const pLen = pending.length
      if (pLen >= 2) {
        const lastC = pending[pLen - 2]
        const lastL = pending[pLen - 1]
        if (lastC + lastL === clock) {
          pending[pLen - 1] = lastL + length
          return
        }
        if (length > 0 && clock + length === lastC) {
          pending[pLen - 2] = clock
          pending[pLen - 1] = lastL + length
          return
        }
      }
      pending.push(clock, length)
      return
    }
    const ids = this._ids
    const len = ids.length
    if (len === 0) {
      ids.push(new IdRange(clock, length))
      this.sorted = length > 0
      this._lastIsUsed = false
      return
    }
    const last = ids[len - 1]
    if (last.clock + last.len === clock) {
      if (this._lastIsUsed) {
        ids[len - 1] = new IdRange(last.clock, last.len + length)
        this._lastIsUsed = false
      } else {
        last.len += length
      }
      if (length <= 0) {
        this.sorted = false
      }
    } else if (!this._lastIsUsed && length > 0 && clock + length === last.clock) {
      last.clock = clock
      last.len += length
      this.sorted = false
    } else {
      if (!(this.sorted && last.clock + last.len < clock && length > 0)) {
        this.sorted = false
      }
      if (!this.sorted && len >= 16) {
        this._pending = [clock, length]
      } else {
        ids.push(new IdRange(clock, length))
        this._lastIsUsed = false
      }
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
    if (this._pending !== null) {
      this._flushPending()
    }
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
    if (this._pending !== null) {
      this._flushPending()
    }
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
    if (this._pending !== null) {
      const pending = this._pending
      for (let i = 0; i < srcLen; i++) {
        const r = srcIds[i]
        pending.push(r.clock, r.len)
      }
      return
    }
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
    if (this._pending !== null) {
      this._flushPending()
      return this._ids
    }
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
 * @param {Array<{ clock: number, len: number }>} dis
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
 * Collapse a single sorted range array (which may contain `AttrRange`s with adjacent clocks)
 * into a fresh, maximally merged array of pure `IdRange` instances.
 *
 * @param {Array<IdRange>} src
 * @return {Array<IdRange>}
 */
const collapseToPureIdRanges = src => {
  const n = src.length
  /** @type {Array<IdRange>} */
  const out = []
  let hasCur = false
  let curClock = 0
  let curEnd = 0
  for (let i = 0; i < n; i++) {
    const r = src[i]
    if (r.len <= 0) continue
    const c = r.clock
    const e = c + r.len
    if (!hasCur) {
      curClock = c
      curEnd = e
      hasCur = true
    } else if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(new IdRange(curClock, curEnd - curClock))
      curClock = c
      curEnd = e
    }
  }
  if (hasCur) {
    out.push(new IdRange(curClock, curEnd - curClock))
  }
  return out
}

/**
 * Linear O(|a| + |b|) 2-way merge of two sorted range lists into strictly sorted, maximally
 * merged pure `IdRange`s, reusing immutable input `IdRange` instances whenever unmerged.
 *
 * @param {Array<IdRange>} a
 * @param {Array<IdRange>} b
 * @param {boolean} bothPure
 * @return {Array<IdRange>}
 */
const mergeTwoSortedIdRanges = (a, b, bothPure) => {
  const aLen = a.length
  const bLen = b.length
  if (aLen === 0) return bothPure ? (bLen === 1 ? [b[0]] : b.slice()) : collapseToPureIdRanges(b)
  if (bLen === 0) return bothPure ? (aLen === 1 ? [a[0]] : a.slice()) : collapseToPureIdRanges(a)
  if (bothPure) {
    const aLast = a[aLen - 1]
    if (aLast.clock + aLast.len < b[0].clock) {
      return a.concat(b)
    }
    const bLast = b[bLen - 1]
    if (bLast.clock + bLast.len < a[0].clock) {
      return b.concat(a)
    }
  }
  /** @type {Array<IdRange>} */
  const out = []
  let ia = 0
  let ib = 0
  let hasCur = false
  let curClock = 0
  let curEnd = 0
  /** @type {IdRange | null} */
  let curOrig = null
  while (ia < aLen || ib < bLen) {
    /** @type {IdRange} */
    let next
    if (ia < aLen && (ib >= bLen || a[ia].clock <= b[ib].clock)) {
      next = a[ia++]
    } else {
      next = b[ib++]
    }
    if (next.len <= 0) continue
    const c = next.clock
    const e = c + next.len
    if (!hasCur) {
      curClock = c
      curEnd = e
      curOrig = next
      hasCur = true
    } else if (c <= curEnd) {
      if (e > curEnd) {
        curEnd = e
        curOrig = null
      }
    } else {
      out.push((curOrig !== null && curOrig.constructor === IdRange) ? curOrig : new IdRange(curClock, curEnd - curClock))
      curClock = c
      curEnd = e
      curOrig = next
    }
  }
  if (hasCur) {
    out.push((curOrig !== null && curOrig.constructor === IdRange) ? curOrig : new IdRange(curClock, curEnd - curClock))
  }
  return out
}

/**
 * Merge two sorted `Array<IdRange>` lists into a flat `[clock0, end0, clock1, end1, ...]`
 * numeric array (zero intermediate `IdRange` object allocations).
 *
 * @param {Array<IdRange>} a
 * @param {Array<IdRange>} b
 * @return {Array<number>}
 */
const mergeTwoRangesToFlat = (a, b) => {
  const aLen = a.length
  const bLen = b.length
  /** @type {Array<number>} */
  const out = []
  let ia = 0
  let ib = 0
  let hasCur = false
  let curClock = 0
  let curEnd = 0
  while (ia < aLen || ib < bLen) {
    const next = (ia < aLen && (ib >= bLen || a[ia].clock <= b[ib].clock)) ? a[ia++] : b[ib++]
    if (next.len <= 0) continue
    const c = next.clock
    const e = c + next.len
    if (!hasCur) {
      curClock = c
      curEnd = e
      hasCur = true
    } else if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(curClock, curEnd)
      curClock = c
      curEnd = e
    }
  }
  if (hasCur) {
    out.push(curClock, curEnd)
  }
  return out
}

/**
 * Convert a single sorted `Array<IdRange>` into flat merged `[clock, end, ...]` pairs.
 *
 * @param {Array<IdRange>} src
 * @return {Array<number>}
 */
const rangesToFlat = src => {
  const n = src.length
  /** @type {Array<number>} */
  const out = []
  let hasCur = false
  let curClock = 0
  let curEnd = 0
  for (let i = 0; i < n; i++) {
    const r = src[i]
    if (r.len <= 0) continue
    const c = r.clock
    const e = c + r.len
    if (!hasCur) {
      curClock = c
      curEnd = e
      hasCur = true
    } else if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(curClock, curEnd)
      curClock = c
      curEnd = e
    }
  }
  if (hasCur) {
    out.push(curClock, curEnd)
  }
  return out
}

/**
 * Merge two flat sorted `[clock, end, ...]` numeric arrays into a flat merged array.
 *
 * @param {Array<number>} a
 * @param {Array<number>} b
 * @return {Array<number>}
 */
const mergeTwoFlatToFlat = (a, b) => {
  const aLen = a.length
  const bLen = b.length
  if (aLen === 0) return b
  if (bLen === 0) return a
  if (a[aLen - 1] < b[0]) {
    return a.concat(b)
  }
  if (b[bLen - 1] < a[0]) {
    return b.concat(a)
  }
  /** @type {Array<number>} */
  const out = []
  let ia = 0
  let ib = 0
  let curClock
  let curEnd
  if (a[0] <= b[0]) {
    curClock = a[0]
    curEnd = a[1]
    ia = 2
  } else {
    curClock = b[0]
    curEnd = b[1]
    ib = 2
  }
  while (ia < aLen && ib < bLen) {
    let c
    let e
    if (a[ia] <= b[ib]) {
      c = a[ia]
      e = a[ia + 1]
      ia += 2
    } else {
      c = b[ib]
      e = b[ib + 1]
      ib += 2
    }
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(curClock, curEnd)
      curClock = c
      curEnd = e
    }
  }
  while (ia < aLen) {
    const c = a[ia]
    const e = a[ia + 1]
    ia += 2
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(curClock, curEnd)
      curClock = c
      curEnd = e
    }
  }
  while (ib < bLen) {
    const c = b[ib]
    const e = b[ib + 1]
    ib += 2
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(curClock, curEnd)
      curClock = c
      curEnd = e
    }
  }
  out.push(curClock, curEnd)
  return out
}

/**
 * Final tournament round: merge two flat sorted `[clock, end, ...]` arrays directly into
 * minimal `IdRange` objects.
 *
 * @param {Array<number>} a
 * @param {Array<number>} b
 * @return {Array<IdRange>}
 */
const mergeTwoFlatToRanges = (a, b) => {
  const aLen = a.length
  const bLen = b.length
  /** @type {Array<IdRange>} */
  const out = []
  if (aLen === 0) {
    for (let i = 0; i < bLen; i += 2) out.push(new IdRange(b[i], b[i + 1] - b[i]))
    return out
  }
  if (bLen === 0) {
    for (let i = 0; i < aLen; i += 2) out.push(new IdRange(a[i], a[i + 1] - a[i]))
    return out
  }
  let ia = 0
  let ib = 0
  let curClock
  let curEnd
  if (a[0] <= b[0]) {
    curClock = a[0]
    curEnd = a[1]
    ia = 2
  } else {
    curClock = b[0]
    curEnd = b[1]
    ib = 2
  }
  while (ia < aLen && ib < bLen) {
    let c
    let e
    if (a[ia] <= b[ib]) {
      c = a[ia]
      e = a[ia + 1]
      ia += 2
    } else {
      c = b[ib]
      e = b[ib + 1]
      ib += 2
    }
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(new IdRange(curClock, curEnd - curClock))
      curClock = c
      curEnd = e
    }
  }
  while (ia < aLen) {
    const c = a[ia]
    const e = a[ia + 1]
    ia += 2
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(new IdRange(curClock, curEnd - curClock))
      curClock = c
      curEnd = e
    }
  }
  while (ib < bLen) {
    const c = b[ib]
    const e = b[ib + 1]
    ib += 2
    if (c <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      out.push(new IdRange(curClock, curEnd - curClock))
      curClock = c
      curEnd = e
    }
  }
  out.push(new IdRange(curClock, curEnd - curClock))
  return out
}

/**
 * Bottom-up pairwise 2-way tournament merge over `K >= 3` already-sorted range lists using
 * flat `[clock, end, ...]` numeric arrays for all intermediate rounds (zero intermediate
 * `IdRange` allocations), materializing minimal pure `IdRange`s only on the final round.
 *
 * @param {Array<Array<IdRange>>} lists
 * @return {Array<IdRange>}
 */
const mergeKWaySortedIdRanges = lists => {
  const len0 = lists.length
  const flatLen = (len0 + 1) >>> 1
  /** @type {Array<Array<number>>} */
  let cur = new Array(flatLen)
  let outIdx = 0
  for (let i = 0; i < len0; i += 2) {
    if (i + 1 < len0) {
      cur[outIdx++] = mergeTwoRangesToFlat(lists[i], lists[i + 1])
    } else {
      cur[outIdx++] = rangesToFlat(lists[i])
    }
  }
  let len = flatLen
  while (len > 2) {
    const nextLen = (len + 1) >>> 1
    /** @type {Array<Array<number>>} */
    const next = new Array(nextLen)
    let ni = 0
    for (let i = 0; i < len; i += 2) {
      if (i + 1 < len) {
        next[ni++] = mergeTwoFlatToFlat(cur[i], cur[i + 1])
      } else {
        next[ni++] = cur[i]
      }
    }
    cur = next
    len = nextLen
  }
  return mergeTwoFlatToRanges(cur[0], cur[1])
}

/**
 * @param {Array<IdSet>} idSets
 * @return {IdSet} A fresh IdSet
 */
export const mergeIdSets = idSets => {
  const merged = new IdSet()
  const nSets = idSets.length
  if (nSets === 0) return merged
  if (nSets === 1) {
    for (const [client, rangesLeft] of idSets[0].clients) {
      const srcIds = rangesLeft.getIds()
      const isPure = rangesLeft instanceof IdRanges && !rangesLeft._hasAttrs
      const out = isPure
        ? (srcIds.length === 1 ? [srcIds[0]] : srcIds.slice())
        : collapseToPureIdRanges(srcIds)
      const mergedRanges = new IdRanges(out)
      mergedRanges.sorted = true
      mergedRanges._lastIsUsed = true
      merged.clients.set(client, mergedRanges)
    }
    return merged
  }
  /** @type {Map<number, Array<IdRange>>} */
  const firstByClient = new Map()
  /** @type {Map<number, boolean>} */
  const firstPureByClient = new Map()
  /** @type {Map<number, Array<Array<IdRange>>> | null} */
  let multiByClient = null
  for (let dssI = 0; dssI < nSets; dssI++) {
    const clients = idSets[dssI].clients
    if (clients.size === 0) continue
    for (const [client, rangesLeft] of clients) {
      const srcIds = rangesLeft.getIds()
      const isPure = rangesLeft instanceof IdRanges && !rangesLeft._hasAttrs
      const first = firstByClient.get(client)
      if (first === undefined) {
        firstByClient.set(client, srcIds)
        firstPureByClient.set(client, isPure)
      } else {
        if (multiByClient === null) {
          multiByClient = new Map()
        }
        let arr = multiByClient.get(client)
        if (arr === undefined) {
          arr = [first, srcIds]
          multiByClient.set(client, arr)
        } else {
          arr.push(srcIds)
        }
        if (!isPure) {
          firstPureByClient.set(client, false)
        }
      }
    }
  }
  for (const [client, first] of firstByClient) {
    const multi = multiByClient !== null ? multiByClient.get(client) : undefined
    /** @type {Array<IdRange>} */
    let out
    if (multi === undefined) {
      const isPure = firstPureByClient.get(client) === true
      out = isPure
        ? (first.length === 1 ? [first[0]] : first.slice())
        : collapseToPureIdRanges(first)
    } else if (multi.length === 2) {
      out = mergeTwoSortedIdRanges(multi[0], multi[1], firstPureByClient.get(client) === true)
    } else {
      out = mergeKWaySortedIdRanges(multi)
    }
    const mergedRanges = new IdRanges(out)
    mergedRanges.sorted = true
    mergedRanges._lastIsUsed = true
    merged.clients.set(client, mergedRanges)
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
 * Return true iff `raw` and `mapped` have identical length and element-by-element `===` identity.
 * When true, an immutable `AttrRange` from a source map already carries canonical attributes for
 * the destination map and can be reused without allocating a duplicate `AttrRange`.
 *
 * @param {Array<ContentAttribute<any>>} raw
 * @param {Array<ContentAttribute<any>>} mapped
 * @return {boolean}
 */
const sameAttrElements = (raw, mapped) => {
  const len = raw.length
  if (len !== mapped.length) return false
  if (len === 0) return true
  if (len === 1) return raw[0] === mapped[0]
  if (len === 2) return raw[0] === mapped[0] && raw[1] === mapped[1]
  for (let i = 0; i < len; i++) {
    if (raw[i] !== mapped[i]) return false
  }
  return true
}

/**
 * Append `[clock, len, attrs]` to sorted `res`, coalescing with the trailing range when contiguous
 * with equal attributes; otherwise reuse immutable `orig` when non-null.
 *
 * @template Attrs
 * @param {Array<AttrRange<Attrs>>} res
 * @param {number} clock
 * @param {number} len
 * @param {Array<ContentAttribute<Attrs>>} attrs
 * @param {AttrRange<Attrs> | null} orig
 */
const pushAttrSegOrReuse = (res, clock, len, attrs, orig) => {
  const rLen = res.length
  if (rLen > 0) {
    const last = res[rLen - 1]
    if (last.clock + last.len === clock && idmapAttrsEqual(last.attrs, attrs)) {
      res[rLen - 1] = new AttrRange(last.clock, last.len + len, last.attrs)
      return
    }
  }
  res.push(orig !== null ? orig : new AttrRange(clock, len, attrs))
}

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
    for (const [client, srcRanges] of src.clients) {
      const targetRanges = /** @type {AttrRanges<any> | IdRanges | undefined} */ (/** @type {unknown} */ (dest.clients.get(client)))
      if (targetRanges != null) {
        const srcIds = srcRanges.getIds()
        if (targetRanges instanceof IdRanges) {
          array.appendTo(targetRanges.getIds(), srcIds)
          targetRanges.sorted = false
        } else {
          const targetIds = targetRanges.getIds()
          const sLen = srcIds.length
          if (sLen > 0) {
            const tLen = targetIds.length
            const keepSorted = tLen === 0 || srcIds[0].clock >= targetIds[tLen - 1].clock + targetIds[tLen - 1].len
            if (keepSorted) {
              for (let i = 0; i < sLen; i++) {
                const r = srcIds[i]
                if (r.len > 0) pushAttrSeg(targetIds, r.clock, r.len, EMPTY_ATTRS)
              }
            } else {
              for (let i = 0; i < sLen; i++) {
                const r = srcIds[i]
                targetIds.push(new AttrRange(r.clock, r.len, EMPTY_ATTRS))
              }
              targetRanges.sorted = false
            }
          }
        }
      } else {
        // order first
        srcRanges.getIds()
        dest.clients.set(client, /** @type {any} */ (srcRanges.copy()))
      }
    }
    return
  }
  /**
   * @type {Map<ContentAttribute<any>, ContentAttribute<any>>}
   */
  const attrMapper = new Map()
  /**
   * @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>>}
   */
  const singleAttrArrCache = new Map()
  /** @type {ContentAttribute<any> | null} */
  let lastSingleRaw = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastSingleArr = null
  let lastSingleSame = false
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastSrcAttrs = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastMappedAttrs = null
  let lastSrcSame = false
  for (const [client, srcRanges] of src.clients) {
    const srcIds = srcRanges.getIds()
    const sLen = srcIds.length
    const _srcRanges = /** @type {AttrRanges<any> | IdRanges} */ (/** @type {unknown} */ (srcRanges))
    const srcIsAttrRanges = !(_srcRanges instanceof IdRanges)
    const srcHasAttrs = srcIsAttrRanges || _srcRanges._hasAttrs
    const targetRanges = /** @type {AttrRanges<any> | IdRanges | undefined} */ (/** @type {unknown} */ (dest.clients.get(client)))
    if (targetRanges == null) {
      /** @type {Array<AttrRange<any>>} */
      const mapped = []
      for (let i = 0; i < sLen; i++) {
        const r = srcIds[i]
        if (r.len <= 0) continue
        /** @type {Array<ContentAttribute<any>>} */
        let mAttrs
        let canReuse = false
        if (!srcHasAttrs) {
          mAttrs = EMPTY_ATTRS
        } else {
          const rAttrs = r.attrs
          const aLen = rAttrs.length
          if (aLen === 0) {
            mAttrs = EMPTY_ATTRS
            canReuse = srcIsAttrRanges
          } else if (aLen === 1) {
            const raw0 = rAttrs[0]
            if (raw0 === lastSingleRaw && lastSingleArr !== null) {
              mAttrs = lastSingleArr
              canReuse = srcIsAttrRanges && lastSingleSame
            } else {
              mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
              lastSingleRaw = raw0
              lastSingleArr = mAttrs
              lastSingleSame = mAttrs[0] === raw0
              canReuse = srcIsAttrRanges && lastSingleSame
            }
          } else if (rAttrs === lastSrcAttrs && lastMappedAttrs !== null) {
            mAttrs = lastMappedAttrs
            canReuse = srcIsAttrRanges && lastSrcSame
          } else {
            mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
            lastSrcAttrs = rAttrs
            lastMappedAttrs = mAttrs
            lastSrcSame = sameAttrElements(rAttrs, mAttrs)
            canReuse = srcIsAttrRanges && lastSrcSame
          }
        }
        pushAttrSegOrReuse(mapped, r.clock, r.len, mAttrs, canReuse ? /** @type {AttrRange<any>} */ (r) : null)
      }
      const ar = new AttrRanges(mapped)
      ar.sorted = true
      dest.clients.set(client, ar)
    } else if (targetRanges instanceof IdRanges) {
      /** @type {Array<AttrRange<any>>} */
      const mapped = []
      for (let i = 0; i < sLen; i++) {
        const r = srcIds[i]
        if (r.len <= 0) continue
        /** @type {Array<ContentAttribute<any>>} */
        let mAttrs
        let canReuse = false
        if (!srcHasAttrs) {
          mAttrs = EMPTY_ATTRS
        } else {
          const rAttrs = r.attrs
          const aLen = rAttrs.length
          if (aLen === 0) {
            mAttrs = EMPTY_ATTRS
            canReuse = srcIsAttrRanges
          } else if (aLen === 1) {
            const raw0 = rAttrs[0]
            if (raw0 === lastSingleRaw && lastSingleArr !== null) {
              mAttrs = lastSingleArr
              canReuse = srcIsAttrRanges && lastSingleSame
            } else {
              mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
              lastSingleRaw = raw0
              lastSingleArr = mAttrs
              lastSingleSame = mAttrs[0] === raw0
              canReuse = srcIsAttrRanges && lastSingleSame
            }
          } else if (rAttrs === lastSrcAttrs && lastMappedAttrs !== null) {
            mAttrs = lastMappedAttrs
            canReuse = srcIsAttrRanges && lastSrcSame
          } else {
            mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
            lastSrcAttrs = rAttrs
            lastMappedAttrs = mAttrs
            lastSrcSame = sameAttrElements(rAttrs, mAttrs)
            canReuse = srcIsAttrRanges && lastSrcSame
          }
        }
        mapped.push(canReuse ? /** @type {AttrRange<any>} */ (r) : new AttrRange(r.clock, r.len, mAttrs))
      }
      targetRanges.appendAttrRanges(mapped)
    } else if (sLen > 0) {
      const targetIds = targetRanges.getIds()
      const tLen = targetIds.length
      const keepSorted = tLen === 0 || srcIds[0].clock >= targetIds[tLen - 1].clock + targetIds[tLen - 1].len
      for (let i = 0; i < sLen; i++) {
        const r = srcIds[i]
        if (r.len <= 0) continue
        /** @type {Array<ContentAttribute<any>>} */
        let mAttrs
        let canReuse = false
        if (!srcHasAttrs) {
          mAttrs = EMPTY_ATTRS
        } else {
          const rAttrs = r.attrs
          const aLen = rAttrs.length
          if (aLen === 0) {
            mAttrs = EMPTY_ATTRS
            canReuse = srcIsAttrRanges
          } else if (aLen === 1) {
            const raw0 = rAttrs[0]
            if (raw0 === lastSingleRaw && lastSingleArr !== null) {
              mAttrs = lastSingleArr
              canReuse = srcIsAttrRanges && lastSingleSame
            } else {
              mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
              lastSingleRaw = raw0
              lastSingleArr = mAttrs
              lastSingleSame = mAttrs[0] === raw0
              canReuse = srcIsAttrRanges && lastSingleSame
            }
          } else if (rAttrs === lastSrcAttrs && lastMappedAttrs !== null) {
            mAttrs = lastMappedAttrs
            canReuse = srcIsAttrRanges && lastSrcSame
          } else {
            mAttrs = resolveMappedAttrs(dest, attrMapper, singleAttrArrCache, rAttrs)
            lastSrcAttrs = rAttrs
            lastMappedAttrs = mAttrs
            lastSrcSame = sameAttrElements(rAttrs, mAttrs)
            canReuse = srcIsAttrRanges && lastSrcSame
          }
        }
        if (keepSorted) {
          pushAttrSegOrReuse(targetIds, r.clock, r.len, mAttrs, canReuse ? /** @type {AttrRange<any>} */ (r) : null)
        } else {
          targetIds.push(canReuse ? /** @type {AttrRange<any>} */ (r) : new AttrRange(r.clock, r.len, mAttrs))
        }
      }
      if (!keepSorted) {
        targetRanges.sorted = false
      }
    }
  }
}

/**
 * Subtract sorted non-overlapping `excludedRanges` from sorted non-overlapping pure `IdRange`
 * array `setRanges`. Returns a freshly-allocated strictly sorted, maximally merged `Array<IdRange>`.
 *
 * @param {Array<IdRange>} setRanges
 * @param {Array<IdRange | AttrRange<any>>} excludedRanges
 * @return {Array<IdRange>}
 */
const diffSortedIdRanges = (setRanges, excludedRanges) => {
  const setLen = setRanges.length
  const exLen = excludedRanges.length
  if (setLen === 0) return []
  if (exLen === 0) return setRanges.slice()
  /** @type {Array<IdRange>} */
  const resRanges = []
  let i = 0
  let j = 0
  const firstR = setRanges[0]
  /** @type {IdRange | null} */
  let orig = firstR
  let currClock = firstR.clock
  let currLen = firstR.len
  while (i < setLen && j < exLen) {
    const e = excludedRanges[j]
    const eLen = e.len
    if (eLen <= 0) {
      j++
      continue
    }
    const eClock = e.clock
    const eEnd = eClock + eLen
    const currEnd = currClock + currLen
    if (currEnd <= eClock) {
      if (currLen > 0) {
        resRanges.push(orig !== null ? orig : new IdRange(currClock, currLen))
      }
      i++
      if (i < setLen) {
        orig = setRanges[i]
        currClock = orig.clock
        currLen = orig.len
      }
    } else if (eEnd <= currClock) {
      j++
    } else if (eClock <= currClock) {
      const newLen = currEnd - eEnd
      if (newLen > 0) {
        currClock = eEnd
        currLen = newLen
        orig = null
        j++
      } else {
        i++
        if (i < setLen) {
          orig = setRanges[i]
          currClock = orig.clock
          currLen = orig.len
        }
      }
    } else {
      // currClock < eClock: emit left prefix, keep remaining right tail (if any) in scalars
      resRanges.push(new IdRange(currClock, eClock - currClock))
      const remLen = currEnd - eEnd
      if (remLen > 0) {
        currClock = eEnd
        currLen = remLen
        orig = null
        j++
      } else {
        i++
        if (i < setLen) {
          orig = setRanges[i]
          currClock = orig.clock
          currLen = orig.len
        }
      }
    }
  }
  if (i < setLen) {
    if (currLen > 0) {
      resRanges.push(orig !== null ? orig : new IdRange(currClock, currLen))
    }
    i++
    while (i < setLen) {
      resRanges.push(setRanges[i++])
    }
  }
  return resRanges
}

/**
 * Subtract a single interval `[exStart, exEnd)` from sorted non-overlapping pure `IdRange`
 * array `setRanges`. Returns a strictly sorted, maximally merged `Array<IdRange>`.
 *
 * @param {Array<IdRange>} setRanges
 * @param {number} exStart
 * @param {number} exEnd
 * @return {Array<IdRange>}
 */
const diffSortedIdRangesByInterval = (setRanges, exStart, exEnd) => {
  const setLen = setRanges.length
  if (setLen === 0 || exEnd <= exStart) return setRanges.slice()
  const firstR = setRanges[0]
  const lastR = setRanges[setLen - 1]
  if (exEnd <= firstR.clock || exStart >= lastR.clock + lastR.len) {
    return setRanges.slice()
  }
  if (exStart <= firstR.clock && exEnd >= lastR.clock + lastR.len) {
    return []
  }
  /** @type {Array<IdRange>} */
  const res = []
  for (let i = 0; i < setLen; i++) {
    const r = setRanges[i]
    const rClock = r.clock
    const rEnd = rClock + r.len
    if (rEnd <= exStart || rClock >= exEnd) {
      res.push(r)
    } else {
      if (rClock < exStart) {
        res.push(new IdRange(rClock, exStart - rClock))
      }
      if (rEnd > exEnd) {
        res.push(new IdRange(exEnd, rEnd - exEnd))
      }
    }
  }
  return res
}

/**
 * Subtract sorted non-overlapping `excludedRanges` (or `null`) from `IdMap` client ranges
 * `setRanges`, lazily interning surviving attributes into `resMap` via `attrMapper` &
 * `singleAttrArrCache`, coalescing via `pushAttrSegOrReuse` (reusing immutable `AttrRange`
 * instances when untouched and already canonical) so the returned array has `sorted = true`.
 *
 * @template Attrs
 * @param {Array<IdRange | AttrRange<any>>} setRanges
 * @param {boolean} srcIsAttrRanges
 * @param {boolean} srcHasAttrs
 * @param {Array<IdRange | AttrRange<any>> | null} excludedRanges
 * @param {IdMap<Attrs>} resMap
 * @param {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} attrMapper
 * @param {Map<ContentAttribute<Attrs>, Array<ContentAttribute<Attrs>>>} singleAttrArrCache
 * @return {Array<AttrRange<Attrs>>}
 */
const diffAttrRangesMapped = (setRanges, srcIsAttrRanges, srcHasAttrs, excludedRanges, resMap, attrMapper, singleAttrArrCache) => {
  const setLen = setRanges.length
  /** @type {Array<AttrRange<Attrs>>} */
  const resRanges = []
  if (setLen === 0) return resRanges
  /** @type {ContentAttribute<any> | null} */
  let lastSingleRaw = null
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastSingleArr = null
  let lastSingleSame = false
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastSrc = null
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastMapped = null
  let lastSrcSame = false
  /**
   * @param {IdRange | AttrRange<any>} r
   * @param {number} clock
   * @param {number} len
   * @param {boolean} unsplit
   */
  const emitRange = (r, clock, len, unsplit) => {
    /** @type {Array<ContentAttribute<Attrs>>} */
    let mAttrs
    let canReuse = false
    if (!srcHasAttrs) {
      mAttrs = EMPTY_ATTRS
    } else {
      const rAttrs = r.attrs
      const aLen = rAttrs.length
      if (aLen === 0) {
        mAttrs = EMPTY_ATTRS
        canReuse = unsplit && srcIsAttrRanges
      } else if (aLen === 1) {
        const raw0 = rAttrs[0]
        if (raw0 === lastSingleRaw && lastSingleArr !== null) {
          mAttrs = lastSingleArr
          canReuse = unsplit && srcIsAttrRanges && lastSingleSame
        } else {
          mAttrs = resolveMappedAttrs(resMap, attrMapper, singleAttrArrCache, rAttrs)
          lastSingleRaw = raw0
          lastSingleArr = mAttrs
          lastSingleSame = mAttrs[0] === raw0
          canReuse = unsplit && srcIsAttrRanges && lastSingleSame
        }
      } else if (rAttrs === lastSrc && lastMapped !== null) {
        mAttrs = lastMapped
        canReuse = unsplit && srcIsAttrRanges && lastSrcSame
      } else {
        mAttrs = resolveMappedAttrs(resMap, attrMapper, singleAttrArrCache, rAttrs)
        lastSrc = rAttrs
        lastMapped = mAttrs
        lastSrcSame = sameAttrElements(rAttrs, mAttrs)
        canReuse = unsplit && srcIsAttrRanges && lastSrcSame
      }
    }
    pushAttrSegOrReuse(resRanges, clock, len, mAttrs, canReuse ? /** @type {AttrRange<Attrs>} */ (r) : null)
  }
  if (excludedRanges === null || excludedRanges.length === 0) {
    for (let i = 0; i < setLen; i++) {
      const r = setRanges[i]
      if (r.len > 0) emitRange(r, r.clock, r.len, true)
    }
    return resRanges
  }
  const exLen = excludedRanges.length
  let i = 0
  let j = 0
  let currRange = setRanges[0]
  let currClock = currRange.clock
  let currLen = currRange.len
  let currUnsplit = true
  while (i < setLen && j < exLen) {
    const e = excludedRanges[j]
    const eLen = e.len
    if (eLen <= 0) {
      j++
      continue
    }
    const eClock = e.clock
    const eEnd = eClock + eLen
    const currEnd = currClock + currLen
    if (currEnd <= eClock) {
      if (currLen > 0) emitRange(currRange, currClock, currLen, currUnsplit)
      i++
      if (i < setLen) {
        currRange = setRanges[i]
        currClock = currRange.clock
        currLen = currRange.len
        currUnsplit = true
      }
    } else if (eEnd <= currClock) {
      j++
    } else if (eClock <= currClock) {
      const newLen = currEnd - eEnd
      if (newLen > 0) {
        currClock = eEnd
        currLen = newLen
        currUnsplit = false
        j++
      } else {
        i++
        if (i < setLen) {
          currRange = setRanges[i]
          currClock = currRange.clock
          currLen = currRange.len
          currUnsplit = true
        }
      }
    } else {
      emitRange(currRange, currClock, eClock - currClock, false)
      const remLen = currEnd - eEnd
      if (remLen > 0) {
        currClock = eEnd
        currLen = remLen
        currUnsplit = false
        j++
      } else {
        i++
        if (i < setLen) {
          currRange = setRanges[i]
          currClock = currRange.clock
          currLen = currRange.len
          currUnsplit = true
        }
      }
    }
  }
  if (i < setLen) {
    if (currLen > 0) emitRange(currRange, currClock, currLen, currUnsplit)
    i++
    for (; i < setLen; i++) {
      const r = setRanges[i]
      if (r.len > 0) emitRange(r, r.clock, r.len, true)
    }
  }
  return resRanges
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
  const resSet = isSet ? /** @type {IdSet} */ (res) : null
  const resMap = isSet ? null : /** @type {IdMap<any>} */ (res)
  /** @type {Map<ContentAttribute<any>, ContentAttribute<any>> | null} */
  const attrMapper = isSet ? null : new Map()
  /** @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>> | null} */
  const singleAttrArrCache = isSet ? null : new Map()
  for (const [client, _setRanges] of set.clients) {
    const _excludedRanges = exclude.clients.get(client)
    /** @type {Array<IdRange | AttrRange<any>>} */
    const setRanges = _setRanges.getIds()
    const setLen = setRanges.length
    if (setLen === 0) continue
    if (resMap !== null) {
      const srcIsAttrRanges = !(_setRanges instanceof IdRanges)
      const srcHasAttrs = srcIsAttrRanges || _setRanges._hasAttrs
      const excludedRanges = _excludedRanges != null ? _excludedRanges.getIds() : null
      const attrRanges = diffAttrRangesMapped(
        setRanges,
        srcIsAttrRanges,
        srcHasAttrs,
        excludedRanges,
        resMap,
        /** @type {Map<ContentAttribute<any>, ContentAttribute<any>>} */ (attrMapper),
        /** @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>>} */ (singleAttrArrCache)
      )
      if (attrRanges.length > 0) {
        const ar = new AttrRanges(attrRanges)
        ar.sorted = true
        resMap.clients.set(client, ar)
      }
      continue
    }
    const isPureSet = _setRanges instanceof IdRanges && !_setRanges._hasAttrs
    if (_excludedRanges == null) {
      if (resSet !== null) {
        const ranges = new IdRanges(/** @type {Array<IdRange>} */ (setRanges.slice()))
        ranges._lastIsUsed = true
        if (isPureSet) {
          ranges.sorted = true
        }
        resSet.clients.set(client, ranges)
      }
      continue
    }
    const excludedRanges = _excludedRanges.getIds()
    const exLen = excludedRanges.length
    if (isPureSet) {
      const resRanges = diffSortedIdRanges(/** @type {Array<IdRange>} */ (setRanges), excludedRanges)
      if (resRanges.length > 0 && resSet !== null) {
        const ranges = new IdRanges(resRanges)
        ranges.sorted = true
        ranges._lastIsUsed = true
        resSet.clients.set(client, ranges)
      }
    } else {
      /** @type {Array<IdRange | AttrRange<any>>} */
      const resRanges = []
      let i = 0
      let j = 0
      /** @type {IdRange | AttrRange<any> | undefined} */
      let currRange = setRanges[0]
      while (i < setLen && j < exLen && currRange != null) {
        const e = excludedRanges[j]
        if (currRange.clock + currRange.len <= e.clock) {
          if (currRange.len > 0) resRanges.push(currRange)
          currRange = setRanges[++i]
        } else if (e.clock + e.len <= currRange.clock) {
          j++
        } else if (e.clock <= currRange.clock) {
          const newClock = e.clock + e.len
          /** @type {number} */
          const newLen = currRange.clock + currRange.len - newClock
          if (newLen > 0) {
            currRange = currRange.copyWith(newClock, newLen)
            j++
          } else {
            currRange = setRanges[++i]
          }
        } else {
          /** @type {number} */
          const nextLen = e.clock - currRange.clock
          resRanges.push(currRange.copyWith(currRange.clock, nextLen))
          /** @type {number} */
          const remLen = currRange.len - e.len - nextLen
          if (remLen > 0) {
            currRange = currRange.copyWith(currRange.clock + e.len + nextLen, remLen)
            j++
          } else {
            currRange = setRanges[++i]
          }
        }
      }
      if (currRange != null) {
        resRanges.push(currRange)
      }
      i++
      while (i < setLen) {
        resRanges.push(setRanges[i++])
      }
      if (resRanges.length > 0 && resSet !== null) {
        const ranges = new IdRanges(/** @type {Array<IdRange>} */ (resRanges))
        ranges._lastIsUsed = true
        resSet.clients.set(client, ranges)
      }
    }
  }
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
  if (setA.clients.size === 0 || setB.clients.size === 0) {
    return /** @type {any} */ (res)
  }
  /**
   * @type {Map<ContentAttribute<any>, ContentAttribute<any>> | null}
   */
  const attrMapper = isSet ? null : new Map()
  /**
   * @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>> | null}
   */
  const singleAttrArrCache = isSet ? null : new Map()
  const iterateB = setA.clients.size > setB.clients.size
  const outerClients = iterateB ? setB.clients : setA.clients
  const innerClients = iterateB ? setA.clients : setB.clients
  /** @type {ContentAttribute<any> | null} */
  let lastSingleRawA = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastSingleArrA = null
  /** @type {ContentAttribute<any> | null} */
  let lastSingleRawB = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastSingleArrB = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastRawA = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastMappedA = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastRawB = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastMappedB = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastJoinA = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastJoinB = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastJoinRes = null
  for (const [client, outerRanges] of outerClients) {
    const innerRanges = innerClients.get(client)
    if (innerRanges == null) continue
    const _aRanges = iterateB ? innerRanges : outerRanges
    const _bRanges = iterateB ? outerRanges : innerRanges
    const aRanges = _aRanges.getIds()
    const bRanges = _bRanges.getIds()
    const aLen = aRanges.length
    const bLen = bRanges.length
    if (aLen === 0 || bLen === 0) continue
    if (isSet) {
      /** @type {Array<IdRange>} */
      const resRanges = []
      const aPure = _aRanges instanceof IdRanges && !_aRanges._hasAttrs
      const bPure = _bRanges instanceof IdRanges && !_bRanges._hasAttrs
      let a = 0
      let b = 0
      while (a < aLen && b < bLen) {
        const aRange = aRanges[a]
        const bRange = bRanges[b]
        const aClock = aRange.clock
        const aEnd = aClock + aRange.len
        const bClock = bRange.clock
        const bEnd = bClock + bRange.len
        const clock = aClock > bClock ? aClock : bClock
        const end = aEnd < bEnd ? aEnd : bEnd
        if (end > clock) {
          if (aPure && clock === aClock && end === aEnd) {
            resRanges.push(aRange)
          } else if (bPure && clock === bClock && end === bEnd) {
            resRanges.push(bRange)
          } else {
            resRanges.push(new IdRange(clock, end - clock))
          }
        }
        if (aEnd < bEnd) {
          a++
        } else if (bEnd < aEnd) {
          b++
        } else {
          a++
          b++
        }
      }
      if (resRanges.length > 0) {
        const outRanges = new IdRanges(resRanges)
        if (aPure && bPure) {
          outRanges.sorted = true
        }
        outRanges._lastIsUsed = true
        const resSet = /** @type {IdSet} */ (res)
        resSet.clients.set(client, outRanges)
      }
    } else {
      const resMap = /** @type {IdMap<any>} */ (res)
      const mapper = /** @type {Map<ContentAttribute<any>, ContentAttribute<any>>} */ (attrMapper)
      const singleCache = /** @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>>} */ (singleAttrArrCache)
      const aHasAttrs = !(_aRanges instanceof IdRanges) || _aRanges._hasAttrs
      const bHasAttrs = !(_bRanges instanceof IdRanges) || _bRanges._hasAttrs
      /** @type {Array<AttrRange<any>>} */
      const resRanges = []
      let a = 0
      let b = 0
      while (a < aLen && b < bLen) {
        const aRange = aRanges[a]
        const bRange = bRanges[b]
        const aClock = aRange.clock
        const aEnd = aClock + aRange.len
        const bClock = bRange.clock
        const bEnd = bClock + bRange.len
        const clock = aClock > bClock ? aClock : bClock
        const end = aEnd < bEnd ? aEnd : bEnd
        if (end > clock) {
          /** @type {Array<ContentAttribute<any>>} */
          let mA
          if (!aHasAttrs) {
            mA = EMPTY_ATTRS
          } else {
            const aAttrs = aRange.attrs
            const aaLen = aAttrs.length
            if (aaLen === 0) {
              mA = EMPTY_ATTRS
            } else if (aaLen === 1) {
              const raw0 = aAttrs[0]
              if (raw0 === lastSingleRawA && lastSingleArrA !== null) {
                mA = lastSingleArrA
              } else {
                mA = resolveMappedAttrs(resMap, mapper, singleCache, aAttrs)
                lastSingleRawA = raw0
                lastSingleArrA = mA
              }
            } else if (aAttrs === lastRawA && lastMappedA !== null) {
              mA = lastMappedA
            } else {
              mA = resolveMappedAttrs(resMap, mapper, singleCache, aAttrs)
              lastRawA = aAttrs
              lastMappedA = mA
            }
          }
          /** @type {Array<ContentAttribute<any>>} */
          let mB
          if (!bHasAttrs) {
            mB = EMPTY_ATTRS
          } else {
            const bAttrs = bRange.attrs
            const baLen = bAttrs.length
            if (baLen === 0) {
              mB = EMPTY_ATTRS
            } else if (baLen === 1) {
              const raw0 = bAttrs[0]
              if (raw0 === lastSingleRawB && lastSingleArrB !== null) {
                mB = lastSingleArrB
              } else {
                mB = resolveMappedAttrs(resMap, mapper, singleCache, bAttrs)
                lastSingleRawB = raw0
                lastSingleArrB = mB
              }
            } else if (bAttrs === lastRawB && lastMappedB !== null) {
              mB = lastMappedB
            } else {
              mB = resolveMappedAttrs(resMap, mapper, singleCache, bAttrs)
              lastRawB = bAttrs
              lastMappedB = mB
            }
          }
          /** @type {Array<ContentAttribute<any>>} */
          let joined
          if (mA.length === 0) {
            joined = mB
          } else if (mB.length === 0 || mA === mB) {
            joined = mA
          } else if (mA === lastJoinA && mB === lastJoinB && lastJoinRes !== null) {
            joined = lastJoinRes
          } else {
            joined = idmapAttrRangeJoin(mA, mB)
            lastJoinA = mA
            lastJoinB = mB
            lastJoinRes = joined
          }
          pushAttrSeg(resRanges, clock, end - clock, joined)
        }
        if (aEnd < bEnd) {
          a++
        } else if (bEnd < aEnd) {
          b++
        } else {
          a++
          b++
        }
      }
      if (resRanges.length > 0) {
        const ar = new AttrRanges(resRanges)
        ar.sorted = true
        resMap.clients.set(client, ar)
      }
    }
  }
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
  const n = structs.length
  if (n === 0) {
    return []
  }
  if (!filterDeleted) {
    const first = structs[0]
    const last = structs[n - 1]
    return [new IdRange(first._clock, last._clock + last.length - first._clock)]
  }
  /**
   * @type {Array<IdRange>}
   */
  const iditems = []
  for (let i = 0; i < n; i++) {
    const struct = structs[i]
    const isDel = struct.isItem === true ? (/** @type {Item} */ (struct).info & 4) !== 0 : struct.deleted
    if (!isDel) {
      const clock = struct._clock
      let len = struct.length
      while (i + 1 < n) {
        const next = structs[i + 1]
        if (next.isItem === true ? (/** @type {Item} */ (next).info & 4) !== 0 : next.deleted) {
          break
        }
        len += next.length
        i++
      }
      iditems.push(new IdRange(clock, len))
    }
  }
  return iditems
}

/**
 * Compute deleted clock ranges in `nextStructs` that are not deleted in `prevStructs`.
 * Extracted to a compact top-level function so V8 optimizes the hot inner loop cleanly.
 * Tracks `shift = i - pi` for O(1) lockstep alignment across struct splits/merges.
 *
 * @param {Array<GC | Item | Skip>} nextStructs
 * @param {Array<GC | Item | Skip>} prevStructs
 * @return {Array<IdRange> | null}
 */
const diffClientDeleteSets = (nextStructs, prevStructs) => {
  const nLen = nextStructs.length
  const pLen = prevStructs.length
  /** @type {Array<IdRange> | null} */
  let out = null
  let pi = 0
  let shift = 0
  for (let i = 0; i < nLen; i++) {
    const s = nextStructs[i]
    if (!(s.isItem === true ? (/** @type {Item} */ (s).info & 4) !== 0 : s.deleted)) continue
    const sClock = s._clock
    const sEnd = sClock + s.length
    let fastLiveHit = false
    const cand = i - shift
    if (cand >= pi && cand < pLen) {
      const cps = prevStructs[cand]
      const cpsClock = cps._clock
      const cpsEnd = cpsClock + cps.length
      if (cpsClock <= sClock && cpsEnd >= sEnd) {
        if (cps.isItem === true ? (/** @type {Item} */ (cps).info & 4) !== 0 : cps.deleted) {
          pi = cpsEnd === sEnd ? cand + 1 : cand
          continue
        }
        pi = cand
        fastLiveHit = true
      } else if (cpsEnd <= sClock) {
        pi = cand + 1
      }
    }
    if (!fastLiveHit && pi < pLen) {
      let ps = prevStructs[pi]
      let psEnd = ps._clock + ps.length
      if (psEnd <= sClock) {
        // Advance pi to the first struct with psEnd > sClock (linear for short hops, gallop for long)
        let step = 1
        while (pi + step < pLen && prevStructs[pi + step]._clock + prevStructs[pi + step].length <= sClock) {
          pi += step
          step *= 2
        }
        let hi = pi + step < pLen ? pi + step : pLen - 1
        let lo = pi
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1
          if (prevStructs[mid]._clock + prevStructs[mid].length <= sClock) {
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        pi = lo
        if (pi < pLen) {
          ps = prevStructs[pi]
          psEnd = ps._clock + ps.length
        }
      }
      if (pi < pLen) {
        shift = i - pi
        if (ps._clock <= sClock && psEnd >= sEnd && (ps.isItem === true ? (/** @type {Item} */ (ps).info & 4) !== 0 : ps.deleted)) {
          if (psEnd === sEnd) pi++
          continue
        }
      }
    }
    // Merge contiguous deleted run in nextStructs before subtracting prevStructs
    let runEnd = sEnd
    while (i + 1 < nLen) {
      const next = nextStructs[i + 1]
      if (!(next.isItem === true ? (/** @type {Item} */ (next).info & 4) !== 0 : next.deleted)) break
      runEnd += next.length
      i++
    }
    let pos = sClock
    while (pos < runEnd && pi < pLen) {
      const ps = prevStructs[pi]
      const psStart = ps._clock
      if (psStart >= runEnd) break
      if (psStart > pos) {
        const gapEnd = psStart < runEnd ? psStart : runEnd
        if (out === null) {
          out = [new IdRange(pos, gapEnd - pos)]
        } else {
          const last = out[out.length - 1]
          if (last.clock + last.len === pos) last.len += gapEnd - pos
          else out.push(new IdRange(pos, gapEnd - pos))
        }
        pos = gapEnd
        if (pos >= runEnd) break
      }
      const psEnd = psStart + ps.length
      const ovEnd = runEnd < psEnd ? runEnd : psEnd
      const pDel = ps.isItem === true ? (/** @type {Item} */ (ps).info & 4) !== 0 : ps.deleted
      if (!pDel && ovEnd > pos) {
        if (out === null) {
          out = [new IdRange(pos, ovEnd - pos)]
        } else {
          const last = out[out.length - 1]
          if (last.clock + last.len === pos) last.len += ovEnd - pos
          else out.push(new IdRange(pos, ovEnd - pos))
        }
      }
      pos = ovEnd
      if (psEnd <= runEnd) pi++
    }
    if (pos < runEnd) {
      if (out === null) {
        out = [new IdRange(pos, runEnd - pos)]
      } else {
        const last = out[out.length - 1]
        if (last.clock + last.len === pos) last.len += runEnd - pos
        else out.push(new IdRange(pos, runEnd - pos))
      }
    }
    if (pi < pLen) {
      shift = i + 1 - pi
    }
  }
  return out
}

/**
 * Directly compute `diffIdSet(createDeleteSetFromStructStore(nextStore), createDeleteSetFromStructStore(prevStore))`
 * in a single lockstep two-pointer sweep per client, skipping identical pre-existing tombstones
 * without allocating full intermediate DeleteSets.
 *
 * @param {StructStore} nextStore
 * @param {StructStore} prevStore
 * @return {IdSet}
 */
export const diffDeleteSetsFromStores = (nextStore, prevStore) => {
  const ds = createIdSet()
  const prevClients = prevStore.clients
  for (const [client, nextStructs] of nextStore.clients) {
    const nLen = nextStructs.length
    if (nLen === 0) continue
    const prevStructs = prevClients.get(client)
    /** @type {Array<IdRange> | null} */
    let out = null
    if (prevStructs === undefined || prevStructs.length === 0) {
      for (let i = 0; i < nLen; i++) {
        const s = nextStructs[i]
        if (s.isItem === true ? (/** @type {Item} */ (s).info & 4) !== 0 : s.deleted) {
          const clock = s._clock
          let runLen = s.length
          while (i + 1 < nLen) {
            const next = nextStructs[i + 1]
            if (!(next.isItem === true ? (/** @type {Item} */ (next).info & 4) !== 0 : next.deleted)) break
            runLen += next.length
            i++
          }
          if (out === null) out = []
          out.push(new IdRange(clock, runLen))
        }
      }
    } else {
      out = diffClientDeleteSets(nextStructs, prevStructs)
    }
    if (out !== null && out.length > 0) {
      const ranges = new IdRanges(out)
      ranges.sorted = true
      ds.clients.set(client, ranges)
    }
  }
  return ds
}

/**
 * Directly compute `diffIdSet(createInsertSetFromStructStore(nextStore, false), createInsertSetFromStructStore(prevStore, false))`
 * without allocating full intermediate insert sets for unchanged clients. Preserves exact `Skip`
 * subtraction semantics on both stores.
 *
 * @param {StructStore} nextStore
 * @param {StructStore} prevStore
 * @return {IdSet}
 *
 * @private
 */
export const diffInsertSetsFromStores = (nextStore, prevStore) => {
  const res = new IdSet()
  const prevClients = prevStore.clients
  const nextSkips = nextStore.skips.clients
  const prevSkips = prevStore.skips.clients
  const hasNextSkips = nextSkips.size > 0
  const hasPrevSkips = prevSkips.size > 0
  for (const [client, nextStructs] of nextStore.clients) {
    const nLen = nextStructs.length
    if (nLen === 0) continue
    const nFirst = nextStructs[0]._clock
    const nLast = nextStructs[nLen - 1]
    const nEnd = nLast._clock + nLast.length
    const prevStructs = prevClients.get(client)
    const nSkipDr = hasNextSkips ? nextSkips.get(client) : undefined
    const pSkipDr = hasPrevSkips ? prevSkips.get(client) : undefined
    const nSkipIds = nSkipDr !== undefined ? nSkipDr.getIds() : null
    const pSkipIds = pSkipDr !== undefined ? pSkipDr.getIds() : null
    const hasNSkip = nSkipIds !== null && nSkipIds.length > 0
    const hasPSkip = pSkipIds !== null && pSkipIds.length > 0
    if (!hasNSkip && !hasPSkip) {
      if (prevStructs === undefined || prevStructs.length === 0) {
        const ranges = new IdRanges([new IdRange(nFirst, nEnd - nFirst)])
        ranges.sorted = true
        ranges._lastIsUsed = true
        res.clients.set(client, ranges)
        continue
      }
      const pFirst = prevStructs[0]._clock
      const pLast = prevStructs[prevStructs.length - 1]
      const pEnd = pLast._clock + pLast.length
      if (pFirst <= nFirst && pEnd >= nEnd) {
        continue
      }
      /** @type {Array<IdRange>} */
      let out
      if (pEnd <= nFirst || pFirst >= nEnd) {
        out = [new IdRange(nFirst, nEnd - nFirst)]
      } else {
        out = []
        if (nFirst < pFirst) {
          out.push(new IdRange(nFirst, pFirst - nFirst))
        }
        if (pEnd < nEnd) {
          out.push(new IdRange(pEnd, nEnd - pEnd))
        }
      }
      if (out.length > 0) {
        const ranges = new IdRanges(out)
        ranges.sorted = true
        ranges._lastIsUsed = true
        res.clients.set(client, ranges)
      }
      continue
    }
    /** @type {Array<IdRange>} */
    let nextRanges = [new IdRange(nFirst, nEnd - nFirst)]
    if (hasNSkip) {
      nextRanges = diffSortedIdRanges(nextRanges, /** @type {Array<IdRange>} */ (nSkipIds))
    }
    if (nextRanges.length === 0) continue
    if (prevStructs !== undefined && prevStructs.length > 0) {
      const pFirst = prevStructs[0]._clock
      const pLast = prevStructs[prevStructs.length - 1]
      /** @type {Array<IdRange>} */
      let prevRanges = [new IdRange(pFirst, pLast._clock + pLast.length - pFirst)]
      if (hasPSkip) {
        prevRanges = diffSortedIdRanges(prevRanges, /** @type {Array<IdRange>} */ (pSkipIds))
      }
      if (prevRanges.length > 0) {
        nextRanges = diffSortedIdRanges(nextRanges, prevRanges)
      }
    }
    if (nextRanges.length > 0) {
      const ranges = new IdRanges(nextRanges)
      ranges.sorted = true
      ranges._lastIsUsed = true
      res.clients.set(client, ranges)
    }
  }
  return res
}

/**
 * Directly compute `diffIdSet(idSet, createInsertSetFromStructStore(store, false))` without
 * allocating a full `IdSet` for `store`. Preserves exact `Skip` semantics.
 *
 * @param {IdSet} idSet
 * @param {StructStore} store
 * @return {IdSet}
 *
 * @private
 */
export const diffIdSetWithStructStoreInserts = (idSet, store) => {
  const res = new IdSet()
  if (idSet.clients.size === 0) return res
  const storeClients = store.clients
  const storeSkips = store.skips.clients
  const hasAnySkips = storeSkips.size > 0
  for (const [client, _setRanges] of idSet.clients) {
    const setRanges = _setRanges.getIds()
    const setLen = setRanges.length
    if (setLen === 0) continue
    const isPureSet = _setRanges instanceof IdRanges && !_setRanges._hasAttrs
    const pureSet = isPureSet ? /** @type {Array<IdRange>} */ (setRanges) : collapseToPureIdRanges(setRanges)
    const structs = storeClients.get(client)
    if (structs === undefined || structs.length === 0) {
      if (pureSet.length > 0) {
        const ranges = new IdRanges(isPureSet ? pureSet.slice() : pureSet)
        ranges.sorted = true
        ranges._lastIsUsed = true
        res.clients.set(client, ranges)
      }
      continue
    }
    const sFirst = structs[0]._clock
    const sLast = structs[structs.length - 1]
    const sEnd = sLast._clock + sLast.length
    const skipDr = hasAnySkips ? storeSkips.get(client) : undefined
    const skipIds = skipDr !== undefined ? skipDr.getIds() : null
    /** @type {Array<IdRange>} */
    let out
    if (skipIds === null || skipIds.length === 0) {
      out = diffSortedIdRangesByInterval(pureSet, sFirst, sEnd)
    } else {
      const storeRanges = diffSortedIdRanges([new IdRange(sFirst, sEnd - sFirst)], skipIds)
      out = storeRanges.length > 0 ? diffSortedIdRanges(pureSet, storeRanges) : (isPureSet ? pureSet.slice() : pureSet)
    }
    if (out.length > 0) {
      const ranges = new IdRanges(out)
      ranges.sorted = true
      ranges._lastIsUsed = true
      res.clients.set(client, ranges)
    }
  }
  return res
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
 * Single-pass counterpart to `(createInsertSetFromStructStore(ss, true), createDeleteSetFromStructStore(ss))`
 * used by `createContentIdsFromDoc(doc, false)`. Walks each client's struct array once, splitting
 * contiguous live and deleted runs simultaneously.
 *
 * @param {StructStore} ss
 * @return {{ inserts: IdSet, deletes: IdSet }}
 *
 * @private
 */
export const createVisibleAndDeletedSetsFromStructStore = ss => {
  const inserts = createIdSet()
  const deletes = createIdSet()
  ss.clients.forEach((structs, client) => {
    const n = structs.length
    if (n === 0) return
    /** @type {Array<IdRange>} */
    const liveRanges = []
    /** @type {Array<IdRange>} */
    const delRanges = []
    let i = 0
    while (i < n) {
      const s = structs[i]
      const isDel = s.isItem === true ? (/** @type {Item} */ (s).info & 4) !== 0 : s.deleted
      const clock = s._clock
      let len = s.length
      i++
      while (i < n) {
        const next = structs[i]
        const nextDel = next.isItem === true ? (/** @type {Item} */ (next).info & 4) !== 0 : next.deleted
        if (nextDel !== isDel) break
        len += next.length
        i++
      }
      if (isDel) {
        delRanges.push(new IdRange(clock, len))
      } else {
        liveRanges.push(new IdRange(clock, len))
      }
    }
    if (liveRanges.length > 0) {
      const r = new IdRanges(liveRanges)
      r.sorted = true
      inserts.clients.set(client, r)
    }
    if (delRanges.length > 0) {
      const r = new IdRanges(delRanges)
      r.sorted = true
      deletes.clients.set(client, r)
    }
  })
  return {
    inserts: ss.skips.isEmpty() ? inserts : diffIdSet(inserts, ss.skips),
    deletes
  }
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
        if (ranges._canScanSubsumption(numberOfDeletes)) {
          const existing = ranges.getIds()
          const eLen = existing.length
          if (eLen > 0) {
            /** @type {Array<IdRange> | null} */
            let newRanges = null
            let ai = 0
            let prevClock = -1
            let j = 0
            for (; j < numberOfDeletes; j++) {
              const clock = decoder.readDsClock()
              const len = decoder.readDsLen()
              if (!(clock >= 0 && clock <= number.MAX_SAFE_INTEGER && len > 0 && len <= number.MAX_SAFE_INTEGER - clock)) {
                if (useSeenSet) seenClients.clear()
                throw error.unexpectedCase()
              }
              if (clock < prevClock) {
                // Out-of-order wire DeleteSet: flush collected ranges and fall back to ranges.add
                if (newRanges !== null) {
                  for (let k = 0; k < newRanges.length; k++) {
                    const nr = newRanges[k]
                    ranges.add(nr.clock, nr.len)
                  }
                  newRanges = null
                }
                ranges.add(clock, len)
                j++
                break
              }
              prevClock = clock
              // Advance galloping cursor to first existing range with end > clock
              if (ai < eLen && existing[ai].clock + existing[ai].len <= clock) {
                ai++
                if (ai < eLen && existing[ai].clock + existing[ai].len <= clock) {
                  let step = 1
                  let lo = ai
                  let hi = ai + step
                  while (hi < eLen && existing[hi].clock + existing[hi].len <= clock) {
                    lo = hi
                    step *= 2
                    hi = lo + step
                  }
                  if (hi > eLen) hi = eLen
                  lo++
                  while (lo < hi) {
                    const mid = (lo + hi) >>> 1
                    const r = existing[mid]
                    if (r.clock + r.len <= clock) {
                      lo = mid + 1
                    } else {
                      hi = mid
                    }
                  }
                  ai = lo
                }
              }
              // Subsumed by existing[ai] -> zero-alloc skip
              if (ai < eLen) {
                const ex = existing[ai]
                if (ex.clock <= clock && clock + len <= ex.clock + ex.len) {
                  continue
                }
              }
              if (newRanges === null) {
                newRanges = [new IdRange(clock, len)]
              } else {
                const last = newRanges[newRanges.length - 1]
                const lastEnd = last.clock + last.len
                if (clock <= lastEnd) {
                  const newEnd = clock + len
                  if (newEnd > lastEnd) {
                    last.len = newEnd - last.clock
                  }
                } else {
                  newRanges.push(new IdRange(clock, len))
                }
              }
            }
            if (j < numberOfDeletes) {
              for (; j < numberOfDeletes; j++) {
                const clock = decoder.readDsClock()
                const len = decoder.readDsLen()
                if (!(clock >= 0 && clock <= number.MAX_SAFE_INTEGER && len > 0 && len <= number.MAX_SAFE_INTEGER - clock)) {
                  if (useSeenSet) seenClients.clear()
                  throw error.unexpectedCase()
                }
                ranges.add(clock, len)
              }
            } else if (newRanges !== null) {
              const lastEx = existing[eLen - 1]
              if (newRanges[0].clock >= lastEx.clock + lastEx.len) {
                ranges.appendIds(newRanges, true)
              } else if (numberOfDeletes >= (eLen >>> 2)) {
                ranges._mergePureSorted(newRanges)
              } else {
                for (let k = 0; k < newRanges.length; k++) {
                  const nr = newRanges[k]
                  ranges.add(nr.clock, nr.len)
                }
              }
            }
            continue
          }
        }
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
    const origLen = structs.length
    let cursor = 0
    /** @type {Array<number> | null} */
    let splitPositions = null
    /** @type {Array<Item> | null} */
    let splitItems = null
    let tailIdx = -1
    /** @type {Item | null} */
    let tailStruct = null
    try {
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i]
        const len = range.len
        if (len === 0) continue
        const clock = range.clock
        const clockEnd = clock + len
        if (clock < state) {
          if (state < clockEnd) {
            ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, state, clockEnd - state)
          }
          let index = 0
          /** @type {Item | GC | Skip} */
          let struct
          let fromTail = false
          if (tailStruct !== null && clock < tailStruct._clock + tailStruct.length) {
            index = tailIdx
            struct = tailStruct
            fromTail = true
          } else {
            if (tailStruct !== null) {
              tailStruct = null
              cursor = tailIdx + 1 < origLen ? tailIdx + 1 : origLen - 1
            }
            index = findIndexSSFrom(structs, clock, cursor)
            struct = structs[index]
          }
          // Prefix split if range starts strictly inside a live Item.
          // Getter-free bit check avoids polymorphic `.deleted` getter overhead on the 99%+
          // already-deleted DeleteSet ranges carried by reconnect delta updates.
          if (struct.isItem && (/** @type {Item} */ (struct).info & 4) === 0 && struct._clock < clock) {
            const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock)
            if (splitPositions === null) {
              splitPositions = [index]
              splitItems = [right]
            } else {
              splitPositions.push(index)
              ;/** @type {Array<Item>} */ (splitItems).push(right)
            }
            struct = right
            fromTail = true
          }
          while (true) {
            if (struct._clock < clockEnd) {
              if (struct.isItem) {
                if ((/** @type {Item} */ (struct).info & 4) === 0) {
                  if (clockEnd < struct._clock + struct.length) {
                    const right = /** @type {Item} */ (struct).split(transaction, clockEnd - struct._clock)
                    ;/** @type {Item} */ (struct).delete(transaction)
                    if (splitPositions === null) {
                      splitPositions = [index]
                      splitItems = [right]
                    } else {
                      splitPositions.push(index)
                      ;/** @type {Array<Item>} */ (splitItems).push(right)
                    }
                    tailIdx = index
                    tailStruct = right
                    break
                  }
                  ;/** @type {Item} */ (struct).delete(transaction)
                }
              } else if (/** @type {GC | Skip} */ (struct).ref === 10) { // is a Skip - add range to unappliedDS
                const c = math.max(struct._clock, clock)
                ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, c, math.min(struct._clock + struct.length, clockEnd) - c)
              }
              const sEnd = struct._clock + struct.length
              if (sEnd >= clockEnd) {
                if (fromTail) {
                  if (sEnd > clockEnd) {
                    tailIdx = index
                    tailStruct = /** @type {Item} */ (struct)
                  } else {
                    tailStruct = null
                    cursor = index + 1 < origLen ? index + 1 : origLen - 1
                  }
                } else {
                  cursor = sEnd > clockEnd ? index : (index + 1 < origLen ? index + 1 : origLen - 1)
                }
                break
              }
              if (fromTail) {
                tailStruct = null
                fromTail = false
              }
              index++
              if (index >= origLen) {
                cursor = origLen - 1
                break
              }
              struct = structs[index]
            } else {
              if (!fromTail) {
                cursor = index > 0 ? index - 1 : 0
              }
              break
            }
          }
        } else {
          ;(unappliedDS ?? (unappliedDS = new IdSet())).add(client, clock, clockEnd - clock)
        }
      }
    } finally {
      if (splitPositions !== null) {
        const spItems = /** @type {Array<Item>} */ (splitItems)
        const nSplits = splitPositions.length
        const budget = origLen > 256 ? origLen : 256
        let estShift = 0
        for (let s = 0; s < nSplits; s++) {
          estShift += origLen - (splitPositions[s] + 1)
          if (estShift > budget) break
        }
        if (estShift <= budget) {
          for (let s = nSplits - 1; s >= 0; s--) {
            structs.splice(splitPositions[s] + 1, 0, spItems[s])
          }
          if (store._exactFitArrs !== null) {
            store._exactFitArrs.delete(client)
          }
        } else {
          const out = new Array(origLen + nSplits).fill(null)
          let w = 0
          let prev = 0
          let s = 0
          while (s < nSplits) {
            const pos = splitPositions[s]
            for (let k = prev; k <= pos; k++) {
              out[w++] = structs[k]
            }
            while (s < nSplits && splitPositions[s] === pos) {
              out[w++] = spItems[s++]
            }
            prev = pos + 1
          }
          for (let k = prev; k < origLen; k++) {
            out[w++] = structs[k]
          }
          store.clients.set(client, out)
          if (store._exactFitArrs !== null) {
            store._exactFitArrs.delete(client)
          }
        }
      }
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
 * Shared frozen empty attribute list for `AttrRange` instances with zero attributes.
 * @type {Array<ContentAttribute<any>>}
 */
const EMPTY_ATTRS = /** @type {Array<ContentAttribute<any>>} */ (/** @type {unknown} */ (Object.freeze([])))

/**
 * @template T
 * @param {Array<T>} a
 * @param {Array<T>} b
 * @return {Array<T>}
 */
const idmapAttrRangeJoin = (a, b) => {
  if (a === b) return a
  const alen = a.length
  const blen = b.length
  if (alen === 0) return b
  if (blen === 0) return a
  if (alen === 1 && blen === 1) {
    return a[0] === b[0] ? a : [a[0], b[0]]
  }
  /** @type {Set<T> | null} */
  const setA = alen > 16 && blen > 16 ? new Set(a) : null
  /** @type {Array<T>} */
  let res = a
  let copied = false
  for (let i = 0; i < blen; i++) {
    const attr = b[i]
    if (setA !== null ? !setA.has(attr) : !idmapAttrsHas(a, attr)) {
      if (!copied) {
        res = a.slice()
        copied = true
      }
      res.push(attr)
    }
  }
  return res
}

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
 * @return {boolean}
 */
const idmapAttrsHas = (attrs, attr) => {
  for (let i = 0; i < attrs.length; i++) {
    if (attrs[i] === attr) return true
  }
  return false
}

/**
 * @template T
 * @param {Array<T>} a
 * @param {Array<T>} b
 * @return {boolean}
 */
export const idmapAttrsEqual = (a, b) => {
  if (a === b) return true
  const len = a.length
  if (len !== b.length) return false
  if (len === 0) return true
  if (len === 1) return a[0] === b[0]
  if (len === 2) return (a[0] === b[0] && a[1] === b[1]) || (a[0] === b[1] && a[1] === b[0])
  if (len > 16) {
    const setB = new Set(b)
    for (let i = 0; i < len; i++) {
      if (!setB.has(a[i])) return false
    }
    return true
  }
  for (let i = 0; i < len; i++) {
    if (!idmapAttrsHas(b, a[i])) return false
  }
  return true
}

/**
 * Intern a single `ContentAttribute` into `idmap` without wrapper array allocations.
 *
 * @template Attrs
 * @param {IdMap<Attrs>} idmap
 * @param {ContentAttribute<Attrs>} attr
 * @return {ContentAttribute<Attrs>}
 */
const internSingleAttr = (idmap, attr) => idmap.attrs.has(attr)
  ? attr
  : map.setIfUndefined(idmap.attrsH, attr.hash(), () => {
    idmap.attrs.add(attr)
    return attr
  })

/**
 * Append `[clock, len, attrs]` to sorted output array `res`, coalescing with the trailing entry
 * when contiguous with equal attributes.
 *
 * @template Attrs
 * @param {Array<AttrRange<Attrs>>} res
 * @param {number} clock
 * @param {number} len
 * @param {Array<ContentAttribute<Attrs>>} attrs
 */
const pushAttrSeg = (res, clock, len, attrs) => {
  const rLen = res.length
  if (rLen > 0) {
    const last = res[rLen - 1]
    if (last.clock + last.len === clock && idmapAttrsEqual(last.attrs, attrs)) {
      res[rLen - 1] = new AttrRange(last.clock, last.len + len, last.attrs)
      return
    }
  }
  res.push(new AttrRange(clock, len, attrs))
}

/**
 * Resolve source `attrs` array into `merged` using `attrMapper` (keyed by `ContentAttribute`
 * object) and `singleAttrArrCache` (keyed by interned `ContentAttribute` -> `[interned]`),
 * avoiding unbounded per-array cache growth while eliminating `[interned]` allocations even when
 * callers passed fresh 1-element array literals to `IdMap#add`.
 *
 * @template Attrs
 * @param {IdMap<Attrs>} merged
 * @param {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} attrMapper
 * @param {Map<ContentAttribute<Attrs>, Array<ContentAttribute<Attrs>>>} singleAttrArrCache
 * @param {Array<ContentAttribute<any>>} attrs
 * @return {Array<ContentAttribute<Attrs>>}
 */
const resolveMappedAttrs = (merged, attrMapper, singleAttrArrCache, attrs) => {
  const len = attrs.length
  if (len === 0) return EMPTY_ATTRS
  if (len === 1) {
    const attr = attrs[0]
    let interned = attrMapper.get(attr)
    if (interned === undefined) {
      interned = internSingleAttr(merged, attr)
      attrMapper.set(attr, interned)
    }
    let arr = singleAttrArrCache.get(interned)
    if (arr === undefined) {
      arr = [interned]
      singleAttrArrCache.set(interned, arr)
    }
    return arr
  }
  if (len === 2) {
    const raw0 = attrs[0]
    let a0 = attrMapper.get(raw0)
    if (a0 === undefined) {
      a0 = internSingleAttr(merged, raw0)
      attrMapper.set(raw0, a0)
    }
    const raw1 = attrs[1]
    let a1 = attrMapper.get(raw1)
    if (a1 === undefined) {
      a1 = internSingleAttr(merged, raw1)
      attrMapper.set(raw1, a1)
    }
    if (a0 === a1) {
      let arr = singleAttrArrCache.get(a0)
      if (arr === undefined) {
        arr = [a0]
        singleAttrArrCache.set(a0, arr)
      }
      return arr
    }
    return [a0, a1]
  }
  return mapAttrsWithCache(merged, attrMapper, attrs)
}

/**
 * Top-level O(|a| + |b|) linear two-pointer merge of two sorted `AttrRange` arrays, mapping
 * source `attrs` on the fly into `merged` via `attrMapper` & `singleAttrArrCache` with zero
 * intermediate mapped arrays. Uses `aOrigStart <= bOrigStart` tie-breaking to match
 * `sortAndMergeAttrRanges` ordering.
 *
 * @template Attrs
 * @param {Array<AttrRange<any>>} a
 * @param {Array<AttrRange<any>>} b
 * @param {boolean} mapA
 * @param {IdMap<Attrs>} merged
 * @param {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} attrMapper
 * @param {Map<ContentAttribute<Attrs>, Array<ContentAttribute<Attrs>>>} singleAttrArrCache
 * @return {Array<AttrRange<Attrs>>}
 */
const mergeSortedAttrRangesMapped = (a, b, mapA, merged, attrMapper, singleAttrArrCache) => {
  const aLen = a.length
  const bLen = b.length
  /** @type {Array<AttrRange<Attrs>>} */
  const res = []
  let ia = 0
  let ib = 0
  while (ia < aLen && a[ia].len === 0) ia++
  while (ib < bLen && b[ib].len === 0) ib++
  if (ia >= aLen) {
    for (; ib < bLen; ib++) {
      const r = b[ib]
      if (r.len > 0) pushAttrSeg(res, r.clock, r.len, resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, r.attrs))
    }
    return res
  }
  if (ib >= bLen) {
    for (; ia < aLen; ia++) {
      const r = a[ia]
      if (r.len > 0) pushAttrSeg(res, r.clock, r.len, mapA ? resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, r.attrs) : r.attrs)
    }
    return res
  }
  let aClock = a[ia].clock
  let aEnd = aClock + a[ia].len
  let aOrigStart = aClock
  let aAttrs = mapA ? resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, a[ia].attrs) : a[ia].attrs
  let bClock = b[ib].clock
  let bEnd = bClock + b[ib].len
  let bOrigStart = bClock
  let bAttrs = resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, b[ib].attrs)
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastJoinA = null
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastJoinB = null
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastJoinRes = null
  while (true) {
    if (aClock < bClock) {
      const segEnd = aEnd < bClock ? aEnd : bClock
      pushAttrSeg(res, aClock, segEnd - aClock, aAttrs)
      if (segEnd === aEnd) {
        ia++
        while (ia < aLen && a[ia].len === 0) ia++
        if (ia >= aLen) break
        aClock = a[ia].clock
        aEnd = aClock + a[ia].len
        aOrigStart = aClock
        aAttrs = mapA ? resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, a[ia].attrs) : a[ia].attrs
      } else {
        aClock = segEnd
      }
    } else if (bClock < aClock) {
      const segEnd = bEnd < aClock ? bEnd : aClock
      pushAttrSeg(res, bClock, segEnd - bClock, bAttrs)
      if (segEnd === bEnd) {
        ib++
        while (ib < bLen && b[ib].len === 0) ib++
        if (ib >= bLen) break
        bClock = b[ib].clock
        bEnd = bClock + b[ib].len
        bOrigStart = bClock
        bAttrs = resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, b[ib].attrs)
      } else {
        bClock = segEnd
      }
    } else {
      const segEnd = aEnd < bEnd ? aEnd : bEnd
      const firstAttrs = aOrigStart <= bOrigStart ? aAttrs : bAttrs
      const secondAttrs = aOrigStart <= bOrigStart ? bAttrs : aAttrs
      /** @type {Array<ContentAttribute<Attrs>>} */
      let joined
      if (firstAttrs === secondAttrs) {
        joined = firstAttrs
      } else if (firstAttrs === lastJoinA && secondAttrs === lastJoinB && lastJoinRes !== null) {
        joined = lastJoinRes
      } else {
        joined = idmapAttrRangeJoin(firstAttrs, secondAttrs)
        lastJoinA = firstAttrs
        lastJoinB = secondAttrs
        lastJoinRes = joined
      }
      pushAttrSeg(res, aClock, segEnd - aClock, joined)
      let done = false
      if (segEnd === aEnd) {
        ia++
        while (ia < aLen && a[ia].len === 0) ia++
        if (ia >= aLen) {
          done = true
        } else {
          aClock = a[ia].clock
          aEnd = aClock + a[ia].len
          aOrigStart = aClock
          aAttrs = mapA ? resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, a[ia].attrs) : a[ia].attrs
        }
      } else {
        aClock = segEnd
      }
      if (segEnd === bEnd) {
        ib++
        while (ib < bLen && b[ib].len === 0) ib++
        if (ib >= bLen) {
          done = true
        } else {
          bClock = b[ib].clock
          bEnd = bClock + b[ib].len
          bOrigStart = bClock
          bAttrs = resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, b[ib].attrs)
        }
      } else {
        bClock = segEnd
      }
      if (done) break
    }
  }
  if (ia < aLen) {
    pushAttrSeg(res, aClock, aEnd - aClock, aAttrs)
    for (ia++; ia < aLen; ia++) {
      const r = a[ia]
      if (r.len > 0) pushAttrSeg(res, r.clock, r.len, mapA ? resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, r.attrs) : r.attrs)
    }
  } else if (ib < bLen) {
    pushAttrSeg(res, bClock, bEnd - bClock, bAttrs)
    for (ib++; ib < bLen; ib++) {
      const r = b[ib]
      if (r.len > 0) pushAttrSeg(res, r.clock, r.len, resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, r.attrs))
    }
  }
  return res
}

/**
 * Copy a single client's sorted `AttrRange` list into `merged`, mapping attrs via `attrMapper` &
 * `singleAttrArrCache` and coalescing any newly-equal adjacent ranges.
 *
 * @template Attrs
 * @param {Array<AttrRange<any>>} srcIds
 * @param {IdMap<Attrs>} merged
 * @param {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} attrMapper
 * @param {Map<ContentAttribute<Attrs>, Array<ContentAttribute<Attrs>>>} singleAttrArrCache
 * @return {Array<AttrRange<Attrs>>}
 */
const mapSortedAttrRanges = (srcIds, merged, attrMapper, singleAttrArrCache) => {
  const sLen = srcIds.length
  /** @type {Array<AttrRange<Attrs>>} */
  const out = []
  for (let i = 0; i < sLen; i++) {
    const id = srcIds[i]
    if (id.len === 0) continue
    pushAttrSeg(out, id.clock, id.len, resolveMappedAttrs(merged, attrMapper, singleAttrArrCache, id.attrs))
  }
  return out
}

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
  /**
   * Maps interned single `ContentAttribute` objects to a shared 1-element `[attr]` wrapper.
   *
   * @type {Map<ContentAttribute<any>, Array<ContentAttribute<any>>>}
   */
  const singleAttrArrCache = new Map()
  const merged = createIdMap()
  if (ams.length === 2) {
    const m0 = ams[0]
    const m1 = ams[1]
    m0.clients.forEach((ranges0, client) => {
      const ids0 = ranges0.getIds()
      const ranges1 = m1.clients.get(client)
      const out = ranges1 !== undefined
        ? mergeSortedAttrRangesMapped(ids0, ranges1.getIds(), true, merged, attrMapper, singleAttrArrCache)
        : mapSortedAttrRanges(ids0, merged, attrMapper, singleAttrArrCache)
      const ar = new AttrRanges(out)
      ar.sorted = true
      merged.clients.set(client, ar)
    })
    m1.clients.forEach((ranges1, client) => {
      if (merged.clients.has(client)) return
      const ar = new AttrRanges(mapSortedAttrRanges(ranges1.getIds(), merged, attrMapper, singleAttrArrCache))
      ar.sorted = true
      merged.clients.set(client, ar)
    })
    return merged
  }
  for (let amsI = 0; amsI < ams.length; amsI++) {
    ams[amsI].clients.forEach((rangesLeft, client) => {
      const srcIds = rangesLeft.getIds()
      const existing = merged.clients.get(client)
      if (existing === undefined) {
        const ar = new AttrRanges(mapSortedAttrRanges(srcIds, merged, attrMapper, singleAttrArrCache))
        ar.sorted = true
        merged.clients.set(client, ar)
      } else if (srcIds.length > 0) {
        const ar = new AttrRanges(mergeSortedAttrRangesMapped(existing.getIds(), srcIds, false, merged, attrMapper, singleAttrArrCache))
        ar.sorted = true
        merged.clients.set(client, ar)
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
  const checkedAttrs = _ensureAttrs(idmap, attrs)
  idset.clients.forEach((ranges, client) => {
    const src = ranges.getIds()
    const sLen = src.length
    /** @type {Array<AttrRange<any>>} */
    const out = []
    for (let i = 0; i < sLen; i++) {
      const range = src[i]
      out.push(new AttrRange(range.clock, range.len, checkedAttrs))
    }
    const attrRanges = new AttrRanges(out)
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
    const src = ranges.getIds()
    const sLen = src.length
    /** @type {Array<IdRange>} */
    const out = []
    if (sLen > 0) {
      let curClock = src[0].clock
      let curLen = src[0].len
      for (let i = 1; i < sLen; i++) {
        const r = src[i]
        if (curClock + curLen === r.clock) {
          curLen += r.len
        } else {
          out.push(new IdRange(curClock, curLen))
          curClock = r.clock
          curLen = r.len
        }
      }
      out.push(new IdRange(curClock, curLen))
    }
    const idRanges = new IdRanges(out)
    idRanges.sorted = true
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
  const restEncoder = encoder.restEncoder
  const numClients = idmap.clients.size
  writeVarUintFast(restEncoder, numClients)
  if (numClients === 0) return
  const isStdV2 = encoder instanceof IdSetEncoderV2 &&
    encoder.resetIdSetCurVal === IdSetEncoderV2.prototype.resetIdSetCurVal &&
    encoder.writeIdSetClock === IdSetEncoderV2.prototype.writeIdSetClock &&
    encoder.writeIdSetLen === IdSetEncoderV2.prototype.writeIdSetLen
  let lastWrittenClientId = 0
  /**
   * @type {Map<ContentAttribute<Attr>, number>}
   */
  const visitedAttributions = map.create()
  /**
   * @type {Map<string, number>}
   */
  const visitedAttrNames = map.create()
  /** @type {ContentAttribute<Attr> | null} */
  let lastAttr0 = null
  let lastAttrId0 = -1
  /** @type {Array<ContentAttribute<Attr>> | null} */
  let lastPairAttrs = null
  let lastPairId0 = -1
  let lastPairId1 = -1
  /**
   * @param {number} client
   * @param {AttrRanges<Attr>} _idRanges
   */
  const writeClient = (client, _idRanges) => {
    const attrRanges = _idRanges.getIds()
    const diff = client - lastWrittenClientId
    writeVarUintFast(restEncoder, diff)
    lastWrittenClientId = client
    const len = attrRanges.length
    writeVarUintFast(restEncoder, len)
    let dsCurrVal = 0
    if (!isStdV2) {
      encoder.resetIdSetCurVal()
    }
    for (let i = 0; i < len; i++) {
      const item = attrRanges[i]
      const attrs = item.attrs
      const attrLen = attrs.length
      if (isStdV2) {
        const clock = item.clock
        const rLen = item.len
        if (rLen === 0) {
          error.unexpectedCase()
        }
        writeVarUintFast(restEncoder, clock - dsCurrVal)
        writeVarUintFast(restEncoder, rLen - 1)
        dsCurrVal = clock + rLen
      } else {
        encoder.writeIdSetClock(item.clock)
        encoder.writeIdSetLen(item.len)
      }
      if (attrLen === 1) {
        writeVarUintFast(restEncoder, 1)
        const attr = attrs[0]
        if (attr === lastAttr0) {
          writeVarUintFast(restEncoder, lastAttrId0)
        } else {
          const attrId = visitedAttributions.get(attr)
          if (attrId !== undefined) {
            writeVarUintFast(restEncoder, attrId)
            lastAttr0 = attr
            lastAttrId0 = attrId
          } else {
            const newAttrId = visitedAttributions.size
            visitedAttributions.set(attr, newAttrId)
            writeVarUintFast(restEncoder, newAttrId)
            const attrNameId = visitedAttrNames.get(attr.name)
            if (attrNameId !== undefined) {
              writeVarUintFast(restEncoder, attrNameId)
            } else {
              const newAttrNameId = visitedAttrNames.size
              writeVarUintFast(restEncoder, newAttrNameId)
              writeFastVarString(restEncoder, attr.name)
              visitedAttrNames.set(attr.name, newAttrNameId)
            }
            writeFastAny(restEncoder, /** @type {any} */ (attr.val))
            lastAttr0 = attr
            lastAttrId0 = newAttrId
          }
        }
        continue
      }
      if (attrLen === 2 && attrs === lastPairAttrs) {
        writeVarUintFast(restEncoder, 2)
        writeVarUintFast(restEncoder, lastPairId0)
        writeVarUintFast(restEncoder, lastPairId1)
        continue
      }
      writeVarUintFast(restEncoder, attrLen)
      let p0 = -1
      let p1 = -1
      for (let j = 0; j < attrLen; j++) {
        const attr = attrs[j]
        let writtenId
        if (attr === lastAttr0) {
          writtenId = lastAttrId0
          writeVarUintFast(restEncoder, writtenId)
        } else {
          const attrId = visitedAttributions.get(attr)
          if (attrId !== undefined) {
            writtenId = attrId
            writeVarUintFast(restEncoder, attrId)
          } else {
            writtenId = visitedAttributions.size
            visitedAttributions.set(attr, writtenId)
            writeVarUintFast(restEncoder, writtenId)
            const attrNameId = visitedAttrNames.get(attr.name)
            if (attrNameId !== undefined) {
              writeVarUintFast(restEncoder, attrNameId)
            } else {
              const newAttrNameId = visitedAttrNames.size
              writeVarUintFast(restEncoder, newAttrNameId)
              writeFastVarString(restEncoder, attr.name)
              visitedAttrNames.set(attr.name, newAttrNameId)
            }
            writeFastAny(restEncoder, /** @type {any} */ (attr.val))
          }
          lastAttr0 = attr
          lastAttrId0 = writtenId
        }
        if (attrLen === 2) {
          if (j === 0) p0 = writtenId
          else p1 = writtenId
        }
      }
      if (attrLen === 2) {
        lastPairAttrs = attrs
        lastPairId0 = p0
        lastPairId1 = p1
      }
    }
    if (isStdV2) {
      encoder.dsCurrVal = dsCurrVal
    }
  }
  if (numClients === 1) {
    idmap.clients.forEach((ranges, client) => {
      writeClient(client, ranges)
    })
  } else {
    /** @type {Array<number>} */
    const clients = []
    idmap.clients.forEach((_, client) => {
      clients.push(client)
    })
    clients.sort((a, b) => a - b)
    for (let ci = 0; ci < numClients; ci++) {
      const client = clients[ci]
      writeClient(client, /** @type {AttrRanges<Attr>} */ (idmap.clients.get(client)))
    }
  }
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
  const arrLen = restDecoder.arr.length
  const numClients = readSafeVarUint(restDecoder)
  if (numClients * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const isStdV2 = decoder instanceof IdSetDecoderV2 &&
    decoder.resetDsCurVal === IdSetDecoderV2.prototype.resetDsCurVal &&
    decoder.readDsClock === IdSetDecoderV2.prototype.readDsClock &&
    decoder.readDsLen === IdSetDecoderV2.prototype.readDsLen
  /**
   * @type {Array<ContentAttribute<any>>}
   */
  const visitedAttributions = []
  /**
   * Cached 1-element `[canonicalAttr]` wrappers parallel to `visitedAttributions`.
   * @type {Array<Array<ContentAttribute<any>>>}
   */
  const visitedSingleAttrs = []
  /**
   * @type {Array<string>}
   */
  const visitedAttrNames = []
  let lastPairId0 = -1
  let lastPairId1 = -1
  /** @type {Array<ContentAttribute<any>> | null} */
  let lastPairArr = null
  /**
   * Decode a single attribute id (reading its definition on first sight) and return its index.
   * @return {number}
   */
  const readAttrId = () => {
    const attrId = readSafeVarUint(restDecoder)
    const vLen = visitedAttributions.length
    if (attrId > vLen) {
      throw error.unexpectedCase()
    }
    if (attrId === vLen) {
      const attrNameId = readSafeVarUint(restDecoder)
      if (attrNameId > visitedAttrNames.length) {
        throw error.unexpectedCase()
      }
      if (attrNameId === visitedAttrNames.length) {
        visitedAttrNames.push(readFastVarString(restDecoder))
      }
      const rawAttr = new ContentAttribute(visitedAttrNames[attrNameId], readSafeAny(restDecoder))
      const canonicalAttr = internSingleAttr(idmap, rawAttr)
      visitedAttributions.push(canonicalAttr)
      visitedSingleAttrs.push([canonicalAttr])
    }
    return attrId
  }
  const decV2 = isStdV2 ? /** @type {{ dsCurrVal: number }} */ (/** @type {unknown} */ (decoder)) : null
  let lastClientId = 0
  for (let i = 0; i < numClients; i++) {
    let dsCurrVal = 0
    if (decV2 !== null) {
      decV2.dsCurrVal = 0
    } else {
      decoder.resetDsCurVal()
    }
    const clientDiff = readSafeVarUint(restDecoder)
    if (clientDiff > number.MAX_SAFE_INTEGER - lastClientId || (i > 0 && clientDiff === 0)) {
      throw error.unexpectedCase()
    }
    const client = lastClientId + clientDiff
    lastClientId = client
    const numberOfDeletes = readSafeVarUint(restDecoder)
    if (numberOfDeletes * 3 > arrLen - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfDeletes > 0) {
      /**
       * @type {Array<AttrRange<any>>}
       */
      const attrRanges = []
      let isSorted = true
      let prevEnd = -1
      /** @type {Array<ContentAttribute<any>> | null} */
      let prevAttrs = null
      for (let k = 0; k < numberOfDeletes; k++) {
        let rangeClock
        let rangeLen
        if (decV2 !== null) {
          const clockDiff = readSafeVarUint(restDecoder)
          if (clockDiff > number.MAX_SAFE_INTEGER - dsCurrVal) {
            decV2.dsCurrVal = dsCurrVal
            throw error.unexpectedCase()
          }
          dsCurrVal += clockDiff
          rangeClock = dsCurrVal
          const rawLen = readSafeVarUint(restDecoder)
          if (rawLen >= number.MAX_SAFE_INTEGER - dsCurrVal) {
            decV2.dsCurrVal = dsCurrVal
            throw error.unexpectedCase()
          }
          rangeLen = rawLen + 1
          dsCurrVal += rangeLen
        } else {
          rangeClock = decoder.readDsClock()
          rangeLen = decoder.readDsLen()
          if (!(rangeClock >= 0 && rangeClock <= number.MAX_SAFE_INTEGER && rangeLen > 0 && rangeLen <= number.MAX_SAFE_INTEGER - rangeClock)) {
            throw error.unexpectedCase()
          }
        }
        const attrsLen = readSafeVarUint(restDecoder)
        if (attrsLen > arrLen - restDecoder.pos) {
          if (decV2 !== null) decV2.dsCurrVal = dsCurrVal
          throw error.create('Unexpected end of array')
        }
        /**
         * @type {Array<ContentAttribute<any>>}
         */
        let attrs
        if (attrsLen === 1) {
          attrs = visitedSingleAttrs[readAttrId()]
        } else if (attrsLen === 2) {
          const id0 = readAttrId()
          const id1 = readAttrId()
          const a0 = visitedAttributions[id0]
          const a1 = visitedAttributions[id1]
          if (a0 === a1) {
            attrs = visitedSingleAttrs[id0]
          } else if (id0 === lastPairId0 && id1 === lastPairId1 && lastPairArr !== null) {
            attrs = lastPairArr
          } else {
            attrs = [a0, a1]
            lastPairId0 = id0
            lastPairId1 = id1
            lastPairArr = attrs
          }
        } else if (attrsLen === 0) {
          attrs = EMPTY_ATTRS
        } else {
          attrs = []
          /**
           * @type {Set<ContentAttribute<any>> | null}
           */
          const seenAttrs = attrsLen > 16 ? new Set() : null
          for (let j = 0; j < attrsLen; j++) {
            const attr = visitedAttributions[readAttrId()]
            if (seenAttrs !== null) {
              if (!seenAttrs.has(attr)) {
                seenAttrs.add(attr)
                attrs.push(attr)
              }
            } else if (!idmapAttrsHas(attrs, attr)) {
              attrs.push(attr)
            }
          }
        }
        if (isSorted) {
          if (k > 0 && (rangeClock < prevEnd || (rangeClock === prevEnd && prevAttrs !== null && idmapAttrsEqual(attrs, prevAttrs)))) {
            isSorted = false
          }
          prevEnd = rangeClock + rangeLen
          prevAttrs = attrs
        }
        attrRanges.push(new AttrRange(rangeClock, rangeLen, attrs))
      }
      if (decV2 !== null) {
        decV2.dsCurrVal = dsCurrVal
      }
      const ar = new AttrRanges(attrRanges)
      if (isSorted) {
        ar.sorted = true
      }
      idmap.clients.set(client, ar)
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
  if (len === 0) return EMPTY_ATTRS
  if (len === 1) {
    const attr = attrs[0]
    const interned = map.setIfUndefined(attrMapper, attr, () => internSingleAttr(dest, attr))
    return [interned]
  }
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
    const interned = map.setIfUndefined(attrMapper, attr, () => internSingleAttr(dest, attr))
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
export const diffIdMap = (set, exclude) => _diffSet(set, exclude)

export const intersectMaps = _intersectSets

/**
 * Allocation-free single-range coverage check on an already-normalized `IdRange` list:
 * returns `0` (disjoint), `1` (fully covered by one range), or `-1` (partial overlap / straddle).
 *
 * @param {Array<IdRange>} ranges
 * @param {number} clock
 * @param {number} len
 * @return {0 | 1 | -1}
 * @private
 */
export const lookupIdSetCoverageInRanges = (ranges, clock, len) => {
  if (len <= 0 || ranges.length === 0) return 0
  const idx = findRangeStartInIdRanges(ranges, clock)
  if (idx === null) return 0
  const r = ranges[idx]
  const end = clock + len
  if (r.clock >= end) return 0
  return (r.clock <= clock && end <= r.clock + r.len) ? 1 : -1
}

/**
 * Allocation-free single-range coverage check on an `IdSet`:
 * returns `0` (disjoint), `1` (fully covered by one range), or `-1` (partial overlap / straddle).
 *
 * @param {IdSet} idset
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {0 | 1 | -1}
 * @private
 */
export const getSingleIdSetCoverage = (idset, client, clock, len) => {
  if (len <= 0) return 0
  const dr = idset.clients.get(client)
  if (dr === undefined) return 0
  return lookupIdSetCoverageInRanges(dr.getIds(), clock, len)
}

/**
 * Allocation-free single-range attribute lookup on an already-normalized `AttrRange` list:
 * returns `null` (disjoint / unattributed), the `Array<ContentAttribute>` when `[clock, clock + len)`
 * lies completely inside a single `AttrRange`, or `straddleSentinel` when it straddles boundaries.
 *
 * @template T
 * @param {Array<AttrRange<any>>} ranges
 * @param {number} clock
 * @param {number} len
 * @param {T} straddleSentinel
 * @return {Array<ContentAttribute<any>> | null | T}
 * @private
 */
export const lookupIdMapAttrsInRanges = (ranges, clock, len, straddleSentinel) => {
  if (len <= 0 || ranges.length === 0) return null
  const idx = findRangeStartInIdRanges(ranges, clock)
  if (idx === null) return null
  const r = ranges[idx]
  const end = clock + len
  if (r.clock >= end) return null
  return (r.clock <= clock && end <= r.clock + r.len) ? r.attrs : straddleSentinel
}

/**
 * Allocation-free single-range attribute lookup on an `IdMap`:
 * returns `null` (disjoint / unattributed), the `Array<ContentAttribute>` when `[clock, clock + len)`
 * lies completely inside a single `AttrRange`, or `straddleSentinel` when it straddles boundaries.
 *
 * @template T
 * @param {IdMap<any>} idmap
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @param {T} straddleSentinel
 * @return {Array<ContentAttribute<any>> | null | T}
 * @private
 */
export const getSingleIdMapAttrs = (idmap, client, clock, len, straddleSentinel) => {
  if (len <= 0) return null
  const dr = idmap.clients.get(client)
  if (dr === undefined) return null
  return lookupIdMapAttrsInRanges(dr.getIds(), clock, len, straddleSentinel)
}

/**
 * Allocation-free covered length of `[clock, clock + len)` within an already-normalized sorted
 * `IdRange` / `AttrRange` array.
 *
 * @param {Array<{ clock: number, len: number }>} ranges
 * @param {number} clock
 * @param {number} len
 * @return {number}
 * @private
 */
export const coveredLengthInRanges = (ranges, clock, len) => {
  const rLen = ranges.length
  if (len <= 0 || rLen === 0) return 0
  const end = clock + len
  const first = ranges[0]
  if (end <= first.clock) return 0
  const last = ranges[rLen - 1]
  if (clock >= last.clock + last.len) return 0
  if (rLen === 1) {
    const from = first.clock < clock ? clock : first.clock
    const fEnd = first.clock + first.len
    const to = fEnd > end ? end : fEnd
    return to > from ? to - from : 0
  }
  const idx = findRangeStartInIdRanges(ranges, clock)
  if (idx === null) return 0
  const r0 = ranges[idx]
  if (r0.clock >= end) return 0
  const r0End = r0.clock + r0.len
  if (r0.clock <= clock && r0End >= end) return len
  let covered = 0
  for (let i = idx; i < rLen; i++) {
    const r = ranges[i]
    if (r.clock >= end) break
    const from = r.clock < clock ? clock : r.clock
    const rEnd = r.clock + r.len
    const to = rEnd > end ? end : rEnd
    if (to > from) covered += to - from
  }
  return covered
}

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
  /** @type {Map<ContentAttribute<any>, ContentAttribute<Attrs>>} */
  const attrMapper = new Map()
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastSrc = null
  /** @type {Array<ContentAttribute<Attrs>> | null} */
  let lastMapped = null
  idmap.clients.forEach((ranges, client) => {
    /**
     * @type {Array<AttrRange<Attrs>>}
     */
    const attrRanges = []
    const src = ranges.getIds()
    for (let i = 0; i < src.length; i++) {
      const range = src[i]
      const rAttrs = range.attrs
      if (predicate(rAttrs)) {
        /** @type {Array<ContentAttribute<Attrs>>} */
        let mappedAttrs
        if (rAttrs.length === 0) {
          mappedAttrs = EMPTY_ATTRS
        } else if (rAttrs === lastSrc && lastMapped !== null) {
          mappedAttrs = lastMapped
        } else {
          mappedAttrs = mapAttrsWithCache(filtered, attrMapper, rAttrs)
          lastSrc = rAttrs
          lastMapped = mappedAttrs
        }
        const len = attrRanges.length
        if (len > 0) {
          const prev = attrRanges[len - 1]
          if (prev.clock + prev.len === range.clock && idmapAttrsEqual(prev.attrs, mappedAttrs)) {
            attrRanges[len - 1] = new AttrRange(prev.clock, prev.len + range.len, prev.attrs)
            continue
          }
        }
        attrRanges.push(new AttrRange(range.clock, range.len, mappedAttrs))
      }
    }
    if (attrRanges.length > 0) {
      const ar = new AttrRanges(attrRanges)
      ar.sorted = true
      filtered.clients.set(client, ar)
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
