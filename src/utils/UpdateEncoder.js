import * as error from 'lib0/error'
import * as encoding from 'lib0/encoding'
import * as number from 'lib0/number'
import { createID } from './ID.js'

const hasOwn = Object.prototype.hasOwnProperty

/**
 * Reusable recursion-safe key stack for `writeFastAny` object encoding (avoids per-object
 * `Object.keys()` Array allocations while snapshotting keys before reading values for exact
 * `Object.keys` + mutating-getter parity).
 *
 * @type {Array<string>}
 */
let _anyObjKeyStack = []

/**
 * Write a length-prefixed UTF-8 string with a zero-allocation ASCII fast path (`<= 16383` chars),
 * avoiding C++ `TextEncoder.encodeInto` overhead, `{ read, written }` result allocations, and
 * per-byte `encoding.write` checks while delegating non-ASCII/longer strings to `lib0`.
 *
 * @param {encoding.Encoder} encoder
 * @param {string} str
 */
const writeFastVarString = (encoder, str) => {
  const len = str.length
  if (len === 0) {
    encoding.write(encoder, 0)
    return
  }
  if (len <= 127) {
    encoding.verifyLen(encoder, 1 + len)
    const startPos = encoder.cpos
    const cbuf = encoder.cbuf
    cbuf[startPos] = len
    const base = startPos + 1
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i)
      if (c >= 0x80) {
        encoding.writeVarString(encoder, str)
        return
      }
      cbuf[base + i] = c
    }
    encoder.cpos = base + len
    return
  }
  if (len <= 16383) {
    encoding.verifyLen(encoder, 2 + len)
    const startPos = encoder.cpos
    const cbuf = encoder.cbuf
    cbuf[startPos] = 0x80 | (len & 0x7f)
    cbuf[startPos + 1] = len >>> 7
    const base = startPos + 2
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i)
      if (c >= 0x80) {
        encoding.writeVarString(encoder, str)
        return
      }
      cbuf[base + i] = c
    }
    encoder.cpos = base + len
    return
  }
  encoding.writeVarString(encoder, str)
}

/**
 * Encode a V1 JSON value (`ContentFormat` / `ContentEmbed`) with zero-allocation fast paths for
 * `null`, `true`, `false`, integers `0..99`, and short unescaped printable ASCII strings (`<= 125`),
 * delegating all other values to `JSON.stringify` + `writeFastVarString` for 100% byte parity.
 *
 * @param {encoding.Encoder} encoder
 * @param {any} embed
 */
const writeFastJSONV1 = (encoder, embed) => {
  if (embed === null) {
    encoding.verifyLen(encoder, 5)
    const p = encoder.cpos
    const b = encoder.cbuf
    b[p] = 4
    b[p + 1] = 0x6e
    b[p + 2] = 0x75
    b[p + 3] = 0x6c
    b[p + 4] = 0x6c
    encoder.cpos = p + 5
    return
  }
  if (embed === true) {
    encoding.verifyLen(encoder, 5)
    const p = encoder.cpos
    const b = encoder.cbuf
    b[p] = 4
    b[p + 1] = 0x74
    b[p + 2] = 0x72
    b[p + 3] = 0x75
    b[p + 4] = 0x65
    encoder.cpos = p + 5
    return
  }
  if (embed === false) {
    encoding.verifyLen(encoder, 6)
    const p = encoder.cpos
    const b = encoder.cbuf
    b[p] = 5
    b[p + 1] = 0x66
    b[p + 2] = 0x61
    b[p + 3] = 0x6c
    b[p + 4] = 0x73
    b[p + 5] = 0x65
    encoder.cpos = p + 6
    return
  }
  if (typeof embed === 'number') {
    if (embed >= 0 && embed <= 99 && (embed | 0) === embed) {
      if (embed < 10) {
        encoding.verifyLen(encoder, 2)
        const p = encoder.cpos
        const b = encoder.cbuf
        b[p] = 1
        b[p + 1] = 0x30 + embed
        encoder.cpos = p + 2
      } else {
        encoding.verifyLen(encoder, 3)
        const p = encoder.cpos
        const b = encoder.cbuf
        b[p] = 2
        b[p + 1] = 0x30 + ((embed / 10) | 0)
        b[p + 2] = 0x30 + (embed % 10)
        encoder.cpos = p + 3
      }
      return
    }
  } else if (typeof embed === 'string') {
    const len = embed.length
    if (len <= 125) {
      encoding.verifyLen(encoder, len + 3)
      const p = encoder.cpos
      const b = encoder.cbuf
      b[p] = len + 2
      b[p + 1] = 0x22
      const base = p + 2
      for (let i = 0; i < len; i++) {
        const c = embed.charCodeAt(i)
        if (c < 0x20 || c >= 0x80 || c === 0x22 || c === 0x5c) {
          writeFastVarString(encoder, JSON.stringify(embed))
          return
        }
        b[base + i] = c
      }
      b[base + len] = 0x22
      encoder.cpos = base + len + 1
      return
    }
  }
  const json = JSON.stringify(embed)
  if (typeof json === 'string') {
    writeFastVarString(encoder, json)
  } else {
    encoding.writeVarString(encoder, json)
  }
}

