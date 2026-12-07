import * as buffer from 'lib0/buffer'
import * as decoding from 'lib0/decoding'
import * as error from 'lib0/error'
import * as math from 'lib0/math'
import * as number from 'lib0/number'
import * as string from 'lib0/string'

import { ID, createID } from './ID.js'

const _defaultStringDecoderRead = decoding.StringDecoder.prototype.read
const _defaultUintOptRleDecoderRead = decoding.UintOptRleDecoder.prototype.read
const _defaultRleDecoderRead = decoding.RleDecoder.prototype.read

/**
 * Little-endian Node `Buffer` capability check (zero-dep, browser/Deno/big-endian safe).
 * Provides a single reusable 8 KiB (4,096 UTF-16 code unit) scratch buffer for single-pass
 * RFC 3629 UTF-8 decoding in `readRawStringSlice`, avoiding double-scanning, `Uint8Array#subarray`
 * allocations, and per-slice WebIDL `TextDecoder` crossings while producing flat, unpinned V8
 * strings with zero `SlicedString` retention.
 */
const _isLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
/** @type {Buffer | null} */
const _nodeUcs2Buf = (
  _isLittleEndian &&
  typeof Buffer !== 'undefined' &&
  typeof Buffer.allocUnsafeSlow === 'function' &&
  typeof Buffer.from === 'function' &&
  typeof Buffer.prototype.toString === 'function'
)
  ? Buffer.allocUnsafeSlow(8192)
  : null
/** @type {Uint16Array | null} */
const _nodeUcs2View = _nodeUcs2Buf !== null
  ? new Uint16Array(_nodeUcs2Buf.buffer, _nodeUcs2Buf.byteOffset, 4096)
  : null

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
  const str = string.decodeUtf8(arr.subarray(pos, pos + len))
  decoder.pos = pos + len
  return str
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
 * @param {{ _keyCache: Array<string> | null, _keyCacheDirty: boolean }} owner
 * @return {string}
 */
const readInternedVarKey = (decoder, owner) => {
  if (decoder.arr.length < 256) {
    return readFastVarString(decoder)
  }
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
      owner._keyCacheDirty = true
      decoder.pos = pos + len
      return str
    }
  }
  const str = string.decodeUtf8(arr.subarray(pos, pos + len))
  decoder.pos = pos + len
  return str
}

/**
 * @typedef {{
 *   restDecoder: decoding.Decoder,
 *   _keyCache: Array<string> | null,
 *   _keyCacheDirty: boolean,
 *   _strCache: Array<string> | null,
 *   _strHashes: Int32Array | null,
 *   _strCacheSetMask: number,
 *   _strCacheDirty: boolean,
 *   _strLast: string,
 *   _strLastHash: number
 * }} StringInternOwner
 */

/**
 * Maximum pure-ASCII byte/code-unit length interned by `UpdateDecoderV1/V2.readString()`
 * (`0` disables `readString()` interning while keeping `parentSub` & `_readSafeAny` active).
 */
const CONTENT_STR_INTERN_MAX = 32

/**
 * Maximum pure-ASCII byte length interned for `_readSafeAny` string values (tag 119).
 * Covers 36-byte UUIDs, 40-byte SHA-1 hex strings, and short structured payload tags.
 */
const ANY_STR_INTERN_MAX = 48

/**
 * Maximum pure-ASCII byte/code-unit length interned for `BlockSet.js` structural identifiers
 * (`parentSub` and root `parent` key).
 */
const PARENT_SUB_INTERN_MAX = 64

/**
 * Choose a strictly bounded power-of-2 2-way Hot/Probation table size (`0` for `< 256 B` tiny
 * incremental updates so they stay zero-allocation on `_strLast`, or `128..32768` slots, i.e.
 * `64..16384` sets x 2 ways) proportional to input update byte length.
 *
 * @param {number} byteLen
 * @return {number}
 */
const getStrCacheSlots = byteLen => {
  if (!(byteLen >= 256)) return 0
  if (byteLen < 4096) return 128
  if (byteLen < 65536) return 512
  if (byteLen < 524288) return 1024
  if (byteLen < 2097152) return 2048
  if (byteLen < 4194304) return 4096
  if (byteLen < 8388608) return 8192
  if (byteLen < 16777216) return 16384
  return 32768
}

/**
 * Wipe all cached strings on `dec` for reuse on a new update of length `nextByteLen`
 * (reusing `<= 1024`-slot tables in place via dirty-gated `.fill('')` to avoid nursery churn
 * in streaming `mergeUpdates`, and dropping larger or mismatched tables).
 *
 * @param {StringInternOwner} dec
 * @param {number} nextByteLen
 */
const resetInternCaches = (dec, nextByteLen) => {
  if (dec._keyCacheDirty) {
    if (dec._keyCache !== null) {
      dec._keyCache.fill('')
    }
    dec._keyCacheDirty = false
  }
  const sc = dec._strCache
  if (sc !== null) {
    if (sc.length <= 1024 && sc.length === getStrCacheSlots(nextByteLen)) {
      if (dec._strCacheDirty) {
        sc.fill('')
        if (dec._strHashes !== null) {
          dec._strHashes.fill(0)
        }
        dec._strCacheDirty = false
      }
    } else {
      dec._strCache = null
      dec._strHashes = null
      dec._strCacheSetMask = 0
      dec._strCacheDirty = false
    }
  }
  dec._strLast = ''
  dec._strLastHash = 0
}

