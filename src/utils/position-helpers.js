import * as dpos from 'lib0/delta/position'
import * as error from 'lib0/error'
import * as map from 'lib0/map'

import { createRelativePosition, resolveRenderedItemClock, resolveItemWithinOffset, resolveItemLeftRenderedLen, preparePlainRendererCursorContext, findBestPlainRendererMarker } from './RelativePosition.js'
import { rendererContentLength, rendererMode } from './renderer-helpers.js'
import { coveredLengthInRanges } from './ids.js'
import { createID, findRootTypeKey } from './ID.js'
import { $doc } from './schemas.js'
import { Item, ContentDeleted, ContentType, followRedone } from '../structs/Item.js'

const hasOwn = Object.prototype.hasOwnProperty

/**
 * Transform lib0 delta positions ({@link DeltaPosition} — path-based, ephemeral, relative to a
 * rendered delta tree) to {@link import('./RelativePosition.js').RelativePosition}s (item-ID-based,
 * converging) and back. Use this to persist or sync cursors/marks (e.g. the result of
 * `position.marksToPositions(node.delta)`) robustly through Yjs.
 *
 * Both directions operate on a set of positions and return results 1:1 with the input (`null` for
 * positions that can't be resolved). Extra fields of a `MarkPos` (`id`, `attrs`) are ignored — zip
 * them back yourself: `marksToPositions(d).map((m, i) => ({ id: m.id, rpos: rposs[i] }))`.
 *
 * A delta position is only meaningful against the delta produced by a specific renderer. Both
 * transforms default to the root node's renderer (`root.useRenderer(..)`) — the same default that
 * `node.toDelta()` / `node.delta` use — so positions taken from those deltas resolve correctly
 * without options. When the delta was rendered differently (e.g. a doc-rooted `diffDocsToDelta`),
 * pass that renderer explicitly.
 *
 * @module position-helpers
 */

/**
 * @typedef {import('lib0/delta/position').Pos} DeltaPosition
 */

/**
 * @typedef {import('./Renderer.js').AbstractRenderer} AbstractRenderer
 */

/**
 * @param {YNode<any>|Doc} root
 * @param {{ renderer?: AbstractRenderer|null }} opts
 * @return {AbstractRenderer|null}
 */
const resolveRenderer = (root, opts) => opts.renderer !== undefined ? opts.renderer : ($doc.check(root) ? null : root._renderer)

/**
 * The child node at a rendered slot / map entry: node children are always ContentType items.
 * Scalars (and subdocs) yield `null` — a delta position cannot descend into them.
 *
 * @param {Item} item
 * @return {YNode<any>|null}
 */
const contentTypeChild = item => typeof item._content !== 'string' && item._content.constructor === ContentType ? /** @type {ContentType} */ (item._content).type : null

/**
 * The current map entry for `key`, unless it is absent or deleted without being rendered
 * (mirrors the renderer-aware map lookup of `applyDelta`).
 *
 * @param {YNode<any>} node
 * @param {string} key
 * @param {AbstractRenderer|null} renderer
 * @return {Item|null}
 */
const mapItemGet = (node, key, renderer) => {
  let it = node._map.get(key) ?? null
  while (it !== null && rendererMode(renderer, it) === 2) {
    it = it.left
  }
  return it === null || (it.deleted && rendererContentLength(renderer, it) === 0) ? null : it
}

/**
 * Transform delta positions (paths relative to `root`) to relative positions.
 *
 * Positions are resolved as a batch: one linked-list walk per visited node serves all positions
 * inside it, so many cursors in the same text cost a single traversal.
 *
 * When `root` is a Doc, paths must start with a root-type name (matching the doc-rooted deltas of
 * `diffDocsToDelta`). A terminal string step (attribute leaf, e.g. `['key']`) anchors the map
 * entry's item — such a relative position round-trips through this module, but its index is
 * meaningless to `createAbsolutePositionFromRelativePosition`. Unresolvable positions map to
 * `null`: the empty path `[]` (a node reference doesn't round-trip), descent into scalars or
 * subdocs, missing attributes, and out-of-range non-terminal indexes.
 *
 * @param {YNode<any>|Doc} root
 * @param {Array<DeltaPosition>} positions
 * @param {{ renderer?: AbstractRenderer|null }} [opts]
 * @return {Array<import('./RelativePosition.js').RelativePosition|null>}
 */
