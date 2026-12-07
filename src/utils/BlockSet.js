import * as binary from 'lib0/binary'
import * as map from 'lib0/map'
import * as array from 'lib0/array'
import * as encoding from 'lib0/encoding'
import * as error from 'lib0/error'
import * as number from 'lib0/number'
import * as math from 'lib0/math'

import { createItemRaw } from '../structs/Item.js'
import { readItemContentRaw } from '../ynode.js'
import { splitStruct } from './transaction-helpers.js'
import { Skip, createSkipRaw } from '../structs/Skip.js'
import { createIdSet, IdRange } from './ids.js'
import {
  sliceStruct,
  getDecoderReadPos,
  getDecoderRemainingBytes,
  isTrustedV2Decoder,
  maxV2BlocksBase,
  maxV2BlocksPerByte,
  maxV2BlocksHard,
  maxV2BlocksHardPerByte,
  v2ContentTypeExtraCost,
  v2BlockBudgetCheckMask,
  v2BlockBudgetCheckStep
} from './updates.js'
import { createGCRaw } from '../structs/GC.js'
import { writeStructs } from './encoding-helpers.js'
import { UpdateDecoderV1, UpdateDecoderV2, isStandardRestDecoder, isDefaultReadInfoV2, hasStandardInfoSubDecoderV2, hasStandardLeftIdSubDecodersV2, hasStandardRightIdSubDecodersV2, hasStandardStringSubDecoderV2, isDefaultReadStringV1, isDefaultReadStringV2, readContentStringV2, readInternedStringV1, readInternedStringV2, readRleUint8, readSafeVarUint, readUintOptRle, readIntDiffOptRle } from './UpdateDecoder.js'

/**
 * Strip leading and trailing `Skip` blocks from `blockRange.refs`; delete `client` from `clients`
 * if no non-`Skip` blocks remain.
 *
 * @param {Map<number, BlockRange>} clients
 * @param {number} client
 * @param {BlockRange} blockRange
 */
