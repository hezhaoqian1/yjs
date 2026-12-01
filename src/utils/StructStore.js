import * as error from 'lib0/error'
import { Skip, createSkipRaw } from '../structs/Skip.js'
import { createDeleteSetFromStructStore, createIdSet, IdRange, IdRanges } from './ids.js'
import { findIndexSS, splitStruct } from './transaction-helpers.js'

const BTREE_MAX_LEAF = 128
const BTREE_BUILD_LEAF = 64
const BTREE_MAX_NODE = 64
const BTREE_BUILD_NODE = 32
const PROMOTE_MIN_SHIFT = 256
const ANCHOR_SHIFT = 5
const ANCHOR_MASK = 31
const ANCHOR_MIN_LEN = 64
const MAX_UINT32 = 0xffffffff
const PRESIZE_MIN_LEN = 64
const PRESIZE_MAX_LEN = 4 * 1024 * 1024

/**
 * Allocate an exact-capacity `PACKED_ELEMENTS` array initialized with `null` (never
 * `HOLEY_ELEMENTS` or dictionary mode).
 *
 * @param {number} cap
 * @return {Array<GC|Item|Skip>}
 */
const allocPackedArray = cap => new Array(cap).fill(null)

/**
 * Zero-allocation module-level scratch pair bridging `StructStore._resolveOriginsPairRaw` to
 * `getMissing`. Written ONLY immediately before returning `true` and immediately cleared to
 * `null` by `getMissing` (zero retained `Item`/`GC` references).
 *
 * @type {{ left: Item | GC | null, right: Item | GC | null }}
 */
export const _originPair = { left: null, right: null }

/**
 * Pure-integer binary search for `clock` within sorted `structs[lo..hi]`.
 *
 * @param {Array<GC|Item|Skip>} structs
 * @param {number} clock
 * @param {number} lo
 * @param {number} hi
 * @return {number}
 */
