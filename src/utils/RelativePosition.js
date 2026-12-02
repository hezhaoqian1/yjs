import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as error from 'lib0/error'

import { Item, followRedone, ContentType } from '../structs/Item.js'
import { writeID, readID, compareIDs, findRootTypeKey, createID } from './ID.js'
import { rendererContentLength, rendererMode } from './renderer-helpers.js'
import { findIndexSS } from './transaction-helpers.js'
import { readSafeVarUint, readSafeVarInt, readFastVarString } from './UpdateDecoder.js'

/**
 * A relative position is based on the Yjs model and is not affected by document changes.
 * E.g. If you place a relative position before a certain character, it will always point to this character.
 * If you place a relative position at the end of a type, it will always point to the end of the type.
 *
 * A numeric position is often unsuited for user selections, because it does not change when content is inserted
 * before or after.
 *
 * ```Insert(0, 'x')('a|bc') = 'xa|bc'``` Where | is the relative position.
 *
 * One of the properties must be defined.
 *
 * @example
 *   // Current cursor position is at position 10
 *   const relativePosition = createRelativePositionFromIndex(yText, 10)
 *   // modify yText
 *   yText.insert(0, 'abc')
 *   yText.delete(3, 10)
 *   // Compute the cursor position
 *   const absolutePosition = createAbsolutePositionFromRelativePosition(y, relativePosition)
 *   absolutePosition.type === yText // => true
 *   console.log('cursor location is ' + absolutePosition.index) // => cursor location is 3
 *
 */
export class RelativePosition {
  /**
   * @param {ID|null} type
   * @param {string|null} tname
   * @param {ID|null} item
   * @param {number} assoc
   */
  constructor (type, tname, item, assoc = 0) {
    /**
     * @type {ID|null}
     */
    this.type = type
    /**
     * @type {string|null}
     */
    this.tname = tname
    /**
     * @type {ID | null}
     */
    this.item = item
    /**
     * A relative position is associated to a specific character. By default
     * assoc >= 0, the relative position is associated to the character
     * after the meant position.
     * I.e. position 1 in 'ab' is associated to character 'b'.
     *
     * If assoc < 0, then the relative position is associated to the character
     * before the meant position.
     *
     * @type {number}
     */
    this.assoc = assoc
  }
}

/**
 * @param {RelativePosition} rpos
 * @return {any}
 */
export const relativePositionToJSON = rpos => {
  const json = {}
  if (rpos.type) {
    json.type = rpos.type
  }
  if (rpos.tname != null) {
    json.tname = rpos.tname
  }
  if (rpos.item) {
    json.item = rpos.item
  }
  if (rpos.assoc != null) {
    json.assoc = rpos.assoc
  }
  return json
}

/**
 * @param {any} json
 * @return {RelativePosition}
 *
 * @function
 */
export const createRelativePositionFromJSON = json => new RelativePosition(json.type == null ? null : createID(json.type.client, json.type.clock), json.tname ?? null, json.item == null ? null : createID(json.item.client, json.item.clock), json.assoc == null ? 0 : json.assoc)

export class AbsolutePosition {
  /**
   * @param {YNode<any>} type
   * @param {number} index
   * @param {number} [assoc]
   */
  constructor (type, index, assoc = 0) {
    /**
     * @type {YNode<any>}
     */
    this.type = type
    /**
     * @type {number}
     */
    this.index = index
    this.assoc = assoc
  }
}

/**
 * @param {YNode<any>} type
 * @param {number} index
 * @param {number} [assoc]
 *
 * @function
 */
export const createAbsolutePosition = (type, index, assoc = 0) => new AbsolutePosition(type, index, assoc)

/**
 * @param {YNode<any>} type
 * @param {ID|null} item
 * @param {number} [assoc]
 *
 * @function
 */
export const createRelativePosition = (type, item, assoc) => {
  let typeid = null
  let tname = null
  if (type._item === null) {
    tname = findRootTypeKey(type)
  } else {
    typeid = createID(type._item._client, type._item._clock)
  }
  return new RelativePosition(typeid, tname, item, assoc)
}