const trimBlockRangeSkips = (clients, client, blockRange) => {
  const structs = blockRange.refs
  let firstNonSkip = 0
  while (firstNonSkip < structs.length && structs[firstNonSkip].constructor === Skip) {
    firstNonSkip++
  }
  let lastNonSkip = structs.length
  while (lastNonSkip > firstNonSkip && structs[lastNonSkip - 1].constructor === Skip) {
    lastNonSkip--
  }
  if (firstNonSkip === lastNonSkip) {
    clients.delete(client)
  } else if (firstNonSkip > 0 || lastNonSkip < structs.length) {
    blockRange.refs = structs.slice(firstNonSkip, lastNonSkip)
  }
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder The decoder object to read data from.
 * @param {number} numOfStateUpdates Pre-read client count.
 * @return {BlockSet}
 */
const readBlockSetBody = (decoder, numOfStateUpdates) => {
  const clientRefs = new BlockSet()
  const restDecoder = decoder.restDecoder
  const isV1 = decoder instanceof UpdateDecoderV1
  const stdRest = isV1 && isStandardRestDecoder(decoder)
  const isV2 = !isV1 && decoder instanceof UpdateDecoderV2
  const fastLeftV1 = stdRest && decoder.readLeftID === UpdateDecoderV1.prototype.readLeftID
  const fastLeftV2 = isV2 && decoder.readLeftID === UpdateDecoderV2.prototype.readLeftID && hasStandardLeftIdSubDecodersV2(decoder)
  const fastRightV1 = stdRest && decoder.readRightID === UpdateDecoderV1.prototype.readRightID
  const fastRightV2 = isV2 && decoder.readRightID === UpdateDecoderV2.prototype.readRightID && hasStandardRightIdSubDecodersV2(decoder)
  const isExactV1 = isV1 && decoder.constructor === UpdateDecoderV1
  const isExactV2 = isV2 && decoder.constructor === UpdateDecoderV2
  const fastInfoV2 = isExactV2 && isDefaultReadInfoV2(decoder) && hasStandardInfoSubDecoderV2(decoder)
  const fastStrMode = (isExactV1 && stdRest && isDefaultReadStringV1(/** @type {UpdateDecoderV1} */ (decoder)))
    ? 1
    : ((isExactV2 && isDefaultReadStringV2(/** @type {UpdateDecoderV2} */ (decoder)) && hasStandardStringSubDecoderV2(/** @type {UpdateDecoderV2} */ (decoder))) ? 2 : 0)
  /** @type {Map<number, number> | null} */
  let clientCache = null
  /** @param {number} c */
  const canonClient = c => {
    if (c <= 0x3fffffff) return c
    if (clientCache === null) clientCache = new Map()
    const cached = clientCache.get(c)
    if (cached !== undefined) return cached
    clientCache.set(c, c)
    return c
  }
  const enforceV2Limit = !isV1 && !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxBlocks = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  let lastReadPos = enforceV2Limit ? getDecoderReadPos(decoder) : 0
  let totalBlocks = 0
  let decodedBlocks = 0
  let v2Budget = maxV2BlocksBase
  let v2WindowExtraCost = 0
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfBlocks = readSafeVarUint(restDecoder)
    const client = canonClient(decoder.readClient())
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || clientRefs.clients.has(client)) {
      throw error.unexpectedCase()
    }
    if (isV1) {
      if (numberOfBlocks * 2 > restDecoder.arr.length - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
    } else if (enforceV2Limit) {
      totalBlocks += numberOfBlocks
      if (!(numberOfBlocks >= 0) || !(totalBlocks <= maxBlocks)) {
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfBlocks === 0) {
      continue
    }
    // Pre-size transient decode array as PACKED_ELEMENTS (`fill(null)` avoids V8 HOLEY_ELEMENTS
    // polymorphism with small `[]` clients while eliminating geometric push doublings).
    /**
     * @type {Array<GC|Item|Skip>}
     */
    const refs = (numberOfBlocks >= 64 && numberOfBlocks <= (isV1 ? 262144 : 65536))
      ? new Array(numberOfBlocks).fill(null)
      : []
    clientRefs.clients.set(client, new BlockRange(refs))
    for (let j = 0; j < numberOfBlocks; j++) {
      const info = fastInfoV2 ? readRleUint8(/** @type {UpdateDecoderV2} */ (decoder).infoDecoder) : decoder.readInfo()
      const ref = binary.BITS5 & info
      if (enforceV2Limit) {
        decodedBlocks++
        if (ref === 7) {
          v2WindowExtraCost += v2ContentTypeExtraCost
        }
        if ((decodedBlocks & v2BlockBudgetCheckMask) === 0) {
          const readPos = getDecoderReadPos(decoder)
          const deltaConsumed = readPos - lastReadPos
          lastReadPos = readPos
          v2Budget = math.min(maxV2BlocksBase, v2Budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + v2WindowExtraCost))
          v2WindowExtraCost = 0
          if (!(v2Budget >= 0)) {
            throw error.create('Update exceeds maximum block limit')
          }
        }
      }
      /** @type {GC | Item | Skip} */
      let block
      switch (ref) {
        case 0: { // GC
          const len = decoder.readLen()
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          block = createGCRaw(client, clock, len)
          clock += len
          break
        }
        case 10: { // Skip Block (nothing to apply)
          // @todo we could reduce the amount of checks by adding Skip block to clientRefs so we know that something is missing.
          const len = readSafeVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          block = createSkipRaw(client, clock, len)
          clock += len
          break
        }
        default: { // Item with content
          const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
          const hasOrigin = (info & binary.BIT8) === binary.BIT8
          let originClient = 0
          let originClock = 0
          if (hasOrigin) {
            if (fastLeftV1) {
              originClient = canonClient(readSafeVarUint(restDecoder))
              originClock = readSafeVarUint(restDecoder)
            } else if (fastLeftV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              originClient = canonClient(readUintOptRle(d2.clientDecoder))
              originClock = readIntDiffOptRle(d2.leftClockDecoder)
            } else {
              const oid = decoder.readLeftID()
              originClient = canonClient(oid.client)
              originClock = oid.clock
            }
          }
          const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
          let rightOriginClient = 0
          let rightOriginClock = 0
          if (hasRightOrigin) {
            if (fastRightV1) {
              rightOriginClient = canonClient(readSafeVarUint(restDecoder))
              rightOriginClock = readSafeVarUint(restDecoder)
            } else if (fastRightV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              rightOriginClient = canonClient(readUintOptRle(d2.clientDecoder))
              rightOriginClock = readIntDiffOptRle(d2.rightClockDecoder)
            } else {
              const roid = decoder.readRightID()
              rightOriginClient = canonClient(roid.client)
              rightOriginClock = roid.clock
            }
          }
          // If parent = null and neither left nor right are defined, then we know that `parent` is child of `y`
          // and we read the next string as parentYKey.
          // It indicates how we store/retrieve parent from `y.share`
          let parent = null
          let parentSub = null
          if (cantCopyParentInfo) {
            parent = decoder.readParentInfo()
              ? (fastStrMode === 1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrMode === 2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString()))
              : decoder.readLeftID()
            if ((info & binary.BIT6) === binary.BIT6) {
              parentSub = fastStrMode === 1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrMode === 2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString())
            }
          }
          let content
          if (ref === 4 && fastStrMode === 2) {
            content = readContentStringV2(/** @type {UpdateDecoderV2} */ (decoder))
            if (content.length === 0) {
              throw error.unexpectedCase()
            }
          } else {
            content = readItemContentRaw(decoder, info)
          }
          block = createItemRaw(
            client,
            clock,
            null, // left
            originClient,
            originClock,
            hasOrigin,
            null, // right
            rightOriginClient,
            rightOriginClock,
            hasRightOrigin,
            parent, // parent
            parentSub, // parentSub
            content // item content
          )
          if (block.length <= 0 || block.length > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          clock += block.length
        }
      }
      refs[j] = block
    }
  }
  clientRefs.clients.forEach((blockRange, client) => trimBlockRangeSkips(clientRefs.clients, client, blockRange))
  return clientRefs
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder The decoder object to read data from.
 * @return {BlockSet}
 *
 * @private
 * @function
 */
export const readBlockSet = (decoder) => {
  const restDecoder = decoder.restDecoder
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  return readBlockSetBody(decoder, numOfStateUpdates)
}

/**
 * Decode update structs with a zero-`BlockSet` / zero-`Map` fast path for empty (`0` clients)
 * and single-client (`1` client) incremental sync updates:
 * - returns `null` when no non-`Skip` blocks exist,
 * - returns `Item | GC` directly when a single client has exactly 1 non-`Skip` block,
 * - returns `Array<GC | Item | Skip>` (trimmed of leading/trailing `Skip`s) for a single client
 *   with `>= 2` blocks (`< 1024` blocks on untrusted V2, preserving exact V2 RLE DoS budgets),
 * - returns `BlockSet` for multi-client updates or untrusted V2 updates with `>= 1024` blocks.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {Item | GC | Array<GC | Item | Skip> | BlockSet | null}
 * @private
 */
