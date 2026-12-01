import * as error from 'lib0/error'
import * as binary from 'lib0/binary'
import * as env from 'lib0/environment'
import * as object from 'lib0/object'

import { AbstractStruct, _rawStructId } from '../structs/AbstractStruct.js'

import { ID, createID, findRootTypeKey } from '../utils/ID.js'
import { createGCRaw } from '../structs/GC.js'
import { writeLeftIDRaw, writeRightIDRaw } from '../utils/UpdateEncoder.js'

import {
  defaultGcFilter,
  recordGcMergeRange,
  replaceStruct,
  findIndexSS,
  findIndexSSFrom,
  findIndexSSBackward,
  getItemCleanEndRaw,
  addChangedTypeToTransaction
} from '../utils/transaction-helpers.js'

const isDevMode = env.getVariable('node_env') === 'development'

/**
 * Shared read-only empty `Map` sentinel for attribute-free `YNode._map` instances,
 * materialized lazily to a fresh mutable `Map` on first map-attribute integration.
 * In `development` mode, mutators throw loudly to catch accidental direct writes while
 * production keeps the exact stock `Map` V8 hidden class (zero polymorphic IC overhead).
 *
 * @type {Map<string, Item>}
 */
export const EMPTY_YMAP = new Map()
if (isDevMode) {
  EMPTY_YMAP.set = () => { throw error.unexpectedCase() }
  EMPTY_YMAP.delete = () => { throw error.unexpectedCase() }
  EMPTY_YMAP.clear = () => { throw error.unexpectedCase() }
}

/**
 * Sparse storage for `Item.redone` pointers, gated by `binary.BIT5` on `item.info`.
 * Avoids an own property slot on every `Item` (0 entries on documents without undo/redo).
 *
 * @type {WeakMap<Item, ID>}
 */
const _redoneMap = new WeakMap()

/**
 * Sparse storage for `Item.parentSub` keys (YMap / YNode attribute keys), gated by
 * `binary.BIT10` on `item.info`. Avoids an own property slot on every `Item` (-8 B/Item on
 * non-compressed x64 V8; 0 entries on text/array child items). Uses nullish coalescing (`??`)
 * so the empty-string key `''` is preserved accurately.
 *
 * @type {WeakMap<Item, string>}
 */
const _parentSubMap = new WeakMap()

/**
 * Internal direct lookup of `Item`'s sparse `parentSub` key (caller must check
 * `(item.info & binary.BIT10) !== 0` first). Not exported from `src/index.js`.
 *
 * @param {Item} item
 * @return {string | undefined}
 */
export const getParentSubRaw = item => _parentSubMap.get(item)

/**
 * Sparse per-`YNode` count of direct child `Item`s with `keep === true`, maintained in O(1)
 * on `Item#keep` transitions and `Item#mergeWith`. Enables `UndoManager` to release ancestor
 * `keep` flags in strict O(depth) without scanning `_start`/`_map` chains.
 *
 * @type {WeakMap<object, number>}
 */
const _keptChildCounts = new WeakMap()

/**
 * Whether `node` currently has any direct child `Item` with `keep === true`.
 *
 * @param {object} node
 * @return {boolean}
 */
export const hasKeptChildren = node => (_keptChildCounts.get(node) || 0) > 0

/**
 * Module-level scratch sets reused by `Item.prototype.integrate` for multi-sibling YATA conflict
 * resolution (non-reentrant synchronous loop; always cleared in `finally` so zero `Item` refs
 * are retained across calls).
 *
 * @type {Set<Item>}
 */
const _conflictingItems = new Set()
/**
 * @type {Set<Item>}
 */
const _itemsBeforeOrigin = new Set()

/**
 * Clear all search markers on `parent` and reset the `marker` bit on each referenced Item.
 * Preserves `parent._searchMarker` as an array (never sets it to `null`) so formatted types
 * retain search-marker acceleration.
 *
 * @param {YNode<any>} parent
 */
const clearParentSearchMarkers = parent => {
  const searchMarker = parent._searchMarker
  if (searchMarker !== null && searchMarker.length > 0) {
    for (let i = 0; i < searchMarker.length; i++) {
      searchMarker[i].p.marker = false
    }
    searchMarker.length = 0
  }
}

/**
 * @todo This should return several items
 *
 * @param {StructStore} store
 * @param {ID} id
 * @return {{item:Item, diff:number}}
 */
export const followRedone = (store, id) => {
  /**
   * @type {ID|null}
   */
  let nextID = id
  let diff = 0
  let item
  do {
    const targetClock = nextID.clock + diff
    item = store.getItemRaw(nextID.client, targetClock)
    diff = targetClock - item._clock
    nextID = item.redone
  } while (nextID !== null && item.isItem)
  return {
    item, diff
  }
}

/**
 * Whether `str` ends with a UTF-16 high surrogate (`0xD800..0xDBFF`).
 * Cached in `Item.info & binary.BIT6` on creation/update so `Transaction` can verify
 * surrogate-safe merge boundaries in O(1) without calling `charCodeAt` on a `ConsString`
 * (which would force V8 to flatten the entire string).
 *
 * @param {string} str
 * @return {boolean}
 */
const endsWithHighSurrogate = str => {
  const n = str.length
  if (n === 0) return false
  const c = str.charCodeAt(n - 1)
  return c >= 0xD800 && c <= 0xDBFF
}

/**
 * Surrogate-safe left half of splitting a string at UTF-16 `offset` (mirrors `ContentString#splice`).
 *
 * @param {string} str
 * @param {number} offset
 * @return {string}
 */
export const splitStringLeft = (str, offset) => {
  const c = str.charCodeAt(offset - 1)
  return (c >= 0xD800 && c <= 0xDBFF) ? str.slice(0, offset - 1) + '\uFFFD' : str.slice(0, offset)
}

/**
 * Surrogate-safe right half of splitting a string at UTF-16 `offset` (mirrors `ContentString#splice`).
 *
 * @param {string} str
 * @param {number} offset
 * @return {string}
 */
export const splitStringRight = (str, offset) => {
  const c = str.charCodeAt(offset - 1)
  if (c >= 0xD800 && c <= 0xDBFF) {
    const c2 = str.charCodeAt(offset)
    if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
      return '\uFFFD' + str.slice(offset + 1)
    }
  }
  return str.slice(offset)
}

/**
 * Surrogate-safe slice `str[offset .. str.length - offsetEnd)` matching `ContentString#splice`,
 * ensuring V1 and V2 encoders never emit unsanitized lone surrogates when slicing strings.
 *
 * @param {string} str
 * @param {number} offset
 * @param {number} offsetEnd
 * @return {string}
 */
export const sliceStringSafe = (str, offset, offsetEnd) => {
  const end = str.length - offsetEnd
  if (offset >= end) return ''
  let s = offset > 0 ? splitStringRight(str, offset) : str
  if (offsetEnd > 0) s = splitStringLeft(s, s.length - offsetEnd)
  return s
}

/**
 * Abstract class that represents any content.
 */
export class Item extends AbstractStruct {
  /**
   * @param {ID} id
   * @param {Item | null} left
   * @param {ID | null} origin
   * @param {Item | null} right
   * @param {ID | null} rightOrigin
   * @param {YNode|ID|string|null} parent Is a type if integrated, is null if it is possible to copy parent from left or right, is ID before integration to search for it, is string if child of top-level-parent
   * @param {string | null} parentSub
   * @param {AbstractContent | string} content
   */
  constructor (id, left, origin, right, rightOrigin, parent, parentSub, content) {
    const rawContent = typeof content === 'string'
      ? content
      : (content.constructor === ContentString ? /** @type {ContentString} */ (content).str : content)
    const isStr = typeof rawContent === 'string'
    super(id, isStr ? rawContent.length : rawContent.getLength())
    /**
     * Inline client component of `origin` (valid when `(this.info & binary.BIT8) !== 0`).
     * @type {number}
     */
    this._originClient = origin !== null ? origin.client : 0
    /**
     * Inline clock component of `origin` (valid when `(this.info & binary.BIT8) !== 0`).
     * @type {number}
     */
    this._originClock = origin !== null ? origin.clock : 0
    /**
     * The item that is currently to the left of this item.
     * @type {Item | null}
     */
    this.left = left
    /**
     * The item that is currently to the right of this item.
     * @type {Item | null}
     */
    this.right = right
    /**
     * Inline client component of `rightOrigin` (valid when `(this.info & binary.BIT7) !== 0`).
     * @type {number}
     */
    this._rightOriginClient = rightOrigin !== null ? rightOrigin.client : 0
    /**
     * Inline clock component of `rightOrigin` (valid when `(this.info & binary.BIT7) !== 0`).
     * @type {number}
     */
    this._rightOriginClock = rightOrigin !== null ? rightOrigin.clock : 0
    /**
     * @type {YNode|ID|string|null}
     */
    this.parent = parent
    /**
     * Raw content payload: JS `string` directly for `ContentString` items (eliminating 32B
     * `ContentString` wrapper objects from the retained heap), or `AbstractContent` for all
     * other content types.
     * @type {AbstractContent | string}
     */
    this._content = rawContent
    /**
     * bit1: keep
     * bit2: countable
     * bit3: deleted
     * bit4: mark - mark node as fast-search-marker
     * bit5: hasRedone - item has an entry in `_redoneMap`
     * bit6: endsWithHighSurrogate - inlined string `_content` ends with UTF-16 `0xD800..0xDBFF`
     * bit7: hasRightOrigin - `_rightOriginClient`/`_rightOriginClock` are valid
     * bit8: hasOrigin - `_originClient`/`_originClock` are valid
     * bit9: keptBoundary - bounded-UndoManager StackItem delete boundary (prevents cross-StackItem tombstone merge; cleared on unkeep/gc)
     * bit10: hasParentSub - item has an entry in `_parentSubMap`
     * bit11: gcPending - transient deferred-GC mark set by `ContentType#gc(..., deferGc=true)` and materialized into `GC` during `mergeStructsFrom`/`flushGcMergeRanges` before transaction cleanup completes
     * @type {number}
     */
    this.info = ((isStr || rawContent.isCountable()) ? binary.BIT2 : 0) |
      ((isStr && endsWithHighSurrogate(rawContent)) ? binary.BIT6 : 0) |
      (origin !== null ? binary.BIT8 : 0) |
      (rightOrigin !== null ? binary.BIT7 : 0)
    if (parentSub != null) {
      this.info |= binary.BIT10
      _parentSubMap.set(this, /** @type {string} */ (parentSub))
    }
  }