/**
 * Look up the existing `ArraySearchMarker` for an `Item` whose `item.marker === true` flag
 * is set. Returns `null` if no marker matches.
 *
 * @param {Array<import('../ynode.js').ArraySearchMarker>} searchMarker
 * @param {Item} item
 * @return {import('../ynode.js').ArraySearchMarker | null}
 */
const findMarkerForItem = (searchMarker, item) => {
  for (let i = 0; i < searchMarker.length; i++) {
    if (searchMarker[i].p === item) {
      return searchMarker[i]
    }
  }
  return null
}

/**
 * @typedef {{
 *   delCount: number,
 *   delItems: Array<Item> | null,
 *   delLens: Array<number> | null,
 *   delBuckets: Array<number> | null,
 *   totalDelLen: number
 * }} PlainRendererCursorContext
 */

/** @type {PlainRendererCursorContext} */
const EMPTY_PLAIN_RENDERER_CURSOR_CTX = {
  delCount: 0,
  delItems: null,
  delLens: null,
  delBuckets: null,
  totalDelLen: 0
}

/**
 * Collect deleted-and-rendered list items belonging to `type` under a `_plainUnattributed`
 * renderer and map each to its nearest strictly-left live countable `ArraySearchMarker` index
 * (`-1` if none). Strictly stops leftward bucket walks at live countable markers
 * (`p.marker && (p.info & 6) === 2`) so coexisting `M_del` and `M_live` at the same index never
 * drop intermediate deleted-and-rendered items.
 *
 * Returns `null` if the renderer is not `_plainUnattributed`, `type.doc` is null, or bounds
 * (`totalRanges <= 128`, `localDelItems <= 64`) are exceeded.
 *
 * @param {YNode<any>} type
 * @param {AbstractRenderer} renderer
 * @param {boolean} [needBuckets=true]
 * @return {PlainRendererCursorContext | null}
 */
export const preparePlainRendererCursorContext = (type, renderer, needBuckets = true) => {
  const doc = type.doc
  const delSet = renderer._renderedDeletes
  if (!renderer._plainUnattributed || delSet === null || doc === null) {
    return null
  }
  if (delSet.clients.size === 0) {
    return EMPTY_PLAIN_RENDERER_CURSOR_CTX
  }
  /** @type {Array<Item>} */
  const delItems = []
  /** @type {Array<number>} */
  const delLens = []
  let totalRanges = 0
  let totalDelLen = 0
  const storeClients = doc.store.clients
  for (const [client, dr] of delSet.clients) {
    const ranges = dr.getIds()
    totalRanges += ranges.length
    if (totalRanges > 128) {
      return null
    }
    const structs = storeClients.get(client)
    if (structs === undefined || structs.length === 0) continue
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const lastEnd = lastStruct._clock + lastStruct.length
    /** @type {Item | null} */
    let lastSeen = null
    for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
      const range = ranges[rIdx]
      const rClock = range.clock
      const rEnd = rClock + range.len
      if (rClock >= lastEnd || rEnd <= firstClock) continue
      let sIdx = rClock < firstClock ? 0 : findIndexSS(structs, rClock)
      while (sIdx < structs.length) {
        const s = structs[sIdx++]
        if (s._clock >= rEnd) break
        if (s instanceof Item && s !== lastSeen && s.parent === type && s.parentSub === null && s.deleted) {
          lastSeen = s
          const dLen = rendererContentLength(renderer, s)
          if (dLen > 0) {
            if (delItems.length >= 64) {
              return null
            }
            delItems.push(s)
            delLens.push(dLen)
            totalDelLen += dLen
          }
        }
      }
    }
  }
  const delCount = delItems.length
  if (delCount === 0) {
    return EMPTY_PLAIN_RENDERER_CURSOR_CTX
  }
  /** @type {Array<number> | null} */
  let delBuckets = null
  const searchMarker = type._searchMarker
  if (needBuckets && searchMarker !== null && searchMarker.length > 0) {
    const mLen = searchMarker.length
    const buckets = new Array(delCount)
    /** @type {Map<Item, number> | null} */
    const resolved = delCount >= 4 ? new Map() : null
    let walkSteps = 0
    let ok = true
    for (let i = 0; i < delCount; i++) {
      const dItem = delItems[i]
      let p = dItem.left
      let bucketIdx = -1
      while (p !== null) {
        if (p.marker && (p.info & 6) === 2) {
          let foundIdx = -2
          for (let mIdx = 0; mIdx < mLen; mIdx++) {
            const m = searchMarker[mIdx]
            if (m.p === p) {
              foundIdx = m.index
              break
            }
          }
          if (foundIdx === -2) {
            ok = false
            break
          }
          bucketIdx = foundIdx
          break
        }
        if (resolved !== null) {
          const cached = resolved.get(p)
          if (cached !== undefined) {
            bucketIdx = cached
            break
          }
        }
        if (++walkSteps > 4096) {
          ok = false
          break
        }
        p = p.left
      }
      if (!ok) break
      buckets[i] = bucketIdx
      if (resolved !== null) {
        resolved.set(dItem, bucketIdx)
      }
    }
    if (ok) {
      delBuckets = buckets
    }
  }
  return { delCount, delItems, delLens, delBuckets, totalDelLen }
}

