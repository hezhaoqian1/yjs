import * as error from 'lib0/error'
import * as binary from 'lib0/binary'
import * as env from 'lib0/environment'
import * as object from 'lib0/object'

import { AbstractStruct, _rawStructId } from '../structs/AbstractStruct.js'

import { ID, createID, findRootTypeKey } from '../utils/ID.js'
import { createGCRaw } from '../structs/GC.js'
import { writeLeftIDRaw, writeRightIDRaw } from '../utils/UpdateEncoder.js'

import {
  defaultGcFilter,
  recordGcMergeRange,
  replaceStruct,
  findIndexSS,
  findIndexSSFrom,
  findIndexSSBackward,
  getItemCleanEndRaw,
  addChangedTypeToTransaction
} from '../utils/transaction-helpers.js'

const isDevMode = env.getVariable('node_env') === 'development'

/**
 * Shared read-only empty `Map` sentinel for attribute-free `YNode._map` instances,
 * materialized lazily to a 4-slot inline `SmallYMap` on first map-attribute integration
 * and promoted to a native `Map` at >4 distinct keys.
 * In `development` mode, mutators throw loudly to catch accidental direct writes while
 * production keeps the exact stock `Map` V8 hidden class (zero polymorphic IC overhead
 * on attribute-free workloads).
 *
 * @type {Map<string, Item>}
 */
export const EMPTY_YMAP = new Map()
if (isDevMode) {
  EMPTY_YMAP.set = () => { throw error.unexpectedCase() }
  EMPTY_YMAP.delete = () => { throw error.unexpectedCase() }
  EMPTY_YMAP.clear = () => { throw error.unexpectedCase() }
}

/**
 * Private empty-slot sentinel for `SmallYMap` (distinct from `undefined`, `null`, `''`,
 * `'__proto__'`, `Symbol`, etc.).
 *
 * @private
 * @type {any}
 */
export const SMALL_MAP_EMPTY = {}

/**
 * Private overflow-mode sentinel stored in `SmallYMap._k0` when an external direct
 * `.set()` call pushes a `SmallYMap` past 4 inline entries (`_v0` then holds a native `Map`).
 *
 * @private
 * @type {any}
 */
export const SMALL_MAP_OVERFLOW = {}

// Fast depth-0 scalar frame for non-nested `SmallYMap#forEach` (zero array indexing, zero alloc),
// with a pre-sized LIFO overflow stack for arbitrarily nested re-entrant `forEach` calls.
/** @type {SmallYMap | null} */
let _fe0Map = null
let _fe0Cursor = 0
/** @type {MapIterator<[string, Item]> | null} */
let _fe0Iter = null
/** @type {Array<SmallYMap | null>} */
const _feMap = [null, null, null, null, null, null, null, null]
/** @type {Array<number>} */
const _feCursor = [0, 0, 0, 0, 0, 0, 0, 0]
/** @type {Array<MapIterator<[string, Item]> | null>} */
const _feIter = [null, null, null, null, null, null, null, null]
let _feLen = 0

// Active `SmallYMapIterator` registry for exact live-mutation tracking (`delete`/`clear`/overflow).
// Uses an O(1) swap-remove array in normal usage (`< 32` concurrent iterators, length 0 when idle)
// and automatically demotes to `WeakRef` storage under pathological abandoned-iterator churn so
// un-exhausted manual iterators never cause unbounded retention.
/** @type {Array<SmallYMapIterator<any>>} */
const _activeIters = []
/** @type {Array<WeakRef<SmallYMapIterator<any>>>} */
const _weakIters = []
let _weakSweepThreshold = 64

/**
 * @param {SmallYMapIterator<any>} iter
 */
const _registerSmallMapIter = iter => {
  if (_activeIters.length < 32) {
    iter._regIdx = _activeIters.length
    _activeIters.push(iter)
    return
  }
  if (_weakIters.length >= _weakSweepThreshold) {
    let w = 0
    for (let i = 0; i < _weakIters.length; i++) {
      const ref = _weakIters[i]
      const it = ref.deref()
      if (it !== undefined && it._map !== null && it._overflowIter === null) {
        _weakIters[w++] = ref
      }
    }
    _weakIters.length = w
    _weakSweepThreshold = w >= 32 ? w * 2 : 64
  }
  for (let i = 0; i < _activeIters.length; i++) {
    const existing = _activeIters[i]
    existing._regIdx = -2
    _weakIters.push(new WeakRef(existing))
  }
  _activeIters.length = 0
  iter._regIdx = -2
  _weakIters.push(new WeakRef(iter))
}

/**
 * @param {SmallYMapIterator<any>} iter
 */
const _unregisterSmallMapIter = iter => {
  const idx = iter._regIdx
  if (idx >= 0) {
    const last = /** @type {SmallYMapIterator<any>} */ (_activeIters.pop())
    if (idx < _activeIters.length) {
      _activeIters[idx] = last
      last._regIdx = idx
    }
    iter._regIdx = -1
  } else if (idx === -2) {
    iter._regIdx = -1
  }
}

/**
 * @param {SmallYMap} map
 * @param {number} pos
 */
const _notifySmallMapDelete = (map, pos) => {
  if (_fe0Map === map && _fe0Iter === null && pos < _fe0Cursor) {
    _fe0Cursor--
  }
  for (let i = 0; i < _feLen; i++) {
    if (_feMap[i] === map && _feIter[i] === null && pos < _feCursor[i]) {
      _feCursor[i]--
    }
  }
  for (let i = 0; i < _activeIters.length; i++) {
    const it = _activeIters[i]
    if (it._map === map && it._overflowIter === null && pos < it._cursor) {
      it._cursor--
    }
  }
  if (_weakIters.length > 0) {
    let w = 0
    for (let i = 0; i < _weakIters.length; i++) {
      const ref = _weakIters[i]
      const it = ref.deref()
      if (it !== undefined && it._map !== null && it._overflowIter === null) {
        if (it._map === map && pos < it._cursor) {
          it._cursor--
        }
        _weakIters[w++] = ref
      }
    }
    _weakIters.length = w
  }
}

/**
 * @param {SmallYMap} map
 */
const _notifySmallMapClear = map => {
  if (_fe0Map === map && _fe0Iter === null) {
    _fe0Cursor = 0
  }
  for (let i = 0; i < _feLen; i++) {
    if (_feMap[i] === map && _feIter[i] === null) {
      _feCursor[i] = 0
    }
  }
  for (let i = 0; i < _activeIters.length; i++) {
    const it = _activeIters[i]
    if (it._map === map && it._overflowIter === null) {
      it._cursor = 0
    }
  }
  if (_weakIters.length > 0) {
    let w = 0
    for (let i = 0; i < _weakIters.length; i++) {
      const ref = _weakIters[i]
      const it = ref.deref()
      if (it !== undefined && it._map !== null && it._overflowIter === null) {
        if (it._map === map) {
          it._cursor = 0
        }
        _weakIters[w++] = ref
      }
    }
    _weakIters.length = w
  }
}

/**
 * @param {SmallYMap} map
 * @param {Map<string, Item>} nativeMap
 */
const _notifySmallMapOverflow = (map, nativeMap) => {
  if (_fe0Map === map && _fe0Iter === null) {
    const iter = nativeMap.entries()
    for (let s = _fe0Cursor; s > 0; s--) {
      iter.next()
    }
    _fe0Iter = iter
  }
  for (let i = 0; i < _feLen; i++) {
    if (_feMap[i] === map && _feIter[i] === null) {
      const iter = nativeMap.entries()
      for (let s = _feCursor[i]; s > 0; s--) {
        iter.next()
      }
      _feIter[i] = iter
    }
  }
  for (let i = _activeIters.length - 1; i >= 0; i--) {
    const it = _activeIters[i]
    if (it._map === map && it._overflowIter === null) {
      const iter = it._kind === 0
        ? nativeMap.entries()
        : it._kind === 1
          ? nativeMap.keys()
          : nativeMap.values()
      for (let s = it._cursor; s > 0; s--) {
        iter.next()
      }
      it._overflowIter = iter
      _unregisterSmallMapIter(it)
    }
  }
  if (_weakIters.length > 0) {
    let w = 0
    for (let i = 0; i < _weakIters.length; i++) {
      const ref = _weakIters[i]
      const it = ref.deref()
      if (it !== undefined && it._map !== null && it._overflowIter === null) {
        if (it._map === map) {
          const iter = it._kind === 0
            ? nativeMap.entries()
            : it._kind === 1
              ? nativeMap.keys()
              : nativeMap.values()
          for (let s = it._cursor; s > 0; s--) {
            iter.next()
          }
          it._overflowIter = iter
          it._regIdx = -1
          continue
        }
        _weakIters[w++] = ref
      }
    }
    _weakIters.length = w
  }
}

const _IteratorProto = Object.getPrototypeOf(Object.getPrototypeOf(new Map().entries()))

/**
 * Lightweight non-generator iterator for inline `SmallYMap` instances (`0`=entries, `1`=keys,
 * `2`=values). Tracks an exact live cursor updated on `delete`/`clear`/overflow so iteration
 * semantics match ECMAScript `Map` 1:1.
 *
 * @template T
 */
class SmallYMapIterator {
  /**
   * @param {SmallYMap} map
   * @param {number} kind
   */
  constructor (map, kind) {
    /** @type {SmallYMap | null} */
    this._map = map
    /** @type {number} */
    this._cursor = 0
    /** @type {number} */
    this._kind = kind
    /** @type {MapIterator<any> | null} */
    this._overflowIter = null
    /** @type {number} */
    this._regIdx = -1
  }

  /**
   * @return {IteratorResult<T, undefined>}
   */
  next () {
    const ov = this._overflowIter
    if (ov !== null) {
      const step = ov.next()
      if (step.done) {
        this._overflowIter = null
        this._map = null
      }
      return step
    }
    const map = this._map
    if (map === null) {
      return { value: undefined, done: true }
    }
    if (map._k0 === SMALL_MAP_OVERFLOW) {
      const backing = /** @type {Map<string, Item>} */ (map._v0)
      const iter = this._kind === 0
        ? backing.entries()
        : this._kind === 1
          ? backing.keys()
          : backing.values()
      this._overflowIter = iter
      const step = iter.next()
      if (step.done) {
        this._overflowIter = null
        this._map = null
      }
      return /** @type {any} */ (step)
    }
    const c = this._cursor
    if (c >= 4) {
      _unregisterSmallMapIter(this)
      this._map = null
      return { value: undefined, done: true }
    }
    const k = c === 0 ? map._k0 : c === 1 ? map._k1 : c === 2 ? map._k2 : map._k3
    if (k === SMALL_MAP_EMPTY) {
      _unregisterSmallMapIter(this)
      this._map = null
      return { value: undefined, done: true }
    }
    this._cursor = c + 1
    if (this._regIdx === -1) {
      _registerSmallMapIter(this)
    }
    if (this._kind === 1) {
      return { value: /** @type {any} */ (k), done: false }
    }
    const v = c === 0 ? map._v0 : c === 1 ? map._v1 : c === 2 ? map._v2 : map._v3
    return {
      value: /** @type {any} */ (this._kind === 0 ? [k, v] : v),
      done: false
    }
  }

  /**
   * @param {any} [value]
   * @return {IteratorResult<T, any>}
   */
  return (value) {
    const ov = this._overflowIter
    if (ov !== null) {
      this._overflowIter = null
      if (typeof ov.return === 'function') {
        ov.return()
      }
    }
    _unregisterSmallMapIter(this)
    this._map = null
    return { value, done: true }
  }

  /**
   * @return {this}
   */
  [Symbol.iterator] () {
    return this
  }

  /**
   * @return {string}
   */
  get [Symbol.toStringTag] () {
    return 'Map Iterator'
  }
}
Object.setPrototypeOf(SmallYMapIterator.prototype, _IteratorProto)

/**
 * Cold `NaN` key lookup helper for `SmallYMap#get`.
 *
 * @param {SmallYMap} map
 * @return {Item | undefined}
 */
const _getSmallMapNaN = map => {
  if (Number.isNaN(map._k0)) return map._v0
  if (Number.isNaN(map._k1)) return map._v1
  if (Number.isNaN(map._k2)) return map._v2
  if (Number.isNaN(map._k3)) return map._v3
  return undefined
}

/**
 * Cold `NaN` key presence helper for `SmallYMap#has`.
 *
 * @param {SmallYMap} map
 * @return {boolean}
 */
const _hasSmallMapNaN = map =>
  Number.isNaN(map._k0) || Number.isNaN(map._k1) || Number.isNaN(map._k2) || Number.isNaN(map._k3)

/**
 * Cold `NaN` key update/append helper for `SmallYMap#_setInline`, kept out-of-line so the
 * string-key fast path in `_setInline` stays small enough for V8 TurboFan inlining.
 *
 * @param {SmallYMap} map
 * @param {Item} value
 * @return {boolean}
 */
const _setInlineNaN = (map, value) => {
  const k0 = map._k0
  if (k0 === SMALL_MAP_EMPTY) {
    map._k0 = NaN
    map._v0 = value
    return true
  }
  if (Number.isNaN(k0)) {
    map._v0 = value
    return true
  }
  const k1 = map._k1
  if (k1 === SMALL_MAP_EMPTY) {
    map._k1 = NaN
    map._v1 = value
    return true
  }
  if (Number.isNaN(k1)) {
    map._v1 = value
    return true
  }
  const k2 = map._k2
  if (k2 === SMALL_MAP_EMPTY) {
    map._k2 = NaN
    map._v2 = value
    return true
  }
  if (Number.isNaN(k2)) {
    map._v2 = value
    return true
  }
  const k3 = map._k3
  if (k3 === SMALL_MAP_EMPTY) {
    map._k3 = NaN
    map._v3 = value
    return true
  }
  if (Number.isNaN(k3)) {
    map._v3 = value
    return true
  }
  return false
}

/**
 * Cold overflow fallback for `SmallYMap#forEach`, kept out-of-line so `SmallYMap#forEach`
 * contains zero nested closures and allocates zero V8 `FunctionContext` objects on inline calls.
 *
 * @param {SmallYMap} map
 * @param {(value: Item, key: string, map: Map<string, Item>) => void} callbackFn
 * @param {any} thisArg
 */
const _forEachSmallMapOverflow = (map, callbackFn, thisArg) => {
  const backing = /** @type {Map<string, Item>} */ (map._v0)
  if (thisArg === undefined) {
    backing.forEach((v, k) => { callbackFn(v, k, map) })
  } else {
    backing.forEach((v, k) => { callbackFn.call(thisArg, v, k, map) })
  }
}

/**
 * Resume depth-0 `SmallYMap#forEach` after a live mutation (`delete`, `clear`, or overflow)
 * or when a non-undefined `thisArg` was supplied.
 *
 * @param {SmallYMap} map
 * @param {(value: Item, key: string, map: Map<string, Item>) => void} callbackFn
 * @param {any} thisArg
 */
const _forEachSmallMapSlow0 = (map, callbackFn, thisArg) => {
  for (;;) {
    const iter = _fe0Iter
    if (iter !== null) {
      for (let step = iter.next(); !step.done; step = iter.next()) {
        const entry = step.value
        if (thisArg === undefined) {
          callbackFn(entry[1], entry[0], map)
        } else {
          callbackFn.call(thisArg, entry[1], entry[0], map)
        }
      }
      return
    }
    const c = _fe0Cursor
    if (c >= 4) return
    const k = c === 0 ? map._k0 : c === 1 ? map._k1 : c === 2 ? map._k2 : map._k3
    if (k === SMALL_MAP_EMPTY) return
    const v = c === 0 ? map._v0 : c === 1 ? map._v1 : c === 2 ? map._v2 : map._v3
    _fe0Cursor = c + 1
    if (thisArg === undefined) {
      callbackFn(v, k, map)
    } else {
      callbackFn.call(thisArg, v, k, map)
    }
  }
}

/**
 * Re-entrant nested `SmallYMap#forEach` when depth-0 `_fe0Map` is already occupied.
 *
 * @param {SmallYMap} map
 * @param {(value: Item, key: string, map: Map<string, Item>) => void} callbackFn
 * @param {any} thisArg
 */
const _forEachSmallMapNested = (map, callbackFn, thisArg) => {
  const fi = _feLen++
  _feMap[fi] = map
  _feCursor[fi] = 0
  _feIter[fi] = null
  try {
    for (;;) {
      const iter = /** @type {MapIterator<[string, Item]> | null} */ (_feIter[fi])
      if (iter !== null) {
        for (let step = iter.next(); !step.done; step = iter.next()) {
          const entry = step.value
          if (thisArg === undefined) {
            callbackFn(entry[1], entry[0], map)
          } else {
            callbackFn.call(thisArg, entry[1], entry[0], map)
          }
        }
        return
      }
      const c = _feCursor[fi]
      if (c >= 4) return
      const k = c === 0 ? map._k0 : c === 1 ? map._k1 : c === 2 ? map._k2 : map._k3
      if (k === SMALL_MAP_EMPTY) return
      const v = c === 0 ? map._v0 : c === 1 ? map._v1 : c === 2 ? map._v2 : map._v3
      _feCursor[fi] = c + 1
      if (thisArg === undefined) {
        callbackFn(v, k, map)
      } else {
        callbackFn.call(thisArg, v, k, map)
      }
    }
  } finally {
    _feMap[fi] = null
    _feIter[fi] = null
    _feLen = fi
  }
}

/**
 * Compact 4-slot inline `Map<string, Item>` backing `YNode._map` for attributed nodes with
 * 1..4 distinct keys (`88 B` shallow, 0 owned sub-arrays vs `184 B` for `Map` + `OrderedHashMap`).
 * `setNodeMap` promotes `YNode._map` directly to a native `Map` on the 5th distinct key so
 * larger maps have zero wrapper overhead; direct `.set()` calls past 4 keys transparently
 * transition `_k0/_v0` to an internal overflow `Map`.
 *
 * @private
 * @implements {Map<string, Item>}
 */
export class SmallYMap {
  /**
   * @param {string} [k0]
   * @param {Item} [v0]
   */
  constructor (k0, v0) {
    if (arguments.length === 0) {
      /** @type {any} */
      this._k0 = SMALL_MAP_EMPTY
      /** @type {any} */
      this._v0 = SMALL_MAP_EMPTY
    } else {
      /** @type {any} */
      this._k0 = typeof k0 === 'number' && k0 === 0 ? 0 : k0
      /** @type {any} */
      this._v0 = v0
    }
    /** @type {any} */
    this._k1 = SMALL_MAP_EMPTY
    /** @type {any} */
    this._v1 = SMALL_MAP_EMPTY
    /** @type {any} */
    this._k2 = SMALL_MAP_EMPTY
    /** @type {any} */
    this._v2 = SMALL_MAP_EMPTY
    /** @type {any} */
    this._k3 = SMALL_MAP_EMPTY
    /** @type {any} */
    this._v3 = SMALL_MAP_EMPTY
  }

  /**
   * @return {number}
   */
  get size () {
    const k0 = this._k0
    if (k0 === SMALL_MAP_EMPTY) return 0
    if (k0 === SMALL_MAP_OVERFLOW) return /** @type {Map<string, Item>} */ (this._v0).size
    if (this._k1 === SMALL_MAP_EMPTY) return 1
    if (this._k2 === SMALL_MAP_EMPTY) return 2
    if (this._k3 === SMALL_MAP_EMPTY) return 3
    return 4
  }

