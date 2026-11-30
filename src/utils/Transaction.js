import * as error from 'lib0/error'
import * as map from 'lib0/map'
import * as logging from 'lib0/logging'

import { ContentFormat } from '../structs/Item.js'
import { getStateVector } from './StructStore.js'
import { callEventHandlerListeners } from './EventHandler.js'
import { createIdSet, iterateStructsByIdSet } from './ids.js'
import { YEvent } from './YEvent.js'
import { writeUpdateMessageFromTransaction } from './encoding-helpers.js'
import { UpdateEncoderV1, UpdateEncoderV2 } from './UpdateEncoder.js'
import { findIndexSS, updateCurrentFormats, cleanupFormattingGap, tryGcDeleteSet, tryMerge, tryToMergeWithLefts, mergeStructsFrom, cleanupContextlessFormattingGap } from './transaction-helpers.js'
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
     * Backing field for {@link Transaction#deleteSet} (lazily allocated on first access/delete).
     * @type {IdSet | null}
     */
    this._deleteSet = null
    /**
     * Backing field for {@link Transaction#cleanUps} (lazily allocated on formatting cleanup).
     * @type {IdSet | null}
     */
    this._cleanUps = null
    /**
     * Describes the set of inserted items by ids
     */
    this.insertSet = createIdSet()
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
     * All types that were directly modified (property added or child
     * inserted/deleted). New types are not included in this Set.
     * Maps from type to parentSubs (`item.parentSub = null` for YArray)
     * @type {Map<YNode,Set<String|null>>}
     */
    this.changed = new Map()
    /**
     * Backing field for {@link Transaction#changedParentTypes} (lazily allocated on observer calls).
     * @type {Map<YNode,Array<YEvent<any>>> | null}
     */
    this._changedParentTypes = null
    /**
     * @type {Array<AbstractStruct>}
     */
    this._mergeStructs = []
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
     * observer or `afterTransaction*` listener was registered; lets `get changedParentTypes()`
     * lazily populate the ancestor-closed event map if later read inside `'update'`, `'updateV2'`,
     * or `'subdocs'` listeners.
     *
     * @type {boolean}
     */
    this._observersSkipped = false
    this._done = false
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
      if (this._observersSkipped && this.changed.size > 0) {
        this._observersSkipped = false
        for (const [type, subs] of this.changed) {
          const event = new YEvent(type, this, subs)
          /** @type {YNode} */
          let curr = type
          while (true) {
            map.setIfUndefined(cpt, curr, () => /** @type {Array<YEvent<any>>} */ ([])).push(event)
            if (curr._item === null) break
            curr = /** @type {YNode} */ (curr._item.parent)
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
      this.insertSet.clients.forEach((ranges, client) => {
        sv.set(client, ranges.getIds()[0].clock)
      })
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
      this.insertSet.clients.forEach((_ranges, client) => {
        const ranges = _ranges.getIds()
        const d = ranges[ranges.length - 1]
        sv.set(client, d.clock + d.len)
      })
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
    const startFormats = map.create()
    const currentFormats = map.create()
    /** @type {Map<string, Item>} */
    const scratchEndFormats = map.create()
    /**
     * @param {any} val
     * @param {string} key
     */
    const copyFormatEntry = (val, key) => {
      startFormats.set(key, val)
    }
    let formatDirty = false
    while (end) {
      if (end.deleted === false) {
        if (typeof end._content !== 'string' && end._content.constructor === ContentFormat) {
          updateCurrentFormats(currentFormats, /** @type {ContentFormat} */ (end._content))
          formatDirty = true
        } else {
          if (formatDirty || !end.countable) {
            res += cleanupFormattingGap(transaction, start, end, startFormats, currentFormats, scratchEndFormats)
            if (startFormats.size > 0) {
              startFormats.clear()
            }
            if (currentFormats.size > 0) {
              currentFormats.forEach(copyFormatEntry)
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
 * Whether `type` or any of its ancestor `YNode`s has an active `observe`, `observeDeep`,
 * `'delta'` channel listener, or live `YNode.delta` cache.
 *
 * @param {YNode<any>} type
 * @return {boolean}
 */
const hasNodeOrAncestorObservers = type => {
  if (type._eH !== null && type._eH.l.length > 0) return true
  /** @type {YNode<any> | null} */
  let curr = type
  while (curr !== null) {
    if (
      (curr._dEH !== null && curr._dEH.l.length > 0) ||
      curr._delta !== null ||
      (curr._observers.size > 0 && curr._observers.has('delta'))
    ) {
      return true
    }
    curr = curr._item !== null ? /** @type {YNode<any>} */ (curr._item.parent) : null
  }
  return false
}

/**
 * Whether `doc` has any listener that may inspect `transaction.changedParentTypes` after
 * type observers run.
 *
 * @param {Doc} doc
 * @return {boolean}
 */
const hasDocAfterListeners = doc =>
  doc._observers.size > 0 && (
    doc._observers.has('afterTransaction') ||
    doc._observers.has('afterTransactionCleanup') ||
    doc._observers.has('afterAllTransactions')
  )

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
      const mergeStructs = transaction._mergeStructs
      // insertIntoIdSet(store.ds, ds)
      try {
        if (doc._observers.size > 0 && doc._observers.has('beforeObserverCalls')) {
          doc.emit('beforeObserverCalls', [transaction, doc])
        }
        /** @type {unknown} */
        let obsErr = null
        let hasObsErr = false
        // observe events on changed types. Deleted types are included: `callTypeObservers` tracks
        // the event in `changedParentTypes` unconditionally (so changes inside a deleted type — e.g.
        // a suggestion-deleted tombstone that a custom renderer still renders — bubble to live
        // ancestors) and decides itself whether the type's own observers fire.
        if (transaction.changed.size > 0) {
          let anyObserved = transaction._changedParentTypes !== null || hasDocAfterListeners(doc)
          if (!anyObserved) {
            for (const itemtype of transaction.changed.keys()) {
              if (hasNodeOrAncestorObservers(itemtype)) {
                anyObserved = true
                break
              }
            }
          }
          if (!anyObserved) {
            // No observer, deep observer, delta listener, live delta cache, or doc after-tx
            // listener can observe any changed type's YEvent eagerly; mark skipped so any later
            // 'update'/'updateV2'/'subdocs' listener reading `tr.changedParentTypes` materializes
            // it on demand, and run only the two non-observer side effects of YNode._callObserver.
            transaction._observersSkipped = true
            if (!transaction.local) {
              for (const itemtype of transaction.changed.keys()) {
                const sm = itemtype._searchMarker
                if (sm !== null && sm.length > 0) {
                  for (let k = 0; k < sm.length; k++) {
                    sm[k].p.marker = false
                  }
                  sm.length = 0
                }
                if (itemtype._hasFormatting) {
                  transaction._needFormattingCleanup = true
                }
              }
            }
          } else {
            for (const [itemtype, subs] of transaction.changed) {
              try {
                itemtype._callObserver(transaction, subs)
              } catch (err) {
                obsErr = err
                hasObsErr = true
              }
            }
          }
        }
        // deep observe events + the RDT `'delta'` channel. `changedParentTypes` holds the changed
        // type AND all of its ancestors, so both `observeDeep` and `'delta'` bubble identically.
        if (transaction._changedParentTypes !== null) {
          try {
            transaction._changedParentTypes.forEach((events, type) => {
              // We need to think about the possibility that the user transforms the
              // Y.Doc in the event.
              // Deleted types are tracked (so changes inside them bubble to live ancestors) but fire
              // only while something still renders them — i.e. they have a renderer attached.
              if (type._item !== null && type._item.deleted && type._renderer === null) return
              const hasDeep = type._dEH !== null && type._dEH.l.length > 0
              const hasDeltaListeners = type._observers.size > 0 && type._observers.has('delta')
              const maintaining = type._delta !== null
              if (!hasDeep && !hasDeltaListeners && !maintaining) return
              /**
               * @type {YEvent<any>}
               */
              const deepEventHandler = events.find(event => event.target === type) || new YEvent(type, transaction, new Set(null))
              if (hasDeep) {
                callEventHandlerListeners(/** @type {import('./EventHandler.js').EventHandler<any, any>} */ (type._dEH), deepEventHandler, transaction)
              }
              if (hasDeltaListeners || maintaining) {
                // the type-rooted deep delta of this transaction (a nested `modify` chain for ancestors)
                const change = /** @type {any} */ (deepEventHandler.getDelta({ renderer: type._renderer, deep: true }).done())
                // a base-renderer type doesn't render deleted content, so a change that happened
                // entirely inside a deleted subtree renders to an empty delta — don't emit those no-ops
                if (!change.isEmpty()) {
                  type._delta?.apply(change) // keep the cache current (incl. ancestors and diff-renderer attributions) — builder API only, see the YNode._delta fingerprint-memo invariant
                  if (hasDeltaListeners) type.emit('delta', [change, transaction.origin])
                }
              }
            })
          } catch (err) {
            obsErr = err
            hasObsErr = true
          }
        }
        if (doc._observers.size > 0 && doc._observers.has('afterTransaction')) {
          try {
            doc.emit('afterTransaction', [transaction, doc])
          } catch (err) {
            obsErr = err
            hasObsErr = true
          }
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
      if (doc.gc && ds !== null && !ds.isEmpty()) {
        try {
          tryGcDeleteSet(transaction, ds, doc.gcFilter)
        } catch (err) {
          if (!hasErr) {
            hasErr = true
            firstErr = err
          }
        }
      }
      try {
        if (ds !== null && !ds.isEmpty()) {
          tryMerge(ds, store)
        }

        // on all affected store.clients props, try to merge
        transaction.insertSet.clients.forEach((ids, client) => {
          const firstClock = ids.getIds()[0].clock
          const structs = store.clients.get(client)
          if (structs == null || structs.length <= 1) return
          const firstChangePos = findIndexSS(structs, firstClock)
          if (mergeStructsFrom(structs, firstChangePos)) {
            store.clients.set(client, structs.slice())
          }
        })
        // try to merge mergeStructs
        if (mergeStructs.length > 0) {
          if (mergeStructs.length <= 8) {
            for (let j = mergeStructs.length - 1; j >= 0; j--) {
              const mergeStruct = mergeStructs[j]
              const insIds = transaction.insertSet.clients.get(mergeStruct._client)
              if (insIds !== undefined && insIds.getIds()[0].clock <= mergeStruct._clock) {
                continue
              }
              const structs = store.clients.get(mergeStruct._client)
              if (structs == null || structs.length <= 1) continue
              const replacedStructPos = findIndexSS(structs, mergeStruct._clock)
              if (replacedStructPos + 1 < structs.length) {
                if (tryToMergeWithLefts(structs, replacedStructPos + 1) > 1) {
                  continue // no need to perform next check, both are already merged
                }
              }
              if (replacedStructPos > 0) {
                tryToMergeWithLefts(structs, replacedStructPos)
              }
            }
          } else {
            /** @type {Map<number, number>} */
            const minClockByClient = new Map()
            for (let j = 0; j < mergeStructs.length; j++) {
              const ms = mergeStructs[j]
              const prev = minClockByClient.get(ms._client)
              if (prev === undefined || ms._clock < prev) {
                minClockByClient.set(ms._client, ms._clock)
              }
            }
            minClockByClient.forEach((minClock, client) => {
              const insIds = transaction.insertSet.clients.get(client)
              if (insIds !== undefined && insIds.getIds()[0].clock <= minClock) {
                return
              }
              const structs = store.clients.get(client)
              if (structs == null || structs.length <= 1) return
              const firstPos = findIndexSS(structs, minClock)
              if (mergeStructsFrom(structs, firstPos)) {
                store.clients.set(client, structs.slice())
              }
            })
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
      if (doc._observers.size > 0) {
        if (doc._observers.has('afterTransactionCleanup')) {
          try {
            doc.emit('afterTransactionCleanup', [transaction, doc])
          } catch (err) {
            if (!hasErr) {
              hasErr = true
              firstErr = err
            }
          }
        }
        if (doc._observers.has('update')) {
          try {
            const encoder = new UpdateEncoderV1()
            const hasContent = writeUpdateMessageFromTransaction(encoder, transaction)
            if (hasContent) {
              doc.emit('update', [encoder.toUint8Array(), transaction.origin, doc, transaction])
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
            const encoder = new UpdateEncoderV2()
            const hasContent = writeUpdateMessageFromTransaction(encoder, transaction)
            if (hasContent) {
              doc.emit('updateV2', [encoder.toUint8Array(), transaction.origin, doc, transaction])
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
        added.forEach(subdoc => {
          subdoc.clientID = doc.clientID
          if (subdoc.collectionid == null) {
            subdoc.collectionid = doc.collectionid
          }
          doc.subdocs.add(subdoc)
        })
        removed.forEach(subdoc => doc.subdocs.delete(subdoc))
        if (doc._observers.size > 0 && doc._observers.has('subdocs')) {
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
    emitAfterAll = doc._observers.size > 0 && doc._observers.has('afterAllTransactions')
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
        if (!parent._hasFormatting || needFullCleanup.has(parent)) {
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
    if (initialCall && doc._observers.size > 0) {
      if (transactionCleanups.length === 1 && doc._observers.has('beforeAllTransactions')) {
        doc.emit('beforeAllTransactions', [doc])
      }
      if (doc._observers.has('beforeTransaction')) {
        doc.emit('beforeTransaction', [tr, doc])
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
