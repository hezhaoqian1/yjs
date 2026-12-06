/**
 * @module encoding
 */
/*
 * We use the first five bits in the info flag for determining the type of the struct.
 *
 * 0: GC
 * 1: Item with Deleted content
 * 2: Item with JSON content
 * 3: Item with Binary content
 * 4: Item with String content
 * 5: Item with Embed content (for richtext content)
 * 6: Item with Format content (a formatting marker for richtext content)
 * 7: Item with Type
 */

import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as binary from 'lib0/binary'
import * as error from 'lib0/error'
import * as map from 'lib0/map'
import * as math from 'lib0/math'
import * as array from 'lib0/array'

import { getStateVector, StructStore, _originPair } from './StructStore.js'
import { findIndexSS, splitStruct } from './transaction-helpers.js'
import { applyDeleteSet, createIdSet, IdRange, readAndApplyDeleteSet, readIdSet, readIdSetInto, readIdSetOrNull, writeDeleteSetFromStructStore, writeIdSet } from './ids.js'
import { createID, ID } from './ID.js'
import { UpdateDecoderV1, UpdateDecoderV2, IdSetDecoderV1, enableV2KeyDiscard, readSafeVarUint, resetUpdateDecoderV1, resetUpdateDecoderV2, scrubUpdateDecoderV1, scrubUpdateDecoderV2, createSubStreamPool, validateRemainingRawUtf8 } from './UpdateDecoder.js'
import { UpdateEncoderV1, UpdateEncoderV2, IdSetEncoderV1, IdSetEncoderV2, createFastUpdateEncoderV2, isStandardUpdateEncoderV2, writeVarUintFast } from './UpdateEncoder.js'
import { convertUpdateFormat, diffStructsToWriter, LazyStructReader, LazyStructWriter, writeStructToLazyStructWriter, finishLazyStructWriting, markTrustedV2Decoder } from './updates.js'
import { BlockSet, createSingleClientBlockSet, readBlockSetIntoRuns, readUpdateStructs, writeMergedRuns } from './BlockSet.js'
import { Skip, createSkipRaw } from '../structs/Skip.js'
import { Item, getItemOriginClient, getItemOriginClock, getItemRightOriginClient, getItemRightOriginClock } from '../structs/Item.js'
import { GC } from '../structs/GC.js'
import { Doc, defaultGcFilter } from './Doc.js'
import { isDefaultYNodeCallObserver } from './Transaction.js'
import { writeFullClientStructsV2, writeStructs } from './encoding-helpers.js'

/**
 * Internal `UpdateDecoderV2` subclass for trusted in-memory V2 roundtrips (`cloneDoc`,
 * internal `pendingStructs` retries/merges) that must not be rejected by untrusted-input
 * V2 RLE DoS caps.
 */
class TrustedUpdateDecoderV2 extends UpdateDecoderV2 {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    super(decoder)
    markTrustedV2Decoder(this)
    enableV2KeyDiscard(this)
  }
}

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {StructStore} store
 * @param {Map<number,number>} _sm
 *
 * @private
 * @function
 */
export const writeClientsStructs = (encoder, store, _sm) => {
  if (_sm.size === 0 && isStandardUpdateEncoderV2(encoder)) {
    /** @type {Array<[number, Array<GC|Item|Skip>]>} */
    const entries = []
    store.clients.forEach((structs, client) => {
      if (structs.length > 0) {
        entries.push([client, structs])
      }
    })
    writeVarUintFast(encoder.restEncoder, entries.length)
    if (entries.length > 1) {
      entries.sort((a, b) => b[0] - a[0])
    }
    const encV2 = /** @type {UpdateEncoderV2} */ (encoder)
    for (let i = 0; i < entries.length; i++) {
      writeFullClientStructsV2(encV2, entries[i][1], entries[i][0])
    }
    return
  }
  // we filter all valid _sm entries into sm
  const sm = new Map()
  _sm.forEach((clock, client) => {
    // only write if new structs are available
    if (store.getClock(client) > clock) {
      sm.set(client, clock)
    }
  })
  store.clients.forEach((structs, client) => {
    if (!_sm.has(client) && structs.length > 0) {
      sm.set(client, 0)
    }
  })
  // write # states that were updated
  encoding.writeVarUint(encoder.restEncoder, sm.size)
  // Write items with higher client ids first
  // This heavily improves the conflict algorithm.
  array.from(sm.entries()).sort((a, b) => b[0] - a[0]).forEach(([client, clock]) => {
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
    const lastStruct = structs[structs.length - 1]
    writeStructs(encoder, structs, client, [new IdRange(clock, lastStruct._clock + lastStruct.length - clock)])
  })
}

/**
 * Integrate structs from `clientsStructRefs` in topological (causal dependency) order.
 *
 * Uses an iterative DFS over intra-update dependencies (looking up any missing dependency ID
 * directly inside `clientsStructRefs` via `findIndexSS`). Structs whose causal dependencies
 * are missing externally, covered by a `Skip`, cyclic, or transitively blocked on a deferred
 * struct are individually deferred into `restStructs`, allowing independent structs (even from
 * the same client at later clocks) to integrate cleanly.
 *
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @param {BlockSet} clientsStructRefs
 * @param {Set<number> | null} [integratedClients=null]
 * @param {boolean} [trackExactFit=false]
 * @return { null | { update: Uint8Array<ArrayBuffer>, missing: Map<number,number> } }
 *
 * @private
 * @function
 */
