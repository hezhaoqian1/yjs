import * as buffer from 'lib0/buffer'
import * as decoding from 'lib0/decoding'
import * as error from 'lib0/error'
import * as math from 'lib0/math'
import * as number from 'lib0/number'
import * as string from 'lib0/string'

import { ID, createID } from './ID.js'

/**
 * Read a varUint in `[0, MAX_SAFE_INTEGER]` with an inline single-byte fast path,
 * rejecting IEEE-754 overflow `NaN` (e.g. 148-byte overlong zero varUints) and out-of-range values.
 *
 * @param {decoding.Decoder} decoder
 * @return {number}
 *
 * @private
 */
export const readSafeVarUint = decoder => {
  const pos = decoder.pos
  const arr = decoder.arr
  if (pos < arr.length) {
    const b0 = arr[pos]
    if (b0 < 128) {
      decoder.pos = pos + 1
      return b0
    }
  }
  const num = decoding.readVarUint(decoder)
  if (!(num >= 0 && num <= number.MAX_SAFE_INTEGER)) {
    throw error.unexpectedCase()
  }
  return num
}

/**
 * Read a signed varInt, rejecting overlong-varInt `NaN` and `±Infinity` while preserving
 * `lib0` `IntDiffOptRleDecoder` parity for shifted diffs (`2 * actualDiff | hasCount`).
 *
 * @param {decoding.Decoder} decoder
 * @return {number}
 *
 * @private
 */
export const readSafeVarInt = decoder => {
  if (decoder.pos >= decoder.arr.length) {
    throw error.create('Unexpected end of array')
  }
  const num = decoding.readVarInt(decoder)
  if (!Number.isFinite(num)) {
    throw error.unexpectedCase()
  }
  return num
}

/**
 * Read a var-length `Uint8Array` view with `NaN`-safe length validation and exact bounds checking.
 *
 * @template {ArrayBufferLike} Buf
 * @param {decoding.Decoder<Buf>} decoder
 * @return {Uint8Array<Buf>}
 *
 * @private
 */
export const readSafeVarUint8Array = decoder => {
  const len = readSafeVarUint(decoder)
  const pos = decoder.pos
  if (len > decoder.arr.length - pos) {
    throw error.create('Unexpected end of array')
  }
  decoder.pos = pos + len
  return new Uint8Array(decoder.arr.buffer, decoder.arr.byteOffset + pos, len)
}

/**
 * Cold refill path for `readUintOptRle` when `dec.count === 0`.
 *
 * @param {decoding.UintOptRleDecoder} dec
 * @return {number}
 */
const readUintOptRleRefill = dec => {
  const arr = dec.arr
  const arrLen = arr.length
  let pos = dec.pos
  if (pos >= arrLen) {
    throw error.create('Unexpected end of array')
  }
  let r = arr[pos++]
  const isNeg = (r & 64) !== 0
  let val = r & 63
  if ((r & 128) !== 0) {
    let mult = 64
    let done = false
    while (pos < arrLen) {
      r = arr[pos++]
      val += (r & 127) * mult
      mult *= 128
      if (r < 128) {
        done = true
        break
      }
      if (val > number.MAX_SAFE_INTEGER) {
        dec.pos = pos
        throw error.create('Integer out of Range')
      }
    }
    if (!done) {
      dec.pos = pos
      throw error.create('Unexpected end of array')
    }
  }
  dec.pos = pos
  if (!(val >= 0 && val <= number.MAX_SAFE_INTEGER)) {
    throw error.unexpectedCase()
  }
  dec.s = val
  if (isNeg) {
    if (pos < arrLen) {
      const b0 = arr[pos]
      if (b0 < 128) {
        dec.pos = pos + 1
        dec.count = b0 + 1
      } else {
        dec.count = readSafeVarUint(dec) + 1
      }
    } else {
      throw error.create('Unexpected end of array')
    }
  } else {
    dec.count = 0
  }
  return val
}

/**
 * Inlined `UintOptRleDecoder.read()` with split cold refill so RLE run hits inline to ~3 ops.
 * Validates `0 <= val <= MAX_SAFE_INTEGER` once per run on refill (value is constant across hits).
 *
 * @param {decoding.UintOptRleDecoder} dec
 * @return {number}
 *
 * @private
 */
export const readUintOptRle = dec => {
  if (dec.count > 0) {
    dec.count--
    return dec.s
  }
  return readUintOptRleRefill(dec)
}

/**
 * Cold refill path for `readIntDiffOptRle` when `dec.count === 0`, with fast 1/2/3-byte
 * signed varInt decoding (covers all `|diff| <= 1,048,575` without `lib0/decoding.readVarInt`).
 *
 * @param {decoding.IntDiffOptRleDecoder} dec
 * @return {number}
 */
const readIntDiffOptRleRefill = dec => {
  const arr = dec.arr
  const arrLen = arr.length
  const pos = dec.pos
  if (pos >= arrLen) {
    throw error.create('Unexpected end of array')
  }
  const b0 = arr[pos]
  let diff
  if (b0 < 128) {
    dec.pos = pos + 1
    diff = (b0 & 64) !== 0 ? -(b0 & 63) : (b0 & 63)
    dec.diff = diff >> 1
  } else if (pos + 1 < arrLen && arr[pos + 1] < 128) {
    const mag = (b0 & 63) | (arr[pos + 1] << 6)
    dec.pos = pos + 2
    diff = (b0 & 64) !== 0 ? -mag : mag
    dec.diff = diff >> 1
  } else if (pos + 2 < arrLen && arr[pos + 2] < 128) {
    const mag = (b0 & 63) | ((arr[pos + 1] & 127) << 6) | (arr[pos + 2] << 13)
    dec.pos = pos + 3
    diff = (b0 & 64) !== 0 ? -mag : mag
    dec.diff = diff >> 1
  } else {
    diff = readSafeVarInt(dec)
    dec.diff = (diff >= -2147483648 && diff <= 2147483647) ? (diff >> 1) : math.floor(diff / 2)
  }
  if ((diff & 1) !== 0) {
    const p2 = dec.pos
    if (p2 < arrLen) {
      const c0 = arr[p2]
      if (c0 < 128) {
        dec.pos = p2 + 1
        dec.count = c0 + 1
      } else {
        dec.count = readSafeVarUint(dec) + 1
      }
    } else {
      throw error.create('Unexpected end of array')
    }
  } else {
    dec.count = 0
  }
  const val = dec.s + dec.diff
  dec.s = val
  if (!(val >= 0 && val <= number.MAX_SAFE_INTEGER)) {
    throw error.unexpectedCase()
  }
  return val
}

/**
 * Inlined `IntDiffOptRleDecoder.read()` with split cold refill so RLE run hits inline cleanly.
 *
 * @param {decoding.IntDiffOptRleDecoder} dec
 * @return {number}
 *
 * @private
 */
export const readIntDiffOptRle = dec => {
  if (dec.count > 0) {
    const val = dec.s + dec.diff
    dec.s = val
    dec.count--
    if (!(val >= 0 && val <= number.MAX_SAFE_INTEGER)) {
      throw error.unexpectedCase()
    }
    return val
  }
  return readIntDiffOptRleRefill(dec)
}

/**
 * Cold refill path for `readRleUint8` when `dec.count === 0`.
 *
 * @param {decoding.RleDecoder<number>} dec
 * @return {number}
 */
const readRleUint8Refill = dec => {
  const arr = dec.arr
  const pos = dec.pos
  if (pos >= arr.length) {
    throw error.create('Unexpected end of array')
  }
  if (dec.reader !== decoding.readUint8) {
    return dec.read()
  }
  const s = arr[pos]
  const nextPos = pos + 1
  dec.pos = nextPos
  dec.s = s
  if (nextPos < arr.length) {
    const b0 = arr[nextPos]
    if (b0 < 128) {
      dec.pos = nextPos + 1
      dec.count = b0
    } else {
      dec.count = readSafeVarUint(dec)
    }
  } else {
    dec.count = -2
  }
  return s
}

/**
 * Inlined `RleDecoder<number>.read()` for `decoding.readUint8` streams with split cold refill.
 *
 * @param {decoding.RleDecoder<number>} dec
 * @return {number}
 *
 * @private
 */
export const readRleUint8 = dec => {
  if (dec.count !== 0) {
    dec.count--
    return /** @type {number} */ (dec.s)
  }
  return readRleUint8Refill(dec)
}

/**
 * Lazily initialized `PACKED_SMI_ELEMENTS` scratch buffers indexed by exact length (`13..64`)
 * so `UpdateDecoderV2.readString` can detach V8 `SlicedString`s with zero per-call array
 * allocations and without deopting to `HOLEY_SMI_ELEMENTS`.
 *
 * @type {Array<Array<number> | undefined>}
 */
const _charCodePool = []

/**
 * Lazily initialized fixed `1024`-byte scratch buffer for detaching pure-ASCII strings of length
 * `65..1024` via `string.decodeUtf8` with zero JS Array allocation.
 *
 * @type {Uint8Array | null}
 */
let _asciiByteChunk = null

/**
 * Lazily initialized fixed power-of-2 packed `PACKED_SMI_ELEMENTS` scratch chunks
 * (`[128, 256, 512, 1024]`) for detaching non-ASCII strings > 64 code units without `chunk.slice`.
 *
 * @type {Array<Array<number> | null>}
 */
const _pow2CodeChunks = [null, null, null, null]

