import * as map from 'lib0/map'
import * as set from 'lib0/set'

import { diffIdSet, intersectSets, mergeIdSets } from './ids.js'
import { resolveItemLeftRenderedLen } from './RelativePosition.js'
import { rendererContentLength } from './renderer-helpers.js'
import { NULL_SUB_SET } from './transaction-helpers.js'

/**
 * @template {DeltaConf} DConf
 * YEvent describes the changes on a YNode.
 */
export class YEvent {
  /**
   * @param {YNode<DConf>} target The changed type.
   * @param {import('./Transaction.js').Transaction} transaction
   * @param {Set<any>?} subs The keys that changed
   */
  constructor (target, transaction, subs) {
    /**
     * The type on which this event was created on.
     * @type {import('../ynode.js').YNode<DConf>}
     */
    this.target = target
    /**
     * The current target on which the observe callback is called.
     * @type {YNode<any>}
     */
    this.currentTarget = target
    /**
     * The transaction that triggered this event.
     * @type {import('./Transaction.js').Transaction}
     */
    this.transaction = transaction
    /**
     * @type {Delta<import('../ynode.js').DeltaConfDeltaToYNode<DConf>>|null}
     */
    this._delta = null
    /**
     * @type {Delta<DConf>|null}
     */
    this._deltaDeep = null
    /**
     * Whether the children changed.
     * @type {Boolean}
     * @private
     */
    this.childListChanged = false
    /**
     * Backing field for {@link YEvent#keysChanged} (lazily allocated on attribute change or read).
     * @type {Set<string> | null}
     */
    this._keysChanged = null
    if (subs === NULL_SUB_SET) {
      this.childListChanged = true
    } else if (subs != null && subs.size > 0) {
      for (const sub of subs) {
        if (sub === null) {
          this.childListChanged = true
        } else {
          (this._keysChanged ?? (this._keysChanged = new Set())).add(sub)
        }
      }
    }
  }

  /**
   * Set of all changed attributes.
   *
   * @type {Set<string>}
   */
  get keysChanged () {
    return this._keysChanged ?? (this._keysChanged = new Set())
  }

  /**
   * @param {Set<string>} v
   */
  set keysChanged (v) {
    this._keysChanged = v
  }

  /**
   * Check if a struct is deleted by this event.
   *
   * In contrast to change.deleted, this method also returns true if the struct was added and then deleted.
   *
   * @param {AbstractStruct} struct
   * @return {boolean}
   */
  deletes (struct) {
    const ds = this.transaction._deleteSet
    return ds !== null && ds.has(struct._client, struct._clock)
  }

  /**
   * Check if a struct is added by this event.
   *
   * In contrast to change.deleted, this method also returns true if the struct was added and then deleted.
   *
   * @param {AbstractStruct} struct
   * @return {boolean}
   */
  adds (struct) {
    return this.transaction._hasInsert(struct._client, struct._clock)
  }