const integrateStructs = (transaction, store, clientsStructRefs, integratedClients = null, trackExactFit = false) => {
  // sort them so that we take the higher id first, in case of conflicts the lower id will probably not conflict with the id from the higher user.
  const clientsStructRefsIds = array.from(clientsStructRefs.clients.keys()).sort((a, b) => a - b)
  if (clientsStructRefsIds.length === 0) {
    return null
  }
  const docClientRefs = clientsStructRefs.clients.get(transaction.doc.clientID)
  if (docClientRefs !== undefined) {
    const refs = docClientRefs.refs
    for (let i = docClientRefs.i; i < refs.length; i++) {
      if (refs[i].constructor !== Skip) {
        transaction._clientIdCollision = true
        break
      }
    }
  }
  const getNextStructTarget = () => {
    while (clientsStructRefsIds.length > 0) {
      const nextStructsTarget = /** @type {{i:number,refs:Array<GC|Item|Skip>}} */ (clientsStructRefs.clients.get(clientsStructRefsIds[clientsStructRefsIds.length - 1]))
      if (nextStructsTarget.i < nextStructsTarget.refs.length) {
        return nextStructsTarget
      }
      clientsStructRefsIds.pop()
    }
    return null
  }
  let curStructsTarget = getNextStructTarget()
  if (curStructsTarget === null) {
    return null
  }

  /**
   * @type {Array<Item | GC>}
   */
  const stack = []
  /**
   * Lazy-allocated sets — stay `null` on the common in-order fast path.
   * @type {Set<Item | GC> | null}
   */
  let inStack = null
  /**
   * @type {Set<Item | GC> | null}
   */
  let integratedOutOfOrder = null
  /**
   * @type {Set<Item | GC> | null}
   */
  let deferred = null
  /**
   * @type {Map<number, number> | null}
   */
  let missingSV = null
  /**
   * @type {{ i: number, refs: Array<GC | Item | Skip> } | null}
   */
  let depTarget = null
  let depIdx = -1
  /**
   * Look up a non-Skip struct covering `(client, clock)` inside `clientsStructRefs`.
   * Records owning target and index in `depTarget` / `depIdx` on hit.
   *
   * @param {number} client
   * @param {number} clock
   * @return {Item | GC | null}
   */
  const findStructInUpdate = (client, clock) => {
    const target = clientsStructRefs.clients.get(client)
    if (target === undefined) {
      return null
    }
    const depRefs = target.refs
    const len = depRefs.length
    if (len === 0) {
      return null
    }
    const last = depRefs[len - 1]
    if (clock < depRefs[0]._clock || clock >= last._clock + last.length) {
      return null
    }
    const idx = findIndexSS(depRefs, clock)
    const dep = depRefs[idx]
    if (dep.constructor === Skip) {
      return null
    }
    depTarget = target
    depIdx = idx
    return /** @type {Item | GC} */ (dep)
  }

  // caching the state (high-water clock per client) because it is used very often
  const state = new Map()
  // Call-local scratch ID populated by `getMissing` on dependency miss (avoids per-miss `createID` allocs)
  const missingId = createID(0, 0)

  let allowSoftCatchup = true
  /**
   * Active one-shot sequential catch-up goals stored as 3 parallel stacks to avoid per-push
   * frame object allocations. For every valid Lamport history, `E_causal ∪ E_seq` is a strict
   * DAG, so integrating earlier unread structs of a dependent client before jumping to `dep`
   * eliminates `Skip`-splice storms entirely. If a crafted non-Lamport update introduces an
   * `inStack` cycle through soft edges, `abortSoftCatchup` unwinds to the base hard dependency
   * and switches permanently to pure hard-edge causal DFS.
   *
   * @type {Array<number>}
   */
  const softDepths = []
  /**
   * @type {Array<{ i: number, refs: Array<GC | Item | Skip> }>}
   */
  const softTargets = []
  /**
   * @type {Array<number>}
   */
  const softTargetIdxs = []

  /**
   * @return {Item | GC}
   */
  const abortSoftCatchup = () => {
    allowSoftCatchup = false
    const baseDepth = softDepths[0]
    softDepths.length = 0
    softTargets.length = 0
    softTargetIdxs.length = 0
    const inStackSet = /** @type {Set<Item | GC>} */ (inStack)
    while (stack.length > baseDepth) {
      inStackSet.delete(/** @type {Item | GC} */ (stack.pop()))
    }
    const next = /** @type {Item | GC} */ (stack.pop())
    inStackSet.delete(next)
    return next
  }

  /**
   * Advance main loop to the next unprocessed non-Skip struct, or return `null` if done.
   * Does not increment `curStructsTarget.i` past the returned struct; `advanceIfAtHead`
   * advances `i` strictly after integration or deferral so soft-catchup aborts never skip
   * an unwound struct.
   *
   * @return {Item | GC | null}
   */
  const nextMainStruct = () => {
    while (curStructsTarget !== null) {
      while (curStructsTarget.i < curStructsTarget.refs.length) {
        const candidate = curStructsTarget.refs[curStructsTarget.i]
        if (
          candidate.constructor === Skip ||
          (integratedOutOfOrder !== null && integratedOutOfOrder.has(/** @type {Item | GC} */ (candidate))) ||
          (deferred !== null && deferred.has(/** @type {Item | GC} */ (candidate)))
        ) {
          curStructsTarget.i++
          continue
        }
        return /** @type {Item | GC} */ (candidate)
      }
      curStructsTarget = getNextStructTarget()
    }
    return null
  }

  /**
   * @return {Item | GC | null}
   */
  const popNext = () => {
    while (softDepths.length > 0 && softDepths[softDepths.length - 1] === stack.length) {
      const top = softDepths.length - 1
      const target = softTargets[top]
      const targetIdx = softTargetIdxs[top]
      while (target.i < targetIdx) {
        const cand = target.refs[target.i]
        if (
          cand.constructor === Skip ||
          (integratedOutOfOrder !== null && integratedOutOfOrder.has(/** @type {Item | GC} */ (cand))) ||
          (deferred !== null && deferred.has(/** @type {Item | GC} */ (cand)))
        ) {
          target.i++
          continue
        }
        if (inStack !== null && inStack.has(/** @type {Item | GC} */ (cand))) {
          return abortSoftCatchup()
        }
        return /** @type {Item | GC} */ (cand)
      }
      softDepths.pop()
      softTargets.pop()
      softTargetIdxs.pop()
    }
    if (stack.length > 0) {
      const next = /** @type {Item | GC} */ (stack.pop())
      if (inStack !== null) {
        inStack.delete(next)
      }
      return next
    }
    return nextMainStruct()
  }

  /**
   * Advance the owning client cursor if `struct` is at its current head `i`.
   *
   * @param {Item | GC} struct
   * @param {number} client
   * @return {boolean}
   */
  const advanceIfAtHead = (struct, client) => {
    const t = stack.length === 0 && softDepths.length === 0
      ? curStructsTarget
      : (softDepths.length > 0 && softDepths[softDepths.length - 1] === stack.length
          ? softTargets[softTargets.length - 1]
          : clientsStructRefs.clients.get(client))
    if (t !== null && t !== undefined && t.i < t.refs.length && t.refs[t.i] === struct) {
      t.i++
      return true
    }
    return false
  }

  /**
   * @type {Item | GC | null}
   */
  let stackHead = nextMainStruct()
  if (stackHead === null) {
    return null
  }
  let startedBatch = false
  if (!store._batchActive) {
    if (store.skips.clients.size > 0) {
      startedBatch = true
    } else {
      let totalIncoming = 0
      for (let i = 0; i < clientsStructRefsIds.length; i++) {
        const br = clientsStructRefs.clients.get(clientsStructRefsIds[i])
        if (br !== undefined) {
          totalIncoming += br.refs.length - br.i
          if (totalIncoming >= 16) {
            startedBatch = true
            break
          }
        }
      }
    }
  }
  if (startedBatch) {
    store.beginBatch(clientsStructRefs.clients)
  }
  try {
    // iterate over all struct readers until we are done
    while (stackHead !== null) {
      if (getMissing(/** @type {any} */ (stackHead), transaction, store, missingId)) {
        const mClient = missingId.client
        const mClock = missingId.clock
        const dep = findStructInUpdate(mClient, mClock)
        if (
          dep === null ||
          dep === stackHead ||
          (mClient === stackHead._client && mClock >= stackHead._clock) ||
          (deferred !== null && deferred.has(dep))
        ) {
          // Externally missing, covered by a Skip, same-client future/self, or blocked on an
          // already-deferred dep — provably un-integrable under any topological order.
          if (missingSV === null) {
            missingSV = new Map()
          }
          const prevClock = missingSV.get(mClient)
          if (prevClock == null || prevClock > mClock) {
            missingSV.set(mClient, mClock)
          }
          if (deferred === null) {
            deferred = new Set()
          }
          deferred.add(stackHead)
          advanceIfAtHead(stackHead, stackHead._client)
        } else if (inStack !== null && inStack.has(dep)) {
          if (softDepths.length > 0) {
            // Cycle involves a soft sequential edge (non-Lamport update): unwind soft catch-up
            // cleanly to the base hard dep and continue in pure hard-edge causal DFS mode.
            stackHead = abortSoftCatchup()
            continue
          }
          // True hard-edge causal cycle.
          if (missingSV === null) {
            missingSV = new Map()
          }
          const prevClock = missingSV.get(mClient)
          if (prevClock == null || prevClock > mClock) {
            missingSV.set(mClient, mClock)
          }
          if (deferred === null) {
            deferred = new Set()
          }
          deferred.add(stackHead)
          advanceIfAtHead(stackHead, stackHead._client)
        } else {
          // Resolve intra-update dependency first, then re-evaluate `stackHead` (which may have
          // additional missing dependencies: origin, rightOrigin, parent).
          if (inStack === null) {
            inStack = new Set()
          }
          stack.push(stackHead)
          inStack.add(stackHead)
          const dt = /** @type {{ i: number, refs: Array<GC | Item | Skip> } | null} */ (depTarget)
          if (allowSoftCatchup && dt !== null && depIdx > dt.i) {
            stack.push(dep)
            inStack.add(dep)
            softDepths.push(stack.length)
            softTargets.push(dt)
            softTargetIdxs.push(depIdx)
            stackHead = popNext()
          } else {
            stackHead = dep
          }
          continue
        }
      } else {
        // All causal dependencies resolved — integrate `stackHead`
        const client = stackHead._client
        let localClock = state.get(client)
        if (localClock === undefined) {
          localClock = store.getClock(client)
        }
        const offset = localClock - stackHead._clock
        if (offset < 0) {
          const skip = createSkipRaw(client, localClock, -offset)
          skip.integrate(transaction, 0)
        }
        stackHead.integrate(transaction, 0)
        state.set(client, math.max(stackHead._clock + stackHead.length, localClock))
        if (integratedClients !== null) {
          integratedClients.add(client)
        }
        if (!advanceIfAtHead(stackHead, client)) {
          if (integratedOutOfOrder === null) {
            integratedOutOfOrder = new Set()
          }
          integratedOutOfOrder.add(stackHead)
        }
      }
      stackHead = popNext()
    }
  } finally {
    if (startedBatch) {
      store.endBatch(trackExactFit)
    }
  }
  if (deferred !== null && deferred.size > 0 && missingSV !== null) {
    /**
     * Group deduplicated deferred structs by client.
     * @type {Map<number, Array<Item | GC>>}
     */
    const deferredByClient = new Map()
    deferred.forEach(struct => {
      map.setIfUndefined(deferredByClient, struct._client, () => /** @type {Array<Item | GC>} */ ([])).push(struct)
    })
    const restStructs = new StructStore()
    deferredByClient.forEach((structs, client) => {
      structs.sort((a, b) => a._clock - b._clock)
      /**
       * @type {Array<Item | GC | Skip>}
       */
      const contiguous = []
      let prevEnd = structs[0]._clock
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i]
        const gap = s._clock - prevEnd
        if (gap > 0) {
          contiguous.push(createSkipRaw(client, prevEnd, gap))
        }
        contiguous.push(s)
        prevEnd = s._clock + s.length
      }
      restStructs.clients.set(client, contiguous)
    })
    const encoder = createFastUpdateEncoderV2(false)
    writeClientsStructs(encoder, restStructs, new Map())
    // write empty deleteset
    encoding.writeVarUint(encoder.restEncoder, 0) // => no need for an extra function call, just write 0 deletes
    return { missing: missingSV, update: encoder.toUint8Array() }
  }
  return null
}