/**
 * Return a lazily initialized packed `PACKED_SMI_ELEMENTS` chunk of exact power-of-2 length
 * (`slot 0 -> 128`, `1 -> 256`, `2 -> 512`, `3 -> 1024`).
 *
 * @param {number} slot
 * @param {number} size
 * @return {Array<number>}
 */
const getPow2CodeChunk = (slot, size) => {
  let chunk = _pow2CodeChunks[slot]
  if (chunk === null) {
    /** @type {Array<number>} */
    const init = []
    for (let i = 0; i < size; i++) init.push(0)
    _pow2CodeChunks[slot] = init
    chunk = init
  }
  return chunk
}

/**
 * Copy a substring of length `13..64` using the per-length packed scratch pool.
 *
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {string}
 */
const copyPooledSlice = (str, spos, len) => {
  let buf = _charCodePool[len]
  if (buf === undefined) {
    buf = []
    for (let i = 0; i < len; i++) buf.push(0)
    _charCodePool[len] = buf
  }
  for (let i = 0; i < len; i++) {
    buf[i] = str.charCodeAt(spos + i)
  }
  return String.fromCharCode.apply(null, buf)
}

/**
 * Append flat, unpinned pieces of `str[pos .. pos + rem)` (`rem >= 1`, non-ASCII) into `parts`
 * using fixed power-of-2 packed chunks and `_charCodePool` with zero `Array#slice` allocations.
 *
 * @param {Array<string>} parts
 * @param {string} str
 * @param {number} pos
 * @param {number} rem
 */
const pushFlatNonAsciiParts = (parts, str, pos, rem) => {
  while (rem >= 1024) {
    const chunk = getPow2CodeChunk(3, 1024)
    for (let i = 0; i < 1024; i++) chunk[i] = str.charCodeAt(pos + i)
    parts.push(String.fromCharCode.apply(null, chunk))
    pos += 1024
    rem -= 1024
  }
  if (rem >= 512) {
    const chunk = getPow2CodeChunk(2, 512)
    for (let i = 0; i < 512; i++) chunk[i] = str.charCodeAt(pos + i)
    parts.push(String.fromCharCode.apply(null, chunk))
    pos += 512
    rem -= 512
  }
  if (rem >= 256) {
    const chunk = getPow2CodeChunk(1, 256)
    for (let i = 0; i < 256; i++) chunk[i] = str.charCodeAt(pos + i)
    parts.push(String.fromCharCode.apply(null, chunk))
    pos += 256
    rem -= 256
  }
  if (rem >= 128) {
    const chunk = getPow2CodeChunk(0, 128)
    for (let i = 0; i < 128; i++) chunk[i] = str.charCodeAt(pos + i)
    parts.push(String.fromCharCode.apply(null, chunk))
    pos += 128
    rem -= 128
  }
  if (rem >= 64) {
    parts.push(copyPooledSlice(str, pos, 64))
    pos += 64
    rem -= 64
  }
  if (rem >= 13) {
    parts.push(copyPooledSlice(str, pos, rem))
  } else if (rem > 0) {
    parts.push(str.slice(pos, pos + rem))
  }
}

/**
 * Copy `str.slice(spos, spos + len)` (for `len >= 13`) into a flat, unpinned string so V8
 * does not return a `SlicedString` that permanently retains `UpdateDecoderV2.stringDecoder.str`.
 *
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {string}
 */
const copyFlatStringSlice = (str, spos, len) => {
  if (len <= 64) {
    return copyPooledSlice(str, spos, len)
  }
  if (len <= 1024) {
    const u8 = _asciiByteChunk ?? (_asciiByteChunk = new Uint8Array(1024))
    let mask = 0
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(spos + i)
      u8[i] = c
      mask |= c
    }
    if (mask < 0x80) {
      return string.decodeUtf8(u8.subarray(0, len))
    }
    if (len === 128 || len === 256 || len === 512 || len === 1024) {
      const slot = len === 128 ? 0 : (len === 256 ? 1 : (len === 512 ? 2 : 3))
      const chunk = getPow2CodeChunk(slot, len)
      for (let i = 0; i < len; i++) chunk[i] = str.charCodeAt(spos + i)
      return String.fromCharCode.apply(null, chunk)
    }
    /** @type {Array<string>} */
    const parts = []
    pushFlatNonAsciiParts(parts, str, spos, len)
    return parts.join('')
  }
  /** @type {Array<string>} */
  const parts = []
  pushFlatNonAsciiParts(parts, str, spos, len)
  return parts.join('')
}

/**
 * Read a length-prefixed UTF-8 string with a zero-allocation ASCII fast path for short strings
 * (`<= 64` bytes), avoiding `Uint8Array.subarray` allocation and C++ `TextDecoder` boundary
 * overhead while falling back to `decoding.readVarString` for non-ASCII or longer strings.
 *
 * @param {decoding.Decoder} decoder
 * @return {string}
 *
 * @private
 */
export const readFastVarString = decoder => {
  const startPos = decoder.pos
  const len = readSafeVarUint(decoder)
  if (len === 0) {
    return ''
  }
  const pos = decoder.pos
  const arr = decoder.arr
  if (len > arr.length - pos) {
    throw error.create('Unexpected end of array')
  }
  if (len <= 4) {
    if (len === 1) {
      const b0 = arr[pos]
      if (b0 < 0x80) {
        decoder.pos = pos + 1
        return String.fromCharCode(b0)
      }
    } else if (len === 2) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      if ((b0 | b1) < 0x80) {
        decoder.pos = pos + 2
        return String.fromCharCode(b0, b1)
      }
    } else if (len === 3) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      const b2 = arr[pos + 2]
      if ((b0 | b1 | b2) < 0x80) {
        decoder.pos = pos + 3
        return String.fromCharCode(b0, b1, b2)
      }
    } else {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      const b2 = arr[pos + 2]
      const b3 = arr[pos + 3]
      if ((b0 | b1 | b2 | b3) < 0x80) {
        decoder.pos = pos + 4
        return String.fromCharCode(b0, b1, b2, b3)
      }
    }
  } else if (len <= 64) {
    let buf = _charCodePool[len]
    if (buf === undefined) {
      buf = []
      for (let i = 0; i < len; i++) buf.push(0)
      _charCodePool[len] = buf
    }
    let mask = 0
    for (let i = 0; i < len; i++) {
      const b = arr[pos + i]
      buf[i] = b
      mask |= b
    }
    if (mask < 0x80) {
      decoder.pos = pos + len
      return String.fromCharCode.apply(null, buf)
    }
  }
  decoder.pos = startPos
  return decoding.readVarString(decoder)
}

/**
 * Decode `len` verified pure-ASCII bytes starting at `arr[pos]` (`1 <= len <= 64`) using the
 * pooled char-code fast path.
 *
 * @param {Uint8Array} arr
 * @param {number} pos
 * @param {number} len
 * @return {string}
 */
const decodeAsciiSlice = (arr, pos, len) => {
  if (len <= 4) {
    if (len === 1) return String.fromCharCode(arr[pos])
    if (len === 2) return String.fromCharCode(arr[pos], arr[pos + 1])
    if (len === 3) return String.fromCharCode(arr[pos], arr[pos + 1], arr[pos + 2])
    return String.fromCharCode(arr[pos], arr[pos + 1], arr[pos + 2], arr[pos + 3])
  }
  let buf = _charCodePool[len]
  if (buf === undefined) {
    buf = []
    for (let i = 0; i < len; i++) buf.push(0)
    _charCodePool[len] = buf
  }
  for (let i = 0; i < len; i++) {
    buf[i] = arr[pos + i]
  }
  return String.fromCharCode.apply(null, buf)
}

/**
 * Read a length-prefixed UTF-8 key using a lazily-allocated 64-slot direct-mapped packed ASCII
 * interning cache (`''`-sentinel) scoped to `owner`, avoiding repeated transient string
 * allocations and V8 `StringTable` re-internalization on recurring object/format keys.
 *
 * @param {decoding.Decoder} decoder
 * @param {{ _keyCache: Array<string> | null }} owner
 * @return {string}
 */
const readInternedVarKey = (decoder, owner) => {
  const startPos = decoder.pos
  const len = readSafeVarUint(decoder)
  if (len === 0) {
    return ''
  }
  const pos = decoder.pos
  const arr = decoder.arr
  if (len > arr.length - pos) {
    throw error.create('Unexpected end of array')
  }
  if (len <= 64) {
    let h = 0
    let mask = 0
    for (let i = 0; i < len; i++) {
      const b = arr[pos + i]
      h = ((h << 5) - h + b) | 0
      mask |= b
    }
    if (mask < 0x80) {
      const slot = h & 63
      let cache = owner._keyCache
      if (cache !== null) {
        const cached = cache[slot]
        if (cached.length === len) {
          let match = true
          for (let i = 0; i < len; i++) {
            if (cached.charCodeAt(i) !== arr[pos + i]) {
              match = false
              break
            }
          }
          if (match) {
            decoder.pos = pos + len
            return cached
          }
        }
      } else {
        cache = []
        for (let i = 0; i < 64; i++) cache.push('')
        owner._keyCache = cache
      }
      const str = decodeAsciiSlice(arr, pos, len)
      cache[slot] = str
      decoder.pos = pos + len
      return str
    }
  }
  decoder.pos = startPos
  return decoding.readVarString(decoder)
}

/**
 * Guarded replacement for `lib0/decoding.readAny` with EOF checks, tag validation,
 * container-length bounds checks, and nesting depth limits.
 *
 * @param {decoding.Decoder} decoder
 * @param {number} maxDepth
 * @param {number} depth
 * @param {{ _keyCache: Array<string> | null } | null} owner
 * @return {any}
 */
