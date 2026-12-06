import * as error from 'lib0/error'
import * as map from 'lib0/map'
import * as binary from 'lib0/binary'
import * as logging from 'lib0/logging'

import { ContentFormat } from '../structs/Item.js'
import { getStateVector } from './StructStore.js'
import { callEventHandlerListeners } from './EventHandler.js'
import { createIdSet, iterateStructsByIdSet } from './ids.js'
import { YEvent } from './YEvent.js'
import { writeUpdateMessageFromTransaction } from './encoding-helpers.js'
import { acquireTxUpdateEncoderV1, releaseTxUpdateEncoderV1, acquireTxUpdateEncoderV2, releaseTxUpdateEncoderV2 } from './UpdateEncoder.js'
import { NULL_SUB_SET, findIndexSS, getTxFirstInsertedClock, cleanupFormattingGap, tryGcDeleteSet, tryMerge, tryMergeClocks, flushGcMergeRanges, tryToMergeWithLefts, mergeStructsFrom, cleanupContextlessFormattingGap } from './transaction-helpers.js'
import * as random from 'lib0/random'

export const generateNewClientId = random.uint53

/**
 * A transaction is created for every change on the Yjs model. It is possible
 * to bundle changes on the Yjs model in a single transaction to
 * minimize the number on messages sent and the number of observer calls.
 * If possible the user of this library should bundle as many changes as
 * possible. Here is an example to illustrate the advantages of bundling:
 *
 * @example
 * const ydoc = new Y.Doc()
 * const map = ydoc.get('map')
 * // Log content when change is triggered
 * map.observe(() => {
 *   console.log('change triggered')
 * })
 * // Each change on the map type triggers a log message:
 * map.setAttr('a', 0) // => "change triggered"
 * map.setAttr('b', 0) // => "change triggered"
 * // When put in a transaction, it will trigger the log after the transaction:
 * ydoc.transact(() => {
 *   map.setAttr('a', 1)
 *   map.setAttr('b', 1)
 * }) // => "change triggered"
 *
 * @public
 */