const findIndexRange = (structs, clock, lo, hi) => {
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
 * Pure-integer binary search inside a `StructLeafNode` with an O(1) tail fast path.
 *
 * @param {Array<GC|Item|Skip>} items
 * @param {number} clock
 * @return {number}
 */
const findIndexLeaf = (items, clock) => {
  const hi = items.length - 1
  if (hi < 0) {
    throw error.unexpectedCase()
  }
  const last = items[hi]
  const lastClock = last._clock
  if (clock >= lastClock) {
    if (clock < lastClock + last.length) {
      return hi
    }
    throw error.unexpectedCase()
  }
  return findIndexRange(items, clock, 0, hi - 1)
}

class StructLeafNode {
  /**
   * @param {Array<GC|Item|Skip>} items
   * @param {StructLeafNode | null} next
   */
  constructor (items, next) {
    this.isLeaf = true
    this.items = items
    this.next = next
  }
}

class StructInternalNode {
  /**
   * @param {Array<number>} keys
   * @param {Array<StructLeafNode | StructInternalNode>} children
   */
  constructor (keys, children) {
    this.isLeaf = false
    this.keys = keys
    this.children = children
  }
}

/**
 * Replace one or more contiguous `Skip` structs in a flat sorted client array covering
 * `[struct._clock, struct._clock + struct.length)` with `[leftSkip?, struct, rightSkip?]`.
 *
 * @param {Array<GC|Item|Skip>} structs
 * @param {number} index
 * @param {number} endIdx
 * @param {GC|Item|Skip} struct
 */
const replaceFlatSkipRange = (structs, index, endIdx, struct) => {
  const skip = structs[index]
  const lastSkip = structs[endIdx]
  const client = struct._client
  const structEnd = struct._clock + struct.length
  const diffStart = struct._clock - skip._clock
  const diffEnd = lastSkip._clock + lastSkip.length - structEnd
  const delCount = endIdx - index + 1
  if (diffStart > 0 && diffEnd > 0) {
    const leftSkip = createSkipRaw(client, skip._clock, diffStart)
    const rightSkip = createSkipRaw(client, structEnd, diffEnd)
    if (delCount === 3) {
      structs[index] = leftSkip
      structs[index + 1] = struct
      structs[index + 2] = rightSkip
    } else {
      structs[index] = leftSkip
      structs.splice(index + 1, delCount - 1, struct, rightSkip)
    }
  } else if (diffStart > 0) {
    const leftSkip = createSkipRaw(client, skip._clock, diffStart)
    if (delCount === 2) {
      structs[index] = leftSkip
      structs[index + 1] = struct
    } else {
      structs[index] = leftSkip
      structs.splice(index + 1, delCount - 1, struct)
    }
  } else if (diffEnd > 0) {
    const rightSkip = createSkipRaw(client, structEnd, diffEnd)
    if (delCount === 2) {
      structs[index] = struct
      structs[index + 1] = rightSkip
    } else {
      structs[index] = struct
      structs.splice(index + 1, delCount - 1, rightSkip)
    }
  } else {
    structs[index] = struct
    if (delCount > 1) {
      structs.splice(index + 1, delCount - 1)
    }
  }
}

/**
 * Bounded replacement of contiguous `Skip` structs `[index..endIdx]` inside a pre-sized flat
 * array `structs[0..len-1]` (where `len < structs.length`). Shifts only the active tail
 * `[endIdx + 1 .. len - 1]`. Returns the new logical length, or `-1` if `newLen > structs.length`
 * (caller trims `structs.length = len`, clears `exactFit`, and falls back to `replaceFlatSkipRange`).
 *
 * @param {Array<GC|Item|Skip>} structs
 * @param {number} len
 * @param {number} index
 * @param {number} endIdx
 * @param {GC|Item|Skip} struct
 * @return {number}
 */
const replaceFlatSkipRangeBounded = (structs, len, index, endIdx, struct) => {
  const skip = structs[index]
  const lastSkip = structs[endIdx]
  const client = struct._client
  const structEnd = struct._clock + struct.length
  const diffStart = struct._clock - skip._clock
  const diffEnd = lastSkip._clock + lastSkip.length - structEnd
  const delCount = endIdx - index + 1
  const repCount = 1 + (diffStart > 0 ? 1 : 0) + (diffEnd > 0 ? 1 : 0)
  const delta = repCount - delCount
  const newLen = len + delta
  if (newLen > structs.length) {
    return -1
  }
  if (delta > 0) {
    for (let k = len - 1; k > endIdx; k--) {
      structs[k + delta] = structs[k]
    }
  } else if (delta < 0) {
    for (let k = endIdx + 1; k < len; k++) {
      structs[k + delta] = structs[k]
    }
    const raw = /** @type {Array<GC|Item|Skip|null>} */ (structs)
    for (let k = newLen; k < len; k++) {
      raw[k] = null
    }
  }
  if (diffStart > 0 && diffEnd > 0) {
    structs[index] = createSkipRaw(client, skip._clock, diffStart)
    structs[index + 1] = struct
    structs[index + 2] = createSkipRaw(client, structEnd, diffEnd)
  } else if (diffStart > 0) {
    structs[index] = createSkipRaw(client, skip._clock, diffStart)
    structs[index + 1] = struct
  } else if (diffEnd > 0) {
    structs[index] = struct
    structs[index + 1] = createSkipRaw(client, structEnd, diffEnd)
  } else {
    structs[index] = struct
  }
  return newLen
}

/**
 * Append/split-only B+Tree used transiently during `StructStore` batch integration when a client
 * hits mid-array splice pressure (`Skip` replacements or `Item.split` bombs). Because every
 * mutation only appends at the right end or partitions an existing clock interval `[a, b)` into
 * contiguous sub-intervals covering `[a, b)`, existing node start keys never change and nodes
 * never underflow. Flattened back to an exact-sized flat Array in `endBatch()`.
 */
class StructBTree {
  /**
   * @param {StructLeafNode | StructInternalNode} root
   * @param {StructLeafNode} firstLeaf
   * @param {StructLeafNode} lastLeaf
   * @param {number} count
   * @param {number} clock
   */
  constructor (root, firstLeaf, lastLeaf, count, clock) {
    this.root = root
    this.firstLeaf = firstLeaf
    this.lastLeaf = lastLeaf
    this.count = count
    this.clock = clock
    /** @type {StructLeafNode} */
    this._mruLeaf = lastLeaf
    this._mruIdx = lastLeaf.items.length - 1
    /** @type {Array<StructInternalNode>} */
    this._pathNodes = []
    /** @type {Array<number>} */
    this._pathIdx = []
  }

  /**
   * Build in O(L) from a non-empty contiguous sorted array slice `structs[0..len-1]`.
   *
   * @param {Array<GC|Item|Skip>} structs
   * @param {number} [len=structs.length]
   * @return {StructBTree}
   */
  static fromArray (structs, len = structs.length) {
    let source = structs
    for (let i = 1; i < len; i++) {
      if (source[i - 1].constructor === Skip && source[i].constructor === Skip) {
        /** @type {Array<GC|Item|Skip>} */
        const normalized = []
        let j = 0
        while (j < len) {
          const s = source[j]
          if (s.constructor === Skip) {
            let totalLen = s.length
            while (j + 1 < len && source[j + 1].constructor === Skip) {
              j++
              totalLen += source[j].length
            }
            normalized.push(totalLen === s.length ? s : createSkipRaw(s._client, s._clock, totalLen))
          } else {
            normalized.push(s)
          }
          j++
        }
        source = normalized
        len = source.length
        break
      }
    }
    const last = source[len - 1]
    const clock = last._clock + last.length
    /** @type {Array<StructLeafNode>} */
    const leaves = []
    for (let i = 0; i < len; i += BTREE_BUILD_LEAF) {
      const end = i + BTREE_BUILD_LEAF < len ? i + BTREE_BUILD_LEAF : len
      leaves.push(new StructLeafNode(source.slice(i, end), null))
    }
    for (let i = 0; i < leaves.length - 1; i++) {
      leaves[i].next = leaves[i + 1]
    }
    const firstLeaf = leaves[0]
    const lastLeaf = leaves[leaves.length - 1]
    /** @type {Array<StructLeafNode | StructInternalNode>} */
    let level = leaves
    /** @type {Array<number>} */
    let levelKeys = new Array(leaves.length)
    for (let i = 0; i < leaves.length; i++) {
      levelKeys[i] = leaves[i].items[0]._clock
    }
    while (level.length > 1) {
      /** @type {Array<StructInternalNode>} */
      const nextLevel = []
      /** @type {Array<number>} */
      const nextKeys = []
      const n = level.length
      for (let i = 0; i < n; i += BTREE_BUILD_NODE) {
        let end = i + BTREE_BUILD_NODE < n ? i + BTREE_BUILD_NODE : n
        // Avoid 1-child trailing internal node by absorbing it into the previous node
        if (n - end === 1) {
          end = n
        }
        nextLevel.push(new StructInternalNode(levelKeys.slice(i, end), level.slice(i, end)))
        nextKeys.push(levelKeys[i])
        if (end === n) break
      }
      level = nextLevel
      levelKeys = nextKeys
    }
    return new StructBTree(level[0], firstLeaf, lastLeaf, len, clock)
  }

  /**
   * Descend to leaf containing `clock` without recording ancestor path (hot read path).
   *
   * @param {number} clock
   * @return {StructLeafNode}
   */
  _findLeafRead (clock) {
    const lastLeaf = this.lastLeaf
    if (clock >= lastLeaf.items[0]._clock) {
      return lastLeaf
    }
    const mruLeaf = this._mruLeaf
    if (mruLeaf !== lastLeaf) {
      const mItems = mruLeaf.items
      if (clock >= mItems[0]._clock) {
        const mLast = mItems[mItems.length - 1]
        if (clock < mLast._clock + mLast.length) {
          return mruLeaf
        }
        const nextLeaf = mruLeaf.next
        if (nextLeaf !== null) {
          const nItems = nextLeaf.items
          if (clock >= nItems[0]._clock) {
            const nLast = nItems[nItems.length - 1]
            if (clock < nLast._clock + nLast.length) {
              this._mruLeaf = nextLeaf
              this._mruIdx = 0
              return nextLeaf
            }
          }
        }
      }
    }
    /** @type {StructLeafNode | StructInternalNode} */
    let node = this.root
    while (!node.isLeaf) {
      const inode = /** @type {StructInternalNode} */ (node)
      const keys = inode.keys
      let lo = 0
      let hi = keys.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1
        if (keys[mid] <= clock) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      node = inode.children[lo]
    }
    const leaf = /** @type {StructLeafNode} */ (node)
    this._mruLeaf = leaf
    return leaf
  }

  /**
   * Locate `clock` inside `leaf` using O(1) tail/MRU hints before pure-integer binary search.
   *
   * @param {StructLeafNode} leaf
   * @param {number} clock
   * @return {number}
   */
  _findIndexInLeaf (leaf, clock) {
    const items = leaf.items
    const len = items.length
    if (leaf === this.lastLeaf) {
      const lastIdx = len - 1
      const last = items[lastIdx]
      if (clock >= last._clock && clock < last._clock + last.length) {
        return lastIdx
      }
      if (leaf !== this._mruLeaf) {
        return findIndexLeaf(items, clock)
      }
    }
    if (leaf === this._mruLeaf) {
      const h = this._mruIdx
      if (h >= 0 && h < len) {
        const s = items[h]
        if (clock >= s._clock) {
          if (clock < s._clock + s.length) {
            return h
          }
          if (h + 1 < len) {
            const s1 = items[h + 1]
            if (clock >= s1._clock && clock < s1._clock + s1.length) {
              this._mruIdx = h + 1
              return h + 1
            }
          }
        } else if (h > 0) {
          const s0 = items[h - 1]
          if (clock >= s0._clock && clock < s0._clock + s0.length) {
            this._mruIdx = h - 1
            return h - 1
          }
        }
      }
      const idx = findIndexLeaf(items, clock)
      this._mruIdx = idx
      return idx
    }
    const idx = findIndexLeaf(items, clock)
    this._mruLeaf = leaf
    this._mruIdx = idx
    return idx
  }

  /**
   * Descend to leaf containing `clock`, recording ancestor path in reusable buffers.
   *
   * @param {number} clock
   * @return {StructLeafNode}
   */
  _findLeafWithPath (clock) {
    const pathNodes = this._pathNodes
    const pathIdx = this._pathIdx
    pathNodes.length = 0
    pathIdx.length = 0
    /** @type {StructLeafNode | StructInternalNode} */
    let node = this.root
    while (!node.isLeaf) {
      const inode = /** @type {StructInternalNode} */ (node)
      const keys = inode.keys
      let lo = 0
      let hi = keys.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1
        if (keys[mid] <= clock) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      pathNodes.push(inode)
      pathIdx.push(lo)
      node = inode.children[lo]
    }
    return /** @type {StructLeafNode} */ (node)
  }

  /**
   * Split an overflowing leaf and propagate splits upward.
   *
   * @param {StructLeafNode} leaf
   */
  _splitLeaf (leaf) {
    const items = leaf.items
    const mid = items.length >>> 1
    const rightItems = items.splice(mid)
    const rightLeaf = new StructLeafNode(rightItems, leaf.next)
    leaf.next = rightLeaf
    if (this.lastLeaf === leaf) {
      this.lastLeaf = rightLeaf
    }
    if (this._mruLeaf === leaf && this._mruIdx >= mid) {
      this._mruLeaf = rightLeaf
      this._mruIdx -= mid
    }
    /** @type {StructLeafNode | StructInternalNode} */
    let newChild = rightLeaf
    let newKey = rightItems[0]._clock
    const pathNodes = this._pathNodes
    const pathIdx = this._pathIdx
    for (let depth = pathNodes.length - 1; depth >= 0; depth--) {
      const parent = pathNodes[depth]
      const insertPos = pathIdx[depth] + 1
      parent.keys.splice(insertPos, 0, newKey)
      parent.children.splice(insertPos, 0, newChild)
      if (parent.children.length <= BTREE_MAX_NODE) {
        return
      }
      const pmid = parent.children.length >>> 1
      const rightKeys = parent.keys.splice(pmid)
      const rightChildren = parent.children.splice(pmid)
      newChild = new StructInternalNode(rightKeys, rightChildren)
      newKey = rightKeys[0]
    }
    const leftKey = this.root.isLeaf
      ? /** @type {StructLeafNode} */ (this.root).items[0]._clock
      : /** @type {StructInternalNode} */ (this.root).keys[0]
    this.root = new StructInternalNode([leftKey, newKey], [this.root, newChild])
  }

  /**
   * @param {number} clock
   * @return {GC|Item|Skip}
   */
  get (clock) {
    const leaf = this._findLeafRead(clock)
    return leaf.items[this._findIndexInLeaf(leaf, clock)]
  }

  /**
   * Read-only lookup returning the `Item | GC` covering `clock`, or `null` if out of bounds
   * (including negative/`NaN`) or covered by a `Skip`.
   *
   * @param {number} clock
   * @return {Item | GC | null}
   */
  getNonSkip (clock) {
    if (!(clock >= this.firstLeaf.items[0]._clock && clock < this.clock)) {
      return null
    }
    const leaf = this._findLeafRead(clock)
    const s = leaf.items[this._findIndexInLeaf(leaf, clock)]
    return s.constructor === Skip ? null : /** @type {Item | GC} */ (s)
  }

  /**
   * @param {GC|Item|Skip} struct
   */
  add (struct) {
    if (struct._client > 0x3fffffff) {
      struct._client = this.firstLeaf.items[0]._client
    }
    if (struct._clock === this.clock) {
      const lastLeaf = this.lastLeaf
      if (lastLeaf.items.length < BTREE_MAX_LEAF) {
        lastLeaf.items.push(struct)
        this.count++
        this.clock = struct._clock + struct.length
        return
      }
      // Record rightmost spine only on 1-in-64 leaf overflow
      const pathNodes = this._pathNodes
      const pathIdx = this._pathIdx
      pathNodes.length = 0
      pathIdx.length = 0
      /** @type {StructLeafNode | StructInternalNode} */
      let node = this.root
      while (!node.isLeaf) {
        const inode = /** @type {StructInternalNode} */ (node)
        const lastPos = inode.children.length - 1
        pathNodes.push(inode)
        pathIdx.push(lastPos)
        node = inode.children[lastPos]
      }
      lastLeaf.items.push(struct)
      this.count++
      this.clock = struct._clock + struct.length
      this._splitLeaf(lastLeaf)
      return
    }
    // Replace integrated Skip in O(log_B N) via read-only descent (record path only on overflow)
    const leaf = this._findLeafRead(struct._clock)
    const items = leaf.items
    const idx = findIndexLeaf(items, struct._clock)
    const skip = items[idx]
    const diffStart = struct._clock - skip._clock
    const diffEnd = skip._clock + skip.length - struct._clock - struct.length
    if (diffEnd < 0) {
      // Defensive fallback if split adjacent Skips ever exist inside the tree: coalesce and replace cleanly.
      const flat = this.toArray()
      const fIdx = findIndexSS(flat, struct._clock)
      const structEnd = struct._clock + struct.length
      let fEndIdx = fIdx
      while (flat[fEndIdx]._clock + flat[fEndIdx].length < structEnd && fEndIdx + 1 < flat.length) {
        fEndIdx++
      }
      replaceFlatSkipRange(flat, fIdx, fEndIdx, struct)
      const rebuilt = StructBTree.fromArray(flat)
      this.root = rebuilt.root
      this.firstLeaf = rebuilt.firstLeaf
      this.lastLeaf = rebuilt.lastLeaf
      this.count = rebuilt.count
      this.clock = rebuilt.clock
      this._mruLeaf = rebuilt.lastLeaf
      this._mruIdx = rebuilt.lastLeaf.items.length - 1
      return
    }
    const client = struct._client
    if (diffStart > 0 && diffEnd > 0) {
      items[idx] = createSkipRaw(client, skip._clock, diffStart)
      items.splice(idx + 1, 0, struct, createSkipRaw(client, struct._clock + struct.length, diffEnd))
      this.count += 2
    } else if (diffStart > 0) {
      items[idx] = createSkipRaw(client, skip._clock, diffStart)
      items.splice(idx + 1, 0, struct)
      this.count++
    } else if (diffEnd > 0) {
      items[idx] = struct
      items.splice(idx + 1, 0, createSkipRaw(client, struct._clock + struct.length, diffEnd))
      this.count++
    } else {
      items[idx] = struct
    }
    this._mruLeaf = leaf
    this._mruIdx = diffStart > 0 ? idx + 1 : idx
    if (items.length > BTREE_MAX_LEAF) {
      this._findLeafWithPath(items[0]._clock)
      this._splitLeaf(leaf)
    }
  }

  /**
   * @param {Transaction} transaction
   * @param {number} clock
   * @return {Item}
   */
  getCleanStart (transaction, clock) {
    const leaf = this._findLeafRead(clock)
    const items = leaf.items
    const idx = this._findIndexInLeaf(leaf, clock)
    const struct = items[idx]
    if (struct._clock < clock) {
      const right = splitStruct(transaction, struct, clock - struct._clock)
      items.splice(idx + 1, 0, right)
      this.count++
      this._mruLeaf = leaf
      this._mruIdx = idx + 1
      if (items.length > BTREE_MAX_LEAF) {
        this._findLeafWithPath(items[0]._clock)
        this._splitLeaf(leaf)
      }
      return /** @type {Item} */ (right)
    }
    return /** @type {Item} */ (struct)
  }

  /**
   * @param {Transaction} transaction
   * @param {number} clock
   * @return {Item}
   */
  getCleanEnd (transaction, clock) {
    const leaf = this._findLeafRead(clock)
    const items = leaf.items
    const idx = this._findIndexInLeaf(leaf, clock)
    const struct = items[idx]
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1)
      items.splice(idx + 1, 0, right)
      this.count++
      this._mruLeaf = leaf
      this._mruIdx = idx
      if (items.length > BTREE_MAX_LEAF) {
        this._findLeafWithPath(items[0]._clock)
        this._splitLeaf(leaf)
      }
    }
    return /** @type {Item} */ (struct)
  }

  /**
   * Fused bounds + non-Skip check + `getCleanStart`. Returns `null` without mutating if
   * out-of-bounds or covered by a `Skip`. Splits both `Item` and `GC`.
   *
   * @param {Transaction} transaction
   * @param {number} clock
   * @return {Item | GC | null}
   */
  resolveCleanStart (transaction, clock) {
    if (!(clock >= this.firstLeaf.items[0]._clock && clock < this.clock)) {
      return null
    }
    const leaf = this._findLeafRead(clock)
    const items = leaf.items
    const idx = this._findIndexInLeaf(leaf, clock)
    const struct = items[idx]
    if (struct.constructor === Skip) {
      return null
    }
    if (struct._clock < clock) {
      const right = splitStruct(transaction, struct, clock - struct._clock)
      items.splice(idx + 1, 0, right)
      this.count++
      this._mruLeaf = leaf
      this._mruIdx = idx + 1
      if (items.length > BTREE_MAX_LEAF) {
        this._findLeafWithPath(items[0]._clock)
        this._splitLeaf(leaf)
      }
      return /** @type {Item | GC} */ (right)
    }
    return /** @type {Item | GC} */ (struct)
  }

  /**
   * Fused bounds + non-Skip check + `getCleanEnd`. Returns `null` without mutating if
   * out-of-bounds or covered by a `Skip`. Never splits `GC` structs.
   *
   * @param {Transaction} transaction
   * @param {number} clock
   * @return {Item | GC | null}
   */
  resolveCleanEnd (transaction, clock) {
    if (!(clock >= this.firstLeaf.items[0]._clock && clock < this.clock)) {
      return null
    }
    const leaf = this._findLeafRead(clock)
    const items = leaf.items
    const idx = this._findIndexInLeaf(leaf, clock)
    const struct = items[idx]
    if (struct.constructor === Skip) {
      return null
    }
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1)
      items.splice(idx + 1, 0, right)
      this.count++
      this._mruLeaf = leaf
      this._mruIdx = idx
      if (items.length > BTREE_MAX_LEAF) {
        this._findLeafWithPath(items[0]._clock)
        this._splitLeaf(leaf)
      }
    }
    return /** @type {Item | GC} */ (struct)
  }

  /**
   * Fused same-client atomic resolution of `(originClock, rightOriginClock)`.
   * Guarantees zero dirty splits on miss and exact `origin -> rightOrigin` priority.
   *
   * @param {Transaction} transaction
   * @param {number} originClock
   * @param {number} rightOriginClock
   * @param {ID} missingOut
   * @param {number} client
   * @return {boolean}
   */
  resolveOriginsPair (transaction, originClock, rightOriginClock, missingOut, client) {
    const firstClock = this.firstLeaf.items[0]._clock
    if (!(originClock >= firstClock && originClock < this.clock)) {
      missingOut.client = client
      missingOut.clock = originClock
      return false
    }
    const leftLeaf = this._findLeafRead(originClock)
    const leftItems = leftLeaf.items
    const leftIdx = this._findIndexInLeaf(leftLeaf, originClock)
    const leftStruct = leftItems[leftIdx]
    if (leftStruct.constructor === Skip) {
      missingOut.client = client
      missingOut.clock = originClock
      return false
    }
    if (!(rightOriginClock >= firstClock && rightOriginClock < this.clock)) {
      missingOut.client = client
      missingOut.clock = rightOriginClock
      return false
    }
    const leftNeedsSplit = originClock !== leftStruct._clock + leftStruct.length - 1 && leftStruct.isItem
    // O(1) adjacent fast path
    if (!leftNeedsSplit && leftIdx + 1 < leftItems.length) {
      const nextS = leftItems[leftIdx + 1]
      if (rightOriginClock >= nextS._clock && rightOriginClock < nextS._clock + nextS.length) {
        if (nextS.constructor === Skip) {
          missingOut.client = client
          missingOut.clock = rightOriginClock
          return false
        }
        if (nextS._clock < rightOriginClock) {
          const rightHalf = splitStruct(transaction, nextS, rightOriginClock - nextS._clock)
          leftItems.splice(leftIdx + 2, 0, rightHalf)
          this.count++
          this._mruLeaf = leftLeaf
          this._mruIdx = leftIdx + 2
          if (leftItems.length > BTREE_MAX_LEAF) {
            this._findLeafWithPath(leftItems[0]._clock)
            this._splitLeaf(leftLeaf)
          }
          _originPair.left = /** @type {Item | GC} */ (leftStruct)
          _originPair.right = /** @type {Item | GC} */ (rightHalf)
          return true
        }
        _originPair.left = /** @type {Item | GC} */ (leftStruct)
        _originPair.right = /** @type {Item | GC} */ (nextS)
        return true
      }
    }
    // Same-struct fast path (already proven non-Skip)
    if (rightOriginClock >= leftStruct._clock && rightOriginClock < leftStruct._clock + leftStruct.length) {
      if (leftNeedsSplit) {
        const rightHalf = /** @type {Item} */ (leftStruct).split(transaction, originClock - leftStruct._clock + 1)
        leftItems.splice(leftIdx + 1, 0, rightHalf)
        this.count++
        this._mruLeaf = leftLeaf
        this._mruIdx = leftIdx + 1
        if (leftItems.length > BTREE_MAX_LEAF) {
          this._findLeafWithPath(leftItems[0]._clock)
          this._splitLeaf(leftLeaf)
        }
        if (rightOriginClock === originClock + 1) {
          _originPair.left = /** @type {Item} */ (leftStruct)
          _originPair.right = rightHalf
          return true
        }
        const rightRes = this.getCleanStart(transaction, rightOriginClock)
        _originPair.left = /** @type {Item} */ (leftStruct)
        _originPair.right = rightRes
        return true
      }
      if (leftStruct._clock < rightOriginClock) {
        const rightHalf = splitStruct(transaction, leftStruct, rightOriginClock - leftStruct._clock)
        leftItems.splice(leftIdx + 1, 0, rightHalf)
        this.count++
        this._mruLeaf = leftLeaf
        this._mruIdx = leftIdx + 1
        if (leftItems.length > BTREE_MAX_LEAF) {
          this._findLeafWithPath(leftItems[0]._clock)
          this._splitLeaf(leftLeaf)
        }
        _originPair.left = /** @type {Item | GC} */ (leftStruct)
        _originPair.right = /** @type {Item | GC} */ (rightHalf)
        return true
      }
      _originPair.left = /** @type {Item | GC} */ (leftStruct)
      _originPair.right = /** @type {Item | GC} */ (leftStruct)
      return true
    }
    // General read-only check for rightOrigin BEFORE splitting leftStruct (zero dirty splits!)
    const rightLeaf = this._findLeafRead(rightOriginClock)
    const rightItems = rightLeaf.items
    const rightIdx = this._findIndexInLeaf(rightLeaf, rightOriginClock)
    const rightCand = rightItems[rightIdx]
    if (rightCand.constructor === Skip) {
      missingOut.client = client
      missingOut.clock = rightOriginClock
      return false
    }
    if (!leftNeedsSplit) {
      if (rightCand._clock < rightOriginClock) {
        const rightHalf = splitStruct(transaction, rightCand, rightOriginClock - rightCand._clock)
        rightItems.splice(rightIdx + 1, 0, rightHalf)
        this.count++
        this._mruLeaf = rightLeaf
        this._mruIdx = rightIdx + 1
        if (rightItems.length > BTREE_MAX_LEAF) {
          this._findLeafWithPath(rightItems[0]._clock)
          this._splitLeaf(rightLeaf)
        }
        _originPair.left = /** @type {Item | GC} */ (leftStruct)
        _originPair.right = /** @type {Item | GC} */ (rightHalf)
        return true
      }
      _originPair.left = /** @type {Item | GC} */ (leftStruct)
      _originPair.right = /** @type {Item | GC} */ (rightCand)
      return true
    }
    // Both proven non-Skip; split left then right in exact original order.
    const leftRes = this.getCleanEnd(transaction, originClock)
    const rightRes = this.getCleanStart(transaction, rightOriginClock)
    _originPair.left = leftRes
    _originPair.right = rightRes
    return true
  }

  /**
   * Flatten into exact-sized contiguous Array in O(N).
   *
   * @return {Array<GC|Item|Skip>}
   */
  toArray () {
    const out = allocPackedArray(this.count)
    let pos = 0
    /** @type {StructLeafNode | null} */
    let leaf = this.firstLeaf
    while (leaf !== null) {
      const items = leaf.items
      for (let i = 0; i < items.length; i++) {
        out[pos++] = items[i]
      }
      leaf = leaf.next
    }
    return out
  }
}