const _readSafeAny = (decoder, maxDepth, depth, owner) => {
  if (decoder.pos >= decoder.arr.length) {
    throw error.create('Unexpected end of array')
  }
  const tag = decoding.readUint8(decoder)
  switch (tag) {
    case 127:
      return undefined
    case 126:
      return null
    case 125:
      if (decoder.pos >= decoder.arr.length) {
        throw error.create('Unexpected end of array')
      }
      return readSafeVarInt(decoder)
    case 124:
      return decoding.readFloat32(decoder)
    case 123:
      return decoding.readFloat64(decoder)
    case 122:
      return decoding.readBigInt64(decoder)
    case 121:
      return false
    case 120:
      return true
    case 119:
      return readFastVarString(decoder)
    case 118: {
      if (depth >= maxDepth) {
        throw error.unexpectedCase()
      }
      const len = readSafeVarUint(decoder)
      if (len * 2 > decoder.arr.length - decoder.pos) {
        throw error.create('Unexpected end of array')
      }
      /**
       * @type {Object<string, any>}
       */
      const obj = {}
      const nextDepth = depth + 1
      for (let i = 0; i < len; i++) {
        const key = owner !== null ? readInternedVarKey(decoder, owner) : readFastVarString(decoder)
        const val = _readSafeAny(decoder, maxDepth, nextDepth, owner)
        if (key === '__proto__') {
          Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true })
        } else {
          obj[key] = val
        }
      }
      return obj
    }
    case 117: {
      if (depth >= maxDepth) {
        throw error.unexpectedCase()
      }
      const len = readSafeVarUint(decoder)
      if (len > decoder.arr.length - decoder.pos) {
        throw error.create('Unexpected end of array')
      }
      const nextDepth = depth + 1
      if (len === 0) {
        return []
      }
      if (len === 1) {
        return [_readSafeAny(decoder, maxDepth, nextDepth, owner)]
      }
      if (len === 2) {
        return [_readSafeAny(decoder, maxDepth, nextDepth, owner), _readSafeAny(decoder, maxDepth, nextDepth, owner)]
      }
      if (len <= 256) {
        const arr = new Array(len)
        for (let i = 0; i < len; i++) {
          arr[i] = _readSafeAny(decoder, maxDepth, nextDepth, owner)
        }
        return arr
      }
      const arr = []
      for (let i = 0; i < len; i++) {
        arr.push(_readSafeAny(decoder, maxDepth, nextDepth, owner))
      }
      return arr
    }
    case 116:
      return buffer.copyUint8Array(readSafeVarUint8Array(decoder))
    default:
      throw error.unexpectedCase()
  }
}

/**
 * @param {decoding.Decoder} decoder
 * @param {number} [maxDepth]
 * @return {any}
 */
export const readSafeAny = (decoder, maxDepth = 128) => _readSafeAny(decoder, maxDepth, 0, null)

/**
 * Validate `byteLen` bytes of strict RFC 3629 UTF-8 starting at `decoder.pos`, advance
 * `decoder.pos` by `byteLen`, and return the exact UTF-16 code-unit length (matching
 * `string.decodeUtf8(slice).length`). Delegates any malformed byte sequence to
 * `string.decodeUtf8` so native `TextDecoder(..., { fatal: true })` `TypeError` parity is exact.
 *
 * @param {decoding.Decoder} decoder
 * @param {number} byteLen
 * @return {number}
 *
 * @private
 */
export const validateUtf8SliceV1 = (decoder, byteLen) => {
  if (byteLen === 0) return 0
  const arr = decoder.arr
  const pos = decoder.pos
  if (byteLen > arr.length - pos) {
    throw error.create('Unexpected end of array')
  }
  const end = pos + byteLen
  let i = pos
  while (i + 3 < end && (arr[i] | arr[i + 1] | arr[i + 2] | arr[i + 3]) < 0x80) {
    i += 4
  }
  while (i < end && arr[i] < 0x80) i++
  if (i === end) {
    decoder.pos = end
    return byteLen
  }
  let utf16Len = i - pos
  while (i < end) {
    const b0 = arr[i]
    if (b0 < 0x80) {
      const aStart = i
      while (i + 3 < end && (arr[i] | arr[i + 1] | arr[i + 2] | arr[i + 3]) < 0x80) {
        i += 4
      }
      while (i < end && arr[i] < 0x80) i++
      utf16Len += i - aStart
    } else if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (b0 !== 0xE0 && b0 !== 0xED) {
        while (i + 2 < end) {
          const c0 = arr[i]
          if (c0 < 0xE1 || c0 > 0xEF || c0 === 0xED) break
          if ((arr[i + 1] & 0xC0) !== 0x80 || (arr[i + 2] & 0xC0) !== 0x80) {
            string.decodeUtf8(arr.subarray(pos, end))
            throw new TypeError('The encoded data was not valid for encoding utf-8')
          }
          i += 3
          utf16Len++
        }
        if (i < end && i + 2 >= end && arr[i] >= 0xE0 && arr[i] <= 0xEF) {
          string.decodeUtf8(arr.subarray(pos, end))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
      } else {
        if (i + 2 >= end) {
          string.decodeUtf8(arr.subarray(pos, end))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const b1 = arr[i + 1]
        const b2 = arr[i + 2]
        if (
          (b2 & 0xC0) !== 0x80 ||
          (b0 === 0xE0 ? (b1 < 0xA0 || b1 > 0xBF) : (b1 < 0x80 || b1 > 0x9F))
        ) {
          string.decodeUtf8(arr.subarray(pos, end))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        i += 3
        utf16Len++
      }
    } else if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (i + 1 >= end || (arr[i + 1] & 0xC0) !== 0x80) {
        string.decodeUtf8(arr.subarray(pos, end))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      i += 2
      utf16Len++
    } else if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (i + 3 >= end) {
        string.decodeUtf8(arr.subarray(pos, end))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      const b1 = arr[i + 1]
      const b2 = arr[i + 2]
      const b3 = arr[i + 3]
      if (
        (b2 & 0xC0) !== 0x80 ||
        (b3 & 0xC0) !== 0x80 ||
        (b0 === 0xF0 ? (b1 < 0x90 || b1 > 0xBF) : (b0 === 0xF4 ? (b1 < 0x80 || b1 > 0x8F) : (b1 & 0xC0) !== 0x80))
      ) {
        string.decodeUtf8(arr.subarray(pos, end))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      i += 4
      utf16Len += 2
    } else {
      string.decodeUtf8(arr.subarray(pos, end))
      throw new TypeError('The encoded data was not valid for encoding utf-8')
    }
  }
  decoder.pos = end
  return utf16Len
}

/**
 * Skip a V1 var-length UTF-8 string without allocating a JS string, returning its exact UTF-16
 * code-unit length (matching `decoding.readVarString(decoder).length`).
 * Validates RFC 3629 UTF-8 strictly and delegates malformed byte sequences to `string.decodeUtf8`
 * so `TextDecoder(..., { fatal: true })` `TypeError` parity is preserved verbatim.
 *
 * @param {decoding.Decoder} decoder
 * @return {number}
 *
 * @private
 */
export const skipVarStringV1 = decoder => validateUtf8SliceV1(decoder, readSafeVarUint(decoder))

/**
 * Skip a V2 `StringDecoder` slice without allocating a JS string, advancing `strDec.spos` and
 * returning its exact UTF-16 code-unit length.
 *
 * @param {decoding.StringDecoder} strDec
 * @return {number}
 *
 * @private
 */
export const skipStringV2 = strDec => {
  const len = readUintOptRle(strDec.decoder)
  const end = strDec.spos + len
  if (end > strDec.str.length) {
    throw error.create('Unexpected end of array')
  }
  strDec.spos = end
  return len
}

/**
 * Skip a var-length binary buffer without copying bytes, validating bounds.
 *
 * @param {decoding.Decoder} decoder
 *
 * @private
 */
export const skipBuf = decoder => {
  const len = readSafeVarUint(decoder)
  if (len > decoder.arr.length - decoder.pos) {
    throw error.create('Unexpected end of array')
  }
  decoder.pos += len
}

/**
 * Skip a V1 JSON-encoded value (used by `ContentFormat` / `ContentEmbed`), fast-skipping common
 * literal primitives (`null`, `true`, `false`, single-digit ints) with zero allocations and
 * delegating all other values to `JSON.parse(readFastVarString(decoder))` for exact `SyntaxError`
 * parity.
 *
 * @param {decoding.Decoder} decoder
 *
 * @private
 */
export const skipJSONV1 = decoder => {
  const startPos = decoder.pos
  const byteLen = readSafeVarUint(decoder)
  const arr = decoder.arr
  const pos = decoder.pos
  if (byteLen <= arr.length - pos) {
    if (byteLen === 4) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      const b2 = arr[pos + 2]
      const b3 = arr[pos + 3]
      if ((b0 === 0x6e && b1 === 0x75 && b2 === 0x6c && b3 === 0x6c) || // null
          (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65)) { // true
        decoder.pos = pos + 4
        return
      }
    } else if (byteLen === 5) {
      if (arr[pos] === 0x66 && arr[pos + 1] === 0x61 && arr[pos + 2] === 0x6c && arr[pos + 3] === 0x73 && arr[pos + 4] === 0x65) { // false
        decoder.pos = pos + 5
        return
      }
    } else if (byteLen === 1) {
      const b0 = arr[pos]
      if (b0 >= 0x30 && b0 <= 0x39) { // '0'..'9'
        decoder.pos = pos + 1
        return
      }
    } else if (byteLen === 2) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      if ((b0 >= 0x31 && b0 <= 0x39 && b1 >= 0x30 && b1 <= 0x39) || // '10'..'99'
          (b0 === 0x22 && b1 === 0x22)) { // ""
        decoder.pos = pos + 2
        return
      }
    }
    if (byteLen >= 3 && byteLen <= 127 && arr[pos] === 0x22 && arr[pos + byteLen - 1] === 0x22) {
      const innerPos = pos + 1
      const innerLen = byteLen - 2
      let ok = true
      for (let i = 0; i < innerLen; i++) {
        const b = arr[innerPos + i]
        if (b < 0x20 || b >= 0x80 || b === 0x22 || b === 0x5c) {
          ok = false
          break
        }
      }
      if (ok) {
        decoder.pos = pos + byteLen
        return
      }
    }
  }
  decoder.pos = startPos
  JSON.parse(readFastVarString(decoder))
}

/**
 * Zero-allocation structural skipper mirroring `_readSafeAny` (preserving all tag, EOF, UTF-8,
 * and recursion-depth checks without constructing JS objects, arrays, strings, or DataViews).
 *
 * @param {decoding.Decoder} decoder
 * @param {number} maxDepth
 * @param {number} depth
 */
const _skipSafeAny = (decoder, maxDepth, depth) => {
  if (decoder.pos >= decoder.arr.length) {
    throw error.create('Unexpected end of array')
  }
  const tag = decoder.arr[decoder.pos++]
  switch (tag) {
    case 127:
    case 126:
    case 121:
    case 120:
      return
    case 125:
      if (decoder.pos >= decoder.arr.length) {
        throw error.create('Unexpected end of array')
      }
      readSafeVarInt(decoder)
      return
    case 124:
      if (decoder.arr.length - decoder.pos < 4) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos += 4
      return
    case 123:
    case 122:
      if (decoder.arr.length - decoder.pos < 8) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos += 8
      return
    case 119:
      skipVarStringV1(decoder)
      return
    case 118: {
      if (depth >= maxDepth) {
        throw error.unexpectedCase()
      }
      const len = readSafeVarUint(decoder)
      if (len * 2 > decoder.arr.length - decoder.pos) {
        throw error.create('Unexpected end of array')
      }
      const nextDepth = depth + 1
      for (let i = 0; i < len; i++) {
        skipVarStringV1(decoder)
        _skipSafeAny(decoder, maxDepth, nextDepth)
      }
      return
    }
    case 117: {
      if (depth >= maxDepth) {
        throw error.unexpectedCase()
      }
      const len = readSafeVarUint(decoder)
      if (len > decoder.arr.length - decoder.pos) {
        throw error.create('Unexpected end of array')
      }
      const nextDepth = depth + 1
      for (let i = 0; i < len; i++) {
        _skipSafeAny(decoder, maxDepth, nextDepth)
      }
      return
    }
    case 116: {
      const len = readSafeVarUint(decoder)
      if (len > decoder.arr.length - decoder.pos) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos += len
      return
    }
    default:
      throw error.unexpectedCase()
  }
}

/**
 * @param {decoding.Decoder} decoder
 * @param {number} [maxDepth]
 *
 * @private
 */
export const skipSafeAny = (decoder, maxDepth = 128) => _skipSafeAny(decoder, maxDepth, 0)

/**
 * @typedef {IdSetDecoderV1 | IdSetDecoderV2} IdSetDecoder
 */

export class IdSetDecoderV1 {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    this.restDecoder = decoder
  }

  resetDsCurVal () {
    // nop
  }

  /**
   * @return {number}
   */
  readDsClock () {
    return readSafeVarUint(this.restDecoder)
  }

  /**
   * @return {number}
   */
  readDsLen () {
    return readSafeVarUint(this.restDecoder)
  }
}