/**
 * Minimal valid 11-byte empty V2 update shell (`[1, 0]` for empty `stringDecoder` sub-stream)
 * used once to lazily construct the pooled `UpdateDecoderV2` instance.
 */
const _v2EmptyShell = new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0])

/**
 * Recursion-safe module-level decoder pool for standard untrusted `applyUpdate` (V1) and
 * `applyUpdateV2` (V2). Never shared with `TrustedUpdateDecoderV2` or custom `YDecoder`
 * subclasses, and always scrubbed + released in `finally` BEFORE entering `ydoc.transact`.
 *
 * @type {UpdateDecoderV1 | null}
 */
let _pooledV1 = null
let _pooledV1InUse = false
/** @type {UpdateDecoderV2 | null} */
let _pooledV2 = null
/** @type {import('./UpdateDecoder.js').SubStreamPool | null} */
let _pooledV2SubPool = null
let _pooledV2InUse = false

/**
 * Reusable scratch `ID` for `getMissing` on the single-client fast path (`getMissing` never
 * invokes user code and never retains `missingOut`).
 */
const _scratchMissingId = createID(0, 0)

/**
 * Verify Lamport clock monotonicity for a single `Item`: an Item can never depend on itself
 * or a future clock of its own client.
 *
 * @param {Item} item
 * @param {number} client
 */
const validateLamportItem = (item, client) => {
  const clock = item._clock
  const hasOrigin = (item.info & binary.BIT8) !== 0
  const hasRightOrigin = (item.info & binary.BIT7) !== 0
  const parent = item.parent
  if (
    (hasOrigin && getItemOriginClient(item) === client && getItemOriginClock(item) >= clock) ||
    (hasRightOrigin && getItemRightOriginClient(item) === client && getItemRightOriginClock(item) >= clock) ||
    (parent instanceof ID && parent.client === client && parent.clock >= clock)
  ) {
    throw error.create('Malformed update: item depends on same-client future or self ID')
  }
}

/**
 * Check whether `doc` has any registered listener on any of the 9 transaction-bearing Doc
 * events (`'load'`, `'sync'`, and `'destroy'` cannot fire during `applyUpdate`).
 *
 * @param {Doc} doc
 * @return {boolean}
 */
const hasAnyDocTxObservers = doc => {
  const obs = doc._observers
  if (obs.size === 0) {
    return false
  }
  /** @type {{ size: number } | undefined} */
  let s
  return (
    ((s = obs.get('beforeAllTransactions')) !== undefined && s.size > 0) ||
    ((s = obs.get('beforeTransaction')) !== undefined && s.size > 0) ||
    ((s = obs.get('beforeObserverCalls')) !== undefined && s.size > 0) ||
    ((s = obs.get('afterTransaction')) !== undefined && s.size > 0) ||
    ((s = obs.get('afterTransactionCleanup')) !== undefined && s.size > 0) ||
    ((s = obs.get('update')) !== undefined && s.size > 0) ||
    ((s = obs.get('updateV2')) !== undefined && s.size > 0) ||
    ((s = obs.get('subdocs')) !== undefined && s.size > 0) ||
    ((s = obs.get('afterAllTransactions')) !== undefined && s.size > 0)
  )
}

/**
 * Check whether any pre-existing root `YNode` in `doc.share` has observers, a live `.delta`
 * cache, a custom renderer, `'delta'` listeners, or active search markers.
 *
 * @param {Doc} doc
 * @return {boolean}
 */
const hasAnyRootNodeObservers = doc => {
  if (doc.share.size === 0) {
    return false
  }
  for (const node of doc.share.values()) {
    if (
      node._aux !== null ||
      node._observers.size > 0 ||
      (node._searchMarker !== null && node._searchMarker.length > 0) ||
      !isDefaultYNodeCallObserver(node._callObserver)
    ) {
      return true
    }
  }
  return false
}

/**
 * Apply already-decoded update structs and optional delete set to `ydoc`, preserving exact
 * atomicity, Lamport validation, `clientID` collision detection, `pendingStructs`/`pendingDs`
 * retry semantics, and `wasEmptyStore` compaction while avoiding `BlockSet`/`IdSet`/`Map`/`Set`
 * allocations on the common single-client in-order incremental sync path.
 *
 * @param {Doc} ydoc
 * @param {Item | GC | Array<GC | Item | Skip> | BlockSet | null} decoded
 * @param {import('./ids.js').IdSet | null} ds
 * @param {any} transactionOrigin
 */