/**
 * Transient per-client batch lookup accelerator for unpromoted flat `StructStore` arrays.
 * Combines an O(1) MRU index hint with a lazily grown stride-32 compact clock anchor table
 * (`Uint32Array`, automatically upgrading to `Float64Array` on `> 0xFFFFFFFF` clocks).
 */
class ClientBatchIndex {
  /**
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @param {number} [len=structs.length]
   * @param {boolean} [exactFit=false]
   */
  constructor (client, structs, len = structs.length, exactFit = false) {
    this.client = client
    this.structs = structs
    this.len = len
    this.exactFit = exactFit
    this.mruIdx = len - 1
    /** @type {Uint32Array | Float64Array | null} */
    this.anchors = null
    this.anchorLen = 0
    this.isFloat64 = false
  }
}

/**
 * Insert a split right-half struct at `insertPos` inside a batch-indexed flat client array.
 * Shifts only the active prefix `[insertPos .. bidx.len - 1]` when pre-sized capacity remains;
 * otherwise falls back to `Array#splice` and clears `bidx.exactFit`.
 *
 * @param {ClientBatchIndex} bidx
 * @param {number} insertPos
 * @param {GC|Item|Skip} right
 */
const insertAtBatch = (bidx, insertPos, right) => {
  const structs = bidx.structs
  const len = bidx.len
  if (len < structs.length) {
    for (let k = len; k > insertPos; k--) {
      structs[k] = structs[k - 1]
    }
    structs[insertPos] = right
    bidx.len = len + 1
  } else {
    structs.splice(insertPos, 0, right)
    bidx.len = len + 1
    bidx.exactFit = false
  }
}

