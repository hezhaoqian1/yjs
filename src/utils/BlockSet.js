import * as decoding from 'lib0/decoding'
import * as binary from 'lib0/binary'
import * as map from 'lib0/map'
import * as array from 'lib0/array'
import * as encoding from 'lib0/encoding'
import * as error from 'lib0/error'
import * as number from 'lib0/number'
import * as math from 'lib0/math'

import { createID, ID } from './ID.js'
import { createItemRawOrigin } from '../structs/Item.js'
import { readItemContent } from '../ynode.js'
import { findIndexCleanStart } from './transaction-helpers.js'
import { Skip } from '../structs/Skip.js'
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
import { GC } from '../structs/GC.js'
import { writeStructs } from './encoding-helpers.js'
import { UpdateDecoderV1, UpdateDecoderV2, readSafeVarUint, readUintOptRle, readIntDiffOptRle } from './UpdateDecoder.js'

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
 * @return {BlockSet}
 *
 * @private
 * @function
 */
export const readBlockSet = (decoder) => {
  const clientRefs = new BlockSet()
  const restDecoder = decoder.restDecoder
  const numOfStateUpdates = decoding.readVarUint(restDecoder)
  if (numOfStateUpdates * 2 > restDecoder.arr.length - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const isV1 = decoder instanceof UpdateDecoderV1
  const fastLeftV1 = decoder.readLeftID === UpdateDecoderV1.prototype.readLeftID
  const fastLeftV2 = !fastLeftV1 && decoder.readLeftID === UpdateDecoderV2.prototype.readLeftID
  const fastRightV1 = decoder.readRightID === UpdateDecoderV1.prototype.readRightID
  const fastRightV2 = !fastRightV1 && decoder.readRightID === UpdateDecoderV2.prototype.readRightID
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
    const numberOfBlocks = decoding.readVarUint(restDecoder)
    const client = canonClient(decoder.readClient())
    let clock = decoding.readVarUint(restDecoder)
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
    /**
     * @type {Array<GC|Item|Skip>}
     */
    const refs = []
    clientRefs.clients.set(client, new BlockRange(refs))
    for (let j = 0; j < numberOfBlocks; j++) {
      const info = decoder.readInfo()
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
      switch (ref) {
        case 0: { // GC
          const len = decoder.readLen()
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          refs.push(new GC(createID(client, clock), len))
          clock += len
          break
        }
        case 10: { // Skip Block (nothing to apply)
          // @todo we could reduce the amount of checks by adding Skip block to clientRefs so we know that something is missing.
          const len = decoding.readVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          refs.push(new Skip(createID(client, clock), len))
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
          const block = createItemRawOrigin(
            createID(client, clock),
            null, // left
            originClient,
            originClock,
            hasOrigin,
            null, // right
            rightOriginClient,
            rightOriginClock,
            hasRightOrigin,
            cantCopyParentInfo ? (decoder.readParentInfo() ? decoder.readString() : decoder.readLeftID()) : null, // parent
            cantCopyParentInfo && (info & binary.BIT6) === binary.BIT6 ? decoder.readString() : null, // parentSub
            readItemContent(decoder, info) // item content
          )
          if (block.length <= 0 || block.length > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          refs.push(block)
          clock += block.length
        }
      }
    }
  }
  clientRefs.clients.forEach((blockRange, client) => trimBlockRangeSkips(clientRefs.clients, client, blockRange))
  return clientRefs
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
    writeStructs(encoder, blockrange.refs, client, [new IdRange(0, number.MAX_SAFE_INTEGER)])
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
        if (lastClock + lastLen === block.id.clock) {
          // default case: extend prev entry
          lastLen += block.length
        } else {
          lastLen > 0 && inserts.add(clientid, lastClock, lastLen)
          lastClock = block.id.clock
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
      const startClock = structs[0].id.clock
      const idranges = range.getIds()
      for (let i = 0; i < idranges.length; i++) {
        // Splitting a struct shortens it in place and inserts the remainder after it. Hence, the
        // last struct must be read again in every iteration.
        const lastStruct = structs[structs.length - 1]
        const endClock = lastStruct.id.clock + lastStruct.length
        const range = idranges[i]
        // only exclude the part of the range that overlaps with structs
        const start = math.max(range.clock, startClock)
        const end = math.min(range.clock + range.len, endClock)
        if (start >= endClock) break // idranges are sorted, the remaining ranges don't overlap either
        if (start >= end) continue
        const startIndex = findIndexCleanStart(null, structs, start)
        const endIndex = end < endClock ? findIndexCleanStart(null, structs, end) : structs.length
        structs[startIndex] = new Skip(new ID(client, start), end - start)
        const d = endIndex - startIndex
        if (d > 1) {
          structs.splice(startIndex + 1, d - 1)
        }
      }
      trimBlockRangeSkips(this.clients, client, blockRange)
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
        const localIsLeft = ranges.refs[0].id.clock < newranges.refs[0].id.clock
        const leftRanges = (localIsLeft ? ranges : newranges).refs
        const rightRanges = (localIsLeft ? newranges : ranges).refs
        const lastBlockLeft = array.last(leftRanges)
        const firstBlockRight = rightRanges[0]
        const gapSize = firstBlockRight.id.clock - lastBlockLeft.id.clock - lastBlockLeft.length
        if (gapSize >= 0) {
          // we can do a simple efficient merge
          if (gapSize > 0) {
            leftRanges.push(new Skip(new ID(clientid, lastBlockLeft.id.clock + lastBlockLeft.length), gapSize))
          }
          for (let i = 0; i < rightRanges.length; i++) {
            leftRanges.push(rightRanges[i])
          }
          ranges.refs = leftRanges
        } else {
          // requires more computation because we need to filter duplicates
          const localRanges = ranges.refs
          const newRanges = newranges.refs
          /**
           * @type {Array<GC|Item|Skip>}
           */
          const result = []
          // everything before `clock` is already handled
          let clock = leftRanges[0].id.clock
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
              if (lblock.id.clock === clock) {
                // default case: no gap
                result.push(lblock)
                clock += lblock.length
                continue
              }
            }
            // Fill the gap between `clock` and the next local block (`end`) using the new blocks.
            // After the last local block, we add all remaining new blocks.
            const end = lblock === undefined ? number.MAX_SAFE_INTEGER : lblock.id.clock
            while (clock < end && nblock !== undefined) {
              const nclock = nblock.id.clock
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
                  result.push(new Skip(new ID(clientid, clock), nclock - clock))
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
              result.push(new Skip(new ID(clientid, clock), end - clock))
            }
            result.push(lblock)
            clock = end + lblock.length
          }
          if (result.length === 0) {
            this.clients.delete(clientid)
          } else {
            ranges.refs = result
          }
        }
      }
    })
    inserts.clients.clear()
  }
}