export class Transaction {
  /**
   * @param {Doc} doc
   * @param {any} origin
   * @param {boolean} local
   */
  constructor (doc, origin, local) {
    /**
     * The Yjs instance.
     * @type {Doc}
     */
    this.doc = doc
    /**
     * Monotonic per-Doc sequence number for this transaction.
     * @type {number}
     */
    this._seq = ++doc._txSeq
    /**
     * Backing field for {@link Transaction#deleteSet} (lazily allocated on first access/delete).
     * @type {IdSet | null}
     */
    this._deleteSet = null
    /**
     * Deleted struct IDs released from `keep = true` during this transaction (e.g. via
     * `UndoManager#clear`, `destroy`, stack eviction, or `popStackItem`) that should be
     * garbage-collected and merged during `cleanupTransactions` when `doc.gc` is enabled,
     * without polluting `deleteSet` or emitting wire updates.
     * @type {IdSet | null}
     */
    this._gcIds = null
    /**
     * Backing field for {@link Transaction#cleanUps} (lazily allocated on formatting cleanup).
     * @type {IdSet | null}
     */
    this._cleanUps = null
    /**
     * Backing field for {@link Transaction#insertSet} (lazily materialized from single-range fast
     * slots `_insClient`/`_insClock`/`_insLen` on multi-range/multi-client inserts or direct read).
     * @type {IdSet | null}
     */
    this._insertSet = null
    /**
     * Single-client contiguous insert fast slot (`-1` when empty or materialized into `_insertSet`).
     * @type {number}
     */
    this._insClient = -1
    /** @type {number} */
    this._insClock = 0
    /** @type {number} */
    this._insLen = 0
    /**
     * Holds the state before the transaction started.
     * @type {Map<Number,Number>?}
     */
    this._beforeState = null
    /**
     * Holds the state after the transaction.
     * @type {Map<Number,Number>?}
     */
    this._afterState = null
    /**
     * Backing field for {@link Transaction#changed} (lazily materialized from single-entry fast
     * slots `_changedType`/`_changedSub` when a second distinct `(type, sub)` changes or on read).
     * @type {Map<YNode,Set<String|null>> | null}
     */
    this._changed = null
    /**
     * Single-entry changed type fast slot (`null` when empty or materialized into `_changed`).
     * @type {YNode | null}
     */
    this._changedType = null
    /** @type {string | null} */
    this._changedSub = null
    /**
     * Backing field for {@link Transaction#changedParentTypes} (lazily allocated on observer calls).
     * @type {Map<YNode,Array<YEvent<any>>> | null}
     */
    this._changedParentTypes = null
    /**
     * Backing field for {@link Transaction#_mergeStructs} (lazily allocated on first push).
     * @type {Array<AbstractStruct> | null}
     */
    this._mergeStructsArr = null
    /**
     * Lazy per-client `[min, maxEnd)` clock spans of structs replaced with `GC` inside
     * `ContentType#gc`, folded into `tryMerge` so bulk subtree GC runs a single bounded
     * `mergeStructsFrom` pass without pushing O(N) `GC` structs into `_mergeStructs`.
     * @type {Map<number, { min: number, maxEnd: number }> | null}
     */
    this._gcMergeRanges = null
    /**
     * @type {any}
     */
    this.origin = origin
    /**
     * Backing field for {@link Transaction#meta} (lazily allocated on first access).
     * @type {Map<any,any> | null}
     */
    this._meta = null
    /**
     * Whether this change originates from this doc.
     * @type {boolean}
     */
    this.local = local
    /**
     * Backing field for {@link Transaction#subdocsAdded} (lazily allocated when subdocs change).
     * @type {Set<Doc> | null}
     */
    this._subdocsAdded = null
    /**
     * Backing field for {@link Transaction#subdocsRemoved} (lazily allocated when subdocs change).
     * @type {Set<Doc> | null}
     */
    this._subdocsRemoved = null
    /**
     * Backing field for {@link Transaction#subdocsLoaded} (lazily allocated when subdocs load).
     * @type {Set<Doc> | null}
     */
    this._subdocsLoaded = null
    /**
     * @type {boolean}
     */
    this._needFormattingCleanup = false
    /**
     * Whether any `ContentFormat` item was integrated or deleted during this transaction.
     *
     * @type {boolean}
     */
    this._hasFormatChange = false
    /**
     * Whether any `ContentFormat` item was deleted during this transaction.
     *
     * @type {boolean}
     */
    this._hasFormatDelete = false
    /**
     * Whether multiple format operations ran in this transaction (i.e. `insertFormats` observed
     * an earlier `ContentFormat` integrate/delete in the same transaction).
     *
     * @type {boolean}
     */
    this._hasMultiFormatOps = false
    /**
     * Closing `ContentFormat` markers integrated by `insertNegatedFormats` during this transaction
     * so `UndoManager` can classify external-state closers without heuristic linked-list scans.
     *
     * @type {Array<import('../structs/Item.js').Item> | null}
     */
    this._closingFormats = null
    /**
     * Newly integrated `YNode` instances whose `ContentType` was integrated during this
     * transaction, allowing `addChangedTypeToTransaction` to check membership in O(1)
     * without sorting `insertSet`.
     *
     * @type {Set<YNode> | null}
     */
    this._insertedTypes = null
    /**
     * Whether an incoming remote update integrated or deferred a non-Skip struct with
     * `doc.clientID` during this transaction (accurately detecting real clientID collisions
     * even when `applyUpdate` is nested inside a local transaction with local edits).
     *
     * @type {boolean}
     */
    this._clientIdCollision = false
    /**
     * Set when `cleanupTransactions` skips eager `YNode._callObserver` dispatch because no node
     * observer, deep observer, delta listener, or live delta cache was registered; lets
     * `get changedParentTypes()` lazily populate the ancestor-closed event map if later read
     * inside `'afterTransaction*'`, `'update'`, `'updateV2'`, or `'subdocs'` listeners.
     *
     * @type {boolean}
     */
    this._observersSkipped = false
    /**
     * Set by `applyDecodedUpdate` on provably unobserved top-level cold-loads into an empty
     * `StructStore` to skip populating `changed` and `_insertedTypes`.
     *
     * @type {boolean}
     */
    this._skipChanged = false
    /**
     * Deferred single-event slot for `changedParentTypes` when a single observed node has no
     * deep/delta/after-transaction consumers; lazily materialized if `changedParentTypes` is read
     * or if a shallow observer dynamically attaches a deep/delta consumer.
     *
     * @type {YEvent<any> | null}
     */
    this._singleCptEvent = null
    /**
     * Pre-merge tail-string hint captured right before `mergeStructsFrom` when `'update'` or
     * `'updateV2'` listeners are attached so `writeUpdateMessageFromTransaction` can emit the
     * newly-appended string slice in O(1) without forcing V8 to flatten a growing `ConsString`.
     *
     * @type {import('../structs/Item.js').Item | null}
     */
    this._tailItem = null
    /** @type {number} */
    this._tailOffset = 0
    /** @type {string | null} */
    this._tailStr = null
    this._done = false
    /**
     * True exclusively during the observer dispatch window in `cleanupTransactions` (cleared
     * before formatting cleanup / GC / struct merges) so `YEvent#getDelta` can safely share
     * precomputed plain render sets (`_plainRenderCache`) and `_modifiedParents` across
     * multiple observers of the same transaction without retaining memory afterward.
     *
     * @type {boolean}
     */
    this._inObservers = false
    /**
     * Lazy per-transaction plain (`renderer === null`) render set cache built on first
     * `YEvent#getDelta` during `_inObservers` and cleared immediately afterward.
     *
     * @type {{ itemsToRender: IdSet, liveSet: IdSet | null, delSet: IdSet | null } | null}
     */
    this._plainRenderCache = null
    /**
     * Lazy set of direct parent `YNode`s holding at least one live list child in `this.changed`
     * (populated only when `this.changed.size > 16` during `_inObservers`, cleared afterward).
     *
     * @type {Set<YNode<any>> | null}
     */
    this._modifiedParents = null
    /**
     * Lazy ancestor-closed `modified` map shared across `YEvent#getDelta({ deep: true })` calls
     * during `_inObservers` (read-only once built, cleared immediately afterward).
     *
     * @type {Map<YNode<any>, Set<string | null>> | null}
     */
    this._deepModified = null
    /**
     * Lazy set of direct parent `YNode`s holding at least one live list child in `_deepModified`
     * (populated only when `_deepModified.size > 16` during `_inObservers`, cleared afterward).
     *
     * @type {Set<YNode<any>> | null}
     */
    this._deepModifiedParents = null
    /**
     * Count of incremental non-`_updatingMarkers` SearchMarker updates performed during this
     * transaction; capped at 32 so bulk offline reconnects fall back to `clearParentSearchMarkers`
     * without paying O(ops * walk) overhead.
     *
     * @type {number}
     */
    this._markerOps = 0
  }

  /**
   * Record an inserted struct range `[clock, clock + len)` for `client` without allocating an
   * `IdSet` + `Map` + `IdRanges` + `IdRange` on single-client contiguous transactions.
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  _addInsert (client, clock, len) {
    if (len <= 0) return
    const is = this._insertSet
    if (is !== null) {
      is.add(client, clock, len)
      return
    }
    const ic = this._insClient
    if (ic === -1) {
      this._insClient = client
      this._insClock = clock
      this._insLen = len
    } else if (ic === client && this._insClock + this._insLen === clock) {
      this._insLen += len
    } else {
      const idSet = createIdSet()
      idSet.add(ic, this._insClock, this._insLen)
      idSet.add(client, clock, len)
      this._insClient = -1
      this._insertSet = idSet
    }
  }

  /**
   * Check whether `(client, clock)` was inserted during this transaction without materializing
   * `this._insertSet` on single-range transactions.
   *
   * @param {number} client
   * @param {number} clock
   * @return {boolean}
   */
  _hasInsert (client, clock) {
    const is = this._insertSet
    if (is !== null) return is.has(client, clock)
    return this._insClient === client && clock >= this._insClock && clock < this._insClock + this._insLen
  }

  /**
   * Describes the set of inserted items by ids.
   *
   * @type {IdSet}
   */
  get insertSet () {
    let is = this._insertSet
    if (is === null) {
      is = createIdSet()
      if (this._insClient !== -1) {
        is.add(this._insClient, this._insClock, this._insLen)
        this._insClient = -1
      }
      this._insertSet = is
    }
    return is
  }

  /**
   * @param {IdSet} v
   */
  set insertSet (v) {
    this._insClient = -1
    this._insertSet = v
  }

