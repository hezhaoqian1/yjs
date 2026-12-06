import * as encoding from 'lib0/encoding'
import * as error from 'lib0/error'
import * as math from 'lib0/math'
import * as array from 'lib0/array'

import { findIndexSS } from './transaction-helpers.js'
import { ID, findRootTypeKey } from './ID.js'
import { GC } from '../structs/GC.js'
import { Skip, createSkipRaw } from '../structs/Skip.js'
import {
  Item,
  ContentAny,
  ContentBinary,
  ContentDeleted,
  ContentDoc,
  ContentEmbed,
  ContentFormat,
  ContentJSON,
  ContentString,
  ContentType,
  YXmlElementRefID,
  YXmlHookRefID,
  getItemOriginClient,
  getItemOriginClock,
  getItemRightOriginClient,
  getItemRightOriginClock,
  resolveItemOriginClient,
  getParentSubRaw,
  sliceStringSafe,
  writeItemWithStringOverride
} from '../structs/Item.js'
import {
  isStandardUpdateEncoderV2,
  writeFastAny,
  writeIntDiffOptRleFast,
  writeRleUint8Fast,
  writeUintOptRleFast,
  writeV2KeyDirect,
  writeV2StringDirect,
  writeVarUintFast
} from './UpdateEncoder.js'
import { writeIdSet } from './ids.js'

/**
 * Extract `doc._originClients` from an integrated `Item`, or `null` if unavailable.
 *
 * @param {Item} item
 * @return {Array<number> | null}
 */
const getItemOriginClients = item => {
  const p = item.parent
  if (p !== null && typeof p === 'object') {
    const doc = /** @type {any} */ (p).doc
    if (doc !== null && doc !== undefined && Array.isArray(doc._originClients)) {
      return doc._originClients
    }
  }
  return null
}

/**
 * Write a single `Item | GC | Skip` struct (with optional `offset`/`offsetEnd` slicing or
 * pre-captured `strOverride`) directly into a verified standard `UpdateEncoderV2`, eliminating
 * polymorphic `struct.write` / `content.write` / `writeLeftIDRaw` / `lib0` sub-encoder overhead.
 *
 * @param {UpdateEncoderV2} encoder
 * @param {GC | Item | Skip} struct
 * @param {number} offset
 * @param {number} offsetEnd
 * @param {string | null} [strOverride=null]
 *
 * @private
 */