  /**
   * @return {string}
   */
  get [Symbol.toStringTag] () {
    return 'Map'
  }

  /**
   * @param {string} key
   * @return {Item | undefined}
   */
  get (key) {
    const k0 = this._k0
    if (k0 === key) return this._v0
    if (this._k1 === key) return this._v1
    if (this._k2 === key) return this._v2
    if (this._k3 === key) return this._v3
    if (k0 === SMALL_MAP_OVERFLOW) return /** @type {Map<string, Item>} */ (this._v0).get(key)
    if (typeof key === 'number' && Number.isNaN(key)) return _getSmallMapNaN(this)
    return undefined
  }

  /**
   * @param {string} key
   * @return {boolean}
   */
  has (key) {
    const k0 = this._k0
    if (k0 === key || this._k1 === key || this._k2 === key || this._k3 === key) return true
    if (k0 === SMALL_MAP_OVERFLOW) return /** @type {Map<string, Item>} */ (this._v0).has(key)
    if (typeof key === 'number' && Number.isNaN(key)) return _hasSmallMapNaN(this)
    return false
  }

  /**
   * Update an existing inline slot or append into the first free slot (`<= 4` keys).
   * Returns `false` if already in `SMALL_MAP_OVERFLOW` mode or if all 4 slots are
   * occupied by distinct keys (signaling `setNodeMap` to promote to a native `Map`).
   *
   * @param {string} key
   * @param {Item} value
   * @return {boolean}
   */
  _setInline (key, value) {
    const k0 = this._k0
    if (k0 === SMALL_MAP_OVERFLOW) return false
    if (typeof key === 'number') {
      if (key === 0) {
        key = /** @type {any} */ (0)
      } else if (Number.isNaN(key)) {
        return _setInlineNaN(this, value)
      }
    }
    if (k0 === SMALL_MAP_EMPTY) {
      this._k0 = key
      this._v0 = value
      return true
    }
    if (k0 === key) {
      this._v0 = value
      return true
    }
    const k1 = this._k1
    if (k1 === SMALL_MAP_EMPTY) {
      this._k1 = key
      this._v1 = value
      return true
    }
    if (k1 === key) {
      this._v1 = value
      return true
    }
    const k2 = this._k2
    if (k2 === SMALL_MAP_EMPTY) {
      this._k2 = key
      this._v2 = value
      return true
    }
    if (k2 === key) {
      this._v2 = value
      return true
    }
    const k3 = this._k3
    if (k3 === SMALL_MAP_EMPTY) {
      this._k3 = key
      this._v3 = value
      return true
    }
    if (k3 === key) {
      this._v3 = value
      return true
    }
    return false
  }

  /**
   * Build a native `Map` containing all existing entries plus `(key, value)` in exact
   * insertion order (or update and return the backing `Map` if already overflowed).
   *
   * @param {string} key
   * @param {Item} value
   * @return {Map<string, Item>}
   */
  _toNativeMap (key, value) {
    const k = /** @type {any} */ (key) === 0 ? /** @type {any} */ (0) : key
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      const m = /** @type {Map<string, Item>} */ (this._v0)
      m.set(k, value)
      return m
    }
    /** @type {Map<string, Item>} */
    const m = new Map()
    if (this._k0 !== SMALL_MAP_EMPTY) {
      m.set(this._k0, this._v0)
      if (this._k1 !== SMALL_MAP_EMPTY) {
        m.set(this._k1, this._v1)
        if (this._k2 !== SMALL_MAP_EMPTY) {
          m.set(this._k2, this._v2)
          if (this._k3 !== SMALL_MAP_EMPTY) {
            m.set(this._k3, this._v3)
          }
        }
      }
    }
    m.set(k, value)
    return m
  }

  /**
   * @param {string} key
   * @param {Item} value
   * @return {this}
   */
  set (key, value) {
    if (this._setInline(key, value)) return this
    const k = /** @type {any} */ (key) === 0 ? /** @type {any} */ (0) : key
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      /** @type {Map<string, Item>} */ (this._v0).set(k, value)
      return this
    }
    const m = this._toNativeMap(key, value)
    this._k0 = SMALL_MAP_OVERFLOW
    this._v0 = m
    this._k1 = SMALL_MAP_EMPTY
    this._v1 = SMALL_MAP_EMPTY
    this._k2 = SMALL_MAP_EMPTY
    this._v2 = SMALL_MAP_EMPTY
    this._k3 = SMALL_MAP_EMPTY
    this._v3 = SMALL_MAP_EMPTY
    if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) {
      _notifySmallMapOverflow(this, m)
    }
    return this
  }

  /**
   * @param {string} key
   * @return {boolean}
   */
  delete (key) {
    const k0 = this._k0
    if (k0 === SMALL_MAP_EMPTY) return false
    if (k0 === SMALL_MAP_OVERFLOW) return /** @type {Map<string, Item>} */ (this._v0).delete(key)
    const isNaNKey = typeof key === 'number' && Number.isNaN(key)
    if (k0 === key || (isNaNKey && Number.isNaN(k0))) {
      this._k0 = this._k1
      this._v0 = this._v1
      this._k1 = this._k2
      this._v1 = this._v2
      this._k2 = this._k3
      this._v2 = this._v3
      this._k3 = SMALL_MAP_EMPTY
      this._v3 = SMALL_MAP_EMPTY
      if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) _notifySmallMapDelete(this, 0)
      return true
    }
    const k1 = this._k1
    if (k1 === SMALL_MAP_EMPTY) return false
    if (k1 === key || (isNaNKey && Number.isNaN(k1))) {
      this._k1 = this._k2
      this._v1 = this._v2
      this._k2 = this._k3
      this._v2 = this._v3
      this._k3 = SMALL_MAP_EMPTY
      this._v3 = SMALL_MAP_EMPTY
      if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) _notifySmallMapDelete(this, 1)
      return true
    }
    const k2 = this._k2
    if (k2 === SMALL_MAP_EMPTY) return false
    if (k2 === key || (isNaNKey && Number.isNaN(k2))) {
      this._k2 = this._k3
      this._v2 = this._v3
      this._k3 = SMALL_MAP_EMPTY
      this._v3 = SMALL_MAP_EMPTY
      if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) _notifySmallMapDelete(this, 2)
      return true
    }
    const k3 = this._k3
    if (k3 === SMALL_MAP_EMPTY) return false
    if (k3 === key || (isNaNKey && Number.isNaN(k3))) {
      this._k3 = SMALL_MAP_EMPTY
      this._v3 = SMALL_MAP_EMPTY
      if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) _notifySmallMapDelete(this, 3)
      return true
    }
    return false
  }

  clear () {
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      /** @type {Map<string, Item>} */ (this._v0).clear()
      return
    }
    this._k0 = SMALL_MAP_EMPTY
    this._v0 = SMALL_MAP_EMPTY
    this._k1 = SMALL_MAP_EMPTY
    this._v1 = SMALL_MAP_EMPTY
    this._k2 = SMALL_MAP_EMPTY
    this._v2 = SMALL_MAP_EMPTY
    this._k3 = SMALL_MAP_EMPTY
    this._v3 = SMALL_MAP_EMPTY
    if (_fe0Map !== null || (_feLen | _activeIters.length | _weakIters.length) !== 0) _notifySmallMapClear(this)
  }

  /**
   * @param {(value: Item, key: string, map: Map<string, Item>) => void} callbackFn
   * @param {any} [thisArg]
   */
  forEach (callbackFn, thisArg = undefined) {
    if (typeof callbackFn !== 'function') {
      throw new TypeError(`${String(callbackFn)} is not a function`)
    }
    const k0 = this._k0
    if (k0 === SMALL_MAP_EMPTY) return
    if (k0 === SMALL_MAP_OVERFLOW) {
      _forEachSmallMapOverflow(this, callbackFn, thisArg)
      return
    }
    if (_fe0Map !== null) {
      _forEachSmallMapNested(this, callbackFn, thisArg)
      return
    }
    _fe0Map = this
    _fe0Iter = null
    try {
      if (thisArg === undefined) {
        _fe0Cursor = 1
        callbackFn(this._v0, k0, this)
        if (_fe0Cursor === 1 && _fe0Iter === null) {
          const k1 = this._k1
          if (k1 === SMALL_MAP_EMPTY) return
          _fe0Cursor = 2
          callbackFn(this._v1, k1, this)
          if (_fe0Cursor === 2 && _fe0Iter === null) {
            const k2 = this._k2
            if (k2 === SMALL_MAP_EMPTY) return
            _fe0Cursor = 3
            callbackFn(this._v2, k2, this)
            if (_fe0Cursor === 3 && _fe0Iter === null) {
              const k3 = this._k3
              if (k3 === SMALL_MAP_EMPTY) return
              _fe0Cursor = 4
              callbackFn(this._v3, k3, this)
              if (_fe0Cursor === 4 && _fe0Iter === null) return
            }
          }
        }
      } else {
        _fe0Cursor = 0
      }
      _forEachSmallMapSlow0(this, callbackFn, thisArg)
    } finally {
      _fe0Map = null
      _fe0Iter = null
    }
  }

  /**
   * @return {MapIterator<[string, Item]>}
   */
  entries () {
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      return /** @type {Map<string, Item>} */ (this._v0).entries()
    }
    return /** @type {any} */ (new SmallYMapIterator(this, 0))
  }

  /**
   * @return {MapIterator<string>}
   */
  keys () {
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      return /** @type {Map<string, Item>} */ (this._v0).keys()
    }
    return /** @type {any} */ (new SmallYMapIterator(this, 1))
  }

  /**
   * @return {MapIterator<Item>}
   */
  values () {
    if (this._k0 === SMALL_MAP_OVERFLOW) {
      return /** @type {Map<string, Item>} */ (this._v0).values()
    }
    return /** @type {any} */ (new SmallYMapIterator(this, 2))
  }

  /**
   * @return {MapIterator<[string, Item]>}
   */
  [Symbol.iterator] () {
    return this.entries()
  }
}
Object.defineProperty(SmallYMap.prototype, Symbol.iterator, {
  value: SmallYMap.prototype.entries,
  writable: true,
  configurable: true
})

/**
 * Read `parentNode._map.get(key)` with monomorphic `EMPTY_YMAP` / `SmallYMap` fast paths.
 *
 * @param {YNode} parentNode
 * @param {string} key
 * @return {Item | null}
 */
const getNodeMap = (parentNode, key) => {
  const map = parentNode._map
  if (map.constructor === SmallYMap) {
    return /** @type {SmallYMap} */ (map).get(key) || null
  }
  return map === EMPTY_YMAP ? null : (map.get(key) || null)
}

/**
 * Store `item` under `key` on `parentNode._map`, lazily materializing a 4-slot inline
 * `SmallYMap` on first attribute write and promoting directly to a native `Map` on the
 * 5th distinct key so large maps incur zero wrapper overhead.
 *
 * @param {YNode} parentNode
 * @param {string} key
 * @param {Item} item
 */
const setNodeMap = (parentNode, key, item) => {
  const map = parentNode._map
  if (map === EMPTY_YMAP) {
    parentNode._map = new SmallYMap(key, item)
  } else if (map.constructor === SmallYMap) {
    const sm = /** @type {SmallYMap} */ (map)
    if (!sm._setInline(key, item)) {
      parentNode._map = sm._toNativeMap(key, item)
    }
  } else {
    map.set(key, item)
  }
}

/**
 * Sparse storage for `Item.redone` pointers, gated by `binary.BIT5` on `item.info`.
 * Avoids an own property slot on every `Item` (0 entries on documents without undo/redo).
 *
 * @type {WeakMap<Item, ID>}
 */
const _redoneMap = new WeakMap()

/**
 * Sparse storage for `Item.parentSub` keys (YMap / YNode attribute keys), gated by
 * `binary.BIT10` on `item.info`. Avoids an own property slot on every `Item` (-8 B/Item on
 * non-compressed x64 V8; 0 entries on text/array child items). Uses nullish coalescing (`??`)
 * so the empty-string key `''` is preserved accurately.
 *
 * @type {WeakMap<Item, string>}
 */
const _parentSubMap = new WeakMap()

/**
 * Internal direct lookup of `Item`'s sparse `parentSub` key (caller must check
 * `(item.info & binary.BIT10) !== 0` first). Not exported from `src/index.js`.
 *
 * @param {Item} item
 * @return {string | undefined}
 */
export const getParentSubRaw = item => _parentSubMap.get(item)

/**
 * Sparse per-`YNode` count of direct child `Item`s with `keep === true`, maintained in O(1)
 * on `Item#keep` transitions and `Item#mergeWith`. Enables `UndoManager` to release ancestor
 * `keep` flags in strict O(depth) without scanning `_start`/`_map` chains.
 *
 * @type {WeakMap<object, number>}
 */
const _keptChildCounts = new WeakMap()

/**
 * Whether `node` currently has any direct child `Item` with `keep === true`.
 *
 * @param {object} node
 * @return {boolean}
 */
export const hasKeptChildren = node => (_keptChildCounts.get(node) || 0) > 0

/**
 * Module-level scratch sets reused by `Item.prototype.integrate` for multi-sibling YATA conflict
 * resolution (non-reentrant synchronous loop; always cleared in `finally` so zero `Item` refs
 * are retained across calls).
 *
 * @type {Set<Item>}
 */
const _conflictingItems = new Set()
/**
 * @type {Set<Item>}
 */
const _itemsBeforeOrigin = new Set()

/**
 * Clear all search markers on `parent` and reset the `marker` bit on each referenced Item.
 * Preserves `parent._searchMarker` as an array (never sets it to `null`) so formatted types
 * retain search-marker acceleration.
 *
 * @param {YNode<any>} parent
 * @private
 */
export const clearParentSearchMarkers = parent => {
  const searchMarker = parent._searchMarker
  if (searchMarker !== null && searchMarker.length > 0) {
    for (let i = 0; i < searchMarker.length; i++) {
      searchMarker[i].p.marker = false
    }
    searchMarker.length = 0
  }
}

let _lastResolveSteps = 0

/**
 * Resolve the exact 0-based countable offset at an item by walking left from `startLeft` and
 * right from `startRight` in lockstep (at most 2048 steps per side) until hitting either a live
 * marked `Item` in `sm` (on either side) or `startLeft === null` (list start). Returns `-1` if
 * neither is reached within 2048 steps (signaling a safe `clearParentSearchMarkers` fallback).
 *
 * @param {Array<import('../ynode.js').ArraySearchMarker>} sm
 * @param {Item | null} startLeft
 * @param {Item | null} startRight
 * @param {number} selfLiveLenForRight Countable length by which markers right of target include target
 * @return {number}
 */
const resolveOffsetFromMarkers = (sm, startLeft, startRight, selfLiveLenForRight) => {
  let l = startLeft
  let r = startRight
  let leftDelta = 0
  let rightDelta = 0
  let steps = 0
  while (l !== null && steps < 2048) {
    if ((l.info & 6) === 2) {
      leftDelta += l.length
    }
    if (l.marker) {
      for (let i = 0; i < sm.length; i++) {
        const m = sm[i]
        if (m.p === l) {
          _lastResolveSteps = steps
          return (m.p.info & 6) === 2 ? m.index + leftDelta : -1
        }
      }
      return -1
    }
    l = l.left
    if (r !== null) {
      if (r.marker) {
        for (let i = 0; i < sm.length; i++) {
          const m = sm[i]
          if (m.p === r) {
            _lastResolveSteps = steps
            return (m.p.info & 6) === 2 ? m.index - rightDelta - selfLiveLenForRight : -1
          }
        }
        return -1
      }
      if ((r.info & 6) === 2) {
        rightDelta += r.length
      }
      r = r.right
    }
    steps++
  }
  if (l === null) {
    _lastResolveSteps = steps
    return leftDelta
  }
  return -1
}

/**
 * Evict only `ArraySearchMarker`s whose `m.formats` can be affected by inserting or deleting
 * live `ContentFormat` `item`. Walks right up to 512 items for the next surviving same-key
 * `ContentFormat` (short-circuiting early when no marker lies at `>= cfIndex` or all markers
 * `>= cfIndex` are already inside `[cfIndex, cfIndex + spanLen)`): if found at
 * `endIndex = cfIndex + spanLen`, markers with `m.index >= endIndex` are shielded by that
 * override and preserved alongside all markers strictly to the left (`m.index < cfIndex`).
 *
 * @param {YNode<any>} parent
 * @param {Array<import('../ynode.js').ArraySearchMarker>} sm
 * @param {Item} item
 * @private
 */
export const evictParentSearchMarkersForFormat = (parent, sm, item) => {
  if (sm.length === 0) {
    return
  }
  const cfIndex = resolveOffsetFromMarkers(sm, item.left, item.right, 0)
  if (cfIndex < 0) {
    clearParentSearchMarkers(parent)
    return
  }
  let maxMarkerIdx = -1
  for (let i = sm.length - 1; i >= 0; i--) {
    const m = sm[i]
    if ((m.p.info & 6) !== 2) {
      m.p.marker = false
      sm.splice(i, 1)
    } else if (m.index > maxMarkerIdx) {
      maxMarkerIdx = m.index
    }
  }
  if (sm.length === 0 || cfIndex > maxMarkerIdx) {
    return
  }
  const key = /** @type {ContentFormat} */ (item._content).key
  let q = item.right
  let spanLen = 0
  let steps = 0
  let hasOverride = false
  while (q !== null && steps < 512) {
    if ((q.info & 4) === 0) {
      if ((q.info & 2) !== 0) {
        spanLen += q.length
        if (cfIndex + spanLen > maxMarkerIdx) {
          break
        }
      } else {
        const qc = q._content
        if (typeof qc !== 'string' && qc.constructor === ContentFormat && /** @type {ContentFormat} */ (qc).key === key) {
          hasOverride = true
          break
        }
      }
    }
    q = q.right
    steps++
  }
  if (hasOverride) {
    const endIndex = cfIndex + spanLen
    for (let i = sm.length - 1; i >= 0; i--) {
      const m = sm[i]
      if (m.index >= cfIndex && m.index < endIndex) {
        m.p.marker = false
        sm.splice(i, 1)
      }
    }
  } else {
    for (let i = sm.length - 1; i >= 0; i--) {
      const m = sm[i]
      if (m.index >= cfIndex) {
        m.p.marker = false
        sm.splice(i, 1)
      }
    }
  }
}

/**
 * Incrementally maintain `parent._searchMarker` when `item` is integrated outside a local
 * `_updatingMarkers` edit (remote updates, `UndoManager#redoItem`, raw `Item#integrate`):
 * - Live countable item: shift markers with `m.index >= insIndex` by `+item.length` (and seed
 *   an unformatted marker when resolution walked >= 64 hops across tombstones/items).
 * - Live `ContentFormat`: evict only markers in `[cfIndex, nextSameKeyOverride)` (or `[cfIndex, ∞)`
 *   if no override lies within 512 items), preserving markers strictly to the left (`m.index < cfIndex`).
 * - Non-countable non-`ContentFormat` (e.g. `ContentDeleted`): no-op.
 * Falls back to `clearParentSearchMarkers(parent)` if no marker/start is within 2048 steps.
 *
 * @param {YNode<any>} parent
 * @param {Item} item
 * @param {Transaction} transaction
 */
