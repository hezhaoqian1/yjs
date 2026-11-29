import { Skip, createSkipRaw } from '../structs/Skip.js'
import { createDeleteSetFromStructStore, createIdSet, IdRange, IdRanges } from './ids.js'
import { findIndexSS, splitStruct } from './transaction-helpers.js'

const BTREE_MAX_LEAF = 128
const BTREE_BUILD_LEAF = 64
const BTREE_MAX_NODE = 64
const BTREE_BUILD_NODE = 32
const PROMOTE_MIN_SHIFT = 256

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
    /** @type {Array<StructInternalNode>} */
    this._pathNodes = []
    /** @type {Array<number>} */
    this._pathIdx = []
  }

  /**
   * Build in O(L) from a non-empty contiguous sorted array.
   *
   * @param {Array<GC|Item|Skip>} structs
   * @return {StructBTree}
   */
  static fromArray (structs) {
    let source = structs
    let len = source.length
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
    return /** @type {StructLeafNode} */ (node)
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
    const items = this._findLeafRead(clock).items
    return items[findIndexSS(items, clock)]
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
    // Replace integrated Skip in O(log_B N)
    const leaf = this._findLeafWithPath(struct._clock)
    const items = leaf.items
    const idx = findIndexSS(items, struct._clock)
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
    if (items.length > BTREE_MAX_LEAF) {
      this._splitLeaf(leaf)
    }
  }

  /**
   * @param {Transaction} transaction
   * @param {number} clock
   * @return {Item}
   */
  getCleanStart (transaction, clock) {
    const leaf = this._findLeafWithPath(clock)
    const items = leaf.items
    const idx = findIndexSS(items, clock)
    const struct = items[idx]
    if (struct._clock < clock) {
      const right = splitStruct(transaction, struct, clock - struct._clock)
      items.splice(idx + 1, 0, right)
      this.count++
      if (items.length > BTREE_MAX_LEAF) {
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
    const leaf = this._findLeafWithPath(clock)
    const items = leaf.items
    const idx = findIndexSS(items, clock)
    const struct = items[idx]
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      const right = /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1)
      items.splice(idx + 1, 0, right)
      this.count++
      if (items.length > BTREE_MAX_LEAF) {
        this._splitLeaf(leaf)
      }
    }
    return /** @type {Item} */ (struct)
  }

  /**
   * Flatten into exact-sized contiguous Array in O(N).
   *
   * @return {Array<GC|Item|Skip>}
   */
  toArray () {
    const out = new Array(this.count)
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
  }

  get ds () {
    return createDeleteSetFromStructStore(this)
  }

  beginBatch () {
    this._batchActive = true
  }

  endBatch () {
    this._batchActive = false
    this._shiftWork = null
    if (this._trees !== null) {
      this._trees.forEach((tree, client) => {
        this.clients.set(client, tree.toArray())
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
   * Account for an upcoming flat-array shift on `client` and lazily promote `structs` to a
   * `StructBTree` once cumulative shift work exceeds `max(256, structs.length)`.
   *
   * @param {number} client
   * @param {Array<GC|Item|Skip>} structs
   * @param {number} shiftCost
   * @return {StructBTree | null}
   */
  _maybePromote (client, structs, shiftCost) {
    if (shiftCost <= 0) {
      return null
    }
    if (this._shiftWork === null) {
      this._shiftWork = new Map()
    }
    const prev = this._shiftWork.get(client) || 0
    const next = prev + shiftCost
    const budget = structs.length > PROMOTE_MIN_SHIFT ? structs.length : PROMOTE_MIN_SHIFT
    if (next > budget) {
      const tree = StructBTree.fromArray(structs)
      if (this._trees === null) {
        this._trees = new Map()
      }
      this._trees.set(client, tree)
      return tree
    }
    this._shiftWork.set(client, next)
    return null
  }

  /**
   * @param {GC|Item|Skip} struct
   * @function
   */
  add (struct) {
    let client = struct._client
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
      structs = [struct]
      this.clients.set(client, structs)
      if (this._batchActive && struct.constructor === Skip) {
        this._markSkipDirty(client)
      }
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
      const diffStart = struct._clock - skip._clock
      const diffEnd = lastSkip._clock + lastSkip.length - structEnd
      const delCount = endIdx - index + 1
      const repCount = 1 + (diffStart > 0 ? 1 : 0) + (diffEnd > 0 ? 1 : 0)
      if (repCount !== delCount && this._batchActive) {
        const shiftMult = repCount > delCount ? repCount - delCount : 1
        const tree = this._maybePromote(client, structs, shiftMult * (structs.length - (endIdx + 1)))
        if (tree !== null) {
          this._markSkipDirty(client)
          tree.add(struct)
          return
        }
      }
      replaceFlatSkipRange(structs, index, endIdx, struct)
      if (this._batchActive) {
        this._markSkipDirty(client)
      } else {
        this.skips.delete(client, struct._clock, struct.length)
      }
      return
    }
    if (this._batchActive && struct.constructor === Skip) {
      this._markSkipDirty(client)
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
    if (this._trees !== null) {
      const tree = this._trees.get(id.client)
      if (tree !== undefined) {
        return /** @type {GC|Item} */ (tree.get(id.clock))
      }
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(id.client))
    return structs[findIndexSS(structs, id.clock)]
  }

  /**
   * Expects that id is actually in store. This function throws or is an infinite loop otherwise.
   *
   * @param {ID} id
   * @return {Item}
   */
  getItem (id) {
    if (this._trees !== null) {
      const tree = this._trees.get(id.client)
      if (tree !== undefined) {
        return /** @type {Item} */ (tree.get(id.clock))
      }
    }
    const structs = /** @type {Array<GC|Item>} */ (this.clients.get(id.client))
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return /** @type {GC|Item} */ (tree.get(clock))
      }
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return /** @type {Item} */ (tree.get(clock))
      }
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return clock >= 0 && clock < tree.clock && tree.get(clock).constructor !== Skip
      }
    }
    const structs = this.clients.get(client)
    if (structs === undefined || structs.length === 0) {
      return false
    }
    const last = structs[structs.length - 1]
    if (clock < 0 || clock >= last._clock + last.length) {
      return false
    }
    if ((this._skipDirtyClients === null || !this._skipDirtyClients.has(client)) && !this.skips.clients.has(client)) {
      return true
    }
    return structs[findIndexSS(structs, clock)].constructor !== Skip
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return tree.getCleanStart(transaction, clock)
      }
    }
    const structs = /** @type {Array<GC|Item|Skip>} */ (this.clients.get(client))
    const index = findIndexSS(structs, clock)
    const struct = structs[index]
    if (struct._clock < clock) {
      const tree = this._maybePromote(client, structs, structs.length - (index + 1))
      if (tree !== null) {
        return tree.getCleanStart(transaction, clock)
      }
      const right = splitStruct(transaction, struct, clock - struct._clock)
      structs.splice(index + 1, 0, right)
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return tree.getCleanEnd(transaction, clock)
      }
    }
    const structs = this.clients.get(client) || []
    const index = findIndexSS(structs, clock)
    const struct = structs[index]
    if (clock !== struct._clock + struct.length - 1 && struct.isItem) {
      const tree = this._maybePromote(client, structs, structs.length - (index + 1))
      if (tree !== null) {
        return tree.getCleanEnd(transaction, clock)
      }
      structs.splice(index + 1, 0, /** @type {Item} */ (struct).split(transaction, clock - struct._clock + 1))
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
    if (this._trees !== null) {
      const tree = this._trees.get(client)
      if (tree !== undefined) {
        return tree.clock
      }
    }
    const structs = this.clients.get(client)
    if (structs === undefined || structs.length === 0) {
      return 0
    }
    const lastStruct = structs[structs.length - 1]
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
