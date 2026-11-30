import * as encoding from 'lib0/encoding'
import * as math from 'lib0/math'
import * as array from 'lib0/array'

import { findIndexSS } from './transaction-helpers.js'
import { createSkipRaw } from '../structs/Skip.js'
import { writeItemWithStringOverride } from '../structs/Item.js'
import { writeIdSet } from './ids.js'

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {Array<GC|Item|Skip>} structs All structs by `client`
 * @param {number} client
 * @param {Array<IdRange>} idranges
 * @param {Transaction | null} [transaction]
 *
 * @function
 */
export const writeStructs = (encoder, structs, client, idranges, transaction = null) => {
  if (structs.length === 0) return
  let structsToWrite = 0 // this accounts for the skips
  /**
   * @type {Array<{ start: number, end: number, startClock: number, endClock: number }>}
   */
  const indexRanges = []
  const firstPossibleClock = structs[0]._clock
  const lastStruct = array.last(structs)
  const lastPossibleClock = lastStruct._clock + lastStruct.length
  idranges.forEach(idrange => {
    const startClock = math.max(idrange.clock, firstPossibleClock)
    const endClock = math.min(idrange.clock + idrange.len, lastPossibleClock)
    if (startClock >= endClock) return // structs for this range do not exist
    // inclusive start
    const start = findIndexSS(structs, startClock)
    // exclusive end
    const end = findIndexSS(structs, endClock - 1) + 1
    if (indexRanges.length > 0 && startClock > indexRanges[indexRanges.length - 1].endClock) {
      structsToWrite++
    }
    structsToWrite += end - start
    indexRanges.push({
      start,
      end,
      startClock,
      endClock
    })
  })
  if (indexRanges.length === 0) return
  // start writing with this clock. this is updated to the next clock that we expect to write
  let clock = indexRanges[0].startClock
  // write # encoded structs
  encoding.writeVarUint(encoder.restEncoder, structsToWrite)
  encoder.writeClient(client)
  // write clock
  encoding.writeVarUint(encoder.restEncoder, clock)
  const tailItem = transaction !== null ? transaction._tailItem : null
  const tailOffset = tailItem !== null ? /** @type {Transaction} */ (transaction)._tailOffset : 0
  const tailStr = tailItem !== null ? /** @type {Transaction} */ (transaction)._tailStr : null
  indexRanges.forEach(indexRange => {
    const skipLen = indexRange.startClock - clock
    if (skipLen > 0) {
      createSkipRaw(client, clock, skipLen).write(encoder, 0)
      clock += skipLen
    }
    for (let i = indexRange.start; i < indexRange.end; i++) {
      const struct = structs[i]
      const structEnd = struct._clock + struct.length
      const offsetEnd = math.max(structEnd - indexRange.endClock, 0)
      const offset = clock - struct._clock
      if (
        tailItem !== null &&
        struct === tailItem &&
        offset === tailOffset &&
        offsetEnd === 0 &&
        tailStr !== null &&
        typeof /** @type {Item} */ (struct)._content === 'string' &&
        struct.length === tailOffset + tailStr.length
      ) {
        writeItemWithStringOverride(/** @type {Item} */ (struct), encoder, offset, tailStr)
      } else {
        struct.write(encoder, offset, offsetEnd)
      }
      clock = structEnd - offsetEnd
    }
  })
}

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {StructStore} store
 * @param {IdSet} idset
 * @param {Transaction | null} [transaction]
 *
 * @todo at the moment this writes the full deleteset range
 *
 * @private
 * @function
 */
export const writeStructsFromIdSet = (encoder, store, idset, transaction = null) => {
  /**
   * @type {Array<[number, Array<GC|Item|Skip>, Array<IdRange>]>}
   */
  const clientEntries = []
  idset.clients.forEach((ids, client) => {
    const structs = store.clients.get(client)
    if (structs == null || structs.length === 0) return
    const idRanges = ids.getIds()
    if (idRanges.length === 0) return
    const firstPossibleClock = structs[0]._clock
    const lastStruct = array.last(structs)
    const lastPossibleClock = lastStruct._clock + lastStruct.length
    if (idRanges.some(idrange => math.max(idrange.clock, firstPossibleClock) < math.min(idrange.clock + idrange.len, lastPossibleClock))) {
      clientEntries.push([client, structs, idRanges])
    }
  })
  // write # states that were updated
  encoding.writeVarUint(encoder.restEncoder, clientEntries.length)
  // Write items with higher client ids first
  // This heavily improves the conflict algorithm.
  clientEntries.sort((a, b) => b[0] - a[0]).forEach(([client, structs, idRanges]) => {
    writeStructs(encoder, structs, client, idRanges, transaction)
  })
}