export const writeStructV2Fast = (encoder, struct, offset, offsetEnd, strOverride = null) => {
  const ctor = struct.constructor
  if (ctor === Item) {
    const item = /** @type {Item} */ (struct)
    const c = item._content
    let ref = 0
    if (strOverride !== null || typeof c === 'string') {
      ref = 4
    } else {
      const cCtor = c.constructor
      if (cCtor === ContentDeleted) ref = 1
      else if (cCtor === ContentFormat) ref = 6
      else if (cCtor === ContentType) ref = 7
      else if (cCtor === ContentAny) ref = 8
      else if (cCtor === ContentBinary) ref = 3
      else if (cCtor === ContentEmbed) ref = 5
      else if (cCtor === ContentJSON) ref = 2
      else if (cCtor === ContentDoc) ref = 9
      else if (cCtor === ContentString) ref = 4
      else {
        item.write(encoder, offset, offsetEnd)
        return
      }
    }
    const itemInfo = item.info
    const hasOrigin = offset > 0 || (itemInfo & 128) !== 0
    const hasRightOrigin = (itemInfo & 64) !== 0
    const hasParentSub = (itemInfo & 512) !== 0
    const wireInfo = offset > 0
      ? (ref | 128 | (itemInfo & 64) | ((itemInfo & 512) >>> 4))
      : (ref | (itemInfo & 192) | ((itemInfo & 512) >>> 4))
    writeRleUint8Fast(encoder.infoEncoder, wireInfo)
    const clientEnc = encoder.clientEncoder
    const leftClockEnc = encoder.leftClockEncoder
    if (hasOrigin) {
      let oCli
      let oClk
      if (offset > 0) {
        oCli = item._client
        oClk = item._clock + offset - 1
      } else if ((itemInfo & 2048) !== 0) {
        const l = /** @type {Item} */ (item.left)
        oCli = l._client
        oClk = l._clock + l.length - 1
      } else if ((itemInfo & 32768) !== 0) {
        oCli = item._client
        oClk = item._clock - 1
      } else if ((itemInfo & 4096) !== 0) {
        const v = /** @type {number} */ (item._origins)
        oCli = item._client
        if ((itemInfo & 16384) !== 0) {
          oClk = item._clock - (v & 0x7ff)
        } else if ((itemInfo & 131072) !== 0) {
          oClk = item._clock - (v & 0xff)
        } else {
          oClk = v
        }
      } else if ((itemInfo & 131072) !== 0) {
        oCli = resolveItemOriginClient(item, itemInfo >>> 18)
        oClk = /** @type {number} */ (item._origins)
      } else {
        oCli = getItemOriginClient(item)
        oClk = getItemOriginClock(item)
      }
      writeUintOptRleFast(clientEnc, oCli)
      writeIntDiffOptRleFast(leftClockEnc, oClk)
    }
    if (hasRightOrigin) {
      let rCli
      let rClk
      if ((itemInfo & 8192) !== 0) {
        const r = /** @type {Item} */ (item.right)
        rCli = r._client
        rClk = r._clock
      } else if ((itemInfo & 16384) !== 0) {
        const v = /** @type {number} */ (item._origins)
        rCli = item._client
        rClk = (itemInfo & 4096) !== 0 ? item._clock - (v >>> 11) : v
      } else if ((itemInfo & 131072) !== 0) {
        const v = /** @type {number} */ (item._origins)
        rCli = resolveItemOriginClient(item, itemInfo >>> 18)
        if ((itemInfo & 65536) !== 0) {
          rClk = v + 1
        } else if ((itemInfo & 4096) !== 0) {
          rClk = v >>> 8
        } else {
          rClk = v
        }
      } else if ((itemInfo & 65536) !== 0) {
        rCli = item._client
        rClk = /** @type {number} */ (item._origins) + 1
      } else {
        rCli = getItemRightOriginClient(item)
        rClk = getItemRightOriginClock(item)
      }
      writeUintOptRleFast(clientEnc, rCli)
      writeIntDiffOptRleFast(encoder.rightClockEncoder, rClk)
    }
    const strBytes = encoder._strBytes
    const strEnc = encoder.stringEncoder
    const strLensEnc = strEnc.lensE
    if (!hasOrigin && !hasRightOrigin) {
      const parent = item.parent
      if (parent !== null && typeof parent === 'object') {
        const ynode = /** @type {YNode} */ (parent)
        if (ynode._item !== undefined) {
          const parentItem = ynode._item
          if (parentItem === null) {
            writeRleUint8Fast(encoder.parentInfoEncoder, 1)
            writeV2StringDirect(strBytes, strEnc, strLensEnc, findRootTypeKey(ynode))
          } else {
            writeRleUint8Fast(encoder.parentInfoEncoder, 0)
            writeUintOptRleFast(clientEnc, parentItem._client)
            writeIntDiffOptRleFast(leftClockEnc, parentItem._clock)
          }
        } else if (parent.constructor === ID) {
          const pid = /** @type {ID} */ (parent)
          writeRleUint8Fast(encoder.parentInfoEncoder, 0)
          writeUintOptRleFast(clientEnc, pid.client)
          writeIntDiffOptRleFast(leftClockEnc, pid.clock)
        } else {
          error.unexpectedCase()
        }
      } else if (typeof parent === 'string') {
        writeRleUint8Fast(encoder.parentInfoEncoder, 1)
        writeV2StringDirect(strBytes, strEnc, strLensEnc, parent)
      } else {
        error.unexpectedCase()
      }
      if (hasParentSub) {
        writeV2StringDirect(strBytes, strEnc, strLensEnc, /** @type {string} */ (getParentSubRaw(item)))
      }
    }
    if (strOverride !== null) {
      writeV2StringDirect(strBytes, strEnc, strLensEnc, strOverride)
    } else if (typeof c === 'string') {
      writeV2StringDirect(strBytes, strEnc, strLensEnc, (offset === 0 && offsetEnd === 0) ? c : sliceStringSafe(c, offset, offsetEnd))
    } else {
      switch (ref) {
        case 1: // ContentDeleted
          writeUintOptRleFast(encoder.lenEncoder, /** @type {ContentDeleted} */ (c).len - offset - offsetEnd)
          break
        case 6: { // ContentFormat
          const cf = /** @type {ContentFormat} */ (c)
          writeV2KeyDirect(encoder, encoder.keyClockEncoder, strBytes, strEnc, strLensEnc, cf.key)
          writeFastAny(encoder.restEncoder, cf.value)
          break
        }
        case 7: { // ContentType
          const t = /** @type {ContentType} */ (c).type
          const typeRef = t._flags & 7
          writeUintOptRleFast(encoder.typeRefEncoder, typeRef)
          if (typeRef === YXmlElementRefID || typeRef === YXmlHookRefID) {
            writeV2KeyDirect(encoder, encoder.keyClockEncoder, strBytes, strEnc, strLensEnc, /** @type {string} */ (t.name))
          }
          break
        }
        case 8: { // ContentAny
          const ca = /** @type {ContentAny} */ (c)
          if ((ca._f & 1) === 0) {
            const len = 1 - offset - offsetEnd
            writeUintOptRleFast(encoder.lenEncoder, len)
            if (len > 0) {
              writeFastAny(encoder.restEncoder, ca._d)
            }
          } else {
            const arr = /** @type {Array<any>} */ (ca._d)
            const end = arr.length - offsetEnd
            writeUintOptRleFast(encoder.lenEncoder, end - offset)
            const restEnc = encoder.restEncoder
            for (let k = offset; k < end; k++) {
              writeFastAny(restEnc, arr[k])
            }
          }
          break
        }
        case 3: { // ContentBinary
          const buf = /** @type {ContentBinary} */ (c).content
          const restEnc = encoder.restEncoder
          writeVarUintFast(restEnc, buf.byteLength)
          encoding.writeUint8Array(restEnc, buf)
          break
        }
        case 5: // ContentEmbed
          writeFastAny(encoder.restEncoder, /** @type {ContentEmbed} */ (c).embed)
          break
        case 2: { // ContentJSON
          const arr = /** @type {ContentJSON} */ (c).arr
          const end = arr.length - offsetEnd
          writeUintOptRleFast(encoder.lenEncoder, end - offset)
          for (let k = offset; k < end; k++) {
            const v = arr[k]
            writeV2StringDirect(strBytes, strEnc, strLensEnc, v === undefined ? 'undefined' : JSON.stringify(v))
          }
          break
        }
        case 9: { // ContentDoc
          const cd = /** @type {ContentDoc} */ (c)
          writeV2StringDirect(strBytes, strEnc, strLensEnc, cd.guid)
          writeFastAny(encoder.restEncoder, cd.opts)
          break
        }
        case 4: { // ContentString wrapper
          const s = /** @type {ContentString} */ (c).str
          writeV2StringDirect(strBytes, strEnc, strLensEnc, (offset === 0 && offsetEnd === 0) ? s : sliceStringSafe(s, offset, offsetEnd))
          break
        }
      }
    }
  } else if (ctor === GC) {
    writeRleUint8Fast(encoder.infoEncoder, 0)
    writeUintOptRleFast(encoder.lenEncoder, struct.length - offset - offsetEnd)
  } else if (ctor === Skip) {
    writeRleUint8Fast(encoder.infoEncoder, 10)
    writeVarUintFast(encoder.restEncoder, struct.length - offset - offsetEnd)
  } else {
    struct.write(encoder, offset, offsetEnd)
  }
}