  /**
   * @template {boolean} [Deep=false]
   * @param {object} [opts]
   * @param {AbstractRenderer?} [opts.renderer] - renders the content (with attributions); defaults to the target type's active renderer (see {@link YNode#useRenderer}), i.e. `null` (render as-is) unless changed
   * @param {Deep} [opts.deep]
   * @return {Deep extends true ? Delta<DConf> : Delta<import('../ynode.js').DeltaConfDeltaToYNode<DConf>>} The Delta representation of this type.
   *
   * @public
   */
  getDelta ({ renderer = this.target._renderer, deep } = {}) {
    const tr = this.transaction
    const deleteSet = tr._deleteSet
    if (
      renderer === null &&
      (deleteSet === null || deleteSet.isEmpty()) &&
      tr._insertSet === null &&
      tr._insClient !== -1 &&
      tr._changed === null &&
      tr._changedType !== null &&
      tr._changedSub === null &&
      !tr._hasFormatChange
    ) {
      if (tr._changedType === this.target) {
        const singleIns = this.target._toDeltaSingleInsert(tr._insClient, tr._insClock, tr._insLen, Boolean(deep))
        if (singleIns !== null) {
          return /** @type {any} */ (singleIns)
        }
      }
      if (deep) {
        const nested = this.target._toDeltaSingleInsertNested(tr._changedType, tr._insClient, tr._insClock, tr._insLen)
        if (nested !== null) {
          return /** @type {any} */ (nested)
        }
      }
    }
    if (
      renderer === null &&
      tr._insertSet === null &&
      tr._insClient === -1 &&
      deleteSet !== null &&
      deleteSet.clients.size === 1 &&
      tr._changed === null &&
      tr._changedType !== null &&
      tr._changedSub === null &&
      !tr._hasFormatChange &&
      tr.doc._transaction === null &&
      tr.doc._txSeq === tr._seq
    ) {
      let delClient = -1
      /** @type {import('./ids.js').IdRange | null} */
      let delRange = null
      for (const [c, dr] of deleteSet.clients) {
        const ids = dr.getIds()
        if (ids.length === 1) {
          delClient = c
          delRange = ids[0]
        }
      }
      if (delRange !== null && delRange.len > 0) {
        if (tr._changedType === this.target) {
          const singleDel = this.target._toDeltaSingleDelete(delClient, delRange.clock, delRange.len)
          if (singleDel !== null) {
            return /** @type {any} */ (singleDel)
          }
        } else if (deep) {
          const nestedDel = this.target._toDeltaSingleDeleteNested(tr._changedType, delClient, delRange.clock, delRange.len)
          if (nestedDel !== null) {
            return /** @type {any} */ (nestedDel)
          }
        }
      }
    }
    if (
      renderer === null &&
      tr._changed === null &&
      tr._changedType !== null &&
      tr._changedSub !== null &&
      tr.doc._transaction === null &&
      tr.doc._txSeq === tr._seq
    ) {
      if (tr._changedType === this.target) {
        const singleAttr = this.target._toDeltaSingleAttr(tr._changedSub, Boolean(deep), tr)
        if (singleAttr !== null) {
          return /** @type {any} */ (singleAttr)
        }
      } else if (deep) {
        const nestedAttr = this.target._toDeltaSingleAttrNested(tr._changedType, tr._changedSub, tr)
        if (nestedAttr !== null) {
          return /** @type {any} */ (nestedAttr)
        }
      }
    }
    const insertSet = tr.insertSet
    // content that was both inserted AND deleted by this transaction is normally invisible — but a
    // renderer may still render it (e.g. remote content integrated under a suggestion-deleted
    // parent is auto-deleted yet rendered with a delete attribution). Render
    // `(I ∪ D) − ((I ∩ D) − renderer.attributed)`: the symmetric difference plus the attributed
    // part of the intersection.
    let itemsToRender
    let splitRender = false
    /** @type {import('./ids.js').IdSet | null} */
    let liveSet = null
    /** @type {import('./ids.js').IdSet | null} */
    let delSet = null
    if (renderer === null && tr._inObservers) {
      let cache = tr._plainRenderCache
      if (cache === null) {
        if (deleteSet === null || deleteSet.isEmpty()) {
          cache = { itemsToRender: insertSet, liveSet: insertSet, delSet: null }
        } else if (insertSet.isEmpty()) {
          cache = { itemsToRender: deleteSet, liveSet: null, delSet: deleteSet }
        } else {
          const both = intersectSets(insertSet, deleteSet)
          if (both.isEmpty()) {
            cache = { itemsToRender: mergeIdSets([insertSet, deleteSet]), liveSet: insertSet, delSet: deleteSet }
          } else {
            const ls = diffIdSet(insertSet, deleteSet)
            const ds = diffIdSet(deleteSet, insertSet)
            cache = { itemsToRender: mergeIdSets([ls, ds]), liveSet: ls, delSet: ds }
          }
        }
        tr._plainRenderCache = cache
      }
      itemsToRender = cache.itemsToRender
      // Split live/deleted coverage is unconditionally exact iff no nested transaction has
      // mutated `doc` since `tr` finished (`doc._txSeq === tr._seq && doc._transaction === null`).
      if (tr.doc._transaction === null && tr.doc._txSeq === tr._seq) {
        splitRender = true
        liveSet = cache.liveSet
        delSet = cache.delSet
      }
    } else if (deleteSet === null || deleteSet.isEmpty()) {
      itemsToRender = insertSet
    } else if (insertSet.isEmpty()) {
      itemsToRender = deleteSet
    } else {
      const both = intersectSets(insertSet, deleteSet)
      itemsToRender = both.isEmpty()
        ? mergeIdSets([insertSet, deleteSet])
        : mergeIdSets(
          renderer === null
            ? [diffIdSet(insertSet, deleteSet), diffIdSet(deleteSet, insertSet)]
            : [diffIdSet(insertSet, deleteSet), diffIdSet(deleteSet, insertSet), intersectSets(both, renderer.attributed)]
        )
    }
    /**
     * @todo this should be done only one in the transaction step
     *
     * @type {Map<YNode,Set<string|null>>|null}
     */
    let modified = this.transaction.changed
    /** @type {Set<YNode<any>> | null} */
    let modifiedParents = null
    if (deep) {
      const canShareDeep = tr._inObservers && tr.doc._transaction === null && tr.doc._txSeq === tr._seq
      let dchanged = canShareDeep ? tr._deepModified : null
      if (dchanged === null) {
        // need to add deep changes to copy of modified
        const dc = new Map()
        modified.forEach((attrs, type) => {
          dc.set(type, new Set(attrs))
        })
        for (let m of modified.keys()) {
          while (m._item != null) {
            const item = m._item
            const ms = map.setIfUndefined(dc, /** @type {YNode<any>} */ (item.parent), set.create)
            if (!ms.has(item.parentSub)) {
              ms.add(item.parentSub)
              m = /** @type {any} */ (item.parent)
            } else {
              break
            }
          }
        }
        dchanged = dc
        if (canShareDeep) {
          tr._deepModified = dchanged
        }
      }
      modified = dchanged
      if (dchanged.size > 16) {
        modifiedParents = canShareDeep ? tr._deepModifiedParents : null
        if (modifiedParents === null) {
          modifiedParents = new Set()
          dchanged.forEach((_subs, mnode) => {
            const it = mnode._item
            if (it !== null && it.parentSub === null && !it.deleted && it.parent !== null) {
              /** @type {Set<YNode<any>>} */ (modifiedParents).add(/** @type {YNode<any>} */ (it.parent))
            }
          })
          if (canShareDeep) {
            tr._deepModifiedParents = modifiedParents
          }
        }
      }
    } else if (splitRender && modified.size > 16) {
      modifiedParents = tr._modifiedParents
      if (modifiedParents === null) {
        modifiedParents = new Set()
        modified.forEach((_subs, mnode) => {
          const it = mnode._item
          if (it !== null && it.parentSub === null && !it.deleted && it.parent !== null) {
            /** @type {Set<YNode<any>>} */ (modifiedParents).add(/** @type {YNode<any>} */ (it.parent))
          }
        })
        tr._modifiedParents = modifiedParents
      }
    }
    return /** @type {any} */ (this.target.toDelta({
      renderer,
      itemsToRender,
      retainDeletes: true,
      insertedItems: insertSet,
      deep: !!deep,
      modified,
      _splitRender: splitRender,
      _liveSet: liveSet,
      _delSet: delSet,
      _modifiedParents: modifiedParents
    }))
  }

