import * as error from 'lib0/error'
import * as encoding from 'lib0/encoding'
import * as env from 'lib0/environment'
import * as number from 'lib0/number'
import * as string from 'lib0/string'
import { createID } from './ID.js'

const hasOwn = Object.prototype.hasOwnProperty

/**
 * Node `Buffer` SIMD UTF-8 fast-path capability check (zero-dep, browser-safe).
 */
const _useNodeBuf = env.isNode &&
  typeof Buffer !== 'undefined' &&
  typeof Buffer.allocUnsafeSlow === 'function' &&
  typeof Buffer.byteLength === 'function' &&
  typeof Buffer.from === 'function' &&
  typeof Buffer.prototype.write === 'function'

const STR_BUF_INIT = 256
const STR_BUF_MAX_SLAB = 1024 * 1024 // 1 MiB cap avoids multi-MB tail slack waste

/**
 * Allocate a fresh slab for `Utf8ByteStream`. Uses `Buffer.allocUnsafeSlow` in Node
 * (guaranteed `byteOffset === 0`, skips zero-fill; unwritten tail slack never escapes
 * because `toUint8Array` copies only `[0..cpos)` into a fresh tight `Uint8Array`).
 *
 * @param {number} size
 * @return {Uint8Array}
 */
const allocStrSlab = size => _useNodeBuf ? Buffer.allocUnsafeSlow(size) : new Uint8Array(size)

/**
 * Dedicated monomorphic growing byte stream for single-pass V2 UTF-8 string encoding.
 * Kept separate from `lib0/encoding.Encoder` so Node `Buffer` slabs never generalize
 * `Encoder.cbuf`'s V8 field type.
 */
class Utf8ByteStream {
  /**
   * @param {number} initCap
   */
  constructor (initCap) {
    this.cpos = 0
    /** @type {Uint8Array} */
    this.cbuf = allocStrSlab(initCap)
    /** @type {Array<Uint8Array>} */
    this.bufs = []
  }
}

/**
 * Ensure `stream.cbuf` has at least `needed` free bytes, rotating slabs if needed.
 *
 * @param {Utf8ByteStream} stream
 * @param {number} needed
 */
const ensureStrBufCap = (stream, needed) => {
  const cbuf = stream.cbuf
  const cpos = stream.cpos
  if (cbuf.length - cpos < needed) {
    if (cpos > 0) {
      stream.bufs.push(new Uint8Array(cbuf.buffer, cbuf.byteOffset, cpos))
      stream.cpos = 0
    }
    const grown = cbuf.length < STR_BUF_MAX_SLAB ? cbuf.length * 2 : STR_BUF_MAX_SLAB
    stream.cbuf = allocStrSlab(grown > needed ? grown : needed)
  }
}

/**
 * Pure-JS single-pass RFC 3629 / WHATWG `TextEncoder`-parity UTF-8 encoder for `str[startIdx..len)`
 * into `cbuf[p..]`, encoding lone high/low surrogates as `U+FFFD` (`0xEF 0xBF 0xBD`). Caller must
 * guarantee at least `(len - startIdx) * 3` writable bytes starting at `p`.
 *
 * @param {Uint8Array} cbuf
 * @param {number} p
 * @param {string} str
 * @param {number} startIdx
 * @param {number} len
 * @return {number} New byte position after encoding `str[startIdx..len)`
 */
const writeUtf8Inline = (cbuf, p, str, startIdx, len) => {
  for (let i = startIdx; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      cbuf[p++] = c
    } else if (c < 0x800) {
      cbuf[p++] = 0xc0 | (c >>> 6)
      cbuf[p++] = 0x80 | (c & 0x3f)
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const c2 = str.charCodeAt(i + 1)
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
          cbuf[p++] = 0xf0 | (cp >>> 18)
          cbuf[p++] = 0x80 | ((cp >>> 12) & 0x3f)
          cbuf[p++] = 0x80 | ((cp >>> 6) & 0x3f)
          cbuf[p++] = 0x80 | (cp & 0x3f)
          i++
          continue
        }
      }
      cbuf[p++] = 0xef
      cbuf[p++] = 0xbf
      cbuf[p++] = 0xbd
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      cbuf[p++] = 0xef
      cbuf[p++] = 0xbf
      cbuf[p++] = 0xbd
    } else {
      cbuf[p++] = 0xe0 | (c >>> 12)
      cbuf[p++] = 0x80 | ((c >>> 6) & 0x3f)
      cbuf[p++] = 0x80 | (c & 0x3f)
    }
  }
  return p
}

/**
 * Encode `str` as UTF-8 bytes directly into `stream` in a single pass. Encoding each entry
 * individually automatically prevents cross-entry surrogate fusion (`1A-P1-3`), matching
 * `sanitizeBoundarySurrogates` + concatenated UTF-8 bit-for-bit.
 *
 * @param {Utf8ByteStream} stream
 * @param {string} str
 */
const writeUtf8String = (stream, str) => {
  const len = str.length
  if (len === 0) return
  if (len <= 64) {
    ensureStrBufCap(stream, len * 3)
    const cbuf = stream.cbuf
    const start = stream.cpos
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i)
      if (c >= 0x80) {
        stream.cpos = writeUtf8Inline(cbuf, start + i, str, i, len)
        return
      }
      cbuf[start + i] = c
    }
    stream.cpos = start + len
    return
  }
  if (_useNodeBuf) {
    const needed = len <= 16384 ? len * 3 : Buffer.byteLength(str, 'utf8')
    ensureStrBufCap(stream, needed)
    stream.cpos += /** @type {Buffer} */ (stream.cbuf).write(str, stream.cpos, 'utf8')
    return
  }
  if (string.utf8TextEncoder && typeof string.utf8TextEncoder.encodeInto === 'function') {
    if (len <= 16384) {
      ensureStrBufCap(stream, len * 3)
      stream.cpos += string.utf8TextEncoder.encodeInto(str, stream.cbuf.subarray(stream.cpos)).written || 0
    } else {
      const encoded = string.utf8TextEncoder.encode(str)
      if (stream.cpos > 0) {
        stream.bufs.push(new Uint8Array(stream.cbuf.buffer, stream.cbuf.byteOffset, stream.cpos))
        stream.cbuf = allocStrSlab(STR_BUF_INIT)
        stream.cpos = 0
      }
      stream.bufs.push(encoded)
    }
    return
  }
  const needed = len <= 16384 ? len * 3 : utf8ByteLengthNative(str)
  ensureStrBufCap(stream, needed)
  stream.cpos = writeUtf8Inline(stream.cbuf, stream.cpos, str, 0, len)
}

/**
 * Copy all encoded UTF-8 bytes from `stream` into `out` at `pos`.
 *
 * @param {Uint8Array} out
 * @param {number} pos
 * @param {Utf8ByteStream} stream
 * @return {number}
 */