const applyDecodedUpdate = (ydoc, decoded, ds, transactionOrigin) => {
  // Lamport clock monotonicity: validate all decoded Items BEFORE starting a transaction.
  if (decoded !== null) {
    if (decoded.constructor === Item) {
      validateLamportItem(/** @type {Item} */ (decoded), /** @type {Item} */ (decoded)._client)
    } else if (Array.isArray(decoded)) {
      const client = decoded[0]._client
      for (let i = 0; i < decoded.length; i++) {
        const s = decoded[i]
        if (s.constructor === Item) {
          validateLamportItem(/** @type {Item} */ (s), client)
        }
      }
    } else if (decoded.constructor === BlockSet) {
      for (const [client, blockRange] of /** @type {BlockSet} */ (decoded).clients) {
        const refs = blockRange.refs
        for (let i = 0; i < refs.length; i++) {
          const s = refs[i]
          if (s.constructor === Item) {
            validateLamportItem(/** @type {Item} */ (s), client)
          }
        }
      }
    }
  }
  const isTopLevelTx = ydoc._transaction === null && ydoc._transactionCleanups.length === 0
  const txSeqBefore = ydoc._txSeq
  let wasEmptyStore = ydoc.store.clients.size === 0 && ydoc.store.pendingStructs === null
  const canSkipChanged = isTopLevelTx && wasEmptyStore && ydoc.constructor === Doc && ydoc.transact === Doc.prototype.transact && ydoc.get === Doc.prototype.get && ydoc.emit === Doc.prototype.emit && (!ydoc.gc || ydoc.gcFilter === defaultGcFilter) && !hasAnyDocTxObservers(ydoc) && !hasAnyRootNodeObservers(ydoc)
  try {
    ydoc.transact(transaction => {
      // force that transaction.local is set to non-local
      transaction.local = false
      if (canSkipChanged) {
        transaction._skipChanged = true
      }
      let retry = false
      const doc = transaction.doc
      const store = doc.store
      if (!canSkipChanged) {
        wasEmptyStore = store.clients.size === 0 && store.pendingStructs === null
      }
      const pending = store.pendingStructs

      if (decoded !== null) {
        /** @type {BlockSet | null} */
        let bs = decoded.constructor === BlockSet ? /** @type {BlockSet} */ (decoded) : null
        if (bs === null) {
          /** @type {Item | GC | null} */
          let singleBlock = Array.isArray(decoded) ? null : /** @type {Item | GC} */ (decoded)
          /** @type {Array<GC | Item | Skip> | null} */
          let singleRefs = Array.isArray(decoded) ? /** @type {Array<GC | Item | Skip>} */ (decoded) : null
          const client = singleBlock !== null ? singleBlock._client : /** @type {Array<GC | Item | Skip>} */ (singleRefs)[0]._client
          // Zero-knownState overlap check & in-place prefix trim when `!store.skips.clients.has(client)`
          if (!wasEmptyStore) {
            const storeStructs = store.clients.get(client)
            if (storeStructs !== undefined && storeStructs.length > 0) {
              const last = storeStructs[storeStructs.length - 1]
              const storeClock = last._clock + last.length
              const firstClock = singleBlock !== null ? singleBlock._clock : /** @type {Array<GC | Item | Skip>} */ (singleRefs)[0]._clock
              if (firstClock < storeClock) {
                if (!store.skips.clients.has(client)) {
                  if (singleBlock !== null) {
                    if (singleBlock._clock + singleBlock.length <= storeClock) {
                      singleBlock = null
                    } else {
                      singleBlock = /** @type {Item | GC} */ (splitStruct(null, singleBlock, storeClock - singleBlock._clock))
                    }
                  } else {
                    const refs = /** @type {Array<GC | Item | Skip>} */ (singleRefs)
                    const len = refs.length
                    let idx = 0
                    while (idx < len && refs[idx]._clock + refs[idx].length <= storeClock) {
                      idx++
                    }
                    if (idx < len && refs[idx]._clock < storeClock) {
                      if (refs[idx].constructor === Skip) {
                        idx++
                      } else {
                        refs[idx] = splitStruct(null, refs[idx], storeClock - refs[idx]._clock)
                      }
                    }
                    while (idx < len && refs[idx].constructor === Skip) {
                      idx++
                    }
                    if (idx >= len) {
                      singleRefs = null
                    } else if (idx === len - 1) {
                      singleBlock = /** @type {Item | GC} */ (refs[idx])
                      singleRefs = null
                    } else if (idx > 0) {
                      singleRefs = refs.slice(idx)
                    }
                  }
                } else {
                  // Client has Skip holes in store: delegate overlap exclusion to BlockSet#exclude
                  bs = createSingleClientBlockSet(client, singleBlock !== null ? [singleBlock] : /** @type {Array<GC | Item | Skip>} */ (singleRefs))
                  singleBlock = null
                  singleRefs = null
                }
              }
            }
          }
          if (bs === null) {
            let didIntegrate = false
            /** @type {{ missing: Map<number, number>, update: Uint8Array<ArrayBuffer> } | null} */
            let restStructs = null
            /** @type {Set<number> | null} */
            let integratedClients = null
            if (singleBlock !== null) {
              if (client === doc.clientID) {
                transaction._clientIdCollision = true
              }
              if (getMissing(/** @type {any} */ (singleBlock), transaction, store, _scratchMissingId)) {
                integratedClients = pending !== null ? new Set() : null
                restStructs = integrateStructs(transaction, store, createSingleClientBlockSet(client, [singleBlock]), integratedClients, false)
              } else {
                const localClock = store.getClock(client)
                if (localClock < singleBlock._clock) {
                  createSkipRaw(client, localClock, singleBlock._clock - localClock).integrate(transaction, 0)
                }
                singleBlock.integrate(transaction, 0)
                didIntegrate = true
              }
            } else if (singleRefs !== null) {
              if (client === doc.clientID) {
                transaction._clientIdCollision = true
              }
              let localClock = store.getClock(client)
              let fallbackIdx = -1
              const startedBatch = !store._batchActive && (singleRefs.length >= 16 || store.skips.clients.size > 0)
              if (startedBatch) {
                store.beginBatch(null, client, singleRefs.length)
              }
              try {
                for (let i = 0; i < singleRefs.length; i++) {
                  const s = singleRefs[i]
                  if (s.constructor === Skip) {
                    continue
                  }
                  if (getMissing(/** @type {any} */ (s), transaction, store, _scratchMissingId)) {
                    fallbackIdx = i
                    break
                  }
                  if (localClock < s._clock) {
                    createSkipRaw(client, localClock, s._clock - localClock).integrate(transaction, 0)
                  }
                  s.integrate(transaction, 0)
                  const endClock = s._clock + s.length
                  if (endClock > localClock) {
                    localClock = endClock
                  }
                  didIntegrate = true
                }
              } finally {
                if (startedBatch) {
                  store.endBatch(canSkipChanged && fallbackIdx < 0)
                }
              }
              if (fallbackIdx >= 0) {
                integratedClients = pending !== null ? new Set() : null
                if (didIntegrate && integratedClients !== null) {
                  integratedClients.add(client)
                }
                restStructs = integrateStructs(transaction, store, createSingleClientBlockSet(client, singleRefs.slice(fallbackIdx)), integratedClients, canSkipChanged && pending === null)
              }
            }
            if (pending !== null) {
              for (const [mClient, mClock] of pending.missing) {
                if (
                  (integratedClients !== null ? integratedClients.has(mClient) : (didIntegrate && mClient === client)) ||
                  (mClock < store.getClock(mClient) && !store.skips.has(mClient, mClock))
                ) {
                  retry = true
                  break
                }
              }
              if (restStructs !== null) {
                for (const [mClient, mClock] of restStructs.missing) {
                  const prevClock = pending.missing.get(mClient)
                  if (prevClock == null || prevClock > mClock) {
                    pending.missing.set(mClient, mClock)
                  }
                }
                pending.update = mergeUpdatesV2([pending.update, restStructs.update], TrustedUpdateDecoderV2)
              }
            } else {
              store.pendingStructs = restStructs
            }
          }
        }
        if (bs !== null) {
          if (!wasEmptyStore) {
            /** @type {import('./ids.js').IdSet | null} */
            let knownState = null
            for (const [client, blockRange] of bs.clients) {
              const storeStructs = store.clients.get(client)
              if (storeStructs !== undefined && storeStructs.length > 0 && blockRange.refs.length > 0) {
                const last = storeStructs[storeStructs.length - 1]
                const storeClock = last._clock + last.length
                if (blockRange.refs[0]._clock < storeClock) {
                  if (knownState === null) {
                    knownState = createIdSet()
                  }
                  knownState.add(client, 0, storeClock)
                  const skipsForClient = store.skips.clients.get(client)
                  if (skipsForClient !== undefined) {
                    const skipRanges = skipsForClient.getIds()
                    for (let k = 0; k < skipRanges.length; k++) {
                      const idrange = skipRanges[k]
                      knownState.delete(client, idrange.clock, idrange.len)
                    }
                  }
                }
              }
            }
            if (knownState !== null) {
              bs.exclude(knownState)
            }
          }
          /** @type {Set<number> | null} */
          const integratedClients = pending !== null ? new Set() : null
          const restStructs = integrateStructs(transaction, store, bs, integratedClients, canSkipChanged && pending === null)
          if (pending !== null) {
            for (const [client, clock] of pending.missing) {
              if (
                /** @type {Set<number>} */ (integratedClients).has(client) ||
                (clock < store.getClock(client) && !store.skips.has(client, clock))
              ) {
                retry = true
                break
              }
            }
            if (restStructs) {
              for (const [client, clock] of restStructs.missing) {
                const mclock = pending.missing.get(client)
                if (mclock == null || mclock > clock) {
                  pending.missing.set(client, clock)
                }
              }
              pending.update = mergeUpdatesV2([pending.update, restStructs.update], TrustedUpdateDecoderV2)
            }
          } else {
            store.pendingStructs = restStructs
          }
        }
      }

      const dsRest = ds !== null ? applyDeleteSet(ds, transaction, store) : null
      if (store.pendingDs) {
        // @todo we could make a lower-bound state-vector check as we do above
        const pendingDSUpdate = new UpdateDecoderV2(decoding.createDecoder(store.pendingDs))
        readSafeVarUint(pendingDSUpdate.restDecoder) // read 0 structs, because we only encode deletes in pendingdsupdate
        const dsRest2 = readAndApplyDeleteSet(pendingDSUpdate, transaction, store)
        if (dsRest && dsRest2) {
          // case 1: ds1 != null && ds2 != null
          store.pendingDs = mergeUpdatesV2([dsRest, dsRest2])
        } else {
          // case 2: ds1 != null
          // case 3: ds2 != null
          // case 4: ds1 == null && ds2 == null
          store.pendingDs = dsRest || dsRest2
        }
      } else {
        // Either dsRest == null && pendingDs == null OR dsRest != null
        store.pendingDs = dsRest
      }

      if (retry) {
        const update = /** @type {{update: Uint8Array}} */ (store.pendingStructs).update
        store.pendingStructs = null
        applyUpdateV2(transaction.doc, update, undefined, TrustedUpdateDecoderV2)
      }
    }, transactionOrigin, false)
    if (wasEmptyStore && ydoc._transaction === null && ydoc._transactionCleanups.length === 0) {
      const exactArrs = ydoc._txSeq === txSeqBefore + 1 ? ydoc.store._exactFitArrs : null
      const exactLens = exactArrs !== null ? ydoc.store._exactFitLens : null
      ydoc.store.clients.forEach((structs, client) => {
        if (structs.length >= 64) {
          if (
            exactArrs !== null &&
            exactArrs.get(client) === structs &&
            exactLens !== null &&
            exactLens.get(client) === structs.length
          ) {
            return
          }
          ydoc.store.clients.set(client, structs.slice())
        }
      })
    }
  } finally {
    if (isTopLevelTx) {
      ydoc.store._exactFitArrs = null
      ydoc.store._exactFitLens = null
    }
  }
}