/**
 * Find the live countable `ArraySearchMarker` on `type` with the largest rendered index
 * `rIdx <= targetIndex` (and optionally `rIdx > minRIdx`) using `ctx.delBuckets`.
 *
 * @param {YNode<any>} type
 * @param {PlainRendererCursorContext} ctx
 * @param {number} targetIndex
 * @param {number} [minRIdx=-1]
 * @return {{ marker: import('../ynode.js').ArraySearchMarker, rIdx: number } | null}
 */
export const findBestPlainRendererMarker = (type, ctx, targetIndex, minRIdx = -1) => {
  const searchMarker = type._searchMarker
  const delBuckets = ctx.delBuckets
  const delLens = ctx.delLens
  if (searchMarker === null || delBuckets === null || delLens === null) return null
  const mLen = searchMarker.length
  const delCount = ctx.delCount
  /** @type {import('../ynode.js').ArraySearchMarker | null} */
  let bestMarker = null
  let bestRIdx = minRIdx
  for (let mIdx = 0; mIdx < mLen; mIdx++) {
    const m = searchMarker[mIdx]
    if ((m.p.info & 6) !== 2) continue
    let extra = 0
    for (let i = 0; i < delCount; i++) {
      if (delBuckets[i] < m.index) {
        extra += delLens[i]
      }
    }
    const rIdx = m.index + extra
    if (rIdx <= targetIndex && rIdx > bestRIdx) {
      bestRIdx = rIdx
      bestMarker = m
    }
  }
  return bestMarker === null ? null : { marker: bestMarker, rIdx: bestRIdx }
}

/**
 * Map a rendered intra-item character offset `offset` inside `item` to its exact CRDT clock
 * under `renderer` (skipping unrendered/non-countable prefixes such as GC'd `ContentFormat`
 * markers or excluded `renderedContent` ranges). Falls back to `item._clock + offset` when
 * `renderer === null` or `rendererMode(renderer, item) !== 1`.
 *
 * @param {AbstractRenderer|null} renderer
 * @param {Item} item
 * @param {number} offset
 * @return {number}
 */
export const resolveRenderedItemClock = (renderer, item, offset) => {
  if (offset >= 0 && renderer !== null && rendererMode(renderer, item) === 1) {
    /** @type {Array<import('./renderer-helpers.js').AttributedContent<any>>} */
    const cs = []
    renderer.readContent(cs, item._client, item._clock, item.deleted, item.content, 0)
    let rem = offset
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i]
      if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
        const clen = c.content.getLength()
        if (rem < clen) {
          return c.clock + rem
        }
        rem -= clen
      }
    }
  }
  return item._clock + offset
}

/**
 * Create a relativePosition based on a absolute position.
 *
 * @param {YNode} type The base type (e.g. YText or YArray).
 * @param {number} index The absolute position.
 * @param {number} [assoc]
 * @param {import('../utils/Renderer.js').AbstractRenderer?} renderer
 * @return {RelativePosition}
 *
 * @function
 */
