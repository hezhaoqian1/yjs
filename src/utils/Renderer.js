import { ObservableV2 } from 'lib0/observable'
import * as encoding from 'lib0/encoding'
import * as binary from 'lib0/binary'
import * as math from 'lib0/math'

import { equalFormats, findIndexSS, getItemCleanStartRaw } from './transaction-helpers.js'
import { diffIdSet, diffInsertSetsFromStores, diffIdSetWithStructStoreInserts, createDeleteSetFromStructStore, diffDeleteSetsFromStores, insertIntoIdSet, mergeIdSets, intersectSets, createIdSet, createIdSetFromIdMap, writeIdSet, createIdMapFromIdSet, insertIntoIdMap, diffIdMap, mergeIdMaps, intersectMaps, createMaybeAttrRange, iterateStructsByIdSet, getSingleIdSetCoverage, getSingleIdMapAttrs } from './ids.js'
import { GC } from '../structs/GC.js'
import { ContentDeleted, ContentFormat, ContentString, ContentType, Item, createContentDeleted, createItemRaw, getItemOriginClient, getItemOriginClock, getItemRightOriginClient, getItemRightOriginClock, splitStringLeft, splitStringRight } from '../structs/Item.js'
import { writeStructsFromIdSet } from './encoding-helpers.js'
import { applyUpdate, encodeStateAsUpdate, writeClientsStructs } from './encoding.js'
import { UpdateEncoderV1 } from './UpdateEncoder.js'
import { transact } from './Transaction.js'
import { UndoManager, StackItem } from './UndoManager.js'

import { $renderer, AttributedContent, registerDefaultAttributionsRendererMethods, registerDefaultDiffRendererMethods } from './renderer-helpers.js'

export { AbstractRenderer, rendererContentLength, $renderer } from './renderer-helpers.js'

const ATTR_STRADDLE = {}

/**
 * Emit a single content piece into `contents`, applying the rendering rules of
 * {@link AttributionsRenderer}. `inRC` is whether the piece is in `renderedContent` (renders normally,
 * even when the item is deleted — a "restore"); `attrs` is its attribution (or `null`).
 *
 * @param {Array<AttributedContent<any>>} contents - where to write the result
 * @param {AbstractContent} c
 * @param {number} clock
 * @param {boolean} deleted - the item's doc deleted flag
 * @param {boolean} inRC - whether this piece is in `renderedContent`
 * @param {Array<ContentAttribute<any>>|null} attrs
 * @param {0|1|2|3} shouldRender - see {@link AbstractRenderer#readContent}
 * @param {boolean} custom - whether `renderedContent` is a custom set (visibility is then fixed:
 * `inRC || attrs != null`, independent of the doc's deleted state)
 */
const pushAttributedPiece = (contents, c, clock, deleted, inRC, attrs, shouldRender, custom) => {
  if (inRC || attrs != null) {
    // Visible: rendered normally (in `renderedContent`) and/or attributed. A restored deletion
    // (`inRC`) renders as alive, so its effective `deleted` flag is cleared. A restored piece that
    // this change deleted (mode 2) renders exactly as it did before the deletion, so it is
    // retained (mode 0) rather than re-inserted. Only a custom set can restore (by default
    // `inRC` ⟺ alive).
    contents.push(new AttributedContent(c, clock, deleted && !inRC, attrs, (deleted && inRC && shouldRender === 2) ? 0 : shouldRender))
  } else if (!custom && deleted && shouldRender !== 0 && shouldRender !== 3) {
    // Tombstone (default set only): deleted, unattributed and visible while it was alive — keep the
    // retain/delete-op behavior (mode 3 renders unattributed deleted content as nothing — see
    // DiffRenderer).
    contents.push(new AttributedContent(c, clock, true, null, shouldRender))
  }
  // else: ignored content — outside a custom `renderedContent` and unattributed (never visible,
  // alive or deleted, so it never surfaces as a tombstone), or invisible deleted content under
  // mode 0/3 — emit nothing.
}

/**
 * Renders content with attributions, given a single `attributions` {@link ContentMap} of how to
 * attribute content and an optional `renderedContent` {@link IdSet} of what renders.
 *
 * - `attributions` (inserts ∪ deletes) is merged into a single `renderAs` map; content it covers
 *   always renders, carrying its attribution.
 * - `renderedContent` defines the content that renders *normally* — even if the item is marked
 *   deleted in the doc (a "restore"). It defaults to the doc's alive content (`inserts − deletes`),
 *   applied implicitly (a piece is in the default set ⟺ its item is not `deleted`), so the common
 *   "pure attribution overlay" case does no extra work. When a custom set is supplied it is
 *   authoritative: unattributed content omitted from it is ignored, alive or deleted — it never
 *   renders and never surfaces as a tombstone, so a live view of a captured past state
 *   (`renderedContent = createContentIdsFromDoc(doc, false).inserts`) stays frozen.
 *
 * Restoring deleted content requires `gc: false` on the doc (the renderer does not rehydrate
 * garbage-collected content, unlike {@link DiffRenderer}); rendering gc'd content is unspecified.
 *
 * @implements AbstractRenderer
 *
 * @extends {ObservableV2<{change:(idset:IdSet,origin:any,local:boolean)=>void}>}
 */
export class AttributionsRenderer extends ObservableV2 {
  /**
   * @param {ContentMap} attributions - how to attribute content (`{ inserts, deletes }` IdMaps)
   * @param {Object} [options]
   * @param {IdSet?} [options.renderedContent] - content that renders normally; defaults to the
   * doc's alive content (`inserts − deletes`), applied implicitly.
   */
  constructor (attributions, { renderedContent = null } = {}) {
    super()
    /**
     * The two attribution maps merged into one — `readContent` consults this for how to attribute
     * a piece.
     * @type {IdMap<any>}
     */
    this.renderAs = mergeIdMaps([attributions.inserts, attributions.deletes])
    /**
     * Coverage of `renderAs` (ids that carry attributions). The small set `hasItem` checks. May
     * over-approximate what actually renders — `readContent` remains authoritative. See
     * {@link AbstractRenderer#attributed}.
     * @type {IdSet}
     */
    this.attributed = createIdSetFromIdMap(this.renderAs)
    /**
     * Custom "content that renders normally" set, or `null` to use the implicit default
     * (alive ⟺ `!item.deleted`).
     * @type {IdSet?}
     */
    this.renderedContent = renderedContent
    /**
     * Union of `renderedContent` and `attributed` — the single cheap "does this produce visible
     * output?" set. Only materialized when a custom `renderedContent` is supplied.
     * @type {IdSet?}
     */
    this.rendered = renderedContent === null ? null : mergeIdSets([renderedContent, this.attributed])
    /**
     * @type {boolean}
     */
    this._clearsInsertOnDelete = true
    /**
     * @type {boolean}
     */
    this._rehydratesDeleted = false
    /**
     * @type {boolean}
     */
    this._plainUnattributed = this.constructor === AttributionsRenderer && renderedContent === null
    /**
     * @type {{ clients: Map<number, { getIds: () => Array<{ clock: number, len: number }> }> } | null}
     */
    this._renderedDeletes = this._plainUnattributed ? this.attributed : null
    /**
     * @type {boolean}
     */
    this._isPlainAttributions = this.constructor === AttributionsRenderer
    /**
     * @type {boolean}
     */
    this._isPlainDiff = false
  }

  get $type () { return $renderer }

  /**
   * @param {Item} item
   * @return {0|1|2}
   */
  hasItem (item) {
    const client = item._client
    const clock = item._clock
    if (this.attributed.intersects(client, clock, item.length)) return 1
    const rc = this.renderedContent
    if (rc === null) return 0
    // Custom renderedContent: content outside it (and unattributed — checked above) is ignored,
    // alive or deleted. Deleted content inside it is restored; alive content fully inside it renders
    // as-is; an alive item that straddles the set renders piece-wise.
    if (item.deleted) return rc.intersects(client, clock, item.length) ? 1 : 2
    if (rc.covers(client, clock, item.length)) return 0
    return rc.intersects(client, clock, item.length) ? 1 : 2
  }

  /**
   * @param {Array<AttributedContent<any>>} contents - where to write the result
   * @param {number} client
   * @param {number} clock
   * @param {boolean} deleted
   * @param {AbstractContent} content
   * @param {0|1|2|3} shouldRender - whether this should render or just result in a `retain` operation (see AbstractRenderer#readContent)
   */
  readContent (contents, client, clock, deleted, content, shouldRender) {
    const total = content.getLength()
    const rc = this.renderedContent
    const custom = rc !== null
    let inRC = !deleted // implicit default: alive ⟺ rendered normally
    if (custom) {
      const cov = getSingleIdSetCoverage(rc, client, clock, total)
      if (cov === -1) {
        // General straddling case: partition by `renderedContent` (outer), then by `renderAs` (inner).
        const outer = rc.slice(client, clock, total)
        let rest = content.copy()
        for (let oi = 0; oi < outer.length; oi++) {
          const rcSeg = outer[oi]
          const slice = this.renderAs.slice(client, rcSeg.clock, rcSeg.len)
          for (let ii = 0; ii < slice.length; ii++) {
            const s = slice[ii]
            const last = oi === outer.length - 1 && ii === slice.length - 1
            const c = rest
            if (!last) rest = c.splice(s.len)
            pushAttributedPiece(contents, c, s.clock, deleted, rcSeg.exists, s.attrs, shouldRender, custom)
          }
        }
        return
      }
      inRC = cov === 1
    }
    // Uniform `inRC` — check allocation-free single-range attribution before falling back to `slice`.
    const singleAttrs = getSingleIdMapAttrs(this.renderAs, client, clock, total, ATTR_STRADDLE)
    if (singleAttrs !== ATTR_STRADDLE) {
      pushAttributedPiece(contents, content, clock, deleted, inRC, /** @type {Array<ContentAttribute<any>> | null} */ (singleAttrs), shouldRender, custom)
      return
    }
    const slice = this.renderAs.slice(client, clock, total)
    let rest = slice.length === 1 ? content : content.copy()
    for (let i = 0; i < slice.length; i++) {
      const s = slice[i]
      const c = rest
      if (i < slice.length - 1) rest = c.splice(s.len)
      pushAttributedPiece(contents, c, s.clock, deleted, inRC, s.attrs, shouldRender, custom)
    }
  }

  /**
   * @param {Item} item
   * @return {number}
   */
  contentLength (item) {
    const c = item._content
    if (typeof c !== 'string' && !c.isCountable()) {
      return 0
    }
    const client = item._client
    const clock = item._clock
    if (this.renderedContent === null) {
      // Default: alive content renders in full; deleted content only where attributed.
      return item.deleted ? this.renderAs.coveredLength(client, clock, item.length) : item.length
    }
    // Custom: rendered length is |item ∩ rendered| (renderedContent ∪ attributed).
    return /** @type {IdSet} */ (this.rendered).coveredLength(client, clock, item.length)
  }
}

/**
 * @param {ContentMap} attributions - how to attribute content (`{ inserts, deletes }` IdMaps)
 * @param {Object} [options]
 * @param {IdSet?} [options.renderedContent] - content that renders normally; defaults to the doc's
 * alive content (`inserts − deletes`).
 */
export const createAttributionsRenderer = (attributions, options) => new AttributionsRenderer(attributions, options)

/**
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {AbstractContent | string | null}
 */
const getItemContent = (store, client, clock, len) => {
  if (clock >= store.getClock(client) || store.skips.has(client, clock)) {
    return null
  }
  const prevItem = store.getRaw(client, clock)
  if (!(prevItem instanceof Item)) {
    return null
  }
  const pc = prevItem._content
  if (typeof pc === 'string') {
    if (len <= 0) return ''
    const diffStart = clock - prevItem._clock
    let s = diffStart > 0 ? splitStringRight(pc, diffStart) : pc
    if (len < s.length) {
      s = splitStringLeft(s, len)
    }
    return s
  }
  if (pc instanceof ContentDeleted) {
    return null
  }
  const diffStart = clock - prevItem._clock
  let content = pc.copy()
  // trim itemContent to the correct size.
  if (diffStart > 0) {
    content = content.splice(diffStart)
  }
  if (len < content.getLength()) {
    content.splice(len)
  }
  return content
}

/**
 * Collect the whole subtree of an accepted pending node insert. A nested item can only exist in
 * the suggestion doc if its parent does, so every attribute entry and every child of an accepted
 * node belongs to the same suggestion - the attributes in particular: shipped without them, the
 * node that reaches the base doc is not the node that was suggested (an image without its `src`,
 * a paragraph without its text). Deleted nested items are transient (inserted and deleted within
 * the suggestion) and are collected like the top-level `collectAll` case; the receiving document
 * filters what it already holds.
 *
 * @param {import('../ynode.js').YNode} type
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 */
const collectSubtree = (type, inserts, deletes) => {
  /**
   * @type {Array<import('../ynode.js').YNode>}
   */
  const stack = [type]
  while (stack.length > 0) {
    const currType = /** @type {import('../ynode.js').YNode} */ (stack.pop())
    /**
     * @type {Array<Item|null>}
     */
    const chains = [currType._start]
    currType._map.forEach(item => { chains.push(item) })
    for (let ci = 0; ci < chains.length; ci++) {
      // list items chain to the right, map entries to the left (their overwritten values)
      for (let item = chains[ci]; item != null; item = item.parentSub != null ? item.left : item.right) {
        inserts.add(item._client, item._clock, item.length)
        if (item.deleted) {
          deletes.add(item._client, item._clock, item.length)
        }
        const ic = item._content
        if (typeof ic !== 'string' && ic instanceof ContentType) {
          stack.push(ic.type)
        }
      }
    }
  }
}

/**
 * Deeply clone all live list children and map attributes from `srcType` (e.g. `prevDoc`) into an
 * empty integrated `dstType` (e.g. a newly redone `YNode` in `nextDoc`) using `item.content.copy()`
 * so every content type is preserved with zero cross-document aliasing.
 *
 * @param {Transaction} tr
 * @param {import('../ynode.js').YNode} srcType
 * @param {import('../ynode.js').YNode} dstType
 */
