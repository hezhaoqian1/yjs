import * as encoding from 'lib0/encoding'

import { AbstractStruct, _rawStructId } from './AbstractStruct.js'

export const structSkipRefNumber = 10

/**
 * @private
 */
export class Skip extends AbstractStruct {
  get deleted () {
    return false
  }

  delete () {}

  /**
   * @param {Skip} right
   * @return {boolean}
   */
  mergeWith (right) {
    if (this.constructor !== right.constructor) {
      return false
    }
    this.length += right.length
    return true
  }

  /**
   * @param {Transaction} transaction
   * @param {number} offset
   */
  integrate (transaction, offset) {
    if (offset > 0) {
      this._clock += offset
      this.length -= offset
    }
    const store = transaction.doc.store
    if (!store._batchActive) {
      store.skips.add(this._client, this._clock, this.length)
    }
    store.add(this)
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} [offsetEnd=0]
   */
  write (encoder, offset, offsetEnd = 0) {
    encoder.writeInfo(structSkipRefNumber)
    // write as VarUint because Skips can't make use of predictable length-encoding
    encoding.writeVarUint(encoder.restEncoder, this.length - offset - offsetEnd)
  }

  /**
   * @param {number} diff
   */
  splice (diff) {
    const other = createSkipRaw(this._client, this._clock + diff, this.length - diff)
    this.length = diff
    return other
  }
}

/**
 * @type {10}
 */
Skip.prototype.ref = structSkipRefNumber

/**
 * @type {false}
 */
Skip.prototype.isItem = false

/**
 * Construct a `Skip` struct from primitive `(client, clock, length)` without allocating an `ID`,
 * preserving V8's single monomorphic `Skip` hidden class.
 *
 * @param {number} client
 * @param {number} clock
 * @param {number} length
 * @return {Skip}
 *
 * @private
 * @function
 */
export const createSkipRaw = (client, clock, length) => {
  const skip = new Skip(_rawStructId, length)
  skip._client = client
  skip._clock = clock
  return skip
}

/**
 * Warm V8's initial hidden class for `Skip` so `_client` and `_clock` settle on `Tagged`
 * representation (zero per-Skip mutable `HeapNumber` boxes for `uint53` / high clocks).
 */
const _warmSkipMap = () => {
  /** @type {any} */
  const tag = null
  /** @type {Skip | null} */
  let w = null
  for (let i = 0; i < 8; i++) {
    w = new Skip(_rawStructId, 1)
    if (i === 0) {
      w._client = tag
      w._clock = tag
    }
  }
  return w
}
_warmSkipMap()