const copyUtf8StreamToBuf = (out, pos, stream) => {
  const bufs = stream.bufs
  for (let i = 0; i < bufs.length; i++) {
    const b = bufs[i]
    out.set(b, pos)
    pos += b.length
  }
  const cpos = stream.cpos
  if (cpos > 0) {
    const cbuf = stream.cbuf
    if (cpos === cbuf.length) {
      out.set(cbuf, pos)
    } else if (cpos <= 16) {
      for (let i = 0; i < cpos; i++) {
        out[pos + i] = cbuf[i]
      }
    } else {
      out.set(cbuf.subarray(0, cpos), pos)
    }
    pos += cpos
  }
  return pos
}

/**
 * Copy pre-validated UTF-8 bytes directly from `srcArr[srcPos .. srcPos + byteLen)` into
 * `stream` with zero UTF-16 decode/encode roundtrip.
 *
 * @param {Utf8ByteStream} stream
 * @param {Uint8Array} srcArr
 * @param {number} srcPos
 * @param {number} byteLen
 *
 * @private
 */
export const writeRawUtf8Bytes = (stream, srcArr, srcPos, byteLen) => {
  if (byteLen === 0) return
  ensureStrBufCap(stream, byteLen)
  const cbuf = stream.cbuf
  const cpos = stream.cpos
  if (byteLen <= 64) {
    for (let i = 0; i < byteLen; i++) {
      cbuf[cpos + i] = srcArr[srcPos + i]
    }
  } else {
    cbuf.set(srcArr.subarray(srcPos, srcPos + byteLen), cpos)
  }
  stream.cpos = cpos + byteLen
}

/**
 * Write a single byte directly into `enc` without `lib0/encoding.write` call overhead.
 *
 * @param {encoding.Encoder} enc
 * @param {number} b
 *
 * @private
 */
export const writeByteFast = (enc, b) => {
  let cbuf = enc.cbuf
  let cpos = enc.cpos
  if (cpos === cbuf.length) {
    enc.bufs.push(cbuf)
    cbuf = new Uint8Array(cbuf.length * 2)
    enc.cbuf = cbuf
    cpos = 0
  }
  cbuf[cpos] = b
  enc.cpos = cpos + 1
}

/**
 * Cold multi-byte `writeVarUint` path (`num > 0x3fff`), kept out-of-line so `writeVarUintFast`
 * stays small enough for V8 TurboFan inlining into hot RLE/struct loops.
 *
 * @param {encoding.Encoder} enc
 * @param {number} num
 */
const writeVarUintSlow = (enc, num) => {
  if (num > 0x1fffffffffffff) {
    encoding.writeVarUint(enc, num)
    return
  }
  if (enc.cbuf.length - enc.cpos < 8) {
    encoding.verifyLen(enc, 8)
  }
  const cbuf = enc.cbuf
  let cpos = enc.cpos
  while (num > 0x7f) {
    cbuf[cpos++] = 0x80 | (num & 0x7f)
    num = Math.floor(num / 128)
  }
  cbuf[cpos++] = num & 0x7f
  enc.cpos = cpos
}

/**
 * Fast inlined `writeVarUint` for non-negative integers up to `Number.MAX_SAFE_INTEGER`.
 *
 * @param {encoding.Encoder} enc
 * @param {number} num
 */
export const writeVarUintFast = (enc, num) => {
  const cbuf = enc.cbuf
  const cpos = enc.cpos
  if (num <= 0x7f) {
    if (cpos < cbuf.length) {
      cbuf[cpos] = num
      enc.cpos = cpos + 1
      return
    }
    encoding.verifyLen(enc, 1)
    enc.cbuf[enc.cpos++] = num
    return
  }
  if (num <= 0x3fff) {
    if (cbuf.length - cpos < 2) {
      encoding.verifyLen(enc, 2)
      const b = enc.cbuf
      const p = enc.cpos
      b[p] = 0x80 | (num & 0x7f)
      b[p + 1] = num >>> 7
      enc.cpos = p + 2
      return
    }
    cbuf[cpos] = 0x80 | (num & 0x7f)
    cbuf[cpos + 1] = num >>> 7
    enc.cpos = cpos + 2
    return
  }
  writeVarUintSlow(enc, num)
}

/**
 * Cold multi-byte `writeSignedVarInt` path (`absNum > 0x1fff`), kept out-of-line so
 * `writeSignedVarIntFast` inlines cleanly into `writeUintOptRleFast` / `writeIntDiffOptRleFast`.
 *
 * @param {encoding.Encoder} enc
 * @param {number} absNum
 * @param {boolean} isNeg
 */
const writeSignedVarIntSlow = (enc, absNum, isNeg) => {
  if (absNum > 0x1fffffffffffff) {
    encoding.writeVarInt(enc, isNeg ? -absNum : absNum)
    return
  }
  if (enc.cbuf.length - enc.cpos < 9) {
    encoding.verifyLen(enc, 9)
  }
  const cbuf = enc.cbuf
  let cpos = enc.cpos
  cbuf[cpos++] = 0x80 | (isNeg ? 0x40 : 0) | (absNum & 0x3f)
  if (absNum <= 0x7fffffff) {
    let rem = absNum >>> 6
    while (rem > 0x7f) {
      cbuf[cpos++] = 0x80 | (rem & 0x7f)
      rem >>>= 7
    }
    cbuf[cpos++] = rem
  } else {
    let rem = Math.floor(absNum / 64)
    while (rem > 0x7f) {
      cbuf[cpos++] = 0x80 | (rem & 0x7f)
      rem = Math.floor(rem / 128)
    }
    cbuf[cpos++] = rem & 0x7f
  }
  enc.cpos = cpos
}

/**
 * Fast inlined `writeVarInt` taking non-negative magnitude `absNum` and explicit sign flag
 * `isNeg` (preserving exact `-0` `[0x40]` wire encoding without JS `-0` Double boxing).
 *
 * @param {encoding.Encoder} enc
 * @param {number} absNum
 * @param {boolean} isNeg
 */
export const writeSignedVarIntFast = (enc, absNum, isNeg) => {
  const cbuf = enc.cbuf
  const cpos = enc.cpos
  if (absNum <= 0x3f) {
    if (cpos < cbuf.length) {
      cbuf[cpos] = (isNeg ? 0x40 : 0) | absNum
      enc.cpos = cpos + 1
      return
    }
    encoding.verifyLen(enc, 1)
    enc.cbuf[enc.cpos++] = (isNeg ? 0x40 : 0) | absNum
    return
  }
  if (absNum <= 0x1fff) {
    if (cbuf.length - cpos < 2) {
      encoding.verifyLen(enc, 2)
      const b = enc.cbuf
      const p = enc.cpos
      b[p] = 0x80 | (isNeg ? 0x40 : 0) | (absNum & 0x3f)
      b[p + 1] = absNum >>> 6
      enc.cpos = p + 2
      return
    }
    cbuf[cpos] = 0x80 | (isNeg ? 0x40 : 0) | (absNum & 0x3f)
    cbuf[cpos + 1] = absNum >>> 6
    enc.cpos = cpos + 2
    return
  }
  writeSignedVarIntSlow(enc, absNum, isNeg)
}