const cloneTypeSubtree = (tr, srcType, dstType) => {
  const doc = tr.doc
  const store = doc.store
  const ownClientID = doc.clientID
  /** @type {Array<[import('../ynode.js').YNode, import('../ynode.js').YNode]>} */
  const stack = [[srcType, dstType]]
  while (stack.length > 0) {
    const pair = /** @type {[import('../ynode.js').YNode, import('../ynode.js').YNode]} */ (stack.pop())
    const src = pair[0]
    const dst = pair[1]
    /** @type {Item | null} */
    let left = null
    for (let srcItem = src._start; srcItem !== null; srcItem = srcItem.right) {
      if (srcItem.deleted) continue
      const sc = srcItem._content
      const content = typeof sc === 'string' ? sc : sc.copy()
      /** @type {Item} */
      const newItem = createItemRaw(
        ownClientID,
        store.getClock(ownClientID),
        left,
        left !== null ? left._client : 0,
        left !== null ? left._clock + left.length - 1 : 0,
        left !== null,
        null, 0, 0, false,
        dst,
        null,
        content
      )
      newItem.integrate(tr, 0)
      left = newItem
      if (typeof sc !== 'string' && sc instanceof ContentType && typeof content !== 'string' && content instanceof ContentType) {
        stack.push([sc.type, content.type])
      }
    }
    src._map.forEach((srcItem, key) => {
      if (srcItem.deleted) return
      const sc = srcItem._content
      const content = typeof sc === 'string' ? sc : sc.copy()
      const newItem = createItemRaw(
        ownClientID,
        store.getClock(ownClientID),
        null, 0, 0, false,
        null, 0, 0, false,
        dst,
        key,
        content
      )
      newItem.integrate(tr, 0)
      if (typeof sc !== 'string' && sc instanceof ContentType && typeof content !== 'string' && content instanceof ContentType) {
        stack.push([sc.type, content.type])
      }
    })
  }
}

/**
 * Restore temporarily rehydrated GC'd tombstones back to `ContentDeleted` before
 * `nextDoc` observers/cleanup run, preserving `.redone` (`BIT5`), `deleted` (`BIT3`),
 * and structural links while detaching empty rehydrated `YNode` shells.
 *
 * @param {StructStore} store
 * @param {IdSet} rehydratedDeletes
 */
const restoreRehydratedDeletes = (store, rehydratedDeletes) => {
  rehydratedDeletes.forEach((range, client) => {
    const structs = store.clients.get(client)
    if (structs == null || structs.length === 0) return
    const endClock = range.clock + range.len
    for (let si = findIndexSS(structs, range.clock); si < structs.length; si++) {
      const s = structs[si]
      if (s._clock >= endClock) break
      if (s instanceof Item && s.deleted && s._clock >= range.clock && s._clock + s.length <= endClock) {
        const sc = s._content
        if (typeof sc !== 'string' && sc instanceof ContentType) {
          sc.type._item = null
        }
        s._content = createContentDeleted(s.length)
        s.info &= ~(binary.BIT2 | binary.BIT6)
      }
    }
  })
}

/**
 * Rehydrate a deleted attributed clock slice `[sClock, sClock + sLen)` in `nextDoc` from
 * `renderer._prevDocStore`. Records non-GC'd `ContentType` subtrees in `deletedTypesStack`
 * (for recursive descendant delete collection) and GC'd `ContentType`s in `rehydratedTypes`
 * (for post-redo subtree cloning from `prevDoc`).
 *
 * @param {Transaction} tr
 * @param {DiffRenderer} renderer
 * @param {number} itemClient
 * @param {number} sClock
 * @param {number} sLen
 * @param {Array<import('../ynode.js').YNode>} deletedTypesStack
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }> | null} rehydratedTypes
 * @param {IdSet | null} [rehydratedDeletes]
 */
const rehydrateDeletedSlice = (tr, renderer, itemClient, sClock, sLen, deletedTypesStack, rehydratedTypes, rehydratedDeletes = null) => {
  let cClock = sClock
  const endClock = sClock + sLen
  while (cClock < endClock) {
    const splicedItem = getItemCleanStartRaw(tr, itemClient, cClock)
    const sc = splicedItem._content
    if (typeof sc === 'string' || !(sc instanceof ContentDeleted)) {
      if (typeof sc !== 'string' && sc instanceof ContentType) {
        deletedTypesStack.push(sc.type)
      }
      cClock += splicedItem.length
      continue
    }
    if (splicedItem.redone !== null) {
      // `redoItem` immediately follows `.redone` without reading `splicedItem.content`, so do not
      // rehydrate or queue `splicedItem` for subtree cloning into an existing redone `ContentType`.
      cClock += splicedItem.length
      continue
    }
    const content = getItemContent(renderer._prevDocStore, itemClient, cClock, splicedItem.length)
    if (content === null) {
      break
    }
    const isStr = typeof content === 'string'
    const clen = isStr ? content.length : content.getLength()
    if (clen <= 0) {
      break
    }
    if (clen < splicedItem.length) {
      // prevDoc split this item into smaller fragments; split splicedItem to preserve length === content.getLength()
      getItemCleanStartRaw(tr, itemClient, cClock + clen)
    }
    if (rehydratedDeletes !== null) {
      rehydratedDeletes.add(itemClient, cClock, clen)
    }
    splicedItem.content = content
    if (!isStr && content instanceof ContentType) {
      content.type._integrate(tr.doc, splicedItem)
      if (rehydratedTypes !== null) {
        const prevItem = renderer._prevDocStore.getRaw(itemClient, cClock)
        if (prevItem instanceof Item && typeof prevItem._content !== 'string' && prevItem._content instanceof ContentType) {
          rehydratedTypes.push({ item: splicedItem, prevType: prevItem._content.type })
        }
      }
    }
    if (isStr || content.isCountable()) {
      splicedItem.info |= binary.BIT2
    } else {
      splicedItem.info &= ~binary.BIT2
    }
    cClock += clen
  }
}

/**
 * Process a deleted `Item` during rejection (`tr != null`):
 * - Sub-ranges present in `renderer.inserts` are deleted `nextDoc`-only suggestions: record them
 *   in `inserts` (so `UndoManager.redoItem` steps past overwritten map attributes) and in
 *   `rejectedDeletedInserts` (so `rejectChanges` ships them as deleted to `prevDoc`), and never
 *   add them to `deletes` or rehydrate them (preventing draft resurrection when `DiffRenderer` is
 *   constructed after insert+delete).
 * - Remaining sub-ranges present in `renderer.deletes` are `prevDoc` deletions to undo: add them
 *   to `deletes` and rehydrate via `rehydrateDeletedSlice`.
 *
 * @param {Transaction} tr
 * @param {DiffRenderer} renderer
 * @param {Item} item
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 * @param {Array<import('../ynode.js').YNode>} deletedTypesStack
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }> | null} rehydratedTypes
 * @param {IdSet | null} rejectedDeletedInserts
 * @param {IdSet | null} [rehydratedDeletes]
 */
const processDeletedItemForReject = (tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes = null) => {
  const itemClient = item._client
  const insSlice = renderer.inserts.slice(itemClient, item._clock, item.length)
  for (let ii = insSlice.length - 1; ii >= 0; ii--) {
    const insSeg = insSlice[ii]
    if (insSeg.attrs != null) {
      inserts.add(itemClient, insSeg.clock, insSeg.len)
      if (rejectedDeletedInserts !== null) {
        rejectedDeletedInserts.add(itemClient, insSeg.clock, insSeg.len)
      }
      const splitIns = getItemCleanStartRaw(tr, itemClient, insSeg.clock)
      const sic = splitIns._content
      if (typeof sic !== 'string' && sic instanceof ContentType) {
        deletedTypesStack.push(sic.type)
      }
    } else {
      const delSlice = renderer.deletes.slice(itemClient, insSeg.clock, insSeg.len)
      for (let di = delSlice.length - 1; di >= 0; di--) {
        const ds = delSlice[di]
        if (ds.attrs != null) {
          deletes.add(itemClient, ds.clock, ds.len)
          rehydrateDeletedSlice(tr, renderer, itemClient, ds.clock, ds.len, deletedTypesStack, rehydratedTypes, rehydratedDeletes)
        } else {
          getItemCleanStartRaw(tr, itemClient, ds.clock)
        }
      }
    }
  }
}

/**
 * Iteratively collect attributed deleted descendants of deleted `ContentType`s in `nextDoc`
 * (e.g. under `gc: false`) into `deletes`, recording deleted `nextDoc`-only draft descendants in
 * `inserts` / `rejectedDeletedInserts` and rehydrating any individually GC'd descendants.
 *
 * @param {Transaction} tr
 * @param {DiffRenderer} renderer
 * @param {Array<import('../ynode.js').YNode>} deletedTypesStack
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }> | null} rehydratedTypes
 * @param {IdSet | null} rejectedDeletedInserts
 * @param {IdSet | null} [rehydratedDeletes]
 */
const collectDeletedSubtree = (tr, renderer, deletedTypesStack, inserts, deletes, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes = null) => {
  while (deletedTypesStack.length > 0) {
    const type = /** @type {import('../ynode.js').YNode} */ (deletedTypesStack.pop())
    /** @type {Array<Item | null>} */
    const chains = [type._start]
    type._map.forEach(mItem => { chains.push(mItem) })
    for (let ci = 0; ci < chains.length; ci++) {
      let item = chains[ci]
      while (item !== null) {
        const nextItem = item.parentSub !== null ? item.left : item.right
        if (item.deleted) {
          processDeletedItemForReject(tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes)
        }
        item = nextItem
      }
    }
  }
}

/**
 * Return `true` iff every struct in `tr.insertSet` is already integrated (non-`Skip`) in `store`
 * and every ID in `tr.deleteSet` is already deleted (or `GC`'d) in `store`. Used by
 * `DiffRenderer#_prevUpdateListener` to skip pointless self-echo `applyUpdate(nextDoc, ...)`
 * decodes during `acceptChanges` / `rejectChanges` / `acceptAllChanges`.
 *
 * @param {StructStore} store
 * @param {Transaction} tr
 * @return {boolean}
 */
const isTransactionAlreadyAppliedInStore = (store, tr) => {
  if (store.pendingStructs !== null || store.pendingDs !== null || store._batchActive) {
    return false
  }
  if (
    (tr._subdocsAdded !== null && tr._subdocsAdded.size > 0) ||
    (tr._subdocsRemoved !== null && tr._subdocsRemoved.size > 0) ||
    (tr._subdocsLoaded !== null && tr._subdocsLoaded.size > 0)
  ) {
    return false
  }
  const clients = store.clients
  const skips = store.skips
  const insSet = tr._insertSet
  if (insSet === null) {
    const client = tr._insClient
    if (client !== -1 && tr._insLen > 0) {
      const structs = clients.get(client)
      if (structs === undefined || structs.length === 0) return false
      const firstClock = structs[0]._clock
      const last = structs[structs.length - 1]
      const endClock = last._clock + last.length
      const rStart = tr._insClock
      const rLen = tr._insLen
      if (rStart < firstClock || rStart + rLen > endClock) return false
      if (skips.clients.has(client) && skips.intersects(client, rStart, rLen)) return false
    }
  } else if (insSet.clients.size > 0) {
    for (const [client, dr] of insSet.clients) {
      const ranges = dr.getIds()
      if (ranges.length === 0) continue
      const structs = clients.get(client)
      if (structs === undefined || structs.length === 0) return false
      const firstClock = structs[0]._clock
      const last = structs[structs.length - 1]
      const endClock = last._clock + last.length
      const hasSkips = skips.clients.has(client)
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i]
        if (r.len <= 0) continue
        if (r.clock < firstClock || r.clock + r.len > endClock) return false
        if (hasSkips && skips.intersects(client, r.clock, r.len)) return false
      }
    }
  }
  const ds = tr._deleteSet
  if (ds !== null && ds.clients.size > 0) {
    for (const [client, dr] of ds.clients) {
      const ranges = dr.getIds()
      if (ranges.length === 0) continue
      const structs = clients.get(client)
      if (structs === undefined || structs.length === 0) return false
      const firstClock = structs[0]._clock
      const last = structs[structs.length - 1]
      const endClock = last._clock + last.length
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i]
        if (r.len <= 0) continue
        const rStart = r.clock
        const rEnd = rStart + r.len
        if (rStart < firstClock || rEnd > endClock) return false
        let si = findIndexSS(structs, rStart)
        while (si < structs.length) {
          const s = structs[si++]
          if (s._clock >= rEnd) break
          if (s.isItem) {
            if ((/** @type {Item} */ (s).info & binary.BIT3) === 0) return false
          } else if (s.constructor !== GC) {
            return false
          }
        }
      }
    }
  }
  return true
}

/**
 * Find the committed (`prevDoc`) format value for `key` active immediately before `item` in
 * `renderer._nextDoc`. Items outside `renderer.inserts` that are either live or deleted only in
 * `nextDoc` (`renderer.deletes`) were live in `prevDoc`; under `gc: true`, deleted committed items
 * in `nextDoc` are downgraded to `ContentDeleted` and resolved against `renderer._prevDocStore`.
 *
 * @param {DiffRenderer} renderer
 * @param {Item} item
 * @param {string} key
 * @return {any}
 */
