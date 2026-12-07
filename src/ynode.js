import * as binary from 'lib0/binary'
import * as array from 'lib0/array'
import * as delta from 'lib0/delta'
import * as env from 'lib0/environment'
import * as error from 'lib0/error'
import * as log from 'lib0/logging'
import * as map from 'lib0/map'
import * as set from 'lib0/set'
import * as math from 'lib0/math'
import * as object from 'lib0/object'
import * as s from 'lib0/schema'
import * as traits from 'lib0/traits'
import { ObservableV2 } from 'lib0/observable'
import {
  EMPTY_YMAP,
  SMALL_MAP_EMPTY,
  SMALL_MAP_OVERFLOW,
  SmallYMap,
  Item,
  createItemRaw,
  splitStringLeft,
  splitStringRight,
  ContentAny,
  createContentAny1,
  ContentBinary,
  ContentDeleted,
  createContentDeleted,
  ContentEmbed,
  ContentFormat,
  createContentFormat,
  ContentJSON,
  ContentString,
  ContentType,
  YXmlFragmentRefID,
  YXmlElementRefID,
  YXmlHookRefID,
  YXmlTextRefID,
  ContentDoc,
  createContentDocFromDoc
} from './structs/Item.js'
import { AttributedContent, rendererContentLength, rendererMode, hasDefaultPlainHasItem, isPlainUnattributedRenderer, isPlainAttributionsRenderer, isPlainDiffRenderer } from './utils/renderer-helpers.js'
import { removeEventHandlerListener, callEventHandlerListeners, addEventHandlerListener, createEventHandler } from './utils/EventHandler.js'
import { createIdSet, findRangeStartInIdRanges, iterateStructsByIdSetWithoutSplits, mergeIdSets, lookupIdSetCoverageInRanges, lookupIdMapAttrsInRanges } from './utils/ids.js'
import { findIndexSS, getItemCleanStartRaw, cleanupFormattingGap, equalFormats } from './utils/transaction-helpers.js'
import { transact, registerDefaultYNodeCallObserver } from './utils/Transaction.js'
import { YEvent } from './utils/YEvent.js'
import { $doc } from './utils/schemas.js'
import { UpdateDecoderV1, UpdateDecoderV2, isStandardRestDecoder } from './utils/UpdateDecoder.js'

/**
 * @typedef {Object<string,any>|Array<any>|number|null|string|Uint8Array|BigInt|YNode<any>} YValue
 */

/**
 * Construct a local `Item` anchored between `left` and `right` without allocating
 * any `ID` wrappers.
 *
 * @param {number} client
 * @param {number} clock
 * @param {Item | null} left
 * @param {Item | null} right
 * @param {YNode<any>} parent
 * @param {string | null} parentSub
 * @param {import('./structs/Item.js').AbstractContent | string} content
 * @return {Item}
 */
const createLocalItem = (client, clock, left, right, parent, parentSub, content) =>
  createItemRaw(
    client,
    clock,
    left,
    left !== null ? left._client : 0,
    left !== null ? left._clock + left.length - 1 : 0,
    left !== null,
    right,
    right !== null ? right._client : 0,
    right !== null ? right._clock : 0,
    right !== null,
    parent,
    parentSub,
    content
  )

/**
 * Extract the last element value of an `Item._content` or `AbstractContent` directly without
 * allocating `ContentString` wrappers, 1-element `[val]` arrays, `str.split('')` arrays, or
 * setting `_shared = true` on `ContentAny`/`ContentJSON` (preserving CoW fast-path merges).
 *
 * @param {import('./structs/Item.js').AbstractContent | string} c
 * @return {any}
 */
const getContentLastValue = c => {
  if (typeof c === 'string') {
    return c.length > 0 ? c[c.length - 1] : undefined
  }
  switch (c.constructor) {
    case ContentAny: {
      const ca = /** @type {ContentAny} */ (c)
      if ((ca._f & 1) === 0) return ca._d
      const arr = /** @type {Array<any>} */ (ca._d)
      return arr[arr.length - 1]
    }
    case ContentJSON: {
      const arr = /** @type {ContentJSON} */ (c).arr
      return arr[arr.length - 1]
    }
    case ContentType:
      return /** @type {ContentType} */ (c).type
    case ContentBinary:
      return /** @type {ContentBinary} */ (c).content
    case ContentDoc:
      return /** @type {ContentDoc} */ (c).doc
    case ContentEmbed:
      return /** @type {ContentEmbed} */ (c).embed
    case ContentString: {
      const str = /** @type {ContentString} */ (c).str
      return str.length > 0 ? str[str.length - 1] : undefined
    }
    case ContentDeleted:
    case ContentFormat:
      return undefined
    default:
      return array.last(c.getContent())
  }
}

/**
 * https://docs.yjs.dev/getting-started/working-with-shared-types#caveats
 */
export const warnPrematureAccess = () => { log.warn('Invalid access: Add Yjs type to a document before reading data.') }

const maxSearchMarker = 80

/**
 * @todo SHOULD NOT RETURN AN OBJECT!
 * @param {Array<ContentAttribute<any>>?} attrs
 * @param {boolean} deleted - whether the attributed item is deleted
 * @return {Attribution|undefined} `undefined` when there is no attribution — under lib0's tri-state
 * that means "skip / inherit the builder's attribution context" (NOT `null`, which would clear it).
 */
export const createAttributionFromAttributionItems = (attrs, deleted) => {
  if (attrs == null) {
    return undefined
  }
  /** @type {Array<any>} */
  const list = []
  /**
   * @type {Attribution}
   */
  const attribution = deleted ? { delete: list } : { insert: list }
  const matchName = deleted ? 'delete' : 'insert'
  const skipName = deleted ? 'insert' : 'delete'
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]
    const name = attr.name
    if (name === matchName) {
      list.push(attr.val)
    } else if (name !== skipName && name.charCodeAt(0) !== 95) {
      /** @type {any} */ (attribution)[name] = attr.val
    }
  }
  return attribution
}

/**
 * A unique timestamp that identifies each marker.
 *
 * Time is relative,.. this is more like an ever-increasing clock.
 *
 * @type {number}
 */
let globalSearchMarkerTimestamp = 0

/**
 * Shared frozen empty formats object used on unformatted fast paths (never mutated).
 * @type {Object<string, any>}
 */
const emptyFormats = Object.freeze({})

/**
 * Shared read-only empty `Map` for `ItemTextListPosition.currentFormats` on unformatted
 * `YNode` operations (never mutated; `Item.integrate` sets `_hasFormatting = true` before
 * any `ContentFormat` can exist on a node).
 * @type {Map<string, any>}
 */
const EMPTY_FORMAT_MAP = new Map()
if (env.getVariable('node_env') === 'development') {
  const forbidEmptyFormatMapMutation = () => {
    throw error.create('Cannot mutate shared EMPTY_FORMAT_MAP sentinel')
  }
  EMPTY_FORMAT_MAP.set = forbidEmptyFormatMapMutation
  EMPTY_FORMAT_MAP.delete = forbidEmptyFormatMapMutation
  EMPTY_FORMAT_MAP.clear = forbidEmptyFormatMapMutation
}

/**
 * Allocation-free check for whether a format map is nullish or empty.
 *
 * @param {Object<string, any> | null | undefined} fmt
 * @return {boolean}
 */
const isEmptyFormat = fmt => fmt == null || object.isEmpty(fmt)

/**
 * Assign an own enumerable data property safely (using `Object.defineProperty` only when
 * `key === '__proto__'` so plain `{}` format objects never have their `[[Prototype]]` mutated).
 *
 * @param {Object<string, any>} obj
 * @param {string} key
 * @param {any} val
 */
const setOwnProp = (obj, key, val) => {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value: val, enumerable: true, configurable: true, writable: true })
  } else {
    obj[key] = val
  }
}

/**
 * Shallow-clone a plain format record preserving any own `'__proto__'` property without mutating
 * `[[Prototype]]`. Fast-paths to `object.assign({}, src)` when `src` has no own `'__proto__'`.
 *
 * @param {Object<string, any>} src
 * @return {Object<string, any>}
 */
const cloneFormatObj = src => {
  if (!object.hasProperty(src, '__proto__')) {
    return object.assign({}, src)
  }
  /** @type {Object<string, any>} */
  const dst = {}
  for (const k in src) {
    if (object.hasProperty(src, k)) {
      setOwnProp(dst, k, src[k])
    }
  }
  return dst
}

/**
 * Normalize `format` argument for direct `YNode.prototype.insert` to match
 * `delta.create().insert(content, format)` (`combineData(null, format, false)`):
 * strips `null` and `undefined` entries; returns `emptyFormats` when empty.
 *
 * @param {Object<string, any> | null | undefined} format
 * @return {Object<string, any>}
 */
const normalizeInsertFormats = format => {
  if (format == null) return emptyFormats
  let hasAny = false
  let needsStrip = false
  for (const k in format) {
    if (!object.hasProperty(format, k)) continue
    if (format[k] == null) {
      needsStrip = true
    } else {
      hasAny = true
    }
  }
  if (!hasAny) return emptyFormats
  if (!needsStrip) return format
  /** @type {Object<string, any>} */
  const out = {}
  for (const k in format) {
    if (!object.hasProperty(format, k)) continue
    const v = format[k]
    if (v != null) setOwnProp(out, k, v)
  }
  return out
}

/**
 * Normalize `formats` argument for direct `YNode.prototype.format` to match
 * `delta.create().retain(len, formats)` (`combineInstr(null, formats, false)`):
 * preserves `null` removals, strips only `undefined` entries; returns `emptyFormats` when empty.
 *
 * @param {Object<string, any> | null | undefined} formats
 * @return {Object<string, any>}
 */
const normalizeRetainFormats = formats => {
  if (formats == null) return emptyFormats
  let hasAny = false
  let needsStrip = false
  for (const k in formats) {
    if (!object.hasProperty(formats, k)) continue
    if (formats[k] === undefined) {
      needsStrip = true
    } else {
      hasAny = true
    }
  }
  if (!hasAny) return emptyFormats
  if (!needsStrip) return formats
  /** @type {Object<string, any>} */
  const out = {}
  for (const k in formats) {
    if (!object.hasProperty(formats, k)) continue
    const v = formats[k]
    if (v !== undefined) setOwnProp(out, k, v)
  }
  return out
}

export class ItemTextListPosition {
  /**
   * @param {Item|null} left
   * @param {Item|null} right
   * @param {number} index
   * @param {Map<string,any>} currentFormats
   * @param {AbstractRenderer?} renderer
   */
  constructor (left, right, index, currentFormats, renderer) {
    this.left = left
    this.right = right
    this.index = index
    this.currentFormats = currentFormats
    this.renderer = renderer
  }

  /**
   * Only call this if you know that this.right is defined
   */
  forward () {
    if (this.right === null) {
      error.unexpectedCase()
    }
    const c = this.right._content
    if (typeof c !== 'string' && c.constructor === ContentFormat) {
      if (!this.right.deleted) {
        if (this.currentFormats === EMPTY_FORMAT_MAP) {
          this.currentFormats = new Map()
        }
        updateCurrentFormats(this.currentFormats, /** @type {ContentFormat} */ (c))
      }
    } else {
      this.index += rendererContentLength(this.renderer, this.right)
    }
    this.left = this.right
    this.right = this.right.right
  }

  /**
   * @param {Transaction} transaction
   * @param {YNode} parent
   * @param {number} length
   * @param {Object<string,any>} formats
   *
   * @function
   */
  formatText (transaction, parent, length, formats) {
    const hasFormatChanges = !isEmptyFormat(formats)
    if (!hasFormatChanges) {
      if (length === 0) {
        minimizeFormatChanges(this, formats)
        return
      }
      if (this.renderer === null) {
        while (this.right !== null && length > 0) {
          const item = this.right
          const info = item.info
          if ((info & 4) === 0) {
            if ((info & 2) !== 0) {
              const rightLen = item.length
              if (length < rightLen) {
                getItemCleanStartRaw(transaction, item._client, item._clock + length)
                this.index += length
                length = 0
              } else {
                length -= rightLen
                this.index += rightLen
              }
            } else if (typeof item._content !== 'string' && item._content.constructor === ContentFormat) {
              if (this.currentFormats === EMPTY_FORMAT_MAP) {
                this.currentFormats = new Map()
              }
              updateCurrentFormats(this.currentFormats, /** @type {ContentFormat} */ (item._content))
            }
          }
          this.left = item
          this.right = item.right
        }
        if (length > 0) {
          throw new Error('Exceeded content range')
        }
        while (this.right !== null && (this.right.info & 4) !== 0) {
          this.left = this.right
          this.right = this.right.right
        }
        return
      }
      while (this.right !== null && length > 0) {
        const rightContent = this.right._content
        if (typeof rightContent === 'string' || rightContent.constructor !== ContentFormat) {
          const item = this.right
          const rightLen = rendererContentLength(this.renderer, item)
          if (length < rightLen) {
            if (this.renderer !== null && rendererMode(this.renderer, item) === 1) {
              /**
               * @type {Array<AttributedContent<any>>}
               */
              const contents = []
              this.renderer.readContent(contents, item._client, item._clock, item.deleted, item.content, 0)
              let i = 0
              for (; i < contents.length && length > 0; i++) {
                const c = contents[i]
                if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
                  length -= c.content.getLength()
                }
              }
              if (length < 0 || (length === 0 && i !== contents.length)) {
                const c = contents[--i]
                getItemCleanStartRaw(transaction, item._client, c.clock + c.content.getLength() + length)
              }
            } else {
              // plain content: split directly at the offset
              getItemCleanStartRaw(transaction, item._client, item._clock + length)
              length = 0
            }
          } else {
            length -= rightLen
          }
        }
        this.forward()
      }
      if (length > 0) {
        throw new Error('Exceeded content range')
      }
      // Match `insertNegatedFormats` cursor positioning past immediately following deleted items
      while (this.right !== null && this.right.deleted && rendererContentLength(this.renderer, this.right) === 0) {
        this.forward()
      }
      return
    }
    const formatStartIndex = this.index
    const formatLength = length
    minimizeFormatChanges(this, formats)
    const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
    try {
      let negatedFormats = insertFormats(transaction, parent, this, formats)
      // iterate until first non-format or null is found
      // delete all formats with formats[format.key] != null
      // also check the formats after the first non-format as we do not want to insert redundant negated formats there
      // eslint-disable-next-line no-labels
      iterationLoop: while (
        this.right !== null &&
        (length > 0 ||
          (
            negatedFormats !== null && negatedFormats.size > 0 &&
            ((this.right.deleted && rendererContentLength(this.renderer, this.right) === 0) || (typeof this.right._content !== 'string' && this.right._content.constructor === ContentFormat))
          )
        )
      ) {
        const rightContent = this.right._content
        if (typeof rightContent !== 'string' && rightContent.constructor === ContentFormat) {
          if (!this.right.deleted) {
            const { key, value } = /** @type {ContentFormat} */ (rightContent)
            const attr = object.hasProperty(formats, key) ? formats[key] : undefined
            if (attr !== undefined) {
              if (equalFormats(attr, value)) {
                if (negatedFormats !== null) negatedFormats.delete(key)
              } else {
                if (length === 0) {
                  // no need to further extend negatedFormats
                  // eslint-disable-next-line no-labels
                  break iterationLoop
                }
                if (negatedFormats === null) {
                  negatedFormats = new Map()
                  parent._flags |= YNODE_FLAG_UNCLOSED_FORMAT
                }
                negatedFormats.set(key, value)
              }
              this.right.delete(transaction)
            } else {
              if (this.currentFormats === EMPTY_FORMAT_MAP) {
                this.currentFormats = new Map()
              }
              this.currentFormats.set(key, value)
            }
          }
        } else {
          const item = this.right
          const rightLen = rendererContentLength(this.renderer, item)
          if (length < rightLen) {
            if (this.renderer !== null && rendererMode(this.renderer, item) === 1) {
              /**
               * @type {Array<AttributedContent<any>>}
               */
              const contents = []
              this.renderer.readContent(contents, item._client, item._clock, item.deleted, item.content, 0)
              let i = 0
              for (; i < contents.length && length > 0; i++) {
                const c = contents[i]
                if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
                  length -= c.content.getLength()
                }
              }
              if (length < 0 || (length === 0 && i !== contents.length)) {
                const c = contents[--i]
                getItemCleanStartRaw(transaction, item._client, c.clock + c.content.getLength() + length)
              }
            } else {
              // plain content: split directly at the offset
              getItemCleanStartRaw(transaction, item._client, item._clock + length)
              length = 0
            }
          } else {
            length -= rightLen
          }
        }
        this.forward()
      }
      if (length > 0) {
        throw new Error('Exceeded content range')
      }
      insertNegatedFormats(transaction, parent, this, negatedFormats)
      if (this.renderer === null && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        evictMarkersInRange(parent._searchMarker, formatStartIndex, formatStartIndex + formatLength)
      }
    } finally {
      if (!prevUnclosed) {
        parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
      }
    }
  }
}

/**
 * Negate applied formats
 *
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {ItemTextListPosition} currPos
 * @param {Map<string,any> | null} negatedFormats
 *
 * @private
 * @function
 */
const insertNegatedFormats = (transaction, parent, currPos, negatedFormats) => {
  if (negatedFormats === null || negatedFormats.size === 0) {
    while (currPos.right !== null && currPos.right.deleted && rendererContentLength(currPos.renderer, currPos.right) === 0) {
      currPos.forward()
    }
    return
  }
  // check if we really need to remove formats
  while (
    currPos.right !== null && (
      (currPos.right.deleted && rendererContentLength(currPos.renderer, currPos.right) === 0) || (
        typeof currPos.right._content !== 'string' &&
        currPos.right._content.constructor === ContentFormat &&
        equalFormats(negatedFormats.get(/** @type {ContentFormat} */ (currPos.right._content).key), /** @type {ContentFormat} */ (currPos.right._content).value)
      )
    )
  ) {
    if (!currPos.right.deleted) {
      negatedFormats.delete(/** @type {ContentFormat} */ (currPos.right._content).key)
    }
    currPos.forward()
  }
  const doc = transaction.doc
  const ownClientId = doc.clientID
  for (const [key, val] of negatedFormats) {
    const left = currPos.left
    const right = currPos.right
    const nextFormat = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, createContentFormat(key, val))
    nextFormat.integrate(transaction, 0)
    if (transaction._closingFormats === null) {
      transaction._closingFormats = []
    }
    transaction._closingFormats.push(nextFormat)
    currPos.right = nextFormat
    currPos.forward()
  }
}

/**
 * @param {Map<string,any>} currentFormats
 * @param {ContentFormat} format
 *
 * @private
 * @function
 */
const updateCurrentFormats = (currentFormats, format) => {
  const { key, value } = format
  if (value === null) {
    currentFormats.delete(key)
  } else {
    currentFormats.set(key, value)
  }
}

/**
 * @param {ItemTextListPosition} currPos
 * @param {Object<string,any>} formats
 *
 * @private
 * @function
 */
const minimizeFormatChanges = (currPos, formats) => {
  // go right while formats[right.key] === right.value (or right is deleted)
  while (true) {
    const right = currPos.right
    if (right === null) {
      break
    } else if (right.deleted) {
      if (rendererContentLength(currPos.renderer, right) !== 0) break
    } else if (typeof right._content !== 'string' && right._content.constructor === ContentFormat) {
      const cf = /** @type {ContentFormat} */ (right._content)
      const fVal = object.hasProperty(formats, cf.key) ? (formats[cf.key] ?? null) : null
      if (!equalFormats(fVal, cf.value)) break
    } else {
      break
    }
    currPos.forward()
  }
}

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {ItemTextListPosition} currPos
 * @param {Object<string,any>} formats
 * @return {Map<string,any> | null}
 *
 * @private
 * @function
 **/
const insertFormats = (transaction, parent, currPos, formats) => {
  if (transaction._hasFormatChange) {
    transaction._hasMultiFormatOps = true
  }
  if (formats === emptyFormats) {
    return null
  }
  const doc = transaction.doc
  const ownClientId = doc.clientID
  /** @type {Map<string, any> | null} */
  let negatedFormats = null
  // insert format-start items
  for (const key in formats) {
    if (!object.hasProperty(formats, key)) continue
    const val = formats[key]
    const currentVal = currPos.currentFormats.get(key) ?? null
    if (!equalFormats(currentVal, val)) {
      // save negated format (set null if currentVal undefined)
      if (negatedFormats === null) {
        negatedFormats = new Map()
        parent._flags |= YNODE_FLAG_UNCLOSED_FORMAT
      }
      negatedFormats.set(key, currentVal)
      const { left, right } = currPos
      currPos.right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, createContentFormat(key, val))
      currPos.right.integrate(transaction, 0)
      currPos.forward()
    }
  }
  return negatedFormats
}

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {ItemTextListPosition} currPos
 * @param {import('./structs/Item.js').AbstractContent | string} content
 * @param {Object<string,any>} formats
 *
 * @private
 * @function
 **/
export const insertContent = (transaction, parent, currPos, content, formats) => {
  if (currPos.renderer === null && currPos.right === null && currPos.currentFormats.size === 0) {
    if (formats === emptyFormats) {
      if (transaction._hasFormatChange) {
        transaction._hasMultiFormatOps = true
      }
      const doc = transaction.doc
      const ownClientId = doc.clientID
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        updateMarkerChanges(parent._searchMarker, currPos.index, typeof content === 'string' ? content.length : content.getLength())
      }
      const right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), currPos.left, null, parent, null, content)
      right.integrate(transaction, 0)
      currPos.left = right
      currPos.right = right.right
      if ((right.info & 6) === 2) {
        currPos.index += right.length
      }
      return
    }
    let keyCount = 0
    let k0 = ''
    /** @type {any} */
    let v0 = null
    for (const key in formats) {
      if (!object.hasProperty(formats, key)) continue
      if (keyCount === 0) {
        k0 = key
        v0 = formats[key]
        keyCount = 1
      } else {
        keyCount = 2
        break
      }
    }
    if (keyCount === 0 || (keyCount === 1 && v0 === null)) {
      if (transaction._hasFormatChange) {
        transaction._hasMultiFormatOps = true
      }
      const doc = transaction.doc
      const ownClientId = doc.clientID
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        updateMarkerChanges(parent._searchMarker, currPos.index, typeof content === 'string' ? content.length : content.getLength())
      }
      const right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), currPos.left, null, parent, null, content)
      right.integrate(transaction, 0)
      currPos.left = right
      currPos.right = right.right
      if ((right.info & 6) === 2) {
        currPos.index += right.length
      }
      return
    }
    if (keyCount === 1) {
      if (transaction._hasFormatChange) {
        transaction._hasMultiFormatOps = true
      }
      const doc = transaction.doc
      const ownClientId = doc.clientID
      const openFmt = createLocalItem(ownClientId, doc.store.getClock(ownClientId), currPos.left, null, parent, null, createContentFormat(k0, v0))
      openFmt.integrate(transaction, 0)
      const markUnclosed = typeof content !== 'string' && content.constructor === ContentType && (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) === 0
      if (markUnclosed) {
        parent._flags |= YNODE_FLAG_UNCLOSED_FORMAT
      }
      /** @type {Item} */
      let mid
      /** @type {Item} */
      let closeFmt
      try {
        if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
          updateMarkerChanges(parent._searchMarker, currPos.index, typeof content === 'string' ? content.length : content.getLength())
        }
        mid = createLocalItem(ownClientId, doc.store.getClock(ownClientId), openFmt, null, parent, null, content)
        mid.integrate(transaction, 0)
        closeFmt = createLocalItem(ownClientId, doc.store.getClock(ownClientId), mid, null, parent, null, createContentFormat(k0, null))
        closeFmt.integrate(transaction, 0)
      } finally {
        if (markUnclosed) {
          parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
        }
      }
      if (transaction._closingFormats === null) {
        transaction._closingFormats = []
      }
      transaction._closingFormats.push(closeFmt)
      currPos.left = closeFmt
      currPos.right = closeFmt.right
      if ((mid.info & 6) === 2) {
        currPos.index += mid.length
      }
      return
    }
  }
  if (currPos.currentFormats.size > 0) {
    let cloned = false
    for (const key of currPos.currentFormats.keys()) {
      if (!object.hasProperty(formats, key) || formats[key] === undefined) {
        if (!cloned) {
          formats = cloneFormatObj(formats)
          cloned = true
        }
        setOwnProp(formats, key, null)
      }
    }
  }
  const doc = transaction.doc
  const ownClientId = doc.clientID
  minimizeFormatChanges(currPos, formats)
  const deferRendererFormatMarkers =
    currPos.renderer !== null &&
    (isPlainDiffRenderer(currPos.renderer) || isPlainAttributionsRenderer(currPos.renderer)) &&
    !(typeof content !== 'string' && content.constructor === ContentType && (/** @type {ContentType} */ (content).type.constructor !== YNode || /** @type {ContentType} */ (content).type.applyDelta !== YNode.prototype.applyDelta || /** @type {ContentType} */ (content).type._integrate !== YNode.prototype._integrate)) &&
    (parent._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_HAS_UNDEF_FORMAT)) === 0 &&
    parent._searchMarker !== null &&
    parent._searchMarker.length > 0
  if (deferRendererFormatMarkers) {
    let completed = false
    const reentrantEpochBefore = _reentrantMarkerEpoch
    const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
    parent._flags |= YNODE_FLAG_UPDATING_MARKERS
    try {
      const negatedFormats = insertFormats(transaction, parent, currPos, formats)
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      let { left, right, index } = currPos
      right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, content)
      right.integrate(transaction, 0)
      currPos.right = right
      currPos.index = index
      currPos.forward()
      parent._flags |= YNODE_FLAG_UPDATING_MARKERS
      insertNegatedFormats(transaction, parent, currPos, negatedFormats)
      completed = true
    } finally {
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      if (!prevUnclosed) {
        parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
      }
      if ((!completed || _reentrantMarkerEpoch !== reentrantEpochBefore) && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    }
    return
  }
  const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
  try {
    const negatedFormats = insertFormats(transaction, parent, currPos, formats)
    let { left, right, index } = currPos
    if (currPos.renderer === null && parent._searchMarker !== null && parent._searchMarker.length > 0) {
      updateMarkerChanges(parent._searchMarker, currPos.index, typeof content === 'string' ? content.length : content.getLength())
    }
    right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, content)
    right.integrate(transaction, 0)
    currPos.right = right
    currPos.index = index
    currPos.forward()
    insertNegatedFormats(transaction, parent, currPos, negatedFormats)
  } finally {
    if (!prevUnclosed) {
      parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
    }
  }
}

/**
 * Insert a `Delta`-described child `YNode` directly inside an active `transaction` without
 * allocating a throwaway `YNodeAux` / cloned `prelim` `DeltaBuilder` or nesting `transact()`.
 * Preserves the exact clock assignment order (`openFormat -> ContentType -> child ops -> closeFormat`).
 *
 * @param {Transaction} transaction
 * @param {YNode<any>} parent
 * @param {ItemTextListPosition} currPos
 * @param {delta.DeltaAny} deltaVal
 * @param {Object<string,any>} formats
 */
const insertDeltaNode = (transaction, parent, currPos, deltaVal, formats) => {
  const child = new YNode(deltaVal.name)
  const isDefaultApply = child.applyDelta === YNode.prototype.applyDelta
  if (currPos.renderer === null && currPos.right === null && currPos.currentFormats.size === 0 && formats === emptyFormats) {
    if (transaction._hasFormatChange) {
      transaction._hasMultiFormatOps = true
    }
    const doc = transaction.doc
    const ownClientId = doc.clientID
    if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
      updateMarkerChanges(parent._searchMarker, currPos.index, 1)
    }
    const right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), currPos.left, null, parent, null, new ContentType(child))
    right.integrate(transaction, 0)
    currPos.left = right
    currPos.right = right.right
    if ((right.info & 6) === 2) {
      currPos.index += 1
    }
    if ((right.info & 4) === 0 && !deltaIsEmpty(deltaVal)) {
      if (isDefaultApply) {
        applyDeltaInTransaction(transaction, child, deltaVal, null, null)
      } else {
        child.applyDelta(deltaVal)
      }
    }
    return
  }
  if (currPos.currentFormats.size > 0) {
    let cloned = false
    for (const key of currPos.currentFormats.keys()) {
      if (!object.hasProperty(formats, key) || formats[key] === undefined) {
        if (!cloned) {
          formats = cloneFormatObj(formats)
          cloned = true
        }
        setOwnProp(formats, key, null)
      }
    }
  }
  const doc = transaction.doc
  const ownClientId = doc.clientID
  minimizeFormatChanges(currPos, formats)
  const deferRendererFormatMarkers =
    isDefaultApply &&
    currPos.renderer !== null &&
    (isPlainDiffRenderer(currPos.renderer) || isPlainAttributionsRenderer(currPos.renderer)) &&
    (parent._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_HAS_UNDEF_FORMAT)) === 0 &&
    parent._searchMarker !== null &&
    parent._searchMarker.length > 0
  if (deferRendererFormatMarkers) {
    let completed = false
    const reentrantEpochBefore = _reentrantMarkerEpoch
    const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
    parent._flags |= YNODE_FLAG_UPDATING_MARKERS
    try {
      const negatedFormats = insertFormats(transaction, parent, currPos, formats)
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      let { left, right, index } = currPos
      right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, new ContentType(child))
      right.integrate(transaction, 0)
      currPos.right = right
      currPos.index = index
      currPos.forward()
      if ((right.info & 4) === 0 && !deltaIsEmpty(deltaVal)) {
        applyDeltaInTransaction(transaction, child, deltaVal, null, null)
      }
      parent._flags |= YNODE_FLAG_UPDATING_MARKERS
      insertNegatedFormats(transaction, parent, currPos, negatedFormats)
      completed = true
    } finally {
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      if (!prevUnclosed) {
        parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
      }
      if ((!completed || _reentrantMarkerEpoch !== reentrantEpochBefore) && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    }
    return
  }
  const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
  try {
    const negatedFormats = insertFormats(transaction, parent, currPos, formats)
    let { left, right, index } = currPos
    if (currPos.renderer === null && parent._searchMarker !== null && parent._searchMarker.length > 0) {
      updateMarkerChanges(parent._searchMarker, currPos.index, 1)
    }
    right = createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, right, parent, null, new ContentType(child))
    right.integrate(transaction, 0)
    currPos.right = right
    currPos.index = index
    currPos.forward()
    if ((right.info & 4) === 0 && !deltaIsEmpty(deltaVal)) {
      if (isDefaultApply) {
        applyDeltaInTransaction(transaction, child, deltaVal, null, null)
      } else {
        child.applyDelta(deltaVal)
      }
    }
    insertNegatedFormats(transaction, parent, currPos, negatedFormats)
  } finally {
    if (!prevUnclosed) {
      parent._flags &= ~YNODE_FLAG_UNCLOSED_FORMAT
    }
  }
}

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {ItemTextListPosition} currPos
 * @param {Array<any>|string} insert
 * @param {Object<string,any>} formats
 */
export const insertContentHelper = (transaction, parent, currPos, insert, formats) => {
  if (typeof insert === 'string') {
    insertContent(transaction, parent, currPos, insert, formats)
    return
  }
  const len = insert.length
  if (len === 1) {
    const first = insert[0]
    if (first !== null && typeof first === 'object') {
      if (first.$type === delta.$deltaAny) {
        insertDeltaNode(transaction, parent, currPos, first, formats)
        return
      }
      if (first instanceof YNode) {
        insertContent(transaction, parent, currPos, new ContentType(first), formats)
        return
      }
      if ($doc.check(first)) {
        insertContent(transaction, parent, currPos, createContentDocFromDoc(first), formats)
        return
      }
    }
    insertContent(transaction, parent, currPos, createContentAny1(first), formats)
    return
  }
  for (let i = 0; i < len;) {
    const elem = insert[i]
    if (elem !== null && typeof elem === 'object') {
      if (elem.$type === delta.$deltaAny) {
        insertDeltaNode(transaction, parent, currPos, elem, formats)
        i++
        continue
      }
      if (elem instanceof YNode) {
        insertContent(transaction, parent, currPos, new ContentType(elem), formats)
        i++
        continue
      }
      if ($doc.check(elem)) {
        insertContent(transaction, parent, currPos, createContentDocFromDoc(elem), formats)
        i++
        continue
      }
    }
    // Contiguous plain "any" content slice (fresh array copy so ContentAny never aliases caller's array)
    let j = i + 1
    for (; j < len; j++) {
      const next = insert[j]
      if (next !== null && typeof next === 'object' && (next instanceof YNode || next.$type === delta.$deltaAny || $doc.check(next))) {
        break
      }
    }
    insertContent(transaction, parent, currPos, j - i === 1 ? createContentAny1(insert[i]) : new ContentAny(insert.slice(i, j)), formats)
    i = j
  }
}

/**
 * O(1) fast-reject before `d.isEmpty()`: any `lib0/delta` whose last child op is not a `RetainOp`
 * is guaranteed non-empty without enumerating `d.attrs` or checking `marks`/`deleteMarks`.
 *
 * @param {delta.DeltaAny} d
 * @return {boolean}
 */
const deltaIsEmpty = d => {
  const ch = /** @type {any} */ (d.children)
  if (ch != null && ch.start !== undefined) {
    const end = ch.end
    if (end != null && end.$type !== delta.$retainOp) return false
  }
  return d.isEmpty()
}

/**
 * Lazily allocate `fix` and append a `modify` entry at `expectedIndex`.
 *
 * @param {delta.DeltaBuilder<any> | null} fix
 * @param {number} expectedIndex
 * @param {number} fixLen
 * @param {delta.DeltaAny | null} childFix
 * @param {{ [k: string]: any } | undefined} invFormat
 * @return {delta.DeltaBuilder<any>}
 */
const appendModifyFixToDelta = (fix, expectedIndex, fixLen, childFix, invFormat) => {
  const f = fix ?? /** @type {any} */ (delta.create())
  if (expectedIndex > fixLen) f.retain(expectedIndex - fixLen)
  if (invFormat !== undefined) {
    f.useFormats(invFormat)
    f.modify(/** @type {any} */ (childFix ?? delta.create().done(false)))
    f.useFormats(null)
  } else {
    f.modify(/** @type {any} */ (childFix ?? delta.create().done(false)))
  }
  return f
}

/**
 * Resolve the child `YNode` for a deleted GC'd `ContentDeleted` item rehydrated by `renderer`
 * (e.g. `DiffRenderer` under default `gc: true`). When `takeLast` is `true` (map attributes,
 * matching `nodeMapGetDelta`), inspects the newest visible countable piece; otherwise (list
 * children, where `pos.formatText` already split at exact offset) inspects the first visible
 * countable piece. Returns its `YNode` if it is a `ContentType`, or `null` otherwise.
 *
 * @param {AbstractRenderer | null} renderer
 * @param {Item} item
 * @param {boolean} [takeLast=false]
 * @return {YNode<any> | null}
 */
const resolveDeletedRenderedType = (renderer, item, takeLast = false) => {
  if (renderer === null || typeof item._content === 'string' || item._content.constructor !== ContentDeleted) {
    return null
  }
  /** @type {Array<AttributedContent<any>>} */
  const contents = []
  renderer.readContent(contents, item._client, item._clock, true, item.content, 0)
  if (takeLast) {
    for (let i = contents.length - 1; i >= 0; i--) {
      const c = contents[i]
      if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
        return c.content instanceof ContentType ? c.content.type : null
      }
    }
    return null
  }
  for (let i = 0; i < contents.length; i++) {
    const c = contents[i]
    if ((!c.deleted || c.attrs != null) && c.content.isCountable()) {
      return c.content instanceof ContentType ? c.content.type : null
    }
  }
  return null
}

/**
 * Apply a single `ModifyAttrOp` onto `node` inside `transaction`, returning any child fix.
 *
 * @param {Transaction} transaction
 * @param {YNode<any>} node
 * @param {any} op
 * @param {any} origin
 * @param {AbstractRenderer | null} renderer
 * @return {delta.DeltaBuilder<any> | null}
 */
const applyModifyAttrOp = (transaction, node, op, origin, renderer) => {
  // modifyAttr — locate the target renderer-aware: skip writes ignored by the renderer
  // (mode === 2, e.g. future writes after a captured past state); a deleted map value may still be rendered
  let mapItem = node._map.get(/** @type {any} */ (op.key)) ?? null
  while (mapItem !== null && rendererMode(renderer, mapItem) === 2) {
    mapItem = mapItem.left
  }
  if (mapItem !== null && mapItem.deleted && rendererContentLength(renderer, mapItem) > 0) {
    if (typeof mapItem._content !== 'string' && mapItem._content.constructor === ContentType) {
      return /** @type {ContentType} */ (mapItem._content).type.applyDelta(op.value, origin, { renderer })
    }
    const rehydrated = resolveDeletedRenderedType(renderer, mapItem, true)
    if (rehydrated !== null) {
      // Deleted & GC'd but still rendered via `renderer` (e.g. DiffRenderer under `gc: true`):
      // never call `rehydrated.applyDelta` (it belongs to `prevDoc` where it is live) — compute
      // the read-only inverse directly against its rendered state.
      if (deltaIsEmpty(op.value)) return null
      const inv = delta.inverse(op.value, /** @type {any} */ (rehydrated.toDeltaDeep({ renderer })))
      return inv.isEmpty() ? null : /** @type {any} */ (inv)
    }
    error.unexpectedCase()
  }
  const sub = mapItem === null || mapItem.deleted ? undefined : getContentLastValue(mapItem._content)
  if (!(sub instanceof YNode)) {
    error.unexpectedCase()
  }
  if (
    sub.applyDelta === YNode.prototype.applyDelta &&
    sub.doc === transaction.doc &&
    (sub._item === null || !sub._item.deleted)
  ) {
    return deltaIsEmpty(op.value) ? null : applyDeltaInTransaction(transaction, sub, op.value, origin, renderer)
  }
  return sub.applyDelta(op.value, origin, { renderer })
}

/**
 * Core `YNode#applyDelta` implementation running inside an already-open `transaction`.
 * Walks `d.children` (`lib0/list.List`) directly via `.start`/`.next`, enumerates plain-object
 * `d.attrs` without allocating the `Symbol.iterator` generator, dispatches ops by `$type`
 * identity, uses copy-on-write `EMPTY_FORMAT_MAP` in `ItemTextListPosition`, and avoids nested
 * `transact()` / `appendModifyFix` closure allocations.
 *
 * @param {Transaction} transaction
 * @param {YNode<any>} node
 * @param {delta.DeltaAny} d
 * @param {any} origin
 * @param {AbstractRenderer | null} renderer
 * @return {delta.DeltaBuilder<any> | null}
 */
const applyDeltaInTransaction = (transaction, node, d, origin, renderer) => {
  /**
   * The accumulated fix. Its coordinates live in the caller's *expected* space, so they are
   * tracked from `d`'s own ops (`expectedIndex`) — not `currPos.index`, which also counts
   * content that a delete over attributed-deleted ranges leaves rendered.
   *
   * @type {delta.DeltaBuilder<any> | null}
   */
  let fix = null
  let fixLen = 0
  let expectedIndex = 0
  const children = /** @type {any} */ (d.children)
  const hasListChildren = children != null && children.start !== undefined
  const firstChildOp = hasListChildren ? children.start : null
  if (firstChildOp !== null || !hasListChildren) {
    const prevUpdating = (node._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
    const prevUnclosed = (node._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
    const manageMarkers = renderer === null && node._searchMarker !== null
    const reentrantEpochBefore = _reentrantMarkerEpoch
    if (prevUpdating || prevUnclosed) {
      _reentrantMarkerEpoch++
      if (node._searchMarker !== null && node._searchMarker.length > 0) {
        clearSearchMarkers(node._searchMarker)
      }
    }
    if (!prevUpdating && renderer === null) {
      node._flags |= YNODE_FLAG_UPDATING_MARKERS
    }
    try {
      /**
       * @type {ItemTextListPosition | null}
       */
      let currPos = null
      let isFirstOp = true
      /** @type {Array<any> | null} */
      const opList = hasListChildren ? null : Array.from(children)
      let opIdx = 0
      for (
        let op = hasListChildren ? firstChildOp : (opList !== null && opList.length > 0 ? opList[0] : null);
        op !== null;
        op = hasListChildren ? op.next : (++opIdx < /** @type {Array<any>} */ (opList).length ? /** @type {Array<any>} */ (opList)[opIdx] : null)
      ) {
        const opType = op.$type
        if (isFirstOp) {
          isFirstOp = false
          if (opType === delta.$retainOp && isEmptyFormat(op.format) && op.retain > 0) {
            if (manageMarkers && op.retain <= node._length) {
              const marker = findMarker(/** @type {any} */ (node), op.retain - 1)
              if (marker !== null && marker.index < op.retain) {
                const initFormats = marker.formats !== null ? map.copy(marker.formats) : EMPTY_FORMAT_MAP
                currPos = new ItemTextListPosition(marker.p.left, marker.p, marker.index, initFormats, null)
                currPos.formatText(transaction, /** @type {any} */ (node), op.retain - marker.index, emptyFormats)
                expectedIndex += op.length
                continue
              }
            } else if (renderer !== null && isPlainUnattributedRenderer(renderer)) {
              if (findRenderedMarkerForPlainRenderer(node, renderer, op.retain)) {
                const marker = /** @type {ArraySearchMarker} */ (_rmpMarker)
                const rIdx = _rmpIndex
                _rmpMarker = null
                const seekStart = marker.p
                const seekStartLiveIdx = marker.index
                const stepLen = op.retain - rIdx
                const initFormats = marker.formats !== null ? map.copy(marker.formats) : EMPTY_FORMAT_MAP
                currPos = new ItemTextListPosition(seekStart.left, seekStart, rIdx, initFormats, renderer)
                currPos.formatText(transaction, /** @type {any} */ (node), stepLen, emptyFormats)
                if (stepLen >= 64 && currPos.right !== null && (currPos.right.info & 6) === 2 && !currPos.right.marker && node._searchMarker !== null && (node._flags & YNODE_FLAG_HAS_UNDEF_FORMAT) === 0) {
                  let p = /** @type {Item | null} */ (seekStart)
                  let liveIdx = seekStartLiveIdx
                  let walked = 0
                  while (p !== null && p !== currPos.right && walked <= 8192) {
                    if ((p.info & 6) === 2) liveIdx += p.length
                    p = p.right
                    walked++
                  }
                  if (p === currPos.right) {
                    seedSearchMarkerFromMap(node, currPos.right, liveIdx, currPos.currentFormats)
                  }
                }
                expectedIndex += op.length
                continue
              } else if (op.retain >= 64 && node._searchMarker !== null && (node._flags & YNODE_FLAG_HAS_UNDEF_FORMAT) === 0 && node._start !== null) {
                const seekStart = node._start
                currPos = new ItemTextListPosition(null, seekStart, 0, EMPTY_FORMAT_MAP, renderer)
                currPos.formatText(transaction, /** @type {any} */ (node), op.retain, emptyFormats)
                if (currPos.right !== null && (currPos.right.info & 6) === 2 && !currPos.right.marker) {
                  let p = /** @type {Item | null} */ (seekStart)
                  let liveIdx = 0
                  let walked = 0
                  while (p !== null && p !== currPos.right && walked <= 65536) {
                    if ((p.info & 6) === 2) liveIdx += p.length
                    p = p.right
                    walked++
                  }
                  if (p === currPos.right) {
                    seedSearchMarkerFromMap(node, currPos.right, liveIdx, currPos.currentFormats)
                  }
                }
                expectedIndex += op.length
                continue
              }
            }
          }
          currPos = new ItemTextListPosition(null, node._start, 0, EMPTY_FORMAT_MAP, renderer)
        }
        const pos = /** @type {ItemTextListPosition} */ (currPos)
        if (opType === delta.$textOp) {
          insertContent(transaction, /** @type {any} */ (node), pos, op.insert, op.format || emptyFormats)
          expectedIndex += op.length
        } else if (opType === delta.$insertOp) {
          insertContentHelper(transaction, node, pos, op.insert, op.format || emptyFormats)
          expectedIndex += op.length
        } else if (opType === delta.$retainOp) {
          pos.formatText(transaction, /** @type {any} */ (node), op.retain, op.format || emptyFormats)
          expectedIndex += op.length
        } else if (opType === delta.$deleteOp) {
          deleteText(transaction, pos, op.delete)
        } else if (opType === delta.$modifyOp) {
          let item = pos.right
          while (item !== null && rendererContentLength(renderer, item) === 0) { item = item.right }
          if (item == null) { error.unexpectedCase() }
          /** @type {YNode<any> | null} */
          let itemType = null
          let isRehydrated = false
          if (typeof item._content !== 'string' && item._content.constructor === ContentType) {
            itemType = /** @type {ContentType} */ (item._content).type
          } else if (item.deleted) {
            itemType = resolveDeletedRenderedType(renderer, item)
            isRehydrated = itemType !== null
          }
          if (itemType === null) { error.unexpectedCase() }
          if (item.deleted) {
            // deleted but rendered: revert instead of apply. Advance the cursor first (populating
            // `currentFormats` with any markers up to the node) without applying `op.format`, then
            // compute the inverse without mutating any doc (rehydrated nodes live in `prevDoc`).
            pos.formatText(transaction, /** @type {any} */ (node), 1, emptyFormats)
            /** @type {{ [k:string]: any }|undefined} */
            let invFormat
            for (const k in op.format) {
              if (!object.hasProperty(op.format, k)) continue
              if (invFormat === undefined) invFormat = {}
              setOwnProp(invFormat, k, pos.currentFormats.get(k) ?? null)
            }
            /** @type {delta.DeltaBuilder<any> | null} */
            let childFix = null
            if (isRehydrated) {
              if (!deltaIsEmpty(op.value)) {
                const inv = delta.inverse(op.value, /** @type {any} */ (itemType.toDeltaDeep({ renderer })))
                if (!inv.isEmpty()) {
                  childFix = /** @type {any} */ (inv)
                }
              }
            } else {
              childFix = itemType.applyDelta(op.value, origin, { renderer })
            }
            if (childFix !== null || invFormat !== undefined) {
              fix = appendModifyFixToDelta(fix, expectedIndex, fixLen, childFix, invFormat)
              fixLen = expectedIndex + 1
            }
          } else {
            const childFix = (
              itemType.applyDelta === YNode.prototype.applyDelta &&
              itemType.doc === transaction.doc &&
              (itemType._item === null || !itemType._item.deleted)
            )
              ? (deltaIsEmpty(op.value) ? null : applyDeltaInTransaction(transaction, itemType, op.value, origin, renderer))
              : itemType.applyDelta(op.value, origin, { renderer })
            pos.formatText(transaction, /** @type {any} */ (node), 1, op.format || emptyFormats)
            if (childFix !== null) {
              fix = appendModifyFixToDelta(fix, expectedIndex, fixLen, childFix, undefined)
              fixLen = expectedIndex + 1
            }
          }
          expectedIndex += 1
        } else {
          error.unexpectedCase()
        }
      }
    } catch (err) {
      if ((renderer === null || prevUpdating) && node._searchMarker !== null && node._searchMarker.length > 0) {
        clearSearchMarkers(node._searchMarker)
      }
      throw err
    } finally {
      if (prevUpdating) {
        if (node._searchMarker !== null && node._searchMarker.length > 0) {
          clearSearchMarkers(node._searchMarker)
        }
      } else if (renderer === null) {
        node._flags &= ~YNODE_FLAG_UPDATING_MARKERS
        if (_reentrantMarkerEpoch !== reentrantEpochBefore && node._searchMarker !== null && node._searchMarker.length > 0) {
          clearSearchMarkers(node._searchMarker)
        }
      }
    }
  }
  const dAttrs = /** @type {any} */ (d.attrs)
  if (dAttrs != null) {
    if (dAttrs.constructor === Object) {
      for (const k in dAttrs) {
        if (!object.hasProperty(dAttrs, k)) continue
        const op = dAttrs[k]
        const attrType = op.$type
        if (attrType === delta.$setAttrOp) {
          nodeMapSet(transaction, /** @type {any} */ (node), /** @type {any} */ (op.key), op.value)
        } else if (attrType === delta.$deleteAttrOp) {
          nodeMapDelete(transaction, /** @type {any} */ (node), /** @type {any} */ (op.key), renderer)
        } else {
          const subFix = applyModifyAttrOp(transaction, node, op, origin, renderer)
          if (subFix !== null) {
            const f = fix ?? (fix = /** @type {any} */ (delta.create()))
            f.modifyAttr(/** @type {any} */ (op.key), /** @type {any} */ (subFix))
          }
        }
      }
    } else {
      for (const op of dAttrs) {
        const attrType = op.$type
        if (attrType === delta.$setAttrOp) {
          nodeMapSet(transaction, /** @type {any} */ (node), /** @type {any} */ (op.key), op.value)
        } else if (attrType === delta.$deleteAttrOp) {
          nodeMapDelete(transaction, /** @type {any} */ (node), /** @type {any} */ (op.key), renderer)
        } else {
          const subFix = applyModifyAttrOp(transaction, node, op, origin, renderer)
          if (subFix !== null) {
            const f = fix ?? (fix = /** @type {any} */ (delta.create()))
            f.modifyAttr(/** @type {any} */ (op.key), /** @type {any} */ (subFix))
          }
        }
      }
    }
  }
  return fix !== null && !(/** @type {delta.DeltaBuilder<any>} */ (fix).done(false).isEmpty()) ? fix : null
}

/**
 * Whether a piece read by {@link AbstractRenderer#readContent} occupies positions in the rendered
 * state: countable, and alive (or restored) or deleted under an attribution.
 *
 * @param {AttributedContent<any>} c
 */
const isRenderedCountable = c => c.content.isCountable() && (!c.deleted || c.attrs != null)

/**
 * Position an `ItemTextListPosition` at `index` on a live, renderer-free `YNode` using
 * `ArraySearchMarker`s when available. Throws `'Exceeded content range'` if `index > node._length`.
 *
 * @param {Transaction} transaction
 * @param {YNode<any>} node
 * @param {number} index
 * @param {boolean} needMutableFormats
 * @return {ItemTextListPosition}
 */
const seekPosition = (transaction, node, index, needMutableFormats) => {
  if (index > 0) {
    if (node._searchMarker !== null && index <= node._length) {
      const marker = findMarker(node, index - 1)
      if (marker !== null && marker.index < index) {
        const initFormats = marker.formats !== null
          ? map.copy(marker.formats)
          : (needMutableFormats ? new Map() : EMPTY_FORMAT_MAP)
        const pos = new ItemTextListPosition(marker.p.left, marker.p, marker.index, initFormats, null)
        pos.formatText(transaction, node, index - marker.index, emptyFormats)
        return pos
      }
    }
    const pos = new ItemTextListPosition(null, node._start, 0, needMutableFormats ? new Map() : EMPTY_FORMAT_MAP, null)
    pos.formatText(transaction, node, index, emptyFormats)
    return pos
  }
  return new ItemTextListPosition(null, node._start, 0, needMutableFormats ? new Map() : EMPTY_FORMAT_MAP, null)
}

/**
 * Deletes `length` positions of the rendered state (as `currPos.renderer` renders it) after
 * `currPos`. Content the renderer ignores is not part of that state and is stepped over, so
 * deleting through a view of a captured past state leaves the content written since untouched.
 *
 * @param {Transaction} transaction
 * @param {ItemTextListPosition} currPos
 * @param {number} length
 * @return {ItemTextListPosition}
 *
 * @private
 * @function
 */
export const deleteText = (transaction, currPos, length) => {
  const startLength = length
  const delStart = currPos.index
  const start = currPos.right
  const startFormats = (start !== null && (/** @type {YNode<any>} */ (start.parent)._flags & YNODE_FLAG_HAS_FORMATTING) !== 0)
    ? map.copy(currPos.currentFormats)
    : null
  const renderer = currPos.renderer
  while (length > 0 && currPos.right !== null) {
    const item = currPos.right
    const mode = rendererMode(renderer, item)
    const r = /** @type {AbstractRenderer} */ (renderer) // used only if mode !== 0, which implies a renderer
    if (mode === 2) {
      // ignored (alive or deleted): not part of the rendered state the caller addresses — step
      // over it
    } else if (!item.deleted && item.countable) {
      if (mode === 0 || r.contentLength(item) === item.length) {
        // rendered in full
        if (length < item.length) {
          getItemCleanStartRaw(transaction, item._client, item._clock + length)
        }
        length -= item.length
        item.delete(transaction)
      } else {
        // alive, but partly ignored (e.g. typing after a captured past state that merged into the
        // captured item): delete only what renders. Handle the item's leading run — rendered or
        // ignored — and leave the rest of the item to the next iteration.
        /**
         * @type {Array<AttributedContent<any>>}
         */
        const contents = []
        r.readContent(contents, item._client, item._clock, false, item.content, 0)
        let runEnd = item._clock
        for (let i = 0; i < contents.length && contents[i].clock === runEnd && isRenderedCountable(contents[i]); i++) {
          runEnd += contents[i].content.getLength()
        }
        if (runEnd > item._clock) {
          // a leading rendered run: delete (a prefix of) it
          const len = math.min(runEnd - item._clock, length)
          if (len < item.length) {
            getItemCleanStartRaw(transaction, item._client, item._clock + len)
          }
          length -= len
          item.delete(transaction)
        } else {
          // a leading ignored part: split it off — the cursor steps over it (rendered length 0)
          const next = contents.find(isRenderedCountable)
          if (next !== undefined) {
            getItemCleanStartRaw(transaction, item._client, next.clock)
          }
        }
      }
    } else if (mode === 1) {
      /**
       * @type {Array<AttributedContent<any>>}
       */
      const contents = []
      r.readContent(contents, item._client, item._clock, true, item.content, 0)
      let splitClock = -1
      for (let i = 0; i < contents.length; i++) {
        const c = contents[i]
        if (isRenderedCountable(c)) {
          if (length === 0) {
            // the delete is exhausted but this item renders more content — split so the cursor
            // advances only past the consumed part (mirrors formatText's renderer branch);
            // otherwise every following op of the same delta targets too far right
            splitClock = c.clock
            break
          }
          // deleting already deleted content (rendered under an attribution, or restored). store
          // that information in a meta property, but do nothing
          const pieceLen = c.content.getLength()
          const contentLen = math.min(pieceLen, length)
          map.setIfUndefined(transaction.meta, 'attributedDeletes', createIdSet).add(item._client, c.clock, contentLen)
          length -= contentLen
          if (contentLen < pieceLen) {
            splitClock = c.clock + contentLen
            break
          }
        }
      }
      if (splitClock >= 0) {
        getItemCleanStartRaw(transaction, item._client, splitClock)
      } else {
        const lastContent = contents.length > 0 ? contents[contents.length - 1] : null
        const nextItemClock = item._clock + item.length
        const nextContentClock = lastContent != null ? lastContent.clock + lastContent.content.getLength() : nextItemClock
        if (nextContentClock < nextItemClock) {
          getItemCleanStartRaw(transaction, item._client, nextContentClock)
        }
      }
    }
    currPos.forward()
  }
  if (start && startFormats !== null) {
    if (currPos.currentFormats === EMPTY_FORMAT_MAP) {
      currPos.currentFormats = new Map()
    }
    cleanupFormattingGap(transaction, start, currPos.right, startFormats, currPos.currentFormats)
  }
  if (renderer === null && startLength > length) {
    const anchor = currPos.left || currPos.right
    if (anchor !== null) {
      const parent = /** @type {YNode<any>} */ (anchor.parent)
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        updateMarkerChanges(parent._searchMarker, delStart, -startLength + length)
      }
    }
  }
  return currPos
}

/**
 * Shared frozen empty sentinel for `YNode._searchMarker` so un-indexed `YNode`s avoid
 * allocating an empty `Array` per node while preserving `node._searchMarker = null` as the
 * explicit marker-disable sentinel and `node._searchMarker.length === 0` for read guards.
 *
 * @type {Array<ArraySearchMarker>}
 */
const EMPTY_SEARCH_MARKERS = /** @type {any} */ (Object.freeze([]))

export class ArraySearchMarker {
  /**
   * @param {Item} p
   * @param {number} index
   * @param {Map<string, any> | null} [formats=null]
   */
  constructor (p, index, formats = null) {
    p.marker = true
    this.p = p
    this.index = index
    this.formats = formats
    this.timestamp = globalSearchMarkerTimestamp++
  }
}

/**
 * @param {ArraySearchMarker} marker
 */
const refreshMarkerTimestamp = marker => { marker.timestamp = globalSearchMarkerTimestamp++ }

/**
 * This is rather complex so this function is the only thing that should overwrite a marker
 *
 * @param {ArraySearchMarker} marker
 * @param {Item} p
 * @param {number} index
 * @param {Map<string, any> | null} [formats=null]
 */
const overwriteMarker = (marker, p, index, formats = null) => {
  marker.p.marker = false
  marker.p = p
  p.marker = true
  marker.index = index
  marker.formats = formats
  marker.timestamp = globalSearchMarkerTimestamp++
}

/**
 * Evict markers whose target item is deleted or whose index falls within `[startIndex, endIndex]`.
 *
 * @param {Array<ArraySearchMarker>} searchMarker
 * @param {number} startIndex
 * @param {number} endIndex
 */
const evictMarkersInRange = (searchMarker, startIndex, endIndex) => {
  for (let i = searchMarker.length - 1; i >= 0; i--) {
    const m = searchMarker[i]
    if (m.p.deleted || (m.index >= startIndex && m.index <= endIndex)) {
      m.p.marker = false
      searchMarker.splice(i, 1)
    }
  }
}

/**
 * @param {Array<ArraySearchMarker>} searchMarker
 * @param {Item} p
 * @param {number} index
 * @param {Map<string, any> | null} [formats=null]
 */
const markPosition = (searchMarker, p, index, formats = null) => {
  if (searchMarker.length >= maxSearchMarker) {
    // override oldest marker (we don't want to create more objects)
    let oldest = searchMarker[0]
    for (let i = 1; i < searchMarker.length; i++) {
      if (searchMarker[i].timestamp < oldest.timestamp) {
        oldest = searchMarker[i]
      }
    }
    overwriteMarker(oldest, p, index, formats)
    return oldest
  } else {
    // create new marker
    const pm = new ArraySearchMarker(p, index, formats)
    searchMarker.push(pm)
    return pm
  }
}

/**
 * Search marker help us to find positions in the associative array faster.
 *
 * They speed up the process of finding a position without much bookkeeping.
 *
 * A maximum of `maxSearchMarker` objects are created.
 *
 * This function always returns a refreshed marker (updated timestamp)
 *
 * @param {YNode} yarray
 * @param {number} index
 */
export const findMarker = (yarray, index) => {
  const searchMarker = yarray._searchMarker
  if (yarray._start === null || index <= 0 || searchMarker === null || (yarray._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0) {
    return null
  }
  const hasFormatting = (yarray._flags & YNODE_FLAG_HAS_FORMATTING) !== 0
  /**
   * @type {ArraySearchMarker | null}
   */
  let marker = null
  if (searchMarker.length > 0) {
    if (hasFormatting) {
      // Strictly <= index so formatted mode only walks forward (ContentFormat cannot be inverted backwards)
      let bestIndex = -1
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        if (m.index <= index && m.index > bestIndex) {
          bestIndex = m.index
          marker = m
        }
      }
    } else {
      let bestDist = index
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        const dist = math.abs(index - m.index)
        if (dist < bestDist) {
          bestDist = dist
          marker = m
        }
      }
    }
  }
  let p = yarray._start
  let pindex = 0
  /**
   * @type {Map<string, any> | null}
   */
  let formats = null
  let formatsCopied = false
  if (marker !== null) {
    p = marker.p
    pindex = marker.index
    formats = marker.formats
    refreshMarkerTimestamp(marker) // we used it, we might need to use it again
  }
  const stride = yarray._length / maxSearchMarker
  const canSeedBreadcrumbs = searchMarker.length > 0 && stride >= 64 && (index - pindex) >= stride * 2 && (!hasFormatting || (yarray._flags & YNODE_FLAG_HAS_UNDEF_FORMAT) === 0)
  const halfStride = stride * 0.5
  let lastBreadcrumbBucket = canSeedBreadcrumbs ? Math.floor(pindex / stride) : -1
  // iterate to right if possible
  if (!hasFormatting) {
    while (p.right !== null && pindex < index) {
      if ((p.info & 6) === 2) {
        if (index < pindex + p.length) {
          break
        }
        if (canSeedBreadcrumbs && !p.marker && index - pindex >= halfStride) {
          const b = Math.floor(pindex / stride)
          if (b > lastBreadcrumbBucket) {
            lastBreadcrumbBucket = b
            marker = markPosition(searchMarker, p, pindex, null)
          }
        }
        pindex += p.length
      }
      p = p.right
    }
    // iterate to left if necessary (unformatted mode only)
    while (p.left !== null && pindex > index) {
      p = p.left
      if ((p.info & 6) === 2) {
        pindex -= p.length
      }
    }
  } else {
    while (p.right !== null && pindex < index) {
      if ((p.info & 4) === 0) {
        if ((p.info & 2) !== 0) {
          if (index < pindex + p.length) {
            break
          }
          if (canSeedBreadcrumbs && !p.marker && index - pindex >= halfStride) {
            const b = Math.floor(pindex / stride)
            if (b > lastBreadcrumbBucket) {
              lastBreadcrumbBucket = b
              const bFormats = (formats !== null && formats.size > 0) ? map.copy(formats) : null
              marker = markPosition(searchMarker, p, pindex, bFormats)
            }
          }
          pindex += p.length
        } else if (typeof p._content !== 'string' && p._content.constructor === ContentFormat) {
          if (!formatsCopied) {
            formats = formats !== null ? map.copy(formats) : new Map()
            formatsCopied = true
          }
          updateCurrentFormats(/** @type {Map<string, any>} */ (formats), /** @type {ContentFormat} */ (p._content))
        }
      }
      p = p.right
    }
    // In formatted mode, advance past deleted/format items updating `formats` so the marker
    // lands on an undeleted countable item.
    while (p.right !== null && (p.info & 6) !== 2) {
      if ((p.info & 4) === 0 && typeof p._content !== 'string' && p._content.constructor === ContentFormat) {
        if (!formatsCopied) {
          formats = formats !== null ? map.copy(formats) : new Map()
          formatsCopied = true
        }
        updateCurrentFormats(/** @type {Map<string, any>} */ (formats), /** @type {ContentFormat} */ (p._content))
      }
      p = p.right
    }
    if ((p.info & 6) !== 2) {
      return null
    }
  }
  // Note: we intentionally do NOT walk left across same-client contiguous siblings here.
  // `Item.prototype.mergeWith` safely migrates and deduplicates `searchMarker` entries when
  // adjacent items merge at transaction cleanup (adjusting `marker.index` and preserving
  // `marker.formats` because `mergeWith` never merges across `ContentFormat`). Walking left
  // collapses `_searchMarker` to index 0 on non-mergeable siblings (`ContentType` / `YNode`,
  // `ContentBinary`, `ContentEmbed`) and degrades sequential edits inside `transact` to O(N^2).
  // Preserve 1-to-1 bijection between `Item.marker` and `searchMarker` entries
  if (marker !== null && marker.p === p) {
    return marker
  }
  if (p.marker) {
    for (let i = 0; i < searchMarker.length; i++) {
      const m = searchMarker[i]
      if (m.p === p) {
        refreshMarkerTimestamp(m)
        return m
      }
    }
  }
  const storeFormats = (hasFormatting && formats !== null && formats.size > 0)
    ? (formatsCopied ? formats : map.copy(formats))
    : null
  if (
    marker !== null &&
    math.abs(marker.index - pindex) < stride &&
    (stride < 1 || Math.floor(marker.index / stride) === Math.floor(pindex / stride))
  ) {
    // adjust existing marker within the same stride bucket (never drag across bucket boundaries)
    overwriteMarker(marker, p, pindex, storeFormats)
    return marker
  } else {
    // create new marker (materialize mutable array lazily from shared empty sentinel)
    if (searchMarker === EMPTY_SEARCH_MARKERS) {
      const pm = new ArraySearchMarker(p, pindex, storeFormats)
      yarray._searchMarker = [pm]
      return pm
    }
    return markPosition(searchMarker, p, pindex, storeFormats)
  }
}

/**
 * Update markers when a change happened.
 *
 * This should be called before doing a deletion!
 *
 * @param {Array<ArraySearchMarker>} searchMarker
 * @param {number} index
 * @param {number} len If insertion, len is positive. If deletion, len is negative.
 */
export const updateMarkerChanges = (searchMarker, index, len) => {
  if (len < 0) {
    const delEnd = index - len
    for (let i = searchMarker.length - 1; i >= 0; i--) {
      const m = searchMarker[i]
      if (m.p.deleted || (m.index >= index && m.index <= delEnd)) {
        m.p.marker = false
        searchMarker.splice(i, 1)
      } else if (m.index > delEnd) {
        m.index += len
      }
    }
    return
  }
  for (let i = searchMarker.length - 1; i >= 0; i--) {
    const m = searchMarker[i]
    if (m.p.deleted || !m.p.countable) {
      if (m.formats !== null) {
        m.p.marker = false
        searchMarker.splice(i, 1)
        continue
      }
      /**
       * @type {Item|null}
       */
      let p = m.p
      p.marker = false
      // Iterate marker to prev undeleted countable position so we know what to do when updating a position
      while (p && (p.deleted || !p.countable)) {
        p = p.left
        if (p && !p.deleted) {
          if (p.countable) {
            // adjust position. the loop should break now
            m.index -= p.length
          } else if (typeof p._content !== 'string' && p._content.constructor === ContentFormat) {
            // Do not cross a ContentFormat backwards when repairing a marker
            p = null
            break
          }
        }
      }
      if (p === null || p.marker === true) {
        // remove search marker if updated position is null or if position is already marked
        searchMarker.splice(i, 1)
        continue
      }
      m.p = p
      p.marker = true
    }
    if (index <= m.index) {
      m.index += len
    }
  }
}

/**
 * Clear all search markers and reset the marker bit on each referenced Item.
 *
 * @param {Array<ArraySearchMarker>} searchMarker
 */
export const clearSearchMarkers = searchMarker => {
  if (searchMarker.length === 0) return
  for (let i = 0; i < searchMarker.length; i++) {
    searchMarker[i].p.marker = false
  }
  searchMarker.length = 0
}

/**
 * Zero-allocation `Map` / `IdSet` inspection helpers (strictly synchronous, never invoking user
 * code; callers read and clear reference slots immediately).
 */
let _firstClientKey = -1
/** @type {import('./utils/ids.js').IdRanges | null} */
let _firstClientVal = null
/**
 * @param {import('./utils/ids.js').IdRanges} v
 * @param {number} k
 */
const _captureFirstClient = (v, k) => {
  _firstClientKey = k
  _firstClientVal = v
}

let _summedClientIds = 0
/**
 * @param {import('./utils/ids.js').IdRanges} dr
 */
const _accumulateClientIds = dr => {
  const sr = dr.getIds()
  for (let i = 0; i < sr.length; i++) {
    _summedClientIds += sr[i].len
  }
}

/** @type {YNode<any> | null} */
let _cmcTarget = null
/** @type {IdSet | null} */
let _cmcRenderSet = null
let _cmcSingleClient = -2
/** @type {Array<import('./utils/ids.js').IdRange> | null} */
let _cmcSingleRanges = null
let _cmcSingleMin = 0
let _cmcSingleMax = 0
let _cmcSingleStart = 0
let _cmcSingleEnd = 0
let _cmcCount = 0
/** @type {Array<Item>} */
const _cmcItems = []
/** @type {delta.Formats | null} */
let _initFmtTarget = null

/**
 * Sentinel value stored in `prevDiffMap` to represent a synced entry without calling `Map#delete`.
 * @type {any}
 */
const FMT_SYNCED = {}

/** @type {delta.Formats | null} */
let _matFmtTarget = null

/**
 * Zero-closure `Map#forEach` callback materializing entries from an active format or diff `Map`
 * into `_matFmtTarget` preserving exact JS property insertion order.
 *
 * @param {any} v
 * @param {string} k
 */
const _materializeFmtEntry = (v, k) => {
  setOwnProp(/** @type {delta.Formats} */ (_matFmtTarget), k, v)
}

/**
 * Materialize an immutable fast-properties `delta.Formats` object from `fmtMap` preserving
 * exact key insertion order (matching `delete obj[k]` + `setOwnProp(obj, k, v)`).
 *
 * @param {Map<string, any>} fmtMap
 * @return {delta.Formats}
 */
const materializeFormatObj = fmtMap => {
  /** @type {delta.Formats} */
  const out = {}
  _matFmtTarget = out
  try {
    fmtMap.forEach(_materializeFmtEntry)
  } finally {
    _matFmtTarget = null
  }
  return out
}

/** @type {Map<string, any> | null} */
let _seedFmtMapTarget = null

/**
 * Zero-closure `Map#forEach` callback copying non-null entries from `sm.formats` into `_seedFmtMapTarget`.
 *
 * @param {any} v
 * @param {string} k
 */
const _seedFmtFromMarker = (v, k) => {
  if (v != null) {
    /** @type {Map<string, any>} */ (_seedFmtMapTarget).set(k, v)
  }
}

/**
 * Zero-closure `Map#forEach` callback copying non-null marker formats into `_initFmtTarget`.
 *
 * @param {any} v
 * @param {string} k
 */
const _copyMarkerFmt = (v, k) => {
  if (v != null) {
    setOwnProp(/** @type {delta.Formats} */ (_initFmtTarget), k, v)
  }
}

/**
 * Zero-closure `Map#forEach` callback counting direct live list child `YNode`s of `_cmcTarget`
 * that are in `modified` and NOT already covered by `_cmcRenderSet` (so they will emit `d.modify`),
 * and capturing up to 256 of their `Item`s in `_cmcItems` for marker fast-start.
 *
 * @param {Set<string | null>} _subs
 * @param {YNode<any>} mnode
 */
const _collectModifiedChild = (_subs, mnode) => {
  const it = mnode._item
  if (it !== null && it.parent === _cmcTarget && it.parentSub === null && !it.deleted) {
    if (
      _cmcRenderSet === null ||
      itemCoverageFast(_cmcRenderSet, _cmcSingleClient, _cmcSingleRanges, _cmcSingleMin, _cmcSingleMax, _cmcSingleStart, _cmcSingleEnd, it._client, it._clock, 1) === 0
    ) {
      _cmcCount++
      if (_cmcItems.length < 256) {
        _cmcItems.push(it)
      }
    }
  }
}

/**
 * Count direct live list child `YNode`s of `node` in `modified` that are disjoint from
 * `itemsToRender` (i.e. will be emitted via `d.modify`), populating `_cmcItems` (up to 256)
 * for `findChangeRenderStart`. Caller MUST clear `_cmcItems.length = 0` before any recursive
 * `toDelta` call.
 *
 * @param {YNode<any>} node
 * @param {Map<YNode<any>, Set<string | null>> | null} modified
 * @param {IdSet | null} itemsToRender
 * @param {number} singleClient
 * @param {Array<import('./utils/ids.js').IdRange> | null} singleRanges
 * @param {number} singleMin
 * @param {number} singleMax
 * @param {number} singleStart
 * @param {number} singleEnd
 * @param {Set<YNode<any>> | null} [modifiedParents=null]
 * @return {number}
 */
const collectModifiedChildren = (node, modified, itemsToRender, singleClient, singleRanges, singleMin, singleMax, singleStart, singleEnd, modifiedParents = null) => {
  _cmcItems.length = 0
  if (modified === null || modified.size === 0) return 0
  if (modifiedParents !== null && !modifiedParents.has(node)) return 0
  if (modified.size === 1 && modified.has(node)) return 0
  _cmcTarget = node
  _cmcRenderSet = itemsToRender
  _cmcSingleClient = singleClient
  _cmcSingleRanges = singleRanges
  _cmcSingleMin = singleMin
  _cmcSingleMax = singleMax
  _cmcSingleStart = singleStart
  _cmcSingleEnd = singleEnd
  _cmcCount = 0
  try {
    modified.forEach(_collectModifiedChild)
  } catch (err) {
    _cmcItems.length = 0
    throw err
  } finally {
    _cmcTarget = null
    _cmcRenderSet = null
    _cmcSingleRanges = null
  }
  return _cmcCount
}

/**
 * Seed a search marker on `node` at an already-verified `(item, index)` pair (and optional
 * active format object for formatted nodes), enforcing `node._length / maxSearchMarker` spacing.
 *
 * @param {YNode<any>} node
 * @param {Item} item
 * @param {number} index
 * @param {delta.Formats | null} currentFormatsObj
 */
const seedSearchMarkerInternal = (node, item, index, currentFormatsObj) => {
  const searchMarker = node._searchMarker
  if ((node._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_HAS_UNDEF_FORMAT | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0 || searchMarker === null || item.deleted || !item.countable || item.marker) {
    return
  }
  /** @type {Map<string, any> | null} */
  let storeFormats = null
  if ((node._flags & YNODE_FLAG_HAS_FORMATTING) !== 0 && currentFormatsObj !== null) {
    for (const k in currentFormatsObj) {
      if (object.hasProperty(currentFormatsObj, k)) {
        if (storeFormats === null) storeFormats = new Map()
        storeFormats.set(k, currentFormatsObj[k])
      }
    }
  }
  if (searchMarker === EMPTY_SEARCH_MARKERS) {
    node._searchMarker = [new ArraySearchMarker(item, index, storeFormats)]
    return
  }
  /** @type {ArraySearchMarker | null} */
  let nearest = null
  let nearestDist = node._length / maxSearchMarker
  for (let i = 0; i < searchMarker.length; i++) {
    const m = searchMarker[i]
    const dist = math.abs(m.index - index)
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = m
    }
  }
  if (nearest !== null) {
    overwriteMarker(nearest, item, index, storeFormats)
  } else {
    markPosition(searchMarker, item, index, storeFormats)
  }
}

/**
 * Seed a formatted search marker on `node` directly from a `Map<string, any>` of active formats,
 * avoiding throwaway plain format object allocation.
 *
 * @param {YNode<any>} node
 * @param {Item} item
 * @param {number} index
 * @param {Map<string, any>} fmtMap
 */
const seedSearchMarkerFromMap = (node, item, index, fmtMap) => {
  const searchMarker = node._searchMarker
  if ((node._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_HAS_UNDEF_FORMAT | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0 || searchMarker === null || (item.info & 4) !== 0 || !item.countable || item.marker) {
    return
  }
  const storeFormats = ((node._flags & YNODE_FLAG_HAS_FORMATTING) !== 0 && fmtMap.size > 0)
    ? new Map(fmtMap)
    : null
  if (searchMarker === EMPTY_SEARCH_MARKERS) {
    node._searchMarker = [new ArraySearchMarker(item, index, storeFormats)]
    return
  }
  /** @type {ArraySearchMarker | null} */
  let nearest = null
  let nearestDist = node._length / maxSearchMarker
  for (let i = 0; i < searchMarker.length; i++) {
    const m = searchMarker[i]
    const dist = math.abs(m.index - index)
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = m
    }
  }
  if (nearest !== null) {
    overwriteMarker(nearest, item, index, storeFormats)
  } else {
    markPosition(searchMarker, item, index, storeFormats)
  }
}

/**
 * Return the exact 0-based countable child-list index of live countable `targetItem` in `node`
 * (or `-1` if not found), using `node._searchMarker` in O(1) when marked or within 2048 left
 * steps and seeding a search marker after walking `>= 64` items from `node._start`.
 *
 * @param {YNode<any>} node
 * @param {Item} targetItem
 * @return {number}
 */
const findListItemIndex = (node, targetItem) => {
  const searchMarker = node._searchMarker
  const canUseMarkers = searchMarker !== null && !node._updatingMarkers
  if (canUseMarkers && searchMarker.length > 0) {
    if (!targetItem.deleted && targetItem.marker) {
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        if (m.p === targetItem) {
          refreshMarkerTimestamp(m)
          return m.index
        }
      }
    }
    let lp = targetItem.left
    let rp = targetItem.right
    let leftAcc = 0
    let rightAcc = (targetItem.info & 6) === 2 ? targetItem.length : 0
    let steps = 0
    while (steps < 2048) {
      if (lp === null) {
        if (steps >= 64 && (node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
          seedSearchMarkerInternal(node, targetItem, leftAcc, null)
        }
        return leftAcc
      }
      if ((lp.info & 6) === 2) {
        leftAcc += lp.length
      }
      if (lp.marker) {
        for (let i = 0; i < searchMarker.length; i++) {
          const m = searchMarker[i]
          if (m.p === lp) {
            if ((m.p.info & 6) === 2) {
              refreshMarkerTimestamp(m)
              const idx = m.index + leftAcc
              if (steps >= 64 && (node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
                seedSearchMarkerInternal(node, targetItem, idx, null)
              }
              return idx
            }
            break
          }
        }
        break
      }
      lp = lp.left
      if (rp === null) {
        const idx = node._length - rightAcc
        if (steps >= 64 && (node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
          seedSearchMarkerInternal(node, targetItem, idx, null)
        }
        return idx
      }
      if (rp.marker) {
        for (let i = 0; i < searchMarker.length; i++) {
          const m = searchMarker[i]
          if (m.p === rp) {
            if ((m.p.info & 6) === 2) {
              refreshMarkerTimestamp(m)
              const idx = m.index - rightAcc
              if (steps >= 64 && (node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
                seedSearchMarkerInternal(node, targetItem, idx, null)
              }
              return idx
            }
            break
          }
        }
        break
      }
      if ((rp.info & 6) === 2) {
        rightAcc += rp.length
      }
      rp = rp.right
      steps++
    }
  }
  const hasFormatting = (node._flags & YNODE_FLAG_HAS_FORMATTING) !== 0
  /** @type {delta.Formats | null} */
  let currentFormats = null
  let idx = 0
  let steps = 0
  for (let p = node._start; p !== null; p = p.right) {
    if (p === targetItem) {
      if (canUseMarkers && steps >= 64) {
        seedSearchMarkerInternal(node, targetItem, idx, currentFormats)
      }
      return idx
    }
    if (!p.deleted) {
      if (p.countable) {
        idx += p.length
      } else if (hasFormatting && typeof p._content !== 'string' && p._content.constructor === ContentFormat) {
        const { key, value } = /** @type {ContentFormat} */ (p._content)
        if (value == null) {
          if (currentFormats !== null) delete currentFormats[key]
        } else {
          if (currentFormats === null) currentFormats = {}
          setOwnProp(currentFormats, key, value)
        }
      }
    }
    steps++
  }
  return -1
}

/**
 * Bounded bidirectional marker-only index lookup for live list item `targetItem` inside `node`.
 * Returns exact 0-based live countable index if resolved within `maxSteps` bidirectional hops
 * (via a live `ArraySearchMarker` or list boundary), or `-1` otherwise (zero full-list scan).
 *
 * @param {YNode<any>} node
 * @param {Item} targetItem
 * @param {number} maxSteps
 * @return {number}
 */
const findListItemIndexBounded = (node, targetItem, maxSteps) => {
  const searchMarker = node._searchMarker
  if (searchMarker === null || searchMarker.length === 0 || node._updatingMarkers) {
    return -1
  }
  if (!targetItem.deleted && targetItem.marker) {
    for (let i = 0; i < searchMarker.length; i++) {
      const m = searchMarker[i]
      if (m.p === targetItem) {
        refreshMarkerTimestamp(m)
        return m.index
      }
    }
  }
  let lp = targetItem.left
  let rp = targetItem.right
  let leftAcc = 0
  let rightAcc = (targetItem.info & 6) === 2 ? targetItem.length : 0
  let steps = 0
  while (steps < maxSteps) {
    if (lp === null) {
      return leftAcc
    }
    if ((lp.info & 6) === 2) {
      leftAcc += lp.length
    }
    if (lp.marker) {
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        if (m.p === lp) {
          if ((m.p.info & 6) === 2) {
            refreshMarkerTimestamp(m)
            return m.index + leftAcc
          }
          break
        }
      }
      return -1
    }
    lp = lp.left
    if (rp === null) {
      return node._length - rightAcc
    }
    if (rp.marker) {
      for (let i = 0; i < searchMarker.length; i++) {
        const m = searchMarker[i]
        if (m.p === rp) {
          if ((m.p.info & 6) === 2) {
            refreshMarkerTimestamp(m)
            return m.index - rightAcc
          }
          break
        }
      }
      return -1
    }
    if ((rp.info & 6) === 2) {
      rightAcc += rp.length
    }
    rp = rp.right
    steps++
  }
  return -1
}

/**
 * Scratch output slots for `findChangeRenderStart` (non-reentrant: callers read both immediately
 * before any recursive `toDelta` call), eliminating a per-call result object allocation.
 * @type {ArraySearchMarker | null}
 */
let _crsMarker = null
let _crsLocalIds = 0

/**
 * For a `renderer === null` change render (`canEarlyExit`), scan the `Item`s in `doc.store`
 * covered by `itemsToRender` plus any direct modified child `Item`s (within a tight item/step
 * budget) to populate:
 * - `_crsLocalIds`: exact count of `itemsToRender` IDs belonging to `node`'s child list
 *   (`parent === node && parentSub === null`)
 * - `_crsMarker`: the leftmost valid `ArraySearchMarker` at or strictly before every changed child
 *   item and every modified child item (or `null` if markers are unavailable or any target has no
 *   marker within the step budget).
 * Returns `false` when `doc` is null or the `itemsToRender` scan budget is exceeded.
 *
 * @param {YNode<any>} node
 * @param {IdSet} itemsToRender
 * @param {number} singleClient
 * @param {Array<import('./utils/ids.js').IdRange> | null} singleRanges
 * @param {Array<Item> | null} [modChildItems=null]
 * @param {number} [modChildCount=0]
 * @return {boolean}
 */
const findChangeRenderStart = (node, itemsToRender, singleClient, singleRanges, modChildItems = null, modChildCount = 0) => {
  const doc = node.doc
  if (doc === null || itemsToRender.clients.size > 4) {
    return false
  }
  const searchMarker = node._searchMarker
  let hitStart = (node._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0 || searchMarker === null || searchMarker.length === 0 || (modChildCount > 0 && (modChildItems === null || modChildCount > modChildItems.length))
  const storeClients = doc.store.clients
  /** @type {ArraySearchMarker | null} */
  let earliest = null
  let localIds = 0
  let visited = 0
  let walkSteps = 0
  /** @type {Item | null} */
  let prevItem = null
  if (singleClient !== -2) {
    const isSingle = singleClient >= 0 && singleRanges !== null
    const iter = isSingle ? null : itemsToRender.clients.entries()
    let doneSingle = false
    while (true) {
      let client = 0
      /** @type {Array<import('./utils/ids.js').IdRange>} */
      let ranges
      if (isSingle) {
        if (doneSingle) break
        doneSingle = true
        client = singleClient
        ranges = singleRanges
      } else {
        const next = /** @type {NonNullable<typeof iter>} */ (iter).next()
        if (next.done) break
        client = next.value[0]
        ranges = next.value[1].getIds()
      }
      const structs = storeClients.get(client)
      if (structs === undefined || structs.length === 0) continue
      const lastSt = structs[structs.length - 1]
      const storeEnd = lastSt._clock + lastSt.length
      const firstClock = structs[0]._clock
      for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
        const r = ranges[rIdx]
        const rClock = r.clock
        const rEnd = rClock + r.len
        if (rClock >= storeEnd) break
        if (rEnd <= firstClock) continue
        let sIdx = rClock < firstClock ? 0 : findIndexSS(structs, rClock)
        while (sIdx < structs.length) {
          const st = structs[sIdx++]
          if (st._clock >= rEnd) break
          if (++visited > 256) return false
          if (!st.isItem) continue
          const it = /** @type {Item} */ (st)
          if (it.parent !== node || it.parentSub !== null) continue
          const ovStart = it._clock > rClock ? it._clock : rClock
          const ovEnd = it._clock + it.length < rEnd ? it._clock + it.length : rEnd
          localIds += ovEnd - ovStart
          if (!hitStart) {
            if (prevItem === null || (it !== prevItem && it.left !== prevItem)) {
              let p = it.marker ? it : it.left
              let reusedPrev = false
              while (p !== null && !p.marker) {
                if (p === prevItem) {
                  reusedPrev = true
                  break
                }
                p = p.left
                if (++walkSteps > 4096) {
                  p = null
                  break
                }
              }
              if (!reusedPrev) {
                if (p === null) {
                  hitStart = true
                  earliest = null
                } else {
                  const smArr = /** @type {Array<ArraySearchMarker>} */ (searchMarker)
                  /** @type {ArraySearchMarker | null} */
                  let found = null
                  for (let mIdx = 0; mIdx < smArr.length; mIdx++) {
                    const m = smArr[mIdx]
                    if (m.p === p) {
                      found = m
                      break
                    }
                  }
                  if (found === null || found.p.deleted || !found.p.countable) {
                    hitStart = true
                    earliest = null
                  } else if (earliest === null || found.index < earliest.index) {
                    earliest = found
                  }
                }
              }
            }
            prevItem = it
          }
        }
      }
    }
  }
  if (!hitStart && modChildCount > 0 && modChildItems !== null) {
    const smArr = /** @type {Array<ArraySearchMarker>} */ (searchMarker)
    for (let i = 0; i < modChildItems.length; i++) {
      const it = modChildItems[i]
      let p = it.marker ? it : it.left
      while (p !== null && !p.marker) {
        p = p.left
        if (++walkSteps > 2048) {
          p = null
          break
        }
      }
      if (p === null) {
        earliest = null
        break
      }
      /** @type {ArraySearchMarker | null} */
      let found = null
      for (let mIdx = 0; mIdx < smArr.length; mIdx++) {
        const m = smArr[mIdx]
        if (m.p === p) {
          found = m
          break
        }
      }
      if (found === null || found.p.deleted || !found.p.countable) {
        earliest = null
        break
      } else if (earliest === null || found.index < earliest.index) {
        earliest = found
      }
    }
  }
  _crsMarker = earliest
  _crsLocalIds = localIds
  return true
}

/**
 * Single-range counterpart to `findChangeRenderStart` for `YNode#_toDeltaSingleInsert`,
 * avoiding `IdSet`/`IdRange` materialization on single-client contiguous insert transactions.
 *
 * @param {YNode<any>} node
 * @param {number} client
 * @param {number} rClock
 * @param {number} rLen
 * @return {boolean}
 */
const findChangeRenderStartSingle = (node, client, rClock, rLen) => {
  const doc = node.doc
  if (doc === null) {
    return false
  }
  const searchMarker = node._searchMarker
  let hitStart = (node._flags & (YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0 || searchMarker === null || searchMarker.length === 0
  const structs = doc.store.clients.get(client)
  if (structs === undefined || structs.length === 0) {
    _crsMarker = null
    _crsLocalIds = 0
    return true
  }
  const lastSt = structs[structs.length - 1]
  const storeEnd = lastSt._clock + lastSt.length
  const firstClock = structs[0]._clock
  const rEnd = rClock + rLen
  if (rClock >= storeEnd || rEnd <= firstClock) {
    _crsMarker = null
    _crsLocalIds = 0
    return true
  }
  /** @type {ArraySearchMarker | null} */
  let earliest = null
  let localIds = 0
  let visited = 0
  let walkSteps = 0
  /** @type {Item | null} */
  let prevItem = null
  let sIdx = rClock < firstClock ? 0 : findIndexSS(structs, rClock)
  while (sIdx < structs.length) {
    const st = structs[sIdx++]
    if (st._clock >= rEnd) break
    if (++visited > 32) return false
    if (!st.isItem) continue
    const it = /** @type {Item} */ (st)
    if (it.parent !== node || it.parentSub !== null) continue
    const ovStart = it._clock > rClock ? it._clock : rClock
    const ovEnd = it._clock + it.length < rEnd ? it._clock + it.length : rEnd
    localIds += ovEnd - ovStart
    if (!hitStart) {
      if (prevItem === null || it.left !== prevItem) {
        let p = it.marker ? it : it.left
        while (p !== null && !p.marker) {
          p = p.left
          if (++walkSteps > 2048) {
            p = null
            break
          }
        }
        if (p === null) {
          hitStart = true
          earliest = null
        } else {
          const smArr = /** @type {Array<ArraySearchMarker>} */ (searchMarker)
          /** @type {ArraySearchMarker | null} */
          let found = null
          for (let mIdx = 0; mIdx < smArr.length; mIdx++) {
            const m = smArr[mIdx]
            if (m.p === p) {
              found = m
              break
            }
          }
          if (found === null || found.p.deleted || !found.p.countable) {
            hitStart = true
            earliest = null
          } else if (earliest === null || found.index < earliest.index) {
            earliest = found
          }
        }
      }
      prevItem = it
    }
  }
  _crsMarker = earliest
  _crsLocalIds = localIds
  return true
}

/**
 * Scratch output slots for `findRenderedMarkerForPlainRenderer` (non-reentrant: caller reads
 * immediately after `true` return and clears `_rmpMarker = null`).
 * @type {ArraySearchMarker | null}
 */
let _rmpMarker = null
let _rmpIndex = 0

/**
 * Resolve the closest `ArraySearchMarker` strictly before `targetRenderedIndex` under a
 * `_plainUnattributed` renderer (un-subclassed `DiffRenderer` or `AttributionsRenderer` with
 * `renderedContent === null`).
 *
 * Every live item renders with its exact live length and `ItemTextListPosition#forward` only
 * applies live `ContentFormat` items, so `marker.formats` is always exact and:
 *   `renderedIndex(m) = m.index + sum_{d in localRenderedDeletes, bucket(d) < m.index} len(d)`
 * where `bucket(d)` is the index of the nearest `ArraySearchMarker` strictly left of deleted
 * item `d` (or `-1` if none).
 *
 * @param {YNode<any>} node
 * @param {AbstractRenderer} renderer
 * @param {number} targetRenderedIndex
 * @return {boolean}
 */
const findRenderedMarkerForPlainRenderer = (node, renderer, targetRenderedIndex) => {
  const doc = node.doc
  const searchMarker = node._searchMarker
  const delSet = renderer._renderedDeletes
  if (
    doc === null ||
    searchMarker === null ||
    delSet === null ||
    !isPlainUnattributedRenderer(renderer) ||
    (node._flags & (YNODE_FLAG_HAS_UNDEF_FORMAT | YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0
  ) {
    return false
  }
  if (delSet.clients.size === 0) {
    if (targetRenderedIndex <= node._length) {
      const marker = findMarker(node, targetRenderedIndex - 1)
      if (marker !== null && marker.index < targetRenderedIndex) {
        _rmpMarker = marker
        _rmpIndex = marker.index
        return true
      }
    }
    return false
  }
  /** @type {Array<Item>} */
  const localDelItems = []
  /** @type {Array<number>} */
  const localDelLens = []
  let totalRanges = 0
  const storeClients = doc.store.clients
  for (const [client, dr] of delSet.clients) {
    const ranges = dr.getIds()
    totalRanges += ranges.length
    if (totalRanges > 2048) {
      return false
    }
    const structs = storeClients.get(client)
    if (structs === undefined || structs.length === 0) continue
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const lastEnd = lastStruct._clock + lastStruct.length
    /** @type {Item | null} */
    let lastSeen = null
    for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
      const range = ranges[rIdx]
      const rClock = range.clock
      const rEnd = rClock + range.len
      if (rClock >= lastEnd || rEnd <= firstClock) continue
      let sIdx = rClock < firstClock ? 0 : findIndexSS(structs, rClock)
      while (sIdx < structs.length) {
        const s = structs[sIdx++]
        if (s._clock >= rEnd) break
        if (s instanceof Item && s !== lastSeen && s.parent === node && s.parentSub === null && s.deleted) {
          lastSeen = s
          const dLen = rendererContentLength(renderer, s)
          if (dLen > 0) {
            if (localDelItems.length >= 1024) {
              return false
            }
            localDelItems.push(s)
            localDelLens.push(dLen)
          }
        }
      }
    }
  }
  const delCount = localDelItems.length
  if (delCount === 0) {
    if (targetRenderedIndex <= node._length) {
      const marker = findMarker(node, targetRenderedIndex - 1)
      if (marker !== null && marker.index < targetRenderedIndex) {
        _rmpMarker = marker
        _rmpIndex = marker.index
        return true
      }
    }
    return false
  }
  const mLen = searchMarker.length
  if (mLen === 0) {
    return false
  }
  /** @type {ArraySearchMarker | null} */
  let bestMarker = null
  let bestRIdx = -1
  if (mLen >= 8 && delCount >= 8) {
    /** @type {Array<ArraySearchMarker>} */
    const validMarkers = []
    for (let mIdx = 0; mIdx < mLen; mIdx++) {
      const m = searchMarker[mIdx]
      if ((m.p.info & 6) === 2) {
        validMarkers.push(m)
      }
    }
    const vLen = validMarkers.length
    if (vLen === 0) {
      return false
    }
    validMarkers.sort((a, b) => a.index - b.index)
    /** @type {Map<Item, number>} */
    const markerSlotMap = new Map()
    for (let j = 0; j < vLen; j++) {
      if (j > 0 && validMarkers[j].index <= validMarkers[j - 1].index) {
        return false
      }
      markerSlotMap.set(validMarkers[j].p, j)
    }
    const bucketSums = new Float64Array(vLen + 1)
    /** @type {Map<Item, number>} */
    const resolved = new Map()
    let walkSteps = 0
    for (let i = 0; i < delCount; i++) {
      const dItem = localDelItems[i]
      let p = dItem.left
      let slot = -1
      while (p !== null) {
        if (p.marker && (p.info & 6) === 2) {
          const foundSlot = markerSlotMap.get(p)
          if (foundSlot === undefined) {
            return false
          }
          slot = foundSlot
          break
        }
        const cached = resolved.get(p)
        if (cached !== undefined) {
          slot = cached
          break
        }
        if (++walkSteps > 16384) {
          return false
        }
        p = p.left
      }
      resolved.set(dItem, slot)
      bucketSums[slot + 1] += localDelLens[i]
    }
    let extra = 0
    for (let j = 0; j < vLen; j++) {
      extra += bucketSums[j]
      const m = validMarkers[j]
      const rIdx = m.index + extra
      if (rIdx >= targetRenderedIndex) {
        break
      }
      bestRIdx = rIdx
      bestMarker = m
    }
  } else {
    /** @type {Array<number>} */
    const delBuckets = new Array(delCount)
    /** @type {Map<Item, number> | null} */
    const resolved = delCount >= 4 ? new Map() : null
    let walkSteps = 0
    for (let i = 0; i < delCount; i++) {
      const dItem = localDelItems[i]
      let p = dItem.left
      let bucketIdx = -1
      while (p !== null) {
        if (p.marker && (p.info & 6) === 2) {
          let foundIdx = -2
          for (let mIdx = 0; mIdx < mLen; mIdx++) {
            const m = searchMarker[mIdx]
            if (m.p === p) {
              foundIdx = m.index
              break
            }
          }
          if (foundIdx === -2) {
            return false
          }
          bucketIdx = foundIdx
          break
        }
        if (resolved !== null) {
          const cached = resolved.get(p)
          if (cached !== undefined) {
            bucketIdx = cached
            break
          }
        }
        if (++walkSteps > 16384) {
          return false
        }
        p = p.left
      }
      delBuckets[i] = bucketIdx
      if (resolved !== null) {
        resolved.set(dItem, bucketIdx)
      }
    }
    for (let mIdx = 0; mIdx < mLen; mIdx++) {
      const m = searchMarker[mIdx]
      if (m.p.deleted || !m.p.countable) continue
      let extra = 0
      for (let i = 0; i < delCount; i++) {
        if (delBuckets[i] < m.index) {
          extra += localDelLens[i]
        }
      }
      const rIdx = m.index + extra
      if (rIdx < targetRenderedIndex && rIdx > bestRIdx) {
        bestRIdx = rIdx
        bestMarker = m
      }
    }
  }
  if (bestMarker === null) {
    return false
  }
  refreshMarkerTimestamp(bestMarker)
  _rmpMarker = bestMarker
  _rmpIndex = bestRIdx
  return true
}

/**
 * Inspect `renderer.attributed` for items belonging to `node` when `renderer._plainUnattributed`
 * holds. Returns `true` iff `renderer.attributed` has at most 2048 ranges total, contains ZERO
 * `ContentFormat` and ZERO `ContentDeleted` items in `node`, and at most 1024 deleted-and-rendered
 * countable items in `node` (appended to `delItemsOut` / `delLensOut`).
 *
 * When `true`, no item in `renderer.attributed` can alter format or format-attribution state in
 * `node`, so `renderFormattedChildren` can narrow its start/exit set to `itemsToRender` alone and
 * adjust the starting `ArraySearchMarker` retain offset by `computeRenderedOffsetBeforeMarker`.
 *
 * @param {YNode<any>} node
 * @param {AbstractRenderer} renderer
 * @param {Array<Item>} delItemsOut
 * @param {Array<number>} delLensOut
 * @return {boolean}
 */
const collectPlainRendererNodeDeletes = (node, renderer, delItemsOut, delLensOut) => {
  const doc = node.doc
  if (doc === null || renderer._renderedDeletes === null || !isPlainUnattributedRenderer(renderer)) return false
  const storeClients = doc.store.clients
  let totalRanges = 0
  for (const [client, dr] of renderer.attributed.clients) {
    const ranges = dr.getIds()
    totalRanges += ranges.length
    if (totalRanges > 2048) return false
    const structs = storeClients.get(client)
    if (structs === undefined || structs.length === 0) continue
    const firstClock = structs[0]._clock
    const lastStruct = structs[structs.length - 1]
    const lastEnd = lastStruct._clock + lastStruct.length
    /** @type {Item | null} */
    let lastSeen = null
    for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
      const range = ranges[rIdx]
      const rClock = range.clock
      const rEnd = rClock + range.len
      if (rClock >= lastEnd || rEnd <= firstClock) continue
      let sIdx = rClock < firstClock ? 0 : findIndexSS(structs, rClock)
      while (sIdx < structs.length) {
        const s = structs[sIdx++]
        if (s._clock >= rEnd) break
        if (s instanceof Item && s !== lastSeen && s.parent === node && s.parentSub === null) {
          lastSeen = s
          const c = s._content
          if (typeof c !== 'string' && (c.constructor === ContentFormat || c.constructor === ContentDeleted || (s.deleted && c.constructor === ContentType))) {
            return false
          }
          if (s.deleted) {
            const dLen = rendererContentLength(renderer, s)
            if (dLen > 0) {
              if (delItemsOut.length >= 1024) return false
              delItemsOut.push(s)
              delLensOut.push(dLen)
            }
          }
        }
      }
    }
  }
  return true
}

/**
 * Sum the rendered lengths of deleted-and-rendered items in `delItems` that lie strictly to the
 * left of `sm.p` on `node`. Returns `-1` if the bounded leftward walk exceeds 16384 steps or
 * encounters an unknown marker.
 *
 * @param {YNode<any>} node
 * @param {ArraySearchMarker} sm
 * @param {Array<Item>} delItems
 * @param {Array<number>} delLens
 * @return {number}
 */
const computeRenderedOffsetBeforeMarker = (node, sm, delItems, delLens) => {
  const searchMarker = node._searchMarker
  if (searchMarker === null || (sm.p.info & 6) !== 2) return -1
  const mLen = searchMarker.length
  const delCount = delItems.length
  const targetIdx = sm.index
  /** @type {Map<Item, number> | null} */
  let markerIdxMap = null
  if (mLen >= 8 && delCount >= 8) {
    markerIdxMap = new Map()
    for (let mIdx = 0; mIdx < mLen; mIdx++) {
      const m = searchMarker[mIdx]
      markerIdxMap.set(m.p, m.index)
    }
  }
  /** @type {Map<Item, number> | null} */
  const resolved = delCount >= 4 ? new Map() : null
  let walkSteps = 0
  let extraLeft = 0
  for (let i = 0; i < delCount; i++) {
    const dItem = delItems[i]
    let p = dItem.left
    let bucketIdx = -1
    while (p !== null) {
      if (p.marker && (p.info & 6) === 2) {
        let foundIdx = -2
        if (markerIdxMap !== null) {
          const mapped = markerIdxMap.get(p)
          if (mapped !== undefined) {
            foundIdx = mapped
          }
        } else {
          for (let mIdx = 0; mIdx < mLen; mIdx++) {
            const m = searchMarker[mIdx]
            if (m.p === p) {
              foundIdx = m.index
              break
            }
          }
        }
        if (foundIdx === -2) return -1
        bucketIdx = foundIdx
        break
      }
      if (resolved !== null) {
        const cached = resolved.get(p)
        if (cached !== undefined) {
          bucketIdx = cached
          break
        }
      }
      if (++walkSteps > 16384) return -1
      p = p.left
    }
    if (resolved !== null) {
      resolved.set(dItem, bucketIdx)
    }
    if (bucketIdx < targetIdx) {
      extraLeft += delLens[i]
    }
  }
  return extraLeft
}

/**
 * Non-closure `itemsToRender` overlap classifier for `renderUnformattedChildren`:
 * `singleClient === -2` encodes an empty `itemsToRender`; `singleClient >= 0` uses pre-extracted
 * single-client bounds; `singleClient === -1` queries `itemsToRender.clients`.
 *
 * @param {IdSet} itemsToRender
 * @param {number} singleClient
 * @param {Array<import('./utils/ids.js').IdRange> | null} singleRanges
 * @param {number} singleMin
 * @param {number} singleMax
 * @param {number} singleStart
 * @param {number} singleEnd
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {0 | 1 | 2}
 */
const itemCoverageFast = (itemsToRender, singleClient, singleRanges, singleMin, singleMax, singleStart, singleEnd, client, clock, len) => {
  if (singleClient === -2) return 0
  if (singleClient >= 0) {
    if (client !== singleClient || clock >= singleMax || clock + len <= singleMin) return 0
    const sr = /** @type {Array<import('./utils/ids.js').IdRange>} */ (singleRanges)
    if (sr.length === 1) {
      return (clock >= singleStart && clock + len <= singleEnd) ? 1 : 2
    }
    const idx = findRangeStartInIdRanges(sr, clock)
    if (idx === null) return 0
    const r = sr[idx]
    if (r.clock >= clock + len) return 0
    return (r.clock <= clock && clock + len <= r.clock + r.len) ? 1 : 2
  }
  const dr = itemsToRender.clients.get(client)
  if (dr === undefined) return 0
  const sr = dr.getIds()
  const idx = findRangeStartInIdRanges(sr, clock)
  if (idx === null) return 0
  const r = sr[idx]
  if (r.clock >= clock + len) return 0
  return (r.clock <= clock && clock + len <= r.clock + r.len) ? 1 : 2
}

/**
 * Zero-allocation `IdSet` metadata extraction slots (strictly synchronous; populated by
 * `extractIdSetMeta` and consumed immediately by the caller).
 */
let _ismEmpty = true
let _ismMulti = false
let _ismMinClient = 0
let _ismMaxClient = -1
let _ismTotalIds = 0
/** @type {Array<import('./utils/ids.js').IdRange> | null} */
let _ismSingleRanges = null
let _ismSingleMin = 0
let _ismSingleMax = 0
let _ismSingleOnly = false

/**
 * Zero-closure `Map#forEach` callback computing client ID bounds and total ID count for
 * multi-client `IdSet`s.
 *
 * @param {import('./utils/ids.js').IdRanges} dr
 * @param {number} client
 */
const _scanIdSetClient = (dr, client) => {
  const sr = dr.getIds()
  const len = sr.length
  if (len === 0) return
  if (client < _ismMinClient) _ismMinClient = client
  if (client > _ismMaxClient) _ismMaxClient = client
  for (let i = 0; i < len; i++) {
    _ismTotalIds += sr[i].len
  }
}

/**
 * Zero-closure `Map#forEach` callback computing client ID bounds only (no range-length sum) for
 * small multi-client `IdSet`s when the caller does not read `_ismTotalIds`.
 *
 * @param {import('./utils/ids.js').IdRanges} dr
 * @param {number} client
 */
const _scanIdSetClientBounds = (dr, client) => {
  if (dr.getIds().length === 0) return
  _ismTotalIds = 1
  if (client < _ismMinClient) _ismMinClient = client
  if (client > _ismMaxClient) _ismMaxClient = client
}

/**
 * Extract fast lookup bounds (and optionally total ID count) from `idSet` into module-level
 * `_ism*` slots. Pass `needTotal = false` when the caller does not consume `_ismTotalIds` to
 * avoid O(|idSet|) scans across large multi-client sets (e.g. blame overlays on 45k-node docs).
 *
 * @param {IdSet | null} idSet
 * @param {boolean} [needTotal=true]
 */
const extractIdSetMeta = (idSet, needTotal = true) => {
  _ismSingleRanges = null
  _ismSingleMin = 0
  _ismSingleMax = 0
  _ismSingleOnly = false
  _ismTotalIds = 0
  if (idSet === null || idSet.clients.size === 0) {
    _ismEmpty = true
    _ismMulti = false
    _ismMinClient = 1
    _ismMaxClient = 0
    return
  }
  const nClients = idSet.clients.size
  if (nClients === 1) {
    _firstClientVal = null
    idSet.clients.forEach(_captureFirstClient)
    const firstVal = /** @type {import('./utils/ids.js').IdRanges | null} */ (_firstClientVal)
    _firstClientVal = null
    if (firstVal === null) {
      _ismEmpty = true
      _ismMulti = false
      _ismMinClient = 1
      _ismMaxClient = 0
      return
    }
    const sr = firstVal.getIds()
    if (sr.length === 0) {
      _ismEmpty = true
      _ismMulti = false
      _ismMinClient = 1
      _ismMaxClient = 0
      return
    }
    _ismEmpty = false
    _ismMulti = false
    _ismMinClient = _firstClientKey
    _ismMaxClient = _firstClientKey
    _ismSingleRanges = sr
    _ismSingleMin = sr[0].clock
    const lastR = sr[sr.length - 1]
    _ismSingleMax = lastR.clock + lastR.len
    _ismSingleOnly = sr.length === 1
    if (needTotal) {
      if (_ismSingleOnly) {
        _ismTotalIds = _ismSingleMax - _ismSingleMin
      } else {
        let tot = 0
        for (let i = 0; i < sr.length; i++) tot += sr[i].len
        _ismTotalIds = tot
      }
    }
    return
  }
  if (!needTotal && nClients > 16) {
    // O(1) conservative multi-client bounds: avoids scanning tens of thousands of client entries
    // per child node during deep tree renders.
    _ismEmpty = false
    _ismMulti = true
    _ismMinClient = -Infinity
    _ismMaxClient = Infinity
    return
  }
  _ismMinClient = Infinity
  _ismMaxClient = -1
  idSet.clients.forEach(needTotal ? _scanIdSetClient : _scanIdSetClientBounds)
  if (_ismTotalIds === 0) {
    _ismEmpty = true
    _ismMulti = false
    _ismMinClient = 1
    _ismMaxClient = 0
  } else {
    _ismEmpty = false
    _ismMulti = true
  }
}

/**
 * Classify overlap of `[clock, clock + len)` against pre-extracted sorted `ranges`.
 *
 * @param {Array<import('./utils/ids.js').IdRange>} ranges
 * @param {number} min
 * @param {number} max
 * @param {boolean} single
 * @param {number} clock
 * @param {number} len
 * @return {0 | 1 | 2}
 */
const lookupInRanges = (ranges, min, max, single, clock, len) => {
  if (clock >= max || clock + len <= min) return 0
  if (single) {
    return (clock >= min && clock + len <= max) ? 1 : 2
  }
  const idx = findRangeStartInIdRanges(ranges, clock)
  if (idx === null) return 0
  const r = ranges[idx]
  if (r.clock >= clock + len) return 0
  return (r.clock <= clock && clock + len <= r.clock + r.len) ? 1 : 2
}

/**
 * Lazy format-diff state for `renderFormattedPlainChange`, allocated only when a rendered
 * `ContentFormat` (or an untouched live `value === undefined` marker) is encountered.
 *
 * @typedef {{
 *   prevDiffMap: Map<string, any>,
 *   changedMap: Map<string, any> | null,
 *   cachedObj: delta.Formats | null
 * }} PlainDiffState
 */

/**
 * @return {PlainDiffState}
 */
const createPlainDiffState = () => ({
  prevDiffMap: new Map(),
  changedMap: null,
  cachedObj: null
})

/**
 * @param {PlainDiffState} ds
 * @return {delta.Formats}
 */
const getPlainChangedFmtObj = ds => {
  if (ds.cachedObj === null) {
    ds.cachedObj = materializeFormatObj(/** @type {Map<string, any>} */ (ds.changedMap))
  }
  return ds.cachedObj
}

/**
 * Cold helper: update `PlainDiffState` on an untouched live `ContentFormat` once a rendered
 * `ContentFormat` (or `value === undefined`) has activated diff tracking.
 *
 * @param {PlainDiffState} ds
 * @param {string} key
 * @param {any} value
 * @return {number} updated `changedMap.size`
 */
const syncUntouchedPlainFormat = (ds, key, value) => {
  if (value === undefined) {
    ds.prevDiffMap.set(key, undefined)
  } else if (ds.prevDiffMap.get(key) !== FMT_SYNCED) {
    ds.prevDiffMap.set(key, FMT_SYNCED)
  }
  if (ds.changedMap !== null && ds.changedMap.size > 0 && ds.changedMap.delete(key)) {
    ds.cachedObj = null
  }
  return ds.changedMap === null ? 0 : ds.changedMap.size
}

/**
 * Cold helper: update `PlainDiffState` on a rendered (`cov !== 0`) `ContentFormat`.
 *
 * @param {PlainDiffState} ds
 * @param {string} key
 * @param {any} prevCur normalized prior value in `fmtMap` (`null` if absent)
 * @param {any} value raw `ContentFormat#value`
 * @param {boolean} itemDeleted
 * @return {number} updated `changedMap.size`
 */
const applyRenderedPlainFormat = (ds, key, prevCur, value, itemDeleted) => {
  const prevDiffMap = ds.prevDiffMap
  let curVal
  let prevVal
  if (itemDeleted) {
    prevVal = value
    prevDiffMap.set(key, value)
    curVal = prevCur
  } else {
    const pd = prevDiffMap.get(key)
    if (pd === FMT_SYNCED || (pd === undefined && !prevDiffMap.has(key))) {
      prevVal = prevCur
      prevDiffMap.set(key, prevVal)
    } else {
      prevVal = pd
    }
    curVal = value == null ? null : value
  }
  if (curVal === prevVal || equalFormats(curVal, prevVal)) {
    if (ds.changedMap !== null && ds.changedMap.size > 0 && ds.changedMap.delete(key)) {
      ds.cachedObj = null
    }
  } else {
    let changedMap = ds.changedMap
    if (changedMap === null) {
      changedMap = new Map()
      ds.changedMap = changedMap
    }
    if (changedMap.get(key) !== curVal) {
      changedMap.set(key, curVal)
      ds.cachedObj = null
    }
  }
  return ds.changedMap === null ? 0 : ds.changedMap.size
}

/**
 * Cold helper: emit `d.delete` ops for a partially overlapping (`cov === 2`) deleted item.
 * Caller flushes `pendingRetain` beforehand (guaranteed non-empty exists range).
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {IdSet} renderSet
 * @param {Item} item
 * @return {number} number of rendered IDs consumed
 */
const emitDeletedSlice = (d, renderSet, item) => {
  const rslice = renderSet.slice(item._client, item._clock, item.length)
  let consumed = 0
  for (let ir = 0; ir < rslice.length; ir++) {
    const idrange = rslice[ir]
    if (idrange.exists) {
      d.delete(idrange.len)
      consumed += idrange.len
    }
  }
  return consumed
}

/**
 * Synchronous out-slots for `emitFormattedStringSlice` (never invokes user callbacks).
 */
let _fssPendingRetain = 0
/** @type {delta.Formats | null} */
let _fssAppliedFmt = null
/** @type {delta.Formats | null} */
let _fssCachedFmt = null

/**
 * Cold helper: emit partial overlap (`cov === 2`) for a live `string` item in
 * `renderFormattedPlainChange`. Returns consumed render IDs and updates `_fss*` slots.
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {IdSet} liveSet
 * @param {Item} item
 * @param {string} rawContent
 * @param {Map<string, any>} fmtMap
 * @param {delta.Formats | null} cachedFmtObj
 * @param {delta.Formats | null} appliedFmt
 * @param {number} pendingRetain
 * @param {PlainDiffState | null} diffState
 * @param {number} changedFormatsCount
 * @return {number}
 */
const emitFormattedStringSlice = (d, liveSet, item, rawContent, fmtMap, cachedFmtObj, appliedFmt, pendingRetain, diffState, changedFormatsCount) => {
  const rslice = liveSet.slice(item._client, item._clock, item.length)
  let str = rawContent
  let consumed = 0
  for (let ir = 0; ir < rslice.length; ir++) {
    const idrange = rslice[ir]
    const isLast = ir === rslice.length - 1
    if (!idrange.exists) {
      if (changedFormatsCount === 0) {
        pendingRetain += idrange.len
      } else {
        if (pendingRetain > 0) {
          if (appliedFmt !== null) {
            d.useFormats(null)
            appliedFmt = null
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        const cfmt = getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState))
        if (appliedFmt !== cfmt) {
          d.useFormats(cfmt)
          appliedFmt = cfmt
        }
        d.retain(idrange.len)
      }
      if (!isLast) str = splitStringRight(str, idrange.len)
    } else {
      if (pendingRetain > 0) {
        if (appliedFmt !== null) {
          d.useFormats(null)
          appliedFmt = null
        }
        d.retain(pendingRetain)
        pendingRetain = 0
      }
      let fmt = null
      if (fmtMap.size > 0) {
        if (cachedFmtObj === null) {
          cachedFmtObj = materializeFormatObj(fmtMap)
        }
        fmt = cachedFmtObj
      }
      if (appliedFmt !== fmt) {
        d.useFormats(fmt)
        appliedFmt = fmt
      }
      const curStr = isLast ? str : splitStringLeft(str, idrange.len)
      if (!isLast) str = splitStringRight(str, idrange.len)
      d.insert(curStr)
      consumed += idrange.len
    }
  }
  _fssPendingRetain = pendingRetain
  _fssAppliedFmt = appliedFmt
  _fssCachedFmt = cachedFmtObj
  return consumed
}

/**
 * Cold helper: emit a live non-string, non-`ContentFormat` item (`ContentType`, `ContentEmbed`,
 * `ContentAny`, etc.) inside `renderFormattedPlainChange`. Re-entrancy safe across recursive
 * `child.toDelta(...)` calls.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {Object} opts
 * @param {any} optsAll
 * @param {IdSet | null} liveSet
 * @param {Item} item
 * @param {import('./structs/Item.js').AbstractContent} rawContent
 * @param {0 | 1 | 2} cov
 * @param {boolean} deep
 * @param {Map<YNode, Set<string | null>> | null} modified
 * @param {Map<string, any>} fmtMap
 * @param {delta.Formats | null} cachedFmtObj
 * @param {delta.Formats | null} appliedFmt
 * @param {number} pendingRetain
 * @param {PlainDiffState | null} diffState
 * @param {number} changedFormatsCount
 * @param {boolean} exactIndexValid
 * @param {number} walkedSteps
 * @return {{ pendingRetain: number, appliedFmt: delta.Formats | null, cachedFmtObj: delta.Formats | null, optsAll: any, exactIndexValid: boolean, consumedIds: number, consumedMod: number }}
 */
const emitFormattedOtherItem = (node, d, opts, optsAll, liveSet, item, rawContent, cov, deep, modified, fmtMap, cachedFmtObj, appliedFmt, pendingRetain, diffState, changedFormatsCount, exactIndexValid, walkedSteps) => {
  let consumedIds = 0
  let consumedMod = 0
  if (cov === 0) {
    if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
      if (exactIndexValid) {
        if (walkedSteps >= 64 && changedFormatsCount === 0) {
          seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
        }
        exactIndexValid = false
      }
      if (pendingRetain > 0) {
        if (appliedFmt !== null) {
          d.useFormats(null)
          appliedFmt = null
        }
        d.retain(pendingRetain)
        pendingRetain = 0
      }
      const cfmt = changedFormatsCount > 0 ? getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState)) : null
      if (appliedFmt !== cfmt) {
        d.useFormats(cfmt)
        appliedFmt = cfmt
      }
      d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(optsAll ?? (optsAll = object.assign({}, opts, { renderer: null, modified }))))
      consumedMod = 1
    } else if (changedFormatsCount === 0) {
      pendingRetain += item.length
    } else {
      exactIndexValid = false
      if (pendingRetain > 0) {
        if (appliedFmt !== null) {
          d.useFormats(null)
          appliedFmt = null
        }
        d.retain(pendingRetain)
        pendingRetain = 0
      }
      const cfmt = getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState))
      if (appliedFmt !== cfmt) {
        d.useFormats(cfmt)
        appliedFmt = cfmt
      }
      d.retain(item.length)
    }
  } else if (cov === 1) {
    if (exactIndexValid) {
      if (walkedSteps >= 64 && changedFormatsCount === 0) {
        seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
      }
      exactIndexValid = false
    }
    if (pendingRetain > 0) {
      if (appliedFmt !== null) {
        d.useFormats(null)
        appliedFmt = null
      }
      d.retain(pendingRetain)
      pendingRetain = 0
    }
    let fmt = null
    if (fmtMap.size > 0) {
      if (cachedFmtObj === null) {
        cachedFmtObj = materializeFormatObj(fmtMap)
      }
      fmt = cachedFmtObj
    }
    if (appliedFmt !== fmt) {
      d.useFormats(fmt)
      appliedFmt = fmt
    }
    if (deep && rawContent.constructor === ContentType) {
      d.insert([/** @type {ContentType} */(rawContent).type.toDelta({ renderer: null, deep: true })])
    } else {
      d.insert(rawContent.getContent())
    }
    consumedIds = item.length
  } else {
    if (exactIndexValid) {
      if (walkedSteps >= 64 && changedFormatsCount === 0) {
        seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
      }
      exactIndexValid = false
    }
    const rslice = /** @type {IdSet} */ (liveSet).slice(item._client, item._clock, item.length)
    let itemContent = rslice.length > 1 ? rawContent.copy() : rawContent
    for (let ir = 0; ir < rslice.length; ir++) {
      const idrange = rslice[ir]
      const c = itemContent
      if (ir !== rslice.length - 1) {
        itemContent = itemContent.splice(idrange.len)
      }
      if (!idrange.exists) {
        if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
          if (pendingRetain > 0) {
            if (appliedFmt !== null) {
              d.useFormats(null)
              appliedFmt = null
            }
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          const cfmt = changedFormatsCount > 0 ? getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState)) : null
          if (appliedFmt !== cfmt) {
            d.useFormats(cfmt)
            appliedFmt = cfmt
          }
          d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(optsAll ?? (optsAll = object.assign({}, opts, { renderer: null, modified }))))
        } else if (changedFormatsCount === 0) {
          pendingRetain += idrange.len
        } else {
          if (pendingRetain > 0) {
            if (appliedFmt !== null) {
              d.useFormats(null)
              appliedFmt = null
            }
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          const cfmt = getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState))
          if (appliedFmt !== cfmt) {
            d.useFormats(cfmt)
            appliedFmt = cfmt
          }
          d.retain(idrange.len)
        }
      } else {
        if (pendingRetain > 0) {
          if (appliedFmt !== null) {
            d.useFormats(null)
            appliedFmt = null
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        let fmt = null
        if (fmtMap.size > 0) {
          if (cachedFmtObj === null) {
            cachedFmtObj = materializeFormatObj(fmtMap)
          }
          fmt = cachedFmtObj
        }
        if (appliedFmt !== fmt) {
          d.useFormats(fmt)
          appliedFmt = fmt
        }
        if (deep && rawContent.constructor === ContentType) {
          d.insert([/** @type {ContentType} */(rawContent).type.toDelta({ renderer: null, deep: true })])
        } else {
          d.insert(c.getContent())
        }
        consumedIds += idrange.len
      }
    }
  }
  return { pendingRetain, appliedFmt, cachedFmtObj, optsAll, exactIndexValid, consumedIds, consumedMod }
}

/**
 * Compact full-state (`itemsToRender === null`) unformatted child renderer for `YNode.prototype.toDelta`
 * when `renderer === null && !retainInserts && _prevStore === null`. Coalesces contiguous string items
 * and batches contiguous `ContentType` children in stack-safe chunks (<= 4096).
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {boolean} deep
 */
const renderUnformattedFull = (node, d, deep) => {
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    if ((item.info & 4) !== 0) continue
    const rawContent = item._content
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        d.insert(pendingChildren)
        pendingChildren = null
      }
      pendingStr = pendingStr.length === 0 ? rawContent : (pendingStr + rawContent)
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr)
        pendingStr = ''
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep
        ? (child.toDelta === YNode.prototype.toDelta ? toDeltaFullPlain(child, true) : child.toDelta({ renderer: null, deep: true }))
        : child
      if (pendingChildren === null) {
        pendingChildren = [val]
      } else {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          d.insert(pendingChildren)
          pendingChildren = null
        }
      }
    } else {
      if (pendingStr.length > 0) {
        d.insert(pendingStr)
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren)
        pendingChildren = null
      }
      d.insert(rawContent.getContent())
    }
  }
  if (pendingStr.length > 0) {
    d.insert(pendingStr)
  } else if (pendingChildren !== null) {
    d.insert(pendingChildren)
  }
}

/**
 * Lightweight zero-closure, zero-format-object child renderer for `YNode.prototype.toDelta`
 * when `renderer === null && !node._hasFormatting && !retainInserts`.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {IdSet | null} itemsToRender
 * @param {boolean} deep
 * @param {Map<YNode, Set<string | null>> | null} modified
 * @param {Object} opts
 * @param {any} optsAll
 * @param {boolean} [splitRender=false]
 * @param {IdSet | null} [liveSet=null]
 * @param {IdSet | null} [delSet=null]
 * @param {Set<YNode<any>> | null} [modifiedParents=null]
 */
const renderUnformattedChildren = (node, d, itemsToRender, deep, modified, opts, optsAll, splitRender = false, liveSet = null, delSet = null, modifiedParents = null) => {
  if (itemsToRender === null) {
    renderUnformattedFull(node, d, deep)
    return
  }
  const effLiveSet = splitRender ? liveSet : itemsToRender
  const effDelSet = splitRender ? delSet : itemsToRender
  extractIdSetMeta(effLiveSet)
  let hasLive = !_ismEmpty
  const liveMulti = _ismMulti
  const liveMinC = _ismMinClient
  const liveMaxC = _ismMaxClient
  let liveCovC = liveMulti ? -1 : liveMinC
  let liveCovR = _ismSingleRanges
  let liveCovMin = _ismSingleMin
  let liveCovMax = _ismSingleMax
  let liveCovSingle = _ismSingleOnly
  const liveTotal = _ismTotalIds
  _ismSingleRanges = null
  let hasDel = hasLive
  let delMulti = liveMulti
  let delMinC = liveMinC
  let delMaxC = liveMaxC
  let delCovC = liveCovC
  let delCovR = liveCovR
  let delCovMin = liveCovMin
  let delCovMax = liveCovMax
  let delCovSingle = liveCovSingle
  let remainingRenderIds = liveTotal
  if (splitRender) {
    extractIdSetMeta(effDelSet)
    hasDel = !_ismEmpty
    delMulti = _ismMulti
    delMinC = _ismMinClient
    delMaxC = _ismMaxClient
    delCovC = delMulti ? -1 : delMinC
    delCovR = _ismSingleRanges
    delCovMin = _ismSingleMin
    delCovMax = _ismSingleMax
    delCovSingle = _ismSingleOnly
    remainingRenderIds += _ismTotalIds
    _ismSingleRanges = null
  }
  const singleClient = remainingRenderIds === 0
    ? -2
    : (itemsToRender.clients.size === 1 ? (hasLive && !liveMulti ? liveMinC : (hasDel && !delMulti ? delMinC : -1)) : -1)
  const singleRanges = singleClient >= 0
    ? (hasLive && !liveMulti && (!hasDel || !splitRender) ? liveCovR : (hasDel && !delMulti && !hasLive ? delCovR : null))
    : null
  const singleMin = singleRanges !== null ? singleRanges[0].clock : 0
  const singleMax = singleRanges !== null ? singleRanges[singleRanges.length - 1].clock + singleRanges[singleRanges.length - 1].len : 0
  const fastSingleClient = singleRanges !== null ? singleClient : (remainingRenderIds === 0 ? -2 : -1)
  let remainingModifiedChildren = collectModifiedChildren(node, modified, itemsToRender, fastSingleClient, singleRanges, singleMin, singleMax, singleMin, singleMax, modifiedParents)
  if (remainingRenderIds === 0 && remainingModifiedChildren === 0) {
    _cmcItems.length = 0
    return
  }
  let startItem = node._start
  if (startItem === null) {
    _cmcItems.length = 0
    return
  }
  let pendingRetain = 0
  let earlyReturn = false
  /** @type {Array<{ idx: number, type: YNode<any> }> | null} */
  let directModEntries = null
  try {
    if (findChangeRenderStart(node, itemsToRender, fastSingleClient, singleRanges, _cmcItems, remainingModifiedChildren)) {
      const localIds = _crsLocalIds
      const sm = _crsMarker
      _crsMarker = null
      if (localIds === 0 && remainingModifiedChildren === 0) {
        earlyReturn = true
      } else {
        remainingRenderIds = localIds
        if (localIds === 0) {
          hasLive = false
          hasDel = false
          if (
            remainingModifiedChildren > 0 &&
            remainingModifiedChildren === _cmcItems.length &&
            node._searchMarker !== null &&
            node._searchMarker.length > 0 &&
            !node._updatingMarkers &&
            node._length > remainingModifiedChildren * 16
          ) {
            /** @type {Array<{ idx: number, type: YNode<any> }>} */
            const resolved = new Array(remainingModifiedChildren)
            let allResolved = true
            for (let i = 0; i < remainingModifiedChildren; i++) {
              const modIt = _cmcItems[i]
              const rc = modIt._content
              if (typeof rc === 'string' || rc.constructor !== ContentType) {
                allResolved = false
                break
              }
              const idx = findListItemIndexBounded(node, modIt, 256)
              if (idx < 0) {
                allResolved = false
                break
              }
              resolved[i] = { idx, type: /** @type {ContentType} */ (rc).type }
            }
            if (allResolved) {
              directModEntries = resolved
            }
          }
        }
        if (directModEntries === null && sm !== null) {
          refreshMarkerTimestamp(sm)
          startItem = sm.p
          pendingRetain = sm.index
        }
      }
    }
  } finally {
    _cmcItems.length = 0
    _crsMarker = null
  }
  if (earlyReturn) {
    return
  }
  if (directModEntries !== null) {
    if (directModEntries.length > 1) {
      directModEntries.sort((a, b) => a.idx - b.idx)
    }
    const oa = optsAll ?? (optsAll = object.assign({}, opts, { renderer: null, modified }))
    let cursor = 0
    for (let i = 0; i < directModEntries.length; i++) {
      const entry = directModEntries[i]
      if (entry.idx > cursor) {
        d.retain(entry.idx - cursor)
      }
      d.modify(entry.type.toDelta(oa))
      cursor = entry.idx + 1
    }
    return
  }
  let walkedSteps = 0
  let exactIndexValid = true
  for (let item = /** @type {Item | null} */ (startItem); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    const rawContent = item._content
    if (itemDeleted) {
      if (!hasDel) {
        walkedSteps++
        continue
      }
      const ic = item._client
      if (ic < delMinC || ic > delMaxC) {
        walkedSteps++
        continue
      }
      let cov = 0
      if (delMulti) {
        if (ic !== delCovC) {
          delCovC = ic
          const dr = /** @type {IdSet} */ (effDelSet).clients.get(ic)
          if (dr === undefined) {
            delCovR = null
          } else {
            const sr = dr.getIds()
            if (sr.length === 0) {
              delCovR = null
            } else {
              delCovR = sr
              delCovMin = sr[0].clock
              const lastR = sr[sr.length - 1]
              delCovMax = lastR.clock + lastR.len
              delCovSingle = sr.length === 1
            }
          }
        }
        if (delCovR !== null) {
          cov = lookupInRanges(delCovR, delCovMin, delCovMax, delCovSingle, item._clock, item.length)
        }
      } else if (delCovR !== null) {
        cov = lookupInRanges(delCovR, delCovMin, delCovMax, delCovSingle, item._clock, item.length)
      }
      if (cov === 1) {
        exactIndexValid = false
        if (pendingRetain > 0) {
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        d.delete(item.length)
        remainingRenderIds -= item.length
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0) break
        }
      } else if (cov === 2) {
        exactIndexValid = false
        if (pendingRetain > 0) {
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        remainingRenderIds -= emitDeletedSlice(d, /** @type {IdSet} */ (effDelSet), item)
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0) break
        }
      }
    } else {
      let cov = 0
      if (hasLive) {
        const ic = item._client
        if (ic >= liveMinC && ic <= liveMaxC) {
          if (liveMulti) {
            if (ic !== liveCovC) {
              liveCovC = ic
              const dr = /** @type {IdSet} */ (effLiveSet).clients.get(ic)
              if (dr === undefined) {
                liveCovR = null
              } else {
                const sr = dr.getIds()
                if (sr.length === 0) {
                  liveCovR = null
                } else {
                  liveCovR = sr
                  liveCovMin = sr[0].clock
                  const lastR = sr[sr.length - 1]
                  liveCovMax = lastR.clock + lastR.len
                  liveCovSingle = sr.length === 1
                }
              }
            }
            if (liveCovR !== null) {
              cov = lookupInRanges(liveCovR, liveCovMin, liveCovMax, liveCovSingle, item._clock, item.length)
            }
          } else if (liveCovR !== null) {
            cov = lookupInRanges(liveCovR, liveCovMin, liveCovMax, liveCovSingle, item._clock, item.length)
          }
        }
      }
      if (typeof rawContent === 'string') {
        if (cov === 0) {
          pendingRetain += rawContent.length
        } else if (cov === 1) {
          if (exactIndexValid) {
            if (walkedSteps >= 64) {
              seedSearchMarkerInternal(node, item, pendingRetain, null)
            }
            exactIndexValid = false
          }
          if (pendingRetain > 0) {
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          d.insert(rawContent)
          remainingRenderIds -= item.length
          if (remainingRenderIds <= 0) {
            hasLive = false
            hasDel = false
            if (remainingModifiedChildren <= 0) break
          }
        } else {
          if (exactIndexValid) {
            if (walkedSteps >= 64) {
              seedSearchMarkerInternal(node, item, pendingRetain, null)
            }
            exactIndexValid = false
          }
          const rslice = /** @type {IdSet} */ (effLiveSet).slice(item._client, item._clock, item.length)
          let str = rawContent
          for (let ir = 0; ir < rslice.length; ir++) {
            const idrange = rslice[ir]
            const isLast = ir === rslice.length - 1
            if (!idrange.exists) {
              pendingRetain += idrange.len
              if (!isLast) str = splitStringRight(str, idrange.len)
            } else {
              if (pendingRetain > 0) {
                d.retain(pendingRetain)
                pendingRetain = 0
              }
              const curStr = isLast ? str : splitStringLeft(str, idrange.len)
              if (!isLast) str = splitStringRight(str, idrange.len)
              d.insert(curStr)
              remainingRenderIds -= idrange.len
            }
          }
          if (remainingRenderIds <= 0) {
            hasLive = false
            hasDel = false
            if (remainingModifiedChildren <= 0) break
          }
        }
      } else if (cov === 0) {
        if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
          if (exactIndexValid) {
            if (walkedSteps >= 64) {
              seedSearchMarkerInternal(node, item, pendingRetain, null)
            }
            exactIndexValid = false
          }
          if (pendingRetain > 0) {
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(optsAll ?? (optsAll = object.assign({}, opts, { renderer: null, modified }))))
          remainingModifiedChildren--
          if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0) break
        } else {
          pendingRetain += item.length
        }
      } else if (cov === 1) {
        if (exactIndexValid) {
          if (walkedSteps >= 64) {
            seedSearchMarkerInternal(node, item, pendingRetain, null)
          }
          exactIndexValid = false
        }
        if (pendingRetain > 0) {
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        if (deep && rawContent.constructor === ContentType) {
          d.insert([/** @type {ContentType} */(rawContent).type.toDelta({ renderer: null, deep: true })])
        } else {
          d.insert(rawContent.getContent())
        }
        remainingRenderIds -= item.length
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0) break
        }
      } else {
        if (exactIndexValid) {
          if (walkedSteps >= 64) {
            seedSearchMarkerInternal(node, item, pendingRetain, null)
          }
          exactIndexValid = false
        }
        const rslice = /** @type {IdSet} */ (effLiveSet).slice(item._client, item._clock, item.length)
        let itemContent = rslice.length > 1 ? rawContent.copy() : rawContent
        for (let ir = 0; ir < rslice.length; ir++) {
          const idrange = rslice[ir]
          const c = itemContent
          if (ir !== rslice.length - 1) {
            itemContent = itemContent.splice(idrange.len)
          }
          if (!idrange.exists) {
            if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
              if (pendingRetain > 0) {
                d.retain(pendingRetain)
                pendingRetain = 0
              }
              d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(optsAll ?? (optsAll = object.assign({}, opts, { renderer: null, modified }))))
            } else {
              pendingRetain += idrange.len
            }
          } else {
            if (pendingRetain > 0) {
              d.retain(pendingRetain)
              pendingRetain = 0
            }
            if (deep && c.constructor === ContentType) {
              d.insert([/** @type {ContentType} */(c).type.toDelta({ renderer: null, deep: true })])
            } else {
              d.insert(c.getContent())
            }
            remainingRenderIds -= idrange.len
          }
        }
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0) break
        }
      }
    }
    walkedSteps++
  }
}

/**
 * Compact full-state (`itemsToRender === null`) formatted child renderer for `YNode.prototype.toDelta`
 * when `renderer === null && !retainInserts && _prevStore === null`. Uses a zero-allocation inline
 * 0/1-key format slot (promoting lazily to a `Map` only when `>= 2` keys are simultaneously active),
 * coalesces contiguous same-format strings, and batches contiguous `ContentType` children in
 * stack-safe chunks (<= 4096).
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {boolean} deep
 */
const renderFormattedFull = (node, d, deep) => {
  /** @type {Map<string, any> | null} */
  let fmtMap = null
  let fmtCount = 0
  let fmtK0 = ''
  /** @type {any} */
  let fmtV0 = null
  /** @type {delta.Formats | null} */
  let cachedFmtObj = null
  /** @type {delta.Formats | null} */
  let appliedFmt = null
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    if ((item.info & 4) !== 0) continue
    const rawContent = item._content
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        d.insert(pendingChildren)
        pendingChildren = null
      }
      if (pendingStr.length === 0) {
        let fmt = null
        if (fmtCount > 0) {
          if (cachedFmtObj === null) {
            if (fmtMap !== null) {
              cachedFmtObj = materializeFormatObj(fmtMap)
            } else {
              cachedFmtObj = {}
              setOwnProp(cachedFmtObj, fmtK0, fmtV0)
            }
          }
          fmt = cachedFmtObj
        }
        if (appliedFmt !== fmt) {
          d.useFormats(fmt)
          appliedFmt = fmt
        }
        pendingStr = rawContent
      } else {
        pendingStr += rawContent
      }
    } else if (rawContent.constructor === ContentFormat) {
      const key = /** @type {ContentFormat} */ (rawContent).key
      const value = /** @type {ContentFormat} */ (rawContent).value
      let changed = false
      if (fmtMap !== null) {
        if (value == null) {
          if (fmtMap.size > 0 && fmtMap.delete(key)) {
            fmtCount = fmtMap.size
            cachedFmtObj = null
            changed = true
          }
        } else if (fmtMap.get(key) !== value) {
          fmtMap.set(key, value)
          fmtCount = fmtMap.size
          cachedFmtObj = null
          changed = true
        }
      } else if (value == null) {
        if (fmtCount === 1 && key === fmtK0) {
          fmtCount = 0
          fmtK0 = ''
          fmtV0 = null
          cachedFmtObj = null
          changed = true
        }
      } else if (fmtCount === 0) {
        fmtK0 = key
        fmtV0 = value
        fmtCount = 1
        cachedFmtObj = null
        changed = true
      } else if (key === fmtK0) {
        if (fmtV0 !== value) {
          fmtV0 = value
          cachedFmtObj = null
          changed = true
        }
      } else {
        fmtMap = new Map()
        fmtMap.set(fmtK0, fmtV0)
        fmtMap.set(key, value)
        fmtCount = 2
        cachedFmtObj = null
        changed = true
      }
      if (changed) {
        if (pendingStr.length > 0) {
          d.insert(pendingStr)
          pendingStr = ''
        } else if (pendingChildren !== null) {
          d.insert(pendingChildren)
          pendingChildren = null
        }
      }
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr)
        pendingStr = ''
      }
      if (pendingChildren === null) {
        let fmt = null
        if (fmtCount > 0) {
          if (cachedFmtObj === null) {
            if (fmtMap !== null) {
              cachedFmtObj = materializeFormatObj(fmtMap)
            } else {
              cachedFmtObj = {}
              setOwnProp(cachedFmtObj, fmtK0, fmtV0)
            }
          }
          fmt = cachedFmtObj
        }
        if (appliedFmt !== fmt) {
          d.useFormats(fmt)
          appliedFmt = fmt
        }
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep
        ? (child.toDelta === YNode.prototype.toDelta ? toDeltaFullPlain(child, true) : child.toDelta({ renderer: null, deep: true }))
        : child
      if (pendingChildren === null) {
        pendingChildren = [val]
      } else {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          d.insert(pendingChildren)
          pendingChildren = null
        }
      }
    } else {
      if (pendingStr.length > 0) {
        d.insert(pendingStr)
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren)
        pendingChildren = null
      }
      let fmt = null
      if (fmtCount > 0) {
        if (cachedFmtObj === null) {
          if (fmtMap !== null) {
            cachedFmtObj = materializeFormatObj(fmtMap)
          } else {
            cachedFmtObj = {}
            setOwnProp(cachedFmtObj, fmtK0, fmtV0)
          }
        }
        fmt = cachedFmtObj
      }
      if (appliedFmt !== fmt) {
        d.useFormats(fmt)
        appliedFmt = fmt
      }
      d.insert(rawContent.getContent())
    }
  }
  if (pendingStr.length > 0) {
    d.insert(pendingStr)
  } else if (pendingChildren !== null) {
    d.insert(pendingChildren)
  }
}

/**
 * Compare a saved pending-string format snapshot `(pCount, pK0, pV0, pK1, pV1, pMap)` against the
 * current active format state `(fmtCount, fmtK0, fmtV0, fmtK1, fmtV1, fmtMap)` using `equalFormats`
 * (`fun.equalityDeep`), matching `lib0/delta`'s `TextOp` coalescing check exactly with zero Map
 * or iterator allocation for 0–2 simultaneous keys.
 *
 * @param {number} pCount
 * @param {string} pK0
 * @param {any} pV0
 * @param {string} pK1
 * @param {any} pV1
 * @param {Map<string, any> | null} pMap
 * @param {number} fmtCount
 * @param {string} fmtK0
 * @param {any} fmtV0
 * @param {string} fmtK1
 * @param {any} fmtV1
 * @param {Map<string, any> | null} fmtMap
 * @return {boolean}
 */
const formattedStateEqualsSnapshot = (pCount, pK0, pV0, pK1, pV1, pMap, fmtCount, fmtK0, fmtV0, fmtK1, fmtV1, fmtMap) => {
  if (pCount !== fmtCount) return false
  if (pCount === 0) return true
  if (pCount === 1) {
    return pK0 === fmtK0 && (pV0 === fmtV0 || equalFormats(pV0, fmtV0))
  }
  if (pCount === 2) {
    if (pK0 === fmtK0 && pK1 === fmtK1) {
      return (pV0 === fmtV0 || equalFormats(pV0, fmtV0)) && (pV1 === fmtV1 || equalFormats(pV1, fmtV1))
    }
    if (pK0 === fmtK1 && pK1 === fmtK0) {
      return (pV0 === fmtV1 || equalFormats(pV0, fmtV1)) && (pV1 === fmtV0 || equalFormats(pV1, fmtV0))
    }
    return false
  }
  const pm = /** @type {Map<string, any>} */ (pMap)
  const fm = /** @type {Map<string, any>} */ (fmtMap)
  for (const [k, pv] of pm) {
    if (!fm.has(k)) return false
    const fv = fm.get(k)
    if (pv !== fv && !equalFormats(pv, fv)) return false
  }
  return true
}

/**
 * Direct zero-Delta formatted `toArray()` fast path for `YNode`s with `renderer === null` and
 * unmodified `toDelta`. Uses 0/1/2 inline key-value slots (promoting to a reusable `Map` only at
 * `>= 3` simultaneous keys and demoting back to inline slots at `<= 2`), splitting contiguous text
 * runs ONLY when the effective active format changes (using exact `equalFormats` equality, matching
 * `toDelta()` + `lib0/delta` `TextOp` coalescing).
 *
 * @param {YNode<any>} node
 * @return {Array<any>}
 */
const toArrayFormattedPlain = node => {
  /** @type {Array<any>} */
  const children = []
  if (node._start === null) {
    return children
  }
  /** @type {Map<string, any> | null} */
  let fmtMap = null
  /** @type {Map<string, any> | null} */
  let pooledFmtMap = null
  let fmtCount = 0
  let fmtK0 = ''
  /** @type {any} */
  let fmtV0 = null
  let fmtK1 = ''
  /** @type {any} */
  let fmtV1 = null
  /** @type {Map<string, any> | null} */
  let pMap = null
  let pCount = 0
  let pK0 = ''
  /** @type {any} */
  let pV0 = null
  let pK1 = ''
  /** @type {any} */
  let pV1 = null
  let fmtTouchedSinceStr = false
  let pendingStr = ''
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    if ((item.info & 4) !== 0) continue
    const c = item._content
    if (typeof c === 'string') {
      if (c.length === 0) continue
      if (pendingStr.length === 0) {
        pendingStr = c
        fmtTouchedSinceStr = false
      } else if (!fmtTouchedSinceStr) {
        pendingStr += c
      } else {
        if (formattedStateEqualsSnapshot(pCount, pK0, pV0, pK1, pV1, pMap, fmtCount, fmtK0, fmtV0, fmtK1, fmtV1, fmtMap)) {
          pendingStr += c
        } else {
          children.push(pendingStr)
          pendingStr = c
        }
        fmtTouchedSinceStr = false
      }
    } else if (c.constructor === ContentFormat) {
      const key = /** @type {ContentFormat} */ (c).key
      const value = /** @type {ContentFormat} */ (c).value
      // Fast no-op check before snapshotting `pendingStr`'s format.
      if (fmtCount === 0) {
        if (value == null) continue
      } else if (fmtCount === 1) {
        if (value == null) {
          if (key !== fmtK0) continue
        } else if (key === fmtK0 && fmtV0 === value) {
          continue
        }
      } else if (fmtCount === 2) {
        if (value == null) {
          if (key !== fmtK0 && key !== fmtK1) continue
        } else if ((key === fmtK0 && fmtV0 === value) || (key === fmtK1 && fmtV1 === value)) {
          continue
        }
      } else {
        const fm = /** @type {Map<string, any>} */ (fmtMap)
        if (value == null) {
          if (!fm.has(key)) continue
        } else if (fm.get(key) === value) {
          continue
        }
      }
      if (pendingStr.length > 0 && !fmtTouchedSinceStr) {
        pCount = fmtCount
        if (fmtCount === 1) {
          pK0 = fmtK0
          pV0 = fmtV0
        } else if (fmtCount === 2) {
          pK0 = fmtK0
          pV0 = fmtV0
          pK1 = fmtK1
          pV1 = fmtV1
        } else if (fmtCount >= 3) {
          if (pMap === null) {
            pMap = new Map()
          } else {
            pMap.clear()
          }
          const fm = /** @type {Map<string, any>} */ (fmtMap)
          for (const [k, v] of fm) {
            pMap.set(k, v)
          }
        }
        fmtTouchedSinceStr = true
      }
      if (fmtCount === 0) {
        fmtK0 = key
        fmtV0 = value
        fmtCount = 1
      } else if (fmtCount === 1) {
        if (value == null) {
          fmtCount = 0
          fmtK0 = ''
          fmtV0 = null
        } else if (key === fmtK0) {
          fmtV0 = value
        } else {
          fmtK1 = key
          fmtV1 = value
          fmtCount = 2
        }
      } else if (fmtCount === 2) {
        if (value == null) {
          if (key === fmtK0) {
            fmtK0 = fmtK1
            fmtV0 = fmtV1
          }
          fmtK1 = ''
          fmtV1 = null
          fmtCount = 1
        } else if (key === fmtK0) {
          fmtV0 = value
        } else if (key === fmtK1) {
          fmtV1 = value
        } else {
          const fm = pooledFmtMap ?? (pooledFmtMap = new Map())
          fm.clear()
          fm.set(fmtK0, fmtV0)
          fm.set(fmtK1, fmtV1)
          fm.set(key, value)
          fmtMap = fm
          fmtCount = 3
        }
      } else {
        const fm = /** @type {Map<string, any>} */ (fmtMap)
        if (value == null) {
          fm.delete(key)
          fmtCount = fm.size
          if (fmtCount === 2) {
            let i = 0
            for (const [k, v] of fm) {
              if (i === 0) { fmtK0 = k; fmtV0 = v } else { fmtK1 = k; fmtV1 = v }
              i++
            }
            fmtMap = null
          }
        } else {
          fm.set(key, value)
          fmtCount = fm.size
        }
      }
    } else if (c.constructor === ContentDeleted) {
      // non-rendered
    } else if (c.constructor === ContentString) {
      const str = /** @type {ContentString} */ (c).str
      if (str.length === 0) continue
      if (pendingStr.length === 0) {
        pendingStr = str
        fmtTouchedSinceStr = false
      } else if (!fmtTouchedSinceStr) {
        pendingStr += str
      } else {
        if (formattedStateEqualsSnapshot(pCount, pK0, pV0, pK1, pV1, pMap, fmtCount, fmtK0, fmtV0, fmtK1, fmtV1, fmtMap)) {
          pendingStr += str
        } else {
          children.push(pendingStr)
          pendingStr = str
        }
        fmtTouchedSinceStr = false
      }
    } else if (c.constructor === ContentType) {
      if (pendingStr.length > 0) {
        children.push(pendingStr)
        pendingStr = ''
        fmtTouchedSinceStr = false
      }
      children.push(/** @type {ContentType} */ (c).type)
    } else if (c.constructor === ContentAny) {
      const ca = /** @type {ContentAny} */ (c)
      if ((ca._f & 1) === 0) {
        if (pendingStr.length > 0) {
          children.push(pendingStr)
          pendingStr = ''
          fmtTouchedSinceStr = false
        }
        children.push(ca._d)
      } else {
        const arr = /** @type {Array<any>} */ (ca._d)
        if (arr.length > 0) {
          if (pendingStr.length > 0) {
            children.push(pendingStr)
            pendingStr = ''
            fmtTouchedSinceStr = false
          }
          for (let i = 0; i < arr.length; i++) {
            children.push(arr[i])
          }
        }
      }
    } else if (c.constructor === ContentJSON) {
      const arr = /** @type {ContentJSON} */ (c).arr
      if (arr.length > 0) {
        if (pendingStr.length > 0) {
          children.push(pendingStr)
          pendingStr = ''
          fmtTouchedSinceStr = false
        }
        for (let i = 0; i < arr.length; i++) {
          children.push(arr[i])
        }
      }
    } else {
      const content = c.getContent()
      if (content.length > 0) {
        if (pendingStr.length > 0) {
          children.push(pendingStr)
          pendingStr = ''
          fmtTouchedSinceStr = false
        }
        for (let i = 0; i < content.length; i++) {
          children.push(content[i])
        }
      }
    }
  }
  if (pendingStr.length > 0) {
    children.push(pendingStr)
  }
  return children
}

/**
 * Serialize a plain `YNode` attribute value identically to `JSON.stringify` / `YNode#toString`,
 * fast-pathing short escape-free strings, booleans, finite numbers, and `null`.
 *
 * @param {any} val
 * @return {string | undefined}
 */
const stringifySimpleAttr = val => {
  if (typeof val === 'string') {
    const len = val.length
    if (len <= 128) {
      let simple = true
      for (let i = 0; i < len; i++) {
        const c = val.charCodeAt(i)
        if (c < 0x20 || c === 0x22 || c === 0x5c || c >= 0xd800) {
          simple = false
          break
        }
      }
      if (simple) return '"' + val + '"'
    }
    return JSON.stringify(val)
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? (val === 0 ? '0' : String(val)) : 'null'
  }
  if (typeof val === 'boolean') {
    return val ? 'true' : 'false'
  }
  if (val === null) {
    return 'null'
  }
  if (val instanceof YNode) {
    return canUsePlainToString(val)
      ? nodeToStringPlain(val, true)
      : val.toString({ forceTag: true })
  }
  return JSON.stringify(val)
}

/**
 * Check whether `node` can safely take the direct `nodeToStringPlain` fast path.
 *
 * @param {YNode<any>} node
 * @return {boolean}
 */
const canUsePlainToString = node =>
  node.toString === YNode.prototype.toString &&
  (node._aux === null || node._aux.renderer === null) &&
  node.forEachAttr === YNode.prototype.forEachAttr &&
  node.toArray === YNode.prototype.toArray &&
  node.toDelta === YNode.prototype.toDelta

/**
 * Cold fallback for `serializePlainNodeAttrs` on native `Map` (>4 keys) or overflowed `SmallYMap`.
 *
 * @param {Map<string, Item>} map
 * @return {string}
 */
const serializePlainNodeAttrsSlow = map => {
  let count = 0
  /** @type {string | number} */
  let k0 = ''
  /** @type {string | undefined} */
  let v0
  /** @type {string | number} */
  let k1 = ''
  /** @type {string | undefined} */
  let v1
  /** @type {Array<[string | number, string | undefined]> | null} */
  let attrs = null
  for (const [key, item] of map) {
    if ((item.info & 4) !== 0) continue
    const valStr = stringifySimpleAttr(getContentLastValue(item._content))
    if (count === 0) {
      k0 = key
      v0 = valStr
      count = 1
    } else if (count === 1) {
      k1 = key
      v1 = valStr
      count = 2
    } else {
      if (attrs === null) {
        attrs = [[k0, v0], [k1, v1]]
      }
      attrs.push([key, valStr])
    }
  }
  if (attrs !== null) {
    attrs.sort((a, b) => a[0].toString() < b[0].toString() ? -1 : 1)
    let s = ''
    for (let i = 0; i < attrs.length; i++) {
      s += ' ' + attrs[i][0] + '=' + attrs[i][1]
    }
    return s
  }
  if (count === 0) return ''
  if (count === 1) return ' ' + k0 + '=' + v0
  return k1.toString() < k0.toString()
    ? ' ' + k1 + '=' + v1 + ' ' + k0 + '=' + v0
    : ' ' + k0 + '=' + v0 + ' ' + k1 + '=' + v1
}

/**
 * Cold resume helper for `serializePlainNodeAttrs` when a user `.toJSON()` or child `toString()`
 * callback mutates/promotes `node._map` (`4 -> 5`) mid-serialization.
 *
 * @param {Map<string, Item>} map
 * @param {number} count
 * @param {string | number} k0
 * @param {string | undefined} v0
 * @param {string | number} k1
 * @param {string | undefined} v1
 * @param {Array<[string | number, string | undefined]> | null} attrs
 * @param {number} skip
 * @return {string}
 */
const serializePlainNodeAttrsResume = (map, count, k0, v0, k1, v1, attrs, skip) => {
  const iter = map.entries()
  for (let s = skip; s > 0; s--) {
    if (iter.next().done) break
  }
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const item = step.value[1]
    if ((item.info & 4) !== 0) continue
    const key = step.value[0]
    const valStr = stringifySimpleAttr(getContentLastValue(item._content))
    if (attrs !== null) {
      attrs.push([key, valStr])
    } else if (count === 0) {
      k0 = key; v0 = valStr; count = 1
    } else if (count === 1) {
      k1 = key; v1 = valStr; count = 2
    } else {
      attrs = [[k0, v0], [k1, v1], [key, valStr]]
    }
  }
  if (attrs !== null) {
    attrs.sort((a, b) => a[0].toString() < b[0].toString() ? -1 : 1)
    let s = ''
    for (let i = 0; i < attrs.length; i++) {
      s += ' ' + attrs[i][0] + '=' + attrs[i][1]
    }
    return s
  }
  if (count === 0) return ''
  if (count === 1) return ' ' + k0 + '=' + v0
  return k1.toString() < k0.toString()
    ? ' ' + k1 + '=' + v1 + ' ' + k0 + '=' + v0
    : ' ' + k0 + '=' + v0 + ' ' + k1 + '=' + v1
}

/**
 * Serialize a plain (`renderer === null`) `YNode`'s non-deleted `_map` attributes for `toString()`,
 * avoiding closures, iterators, and array/sort/join overhead when `0`, `1`, or `2` live attributes exist.
 *
 * @param {YNode<any>} node
 * @param {Map<string, Item>} map
 * @return {string}
 */
const serializePlainNodeAttrs = (node, map) => {
  if (map.constructor !== SmallYMap || /** @type {SmallYMap} */ (map)._k0 === SMALL_MAP_OVERFLOW) {
    return serializePlainNodeAttrsSlow(map)
  }
  const sm = /** @type {SmallYMap} */ (map)
  const sk0 = sm._k0
  if (sk0 === SMALL_MAP_EMPTY) return ''
  let count = 0
  /** @type {string | number} */
  let k0 = ''
  /** @type {string | undefined} */
  let v0
  /** @type {string | number} */
  let k1 = ''
  /** @type {string | undefined} */
  let v1
  /** @type {Array<[string | number, string | undefined]> | null} */
  let attrs = null
  const iv0 = /** @type {Item} */ (sm._v0)
  if ((iv0.info & 4) === 0) {
    k0 = sk0
    v0 = stringifySimpleAttr(getContentLastValue(iv0._content))
    count = 1
    if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
      return serializePlainNodeAttrsResume(node._map, count, k0, v0, k1, v1, attrs, 1)
    }
  }
  const sk1 = sm._k1
  if (sk1 !== SMALL_MAP_EMPTY) {
    const iv1 = /** @type {Item} */ (sm._v1)
    if ((iv1.info & 4) === 0) {
      const valStr = stringifySimpleAttr(getContentLastValue(iv1._content))
      if (count === 0) { k0 = sk1; v0 = valStr; count = 1 } else { k1 = sk1; v1 = valStr; count = 2 }
      if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
        return serializePlainNodeAttrsResume(node._map, count, k0, v0, k1, v1, attrs, 2)
      }
    }
    const sk2 = sm._k2
    if (sk2 !== SMALL_MAP_EMPTY) {
      const iv2 = /** @type {Item} */ (sm._v2)
      if ((iv2.info & 4) === 0) {
        const valStr = stringifySimpleAttr(getContentLastValue(iv2._content))
        if (count === 0) {
          k0 = sk2; v0 = valStr; count = 1
        } else if (count === 1) {
          k1 = sk2; v1 = valStr; count = 2
        } else {
          attrs = [[k0, v0], [k1, v1], [sk2, valStr]]
        }
        if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
          return serializePlainNodeAttrsResume(node._map, count, k0, v0, k1, v1, attrs, 3)
        }
      }
      const sk3 = sm._k3
      if (sk3 !== SMALL_MAP_EMPTY) {
        const iv3 = /** @type {Item} */ (sm._v3)
        if ((iv3.info & 4) === 0) {
          const valStr = stringifySimpleAttr(getContentLastValue(iv3._content))
          if (attrs !== null) {
            attrs.push([sk3, valStr])
          } else if (count === 0) {
            k0 = sk3; v0 = valStr; count = 1
          } else if (count === 1) {
            k1 = sk3; v1 = valStr; count = 2
          } else {
            attrs = [[k0, v0], [k1, v1], [sk3, valStr]]
          }
          if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
            return serializePlainNodeAttrsResume(node._map, count, k0, v0, k1, v1, attrs, 4)
          }
        }
      }
    }
  }
  if (attrs !== null) {
    attrs.sort((a, b) => a[0].toString() < b[0].toString() ? -1 : 1)
    let s = ''
    for (let i = 0; i < attrs.length; i++) {
      s += ' ' + attrs[i][0] + '=' + attrs[i][1]
    }
    return s
  }
  if (count === 0) return ''
  if (count === 1) return ' ' + k0 + '=' + v0
  return k1.toString() < k0.toString()
    ? ' ' + k1 + '=' + v1 + ' ' + k0 + '=' + v0
    : ' ' + k0 + '=' + v0 + ' ' + k1 + '=' + v1
}

/**
 * Cold fallback for non-text/non-YNode content items in `nodeToStringPlain`.
 *
 * @param {AbstractContent} c
 * @return {string}
 */
const serializeNonTextContentToString = c => {
  if (c.constructor === ContentAny) {
    const ca = /** @type {ContentAny} */ (c)
    if ((ca._f & 1) === 0) {
      const el = ca._d
      if (typeof el === 'string') return el
      if (el instanceof YNode) {
        return canUsePlainToString(el)
          ? nodeToStringPlain(el, true)
          : el.toString({ forceTag: true })
      }
      const sEl = JSON.stringify(el)
      return sEl !== undefined ? sEl : ''
    }
  }
  const arr = c.constructor === ContentAny
    ? /** @type {Array<any>} */ (/** @type {ContentAny} */ (c)._d)
    : (c.constructor === ContentJSON ? /** @type {ContentJSON} */ (c).arr : c.getContent())
  let out = ''
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i]
    if (typeof el === 'string') {
      out += el
    } else if (el instanceof YNode) {
      out += canUsePlainToString(el)
        ? nodeToStringPlain(el, true)
        : el.toString({ forceTag: true })
    } else {
      const sEl = JSON.stringify(el)
      if (sEl !== undefined) out += sEl
    }
  }
  return out
}

/**
 * Compact plain (`renderer === null`) `YNode#toString()` implementation kept small for V8
 * TurboFan optimization: avoids per-child `{ forceTag: true }` option objects, out-of-lines
 * attr & non-text serialization, and checks `ContentFormat`/`ContentDeleted` before `ContentType`.
 *
 * @param {YNode<any>} node
 * @param {boolean} forceTag
 * @return {string}
 */
const nodeToStringPlain = (node, forceTag) => {
  const nMap = node._map
  const attrsString = nMap !== EMPTY_YMAP ? serializePlainNodeAttrs(node, nMap) : ''
  const untagged = node.name == null && !forceTag && attrsString.length === 0
  if (!untagged) {
    node.doc ?? warnPrematureAccess()
    if (node._length === 0) {
      return '<' + (node.name ?? '') + attrsString + ' />'
    }
  }
  let children = ''
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    // Only live countable items contribute to `toString()`: `BIT2` (2) is clear solely on
    // `ContentFormat` and `ContentDeleted`, and `BIT3` (4) is set on deleted items.
    if ((item.info & 6) !== 2) continue
    const c = item._content
    if (typeof c === 'string') {
      children += c
    } else if (c.constructor === ContentType) {
      const child = /** @type {ContentType} */ (c).type
      children += canUsePlainToString(child)
        ? nodeToStringPlain(child, true)
        : child.toString({ forceTag: true })
    } else if (c.constructor === ContentString) {
      children += /** @type {ContentString} */ (c).str
    } else {
      children += serializeNonTextContentToString(c)
    }
  }
  if (untagged) {
    return children
  }
  const tag = node.name ?? ''
  return '<' + tag + attrsString + '>' + children + '</' + tag + '>'
}

/**
 * Check whether `node` can safely take the direct `nodeToJSONPlain` fast path.
 *
 * @param {YNode<any>} node
 * @return {boolean}
 */
const canUsePlainToJSON = node =>
  node.toJSON === YNode.prototype.toJSON &&
  node.doc !== null &&
  (node._aux === null || node._aux.renderer === null) &&
  node.toArray === YNode.prototype.toArray &&
  node.toDelta === YNode.prototype.toDelta &&
  node.getAttrs === YNode.prototype.getAttrs

/**
 * Cold fallback for `nodeToJSONPlainAttrs` on native `Map` (>4 keys) or overflowed `SmallYMap`.
 *
 * @param {Map<string, Item>} nMap
 * @return {{ [K:string]: any } | null}
 */
const nodeToJSONPlainAttrsSlow = nMap => {
  /** @type {{ [K:string]: any } | null} */
  let attrs = null
  for (const [key, item] of nMap) {
    if ((item.info & 4) !== 0) continue
    const attr = getContentLastValue(item._content)
    if (attrs === null) attrs = {}
    setOwnProp(
      attrs,
      key,
      typeof attr === 'object' && attr !== null && attr instanceof YNode
        ? (canUsePlainToJSON(attr) ? nodeToJSONPlain(attr) : attr.toJSON())
        : attr
    )
  }
  return attrs
}

/**
 * Cold resume helper for `nodeToJSONPlainAttrs` when a nested attribute `YNode#toJSON()`
 * promotes/replaces `node._map` (`4 -> 5`) mid-traversal.
 *
 * @param {Map<string, Item>} nMap
 * @param {{ [K:string]: any } | null} attrs
 * @param {number} skip
 * @return {{ [K:string]: any } | null}
 */
const nodeToJSONPlainAttrsResume = (nMap, attrs, skip) => {
  const iter = nMap.entries()
  for (let s = skip; s > 0; s--) {
    if (iter.next().done) return attrs
  }
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const item = step.value[1]
    if ((item.info & 4) !== 0) continue
    const attr = getContentLastValue(item._content)
    if (attrs === null) attrs = {}
    setOwnProp(
      attrs,
      step.value[0],
      typeof attr === 'object' && attr !== null && attr instanceof YNode
        ? (canUsePlainToJSON(attr) ? nodeToJSONPlain(attr) : attr.toJSON())
        : attr
    )
  }
  return attrs
}

/**
 * Compact unrolled plain attribute object builder for `nodeToJSONPlain`: avoids iterator/`[k, v]`
 * allocations, keeps per-slot property stores monomorphic in V8, and short-circuits primitive
 * attribute values before `instanceof YNode`.
 *
 * @param {YNode<any>} node
 * @param {Map<string, Item>} nMap
 * @return {{ [K:string]: any } | null}
 */
const nodeToJSONPlainAttrs = (node, nMap) => {
  if (nMap.constructor !== SmallYMap || /** @type {SmallYMap} */ (nMap)._k0 === SMALL_MAP_OVERFLOW) {
    return nodeToJSONPlainAttrsSlow(nMap)
  }
  const sm = /** @type {SmallYMap} */ (nMap)
  const k0 = sm._k0
  if (k0 === SMALL_MAP_EMPTY) return null
  /** @type {{ [K:string]: any } | null} */
  let attrs = null
  const v0 = /** @type {Item} */ (sm._v0)
  if ((v0.info & 4) === 0) {
    let a0 = getContentLastValue(v0._content)
    const isNode0 = typeof a0 === 'object' && a0 !== null && a0 instanceof YNode
    if (isNode0) {
      a0 = canUsePlainToJSON(a0) ? nodeToJSONPlain(a0) : a0.toJSON()
    }
    attrs = {}
    if (k0 === '__proto__') {
      setOwnProp(attrs, k0, a0)
    } else {
      attrs[k0] = a0
    }
    if (isNode0 && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
      return nodeToJSONPlainAttrsResume(node._map, attrs, 1)
    }
  }
  const k1 = sm._k1
  if (k1 !== SMALL_MAP_EMPTY) {
    const v1 = /** @type {Item} */ (sm._v1)
    if ((v1.info & 4) === 0) {
      let a1 = getContentLastValue(v1._content)
      const isNode1 = typeof a1 === 'object' && a1 !== null && a1 instanceof YNode
      if (isNode1) {
        a1 = canUsePlainToJSON(a1) ? nodeToJSONPlain(a1) : a1.toJSON()
      }
      if (attrs === null) attrs = {}
      if (k1 === '__proto__') {
        setOwnProp(attrs, k1, a1)
      } else {
        attrs[k1] = a1
      }
      if (isNode1 && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
        return nodeToJSONPlainAttrsResume(node._map, attrs, 2)
      }
    }
    const k2 = sm._k2
    if (k2 !== SMALL_MAP_EMPTY) {
      const v2 = /** @type {Item} */ (sm._v2)
      if ((v2.info & 4) === 0) {
        let a2 = getContentLastValue(v2._content)
        const isNode2 = typeof a2 === 'object' && a2 !== null && a2 instanceof YNode
        if (isNode2) {
          a2 = canUsePlainToJSON(a2) ? nodeToJSONPlain(a2) : a2.toJSON()
        }
        if (attrs === null) attrs = {}
        if (k2 === '__proto__') {
          setOwnProp(attrs, k2, a2)
        } else {
          attrs[k2] = a2
        }
        if (isNode2 && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
          return nodeToJSONPlainAttrsResume(node._map, attrs, 3)
        }
      }
      const k3 = sm._k3
      if (k3 !== SMALL_MAP_EMPTY) {
        const v3 = /** @type {Item} */ (sm._v3)
        if ((v3.info & 4) === 0) {
          let a3 = getContentLastValue(v3._content)
          const isNode3 = typeof a3 === 'object' && a3 !== null && a3 instanceof YNode
          if (isNode3) {
            a3 = canUsePlainToJSON(a3) ? nodeToJSONPlain(a3) : a3.toJSON()
          }
          if (attrs === null) attrs = {}
          if (k3 === '__proto__') {
            setOwnProp(attrs, k3, a3)
          } else {
            attrs[k3] = a3
          }
          if (isNode3 && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
            return nodeToJSONPlainAttrsResume(node._map, attrs, 4)
          }
        }
      }
    }
  }
  return attrs
}

/**
 * Direct single-pass plain `YNode#toJSON()` implementation for attached nodes with no renderer and
 * unmodified `toArray`/`toDelta`/`getAttrs`. Eliminates throwaway `getAttrs()` objects, throwaway
 * `toArray()` + `.map()` arrays/closures, redundant `_map` scans for `attrSize`, and incremental
 * object hidden-class transitions.
 *
 * @param {YNode<any>} node
 * @return {{ name?: string, attrs?: { [K:string|number]: any }, children?: Array<any> }}
 */
const nodeToJSONPlain = node => {
  const name = node.name
  const hasLen = node._length > 0
  const nMap = node._map
  const hasMap = nMap !== EMPTY_YMAP
  /** @type {Array<any> | null} */
  let children = null
  if (hasLen) {
    const first = node._start
    if (first !== null && first.right === null && (first.info & 4) === 0 && typeof first._content === 'string') {
      if (!hasMap) {
        return name != null
          ? { name, children: [first._content] }
          : { children: [first._content] }
      }
      children = [first._content]
    } else if ((node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
      /** @type {Array<any>} */
      const out = []
      let pendingStr = ''
      for (let item = /** @type {Item | null} */ (first); item !== null; item = item.right) {
        if ((item.info & 6) !== 2) continue
        const c = item._content
        if (typeof c === 'string') {
          pendingStr += c
        } else if (c.constructor === ContentType) {
          if (pendingStr.length > 0) {
            out.push(pendingStr)
            pendingStr = ''
          }
          const child = /** @type {ContentType} */ (c).type
          out.push(canUsePlainToJSON(child) ? nodeToJSONPlain(child) : child.toJSON())
        } else if (c.constructor === ContentString) {
          pendingStr += /** @type {ContentString} */ (c).str
        } else if (c.constructor === ContentAny) {
          if (pendingStr.length > 0) {
            out.push(pendingStr)
            pendingStr = ''
          }
          const ca = /** @type {ContentAny} */ (c)
          if ((ca._f & 1) === 0) {
            const el = ca._d
            out.push(el instanceof YNode ? (canUsePlainToJSON(el) ? nodeToJSONPlain(el) : el.toJSON()) : el)
          } else {
            const arr = /** @type {Array<any>} */ (ca._d)
            for (let i = 0; i < arr.length; i++) {
              const el = arr[i]
              out.push(el instanceof YNode ? (canUsePlainToJSON(el) ? nodeToJSONPlain(el) : el.toJSON()) : el)
            }
          }
        } else if (c.constructor === ContentJSON) {
          if (pendingStr.length > 0) {
            out.push(pendingStr)
            pendingStr = ''
          }
          const arr = /** @type {ContentJSON} */ (c).arr
          for (let i = 0; i < arr.length; i++) {
            const el = arr[i]
            out.push(el instanceof YNode ? (canUsePlainToJSON(el) ? nodeToJSONPlain(el) : el.toJSON()) : el)
          }
        } else {
          if (pendingStr.length > 0) {
            out.push(pendingStr)
            pendingStr = ''
          }
          const content = c.getContent()
          for (let i = 0; i < content.length; i++) {
            const el = content[i]
            out.push(el instanceof YNode ? (canUsePlainToJSON(el) ? nodeToJSONPlain(el) : el.toJSON()) : el)
          }
        }
      }
      if (pendingStr.length > 0) {
        out.push(pendingStr)
      }
      children = out
    } else {
      const out = toArrayFormattedPlain(node)
      for (let i = 0; i < out.length; i++) {
        const el = out[i]
        if (el instanceof YNode) {
          out[i] = canUsePlainToJSON(el) ? nodeToJSONPlain(el) : el.toJSON()
        }
      }
      children = out
    }
  }
  const curMap = node._map
  const attrs = curMap !== EMPTY_YMAP ? nodeToJSONPlainAttrs(node, curMap) : null
  if (name != null) {
    if (children !== null) {
      return attrs !== null ? { name, children, attrs } : { name, children }
    }
    return attrs !== null ? { name, attrs } : { name }
  }
  if (children !== null) {
    return attrs !== null ? { children, attrs } : { children }
  }
  return attrs !== null ? { attrs } : {}
}

/**
 * Single-entry plain delta attribute writer shared by unrolled `SmallYMap` slots.
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {string} key
 * @param {Item} item
 * @param {boolean} deep
 */
const addDeltaPlainAttr = (d, key, item, deep) => {
  let c = getContentLastValue(item._content)
  if (deep && c instanceof YNode) {
    c = c.toDelta === YNode.prototype.toDelta ? toDeltaFullPlain(c, true) : c.toDelta({ renderer: null, deep: true })
  }
  d.setAttr(key, c)
}

/**
 * Cold fallback for `buildDeltaPlainAttrs` on native `Map` (>4 keys) or overflowed `SmallYMap`.
 *
 * @param {Map<string, Item>} nMap
 * @param {delta.DeltaBuilderAny} d
 * @param {boolean} deep
 */
const buildDeltaPlainAttrsSlow = (nMap, d, deep) => {
  if (nMap.size > 0) {
    for (const [key, item] of nMap) {
      if ((item.info & 4) !== 0) continue
      addDeltaPlainAttr(d, key, item, deep)
    }
  }
}

/**
 * Cold resume helper for `buildDeltaPlainAttrs` when a nested attribute `YNode#toDelta()`
 * promotes/replaces `node._map` (`4 -> 5`) mid-traversal.
 *
 * @param {Map<string, Item>} nMap
 * @param {delta.DeltaBuilderAny} d
 * @param {boolean} deep
 * @param {number} skip
 */
const buildDeltaPlainAttrsResume = (nMap, d, deep, skip) => {
  const iter = nMap.entries()
  for (let s = skip; s > 0; s--) {
    if (iter.next().done) return
  }
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const item = step.value[1]
    if ((item.info & 4) === 0) {
      addDeltaPlainAttr(d, step.value[0], item, deep)
    }
  }
}

/**
 * Compact unrolled plain attribute delta builder for `buildDeltaFullPlain`, avoiding
 * iterator/`[k, v]` allocations and loop/ternary overhead on inline `SmallYMap`.
 *
 * @param {YNode<any>} node
 * @param {Map<string, Item>} nMap
 * @param {delta.DeltaBuilderAny} d
 * @param {boolean} deep
 */
const buildDeltaPlainAttrs = (node, nMap, d, deep) => {
  if (nMap.constructor !== SmallYMap || /** @type {SmallYMap} */ (nMap)._k0 === SMALL_MAP_OVERFLOW) {
    buildDeltaPlainAttrsSlow(nMap, d, deep)
    return
  }
  const sm = /** @type {SmallYMap} */ (nMap)
  const k0 = sm._k0
  if (k0 === SMALL_MAP_EMPTY) return
  const v0 = /** @type {Item} */ (sm._v0)
  if ((v0.info & 4) === 0) {
    addDeltaPlainAttr(d, k0, v0, deep)
    if (deep && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
      buildDeltaPlainAttrsResume(node._map, d, deep, 1)
      return
    }
  }
  const k1 = sm._k1
  if (k1 !== SMALL_MAP_EMPTY) {
    const v1 = /** @type {Item} */ (sm._v1)
    if ((v1.info & 4) === 0) {
      addDeltaPlainAttr(d, k1, v1, deep)
      if (deep && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
        buildDeltaPlainAttrsResume(node._map, d, deep, 2)
        return
      }
    }
    const k2 = sm._k2
    if (k2 !== SMALL_MAP_EMPTY) {
      const v2 = /** @type {Item} */ (sm._v2)
      if ((v2.info & 4) === 0) {
        addDeltaPlainAttr(d, k2, v2, deep)
        if (deep && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
          buildDeltaPlainAttrsResume(node._map, d, deep, 3)
          return
        }
      }
      const k3 = sm._k3
      if (k3 !== SMALL_MAP_EMPTY) {
        const v3 = /** @type {Item} */ (sm._v3)
        if ((v3.info & 4) === 0) {
          addDeltaPlainAttr(d, k3, v3, deep)
          if (deep && (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW)) {
            buildDeltaPlainAttrsResume(node._map, d, deep, 4)
          }
        }
      }
    }
  }
}

/**
 * Build an unfinished plain full-state `DeltaBuilder` (`renderer === null`,
 * `itemsToRender === null`, `!retainInserts`, `_prevStore === null`, `modified === null`).
 * Shared by `toDeltaFullPlain` and `YNode#clone()` (which attaches the builder directly to
 * `aux.prelim` without double-copying the deep delta).
 *
 * @param {YNode<any>} node
 * @param {boolean} deep
 * @param {string | null} name
 * @return {delta.DeltaBuilderAny}
 */
const buildDeltaFullPlain = (node, deep, name) => {
  /** @type {delta.DeltaBuilderAny} */
  const d = /** @type {any} */ (delta.create(name))
  const nMap = node._map
  if (nMap !== EMPTY_YMAP) {
    buildDeltaPlainAttrs(node, nMap, d, deep)
  }
  if (node._start !== null) {
    if ((node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
      renderUnformattedFull(node, d, deep)
    } else {
      renderFormattedFull(node, d, deep)
    }
  }
  return d
}

/**
 * Direct zero-options full-state plain `toDelta` fast path (`renderer === null`,
 * `itemsToRender === null`, `!retainInserts`, `_prevStore === null`, `modified === null`).
 *
 * @param {YNode<any>} node
 * @param {boolean} deep
 * @return {delta.Delta<any>}
 */
const toDeltaFullPlain = (node, deep) => /** @type {any} */ (buildDeltaFullPlain(node, deep, node.name).done(false))

const ATTR_STRADDLE = {}

/**
 * Fast primitive short-circuit before deep format equality comparison (`equalFormats`).
 *
 * @param {any} a
 * @param {any} b
 * @return {boolean}
 */
const fmtValEquals = (a, b) => a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && equalFormats(a, b))

/**
 * Pooled mutable state for attributed `ContentFormat` tracking during full-state
 * `AttributionsRenderer` renders. Reused across sibling nodes via `AttributionsRenderCtx#afPool`
 * (recursion-safe: popped on first attributed format marker and returned on node exit).
 */
class FullAttrFmtState {
  constructor () {
    /** @type {Map<string, any>} */
    this.prevUnattr = new Map()
    /** @type {Map<string, Array<any>>} */
    this.attrFmt = new Map()
    /** @type {any} */
    this.formatAt = undefined
    /** @type {Attribution | null} */
    this.cachedObj = null
    this.dirty = false
  }

  reset () {
    this.prevUnattr.clear()
    this.attrFmt.clear()
    this.formatAt = undefined
    this.cachedObj = null
    this.dirty = false
  }
}

/**
 * Reusable 2-entry MRU lookup cache and recursion-safe object pools for full-state un-subclassed
 * `AttributionsRenderer` renders, threaded across recursive `toDeltaFullAttributions` calls.
 */
class AttributionsRenderCtx {
  /**
   * @param {AbstractRenderer} renderer
   */
  constructor (renderer) {
    const r = /** @type {import('./utils/Renderer.js').AttributionsRenderer} */ (renderer)
    /** @type {IdSet | null} */
    this.rc = r.renderedContent
    /** @type {import('./utils/ids.js').IdMap<any>} */
    this.renderAs = r.renderAs
    this.hasRa = r.renderAs.clients.size > 0
    this.rcClient0 = -1
    /** @type {Array<import('./utils/ids.js').IdRange> | null} */
    this.rcRanges0 = null
    this.rcClient1 = -1
    /** @type {Array<import('./utils/ids.js').IdRange> | null} */
    this.rcRanges1 = null
    this.raClient0 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.raRanges0 = null
    this.raClient1 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.raRanges1 = null
    /** @type {Array<Map<string, any>>} */
    this.mapPool = []
    /** @type {Array<FullAttrFmtState>} */
    this.afPool = []
  }
}

/**
 * @param {AttributionsRenderCtx} ctx
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {0 | 1 | -1}
 */
const lookupCtxRc = (ctx, client, clock, len) => {
  let ranges
  if (client >= 0 && client === ctx.rcClient0) {
    ranges = ctx.rcRanges0
  } else if (client >= 0 && client === ctx.rcClient1) {
    ranges = ctx.rcRanges1
    ctx.rcClient1 = ctx.rcClient0
    ctx.rcRanges1 = ctx.rcRanges0
    ctx.rcClient0 = client
    ctx.rcRanges0 = ranges
  } else {
    const dr = /** @type {IdSet} */ (ctx.rc).clients.get(client)
    ranges = dr === undefined ? null : dr.getIds()
    if (client >= 0) {
      ctx.rcClient1 = ctx.rcClient0
      ctx.rcRanges1 = ctx.rcRanges0
      ctx.rcClient0 = client
      ctx.rcRanges0 = ranges
    }
  }
  return ranges === null ? 0 : lookupIdSetCoverageInRanges(ranges, clock, len)
}

/**
 * @param {AttributionsRenderCtx} ctx
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {Array<ContentAttribute<any>> | null | typeof ATTR_STRADDLE}
 */
const lookupCtxRa = (ctx, client, clock, len) => {
  let ranges
  if (client >= 0 && client === ctx.raClient0) {
    ranges = ctx.raRanges0
  } else if (client >= 0 && client === ctx.raClient1) {
    ranges = ctx.raRanges1
    ctx.raClient1 = ctx.raClient0
    ctx.raRanges1 = ctx.raRanges0
    ctx.raClient0 = client
    ctx.raRanges0 = ranges
  } else {
    const dr = ctx.renderAs.clients.get(client)
    ranges = dr === undefined ? null : dr.getIds()
    if (client >= 0) {
      ctx.raClient1 = ctx.raClient0
      ctx.raRanges1 = ctx.raRanges0
      ctx.raClient0 = client
      ctx.raRanges0 = ranges
    }
  }
  return ranges === null ? null : lookupIdMapAttrsInRanges(ranges, clock, len, ATTR_STRADDLE)
}

/**
 * Render a nested `YNode` under a full-state `AttributionsRenderer` render, recursing directly into
 * `toDeltaFullAttributions` for standard `YNode` instances (both unformatted and formatted).
 *
 * @param {YNode<any>} child
 * @param {AbstractRenderer} renderer
 * @param {AttributionsRenderCtx} ctx
 * @return {delta.Delta<any>}
 */
const renderAttrChildNode = (child, renderer, ctx) =>
  child.toDelta === YNode.prototype.toDelta
    ? toDeltaFullAttributions(child, renderer, true, ctx)
    : /** @type {any} */ (child.toDelta({ renderer, deep: true }))

/**
 * Out-of-line full-state map attribute renderer for `toDeltaFullAttributions`.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {AttributionsRenderCtx} ctx
 */
const renderAttrMapFull = (node, d, renderer, deep, ctx) => {
  const custom = ctx.rc !== null
  const hasRa = ctx.hasRa
  const nMap = node._map
  let isSmall = nMap.constructor === SmallYMap && /** @type {SmallYMap} */ (nMap)._k0 !== SMALL_MAP_OVERFLOW
  /** @type {MapIterator<[string, Item]> | null} */
  let mapIter = null
  let si = 0
  for (;;) {
    /** @type {string} */
    let key
    /** @type {Item} */
    let item
    if (isSmall) {
      const sm = /** @type {SmallYMap} */ (nMap)
      if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
        isSmall = false
        mapIter = node._map.entries()
        for (let skip = si; skip > 0; skip--) {
          if (mapIter.next().done) break
        }
        const step = mapIter.next()
        if (step.done) break
        key = step.value[0]
        item = step.value[1]
      } else {
        if (si >= 4) break
        const sk = si === 0 ? sm._k0 : si === 1 ? sm._k1 : si === 2 ? sm._k2 : sm._k3
        if (sk === SMALL_MAP_EMPTY) break
        key = sk
        item = si === 0 ? sm._v0 : si === 1 ? sm._v1 : si === 2 ? sm._v2 : sm._v3
        si++
      }
    } else {
      if (mapIter === null) mapIter = nMap.entries()
      const step = mapIter.next()
      if (step.done) break
      key = step.value[0]
      item = step.value[1]
    }
    for (;;) {
      const itemDeleted = (item.info & 4) !== 0
      let inRC = !itemDeleted
      let straddle = false
      if (custom) {
        const cov = lookupCtxRc(ctx, item._client, item._clock, item.length)
        if (cov === -1) {
          straddle = true
        } else {
          inRC = cov === 1
        }
      }
      /** @type {Array<ContentAttribute<any>> | null} */
      let attrs = null
      if (!straddle && hasRa) {
        const ra = lookupCtxRa(ctx, item._client, item._clock, item.length)
        if (ra === ATTR_STRADDLE) {
          straddle = true
        } else {
          attrs = /** @type {Array<ContentAttribute<any>> | null} */ (ra)
        }
      }
      if (straddle) {
        /** @type {Array<AttributedContent<any>>} */
        const cs = []
        renderer.readContent(cs, item._client, item._clock, itemDeleted, item.content, 1)
        const last = cs.length > 0 ? cs[cs.length - 1] : null
        if (last !== null && last.render && (!last.deleted || last.attrs != null)) {
          let val = getContentLastValue(last.content)
          if (deep && val instanceof YNode) {
            val = renderAttrChildNode(val, renderer, ctx)
          }
          d.setAttr(key, val, createAttributionFromAttributionItems(last.attrs, last.deleted))
        }
        break
      }
      if (!inRC && attrs === null) {
        if (custom) {
          if (item.left === null) break
          item = item.left
          continue
        }
        break
      }
      let val = getContentLastValue(item._content)
      if (deep && val instanceof YNode) {
        val = renderAttrChildNode(val, renderer, ctx)
      }
      d.setAttr(key, val, attrs === null ? undefined : createAttributionFromAttributionItems(attrs, itemDeleted && !inRC))
      break
    }
  }
}

/**
 * Cold fallback for straddling items in `toDeltaFullAttributions`.
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {Item} item
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {AttributionsRenderCtx} ctx
 */
const emitAttrItemFallback = (d, item, renderer, deep, ctx) => {
  const rawC = item._content
  const content = typeof rawC === 'string' ? new ContentString(rawC) : rawC
  /** @type {Array<AttributedContent<any>>} */
  const cs = []
  renderer.readContent(cs, item._client, item._clock, (item.info & 4) !== 0, content, 1)
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]
    const renderContent = c.render && (!c.deleted || c.attrs != null)
    const renderDelete = c.render && c.deleted
    const attribution = renderContent ? createAttributionFromAttributionItems(c.attrs, c.deleted) : undefined
    switch (c.content.constructor) {
      case ContentDeleted:
        if (renderDelete && !c.fresh) {
          d.delete(c.content.getLength())
        }
        break
      case ContentString:
        if (renderContent) {
          d.insert(/** @type {ContentString} */ (c.content).str, undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      case ContentType:
        if (renderContent) {
          const child = /** @type {ContentType} */ (c.content).type
          d.insert([deep ? renderAttrChildNode(child, renderer, ctx) : child], undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      case ContentFormat:
        break
      default:
        if (renderContent) {
          d.insert(c.content.getContent(), undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
    }
  }
}

/**
 * Update `FullAttrFmtState` for a `ContentFormat` marker during a full-state (`itemsToRender === null
 * && !retainInserts`) `AttributionsRenderer` render. Exact semantic equivalent of `processContent`'s
 * `ContentFormat` attribution state machine, without dictionary-mode `delete`, `Object.keys`, or
 * intermediate `Attribution` object allocations.
 *
 * @param {FullAttrFmtState} af
 * @param {string} key
 * @param {any} value
 * @param {Array<ContentAttribute<any>> | null} attrs
 * @param {boolean} effDeleted
 * @param {any} currFormatVal
 * @param {any} newCurrVal
 */
const applyFullAttrFormatState = (af, key, value, attrs, effDeleted, currFormatVal, newCurrVal) => {
  if (attrs !== null && (effDeleted || !af.prevUnattr.has(key))) {
    af.prevUnattr.set(key, effDeleted ? value : currFormatVal)
  }
  const hasPrev = af.prevUnattr.has(key)
  if (attrs === null && !hasPrev) return
  const sameAsPrev = hasPrev && fmtValEquals(af.prevUnattr.get(key), newCurrVal)
  if (attrs === null) {
    if (!sameAsPrev) return
    af.prevUnattr.delete(key)
    if (af.attrFmt.size === 0 || (af.attrFmt.size === 1 && af.attrFmt.has(key))) {
      af.attrFmt.clear()
      af.formatAt = undefined
      af.cachedObj = null
      af.dirty = true
    }
    return
  }
  const atName = effDeleted ? 'deleteAt' : 'insertAt'
  /** @type {any} */
  let attributedAt
  for (let i = 0; i < attrs.length; i++) {
    if (attrs[i].name === atName) attributedAt = attrs[i].val
  }
  if (sameAsPrev) {
    af.attrFmt.delete(key)
    af.prevUnattr.delete(key)
    if (af.attrFmt.size === 0) {
      af.formatAt = undefined
    } else if (attributedAt != null) {
      af.formatAt = attributedAt
    }
    af.cachedObj = null
    af.dirty = true
    return
  }
  const matchName = effDeleted ? 'delete' : 'insert'
  const existing = af.attrFmt.get(key)
  const by = existing !== undefined ? existing.slice() : []
  for (let i = 0; i < attrs.length; i++) {
    if (attrs[i].name === matchName) by.push(attrs[i].val)
  }
  af.attrFmt.set(key, by)
  if (attributedAt != null) af.formatAt = attributedAt
  af.cachedObj = null
  af.dirty = true
}

/**
 * Lazily materialize and install `d.useAttribution(...)` from `FullAttrFmtState` only when an
 * item is actually emitted (avoiding all object allocations when attributed format ranges open
 * and close with no intervening emitted items).
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {FullAttrFmtState | null} af
 * @param {Attribution | null} appliedAttrFmt
 * @return {Attribution | null}
 */
const syncFullAttrFmt = (d, af, appliedAttrFmt) => {
  if (af === null) {
    if (appliedAttrFmt !== null) d.useAttribution(null)
    return null
  }
  let obj = af.cachedObj
  if (af.dirty) {
    af.dirty = false
    if (af.attrFmt.size === 0) {
      obj = null
    } else {
      /** @type {{ [key: string]: Array<any> }} */
      const fmtObj = {}
      for (const [k, v] of af.attrFmt) {
        setOwnProp(fmtObj, k, v)
      }
      obj = af.formatAt !== undefined
        ? /** @type {Attribution} */ ({ format: fmtObj, formatAt: af.formatAt })
        : /** @type {Attribution} */ ({ format: fmtObj })
    }
    af.cachedObj = obj
  }
  if (appliedAttrFmt !== obj) {
    d.useAttribution(obj)
  }
  return obj
}

/**
 * Compact full-state unformatted child renderer for un-subclassed `AttributionsRenderer`.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {AttributionsRenderCtx} ctx
 */
const renderUnformattedFullAttributions = (node, d, renderer, deep, ctx) => {
  const custom = ctx.rc !== null
  const hasRa = ctx.hasRa
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let pendingAttrs = null
  let pendingDeleted = false
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    let inRC = !itemDeleted
    let straddle = false
    if (custom) {
      const cov = lookupCtxRc(ctx, item._client, item._clock, item.length)
      if (cov === -1) {
        straddle = true
      } else {
        inRC = cov === 1
      }
    }
    /** @type {Array<ContentAttribute<any>> | null} */
    let attrs = null
    if (!straddle && hasRa) {
      const ra = lookupCtxRa(ctx, item._client, item._clock, item.length)
      if (ra === ATTR_STRADDLE) {
        straddle = true
      } else {
        attrs = /** @type {Array<ContentAttribute<any>> | null} */ (ra)
      }
    }
    if (straddle) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      emitAttrItemFallback(d, item, renderer, deep, ctx)
      continue
    }
    if (!inRC && attrs === null) {
      continue
    }
    const effDeleted = itemDeleted && !inRC
    const rawContent = item._content
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (pendingStr.length === 0) {
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      } else if (attrs === pendingAttrs && effDeleted === pendingDeleted) {
        pendingStr += rawContent
      } else {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      }
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep ? renderAttrChildNode(child, renderer, ctx) : child
      if (pendingChildren === null) {
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      } else if (attrs === pendingAttrs && effDeleted === pendingDeleted) {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
          pendingChildren = null
        }
      } else {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      }
    } else {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (rawContent.constructor === ContentDeleted) {
        if (effDeleted) {
          d.delete(/** @type {ContentDeleted} */ (rawContent).getLength())
        }
      } else if (rawContent.constructor === ContentString) {
        d.insert(/** @type {ContentString} */ (rawContent).str, undefined, attrs === null ? undefined : createAttributionFromAttributionItems(attrs, effDeleted))
      } else {
        d.insert(rawContent.getContent(), undefined, attrs === null ? undefined : createAttributionFromAttributionItems(attrs, effDeleted))
      }
    }
  }
  if (pendingStr.length > 0) {
    d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
  } else if (pendingChildren !== null) {
    d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
  }
}

/**
 * Materialize (or return cached) format object for `renderFormattedFullAttributions`.
 *
 * @param {number} fmtCount
 * @param {string} fmtK0
 * @param {any} fmtV0
 * @param {Map<string, any> | null} fmtMap
 * @param {delta.Formats | null} cachedFmtObj
 * @return {delta.Formats | null}
 */
const resolveFullAttrFmtObj = (fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj) => {
  if (fmtCount === 0) return null
  if (cachedFmtObj !== null) return cachedFmtObj
  if (fmtMap !== null) return materializeFormatObj(fmtMap)
  /** @type {delta.Formats} */
  const obj = {}
  setOwnProp(obj, fmtK0, fmtV0)
  return obj
}

/**
 * Compact full-state formatted child renderer for un-subclassed `AttributionsRenderer`.
 * Uses zero-dictionary-mode 0/1-key inline format tracking (promoting to a pooled `Map` at
 * `>= 2` simultaneous keys) and a pooled lazy `FullAttrFmtState` so V8 TurboFan compiles the loop
 * cleanly with minimal GC pressure across 45k-node trees.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {AttributionsRenderCtx} ctx
 */
const renderFormattedFullAttributions = (node, d, renderer, deep, ctx) => {
  const custom = ctx.rc !== null
  const hasRa = ctx.hasRa
  /** @type {Map<string, any> | null} */
  let fmtMap = null
  let fmtCount = 0
  let fmtK0 = ''
  /** @type {any} */
  let fmtV0 = null
  /** @type {delta.Formats | null} */
  let cachedFmtObj = null
  /** @type {delta.Formats | null} */
  let appliedFmt = null
  /** @type {FullAttrFmtState | null} */
  let af = null
  /** @type {Attribution | null} */
  let appliedAttrFmt = null
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let pendingAttrs = null
  let pendingDeleted = false
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    let inRC = !itemDeleted
    let straddle = false
    if (custom) {
      const cov = lookupCtxRc(ctx, item._client, item._clock, item.length)
      if (cov === -1) { straddle = true } else { inRC = cov === 1 }
    }
    /** @type {Array<ContentAttribute<any>> | null} */
    let attrs = null
    if (!straddle && hasRa) {
      const ra = lookupCtxRa(ctx, item._client, item._clock, item.length)
      if (ra === ATTR_STRADDLE) { straddle = true } else { attrs = /** @type {Array<ContentAttribute<any>> | null} */ (ra) }
    }
    const rawContent = item._content
    if (straddle) {
      cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
      if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
      appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      emitAttrItemFallback(d, item, renderer, deep, ctx)
      continue
    }
    if (!inRC && attrs === null) {
      if (!custom && af !== null && typeof rawContent !== 'string' && rawContent.constructor === ContentFormat) {
        const cf = /** @type {ContentFormat} */ (rawContent)
        const key = cf.key
        if (af.prevUnattr.has(key)) {
          if (pendingStr.length > 0 || pendingChildren !== null) {
            cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
            if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
            appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
            const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
            if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
          }
          const curVal = fmtMap !== null ? (fmtMap.has(key) ? fmtMap.get(key) : null) : (fmtCount === 1 && key === fmtK0 ? fmtV0 : null)
          applyFullAttrFormatState(af, key, cf.value, null, true, curVal, curVal)
        }
      }
      continue
    }
    const effDeleted = itemDeleted && !inRC
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (pendingStr.length === 0) {
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      } else if (attrs === pendingAttrs && effDeleted === pendingDeleted) {
        pendingStr += rawContent
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      }
    } else if (rawContent.constructor === ContentFormat) {
      const cf = /** @type {ContentFormat} */ (rawContent)
      const key = cf.key
      const value = cf.value
      const prevVal = fmtMap !== null ? (fmtMap.has(key) ? fmtMap.get(key) : null) : (fmtCount === 1 && key === fmtK0 ? fmtV0 : null)
      const newVal = effDeleted ? prevVal : (value == null ? null : value)
      const fmtChanged = !effDeleted && (value == null ? prevVal !== null : prevVal !== value)
      if (!fmtChanged && attrs === null && (af === null || !af.prevUnattr.has(key))) {
        continue
      }
      if (pendingStr.length > 0 || pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
        if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
      }
      if (fmtChanged) {
        if (fmtMap !== null) {
          if (value == null) { fmtMap.delete(key) } else { fmtMap.set(key, value) }
          fmtCount = fmtMap.size
        } else if (value == null) {
          fmtCount = 0; fmtK0 = ''; fmtV0 = null
        } else if (fmtCount === 0) {
          fmtK0 = key; fmtV0 = value; fmtCount = 1
        } else if (key === fmtK0) {
          fmtV0 = value
        } else {
          fmtMap = ctx.mapPool.length > 0 ? /** @type {Map<string, any>} */ (ctx.mapPool.pop()) : new Map()
          fmtMap.set(fmtK0, fmtV0)
          fmtMap.set(key, value)
          fmtCount = 2
        }
        cachedFmtObj = null
      }
      if (attrs !== null || (af !== null && af.prevUnattr.has(key))) {
        if (af === null) {
          af = ctx.afPool.length > 0 ? /** @type {FullAttrFmtState} */ (ctx.afPool.pop()) : new FullAttrFmtState()
        }
        applyFullAttrFormatState(af, key, value, attrs, effDeleted, prevVal, newVal)
      }
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep ? renderAttrChildNode(child, renderer, ctx) : child
      if (pendingChildren === null) {
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      } else if (attrs === pendingAttrs && effDeleted === pendingDeleted) {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
          if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
          appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
          d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
          pendingChildren = null
        }
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = effDeleted
      }
    } else {
      if (pendingStr.length > 0 || pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
        if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
      }
      if (rawContent.constructor === ContentDeleted) {
        if (effDeleted) {
          d.delete(/** @type {ContentDeleted} */ (rawContent).getLength())
        }
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const itemAttr = attrs === null ? undefined : createAttributionFromAttributionItems(attrs, effDeleted)
        if (rawContent.constructor === ContentString) {
          d.insert(/** @type {ContentString} */ (rawContent).str, undefined, itemAttr)
        } else {
          d.insert(rawContent.getContent(), undefined, itemAttr)
        }
      }
    }
  }
  if (pendingStr.length > 0 || pendingChildren !== null) {
    cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
    if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
    appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
    const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
    if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr) } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr) }
  }
  if (fmtMap !== null) {
    fmtMap.clear()
    ctx.mapPool.push(fmtMap)
  }
  if (af !== null) {
    af.reset()
    ctx.afPool.push(af)
  }
}

/**
 * Direct full-state (`itemsToRender === null && !retainInserts && !retainDeletes &&
 * _prevStore === null && modified === null`) `toDelta` fast path for un-subclassed
 * `AttributionsRenderer` (`renderer._isPlainAttributions === true`), covering both unformatted and
 * formatted nodes and reusing `AttributionsRenderCtx` across recursive child renders.
 *
 * @param {YNode<any>} node
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {AttributionsRenderCtx} ctx
 * @return {delta.Delta<any>}
 */
const toDeltaFullAttributions = (node, renderer, deep, ctx) => {
  /** @type {delta.DeltaBuilderAny} */
  const d = /** @type {any} */ (delta.create(node.name))
  if (node._map.size > 0) {
    renderAttrMapFull(node, d, renderer, deep, ctx)
  }
  if (node._start !== null) {
    if ((node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
      renderUnformattedFullAttributions(node, d, renderer, deep, ctx)
    } else {
      renderFormattedFullAttributions(node, d, renderer, deep, ctx)
    }
  }
  return /** @type {any} */ (d.done(false))
}

/**
 * Reusable single-client fast-reject + 2-entry MRU lookup cache and recursion-safe object pools
 * for full-state un-subclassed `DiffRenderer` renders, threaded across recursive
 * `toDeltaFullDiff` calls.
 */
class DiffRenderCtx {
  /**
   * @param {AbstractRenderer} renderer
   */
  constructor (renderer) {
    const r = /** @type {import('./utils/Renderer.js').DiffRenderer} */ (renderer)
    /** @type {import('./utils/ids.js').IdMap<any>} */
    this.inserts = r.inserts
    /** @type {import('./utils/ids.js').IdMap<any>} */
    this.deletes = r.deletes
    const insClients = r.inserts.clients
    const delClients = r.deletes.clients
    this.hasIns = insClients.size > 0
    this.hasDel = delClients.size > 0
    this.insSingleClient = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.insSingleRanges = null
    if (insClients.size === 1) {
      for (const [c, dr] of insClients) {
        if (c >= 0) {
          const ids = dr.getIds()
          if (ids.length === 0) {
            this.hasIns = false
          } else {
            this.insSingleClient = c
            this.insSingleRanges = ids
          }
        }
      }
    }
    this.delSingleClient = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.delSingleRanges = null
    if (delClients.size === 1) {
      for (const [c, dr] of delClients) {
        if (c >= 0) {
          const ids = dr.getIds()
          if (ids.length === 0) {
            this.hasDel = false
          } else {
            this.delSingleClient = c
            this.delSingleRanges = ids
          }
        }
      }
    }
    this.insClient0 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.insRanges0 = null
    this.insClient1 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.insRanges1 = null
    this.delClient0 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.delRanges0 = null
    this.delClient1 = -1
    /** @type {Array<import('./utils/ids.js').AttrRange<any>> | null} */
    this.delRanges1 = null
    /** @type {Array<Map<string, any>>} */
    this.mapPool = []
    /** @type {Array<FullAttrFmtState>} */
    this.afPool = []
  }
}

/**
 * @param {DiffRenderCtx} ctx
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {Array<ContentAttribute<any>> | null | typeof ATTR_STRADDLE}
 */
const lookupCtxDiffIns = (ctx, client, clock, len) => {
  if (ctx.insSingleClient >= 0) {
    return client === ctx.insSingleClient
      ? lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (ctx.insSingleRanges), clock, len, ATTR_STRADDLE)
      : null
  }
  let ranges
  if (client >= 0 && client === ctx.insClient0) {
    ranges = ctx.insRanges0
  } else if (client >= 0 && client === ctx.insClient1) {
    ranges = ctx.insRanges1
    ctx.insClient1 = ctx.insClient0
    ctx.insRanges1 = ctx.insRanges0
    ctx.insClient0 = client
    ctx.insRanges0 = ranges
  } else {
    const dr = ctx.inserts.clients.get(client)
    ranges = dr === undefined ? null : dr.getIds()
    if (client >= 0) {
      ctx.insClient1 = ctx.insClient0
      ctx.insRanges1 = ctx.insRanges0
      ctx.insClient0 = client
      ctx.insRanges0 = ranges
    }
  }
  return ranges === null ? null : lookupIdMapAttrsInRanges(ranges, clock, len, ATTR_STRADDLE)
}

/**
 * @param {DiffRenderCtx} ctx
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 * @return {Array<ContentAttribute<any>> | null | typeof ATTR_STRADDLE}
 */
const lookupCtxDiffDel = (ctx, client, clock, len) => {
  if (ctx.delSingleClient >= 0) {
    return client === ctx.delSingleClient
      ? lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (ctx.delSingleRanges), clock, len, ATTR_STRADDLE)
      : null
  }
  let ranges
  if (client >= 0 && client === ctx.delClient0) {
    ranges = ctx.delRanges0
  } else if (client >= 0 && client === ctx.delClient1) {
    ranges = ctx.delRanges1
    ctx.delClient1 = ctx.delClient0
    ctx.delRanges1 = ctx.delRanges0
    ctx.delClient0 = client
    ctx.delRanges0 = ranges
  } else {
    const dr = ctx.deletes.clients.get(client)
    ranges = dr === undefined ? null : dr.getIds()
    if (client >= 0) {
      ctx.delClient1 = ctx.delClient0
      ctx.delRanges1 = ctx.delRanges0
      ctx.delClient0 = client
      ctx.delRanges0 = ranges
    }
  }
  return ranges === null ? null : lookupIdMapAttrsInRanges(ranges, clock, len, ATTR_STRADDLE)
}

/**
 * Render a nested `YNode` under a full-state `DiffRenderer` render, recursing directly into
 * `toDeltaFullDiff` for standard `YNode` instances (both unformatted and formatted).
 *
 * @param {YNode<any>} child
 * @param {AbstractRenderer} renderer
 * @param {DiffRenderCtx} ctx
 * @return {delta.Delta<any>}
 */
const renderDiffChildNode = (child, renderer, ctx) =>
  child.toDelta === YNode.prototype.toDelta
    ? toDeltaFullDiff(child, renderer, true, ctx)
    : /** @type {any} */ (child.toDelta({ renderer, deep: true }))

/**
 * Out-of-line full-state map attribute renderer for `toDeltaFullDiff`.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 */
const renderDiffMapFull = (node, d, renderer, deep, ctx) => {
  const hasIns = ctx.hasIns
  const hasDel = ctx.hasDel
  const nMap = node._map
  let isSmall = nMap.constructor === SmallYMap && /** @type {SmallYMap} */ (nMap)._k0 !== SMALL_MAP_OVERFLOW
  /** @type {MapIterator<[string, Item]> | null} */
  let mapIter = null
  let si = 0
  for (;;) {
    /** @type {string} */
    let key
    /** @type {Item} */
    let item
    if (isSmall) {
      const sm = /** @type {SmallYMap} */ (nMap)
      if (node._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
        isSmall = false
        mapIter = node._map.entries()
        for (let skip = si; skip > 0; skip--) {
          if (mapIter.next().done) break
        }
        const step = mapIter.next()
        if (step.done) break
        key = step.value[0]
        item = step.value[1]
      } else {
        if (si >= 4) break
        const sk = si === 0 ? sm._k0 : si === 1 ? sm._k1 : si === 2 ? sm._k2 : sm._k3
        if (sk === SMALL_MAP_EMPTY) break
        key = sk
        item = si === 0 ? sm._v0 : si === 1 ? sm._v1 : si === 2 ? sm._v2 : sm._v3
        si++
      }
    } else {
      if (mapIter === null) mapIter = nMap.entries()
      const step = mapIter.next()
      if (step.done) break
      key = step.value[0]
      item = step.value[1]
    }
    const itemDeleted = (item.info & 4) !== 0
    if (!itemDeleted) {
      const attrs = hasIns ? lookupCtxDiffIns(ctx, item._client, item._clock, item.length) : null
      if (attrs === ATTR_STRADDLE) {
        /** @type {Array<AttributedContent<any>>} */
        const cs = []
        renderer.readContent(cs, item._client, item._clock, false, item.content, 1)
        const last = cs.length > 0 ? cs[cs.length - 1] : null
        if (last !== null && last.render && (!last.deleted || last.attrs != null)) {
          let val = getContentLastValue(last.content)
          if (deep && val instanceof YNode) {
            val = renderDiffChildNode(val, renderer, ctx)
          }
          d.setAttr(key, val, createAttributionFromAttributionItems(last.attrs, last.deleted))
        }
      } else {
        let val = getContentLastValue(item._content)
        if (deep && val instanceof YNode) {
          val = renderDiffChildNode(val, renderer, ctx)
        }
        d.setAttr(key, val, attrs === null ? undefined : createAttributionFromAttributionItems(/** @type {Array<ContentAttribute<any>>} */ (attrs), false))
      }
    } else if (hasDel) {
      const attrs = lookupCtxDiffDel(ctx, item._client, item._clock, item.length)
      if (attrs === null) continue
      if (attrs === ATTR_STRADDLE || (typeof item._content !== 'string' && item._content.constructor === ContentDeleted)) {
        /** @type {Array<AttributedContent<any>>} */
        const cs = []
        renderer.readContent(cs, item._client, item._clock, true, item.content, 1)
        const last = cs.length > 0 ? cs[cs.length - 1] : null
        if (last !== null && last.render && (!last.deleted || last.attrs != null)) {
          let val = getContentLastValue(last.content)
          if (deep && val instanceof YNode) {
            val = renderDiffChildNode(val, renderer, ctx)
          }
          d.setAttr(key, val, createAttributionFromAttributionItems(last.attrs, last.deleted))
        }
      } else {
        let val = getContentLastValue(item._content)
        if (deep && val instanceof YNode) {
          val = renderDiffChildNode(val, renderer, ctx)
        }
        d.setAttr(key, val, createAttributionFromAttributionItems(/** @type {Array<ContentAttribute<any>>} */ (attrs), true))
      }
    }
  }
}

/**
 * Cold fallback for straddling items and GC'd `ContentDeleted` rehydration in
 * `renderUnformattedFullDiff`. Returns `false` if rehydration surfaces a `ContentFormat` marker on
 * an unflagged node so `toDeltaFullDiff` cleanly re-renders the node with format tracking.
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {Item} item
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 * @return {boolean}
 */
const emitDiffUnformattedFallback = (d, item, renderer, deep, ctx) => {
  const rawC = item._content
  const content = typeof rawC === 'string' ? new ContentString(rawC) : rawC
  /** @type {Array<AttributedContent<any>>} */
  const cs = []
  renderer.readContent(cs, item._client, item._clock, (item.info & 4) !== 0, content, 1)
  for (let i = 0; i < cs.length; i++) {
    if (cs[i].content.constructor === ContentFormat) {
      return false
    }
  }
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]
    const renderContent = c.render && (!c.deleted || c.attrs != null)
    const renderDelete = c.render && c.deleted
    const attribution = renderContent ? createAttributionFromAttributionItems(c.attrs, c.deleted) : undefined
    switch (c.content.constructor) {
      case ContentDeleted:
        if (renderDelete && !c.fresh) {
          d.delete(c.content.getLength())
        }
        break
      case ContentString:
        if (renderContent) {
          d.insert(/** @type {ContentString} */ (c.content).str, undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      case ContentType:
        if (renderContent) {
          const child = /** @type {ContentType} */ (c.content).type
          d.insert([deep ? renderDiffChildNode(child, renderer, ctx) : child], undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      default:
        if (renderContent) {
          d.insert(c.content.getContent(), undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
    }
  }
  return true
}

/**
 * Cold fallback for straddling items and GC'd `ContentDeleted` rehydration in
 * `renderFormattedFullDiff`. Re-entrancy safe across recursive `renderDiffChildNode` calls and
 * supports rehydrated deleted `ContentFormat` markers updating `FullAttrFmtState`.
 *
 * @param {delta.DeltaBuilderAny} d
 * @param {Item} item
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 * @param {number} fmtCount
 * @param {string} fmtK0
 * @param {any} fmtV0
 * @param {Map<string, any> | null} fmtMap
 * @param {delta.Formats | null} resolvedFmt
 * @param {delta.Formats | null} appliedFmt
 * @param {FullAttrFmtState | null} af
 * @param {Attribution | null} appliedAttrFmt
 * @return {{ af: FullAttrFmtState | null, appliedAttrFmt: Attribution | null, appliedFmt: delta.Formats | null }}
 */
const emitDiffFormattedFallback = (d, item, renderer, deep, ctx, fmtCount, fmtK0, fmtV0, fmtMap, resolvedFmt, appliedFmt, af, appliedAttrFmt) => {
  const rawC = item._content
  const content = typeof rawC === 'string' ? new ContentString(rawC) : rawC
  /** @type {Array<AttributedContent<any>>} */
  const cs = []
  renderer.readContent(cs, item._client, item._clock, (item.info & 4) !== 0, content, 1)
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]
    if (c.content.constructor === ContentFormat) {
      // Only rehydrated `ContentDeleted` pieces can produce `ContentFormat` in this fallback
      // (`ContentFormat` has length 1 and can never straddle), so `c.deleted === true` and
      // `currentFormats` is unchanged; only `FullAttrFmtState` updates.
      const cf = /** @type {ContentFormat} */ (c.content)
      const key = cf.key
      if (c.attrs !== null || (af !== null && af.prevUnattr.has(key))) {
        if (af === null) {
          af = ctx.afPool.length > 0 ? /** @type {FullAttrFmtState} */ (ctx.afPool.pop()) : new FullAttrFmtState()
        }
        const curVal = fmtMap !== null ? (fmtMap.has(key) ? fmtMap.get(key) : null) : (fmtCount === 1 && key === fmtK0 ? fmtV0 : null)
        applyFullAttrFormatState(af, key, cf.value, c.attrs, c.deleted, curVal, curVal)
      }
      continue
    }
    const renderContent = c.render && (!c.deleted || c.attrs != null)
    const renderDelete = c.render && c.deleted
    const attribution = renderContent ? createAttributionFromAttributionItems(c.attrs, c.deleted) : undefined
    if (renderContent) {
      if (appliedFmt !== resolvedFmt) {
        d.useFormats(resolvedFmt)
        appliedFmt = resolvedFmt
      }
      appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
    }
    switch (c.content.constructor) {
      case ContentDeleted:
        if (renderDelete && !c.fresh) {
          d.delete(c.content.getLength())
        }
        break
      case ContentString:
        if (renderContent) {
          d.insert(/** @type {ContentString} */ (c.content).str, undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      case ContentType:
        if (renderContent) {
          const child = /** @type {ContentType} */ (c.content).type
          d.insert([deep ? renderDiffChildNode(child, renderer, ctx) : child], undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
      default:
        if (renderContent) {
          d.insert(c.content.getContent(), undefined, attribution)
        } else if (renderDelete) {
          d.delete(c.content.getLength())
        }
        break
    }
  }
  return { af, appliedAttrFmt, appliedFmt }
}

/**
 * Compact full-state unformatted child renderer for un-subclassed `DiffRenderer`.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 * @return {boolean} `false` only if a GC'd `ContentDeleted` rehydrated a `ContentFormat` marker
 */
const renderUnformattedFullDiff = (node, d, renderer, deep, ctx) => {
  const hasIns = ctx.hasIns
  const insSingleC = ctx.insSingleClient
  const insSingleR = ctx.insSingleRanges
  const hasDel = ctx.hasDel
  const delSingleC = ctx.delSingleClient
  const delSingleR = ctx.delSingleRanges
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let pendingAttrs = null
  let pendingDeleted = false
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    if (itemDeleted && !hasDel) continue
    /** @type {Array<ContentAttribute<any>> | null | typeof ATTR_STRADDLE} */
    let rawAttrs = null
    if (!itemDeleted) {
      if (hasIns) {
        if (insSingleC >= 0) {
          if (item._client === insSingleC) {
            rawAttrs = lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (insSingleR), item._clock, item.length, ATTR_STRADDLE)
          }
        } else {
          rawAttrs = lookupCtxDiffIns(ctx, item._client, item._clock, item.length)
        }
      }
    } else if (delSingleC >= 0) {
      if (item._client === delSingleC) {
        rawAttrs = lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (delSingleR), item._clock, item.length, ATTR_STRADDLE)
      }
    } else {
      rawAttrs = lookupCtxDiffDel(ctx, item._client, item._clock, item.length)
    }
    if (itemDeleted && rawAttrs === null) continue
    const rawContent = item._content
    if (rawAttrs === ATTR_STRADDLE || (itemDeleted && typeof rawContent !== 'string' && rawContent.constructor === ContentDeleted)) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (!emitDiffUnformattedFallback(d, item, renderer, deep, ctx)) {
        return false
      }
      continue
    }
    const attrs = /** @type {Array<ContentAttribute<any>> | null} */ (rawAttrs)
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (pendingStr.length === 0) {
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      } else if (attrs === pendingAttrs && itemDeleted === pendingDeleted) {
        pendingStr += rawContent
      } else {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      }
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep ? renderDiffChildNode(child, renderer, ctx) : child
      if (pendingChildren === null) {
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      } else if (attrs === pendingAttrs && itemDeleted === pendingDeleted) {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
          pendingChildren = null
        }
      } else {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      }
    } else {
      if (pendingStr.length > 0) {
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      } else if (pendingChildren !== null) {
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (rawContent.constructor === ContentDeleted) {
        // live ContentDeleted renders nothing
      } else if (rawContent.constructor === ContentString) {
        d.insert(/** @type {ContentString} */ (rawContent).str, undefined, attrs === null ? undefined : createAttributionFromAttributionItems(attrs, itemDeleted))
      } else {
        d.insert(rawContent.getContent(), undefined, attrs === null ? undefined : createAttributionFromAttributionItems(attrs, itemDeleted))
      }
    }
  }
  if (pendingStr.length > 0) {
    d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
  } else if (pendingChildren !== null) {
    d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
  }
  return true
}

/**
 * Compact full-state formatted child renderer for un-subclassed `DiffRenderer`.
 * Uses zero-dictionary-mode 0/1-key inline format tracking, pooled `Map`/`FullAttrFmtState`,
 * single-client fast-reject on `inserts`/`deletes`, and direct `DiffRenderer#readContent` fallback
 * only on attribution straddles or attributed `ContentDeleted` rehydration.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 */
const renderFormattedFullDiff = (node, d, renderer, deep, ctx) => {
  const hasIns = ctx.hasIns
  const insSingleC = ctx.insSingleClient
  const insSingleR = ctx.insSingleRanges
  const hasDel = ctx.hasDel
  const delSingleC = ctx.delSingleClient
  const delSingleR = ctx.delSingleRanges
  /** @type {Map<string, any> | null} */
  let fmtMap = null
  let fmtCount = 0
  let fmtK0 = ''
  /** @type {any} */
  let fmtV0 = null
  /** @type {delta.Formats | null} */
  let cachedFmtObj = null
  /** @type {delta.Formats | null} */
  let appliedFmt = null
  /** @type {FullAttrFmtState | null} */
  let af = null
  /** @type {Attribution | null} */
  let appliedAttrFmt = null
  let pendingStr = ''
  /** @type {Array<any> | null} */
  let pendingChildren = null
  /** @type {Array<ContentAttribute<any>> | null} */
  let pendingAttrs = null
  let pendingDeleted = false
  for (let item = /** @type {Item | null} */ (node._start); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    /** @type {Array<ContentAttribute<any>> | null | typeof ATTR_STRADDLE} */
    let rawAttrs = null
    if (!itemDeleted) {
      if (hasIns) {
        if (insSingleC >= 0) {
          if (item._client === insSingleC) {
            rawAttrs = lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (insSingleR), item._clock, item.length, ATTR_STRADDLE)
          }
        } else {
          rawAttrs = lookupCtxDiffIns(ctx, item._client, item._clock, item.length)
        }
      }
    } else if (hasDel) {
      if (delSingleC >= 0) {
        if (item._client === delSingleC) {
          rawAttrs = lookupIdMapAttrsInRanges(/** @type {Array<import('./utils/ids.js').AttrRange<any>>} */ (delSingleR), item._clock, item.length, ATTR_STRADDLE)
        }
      } else {
        rawAttrs = lookupCtxDiffDel(ctx, item._client, item._clock, item.length)
      }
    }
    const rawContent = item._content
    if (itemDeleted && rawAttrs === null) {
      if (af !== null && typeof rawContent !== 'string' && rawContent.constructor === ContentFormat) {
        const cf = /** @type {ContentFormat} */ (rawContent)
        const key = cf.key
        if (af.prevUnattr.has(key)) {
          if (pendingStr.length > 0 || pendingChildren !== null) {
            cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
            if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
            appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
            const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
            if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
          }
          const curVal = fmtMap !== null ? (fmtMap.has(key) ? fmtMap.get(key) : null) : (fmtCount === 1 && key === fmtK0 ? fmtV0 : null)
          applyFullAttrFormatState(af, key, cf.value, null, true, curVal, curVal)
        }
      }
      continue
    }
    if (rawAttrs === ATTR_STRADDLE || (itemDeleted && typeof rawContent !== 'string' && rawContent.constructor === ContentDeleted)) {
      cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
      if (pendingStr.length > 0 || pendingChildren !== null) {
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
        if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
      }
      const fb = emitDiffFormattedFallback(d, item, renderer, deep, ctx, fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj, appliedFmt, af, appliedAttrFmt)
      af = fb.af
      appliedAttrFmt = fb.appliedAttrFmt
      appliedFmt = fb.appliedFmt
      continue
    }
    const attrs = /** @type {Array<ContentAttribute<any>> | null} */ (rawAttrs)
    if (typeof rawContent === 'string') {
      if (pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = null
      }
      if (pendingStr.length === 0) {
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      } else if (attrs === pendingAttrs && itemDeleted === pendingDeleted) {
        pendingStr += rawContent
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = rawContent
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      }
    } else if (rawContent.constructor === ContentFormat) {
      const cf = /** @type {ContentFormat} */ (rawContent)
      const key = cf.key
      const value = cf.value
      const prevVal = fmtMap !== null ? (fmtMap.has(key) ? fmtMap.get(key) : null) : (fmtCount === 1 && key === fmtK0 ? fmtV0 : null)
      const newVal = itemDeleted ? prevVal : (value == null ? null : value)
      const fmtChanged = !itemDeleted && (value == null ? prevVal !== null : prevVal !== value)
      if (!fmtChanged && attrs === null && (af === null || !af.prevUnattr.has(key))) {
        continue
      }
      if (pendingStr.length > 0 || pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
        if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
      }
      if (fmtChanged) {
        if (fmtMap !== null) {
          if (value == null) { fmtMap.delete(key) } else { fmtMap.set(key, value) }
          fmtCount = fmtMap.size
        } else if (value == null) {
          fmtCount = 0; fmtK0 = ''; fmtV0 = null
        } else if (fmtCount === 0) {
          fmtK0 = key; fmtV0 = value; fmtCount = 1
        } else if (key === fmtK0) {
          fmtV0 = value
        } else {
          fmtMap = ctx.mapPool.length > 0 ? /** @type {Map<string, any>} */ (ctx.mapPool.pop()) : new Map()
          fmtMap.set(fmtK0, fmtV0)
          fmtMap.set(key, value)
          fmtCount = 2
        }
        cachedFmtObj = null
      }
      if (attrs !== null || (af !== null && af.prevUnattr.has(key))) {
        if (af === null) {
          af = ctx.afPool.length > 0 ? /** @type {FullAttrFmtState} */ (ctx.afPool.pop()) : new FullAttrFmtState()
        }
        applyFullAttrFormatState(af, key, value, attrs, itemDeleted, prevVal, newVal)
      }
    } else if (rawContent.constructor === ContentType) {
      if (pendingStr.length > 0) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingStr, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingStr = ''
      }
      const child = /** @type {ContentType} */ (rawContent).type
      const val = deep ? renderDiffChildNode(child, renderer, ctx) : child
      if (pendingChildren === null) {
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      } else if (attrs === pendingAttrs && itemDeleted === pendingDeleted) {
        pendingChildren.push(val)
        if (pendingChildren.length >= 4096) {
          cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
          if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
          appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
          d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
          pendingChildren = null
        }
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        d.insert(pendingChildren, undefined, pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted))
        pendingChildren = [val]
        pendingAttrs = attrs
        pendingDeleted = itemDeleted
      }
    } else {
      if (pendingStr.length > 0 || pendingChildren !== null) {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
        if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr); pendingStr = '' } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr); pendingChildren = null }
      }
      if (rawContent.constructor === ContentDeleted) {
        // live ContentDeleted renders nothing
      } else {
        cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
        if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
        appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
        const itemAttr = attrs === null ? undefined : createAttributionFromAttributionItems(attrs, itemDeleted)
        if (rawContent.constructor === ContentString) {
          d.insert(/** @type {ContentString} */ (rawContent).str, undefined, itemAttr)
        } else {
          d.insert(rawContent.getContent(), undefined, itemAttr)
        }
      }
    }
  }
  if (pendingStr.length > 0 || pendingChildren !== null) {
    cachedFmtObj = resolveFullAttrFmtObj(fmtCount, fmtK0, fmtV0, fmtMap, cachedFmtObj)
    if (appliedFmt !== cachedFmtObj) { d.useFormats(cachedFmtObj); appliedFmt = cachedFmtObj }
    appliedAttrFmt = syncFullAttrFmt(d, af, appliedAttrFmt)
    const pAttr = pendingAttrs === null ? undefined : createAttributionFromAttributionItems(pendingAttrs, pendingDeleted)
    if (pendingStr.length > 0) { d.insert(pendingStr, undefined, pAttr) } else { d.insert(/** @type {Array<any>} */ (pendingChildren), undefined, pAttr) }
  }
  if (fmtMap !== null) {
    fmtMap.clear()
    ctx.mapPool.push(fmtMap)
  }
  if (af !== null) {
    af.reset()
    ctx.afPool.push(af)
  }
}

/**
 * Direct full-state (`itemsToRender === null && !retainInserts && !retainDeletes &&
 * _prevStore === null && modified === null`) `toDelta` fast path for un-subclassed
 * `DiffRenderer` (`renderer._isPlainDiff === true`), covering both unformatted and formatted
 * nodes and reusing `DiffRenderCtx` across recursive child renders.
 *
 * @param {YNode<any>} node
 * @param {AbstractRenderer} renderer
 * @param {boolean} deep
 * @param {DiffRenderCtx} ctx
 * @return {delta.Delta<any>}
 */
const toDeltaFullDiff = (node, renderer, deep, ctx) => {
  /** @type {delta.DeltaBuilderAny} */
  const d = /** @type {any} */ (delta.create(node.name))
  if (node._map.size > 0) {
    renderDiffMapFull(node, d, renderer, deep, ctx)
  }
  if (node._start !== null) {
    if ((node._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
      if (!renderUnformattedFullDiff(node, d, renderer, deep, ctx)) {
        /** @type {delta.DeltaBuilderAny} */
        const d2 = /** @type {any} */ (delta.create(node.name))
        if (node._map.size > 0) {
          renderDiffMapFull(node, d2, renderer, deep, ctx)
        }
        renderFormattedFullDiff(node, d2, renderer, deep, ctx)
        return /** @type {any} */ (d2.done(false))
      }
    } else {
      renderFormattedFullDiff(node, d, renderer, deep, ctx)
    }
  }
  return /** @type {any} */ (d.done(false))
}

/**
 * Compact change-scoped formatted child renderer for `YNode.prototype.toDelta` when
 * `renderer === null && !retainInserts && _prevStore === null && itemsToRender !== null`.
 * Cold branches (`cov === 2`, rendered `ContentFormat`, non-text items) are kept out-of-line
 * so the hot loop stays small and optimizes cleanly in V8 Maglev/TurboFan.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {Object} opts
 * @param {any} optsAll
 * @param {IdSet} itemsToRender
 * @param {boolean} splitRender
 * @param {IdSet | null} liveSet
 * @param {IdSet | null} delSet
 * @param {boolean} deep
 * @param {Map<YNode, Set<string | null>> | null} modified
 * @param {Set<YNode<any>> | null} modifiedParents
 */
const renderFormattedPlainChange = (node, d, opts, optsAll, itemsToRender, splitRender, liveSet, delSet, deep, modified, modifiedParents) => {
  const effLiveSet = splitRender ? liveSet : itemsToRender
  const effDelSet = splitRender ? delSet : itemsToRender
  extractIdSetMeta(effLiveSet)
  let hasLive = !_ismEmpty
  const liveMulti = _ismMulti
  const liveMinC = _ismMinClient
  const liveMaxC = _ismMaxClient
  let liveCovC = liveMulti ? -1 : liveMinC
  let liveCovR = _ismSingleRanges
  let liveCovMin = _ismSingleMin
  let liveCovMax = _ismSingleMax
  let liveCovSingle = _ismSingleOnly
  const liveTotal = _ismTotalIds
  _ismSingleRanges = null
  let hasDel = hasLive
  let delMulti = liveMulti
  let delMinC = liveMinC
  let delMaxC = liveMaxC
  let delCovC = liveCovC
  let delCovR = liveCovR
  let delCovMin = liveCovMin
  let delCovMax = liveCovMax
  let delCovSingle = liveCovSingle
  let remainingRenderIds = liveTotal
  if (splitRender) {
    extractIdSetMeta(effDelSet)
    hasDel = !_ismEmpty
    delMulti = _ismMulti
    delMinC = _ismMinClient
    delMaxC = _ismMaxClient
    delCovC = delMulti ? -1 : delMinC
    delCovR = _ismSingleRanges
    delCovMin = _ismSingleMin
    delCovMax = _ismSingleMax
    delCovSingle = _ismSingleOnly
    remainingRenderIds += _ismTotalIds
    _ismSingleRanges = null
  }
  const singleClient = remainingRenderIds === 0
    ? -2
    : (itemsToRender.clients.size === 1 ? (hasLive && !liveMulti ? liveMinC : (hasDel && !delMulti ? delMinC : -1)) : -1)
  const singleRanges = singleClient >= 0
    ? (hasLive && !liveMulti && (!hasDel || !splitRender) ? liveCovR : (hasDel && !delMulti && !hasLive ? delCovR : null))
    : null
  const singleMin = singleRanges !== null ? singleRanges[0].clock : 0
  const singleMax = singleRanges !== null ? singleRanges[singleRanges.length - 1].clock + singleRanges[singleRanges.length - 1].len : 0
  const fastSingleClient = singleRanges !== null ? singleClient : (remainingRenderIds === 0 ? -2 : -1)
  let remainingModifiedChildren = collectModifiedChildren(node, modified, itemsToRender, fastSingleClient, singleRanges, singleMin, singleMax, singleMin, singleMax, modifiedParents)
  if (remainingRenderIds === 0 && remainingModifiedChildren === 0) {
    _cmcItems.length = 0
    return
  }
  let startItem = node._start
  if (startItem === null) {
    _cmcItems.length = 0
    return
  }
  /** @type {Map<string, any>} */
  const fmtMap = new Map()
  /** @type {delta.Formats | null} */
  let cachedFmtObj = null
  /** @type {delta.Formats | null} */
  let appliedFmt = null
  let pendingRetain = 0
  let earlyReturn = false
  try {
    if (findChangeRenderStart(node, itemsToRender, fastSingleClient, singleRanges, _cmcItems, remainingModifiedChildren)) {
      const localIds = _crsLocalIds
      const sm = _crsMarker
      _crsMarker = null
      if (localIds === 0 && remainingModifiedChildren === 0) {
        earlyReturn = true
      } else {
        remainingRenderIds = localIds
        if (localIds === 0) {
          hasLive = false
          hasDel = false
        }
        if (sm !== null) {
          refreshMarkerTimestamp(sm)
          startItem = sm.p
          pendingRetain = sm.index
          if (sm.formats !== null && sm.formats.size > 0) {
            _seedFmtMapTarget = fmtMap
            try {
              sm.formats.forEach(_seedFmtFromMarker)
            } finally {
              _seedFmtMapTarget = null
            }
          }
        }
      }
    }
  } finally {
    _cmcItems.length = 0
    _crsMarker = null
  }
  if (earlyReturn) {
    return
  }
  /** @type {PlainDiffState | null} */
  let diffState = null
  let changedFormatsCount = 0
  let walkedSteps = 0
  let exactIndexValid = true
  for (let item = /** @type {Item | null} */ (startItem); item !== null; item = item.right) {
    const itemDeleted = (item.info & 4) !== 0
    const rawContent = item._content
    if (itemDeleted) {
      if (!hasDel) {
        walkedSteps++
        continue
      }
      const ic = item._client
      if (ic < delMinC || ic > delMaxC) {
        walkedSteps++
        continue
      }
      let cov = 0
      if (delMulti) {
        if (ic !== delCovC) {
          delCovC = ic
          const dr = /** @type {IdSet} */ (effDelSet).clients.get(ic)
          if (dr === undefined) {
            delCovR = null
          } else {
            const sr = dr.getIds()
            if (sr.length === 0) {
              delCovR = null
            } else {
              delCovR = sr
              delCovMin = sr[0].clock
              const lastR = sr[sr.length - 1]
              delCovMax = lastR.clock + lastR.len
              delCovSingle = sr.length === 1
            }
          }
        }
        if (delCovR !== null) {
          cov = lookupInRanges(delCovR, delCovMin, delCovMax, delCovSingle, item._clock, item.length)
        }
      } else if (delCovR !== null) {
        cov = lookupInRanges(delCovR, delCovMin, delCovMax, delCovSingle, item._clock, item.length)
      }
      if (cov === 0) {
        walkedSteps++
        continue
      }
      exactIndexValid = false
      if (typeof rawContent !== 'string' && rawContent.constructor === ContentFormat) {
        const cf = /** @type {ContentFormat} */ (rawContent)
        const prevCurRaw = fmtMap.get(cf.key)
        changedFormatsCount = applyRenderedPlainFormat(diffState ?? (diffState = createPlainDiffState()), cf.key, prevCurRaw === undefined ? null : prevCurRaw, cf.value, true)
        remainingRenderIds -= 1
      } else {
        if (pendingRetain > 0) {
          if (appliedFmt !== null) {
            d.useFormats(null)
            appliedFmt = null
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        if (cov === 1) {
          d.delete(item.length)
          remainingRenderIds -= item.length
        } else {
          remainingRenderIds -= emitDeletedSlice(d, /** @type {IdSet} */ (effDelSet), item)
        }
      }
      if (remainingRenderIds <= 0) {
        hasLive = false
        hasDel = false
        if (remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
      }
      walkedSteps++
      continue
    }
    /** @type {0 | 1 | 2} */
    let cov = 0
    if (hasLive) {
      const ic = item._client
      if (ic >= liveMinC && ic <= liveMaxC) {
        if (liveMulti) {
          if (ic !== liveCovC) {
            liveCovC = ic
            const dr = /** @type {IdSet} */ (effLiveSet).clients.get(ic)
            if (dr === undefined) {
              liveCovR = null
            } else {
              const sr = dr.getIds()
              if (sr.length === 0) {
                liveCovR = null
              } else {
                liveCovR = sr
                liveCovMin = sr[0].clock
                const lastR = sr[sr.length - 1]
                liveCovMax = lastR.clock + lastR.len
                liveCovSingle = sr.length === 1
              }
            }
          }
          if (liveCovR !== null) {
            cov = lookupInRanges(liveCovR, liveCovMin, liveCovMax, liveCovSingle, item._clock, item.length)
          }
        } else if (liveCovR !== null) {
          cov = lookupInRanges(liveCovR, liveCovMin, liveCovMax, liveCovSingle, item._clock, item.length)
        }
      }
    }
    if (typeof rawContent === 'string') {
      if (cov === 0) {
        if (changedFormatsCount === 0) {
          if (exactIndexValid && diffState === null && (walkedSteps & 511) === 64) {
            seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
          }
          pendingRetain += rawContent.length
        } else {
          exactIndexValid = false
          if (pendingRetain > 0) {
            if (appliedFmt !== null) {
              d.useFormats(null)
              appliedFmt = null
            }
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          const cfmt = getPlainChangedFmtObj(/** @type {PlainDiffState} */ (diffState))
          if (appliedFmt !== cfmt) {
            d.useFormats(cfmt)
            appliedFmt = cfmt
          }
          d.retain(rawContent.length)
        }
      } else if (cov === 1) {
        if (exactIndexValid) {
          if (walkedSteps >= 64 && diffState === null) {
            seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
          }
          exactIndexValid = false
        }
        if (pendingRetain > 0) {
          if (appliedFmt !== null) {
            d.useFormats(null)
            appliedFmt = null
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        let fmt = null
        if (fmtMap.size > 0) {
          if (cachedFmtObj === null) {
            cachedFmtObj = materializeFormatObj(fmtMap)
          }
          fmt = cachedFmtObj
        }
        if (appliedFmt !== fmt) {
          d.useFormats(fmt)
          appliedFmt = fmt
        }
        d.insert(rawContent)
        remainingRenderIds -= item.length
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
        }
      } else {
        if (exactIndexValid) {
          if (walkedSteps >= 64 && diffState === null) {
            seedSearchMarkerFromMap(node, item, pendingRetain, fmtMap)
          }
          exactIndexValid = false
        }
        const consumed = emitFormattedStringSlice(d, /** @type {IdSet} */ (effLiveSet), item, rawContent, fmtMap, cachedFmtObj, appliedFmt, pendingRetain, diffState, changedFormatsCount)
        pendingRetain = _fssPendingRetain
        appliedFmt = _fssAppliedFmt
        cachedFmtObj = _fssCachedFmt
        _fssAppliedFmt = null
        _fssCachedFmt = null
        remainingRenderIds -= consumed
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
        }
      }
    } else if (rawContent.constructor === ContentFormat) {
      const key = /** @type {ContentFormat} */ (rawContent).key
      const value = /** @type {ContentFormat} */ (rawContent).value
      const prevRaw = fmtMap.get(key)
      if (value == null) {
        if (prevRaw !== undefined) {
          fmtMap.delete(key)
          cachedFmtObj = null
        }
      } else if (prevRaw !== value) {
        fmtMap.set(key, value)
        cachedFmtObj = null
      }
      if (cov === 0) {
        if (diffState !== null || value === undefined) {
          changedFormatsCount = syncUntouchedPlainFormat(diffState ?? (diffState = createPlainDiffState()), key, value)
          if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
        }
      } else {
        exactIndexValid = false
        remainingRenderIds -= 1
        changedFormatsCount = applyRenderedPlainFormat(diffState ?? (diffState = createPlainDiffState()), key, prevRaw === undefined ? null : prevRaw, value, false)
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
          if (remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
        }
      }
    } else {
      const res = emitFormattedOtherItem(node, d, opts, optsAll, effLiveSet, item, rawContent, cov, deep, modified, fmtMap, cachedFmtObj, appliedFmt, pendingRetain, diffState, changedFormatsCount, exactIndexValid, walkedSteps)
      pendingRetain = res.pendingRetain
      appliedFmt = res.appliedFmt
      cachedFmtObj = res.cachedFmtObj
      optsAll = res.optsAll
      exactIndexValid = res.exactIndexValid
      if (res.consumedIds > 0) {
        remainingRenderIds -= res.consumedIds
        if (remainingRenderIds <= 0) {
          hasLive = false
          hasDel = false
        }
      }
      if (res.consumedMod > 0) {
        remainingModifiedChildren -= res.consumedMod
      }
      if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
    }
    walkedSteps++
  }
}

/**
 * Formatted or custom-renderer child walker for `YNode.prototype.toDelta`.
 * Extracted from `toDelta` so the unformatted fast path incurs zero V8 `FunctionContext`
 * allocation on method entry.
 *
 * @param {YNode<any>} node
 * @param {delta.DeltaBuilderAny} d
 * @param {Object} opts
 * @param {any} optsAll
 * @param {AbstractRenderer?} renderer
 * @param {IdSet?} itemsToRender
 * @param {boolean} retainInserts
 * @param {boolean} retainDeletes
 * @param {IdSet?} insertedItems
 * @param {boolean} deep
 * @param {Map<YNode, Set<string | null>> | null} modified
 * @param {StructStore?} [_prevStore]
 * @param {boolean} [_itemsSubsetOfAttributed]
 * @param {Set<YNode> | null} [_modifiedParents]
 */
const renderFormattedChildren = (node, d, opts, optsAll, renderer, itemsToRender, retainInserts, retainDeletes, insertedItems, deep, modified, _prevStore = null, _itemsSubsetOfAttributed = false, _modifiedParents = null) => {
  const getOptsAll = () => optsAll ?? (optsAll = object.assign({}, opts, { renderer, modified }))
  // Pre-extract fast lookup metadata for `itemsToRender` so change renders skip per-item
  // `IdSet.slice` allocations (and early-exit once all changed IDs & format diffs settle).
  let renderSetEmpty = false
  let singleClient = -1
  /** @type {Array<import('./utils/ids.js').IdRange> | null} */
  let singleRanges = null
  let singleMin = 0
  let singleMax = 0
  let singleStart = 0
  let singleEnd = 0
  const canEarlyExit = renderer === null && itemsToRender !== null && !retainInserts
  const plainRendererFast = renderer !== null && hasDefaultPlainHasItem(renderer)
  const plainRendererDirect = renderer !== null && isPlainUnattributedRenderer(renderer)
  const plainRendererEarlyExit = plainRendererFast && itemsToRender !== null && !retainInserts
  let attrEmpty = true
  let attrMulti = false
  let attrMinC = 0
  let attrMaxC = -1
  let attrCovC = -1
  /** @type {Array<import('./utils/ids.js').IdRange> | null} */
  let attrCovR = null
  let attrCovMin = 0
  let attrCovMax = 0
  let attrCovSingle = false
  let attrCovIdx = 0
  if (plainRendererFast) {
    extractIdSetMeta(/** @type {AbstractRenderer} */ (renderer).attributed, false)
    attrEmpty = _ismEmpty
    attrMulti = _ismMulti
    attrMinC = _ismMinClient
    attrMaxC = _ismMaxClient
    attrCovC = attrMulti ? -1 : attrMinC
    attrCovR = _ismSingleRanges
    attrCovMin = _ismSingleMin
    attrCovMax = _ismSingleMax
    attrCovSingle = _ismSingleOnly
    _ismSingleRanges = null
  }
  let remainingRenderIds = 0
  if (itemsToRender !== null) {
    const clientCount = itemsToRender.clients.size
    if (clientCount === 0) {
      renderSetEmpty = true
    } else if (clientCount === 1) {
      _firstClientVal = null
      itemsToRender.clients.forEach(_captureFirstClient)
      const firstVal = /** @type {import('./utils/ids.js').IdRanges | null} */ (_firstClientVal)
      _firstClientVal = null
      if (firstVal !== null) {
        const sr = firstVal.getIds()
        if (sr.length === 0) {
          renderSetEmpty = true
        } else {
          singleClient = _firstClientKey
          singleRanges = sr
          singleMin = sr[0].clock
          const lastR = sr[sr.length - 1]
          singleMax = lastR.clock + lastR.len
          if (sr.length === 1) {
            singleStart = singleMin
            singleEnd = singleMax
            remainingRenderIds = singleEnd - singleStart
          } else if (canEarlyExit) {
            for (let i = 0; i < sr.length; i++) {
              remainingRenderIds += sr[i].len
            }
          }
        }
      } else {
        renderSetEmpty = true
      }
    } else if (canEarlyExit) {
      _summedClientIds = 0
      itemsToRender.clients.forEach(_accumulateClientIds)
      remainingRenderIds = _summedClientIds
      if (remainingRenderIds === 0) {
        renderSetEmpty = true
      }
    }
  }
  const fastSingleClient = renderSetEmpty ? -2 : singleClient
  /** @type {IdSet | null} */
  let earlyExitSet = null
  let eeFastSingleClient = -2
  /** @type {Array<import('./utils/ids.js').IdRange> | null} */
  let eeSingleRanges = null
  let eeSingleMin = 0
  let eeSingleMax = 0
  let narrowPlainExit = false
  /** @type {Array<Item> | null} */
  let narrowDelItems = null
  /** @type {Array<number> | null} */
  let narrowDelLens = null
  if (plainRendererEarlyExit) {
    const rAttr = /** @type {AbstractRenderer} */ (renderer).attributed
    const itr = /** @type {IdSet} */ (itemsToRender)
    if (
      !_itemsSubsetOfAttributed &&
      (node._flags & YNODE_FLAG_HAS_UNDEF_FORMAT) === 0 &&
      rAttr.clients.size > 0
    ) {
      /** @type {Array<Item>} */
      const delItems = []
      /** @type {Array<number>} */
      const delLens = []
      if (collectPlainRendererNodeDeletes(node, /** @type {AbstractRenderer} */ (renderer), delItems, delLens)) {
        narrowPlainExit = true
        if (delItems.length > 0) {
          narrowDelItems = delItems
          narrowDelLens = delLens
        }
        earlyExitSet = itr
        eeFastSingleClient = fastSingleClient
        eeSingleRanges = singleRanges
        eeSingleMin = singleMin
        eeSingleMax = singleMax
      }
    }
    if (!narrowPlainExit) {
      earlyExitSet = _itemsSubsetOfAttributed ? rAttr : mergeIdSets([itr, rAttr])
      extractIdSetMeta(earlyExitSet, false)
      if (_ismEmpty) {
        eeFastSingleClient = -2
      } else if (!_ismMulti) {
        eeFastSingleClient = _ismMinClient
        eeSingleRanges = _ismSingleRanges
        eeSingleMin = _ismSingleMin
        eeSingleMax = _ismSingleMax
      } else {
        eeFastSingleClient = -1
      }
      _ismSingleRanges = null
    }
  }
  let remainingModifiedChildren = canEarlyExit
    ? collectModifiedChildren(node, modified, itemsToRender, fastSingleClient, singleRanges, singleMin, singleMax, singleStart, singleEnd, _modifiedParents)
    : (plainRendererEarlyExit
        ? collectModifiedChildren(node, modified, earlyExitSet, eeFastSingleClient, eeSingleRanges, eeSingleMin, eeSingleMax, eeSingleMin, eeSingleMax, _modifiedParents)
        : 0)
  if (canEarlyExit && remainingRenderIds === 0 && remainingModifiedChildren === 0) {
    _cmcItems.length = 0
    return
  }
  let singleCovIdx = 0
  let multiCovClient = -1
  /** @type {Array<import('./utils/ids.js').IdRange> | null} */
  let multiCovRanges = null
  let multiCovMin = 0
  let multiCovMax = 0
  let multiCovSingle = false
  let multiCovIdx = 0
  /**
   * Classify overlap of `[clock, clock + len)` with `itemsToRender`:
   * - `0`: disjoint
   * - `1`: fully covered
   * - `2`: partial overlap (caller must split via `itemsToRender.slice`)
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {0 | 1 | 2}
   */
  const itemCoverage = (client, clock, len) => {
    if (renderSetEmpty) return 0
    const end = clock + len
    if (singleClient !== -1) {
      if (client !== singleClient || clock >= singleMax || end <= singleMin) return 0
      const sr = /** @type {Array<import('./utils/ids.js').IdRange>} */ (singleRanges)
      const rLen = sr.length
      if (rLen === 1) {
        return (clock >= singleStart && end <= singleEnd) ? 1 : 2
      }
      let idx = singleCovIdx
      let r = sr[idx]
      if (r.clock + r.len <= clock) {
        if (idx + 1 < rLen) {
          idx++
          r = sr[idx]
          if (r.clock + r.len <= clock && idx + 1 < rLen) {
            idx++
            r = sr[idx]
          }
        }
      }
      if (r.clock + r.len > clock && (idx === 0 || sr[idx - 1].clock + sr[idx - 1].len <= clock)) {
        singleCovIdx = idx
        if (r.clock >= end) return 0
        return (r.clock <= clock && end <= r.clock + r.len) ? 1 : 2
      }
      const found = findRangeStartInIdRanges(sr, clock)
      if (found === null) return 0
      singleCovIdx = found
      const rr = sr[found]
      if (rr.clock >= end) return 0
      return (rr.clock <= clock && end <= rr.clock + rr.len) ? 1 : 2
    }
    if (client !== multiCovClient) {
      multiCovClient = client
      multiCovIdx = 0
      const dr = /** @type {IdSet} */ (itemsToRender).clients.get(client)
      if (dr === undefined) {
        multiCovRanges = null
      } else {
        const sr = dr.getIds()
        if (sr.length === 0) {
          multiCovRanges = null
        } else {
          multiCovRanges = sr
          multiCovMin = sr[0].clock
          const lastR = sr[sr.length - 1]
          multiCovMax = lastR.clock + lastR.len
          multiCovSingle = sr.length === 1
        }
      }
    }
    if (multiCovRanges === null || clock >= multiCovMax || end <= multiCovMin) return 0
    if (multiCovSingle) {
      return (clock >= multiCovMin && end <= multiCovMax) ? 1 : 2
    }
    const sr = multiCovRanges
    const rLen = sr.length
    let idx = multiCovIdx
    let r = sr[idx]
    if (r.clock + r.len <= clock) {
      if (idx + 1 < rLen) {
        idx++
        r = sr[idx]
        if (r.clock + r.len <= clock && idx + 1 < rLen) {
          idx++
          r = sr[idx]
        }
      }
    }
    if (r.clock + r.len > clock && (idx === 0 || sr[idx - 1].clock + sr[idx - 1].len <= clock)) {
      multiCovIdx = idx
      if (r.clock >= end) return 0
      return (r.clock <= clock && end <= r.clock + r.len) ? 1 : 2
    }
    const found = findRangeStartInIdRanges(sr, clock)
    if (found === null) return 0
    multiCovIdx = found
    const rr = sr[found]
    if (rr.clock >= end) return 0
    return (rr.clock <= clock && end <= rr.clock + rr.len) ? 1 : 2
  }
  /**
   * Active format map for inserts, materialized lazily into immutable `currentFmtObj`.
   * @type {Map<string, any>}
   */
  const currentFmtMap = new Map()
  /** @type {delta.Formats | null} */
  let currentFmtObj = null
  const getCurrentFmtObj = () => {
    if (currentFmtMap.size === 0) return null
    if (currentFmtObj === null) {
      currentFmtObj = materializeFormatObj(currentFmtMap)
    }
    return currentFmtObj
  }
  /**
   * @type {delta.Formats}
   */
  let changedFormats = {} // saves changed formats for retain
  let changedFormatsCount = 0
  let usingChangedFormats = false
  /**
   * Coalesced plain-retain length (accumulated only when `changedFormatsCount === 0` and
   * `d.usedAttribution == null`). Trailing plain retains are dropped at loop end because
   * `d.done(false)` trims them anyway.
   */
  let pendingRetain = 0
  let pendingStyledRetain = 0
  const flushRetain = () => {
    if (pendingRetain > 0) {
      d.useFormats(null)
      d.retain(pendingRetain)
      pendingRetain = 0
    }
    if (pendingStyledRetain > 0) {
      if (changedFormatsCount > 0) {
        d.useFormats(changedFormats)
        usingChangedFormats = true
      } else {
        d.useFormats(null)
      }
      d.retain(pendingStyledRetain)
      pendingStyledRetain = 0
    }
  }
  /**
   * The value before changes (Map avoids V8 dictionary-mode transitions and `'__proto__'` pitfalls).
   * @type {Map<string, any>}
   */
  const prevFmtMap = new Map()
  /**
   * Attribution argument for a change-render retain whose content lost its *own* attribution.
   * `null` clears everything — correct in an attribution-free context — but inside an ambient
   * format attribution (installed via `useAttribution` by a surrounding format marker) the
   * fresh render still stamps that ambient format on this content. An object argument merges
   * over the ambient context (lib0 `combineInstr`), so emit per-key removals instead: they
   * clear only the op's own insert/delete attribution while re-asserting the ambient format.
   */
  const clearedOwnAttribution = () => d.usedAttribution == null ? null : /** @type {any} */ ({ insert: null, insertAt: null, delete: null, deleteAt: null })
  /**
   * Logic for format attribution — only allocated when `renderer !== null`.
   * @type {Map<string, any> | null}
   */
  const prevUnattrMap = renderer !== null ? new Map() : null
  /**
   * Keys whose active `currentFmtMap` provenance is attributed — only allocated when `renderer !== null`.
   * @type {Set<string> | null}
   */
  const currFmtAttrSet = renderer !== null ? new Set() : null
  /**
   * Format keys touched by a *rendered* format marker during an attributing change render.
   * @type {Set<string>?}
   */
  let renderedFormatKeys = null
  /**
   * Renderer output for a single item — only allocated when `renderer !== null`.
   * @type {Array<AttributedContent<any>>}
   */
  const cs = renderer !== null ? [] : /** @type {any} */ (null)
  /**
   * Process one piece of (possibly attributed) content — only allocated when `renderer !== null`.
   * @type {((c: AttributedContent<any>) => void) | false}
   */
  const processContent = renderer !== null && (c => {
    // render (attributed) content even if it was deleted
    const renderContent = c.render && (!c.deleted || c.attrs != null)
    // content that was just deleted. It is not rendered as an insertion, because it doesn't
    // have any formats.
    const renderDelete = c.render && c.deleted
    // existing content that should be retained, only adding changed formats
    const retainContent = !c.render && (!c.deleted || c.attrs != null)
    const attribution = (renderContent || c.content.constructor === ContentFormat) ? createAttributionFromAttributionItems(c.attrs, c.deleted) : undefined
    switch (c.content.constructor) {
      case ContentDeleted: {
        // fresh (mode 3) content renders as nothing here: the consuming state never saw it,
        // and gc'd content cannot render as an insert — a delete op would misapply
        if (renderDelete && !c.fresh) {
          flushRetain()
          d.delete(c.content.getLength())
        }
        break
      }
      case ContentString:
        if (renderContent) {
          flushRetain()
          if (c.deleted ? (retainDeletes && !c.fresh) : retainInserts) {
            // a retain expresses the format *diff* against existing (cached) content, so use
            // `changedFormats`: a format removed this change (e.g. its marker was deleted)
            // is present there as a `null` clear, whereas `currentFormats` (absolute) can
            // only re-assert present formats and would silently keep a stale one.
            // (`c.fresh` content is exempt from `retainDeletes`: it was inserted *and*
            // deleted by this very change, so the consuming state holds nothing to retain —
            // it renders as an insert below, carrying its attribution.)
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            // change render: a retained item with no attribution means its attribution was
            // removed → emit a clear rather than `{}` (skip). Present attribution merges.
            // Under renderers that replace `insert` attribution with `delete` upon deletion
            // (e.g. `AttributionsRenderer`), explicitly clear stale `insert`/`insertAt` keys.
            const retainAttribution = (c.deleted && attribution != null && renderer !== null && renderer._clearsInsertOnDelete)
              ? /** @type {Attribution} */ (/** @type {unknown} */ (object.assign({ insert: null, insertAt: null }, attribution)))
              : attribution
            d.retain(/** @type {ContentString} */ (c.content).str.length, undefined, retainAttribution ?? clearedOwnAttribution())
          } else {
            d.useFormats(getCurrentFmtObj())
            d.insert(/** @type {ContentString} */ (c.content).str, undefined, attribution)
          }
        } else if (renderDelete) {
          flushRetain()
          d.delete(c.content.getLength())
        } else if (retainContent) {
          if (changedFormatsCount === 0 && d.usedAttribution == null) {
            pendingRetain += c.content.getLength()
          } else {
            if (pendingRetain > 0) {
              d.useFormats(null)
              d.retain(pendingRetain)
              pendingRetain = 0
            }
            pendingStyledRetain += c.content.getLength()
          }
        }
        break
      case ContentEmbed:
      case ContentAny:
      case ContentJSON:
      case ContentType:
      case ContentBinary:
      case ContentDoc:
        if (renderContent) {
          flushRetain()
          if (c.deleted ? (retainDeletes && !c.fresh) : retainInserts) {
            // a retain expresses the format *diff* → use `changedFormats` (see ContentString)
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            const retainAttribution = (c.deleted && attribution != null && renderer !== null && renderer._clearsInsertOnDelete)
              ? /** @type {Attribution} */ (/** @type {unknown} */ (object.assign({ insert: null, insertAt: null }, attribution)))
              : attribution
            if (c.deleted && c.content.constructor === ContentType) {
              // @todo use current transaction instead
              d.modify(/** @type {any} */ (c.content).type.toDelta(getOptsAll()), undefined, retainAttribution ?? clearedOwnAttribution())
            } else if (c.content.constructor === ContentType && modified?.has(/** @type {ContentType} */ (c.content).type)) {
              // a de/re-attributed node the renderer still claims (e.g. a partial accept):
              // merge/clear its own attribution and descend so the nested walk heals exactly
              // the child ids in `itemsToRender` — other children keep their attribution
              d.modify(/** @type {any} */ (c.content).type.toDelta(getOptsAll()), undefined, retainAttribution ?? clearedOwnAttribution())
            } else {
              d.retain(c.content.getLength(), undefined, retainAttribution ?? clearedOwnAttribution())
            }
          } else if (deep && c.content.constructor === ContentType) {
            d.useFormats(getCurrentFmtObj())
            // a positive insert carries the node's full attributed state (see the `setAttr`
            // case in `nodeMapGetDelta`) — never the change-scoped opts
            d.insert([/** @type {any} */(c.content).type.toDelta({ renderer, deep: true })], undefined, attribution)
          } else {
            d.useFormats(getCurrentFmtObj())
            d.insert(c.content.getContent(), undefined, attribution)
          }
        } else if (renderDelete) {
          flushRetain()
          d.delete(c.content.getLength())
        } else if (retainContent) {
          if (c.content.constructor === ContentType && modified?.has(/** @type {ContentType} */ (c.content).type)) {
            flushRetain()
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            // @todo use current transaction instead
            d.modify(/** @type {any} */ (c.content).type.toDelta(getOptsAll()))
          } else if (changedFormatsCount === 0 && d.usedAttribution == null) {
            pendingRetain += c.content.getLength()
          } else {
            if (pendingRetain > 0) {
              d.useFormats(null)
              d.retain(pendingRetain)
              pendingRetain = 0
            }
            pendingStyledRetain += c.content.getLength()
          }
        }
        break
      case ContentFormat: {
        const { key, value } = /** @type {ContentFormat} */ (c.content)
        const currFormatVal = currentFmtMap.get(key) ?? null
        const pUnattr = /** @type {Map<string, any>} */ (prevUnattrMap)
        if (attribution != null && (c.deleted || !pUnattr.has(key))) {
          pUnattr.set(key, c.deleted ? value : currFormatVal)
        }
        // # Update Formats
        if (renderContent || renderDelete) {
          if (itemsToRender !== null && renderer !== null) {
            // only attributing change renders consult this (see the reset branch below)
            if (renderedFormatKeys === null) renderedFormatKeys = new Set()
            renderedFormatKeys.add(key)
          }
          // `prevFmtMap` tracks the value governing the current walk position in the
          // *consuming cache state*, so the retain diff below stays a plain cache → new-state
          // comparison. Contributors: markers deleted by this change in event renders (their
          // value governed the cache until now; heal-rendered deletes are PRE-deleted markers
          // whose removal the cache already rendered — they must not contribute), alive
          // markers re-rendered by heal renders (`retainInserts` — their value was in the
          // cache), and retained alive markers (the branch below). A gated update here is not
          // enough: a marker deleted by the change whose value coincides with the walk's
          // current value would silently drop out of the cache-reference tracking, and a later
          // marker would be misread as a restore-to-previous, swallowing a needed format diff.
          if (c.deleted) {
            if (itemsToRender !== null && !retainInserts) prevFmtMap.set(key, value)
          } else { // !c.deleted
            if (retainInserts) prevFmtMap.set(key, value)
            if (value == null) {
              if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
            } else {
              currentFmtMap.set(key, value)
              currentFmtObj = null
            }
            if (/** @type {Set<string>} */ (currFmtAttrSet).size > 0) {
              /** @type {Set<string>} */ (currFmtAttrSet).delete(key)
            }
          }
          // the retain diff for following spans is exactly cache (prevFmtMap) → new
          // state (currentFmtMap), recomputed per key at every rendered marker
          const newCurrVal = currentFmtMap.get(key) ?? null
          const prevRaw = prevFmtMap.get(key)
          const prevVal = (prevRaw !== undefined || prevFmtMap.has(key)) ? prevRaw : null
          if (equalFormats(newCurrVal, prevVal)) {
            if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
              if (pendingStyledRetain > 0) flushRetain()
              if (usingChangedFormats) {
                usingChangedFormats = false
                changedFormats = cloneFormatObj(changedFormats)
              }
              delete changedFormats[key]
              changedFormatsCount--
            }
          } else {
            if (pendingStyledRetain > 0) flushRetain()
            if (usingChangedFormats) {
              usingChangedFormats = false
              changedFormats = cloneFormatObj(changedFormats)
            }
            if (changedFormatsCount === 0 || !object.hasProperty(changedFormats, key)) {
              changedFormatsCount++
            }
            setOwnProp(changedFormats, key, newCurrVal)
          }
        } else if (retainContent && !c.deleted) {
          if (value == null) {
            if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
          } else {
            currentFmtMap.set(key, value)
            currentFmtObj = null
          }
          if (/** @type {Set<string>} */ (currFmtAttrSet).size > 0) {
            /** @type {Set<string>} */ (currFmtAttrSet).delete(key)
          }
          if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
            if (pendingStyledRetain > 0) flushRetain()
            if (usingChangedFormats) {
              usingChangedFormats = false
              changedFormats = cloneFormatObj(changedFormats)
            }
            delete changedFormats[key]
            changedFormatsCount--
          }
          prevFmtMap.set(key, value)
        }
        // # Update Attributions
        // A format marker deleted in a change render under an *attributing* renderer nets to no
        // attribution (its insert+delete suggestion cancels → `attribution == null`), yet it ends
        // the attributed range it opened: the following retained content must drop the stale
        // `{ format: { [key]: [] } }` the marker's insertion wrote to the cache. Emit an explicit
        // `null` leaf for the key (a context-wide `useAttribution(null)` cannot carry a per-key
        // clear). Conditions: only an attributing render (`renderer !== null`; without a
        // renderer there are no attributions to clear), and only when the deletion reverts to
        // a value that is not itself governed by a pending suggestion: either no value at all
        // (`currFormatVal == null`) or a *committed* enclosing value (provenance tracked in
        // `currFmtAttrSet` — e.g. an accept/reject deleting a marker re-exposes the
        // enclosing committed `bold:true`, and the span's stale suggested-format attribution
        // must be cleared). If it reverts to a still-pending *attributed* value (deleting a
        // `bold:null` marker re-exposes an enclosing attributed `bold:true`, as when
        // re-bolding), the attribution is preserved. Suppressed entirely while an attributed
        // same-key range is open (`prevUnattrMap` has the key): there the fresh
        // render skips this marker — its governance belongs to the still-open attributed
        // range, whose ambient context re-stamps the correct attribution on the following
        // retains — mirroring the identical guard on `isAcceptedFormatClear`.
        const hasPrevUnattr = pUnattr.size > 0 && pUnattr.has(key)
        const cAttrSet = /** @type {Set<string>} */ (currFmtAttrSet)
        const isDeletedFormatClear = attribution == null && renderer !== null && renderDelete && c.deleted && itemsToRender != null && (currFormatVal == null || cAttrSet.size === 0 || !cAttrSet.has(key)) && !equalFormats(value, currFormatVal) && !hasPrevUnattr
        // The alive-marker analogue of `isDeletedFormatClear`: a format marker whose
        // *attribution* was removed while the marker survives — its suggestion was accepted
        // (the marker's id arrives via the renderer's `'change'` event). The original change
        // render stamped `{ format: { [key]: [] } }` on the spans this marker governs, so the
        // heal render must emit a per-key `null` leaf over those spans (a blunt
        // `attribution: null` would also wipe unrelated attributions such as a co-located
        // `{ delete: [] }`). Gated on `retainInserts` — the diff-against-existing-content
        // mode used by attribution-heal renders: in a plain event render an unattributed
        // alive marker is just new unattributed content and must not emit spurious clears.
        // When the key is tracked as an open attributed range (`prevUnattrMap`)
        // the accepted marker instead defers to the regular branch chain below, which mirrors
        // the fresh render exactly: mid-range it *keeps* the ambient attribution (relative to
        // the base doc the span's format is still a suggested change), and at the range end
        // (`sameAsPreviousAttributions`) it closes the attribution context.
        const isAcceptedFormatClear = attribution == null && renderer !== null && renderContent && !c.deleted && itemsToRender != null && retainInserts && !hasPrevUnattr
        if (attribution != null || isDeletedFormatClear || isAcceptedFormatClear || hasPrevUnattr) {
          /**
             * @type {Attribution}
             */
          const formattingAttribution = object.assign({}, d.usedAttribution)
          const changedAttributedFormats = /** @type {{ [key: string]: Array<any>|null }} */ (formattingAttribution.format = formattingAttribution.format != null ? cloneFormatObj(formattingAttribution.format) : {})
          const sameAsPreviousAttributions = equalFormats(
            hasPrevUnattr ? pUnattr.get(key) : undefined,
            currentFmtMap.get(key) ?? null
          )
          // An *unattributed* marker rendered by this change (e.g. a fresh base-doc marker)
          // that closes an open attributed same-key range by restoring the previous
          // unattributed value: the spans it governs must drop their stale attribution from
          // the cache, exactly like the attributed range-end below. Mirrors the fresh render
          // precisely: there, the reset only closes the ambient attribution when removing the
          // key leaves the format context empty (the `useAttribution(null)` case below) —
          // while another attributed key holds the context open, the removal happens on a
          // copy that is never installed, so the key survives on the following spans and the
          // change render must NOT clear it.
          const isRangeEndClear = attribution == null && sameAsPreviousAttributions && renderContent && !c.deleted && itemsToRender != null && renderer !== null && hasPrevUnattr && object.every(changedAttributedFormats, (_v, k) => k === key)
          if ((isDeletedFormatClear || isAcceptedFormatClear) && (!object.hasProperty(changedAttributedFormats, key) || changedAttributedFormats[key] == null)) {
            // uniformly emit the per-key clear — also for a marker that *ends* a formerly
            // attributed range: the attributed render emits a trailing per-key `null` past
            // the closing marker as well (see the `attribution != null` case below), so the
            // heal render mirrors that exact span; where the cache holds no stale
            // attribution the clear merges as a no-op.
            setOwnProp(changedAttributedFormats, key, null)
            pUnattr.delete(key)
          } else if (isDeletedFormatClear || isAcceptedFormatClear) {
            // deleted or accepted marker inside a *still-attributed* (pending) range for the
            // same key — the ambient context holds an attributor list, not a clear. Relative
            // to the base doc the effective format of this span is still a suggested change,
            // so the fresh render keeps attributing it (the `skip` case below): keep the
            // ambient attribution rather than clearing it.
          } else if (attribution == null && !sameAsPreviousAttributions) {
            // skip
          } else if (attribution == null || sameAsPreviousAttributions) {
            // an unattributed format was found or an attributed format
            // was found that resets to the previous status. When this format item is
            // itself rendered this transaction (`renderContent || renderDelete`) in a change/diff
            // render (`itemsToRender != null`), it is the END of an attributed format range:
            // emit an explicit clear (a `null` leaf) so the retained content drops any stale
            // `{ format: { [key]: [] } }` from the maintained `delta` cache — a bare context-skip
            // (`delete`) would leave it in place. The same applies to a *retained* attributed
            // boundary when a rendered same-key marker preceded it in this walk
            // (`renderedFormatKeys`): the boundary only resets-to-previous *because of* the
            // rendered change (e.g. a base-doc format arriving under an equal same-key format
            // suggestion — which marker comes first depends on client ids), so the spans it
            // governs must drop their now-stale attribution too. For a merely-retained boundary
            // with no rendered same-key marker, or a full insert render (removal is already
            // modeled as absence in `currentFmtMap`), just drop the key: a change render must
            // not emit ops for unchanged ranges, and inserts must stay free of a spurious
            // `{ format: { [key]: null } }`.
            // `c.fresh`: a marker inserted (and possibly auto-deleted) by this very change —
            // e.g. a base-doc format clear arriving inside a suggestion-deleted paragraph —
            // stays on the retained path (mode 0, the fresh-format exemption), but when it
            // resets-to-previous it is the range END of the attributed run in the new state
            // and must clear the stale attribution from the cache like a rendered marker.
            if (isRangeEndClear || (attribution != null && itemsToRender != null && (renderContent || renderDelete || c.fresh || renderedFormatKeys?.has(key) === true))) {
              setOwnProp(changedAttributedFormats, key, null)
            } else {
              delete changedAttributedFormats[key]
              // pending per-key clears force this copy to install (the all-null disjunct
              // below); installing after silently dropping this key would close its
              // governance without the clear the fresh render's context-close implies,
              // leaving a stale `{ format: { [key]: [] } }` on the following retained
              // spans — re-add the key as an explicit clear. Inert outside attributing
              // change renders: null leaves cannot exist in fresh contexts.
              if (itemsToRender != null && !object.isEmpty(changedAttributedFormats) && object.every(changedAttributedFormats, v => v == null)) {
                setOwnProp(changedAttributedFormats, key, null)
              }
            }
            pUnattr.delete(key)
          } else {
            // an attributed marker opens pending governance for the key — a deleted attributed
            // marker never writes `currentFmtMap`, hence the alive gate; an attributed marker
            // that value-equals the previous unattributed value takes the reset branch above
            // and correctly yields committed governance
            if (!c.deleted) /** @type {Set<string>} */ (currFmtAttrSet).add(key)
            const existingBy = object.hasProperty(changedAttributedFormats, key) ? changedAttributedFormats[key] : null
            const by = existingBy != null ? existingBy.slice() : []
            setOwnProp(changedAttributedFormats, key, by)
            by.push(...((c.deleted ? attribution.delete : attribution.insert) ?? []))
            const attributedAt = (c.deleted ? attribution.deleteAt : attribution.insertAt)
            if (attributedAt) formattingAttribution.formatAt = attributedAt
          }
          if (object.isEmpty(changedAttributedFormats)) {
            flushRetain()
            d.useAttribution(null)
          } else if (attribution != null || isDeletedFormatClear || isAcceptedFormatClear || isRangeEndClear || (itemsToRender != null && object.every(changedAttributedFormats, v => v == null))) {
            // the last disjunct: a change-render copy whose remaining leaves are ALL per-key
            // null clears is the analogue of the fresh render's empty copy (fresh contexts
            // never contain null leaves — they are produced only by the change-render-only
            // predicates above) — install it, so an unattributed close marker's key deletion
            // closes the governance while the pending cache clears still propagate; discarding
            // it would re-merge the stale key into the cache from the surviving ambient
            const attributedAt = (c.deleted ? attribution?.deleteAt : attribution?.insertAt)
            if (attributedAt != null) formattingAttribution.formatAt = attributedAt
            flushRetain()
            d.useAttribution(formattingAttribution)
          }
        }
        break
      }
    }
  })
  let startItem = node._start
  let earlyReturn = false
  let usePlainRendererExit = false
  let remainingExitIds = 0
  let visitedLiveCountable = 0
  let extraStartRetain = 0
  try {
    if (canEarlyExit && startItem !== null && findChangeRenderStart(node, /** @type {IdSet} */ (itemsToRender), fastSingleClient, singleRanges, _cmcItems, remainingModifiedChildren)) {
      const localIds = _crsLocalIds
      const sm = _crsMarker
      _crsMarker = null
      if (localIds === 0 && remainingModifiedChildren === 0) {
        earlyReturn = true
      } else {
        remainingRenderIds = localIds
        if (sm !== null) {
          refreshMarkerTimestamp(sm)
          startItem = sm.p
          pendingRetain = sm.index
          visitedLiveCountable = sm.index
          if (node._hasFormatting && sm.formats !== null && sm.formats.size > 0) {
            sm.formats.forEach((v, k) => {
              if (v != null) {
                currentFmtMap.set(k, v)
                prevFmtMap.set(k, v)
              }
            })
          }
        }
      }
    } else if (plainRendererEarlyExit && startItem !== null && findChangeRenderStart(node, /** @type {IdSet} */ (earlyExitSet), eeFastSingleClient, eeSingleRanges, _cmcItems, remainingModifiedChildren)) {
      const localIds = _crsLocalIds
      const sm = _crsMarker
      _crsMarker = null
      if (localIds === 0 && remainingModifiedChildren === 0) {
        earlyReturn = true
      } else {
        usePlainRendererExit = true
        remainingExitIds = localIds
        if (sm !== null && (node._flags & YNODE_FLAG_HAS_UNDEF_FORMAT) === 0) {
          const extra = narrowDelItems !== null
            ? computeRenderedOffsetBeforeMarker(node, sm, narrowDelItems, /** @type {Array<number>} */ (narrowDelLens))
            : 0
          if (extra >= 0) {
            refreshMarkerTimestamp(sm)
            startItem = sm.p
            extraStartRetain = extra
            pendingRetain = sm.index + extra
            visitedLiveCountable = sm.index
            if (node._hasFormatting && sm.formats !== null && sm.formats.size > 0) {
              sm.formats.forEach((v, k) => {
                if (v != null) {
                  currentFmtMap.set(k, v)
                  prevFmtMap.set(k, v)
                }
              })
            }
          }
        }
      }
    }
  } finally {
    _cmcItems.length = 0
    _crsMarker = null
  }
  if (earlyReturn) {
    return
  }
  let walkedSteps = 0
  let exactIndexValid = (canEarlyExit || usePlainRendererExit) && extraStartRetain === 0
  const modeZeroCovZero = plainRendererFast && _itemsSubsetOfAttributed
  for (let item = /** @type {Item | null} */ (startItem); item !== null; item = item.right) {
    const itemLiveIdx = visitedLiveCountable
    if ((item.info & 6) === 2) {
      visitedLiveCountable += item.length
      if (usePlainRendererExit && !exactIndexValid && (walkedSteps & 511) === 256 && changedFormatsCount === 0 && d.usedAttribution == null) {
        seedSearchMarkerFromMap(node, item, itemLiveIdx, currentFmtMap)
      }
    }
    let mode = 0
    /** @type {0 | 1 | 2} */
    let attrCov = 0
    if (plainRendererFast) {
      if (!attrEmpty) {
        const ic = item._client
        if (ic >= attrMinC && ic <= attrMaxC) {
          if (attrMulti && ic !== attrCovC) {
            attrCovC = ic
            attrCovIdx = 0
            const dr = /** @type {AbstractRenderer} */ (renderer).attributed.clients.get(ic)
            if (dr === undefined) {
              attrCovR = null
            } else {
              const sr = dr.getIds()
              if (sr.length === 0) {
                attrCovR = null
              } else {
                attrCovR = sr
                attrCovMin = sr[0].clock
                const lastR = sr[sr.length - 1]
                attrCovMax = lastR.clock + lastR.len
                attrCovSingle = sr.length === 1
              }
            }
          }
          if (attrCovR !== null) {
            const c = item._clock
            const end = c + item.length
            if (c < attrCovMax && end > attrCovMin) {
              if (attrCovSingle) {
                attrCov = (c >= attrCovMin && end <= attrCovMax) ? 1 : 2
              } else {
                const rLen = attrCovR.length
                let idx = attrCovIdx
                let r = attrCovR[idx]
                if (r.clock + r.len <= c) {
                  if (idx + 1 < rLen) {
                    idx++
                    r = attrCovR[idx]
                    if (r.clock + r.len <= c && idx + 1 < rLen) {
                      idx++
                      r = attrCovR[idx]
                    }
                  }
                }
                if (r.clock + r.len > c && (idx === 0 || attrCovR[idx - 1].clock + attrCovR[idx - 1].len <= c)) {
                  attrCovIdx = idx
                  attrCov = r.clock >= end ? 0 : ((r.clock <= c && end <= r.clock + r.len) ? 1 : 2)
                } else {
                  const found = findRangeStartInIdRanges(attrCovR, c)
                  if (found !== null) {
                    attrCovIdx = found
                    const rr = attrCovR[found]
                    attrCov = rr.clock >= end ? 0 : ((rr.clock <= c && end <= rr.clock + rr.len) ? 1 : 2)
                  }
                }
              }
            }
          }
          if (attrCov !== 0) mode = 1
        }
      }
    } else {
      mode = rendererMode(renderer, item)
    }
    if (usePlainRendererExit) {
      if (narrowPlainExit) {
        const rCov = itemCoverage(item._client, item._clock, item.length)
        if (rCov !== 0) {
          remainingExitIds -= rCov === 1 ? item.length : /** @type {IdSet} */ (itemsToRender).coveredLength(item._client, item._clock, item.length)
        }
      } else if (_itemsSubsetOfAttributed) {
        if (attrCov !== 0) {
          remainingExitIds -= attrCov === 1 ? item.length : /** @type {IdSet} */ (earlyExitSet).coveredLength(item._client, item._clock, item.length)
        }
      } else if (attrCov !== 0 || itemCoverage(item._client, item._clock, item.length) !== 0) {
        remainingExitIds -= /** @type {IdSet} */ (earlyExitSet).coveredLength(item._client, item._clock, item.length)
      }
    }
    // ignored: not part of the rendered state in any render — no ops, no format state
    if (mode === 2) continue
    if (
      mode === 0 &&
      !modeZeroCovZero &&
      renderer !== null &&
      renderer._rehydratesDeleted === true &&
      item.deleted &&
      itemsToRender !== null &&
      typeof item._content !== 'string' &&
      item._content.constructor === ContentDeleted &&
      itemCoverage(item._client, item._clock, item.length) !== 0
    ) {
      // GC'd tombstones may merge non-countable ContentFormat markers with countable content;
      // route through renderers that can rehydrate exact pre-GC boundaries (e.g. DiffRenderer).
      mode = 1
    }
    if (mode === 0) {
      // generic fast path: content the renderer doesn't claim renders as-is — no attribution
      // lookups, no AttributedContent wrappers and, in the common full-coverage case, no
      // content slicing
      const rawContent = item._content
      if (typeof rawContent === 'string') {
        if (item.deleted) {
          if (itemsToRender !== null && !modeZeroCovZero) {
            const cov = itemCoverage(item._client, item._clock, item.length)
            if (cov === 1) {
              exactIndexValid = false
              flushRetain()
              d.delete(item.length)
              if (canEarlyExit) {
                remainingRenderIds -= item.length
                if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
              }
            } else if (cov === 2) {
              exactIndexValid = false
              const rslice = itemsToRender.slice(item._client, item._clock, item.length)
              for (let ir = 0; ir < rslice.length; ir++) {
                const idrange = rslice[ir]
                if (idrange.exists) {
                  flushRetain()
                  d.delete(idrange.len)
                  if (canEarlyExit) remainingRenderIds -= idrange.len
                }
              }
              if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            }
          }
        } else if (itemsToRender == null) {
          flushRetain()
          if (retainInserts) {
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            d.retain(rawContent.length, undefined, clearedOwnAttribution())
          } else {
            d.useFormats(getCurrentFmtObj())
            d.insert(rawContent)
          }
        } else {
          const cov = modeZeroCovZero ? 0 : itemCoverage(item._client, item._clock, item.length)
          if (cov === 0) {
            if (changedFormatsCount === 0 && d.usedAttribution == null) {
              if (exactIndexValid && (walkedSteps & 511) === 64) {
                seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
              }
              pendingRetain += rawContent.length
            } else {
              exactIndexValid = false
              if (pendingRetain > 0) {
                d.useFormats(null)
                d.retain(pendingRetain)
                pendingRetain = 0
              }
              pendingStyledRetain += rawContent.length
            }
          } else if (cov === 1) {
            if (exactIndexValid) {
              if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null) {
                seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
              }
              exactIndexValid = false
            }
            flushRetain()
            if (retainInserts) {
              if (changedFormatsCount > 0) {
                d.useFormats(changedFormats)
                usingChangedFormats = true
              } else {
                d.useFormats(null)
              }
              d.retain(rawContent.length, undefined, clearedOwnAttribution())
            } else {
              d.useFormats(getCurrentFmtObj())
              d.insert(rawContent)
            }
            if (canEarlyExit) {
              remainingRenderIds -= item.length
              if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            }
          } else {
            if (exactIndexValid) {
              if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null) {
                seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
              }
              exactIndexValid = false
            }
            const rslice = itemsToRender.slice(item._client, item._clock, item.length)
            let str = rawContent
            for (let ir = 0; ir < rslice.length; ir++) {
              const idrange = rslice[ir]
              const isLast = ir === rslice.length - 1
              if (!idrange.exists) {
                if (changedFormatsCount === 0 && d.usedAttribution == null) {
                  pendingRetain += idrange.len
                } else {
                  if (pendingRetain > 0) {
                    d.useFormats(null)
                    d.retain(pendingRetain)
                    pendingRetain = 0
                  }
                  pendingStyledRetain += idrange.len
                }
                if (!isLast) str = splitStringRight(str, idrange.len)
              } else if (retainInserts) {
                flushRetain()
                if (changedFormatsCount > 0) {
                  d.useFormats(changedFormats)
                  usingChangedFormats = true
                } else {
                  d.useFormats(null)
                }
                d.retain(idrange.len, undefined, clearedOwnAttribution())
                if (!isLast) str = splitStringRight(str, idrange.len)
              } else {
                flushRetain()
                d.useFormats(getCurrentFmtObj())
                const curStr = isLast ? str : splitStringLeft(str, idrange.len)
                if (!isLast) str = splitStringRight(str, idrange.len)
                d.insert(curStr)
                if (canEarlyExit) remainingRenderIds -= idrange.len
              }
            }
            if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
          }
        }
      } else if (rawContent.constructor === ContentFormat) {
        if (renderer === null) {
          const { key, value } = /** @type {ContentFormat} */ (rawContent)
          if (itemsToRender === null) {
            if (item.deleted) continue
            if (value == null) {
              if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
            } else {
              currentFmtMap.set(key, value)
              currentFmtObj = null
            }
            if (retainInserts) {
              prevFmtMap.set(key, value)
              if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
                if (pendingStyledRetain > 0) flushRetain()
                if (usingChangedFormats) {
                  usingChangedFormats = false
                  changedFormats = cloneFormatObj(changedFormats)
                }
                delete changedFormats[key]
                changedFormatsCount--
              }
            }
          } else {
            const isRendered = itemCoverage(item._client, item._clock, 1) !== 0
            if (isRendered) {
              exactIndexValid = false
              if (canEarlyExit) remainingRenderIds -= 1
              if (item.deleted) {
                if (!retainInserts) prevFmtMap.set(key, value)
              } else {
                if (retainInserts) prevFmtMap.set(key, value)
                if (value == null) {
                  if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
                } else {
                  currentFmtMap.set(key, value)
                  currentFmtObj = null
                }
              }
              const curVal = currentFmtMap.get(key) ?? null
              const prevRaw = prevFmtMap.get(key)
              const prevVal = (prevRaw !== undefined || prevFmtMap.has(key)) ? prevRaw : null
              if (equalFormats(curVal, prevVal)) {
                if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
                  if (pendingStyledRetain > 0) flushRetain()
                  if (usingChangedFormats) {
                    usingChangedFormats = false
                    changedFormats = cloneFormatObj(changedFormats)
                  }
                  delete changedFormats[key]
                  changedFormatsCount--
                }
              } else {
                if (pendingStyledRetain > 0) flushRetain()
                if (usingChangedFormats) {
                  usingChangedFormats = false
                  changedFormats = cloneFormatObj(changedFormats)
                }
                if (changedFormatsCount === 0 || !object.hasProperty(changedFormats, key)) {
                  changedFormatsCount++
                }
                setOwnProp(changedFormats, key, curVal)
              }
              if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            } else if (!item.deleted) {
              if (value == null) {
                if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
              } else {
                currentFmtMap.set(key, value)
                currentFmtObj = null
              }
              if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
                if (pendingStyledRetain > 0) flushRetain()
                if (usingChangedFormats) {
                  usingChangedFormats = false
                  changedFormats = cloneFormatObj(changedFormats)
                }
                delete changedFormats[key]
                changedFormatsCount--
              }
              prevFmtMap.set(key, value)
              if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            }
          }
        } else {
          // format markers under a renderer flow through the shared attribution state machine;
          // fast-path unrendered unattributed markers whose key is not under an open attributed range.
          const isRend = itemsToRender == null ? true : (!modeZeroCovZero && itemCoverage(item._client, item._clock, 1) !== 0)
          const cf = /** @type {ContentFormat} */ (rawContent)
          const pUnattr = /** @type {Map<string, any>} */ (prevUnattrMap)
          if (!isRend && (pUnattr.size === 0 || !pUnattr.has(cf.key))) {
            if (!item.deleted) {
              const { key, value } = cf
              if (value == null) {
                if (currentFmtMap.size > 0 && currentFmtMap.delete(key)) currentFmtObj = null
              } else {
                currentFmtMap.set(key, value)
                currentFmtObj = null
              }
              if (/** @type {Set<string>} */ (currFmtAttrSet).size > 0) {
                /** @type {Set<string>} */ (currFmtAttrSet).delete(key)
              }
              if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
                if (pendingStyledRetain > 0) flushRetain()
                if (usingChangedFormats) {
                  usingChangedFormats = false
                  changedFormats = cloneFormatObj(changedFormats)
                }
                delete changedFormats[key]
                changedFormatsCount--
              }
              prevFmtMap.set(key, value)
            }
          } else {
            exactIndexValid = false
            const pc = /** @type {(c: AttributedContent<any>) => void} */ (processContent)
            pc(new AttributedContent(rawContent, item._clock, item.deleted, null,
              itemsToRender == null ? 1 : (isRend ? 2 : 0)))
          }
        }
      } else if (item.deleted) {
        // plain deleted content is invisible; in a change render, the ranges deleted by this
        // change emit `delete` ops — position-only, the content itself is not needed unless the
        // tombstone was GC'd and merged across non-countable `ContentFormat` markers (resolved
        // via `_prevStore` when provided by `diffDocsToDelta`).
        if (itemsToRender !== null && !modeZeroCovZero) {
          const cov = itemCoverage(item._client, item._clock, item.length)
          if (cov !== 0 && _prevStore !== null && rawContent.constructor === ContentDeleted) {
            exactIndexValid = false
            /**
             * @param {number} client
             * @param {number} rStart
             * @param {number} rEnd
             */
            const emitDeletedFromPrevStore = (client, rStart, rEnd) => {
              const prevClock = _prevStore.getClock(client)
              let c = rStart
              while (c < rEnd) {
                if (c >= prevClock) {
                  if (canEarlyExit) remainingRenderIds -= rEnd - c
                  break
                }
                if (_prevStore.skips.has(client, c)) {
                  const skipLen = _prevStore.skips.slice(client, c, rEnd - c)[0].len
                  if (canEarlyExit) remainingRenderIds -= skipLen
                  c += skipLen
                  continue
                }
                const prevStruct = _prevStore.getRaw(client, c)
                const segEnd = math.min(rEnd, prevStruct._clock + prevStruct.length)
                const segLen = segEnd - c
                if (prevStruct instanceof Item && !prevStruct.deleted) {
                  const pc = prevStruct._content
                  if (typeof pc !== 'string' && pc.constructor === ContentFormat) {
                    const { key, value } = pc
                    if (!retainInserts) prevFmtMap.set(key, value)
                    const curVal = currentFmtMap.get(key) ?? null
                    const prevRaw = prevFmtMap.get(key)
                    const prevVal = (prevRaw !== undefined || prevFmtMap.has(key)) ? prevRaw : null
                    if (equalFormats(curVal, prevVal)) {
                      if (changedFormatsCount > 0 && object.hasProperty(changedFormats, key)) {
                        if (pendingStyledRetain > 0) flushRetain()
                        if (usingChangedFormats) {
                          usingChangedFormats = false
                          changedFormats = cloneFormatObj(changedFormats)
                        }
                        delete changedFormats[key]
                        changedFormatsCount--
                      }
                    } else {
                      if (pendingStyledRetain > 0) flushRetain()
                      if (usingChangedFormats) {
                        usingChangedFormats = false
                        changedFormats = cloneFormatObj(changedFormats)
                      }
                      if (changedFormatsCount === 0 || !object.hasProperty(changedFormats, key)) {
                        changedFormatsCount++
                      }
                      setOwnProp(changedFormats, key, curVal)
                    }
                  } else if (typeof pc === 'string' || pc.isCountable()) {
                    flushRetain()
                    d.delete(segLen)
                  }
                }
                if (canEarlyExit) remainingRenderIds -= segLen
                c = segEnd
              }
            }
            if (cov === 1) {
              emitDeletedFromPrevStore(item._client, item._clock, item._clock + item.length)
            } else {
              const rslice = itemsToRender.slice(item._client, item._clock, item.length)
              for (let ir = 0; ir < rslice.length; ir++) {
                const idrange = rslice[ir]
                if (idrange.exists) {
                  emitDeletedFromPrevStore(item._client, idrange.clock, idrange.clock + idrange.len)
                }
              }
            }
            if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
          } else if (cov === 1) {
            exactIndexValid = false
            flushRetain()
            d.delete(item.length)
            if (canEarlyExit) {
              remainingRenderIds -= item.length
              if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            }
          } else if (cov === 2) {
            exactIndexValid = false
            const rslice = itemsToRender.slice(item._client, item._clock, item.length)
            for (let ir = 0; ir < rslice.length; ir++) {
              const idrange = rslice[ir]
              if (idrange.exists) {
                flushRetain()
                d.delete(idrange.len)
                if (canEarlyExit) remainingRenderIds -= idrange.len
              }
            }
            if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
          }
        }
      } else if (itemsToRender == null) {
        flushRetain()
        if (retainInserts) {
          // attribution-overlay render (e.g. `toDelta({ renderer, retainInserts: true })`):
          // existing content is retained, clearing any formerly cached own-attribution
          if (changedFormatsCount > 0) {
            d.useFormats(changedFormats)
            usingChangedFormats = true
          } else {
            d.useFormats(null)
          }
          d.retain(rawContent.getLength(), undefined, clearedOwnAttribution())
        } else {
          // full render: a plain insert of the whole item
          d.useFormats(getCurrentFmtObj())
          if (deep && rawContent.constructor === ContentType) {
            d.insert([/** @type {any} */(rawContent).type.toDelta({ renderer, deep: true })]) // full state, see above
          } else {
            d.insert(rawContent.getContent())
          }
        }
      } else {
        // change render on alive plain content: inserted ranges become inserts, everything
        // else retains (position-only). `retainInserts` (attribution-heal renders) retains
        // previously inserted content while clearing its former attribution.
        const cov = modeZeroCovZero ? 0 : itemCoverage(item._client, item._clock, item.length)
        if (cov === 0) {
          if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
            if (exactIndexValid) {
              if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null) {
                seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
              }
              exactIndexValid = false
            }
            flushRetain()
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            // @todo use current transaction instead
            d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(getOptsAll()))
            if (canEarlyExit) {
              remainingModifiedChildren--
              if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
            } else if (usePlainRendererExit) {
              remainingModifiedChildren--
            }
          } else if (changedFormatsCount === 0 && d.usedAttribution == null) {
            pendingRetain += item.length
          } else {
            exactIndexValid = false
            if (pendingRetain > 0) {
              d.useFormats(null)
              d.retain(pendingRetain)
              pendingRetain = 0
            }
            pendingStyledRetain += item.length
          }
        } else if (cov === 1) {
          if (exactIndexValid) {
            if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null) {
              seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
            }
            exactIndexValid = false
          }
          flushRetain()
          if (retainInserts) {
            if (changedFormatsCount > 0) {
              d.useFormats(changedFormats)
              usingChangedFormats = true
            } else {
              d.useFormats(null)
            }
            if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
              d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(getOptsAll()), undefined, clearedOwnAttribution())
            } else {
              d.retain(rawContent.getLength(), undefined, clearedOwnAttribution())
            }
          } else {
            d.useFormats(getCurrentFmtObj())
            if (deep && rawContent.constructor === ContentType) {
              d.insert([/** @type {any} */(rawContent).type.toDelta({ renderer, deep: true })]) // full state, see above
            } else {
              d.insert(rawContent.getContent())
            }
          }
          if (canEarlyExit) {
            remainingRenderIds -= item.length
            if (remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
          }
        } else {
          if (exactIndexValid) {
            if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null) {
              seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
            }
            exactIndexValid = false
          }
          const rslice = itemsToRender.slice(item._client, item._clock, item.length)
          let itemContent = rslice.length > 1 ? rawContent.copy() : rawContent
          for (let ir = 0; ir < rslice.length; ir++) {
            const idrange = rslice[ir]
            const c = itemContent
            if (ir !== rslice.length - 1) {
              itemContent = itemContent.splice(idrange.len)
            }
            if (!idrange.exists) {
              if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
                flushRetain()
                if (changedFormatsCount > 0) {
                  d.useFormats(changedFormats)
                  usingChangedFormats = true
                } else {
                  d.useFormats(null)
                }
                // @todo use current transaction instead
                d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(getOptsAll()))
              } else if (changedFormatsCount === 0 && d.usedAttribution == null) {
                pendingRetain += idrange.len
              } else {
                if (pendingRetain > 0) {
                  d.useFormats(null)
                  d.retain(pendingRetain)
                  pendingRetain = 0
                }
                pendingStyledRetain += idrange.len
              }
            } else if (retainInserts) {
              flushRetain()
              if (changedFormatsCount > 0) {
                d.useFormats(changedFormats)
                usingChangedFormats = true
              } else {
                d.useFormats(null)
              }
              if (rawContent.constructor === ContentType && modified?.has(/** @type {ContentType} */ (rawContent).type)) {
                // a de/re-attributed node (e.g. its insert-suggestion was accepted): clear its
                // own attribution and descend so the nested walk heals exactly the child ids
                // present in `itemsToRender` — children outside the change set keep their
                // attribution (id-scoped, never a blanket subtree clear)
                d.modify(/** @type {ContentType} */ (rawContent).type.toDelta(getOptsAll()), undefined, clearedOwnAttribution())
              } else {
                d.retain(idrange.len, undefined, clearedOwnAttribution())
              }
            } else {
              flushRetain()
              d.useFormats(getCurrentFmtObj())
              if (deep && rawContent.constructor === ContentType) {
                d.insert([/** @type {any} */(rawContent).type.toDelta({ renderer, deep: true })]) // full state, see above
              } else {
                d.insert(c.getContent())
              }
              if (canEarlyExit) remainingRenderIds -= idrange.len
            }
          }
          if (canEarlyExit && remainingRenderIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0) break
        }
      }
    } else {
      if (exactIndexValid) {
        if (walkedSteps >= 64 && changedFormatsCount === 0 && d.usedAttribution == null && !item.deleted && item.countable) {
          seedSearchMarkerFromMap(node, item, pendingRetain, currentFmtMap)
        }
        exactIndexValid = false
      }
      const rawC = item._content
      const isStr = typeof rawC === 'string'
      const r = /** @type {AbstractRenderer} */ (renderer) // mode 1 implies a renderer
      if (itemsToRender != null) {
        const iCov = itemCoverage(item._client, item._clock, item.length)
        if (iCov === 0 && plainRendererDirect && isStr) {
          const retLen = item.deleted ? r.contentLength(item) : rawC.length
          if (retLen > 0) {
            if (changedFormatsCount === 0 && d.usedAttribution == null) {
              pendingRetain += retLen
            } else {
              if (pendingRetain > 0) {
                d.useFormats(null)
                d.retain(pendingRetain)
                pendingRetain = 0
              }
              pendingStyledRetain += retLen
            }
          }
        } else {
          const content = isStr ? new ContentString(rawC) : rawC
          cs.length = 0
          if (iCov === 0) {
            const freshFormat = item.deleted && insertedItems !== null && !isStr && content.constructor === ContentFormat && insertedItems.has(item._client, item._clock)
            r.readContent(cs, item._client, item._clock, item.deleted, content, 0)
            if (freshFormat) {
              for (let i = 0; i < cs.length; i++) { cs[i].fresh = true }
            }
          } else if (iCov === 1 && !item.deleted) {
            r.readContent(cs, item._client, item._clock, false, content, 2)
          } else {
            const rslice = itemsToRender.slice(item._client, item._clock, item.length)
            // fresh content deleted by the very change being rendered gets mode 3: it renders as
            // an insert even under `retainDeletes` — the consuming state (e.g. the maintained
            // `delta` cache) has never seen it, so there is nothing to retain. Freshness is
            // decided per id range, NOT per item: structs merge across cleanups (e.g. a queued
            // transaction's render runs after an earlier finally-block merged its fresh item into
            // an older neighbor), so one item can span fresh and pre-existing ids. ContentFormat
            // markers are exempt and keep mode 0 (the retained-marker path; they never merge, so
            // the whole-item check is exact): the format state machine treats fresh-deleted
            // markers exactly like before this change rendered.
            const checkFresh = item.deleted && insertedItems !== null && (isStr || content.constructor !== ContentFormat)
            const freshFormat = item.deleted && insertedItems !== null && !isStr && content.constructor === ContentFormat && insertedItems.has(item._client, item._clock)
            let itemContent = (!isStr && rslice.length > 1) ? content.copy() : content
            const owned = isStr || rslice.length > 1
            for (let ir = 0; ir < rslice.length; ir++) {
              const idrange = rslice[ir]
              let c = itemContent
              if (ir !== rslice.length - 1) {
                itemContent = itemContent.splice(idrange.len)
              }
              if (!idrange.exists || !checkFresh) {
                r.readContent(cs, item._client, idrange.clock, item.deleted, c,
                  idrange.exists ? (freshFormat ? 0 : 2) : 0)
              } else {
                // an exists range may itself straddle fresh and pre-existing ids (ranges from
                // different sources merge in `itemsToRender`) — split it against `insertedItems`
                const fslice = insertedItems.slice(item._client, idrange.clock, idrange.len)
                let subContent = (!owned && fslice.length > 1) ? c.copy() : c
                for (let fi = 0; fi < fslice.length; fi++) {
                  const frange = fslice[fi]
                  c = subContent
                  if (fi !== fslice.length - 1) {
                    subContent = subContent.splice(frange.len)
                  }
                  r.readContent(cs, item._client, frange.clock, item.deleted, c, frange.exists ? 3 : 2)
                }
              }
            }
            if (freshFormat) {
              // fresh format markers stay on the retained path (mode 0, see `checkFresh`), but
              // the format state machine must still see their freshness: a fresh clear marker
              // that resets-to-previous ends an attributed range and must emit the per-key
              // attribution clear (`cs` is reset per item; a freshFormat item is a single
              // len-1 ContentFormat, so this marks exactly its pieces)
              for (let i = 0; i < cs.length; i++) { cs[i].fresh = true }
            }
          }
          for (let i = 0; i < cs.length; i++) {
            /** @type {(c: AttributedContent<any>) => void} */ (processContent)(cs[i])
          }
        }
      } else {
        const content = isStr ? new ContentString(rawC) : rawC
        cs.length = 0
        r.readContent(cs, item._client, item._clock, item.deleted, content, 1)
        for (let i = 0; i < cs.length; i++) {
          /** @type {(c: AttributedContent<any>) => void} */ (processContent)(cs[i])
        }
      }
    }
    if (usePlainRendererExit && remainingExitIds <= 0 && remainingModifiedChildren <= 0 && changedFormatsCount === 0 && (prevUnattrMap === null || prevUnattrMap.size === 0)) {
      if (d.usedAttribution == null) {
        break
      }
      if (!narrowPlainExit || narrowDelItems === null) {
        const remainingLiveLen = node._length - visitedLiveCountable
        if (remainingLiveLen > 0) {
          if (pendingRetain > 0) {
            d.useFormats(null)
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          pendingStyledRetain += remainingLiveLen
        }
        break
      }
    }
    walkedSteps++
  }
  if (pendingStyledRetain > 0) {
    flushRetain()
  }
}

/**
 * Accumulate all (list) children of a type and return them as an Array.
 *
 * @param {YNode} t
 * @return {Array<Item>}
 */
export const getNodeChildren = t => {
  t.doc ?? warnPrematureAccess()
  let s = t._start
  const arr = []
  while (s) {
    arr.push(s)
    s = s.right
  }
  return arr
}

/**
 * Bit layout of `YNode#_flags` Smi:
 * - bits 0..2 (`YNODE_FLAG_TYPE_REF_MASK = 7`): `_legacyTypeRef` (`0..6`)
 * - bit 3 (`YNODE_FLAG_UPDATING_MARKERS = 8`): `_updatingMarkers`
 * - bit 4 (`YNODE_FLAG_HAS_FORMATTING = 16`): `_hasFormatting`
 * - bit 5 (`YNODE_FLAG_HAS_NONCOUNTABLE = 32`): live non-ContentFormat non-countable list child integrated
 * - bit 6 (`YNODE_FLAG_HAS_UNDEF_FORMAT = 64`): synthetic `ContentFormat(key, undefined)` integrated
 * - bit 7 (`YNODE_FLAG_UNCLOSED_FORMAT = 128`): unpaired opener `ContentFormat` live in list until closer integrates
 */
const YNODE_FLAG_TYPE_REF_MASK = 7
const YNODE_FLAG_UPDATING_MARKERS = 8
const YNODE_FLAG_HAS_FORMATTING = 16
const YNODE_FLAG_HAS_UNDEF_FORMAT = 64
const YNODE_FLAG_UNCLOSED_FORMAT = 128

/**
 * Monotonic counter bumped whenever a mutation re-enters a `YNode` that already has
 * `YNODE_FLAG_UPDATING_MARKERS` set (e.g. a custom `YNode` subclass mutating its parent inside
 * `_integrate` or `applyDelta`), allowing the outermost mutator to invalidate any markers seeded
 * or shifted against a now-stale cursor position.
 */
let _reentrantMarkerEpoch = 0

/**
 * Shared read-only empty `Map` sentinel assigned to fresh/unobserved `YNode#_observers`
 * so unobserved nodes in nested trees do not retain a 152 B `Map` backing table.
 * Guarded against accidental mutation in development mode.
 *
 * @type {Map<string, Set<any>>}
 */
export const EMPTY_OBSERVERS_MAP = new Map()
if (env.getVariable('node_env') === 'development') {
  const failEmptyObservers = () => {
    throw error.create('Cannot mutate shared EMPTY_OBSERVERS_MAP sentinel')
  }
  EMPTY_OBSERVERS_MAP.set = failEmptyObservers
  EMPTY_OBSERVERS_MAP.delete = failEmptyObservers
  EMPTY_OBSERVERS_MAP.clear = failEmptyObservers
}

/**
 * Lazy auxiliary state container allocated only on `YNode`s that register `observe`/`observeDeep`,
 * materialize the live `.delta` cache, attach a custom `renderer`, or accumulate detached
 * preliminary deltas before integration.
 *
 * @typedef {{
 *   eH: EventHandler<any, Transaction> | null,
 *   dEH: EventHandler<any, Transaction> | null,
 *   delta: delta.DeltaBuilderAny | null,
 *   deltaSeq: number,
 *   renderer: AbstractRenderer | null,
 *   rendererChangeHandler: ((changes: IdSet, origin: any, local: boolean) => void) | null,
 *   prelim: delta.DeltaBuilderAny | null
 * }} YNodeAux
 */

/**
 * @param {YNode<any>} node
 * @return {YNodeAux}
 */
const ensureYNodeAux = node => {
  let aux = node._aux
  if (aux === null) {
    aux = {
      eH: null,
      dEH: null,
      delta: null,
      deltaSeq: 0,
      renderer: null,
      rendererChangeHandler: null,
      prelim: null
    }
    node._aux = aux
  }
  return aux
}

/**
 * Release `node._aux` back to `null` once all auxiliary fields are empty so detached-then-
 * integrated nodes, cleared caches, and detached listeners/renderers retain zero dead `_aux` heap.
 *
 * @param {YNode<any>} node
 */
const maybeReleaseYNodeAux = node => {
  const aux = node._aux
  if (
    aux !== null &&
    aux.eH === null &&
    aux.dEH === null &&
    aux.delta === null &&
    aux.renderer === null &&
    aux.rendererChangeHandler === null &&
    aux.prelim === null
  ) {
    node._aux = null
  }
}

/**
 * Call event listeners with an event. This will also add an event to all
 * parents (for `.observeDeep` handlers).
 *
 * @param {YNode} type
 * @param {Transaction} transaction
 * @param {YEvent<any>} event
 */
export const callTypeObservers = (type, transaction, event) => {
  const changedType = type
  if (
    transaction._changedParentTypes === null &&
    transaction._singleCptEvent === null &&
    transaction._changed === null &&
    transaction._changedType === type
  ) {
    transaction._singleCptEvent = event
  } else {
    const changedParentTypes = transaction.changedParentTypes
    // track the event unconditionally — also for deleted types: the walk carries changes inside a
    // deleted type (e.g. a suggestion-deleted tombstone that a custom renderer still renders) up to
    // the deep-event / 'delta' / cache consumers on live ancestors.
    while (true) {
      let arr = changedParentTypes.get(type)
      if (arr === undefined) {
        arr = []
        changedParentTypes.set(type, arr)
      }
      arr.push(event)
      if (type._item === null) {
        break
      }
      type = /** @type {YNode} */ (type._item.parent)
    }
  }
  // a deleted type's own observers stay silent (deleted content is invisible) — unless a
  // renderer is attached to it, which may still render the type (mirrors the fire-time rule for
  // `changedParentTypes` targets in `cleanupTransactions`).
  const aux = changedType._aux
  if (
    aux !== null &&
    aux.eH !== null &&
    aux.eH.l.length > 0 &&
    (changedType._item === null || !changedType._item.deleted || aux.renderer !== null)
  ) {
    callEventHandlerListeners(/** @type {any} */ (aux.eH), event, transaction)
  }
}

/**
 * @template {delta.DeltaConf} [DConf=any]
 * @typedef {{ delta: (delta: delta.Delta<DConf>, origin: any) => void, destroy: (type: YNode<DConf>) => void }} YNodeEvents
 */

/**
 * Abstract Yjs Type class.
 *
 * A `YNode` is a {@link https://github.com/dmonad/lib0 lib0} `RDT` ("replicated data type", see
 * `lib0/delta/rdt.js`): it emits a `'delta'` event whenever its state changes (carrying the change
 * and the origin of the transaction that caused it), accepts foreign
 * changes via {@link YNode#applyDelta}, exposes its delta {@link YNode#$delta schema}, and can be
 * torn down via {@link YNode#destroy}. This lets a `YNode` be `bind()`-ed to any other RDT (another
 * `YNode`, an in-memory delta, a DOM subtree, …). The legacy {@link YNode#observe `observe`} /
 * {@link YNode#observeDeep `observeDeep`} `YEvent` API continues to work alongside the `'delta'`
 * channel.
 *
 * @template {delta.DeltaConf} [DConf=any]
 * @extends {ObservableV2<YNodeEvents<DConf>>}
 */
export class YNode extends ObservableV2 {
  /**
   * @param {delta.DeltaConfGetName<DConf>?} name
   */
  constructor (name = null) {
    super()
    /**
     * Shared empty sentinel until the first `on()` / `once()` listener attaches.
     * @type {Map<string, Set<any>>}
     */
    this._observers = EMPTY_OBSERVERS_MAP
    /**
     * @type {delta.DeltaConfGetName<DConf>}
     */
    this.name = /** @type {delta.DeltaConfGetName<DConf>} */ (name)
    /**
     * @type {Item|null}
     */
    this._item = null
    /**
     * @type {Map<string,Item>}
     */
    this._map = EMPTY_YMAP
    /**
     * @type {Item|null}
     */
    this._start = null
    /**
     * @type {Doc|null}
     */
    this.doc = null
    this._length = 0
    /**
     * @type {Array<ArraySearchMarker>|null}
     */
    this._searchMarker = EMPTY_SEARCH_MARKERS
    /**
     * Packed Smi flags: bits 0..2 `_legacyTypeRef`, bit 3 `_updatingMarkers`, bit 4 `_hasFormatting`.
     * @type {number}
     */
    this._flags = this.name == null ? YXmlFragmentRefID : YXmlElementRefID
    /**
     * Lazy auxiliary state (`eH`, `dEH`, `delta`, `deltaSeq`, `renderer`, `rendererChangeHandler`,
     * `prelim`). `null` on 99.9%+ of unobserved, renderer-free nodes.
     * @type {YNodeAux | null}
     */
    this._aux = null
  }

  /**
   * @template {keyof YNodeEvents<DConf> & string} NAME
   * @template {YNodeEvents<DConf>[NAME]} F
   * @param {NAME} name
   * @param {F} f
   * @return {F}
   */
  on (name, f) {
    let obs = this._observers
    if (obs === EMPTY_OBSERVERS_MAP) {
      obs = new Map()
      this._observers = obs
    }
    let listeners = obs.get(name)
    if (listeners === undefined) {
      listeners = new Set()
      obs.set(name, listeners)
    }
    listeners.add(f)
    return f
  }

  /**
   * @template {keyof YNodeEvents<DConf> & string} NAME
   * @param {NAME} name
   * @param {YNodeEvents<DConf>[NAME]} f
   */
  off (name, f) {
    const obs = this._observers
    if (obs === EMPTY_OBSERVERS_MAP) {
      return
    }
    const listeners = obs.get(name)
    if (listeners !== undefined) {
      listeners.delete(f)
      if (listeners.size === 0) {
        obs.delete(name)
        if (obs.size === 0) {
          this._observers = EMPTY_OBSERVERS_MAP
        }
      }
    }
  }

  /**
   * @template {keyof YNodeEvents<DConf> & string} NAME
   * @param {NAME} name
   * @param {Parameters<YNodeEvents<DConf>[NAME]>} args
   */
  emit (name, args) {
    const obs = this._observers
    if (obs === EMPTY_OBSERVERS_MAP) {
      return
    }
    const listeners = obs.get(name)
    if (listeners === undefined || listeners.size === 0) {
      return
    }
    if (listeners.size === 1) {
      const f = listeners.values().next().value
      f(...args)
      return
    }
    const fns = array.from(listeners)
    for (let i = 0; i < fns.length; i++) {
      const f = fns[i]
      f(...args)
    }
  }

  /** @return {number} */
  get _legacyTypeRef () {
    return this._flags & YNODE_FLAG_TYPE_REF_MASK
  }

  /** @param {number} v */
  set _legacyTypeRef (v) {
    this._flags = (this._flags & ~YNODE_FLAG_TYPE_REF_MASK) | (v & YNODE_FLAG_TYPE_REF_MASK)
  }

  /** @return {boolean} */
  get _updatingMarkers () {
    return (this._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
  }

  /** @param {boolean} v */
  set _updatingMarkers (v) {
    if (v) {
      this._flags |= YNODE_FLAG_UPDATING_MARKERS
    } else {
      this._flags &= ~YNODE_FLAG_UPDATING_MARKERS
    }
  }

  /** @return {boolean} */
  get _hasFormatting () {
    return (this._flags & YNODE_FLAG_HAS_FORMATTING) !== 0
  }

  /** @param {boolean} v */
  set _hasFormatting (v) {
    if (v) {
      this._flags |= YNODE_FLAG_HAS_FORMATTING
    } else {
      this._flags &= ~YNODE_FLAG_HAS_FORMATTING
    }
  }

  /** @return {EventHandler<YEvent<DeltaToYNode<DConf>>, Transaction> | null} */
  get _eH () {
    return this._aux !== null ? this._aux.eH : null
  }

  /** @param {EventHandler<YEvent<DeltaToYNode<DConf>>, Transaction> | null} v */
  set _eH (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.eH = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).eH = v
    }
  }

  /** @return {EventHandler<YEvent<DConf>, Transaction> | null} */
  get _dEH () {
    return this._aux !== null ? this._aux.dEH : null
  }

  /** @param {EventHandler<YEvent<DConf>, Transaction> | null} v */
  set _dEH (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.dEH = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).dEH = v
    }
  }

  /** @return {delta.DeltaBuilderAny | null} */
  get _delta () {
    return this._aux !== null ? this._aux.delta : null
  }

  /** @param {delta.DeltaBuilderAny | null} v */
  set _delta (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.delta = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).delta = v
    }
  }

  /** @return {number} */
  get _deltaSeq () {
    return this._aux !== null ? this._aux.deltaSeq : 0
  }

  /** @param {number} v */
  set _deltaSeq (v) {
    if (v === 0) {
      if (this._aux !== null) {
        this._aux.deltaSeq = 0
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).deltaSeq = v
    }
  }

  /** @return {AbstractRenderer | null} */
  get _renderer () {
    return this._aux !== null ? this._aux.renderer : null
  }

  /** @param {AbstractRenderer | null} v */
  set _renderer (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.renderer = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).renderer = v
    }
  }

  /** @return {((changes: IdSet, origin: any, local: boolean) => void) | null} */
  get _rendererChangeHandler () {
    return this._aux !== null ? this._aux.rendererChangeHandler : null
  }

  /** @param {((changes: IdSet, origin: any, local: boolean) => void) | null} v */
  set _rendererChangeHandler (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.rendererChangeHandler = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).rendererChangeHandler = v
    }
  }

  /** @return {delta.DeltaBuilderAny | null} */
  get _prelim () {
    return this._aux !== null ? this._aux.prelim : null
  }

  /** @param {delta.DeltaBuilderAny | null} v */
  set _prelim (v) {
    if (v === null) {
      if (this._aux !== null) {
        this._aux.prelim = null
        maybeReleaseYNodeAux(this)
      }
    } else {
      ensureYNodeAux(this).prelim = v
    }
  }

  /**
   * Schema of the deltas this type produces — part of the lib0 `RDT` interface.
   *
   * @type {s.Schema<delta.Delta<DConf>>}
   */
  get $delta () {
    return /** @type {any} */ (delta.$deltaAny)
  }

  /**
   * The deep delta of this type (the full nested content tree, children rendered as their own
   * deltas).
   *
   * The returned value is the type's **live** maintained cache: it is materialized on first access
   * and then kept current on every event fired on this type (and re-diffed by
   * {@link YNode#useRenderer}), so a reference held across edits keeps updating in place. Clone it
   * (e.g. `type.delta.clone()`) if you need a stable snapshot, and call {@link YNode#clearCache} to
   * drop the cache.
   *
   * Consider the returned delta **done** — it must not be edited from the outside. It is
   * deliberately typed as a `Delta` (not a `DeltaBuilder`) so the mutating builder API is not
   * reachable; editing it anyway would corrupt the cache without changing the CRDT. The proper way
   * to change this type is {@link YNode#applyDelta}.
   *
   * @type {delta.Delta<DConf>}
   */
  get delta () {
    let aux = this._aux
    if (aux === null || aux.delta === null) {
      const rendered = this._renderDelta()
      aux = ensureYNodeAux(this)
      aux.delta = rendered
      aux.deltaSeq = this.doc !== null
        ? (this.doc._transaction !== null ? -this.doc._transaction._seq : this.doc._txSeq)
        : 0
    } else if (aux.deltaSeq < 0 && this.doc !== null && this.doc._transaction === null) {
      this._syncDeltaCache(this.doc._txSeq)
    }
    return /** @type {any} */ (aux.delta)
  }

  /**
   * Re-synchronize an existing live `_delta` cache in place via `delta.diff` + `apply` so held
   * references remain live and fingerprint memos remain valid after a mid-transaction read.
   *
   * @param {number} seq
   */
  _syncDeltaCache (seq) {
    const aux = this._aux
    if (aux !== null && aux.delta !== null) {
      const fresh = this._renderDelta()
      const patch = /** @type {any} */ (delta.diff(/** @type {any} */ (aux.delta), /** @type {any} */ (fresh)))
      if (!patch.isEmpty()) {
        aux.delta.apply(patch)
      }
      aux.deltaSeq = seq
    }
  }

  /**
   * Render the full deep current state into a fresh `isFinal` builder (so subsequent `.apply`s of
   * deep changes update content in place). Uses this type's active renderer.
   *
   * @return {delta.DeltaBuilderAny}
   */
  _renderDelta () {
    const state = /** @type {delta.DeltaBuilderAny} */ (delta.create(this.name))
    state.isFinal = true
    state.apply(this.toDelta({ deep: true }))
    return state
  }

  /**
   * Discard the cached deep delta backing {@link YNode#delta}.
   *
   * After `delta` is first accessed, the cache is updated on every event fired on this type (and
   * re-diffed by {@link YNode#useRenderer}). Call this to drop it — e.g. to reclaim memory, or to
   * force an exact recomputation after editing while a non-base renderer is active (the incremental
   * updates can drift from a fresh deep render in that case).
   */
  clearCache () {
    const aux = this._aux
    if (aux !== null) {
      aux.delta = null
      aux.deltaSeq = 0
      maybeReleaseYNodeAux(this)
    }
  }

  /**
   * Change the default renderer used by this type. After calling `useRenderer(renderer)`, the
   * `toDelta`, `applyDelta`, and event methods all use `renderer` whenever no explicit renderer is
   * passed (an explicit `{ renderer }` argument still overrides it per call).
   *
   * If the deep-delta cache ({@link YNode#delta}) is being maintained, or a `'delta'` listener is
   * attached, the content is re-rendered with the new renderer and the difference is emitted on the
   * `'delta'` channel only (a renderer switch is not a CRDT change, so no `YEvent` is produced, and
   * the emitted origin is `null` as no transaction is involved).
   *
   * @param {AbstractRenderer?} renderer - `null` detaches: content renders as-is again
   * @return {this}
   */
  useRenderer (renderer) {
    const prev = this._aux !== null ? this._aux.renderer : null
    if (renderer === prev) return this
    if (this._aux !== null && this._aux.rendererChangeHandler !== null) {
      /** @type {AbstractRenderer} */ (prev).off('change', this._aux.rendererChangeHandler)
      this._aux.rendererChangeHandler = null
    }
    if (renderer !== null) {
      const aux = ensureYNodeAux(this)
      if (aux.rendererChangeHandler === null) {
        // attribution corrections (e.g. accepting a suggestion) reach the renderer without a Y
        // transaction on this doc — subscribe so the RDT surface (maintained cache + 'delta'
        // channel) stays current. Without a renderer there are no attributions, hence no
        // subscription. Not gated on `renderer !== prev`: after `destroy()` the handler is removed
        // while `_renderer` keeps pointing at the renderer, so re-activating with the same renderer
        // must re-subscribe.
        aux.rendererChangeHandler = (changes, origin) => typeApplyRendererChange(this, changes, origin)
        renderer.on('change', aux.rendererChangeHandler)
      }
    }
    const hasDeltaListeners = this._observers !== EMPTY_OBSERVERS_MAP && (this._observers.get('delta')?.size ?? 0) > 0
    const curDelta = this._aux !== null ? this._aux.delta : null
    if (curDelta !== null || hasDeltaListeners) {
      const oldState = curDelta ?? this._renderDelta()
      if (renderer !== null) {
        ensureYNodeAux(this).renderer = renderer
      } else if (this._aux !== null) {
        this._aux.renderer = null
      }
      const newState = this._renderDelta()
      if (this._aux !== null && this._aux.delta !== null) {
        this._aux.delta = newState
        this._aux.deltaSeq = this.doc !== null
          ? (this.doc._transaction !== null ? -this.doc._transaction._seq : this.doc._txSeq)
          : 0
      }
      if (hasDeltaListeners) {
        const d = /** @type {any} */ (delta.diff(/** @type {any} */ (oldState), /** @type {any} */ (newState)))
        if (!d.isEmpty()) this.emit('delta', [d, null])
      }
    } else {
      if (renderer !== null) {
        ensureYNodeAux(this).renderer = renderer
      } else if (this._aux !== null) {
        this._aux.renderer = null
      }
    }
    if (renderer === null) {
      maybeReleaseYNodeAux(this)
    }
    return this
  }

  /**
   * Tear down this type as an `RDT`: emit the `'destroy'` event, unregister all `'delta'` /
   * `'destroy'` listeners, and reset the RDT surface (active renderer detached, the
   * maintained {@link YNode#delta} cache dropped). The CRDT content and the
   * `observe`/`observeDeep` handlers are left untouched — this only releases the RDT/binding
   * observers. Without the reset, a still-materialized cache would keep being maintained through
   * the transaction path but no longer receive the renderer's attribution corrections — reading
   * `delta` after `destroy()` would silently drift. Re-activating is fully supported:
   * `useRenderer(renderer)` re-subscribes and `delta` re-materializes.
   */
  destroy () {
    const aux = this._aux
    if (aux !== null) {
      if (aux.rendererChangeHandler !== null) {
        /** @type {AbstractRenderer} */ (aux.renderer).off('change', aux.rendererChangeHandler)
        aux.rendererChangeHandler = null
      }
      aux.renderer = null
      aux.delta = null
      aux.deltaSeq = 0
      maybeReleaseYNodeAux(this)
    }
    if (this._observers !== EMPTY_OBSERVERS_MAP || this.emit !== _defaultYNodeEmit) {
      try {
        this.emit('destroy', [this])
      } finally {
        this._observers = EMPTY_OBSERVERS_MAP
      }
    }
  }

  /**
   * @template {delta.DeltaConf} DC
   * @param {delta.Delta<DC>} d
   * @return {YNode<DC>}
   */
  static from (d) {
    const yt = new YNode(d.name)
    yt.applyDelta(d)
    return yt
  }

  get length () {
    this.doc ?? warnPrematureAccess()
    return this._length
  }

  /**
   * Returns a fresh delta that can be used to change this YNode.
   * @type {delta.DeltaBuilder<DeltaToYNode<DConf>>}
   */
  get change () {
    return /** @type {any} */ (delta.create())
  }

  /**
   * @return {YNode<any>?}
   */
  get parent () {
    return /** @type {YNode<any>?} */ (this._item ? this._item.parent : null)
  }

  /**
   * Integrate this type into the Yjs instance.
   *
   * * Save this struct in the os
   * * This type is sent to other client
   * * Observer functions are fired
   *
   * @param {Doc} y The Yjs instance
   * @param {Item|null} item
   */
  _integrate (y, item) {
    this.doc = y
    this._item = item
    const aux = this._aux
    if (aux !== null && aux.prelim !== null) {
      const prelim = aux.prelim
      aux.prelim = null
      maybeReleaseYNodeAux(this)
      this.applyDelta(prelim)
    }
  }

  /**
   * @return {YNode<DConf>}
   */
  _copy () {
    const ynode = new YNode(this.name)
    ynode._flags = (ynode._flags & ~YNODE_FLAG_TYPE_REF_MASK) | (this._flags & YNODE_FLAG_TYPE_REF_MASK)
    return ynode
  }

  /**
   * Internal bridge for `RelativePosition` to query/populate `ArraySearchMarker`s without
   * creating a circular import between `RelativePosition.js` and `ynode.js`.
   *
   * @param {number} index
   * @return {ArraySearchMarker | null}
   */
  _findMarker (index) {
    return findMarker(this, index)
  }

  /**
   * Refresh an existing `ArraySearchMarker`'s LRU timestamp.
   *
   * @param {ArraySearchMarker} marker
   */
  _refreshMarker (marker) {
    refreshMarkerTimestamp(marker)
  }

  /**
   * Seed a single unformatted `ArraySearchMarker` at an already-verified `(item, index)` pair,
   * enforcing the same `this._length / maxSearchMarker` spacing guard and LRU eviction policy
   * as `findMarker`. Caller guarantees `!this._hasFormatting` and `index` is the exact
   * countable offset of `item`.
   *
   * @param {Item} item
   * @param {number} index
   */
  _seedSearchMarker (item, index) {
    const searchMarker = this._searchMarker
    if ((this._flags & (YNODE_FLAG_HAS_FORMATTING | YNODE_FLAG_UPDATING_MARKERS | YNODE_FLAG_UNCLOSED_FORMAT)) !== 0 || searchMarker === null || item.deleted || !item.countable || item.marker) {
      return
    }
    if (searchMarker === EMPTY_SEARCH_MARKERS) {
      this._searchMarker = [new ArraySearchMarker(item, index, null)]
      return
    }
    /** @type {ArraySearchMarker | null} */
    let nearest = null
    let nearestDist = this._length / maxSearchMarker
    for (let i = 0; i < searchMarker.length; i++) {
      const m = searchMarker[i]
      const dist = math.abs(m.index - index)
      if (dist < nearestDist) {
        nearestDist = dist
        nearest = m
      }
    }
    if (nearest !== null) {
      overwriteMarker(nearest, item, index, null)
    } else {
      markPosition(searchMarker, item, index, null)
    }
  }

  /**
   * Creates YEvent and calls all type observers.
   * Must be implemented by each type.
   *
   * @param {Transaction} transaction
   * @param {Set<null|string>} parentSubs Keys changed on this type. `null` if list was modified.
   */
  _callObserver (transaction, parentSubs) {
    const event = new YEvent(/** @type {any} */ (this), transaction, parentSubs)
    callTypeObservers(/** @type {any} */ (this), transaction, event)
    // Note: the RDT `'delta'` channel (and the deep-delta cache) is driven in the transaction
    // cleanup's `changedParentTypes` loop (see Transaction.js) so it bubbles to ancestors like
    // `observeDeep`, not here where only the directly-changed type is visible.
    // Note: `_searchMarker` is maintained incrementally by `Item#integrate` / `Item#delete` on
    // remote changes (and by `updateMarkerChanges`/`evictMarkersInRange` on local edits), so
    // live remote keystrokes and undo/redo preserve marker locality without wiping all markers.
    // If a remote change happened, we try to cleanup potential formatting duplicates.
    if (!transaction.local && (this._flags & YNODE_FLAG_HAS_FORMATTING) !== 0) {
      transaction._needFormattingCleanup = true
    }
  }

  /**
   * Observe all events that are created on this type.
   *
   * @template {(target: YEvent<DeltaToYNode<DConf>>, tr: Transaction) => void} F
   * @param {F} f Observer function
   * @return {F}
   */
  observe (f) {
    const aux = ensureYNodeAux(this)
    if (aux.eH === null) {
      aux.eH = createEventHandler()
    }
    addEventHandlerListener(aux.eH, f)
    return f
  }

  /**
   * Observe all events that are created by this type and its children.
   *
   * @template {function(YEvent<DConf>,Transaction):void} F
   * @param {F} f Observer function
   * @return {F}
   */
  observeDeep (f) {
    const aux = ensureYNodeAux(this)
    if (aux.dEH === null) {
      aux.dEH = createEventHandler()
    }
    addEventHandlerListener(aux.dEH, f)
    return f
  }

  /**
   * Unregister an observer function.
   *
   * @param {(type:YEvent<DeltaToYNode<DConf>>,tr:Transaction)=>void} f Observer function
   */
  unobserve (f) {
    const aux = this._aux
    if (aux === null || aux.eH === null) {
      console.error('[yjs] Tried to remove event handler that doesn\'t exist.')
    } else {
      removeEventHandlerListener(aux.eH, f)
      if (aux.eH.l.length === 0) {
        aux.eH = null
        maybeReleaseYNodeAux(this)
      }
    }
  }

  /**
   * Unregister an observer function.
   *
   * @param {function(YEvent<DConf>,Transaction):void} f Observer function
   */
  unobserveDeep (f) {
    const aux = this._aux
    if (aux === null || aux.dEH === null) {
      console.error('[yjs] Tried to remove event handler that doesn\'t exist.')
    } else {
      removeEventHandlerListener(aux.dEH, f)
      if (aux.dEH.l.length === 0) {
        aux.dEH = null
        maybeReleaseYNodeAux(this)
      }
    }
  }

  /**
   * Render the difference to another ydoc (which can be empty) and highlight the differences with
   * attributions.
   *
   * Note that deleted content that was not deleted in prevYdoc is rendered as an insertion with the
   * attribution `{ isDeleted: true, .. }`.
   *
   * @template {boolean} [Deep=false]
   *
   * @param {Object} [opts]
   * @param {AbstractRenderer?} [opts.renderer] - renders the content (with attributions); defaults to this type's active renderer (see {@link YNode#useRenderer}), i.e. `null` (render as-is) unless changed
   * @param {IdSet?} [opts.itemsToRender] - render only the change made up of these ids instead of the full state. Leave churn out (ids both inserted and deleted by the change — list rendering would emit deletes for content the consuming state never held) and pass the change's inserts as `insertedItems`
   * @param {boolean} [opts.retainInserts] - if true, retain rendered inserts with attributions
   * @param {boolean} [opts.retainDeletes] - if true, retain rendered+attributed deletes only
   * @param {IdSet?} [opts.insertedItems] - ids inserted by the change being rendered; content that is both in `insertedItems` and deleted renders as a *fresh* insert even under `retainDeletes` (it was never part of the consuming state). It also identifies churn for map keys: a key overwritten and then deleted by the change has a churn item as its latest value, and `insertedItems` lets the render step over it to the deleted earlier value and emit the `deleteAttr` (a step bounded by the change, never a walk of the key's history). Without `insertedItems` that `deleteAttr` is missed unless the tombstones already merged into one item
   * @param {Map<YNode,Set<string|null>>|null} [opts.modified] - set of types that should be rendered as modified children
   * @param {Deep} [opts.deep] - render child types as delta
   * @param {StructStore?} [opts._prevStore] - internal: baseline store used by `diffDocsToDelta(..., { renderer: null })` to recover pre-GC format/countability boundaries on `ContentDeleted` tombstones
   * @param {boolean} [opts._splitRender] - internal: true when `YEvent#getDelta` provides disjoint `_liveSet` and `_delSet` for an unmodified post-transaction snapshot
   * @param {IdSet?} [opts._liveSet] - internal: live-only render `IdSet` (`I \ D`) paired with `_splitRender`
   * @param {IdSet?} [opts._delSet] - internal: deleted-only render `IdSet` (`D \ I`) paired with `_splitRender`
   * @param {Set<YNode<any>>?} [opts._modifiedParents] - internal: set of direct parents of entries in `modified` (for O(1) leaf skip)
   * @param {boolean} [opts._itemsSubsetOfAttributed] - internal: true when `itemsToRender ⊆ renderer.attributed` (e.g. `diffDocsToDelta`)
   * @return {Deep extends true ? delta.Delta<DConf> : delta.Delta<DeltaConfDeltaToYNode<DConf>>} The Delta representation of this type.
   *
   * @public
   */
  toDelta (opts) {
    const defaultRenderer = this._aux !== null ? this._aux.renderer : null
    if (opts === undefined) {
      if (defaultRenderer === null) {
        return /** @type {any} */ (toDeltaFullPlain(this, false))
      }
      opts = {}
    }
    const { renderer = defaultRenderer, itemsToRender = null, retainInserts = false, retainDeletes = false, insertedItems = null, deep = false, _prevStore = null, _splitRender = false, _liveSet = null, _delSet = null, _modifiedParents = null, _itemsSubsetOfAttributed = false } = opts
    const { modified = (deep && itemsToRender) ? computeModifiedFromItems(/** @type {Doc} */ (this.doc).store, itemsToRender) : null } = opts
    if (itemsToRender === null && !retainInserts && _prevStore === null && modified === null) {
      if (renderer === null) {
        return /** @type {any} */ (toDeltaFullPlain(this, deep))
      }
      if (!retainDeletes) {
        if (isPlainAttributionsRenderer(renderer)) {
          return /** @type {any} */ (toDeltaFullAttributions(this, renderer, deep, new AttributionsRenderCtx(renderer)))
        }
        if (isPlainDiffRenderer(renderer)) {
          return /** @type {any} */ (toDeltaFullDiff(this, renderer, deep, new DiffRenderCtx(renderer)))
        }
      }
    }
    // change-scoped render (`itemsToRender` given): a type that is neither in `modified` nor itself
    // inserted by the change holds nothing of the change — render no attrs instead of falling back
    // to "render all" (which would re-emit every attr as a `setAttr`, with nested values rendered
    // change-scoped, i.e. partial). A type whose own item is in the change set is a fresh insert
    // and must render in full; `transaction.changed` never lists types created in that transaction.
    const renderAttrs = modified?.get(this) || ((modified !== null && itemsToRender !== null && !(this._item !== null && itemsToRender.has(this._item._client, this._item._clock + this._item.length - 1))) ? emptyAttrSet : null)
    const renderChildren = modified == null || !modified.has(this) || /** @type {Set<string|null>} */ (modified.get(this)).has(null)
    /**
     * @type {delta.DeltaBuilderAny}
     */
    const d = /** @type {any} */ (delta.create(this.name))
    /** @type {any} */
    let optsAll = null
    // opts has been re-computed - do not use opts after this point!
    if (this._map.size > 0) {
      const oa = optsAll ?? (optsAll = object.assign({}, opts, { renderer, modified }))
      nodeMapGetDelta(d, /** @type {any} */ (this), renderAttrs, renderer, deep, modified, itemsToRender, oa, oa)
    }
    if (renderChildren) {
      if (renderer === null && !retainInserts && _prevStore === null) {
        if ((this._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
          renderUnformattedChildren(this, d, itemsToRender, deep, modified, opts, optsAll, _splitRender, _liveSet, _delSet, _modifiedParents)
        } else if (itemsToRender === null) {
          renderFormattedFull(this, d, deep)
        } else {
          renderFormattedPlainChange(this, d, opts, optsAll, itemsToRender, _splitRender, _liveSet, _delSet, deep, modified, _modifiedParents)
        }
      } else {
        renderFormattedChildren(this, d, opts, optsAll, renderer, itemsToRender, retainInserts, retainDeletes, insertedItems, deep, modified, _prevStore, _itemsSubsetOfAttributed, _modifiedParents)
      }
    }
    return /** @type {any} */ (d.done(false))
  }

  /**
   * Zero-`IdSet`, zero-`Map` change delta fast path invoked by `YEvent#getDelta` when a transaction
   * only inserted a single contiguous range `[clock, clock + len)` for `client` into this `YNode`'s
   * child list with `renderer === null`, no deletes, and no `ContentFormat` changes (handles both
   * unformatted and formatted `YNode`s by initializing `currentFormats` from `ArraySearchMarker`).
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @param {boolean} deep
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleInsert (client, clock, len, deep) {
    if (this.toDelta !== YNode.prototype.toDelta) {
      return null
    }
    /** @type {delta.DeltaBuilderAny} */
    const d = /** @type {any} */ (delta.create(this.name))
    let startItem = this._start
    if (startItem === null || len <= 0) {
      return /** @type {any} */ (d.done(false))
    }
    const hasFormatting = (this._flags & YNODE_FLAG_HAS_FORMATTING) !== 0
    let remainingRenderIds = len
    let pendingRetain = 0
    /** @type {delta.Formats | null} */
    let currentFormats = null
    let usingCurrentFormats = false
    let dHasFormats = false
    if (findChangeRenderStartSingle(this, client, clock, len)) {
      const localIds = _crsLocalIds
      const sm = _crsMarker
      _crsMarker = null
      if (localIds === 0) {
        return /** @type {any} */ (d.done(false))
      }
      remainingRenderIds = localIds
      if (sm !== null) {
        refreshMarkerTimestamp(sm)
        startItem = sm.p
        pendingRetain = sm.index
        if (hasFormatting && sm.formats !== null && sm.formats.size > 0) {
          currentFormats = {}
          _initFmtTarget = currentFormats
          try {
            sm.formats.forEach(_copyMarkerFmt)
          } finally {
            _initFmtTarget = null
          }
        }
      }
    }
    const singleEnd = clock + len
    let walkedSteps = 0
    let exactIndexValid = true
    for (let item = /** @type {Item | null} */ (startItem); item !== null; item = item.right) {
      if (item.deleted) {
        if (item._client === client && item._clock < singleEnd && item._clock + item.length > clock) {
          exactIndexValid = false
          const ovStart = item._clock > clock ? item._clock : clock
          const ovEnd = item._clock + item.length < singleEnd ? item._clock + item.length : singleEnd
          const delLen = ovEnd - ovStart
          if (pendingRetain > 0) {
            if (dHasFormats) {
              d.useFormats(null)
              dHasFormats = false
              usingCurrentFormats = false
            }
            d.retain(pendingRetain)
            pendingRetain = 0
          }
          d.delete(delLen)
          remainingRenderIds -= delLen
          if (remainingRenderIds <= 0) break
        }
        walkedSteps++
        continue
      }
      const rawContent = item._content
      if (hasFormatting && typeof rawContent !== 'string' && rawContent.constructor === ContentFormat) {
        const { key, value } = /** @type {ContentFormat} */ (rawContent)
        if (usingCurrentFormats) {
          currentFormats = cloneFormatObj(/** @type {delta.Formats} */ (currentFormats))
          usingCurrentFormats = false
        }
        if (value == null) {
          if (currentFormats !== null) delete currentFormats[key]
        } else {
          if (currentFormats === null) currentFormats = {}
          setOwnProp(currentFormats, key, value)
        }
        walkedSteps++
        continue
      }
      const itemEnd = item._clock + item.length
      if (item._client !== client || item._clock >= singleEnd || itemEnd <= clock) {
        pendingRetain += typeof rawContent === 'string' ? rawContent.length : item.length
        walkedSteps++
        continue
      }
      if (exactIndexValid) {
        if (walkedSteps >= 64) {
          seedSearchMarkerInternal(this, item, pendingRetain, currentFormats)
        }
        exactIndexValid = false
      }
      if (item._clock >= clock && itemEnd <= singleEnd) {
        if (pendingRetain > 0) {
          if (dHasFormats) {
            d.useFormats(null)
            dHasFormats = false
            usingCurrentFormats = false
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        if (currentFormats !== null) {
          d.useFormats(currentFormats)
          dHasFormats = true
          usingCurrentFormats = true
        } else if (dHasFormats) {
          d.useFormats(null)
          dHasFormats = false
          usingCurrentFormats = false
        }
        if (typeof rawContent === 'string') {
          d.insert(rawContent)
        } else if (deep && rawContent.constructor === ContentType) {
          d.insert([/** @type {ContentType} */(rawContent).type.toDelta({ renderer: null, deep: true })])
        } else {
          d.insert(rawContent.getContent())
        }
        remainingRenderIds -= item.length
        if (remainingRenderIds <= 0) break
      } else {
        const ovStart = item._clock > clock ? item._clock : clock
        const ovEnd = itemEnd < singleEnd ? itemEnd : singleEnd
        const preLen = ovStart - item._clock
        const midLen = ovEnd - ovStart
        const postLen = itemEnd - ovEnd
        if (preLen > 0) {
          pendingRetain += preLen
        }
        if (pendingRetain > 0) {
          if (dHasFormats) {
            d.useFormats(null)
            dHasFormats = false
            usingCurrentFormats = false
          }
          d.retain(pendingRetain)
          pendingRetain = 0
        }
        if (currentFormats !== null) {
          d.useFormats(currentFormats)
          dHasFormats = true
          usingCurrentFormats = true
        } else if (dHasFormats) {
          d.useFormats(null)
          dHasFormats = false
          usingCurrentFormats = false
        }
        if (typeof rawContent === 'string') {
          let str = preLen > 0 ? splitStringRight(rawContent, preLen) : rawContent
          if (postLen > 0) str = splitStringLeft(str, midLen)
          d.insert(str)
        } else if (deep && rawContent.constructor === ContentType) {
          d.insert([/** @type {ContentType} */(rawContent).type.toDelta({ renderer: null, deep: true })])
        } else {
          let c = rawContent.copy()
          if (preLen > 0) c = c.splice(preLen)
          if (postLen > 0) c.splice(midLen)
          d.insert(c.getContent())
        }
        remainingRenderIds -= midLen
        if (remainingRenderIds <= 0) break
        if (postLen > 0) {
          pendingRetain += postLen
        }
      }
      walkedSteps++
    }
    return /** @type {any} */ (d.done(false))
  }

  /**
   * Zero-`IdSet`, zero-`Map` ancestor fast path for `YEvent#getDelta({ renderer: null, deep: true })`
   * when a transaction only inserted a single contiguous range `[clock, clock + len)` into a
   * descendant `YNode` `leaf` with no deletes and no `ContentFormat` changes, and every ancestor
   * hop from `leaf` up to `this` is a live, pre-existing list child (`parentSub === null`).
   * Returns `null` if any hop requires fallback to full `toDelta`.
   *
   * @param {YNode<any>} leaf
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleInsertNested (leaf, client, clock, len) {
    if (this.toDelta !== YNode.prototype.toDelta || leaf.toDelta !== YNode.prototype.toDelta) {
      return null
    }
    const singleEnd = clock + len
    if (this._item !== null && this._item._client === client && this._item._clock >= clock && this._item._clock < singleEnd) {
      return null
    }
    const leafItem = leaf._item
    if (
      leafItem === null ||
      leafItem.deleted ||
      leafItem.parentSub !== null ||
      (leafItem._client === client && leafItem._clock >= clock && leafItem._clock < singleEnd)
    ) {
      return null
    }
    if (leafItem.parent === this) {
      const idx = findListItemIndex(this, leafItem)
      if (idx < 0) return null
      const childDelta = leaf._toDeltaSingleInsert(client, clock, len, true)
      if (childDelta === null) return null
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(this.name))
      if (idx > 0) d.retain(idx)
      d.modify(childDelta)
      return /** @type {any} */ (d.done(false))
    }
    /** @type {Array<Item>} */
    const chain = [leafItem]
    let curParent = leafItem.parent
    while (curParent !== this) {
      if (!(curParent instanceof YNode) || curParent.toDelta !== YNode.prototype.toDelta || chain.length >= 16) {
        return null
      }
      const it = curParent._item
      if (
        it === null ||
        it.deleted ||
        it.parentSub !== null ||
        (it._client === client && it._clock >= clock && it._clock < singleEnd)
      ) {
        return null
      }
      chain.push(it)
      curParent = it.parent
    }
    /** @type {Array<number>} */
    const indices = new Array(chain.length)
    for (let i = 0; i < chain.length; i++) {
      const hopItem = chain[i]
      const anc = /** @type {YNode<any>} */ (hopItem.parent)
      const idx = findListItemIndex(anc, hopItem)
      if (idx < 0) return null
      indices[i] = idx
    }
    let childDelta = leaf._toDeltaSingleInsert(client, clock, len, true)
    if (childDelta === null) return null
    for (let i = 0; i < chain.length; i++) {
      const anc = /** @type {YNode<any>} */ (chain[i].parent)
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(anc.name))
      const idx = indices[i]
      if (idx > 0) d.retain(idx)
      d.modify(childDelta)
      childDelta = /** @type {any} */ (d.done(false))
    }
    return childDelta
  }

  /**
   * Zero-`IdSet`, zero-`Map` change-delta fast path invoked by `YEvent#getDelta` when a pure
   * delete transaction (`renderer === null`, zero inserts, zero `ContentFormat` changes) deleted a
   * single contiguous countable range `[clock, clock + len)` inside a single `Item` belonging to
   * this `YNode`'s child list. Returns `null` if fallback to full `toDelta` is required (e.g.
   * multi-item delete, GC'd `ContentDeleted`, or custom `toDelta` override).
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleDelete (client, clock, len) {
    if (this.toDelta !== YNode.prototype.toDelta || this.doc === null || len <= 0) {
      return null
    }
    const structs = this.doc.store.clients.get(client)
    if (structs === undefined || structs.length === 0) {
      return null
    }
    const last = structs[structs.length - 1]
    if (clock < structs[0]._clock || clock + len > last._clock + last.length) {
      return null
    }
    const s = structs[findIndexSS(structs, clock)]
    if (!s.isItem || s._clock > clock || clock + len > s._clock + s.length) {
      return null
    }
    const item = /** @type {Item} */ (s)
    if (item.parent !== this || item.parentSub !== null || (item.info & 6) !== 6) {
      return null
    }
    const offset = findListItemIndex(this, item)
    if (offset < 0) {
      return null
    }
    /** @type {delta.DeltaBuilderAny} */
    const d = /** @type {any} */ (delta.create(this.name))
    if (offset > 0) d.retain(offset)
    d.delete(len)
    return /** @type {any} */ (d.done(false))
  }

  /**
   * Zero-`IdSet`, zero-`Map` nested deep change-delta fast path for `YEvent#getDelta({ deep: true })`
   * when a pure delete transaction deleted a single contiguous countable range inside a descendant
   * `YNode` `leaf` with no inserts and no `ContentFormat` changes. Supports both list hops
   * (`d.retain(idx).modify(childDelta)`) and map-attr hops (`d.modifyAttr(parentSub, childDelta)`).
   *
   * @param {YNode<any>} leaf
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleDeleteNested (leaf, client, clock, len) {
    if (this.toDelta !== YNode.prototype.toDelta) {
      return null
    }
    const leafItem = leaf._item
    if (leafItem === null || (leafItem.info & 4) !== 0) {
      return null
    }
    if (leafItem.parent === this) {
      const leafSub = leafItem.parentSub
      if (leafSub !== null) {
        if (this._map.get(leafSub) !== leafItem) return null
        const childDelta = leaf._toDeltaSingleDelete(client, clock, len)
        if (childDelta === null) return null
        /** @type {delta.DeltaBuilderAny} */
        const d = /** @type {any} */ (delta.create(this.name))
        d.modifyAttr(leafSub, childDelta)
        return /** @type {any} */ (d.done(false))
      }
      const idx = findListItemIndex(this, leafItem)
      if (idx < 0) return null
      const childDelta = leaf._toDeltaSingleDelete(client, clock, len)
      if (childDelta === null) return null
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(this.name))
      if (idx > 0) d.retain(idx)
      d.modify(childDelta)
      return /** @type {any} */ (d.done(false))
    }
    /** @type {Array<Item>} */
    const chain = [leafItem]
    let curParent = leafItem.parent
    while (curParent !== this) {
      if (!(curParent instanceof YNode) || curParent.toDelta !== YNode.prototype.toDelta || chain.length >= 16) {
        return null
      }
      const it = curParent._item
      if (it === null || (it.info & 4) !== 0) {
        return null
      }
      chain.push(it)
      curParent = it.parent
    }
    /** @type {Array<number>} */
    const indices = new Array(chain.length)
    for (let i = 0; i < chain.length; i++) {
      const hopItem = chain[i]
      const anc = /** @type {YNode<any>} */ (hopItem.parent)
      if (hopItem.parentSub !== null) {
        if (anc._map.get(hopItem.parentSub) !== hopItem) return null
        indices[i] = -1
      } else {
        const idx = findListItemIndex(anc, hopItem)
        if (idx < 0) return null
        indices[i] = idx
      }
    }
    let childDelta = leaf._toDeltaSingleDelete(client, clock, len)
    if (childDelta === null) return null
    for (let i = 0; i < chain.length; i++) {
      const hopItem = chain[i]
      const anc = /** @type {YNode<any>} */ (hopItem.parent)
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(anc.name))
      if (hopItem.parentSub !== null) {
        d.modifyAttr(hopItem.parentSub, childDelta)
      } else {
        const idx = indices[i]
        if (idx > 0) d.retain(idx)
        d.modify(childDelta)
      }
      childDelta = /** @type {any} */ (d.done(false))
    }
    return childDelta
  }

  /**
   * Zero-`IdSet`, zero-`Map` change-delta fast path for `YEvent#getDelta` when `renderer === null`
   * and the entire transaction touched only a single map attribute `key` on `this` (either a live
   * `setAttr` or a pure zero-insert `deleteAttr`). Returns `null` when fallback to full `toDelta`
   * is needed (e.g. single-tx churn or custom `toDelta` override).
   *
   * @param {string} key
   * @param {boolean} deep
   * @param {Transaction} tr
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleAttr (key, deep, tr) {
    if (this.toDelta !== YNode.prototype.toDelta) return null
    const item = this._map.get(key)
    if (item === undefined) return null
    if ((item.info & 4) === 0) {
      let val = getContentLastValue(item._content)
      if (deep && val instanceof YNode) {
        val = val.toDelta === YNode.prototype.toDelta ? toDeltaFullPlain(val, true) : val.toDelta({ renderer: null, deep: true })
      }
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(this.name))
      d.setAttr(key, val)
      return /** @type {any} */ (d.done(false))
    }
    if (tr._insClient === -1 && tr._insertSet === null) {
      const ds = tr._deleteSet
      if (ds !== null && ds.intersects(item._client, item._clock, item.length)) {
        /** @type {delta.DeltaBuilderAny} */
        const d = /** @type {any} */ (delta.create(this.name))
        d.deleteAttr(key)
        return /** @type {any} */ (d.done(false))
      }
    }
    return null
  }

  /**
   * Zero-`IdSet`, zero-`Map` nested deep change-delta fast path for `YEvent#getDelta({ deep: true })`
   * when `renderer === null` and the entire transaction touched only a single map attribute `key` on
   * a descendant `YNode` `leaf`. Supports both list hops (`d.retain(idx).modify(childDelta)` via
   * `findListItemIndex`) and map-attr hops (`d.modifyAttr(parentSub, childDelta)`).
   *
   * @param {YNode<any>} leaf
   * @param {string} key
   * @param {Transaction} tr
   * @return {delta.Delta<any> | null}
   */
  _toDeltaSingleAttrNested (leaf, key, tr) {
    if (this.toDelta !== YNode.prototype.toDelta) return null
    if (this._item !== null && tr._hasInsert(this._item._client, this._item._clock)) {
      return null
    }
    const leafItem = leaf._item
    if (leafItem === null || (leafItem.info & 4) !== 0 || tr._hasInsert(leafItem._client, leafItem._clock)) {
      return null
    }
    if (leafItem.parent === this) {
      const leafSub = leafItem.parentSub
      if (leafSub !== null) {
        if (this._map.get(leafSub) !== leafItem) return null
        const childDelta = leaf._toDeltaSingleAttr(key, true, tr)
        if (childDelta === null) return null
        /** @type {delta.DeltaBuilderAny} */
        const d = /** @type {any} */ (delta.create(this.name))
        d.modifyAttr(leafSub, childDelta)
        return /** @type {any} */ (d.done(false))
      }
      const idx = findListItemIndex(this, leafItem)
      if (idx < 0) return null
      const childDelta = leaf._toDeltaSingleAttr(key, true, tr)
      if (childDelta === null) return null
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(this.name))
      if (idx > 0) d.retain(idx)
      d.modify(childDelta)
      return /** @type {any} */ (d.done(false))
    }
    /** @type {Array<Item>} */
    const chain = [leafItem]
    let curParent = leafItem.parent
    while (curParent !== this) {
      if (!(curParent instanceof YNode) || curParent.toDelta !== YNode.prototype.toDelta || chain.length >= 16) {
        return null
      }
      const it = curParent._item
      if (it === null || (it.info & 4) !== 0 || tr._hasInsert(it._client, it._clock)) {
        return null
      }
      chain.push(it)
      curParent = it.parent
    }
    /** @type {Array<number>} */
    const indices = new Array(chain.length)
    for (let i = 0; i < chain.length; i++) {
      const hopItem = chain[i]
      const anc = /** @type {YNode<any>} */ (hopItem.parent)
      if (hopItem.parentSub !== null) {
        if (anc._map.get(hopItem.parentSub) !== hopItem) return null
        indices[i] = -1
      } else {
        const idx = findListItemIndex(anc, hopItem)
        if (idx < 0) return null
        indices[i] = idx
      }
    }
    let childDelta = leaf._toDeltaSingleAttr(key, true, tr)
    if (childDelta === null) return null
    for (let i = 0; i < chain.length; i++) {
      const hopItem = chain[i]
      const anc = /** @type {YNode<any>} */ (hopItem.parent)
      /** @type {delta.DeltaBuilderAny} */
      const d = /** @type {any} */ (delta.create(anc.name))
      if (hopItem.parentSub !== null) {
        d.modifyAttr(hopItem.parentSub, childDelta)
      } else {
        const idx = indices[i]
        if (idx > 0) d.retain(idx)
        d.modify(childDelta)
      }
      childDelta = /** @type {any} */ (d.done(false))
    }
    return childDelta
  }

  /**
   * Render the difference to another ydoc (which can be empty) and highlight the differences with
   * attributions.
   *
   * @param {Object} [opts]
   * @param {AbstractRenderer?} [opts.renderer] - renders the content (with attributions); defaults to this type's active renderer (see {@link YNode#useRenderer}), i.e. `null` (render as-is) unless changed
   * @return {delta.Delta<DConf>}
   */
  toDeltaDeep (opts) {
    if (opts === undefined && (this._aux === null || this._aux.renderer === null) && this.toDelta === YNode.prototype.toDelta) {
      return /** @type {any} */ (toDeltaFullPlain(this, true))
    }
    return /** @type {any} */ (this.toDelta(opts === undefined ? { deep: true } : { ...opts, deep: true }))
  }

  /**
   * Apply a {@link Delta} on this shared type.
   *
   * @param {delta.DeltaAny} d The changes to apply on this element.
   * @param {any} [origin] Origin of the transaction that applies this delta (stored on
   * `transaction.origin` and forwarded verbatim on the emitted `'delta'` event, so listeners can
   * recognize — and skip — changes they produced themselves; see the lib0 `RDT` spec). Defaults to `null`.
   * @param {Object} [opts]
   * @param {AbstractRenderer?} [opts.renderer] - renders the content (with attributions); defaults to this type's active renderer (see {@link YNode#useRenderer}), i.e. `null` (render as-is) unless changed
   * @return {delta.DeltaBuilder<any>?} The lib0 `RDT` "fix" of this apply — a change measured against the
   * caller's expected state (`old.apply(d)`) that transforms it into the actual state, or `null`
   * when `d` applied cleanly. A fix is produced when `d` (or a nested `modify`/`modifyAttr`)
   * addresses a *deleted but rendered* node (e.g. a suggestion-deleted paragraph under a
   * DiffRenderer): that part of the change is not applied to the document, and its inverse
   * (`lib0/delta` `inverse` against the node's rendered state) is returned — the change is
   * immediately reverted.
   *
   * @public
   */
  applyDelta (d, origin = null, opts) {
    if (deltaIsEmpty(d)) return null
    if (this.doc == null) {
      const aux = ensureYNodeAux(this)
      ;(aux.prelim || (aux.prelim = /** @type {any} */ (delta.create()))).apply(d)
      return null
    }
    const renderer = opts != null && opts.renderer !== undefined ? opts.renderer : (this._aux !== null ? this._aux.renderer : null)
    const titem = this._item
    if (titem !== null && titem.deleted) {
      if (rendererContentLength(renderer, titem) > 0) {
        // deleted, but still rendered (e.g. a suggestion-deleted node): apply nothing — revert the
        // whole change and return its inverse (against the rendered state the caller addressed)
        const inv = delta.inverse(d, /** @type {any} */ (this.toDeltaDeep({ renderer })))
        return inv.isEmpty() ? null : /** @type {any} */ (inv)
      }
      return null // invisible deleted type: the caller's view shows nothing here — silently drop
    }
    // @todo this was moved here from ytext. Make this more generic
    return transact(this.doc, transaction => applyDeltaInTransaction(transaction, this, d, origin, renderer), origin)
  }

  /**
   * Makes a copy of this data type that can be included somewhere else.
   *
   * Note that the content is only readable _after_ it has been included somewhere in the Ydoc.
   *
   * @return {YNode<DConf>}
   */
  clone () {
    const cpy = this._copy()
    if (
      this.doc !== null &&
      (this._aux === null || this._aux.renderer === null) &&
      this.toDeltaDeep === YNode.prototype.toDeltaDeep &&
      this.toDelta === YNode.prototype.toDelta &&
      this.applyDelta === YNode.prototype.applyDelta &&
      cpy.doc === null &&
      cpy._aux === null &&
      cpy.applyDelta === YNode.prototype.applyDelta
    ) {
      const prelim = buildDeltaFullPlain(this, true, null)
      if (!prelim.isEmpty()) {
        prelim.useFormats(null)
        ensureYNodeAux(cpy).prelim = prelim
      }
      return cpy
    }
    cpy.applyDelta(this.toDeltaDeep())
    return cpy
  }

  /**
   * Removes all elements from this YMap.
   */
  clearAttrs () {
    if (
      this.doc !== null &&
      (this._item === null || !this._item.deleted) &&
      (this._aux === null || this._aux.renderer === null) &&
      this.forEachAttr === YNode.prototype.forEachAttr &&
      this.applyDelta === YNode.prototype.applyDelta &&
      !this._map.has('__proto__')
    ) {
      if (this._map.size === 0) return
      /** @type {string | null} */
      let firstKey = null
      /** @type {Array<string> | null} */
      let liveKeys = null
      this._map.forEach((item, key) => {
        if ((item.info & 4) !== 0) return
        if (liveKeys !== null) {
          liveKeys.push(key)
        } else if (firstKey === null) {
          firstKey = key
        } else {
          liveKeys = [firstKey, key]
        }
      })
      const multiKeys = /** @type {Array<string> | null} */ (liveKeys)
      if (multiKeys !== null) {
        transact(this.doc, transaction => {
          for (let i = 0; i < multiKeys.length; i++) {
            const c = this._map.get(multiKeys[i])
            if (c !== undefined) {
              c.delete(transaction)
            }
          }
        })
      } else if (firstKey !== null) {
        const keyToDel = firstKey
        transact(this.doc, transaction => {
          const c = this._map.get(keyToDel)
          if (c !== undefined) {
            c.delete(transaction)
          }
        })
      }
      return
    }
    const d = delta.create()
    this.forEachAttr((_, key) => {
      d.deleteAttr(/** @type {any} */ (key))
    })
    this.applyDelta(d)
  }

  /**
   * Removes an attribute from this YXmlElement.
   *
   * @param {string} attributeName The attribute name that is to be removed.
   *
   * @public
   */
  deleteAttr (attributeName) {
    if (
      this.doc !== null &&
      (this._item === null || !this._item.deleted) &&
      (this._aux === null || this._aux.renderer === null) &&
      typeof attributeName === 'string' &&
      attributeName !== '__proto__' &&
      this.applyDelta === YNode.prototype.applyDelta
    ) {
      transact(this.doc, transaction => {
        const c = this._map.get(attributeName)
        if (c !== undefined) {
          c.delete(transaction)
        }
      })
      return
    }
    this.applyDelta(delta.create().deleteAttr(attributeName).done())
  }

  /**
   * Sets or updates an attribute.
   *
   * @template {Exclude<keyof delta.DeltaConfGetAttrs<DConf>,symbol>} KEY
   * @template {delta.DeltaConfGetAttrs<DConf>[KEY]} VAL
   *
   * @param {KEY} attributeName The attribute name that is to be set.
   * @param {VAL} attributeValue The attribute value that is to be set.
   * @return {VAL}
   *
   * @public
   */
  setAttr (attributeName, attributeValue) {
    if (
      this.doc !== null &&
      (this._item === null || !this._item.deleted) &&
      (this._aux === null || this._aux.renderer === null) &&
      typeof attributeName === 'string' &&
      attributeName !== '__proto__' &&
      this.applyDelta === YNode.prototype.applyDelta
    ) {
      transact(this.doc, transaction => {
        nodeMapSet(transaction, /** @type {any} */ (this), attributeName, attributeValue)
      })
      return attributeValue
    }
    this.applyDelta(delta.create().setAttr(attributeName, attributeValue).done())
    return attributeValue
  }

  /**
   * Returns an attribute value that belongs to the attribute name.
   *
   * @template {Exclude<keyof delta.DeltaConfGetAttrs<DConf>,symbol|number>} KEY
   * @param {KEY} attributeName The attribute name that identifies the queried value.
   * @return {delta.DeltaConfGetAttrs<DConf>[KEY]|undefined} The queried attribute value.
   * @public
   */
  getAttr (attributeName) {
    return /** @type {any} */ (nodeMapGet(this, attributeName))
  }

  /**
   * Returns whether an attribute exists
   *
   * @param {string} attributeName The attribute name to check for existence.
   * @return {boolean} whether the attribute exists.
   *
   * @public
   */
  hasAttr (attributeName) {
    return /** @type {any} */ (nodeMapHas(this, attributeName))
  }

  /**
   * Returns all attribute name/value pairs in a JSON Object.
   *
   * @return {{ [Key in Extract<keyof delta.DeltaConfGetAttrs<DConf>,string>]?: delta.DeltaConfGetAttrs<DConf>[Key]}} A JSON Object that describes the attributes.
   *
   * @public
   */
  getAttrs () {
    return /** @type {any} */ (nodeMapGetAll(this))
  }

  /**
   * Inserts new content at an index.
   *
   * Important: This function expects an array of content. Not just a content
   * object. The reason for this "weirdness" is that inserting several elements
   * is very efficient when it is done as a single operation.
   *
   * @example
   *  // Insert character 'a' at position 0
   *  yarray.insert(0, ['a'])
   *  // Insert numbers 1, 2 at position 1
   *  yarray.insert(1, [1, 2])
   *
   * @param {number} index The index to insert content at.
   * @param {Array<delta.DeltaConfGetChildren<DConf>>|delta.DeltaConfGetText<DConf>} content Array of content to append.
   * @param {delta.Formats} [format]
   */
  insert (index, content, format) {
    if (this.doc !== null && (this._item === null || !this._item.deleted) && (this._aux === null || this._aux.renderer === null) && this.applyDelta === YNode.prototype.applyDelta) {
      const isStr = typeof content === 'string'
      if (isStr) {
        if (content.length === 0) return
      } else if (Array.isArray(content)) {
        if (content.length === 0) return
      } else {
        return
      }
      const fmt = format == null ? emptyFormats : normalizeInsertFormats(format)
      transact(this.doc, transaction => {
        const prevUpdating = (this._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
        const prevUnclosed = (this._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
        const reentrantEpochBefore = _reentrantMarkerEpoch
        if (prevUpdating || prevUnclosed) {
          _reentrantMarkerEpoch++
          if (this._searchMarker !== null && this._searchMarker.length > 0) {
            clearSearchMarkers(this._searchMarker)
          }
        }
        if (!prevUpdating) {
          this._flags |= YNODE_FLAG_UPDATING_MARKERS
        }
        try {
          const pos = seekPosition(transaction, this, index, (this._flags & YNODE_FLAG_HAS_FORMATTING) !== 0 || fmt !== emptyFormats)
          if (isStr) {
            insertContent(transaction, /** @type {any} */ (this), pos, content, fmt)
          } else {
            insertContentHelper(transaction, this, pos, content, fmt)
          }
        } catch (err) {
          if (this._searchMarker !== null && this._searchMarker.length > 0) {
            clearSearchMarkers(this._searchMarker)
          }
          throw err
        } finally {
          if (prevUpdating) {
            if (this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
          } else {
            this._flags &= ~YNODE_FLAG_UPDATING_MARKERS
            if (_reentrantMarkerEpoch !== reentrantEpochBefore && this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
          }
        }
      })
      return
    }
    this.applyDelta(delta.create().retain(index).insert(/** @type {any} */ (content), format).done())
  }

  /**
   * Inserts new content at an index.
   *
   * Important: This function expects an array of content. Not just a content
   * object. The reason for this "weirdness" is that inserting several elements
   * is very efficient when it is done as a single operation.
   *
   * @example
   *  // Insert character 'a' at position 0
   *  yarray.insert(0, ['a'])
   *  // Insert numbers 1, 2 at position 1
   *  yarray.insert(1, [1, 2])
   *
   * @param {number} index The index to insert content at.
   * @param {number} length The index to insert content at.
   * @param {delta.Formats} formats
   *
   */
  format (index, length, formats) {
    if (this.doc !== null && (this._item === null || !this._item.deleted) && (this._aux === null || this._aux.renderer === null) && this.applyDelta === YNode.prototype.applyDelta) {
      if (!(length > 0)) return
      if (formats !== null) {
        const fmt = normalizeRetainFormats(formats)
        if (fmt === emptyFormats) return
        transact(this.doc, transaction => {
          const prevUpdating = (this._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
          const prevUnclosed = (this._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
          const reentrantEpochBefore = _reentrantMarkerEpoch
          if (prevUpdating || prevUnclosed) {
            _reentrantMarkerEpoch++
            if (this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
          }
          if (!prevUpdating) {
            this._flags |= YNODE_FLAG_UPDATING_MARKERS
          }
          try {
            const pos = seekPosition(transaction, this, index, true)
            pos.formatText(transaction, /** @type {any} */ (this), length, fmt)
          } catch (err) {
            if (this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
            throw err
          } finally {
            if (prevUpdating) {
              if (this._searchMarker !== null && this._searchMarker.length > 0) {
                clearSearchMarkers(this._searchMarker)
              }
            } else {
              this._flags &= ~YNODE_FLAG_UPDATING_MARKERS
              if (_reentrantMarkerEpoch !== reentrantEpochBefore && this._searchMarker !== null && this._searchMarker.length > 0) {
                clearSearchMarkers(this._searchMarker)
              }
            }
          }
        })
        return
      }
    }
    this.applyDelta(delta.create().retain(index).retain(length, formats))
  }

  /**
   * Appends content to this YArray.
   *
   * @param {Array<delta.DeltaConfGetChildren<DConf>>|delta.DeltaConfGetText<DConf>} content Array of content to append.
   *
   * @todo Use the following implementation in all types.
   */
  push (content) {
    this.insert(this.length, content)
  }

  /**
   * Prepends content to this YArray.
   *
   * @param {delta.DeltaConfGetText<DConf>} content Array of content to prepend.
   */
  unshift (content) {
    this.insert(0, content)
  }

  /**
   * Deletes elements starting from an index.
   *
   * @param {number} index Index at which to start deleting elements
   * @param {number} length The number of elements to remove. Defaults to 1.
   */
  delete (index, length = 1) {
    if (this.doc !== null && (this._item === null || !this._item.deleted) && (this._aux === null || this._aux.renderer === null) && this.applyDelta === YNode.prototype.applyDelta) {
      if (!(length > 0)) return
      transact(this.doc, transaction => {
        const prevUpdating = (this._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
        const prevUnclosed = (this._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
        const reentrantEpochBefore = _reentrantMarkerEpoch
        if (prevUpdating || prevUnclosed) {
          _reentrantMarkerEpoch++
          if (this._searchMarker !== null && this._searchMarker.length > 0) {
            clearSearchMarkers(this._searchMarker)
          }
        }
        if (!prevUpdating) {
          this._flags |= YNODE_FLAG_UPDATING_MARKERS
        }
        try {
          const pos = seekPosition(transaction, this, index, (this._flags & YNODE_FLAG_HAS_FORMATTING) !== 0)
          deleteText(transaction, pos, length)
        } catch (err) {
          if (this._searchMarker !== null && this._searchMarker.length > 0) {
            clearSearchMarkers(this._searchMarker)
          }
          throw err
        } finally {
          if (prevUpdating) {
            if (this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
          } else {
            this._flags &= ~YNODE_FLAG_UPDATING_MARKERS
            if (_reentrantMarkerEpoch !== reentrantEpochBefore && this._searchMarker !== null && this._searchMarker.length > 0) {
              clearSearchMarkers(this._searchMarker)
            }
          }
        }
      })
      return
    }
    this.applyDelta(delta.create().retain(index).delete(length))
  }

  /**
   * Returns the i-th element from a YArray.
   *
   * @param {number} index The index of the element to return from the YArray
   * @return {delta.DeltaConfGetChildren<DConf>}
   */
  get (index) {
    return typeListGet(this, index)
  }

  /**
   * Returns a portion of this YXmlFragment into a JavaScript Array selected
   * from start to end (end not included).
   *
   * @param {number} [start]
   * @param {number} [end]
   * @return {Array<delta.DeltaConfGetChildren<DConf>>}
   */
  slice (start = 0, end = this.length) {
    return typeListSlice(this, start, end)
  }

  /**
   * @todo refactor this, this should use getContent only!
   *
   * Transforms this YArray to a JavaScript Array.
   *
   * @return {Array<delta.DeltaConfGetChildren<DConf> | delta.DeltaConfGetText<DConf>>}
   */
  toArray () {
    if ((this._aux === null || this._aux.renderer === null) && this.toDelta === YNode.prototype.toDelta) {
      if ((this._flags & YNODE_FLAG_HAS_FORMATTING) === 0) {
        /**
         * @type {Array<any>}
         */
        const children = []
        let pendingStr = ''
        for (let item = this._start; item !== null; item = item.right) {
          if (item.deleted) continue
          const c = item._content
          if (typeof c === 'string') {
            pendingStr += c
          } else if (c.constructor === ContentString) {
            pendingStr += /** @type {ContentString} */ (c).str
          } else if (c.constructor === ContentFormat || c.constructor === ContentDeleted) {
            // non-rendered
          } else {
            if (pendingStr.length > 0) {
              children.push(pendingStr)
              pendingStr = ''
            }
            if (c.constructor === ContentType) {
              children.push(/** @type {ContentType} */ (c).type)
            } else if (c.constructor === ContentAny) {
              const ca = /** @type {ContentAny} */ (c)
              if ((ca._f & 1) === 0) {
                children.push(ca._d)
              } else {
                const arr = /** @type {Array<any>} */ (ca._d)
                for (let i = 0; i < arr.length; i++) {
                  children.push(arr[i])
                }
              }
            } else if (c.constructor === ContentJSON) {
              const arr = /** @type {ContentJSON} */ (c).arr
              for (let i = 0; i < arr.length; i++) {
                children.push(arr[i])
              }
            } else {
              const content = c.getContent()
              for (let i = 0; i < content.length; i++) {
                children.push(content[i])
              }
            }
          }
        }
        if (pendingStr.length > 0) {
          children.push(pendingStr)
        }
        return children
      }
      return toArrayFormattedPlain(this)
    }
    const dcontent = this.toDelta()
    /**
     * @type {Array<any>}
     */
    const children = []
    for (const child of dcontent.children) {
      if (delta.$insertOp.check(child)) {
        for (let i = 0; i < child.insert.length; i++) {
          children.push(child.insert[i])
        }
      } else if (delta.$textOp.check(child)) {
        children.push(child.insert)
      }
    }
    return children
  }

  /**
   * Transforms this Shared Type to a JSON object.
   * @return {{ name?: string, attrs?: { [K:string|number]: any }, children?: Array<any>  }}
   */
  toJSON () {
    if (
      this.doc !== null &&
      (this._aux === null || this._aux.renderer === null) &&
      this.toArray === YNode.prototype.toArray &&
      this.toDelta === YNode.prototype.toDelta &&
      this.getAttrs === YNode.prototype.getAttrs
    ) {
      return nodeToJSONPlain(this)
    }
    /**
     * @type {{[K:string]:any}}
     */
    const attrs = this.getAttrs()
    for (const k in attrs) {
      const attr = attrs[k]
      attrs[k] = attr instanceof YNode ? attr.toJSON() : attr
    }
    const children = this.toArray().map(child => child instanceof YNode ? /** @type {any} */ (child.toJSON()) : child)
    /**
     * @type {any}
     */
    const res = {}
    if (this.name != null) {
      res.name = this.name
    }
    if (this.length > 0) {
      res.children = children
    }
    if (this.attrSize > 0) {
      res.attrs = attrs
    }
    return res
  }

  /**
   * @param {object} opts
   * @param {boolean} [opts.forceTag] enforce creating a surrouning <name /> tag, even if it is null.
   */
  toString ({ forceTag = false } = {}) {
    if (
      (this._aux === null || this._aux.renderer === null) &&
      this.forEachAttr === YNode.prototype.forEachAttr &&
      this.toArray === YNode.prototype.toArray &&
      this.toDelta === YNode.prototype.toDelta
    ) {
      return nodeToStringPlain(this, forceTag)
    }
    let attrsString = ''
    let hasAttrs = false
    if (this._map.size > 0) {
      /**
       * @type {Array<[string|number,string]>}
       */
      const attrs = []
      this.forEachAttr((attr, key) => {
        attrs.push([(key), /** @type {any} */ (attr) instanceof YNode ? attr.toString({ forceTag: true }) : JSON.stringify(attr)])
      })
      if (attrs.length > 0) {
        hasAttrs = true
        attrsString = ' ' + attrs.sort((a, b) => a[0].toString() < b[0].toString() ? -1 : 1).map(attr => attr[0] + '=' + attr[1]).join(' ')
      }
    }
    const untagged = this.name == null && !forceTag && !hasAttrs
    if (
      (this._aux === null || this._aux.renderer === null) &&
      this.toArray === YNode.prototype.toArray &&
      this.toDelta === YNode.prototype.toDelta
    ) {
      if (!untagged && this.length === 0) {
        return `<${this.name ?? ''}${attrsString} />`
      }
      let children = ''
      for (let item = this._start; item !== null; item = item.right) {
        if (item.deleted) continue
        const c = item._content
        if (typeof c === 'string') {
          children += c
        } else {
          switch (c.constructor) {
            case ContentFormat:
            case ContentDeleted:
              break
            case ContentString:
              children += /** @type {ContentString} */ (c).str
              break
            case ContentType:
              children += /** @type {ContentType} */ (c).type.toString({ forceTag: true })
              break
            case ContentAny: {
              const ca = /** @type {ContentAny} */ (c)
              if ((ca._f & 1) === 0) {
                const el = ca._d
                const sEl = typeof el === 'string' ? el : (el instanceof YNode ? el.toString({ forceTag: true }) : JSON.stringify(el))
                if (sEl !== undefined) children += sEl
              } else {
                const arr = /** @type {Array<any>} */ (ca._d)
                for (let i = 0; i < arr.length; i++) {
                  const el = arr[i]
                  const sEl = typeof el === 'string' ? el : (el instanceof YNode ? el.toString({ forceTag: true }) : JSON.stringify(el))
                  if (sEl !== undefined) children += sEl
                }
              }
              break
            }
            case ContentJSON: {
              const arr = /** @type {ContentJSON} */ (c).arr
              for (let i = 0; i < arr.length; i++) {
                const el = arr[i]
                const sEl = typeof el === 'string' ? el : (el instanceof YNode ? el.toString({ forceTag: true }) : JSON.stringify(el))
                if (sEl !== undefined) children += sEl
              }
              break
            }
            default: {
              const content = c.getContent()
              for (let i = 0; i < content.length; i++) {
                const el = content[i]
                const sEl = typeof el === 'string' ? el : (el instanceof YNode ? el.toString({ forceTag: true }) : JSON.stringify(el))
                if (sEl !== undefined) children += sEl
              }
              break
            }
          }
        }
      }
      if (untagged) {
        return children
      }
      return `<${this.name ?? ''}${attrsString}>${children}</${this.name ?? ''}>`
    }
    /**
     * @type {string}
     */
    const children = this.toArray().map(c => s.$string.check(c) ? c : (c instanceof YNode ? c.toString({ forceTag: true }) : JSON.stringify(c))).join('')
    if (untagged) {
      return children
    }
    if (this.length === 0) {
      return `<${this.name ?? ''}${attrsString} />`
    }
    return `<${this.name ?? ''}${attrsString}>${children}</${this.name ?? ''}>`
  }

  /**
   * Returns an Array with the result of calling a provided function on every
   * child-element.
   *
   * @template M
   * @param {(child:delta.DeltaConfGetChildren<DConf>|delta.DeltaConfGetText<DConf>,index:number)=>M} f Function that produces an element of the new Array
   * @return {Array<M>} A new array with each element being the result of the
   *                 callback function
   */
  map (f) {
    return this.toArray().map(f)
  }

  /**
   * Executes a provided function once on every element of this YArray.
   *
   * @param {(child:delta.DeltaConfGetChildren<DConf>|delta.DeltaConfGetText<DConf>,index:number)=>any} f Function that produces an element of the new Array
   */
  forEach (f) {
    return this.toArray().forEach(f)
  }

  /**
   * Executes a provided function on once on every key-value pair.
   *
   * @param {(val:delta.DeltaConfGetAttrs<DConf>[any],key:Exclude<keyof delta.DeltaConfGetAttrs<DConf>,symbol>,ynode:this)=>any} f
   */
  forEachAttr (f) {
    const pMap = this._map
    if (pMap === EMPTY_YMAP) return
    if (pMap.constructor !== SmallYMap || /** @type {SmallYMap} */ (pMap)._k0 === SMALL_MAP_OVERFLOW) {
      nodeForEachAttrSlow(pMap, this, f)
      return
    }
    const sm = /** @type {SmallYMap} */ (pMap)
    const k0 = sm._k0
    if (k0 === SMALL_MAP_EMPTY) return
    const v0 = /** @type {Item} */ (sm._v0)
    if ((v0.info & 4) === 0) {
      f(getContentLastValue(v0._content), /** @type {any} */ (k0), this)
      if (this._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
        nodeForEachAttrResume(this._map, this, f, 1)
        return
      }
    }
    const k1 = sm._k1
    if (k1 !== SMALL_MAP_EMPTY) {
      const v1 = /** @type {Item} */ (sm._v1)
      if ((v1.info & 4) === 0) {
        f(getContentLastValue(v1._content), /** @type {any} */ (k1), this)
        if (this._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
          nodeForEachAttrResume(this._map, this, f, 2)
          return
        }
      }
      const k2 = sm._k2
      if (k2 !== SMALL_MAP_EMPTY) {
        const v2 = /** @type {Item} */ (sm._v2)
        if ((v2.info & 4) === 0) {
          f(getContentLastValue(v2._content), /** @type {any} */ (k2), this)
          if (this._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
            nodeForEachAttrResume(this._map, this, f, 3)
            return
          }
        }
        const k3 = sm._k3
        if (k3 !== SMALL_MAP_EMPTY) {
          const v3 = /** @type {Item} */ (sm._v3)
          if ((v3.info & 4) === 0) {
            f(getContentLastValue(v3._content), /** @type {any} */ (k3), this)
            if (this._map !== sm || sm._k0 === SMALL_MAP_OVERFLOW) {
              nodeForEachAttrResume(this._map, this, f, 4)
            }
          }
        }
      }
    }
  }

  /**
   * Returns the keys for each element in the YMap Type.
   *
   * @return {IterableIterator<import('lib0/ts').KeyOf<delta.DeltaConfGetAttrs<DConf>>>}
   */
  attrKeys () {
    this.doc ?? warnPrematureAccess()
    return /** @type {any} */ (new YNodeAttrIterator(this, 1))
  }

  /**
   * Returns the values for each element in the YMap Type.
   *
   * @return {IterableIterator<delta.DeltaConfGetAttrs<DConf>[any]>}
   */
  attrValues () {
    this.doc ?? warnPrematureAccess()
    return /** @type {any} */ (new YNodeAttrIterator(this, 2))
  }

  /**
   * Returns an Iterator of [key, value] pairs
   *
   * @return {IterableIterator<{ [K in keyof delta.DeltaConfGetAttrs<DConf>]: [K,delta.DeltaConfGetAttrs<DConf>[K]] }[any]>}
   */
  attrEntries () {
    this.doc ?? warnPrematureAccess()
    return /** @type {any} */ (new YNodeAttrIterator(this, 3))
  }

  /**
   * Returns the number of stored attributes (count of key/value pairs)
   *
   * @return {number}
   */
  get attrSize () {
    this.doc ?? warnPrematureAccess()
    const pMap = this._map
    if (pMap === EMPTY_YMAP) return 0
    let size = 0
    if (pMap.constructor === SmallYMap && /** @type {SmallYMap} */ (pMap)._k0 !== SMALL_MAP_OVERFLOW) {
      const sm = /** @type {SmallYMap} */ (pMap)
      if (sm._k0 !== SMALL_MAP_EMPTY) {
        if ((/** @type {Item} */ (sm._v0).info & 4) === 0) size++
        if (sm._k1 !== SMALL_MAP_EMPTY) {
          if ((/** @type {Item} */ (sm._v1).info & 4) === 0) size++
          if (sm._k2 !== SMALL_MAP_EMPTY) {
            if ((/** @type {Item} */ (sm._v2).info & 4) === 0) size++
            if (sm._k3 !== SMALL_MAP_EMPTY) {
              if ((/** @type {Item} */ (sm._v3).info & 4) === 0) size++
            }
          }
        }
      }
      return size
    }
    pMap.forEach(item => {
      if ((item.info & 4) === 0) size++
    })
    return size
  }

  /**
   * @param {this} other
   */
  [traits.EqualityTraitSymbol] (other) {
    return this.toDelta().equals(other.toDelta())
  }

  /**
   * @todo this doesn't need to live in a method.
   *
   * Transform the properties of this type to binary and write it to an
   * BinaryEncoder.
   *
   * This is called when this Item is sent to a remote peer.
   *
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder The encoder to write data to.
   */
  _write (encoder) {
    const typeRef = this._flags & YNODE_FLAG_TYPE_REF_MASK
    encoder.writeTypeRef(typeRef)
    switch (typeRef) {
      case YXmlElementRefID:
      case YXmlHookRefID: {
        encoder.writeKey(this.name)
        break
      }
    }
  }
}

const _defaultYNodeEmit = YNode.prototype.emit

/**
 * Schema of a {@link YNode} with any delta configuration. This is where the nominal `y:node` tag
 * lives - {@link $node} builds on it. Mirrors lib0's `$deltaAny` / `$delta` split.
 */
export const $nodeAny = /** @type {s.Schema<YNode<any>>} */ (YNode.prototype.$type = s.$type('y:node', YNode))
registerDefaultYNodeCallObserver(YNode.prototype._callObserver)

/**
 * Schema of a {@link YNode} with a specific delta configuration.
 *
 * **Checked at runtime:** the nominal type, and the node's `name`. `name` is assigned once in the
 * constructor and never reassigned, so the check is stable for the node's lifetime.
 *
 * **Not checked at runtime:** `attrs`, `children`, `text`, `formats`. A node does not carry its
 * `DConf` - `name` is its only runtime residue, which is why {@link YNode#$delta} returns
 * `$deltaAny`. Those parts are a type-level assertion, and they could not be checked soundly
 * anyway: a node is a *concurrently* mutable container, so a check of its content would hold only
 * for the instant it ran - a remote update can violate it immediately after, with no local code
 * involved. To validate content, validate the immutable value instead:
 * `delta.$delta(conf).check(node.toDelta())`.
 *
 * This is stricter than lib0's `$Delta.check`, which *skips* the name check when `name == null`.
 * That is right for a delta (a nameless delta asserts nothing about the name) and wrong for a node
 * (a nameless node is definitively a fragment). So `$node({ name: 'p' })` rejects `ydoc.get('key')`,
 * whose `name` is `null` unless a name was passed as the *second* argument.
 *
 * Allocates a fresh schema per call - hoist it rather than calling it in a hot loop. For a cheap
 * nominal gate use {@link $nodeAny} (one identity compare).
 *
 * @template {delta.ReadableDeltaConf} DConf
 * @param {DConf} dconf
 * @return {s.Schema<YNode<delta.ReadDeltaConf<DConf>>>}
 */
export const $node = dconf => {
  // the same coercion lib0's `$delta` applies to `conf.name`
  const $name = dconf.name == null ? s.$any : s.$(dconf.name)
  return s.$custom(o => $nodeAny.check(o) && $name.check(o.name))
}

/**
 * Shared "render no attrs" marker for change-scoped `toDelta` calls on untouched types.
 *
 * @type {Set<string|null>}
 */
const emptyAttrSet = new Set()

/**
 * The types touched by a set of item ids, keyed by type, each with the attr keys changed on it
 * (`null` for its content children) — ancestor-closed up to the root, so it is the `modified` opt a
 * change-scoped {@link YNode#toDelta} wants for `items`.
 *
 * @param {StructStore} store
 * @param {IdSet} items
 * @return {Map<YNode,Set<string|null>>}
 */
export const computeModifiedFromItems = (store, items) => {
  /**
   * @type {Map<YNode,Set<null|string>>}
   */
  const modified = new Map()
  iterateStructsByIdSetWithoutSplits(store, items, /** @param {Item | GC | Skip | null} item */ item => {
    while (item instanceof Item) {
      const parent = /** @type {YNode} */ (item.parent)
      const conf = map.setIfUndefined(modified, parent, set.create)
      if (conf.has(item.parentSub)) break // has already been marked as modified
      conf.add(item.parentSub)
      item = parent._item
    }
  })
  return modified
}

/**
 * The active renderer's attribution overlay changed (e.g. a suggestion was accepted or rejected)
 * without a Y transaction on the type's doc, so no `YEvent` fires. Re-render the affected id
 * ranges and keep the RDT surface current, mirroring the per-transaction upkeep in
 * `cleanupTransactions`: patch the maintained {@link YNode#delta} cache and emit the change on
 * the `'delta'` channel. Wired to the renderer's `'change'` event by {@link YNode#useRenderer}.
 *
 * Ranges in `changes` that the doc has not (yet) integrated — e.g. a base-doc edit whose update
 * flows in only after the renderer event — simply render to nothing here; the later transaction
 * covers them through the regular event path.
 *
 * The cache patch must stay on the builder `apply` — see the {@link YNode#_delta}
 * fingerprint-memo invariant.
 *
 * @param {YNode<any>} type
 * @param {IdSet} changes
 * @param {any} origin
 *
 * @private
 * @function
 */
export const typeApplyRendererChange = (type, changes, origin) => {
  const hasDeltaListeners = type._observers !== EMPTY_OBSERVERS_MAP && (type._observers.get('delta')?.size ?? 0) > 0
  // no deleted-type guard: this handler only exists while a custom renderer is attached (see
  // `useRenderer`), and a custom renderer may still render a deleted type — its cache and 'delta'
  // channel must stay current through accept/reject overlay changes.
  const aux = type._aux
  if (((aux === null || aux.delta === null) && !hasDeltaListeners) || type.doc == null) return
  const change = type.toDelta({ renderer: aux !== null ? aux.renderer : null, deep: true, itemsToRender: changes, retainInserts: true, retainDeletes: true })
  if (!change.isEmpty()) {
    if (type._aux !== null && type._aux.delta !== null) {
      type._aux.delta.apply(change)
    }
    if (hasDeltaListeners) type.emit('delta', [change, origin])
  }
}

export { equalFormats }

/**
 * @template {delta.DeltaConf} DConf
 * @typedef {delta.DeltaConfOverwrite<DConf, {
 *     attrs: { [K in keyof delta.DeltaConfGetAttrs<DConf>]: DeltaToYNode<delta.DeltaConfGetAttrs<DConf>[K]> },
 *     children: DeltaToYNode<delta.DeltaConfGetChildren<DConf>>
 *   }>
 * } DeltaConfDeltaToYNode
 */

/**
 * @template {any} Data
 * @typedef {Exclude<Data,delta.DeltaAny> | (Extract<Data,delta.DeltaAny> extends delta.Delta<infer DConf> ? (unknown extends DConf ? YNode<DConf> : never) : never)} DeltaToYNode
 */

/**
 * @param {YNode<any>} type
 * @param {number} start
 * @param {number} end
 * @return {Array<any>}
 *
 * @private
 * @function
 */
export const typeListSlice = (type, start, end) => {
  type.doc ?? warnPrematureAccess()
  if (start < 0) {
    start = type._length + start
  }
  if (end < 0) {
    end = type._length + end
  }
  let len = end - start
  if (len <= 0 || start >= type._length) {
    return []
  }
  const cs = []
  let n = type._start
  if (start > 0 && type._searchMarker !== null && !type._updatingMarkers) {
    const marker = findMarker(type, start)
    if (marker !== null && marker.index <= start) {
      n = marker.p
      start -= marker.index
    }
  }
  while (n !== null && len > 0) {
    if (n.countable && !n.deleted) {
      if (n.length <= start) {
        start -= n.length
      } else {
        const raw = n._content
        if (typeof raw === 'string') {
          for (let i = start; i < raw.length && len > 0; i++) {
            cs.push(raw[i])
            len--
          }
        } else if (raw.constructor === ContentAny) {
          const ca = /** @type {ContentAny} */ (raw)
          if ((ca._f & 1) === 0) {
            if (start === 0) {
              cs.push(ca._d)
              len--
            } else {
              for (let i = start; i < 1 && len > 0; i++) {
                cs.push(i === 0 ? ca._d : undefined)
                len--
              }
            }
          } else {
            const arr = /** @type {Array<any>} */ (ca._d)
            for (let i = start; i < arr.length && len > 0; i++) {
              cs.push(arr[i])
              len--
            }
          }
        } else {
          const c = raw.getContent()
          for (let i = start; i < c.length && len > 0; i++) {
            cs.push(c[i])
            len--
          }
        }
        start = 0
      }
    }
    n = n.right
  }
  return cs
}

/**
 * @todo remove / inline this
 *
 * @param {YNode} type
 * @param {number} index
 * @return {any}
 *
 * @private
 * @function
 */
export const typeListGet = (type, index) => {
  type.doc ?? warnPrematureAccess()
  if (!(index >= 0 && index < type._length)) {
    return undefined
  }
  const marker = findMarker(type, index)
  let n = type._start
  if (marker !== null) {
    n = marker.p
    index -= marker.index
  }
  for (; n !== null; n = n.right) {
    if ((n.info & 6) === 2) {
      if (index < n.length) {
        const raw = n._content
        if (typeof raw === 'string') return raw[index]
        switch (raw.constructor) {
          case ContentType:
            return index === 0 ? /** @type {ContentType} */ (raw).type : undefined
          case ContentAny: {
            const ca = /** @type {ContentAny} */ (raw)
            return (ca._f & 1) === 0 ? (index === 0 ? ca._d : undefined) : /** @type {Array<any>} */ (ca._d)[index]
          }
          case ContentJSON:
            return /** @type {ContentJSON} */ (raw).arr[index]
          case ContentBinary:
            return index === 0 ? /** @type {ContentBinary} */ (raw).content : undefined
          case ContentEmbed:
            return index === 0 ? /** @type {ContentEmbed} */ (raw).embed : undefined
          case ContentDoc:
            return index === 0 ? /** @type {ContentDoc} */ (raw).doc : undefined
          case ContentString:
            return /** @type {ContentString} */ (raw).str[index]
          default:
            return raw.getContent()[index]
        }
      }
      index -= n.length
    }
  }
}

/**
 * @todo this is a duplicate. use the unified insert function and remove this.
 *
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {Item?} referenceItem
 * @param {Array<YValue>} content
 *
 * @private
 * @function
 */
export const typeListInsertGenericsAfter = (transaction, parent, referenceItem, content) => {
  let left = referenceItem
  const doc = transaction.doc
  const ownClientId = doc.clientID
  const store = doc.store
  const right = referenceItem === null ? parent._start : referenceItem.right
  /**
   * @type {Array<Object|Array<any>|number|null>}
   */
  let jsonContent = []
  const packJsonContent = () => {
    if (jsonContent.length > 0) {
      const ca = jsonContent.length === 1 ? createContentAny1(jsonContent[0]) : new ContentAny(jsonContent)
      left = createLocalItem(ownClientId, store.getClock(ownClientId), left, right, parent, null, ca)
      left.integrate(transaction, 0)
      jsonContent = []
    }
  }
  content.forEach(c => {
    if (c === null) {
      jsonContent.push(c)
    } else {
      switch (c.constructor) {
        case Number:
        case Object:
        case undefined:
        case Boolean:
        case Array:
        case String:
        case BigInt:
        case Date:
          jsonContent.push(c)
          break
        default:
          packJsonContent()
          switch (c.constructor) {
            case Uint8Array:
            case ArrayBuffer:
              left = createLocalItem(ownClientId, store.getClock(ownClientId), left, right, parent, null, new ContentBinary(new Uint8Array(/** @type {Uint8Array} */ (c))))
              left.integrate(transaction, 0)
              break
            default:
              if ($doc.check(c)) {
                left = createLocalItem(ownClientId, store.getClock(ownClientId), left, right, parent, null, createContentDocFromDoc(/** @type {Doc} */ (c)))
                left.integrate(transaction, 0)
              } else if (c instanceof YNode) {
                left = createLocalItem(ownClientId, store.getClock(ownClientId), left, right, parent, null, new ContentType(/** @type {any} */ (c)))
                left.integrate(transaction, 0)
              } else {
                throw new Error('Unexpected content type in insert operation')
              }
          }
      }
    }
  })
  packJsonContent()
}

const lengthExceeded = () => error.create('Length exceeded!')

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {number} index
 * @param {Array<Object<string,any>|Array<any>|number|null|string|Uint8Array>} content
 *
 * @private
 * @function
 */
export const typeListInsertGenerics = (transaction, parent, index, content) => {
  if (index > parent._length) {
    throw lengthExceeded()
  }
  const prevUpdating = (parent._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
  const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
  const reentrantEpochBefore = _reentrantMarkerEpoch
  if (index === 0) {
    if (prevUpdating || prevUnclosed) {
      _reentrantMarkerEpoch++
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    }
    if (!prevUpdating) {
      parent._flags |= YNODE_FLAG_UPDATING_MARKERS
    }
    try {
      if (parent._searchMarker) {
        updateMarkerChanges(parent._searchMarker, index, content.length)
      }
      return typeListInsertGenericsAfter(transaction, parent, null, content)
    } catch (err) {
      if (parent._searchMarker) {
        clearSearchMarkers(parent._searchMarker)
      }
      throw err
    } finally {
      if (prevUpdating) {
        if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
          clearSearchMarkers(parent._searchMarker)
        }
      } else {
        parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
        if (_reentrantMarkerEpoch !== reentrantEpochBefore && parent._searchMarker !== null && parent._searchMarker.length > 0) {
          clearSearchMarkers(parent._searchMarker)
        }
      }
    }
  }
  const startIndex = index
  const marker = findMarker(parent, index)
  let n = parent._start
  if (marker !== null) {
    n = marker.p
    index -= marker.index
    // we need to iterate one to the left so that the algorithm works
    if (index === 0) {
      // @todo refactor this as it actually doesn't consider formats
      n = n.prev // important! get the left undeleted item so that we can actually decrease index
      index += (n && n.countable && !n.deleted) ? n.length : 0
    }
  }
  for (; n !== null; n = n.right) {
    if (!n.deleted && n.countable) {
      if (index <= n.length) {
        if (index < n.length) {
          // insert in-between
          getItemCleanStartRaw(transaction, n._client, n._clock + index)
        }
        break
      }
      index -= n.length
    }
  }
  if (prevUpdating || prevUnclosed) {
    _reentrantMarkerEpoch++
    if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
      clearSearchMarkers(parent._searchMarker)
    }
  }
  if (!prevUpdating) {
    parent._flags |= YNODE_FLAG_UPDATING_MARKERS
  }
  try {
    if (parent._searchMarker) {
      updateMarkerChanges(parent._searchMarker, startIndex, content.length)
    }
    return typeListInsertGenericsAfter(transaction, parent, n, content)
  } catch (err) {
    if (parent._searchMarker) {
      clearSearchMarkers(parent._searchMarker)
    }
    throw err
  } finally {
    if (prevUpdating) {
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    } else {
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      if (_reentrantMarkerEpoch !== reentrantEpochBefore && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    }
  }
}

/**
 * Pushing content is special as we generally want to push after the last item. So we don't have to update
 * the search marker.
 *
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {Array<Object<string,any>|Array<any>|number|null|string|Uint8Array>} content
 *
 * @private
 * @function
 */
export const typeListPushGenerics = (transaction, parent, content) => {
  // Use the marker with the highest index and iterate to the right.
  const markers = parent._searchMarker
  let n = parent._start
  if (markers !== null && markers.length > 0) {
    let maxIdx = 0
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i]
      if (m.index > maxIdx) {
        maxIdx = m.index
        n = m.p
      }
    }
  }
  if (n) {
    while (n.right) {
      n = n.right
    }
  }
  return typeListInsertGenericsAfter(transaction, parent, n, content)
}

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {number} index
 * @param {number} length
 *
 * @private
 * @function
 */
export const typeListDelete = (transaction, parent, index, length) => {
  if (length === 0) { return }
  const startIndex = index
  const startLength = length
  const marker = findMarker(parent, index)
  let n = parent._start
  if (marker !== null) {
    n = marker.p
    index -= marker.index
  }
  // compute the first item to be deleted
  for (; n !== null && index > 0; n = n.right) {
    if (!n.deleted && n.countable) {
      if (index < n.length) {
        getItemCleanStartRaw(transaction, n._client, n._clock + index)
      }
      index -= n.length
    }
  }
  // delete all items until done
  const prevUpdating = (parent._flags & YNODE_FLAG_UPDATING_MARKERS) !== 0
  const prevUnclosed = (parent._flags & YNODE_FLAG_UNCLOSED_FORMAT) !== 0
  const reentrantEpochBefore = _reentrantMarkerEpoch
  if (prevUpdating || prevUnclosed) {
    _reentrantMarkerEpoch++
    if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
      clearSearchMarkers(parent._searchMarker)
    }
  }
  if (!prevUpdating) {
    parent._flags |= YNODE_FLAG_UPDATING_MARKERS
  }
  try {
    while (length > 0 && n !== null) {
      if (!n.deleted) {
        if (length < n.length) {
          getItemCleanStartRaw(transaction, n._client, n._clock + length)
        }
        n.delete(transaction)
        length -= n.length
      }
      n = n.right
    }
    if (length > 0) {
      throw lengthExceeded()
    }
    if (parent._searchMarker) {
      updateMarkerChanges(parent._searchMarker, startIndex, -startLength + length /* in case we remove the above exception */)
    }
  } catch (err) {
    if (parent._searchMarker) {
      clearSearchMarkers(parent._searchMarker)
    }
    throw err
  } finally {
    if (prevUpdating) {
      if (parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    } else {
      parent._flags &= ~YNODE_FLAG_UPDATING_MARKERS
      if (_reentrantMarkerEpoch !== reentrantEpochBefore && parent._searchMarker !== null && parent._searchMarker.length > 0) {
        clearSearchMarkers(parent._searchMarker)
      }
    }
  }
}

/**
 * Deletes `key` as `renderer` renders it.
 *
 * @todo inline this code
 *
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {string} key
 * @param {AbstractRenderer?} [renderer]
 *
 * @private
 * @function
 */
export const nodeMapDelete = (transaction, parent, key, renderer = null) => {
  const c = parent._map.get(key)
  // a newest write the renderer ignores (e.g. one written after a captured past state) is not part
  // of the state the caller addresses: the value it shows was overwritten already — keep the write
  if (c !== undefined && rendererMode(renderer, c) !== 2) {
    c.delete(transaction)
  }
}

/**
 * Cold fallback for `YNode#forEachAttr` on native `Map` (>4 keys) or overflowed `SmallYMap`,
 * kept out-of-line so `YNode#forEachAttr` allocates zero closures/contexts on inline `SmallYMap`.
 *
 * @param {Map<string, Item>} pMap
 * @param {YNode<any>} node
 * @param {(val: any, key: any, ynode: any) => any} f
 */
const nodeForEachAttrSlow = (pMap, node, f) => {
  pMap.forEach((item, key) => {
    if ((item.info & 4) === 0) {
      f(getContentLastValue(item._content), key, node)
    }
  })
}

/**
 * Resume `YNode#forEachAttr` after a callback promoted or overflowed `node._map` past slot `skip`.
 *
 * @param {Map<string, Item>} pMap
 * @param {YNode<any>} node
 * @param {(val: any, key: any, ynode: any) => any} f
 * @param {number} skip
 */
const nodeForEachAttrResume = (pMap, node, f, skip) => {
  const iter = pMap.entries()
  for (let s = skip; s > 0; s--) {
    if (iter.next().done) return
  }
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const item = step.value[1]
    if ((item.info & 4) === 0) {
      f(getContentLastValue(item._content), step.value[0], node)
    }
  }
}

/**
 * @param {Transaction} transaction
 * @param {YNode} parent
 * @param {string} key
 * @param {YValue} value
 *
 * @private
 * @function
 */
export const nodeMapSet = (transaction, parent, key, value) => {
  const pMap = parent._map
  const left = pMap.constructor === SmallYMap
    ? (/** @type {SmallYMap} */ (pMap).get(key) || null)
    : (pMap === EMPTY_YMAP ? null : (pMap.get(key) || null))
  const doc = transaction.doc
  const ownClientId = doc.clientID
  let content
  if (value == null) {
    content = createContentAny1(value)
  } else {
    switch (value.constructor) {
      case Number:
      case Object:
      case Boolean:
      case Array:
      case String:
      case Date:
      case BigInt:
        content = createContentAny1(value)
        break
      case Uint8Array:
        content = new ContentBinary(/** @type {Uint8Array} */ (value))
        break
      default:
        if ($doc.check(value)) {
          content = createContentDocFromDoc(/** @type {Doc} */ (value))
        } else if (value instanceof YNode) {
          content = new ContentType(/** @type {any} */ (value))
        } else {
          throw new Error('Unexpected content type')
        }
    }
  }
  createLocalItem(ownClientId, doc.store.getClock(ownClientId), left, null, parent, key, content).integrate(transaction, 0)
}

/**
 * @param {YNode<any>} parent
 * @param {string} key
 * @return {Object<string,any>|number|null|Array<any>|string|Uint8Array|YNode<any>|undefined}
 *
 * @private
 * @function
 */
export const nodeMapGet = (parent, key) => {
  parent.doc ?? warnPrematureAccess()
  const pMap = parent._map
  const val = pMap.constructor === SmallYMap
    ? /** @type {SmallYMap} */ (pMap).get(key)
    : (pMap === EMPTY_YMAP ? undefined : pMap.get(key))
  return val !== undefined && (val.info & 4) === 0 ? getContentLastValue(val._content) : undefined
}

/**
 * @param {YNode<any>} parent
 * @return {Object<string,Object<string,any>|number|null|Array<any>|string|Uint8Array|YNode<any>|undefined>}
 *
 * @private
 * @function
 */
export const nodeMapGetAll = (parent) => {
  /**
   * @type {Object<string,any>}
   */
  const res = {}
  parent.doc ?? warnPrematureAccess()
  const pMap = parent._map
  if (pMap !== EMPTY_YMAP) {
    if (pMap.constructor === SmallYMap && /** @type {SmallYMap} */ (pMap)._k0 !== SMALL_MAP_OVERFLOW) {
      const sm = /** @type {SmallYMap} */ (pMap)
      const k0 = sm._k0
      if (k0 !== SMALL_MAP_EMPTY) {
        const v0 = /** @type {Item} */ (sm._v0)
        if ((v0.info & 4) === 0) res[k0] = getContentLastValue(v0._content)
        const k1 = sm._k1
        if (k1 !== SMALL_MAP_EMPTY) {
          const v1 = /** @type {Item} */ (sm._v1)
          if ((v1.info & 4) === 0) res[k1] = getContentLastValue(v1._content)
          const k2 = sm._k2
          if (k2 !== SMALL_MAP_EMPTY) {
            const v2 = /** @type {Item} */ (sm._v2)
            if ((v2.info & 4) === 0) res[k2] = getContentLastValue(v2._content)
            const k3 = sm._k3
            if (k3 !== SMALL_MAP_EMPTY) {
              const v3 = /** @type {Item} */ (sm._v3)
              if ((v3.info & 4) === 0) res[k3] = getContentLastValue(v3._content)
            }
          }
        }
      }
    } else {
      pMap.forEach((value, key) => {
        if ((value.info & 4) === 0) {
          res[key] = getContentLastValue(value._content)
        }
      })
    }
  }
  return res
}

/**
 * The item that stands for a map key in a change render. Normally the key's latest item — but a
 * deleted latest item may be churn: set *and* deleted by the change, so excluded from
 * `itemsToRender`, while the change deleted the value it overwrote and the consuming state still
 * holds that one. `insertedItems` identifies churn; step over it to the replaced value. The walk
 * only ever covers items the change itself inserted, never the key's history. A merged tombstone
 * spans several values, so membership is a range lookup. `null` if only churn is left.
 *
 * @param {Item} item the key's latest (deleted) item
 * @param {IdSet} itemsToRender
 * @param {IdSet?} insertedItems
 * @return {Item?}
 */
const mapKeyChangeItem = (item, itemsToRender, insertedItems) => {
  if (insertedItems === null) return item // churn can't be told apart from history
  let i = /** @type {Item?} */ (item)
  while (i !== null && !itemsToRender.intersects(i._client, i._clock, i.length) && insertedItems.has(i._client, i._clock)) i = i.left
  return i
}

/**
 * @todo move this to getContent/getDelta
 *
 * Render the difference to another ydoc (which can be empty) and highlight the differences with
 * attributions.
 *
 * Note that deleted content that was not deleted in prevYdoc is rendered as an insertion with the
 * attribution `{ isDeleted: true, .. }`.
 *
 * @template {delta.DeltaBuilderAny} TypeDelta
 * @param {TypeDelta} d
 * @param {YNode} parent
 * @param {Set<string|null>?} attrsToRender
 * @param {AbstractRenderer?} renderer
 * @param {boolean} deep
 * @param {Set<YNode>|Map<YNode,any>|null} [modified] - set of types that should be rendered as modified children
 * @param {IdSet?} [itemsToRender]
 * @param {any} [opts]
 * @param {any} [optsAll]
 *
 * @private
 * @function
 */
export const nodeMapGetDelta = (d, parent, attrsToRender, renderer, deep, modified, itemsToRender, opts, optsAll) => {
  // @todo support modified ops!
  const insertedItems = /** @type {IdSet?} */ (opts?.insertedItems ?? null)
  /**
   * @param {Item} item
   * @param {string} key
   */
  const renderAttrs = (item, key) => {
    /**
     * The key's rendered state: its newest write that the renderer does not ignore, if that write
     * renders (alive, or deleted under an attribution — a diff view). `hasValue === false` if that
     * write is a tombstone (deleted, unattributed): the key is deleted in the rendered state.
     */
    let hasValue = false
    let deleted = false
    /** @type {Array<ContentAttribute<any>>?} */
    let attrs = null
    /** @type {any} */
    let c
    // Walk the key's item chain (`_map` entry, then `left` through the values it overwrote) to its
    // newest write that is part of the rendered state. The list walk lets the renderer decide every
    // item; the map walk only steps over writes the renderer ignores (`hasItem() === 2`, e.g.
    // everything written after a captured past state) and churn inside a change render. Full and
    // change renders walk identically — that keeps the maintained `delta` cache equal to a fresh
    // render.
    for (;;) {
      if (item.deleted && itemsToRender != null) {
        const _item = mapKeyChangeItem(item, itemsToRender, insertedItems)
        if (_item === null) return
        item = _item
      }
      const mode = rendererMode(renderer, item)
      if (mode === 2) {
        // ignored: the key holds the value this write overwrote, if any
        if (item.left === null) return
        item = item.left
        continue
      }
      if (mode === 0) {
        // generic fast path — the item's own fields, no renderer involved
        if (!item.deleted) {
          hasValue = true
          c = getContentLastValue(item._content)
        }
      } else {
        /**
         * @type {Array<AttributedContent<any>>}
         */
        const cs = []
        const r = /** @type {AbstractRenderer} */ (renderer) // mode 1 implies a renderer
        r.readContent(cs, item._client, item._clock, item.deleted, item.content, 1)
        // The pieces are the item's writes in clock order (overwrites by one client merge into a
        // single item), without the ignored ones. The newest decides: it renders, or it is a
        // tombstone (`renderContent` in `toDelta` uses the same predicate).
        const last = cs.length > 0 ? cs[cs.length - 1] : null
        if (last !== null && last.render && (!last.deleted || last.attrs != null)) {
          hasValue = true
          deleted = last.deleted
          attrs = last.attrs
          c = getContentLastValue(last.content)
        }
      }
      break
    }
    if (!hasValue) {
      // Tombstone: the key is deleted in the rendered state. A change render emits the removal if
      // this change deleted it, so consumers (the `YEvent` delta, RDT bindings, the maintained
      // `delta` cache) can apply it; a full-state render omits the key.
      if (itemsToRender != null && itemsToRender.intersects(item._client, item._clock, item.length)) d.deleteAttr(key)
      return
    }
    const attribution = createAttributionFromAttributionItems(attrs, deleted)
    const isNewAttrItem = itemsToRender != null && itemsToRender.has(item._client, item._clock + item.length - 1) && !opts?.retainInserts
    if (deleted) {
      // A deleted write renders only under attribution (suggestion view / diff renderer, in a
      // full-state or an event-driven render). The attribute is still observable in the rendered
      // state, so emit a positive `SetAttrOp` carrying the attribution metadata — matching how
      // content children are rendered for the same case (positive `InsertOp` with attribution,
      // never `DeleteOp`). Also re-emit when the change happened *inside* the still-rendered value
      // (`modified` contains the value type but the attr's own map item is not part of the change):
      // the deleted value has no modifyAttr path, and a full-state `setAttr` replace is idempotent.
      if (itemsToRender == null || itemsToRender.intersects(item._client, item._clock, item.length) || (c instanceof YNode && modified != null && modified.has(c))) {
        if (deep && c instanceof YNode) {
          // full-state value render: a positive `setAttr` *replaces* the attr value on the
          // consuming side, so the nested type must render as its full attributed state
          // (change-scoped opts like `itemsToRender` would render bare retains here)
          c = /** @type {any} */(c).toDelta({ renderer, deep: true })
        }
        d.setAttr(key, c, attribution)
      }
    } else if (deep && c instanceof YNode && modified?.has(c) && !isNewAttrItem) {
      // the attr item itself may be part of the change too (e.g. its insert-suggestion was accepted
      // along with its content): carry its attribution as the `modifyAttr` tri-state — merge when
      // present, clear (`null`) when gone, skip (`undefined`) when the item is not in the change
      d.modifyAttr(key, c.toDelta(opts), itemsToRender != null && itemsToRender.has(item._client, item._clock + item.length - 1) ? (attribution ?? null) : undefined)
    } else {
      if (deep && c instanceof YNode) {
        // full-state value render, as in the deleted case above: `setAttr` replaces the value on the
        // consuming side, and the change-scoped opts only happen to yield the full state when every
        // item inside the node is in `itemsToRender` (a partial accept / a hand-built id set is not)
        c = /** @type {any} */(c).toDelta({ renderer, deep: true })
      }
      d.setAttr(key, c, attribution)
    }
  }
  if (attrsToRender == null) {
    parent._map.forEach(renderAttrs)
  } else {
    attrsToRender.forEach(key => key != null && renderAttrs(/** @type {Item} */ (parent._map.get(key)), key))
  }
}

/**
 * @param {YNode<any>} parent
 * @param {string} key
 * @return {boolean}
 *
 * @private
 * @function
 */
export const nodeMapHas = (parent, key) => {
  parent.doc ?? warnPrematureAccess()
  const pMap = parent._map
  const val = pMap.constructor === SmallYMap
    ? /** @type {SmallYMap} */ (pMap).get(key)
    : (pMap === EMPTY_YMAP ? undefined : pMap.get(key))
  return val !== undefined && (val.info & 4) === 0
}

const _YNodeAttrIterProto = Object.getPrototypeOf(Object.getPrototypeOf(new Map().entries()))

/**
 * Lightweight live attribute iterator for `YNode` (`0`=[key, Item], `1`=key, `2`=value,
 * `3`=[key, value]). Lazily binds `type._map.entries()` on first `.next()` (so `0 -> 1` and
 * un-started `4 -> 5` transitions match native `Map`), forwards `.return()` to eagerly release
 * underlying `SmallYMapIterator`s on early exit, and nulls references on completion.
 *
 * @template T
 */
class YNodeAttrIterator {
  /**
   * @param {YNode<any>} type
   * @param {number} mode
   */
  constructor (type, mode) {
    /** @type {YNode<any> | null} */
    this._type = type
    /** @type {number} */
    this._mode = mode
    /** @type {MapIterator<[string, Item]> | null} */
    this._iter = null
    /** @type {boolean} */
    this._done = false
  }

  /**
   * @return {IteratorResult<T, undefined>}
   */
  next () {
    if (this._done) {
      return { value: undefined, done: true }
    }
    let iter = this._iter
    if (iter === null) {
      const type = /** @type {YNode<any>} */ (this._type)
      const pMap = type._map
      if (pMap === EMPTY_YMAP) {
        this._done = true
        this._type = null
        return { value: undefined, done: true }
      }
      iter = pMap.entries()
      this._iter = iter
      this._type = null
    }
    for (;;) {
      const step = iter.next()
      if (step.done) {
        this._done = true
        this._iter = null
        return { value: undefined, done: true }
      }
      const entry = step.value
      if ((entry[1].info & 4) === 0) {
        const m = this._mode
        if (m === 1) return { value: /** @type {any} */ (entry[0]), done: false }
        if (m === 2) return { value: /** @type {any} */ (getContentLastValue(entry[1]._content)), done: false }
        if (m === 3) return { value: /** @type {any} */ ([entry[0], getContentLastValue(entry[1]._content)]), done: false }
        return { value: /** @type {any} */ (entry), done: false }
      }
    }
  }

  /**
   * @param {any} [value]
   * @return {IteratorResult<T, any>}
   */
  return (value) {
    this._done = true
    this._type = null
    const iter = this._iter
    if (iter !== null) {
      this._iter = null
      if (typeof iter.return === 'function') {
        iter.return()
      }
    }
    return { value, done: true }
  }

  /**
   * @return {this}
   */
  [Symbol.iterator] () {
    return this
  }
}
Object.setPrototypeOf(YNodeAttrIterator.prototype, _YNodeAttrIterProto)

/**
 * @param {YNode<any> & { _map: Map<string, Item> }} type
 * @return {IterableIterator<Array<any>>}
 *
 * @private
 * @function
 */
export const createMapIterator = type => {
  type.doc ?? warnPrematureAccess()
  return /** @type {any} */ (new YNodeAttrIterator(type, 0))
}

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentType}
 */
export const readContentType = decoder => new ContentType(readYNode(decoder))

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentString}
 */
export const readContentString = decoder => {
  const str = decoder.readString()
  if (str.length === 0) {
    throw error.unexpectedCase()
  }
  return new ContentString(str)
}

/**
 * Decode a single JSON-encoded item element from `decoder`.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {any}
 */
const readJSONElement = decoder => {
  const c = decoder.readString()
  return c === 'undefined' ? undefined : JSON.parse(c)
}

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentJSON}
 */
export const readContentJSON = decoder => {
  const len = decoder.readLen()
  if (len <= 0) {
    throw error.unexpectedCase()
  }
  if ('stringDecoder' in decoder) {
    const remStr = decoder._rawStrMode
      ? (decoder._rawStrEnd - decoder._rawStrPos + (decoder._rawPendingLowSurr !== 0 ? 1 : 0))
      : (decoder.stringDecoder.str.length - decoder.stringDecoder.spos)
    if (len > remStr) {
      throw error.create('Unexpected end of array')
    }
  } else if (len * 2 > decoder.restDecoder.arr.length - decoder.restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (len === 1) {
    return new ContentJSON([readJSONElement(decoder)])
  }
  if (len === 2) {
    return new ContentJSON([readJSONElement(decoder), readJSONElement(decoder)])
  }
  if (len <= 256) {
    const cs = new Array(len)
    for (let i = 0; i < len; i++) {
      cs[i] = readJSONElement(decoder)
    }
    return new ContentJSON(cs)
  }
  const cs = []
  for (let i = 0; i < len; i++) {
    cs.push(readJSONElement(decoder))
  }
  return new ContentJSON(cs)
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentFormat}
 */
export const readContentFormat = decoder => {
  const key = decoder.readKey()
  const stdRest = isStandardRestDecoder(decoder)
  const isV1 = stdRest && decoder.readJSON === UpdateDecoderV1.prototype.readJSON
  const isV2 = stdRest && !isV1 && decoder.readJSON === UpdateDecoderV2.prototype.readJSON
  if (isV1 || isV2) {
    const rest = decoder.restDecoder
    const startPos = rest.pos
    const arr = rest.arr
    const arrLen = arr.length
    if (startPos < arrLen) {
      let isObj = false
      if (isV2) {
        isObj = arr[startPos] === 118
      } else {
        const b0 = arr[startPos]
        let byteLen = -1
        let payloadPos = startPos
        if (b0 < 128) {
          byteLen = b0
          payloadPos = startPos + 1
        } else if (startPos + 1 < arrLen) {
          const b1 = arr[startPos + 1]
          if (b1 < 128) {
            byteLen = (b0 & 0x7f) | (b1 << 7)
            payloadPos = startPos + 2
          }
        }
        isObj = byteLen >= 2 && byteLen <= 256 && byteLen <= arrLen - payloadPos && arr[payloadPos] === 0x7b
      }
      if (isObj) {
        const dec = /** @type {UpdateDecoderV1 | UpdateDecoderV2} */ (decoder)
        if (dec._cfObjArr !== arr) {
          dec._cfObjCache = null
          dec._cfObjCacheSize = 0
          dec._cfObjArr = arr
        }
        const cache = dec._cfObjCache
        /** @type {Array<any> | undefined} */
        let entries
        if (cache !== null) {
          entries = cache.get(key)
          if (entries !== undefined) {
            for (let i = 0; i < entries.length; i += 3) {
              const refStart = /** @type {number} */ (entries[i])
              const len = /** @type {number} */ (entries[i + 1])
              if (len <= arrLen - startPos) {
                let match = true
                for (let j = 0; j < len; j++) {
                  if (arr[startPos + j] !== arr[refStart + j]) {
                    match = false
                    break
                  }
                }
                if (match) {
                  rest.pos = startPos + len
                  return /** @type {ContentFormat} */ (entries[i + 2])
                }
              }
            }
          }
        }
        const cf = createContentFormat(key, decoder.readJSON())
        const len = rest.pos - startPos
        if (Object.isFrozen(cf) && len > 0 && len <= 256 && dec._cfObjCacheSize < 64) {
          if (entries === undefined) {
            let c = dec._cfObjCache
            if (c === null) {
              c = new Map()
              dec._cfObjCache = c
            }
            entries = []
            c.set(key, entries)
          }
          if (entries.length < 48) {
            entries.push(startPos, len, cf)
            dec._cfObjCacheSize++
          }
        }
        return cf
      }
    }
  }
  return createContentFormat(key, decoder.readJSON())
}

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentEmbed}
 */
export const readContentEmbed = decoder => new ContentEmbed(decoder.readJSON())

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentDoc}
 */
export const readContentDoc = decoder => {
  const guid = decoder.readString()
  const opts = decoder.readAny()
  if (opts === null || typeof opts !== 'object' || opts.constructor !== Object) {
    throw error.unexpectedCase()
  }
  return new ContentDoc(guid, opts)
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {ContentAny}
 */
export const readContentAny = decoder => {
  const len = decoder.readLen()
  if (len <= 0) {
    throw error.unexpectedCase()
  }
  if (len > decoder.restDecoder.arr.length - decoder.restDecoder.pos) {
    throw error.create('Unexpected end of array')
  }
  if (len === 1) {
    return createContentAny1(decoder.readAny())
  }
  if (len === 2) {
    return new ContentAny([decoder.readAny(), decoder.readAny()])
  }
  if (len <= 256) {
    const cs = new Array(len)
    for (let i = 0; i < len; i++) {
      cs[i] = decoder.readAny()
    }
    return new ContentAny(cs)
  }
  const cs = []
  for (let i = 0; i < len; i++) {
    cs.push(decoder.readAny())
  }
  return new ContentAny(cs)
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2 } decoder
 * @return {ContentBinary}
 */
export const readContentBinary = decoder => new ContentBinary(decoder.readBuf())

/**
 * @private
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2 } decoder
 * @return {ContentDeleted}
 */
export const readContentDeleted = decoder => {
  const len = decoder.readLen()
  if (len <= 0) {
    throw error.unexpectedCase()
  }
  return createContentDeleted(len)
}

/**
 * A lookup map for reading Item content.
 *
 * @type {Array<function(UpdateDecoderV1 | UpdateDecoderV2):AbstractContent>}
 */
export const contentRefs = [
  () => { error.unexpectedCase() }, // GC is not ItemContent
  readContentDeleted, // 1
  readContentJSON, // 2
  readContentBinary, // 3
  readContentString, // 4
  readContentEmbed, // 5
  readContentFormat, // 6
  readContentType, // 7
  readContentAny, // 8
  readContentDoc, // 9
  () => { error.unexpectedCase() } // 10 - Skip is not ItemContent
]

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @param {number} info
 */
export const readItemContent = (decoder, info) => {
  const ref = info & binary.BITS5
  if (ref >= contentRefs.length) {
    throw error.unexpectedCase()
  }
  return contentRefs[ref](decoder)
}

/**
 * Decode Item content, returning raw `string` directly for `ref === 4` (`ContentString`) to
 * avoid allocating 32B `ContentString` wrapper objects on the heap.
 *
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @param {number} info
 * @return {import('./structs/Item.js').AbstractContent | string}
 */
export const readItemContentRaw = (decoder, info) => {
  switch (info & binary.BITS5) {
    case 4: {
      const str = decoder.readString()
      if (str.length === 0) {
        throw error.unexpectedCase()
      }
      return str
    }
    case 1:
      return readContentDeleted(decoder)
    case 6:
      return readContentFormat(decoder)
    case 7:
      return readContentType(decoder)
    case 8:
      return readContentAny(decoder)
    case 2:
      return readContentJSON(decoder)
    case 3:
      return readContentBinary(decoder)
    case 5:
      return readContentEmbed(decoder)
    case 9:
      return readContentDoc(decoder)
    default:
      throw error.unexpectedCase()
  }
}

/**
 * @param {UpdateDecoderV1 | UpdateDecoderV2} decoder
 * @return {YNode}
 *
 * @private
 * @function
 */
export const readYNode = decoder => {
  const typeRef = decoder.readTypeRef()
  if (typeRef < 0 || typeRef > YXmlTextRefID) {
    throw error.unexpectedCase()
  }
  const ynode = new YNode(typeRef === YXmlElementRefID || typeRef === YXmlHookRefID ? decoder.readKey() : null)
  ynode._flags = (ynode._flags & ~YNODE_FLAG_TYPE_REF_MASK) | (typeRef & YNODE_FLAG_TYPE_REF_MASK)
  return ynode
}