/**
 * Fast inlined `UintOptRleEncoder#write` (bit-exact with `lib0/encoding`, including `-0`
 * sign byte `0x40` when `s === 0 && count > 1`).
 *
 * @param {encoding.UintOptRleEncoder} enc
 * @param {number} v
 */
export const writeUintOptRleFast = (enc, v) => {
  if (enc.s === v) {
    enc.count++
  } else {
    const count = enc.count
    if (count > 0) {
      const out = enc.encoder
      if (count === 1) {
        writeSignedVarIntFast(out, enc.s, false)
      } else {
        writeSignedVarIntFast(out, enc.s, true)
        writeVarUintFast(out, count - 2)
      }
    }
    enc.count = 1
    enc.s = v
  }
}

/**
 * Fast inlined `IntDiffOptRleEncoder#write` (bit-exact with `lib0/encoding`, preserving
 * `encodedDiff = diff * 2 + (count === 1 ? 0 : 1)` across negative diffs and `> 2^31` diffs).
 *
 * @param {encoding.IntDiffOptRleEncoder} enc
 * @param {number} v
 */
export const writeIntDiffOptRleFast = (enc, v) => {
  const diff = v - enc.s
  if (enc.diff === diff) {
    enc.s = v
    enc.count++
  } else {
    const count = enc.count
    if (count > 0) {
      const out = enc.encoder
      const encodedDiff = enc.diff * 2 + (count === 1 ? 0 : 1)
      if (encodedDiff < 0) {
        writeSignedVarIntFast(out, -encodedDiff, true)
      } else {
        writeSignedVarIntFast(out, encodedDiff, false)
      }
      if (count > 1) {
        writeVarUintFast(out, count - 2)
      }
    }
    enc.count = 1
    enc.diff = diff
    enc.s = v
  }
}

/**
 * Fast inlined `RleEncoder(encoding.writeUint8)#write` (eliminates indirect `this.w` call).
 *
 * @param {encoding.RleEncoder<number>} enc
 * @param {number} v
 */
export const writeRleUint8Fast = (enc, v) => {
  if (enc.s === v) {
    enc.count++
  } else {
    const count = enc.count
    if (count > 0) {
      writeVarUintFast(enc, count - 1)
    }
    enc.count = 1
    let cbuf = enc.cbuf
    let cpos = enc.cpos
    if (cpos === cbuf.length) {
      enc.bufs.push(cbuf)
      cbuf = new Uint8Array(cbuf.length * 2)
      enc.cbuf = cbuf
      cpos = 0
    }
    cbuf[cpos] = v
    enc.cpos = cpos + 1
    enc.s = v
  }
}

/**
 * Reusable recursion-safe key stack for `writeFastAny` object encoding (avoids per-object
 * `Object.keys()` Array allocations while snapshotting keys before reading values for exact
 * `Object.keys` + mutating-getter parity).
 *
 * @type {Array<string>}
 */
let _anyObjKeyStack = []

/**
 * Encode a non-ASCII (or `> 16383`-char) length-prefixed UTF-8 string into `encoder`,
 * avoiding `lib0`'s byte-by-byte `_strBuffer` copy loop (`<= 42` chars: 1-pass inline UTF-8
 * with backfilled 1B varUint length; `> 42` chars: Node `Buffer` SIMD or Browser `encodeUtf8`).
 *
 * @param {encoding.Encoder} encoder
 * @param {string} str
 */
const writeFastVarStringUtf8 = (encoder, str) => {
  const len = str.length
  if (len <= 42) {
    encoding.verifyLen(encoder, 1 + len * 3)
    const startPos = encoder.cpos
    const cbuf = encoder.cbuf
    const endPos = writeUtf8Inline(cbuf, startPos + 1, str, 0, len)
    cbuf[startPos] = endPos - startPos - 1
    encoder.cpos = endPos
    return
  }
  if (_useNodeBuf) {
    const byteLen = Buffer.byteLength(str, 'utf8')
    const headerLen = varUintByteLen(byteLen)
    encoding.verifyLen(encoder, headerLen + byteLen)
    const p = writeVarUintToBuf(encoder.cbuf, encoder.cpos, byteLen)
    Buffer.from(encoder.cbuf.buffer, encoder.cbuf.byteOffset + p, byteLen).write(str, 0, 'utf8')
    encoder.cpos = p + byteLen
    return
  }
  const encoded = string.encodeUtf8(str)
  writeVarUintFast(encoder, encoded.byteLength)
  encoding.writeUint8Array(encoder, encoded)
}

/**
 * Write a length-prefixed UTF-8 string with a zero-allocation ASCII fast path (`<= 16383` chars)
 * and fast non-ASCII UTF-8 encoding (`<= 42` chars inline, `> 42` chars Node `Buffer` SIMD /
 * Browser `encodeUtf8`), eliminating `lib0`'s byte-by-byte `_strBuffer` copy loop.
 *
 * @param {encoding.Encoder} encoder
 * @param {string} str
 */
export const writeFastVarString = (encoder, str) => {
  const len = str.length
  if (len === 0) {
    writeByteFast(encoder, 0)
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
        writeFastVarStringUtf8(encoder, str)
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
        writeFastVarStringUtf8(encoder, str)
        return
      }
      cbuf[base + i] = c
    }
    encoder.cpos = base + len
    return
  }
  writeFastVarStringUtf8(encoder, str)
}

/**
 * Encode a V1 JSON value (`ContentFormat` / `ContentEmbed`) with zero-allocation fast paths for
 * `null`, `true`, `false`, integers `0..99`, and short unescaped printable ASCII strings (`<= 125`),
 * delegating all other values to `JSON.stringify` + `writeFastVarString` for 100% byte parity.
 *
 * @param {encoding.Encoder} encoder
 * @param {any} embed
 */