export const createRelativePositionFromTypeIndex = (type, index, assoc = 0, renderer = null) => {
  let t = type._start
  if (assoc < 0) {
    // associated to the left character or the beginning of a type, increment index if possible.
    if (index === 0) {
      return createRelativePosition(type, null, assoc)
    }
    index--
  }
  if (renderer === null && !type._updatingMarkers && index >= 0) {
    if (index >= type._length) {
      if (assoc >= 0 || t === null) {
        return createRelativePosition(type, null, assoc)
      }
      // Out-of-bounds left-associated position: return last item's `lastId` (start from rightmost marker)
      const searchMarker = type._searchMarker
      if (searchMarker !== null && searchMarker.length > 0) {
        let rightmost = searchMarker[0]
        for (let i = 1; i < searchMarker.length; i++) {
          if (searchMarker[i].index > rightmost.index) {
            rightmost = searchMarker[i]
          }
        }
        type._refreshMarker(rightmost)
        t = rightmost.p
      }
      while (t.right !== null) {
        t = t.right
      }
      return createRelativePosition(type, t.lastId, assoc)
    }
    const searchMarker = type._searchMarker
    let pindex = 0
    /** @type {import('../ynode.js').ArraySearchMarker | null} */
    let best = null
    if (searchMarker !== null && searchMarker.length > 0 && t !== null) {
      let bestDist = index
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        const dist = index >= m.index ? index - m.index : m.index - index
        if (dist < bestDist) {
          bestDist = dist
          best = m
        }
      }
      if (best !== null) {
        type._refreshMarker(best)
        t = best.p
        pindex = best.index
      }
    }
    const walkedForward = pindex <= index
    if (t !== null && walkedForward) {
      const firstLen = (t.deleted || !t.countable) ? 0 : t.length
      if (pindex + firstLen > index) {
        return createRelativePosition(type, createID(t._client, t._clock + (index - pindex)), assoc)
      }
      if (
        type._hasFormatting &&
        searchMarker !== null &&
        index > 0 &&
        (index - pindex) >= 128 &&
        (best === null || (index - pindex) >= type._length / 80)
      ) {
        const m = type._findMarker(index)
        if (m !== null && !m.p.deleted && m.p.countable && m.index <= index && index < m.index + m.p.length) {
          return createRelativePosition(type, createID(m.p._client, m.p._clock + (index - m.index)), assoc)
        }
      }
    }
    let steps = 0
    if (t !== null && pindex > index) {
      while (t.left !== null && pindex > index) {
        t = t.left
        steps++
        if (!t.deleted && t.countable) {
          pindex -= t.length
        }
      }
    }
    while (t !== null) {
      const len = (t.deleted || !t.countable) ? 0 : t.length
      if (pindex + len > index) {
        if (steps >= 128 && searchMarker !== null) {
          if (!type._hasFormatting) {
            type._seedSearchMarker(t, pindex)
          } else if (walkedForward && steps >= 256 && pindex > 0 && (best === null || (pindex - best.index) >= type._length / 80)) {
            type._findMarker(pindex)
          }
        }
        return createRelativePosition(type, createID(t._client, t._clock + (index - pindex)), assoc)
      }
      pindex += len
      t = t.right
      steps++
    }
    return createRelativePosition(type, null, assoc)
  }
  if (renderer !== null && renderer._plainUnattributed && !type._updatingMarkers && index >= 0) {
    const ctx = preparePlainRendererCursorContext(type, renderer)
    if (ctx !== null) {
      if (ctx.delCount === 0) {
        if (index >= type._length) {
          if (assoc >= 0 || t === null) {
            return createRelativePosition(type, null, assoc)
          }
          const searchMarker = type._searchMarker
          if (searchMarker !== null && searchMarker.length > 0) {
            /** @type {import('../ynode.js').ArraySearchMarker | null} */
            let rightmost = null
            for (let i = 0; i < searchMarker.length; i++) {
              const m = searchMarker[i]
              if ((m.p.info & 6) === 2 && (rightmost === null || m.index > rightmost.index)) {
                rightmost = m
              }
            }
            if (rightmost !== null) {
              type._refreshMarker(rightmost)
              t = rightmost.p
            }
          }
          while (t.right !== null) {
            t = t.right
          }
          return createRelativePosition(type, t.lastId, assoc)
        }
        const searchMarker = type._searchMarker
        let pindex = 0
        /** @type {import('../ynode.js').ArraySearchMarker | null} */
        let best = null
        if (searchMarker !== null && searchMarker.length > 0 && t !== null) {
          let bestDist = index
          for (let i = 0; i < searchMarker.length; i++) {
            const m = searchMarker[i]
            if ((m.p.info & 6) !== 2) continue
            const dist = index >= m.index ? index - m.index : m.index - index
            if (dist < bestDist) {
              bestDist = dist
              best = m
            }
          }
          if (best !== null) {
            type._refreshMarker(best)
            t = best.p
            pindex = best.index
          }
        }
        const walkedForward = pindex <= index
        if (t !== null && walkedForward) {
          const firstLen = (t.deleted || !t.countable) ? 0 : t.length
          if (pindex + firstLen > index) {
            return createRelativePosition(type, createID(t._client, resolveRenderedItemClock(renderer, t, index - pindex)), assoc)
          }
          if (
            type._hasFormatting &&
            searchMarker !== null &&
            index > 0 &&
            (index - pindex) >= 128 &&
            (best === null || (index - pindex) >= type._length / 80)
          ) {
            const m = type._findMarker(index)
            if (m !== null && (m.p.info & 6) === 2 && m.index <= index && index < m.index + m.p.length) {
              return createRelativePosition(type, createID(m.p._client, resolveRenderedItemClock(renderer, m.p, index - m.index)), assoc)
            }
          }
        }
        let steps = 0
        if (t !== null && pindex > index) {
          while (t.left !== null && pindex > index) {
            t = t.left
            steps++
            if ((t.info & 6) === 2) {
              pindex -= t.length
            }
          }
        }
        while (t !== null) {
          const len = (t.info & 6) === 2 ? t.length : 0
          if (pindex + len > index) {
            if (steps >= 128 && searchMarker !== null) {
              if (!type._hasFormatting) {
                type._seedSearchMarker(t, pindex)
              } else if (walkedForward && steps >= 256 && pindex > 0 && (best === null || (pindex - best.index) >= type._length / 80)) {
                type._findMarker(pindex)
              }
            }
            return createRelativePosition(type, createID(t._client, resolveRenderedItemClock(renderer, t, index - pindex)), assoc)
          }
          pindex += len
          t = t.right
          steps++
        }
        return createRelativePosition(type, null, assoc)
      }
      if (index >= type._length + ctx.totalDelLen && assoc >= 0) {
        return createRelativePosition(type, null, assoc)
      }
      if (ctx.delBuckets !== null) {
        const bestHit = findBestPlainRendererMarker(type, ctx, index)
        if (bestHit !== null) {
          type._refreshMarker(bestHit.marker)
          t = bestHit.marker.p
          index -= bestHit.rIdx
        }
      }
    }
  }
  while (t !== null) {
    const len = rendererContentLength(renderer, t)
    if (len > index) {
      // case 1: found position somewhere in the linked list
      return createRelativePosition(type, createID(t._client, resolveRenderedItemClock(renderer, t, index)), assoc)
    }
    index -= len
    if (t.right === null && assoc < 0) {
      // left-associated position, return last available id
      return createRelativePosition(type, t.lastId, assoc)
    }
    t = t.right
  }
  return createRelativePosition(type, null, assoc)
}