/**
 * Zero-allocation fast path for encoding a single-client contiguous range `[rClock, rClock + rLen)`
 * directly from `store` without materializing `Transaction#insertSet`, `clientEntries`, `indexRanges`,
 * or sort/forEach closures. Emits exact V1/V2 wire bytes matching `writeStructsFromIdSet`.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {StructStore} store
 * @param {number} client
 * @param {number} rClock
 * @param {number} rLen
 * @param {Transaction} transaction
 */
const writeSingleRangeStructs = (encoder, store, client, rClock, rLen, transaction) => {
  const structs = store.clients.get(client)
  if (structs == null || structs.length === 0) {
    encoding.writeVarUint(encoder.restEncoder, 0)
    return
  }
  const firstPossibleClock = structs[0]._clock
  const lastStruct = structs[structs.length - 1]
  const lastPossibleClock = lastStruct._clock + lastStruct.length
  const startClock = math.max(rClock, firstPossibleClock)
  const endClock = math.min(rClock + rLen, lastPossibleClock)
  if (startClock >= endClock) {
    encoding.writeVarUint(encoder.restEncoder, 0)
    return
  }
  const start = findIndexSS(structs, startClock)
  const end = findIndexSS(structs, endClock - 1) + 1
  encoding.writeVarUint(encoder.restEncoder, 1)
  encoding.writeVarUint(encoder.restEncoder, end - start)
  encoder.writeClient(client)
  encoding.writeVarUint(encoder.restEncoder, startClock)
  const tailItem = transaction._tailItem
  const tailOffset = tailItem !== null ? transaction._tailOffset : 0
  const tailStr = tailItem !== null ? transaction._tailStr : null
  let clock = startClock
  for (let i = start; i < end; i++) {
    const struct = structs[i]
    const structEnd = struct._clock + struct.length
    const offsetEnd = math.max(structEnd - endClock, 0)
    const offset = clock - struct._clock
    if (
      tailItem !== null &&
      struct === tailItem &&
      offset === tailOffset &&
      offsetEnd === 0 &&
      tailStr !== null &&
      typeof /** @type {Item} */ (struct)._content === 'string' &&
      struct.length === tailOffset + tailStr.length
    ) {
      writeItemWithStringOverride(/** @type {Item} */ (struct), encoder, offset, tailStr)
    } else {
      struct.write(encoder, offset, offsetEnd)
    }
    clock = structEnd - offsetEnd
  }
}

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {Transaction} transaction
 *
 * @private
 * @function
 */
export const writeStructsFromTransaction = (encoder, transaction) => {
  const insSet = transaction._insertSet
  if (insSet === null) {
    if (transaction._insClient === -1) {
      encoding.writeVarUint(encoder.restEncoder, 0)
      return
    }
    writeSingleRangeStructs(encoder, transaction.doc.store, transaction._insClient, transaction._insClock, transaction._insLen, transaction)
    return
  }
  writeStructsFromIdSet(encoder, transaction.doc.store, insSet, transaction)
}

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {Transaction} transaction
 * @return {boolean} Whether data was written.
 */
export const writeUpdateMessageFromTransaction = (encoder, transaction) => {
  const ds = transaction._deleteSet
  const hasDeletes = ds !== null && ds.clients.size > 0
  const insSet = transaction._insertSet
  const hasInserts = insSet === null ? transaction._insClient !== -1 : insSet.clients.size > 0
  if (!hasDeletes && !hasInserts) {
    return false
  }
  writeStructsFromTransaction(encoder, transaction)
  if (hasDeletes) {
    writeIdSet(encoder, ds)
  } else {
    encoding.writeVarUint(encoder.restEncoder, 0)
  }
  return true
}