export const writeFastJSONV1 = (encoder, embed) => {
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
 * Byte-for-byte mirror of `lib0/encoding.writeAny` using `writeFastVarString`, `writeVarUintFast`,
 * `writeSignedVarIntFast`, and the reusable `_anyObjKeyStack` to eliminate `TextEncoder.encodeInto`
 * and `Object.keys()` allocations on hot string/object payloads while delegating float32/float64/bigint
 * directly to `encoding.writeAny`.
 *
 * @param {encoding.Encoder} encoder
 * @param {any} data
 */
export const writeFastAny = (encoder, data) => {
  switch (typeof data) {
    case 'string':
      writeByteFast(encoder, 119)
      writeFastVarString(encoder, data)
      break
    case 'number':
      if (number.isInteger(data) && data >= -2147483647 && data <= 2147483647) {
        writeByteFast(encoder, 125)
        if (data < 0) {
          writeSignedVarIntFast(encoder, -data, true)
        } else if (data > 0) {
          writeSignedVarIntFast(encoder, data, false)
        } else {
          writeSignedVarIntFast(encoder, 0, 1 / data < 0)
        }
      } else {
        encoding.writeAny(encoder, data)
      }
      break
    case 'bigint':
      encoding.writeAny(encoder, data)
      break
    case 'object':
      if (data === null) {
        writeByteFast(encoder, 126)
      } else if (Array.isArray(data)) {
        writeByteFast(encoder, 117)
        writeVarUintFast(encoder, data.length)
        for (let i = 0; i < data.length; i++) {
          writeFastAny(encoder, data[i])
        }
      } else if (data instanceof Uint8Array) {
        writeByteFast(encoder, 116)
        writeVarUintFast(encoder, data.byteLength)
        encoding.writeUint8Array(encoder, data)
      } else {
        writeByteFast(encoder, 118)
        const base = _anyObjKeyStack.length
        try {
          for (const key in data) {
            if (hasOwn.call(data, key)) {
              _anyObjKeyStack.push(key)
            }
          }
          const len = _anyObjKeyStack.length - base
          writeVarUintFast(encoder, len)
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
      writeByteFast(encoder, data ? 120 : 121)
      break
    default:
      writeByteFast(encoder, 127)
  }
}

/**
 * Compute the varUint encoded byte length for a non-negative integer `num`.
 *
 * @param {number} num
 * @return {number}
 */
const varUintByteLen = num => {
  if (num <= 0x7f) return 1
  if (num <= 0x3fff) return 2
  if (num <= 0x1fffff) return 3
  if (num <= 0xfffffff) return 4
  let n = 1
  while (num > 0x7f) {
    n++
    num = Math.floor(num / 128)
  }
  return n
}

/**
 * Write a varUint directly into `out` at `pos` and return the new position.
 *
 * @param {Uint8Array} out
 * @param {number} pos
 * @param {number} num
 * @return {number}
 */
const writeVarUintToBuf = (out, pos, num) => {
  while (num > 0x7f) {
    out[pos++] = 0x80 | (num & 0x7f)
    num = Math.floor(num / 128)
  }
  out[pos++] = num & 0x7f
  return pos
}

/**
 * Flush `UintOptRleEncoder` in place (mirrors `lib0/encoding` `flushUintOptRleEncoder`,
 * preserving `-0` sign encoding when `s === 0 && count > 1`).
 *
 * @param {encoding.UintOptRleEncoder} enc
 */
export const flushUintOptRle = enc => {
  const count = enc.count
  if (count > 0) {
    const out = enc.encoder
    if (count === 1) {
      writeSignedVarIntFast(out, enc.s, false)
    } else {
      writeSignedVarIntFast(out, enc.s, true)
      writeVarUintFast(out, count - 2)
    }
  }
}

/**
 * Flush `IntDiffOptRleEncoder` in place (mirrors `lib0/encoding` `flushIntDiffOptRleEncoder`).
 *
 * @param {encoding.IntDiffOptRleEncoder} enc
 */
export const flushIntDiffOptRle = enc => {
  const count = enc.count
  if (count > 0) {
    const out = enc.encoder
    const encodedDiff = enc.diff * 2 + (count === 1 ? 0 : 1)
    if (encodedDiff < 0) {
      writeSignedVarIntFast(out, -encodedDiff, true)
    } else {
      writeSignedVarIntFast(out, encodedDiff, false)
    }
    if (count > 1) {
      writeVarUintFast(out, count - 2)
    }
  }
}

/**
 * Copy all encoded bytes from `enc` (`bufs` + `cbuf[0..cpos]`) into `out` at `pos`.
 *
 * @param {Uint8Array} out
 * @param {number} pos
 * @param {encoding.Encoder} enc
 * @return {number}
 */
const copyEncoderToBuf = (out, pos, enc) => {
  const bufs = enc.bufs
  for (let i = 0; i < bufs.length; i++) {
    const b = bufs[i]
    out.set(b, pos)
    pos += b.length
  }
  const cpos = enc.cpos
  if (cpos > 0) {
    const cbuf = enc.cbuf
    if (cpos === cbuf.length) {
      out.set(cbuf, pos)
    } else if (cpos <= 16) {
      for (let i = 0; i < cpos; i++) {
        out[pos + i] = cbuf[i]
      }
    } else {
      out.set(cbuf.subarray(0, cpos), pos)
    }
    pos += cpos
  }
  return pos
}

/**
 * Write a varUint-length-prefixed `Encoder` directly into `out` at `pos`.
 *
 * @param {Uint8Array} out
 * @param {number} pos
 * @param {encoding.Encoder} enc
 * @param {number} len
 * @return {number}
 */
const writeVarEncoderToBuf = (out, pos, enc, len) => {
  pos = writeVarUintToBuf(out, pos, len)
  return len > 0 ? copyEncoderToBuf(out, pos, enc) : pos
}

/**
 * Compute exact WHATWG `TextEncoder` UTF-8 byte length of a JS string (lone surrogates -> U+FFFD = 3 bytes).
 *
 * @param {string} str
 * @return {number}
 */
const utf8ByteLengthNative = str => {
  let byteLen = 0
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      byteLen += 1
    } else if (c < 0x800) {
      byteLen += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const c2 = str.charCodeAt(i + 1)
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        byteLen += 4
        i++
      } else {
        byteLen += 3
      }
    } else {
      byteLen += 3
    }
  }
  return byteLen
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

/**
 * Sanitize boundary lone surrogates on a string entry before concatenating into V2's
 * shared `StringEncoder` buffer, preventing a trailing high surrogate (`0xD800..0xDBFF`)
 * from fusing with the next entry's leading low surrogate (`0xDC00..0xDFFF`) into a
 * spurious 4-byte UTF-8 surrogate pair.
 *
 * @param {string} s
 * @return {string}
 */
const sanitizeBoundarySurrogates = s => {
  const len = s.length
  if (len === 0) return s
  const c0 = s.charCodeAt(0)
  const cLast = s.charCodeAt(len - 1)
  const badStart = c0 >= 0xDC00 && c0 <= 0xDFFF
  const badEnd = cLast >= 0xD800 && cLast <= 0xDBFF
  if (!badStart && !badEnd) return s
  if (len === 1) return '\uFFFD'
  if (badStart && badEnd) return '\uFFFD' + s.slice(1, len - 1) + '\uFFFD'
  return badStart ? '\uFFFD' + s.slice(1) : s.slice(0, len - 1) + '\uFFFD'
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
    /**
     * Internal direct single-pass UTF-8 byte stream (enabled only by `createFastUpdateEncoderV2`,
     * never on public `new UpdateEncoderV2()` so `encoder.stringEncoder` stays 100% observable).
     * Initialized unconditionally to preserve a single V8 hidden class.
     *
     * @type {Utf8ByteStream | null}
     */
    this._strBytes = null
  }

  toUint8Array () {
    const keyClockEnc = this.keyClockEncoder
    const clientEnc = this.clientEncoder
    const leftClockEnc = this.leftClockEncoder
    const rightClockEnc = this.rightClockEncoder
    const infoEnc = this.infoEncoder
    const strEnc = this.stringEncoder
    const parentInfoEnc = this.parentInfoEncoder
    const typeRefEnc = this.typeRefEncoder
    const lenEnc = this.lenEncoder
    const restEnc = this.restEncoder
    const strBytes = this._strBytes

    // Fast single-buffer assembly for standard lib0 sub-encoders (eliminates 10 intermediate
    // sub-encoder Uint8Arrays, StringEncoder temp encoder + sarr.join('') when `_strBytes` is
    // enabled or ASCII, and outer doubling Encoder copies -> single exact-sized allocation & 1x copy).
    if (
      keyClockEnc.constructor === encoding.IntDiffOptRleEncoder &&
      clientEnc.constructor === encoding.UintOptRleEncoder &&
      leftClockEnc.constructor === encoding.IntDiffOptRleEncoder &&
      rightClockEnc.constructor === encoding.IntDiffOptRleEncoder &&
      infoEnc.constructor === encoding.RleEncoder &&
      strEnc.constructor === encoding.StringEncoder &&
      strEnc.lensE.constructor === encoding.UintOptRleEncoder &&
      parentInfoEnc.constructor === encoding.RleEncoder &&
      typeRefEnc.constructor === encoding.UintOptRleEncoder &&
      lenEnc.constructor === encoding.UintOptRleEncoder &&
      restEnc.constructor === encoding.Encoder &&
      keyClockEnc.toUint8Array === encoding.IntDiffOptRleEncoder.prototype.toUint8Array &&
      clientEnc.toUint8Array === encoding.UintOptRleEncoder.prototype.toUint8Array &&
      leftClockEnc.toUint8Array === encoding.IntDiffOptRleEncoder.prototype.toUint8Array &&
      rightClockEnc.toUint8Array === encoding.IntDiffOptRleEncoder.prototype.toUint8Array &&
      strEnc.toUint8Array === encoding.StringEncoder.prototype.toUint8Array &&
      strEnc.lensE.toUint8Array === encoding.UintOptRleEncoder.prototype.toUint8Array &&
      typeRefEnc.toUint8Array === encoding.UintOptRleEncoder.prototype.toUint8Array &&
      lenEnc.toUint8Array === encoding.UintOptRleEncoder.prototype.toUint8Array
    ) {
      flushIntDiffOptRle(keyClockEnc)
      flushUintOptRle(clientEnc)
      flushIntDiffOptRle(leftClockEnc)
      flushIntDiffOptRle(rightClockEnc)
      flushUintOptRle(typeRefEnc)
      flushUintOptRle(lenEnc)
      flushUintOptRle(strEnc.lensE)

      const keyClockLen = encoding.length(keyClockEnc.encoder)
      const clientLen = encoding.length(clientEnc.encoder)
      const leftClockLen = encoding.length(leftClockEnc.encoder)
      const rightClockLen = encoding.length(rightClockEnc.encoder)
      const infoLen = encoding.length(infoEnc)
      const parentInfoLen = encoding.length(parentInfoEnc)
      const typeRefLen = encoding.length(typeRefEnc.encoder)
      const lenLen = encoding.length(lenEnc.encoder)
      const restLen = encoding.length(restEnc)
      const strLensLen = encoding.length(strEnc.lensE.encoder)

      let isAscii = true
      let useNodePublicStr = false
      let strByteLen = 0
      /** @type {string | null} */
      let joinedStr = null
      /** @type {Uint8Array | null} */
      let encodedNonAscii = null
      /** @type {Array<string>} */
      const sarr = strEnc.sarr
      if (strBytes !== null) {
        const sbufs = strBytes.bufs
        for (let i = 0; i < sbufs.length; i++) {
          strByteLen += sbufs[i].length
        }
        strByteLen += strBytes.cpos
      } else {
        if (strEnc.s.length > 0) {
          sarr.push(strEnc.s)
          strEnc.s = ''
        }
        if (sarr.length > 0) {
          if (_useNodeBuf) {
            // Short single-chunk ASCII shortcut avoids JS->C++ Buffer call overhead
            if (sarr.length === 1 && sarr[0].length <= 64) {
              const s0 = sarr[0]
              const slen = s0.length
              strByteLen = slen
              for (let j = 0; j < slen; j++) {
                if (s0.charCodeAt(j) >= 0x80) {
                  isAscii = false
                  break
                }
              }
              if (!isAscii) {
                joinedStr = s0
                strByteLen = Buffer.byteLength(s0, 'utf8')
                useNodePublicStr = true
              }
            } else {
              isAscii = false
              joinedStr = sarr.length === 1 ? sarr[0] : sarr.join('')
              strByteLen = Buffer.byteLength(joinedStr, 'utf8')
              useNodePublicStr = true
            }
          } else {
            for (let i = 0; i < sarr.length; i++) {
              const chunk = sarr[i]
              const clen = chunk.length
              strByteLen += clen
              for (let j = 0; j < clen; j++) {
                if (chunk.charCodeAt(j) >= 0x80) {
                  isAscii = false
                  break
                }
              }
              if (!isAscii) break
            }
            if (!isAscii) {
              joinedStr = sarr.length === 1 ? sarr[0] : sarr.join('')
              if (string.utf8TextEncoder && /** @type {any} */ (string.utf8TextEncoder).encodeInto) {
                strByteLen = utf8ByteLengthNative(joinedStr)
              } else {
                encodedNonAscii = string.encodeUtf8(joinedStr)
                strByteLen = encodedNonAscii.length
              }
            }
          }
        }
      }

      const strSubLen = varUintByteLen(strByteLen) + strByteLen + strLensLen
      const totalLen = (
        1 + // feature flag 0
        varUintByteLen(keyClockLen) + keyClockLen +
        varUintByteLen(clientLen) + clientLen +
        varUintByteLen(leftClockLen) + leftClockLen +
        varUintByteLen(rightClockLen) + rightClockLen +
        varUintByteLen(infoLen) + infoLen +
        varUintByteLen(strSubLen) + strSubLen +
        varUintByteLen(parentInfoLen) + parentInfoLen +
        varUintByteLen(typeRefLen) + typeRefLen +
        varUintByteLen(lenLen) + lenLen +
        restLen
      )

      const out = new Uint8Array(totalLen)
      let pos = 0
      out[pos++] = 0 // feature flag 0
      pos = writeVarEncoderToBuf(out, pos, keyClockEnc.encoder, keyClockLen)
      pos = writeVarEncoderToBuf(out, pos, clientEnc.encoder, clientLen)
      pos = writeVarEncoderToBuf(out, pos, leftClockEnc.encoder, leftClockLen)
      pos = writeVarEncoderToBuf(out, pos, rightClockEnc.encoder, rightClockLen)
      pos = writeVarEncoderToBuf(out, pos, infoEnc, infoLen)
      // StringEncoder substream: varUint(strSubLen) + varUint(strByteLen) + utf8 bytes + lensE bytes
      pos = writeVarUintToBuf(out, pos, strSubLen)
      pos = writeVarUintToBuf(out, pos, strByteLen)
      if (strByteLen > 0) {
        if (strBytes !== null) {
          pos = copyUtf8StreamToBuf(out, pos, strBytes)
        } else if (isAscii) {
          for (let i = 0; i < sarr.length; i++) {
            const chunk = sarr[i]
            const clen = chunk.length
            for (let j = 0; j < clen; j++) {
              out[pos++] = chunk.charCodeAt(j)
            }
          }
        } else if (useNodePublicStr) {
          Buffer.from(out.buffer, out.byteOffset + pos, strByteLen).write(/** @type {string} */ (joinedStr), 0, 'utf8')
          pos += strByteLen
        } else if (encodedNonAscii !== null) {
          out.set(encodedNonAscii, pos)
          pos += strByteLen
        } else {
          string.utf8TextEncoder.encodeInto(/** @type {string} */ (joinedStr), out.subarray(pos, pos + strByteLen))
          pos += strByteLen
        }
      }
      if (strLensLen > 0) {
        pos = copyEncoderToBuf(out, pos, strEnc.lensE.encoder)
      }
      pos = writeVarEncoderToBuf(out, pos, parentInfoEnc, parentInfoLen)
      pos = writeVarEncoderToBuf(out, pos, typeRefEnc.encoder, typeRefLen)
      pos = writeVarEncoderToBuf(out, pos, lenEnc.encoder, lenLen)
      if (restLen > 0) {
        copyEncoderToBuf(out, pos, restEnc)
      }
      return out
    }

    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, 0) // this is a feature flag that we might use in the future
    encoding.writeVarUint8Array(encoder, keyClockEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, clientEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, leftClockEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, rightClockEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(infoEnc))
    encoding.writeVarUint8Array(encoder, strEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(parentInfoEnc))
    encoding.writeVarUint8Array(encoder, typeRefEnc.toUint8Array())
    encoding.writeVarUint8Array(encoder, lenEnc.toUint8Array())
    // @note The rest encoder is appended! (note the missing var)
    encoding.writeUint8Array(encoder, encoding.toUint8Array(restEnc))
    return encoding.toUint8Array(encoder)
  }

  /**
   * @param {ID} id
   */
  writeLeftID (id) {
    if (this._strBytes !== null) {
      writeUintOptRleFast(this.clientEncoder, id.client)
      writeIntDiffOptRleFast(this.leftClockEncoder, id.clock)
    } else {
      this.clientEncoder.write(id.client)
      this.leftClockEncoder.write(id.clock)
    }
  }

  /**
   * @param {ID} id
   */
  writeRightID (id) {
    if (this._strBytes !== null) {
      writeUintOptRleFast(this.clientEncoder, id.client)
      writeIntDiffOptRleFast(this.rightClockEncoder, id.clock)
    } else {
      this.clientEncoder.write(id.client)
      this.rightClockEncoder.write(id.clock)
    }
  }

  /**
   * @param {number} client
   */
  writeClient (client) {
    if (this._strBytes !== null) {
      writeUintOptRleFast(this.clientEncoder, client)
    } else {
      this.clientEncoder.write(client)
    }
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeInfo (info) {
    if (this._strBytes !== null) {
      writeRleUint8Fast(this.infoEncoder, info)
    } else {
      this.infoEncoder.write(info)
    }
  }

  /**
   * @param {string} s
   */
  writeString (s) {
    if (this._strBytes !== null) {
      writeUtf8String(this._strBytes, s)
      writeUintOptRleFast(this.stringEncoder.lensE, s.length)
    } else {
      this.stringEncoder.write(sanitizeBoundarySurrogates(s))
    }
  }

  /**
   * @param {boolean} isYKey
   */
  writeParentInfo (isYKey) {
    if (this._strBytes !== null) {
      writeRleUint8Fast(this.parentInfoEncoder, isYKey ? 1 : 0)
    } else {
      this.parentInfoEncoder.write(isYKey ? 1 : 0)
    }
  }

  /**
   * @param {number} info An unsigned 8-bit integer
   */
  writeTypeRef (info) {
    if (this._strBytes !== null) {
      writeUintOptRleFast(this.typeRefEncoder, info)
    } else {
      this.typeRefEncoder.write(info)
    }
  }

  /**
   * Write len of a struct - well suited for Opt RLE encoder.
   *
   * @param {number} len
   */
  writeLen (len) {
    if (this._strBytes !== null) {
      writeUintOptRleFast(this.lenEncoder, len)
    } else {
      this.lenEncoder.write(len)
    }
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
    writeVarUintFast(this.restEncoder, buf.byteLength)
    encoding.writeUint8Array(this.restEncoder, buf)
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
      if (this._strBytes !== null) {
        writeIntDiffOptRleFast(this.keyClockEncoder, this.keyClock++)
        writeUtf8String(this._strBytes, key)
        writeUintOptRleFast(this.stringEncoder.lensE, key.length)
      } else {
        this.keyClockEncoder.write(this.keyClock++)
        this.stringEncoder.write(sanitizeBoundarySurrogates(key))
      }
    } else if (this._strBytes !== null) {
      writeIntDiffOptRleFast(this.keyClockEncoder, clock)
    } else {
      this.keyClockEncoder.write(clock)
    }
  }
}

