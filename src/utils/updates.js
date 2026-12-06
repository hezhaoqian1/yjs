import * as binary from 'lib0/binary'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as error from 'lib0/error'
import * as f from 'lib0/function'
import * as logging from 'lib0/logging'
import * as map from 'lib0/map'
import * as math from 'lib0/math'
import * as number from 'lib0/number'
import * as string from 'lib0/string'

import { readIdSet, writeIdSet, createIdSet, intersectSets } from './ids.js'
import { createID } from './ID.js'

import {
  IdSetEncoderV1,
  IdSetEncoderV2,
  UpdateEncoderV1,
  UpdateEncoderV2,
  createFastUpdateEncoderV2,
  isStandardUpdateEncoderV1,
  isStandardUpdateEncoderV2,
  writeByteFast,
  writeFastAny,
  writeFastJSONV1,
  writeFastVarString,
  writeIntDiffOptRleFast,
  writeRawUtf8Bytes,
  writeRleUint8Fast,
  writeUintOptRleFast,
  writeV2KeyDirect,
  writeV2StringDirect,
  writeV2StringSliceDirect,
  writeVarUintFast
} from './UpdateEncoder.js'
import { writeStructV2Fast } from './encoding-helpers.js'
import {
  UpdateDecoderV1,
  UpdateDecoderV2,
  isStandardRestDecoder,
  hasStandardLeftIdSubDecodersV2,
  hasStandardRightIdSubDecodersV2,
  hasStandardSubDecodersV2,
  enableV2KeyDiscard,
  resetUpdateDecoderV2,
  validateRemainingRawUtf8,
  readSafeVarUint,
  readUintOptRle,
  readIntDiffOptRle,
  readRleUint8,
  readSafeAny,
  validateUtf8SliceV1,
  readRawStringSlice,
  scanRawUtf8Units,
  skipRawUtf8Slice,
  skipVarStringV1,
  skipStringV2,
  skipBuf,
  skipJSONV1,
  skipSafeAny
} from './UpdateDecoder.js'
import { GC, createGCRaw } from '../structs/GC.js'
import {
  Item,
  createItemRaw,
  getItemRightOriginClient,
  getItemRightOriginClock,
  splitStringLeft,
  splitStringRight,
  ContentAny,
  createContentAny1,
  ContentBinary,
  ContentDeleted,
  createContentDeleted,
  ContentDoc,
  ContentEmbed,
  ContentFormat,
  ContentJSON,
  ContentType
} from '../structs/Item.js'
import {
  readItemContentRaw
} from '../ynode.js'
import { Skip, createSkipRaw } from '../structs/Skip.js'

export const maxV2BlocksBase = 524288
export const maxV2BlocksPerByte = 16
export const maxV2BlocksHard = 2000000
export const maxV2BlocksHardPerByte = 4
export const v2ContentTypeExtraCost = 3
export const v2BlockBudgetCheckMask = 1023
export const v2BlockBudgetCheckStep = v2BlockBudgetCheckMask + 1

/**
 * Internal set of `UpdateDecoderV2` instances created exclusively for trusted in-memory
 * roundtrips (such as `cloneDoc` and internal `pendingStructs` retries/merges) that must
 * never be rejected by untrusted-input DoS block caps. Not exported from `src/index.js`.
 *
 * @type {WeakSet<UpdateDecoderV2>}
 */
const trustedV2Decoders = new WeakSet()

/**
 * @param {UpdateDecoderV2} decoder
 */