/**
 * Decode a V1 JSON-encoded value (`ContentFormat` / `ContentEmbed`) with a zero-allocation fast
 * path for common primitives (`null`, `true`, `false`, non-leading-zero ints `0..99`, and short
 * unescaped ASCII string literals) while delegating all other values and malformed inputs to
 * `JSON.parse(readFastVarString(decoder))` for 100% value & `SyntaxError` parity.
 *
 * @param {decoding.Decoder} decoder
 * @return {any}
 */
const readJSONV1 = decoder => {
  const startPos = decoder.pos
  const byteLen = readSafeVarUint(decoder)
  const arr = decoder.arr
  const pos = decoder.pos
  if (byteLen <= arr.length - pos) {
    if (byteLen === 4) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      const b2 = arr[pos + 2]
      const b3 = arr[pos + 3]
      if (b0 === 0x6e && b1 === 0x75 && b2 === 0x6c && b3 === 0x6c) { // null
        decoder.pos = pos + 4
        return null
      }
      if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) { // true
        decoder.pos = pos + 4
        return true
      }
    } else if (byteLen === 5) {
      if (arr[pos] === 0x66 && arr[pos + 1] === 0x61 && arr[pos + 2] === 0x6c && arr[pos + 3] === 0x73 && arr[pos + 4] === 0x65) { // false
        decoder.pos = pos + 5
        return false
      }
    } else if (byteLen === 1) {
      const b0 = arr[pos]
      if (b0 >= 0x30 && b0 <= 0x39) { // '0'..'9'
        decoder.pos = pos + 1
        return b0 - 0x30
      }
    } else if (byteLen === 2) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      if (b0 >= 0x31 && b0 <= 0x39 && b1 >= 0x30 && b1 <= 0x39) { // '10'..'99' (no leading zero)
        decoder.pos = pos + 2
        return (b0 - 0x30) * 10 + (b1 - 0x30)
      }
      if (b0 === 0x22 && b1 === 0x22) { // ""
        decoder.pos = pos + 2
        return ''
      }
    }
    if (byteLen >= 3 && byteLen <= 34 && arr[pos] === 0x22 && arr[pos + byteLen - 1] === 0x22) {
      const innerPos = pos + 1
      const innerLen = byteLen - 2
      let ok = true
      for (let i = 0; i < innerLen; i++) {
        const b = arr[innerPos + i]
        if (b < 0x20 || b >= 0x80 || b === 0x22 || b === 0x5c) {
          ok = false
          break
        }
      }
      if (ok) {
        decoder.pos = pos + byteLen
        return decodeAsciiSlice(arr, innerPos, innerLen)
      }
    }
  }
  decoder.pos = startPos
  return JSON.parse(readFastVarString(decoder))
}

export class UpdateDecoderV1 extends IdSetDecoderV1 {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    super(decoder)
    /**
     * Direct-mapped 64-slot packed ASCII key interning cache (lazily initialized on first
     * `readKey()` call) avoiding transient string allocations on recurring format/type keys.
     * @type {Array<string> | null}
     */
    this._keyCache = null
    /**
     * Lazy per-decoder byte-slice cache for frozen plain-object `ContentFormat` flyweights
     * (keyed by format key -> flat `[start0, len0, cf0, ...]` into `restDecoder.arr`,
     * capped at 64 entries total and invalidated if `restDecoder.arr` changes).
     * @type {Map<string, Array<any>> | null}
     */
    this._cfObjCache = null
    /**
     * @type {number}
     */
    this._cfObjCacheSize = 0
    /**
     * Backing `Uint8Array` that `_cfObjCache` offsets belong to.
     * @type {Uint8Array | null}
     */
    this._cfObjArr = null
  }

  /**
   * @return {ID}
   */
  readLeftID () {
    return createID(readSafeVarUint(this.restDecoder), readSafeVarUint(this.restDecoder))
  }

  /**
   * @return {ID}
   */
  readRightID () {
    return createID(readSafeVarUint(this.restDecoder), readSafeVarUint(this.restDecoder))
  }

  /**
   * Read the next client id.
   * Use this in favor of readID whenever possible to reduce the number of objects created.
   */
  readClient () {
    return readSafeVarUint(this.restDecoder)
  }

  /**
   * @return {number} info An unsigned 8-bit integer
   */
  readInfo () {
    const info = decoding.readUint8(this.restDecoder)
    if (info === undefined) {
      throw error.create('Unexpected end of array')
    }
    return info
  }

  /**
   * @return {string}
   */
  readString () {
    return readFastVarString(this.restDecoder)
  }

  /**
   * @return {boolean} isKey
   */
  readParentInfo () {
    const info = readSafeVarUint(this.restDecoder)
    if (info !== 0 && info !== 1) {
      throw error.unexpectedCase()
    }
    return info === 1
  }

  /**
   * @return {number} info An unsigned 8-bit integer
   */
  readTypeRef () {
    return readSafeVarUint(this.restDecoder)
  }

  /**
   * Write len of a struct - well suited for Opt RLE encoder.
   *
   * @return {number} len
   */
  readLen () {
    return readSafeVarUint(this.restDecoder)
  }

  /**
   * @return {any}
   */
  readAny () {
    return _readSafeAny(this.restDecoder, 128, 0, this)
  }

  /**
   * @return {Uint8Array}
   */
  readBuf () {
    return buffer.copyUint8Array(readSafeVarUint8Array(this.restDecoder))
  }

  /**
   * Legacy implementation uses JSON parse. We use any-decoding in v2.
   *
   * @return {any}
   */
  readJSON () {
    return readJSONV1(this.restDecoder)
  }

  /**
   * @return {string}
   */
  readKey () {
    return readInternedVarKey(this.restDecoder, this)
  }
}