  /**
   * Public content accessor. Materializes a `ContentString` view on demand for inlined string items.
   *
   * @type {AbstractContent}
   */
  get content () {
    return typeof this._content === 'string' ? new ContentString(this._content) : this._content
  }

  /**
   * @param {AbstractContent | string} c
   */
  set content (c) {
    const raw = typeof c === 'string'
      ? c
      : (c.constructor === ContentString ? /** @type {ContentString} */ (c).str : c)
    this._content = raw
    if (typeof raw === 'string' && endsWithHighSurrogate(raw)) {
      this.info |= binary.BIT6
    } else {
      this.info &= ~binary.BIT6
    }
  }

  /**
   * The item that was originally to the left of this item.
   *
   * @type {ID | null}
   */
  get origin () {
    return (this.info & binary.BIT8) !== 0 ? createID(this._originClient, this._originClock) : null
  }

  /**
   * @param {ID | null} id
   */
  set origin (id) {
    if (id == null) {
      this.info &= ~binary.BIT8
      this._originClient = 0
      this._originClock = 0
    } else {
      this._originClient = id.client
      this._originClock = id.clock
      this.info |= binary.BIT8
    }
  }

  /**
   * The item that was originally to the right of this item.
   *
   * @type {ID | null}
   */
  get rightOrigin () {
    return (this.info & binary.BIT7) !== 0 ? createID(this._rightOriginClient, this._rightOriginClock) : null
  }

  /**
   * @param {ID | null} id
   */
  set rightOrigin (id) {
    if (id == null) {
      this.info &= ~binary.BIT7
      this._rightOriginClient = 0
      this._rightOriginClock = 0
    } else {
      this._rightOriginClient = id.client
      this._rightOriginClock = id.clock
      this.info |= binary.BIT7
    }
  }

  /**
   * This is used to mark the item as an indexed fast-search marker
   *
   * @type {boolean}
   */
  set marker (isMarked) {
    if (((this.info & binary.BIT4) > 0) !== isMarked) {
      this.info ^= binary.BIT4
    }
  }

  get marker () {
    return (this.info & binary.BIT4) > 0
  }

  /**
   * If true, do not garbage collect this Item.
   */
  get keep () {
    return (this.info & binary.BIT1) > 0
  }

  set keep (doKeep) {
    const next = Boolean(doKeep)
    if (!next) {
      this.info &= ~binary.BIT9
    }
    if (this.keep !== next) {
      this.info ^= binary.BIT1
      const p = this.parent
      if (p !== null && typeof p === 'object') {
        const prev = _keptChildCounts.get(p) || 0
        if (next) {
          _keptChildCounts.set(p, prev + 1)
        } else if (prev <= 1) {
          _keptChildCounts.delete(p)
        } else {
          _keptChildCounts.set(p, prev - 1)
        }
      }
    }
  }

  get countable () {
    return (this.info & binary.BIT2) > 0
  }

  /**
   * Whether this item was deleted or not.
   * @type {Boolean}
   */
  get deleted () {
    return (this.info & binary.BIT3) > 0
  }

  set deleted (doDelete) {
    if (this.deleted !== doDelete) {
      this.info ^= binary.BIT3
    }
  }

  markDeleted () {
    this.info |= binary.BIT3
  }