/**
 * Release all interning cache references on a pooled decoder so idle decoders retain zero
 * decoded strings and zero cache arrays.
 *
 * @param {StringInternOwner} dec
 */
const scrubInternCaches = dec => {
  if (dec._keyCache !== null) {
    dec._keyCache = null
  }
  dec._keyCacheDirty = false
  if (dec._strCache !== null) {
    dec._strCache = null
    dec._strHashes = null
    dec._strCacheSetMask = 0
  }
  dec._strCacheDirty = false
  dec._strLast = ''
  dec._strLastHash = 0
}

/**
 * Fast single-pass ASCII decode + verification for `2 <= len <= 64` bytes in `arr[pos..pos+len)`:
 * returns a flat unpinned ASCII string if every byte is `< 0x80`, or `null` if any byte is
 * non-ASCII (`>= 0x80`) so the caller can fall back to full UTF-8 decoding.
 *
 * @param {Uint8Array} arr
 * @param {number} pos
 * @param {number} len
 * @return {string | null}
 */
const tryDecodeAsciiBytes = (arr, pos, len) => {
  if (len <= 4) {
    if (len === 2) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      return (b0 | b1) < 0x80 ? String.fromCharCode(b0, b1) : null
    }
    if (len === 3) {
      const b0 = arr[pos]
      const b1 = arr[pos + 1]
      const b2 = arr[pos + 2]
      return (b0 | b1 | b2) < 0x80 ? String.fromCharCode(b0, b1, b2) : null
    }
    const b0 = arr[pos]
    const b1 = arr[pos + 1]
    const b2 = arr[pos + 2]
    const b3 = arr[pos + 3]
    return (b0 | b1 | b2 | b3) < 0x80 ? String.fromCharCode(b0, b1, b2, b3) : null
  }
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
  return mask < 0x80 ? String.fromCharCode.apply(null, buf) : null
}

/**
 * Cold initialization path for byte-backed 2-way Hot/Probation ASCII string interning:
 * avoids allocating `_strCache` on single-string or 2-identical-string updates by staging the
 * first seen string in `_strLast`, then lazily allocating a packed `PACKED_ELEMENTS` table and
 * parallel `Int32Array` hash-tag table on the second distinct eligible string.
 * Returns `null` if `arr[pos..pos+len)` contains any non-ASCII byte (`>= 0x80`).
 *
 * @param {StringInternOwner} owner
 * @param {Uint8Array} arr
 * @param {number} pos
 * @param {number} len
 * @param {number} budgetLen
 * @return {string | null}
 */
const internAsciiBytesCold = (owner, arr, pos, len, budgetLen) => {
  const first = owner._strLast
  if (first.length === 0) {
    const str = tryDecodeAsciiBytes(arr, pos, len)
    if (str === null) return null
    owner._strLast = str
    return str
  }
  if (first.length === len && first.charCodeAt(0) === arr[pos]) {
    let match = true
    for (let i = 1; i < len; i++) {
      if (first.charCodeAt(i) !== arr[pos + i]) {
        match = false
        break
      }
    }
    if (match) {
      return first
    }
  }
  const str = tryDecodeAsciiBytes(arr, pos, len)
  if (str === null) return null
  const restArr = owner.restDecoder !== null && owner.restDecoder !== undefined ? owner.restDecoder.arr : null
  const restLen = restArr !== null && restArr !== undefined ? restArr.length : 0
  const slots = getStrCacheSlots(Math.min(restLen, budgetLen))
  if (slots === 0) {
    owner._strLast = str
    return str
  }
  /** @type {Array<string>} */
  const cache = new Array(slots).fill('')
  const hashes = new Int32Array(slots)
  const setMask = (slots >>> 1) - 1
  owner._strCache = cache
  owner._strHashes = hashes
  owner._strCacheSetMask = setMask
  owner._strCacheDirty = true
  const fh = hashStr32(first, 0, first.length)
  const fIdx = ((fh ^ (fh >>> 10)) & setMask) << 1
  cache[fIdx] = first
  hashes[fIdx] = fh
  owner._strLast = ''
  owner._strLastHash = 0
  const h = hashBytes32(arr, pos, len)
  const idx = ((h ^ (h >>> 10)) & setMask) << 1
  if (cache[idx].length === 0) {
    cache[idx] = str
    hashes[idx] = h
  } else {
    cache[idx | 1] = str
    hashes[idx | 1] = h
  }
  return str
}

/**
 * Compute a fast 32-bit full-content hash over `len` (`>= 2`) bytes in `arr[pos..pos+len)`
 * processing 4 bytes per step so every byte contributes with minimal serial dependency.
 *
 * @param {Uint8Array} arr
 * @param {number} pos
 * @param {number} len
 * @return {number}
 */
const hashBytes32 = (arr, pos, len) => {
  let h = len
  let p = pos
  const end4 = pos + (len & ~3)
  while (p < end4) {
    h = Math.imul(h ^ (arr[p] | (arr[p + 1] << 8) | (arr[p + 2] << 16) | (arr[p + 3] << 24)), 0x9e3779b1)
    p += 4
  }
  const rem = len & 3
  if (rem > 0) {
    let tail = arr[p]
    if (rem > 1) {
      tail |= arr[p + 1] << 8
      if (rem > 2) tail |= arr[p + 2] << 16
    }
    h = Math.imul(h ^ tail, 0x9e3779b1)
  }
  return Math.imul(h ^ (h >>> 16), 0x85ebca6b)
}