const getBaselineFormatValue = (renderer, item, key) => {
  const prevStore = renderer._prevDocStore
  /** @type {Array<import('../ynode.js').ArraySearchMarker> | null} */
  let sm = null
  /** @type {Set<Item> | null} */
  let diffSet = null
  let canUseMarker = false
  let cur = item.left
  let walked = 0
  while (cur !== null) {
    if (walked === 16) {
      const rawParent = item.parent
      const parent = (rawParent !== null && typeof rawParent === 'object' && /** @type {import('../ynode.js').YNode} */ (rawParent)._searchMarker !== undefined)
        ? /** @type {import('../ynode.js').YNode} */ (rawParent)
        : null
      if (parent !== null && !parent._updatingMarkers && (parent._flags & (64 | 128)) === 0 && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        sm = parent._searchMarker
        const nextStore = renderer._nextDoc.store
        canUseMarker = true
        let totalRanges = 0
        let visitedStructs = 0
        // Collect any items in `parent` whose format state for `key` can differ between live
        // `nextDoc` and committed `prevDoc`. Once all such items have been passed (or pruned to
        // the right of `cur`), any live countable `ArraySearchMarker` has identical `key` format
        // in both docs.
        for (let pass = 0; pass < 2 && canUseMarker; pass++) {
          const isInserts = pass === 0
          const map = isInserts ? renderer.inserts : renderer.deletes
          for (const [client, attrRanges] of map.clients) {
            const ranges = attrRanges.getIds()
            totalRanges += ranges.length
            if (totalRanges > 64) {
              canUseMarker = false
              break
            }
            const structs = nextStore.clients.get(client)
            if (structs === undefined || structs.length === 0) continue
            const firstClock = structs[0]._clock
            const last = structs[structs.length - 1]
            const lastEnd = last._clock + last.length
            for (let ri = 0; ri < ranges.length && canUseMarker; ri++) {
              const r = ranges[ri]
              const startC = r.clock > firstClock ? r.clock : firstClock
              const endC = r.clock + r.len < lastEnd ? r.clock + r.len : lastEnd
              if (startC >= endC) continue
              let idx = findIndexSS(structs, startC)
              while (idx < structs.length) {
                const s = structs[idx++]
                if (s._clock >= endC) break
                if (++visitedStructs > 256) {
                  canUseMarker = false
                  break
                }
                if (s.isItem === true && s !== item) {
                  const si = /** @type {Item} */ (s)
                  if (si.parent === parent) {
                    const sc = si._content
                    if (typeof sc !== 'string') {
                      if (isInserts) {
                        if ((si.info & 4) === 0 && sc instanceof ContentFormat && sc.key === key) {
                          if (diffSet === null) diffSet = new Set()
                          diffSet.add(si)
                        }
                      } else if ((si.info & 4) !== 0 && ((sc instanceof ContentFormat && sc.key === key) || sc instanceof ContentDeleted)) {
                        if (diffSet === null) diffSet = new Set()
                        diffSet.add(si)
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (canUseMarker && diffSet !== null && diffSet.size > 0) {
          // Prune any diff items strictly to the right of `cur` (the 16 already-passed items plus
          // up to 64 items right of `item`, e.g. a matching format closer).
          let r = cur.right
          for (let steps = 0; r !== null && steps < 80 && diffSet.size > 0; steps++, r = r.right) {
            diffSet.delete(r)
          }
        }
      }
    }
    const cc = cur._content
    if (
      typeof cc !== 'string' &&
      cc instanceof ContentFormat &&
      cc.key === key &&
      !renderer.inserts.has(cur._client, cur._clock) &&
      (!cur.deleted || renderer.deletes.has(cur._client, cur._clock))
    ) {
      return cc.value
    } else if (cur.deleted && typeof cc !== 'string' && cc instanceof ContentDeleted) {
      const client = cur._client
      const prevClock = prevStore.getClock(client)
      if (prevClock > cur._clock && renderer.deletes.clients.has(client)) {
        const slices = renderer.deletes.slice(client, cur._clock, cur.length)
        for (let si = slices.length - 1; si >= 0; si--) {
          const s = slices[si]
          if (s.attrs == null) continue
          let clock = math.min(s.clock + s.len, prevClock) - 1
          while (clock >= s.clock) {
            const prevStruct = prevStore.getRaw(client, clock)
            if (prevStruct instanceof Item && !prevStruct.deleted) {
              const psc = prevStruct._content
              if (
                typeof psc !== 'string' &&
                psc instanceof ContentFormat &&
                psc.key === key &&
                !renderer.inserts.has(client, prevStruct._clock)
              ) {
                return psc.value
              }
            }
            clock = prevStruct._clock - 1
          }
        }
      }
    } else if (canUseMarker && (diffSet === null || diffSet.size === 0) && cur.marker && (cur.info & 6) === 2) {
      const markers = /** @type {Array<import('../ynode.js').ArraySearchMarker>} */ (sm)
      for (let mi = 0; mi < markers.length; mi++) {
        const m = markers[mi]
        if (m.p === cur) {
          return (m.formats !== null && m.formats.has(key)) ? m.formats.get(key) : null
        }
      }
    }
    if (diffSet !== null && diffSet.size > 0) {
      diffSet.delete(cur)
    }
    walked++
    cur = cur.left
  }
  return null
}

/**
 * Find the live (`nextDoc`) format value for `key` active immediately before `item`.
 *
 * @param {Item} item
 * @param {string} key
 * @return {any}
 */
const getCurrentFormatValue = (item, key) => {
  const rawParent = item.parent
  const parent = (rawParent !== null && typeof rawParent === 'object' && /** @type {import('../ynode.js').YNode} */ (rawParent)._searchMarker !== undefined)
    ? /** @type {import('../ynode.js').YNode} */ (rawParent)
    : null
  const sm = (parent !== null && !parent._updatingMarkers && (parent._flags & (64 | 128)) === 0 && parent._searchMarker !== null && parent._searchMarker.length > 0)
    ? parent._searchMarker
    : null
  let cur = item.left
  while (cur !== null) {
    if ((cur.info & 4) === 0) {
      const cc = cur._content
      if (typeof cc !== 'string' && cc instanceof ContentFormat && cc.key === key) {
        return cc.value
      }
      if (sm !== null && cur.marker && (cur.info & 2) !== 0) {
        for (let mi = 0; mi < sm.length; mi++) {
          const m = sm[mi]
          if (m.p === cur) {
            return (m.formats !== null && m.formats.has(key)) ? m.formats.get(key) : null
          }
        }
      }
    }
    cur = cur.left
  }
  return null
}

/**
 * @param {Transaction?} tr - only specify this if you want to fill the content of deleted content
 * @param {DiffRenderer} renderer
 * @param {ID} start
 * @param {ID} end
 * @param {boolean} collectAll - collect as many items as possible. Accept adding redundant changes.
 *   An accepted node insert then also collects its subtree (see {@link collectSubtree}).
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }> | null} [rehydratedTypes]
 * @param {Array<{ item: Item, inserts: IdSet, deletes: IdSet }> | null} [rejectedInsertSubtrees]
 * @param {IdSet | null} [rejectedDeletedInserts]
 * @param {IdSet | null} [ignoreFormatOpenInserts]
 * @param {IdSet | null} [rehydratedDeletes]
 */
const collectSuggestedChanges = (tr, renderer, start, end, collectAll, rehydratedTypes = null, rejectedInsertSubtrees = null, rejectedDeletedInserts = null, ignoreFormatOpenInserts = null, rehydratedDeletes = null) => {
  const inserts = createIdSet()
  const deletes = createIdSet()
  const store = renderer._nextDoc.store
  /** @type {Array<import('../ynode.js').YNode>} */
  const deletedTypesStack = []
  /**
   * make sure to collect suggestions until all formats are closed
   * @type {Set<string>}
   */
  const openedCollectedFormats = new Set()
  /**
   * Lazily cached committed (`prevDoc`) baseline format values tracked along `itemLoop`.
   * @type {Map<string, any> | null}
   */
  let baselineFormats = null
  /**
   * Lazily cached live (`nextDoc`) format values tracked along `itemLoop`.
   * @type {Map<string, any> | null}
   */
  let currentFormats = null
  /**
   * Record a committed `ContentFormat(key, val)` deleted in `nextDoc` (`renderer.deletes`),
   * updating `baselineFormats` and reconciling `openedCollectedFormats` against live `nextDoc`
   * formatting (`currentFormats`): closes `key` if live `nextDoc` now matches `val`, or opens
   * `key` if deleting this committed marker introduced a format divergence with no opener item.
   *
   * @param {string} key
   * @param {any} val
   * @param {Item} curItem
   */
  const recordCommittedFormatDelete = (key, val, curItem) => {
    if (baselineFormats === null) {
      baselineFormats = new Map()
    }
    baselineFormats.set(key, val)
    if (currentFormats === null) {
      currentFormats = new Map()
    }
    let currVal
    if (currentFormats.has(key)) {
      currVal = currentFormats.get(key)
    } else {
      currVal = getCurrentFormatValue(curItem, key)
      currentFormats.set(key, currVal)
    }
    if (equalFormats(currVal, val)) {
      openedCollectedFormats.delete(key)
    } else {
      openedCollectedFormats.add(key)
    }
  }
  /**
   * @type {Item?}
   */
  let item = store.getItem(start)
  const endItem = start === end ? item : (end == null ? null : store.getItem(end))

  // walk to the left and find first un-attributed change that is rendered
  while (item.left != null) {
    item = item.left
    const ic = item._content
    if (!item.deleted && typeof ic !== 'string' && ic instanceof ContentFormat && ic.value == null) {
      // Stop on a live ContentFormat(..., null) only when it is unattributed or restores a `null`
      // committed baseline (i.e. a closing marker). An attributed `null` marker inside a non-null
      // committed format (e.g. plain insert or unformat inside bold text) is an opener.
      if (
        !renderer.inserts.has(item._client, item._clock) ||
        equalFormats(getBaselineFormatValue(renderer, item, ic.key), null)
      ) {
        item = item.right
        break
      }
    }
    if (!item.deleted) {
      const singleIns = getSingleIdMapAttrs(renderer.inserts, item._client, item._clock, item.length, ATTR_STRADDLE)
      if (singleIns === null) {
        item = item.right
        break
      }
      if (singleIns === ATTR_STRADDLE) {
        const slice = renderer.inserts.slice(item._client, item._clock, item.length)
        if (slice.some(s => s.attrs === null)) {
          for (let i = slice.length - 1; i >= 0; i--) {
            const s = slice[i]
            if (s.attrs == null) break
            inserts.add(item._client, s.clock, s.len)
            if (typeof ic !== 'string' && ic instanceof ContentType) {
              if (collectAll) {
                collectSubtree(ic.type, inserts, deletes)
              } else if (rejectedInsertSubtrees !== null) {
                const subInserts = createIdSet()
                const subDeletes = createIdSet()
                collectSubtree(ic.type, subInserts, subDeletes)
                rejectedInsertSubtrees.push({ item, inserts: subInserts, deletes: subDeletes })
              }
            }
          }
          item = item.right
          break
        }
      }
    }
  }
  let foundEndItem = false
  while (item != null) {
    const itemClient = item._client
    const nextRight = item.right
    const ic = item._content
    foundEndItem ||= item === endItem
    if (item.deleted) {
      if (
        typeof ic !== 'string' &&
        ic instanceof ContentFormat &&
        !renderer.inserts.has(itemClient, item._clock) &&
        renderer.deletes.has(itemClient, item._clock)
      ) {
        recordCommittedFormatDelete(ic.key, ic.value, item)
      } else if (typeof ic !== 'string' && ic instanceof ContentDeleted) {
        const prevStore = renderer._prevDocStore
        const prevClock = prevStore.getClock(itemClient)
        if (prevClock > item._clock && renderer.deletes.clients.has(itemClient)) {
          const slices = renderer.deletes.slice(itemClient, item._clock, item.length)
          for (let si = 0; si < slices.length; si++) {
            const s = slices[si]
            if (s.attrs == null) continue
            const endClock = math.min(s.clock + s.len, prevClock)
            let clock = s.clock
            while (clock < endClock) {
              const prevStruct = prevStore.getRaw(itemClient, clock)
              if (prevStruct instanceof Item && !prevStruct.deleted) {
                const psc = prevStruct._content
                if (
                  typeof psc !== 'string' &&
                  psc instanceof ContentFormat &&
                  !renderer.inserts.has(itemClient, prevStruct._clock)
                ) {
                  recordCommittedFormatDelete(psc.key, psc.value, item)
                }
              }
              clock = prevStruct._clock + prevStruct.length
            }
          }
        }
      }
      if (tr != null && !collectAll) {
        processDeletedItemForReject(tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes)
      } else {
        const singleDel = getSingleIdMapAttrs(renderer.deletes, itemClient, item._clock, item.length, ATTR_STRADDLE)
        if (singleDel !== ATTR_STRADDLE) {
          if (singleDel !== null || collectAll) {
            deletes.add(itemClient, item._clock, item.length)
            if (collectAll) {
              // in case item has been added and deleted this might be necessary. the forked document
              // will automatically filter this if it doesn't have it already.
              inserts.add(itemClient, item._clock, item.length)
            }
          }
          if (tr != null) {
            if (singleDel !== null) {
              rehydrateDeletedSlice(tr, renderer, itemClient, item._clock, item.length, deletedTypesStack, rehydratedTypes, rehydratedDeletes)
            } else {
              getItemCleanStartRaw(tr, itemClient, item._clock)
            }
          }
        } else {
          const slice = renderer.deletes.slice(itemClient, item._clock, item.length)
          // item probably gc'd content. Need to split item and fill with content again
          for (let i = slice.length - 1; i >= 0; i--) {
            const s = slice[i]
            if (s.attrs != null || collectAll) {
              deletes.add(itemClient, s.clock, s.len)
              if (collectAll) {
                // in case item has been added and deleted this might be necessary. the forked document
                // will automatically filter this if it doesn't have it already.
                inserts.add(itemClient, s.clock, s.len)
              }
            }
            if (tr != null) {
              if (s.attrs != null) {
                rehydrateDeletedSlice(tr, renderer, itemClient, s.clock, s.len, deletedTypesStack, rehydratedTypes, rehydratedDeletes)
              } else {
                getItemCleanStartRaw(tr, itemClient, s.clock)
              }
            }
          }
        }
        if (collectAll && typeof ic !== 'string' && ic instanceof ContentType) {
          collectSubtree(ic.type, inserts, deletes)
        }
      }
    } else {
      const singleIns = getSingleIdMapAttrs(renderer.inserts, itemClient, item._clock, item.length, ATTR_STRADDLE)
      if (typeof ic !== 'string' && ic instanceof ContentFormat) {
        const { key, value } = ic
        if (singleIns !== null) {
          if (baselineFormats === null) {
            baselineFormats = new Map()
          }
          let baseVal
          if (baselineFormats.has(key)) {
            baseVal = baselineFormats.get(key)
          } else {
            baseVal = getBaselineFormatValue(renderer, item, key)
            baselineFormats.set(key, baseVal)
          }
          if (currentFormats === null) {
            currentFormats = new Map()
          }
          currentFormats.set(key, value)
          if (equalFormats(value, baseVal)) {
            openedCollectedFormats.delete(key)
          } else if (ignoreFormatOpenInserts === null || !ignoreFormatOpenInserts.has(itemClient, item._clock)) {
            openedCollectedFormats.add(key)
          }
        } else {
          if (baselineFormats !== null) {
            baselineFormats.set(key, value)
          }
          if (currentFormats !== null) {
            currentFormats.set(key, value)
          }
          openedCollectedFormats.delete(key)
        }
      }
      let stop = false
      if (singleIns === null) {
        if (foundEndItem && openedCollectedFormats.size === 0) {
          stop = true
        }
      } else if (singleIns !== ATTR_STRADDLE) {
        inserts.add(itemClient, item._clock, item.length)
        if (typeof ic !== 'string' && ic instanceof ContentType) {
          if (collectAll) {
            collectSubtree(ic.type, inserts, deletes)
          } else if (rejectedInsertSubtrees !== null) {
            const subInserts = createIdSet()
            const subDeletes = createIdSet()
            collectSubtree(ic.type, subInserts, subDeletes)
            rejectedInsertSubtrees.push({ item, inserts: subInserts, deletes: subDeletes })
          }
        }
      } else {
        const slice = renderer.inserts.slice(itemClient, item._clock, item.length)
        for (let i = 0; i < slice.length; i++) {
          const s = slice[i]
          if (s.attrs != null) {
            inserts.add(itemClient, s.clock, s.len)
            if (typeof ic !== 'string' && ic instanceof ContentType) {
              if (collectAll) {
                collectSubtree(ic.type, inserts, deletes)
              } else if (rejectedInsertSubtrees !== null) {
                const subInserts = createIdSet()
                const subDeletes = createIdSet()
                collectSubtree(ic.type, subInserts, subDeletes)
                rejectedInsertSubtrees.push({ item, inserts: subInserts, deletes: subDeletes })
              }
            }
          } else if (foundEndItem && openedCollectedFormats.size === 0) {
            stop = true
            break
          }
        }
      }
      if (stop) break
    }
    item = nextRight
  }
  if (tr != null && deletedTypesStack.length > 0) {
    collectDeletedSubtree(tr, renderer, deletedTypesStack, inserts, deletes, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes)
  }
  return { inserts, deletes }
}

/**
 * Sweep `GC` structs in `nextDoc` whose IDs belong to `renderer.inserts` (unreachable from
 * `YNode._start`/`_map` once `ContentType.gc` collects deleted draft descendants under `gc: true`)
 * whenever they lie before `maxShippedEnd` or contiguously extend `prevDoc`'s prefix, preventing
 * permanent `prevDoc.store.skips` gaps and leaked `renderer.inserts`/`attributed` entries without
 * ever creating a `Skip` over pending live suggestions.
 *
 * @param {DiffRenderer} renderer
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 */
const collectGcInsertsForPrevDoc = (renderer, inserts, deletes) => {
  const nextStore = renderer._nextDoc.store
  const prevStore = renderer._prevDocStore
  renderer.inserts.clients.forEach((attrRanges, client) => {
    const structs = nextStore.clients.get(client)
    if (structs == null || structs.length === 0) return
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const storeEnd = lastStruct._clock + lastStruct.length
    let highWater = prevStore.getClock(client)
    const shippedRanges = inserts.clients.get(client)
    if (shippedRanges !== undefined) {
      const sids = shippedRanges.getIds()
      if (sids.length > 0) {
        const last = sids[sids.length - 1]
        const end = last.clock + last.len
        if (end > highWater) {
          highWater = end
        }
      }
    }
    const insRanges = attrRanges.getIds()
    for (let ri = 0; ri < insRanges.length; ri++) {
      const r = insRanges[ri]
      const rStart = r.clock < firstClock ? firstClock : r.clock
      const rEnd = r.clock + r.len > storeEnd ? storeEnd : r.clock + r.len
      if (rStart >= rEnd) continue
      if (rStart > highWater) break
      let si = findIndexSS(structs, rStart)
      for (; si < structs.length; si++) {
        const s = structs[si]
        const sStart = s._clock
        if (sStart >= rEnd || sStart > highWater) break
        if (s instanceof GC) {
          const segStart = sStart < rStart ? rStart : sStart
          const sEnd = sStart + s.length
          const segEnd = sEnd > rEnd ? rEnd : sEnd
          const segLen = segEnd - segStart
          inserts.add(client, segStart, segLen)
          deletes.add(client, segStart, segLen)
          if (segEnd > highWater) {
            highWater = segEnd
          }
        }
      }
    }
  })
}

/**
 * Check whether `(client, clock)` is already integrated (non-`Skip`) in `store`.
 *
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @return {boolean}
 */
const isClockInStore = (store, client, clock) =>
  clock < store.getClock(client) && !store.skips.has(client, clock)

/**
 * Record the `renderer.inserts`-covered sub-ranges of `[client, clock, len)` into `target`.
 *
 * @param {DiffRenderer} renderer
 * @param {IdSet} target
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 */
const addAttributedInserts = (renderer, target, client, clock, len) => {
  if (renderer.inserts.clients.has(client)) {
    const rSlice = renderer.inserts.slice(client, clock, len)
    for (let ri = 0; ri < rSlice.length; ri++) {
      const rs = rSlice[ri]
      if (rs.attrs != null) {
        target.add(client, rs.clock, rs.len)
      }
    }
  }
}

/**
 * Follow a chain of `.redone` pointers starting at `(client, clock)` while clamping the covered span
 * against every hop's remaining length, returning every redone hop visited after `(client, clock)`
 * together with the final clamped length (valid uniformly across all returned hops).
 *
 * @param {StructStore} store
 * @param {number} client
 * @param {number} clock
 * @param {number} maxLen
 * @return {{ hops: Array<{ item: Item | GC | Skip, clock: number }>, len: number }}
 */
const followRedoneRange = (store, client, clock, maxLen) => {
  /** @type {Array<{ item: Item | GC | Skip, clock: number }>} */
  const hops = []
  /** @type {Item | GC | Skip} */
  let item = store.getRaw(client, clock)
  let diff = clock - item._clock
  let len = math.min(maxLen, item.length - diff)
  /** @type {ID | null} */
  let nextID = item.isItem ? /** @type {Item} */ (item).redone : null
  while (nextID !== null) {
    const nextClient = nextID.client
    const nextClock = nextID.clock + diff
    const structs = store.clients.get(nextClient)
    if (structs == null || structs.length === 0) {
      break
    }
    const lastStruct = structs[structs.length - 1]
    if (nextClock < structs[0]._clock || nextClock >= lastStruct._clock + lastStruct.length) {
      break
    }
    item = store.getRaw(nextClient, nextClock)
    diff = nextClock - item._clock
    len = math.min(len, item.length - diff)
    hops.push({ item, clock: nextClock })
    nextID = item.isItem ? /** @type {Item} */ (item).redone : null
  }
  return { hops, len }
}

/**
 * Reconcile deleted items in `deletes` that already carry a `.redone` chain before `UndoManager.undo()`
 * runs during `DiffRenderer.rejectChanges()`:
 * - Removes EVERY visited hop along the `.redone` chain from `inserts` (so `UndoManager.undo()`
 *   never follows an intermediate hop's `.redone` pointer to delete a live terminal target).
 * - Records every deleted hop (intermediate or terminal, including `GC` hops and deleted
 *   `ContentType` subtrees) into `rejectedDeletedInserts` (for `renderer.inserts`-covered ranges)
 *   and `rejectedRedoneDeletes` (for `deletes`), so even when an unattributed live separator blocks
 *   `collectSuggestedChanges` from reaching them, `prevDoc` receives every dependency and deletion
 *   cleanly without wedging `pendingStructs` or leaking attributions.
 * - If the terminal `.redone` target is LIVE, records its `renderer.inserts`-covered range in
 *   `keptRedoneInserts`.
 * - If the terminal `.redone` target is DELETED (`target.redone === null`), adds it to `deletes`
 *   and rehydrates any GC'd `ContentDeleted` slice from `prevDocStore` so `um.undo()` restores the
 *   content cleanly without double-cloning.
 *
 * @param {Transaction} tr
 * @param {DiffRenderer} renderer
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }>} rehydratedTypes
 * @param {IdSet} keptRedoneInserts
 * @param {IdSet} rejectedDeletedInserts
 * @param {IdSet} rejectedRedoneDeletes
 * @param {IdSet | null} [rehydratedDeletes]
 */
const resolveRedoneDeletesForReject = (tr, renderer, inserts, deletes, rehydratedTypes, keptRedoneInserts, rejectedDeletedInserts, rejectedRedoneDeletes, rehydratedDeletes = null) => {
  const store = tr.doc.store
  const prevStore = renderer._prevDocStore
  /** @type {Set<import('../ynode.js').YNode>} */
  const collectedDeletedTypes = new Set()

  /**
   * @param {Item | GC | Skip} hopItem
   * @param {number} hClient
   * @param {number} hClock
   * @param {number} len
   */
  const recordDeletedHop = (hopItem, hClient, hClock, len) => {
    inserts.delete(hClient, hClock, len)
    rejectedRedoneDeletes.add(hClient, hClock, len)
    addAttributedInserts(renderer, rejectedDeletedInserts, hClient, hClock, len)
    if (hopItem instanceof Item && typeof hopItem._content !== 'string' && hopItem._content instanceof ContentType) {
      const subType = hopItem._content.type
      if (!collectedDeletedTypes.has(subType)) {
        collectedDeletedTypes.add(subType)
        const subIns = createIdSet()
        const subDel = createIdSet()
        collectSubtree(subType, subIns, subDel)
        insertIntoIdSet(rejectedRedoneDeletes, subDel)
        subIns.forEach((r, c) => {
          addAttributedInserts(renderer, rejectedDeletedInserts, c, r.clock, r.len)
        })
      }
    }
  }

  /** @type {IdSet} */
  let toInspect = deletes
  while (!toInspect.isEmpty()) {
    const extraDeletes = createIdSet()
    /**
     * @type {Array<{
     *   tClient: number,
     *   tClock: number,
     *   len: number,
     *   origClient: number,
     *   origClock: number,
     *   intermediateTypes: Array<import('../ynode.js').YNode>,
     *   prevDocHopIds: Array<{ client: number, clock: number }>,
     *   hasContentDeletedHop: boolean
     * }>}
     */
    const targetsToRehydrate = []
    /** @type {Array<import('../ynode.js').YNode>} */
    const prevDocHopTypes = []
    iterateStructsByIdSet(tr, toInspect, struct => {
      if (!(struct instanceof Item) || struct.redone === null) {
        return
      }
      const origClient = struct._client
      const origClock = struct._clock
      const origLen = struct.length
      let offset = 0
      while (offset < origLen) {
        const { hops, len } = followRedoneRange(store, origClient, origClock + offset, origLen - offset)
        if (hops.length === 0) {
          offset += len
          continue
        }
        /** @type {Array<import('../ynode.js').YNode>} */
        const intermediateTypes = []
        /** @type {Array<{ client: number, clock: number }>} */
        const prevDocHopIds = []
        let hasContentDeletedHop = false
        for (let hi = 0; hi < hops.length - 1; hi++) {
          const hop = hops[hi]
          const hItem = hop.item
          recordDeletedHop(hItem, hItem._client, hop.clock, len)
          if (!renderer.inserts.has(hItem._client, hop.clock) && isClockInStore(prevStore, hItem._client, hop.clock)) {
            prevDocHopIds.push({ client: hItem._client, clock: hop.clock })
          }
          if (hItem instanceof Item) {
            const hc = hItem._content
            if (typeof hc !== 'string') {
              if (hc instanceof ContentDeleted) {
                hasContentDeletedHop = true
              } else if (hc instanceof ContentType) {
                intermediateTypes.push(hc.type)
                if (!renderer.inserts.has(hItem._client, hItem._clock)) {
                  prevDocHopTypes.push(hc.type)
                }
              }
            }
          }
        }
        const lastHop = hops[hops.length - 1]
        const target = lastHop.item
        const tClient = target._client
        const tClock = lastHop.clock
        if (target instanceof Item) {
          if (!target.deleted) {
            if (inserts.intersects(tClient, tClock, len)) {
              inserts.delete(tClient, tClock, len)
            }
            addAttributedInserts(renderer, keptRedoneInserts, tClient, tClock, len)
          } else {
            recordDeletedHop(target, tClient, tClock, len)
            if (!deletes.covers(tClient, tClock, len)) {
              extraDeletes.add(tClient, tClock, len)
              targetsToRehydrate.push({
                tClient,
                tClock,
                len,
                origClient,
                origClock: origClock + offset,
                intermediateTypes,
                prevDocHopIds,
                hasContentDeletedHop
              })
            }
          }
        } else if (target instanceof GC) {
          recordDeletedHop(target, tClient, tClock, len)
        }
        offset += len
      }
    })
    const stripDeletes = createIdSet()
    const stripInserts = createIdSet()
    /** @type {Set<import('../ynode.js').YNode>} */
    const strippedTypes = new Set()
    for (let i = 0; i < targetsToRehydrate.length; i++) {
      const { tClient, tClock, len, origClient, origClock, intermediateTypes, prevDocHopIds, hasContentDeletedHop } = targetsToRehydrate[i]
      let off = 0
      while (off < len) {
        const splicedTarget = getItemCleanStartRaw(tr, tClient, tClock + off)
        const segLen = math.min(len - off, splicedTarget.length)
        const origStruct = store.getRaw(origClient, origClock + off)
        const stc = splicedTarget._content
        if (typeof stc === 'string' || !(stc instanceof ContentDeleted)) {
          if (
            typeof stc !== 'string' &&
            stc instanceof ContentType &&
            ((origStruct instanceof Item && typeof origStruct._content !== 'string' && origStruct._content instanceof ContentDeleted) || (hasContentDeletedHop && renderer.inserts.has(splicedTarget._client, splicedTarget._clock)))
          ) {
            /** @type {Item | null} */
            let prevItem = null
            for (let hi = prevDocHopIds.length - 1; hi >= 0; hi--) {
              const hid = prevDocHopIds[hi]
              if (isClockInStore(prevStore, hid.client, hid.clock + off)) {
                const cand = prevStore.getRaw(hid.client, hid.clock + off)
                if (cand instanceof Item && typeof cand._content !== 'string' && cand._content instanceof ContentType) {
                  prevItem = cand
                  break
                }
              }
            }
            if (prevItem === null && isClockInStore(prevStore, origClient, origClock + off)) {
              const cand = prevStore.getRaw(origClient, origClock + off)
              if (cand instanceof Item && typeof cand._content !== 'string' && cand._content instanceof ContentType) {
                prevItem = cand
              }
            }
            if (prevItem !== null && typeof prevItem._content !== 'string' && prevItem._content instanceof ContentType) {
              rehydratedTypes.push({ item: splicedTarget, prevType: prevItem._content.type })
              collectSubtree(stc.type, stripInserts, stripDeletes)
              strippedTypes.add(stc.type)
              if (origStruct instanceof Item && typeof origStruct._content !== 'string' && origStruct._content instanceof ContentType) {
                collectSubtree(origStruct._content.type, stripInserts, stripDeletes)
              }
              for (let ti = 0; ti < intermediateTypes.length; ti++) {
                collectSubtree(intermediateTypes[ti], stripInserts, stripDeletes)
                strippedTypes.add(intermediateTypes[ti])
              }
            }
          } else if (typeof stc !== 'string' && stc instanceof ContentType && !renderer.inserts.has(splicedTarget._client, splicedTarget._clock)) {
            prevDocHopTypes.push(stc.type)
          }
          off += segLen
          continue
        }
        const hasTargetInPrev = !renderer.inserts.has(tClient, tClock + off)
        let srcClient = origClient
        let srcClock = origClock + off
        /** @type {import('../structs/Item.js').AbstractContent | string | null} */
        let content = null
        let usedTargetSrc = false
        if (hasTargetInPrev) {
          content = getItemContent(prevStore, tClient, tClock + off, segLen)
          if (content !== null) {
            srcClient = tClient
            srcClock = tClock + off
            usedTargetSrc = true
          }
        }
        if (content === null) {
          for (let hi = prevDocHopIds.length - 1; hi >= 0; hi--) {
            const hid = prevDocHopIds[hi]
            const cand = getItemContent(prevStore, hid.client, hid.clock + off, segLen)
            if (cand !== null) {
              srcClient = hid.client
              srcClock = hid.clock + off
              content = cand
              break
            }
          }
        }
        if (content === null) {
          srcClient = origClient
          srcClock = origClock + off
          content = getItemContent(prevStore, srcClient, srcClock, segLen)
        }
        if (content === null) {
          break
        }
        const clen = typeof content === 'string' ? content.length : content.getLength()
        if (clen <= 0) {
          break
        }
        if (clen < splicedTarget.length) {
          getItemCleanStartRaw(tr, tClient, tClock + off + clen)
        }
        if (rehydratedDeletes !== null) {
          rehydratedDeletes.add(tClient, tClock + off, clen)
        }
        splicedTarget.content = content
        if (typeof content !== 'string' && content instanceof ContentType) {
          content.type._integrate(tr.doc, splicedTarget)
          if (isClockInStore(prevStore, srcClient, srcClock)) {
            const prevItem = prevStore.getRaw(srcClient, srcClock)
            if (prevItem instanceof Item && typeof prevItem._content !== 'string' && prevItem._content instanceof ContentType) {
              rehydratedTypes.push({ item: splicedTarget, prevType: prevItem._content.type })
              if (!usedTargetSrc) {
                if (origStruct instanceof Item && typeof origStruct._content !== 'string' && origStruct._content instanceof ContentType) {
                  collectSubtree(origStruct._content.type, stripInserts, stripDeletes)
                }
                for (let ti = 0; ti < intermediateTypes.length; ti++) {
                  collectSubtree(intermediateTypes[ti], stripInserts, stripDeletes)
                  strippedTypes.add(intermediateTypes[ti])
                }
              }
            }
          }
        }
        if (typeof content === 'string' || content.isCountable()) {
          splicedTarget.info |= binary.BIT2
        } else {
          splicedTarget.info &= ~binary.BIT2
        }
        off += clen
      }
    }
    const discoveredDeletes = createIdSet()
    if (prevDocHopTypes.length > 0) {
      /** @type {Array<import('../ynode.js').YNode>} */
      const unstrippedPrevTypes = []
      for (let i = 0; i < prevDocHopTypes.length; i++) {
        if (!strippedTypes.has(prevDocHopTypes[i])) {
          unstrippedPrevTypes.push(prevDocHopTypes[i])
        }
      }
      if (unstrippedPrevTypes.length > 0) {
        const prevHopDraftInserts = createIdSet()
        collectDeletedSubtree(tr, renderer, unstrippedPrevTypes, prevHopDraftInserts, discoveredDeletes, rehydratedTypes, rejectedDeletedInserts, rehydratedDeletes)
        if (!prevHopDraftInserts.isEmpty()) {
          prevHopDraftInserts.forEach((range, client) => {
            let off = 0
            while (off < range.len) {
              const { hops, len: hopLen } = followRedoneRange(store, client, range.clock + off, range.len - off)
              const lastHop = hops.length > 0 ? hops[hops.length - 1] : null
              if (lastHop !== null && lastHop.item instanceof Item && !lastHop.item.deleted && hopLen > 0) {
                const rSlices = renderer.inserts.slice(lastHop.item._client, lastHop.clock, hopLen)
                for (let ri = 0; ri < rSlices.length; ri++) {
                  const rs = rSlices[ri]
                  if (rs.attrs !== null) {
                    inserts.add(client, range.clock + off + (rs.clock - lastHop.clock), rs.len)
                  }
                }
              }
              off += hopLen > 0 ? hopLen : 1
            }
          })
        }
      }
    }
    if (!stripDeletes.isEmpty()) {
      stripDeletes.forEach((range, client) => {
        deletes.delete(client, range.clock, range.len)
        extraDeletes.delete(client, range.clock, range.len)
        discoveredDeletes.delete(client, range.clock, range.len)
      })
    }
    if (!stripInserts.isEmpty()) {
      stripInserts.forEach((range, client) => {
        deletes.delete(client, range.clock, range.len)
        extraDeletes.delete(client, range.clock, range.len)
        discoveredDeletes.delete(client, range.clock, range.len)
      })
    }
    if (!extraDeletes.isEmpty()) {
      insertIntoIdSet(deletes, extraDeletes)
    }
    toInspect = diffIdSet(discoveredDeletes, deletes)
    if (!toInspect.isEmpty()) {
      insertIntoIdSet(deletes, toInspect)
    }
  }
}

/**
 * Find the contiguous missing segment `[start, end)` of `struct` in `prevStore` that covers
 * `clock`, or `null` if `(client, clock)` is already present in `prevStore`.
 *
 * @param {StructStore} prevStore
 * @param {number} client
 * @param {Item | GC} struct
 * @param {number} clock
 * @return {{ start: number, end: number } | null}
 */
const getMissingSegmentForClock = (prevStore, client, struct, clock) => {
  const sStart = struct._clock
  const sEnd = sStart + struct.length
  const prevClock = prevStore.getClock(client)
  if (sStart >= prevClock) {
    return { start: sStart, end: sEnd }
  }
  if (clock >= prevClock) {
    return { start: prevClock, end: sEnd }
  }
  const skipSlices = prevStore.skips.slice(client, sStart, struct.length)
  for (let i = 0; i < skipSlices.length; i++) {
    const ss = skipSlices[i]
    if (ss.exists && ss.clock <= clock && clock < ss.clock + ss.len) {
      return { start: ss.clock, end: ss.clock + ss.len }
    }
  }
  return null
}

/**
 * Collect the direct wire dependency coordinates (`[client, clock]`) needed by a missing segment
 * starting at `segStart` of `struct`.
 *
 * @param {number} client
 * @param {Item | GC} struct
 * @param {number} segStart
 * @return {Array<[number, number]>}
 */
const getWireDepsForSegment = (client, struct, segStart) => {
  /** @type {Array<[number, number]>} */
  const deps = []
  if (struct instanceof Item) {
    const offset = segStart - struct._clock
    if (offset > 0) {
      deps.push([client, segStart - 1])
    } else if ((struct.info & binary.BIT8) !== 0) {
      deps.push([getItemOriginClient(struct), getItemOriginClock(struct)])
    }
    if ((struct.info & binary.BIT7) !== 0) {
      deps.push([getItemRightOriginClient(struct), getItemRightOriginClock(struct)])
    }
    if (struct.parent !== null && /** @type {any} */ (struct.parent)._item != null) {
      const parentItem = /** @type {Item} */ (/** @type {any} */ (struct.parent)._item)
      deps.push([parentItem._client, parentItem._clock])
    }
  }
  return deps
}

/**
 * Transitively close `inserts` (and `deletes` for deleted dependencies) over every wire causal
 * dependency (`origin`, `rightOrigin`, `parent._item`, and the implicit `clock - 1` wire origin
 * when `writeStructs` encodes a partial `Item` slice with `offset > 0`) that is missing from
 * `prevDoc.store`, without ever shipping an unrelated live unaccepted pending suggestion from
 * `renderer.inserts` into `prevDoc`.
 *
 * Uses a two-phase iterative DFS over the `nextDoc` wire dependency DAG:
 * - Phase 1 (classify, read-only): a missing segment is `BLOCKED` (`2`) if it contains any live
 *   `renderer.inserts`-covered clock outside `seedInserts` or transitively depends on a `BLOCKED`
 *   segment; otherwise it is `SHIPPABLE` (`1`).
 * - Phase 2 (apply): any `BLOCKED` deleted draft in `seedInserts` is withheld from `inserts` and
 *   `deletes` (it remains tombstoned/invisible in `nextDoc` and ships cleanly when its live
 *   dependency is later decided); every unblocked struct gets its full `SHIPPABLE` deleted/GC
 *   causal closure added so `prevDoc` integrates immediately with `pendingStructs === null`.
 *
 * @param {DiffRenderer} renderer
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 */
const closeCausalDependenciesForPrevDoc = (renderer, inserts, deletes) => {
  const prevStore = renderer._prevDocStore
  const nextStore = renderer._nextDoc.store
  const seedInserts = createIdSet()
  insertIntoIdSet(seedInserts, inserts)

  /**
   * Memoized verdict per missing segment `(client, segStart)`:
   * `0` = visiting, `1` = shippable, `2` = blocked.
   * @type {Map<number, Map<number, number>>}
   */
  const depState = new Map()

  /**
   * @param {number} client
   * @param {number} segStart
   * @return {number | undefined}
   */
  const getState = (client, segStart) => depState.get(client)?.get(segStart)

  /**
   * @param {number} client
   * @param {number} segStart
   * @param {number} val
   */
  const setState = (client, segStart, val) => {
    let m = depState.get(client)
    if (m === undefined) {
      m = new Map()
      depState.set(client, m)
    }
    m.set(segStart, val)
  }

  /**
   * Look up the `Item | GC` covering `(client, clock)` in `nextStore`, or `null`.
   *
   * @param {number} client
   * @param {number} clock
   * @return {Item | GC | null}
   */
  const getNextStruct = (client, clock) => {
    const structs = nextStore.clients.get(client)
    if (structs == null || structs.length === 0) return null
    const last = structs[structs.length - 1]
    if (clock < structs[0]._clock || clock >= last._clock + last.length) return null
    const dep = /** @type {Item | GC | Skip} */ (nextStore.getRaw(client, clock))
    return dep instanceof Item || dep instanceof GC ? dep : null
  }

  /**
   * Check whether a missing prefix `[segStart, neededEnd)` of `dep` contains any live unaccepted
   * pending suggestion (`!dep.deleted`, covered by `renderer.inserts`, and not covered by
   * `seedInserts`).
   *
   * @param {number} client
   * @param {Item | GC} dep
   * @param {number} segStart
   * @param {number} neededEnd
   * @return {boolean}
   */
  const hasLiveUnaccepted = (client, dep, segStart, neededEnd) => {
    if (!(dep instanceof Item) || dep.deleted || neededEnd <= segStart) return false
    const rSlices = renderer.inserts.slice(client, segStart, neededEnd - segStart)
    for (let j = 0; j < rSlices.length; j++) {
      const rs = rSlices[j]
      if (rs.attrs !== null) {
        const seedSlices = seedInserts.slice(client, rs.clock, rs.len)
        for (let k = 0; k < seedSlices.length; k++) {
          if (!seedSlices[k].exists) {
            return true
          }
        }
      }
    }
    return false
  }

  /**
   * Phase 1: Iterative post-order DFS classification of `(rootClient, rootClock)`.
   * Pure read-only with respect to `inserts` and `deletes`.
   *
   * `depState` caches strictly the upstream-dependency shippability of `(client, segStart)`.
   * Prefix live-unaccepted checks (`hasLiveUnaccepted(..., seg.start, clock + 1)`) are always
   * evaluated against the caller's exact `clock + 1` before consulting `depState`, so a longer
   * unaccepted prefix never poisons a shorter covered prefix of the same segment.
   *
   * @param {number} rootClient
   * @param {number} rootClock
   * @return {boolean}
   */
  const canShipDep = (rootClient, rootClock) => {
    if (isClockInStore(prevStore, rootClient, rootClock)) return true
    const rootDep = getNextStruct(rootClient, rootClock)
    if (rootDep === null) return false
    const rootSeg = getMissingSegmentForClock(prevStore, rootClient, rootDep, rootClock)
    if (rootSeg === null) return true
    const rootNeededEnd = rootClock + 1 < rootSeg.end ? rootClock + 1 : rootSeg.end
    if (hasLiveUnaccepted(rootClient, rootDep, rootSeg.start, rootNeededEnd)) {
      return false
    }
    const rootCached = getState(rootClient, rootSeg.start)
    if (rootCached !== undefined) return rootCached !== 2
    setState(rootClient, rootSeg.start, 0)
    /** @type {Array<{ client: number, segStart: number, deps: Array<[number, number]>, idx: number }>} */
    const stack = [{
      client: rootClient,
      segStart: rootSeg.start,
      deps: getWireDepsForSegment(rootClient, rootDep, rootSeg.start),
      idx: 0
    }]
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      if (frame.idx >= frame.deps.length) {
        setState(frame.client, frame.segStart, 1)
        stack.pop()
        continue
      }
      const [dc, dclk] = frame.deps[frame.idx]
      if (isClockInStore(prevStore, dc, dclk)) {
        frame.idx++
        continue
      }
      const childDep = getNextStruct(dc, dclk)
      if (childDep === null) {
        setState(frame.client, frame.segStart, 2)
        stack.pop()
        continue
      }
      const childSeg = getMissingSegmentForClock(prevStore, dc, childDep, dclk)
      if (childSeg === null) {
        frame.idx++
        continue
      }
      const childNeededEnd = dclk + 1 < childSeg.end ? dclk + 1 : childSeg.end
      if (hasLiveUnaccepted(dc, childDep, childSeg.start, childNeededEnd)) {
        setState(frame.client, frame.segStart, 2)
        stack.pop()
        continue
      }
      const childState = getState(dc, childSeg.start)
      if (childState === 1 || childState === 0) {
        frame.idx++
        continue
      }
      if (childState === 2) {
        setState(frame.client, frame.segStart, 2)
        stack.pop()
        continue
      }
      setState(dc, childSeg.start, 0)
      stack.push({
        client: dc,
        segStart: childSeg.start,
        deps: getWireDepsForSegment(dc, childDep, childSeg.start),
        idx: 0
      })
    }
    return getState(rootClient, rootSeg.start) !== 2
  }

  /** @type {Map<number, Map<number, number>>} */
  const committedEnd = new Map()

  /**
   * Phase 2: Iteratively add only the needed verified-shippable prefix `[seg.start, clock + 1)`
   * of a missing dependency (and its shippable upstream wire dependencies) to `inserts` (and
   * `deletes` when deleted/GC).
   *
   * @param {number} startClient
   * @param {number} startClock
   */
  const commitShippableDep = (startClient, startClock) => {
    /** @type {Array<[number, number]>} */
    const work = [[startClient, startClock]]
    while (work.length > 0) {
      const [client, clock] = /** @type {[number, number]} */ (work.pop())
      if (isClockInStore(prevStore, client, clock)) continue
      const dep = getNextStruct(client, clock)
      if (dep === null) continue
      const seg = getMissingSegmentForClock(prevStore, client, dep, clock)
      if (seg === null) continue
      if (!canShipDep(client, clock)) continue
      const neededEnd = clock + 1 < seg.end ? clock + 1 : seg.end
      let endMap = committedEnd.get(client)
      if (endMap === undefined) {
        endMap = new Map()
        committedEnd.set(client, endMap)
      }
      const prevCommittedEnd = endMap.get(seg.start)
      const addStart = prevCommittedEnd !== undefined ? prevCommittedEnd : seg.start
      if (neededEnd > addStart) {
        endMap.set(seg.start, neededEnd)
        const slices = inserts.slice(client, addStart, neededEnd - addStart)
        for (let i = 0; i < slices.length; i++) {
          const s = slices[i]
          if (!s.exists) {
            inserts.add(client, s.clock, s.len)
            if (dep.deleted) {
              deletes.add(client, s.clock, s.len)
            }
          }
        }
      }
      if (prevCommittedEnd === undefined) {
        const nextDeps = getWireDepsForSegment(client, dep, seg.start)
        for (let i = 0; i < nextDeps.length; i++) {
          work.push(nextDeps[i])
        }
      }
    }
  }

  /**
   * Withhold missing clocks `[firstMissing, segEnd)` of a blocked `seedInserts` item from
   * `inserts` (and from `deletes` if deleted, or record in `withheldLive` if live).
   */
  const withheldLive = createIdSet()

  seedInserts.forEach((range, client) => {
    const structs = nextStore.clients.get(client)
    if (structs == null || structs.length === 0) return
    const firstClock = structs[0]._clock
    const last = structs[structs.length - 1]
    const storeEnd = last._clock + last.length
    const rStart = range.clock < firstClock ? firstClock : range.clock
    const rEnd = range.clock + range.len > storeEnd ? storeEnd : range.clock + range.len
    if (rStart >= rEnd) return
    const prevClock = prevStore.getClock(client)
    const hasPrevSkips = prevStore.skips.clients.has(client)
    if (rEnd <= prevClock && !hasPrevSkips) return
    for (let si = findIndexSS(structs, rStart); si < structs.length; si++) {
      const s = structs[si]
      const sStart = s._clock
      if (sStart >= rEnd) break
      if (!(s instanceof Item)) continue
      const segStart = sStart < rStart ? rStart : sStart
      const sEnd = sStart + s.length
      const segEnd = sEnd > rEnd ? rEnd : sEnd
      if (segStart >= segEnd) continue
      let firstMissing = segStart
      if (firstMissing < prevClock) {
        if (!hasPrevSkips) {
          firstMissing = prevClock
        } else {
          const checkEnd = segEnd < prevClock ? segEnd : prevClock
          const skipSlices = prevStore.skips.slice(client, firstMissing, checkEnd - firstMissing)
          firstMissing = checkEnd
          for (let i = 0; i < skipSlices.length; i++) {
            if (skipSlices[i].exists) {
              firstMissing = skipSlices[i].clock
              break
            }
          }
        }
      }
      if (firstMissing >= segEnd) continue
      const wireDeps = getWireDepsForSegment(client, s, firstMissing)
      let ok = true
      for (let i = 0; i < wireDeps.length; i++) {
        if (!canShipDep(wireDeps[i][0], wireDeps[i][1])) {
          ok = false
          break
        }
      }
      if (!ok) {
        if (segEnd > prevClock) {
          const delStart = firstMissing > prevClock ? firstMissing : prevClock
          const delLen = segEnd - delStart
          inserts.delete(client, delStart, delLen)
          if (s.deleted) {
            deletes.delete(client, delStart, delLen)
          } else {
            withheldLive.add(client, delStart, delLen)
          }
        }
        if (hasPrevSkips && firstMissing < prevClock) {
          const checkEnd = segEnd < prevClock ? segEnd : prevClock
          const skipSlices = prevStore.skips.slice(client, firstMissing, checkEnd - firstMissing)
          for (let i = 0; i < skipSlices.length; i++) {
            const ss = skipSlices[i]
            if (ss.exists) {
              inserts.delete(client, ss.clock, ss.len)
              if (s.deleted) {
                deletes.delete(client, ss.clock, ss.len)
              } else {
                withheldLive.add(client, ss.clock, ss.len)
              }
            }
          }
        }
        continue
      }
      for (let i = 0; i < wireDeps.length; i++) {
        commitShippableDep(wireDeps[i][0], wireDeps[i][1])
      }
    }
  })

  // If any live restored item in `seedInserts` was withheld because its wire dependency reached
  // an unrelated live unaccepted suggestion, also strip the corresponding `.redone` source deletes
  // (and any `prevDoc` ContentType subtree deletes) for clocks ALREADY present in `prevStore`, so
  // `prevDoc` never deletes live committed items whose replacement was withheld while preserving
  // any unblocked `nextDoc`-only deleted intermediate hops that other shipped items still depend on.
  if (!withheldLive.isEmpty()) {
    const origDeletes = createIdSet()
    insertIntoIdSet(origDeletes, deletes)
    /** @type {Array<import('../ynode.js').YNode>} */
    const withheldSubtrees = []
    origDeletes.forEach((range, client) => {
      const prevClock = prevStore.getClock(client)
      if (prevClock === 0) return
      const hasPrevSkips = prevStore.skips.clients.has(client)
      const structs = nextStore.clients.get(client)
      if (structs == null || structs.length === 0) return
      const firstClock = structs[0]._clock
      const last = structs[structs.length - 1]
      const storeEnd = last._clock + last.length
      const rStart = range.clock < firstClock ? firstClock : range.clock
      const maxEnd = storeEnd < prevClock ? storeEnd : prevClock
      const rEnd = range.clock + range.len > maxEnd ? maxEnd : range.clock + range.len
      if (rStart >= rEnd) return
      for (let si = findIndexSS(structs, rStart); si < structs.length; si++) {
        const s = structs[si]
        const sStart = s._clock
        if (sStart >= rEnd) break
        if (!(s instanceof Item) || !s.deleted || s.redone === null) continue
        const segStart = sStart < rStart ? rStart : sStart
        const sEnd = sStart + s.length
        const segEnd = sEnd > rEnd ? rEnd : sEnd
        const segLen = segEnd - segStart
        let off = 0
        while (off < segLen) {
          const { hops, len: hopLen } = followRedoneRange(nextStore, client, segStart + off, segLen - off)
          const lastHop = hops.length > 0 ? hops[hops.length - 1] : null
          if (lastHop !== null && lastHop.item instanceof Item && !lastHop.item.deleted && hopLen > 0) {
            const wSlices = withheldLive.slice(lastHop.item._client, lastHop.clock, hopLen)
            for (let wi = 0; wi < wSlices.length; wi++) {
              const ws = wSlices[wi]
              if (!ws.exists) continue
              const origStart = segStart + off + (ws.clock - lastHop.clock)
              const origLen = ws.len
              if (!hasPrevSkips) {
                deletes.delete(client, origStart, origLen)
                const prevItem = prevStore.getRaw(client, origStart)
                if (prevItem instanceof Item && typeof prevItem._content !== 'string' && prevItem._content instanceof ContentType) {
                  withheldSubtrees.push(prevItem._content.type)
                }
              } else {
                const skipSlices = prevStore.skips.slice(client, origStart, origLen)
                for (let pi = 0; pi < skipSlices.length; pi++) {
                  const ps = skipSlices[pi]
                  if (!ps.exists) {
                    deletes.delete(client, ps.clock, ps.len)
                    const prevItem = prevStore.getRaw(client, ps.clock)
                    if (prevItem instanceof Item && typeof prevItem._content !== 'string' && prevItem._content instanceof ContentType) {
                      withheldSubtrees.push(prevItem._content.type)
                    }
                  }
                }
              }
            }
          }
          off += hopLen > 0 ? hopLen : 1
        }
      }
    })
    if (withheldSubtrees.length > 0) {
      const subIns = createIdSet()
      const subDel = createIdSet()
      for (let i = 0; i < withheldSubtrees.length; i++) {
        collectSubtree(withheldSubtrees[i], subIns, subDel)
      }
      subIns.forEach((r, c) => {
        deletes.delete(c, r.clock, r.len)
      })
    }
  }
}

/**
 * @param {IdMap<any>|undefined} attrs
 * @param {IdSet} slice
 *
 */
const extractAttributions = (attrs, slice) => attrs == null ? createIdMapFromIdSet(slice, []) : mergeIdMaps([intersectMaps(attrs, slice), createIdMapFromIdSet(slice, [])])

/**
 * Encode only the structs and deletes present in `nextDoc` that are missing from `prevDoc`.
 * Falls back to full `encodeStateAsUpdate(nextDoc)` when either store has `Skip`s, pending
 * structs/deletes, or non-zero initial client clocks.
 *
 * @param {Doc} nextDoc
 * @param {Doc} prevDoc
 * @param {IdSet | null} [knownPendingDeletes]
 * @return {Uint8Array<ArrayBuffer>}
 */
const encodeDiffUpdateFromNextToPrev = (nextDoc, prevDoc, knownPendingDeletes = null) => {
  const nextStore = nextDoc.store
  const prevStore = prevDoc.store
  if (
    nextStore.pendingStructs !== null ||
    nextStore.pendingDs !== null ||
    prevStore.pendingStructs !== null ||
    prevStore.pendingDs !== null ||
    nextStore.skips.clients.size > 0 ||
    prevStore.skips.clients.size > 0
  ) {
    return encodeStateAsUpdate(nextDoc)
  }
  /** @type {Map<number, number>} */
  const targetSV = new Map()
  for (const [client, prevStructs] of prevStore.clients) {
    if (prevStructs.length === 0) continue
    if (prevStructs[0]._clock !== 0) {
      return encodeStateAsUpdate(nextDoc)
    }
    const last = prevStructs[prevStructs.length - 1]
    targetSV.set(client, last._clock + last.length)
  }
  const encoder = new UpdateEncoderV1()
  writeClientsStructs(encoder, nextStore, targetSV)
  const deleteDiff = knownPendingDeletes !== null
    ? knownPendingDeletes
    : diffDeleteSetsFromStores(nextStore, prevStore)
  if (deleteDiff.clients.size === 0) {
    encoding.writeVarUint(encoder.restEncoder, 0)
  } else {
    writeIdSet(encoder, deleteDiff)
  }
  return encoder.toUint8Array()
}

/**
 * Internal non-null transaction origins used by {@link DiffRenderer} accept/reject operations so
 * they never masquerade as default `null`-origin local edits (which would pollute user
 * `UndoManager`s on `prevDoc` / `nextDoc` and wipe their `redoStack`s), while remaining distinct
 * from the renderer instance (`this`) so `_prevUpdateListener` still mirrors `prevDoc` updates
 * (including `rejectAllChanges()` and unblocked `pendingStructs`) back into `nextDoc`.
 */
const diffRendererAcceptOrigin = Symbol('yjs-diffrenderer-accept')
const diffRendererRejectOrigin = Symbol('yjs-diffrenderer-reject')

/**
 * @implements AbstractRenderer
 *
 * @extends {ObservableV2<{change:(idset:IdSet,origin:any,local:boolean)=>void}>}
 */
export class DiffRenderer extends ObservableV2 {
  /**
   * @param {Doc} prevDoc
   * @param {Doc} nextDoc
   * @param {Object} [options] - options for the renderer
   * @param {ContentMap?} [options.attributions] - the attributions to apply to the diff
   */
  constructor (prevDoc, nextDoc, { attributions = null } = {}) {
    super()
    /** @type {IdSet | null} */
    let prevDocDeletes = null
    const getPrevDocDeletes = () => prevDocDeletes ?? (prevDocDeletes = createDeleteSetFromStructStore(prevDoc.store))
    const insertDiff = diffInsertSetsFromStores(nextDoc.store, prevDoc.store)
    const deleteDiff = diffDeleteSetsFromStores(nextDoc.store, prevDoc.store)
    const pureDeleteDiff = diffIdSet(deleteDiff, insertDiff)
    this.inserts = extractAttributions(attributions?.inserts, insertDiff)
    this.deletes = extractAttributions(attributions?.deletes, pureDeleteDiff)
    /**
     * Raw coverage of `inserts` ∪ `deletes`, maintained alongside them. Over-approximates the
     * actually-rendered set (e.g. it keeps suggested-inserts that were deleted later) —
     * `readContent` remains authoritative. See {@link AbstractRenderer#attributed}.
     * @type {IdSet}
     */
    this.attributed = mergeIdSets([insertDiff, pureDeleteDiff])
    /**
     * Exact superset of deletes present in `nextDoc` that have not yet been observed in `prevDoc`
     * (including deletions of suggested inserts that `this.deletes` omits). Maintained in O(|tx|)
     * across `_nextBOH`/`_prevBOH` so `acceptAllChanges`/`rejectAllChanges` avoid scanning the
     * entire `StructStore` when `!this._destroyed`.
     * @type {IdSet}
     */
    this._pendingNextDeletes = createIdSet()
    insertIntoIdSet(this._pendingNextDeletes, deleteDiff)
    /** @type {IdSet | null} */
    this._mirroringPrevDeletes = null
    this._mirroringFromPrev = false
    this._suppressRedundantEcho = false
    this._destroyed = false
    this._prevDoc = prevDoc
    this._prevDocStore = prevDoc.store
    this._nextDoc = nextDoc
    // update before observer calls fired
    this._nextBOH = nextDoc.on('beforeObserverCalls', tr => {
      // update inserts
      if (tr.insertSet.clients.size > 0) {
        const diffInserts = diffIdSetWithStructStoreInserts(tr.insertSet, prevDoc.store)
        if (diffInserts.clients.size > 0) {
          insertIntoIdMap(this.inserts, extractAttributions(attributions?.inserts, diffInserts))
          insertIntoIdSet(this.attributed, diffInserts)
        }
      }
      // update deletes
      if (tr.deleteSet.clients.size > 0) {
        const unmirroredDeletes = diffIdSet(tr.deleteSet, getPrevDocDeletes())
        if (unmirroredDeletes.clients.size > 0) {
          if (this._mirroringFromPrev && tr.origin === this) {
            // Even during a prevDoc -> nextDoc mirror, unblocked `nextDoc.store.pendingDs` or
            // `beforeTransaction` listeners can delete items in `nextDoc` that are still live in
            // `prevDoc`; record any delete not originating from the mirrored `prevTr._deleteSet`.
            const mirrored = this._mirroringPrevDeletes
            if (mirrored === null || mirrored.clients.size === 0) {
              insertIntoIdSet(this._pendingNextDeletes, unmirroredDeletes)
            } else {
              const extra = diffIdSet(unmirroredDeletes, mirrored)
              if (extra.clients.size > 0) {
                insertIntoIdSet(this._pendingNextDeletes, extra)
              }
            }
          } else {
            insertIntoIdSet(this._pendingNextDeletes, unmirroredDeletes)
          }
          const diffDeletes = diffIdSet(unmirroredDeletes, this.inserts)
          if (diffDeletes.clients.size > 0) {
            insertIntoIdMap(this.deletes, extractAttributions(attributions?.deletes, diffDeletes))
            insertIntoIdSet(this.attributed, diffDeletes)
          }
        }
      }
      // @todo fire update ranges on `diffInserts` and `diffDeletes`
    })
    this._prevBOH = prevDoc.on('beforeObserverCalls', tr => {
      const changeObs = this._observers.size > 0 ? this._observers.get('change') : undefined
      const hasChangeListeners = this.emit !== ObservableV2.prototype.emit || (changeObs !== undefined && changeObs.size > 0)
      const trDel = tr._deleteSet
      const delClients = trDel !== null ? trDel.clients.size : 0
      const trIns = tr._insertSet
      if (delClients === 0 && trIns === null) {
        const insClient = tr._insClient
        const insLen = tr._insLen
        if (insClient !== -1 && insLen > 0) {
          const insClock = tr._insClock
          this.inserts.delete(insClient, insClock, insLen)
          this.attributed.delete(insClient, insClock, insLen)
          if (this.deletes.clients.has(insClient) && this.deletes.coveredLength(insClient, insClock, insLen) > 0) {
            const delSlices = this.deletes.slice(insClient, insClock, insLen)
            for (let i = 0; i < delSlices.length; i++) {
              const s = delSlices[i]
              if (s.attrs !== null) {
                this.attributed.add(insClient, s.clock, s.len)
              }
            }
          }
          if (hasChangeListeners) {
            const changed = createIdSet()
            changed.add(insClient, insClock, insLen)
            this.emit('change', [changed, tr.origin, tr.local])
          }
        } else if (hasChangeListeners) {
          this.emit('change', [createIdSet(), tr.origin, tr.local])
        }
        return
      }
      if (delClients > 0) {
        const ds = /** @type {IdSet} */ (trDel)
        if (prevDocDeletes !== null) {
          insertIntoIdSet(prevDocDeletes, ds)
        }
        if (this._pendingNextDeletes.clients.size > 0) {
          if (delClients < 2) {
            ds.forEach((r, client) => {
              this._pendingNextDeletes.delete(client, r.clock, r.len)
            })
          } else {
            this._pendingNextDeletes = diffIdSet(this._pendingNextDeletes, ds)
          }
        }
        // insertIntoIdMap(this.deletes, createIdMapFromIdSet(intersectSets(ds, this.deletes), [createAttributionItem('acceptDelete', 'unknown')]))
        if (delClients < 2) {
          ds.forEach((attrRange, client) => {
            this.deletes.delete(client, attrRange.clock, attrRange.len)
          })
        } else {
          this.deletes = diffIdMap(this.deletes, ds)
          if (this._plainUnattributed) {
            this._renderedDeletes = this.deletes
          }
        }
      }
      const insEmpty = trIns === null ? (tr._insClient === -1 || tr._insLen <= 0) : trIns.clients.size === 0
      const delEmpty = delClients === 0
      if (!insEmpty) {
        if (trIns === null) {
          this.inserts.delete(tr._insClient, tr._insClock, tr._insLen)
        } else if (trIns.clients.size < 2) {
          trIns.forEach((attrRange, client) => {
            this.inserts.delete(client, attrRange.clock, attrRange.len)
          })
        } else {
          this.inserts = diffIdMap(this.inserts, trIns)
        }
      }
      // evict the accepted/rejected ranges from the coverage set, then re-add whatever the maps
      // still claim: `tr.insertSet` only evicts insert-attributions and `tr.deleteSet` only evicts
      // delete-attributions, but a single range can be covered by both maps (e.g. an accepted
      // insert with a still-pending delete suggestion on the same ids must stay attributed).
      if (!insEmpty || !delEmpty) {
        const insSet = insEmpty ? null : (trIns !== null ? trIns : tr.insertSet)
        const delSet = delEmpty ? null : /** @type {IdSet} */ (trDel)
        const evicted = insSet === null
          ? /** @type {IdSet} */ (delSet)
          : (delSet === null ? insSet : mergeIdSets([insSet, delSet]))
        if (evicted.clients.size < 2) {
          let singleClient = -1
          evicted.forEach((r, client) => {
            singleClient = client
            this.attributed.delete(client, r.clock, r.len)
          })
          if (singleClient !== -1) {
            if (delSet !== null && this.inserts.clients.has(singleClient)) {
              insertIntoIdSet(this.attributed, intersectSets(evicted, this.inserts))
            }
            if (insSet !== null && this.deletes.clients.has(singleClient)) {
              insertIntoIdSet(this.attributed, intersectSets(evicted, this.deletes))
            }
          }
        } else {
          this.attributed = diffIdSet(this.attributed, evicted)
          if (delSet !== null && this.inserts.clients.size > 0) {
            insertIntoIdSet(this.attributed, intersectSets(evicted, this.inserts))
          }
          if (insSet !== null && this.deletes.clients.size > 0) {
            insertIntoIdSet(this.attributed, intersectSets(evicted, this.deletes))
          }
        }
        if (hasChangeListeners) {
          // fire event of "changed" attributions. exclude items that were added & deleted in the same
          // transaction
          const changed = (insSet === null || delSet === null)
            ? mergeIdSets([evicted])
            : diffIdSet(evicted, intersectSets(insSet, delSet))
          this.emit('change', [changed, tr.origin, tr.local])
        }
      } else if (hasChangeListeners) {
        this.emit('change', [createIdSet(), tr.origin, tr.local])
      }
    })
    // changes from prevDoc should always flow into suggestionDoc
    // changes from suggestionDoc only flow into ydoc if suggestion-mode is disabled
    this._prevUpdateListener = prevDoc.on('update', (update, origin, _doc, prevTr) => {
      if (origin !== this) {
        if (
          this._suppressRedundantEcho &&
          (origin === diffRendererAcceptOrigin || origin === diffRendererRejectOrigin) &&
          prevTr != null &&
          isTransactionAlreadyAppliedInStore(nextDoc.store, prevTr)
        ) {
          return
        }
        const prevMirroring = this._mirroringFromPrev
        const prevMirrorDels = this._mirroringPrevDeletes
        this._mirroringFromPrev = true
        this._mirroringPrevDeletes = prevTr._deleteSet
        try {
          applyUpdate(nextDoc, update, this)
        } finally {
          this._mirroringFromPrev = prevMirroring
          this._mirroringPrevDeletes = prevMirrorDels
        }
      }
    })
    this._ndUpdateListener = nextDoc.on('update', (update, origin, _doc, tr) => {
      // only if event is local and suggestion mode is disabled
      if (!this.suggestionMode && tr.local && origin !== diffRendererRejectOrigin && (this.suggestionOrigins == null || this.suggestionOrigins.some(o => o === origin))) {
        applyUpdate(prevDoc, update, this)
      }
    })
    this._afterTrListener = nextDoc.on('afterTransaction', (tr) => {
      // apply deletes on attributed deletes (content that is already deleted, but is rendered by
      // the renderer)
      if (!this.suggestionMode && tr.local && tr.origin !== diffRendererRejectOrigin && (this.suggestionOrigins == null || this.suggestionOrigins.some(o => o === tr.origin))) {
        const attributedDeletes = tr.meta.get('attributedDeletes')
        if (attributedDeletes != null) {
          transact(prevDoc, () => {
            // apply attributed deletes if there are any
            const ds = new UpdateEncoderV1()
            encoding.writeVarUint(ds.restEncoder, 0) // encode 0 structs
            writeIdSet(ds, attributedDeletes)
            applyUpdate(prevDoc, ds.toUint8Array(), this)
          }, this)
        }
      }
    })
    this.suggestionMode = true
    /**
     * Optionally limit origins that may sync changes to the main doc if suggestion-mode is
     * disabled.
     *
     * @type {Array<any>?}
     */
    this.suggestionOrigins = null
    this._destroyHandler = nextDoc.on('destroy', this.destroy.bind(this))
    prevDoc.on('destroy', this._destroyHandler)
    /**
     * @type {boolean}
     */
    this._clearsInsertOnDelete = false
    /**
     * @type {boolean}
     */
    this._rehydratesDeleted = true
    /**
     * @type {boolean}
     */
    this._plainUnattributed = this.constructor === DiffRenderer
    /**
     * @type {{ clients: Map<number, { getIds: () => Array<{ clock: number, len: number }> }> } | null}
     */
    this._renderedDeletes = this._plainUnattributed ? this.deletes : null
    /**
     * @type {boolean}
     */
    this._isPlainAttributions = false
    /**
     * @type {boolean}
     */
    this._isPlainDiff = this.constructor === DiffRenderer
  }

  get $type () { return $renderer }

  /**
   * @param {Item} item
   * @return {0|1}
   */
  hasItem (item) {
    return this.attributed.intersects(item._client, item._clock, item.length) ? 1 : 0
  }

  destroy () {
    this._destroyed = true
    super.destroy()
    this._nextDoc.off('destroy', this._destroyHandler)
    this._prevDoc.off('destroy', this._destroyHandler)
    this._nextDoc.off('beforeObserverCalls', this._nextBOH)
    this._prevDoc.off('beforeObserverCalls', this._prevBOH)
    this._prevDoc.off('update', this._prevUpdateListener)
    this._nextDoc.off('update', this._ndUpdateListener)
    this._nextDoc.off('afterTransaction', this._afterTrListener)
  }

  acceptAllChanges () {
    const prevSuppress = this._suppressRedundantEcho
    this._suppressRedundantEcho = true
    try {
      applyUpdate(
        this._prevDoc,
        encodeDiffUpdateFromNextToPrev(this._nextDoc, this._prevDoc, this._destroyed ? null : this._pendingNextDeletes),
        diffRendererAcceptOrigin
      )
    } finally {
      this._suppressRedundantEcho = prevSuppress
    }
  }

  rejectAllChanges () {
    const prevSuppress = this._suppressRedundantEcho
    this._suppressRedundantEcho = false
    try {
      this._prevDoc.transact(tr => {
        applyUpdate(
          this._prevDoc,
          encodeDiffUpdateFromNextToPrev(this._nextDoc, this._prevDoc, this._destroyed ? null : this._pendingNextDeletes),
          diffRendererRejectOrigin
        )
        const um = new UndoManager(this._prevDoc, { ignoreRemoteAttributeChanges: true })
        try {
          um.undoStack.push(new StackItem(tr.insertSet, tr.deleteSet))
          um.undo()
        } finally {
          um.clear()
          um.destroy()
        }
      }, diffRendererRejectOrigin)
    } finally {
      this._suppressRedundantEcho = prevSuppress
    }
  }

  /**
   * @param {ID} start
   * @param {ID} end
   */
  acceptChanges (start, end = start) {
    const { inserts, deletes } = collectSuggestedChanges(null, this, start, end, true)
    collectGcInsertsForPrevDoc(this, inserts, deletes)
    const encoder = new UpdateEncoderV1()
    writeStructsFromIdSet(encoder, this._nextDoc.store, inserts)
    writeIdSet(encoder, deletes)
    const prevSuppress = this._suppressRedundantEcho
    this._suppressRedundantEcho = true
    try {
      applyUpdate(this._prevDoc, encoder.toUint8Array(), diffRendererAcceptOrigin)
    } finally {
      this._suppressRedundantEcho = prevSuppress
    }
  }

  /**
   * @param {ID} start
   * @param {ID} end
   */
  rejectChanges (start, end = start) {
    /** @type {Array<{ item: Item, inserts: IdSet, deletes: IdSet }>} */
    const rejectedInsertSubtrees = []
    const rejectedDeletedInserts = createIdSet()
    const rejectedRedoneDeletes = createIdSet()
    const keptRedoneInserts = createIdSet()
    /** @type {IdSet | null} */
    let rejectTrInserts = null
    /** @type {IdSet | null} */
    let rejectTrDeletes = null
    /** @type {IdSet | null} */
    let rejectedSuggestedInserts = null
    /** @type {IdSet | null} */
    let rejectedSuggestedDeletes = null
    this._nextDoc.transact(tr => {
      /** @type {Array<{ item: Item, prevType: import('../ynode.js').YNode }>} */
      const rehydratedTypes = []
      const rehydratedDeletes = createIdSet()
      try {
        const { inserts, deletes } = collectSuggestedChanges(tr, this, start, end, false, rehydratedTypes, rejectedInsertSubtrees, rejectedDeletedInserts, null, rehydratedDeletes)
        rejectedSuggestedInserts = inserts
        resolveRedoneDeletesForReject(tr, this, inserts, deletes, rehydratedTypes, keptRedoneInserts, rejectedDeletedInserts, rejectedRedoneDeletes, rehydratedDeletes)
        rejectedSuggestedDeletes = deletes
        const um = new UndoManager(this._nextDoc, { ignoreRemoteAttributeChanges: true })
        try {
          um.undoStack.push(new StackItem(inserts, deletes))
          um.undo()
          /** @type {Set<Item> | null} */
          let clonedTargets = null
          for (let i = 0; i < rehydratedTypes.length; i++) {
            const { item, prevType } = rehydratedTypes[i]
            /** @type {Item | null} */
            let target = item
            while (target !== null && target.redone !== null) {
              const next = tr.doc.store.get(target.redone)
              target = next instanceof Item ? next : null
            }
            if (target !== null && !target.deleted && tr.insertSet.has(target._client, target._clock) && typeof target._content !== 'string' && target._content instanceof ContentType) {
              if (rehydratedTypes.length > 1) {
                if (clonedTargets === null) {
                  clonedTargets = new Set()
                }
                if (clonedTargets.has(target)) {
                  continue
                }
                clonedTargets.add(target)
              }
              cloneTypeSubtree(tr, prevType, target._content.type)
            }
          }
        } finally {
          um.clear()
          um.destroy()
        }
        rejectTrInserts = tr.insertSet
        rejectTrDeletes = tr.deleteSet
      } finally {
        if (!rehydratedDeletes.isEmpty()) {
          restoreRehydratedDeletes(tr.doc.store, rehydratedDeletes)
        }
      }
    }, diffRendererRejectOrigin)
    const { inserts, deletes } = collectSuggestedChanges(null, this, start, end, true, null, null, null, rejectTrInserts)
    const trIns = /** @type {IdSet | null} */ (rejectTrInserts)
    const hasRejectTrInserts = trIns !== null && !trIns.isEmpty()
    if (hasRejectTrInserts) {
      insertIntoIdSet(inserts, trIns)
    }
    if ((hasRejectTrInserts || !keptRedoneInserts.isEmpty()) && rejectedSuggestedDeletes !== null && !(/** @type {IdSet} */ (rejectedSuggestedDeletes)).isEmpty()) {
      // Ensure every committed delete whose `.redone` chain terminates in `rejectTrInserts` or
      // `keptRedoneInserts` (including deleted committed ContentFormat markers separated from
      // `start` by unattributed text, even across multi-hop undo/redo chains) is shipped in
      // `deletes` alongside its replacement so `prevDoc` does not retain duplicate live markers
      // or leak phantom entries in `renderer.deletes`.
      const nextStore = this._nextDoc.store
      ;(/** @type {IdSet} */ (rejectedSuggestedDeletes)).forEach((range, client) => {
        const structs = nextStore.clients.get(client)
        if (structs == null || structs.length === 0) return
        const endClock = range.clock + range.len
        for (let si = findIndexSS(structs, range.clock); si < structs.length && structs[si]._clock < endClock; si++) {
          const s = structs[si]
          if (s instanceof Item && s.deleted && s.redone !== null) {
            const segStart = math.max(s._clock, range.clock)
            const segEnd = math.min(s._clock + s.length, endClock)
            let off = 0
            while (segStart + off < segEnd) {
              const { hops, len } = followRedoneRange(nextStore, client, segStart + off, segEnd - (segStart + off))
              const lastHop = hops.length > 0 ? hops[hops.length - 1] : null
              if (
                lastHop !== null && len > 0 &&
                ((hasRejectTrInserts && trIns.intersects(lastHop.item._client, lastHop.clock, len)) ||
                  keptRedoneInserts.intersects(lastHop.item._client, lastHop.clock, len))
              ) {
                deletes.add(client, segStart + off, len)
              }
              off += len > 0 ? len : 1
            }
          }
        }
      })
    }
    if (rejectTrDeletes !== null && !(/** @type {IdSet} */ (rejectTrDeletes)).isEmpty()) {
      insertIntoIdSet(deletes, rejectTrDeletes)
      if (rejectedSuggestedInserts !== null && !(/** @type {IdSet} */ (rejectedSuggestedInserts)).isEmpty()) {
        // Ensure every suggested insert deleted by `um.undo()` (including matching closing
        // ContentFormat markers separated by unattributed text) is shipped in `inserts` alongside
        // its delete tombstone so `prevDoc.store.pendingDs` never wedges.
        insertIntoIdSet(inserts, intersectSets(rejectTrDeletes, rejectedSuggestedInserts))
      }
    }
    if (!keptRedoneInserts.isEmpty()) {
      insertIntoIdSet(inserts, keptRedoneInserts)
      const nextStore = this._nextDoc.store
      keptRedoneInserts.forEach((range, client) => {
        const structs = nextStore.clients.get(client)
        if (structs == null || structs.length === 0) return
        const endClock = range.clock + range.len
        for (let si = findIndexSS(structs, range.clock); si < structs.length && structs[si]._clock < endClock; si++) {
          const s = structs[si]
          if (s instanceof Item && !s.deleted && typeof s._content !== 'string' && s._content instanceof ContentType) {
            collectSubtree(s._content.type, inserts, deletes)
          }
        }
      })
    }
    if (!rejectedDeletedInserts.isEmpty()) {
      insertIntoIdSet(inserts, rejectedDeletedInserts)
      insertIntoIdSet(deletes, rejectedDeletedInserts)
    }
    if (!rejectedRedoneDeletes.isEmpty()) {
      insertIntoIdSet(deletes, rejectedRedoneDeletes)
    }
    for (let i = 0; i < rejectedInsertSubtrees.length; i++) {
      const entry = rejectedInsertSubtrees[i]
      if (entry.item.deleted) {
        insertIntoIdSet(inserts, entry.inserts)
        insertIntoIdSet(deletes, entry.inserts)
        insertIntoIdSet(deletes, entry.deletes)
      }
    }
    closeCausalDependenciesForPrevDoc(this, inserts, deletes)
    collectGcInsertsForPrevDoc(this, inserts, deletes)
    const encoder = new UpdateEncoderV1()
    writeStructsFromIdSet(encoder, this._nextDoc.store, inserts)
    writeIdSet(encoder, deletes)
    const prevSuppress = this._suppressRedundantEcho
    this._suppressRedundantEcho = true
    try {
      applyUpdate(this._prevDoc, encoder.toUint8Array(), diffRendererRejectOrigin)
    } finally {
      this._suppressRedundantEcho = prevSuppress
    }
  }

  /**
   * @param {Array<AttributedContent<any>>} contents - where to write the result
   * @param {number} client
   * @param {number} clock
   * @param {boolean} deleted
   * @param {AbstractContent} _content
   * @param {0|1|2|3} shouldRender - whether this should render or just result in a `retain` operation (see AbstractRenderer#readContent)
   */
  readContent (contents, client, clock, deleted, _content, shouldRender) {
    const map = deleted ? this.deletes : this.inserts
    const len = _content.getLength()
    const singleAttrs = getSingleIdMapAttrs(map, client, clock, len, ATTR_STRADDLE)
    if (singleAttrs !== ATTR_STRADDLE) {
      if (!(_content instanceof ContentDeleted)) {
        if (!deleted || singleAttrs !== null || (shouldRender !== 0 && shouldRender !== 3)) {
          contents.push(new AttributedContent(_content, clock, deleted, /** @type {Array<import('./ids.js').ContentAttribute<any>> | null} */ (singleAttrs), shouldRender))
        }
        return
      }
      if (singleAttrs === null && shouldRender !== 2) {
        return
      }
    }
    const slice = map.slice(client, clock, len)
    /**
     * @type {AbstractContent?}
     */
    let content = slice.length === 1 ? _content : _content.copy()
    for (let i = 0; i < slice.length; i++) {
      const s = slice[i]
      if (content == null || content instanceof ContentDeleted) {
        if (s.attrs == null && shouldRender !== 2) {
          content = null
          continue
        }
        if (this.inserts.has(client, s.clock)) {
          const insLen = this.inserts.slice(client, s.clock, s.len)[0].len
          if (insLen > 0 && insLen < s.len) {
            slice.splice(i + 1, 0, createMaybeAttrRange(s.clock + insLen, s.len - insLen, s.attrs))
          }
          content = null
          continue
        }
        // Guard against prevDoc missing/skipped/GC'd items before reading content.
        if (s.clock >= this._prevDocStore.getClock(client)) {
          content = null
          continue
        }
        if (this._prevDocStore.skips.has(client, s.clock)) {
          const skipLen = this._prevDocStore.skips.slice(client, s.clock, s.len)[0].len
          if (skipLen > 0 && skipLen < s.len) {
            slice.splice(i + 1, 0, createMaybeAttrRange(s.clock + skipLen, s.len - skipLen, s.attrs))
          }
          content = null
          continue
        }
        const prevItem = this._prevDocStore.getRaw(client, s.clock)
        if (!(prevItem instanceof Item) || (typeof prevItem._content !== 'string' && prevItem._content instanceof ContentDeleted)) {
          const skipLen = prevItem._clock + prevItem.length - s.clock
          if (skipLen > 0 && skipLen < s.len) {
            slice.splice(i + 1, 0, createMaybeAttrRange(s.clock + skipLen, s.len - skipLen, s.attrs))
          }
          content = null
          continue
        }
        const pc = prevItem._content
        const diffStart = s.clock - prevItem._clock
        if (typeof pc === 'string') {
          content = new ContentString(diffStart > 0 ? splitStringRight(pc, diffStart) : pc)
        } else {
          content = prevItem.length > 1 ? pc.copy() : pc
          // trim itemContent to the correct size.
          if (diffStart > 0) {
            content = content.splice(diffStart)
          }
        }
      }
      const c = /** @type {AbstractContent} */ (content)
      const clen = c.getLength()
      let slen = s.len
      if (clen < slen) {
        slice.splice(i + 1, 0, createMaybeAttrRange(s.clock + clen, slen - clen, s.attrs))
        slen = clen
      }
      content = slen < clen ? c.splice(slen) : null
      // mode 3 (fresh content deleted in the same transaction) renders as an insert only where
      // the renderer attributes it — unattributed deleted content is invisible and renders as
      // *nothing* (there is nothing to insert, and a `delete` op would misapply: the consuming
      // state has never seen this content)
      if (!deleted || s.attrs != null || (shouldRender !== 0 && shouldRender !== 3)) {
        contents.push(new AttributedContent(c, s.clock, deleted, s.attrs, shouldRender))
      }
    }
  }

  /**
   * @param {Item} item
   * @return {number}
   */
  contentLength (item) {
    const c = item._content
    if (!item.deleted) {
      return (typeof c === 'string' || c.isCountable()) ? item.length : 0
    }
    if (this.readContent === _defaultDiffReadContent) {
      if (typeof c === 'string') {
        return this.deletes.coveredLength(item._client, item._clock, item.length)
      }
      if (!(c instanceof ContentDeleted)) {
        return c.isCountable() ? this.deletes.coveredLength(item._client, item._clock, item.length) : 0
      }
    }
    /**
     * @type {Array<AttributedContent<any>>}
     */
    const cs = []
    this.readContent(cs, item._client, item._clock, true, item.content, 0)
    return cs.reduce((cnt, ac) => cnt + ((ac.attrs != null && ac.content.isCountable()) ? ac.content.getLength() : 0), 0)
  }
}

/**
 * Attribute changes from ydoc1 to ydoc2.
 *
 * @param {Doc} prevDoc
 * @param {Doc} nextDoc
 * @param {Object} [options] - options for the renderer
 * @param {ContentMap?} [options.attributions] - the attributions to apply to the diff
 */
export const createDiffRenderer = (prevDoc, nextDoc, options) => new DiffRenderer(prevDoc, nextDoc, options)

/**
 * Internal non-subscribing one-shot `DiffRenderer` factory used by `diffDocsToDelta` so
 * precomputed `insertDiff` / `deleteDiff` are reused without duplicate full-store scans or
 * attaching/detaching 6 document event listeners.
 *
 * @param {Doc} prevDoc
 * @param {Doc} nextDoc
 * @param {IdSet} insertDiff
 * @param {IdSet} deleteDiff
 * @param {IdSet} attributed
 * @return {DiffRenderer}
 */
export const createOneShotDiffRenderer = (prevDoc, nextDoc, insertDiff, deleteDiff, attributed) => {
  /** @type {DiffRenderer} */
  const r = Object.create(DiffRenderer.prototype)
  r.inserts = createIdMapFromIdSet(insertDiff, [])
  r.deletes = createIdMapFromIdSet(deleteDiff, [])
  r.attributed = attributed
  r._prevDoc = prevDoc
  r._prevDocStore = prevDoc.store
  r._nextDoc = nextDoc
  r.suggestionMode = true
  r.suggestionOrigins = null
  r._clearsInsertOnDelete = false
  r._rehydratesDeleted = true
  r._plainUnattributed = true
  r._renderedDeletes = r.deletes
  r._isPlainAttributions = false
  r._isPlainDiff = true
  r._suppressRedundantEcho = false
  r._destroyed = false
  return r
}

const _defaultDiffReadContent = DiffRenderer.prototype.readContent
registerDefaultAttributionsRendererMethods(
  AttributionsRenderer.prototype.hasItem,
  AttributionsRenderer.prototype.readContent,
  AttributionsRenderer.prototype.contentLength
)
registerDefaultDiffRendererMethods(
  DiffRenderer.prototype.hasItem,
  _defaultDiffReadContent,
  DiffRenderer.prototype.contentLength
)