export class IdSetDecoderV2 {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    /**
     * @private
     */
    this.dsCurrVal = 0
    this.restDecoder = decoder
  }

  resetDsCurVal () {
    this.dsCurrVal = 0
  }

  /**
   * @return {number}
   */
  readDsClock () {
    const diff = readSafeVarUint(this.restDecoder)
    if (diff > number.MAX_SAFE_INTEGER - this.dsCurrVal) {
      throw error.unexpectedCase()
    }
    this.dsCurrVal += diff
    return this.dsCurrVal
  }

  /**
   * @return {number}
   */
  readDsLen () {
    const raw = readSafeVarUint(this.restDecoder)
    if (raw >= number.MAX_SAFE_INTEGER - this.dsCurrVal) {
      throw error.unexpectedCase()
    }
    const diff = raw + 1
    this.dsCurrVal += diff
    return diff
  }
}

/**
 * Shared zero-length `Uint8Array` for empty V2 sub-streams (length 0 cannot be mutated,
 * and V2 sub-decoders only read from `.arr`).
 */
const EMPTY_UINT8ARRAY = new Uint8Array(0)

/**
 * Read a length-prefixed internal V2 sub-stream slice with an inline single-byte length fast
 * path and zero-allocation singleton return for empty sub-streams (`len === 0`).
 *
 * @param {decoding.Decoder} decoder
 * @return {Uint8Array}
 */
const readSubStream = decoder => {
  const pos = decoder.pos
  const arr = decoder.arr
  if (pos < arr.length) {
    const b0 = arr[pos]
    if (b0 === 0) {
      decoder.pos = pos + 1
      return EMPTY_UINT8ARRAY
    }
    if (b0 < 128) {
      const start = pos + 1
      if (b0 > arr.length - start) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos = start + b0
      return arr.subarray(start, start + b0)
    }
  }
  const len = readSafeVarUint(decoder)
  const start = decoder.pos
  if (len > arr.length - start) {
    throw error.create('Unexpected end of array')
  }
  decoder.pos = start + len
  return len === 0 ? EMPTY_UINT8ARRAY : arr.subarray(start, start + len)
}

/**
 * Read a V2 `StringDecoder` sub-stream using `readFastVarString`, preserving
 * `instanceof decoding.StringDecoder === true` and exact `{ decoder, str, spos }` shape
 * while avoiding view allocation on empty string tables (`[0x01, 0x00]`) and native C++
 * `TextDecoder.decode` boundary overhead on short pure-ASCII string tables (`<= 64` bytes).
 *
 * @param {decoding.Decoder} decoder
 * @return {decoding.StringDecoder}
 */
const readFastStringDecoder = decoder => {
  const pos = decoder.pos
  const arr = decoder.arr
  /** @type {decoding.UintOptRleDecoder} */
  let dec
  /** @type {string} */
  let str
  if (pos + 1 < arr.length && arr[pos] === 1 && arr[pos + 1] === 0) {
    decoder.pos = pos + 2
    dec = new decoding.UintOptRleDecoder(EMPTY_UINT8ARRAY)
    str = ''
  } else {
    dec = new decoding.UintOptRleDecoder(readSubStream(decoder))
    str = readFastVarString(dec)
  }
  /** @type {decoding.StringDecoder} */
  const strDec = Object.create(decoding.StringDecoder.prototype)
  strDec.decoder = dec
  strDec.str = str
  strDec.spos = 0
  return strDec
}

/**
 * Decode `len` UTF-16 code units (`len > 0`) directly from a raw V2 UTF-8 string table
 * (`dec._rawStrArr[dec._rawStrPos .. dec._rawStrEnd)`) into a flat, unpinned JS string without
 * materializing a monolithic `stringDecoder.str` or doing an upfront JS scan over the table.
 *
 * Every non-ASCII slice is decoded via `string.decodeUtf8` (strict fatal RFC 3629 validation in
 * C++ SIMD `TextDecoder`, preserving BOM via `ignoreBOM: true`). Pure-ASCII slices (`<= 64` bytes)
 * are verified `< 0x80` on the fly and decoded via `decodeAsciiSlice`. Handles surrogate-pair
 * splits across adjacent V2 string slices via `_rawPendingLowSurr`.
 *
 * @param {UpdateDecoderV2} dec
 * @param {number} len
 * @return {string}
 */
export const readRawStringSlice = (dec, len) => {
  const arr = dec._rawStrArr
  const bEnd = dec._rawStrEnd
  let prefix = ''
  let rem = len
  if (dec._rawPendingLowSurr !== 0) {
    prefix = String.fromCharCode(dec._rawPendingLowSurr)
    dec._rawPendingLowSurr = 0
    rem--
    if (rem === 0) {
      return prefix
    }
  }
  const bStart = dec._rawStrPos
  let bPos = bStart
  const sliceUnits = rem
  while (rem > 0) {
    if (bPos >= bEnd) {
      if (bPos - bStart !== sliceUnits - rem) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
      }
      throw error.create('Unexpected end of array')
    }
    const b0 = arr[bPos]
    if (b0 < 0x80) {
      const asciiStart = bPos
      let runEnd = bPos + rem
      if (runEnd > bEnd) runEnd = bEnd
      while (bPos + 3 < runEnd && (arr[bPos] | arr[bPos + 1] | arr[bPos + 2] | arr[bPos + 3]) < 0x80) {
        bPos += 4
      }
      while (bPos < runEnd && arr[bPos] < 0x80) {
        bPos++
      }
      rem -= bPos - asciiStart
      if (rem > 0 && bPos >= bEnd) {
        if (bPos - bStart !== sliceUnits - rem) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
        }
        throw error.create('Unexpected end of array')
      }
    } else if (b0 < 0xE0) {
      if (bPos + 2 > bEnd) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      bPos += 2
      rem--
    } else if (b0 < 0xF0) {
      // Tight inner loop for contiguous 3-byte BMP runs (CJK / symbols)
      while (rem > 0 && bPos + 2 < bEnd) {
        const c = arr[bPos]
        if (c < 0xE0 || c >= 0xF0) break
        bPos += 3
        rem--
      }
      if (rem > 0 && bPos < bEnd && arr[bPos] >= 0xE0 && arr[bPos] < 0xF0) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
    } else {
      if (bPos + 4 > bEnd) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      if (rem >= 2) {
        bPos += 4
        rem -= 2
      } else {
        // Surrogate pair split across two adjacent V2 string slices: validate the 4-byte UTF-8
        // sequence strictly (RFC 3629), decode preceding body first (strong exception safety),
        // then emit high surrogate now and buffer low surrogate for the next slice.
        const b1 = arr[bPos + 1]
        const b2 = arr[bPos + 2]
        const b3 = arr[bPos + 3]
        if (
          b0 > 0xF4 ||
          (b2 & 0xC0) !== 0x80 ||
          (b3 & 0xC0) !== 0x80 ||
          (b0 === 0xF0 ? (b1 < 0x90 || b1 > 0xBF) : (b0 === 0xF4 ? (b1 < 0x80 || b1 > 0x8F) : (b1 & 0xC0) !== 0x80))
        ) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const bodyUnits = sliceUnits - 1
        let body = ''
        if (bodyUnits > 0) {
          body = (bPos - bStart === bodyUnits && bodyUnits <= 64)
            ? decodeAsciiSlice(arr, bStart, bodyUnits)
            : string.decodeUtf8(arr.subarray(bStart, bPos))
        }
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F)
        const adj = cp - 0x10000
        const suffix = String.fromCharCode(0xD800 + (adj >> 10))
        dec._rawPendingLowSurr = 0xDC00 + (adj & 0x3FF)
        dec._rawStrPos = bPos + 4
        return prefix + body + suffix
      }
    }
  }
  dec._rawStrPos = bPos
  // Because every non-ASCII branch advances >= 2 bytes per code unit (or 4 per 2),
  // bPos - bStart === sliceUnits holds iff every byte in [bStart, bPos) was verified < 0x80.
  const body = (bPos - bStart === sliceUnits && sliceUnits <= 64)
    ? decodeAsciiSlice(arr, bStart, sliceUnits)
    : string.decodeUtf8(arr.subarray(bStart, bPos))
  return prefix.length === 0 ? body : (prefix + body)
}

/**
 * Strictly validate and advance `dec._rawStrPos` across `len` UTF-16 code units in raw-UTF-8
 * mode (`dec._rawStrMode === true`) without allocating a JS string.
 *
 * Returns `true` when all `len` code units form a clean, non-surrogate-split RFC 3629 UTF-8
 * byte span (updating `dec._rawStrPos` and `dec.stringDecoder.spos += len`). Returns `false`
 * (leaving `dec._rawStrPos` and `dec.stringDecoder.spos` untouched) when starting or ending
 * mid-surrogate-pair across adjacent V2 string slices so callers can route that single entry
 * through `readRawStringSlice` + `writeV2StringDirect` for exact `1A-P1-3` parity.
 *
 * @param {UpdateDecoderV2} dec
 * @param {number} len
 * @return {boolean}
 *
 * @private
 */