/**
 * @param {encoding.Encoder} encoder
 * @param {RelativePosition} rpos
 *
 * @function
 */
export const writeRelativePosition = (encoder, rpos) => {
  const { type, tname, item, assoc } = rpos
  if (item !== null) {
    encoding.writeVarUint(encoder, 0)
    writeID(encoder, item)
  } else if (tname !== null) {
    // case 2: found position at the end of the list and type is stored in y.share
    encoding.writeUint8(encoder, 1)
    encoding.writeVarString(encoder, tname)
  } else if (type !== null) {
    // case 3: found position at the end of the list and type is attached to an item
    encoding.writeUint8(encoder, 2)
    writeID(encoder, type)
  } else {
    throw error.unexpectedCase()
  }
  encoding.writeVarInt(encoder, assoc)
  return encoder
}

/**
 * @param {RelativePosition} rpos
 * @return {Uint8Array}
 */
export const encodeRelativePosition = rpos => {
  const encoder = encoding.createEncoder()
  writeRelativePosition(encoder, rpos)
  return encoding.toUint8Array(encoder)
}

/**
 * @param {decoding.Decoder} decoder
 * @return {RelativePosition}
 *
 * @function
 */
export const readRelativePosition = decoder => {
  let type = null
  let tname = null
  let itemID = null
  switch (readSafeVarUint(decoder)) {
    case 0:
      // case 1: found position somewhere in the linked list
      itemID = readID(decoder)
      break
    case 1:
      // case 2: found position at the end of the list and type is stored in y.share
      tname = readFastVarString(decoder)
      break
    case 2: {
      // case 3: found position at the end of the list and type is attached to an item
      type = readID(decoder)
      break
    }
    default:
      throw error.unexpectedCase()
  }
  const assoc = decoding.hasContent(decoder) ? readSafeVarInt(decoder) : 0
  return new RelativePosition(type, tname, itemID, assoc)
}

