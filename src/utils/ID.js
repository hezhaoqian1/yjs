import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as error from 'lib0/error'
import * as number from 'lib0/number'

export class ID {
  /**
   * @param {number} client client id
   * @param {number} clock unique per client id, continuous number
   */
  constructor (client, clock) {
    /**
     * Client id
     * @type {number}
     */
    this.client = client
    /**
     * unique per client id, continuous number
     * @type {number}
     */
    this.clock = clock
  }
}

/**
 * Warm V8's initial hidden class for `ID` so `client` and `clock` settle on
 * `Tagged` representation rather than transitioning to mutable `Double`
 * `HeapNumber` boxes when `uint53` or pointer-compressed non-Smi (`> 2^30 - 1`)
 * client IDs are stored.
 */
const _warmIDMap = () => {
  /** @type {any} */
  const tag = null
  /** @type {ID | null} */
  let w = new ID(tag, tag)
  for (let i = 0; i < 7; i++) {
    w = new ID(0, 0)
  }
  return w
}
_warmIDMap()

/**
 * @param {ID | null} a
 * @param {ID | null} b
 * @return {boolean}
 *
 * @function
 */
export const compareIDs = (a, b) => a === b || (a !== null && b !== null && a.client === b.client && a.clock === b.clock)

/**
 * @param {number} client
 * @param {number} clock
 *
 * @private
 * @function
 */
export const createID = (client, clock) => new ID(client, clock)

/**
 * @param {encoding.Encoder} encoder
 * @param {ID} id
 *
 * @private
 * @function
 */
export const writeID = (encoder, id) => {
  encoding.writeVarUint(encoder, id.client)
  encoding.writeVarUint(encoder, id.clock)
}

/**
 * Read ID.
 * * If first varUint read is 0xFFFFFF a RootID is returned.
 * * Otherwise an ID is returned
 *
 * @param {decoding.Decoder} decoder
 * @return {ID}
 *
 * @private
 * @function
 */
export const readID = decoder => {
  const client = decoding.readVarUint(decoder)
  const clock = decoding.readVarUint(decoder)
  if (!(client >= 0 && client <= number.MAX_SAFE_INTEGER && clock >= 0 && clock <= number.MAX_SAFE_INTEGER)) {
    throw error.unexpectedCase()
  }
  return createID(client, clock)
}

/**
 * The top types are mapped from y.share.get(keyname) => type.
 * `type` does not store any information about the `keyname`.
 * This function finds the correct `keyname` for `type` and throws otherwise.
 *
 * @param {YNode<any>} type
 * @return {string}
 *
 * @private
 * @function
 */
export const findRootTypeKey = type => {
  // @ts-ignore _y must be defined, otherwise unexpected case
  for (const [key, value] of type.doc.share.entries()) {
    if (value === type) {
      return key
    }
  }
  throw error.unexpectedCase()
}