  /**
   * If the parent refers to this item with some kind of key (e.g. YMap), the
   * key is specified here. If `parentSub === null`, `parent._start` is the list
   * in which to insert this item; otherwise it is `parent._map`.
   *
   * @type {string | null}
   */
  get parentSub () {
    return (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
  }

  /**
   * @param {string | null} sub
   */
  set parentSub (sub) {
    if (sub == null) {
      if ((this.info & binary.BIT10) !== 0) {
        this.info ^= binary.BIT10
        _parentSubMap.delete(this)
      }
    } else {
      this.info |= binary.BIT10
      _parentSubMap.set(this, sub)
    }
  }

  /**
   * If this item's effect is redone this refers to the item that undid
   * this operation.
   *
   * @type {ID | null}
   */
  get redone () {
    return (this.info & binary.BIT5) !== 0 ? (_redoneMap.get(this) || null) : null
  }

  /**
   * @param {ID | null} id
   */
  set redone (id) {
    if (id == null) {
      if ((this.info & binary.BIT5) !== 0) {
        this.info ^= binary.BIT5
        _redoneMap.delete(this)
      }
    } else {
      this.info |= binary.BIT5
      _redoneMap.set(this, id)
    }
  }

  /**
   * @param {Transaction} transaction
   * @param {number} offset
   */
  integrate (transaction, offset) {
    if (offset > 0) {
      this._clock += offset
      this.left = getItemCleanEndRaw(transaction, transaction.doc.store, this._client, this._clock - 1)
      this._originClient = this._client
      this._originClock = this._clock - 1
      this.info |= binary.BIT8
      const c = this._content
      if (typeof c === 'string') {
        const sliced = splitStringRight(c, offset)
        this._content = sliced
        if (endsWithHighSurrogate(sliced)) {
          this.info |= binary.BIT6
        } else {
          this.info &= ~binary.BIT6
        }
      } else {
        this._content = c.constructor === ContentDeleted
          ? createContentDeleted(this.length - offset)
          : c.splice(offset)
      }
      this.length -= offset
    }

    if (this.parent) {
      const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
      if ((!this.left && (!this.right || this.right.left !== null)) || (this.left && this.left.right !== this.right)) {
        /**
         * @type {Item|null}
         */
        let left = this.left

        /**
         * @type {Item|null}
         */
        let o
        // set o to the first conflicting item
        if (left !== null) {
          o = left.right
        } else if (parentSub !== null) {
          o = /** @type {YNode} */ (this.parent)._map.get(parentSub) || null
          while (o !== null && o.left !== null) {
            o = o.left
          }
        } else {
          o = /** @type {YNode} */ (this.parent)._start
        }
        if (o !== null && o !== this.right) {
          const thisHasOrigin = (this.info & binary.BIT8) !== 0
          const thisOriginClient = this._originClient
          const thisOriginClock = this._originClock
          const thisHasRightOrigin = (this.info & binary.BIT7) !== 0
          const thisRightOriginClient = this._rightOriginClient
          const thisRightOriginClock = this._rightOriginClock
          if (o.right === this.right) {
            // Single conflicting sibling fast path: on iteration 0 `conflictingItems` contains `o`,
            // so Case 2 (`!conflictingItems.has(oOriginItem)`) can never advance `left`.
            const oHasOrigin = (o.info & binary.BIT8) !== 0
            if (
              thisHasOrigin === oHasOrigin &&
              (!thisHasOrigin || (thisOriginClient === o._originClient && thisOriginClock === o._originClock)) &&
              o._client < this._client
            ) {
              left = o
            }
          } else {
            // Let c in conflictingItems, b in itemsBeforeOrigin
            // ***{origin}bbbb{this}{c,b}{c,b}{o}***
            // Note that conflictingItems is a subset of itemsBeforeOrigin
            const conflictingItems = _conflictingItems
            const itemsBeforeOrigin = _itemsBeforeOrigin
            const store = transaction.doc.store
            try {
              while (o !== null && o !== this.right) {
                itemsBeforeOrigin.add(o)
                conflictingItems.add(o)
                const oHasOrigin = (o.info & binary.BIT8) !== 0
                if (thisHasOrigin === oHasOrigin && (!thisHasOrigin || (thisOriginClient === o._originClient && thisOriginClock === o._originClock))) {
                  // case 1
                  if (o._client < this._client) {
                    left = o
                    conflictingItems.clear()
                  } else if (
                    thisHasRightOrigin === ((o.info & binary.BIT7) !== 0) &&
                    (!thisHasRightOrigin || (thisRightOriginClient === o._rightOriginClient && thisRightOriginClock === o._rightOriginClock))
                  ) {
                    // this and o are conflicting and point to the same integration points. The id decides which item comes first.
                    // Since this is to the left of o, we can break here
                    break
                  } // else, o might be integrated before an item that this conflicts with. If so, we will find it in the next iterations
                } else if (oHasOrigin) {
                  const oOriginItem = store.getItemRaw(o._originClient, o._originClock)
                  if (itemsBeforeOrigin.has(oOriginItem)) { // use getItemRaw instead of getItemCleanEnd because we don't want / need to split items.
                    // case 2
                    if (!conflictingItems.has(oOriginItem)) {
                      left = o
                      conflictingItems.clear()
                    }
                  } else {
                    break
                  }
                } else {
                  break
                }
                o = o.right
              }
            } finally {
              itemsBeforeOrigin.clear()
              conflictingItems.clear()
            }
          }
        }
        this.left = left
      }
      // reconnect left/right + update parent map/start if necessary
      if (this.left !== null) {
        const right = this.left.right
        this.right = right
        this.left.right = this
      } else {
        let r
        if (parentSub !== null) {
          r = /** @type {YNode} */ (this.parent)._map.get(parentSub) || null
          while (r !== null && r.left !== null) {
            r = r.left
          }
        } else {
          r = /** @type {YNode} */ (this.parent)._start
          ;/** @type {YNode} */ (this.parent)._start = this
        }
        this.right = r
      }
      if (this.right !== null) {
        this.right.left = this
      } else if (parentSub !== null) {
        // set as current parent value if right === null and this is parentSub
        const parentNode = /** @type {YNode} */ (this.parent)
        if (parentNode._map === EMPTY_YMAP) {
          parentNode._map = new Map()
        }
        parentNode._map.set(parentSub, this)
        if (this.left !== null) {
          // this is the current attribute value of parent. delete the previous value
          this.left.delete(transaction)
        }
      }
      // adjust length of parent
      const parent = /** @type {YNode} */ (this.parent)
      if (parentSub === null) {
        if (this.countable && !this.deleted) {
          parent._length += this.length
        }
        if ((parent._flags & 8) === 0) {
          clearParentSearchMarkers(parent)
        }
      }
      transaction._addInsert(this._client, this._clock, this.length)
      transaction.doc.store.add(this)
      if (typeof this._content !== 'string') {
        this._content.integrate(transaction, this)
      }
      // add parent to transaction.changed
      addChangedTypeToTransaction(transaction, parent, parentSub)
      if ((parent._item !== null && parent._item.deleted) || (parentSub !== null && this.right !== null)) {
        // delete if parent is deleted or if this is not the current attribute value of parent
        this.delete(transaction)
      }
    } else {
      // parent is not defined. Integrate GC struct instead
      createGCRaw(this._client, this._clock, this.length).integrate(transaction, 0)
    }
  }

  /**
   * Returns the next non-deleted item
   */
  get next () {
    let n = this.right
    while (n !== null && n.deleted) {
      n = n.right
    }
    return n
  }

  /**
   * Returns the previous non-deleted item
   */
  get prev () {
    let n = this.left
    while (n !== null && n.deleted) {
      n = n.left
    }
    return n
  }

  /**
   * Computes the last content address of this Item.
   */
  get lastId () {
    return createID(this._client, this._clock + this.length - 1)
  }

  /**
   * Try to merge two items
   *
   * @param {Item} right
   * @param {boolean} [capKeptMerge=false] When `true` (`doc.gc === true`), cap merged kept-deleted
   *   tombstone chunks at 4096 units so rolling eviction or single-step undo never flattens/copies
   *   unbounded multi-MB `ConsString` / `ContentAny` tombstones.
   * @return {boolean}
   */
  mergeWith (right, capKeptMerge = false) {
    const lc = this._content
    const rc = right._content
    const isStringContent = typeof lc === 'string'
    const isDeletedContent = !isStringContent && lc.constructor === ContentDeleted
    if (
      this.constructor === right.constructor &&
      this.right === right &&
      this._client === right._client &&
      this._clock + this.length === right._clock &&
      (right.info & binary.BIT8) !== 0 &&
      right._originClient === this._client &&
      right._originClock === this._clock + this.length - 1 &&
      ((this.info ^ right.info) & (binary.BIT1 | binary.BIT3 | binary.BIT7)) === 0 &&
      ((this.info & binary.BIT7) === 0 || (this._rightOriginClient === right._rightOriginClient && this._rightOriginClock === right._rightOriginClock)) &&
      ((this.info | right.info) & binary.BIT5) === 0 &&
      (right.info & binary.BIT9) === 0 &&
      (!capKeptMerge || (this.info & binary.BIT3) === 0 || (this.info & binary.BIT1) === 0 || isDeletedContent || this.length + right.length <= 4096) &&
      (isStringContent
        ? typeof rc === 'string'
        : (typeof rc !== 'string' && lc.constructor === rc.constructor && (isDeletedContent || lc.mergeWith(rc))))
    ) {
      if (isStringContent) {
        const oldLen = lc.length
        const rcStr = /** @type {string} */ (rc)
        const newLen = oldLen + rcStr.length
        this._content = lc + rcStr
        if (oldLen >= 256 && ((oldLen ^ newLen) >= oldLen)) {
          // Periodic power-of-2 flatten caps ConsString tree depth while amortizing to ~1.3 B/key;
          // using the charCodeAt result to refresh BIT6 prevents TurboFan DCE.
          if (endsWithHighSurrogate(this._content)) {
            this.info |= binary.BIT6
          } else {
            this.info &= ~binary.BIT6
          }
        } else {
          this.info = (this.info & ~binary.BIT6) | (right.info & binary.BIT6)
        }
      }
      const searchMarker = /** @type {YNode} */ (this.parent)._searchMarker
      if (searchMarker && right.marker) {
        for (let i = searchMarker.length - 1; i >= 0; i--) {
          const marker = searchMarker[i]
          if (marker.p === right) {
            right.marker = false
            if (this.marker) {
              // `this` already has a marker; remove duplicate instead of aliasing
              searchMarker.splice(i, 1)
            } else {
              // right is going to be "forgotten" so we need to update the marker
              marker.p = this
              this.marker = true
              // adjust marker index
              if (!this.deleted && this.countable) {
                marker.index -= this.length
              }
            }
          }
        }
      }
      if (right.keep) {
        right.keep = false
      }
      this.right = right.right
      if (this.right !== null) {
        this.right.left = this
      }
      this.length += right.length
      if (isDeletedContent) {
        this._content = createContentDeleted(this.length)
      }
      return true
    }
    return false
  }

  /**
   * Mark this Item as deleted.
   *
   * @param {Transaction} transaction
   */
  delete (transaction) {
    if (!this.deleted) {
      const parent = /** @type {YNode} */ (this.parent)
      const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
      // adjust the length of parent
      if (parentSub === null) {
        if (this.countable) {
          parent._length -= this.length
        }
        if ((parent._flags & 8) === 0) {
          clearParentSearchMarkers(parent)
        }
      }
      this.markDeleted()
      transaction.deleteSet.add(this._client, this._clock, this.length)
      addChangedTypeToTransaction(transaction, parent, parentSub)
      if (typeof this._content !== 'string') {
        this._content.delete(transaction)
      }
    }
  }

  /**
   * @param {Transaction} tr
   * @param {boolean} parentGCd
   * @param {function(Item):boolean} [gcFilter]
   * @param {Set<YNode>|null} [protectedTypes]
   * @param {boolean} [isDefaultFilter]
   * @param {boolean} [deferGc]
   */
  gc (tr, parentGCd, gcFilter = tr.doc.gcFilter, protectedTypes = null, isDefaultFilter = gcFilter === defaultGcFilter, deferGc = false) {
    if (!this.deleted) {
      throw error.unexpectedCase()
    }
    const c = this._content
    const isStr = typeof c === 'string'
    if ((!parentGCd || (this.info & binary.BIT5) !== 0) && !isStr && c.constructor === ContentDeleted) {
      return
    }
    if (
      this.keep ||
      (!isDefaultFilter && (isStr || c.constructor !== ContentDeleted) && !gcFilter(this)) ||
      (!isStr && c.constructor === ContentType && hasProtectedDescendant(tr, /** @type {ContentType} */ (c).type, gcFilter, protectedTypes, isDefaultFilter))
    ) {
      return
    }
    if (!isStr) {
      if (c.constructor === ContentType) {
        /** @type {ContentType} */ (c).gc(tr, deferGc)
      } else {
        c.gc(tr)
      }
    }
    if (this.marker && this.parent !== null) {
      clearParentSearchMarkers(/** @type {YNode} */ (this.parent))
    }
    if (parentGCd && (this.info & binary.BIT5) === 0) {
      replaceStruct(tr, this, createGCRaw(this._client, this._clock, this.length))
    } else {
      this._content = createContentDeleted(this.length)
      this.info &= ~(binary.BIT2 | binary.BIT6 | binary.BIT9)
    }
  }

  /**
   * Split this into two items
   * @param {Transaction?} transaction
   * @param {number} diff
   * @return {Item}
   */
  split (transaction, diff) {
    // create rightItem
    const client = this._client
    const clock = this._clock
    /** @type {AbstractContent | string} */
    let rightContent
    const c = this._content
    if (typeof c === 'string') {
      rightContent = splitStringRight(c, diff)
      this._content = splitStringLeft(c, diff)
      // `splitStringLeft` replaces any trailing high surrogate with '\uFFFD', so BIT6 is always 0.
      this.info &= ~binary.BIT6
    } else if (c.constructor === ContentDeleted) {
      rightContent = createContentDeleted(this.length - diff)
      this._content = createContentDeleted(diff)
    } else {
      rightContent = c.splice(diff)
    }
    const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
    const rightItem = createItemRaw(
      client,
      clock + diff,
      this,
      client,
      clock + diff - 1,
      true,
      this.right,
      this._rightOriginClient,
      this._rightOriginClock,
      (this.info & binary.BIT7) !== 0,
      this.parent,
      parentSub,
      rightContent
    )
    if (this.deleted) {
      rightItem.markDeleted()
    }
    if (this.keep) {
      rightItem.keep = true
    }
    if ((this.info & binary.BIT5) !== 0) {
      const redone = _redoneMap.get(this)
      if (redone !== undefined) {
        rightItem.redone = createID(redone.client, redone.clock + diff)
      }
    }
    if (transaction != null) {
      // update left (do not set leftItem.rightOrigin as it will lead to problems when syncing)
      this.right = rightItem
      // update right
      if (rightItem.right !== null) {
        rightItem.right.left = rightItem
      }
      // right is more specific.
      transaction._mergeStructs.push(rightItem)
      // update parent._map
      if (parentSub !== null && rightItem.right === null) {
        const parentNode = /** @type {YNode} */ (rightItem.parent)
        if (parentNode._map === EMPTY_YMAP) {
          parentNode._map = new Map()
        }
        parentNode._map.set(parentSub, rightItem)
      }
    } else {
      rightItem.left = null
      rightItem.right = null
    }
    this.length = diff
    return rightItem
  }

  /**
   * Transform the properties of this type to binary and write it to an
   * BinaryEncoder.
   *
   * This is called when this Item is sent to a remote peer.
   *
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder The encoder to write data to.
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    const c = this._content
    const isStr = typeof c === 'string'
    writeItemHeader(this, encoder, offset, isStr ? 4 : c.getRef())
    if (isStr) {
      encoder.writeString((offset === 0 && offsetEnd === 0) ? c : sliceStringSafe(c, offset, offsetEnd))
    } else {
      c.write(encoder, offset, offsetEnd)
    }
  }

  get ref () {
    return typeof this._content === 'string' ? 4 : this._content.getRef()
  }
}

/**
 * Shared Item header writer used by `Item#write` and `writeItemWithStringOverride`.
 *
 * @param {Item} item
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} offset
 * @param {number} ref
 */
const writeItemHeader = (item, encoder, offset, ref) => {
  const hasOrigin = offset > 0 || (item.info & binary.BIT8) !== 0
  const hasRightOrigin = (item.info & binary.BIT7) !== 0
  const hasParentSub = (item.info & binary.BIT10) !== 0
  const info = (ref & binary.BITS5) |
    (hasOrigin ? binary.BIT8 : 0) | // origin is defined
    (hasRightOrigin ? binary.BIT7 : 0) | // right origin is defined
    (hasParentSub ? binary.BIT6 : 0) // parentSub is non-null
  encoder.writeInfo(info)
  if (hasOrigin) {
    if (offset > 0) {
      writeLeftIDRaw(encoder, item._client, item._clock + offset - 1)
    } else {
      writeLeftIDRaw(encoder, item._originClient, item._originClock)
    }
  }
  if (hasRightOrigin) {
    writeRightIDRaw(encoder, item._rightOriginClient, item._rightOriginClock)
  }
  if (!hasOrigin && !hasRightOrigin) {
    const parent = /** @type {YNode} */ (item.parent)
    if (parent._item !== undefined) {
      const parentItem = parent._item
      if (parentItem === null) {
        // parent type on y._map
        // find the correct key
        const ykey = findRootTypeKey(parent)
        encoder.writeParentInfo(true) // write parentYKey
        encoder.writeString(ykey)
      } else {
        encoder.writeParentInfo(false) // write parent id
        writeLeftIDRaw(encoder, parentItem._client, parentItem._clock)
      }
    } else if (parent.constructor === String) { // this edge case was added by differential updates
      encoder.writeParentInfo(true) // write parentYKey
      encoder.writeString(parent)
    } else if (parent.constructor === ID) {
      encoder.writeParentInfo(false) // write parent id
      encoder.writeLeftID(parent)
    } else {
      error.unexpectedCase()
    }
    if (hasParentSub) {
      encoder.writeString(/** @type {string} */ (_parentSubMap.get(item)))
    }
  }
}

/**
 * Write a string `Item` tail slice using a pre-captured `strOverride` instead of calling
 * `sliceStringSafe(item._content, offset, 0)` (which would force V8 to flatten a growing
 * `ConsString` on every keystroke). Wire-identical to `item.write(encoder, offset, 0)`.
 *
 * @param {Item} item
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} offset
 * @param {string} strOverride
 *
 * @private
 */
export const writeItemWithStringOverride = (item, encoder, offset, strOverride) => {
  writeItemHeader(item, encoder, offset, 4)
  encoder.writeString(strOverride)
}

/**
 * @type {true}
 */
Item.prototype.isItem = true

/**
 * Construct an `Item` from primitive `(client, clock)` and origin/rightOrigin coordinates without
 * allocating any `ID` objects, preserving V8's single monomorphic `Item` hidden class.
 *
 * @param {number} client
 * @param {number} clock
 * @param {Item | null} left
 * @param {number} originClient
 * @param {number} originClock
 * @param {boolean} hasOrigin
 * @param {Item | null} right
 * @param {number} rightOriginClient
 * @param {number} rightOriginClock
 * @param {boolean} hasRightOrigin
 * @param {YNode | ID | string | null} parent
 * @param {string | null} parentSub
 * @param {AbstractContent | string} content
 * @return {Item}
 *
 * @private
 * @function
 */
export const createItemRaw = (client, clock, left, originClient, originClock, hasOrigin, right, rightOriginClient, rightOriginClock, hasRightOrigin, parent, parentSub, content) => {
  const item = new Item(_rawStructId, left, null, right, null, parent, parentSub, content)
  item._client = client
  item._clock = clock
  if (hasOrigin) {
    item._originClient = originClient
    item._originClock = originClock
    item.info |= binary.BIT8
  }
  if (hasRightOrigin) {
    item._rightOriginClient = rightOriginClient
    item._rightOriginClock = rightOriginClock
    item.info |= binary.BIT7
  }
  return item
}

/**
 * Do not implement this class!
 */
export class AbstractContent {
  /**
   * @return {number}
   */
  getLength () {
    throw error.methodUnimplemented()
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    throw error.methodUnimplemented()
  }

  /**
   * Should return false if this Item is some kind of meta information
   * (e.g. format information).
   *
   * * Whether this Item should be addressable via `yarray.get(i)`
   * * Whether this Item should be counted when computing yarray.length
   *
   * @return {boolean}
   */
  isCountable () {
    throw error.methodUnimplemented()
  }

  /**
   * @return {AbstractContent}
   */
  copy () {
    throw error.methodUnimplemented()
  }

  /**
   * @param {number} _offset
   * @return {AbstractContent}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {AbstractContent} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   */
  gc (_transaction) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} _encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (_encoder, _offset, _offsetEnd) {
    throw error.methodUnimplemented()
  }

  /**
   * @return {1|2|3|4|5|6|7|8|9}
   */
  getRef () {
    throw error.methodUnimplemented()
  }
}

export class ContentAny {
  /**
   * @param {Array<any>} arr
   */
  constructor (arr) {
    /**
     * @type {Array<any>}
     */
    this.arr = arr
    /**
     * Copy-on-Write guard: true while `this.arr` may be aliased externally (caller input,
     * `getContent()`, `copy()`, or `isDevMode` frozen arrays).
     * @type {boolean}
     */
    this._shared = true
    isDevMode && object.deepFreeze(arr)
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.arr.length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    this._shared = true
    return this.arr
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentAny}
   */
  copy () {
    this._shared = true
    return new ContentAny(this.arr)
  }