const updateParentSearchMarkersOnInsert = (parent, item, transaction) => {
  const sm = parent._searchMarker
  if (sm === null || sm.length === 0) {
    return
  }
  if (++transaction._markerOps > 32) {
    clearParentSearchMarkers(parent)
    return
  }
  if ((item.info & 6) === 2) {
    const insIndex = resolveOffsetFromMarkers(sm, item.left, item.right, 0)
    if (insIndex < 0) {
      clearParentSearchMarkers(parent)
      return
    }
    for (let i = 0; i < sm.length; i++) {
      if (sm[i].index >= insIndex) {
        sm[i].index += item.length
      }
    }
    if ((parent._flags & 16) === 0 && _lastResolveSteps >= 64) {
      parent._seedSearchMarker(item, insIndex)
    }
  } else if ((item.info & 4) === 0 && typeof item._content !== 'string' && item._content.constructor === ContentFormat) {
    evictParentSearchMarkersForFormat(parent, sm, item)
  }
}

/**
 * Incrementally maintain `parent._searchMarker` when live `item` is deleted outside a local
 * `_updatingMarkers` edit (remote `applyDeleteSet`, `UndoManager#popStackItem`, formatting
 * cleanup, raw `Item#delete`):
 * - Live countable item: if `item.marker`, repair leftward onto the nearest live countable item
 *   without crossing any live non-countable item (preserving exact `m.formats`!) or remove it,
 *   then shift markers with `m.index > delIndex` by `-item.length`.
 * - Live `ContentFormat`: evict only markers in `[cfIndex, nextSameKeyOverride)` (or `[cfIndex, ∞)`).
 * - Live non-countable non-`ContentFormat`: no-op.
 * Falls back to `clearParentSearchMarkers(parent)` if no marker/start is within 2048 steps.
 *
 * @param {YNode<any>} parent
 * @param {Item} item
 * @param {Transaction} transaction
 */
const updateParentSearchMarkersOnDelete = (parent, item, transaction) => {
  const sm = parent._searchMarker
  if (sm === null || sm.length === 0) {
    return
  }
  if (++transaction._markerOps > 32) {
    clearParentSearchMarkers(parent)
    return
  }
  if ((item.info & 2) !== 0) {
    if (item.marker) {
      let foundIdx = -1
      for (let i = 0; i < sm.length; i++) {
        if (sm[i].p === item) {
          foundIdx = i
          break
        }
      }
      if (foundIdx < 0) {
        clearParentSearchMarkers(parent)
        return
      }
      const m = sm[foundIdx]
      const delIndex = m.index
      // Repair leftward over deleted items only (never crossing a live ContentFormat or other
      // non-countable item so `m.formats` stays exact even on formatted nodes).
      let prev = item.left
      let rSteps = 0
      while (prev !== null && (prev.info & 4) !== 0 && rSteps < 64) {
        prev = prev.left
        rSteps++
      }
      if (prev !== null && (prev.info & 6) === 2 && !prev.marker) {
        item.marker = false
        prev.marker = true
        m.p = prev
        m.index = delIndex - prev.length
      } else {
        item.marker = false
        sm.splice(foundIdx, 1)
      }
      for (let i = 0; i < sm.length; i++) {
        if (sm[i].index > delIndex) {
          sm[i].index -= item.length
        }
      }
      return
    }
    const delIndex = resolveOffsetFromMarkers(sm, item.left, item.right, item.length)
    if (delIndex < 0) {
      clearParentSearchMarkers(parent)
      return
    }
    for (let i = 0; i < sm.length; i++) {
      if (sm[i].index > delIndex) {
        sm[i].index -= item.length
      }
    }
  } else if (typeof item._content !== 'string' && item._content.constructor === ContentFormat) {
    evictParentSearchMarkersForFormat(parent, sm, item)
  }
}

/**
 * @todo This should return several items
 *
 * @param {StructStore} store
 * @param {ID} id
 * @return {{item:Item, diff:number}}
 */
export const followRedone = (store, id) => {
  /**
   * @type {ID|null}
   */
  let nextID = id
  let diff = 0
  let item
  do {
    const targetClock = nextID.clock + diff
    item = store.getItemRaw(nextID.client, targetClock)
    diff = targetClock - item._clock
    nextID = item.redone
  } while (nextID !== null && item.isItem)
  return {
    item, diff
  }
}

/**
 * Whether `str` ends with a UTF-16 high surrogate (`0xD800..0xDBFF`).
 * Cached in `Item.info & binary.BIT6` on creation/update so `Transaction` can verify
 * surrogate-safe merge boundaries in O(1) without calling `charCodeAt` on a `ConsString`
 * (which would force V8 to flatten the entire string).
 *
 * @param {string} str
 * @return {boolean}
 */
const endsWithHighSurrogate = str => {
  const n = str.length
  if (n === 0) return false
  const c = str.charCodeAt(n - 1)
  return c >= 0xD800 && c <= 0xDBFF
}

/**
 * Surrogate-safe left half of splitting a string at UTF-16 `offset` (mirrors `ContentString#splice`).
 *
 * @param {string} str
 * @param {number} offset
 * @return {string}
 */
export const splitStringLeft = (str, offset) => {
  const c = str.charCodeAt(offset - 1)
  return (c >= 0xD800 && c <= 0xDBFF) ? str.slice(0, offset - 1) + '\uFFFD' : str.slice(0, offset)
}

/**
 * Surrogate-safe right half of splitting a string at UTF-16 `offset` (mirrors `ContentString#splice`).
 *
 * @param {string} str
 * @param {number} offset
 * @return {string}
 */
export const splitStringRight = (str, offset) => {
  const c = str.charCodeAt(offset - 1)
  if (c >= 0xD800 && c <= 0xDBFF) {
    const c2 = str.charCodeAt(offset)
    if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
      return '\uFFFD' + str.slice(offset + 1)
    }
  }
  return str.slice(offset)
}

/**
 * Surrogate-safe slice `str[offset .. str.length - offsetEnd)` matching `ContentString#splice`,
 * ensuring V1 and V2 encoders never emit unsanitized lone surrogates when slicing strings.
 *
 * @param {string} str
 * @param {number} offset
 * @param {number} offsetEnd
 * @return {string}
 */
export const sliceStringSafe = (str, offset, offsetEnd) => {
  const end = str.length - offsetEnd
  if (offset >= end) return ''
  let s = offset > 0 ? splitStringRight(str, offset) : str
  if (offsetEnd > 0) s = splitStringLeft(s, s.length - offsetEnd)
  return s
}

/**
 * Origin / rightOrigin compact storage mode bits in `Item#info` (within 30-bit positive V8 Smi,
 * `0..0x3fffffff`; `(4095 << 18) | 0x3ffff === 0x3fffffff`).
 *
 * When `(info & BIT8) !== 0` (`hasOrigin`):
 *  - `ORIGIN_IMPLICIT` (`BIT12`): `origin === (left._client, left._clock + left.length - 1)`.
 *  - `ORIGIN_SAME_CLIENT` (`BIT13`, only if `!ORIGIN_IMPLICIT`): `originClient === _client`.
 *    - Alone (`!RIGHT_SAME_CLIENT && !HAS_CLIENT_IDX`): `_origins` is `originClock` Smi (incl. when
 *      `ORIGIN_ADJ_RIGHT` is set, giving `rightOrigin = (_client, originClock + 1)`).
 *    - With `RIGHT_SAME_CLIENT`: `_origins = dO | (dR << 11)` (11-bit `clock - ok`, 19-bit `clock - rk`).
 *    - With `HAS_CLIENT_IDX` (Design A3 `8/22` `oSame_rCross` pack, `oExp && rExp`):
 *      `_origins = dO | (rk << 8)` (8-bit `clock - ok` in `0..255`, 22-bit `rk` in `0..0x3fffff`),
 *      `rightOriginClient = doc._originClients[info >>> 18]`.
 *  - `ORIGIN_PREV_CLOCK` (`BIT16`, only when `oExp && rExp`): `origin === (_client, _clock - 1)`;
 *    `_origins` holds `rightOriginClock` Smi, paired with `RIGHT_SAME_CLIENT` or `HAS_CLIENT_IDX`.
 *  - `HAS_CLIENT_IDX` (`BIT18`, integrated items with owning `Doc` only): `cIdx = info >>> 18`
 *    (`0..4095`) indexes `doc._originClients[cIdx]` for the cross-client origin (or both origins
 *    when `ORIGIN_ADJ_RIGHT` is set without `ORIGIN_SAME_CLIENT`).
 *  - `ORIGIN_ADJ_RIGHT` (`BIT17`, only when `oExp && rExp`): `rightOrigin === (originClient, originClock + 1)`;
 *    `_origins` holds `originClock` Smi (`0..0x3fffffff`), paired with `ORIGIN_SAME_CLIENT` or `HAS_CLIENT_IDX`.
 *  - Fallback (none of the explicit Smi mode bits set): immutable `ID` (single explicit) or `OriginPair` (both explicit).
 *
 * Symmetrically when `(info & BIT7) !== 0` (`hasRightOrigin`):
 *  - `RIGHT_IMPLICIT` (`BIT14`): `rightOrigin === (right._client, right._clock)`.
 *  - `RIGHT_SAME_CLIENT` (`BIT15`, only if `!RIGHT_IMPLICIT`): `rightOriginClient === _client`,
 *    `rightOriginClock` stored as Smi in `_origins` (or 19-bit unsigned `clock - rightOriginClock`
 *    when `ORIGIN_SAME_CLIENT` is also set).
 */
const ORIGIN_IMPLICIT = binary.BIT12
const ORIGIN_SAME_CLIENT = binary.BIT13
const RIGHT_IMPLICIT = binary.BIT14
const RIGHT_SAME_CLIENT = binary.BIT15
const ORIGIN_PREV_CLOCK = binary.BIT16
const ORIGIN_ADJ_RIGHT = binary.BIT17
const HAS_CLIENT_IDX = binary.BIT18
const ORIGIN_EXT_MASK = ORIGIN_PREV_CLOCK | ORIGIN_ADJ_RIGHT | HAS_CLIENT_IDX
const CLIENT_IDX_SHIFT = 18
const MAX_ORIGIN_CLIENTS = 4096
const ORIGIN_CLIENT_MAP_THRESHOLD = 16
const ORIGIN_MODE_MASK = 0x3ffff800
const CLEAR_ORIGIN_MODE_KEEP_RIMP = ~(ORIGIN_MODE_MASK & ~RIGHT_IMPLICIT)
const CLEAR_ORIGIN_MODE_KEEP_OIMP = ~(ORIGIN_MODE_MASK & ~ORIGIN_IMPLICIT)
const MAX_SMI_CLOCK = 0x3fffffff
const PACK_DO_LIMIT = 2048 // 11 bits unsigned (0..2047)
const PACK_DR_LIMIT = 524288 // 19 bits unsigned (0..524287)
const PACK_CROSS_DO_LIMIT = 256 // 8 bits unsigned (0..255)
const PACK_CROSS_RK_LIMIT = 0x400000 // 22 bits unsigned (0..4194303)

/**
 * Intern a cross-client `clientID` into `doc._originClients` (`0..4095`). Uses linear scan for
 * `<= 16` distinct clients (zero `Map` allocation) and lazily promotes to `doc._originClientMap`
 * on the 17th distinct client. Returns `-1` when the 12-bit table is full, `client` is `NaN`, or
 * `doc` lacks `_originClients`.
 *
 * @param {Doc} doc
 * @param {number} client
 * @return {number}
 */
const internOriginClient = (doc, client) => {
  const arr = doc._originClients
  if (arr === null) {
    if (Number.isNaN(client)) return -1
    const c = client === 0 ? 0 : client
    doc._originClients = [c]
    return 0
  }
  if (!Array.isArray(arr)) {
    return -1
  }
  const len = arr.length
  const cmap = doc._originClientMap
  if (cmap != null) {
    const existing = cmap.get(client)
    if (existing !== undefined) {
      return existing
    }
    if (len >= MAX_ORIGIN_CLIENTS || Number.isNaN(client)) {
      return -1
    }
    const c = client === 0 ? 0 : client
    arr.push(c)
    cmap.set(c, len)
    return len
  }
  for (let i = 0; i < len; i++) {
    if (arr[i] === client) {
      return i
    }
  }
  if (len >= MAX_ORIGIN_CLIENTS || Number.isNaN(client)) {
    return -1
  }
  const c = client === 0 ? 0 : client
  if (len < ORIGIN_CLIENT_MAP_THRESHOLD) {
    arr.push(c)
    return len
  }
  /** @type {Map<number, number>} */
  const m = new Map()
  for (let i = 0; i < len; i++) {
    m.set(arr[i], i)
  }
  arr.push(c)
  m.set(c, len)
  doc._originClientMap = m
  return len
}

/**
 * Intern `client` into `item`'s owning `Doc._originClients` table, or return `-1` if `item` is
 * unintegrated / detached from a real `Doc`.
 *
 * @param {Item} item
 * @param {number} client
 * @return {number}
 */
const internItemOriginClient = (item, client) => {
  const p = item.parent
  if (p === null || typeof p !== 'object') return -1
  const doc = /** @type {any} */ (p).doc
  if (doc === null || doc === undefined) return -1
  return internOriginClient(/** @type {Doc} */ (doc), client)
}

/**
 * Resolve a packed 12-bit cross-client index (`info >>> 18`) against `item.parent.doc._originClients`.
 * Precondition: `(item.info & HAS_CLIENT_IDX) !== 0`.
 *
 * @param {Item} item
 * @param {number} cIdx
 * @return {number}
 *
 * @private
 */
export const resolveItemOriginClient = (item, cIdx) => {
  const p = item.parent
  if (p !== null && typeof p === 'object') {
    const doc = /** @type {any} */ (p).doc
    if (doc !== null && doc !== undefined) {
      const clients = doc._originClients
      if (Array.isArray(clients) && cIdx < clients.length) {
        return clients[cIdx]
      }
    }
  }
  throw error.unexpectedCase()
}

/**
 * Immutable 4-field fallback container when both `origin` and `rightOrigin` must be stored
 * explicitly and cannot be packed into a single 30-bit Smi.
 */
export class OriginPair {
  /**
   * @param {number} oc
   * @param {number} ok
   * @param {number} rc
   * @param {number} rk
   */
  constructor (oc, ok, rc, rk) {
    this.oc = oc
    this.ok = ok
    this.rc = rc
    this.rk = rk
  }
}

/**
 * Read the client component of `item.origin`.
 * Precondition: `(item.info & binary.BIT8) !== 0`.
 *
 * @param {Item} item
 * @return {number}
 */
export const getItemOriginClient = item => {
  const info = item.info
  if ((info & ORIGIN_IMPLICIT) !== 0) {
    return /** @type {Item} */ (item.left)._client
  }
  if ((info & (ORIGIN_SAME_CLIENT | ORIGIN_PREV_CLOCK)) !== 0) {
    return item._client
  }
  if ((info & HAS_CLIENT_IDX) !== 0) {
    return resolveItemOriginClient(item, info >>> CLIENT_IDX_SHIFT)
  }
  if ((info & (binary.BIT7 | RIGHT_IMPLICIT)) === binary.BIT7) {
    return /** @type {OriginPair} */ (item._origins).oc
  }
  return /** @type {ID} */ (item._origins).client
}

/**
 * Read the clock component of `item.origin`.
 * Precondition: `(item.info & binary.BIT8) !== 0`.
 *
 * @param {Item} item
 * @return {number}
 */
export const getItemOriginClock = item => {
  const info = item.info
  if ((info & ORIGIN_IMPLICIT) !== 0) {
    const l = /** @type {Item} */ (item.left)
    return l._clock + l.length - 1
  }
  if ((info & ORIGIN_PREV_CLOCK) !== 0) {
    return item._clock - 1
  }
  if ((info & ORIGIN_SAME_CLIENT) !== 0) {
    const v = /** @type {number} */ (item._origins)
    if ((info & RIGHT_SAME_CLIENT) !== 0) {
      return item._clock - (v & 0x7ff)
    }
    if ((info & HAS_CLIENT_IDX) !== 0) {
      return item._clock - (v & 0xff)
    }
    return v
  }
  if ((info & HAS_CLIENT_IDX) !== 0) {
    return /** @type {number} */ (item._origins)
  }
  if ((info & (binary.BIT7 | RIGHT_IMPLICIT)) === binary.BIT7) {
    return /** @type {OriginPair} */ (item._origins).ok
  }
  return /** @type {ID} */ (item._origins).clock
}

/**
 * Read the client component of `item.rightOrigin`.
 * Precondition: `(item.info & binary.BIT7) !== 0`.
 *
 * @param {Item} item
 * @return {number}
 */
export const getItemRightOriginClient = item => {
  const info = item.info
  if ((info & RIGHT_IMPLICIT) !== 0) {
    return /** @type {Item} */ (item.right)._client
  }
  if ((info & RIGHT_SAME_CLIENT) !== 0) {
    return item._client
  }
  if ((info & HAS_CLIENT_IDX) !== 0) {
    return resolveItemOriginClient(item, info >>> CLIENT_IDX_SHIFT)
  }
  if ((info & ORIGIN_ADJ_RIGHT) !== 0) {
    return item._client
  }
  if ((info & (binary.BIT8 | ORIGIN_IMPLICIT)) === binary.BIT8) {
    return /** @type {OriginPair} */ (item._origins).rc
  }
  return /** @type {ID} */ (item._origins).client
}

/**
 * Read the clock component of `item.rightOrigin`.
 * Precondition: `(item.info & binary.BIT7) !== 0`.
 *
 * @param {Item} item
 * @return {number}
 */
export const getItemRightOriginClock = item => {
  const info = item.info
  if ((info & RIGHT_IMPLICIT) !== 0) {
    return /** @type {Item} */ (item.right)._clock
  }
  if ((info & ORIGIN_ADJ_RIGHT) !== 0) {
    return /** @type {number} */ (item._origins) + 1
  }
  if ((info & RIGHT_SAME_CLIENT) !== 0) {
    const v = /** @type {number} */ (item._origins)
    return (info & ORIGIN_SAME_CLIENT) !== 0 ? item._clock - (v >>> 11) : v
  }
  if ((info & HAS_CLIENT_IDX) !== 0) {
    const v = /** @type {number} */ (item._origins)
    return (info & ORIGIN_SAME_CLIENT) !== 0 ? (v >>> 8) : v
  }
  if ((info & (binary.BIT8 | ORIGIN_IMPLICIT)) === binary.BIT8) {
    return /** @type {OriginPair} */ (item._origins).rk
  }
  return /** @type {ID} */ (item._origins).clock
}

/**
 * Reuse an identical immutable `ID(c, k)` already held by a linked neighbor's `_origins` slot.
 *
 * @param {Item | null} neighbor
 * @param {number} c
 * @param {number} k
 * @return {ID | null}
 */