/**
 * Byte-for-byte mirror of `lib0/encoding.writeAny` using `writeFastVarString` and the reusable
 * `_anyObjKeyStack` to eliminate `TextEncoder.encodeInto` and `Object.keys()` allocations on hot
 * string/object payloads while delegating float32/float64/bigint directly to `encoding.writeAny`.
 *
 * @param {encoding.Encoder} encoder
 * @param {any} data
 */
const writeFastAny = (encoder, data) => {
  switch (typeof data) {
    case 'string':
      encoding.write(encoder, 119)
      writeFastVarString(encoder, data)
      break
    case 'number':
      if (number.isInteger(data) && data >= -2147483647 && data <= 2147483647) {
        encoding.write(encoder, 125)
        encoding.writeVarInt(encoder, data)
      } else {
        encoding.writeAny(encoder, data)
      }
      break
    case 'bigint':
      encoding.writeAny(encoder, data)
      break
    case 'object':
      if (data === null) {
        encoding.write(encoder, 126)
      } else if (Array.isArray(data)) {
        encoding.write(encoder, 117)
        encoding.writeVarUint(encoder, data.length)
        for (let i = 0; i < data.length; i++) {
          writeFastAny(encoder, data[i])
        }
      } else if (data instanceof Uint8Array) {
        encoding.write(encoder, 116)
        encoding.writeVarUint8Array(encoder, data)
      } else {
        encoding.write(encoder, 118)
        const base = _anyObjKeyStack.length
        try {
          for (const key in data) {
            if (hasOwn.call(data, key)) {
              _anyObjKeyStack.push(key)
            }
          }
          const len = _anyObjKeyStack.length - base
          encoding.writeVarUint(encoder, len)
          for (let i = 0; i < len; i++) {
            const key = _anyObjKeyStack[base + i]
            writeFastVarString(encoder, key)
            writeFastAny(encoder, data[key])
          }
        } finally {
          if (base === 0 && _anyObjKeyStack.length > 256) {
            _anyObjKeyStack = []
          } else {
            _anyObjKeyStack.length = base
          }
        }
      }
      break
    case 'boolean':
      encoding.write(encoder, data ? 120 : 121)
      break
    default:
      encoding.write(encoder, 127)
  }
}

export class IdSetEncoderV1 {
  constructor () {
    this.restEncoder = encoding.createEncoder()
  }

  toUint8Array () {
    return encoding.toUint8Array(this.restEncoder)
  }

  resetIdSetCurVal () {
    // nop
  }

  /**
   * @param {number} clock
   */
  writeIdSetClock (clock) {
    encoding.writeVarUint(this.restEncoder, clock)
  }

  /**
   * @param {number} len
   */
  writeIdSetLen (len) {
    encoding.writeVarUint(this.restEncoder, len)
  }
}

export class UpdateEncoderV1 extends IdSetEncoderV1 {
  /**
   * @param {ID} id
   */
  writeLeftID (id) {
    encoding.writeVarUint(this.restEncoder, id.client)
    encoding.writeVarUint(this.restEncoder, id.clock)
  }

  /**
   * @param {ID} id
   */
  writeRightID (id) {
    encoding.writeVarUint(this.restEncoder, id.client)
    encoding.writeVarUint(this.restEncoder, id.clock)
  }