export const readUpdateStructs = decoder => {
  const restDecoder = decoder.restDecoder
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (numOfStateUpdates === 0) {
    return null
  }
  if (numOfStateUpdates > 1) {
    return readBlockSetBody(decoder, numOfStateUpdates)
  }
  const isV1 = decoder instanceof UpdateDecoderV1
  const posBeforeCount = restDecoder.pos
  const numberOfBlocks = readSafeVarUint(restDecoder)
  if (!isV1 && numberOfBlocks >= 1024 && !isTrustedV2Decoder(decoder)) {
    restDecoder.pos = posBeforeCount
    return readBlockSetBody(decoder, 1)
  }
  const client = decoder.readClient()
  let clock = readSafeVarUint(restDecoder)
  if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER) {
    throw error.unexpectedCase()
  }
  if (isV1 && numberOfBlocks * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (numberOfBlocks === 0) {
    return null
  }
  const stdRest = isV1 && isStandardRestDecoder(decoder)
  const isV2 = !isV1 && decoder instanceof UpdateDecoderV2
  const fastLeftV1 = stdRest && decoder.readLeftID === UpdateDecoderV1.prototype.readLeftID
  const fastLeftV2 = isV2 && decoder.readLeftID === UpdateDecoderV2.prototype.readLeftID && hasStandardLeftIdSubDecodersV2(decoder)
  const fastRightV1 = stdRest && decoder.readRightID === UpdateDecoderV1.prototype.readRightID
  const fastRightV2 = isV2 && decoder.readRightID === UpdateDecoderV2.prototype.readRightID && hasStandardRightIdSubDecodersV2(decoder)
  if (numberOfBlocks === 1) {
    const info = decoder.readInfo()
    const ref = binary.BITS5 & info
    if (ref === 0) {
      const len = decoder.readLen()
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      return createGCRaw(client, clock, len)
    }
    if (ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      return null
    }
    const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
    const hasOrigin = (info & binary.BIT8) === binary.BIT8
    let originClient = 0
    let originClock = 0
    if (hasOrigin) {
      if (fastLeftV1) {
        originClient = readSafeVarUint(restDecoder)
        originClock = readSafeVarUint(restDecoder)
      } else if (fastLeftV2) {
        const d2 = /** @type {UpdateDecoderV2} */ (decoder)
        originClient = readUintOptRle(d2.clientDecoder)
        originClock = readIntDiffOptRle(d2.leftClockDecoder)
      } else {
        const oid = decoder.readLeftID()
        originClient = oid.client
        originClock = oid.clock
      }
      if (originClient > 0x3fffffff && originClient === client) {
        originClient = client
      }
    }
    const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
    let rightOriginClient = 0
    let rightOriginClock = 0
    if (hasRightOrigin) {
      if (fastRightV1) {
        rightOriginClient = readSafeVarUint(restDecoder)
        rightOriginClock = readSafeVarUint(restDecoder)
      } else if (fastRightV2) {
        const d2 = /** @type {UpdateDecoderV2} */ (decoder)
        rightOriginClient = readUintOptRle(d2.clientDecoder)
        rightOriginClock = readIntDiffOptRle(d2.rightClockDecoder)
      } else {
        const roid = decoder.readRightID()
        rightOriginClient = roid.client
        rightOriginClock = roid.clock
      }
      if (rightOriginClient > 0x3fffffff) {
        if (rightOriginClient === client) {
          rightOriginClient = client
        } else if (hasOrigin && rightOriginClient === originClient) {
          rightOriginClient = originClient
        }
      }
    }
    let parent = null
    let parentSub = null
    if (cantCopyParentInfo) {
      const fastStrV1 = stdRest && isDefaultReadStringV1(/** @type {UpdateDecoderV1} */ (decoder))
      const fastStrV2 = isV2 && isDefaultReadStringV2(/** @type {UpdateDecoderV2} */ (decoder)) && hasStandardStringSubDecoderV2(/** @type {UpdateDecoderV2} */ (decoder))
      parent = decoder.readParentInfo()
        ? (fastStrV1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrV2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString()))
        : decoder.readLeftID()
      if ((info & binary.BIT6) === binary.BIT6) {
        parentSub = fastStrV1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrV2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString())
      }
    }
    const block = createItemRaw(
      client,
      clock,
      null,
      originClient,
      originClock,
      hasOrigin,
      null,
      rightOriginClient,
      rightOriginClock,
      hasRightOrigin,
      parent,
      parentSub,
      readItemContentRaw(decoder, info)
    )
    if (block.length <= 0 || block.length > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    return block
  }
  const fastStrV1 = stdRest && isDefaultReadStringV1(/** @type {UpdateDecoderV1} */ (decoder))
  const fastStrV2 = isV2 && isDefaultReadStringV2(/** @type {UpdateDecoderV2} */ (decoder)) && hasStandardStringSubDecoderV2(/** @type {UpdateDecoderV2} */ (decoder))
  /** @type {Map<number, number> | null} */
  let clientCache = null
  /** @type {Array<GC | Item | Skip>} */
  const refs = []
  let lastNonSkipLen = 0
  for (let j = 0; j < numberOfBlocks; j++) {
    const info = decoder.readInfo()
    const ref = binary.BITS5 & info
    if (ref === 0) {
      const len = decoder.readLen()
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      refs.push(createGCRaw(client, clock, len))
      lastNonSkipLen = refs.length
      clock += len
    } else if (ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      if (refs.length > 0) {
        refs.push(createSkipRaw(client, clock, len))
      }
      clock += len
    } else {
      const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
      const hasOrigin = (info & binary.BIT8) === binary.BIT8
      let originClient = 0
      let originClock = 0
      if (hasOrigin) {
        if (fastLeftV1) {
          originClient = readSafeVarUint(restDecoder)
          originClock = readSafeVarUint(restDecoder)
        } else if (fastLeftV2) {
          const d2 = /** @type {UpdateDecoderV2} */ (decoder)
          originClient = readUintOptRle(d2.clientDecoder)
          originClock = readIntDiffOptRle(d2.leftClockDecoder)
        } else {
          const oid = decoder.readLeftID()
          originClient = oid.client
          originClock = oid.clock
        }
        if (originClient > 0x3fffffff) {
          if (originClient === client) {
            originClient = client
          } else {
            if (clientCache === null) clientCache = new Map()
            const cached = clientCache.get(originClient)
            if (cached !== undefined) {
              originClient = cached
            } else {
              clientCache.set(originClient, originClient)
            }
          }
        }
      }
      const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
      let rightOriginClient = 0
      let rightOriginClock = 0
      if (hasRightOrigin) {
        if (fastRightV1) {
          rightOriginClient = readSafeVarUint(restDecoder)
          rightOriginClock = readSafeVarUint(restDecoder)
        } else if (fastRightV2) {
          const d2 = /** @type {UpdateDecoderV2} */ (decoder)
          rightOriginClient = readUintOptRle(d2.clientDecoder)
          rightOriginClock = readIntDiffOptRle(d2.rightClockDecoder)
        } else {
          const roid = decoder.readRightID()
          rightOriginClient = roid.client
          rightOriginClock = roid.clock
        }
        if (rightOriginClient > 0x3fffffff) {
          if (rightOriginClient === client) {
            rightOriginClient = client
          } else {
            if (clientCache === null) clientCache = new Map()
            const cached = clientCache.get(rightOriginClient)
            if (cached !== undefined) {
              rightOriginClient = cached
            } else {
              clientCache.set(rightOriginClient, rightOriginClient)
            }
          }
        }
      }
      const block = createItemRaw(
        client,
        clock,
        null,
        originClient,
        originClock,
        hasOrigin,
        null,
        rightOriginClient,
        rightOriginClock,
        hasRightOrigin,
        cantCopyParentInfo
          ? (decoder.readParentInfo()
              ? (fastStrV1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrV2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString()))
              : decoder.readLeftID())
          : null,
        cantCopyParentInfo && (info & binary.BIT6) === binary.BIT6
          ? (fastStrV1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrV2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString()))
          : null,
        readItemContentRaw(decoder, info)
      )
      if (block.length <= 0 || block.length > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      refs.push(block)
      lastNonSkipLen = refs.length
      clock += block.length
    }
  }
  if (lastNonSkipLen === 0) {
    return null
  }
  if (lastNonSkipLen < refs.length) {
    refs.length = lastNonSkipLen
  }
  return refs.length === 1 ? /** @type {Item | GC} */ (refs[0]) : refs
}