  /**
   * @param {number} offset
   * @return {ContentAny}
   */
  splice (offset) {
    const right = new ContentAny(this.arr.slice(offset))
    right._shared = isDevMode
    this.arr = this.arr.slice(0, offset)
    this._shared = isDevMode
    return right
  }

  /**
   * @param {ContentAny} right
   * @return {boolean}
   */
  mergeWith (right) {
    if (isDevMode) {
      this.arr = this.arr.concat(right.arr)
      this._shared = true
      return true
    }
    const larr = this.arr
    const rarr = right.arr
    const rlen = rarr.length
    if (this._shared) {
      const llen = larr.length
      const merged = new Array(llen + rlen)
      for (let i = 0; i < llen; i++) {
        merged[i] = larr[i]
      }
      for (let i = 0; i < rlen; i++) {
        merged[llen + i] = rarr[i]
      }
      this.arr = merged
      this._shared = false
    } else {
      for (let i = 0; i < rlen; i++) {
        larr.push(rarr[i])
      }
    }
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    const end = this.arr.length - offsetEnd
    encoder.writeLen(end - offset)
    for (let i = offset; i < end; i++) {
      const c = this.arr[i]
      encoder.writeAny(c)
    }
  }

  /**
   * @return {8}
   */
  getRef () {
    return 8
  }
}

export class ContentBinary {
  /**
   * @param {Uint8Array} content
   */
  constructor (content) {
    this.content = content
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.content]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentBinary}
   */
  copy () {
    return new ContentBinary(this.content)
  }