/**
 * Monomorphic full-client V2 struct serializer for a verified standard `UpdateEncoderV2`.
 * Hoists all 10 sub-encoder references and a 1-entry `(lastRootNode, lastRootKey)` cache
 * outside the loop while preserving `structs[0]._clock` (required for deferred `restStructs`).
 *
 * @param {UpdateEncoderV2} encoder
 * @param {Array<GC | Item | Skip>} structs
 * @param {number} client
 *
 * @private
 */
export const writeFullClientStructsV2 = (encoder, structs, client) => {
  const len = structs.length
  if (len === 0) return
  const restEnc = encoder.restEncoder
  const clientEnc = encoder.clientEncoder
  const leftClockEnc = encoder.leftClockEncoder
  const rightClockEnc = encoder.rightClockEncoder
  const infoEnc = encoder.infoEncoder
  const parentInfoEnc = encoder.parentInfoEncoder
  const typeRefEnc = encoder.typeRefEncoder
  const lenEnc = encoder.lenEncoder
  const keyClockEnc = encoder.keyClockEncoder
  const strBytes = encoder._strBytes
  const strEnc = encoder.stringEncoder
  const strLensEnc = strEnc.lensE

  writeVarUintFast(restEnc, len)
  writeUintOptRleFast(clientEnc, client)
  writeVarUintFast(restEnc, structs[0]._clock)

  /** @type {YNode | null} */
  let lastRootNode = null
  let lastRootKey = ''
  // Single-client StructStore arrays belong to one Doc; _originClients is monotonically grown in place.
  /** @type {Array<number> | null} */
  let originClients = null

  for (let i = 0; i < len; i++) {
    const struct = structs[i]
    const ctor = struct.constructor
    if (ctor === Item) {
      const item = /** @type {Item} */ (struct)
      const c = item._content
      const isStr = typeof c === 'string'
      let ref = 4
      if (!isStr) {
        const cCtor = c.constructor
        if (cCtor === ContentDeleted) ref = 1
        else if (cCtor === ContentFormat) ref = 6
        else if (cCtor === ContentType) ref = 7
        else if (cCtor === ContentAny) ref = 8
        else if (cCtor === ContentBinary) ref = 3
        else if (cCtor === ContentEmbed) ref = 5
        else if (cCtor === ContentJSON) ref = 2
        else if (cCtor === ContentDoc) ref = 9
        else if (cCtor === ContentString) ref = 4
        else {
          item.write(encoder, 0, 0)
          continue
        }
      }
      const itemInfo = item.info
      const wireInfo = ref | (itemInfo & 192) | ((itemInfo & 512) >>> 4)
      writeRleUint8Fast(infoEnc, wireInfo)
      if ((itemInfo & 128) !== 0) {
        let oCli
        let oClk
        if ((itemInfo & 2048) !== 0) {
          const l = /** @type {Item} */ (item.left)
          oCli = l._client
          oClk = l._clock + l.length - 1
        } else if ((itemInfo & 32768) !== 0) {
          oCli = item._client
          oClk = item._clock - 1
        } else if ((itemInfo & 4096) !== 0) {
          const v = /** @type {number} */ (item._origins)
          oCli = item._client
          if ((itemInfo & 16384) !== 0) {
            oClk = item._clock - (v & 0x7ff)
          } else if ((itemInfo & 131072) !== 0) {
            oClk = item._clock - (v & 0xff)
          } else {
            oClk = v
          }
        } else if ((itemInfo & 131072) !== 0) {
          const cIdx = itemInfo >>> 18
          if (originClients === null) originClients = getItemOriginClients(item)
          oCli = (originClients !== null && cIdx < originClients.length) ? originClients[cIdx] : resolveItemOriginClient(item, cIdx)
          oClk = /** @type {number} */ (item._origins)
        } else {
          oCli = getItemOriginClient(item)
          oClk = getItemOriginClock(item)
        }
        writeUintOptRleFast(clientEnc, oCli)
        writeIntDiffOptRleFast(leftClockEnc, oClk)
      }
      if ((itemInfo & 64) !== 0) {
        let rCli
        let rClk
        if ((itemInfo & 8192) !== 0) {
          const r = /** @type {Item} */ (item.right)
          rCli = r._client
          rClk = r._clock
        } else if ((itemInfo & 16384) !== 0) {
          const v = /** @type {number} */ (item._origins)
          rCli = item._client
          rClk = (itemInfo & 4096) !== 0 ? item._clock - (v >>> 11) : v
        } else if ((itemInfo & 131072) !== 0) {
          const v = /** @type {number} */ (item._origins)
          const cIdx = itemInfo >>> 18
          if (originClients === null) originClients = getItemOriginClients(item)
          rCli = (originClients !== null && cIdx < originClients.length) ? originClients[cIdx] : resolveItemOriginClient(item, cIdx)
          rClk = (itemInfo & 65536) !== 0 ? v + 1 : ((itemInfo & 4096) !== 0 ? (v >>> 8) : v)
        } else if ((itemInfo & 65536) !== 0) {
          rCli = item._client
          rClk = /** @type {number} */ (item._origins) + 1
        } else {
          rCli = getItemRightOriginClient(item)
          rClk = getItemRightOriginClock(item)
        }
        writeUintOptRleFast(clientEnc, rCli)
        writeIntDiffOptRleFast(rightClockEnc, rClk)
      }
      if ((itemInfo & 192) === 0) {
        const parent = item.parent
        if (parent !== null && typeof parent === 'object') {
          const ynode = /** @type {YNode} */ (parent)
          if (ynode._item !== undefined) {
            const parentItem = ynode._item
            if (parentItem === null) {
              let ykey
              if (ynode === lastRootNode) {
                ykey = lastRootKey
              } else {
                ykey = findRootTypeKey(ynode)
                lastRootNode = ynode
                lastRootKey = ykey
              }
              writeRleUint8Fast(parentInfoEnc, 1)
              writeV2StringDirect(strBytes, strEnc, strLensEnc, ykey)
            } else {
              writeRleUint8Fast(parentInfoEnc, 0)
              writeUintOptRleFast(clientEnc, parentItem._client)
              writeIntDiffOptRleFast(leftClockEnc, parentItem._clock)
            }
          } else if (parent.constructor === ID) {
            const pid = /** @type {ID} */ (parent)
            writeRleUint8Fast(parentInfoEnc, 0)
            writeUintOptRleFast(clientEnc, pid.client)
            writeIntDiffOptRleFast(leftClockEnc, pid.clock)
          } else {
            error.unexpectedCase()
          }
        } else if (typeof parent === 'string') {
          writeRleUint8Fast(parentInfoEnc, 1)
          writeV2StringDirect(strBytes, strEnc, strLensEnc, parent)
        } else {
          error.unexpectedCase()
        }
        if ((itemInfo & 512) !== 0) {
          writeV2StringDirect(strBytes, strEnc, strLensEnc, /** @type {string} */ (getParentSubRaw(item)))
        }
      }
      if (isStr) {
        writeV2StringDirect(strBytes, strEnc, strLensEnc, c)
      } else {
        switch (ref) {
          case 1: // ContentDeleted
            writeUintOptRleFast(lenEnc, /** @type {ContentDeleted} */ (c).len)
            break
          case 6: { // ContentFormat
            const cf = /** @type {ContentFormat} */ (c)
            writeV2KeyDirect(encoder, keyClockEnc, strBytes, strEnc, strLensEnc, cf.key)
            writeFastAny(restEnc, cf.value)
            break
          }
          case 7: { // ContentType
            const t = /** @type {ContentType} */ (c).type
            const typeRef = t._flags & 7
            writeUintOptRleFast(typeRefEnc, typeRef)
            if (typeRef === YXmlElementRefID || typeRef === YXmlHookRefID) {
              writeV2KeyDirect(encoder, keyClockEnc, strBytes, strEnc, strLensEnc, /** @type {string} */ (t.name))
            }
            break
          }
          case 8: { // ContentAny
            const ca = /** @type {ContentAny} */ (c)
            if ((ca._f & 1) === 0) {
              writeUintOptRleFast(lenEnc, 1)
              writeFastAny(restEnc, ca._d)
            } else {
              const arr = /** @type {Array<any>} */ (ca._d)
              const alen = arr.length
              writeUintOptRleFast(lenEnc, alen)
              for (let k = 0; k < alen; k++) {
                writeFastAny(restEnc, arr[k])
              }
            }
            break
          }
          case 3: { // ContentBinary
            const buf = /** @type {ContentBinary} */ (c).content
            writeVarUintFast(restEnc, buf.byteLength)
            encoding.writeUint8Array(restEnc, buf)
            break
          }
          case 5: // ContentEmbed
            writeFastAny(restEnc, /** @type {ContentEmbed} */ (c).embed)
            break
          case 2: { // ContentJSON
            const arr = /** @type {ContentJSON} */ (c).arr
            const alen = arr.length
            writeUintOptRleFast(lenEnc, alen)
            for (let k = 0; k < alen; k++) {
              const v = arr[k]
              writeV2StringDirect(strBytes, strEnc, strLensEnc, v === undefined ? 'undefined' : JSON.stringify(v))
            }
            break
          }
          case 9: { // ContentDoc
            const cd = /** @type {ContentDoc} */ (c)
            writeV2StringDirect(strBytes, strEnc, strLensEnc, cd.guid)
            writeFastAny(restEnc, cd.opts)
            break
          }
          case 4: // ContentString wrapper
            writeV2StringDirect(strBytes, strEnc, strLensEnc, /** @type {ContentString} */ (c).str)
            break
        }
      }
    } else if (ctor === GC) {
      writeRleUint8Fast(infoEnc, 0)
      writeUintOptRleFast(lenEnc, struct.length)
    } else if (ctor === Skip) {
      writeRleUint8Fast(infoEnc, 10)
      writeVarUintFast(restEnc, struct.length)
    } else {
      struct.write(encoder, 0, 0)
    }
  }
}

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
  const tailItem = transaction !== null ? transaction._tailItem : null
  if (isStandardUpdateEncoderV2(encoder)) {
    const encV2 = /** @type {UpdateEncoderV2} */ (encoder)
    if (
      indexRanges.length === 1 &&
      tailItem === null &&
      indexRanges[0].start === 0 &&
      indexRanges[0].end === structs.length &&
      indexRanges[0].startClock === firstPossibleClock &&
      indexRanges[0].endClock === lastPossibleClock
    ) {
      writeFullClientStructsV2(encV2, structs, client)
      return
    }
    let clock = indexRanges[0].startClock
    const restEnc = encV2.restEncoder
    writeVarUintFast(restEnc, structsToWrite)
    writeUintOptRleFast(encV2.clientEncoder, client)
    writeVarUintFast(restEnc, clock)
    const tailOffset = tailItem !== null ? /** @type {Transaction} */ (transaction)._tailOffset : 0
    const tailStr = tailItem !== null ? /** @type {Transaction} */ (transaction)._tailStr : null
    for (let r = 0; r < indexRanges.length; r++) {
      const indexRange = indexRanges[r]
      const skipLen = indexRange.startClock - clock
      if (skipLen > 0) {
        writeRleUint8Fast(encV2.infoEncoder, 10)
        writeVarUintFast(restEnc, skipLen)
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
          writeStructV2Fast(encV2, struct, offset, 0, tailStr)
        } else {
          writeStructV2Fast(encV2, struct, offset, offsetEnd)
        }
        clock = structEnd - offsetEnd
      }
    }
    return
  }
  // start writing with this clock. this is updated to the next clock that we expect to write
  let clock = indexRanges[0].startClock
  // write # encoded structs
  encoding.writeVarUint(encoder.restEncoder, structsToWrite)
  encoder.writeClient(client)
  // write clock
  encoding.writeVarUint(encoder.restEncoder, clock)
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
  const tailItem = transaction._tailItem
  const tailOffset = tailItem !== null ? transaction._tailOffset : 0
  const tailStr = tailItem !== null ? transaction._tailStr : null
  if (isStandardUpdateEncoderV2(encoder)) {
    const encV2 = /** @type {UpdateEncoderV2} */ (encoder)
    const restEnc = encV2.restEncoder
    writeVarUintFast(restEnc, 1)
    writeVarUintFast(restEnc, end - start)
    writeUintOptRleFast(encV2.clientEncoder, client)
    writeVarUintFast(restEnc, startClock)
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
        writeStructV2Fast(encV2, struct, offset, 0, tailStr)
      } else {
        writeStructV2Fast(encV2, struct, offset, offsetEnd)
      }
      clock = structEnd - offsetEnd
    }
    return
  }
  encoding.writeVarUint(encoder.restEncoder, 1)
  encoding.writeVarUint(encoder.restEncoder, end - start)
  encoder.writeClient(client)
  encoding.writeVarUint(encoder.restEncoder, startClock)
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