const tryShareNeighborId = (neighbor, c, k) => {
  if (neighbor === null) return null
  const nInfo = neighbor.info
  const oExp = (nInfo & (binary.BIT8 | ORIGIN_IMPLICIT)) === binary.BIT8
  const rExp = (nInfo & (binary.BIT7 | RIGHT_IMPLICIT)) === binary.BIT7
  if (oExp !== rExp && (nInfo & (ORIGIN_SAME_CLIENT | RIGHT_SAME_CLIENT | ORIGIN_EXT_MASK)) === 0) {
    const id = /** @type {ID} */ (neighbor._origins)
    if (id.client === c && id.clock === k) {
      return id
    }
  }
  return null
}

/**
 * Store `(origin, rightOrigin)` strictly in explicit mode (never setting `ORIGIN_IMPLICIT`,
 * `RIGHT_IMPLICIT`, `ORIGIN_PREV_CLOCK`, `ORIGIN_ADJ_RIGHT`, or `HAS_CLIENT_IDX`). Safe for
 * unintegrated items (including `encoding.js#getMissing`), setters, and `offset > 0`.
 *
 * @param {Item} item
 * @param {boolean} hasO
 * @param {number} oc
 * @param {number} ok
 * @param {boolean} hasR
 * @param {number} rc
 * @param {number} rk
 */
const setItemOriginsExplicit = (item, hasO, oc, ok, hasR, rc, rk) => {
  let info = (item.info & ~(binary.BIT8 | binary.BIT7 | ORIGIN_MODE_MASK)) |
    (hasO ? binary.BIT8 : 0) |
    (hasR ? binary.BIT7 : 0)
  if (!hasO && !hasR) {
    item._origins = null
    item.info = info
    return
  }
  const client = item._client
  if (hasO && !hasR) {
    if (oc === client && ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
      info |= ORIGIN_SAME_CLIENT
      item._origins = ok | 0
    } else {
      item._origins = createID(oc, ok)
    }
    item.info = info
    return
  }
  if (!hasO && hasR) {
    if (rc === client && rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
      info |= RIGHT_SAME_CLIENT
      item._origins = rk | 0
    } else {
      item._origins = createID(rc, rk)
    }
    item.info = info
    return
  }
  if (oc === client && rc === client) {
    const clock = item._clock
    const dO = clock - ok
    const dR = clock - rk
    if (dO >= 0 && dO < PACK_DO_LIMIT && dR >= 0 && dR < PACK_DR_LIMIT && (dO | 0) === dO && (dR | 0) === dR) {
      info |= ORIGIN_SAME_CLIENT | RIGHT_SAME_CLIENT
      item._origins = dO | (dR << 11)
      item.info = info
      return
    }
  }
  item._origins = new OriginPair(oc, ok, rc, rk)
  item.info = info
}

/**
 * Pack a pair of explicit `(origin, rightOrigin)` coordinates on an integrated `Item` into a
 * single positive 30-bit V8 Smi (`11/19`, `ORIGIN_PREV_CLOCK`, `ORIGIN_ADJ_RIGHT`, or Design A3
 * `8/22` `oSame_rCross`), falling back to `OriginPair` (reusing existing when `canReusePair`).
 *
 * @param {Item} item
 * @param {number} baseInfo `item.info & ~ORIGIN_MODE_MASK` (with `BIT8 | BIT7` set)
 * @param {number} oc
 * @param {number} ok
 * @param {number} rc
 * @param {number} rk
 * @param {boolean} canReusePair
 */
const packDualOriginsIntegrated = (item, baseInfo, oc, ok, rc, rk, canReusePair) => {
  const client = item._client
  const clock = item._clock
  if (oc === client) {
    if (rc === client) {
      const dO = clock - ok
      const dR = clock - rk
      if (dO >= 0 && dO < PACK_DO_LIMIT && dR >= 0 && dR < PACK_DR_LIMIT && (dO | 0) === dO && (dR | 0) === dR) {
        item._origins = dO | (dR << 11)
        item.info = baseInfo | ORIGIN_SAME_CLIENT | RIGHT_SAME_CLIENT
        return
      }
      if (ok >= 0 && ok < clock && ok === clock - 1 && rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
        item._origins = rk | 0
        item.info = baseInfo | ORIGIN_PREV_CLOCK | RIGHT_SAME_CLIENT
        return
      }
      if (rk === ok + 1 && ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
        item._origins = ok | 0
        item.info = baseInfo | ORIGIN_ADJ_RIGHT | ORIGIN_SAME_CLIENT
        return
      }
    } else if (ok >= 0 && ok < clock && ok === clock - 1) {
      if (rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
        const cIdx = internItemOriginClient(item, rc)
        if (cIdx >= 0) {
          item._origins = rk | 0
          item.info = baseInfo | ORIGIN_PREV_CLOCK | HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
          return
        }
      }
    } else {
      const dO = clock - ok
      if (dO >= 0 && dO < PACK_CROSS_DO_LIMIT && (dO | 0) === dO && rk >= 0 && rk < PACK_CROSS_RK_LIMIT && (rk | 0) === rk) {
        const cIdx = internItemOriginClient(item, rc)
        if (cIdx >= 0) {
          item._origins = dO | (rk << 8)
          item.info = baseInfo | ORIGIN_SAME_CLIENT | HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
          return
        }
      }
    }
  } else if (rc === oc && rk === ok + 1 && ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
    const cIdx = internItemOriginClient(item, oc)
    if (cIdx >= 0) {
      item._origins = ok | 0
      item.info = baseInfo | ORIGIN_ADJ_RIGHT | HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
      return
    }
  }
  if (!canReusePair) {
    item._origins = new OriginPair(oc, ok, rc, rk)
  }
  item.info = baseInfo
}

/**
 * Compact an integrated `Item`'s origin storage using its linked `left`/`right` neighbors and
 * owning `Doc._originClients` intern table: promotes matching neighbors to zero-byte
 * `ORIGIN_IMPLICIT`/`RIGHT_IMPLICIT`, packs same-client and cross-client clocks/deltas into
 * positive 30-bit Smis, and shares identical immutable neighbor `ID`s on overflow fallback.
 *
 * @param {Item} item
 */
const compactIntegratedOrigins = item => {
  const info = item.info
  const hasO = (info & binary.BIT8) !== 0
  const hasR = (info & binary.BIT7) !== 0
  if (!hasO && !hasR) return
  let oImp = (info & ORIGIN_IMPLICIT) !== 0
  let rImp = (info & RIGHT_IMPLICIT) !== 0
  let oc = 0
  let ok = 0
  let rc = 0
  let rk = 0
  const orig = item._origins
  if ((info & (ORIGIN_IMPLICIT | RIGHT_IMPLICIT | ORIGIN_EXT_MASK)) === 0) {
    // Fast path (100% of Item#integrate): decode both origins in a single dispatch
    if (hasO) {
      if (hasR) {
        if ((info & ORIGIN_SAME_CLIENT) !== 0) {
          const v = /** @type {number} */ (orig)
          const clk = item._clock
          oc = item._client
          ok = clk - (v & 0x7ff)
          rc = oc
          rk = clk - (v >>> 11)
        } else {
          const p = /** @type {OriginPair} */ (orig)
          oc = p.oc
          ok = p.ok
          rc = p.rc
          rk = p.rk
        }
      } else if ((info & ORIGIN_SAME_CLIENT) !== 0) {
        oc = item._client
        ok = /** @type {number} */ (orig)
      } else {
        const oid = /** @type {ID} */ (orig)
        oc = oid.client
        ok = oid.clock
      }
      const l = item.left
      if (l !== null && l._client === oc && l._clock + l.length - 1 === ok) {
        oImp = true
      }
    } else {
      if ((info & RIGHT_SAME_CLIENT) !== 0) {
        rc = item._client
        rk = /** @type {number} */ (orig)
      } else {
        const rid = /** @type {ID} */ (orig)
        rc = rid.client
        rk = rid.clock
      }
    }
    if (hasR) {
      const r = item.right
      if (r !== null && r._client === rc && r._clock === rk) {
        rImp = true
      }
    }
  } else {
    if (hasO && !oImp) {
      oc = getItemOriginClient(item)
      ok = getItemOriginClock(item)
      const l = item.left
      if (l !== null && l._client === oc && l._clock + l.length - 1 === ok) {
        oImp = true
      }
    }
    if (hasR && !rImp) {
      rc = getItemRightOriginClient(item)
      rk = getItemRightOriginClock(item)
      const r = item.right
      if (r !== null && r._client === rc && r._clock === rk) {
        rImp = true
      }
    }
  }
  const oExp = hasO && !oImp
  const rExp = hasR && !rImp
  let newInfo = (info & ~ORIGIN_MODE_MASK) |
    (oImp ? ORIGIN_IMPLICIT : 0) |
    (rImp ? RIGHT_IMPLICIT : 0)
  if (!oExp && !rExp) {
    item._origins = null
    item.info = newInfo
    return
  }
  const client = item._client
  if (oExp && !rExp) {
    if (oc === client && ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
      newInfo |= ORIGIN_SAME_CLIENT
      item._origins = ok | 0
    } else {
      let packed = false
      if (ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
        const cIdx = internItemOriginClient(item, oc)
        if (cIdx >= 0) {
          newInfo |= HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
          item._origins = ok | 0
          packed = true
        }
      }
      if (!packed) {
        const shared = tryShareNeighborId(item.left, oc, ok) ?? tryShareNeighborId(item.right, oc, ok)
        if (shared !== null) {
          item._origins = shared
        } else if (orig !== null && typeof orig === 'object' && orig.constructor === ID && /** @type {ID} */ (orig).client === oc && /** @type {ID} */ (orig).clock === ok) {
          // keep existing standalone ID
        } else {
          item._origins = createID(oc, ok)
        }
      }
    }
    item.info = newInfo
    return
  }
  if (!oExp && rExp) {
    if (rc === client && rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
      newInfo |= RIGHT_SAME_CLIENT
      item._origins = rk | 0
    } else {
      let packed = false
      if (rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
        const cIdx = internItemOriginClient(item, rc)
        if (cIdx >= 0) {
          newInfo |= HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
          item._origins = rk | 0
          packed = true
        }
      }
      if (!packed) {
        const shared = tryShareNeighborId(item.left, rc, rk) ?? tryShareNeighborId(item.right, rc, rk)
        if (shared !== null) {
          item._origins = shared
        } else if (orig !== null && typeof orig === 'object' && orig.constructor === ID && /** @type {ID} */ (orig).client === rc && /** @type {ID} */ (orig).clock === rk) {
          // keep existing standalone ID
        } else {
          item._origins = createID(rc, rk)
        }
      }
    }
    item.info = newInfo
    return
  }
  const canReusePair = (info & (binary.BIT8 | binary.BIT7 | ORIGIN_MODE_MASK)) === (binary.BIT8 | binary.BIT7)
  packDualOriginsIntegrated(item, newInfo, oc, ok, rc, rk, canReusePair)
}

/**
 * Materialize an `ORIGIN_IMPLICIT` (`BIT12`) item BEFORE its `left` pointer is redirected.
 * Precondition: `(item.info & ORIGIN_IMPLICIT) !== 0` and `item.left !== null`.
 *
 * @param {Item} item
 */
const materializeOrigin = item => {
  const info = item.info
  const l = /** @type {Item} */ (item.left)
  const oc = l._client
  const ok = l._clock + l.length - 1
  const rExp = (info & (binary.BIT7 | RIGHT_IMPLICIT)) === binary.BIT7
  if (!rExp) {
    let newInfo = info & CLEAR_ORIGIN_MODE_KEEP_RIMP
    if (oc === item._client && ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
      newInfo |= ORIGIN_SAME_CLIENT
      item._origins = ok | 0
    } else if (ok >= 0 && ok <= MAX_SMI_CLOCK && (ok | 0) === ok) {
      const cIdx = internItemOriginClient(item, oc)
      if (cIdx >= 0) {
        newInfo |= HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
        item._origins = ok | 0
      } else {
        item._origins = tryShareNeighborId(item.right, oc, ok) ?? createID(oc, ok)
      }
    } else {
      item._origins = tryShareNeighborId(item.right, oc, ok) ?? createID(oc, ok)
    }
    item.info = newInfo
    return
  }
  const rc = getItemRightOriginClient(item)
  const rk = getItemRightOriginClock(item)
  packDualOriginsIntegrated(item, info & ~ORIGIN_MODE_MASK, oc, ok, rc, rk, false)
}

/**
 * Materialize a `RIGHT_IMPLICIT` (`BIT14`) item BEFORE its `right` pointer is redirected.
 * Precondition: `(item.info & RIGHT_IMPLICIT) !== 0` and `item.right !== null`.
 *
 * @param {Item} item
 */
const materializeRightOrigin = item => {
  const info = item.info
  const r = /** @type {Item} */ (item.right)
  const rc = r._client
  const rk = r._clock
  const oExp = (info & (binary.BIT8 | ORIGIN_IMPLICIT)) === binary.BIT8
  if (!oExp) {
    let newInfo = info & CLEAR_ORIGIN_MODE_KEEP_OIMP
    if (rc === item._client && rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
      newInfo |= RIGHT_SAME_CLIENT
      item._origins = rk | 0
    } else if (rk >= 0 && rk <= MAX_SMI_CLOCK && (rk | 0) === rk) {
      const cIdx = internItemOriginClient(item, rc)
      if (cIdx >= 0) {
        newInfo |= HAS_CLIENT_IDX | (cIdx << CLIENT_IDX_SHIFT)
        item._origins = rk | 0
      } else {
        item._origins = tryShareNeighborId(item.left, rc, rk) ?? createID(rc, rk)
      }
    } else {
      item._origins = tryShareNeighborId(item.left, rc, rk) ?? createID(rc, rk)
    }
    item.info = newInfo
    return
  }
  const oc = getItemOriginClient(item)
  const ok = getItemOriginClock(item)
  packDualOriginsIntegrated(item, info & ~ORIGIN_MODE_MASK, oc, ok, rc, rk, false)
}

/**
 * Abstract class that represents any content.
 */
export class Item extends AbstractStruct {
  /**
   * @param {ID} id
   * @param {Item | null} left
   * @param {ID | null} origin
   * @param {Item | null} right
   * @param {ID | null} rightOrigin
   * @param {YNode|ID|string|null} parent Is a type if integrated, is null if it is possible to copy parent from left or right, is ID before integration to search for it, is string if child of top-level-parent
   * @param {string | null} parentSub
   * @param {AbstractContent | string} content
   */
  constructor (id, left, origin, right, rightOrigin, parent, parentSub, content) {
    const rawContent = typeof content === 'string'
      ? content
      : (content.constructor === ContentString ? /** @type {ContentString} */ (content).str : content)
    const isStr = typeof rawContent === 'string'
    super(id, isStr ? rawContent.length : rawContent.getLength())
    /**
     * The item that is currently to the left of this item.
     * @type {Item | null}
     */
    this.left = left
    /**
     * The item that is currently to the right of this item.
     * @type {Item | null}
     */
    this.right = right
    /**
     * @type {YNode|ID|string|null}
     */
    this.parent = parent
    /**
     * Raw content payload: JS `string` directly for `ContentString` items (eliminating 32B
     * `ContentString` wrapper objects from the retained heap), or `AbstractContent` for all
     * other content types.
     * @type {AbstractContent | string}
     */
    this._content = rawContent
    /**
     * Compact origin/rightOrigin backing slot (Tagged: `null` | positive 30-bit Smi clock,
     * packed 11/19-bit same-client deltas, or packed 8/22-bit `oSame_rCross` `(dO, rk)` |
     * immutable `ID` | immutable `OriginPair`), governed by `BIT7`, `BIT8`, `BIT12..BIT18`, and
     * 12-bit `info >>> 18` cross-client index into `parent.doc._originClients`.
     * @type {null | number | ID | OriginPair}
     */
    this._origins = null
    /**
     * bit1: keep
     * bit2: countable
     * bit3: deleted
     * bit4: mark - mark node as fast-search-marker
     * bit5: hasRedone - item has an entry in `_redoneMap`
     * bit6: endsWithHighSurrogate - inlined string `_content` ends with UTF-16 `0xD800..0xDBFF`
     * bit7: hasRightOrigin - item has a non-null `rightOrigin`
     * bit8: hasOrigin - item has a non-null `origin`
     * bit9: keptBoundary - bounded-UndoManager StackItem delete boundary (prevents cross-StackItem tombstone merge; cleared on unkeep/gc)
     * bit10: hasParentSub - item has an entry in `_parentSubMap`
     * bit11: gcPending - transient deferred-GC mark set by `ContentType#gc(..., deferGc=true)` and materialized into `GC` during `mergeStructsFrom`/`flushGcMergeRanges` before transaction cleanup completes
     * bit12: originImplicit - `origin` equals `left`'s last ID (zero extra storage)
     * bit13: originSameClient - explicit `origin` belongs to `this._client` (clock/delta in `_origins` Smi)
     * bit14: rightOriginImplicit - `rightOrigin` equals `right`'s first ID (zero extra storage)
     * bit15: rightOriginSameClient - explicit `rightOrigin` belongs to `this._client` (clock/delta in `_origins` Smi)
     * bit16: originPrevClock - explicit `origin` equals `(this._client, this._clock - 1)` when both origins are explicit
     * bit17: originAdjRight - explicit `rightOrigin` equals `(originClient, originClock + 1)` when both origins are explicit
     * bit18: hasClientIdx - `info >>> 18` (bits 19..30, `0..4095`) indexes `parent.doc._originClients`
     * @type {number}
     */
    this.info = ((isStr || rawContent.isCountable()) ? binary.BIT2 : 0) |
      ((isStr && endsWithHighSurrogate(rawContent)) ? binary.BIT6 : 0)
    if (origin !== null || rightOrigin !== null) {
      setItemOriginsExplicit(
        this,
        origin !== null,
        origin !== null ? origin.client : 0,
        origin !== null ? origin.clock : 0,
        rightOrigin !== null,
        rightOrigin !== null ? rightOrigin.client : 0,
        rightOrigin !== null ? rightOrigin.clock : 0
      )
    }
    if (parentSub != null) {
      this.info |= binary.BIT10
      _parentSubMap.set(this, /** @type {string} */ (parentSub))
    }
  }

  /**
   * @override
   * @type {ID}
   */
  get id () {
    return createID(this._client, this._clock)
  }

  /**
   * Preserve origin/rightOrigin coordinates and implicit neighbor invariants if `item.id` is mutated.
   *
   * @override
   * @param {ID} id
   */
  set id (id) {
    const info = this.info
    const hasO = (info & binary.BIT8) !== 0
    const hasR = (info & binary.BIT7) !== 0
    const oc = hasO ? getItemOriginClient(this) : 0
    const ok = hasO ? getItemOriginClock(this) : 0
    const rc = hasR ? getItemRightOriginClient(this) : 0
    const rk = hasR ? getItemRightOriginClock(this) : 0
    if (this.left !== null && this.left.right === this && (this.left.info & RIGHT_IMPLICIT) !== 0) {
      materializeRightOrigin(this.left)
    }
    if (this.right !== null && this.right.left === this && (this.right.info & ORIGIN_IMPLICIT) !== 0) {
      materializeOrigin(this.right)
    }
    this._client = id.client
    this._clock = id.clock
    if (hasO || hasR) {
      setItemOriginsExplicit(this, hasO, oc, ok, hasR, rc, rk)
    }
  }