  /**
   * @param {number} _offset
   * @return {ContentBinary}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentBinary} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeBuf(this.content)
  }

  /**
   * @return {3}
   */
  getRef () {
    return 3
  }
}

export class ContentDeleted {
  /**
   * @param {number} len
   */
  constructor (len) {
    this.len = len
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.len
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return []
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return false
  }

  /**
   * @return {ContentDeleted}
   */
  copy () {
    return new ContentDeleted(this.len)
  }

  /**
   * @param {number} offset
   * @return {ContentDeleted}
   */
  splice (offset) {
    if (_contentDeletedCache[this.len] === this) {
      throw error.create('Cannot mutate cached ContentDeleted instance; call copy() first')
    }
    const right = new ContentDeleted(this.len - offset)
    this.len = offset
    return right
  }

  /**
   * @param {ContentDeleted} right
   * @return {boolean}
   */
  mergeWith (right) {
    if (_contentDeletedCache[this.len] === this) {
      throw error.create('Cannot mutate cached ContentDeleted instance; call copy() first')
    }
    this.len += right.len
    return true
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    transaction.deleteSet.add(item._client, item._clock, this.len)
    item.markDeleted()
  }

  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeLen(this.len - offset - offsetEnd)
  }

  /**
   * @return {1}
   */
  getRef () {
    return 1
  }
}

const maxContentDeletedCacheLen = 64

/**
 * Lazily populated pool of frozen flyweight `ContentDeleted` instances for lengths `1..64`.
 *
 * @type {Array<ContentDeleted | undefined>}
 */
const _contentDeletedCache = new Array(maxContentDeletedCacheLen + 1)

/**
 * Return an immutable flyweight `ContentDeleted` for small integer lengths (`1..64`), or a fresh
 * `ContentDeleted` instance for larger lengths. Internal callers replace `item.content` rather
 * than mutating `.len` in place; `ContentDeleted#copy` always returns a fresh mutable instance.
 *
 * @param {number} len
 * @return {ContentDeleted}
 *
 * @private
 * @function
 */
export const createContentDeleted = len => {
  if (len >= 1 && len <= maxContentDeletedCacheLen && (len | 0) === len) {
    let cached = _contentDeletedCache[len]
    if (cached === undefined) {
      cached = new ContentDeleted(len)
      if (isDevMode) {
        Object.freeze(cached)
      }
      _contentDeletedCache[len] = cached
    }
    return cached
  }
  return new ContentDeleted(len)
}

/**
 * @private
 */
export class ContentDoc {
  /**
   * @param {string} guid
   * @param {Object<string,any>} opts
   */
  constructor (guid, opts) {
    /**
     * @type {Doc?}
     */
    this.doc = null
    this.guid = guid
    this.opts = opts
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.doc]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentDoc}
   */
  copy () {
    return new ContentDoc(this.guid, this.opts)
  }

  /**
   * @param {number} _offset
   * @return {ContentDoc}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentDoc} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    const opts = this.opts
    if (this.doc == null) {
      // we get the constructor from the existing doc to avoid import the doc module, leading to a
      // circular dependency
      this.doc = /** @type {Doc} */ (new /** @type {any} */ (transaction.doc.constructor)({ guid: this.guid, ...this.opts, shouldLoad: opts.shouldLoad || opts.autoLoad || false }))
    }
    this.doc._item = item
    transaction.subdocsAdded.add(this.doc)
    if (this.doc.shouldLoad) {
      transaction.subdocsLoaded.add(this.doc)
    }
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    if (this.doc) {
      if (transaction._subdocsLoaded !== null) {
        transaction._subdocsLoaded.delete(this.doc)
      }
      if (transaction._subdocsAdded !== null && transaction._subdocsAdded.has(this.doc)) {
        transaction._subdocsAdded.delete(this.doc)
      } else {
        transaction.subdocsRemoved.add(this.doc)
      }
    }
  }

  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeString(this.guid)
    encoder.writeAny(this.opts)
  }

  /**
   * @return {9}
   */
  getRef () {
    return 9
  }
}

/**
 * @param {Doc} ydoc
 */
export const createContentDocFromDoc = ydoc => {
  /**
   * @type {any}
   */
  const opts = {}
  if (!ydoc.gc) {
    opts.gc = false
  }
  if (ydoc.autoLoad) {
    opts.autoLoad = true
  }
  if (ydoc.meta !== null) {
    opts.meta = ydoc.meta
  }
  const c = new ContentDoc(ydoc.guid, opts)
  c.doc = ydoc
  return c
}

/**
 * @private
 */
export class ContentEmbed {
  /**
   * @param {Object} embed
   */
  constructor (embed) {
    this.embed = embed
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.embed]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentEmbed}
   */
  copy () {
    return new ContentEmbed(this.embed)
  }

  /**
   * @param {number} _offset
   * @return {ContentEmbed}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentEmbed} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeJSON(this.embed)
  }

  /**
   * @return {5}
   */
  getRef () {
    return 5
  }
}

/**
 * @private
 */
export class ContentFormat {
  /**
   * @param {string} key
   * @param {Object} value
   */
  constructor (key, value) {
    this.key = key
    this.value = value
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return []
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return false
  }

  /**
   * @return {ContentFormat}
   */
  copy () {
    return Object.isFrozen(this) ? this : new ContentFormat(this.key, this.value)
  }

  /**
   * @param {number} _offset
   * @return {ContentFormat}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentFormat} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    const p = /** @type {import('../ynode.js').YNode<any>} */ (item.parent)
    p._flags |= 16
    transaction._hasFormatChange = true
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    transaction._hasFormatChange = true
    transaction._hasFormatDelete = true
  }

  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeKey(this.key)
    encoder.writeJSON(this.value)
  }

  /**
   * @return {6}
   */
  getRef () {
    return 6
  }
}

const maxContentFormatCacheSize = 512
const maxContentFormatStrLen = 64
const maxContentFormatObjCacheSize = 256
const maxContentFormatObjKeys = 4
const maxContentFormatObjValStrLen = 128

/**
 * Bounded 2-level flyweight cache for primitive `(key, value)` `ContentFormat` instances.
 *
 * @type {Map<string, Map<any, ContentFormat>>}
 */
const _contentFormatCache = new Map()
let _contentFormatCacheSize = 0

/**
 * Separate bounded 2-level flyweight cache for small flat plain-object `(key, value)`
 * `ContentFormat` instances (e.g. ProseMirror `{ em: {} }` or link `{ href, target }` marks).
 * Uses a bijective insertion-order canonical signature so V1/V2 wire property order is
 * preserved bit-for-bit, and deep-clones + freezes values so caller mutations never corrupt
 * shared entries.
 *
 * @type {Map<string, Map<string, ContentFormat>>}
 */
const _contentFormatObjCache = new Map()
let _contentFormatObjCacheSize = 0

/**
 * Copy a short string into a fresh flat string so global flyweight entries never pin a
 * multi-MB V8 SlicedString parent (e.g. from `UpdateDecoderV2.stringDecoder`).
 * Called at most once per unique cached entry.
 *
 * @param {string} s
 * @return {string}
 */
const copyShortString = s => {
  const len = s.length
  if (len === 0) return ''
  /** @type {Array<number>} */
  const codes = new Array(len)
  for (let i = 0; i < len; i++) {
    codes[i] = s.charCodeAt(i)
  }
  return String.fromCharCode.apply(null, codes)
}

/**
 * Return a frozen flyweight `ContentFormat` for bounded primitive or small flat plain-object
 * `(key, value)` pairs, or a fresh `new ContentFormat(key, value)` for uncacheable values or
 * once the respective cache cap (`512` primitives / `256` flat plain objects) is reached.
 *
 * @param {string} key
 * @param {any} value
 * @return {ContentFormat}
 */