/**
 * Create an internal fast `UpdateEncoderV2` backed by a single-pass `Utf8ByteStream`
 * (and larger initial sub-encoder slabs when `largeHint` is true). Never exported from
 * `src/index.js` and never returned to user code so public `stringEncoder` observability
 * is 100% preserved.
 *
 * @param {boolean} [largeHint=false]
 * @return {UpdateEncoderV2}
 *
 * @private
 */
export const createFastUpdateEncoderV2 = (largeHint = false) => {
  const enc = new UpdateEncoderV2()
  enc._strBytes = new Utf8ByteStream(largeHint ? 8192 : STR_BUF_INIT)
  if (largeHint) {
    enc.leftClockEncoder.encoder.cbuf = new Uint8Array(2048)
    enc.rightClockEncoder.encoder.cbuf = new Uint8Array(1024)
    enc.infoEncoder.cbuf = new Uint8Array(2048)
    enc.stringEncoder.lensE.encoder.cbuf = new Uint8Array(2048)
    enc.restEncoder.cbuf = new Uint8Array(2048)
  }
  return enc
}

const TX_POOL_MAX_BUF = 16384

/**
 * Reset a `lib0/encoding.Encoder` in place for pooled reuse. Returns `false` if its current
 * backing buffer grew beyond `TX_POOL_MAX_BUF` (caller discards the encoder so large transactions
 * never pin memory).
 *
 * @param {encoding.Encoder} enc
 * @return {boolean}
 */