/**
 * Read and apply a document update.
 *
 * This function has the same effect as `applyUpdate` but accepts a decoder.
 *
 * @param {decoding.Decoder} decoder
 * @param {Doc} ydoc
 * @param {any} [transactionOrigin] This will be stored on `transaction.origin` and `.on('update', (update, origin))`
 * @param {UpdateDecoderV1 | UpdateDecoderV2} [structDecoder]
 *
 * @function
 */
export const readUpdateV2 = (decoder, ydoc, transactionOrigin, structDecoder) => {
  if (structDecoder === undefined) {
    const v2 = new UpdateDecoderV2(decoder)
    enableV2KeyDiscard(v2)
    structDecoder = v2
  }
  // Decode the full update (both structs and delete set) before starting a transaction or
  // mutating `doc.store`, so malformed/truncated updates fail atomically without partial state.
  const decoded = readUpdateStructs(structDecoder)
  const ds = readIdSetOrNull(structDecoder)
  // Release decoder references (including V2's upfront stringDecoder.str & sub-stream views)
  // before ydoc.transact / integrateStructs so young-gen GC can reclaim them immediately.
  structDecoder = /** @type {any} */ (null)
  decoder = /** @type {any} */ (null)
  applyDecodedUpdate(ydoc, decoded, ds, transactionOrigin)
}

/**
 * Read and apply a document update.
 *
 * This function has the same effect as `applyUpdate` but accepts a decoder.
 *
 * @param {decoding.Decoder} decoder
 * @param {Doc} ydoc
 * @param {any} [transactionOrigin] This will be stored on `transaction.origin` and `.on('update', (update, origin))`
 *
 * @function
 */
export const readUpdate = (decoder, ydoc, transactionOrigin) => readUpdateV2(decoder, ydoc, transactionOrigin, new UpdateDecoderV1(decoder))

/**
 * Apply a document update created by, for example, `y.on('update', update => ..)` or `update = encodeStateAsUpdate()`.
 *
 * This function has the same effect as `readUpdate` but accepts an Uint8Array instead of a Decoder.
 *
 * @param {Doc} ydoc
 * @param {Uint8Array} update
 * @param {any} [transactionOrigin] This will be stored on `transaction.origin` and `.on('update', (update, origin))`
 * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} [YDecoder]
 *
 * @function
 */
export const applyUpdateV2 = (ydoc, update, transactionOrigin, YDecoder = UpdateDecoderV2) => {
  if (YDecoder === UpdateDecoderV1 && !_pooledV1InUse) {
    _pooledV1InUse = true
    let decoded = null
    let ds = null
    const dec = _pooledV1 ?? (_pooledV1 = new UpdateDecoderV1(decoding.createDecoder(update)))
    try {
      resetUpdateDecoderV1(dec, update)
      decoded = readUpdateStructs(dec)
      ds = readIdSetOrNull(dec)
    } finally {
      scrubUpdateDecoderV1(dec)
      _pooledV1InUse = false
    }
    applyDecodedUpdate(ydoc, decoded, ds, transactionOrigin)
    return
  }
  if (YDecoder === UpdateDecoderV2 && !_pooledV2InUse) {
    _pooledV2InUse = true
    let decoded = null
    let ds = null
    if (_pooledV2 === null) {
      _pooledV2 = new UpdateDecoderV2(decoding.createDecoder(_v2EmptyShell))
      _pooledV2SubPool = createSubStreamPool()
    }
    const dec = _pooledV2
    try {
      resetUpdateDecoderV2(dec, update, _pooledV2SubPool, true)
      enableV2KeyDiscard(dec)
      decoded = readUpdateStructs(dec)
      ds = readIdSetOrNull(dec)
      validateRemainingRawUtf8(dec)
    } finally {
      scrubUpdateDecoderV2(dec)
      _pooledV2InUse = false
    }
    applyDecodedUpdate(ydoc, decoded, ds, transactionOrigin)
    return
  }
  const decoder = decoding.createDecoder(update)
  readUpdateV2(decoder, ydoc, transactionOrigin, YDecoder === UpdateDecoderV2 ? undefined : new YDecoder(decoder))
}