export const scanRawUtf8Units = (dec, len) => {
  if (len < 0) {
    throw error.create('Unexpected end of array')
  }
  if (len === 0) {
    return true
  }
  if (dec._rawPendingLowSurr !== 0) {
    return false
  }
  const arr = dec._rawStrArr
  const bEnd = dec._rawStrEnd
  const bStart = dec._rawStrPos
  let bPos = bStart
  let rem = len
  while (rem > 0) {
    if (bPos >= bEnd) {
      throw error.create('Unexpected end of array')
    }
    const b0 = arr[bPos]
    if (b0 < 0x80) {
      const asciiStart = bPos
      let runEnd = bPos + rem
      if (runEnd > bEnd) runEnd = bEnd
      while (bPos + 3 < runEnd && (arr[bPos] | arr[bPos + 1] | arr[bPos + 2] | arr[bPos + 3]) < 0x80) {
        bPos += 4
      }
      while (bPos < runEnd && arr[bPos] < 0x80) {
        bPos++
      }
      rem -= bPos - asciiStart
    } else if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (b0 !== 0xE0 && b0 !== 0xED) {
        while (rem > 0 && bPos + 2 < bEnd) {
          const c0 = arr[bPos]
          if (c0 < 0xE1 || c0 > 0xEF || c0 === 0xED) break
          if ((arr[bPos + 1] & 0xC0) !== 0x80 || (arr[bPos + 2] & 0xC0) !== 0x80) {
            string.decodeUtf8(arr.subarray(bStart, bEnd))
            throw new TypeError('The encoded data was not valid for encoding utf-8')
          }
          bPos += 3
          rem--
        }
        if (rem > 0 && bPos < bEnd && bPos + 2 >= bEnd && arr[bPos] >= 0xE0 && arr[bPos] <= 0xEF) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
      } else {
        if (bPos + 2 >= bEnd) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const b1 = arr[bPos + 1]
        const b2 = arr[bPos + 2]
        if (
          (b2 & 0xC0) !== 0x80 ||
          (b0 === 0xE0 ? (b1 < 0xA0 || b1 > 0xBF) : (b1 < 0x80 || b1 > 0x9F))
        ) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        bPos += 3
        rem--
      }
    } else if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (bPos + 1 >= bEnd || (arr[bPos + 1] & 0xC0) !== 0x80) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      bPos += 2
      rem--
    } else if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (bPos + 3 >= bEnd) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      const b1 = arr[bPos + 1]
      const b2 = arr[bPos + 2]
      const b3 = arr[bPos + 3]
      if (
        (b2 & 0xC0) !== 0x80 ||
        (b3 & 0xC0) !== 0x80 ||
        (b0 === 0xF0 ? (b1 < 0x90 || b1 > 0xBF) : (b0 === 0xF4 ? (b1 < 0x80 || b1 > 0x8F) : (b1 & 0xC0) !== 0x80))
      ) {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      if (rem >= 2) {
        bPos += 4
        rem -= 2
      } else {
        return false
      }
    } else {
      string.decodeUtf8(arr.subarray(bStart, bEnd))
      throw new TypeError('The encoded data was not valid for encoding utf-8')
    }
  }
  dec._rawStrPos = bPos
  dec.stringDecoder.spos += len
  return true
}

/**
 * Skip a V2 string slice (`len` UTF-16 code units already read from `stringDecoder.decoder`)
 * in raw-UTF-8 mode, strictly validating UTF-8 and maintaining `_rawPendingLowSurr` if a
 * 4-byte sequence splits across adjacent string slices.
 *
 * @param {UpdateDecoderV2} dec
 * @param {number} len
 *
 * @private
 */
export const skipRawUtf8Slice = (dec, len) => {
  if (!scanRawUtf8Units(dec, len)) {
    readRawStringSlice(dec, len)
    dec.stringDecoder.spos += len
  }
}

/**
 * Validate any unread trailing bytes of a raw-mode V2 string table so malformed UTF-8 in unused
 * tail bytes still throws fatal `TypeError` atomically before transaction integration.
 * Zero-cost (`_rawStrPos === _rawStrEnd`) on well-formed updates.
 *
 * @param {UpdateDecoderV2} dec
 * @private
 */
export const validateRemainingRawUtf8 = dec => {
  if (dec._rawStrMode && !dec._rawStrAscii && dec._rawStrPos < dec._rawStrEnd) {
    string.decodeUtf8(dec._rawStrArr.subarray(dec._rawStrPos, dec._rawStrEnd))
  }
}

