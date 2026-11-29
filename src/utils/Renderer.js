import { ObservableV2 } from 'lib0/observable'
import * as encoding from 'lib0/encoding'
import * as binary from 'lib0/binary'
import * as math from 'lib0/math'

import { findIndexSS, getItemCleanStart } from './transaction-helpers.js'
import { diffIdSet, createInsertSetFromStructStore, createDeleteSetFromStructStore, insertIntoIdSet, mergeIdSets, intersectSets, createIdSet, createIdSetFromIdMap, writeIdSet, createIdMapFromIdSet, insertIntoIdMap, diffIdMap, mergeIdMaps, intersectMaps, createMaybeAttrRange, iterateStructsByIdSet } from './ids.js'
import { GC } from '../structs/GC.js'
import { ContentDeleted, ContentFormat, ContentType, Item } from '../structs/Item.js'
import { createID } from './ID.js'
import { writeStructsFromIdSet } from './encoding-helpers.js'
import { applyUpdate, encodeStateAsUpdate } from './encoding.js'
import { UpdateEncoderV1 } from './UpdateEncoder.js'
import { transact } from './Transaction.js'
import { UndoManager, StackItem } from './UndoManager.js'

import { $renderer, AttributedContent } from './renderer-helpers.js'

export { AbstractRenderer, rendererContentLength, $renderer } from './renderer-helpers.js'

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
  }

  get $type () { return $renderer }

  /**
   * @param {Item} item
   * @return {0|1|2}
   */
  hasItem (item) {
    const { client, clock } = item.id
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
    const custom = this.renderedContent !== null
    /**
     * Segments of the item partitioned by `renderedContent`, or `null` when `inRC` is uniform over
     * the whole item (the common case: default set, or a custom set that fully contains/excludes
     * the item). `null` lets us slice `renderAs` once.
     * @type {Array<import('./ids.js').MaybeIdRange>?}
     */
    let outer = null
    let inRC = !deleted // implicit default: alive ⟺ rendered normally
    if (this.renderedContent !== null) {
      outer = this.renderedContent.slice(client, clock, total)
      if (outer.length === 1) {
        inRC = outer[0].exists
        outer = null
      }
    }
    if (outer === null) {
      // Uniform `inRC` — a single `renderAs` slice fixes the attribution boundaries.
      const slice = this.renderAs.slice(client, clock, total)
      let rest = slice.length === 1 ? content : content.copy()
      for (let i = 0; i < slice.length; i++) {
        const s = slice[i]
        const c = rest
        if (i < slice.length - 1) rest = c.splice(s.len)
        pushAttributedPiece(contents, c, s.clock, deleted, inRC, s.attrs, shouldRender, custom)
      }
      return
    }
    // General case: partition by `renderedContent` (outer, fixes `inRC`/effectiveDeleted), then by
    // `renderAs` (inner, fixes attrs). Multiple outer segments ⇒ multi-id (string-like) content, so
    // copying to avoid mutating the caller's content is safe.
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
  }

  /**
   * @param {Item} item
   * @return {number}
   */
  contentLength (item) {
    if (!item.content.isCountable()) {
      return 0
    }
    const { client, clock } = item.id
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
 * @return {AbstractContent | null}
 */
const getItemContent = (store, client, clock, len) => {
  if (clock >= store.getClock(client) || store.skips.has(client, clock)) {
    return null
  }
  const prevItem = store.get(createID(client, clock))
  if (!(prevItem instanceof Item) || prevItem.content instanceof ContentDeleted) {
    return null
  }
  const diffStart = clock - prevItem.id.clock
  let content = prevItem.content.copy()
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
        inserts.add(item.id.client, item.id.clock, item.length)
        if (item.deleted) {
          deletes.add(item.id.client, item.id.clock, item.length)
        }
        if (item.content instanceof ContentType) {
          stack.push(item.content.type)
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
      const content = srcItem.content.copy()
      /** @type {Item} */
      const newItem = new Item(
        createID(ownClientID, store.getClock(ownClientID)),
        left, left && left.lastId,
        null, null,
        dst,
        null,
        content
      )
      newItem.integrate(tr, 0)
      left = newItem
      if (srcItem.content instanceof ContentType && content instanceof ContentType) {
        stack.push([srcItem.content.type, content.type])
      }
    }
    src._map.forEach((srcItem, key) => {
      if (srcItem.deleted) return
      const content = srcItem.content.copy()
      const newItem = new Item(
        createID(ownClientID, store.getClock(ownClientID)),
        null, null,
        null, null,
        dst,
        key,
        content
      )
      newItem.integrate(tr, 0)
      if (srcItem.content instanceof ContentType && content instanceof ContentType) {
        stack.push([srcItem.content.type, content.type])
      }
    })
  }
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
 */
const rehydrateDeletedSlice = (tr, renderer, itemClient, sClock, sLen, deletedTypesStack, rehydratedTypes) => {
  let cClock = sClock
  const endClock = sClock + sLen
  while (cClock < endClock) {
    const splicedItem = getItemCleanStart(tr, createID(itemClient, cClock))
    if (!(splicedItem.content instanceof ContentDeleted)) {
      if (splicedItem.content instanceof ContentType) {
        deletedTypesStack.push(splicedItem.content.type)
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
    const clen = content.getLength()
    if (clen <= 0) {
      break
    }
    if (clen < splicedItem.length) {
      // prevDoc split this item into smaller fragments; split splicedItem to preserve length === content.getLength()
      getItemCleanStart(tr, createID(itemClient, cClock + clen))
    }
    splicedItem.content = content
    if (content instanceof ContentType) {
      content.type._integrate(tr.doc, splicedItem)
      if (rehydratedTypes !== null) {
        const prevItem = renderer._prevDocStore.get(createID(itemClient, cClock))
        if (prevItem instanceof Item && prevItem.content instanceof ContentType) {
          rehydratedTypes.push({ item: splicedItem, prevType: prevItem.content.type })
        }
      }
    }
    if (content.isCountable()) {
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
 */
const processDeletedItemForReject = (tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts) => {
  const itemClient = item.id.client
  const insSlice = renderer.inserts.slice(itemClient, item.id.clock, item.length)
  for (let ii = insSlice.length - 1; ii >= 0; ii--) {
    const insSeg = insSlice[ii]
    if (insSeg.attrs != null) {
      inserts.add(itemClient, insSeg.clock, insSeg.len)
      if (rejectedDeletedInserts !== null) {
        rejectedDeletedInserts.add(itemClient, insSeg.clock, insSeg.len)
      }
      const splitIns = getItemCleanStart(tr, createID(itemClient, insSeg.clock))
      if (splitIns.content instanceof ContentType) {
        deletedTypesStack.push(splitIns.content.type)
      }
    } else {
      const delSlice = renderer.deletes.slice(itemClient, insSeg.clock, insSeg.len)
      for (let di = delSlice.length - 1; di >= 0; di--) {
        const ds = delSlice[di]
        if (ds.attrs != null) {
          deletes.add(itemClient, ds.clock, ds.len)
          rehydrateDeletedSlice(tr, renderer, itemClient, ds.clock, ds.len, deletedTypesStack, rehydratedTypes)
        } else {
          getItemCleanStart(tr, createID(itemClient, ds.clock))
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
 */
const collectDeletedSubtree = (tr, renderer, deletedTypesStack, inserts, deletes, rehydratedTypes, rejectedDeletedInserts) => {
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
          processDeletedItemForReject(tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts)
        }
        item = nextItem
      }
    }
  }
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
 */
const collectSuggestedChanges = (tr, renderer, start, end, collectAll, rehydratedTypes = null, rejectedInsertSubtrees = null, rejectedDeletedInserts = null) => {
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
   * @type {Item?}
   */
  let item = store.getItem(start)
  const endItem = start === end ? item : (end == null ? null : store.getItem(end))

  // walk to the left and find first un-attributed change that is rendered
  while (item.left != null) {
    item = item.left
    if (item.content instanceof ContentFormat && item.content.value == null) {
      item = item.right
      break
    }
    if (!item.deleted) {
      const slice = renderer.inserts.slice(item.id.client, item.id.clock, item.length)
      if (slice.some(s => s.attrs === null)) {
        for (let i = slice.length - 1; i >= 0; i--) {
          const s = slice[i]
          if (s.attrs == null) break
          inserts.add(item.id.client, s.clock, s.len)
          if (item.content instanceof ContentType) {
            if (collectAll) {
              collectSubtree(item.content.type, inserts, deletes)
            } else if (rejectedInsertSubtrees !== null) {
              const subInserts = createIdSet()
              const subDeletes = createIdSet()
              collectSubtree(item.content.type, subInserts, subDeletes)
              rejectedInsertSubtrees.push({ item, inserts: subInserts, deletes: subDeletes })
            }
          }
        }
        item = item.right
        break
      }
    }
  }
  let foundEndItem = false
  // eslint-disable-next-line
  itemLoop: while (item != null) {
    const itemClient = item.id.client
    const nextRight = item.right
    foundEndItem ||= item === endItem
    if (item.deleted) {
      if (tr != null && !collectAll) {
        processDeletedItemForReject(tr, renderer, item, inserts, deletes, deletedTypesStack, rehydratedTypes, rejectedDeletedInserts)
      } else {
        const slice = renderer.deletes.slice(itemClient, item.id.clock, item.length)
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
              rehydrateDeletedSlice(tr, renderer, itemClient, s.clock, s.len, deletedTypesStack, rehydratedTypes)
            } else {
              getItemCleanStart(tr, createID(itemClient, s.clock))
            }
          }
        }
        if (collectAll && item.content instanceof ContentType) {
          collectSubtree(item.content.type, inserts, deletes)
        }
      }
    } else {
      const slice = renderer.inserts.slice(itemClient, item.id.clock, item.length)
      if (item.content instanceof ContentFormat) {
        const { key, value } = item.content
        if (value == null) {
          openedCollectedFormats.delete(key)
        } else {
          openedCollectedFormats.add(key)
        }
      }
      for (let i = 0; i < slice.length; i++) {
        const s = slice[i]
        if (s.attrs != null) {
          inserts.add(itemClient, s.clock, s.len)
          if (item.content instanceof ContentType) {
            if (collectAll) {
              collectSubtree(item.content.type, inserts, deletes)
            } else if (rejectedInsertSubtrees !== null) {
              const subInserts = createIdSet()
              const subDeletes = createIdSet()
              collectSubtree(item.content.type, subInserts, subDeletes)
              rejectedInsertSubtrees.push({ item, inserts: subInserts, deletes: subDeletes })
            }
          }
        } else if (foundEndItem && openedCollectedFormats.size === 0) {
          // eslint-disable-next-line
          break itemLoop
        }
      }
    }
    item = nextRight
  }
  if (tr != null && deletedTypesStack.length > 0) {
    collectDeletedSubtree(tr, renderer, deletedTypesStack, inserts, deletes, rehydratedTypes, rejectedDeletedInserts)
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
    const firstClock = structs[0].id.clock
    const lastStruct = structs[structs.length - 1]
    const storeEnd = lastStruct.id.clock + lastStruct.length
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
        const sStart = s.id.clock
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
 * Follow a chain of `.redone` pointers starting at `id` while clamping the covered span
 * against every hop's remaining length.
 *
 * @param {StructStore} store
 * @param {ID} id
 * @param {number} maxLen
 * @return {{ item: Item | GC | Skip, diff: number, len: number }}
 */
const followRedoneRange = (store, id, maxLen) => {
  /** @type {ID | null} */
  let nextID = id
  let diff = 0
  let len = maxLen
  /** @type {Item | GC | Skip} */
  let item
  do {
    if (diff > 0) {
      nextID = createID(nextID.client, nextID.clock + diff)
    }
    item = store.get(nextID)
    diff = nextID.clock - item.id.clock
    len = math.min(len, item.length - diff)
    nextID = item.isItem ? /** @type {Item} */ (item).redone : null
  } while (nextID !== null)
  return { item, diff, len }
}

/**
 * Reconcile deleted items in `deletes` that already carry a `.redone` chain before `UndoManager.undo()`
 * runs during `DiffRenderer.rejectChanges()`:
 * - If the terminal `.redone` target is LIVE and present in `inserts` (e.g. `delete -> um.undo()`
 *   while `suggestionMode === true`), exclude it from `inserts` (so `um.undo()` does not delete the
 *   restored item) and record it in `keptRedoneInserts` (so it is synced to `prevDoc`).
 * - If the terminal `.redone` target is DELETED (`target.redone === null`, e.g. `delete -> um.undo()
 *   -> delete again`), remove it from `inserts`, add it to `deletes`, and rehydrate any GC'd
 *   `ContentDeleted` slice from `prevDocStore` so `um.undo()` restores the content cleanly.
 *
 * @param {Transaction} tr
 * @param {DiffRenderer} renderer
 * @param {IdSet} inserts
 * @param {IdSet} deletes
 * @param {Array<{ item: Item, prevType: import('../ynode.js').YNode }>} rehydratedTypes
 * @param {IdSet} keptRedoneInserts
 */
const resolveRedoneDeletesForReject = (tr, renderer, inserts, deletes, rehydratedTypes, keptRedoneInserts) => {
  const store = tr.doc.store
  const extraDeletes = createIdSet()
  /** @type {Array<{ tClient: number, tClock: number, len: number, origClient: number, origClock: number }>} */
  const targetsToRehydrate = []
  iterateStructsByIdSet(tr, deletes, struct => {
    if (!(struct instanceof Item) || struct.redone === null) {
      return
    }
    const origClient = struct.id.client
    const origClock = struct.id.clock
    const origLen = struct.length
    let offset = 0
    while (offset < origLen) {
      const { item: target, diff, len } = followRedoneRange(store, createID(origClient, origClock + offset), origLen - offset)
      if (target instanceof Item) {
        const tClient = target.id.client
        const tClock = target.id.clock + diff
        if (!target.deleted) {
          if (inserts.intersects(tClient, tClock, len)) {
            inserts.delete(tClient, tClock, len)
          }
          if (renderer.inserts.clients.has(tClient)) {
            const rSlice = renderer.inserts.slice(tClient, tClock, len)
            for (let ri = 0; ri < rSlice.length; ri++) {
              const rs = rSlice[ri]
              if (rs.attrs != null) {
                keptRedoneInserts.add(tClient, rs.clock, rs.len)
              }
            }
          }
        } else if (!deletes.covers(tClient, tClock, len)) {
          inserts.delete(tClient, tClock, len)
          extraDeletes.add(tClient, tClock, len)
          targetsToRehydrate.push({ tClient, tClock, len, origClient, origClock: origClock + offset })
        }
      }
      offset += len
    }
  })
  const stripDeletes = createIdSet()
  const stripInserts = createIdSet()
  for (let i = 0; i < targetsToRehydrate.length; i++) {
    const { tClient, tClock, len, origClient, origClock } = targetsToRehydrate[i]
    let off = 0
    while (off < len) {
      const splicedTarget = getItemCleanStart(tr, createID(tClient, tClock + off))
      const segLen = math.min(len - off, splicedTarget.length)
      const origStruct = store.get(createID(origClient, origClock + off))
      if (!(splicedTarget.content instanceof ContentDeleted)) {
        if (splicedTarget.content instanceof ContentType && origStruct instanceof Item && origStruct.content instanceof ContentDeleted) {
          const prevItem = renderer._prevDocStore.get(createID(origClient, origClock + off))
          if (prevItem instanceof Item && prevItem.content instanceof ContentType) {
            rehydratedTypes.push({ item: splicedTarget, prevType: prevItem.content.type })
            collectSubtree(splicedTarget.content.type, stripInserts, stripDeletes)
          }
        }
        off += segLen
        continue
      }
      const content = getItemContent(renderer._prevDocStore, origClient, origClock + off, segLen)
      if (content === null) {
        break
      }
      const clen = content.getLength()
      if (clen <= 0) {
        break
      }
      if (clen < splicedTarget.length) {
        getItemCleanStart(tr, createID(tClient, tClock + off + clen))
      }
      splicedTarget.content = content
      if (content instanceof ContentType) {
        content.type._integrate(tr.doc, splicedTarget)
        const prevItem = renderer._prevDocStore.get(createID(origClient, origClock + off))
        if (prevItem instanceof Item && prevItem.content instanceof ContentType) {
          rehydratedTypes.push({ item: splicedTarget, prevType: prevItem.content.type })
          if (origStruct instanceof Item && origStruct.content instanceof ContentType) {
            collectSubtree(origStruct.content.type, stripInserts, stripDeletes)
          }
        }
      }
      if (content.isCountable()) {
        splicedTarget.info |= binary.BIT2
      } else {
        splicedTarget.info &= ~binary.BIT2
      }
      off += clen
    }
  }
  if (!stripDeletes.isEmpty()) {
    stripDeletes.forEach((range, client) => {
      deletes.delete(client, range.clock, range.len)
      extraDeletes.delete(client, range.clock, range.len)
    })
  }
  if (!stripInserts.isEmpty()) {
    stripInserts.forEach((range, client) => {
      deletes.delete(client, range.clock, range.len)
      extraDeletes.delete(client, range.clock, range.len)
    })
  }
  if (!extraDeletes.isEmpty()) {
    insertIntoIdSet(deletes, extraDeletes)
  }
}

/**
 * @param {IdMap<any>|undefined} attrs
 * @param {IdSet} slice
 *
 */
const extractAttributions = (attrs, slice) => attrs == null ? createIdMapFromIdSet(slice, []) : mergeIdMaps([intersectMaps(attrs, slice), createIdMapFromIdSet(slice, [])])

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
    const _nextDocInserts = createInsertSetFromStructStore(nextDoc.store, false) // unmaintained
    const _prevDocInserts = createInsertSetFromStructStore(prevDoc.store, false) // unmaintained
    const nextDocDeletes = createDeleteSetFromStructStore(nextDoc.store) // maintained
    const prevDocDeletes = createDeleteSetFromStructStore(prevDoc.store) // maintained
    const insertDiff = diffIdSet(_nextDocInserts, _prevDocInserts)
    const deleteDiff = diffIdSet(nextDocDeletes, prevDocDeletes)
    this.inserts = extractAttributions(attributions?.inserts, insertDiff)
    this.deletes = extractAttributions(attributions?.deletes, deleteDiff)
    /**
     * Raw coverage of `inserts` ∪ `deletes`, maintained alongside them. Over-approximates the
     * actually-rendered set (e.g. it keeps suggested-inserts that were deleted later) —
     * `readContent` remains authoritative. See {@link AbstractRenderer#attributed}.
     * @type {IdSet}
     */
    this.attributed = mergeIdSets([insertDiff, deleteDiff])
    this._prevDoc = prevDoc
    this._prevDocStore = prevDoc.store
    this._nextDoc = nextDoc
    // update before observer calls fired
    this._nextBOH = nextDoc.on('beforeObserverCalls', tr => {
      // update inserts
      const diffInserts = diffIdSet(tr.insertSet, _prevDocInserts)
      insertIntoIdMap(this.inserts, extractAttributions(attributions?.inserts, diffInserts))
      // update deletes
      const diffDeletes = diffIdSet(diffIdSet(tr.deleteSet, prevDocDeletes), this.inserts)
      insertIntoIdMap(this.deletes, extractAttributions(attributions?.deletes, diffDeletes))
      insertIntoIdSet(this.attributed, diffInserts)
      insertIntoIdSet(this.attributed, diffDeletes)
      // @todo fire update ranges on `diffInserts` and `diffDeletes`
    })
    this._prevBOH = prevDoc.on('beforeObserverCalls', tr => {
      insertIntoIdSet(_prevDocInserts, tr.insertSet)
      insertIntoIdSet(prevDocDeletes, tr.deleteSet)
      if (tr.insertSet.clients.size < 2) {
        tr.insertSet.forEach((attrRange, client) => {
          this.inserts.delete(client, attrRange.clock, attrRange.len)
        })
      } else {
        this.inserts = diffIdMap(this.inserts, tr.insertSet)
      }
      // insertIntoIdMap(this.deletes, createIdMapFromIdSet(intersectSets(tr.deleteSet, this.deletes), [createAttributionItem('acceptDelete', 'unknown')]))
      if (tr.deleteSet.clients.size < 2) {
        tr.deleteSet.forEach((attrRange, client) => {
          this.deletes.delete(client, attrRange.clock, attrRange.len)
        })
      } else {
        this.deletes = diffIdMap(this.deletes, tr.deleteSet)
      }
      // evict the accepted/rejected ranges from the coverage set, then re-add whatever the maps
      // still claim: `tr.insertSet` only evicts insert-attributions and `tr.deleteSet` only evicts
      // delete-attributions, but a single range can be covered by both maps (e.g. an accepted
      // insert with a still-pending delete suggestion on the same ids must stay attributed).
      const evicted = mergeIdSets([tr.insertSet, tr.deleteSet])
      this.attributed = diffIdSet(this.attributed, evicted)
      insertIntoIdSet(this.attributed, intersectSets(evicted, this.inserts))
      insertIntoIdSet(this.attributed, intersectSets(evicted, this.deletes))
      // fire event of "changed" attributions. exclude items that were added & deleted in the same
      // transaction
      this.emit('change', [diffIdSet(mergeIdSets([tr.insertSet, tr.deleteSet]), intersectSets(tr.insertSet, tr.deleteSet)), tr.origin, tr.local])
    })
    // changes from prevDoc should always flow into suggestionDoc
    // changes from suggestionDoc only flow into ydoc if suggestion-mode is disabled
    this._prevUpdateListener = prevDoc.on('update', (update, origin) => {
      origin !== this && applyUpdate(nextDoc, update, this)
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
  }

  get $type () { return $renderer }

  /**
   * @param {Item} item
   * @return {0|1}
   */
  hasItem (item) {
    return this.attributed.intersects(item.id.client, item.id.clock, item.length) ? 1 : 0
  }

  destroy () {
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
    applyUpdate(this._prevDoc, encodeStateAsUpdate(this._nextDoc), diffRendererAcceptOrigin)
  }

  rejectAllChanges () {
    this._prevDoc.transact(tr => {
      applyUpdate(this._prevDoc, encodeStateAsUpdate(this._nextDoc), diffRendererRejectOrigin)
      const um = new UndoManager(this._prevDoc, { ignoreRemoteAttributeChanges: true })
      try {
        um.undoStack.push(new StackItem(tr.insertSet, tr.deleteSet))
        um.undo()
      } finally {
        um.clear()
        um.destroy()
      }
    }, diffRendererRejectOrigin)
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
    applyUpdate(this._prevDoc, encoder.toUint8Array(), diffRendererAcceptOrigin)
  }

  /**
   * @param {ID} start
   * @param {ID} end
   */
  rejectChanges (start, end = start) {
    /** @type {Array<{ item: Item, inserts: IdSet, deletes: IdSet }>} */
    const rejectedInsertSubtrees = []
    const rejectedDeletedInserts = createIdSet()
    const keptRedoneInserts = createIdSet()
    /** @type {IdSet | null} */
    let rejectTrInserts = null
    /** @type {IdSet | null} */
    let rejectTrDeletes = null
    this._nextDoc.transact(tr => {
      /** @type {Array<{ item: Item, prevType: import('../ynode.js').YNode }>} */
      const rehydratedTypes = []
      const { inserts, deletes } = collectSuggestedChanges(tr, this, start, end, false, rehydratedTypes, rejectedInsertSubtrees, rejectedDeletedInserts)
      resolveRedoneDeletesForReject(tr, this, inserts, deletes, rehydratedTypes, keptRedoneInserts)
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
          if (target !== null && !target.deleted && tr.insertSet.hasId(target.id) && target.content instanceof ContentType) {
            if (rehydratedTypes.length > 1) {
              if (clonedTargets === null) {
                clonedTargets = new Set()
              }
              if (clonedTargets.has(target)) {
                continue
              }
              clonedTargets.add(target)
            }
            cloneTypeSubtree(tr, prevType, target.content.type)
          }
        }
      } finally {
        um.clear()
        um.destroy()
      }
      rejectTrInserts = tr.insertSet
      rejectTrDeletes = tr.deleteSet
    }, diffRendererRejectOrigin)
    const { inserts, deletes } = collectSuggestedChanges(null, this, start, end, true)
    if (rejectTrInserts !== null && !(/** @type {IdSet} */ (rejectTrInserts)).isEmpty()) {
      insertIntoIdSet(inserts, rejectTrInserts)
    }
    if (rejectTrDeletes !== null && !(/** @type {IdSet} */ (rejectTrDeletes)).isEmpty()) {
      insertIntoIdSet(deletes, rejectTrDeletes)
    }
    if (!keptRedoneInserts.isEmpty()) {
      insertIntoIdSet(inserts, keptRedoneInserts)
      const nextStore = this._nextDoc.store
      keptRedoneInserts.forEach((range, client) => {
        const structs = nextStore.clients.get(client)
        if (structs == null || structs.length === 0) return
        const endClock = range.clock + range.len
        for (let si = findIndexSS(structs, range.clock); si < structs.length && structs[si].id.clock < endClock; si++) {
          const s = structs[si]
          if (s instanceof Item && !s.deleted && s.content instanceof ContentType) {
            collectSubtree(s.content.type, inserts, deletes)
          }
        }
      })
    }
    if (!rejectedDeletedInserts.isEmpty()) {
      insertIntoIdSet(inserts, rejectedDeletedInserts)
      insertIntoIdSet(deletes, rejectedDeletedInserts)
    }
    for (let i = 0; i < rejectedInsertSubtrees.length; i++) {
      const entry = rejectedInsertSubtrees[i]
      if (entry.item.deleted) {
        insertIntoIdSet(inserts, entry.inserts)
        insertIntoIdSet(deletes, entry.inserts)
        insertIntoIdSet(deletes, entry.deletes)
      }
    }
    collectGcInsertsForPrevDoc(this, inserts, deletes)
    const encoder = new UpdateEncoderV1()
    writeStructsFromIdSet(encoder, this._nextDoc.store, inserts)
    writeIdSet(encoder, deletes)
    applyUpdate(this._prevDoc, encoder.toUint8Array(), diffRendererRejectOrigin)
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
    const slice = (deleted ? this.deletes : this.inserts).slice(client, clock, _content.getLength())
    /**
     * @type {AbstractContent?}
     */
    let content = slice.length === 1 ? _content : _content.copy()
    for (let i = 0; i < slice.length; i++) {
      const s = slice[i]
      if (content == null || content instanceof ContentDeleted) {
        if ((!shouldRender && s.attrs == null) || this.inserts.has(client, s.clock)) {
          continue
        }
        // Guard against prevDoc missing/skipped/GC'd items before reading content.
        if (s.clock >= this._prevDocStore.getClock(client) || this._prevDocStore.skips.has(client, s.clock)) {
          continue
        }
        const prevItem = this._prevDocStore.get(createID(client, s.clock))
        if (!(prevItem instanceof Item) || prevItem.content instanceof ContentDeleted) {
          continue
        }
        const diffStart = s.clock - prevItem.id.clock
        content = prevItem.length > 1 ? prevItem.content.copy() : prevItem.content
        // trim itemContent to the correct size.
        if (diffStart > 0) {
          content = content.splice(diffStart)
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
    if (!item.deleted) {
      return item.content.isCountable() ? item.length : 0
    }
    /**
     * @type {Array<AttributedContent<any>>}
     */
    const cs = []
    this.readContent(cs, item.id.client, item.id.clock, true, item.content, 0)
    return cs.reduce((cnt, c) => cnt + ((c.attrs != null && c.content.isCountable()) ? c.content.getLength() : 0), 0)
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