  /**
   * Public content accessor. Materializes a `ContentString` view on demand for inlined string items.
   *
   * @type {AbstractContent}
   */
  get content () {
    return typeof this._content === 'string' ? new ContentString(this._content) : this._content
  }

  /**
   * @param {AbstractContent | string} c
   */
  set content (c) {
    const raw = typeof c === 'string'
      ? c
      : (c.constructor === ContentString ? /** @type {ContentString} */ (c).str : c)
    this._content = raw
    if (typeof raw === 'string' && endsWithHighSurrogate(raw)) {
      this.info |= binary.BIT6
    } else {
      this.info &= ~binary.BIT6
    }
  }

  /**
   * The item that was originally to the left of this item.
   *
   * @type {ID | null}
   */
  get origin () {
    return (this.info & binary.BIT8) !== 0 ? createID(getItemOriginClient(this), getItemOriginClock(this)) : null
  }

  /**
   * @param {ID | null} id
   */
  set origin (id) {
    const hasR = (this.info & binary.BIT7) !== 0
    const rc = hasR ? getItemRightOriginClient(this) : 0
    const rk = hasR ? getItemRightOriginClock(this) : 0
    if (id == null) {
      setItemOriginsExplicit(this, false, 0, 0, hasR, rc, rk)
    } else {
      setItemOriginsExplicit(this, true, id.client, id.clock, hasR, rc, rk)
    }
  }

  /**
   * The item that was originally to the right of this item.
   *
   * @type {ID | null}
   */
  get rightOrigin () {
    return (this.info & binary.BIT7) !== 0 ? createID(getItemRightOriginClient(this), getItemRightOriginClock(this)) : null
  }

  /**
   * @param {ID | null} id
   */
  set rightOrigin (id) {
    const hasO = (this.info & binary.BIT8) !== 0
    const oc = hasO ? getItemOriginClient(this) : 0
    const ok = hasO ? getItemOriginClock(this) : 0
    if (id == null) {
      setItemOriginsExplicit(this, hasO, oc, ok, false, 0, 0)
    } else {
      setItemOriginsExplicit(this, hasO, oc, ok, true, id.client, id.clock)
    }
  }

  /**
   * This is used to mark the item as an indexed fast-search marker
   *
   * @type {boolean}
   */
  set marker (isMarked) {
    if (((this.info & binary.BIT4) > 0) !== isMarked) {
      this.info ^= binary.BIT4
    }
  }

  get marker () {
    return (this.info & binary.BIT4) > 0
  }

  /**
   * If true, do not garbage collect this Item.
   */
  get keep () {
    return (this.info & binary.BIT1) > 0
  }

  set keep (doKeep) {
    const next = Boolean(doKeep)
    if (!next) {
      this.info &= ~binary.BIT9
    }
    if (this.keep !== next) {
      this.info ^= binary.BIT1
      const p = this.parent
      if (p !== null && typeof p === 'object') {
        const prev = _keptChildCounts.get(p) || 0
        if (next) {
          _keptChildCounts.set(p, prev + 1)
        } else if (prev <= 1) {
          _keptChildCounts.delete(p)
        } else {
          _keptChildCounts.set(p, prev - 1)
        }
      }
    }
  }

  get countable () {
    return (this.info & binary.BIT2) > 0
  }

  /**
   * Whether this item was deleted or not.
   * @type {Boolean}
   */
  get deleted () {
    return (this.info & binary.BIT3) > 0
  }

  set deleted (doDelete) {
    if (this.deleted !== doDelete) {
      this.info ^= binary.BIT3
    }
  }

  markDeleted () {
    this.info |= binary.BIT3
  }

  /**
   * If the parent refers to this item with some kind of key (e.g. YMap), the
   * key is specified here. If `parentSub === null`, `parent._start` is the list
   * in which to insert this item; otherwise it is `parent._map`.
   *
   * @type {string | null}
   */
  get parentSub () {
    return (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
  }

  /**
   * @param {string | null} sub
   */
  set parentSub (sub) {
    if (sub == null) {
      if ((this.info & binary.BIT10) !== 0) {
        this.info ^= binary.BIT10
        _parentSubMap.delete(this)
      }
    } else {
      this.info |= binary.BIT10
      _parentSubMap.set(this, sub)
    }
  }

  /**
   * If this item's effect is redone this refers to the item that undid
   * this operation.
   *
   * @type {ID | null}
   */
  get redone () {
    return (this.info & binary.BIT5) !== 0 ? (_redoneMap.get(this) || null) : null
  }

  /**
   * @param {ID | null} id
   */
  set redone (id) {
    if (id == null) {
      if ((this.info & binary.BIT5) !== 0) {
        this.info ^= binary.BIT5
        _redoneMap.delete(this)
      }
    } else {
      this.info |= binary.BIT5
      _redoneMap.set(this, id)
    }
  }

  /**
   * @param {Transaction} transaction
   * @param {number} offset
   */
  integrate (transaction, offset) {
    if (offset > 0) {
      const hasR = (this.info & binary.BIT7) !== 0
      const rc = hasR ? getItemRightOriginClient(this) : 0
      const rk = hasR ? getItemRightOriginClock(this) : 0
      this._clock += offset
      this.left = getItemCleanEndRaw(transaction, transaction.doc.store, this._client, this._clock - 1)
      setItemOriginsExplicit(this, true, this._client, this._clock - 1, hasR, rc, rk)
      const c = this._content
      if (typeof c === 'string') {
        const sliced = splitStringRight(c, offset)
        this._content = sliced
        if (endsWithHighSurrogate(sliced)) {
          this.info |= binary.BIT6
        } else {
          this.info &= ~binary.BIT6
        }
      } else {
        this._content = c.constructor === ContentDeleted
          ? createContentDeleted(this.length - offset)
          : c.splice(offset)
      }
      this.length -= offset
    }

    if (this.parent) {
      const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
      let hasCachedMapLeft = false
      /** @type {Item | null} */
      let cachedMapLeft = null
      if ((!this.left && (!this.right || this.right.left !== null)) || (this.left && this.left.right !== this.right)) {
        /**
         * @type {Item|null}
         */
        let left = this.left

        /**
         * @type {Item|null}
         */
        let o
        // set o to the first conflicting item
        if (left !== null) {
          o = left.right
        } else if (parentSub !== null) {
          o = getNodeMap(/** @type {YNode} */ (this.parent), parentSub)
          while (o !== null && o.left !== null) {
            o = o.left
          }
          hasCachedMapLeft = true
          cachedMapLeft = o
        } else {
          o = /** @type {YNode} */ (this.parent)._start
        }
        if (o !== null && o !== this.right) {
          const thisHasOrigin = (this.info & binary.BIT8) !== 0
          const thisOriginClient = thisHasOrigin ? getItemOriginClient(this) : 0
          const thisOriginClock = thisHasOrigin ? getItemOriginClock(this) : 0
          const thisHasRightOrigin = (this.info & binary.BIT7) !== 0
          const thisRightOriginClient = thisHasRightOrigin ? getItemRightOriginClient(this) : 0
          const thisRightOriginClock = thisHasRightOrigin ? getItemRightOriginClock(this) : 0
          if (o.right === this.right) {
            // Single conflicting sibling fast path: on iteration 0 `conflictingItems` contains `o`,
            // so Case 2 (`!conflictingItems.has(oOriginItem)`) can never advance `left`.
            const oHasOrigin = (o.info & binary.BIT8) !== 0
            if (
              thisHasOrigin === oHasOrigin &&
              (!thisHasOrigin || (thisOriginClient === getItemOriginClient(o) && thisOriginClock === getItemOriginClock(o))) &&
              o._client < this._client
            ) {
              left = o
            }
          } else {
            // Let c in conflictingItems, b in itemsBeforeOrigin
            // ***{origin}bbbb{this}{c,b}{c,b}{o}***
            // Note that conflictingItems is a subset of itemsBeforeOrigin
            const conflictingItems = _conflictingItems
            const itemsBeforeOrigin = _itemsBeforeOrigin
            const store = transaction.doc.store
            try {
              while (o !== null && o !== this.right) {
                itemsBeforeOrigin.add(o)
                conflictingItems.add(o)
                const oHasOrigin = (o.info & binary.BIT8) !== 0
                if (thisHasOrigin === oHasOrigin && (!thisHasOrigin || (thisOriginClient === getItemOriginClient(o) && thisOriginClock === getItemOriginClock(o)))) {
                  // case 1
                  if (o._client < this._client) {
                    left = o
                    conflictingItems.clear()
                  } else if (
                    thisHasRightOrigin === ((o.info & binary.BIT7) !== 0) &&
                    (!thisHasRightOrigin || (thisRightOriginClient === getItemRightOriginClient(o) && thisRightOriginClock === getItemRightOriginClock(o)))
                  ) {
                    // this and o are conflicting and point to the same integration points. The id decides which item comes first.
                    // Since this is to the left of o, we can break here
                    break
                  } // else, o might be integrated before an item that this conflicts with. If so, we will find it in the next iterations
                } else if (oHasOrigin) {
                  const oOriginItem = store.getItemRaw(getItemOriginClient(o), getItemOriginClock(o))
                  if (itemsBeforeOrigin.has(oOriginItem)) { // use getItemRaw instead of getItemCleanEnd because we don't want / need to split items.
                    // case 2
                    if (!conflictingItems.has(oOriginItem)) {
                      left = o
                      conflictingItems.clear()
                    }
                  } else {
                    break
                  }
                } else {
                  break
                }
                o = o.right
              }
            } finally {
              itemsBeforeOrigin.clear()
              conflictingItems.clear()
            }
          }
        }
        this.left = left
      }
      // reconnect left/right + update parent map/start if necessary
      if (this.left !== null) {
        const right = this.left.right
        this.right = right
        if ((this.left.info & RIGHT_IMPLICIT) !== 0) {
          materializeRightOrigin(this.left)
        }
        this.left.right = this
      } else {
        let r
        if (parentSub !== null) {
          if (hasCachedMapLeft) {
            r = cachedMapLeft
          } else {
            r = getNodeMap(/** @type {YNode} */ (this.parent), parentSub)
            while (r !== null && r.left !== null) {
              r = r.left
            }
          }
        } else {
          r = /** @type {YNode} */ (this.parent)._start
          ;/** @type {YNode} */ (this.parent)._start = this
        }
        this.right = r
      }
      if (this.right !== null) {
        if ((this.right.info & ORIGIN_IMPLICIT) !== 0) {
          materializeOrigin(this.right)
        }
        this.right.left = this
      } else if (parentSub !== null) {
        // set as current parent value if right === null and this is parentSub
        setNodeMap(/** @type {YNode} */ (this.parent), parentSub, this)
        if (this.left !== null) {
          // this is the current attribute value of parent. delete the previous value
          this.left.delete(transaction)
        }
      }
      compactIntegratedOrigins(this)
      // adjust length of parent
      const parent = /** @type {YNode} */ (this.parent)
      if (parentSub === null) {
        if ((this.info & 6) === 2) {
          parent._length += this.length
        }
        if ((parent._flags & 8) === 0) {
          updateParentSearchMarkersOnInsert(parent, this, transaction)
        }
      }
      transaction._addInsert(this._client, this._clock, this.length)
      transaction.doc.store.add(this)
      if (typeof this._content !== 'string') {
        this._content.integrate(transaction, this)
      }
      if (parentSub === null && (this.info & 6) === 0 && (typeof this._content === 'string' || this._content.constructor !== ContentFormat)) {
        parent._flags |= 32
      }
      // add parent to transaction.changed
      addChangedTypeToTransaction(transaction, parent, parentSub)
      if ((parent._item !== null && parent._item.deleted) || (parentSub !== null && this.right !== null)) {
        // delete if parent is deleted or if this is not the current attribute value of parent
        this.delete(transaction)
      }
    } else {
      // parent is not defined. Integrate GC struct instead
      createGCRaw(this._client, this._clock, this.length).integrate(transaction, 0)
    }
  }

  /**
   * Returns the next non-deleted item
   */
  get next () {
    let n = this.right
    while (n !== null && n.deleted) {
      n = n.right
    }
    return n
  }

  /**
   * Returns the previous non-deleted item
   */
  get prev () {
    let n = this.left
    while (n !== null && n.deleted) {
      n = n.left
    }
    return n
  }

  /**
   * Computes the last content address of this Item.
   */
  get lastId () {
    return createID(this._client, this._clock + this.length - 1)
  }

  /**
   * Try to merge two items
   *
   * @param {Item} right
   * @param {boolean} [capKeptMerge=false] When `true` (`doc.gc === true`), cap merged kept-deleted
   *   tombstone chunks at 4096 units so rolling eviction or single-step undo never flattens/copies
   *   unbounded multi-MB `ConsString` / `ContentAny` tombstones.
   * @return {boolean}
   */
  mergeWith (right, capKeptMerge = false) {
    const lc = this._content
    const rc = right._content
    const isStringContent = typeof lc === 'string'
    const isDeletedContent = !isStringContent && lc.constructor === ContentDeleted
    if (
      this.constructor === right.constructor &&
      this.right === right &&
      this._client === right._client &&
      this._clock + this.length === right._clock &&
      (right.info & binary.BIT8) !== 0 &&
      ((right.info & ORIGIN_IMPLICIT) !== 0 ? right.left === this : (getItemOriginClient(right) === this._client && getItemOriginClock(right) === this._clock + this.length - 1)) &&
      ((this.info ^ right.info) & (binary.BIT1 | binary.BIT3 | binary.BIT7)) === 0 &&
      ((this.info & binary.BIT7) === 0 || (getItemRightOriginClient(this) === getItemRightOriginClient(right) && getItemRightOriginClock(this) === getItemRightOriginClock(right))) &&
      ((this.info | right.info) & binary.BIT5) === 0 &&
      (right.info & binary.BIT9) === 0 &&
      (!capKeptMerge || (this.info & binary.BIT3) === 0 || (this.info & binary.BIT1) === 0 || isDeletedContent || this.length + right.length <= 4096) &&
      (isStringContent
        ? typeof rc === 'string'
        : (typeof rc !== 'string' && lc.constructor === rc.constructor && (isDeletedContent || lc.mergeWith(rc))))
    ) {
      if (isStringContent) {
        const oldLen = lc.length
        const rcStr = /** @type {string} */ (rc)
        const newLen = oldLen + rcStr.length
        this._content = lc + rcStr
        if (oldLen >= 256 && ((oldLen ^ newLen) >= oldLen)) {
          // Periodic power-of-2 flatten caps ConsString tree depth while amortizing to ~1.3 B/key;
          // using the charCodeAt result to refresh BIT6 prevents TurboFan DCE.
          if (endsWithHighSurrogate(this._content)) {
            this.info |= binary.BIT6
          } else {
            this.info &= ~binary.BIT6
          }
        } else {
          this.info = (this.info & ~binary.BIT6) | (right.info & binary.BIT6)
        }
      }
      const searchMarker = /** @type {YNode} */ (this.parent)._searchMarker
      if (searchMarker && right.marker) {
        for (let i = searchMarker.length - 1; i >= 0; i--) {
          const marker = searchMarker[i]
          if (marker.p === right) {
            right.marker = false
            if (this.marker) {
              // `this` already has a marker; remove duplicate instead of aliasing
              searchMarker.splice(i, 1)
            } else {
              // right is going to be "forgotten" so we need to update the marker
              marker.p = this
              this.marker = true
              // adjust marker index
              if (!this.deleted && this.countable) {
                marker.index -= this.length
              }
            }
          }
        }
      }
      if (right.keep) {
        right.keep = false
      }
      if ((this.info & RIGHT_IMPLICIT) !== 0) {
        materializeRightOrigin(this)
      }
      const rightWasImplicit = (right.info & RIGHT_IMPLICIT) !== 0
      this.right = right.right
      if (this.right !== null) {
        this.right.left = this
      }
      this.length += right.length
      if (rightWasImplicit) {
        compactIntegratedOrigins(this)
      }
      if (isDeletedContent) {
        this._content = createContentDeleted(this.length)
      }
      return true
    }
    return false
  }

  /**
   * Mark this Item as deleted.
   *
   * @param {Transaction} transaction
   */
  delete (transaction) {
    if (!this.deleted) {
      const parent = /** @type {YNode} */ (this.parent)
      const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
      // adjust the length of parent
      if (parentSub === null) {
        if (this.countable) {
          parent._length -= this.length
        }
        if ((parent._flags & 8) === 0) {
          updateParentSearchMarkersOnDelete(parent, this, transaction)
        }
      }
      this.markDeleted()
      transaction.deleteSet.add(this._client, this._clock, this.length)
      addChangedTypeToTransaction(transaction, parent, parentSub)
      if (typeof this._content !== 'string') {
        this._content.delete(transaction)
      }
    }
  }

  /**
   * @param {Transaction} tr
   * @param {boolean} parentGCd
   * @param {function(Item):boolean} [gcFilter]
   * @param {Set<YNode>|null} [protectedTypes]
   * @param {boolean} [isDefaultFilter]
   * @param {boolean} [deferGc]
   */
  gc (tr, parentGCd, gcFilter = tr.doc.gcFilter, protectedTypes = null, isDefaultFilter = gcFilter === defaultGcFilter, deferGc = false) {
    if (!this.deleted) {
      throw error.unexpectedCase()
    }
    const c = this._content
    const isStr = typeof c === 'string'
    if ((!parentGCd || (this.info & binary.BIT5) !== 0) && !isStr && c.constructor === ContentDeleted) {
      return
    }
    if (
      this.keep ||
      (!isDefaultFilter && (isStr || c.constructor !== ContentDeleted) && !gcFilter(this)) ||
      (!isStr && c.constructor === ContentType && hasProtectedDescendant(tr, /** @type {ContentType} */ (c).type, gcFilter, protectedTypes, isDefaultFilter))
    ) {
      return
    }
    if (!isStr) {
      if (c.constructor === ContentType) {
        /** @type {ContentType} */ (c).gc(tr, deferGc)
      } else {
        c.gc(tr)
      }
    }
    if (this.marker && this.parent !== null) {
      clearParentSearchMarkers(/** @type {YNode} */ (this.parent))
    }
    if (parentGCd && (this.info & binary.BIT5) === 0) {
      replaceStruct(tr, this, createGCRaw(this._client, this._clock, this.length))
    } else {
      this._content = createContentDeleted(this.length)
      this.info &= ~(binary.BIT2 | binary.BIT6 | binary.BIT9)
    }
  }

  /**
   * Split this into two items
   * @param {Transaction?} transaction
   * @param {number} diff
   * @return {Item}
   */
  split (transaction, diff) {
    // create rightItem
    const client = this._client
    const clock = this._clock
    /** @type {AbstractContent | string} */
    let rightContent
    const c = this._content
    if (typeof c === 'string') {
      rightContent = splitStringRight(c, diff)
      this._content = splitStringLeft(c, diff)
      // `splitStringLeft` replaces any trailing high surrogate with '\uFFFD', so BIT6 is always 0.
      this.info &= ~binary.BIT6
    } else if (c.constructor === ContentDeleted) {
      rightContent = createContentDeleted(this.length - diff)
      this._content = createContentDeleted(diff)
    } else {
      rightContent = c.splice(diff)
    }
    const parentSub = (this.info & binary.BIT10) !== 0 ? (_parentSubMap.get(this) ?? null) : null
    const hasRightOrigin = (this.info & binary.BIT7) !== 0
    const rightOriginClient = hasRightOrigin ? getItemRightOriginClient(this) : 0
    const rightOriginClock = hasRightOrigin ? getItemRightOriginClock(this) : 0
    const rightItem = createItemRaw(
      client,
      clock + diff,
      this,
      client,
      clock + diff - 1,
      true,
      this.right,
      rightOriginClient,
      rightOriginClock,
      hasRightOrigin,
      this.parent,
      parentSub,
      rightContent
    )
    if (this.deleted) {
      rightItem.markDeleted()
    }
    if (this.keep) {
      rightItem.keep = true
    }
    if ((this.info & binary.BIT5) !== 0) {
      const redone = _redoneMap.get(this)
      if (redone !== undefined) {
        rightItem.redone = createID(redone.client, redone.clock + diff)
      }
    }
    if (transaction != null) {
      // update left (do not set leftItem.rightOrigin as it will lead to problems when syncing)
      if ((this.info & RIGHT_IMPLICIT) !== 0) {
        materializeRightOrigin(this)
      }
      this.right = rightItem
      // update right
      if (rightItem.right !== null) {
        rightItem.right.left = rightItem
      }
      // right is more specific.
      transaction._mergeStructs.push(rightItem)
      // update parent._map
      if (parentSub !== null && rightItem.right === null) {
        setNodeMap(/** @type {YNode} */ (rightItem.parent), parentSub, rightItem)
      }
      this.length = diff
      compactIntegratedOrigins(rightItem)
    } else {
      if (this.right !== null && this.right.left === this && (this.right.info & ORIGIN_IMPLICIT) !== 0) {
        materializeOrigin(this.right)
      }
      rightItem.left = null
      rightItem.right = null
      this.length = diff
    }
    return rightItem
  }

  /**
   * Transform the properties of this type to binary and write it to an
   * BinaryEncoder.
   *
   * This is called when this Item is sent to a remote peer.
   *
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder The encoder to write data to.
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    const c = this._content
    const isStr = typeof c === 'string'
    writeItemHeader(this, encoder, offset, isStr ? 4 : c.getRef())
    if (isStr) {
      encoder.writeString((offset === 0 && offsetEnd === 0) ? c : sliceStringSafe(c, offset, offsetEnd))
    } else {
      c.write(encoder, offset, offsetEnd)
    }
  }

  get ref () {
    return typeof this._content === 'string' ? 4 : this._content.getRef()
  }
}

/**
 * Shared Item header writer used by `Item#write` and `writeItemWithStringOverride`.
 *
 * @param {Item} item
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} offset
 * @param {number} ref
 */
const writeItemHeader = (item, encoder, offset, ref) => {
  const itemInfo = item.info
  const hasOrigin = offset > 0 || (itemInfo & binary.BIT8) !== 0
  const hasRightOrigin = (itemInfo & binary.BIT7) !== 0
  const hasParentSub = (itemInfo & binary.BIT10) !== 0
  const info = (ref & binary.BITS5) |
    (hasOrigin ? binary.BIT8 : 0) | // origin is defined
    (hasRightOrigin ? binary.BIT7 : 0) | // right origin is defined
    (hasParentSub ? binary.BIT6 : 0) // parentSub is non-null
  encoder.writeInfo(info)
  if (hasOrigin) {
    let oCli
    let oClk
    if (offset > 0) {
      oCli = item._client
      oClk = item._clock + offset - 1
    } else if ((itemInfo & ORIGIN_IMPLICIT) !== 0) {
      const l = /** @type {Item} */ (item.left)
      oCli = l._client
      oClk = l._clock + l.length - 1
    } else if ((itemInfo & ORIGIN_PREV_CLOCK) !== 0) {
      oCli = item._client
      oClk = item._clock - 1
    } else if ((itemInfo & ORIGIN_SAME_CLIENT) !== 0) {
      const v = /** @type {number} */ (item._origins)
      oCli = item._client
      if ((itemInfo & RIGHT_SAME_CLIENT) !== 0) {
        oClk = item._clock - (v & 0x7ff)
      } else if ((itemInfo & HAS_CLIENT_IDX) !== 0) {
        oClk = item._clock - (v & 0xff)
      } else {
        oClk = v
      }
    } else if ((itemInfo & HAS_CLIENT_IDX) !== 0) {
      oCli = resolveItemOriginClient(item, itemInfo >>> CLIENT_IDX_SHIFT)
      oClk = /** @type {number} */ (item._origins)
    } else {
      oCli = getItemOriginClient(item)
      oClk = getItemOriginClock(item)
    }
    writeLeftIDRaw(encoder, oCli, oClk)
  }
  if (hasRightOrigin) {
    let rCli
    let rClk
    if ((itemInfo & RIGHT_IMPLICIT) !== 0) {
      const r = /** @type {Item} */ (item.right)
      rCli = r._client
      rClk = r._clock
    } else if ((itemInfo & RIGHT_SAME_CLIENT) !== 0) {
      const v = /** @type {number} */ (item._origins)
      rCli = item._client
      rClk = (itemInfo & ORIGIN_SAME_CLIENT) !== 0 ? item._clock - (v >>> 11) : v
    } else if ((itemInfo & HAS_CLIENT_IDX) !== 0) {
      const v = /** @type {number} */ (item._origins)
      rCli = resolveItemOriginClient(item, itemInfo >>> CLIENT_IDX_SHIFT)
      if ((itemInfo & ORIGIN_ADJ_RIGHT) !== 0) {
        rClk = v + 1
      } else if ((itemInfo & ORIGIN_SAME_CLIENT) !== 0) {
        rClk = v >>> 8
      } else {
        rClk = v
      }
    } else if ((itemInfo & ORIGIN_ADJ_RIGHT) !== 0) {
      rCli = item._client
      rClk = /** @type {number} */ (item._origins) + 1
    } else {
      rCli = getItemRightOriginClient(item)
      rClk = getItemRightOriginClock(item)
    }
    writeRightIDRaw(encoder, rCli, rClk)
  }
  if (!hasOrigin && !hasRightOrigin) {
    const parent = /** @type {YNode} */ (item.parent)
    if (parent._item !== undefined) {
      const parentItem = parent._item
      if (parentItem === null) {
        // parent type on y._map
        // find the correct key
        const ykey = findRootTypeKey(parent)
        encoder.writeParentInfo(true) // write parentYKey
        encoder.writeString(ykey)
      } else {
        encoder.writeParentInfo(false) // write parent id
        writeLeftIDRaw(encoder, parentItem._client, parentItem._clock)
      }
    } else if (parent.constructor === String) { // this edge case was added by differential updates
      encoder.writeParentInfo(true) // write parentYKey
      encoder.writeString(parent)
    } else if (parent.constructor === ID) {
      encoder.writeParentInfo(false) // write parent id
      encoder.writeLeftID(parent)
    } else {
      error.unexpectedCase()
    }
    if (hasParentSub) {
      encoder.writeString(/** @type {string} */ (_parentSubMap.get(item)))
    }
  }
}

/**
 * Write a string `Item` tail slice using a pre-captured `strOverride` instead of calling
 * `sliceStringSafe(item._content, offset, 0)` (which would force V8 to flatten a growing
 * `ConsString` on every keystroke). Wire-identical to `item.write(encoder, offset, 0)`.
 *
 * @param {Item} item
 * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
 * @param {number} offset
 * @param {string} strOverride
 *
 * @private
 */
export const writeItemWithStringOverride = (item, encoder, offset, strOverride) => {
  writeItemHeader(item, encoder, offset, 4)
  encoder.writeString(strOverride)
}

/**
 * @type {true}
 */
Item.prototype.isItem = true

/**
 * Construct an `Item` from primitive `(client, clock)` and origin/rightOrigin coordinates without
 * allocating any `ID` objects, preserving V8's single monomorphic `Item` hidden class.
 *
 * @param {number} client
 * @param {number} clock
 * @param {Item | null} left
 * @param {number} originClient
 * @param {number} originClock
 * @param {boolean} hasOrigin
 * @param {Item | null} right
 * @param {number} rightOriginClient
 * @param {number} rightOriginClock
 * @param {boolean} hasRightOrigin
 * @param {YNode | ID | string | null} parent
 * @param {string | null} parentSub
 * @param {AbstractContent | string} content
 * @return {Item}
 *
 * @private
 * @function
 */
export const createItemRaw = (client, clock, left, originClient, originClock, hasOrigin, right, rightOriginClient, rightOriginClock, hasRightOrigin, parent, parentSub, content) => {
  const item = new Item(_rawStructId, left, null, right, null, parent, parentSub, content)
  item._client = client
  item._clock = clock
  if (hasOrigin || hasRightOrigin) {
    setItemOriginsExplicit(item, hasOrigin, originClient, originClock, hasRightOrigin, rightOriginClient, rightOriginClock)
  }
  return item
}

/**
 * Do not implement this class!
 */
export class AbstractContent {
  /**
   * @return {number}
   */
  getLength () {
    throw error.methodUnimplemented()
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    throw error.methodUnimplemented()
  }

  /**
   * Should return false if this Item is some kind of meta information
   * (e.g. format information).
   *
   * * Whether this Item should be addressable via `yarray.get(i)`
   * * Whether this Item should be counted when computing yarray.length
   *
   * @return {boolean}
   */
  isCountable () {
    throw error.methodUnimplemented()
  }

  /**
   * @return {AbstractContent}
   */
  copy () {
    throw error.methodUnimplemented()
  }

  /**
   * @param {number} _offset
   * @return {AbstractContent}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {AbstractContent} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {Transaction} _transaction
   */
  gc (_transaction) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} _encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (_encoder, _offset, _offsetEnd) {
    throw error.methodUnimplemented()
  }

  /**
   * @return {1|2|3|4|5|6|7|8|9}
   */
  getRef () {
    throw error.methodUnimplemented()
  }
}

/**
 * Internal sentinel passed to `new ContentAny(_contentAnySingleSentinel)` by `createContentAny1`
 * so compact length-1 instances share the exact same monomorphic V8 hidden class (40 B, 2 slots).
 *
 * @type {Array<any>}
 */
const _contentAnySingleSentinel = /** @type {Array<any>} */ ([])

export class ContentAny {
  /**
   * @param {Array<any>} arr
   */
  constructor (arr) {
    if (arr === _contentAnySingleSentinel) {
      /**
       * Compact payload: when `(_f & 1) === 0`, holds the single length-1 element directly
       * without allocating a wrapper `[val]` Array + FixedArray; when `(_f & 1) !== 0`, holds
       * the backing `Array<any>`.
       * @type {any}
       */
      this._d = undefined
      /**
       * Bitfield (always Smi):
       * - bit 0 (1): `1` = `_d` is `Array<any>`, `0` = compact length-1 value in `_d`
       * - bit 1 (2): `1` = shared / externally aliased / dev-frozen (CoW guard for `mergeWith`)
       * @type {number}
       */
      this._f = 0
      return
    }
    if (isDevMode) {
      object.deepFreeze(arr)
    }
    if (arr.length === 1) {
      this._d = arr[0]
      this._f = 2
    } else {
      this._d = arr
      this._f = 3
    }
  }