const resetRawEncoder = enc => {
  if (enc.cbuf.length > TX_POOL_MAX_BUF) {
    return false
  }
  enc.cpos = 0
  enc.bufs.length = 0
  return true
}

/**
 * Reset an internal `UpdateEncoderV1` for small-transaction pooling.
 *
 * @param {UpdateEncoderV1} enc
 * @return {boolean}
 */
const resetUpdateEncoderV1 = enc => resetRawEncoder(enc.restEncoder)

/**
 * Reset an internal fast `UpdateEncoderV2` (`_strBytes !== null`) for small-transaction pooling,
 * verifying every sub-encoder buffer and UTF-8 slab stays within `TX_POOL_MAX_BUF`.
 *
 * @param {UpdateEncoderV2} enc
 * @return {boolean}
 */
const resetFastUpdateEncoderV2 = enc => {
  const strBytes = enc._strBytes
  if (
    strBytes === null ||
    strBytes.cbuf.length > TX_POOL_MAX_BUF ||
    !resetRawEncoder(enc.restEncoder) ||
    !resetRawEncoder(enc.keyClockEncoder.encoder) ||
    !resetRawEncoder(enc.clientEncoder.encoder) ||
    !resetRawEncoder(enc.leftClockEncoder.encoder) ||
    !resetRawEncoder(enc.rightClockEncoder.encoder) ||
    !resetRawEncoder(enc.infoEncoder) ||
    !resetRawEncoder(enc.parentInfoEncoder) ||
    !resetRawEncoder(enc.stringEncoder.lensE.encoder) ||
    !resetRawEncoder(enc.typeRefEncoder.encoder) ||
    !resetRawEncoder(enc.lenEncoder.encoder)
  ) {
    return false
  }
  enc.dsCurrVal = 0
  if (enc.keyMap.size > 0) enc.keyMap.clear()
  enc.keyClock = 0

  enc.keyClockEncoder.s = 0
  enc.keyClockEncoder.count = 0
  enc.keyClockEncoder.diff = 0

  enc.clientEncoder.s = 0
  enc.clientEncoder.count = 0

  enc.leftClockEncoder.s = 0
  enc.leftClockEncoder.count = 0
  enc.leftClockEncoder.diff = 0

  enc.rightClockEncoder.s = 0
  enc.rightClockEncoder.count = 0
  enc.rightClockEncoder.diff = 0

  // `lib0` RleEncoder initializes `s = null` (NOT 0!) so the first written byte (even 0) is emitted
  enc.infoEncoder.s = null
  enc.infoEncoder.count = 0

  enc.parentInfoEncoder.s = null
  enc.parentInfoEncoder.count = 0

  enc.stringEncoder.sarr.length = 0
  enc.stringEncoder.s = ''
  enc.stringEncoder.lensE.s = 0
  enc.stringEncoder.lensE.count = 0

  enc.typeRefEncoder.s = 0
  enc.typeRefEncoder.count = 0

  enc.lenEncoder.s = 0
  enc.lenEncoder.count = 0

  strBytes.cpos = 0
  strBytes.bufs.length = 0
  return true
}