/**
 * Apply a document update created by, for example, `y.on('update', update => ..)` or `update = encodeStateAsUpdate()`.
 *
 * This function has the same effect as `readUpdate` but accepts an Uint8Array instead of a Decoder.
 *
 * @param {Doc} ydoc
 * @param {Uint8Array} update
 * @param {any} [transactionOrigin] This will be stored on `transaction.origin` and `.on('update', (update, origin))`
 *
 * @function
 */
export const applyUpdate = (ydoc, update, transactionOrigin) => applyUpdateV2(ydoc, update, transactionOrigin, UpdateDecoderV1)

/**
 * Write all the document as a single update message. If you specify the state of the remote client (`targetStateVector`) it will
 * only write the operations that are missing.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {Doc} doc
 * @param {Map<number,number>} [targetStateVector] The state of the target that receives the update. Leave empty to write all known structs
 *
 * @function
 */
export const writeStateAsUpdate = (encoder, doc, targetStateVector = new Map()) => {
  writeClientsStructs(encoder, doc.store, targetStateVector)
  writeDeleteSetFromStructStore(encoder, doc.store)
}

/**
 * Write all the document as a single update message that can be applied on the remote document. If you specify the state of the remote client (`targetState`) it will
 * only write the operations that are missing.
 *
 * Use `writeStateAsUpdate` instead if you are working with lib0/encoding.js#Encoder
 *
 * @param {Doc} doc
 * @param {Uint8Array} [encodedTargetStateVector] The state of the target that receives the update. Leave empty to write all known structs
 * @param {UpdateEncoderV1 | UpdateEncoderV2} [encoder]
 * @return {Uint8Array<ArrayBuffer>}
 *
 * @function
 */
export const encodeStateAsUpdateV2 = (doc, encodedTargetStateVector = new Uint8Array([0]), encoder) => {
  if (encoder === undefined) {
    let largeHint = doc.store.clients.size >= 8
    if (!largeHint) {
      for (const structs of doc.store.clients.values()) {
        if (structs.length >= 256) {
          largeHint = true
          break
        }
      }
    }
    encoder = createFastUpdateEncoderV2(largeHint)
  }
  const targetStateVector = decodeStateVector(encodedTargetStateVector)
  writeStateAsUpdate(encoder, doc, targetStateVector)
  const updates = [encoder.toUint8Array()]
  // also add the pending updates (if there are any)
  if (doc.store.pendingDs) {
    updates.push(doc.store.pendingDs)
  }
  if (doc.store.pendingStructs) {
    updates.push(diffUpdateV2(doc.store.pendingStructs.update, encodedTargetStateVector, TrustedUpdateDecoderV2))
  }
  if (updates.length > 1) {
    if (encoder instanceof UpdateEncoderV1) {
      return mergeUpdates(updates.map((update, i) => i === 0 ? update : convertUpdateFormat(update, x => x, TrustedUpdateDecoderV2, UpdateEncoderV1)))
    } else if (encoder instanceof UpdateEncoderV2) {
      return mergeUpdatesV2(updates, encoder.constructor === UpdateEncoderV2 ? TrustedUpdateDecoderV2 : UpdateDecoderV2)
    }
  }
  return updates[0]
}

/**
 * Write all the document as a single update message that can be applied on the remote document. If you specify the state of the remote client (`targetState`) it will
 * only write the operations that are missing.
 *
 * Use `writeStateAsUpdate` instead if you are working with lib0/encoding.js#Encoder
 *
 * @param {Doc} doc
 * @param {Uint8Array} [encodedTargetStateVector] The state of the target that receives the update. Leave empty to write all known structs
 * @return {Uint8Array<ArrayBuffer>}
 *
 * @function
 */
export const encodeStateAsUpdate = (doc, encodedTargetStateVector) => encodeStateAsUpdateV2(doc, encodedTargetStateVector, new UpdateEncoderV1())

/**
 * Read state vector from Decoder and return as Map
 *
 * @param {IdSetDecoderV1 | IdSetDecoderV2} decoder
 * @return {Map<number,number>} Maps `client` to the number next expected `clock` from that client.
 *
 * @function
 */