export class UpdateDecoderV2 extends IdSetDecoderV2 {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    super(decoder)
    /**
     * List of cached keys. If the keys[id] does not exist, we read a new key
     * from stringEncoder and push it to keys.
     *
     * @type {Array<string>}
     */
    this.keys = []
    /**
     * Direct-mapped 64-slot packed key interning cache (lazily allocated on first non-empty
     * `<= 64` code-unit key) avoiding duplicate `str.slice()` allocations on monotonic V2 keys.
     * @type {Array<string> | null}
     */
    this._keyCache = null
    /**
     * Logical key count read so far (`>= this.keys.length` when `_discardKeys` is enabled on
     * internally owned decoders whose `keyClockDecoder` is provably strictly monotonic).
     * @type {number}
     */
    this._keyCount = 0
    /**
     * True only on internally-owned `UpdateDecoderV2` instances (`applyUpdateV2` / `readUpdateV2`
     * default decoder) that are never returned to callers.
     * @type {boolean}
     */
    this._discardKeys = false
    /**
     * Lazy per-decoder byte-slice cache for frozen plain-object `ContentFormat` flyweights
     * (keyed by format key -> flat `[start0, len0, cf0, ...]` into `restDecoder.arr`,
     * capped at 64 entries total and invalidated if `restDecoder.arr` changes).
     * @type {Map<string, Array<any>> | null}
     */
    this._cfObjCache = null
    /**
     * @type {number}
     */
    this._cfObjCacheSize = 0
    /**
     * Backing `Uint8Array` that `_cfObjCache` offsets belong to.
     * @type {Uint8Array | null}
     */
    this._cfObjArr = null
    /**
     * When true (internal pooled decoders on `>= 256`-byte V2 string tables), strings are
     * decoded on demand straight from raw UTF-8 bytes (`_rawStrArr`, validated per slice + via
     * `validateRemainingRawUtf8` on unread tails) without materializing `stringDecoder.str`.
     * @type {boolean}
     */
    this._rawStrMode = false
    /**
     * True only when `_rawStrMode` is active AND every byte in `[_rawStrPos.._rawStrEnd)` has
     * been verified `< 0x80` (pure ASCII: 1 UTF-8 byte === 1 UTF-16 code unit, zero surrogates).
     * @type {boolean}
     */
    this._rawStrAscii = false
    /** @type {Uint8Array} */
    this._rawStrArr = EMPTY_UINT8ARRAY
    this._rawStrPos = 0
    this._rawStrEnd = 0
    this._rawPendingLowSurr = 0
    if (readSafeVarUint(decoder) !== 0) { // read feature flag - only version 0 is supported
      throw error.unexpectedCase()
    }
    this.keyClockDecoder = new decoding.IntDiffOptRleDecoder(readSubStream(decoder))
    this.clientDecoder = new decoding.UintOptRleDecoder(readSubStream(decoder))
    this.leftClockDecoder = new decoding.IntDiffOptRleDecoder(readSubStream(decoder))
    this.rightClockDecoder = new decoding.IntDiffOptRleDecoder(readSubStream(decoder))
    this.infoDecoder = new decoding.RleDecoder(readSubStream(decoder), decoding.readUint8)
    this.stringDecoder = readFastStringDecoder(decoder)
    if (!(this.stringDecoder.decoder.pos >= 0)) {
      throw error.unexpectedCase()
    }
    this.parentInfoDecoder = new decoding.RleDecoder(readSubStream(decoder), decoding.readUint8)
    this.typeRefDecoder = new decoding.UintOptRleDecoder(readSubStream(decoder))
    this.lenDecoder = new decoding.UintOptRleDecoder(readSubStream(decoder))
  }

  /**
   * @return {ID}
   */
  readLeftID () {
    const client = this.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(this.clientDecoder)
      : this.clientDecoder.read()
    const clock = this.leftClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read
      ? readIntDiffOptRle(this.leftClockDecoder)
      : this.leftClockDecoder.read()
    return new ID(client, clock)
  }

  /**
   * @return {ID}
   */
  readRightID () {
    const client = this.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(this.clientDecoder)
      : this.clientDecoder.read()
    const clock = this.rightClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read
      ? readIntDiffOptRle(this.rightClockDecoder)
      : this.rightClockDecoder.read()
    return new ID(client, clock)
  }

  /**
   * Read the next client id.
   * Use this in favor of readID whenever possible to reduce the number of objects created.
   */
  readClient () {
    return this.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(this.clientDecoder)
      : this.clientDecoder.read()
  }

  /**
   * @return {number} info An unsigned 8-bit integer
   */
  readInfo () {
    return (this.infoDecoder.read === decoding.RleDecoder.prototype.read && this.infoDecoder.reader === decoding.readUint8)
      ? readRleUint8(this.infoDecoder)
      : this.infoDecoder.read()
  }

  /**
   * @return {string}
   */
  readString () {
    const strDec = this.stringDecoder
    if (strDec.read !== decoding.StringDecoder.prototype.read) {
      return strDec.read()
    }
    const len = strDec.decoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(strDec.decoder)
      : strDec.decoder.read()
    const spos = strDec.spos
    if (this._rawStrMode) {
      if (len < 0) {
        throw error.create('Unexpected end of array')
      }
      if (len === 0) {
        return ''
      }
      const res = readRawStringSlice(this, len)
      strDec.spos = spos + len
      return res
    }
    const end = spos + len
    if (len < 0 || len > strDec.str.length - spos) {
      throw error.create('Unexpected end of array')
    }
    strDec.spos = end
    if (len < 13 || (spos === 0 && end === strDec.str.length)) {
      return strDec.str.slice(spos, end)
    }
    return copyFlatStringSlice(strDec.str, spos, len)
  }

  /**
   * @return {boolean}
   */
  readParentInfo () {
    const info = (this.parentInfoDecoder.read === decoding.RleDecoder.prototype.read && this.parentInfoDecoder.reader === decoding.readUint8)
      ? readRleUint8(this.parentInfoDecoder)
      : this.parentInfoDecoder.read()
    if (info !== 0 && info !== 1) {
      throw error.unexpectedCase()
    }
    return info === 1
  }

  /**
   * @return {number} An unsigned 8-bit integer
   */
  readTypeRef () {
    return this.typeRefDecoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(this.typeRefDecoder)
      : this.typeRefDecoder.read()
  }

  /**
   * Write len of a struct - well suited for Opt RLE encoder.
   *
   * @return {number}
   */
  readLen () {
    return this.lenDecoder.read === decoding.UintOptRleDecoder.prototype.read
      ? readUintOptRle(this.lenDecoder)
      : this.lenDecoder.read()
  }

  /**
   * @return {any}
   */
  readAny () {
    return _readSafeAny(this.restDecoder, 128, 0, this)
  }

  /**
   * @return {Uint8Array}
   */
  readBuf () {
    return buffer.copyUint8Array(readSafeVarUint8Array(this.restDecoder))
  }

  /**
   * This is mainly here for legacy purposes.
   *
   * Initial we incoded objects using JSON. Now we use the much faster lib0/any-encoder. This method mainly exists for legacy purposes for the v1 encoder.
   *
   * @return {any}
   */
  readJSON () {
    return _readSafeAny(this.restDecoder, 128, 0, this)
  }

  /**
   * @return {string}
   */
  readKey () {
    const keyClock = this.keyClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read
      ? readIntDiffOptRle(this.keyClockDecoder)
      : this.keyClockDecoder.read()
    const keyCount = this._discardKeys ? this._keyCount : this.keys.length
    if (keyClock < keyCount) {
      return this.keys[keyClock]
    } else if (keyClock === keyCount) {
      /** @type {string | undefined} */
      let key
      if (
        this.readString === UpdateDecoderV2.prototype.readString &&
        this.stringDecoder.read === decoding.StringDecoder.prototype.read &&
        this.stringDecoder.decoder.read === decoding.UintOptRleDecoder.prototype.read
      ) {
        const strDec = this.stringDecoder
        const len = readUintOptRle(strDec.decoder)
        const spos = strDec.spos
        if (this._rawStrMode) {
          if (len < 0) {
            throw error.create('Unexpected end of array')
          }
          if (len === 0) {
            key = ''
          } else if (len <= 64 && this._rawPendingLowSurr === 0 && this._rawStrPos + len <= this._rawStrEnd) {
            const arr = this._rawStrArr
            const bPos = this._rawStrPos
            let h = 0
            let mask = 0
            for (let i = 0; i < len; i++) {
              const b = arr[bPos + i]
              h = ((h << 5) - h + b) | 0
              mask |= b
            }
            if (mask < 0x80) {
              this._rawStrPos = bPos + len
              const slot = h & 63
              let cache = this._keyCache
              if (cache !== null) {
                const cached = cache[slot]
                if (cached.length === len) {
                  let match = true
                  for (let i = 0; i < len; i++) {
                    if (cached.charCodeAt(i) !== arr[bPos + i]) {
                      match = false
                      break
                    }
                  }
                  if (match) {
                    key = cached
                  }
                }
              } else {
                cache = []
                for (let i = 0; i < 64; i++) cache.push('')
                this._keyCache = cache
              }
              if (key === undefined) {
                key = decodeAsciiSlice(arr, bPos, len)
                cache[slot] = key
              }
            } else {
              key = readRawStringSlice(this, len)
            }
          } else {
            key = readRawStringSlice(this, len)
          }
          strDec.spos = spos + len
        } else {
          const str = strDec.str
          const end = spos + len
          if (len < 0 || len > str.length - spos) {
            throw error.create('Unexpected end of array')
          }
          strDec.spos = end
          if (len === 0) {
            key = ''
          } else if (len <= 64) {
            let h = 0
            for (let i = 0; i < len; i++) {
              h = ((h << 5) - h + str.charCodeAt(spos + i)) | 0
            }
            const slot = h & 63
            let cache = this._keyCache
            if (cache !== null) {
              const cached = cache[slot]
              if (cached.length === len) {
                let match = true
                for (let i = 0; i < len; i++) {
                  if (cached.charCodeAt(i) !== str.charCodeAt(spos + i)) {
                    match = false
                    break
                  }
                }
                if (match) {
                  key = cached
                }
              }
            } else {
              cache = []
              for (let i = 0; i < 64; i++) cache.push('')
              this._keyCache = cache
            }
            if (key === undefined) {
              key = (len < 13 || (spos === 0 && end === str.length)) ? str.slice(spos, end) : copyFlatStringSlice(str, spos, len)
              cache[slot] = key
            }
          } else {
            key = (spos === 0 && end === str.length) ? str.slice(spos, end) : copyFlatStringSlice(str, spos, len)
          }
        }
      } else {
        key = this.readString()
      }
      if (!this._discardKeys || this.keyClockDecoder.pos < this.keyClockDecoder.arr.length || this.keyClockDecoder.diff <= 0) {
        this.keys.push(key)
      }
      this._keyCount = keyCount + 1
      return key
    } else {
      throw error.unexpectedCase()
    }
  }
}

/**
 * Whether `d.restDecoder` is an un-subclassed `lib0/decoding.Decoder`.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} d
 * @return {boolean}
 */
export const isStandardRestDecoder = d =>
  d.restDecoder instanceof decoding.Decoder &&
  d.restDecoder.constructor === decoding.Decoder

/**
 * Whether `d`'s V2 left-ID sub-decoders (`clientDecoder`, `leftClockDecoder`) have un-overridden `.read`.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardLeftIdSubDecodersV2 = d =>
  d.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read &&
  d.leftClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read

/**
 * Whether `d`'s V2 right-ID sub-decoders (`clientDecoder`, `rightClockDecoder`) have un-overridden `.read`.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardRightIdSubDecodersV2 = d =>
  d.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read &&
  d.rightClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read

/**
 * Whether all V2 sub-decoders and `restDecoder` on `d` have un-overridden `.read` implementations.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardSubDecodersV2 = d =>
  isStandardRestDecoder(d) &&
  d.keyClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.clientDecoder.read === decoding.UintOptRleDecoder.prototype.read &&
  d.leftClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.rightClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.infoDecoder.read === decoding.RleDecoder.prototype.read &&
  d.infoDecoder.reader === decoding.readUint8 &&
  d.stringDecoder.read === decoding.StringDecoder.prototype.read &&
  d.stringDecoder.decoder.read === decoding.UintOptRleDecoder.prototype.read &&
  d.parentInfoDecoder.read === decoding.RleDecoder.prototype.read &&
  d.parentInfoDecoder.reader === decoding.readUint8 &&
  d.typeRefDecoder.read === decoding.UintOptRleDecoder.prototype.read &&
  d.lenDecoder.read === decoding.UintOptRleDecoder.prototype.read

/**
 * Enable sequential-key array discard on an internally-owned `UpdateDecoderV2` instance that is
 * never exposed to external callers.
 *
 * @param {UpdateDecoderV2} decoder
 * @private
 */
export const enableV2KeyDiscard = decoder => {
  decoder._keyCount = decoder.keys.length
  decoder._discardKeys = true
}

/**
 * Reset an internally-owned `UpdateDecoderV1` instance in place to decode the next `Uint8Array`
 * in a streaming batch without reallocating `Decoder` / `UpdateDecoderV1` wrappers. Preserves
 * `_keyCache` across updates (entries are content-verified before reuse).
 *
 * @param {UpdateDecoderV1} dec
 * @param {Uint8Array} update
 * @private
 */
export const resetUpdateDecoderV1 = (dec, update) => {
  dec.restDecoder.arr = update
  dec.restDecoder.pos = 0
  dec._cfObjCache = null
  dec._cfObjCacheSize = 0
  dec._cfObjArr = null
}

/**
 * Scrub all input-buffer references from a pooled `UpdateDecoderV1` before returning it to
 * the module pool so incoming `Uint8Array.buffer`s can be reclaimed immediately by GC.
 *
 * @param {UpdateDecoderV1} dec
 * @private
 */
export const scrubUpdateDecoderV1 = dec => {
  dec.restDecoder.arr = EMPTY_UINT8ARRAY
  dec.restDecoder.pos = 0
  dec._cfObjCache = null
  dec._cfObjCacheSize = 0
  dec._cfObjArr = null
}

const SUBSTREAM_POOL_SLOTS = 9
const SUBSTREAM_POOL_MAX_LEN = 64

/**
 * Reusable exact-length small sub-stream view pool for internally-owned streaming `UpdateDecoderV2`
 * instances inside `mergeUpdatesV2`. Eliminates per-update `Uint8Array.subarray` wrapper
 * allocations for sub-streams `<= 64` bytes while preserving exact `arr.length` bounds checking
 * and V2 OOM budget accounting. Never exposed outside `mergeUpdatesV2`.
 *
 * @typedef {{ buf: Uint8Array, views: Array<Array<Uint8Array | null> | null> }} SubStreamPool
 */