/**
 * Monomorphic `Uint32Array` upper-bound search: largest `b` in `[0..count-1]` with `anchors[b] <= clock`.
 *
 * @param {Uint32Array} anchors
 * @param {number} count
 * @param {number} clock
 * @return {number}
 */
const findAnchorU32 = (anchors, count, clock) => {
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (anchors[mid] <= clock) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return lo
}

/**
 * Monomorphic `Float64Array` upper-bound search: largest `b` in `[0..count-1]` with `anchors[b] <= clock`.
 *
 * @param {Float64Array} anchors
 * @param {number} count
 * @param {number} clock
 * @return {number}
 */
const findAnchorF64 = (anchors, count, clock) => {
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (anchors[mid] <= clock) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return lo
}

/**
 * Lazily populate or extend `bidx.anchors` up to `((bidx.len - 1) >>> ANCHOR_SHIFT) + 1`,
 * upgrading from `Uint32Array` to `Float64Array` whenever any anchor clock exceeds `0xFFFFFFFF`.
 *
 * @param {ClientBatchIndex} bidx
 */
const syncAnchors = bidx => {
  const structs = bidx.structs
  const len = bidx.len
  const needed = ((len - 1) >>> ANCHOR_SHIFT) + 1
  const curLen = bidx.anchorLen
  if (curLen >= needed) {
    return
  }
  const needF64 = bidx.isFloat64 || structs[(needed - 1) << ANCHOR_SHIFT]._clock > MAX_UINT32
  if (bidx.anchors === null) {
    let cap = 64
    while (cap < needed) {
      cap *= 2
    }
    bidx.anchors = needF64 ? new Float64Array(cap) : new Uint32Array(cap)
    bidx.isFloat64 = needF64
  } else if (needF64 && !bidx.isFloat64) {
    const old = /** @type {Uint32Array} */ (bidx.anchors)
    let cap = old.length
    while (cap < needed) {
      cap *= 2
    }
    const next = new Float64Array(cap)
    for (let i = 0; i < curLen; i++) {
      next[i] = old[i]
    }
    bidx.anchors = next
    bidx.isFloat64 = true
  } else if (bidx.anchors.length < needed) {
    let cap = bidx.anchors.length
    while (cap < needed) {
      cap *= 2
    }
    if (bidx.isFloat64) {
      const old = /** @type {Float64Array} */ (bidx.anchors)
      const next = new Float64Array(cap)
      next.set(old.subarray(0, curLen))
      bidx.anchors = next
    } else {
      const old = /** @type {Uint32Array} */ (bidx.anchors)
      const next = new Uint32Array(cap)
      next.set(old.subarray(0, curLen))
      bidx.anchors = next
    }
  }
  if (bidx.isFloat64) {
    const arr = /** @type {Float64Array} */ (bidx.anchors)
    for (let b = curLen; b < needed; b++) {
      arr[b] = structs[b << ANCHOR_SHIFT]._clock
    }
  } else {
    const arr = /** @type {Uint32Array} */ (bidx.anchors)
    for (let b = curLen; b < needed; b++) {
      arr[b] = structs[b << ANCHOR_SHIFT]._clock
    }
  }
  bidx.anchorLen = needed
}

/**
 * Batch-mode flat-array lookup using O(1) tail + MRU hints and a stride-32 compact clock anchor
 * table. Precondition: `bidx.structs[0]._clock <= clock < last._clock + last.length`.
 *
 * @param {ClientBatchIndex} bidx
 * @param {number} clock
 * @return {number}
 */
const findIndexBatch = (bidx, clock) => {
  const structs = bidx.structs
  const len = bidx.len
  const lastIdx = len - 1
  const last = structs[lastIdx]
  if (clock >= last._clock) {
    if (clock < last._clock + last.length) {
      return lastIdx
    }
    throw error.unexpectedCase()
  }
  const h = bidx.mruIdx
  if (h >= 0 && h < lastIdx) {
    const s = structs[h]
    if (clock >= s._clock) {
      if (clock < s._clock + s.length) {
        return h
      }
      if (h + 1 < lastIdx) {
        const s1 = structs[h + 1]
        if (clock >= s1._clock && clock < s1._clock + s1.length) {
          bidx.mruIdx = h + 1
          return h + 1
        }
      }
    } else if (h > 0) {
      const s0 = structs[h - 1]
      if (clock >= s0._clock && clock < s0._clock + s0.length) {
        bidx.mruIdx = h - 1
        return h - 1
      }
    }
  } else if (lastIdx > 0) {
    const prevIdx = lastIdx - 1
    const sPrev = structs[prevIdx]
    if (clock >= sPrev._clock && clock < sPrev._clock + sPrev.length) {
      bidx.mruIdx = prevIdx
      return prevIdx
    }
  }
  if (len < ANCHOR_MIN_LEN) {
    const idx = findIndexRange(structs, clock, 0, lastIdx - 1)
    bidx.mruIdx = idx
    return idx
  }
  if (bidx.anchorLen < (((len - 1) >>> ANCHOR_SHIFT) + 1)) {
    syncAnchors(bidx)
  }
  const b = bidx.isFloat64
    ? findAnchorF64(/** @type {Float64Array} */ (bidx.anchors), bidx.anchorLen, clock)
    : findAnchorU32(/** @type {Uint32Array} */ (bidx.anchors), bidx.anchorLen, clock)
  const lo = b << ANCHOR_SHIFT
  const hiCand = lo + ANCHOR_MASK
  const hi = hiCand < lastIdx ? hiCand : lastIdx - 1
  const idx = findIndexRange(structs, clock, lo, hi)
  bidx.mruIdx = idx
  return idx
}

/**
 * Truncate cached anchor length after a splice or shift affecting indices `> index`.
 *
 * @param {ClientBatchIndex} bidx
 * @param {number} index
 */
const invalidateAnchorsAfter = (bidx, index) => {
  const validBuckets = (index >>> ANCHOR_SHIFT) + 1
  if (bidx.anchorLen > validBuckets) {
    bidx.anchorLen = validBuckets
  }
}