/**
 * Wrap a single-client struct slice into a `BlockSet` for fallback handoff to `integrateStructs`
 * or `BlockSet#exclude`.
 *
 * @param {number} client
 * @param {Array<GC | Item | Skip>} refs
 * @return {BlockSet}
 * @private
 */
export const createSingleClientBlockSet = (client, refs) => {
  const bs = new BlockSet()
  bs.clients.set(client, new BlockRange(refs))
  return bs
}

/**
 * Read-only catch-all `IdRange` filter reused by `writeBlockSet` and `writeMergedRuns`
 * (`writeStructs` only reads `idranges`, never mutates it).
 *
 * @type {Array<IdRange>}
 */
const ALL_IDS_FILTER = [new IdRange(0, number.MAX_SAFE_INTEGER)]

/**
 * Deduplicate HeapNumber client IDs (`> 0x3fffffff`) into a shared cache map without allocating
 * per-update closures or wrapper return objects.
 *
 * @param {number} c
 * @param {Map<number, number>} clientCache
 * @return {number}
 */
const canonClient = (c, clientCache) => {
  const cached = clientCache.get(c)
  if (cached !== undefined) {
    return cached
  }
  clientCache.set(c, c)
  return c
}

/**
 * Stream blocks from `decoder` directly into `runsByClient` (`Map<client, Array<run>>`) for
 * `mergeUpdates` / `mergeUpdatesV2`, eliminating throwaway per-update `BlockSet`, `Map`,
 * `BlockRange`, `forEach` closures, and single-run `refs[]` arrays when appending strictly
 * forward-disjoint blocks onto `runs[0]`. Preserves exact `readBlockSet` validation, duplicate
 * client rejection, V2 OOM block-budget accounting, and leading/trailing `Skip` trimming.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @param {Map<number, Array<Array<GC | Item | Skip>>>} runsByClient
 * @param {Set<number>} seenClients Reusable caller-owned scratch set (only used when `numOfStateUpdates > 2`).
 * @param {Map<number, number> | null} clientCache Reusable HeapNumber clientID deduplication cache.
 * @return {Map<number, number> | null} Updated `clientCache`.
 *
 * @private
 * @function
 */
