import * as delta from 'lib0/delta'
import { diffDeleteSetsFromStores, diffInsertSetsFromStores, diffIdSet, mergeIdSets } from './ids.js'
import { createOneShotDiffRenderer } from './Renderer.js'
import { computeModifiedFromItems } from '../ynode.js'

/**
 * @param {Doc} v1
 * @param {Doc} v2
 * @param {{ renderer?: AbstractRenderer? }} [opts] - `renderer` defaults to a diff renderer of the two docs; `null` renders the plain change
 * @return {delta.DeltaBuilderAny}
 */
export const diffDocsToDelta = (v1, v2, opts) => {
  const insertDiff = diffInsertSetsFromStores(v2.store, v1.store)
  const deleteDiff = diffDeleteSetsFromStores(v2.store, v1.store)
  const insEmpty = insertDiff.clients.size === 0
  const delEmpty = deleteDiff.clients.size === 0
  if (insEmpty && delEmpty) {
    return delta.create()
  }
  const pureDeleteDiff = (delEmpty || insEmpty) ? deleteDiff : diffIdSet(deleteDiff, insertDiff)
  const pureDelEmpty = delEmpty || pureDeleteDiff.clients.size === 0
  // churn — inserted *and* deleted between the docs — is left out on both sides: v1 never held it,
  // so neither an insert nor a delete of it belongs in the change (as `YEvent.getDelta` does)
  let itemsToRender
  if (delEmpty) {
    itemsToRender = insertDiff
  } else if (insEmpty) {
    itemsToRender = deleteDiff
  } else {
    const pureInsertDiff = diffIdSet(insertDiff, deleteDiff)
    if (pureDelEmpty) {
      itemsToRender = pureInsertDiff
    } else if (pureInsertDiff.clients.size === 0) {
      itemsToRender = pureDeleteDiff
    } else {
      itemsToRender = mergeIdSets([pureInsertDiff, pureDeleteDiff])
    }
  }
  if (itemsToRender.clients.size === 0) {
    return delta.create()
  }
  const useDefaultDiffRenderer = opts?.renderer === undefined
  const renderer = useDefaultDiffRenderer
    ? createOneShotDiffRenderer(
      v1,
      v2,
      insertDiff,
      pureDeleteDiff,
      pureDelEmpty ? insertDiff : (insEmpty ? pureDeleteDiff : mergeIdSets([insertDiff, pureDeleteDiff]))
    )
    : (opts?.renderer ?? null)
  /**
   * @type {Map<YNode, Set<string|null>>}
   */
  const changedTypes = computeModifiedFromItems(v2.store, itemsToRender)
  /** @type {Set<YNode> | null} */
  let modifiedParents = null
  if (changedTypes.size > 1) {
    modifiedParents = new Set()
    for (const node of changedTypes.keys()) {
      const it = node._item
      if (it !== null && it.parentSub === null && !it.deleted && it.parent !== null) {
        modifiedParents.add(/** @type {YNode} */ (it.parent))
      }
    }
  }
  const d = delta.create()
  const prevStore = (renderer === null && !pureDelEmpty) ? v1.store : null
  v2.share.forEach((type, typename) => {
    const typeConf = changedTypes.get(type)
    if (typeConf) {
      const shareDelta = type.toDelta({
        renderer,
        itemsToRender,
        insertedItems: insertDiff,
        retainDeletes: true,
        modified: changedTypes,
        deep: true,
        _prevStore: prevStore,
        _modifiedParents: modifiedParents,
        _itemsSubsetOfAttributed: useDefaultDiffRenderer
      })
      d.modifyAttr(typename, shareDelta)
    }
  })
  return d
}
