import { AbstractStruct, addStructToIdSet, _rawStructId } from './AbstractStruct.js'

export const structGCRefNumber = 0

/**
 * @private
 */
export class GC extends AbstractStruct {
  get deleted () {
    return true
  }

  delete () {}

  /**
   * @param {GC | Skip | Item} right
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
   * @param {number} offset - @todo remove offset parameter
   */
  integrate (transaction, offset) {
    if (offset > 0) {
      this._clock += offset
      this.length -= offset
    }
    transaction.deleteSet.add(this._client, this._clock, this.length)
    addStructToIdSet(transaction.insertSet, this)
    transaction.doc.store.add(this)
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeInfo(structGCRefNumber)
    encoder.writeLen(this.length - offset - offsetEnd)
  }

  /**
   * gc structs can't be spliced.
   *
   * If this feature is required in the future, then need to try to merge this struct after
   * transaction.
   *
   * @param {number} diff
   */
  splice (diff) {
    const other = createGCRaw(this._client, this._clock + diff, this.length - diff)
    this.length = diff
    return other
  }
}

/**
 * @type {0}
 */
GC.prototype.ref = structGCRefNumber

/**
 * @type {false}
 */
GC.prototype.isItem = false

/**
 * Construct a `GC` struct from primitive `(client, clock, length)` without allocating an `ID`,
 * preserving V8's single monomorphic `GC` hidden class.
 *
 * @param {number} client
 * @param {number} clock
 * @param {number} length
 * @return {GC}
 *
 * @private
 * @function
 */
export const createGCRaw = (client, clock, length) => {
  const gc = new GC(_rawStructId, length)
  gc._client = client
  gc._clock = clock
  return gc
}

/**
 * Warm V8's initial hidden class for `GC` so `_client` and `_clock` settle on `Tagged`
 * representation (zero per-GC mutable `HeapNumber` boxes for `uint53` / high clocks).
 */
const _warmGCMap = () => {
  /** @type {any} */
  const tag = null
  /** @type {GC | null} */
  let w = null
  for (let i = 0; i < 8; i++) {
    w = new GC(_rawStructId, 1)
    if (i === 0) {
      w._client = tag
      w._clock = tag
    }
  }
  return w
}
_warmGCMap()