export const readBlockSetIntoRuns = (decoder, runsByClient, seenClients, clientCache) => {
  const restDecoder = decoder.restDecoder
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (numOfStateUpdates === 0) {
    return clientCache
  }
  const isV1 = decoder instanceof UpdateDecoderV1
  const stdRest = isV1 && isStandardRestDecoder(decoder)
  const isV2 = !isV1 && decoder instanceof UpdateDecoderV2
  const fastLeftV1 = stdRest && decoder.readLeftID === UpdateDecoderV1.prototype.readLeftID
  const fastLeftV2 = isV2 && decoder.readLeftID === UpdateDecoderV2.prototype.readLeftID && hasStandardLeftIdSubDecodersV2(decoder)
  const fastRightV1 = stdRest && decoder.readRightID === UpdateDecoderV1.prototype.readRightID
  const fastRightV2 = isV2 && decoder.readRightID === UpdateDecoderV2.prototype.readRightID && hasStandardRightIdSubDecodersV2(decoder)
  const isExactV1 = isV1 && decoder.constructor === UpdateDecoderV1
  const isExactV2 = isV2 && decoder.constructor === UpdateDecoderV2
  const fastInfoV2 = isExactV2 && isDefaultReadInfoV2(decoder) && hasStandardInfoSubDecoderV2(decoder)
  const fastStrMode = (isExactV1 && stdRest && isDefaultReadStringV1(/** @type {UpdateDecoderV1} */ (decoder)))
    ? 1
    : ((isExactV2 && isDefaultReadStringV2(/** @type {UpdateDecoderV2} */ (decoder)) && hasStandardStringSubDecoderV2(/** @type {UpdateDecoderV2} */ (decoder))) ? 2 : 0)
  const enforceV2Limit = !isV1 && !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxBlocks = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  let lastReadPos = enforceV2Limit ? getDecoderReadPos(decoder) : 0
  let totalBlocks = 0
  let decodedBlocks = 0
  let v2Budget = maxV2BlocksBase
  let v2WindowExtraCost = 0
  const useSeenSet = numOfStateUpdates > 2
  if (useSeenSet && seenClients.size > 0) {
    seenClients.clear()
  }
  let hasFirstClient = false
  let firstClient = 0
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfBlocks = readSafeVarUint(restDecoder)
    let client = decoder.readClient()
    if (client > 0x3fffffff) {
      if (clientCache === null) {
        clientCache = new Map()
      }
      client = canonClient(client, clientCache)
    }
    let clock = readSafeVarUint(restDecoder)
    if (
      client > number.MAX_SAFE_INTEGER ||
      clock > number.MAX_SAFE_INTEGER ||
      (useSeenSet ? seenClients.has(client) : (hasFirstClient && client === firstClient))
    ) {
      if (useSeenSet) seenClients.clear()
      throw error.unexpectedCase()
    }
    if (isV1) {
      if (numberOfBlocks * 2 > restDecoder.arr.length - restDecoder.pos) {
        if (useSeenSet) seenClients.clear()
        throw error.create('Unexpected end of array')
      }
    } else if (enforceV2Limit) {
      totalBlocks += numberOfBlocks
      if (!(numberOfBlocks >= 0) || !(totalBlocks <= maxBlocks)) {
        if (useSeenSet) seenClients.clear()
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfBlocks === 0) {
      continue
    }
    if (useSeenSet) {
      seenClients.add(client)
    } else if (!hasFirstClient) {
      hasFirstClient = true
      firstClient = client
    }
    const existingRuns = runsByClient.get(client)
    /** @type {Array<GC | Item | Skip> | null} */
    const candidateTail = (existingRuns !== undefined && existingRuns.length === 1) ? existingRuns[0] : null
    const tailPrevEnd = candidateTail !== null
      ? candidateTail[candidateTail.length - 1]._clock + candidateTail[candidateTail.length - 1].length
      : -1
    /** @type {Array<GC | Item | Skip> | null} */
    let targetArr = null
    let appendToTail = false
    let writeIdx = 0
    let preSized = false
    let lastNonSkipLen = 0
    for (let j = 0; j < numberOfBlocks; j++) {
      const info = fastInfoV2 ? readRleUint8(/** @type {UpdateDecoderV2} */ (decoder).infoDecoder) : decoder.readInfo()
      const ref = binary.BITS5 & info
      if (enforceV2Limit) {
        decodedBlocks++
        if (ref === 7) {
          v2WindowExtraCost += v2ContentTypeExtraCost
        }
        if ((decodedBlocks & v2BlockBudgetCheckMask) === 0) {
          const readPos = getDecoderReadPos(decoder)
          const deltaConsumed = readPos - lastReadPos
          lastReadPos = readPos
          v2Budget = math.min(maxV2BlocksBase, v2Budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + v2WindowExtraCost))
          v2WindowExtraCost = 0
          if (!(v2Budget >= 0)) {
            if (useSeenSet) seenClients.clear()
            throw error.create('Update exceeds maximum block limit')
          }
        }
      }
      /** @type {GC | Item | Skip} */
      let block
      let isSkip = false
      switch (ref) {
        case 0: { // GC
          const len = decoder.readLen()
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            if (useSeenSet) seenClients.clear()
            throw error.unexpectedCase()
          }
          block = createGCRaw(client, clock, len)
          clock += len
          break
        }
        case 10: { // Skip Block (nothing to apply)
          const len = readSafeVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            if (useSeenSet) seenClients.clear()
            throw error.unexpectedCase()
          }
          isSkip = true
          if (targetArr === null) {
            // Leading Skip: validate clock advancement without allocating a Skip struct
            clock += len
            continue
          }
          block = createSkipRaw(client, clock, len)
          clock += len
          break
        }
        default: { // Item with content
          const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
          const hasOrigin = (info & binary.BIT8) === binary.BIT8
          let originClient = 0
          let originClock = 0
          if (hasOrigin) {
            if (fastLeftV1) {
              originClient = readSafeVarUint(restDecoder)
              originClock = readSafeVarUint(restDecoder)
            } else if (fastLeftV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              originClient = readUintOptRle(d2.clientDecoder)
              originClock = readIntDiffOptRle(d2.leftClockDecoder)
            } else {
              const oid = decoder.readLeftID()
              originClient = oid.client
              originClock = oid.clock
            }
            if (originClient > 0x3fffffff) {
              if (originClient === client) {
                originClient = client
              } else {
                if (clientCache === null) {
                  clientCache = new Map()
                }
                originClient = canonClient(originClient, clientCache)
              }
            }
          }
          const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
          let rightOriginClient = 0
          let rightOriginClock = 0
          if (hasRightOrigin) {
            if (fastRightV1) {
              rightOriginClient = readSafeVarUint(restDecoder)
              rightOriginClock = readSafeVarUint(restDecoder)
            } else if (fastRightV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              rightOriginClient = readUintOptRle(d2.clientDecoder)
              rightOriginClock = readIntDiffOptRle(d2.rightClockDecoder)
            } else {
              const roid = decoder.readRightID()
              rightOriginClient = roid.client
              rightOriginClock = roid.clock
            }
            if (rightOriginClient > 0x3fffffff) {
              if (rightOriginClient === client) {
                rightOriginClient = client
              } else {
                if (clientCache === null) {
                  clientCache = new Map()
                }
                rightOriginClient = canonClient(rightOriginClient, clientCache)
              }
            }
          }
          let parent = null
          let parentSub = null
          if (cantCopyParentInfo) {
            parent = decoder.readParentInfo()
              ? (fastStrMode === 1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrMode === 2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString()))
              : decoder.readLeftID()
            if ((info & binary.BIT6) === binary.BIT6) {
              parentSub = fastStrMode === 1 ? readInternedStringV1(/** @type {UpdateDecoderV1} */ (decoder)) : (fastStrMode === 2 ? readInternedStringV2(/** @type {UpdateDecoderV2} */ (decoder)) : decoder.readString())
            }
          }
          let content
          if (ref === 4 && fastStrMode === 2) {
            content = readContentStringV2(/** @type {UpdateDecoderV2} */ (decoder))
            if (content.length === 0) {
              throw error.unexpectedCase()
            }
          } else {
            content = readItemContentRaw(decoder, info)
          }
          block = createItemRaw(
            client,
            clock,
            null, // left
            originClient,
            originClock,
            hasOrigin,
            null, // right
            rightOriginClient,
            rightOriginClock,
            hasRightOrigin,
            parent, // parent
            parentSub, // parentSub
            content // item content
          )
          if (block.length <= 0 || block.length > number.MAX_SAFE_INTEGER - clock) {
            if (useSeenSet) seenClients.clear()
            throw error.unexpectedCase()
          }
          clock += block.length
        }
      }
      if (targetArr === null) {
        if (candidateTail !== null && block._clock >= tailPrevEnd) {
          targetArr = candidateTail
          appendToTail = true
          if (block._clock > tailPrevEnd) {
            targetArr.push(createSkipRaw(client, tailPrevEnd, block._clock - tailPrevEnd))
          }
          targetArr.push(block)
          lastNonSkipLen = targetArr.length
        } else {
          const rem = numberOfBlocks - j
          if (rem >= 64 && rem <= (isV1 ? 262144 : 65536)) {
            targetArr = new Array(rem).fill(null)
            preSized = true
            targetArr[0] = block
            writeIdx = 1
            lastNonSkipLen = 1
          } else {
            targetArr = [block]
            lastNonSkipLen = 1
          }
        }
      } else if (preSized) {
        targetArr[writeIdx++] = block
        if (!isSkip) {
          lastNonSkipLen = writeIdx
        }
      } else {
        targetArr.push(block)
        if (!isSkip) {
          lastNonSkipLen = targetArr.length
        }
      }
    }
    if (targetArr !== null) {
      if (targetArr.length > lastNonSkipLen) {
        targetArr.length = lastNonSkipLen
      }
      if (!appendToTail) {
        if (existingRuns === undefined) {
          runsByClient.set(client, [targetArr])
        } else {
          existingRuns.push(targetArr)
        }
      }
    }
  }
  if (useSeenSet && seenClients.size > 0) {
    seenClients.clear()
  }
  return clientCache
}