  /**
   * Backing array view. Lazily materializes `[this._d]` for compact length-1 instances and marks
   * the array shared so external aliasing or `Object.freeze(c.arr)` remains CoW-safe.
   *
   * @return {Array<any>}
   */
  get arr () {
    if ((this._f & 1) === 0) {
      const a = [this._d]
      if (isDevMode) {
        Object.freeze(a)
      }
      this._d = a
      this._f = 3
      return a
    }
    this._f |= 2
    return /** @type {Array<any>} */ (this._d)
  }

  /**
   * @param {Array<any>} val
   */
  set arr (val) {
    if (isDevMode) {
      object.deepFreeze(val)
    }
    this._d = val
    this._f = 3
  }

  /**
   * Copy-on-Write guard: true while backing array may be aliased externally (caller input,
   * `getContent()`, `copy()`, `.arr`, or `isDevMode` frozen arrays).
   *
   * @return {boolean}
   */
  get _shared () {
    return (this._f & 2) !== 0
  }

  /**
   * @param {boolean} val
   */
  set _shared (val) {
    this._f = val ? (this._f | 2) : (this._f & ~2)
  }

  /**
   * @return {number}
   */
  getLength () {
    return (this._f & 1) === 0 ? 1 : /** @type {Array<any>} */ (this._d).length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    if ((this._f & 1) === 0) {
      const out = [this._d]
      if (isDevMode) {
        Object.freeze(out)
      }
      return out
    }
    this._f |= 2
    return /** @type {Array<any>} */ (this._d)
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentAny}
   */
  copy () {
    if ((this._f & 1) === 0) {
      const c = new ContentAny(_contentAnySingleSentinel)
      c._d = this._d
      c._f = this._f
      return c
    }
    this._f |= 2
    return new ContentAny(/** @type {Array<any>} */ (this._d))
  }

  /**
   * @param {number} offset
   * @return {ContentAny}
   */
  splice (offset) {
    if ((this._f & 1) === 0) {
      if (!(offset >= 1)) {
        const right = new ContentAny(_contentAnySingleSentinel)
        right._d = this._d
        right._f = isDevMode ? 2 : 0
        this._d = isDevMode ? Object.freeze([]) : []
        this._f = isDevMode ? 3 : 1
        return right
      }
      const right = new ContentAny([])
      right._f = isDevMode ? 3 : 1
      this._f = isDevMode ? 2 : 0
      return right
    }
    const arr = /** @type {Array<any>} */ (this._d)
    const len = arr.length
    if (offset > 0 && offset < len && (offset | 0) === offset) {
      /** @type {ContentAny} */
      let right
      if (len - offset === 1) {
        right = new ContentAny(_contentAnySingleSentinel)
        right._d = arr[offset]
        right._f = isDevMode ? 2 : 0
      } else {
        right = new ContentAny(arr.slice(offset))
        right._f = isDevMode ? 3 : 1
      }
      if (offset === 1) {
        this._d = arr[0]
        this._f = isDevMode ? 2 : 0
      } else {
        const leftArr = arr.slice(0, offset)
        if (isDevMode) Object.freeze(leftArr)
        this._d = leftArr
        this._f = isDevMode ? 3 : 1
      }
      return right
    }
    const rSlice = arr.slice(offset)
    const lSlice = arr.slice(0, offset)
    const right = new ContentAny(rSlice)
    right._f = rSlice.length === 1 ? (isDevMode ? 2 : 0) : (isDevMode ? 3 : 1)
    if (lSlice.length === 1) {
      this._d = lSlice[0]
      this._f = isDevMode ? 2 : 0
    } else {
      if (isDevMode) Object.freeze(lSlice)
      this._d = lSlice
      this._f = isDevMode ? 3 : 1
    }
    return right
  }

  /**
   * @param {ContentAny} right
   * @return {boolean}
   */
  mergeWith (right) {
    const lf = this._f
    const rf = right._f
    if ((rf & 1) === 0) {
      if ((lf & 1) === 0) {
        this._d = [this._d, right._d]
        this._f = isDevMode ? 3 : 1
        return true
      }
      const larr = /** @type {Array<any>} */ (this._d)
      if (!isDevMode && (lf & 2) === 0) {
        larr.push(right._d)
        return true
      }
      const llen = larr.length
      if (llen === 0) {
        this._d = right._d
        this._f = isDevMode ? 2 : 0
        return true
      }
      const merged = new Array(llen + 1)
      for (let i = 0; i < llen; i++) {
        merged[i] = larr[i]
      }
      merged[llen] = right._d
      this._d = merged
      this._f = isDevMode ? 3 : 1
      return true
    }
    const rarr = /** @type {Array<any>} */ (right._d)
    const rlen = rarr.length
    if (rlen === 0) {
      return true
    }
    if ((lf & 1) === 0) {
      const merged = new Array(1 + rlen)
      merged[0] = this._d
      for (let i = 0; i < rlen; i++) {
        merged[1 + i] = rarr[i]
      }
      this._d = merged
      this._f = isDevMode ? 3 : 1
      return true
    }
    const larr = /** @type {Array<any>} */ (this._d)
    if (!isDevMode && (lf & 2) === 0) {
      for (let i = 0; i < rlen; i++) {
        larr.push(rarr[i])
      }
      return true
    }
    const llen = larr.length
    const merged = new Array(llen + rlen)
    for (let i = 0; i < llen; i++) {
      merged[i] = larr[i]
    }
    for (let i = 0; i < rlen; i++) {
      merged[llen + i] = rarr[i]
    }
    this._d = merged
    this._f = isDevMode ? 3 : 1
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    if ((this._f & 1) === 0) {
      const len = 1 - offset - offsetEnd
      encoder.writeLen(len)
      if (len > 0) {
        encoder.writeAny(this._d)
      }
      return
    }
    const arr = /** @type {Array<any>} */ (this._d)
    const end = arr.length - offsetEnd
    encoder.writeLen(end - offset)
    for (let i = offset; i < end; i++) {
      encoder.writeAny(arr[i])
    }
  }

  /**
   * @return {8}
   */
  getRef () {
    return 8
  }
}

/**
 * Construct a compact length-1 `ContentAny` directly from a single value without allocating a
 * wrapper `[val]` Array + FixedArray backing store (saves 56 B per len-1 item while keeping V8's
 * single monomorphic 40 B `ContentAny` hidden class).
 *
 * @param {any} val
 * @return {ContentAny}
 *
 * @private
 */
export const createContentAny1 = val => {
  const c = new ContentAny(_contentAnySingleSentinel)
  c._d = val
  if (isDevMode && val !== null && (typeof val === 'object' || typeof val === 'function')) {
    object.deepFreeze(val)
  }
  return c
}

export class ContentBinary {
  /**
   * @param {Uint8Array} content
   */
  constructor (content) {
    this.content = content
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.content]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentBinary}
   */
  copy () {
    return new ContentBinary(this.content)
  }

  /**
   * @param {number} _offset
   * @return {ContentBinary}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentBinary} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeBuf(this.content)
  }

  /**
   * @return {3}
   */
  getRef () {
    return 3
  }
}

export class ContentDeleted {
  /**
   * @param {number} len
   */
  constructor (len) {
    this.len = len
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.len
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return []
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return false
  }

  /**
   * @return {ContentDeleted}
   */
  copy () {
    return new ContentDeleted(this.len)
  }

  /**
   * @param {number} offset
   * @return {ContentDeleted}
   */
  splice (offset) {
    if (_contentDeletedCache[this.len] === this) {
      throw error.create('Cannot mutate cached ContentDeleted instance; call copy() first')
    }
    const right = new ContentDeleted(this.len - offset)
    this.len = offset
    return right
  }

  /**
   * @param {ContentDeleted} right
   * @return {boolean}
   */
  mergeWith (right) {
    if (_contentDeletedCache[this.len] === this) {
      throw error.create('Cannot mutate cached ContentDeleted instance; call copy() first')
    }
    this.len += right.len
    return true
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    transaction.deleteSet.add(item._client, item._clock, this.len)
    item.markDeleted()
  }

  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeLen(this.len - offset - offsetEnd)
  }

  /**
   * @return {1}
   */
  getRef () {
    return 1
  }
}