/**
 * @param {Uint8Array} uint8Array
 * @return {RelativePosition}
 */
export const decodeRelativePosition = uint8Array => readRelativePosition(decoding.createDecoder(uint8Array))

/**
 * @param {StructStore} store
 * @param {ID} id
 */
const getItemWithOffset = (store, id) => {
  const item = store.getItem(id)
  const diff = id.clock - item._clock
  return {
    item, diff
  }
}

/**
 * Transform a relative position to an absolute position.
 *
 * If you want to share the relative position with other users, you should set
 * `followUndoneDeletions` to false to get consistent results across all clients.
 *
 * When calculating the absolute position, we try to follow the "undone deletions". This yields
 * better results for the user who performed undo. However, only the user who performed the undo
 * will get the better results, the other users don't know which operations recreated a deleted
 * range of content. There is more information in this ticket: https://github.com/yjs/yjs/issues/638
 *
 * @param {RelativePosition} rpos
 * @param {Doc} doc
 * @param {boolean} followUndoneDeletions - whether to follow undone deletions - see https://github.com/yjs/yjs/issues/638
 * @param {import('../utils/Renderer.js').AbstractRenderer?} renderer
 * @return {AbsolutePosition|null}
 *
 * @function
 */
export const createAbsolutePositionFromRelativePosition = (rpos, doc, followUndoneDeletions = true, renderer = null) => {
  const store = doc.store
  const rightID = rpos.item
  const typeID = rpos.type
  const tname = rpos.tname
  const assoc = rpos.assoc
  let type = null
  let index = 0
  if (rightID !== null) {
    if (store.getClock(rightID.client) <= rightID.clock) {
      return null
    }
    const res = followUndoneDeletions ? followRedone(store, rightID) : getItemWithOffset(store, rightID)
    const right = res.item
    if (!(right instanceof Item)) {
      return null
    }
    type = /** @type {YNode<any>} */ (right.parent)
    // an index into a deleted type is meaningless - unless a renderer still renders the type
    // (e.g. a deleted-but-rendered suggestion-mode subtree)
    if (type._item === null || !type._item.deleted || rendererContentLength(renderer, type._item) > 0) {
      if (renderer === null && right.parentSub === null && !type._updatingMarkers) {
        const rightLen = (right.deleted || !right.countable) ? 0 : right.length
        const baseOffset = rightLen === 0 ? 0 : (res.diff + (assoc >= 0 ? 0 : 1))
        const searchMarker = type._searchMarker
        const hasMarkers = searchMarker !== null && searchMarker.length > 0
        let leftLen = -1
        if (hasMarkers && right.marker) {
          const rm = findMarkerForItem(searchMarker, right)
          if (rm !== null) {
            type._refreshMarker(rm)
            leftLen = rm.index
          }
        }
        if (leftLen === -1) {
          let leftPtr = right.left
          let rightPtr = right.right
          let leftAcc = 0
          let rightAcc = rightLen
          let steps = 0
          let hitLeft = false
          /** @type {import('../ynode.js').ArraySearchMarker | null} */
          let hitLeftMarker = null
          while (true) {
            if (leftPtr === null) {
              leftLen = leftAcc
              hitLeft = true
              break
            }
            if (!leftPtr.deleted && leftPtr.countable) {
              leftAcc += leftPtr.length
            }
            if (hasMarkers && leftPtr.marker) {
              const lm = findMarkerForItem(searchMarker, leftPtr)
              if (lm !== null) {
                type._refreshMarker(lm)
                leftLen = lm.index + leftAcc
                hitLeft = true
                hitLeftMarker = lm
                break
              }
            }
            leftPtr = leftPtr.left
            if (rightPtr === null) {
              leftLen = type._length - rightAcc
              break
            }
            if (hasMarkers && rightPtr.marker) {
              const rm = findMarkerForItem(searchMarker, rightPtr)
              if (rm !== null) {
                type._refreshMarker(rm)
                leftLen = rm.index - rightAcc
                break
              }
            }
            if (!rightPtr.deleted && rightPtr.countable) {
              rightAcc += rightPtr.length
            }
            rightPtr = rightPtr.right
            steps++
          }
          if (searchMarker !== null) {
            if (!type._hasFormatting) {
              if (steps >= 128) {
                type._seedSearchMarker(right, leftLen)
              }
            } else if (
              hitLeft &&
              steps >= 256 &&
              leftLen > 0 &&
              leftLen < type._length &&
              (hitLeftMarker === null || (leftLen - hitLeftMarker.index) >= type._length / 80)
            ) {
              type._findMarker(leftLen)
            }
          }
        }
        index = baseOffset + leftLen
      } else {
        if (renderer !== null && rendererMode(renderer, right) === 1) {
          /** @type {Array<import('./renderer-helpers.js').AttributedContent<any>>} */
          const cs = []
          renderer.readContent(cs, right._client, right._clock, right.deleted, right.content, 0)
          const cutoff = right._clock + res.diff + (assoc >= 0 ? 0 : 1)
          let offset = 0
          for (let i = 0; i < cs.length; i++) {
            const c = cs[i]
            if (c.clock >= cutoff) break
            if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
              const cEnd = c.clock + c.content.getLength()
              offset += (cEnd < cutoff ? cEnd : cutoff) - c.clock
            }
          }
          index = offset
        } else {
          index = rendererContentLength(renderer, right) === 0 ? 0 : (res.diff + (assoc >= 0 ? 0 : 1)) // adjust position based on left association if necessary
        }
        let resolvedLeft = false
        if (renderer !== null && renderer._plainUnattributed && right.parentSub === null && !type._updatingMarkers) {
          const ctx = preparePlainRendererCursorContext(type, renderer)
          if (ctx !== null) {
            const searchMarker = type._searchMarker
            const hasMarkers = searchMarker !== null && searchMarker.length > 0
            if (ctx.delCount === 0) {
              const rightLen = (right.info & 6) === 2 ? right.length : 0
              let leftLen = -1
              if (hasMarkers && right.marker) {
                const rm = findMarkerForItem(searchMarker, right)
                if (rm !== null) {
                  type._refreshMarker(rm)
                  leftLen = rm.index
                }
              }
              if (leftLen === -1) {
                let leftPtr = right.left
                let rightPtr = right.right
                let leftAcc = 0
                let rightAcc = rightLen
                let steps = 0
                let hitLeft = false
                /** @type {import('../ynode.js').ArraySearchMarker | null} */
                let hitLeftMarker = null
                while (true) {
                  if (leftPtr === null) {
                    leftLen = leftAcc
                    hitLeft = true
                    break
                  }
                  if ((leftPtr.info & 6) === 2) {
                    leftAcc += leftPtr.length
                  }
                  if (hasMarkers && leftPtr.marker) {
                    const lm = findMarkerForItem(searchMarker, leftPtr)
                    if (lm !== null) {
                      type._refreshMarker(lm)
                      leftLen = lm.index + leftAcc
                      hitLeft = true
                      hitLeftMarker = lm
                      break
                    }
                  }
                  leftPtr = leftPtr.left
                  if (rightPtr === null) {
                    leftLen = type._length - rightAcc
                    break
                  }
                  if (hasMarkers && rightPtr.marker) {
                    const rm = findMarkerForItem(searchMarker, rightPtr)
                    if (rm !== null) {
                      type._refreshMarker(rm)
                      leftLen = rm.index - rightAcc
                      break
                    }
                  }
                  if ((rightPtr.info & 6) === 2) {
                    rightAcc += rightPtr.length
                  }
                  rightPtr = rightPtr.right
                  steps++
                }
                if (searchMarker !== null) {
                  if (!type._hasFormatting) {
                    if (steps >= 128) {
                      type._seedSearchMarker(right, leftLen)
                    }
                  } else if (
                    hitLeft &&
                    steps >= 256 &&
                    leftLen > 0 &&
                    leftLen < type._length &&
                    (hitLeftMarker === null || (leftLen - hitLeftMarker.index) >= type._length / 80)
                  ) {
                    type._findMarker(leftLen)
                  }
                }
              }
              index += leftLen
              resolvedLeft = true
            } else if (hasMarkers && ctx.delBuckets !== null && ctx.delLens !== null) {
              /** @type {import('../ynode.js').ArraySearchMarker | null} */
              let hitMarker = null
              let walkedRendered = 0
              if (right.marker && (right.info & 6) === 2) {
                const rm = findMarkerForItem(searchMarker, right)
                if (rm !== null) {
                  type._refreshMarker(rm)
                  hitMarker = rm
                }
              }
              let n = right.left
              if (hitMarker === null) {
                let steps = 0
                while (n !== null) {
                  walkedRendered += rendererContentLength(renderer, n)
                  if (n.marker && (n.info & 6) === 2) {
                    const lm = findMarkerForItem(searchMarker, n)
                    if (lm !== null) {
                      type._refreshMarker(lm)
                      hitMarker = lm
                      break
                    }
                  }
                  n = n.left
                  if (++steps > 4096) {
                    break
                  }
                }
              }
              if (hitMarker !== null) {
                let extraLeft = 0
                const delBuckets = ctx.delBuckets
                const delLens = ctx.delLens
                const hitIdx = hitMarker.index
                for (let i = 0; i < ctx.delCount; i++) {
                  if (delBuckets[i] < hitIdx) {
                    extraLeft += delLens[i]
                  }
                }
                index += hitIdx + extraLeft + walkedRendered
                resolvedLeft = true
              } else {
                // Either hit start (n === null) or exceeded 4096 steps — finish from n with zero wasted work
                while (n !== null) {
                  walkedRendered += rendererContentLength(renderer, n)
                  n = n.left
                }
                index += walkedRendered
                resolvedLeft = true
              }
            }
          }
        }
        if (!resolvedLeft) {
          let n = right.left
          while (n !== null) {
            index += rendererContentLength(renderer, n)
            n = n.left
          }
        }
      }
    }
  } else {
    if (tname !== null) {
      type = doc.get(tname)
    } else if (typeID !== null) {
      if (store.getClock(typeID.client) <= typeID.clock) {
        // type does not exist yet
        return null
      }
      const { item } = followUndoneDeletions ? followRedone(store, typeID) : { item: store.getItem(typeID) }
      if (item instanceof Item && item.content instanceof ContentType) {
        type = item.content.type
      } else {
        // struct is garbage collected
        return null
      }
    } else {
      throw error.unexpectedCase()
    }
    if (assoc >= 0) {
      if (renderer === null) {
        index = type._length
      } else {
        const ctx = (renderer._plainUnattributed && !type._updatingMarkers)
          ? preparePlainRendererCursorContext(type, renderer, false)
          : null
        if (ctx !== null) {
          index = type._length + ctx.totalDelLen
        } else {
          index = 0
          let n = type._start
          while (n !== null) {
            index += rendererContentLength(renderer, n)
            n = n.right
          }
        }
      }
    } else {
      index = 0
    }
  }
  return createAbsolutePosition(type, index, rpos.assoc)
}

/**
 * @param {RelativePosition|null} a
 * @param {RelativePosition|null} b
 * @return {boolean}
 *
 * @function
 */
export const compareRelativePositions = (a, b) => a === b || (
  a !== null && b !== null && a.tname === b.tname && compareIDs(a.item, b.item) && compareIDs(a.type, b.type) && a.assoc === b.assoc
)