/**
 * Compute the identical 32-bit full-content hash over `len` (`>= 2`) ASCII code units in
 * `str[spos..spos+len)` (matches `hashBytes32` bit-for-bit on all pure-ASCII strings).
 *
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {number}
 */
const hashStr32 = (str, spos, len) => {
  let h = len
  let p = spos
  const end4 = spos + (len & ~3)
  while (p < end4) {
    h = Math.imul(h ^ (str.charCodeAt(p) | (str.charCodeAt(p + 1) << 8) | (str.charCodeAt(p + 2) << 16) | (str.charCodeAt(p + 3) << 24)), 0x9e3779b1)
    p += 4
  }
  const rem = len & 3
  if (rem > 0) {
    let tail = str.charCodeAt(p)
    if (rem > 1) {
      tail |= str.charCodeAt(p + 1) << 8
      if (rem > 2) tail |= str.charCodeAt(p + 2) << 16
    }
    h = Math.imul(h ^ tail, 0x9e3779b1)
  }
  return Math.imul(h ^ (h >>> 16), 0x85ebca6b)
}

/**
 * Look up or decode-and-insert `len` (`2 <= len <= 64`) bytes `arr[pos..pos+len)` in `owner`'s
 * 2-way Hot/Probation (SLRU-2) ASCII interning cache using a 4-byte-chunk 32-bit hash +
 * `Int32Array` hash-tag guard:
 * - On HIT: single byte-equality pass against the already-verified ASCII cached string (zero
 *   ASCII pre-scan, zero `_charCodePool` copy, zero string allocation).
 * - On MISS: two integer compares reject immediately, then `tryDecodeAsciiBytes` does a single
 *   pass (copy + `< 0x80` check) and returns `null` if any byte is `>= 0x80`.
 *
 * @param {StringInternOwner} owner
 * @param {Uint8Array} arr
 * @param {number} pos
 * @param {number} len
 * @param {number} budgetLen
 * @return {string | null}
 */
const tryInternAsciiBytes = (owner, arr, pos, len, budgetLen) => {
  const cache = owner._strCache
  if (cache !== null) {
    const h = hashBytes32(arr, pos, len)
    const hashes = /** @type {Int32Array} */ (owner._strHashes)
    const idx = ((h ^ (h >>> 10)) & owner._strCacheSetMask) << 1
    if (hashes[idx] === h) {
      const c0 = cache[idx]
      if (c0.length === len) {
        let match = true
        for (let i = 0; i < len; i++) {
          if (c0.charCodeAt(i) !== arr[pos + i]) {
            match = false
            break
          }
        }
        if (match) {
          return c0
        }
      }
    }
    const idx1 = idx | 1
    if (hashes[idx1] === h) {
      const c1 = cache[idx1]
      if (c1.length === len) {
        let match = true
        for (let i = 0; i < len; i++) {
          if (c1.charCodeAt(i) !== arr[pos + i]) {
            match = false
            break
          }
        }
        if (match) {
          cache[idx1] = cache[idx]
          hashes[idx1] = hashes[idx]
          cache[idx] = c1
          hashes[idx] = h
          return c1
        }
      }
    }
    const str = tryDecodeAsciiBytes(arr, pos, len)
    if (str === null) return null
    if (cache[idx].length === 0) {
      cache[idx] = str
      hashes[idx] = h
    } else {
      cache[idx1] = str
      hashes[idx1] = h
    }
    owner._strCacheDirty = true
    return str
  }
  return internAsciiBytesCold(owner, arr, pos, len, budgetLen)
}

/**
 * Single-pass ASCII verification + unpinned flat slice materialization for `str[spos..spos+len)`
 * (`2 <= len <= 64`). Returns `null` if any code unit is `>= 0x80`.
 *
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {string | null}
 */
const tryFlatAsciiSlice = (str, spos, len) => {
  if (len < 13) {
    let mask = 0
    for (let i = 0; i < len; i++) {
      mask |= str.charCodeAt(spos + i)
    }
    return mask < 0x80 ? str.slice(spos, spos + len) : null
  }
  let buf = _charCodePool[len]
  if (buf === undefined) {
    buf = []
    for (let i = 0; i < len; i++) buf.push(0)
    _charCodePool[len] = buf
  }
  let mask = 0
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(spos + i)
    buf[i] = c
    mask |= c
  }
  return mask < 0x80 ? String.fromCharCode.apply(null, buf) : null
}

/**
 * Cold initialization path for string-backed (`UpdateDecoderV2` non-raw mode) 2-way
 * Hot/Probation ASCII interning. Returns `null` if any code unit is `>= 0x80`.
 *
 * @param {StringInternOwner} owner
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {string | null}
 */