  /**
   * Use writeClient and writeClock instead of writeID if possible.
   * @param {number} client
   */
  writeClient (client) {
    encoding.writeVarUint(this.restEncoder, client)
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeInfo (info) {
    encoding.writeUint8(this.restEncoder, info)
  }

  /**
   * @param {string} s
   */
  writeString (s) {
    writeFastVarString(this.restEncoder, s)
  }

  /**
   * @param {boolean} isYKey
   */
  writeParentInfo (isYKey) {
    encoding.writeVarUint(this.restEncoder, isYKey ? 1 : 0)
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeTypeRef (info) {
    encoding.writeVarUint(this.restEncoder, info)
  }

  /**
   * Write len of a struct - well suited for Opt RLE encoder.
   *
   * @param {number} len
   */
  writeLen (len) {
    encoding.writeVarUint(this.restEncoder, len)
  }

  /**
   * @param {any} any
   */
  writeAny (any) {
    writeFastAny(this.restEncoder, any)
  }

  /**
   * @param {Uint8Array} buf
   */
  writeBuf (buf) {
    encoding.writeVarUint8Array(this.restEncoder, buf)
  }

  /**
   * @param {any} embed
   */
  writeJSON (embed) {
    writeFastJSONV1(this.restEncoder, embed)
  }

  /**
   * @param {string} key
   */
  writeKey (key) {
    writeFastVarString(this.restEncoder, key)
  }
}

export class IdSetEncoderV2 {
  constructor () {
    this.restEncoder = encoding.createEncoder() // encodes all the rest / non-optimized
    this.dsCurrVal = 0
  }

  toUint8Array () {
    return encoding.toUint8Array(this.restEncoder)
  }

  resetIdSetCurVal () {
    this.dsCurrVal = 0
  }

  /**
   * @param {number} clock
   */
  writeIdSetClock (clock) {
    const diff = clock - this.dsCurrVal
    this.dsCurrVal = clock
    encoding.writeVarUint(this.restEncoder, diff)
  }

  /**
   * @param {number} len
   */
  writeIdSetLen (len) {
    if (len === 0) {
      error.unexpectedCase()
    }
    encoding.writeVarUint(this.restEncoder, len - 1)
    this.dsCurrVal += len
  }
}

export class UpdateEncoderV2 extends IdSetEncoderV2 {
  constructor () {
    super()
    /**
     * @type {Map<string,number>}
     */
    this.keyMap = new Map()
    /**
     * Refers to the next unique key-identifier to me used.
     * See writeKey method for more information.
     *
     * @type {number}
     */
    this.keyClock = 0
    this.keyClockEncoder = new encoding.IntDiffOptRleEncoder()
    this.clientEncoder = new encoding.UintOptRleEncoder()
    this.leftClockEncoder = new encoding.IntDiffOptRleEncoder()
    this.rightClockEncoder = new encoding.IntDiffOptRleEncoder()
    this.infoEncoder = new encoding.RleEncoder(encoding.writeUint8)
    this.stringEncoder = new encoding.StringEncoder()
    this.parentInfoEncoder = new encoding.RleEncoder(encoding.writeUint8)
    this.typeRefEncoder = new encoding.UintOptRleEncoder()
    this.lenEncoder = new encoding.UintOptRleEncoder()
  }

  toUint8Array () {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, 0) // this is a feature flag that we might use in the future
    encoding.writeVarUint8Array(encoder, this.keyClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, this.clientEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, this.leftClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, this.rightClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(this.infoEncoder))
    encoding.writeVarUint8Array(encoder, this.stringEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(this.parentInfoEncoder))
    encoding.writeVarUint8Array(encoder, this.typeRefEncoder.toUint8Array())
    encoding.writeVarUint8Array(encoder, this.lenEncoder.toUint8Array())
    // @note The rest encoder is appended! (note the missing var)
    encoding.writeUint8Array(encoder, encoding.toUint8Array(this.restEncoder))
    return encoding.toUint8Array(encoder)
  }

  /**
   * @param {ID} id
   */
  writeLeftID (id) {
    this.clientEncoder.write(id.client)
    this.leftClockEncoder.write(id.clock)
  }

  /**
   * @param {ID} id
   */
  writeRightID (id) {
    this.clientEncoder.write(id.client)
    this.rightClockEncoder.write(id.clock)
  }

  /**
   * @param {number} client
   */
  writeClient (client) {
    this.clientEncoder.write(client)
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeInfo (info) {
    this.infoEncoder.write(info)
  }

  /**
   * @param {string} s
   */
  writeString (s) {
    this.stringEncoder.write(s)
  }

  /**
   * @param {boolean} isYKey
   */
  writeParentInfo (isYKey) {
    this.parentInfoEncoder.write(isYKey ? 1 : 0)
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeTypeRef (info) {
    this.typeRefEncoder.write(info)
  }

  /**
   * Write len of a struct - well suited for Opt RLE encoder.
   *
   * @param {number} len
   */
  writeLen (len) {
    this.lenEncoder.write(len)
  }

  /**
   * @param {any} any
   */
  writeAny (any) {
    writeFastAny(this.restEncoder, any)
  }

  /**
   * @param {Uint8Array} buf
   */
  writeBuf (buf) {
    encoding.writeVarUint8Array(this.restEncoder, buf)
  }

  /**
   * This is mainly here for legacy purposes.
   *
   * Initial we incoded objects using JSON. Now we use the much faster lib0/any-encoder. This method mainly exists for legacy purposes for the v1 encoder.
   *
   * @param {any} embed
   */
  writeJSON (embed) {
    writeFastAny(this.restEncoder, embed)
  }

  /**
   * Property keys are often reused. For example, in y-prosemirror the key `bold` might
   * occur very often. For a 3d application, the key `position` might occur very often.
   *
   * We cache these keys in a Map and refer to them via a unique number.
   *
   * @param {string} key
   */
  writeKey (key) {
    const clock = this.keyMap.size > 0 ? this.keyMap.get(key) : undefined
    if (clock === undefined) {
      /**
       * @todo uncomment to introduce this feature finally
       *
       * Background. The ContentFormat object was always encoded using writeKey, but the decoder used to use readString.
       * Furthermore, I forgot to set the keyclock. So everything was working fine.
       *
       * However, this feature here is basically useless as it is not being used (it actually only consumes extra memory).
       *
       * I don't know yet how to reintroduce this feature..
       *
       * Older clients won't be able to read updates when we reintroduce this feature. So this should probably be done using a flag.
       *
       */
      // this.keyMap.set(key, this.keyClock)
      this.keyClockEncoder.write(this.keyClock++)
      this.stringEncoder.write(key)
    } else {
      this.keyClockEncoder.write(clock)
    }
  }
}

/**
 * Write a left-origin ID from primitive `(client, clock)` without allocating an `ID`
 * wrapper on standard `UpdateEncoderV1`/`UpdateEncoderV2` instances, while honoring
 * custom subclasses that override `writeLeftID`.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} client
 * @param {number} clock
 *
 * @private
 * @function
 */
export const writeLeftIDRaw = (encoder, client, clock) => {
  const fn = encoder.writeLeftID
  if (fn === UpdateEncoderV1.prototype.writeLeftID) {
    const rest = /** @type {UpdateEncoderV1} */ (encoder).restEncoder
    encoding.writeVarUint(rest, client)
    encoding.writeVarUint(rest, clock)
  } else if (fn === UpdateEncoderV2.prototype.writeLeftID) {
    const enc = /** @type {UpdateEncoderV2} */ (encoder)
    enc.clientEncoder.write(client)
    enc.leftClockEncoder.write(clock)
  } else {
    encoder.writeLeftID(createID(client, clock))
  }
}

/**
 * Write a right-origin ID from primitive `(client, clock)` without allocating an `ID`
 * wrapper on standard `UpdateEncoderV1`/`UpdateEncoderV2` instances, while honoring
 * custom subclasses that override `writeRightID`.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} client
 * @param {number} clock
 *
 * @private
 * @function
 */
export const writeRightIDRaw = (encoder, client, clock) => {
  const fn = encoder.writeRightID
  if (fn === UpdateEncoderV1.prototype.writeRightID) {
    const rest = /** @type {UpdateEncoderV1} */ (encoder).restEncoder
    encoding.writeVarUint(rest, client)
    encoding.writeVarUint(rest, clock)
  } else if (fn === UpdateEncoderV2.prototype.writeRightID) {
    const enc = /** @type {UpdateEncoderV2} */ (encoder)
    enc.clientEncoder.write(client)
    enc.rightClockEncoder.write(clock)
  } else {
    encoder.writeRightID(createID(client, clock))
  }
}

/**
 * @typedef {IdSetEncoderV1 | IdSetEncoderV2} IdSetEncoder
 */
/**
 * @typedef {UpdateEncoderV1 | UpdateEncoderV2} UpdateEncoder
 */