export const readStateVector = decoder => {
  const ss = new Map()
  const restDecoder = decoder.restDecoder
  const ssLength = readSafeVarUint(restDecoder)
  if (ssLength * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  for (let i = 0; i < ssLength; i++) {
    const client = readSafeVarUint(restDecoder)
    const clock = readSafeVarUint(restDecoder)
    if (ss.has(client)) {
      throw error.unexpectedCase()
    }
    ss.set(client, clock)
  }
  return ss
}

/**
 *
 * This function works similarly to `readUpdateV2`.
 *
 * @param {Array<Uint8Array<ArrayBuffer>>} updates
 * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} [YDecoder]
 * @param {typeof UpdateEncoderV1 | typeof UpdateEncoderV2} [YEncoder]
 * @return {Uint8Array<ArrayBuffer>}
 */
export const mergeUpdatesV2 = (updates, YDecoder = UpdateDecoderV2, YEncoder = UpdateEncoderV2) => {
  const n = updates.length
  if (n === 1) {
    return updates[0]
  } else if (n === 0) {
    const updateEncoder = new YEncoder()
    encoding.writeVarUint(updateEncoder.restEncoder, 0)
    encoding.writeVarUint(updateEncoder.restEncoder, 0)
    return updateEncoder.toUint8Array()
  }
  /** @type {Map<number, Array<Array<GC | Item | Skip>>>} */
  const runsByClient = new Map()
  /** @type {Set<number>} */
  const seenClients = new Set()
  /** @type {Map<number, number> | null} */
  let clientCache = null
  /** @type {import('./ids.js').IdSet | null} */
  let mergedDs = null
  const reuseV2 = YDecoder === UpdateDecoderV2
  const reuseV1 = YDecoder === UpdateDecoderV1
  const subPool = reuseV2 && n >= 4 ? createSubStreamPool() : null
  /** @type {UpdateDecoderV1 | UpdateDecoderV2 | null} */
  let reusedDec = null
  // Stream each update directly into `runsByClient` and `mergedDs`, reusing the decoder wrapper
  // and pooled small V2 sub-stream views across updates with zero throwaway BlockSet/IdSet/Map churn.
  let totalInputBytes = 0
  for (let i = 0; i < n; i++) {
    const u = updates[i]
    totalInputBytes += u.byteLength
    let dec
    if (reuseV2) {
      if (reusedDec === null) {
        reusedDec = new UpdateDecoderV2(decoding.createDecoder(_v2EmptyShell))
      }
      resetUpdateDecoderV2(/** @type {UpdateDecoderV2} */ (reusedDec), u, subPool, true)
      dec = reusedDec
    } else if (reuseV1) {
      if (reusedDec === null) {
        reusedDec = new UpdateDecoderV1(decoding.createDecoder(u))
      } else {
        resetUpdateDecoderV1(/** @type {UpdateDecoderV1} */ (reusedDec), u)
      }
      dec = reusedDec
    } else {
      dec = new YDecoder(decoding.createDecoder(u))
    }
    clientCache = readBlockSetIntoRuns(dec, runsByClient, seenClients, clientCache)
    mergedDs = readIdSetInto(dec, mergedDs, seenClients)
    if (reuseV2) {
      validateRemainingRawUtf8(/** @type {UpdateDecoderV2} */ (dec))
    }
  }
  const updateEncoder = YEncoder === UpdateEncoderV2 ? createFastUpdateEncoderV2(n >= 4 || totalInputBytes >= 4096) : new YEncoder()
  writeMergedRuns(updateEncoder, runsByClient)
  if (mergedDs === null || mergedDs.clients.size === 0) {
    encoding.writeVarUint(updateEncoder.restEncoder, 0)
  } else {
    writeIdSet(updateEncoder, mergedDs)
  }
  return updateEncoder.toUint8Array()
}

/**
 * @param {Array<Uint8Array<ArrayBuffer>>} updates
 * @return {Uint8Array<ArrayBuffer>}
 */
export const mergeUpdates = updates => mergeUpdatesV2(updates, UpdateDecoderV1, UpdateEncoderV1)

/**
 * @deprecated
 * @param {Uint8Array} update
 * @param {Uint8Array} sv
 * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} [YDecoder]
 * @param {typeof UpdateEncoderV1 | typeof UpdateEncoderV2} [YEncoder]
 */
export const diffUpdateV2 = (update, sv, YDecoder = UpdateDecoderV2, YEncoder = UpdateEncoderV2) => {
  const state = decodeStateVector(sv)
  const encoder = YEncoder === UpdateEncoderV2 ? createFastUpdateEncoderV2(update.length >= 4096) : new YEncoder()
  const lazyStructWriter = new LazyStructWriter(encoder)
  /** @type {UpdateDecoderV1 | UpdateDecoderV2} */
  let decoder
  if (YDecoder === UpdateDecoderV2) {
    const rawDec = new UpdateDecoderV2(decoding.createDecoder(_v2EmptyShell))
    resetUpdateDecoderV2(rawDec, update, null, true, true)
    enableV2KeyDiscard(rawDec)
    decoder = rawDec
  } else {
    decoder = new YDecoder(decoding.createDecoder(update))
  }
  if (!diffStructsToWriter(decoder, state, lazyStructWriter)) {
    const reader = new LazyStructReader(decoder, false)
    while (reader.curr) {
      const curr = reader.curr
      const currClient = curr._client
      const svClock = state.get(currClient) || 0
      if (reader.curr.constructor === Skip) {
        // the first written struct shouldn't be a skip
        reader.next()
        continue
      }
      if (curr._clock + curr.length > svClock) {
        writeStructToLazyStructWriter(lazyStructWriter, curr, math.max(svClock - curr._clock, 0), 0)
        reader.next()
        while (reader.curr && reader.curr._client === currClient) {
          writeStructToLazyStructWriter(lazyStructWriter, reader.curr, 0, 0)
          reader.next()
        }
      } else {
        // read until something new comes up
        while (reader.curr && reader.curr._client === currClient && reader.curr._clock + reader.curr.length <= svClock) {
          reader.next()
        }
      }
    }
  }
  finishLazyStructWriting(lazyStructWriter)
  // write ds
  const ds = readIdSet(decoder)
  writeIdSet(encoder, ds)
  if (YDecoder === UpdateDecoderV2) {
    validateRemainingRawUtf8(/** @type {UpdateDecoderV2} */ (decoder))
  }
  return encoder.toUint8Array()
}

/**
 * @deprecated
 * @todo remove this in favor of intersectupdate
 *
 * @param {Uint8Array<ArrayBuffer>} update
 * @param {Uint8Array<ArrayBuffer>} sv
 */
export const diffUpdate = (update, sv) => diffUpdateV2(update, sv, UpdateDecoderV1, UpdateEncoderV1)

/**
 * Read decodedState and return State as Map.
 *
 * @param {Uint8Array} decodedState
 * @return {Map<number,number>} Maps `client` to the number next expected `clock` from that client.
 *
 * @function
 */
// export const decodeStateVectorV2 = decodedState => readStateVector(new DSDecoderV2(decoding.createDecoder(decodedState)))

/**
 * Read decodedState and return State as Map.
 *
 * @param {Uint8Array} decodedState
 * @return {Map<number,number>} Maps `client` to the number next expected `clock` from that client.
 *
 * @function
 */
export const decodeStateVector = decodedState => readStateVector(new IdSetDecoderV1(decoding.createDecoder(decodedState)))

/**
 * @param {IdSetEncoderV1 | IdSetEncoderV2} encoder
 * @param {Map<number,number>} sv
 * @function
 */
export const writeStateVector = (encoder, sv) => {
  encoding.writeVarUint(encoder.restEncoder, sv.size)
  array.from(sv.entries()).sort((a, b) => b[0] - a[0]).forEach(([client, clock]) => {
    encoding.writeVarUint(encoder.restEncoder, client) // @todo use a special client decoder that is based on mapping
    encoding.writeVarUint(encoder.restEncoder, clock)
  })
  return encoder
}

/**
 * @param {IdSetEncoderV1 | IdSetEncoderV2} encoder
 * @param {Doc} doc
 *
 * @function
 */
export const writeDocumentStateVector = (encoder, doc) => writeStateVector(encoder, getStateVector(doc.store))

/**
 * Encode State as Uint8Array.
 *
 * @param {Doc|Map<number,number>} doc
 * @param {IdSetEncoderV1 | IdSetEncoderV2} [encoder]
 * @return {Uint8Array<ArrayBuffer>}
 *
 * @function
 */
export const encodeStateVectorV2 = (doc, encoder = new IdSetEncoderV2()) => {
  if (doc instanceof Map) {
    writeStateVector(encoder, doc)
  } else {
    writeDocumentStateVector(encoder, doc)
  }
  return encoder.toUint8Array()
}

/**
 * Encode State as Uint8Array.
 *
 * @param {Doc|Map<number,number>} doc
 * @return {Uint8Array<ArrayBuffer>}
 *
 * @function
 */
export const encodeStateVector = doc => encodeStateVectorV2(doc, new IdSetEncoderV1())

/**
 * Check for a missing causal dependency, writing its `(client, clock)` into `missingOut` and
 * returning `true` if missing; otherwise resolve `left`/`right`/`parent` and return `false`.
 *
 * @param {Item} struct
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @param {ID} missingOut
 * @return {boolean}
 */
const getMissing = (struct, transaction, store, missingOut) => {
  if (struct.constructor !== Item) return false
  // we may not access these variables anymore after they have been written!
  const hasOrigin = (struct.info & binary.BIT8) !== 0
  const hasRightOrigin = (struct.info & binary.BIT7) !== 0
  const parent = struct.parent
  const hasParentId = parent != null && parent.constructor === ID
  if (!hasParentId) {
    if (hasOrigin) {
      const sInfo = struct.info
      if (!hasRightOrigin) {
        let originClient
        let originClock
        if ((sInfo & 4096) !== 0) {
          originClient = struct._client
          originClock = /** @type {number} */ (struct._origins)
        } else if ((sInfo & 0x38800) === 0) {
          const oid = /** @type {ID} */ (struct._origins)
          originClient = oid.client
          originClock = oid.clock
        } else {
          originClient = getItemOriginClient(struct)
          originClock = getItemOriginClock(struct)
        }
        const left = store._resolveCleanEndRaw(transaction, originClient, originClock)
        if (left === null) {
          missingOut.client = originClient
          missingOut.clock = originClock
          return true
        }
        struct.left = /** @type {Item} */ (left)
        if (left.constructor === GC) {
          struct.parent = null
        } else if (parent == null) {
          struct.parent = /** @type {Item} */ (left).parent
          if (((/** @type {Item} */ (left).info | struct.info) & binary.BIT10) !== 0) {
            struct.parentSub = /** @type {Item} */ (left).parentSub
          }
        } else if (typeof parent === 'string') {
          struct.parent = transaction.doc.get(parent)
        }
        return false
      }
      let originClient
      let originClock
      let rightOriginClient
      let rightOriginClock
      if ((sInfo & 0x3a800) === 0) {
        // Neither ORIGIN_IMPLICIT (2048), RIGHT_IMPLICIT (8192), nor BIT16..BIT18 (0x38000) — 100% of unintegrated items
        if ((sInfo & 4096) !== 0) {
          const v = /** @type {number} */ (struct._origins)
          const clk = struct._clock
          originClient = struct._client
          originClock = clk - (v & 0x7ff)
          rightOriginClient = originClient
          rightOriginClock = clk - (v >>> 11)
        } else {
          const pair = /** @type {import('../structs/Item.js').OriginPair} */ (struct._origins)
          originClient = pair.oc
          originClock = pair.ok
          rightOriginClient = pair.rc
          rightOriginClock = pair.rk
        }
      } else {
        originClient = getItemOriginClient(struct)
        originClock = getItemOriginClock(struct)
        rightOriginClient = getItemRightOriginClient(struct)
        rightOriginClock = getItemRightOriginClock(struct)
      }
      if (!store._resolveOriginsPairRaw(transaction, originClient, originClock, rightOriginClient, rightOriginClock, missingOut)) {
        return true
      }
      const left = /** @type {Item | GC} */ (_originPair.left)
      const right = /** @type {Item | GC} */ (_originPair.right)
      _originPair.left = null
      _originPair.right = null
      struct.left = /** @type {Item} */ (left)
      struct.right = /** @type {Item} */ (right)
      if (left.constructor === GC || right.constructor === GC) {
        struct.parent = null
      } else if (parent == null) {
        if (left.constructor === Item) {
          struct.parent = /** @type {Item} */ (left).parent
          if (((/** @type {Item} */ (left).info | struct.info) & binary.BIT10) !== 0) {
            struct.parentSub = /** @type {Item} */ (left).parentSub
          }
        } else if (right.constructor === Item) {
          struct.parent = /** @type {Item} */ (right).parent
          if (((/** @type {Item} */ (right).info | struct.info) & binary.BIT10) !== 0) {
            struct.parentSub = /** @type {Item} */ (right).parentSub
          }
        }
      } else if (typeof parent === 'string') {
        struct.parent = transaction.doc.get(parent)
      }
      return false
    }
    if (hasRightOrigin) {
      const rightOriginClient = getItemRightOriginClient(struct)
      const rightOriginClock = getItemRightOriginClock(struct)
      const right = store._resolveCleanStartRaw(transaction, rightOriginClient, rightOriginClock)
      if (right === null) {
        missingOut.client = rightOriginClient
        missingOut.clock = rightOriginClock
        return true
      }
      struct.right = /** @type {Item} */ (right)
      if (right.constructor === GC) {
        struct.parent = null
      } else if (parent == null) {
        struct.parent = /** @type {Item} */ (right).parent
        if (((/** @type {Item} */ (right).info | struct.info) & binary.BIT10) !== 0) {
          struct.parentSub = /** @type {Item} */ (right).parentSub
        }
      } else if (typeof parent === 'string') {
        struct.parent = transaction.doc.get(parent)
      }
      return false
    }
    if (typeof parent === 'string') {
      struct.parent = transaction.doc.get(parent)
    }
    return false
  }
  const pid = /** @type {ID} */ (parent)
  if (!hasOrigin && !hasRightOrigin) {
    const parentItem = store._getNonSkipRaw(pid.client, pid.clock)
    if (parentItem === null) {
      missingOut.client = pid.client
      missingOut.clock = pid.clock
      return true
    }
    if (parentItem.constructor === GC) {
      struct.parent = null
    } else {
      struct.parent = /** @type {ContentType} */ (/** @type {Item} */ (parentItem)._content).type
    }
    return false
  }
  // Rare synthetic combo: `(hasOrigin || hasRightOrigin) && hasParentId`.
  // Verify all present dependencies read-only in exact `origin -> rightOrigin -> parent`
  // priority BEFORE performing any split (zero dirty splits!).
  const originClient = hasOrigin ? getItemOriginClient(struct) : 0
  const originClock = hasOrigin ? getItemOriginClock(struct) : 0
  const rightOriginClient = hasRightOrigin ? getItemRightOriginClient(struct) : 0
  const rightOriginClock = hasRightOrigin ? getItemRightOriginClock(struct) : 0
  if (hasOrigin && !store.hasNonSkipRaw(originClient, originClock)) {
    missingOut.client = originClient
    missingOut.clock = originClock
    return true
  }
  if (hasRightOrigin && !store.hasNonSkipRaw(rightOriginClient, rightOriginClock)) {
    missingOut.client = rightOriginClient
    missingOut.clock = rightOriginClock
    return true
  }
  const parentItem = store._getNonSkipRaw(pid.client, pid.clock)
  if (parentItem === null) {
    missingOut.client = pid.client
    missingOut.clock = pid.clock
    return true
  }
  if (hasOrigin) {
    const left = /** @type {Item | GC} */ (store._resolveCleanEndRaw(transaction, originClient, originClock))
    struct.left = /** @type {Item} */ (left)
  }
  if (hasRightOrigin) {
    const right = /** @type {Item | GC} */ (store._resolveCleanStartRaw(transaction, rightOriginClient, rightOriginClock))
    struct.right = /** @type {Item} */ (right)
  }
  if ((struct.left && struct.left.constructor === GC) || (struct.right && struct.right.constructor === GC)) {
    struct.parent = null
  } else if (parentItem.constructor === GC) {
    struct.parent = null
  } else {
    struct.parent = /** @type {ContentType} */ (/** @type {Item} */ (parentItem)._content).type
  }
  return false
}

/**
 * @param {Uint8Array} update
 * @param {import('./Doc.js').DocOpts} opts
 */
export const createDocFromUpdate = (update, opts = {}) => {
  const ydoc = new Doc(opts)
  applyUpdate(ydoc, update)
  return ydoc
}

/**
 * @param {Uint8Array} update
 * @param {import('./Doc.js').DocOpts} opts
 */
export const createDocFromUpdateV2 = (update, opts = {}) => {
  const ydoc = new Doc(opts)
  applyUpdateV2(ydoc, update)
  return ydoc
}

/**
 * Create a copy of `ydoc` in exactly its state — including what it has received but cannot
 * integrate yet.
 *
 * Only the integrated content is encoded and applied; the pending structs and deletes are carried
 * over as they are. Encoding them into the same update (as `encodeStateAsUpdate` does) is not
 * faithful: a pending struct that lies inside a gap of its client merges with that client's
 * integrated structs behind the gap, and the clone would defer those too.
 *
 * @param {Doc} ydoc
 * @param {import('./Doc.js').DocOpts} [opts]
 */
export const cloneDoc = (ydoc, opts) => {
  const clone = new Doc(opts)
  const encoder = createFastUpdateEncoderV2(ydoc.store.clients.size > 0)
  writeStateAsUpdate(encoder, ydoc)
  applyUpdateV2(clone, encoder.toUint8Array(), undefined, TrustedUpdateDecoderV2)
  const { pendingStructs, pendingDs } = ydoc.store
  // the pending updates are never mutated, only replaced — share them; `missing` is mutated
  if (pendingStructs !== null) clone.store.pendingStructs = { missing: new Map(pendingStructs.missing), update: pendingStructs.update }
  if (pendingDs !== null) clone.store.pendingDs = pendingDs
  return clone
}