  /**
   * All types that were directly modified (property added or child
   * inserted/deleted). New types are not included in this Set.
   * Maps from type to parentSubs (`item.parentSub = null` for YArray)
   *
   * @type {Map<YNode,Set<String|null>>}
   */
  get changed () {
    let ch = this._changed
    if (ch === null) {
      /** @type {Map<YNode, Set<string | null>>} */
      ch = new Map()
      if (this._changedType !== null) {
        /** @type {Set<string | null>} */
        const s = new Set()
        s.add(this._changedSub)
        ch.set(this._changedType, s)
        this._changedType = null
        this._changedSub = null
      }
      this._changed = ch
    }
    return ch
  }

  /**
   * @param {Map<YNode,Set<String|null>>} v
   */
  set changed (v) {
    this._changedType = null
    this._changedSub = null
    this._changed = v
  }

  /**
   * @type {Array<AbstractStruct>}
   */
  get _mergeStructs () {
    return this._mergeStructsArr ?? (this._mergeStructsArr = [])
  }

  /**
   * @param {Array<AbstractStruct>} v
   */
  set _mergeStructs (v) {
    this._mergeStructsArr = v
  }

  /**
   * Describes the set of deleted items by ids.
   *
   * @type {IdSet}
   */
  get deleteSet () {
    return this._deleteSet ?? (this._deleteSet = createIdSet())
  }

  /**
   * @param {IdSet} v
   */
  set deleteSet (v) {
    this._deleteSet = v
  }

  /**
   * Describes the set of items that are cleaned up / deleted by ids. It is a subset of
   * `this.deleteSet`.
   *
   * @type {IdSet}
   */
  get cleanUps () {
    return this._cleanUps ?? (this._cleanUps = createIdSet())
  }

  /**
   * @param {IdSet} v
   */
  set cleanUps (v) {
    this._cleanUps = v
  }

  /**
   * Stores the events for the types that observe also child elements.
   * It is mainly used by `observeDeep`.
   *
   * @type {Map<YNode,Array<YEvent<any>>>}
   */
  get changedParentTypes () {
    if (this._changedParentTypes === null) {
      /** @type {Map<YNode, Array<YEvent<any>>>} */
      const cpt = new Map()
      this._changedParentTypes = cpt
      if (this._singleCptEvent !== null) {
        const event = this._singleCptEvent
        this._singleCptEvent = null
        /** @type {YNode} */
        let curr = event.target
        while (true) {
          cpt.set(curr, [event])
          if (curr._item === null) break
          curr = /** @type {YNode} */ (curr._item.parent)
        }
      } else if (this._observersSkipped) {
        this._observersSkipped = false
        if (this._changed === null) {
          if (this._changedType !== null) {
            const type = this._changedType
            const sub = this._changedSub
            const event = new YEvent(type, this, sub === null ? NULL_SUB_SET : new Set([sub]))
            /** @type {YNode} */
            let curr = type
            while (true) {
              cpt.set(curr, [event])
              if (curr._item === null) break
              curr = /** @type {YNode} */ (curr._item.parent)
            }
          }
        } else if (this._changed.size > 0) {
          for (const [type, subs] of this._changed) {
            const event = new YEvent(type, this, subs)
            /** @type {YNode} */
            let curr = type
            while (true) {
              let arr = cpt.get(curr)
              if (arr === undefined) {
                arr = []
                cpt.set(curr, arr)
              }
              arr.push(event)
              if (curr._item === null) break
              curr = /** @type {YNode} */ (curr._item.parent)
            }
          }
        }
      }
    }
    return this._changedParentTypes
  }

  /**
   * @param {Map<YNode,Array<YEvent<any>>>} v
   */
  set changedParentTypes (v) {
    this._observersSkipped = false
    this._singleCptEvent = null
    this._changedParentTypes = v
  }

  /**
   * Stores meta information on the transaction.
   *
   * @type {Map<any,any>}
   */
  get meta () {
    return this._meta ?? (this._meta = new Map())
  }

  /**
   * @param {Map<any,any>} v
   */
  set meta (v) {
    this._meta = v
  }

  /**
   * @type {Set<Doc>}
   */
  get subdocsAdded () {
    return this._subdocsAdded ?? (this._subdocsAdded = new Set())
  }

  /**
   * @param {Set<Doc>} v
   */
  set subdocsAdded (v) {
    this._subdocsAdded = v
  }

  /**
   * @type {Set<Doc>}
   */
  get subdocsRemoved () {
    return this._subdocsRemoved ?? (this._subdocsRemoved = new Set())
  }

  /**
   * @param {Set<Doc>} v
   */
  set subdocsRemoved (v) {
    this._subdocsRemoved = v
  }

  /**
   * @type {Set<Doc>}
   */
  get subdocsLoaded () {
    return this._subdocsLoaded ?? (this._subdocsLoaded = new Set())
  }

  /**
   * @param {Set<Doc>} v
   */
  set subdocsLoaded (v) {
    this._subdocsLoaded = v
  }

  /**
   * Holds the state before the transaction started.
   *
   * @deprecated
   * @type {Map<Number,Number>}
   */
  get beforeState () {
    if (this._beforeState == null) {
      const sv = getStateVector(this.doc.store)
      const insSet = this._insertSet
      if (insSet === null) {
        if (this._insClient !== -1) {
          sv.set(this._insClient, this._insClock)
        }
      } else {
        insSet.clients.forEach((ranges, client) => {
          const ids = ranges.getIds()
          if (ids.length > 0) {
            sv.set(client, ids[0].clock)
          }
        })
      }
      this._beforeState = sv
    }
    return this._beforeState
  }

  /**
   * Holds the state after the transaction.
   *
   * @deprecated
   * @type {Map<Number,Number>}
   */
  get afterState () {
    if (!this._done) error.unexpectedCase()
    if (this._afterState == null) {
      const sv = getStateVector(this.doc.store)
      const insSet = this._insertSet
      if (insSet === null) {
        if (this._insClient !== -1) {
          sv.set(this._insClient, this._insClock + this._insLen)
        }
      } else {
        insSet.clients.forEach((_ranges, client) => {
          const ranges = _ranges.getIds()
          if (ranges.length > 0) {
            const d = ranges[ranges.length - 1]
            sv.set(client, d.clock + d.len)
          }
        })
      }
      this._afterState = sv
    }
    return this._afterState
  }
}

/**
 * This function is experimental and subject to change / be removed.
 *
 * Ideally, we don't need this function at all. Formats should be cleaned up
 * automatically after each change. This function iterates twice over the complete YText type
 * and removes unnecessary formats. This is also helpful for testing.
 *
 * This function won't be exported anymore as soon as there is confidence that the YText type works as intended.
 *
 * @param {YNode} type
 * @return {number} How many formats have been cleaned up.
 */
