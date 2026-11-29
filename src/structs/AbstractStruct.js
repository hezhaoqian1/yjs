import * as error from 'lib0/error'
import { createID } from '../utils/ID.js'

/**
 * Immutable read-only sentinel passed to `new Item/GC/Skip(_rawStructId, ...)` by raw
 * factories so all instances share V8's single monomorphic constructor hidden class with
 * zero transient `ID` allocations.
 *
 * @private
 */
export const _rawStructId = createID(0, 0)

export class AbstractStruct {
  /**
   * @param {ID} id
   * @param {number} length
   */
  constructor (id, length) {
    /**
     * Inline client component of `id`.
     * @type {number}
     */
    this._client = id.client
    /**
     * Inline clock component of `id`.
     * @type {number}
     */
    this._clock = id.clock
    this.length = length
  }

  /**
   * @type {ID}
   */
  get id () {
    return createID(this._client, this._clock)
  }

  /**
   * @param {ID} id
   */
  set id (id) {
    this._client = id.client
    this._clock = id.clock
  }

  /**
   * @type {boolean}
   */
  get deleted () {
    throw error.methodUnimplemented()
  }

  /**
   * Merge this struct with the item to the right.
   * This method is already assuming that `this.id.clock + this.length === this.id.clock`.
   * Also this method does *not* remove right from StructStore!
   * @param {GC|Item|Skip} _right
   * @return {boolean} whether this merged with right
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} _encoder The encoder to write data to.
   * @param {number} _offset
   * @param {number} _encodingRef
   */
  write (_encoder, _offset, _encodingRef) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   * @param {number} _offset
   */
  integrate (_transaction, _offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {number} _diff
   * @return {GC|Item|Skip}
   */
  splice (_diff) {
    throw error.methodUnimplemented()
  }
}

/**
 * @param {IdSet} idSet
 * @param {AbstractStruct} struct
 *
 * @private
 * @function
 */
export const addStructToIdSet = (idSet, struct) => idSet.add(struct._client, struct._clock, struct.length)