export const createContentFormat = (key, value) => {
  if (typeof key === 'string' && key.length <= maxContentFormatStrLen) {
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) ||
      (typeof value === 'string' && value.length <= maxContentFormatStrLen)
    ) {
      let byVal = _contentFormatCache.get(key)
      if (byVal !== undefined) {
        const cached = byVal.get(value)
        if (cached !== undefined) {
          return cached
        }
        if (_contentFormatCacheSize < maxContentFormatCacheSize) {
          const ownedKey = copyShortString(key)
          const ownedVal = typeof value === 'string' ? copyShortString(value) : value
          const cf = new ContentFormat(ownedKey, ownedVal)
          Object.freeze(cf)
          byVal.set(ownedVal, cf)
          _contentFormatCacheSize++
          return cf
        }
        return new ContentFormat(key, value)
      }
      if (_contentFormatCacheSize < maxContentFormatCacheSize) {
        const ownedKey = copyShortString(key)
        const ownedVal = typeof value === 'string' ? copyShortString(value) : value
        const cf = new ContentFormat(ownedKey, ownedVal)
        Object.freeze(cf)
        byVal = new Map()
        byVal.set(ownedVal, cf)
        _contentFormatCache.set(ownedKey, byVal)
        _contentFormatCacheSize++
        return cf
      }
      return new ContentFormat(key, value)
    }
    if (
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.getOwnPropertySymbols(value).length === 0
    ) {
      const names = Object.getOwnPropertyNames(value)
      const nLen = names.length
      if (nLen <= maxContentFormatObjKeys) {
        let sig = ''
        let ok = true
        /** @type {any} */
        let v0
        /** @type {any} */
        let v1
        /** @type {any} */
        let v2
        /** @type {any} */
        let v3
        for (let i = 0; i < nLen; i++) {
          const k = names[i]
          if (k === '__proto__' || k.length > maxContentFormatStrLen) {
            ok = false
            break
          }
          const desc = Object.getOwnPropertyDescriptor(value, k)
          if (desc === undefined || !desc.enumerable || !('value' in desc)) {
            ok = false
            break
          }
          const v = desc.value
          if (!Object.is(value[k], v)) {
            ok = false
            break
          }
          if (v === null) {
            sig += `${k.length}:${k}u`
          } else if (typeof v === 'boolean') {
            sig += `${k.length}:${k}${v ? 't' : 'f'}`
          } else if (typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)) {
            sig += `${k.length}:${k}n${v};`
          } else if (typeof v === 'string' && v.length <= maxContentFormatObjValStrLen) {
            sig += `${k.length}:${k}s${v.length}:${v}`
          } else {
            ok = false
            break
          }
          if (i === 0) {
            v0 = v
          } else if (i === 1) {
            v1 = v
          } else if (i === 2) {
            v2 = v
          } else {
            v3 = v
          }
        }
        if (ok && typeof value.toJSON !== 'function') {
          let bySig = _contentFormatObjCache.get(key)
          if (bySig !== undefined) {
            const cached = bySig.get(sig)
            if (cached !== undefined) {
              return cached
            }
          }
          if (_contentFormatObjCacheSize < maxContentFormatObjCacheSize) {
            /** @type {Object<string, any>} */
            const cloned = {}
            let ownedSig = ''
            for (let i = 0; i < nLen; i++) {
              const k = names[i]
              const ownedK = copyShortString(k)
              const v = i === 0 ? v0 : (i === 1 ? v1 : (i === 2 ? v2 : v3))
              if (v === null) {
                cloned[ownedK] = null
                ownedSig += `${ownedK.length}:${ownedK}u`
              } else if (typeof v === 'boolean') {
                cloned[ownedK] = v
                ownedSig += `${ownedK.length}:${ownedK}${v ? 't' : 'f'}`
              } else if (typeof v === 'number') {
                cloned[ownedK] = v
                ownedSig += `${ownedK.length}:${ownedK}n${v};`
              } else {
                const ownedV = copyShortString(v)
                cloned[ownedK] = ownedV
                ownedSig += `${ownedK.length}:${ownedK}s${ownedV.length}:${ownedV}`
              }
            }
            Object.freeze(cloned)
            const ownedKey = copyShortString(key)
            const cf = new ContentFormat(ownedKey, cloned)
            Object.freeze(cf)
            if (bySig === undefined) {
              bySig = new Map()
              _contentFormatObjCache.set(ownedKey, bySig)
            }
            bySig.set(ownedSig, cf)
            _contentFormatObjCacheSize++
            return cf
          }
        }
      }
    }
  }
  return new ContentFormat(key, value)
}

/**
 * @private
 */
export class ContentJSON {
  /**
   * @param {Array<any>} arr
   */
  constructor (arr) {
    /**
     * @type {Array<any>}
     */
    this.arr = arr
    /**
     * Copy-on-Write guard: true while `this.arr` may be aliased externally (caller input,
     * `getContent()`, or `copy()`).
     * @type {boolean}
     */
    this._shared = true
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.arr.length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    this._shared = true
    return this.arr
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentJSON}
   */
  copy () {
    this._shared = true
    return new ContentJSON(this.arr)
  }

  /**
   * @param {number} offset
   * @return {ContentJSON}
   */
  splice (offset) {
    const right = new ContentJSON(this.arr.slice(offset))
    right._shared = false
    this.arr = this.arr.slice(0, offset)
    this._shared = false
    return right
  }

  /**
   * @param {ContentJSON} right
   * @return {boolean}
   */
  mergeWith (right) {
    const larr = this.arr
    const rarr = right.arr
    const rlen = rarr.length
    if (this._shared) {
      const llen = larr.length
      const merged = new Array(llen + rlen)
      for (let i = 0; i < llen; i++) {
        merged[i] = larr[i]
      }
      for (let i = 0; i < rlen; i++) {
        merged[llen + i] = rarr[i]
      }
      this.arr = merged
      this._shared = false
    } else {
      for (let i = 0; i < rlen; i++) {
        larr.push(rarr[i])
      }
    }
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    const end = this.arr.length - offsetEnd
    encoder.writeLen(end - offset)
    for (let i = offset; i < end; i++) {
      const c = this.arr[i]
      encoder.writeString(c === undefined ? 'undefined' : JSON.stringify(c))
    }
  }

  /**
   * @return {2}
   */
  getRef () {
    return 2
  }
}

/**
 * @private
 */
export class ContentString {
  /**
   * @param {string} str
   */
  constructor (str) {
    /**
     * @type {string}
     */
    this.str = str
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.str.length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return this.str.split('')
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentString}
   */
  copy () {
    return new ContentString(this.str)
  }

  /**
   * @param {number} offset
   * @return {ContentString}
   */
  splice (offset) {
    const right = new ContentString(this.str.slice(offset))
    this.str = this.str.slice(0, offset)

    // Prevent encoding invalid documents because of splitting of surrogate pairs: https://github.com/yjs/yjs/issues/248
    const firstCharCode = this.str.charCodeAt(offset - 1)
    if (firstCharCode >= 0xD800 && firstCharCode <= 0xDBFF) {
      // Last character of the left split is the start of a surrogate utf16/ucs2 pair.
      // We don't support splitting of surrogate pairs because this may lead to invalid documents.
      // Replace the invalid character with a unicode replacement character (U+FFFD)
      this.str = this.str.slice(0, offset - 1) + '\uFFFD'
      // Only replace right's leading char when it is actually a matching low surrogate
      const secondCharCode = right.str.charCodeAt(0)
      if (secondCharCode >= 0xDC00 && secondCharCode <= 0xDFFF) {
        right.str = '\uFFFD' + right.str.slice(1)
      }
    }
    return right
  }

  /**
   * @param {ContentString} right
   * @return {boolean}
   */
  mergeWith (right) {
    this.str += right.str
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeString((offset === 0 && offsetEnd === 0) ? this.str : sliceStringSafe(this.str, offset, offsetEnd))
  }

  /**
   * @return {4}
   */
  getRef () {
    return 4
  }
}

export const YArrayRefID = 0
export const YMapRefID = 1
export const YTextRefID = 2
export const YXmlElementRefID = 3
export const YXmlFragmentRefID = 4
export const YXmlHookRefID = 5
export const YXmlTextRefID = 6

/**
 * Module-level reusable stacks for iterative subtree traversal in `hasProtectedDescendant`,
 * `ContentType#delete`, and `ContentType#gc`. Every caller saves `base = stack.length`, nulls
 * slots on pop and in `finally`, and restores `stack.length = base` so traversals are 100%
 * re-entrancy-safe, exception-safe, and never pin any `YNode` after returning.
 *
 * @type {Array<import('../ynode.js').YNode | null>}
 */
const _gcCheckStack = []
/** @type {Array<import('../ynode.js').YNode | null>} */
const _deleteStack = []
/** @type {Array<import('../ynode.js').YNode | null>} */
const _gcStack = []