const maxContentDeletedCacheLen = 64

/**
 * Lazily populated pool of frozen flyweight `ContentDeleted` instances for lengths `1..64`.
 *
 * @type {Array<ContentDeleted | undefined>}
 */
const _contentDeletedCache = new Array(maxContentDeletedCacheLen + 1)

/**
 * Return an immutable flyweight `ContentDeleted` for small integer lengths (`1..64`), or a fresh
 * `ContentDeleted` instance for larger lengths. Internal callers replace `item.content` rather
 * than mutating `.len` in place; `ContentDeleted#copy` always returns a fresh mutable instance.
 *
 * @param {number} len
 * @return {ContentDeleted}
 *
 * @private
 * @function
 */
export const createContentDeleted = len => {
  if (len >= 1 && len <= maxContentDeletedCacheLen && (len | 0) === len) {
    let cached = _contentDeletedCache[len]
    if (cached === undefined) {
      cached = new ContentDeleted(len)
      if (isDevMode) {
        Object.freeze(cached)
      }
      _contentDeletedCache[len] = cached
    }
    return cached
  }
  return new ContentDeleted(len)
}

/**
 * @private
 */
export class ContentDoc {
  /**
   * @param {string} guid
   * @param {Object<string,any>} opts
   */
  constructor (guid, opts) {
    /**
     * @type {Doc?}
     */
    this.doc = null
    this.guid = guid
    this.opts = opts
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.doc]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentDoc}
   */
  copy () {
    return new ContentDoc(this.guid, this.opts)
  }

  /**
   * @param {number} _offset
   * @return {ContentDoc}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentDoc} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    const opts = this.opts
    if (this.doc == null) {
      // we get the constructor from the existing doc to avoid import the doc module, leading to a
      // circular dependency
      this.doc = /** @type {Doc} */ (new /** @type {any} */ (transaction.doc.constructor)({ guid: this.guid, ...this.opts, shouldLoad: opts.shouldLoad || opts.autoLoad || false }))
    }
    this.doc._item = item
    transaction.subdocsAdded.add(this.doc)
    if (this.doc.shouldLoad) {
      transaction.subdocsLoaded.add(this.doc)
    }
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    if (this.doc) {
      if (transaction._subdocsLoaded !== null) {
        transaction._subdocsLoaded.delete(this.doc)
      }
      if (transaction._subdocsAdded !== null && transaction._subdocsAdded.has(this.doc)) {
        transaction._subdocsAdded.delete(this.doc)
      } else {
        transaction.subdocsRemoved.add(this.doc)
      }
    }
  }

  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeString(this.guid)
    encoder.writeAny(this.opts)
  }

  /**
   * @return {9}
   */
  getRef () {
    return 9
  }
}

/**
 * @param {Doc} ydoc
 */
export const createContentDocFromDoc = ydoc => {
  /**
   * @type {any}
   */
  const opts = {}
  if (!ydoc.gc) {
    opts.gc = false
  }
  if (ydoc.autoLoad) {
    opts.autoLoad = true
  }
  if (ydoc.meta !== null) {
    opts.meta = ydoc.meta
  }
  const c = new ContentDoc(ydoc.guid, opts)
  c.doc = ydoc
  return c
}

/**
 * @private
 */
export class ContentEmbed {
  /**
   * @param {Object} embed
   */
  constructor (embed) {
    this.embed = embed
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.embed]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentEmbed}
   */
  copy () {
    return new ContentEmbed(this.embed)
  }

  /**
   * @param {number} _offset
   * @return {ContentEmbed}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentEmbed} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeJSON(this.embed)
  }

  /**
   * @return {5}
   */
  getRef () {
    return 5
  }
}

/**
 * @private
 */
export class ContentFormat {
  /**
   * @param {string} key
   * @param {Object} value
   */
  constructor (key, value) {
    this.key = key
    this.value = value
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return []
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return false
  }

  /**
   * @return {ContentFormat}
   */
  copy () {
    return Object.isFrozen(this) ? this : new ContentFormat(this.key, this.value)
  }

  /**
   * @param {number} _offset
   * @return {ContentFormat}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentFormat} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    const p = /** @type {import('../ynode.js').YNode<any>} */ (item.parent)
    p._flags |= this.value === undefined ? 80 : 16
    transaction._hasFormatChange = true
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    transaction._hasFormatChange = true
    transaction._hasFormatDelete = true
  }

  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    encoder.writeKey(this.key)
    encoder.writeJSON(this.value)
  }

  /**
   * @return {6}
   */
  getRef () {
    return 6
  }
}

const maxContentFormatCacheSize = 512
const maxContentFormatStrLen = 64
const maxContentFormatObjCacheSize = 256
const maxContentFormatObjKeys = 4
const maxContentFormatObjValStrLen = 128

/**
 * Bounded 2-level flyweight cache for primitive `(key, value)` `ContentFormat` instances.
 *
 * @type {Map<string, Map<any, ContentFormat>>}
 */
const _contentFormatCache = new Map()
let _contentFormatCacheSize = 0

/**
 * Separate bounded 2-level flyweight cache for small flat plain-object `(key, value)`
 * `ContentFormat` instances (e.g. ProseMirror `{ em: {} }` or link `{ href, target }` marks).
 * Uses a bijective insertion-order canonical signature so V1/V2 wire property order is
 * preserved bit-for-bit, and deep-clones + freezes values so caller mutations never corrupt
 * shared entries.
 *
 * @type {Map<string, Map<string, ContentFormat>>}
 */
const _contentFormatObjCache = new Map()
let _contentFormatObjCacheSize = 0

/**
 * Copy a short string into a fresh flat string so global flyweight entries never pin a
 * multi-MB V8 SlicedString parent (e.g. from `UpdateDecoderV2.stringDecoder`).
 * Called at most once per unique cached entry.
 *
 * @param {string} s
 * @return {string}
 */
const copyShortString = s => {
  const len = s.length
  if (len === 0) return ''
  /** @type {Array<number>} */
  const codes = new Array(len)
  for (let i = 0; i < len; i++) {
    codes[i] = s.charCodeAt(i)
  }
  return String.fromCharCode.apply(null, codes)
}

/**
 * Return a frozen flyweight `ContentFormat` for bounded primitive or small flat plain-object
 * `(key, value)` pairs, or a fresh `new ContentFormat(key, value)` for uncacheable values or
 * once the respective cache cap (`512` primitives / `256` flat plain objects) is reached.
 *
 * @param {string} key
 * @param {any} value
 * @return {ContentFormat}
 */
export const createContentFormat = (key, value) => {
  if (typeof key === 'string' && key.length <= maxContentFormatStrLen) {
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) ||
      (typeof value === 'string' && value.length <= maxContentFormatStrLen)
    ) {
      let byVal = _contentFormatCache.get(key)
      if (byVal !== undefined) {
        const cached = byVal.get(value)
        if (cached !== undefined) {
          return cached
        }
        if (_contentFormatCacheSize < maxContentFormatCacheSize) {
          const ownedKey = copyShortString(key)
          const ownedVal = typeof value === 'string' ? copyShortString(value) : value
          const cf = new ContentFormat(ownedKey, ownedVal)
          Object.freeze(cf)
          byVal.set(ownedVal, cf)
          _contentFormatCacheSize++
          return cf
        }
        return new ContentFormat(key, value)
      }
      if (_contentFormatCacheSize < maxContentFormatCacheSize) {
        const ownedKey = copyShortString(key)
        const ownedVal = typeof value === 'string' ? copyShortString(value) : value
        const cf = new ContentFormat(ownedKey, ownedVal)
        Object.freeze(cf)
        byVal = new Map()
        byVal.set(ownedVal, cf)
        _contentFormatCache.set(ownedKey, byVal)
        _contentFormatCacheSize++
        return cf
      }
      return new ContentFormat(key, value)
    }
    if (
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.getOwnPropertySymbols(value).length === 0
    ) {
      const names = Object.getOwnPropertyNames(value)
      const nLen = names.length
      if (nLen <= maxContentFormatObjKeys) {
        let sig = ''
        let ok = true
        /** @type {any} */
        let v0
        /** @type {any} */
        let v1
        /** @type {any} */
        let v2
        /** @type {any} */
        let v3
        for (let i = 0; i < nLen; i++) {
          const k = names[i]
          if (k === '__proto__' || k.length > maxContentFormatStrLen) {
            ok = false
            break
          }
          const desc = Object.getOwnPropertyDescriptor(value, k)
          if (desc === undefined || !desc.enumerable || !('value' in desc)) {
            ok = false
            break
          }
          const v = desc.value
          if (!Object.is(value[k], v)) {
            ok = false
            break
          }
          if (v === null) {
            sig += `${k.length}:${k}u`
          } else if (typeof v === 'boolean') {
            sig += `${k.length}:${k}${v ? 't' : 'f'}`
          } else if (typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)) {
            sig += `${k.length}:${k}n${v};`
          } else if (typeof v === 'string' && v.length <= maxContentFormatObjValStrLen) {
            sig += `${k.length}:${k}s${v.length}:${v}`
          } else {
            ok = false
            break
          }
          if (i === 0) {
            v0 = v
          } else if (i === 1) {
            v1 = v
          } else if (i === 2) {
            v2 = v
          } else {
            v3 = v
          }
        }
        if (ok && typeof value.toJSON !== 'function') {
          let bySig = _contentFormatObjCache.get(key)
          if (bySig !== undefined) {
            const cached = bySig.get(sig)
            if (cached !== undefined) {
              return cached
            }
          }
          if (_contentFormatObjCacheSize < maxContentFormatObjCacheSize) {
            /** @type {Object<string, any>} */
            const cloned = {}
            let ownedSig = ''
            for (let i = 0; i < nLen; i++) {
              const k = names[i]
              const ownedK = copyShortString(k)
              const v = i === 0 ? v0 : (i === 1 ? v1 : (i === 2 ? v2 : v3))
              if (v === null) {
                cloned[ownedK] = null
                ownedSig += `${ownedK.length}:${ownedK}u`
              } else if (typeof v === 'boolean') {
                cloned[ownedK] = v
                ownedSig += `${ownedK.length}:${ownedK}${v ? 't' : 'f'}`
              } else if (typeof v === 'number') {
                cloned[ownedK] = v
                ownedSig += `${ownedK.length}:${ownedK}n${v};`
              } else {
                const ownedV = copyShortString(v)
                cloned[ownedK] = ownedV
                ownedSig += `${ownedK.length}:${ownedK}s${ownedV.length}:${ownedV}`
              }
            }
            Object.freeze(cloned)
            const ownedKey = copyShortString(key)
            const cf = new ContentFormat(ownedKey, cloned)
            Object.freeze(cf)
            if (bySig === undefined) {
              bySig = new Map()
              _contentFormatObjCache.set(ownedKey, bySig)
            }
            bySig.set(ownedSig, cf)
            _contentFormatObjCacheSize++
            return cf
          }
        }
      }
    }
  }
  return new ContentFormat(key, value)
}

/**
 * @private
 */
export class ContentJSON {
  /**
   * @param {Array<any>} arr
   */
  constructor (arr) {
    /**
     * @type {Array<any>}
     */
    this.arr = arr
    /**
     * Copy-on-Write guard: true while `this.arr` may be aliased externally (caller input,
     * `getContent()`, or `copy()`).
     * @type {boolean}
     */
    this._shared = true
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.arr.length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    this._shared = true
    return this.arr
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentJSON}
   */
  copy () {
    this._shared = true
    return new ContentJSON(this.arr)
  }

  /**
   * @param {number} offset
   * @return {ContentJSON}
   */
  splice (offset) {
    const right = new ContentJSON(this.arr.slice(offset))
    right._shared = false
    this.arr = this.arr.slice(0, offset)
    this._shared = false
    return right
  }

  /**
   * @param {ContentJSON} right
   * @return {boolean}
   */
  mergeWith (right) {
    const larr = this.arr
    const rarr = right.arr
    const rlen = rarr.length
    if (this._shared) {
      const llen = larr.length
      const merged = new Array(llen + rlen)
      for (let i = 0; i < llen; i++) {
        merged[i] = larr[i]
      }
      for (let i = 0; i < rlen; i++) {
        merged[llen + i] = rarr[i]
      }
      this.arr = merged
      this._shared = false
    } else {
      for (let i = 0; i < rlen; i++) {
        larr.push(rarr[i])
      }
    }
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    const end = this.arr.length - offsetEnd
    encoder.writeLen(end - offset)
    for (let i = offset; i < end; i++) {
      const c = this.arr[i]
      encoder.writeString(c === undefined ? 'undefined' : JSON.stringify(c))
    }
  }

  /**
   * @return {2}
   */
  getRef () {
    return 2
  }
}

/**
 * @private
 */
export class ContentString {
  /**
   * @param {string} str
   */
  constructor (str) {
    /**
     * @type {string}
     */
    this.str = str
  }

  /**
   * @return {number}
   */
  getLength () {
    return this.str.length
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return this.str.split('')
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentString}
   */
  copy () {
    return new ContentString(this.str)
  }

  /**
   * @param {number} offset
   * @return {ContentString}
   */
  splice (offset) {
    const right = new ContentString(this.str.slice(offset))
    this.str = this.str.slice(0, offset)

    // Prevent encoding invalid documents because of splitting of surrogate pairs: https://github.com/yjs/yjs/issues/248
    const firstCharCode = this.str.charCodeAt(offset - 1)
    if (firstCharCode >= 0xD800 && firstCharCode <= 0xDBFF) {
      // Last character of the left split is the start of a surrogate utf16/ucs2 pair.
      // We don't support splitting of surrogate pairs because this may lead to invalid documents.
      // Replace the invalid character with a unicode replacement character (U+FFFD)
      this.str = this.str.slice(0, offset - 1) + '\uFFFD'
      // Only replace right's leading char when it is actually a matching low surrogate
      const secondCharCode = right.str.charCodeAt(0)
      if (secondCharCode >= 0xDC00 && secondCharCode <= 0xDFFF) {
        right.str = '\uFFFD' + right.str.slice(1)
      }
    }
    return right
  }

  /**
   * @param {ContentString} right
   * @return {boolean}
   */
  mergeWith (right) {
    this.str += right.str
    return true
  }

  /**
   * @param {Transaction} _transaction
   * @param {Item} _item
   */
  integrate (_transaction, _item) {}
  /**
   * @param {Transaction} _transaction
   */
  delete (_transaction) {}
  /**
   * @param {Transaction} _tr
   */
  gc (_tr) {}
  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeString((offset === 0 && offsetEnd === 0) ? this.str : sliceStringSafe(this.str, offset, offsetEnd))
  }

  /**
   * @return {4}
   */
  getRef () {
    return 4
  }
}

export const YArrayRefID = 0
export const YMapRefID = 1
export const YTextRefID = 2
export const YXmlElementRefID = 3
export const YXmlFragmentRefID = 4
export const YXmlHookRefID = 5
export const YXmlTextRefID = 6

/**
 * Module-level reusable stacks for iterative subtree traversal in `hasProtectedDescendant`,
 * `ContentType#delete`, and `ContentType#gc`. Every caller saves `base = stack.length`, nulls
 * slots on pop and in `finally`, and restores `stack.length = base` so traversals are 100%
 * re-entrancy-safe, exception-safe, and never pin any `YNode` after returning.
 *
 * @type {Array<import('../ynode.js').YNode | null>}
 */
const _gcCheckStack = []
/** @type {Array<import('../ynode.js').YNode | null>} */
const _deleteStack = []
/** @type {Array<import('../ynode.js').YNode | null>} */
const _gcStack = []

/**
 * Mark `type` and its ancestors up to `rootType` as protected so sibling/nested
 * `Item.gc` checks in the same pass run in O(1) instead of O(depth^2).
 *
 * @param {import('../ynode.js').YNode} type
 * @param {import('../ynode.js').YNode} rootType
 * @param {Set<import('../ynode.js').YNode>|null} protectedTypes
 */
const markProtectedAncestors = (type, rootType, protectedTypes) => {
  if (protectedTypes === null) {
    return
  }
  /** @type {import('../ynode.js').YNode} */
  let cur = type
  while (true) {
    if (protectedTypes.has(cur)) {
      break
    }
    protectedTypes.add(cur)
    if (cur === rootType || cur._item === null || cur._item.parent === null) {
      break
    }
    cur = /** @type {import('../ynode.js').YNode} */ (cur._item.parent)
  }
}

/**
 * Inspect a single descendant item inside `hasProtectedDescendant`, returning `true` when
 * protected and pushing any descended child `YNode` onto `_gcCheckStack`.
 *
 * @param {Transaction} tr
 * @param {Item} item
 * @param {import('../ynode.js').YNode} type
 * @param {import('../ynode.js').YNode} rootType
 * @param {function(Item):boolean} gcFilter
 * @param {Set<import('../ynode.js').YNode>|null} protectedTypes
 * @param {boolean} isDefaultFilter
 * @return {boolean}
 */
const inspectDescendantForGc = (tr, item, type, rootType, gcFilter, protectedTypes, isDefaultFilter) => {
  const c = item._content
  const isStr = typeof c === 'string'
  const isContentType = !isStr && c.constructor === ContentType
  if (isContentType) {
    const childType = /** @type {ContentType} */ (c).type
    if (protectedTypes !== null && protectedTypes.has(childType)) {
      markProtectedAncestors(type, rootType, protectedTypes)
      return true
    }
  }
  let itemProtected = false
  let descendRedoneType = false
  const info = item.info
  if ((info & binary.BIT1) !== 0) { // item.keep
    itemProtected = true
  } else if ((info & binary.BIT5) !== 0) { // item.redone !== null
    if ((info & binary.BIT3) !== 0 && (isStr || c.constructor !== ContentDeleted) && (isDefaultFilter || gcFilter(item))) {
      if (isContentType) {
        descendRedoneType = true
      } else {
        if (!isStr) c.gc(tr)
        if ((info & binary.BIT4) !== 0) {
          clearParentSearchMarkers(type)
        }
        item._content = createContentDeleted(item.length)
        item.info &= ~(binary.BIT2 | binary.BIT6 | binary.BIT9)
      }
    }
    itemProtected = true
  } else if (!isDefaultFilter && (isStr || c.constructor !== ContentDeleted) && !gcFilter(item)) {
    itemProtected = true
  }
  if (itemProtected) {
    markProtectedAncestors(type, rootType, protectedTypes)
  }
  if (isContentType && (!itemProtected || descendRedoneType)) {
    _gcCheckStack.push(/** @type {ContentType} */ (c).type)
  }
  return itemProtected
}

/**
 * Determine whether any descendant of `rootType` is protected from GC (kept, `redone`, or
 * uncollected content rejected by `gcFilter`). When a non-kept, `gcFilter`-approved `redone`
 * leaf item is retained solely for its `redone` pointer, its payload is downgraded to
 * `ContentDeleted` so deleted data is not leaked in memory.
 *
 * @param {Transaction} tr
 * @param {import('../ynode.js').YNode} rootType
 * @param {function(Item):boolean} gcFilter
 * @param {Set<import('../ynode.js').YNode>|null} [protectedTypes]
 * @param {boolean} [isDefaultFilter]
 * @return {boolean}
 */