const internAsciiStrCold = (owner, str, spos, len) => {
  const first = owner._strLast
  if (first.length === 0) {
    const out = tryFlatAsciiSlice(str, spos, len)
    if (out === null) return null
    owner._strLast = out
    return out
  }
  if (first.length === len && first.charCodeAt(0) === str.charCodeAt(spos)) {
    let match = true
    for (let i = 1; i < len; i++) {
      if (first.charCodeAt(i) !== str.charCodeAt(spos + i)) {
        match = false
        break
      }
    }
    if (match) {
      return first
    }
  }
  const out = tryFlatAsciiSlice(str, spos, len)
  if (out === null) return null
  const restArr = owner.restDecoder !== null && owner.restDecoder !== undefined ? owner.restDecoder.arr : null
  const restLen = restArr !== null && restArr !== undefined ? restArr.length : 0
  const strBudget = (str.length - spos) * 2
  const slots = getStrCacheSlots(Math.min(restLen, strBudget))
  if (slots === 0) {
    owner._strLast = out
    return out
  }
  /** @type {Array<string>} */
  const cache = new Array(slots).fill('')
  const hashes = new Int32Array(slots)
  const setMask = (slots >>> 1) - 1
  owner._strCache = cache
  owner._strHashes = hashes
  owner._strCacheSetMask = setMask
  owner._strCacheDirty = true
  const fh = hashStr32(first, 0, first.length)
  const fIdx = ((fh ^ (fh >>> 10)) & setMask) << 1
  cache[fIdx] = first
  hashes[fIdx] = fh
  owner._strLast = ''
  owner._strLastHash = 0
  const h = hashStr32(str, spos, len)
  const idx = ((h ^ (h >>> 10)) & setMask) << 1
  if (cache[idx].length === 0) {
    cache[idx] = out
    hashes[idx] = h
  } else {
    cache[idx | 1] = out
    hashes[idx | 1] = h
  }
  return out
}

/**
 * Look up or materialize-and-insert `len` (`2 <= len <= 64`) code units `str[spos..spos+len)`
 * in `owner`'s 2-way Hot/Probation ASCII interning cache. Returns `null` if any code unit is
 * `>= 0x80` (non-ASCII / lone surrogate) so the caller delegates to the exact non-ASCII path.
 *
 * @param {StringInternOwner} owner
 * @param {string} str
 * @param {number} spos
 * @param {number} len
 * @return {string | null}
 */
const tryInternAsciiStr = (owner, str, spos, len) => {
  const cache = owner._strCache
  if (cache !== null) {
    const h = hashStr32(str, spos, len)
    const hashes = /** @type {Int32Array} */ (owner._strHashes)
    const idx = ((h ^ (h >>> 10)) & owner._strCacheSetMask) << 1
    if (hashes[idx] === h) {
      const c0 = cache[idx]
      if (c0.length === len) {
        let match = true
        for (let i = 0; i < len; i++) {
          if (c0.charCodeAt(i) !== str.charCodeAt(spos + i)) {
            match = false
            break
          }
        }
        if (match) {
          return c0
        }
      }
    }
    const idx1 = idx | 1
    if (hashes[idx1] === h) {
      const c1 = cache[idx1]
      if (c1.length === len) {
        let match = true
        for (let i = 0; i < len; i++) {
          if (c1.charCodeAt(i) !== str.charCodeAt(spos + i)) {
            match = false
            break
          }
        }
        if (match) {
          cache[idx1] = cache[idx]
          hashes[idx1] = hashes[idx]
          cache[idx] = c1
          hashes[idx] = h
          return c1
        }
      }
    }
    const out = tryFlatAsciiSlice(str, spos, len)
    if (out === null) return null
    if (cache[idx].length === 0) {
      cache[idx] = out
      hashes[idx] = h
    } else {
      cache[idx1] = out
      hashes[idx1] = h
    }
    owner._strCacheDirty = true
    return out
  }
  return internAsciiStrCold(owner, str, spos, len)
}

/**
 * Read a length-prefixed UTF-8 string from `decoder`, interning verified pure-ASCII strings of
 * length `2..maxLen` (`maxLen <= 64`) in `owner`'s bounded 2-way Hot/Probation cache and
 * returning flat strings with zero `Uint8Array` pinning. Single-byte ASCII (`len === 1`) uses
 * V8's built-in single-char table without polluting the cache.
 *
 * @param {decoding.Decoder} decoder
 * @param {StringInternOwner} owner
 * @param {number} maxLen
 * @return {string}
 */
const readInternedVarString = (decoder, owner, maxLen) => {
  const len = readSafeVarUint(decoder)
  if (len === 0) {
    return ''
  }
  const pos = decoder.pos
  const arr = decoder.arr
  if (len > arr.length - pos) {
    throw error.create('Unexpected end of array')
  }
  if (len === 1) {
    const b0 = arr[pos]
    if (b0 < 0x80) {
      decoder.pos = pos + 1
      return String.fromCharCode(b0)
    }
  } else if (maxLen >= 2 && len >= 2 && len <= maxLen) {
    if (arr[pos] < 0x80) {
      const res = owner._strCache !== null
        ? tryInternAsciiBytes(owner, arr, pos, len, arr.length - pos)
        : internAsciiBytesCold(owner, arr, pos, len, arr.length - pos)
      if (res !== null) {
        decoder.pos = pos + len
        return res
      }
    }
  } else if (len <= 64 && arr[pos] < 0x80) {
    const res = tryDecodeAsciiBytes(arr, pos, len)
    if (res !== null) {
      decoder.pos = pos + len
      return res
    }
  }
  const str = string.decodeUtf8(arr.subarray(pos, pos + len))
  decoder.pos = pos + len
  return str
}

/**
 * Guarded replacement for `lib0/decoding.readAny` with EOF checks, tag validation,
 * container-length bounds checks, and nesting depth limits.
 *
 * @param {decoding.Decoder} decoder
 * @param {number} maxDepth
 * @param {number} depth
 * @param {StringInternOwner | null} owner
 * @return {any}
 */