export class StructStore {
  constructor () {
    /**
     * @type {Map<number,Array<GC|Item|Skip>>}
     */
    this.clients = new Map()
    // this.ds = new IdSet()
    /**
     * @type {null | { missing: Map<number, number>, update: Uint8Array<ArrayBuffer> }}
     */
    this.pendingStructs = null
    /**
     * @type {null | Uint8Array<ArrayBuffer>}
     */
    this.pendingDs = null
    this.skips = createIdSet()
    /**
     * Active only during `integrateStructs` batch integration (no observers can run).
     * @type {boolean}
     */
    this._batchActive = false
    /**
     * Lazily populated per-client B+Trees promoted under mid-array splice pressure; flattened
     * and nulled in `endBatch()` for zero retained heap overhead.
     * @type {Map<number, StructBTree> | null}
     */
    this._trees = null
    /**
     * Cumulative flat-array element shifts per client during the current batch.
     * @type {Map<number, number> | null}
     */
    this._shiftWork = null
    /**
     * Clients whose `Skip` layout changed during the current batch; `this.skips` is rebuilt
     * linearly in O(N) inside `endBatch()`.
     * @type {Set<number> | null}
     */
    this._skipDirtyClients = null
    /**
     * Transient per-client batch lookup indexes (MRU + stride-32 clock anchor table) for
     * unpromoted flat client arrays. Cleared in `endBatch()`.
     * @type {Map<number, ClientBatchIndex> | null}
     */
    this._batchIdx = null
    /**
     * Single-entry O(1) cache of the most recently accessed flat client's `ClientBatchIndex`
     * during batch integration. Cleared on promotion and in `endBatch()`.
     * @type {ClientBatchIndex | null}
     */
    this._lastIdx = null
    /**
     * Optional per-client incoming `BlockRange` map supplied by `beginBatch` to lazily
     * pre-size flat client arrays on first `add()`. Cleared in `endBatch()`.
     * @type {Map<number, { refs: Array<GC|Item|Skip> }> | null}
     */
    this._batchBlockRanges = null
    /**
     * Single-client pre-size hint clientID (`-1` when inactive). Cleared in `endBatch()`.
     * @type {number}
     */
    this._singleCapClient = -1
    /**
     * Single-client pre-size hint length (`0` when inactive). Cleared in `endBatch()`.
     * @type {number}
     */
    this._singleCapLen = 0
    /**
     * Whether any flat client array in the current batch was pre-sized (`bidx.len <= structs.length`).
     * Enables an O(1) fast path when false. Cleared in `endBatch()`.
     * @type {boolean}
     */
    this._hasPreSized = false
    /**
     * Exact-capacity flat arrays produced during the just-finished cold-load batch (either
     * pre-sized arrays that filled to exact capacity without growing, or `StructBTree#toArray()`).
     * Consumed and immediately cleared by `applyDecodedUpdate`'s `finally` block.
     * @type {Map<number, Array<GC|Item|Skip>> | null}
     */
    this._exactFitArrs = null
    /**
     * Expected lengths paired with `_exactFitArrs` so post-batch `mergeStructsFrom` /
     * `applyDeleteSet` changes cannot falsely skip `structs.slice()`.
     * @type {Map<number, number> | null}
     */
    this._exactFitLens = null
  }

  get ds () {
    return createDeleteSetFromStructStore(this)
  }

  /**
   * @param {Map<number, { refs: Array<GC|Item|Skip> }> | null} [blockRanges=null]
   * @param {number} [singleClient=-1]
   * @param {number} [singleCap=0]
   */
  beginBatch (blockRanges = null, singleClient = -1, singleCap = 0) {
    this._batchActive = true
    this._batchBlockRanges = blockRanges
    this._singleCapClient = singleClient
    this._singleCapLen = singleCap
    this._hasPreSized = false
  }

  /**
   * @param {boolean} [trackExactFit=false]
   */
  endBatch (trackExactFit = false) {
    this._batchActive = false
    this._shiftWork = null
    this._batchBlockRanges = null
    this._singleCapClient = -1
    this._singleCapLen = 0
    this._hasPreSized = false
    if (this._batchIdx !== null) {
      for (const [client, bidx] of this._batchIdx) {
        const structs = bidx.structs
        const len = bidx.len
        if (len === 0) {
          this.clients.delete(client)
        } else if (structs.length !== len) {
          if (structs.length >= PRESIZE_MIN_LEN && len <= structs.length * 0.75) {
            const trimmed = structs.slice(0, len)
            this.clients.set(client, trimmed)
            if (trackExactFit && len >= PRESIZE_MIN_LEN) {
              if (this._exactFitArrs === null) {
                this._exactFitArrs = new Map()
                this._exactFitLens = new Map()
              }
              this._exactFitArrs.set(client, trimmed)
              const exactLens = /** @type {Map<number, number>} */ (this._exactFitLens)
              exactLens.set(client, len)
            }
          } else {
            structs.length = len
          }
        } else if (trackExactFit && bidx.exactFit && len >= PRESIZE_MIN_LEN) {
          if (this._exactFitArrs === null) {
            this._exactFitArrs = new Map()
            this._exactFitLens = new Map()
          }
          this._exactFitArrs.set(client, structs)
          const exactLens = /** @type {Map<number, number>} */ (this._exactFitLens)
          exactLens.set(client, len)
        }
      }
      this._batchIdx = null
    }
    this._lastIdx = null
    if (this._trees !== null) {
      this._trees.forEach((tree, client) => {
        const arr = tree.toArray()
        this.clients.set(client, arr)
        if (trackExactFit && arr.length >= PRESIZE_MIN_LEN) {
          if (this._exactFitArrs === null) {
            this._exactFitArrs = new Map()
            this._exactFitLens = new Map()
          }
          this._exactFitArrs.set(client, arr)
          const exactLens = /** @type {Map<number, number>} */ (this._exactFitLens)
          exactLens.set(client, arr.length)
        }
      })
      this._trees = null
    }
    if (this._skipDirtyClients !== null) {
      this._skipDirtyClients.forEach(client => {
        const structs = this.clients.get(client)
        if (structs === undefined || structs.length === 0) {
          this.skips.clients.delete(client)
          return
        }
        /** @type {Array<IdRange>} */
        const skipRanges = []
        for (let i = 0; i < structs.length; i++) {
          const s = structs[i]
          if (s.constructor === Skip) {
            const clock = s._clock
            let len = s.length
            while (i + 1 < structs.length && structs[i + 1].constructor === Skip) {
              len += structs[++i].length
            }
            skipRanges.push(new IdRange(clock, len))
          }
        }
        if (skipRanges.length > 0) {
          const ranges = new IdRanges(skipRanges)
          ranges.sorted = true
          this.skips.clients.set(client, ranges)
        } else {
          this.skips.clients.delete(client)
        }
      })
      this._skipDirtyClients = null
    }
  }

  /**
   * @param {number} client
   */
  _markSkipDirty (client) {
    if (this._skipDirtyClients === null) {
      this._skipDirtyClients = new Set()
    }
    this._skipDirtyClients.add(client)
  }

  /**
   * Logical active length of an unpromoted flat client array (accounts for trailing pre-sized
   * `null` slots during batch integration).
   *
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @return {number}
   */
  _getFlatLen (client, structs) {
    if (!this._hasPreSized) {
      return structs.length
    }
    const last = this._lastIdx
    if (last !== null && last.client === client) {
      return last.len
    }
    const bidx = this._batchIdx !== null ? this._batchIdx.get(client) : undefined
    return bidx !== undefined ? bidx.len : structs.length
  }

  /**
   * Retrieve or lazily create the `ClientBatchIndex` for an unpromoted flat client array
   * during batch mode, updating the 1-entry `_lastIdx` cache.
   *
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @return {ClientBatchIndex}
   */
  _getBatchIndex (client, structs) {
    const last = this._lastIdx
    if (last !== null && last.client === client) {
      return last
    }
    if (this._batchIdx === null) {
      this._batchIdx = new Map()
    }
    let bidx = this._batchIdx.get(client)
    if (bidx === undefined) {
      bidx = new ClientBatchIndex(client, structs, structs.length, false)
      this._batchIdx.set(client, bidx)
    }
    this._lastIdx = bidx
    return bidx
  }

  /**
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @param {number} clock
   * @return {number}
   */
  _findFlatIndex (client, structs, clock) {
    if (this._batchActive) {
      return findIndexBatch(this._getBatchIndex(client, structs), clock)
    }
    return findIndexSS(structs, clock)
  }

  /**
   * Account for an upcoming flat-array shift on `client` and lazily promote `structs[0..len-1]`
   * to a `StructBTree` once cumulative shift work exceeds `max(256, len)`.
   *
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @param {number} shiftCost
   * @param {number} [len=structs.length]
   * @return {StructBTree | null}
   */
  _maybePromote (client, structs, shiftCost, len = structs.length) {
    if (shiftCost <= 0) {
      return null
    }
    if (this._shiftWork === null) {
      this._shiftWork = new Map()
    }
    const prev = this._shiftWork.get(client) || 0
    const next = prev + shiftCost
    const budget = len > PROMOTE_MIN_SHIFT ? len : PROMOTE_MIN_SHIFT
    if (next > budget) {
      const tree = StructBTree.fromArray(structs, len)
      if (this._trees === null) {
        this._trees = new Map()
      }
      this._trees.set(client, tree)
      if (this._batchIdx !== null) {
        this._batchIdx.delete(client)
      }
      if (this._lastIdx !== null && this._lastIdx.client === client) {
        this._lastIdx = null
      }
      return tree
    }
    this._shiftWork.set(client, next)
    return null
  }

  /**
   * Batch-mode mid-array `Skip` replacement on an unpromoted flat client array (supporting both
   * full arrays and pre-sized arrays where `bidx.len < structs.length`).
   *
   * @param {number} client
   * @param {ClientBatchIndex} bidx
   * @param {GC|Item|Skip} struct
   */
  _addReplaceSkipBatch (client, bidx, struct) {
    const structs = bidx.structs
    const len = bidx.len
    const index = findIndexBatch(bidx, struct._clock)
    const skip = structs[index]
    const structEnd = struct._clock + struct.length
    let endIdx = index
    let lastSkip = skip
    while (lastSkip._clock + lastSkip.length < structEnd && endIdx + 1 < len) {
      endIdx++
      lastSkip = structs[endIdx]
    }
    const diffStart = struct._clock - skip._clock
    const diffEnd = lastSkip._clock + lastSkip.length - structEnd
    const delCount = endIdx - index + 1
    const repCount = 1 + (diffStart > 0 ? 1 : 0) + (diffEnd > 0 ? 1 : 0)
    if (repCount !== delCount) {
      const shiftMult = repCount > delCount ? repCount - delCount : 1
      const tree = this._maybePromote(client, structs, shiftMult * (len - (endIdx + 1)), len)
      if (tree !== null) {
        this._markSkipDirty(client)
        tree.add(struct)
        return
      }
    }
    if (len < structs.length) {
      const newLen = replaceFlatSkipRangeBounded(structs, len, index, endIdx, struct)
      if (newLen >= 0) {
        bidx.len = newLen
      } else {
        structs.length = len
        bidx.exactFit = false
        replaceFlatSkipRange(structs, index, endIdx, struct)
        bidx.len = structs.length
      }
    } else {
      replaceFlatSkipRange(structs, index, endIdx, struct)
      bidx.len = structs.length
      if (repCount !== delCount) {
        bidx.exactFit = false
      }
    }
    if (repCount !== delCount) {
      invalidateAnchorsAfter(bidx, index)
    } else if (delCount > 1 && bidx.anchors !== null) {
      for (let pos = index + 1; pos <= endIdx; pos++) {
        if ((pos & ANCHOR_MASK) === 0) {
          const b = pos >>> ANCHOR_SHIFT
          if (b < bidx.anchorLen) {
            const c = structs[pos]._clock
            if (!bidx.isFloat64 && c > MAX_UINT32) {
              bidx.anchorLen = b
              break
            } else {
              bidx.anchors[b] = c
            }
          }
        }
      }
    }
    bidx.mruIdx = diffStart > 0 ? index + 1 : index
    this._markSkipDirty(client)
  }