const hasProtectedDescendant = (tr, rootType, gcFilter, protectedTypes = null, isDefaultFilter = gcFilter === defaultGcFilter) => {
  if (protectedTypes !== null && protectedTypes.has(rootType)) {
    return true
  }
  let hasProtected = false
  const base = _gcCheckStack.length
  _gcCheckStack.push(rootType)
  try {
    while (_gcCheckStack.length > base) {
      const top = _gcCheckStack.length - 1
      const type = /** @type {import('../ynode.js').YNode} */ (_gcCheckStack[top])
      _gcCheckStack[top] = null
      _gcCheckStack.length = top
      let item = type._start
      while (item !== null) {
        if (inspectDescendantForGc(tr, item, type, rootType, gcFilter, protectedTypes, isDefaultFilter)) {
          hasProtected = true
        }
        item = item.right
      }
      const tMap = type._map
      if (tMap !== EMPTY_YMAP) {
        if (tMap.constructor === SmallYMap && /** @type {SmallYMap} */ (tMap)._k0 !== SMALL_MAP_OVERFLOW) {
          const sm = /** @type {SmallYMap} */ (tMap)
          let si = 0
          for (;;) {
            /** @type {Item | null} */
            let mItem
            if (si === 0) {
              if (sm._k0 === SMALL_MAP_EMPTY) break
              mItem = sm._v0
            } else if (si === 1) {
              if (sm._k1 === SMALL_MAP_EMPTY) break
              mItem = sm._v1
            } else if (si === 2) {
              if (sm._k2 === SMALL_MAP_EMPTY) break
              mItem = sm._v2
            } else if (si === 3) {
              if (sm._k3 === SMALL_MAP_EMPTY) break
              mItem = sm._v3
            } else {
              break
            }
            si++
            while (mItem !== null) {
              if (inspectDescendantForGc(tr, mItem, type, rootType, gcFilter, protectedTypes, isDefaultFilter)) {
                hasProtected = true
              }
              mItem = mItem.left
            }
          }
        } else if (tMap.size > 0) {
          for (const mapHead of tMap.values()) {
            /** @type {Item | null} */
            let mItem = mapHead
            while (mItem !== null) {
              if (inspectDescendantForGc(tr, mItem, type, rootType, gcFilter, protectedTypes, isDefaultFilter)) {
                hasProtected = true
              }
              mItem = mItem.left
            }
          }
        }
      }
    }
  } finally {
    for (let k = base; k < _gcCheckStack.length; k++) {
      _gcCheckStack[k] = null
    }
    _gcCheckStack.length = base
  }
  return hasProtected
}

/**
 * @private
 */
export class ContentType {
  /**
   * @param {import('../ynode.js').YNode} type
   */
  constructor (type) {
    /**
     * @type {import('../ynode.js').YNode}
     */
    this.type = type
  }

  /**
   * @return {number}
   */
  getLength () {
    return 1
  }

  /**
   * @return {Array<any>}
   */
  getContent () {
    return [this.type]
  }

  /**
   * @return {boolean}
   */
  isCountable () {
    return true
  }

  /**
   * @return {ContentType}
   */
  copy () {
    return new ContentType(this.type._copy())
  }

  /**
   * @param {number} _offset
   * @return {ContentType}
   */
  splice (_offset) {
    throw error.methodUnimplemented()
  }

  /**
   * @param {ContentType} _right
   * @return {boolean}
   */
  mergeWith (_right) {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {Item} item
   */
  integrate (transaction, item) {
    if (!transaction._skipChanged) {
      if (transaction._insertedTypes === null) {
        transaction._insertedTypes = new Set()
      }
      transaction._insertedTypes.add(this.type)
    }
    this.type._integrate(transaction.doc, item)
  }

  /**
   * @param {Transaction} transaction
   */
  delete (transaction) {
    const base = _deleteStack.length
    _deleteStack.push(this.type)
    const ds = transaction.deleteSet
    const dsClients = ds.clients
    const batchActive = transaction.doc.store._batchActive
    let lastDsClient = -1
    /** @type {import('../utils/ids.js').IdRanges | null} */
    let lastDsRanges = null
    /** @type {Array<AbstractStruct> | null} */
    let mergeStructs = transaction._mergeStructsArr
    try {
      while (_deleteStack.length > base) {
        const top = _deleteStack.length - 1
        const type = /** @type {import('../ynode.js').YNode} */ (_deleteStack[top])
        _deleteStack[top] = null
        _deleteStack.length = top
        clearParentSearchMarkers(type)
        let addedListChanged = false
        let item = type._start
        while (item !== null) {
          if ((item.info & binary.BIT3) === 0) {
            if ((item.info & binary.BIT2) !== 0) {
              type._length -= item.length
            }
            item.markDeleted()
            const client = item._client
            if (client === lastDsClient && lastDsRanges !== null) {
              lastDsRanges.add(item._clock, item.length)
            } else {
              ds.add(client, item._clock, item.length)
              lastDsClient = client
              lastDsRanges = dsClients.get(client) ?? null
            }
            if (!addedListChanged) {
              addedListChanged = true
              addChangedTypeToTransaction(transaction, type, null)
            }
            const c = item._content
            if (typeof c !== 'string') {
              if (c.constructor === ContentType) {
                _deleteStack.push(/** @type {ContentType} */ (c).type)
              } else {
                c.delete(transaction)
              }
            }
          } else if (batchActive || !transaction._hasInsert(item._client, item._clock)) {
            // This will be gc'd later and we want to merge it if possible.
            // It is not in transaction.ds, so record it in transaction._mergeStructs.
            if (mergeStructs === null) {
              mergeStructs = transaction._mergeStructs
            }
            mergeStructs.push(item)
          }
          item = item.right
        }
        const tMap = type._map
        if (tMap !== EMPTY_YMAP) {
          const isSmall = tMap.constructor === SmallYMap && /** @type {SmallYMap} */ (tMap)._k0 !== SMALL_MAP_OVERFLOW
          /** @type {MapIterator<Item> | null} */
          let mapIter = null
          let si = 0
          for (;;) {
            /** @type {Item} */
            let head
            /** @type {string | null} */
            let headKey = null
            if (isSmall) {
              if (si >= 4) break
              const sm = /** @type {SmallYMap} */ (tMap)
              const sk = si === 0 ? sm._k0 : si === 1 ? sm._k1 : si === 2 ? sm._k2 : sm._k3
              if (sk === SMALL_MAP_EMPTY) break
              headKey = typeof sk === 'string' ? sk : null
              head = si === 0 ? sm._v0 : si === 1 ? sm._v1 : si === 2 ? sm._v2 : sm._v3
              si++
            } else {
              if (mapIter === null) {
                if (tMap.size === 0) break
                mapIter = tMap.values()
              }
              const step = mapIter.next()
              if (step.done) break
              head = step.value
            }
            if ((head.info & binary.BIT3) === 0) {
              const itemParentSub = (head.info & binary.BIT10) !== 0
                ? (headKey !== null ? headKey : (_parentSubMap.get(head) ?? null))
                : null
              head.markDeleted()
              const client = head._client
              if (client === lastDsClient && lastDsRanges !== null) {
                lastDsRanges.add(head._clock, head.length)
              } else {
                ds.add(client, head._clock, head.length)
                lastDsClient = client
                lastDsRanges = dsClients.get(client) ?? null
              }
              addChangedTypeToTransaction(transaction, type, itemParentSub)
              const c = head._content
              if (typeof c !== 'string') {
                if (c.constructor === ContentType) {
                  _deleteStack.push(/** @type {ContentType} */ (c).type)
                } else {
                  c.delete(transaction)
                }
              }
            } else if (batchActive || !transaction._hasInsert(head._client, head._clock)) {
              if (mergeStructs === null) {
                mergeStructs = transaction._mergeStructs
              }
              mergeStructs.push(head)
            }
            let mItem = head.left
            while (mItem !== null) {
              if ((mItem.info & binary.BIT3) === 0) {
                const itemParentSub = (mItem.info & binary.BIT10) !== 0
                  ? (headKey !== null ? headKey : (_parentSubMap.get(mItem) ?? null))
                  : null
                mItem.markDeleted()
                const client = mItem._client
                if (client === lastDsClient && lastDsRanges !== null) {
                  lastDsRanges.add(mItem._clock, mItem.length)
                } else {
                  ds.add(client, mItem._clock, mItem.length)
                  lastDsClient = client
                  lastDsRanges = dsClients.get(client) ?? null
                }
                addChangedTypeToTransaction(transaction, type, itemParentSub)
                const c = mItem._content
                if (typeof c !== 'string') {
                  if (c.constructor === ContentType) {
                    _deleteStack.push(/** @type {ContentType} */ (c).type)
                  } else {
                    c.delete(transaction)
                  }
                }
              }
              mItem = mItem.left
            }
          }
        }
      }
    } finally {
      for (let k = base; k < _deleteStack.length; k++) {
        _deleteStack[k] = null
      }
      _deleteStack.length = base
    }
  }

  /**
   * @param {Transaction} tr
   * @param {boolean} [deferGc=false] When `true` (inside `tryGcDeleteSet`), marks dead subtree
   *   items with `BIT11` (`GC_PENDING`) and records per-client `[min, maxEnd)` spans on
   *   `tr._gcMergeRanges` so the upcoming `mergeStructsFrom` sweep materializes and coalesces
   *   entire contiguous runs into a single `GC` struct with zero binary searches and zero
   *   throwaway per-item `GC` allocations.
   */
  gc (tr, deferGc = false) {
    const base = _gcStack.length
    _gcStack.push(this.type)
    let lastClient = -1
    let lastMinClock = 0
    let lastMaxEnd = 0
    if (deferGc) {
      try {
        while (_gcStack.length > base) {
          const top = _gcStack.length - 1
          const type = /** @type {import('../ynode.js').YNode} */ (_gcStack[top])
          _gcStack[top] = null
          _gcStack.length = top
          let item = type._start
          while (item !== null) {
            if ((item.info & binary.BIT3) === 0) {
              throw error.unexpectedCase()
            }
            const c = item._content
            if (typeof c !== 'string') {
              if (c.constructor === ContentType) {
                _gcStack.push(/** @type {ContentType} */ (c).type)
              } else {
                c.gc(tr)
              }
            }
            item.info |= binary.BIT11
            const client = item._client
            const clock = item._clock
            const endClock = clock + item.length
            if (client === lastClient) {
              if (clock < lastMinClock) lastMinClock = clock
              if (endClock > lastMaxEnd) lastMaxEnd = endClock
            } else {
              if (lastClient !== -1) {
                recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
              }
              lastClient = client
              lastMinClock = clock
              lastMaxEnd = endClock
            }
            item = item.right
          }
          type._start = null
          clearParentSearchMarkers(type)
          const tMap = type._map
          if (tMap !== EMPTY_YMAP) {
            const isSmall = tMap.constructor === SmallYMap && /** @type {SmallYMap} */ (tMap)._k0 !== SMALL_MAP_OVERFLOW
            /** @type {MapIterator<Item> | null} */
            let mapIter = null
            let si = 0
            for (;;) {
              /** @type {Item | null} */
              let mItem
              if (isSmall) {
                if (si >= 4) break
                const sm = /** @type {SmallYMap} */ (tMap)
                const sk = si === 0 ? sm._k0 : si === 1 ? sm._k1 : si === 2 ? sm._k2 : sm._k3
                if (sk === SMALL_MAP_EMPTY) break
                mItem = si === 0 ? sm._v0 : si === 1 ? sm._v1 : si === 2 ? sm._v2 : sm._v3
                si++
              } else {
                if (mapIter === null) {
                  if (tMap.size === 0) break
                  mapIter = tMap.values()
                }
                const step = mapIter.next()
                if (step.done) break
                mItem = step.value
              }
              while (mItem !== null) {
                if ((mItem.info & binary.BIT3) === 0) {
                  throw error.unexpectedCase()
                }
                const c = mItem._content
                if (typeof c !== 'string') {
                  if (c.constructor === ContentType) {
                    _gcStack.push(/** @type {ContentType} */ (c).type)
                  } else {
                    c.gc(tr)
                  }
                }
                mItem.info |= binary.BIT11
                const client = mItem._client
                const clock = mItem._clock
                const endClock = clock + mItem.length
                if (client === lastClient) {
                  if (clock < lastMinClock) lastMinClock = clock
                  if (endClock > lastMaxEnd) lastMaxEnd = endClock
                } else {
                  if (lastClient !== -1) {
                    recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
                  }
                  lastClient = client
                  lastMinClock = clock
                  lastMaxEnd = endClock
                }
                mItem = mItem.left
              }
            }
            type._map = EMPTY_YMAP
          }
        }
      } finally {
        if (lastClient !== -1) {
          recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
        }
        for (let k = base; k < _gcStack.length; k++) {
          _gcStack[k] = null
        }
        _gcStack.length = base
      }
      return
    }
    const clients = tr.doc.store.clients
    /** @type {Array<GC | Item> | null} */
    let lastStructs = null
    let lastIdx = 0
    try {
      while (_gcStack.length > base) {
        const top = _gcStack.length - 1
        const type = /** @type {import('../ynode.js').YNode} */ (_gcStack[top])
        _gcStack[top] = null
        _gcStack.length = top
        let item = type._start
        while (item !== null) {
          if ((item.info & binary.BIT3) === 0) {
            throw error.unexpectedCase()
          }
          const c = item._content
          if (typeof c !== 'string') {
            if (c.constructor === ContentType) {
              _gcStack.push(/** @type {ContentType} */ (c).type)
            } else {
              c.gc(tr)
            }
          }
          const client = item._client
          const clock = item._clock
          const len = item.length
          const endClock = clock + len
          /** @type {Array<GC | Item>} */
          let structs
          let idx
          if (client === lastClient && lastStructs !== null) {
            structs = lastStructs
            const li = lastIdx < structs.length ? lastIdx : structs.length - 1
            if (li + 1 < structs.length && structs[li + 1] === item) {
              idx = li + 1
            } else if (li > 0 && structs[li - 1] === item) {
              idx = li - 1
            } else if (clock >= structs[li]._clock) {
              idx = findIndexSSFrom(structs, clock, li)
            } else {
              idx = findIndexSSBackward(structs, clock, li)
            }
            lastIdx = idx
            if (clock < lastMinClock) lastMinClock = clock
            if (endClock > lastMaxEnd) lastMaxEnd = endClock
          } else {
            if (lastClient !== -1) {
              recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
            }
            structs = /** @type {Array<GC | Item>} */ (clients.get(client))
            idx = findIndexSS(structs, clock)
            lastClient = client
            lastStructs = structs
            lastIdx = idx
            lastMinClock = clock
            lastMaxEnd = endClock
          }
          structs[idx] = createGCRaw(client, clock, len)
          item = item.right
        }
        type._start = null
        clearParentSearchMarkers(type)
        const tMap = type._map
        if (tMap !== EMPTY_YMAP) {
          const isSmall = tMap.constructor === SmallYMap && /** @type {SmallYMap} */ (tMap)._k0 !== SMALL_MAP_OVERFLOW
          /** @type {MapIterator<Item> | null} */
          let mapIter = null
          let si = 0
          for (;;) {
            /** @type {Item | null} */
            let mItem
            if (isSmall) {
              if (si >= 4) break
              const sm = /** @type {SmallYMap} */ (tMap)
              const sk = si === 0 ? sm._k0 : si === 1 ? sm._k1 : si === 2 ? sm._k2 : sm._k3
              if (sk === SMALL_MAP_EMPTY) break
              mItem = si === 0 ? sm._v0 : si === 1 ? sm._v1 : si === 2 ? sm._v2 : sm._v3
              si++
            } else {
              if (mapIter === null) {
                if (tMap.size === 0) break
                mapIter = tMap.values()
              }
              const step = mapIter.next()
              if (step.done) break
              mItem = step.value
            }
            while (mItem !== null) {
              if ((mItem.info & binary.BIT3) === 0) {
                throw error.unexpectedCase()
              }
              const c = mItem._content
              if (typeof c !== 'string') {
                if (c.constructor === ContentType) {
                  _gcStack.push(/** @type {ContentType} */ (c).type)
                } else {
                  c.gc(tr)
                }
              }
              const client = mItem._client
              const clock = mItem._clock
              const len = mItem.length
              const endClock = clock + len
              /** @type {Array<GC | Item>} */
              let structs
              let idx
              if (client === lastClient && lastStructs !== null) {
                structs = lastStructs
                const li = lastIdx < structs.length ? lastIdx : structs.length - 1
                if (li + 1 < structs.length && structs[li + 1] === mItem) {
                  idx = li + 1
                } else if (li > 0 && structs[li - 1] === mItem) {
                  idx = li - 1
                } else if (clock >= structs[li]._clock) {
                  idx = findIndexSSFrom(structs, clock, li)
                } else {
                  idx = findIndexSSBackward(structs, clock, li)
                }
                lastIdx = idx
                if (clock < lastMinClock) lastMinClock = clock
                if (endClock > lastMaxEnd) lastMaxEnd = endClock
              } else {
                if (lastClient !== -1) {
                  recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
                }
                structs = /** @type {Array<GC | Item>} */ (clients.get(client))
                idx = findIndexSS(structs, clock)
                lastClient = client
                lastStructs = structs
                lastIdx = idx
                lastMinClock = clock
                lastMaxEnd = endClock
              }
              structs[idx] = createGCRaw(client, clock, len)
              mItem = mItem.left
            }
          }
          type._map = EMPTY_YMAP
        }
      }
    } finally {
      if (lastClient !== -1) {
        recordGcMergeRange(tr, lastClient, lastMinClock, lastMaxEnd)
      }
      for (let k = base; k < _gcStack.length; k++) {
        _gcStack[k] = null
      }
      _gcStack.length = base
    }
  }

  /**
   * @param {UpdateEncoderV1 | UpdateEncoderV2} encoder
   * @param {number} _offset
   * @param {number} _offsetEnd
   */
  write (encoder, _offset, _offsetEnd) {
    this.type._write(encoder)
  }

  /**
   * @return {7}
   */
  getRef () {
    return 7
  }
}

/**
 * Warm V8's initial hidden class for `Item` so inline id/origin/rightOrigin slots
 * settle on `Tagged` representation (zero extra bytes for Smi, zero per-Item
 * mutable `HeapNumber` allocations when `uint53` client IDs or high clocks occur)
 * and `_content` accepts both `AbstractContent` and inlined `string` without map transitions.
 */
const _warmItemMap = () => {
  const dummyContent = createContentDeleted(1)
  /** @type {any} */
  const tag = null
  /** @type {Item | null} */
  let w = null
  /** @type {OriginPair | null} */
  let p = null
  for (let i = 0; i < 8; i++) {
    w = new Item(_rawStructId, null, null, null, null, null, null, dummyContent)
    p = new OriginPair(tag, tag, tag, tag)
    if (i === 0) {
      w._client = tag
      w._clock = tag
      w._content = ''
      w._origins = 0
      w._origins = _rawStructId
      w._origins = p
      p.oc = 0
      p.ok = 0
      p.rc = 0
      p.rk = 0
    }
  }
  return p !== null ? w : null
}
_warmItemMap()