export const createRelativePositionsFromDeltaPositions = (root, positions, opts = {}) => {
  const renderer = resolveRenderer(root, opts)
  /**
   * @type {Array<import('./RelativePosition.js').RelativePosition|null>}
   */
  const results = new Array(positions.length).fill(null)
  /**
   * @typedef {{ posIdx: number, pos: DeltaPosition, depth: number }} Task
   */
  /**
   * @type {Map<YNode<any>, Array<Task>>}
   */
  let layer = new Map()
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i]
    if (pos == null || pos.path.length === 0) continue
    if ($doc.check(root)) {
      const step0 = pos.path[0]
      // doc-rooted paths start with a root-type name; root types are not items, so a terminal
      // string at doc level has nothing to anchor
      if (typeof step0 !== 'string' || pos.path.length === 1) continue
      const rootNode = root.share.get(step0)
      if (rootNode === undefined) continue
      map.setIfUndefined(layer, rootNode, () => /** @type {Array<Task>} */ ([])).push({ posIdx: i, pos, depth: 1 })
    } else {
      map.setIfUndefined(layer, root, () => /** @type {Array<Task>} */ ([])).push({ posIdx: i, pos, depth: 0 })
    }
  }
  while (layer.size > 0) {
    /**
     * @type {Map<YNode<any>, Array<Task>>}
     */
    const nextLayer = new Map()
    layer.forEach((tasks, node) => {
      /**
       * @type {Array<{ eff: number, isLast: boolean, task: Task }>}
       */
      const walkTargets = []
      for (const task of tasks) {
        const { posIdx, pos, depth } = task
        const step = pos.path[depth]
        const isLast = depth === pos.path.length - 1
        if (typeof step === 'string') {
          const it = mapItemGet(node, step, renderer)
          if (it === null) continue
          if (isLast) {
            // attribute leaf: anchor the item holding the attribute value
            results[posIdx] = createRelativePosition(node, it.lastId, pos.assoc === -1 ? -1 : 0)
          } else {
            const child = contentTypeChild(it)
            if (child !== null) {
              map.setIfUndefined(nextLayer, child, () => /** @type {Array<Task>} */ ([])).push({ posIdx, pos, depth: depth + 1 })
            }
          }
        } else if (Number.isInteger(step) && step >= 0) {
          if (isLast && pos.assoc === -1 && step === 0) {
            results[posIdx] = createRelativePosition(node, null, -1)
          } else {
            // a left-associated cursor gap binds to the preceding character (cf. createRelativePositionFromTypeIndex)
            walkTargets.push({ eff: isLast && pos.assoc === -1 ? step - 1 : step, isLast, task })
          }
        }
      }
      if (walkTargets.length > 0) {
        // one walk over the item list resolves all targets of this node (marker-accelerated when
        // `renderer === null` or `renderer._plainUnattributed === true`)
        walkTargets.sort((a, b) => a.eff - b.eff)
        const searchMarker = (!node._updatingMarkers && node._searchMarker !== null) ? node._searchMarker : null
        const plainCtx = (renderer !== null && renderer._plainUnattributed && !node._updatingMarkers)
          ? preparePlainRendererCursorContext(node, renderer)
          : null
        const liveOnly = (renderer === null && !node._updatingMarkers) || (plainCtx !== null && plainCtx.delCount === 0)
        const usePlainBuckets = !liveOnly && plainCtx !== null && plainCtx.delBuckets !== null
        const useFastAttrLen = !liveOnly && !usePlainBuckets && renderer !== null && renderer._isPlainAttributions && !hasOwn.call(renderer, 'contentLength')
        const attrLenClients = useFastAttrLen
          ? (/** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer).renderedContent === null
              ? /** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer).renderAs.clients
              : /** @type {import('./ids.js').IdSet} */ (/** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer).rendered).clients)
          : null
        const attrDefaultRc = useFastAttrLen && /** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer).renderedContent === null
        let attrCacheClient = NaN
        /** @type {Array<{ clock: number, len: number }> | null} */
        let attrCacheRanges = null
        let item = node._start
        /**
         * @param {Item | null} it
         * @return {number}
         */
        const getStepLen = it => {
          if (it === null) return 0
          if (liveOnly) return (it.info & 6) === 2 ? it.length : 0
          if (attrLenClients !== null) {
            if ((it.info & 2) === 0) return 0
            if (attrDefaultRc && (it.info & 4) === 0) return it.length
            const c = it._client
            if (c !== attrCacheClient) {
              attrCacheClient = c
              const dr = attrLenClients.get(c)
              attrCacheRanges = dr !== undefined ? dr.getIds() : null
            }
            return attrCacheRanges !== null ? coveredLengthInRanges(attrCacheRanges, it._clock, it.length) : 0
          }
          return rendererContentLength(renderer, it)
        }
        let itemLen = getStepLen(item)
        let cum = 0
        let initialized = false
        /**
         * @type {Item|null}
         */
        let last = null
        for (const { eff, isLast, task } of walkTargets) {
          if (liveOnly && eff >= node._length) {
            if (isLast) {
              const yassoc = task.pos.assoc === -1 ? -1 : 0
              if (yassoc >= 0) {
                results[task.posIdx] = createRelativePosition(node, null, yassoc)
              } else {
                // left-associated past-the-end position needs the final item's `lastId`
                if (item !== null) {
                  if (searchMarker !== null && searchMarker.length > 0) {
                    /** @type {import('../ynode.js').ArraySearchMarker | null} */
                    let rightmost = null
                    const minIdx = initialized ? cum : -1
                    for (let i = 0; i < searchMarker.length; i++) {
                      const m = searchMarker[i]
                      if ((m.p.info & 6) === 2 && m.index > minIdx && (rightmost === null || m.index > rightmost.index)) {
                        rightmost = m
                      }
                    }
                    if (rightmost !== null) {
                      node._refreshMarker(rightmost)
                      item = rightmost.p
                    }
                  }
                  while (item.right !== null) {
                    item = item.right
                  }
                  last = item
                  item = null
                  itemLen = 0
                  initialized = true
                }
                results[task.posIdx] = createRelativePosition(node, last !== null ? last.lastId : null, yassoc)
              }
            }
            continue
          }
          if (usePlainBuckets && eff >= node._length + plainCtx.totalDelLen && isLast && task.pos.assoc !== -1) {
            results[task.posIdx] = createRelativePosition(node, null, 0)
            continue
          }
          if (item !== null && (!initialized || eff - cum >= 128)) {
            if (liveOnly && searchMarker !== null) {
              let bestDist = initialized ? (eff - cum) : eff
              /** @type {import('../ynode.js').ArraySearchMarker | null} */
              let best = null
              for (let i = 0; i < searchMarker.length; i++) {
                const m = searchMarker[i]
                if ((m.p.info & 6) !== 2) continue
                const dist = eff >= m.index ? eff - m.index : m.index - eff
                if (dist < bestDist) {
                  bestDist = dist
                  best = m
                }
              }
              if (best !== null) {
                node._refreshMarker(best)
                item = best.p
                cum = best.index
                last = item.left
              }
              if (eff >= 128 && bestDist >= 128 && bestDist >= node._length / 80 && eff < node._length) {
                const m = node._findMarker(eff)
                if (m !== null && (m.p.info & 6) === 2 && m.index <= eff) {
                  item = m.p
                  cum = m.index
                  last = item.left
                }
              }
              if (cum > eff) {
                while (item.left !== null && cum > eff) {
                  item = item.left
                  if ((item.info & 6) === 2) {
                    cum -= item.length
                  }
                }
                last = item.left
              }
              itemLen = (item.info & 6) === 2 ? item.length : 0
              initialized = true
            } else if (usePlainBuckets) {
              const bestHit = findBestPlainRendererMarker(node, plainCtx, eff, initialized ? cum : -1)
              if (bestHit !== null) {
                node._refreshMarker(bestHit.marker)
                item = bestHit.marker.p
                cum = bestHit.rIdx
                last = item.left
                itemLen = rendererContentLength(renderer, item)
                initialized = true
              }
            }
          }
          initialized = true
          while (item !== null && cum + itemLen <= eff) {
            cum += itemLen
            last = item
            item = item.right
            itemLen = getStepLen(item)
          }
          if (item !== null) {
            const offset = eff - cum
            if (isLast) {
              results[task.posIdx] = createRelativePosition(node, createID(item._client, resolveRenderedItemClock(renderer, item, offset)), task.pos.assoc === -1 ? -1 : 0)
            } else {
              const child = contentTypeChild(item)
              if (child !== null) {
                map.setIfUndefined(nextLayer, child, () => /** @type {Array<Task>} */ ([])).push({ posIdx: task.posIdx, pos: task.pos, depth: task.depth + 1 })
              }
            }
          } else if (isLast) {
            // walked past the end — same semantics as createRelativePositionFromTypeIndex
            const yassoc = task.pos.assoc === -1 ? -1 : 0
            results[task.posIdx] = createRelativePosition(node, yassoc < 0 && last !== null ? last.lastId : null, yassoc)
          }
        }
      }
    })
    layer = nextLayer
  }
  return results
}

/**
 * Walk `node._start -> right` once to resolve the left rendered length for every target `Item`
 * in `itemSet` (storing results into `resolvedIndices`) and optionally the total rendered length
 * of `node` (when `needTotal` is true). Specializes `renderer === null`, `_plainUnattributed`,
 * and `_isPlainAttributions` with 1-entry client range caching.
 *
 * @param {YNode<any>} node
 * @param {Set<Item> | null} itemSet
 * @param {boolean} needTotal
 * @param {AbstractRenderer | null} renderer
 * @param {Map<Item, number>} resolvedIndices
 * @return {number} Total rendered length if `needTotal` is true (or partial accumulated length if early-stopped)
 */
const walkBatchNodeIndices = (node, itemSet, needTotal, renderer, resolvedIndices) => {
  let remaining = itemSet !== null ? itemSet.size : 0
  let acc = 0
  if (renderer === null) {
    for (let p = node._start; p !== null; p = p.right) {
      if (remaining > 0 && /** @type {Set<Item>} */ (itemSet).has(p)) {
        resolvedIndices.set(p, acc)
        if (--remaining === 0 && !needTotal) break
      }
      if ((p.info & 6) === 2) {
        acc += p.length
      }
    }
    return acc
  }
  if (renderer._isPlainAttributions && !hasOwn.call(renderer, 'contentLength')) {
    const ar = /** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer)
    const defaultRc = ar.renderedContent === null
    const clients = defaultRc
      ? ar.renderAs.clients
      : /** @type {import('./ids.js').IdSet} */ (ar.rendered).clients
    let cClient = NaN
    /** @type {Array<{ clock: number, len: number }> | null} */
    let cRanges = null
    if (defaultRc) {
      for (let p = node._start; p !== null; p = p.right) {
        if (remaining > 0 && /** @type {Set<Item>} */ (itemSet).has(p)) {
          resolvedIndices.set(p, acc)
          if (--remaining === 0 && !needTotal) break
        }
        const info = p.info
        if ((info & 2) === 0) continue
        if ((info & 4) === 0) {
          acc += p.length
        } else {
          const c = p._client
          if (c !== cClient) {
            cClient = c
            const dr = clients.get(c)
            cRanges = dr !== undefined ? dr.getIds() : null
          }
          if (cRanges !== null) {
            acc += coveredLengthInRanges(cRanges, p._clock, p.length)
          }
        }
      }
    } else {
      for (let p = node._start; p !== null; p = p.right) {
        if (remaining > 0 && /** @type {Set<Item>} */ (itemSet).has(p)) {
          resolvedIndices.set(p, acc)
          if (--remaining === 0 && !needTotal) break
        }
        if ((p.info & 2) === 0) continue
        const c = p._client
        if (c !== cClient) {
          cClient = c
          const dr = clients.get(c)
          cRanges = dr !== undefined ? dr.getIds() : null
        }
        if (cRanges !== null) {
          acc += coveredLengthInRanges(cRanges, p._clock, p.length)
        }
      }
    }
    return acc
  }
  if (renderer._plainUnattributed && renderer._renderedDeletes !== null && !hasOwn.call(renderer, 'contentLength') && !hasOwn.call(renderer, 'readContent')) {
    const delClients = renderer._renderedDeletes.clients
    let cClient = NaN
    /** @type {Array<{ clock: number, len: number }> | null} */
    let cRanges = null
    for (let p = node._start; p !== null; p = p.right) {
      if (remaining > 0 && /** @type {Set<Item>} */ (itemSet).has(p)) {
        resolvedIndices.set(p, acc)
        if (--remaining === 0 && !needTotal) break
      }
      const info = p.info
      if ((info & 4) === 0) {
        if ((info & 2) !== 0) acc += p.length
      } else if ((info & 2) !== 0) {
        const c = p._client
        if (c !== cClient) {
          cClient = c
          const dr = delClients.get(c)
          cRanges = dr !== undefined ? dr.getIds() : null
        }
        if (cRanges !== null) {
          acc += coveredLengthInRanges(cRanges, p._clock, p.length)
        }
      } else if (typeof p._content !== 'string' && p._content.constructor === ContentDeleted) {
        acc += rendererContentLength(renderer, p)
      }
    }
    return acc
  }
  for (let p = node._start; p !== null; p = p.right) {
    if (remaining > 0 && /** @type {Set<Item>} */ (itemSet).has(p)) {
      resolvedIndices.set(p, acc)
      if (--remaining === 0 && !needTotal) break
    }
    acc += rendererContentLength(renderer, p)
  }
  return acc
}

/**
 * Walk `right.left -> null` once to compute the left rendered length for a single target `Item`
 * on small/unmarked nodes using specialized `_isPlainAttributions` / `_plainUnattributed` loops.
 *
 * @param {Item} right
 * @param {AbstractRenderer} renderer
 * @return {number}
 */
const walkSingleItemLeftLen = (right, renderer) => {
  let acc = 0
  if (renderer._isPlainAttributions && !hasOwn.call(renderer, 'contentLength')) {
    const ar = /** @type {import('./Renderer.js').AttributionsRenderer} */ (renderer)
    const defaultRc = ar.renderedContent === null
    const clients = defaultRc
      ? ar.renderAs.clients
      : /** @type {import('./ids.js').IdSet} */ (ar.rendered).clients
    let cClient = NaN
    /** @type {Array<{ clock: number, len: number }> | null} */
    let cRanges = null
    if (defaultRc) {
      for (let p = right.left; p !== null; p = p.left) {
        const info = p.info
        if ((info & 2) === 0) continue
        if ((info & 4) === 0) {
          acc += p.length
        } else {
          const c = p._client
          if (c !== cClient) {
            cClient = c
            const dr = clients.get(c)
            cRanges = dr !== undefined ? dr.getIds() : null
          }
          if (cRanges !== null) {
            acc += coveredLengthInRanges(cRanges, p._clock, p.length)
          }
        }
      }
    } else {
      for (let p = right.left; p !== null; p = p.left) {
        if ((p.info & 2) === 0) continue
        const c = p._client
        if (c !== cClient) {
          cClient = c
          const dr = clients.get(c)
          cRanges = dr !== undefined ? dr.getIds() : null
        }
        if (cRanges !== null) {
          acc += coveredLengthInRanges(cRanges, p._clock, p.length)
        }
      }
    }
    return acc
  }
  if (renderer._plainUnattributed && renderer._renderedDeletes !== null && !hasOwn.call(renderer, 'contentLength') && !hasOwn.call(renderer, 'readContent')) {
    const delClients = renderer._renderedDeletes.clients
    let cClient = NaN
    /** @type {Array<{ clock: number, len: number }> | null} */
    let cRanges = null
    for (let p = right.left; p !== null; p = p.left) {
      const info = p.info
      if ((info & 4) === 0) {
        if ((info & 2) !== 0) acc += p.length
      } else if ((info & 2) !== 0) {
        const c = p._client
        if (c !== cClient) {
          cClient = c
          const dr = delClients.get(c)
          cRanges = dr !== undefined ? dr.getIds() : null
        }
        if (cRanges !== null) {
          acc += coveredLengthInRanges(cRanges, p._clock, p.length)
        }
      } else if (typeof p._content !== 'string' && p._content.constructor === ContentDeleted) {
        acc += rendererContentLength(renderer, p)
      }
    }
    return acc
  }
  for (let p = right.left; p !== null; p = p.left) {
    acc += rendererContentLength(renderer, p)
  }
  return acc
}

/**
 * Resolve all queried target `Item`s (and optional EOF total length) for a single `node`, picking
 * marker-accelerated individual lookups for tiny batches and a single linear forward walk for
 * larger batches or non-marker renderers.
 *
 * @param {YNode<any>} node
 * @param {Item | Set<Item> | null} targets
 * @param {boolean} needTotal
 * @param {AbstractRenderer | null} renderer
 * @param {Map<Item, number>} resolvedIndices
 * @param {Map<YNode<any>, number> | null} eofTotals
 */
const resolveBatchNodeIndices = (node, targets, needTotal, renderer, resolvedIndices, eofTotals) => {
  const isSingle = targets !== null && !(targets instanceof Set)
  const itemSet = targets instanceof Set ? targets : null
  const k = targets === null ? 0 : (isSingle ? 1 : /** @type {Set<Item>} */ (itemSet).size)
  if (renderer === null) {
    if (needTotal && eofTotals !== null) {
      eofTotals.set(node, node._length)
    }
    if (k === 0) return
    if (isSingle) {
      resolvedIndices.set(/** @type {Item} */ (targets), resolveItemLeftRenderedLen(node, /** @type {Item} */ (targets), null))
      return
    }
    const hasMarkers = !node._updatingMarkers && node._searchMarker !== null && node._searchMarker.length > 0
    if (hasMarkers && k <= 8) {
      for (const it of /** @type {Set<Item>} */ (itemSet)) {
        resolvedIndices.set(it, resolveItemLeftRenderedLen(node, it, null))
      }
      return
    }
    walkBatchNodeIndices(node, itemSet, false, null, resolvedIndices)
    return
  }
  if (isSingle && !needTotal) {
    const single = /** @type {Item} */ (targets)
    const hasMarkers = !node._updatingMarkers && node._searchMarker !== null && node._searchMarker.length > 0
    if (!hasMarkers && node._length <= 256) {
      resolvedIndices.set(single, walkSingleItemLeftLen(single, renderer))
      return
    }
    if (renderer._plainUnattributed && !node._updatingMarkers) {
      const plainCtx = preparePlainRendererCursorContext(node, renderer, true)
      if (plainCtx !== null) {
        resolvedIndices.set(single, resolveItemLeftRenderedLen(node, single, renderer, plainCtx))
        return
      }
    }
    resolvedIndices.set(single, walkSingleItemLeftLen(single, renderer))
    return
  }
  if (renderer._plainUnattributed && !node._updatingMarkers && (k === 0 || k <= 8)) {
    const plainCtx = preparePlainRendererCursorContext(node, renderer, k > 0)
    if (plainCtx !== null) {
      if (needTotal && eofTotals !== null) {
        eofTotals.set(node, node._length + plainCtx.totalDelLen)
      }
      if (k === 0) return
      if (plainCtx.delCount === 0) {
        const hasMarkers = node._searchMarker !== null && node._searchMarker.length > 0
        if (isSingle) {
          resolvedIndices.set(/** @type {Item} */ (targets), resolveItemLeftRenderedLen(node, /** @type {Item} */ (targets), renderer, plainCtx))
          return
        }
        if (hasMarkers && k <= 8) {
          for (const it of /** @type {Set<Item>} */ (itemSet)) {
            resolvedIndices.set(it, resolveItemLeftRenderedLen(node, it, renderer, plainCtx))
          }
          return
        }
        walkBatchNodeIndices(node, itemSet, false, null, resolvedIndices)
        return
      }
      const hasMarkers = node._searchMarker !== null && node._searchMarker.length > 0
      if (hasMarkers && plainCtx.delBuckets !== null && k <= 4) {
        if (isSingle) {
          resolvedIndices.set(/** @type {Item} */ (targets), resolveItemLeftRenderedLen(node, /** @type {Item} */ (targets), renderer, plainCtx))
        } else {
          for (const it of /** @type {Set<Item>} */ (itemSet)) {
            resolvedIndices.set(it, resolveItemLeftRenderedLen(node, it, renderer, plainCtx))
          }
        }
        return
      }
      const s0 = /** @type {Item} */ (targets)
      walkBatchNodeIndices(node, isSingle ? new Set([s0]) : itemSet, false, renderer, resolvedIndices)
      return
    }
  }
  const walkTarget = isSingle ? /** @type {Item} */ (targets) : null
  const walkSet = walkTarget !== null ? new Set([walkTarget]) : itemSet
  const total = walkBatchNodeIndices(node, walkSet, needTotal, renderer, resolvedIndices)
  if (needTotal && eofTotals !== null) {
    eofTotals.set(node, total)
  }
}

/**
 * Single-position zero-Map fast path for `createDeltaPositionsFromRelativePositions` when
 * `rposs.length === 1`. Avoids duplicate `followRedone` and intermediate `RelativePosition` /
 * `AbsolutePosition` allocations while remaining strictly identical to the batched path.
 *
 * @param {YNode<any> | Doc} root
 * @param {boolean} isDocRoot
 * @param {Doc} doc
 * @param {import('./RelativePosition.js').RelativePosition} rpos
 * @param {boolean} followUndoneDeletions
 * @param {AbstractRenderer | null} renderer
 * @return {DeltaPosition | null}
 */
const resolveSingleDeltaPosition = (root, isDocRoot, doc, rpos, followUndoneDeletions, renderer) => {
  const store = doc.store
  /** @type {YNode<any>} */
  let node
  /** @type {string | number} */
  let terminal
  if (rpos.item !== null) {
    const rightID = rpos.item
    if (store.getClock(rightID.client) <= rightID.clock) return null
    let item
    let diff
    if (followUndoneDeletions) {
      const res = followRedone(store, rightID)
      item = res.item
      diff = res.diff
    } else {
      item = store.getItem(rightID)
      diff = rightID.clock - item._clock
    }
    if (!(item instanceof Item)) return null
    node = /** @type {YNode<any>} */ (item.parent)
    if (item.parentSub !== null) {
      if (mapItemGet(node, item.parentSub, renderer) === null) return null
      terminal = item.parentSub
    } else if (node._item !== null && node._item.deleted && rendererContentLength(renderer, node._item) === 0) {
      terminal = 0
    } else {
      terminal = resolveItemWithinOffset(item, diff, rpos.assoc, renderer) + resolveItemLeftRenderedLen(node, item, renderer)
    }
  } else {
    if (rpos.tname !== null) {
      node = doc.get(rpos.tname)
    } else if (rpos.type !== null) {
      if (store.getClock(rpos.type.client) <= rpos.type.clock) return null
      const item = followUndoneDeletions ? followRedone(store, rpos.type).item : store.getItem(rpos.type)
      if (!(item instanceof Item) || typeof item._content === 'string' || item._content.constructor !== ContentType) return null
      node = /** @type {ContentType} */ (item._content).type
    } else {
      throw error.unexpectedCase()
    }
    if (rpos.assoc < 0) {
      terminal = 0
    } else if (renderer === null) {
      terminal = node._length
    } else {
      const ctx = (renderer._plainUnattributed && !node._updatingMarkers)
        ? preparePlainRendererCursorContext(node, renderer, false)
        : null
      if (ctx !== null) {
        terminal = node._length + ctx.totalDelLen
      } else {
        terminal = walkBatchNodeIndices(node, null, true, renderer, new Map())
      }
    }
  }
  if (isDocRoot) {
    if (node.doc !== doc) return null
  }
  /** @type {Array<string | number>} */
  const revSteps = [terminal]
  let cur = node
  while (true) {
    if (!isDocRoot && cur === root) {
      break
    }
    const it = cur._item
    if (it === null) {
      if (!isDocRoot) return null
      revSteps.push(findRootTypeKey(cur))
      break
    }
    const pNode = /** @type {YNode<any>} */ (it.parent)
    if (it.parentSub !== null) {
      revSteps.push(it.parentSub)
    } else if (pNode._item !== null && pNode._item.deleted && rendererContentLength(renderer, pNode._item) === 0) {
      revSteps.push(0)
    } else {
      revSteps.push(resolveItemLeftRenderedLen(pNode, it, renderer))
    }
    cur = pNode
  }
  revSteps.reverse()
  return dpos.create(revSteps, rpos.assoc < 0 ? -1 : 1)
}

/**
 * Transform relative positions to delta positions (paths relative to `root`).
 *
 * Resolution is batched: both leaf cursor offsets within each visited node and ancestor path
 * indices within shared parent nodes are resolved in a single linked-list walk per node rather
 * than repeating per-position traversals. Positions outside of `root`'s subtree (or from another
 * doc) map to `null`, as do attribute-leaf anchors whose attribute no longer exists.
 *
 * `followUndoneDeletions` (default `true`) matches `createAbsolutePositionFromRelativePosition` —
 * set it to `false` for consistent results across clients (https://github.com/yjs/yjs/issues/638).
 * The path from `root` down to the position's node never follows undone deletions.
 *
 * @param {YNode<any>|Doc} root
 * @param {Array<import('./RelativePosition.js').RelativePosition|null>} rposs - `null` entries (e.g. from the forward transform) map to `null`
 * @param {{ renderer?: AbstractRenderer|null, followUndoneDeletions?: boolean }} [opts]
 * @return {Array<DeltaPosition|null>}
 */
export const createDeltaPositionsFromRelativePositions = (root, rposs, opts = {}) => {
  const renderer = resolveRenderer(root, opts)
  const followUndoneDeletions = opts.followUndoneDeletions ?? true
  const isDocRoot = $doc.check(root)
  const doc = isDocRoot ? /** @type {Doc} */ (root) : /** @type {YNode<any>} */ (root).doc
  const n = rposs.length
  /**
   * @type {Array<DeltaPosition|null>}
   */
  const results = new Array(n).fill(null)
  if (doc === null || n === 0) return results
  if (n === 1) {
    const rpos0 = rposs[0]
    if (rpos0 != null) {
      results[0] = resolveSingleDeltaPosition(root, isDocRoot, doc, rpos0, followUndoneDeletions, renderer)
    }
    return results
  }
  const store = doc.store
  /**
   * Pending output entry:
   * - `kind === 0`: fixed `terminal` (string attr leaf, `0` start/deleted-parent, or plain `node._length`)
   * - `kind === 1`: list `item` + `withinItem` (final terminal = `resolvedIndices.get(item) + withinItem`)
   * - `kind === 2`: renderer-dependent EOF on `node` (final terminal = `eofTotals.get(node)`)
   *
   * @typedef {{ posIdx: number, node: YNode<any>, assoc: -1 | 1, kind: 0 | 1 | 2, terminal: string | number, item: Item | null }} PendingEntry
   */
  /** @type {Array<PendingEntry>} */
  const entries = []
  /** @type {Map<YNode<any>, boolean>} */
  const inScope = new Map()
  /** @type {Map<YNode<any>, Item | Set<Item>>} */
  const batchItemSets = new Map()
  /** @type {Set<YNode<any>> | null} */
  let eofNodes = null

  /**
   * Add a target `Item` to `batchItemSets.get(targetNode)` without allocating a `Set` unless a
   * node has `>= 2` distinct queried items.
   *
   * @param {YNode<any>} targetNode
   * @param {Item} targetItem
   */
  const addBatchItem = (targetNode, targetItem) => {
    const cur = batchItemSets.get(targetNode)
    if (cur === undefined) {
      batchItemSets.set(targetNode, targetItem)
    } else if (cur instanceof Set) {
      cur.add(targetItem)
    } else if (cur !== targetItem) {
      const s = new Set()
      s.add(cur)
      s.add(targetItem)
      batchItemSets.set(targetNode, s)
    }
  }

  /**
   * Walk `startNode`'s ancestor chain once, caching reachability under `root` and collecting all
   * visible list-child ancestor links `(pNode, childItem)` into `batchItemSets`.
   *
   * @param {YNode<any>} startNode
   * @return {boolean}
   */
  const ensureReachableAndCollectAncestors = startNode => {
    const existing = inScope.get(startNode)
    if (existing !== undefined) return existing
    if (isDocRoot && startNode.doc !== doc) {
      inScope.set(startNode, false)
      return false
    }
    /** @type {Array<YNode<any>>} */
    const chain = []
    let cur = startNode
    let reachable = false
    while (true) {
      const cached = inScope.get(cur)
      if (cached !== undefined) {
        reachable = cached
        break
      }
      if (!isDocRoot && cur === root) {
        inScope.set(cur, true)
        reachable = true
        break
      }
      const it = cur._item
      if (it === null) {
        reachable = isDocRoot && cur.doc === doc
        inScope.set(cur, reachable)
        break
      }
      chain.push(cur)
      cur = /** @type {YNode<any>} */ (it.parent)
    }
    for (let ci = 0; ci < chain.length; ci++) {
      const cn = chain[ci]
      inScope.set(cn, reachable)
      if (reachable) {
        const it = /** @type {Item} */ (cn._item)
        if (it.parentSub === null) {
          const pNode = /** @type {YNode<any>} */ (it.parent)
          if (pNode._item === null || !pNode._item.deleted || rendererContentLength(renderer, pNode._item) > 0) {
            addBatchItem(pNode, it)
          }
        }
      }
    }
    return reachable
  }

  // Phase 1 & 2: Single pass resolving IDs/redone once, filtering by reachability, and collecting
  // all list-item targets (both leaf cursors and ancestor path links) per node.
  for (let i = 0; i < n; i++) {
    const rpos = rposs[i]
    if (rpos == null) continue
    const assoc = rpos.assoc < 0 ? -1 : 1
    if (rpos.item !== null) {
      const rightID = rpos.item
      if (store.getClock(rightID.client) <= rightID.clock) continue
      let item
      let diff
      if (followUndoneDeletions) {
        const res = followRedone(store, rightID)
        item = res.item
        diff = res.diff
      } else {
        item = store.getItem(rightID)
        diff = rightID.clock - item._clock
      }
      if (!(item instanceof Item)) continue
      const node = /** @type {YNode<any>} */ (item.parent)
      if (!ensureReachableAndCollectAncestors(node)) continue
      if (item.parentSub !== null) {
        if (mapItemGet(node, item.parentSub, renderer) === null) continue
        entries.push({ posIdx: i, node, assoc, kind: 0, terminal: item.parentSub, item: null })
      } else if (node._item !== null && node._item.deleted && rendererContentLength(renderer, node._item) === 0) {
        entries.push({ posIdx: i, node, assoc, kind: 0, terminal: 0, item: null })
      } else {
        const withinItem = resolveItemWithinOffset(item, diff, rpos.assoc, renderer)
        addBatchItem(node, item)
        entries.push({ posIdx: i, node, assoc, kind: 1, terminal: withinItem, item })
      }
    } else {
      /** @type {YNode<any>} */
      let node
      if (rpos.tname !== null) {
        node = doc.get(rpos.tname)
      } else if (rpos.type !== null) {
        if (store.getClock(rpos.type.client) <= rpos.type.clock) continue
        const item = followUndoneDeletions ? followRedone(store, rpos.type).item : store.getItem(rpos.type)
        if (!(item instanceof Item) || typeof item._content === 'string' || item._content.constructor !== ContentType) continue
        node = /** @type {ContentType} */ (item._content).type
      } else {
        throw error.unexpectedCase()
      }
      if (!ensureReachableAndCollectAncestors(node)) continue
      if (rpos.assoc < 0) {
        entries.push({ posIdx: i, node, assoc: -1, kind: 0, terminal: 0, item: null })
      } else if (renderer === null) {
        entries.push({ posIdx: i, node, assoc: 1, kind: 0, terminal: node._length, item: null })
      } else {
        if (eofNodes === null) eofNodes = new Set()
        eofNodes.add(node)
        entries.push({ posIdx: i, node, assoc: 1, kind: 2, terminal: 0, item: null })
      }
    }
  }

  if (entries.length === 0) return results

  // Phase 3: Batch-resolve all queried items and EOF totals (one walk per visited node).
  /** @type {Map<Item, number>} */
  const resolvedIndices = new Map()
  /** @type {Map<YNode<any>, number> | null} */
  const eofTotals = eofNodes !== null ? new Map() : null
  for (const [node, itemSet] of batchItemSets) {
    const needTotal = eofNodes !== null && eofNodes.has(node)
    resolveBatchNodeIndices(node, itemSet, needTotal, renderer, resolvedIndices, eofTotals)
  }
  if (eofNodes !== null) {
    for (const node of eofNodes) {
      if (!batchItemSets.has(node)) {
        resolveBatchNodeIndices(node, null, true, renderer, resolvedIndices, eofTotals)
      }
    }
  }

  // Phase 4: Assemble memoized ancestor prefixes and emit DeltaPositions.
  /** @type {Map<YNode<any>, Array<string | number>>} */
  const pathCache = new Map()
  /**
   * @param {YNode<any>} node
   * @return {Array<string | number>}
   */
  const getPrefix = node => {
    const cached = pathCache.get(node)
    if (cached !== undefined) return cached
    /** @type {Array<YNode<any>>} */
    const stack = []
    let cur = node
    /** @type {Array<string | number>} */
    let base
    while (true) {
      const hit = pathCache.get(cur)
      if (hit !== undefined) {
        base = hit
        break
      }
      if (!isDocRoot && cur === root) {
        base = []
        pathCache.set(cur, base)
        break
      }
      if (cur._item === null) {
        base = [findRootTypeKey(cur)]
        pathCache.set(cur, base)
        break
      }
      stack.push(cur)
      cur = /** @type {YNode<any>} */ (cur._item.parent)
    }
    for (let si = stack.length - 1; si >= 0; si--) {
      const sn = stack[si]
      const it = /** @type {Item} */ (sn._item)
      const step = it.parentSub !== null ? it.parentSub : (resolvedIndices.get(it) ?? 0)
      base = base.concat([step])
      pathCache.set(sn, base)
    }
    return base
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const prefix = getPrefix(e.node)
    /** @type {string | number} */
    let terminal
    if (e.kind === 0) {
      terminal = e.terminal
    } else if (e.kind === 1) {
      terminal = (resolvedIndices.get(/** @type {Item} */ (e.item)) ?? 0) + /** @type {number} */ (e.terminal)
    } else {
      terminal = /** @type {Map<YNode<any>, number>} */ (eofTotals).get(e.node) ?? 0
    }
    results[e.posIdx] = dpos.create(prefix.concat([terminal]), e.assoc)
  }
  return results
}

/**
 * Transform a single delta position to a relative position - see {@link createRelativePositionsFromDeltaPositions}.
 *
 * @param {YNode<any>|Doc} root
 * @param {DeltaPosition} pos
 * @param {{ renderer?: AbstractRenderer|null }} [opts]
 * @return {import('./RelativePosition.js').RelativePosition|null}
 */
export const createRelativePositionFromDeltaPosition = (root, pos, opts) => createRelativePositionsFromDeltaPositions(root, [pos], opts)[0]

/**
 * Transform a single relative position to a delta position - see {@link createDeltaPositionsFromRelativePositions}.
 *
 * @param {YNode<any>|Doc} root
 * @param {import('./RelativePosition.js').RelativePosition|null} rpos
 * @param {{ renderer?: AbstractRenderer|null, followUndoneDeletions?: boolean }} [opts]
 * @return {DeltaPosition|null}
 */
export const createDeltaPositionFromRelativePosition = (root, rpos, opts) => createDeltaPositionsFromRelativePositions(root, [rpos], opts)[0]