/**
 * Mark `type` and its ancestors up to `rootType` as protected so sibling/nested
 * `Item.gc` checks in the same pass run in O(1) instead of O(depth^2).
 *
 * @param {import('../ynode.js').YNode} type
 * @param {import('../ynode.js').YNode} rootType
 * @param {Set<import('../ynode.js').YNode>|null} protectedTypes
 */
const markProtectedAncestors = (type, rootType, protectedTypes) => {
  if (protectedTypes === null) {
    return
  }
  /** @type {import('../ynode.js').YNode} */
  let cur = type
  while (true) {
    if (protectedTypes.has(cur)) {
      break
    }
    protectedTypes.add(cur)
    if (cur === rootType || cur._item === null || cur._item.parent === null) {
      break
    }
    cur = /** @type {import('../ynode.js').YNode} */ (cur._item.parent)
  }
}

/**
 * Inspect a single descendant item inside `hasProtectedDescendant`, returning `true` when
 * protected and pushing any descended child `YNode` onto `_gcCheckStack`.
 *
 * @param {Transaction} tr
 * @param {Item} item
 * @param {import('../ynode.js').YNode} type
 * @param {import('../ynode.js').YNode} rootType
 * @param {function(Item):boolean} gcFilter
 * @param {Set<import('../ynode.js').YNode>|null} protectedTypes
 * @param {boolean} isDefaultFilter
 * @return {boolean}
 */
const inspectDescendantForGc = (tr, item, type, rootType, gcFilter, protectedTypes, isDefaultFilter) => {
  const c = item._content
  const isStr = typeof c === 'string'
  const isContentType = !isStr && c.constructor === ContentType
  if (isContentType) {
    const childType = /** @type {ContentType} */ (c).type
    if (protectedTypes !== null && protectedTypes.has(childType)) {
      markProtectedAncestors(type, rootType, protectedTypes)
      return true
    }
  }
  let itemProtected = false
  let descendRedoneType = false
  const info = item.info
  if ((info & binary.BIT1) !== 0) { // item.keep
    itemProtected = true
  } else if ((info & binary.BIT5) !== 0) { // item.redone !== null
    if ((info & binary.BIT3) !== 0 && (isStr || c.constructor !== ContentDeleted) && (isDefaultFilter || gcFilter(item))) {
      if (isContentType) {
        descendRedoneType = true
      } else {
        if (!isStr) c.gc(tr)
        if ((info & binary.BIT4) !== 0) {
          clearParentSearchMarkers(type)
        }
        item._content = createContentDeleted(item.length)
        item.info &= ~(binary.BIT2 | binary.BIT6 | binary.BIT9)
      }
    }
    itemProtected = true
  } else if (!isDefaultFilter && (isStr || c.constructor !== ContentDeleted) && !gcFilter(item)) {
    itemProtected = true
  }
  if (itemProtected) {
    markProtectedAncestors(type, rootType, protectedTypes)
  }
  if (isContentType && (!itemProtected || descendRedoneType)) {
    _gcCheckStack.push(/** @type {ContentType} */ (c).type)
  }
  return itemProtected
}

/**
 * Determine whether any descendant of `rootType` is protected from GC (kept, `redone`, or
 * uncollected content rejected by `gcFilter`). When a non-kept, `gcFilter`-approved `redone`
 * leaf item is retained solely for its `redone` pointer, its payload is downgraded to
 * `ContentDeleted` so deleted data is not leaked in memory.
 *
 * @param {Transaction} tr
 * @param {import('../ynode.js').YNode} rootType
 * @param {function(Item):boolean} gcFilter
 * @param {Set<import('../ynode.js').YNode>|null} [protectedTypes]
 * @param {boolean} [isDefaultFilter]
 * @return {boolean}
 */
const hasProtectedDescendant = (tr, rootType, gcFilter, protectedTypes = null, isDefaultFilter = gcFilter === defaultGcFilter) => {
  if (protectedTypes !== null && protectedTypes.has(rootType)) {
    return true
  }
  let hasProtected = false
  const base = _gcCheckStack.length
  _gcCheckStack.push(rootType)
  try {
    while (_gcCheckStack.length > base) {
      const top = _gcCheckStack.length - 1
      const type = /** @type {import('../ynode.js').YNode} */ (_gcCheckStack[top])
      _gcCheckStack[top] = null
      _gcCheckStack.length = top
      let item = type._start
      while (item !== null) {
        if (inspectDescendantForGc(tr, item, type, rootType, gcFilter, protectedTypes, isDefaultFilter)) {
          hasProtected = true
        }
        item = item.right
      }
      if (type._map.size > 0) {
        for (const mapHead of type._map.values()) {
          /** @type {Item | null} */
          let mItem = mapHead
          while (mItem !== null) {
            if (inspectDescendantForGc(tr, mItem, type, rootType, gcFilter, protectedTypes, isDefaultFilter)) {
              hasProtected = true
            }
            mItem = mItem.left
          }
        }
      }
    }
  } finally {
    for (let k = base; k < _gcCheckStack.length; k++) {
      _gcCheckStack[k] = null
    }
    _gcCheckStack.length = base
  }
  return hasProtected
}

/**
 * @private
 */