/**
 * @return {SubStreamPool}
 * @private
 */
export const createSubStreamPool = () => ({
  buf: new Uint8Array(SUBSTREAM_POOL_SLOTS * SUBSTREAM_POOL_MAX_LEN),
  views: new Array(SUBSTREAM_POOL_SLOTS).fill(null)
})

/**
 * Read a length-prefixed V2 sub-stream into a pooled exact-length view when `pool !== null` and
 * `1 <= len <= SUBSTREAM_POOL_MAX_LEN`, falling back to `EMPTY_UINT8ARRAY` (`len === 0`) or
 * `arr.subarray(start, start + len)` (`len > SUBSTREAM_POOL_MAX_LEN`).
 *
 * @param {decoding.Decoder} decoder
 * @param {SubStreamPool | null} pool
 * @param {number} slot
 * @return {Uint8Array}
 */
const readPooledSubStream = (decoder, pool, slot) => {
  const pos = decoder.pos
  const arr = decoder.arr
  let len = 0
  let start = 0
  if (pos < arr.length) {
    const b0 = arr[pos]
    if (b0 === 0) {
      decoder.pos = pos + 1
      return EMPTY_UINT8ARRAY
    }
    if (b0 < 128) {
      start = pos + 1
      if (b0 > arr.length - start) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos = start + b0
      len = b0
    } else {
      len = readSafeVarUint(decoder)
      start = decoder.pos
      if (len > arr.length - start) {
        throw error.create('Unexpected end of array')
      }
      decoder.pos = start + len
      if (len === 0) {
        return EMPTY_UINT8ARRAY
      }
    }
  } else {
    len = readSafeVarUint(decoder)
    start = decoder.pos
    if (len > arr.length - start) {
      throw error.create('Unexpected end of array')
    }
    decoder.pos = start + len
    if (len === 0) {
      return EMPTY_UINT8ARRAY
    }
  }
  if (pool !== null && len <= SUBSTREAM_POOL_MAX_LEN) {
    let slotViews = pool.views[slot]
    if (slotViews === null) {
      slotViews = new Array(SUBSTREAM_POOL_MAX_LEN + 1).fill(null)
      pool.views[slot] = slotViews
    }
    let dst = slotViews[len]
    if (dst === null) {
      const base = slot * SUBSTREAM_POOL_MAX_LEN
      dst = pool.buf.subarray(base, base + len)
      slotViews[len] = dst
    }
    for (let k = 0; k < len; k++) {
      dst[k] = arr[start + k]
    }
    return dst
  }
  return arr.subarray(start, start + len)
}

/**
 * Reset an internally-owned `UpdateDecoderV2` instance in place to decode the next `Uint8Array`
 * in a streaming batch without reallocating its 9 sub-decoder objects or `keys` array.
 * Preserves `_keyCache` across updates (entries are content-verified before reuse).
 * When `subPool` is provided (streaming `mergeUpdatesV2`), small sub-streams (`<= 64` bytes)
 * reuse exact-length pooled views instead of allocating per-update `Uint8Array.subarray` wrappers.
 * When `allowRawStr` is true and the V2 string table is `>= 256` UTF-8 bytes, defers decoding
 * `stringDecoder.str` so slices decode once straight to flat strings (validated per slice and on
 * any unread tail via `validateRemainingRawUtf8`).
 *
 * @param {UpdateDecoderV2} dec
 * @param {Uint8Array} update
 * @param {SubStreamPool | null} [subPool=null]
 * @param {boolean} [allowRawStr=false]
 * @param {boolean} [checkAscii=false]
 * @private
 */
export const resetUpdateDecoderV2 = (dec, update, subPool = null, allowRawStr = false, checkAscii = false) => {
  const rest = dec.restDecoder
  rest.arr = update
  rest.pos = 0
  dec.resetDsCurVal()
  dec.keys.length = 0
  dec._keyCount = 0
  dec._discardKeys = false
  dec._cfObjCache = null
  dec._cfObjCacheSize = 0
  dec._cfObjArr = null
  dec._rawStrMode = false
  dec._rawStrAscii = false
  dec._rawStrArr = EMPTY_UINT8ARRAY
  dec._rawStrPos = 0
  dec._rawStrEnd = 0
  dec._rawPendingLowSurr = 0
  if (readSafeVarUint(rest) !== 0) { // feature flag - only version 0 is supported
    throw error.unexpectedCase()
  }
  const kc = dec.keyClockDecoder
  kc.arr = readPooledSubStream(rest, subPool, 0); kc.pos = 0; kc.s = 0; kc.count = 0; kc.diff = 0
  const cl = dec.clientDecoder
  cl.arr = readPooledSubStream(rest, subPool, 1); cl.pos = 0; cl.s = 0; cl.count = 0
  const lc = dec.leftClockDecoder
  lc.arr = readPooledSubStream(rest, subPool, 2); lc.pos = 0; lc.s = 0; lc.count = 0; lc.diff = 0
  const rc = dec.rightClockDecoder
  rc.arr = readPooledSubStream(rest, subPool, 3); rc.pos = 0; rc.s = 0; rc.count = 0; rc.diff = 0
  const inf = dec.infoDecoder
  inf.arr = readPooledSubStream(rest, subPool, 4); inf.pos = 0; inf.s = null; inf.count = 0
  const sd = dec.stringDecoder
  const sdec = sd.decoder
  const pos = rest.pos
  const arr = rest.arr
  if (pos + 1 < arr.length && arr[pos] === 1 && arr[pos + 1] === 0) {
    rest.pos = pos + 2
    sdec.arr = EMPTY_UINT8ARRAY
    sdec.pos = 0
    sdec.s = 0
    sdec.count = 0
    sd.str = ''
  } else {
    const sub = readPooledSubStream(rest, subPool, 5)
    sdec.arr = sub
    sdec.pos = 0
    sdec.s = 0
    sdec.count = 0
    if (allowRawStr) {
      const strByteLen = readSafeVarUint(sdec)
      const bStart = sdec.pos
      if (strByteLen > sub.length - bStart) {
        throw error.create('Unexpected end of array')
      }
      if (strByteLen >= 256) {
        const bEnd = bStart + strByteLen
        sdec.pos = bEnd
        dec._rawStrMode = true
        dec._rawStrArr = sub
        dec._rawStrPos = bStart
        dec._rawStrEnd = bEnd
        dec._rawPendingLowSurr = 0
        sd.str = ''
        if (checkAscii) {
          let p = bStart
          while (p + 7 < bEnd && (sub[p] | sub[p + 1] | sub[p + 2] | sub[p + 3] | sub[p + 4] | sub[p + 5] | sub[p + 6] | sub[p + 7]) < 0x80) {
            p += 8
          }
          while (p < bEnd && sub[p] < 0x80) {
            p++
          }
          dec._rawStrAscii = p === bEnd
        }
      } else {
        sdec.pos = 0
        sd.str = readFastVarString(sdec)
      }
    } else {
      sd.str = readFastVarString(sdec)
    }
    if (!(sdec.pos >= 0)) {
      throw error.unexpectedCase()
    }
  }
  sd.spos = 0
  const pi = dec.parentInfoDecoder
  pi.arr = readPooledSubStream(rest, subPool, 6); pi.pos = 0; pi.s = null; pi.count = 0
  const tr = dec.typeRefDecoder
  tr.arr = readPooledSubStream(rest, subPool, 7); tr.pos = 0; tr.s = 0; tr.count = 0
  const ln = dec.lenDecoder
  ln.arr = readPooledSubStream(rest, subPool, 8); ln.pos = 0; ln.s = 0; ln.count = 0
}

/**
 * Scrub all input-buffer, sub-stream, key-table, and decoded-string references from a pooled
 * `UpdateDecoderV2` (including after a partial/throwing header reset) so incoming `Uint8Array`
 * buffers and V2 string tables are immediately reclaimable before `ydoc.transact` runs.
 *
 * @param {UpdateDecoderV2} dec
 * @private
 */
export const scrubUpdateDecoderV2 = dec => {
  dec.restDecoder.arr = EMPTY_UINT8ARRAY
  dec.restDecoder.pos = 0
  dec.resetDsCurVal()
  dec.keys.length = 0
  dec._keyCount = 0
  dec._discardKeys = false
  dec._cfObjCache = null
  dec._cfObjCacheSize = 0
  dec._cfObjArr = null
  dec._rawStrMode = false
  dec._rawStrAscii = false
  dec._rawStrArr = EMPTY_UINT8ARRAY
  dec._rawStrPos = 0
  dec._rawStrEnd = 0
  dec._rawPendingLowSurr = 0
  dec.keyClockDecoder.arr = EMPTY_UINT8ARRAY
  dec.clientDecoder.arr = EMPTY_UINT8ARRAY
  dec.leftClockDecoder.arr = EMPTY_UINT8ARRAY
  dec.rightClockDecoder.arr = EMPTY_UINT8ARRAY
  dec.infoDecoder.arr = EMPTY_UINT8ARRAY
  dec.stringDecoder.decoder.arr = EMPTY_UINT8ARRAY
  dec.stringDecoder.str = ''
  dec.stringDecoder.spos = 0
  dec.parentInfoDecoder.arr = EMPTY_UINT8ARRAY
  dec.typeRefDecoder.arr = EMPTY_UINT8ARRAY
  dec.lenDecoder.arr = EMPTY_UINT8ARRAY
}