const _readSafeAny = (decoder, maxDepth, depth, owner) => {
  const pos = decoder.pos
  const arr = decoder.arr
  if (pos >= arr.length) {
    throw error.create('Unexpected end of array')
  }
  const tag = arr[pos]
  decoder.pos = pos + 1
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
      return owner !== null ? readInternedVarString(decoder, owner, ANY_STR_INTERN_MAX) : readFastVarString(decoder)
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
     * Whether `_keyCache` has received writes since the last reset/scrub.
     * @type {boolean}
     */
    this._keyCacheDirty = false
    /**
     * Lazily allocated 2-way Hot/Probation (SLRU-2) packed ASCII string interning cache
     * (`''`-sentinel, even = hot way 0, odd = probation way 1), cleared on reset/scrub.
     * @type {Array<string> | null}
     */
    this._strCache = null
    /**
     * Parallel 32-bit hash tags for `_strCache` enabling 2-compare miss short-circuiting.
     * @type {Int32Array | null}
     */
    this._strHashes = null
    /**
     * Bitmask `(numSets - 1)` for `_strCache` (`0` when `_strCache === null`).
     * @type {number}
     */
    this._strCacheSetMask = 0
    /**
     * Whether `_strCache` has received writes since the last reset/scrub.
     * @type {boolean}
     */
    this._strCacheDirty = false
    /**
     * 1-slot staging string avoiding `_strCache` array allocation on 1-string / 2-identical updates.
     * @type {string}
     */
    this._strLast = ''
    /**
     * Cached 32-bit hash of `_strLast`.
     * @type {number}
     */
    this._strLastHash = 0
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
    return (CONTENT_STR_INTERN_MAX > 0 && isStandardRestDecoder(this))
      ? readInternedVarString(this.restDecoder, this, CONTENT_STR_INTERN_MAX)
      : readFastVarString(this.restDecoder)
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
    return _readSafeAny(this.restDecoder, 128, 0, isStandardRestDecoder(this) ? this : null)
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
    return isStandardRestDecoder(this) ? readInternedVarKey(this.restDecoder, this) : readFastVarString(this.restDecoder)
  }
}

const _defaultReadStringV1 = UpdateDecoderV1.prototype.readString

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
/**
 * Single-pass RFC 3629 UTF-8 validator & decoder for `readRawStringSlice` on little-endian Node
 * runtimes (`_nodeUcs2Buf !== null`), writing UTF-16 code units into the static 4,096-unit
 * scratch buffer and materializing flat, unpinned strings via `toString('utf16le', ...)` (or
 * `toString('latin1', ...)` on verified pure-ASCII chunks).
 *
 * Maintains strong exception safety (`dec._rawStrPos` and `dec._rawPendingLowSurr` are updated
 * only after all bytes in the slice are validated) and exact surrogate-split / BOM / fatal
 * `TypeError` parity with `TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`.
 *
 * @param {UpdateDecoderV2} dec
 * @param {number} len
 * @return {string}
 */