export class ContentType {
  /**
   * @param {import('../ynode.js').YNode} type
   */
  constructor (type) {
    /**
     * @type {import('../ynode.js').YNode}
     */
    this.type = type
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.type]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentType}
   */
  copy () {
    return new ContentType(this.type._copy())
  }

  /**
   * @param {number} _offset
   * @return {ContentType}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentType} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    if (!transaction._skipChanged) {
      if (transaction._insertedTypes === null) {
        transaction._insertedTypes = new Set()
      }
      transaction._insertedTypes.add(this.type)
    }
    this.type._integrate(transaction.doc, item)
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    const base = _deleteStack.length
    _deleteStack.push(this.type)
    const ds = transaction.deleteSet
    const dsClients = ds.clients
    const batchActive = transaction.doc.store._batchActive
    let lastDsClient = -1
    /** @type {import('../utils/ids.js').IdRanges | null} */
    let lastDsRanges = null
    /** @type {Array<AbstractStruct> | null} */
    let mergeStructs = transaction._mergeStructsArr
    try {
      while (_deleteStack.length > base) {
        const top = _deleteStack.length - 1
        const type = /** @type {import('../ynode.js').YNode} */ (_deleteStack[top])
        _deleteStack[top] = null
        _deleteStack.length = top
        clearParentSearchMarkers(type)
        let addedListChanged = false
        let item = type._start
        while (item !== null) {
          if ((item.info & binary.BIT3) === 0) {
            if ((item.info & binary.BIT2) !== 0) {
              type._length -= item.length
            }
            item.markDeleted()
            const client = item._client
            if (client === lastDsClient && lastDsRanges !== null) {
              lastDsRanges.add(item._clock, item.length)
            } else {
              ds.add(client, item._clock, item.length)
              lastDsClient = client
              lastDsRanges = dsClients.get(client) ?? null
            }
            if (!addedListChanged) {
              addedListChanged = true
              addChangedTypeToTransaction(transaction, type, null)
            }
            const c = item._content
            if (typeof c !== 'string') {
              if (c.constructor === ContentType) {
                _deleteStack.push(/** @type {ContentType} */ (c).type)
              } else {
                c.delete(transaction)
              }
            }
          } else if (batchActive || !transaction._hasInsert(item._client, item._clock)) {
            // This will be gc'd later and we want to merge it if possible.
            // It is not in transaction.ds, so record it in transaction._mergeStructs.
            if (mergeStructs === null) {
              mergeStructs = transaction._mergeStructs
            }
            mergeStructs.push(item)
          }
          item = item.right
        }
        if (type._map.size > 0) {
          for (const head of type._map.values()) {
            if ((head.info & binary.BIT3) === 0) {
              const itemParentSub = (head.info & binary.BIT10) !== 0 ? (_parentSubMap.get(head) ?? null) : null
              head.markDeleted()
              const client = head._client
              if (client === lastDsClient && lastDsRanges !== null) {
                lastDsRanges.add(head._clock, head.length)
              } else {
                ds.add(client, head._clock, head.length)
                lastDsClient = client
                lastDsRanges = dsClients.get(client) ?? null
              }
              addChangedTypeToTransaction(transaction, type, itemParentSub)
              const c = head._content
              if (typeof c !== 'string') {
                if (c.constructor === ContentType) {
                  _deleteStack.push(/** @type {ContentType} */ (c).type)
                } else {
                  c.delete(transaction)
                }
              }
            } else if (batchActive || !transaction._hasInsert(head._client, head._clock)) {
              if (mergeStructs === null) {
                mergeStructs = transaction._mergeStructs
              }
              mergeStructs.push(head)
            }
            let mItem = head.left
            while (mItem !== null) {
              if ((mItem.info & binary.BIT3) === 0) {
                const itemParentSub = (mItem.info & binary.BIT10) !== 0 ? (_parentSubMap.get(mItem) ?? null) : null
                mItem.markDeleted()
                const client = mItem._client
                if (client === lastDsClient && lastDsRanges !== null) {
                  lastDsRanges.add(mItem._clock, mItem.length)
                } else {
                  ds.add(client, mItem._clock, mItem.length)
                  lastDsClient = client
                  lastDsRanges = dsClients.get(client) ?? null
                }
                addChangedTypeToTransaction(transaction, type, itemParentSub)
                const c = mItem._content
                if (typeof c !== 'string') {
                  if (c.constructor === ContentType) {
                    _deleteStack.push(/** @type {ContentType} */ (c).type)
                  } else {
                    c.delete(transaction)
                  }
                }
              }
              mItem = mItem.left
            }
          }
        }
      }
    } finally {
      for (let k = base; k < _deleteStack.length; k++) {
        _deleteStack[k] = null
      }
      _deleteStack.length = base
    }
  }

  /**
   * @param {Transaction} tr
   * @param {boolean} [deferGc=false] When `true` (inside `tryGcDeleteSet`), marks dead subtree
   *   items with `BIT11` (`GC_PENDING`) and records per-client `[min, maxEnd)` spans on
   *   `tr._gcMergeRanges` so the upcoming `mergeStructsFrom` sweep materializes and coalesces
   *   entire contiguous runs into a single `GC` struct with zero binary searches and zero
   *   throwaway per-item `GC` allocations.
   */
  gc (tr, deferGc = false) {
    const base = _gcStack.length
    _gcStack.push(this.type)
    let lastClient = -1
    let lastMinClock = 0
    let lastMaxEnd = 0
    if (deferGc) {
      try {
        while (_gcStack.length > base) {
          const top = _gcStack.length - 1
          const type = /** @type {import('../ynode.js').YNode} */ (_gcStack[top])
          _gcStack[top] = null
          _gcStack.length = top
          let item = type._start
          while (item !== null) {
            if ((item.info & binary.BIT3) === 0) {
              throw error.unexpectedCase()
            }
            const c = item._content
            if (typeof c !== 'string') {
              if (c.constructor === ContentType) {
                _gcStack.push(/** @type {ContentType} */ (c).type)
              } else {
                c.gc(tr)
              }
            }
            item.info |= binary.BIT11
            const client = item._client
            const clock = item._clock
            const endClock = clock + item.length
            if (client === lastClient) {
              if (clock < lastMinClock) lastMinClock = clock
              if (endClock > lastMaxEnd) lastMaxEnd = endClock
            } else {
              if (lastClient !== -1) {
                recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
              }
              lastClient = client
              lastMinClock = clock
              lastMaxEnd = endClock
            }
            item = item.right
          }
          type._start = null
          clearParentSearchMarkers(type)
          if (type._map.size > 0) {
            for (const head of type._map.values()) {
              /** @type {Item | null} */
              let mItem = head
              while (mItem !== null) {
                if ((mItem.info & binary.BIT3) === 0) {
                  throw error.unexpectedCase()
                }
                const c = mItem._content
                if (typeof c !== 'string') {
                  if (c.constructor === ContentType) {
                    _gcStack.push(/** @type {ContentType} */ (c).type)
                  } else {
                    c.gc(tr)
                  }
                }
                mItem.info |= binary.BIT11
                const client = mItem._client
                const clock = mItem._clock
                const endClock = clock + mItem.length
                if (client === lastClient) {
                  if (clock < lastMinClock) lastMinClock = clock
                  if (endClock > lastMaxEnd) lastMaxEnd = endClock
                } else {
                  if (lastClient !== -1) {
                    recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
                  }
                  lastClient = client
                  lastMinClock = clock
                  lastMaxEnd = endClock
                }
                mItem = mItem.left
              }
            }
            type._map = EMPTY_YMAP
          }
        }
      } finally {
        if (lastClient !== -1) {
          recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
        }
        for (let k = base; k < _gcStack.length; k++) {
          _gcStack[k] = null
        }
        _gcStack.length = base
      }
      return
    }
    const clients = tr.doc.store.clients
    /** @type {Array<GC | Item> | null} */
    let lastStructs = null
    let lastIdx = 0
    try {
      while (_gcStack.length > base) {
        const top = _gcStack.length - 1
        const type = /** @type {import('../ynode.js').YNode} */ (_gcStack[top])
        _gcStack[top] = null
        _gcStack.length = top
        let item = type._start
        while (item !== null) {
          if ((item.info & binary.BIT3) === 0) {
            throw error.unexpectedCase()
          }
          const c = item._content
          if (typeof c !== 'string') {
            if (c.constructor === ContentType) {
              _gcStack.push(/** @type {ContentType} */ (c).type)
            } else {
              c.gc(tr)
            }
          }
          const client = item._client
          const clock = item._clock
          const len = item.length
          const endClock = clock + len
          /** @type {Array<GC | Item>} */
          let structs
          let idx
          if (client === lastClient && lastStructs !== null) {
            structs = lastStructs
            const li = lastIdx < structs.length ? lastIdx : structs.length - 1
            if (li + 1 < structs.length && structs[li + 1] === item) {
              idx = li + 1
            } else if (li > 0 && structs[li - 1] === item) {
              idx = li - 1
            } else if (clock >= structs[li]._clock) {
              idx = findIndexSSFrom(structs, clock, li)
            } else {
              idx = findIndexSSBackward(structs, clock, li)
            }
            lastIdx = idx
            if (clock < lastMinClock) lastMinClock = clock
            if (endClock > lastMaxEnd) lastMaxEnd = endClock
          } else {
            if (lastClient !== -1) {
              recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
            }
            structs = /** @type {Array<GC | Item>} */ (clients.get(client))
            idx = findIndexSS(structs, clock)
            lastClient = client
            lastStructs = structs
            lastIdx = idx
            lastMinClock = clock
            lastMaxEnd = endClock
          }
          structs[idx] = createGCRaw(client, clock, len)
          item = item.right
        }
        type._start = null
        clearParentSearchMarkers(type)
        if (type._map.size > 0) {
          for (const head of type._map.values()) {
            /** @type {Item | null} */
            let mItem = head
            while (mItem !== null) {
              if ((mItem.info & binary.BIT3) === 0) {
                throw error.unexpectedCase()
              }
              const c = mItem._content
              if (typeof c !== 'string') {
                if (c.constructor === ContentType) {
                  _gcStack.push(/** @type {ContentType} */ (c).type)
                } else {
                  c.gc(tr)
                }
              }
              const client = mItem._client
              const clock = mItem._clock
              const len = mItem.length
              const endClock = clock + len
              /** @type {Array<GC | Item>} */
              let structs
              let idx
              if (client === lastClient && lastStructs !== null) {
                structs = lastStructs
                const li = lastIdx < structs.length ? lastIdx : structs.length - 1
                if (li + 1 < structs.length && structs[li + 1] === mItem) {
                  idx = li + 1
                } else if (li > 0 && structs[li - 1] === mItem) {
                  idx = li - 1
                } else if (clock >= structs[li]._clock) {
                  idx = findIndexSSFrom(structs, clock, li)
                } else {
                  idx = findIndexSSBackward(structs, clock, li)
                }
                lastIdx = idx
                if (clock < lastMinClock) lastMinClock = clock
                if (endClock > lastMaxEnd) lastMaxEnd = endClock
              } else {
                if (lastClient !== -1) {
                  recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
                }
                structs = /** @type {Array<GC | Item>} */ (clients.get(client))
                idx = findIndexSS(structs, clock)
                lastClient = client
                lastStructs = structs
                lastIdx = idx
                lastMinClock = clock
                lastMaxEnd = endClock
              }
              structs[idx] = createGCRaw(client, clock, len)
              mItem = mItem.left
            }
          }
          type._map = EMPTY_YMAP
        }
      }
    } finally {
      if (lastClient !== -1) {
        recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
      }
      for (let k = base; k < _gcStack.length; k++) {
        _gcStack[k] = null
      }
      _gcStack.length = base
    }
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    this.type._write(encoder)
  }

  /**
   * @return {7}
   */
  getRef () {
    return 7
  }
}

/**
 * Warm V8's initial hidden class for `Item` so inline id/origin/rightOrigin slots
 * settle on `Tagged` representation (zero extra bytes for Smi, zero per-Item
 * mutable `HeapNumber` allocations when `uint53` client IDs or high clocks occur)
 * and `_content` accepts both `AbstractContent` and inlined `string` without map transitions.
 */
const _warmItemMap = () => {
  const dummyContent = createContentDeleted(1)
  /** @type {any} */
  const tag = null
  /** @type {Item | null} */
  let w = null
  for (let i = 0; i < 8; i++) {
    w = new Item(_rawStructId, null, null, null, null, null, null, dummyContent)
    if (i === 0) {
      w._client = tag
      w._clock = tag
      w._originClient = tag
      w._originClock = tag
      w._rightOriginClient = tag
      w._rightOriginClock = tag
      w._content = ''
    }
  }
  return w
}
_warmItemMap()