  /**
   * Compute the changes in the delta format.
   * A {@link https://quilljs.com/docs/delta/|Quill Delta}) that represents the changes on the document.
   *
   * @type {Delta<import('../ynode.js').DeltaConfDeltaToYNode<DConf>>} The Delta representation of this type.
   * @public
   */
  get delta () {
    return /** @type {any} */ (this._delta ?? (this._delta = this.getDelta().done()))
  }

  /**
   * Compute the changes in the delta format.
   * A {@link https://quilljs.com/docs/delta/|Quill Delta}) that represents the changes on the document.
   *
   * @type {Delta<DConf>} The Delta representation of this type.
   * @public
   */
  get deltaDeep () {
    return /** @type {any} */ (this._deltaDeep ?? (this._deltaDeep = /** @type {any} */ (this.getDelta({ deep: true }))))
  }
}

/**
 * Compute the path from this type to the specified target.
 *
 * @example
 *   // `child` should be accessible via `type.get(path[0]).get(path[1])..`
 *   const path = type.getPathTo(child)
 *   // assuming `type instanceof YArray`
 *   console.log(path) // might look like => [2, 'key1']
 *   child === type.get(path[0]).get(path[1])
 *
 * @param {YNode} parent
 * @param {YNode} child target
 * @param {AbstractRenderer?} renderer
 * @return {Array<string|number>} Path to the target
 *
 * @private
 * @function
 */
export const getPathTo = (parent, child, renderer = null) => {
  const path = []
  while (child._item !== null && child !== parent) {
    const item = child._item
    const hopParent = /** @type {import('../ynode.js').YNode} */ (item.parent)
    if (item.parentSub !== null) {
      // parent is map-ish
      path.push(item.parentSub)
    } else {
      // parent is array-ish: mirror createAbsolutePositionFromRelativePosition(item.id, doc, false, renderer)
      const hopItem = hopParent._item
      if (hopItem === null || !hopItem.deleted || rendererContentLength(renderer, hopItem) > 0) {
        path.push(resolveItemLeftRenderedLen(hopParent, item, renderer))
      } else {
        path.push(0)
      }
    }
    child = hopParent
  }
  path.reverse()
  return path
}