/** @type {UpdateEncoderV1 | null} */
let _txPoolEncV1 = null
/** @type {UpdateEncoderV2 | null} */
let _txPoolEncV2 = null

/**
 * Acquire a re-entrancy-safe 1-slot pooled `UpdateEncoderV1` for internal transaction update
 * emission. Caller MUST pair with `releaseTxUpdateEncoderV1` in a `finally` block strictly BEFORE
 * emitting user events.
 *
 * @return {UpdateEncoderV1}
 * @private
 */
export const acquireTxUpdateEncoderV1 = () => {
  const enc = _txPoolEncV1
  if (enc !== null) {
    _txPoolEncV1 = null
    return enc
  }
  return new UpdateEncoderV1()
}

/**
 * Reset and return a small-transaction `UpdateEncoderV1` to the 1-slot pool (discarding if the
 * buffer grew beyond `TX_POOL_MAX_BUF` or if the pool slot is already occupied).
 *
 * @param {UpdateEncoderV1} enc
 * @private
 */
export const releaseTxUpdateEncoderV1 = enc => {
  if (_txPoolEncV1 === null && resetUpdateEncoderV1(enc)) {
    _txPoolEncV1 = enc
  }
}

/**
 * Acquire a re-entrancy-safe 1-slot pooled fast `UpdateEncoderV2` for internal transaction update
 * emission. Caller MUST pair with `releaseTxUpdateEncoderV2` in a `finally` block strictly BEFORE
 * emitting user events.
 *
 * @return {UpdateEncoderV2}
 * @private
 */
export const acquireTxUpdateEncoderV2 = () => {
  const enc = _txPoolEncV2
  if (enc !== null) {
    _txPoolEncV2 = null
    return enc
  }
  return createFastUpdateEncoderV2(false)
}

/**
 * Reset and return a small-transaction fast `UpdateEncoderV2` to the 1-slot pool (discarding if
 * any sub-buffer grew beyond `TX_POOL_MAX_BUF` or if the pool slot is already occupied).
 *
 * @param {UpdateEncoderV2} enc
 * @private
 */
export const releaseTxUpdateEncoderV2 = enc => {
  if (_txPoolEncV2 === null && resetFastUpdateEncoderV2(enc)) {
    _txPoolEncV2 = enc
  }
}

/**
 * Check whether `encoder` is a stock `UpdateEncoderV1` with unmodified `write*` methods
 * and a stock `lib0/encoding.Encoder` `restEncoder`.
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @return {boolean}
 *
 * @private
 */
export const isStandardUpdateEncoderV1 = encoder => {
  if (!(encoder instanceof UpdateEncoderV1)) return false
  const proto = UpdateEncoderV1.prototype
  return (
    encoder.writeLeftID === proto.writeLeftID &&
    encoder.writeRightID === proto.writeRightID &&
    encoder.writeClient === proto.writeClient &&
    encoder.writeInfo === proto.writeInfo &&
    encoder.writeString === proto.writeString &&
    encoder.writeParentInfo === proto.writeParentInfo &&
    encoder.writeTypeRef === proto.writeTypeRef &&
    encoder.writeLen === proto.writeLen &&
    encoder.writeAny === proto.writeAny &&
    encoder.writeBuf === proto.writeBuf &&
    encoder.writeJSON === proto.writeJSON &&
    encoder.writeKey === proto.writeKey &&
    encoder.restEncoder.constructor === encoding.Encoder
  )
}

/**
 * Check whether `encoder` is a stock `UpdateEncoderV2` with unmodified `write*` methods
 * and stock `lib0` sub-encoders (safe for direct monomorphic V2 struct serialization).
 *
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @return {boolean}
 *
 * @private
 */