/**
 * Merge and encode per-client ordered block runs directly to `encoder` without allocating an
 * intermediate `BlockSet`, `BlockRange`, or per-client `IdRange` wrapper.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {Map<number, Array<Array<GC | Item | Skip>>>} runsByClient
 *
 * @private
 * @function
 */
export const writeMergedRuns = (encoder, runsByClient) => {
  /** @type {Array<{ client: number, refs: Array<GC | Item | Skip> }>} */
  const entries = []
  for (const [client, runs] of runsByClient) {
    const refs = mergeBlockRangeRuns(client, runs)
    if (refs.length > 0) {
      entries.push({ client, refs })
    }
  }
  encoding.writeVarUint(encoder.restEncoder, entries.length)
  if (entries.length > 1) {
    entries.sort((a, b) => b.client - a.client)
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    writeStructs(encoder, e.refs, e.client, ALL_IDS_FILTER)
  }
}

/**
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {BlockSet} blocks
 */
export const writeBlockSet = (encoder, blocks) => {
  const entries = array.from(blocks.clients.entries()).filter(([, blockrange]) => blockrange.refs.length > 0)
  // write # states that were updated
  encoding.writeVarUint(encoder.restEncoder, entries.length)
  // Write items with higher client ids first
  // This heavily improves the conflict algorithm.
  entries.sort((a, b) => b[0] - a[0]).forEach(([client, blockrange]) => {
    writeStructs(encoder, blockrange.refs, client, ALL_IDS_FILTER)
  })
}

class BlockRange {
  /**
   * @param {Array<Item|GC|Skip>} refs
   */
  constructor (refs) {
    this.i = 0
    /**
     * @type {Array<Item | GC | Skip>}
     */
    this.refs = refs
  }
}

/**
 * Merge two sorted, Skip-trimmed block arrays for a single client, retaining existing blocks
 * from `localRanges` and filling gaps from `newRanges` (exact `BlockSet#insertInto` semantics).
 *
 * @param {number} clientid
 * @param {Array<GC|Item|Skip>} localRanges
 * @param {Array<GC|Item|Skip>} newRanges
 * @return {Array<GC|Item|Skip>}
 */
const mergeTwoBlockRanges = (clientid, localRanges, newRanges) => {
  if (localRanges.length === 0) return newRanges
  if (newRanges.length === 0) return localRanges
  const localIsLeft = localRanges[0]._clock < newRanges[0]._clock
  const leftRanges = localIsLeft ? localRanges : newRanges
  const rightRanges = localIsLeft ? newRanges : localRanges
  const lastBlockLeft = array.last(leftRanges)
  const firstBlockRight = rightRanges[0]
  const gapSize = firstBlockRight._clock - lastBlockLeft._clock - lastBlockLeft.length
  if (gapSize >= 0) {
    // Disjoint fast path: append rightRanges onto leftRanges
    if (gapSize > 0) {
      leftRanges.push(createSkipRaw(clientid, lastBlockLeft._clock + lastBlockLeft.length, gapSize))
    }
    for (let i = 0; i < rightRanges.length; i++) {
      leftRanges.push(rightRanges[i])
    }
    return leftRanges
  }
  // Overlapping path: retain localRanges and fill gaps from newRanges
  /**
   * @type {Array<GC|Item|Skip>}
   */
  const result = []
  // everything before `clock` is already handled
  let clock = leftRanges[0]._clock
  let ni = 0
  /**
   * @type {Item|GC|Skip|undefined}
   */
  let nblock = newRanges[0]
  const localLen = localRanges.length
  for (let li = 0; li <= localLen; li++) {
    const lblock = localRanges[li]
    if (lblock !== undefined) {
      if (lblock.constructor === Skip) continue
      if (lblock._clock === clock) {
        // default case: no gap
        result.push(lblock)
        clock += lblock.length
        continue
      }
    }
    // Fill the gap between `clock` and the next local block (`end`) using the new blocks.
    // After the last local block, we add all remaining new blocks.
    const end = lblock === undefined ? number.MAX_SAFE_INTEGER : lblock._clock
    while (clock < end && nblock !== undefined) {
      const nclock = nblock._clock
      if (nclock >= end) break
      const nend = nclock + nblock.length
      if (nend <= clock || nblock.constructor === Skip) {
        nblock = newRanges[++ni]
        continue
      }
      if (nclock < clock) {
        nblock = sliceStruct(nblock, clock - nclock)
      } else if (nclock > clock) {
        if (result.length > 0) {
          result.push(createSkipRaw(clientid, clock, nclock - clock))
        }
        clock = nclock
      }
      result.push(nblock)
      if (nend > end) {
        // only the beginning fits into the gap, the rest might fit into another gap
        const rest = sliceStruct(nblock, end - clock)
        nblock.length = end - clock
        nblock = rest
        clock = end
      } else {
        clock = nend
        nblock = newRanges[++ni]
      }
    }
    if (lblock === undefined) break
    if (clock < end && result.length > 0) {
      result.push(createSkipRaw(clientid, clock, end - clock))
    }
    result.push(lblock)
    clock = end + lblock.length
  }
  return result
}