export const cleanupYTextFormatting = type => {
  if (!type.doc?.cleanupFormatting) return 0
  let res = 0
  transact(/** @type {Doc} */ (type.doc), transaction => {
    let start = /** @type {Item} */ (type._start)
    let end = type._start
    if (end === null) return
    // Fast path: when no live non-ContentFormat non-countable list item has ever been integrated
    // into `type` (`(type._flags & 32) === 0`), once `start` reaches the first live countable item
    // every subsequent gap begins at a live countable `start` where `cleanupFormattingGap` executes
    // 0 iterations and returns 0. Only the leading gap `[type._start .. firstLiveCountable]` can
    // ever clean formats.
    if ((type._flags & 32) === 0) {
      if ((start.info & 6) === 2) {
        return
      }
      /** @type {Map<string, any> | null} */
      let currentFormats = null
      while (end !== null) {
        if ((end.info & binary.BIT3) === 0) {
          const c = end._content
          if (typeof c !== 'string' && c.constructor === ContentFormat) {
            const cf = /** @type {ContentFormat} */ (c)
            if (currentFormats === null) {
              currentFormats = map.create()
            }
            if (cf.value === null) {
              currentFormats.delete(cf.key)
            } else {
              currentFormats.set(cf.key, cf.value)
            }
          } else {
            if (currentFormats !== null) {
              res += cleanupFormattingGap(transaction, start, end, map.create(), currentFormats, null)
            }
            return
          }
        }
        end = end.right
      }
      return
    }
    /** @type {Map<string, any>} */
    const startFormats = map.create()
    /** @type {Map<string, any>} */
    const currentFormats = map.create()
    /** @type {Map<string, Item>} */
    const scratchEndFormats = map.create()
    /** @type {string | null} */
    let dirtyKey1 = null
    /** @type {string | null} */
    let dirtyKey2 = null
    /** @type {Array<string> | null} */
    let dirtyKeys = null
    let formatDirty = false
    let startFormatsStale = false
    const syncDirtyToStart = () => {
      if (dirtyKeys !== null) {
        for (let k = 0; k < dirtyKeys.length; k++) {
          const key = dirtyKeys[k]
          startFormats.set(key, currentFormats.get(key) ?? null)
        }
        dirtyKeys.length = 0
      } else {
        if (dirtyKey1 !== null) {
          startFormats.set(dirtyKey1, currentFormats.get(dirtyKey1) ?? null)
        }
        if (dirtyKey2 !== null) {
          startFormats.set(dirtyKey2, currentFormats.get(dirtyKey2) ?? null)
        }
      }
      dirtyKey1 = null
      dirtyKey2 = null
      startFormatsStale = false
    }
    const syncAllToStart = () => {
      startFormats.forEach((_v, key) => {
        startFormats.set(key, currentFormats.get(key) ?? null)
      })
      currentFormats.forEach((val, key) => {
        startFormats.set(key, val)
      })
      dirtyKey1 = null
      dirtyKey2 = null
      if (dirtyKeys !== null) dirtyKeys.length = 0
      startFormatsStale = false
    }
    while (end) {
      if ((end.info & binary.BIT3) === 0) {
        const c = end._content
        if (typeof c !== 'string' && c.constructor === ContentFormat) {
          const cf = /** @type {ContentFormat} */ (c)
          const k = cf.key
          // Store `null` in-place instead of `.delete(k)` to avoid V8 OrderedHashMap shrink/realloc
          // storms across tens of thousands of format toggles; `cleanupFormattingGap` treats `null`
          // and `undefined` identically via `?? null`.
          currentFormats.set(k, cf.value)
          formatDirty = true
          if (!startFormatsStale) {
            if (dirtyKeys !== null) {
              dirtyKeys.push(k)
            } else if (dirtyKey1 === null || dirtyKey1 === k) {
              dirtyKey1 = k
            } else if (dirtyKey2 === null || dirtyKey2 === k) {
              dirtyKey2 = k
            } else {
              dirtyKeys = [dirtyKey1, dirtyKey2, k]
            }
          }
        } else {
          // `cleanupFormattingGap` begins with `while (end && (!end.countable || end.deleted))`.
          // When `!start.deleted && start.countable` (`(start.info & 6) === 2`), it executes 0
          // iterations and returns 0 with zero side effects.
          if ((start.info & 6) !== 2) {
            if (formatDirty || (end.info & binary.BIT2) === 0) {
              const cleaned = cleanupFormattingGap(transaction, start, end, startFormats, currentFormats, scratchEndFormats)
              res += cleaned
              if (cleaned > 0) {
                syncAllToStart()
              } else {
                syncDirtyToStart()
              }
              formatDirty = false
            }
          } else {
            if ((end.info & binary.BIT2) === 0) {
              if (startFormatsStale) {
                syncAllToStart()
              } else if (formatDirty) {
                syncDirtyToStart()
              }
            } else if (formatDirty) {
              startFormatsStale = true
              dirtyKey1 = null
              dirtyKey2 = null
              if (dirtyKeys !== null) dirtyKeys.length = 0
            }
            formatDirty = false
          }
          start = end
        }
      }
      end = end.right
    }
  })
  return res
}

/**
 * Whether `type` or any ancestor has an active `observeDeep`, `'delta'` channel listener,
 * or live `YNode.delta` cache.
 *
 * @param {YNode<any>} type
 * @return {boolean}
 */
const hasAncestorDeepOrDelta = type => {
  /** @type {YNode<any> | null} */
  let curr = type
  while (curr !== null) {
    const aux = curr._aux
    if (
      (aux !== null && ((aux.dEH !== null && aux.dEH.l.length > 0) || aux.delta !== null)) ||
      (curr._observers.size > 0 && curr._observers.has('delta'))
    ) {
      return true
    }
    curr = curr._item !== null ? /** @type {YNode<any>} */ (curr._item.parent) : null
  }
  return false
}

/**
 * Reference to `Doc.prototype.emit`, registered once at module init by `Doc.js` so `Transaction.js`
 * detects custom `Doc` subclass or instance `emit` overrides without circular imports (and without
 * comparing against `ObservableV2.prototype.emit`, which `Doc.prototype.emit` itself overrides).
 *
 * @type {Function | null}
 */