  /**
   * @param {GC|Item|Skip} struct
   * @function
   */
  add (struct) {
    let client = struct._client
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        const structs = last.structs
        const len = last.len
        if (client > 0x3fffffff && len > 0) {
          client = structs[0]._client
          struct._client = client
        }
        const lastStruct = structs[len - 1]
        if (lastStruct._clock + lastStruct.length === struct._clock) {
          if (struct.constructor === Skip) {
            this._markSkipDirty(client)
          }
          if (len < structs.length) {
            structs[len] = struct
            last.len = len + 1
          } else {
            structs.push(struct)
            last.len = len + 1
            last.exactFit = false
          }
          return
        }
        this._addReplaceSkipBatch(client, last, struct)
        return
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          if (struct.constructor === Skip || struct._clock !== tree.clock) {
            this._markSkipDirty(client)
          }
          tree.add(struct)
          return
        }
      }
      let structs = this.clients.get(client)
      if (structs === undefined) {
        let cap = 0
        if (this._singleCapClient === client) {
          cap = this._singleCapLen
        } else if (this._batchBlockRanges !== null) {
          const br = this._batchBlockRanges.get(client)
          if (br !== undefined) {
            cap = br.refs.length
          }
        }
        if (cap >= PRESIZE_MIN_LEN && cap <= PRESIZE_MAX_LEN) {
          structs = allocPackedArray(cap)
          structs[0] = struct
          this.clients.set(client, structs)
          if (this._batchIdx === null) {
            this._batchIdx = new Map()
          }
          const bidx = new ClientBatchIndex(client, structs, 1, true)
          this._batchIdx.set(client, bidx)
          this._lastIdx = bidx
          this._hasPreSized = true
        } else {
          structs = [struct]
          this.clients.set(client, structs)
        }
        if (struct.constructor === Skip) {
          this._markSkipDirty(client)
        }
        return
      }
      const bidx = this._batchIdx !== null ? this._batchIdx.get(client) : undefined
      const len = bidx !== undefined ? bidx.len : structs.length
      if (client > 0x3fffffff && len > 0) {
        client = structs[0]._client
        struct._client = client
      }
      const lastStruct = structs[len - 1]
      if (lastStruct._clock + lastStruct.length !== struct._clock) {
        const activeBidx = bidx !== undefined ? bidx : this._getBatchIndex(client, structs)
        this._lastIdx = activeBidx
        this._addReplaceSkipBatch(client, activeBidx, struct)
        return
      }
      if (struct.constructor === Skip) {
        this._markSkipDirty(client)
      }
      if (bidx !== undefined) {
        this._lastIdx = bidx
        if (len < structs.length) {
          structs[len] = struct
          bidx.len = len + 1
        } else {
          structs.push(struct)
          bidx.len = len + 1
          bidx.exactFit = false
        }
      } else {
        structs.push(struct)
      }
      return
    }
    let structs = this.clients.get(client)
    if (structs === undefined) {
      structs = [struct]
      this.clients.set(client, structs)
      return
    }
    if (client > 0x3fffffff && structs.length > 0) {
      client = structs[0]._client
      struct._client = client
    }
    const lastStruct = structs[structs.length - 1]
    if (lastStruct._clock + lastStruct.length !== struct._clock) {
      // this replaces an integrated skip (which may have been split into adjacent Skips before
      // cleanupTransactions coalesced them)
      const index = findIndexSS(structs, struct._clock)
      const skip = structs[index]
      const structEnd = struct._clock + struct.length
      let endIdx = index
      let lastSkip = skip
      while (lastSkip._clock + lastSkip.length < structEnd && endIdx + 1 < structs.length) {
        endIdx++
        lastSkip = structs[endIdx]
      }
      replaceFlatSkipRange(structs, index, endIdx, struct)
      this.skips.delete(client, struct._clock, struct.length)
      return
    }
    structs.push(struct)
  }

  /**
   * Expects that id is actually in store. This function throws or is an infinite loop otherwise.
   *
   * @param {ID} id
   * @return {GC|Item}
   */
  get (id) {
    const client = id.client
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        return /** @type {GC|Item} */ (last.structs[findIndexBatch(last, id.clock)])
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return /** @type {GC|Item} */ (tree.get(id.clock))
        }
      }
      const structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
      return /** @type {GC|Item} */ (structs[findIndexBatch(this._getBatchIndex(client, structs), id.clock)])
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(client))
    return structs[findIndexSS(structs, id.clock)]
  }

  /**
   * Expects that id is actually in store. This function throws or is an infinite loop otherwise.
   *
   * @param {ID} id
   * @return {Item}
   */
  getItem (id) {
    const client = id.client
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        return /** @type {Item} */ (last.structs[findIndexBatch(last, id.clock)])
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return /** @type {Item} */ (tree.get(id.clock))
        }
      }
      const structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
      return /** @type {Item} */ (structs[findIndexBatch(this._getBatchIndex(client, structs), id.clock)])
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(client))
    return /** @type {Item} */ (structs[findIndexSS(structs, id.clock)])
  }

  /**
   * Expects that `(client, clock)` is actually in store.
   *
   * @param {number} client
   * @param {number} clock
   * @return {GC|Item}
   */
  getRaw (client, clock) {
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        return /** @type {GC|Item} */ (last.structs[findIndexBatch(last, clock)])
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return /** @type {GC|Item} */ (tree.get(clock))
        }
      }
      const structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
      return /** @type {GC|Item} */ (structs[findIndexBatch(this._getBatchIndex(client, structs), clock)])
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(client))
    return structs[findIndexSS(structs, clock)]
  }

  /**
   * Expects that `(client, clock)` is actually in store.
   *
   * @param {number} client
   * @param {number} clock
   * @return {Item}
   */
  getItemRaw (client, clock) {
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        return /** @type {Item} */ (last.structs[findIndexBatch(last, clock)])
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return /** @type {Item} */ (tree.get(clock))
        }
      }
      const structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
      return /** @type {Item} */ (structs[findIndexBatch(this._getBatchIndex(client, structs), clock)])
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(client))
    return /** @type {Item} */ (structs[findIndexSS(structs, clock)])
  }

  /**
   * Check whether `(client, clock)` is already integrated as a non-`Skip` struct (`Item` or `GC`).
   * Works transparently across flat arrays, promoted `StructBTree`s, and deferred batch `skips`.
   *
   * @param {number} client
   * @param {number} clock
   * @return {boolean}
   */
  hasNonSkipRaw (client, clock) {
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        const structs = last.structs
        const lastS = structs[last.len - 1]
        if (!(clock >= structs[0]._clock && clock < lastS._clock + lastS.length)) {
          return false
        }
        if ((this._skipDirtyClients === null || !this._skipDirtyClients.has(client)) && !this.skips.clients.has(client)) {
          return true
        }
        return structs[findIndexBatch(last, clock)].constructor !== Skip
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return tree.getNonSkip(clock) !== null
        }
      }
    }
    const structs = this.clients.get(client)
    if (structs === undefined) {
      return false
    }
    const len = this._batchActive ? this._getFlatLen(client, structs) : structs.length
    if (len === 0) {
      return false
    }
    const lastS = structs[len - 1]
    if (!(clock >= structs[0]._clock && clock < lastS._clock + lastS.length)) {
      return false
    }
    if ((this._skipDirtyClients === null || !this._skipDirtyClients.has(client)) && !this.skips.clients.has(client)) {
      return true
    }
    return structs[this._findFlatIndex(client, structs, clock)].constructor !== Skip
  }

  /**
   * Read-only lookup returning the `Item | GC` covering `(client, clock)`, or `null` if
   * missing, out-of-bounds (including negative/`NaN`), or covered by a `Skip`.
   *
   * @param {number} client
   * @param {number} clock
   * @return {Item | GC | null}
   */
  _getNonSkipRaw (client, clock) {
    /** @type {Array<GC|Item|Skip> | undefined} */
    let structs
    /** @type {ClientBatchIndex | null} */
    let bidx = null
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        bidx = last
        structs = last.structs
      } else {
        if (this._trees !== null) {
          const tree = this._trees.get(client)
          if (tree !== undefined) {
            return tree.getNonSkip(clock)
          }
        }
        structs = this.clients.get(client)
      }
    } else {
      structs = this.clients.get(client)
    }
    if (structs === undefined) {
      return null
    }
    const len = bidx !== null ? bidx.len : (this._batchActive ? this._getFlatLen(client, structs) : structs.length)
    if (len === 0) {
      return null
    }
    const lastS = structs[len - 1]
    if (!(clock >= structs[0]._clock && clock < lastS._clock + lastS.length)) {
      return null
    }
    const idx = bidx !== null
      ? findIndexBatch(bidx, clock)
      : (this._batchActive ? findIndexBatch(this._getBatchIndex(client, structs), clock) : findIndexSS(structs, clock))
    const s = structs[idx]
    return s.constructor === Skip ? null : /** @type {Item | GC} */ (s)
  }

  /**
   * Fused non-Skip lookup + `getItemCleanEnd`. Returns `null` without mutating if missing,
   * out-of-bounds, or `Skip`. Never splits `GC` structs.
   *
   * @param {Transaction} transaction
   * @param {number} client
   * @param {number} clock
   * @return {Item | GC | null}
   */
  _resolveCleanEndRaw (transaction, client, clock) {
    /** @type {Array<GC|Item|Skip> | undefined} */
    let structs
    /** @type {ClientBatchIndex | null} */
    let bidx = null
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        bidx = last
        structs = last.structs
      } else {
        if (this._trees !== null) {
          const tree = this._trees.get(client)
          if (tree !== undefined) {
            return tree.resolveCleanEnd(transaction, clock)
          }
        }
        structs = this.clients.get(client)
      }
    } else {
      structs = this.clients.get(client)
    }
    if (structs === undefined) {
      return null
    }
    const len = bidx !== null ? bidx.len : (this._batchActive ? this._getFlatLen(client, structs) : structs.length)
    if (len === 0) {
      return null
    }
    const lastS = structs[len - 1]
    if (!(clock >= structs[0]._clock && clock < lastS._clock + lastS.length)) {
      return null
    }
    if (this._batchActive && bidx === null) {
      bidx = this._getBatchIndex(client, structs)
    }
    const index = bidx !== null ? findIndexBatch(bidx, clock) : findIndexSS(structs, clock)
    const struct = structs[index]
    if (struct.constructor === Skip) {
      return null
    }
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      if (this._batchActive) {
        const tree = this._maybePromote(client, structs, len - (index + 1), len)
        if (tree !== null) {
          return tree.getCleanEnd(transaction, clock)
        }
      }
      const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1)
      if (bidx !== null) {
        insertAtBatch(bidx, index + 1, right)
        invalidateAnchorsAfter(bidx, index)
        bidx.mruIdx = index
      } else {
        structs.splice(index + 1, 0, right)
      }
    }
    return /** @type {Item | GC} */ (struct)
  }

  /**
   * Fused non-Skip lookup + `getItemCleanStart`. Returns `null` without mutating if missing,
   * out-of-bounds, or `Skip`. Splits both `Item` and `GC` structs when `struct._clock < clock`.
   *
   * @param {Transaction} transaction
   * @param {number} client
   * @param {number} clock
   * @return {Item | GC | null}
   */
  _resolveCleanStartRaw (transaction, client, clock) {
    /** @type {Array<GC|Item|Skip> | undefined} */
    let structs
    /** @type {ClientBatchIndex | null} */
    let bidx = null
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        bidx = last
        structs = last.structs
      } else {
        if (this._trees !== null) {
          const tree = this._trees.get(client)
          if (tree !== undefined) {
            return tree.resolveCleanStart(transaction, clock)
          }
        }
        structs = this.clients.get(client)
      }
    } else {
      structs = this.clients.get(client)
    }
    if (structs === undefined) {
      return null
    }
    const len = bidx !== null ? bidx.len : (this._batchActive ? this._getFlatLen(client, structs) : structs.length)
    if (len === 0) {
      return null
    }
    const lastS = structs[len - 1]
    if (!(clock >= structs[0]._clock && clock < lastS._clock + lastS.length)) {
      return null
    }
    if (this._batchActive && bidx === null) {
      bidx = this._getBatchIndex(client, structs)
    }
    const index = bidx !== null ? findIndexBatch(bidx, clock) : findIndexSS(structs, clock)
    const struct = structs[index]
    if (struct.constructor === Skip) {
      return null
    }
    if (struct._clock < clock) {
      if (this._batchActive) {
        const tree = this._maybePromote(client, structs, len - (index + 1), len)
        if (tree !== null) {
          return tree.getCleanStart(transaction, clock)
        }
      }
      const right = splitStruct(transaction, struct, clock - struct._clock)
      if (bidx !== null) {
        insertAtBatch(bidx, index + 1, right)
        invalidateAnchorsAfter(bidx, index)
        bidx.mruIdx = index + 1
      } else {
        structs.splice(index + 1, 0, right)
      }
      return /** @type {Item | GC} */ (right)
    }
    return /** @type {Item | GC} */ (struct)
  }

  /**
   * Fused atomic resolution of `(origin, rightOrigin)` for `getMissing`.
   * Guarantees zero dirty splits if either dependency is missing or covered by a `Skip`,
   * preserving exact `origin -> rightOrigin` missing priority.
   * On success, writes resolved structs into `_originPair` and returns `true`;
   * on miss, writes `(client, clock)` into `missingOut` and returns `false`.
   *
   * @param {Transaction} transaction
   * @param {number} originClient
   * @param {number} originClock
   * @param {number} rightOriginClient
   * @param {number} rightOriginClock
   * @param {ID} missingOut
   * @return {boolean}
   */
  _resolveOriginsPairRaw (transaction, originClient, originClock, rightOriginClient, rightOriginClock, missingOut) {
    if (originClient === rightOriginClient) {
      /** @type {Array<GC|Item|Skip> | undefined} */
      let structs
      /** @type {ClientBatchIndex | null} */
      let bidx = null
      if (this._batchActive) {
        const last = this._lastIdx
        if (last !== null && last.client === originClient) {
          bidx = last
          structs = last.structs
        } else {
          if (this._trees !== null) {
            const tree = this._trees.get(originClient)
            if (tree !== undefined) {
              return tree.resolveOriginsPair(transaction, originClock, rightOriginClock, missingOut, originClient)
            }
          }
          structs = this.clients.get(originClient)
        }
      } else {
        structs = this.clients.get(originClient)
      }
      if (structs === undefined) {
        missingOut.client = originClient
        missingOut.clock = originClock
        return false
      }
      const len = bidx !== null ? bidx.len : (this._batchActive ? this._getFlatLen(originClient, structs) : structs.length)
      if (len === 0) {
        missingOut.client = originClient
        missingOut.clock = originClock
        return false
      }
      const firstClock = structs[0]._clock
      const lastS = structs[len - 1]
      const endClock = lastS._clock + lastS.length
      if (!(originClock >= firstClock && originClock < endClock)) {
        missingOut.client = originClient
        missingOut.clock = originClock
        return false
      }
      if (this._batchActive && bidx === null) {
        bidx = this._getBatchIndex(originClient, structs)
      }
      const leftIdx = bidx !== null ? findIndexBatch(bidx, originClock) : findIndexSS(structs, originClock)
      const leftStruct = structs[leftIdx]
      if (leftStruct.constructor === Skip) {
        missingOut.client = originClient
        missingOut.clock = originClock
        return false
      }
      if (!(rightOriginClock >= firstClock && rightOriginClock < endClock)) {
        missingOut.client = rightOriginClient
        missingOut.clock = rightOriginClock
        return false
      }
      const leftNeedsSplit = originClock !== leftStruct._clock + leftStruct.length - 1 && leftStruct.isItem
      // O(1) adjacent fast path
      if (!leftNeedsSplit && leftIdx + 1 < len) {
        const nextS = structs[leftIdx + 1]
        if (rightOriginClock >= nextS._clock && rightOriginClock < nextS._clock + nextS.length) {
          if (nextS.constructor === Skip) {
            missingOut.client = rightOriginClient
            missingOut.clock = rightOriginClock
            return false
          }
          if (nextS._clock < rightOriginClock) {
            if (this._batchActive) {
              const tree = this._maybePromote(originClient, structs, len - (leftIdx + 2), len)
              if (tree !== null) {
                const rightRes = tree.getCleanStart(transaction, rightOriginClock)
                _originPair.left = /** @type {Item | GC} */ (leftStruct)
                _originPair.right = rightRes
                return true
              }
            }
            const rightHalf = splitStruct(transaction, nextS, rightOriginClock - nextS._clock)
            if (bidx !== null) {
              insertAtBatch(bidx, leftIdx + 2, rightHalf)
              invalidateAnchorsAfter(bidx, leftIdx + 1)
              bidx.mruIdx = leftIdx + 2
            } else {
              structs.splice(leftIdx + 2, 0, rightHalf)
            }
            _originPair.left = /** @type {Item | GC} */ (leftStruct)
            _originPair.right = /** @type {Item | GC} */ (rightHalf)
            return true
          }
          _originPair.left = /** @type {Item | GC} */ (leftStruct)
          _originPair.right = /** @type {Item | GC} */ (nextS)
          return true
        }
      }
      // Same-struct fast path (already proven non-Skip)
      if (rightOriginClock >= leftStruct._clock && rightOriginClock < leftStruct._clock + leftStruct.length) {
        if (leftNeedsSplit) {
          if (this._batchActive) {
            const tree = this._maybePromote(originClient, structs, len - (leftIdx + 1), len)
            if (tree !== null) {
              const leftRes = tree.getCleanEnd(transaction, originClock)
              const rightRes = tree.getCleanStart(transaction, rightOriginClock)
              _originPair.left = leftRes
              _originPair.right = rightRes
              return true
            }
          }
          const rightHalf = /** @type {Item} */ (leftStruct).split(transaction, originClock - leftStruct._clock + 1)
          if (bidx !== null) {
            insertAtBatch(bidx, leftIdx + 1, rightHalf)
            invalidateAnchorsAfter(bidx, leftIdx)
            bidx.mruIdx = leftIdx + 1
          } else {
            structs.splice(leftIdx + 1, 0, rightHalf)
          }
          if (rightOriginClock === originClock + 1) {
            _originPair.left = /** @type {Item} */ (leftStruct)
            _originPair.right = rightHalf
            return true
          }
          const rightRes = this._getItemCleanStartRaw(transaction, originClient, rightOriginClock)
          _originPair.left = /** @type {Item} */ (leftStruct)
          _originPair.right = rightRes
          return true
        }
        if (leftStruct._clock < rightOriginClock) {
          if (this._batchActive) {
            const tree = this._maybePromote(originClient, structs, len - (leftIdx + 1), len)
            if (tree !== null) {
              const rightRes = tree.getCleanStart(transaction, rightOriginClock)
              _originPair.left = /** @type {Item | GC} */ (leftStruct)
              _originPair.right = rightRes
              return true
            }
          }
          const rightHalf = splitStruct(transaction, leftStruct, rightOriginClock - leftStruct._clock)
          if (bidx !== null) {
            insertAtBatch(bidx, leftIdx + 1, rightHalf)
            invalidateAnchorsAfter(bidx, leftIdx)
            bidx.mruIdx = leftIdx + 1
          } else {
            structs.splice(leftIdx + 1, 0, rightHalf)
          }
          _originPair.left = /** @type {Item | GC} */ (leftStruct)
          _originPair.right = /** @type {Item | GC} */ (rightHalf)
          return true
        }
        _originPair.left = /** @type {Item | GC} */ (leftStruct)
        _originPair.right = /** @type {Item | GC} */ (leftStruct)
        return true
      }
      // General read-only check for rightOrigin BEFORE splitting leftStruct (zero dirty splits!)
      const rightIdx = bidx !== null ? findIndexBatch(bidx, rightOriginClock) : findIndexSS(structs, rightOriginClock)
      const rightCand = structs[rightIdx]
      if (rightCand.constructor === Skip) {
        missingOut.client = rightOriginClient
        missingOut.clock = rightOriginClock
        return false
      }
      if (!leftNeedsSplit) {
        if (rightCand._clock < rightOriginClock) {
          if (this._batchActive) {
            const tree = this._maybePromote(originClient, structs, len - (rightIdx + 1), len)
            if (tree !== null) {
              const rightRes = tree.getCleanStart(transaction, rightOriginClock)
              _originPair.left = /** @type {Item | GC} */ (leftStruct)
              _originPair.right = rightRes
              return true
            }
          }
          const rightHalf = splitStruct(transaction, rightCand, rightOriginClock - rightCand._clock)
          if (bidx !== null) {
            insertAtBatch(bidx, rightIdx + 1, rightHalf)
            invalidateAnchorsAfter(bidx, rightIdx)
            bidx.mruIdx = rightIdx + 1
          } else {
            structs.splice(rightIdx + 1, 0, rightHalf)
          }
          _originPair.left = /** @type {Item | GC} */ (leftStruct)
          _originPair.right = /** @type {Item | GC} */ (rightHalf)
          return true
        }
        _originPair.left = /** @type {Item | GC} */ (leftStruct)
        _originPair.right = /** @type {Item | GC} */ (rightCand)
        return true
      }
      // Both proven non-Skip; split left then right in exact original order.
      const leftRes = /** @type {Item | GC} */ (this._resolveCleanEndRaw(transaction, originClient, originClock))
      const rightRes = /** @type {Item | GC} */ (this._resolveCleanStartRaw(transaction, rightOriginClient, rightOriginClock))
      _originPair.left = leftRes
      _originPair.right = rightRes
      return true
    }
    // Cross-client path (`originClient !== rightOriginClient`)
    const leftStruct = this._getNonSkipRaw(originClient, originClock)
    if (leftStruct === null) {
      missingOut.client = originClient
      missingOut.clock = originClock
      return false
    }
    const leftNeedsSplit = originClock !== leftStruct._clock + leftStruct.length - 1 && leftStruct.isItem
    if (!leftNeedsSplit) {
      const rightRes = this._resolveCleanStartRaw(transaction, rightOriginClient, rightOriginClock)
      if (rightRes === null) {
        missingOut.client = rightOriginClient
        missingOut.clock = rightOriginClock
        return false
      }
      _originPair.left = leftStruct
      _originPair.right = rightRes
      return true
    }
    // Verify rightOrigin BEFORE splitting leftStruct (zero dirty splits!)
    if (!this.hasNonSkipRaw(rightOriginClient, rightOriginClock)) {
      missingOut.client = rightOriginClient
      missingOut.clock = rightOriginClock
      return false
    }
    const leftRes = /** @type {Item | GC} */ (this._resolveCleanEndRaw(transaction, originClient, originClock))
    const rightRes = /** @type {Item | GC} */ (this._resolveCleanStartRaw(transaction, rightOriginClient, rightOriginClock))
    _originPair.left = leftRes
    _originPair.right = rightRes
    return true
  }

  /**
   * Batch-mode `getItemCleanStartRaw` that lazily promotes `client` to a `StructBTree` under
   * mid-array split pressure.
   *
   * @param {Transaction} transaction
   * @param {number} client
   * @param {number} clock
   * @return {Item}
   */
  _getItemCleanStartRaw (transaction, client, clock) {
    /** @type {Array<GC|Item|Skip>} */
    let structs
    /** @type {ClientBatchIndex | null} */
    let bidx = null
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        bidx = last
        structs = last.structs
      } else {
        if (this._trees !== null) {
          const tree = this._trees.get(client)
          if (tree !== undefined) {
            return tree.getCleanStart(transaction, clock)
          }
        }
        structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
        bidx = this._getBatchIndex(client, structs)
      }
    } else {
      structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
    }
    const index = bidx !== null ? findIndexBatch(bidx, clock) : findIndexSS(structs, clock)
    const struct = structs[index]
    if (struct._clock < clock) {
      const len = bidx !== null ? bidx.len : structs.length
      if (this._batchActive) {
        const tree = this._maybePromote(client, structs, len - (index + 1), len)
        if (tree !== null) {
          return tree.getCleanStart(transaction, clock)
        }
      }
      const right = splitStruct(transaction, struct, clock - struct._clock)
      if (bidx !== null) {
        insertAtBatch(bidx, index + 1, right)
        invalidateAnchorsAfter(bidx, index)
        bidx.mruIdx = index + 1
      } else {
        structs.splice(index + 1, 0, right)
      }
      return /** @type {Item} */ (right)
    }
    return /** @type {Item} */ (struct)
  }

  /**
   * Batch-mode `getItemCleanEndRaw` that lazily promotes `client` to a `StructBTree` under
   * mid-array split pressure.
   *
   * @param {Transaction} transaction
   * @param {number} client
   * @param {number} clock
   * @return {Item}
   */
  _getItemCleanEndRaw (transaction, client, clock) {
    /** @type {Array<GC|Item|Skip>} */
    let structs
    /** @type {ClientBatchIndex | null} */
    let bidx = null
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        bidx = last
        structs = last.structs
      } else {
        if (this._trees !== null) {
          const tree = this._trees.get(client)
          if (tree !== undefined) {
            return tree.getCleanEnd(transaction, clock)
          }
        }
        structs = this.clients.get(client) || []
        if (structs.length > 0) {
          bidx = this._getBatchIndex(client, structs)
        }
      }
    } else {
      structs = this.clients.get(client) || []
    }
    const index = bidx !== null ? findIndexBatch(bidx, clock) : findIndexSS(structs, clock)
    const struct = structs[index]
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      const len = bidx !== null ? bidx.len : structs.length
      if (this._batchActive) {
        const tree = this._maybePromote(client, structs, len - (index + 1), len)
        if (tree !== null) {
          return tree.getCleanEnd(transaction, clock)
        }
      }
      const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1)
      if (bidx !== null) {
        insertAtBatch(bidx, index + 1, right)
        invalidateAnchorsAfter(bidx, index)
        bidx.mruIdx = index
      } else {
        structs.splice(index + 1, 0, right)
      }
    }
    return /** @type {Item} */ (struct)
  }

  /**
   * Get the next expected clock for a specific client.
   *
   * @param {number} client
   * @return {number}
   *
   * @public
   * @function
   */
  getClock (client) {
    if (this._batchActive) {
      const last = this._lastIdx
      if (last !== null && last.client === client) {
        const structs = last.structs
        const lastStruct = structs[last.len - 1]
        return lastStruct._clock + lastStruct.length
      }
      if (this._trees !== null) {
        const tree = this._trees.get(client)
        if (tree !== undefined) {
          return tree.clock
        }
      }
    }
    const structs = this.clients.get(client)
    if (structs === undefined) {
      return 0
    }
    const len = this._batchActive ? this._getFlatLen(client, structs) : structs.length
    if (len === 0) {
      return 0
    }
    const lastStruct = structs[len - 1]
    return lastStruct._clock + lastStruct.length
  }

  /**
   * Perform a binary search on a sorted array
   * @param {ID} id
   * @return {{ structs: Array<GC|Item|Skip>, index: number }}
   *
   * @function
   */
  getIndex (id) {
    const structs = this.clients.get(id.client) || []
    const index = findIndexSS(structs, id.clock)
    return { structs, index }
  }
}

/**
 * Return the states as a Map<client,clock>.
 * Note that clock refers to the next expected clock id.
 *
 * @param {StructStore} store
 * @return {Map<number,number>}
 *
 * @public
 * @function
 */
export const getStateVector = store => {
  const sm = new Map()
  store.clients.forEach((structs, client) => {
    const struct = structs[structs.length - 1]
    sm.set(client, struct._clock + struct.length)
  })
  store.skips.clients.forEach((range, client) => {
    const ids = range.getIds()
    if (ids.length === 0) return
    const clock = ids[0].clock
    if (clock === 0) {
      sm.delete(client)
    } else {
      sm.set(client, clock)
    }
  })
  return sm
}

/**
 * @param {StructStore} store
 *
 * @private
 * @function
 */
export const integrityCheck = store => {
  store.clients.forEach(structs => {
    for (let i = 1; i < structs.length; i++) {
      const l = structs[i - 1]
      const r = structs[i]
      if (l._clock + l.length !== r._clock) {
        throw new Error('StructStore failed integrity check')
      }
    }
  })
}