/**
 * Concatenate sorted pairwise-disjoint block runs for `clientid` in a single O(N) pass,
 * inserting `Skip` structs across positive clock gaps.
 *
 * @param {number} clientid
 * @param {Array<Array<GC|Item|Skip>>} sortedRuns
 * @return {Array<GC|Item|Skip>}
 */
const concatDisjointRuns = (clientid, sortedRuns) => {
  const numRuns = sortedRuns.length
  const first = sortedRuns[0]
  let totalLen = first.length
  let prevLast = first[first.length - 1]
  let prevEnd = prevLast._clock + prevLast.length
  for (let k = 1; k < numRuns; k++) {
    const run = sortedRuns[k]
    if (run[0]._clock > prevEnd) {
      totalLen++
    }
    totalLen += run.length
    prevLast = run[run.length - 1]
    prevEnd = prevLast._clock + prevLast.length
  }
  if (totalLen >= 64) {
    /** @type {Array<GC|Item|Skip>} */
    const out = new Array(totalLen).fill(null)
    let pos = 0
    for (let i = 0; i < first.length; i++) {
      out[pos++] = first[i]
    }
    prevLast = first[first.length - 1]
    prevEnd = prevLast._clock + prevLast.length
    for (let k = 1; k < numRuns; k++) {
      const run = sortedRuns[k]
      const gap = run[0]._clock - prevEnd
      if (gap > 0) {
        out[pos++] = createSkipRaw(clientid, prevEnd, gap)
      }
      for (let i = 0; i < run.length; i++) {
        out[pos++] = run[i]
      }
      prevLast = run[run.length - 1]
      prevEnd = prevLast._clock + prevLast.length
    }
    return out
  }
  const out = first
  prevLast = out[out.length - 1]
  prevEnd = prevLast._clock + prevLast.length
  for (let k = 1; k < numRuns; k++) {
    const run = sortedRuns[k]
    const gap = run[0]._clock - prevEnd
    if (gap > 0) {
      out.push(createSkipRaw(clientid, prevEnd, gap))
    }
    for (let i = 0; i < run.length; i++) {
      out.push(run[i])
    }
    prevLast = run[run.length - 1]
    prevEnd = prevLast._clock + prevLast.length
  }
  return out
}

/**
 * Merge `M` ordered block runs for a single client (`runs[0]` has highest precedence, matching
 * sequential `BlockSet#insertInto`) in O(N) for forward/reverse disjoint runs, O(N + M log M)
 * for shuffled disjoint runs, and O(N log M) via balanced pairwise reduction for overlapping runs.
 *
 * @param {number} clientid
 * @param {Array<Array<GC|Item|Skip>>} runs
 * @return {Array<GC|Item|Skip>}
 */
const mergeBlockRangeRuns = (clientid, runs) => {
  const m = runs.length
  if (m === 0) return []
  if (m === 1) return runs[0]
  if (m === 2) return mergeTwoBlockRanges(clientid, runs[0], runs[1])

  // Check O(M) forward-disjoint and reverse-disjoint fast paths
  let fwdDisjoint = true
  let revDisjoint = true
  for (let k = 1; k < m; k++) {
    const prev = runs[k - 1]
    const curr = runs[k]
    const prevLast = prev[prev.length - 1]
    if (fwdDisjoint && prevLast._clock + prevLast.length > curr[0]._clock) {
      fwdDisjoint = false
    }
    const currLast = curr[curr.length - 1]
    if (revDisjoint && currLast._clock + currLast.length > prev[0]._clock) {
      revDisjoint = false
    }
    if (!fwdDisjoint && !revDisjoint) break
  }
  if (fwdDisjoint) {
    return concatDisjointRuns(clientid, runs)
  }
  if (revDisjoint) {
    const reversed = runs.slice().reverse()
    return concatDisjointRuns(clientid, reversed)
  }

  // Check O(M log M) arbitrary-order disjoint fast path
  const sorted = runs.slice().sort((a, b) => a[0]._clock - b[0]._clock)
  let anyDisjoint = true
  for (let k = 1; k < m; k++) {
    const prev = sorted[k - 1]
    const prevLast = prev[prev.length - 1]
    if (prevLast._clock + prevLast.length > sorted[k][0]._clock) {
      anyDisjoint = false
      break
    }
  }
  if (anyDisjoint) {
    return concatDisjointRuns(clientid, sorted)
  }

  // General overlapping case: balanced pairwise reduction (strictly associative, O(N log M))
  let cur = runs
  while (cur.length > 1) {
    /** @type {Array<Array<GC|Item|Skip>>} */
    const next = []
    for (let i = 0; i < cur.length; i += 2) {
      if (i + 1 < cur.length) {
        const merged = mergeTwoBlockRanges(clientid, cur[i], cur[i + 1])
        if (merged.length > 0) {
          next.push(merged)
        }
      } else {
        next.push(cur[i])
      }
    }
    cur = next
  }
  return cur.length > 0 ? cur[0] : []
}