let _defaultDocEmit = null

/**
 * @param {Function} fn
 * @private
 */
export const registerDefaultDocEmit = fn => {
  _defaultDocEmit = fn
}

/**
 * Reference to `YNode.prototype._callObserver`, registered once at module init by `ynode.js` so
 * `Transaction.js` and `encoding.js` honor custom `YNode` subclass `_callObserver` overrides
 * without circular imports.
 *
 * @type {Function | null}
 */
let _defaultYNodeCallObserver = null

/**
 * @param {Function} fn
 * @private
 */
export const registerDefaultYNodeCallObserver = fn => {
  _defaultYNodeCallObserver = fn
}

/**
 * @param {Function} fn
 * @return {boolean}
 * @private
 */
export const isDefaultYNodeCallObserver = fn => fn === _defaultYNodeCallObserver

/**
 * Whether `type` or any of its ancestor `YNode`s has an active `observe`, `observeDeep`,
 * `'delta'` channel listener, live `YNode.delta` cache, or custom `_callObserver` override.
 *
 * @param {YNode<any>} type
 * @return {boolean}
 */
const hasNodeOrAncestorObservers = type => {
  if (type._callObserver !== _defaultYNodeCallObserver) {
    return true
  }
  const aux = type._aux
  return (aux !== null && aux.eH !== null && aux.eH.l.length > 0) || hasAncestorDeepOrDelta(type)
}

/**
 * Prepare a pre-merge tail-string hint on `transaction` for a single contiguous inserted range
 * `[rClock, rClock + rLen)` about to merge onto the end of a non-deleted, non-high-surrogate-ending
 * string `Item` at `structs[firstChangePos - 1]`. Returns `true` iff candidate fields were stored
 * on `transaction._tailItem/_tailOffset/_tailStr` (caller must verify post-merge length and clear
 * on mismatch).
 *
 * @param {Transaction} transaction
 * @param {Array<Item | GC | Skip>} structs
 * @param {number} firstChangePos
 * @param {number} rClock
 * @param {number} rLen
 * @return {boolean}
 */
const prepareTailMergeHint = (transaction, structs, firstChangePos, rClock, rLen) => {
  if (firstChangePos <= 0 || rLen <= 0) return false
  const prev = structs[firstChangePos - 1]
  if (
    !prev.isItem ||
    prev.deleted ||
    typeof /** @type {Item} */ (prev)._content !== 'string' ||
    prev._clock + prev.length !== rClock ||
    (/** @type {Item} */ (prev).info & binary.BIT6) !== 0
  ) {
    return false
  }
  const first = structs[firstChangePos]
  if (
    first.isItem &&
    !first.deleted &&
    typeof /** @type {Item} */ (first)._content === 'string' &&
    first._clock === rClock &&
    first.length === rLen
  ) {
    transaction._tailItem = /** @type {Item} */ (prev)
    transaction._tailOffset = prev.length
    transaction._tailStr = /** @type {string} */ (/** @type {Item} */ (first)._content)
    return true
  }
  // Multi-struct contiguous same-tx string inserts
  const rEnd = rClock + rLen
  let expectedClock = rClock
  let acc = ''
  for (let idx = firstChangePos; idx < structs.length && expectedClock < rEnd; idx++) {
    const cur = structs[idx]
    if (
      !cur.isItem ||
      cur.deleted ||
      typeof /** @type {Item} */ (cur)._content !== 'string' ||
      cur._clock !== expectedClock ||
      cur._clock + cur.length > rEnd
    ) {
      return false
    }
    acc += /** @type {string} */ (/** @type {Item} */ (cur)._content)
    expectedClock += cur.length
  }
  if (expectedClock !== rEnd) return false
  transaction._tailItem = /** @type {Item} */ (prev)
  transaction._tailOffset = prev.length
  transaction._tailStr = acc
  return true
}

/**
 * Dispatch `observeDeep`, live `YNode#delta` cache maintenance, and `'delta'` channel listeners
 * for a single node `type`, accepting either materialized `changedParentTypes` `events` or a
 * direct `singleEvent` from the zero-`Map` single-change ancestor walk.
 *
 * @param {YNode<any>} type
 * @param {Array<YEvent<any>> | null} events
 * @param {YEvent<any> | null} directEvent
 * @param {Transaction} transaction
 * @param {Doc} doc
 */
const dispatchDeepAndDeltaForType = (type, events, directEvent, transaction, doc) => {
  // We need to think about the possibility that the user transforms the Y.Doc in the event.
  // Deleted types are tracked (so changes inside them bubble to live ancestors) but fire
  // only while something still renders them — i.e. they have a renderer attached.
  const aux = type._aux
  if (type._item !== null && type._item.deleted && (aux === null || aux.renderer === null)) return
  const hasDeep = aux !== null && aux.dEH !== null && aux.dEH.l.length > 0
  const hasDeltaListeners = type._observers.size > 0 && type._observers.has('delta')
  const maintaining = aux !== null && aux.delta !== null && transaction._seq > aux.deltaSeq
  if (!hasDeep && !hasDeltaListeners && !maintaining) return
  /** @type {YEvent<any> | null} */
  let deepEventHandler = directEvent
  if (deepEventHandler === null && events !== null) {
    for (let ei = 0; ei < events.length; ei++) {
      if (events[ei].target === type) {
        deepEventHandler = events[ei]
        break
      }
    }
  }
  if (deepEventHandler === null) {
    deepEventHandler = new YEvent(type, transaction, null)
  }
  if (hasDeep) {
    callEventHandlerListeners(/** @type {import('./EventHandler.js').EventHandler<any, any>} */ (/** @type {any} */ (aux).dEH), deepEventHandler, transaction)
  }
  if (type._aux !== null && type._aux.delta !== null && type._aux.deltaSeq < 0) {
    type._syncDeltaCache(doc._txSeq)
  }
  const curAux = type._aux
  const needDeltaApply = curAux !== null && curAux.delta !== null && transaction._seq > curAux.deltaSeq
  if (hasDeltaListeners || needDeltaApply) {
    // the type-rooted deep delta of this transaction (a nested `modify` chain for ancestors)
    const change = /** @type {any} */ (deepEventHandler.getDelta({ renderer: curAux !== null ? curAux.renderer : null, deep: true }).done())
    // a base-renderer type doesn't render deleted content, so a change that happened
    // entirely inside a deleted subtree renders to an empty delta — don't emit those no-ops
    const postAux = type._aux
    if (!change.isEmpty()) {
      if (postAux !== null && postAux.delta !== null && transaction._seq > postAux.deltaSeq) {
        postAux.delta.apply(change) // keep the cache current (incl. ancestors and diff-renderer attributions) — builder API only, see the YNode._delta fingerprint-memo invariant
        postAux.deltaSeq = transaction._seq
      }
      if (hasDeltaListeners) type.emit('delta', [change, transaction.origin])
    } else if (postAux !== null && postAux.delta !== null && transaction._seq > postAux.deltaSeq) {
      postAux.deltaSeq = transaction._seq
    }
  }
}