export const markTrustedV2Decoder = decoder => {
  trustedV2Decoders.add(decoder)
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {boolean}
 */
export const isTrustedV2Decoder = decoder => decoder instanceof UpdateDecoderV2 && trustedV2Decoders.has(decoder)

/**
 * Sum the current byte/character read cursors across `restDecoder` and, for `UpdateDecoderV2`,
 * all 9 sub-decoders (including `stringDecoder.spos` for actually sliced characters).
 * Subtracting the baseline snapshot captured prior to struct decoding yields only bytes
 * actually consumed during struct decoding — immune to trailing zero padding in `restDecoder.arr`,
 * unused sub-stream padding, and unread characters in `stringDecoder.str`.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {number}
 */
export const getDecoderReadPos = decoder => {
  if (decoder instanceof UpdateDecoderV2) {
    return (
      decoder.restDecoder.pos +
      decoder.keyClockDecoder.pos +
      decoder.clientDecoder.pos +
      decoder.leftClockDecoder.pos +
      decoder.rightClockDecoder.pos +
      decoder.infoDecoder.pos +
      decoder.stringDecoder.decoder.pos +
      decoder.stringDecoder.spos +
      decoder.parentInfoDecoder.pos +
      decoder.typeRefDecoder.pos +
      decoder.lenDecoder.pos
    )
  }
  return decoder.restDecoder.pos
}

/**
 * Sum the maximum remaining readable bytes/characters across `restDecoder` and, for
 * `UpdateDecoderV2`, all 9 sub-decoders (excluding already-consumed prefix bytes in
 * streamed decoders and already-decoded sub-stream headers).
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {number}
 */
export const getDecoderRemainingBytes = decoder => {
  if (decoder instanceof UpdateDecoderV2) {
    return math.max(0,
      (decoder.restDecoder.arr.length - decoder.restDecoder.pos) +
      (decoder.keyClockDecoder.arr.length - decoder.keyClockDecoder.pos) +
      (decoder.clientDecoder.arr.length - decoder.clientDecoder.pos) +
      (decoder.leftClockDecoder.arr.length - decoder.leftClockDecoder.pos) +
      (decoder.rightClockDecoder.arr.length - decoder.rightClockDecoder.pos) +
      (decoder.infoDecoder.arr.length - decoder.infoDecoder.pos) +
      (decoder.stringDecoder.decoder.arr.length - decoder.stringDecoder.decoder.pos) +
      (decoder._rawStrMode ? (decoder._rawStrEnd - decoder._rawStrPos) : (decoder.stringDecoder.str.length - decoder.stringDecoder.spos)) +
      (decoder.parentInfoDecoder.arr.length - decoder.parentInfoDecoder.pos) +
      (decoder.typeRefDecoder.arr.length - decoder.typeRefDecoder.pos) +
      (decoder.lenDecoder.arr.length - decoder.lenDecoder.pos)
    )
  }
  return math.max(0, decoder.restDecoder.arr.length - decoder.restDecoder.pos)
}

export class LazyStructReader {
  /**
   * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
   * @param {boolean} filterSkips
   */
  constructor (decoder, filterSkips) {
    const restDecoder = decoder.restDecoder
    const numOfStateUpdates = readSafeVarUint(restDecoder)
    if (numOfStateUpdates * 2 > restDecoder.arr.length - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    const isV1 = decoder instanceof UpdateDecoderV1
    const stdRest = isV1 && isStandardRestDecoder(decoder)
    const isV2 = !isV1 && decoder instanceof UpdateDecoderV2
    const fastLeftV1 = stdRest && decoder.readLeftID === UpdateDecoderV1.prototype.readLeftID
    const fastRightV1 = stdRest && decoder.readRightID === UpdateDecoderV1.prototype.readRightID
    const enforceV2Limit = !isV1 && !isTrustedV2Decoder(decoder)
    const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
    this._decoder = decoder
    this._restDecoder = restDecoder
    this._numOfStateUpdates = numOfStateUpdates
    this._isV1 = isV1
    this._fastLeftV1 = fastLeftV1
    this._fastLeftV2 = isV2 && decoder.readLeftID === UpdateDecoderV2.prototype.readLeftID && hasStandardLeftIdSubDecodersV2(decoder)
    this._fastRightV1 = fastRightV1
    this._fastRightV2 = isV2 && decoder.readRightID === UpdateDecoderV2.prototype.readRightID && hasStandardRightIdSubDecodersV2(decoder)
    /** @type {Map<number, number> | null} */
    this._clientCache = null
    this._enforceV2Limit = enforceV2Limit
    this._maxStructs = enforceV2Limit
      ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
      : 0
    this._lastReadPos = enforceV2Limit ? getDecoderReadPos(decoder) : 0
    this._totalStructs = 0
    this._decodedStructs = 0
    this._v2Budget = maxV2BlocksBase
    this._v2WindowExtraCost = 0
    /** @type {Set<number> | null} */
    this._seenClients = numOfStateUpdates > 1 ? new Set() : null
    this._clientIdx = 0
    this._remainingStructs = 0
    this._client = 0
    this._clock = 0
    /**
     * @type {null | Item | Skip | GC}
     */
    this.curr = null
    this.done = false
    this.filterSkips = filterSkips
    this.next()
  }

  /**
   * Deduplicate HeapNumber client IDs (> 30-bit Smi) within a reader instance.
   *
   * @param {number} c
   * @return {number}
   */
  _canonClientSlow (c) {
    if (this._clientCache === null) this._clientCache = new Map()
    const cached = this._clientCache.get(c)
    if (cached !== undefined) return cached
    this._clientCache.set(c, c)
    return c
  }

  /**
   * @return {Item | GC | Skip | null}
   */
  next () {
    if (this.done) {
      this.curr = null
      return null
    }
    const decoder = this._decoder
    const restDecoder = this._restDecoder
    try {
      while (true) {
        while (this._remainingStructs === 0) {
          if (this._clientIdx >= this._numOfStateUpdates) {
            this.done = true
            this.curr = null
            return null
          }
          this._clientIdx++
          const numberOfStructs = readSafeVarUint(restDecoder)
          const rawClient = decoder.readClient()
          const client = rawClient <= 0x3fffffff ? rawClient : this._canonClientSlow(rawClient)
          const clock = readSafeVarUint(restDecoder)
          if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (this._seenClients !== null && this._seenClients.has(client))) {
            throw error.unexpectedCase()
          }
          if (this._isV1) {
            if (numberOfStructs * 2 > restDecoder.arr.length - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
          } else if (this._enforceV2Limit) {
            this._totalStructs += numberOfStructs
            if (!(numberOfStructs >= 0) || !(this._totalStructs <= this._maxStructs)) {
              throw error.create('Update exceeds maximum block limit')
            }
          }
          if (numberOfStructs === 0) {
            continue
          }
          if (this._seenClients !== null) {
            this._seenClients.add(client)
          }
          this._client = client
          this._clock = clock
          this._remainingStructs = numberOfStructs
        }
        this._remainingStructs--
        const info = decoder.readInfo()
        const ref = binary.BITS5 & info
        if (this._enforceV2Limit) {
          this._decodedStructs++
          if (ref === 7) {
            this._v2WindowExtraCost += v2ContentTypeExtraCost
          }
          if ((this._decodedStructs & v2BlockBudgetCheckMask) === 0) {
            const readPos = getDecoderReadPos(decoder)
            const deltaConsumed = readPos - this._lastReadPos
            this._lastReadPos = readPos
            this._v2Budget = math.min(maxV2BlocksBase, this._v2Budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + this._v2WindowExtraCost))
            this._v2WindowExtraCost = 0
            if (!(this._v2Budget >= 0)) {
              throw error.create('Update exceeds maximum block limit')
            }
          }
        }
        const client = this._client
        const clock = this._clock
        if (ref === 0) { // GC
          const len = decoder.readLen()
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          this._clock = clock + len
          const struct = createGCRaw(client, clock, len)
          this.curr = struct
          return struct
        } else if (ref === 10) { // Skip
          const len = readSafeVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          this._clock = clock + len
          if (this.filterSkips) {
            continue
          }
          const struct = createSkipRaw(client, clock, len)
          this.curr = struct
          return struct
        } else { // Item with content
          const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
          const hasOrigin = (info & binary.BIT8) === binary.BIT8
          let originClient = 0
          let originClock = 0
          if (hasOrigin) {
            if (this._fastLeftV1) {
              const rc = readSafeVarUint(restDecoder)
              originClient = rc <= 0x3fffffff ? rc : this._canonClientSlow(rc)
              originClock = readSafeVarUint(restDecoder)
            } else if (this._fastLeftV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              const rc = readUintOptRle(d2.clientDecoder)
              originClient = rc <= 0x3fffffff ? rc : this._canonClientSlow(rc)
              originClock = readIntDiffOptRle(d2.leftClockDecoder)
            } else {
              const oid = decoder.readLeftID()
              originClient = oid.client <= 0x3fffffff ? oid.client : this._canonClientSlow(oid.client)
              originClock = oid.clock
            }
          }
          const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
          let rightOriginClient = 0
          let rightOriginClock = 0
          if (hasRightOrigin) {
            if (this._fastRightV1) {
              const rc = readSafeVarUint(restDecoder)
              rightOriginClient = rc <= 0x3fffffff ? rc : this._canonClientSlow(rc)
              rightOriginClock = readSafeVarUint(restDecoder)
            } else if (this._fastRightV2) {
              const d2 = /** @type {UpdateDecoderV2} */ (decoder)
              const rc = readUintOptRle(d2.clientDecoder)
              rightOriginClient = rc <= 0x3fffffff ? rc : this._canonClientSlow(rc)
              rightOriginClock = readIntDiffOptRle(d2.rightClockDecoder)
            } else {
              const roid = decoder.readRightID()
              rightOriginClient = roid.client <= 0x3fffffff ? roid.client : this._canonClientSlow(roid.client)
              rightOriginClock = roid.clock
            }
          }
          // If parent = null and neither left nor right are defined, then we know that `parent` is child of `y`
          // and we read the next string as parentYKey.
          // It indicates how we store/retrieve parent from `y.share`
          const struct = createItemRaw(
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
            cantCopyParentInfo ? (decoder.readParentInfo() ? decoder.readString() : decoder.readLeftID()) : null, // parent
            cantCopyParentInfo && (info & binary.BIT6) === binary.BIT6 ? decoder.readString() : null, // parentSub
            readItemContentRaw(decoder, info) // item content
          )
          if (struct.length <= 0 || struct.length > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          this._clock = clock + struct.length
          this.curr = struct
          return struct
        }
      }
    } catch (err) {
      this.done = true
      this.curr = null
      throw err
    }
  }
}

/**
 * @param {Uint8Array} update
 */
export const logUpdate = update => logUpdateV2(update, UpdateDecoderV1)

/**
 * @param {Uint8Array} update
 * @param {typeof UpdateDecoderV2 | typeof UpdateDecoderV1} [YDecoder]
 */
export const logUpdateV2 = (update, YDecoder = UpdateDecoderV2) => {
  const structs = []
  const updateDecoder = new YDecoder(decoding.createDecoder(update))
  const lazyDecoder = new LazyStructReader(updateDecoder, false)
  for (let curr = lazyDecoder.curr; curr !== null; curr = lazyDecoder.next()) {
    structs.push(curr)
  }
  logging.print('Structs: ', structs)
  const ds = readIdSet(updateDecoder)
  logging.print('DeleteSet: ', ds)
}

/**
 * @param {Uint8Array} update
 */
export const decodeUpdate = (update) => decodeUpdateV2(update, UpdateDecoderV1)

/**
 * @param {Uint8Array} update
 * @param {typeof UpdateDecoderV2 | typeof UpdateDecoderV1} [YDecoder]
 *
 */
export const decodeUpdateV2 = (update, YDecoder = UpdateDecoderV2) => {
  const structs = []
  const updateDecoder = new YDecoder(decoding.createDecoder(update))
  const lazyDecoder = new LazyStructReader(updateDecoder, false)
  for (let curr = lazyDecoder.curr; curr !== null; curr = lazyDecoder.next()) {
    structs.push(curr)
  }
  return {
    structs,
    ds: readIdSet(updateDecoder)
  }
}

export class LazyStructWriter {
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   */
  constructor (encoder) {
    this.currClient = 0
    this.startClock = 0
    this.written = 0
    this.encoder = encoder
    this._isStdV1 = isStandardUpdateEncoderV1(encoder)
    this._isStdV2 = !this._isStdV1 && isStandardUpdateEncoderV2(encoder)
    /**
     * We want to write operations lazily, but also we need to know beforehand how many operations we want to write for each client.
     *
     * This kind of meta-information (#clients, #structs-per-client-written) is written to the restEncoder.
     *
     * We fragment the restEncoder and store each per-client `encoding.Encoder` until we know how many clients there are.
     * When we flush (`finishLazyStructWriting`) we splice the chunk buffers directly into the target restEncoder without flattening.
     *
     * @type {Array<{ written: number, restEncoder: encoding.Encoder }>}
     */
    this.clientStructs = []
  }
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} d
 * @return {boolean}
 */
const isStandardUpdateDecoderV1 = d =>
  d instanceof UpdateDecoderV1 &&
  isStandardRestDecoder(d) &&
  d.readClient === UpdateDecoderV1.prototype.readClient &&
  d.readInfo === UpdateDecoderV1.prototype.readInfo &&
  d.readLeftID === UpdateDecoderV1.prototype.readLeftID &&
  d.readRightID === UpdateDecoderV1.prototype.readRightID &&
  d.readParentInfo === UpdateDecoderV1.prototype.readParentInfo &&
  d.readString === UpdateDecoderV1.prototype.readString &&
  d.readTypeRef === UpdateDecoderV1.prototype.readTypeRef &&
  d.readLen === UpdateDecoderV1.prototype.readLen &&
  d.readAny === UpdateDecoderV1.prototype.readAny &&
  d.readBuf === UpdateDecoderV1.prototype.readBuf &&
  d.readJSON === UpdateDecoderV1.prototype.readJSON &&
  d.readKey === UpdateDecoderV1.prototype.readKey

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} d
 * @return {boolean}
 */
const isStandardUpdateDecoderV2 = d =>
  d instanceof UpdateDecoderV2 &&
  hasStandardSubDecodersV2(d) &&
  d.readClient === UpdateDecoderV2.prototype.readClient &&
  d.readInfo === UpdateDecoderV2.prototype.readInfo &&
  d.readLeftID === UpdateDecoderV2.prototype.readLeftID &&
  d.readRightID === UpdateDecoderV2.prototype.readRightID &&
  d.readParentInfo === UpdateDecoderV2.prototype.readParentInfo &&
  d.readString === UpdateDecoderV2.prototype.readString &&
  d.readTypeRef === UpdateDecoderV2.prototype.readTypeRef &&
  d.readLen === UpdateDecoderV2.prototype.readLen &&
  d.readAny === UpdateDecoderV2.prototype.readAny &&
  d.readBuf === UpdateDecoderV2.prototype.readBuf &&
  d.readJSON === UpdateDecoderV2.prototype.readJSON &&
  d.readKey === UpdateDecoderV2.prototype.readKey

/**
 * Zero-`Item` / zero-`Content*` V1 metadata scanner for `encodeStateVectorFromUpdate` and
 * `createContentIdsFromUpdate`. Advances `decoder.restDecoder` identically to `LazyStructReader`
 * (preserving every bounds, UTF-8, JSON, Any, and clock-overflow check) without constructing any
 * struct or content wrapper objects.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {encoding.Encoder | null} outSvEncoder
 * @param {import('./ids.js').IdSet | null} outInserts
 * @return {number} Number of state-vector entries written to `outSvEncoder`
 */
const scanUpdateMetadataV1 = (decoder, outSvEncoder, outInserts) => {
  const restDecoder = decoder.restDecoder
  const arr = restDecoder.arr
  const arrLen = arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  let svSize = 0
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readSafeVarUint(restDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (numberOfStructs * 2 > arrLen - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    let stopCounting = clock !== 0
    let svClock = 0
    let runClock = clock
    let runLen = 0
    for (let j = 0; j < numberOfStructs; j++) {
      if (restDecoder.pos >= arrLen) {
        throw error.create('Unexpected end of array')
      }
      const info = arr[restDecoder.pos++]
      const ref = binary.BITS5 & info
      if (ref === 0) { // GC
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        if (!stopCounting) svClock = clock
        runLen += len
      } else if (ref === 10) { // Skip
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        stopCounting = true
        if (outInserts !== null && runLen > 0) {
          outInserts.add(client, runClock, runLen)
          runLen = 0
        }
        clock += len
        runClock = clock
      } else { // Item
        const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
        if ((info & binary.BIT8) !== 0) {
          readSafeVarUint(restDecoder)
          readSafeVarUint(restDecoder)
        }
        if ((info & binary.BIT7) !== 0) {
          readSafeVarUint(restDecoder)
          readSafeVarUint(restDecoder)
        }
        if (cantCopyParentInfo) {
          const pi = readSafeVarUint(restDecoder)
          if (pi !== 0 && pi !== 1) {
            throw error.unexpectedCase()
          }
          if (pi === 1) {
            skipVarStringV1(restDecoder)
          } else {
            readSafeVarUint(restDecoder)
            readSafeVarUint(restDecoder)
          }
          if ((info & binary.BIT6) !== 0) {
            skipVarStringV1(restDecoder)
          }
        }
        let len
        switch (ref) {
          case 4: { // ContentString
            len = skipVarStringV1(restDecoder)
            if (len === 0) {
              throw error.unexpectedCase()
            }
            break
          }
          case 6: { // ContentFormat
            skipVarStringV1(restDecoder)
            skipJSONV1(restDecoder)
            len = 1
            break
          }
          case 1: { // ContentDeleted
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            break
          }
          case 8: { // ContentAny
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            for (let k = 0; k < len; k++) {
              skipSafeAny(restDecoder)
            }
            break
          }
          case 7: { // ContentType
            const typeRef = readSafeVarUint(restDecoder)
            if (typeRef < 0 || typeRef > 6) {
              throw error.unexpectedCase()
            }
            if (typeRef === 3 || typeRef === 5) {
              skipVarStringV1(restDecoder)
            }
            len = 1
            break
          }
          case 3: { // ContentBinary
            skipBuf(restDecoder)
            len = 1
            break
          }
          case 5: { // ContentEmbed
            skipJSONV1(restDecoder)
            len = 1
            break
          }
          case 2: { // ContentJSON
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len * 2 > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            for (let k = 0; k < len; k++) {
              const s = decoder.readString()
              if (s !== 'undefined') {
                JSON.parse(s)
              }
            }
            break
          }
          case 9: { // ContentDoc
            skipVarStringV1(restDecoder)
            const opts = readSafeAny(restDecoder)
            if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
              throw error.unexpectedCase()
            }
            len = 1
            break
          }
          default:
            throw error.unexpectedCase()
        }
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        if (!stopCounting) svClock = clock
        runLen += len
      }
    }
    if (outSvEncoder !== null && svClock !== 0) {
      svSize++
      encoding.writeVarUint(outSvEncoder, client)
      encoding.writeVarUint(outSvEncoder, svClock)
    }
    if (outInserts !== null && runLen > 0) {
      outInserts.add(client, runClock, runLen)
    }
  }
  return svSize
}

/**
 * Zero-`Item` / zero-`Content*` V2 metadata scanner for `encodeStateVectorFromUpdateV2` and
 * `createContentIdsFromUpdateV2`. Advances all 11 sub-stream cursors and enforces the exact
 * V2 RLE DoS sliding-window budget without allocating struct/content objects or strings.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {encoding.Encoder | null} outSvEncoder
 * @param {import('./ids.js').IdSet | null} outInserts
 * @return {number} Number of state-vector entries written to `outSvEncoder`
 */
const scanUpdateMetadataV2 = (decoder, outSvEncoder, outInserts) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const enforceV2Limit = !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxStructs = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  let lastReadPos = enforceV2Limit ? getDecoderReadPos(decoder) : 0
  let totalStructs = 0
  let decodedStructs = 0
  let v2Budget = maxV2BlocksBase
  let v2WindowExtraCost = 0
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const parentInfoDecoder = decoder.parentInfoDecoder
  const stringDecoder = decoder.stringDecoder
  const keyClockDecoder = decoder.keyClockDecoder
  const typeRefDecoder = decoder.typeRefDecoder
  const lenDecoder = decoder.lenDecoder
  let v2KeyCount = decoder.keys.length
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  let svSize = 0
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readUintOptRle(clientDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (enforceV2Limit) {
      totalStructs += numberOfStructs
      if (!(numberOfStructs >= 0) || !(totalStructs <= maxStructs)) {
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    let stopCounting = clock !== 0
    let svClock = 0
    let runClock = clock
    let runLen = 0
    for (let j = 0; j < numberOfStructs; j++) {
      const info = readRleUint8(infoDecoder)
      const ref = binary.BITS5 & info
      if (enforceV2Limit) {
        decodedStructs++
        if (ref === 7) {
          v2WindowExtraCost += v2ContentTypeExtraCost
        }
        if ((decodedStructs & v2BlockBudgetCheckMask) === 0) {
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
      if (ref === 0) { // GC
        const len = readUintOptRle(lenDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        if (!stopCounting) svClock = clock
        runLen += len
      } else if (ref === 10) { // Skip
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        stopCounting = true
        if (outInserts !== null && runLen > 0) {
          outInserts.add(client, runClock, runLen)
          runLen = 0
        }
        clock += len
        runClock = clock
      } else { // Item
        const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
        if ((info & binary.BIT8) !== 0) {
          readUintOptRle(clientDecoder)
          readIntDiffOptRle(leftClockDecoder)
        }
        if ((info & binary.BIT7) !== 0) {
          readUintOptRle(clientDecoder)
          readIntDiffOptRle(rightClockDecoder)
        }
        if (cantCopyParentInfo) {
          const pi = readRleUint8(parentInfoDecoder)
          if (pi !== 0 && pi !== 1) {
            throw error.unexpectedCase()
          }
          if (pi === 1) {
            skipStringV2(stringDecoder)
          } else {
            readUintOptRle(clientDecoder)
            readIntDiffOptRle(leftClockDecoder)
          }
          if ((info & binary.BIT6) !== 0) {
            skipStringV2(stringDecoder)
          }
        }
        let len
        switch (ref) {
          case 4: { // ContentString
            len = skipStringV2(stringDecoder)
            if (len === 0) {
              throw error.unexpectedCase()
            }
            break
          }
          case 6: { // ContentFormat
            const kc = readIntDiffOptRle(keyClockDecoder)
            if (kc === v2KeyCount) {
              skipStringV2(stringDecoder)
              v2KeyCount++
            } else if (kc > v2KeyCount) {
              throw error.unexpectedCase()
            }
            skipSafeAny(restDecoder)
            len = 1
            break
          }
          case 1: { // ContentDeleted
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            break
          }
          case 8: { // ContentAny
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            for (let k = 0; k < len; k++) {
              skipSafeAny(restDecoder)
            }
            break
          }
          case 7: { // ContentType
            const typeRef = readUintOptRle(typeRefDecoder)
            if (typeRef < 0 || typeRef > 6) {
              throw error.unexpectedCase()
            }
            if (typeRef === 3 || typeRef === 5) {
              const kc = readIntDiffOptRle(keyClockDecoder)
              if (kc === v2KeyCount) {
                skipStringV2(stringDecoder)
                v2KeyCount++
              } else if (kc > v2KeyCount) {
                throw error.unexpectedCase()
              }
            }
            len = 1
            break
          }
          case 3: { // ContentBinary
            skipBuf(restDecoder)
            len = 1
            break
          }
          case 5: { // ContentEmbed
            skipSafeAny(restDecoder)
            len = 1
            break
          }
          case 2: { // ContentJSON
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > stringDecoder.str.length - stringDecoder.spos) {
              throw error.create('Unexpected end of array')
            }
            for (let k = 0; k < len; k++) {
              const slen = readUintOptRle(stringDecoder.decoder)
              const spos = stringDecoder.spos
              const end = spos + slen
              if (end > stringDecoder.str.length) {
                throw error.create('Unexpected end of array')
              }
              stringDecoder.spos = end
              const s = stringDecoder.str.slice(spos, end)
              if (s !== 'undefined') {
                JSON.parse(s)
              }
            }
            break
          }
          case 9: { // ContentDoc
            skipStringV2(stringDecoder)
            const opts = readSafeAny(restDecoder)
            if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
              throw error.unexpectedCase()
            }
            len = 1
            break
          }
          default:
            throw error.unexpectedCase()
        }
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        if (!stopCounting) svClock = clock
        runLen += len
      }
    }
    if (outSvEncoder !== null && svClock !== 0) {
      svSize++
      encoding.writeVarUint(outSvEncoder, client)
      encoding.writeVarUint(outSvEncoder, svClock)
    }
    if (outInserts !== null && runLen > 0) {
      outInserts.add(client, runClock, runLen)
    }
  }
  return svSize
}

/**
 * Decode a single V1 struct (`GC`, `Skip`, or `Item`) after `info` has already been read.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {number} info
 * @param {number} ref
 * @param {number} client
 * @param {number} clock
 * @return {Item | GC | Skip}
 */
const decodeStructV1 = (decoder, restDecoder, info, ref, client, clock) => {
  if (ref === 0) {
    const len = readSafeVarUint(restDecoder)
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
    return createSkipRaw(client, clock, len)
  }
  const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
  const hasOrigin = (info & binary.BIT8) === binary.BIT8
  let originClient = 0
  let originClock = 0
  if (hasOrigin) {
    originClient = readSafeVarUint(restDecoder)
    originClock = readSafeVarUint(restDecoder)
  }
  const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
  let rightOriginClient = 0
  let rightOriginClock = 0
  if (hasRightOrigin) {
    rightOriginClient = readSafeVarUint(restDecoder)
    rightOriginClock = readSafeVarUint(restDecoder)
  }
  const struct = createItemRaw(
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
    cantCopyParentInfo ? (decoder.readParentInfo() ? decoder.readString() : decoder.readLeftID()) : null,
    cantCopyParentInfo && (info & binary.BIT6) === binary.BIT6 ? decoder.readString() : null,
    readItemContentRaw(decoder, info)
  )
  if (struct.length <= 0 || struct.length > number.MAX_SAFE_INTEGER - clock) {
    throw error.unexpectedCase()
  }
  return struct
}

/**
 * Decode a single V2 struct (`GC`, `Skip`, or `Item`) after `info` has already been read.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {number} info
 * @param {number} ref
 * @param {number} client
 * @param {number} clock
 * @return {Item | GC | Skip}
 */
const decodeStructV2 = (decoder, restDecoder, info, ref, client, clock) => {
  if (ref === 0) {
    const len = readUintOptRle(decoder.lenDecoder)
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
    return createSkipRaw(client, clock, len)
  }
  const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
  const hasOrigin = (info & binary.BIT8) === binary.BIT8
  let originClient = 0
  let originClock = 0
  if (hasOrigin) {
    originClient = readUintOptRle(decoder.clientDecoder)
    originClock = readIntDiffOptRle(decoder.leftClockDecoder)
  }
  const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
  let rightOriginClient = 0
  let rightOriginClock = 0
  if (hasRightOrigin) {
    rightOriginClient = readUintOptRle(decoder.clientDecoder)
    rightOriginClock = readIntDiffOptRle(decoder.rightClockDecoder)
  }
  const struct = createItemRaw(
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
    cantCopyParentInfo ? (decoder.readParentInfo() ? decoder.readString() : decoder.readLeftID()) : null,
    cantCopyParentInfo && (info & binary.BIT6) === binary.BIT6 ? decoder.readString() : null,
    readItemContentRaw(decoder, info)
  )
  if (struct.length <= 0 || struct.length > number.MAX_SAFE_INTEGER - clock) {
    throw error.unexpectedCase()
  }
  return struct
}

/**
 * Validate and copy a V1 var-length UTF-8 string directly from `restDecoder` into `outRest`,
 * returning its exact UTF-16 code-unit length with zero UTF-16 decode/encode roundtrip and
 * canonicalizing any overlong input varUint length prefix.
 *
 * @param {decoding.Decoder} restDecoder
 * @param {encoding.Encoder} outRest
 * @return {number}
 */
const copyV1StringDirect = (restDecoder, outRest) => {
  const byteLen = readSafeVarUint(restDecoder)
  if (byteLen === 0) {
    writeByteFast(outRest, 0)
    return 0
  }
  const bStart = restDecoder.pos
  const utf16Len = validateUtf8SliceV1(restDecoder, byteLen)
  writeVarUintFast(outRest, byteLen)
  if (byteLen <= 32 && outRest.cbuf.length - outRest.cpos >= byteLen) {
    const dst = outRest.cbuf
    const dstPos = outRest.cpos
    const src = restDecoder.arr
    for (let k = 0; k < byteLen; k++) {
      dst[dstPos + k] = src[bStart + k]
    }
    outRest.cpos = dstPos + byteLen
  } else {
    encoding.writeUint8Array(outRest, restDecoder.arr.subarray(bStart, bStart + byteLen))
  }
  return utf16Len
}

/**
 * Zero-`Item` streaming V1 -> V1 struct copier for `diffStructsToWriterV1` Phase 2 (and the
 * first non-straddling emitted struct of a client). Preserves exact canonical wire output
 * (`BIT6` stripping when `!cantCopyParentInfo`, high-bit clearing on `GC`/`Skip`, JSON/`Any`
 * canonicalization, strict UTF-8 validation) and returns the struct's UTF-16/clock length.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {encoding.Encoder} outRest
 * @param {number} info
 * @param {number} ref
 * @param {number} clock
 * @return {number}
 */
const streamStructV1ToV1 = (decoder, restDecoder, outRest, info, ref, clock) => {
  if (ref === 0) { // GC
    const len = readSafeVarUint(restDecoder)
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    writeByteFast(outRest, 0)
    writeVarUintFast(outRest, len)
    return len
  }
  if (ref === 10) { // Skip
    const len = readSafeVarUint(restDecoder)
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    writeByteFast(outRest, 10)
    writeVarUintFast(outRest, len)
    return len
  }
  const arr = restDecoder.arr
  const arrLen = arr.length
  const cantCopyParentInfo = (info & 192) === 0
  writeByteFast(outRest, cantCopyParentInfo ? info : (info & ~32))
  if ((info & 128) !== 0) {
    writeVarUintFast(outRest, readSafeVarUint(restDecoder))
    writeVarUintFast(outRest, readSafeVarUint(restDecoder))
  }
  if ((info & 64) !== 0) {
    writeVarUintFast(outRest, readSafeVarUint(restDecoder))
    writeVarUintFast(outRest, readSafeVarUint(restDecoder))
  }
  if (cantCopyParentInfo) {
    const pi = readSafeVarUint(restDecoder)
    if (pi !== 0 && pi !== 1) {
      throw error.unexpectedCase()
    }
    writeByteFast(outRest, pi)
    if (pi === 1) {
      copyV1StringDirect(restDecoder, outRest)
    } else {
      writeVarUintFast(outRest, readSafeVarUint(restDecoder))
      writeVarUintFast(outRest, readSafeVarUint(restDecoder))
    }
    if ((info & 32) !== 0) {
      copyV1StringDirect(restDecoder, outRest)
    }
  }
  let len
  switch (ref) {
    case 4: { // ContentString
      len = copyV1StringDirect(restDecoder, outRest)
      if (len === 0) {
        throw error.unexpectedCase()
      }
      break
    }
    case 6: { // ContentFormat
      copyV1StringDirect(restDecoder, outRest)
      writeFastJSONV1(outRest, decoder.readJSON())
      len = 1
      break
    }
    case 1: { // ContentDeleted
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      writeVarUintFast(outRest, len)
      break
    }
    case 8: { // ContentAny
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      writeVarUintFast(outRest, len)
      for (let k = 0; k < len; k++) {
        writeFastAny(outRest, decoder.readAny())
      }
      break
    }
    case 7: { // ContentType
      const typeRef = readSafeVarUint(restDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      writeVarUintFast(outRest, typeRef)
      if (typeRef === 3 || typeRef === 5) {
        copyV1StringDirect(restDecoder, outRest)
      }
      len = 1
      break
    }
    case 3: { // ContentBinary (zero-copy subarray -> output)
      const binLen = readSafeVarUint(restDecoder)
      if (binLen > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      writeVarUintFast(outRest, binLen)
      encoding.writeUint8Array(outRest, arr.subarray(restDecoder.pos, restDecoder.pos + binLen))
      restDecoder.pos += binLen
      len = 1
      break
    }
    case 5: { // ContentEmbed
      writeFastJSONV1(outRest, decoder.readJSON())
      len = 1
      break
    }
    case 2: { // ContentJSON
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len * 2 > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      writeVarUintFast(outRest, len)
      for (let k = 0; k < len; k++) {
        const s = decoder.readString()
        const v = s === 'undefined' ? undefined : JSON.parse(s)
        writeFastVarString(outRest, v === undefined ? 'undefined' : JSON.stringify(v))
      }
      break
    }
    case 9: { // ContentDoc
      copyV1StringDirect(restDecoder, outRest)
      const opts = decoder.readAny()
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      writeFastAny(outRest, opts)
      len = 1
      break
    }
    default:
      throw error.unexpectedCase()
  }
  if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
    throw error.unexpectedCase()
  }
  return len
}

/**
 * Zero-`Item` prefix-skipping + Phase-2 streaming V1 struct diff driver for `diffUpdate`.
 * Skips leading `Skip`s and all structs ending at or before `state.get(client)` without
 * allocating `Item`/`GC`/`Skip`/`ID`/`Content*` objects, and when writing to a standard
 * `UpdateEncoderV1`, streams all non-straddling unsynced structs directly to the output
 * without allocating `Item`/`Content*`/`YNode` wrappers.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {Map<number, number>} state
 * @param {LazyStructWriter} lazyStructWriter
 */
const diffStructsToWriterV1 = (decoder, state, lazyStructWriter) => {
  const restDecoder = decoder.restDecoder
  const arr = restDecoder.arr
  const arrLen = arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const streamV1 = lazyStructWriter._isStdV1
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readSafeVarUint(restDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (numberOfStructs * 2 > arrLen - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    const svClock = state.get(client) || 0
    let j = 0
    // Phase 1: Skip leading Skips and all structs ending at or before svClock.
    while (j < numberOfStructs) {
      j++
      if (restDecoder.pos >= arrLen) {
        throw error.create('Unexpected end of array')
      }
      const info = arr[restDecoder.pos++]
      const ref = binary.BITS5 & info
      if (ref === 10) { // Leading Skip before first emitted struct is never written
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        continue
      }
      if (clock >= svClock) {
        if (streamV1) {
          if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
            flushLazyStructWriter(lazyStructWriter)
          }
          const outRest = lazyStructWriter.encoder.restEncoder
          if (lazyStructWriter.written === 0) {
            lazyStructWriter.currClient = client
            writeVarUintFast(outRest, client)
            writeVarUintFast(outRest, clock)
          }
          clock += streamStructV1ToV1(decoder, restDecoder, outRest, info, ref, clock)
          lazyStructWriter.written++
        } else {
          const struct = decodeStructV1(decoder, restDecoder, info, ref, client, clock)
          clock += struct.length
          writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
        }
        break
      }
      // Here ref !== 10 and clock < svClock (both non-negative safe integers, so clock + 1 <= svClock).
      if (ref === 0) { // GC
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        if (len <= svClock - clock) {
          clock += len
          continue
        }
        const struct = createGCRaw(client, clock, len)
        writeStructToLazyStructWriter(lazyStructWriter, struct, svClock - clock, 0)
        clock += len
        break
      }
      // Item header (stack-only, zero heap allocation when skipped)
      const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
      const hasOrigin = (info & binary.BIT8) === binary.BIT8
      let originClient = 0
      let originClock = 0
      if (hasOrigin) {
        originClient = readSafeVarUint(restDecoder)
        originClock = readSafeVarUint(restDecoder)
      }
      const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
      let rightOriginClient = 0
      let rightOriginClock = 0
      if (hasRightOrigin) {
        rightOriginClient = readSafeVarUint(restDecoder)
        rightOriginClock = readSafeVarUint(restDecoder)
      }
      let parentInfo = 0
      let parentStrPos = 0
      let parentClient = 0
      let parentClock = 0
      let hasParentSub = false
      let parentSubPos = 0
      if (cantCopyParentInfo) {
        parentInfo = readSafeVarUint(restDecoder)
        if (parentInfo !== 0 && parentInfo !== 1) {
          throw error.unexpectedCase()
        }
        if (parentInfo === 1) {
          parentStrPos = restDecoder.pos
          skipVarStringV1(restDecoder)
        } else {
          parentClient = readSafeVarUint(restDecoder)
          parentClock = readSafeVarUint(restDecoder)
        }
        hasParentSub = (info & binary.BIT6) === binary.BIT6
        if (hasParentSub) {
          parentSubPos = restDecoder.pos
          skipVarStringV1(restDecoder)
        }
      }
      /** @type {import('../structs/Item.js').AbstractContent | string} */
      let straddleContent
      let straddleLen
      switch (ref) {
        case 4: { // ContentString
          const strStartPos = restDecoder.pos
          const len = skipVarStringV1(restDecoder)
          if (len === 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          if (len <= svClock - clock) {
            clock += len
            continue
          }
          restDecoder.pos = strStartPos
          straddleContent = decoder.readString()
          straddleLen = len
          break
        }
        case 6: { // ContentFormat (len === 1, guaranteed clock + 1 <= svClock)
          skipVarStringV1(restDecoder)
          skipJSONV1(restDecoder)
          clock += 1
          continue
        }
        case 1: { // ContentDeleted
          const len = readSafeVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          if (len <= svClock - clock) {
            clock += len
            continue
          }
          straddleContent = createContentDeleted(len)
          straddleLen = len
          break
        }
        case 8: { // ContentAny
          const len = readSafeVarUint(restDecoder)
          if (len <= 0) {
            throw error.unexpectedCase()
          }
          if (len > arrLen - restDecoder.pos) {
            throw error.create('Unexpected end of array')
          }
          if (len <= svClock - clock) {
            for (let k = 0; k < len; k++) {
              skipSafeAny(restDecoder)
            }
            clock += len
            continue
          }
          if (len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          const cs = len <= 256 ? new Array(len) : []
          for (let k = 0; k < len; k++) {
            if (len <= 256) {
              cs[k] = decoder.readAny()
            } else {
              cs.push(decoder.readAny())
            }
          }
          straddleContent = new ContentAny(cs)
          straddleLen = len
          break
        }
        case 7: { // ContentType (len === 1)
          const typeRef = readSafeVarUint(restDecoder)
          if (typeRef < 0 || typeRef > 6) {
            throw error.unexpectedCase()
          }
          if (typeRef === 3 || typeRef === 5) {
            skipVarStringV1(restDecoder)
          }
          clock += 1
          continue
        }
        case 3: { // ContentBinary (len === 1)
          skipBuf(restDecoder)
          clock += 1
          continue
        }
        case 5: { // ContentEmbed (len === 1)
          skipJSONV1(restDecoder)
          clock += 1
          continue
        }
        case 2: { // ContentJSON
          const len = readSafeVarUint(restDecoder)
          if (len <= 0) {
            throw error.unexpectedCase()
          }
          if (len * 2 > arrLen - restDecoder.pos) {
            throw error.create('Unexpected end of array')
          }
          if (len <= svClock - clock) {
            for (let k = 0; k < len; k++) {
              const s = decoder.readString()
              if (s !== 'undefined') {
                JSON.parse(s)
              }
            }
            clock += len
            continue
          }
          const cs = len <= 256 ? new Array(len) : []
          for (let k = 0; k < len; k++) {
            const s = decoder.readString()
            const v = s === 'undefined' ? undefined : JSON.parse(s)
            if (len <= 256) {
              cs[k] = v
            } else {
              cs.push(v)
            }
          }
          if (len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          straddleContent = new ContentJSON(cs)
          straddleLen = len
          break
        }
        case 9: { // ContentDoc (len === 1)
          skipVarStringV1(restDecoder)
          const opts = readSafeAny(restDecoder)
          if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
            throw error.unexpectedCase()
          }
          clock += 1
          continue
        }
        default:
          throw error.unexpectedCase()
      }
      // Materialize the single straddling Item
      let parent = null
      let parentSub = null
      if (cantCopyParentInfo) {
        const savedPos = restDecoder.pos
        if (parentInfo === 1) {
          restDecoder.pos = parentStrPos
          parent = decoder.readString()
        } else {
          parent = createID(parentClient, parentClock)
        }
        if (hasParentSub) {
          restDecoder.pos = parentSubPos
          parentSub = decoder.readString()
        }
        restDecoder.pos = savedPos
      }
      const struct = createItemRaw(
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
        straddleContent
      )
      writeStructToLazyStructWriter(lazyStructWriter, struct, svClock - clock, 0)
      clock += straddleLen
      break
    }
    // Phase 2: Emit all remaining structs of this client (including any Skips) with offset 0.
    if (streamV1 && j < numberOfStructs) {
      const outRest = lazyStructWriter.encoder.restEncoder
      while (j < numberOfStructs) {
        j++
        if (restDecoder.pos >= arrLen) {
          throw error.create('Unexpected end of array')
        }
        const info = arr[restDecoder.pos++]
        const ref = binary.BITS5 & info
        clock += streamStructV1ToV1(decoder, restDecoder, outRest, info, ref, clock)
        lazyStructWriter.written++
      }
    } else {
      while (j < numberOfStructs) {
        j++
        if (restDecoder.pos >= arrLen) {
          throw error.create('Unexpected end of array')
        }
        const info = arr[restDecoder.pos++]
        const ref = binary.BITS5 & info
        const struct = decodeStructV1(decoder, restDecoder, info, ref, client, clock)
        clock += struct.length
        writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
      }
    }
  }
}

/**
 * Skip one V2 string entry from `decoder` (supporting both raw-UTF-8 and decoded-string modes)
 * and return its exact UTF-16 code-unit length.
 *
 * @param {UpdateDecoderV2} decoder
 * @return {number}
 */
const skipV2String = decoder => {
  const strDec = decoder.stringDecoder
  const len = readUintOptRle(strDec.decoder)
  if (decoder._rawStrMode) {
    if (decoder._rawStrAscii) {
      if (len < 0 || len > decoder._rawStrEnd - decoder._rawStrPos) {
        throw error.create('Unexpected end of array')
      }
      decoder._rawStrPos += len
      strDec.spos += len
      return len
    }
    skipRawUtf8Slice(decoder, len)
    return len
  }
  const end = strDec.spos + len
  if (len < 0 || len > strDec.str.length - strDec.spos) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
  return len
}

/**
 * Skip a V2 key entry in Phase 1 while keeping `decoder.keys` 100% synchronized whenever any
 * later back-reference (`keyClock < keyCount`) is possible. On provably monotonic V2 key
 * streams (`_discardKeys && pos >= arr.length && diff > 0`), skips the string directly with
 * zero JS string allocation and zero `_keyCache` hashing.
 *
 * @param {UpdateDecoderV2} decoder
 */
const skipV2Key = decoder => {
  const kcd = decoder.keyClockDecoder
  const keyClock = readIntDiffOptRle(kcd)
  const keyCount = decoder._discardKeys ? decoder._keyCount : decoder.keys.length
  if (keyClock === keyCount) {
    if (decoder._discardKeys && kcd.pos >= kcd.arr.length && kcd.diff > 0) {
      decoder._keyCount = keyCount + 1
      skipV2String(decoder)
      return
    }
    const key = decoder.readString()
    decoder.keys.push(key)
    decoder._keyCount = keyCount + 1
    return
  }
  if (keyClock >= 0 && keyClock < keyCount) {
    return
  }
  throw error.unexpectedCase()
}

/**
 * Copy one V2 string entry from `decoder` directly into a standard `UpdateEncoderV2`'s string
 * substream, returning its exact UTF-16 code-unit length.
 *
 * - Raw-UTF-8 mode (`decoder._rawStrMode && outStrBytes !== null`): validates RFC 3629 UTF-8
 *   and copies raw bytes straight into `outStrBytes` with zero UTF-16 decode/encode roundtrip,
 *   falling back to `readRawStringSlice` + `writeV2StringDirect` on rare cross-slice split
 *   surrogate pairs for exact `1A-P1-3` parity.
 * - Decoded-string mode (`!decoder._rawStrMode`): encodes directly from `strDec.str` slice via
 *   `writeV2StringSliceDirect` (zero `copyFlatStringSlice` / `pushFlatNonAsciiParts`).
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV2['_strBytes']} outStrBytes
 * @param {encoding.StringEncoder} outStrEnc
 * @param {encoding.UintOptRleEncoder} outStrLensEnc
 * @return {number}
 */
const copyV2StringToV2 = (decoder, outStrBytes, outStrEnc, outStrLensEnc) => {
  const strDec = decoder.stringDecoder
  const len = readUintOptRle(strDec.decoder)
  if (decoder._rawStrMode) {
    if (len < 0) {
      throw error.create('Unexpected end of array')
    }
    if (len === 0) {
      writeUintOptRleFast(outStrLensEnc, 0)
      return 0
    }
    const bStart = decoder._rawStrPos
    if (decoder._rawStrAscii) {
      if (len > decoder._rawStrEnd - bStart) {
        throw error.create('Unexpected end of array')
      }
      if (outStrBytes !== null) {
        decoder._rawStrPos = bStart + len
        strDec.spos += len
        writeRawUtf8Bytes(outStrBytes, decoder._rawStrArr, bStart, len)
        writeUintOptRleFast(outStrLensEnc, len)
        return len
      }
    } else if (outStrBytes !== null && scanRawUtf8Units(decoder, len)) {
      writeRawUtf8Bytes(outStrBytes, decoder._rawStrArr, bStart, decoder._rawStrPos - bStart)
      writeUintOptRleFast(outStrLensEnc, len)
      return len
    }
    const s = readRawStringSlice(decoder, len)
    strDec.spos += len
    writeV2StringDirect(outStrBytes, outStrEnc, outStrLensEnc, s)
    return len
  }
  const spos = strDec.spos
  const end = spos + len
  if (len < 0 || len > strDec.str.length - spos) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
  writeV2StringSliceDirect(outStrBytes, outStrEnc, outStrLensEnc, strDec.str, spos, len)
  return len
}

/**
 * Stream a V2 key entry from `decoder` into a standard `UpdateEncoderV2`, bypassing JS string
 * allocation and `_keyCache` on provably monotonic key streams while preserving exact
 * `decoder.keys` back-reference and `outEnc.keyMap` semantics.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV2} outEnc
 * @param {encoding.IntDiffOptRleEncoder} outKeyClockEnc
 * @param {UpdateEncoderV2['_strBytes']} outStrBytes
 * @param {encoding.StringEncoder} outStrEnc
 * @param {encoding.UintOptRleEncoder} outStrLensEnc
 */
const streamV2KeyToV2 = (decoder, outEnc, outKeyClockEnc, outStrBytes, outStrEnc, outStrLensEnc) => {
  const kcd = decoder.keyClockDecoder
  const keyClock = readIntDiffOptRle(kcd)
  const keyCount = decoder._discardKeys ? decoder._keyCount : decoder.keys.length
  if (keyClock === keyCount) {
    if (decoder._discardKeys && kcd.pos >= kcd.arr.length && kcd.diff > 0 && outEnc.keyMap.size === 0) {
      // Canonical `UpdateEncoderV2` streams always assign unique monotonic keyClocks, so raw-byte
      // passthrough is bit-exact on canonical V2 inputs and semantically identical on non-canonical
      // inputs that duplicate monotonic key strings.
      decoder._keyCount = keyCount + 1
      writeIntDiffOptRleFast(outKeyClockEnc, outEnc.keyClock++)
      copyV2StringToV2(decoder, outStrBytes, outStrEnc, outStrLensEnc)
      return
    }
    const key = decoder.readString()
    if (!decoder._discardKeys || kcd.pos < kcd.arr.length || kcd.diff <= 0) {
      decoder.keys.push(key)
    }
    decoder._keyCount = keyCount + 1
    writeV2KeyDirect(outEnc, outKeyClockEnc, outStrBytes, outStrEnc, outStrLensEnc, key)
    return
  }
  if (keyClock >= 0 && keyClock < keyCount) {
    const key = decoder.keys[keyClock]
    writeV2KeyDirect(outEnc, outKeyClockEnc, outStrBytes, outStrEnc, outStrLensEnc, key)
    return
  }
  throw error.unexpectedCase()
}

/**
 * Dedicated per-client Phase 2 zero-`Item` V2 -> V2 streaming loop for `diffStructsToWriterV2`.
 * Kept separate from Phase 1 so V8 TurboFan compiles and inlines both loops independently without
 * exceeding inlining budgets or cross-deoptimizing `0%` vs `95%` sync shapes.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV2} outEncV2
 * @param {LazyStructWriter} lazyStructWriter
 * @param {number} clock
 * @param {number} remaining
 * @param {number} firstInfo
 * @param {number} firstRef
 * @param {{ decoded: number, lastPos: number, budget: number, extra: number } | null} v2State
 */
const streamClientStructsV2 = (decoder, outEncV2, lazyStructWriter, clock, remaining, firstInfo, firstRef, v2State) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const parentInfoDecoder = decoder.parentInfoDecoder
  const stringDecoder = decoder.stringDecoder
  const typeRefDecoder = decoder.typeRefDecoder
  const lenDecoder = decoder.lenDecoder
  const rawMode = decoder._rawStrMode
  const outRest = outEncV2.restEncoder
  const oClient = outEncV2.clientEncoder
  const oLeftClock = outEncV2.leftClockEncoder
  const oRightClock = outEncV2.rightClockEncoder
  const oInfo = outEncV2.infoEncoder
  const oParentInfo = outEncV2.parentInfoEncoder
  const oTypeRef = outEncV2.typeRefEncoder
  const oLen = outEncV2.lenEncoder
  const oKeyClock = outEncV2.keyClockEncoder
  const outStrBytes = outEncV2._strBytes
  const oStrEnc = outEncV2.stringEncoder
  const oStrLens = oStrEnc.lensE
  let written = lazyStructWriter.written
  let rem = remaining
  let decoded = v2State !== null ? v2State.decoded : 0
  let lastPos = v2State !== null ? v2State.lastPos : 0
  let budget = v2State !== null ? v2State.budget : 0
  let extra = v2State !== null ? v2State.extra : 0
  while (firstInfo !== -1 || rem > 0) {
    let info
    let ref
    if (firstInfo !== -1) {
      info = firstInfo
      ref = firstRef
      firstInfo = -1
    } else {
      rem--
      info = readRleUint8(infoDecoder)
      ref = binary.BITS5 & info
      if (v2State !== null) {
        decoded++
        if (ref === 7) {
          extra += v2ContentTypeExtraCost
        }
        if ((decoded & v2BlockBudgetCheckMask) === 0) {
          const readPos = getDecoderReadPos(decoder)
          const deltaConsumed = readPos - lastPos
          lastPos = readPos
          budget = math.min(maxV2BlocksBase, budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + extra))
          extra = 0
          if (!(budget >= 0)) {
            throw error.create('Update exceeds maximum block limit')
          }
        }
      }
    }
    if (ref === 0) { // GC
      const len = readUintOptRle(lenDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      writeRleUint8Fast(oInfo, 0)
      writeUintOptRleFast(oLen, len)
      clock += len
      written++
      continue
    }
    if (ref === 10) { // Skip
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      writeRleUint8Fast(oInfo, 10)
      writeVarUintFast(outRest, len)
      clock += len
      written++
      continue
    }
    const cantCopyParentInfo = (info & 192) === 0
    writeRleUint8Fast(oInfo, cantCopyParentInfo ? info : (info & ~32))
    if ((info & 128) !== 0) {
      writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
      writeIntDiffOptRleFast(oLeftClock, readIntDiffOptRle(leftClockDecoder))
    }
    if ((info & 64) !== 0) {
      writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
      writeIntDiffOptRleFast(oRightClock, readIntDiffOptRle(rightClockDecoder))
    }
    if (cantCopyParentInfo) {
      const pi = readRleUint8(parentInfoDecoder)
      if (pi !== 0 && pi !== 1) {
        throw error.unexpectedCase()
      }
      writeRleUint8Fast(oParentInfo, pi)
      if (pi === 1) {
        copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
      } else {
        writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
        writeIntDiffOptRleFast(oLeftClock, readIntDiffOptRle(leftClockDecoder))
      }
      if ((info & 32) !== 0) {
        copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
      }
    }
    let len
    switch (ref) {
      case 4: { // ContentString
        len = copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
        if (len === 0) {
          throw error.unexpectedCase()
        }
        break
      }
      case 6: { // ContentFormat
        streamV2KeyToV2(decoder, outEncV2, oKeyClock, outStrBytes, oStrEnc, oStrLens)
        writeFastAny(outRest, decoder.readJSON())
        len = 1
        break
      }
      case 1: { // ContentDeleted
        len = readUintOptRle(lenDecoder)
        if (len <= 0) {
          throw error.unexpectedCase()
        }
        writeUintOptRleFast(oLen, len)
        break
      }
      case 8: { // ContentAny
        len = readUintOptRle(lenDecoder)
        if (len <= 0) {
          throw error.unexpectedCase()
        }
        if (len > arrLen - restDecoder.pos) {
          throw error.create('Unexpected end of array')
        }
        writeUintOptRleFast(oLen, len)
        for (let k = 0; k < len; k++) {
          writeFastAny(outRest, decoder.readAny())
        }
        break
      }
      case 7: { // ContentType
        const typeRef = readUintOptRle(typeRefDecoder)
        if (typeRef < 0 || typeRef > 6) {
          throw error.unexpectedCase()
        }
        writeUintOptRleFast(oTypeRef, typeRef)
        if (typeRef === 3 || typeRef === 5) {
          streamV2KeyToV2(decoder, outEncV2, oKeyClock, outStrBytes, oStrEnc, oStrLens)
        }
        len = 1
        break
      }
      case 3: { // ContentBinary (zero-copy subarray -> output)
        const binLen = readSafeVarUint(restDecoder)
        if (binLen > arrLen - restDecoder.pos) {
          throw error.create('Unexpected end of array')
        }
        writeVarUintFast(outRest, binLen)
        encoding.writeUint8Array(outRest, restDecoder.arr.subarray(restDecoder.pos, restDecoder.pos + binLen))
        restDecoder.pos += binLen
        len = 1
        break
      }
      case 5: { // ContentEmbed
        writeFastAny(outRest, decoder.readJSON())
        len = 1
        break
      }
      case 2: { // ContentJSON
        len = readUintOptRle(lenDecoder)
        if (len <= 0) {
          throw error.unexpectedCase()
        }
        const strRem = rawMode
          ? ((decoder._rawStrEnd - decoder._rawStrPos) + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
          : (stringDecoder.str.length - stringDecoder.spos)
        if (len > strRem) {
          throw error.create('Unexpected end of array')
        }
        writeUintOptRleFast(oLen, len)
        for (let k = 0; k < len; k++) {
          const s = decoder.readString()
          const v = s === 'undefined' ? undefined : JSON.parse(s)
          writeV2StringDirect(outStrBytes, oStrEnc, oStrLens, v === undefined ? 'undefined' : JSON.stringify(v))
        }
        break
      }
      case 9: { // ContentDoc
        copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
        const opts = decoder.readAny()
        if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
          throw error.unexpectedCase()
        }
        writeFastAny(outRest, opts)
        len = 1
        break
      }
      default:
        throw error.unexpectedCase()
    }
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    clock += len
    written++
  }
  lazyStructWriter.written = written
  if (v2State !== null) {
    v2State.decoded = decoded
    v2State.lastPos = lastPos
    v2State.budget = budget
    v2State.extra = extra
  }
}

/**
 * Cold helper (at most once per client) to materialize and emit a single straddling V2 Item
 * whose `[clock, clock + len)` range crosses `svClock`. Kept out-of-line so Phase 1 stays compact.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {LazyStructWriter} lazyStructWriter
 * @param {number} client
 * @param {number} clock
 * @param {number} svClock
 * @param {number} originClient
 * @param {number} originClock
 * @param {boolean} hasOrigin
 * @param {number} rightOriginClient
 * @param {number} rightOriginClock
 * @param {boolean} hasRightOrigin
 * @param {boolean} cantCopyParentInfo
 * @param {number} parentInfo
 * @param {number} parentStrStart
 * @param {number} parentRawPend
 * @param {number} parentStrLen
 * @param {number} parentClient
 * @param {number} parentClock
 * @param {boolean} hasParentSub
 * @param {number} parentSubStart
 * @param {number} parentSubRawPend
 * @param {number} parentSubLen
 * @param {import('../structs/Item.js').AbstractContent | string} straddleContent
 */
const emitStraddleItemV2 = (
  decoder, lazyStructWriter, client, clock, svClock,
  originClient, originClock, hasOrigin, rightOriginClient, rightOriginClock, hasRightOrigin,
  cantCopyParentInfo, parentInfo, parentStrStart, parentRawPend, parentStrLen, parentClient, parentClock,
  hasParentSub, parentSubStart, parentSubRawPend, parentSubLen, straddleContent
) => {
  let parent = null
  let parentSub = null
  if (cantCopyParentInfo) {
    if (decoder._rawStrMode) {
      const endPos = decoder._rawStrPos
      const endPend = decoder._rawPendingLowSurr
      if (parentInfo === 1) {
        if (parentStrLen === 0) {
          parent = ''
        } else {
          decoder._rawStrPos = parentStrStart
          decoder._rawPendingLowSurr = parentRawPend
          parent = readRawStringSlice(decoder, parentStrLen)
        }
      } else {
        parent = createID(parentClient, parentClock)
      }
      if (hasParentSub) {
        if (parentSubLen === 0) {
          parentSub = ''
        } else {
          decoder._rawStrPos = parentSubStart
          decoder._rawPendingLowSurr = parentSubRawPend
          parentSub = readRawStringSlice(decoder, parentSubLen)
        }
      }
      decoder._rawStrPos = endPos
      decoder._rawPendingLowSurr = endPend
    } else {
      const str = decoder.stringDecoder.str
      if (parentInfo === 1) {
        parent = str.slice(parentStrStart, parentStrStart + parentStrLen)
      } else {
        parent = createID(parentClient, parentClock)
      }
      if (hasParentSub) {
        parentSub = str.slice(parentSubStart, parentSubStart + parentSubLen)
      }
    }
  }
  const struct = createItemRaw(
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
    straddleContent
  )
  writeStructToLazyStructWriter(lazyStructWriter, struct, svClock - clock, 0)
}

/**
 * Zero-`Item` prefix-skipping + Phase-2 streaming V2 struct diff driver for `diffUpdateV2`.
 * Preserves exact 11-substream cursor alignment, `UpdateDecoderV2.keys` dictionary synchronization
 * for cross-client key back-references, raw-UTF-8 streaming (`_rawStrMode`), and the V2 RLE DoS
 * sliding-window budget.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {Map<number, number>} state
 * @param {LazyStructWriter} lazyStructWriter
 */
const diffStructsToWriterV2 = (decoder, state, lazyStructWriter) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const enforceV2Limit = !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxStructs = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  const v2State = enforceV2Limit
    ? { decoded: 0, lastPos: getDecoderReadPos(decoder), budget: maxV2BlocksBase, extra: 0 }
    : null
  let totalStructs = 0
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const parentInfoDecoder = decoder.parentInfoDecoder
  const stringDecoder = decoder.stringDecoder
  const typeRefDecoder = decoder.typeRefDecoder
  const lenDecoder = decoder.lenDecoder
  const rawMode = decoder._rawStrMode
  const outEncV2 = lazyStructWriter._isStdV2 ? /** @type {UpdateEncoderV2} */ (lazyStructWriter.encoder) : null
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readUintOptRle(clientDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (enforceV2Limit) {
      totalStructs += numberOfStructs
      if (!(numberOfStructs >= 0) || !(totalStructs <= maxStructs)) {
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    const svClock = state.get(client) || 0
    let j = 0
    let firstInfo = -1
    let firstRef = 0
    // Phase 1: Skip leading Skips and all structs ending at or before svClock.
    while (j < numberOfStructs) {
      j++
      const info = readRleUint8(infoDecoder)
      const ref = binary.BITS5 & info
      if (v2State !== null) {
        v2State.decoded++
        if (ref === 7) {
          v2State.extra += v2ContentTypeExtraCost
        }
        if ((v2State.decoded & v2BlockBudgetCheckMask) === 0) {
          const readPos = getDecoderReadPos(decoder)
          const deltaConsumed = readPos - v2State.lastPos
          v2State.lastPos = readPos
          v2State.budget = math.min(maxV2BlocksBase, v2State.budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + v2State.extra))
          v2State.extra = 0
          if (!(v2State.budget >= 0)) {
            throw error.create('Update exceeds maximum block limit')
          }
        }
      }
      if (ref === 10) { // Leading Skip before first emitted struct is never written
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
        continue
      }
      if (clock >= svClock) {
        if (outEncV2 !== null) {
          if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
            flushLazyStructWriter(lazyStructWriter)
          }
          if (lazyStructWriter.written === 0) {
            lazyStructWriter.currClient = client
            writeUintOptRleFast(outEncV2.clientEncoder, client)
            writeVarUintFast(outEncV2.restEncoder, clock)
          }
          firstInfo = info
          firstRef = ref
        } else {
          const struct = decodeStructV2(decoder, restDecoder, info, ref, client, clock)
          clock += struct.length
          writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
        }
        break
      }
      // Here ref !== 10 and clock < svClock (both non-negative safe integers, so clock + 1 <= svClock).
      if (ref === 0) { // GC
        const len = readUintOptRle(lenDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        if (len <= svClock - clock) {
          clock += len
          continue
        }
        const struct = createGCRaw(client, clock, len)
        writeStructToLazyStructWriter(lazyStructWriter, struct, svClock - clock, 0)
        clock += len
        break
      }
      // Item header (stack-only, zero heap allocation when skipped)
      const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
      const hasOrigin = (info & binary.BIT8) === binary.BIT8
      let originClient = 0
      let originClock = 0
      if (hasOrigin) {
        originClient = readUintOptRle(clientDecoder)
        originClock = readIntDiffOptRle(leftClockDecoder)
      }
      const hasRightOrigin = (info & binary.BIT7) === binary.BIT7
      let rightOriginClient = 0
      let rightOriginClock = 0
      if (hasRightOrigin) {
        rightOriginClient = readUintOptRle(clientDecoder)
        rightOriginClock = readIntDiffOptRle(rightClockDecoder)
      }
      let parentInfo = 0
      let parentStrStart = 0
      let parentRawPend = 0
      let parentStrLen = 0
      let parentClient = 0
      let parentClock = 0
      let hasParentSub = false
      let parentSubStart = 0
      let parentSubRawPend = 0
      let parentSubLen = 0
      if (cantCopyParentInfo) {
        parentInfo = readRleUint8(parentInfoDecoder)
        if (parentInfo !== 0 && parentInfo !== 1) {
          throw error.unexpectedCase()
        }
        if (parentInfo === 1) {
          parentStrStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
          parentRawPend = rawMode ? decoder._rawPendingLowSurr : 0
          parentStrLen = skipV2String(decoder)
        } else {
          parentClient = readUintOptRle(clientDecoder)
          parentClock = readIntDiffOptRle(leftClockDecoder)
        }
        hasParentSub = (info & binary.BIT6) === binary.BIT6
        if (hasParentSub) {
          parentSubStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
          parentSubRawPend = rawMode ? decoder._rawPendingLowSurr : 0
          parentSubLen = skipV2String(decoder)
        }
      }
      /** @type {import('../structs/Item.js').AbstractContent | string} */
      let straddleContent
      let straddleLen
      switch (ref) {
        case 4: { // ContentString
          const strStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
          const strRawPend = rawMode ? decoder._rawPendingLowSurr : 0
          const len = skipV2String(decoder)
          if (len === 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          if (len <= svClock - clock) {
            clock += len
            continue
          }
          if (rawMode) {
            const endPos = decoder._rawStrPos
            const endPend = decoder._rawPendingLowSurr
            decoder._rawStrPos = strStart
            decoder._rawPendingLowSurr = strRawPend
            straddleContent = readRawStringSlice(decoder, len)
            decoder._rawStrPos = endPos
            decoder._rawPendingLowSurr = endPend
          } else {
            straddleContent = stringDecoder.str.slice(strStart, strStart + len)
          }
          straddleLen = len
          break
        }
        case 6: { // ContentFormat (len === 1; keep decoder.keys synced if back-refs possible)
          skipV2Key(decoder)
          skipSafeAny(restDecoder)
          clock += 1
          continue
        }
        case 1: { // ContentDeleted
          const len = readUintOptRle(lenDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          if (len <= svClock - clock) {
            clock += len
            continue
          }
          straddleContent = createContentDeleted(len)
          straddleLen = len
          break
        }
        case 8: { // ContentAny
          const len = readUintOptRle(lenDecoder)
          if (len <= 0) {
            throw error.unexpectedCase()
          }
          if (len > arrLen - restDecoder.pos) {
            throw error.create('Unexpected end of array')
          }
          if (len <= svClock - clock) {
            for (let k = 0; k < len; k++) {
              skipSafeAny(restDecoder)
            }
            clock += len
            continue
          }
          if (len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          const cs = len <= 256 ? new Array(len) : []
          for (let k = 0; k < len; k++) {
            if (len <= 256) {
              cs[k] = decoder.readAny()
            } else {
              cs.push(decoder.readAny())
            }
          }
          straddleContent = new ContentAny(cs)
          straddleLen = len
          break
        }
        case 7: { // ContentType (len === 1; keep decoder.keys synced if back-refs possible)
          const typeRef = readUintOptRle(typeRefDecoder)
          if (typeRef < 0 || typeRef > 6) {
            throw error.unexpectedCase()
          }
          if (typeRef === 3 || typeRef === 5) {
            skipV2Key(decoder)
          }
          clock += 1
          continue
        }
        case 3: { // ContentBinary (len === 1)
          skipBuf(restDecoder)
          clock += 1
          continue
        }
        case 5: { // ContentEmbed (len === 1)
          skipSafeAny(restDecoder)
          clock += 1
          continue
        }
        case 2: { // ContentJSON
          const len = readUintOptRle(lenDecoder)
          if (len <= 0) {
            throw error.unexpectedCase()
          }
          const strRem = rawMode
            ? ((decoder._rawStrEnd - decoder._rawStrPos) + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
            : (stringDecoder.str.length - stringDecoder.spos)
          if (len > strRem) {
            throw error.create('Unexpected end of array')
          }
          if (len <= svClock - clock) {
            for (let k = 0; k < len; k++) {
              const s = decoder.readString()
              if (s !== 'undefined') {
                JSON.parse(s)
              }
            }
            clock += len
            continue
          }
          const cs = len <= 256 ? new Array(len) : []
          for (let k = 0; k < len; k++) {
            const s = decoder.readString()
            const v = s === 'undefined' ? undefined : JSON.parse(s)
            if (len <= 256) {
              cs[k] = v
            } else {
              cs.push(v)
            }
          }
          if (len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          straddleContent = new ContentJSON(cs)
          straddleLen = len
          break
        }
        case 9: { // ContentDoc (len === 1)
          skipV2String(decoder)
          const opts = readSafeAny(restDecoder)
          if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
            throw error.unexpectedCase()
          }
          clock += 1
          continue
        }
        default:
          throw error.unexpectedCase()
      }
      emitStraddleItemV2(
        decoder, lazyStructWriter, client, clock, svClock,
        originClient, originClock, hasOrigin, rightOriginClient, rightOriginClock, hasRightOrigin,
        cantCopyParentInfo, parentInfo, parentStrStart, parentRawPend, parentStrLen, parentClient, parentClock,
        hasParentSub, parentSubStart, parentSubRawPend, parentSubLen, straddleContent
      )
      clock += straddleLen
      break
    }
    // Phase 2: Emit all remaining structs of this client (including any Skips) with offset 0.
    if (outEncV2 !== null && (firstInfo !== -1 || j < numberOfStructs)) {
      streamClientStructsV2(decoder, outEncV2, lazyStructWriter, clock, numberOfStructs - j, firstInfo, firstRef, v2State)
    } else {
      while (j < numberOfStructs) {
        j++
        const info = readRleUint8(infoDecoder)
        const ref = binary.BITS5 & info
        if (v2State !== null) {
          v2State.decoded++
          if (ref === 7) {
            v2State.extra += v2ContentTypeExtraCost
          }
          if ((v2State.decoded & v2BlockBudgetCheckMask) === 0) {
            const readPos = getDecoderReadPos(decoder)
            const deltaConsumed = readPos - v2State.lastPos
            v2State.lastPos = readPos
            v2State.budget = math.min(maxV2BlocksBase, v2State.budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + v2State.extra))
            v2State.extra = 0
            if (!(v2State.budget >= 0)) {
              throw error.create('Update exceeds maximum block limit')
            }
          }
        }
        const struct = decodeStructV2(decoder, restDecoder, info, ref, client, clock)
        clock += struct.length
        writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
      }
    }
  }
}

/**
 * Fast-path struct diffing for standard `UpdateDecoderV1` and `UpdateDecoderV2` decoders.
 * Returns `false` for custom decoder subclasses so callers fall back to `LazyStructReader`.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @param {Map<number, number>} state
 * @param {LazyStructWriter} lazyStructWriter
 * @return {boolean}
 * @private
 */
export const diffStructsToWriter = (decoder, state, lazyStructWriter) => {
  if (isStandardUpdateDecoderV1(decoder)) {
    diffStructsToWriterV1(/** @type {UpdateDecoderV1} */ (decoder), state, lazyStructWriter)
    return true
  }
  if (isStandardUpdateDecoderV2(decoder)) {
    diffStructsToWriterV2(/** @type {UpdateDecoderV2} */ (decoder), state, lazyStructWriter)
    return true
  }
  return false
}

/**
 * @param {Uint8Array} update
 * @param {typeof IdSetEncoderV1 | typeof IdSetEncoderV2} YEncoder
 * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} YDecoder
 * @return {Uint8Array<ArrayBuffer>}
 */
export const encodeStateVectorFromUpdateV2 = (update, YEncoder = IdSetEncoderV2, YDecoder = UpdateDecoderV2) => {
  const encoder = new YEncoder()
  const decoder = new YDecoder(decoding.createDecoder(update))
  if (isStandardUpdateDecoderV1(decoder)) {
    const size = scanUpdateMetadataV1(/** @type {UpdateDecoderV1} */ (decoder), encoder.restEncoder, null)
    if (size === 0) {
      encoding.writeVarUint(encoder.restEncoder, 0)
      return encoder.toUint8Array()
    }
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, size)
    encoding.writeBinaryEncoder(enc, encoder.restEncoder)
    encoder.restEncoder = enc
    return encoder.toUint8Array()
  }
  if (isStandardUpdateDecoderV2(decoder)) {
    const size = scanUpdateMetadataV2(/** @type {UpdateDecoderV2} */ (decoder), encoder.restEncoder, null)
    if (size === 0) {
      encoding.writeVarUint(encoder.restEncoder, 0)
      return encoder.toUint8Array()
    }
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, size)
    encoding.writeBinaryEncoder(enc, encoder.restEncoder)
    encoder.restEncoder = enc
    return encoder.toUint8Array()
  }
  const updateDecoder = new LazyStructReader(decoder, false)
  let curr = updateDecoder.curr
  if (curr !== null) {
    let size = 0
    let currClient = curr._client
    let stopCounting = curr._clock !== 0 // must start at 0
    let currClock = 0
    for (; curr !== null; curr = updateDecoder.next()) {
      if (currClient !== curr._client) {
        if (currClock !== 0) {
          size++
          // We found a new client
          // write what we have to the encoder
          encoding.writeVarUint(encoder.restEncoder, currClient)
          encoding.writeVarUint(encoder.restEncoder, currClock)
        }
        currClient = curr._client
        currClock = 0
        stopCounting = curr._clock !== 0
      }
      // we ignore skips
      if (curr.constructor === Skip) {
        stopCounting = true
      }
      if (!stopCounting) {
        currClock = curr._clock + curr.length
      }
    }
    // write what we have
    if (currClock !== 0) {
      size++
      encoding.writeVarUint(encoder.restEncoder, currClient)
      encoding.writeVarUint(encoder.restEncoder, currClock)
    }
    // prepend the size of the state vector
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, size)
    encoding.writeBinaryEncoder(enc, encoder.restEncoder)
    encoder.restEncoder = enc
    return encoder.toUint8Array()
  } else {
    encoding.writeVarUint(encoder.restEncoder, 0)
    return encoder.toUint8Array()
  }
}

/**
 * @param {Uint8Array} update
 * @return {Uint8Array<ArrayBuffer>}
 */
export const encodeStateVectorFromUpdate = update => encodeStateVectorFromUpdateV2(update, IdSetEncoderV1, UpdateDecoderV1)

/**
 * @param {Uint8Array} update
 * @param {typeof UpdateDecoderV2 | typeof UpdateDecoderV1} [YDecoder]
 * @return {ContentIds}
 */
export const createContentIdsFromUpdateV2 = (update, YDecoder = UpdateDecoderV2) => {
  const updateDecoder = new YDecoder(decoding.createDecoder(update))
  const inserts = createIdSet()
  if (isStandardUpdateDecoderV1(updateDecoder)) {
    scanUpdateMetadataV1(/** @type {UpdateDecoderV1} */ (updateDecoder), null, inserts)
    const deletes = readIdSet(updateDecoder)
    return { inserts, deletes }
  }
  if (isStandardUpdateDecoderV2(updateDecoder)) {
    scanUpdateMetadataV2(/** @type {UpdateDecoderV2} */ (updateDecoder), null, inserts)
    const deletes = readIdSet(updateDecoder)
    return { inserts, deletes }
  }
  const lazyDecoder = new LazyStructReader(updateDecoder, true)
  let lastClientId = -1
  let lastClock = 0
  let lastLen = 0
  for (let curr = lazyDecoder.curr; curr !== null; curr = lazyDecoder.next()) {
    if (lastClientId === curr._client && lastClock + lastLen === curr._clock) {
      // default case: extend prev entry
      lastLen += curr.length
    } else {
      if (lastClientId >= 0) {
        inserts.add(lastClientId, lastClock, lastLen)
      }
      lastClientId = curr._client
      lastClock = curr._clock
      lastLen = curr.length
    }
  }
  if (lastClientId >= 0) {
    inserts.add(lastClientId, lastClock, lastLen)
  }
  const deletes = readIdSet(updateDecoder)
  return { inserts, deletes }
}

/**
 * @param {Uint8Array} update
 * @return {ContentIds}
 */
export const createContentIdsFromUpdate = update => createContentIdsFromUpdateV2(update, UpdateDecoderV1)

/**
 * This method is intended to slice any kind of struct and retrieve the right part.
 * It does not handle side-effects, so it should only be used by the lazy-encoder.
 *
 * @param {Item | GC | Skip} left
 * @param {number} diff
 * @return {Item | GC | Skip}
 */
export const sliceStruct = (left, diff) => {
  if (left.constructor === GC) {
    return createGCRaw(left._client, left._clock + diff, left.length - diff)
  } else if (left.constructor === Skip) {
    return createSkipRaw(left._client, left._clock + diff, left.length - diff)
  } else {
    const leftItem = /** @type {Item} */ (left)
    const client = leftItem._client
    const clock = leftItem._clock
    /** @type {import('../structs/Item.js').AbstractContent | string} */
    let rightContent
    const lc = leftItem._content
    if (typeof lc === 'string') {
      rightContent = splitStringRight(lc, diff)
      leftItem._content = splitStringLeft(lc, diff)
      // `splitStringLeft` replaces any trailing high surrogate with '\uFFFD', so BIT6 is always 0.
      leftItem.info &= ~binary.BIT6
    } else if (lc.constructor === ContentDeleted) {
      rightContent = createContentDeleted(leftItem.length - diff)
      leftItem._content = createContentDeleted(diff)
    } else {
      rightContent = lc.splice(diff)
    }
    const hasR = (leftItem.info & binary.BIT7) !== 0
    return createItemRaw(
      client,
      clock + diff,
      null,
      client,
      clock + diff - 1,
      true,
      null,
      hasR ? getItemRightOriginClient(leftItem) : 0,
      hasR ? getItemRightOriginClock(leftItem) : 0,
      hasR,
      leftItem.parent,
      leftItem.parentSub,
      rightContent
    )
  }
}

/**
 * @param {LazyStructWriter} lazyWriter
 */
const flushLazyStructWriter = lazyWriter => {
  if (lazyWriter.written > 0) {
    lazyWriter.clientStructs.push({ written: lazyWriter.written, restEncoder: lazyWriter.encoder.restEncoder })
    lazyWriter.encoder.restEncoder = encoding.createEncoder()
    lazyWriter.written = 0
  }
}

/**
 * @param {LazyStructWriter} lazyWriter
 * @param {Item | GC | Skip} struct
 * @param {number} offset
 * @param {number} offsetEnd
 */
export const writeStructToLazyStructWriter = (lazyWriter, struct, offset, offsetEnd) => {
  // flush curr if we start another client
  if (lazyWriter.written > 0 && lazyWriter.currClient !== struct._client) {
    flushLazyStructWriter(lazyWriter)
  }
  if (lazyWriter._isStdV2) {
    const encV2 = /** @type {UpdateEncoderV2} */ (lazyWriter.encoder)
    if (lazyWriter.written === 0) {
      lazyWriter.currClient = struct._client
      writeUintOptRleFast(encV2.clientEncoder, struct._client)
      writeVarUintFast(encV2.restEncoder, struct._clock + offset)
    }
    writeStructV2Fast(encV2, struct, offset, offsetEnd)
    lazyWriter.written++
    return
  }
  if (lazyWriter.written === 0) {
    lazyWriter.currClient = struct._client
    // write next client
    lazyWriter.encoder.writeClient(struct._client)
    // write startClock
    encoding.writeVarUint(lazyWriter.encoder.restEncoder, struct._clock + offset)
  }
  struct.write(lazyWriter.encoder, offset, offsetEnd)
  lazyWriter.written++
}
/**
 * Call this function when we collected all parts and want to
 * put all the parts together. After calling this method,
 * you can continue using the UpdateEncoder.
 *
 * @param {LazyStructWriter} lazyWriter
 */
export const finishLazyStructWriting = (lazyWriter) => {
  flushLazyStructWriter(lazyWriter)

  // this is a fresh encoder because we called flushCurr
  const restEncoder = lazyWriter.encoder.restEncoder

  /**
   * Now we put all the fragments together.
   * This works similarly to `writeClientsStructs`
   */

  // write # states that were updated - i.e. the clients
  encoding.writeVarUint(restEncoder, lazyWriter.clientStructs.length)

  for (let i = 0; i < lazyWriter.clientStructs.length; i++) {
    const partStructs = lazyWriter.clientStructs[i]
    /**
     * Works similarly to `writeStructs`
     */
    // write # encoded structs
    encoding.writeVarUint(restEncoder, partStructs.written)
    // splice fragment chunks directly without intermediate flatten copy on large clients
    const frag = partStructs.restEncoder
    const fragBufs = frag.bufs
    if (fragBufs.length === 0 && frag.cpos <= 256) {
      if (frag.cpos > 0) {
        encoding.verifyLen(restEncoder, frag.cpos)
        restEncoder.cbuf.set(frag.cbuf.subarray(0, frag.cpos), restEncoder.cpos)
        restEncoder.cpos += frag.cpos
      }
    } else {
      if (restEncoder.cpos > 0) {
        restEncoder.bufs.push(new Uint8Array(restEncoder.cbuf.buffer, restEncoder.cbuf.byteOffset, restEncoder.cpos))
        restEncoder.cbuf = new Uint8Array(100)
        restEncoder.cpos = 0
      }
      for (let bi = 0; bi < fragBufs.length; bi++) {
        restEncoder.bufs.push(fragBufs[bi])
      }
      if (frag.cpos > 0) {
        restEncoder.bufs.push(new Uint8Array(frag.cbuf.buffer, frag.cbuf.byteOffset, frag.cpos))
      }
    }
  }
}

/**
 * Write a slice `str[spos..spos+len)` from `UpdateDecoderV2.stringDecoder.str` directly into
 * a V1 `encoding.Encoder` as a length-prefixed UTF-8 string without allocating a JS substring
 * on the pure-ASCII fast path (`<= 16383` chars).
 *
 * @param {encoding.Encoder} outRest
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 */
const writeV2StringSliceToV1 = (outRest, str, spos, len) => {
  if (len === 0) {
    encoding.write(outRest, 0)
    return
  }
  if (len <= 127) {
    encoding.verifyLen(outRest, 1 + len)
    const startPos = outRest.cpos
    const cbuf = outRest.cbuf
    cbuf[startPos] = len
    const base = startPos + 1
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(spos + i)
      if (c >= 0x80) {
        encoding.writeVarString(outRest, str.slice(spos, spos + len))
        return
      }
      cbuf[base + i] = c
    }
    outRest.cpos = base + len
    return
  }
  if (len <= 16383) {
    encoding.verifyLen(outRest, 2 + len)
    const startPos = outRest.cpos
    const cbuf = outRest.cbuf
    cbuf[startPos] = 0x80 | (len & 0x7f)
    cbuf[startPos + 1] = len >>> 7
    const base = startPos + 2
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(spos + i)
      if (c >= 0x80) {
        encoding.writeVarString(outRest, str.slice(spos, spos + len))
        return
      }
      cbuf[base + i] = c
    }
    outRest.cpos = base + len
    return
  }
  encoding.writeVarString(outRest, str.slice(spos, spos + len))
}

/**
 * Replace the initial `headerLen`-byte `numOfStateUpdates` varUint prefix in `encoder.restEncoder`
 * with `writtenClients` when an input update contained one or more zero-struct clients.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} headerLen
 * @param {number} writtenClients
 */
const patchClientCountHeader = (encoder, headerLen, writtenClients) => {
  const old = encoder.restEncoder
  const fixed = encoding.createEncoder()
  encoding.writeVarUint(fixed, writtenClients)
  if (old.bufs.length === 0) {
    if (old.cpos > headerLen) {
      encoding.writeUint8Array(fixed, old.cbuf.subarray(headerLen, old.cpos))
    }
  } else {
    if (fixed.cpos > 0) {
      fixed.bufs.push(new Uint8Array(fixed.cbuf.buffer, fixed.cbuf.byteOffset, fixed.cpos))
      fixed.cbuf = new Uint8Array(100)
      fixed.cpos = 0
    }
    const first = old.bufs[0]
    if (first.length > headerLen) {
      fixed.bufs.push(first.subarray(headerLen))
    }
    for (let bi = 1; bi < old.bufs.length; bi++) {
      fixed.bufs.push(old.bufs[bi])
    }
    if (old.cpos > 0) {
      fixed.bufs.push(new Uint8Array(old.cbuf.buffer, old.cbuf.byteOffset, old.cpos))
    }
  }
  encoder.restEncoder = fixed
}

/**
 * Direct zero-`Item` streaming V1 -> V2 struct transcoder for `convertUpdateFormatV1ToV2`.
 * Eliminates `Item`/`GC`/`Skip`/`ID`/`Content*`/`YNode` allocations, `ContentBinary` buffer
 * copies, and `LazyStructReader`/`LazyStructWriter` buffering while preserving exact canonical
 * wire output (including `BIT6` stripping when `!cantCopyParentInfo` and high-bit clearing on
 * `GC`/`Skip`) and identical validation/error semantics.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {UpdateEncoderV2} encoder
 */
const transcodeV1ToV2 = (decoder, encoder) => {
  const restDecoder = decoder.restDecoder
  const arr = restDecoder.arr
  const arrLen = arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const outRest = encoder.restEncoder
  const clientEncoder = encoder.clientEncoder
  const leftClockEncoder = encoder.leftClockEncoder
  const rightClockEncoder = encoder.rightClockEncoder
  const infoEncoder = encoder.infoEncoder
  const keyClockEncoder = encoder.keyClockEncoder
  const strBytes = encoder._strBytes
  const stringEncoder = encoder.stringEncoder
  const strLensEnc = stringEncoder.lensE
  const parentInfoEncoder = encoder.parentInfoEncoder
  const typeRefEncoder = encoder.typeRefEncoder
  const lenEncoder = encoder.lenEncoder
  writeVarUintFast(outRest, numOfStateUpdates)
  const headerLen = outRest.cpos
  let writtenClients = 0
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readSafeVarUint(restDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (numberOfStructs * 2 > arrLen - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    writtenClients++
    writeVarUintFast(outRest, numberOfStructs)
    writeUintOptRleFast(clientEncoder, client)
    writeVarUintFast(outRest, clock)
    for (let j = 0; j < numberOfStructs; j++) {
      if (restDecoder.pos >= arrLen) {
        throw error.create('Unexpected end of array')
      }
      const info = arr[restDecoder.pos++]
      const ref = binary.BITS5 & info
      if (ref === 0) { // GC
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        writeRleUint8Fast(infoEncoder, 0)
        writeUintOptRleFast(lenEncoder, len)
        clock += len
      } else if (ref === 10) { // Skip
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        writeRleUint8Fast(infoEncoder, 10)
        writeVarUintFast(outRest, len)
        clock += len
      } else { // Item
        const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
        writeRleUint8Fast(infoEncoder, cantCopyParentInfo ? info : (info & ~binary.BIT6))
        if ((info & binary.BIT8) !== 0) {
          writeUintOptRleFast(clientEncoder, readSafeVarUint(restDecoder))
          writeIntDiffOptRleFast(leftClockEncoder, readSafeVarUint(restDecoder))
        }
        if ((info & binary.BIT7) !== 0) {
          writeUintOptRleFast(clientEncoder, readSafeVarUint(restDecoder))
          writeIntDiffOptRleFast(rightClockEncoder, readSafeVarUint(restDecoder))
        }
        if (cantCopyParentInfo) {
          const pi = readSafeVarUint(restDecoder)
          if (pi !== 0 && pi !== 1) {
            throw error.unexpectedCase()
          }
          writeRleUint8Fast(parentInfoEncoder, pi)
          if (pi === 1) {
            writeV2StringDirect(strBytes, stringEncoder, strLensEnc, decoder.readString())
          } else {
            writeUintOptRleFast(clientEncoder, readSafeVarUint(restDecoder))
            writeIntDiffOptRleFast(leftClockEncoder, readSafeVarUint(restDecoder))
          }
          if ((info & binary.BIT6) !== 0) {
            writeV2StringDirect(strBytes, stringEncoder, strLensEnc, decoder.readString())
          }
        }
        let len
        switch (ref) {
          case 4: { // ContentString
            const str = decoder.readString()
            len = str.length
            if (len === 0) {
              throw error.unexpectedCase()
            }
            writeV2StringDirect(strBytes, stringEncoder, strLensEnc, str)
            break
          }
          case 6: { // ContentFormat
            writeV2KeyDirect(encoder, keyClockEncoder, strBytes, stringEncoder, strLensEnc, decoder.readKey())
            writeFastAny(outRest, decoder.readJSON())
            len = 1
            break
          }
          case 1: { // ContentDeleted
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            writeUintOptRleFast(lenEncoder, len)
            break
          }
          case 8: { // ContentAny
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            writeUintOptRleFast(lenEncoder, len)
            for (let k = 0; k < len; k++) {
              writeFastAny(outRest, decoder.readAny())
            }
            break
          }
          case 7: { // ContentType
            const typeRef = readSafeVarUint(restDecoder)
            if (typeRef < 0 || typeRef > 6) {
              throw error.unexpectedCase()
            }
            writeUintOptRleFast(typeRefEncoder, typeRef)
            if (typeRef === 3 || typeRef === 5) {
              writeV2KeyDirect(encoder, keyClockEncoder, strBytes, stringEncoder, strLensEnc, decoder.readKey())
            }
            len = 1
            break
          }
          case 3: { // ContentBinary (zero-copy subarray -> output)
            const binLen = readSafeVarUint(restDecoder)
            if (binLen > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            writeVarUintFast(outRest, binLen)
            encoding.writeUint8Array(outRest, restDecoder.arr.subarray(restDecoder.pos, restDecoder.pos + binLen))
            restDecoder.pos += binLen
            len = 1
            break
          }
          case 5: { // ContentEmbed
            writeFastAny(outRest, decoder.readJSON())
            len = 1
            break
          }
          case 2: { // ContentJSON
            len = readSafeVarUint(restDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len * 2 > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            writeUintOptRleFast(lenEncoder, len)
            for (let k = 0; k < len; k++) {
              const s = decoder.readString()
              const v = s === 'undefined' ? undefined : JSON.parse(s)
              writeV2StringDirect(strBytes, stringEncoder, strLensEnc, v === undefined ? 'undefined' : JSON.stringify(v))
            }
            break
          }
          case 9: { // ContentDoc
            const guid = decoder.readString()
            const opts = decoder.readAny()
            if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
              throw error.unexpectedCase()
            }
            writeV2StringDirect(strBytes, stringEncoder, strLensEnc, guid)
            writeFastAny(outRest, opts)
            len = 1
            break
          }
          default:
            throw error.unexpectedCase()
        }
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
      }
    }
  }
  if (writtenClients < numOfStateUpdates) {
    patchClientCountHeader(encoder, headerLen, writtenClients)
  }
}

/**
 * Direct zero-`Item` streaming V2 -> V1 struct transcoder for `convertUpdateFormatV2ToV1`.
 * Streams ASCII slices straight from `stringDecoder.str` into the V1 output buffer with zero
 * intermediate JS string allocations, avoids `ContentBinary` copies, preserves exact canonical
 * wire output, and enforces the V2 RLE DoS sliding-window budget identically to `LazyStructReader`.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV1} encoder
 */
const transcodeV2ToV1 = (decoder, encoder) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const enforceV2Limit = !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxStructs = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  let lastReadPos = enforceV2Limit ? getDecoderReadPos(decoder) : 0
  let totalStructs = 0
  let decodedStructs = 0
  let v2Budget = maxV2BlocksBase
  let v2WindowExtraCost = 0
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const parentInfoDecoder = decoder.parentInfoDecoder
  const stringDecoder = decoder.stringDecoder
  const typeRefDecoder = decoder.typeRefDecoder
  const lenDecoder = decoder.lenDecoder
  const strBuf = stringDecoder.str
  const strBufLen = strBuf.length
  const strLenDec = stringDecoder.decoder
  const outRest = encoder.restEncoder
  encoding.writeVarUint(outRest, numOfStateUpdates)
  const headerLen = outRest.cpos
  let writtenClients = 0
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readUintOptRle(clientDecoder)
    let clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (enforceV2Limit) {
      totalStructs += numberOfStructs
      if (!(numberOfStructs >= 0) || !(totalStructs <= maxStructs)) {
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    writtenClients++
    encoding.writeVarUint(outRest, numberOfStructs)
    encoding.writeVarUint(outRest, client)
    encoding.writeVarUint(outRest, clock)
    for (let j = 0; j < numberOfStructs; j++) {
      const info = readRleUint8(infoDecoder)
      const ref = binary.BITS5 & info
      if (enforceV2Limit) {
        decodedStructs++
        if (ref === 7) {
          v2WindowExtraCost += v2ContentTypeExtraCost
        }
        if ((decodedStructs & v2BlockBudgetCheckMask) === 0) {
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
      if (ref === 0) { // GC
        const len = readUintOptRle(lenDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        encoding.write(outRest, 0)
        encoding.writeVarUint(outRest, len)
        clock += len
      } else if (ref === 10) { // Skip
        const len = readSafeVarUint(restDecoder)
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        encoding.write(outRest, 10)
        encoding.writeVarUint(outRest, len)
        clock += len
      } else { // Item
        const cantCopyParentInfo = (info & (binary.BIT7 | binary.BIT8)) === 0
        encoding.write(outRest, cantCopyParentInfo ? info : (info & ~binary.BIT6))
        if ((info & binary.BIT8) !== 0) {
          encoding.writeVarUint(outRest, readUintOptRle(clientDecoder))
          encoding.writeVarUint(outRest, readIntDiffOptRle(leftClockDecoder))
        }
        if ((info & binary.BIT7) !== 0) {
          encoding.writeVarUint(outRest, readUintOptRle(clientDecoder))
          encoding.writeVarUint(outRest, readIntDiffOptRle(rightClockDecoder))
        }
        if (cantCopyParentInfo) {
          const pi = readRleUint8(parentInfoDecoder)
          if (pi !== 0 && pi !== 1) {
            throw error.unexpectedCase()
          }
          encoding.writeVarUint(outRest, pi)
          if (pi === 1) {
            const slen = readUintOptRle(strLenDec)
            const spos = stringDecoder.spos
            const end = spos + slen
            if (end > strBufLen) {
              throw error.create('Unexpected end of array')
            }
            stringDecoder.spos = end
            writeV2StringSliceToV1(outRest, strBuf, spos, slen)
          } else {
            encoding.writeVarUint(outRest, readUintOptRle(clientDecoder))
            encoding.writeVarUint(outRest, readIntDiffOptRle(leftClockDecoder))
          }
          if ((info & binary.BIT6) !== 0) {
            const slen = readUintOptRle(strLenDec)
            const spos = stringDecoder.spos
            const end = spos + slen
            if (end > strBufLen) {
              throw error.create('Unexpected end of array')
            }
            stringDecoder.spos = end
            writeV2StringSliceToV1(outRest, strBuf, spos, slen)
          }
        }
        let len
        switch (ref) {
          case 4: { // ContentString (zero substring allocation for ASCII)
            len = readUintOptRle(strLenDec)
            const spos = stringDecoder.spos
            const end = spos + len
            if (end > strBufLen) {
              throw error.create('Unexpected end of array')
            }
            stringDecoder.spos = end
            if (len === 0) {
              throw error.unexpectedCase()
            }
            writeV2StringSliceToV1(outRest, strBuf, spos, len)
            break
          }
          case 6: { // ContentFormat
            encoder.writeKey(decoder.readKey())
            encoder.writeJSON(decoder.readJSON())
            len = 1
            break
          }
          case 1: { // ContentDeleted
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            encoding.writeVarUint(outRest, len)
            break
          }
          case 8: { // ContentAny
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            encoding.writeVarUint(outRest, len)
            for (let k = 0; k < len; k++) {
              encoder.writeAny(decoder.readAny())
            }
            break
          }
          case 7: { // ContentType
            const typeRef = readUintOptRle(typeRefDecoder)
            if (typeRef < 0 || typeRef > 6) {
              throw error.unexpectedCase()
            }
            encoding.writeVarUint(outRest, typeRef)
            if (typeRef === 3 || typeRef === 5) {
              encoder.writeKey(decoder.readKey())
            }
            len = 1
            break
          }
          case 3: { // ContentBinary (zero-copy subarray -> output)
            const binLen = readSafeVarUint(restDecoder)
            if (binLen > arrLen - restDecoder.pos) {
              throw error.create('Unexpected end of array')
            }
            encoding.writeVarUint8Array(outRest, restDecoder.arr.subarray(restDecoder.pos, restDecoder.pos + binLen))
            restDecoder.pos += binLen
            len = 1
            break
          }
          case 5: { // ContentEmbed
            encoder.writeJSON(decoder.readJSON())
            len = 1
            break
          }
          case 2: { // ContentJSON
            len = readUintOptRle(lenDecoder)
            if (len <= 0) {
              throw error.unexpectedCase()
            }
            if (len > strBufLen - stringDecoder.spos) {
              throw error.create('Unexpected end of array')
            }
            encoding.writeVarUint(outRest, len)
            for (let k = 0; k < len; k++) {
              const slen = readUintOptRle(strLenDec)
              const spos = stringDecoder.spos
              const end = spos + slen
              if (end > strBufLen) {
                throw error.create('Unexpected end of array')
              }
              stringDecoder.spos = end
              const s = strBuf.slice(spos, end)
              const v = s === 'undefined' ? undefined : JSON.parse(s)
              encoder.writeString(v === undefined ? 'undefined' : JSON.stringify(v))
            }
            break
          }
          case 9: { // ContentDoc
            const slen = readUintOptRle(strLenDec)
            const spos = stringDecoder.spos
            const end = spos + slen
            if (end > strBufLen) {
              throw error.create('Unexpected end of array')
            }
            stringDecoder.spos = end
            const opts = decoder.readAny()
            if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
              throw error.unexpectedCase()
            }
            writeV2StringSliceToV1(outRest, strBuf, spos, slen)
            encoder.writeAny(opts)
            len = 1
            break
          }
          default:
            throw error.unexpectedCase()
        }
        if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
          throw error.unexpectedCase()
        }
        clock += len
      }
    }
  }
  if (writtenClients < numOfStateUpdates) {
    patchClientCountHeader(encoder, headerLen, writtenClients)
  }
}

/**
 * @param {Uint8Array} update
 * @param {function(Item|GC|Skip):Item|GC|Skip} blockTransformer
 * @param {typeof UpdateDecoderV2 | typeof UpdateDecoderV1} YDecoder
 * @param {typeof UpdateEncoderV2 | typeof UpdateEncoderV1 } YEncoder
 */
export const convertUpdateFormat = (update, blockTransformer, YDecoder, YEncoder) => {
  const updateDecoder = new YDecoder(decoding.createDecoder(update))
  const updateEncoder = YEncoder === UpdateEncoderV2 ? createFastUpdateEncoderV2(update.length >= 4096) : new YEncoder()
  if (blockTransformer === f.id) {
    if (YEncoder === UpdateEncoderV2 && isStandardUpdateDecoderV1(updateDecoder)) {
      transcodeV1ToV2(/** @type {UpdateDecoderV1} */ (updateDecoder), /** @type {UpdateEncoderV2} */ (updateEncoder))
      const ds = readIdSet(updateDecoder)
      writeIdSet(updateEncoder, ds)
      return updateEncoder.toUint8Array()
    }
    if (YEncoder === UpdateEncoderV1 && isStandardUpdateDecoderV2(updateDecoder)) {
      if (YDecoder === UpdateDecoderV2) {
        enableV2KeyDiscard(/** @type {UpdateDecoderV2} */ (updateDecoder))
      }
      transcodeV2ToV1(/** @type {UpdateDecoderV2} */ (updateDecoder), /** @type {UpdateEncoderV1} */ (updateEncoder))
      const ds = readIdSet(updateDecoder)
      writeIdSet(updateEncoder, ds)
      return updateEncoder.toUint8Array()
    }
  }
  const lazyDecoder = new LazyStructReader(updateDecoder, false)
  const lazyWriter = new LazyStructWriter(updateEncoder)
  for (let curr = lazyDecoder.curr; curr !== null; curr = lazyDecoder.next()) {
    writeStructToLazyStructWriter(lazyWriter, blockTransformer(curr), 0, 0)
  }
  finishLazyStructWriting(lazyWriter)
  const ds = readIdSet(updateDecoder)
  writeIdSet(updateEncoder, ds)
  return updateEncoder.toUint8Array()
}

/**
 * @typedef {Object} ObfuscatorOptions
 * @property {boolean} [ObfuscatorOptions.formatting=true]
 * @property {boolean} [ObfuscatorOptions.subdocs=true]
 * @property {boolean} [ObfuscatorOptions.name=true] Whether to obfuscate nodeName / hookName
 */

/**
 * @param {ObfuscatorOptions} obfuscator
 */
const createObfuscator = ({ formatting = true, subdocs = true, name = true } = {}) => {
  let i = 0
  const mapKeyCache = map.create()
  const nodeNameCache = map.create()
  const formattingKeyCache = map.create()
  const formattingValueCache = map.create()
  formattingValueCache.set(null, null) // end of a formatting range should always be the end of a formatting range
  /**
   * @param {Item|GC|Skip} block
   * @return {Item|GC|Skip}
   */
  return block => {
    switch (block.constructor) {
      case GC:
      case Skip:
        return block
      case Item: {
        const item = /** @type {Item} */ (block)
        const content = item._content
        if (typeof content === 'string') {
          item._content = string.repeat((i % 10) + '', content.length)
        } else {
          switch (content.constructor) {
            case ContentDeleted:
              break
            case ContentType: {
              if (name) {
                const type = /** @type {ContentType} */ (content).type
                if (type.name != null) {
                  type.name = map.setIfUndefined(nodeNameCache, type.name, () => 'typename-' + i)
                }
              }
              break
            }
            case ContentAny: {
              const c = /** @type {ContentAny} */ (content)
              if ((c._f & 1) === 0) {
                c._d = i
              } else {
                c.arr = /** @type {Array<any>} */ (c._d).map(() => i)
              }
              break
            }
            case ContentBinary: {
              const c = /** @type {ContentBinary} */ (content)
              c.content = new Uint8Array([i])
              break
            }
            case ContentDoc: {
              const c = /** @type {ContentDoc} */ (content)
              if (subdocs) {
                c.opts = {}
                c.guid = i + ''
              }
              break
            }
            case ContentEmbed: {
              const c = /** @type {ContentEmbed} */ (content)
              c.embed = {}
              break
            }
            case ContentFormat: {
              const c = /** @type {ContentFormat} */ (content)
              if (formatting) {
                item._content = new ContentFormat(
                  map.setIfUndefined(formattingKeyCache, c.key, () => i + ''),
                  map.setIfUndefined(formattingValueCache, c.value, () => ({ i }))
                )
              }
              break
            }
            case ContentJSON: {
              const c = /** @type {ContentJSON} */ (content)
              c.arr = c.arr.map(() => i)
              break
            }
            default:
              // unknown content type
              error.unexpectedCase()
          }
        }
        if (item.parentSub) {
          item.parentSub = map.setIfUndefined(mapKeyCache, item.parentSub, () => i + '')
        }
        i++
        return block
      }
      default:
        // unknown block-type
        error.unexpectedCase()
    }
  }
}

/**
 * This function obfuscates the content of a Yjs update. This is useful to share
 * buggy Yjs documents while significantly limiting the possibility that a
 * developer can on the user. Note that it might still be possible to deduce
 * some information by analyzing the "structure" of the document or by analyzing
 * the typing behavior using the CRDT-related metadata that is still kept fully
 * intact.
 *
 * @param {Uint8Array} update
 * @param {ObfuscatorOptions} [opts]
 */
export const obfuscateUpdate = (update, opts) => convertUpdateFormat(update, createObfuscator(opts), UpdateDecoderV1, UpdateEncoderV1)

/**
 * @param {Uint8Array} update
 * @param {ObfuscatorOptions} [opts]
 */
export const obfuscateUpdateV2 = (update, opts) => convertUpdateFormat(update, createObfuscator(opts), UpdateDecoderV2, UpdateEncoderV2)

/**
 * @param {Uint8Array} update
 */
export const convertUpdateFormatV1ToV2 = update => convertUpdateFormat(update, f.id, UpdateDecoderV1, UpdateEncoderV2)

/**
 * @param {Uint8Array} update
 */
export const convertUpdateFormatV2ToV1 = update => convertUpdateFormat(update, f.id, UpdateDecoderV2, UpdateEncoderV1)

const _v2EmptyShell = new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0])

/**
 * Write a pre-validated raw UTF-8 byte slice `src[start..start+byteLen)` with canonical varUint
 * length prefix into V1 `outRest`.
 *
 * @param {encoding.Encoder} outRest
 * @param {Uint8Array} src
 * @param {number} start
 * @param {number} byteLen
 */
const writeRawSliceV1 = (outRest, src, start, byteLen) => {
  writeVarUintFast(outRest, byteLen)
  if (byteLen === 0) return
  if (byteLen <= 32 && outRest.cbuf.length - outRest.cpos >= byteLen) {
    const dst = outRest.cbuf
    const dstPos = outRest.cpos
    for (let k = 0; k < byteLen; k++) {
      dst[dstPos + k] = src[start + k]
    }
    outRest.cpos = dstPos + byteLen
  } else {
    encoding.writeUint8Array(outRest, src.subarray(start, start + byteLen))
  }
}

/**
 * Skip a single V1 `Item` (`ref !== 0 && ref !== 10`) without allocating struct/content wrappers,
 * enforcing every wire bounds/UTF-8/JSON/Any/clock-overflow check and returning its clock length.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {number} arrLen
 * @param {number} info
 * @param {number} ref
 * @param {number} clock
 * @return {number}
 */
const skipSingleItemV1 = (decoder, restDecoder, arrLen, info, ref, clock) => {
  const cantCopyParentInfo = (info & 192) === 0
  if ((info & 128) !== 0) {
    readSafeVarUint(restDecoder)
    readSafeVarUint(restDecoder)
  }
  if ((info & 64) !== 0) {
    readSafeVarUint(restDecoder)
    readSafeVarUint(restDecoder)
  }
  if (cantCopyParentInfo) {
    const pi = readSafeVarUint(restDecoder)
    if (pi !== 0 && pi !== 1) {
      throw error.unexpectedCase()
    }
    if (pi === 1) {
      skipVarStringV1(restDecoder)
    } else {
      readSafeVarUint(restDecoder)
      readSafeVarUint(restDecoder)
    }
    if ((info & 32) !== 0) {
      skipVarStringV1(restDecoder)
    }
  }
  let len
  switch (ref) {
    case 4: { // ContentString
      len = skipVarStringV1(restDecoder)
      if (len === 0) {
        throw error.unexpectedCase()
      }
      break
    }
    case 6: { // ContentFormat
      skipVarStringV1(restDecoder)
      skipJSONV1(restDecoder)
      len = 1
      break
    }
    case 1: { // ContentDeleted
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      break
    }
    case 8: { // ContentAny
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let k = 0; k < len; k++) {
        skipSafeAny(restDecoder)
      }
      break
    }
    case 7: { // ContentType
      const typeRef = readSafeVarUint(restDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      if (typeRef === 3 || typeRef === 5) {
        skipVarStringV1(restDecoder)
      }
      len = 1
      break
    }
    case 3: { // ContentBinary
      skipBuf(restDecoder)
      len = 1
      break
    }
    case 5: { // ContentEmbed
      skipJSONV1(restDecoder)
      len = 1
      break
    }
    case 2: { // ContentJSON
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len * 2 > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let k = 0; k < len; k++) {
        const s = decoder.readString()
        if (s !== 'undefined') {
          JSON.parse(s)
        }
      }
      break
    }
    case 9: { // ContentDoc
      skipVarStringV1(restDecoder)
      const opts = readSafeAny(restDecoder)
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      len = 1
      break
    }
    default:
      throw error.unexpectedCase()
  }
  if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
    throw error.unexpectedCase()
  }
  return len
}

/**
 * Skip `remaining` structs of a V1 client in a single hoisted zero-allocation loop.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {Uint8Array} arr
 * @param {number} arrLen
 * @param {number} remaining
 * @param {number} clock
 */
const skipClientStructsV1 = (decoder, restDecoder, arr, arrLen, remaining, clock) => {
  for (let k = 0; k < remaining; k++) {
    if (restDecoder.pos >= arrLen) {
      throw error.create('Unexpected end of array')
    }
    const info = arr[restDecoder.pos++]
    const ref = binary.BITS5 & info
    if (ref === 0 || ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      clock += len
      continue
    }
    const cantCopyParentInfo = (info & 192) === 0
    if ((info & 128) !== 0) {
      readSafeVarUint(restDecoder)
      readSafeVarUint(restDecoder)
    }
    if ((info & 64) !== 0) {
      readSafeVarUint(restDecoder)
      readSafeVarUint(restDecoder)
    }
    if (cantCopyParentInfo) {
      const pi = readSafeVarUint(restDecoder)
      if (pi !== 0 && pi !== 1) {
        throw error.unexpectedCase()
      }
      if (pi === 1) {
        skipVarStringV1(restDecoder)
      } else {
        readSafeVarUint(restDecoder)
        readSafeVarUint(restDecoder)
      }
      if ((info & 32) !== 0) {
        skipVarStringV1(restDecoder)
      }
    }
    let len
    if (ref === 4) {
      len = skipVarStringV1(restDecoder)
      if (len === 0) {
        throw error.unexpectedCase()
      }
    } else if (ref === 6) {
      skipVarStringV1(restDecoder)
      skipJSONV1(restDecoder)
      len = 1
    } else if (ref === 7) {
      const typeRef = readSafeVarUint(restDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      if (typeRef === 3 || typeRef === 5) {
        skipVarStringV1(restDecoder)
      }
      len = 1
    } else if (ref === 1) {
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
    } else if (ref === 8) {
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let m = 0; m < len; m++) {
        skipSafeAny(restDecoder)
      }
    } else if (ref === 3) {
      skipBuf(restDecoder)
      len = 1
    } else if (ref === 5) {
      skipJSONV1(restDecoder)
      len = 1
    } else if (ref === 2) {
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len * 2 > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let m = 0; m < len; m++) {
        const s = decoder.readString()
        if (s !== 'undefined') {
          JSON.parse(s)
        }
      }
    } else if (ref === 9) {
      skipVarStringV1(restDecoder)
      const opts = readSafeAny(restDecoder)
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      len = 1
    } else {
      throw error.unexpectedCase()
    }
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    clock += len
  }
}

/**
 * Emit all range intersections of a materialized struct (used only for rare boundary-straddling
 * or non-matching-encoder structs) and update mutable cursor state `st`.
 *
 * @param {LazyStructWriter} lazyStructWriter
 * @param {Item | GC} struct
 * @param {number} client
 * @param {number} cStart
 * @param {number} cEnd
 * @param {Array<import('./ids.js').IdRange>} rangeList
 * @param {number} rLen
 * @param {{ ri: number, nextClock: number, firstWrite: boolean }} st
 */
const emitStructIntersections = (lazyStructWriter, struct, client, cStart, cEnd, rangeList, rLen, st) => {
  let ri = st.ri
  let nextClock = st.nextClock
  let firstWrite = st.firstWrite
  while (ri < rLen) {
    const r = rangeList[ri]
    const rs = r.clock
    if (rs >= cEnd) break
    const re = rs + r.len
    const ovStart = rs > cStart ? rs : cStart
    const ovEnd = re < cEnd ? re : cEnd
    if (firstWrite && ovStart > nextClock) {
      writeStructToLazyStructWriter(lazyStructWriter, createSkipRaw(client, nextClock, ovStart - nextClock), 0, 0)
    }
    writeStructToLazyStructWriter(lazyStructWriter, struct, ovStart - cStart, cEnd - ovEnd)
    nextClock = ovEnd
    firstWrite = true
    if (re > cEnd) break
    ri++
  }
  st.ri = ri
  st.nextClock = nextClock
  st.firstWrite = firstWrite
}

/**
 * Cold helper for general/rare V1 structs (`GC`, `cantCopyParentInfo` variable-length `Item`,
 * `ContentDeleted`/`ContentAny`/`ContentJSON`, or unknown `ref`) during `intersectClientV1`.
 * Kept out-of-line so `intersectClientV1` stays compact for TurboFan inlining and register allocation.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {Uint8Array} arr
 * @param {number} arrLen
 * @param {LazyStructWriter} lazyStructWriter
 * @param {boolean} streamV1
 * @param {number} client
 * @param {number} cStart
 * @param {number} info
 * @param {number} ref
 * @param {Array<import('./ids.js').IdRange>} rangeList
 * @param {number} rLen
 * @param {{ ri: number, nextClock: number, firstWrite: boolean }} st
 * @return {number} Clock end (`cStart + len`)
 */
const intersectGeneralStructV1 = (decoder, restDecoder, arr, arrLen, lazyStructWriter, streamV1, client, cStart, info, ref, rangeList, rLen, st) => {
  const r0 = rangeList[st.ri]
  const rStart = r0.clock
  const rEnd = rStart + r0.len
  if (ref === 0) { // GC
    const len = readSafeVarUint(restDecoder)
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - cStart) {
      throw error.unexpectedCase()
    }
    const cEnd = cStart + len
    if (cEnd <= rStart) return cEnd
    if (cStart >= rStart && cEnd <= rEnd && streamV1) {
      if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
        flushLazyStructWriter(lazyStructWriter)
      }
      const outRest = lazyStructWriter.encoder.restEncoder
      if (lazyStructWriter.written === 0) {
        lazyStructWriter.currClient = client
        writeVarUintFast(outRest, client)
        writeVarUintFast(outRest, cStart)
      }
      if (st.firstWrite && cStart > st.nextClock) {
        writeByteFast(outRest, 10)
        writeVarUintFast(outRest, cStart - st.nextClock)
        lazyStructWriter.written++
      }
      writeByteFast(outRest, 0)
      writeVarUintFast(outRest, len)
      lazyStructWriter.written++
      st.nextClock = cEnd
      st.firstWrite = true
      if (cEnd === rEnd) st.ri++
      return cEnd
    }
    emitStructIntersections(lazyStructWriter, createGCRaw(client, cStart, len), client, cStart, cEnd, rangeList, rLen, st)
    return cEnd
  }
  const cantCopyParentInfo = (info & 192) === 0
  const hasOrigin = (info & 128) !== 0
  let originClient = 0
  let originClock = 0
  if (hasOrigin) {
    originClient = readSafeVarUint(restDecoder)
    originClock = readSafeVarUint(restDecoder)
  }
  const hasRightOrigin = (info & 64) !== 0
  let rightOriginClient = 0
  let rightOriginClock = 0
  if (hasRightOrigin) {
    rightOriginClient = readSafeVarUint(restDecoder)
    rightOriginClock = readSafeVarUint(restDecoder)
  }
  let parentInfo = 0
  let parentStrPos = 0
  let parentByteStart = 0
  let parentByteLen = 0
  let parentClient = 0
  let parentClock = 0
  let hasParentSub = false
  let parentSubPos = 0
  let parentSubByteStart = 0
  let parentSubByteLen = 0
  if (cantCopyParentInfo) {
    parentInfo = readSafeVarUint(restDecoder)
    if (parentInfo !== 0 && parentInfo !== 1) {
      throw error.unexpectedCase()
    }
    if (parentInfo === 1) {
      parentStrPos = restDecoder.pos
      parentByteLen = readSafeVarUint(restDecoder)
      parentByteStart = restDecoder.pos
      validateUtf8SliceV1(restDecoder, parentByteLen)
    } else {
      parentClient = readSafeVarUint(restDecoder)
      parentClock = readSafeVarUint(restDecoder)
    }
    hasParentSub = (info & 32) !== 0
    if (hasParentSub) {
      parentSubPos = restDecoder.pos
      parentSubByteLen = readSafeVarUint(restDecoder)
      parentSubByteStart = restDecoder.pos
      validateUtf8SliceV1(restDecoder, parentSubByteLen)
    }
  }
  /**
   * @return {encoding.Encoder}
   */
  const writeHeaderV1 = () => {
    if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
      flushLazyStructWriter(lazyStructWriter)
    }
    const outRest = lazyStructWriter.encoder.restEncoder
    if (lazyStructWriter.written === 0) {
      lazyStructWriter.currClient = client
      writeVarUintFast(outRest, client)
      writeVarUintFast(outRest, cStart)
    }
    if (st.firstWrite && cStart > st.nextClock) {
      writeByteFast(outRest, 10)
      writeVarUintFast(outRest, cStart - st.nextClock)
      lazyStructWriter.written++
    }
    writeByteFast(outRest, cantCopyParentInfo ? info : (info & ~32))
    if (hasOrigin) {
      writeVarUintFast(outRest, originClient)
      writeVarUintFast(outRest, originClock)
    }
    if (hasRightOrigin) {
      writeVarUintFast(outRest, rightOriginClient)
      writeVarUintFast(outRest, rightOriginClock)
    }
    if (cantCopyParentInfo) {
      writeByteFast(outRest, parentInfo)
      if (parentInfo === 1) {
        writeRawSliceV1(outRest, arr, parentByteStart, parentByteLen)
      } else {
        writeVarUintFast(outRest, parentClient)
        writeVarUintFast(outRest, parentClock)
      }
      if (hasParentSub) {
        writeRawSliceV1(outRest, arr, parentSubByteStart, parentSubByteLen)
      }
    }
    return outRest
  }
  /** @type {import('../structs/Item.js').AbstractContent | string} */
  let straddleContent
  let len
  switch (ref) {
    case 4: { // ContentString
      const strStartPos = restDecoder.pos
      const strByteLen = readSafeVarUint(restDecoder)
      const strByteStart = restDecoder.pos
      len = validateUtf8SliceV1(restDecoder, strByteLen)
      if (len === 0 || len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) return cEnd
      if (cStart >= rStart && cEnd <= rEnd && streamV1) {
        const outRest = writeHeaderV1()
        writeRawSliceV1(outRest, arr, strByteStart, strByteLen)
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      restDecoder.pos = strStartPos
      straddleContent = decoder.readString()
      break
    }
    case 1: { // ContentDeleted
      len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) return cEnd
      if (cStart >= rStart && cEnd <= rEnd && streamV1) {
        const outRest = writeHeaderV1()
        writeVarUintFast(outRest, len)
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      straddleContent = createContentDeleted(len)
      break
    }
    case 8: { // ContentAny
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      if (len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) {
        for (let k = 0; k < len; k++) {
          skipSafeAny(restDecoder)
        }
        return cEnd
      }
      if (cStart >= rStart && cEnd <= rEnd && streamV1) {
        const outRest = writeHeaderV1()
        writeVarUintFast(outRest, len)
        for (let k = 0; k < len; k++) {
          writeFastAny(outRest, decoder.readAny())
        }
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      if (len === 1) {
        straddleContent = createContentAny1(decoder.readAny())
      } else {
        const cs = len <= 256 ? new Array(len) : []
        for (let k = 0; k < len; k++) {
          if (len <= 256) {
            cs[k] = decoder.readAny()
          } else {
            cs.push(decoder.readAny())
          }
        }
        straddleContent = new ContentAny(cs)
      }
      break
    }
    case 2: { // ContentJSON
      len = readSafeVarUint(restDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len * 2 > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      if (len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) {
        for (let k = 0; k < len; k++) {
          const s = decoder.readString()
          if (s !== 'undefined') {
            JSON.parse(s)
          }
        }
        return cEnd
      }
      if (cStart >= rStart && cEnd <= rEnd && streamV1) {
        const outRest = writeHeaderV1()
        writeVarUintFast(outRest, len)
        for (let k = 0; k < len; k++) {
          const s = decoder.readString()
          const v = s === 'undefined' ? undefined : JSON.parse(s)
          writeFastVarString(outRest, v === undefined ? 'undefined' : JSON.stringify(v))
        }
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      const cs = len <= 256 ? new Array(len) : []
      for (let k = 0; k < len; k++) {
        const s = decoder.readString()
        const v = s === 'undefined' ? undefined : JSON.parse(s)
        if (len <= 256) {
          cs[k] = v
        } else {
          cs.push(v)
        }
      }
      straddleContent = new ContentJSON(cs)
      break
    }
    default:
      throw error.unexpectedCase()
  }
  let parent = null
  let parentSub = null
  if (cantCopyParentInfo) {
    const savedPos = restDecoder.pos
    if (parentInfo === 1) {
      restDecoder.pos = parentStrPos
      parent = decoder.readString()
    } else {
      parent = createID(parentClient, parentClock)
    }
    if (hasParentSub) {
      restDecoder.pos = parentSubPos
      parentSub = decoder.readString()
    }
    restDecoder.pos = savedPos
  }
  const struct = createItemRaw(
    client, cStart, null,
    originClient, originClock, hasOrigin,
    null, rightOriginClient, rightOriginClock, hasRightOrigin,
    parent, parentSub, straddleContent
  )
  const cEnd = cStart + len
  emitStructIntersections(lazyStructWriter, struct, client, cStart, cEnd, rangeList, rLen, st)
  return cEnd
}

/**
 * Compact TurboFan-friendly per-client V1 struct intersection loop with an ultra-hot inline path
 * for `(info & 192) !== 0 && ref === 4` (`ContentString` with origin/rightOrigin) and `len === 1`
 * structs.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {decoding.Decoder} restDecoder
 * @param {Uint8Array} arr
 * @param {number} arrLen
 * @param {LazyStructWriter} lazyStructWriter
 * @param {boolean} streamV1
 * @param {number} client
 * @param {number} clock
 * @param {number} numberOfStructs
 * @param {Array<import('./ids.js').IdRange>} rangeList
 */
const intersectClientV1 = (decoder, restDecoder, arr, arrLen, lazyStructWriter, streamV1, client, clock, numberOfStructs, rangeList) => {
  const rLen = rangeList.length
  let ri = 0
  let nextClock = clock
  let firstWrite = false
  let rStart = rangeList[0].clock
  let rEnd = rStart + rangeList[0].len
  /** @type {{ ri: number, nextClock: number, firstWrite: boolean } | null} */
  let st = null
  let outRest = streamV1 ? lazyStructWriter.encoder.restEncoder : null
  for (let j = 0; j < numberOfStructs; j++) {
    if (restDecoder.pos >= arrLen) {
      throw error.create('Unexpected end of array')
    }
    const info = arr[restDecoder.pos++]
    const ref = binary.BITS5 & info
    if (ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      clock += len
      continue
    }
    if (clock >= rEnd) {
      do {
        ri++
      } while (ri < rLen && rangeList[ri].clock + rangeList[ri].len <= clock)
      if (ri >= rLen) {
        if (ref === 0) {
          const len = readSafeVarUint(restDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          clock += len
        } else {
          clock += skipSingleItemV1(decoder, restDecoder, arrLen, info, ref, clock)
        }
        if (j + 1 < numberOfStructs) {
          skipClientStructsV1(decoder, restDecoder, arr, arrLen, numberOfStructs - j - 1, clock)
        }
        return
      }
      rStart = rangeList[ri].clock
      rEnd = rStart + rangeList[ri].len
    }
    // Ultra-hot path: ContentString with origin/rightOrigin (no parent/parentSub).
    if (ref === 4 && (info & 192) !== 0) {
      const hasOrigin = (info & 128) !== 0
      const originClient = hasOrigin ? readSafeVarUint(restDecoder) : 0
      const originClock = hasOrigin ? readSafeVarUint(restDecoder) : 0
      const hasRightOrigin = (info & 64) !== 0
      const rightOriginClient = hasRightOrigin ? readSafeVarUint(restDecoder) : 0
      const rightOriginClock = hasRightOrigin ? readSafeVarUint(restDecoder) : 0
      const strStartPos = restDecoder.pos
      const strByteLen = readSafeVarUint(restDecoder)
      const strByteStart = restDecoder.pos
      const len = validateUtf8SliceV1(restDecoder, strByteLen)
      if (len === 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      const cStart = clock
      const cEnd = cStart + len
      clock = cEnd
      if (cEnd <= rStart) {
        continue
      }
      if (cStart >= rStart && cEnd <= rEnd && outRest !== null) {
        if (!firstWrite || cStart !== nextClock) {
          if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
            flushLazyStructWriter(lazyStructWriter)
            outRest = lazyStructWriter.encoder.restEncoder
          }
          if (lazyStructWriter.written === 0) {
            lazyStructWriter.currClient = client
            writeVarUintFast(outRest, client)
            writeVarUintFast(outRest, cStart)
          }
          if (firstWrite && cStart > nextClock) {
            writeByteFast(outRest, 10)
            writeVarUintFast(outRest, cStart - nextClock)
            lazyStructWriter.written++
          }
        }
        writeByteFast(outRest, info & ~32)
        if (hasOrigin) {
          writeVarUintFast(outRest, originClient)
          writeVarUintFast(outRest, originClock)
        }
        if (hasRightOrigin) {
          writeVarUintFast(outRest, rightOriginClient)
          writeVarUintFast(outRest, rightOriginClock)
        }
        writeRawSliceV1(outRest, arr, strByteStart, strByteLen)
        lazyStructWriter.written++
        nextClock = cEnd
        firstWrite = true
        if (cEnd === rEnd) {
          ri++
          if (ri < rLen) {
            rStart = rangeList[ri].clock
            rEnd = rStart + rangeList[ri].len
          } else {
            rEnd = -1
          }
        }
        continue
      }
      // Rare boundary straddle or non-V1 encoder
      restDecoder.pos = strStartPos
      const struct = createItemRaw(
        client, cStart, null,
        originClient, originClock, hasOrigin,
        null, rightOriginClient, rightOriginClock, hasRightOrigin,
        null, null, decoder.readString()
      )
      if (st === null) {
        st = { ri, nextClock, firstWrite }
      } else {
        st.ri = ri
        st.nextClock = nextClock
        st.firstWrite = firstWrite
      }
      emitStructIntersections(lazyStructWriter, struct, client, cStart, cEnd, rangeList, rLen, st)
      ri = st.ri
      nextClock = st.nextClock
      firstWrite = st.firstWrite
      if (streamV1) outRest = lazyStructWriter.encoder.restEncoder
      if (ri < rLen) {
        rStart = rangeList[ri].clock
        rEnd = rStart + rangeList[ri].len
      } else {
        rEnd = -1
      }
      continue
    }
    // Fixed len === 1 refs can never partially straddle a range boundary.
    if (ref === 3 || ref === 5 || ref === 6 || ref === 7 || ref === 9) {
      if (clock < rStart) {
        clock += skipSingleItemV1(decoder, restDecoder, arrLen, info, ref, clock)
        continue
      }
      if (outRest !== null) {
        if (!firstWrite || clock !== nextClock) {
          if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
            flushLazyStructWriter(lazyStructWriter)
            outRest = lazyStructWriter.encoder.restEncoder
          }
          if (lazyStructWriter.written === 0) {
            lazyStructWriter.currClient = client
            writeVarUintFast(outRest, client)
            writeVarUintFast(outRest, clock)
          }
          if (firstWrite && clock > nextClock) {
            writeByteFast(outRest, 10)
            writeVarUintFast(outRest, clock - nextClock)
            lazyStructWriter.written++
          }
        }
        clock += streamStructV1ToV1(decoder, restDecoder, outRest, info, ref, clock)
        lazyStructWriter.written++
      } else {
        const struct = decodeStructV1(decoder, restDecoder, info, ref, client, clock)
        if (firstWrite && clock > nextClock) {
          writeStructToLazyStructWriter(lazyStructWriter, createSkipRaw(client, nextClock, clock - nextClock), 0, 0)
        }
        writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
        clock += 1
      }
      nextClock = clock
      firstWrite = true
      if (clock === rEnd) {
        ri++
        if (ri < rLen) {
          rStart = rangeList[ri].clock
          rEnd = rStart + rangeList[ri].len
        } else {
          rEnd = -1
        }
      }
      continue
    }
    // Out-of-line general/cold struct handler
    if (st === null) {
      st = { ri, nextClock, firstWrite }
    } else {
      st.ri = ri
      st.nextClock = nextClock
      st.firstWrite = firstWrite
    }
    clock = intersectGeneralStructV1(decoder, restDecoder, arr, arrLen, lazyStructWriter, streamV1, client, clock, info, ref, rangeList, rLen, st)
    ri = st.ri
    nextClock = st.nextClock
    firstWrite = st.firstWrite
    if (streamV1) outRest = lazyStructWriter.encoder.restEncoder
    if (ri < rLen) {
      rStart = rangeList[ri].clock
      rEnd = rStart + rangeList[ri].len
    } else {
      rEnd = -1
    }
  }
}

/**
 * Zero-`Item` streaming V1 struct intersection driver for `intersectUpdateWithContentIds`.
 *
 * @param {UpdateDecoderV1} decoder
 * @param {import('./ids.js').IdSet} inserts
 * @param {LazyStructWriter} lazyStructWriter
 */
const intersectStructsToWriterV1 = (decoder, inserts, lazyStructWriter) => {
  const restDecoder = decoder.restDecoder
  const arr = restDecoder.arr
  const arrLen = arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const streamV1 = lazyStructWriter._isStdV1
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readSafeVarUint(restDecoder)
    const clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (numberOfStructs * 2 > arrLen - restDecoder.pos) {
      throw error.create('Unexpected end of array')
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    const clientRanges = inserts.clients.get(client)
    const ranges = clientRanges !== undefined ? clientRanges.getIds() : null
    if (ranges === null || ranges.length === 0) {
      skipClientStructsV1(decoder, restDecoder, arr, arrLen, numberOfStructs, clock)
      continue
    }
    intersectClientV1(decoder, restDecoder, arr, arrLen, lazyStructWriter, streamV1, client, clock, numberOfStructs, ranges)
  }
}

/**
 * Skip `len` UTF-16 code units (already read from `stringDecoder.decoder`) from a V2 decoder.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {number} len
 */
const skipV2StringLen = (decoder, len) => {
  const strDec = decoder.stringDecoder
  if (decoder._rawStrMode) {
    if (decoder._rawStrAscii) {
      if (len < 0 || len > decoder._rawStrEnd - decoder._rawStrPos) {
        throw error.create('Unexpected end of array')
      }
      decoder._rawStrPos += len
      strDec.spos += len
      return
    }
    skipRawUtf8Slice(decoder, len)
    return
  }
  const end = strDec.spos + len
  if (len < 0 || len > strDec.str.length - strDec.spos) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
}

/**
 * Copy `len` UTF-16 code units (already read from `stringDecoder.decoder`) directly into a
 * standard `UpdateEncoderV2`'s string substream with zero intermediate JS string allocation.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {number} len
 * @param {UpdateEncoderV2['_strBytes']} outStrBytes
 * @param {encoding.StringEncoder} outStrEnc
 * @param {encoding.UintOptRleEncoder} outStrLensEnc
 */
const copyV2StringLenToV2 = (decoder, len, outStrBytes, outStrEnc, outStrLensEnc) => {
  const strDec = decoder.stringDecoder
  if (decoder._rawStrMode) {
    if (len < 0) {
      throw error.create('Unexpected end of array')
    }
    if (len === 0) {
      writeUintOptRleFast(outStrLensEnc, 0)
      return
    }
    const bStart = decoder._rawStrPos
    if (decoder._rawStrAscii) {
      if (len > decoder._rawStrEnd - bStart) {
        throw error.create('Unexpected end of array')
      }
      if (outStrBytes !== null) {
        decoder._rawStrPos = bStart + len
        strDec.spos += len
        writeRawUtf8Bytes(outStrBytes, decoder._rawStrArr, bStart, len)
        writeUintOptRleFast(outStrLensEnc, len)
        return
      }
    } else if (outStrBytes !== null && scanRawUtf8Units(decoder, len)) {
      writeRawUtf8Bytes(outStrBytes, decoder._rawStrArr, bStart, decoder._rawStrPos - bStart)
      writeUintOptRleFast(outStrLensEnc, len)
      return
    }
    const s = readRawStringSlice(decoder, len)
    strDec.spos += len
    writeV2StringDirect(outStrBytes, outStrEnc, outStrLensEnc, s)
    return
  }
  const spos = strDec.spos
  const end = spos + len
  if (len < 0 || len > strDec.str.length - spos) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
  writeV2StringSliceDirect(outStrBytes, outStrEnc, outStrLensEnc, strDec.str, spos, len)
}

/**
 * Decode `len` UTF-16 code units (already read from `stringDecoder.decoder`) as a JS string.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {number} len
 * @return {string}
 */
const readV2StringLen = (decoder, len) => {
  const strDec = decoder.stringDecoder
  if (decoder._rawStrMode) {
    if (len < 0) {
      throw error.create('Unexpected end of array')
    }
    const s = readRawStringSlice(decoder, len)
    strDec.spos += len
    return s
  }
  const spos = strDec.spos
  const end = spos + len
  if (len < 0 || len > strDec.str.length - spos) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
  return strDec.str.slice(spos, end)
}

/**
 * Copy a previously-skipped V2 string slice into a standard `UpdateEncoderV2`'s string substream.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV2['_strBytes']} outStrBytes
 * @param {encoding.StringEncoder} outStrEnc
 * @param {encoding.UintOptRleEncoder} outStrLensEnc
 * @param {number} strStart
 * @param {number} rawPend
 * @param {number} rawEnd
 * @param {number} endPend
 * @param {number} strLen
 */
const copyV2SavedStringToV2 = (decoder, outStrBytes, outStrEnc, outStrLensEnc, strStart, rawPend, rawEnd, endPend, strLen) => {
  if (decoder._rawStrMode) {
    if (strLen === 0) {
      writeUintOptRleFast(outStrLensEnc, 0)
      return
    }
    if (outStrBytes !== null && rawPend === 0 && endPend === 0) {
      writeRawUtf8Bytes(outStrBytes, decoder._rawStrArr, strStart, rawEnd - strStart)
      writeUintOptRleFast(outStrLensEnc, strLen)
      return
    }
    const savedPos = decoder._rawStrPos
    const savedPend = decoder._rawPendingLowSurr
    decoder._rawStrPos = strStart
    decoder._rawPendingLowSurr = rawPend
    const s = readRawStringSlice(decoder, strLen)
    decoder._rawStrPos = savedPos
    decoder._rawPendingLowSurr = savedPend
    writeV2StringDirect(outStrBytes, outStrEnc, outStrLensEnc, s)
    return
  }
  writeV2StringSliceDirect(outStrBytes, outStrEnc, outStrLensEnc, decoder.stringDecoder.str, strStart, strLen)
}

/**
 * Skip a single V2 `Item` (`ref !== 0 && ref !== 10`) without allocating struct/content wrappers,
 * keeping `decoder.keys` 100% synced for cross-client key back-references and returning its length.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {number} info
 * @param {number} ref
 * @param {number} clock
 * @return {number}
 */
const skipSingleItemV2 = (decoder, info, ref, clock) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const clientDecoder = decoder.clientDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const cantCopyParentInfo = (info & 192) === 0
  if ((info & 128) !== 0) {
    readUintOptRle(clientDecoder)
    readIntDiffOptRle(leftClockDecoder)
  }
  if ((info & 64) !== 0) {
    readUintOptRle(clientDecoder)
    readIntDiffOptRle(decoder.rightClockDecoder)
  }
  if (cantCopyParentInfo) {
    const pi = readRleUint8(decoder.parentInfoDecoder)
    if (pi !== 0 && pi !== 1) {
      throw error.unexpectedCase()
    }
    if (pi === 1) {
      skipV2String(decoder)
    } else {
      readUintOptRle(clientDecoder)
      readIntDiffOptRle(leftClockDecoder)
    }
    if ((info & 32) !== 0) {
      skipV2String(decoder)
    }
  }
  let len
  switch (ref) {
    case 4: { // ContentString
      len = skipV2String(decoder)
      if (len === 0) {
        throw error.unexpectedCase()
      }
      break
    }
    case 6: { // ContentFormat
      skipV2Key(decoder)
      skipSafeAny(restDecoder)
      len = 1
      break
    }
    case 1: { // ContentDeleted
      len = readUintOptRle(decoder.lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      break
    }
    case 8: { // ContentAny
      len = readUintOptRle(decoder.lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let k = 0; k < len; k++) {
        skipSafeAny(restDecoder)
      }
      break
    }
    case 7: { // ContentType
      const typeRef = readUintOptRle(decoder.typeRefDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      if (typeRef === 3 || typeRef === 5) {
        skipV2Key(decoder)
      }
      len = 1
      break
    }
    case 3: { // ContentBinary
      skipBuf(restDecoder)
      len = 1
      break
    }
    case 5: { // ContentEmbed
      skipSafeAny(restDecoder)
      len = 1
      break
    }
    case 2: { // ContentJSON
      len = readUintOptRle(decoder.lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      const strRem = decoder._rawStrMode
        ? ((decoder._rawStrEnd - decoder._rawStrPos) + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
        : (decoder.stringDecoder.str.length - decoder.stringDecoder.spos)
      if (len > strRem) {
        throw error.create('Unexpected end of array')
      }
      for (let k = 0; k < len; k++) {
        const s = decoder.readString()
        if (s !== 'undefined') {
          JSON.parse(s)
        }
      }
      break
    }
    case 9: { // ContentDoc
      skipV2String(decoder)
      const opts = readSafeAny(restDecoder)
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      len = 1
      break
    }
    default:
      throw error.unexpectedCase()
  }
  if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
    throw error.unexpectedCase()
  }
  return len
}

/**
 * Skip `remaining` structs of a V2 client in a single hoisted zero-allocation loop, preserving
 * `decoder.keys` sync and the V2 RLE DoS sliding-window budget.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {number} remaining
 * @param {number} clock
 * @param {{ decoded: number, lastPos: number, budget: number, extra: number } | null} v2State
 */
const skipClientStructsV2 = (decoder, remaining, clock, v2State) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const parentInfoDecoder = decoder.parentInfoDecoder
  const stringDecoder = decoder.stringDecoder
  const strLenDec = stringDecoder.decoder
  const typeRefDecoder = decoder.typeRefDecoder
  const lenDecoder = decoder.lenDecoder
  const rawMode = decoder._rawStrMode
  const rawAscii = rawMode && decoder._rawStrAscii
  const rawEnd = decoder._rawStrEnd
  let decoded = v2State !== null ? v2State.decoded : 0
  let lastPos = v2State !== null ? v2State.lastPos : 0
  let budget = v2State !== null ? v2State.budget : 0
  let extra = v2State !== null ? v2State.extra : 0
  for (let k = 0; k < remaining; k++) {
    const info = readRleUint8(infoDecoder)
    const ref = binary.BITS5 & info
    if (v2State !== null) {
      decoded++
      if (ref === 7) {
        extra += v2ContentTypeExtraCost
      }
      if ((decoded & v2BlockBudgetCheckMask) === 0) {
        const readPos = getDecoderReadPos(decoder)
        const deltaConsumed = readPos - lastPos
        lastPos = readPos
        budget = math.min(maxV2BlocksBase, budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + extra))
        extra = 0
        if (!(budget >= 0)) {
          throw error.create('Update exceeds maximum block limit')
        }
      }
    }
    if (ref === 0) {
      const len = readUintOptRle(lenDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      clock += len
      continue
    }
    if (ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      clock += len
      continue
    }
    const cantCopyParentInfo = (info & 192) === 0
    if ((info & 128) !== 0) {
      readUintOptRle(clientDecoder)
      readIntDiffOptRle(leftClockDecoder)
    }
    if ((info & 64) !== 0) {
      readUintOptRle(clientDecoder)
      readIntDiffOptRle(rightClockDecoder)
    }
    if (cantCopyParentInfo) {
      const pi = readRleUint8(parentInfoDecoder)
      if (pi !== 0 && pi !== 1) {
        throw error.unexpectedCase()
      }
      if (pi === 1) {
        skipV2String(decoder)
      } else {
        readUintOptRle(clientDecoder)
        readIntDiffOptRle(leftClockDecoder)
      }
      if ((info & 32) !== 0) {
        skipV2String(decoder)
      }
    }
    let len
    if (ref === 4) {
      len = readUintOptRle(strLenDec)
      if (rawAscii) {
        if (len < 0 || len > rawEnd - decoder._rawStrPos) {
          throw error.create('Unexpected end of array')
        }
        decoder._rawStrPos += len
        stringDecoder.spos += len
      } else {
        skipV2StringLen(decoder, len)
      }
      if (len === 0) {
        throw error.unexpectedCase()
      }
    } else if (ref === 6) {
      skipV2Key(decoder)
      skipSafeAny(restDecoder)
      len = 1
    } else if (ref === 7) {
      const typeRef = readUintOptRle(typeRefDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      if (typeRef === 3 || typeRef === 5) {
        skipV2Key(decoder)
      }
      len = 1
    } else if (ref === 1) {
      len = readUintOptRle(lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
    } else if (ref === 8) {
      len = readUintOptRle(lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      for (let m = 0; m < len; m++) {
        skipSafeAny(restDecoder)
      }
    } else if (ref === 3) {
      skipBuf(restDecoder)
      len = 1
    } else if (ref === 5) {
      skipSafeAny(restDecoder)
      len = 1
    } else if (ref === 2) {
      len = readUintOptRle(lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      const strRem = rawMode
        ? ((rawEnd - decoder._rawStrPos) + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
        : (stringDecoder.str.length - stringDecoder.spos)
      if (len > strRem) {
        throw error.create('Unexpected end of array')
      }
      for (let m = 0; m < len; m++) {
        const s = decoder.readString()
        if (s !== 'undefined') {
          JSON.parse(s)
        }
      }
    } else if (ref === 9) {
      skipV2String(decoder)
      const opts = readSafeAny(restDecoder)
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      len = 1
    } else {
      throw error.unexpectedCase()
    }
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
      throw error.unexpectedCase()
    }
    clock += len
  }
  if (v2State !== null) {
    v2State.decoded = decoded
    v2State.lastPos = lastPos
    v2State.budget = budget
    v2State.extra = extra
  }
}

/**
 * Stream a single fixed-length-1 V2 `Item` (`ref ∈ {3, 5, 6, 7, 9}`) verbatim into `outEncV2`.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {UpdateEncoderV2} outEncV2
 * @param {number} info
 * @param {number} ref
 * @param {number} clock
 */
const streamFixedItemV2ToV2 = (decoder, outEncV2, info, ref, clock) => {
  if (clock > number.MAX_SAFE_INTEGER - 1) {
    throw error.unexpectedCase()
  }
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const clientDecoder = decoder.clientDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const outRest = outEncV2.restEncoder
  const oClient = outEncV2.clientEncoder
  const oLeftClock = outEncV2.leftClockEncoder
  const outStrBytes = outEncV2._strBytes
  const oStrEnc = outEncV2.stringEncoder
  const oStrLens = oStrEnc.lensE
  const cantCopyParentInfo = (info & 192) === 0
  writeRleUint8Fast(outEncV2.infoEncoder, cantCopyParentInfo ? info : (info & ~32))
  if ((info & 128) !== 0) {
    writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
    writeIntDiffOptRleFast(oLeftClock, readIntDiffOptRle(leftClockDecoder))
  }
  if ((info & 64) !== 0) {
    writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
    writeIntDiffOptRleFast(outEncV2.rightClockEncoder, readIntDiffOptRle(decoder.rightClockDecoder))
  }
  if (cantCopyParentInfo) {
    const pi = readRleUint8(decoder.parentInfoDecoder)
    if (pi !== 0 && pi !== 1) {
      throw error.unexpectedCase()
    }
    writeRleUint8Fast(outEncV2.parentInfoEncoder, pi)
    if (pi === 1) {
      copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
    } else {
      writeUintOptRleFast(oClient, readUintOptRle(clientDecoder))
      writeIntDiffOptRleFast(oLeftClock, readIntDiffOptRle(leftClockDecoder))
    }
    if ((info & 32) !== 0) {
      copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
    }
  }
  switch (ref) {
    case 6: { // ContentFormat
      streamV2KeyToV2(decoder, outEncV2, outEncV2.keyClockEncoder, outStrBytes, oStrEnc, oStrLens)
      writeFastAny(outRest, decoder.readJSON())
      break
    }
    case 7: { // ContentType
      const typeRef = readUintOptRle(decoder.typeRefDecoder)
      if (typeRef < 0 || typeRef > 6) {
        throw error.unexpectedCase()
      }
      writeUintOptRleFast(outEncV2.typeRefEncoder, typeRef)
      if (typeRef === 3 || typeRef === 5) {
        streamV2KeyToV2(decoder, outEncV2, outEncV2.keyClockEncoder, outStrBytes, oStrEnc, oStrLens)
      }
      break
    }
    case 3: { // ContentBinary
      const binLen = readSafeVarUint(restDecoder)
      if (binLen > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      writeVarUintFast(outRest, binLen)
      encoding.writeUint8Array(outRest, restDecoder.arr.subarray(restDecoder.pos, restDecoder.pos + binLen))
      restDecoder.pos += binLen
      break
    }
    case 5: { // ContentEmbed
      writeFastAny(outRest, decoder.readJSON())
      break
    }
    case 9: { // ContentDoc
      copyV2StringToV2(decoder, outStrBytes, oStrEnc, oStrLens)
      const opts = decoder.readAny()
      if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
        throw error.unexpectedCase()
      }
      writeFastAny(outRest, opts)
      break
    }
    default:
      throw error.unexpectedCase()
  }
}

/**
 * Cold helper for general/rare V2 structs (`GC`, `cantCopyParentInfo` variable-length `Item`,
 * `ContentDeleted`/`ContentAny`/`ContentJSON`, or unknown `ref`) during `intersectClientV2`.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {LazyStructWriter} lazyStructWriter
 * @param {UpdateEncoderV2 | null} outEncV2
 * @param {number} client
 * @param {number} cStart
 * @param {number} info
 * @param {number} ref
 * @param {Array<import('./ids.js').IdRange>} rangeList
 * @param {number} rLen
 * @param {{ ri: number, nextClock: number, firstWrite: boolean }} st
 * @return {number} Clock end (`cStart + len`)
 */
const intersectGeneralStructV2 = (decoder, lazyStructWriter, outEncV2, client, cStart, info, ref, rangeList, rLen, st) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const clientDecoder = decoder.clientDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const stringDecoder = decoder.stringDecoder
  const lenDecoder = decoder.lenDecoder
  const rawMode = decoder._rawStrMode
  const r0 = rangeList[st.ri]
  const rStart = r0.clock
  const rEnd = rStart + r0.len
  if (ref === 0) { // GC
    const len = readUintOptRle(lenDecoder)
    if (len <= 0 || len > number.MAX_SAFE_INTEGER - cStart) {
      throw error.unexpectedCase()
    }
    const cEnd = cStart + len
    if (cEnd <= rStart) return cEnd
    if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
      if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
        flushLazyStructWriter(lazyStructWriter)
      }
      if (lazyStructWriter.written === 0) {
        lazyStructWriter.currClient = client
        writeUintOptRleFast(outEncV2.clientEncoder, client)
        writeVarUintFast(outEncV2.restEncoder, cStart)
      }
      if (st.firstWrite && cStart > st.nextClock) {
        writeRleUint8Fast(outEncV2.infoEncoder, 10)
        writeVarUintFast(outEncV2.restEncoder, cStart - st.nextClock)
        lazyStructWriter.written++
      }
      writeRleUint8Fast(outEncV2.infoEncoder, 0)
      writeUintOptRleFast(outEncV2.lenEncoder, len)
      lazyStructWriter.written++
      st.nextClock = cEnd
      st.firstWrite = true
      if (cEnd === rEnd) st.ri++
      return cEnd
    }
    emitStructIntersections(lazyStructWriter, createGCRaw(client, cStart, len), client, cStart, cEnd, rangeList, rLen, st)
    return cEnd
  }
  const cantCopyParentInfo = (info & 192) === 0
  const hasOrigin = (info & 128) !== 0
  let originClient = 0
  let originClock = 0
  if (hasOrigin) {
    originClient = readUintOptRle(clientDecoder)
    originClock = readIntDiffOptRle(leftClockDecoder)
  }
  const hasRightOrigin = (info & 64) !== 0
  let rightOriginClient = 0
  let rightOriginClock = 0
  if (hasRightOrigin) {
    rightOriginClient = readUintOptRle(clientDecoder)
    rightOriginClock = readIntDiffOptRle(decoder.rightClockDecoder)
  }
  let parentInfo = 0
  let parentStrStart = 0
  let parentRawPend = 0
  let parentRawEnd = 0
  let parentEndPend = 0
  let parentStrLen = 0
  let parentClient = 0
  let parentClock = 0
  let hasParentSub = false
  let parentSubStart = 0
  let parentSubRawPend = 0
  let parentSubRawEnd = 0
  let parentSubEndPend = 0
  let parentSubLen = 0
  if (cantCopyParentInfo) {
    parentInfo = readRleUint8(decoder.parentInfoDecoder)
    if (parentInfo !== 0 && parentInfo !== 1) {
      throw error.unexpectedCase()
    }
    if (parentInfo === 1) {
      parentStrStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
      parentRawPend = rawMode ? decoder._rawPendingLowSurr : 0
      parentStrLen = skipV2String(decoder)
      parentRawEnd = rawMode ? decoder._rawStrPos : 0
      parentEndPend = rawMode ? decoder._rawPendingLowSurr : 0
    } else {
      parentClient = readUintOptRle(clientDecoder)
      parentClock = readIntDiffOptRle(leftClockDecoder)
    }
    hasParentSub = (info & 32) !== 0
    if (hasParentSub) {
      parentSubStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
      parentSubRawPend = rawMode ? decoder._rawPendingLowSurr : 0
      parentSubLen = skipV2String(decoder)
      parentSubRawEnd = rawMode ? decoder._rawStrPos : 0
      parentSubEndPend = rawMode ? decoder._rawPendingLowSurr : 0
    }
  }
  /**
   * @param {UpdateEncoderV2} enc
   */
  const writeHeaderV2 = enc => {
    if (lazyStructWriter.written > 0 && lazyStructWriter.currClient !== client) {
      flushLazyStructWriter(lazyStructWriter)
    }
    if (lazyStructWriter.written === 0) {
      lazyStructWriter.currClient = client
      writeUintOptRleFast(enc.clientEncoder, client)
      writeVarUintFast(enc.restEncoder, cStart)
    }
    if (st.firstWrite && cStart > st.nextClock) {
      writeRleUint8Fast(enc.infoEncoder, 10)
      writeVarUintFast(enc.restEncoder, cStart - st.nextClock)
      lazyStructWriter.written++
    }
    writeRleUint8Fast(enc.infoEncoder, cantCopyParentInfo ? info : (info & ~32))
    if (hasOrigin) {
      writeUintOptRleFast(enc.clientEncoder, originClient)
      writeIntDiffOptRleFast(enc.leftClockEncoder, originClock)
    }
    if (hasRightOrigin) {
      writeUintOptRleFast(enc.clientEncoder, rightOriginClient)
      writeIntDiffOptRleFast(enc.rightClockEncoder, rightOriginClock)
    }
    if (cantCopyParentInfo) {
      const outStrBytes = enc._strBytes
      const oStrEnc = enc.stringEncoder
      const oStrLens = oStrEnc.lensE
      writeRleUint8Fast(enc.parentInfoEncoder, parentInfo)
      if (parentInfo === 1) {
        copyV2SavedStringToV2(decoder, outStrBytes, oStrEnc, oStrLens, parentStrStart, parentRawPend, parentRawEnd, parentEndPend, parentStrLen)
      } else {
        writeUintOptRleFast(enc.clientEncoder, parentClient)
        writeIntDiffOptRleFast(enc.leftClockEncoder, parentClock)
      }
      if (hasParentSub) {
        copyV2SavedStringToV2(decoder, outStrBytes, oStrEnc, oStrLens, parentSubStart, parentSubRawPend, parentSubRawEnd, parentSubEndPend, parentSubLen)
      }
    }
  }
  /** @type {import('../structs/Item.js').AbstractContent | string} */
  let straddleContent
  let len
  switch (ref) {
    case 4: { // ContentString
      const strStart = rawMode ? decoder._rawStrPos : stringDecoder.spos
      const strRawPend = rawMode ? decoder._rawPendingLowSurr : 0
      len = skipV2String(decoder)
      const strRawEnd = rawMode ? decoder._rawStrPos : 0
      const strEndPend = rawMode ? decoder._rawPendingLowSurr : 0
      if (len === 0 || len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) return cEnd
      if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
        writeHeaderV2(outEncV2)
        copyV2SavedStringToV2(decoder, outEncV2._strBytes, outEncV2.stringEncoder, outEncV2.stringEncoder.lensE, strStart, strRawPend, strRawEnd, strEndPend, len)
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      if (rawMode) {
        const savedPos = decoder._rawStrPos
        const savedPend = decoder._rawPendingLowSurr
        decoder._rawStrPos = strStart
        decoder._rawPendingLowSurr = strRawPend
        straddleContent = readRawStringSlice(decoder, len)
        decoder._rawStrPos = savedPos
        decoder._rawPendingLowSurr = savedPend
      } else {
        straddleContent = stringDecoder.str.slice(strStart, strStart + len)
      }
      break
    }
    case 1: { // ContentDeleted
      len = readUintOptRle(lenDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) return cEnd
      if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
        writeHeaderV2(outEncV2)
        writeUintOptRleFast(outEncV2.lenEncoder, len)
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      straddleContent = createContentDeleted(len)
      break
    }
    case 8: { // ContentAny
      len = readUintOptRle(lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      if (len > arrLen - restDecoder.pos) {
        throw error.create('Unexpected end of array')
      }
      if (len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) {
        for (let k = 0; k < len; k++) {
          skipSafeAny(restDecoder)
        }
        return cEnd
      }
      if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
        writeHeaderV2(outEncV2)
        writeUintOptRleFast(outEncV2.lenEncoder, len)
        const outRest = outEncV2.restEncoder
        for (let k = 0; k < len; k++) {
          writeFastAny(outRest, decoder.readAny())
        }
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      if (len === 1) {
        straddleContent = createContentAny1(decoder.readAny())
      } else {
        const cs = len <= 256 ? new Array(len) : []
        for (let k = 0; k < len; k++) {
          if (len <= 256) {
            cs[k] = decoder.readAny()
          } else {
            cs.push(decoder.readAny())
          }
        }
        straddleContent = new ContentAny(cs)
      }
      break
    }
    case 2: { // ContentJSON
      len = readUintOptRle(lenDecoder)
      if (len <= 0) {
        throw error.unexpectedCase()
      }
      const strRem = rawMode
        ? ((decoder._rawStrEnd - decoder._rawStrPos) + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
        : (stringDecoder.str.length - stringDecoder.spos)
      if (len > strRem) {
        throw error.create('Unexpected end of array')
      }
      if (len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const cEnd = cStart + len
      if (cEnd <= rStart) {
        for (let k = 0; k < len; k++) {
          const s = decoder.readString()
          if (s !== 'undefined') {
            JSON.parse(s)
          }
        }
        return cEnd
      }
      if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
        writeHeaderV2(outEncV2)
        writeUintOptRleFast(outEncV2.lenEncoder, len)
        const outStrBytes = outEncV2._strBytes
        const oStrEnc = outEncV2.stringEncoder
        const oStrLens = oStrEnc.lensE
        for (let k = 0; k < len; k++) {
          const s = decoder.readString()
          const v = s === 'undefined' ? undefined : JSON.parse(s)
          writeV2StringDirect(outStrBytes, oStrEnc, oStrLens, v === undefined ? 'undefined' : JSON.stringify(v))
        }
        lazyStructWriter.written++
        st.nextClock = cEnd
        st.firstWrite = true
        if (cEnd === rEnd) st.ri++
        return cEnd
      }
      const cs = len <= 256 ? new Array(len) : []
      for (let k = 0; k < len; k++) {
        const s = decoder.readString()
        const v = s === 'undefined' ? undefined : JSON.parse(s)
        if (len <= 256) {
          cs[k] = v
        } else {
          cs.push(v)
        }
      }
      straddleContent = new ContentJSON(cs)
      break
    }
    default:
      throw error.unexpectedCase()
  }
  let parent = null
  let parentSub = null
  if (cantCopyParentInfo) {
    if (rawMode) {
      const endPos = decoder._rawStrPos
      const endPend = decoder._rawPendingLowSurr
      if (parentInfo === 1) {
        if (parentStrLen === 0) {
          parent = ''
        } else {
          decoder._rawStrPos = parentStrStart
          decoder._rawPendingLowSurr = parentRawPend
          parent = readRawStringSlice(decoder, parentStrLen)
        }
      } else {
        parent = createID(parentClient, parentClock)
      }
      if (hasParentSub) {
        if (parentSubLen === 0) {
          parentSub = ''
        } else {
          decoder._rawStrPos = parentSubStart
          decoder._rawPendingLowSurr = parentSubRawPend
          parentSub = readRawStringSlice(decoder, parentSubLen)
        }
      }
      decoder._rawStrPos = endPos
      decoder._rawPendingLowSurr = endPend
    } else {
      const str = stringDecoder.str
      if (parentInfo === 1) {
        parent = str.slice(parentStrStart, parentStrStart + parentStrLen)
      } else {
        parent = createID(parentClient, parentClock)
      }
      if (hasParentSub) {
        parentSub = str.slice(parentSubStart, parentSubStart + parentSubLen)
      }
    }
  }
  const struct = createItemRaw(
    client, cStart, null,
    originClient, originClock, hasOrigin,
    null, rightOriginClient, rightOriginClock, hasRightOrigin,
    parent, parentSub, straddleContent
  )
  const cEnd = cStart + len
  emitStructIntersections(lazyStructWriter, struct, client, cStart, cEnd, rangeList, rLen, st)
  return cEnd
}

/**
 * Compact TurboFan-friendly per-client V2 struct intersection loop with all substream decoders &
 * encoders hoisted, reading `ContentString` length from `stringDecoder.decoder` ahead of origins
 * on the 85%+ `(info & 192) !== 0 && ref === 4` fast path.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {LazyStructWriter} lazyStructWriter
 * @param {UpdateEncoderV2 | null} outEncV2
 * @param {number} client
 * @param {number} clock
 * @param {number} numberOfStructs
 * @param {Array<import('./ids.js').IdRange>} rangeList
 * @param {{ decoded: number, lastPos: number, budget: number, extra: number } | null} v2State
 */
const intersectClientV2 = (decoder, lazyStructWriter, outEncV2, client, clock, numberOfStructs, rangeList, v2State) => {
  const restDecoder = decoder.restDecoder
  const clientDecoder = decoder.clientDecoder
  const infoDecoder = decoder.infoDecoder
  const leftClockDecoder = decoder.leftClockDecoder
  const rightClockDecoder = decoder.rightClockDecoder
  const stringDecoder = decoder.stringDecoder
  const strLenDec = stringDecoder.decoder
  const lenDecoder = decoder.lenDecoder
  const rawAscii = decoder._rawStrMode && decoder._rawStrAscii
  const rawEnd = decoder._rawStrEnd
  const rawArr = decoder._rawStrArr
  const oClient = outEncV2 !== null ? outEncV2.clientEncoder : null
  const oLeftClock = outEncV2 !== null ? outEncV2.leftClockEncoder : null
  const oRightClock = outEncV2 !== null ? outEncV2.rightClockEncoder : null
  const oInfo = outEncV2 !== null ? outEncV2.infoEncoder : null
  const outStrBytes = outEncV2 !== null ? outEncV2._strBytes : null
  const oStrEnc = outEncV2 !== null ? outEncV2.stringEncoder : null
  const oStrLens = oStrEnc !== null ? oStrEnc.lensE : null
  let decoded = v2State !== null ? v2State.decoded : 0
  let lastPos = v2State !== null ? v2State.lastPos : 0
  let budget = v2State !== null ? v2State.budget : 0
  let extra = v2State !== null ? v2State.extra : 0
  const rLen = rangeList.length
  let ri = 0
  let nextClock = clock
  let firstWrite = false
  let rStart = rangeList[0].clock
  let rEnd = rStart + rangeList[0].len
  /** @type {{ ri: number, nextClock: number, firstWrite: boolean } | null} */
  let st = null
  let written = lazyStructWriter.written
  for (let j = 0; j < numberOfStructs; j++) {
    const info = readRleUint8(infoDecoder)
    const ref = binary.BITS5 & info
    if (v2State !== null) {
      decoded++
      if (ref === 7) {
        extra += v2ContentTypeExtraCost
      }
      if ((decoded & v2BlockBudgetCheckMask) === 0) {
        const readPos = getDecoderReadPos(decoder)
        const deltaConsumed = readPos - lastPos
        lastPos = readPos
        budget = math.min(maxV2BlocksBase, budget + deltaConsumed * maxV2BlocksPerByte - (v2BlockBudgetCheckStep + extra))
        extra = 0
        if (!(budget >= 0)) {
          throw error.create('Update exceeds maximum block limit')
        }
      }
    }
    if (ref === 10) {
      const len = readSafeVarUint(restDecoder)
      if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
        throw error.unexpectedCase()
      }
      clock += len
      continue
    }
    if (clock >= rEnd) {
      do {
        ri++
      } while (ri < rLen && rangeList[ri].clock + rangeList[ri].len <= clock)
      if (ri >= rLen) {
        if (ref === 0) {
          const len = readUintOptRle(lenDecoder)
          if (len <= 0 || len > number.MAX_SAFE_INTEGER - clock) {
            throw error.unexpectedCase()
          }
          clock += len
        } else {
          clock += skipSingleItemV2(decoder, info, ref, clock)
        }
        lazyStructWriter.written = written
        if (v2State !== null) {
          v2State.decoded = decoded
          v2State.lastPos = lastPos
          v2State.budget = budget
          v2State.extra = extra
        }
        if (j + 1 < numberOfStructs) {
          skipClientStructsV2(decoder, numberOfStructs - j - 1, clock, v2State)
        }
        return
      }
      rStart = rangeList[ri].clock
      rEnd = rStart + rangeList[ri].len
    }
    // Ultra-hot path: ContentString with origin/rightOrigin (read length first from strLenDec).
    if (ref === 4 && (info & 192) !== 0) {
      const len = readUintOptRle(strLenDec)
      if (len === 0) {
        throw error.unexpectedCase()
      }
      const cStart = clock
      const cEnd = cStart + len
      if (cEnd <= rStart) {
        if ((info & 128) !== 0) {
          readUintOptRle(clientDecoder)
          readIntDiffOptRle(leftClockDecoder)
        }
        if ((info & 64) !== 0) {
          readUintOptRle(clientDecoder)
          readIntDiffOptRle(rightClockDecoder)
        }
        if (rawAscii) {
          if (len > rawEnd - decoder._rawStrPos) {
            throw error.create('Unexpected end of array')
          }
          decoder._rawStrPos += len
          stringDecoder.spos += len
        } else {
          skipV2StringLen(decoder, len)
        }
        if (len > number.MAX_SAFE_INTEGER - cStart) {
          throw error.unexpectedCase()
        }
        clock = cEnd
        continue
      }
      if (cStart >= rStart && cEnd <= rEnd && outEncV2 !== null) {
        if (!firstWrite || cStart !== nextClock) {
          if (written > 0 && lazyStructWriter.currClient !== client) {
            lazyStructWriter.written = written
            flushLazyStructWriter(lazyStructWriter)
            written = 0
          }
          if (written === 0) {
            lazyStructWriter.currClient = client
            writeUintOptRleFast(/** @type {encoding.UintOptRleEncoder} */ (oClient), client)
            writeVarUintFast(outEncV2.restEncoder, cStart)
          }
          if (firstWrite && cStart > nextClock) {
            writeRleUint8Fast(/** @type {encoding.RleEncoder<number>} */ (oInfo), 10)
            writeVarUintFast(outEncV2.restEncoder, cStart - nextClock)
            written++
          }
        }
        writeRleUint8Fast(/** @type {encoding.RleEncoder<number>} */ (oInfo), info & ~32)
        if ((info & 128) !== 0) {
          writeUintOptRleFast(/** @type {encoding.UintOptRleEncoder} */ (oClient), readUintOptRle(clientDecoder))
          writeIntDiffOptRleFast(/** @type {encoding.IntDiffOptRleEncoder} */ (oLeftClock), readIntDiffOptRle(leftClockDecoder))
        }
        if ((info & 64) !== 0) {
          writeUintOptRleFast(/** @type {encoding.UintOptRleEncoder} */ (oClient), readUintOptRle(clientDecoder))
          writeIntDiffOptRleFast(/** @type {encoding.IntDiffOptRleEncoder} */ (oRightClock), readIntDiffOptRle(rightClockDecoder))
        }
        if (rawAscii && outStrBytes !== null) {
          const bStart = decoder._rawStrPos
          if (len > rawEnd - bStart) {
            throw error.create('Unexpected end of array')
          }
          decoder._rawStrPos = bStart + len
          stringDecoder.spos += len
          writeRawUtf8Bytes(outStrBytes, rawArr, bStart, len)
          writeUintOptRleFast(/** @type {encoding.UintOptRleEncoder} */ (oStrLens), len)
        } else {
          copyV2StringLenToV2(decoder, len, outStrBytes, /** @type {encoding.StringEncoder} */ (oStrEnc), /** @type {encoding.UintOptRleEncoder} */ (oStrLens))
        }
        if (len > number.MAX_SAFE_INTEGER - cStart) {
          throw error.unexpectedCase()
        }
        written++
        clock = cEnd
        nextClock = cEnd
        firstWrite = true
        if (cEnd === rEnd) {
          ri++
          if (ri < rLen) {
            rStart = rangeList[ri].clock
            rEnd = rStart + rangeList[ri].len
          } else {
            rEnd = -1
          }
        }
        continue
      }
      // Rare boundary straddle or non-V2 encoder
      const hasOrigin = (info & 128) !== 0
      const originClient = hasOrigin ? readUintOptRle(clientDecoder) : 0
      const originClock = hasOrigin ? readIntDiffOptRle(leftClockDecoder) : 0
      const hasRightOrigin = (info & 64) !== 0
      const rightOriginClient = hasRightOrigin ? readUintOptRle(clientDecoder) : 0
      const rightOriginClock = hasRightOrigin ? readIntDiffOptRle(rightClockDecoder) : 0
      const str = readV2StringLen(decoder, len)
      if (len > number.MAX_SAFE_INTEGER - cStart) {
        throw error.unexpectedCase()
      }
      const struct = createItemRaw(
        client, cStart, null,
        originClient, originClock, hasOrigin,
        null, rightOriginClient, rightOriginClock, hasRightOrigin,
        null, null, str
      )
      lazyStructWriter.written = written
      if (st === null) {
        st = { ri, nextClock, firstWrite }
      } else {
        st.ri = ri
        st.nextClock = nextClock
        st.firstWrite = firstWrite
      }
      emitStructIntersections(lazyStructWriter, struct, client, cStart, cEnd, rangeList, rLen, st)
      written = lazyStructWriter.written
      ri = st.ri
      nextClock = st.nextClock
      firstWrite = st.firstWrite
      clock = cEnd
      if (ri < rLen) {
        rStart = rangeList[ri].clock
        rEnd = rStart + rangeList[ri].len
      } else {
        rEnd = -1
      }
      continue
    }
    if (ref === 3 || ref === 5 || ref === 6 || ref === 7 || ref === 9) {
      if (clock < rStart) {
        clock += skipSingleItemV2(decoder, info, ref, clock)
        continue
      }
      if (outEncV2 !== null) {
        if (!firstWrite || clock !== nextClock) {
          if (written > 0 && lazyStructWriter.currClient !== client) {
            lazyStructWriter.written = written
            flushLazyStructWriter(lazyStructWriter)
            written = 0
          }
          if (written === 0) {
            lazyStructWriter.currClient = client
            writeUintOptRleFast(/** @type {encoding.UintOptRleEncoder} */ (oClient), client)
            writeVarUintFast(outEncV2.restEncoder, clock)
          }
          if (firstWrite && clock > nextClock) {
            writeRleUint8Fast(/** @type {encoding.RleEncoder<number>} */ (oInfo), 10)
            writeVarUintFast(outEncV2.restEncoder, clock - nextClock)
            written++
          }
        }
        streamFixedItemV2ToV2(decoder, outEncV2, info, ref, clock)
        written++
      } else {
        lazyStructWriter.written = written
        const struct = decodeStructV2(decoder, restDecoder, info, ref, client, clock)
        if (firstWrite && clock > nextClock) {
          writeStructToLazyStructWriter(lazyStructWriter, createSkipRaw(client, nextClock, clock - nextClock), 0, 0)
        }
        writeStructToLazyStructWriter(lazyStructWriter, struct, 0, 0)
        written = lazyStructWriter.written
      }
      clock += 1
      nextClock = clock
      firstWrite = true
      if (clock === rEnd) {
        ri++
        if (ri < rLen) {
          rStart = rangeList[ri].clock
          rEnd = rStart + rangeList[ri].len
        } else {
          rEnd = -1
        }
      }
      continue
    }
    lazyStructWriter.written = written
    if (st === null) {
      st = { ri, nextClock, firstWrite }
    } else {
      st.ri = ri
      st.nextClock = nextClock
      st.firstWrite = firstWrite
    }
    clock = intersectGeneralStructV2(decoder, lazyStructWriter, outEncV2, client, clock, info, ref, rangeList, rLen, st)
    written = lazyStructWriter.written
    ri = st.ri
    nextClock = st.nextClock
    firstWrite = st.firstWrite
    if (ri < rLen) {
      rStart = rangeList[ri].clock
      rEnd = rStart + rangeList[ri].len
    } else {
      rEnd = -1
    }
  }
  lazyStructWriter.written = written
  if (v2State !== null) {
    v2State.decoded = decoded
    v2State.lastPos = lastPos
    v2State.budget = budget
    v2State.extra = extra
  }
}

/**
 * Zero-`Item` streaming V2 struct intersection driver for `intersectUpdateWithContentIdsV2`.
 *
 * @param {UpdateDecoderV2} decoder
 * @param {import('./ids.js').IdSet} inserts
 * @param {LazyStructWriter} lazyStructWriter
 */
const intersectStructsToWriterV2 = (decoder, inserts, lazyStructWriter) => {
  const restDecoder = decoder.restDecoder
  const arrLen = restDecoder.arr.length
  const numOfStateUpdates = readSafeVarUint(restDecoder)
  if (numOfStateUpdates * 2 > arrLen - restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  const enforceV2Limit = !isTrustedV2Decoder(decoder)
  const remainingBytes = enforceV2Limit ? getDecoderRemainingBytes(decoder) : 0
  const maxStructs = enforceV2Limit
    ? math.min(math.max(maxV2BlocksHard, remainingBytes * maxV2BlocksHardPerByte), maxV2BlocksBase + remainingBytes * maxV2BlocksPerByte)
    : 0
  const v2State = enforceV2Limit
    ? { decoded: 0, lastPos: getDecoderReadPos(decoder), budget: maxV2BlocksBase, extra: 0 }
    : null
  let totalStructs = 0
  const clientDecoder = decoder.clientDecoder
  const outEncV2 = lazyStructWriter._isStdV2 ? /** @type {UpdateEncoderV2} */ (lazyStructWriter.encoder) : null
  /** @type {Set<number> | null} */
  const seenClients = numOfStateUpdates > 1 ? new Set() : null
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfStructs = readSafeVarUint(restDecoder)
    const client = readUintOptRle(clientDecoder)
    const clock = readSafeVarUint(restDecoder)
    if (client > number.MAX_SAFE_INTEGER || clock > number.MAX_SAFE_INTEGER || (seenClients !== null && seenClients.has(client))) {
      throw error.unexpectedCase()
    }
    if (enforceV2Limit) {
      totalStructs += numberOfStructs
      if (!(numberOfStructs >= 0) || !(totalStructs <= maxStructs)) {
        throw error.create('Update exceeds maximum block limit')
      }
    }
    if (numberOfStructs === 0) {
      continue
    }
    if (seenClients !== null) {
      seenClients.add(client)
    }
    const clientRanges = inserts.clients.get(client)
    const ranges = clientRanges !== undefined ? clientRanges.getIds() : null
    if (ranges === null || ranges.length === 0) {
      skipClientStructsV2(decoder, numberOfStructs, clock, v2State)
      continue
    }
    intersectClientV2(decoder, lazyStructWriter, outEncV2, client, clock, numberOfStructs, ranges, v2State)
  }
}

/**
 * Filter an update to only include content specified by a ContentIds pattern.
 *
 * This function extracts a subset of an update, keeping only the structs whose IDs
 * are present in `contentIds.inserts` and only the delete set entries that are
 * present in `contentIds.deletes`.
 *
 * Note: If a struct partially overlaps with the contentIds pattern, only the
 * overlapping portion is included in the result.
 *
 * @param {Uint8Array} update
 * @param {ContentIds} contentIds - Pattern specifying which content to include
 * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} [YDecoder]
 * @param {typeof UpdateEncoderV1 | typeof UpdateEncoderV2} [YEncoder]
 * @return {Uint8Array<ArrayBuffer>}
 */
export const intersectUpdateWithContentIdsV2 = (update, contentIds, YDecoder = UpdateDecoderV2, YEncoder = UpdateEncoderV2) => {
  const { inserts, deletes } = contentIds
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
  if (isStandardUpdateDecoderV1(decoder)) {
    intersectStructsToWriterV1(/** @type {UpdateDecoderV1} */ (decoder), inserts, lazyStructWriter)
  } else if (isStandardUpdateDecoderV2(decoder)) {
    intersectStructsToWriterV2(/** @type {UpdateDecoderV2} */ (decoder), inserts, lazyStructWriter)
    validateRemainingRawUtf8(/** @type {UpdateDecoderV2} */ (decoder))
  } else {
    const reader = new LazyStructReader(decoder, true)
    while (reader.curr) {
      const currClientId = reader.curr._client
      const clientRanges = inserts.clients.get(currClientId)
      if (clientRanges === undefined) {
        while (reader.curr != null && reader.curr._client === currClientId) {
          reader.next()
        }
        continue
      }
      const ranges = clientRanges.getIds()
      const rLen = ranges.length
      if (rLen === 0) {
        while (reader.curr != null && reader.curr._client === currClientId) {
          reader.next()
        }
        continue
      }
      let ri = 0
      let nextClock = reader.curr._clock
      let firstWrite = false
      while (reader.curr != null && reader.curr._client === currClientId) {
        const curr = reader.curr
        const cStart = curr._clock
        const cEnd = cStart + curr.length
        while (ri < rLen && ranges[ri].clock + ranges[ri].len <= cStart) {
          ri++
        }
        while (ri < rLen) {
          const r = ranges[ri]
          const rStart = r.clock
          if (rStart >= cEnd) {
            break
          }
          const rEnd = rStart + r.len
          const ovStart = rStart > cStart ? rStart : cStart
          const ovEnd = rEnd < cEnd ? rEnd : cEnd
          const skipLen = ovStart - nextClock
          if (skipLen > 0 && firstWrite) {
            // write missing skip
            writeStructToLazyStructWriter(lazyStructWriter, createSkipRaw(currClientId, nextClock, skipLen), 0, 0)
          }
          // write sliced content
          writeStructToLazyStructWriter(lazyStructWriter, curr, ovStart - cStart, cEnd - ovEnd)
          nextClock = ovEnd
          firstWrite = true
          if (rEnd > cEnd) {
            break
          }
          ri++
        }
        reader.next()
      }
    }
  }
  finishLazyStructWriting(lazyStructWriter)
  // Filter the delete set to only include entries in contentIds.deletes
  const ds = readIdSet(decoder)
  const filteredDs = intersectSets(ds, deletes)
  writeIdSet(encoder, filteredDs)
  return encoder.toUint8Array()
}

/**
 * Filter an update (V1 format) to only include content specified by a ContentIds pattern.
 *
 * @param {Uint8Array} update
 * @param {ContentIds} contentIds - Pattern specifying which content to include
 * @return {Uint8Array<ArrayBuffer>}
 */
export const intersectUpdateWithContentIds = (update, contentIds) =>
  intersectUpdateWithContentIdsV2(update, contentIds, UpdateDecoderV1, UpdateEncoderV1)