/**
 * Build a merged `BlockSet` from per-client ordered block runs (`runs[0]` has highest precedence).
 *
 * @param {Map<number, Array<Array<GC|Item|Skip>>>} runsByClient
 * @return {BlockSet}
 */
export const createBlockSetFromRuns = runsByClient => {
  const merged = new BlockSet()
  runsByClient.forEach((runs, clientid) => {
    const refs = mergeBlockRangeRuns(clientid, runs)
    if (refs.length > 0) {
      merged.clients.set(clientid, new BlockRange(refs))
    }
  })
  return merged
}

export class BlockSet {
  constructor () {
    /**
     * @type {Map<number, BlockRange>}
     */
    this.clients = map.create()
  }

  toIdSet () {
    const inserts = createIdSet()
    this.clients.forEach((ranges, clientid) => {
      let lastClock = 0
      let lastLen = 0
      ranges.refs.forEach(block => {
        if (block instanceof Skip) return
        if (lastClock + lastLen === block._clock) {
          // default case: extend prev entry
          lastLen += block.length
        } else {
          lastLen > 0 && inserts.add(clientid, lastClock, lastLen)
          lastClock = block._clock
          lastLen = block.length
        }
      })
      if (lastLen > 0) {
        inserts.add(clientid, lastClock, lastLen)
      }
    })
    return inserts
  }

  /**
   * Remove id-ranges from update - convert them to skip if applicable.
   *
   * @param {IdSet} exclude
   */
  exclude (exclude) {
    const clientids = this.clients.size < exclude.clients.size ? this.clients.keys() : exclude.clients.keys()
    for (const client of clientids) {
      const range = exclude.clients.get(client)
      const blockRange = this.clients.get(client)
      if (range == null || blockRange == null || blockRange.refs.length === 0) continue
      const structs = blockRange.refs
      const startClock = structs[0]._clock
      const lastStruct = structs[structs.length - 1]
      const endClock = lastStruct._clock + lastStruct.length
      const idranges = range.getIds()
      const rLen = idranges.length
      if (rLen === 0) continue

      // Advance `ri` to first exclude range overlapping `[startClock, endClock)`
      let ri = 0
      if (rLen > 8 && idranges[0].clock + idranges[0].len <= startClock) {
        let lo = 0
        let hi = rLen
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (idranges[mid].clock + idranges[mid].len <= startClock) {
            lo = mid + 1
          } else {
            hi = mid
          }
        }
        ri = lo
      } else {
        while (ri < rLen && idranges[ri].clock + idranges[ri].len <= startClock) {
          ri++
        }
      }
      if (ri >= rLen || idranges[ri].clock >= endClock) continue

      // Single-pass O(N + M) two-pointer scan emitting kept structs and coalesced interior Skips
      // (leading and trailing Skips are omitted directly without an extra trim pass)
      /** @type {Array<GC|Item|Skip>} */
      const out = []
      let si = 0
      /** @type {GC|Item|Skip|undefined} */
      let cur = structs[0]
      let pendingSkipStart = -1
      let pendingSkipEnd = -1

      const canonClient = structs[0]._client
      const flushPendingSkip = () => {
        if (pendingSkipStart !== -1) {
          if (out.length > 0) {
            out.push(createSkipRaw(canonClient, pendingSkipStart, pendingSkipEnd - pendingSkipStart))
          }
          pendingSkipStart = -1
          pendingSkipEnd = -1
        }
      }
      /**
       * @param {number} sStart
       * @param {number} sEnd
       */
      const addSkipSpan = (sStart, sEnd) => {
        if (out.length === 0) return
        if (pendingSkipStart === -1) {
          pendingSkipStart = sStart
          pendingSkipEnd = sEnd
        } else {
          pendingSkipEnd = sEnd
        }
      }

      while (cur !== undefined) {
        const cStart = cur._clock
        const cEnd = cStart + cur.length
        while (ri < rLen && idranges[ri].clock + idranges[ri].len <= cStart) {
          ri++
        }
        if (cur.constructor === Skip) {
          addSkipSpan(cStart, cEnd)
          cur = structs[++si]
          continue
        }
        if (ri >= rLen || idranges[ri].clock >= cEnd) {
          flushPendingSkip()
          out.push(cur)
          cur = structs[++si]
          continue
        }
        const exStart = idranges[ri].clock
        const exEnd = exStart + idranges[ri].len
        if (exStart > cStart) {
          const right = splitStruct(null, cur, exStart - cStart)
          flushPendingSkip()
          out.push(cur)
          cur = right
          continue
        }
        if (exEnd >= cEnd) {
          addSkipSpan(cStart, cEnd)
          cur = structs[++si]
        } else {
          const right = splitStruct(null, cur, exEnd - cStart)
          addSkipSpan(cStart, exEnd)
          cur = right
        }
      }
      if (out.length === 0) {
        this.clients.delete(client)
      } else {
        blockRange.refs = out
      }
    }
  }

  /**
   * Insert the blocks of a later update into this BlockSet.
   *
   * The same id always denotes the same operation, but the encodings may differ (e.g. if one of
   * them is garbage-collected). We always retain the blocks that are already in this BlockSet.
   * `inserts` only fills the gaps. This is also how `applyUpdate` behaves.
   *
   * @param {BlockSet} inserts
   */
  insertInto (inserts) {
    inserts.clients.forEach((newranges, clientid) => {
      if (newranges.refs.length === 0) return
      const ranges = this.clients.get(clientid)
      if (ranges == null || ranges.refs.length === 0) {
        this.clients.set(clientid, newranges)
      } else {
        const merged = mergeTwoBlockRanges(clientid, ranges.refs, newranges.refs)
        if (merged.length === 0) {
          this.clients.delete(clientid)
        } else {
          ranges.refs = merged
        }
      }
    })
    inserts.clients.clear()
  }
}