export const isStandardUpdateEncoderV2 = encoder => {
  if (!(encoder instanceof UpdateEncoderV2)) return false
  if (encoder._strBytes !== null) return true
  const proto = UpdateEncoderV2.prototype
  const infoEnc = encoder.infoEncoder
  const parentInfoEnc = encoder.parentInfoEncoder
  return (
    encoder.writeLeftID === proto.writeLeftID &&
    encoder.writeRightID === proto.writeRightID &&
    encoder.writeClient === proto.writeClient &&
    encoder.writeInfo === proto.writeInfo &&
    encoder.writeString === proto.writeString &&
    encoder.writeParentInfo === proto.writeParentInfo &&
    encoder.writeTypeRef === proto.writeTypeRef &&
    encoder.writeLen === proto.writeLen &&
    encoder.writeAny === proto.writeAny &&
    encoder.writeBuf === proto.writeBuf &&
    encoder.writeJSON === proto.writeJSON &&
    encoder.writeKey === proto.writeKey &&
    encoder.keyClockEncoder.constructor === encoding.IntDiffOptRleEncoder &&
    encoder.keyClockEncoder.write === encoding.IntDiffOptRleEncoder.prototype.write &&
    encoder.clientEncoder.constructor === encoding.UintOptRleEncoder &&
    encoder.clientEncoder.write === encoding.UintOptRleEncoder.prototype.write &&
    encoder.leftClockEncoder.constructor === encoding.IntDiffOptRleEncoder &&
    encoder.leftClockEncoder.write === encoding.IntDiffOptRleEncoder.prototype.write &&
    encoder.rightClockEncoder.constructor === encoding.IntDiffOptRleEncoder &&
    encoder.rightClockEncoder.write === encoding.IntDiffOptRleEncoder.prototype.write &&
    infoEnc.write === encoding.RleEncoder.prototype.write &&
    infoEnc.w === encoding.writeUint8 &&
    infoEnc.constructor === encoding.RleEncoder &&
    encoder.stringEncoder.constructor === encoding.StringEncoder &&
    encoder.stringEncoder.write === encoding.StringEncoder.prototype.write &&
    encoder.stringEncoder.lensE.constructor === encoding.UintOptRleEncoder &&
    encoder.stringEncoder.lensE.write === encoding.UintOptRleEncoder.prototype.write &&
    parentInfoEnc.write === encoding.RleEncoder.prototype.write &&
    parentInfoEnc.w === encoding.writeUint8 &&
    parentInfoEnc.constructor === encoding.RleEncoder &&
    encoder.typeRefEncoder.constructor === encoding.UintOptRleEncoder &&
    encoder.typeRefEncoder.write === encoding.UintOptRleEncoder.prototype.write &&
    encoder.lenEncoder.constructor === encoding.UintOptRleEncoder &&
    encoder.lenEncoder.write === encoding.UintOptRleEncoder.prototype.write &&
    encoder.restEncoder.constructor === encoding.Encoder
  )
}

/**
 * Write a string directly into V2's string substream using pre-hoisted stream handles.
 *
 * @param {Utf8ByteStream | null} strBytes
 * @param {encoding.StringEncoder} strEnc
 * @param {encoding.UintOptRleEncoder} strLensEnc
 * @param {string} s
 *
 * @private
 */
export const writeV2StringDirect = (strBytes, strEnc, strLensEnc, s) => {
  if (strBytes !== null) {
    writeUtf8String(strBytes, s)
    writeUintOptRleFast(strLensEnc, s.length)
  } else {
    const safe = sanitizeBoundarySurrogates(s)
    strEnc.s += safe
    if (strEnc.s.length > 19) {
      strEnc.sarr.push(strEnc.s)
      strEnc.s = ''
    }
    writeUintOptRleFast(strLensEnc, safe.length)
  }
}

/**
 * Write a substring `str[spos .. spos + len)` directly into V2's string substream without
 * `copyFlatStringSlice` (and without `str.slice()` when `len <= 64` and `strBytes !== null`),
 * encoding any boundary lone surrogates as `U+FFFD` to preserve `1A-P1-3` parity.
 *
 * @param {Utf8ByteStream | null} strBytes
 * @param {encoding.StringEncoder} strEnc
 * @param {encoding.UintOptRleEncoder} strLensEnc
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 *
 * @private
 */
export const writeV2StringSliceDirect = (strBytes, strEnc, strLensEnc, str, spos, len) => {
  if (strBytes !== null) {
    if (len === 0) {
      writeUintOptRleFast(strLensEnc, 0)
      return
    }
    if (len <= 64) {
      ensureStrBufCap(strBytes, len * 3)
      const cbuf = strBytes.cbuf
      const start = strBytes.cpos
      for (let i = 0; i < len; i++) {
        const c = str.charCodeAt(spos + i)
        if (c >= 0x80) {
          strBytes.cpos = writeUtf8Inline(cbuf, start + i, str, spos + i, spos + len)
          writeUintOptRleFast(strLensEnc, len)
          return
        }
        cbuf[start + i] = c
      }
      strBytes.cpos = start + len
      writeUintOptRleFast(strLensEnc, len)
      return
    }
    writeUtf8String(strBytes, str.slice(spos, spos + len))
    writeUintOptRleFast(strLensEnc, len)
  } else {
    writeV2StringDirect(null, strEnc, strLensEnc, str.slice(spos, spos + len))
  }
}

/**
 * Write a key directly into V2's key/string substreams using pre-hoisted stream handles.
 *
 * @param {UpdateEncoderV2} encoder
 * @param {encoding.IntDiffOptRleEncoder} keyClockEnc
 * @param {Utf8ByteStream | null} strBytes
 * @param {encoding.StringEncoder} strEnc
 * @param {encoding.UintOptRleEncoder} strLensEnc
 * @param {string} key
 *
 * @private
 */
export const writeV2KeyDirect = (encoder, keyClockEnc, strBytes, strEnc, strLensEnc, key) => {
  if (encoder.keyMap.size === 0) {
    writeIntDiffOptRleFast(keyClockEnc, encoder.keyClock++)
    writeV2StringDirect(strBytes, strEnc, strLensEnc, key)
    return
  }
  const clock = encoder.keyMap.get(key)
  if (clock === undefined) {
    writeIntDiffOptRleFast(keyClockEnc, encoder.keyClock++)
    writeV2StringDirect(strBytes, strEnc, strLensEnc, key)
  } else {
    writeIntDiffOptRleFast(keyClockEnc, clock)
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
    writeVarUintFast(rest, client)
    writeVarUintFast(rest, clock)
  } else if (fn === UpdateEncoderV2.prototype.writeLeftID) {
    const enc = /** @type {UpdateEncoderV2} */ (encoder)
    if (enc._strBytes !== null) {
      writeUintOptRleFast(enc.clientEncoder, client)
      writeIntDiffOptRleFast(enc.leftClockEncoder, clock)
    } else {
      enc.clientEncoder.write(client)
      enc.leftClockEncoder.write(clock)
    }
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
    writeVarUintFast(rest, client)
    writeVarUintFast(rest, clock)
  } else if (fn === UpdateEncoderV2.prototype.writeRightID) {
    const enc = /** @type {UpdateEncoderV2} */ (encoder)
    if (enc._strBytes !== null) {
      writeUintOptRleFast(enc.clientEncoder, client)
      writeIntDiffOptRleFast(enc.rightClockEncoder, clock)
    } else {
      enc.clientEncoder.write(client)
      enc.rightClockEncoder.write(clock)
    }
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