const readRawStringSliceNode = (dec, len) => {
  if (len === 0) {
    return ''
  }
  if (!(len > 0)) {
    throw error.create('Unexpected end of array')
  }
  const arr = dec._rawStrArr
  const bEnd = dec._rawStrEnd
  const rawBuf = dec._rawStrBuf
  const u16Buf = /** @type {Buffer} */ (_nodeUcs2Buf)
  const u16 = /** @type {Uint16Array} */ (_nodeUcs2View)
  let prefix = ''
  let rem = len
  if (dec._rawPendingLowSurr !== 0) {
    prefix = String.fromCharCode(dec._rawPendingLowSurr)
    rem--
    if (rem === 0) {
      dec._rawPendingLowSurr = 0
      return prefix
    }
  }
  const bStart = dec._rawStrPos
  let bPos = bStart
  let nextPendingLowSurr = 0
  let out = ''
  while (rem > 0) {
    const chunk = rem > 4096 ? 4096 : rem
    const chunkP0 = bPos
    let o = 0
    while (o < chunk) {
      if (bPos >= bEnd) {
        throw error.create('Unexpected end of array')
      }
      let b0 = arr[bPos]
      if (b0 < 0x80) {
        let lim = bPos + (chunk - o)
        if (lim > bEnd) lim = bEnd
        while (bPos < lim) {
          const c = arr[bPos]
          if (c >= 0x80) break
          u16[o++] = c
          bPos++
        }
      } else if (b0 >= 0xE1 && b0 <= 0xEF && b0 !== 0xED) {
        if (bPos + 2 >= bEnd) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        do {
          const b1 = arr[bPos + 1]
          const b2 = arr[bPos + 2]
          if ((((b1 ^ 0x80) | (b2 ^ 0x80)) & 0xC0) !== 0) {
            string.decodeUtf8(arr.subarray(bStart, bEnd))
            throw new TypeError('The encoded data was not valid for encoding utf-8')
          }
          u16[o++] = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F)
          bPos += 3
          if (o >= chunk || bPos + 2 >= bEnd) break
          b0 = arr[bPos]
        } while (b0 >= 0xE1 && b0 <= 0xEF && b0 !== 0xED)
      } else if (b0 === 0xE0 || b0 === 0xED) {
        if (bPos + 2 >= bEnd) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const b1 = arr[bPos + 1]
        const b2 = arr[bPos + 2]
        if (
          (((b1 ^ 0x80) | (b2 ^ 0x80)) & 0xC0) !== 0 ||
          (b0 === 0xE0 ? b1 < 0xA0 : b1 > 0x9F)
        ) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        u16[o++] = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F)
        bPos += 3
      } else if (b0 >= 0xC2 && b0 <= 0xDF) {
        if (bPos + 1 >= bEnd) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const b1 = arr[bPos + 1]
        if ((b1 & 0xC0) !== 0x80) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        u16[o++] = ((b0 & 0x1F) << 6) | (b1 & 0x3F)
        bPos += 2
      } else if (b0 >= 0xF0 && b0 <= 0xF4) {
        if (bPos + 3 >= bEnd) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        const b1 = arr[bPos + 1]
        const b2 = arr[bPos + 2]
        const b3 = arr[bPos + 3]
        if (
          (((b2 ^ 0x80) | (b3 ^ 0x80)) & 0xC0) !== 0 ||
          (b0 === 0xF0 ? (b1 < 0x90 || b1 > 0xBF) : (b0 === 0xF4 ? (b1 < 0x80 || b1 > 0x8F) : (b1 & 0xC0) !== 0x80))
        ) {
          string.decodeUtf8(arr.subarray(bStart, bEnd))
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        if (o + 1 === chunk && rem > chunk) {
          // Astral code point straddles internal 4,096-unit chunk boundary; flush now and decode
          // both surrogates cleanly at the start of the next chunk.
          break
        }
        const adj = (((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F)) - 0x10000
        u16[o++] = 0xD800 + (adj >> 10)
        if (o < chunk) {
          u16[o++] = 0xDC00 + (adj & 0x3FF)
        } else {
          nextPendingLowSurr = 0xDC00 + (adj & 0x3FF)
        }
        bPos += 4
      } else {
        string.decodeUtf8(arr.subarray(bStart, bEnd))
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
    }
    const piece = (bPos - chunkP0 === o)
      ? (o <= 16
          ? decodeAsciiSlice(arr, chunkP0, o)
          : (rawBuf !== null ? rawBuf.toString('latin1', chunkP0, bPos) : string.decodeUtf8(arr.subarray(chunkP0, bPos))))
      : u16Buf.toString('utf16le', 0, o << 1)
    out = out.length === 0 ? piece : (out + piece)
    rem -= o
  }
  dec._rawPendingLowSurr = nextPendingLowSurr
  dec._rawStrPos = bPos
  return prefix.length === 0 ? out : (prefix + out)
}

/**
 * Decode `len` UTF-16 code units (`len > 0`) directly from `dec`'s raw V2 UTF-8 string table,
 * dispatching to the single-pass little-endian Node scratch-buffer decoder when available and
 * falling back to `TextDecoder` on other runtimes.
 *
 * @param {UpdateDecoderV2} dec
 * @param {number} len
 * @return {string}
 */
export const readRawStringSlice = (dec, len) => {
  if (len === 0) {
    return ''
  }
  if (!(len > 0)) {
    throw error.create('Unexpected end of array')
  }
  if (_nodeUcs2Buf !== null) {
    return readRawStringSliceNode(dec, len)
  }
  const arr = dec._rawStrArr
  const bEnd = dec._rawStrEnd
  let prefix = ''
  let rem = len
  if (dec._rawPendingLowSurr !== 0) {
    prefix = String.fromCharCode(dec._rawPendingLowSurr)
    rem--
    if (rem === 0) {
      dec._rawPendingLowSurr = 0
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
  // Because every non-ASCII branch advances >= 2 bytes per code unit (or 4 per 2),
  // bPos - bStart === sliceUnits holds iff every byte in [bStart, bPos) was verified < 0x80.
  const body = (bPos - bStart === sliceUnits && sliceUnits <= 64)
    ? decodeAsciiSlice(arr, bStart, sliceUnits)
    : string.decodeUtf8(arr.subarray(bStart, bPos))
  dec._rawPendingLowSurr = 0
  dec._rawStrPos = bPos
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

/**
 * Read `len` UTF-16 code units from `dec`'s V2 string stream (`_rawStrMode` or `stringDecoder.str`),
 * interning verified pure-ASCII slices of length `2..maxLen` (`maxLen <= 64`) in `dec`'s bounded
 * 2-way Hot/Probation cache while guaranteeing flat, unpinned strings and exact UTF-8/EOF/surrogate
 * parity.
 *
 * @param {UpdateDecoderV2} dec
 * @param {decoding.StringDecoder} strDec
 * @param {number} len
 * @param {number} maxLen
 * @return {string}
 */
const readV2StringSlice = (dec, strDec, len, maxLen) => {
  const spos = strDec.spos
  if (dec._rawStrMode) {
    if (typeof len !== 'number' || !(len >= 0) || (len <= 0x7fffffff ? (len | 0) !== len : !Number.isInteger(len))) {
      throw error.create('Unexpected end of array')
    }
    if (len === 0) {
      return ''
    }
    if (dec._rawPendingLowSurr === 0) {
      const bPos = dec._rawStrPos
      const arr = dec._rawStrArr
      if (len === 1) {
        if (bPos < dec._rawStrEnd) {
          const b0 = arr[bPos]
          if (b0 < 0x80) {
            dec._rawStrPos = bPos + 1
            strDec.spos = spos + 1
            return String.fromCharCode(b0)
          }
        }
      } else if (maxLen >= 2 && len >= 2 && len <= maxLen && bPos + len <= dec._rawStrEnd && arr[bPos] < 0x80) {
        const res = tryInternAsciiBytes(dec, arr, bPos, len, (dec._rawStrEnd - bPos) * 2)
        if (res !== null) {
          dec._rawStrPos = bPos + len
          strDec.spos = spos + len
          return res
        }
      }
    }
    const res = readRawStringSlice(dec, len)
    strDec.spos = spos + len
    return res
  }
  const str = strDec.str
  if (typeof len !== 'number' || !(len >= 0 && len <= str.length - spos) || (len | 0) !== len) {
    throw error.create('Unexpected end of array')
  }
  const end = spos + len
  strDec.spos = end
  if (len === 0) {
    return ''
  }
  if (len === 1) {
    return str.slice(spos, end)
  }
  if (maxLen >= 2 && len >= 2 && len <= maxLen && str.charCodeAt(spos) < 0x80) {
    const res = dec._strCache !== null
      ? tryInternAsciiStr(dec, str, spos, len)
      : internAsciiStrCold(dec, str, spos, len)
    if (res !== null) {
      return res
    }
  }
  if (len < 13 || (spos === 0 && end === str.length)) {
    return str.slice(spos, end)
  }
  return copyFlatStringSlice(str, spos, len)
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
     * Whether `_keyCache` has received writes since the last reset/scrub.
     * @type {boolean}
     */
    this._keyCacheDirty = false
    /**
     * Lazily allocated 2-way Hot/Probation (SLRU-2) packed ASCII string interning cache
     * (`''`-sentinel, even = hot way 0, odd = probation way 1), cleared on reset/scrub.
     * @type {Array<string> | null}
     */
    this._strCache = null
    /**
     * Parallel 32-bit hash tags for `_strCache` enabling 2-compare miss short-circuiting.
     * @type {Int32Array | null}
     */
    this._strHashes = null
    /**
     * Bitmask `(numSets - 1)` for `_strCache` (`0` when `_strCache === null`).
     * @type {number}
     */
    this._strCacheSetMask = 0
    /**
     * Whether `_strCache` has received writes since the last reset/scrub.
     * @type {boolean}
     */
    this._strCacheDirty = false
    /**
     * 1-slot staging string avoiding `_strCache` array allocation on 1-string / 2-identical updates.
     * @type {string}
     */
    this._strLast = ''
    /**
     * Cached 32-bit hash of `_strLast`.
     * @type {number}
     */
    this._strLastHash = 0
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
    /** @type {Buffer | null} */
    this._rawStrBuf = null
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
    return (this.infoDecoder.read === _defaultRleDecoderRead && this.infoDecoder.reader === decoding.readUint8)
      ? readRleUint8(this.infoDecoder)
      : this.infoDecoder.read()
  }

  /**
   * @return {string}
   */
  readString () {
    const strDec = this.stringDecoder
    if (strDec.read !== _defaultStringDecoderRead) {
      return strDec.read()
    }
    const stdLenDec = strDec.decoder.read === _defaultUintOptRleDecoderRead
    const len = stdLenDec
      ? readUintOptRle(strDec.decoder)
      : strDec.decoder.read()
    const maxLen = (
      stdLenDec &&
      strDec instanceof decoding.StringDecoder &&
      strDec.constructor === decoding.StringDecoder &&
      strDec.decoder instanceof decoding.UintOptRleDecoder &&
      strDec.decoder.constructor === decoding.UintOptRleDecoder
    )
      ? CONTENT_STR_INTERN_MAX
      : 0
    return readV2StringSlice(this, strDec, len, maxLen)
  }

  /**
   * @return {boolean}
   */
  readParentInfo () {
    const info = (this.parentInfoDecoder.read === _defaultRleDecoderRead && this.parentInfoDecoder.reader === decoding.readUint8)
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
    return _readSafeAny(this.restDecoder, 128, 0, isStandardRestDecoder(this) ? this : null)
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
    return _readSafeAny(this.restDecoder, 128, 0, isStandardRestDecoder(this) ? this : null)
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
        this.readString === _defaultReadStringV2 &&
        hasStandardStringSubDecoderV2(this)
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
                this._keyCacheDirty = true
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
          } else if (len <= 64 && isStandardRestDecoder(this) && this.restDecoder.arr.length >= 256) {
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
              this._keyCacheDirty = true
            }
          } else {
            key = (len < 13 || (spos === 0 && end === str.length)) ? str.slice(spos, end) : copyFlatStringSlice(str, spos, len)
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

const _defaultReadStringV2 = UpdateDecoderV2.prototype.readString
const _defaultReadInfoV2 = UpdateDecoderV2.prototype.readInfo

/**
 * Whether `d.readInfo` is the unmodified module-load-time `UpdateDecoderV2.prototype.readInfo`.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 * @private
 */
export const isDefaultReadInfoV2 = d => d.readInfo === _defaultReadInfoV2

/**
 * Whether `d.readString` is the unmodified module-load-time `UpdateDecoderV1.prototype.readString`.
 *
 * @param {UpdateDecoderV1} d
 * @return {boolean}
 * @private
 */
export const isDefaultReadStringV1 = d => d.readString === _defaultReadStringV1

/**
 * Whether `d.readString` is the unmodified module-load-time `UpdateDecoderV2.prototype.readString`.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 * @private
 */
export const isDefaultReadStringV2 = d => d.readString === _defaultReadStringV2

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
 * Whether `d`'s V2 string sub-decoder (`stringDecoder` and its `UintOptRleDecoder`) are
 * un-subclassed with un-overridden `.read` implementations.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardStringSubDecoderV2 = d =>
  d.stringDecoder instanceof decoding.StringDecoder &&
  d.stringDecoder.constructor === decoding.StringDecoder &&
  d.stringDecoder.read === _defaultStringDecoderRead &&
  d.stringDecoder.decoder instanceof decoding.UintOptRleDecoder &&
  d.stringDecoder.decoder.constructor === decoding.UintOptRleDecoder &&
  d.stringDecoder.decoder.read === _defaultUintOptRleDecoderRead

/**
 * Fast override-guarded interned string read (`<= 64 B` pure ASCII) for `UpdateDecoderV1`
 * structural identifiers (`parentSub`, root `parent` key). Caller MUST verify
 * `isStandardRestDecoder(dec) && isDefaultReadStringV1(dec)`.
 *
 * @param {UpdateDecoderV1} dec
 * @return {string}
 * @private
 */
export const readInternedStringV1 = dec => readInternedVarString(dec.restDecoder, dec, PARENT_SUB_INTERN_MAX)

/**
 * Whether `d`'s V2 info sub-decoder (`infoDecoder`) is an un-subclassed `lib0/decoding.RleDecoder`
 * with unmodified module-load-time `.read` and `decoding.readUint8` reader.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardInfoSubDecoderV2 = d =>
  d.infoDecoder instanceof decoding.RleDecoder &&
  d.infoDecoder.constructor === decoding.RleDecoder &&
  d.infoDecoder.read === _defaultRleDecoderRead &&
  d.infoDecoder.reader === decoding.readUint8

/**
 * Fast override-guarded content string read (`<= 32 B` pure ASCII interned) for `UpdateDecoderV2`.
 * Caller MUST verify `isDefaultReadStringV2(dec) && hasStandardStringSubDecoderV2(dec)`.
 *
 * @param {UpdateDecoderV2} dec
 * @return {string}
 * @private
 */
export const readContentStringV2 = dec => {
  const strDec = dec.stringDecoder
  const len = readUintOptRle(strDec.decoder)
  return readV2StringSlice(dec, strDec, len, CONTENT_STR_INTERN_MAX)
}

/**
 * Fast override-guarded interned string read (`<= 64 B` pure ASCII) for `UpdateDecoderV2`
 * structural identifiers (`parentSub`, root `parent` key). Caller MUST verify
 * `isDefaultReadStringV2(dec) && hasStandardStringSubDecoderV2(dec)`.
 *
 * @param {UpdateDecoderV2} dec
 * @return {string}
 * @private
 */
export const readInternedStringV2 = dec => {
  const strDec = dec.stringDecoder
  const len = readUintOptRle(strDec.decoder)
  return readV2StringSlice(dec, strDec, len, PARENT_SUB_INTERN_MAX)
}

/**
 * Whether all V2 sub-decoders and `restDecoder` on `d` have un-overridden `.read` implementations.
 *
 * @param {UpdateDecoderV2} d
 * @return {boolean}
 */
export const hasStandardSubDecodersV2 = d =>
  isStandardRestDecoder(d) &&
  d.keyClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.clientDecoder.read === _defaultUintOptRleDecoderRead &&
  d.leftClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.rightClockDecoder.read === decoding.IntDiffOptRleDecoder.prototype.read &&
  d.infoDecoder.read === _defaultRleDecoderRead &&
  d.infoDecoder.reader === decoding.readUint8 &&
  d.stringDecoder.read === _defaultStringDecoderRead &&
  d.stringDecoder.decoder.read === _defaultUintOptRleDecoderRead &&
  d.parentInfoDecoder.read === _defaultRleDecoderRead &&
  d.parentInfoDecoder.reader === decoding.readUint8 &&
  d.typeRefDecoder.read === _defaultUintOptRleDecoderRead &&
  d.lenDecoder.read === _defaultUintOptRleDecoderRead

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
 * in a streaming batch without reallocating `Decoder` / `UpdateDecoderV1` wrappers. Clears
 * `_keyCache` and `_strCache` so zero decoded strings are retained across updates.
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
  resetInternCaches(dec, update.length)
}

/**
 * Scrub all input-buffer and string-cache references from a pooled `UpdateDecoderV1` before
 * returning it to the module pool so incoming `Uint8Array.buffer`s and decoded strings can be
 * reclaimed immediately by GC.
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
  scrubInternCaches(dec)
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
 * Clears `_keyCache` and `_strCache` so zero decoded strings are retained across updates.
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
  resetInternCaches(dec, update.length)
  dec._rawStrMode = false
  dec._rawStrAscii = false
  dec._rawStrArr = EMPTY_UINT8ARRAY
  dec._rawStrBuf = null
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
    if (allowRawStr && dec.readString === _defaultReadStringV2 && sd.read === _defaultStringDecoderRead) {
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
        dec._rawStrBuf = _nodeUcs2Buf !== null ? Buffer.from(sub.buffer, sub.byteOffset, sub.byteLength) : null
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
  scrubInternCaches(dec)
  dec._rawStrMode = false
  dec._rawStrAscii = false
  dec._rawStrArr = EMPTY_UINT8ARRAY
  dec._rawStrBuf = null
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