/**
 * @param {Array<Transaction>} transactionCleanups
 * @param {number} startIndex
 */
const cleanupTransactions = (transactionCleanups, startIndex) => {
  if (startIndex >= transactionCleanups.length) {
    return
  }
  const doc = transactionCleanups[startIndex].doc
  /**
   * @type {unknown}
   */
  let firstErr = null
  let hasErr = false
  let emitAfterAll = false
  try {
    for (let i = startIndex; i < transactionCleanups.length; i++) {
      const transaction = transactionCleanups[i]
      transaction._done = true
      const store = doc.store
      // insertIntoIdSet(store.ds, ds)
      try {
        /** @type {unknown} */
        let obsErr = null
        let hasObsErr = false
        transaction._inObservers = true
        try {
          if ((doc._observers.size > 0 && doc._observers.has('beforeObserverCalls')) || doc.emit !== _defaultDocEmit) {
            doc.emit('beforeObserverCalls', [transaction, doc])
          }
          // observe events on changed types. Deleted types are included: `callTypeObservers` tracks
          // the event in `changedParentTypes` unconditionally (so changes inside a deleted type — e.g.
          // a suggestion-deleted tombstone that a custom renderer still renders — bubble to live
          // ancestors) and decides itself whether the type's own observers fire.
          const ch = transaction._changed
          const singleType = ch === null ? transaction._changedType : null
          if (singleType !== null) {
            const anyObserved = transaction._changedParentTypes !== null || hasNodeOrAncestorObservers(singleType)
            if (!anyObserved) {
              // No observer, deep observer, delta listener, or live delta cache can observe any
              // changed type's YEvent eagerly; mark skipped so any later 'afterTransaction'/
              // 'afterTransactionCleanup'/'afterAllTransactions'/'update'/'updateV2'/'subdocs'
              // listener reading `tr.changedParentTypes` materializes it on demand, and run only
              // the non-observer formatting-cleanup flag of YNode._callObserver.
              transaction._observersSkipped = true
              if (!transaction.local && (singleType._flags & 16) !== 0) {
                transaction._needFormattingCleanup = true
              }
            } else {
              const sub = transaction._changedSub
              const subs = sub === null ? NULL_SUB_SET : new Set([sub])
              try {
                singleType._callObserver(transaction, subs)
              } catch (err) {
                obsErr = err
                hasObsErr = true
              }
            }
          } else if (ch !== null && ch.size > 0) {
            let anyObserved = transaction._changedParentTypes !== null
            if (!anyObserved) {
              for (const itemtype of ch.keys()) {
                if (hasNodeOrAncestorObservers(itemtype)) {
                  anyObserved = true
                  break
                }
              }
            }
            if (!anyObserved) {
              transaction._observersSkipped = true
              if (!transaction.local) {
                for (const itemtype of ch.keys()) {
                  if ((itemtype._flags & 16) !== 0) {
                    transaction._needFormattingCleanup = true
                    break
                  }
                }
              }
            } else {
              for (const [itemtype, subs] of ch) {
                try {
                  itemtype._callObserver(transaction, subs)
                } catch (err) {
                  obsErr = err
                  hasObsErr = true
                }
              }
            }
          } else if (transaction._skipChanged && transaction._hasFormatChange && !transaction.local) {
            for (const rootType of doc.share.values()) {
              if ((rootType._flags & 16) !== 0) {
                transaction._needFormattingCleanup = true
                break
              }
            }
          }
          // deep observe events + the RDT `'delta'` channel. `changedParentTypes` holds the changed
          // type AND all of its ancestors, so both `observeDeep` and `'delta'` bubble identically.
          // For single-type changes (`_changedParentTypes === null && _singleCptEvent !== null`),
          // walk the ancestor chain directly without materializing a `Map` or `[event]` wrappers
          // (keeping `_singleCptEvent` intact so any callback reading `tr.changedParentTypes` still
          // materializes the exact same map lazily).
          const cpt = transaction._changedParentTypes
          if (cpt !== null) {
            try {
              for (const [type, events] of cpt) {
                dispatchDeepAndDeltaForType(type, events, null, transaction, doc)
              }
            } catch (err) {
              obsErr = err
              hasObsErr = true
            }
          } else if (transaction._singleCptEvent !== null && hasAncestorDeepOrDelta(transaction._singleCptEvent.target)) {
            try {
              const singleEvent = transaction._singleCptEvent
              /** @type {YNode<any> | null} */
              let curr = singleEvent.target
              while (curr !== null) {
                /** @type {YNode<any> | null} */
                const nextParent = curr._item !== null ? /** @type {YNode<any>} */ (curr._item.parent) : null
                const curCpt = transaction._changedParentTypes
                if (curCpt === null || curCpt.has(curr)) {
                  dispatchDeepAndDeltaForType(curr, null, curr === singleEvent.target ? singleEvent : null, transaction, doc)
                }
                curr = nextParent
              }
            } catch (err) {
              obsErr = err
              hasObsErr = true
            }
          }
          if ((doc._observers.size > 0 && doc._observers.has('afterTransaction')) || doc.emit !== _defaultDocEmit) {
            try {
              doc.emit('afterTransaction', [transaction, doc])
            } catch (err) {
              obsErr = err
              hasObsErr = true
            }
          }
        } finally {
          transaction._inObservers = false
          transaction._plainRenderCache = null
          transaction._modifiedParents = null
          transaction._deepModified = null
          transaction._deepModifiedParents = null
        }
        if (hasObsErr) {
          if (!hasErr) {
            hasErr = true
            firstErr = obsErr
          }
        } else if (transaction._needFormattingCleanup && doc.cleanupFormatting) {
          cleanupYTextAfterTransaction(transaction)
        }
      } catch (err) {
        if (!hasErr) {
          hasErr = true
          firstErr = err
        }
      }
      // Replace deleted items with ItemDeleted / GC.
      // This is where content is actually removed from the Yjs Doc.
      const ds = transaction._deleteSet
      const gcIds = transaction._gcIds
      if (doc.gc) {
        if (ds !== null && !ds.isEmpty()) {
          try {
            tryGcDeleteSet(transaction, ds, doc.gcFilter)
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
        if (gcIds !== null && !gcIds.isEmpty()) {
          try {
            tryGcDeleteSet(transaction, gcIds, doc.gcFilter)
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
      }
      try {
        const capKeptMerge = doc.gc
        const gcMergeRanges = transaction._gcMergeRanges
        if (ds !== null && !ds.isEmpty()) {
          tryMerge(ds, store, capKeptMerge, transaction, gcMergeRanges)
        }
        if (gcIds !== null && !gcIds.isEmpty()) {
          tryMerge(gcIds, store, capKeptMerge, transaction, gcMergeRanges)
        }
        if (gcMergeRanges !== null && gcMergeRanges.size > 0) {
          flushGcMergeRanges(gcMergeRanges, store, capKeptMerge, transaction)
        }

        // on all affected store.clients props, try to merge
        const hasUpdateListener = doc._observers.size > 0 && (doc._observers.has('update') || doc._observers.has('updateV2'))
        const insSet = transaction._insertSet
        if (insSet === null) {
          const insClient = transaction._insClient
          if (insClient !== -1) {
            const structs = store.clients.get(insClient)
            if (structs != null && structs.length > 1) {
              const insClock = transaction._insClock
              const insLen = transaction._insLen
              const firstChangePos = findIndexSS(structs, insClock)
              const hasTailHint = hasUpdateListener && prepareTailMergeHint(transaction, structs, firstChangePos, insClock, insLen)
              if (mergeStructsFrom(structs, firstChangePos, capKeptMerge)) {
                store.clients.set(insClient, structs.slice())
              }
              if (hasTailHint && (/** @type {Item} */ (transaction._tailItem).length !== transaction._tailOffset + insLen || typeof /** @type {Item} */ (transaction._tailItem)._content !== 'string')) {
                transaction._tailItem = null
                transaction._tailStr = null
              }
            }
          }
        } else if (insSet.clients.size > 0) {
          const singleClientIns = hasUpdateListener && insSet.clients.size === 1
          for (const [client, ids] of insSet.clients) {
            const idArr = ids.getIds()
            if (idArr.length === 0) continue
            const structs = store.clients.get(client)
            if (structs == null || structs.length <= 1) continue
            const r0 = idArr[0]
            const firstChangePos = findIndexSS(structs, r0.clock)
            const hasTailHint = singleClientIns && idArr.length === 1 && prepareTailMergeHint(transaction, structs, firstChangePos, r0.clock, r0.len)
            if (mergeStructsFrom(structs, firstChangePos, capKeptMerge)) {
              store.clients.set(client, structs.slice())
            }
            if (hasTailHint && (/** @type {Item} */ (transaction._tailItem).length !== transaction._tailOffset + r0.len || typeof /** @type {Item} */ (transaction._tailItem)._content !== 'string')) {
              transaction._tailItem = null
              transaction._tailStr = null
            }
          }
        }
        // try to merge mergeStructs
        const mergeStructs = transaction._mergeStructsArr
        if (mergeStructs !== null && mergeStructs.length > 0) {
          if (mergeStructs.length <= 8) {
            for (let j = mergeStructs.length - 1; j >= 0; j--) {
              const mergeStruct = mergeStructs[j]
              if (getTxFirstInsertedClock(transaction, mergeStruct._client) <= mergeStruct._clock) {
                continue
              }
              const structs = store.clients.get(mergeStruct._client)
              if (structs == null || structs.length <= 1) continue
              const replacedStructPos = findIndexSS(structs, mergeStruct._clock)
              if (replacedStructPos + 1 < structs.length) {
                if (tryToMergeWithLefts(structs, replacedStructPos + 1, capKeptMerge) > 1) {
                  continue // no need to perform next check, both are already merged
                }
              }
              if (replacedStructPos > 0) {
                tryToMergeWithLefts(structs, replacedStructPos, capKeptMerge)
              }
            }
          } else {
            /** @type {Map<number, Array<number>>} */
            const clocksByClient = new Map()
            for (let j = 0; j < mergeStructs.length; j++) {
              const ms = mergeStructs[j]
              const c = ms._client
              let arr = clocksByClient.get(c)
              if (arr === undefined) {
                arr = [ms._clock]
                clocksByClient.set(c, arr)
              } else {
                arr.push(ms._clock)
              }
            }
            for (const [client, clocks] of clocksByClient) {
              const structs = store.clients.get(client)
              if (structs == null || structs.length <= 1) continue
              const firstInserted = getTxFirstInsertedClock(transaction, client)
              if (clocks.length > 1) {
                clocks.sort((a, b) => a - b)
              }
              if (tryMergeClocks(structs, clocks, firstInserted, capKeptMerge)) {
                store.clients.set(client, structs.slice())
              }
            }
          }
        }
        if (transaction._clientIdCollision) {
          logging.print(logging.ORANGE, logging.BOLD, '[yjs] ', logging.UNBOLD, logging.RED, 'Changed the client-id because another client seems to be using it.')
          doc.clientID = generateNewClientId()
        }
      } catch (err) {
        if (!hasErr) {
          hasErr = true
          firstErr = err
        }
      }
      // @todo Merge all the transactions into one and provide send the data as a single update message
      if ((doc._observers.size > 0 && doc._observers.has('afterTransactionCleanup')) || doc.emit !== _defaultDocEmit) {
        try {
          doc.emit('afterTransactionCleanup', [transaction, doc])
        } catch (err) {
          if (!hasErr) {
            hasErr = true
            firstErr = err
          }
        }
      }
      if (doc._observers.size > 0) {
        if (doc._observers.has('update')) {
          try {
            const encoder = acquireTxUpdateEncoderV1()
            /** @type {Uint8Array<ArrayBuffer> | null} */
            let updateBytes = null
            try {
              if (writeUpdateMessageFromTransaction(encoder, transaction)) {
                updateBytes = encoder.toUint8Array()
              }
            } finally {
              releaseTxUpdateEncoderV1(encoder)
            }
            if (updateBytes !== null) {
              doc.emit('update', [updateBytes, transaction.origin, doc, transaction])
            }
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
        if (doc._observers.has('updateV2')) {
          try {
            const encoder = acquireTxUpdateEncoderV2()
            /** @type {Uint8Array<ArrayBuffer> | null} */
            let updateBytes = null
            try {
              if (writeUpdateMessageFromTransaction(encoder, transaction)) {
                updateBytes = encoder.toUint8Array()
              }
            } finally {
              releaseTxUpdateEncoderV2(encoder)
            }
            if (updateBytes !== null) {
              doc.emit('updateV2', [updateBytes, transaction.origin, doc, transaction])
            }
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
      }
      const subdocsAdded = transaction._subdocsAdded
      const subdocsRemoved = transaction._subdocsRemoved
      const subdocsLoaded = transaction._subdocsLoaded
      if (
        (subdocsAdded !== null && subdocsAdded.size > 0) ||
        (subdocsRemoved !== null && subdocsRemoved.size > 0) ||
        (subdocsLoaded !== null && subdocsLoaded.size > 0)
      ) {
        const added = transaction.subdocsAdded
        const removed = transaction.subdocsRemoved
        const loaded = transaction.subdocsLoaded
        for (const subdoc of added) {
          subdoc.clientID = doc.clientID
          if (subdoc.collectionid == null) {
            subdoc.collectionid = doc.collectionid
          }
          doc.subdocs.add(subdoc)
        }
        for (const subdoc of removed) {
          doc.subdocs.delete(subdoc)
        }
        if ((doc._observers.size > 0 && doc._observers.has('subdocs')) || doc.emit !== _defaultDocEmit) {
          try {
            doc.emit('subdocs', [{ loaded, added, removed }, doc, transaction])
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
        for (const subdoc of removed) {
          try {
            subdoc.destroy()
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
      }
    }
  } finally {
    emitAfterAll = (doc._observers.size > 0 && doc._observers.has('afterAllTransactions')) || doc.emit !== _defaultDocEmit
    if (doc._transactionCleanups === transactionCleanups) {
      if (emitAfterAll) {
        doc._transactionCleanups = []
      } else {
        transactionCleanups.length = 0
      }
    }
  }
  if (emitAfterAll) {
    try {
      doc.emit('afterAllTransactions', [doc, transactionCleanups])
    } catch (err) {
      if (!hasErr) {
        hasErr = true
        firstErr = err
      }
    }
  }
  if (hasErr) {
    throw firstErr
  }
}

/**
 * Internal non-null origin used by automatic post-transaction formatting cleanups so that
 * `UndoManager` (which defaults to tracking `null`) does not capture remote cleanups into
 * `undoStack` or wipe `redoStack`, while network providers still broadcast cleanup deletes.
 */
const formatCleanupOrigin = Symbol('yjs-format-cleanup')

/**
 * This will be called by the transaction once the event handlers are called to potentially cleanup
 * formats.
 *
 * @param {Transaction} transaction
 */
export const cleanupYTextAfterTransaction = transaction => {
  /**
   * @type {Set<YNode>}
   */
  const needFullCleanup = new Set()
  // check if another formatting item was inserted
  const doc = transaction.doc
  iterateStructsByIdSet(transaction, transaction.insertSet, (item) => {
    if (
      !item.deleted && item.isItem &&
      typeof /** @type {Item} */ (item)._content !== 'string' &&
      /** @type {Item} */ (item)._content.constructor === ContentFormat
    ) {
      needFullCleanup.add(/** @type {any} */ (item).parent)
    }
  })
  // cleanup in a new transaction
  transact(doc, (t) => {
    /** @type {Set<string> | null} */
    let scratchAttrs = null
    if (transaction._deleteSet !== null && !transaction._deleteSet.isEmpty()) {
      iterateStructsByIdSet(transaction, transaction._deleteSet, item => {
        if (!item.isItem) {
          return
        }
        const it = /** @type {Item} */ (item)
        const parent = /** @type {YNode} */ (it.parent)
        if ((parent._flags & 16) === 0 || needFullCleanup.has(parent)) {
          return
        }
        if (typeof it._content !== 'string' && it._content.constructor === ContentFormat) {
          needFullCleanup.add(parent)
        } else {
          // If no format was inserted or deleted, we can make due with contextless
          // formatting cleanups.
          // Contextless: it is not necessary to compute currentFormats for the affected position.
          cleanupContextlessFormattingGap(t, it, scratchAttrs ?? (scratchAttrs = new Set()))
        }
      })
    }
    // If a formatting item was inserted, we simply clean the whole type.
    // We need to compute currentFormats for the current position anyway.
    for (const yText of needFullCleanup) {
      cleanupYTextFormatting(yText)
    }
  }, formatCleanupOrigin)
}

/**
 * Implements the functionality of `y.transact(()=>{..})`
 *
 * @template T
 * @param {Doc} doc
 * @param {function(Transaction):T} f
 * @param {any} [origin=true]
 * @param {boolean} [local=true]
 * @return {T}
 *
 * @function
 */
export const transact = (doc, f, origin = null, local = true) => {
  const transactionCleanups = doc._transactionCleanups
  let initialCall = false
  /**
   * @type {any}
   */
  let result = null
  let tr = doc._transaction
  if (tr === null) {
    initialCall = true
    tr = new Transaction(doc, origin, local)
    doc._transaction = tr
    transactionCleanups.push(tr)
  }
  try {
    if (initialCall) {
      const customEmit = doc.emit !== _defaultDocEmit
      if (customEmit || doc._observers.size > 0) {
        if (transactionCleanups.length === 1 && (customEmit || doc._observers.has('beforeAllTransactions'))) {
          doc.emit('beforeAllTransactions', [doc])
        }
        if (customEmit || doc._observers.has('beforeTransaction')) {
          doc.emit('beforeTransaction', [tr, doc])
        }
      }
    }
    result = f(tr)
  } finally {
    if (initialCall) {
      const finishCleanup = doc._transaction === transactionCleanups[0]
      doc._transaction = null
      if (finishCleanup) {
        // The first transaction ended, now process observer calls.
        // Observer call may create new transactions for which we need to call the observers and do cleanup.
        // We don't want to nest these calls, so we execute these calls one after
        // another.
        // Also we need to ensure that all cleanups are called, even if the
        // observes throw errors.
        // This file is full of hacky try {} finally {} blocks to ensure that an
        // event can throw errors and also that the cleanup is called.
        cleanupTransactions(transactionCleanups, 0)
      }
    }
  }
  return result
}
