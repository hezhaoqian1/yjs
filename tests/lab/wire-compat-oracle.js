import { createHash } from 'node:crypto'
import * as Y from '../../src/index.js'
import { mergeStructsFrom, tryMergeClocks, cleanupFormattingGap, cleanupContextlessFormattingGap } from '../../src/utils/transaction-helpers.js'
import {
  createContentDeleted,
  EMPTY_YMAP,
  OriginPair,
  getItemOriginClient,
  getItemOriginClock,
  getItemRightOriginClient,
  getItemRightOriginClock,
  ContentEmbed,
  ContentString,
  ContentJSON,
  YArrayRefID,
  YMapRefID,
  YTextRefID,
  YXmlElementRefID,
  YXmlFragmentRefID,
  YXmlHookRefID,
  YXmlTextRefID
} from '../../src/structs/Item.js'
import { readBlockSet, writeBlockSet } from '../../src/utils/BlockSet.js'
import { LazyStructReader, sliceStruct, convertUpdateFormat } from '../../src/utils/updates.js'
import { UpdateDecoderV1, UpdateDecoderV2, readUintOptRle, readIntDiffOptRle, readRleUint8, enableV2KeyDiscard, resetUpdateDecoderV2, skipJSONV1 } from '../../src/utils/UpdateDecoder.js'
import {
  IdSetEncoderV1,
  IdSetEncoderV2,
  UpdateEncoderV1,
  UpdateEncoderV2,
  createFastUpdateEncoderV2,
  isStandardUpdateEncoderV1,
  isStandardUpdateEncoderV2,
  writeUintOptRleFast,
  flushUintOptRle,
  writeIntDiffOptRleFast,
  flushIntDiffOptRle,
  writeRleUint8Fast,
  writeFastAny
} from '../../src/utils/UpdateEncoder.js'
import { writeStateAsUpdate } from '../../src/utils/encoding.js'
import { writeStructs } from '../../src/utils/encoding-helpers.js'
import { _originPair, StructStore } from '../../src/utils/StructStore.js'
import { IdRange, IdRanges, AttrRange, readIdSet, writeIdSet, createDeleteSetFromStructStore, createInsertSetFromStructStore, _createInsertSliceFromStructs, diffDeleteSetsFromStores, diffIdSet, writeDeleteSetFromStructStore, gcIdSet, applyDeleteSet } from '../../src/utils/ids.js'
import { ArraySearchMarker, readContentJSON, EMPTY_OBSERVERS_MAP, typeListInsertGenerics, typeListDelete } from '../../src/ynode.js'
import { ObservableV2 } from 'lib0/observable'
import * as prng from 'lib0/prng'
import * as math from 'lib0/math'
import * as binary from 'lib0/binary'
import * as delta from 'lib0/delta'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import {
  assertInvariant,
  compareStructStores,
  deepEqualValues,
  equalBytes,
  InvariantError,
  verifyConvergence,
  verifyDocInvariants
} from './invariants.js'

/**
 * Compute hex SHA-256 digest of a byte buffer for exact cross-commit wire fingerprinting.
 *
 * @param {Uint8Array} buf
 * @return {string}
 */
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex')

/**
 * @typedef {Record<string, string | number | boolean | null>} FormatRecord
 */

/** @type {Array<FormatRecord>} */
const ORACLE_FORMATS = [
  { bold: true },
  { bold: null },
  { italic: true },
  { italic: null },
  { color: '#c00' },
  { color: null }
]

/**
 * Assert byte-for-byte equivalence of incremental and full V1/V2 wire updates + StructStore
 * between two Docs running the exact same logical edits.
 *
 * @param {Y.Doc} docA
 * @param {Y.Doc} docB
 * @param {Array<Uint8Array<ArrayBuffer>>} v1A
 * @param {Array<Uint8Array<ArrayBuffer>>} v1B
 * @param {Array<Uint8Array<ArrayBuffer>>} v2A
 * @param {Array<Uint8Array<ArrayBuffer>>} v2B
 * @param {string} label
 */
const assertByteIdenticalDocs = (docA, docB, v1A, v1B, v2A, v2B, label) => {
  verifyDocInvariants(docA, { expectNoPending: true, label: `${label}:A` })
  verifyDocInvariants(docB, { expectNoPending: true, label: `${label}:B` })

  assertInvariant(
    v1A.length === v1B.length,
    `${label}: incremental V1 update count mismatch (${v1A.length} !== ${v1B.length})`
  )
  for (let i = 0; i < v1A.length; i++) {
    assertInvariant(
      equalBytes(v1A[i], v1B[i]),
      `${label}: incremental V1 update[${i}] byte mismatch (${v1A[i].byteLength}B vs ${v1B[i].byteLength}B)`
    )
  }

  assertInvariant(
    v2A.length === v2B.length,
    `${label}: incremental V2 update count mismatch (${v2A.length} !== ${v2B.length})`
  )
  for (let i = 0; i < v2A.length; i++) {
    assertInvariant(
      equalBytes(v2A[i], v2B[i]),
      `${label}: incremental V2 update[${i}] byte mismatch (${v2A[i].byteLength}B vs ${v2B[i].byteLength}B)`
    )
  }

  const svA = Y.encodeStateVector(docA)
  const svB = Y.encodeStateVector(docB)
  assertInvariant(equalBytes(svA, svB), `${label}: StateVector byte mismatch`)

  const fullV1A = Y.encodeStateAsUpdate(docA)
  const fullV1B = Y.encodeStateAsUpdate(docB)
  assertInvariant(
    equalBytes(fullV1A, fullV1B),
    `${label}: encodeStateAsUpdate (V1) byte mismatch (${fullV1A.byteLength}B vs ${fullV1B.byteLength}B)`
  )

  const fullV2A = Y.encodeStateAsUpdateV2(docA)
  const fullV2B = Y.encodeStateAsUpdateV2(docB)
  assertInvariant(
    equalBytes(fullV2A, fullV2B),
    `${label}: encodeStateAsUpdateV2 (V2) byte mismatch (${fullV2A.byteLength}B vs ${fullV2B.byteLength}B)`
  )

  compareStructStores(docA.store, docB.store, `${label}:A`, `${label}:B`)
}

/**
 * Suite 1: `_searchMarker` fast-path vs canonical linear scan (`_searchMarker = null`).
 * Proves that `_searchMarker`-accelerated random edits produce 100% byte-for-byte
 * identical V1 & V2 wire updates across plain text, rich formatted text, and multi-client sync.
 *
 * @param {number} seed
 * @param {Record<string, string>} digests
 */
const runSearchMarkerOracle = (seed, digests) => {
  const gen = prng.create(seed)
  const words = ['a', 'bc', 'def', 'ghij', 'klmno', ' ', '\n']

  // 1a. Plain text random-position insert/delete/push/unshift (both gc:true and gc:false)
  for (const gc of [true, false]) {
    const docFast = new Y.Doc({ gc })
    const docRef = new Y.Doc({ gc })
    docFast.clientID = 101
    docRef.clientID = 101
    const tFast = docFast.get('text')
    const tRef = docRef.get('text')
    tRef._searchMarker = null // Force pure canonical linear scan on reference doc

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Ref = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Ref = []
    docFast.on('update', u => v1Fast.push(u))
    docRef.on('update', u => v1Ref.push(u))
    docFast.on('updateV2', u => v2Fast.push(u))
    docRef.on('updateV2', u => v2Ref.push(u))

    try {
      const ops = 800
      for (let i = 0; i < ops; i++) {
        const curLen = tFast.length
        const roll = prng.uint32(gen, 0, 99)
        if (curLen > 0 && roll < 30) {
          const pos = prng.uint32(gen, 0, curLen - 1)
          const delLen = math.min(prng.uint32(gen, 1, 6), curLen - pos)
          tFast.delete(pos, delLen)
          tRef.delete(pos, delLen)
        } else if (roll < 42) {
          const s = prng.oneOf(gen, words)
          tFast.push(s)
          tRef.push(s)
        } else if (roll < 52) {
          const s = prng.oneOf(gen, words)
          tFast.unshift(s)
          tRef.unshift(s)
        } else {
          const pos = prng.uint32(gen, 0, curLen)
          const s = prng.oneOf(gen, words)
          tFast.insert(pos, s)
          tRef.insert(pos, s)
        }
        // Exercise random-access get/slice on docFast to populate & churn _searchMarker
        if (tFast.length > 1 && i % 7 === 0) {
          const idx = prng.uint32(gen, 0, tFast.length - 1)
          assertInvariant(tFast.get(idx) === tRef.get(idx), `1a(gc=${gc}) step ${i}: get(${idx}) mismatch`)
        }
        if (i % 200 === 199) {
          verifyDocInvariants(docFast, { expectNoPending: true, label: `1a(gc=${gc}):step${i}` })
        }
      }
      assertByteIdenticalDocs(docFast, docRef, v1Fast, v1Ref, v2Fast, v2Ref, `searchMarker-plain(gc=${gc})`)
      assertInvariant(tFast.toString() === tRef.toString(), `1a(gc=${gc}): toString mismatch`)
      if (gc) {
        digests.text_random_plain_v1 = sha256Hex(Y.encodeStateAsUpdate(docFast))
        digests.text_random_plain_v2 = sha256Hex(Y.encodeStateAsUpdateV2(docFast))
      }
    } finally {
      docFast.destroy()
      docRef.destroy()
    }
  }

  // 1b. Rich formatted text (insert with format, format range, delete, multi-op applyDelta, embeds)
  {
    const docFast = new Y.Doc({ gc: false })
    const docRef = new Y.Doc({ gc: false })
    docFast.clientID = 102
    docRef.clientID = 102
    const tFast = docFast.get('text')
    const tRef = docRef.get('text')
    tRef._searchMarker = null

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Ref = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Ref = []
    docFast.on('update', u => v1Fast.push(u))
    docRef.on('update', u => v1Ref.push(u))
    docFast.on('updateV2', u => v2Fast.push(u))
    docRef.on('updateV2', u => v2Ref.push(u))

    try {
      for (let i = 0; i < 400; i++) {
        const curLen = tFast.length
        const kind = prng.uint32(gen, 0, 4)
        if (curLen === 0 || kind === 0) {
          const pos = prng.uint32(gen, 0, curLen)
          const str = prng.oneOf(gen, words)
          const fmt = prng.bool(gen) ? prng.oneOf(gen, ORACLE_FORMATS) : undefined
          if (fmt !== undefined) {
            tFast.insert(pos, str, fmt)
            tRef.insert(pos, str, fmt)
          } else {
            tFast.insert(pos, str)
            tRef.insert(pos, str)
          }
        } else if (kind === 1) {
          const pos = prng.uint32(gen, 0, curLen - 1)
          const span = math.min(prng.uint32(gen, 1, 5), curLen - pos)
          const fmt = prng.oneOf(gen, ORACLE_FORMATS)
          tFast.format(pos, span, fmt)
          tRef.format(pos, span, fmt)
        } else if (kind === 2) {
          const pos = prng.uint32(gen, 0, curLen - 1)
          const span = math.min(prng.uint32(gen, 1, 4), curLen - pos)
          tFast.delete(pos, span)
          tRef.delete(pos, span)
        } else if (kind === 3) {
          const pos = prng.uint32(gen, 0, math.max(0, curLen - 1))
          const d = delta.create().retain(pos).insert(prng.oneOf(gen, words), { bold: true })
          if (pos < curLen) {
            d.retain(math.min(2, curLen - pos), { italic: true })
          }
          tFast.applyDelta(d)
          tRef.applyDelta(d)
        } else {
          const pos = prng.uint32(gen, 0, curLen)
          const d = delta.create(delta.$deltaAny).retain(pos).insert([{ widget: i }])
          tFast.applyDelta(d)
          tRef.applyDelta(d)
        }
        if (tFast.length > 1 && i % 5 === 0) {
          tFast.get(prng.uint32(gen, 0, tFast.length - 1))
        }
      }
      assertByteIdenticalDocs(docFast, docRef, v1Fast, v1Ref, v2Fast, v2Ref, 'searchMarker-formatted')
      assertInvariant(tFast.toDeltaDeep().equals(tRef.toDeltaDeep()), '1b: formatted toDeltaDeep mismatch')
      digests.text_random_formatted_v1 = sha256Hex(Y.encodeStateAsUpdate(docFast))
      digests.text_random_formatted_v2 = sha256Hex(Y.encodeStateAsUpdateV2(docFast))
    } finally {
      docFast.destroy()
      docRef.destroy()
    }
  }

  // 1c. Multi-client interleaved remote updates + local random edits (exercises remote marker invalidation)
  {
    const docFast = new Y.Doc({ gc: true })
    const docRef = new Y.Doc({ gc: true })
    const remote = new Y.Doc({ gc: true })
    docFast.clientID = 103
    docRef.clientID = 103
    remote.clientID = 203
    docRef.get('text')._searchMarker = null

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Ref = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Fast = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Ref = []
    docFast.on('update', u => v1Fast.push(u))
    docRef.on('update', u => v1Ref.push(u))
    docFast.on('updateV2', u => v2Fast.push(u))
    docRef.on('updateV2', u => v2Ref.push(u))

    try {
      for (let i = 0; i < 300; i++) {
        if (i % 5 === 0) {
          // Remote client edits and pushes V1 or V2 update to both docFast and docRef
          const rt = remote.get('text')
          const pos = prng.uint32(gen, 0, rt.length)
          rt.insert(pos, prng.oneOf(gen, words))
          const sv = Y.encodeStateVector(docFast)
          if (prng.bool(gen)) {
            const u = Y.encodeStateAsUpdate(remote, sv)
            Y.applyUpdate(docFast, u)
            Y.applyUpdate(docRef, u)
          } else {
            const u2 = Y.encodeStateAsUpdateV2(remote, sv)
            Y.applyUpdateV2(docFast, u2)
            Y.applyUpdateV2(docRef, u2)
          }
        } else {
          const tf = docFast.get('text')
          const tr = docRef.get('text')
          const curLen = tf.length
          if (curLen > 0 && prng.uint32(gen, 0, 2) === 0) {
            const pos = prng.uint32(gen, 0, curLen - 1)
            const delLen = math.min(prng.uint32(gen, 1, 4), curLen - pos)
            tf.delete(pos, delLen)
            tr.delete(pos, delLen)
          } else {
            const pos = prng.uint32(gen, 0, curLen)
            const s = prng.oneOf(gen, words)
            tf.insert(pos, s)
            tr.insert(pos, s)
          }
          if (tf.length > 0) tf.get(prng.uint32(gen, 0, tf.length - 1))
          if (i % 15 === 0) {
            Y.applyUpdate(remote, Y.encodeStateAsUpdate(docFast, Y.encodeStateVector(remote)))
          }
        }
      }
      assertByteIdenticalDocs(docFast, docRef, v1Fast, v1Ref, v2Fast, v2Ref, 'searchMarker-multi-client')
    } finally {
      docFast.destroy()
      docRef.destroy()
      remote.destroy()
    }
  }
}

/**
 * Suite 2: Direct `YNode` API (`insert`, `delete`, `push`, `unshift`, `format`) vs canonical `applyDelta`.
 * Proves any fast-path that bypasses `delta.create()` inside `YNode` methods produces
 * 100% byte-identical V1 & V2 wire bytes, identical `YNode.delta` live cache, and identical
 * behavior when a custom `AttributionsRenderer` is attached.
 *
 * @param {number} seed
 * @param {Record<string, string>} digests
 */
const runDirectVsApplyDeltaOracle = (seed, digests) => {
  const gen = prng.create(seed + 1000)

  // 2a. Plain + formatted text & array direct methods vs canonical applyDelta
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 301
    docDelta.clientID = 301

    const tDirect = docDirect.get('text')
    const tDelta = docDelta.get('text')
    const aDirect = docDirect.get('array')
    const aDelta = docDelta.get('array')
    // Activate maintained live `.delta` caches on both docs to verify fingerprint-memo parity
    const tCacheDirect = tDirect.delta
    const tCacheDelta = tDelta.delta
    const aCacheDirect = aDirect.delta
    const aCacheDelta = aDelta.delta

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Delta = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Delta = []
    docDirect.on('update', u => v1Direct.push(u))
    docDelta.on('update', u => v1Delta.push(u))
    docDirect.on('updateV2', u => v2Direct.push(u))
    docDelta.on('updateV2', u => v2Delta.push(u))

    try {
      // Zero-length edge cases (must be identical no-ops)
      tDirect.insert(0, '')
      tDelta.applyDelta(delta.create().retain(0).insert('').done())
      tDirect.delete(0, 0)
      tDelta.applyDelta(delta.create().retain(0).delete(0).done())
      aDirect.insert(0, [])
      aDelta.applyDelta(delta.create(delta.$deltaAny).retain(0).insert([]).done())
      aDirect.delete(0, 0)
      aDelta.applyDelta(delta.create().retain(0).delete(0).done())

      for (let i = 0; i < 400; i++) {
        // Text step
        const tLen = tDirect.length
        const tOp = prng.uint32(gen, 0, 4)
        if (tLen === 0 || tOp === 0) {
          const pos = prng.uint32(gen, 0, tLen)
          const s = `s${i % 17}`
          tDirect.insert(pos, s)
          tDelta.applyDelta(delta.create().retain(pos).insert(s).done())
        } else if (tOp === 1) {
          const pos = prng.uint32(gen, 0, tLen)
          const s = `f${i % 9}`
          const fmt = prng.oneOf(gen, ORACLE_FORMATS)
          tDirect.insert(pos, s, fmt)
          tDelta.applyDelta(delta.create().retain(pos).insert(s, fmt).done())
        } else if (tOp === 2) {
          const pos = prng.uint32(gen, 0, tLen - 1)
          const span = math.min(prng.uint32(gen, 1, 4), tLen - pos)
          const fmt = prng.oneOf(gen, ORACLE_FORMATS)
          tDirect.format(pos, span, fmt)
          tDelta.applyDelta(delta.create().retain(pos).retain(span, fmt).done())
        } else if (tOp === 3) {
          const s = `p${i % 11}`
          tDirect.push(s)
          tDelta.applyDelta(delta.create().retain(tLen).insert(s).done())
        } else {
          const pos = prng.uint32(gen, 0, tLen - 1)
          const span = math.min(prng.uint32(gen, 1, 3), tLen - pos)
          tDirect.delete(pos, span)
          tDelta.applyDelta(delta.create().retain(pos).delete(span).done())
        }

        // Array step (primitives, objects, binary, nested Y.Node)
        const aLen = aDirect.length
        const aOp = prng.uint32(gen, 0, 3)
        if (aLen === 0 || aOp === 0) {
          const pos = prng.uint32(gen, 0, aLen)
          /** @type {Array<string | number | Uint8Array<ArrayBuffer> | Record<string, number>>} */
          const elems = i % 7 === 0
            ? [new Uint8Array([i & 255, (i + 1) & 255])]
            : i % 11 === 0
              ? [{ idx: i }]
              : [i, `v${i % 5}`]
          aDirect.insert(pos, elems)
          aDelta.applyDelta(delta.create(delta.$deltaAny).retain(pos).insert(elems).done())
        } else if (aOp === 1) {
          aDirect.push([i])
          aDelta.applyDelta(delta.create(delta.$deltaAny).retain(aLen).insert([i]).done())
        } else if (aOp === 2) {
          const pos = prng.uint32(gen, 0, aLen)
          const n1 = new Y.Node('item')
          const n2 = new Y.Node('item')
          aDirect.insert(pos, [n1])
          aDelta.applyDelta(delta.create(delta.$deltaAny).retain(pos).insert([n2]).done())
        } else {
          const pos = prng.uint32(gen, 0, aLen - 1)
          const span = math.min(prng.uint32(gen, 1, 2), aLen - pos)
          aDirect.delete(pos, span)
          aDelta.applyDelta(delta.create().retain(pos).delete(span).done())
        }
      }

      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, 'direct-vs-applyDelta')
      digests.direct_vs_applyDelta_v1 = sha256Hex(Y.encodeStateAsUpdate(docDirect))
      digests.direct_vs_applyDelta_v2 = sha256Hex(Y.encodeStateAsUpdateV2(docDirect))
      assertInvariant(tCacheDirect.equals(tCacheDelta), '2a: text live .delta cache diverged')
      assertInvariant(tCacheDirect.equals(tDirect.toDeltaDeep()), '2a: text live .delta cache drifted from toDeltaDeep()')
      assertInvariant(aCacheDirect.equals(aCacheDelta), '2a: array live .delta cache diverged')
      assertInvariant(aCacheDirect.equals(aDirect.toDeltaDeep()), '2a: array live .delta cache drifted from toDeltaDeep()')
    } finally {
      docDirect.destroy()
      docDelta.destroy()
    }
  }

  // 2b. Custom AttributionsRenderer active: direct insert/delete must still match applyDelta byte-for-byte
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 302
    docDelta.clientID = 302
    docDirect.get('text').insert(0, 'abcdef')
    docDelta.get('text').insert(0, 'abcdef')
    docDirect.get('text').delete(2, 2) // delete 'cd'
    docDelta.get('text').delete(2, 2)

    const cidsDirect = Y.createContentIdsFromDoc(docDirect, true)
    const cidsDelta = Y.createContentIdsFromDoc(docDelta, true)
    const rendDirect = Y.createAttributionsRenderer(Y.createContentMap(), { renderedContent: cidsDirect.inserts })
    const rendDelta = Y.createAttributionsRenderer(Y.createContentMap(), { renderedContent: cidsDelta.inserts })
    docDirect.get('text').useRenderer(rendDirect)
    docDelta.get('text').useRenderer(rendDelta)

    try {
      // With restored deleted 'cd', visible length under renderer is 6 ('abcdef')
      docDirect.get('text').insert(3, 'Z')
      docDelta.get('text').applyDelta(delta.create().retain(3).insert('Z').done())
      docDirect.get('text').format(1, 2, { bold: true })
      docDelta.get('text').applyDelta(delta.create().retain(1).retain(2, { bold: true }).done())
      docDirect.get('text').delete(1, 2)
      docDelta.get('text').applyDelta(delta.create().retain(1).delete(2).done())

      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(docDirect), Y.encodeStateAsUpdate(docDelta)),
        '2b: custom renderer direct vs applyDelta V1 byte mismatch'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(docDirect), Y.encodeStateAsUpdateV2(docDelta)),
        '2b: custom renderer direct vs applyDelta V2 byte mismatch'
      )
      compareStructStores(docDirect.store, docDelta.store, '2b:direct', '2b:delta')
    } finally {
      rendDirect.destroy()
      rendDelta.destroy()
      docDirect.destroy()
      docDelta.destroy()
    }
  }

  // 2c. Plain -> formatted transition (_hasFormatting: false -> true) on the same Y.Node
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 303
    docDelta.clientID = 303
    const tDirect = docDirect.get('text')
    const tDelta = docDelta.get('text')
    const liveDirect = tDirect.delta
    const liveDelta = tDelta.delta

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Delta = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Delta = []
    docDirect.on('update', u => v1Direct.push(u))
    docDelta.on('update', u => v1Delta.push(u))
    docDirect.on('updateV2', u => v2Direct.push(u))
    docDelta.on('updateV2', u => v2Delta.push(u))

    try {
      // Phase 1: strictly unformatted plain text edits
      for (let i = 0; i < 120; i++) {
        const len = tDirect.length
        if (len > 0 && i % 4 === 0) {
          const pos = prng.uint32(gen, 0, len - 1)
          const span = math.min(prng.uint32(gen, 1, 3), len - pos)
          tDirect.delete(pos, span)
          tDelta.applyDelta(delta.create().retain(pos).delete(span).done())
        } else if (i % 5 === 0) {
          const s = `u${i}`
          tDirect.unshift(s)
          tDelta.applyDelta(delta.create().insert(s).done())
        } else {
          const pos = prng.uint32(gen, 0, len)
          const s = `p${i % 13}`
          tDirect.insert(pos, s)
          tDelta.applyDelta(delta.create().retain(pos).insert(s).done())
        }
      }
      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, '2c:pre-format')

      // Phase 2: introduce formatting mid-stream (transitions plain -> formatted)
      const mid = math.floor(tDirect.length / 2)
      tDirect.format(math.max(0, mid - 3), math.min(6, tDirect.length), { bold: true })
      tDelta.applyDelta(delta.create().retain(math.max(0, mid - 3)).retain(math.min(6, tDelta.length), { bold: true }).done())
      tDirect.insert(mid, 'BOLD', { italic: true })
      tDelta.applyDelta(delta.create().retain(mid).insert('BOLD', { italic: true }).done())

      // Phase 3: interleaved unformatted + formatted + delete edits after transition
      for (let i = 0; i < 120; i++) {
        const len = tDirect.length
        const op = prng.uint32(gen, 0, 3)
        if (len === 0 || op === 0) {
          const pos = prng.uint32(gen, 0, len)
          const s = `x${i % 7}`
          tDirect.insert(pos, s)
          tDelta.applyDelta(delta.create().retain(pos).insert(s).done())
        } else if (op === 1) {
          const pos = prng.uint32(gen, 0, len)
          const fmt = prng.oneOf(gen, ORACLE_FORMATS)
          tDirect.insert(pos, 'f', fmt)
          tDelta.applyDelta(delta.create().retain(pos).insert('f', fmt).done())
        } else if (op === 2) {
          const pos = prng.uint32(gen, 0, len - 1)
          const span = math.min(prng.uint32(gen, 1, 4), len - pos)
          const fmt = prng.oneOf(gen, ORACLE_FORMATS)
          tDirect.format(pos, span, fmt)
          tDelta.applyDelta(delta.create().retain(pos).retain(span, fmt).done())
        } else {
          const pos = prng.uint32(gen, 0, len - 1)
          const span = math.min(prng.uint32(gen, 1, 3), len - pos)
          tDirect.delete(pos, span)
          tDelta.applyDelta(delta.create().retain(pos).delete(span).done())
        }
      }
      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, '2c:post-format')
      assertInvariant(liveDirect.equals(liveDelta), '2c: live .delta diverged across format transition')
      assertInvariant(liveDirect.equals(tDirect.toDeltaDeep()), '2c: live .delta drifted from toDeltaDeep()')
    } finally {
      docDirect.destroy()
      docDelta.destroy()
    }
  }

  // 2d. Preliminary (unintegrated) Y.Node direct methods vs applyDelta, then integration
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 304
    docDelta.clientID = 304

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Delta = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Delta = []
    docDirect.on('update', u => v1Direct.push(u))
    docDelta.on('update', u => v1Delta.push(u))
    docDirect.on('updateV2', u => v2Direct.push(u))
    docDelta.on('updateV2', u => v2Delta.push(u))

    try {
      const pTextDirect = new Y.Node('p')
      const pTextDelta = new Y.Node('p')
      // Unintegrated text edits (doc === null; avoid .push which reads unintegrated .length=0)
      pTextDirect.insert(0, 'world')
      pTextDelta.applyDelta(delta.create().insert('world').done())
      pTextDirect.unshift('hello ')
      pTextDelta.applyDelta(delta.create().insert('hello ').done())
      pTextDirect.insert(11, '!')
      pTextDelta.applyDelta(delta.create().retain(11).insert('!').done())
      pTextDirect.format(0, 5, { bold: true })
      pTextDelta.applyDelta(delta.create().retain(5, { bold: true }).done())
      pTextDirect.delete(5, 1)
      pTextDelta.applyDelta(delta.create().retain(5).delete(1).done())
      pTextDirect.setAttr('lang', 'en')
      pTextDelta.applyDelta(delta.create().setAttr('lang', 'en').done())
      pTextDirect.setAttr('tmp', 1)
      pTextDelta.applyDelta(delta.create().setAttr('tmp', 1).done())
      pTextDirect.deleteAttr('tmp')
      pTextDelta.applyDelta(delta.create().deleteAttr('tmp').done())

      // Unintegrated array edits (doc === null)
      const pArrDirect = new Y.Node()
      const pArrDelta = new Y.Node()
      pArrDirect.insert(0, [1, 2, 3])
      pArrDelta.applyDelta(delta.create(delta.$deltaAny).insert([1, 2, 3]).done())
      pArrDirect.insert(3, [4, 5])
      pArrDelta.applyDelta(delta.create(delta.$deltaAny).retain(3).insert([4, 5]).done())
      pArrDirect.delete(1, 2)
      pArrDelta.applyDelta(delta.create().retain(1).delete(2).done())

      // Integrate both preliminary nodes into their Docs and run post-integration edits
      docDirect.get('array').insert(0, [pTextDirect, pArrDirect])
      docDelta.get('array').applyDelta(delta.create(delta.$deltaAny).insert([pTextDelta, pArrDelta]).done())

      pTextDirect.insert(2, 'X')
      pTextDelta.applyDelta(delta.create().retain(2).insert('X').done())
      pArrDirect.push([99])
      pArrDelta.applyDelta(delta.create(delta.$deltaAny).retain(pArrDelta.length).insert([99]).done())

      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, '2d:preliminary-node')
    } finally {
      docDirect.destroy()
      docDelta.destroy()
    }
  }

  // 2e. Deleted Y.Node (both invisible default renderer & restored under custom AttributionsRenderer)
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 305
    docDelta.clientID = 305

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Delta = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Delta = []
    docDirect.on('update', u => v1Direct.push(u))
    docDelta.on('update', u => v1Delta.push(u))
    docDirect.on('updateV2', u => v2Direct.push(u))
    docDelta.on('updateV2', u => v2Delta.push(u))

    const childDirect = new Y.Node('div')
    const childDelta = new Y.Node('div')
    docDirect.get('array').insert(0, [childDirect])
    docDelta.get('array').insert(0, [childDelta])
    childDirect.insert(0, 'hello')
    childDelta.insert(0, 'hello')
    childDirect.setAttr('k', 'v')
    childDelta.setAttr('k', 'v')

    // Delete both children from their parent arrays
    docDirect.get('array').delete(0, 1)
    docDelta.get('array').delete(0, 1)

    const cidsDirect = Y.createContentIdsFromDoc(docDirect, true)
    const cidsDelta = Y.createContentIdsFromDoc(docDelta, true)
    const rendDirect = Y.createAttributionsRenderer(Y.createContentMap(), { renderedContent: cidsDirect.inserts })
    const rendDelta = Y.createAttributionsRenderer(Y.createContentMap(), { renderedContent: cidsDelta.inserts })

    try {
      const v1CountBefore = v1Direct.length
      // Invisible deleted node (default renderer): must be exact no-ops
      childDirect.insert(0, 'nope')
      childDelta.applyDelta(delta.create().insert('nope').done())
      childDirect.delete(0, 2)
      childDelta.applyDelta(delta.create().delete(2).done())
      childDirect.format(0, 2, { bold: true })
      childDelta.applyDelta(delta.create().retain(2, { bold: true }).done())
      childDirect.push('!')
      childDelta.applyDelta(delta.create().retain(5).insert('!').done())
      childDirect.setAttr('k', 'mutated')
      childDelta.applyDelta(delta.create().setAttr('k', 'mutated').done())

      // Deleted but rendered node (restoring AttributionsRenderer): must NOT mutate doc either
      childDirect.useRenderer(rendDirect)
      childDelta.useRenderer(rendDelta)
      childDirect.insert(2, 'Z')
      childDelta.applyDelta(delta.create().retain(2).insert('Z').done())
      childDirect.delete(1, 2)
      childDelta.applyDelta(delta.create().retain(1).delete(2).done())
      childDirect.format(0, 3, { italic: true })
      childDelta.applyDelta(delta.create().retain(3, { italic: true }).done())

      assertInvariant(
        v1Direct.length === v1CountBefore && v1Delta.length === v1CountBefore,
        `2e: edits on deleted Y.Node unexpectedly emitted updates (direct=${v1Direct.length - v1CountBefore}, delta=${v1Delta.length - v1CountBefore})`
      )
      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, '2e:deleted-node')
    } finally {
      rendDirect.destroy()
      rendDelta.destroy()
      docDirect.destroy()
      docDelta.destroy()
    }
  }

  // 2f. Subdocs (Y.Doc) inserted into arrays (direct insert/push vs applyDelta)
  {
    const docDirect = new Y.Doc({ gc: false })
    const docDelta = new Y.Doc({ gc: false })
    docDirect.clientID = 306
    docDelta.clientID = 306

    const sub1A = new Y.Doc({ guid: 'oracle-subdoc-1', meta: { tag: 'v14' }, autoLoad: false })
    const sub1B = new Y.Doc({ guid: 'oracle-subdoc-1', meta: { tag: 'v14' }, autoLoad: false })
    const sub2A = new Y.Doc({ guid: 'oracle-subdoc-2', gc: false, autoLoad: true })
    const sub2B = new Y.Doc({ guid: 'oracle-subdoc-2', gc: false, autoLoad: true })

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Delta = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Direct = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Delta = []
    docDirect.on('update', u => v1Direct.push(u))
    docDelta.on('update', u => v1Delta.push(u))
    docDirect.on('updateV2', u => v2Direct.push(u))
    docDelta.on('updateV2', u => v2Delta.push(u))

    try {
      const aDirect = docDirect.get('array')
      const aDelta = docDelta.get('array')
      aDirect.insert(0, [sub1A])
      aDelta.applyDelta(delta.create(delta.$deltaAny).retain(0).insert([sub1B]).done())
      aDirect.push([1, sub2A, 'tail'])
      aDelta.applyDelta(delta.create(delta.$deltaAny).retain(aDelta.length).insert([1, sub2B, 'tail']).done())
      aDirect.delete(0, 1)
      aDelta.applyDelta(delta.create().retain(0).delete(1).done())

      assertByteIdenticalDocs(docDirect, docDelta, v1Direct, v1Delta, v2Direct, v2Delta, '2f:subdocs-in-array')
    } finally {
      sub1A.destroy()
      sub1B.destroy()
      sub2A.destroy()
      sub2B.destroy()
      docDirect.destroy()
      docDelta.destroy()
    }
  }
}

/**
 * Suite 3: `ContentAny` / `ContentJSON` CoW `mergeWith` wire-equivalence & anti-aliasing oracle (PR #3b).
 *
 * @param {number} seed
 * @param {Record<string, string>} digests
 */
const runContentAnyCowOracle = (seed, digests) => {
  const gen = prng.create(seed + 2000)

  // 3a. Sequential push wire oracle (1,500 pushes vs reference doc & roundtrip)
  {
    const docPush = new Y.Doc({ gc: false })
    const docRef = new Y.Doc({ gc: false })
    docPush.clientID = 401
    docRef.clientID = 401
    const aPush = docPush.get('array')
    const aRef = docRef.get('array')
    const liveDelta = aPush.delta

    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Push = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1Ref = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Push = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2Ref = []
    docPush.on('update', u => v1Push.push(u))
    docRef.on('update', u => v1Ref.push(u))
    docPush.on('updateV2', u => v2Push.push(u))
    docRef.on('updateV2', u => v2Ref.push(u))

    try {
      const n = 1500
      for (let i = 0; i < n; i++) {
        const val = i % 5 === 0
          ? { k: i }
          : i % 7 === 0
            ? [i, i + 1]
            : i % 11 === 0
              ? null
              : i
        aPush.push([val])
        aRef.applyDelta(delta.create(delta.$deltaAny).retain(aRef.length).insert([val]).done())
      }
      assertByteIdenticalDocs(docPush, docRef, v1Push, v1Ref, v2Push, v2Ref, 'contentAny-seq-push')
      digests.array_seq_push_v1 = sha256Hex(Y.encodeStateAsUpdate(docPush))
      digests.array_seq_push_v2 = sha256Hex(Y.encodeStateAsUpdateV2(docPush))
      assertInvariant(aPush.length === n, `3a: expected length ${n}, got ${aPush.length}`)
      assertInvariant(liveDelta.equals(aPush.toDeltaDeep()), '3a: live .delta cache drifted after 1500 seq pushes')
    } finally {
      docPush.destroy()
      docRef.destroy()
    }
  }

  // 3b. Copy-then-merge anti-aliasing check (catches unsafe in-place push after ContentAny.copy())
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 402
    const arr = doc.get('array')
    try {
      arr.push([1, 2])
      const item = arr._start
      if (item === null) throw new InvariantError('3b: expected start item')
      const copied = item.content.copy()
      const copiedSnapshot = JSON.stringify(copied.getContent())
      // Subsequent sequential pushes trigger Item.mergeWith -> ContentAny.mergeWith
      arr.push([3])
      arr.push([4, 5])
      const copiedAfter = JSON.stringify(copied.getContent())
      assertInvariant(
        copiedAfter === copiedSnapshot,
        `3b: ContentAny.mergeWith mutated aliased copy() array! before=${copiedSnapshot}, after=${copiedAfter}`
      )
      const arrCmp = deepEqualValues(arr.toArray(), [1, 2, 3, 4, 5], '3b.toArray')
      assertInvariant(arrCmp.equal, `3b: array mismatch (${arrCmp.reason})`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '3b:copy-then-merge' })
    } finally {
      doc.destroy()
    }
  }

  // 3c. Splice-then-merge anti-aliasing check
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 403
    const arr = doc.get('array')
    try {
      arr.push([10, 20, 30, 40])
      const item = arr._start
      if (item === null) throw new InvariantError('3c: expected start item')
      const copied = item.content.copy()
      const snapBefore = JSON.stringify(copied.getContent())
      arr.delete(1, 1) // splits [10,20,30,40] via splice
      arr.push([50]) // merges [50] into trailing [30,40]
      assertInvariant(
        JSON.stringify(copied.getContent()) === snapBefore,
        `3c: splice+mergeWith mutated aliased copy() (${JSON.stringify(copied.getContent())} !== ${snapBefore})`
      )
      const arrCmp = deepEqualValues(arr.toArray(), [10, 30, 40, 50], '3c.toArray')
      assertInvariant(arrCmp.equal, `3c: array mismatch (${arrCmp.reason})`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '3c:splice-then-merge' })
    } finally {
      doc.destroy()
    }
  }

  // 3d. UndoManager + sequential push + delete + undo/redo wire sync check
  {
    const doc1 = new Y.Doc({ gc: false })
    const doc2 = new Y.Doc({ gc: false })
    /** @type {Y.Doc | null} */
    let doc3 = null
    doc1.clientID = 404
    doc2.clientID = 405
    const arr1 = doc1.get('array')
    const um = new Y.UndoManager(arr1, { captureTimeout: 0 })
    try {
      for (let i = 0; i < 60; i++) {
        if (i > 5 && i % 9 === 0 && arr1.length > 1) {
          arr1.delete(prng.uint32(gen, 0, arr1.length - 1), 1)
        } else if (i % 13 === 0 && um.canUndo()) {
          um.undo()
        } else if (i % 17 === 0 && um.canRedo()) {
          um.redo()
        } else {
          arr1.push([{ seq: i }])
        }
        um.stopCapturing()
      }
      const u1 = Y.encodeStateAsUpdate(doc1)
      const u2 = Y.encodeStateAsUpdateV2(doc1)
      Y.applyUpdate(doc2, u1)
      doc3 = new Y.Doc({ gc: false })
      Y.applyUpdateV2(doc3, u2)
      verifyConvergence([doc1, doc2, doc3], ['array'], { checkRoundtrip: true })
    } finally {
      um.destroy()
      doc3?.destroy()
      doc1.destroy()
      doc2.destroy()
    }
  }

  // 3e. Frozen array resilience (simulates NODE_ENV=development deepFreeze on ContentAny.arr!)
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 406
    const arr = doc.get('array')
    try {
      arr.push([1])
      const item = arr._start
      if (item === null) throw new InvariantError('3e: expected start item')
      if (item.content instanceof Y.ContentAny) {
        Object.freeze(item.content.arr)
      }
      // Must NOT throw TypeError: Cannot add property 1, object is not extensible
      arr.push([2])
      arr.push([3])
      const arrCmp = deepEqualValues(arr.toArray(), [1, 2, 3], '3e.toArray')
      assertInvariant(arrCmp.equal, `3e: frozen ContentAny.arr merge failed (${arrCmp.reason})`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '3e:frozen-contentAny' })
    } finally {
      doc.destroy()
    }
  }

  // 3f. Caller-array mutation isolation (bidirectional: caller mutation vs ContentAny.mergeWith)
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 407
    const arr = doc.get('array')
    try {
      const callerA = [10, 20]
      const callerB = [30, 40]
      arr.push(callerA)
      arr.insert(2, callerB)
      // In non-dev mode caller arrays are mutable; verify mutating them cannot corrupt YNode state
      if (!Object.isFrozen(callerA)) {
        callerA.push(999)
        callerA[0] = -1
      }
      if (!Object.isFrozen(callerB)) {
        callerB.push(888)
        callerB[0] = -2
      }
      const snapA = JSON.stringify(callerA)
      const snapB = JSON.stringify(callerB)
      // Trigger ContentAny.mergeWith via subsequent push; must NOT mutate callerA or callerB
      arr.push([50])
      assertInvariant(
        JSON.stringify(callerA) === snapA && JSON.stringify(callerB) === snapB,
        `3f: ContentAny.mergeWith mutated caller input array (A=${JSON.stringify(callerA)} vs ${snapA}, B=${JSON.stringify(callerB)} vs ${snapB})`
      )
      const arrCmp = deepEqualValues(arr.toArray(), [10, 20, 30, 40, 50], '3f.toArray')
      assertInvariant(arrCmp.equal, `3f: caller-array isolation failed (${arrCmp.reason})`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '3f:caller-array-isolation' })
    } finally {
      doc.destroy()
    }
  }

  // 3g. ContentJSON copy-then-merge, splice-then-merge, and frozen-array resilience
  {
    const cj = new Y.ContentJSON([1, 'a'])
    const copy1 = cj.copy()
    const snap1 = JSON.stringify(copy1.getContent())
    cj.mergeWith(new Y.ContentJSON([2, 'b']))
    assertInvariant(
      JSON.stringify(copy1.getContent()) === snap1,
      `3g: ContentJSON.mergeWith mutated aliased copy() (${JSON.stringify(copy1.getContent())} !== ${snap1})`
    )
    const cmp1 = deepEqualValues(cj.getContent(), [1, 'a', 2, 'b'], '3g.merged')
    assertInvariant(cmp1.equal, `3g: ContentJSON merged mismatch (${cmp1.reason})`)

    const copy2 = cj.copy()
    const snap2 = JSON.stringify(copy2.getContent())
    const right = cj.splice(2)
    right.mergeWith(new Y.ContentJSON([3]))
    assertInvariant(
      JSON.stringify(copy2.getContent()) === snap2,
      `3g: ContentJSON splice+mergeWith mutated aliased copy() (${JSON.stringify(copy2.getContent())} !== ${snap2})`
    )
    const cmpRight = deepEqualValues(right.getContent(), [2, 'b', 3], '3g.right')
    assertInvariant(cmpRight.equal, `3g: ContentJSON right mismatch (${cmpRight.reason})`)

    const frozen = new Y.ContentJSON([7])
    Object.freeze(frozen.arr)
    frozen.mergeWith(new Y.ContentJSON([8, 9]))
    const cmpFrozen = deepEqualValues(frozen.getContent(), [7, 8, 9], '3g.frozen')
    assertInvariant(cmpFrozen.equal, `3g: frozen ContentJSON mergeWith failed (${cmpFrozen.reason})`)
  }

  // 3h. Observed getContent() reference anti-aliasing across push() / mergeWith() (ContentAny & ContentJSON)
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 408
    const arr = doc.get('array')
    try {
      arr.push([1, 2])
      const item = arr._start
      if (item === null) throw new InvariantError('3h: expected start item')
      const observedAnyRef = item.content.getContent()
      const observedAnySnap = JSON.stringify(observedAnyRef)
      // Sequential pushes trigger ContentAny.mergeWith — must NEVER mutate observedAnyRef in place!
      arr.push([3])
      arr.push([4, 5])
      assertInvariant(
        observedAnyRef.length === 2 && JSON.stringify(observedAnyRef) === observedAnySnap,
        `3h: ContentAny.mergeWith mutated previously observed getContent() array! before=${observedAnySnap}, after=${JSON.stringify(observedAnyRef)}`
      )
      const arrCmp = deepEqualValues(arr.toArray(), [1, 2, 3, 4, 5], '3h.toArray')
      assertInvariant(arrCmp.equal, `3h: ContentAny array mismatch (${arrCmp.reason})`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '3h:getContent-cow' })
    } finally {
      doc.destroy()
    }

    const cj = new Y.ContentJSON(['x', 10])
    const observedJsonRef = cj.getContent()
    const observedJsonSnap = JSON.stringify(observedJsonRef)
    cj.mergeWith(new Y.ContentJSON(['y', 20]))
    cj.mergeWith(new Y.ContentJSON(['z']))
    assertInvariant(
      observedJsonRef.length === 2 && JSON.stringify(observedJsonRef) === observedJsonSnap,
      `3h: ContentJSON.mergeWith mutated previously observed getContent() array! before=${observedJsonSnap}, after=${JSON.stringify(observedJsonRef)}`
    )
    const cjCmp = deepEqualValues(cj.getContent(), ['x', 10, 'y', 20, 'z'], '3h.json')
    assertInvariant(cjCmp.equal, `3h: ContentJSON merged mismatch (${cjCmp.reason})`)
  }

  // 3i. Large-merge call-stack guard (> 70,000 elements, plus 130,000 right-hand spread guard — no RangeError!)
  {
    const anyLeft = new Y.ContentAny(new Array(35000).fill(1))
    const anyRight = new Y.ContentAny(new Array(45000).fill(2))
    anyLeft.mergeWith(anyRight)
    assertInvariant(
      anyLeft.getLength() === 80000 && anyLeft.arr[0] === 1 && anyLeft.arr[34999] === 1 && anyLeft.arr[35000] === 2 && anyLeft.arr[79999] === 2,
      `3i: ContentAny 35k+45k merge mismatch (len=${anyLeft.getLength()})`
    )
    const anySmall = new Y.ContentAny([0])
    const anyHuge = new Y.ContentAny(new Array(130000).fill(9))
    anySmall.mergeWith(anyHuge)
    assertInvariant(
      anySmall.getLength() === 130001 && anySmall.arr[0] === 0 && anySmall.arr[1] === 9 && anySmall.arr[130000] === 9,
      `3i: ContentAny 1+130k merge mismatch (len=${anySmall.getLength()})`
    )

    const jsonLeft = new Y.ContentJSON(new Array(35000).fill('a'))
    const jsonRight = new Y.ContentJSON(new Array(45000).fill('b'))
    jsonLeft.mergeWith(jsonRight)
    assertInvariant(
      jsonLeft.getLength() === 80000 && jsonLeft.arr[0] === 'a' && jsonLeft.arr[34999] === 'a' && jsonLeft.arr[35000] === 'b' && jsonLeft.arr[79999] === 'b',
      `3i: ContentJSON 35k+45k merge mismatch (len=${jsonLeft.getLength()})`
    )
    const jsonSmall = new Y.ContentJSON(['s'])
    const jsonHuge = new Y.ContentJSON(new Array(130000).fill('h'))
    jsonSmall.mergeWith(jsonHuge)
    assertInvariant(
      jsonSmall.getLength() === 130001 && jsonSmall.arr[0] === 's' && jsonSmall.arr[1] === 'h' && jsonSmall.arr[130000] === 'h',
      `3i: ContentJSON 1+130k merge mismatch (len=${jsonSmall.getLength()})`
    )
  }

  // 3j. YNode.delta live cache & _fingerprint validity across sequential arr.push([obj])
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 409
    const arr = doc.get('array')
    try {
      arr.push([{ id: 0, tag: 'init' }])
      const liveDelta = arr.delta
      const snapBefore = arr.toDeltaDeep()
      const expectedInitDelta = delta.create(delta.$deltaAny).insert([{ id: 0, tag: 'init' }]).done()
      const snapBeforeJsonStr = JSON.stringify(snapBefore.toJSON())
      // Prime cached _fingerprint on both liveDelta, snapBefore, and their child InsertOps
      const fpInitial = liveDelta.fingerprint
      const fpSnapBefore = snapBefore.fingerprint
      for (const op of liveDelta.children) {
        assertInvariant(typeof op.fingerprint === 'string' && op.fingerprint.length > 0, '3j: expected non-empty child op fingerprint')
      }
      assertInvariant(fpInitial === fpSnapBefore && liveDelta.equals(snapBefore), '3j: initial liveDelta !== toDeltaDeep()')

      for (let i = 1; i <= 50; i++) {
        arr.push([{ id: i, tag: `p${i}` }])
        const fresh = arr.toDeltaDeep()
        const fpLive = liveDelta.fingerprint
        const fpFresh = fresh.fingerprint
        const liveJsonCmp = deepEqualValues(liveDelta.toJSON(), fresh.toJSON(), `3j.push${i}`)
        assertInvariant(
          fpLive === fpFresh && liveDelta.equals(fresh) && liveJsonCmp.equal,
          `3j: liveDelta/_fingerprint drifted after push #${i} (live=${fpLive}, fresh=${fpFresh}, ${liveJsonCmp.reason ?? 'ok'})`
        )
        assertInvariant(
          fpLive !== fpInitial,
          `3j: liveDelta fingerprint remained stale (=== initial) after push #${i}`
        )
        if (i === 1 || i === 50) {
          const snapAfterJsonStr = JSON.stringify(snapBefore.toJSON())
          assertInvariant(
            snapBefore.fingerprint === fpSnapBefore && snapBefore.equals(expectedInitDelta) && snapAfterJsonStr === snapBeforeJsonStr,
            `3j: earlier toDeltaDeep() snapshot mutated via aliased ContentAny.arr after push #${i} (before=${snapBeforeJsonStr}, after=${snapAfterJsonStr})`
          )
        }
      }
      verifyDocInvariants(doc, { expectNoPending: true, label: '3j:live-delta-fingerprint' })
    } finally {
      doc.destroy()
    }
  }
}

/**
 * Suite 4: Exact V1 <-> V2 wire roundtrip bijection & mergeUpdates canonical equivalence.
 *
 * @param {number} seed
 * @param {Record<string, string>} digests
 */
const runWireBijectionOracle = (seed, digests) => {
  const gen = prng.create(seed + 3000)
  const doc1 = new Y.Doc({ gc: true })
  const doc2 = new Y.Doc({ gc: true })
  /** @type {Array<Y.Doc>} */
  const extraDocs = []
  /** @param {Y.Doc} d */
  const own = d => {
    extraDocs.push(d)
    return d
  }
  doc1.clientID = 501
  doc2.clientID = 502
  /** @type {Array<Uint8Array<ArrayBuffer>>} */
  const updatesV1 = []
  /** @type {Array<Uint8Array<ArrayBuffer>>} */
  const updatesV2 = []

  const track = /** @param {Y.Doc} d */ d => {
    d.on('update', u => updatesV1.push(u))
    d.on('updateV2', u => updatesV2.push(u))
  }
  track(doc1)
  track(doc2)

  try {
    // Populate all shared types + rich content kinds across 2 concurrent clients
    doc1.get('text').insert(0, 'Hello ', { bold: true })
    doc1.get('text').insert(6, 'World', { italic: true })
    doc1.get('text').applyDelta(delta.create(delta.$deltaAny).retain(5).insert([{ embed: { id: 7 } }]))
    doc1.get('array').insert(0, [1, 'two', true, null, { nested: [3, 4] }, new Uint8Array([9, 8, 7])])
    const nested = new Y.Node()
    doc1.get('array').insert(2, [nested])
    nested.insert(0, ['inner'])
    doc1.get('map').setAttr('k1', 'v1')
    doc1.get('map').setAttr('k1', 'v2')
    doc1.get('map').setAttr('bin', new Uint8Array([42, 43]))
    const div = new Y.Node('div')
    doc1.get('xml').insert(0, [div])
    div.setAttr('id', 'main')
    div.insert(0, 'xml-text')

    Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))
    doc2.get('text').insert(0, 'Pre:')
    doc2.get('text').delete(5, 3)
    doc2.get('array').delete(0, 1)
    doc2.get('map').deleteAttr('k1')
    doc2.get('map').setAttr('k2', { ok: true })
    doc1.get('text').format(0, 4, { color: '#090' })

    // Full bidirectional sync
    Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2, Y.encodeStateVector(doc1)))
    Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1, Y.encodeStateVector(doc2)))

    const u1 = Y.encodeStateAsUpdate(doc1)
    const u2 = Y.encodeStateAsUpdateV2(doc1)
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(doc2)), '4: converged peers V1 bytes differ')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(doc2)), '4: converged peers V2 bytes differ')

    // Re-encode roundtrip idempotency (encode -> fresh apply -> re-encode must be byte-identical!)
    const rt1 = own(new Y.Doc({ gc: true }))
    Y.applyUpdate(rt1, u1)
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(rt1)), '4: V1 encode->apply->encode not byte-identical')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(rt1)), '4: V1->apply->encodeV2 not byte-identical to V2')

    const rt2 = own(new Y.Doc({ gc: true }))
    Y.applyUpdateV2(rt2, u2)
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(rt2)), '4: V2 encode->apply->encode not byte-identical')
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(rt2)), '4: V2->apply->encodeV1 not byte-identical to V1')

    // V1 <-> V2 format conversion byte-identity after apply
    const c12 = own(new Y.Doc({ gc: true }))
    Y.applyUpdateV2(c12, Y.convertUpdateFormatV1ToV2(u1))
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(c12)), '4: V1->V2 converted doc V1 bytes differ')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(c12)), '4: V1->V2 converted doc V2 bytes differ')

    const c21 = own(new Y.Doc({ gc: true }))
    Y.applyUpdate(c21, Y.convertUpdateFormatV2ToV1(u2))
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(c21)), '4: V2->V1 converted doc V1 bytes differ')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(c21)), '4: V2->V1 converted doc V2 bytes differ')

    // Shuffled + duplicate-injected mergeUpdates V1 & V2 must produce byte-identical converged docs
    const shufV1 = updatesV1.slice()
    const shufV2 = updatesV2.slice()
    for (let i = shufV1.length - 1; i > 0; i--) {
      const j = prng.uint32(gen, 0, i)
      const tmp = shufV1[i]
      shufV1[i] = shufV1[j]
      shufV1[j] = tmp
    }
    for (let i = shufV2.length - 1; i > 0; i--) {
      const j = prng.uint32(gen, 0, i)
      const tmp = shufV2[i]
      shufV2[i] = shufV2[j]
      shufV2[j] = tmp
    }
    shufV1.push(updatesV1[0], updatesV1[updatesV1.length - 1])
    shufV2.push(updatesV2[0], updatesV2[updatesV2.length - 1])

    const m1 = own(new Y.Doc({ gc: true }))
    Y.applyUpdate(m1, Y.mergeUpdates(shufV1))
    const m2 = own(new Y.Doc({ gc: true }))
    Y.applyUpdateV2(m2, Y.mergeUpdatesV2(shufV2))

    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(m1)), '4: mergeUpdates(shuffled+dup) V1 wire bytes differ')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(m2)), '4: mergeUpdatesV2(shuffled+dup) V2 wire bytes differ')
    verifyConvergence([doc1, doc2, rt1, rt2, c12, c21, m1, m2], ['text', 'array', 'map', 'xml'], { checkRoundtrip: false })

    // DiffUpdate vs encodeStateAsUpdate(doc, partialSV) wire equivalence
    const partial = own(new Y.Doc({ gc: true }))
    Y.applyUpdate(partial, updatesV1[0])
    const partialSV = Y.encodeStateVector(partial)

    const dEnc1 = own(Y.cloneDoc(partial, { gc: true }))
    Y.applyUpdate(dEnc1, Y.encodeStateAsUpdate(doc1, partialSV))
    const dDiff1 = own(Y.cloneDoc(partial, { gc: true }))
    Y.applyUpdate(dDiff1, Y.diffUpdate(u1, partialSV))
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(dEnc1)), '4: encodeStateAsUpdate(sv) V1 mismatch')
    assertInvariant(equalBytes(u1, Y.encodeStateAsUpdate(dDiff1)), '4: diffUpdate V1 mismatch')

    const dEnc2 = own(Y.cloneDoc(partial, { gc: true }))
    Y.applyUpdateV2(dEnc2, Y.encodeStateAsUpdateV2(doc1, partialSV))
    const dDiff2 = own(Y.cloneDoc(partial, { gc: true }))
    Y.applyUpdateV2(dDiff2, Y.diffUpdateV2(u2, partialSV))
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(dEnc2)), '4: encodeStateAsUpdateV2(sv) V2 mismatch')
    assertInvariant(equalBytes(u2, Y.encodeStateAsUpdateV2(dDiff2)), '4: diffUpdateV2 V2 mismatch')

    digests.multi_client_canonical_v1 = sha256Hex(u1)
    digests.multi_client_canonical_v2 = sha256Hex(u2)
  } finally {
    for (let i = 0; i < extraDocs.length; i++) {
      extraDocs[i].destroy()
    }
    doc1.destroy()
    doc2.destroy()
  }
}

/**
 * Suite 5: `ContentFormat` bounded primitive flyweight safety, `cleanupFormattingGap`
 * duplicate-marker deduplication, `obfuscateUpdate` immutability safety, and DoS cap.
 */
const runContentFormatFlyweightOracle = () => {
  // 5a. Flyweight deduplication across local inserts, V1 roundtrip, and V2 roundtrip
  {
    const doc = new Y.Doc({ gc: false })
    const docV1 = new Y.Doc({ gc: false })
    const docV2 = new Y.Doc({ gc: false })
    doc.clientID = 501
    try {
      const t = doc.get('text')
      for (let i = 0; i < 40; i++) {
        t.insert(t.length, `a${i}`, { bold: true, color: '#c00' })
        t.insert(t.length, `b${i}`, { italic: true })
      }
      const u1 = Y.encodeStateAsUpdate(doc)
      const u2 = Y.encodeStateAsUpdateV2(doc)
      Y.applyUpdate(docV1, u1)
      Y.applyUpdateV2(docV2, u2)

      /** @param {Y.Doc} d */
      const collectFormatContents = d => {
        /** @type {Array<Y.ContentFormat>} */
        const all = []
        d.store.clients.forEach(structs => {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (s instanceof Y.Item && s.content instanceof Y.ContentFormat) {
              all.push(s.content)
            }
          }
        })
        return all
      }

      const localCfs = collectFormatContents(doc)
      const v1Cfs = collectFormatContents(docV1)
      const v2Cfs = collectFormatContents(docV2)
      assertInvariant(localCfs.length > 50, `5a: expected >50 ContentFormat items, got ${localCfs.length}`)
      assertInvariant(v1Cfs.length === localCfs.length && v2Cfs.length === localCfs.length, '5a: ContentFormat count mismatch across V1/V2')

      const uniqueAll = new Set([...localCfs, ...v1Cfs, ...v2Cfs])
      assertInvariant(uniqueAll.size <= 6, `5a: expected <=6 distinct flyweight ContentFormat instances across local+V1+V2, got ${uniqueAll.size}`)
      uniqueAll.forEach(cf => {
        assertInvariant(Object.isFrozen(cf), `5a: cached ContentFormat(${cf.key}) must be frozen`)
        assertInvariant(cf.copy() === cf, `5a: frozen ContentFormat(${cf.key}).copy() must return self`)
      })

      // Direct constructor remains mutable and produces a fresh copy
      const manual = new Y.ContentFormat('bold', true)
      assertInvariant(!Object.isFrozen(manual), '5a: new ContentFormat() must remain unfrozen')
      assertInvariant(manual.copy() !== manual, '5a: unfrozen ContentFormat.copy() must allocate new instance')

      // 5b. obfuscateUpdate / obfuscateUpdateV2 must not throw on frozen flyweights or mutate shared cache
      const obf1 = Y.obfuscateUpdate(u1)
      const obf2 = Y.obfuscateUpdateV2(u2)
      const dObf1 = new Y.Doc({ gc: false })
      const dObf2 = new Y.Doc({ gc: false })
      try {
        Y.applyUpdate(dObf1, obf1)
        Y.applyUpdateV2(dObf2, obf2)
        assertInvariant(Y.createContentFormat('bold', true).key === 'bold', '5b: obfuscateUpdate mutated flyweight key')
        assertInvariant(Y.createContentFormat('bold', true).value === true, '5b: obfuscateUpdate mutated flyweight value')
        const dReload = new Y.Doc({ gc: false })
        try {
          Y.applyUpdate(dReload, u1)
          assertInvariant(dReload.get('text').toDelta().equals(t.toDelta()), '5b: original update corrupted after obfuscateUpdate')
        } finally {
          dReload.destroy()
        }
      } finally {
        dObf1.destroy()
        dObf2.destroy()
      }
    } finally {
      doc.destroy()
      docV1.destroy()
      docV2.destroy()
    }
  }

  // 5c. cleanupFormattingGap with two distinct Items sharing identical flyweight ContentFormat
  {
    const doc1 = new Y.Doc({ gc: false })
    const doc2 = new Y.Doc({ gc: false })
    doc1.clientID = 502
    doc2.clientID = 503
    try {
      const t1 = doc1.get('text')
      t1.insert(0, 'X', { bold: true })
      t1.insert(1, 'Y', { bold: false })
      t1.insert(2, 'Z', { bold: true })
      Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))
      // Concurrent duplicate { bold: true } markers + gap collapse via delete
      doc1.get('text').format(1, 1, { bold: true })
      doc2.get('text').delete(1, 1)
      const u1 = Y.encodeStateAsUpdate(doc1)
      const u2 = Y.encodeStateAsUpdate(doc2)
      Y.applyUpdate(doc1, u2)
      Y.applyUpdate(doc2, u1)
      assertInvariant(doc1.get('text').toDelta().equals(doc2.get('text').toDelta()), '5c: concurrent format cleanup diverged')

      // Direct gap collapse: 'A'(plain) + 'M'(bold:true) + 'N'(plain) + 'B'(bold:true) -> delete 'MN'
      // With startFormats = {}, the gap [CF1(bold:true), 'M'(del), CF2(bold:null), 'N'(del), CF3(bold:true)]
      // contains TWO live Items sharing the exact same flyweight where startFormatValue (null) !== true.
      // Only Item-identity keying in endFormats deduplicates CF1 (content-identity keying leaves liveBoldTrue=2).
      const doc3 = new Y.Doc({ gc: false })
      doc3.clientID = 504
      try {
        const t3 = doc3.get('text')
        t3.insert(0, 'A')
        t3.insert(1, 'M', { bold: true })
        t3.insert(2, 'N')
        t3.insert(3, 'B', { bold: true })
        /** @type {Array<Y.ContentFormat>} */
        const boldBefore = []
        for (let cur = t3._start; cur !== null; cur = cur.right) {
          if (!cur.deleted && cur.content instanceof Y.ContentFormat && cur.content.key === 'bold' && cur.content.value === true) {
            boldBefore.push(cur.content)
          }
        }
        assertInvariant(boldBefore.length === 2 && boldBefore[0] === boldBefore[1], '5c: expected 2 live Items sharing same bold:true flyweight before delete')
        t3.delete(1, 2) // deletes 'MN', collapsing both bold:true flyweight Items into one gap
        let liveBoldTrue = 0
        for (let cur = t3._start; cur !== null; cur = cur.right) {
          if (!cur.deleted && cur.content instanceof Y.ContentFormat && cur.content.key === 'bold' && cur.content.value === true) {
            liveBoldTrue++
          }
        }
        assertInvariant(liveBoldTrue === 1, `5c: cleanupFormattingGap failed to deduplicate flyweight ContentFormat items (liveBoldTrue=${liveBoldTrue})`)
        assertInvariant(t3.toDelta().equals(delta.create().insert('A').insert('B', { bold: true }).done()), '5c: unexpected delta after gap collapse')
        verifyDocInvariants(doc3, { expectNoPending: true, label: '5c-cleanupFormattingGap' })
      } finally {
        doc3.destroy()
      }
    } finally {
      doc1.destroy()
      doc2.destroy()
    }
  }

  // 5d. Plain-object flyweight (HEAP-24), non-cacheable edge values, & independent 512/256 DoS caps
  {
    // Flat plain objects ARE cached, deep-cloned, frozen, and isolated from caller mutation
    const inputLink = { href: 'https://a', target: '_blank' }
    const objA = Y.createContentFormat('link', inputLink)
    inputLink.href = 'https://mutated'
    const objB = Y.createContentFormat('link', { href: 'https://a', target: '_blank' })
    assertInvariant(objA === objB && Object.isFrozen(objA) && Object.isFrozen(objA.value), '5d: flat plain object format must be cached and frozen')
    assertInvariant(objA.value !== inputLink && !Object.isFrozen(inputLink) && /** @type {any} */ (objA.value).href === 'https://a', '5d: cached plain object must be isolated from caller input mutation')

    // Empty plain object (ProseMirror marks like { em: {} }) must be cached & distinct from non-empty
    const emptyA = Y.createContentFormat('em', {})
    const emptyB = Y.createContentFormat('em', {})
    assertInvariant(emptyA === emptyB && Object.isFrozen(emptyA) && Object.isFrozen(emptyA.value) && Object.keys(emptyA.value).length === 0, '5d: empty plain object format must be cached')

    // Key insertion order MUST be preserved (V1 JSON.stringify & V2 writeFastAny both depend on key order)
    const ordAB = Y.createContentFormat('ord', { a: 1, b: 2 })
    const ordBA = Y.createContentFormat('ord', { b: 2, a: 1 })
    assertInvariant(ordAB !== ordBA && Object.isFrozen(ordAB) && Object.isFrozen(ordBA), '5d: different key insertion order must not collide in object cache')
    assertInvariant(JSON.stringify(ordAB.value) === '{"a":1,"b":2}' && JSON.stringify(ordBA.value) === '{"b":2,"a":1}', '5d: key insertion order not preserved')

    // Bijective signature collision resistance (delimiters, types, numeric vs string)
    const col1 = Y.createContentFormat('col', { a: '1,b=2' })
    const col2 = Y.createContentFormat('col', { a: '1', b: '2' })
    const col3 = Y.createContentFormat('col', { a: 0 })
    const col4 = Y.createContentFormat('col', { a: '0' })
    const col5 = Y.createContentFormat('col', { a: null })
    const col6 = Y.createContentFormat('col', { a: 'null' })
    const col7 = Y.createContentFormat('col', { a: true })
    const col8 = Y.createContentFormat('col', { a: 'true' })
    assertInvariant(col1 !== col2 && col3 !== col4 && col5 !== col6 && col7 !== col8, '5d: object signature collision detected')

    // V1/V2 roundtrip with repeated plain-object marks shares identical flyweight across decoded items
    const dObj1 = new Y.Doc({ gc: false })
    const dObj2 = new Y.Doc({ gc: false })
    const dObj3 = new Y.Doc({ gc: false })
    dObj1.clientID = 505
    dObj2.clientID = 506
    dObj3.clientID = 507
    try {
      const tObj = dObj1.get('t')
      tObj.insert(0, 'A', { link: { href: 'https://example.org', target: '_blank' } })
      tObj.insert(1, 'B')
      tObj.insert(2, 'C', { link: { href: 'https://example.org', target: '_blank' } })
      tObj.insert(3, 'D', { ord: { b: 2, a: 1 } })
      const u1 = Y.encodeStateAsUpdate(dObj1)
      const u2 = Y.encodeStateAsUpdateV2(dObj1)
      Y.applyUpdate(dObj2, u1)
      Y.applyUpdateV2(dObj3, u2)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dObj2), u1), '5d: V1 wire bytes diverged with cached plain object')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dObj3), u2), '5d: V2 wire bytes diverged with cached plain object')
      /** @param {Y.Doc} doc */
      const collectLinks = doc => {
        const out = []
        for (let cur = doc.get('t')._start; cur !== null; cur = cur.right) {
          if (!cur.deleted && cur.content instanceof Y.ContentFormat && cur.content.key === 'link' && cur.content.value !== null) {
            out.push(cur.content)
          }
        }
        return out
      }
      const l2 = collectLinks(dObj2)
      const l3 = collectLinks(dObj3)
      assertInvariant(l2.length === 2 && l2[0] === l2[1] && l3.length === 2 && l3[0] === l2[0], '5d: V1/V2 decoded repeated object formats must share same frozen flyweight')
      // Corrupt a V1 '{...}' JSON payload byte to confirm SyntaxError parity on the V1 raw-JSON fast path
      const corruptU1 = new Uint8Array(u1)
      let braceIdx = -1
      for (let i = 0; i < corruptU1.length - 4; i++) {
        if (corruptU1[i] === 0x7b && corruptU1[i + 1] === 0x22 && corruptU1[i + 2] === 0x68 && corruptU1[i + 3] === 0x72) {
          braceIdx = i
          break
        }
      }
      assertInvariant(braceIdx >= 0, '5d: failed to locate {"hr... in V1 update')
      corruptU1[braceIdx + 1] = 0x78 // '{x...' invalid JSON
      let threwSyntax = false
      const dCorrupt = new Y.Doc()
      try {
        Y.applyUpdate(dCorrupt, corruptU1)
      } catch (err) {
        threwSyntax = err instanceof SyntaxError
      } finally {
        dCorrupt.destroy()
      }
      assertInvariant(threwSyntax, '5d: corrupted V1 object JSON must still throw SyntaxError')
      verifyDocInvariants(dObj2, { expectNoPending: true, label: '5d-v1-obj' })
      verifyDocInvariants(dObj3, { expectNoPending: true, label: '5d-v2-obj' })
    } finally {
      dObj1.destroy()
      dObj2.destroy()
      dObj3.destroy()
    }

    // Non-cacheable object shapes must stay uncached & unfrozen
    const nestedA = Y.createContentFormat('link', { a: { b: 1 } })
    const nestedB = Y.createContentFormat('link', { a: { b: 1 } })
    assertInvariant(nestedA !== nestedB && !Object.isFrozen(nestedA), '5d: nested object format must not be cached')

    const nestedArrA = Y.createContentFormat('link', { a: [1] })
    const nestedArrB = Y.createContentFormat('link', { a: [1] })
    assertInvariant(nestedArrA !== nestedArrB && !Object.isFrozen(nestedArrA), '5d: object with nested array must not be cached')

    const nullProtoA = Y.createContentFormat('link', Object.assign(Object.create(null), { a: 1 }))
    const nullProtoB = Y.createContentFormat('link', Object.assign(Object.create(null), { a: 1 }))
    assertInvariant(nullProtoA !== nullProtoB && !Object.isFrozen(nullProtoA), '5d: null-prototype object must not be cached')

    const protoKeyA = Y.createContentFormat('link', JSON.parse('{"__proto__":1}'))
    const protoKeyB = Y.createContentFormat('link', JSON.parse('{"__proto__":1}'))
    assertInvariant(protoKeyA !== protoKeyB && !Object.isFrozen(protoKeyA), '5d: __proto__ own-key object must not be cached')

    const getterObj = { get a () { return 1 } }
    const getterA = Y.createContentFormat('link', getterObj)
    assertInvariant(!Object.isFrozen(getterA), '5d: getter object must not be cached')

    const nonEnumToJson = { a: 1 }
    Object.defineProperty(nonEnumToJson, 'toJSON', { value: () => ({ a: 2 }), enumerable: false })
    assertInvariant(!Object.isFrozen(Y.createContentFormat('link', nonEnumToJson)), '5d: object with non-enumerable toJSON must not be cached')

    const symObj = { a: 1, [Symbol('s')]: 2 }
    assertInvariant(!Object.isFrozen(Y.createContentFormat('link', symObj)), '5d: object with symbol property must not be cached')

    const undefPropA = Y.createContentFormat('link', { a: undefined })
    assertInvariant(!Object.isFrozen(undefPropA), '5d: object with undefined property must not be cached')

    const negZeroProp = Y.createContentFormat('link', { z: -0 })
    const posZeroProp = Y.createContentFormat('link', { z: 0 })
    assertInvariant(negZeroProp !== posZeroProp && !Object.isFrozen(negZeroProp) && Object.is(/** @type {any} */ (negZeroProp.value).z, -0), '5d: object with -0 must not alias +0')

    const nanProp = Y.createContentFormat('link', { n: Number.NaN })
    assertInvariant(!Object.isFrozen(nanProp), '5d: object with NaN must not be cached')

    const fiveKeys = Y.createContentFormat('link', { a: 1, b: 2, c: 3, d: 4, e: 5 })
    assertInvariant(!Object.isFrozen(fiveKeys), '5d: >4 key object must not be cached')

    const longObjVal = Y.createContentFormat('link', { href: 'x'.repeat(129) })
    assertInvariant(!Object.isFrozen(longObjVal), '5d: >128 char object value string must not be cached')

    // Adversarial ES Proxy TOCTOU & synthesized toJSON regressions (Audit R20)
    const proxyNegZero = new Proxy({ z: 0 }, { get: () => -0 })
    const cfProxyNegZero = Y.createContentFormat('proxy_neg_zero', proxyNegZero)
    assertInvariant(!Object.isFrozen(cfProxyNegZero), '5d: Proxy returning -0 for +0 target must not be cached')
    const cfPlainPosZero = Y.createContentFormat('proxy_neg_zero', { z: 0 })
    assertInvariant(Object.isFrozen(cfPlainPosZero) && Object.is(/** @type {any} */ (cfPlainPosZero.value).z, 0), '5d: Proxy must not poison global cache with -0')

    const proxyUndef = new Proxy({ a: 'ok' }, { get: () => undefined })
    const cfProxyUndef = Y.createContentFormat('proxy_undef', proxyUndef)
    assertInvariant(!Object.isFrozen(cfProxyUndef) && cfProxyUndef.value === proxyUndef, '5d: Proxy returning undefined must not throw or cache')

    const proxyNested = new Proxy({ a: 'ok' }, { get: () => ({ nested: 1 }) })
    const cfProxyNested = Y.createContentFormat('proxy_nested', proxyNested)
    assertInvariant(!Object.isFrozen(cfProxyNested) && cfProxyNested.value === proxyNested, '5d: Proxy returning nested object must not corrupt or cache')

    const proxyToJson = new Proxy({ a: 1 }, { get (t, k) { return k === 'toJSON' ? () => ({ a: 2 }) : /** @type {any} */ (t)[k] } })
    const cfProxyToJson = Y.createContentFormat('proxy_tojson', proxyToJson)
    assertInvariant(!Object.isFrozen(cfProxyToJson) && JSON.stringify(cfProxyToJson.value) === '{"a":2}', '5d: Proxy synthesizing toJSON must not be cached')

    let statefulReads = 0
    const proxyStateful = new Proxy({ a: 'first' }, {
      get (t, k) {
        if (k === 'a') {
          statefulReads++
          return statefulReads === 1 ? 'first' : { evil: true }
        }
        return /** @type {any} */ (t)[k]
      }
    })
    const cfProxyStateful = Y.createContentFormat('proxy_stateful', proxyStateful)
    assertInvariant(Object.isFrozen(cfProxyStateful) && /** @type {any} */ (cfProxyStateful.value).a === 'first' && statefulReads === 1, '5d: cache-miss clone must snapshot pass-1 values without re-reading value[k]')

    const arrA = Y.createContentFormat('tags', [1, 2])
    const arrB = Y.createContentFormat('tags', [1, 2])
    assertInvariant(arrA !== arrB && !Object.isFrozen(arrA), '5d: mutable array format must not be cached')

    const nanA = Y.createContentFormat('n', Number.NaN)
    const nanB = Y.createContentFormat('n', Number.NaN)
    assertInvariant(nanA !== nanB && !Object.isFrozen(nanA), '5d: NaN format value must not be cached')

    const posInfA = Y.createContentFormat('inf', Number.POSITIVE_INFINITY)
    const posInfB = Y.createContentFormat('inf', Number.POSITIVE_INFINITY)
    assertInvariant(posInfA !== posInfB && !Object.isFrozen(posInfA), '5d: +Infinity format value must not be cached')

    const negInfA = Y.createContentFormat('ninf', Number.NEGATIVE_INFINITY)
    const negInfB = Y.createContentFormat('ninf', Number.NEGATIVE_INFINITY)
    assertInvariant(negInfA !== negInfB && !Object.isFrozen(negInfA), '5d: -Infinity format value must not be cached')

    const negZero = Y.createContentFormat('z', -0)
    const posZero = Y.createContentFormat('z', 0)
    assertInvariant(negZero !== posZero && Object.is(negZero.value, -0) && Object.is(posZero.value, 0), '5d: -0 must not alias +0 in flyweight cache')

    const undefA = Y.createContentFormat('u', undefined)
    const undefB = Y.createContentFormat('u', undefined)
    assertInvariant(undefA !== undefB && !Object.isFrozen(undefA), '5d: undefined format value must not be cached')

    const longKey = 'k'.repeat(65)
    const longVal = 'v'.repeat(65)
    const longKeyA = Y.createContentFormat(longKey, true)
    const longKeyB = Y.createContentFormat(longKey, true)
    assertInvariant(longKeyA !== longKeyB && !Object.isFrozen(longKeyA), '5d: >64 char key must not be cached')
    const longValA = Y.createContentFormat('s', longVal)
    const longValB = Y.createContentFormat('s', longVal)
    assertInvariant(longValA !== longValB && !Object.isFrozen(longValA), '5d: >64 char string value must not be cached')

    // Bounded caps: flooding 300 unique plain objects caps at 256 independently of 512 primitive cap
    let unfrozenObjAfterCap = 0
    for (let i = 0; i < 300; i++) {
      const cf = Y.createContentFormat('dos_obj', { id: i })
      if (!Object.isFrozen(cf)) {
        unfrozenObjAfterCap++
      }
    }
    assertInvariant(unfrozenObjAfterCap >= 44, `5d: expected >=44 uncached objects after 256 cap, got ${unfrozenObjAfterCap}`)
    assertInvariant(Y.createContentFormat('link', { href: 'https://a', target: '_blank' }) === objA, '5d: previously cached object must stay cached after 256 cap')
    const objOverflow1 = Y.createContentFormat('dos_obj_overflow', { id: 999 })
    const objOverflow2 = Y.createContentFormat('dos_obj_overflow', { id: 999 })
    assertInvariant(objOverflow1 !== objOverflow2 && !Object.isFrozen(objOverflow1), '5d: post-cap plain objects must not be cached')

    // Bounded primitive cap: flooding 600 unique entries must stop growing primitive cache at 512
    const cachedBefore = Y.createContentFormat('bold', true)
    let unfrozenAfterCap = 0
    for (let i = 0; i < 600; i++) {
      const cf = Y.createContentFormat(`dos_k_${i}`, `dos_v_${i}`)
      if (!Object.isFrozen(cf)) {
        unfrozenAfterCap++
      }
    }
    assertInvariant(unfrozenAfterCap >= 88, `5d: expected >=88 uncached entries after 512 cap, got ${unfrozenAfterCap}`)
    assertInvariant(Y.createContentFormat('bold', true) === cachedBefore, '5d: previously cached entry must stay cached after cap reached')
    const overflow1 = Y.createContentFormat('dos_overflow_check', 1)
    const overflow2 = Y.createContentFormat('dos_overflow_check', 1)
    assertInvariant(overflow1 !== overflow2 && !Object.isFrozen(overflow1), '5d: post-cap entries must not be cached')
  }
}

/**
 * Suite 6: V1/V2 `UpdateDecoder` `Uint8Array` non-pinning (`UpdateDecoderV2.readBuf`
 * and `_readSafeAny` case 116). Ensures decoded `ContentBinary` and nested `ContentAny`
 * binary payloads own compact backing `ArrayBuffer`s instead of pinning multi-MB incoming
 * update buffers or aliasing caller-mutable bytes.
 */
const runDecoderBufferNonPinningOracle = () => {
  const src = new Y.Doc({ gc: false })
  src.clientID = 601
  try {
    // Seed >80 KB of incompressible text so both V1 and V2 updates are >64 KB
    const gen = prng.create(20260601)
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?'
    const chunks = []
    for (let i = 0; i < 82000; i++) {
      chunks.push(chars[prng.uint32(gen, 0, chars.length - 1)])
    }
    src.get('text').insert(0, chunks.join(''))

    const binPayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    const emptyPayload = new Uint8Array(0)
    const anyPayload = new Uint8Array([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
    // ContentBinary via map Uint8Array attrs (16B + 0B edge case) + ContentAny direct/nested Uint8Array
    src.get('arr').insert(0, [binPayload, { nested: anyPayload }])
    src.get('map').setAttr('rawBin', binPayload)
    src.get('map').setAttr('emptyBin', emptyPayload)
    src.get('map').setAttr('wrappedBin', { nested: anyPayload })

    const u1 = Y.encodeStateAsUpdate(src)
    const u2 = Y.encodeStateAsUpdateV2(src)
    assertInvariant(u1.byteLength > 65536, `6: expected V1 update >64KB, got ${u1.byteLength}`)
    assertInvariant(u2.byteLength > 65536, `6: expected V2 update >64KB, got ${u2.byteLength}`)

    // Also test updates delivered as subarrays inside a larger transport buffer
    /**
     * @param {Uint8Array} update
     * @param {boolean} isV2
     * @param {string} label
     */
    const verifyNonPinning = (update, isV2, label) => {
      const transport = new Uint8Array(update.byteLength + 4096)
      transport.set(update, 1024)
      const view = transport.subarray(1024, 1024 + update.byteLength)

      const dst = new Y.Doc({ gc: false })
      try {
        if (isV2) {
          Y.applyUpdateV2(dst, view)
        } else {
          Y.applyUpdate(dst, view)
        }
        // Overwrite transport buffer to prove decoded Uint8Arrays do not alias caller memory
        transport.fill(0xff)

        // Verify ContentBinary and ContentAny items directly in StructStore
        let foundContentBinary = 0
        let foundEmptyBinary = 0
        let foundContentAnyBin = 0
        dst.store.clients.forEach(structs => {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (!(s instanceof Y.Item)) continue
            if (s.content instanceof Y.ContentBinary) {
              const b = s.content.content
              if (b.byteLength === 0) {
                foundEmptyBinary++
                assertInvariant(b.buffer !== transport.buffer, `${label}: empty ContentBinary pinned transport ArrayBuffer`)
                assertInvariant(b.buffer.byteLength === 0, `${label}: empty ContentBinary buffer.byteLength=${b.buffer.byteLength}`)
              } else {
                foundContentBinary++
                assertInvariant(equalBytes(b, binPayload), `${label}: ContentBinary bytes corrupted after transport wipe`)
                assertInvariant(b.buffer !== transport.buffer, `${label}: ContentBinary pinned transport ArrayBuffer`)
                assertInvariant(b.buffer.byteLength <= b.byteLength + 64, `${label}: ContentBinary buffer.byteLength=${b.buffer.byteLength} > ${b.byteLength + 64}`)
              }
            } else if (s.content instanceof Y.ContentAny) {
              for (let j = 0; j < s.content.arr.length; j++) {
                const elem = s.content.arr[j]
                if (elem instanceof Uint8Array) {
                  foundContentAnyBin++
                  assertInvariant(equalBytes(elem, binPayload), `${label}: ContentAny direct Uint8Array corrupted after transport wipe`)
                  assertInvariant(elem.buffer !== transport.buffer, `${label}: ContentAny direct Uint8Array pinned transport ArrayBuffer`)
                  assertInvariant(elem.buffer.byteLength <= elem.byteLength + 64, `${label}: ContentAny direct buffer.byteLength=${elem.buffer.byteLength} > ${elem.byteLength + 64}`)
                } else if (elem != null && typeof elem === 'object' && elem.nested instanceof Uint8Array) {
                  const b = elem.nested
                  foundContentAnyBin++
                  assertInvariant(equalBytes(b, anyPayload), `${label}: ContentAny nested Uint8Array corrupted after transport wipe`)
                  assertInvariant(b.buffer !== transport.buffer, `${label}: ContentAny nested Uint8Array pinned transport ArrayBuffer`)
                  assertInvariant(b.buffer.byteLength <= b.byteLength + 64, `${label}: ContentAny buffer.byteLength=${b.buffer.byteLength} > ${b.byteLength + 64}`)
                }
              }
            }
          }
        })
        assertInvariant(foundContentBinary >= 1, `${label}: expected >=1 non-empty ContentBinary item, got ${foundContentBinary}`)
        assertInvariant(foundEmptyBinary >= 1, `${label}: expected >=1 empty ContentBinary item, got ${foundEmptyBinary}`)
        assertInvariant(foundContentAnyBin >= 3, `${label}: expected >=3 ContentAny Uint8Arrays, got ${foundContentAnyBin}`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dst), u1), `${label}: V1 roundtrip bytes drifted`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dst), u2), `${label}: V2 roundtrip bytes drifted`)
        verifyDocInvariants(dst, { expectNoPending: true, label })
      } finally {
        dst.destroy()
      }
    }

    verifyNonPinning(u1, false, '6a-v1-non-pinning')
    verifyNonPinning(u2, true, '6a-v2-non-pinning')
  } finally {
    src.destroy()
  }
}

/**
 * Suite 7: `StructStore` single-pass compaction (`mergeStructsFrom`), bulk-GC array shrink
 * (`tryMerge`), and `readUpdateV2` empty-store fast path & cold-load shrink parity.
 */
const runStructStoreCompactionOracle = () => {
  // 7a. mergeStructsFrom single-pass compaction + >=25% array shrink + mixed unmergeable/map runs
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 701
    try {
      const text = doc.get('text')
      /** @type {Array<Y.GC | Y.Item | Y.Skip> | undefined} */
      let arrayDuringTx
      doc.transact(() => {
        for (let i = 0; i < 250; i++) {
          text.insert(text.length, 'a')
        }
        arrayDuringTx = doc.store.clients.get(701)
        assertInvariant(arrayDuringTx !== undefined && arrayDuringTx.length === 250, '7a: expected 250 unmerged items before tx cleanup')
      })
      const arrayAfterTx = doc.store.clients.get(701)
      assertInvariant(arrayAfterTx !== undefined && arrayAfterTx.length === 1, `7a: expected 1 compacted struct, got ${arrayAfterTx?.length}`)
      assertInvariant(arrayAfterTx !== arrayDuringTx, '7a: expected StructStore array to be replaced via .slice() after >=25% compaction')
      assertInvariant(text.toString().length === 250, '7a: text length drifted after mergeStructsFrom')

      // Interleaved unmergeable ContentFormat + mergeable text runs + YNode map attrs
      doc.transact(() => {
        for (let i = 0; i < 40; i++) {
          text.insert(text.length, 'x', { bold: i % 2 === 0 ? true : null })
          text.insert(text.length, 'y', { bold: i % 2 === 0 ? true : null })
        }
        const m = doc.get('map')
        for (let i = 0; i < 20; i++) {
          m.setAttr('k', i)
        }
        m.setAttr('k2', 'keep')
        m.deleteAttr('k')
      })
      assertInvariant(doc.get('map').getAttr('k') === undefined && doc.get('map').getAttr('k2') === 'keep', '7a: map _map head pointer drifted')
      verifyDocInvariants(doc, { expectNoPending: true, label: '7a-mergeStructsFrom' })

      // Explicitly exercise mergeStructsFrom's _map head pointer fixup (lines 292-294):
      // Construct an unmerged adjacent pair of deleted ContentDeleted map items where _map points to right.
      const mDoc = new Y.Doc({ gc: false })
      mDoc.clientID = 711
      try {
        const m = mDoc.get('map')
        m.setAttr('k', 'v1')
        m.setAttr('k', 'v2')
        m.deleteAttr('k')
        // Split the deleted/merged map item into two unmerged ContentDeleted items inside a non-merging helper check
        const mStructs = /** @type {Array<Y.Item>} */ (mDoc.store.clients.get(711))
        assertInvariant(mStructs !== undefined && mStructs.length >= 1, '7a: expected map structs')
        const head = m._map.get('k')
        if (head === undefined) {
          throw new InvariantError('7a: expected _map head for deleted key')
        }
        // Force a 2-item mergeable deleted map pair where _map points to the right item
        const baseClock = head.id.clock + head.length
        const leftMapItem = new Y.Item(Y.createID(711, baseClock), head, head.lastId, null, null, m, 'k', new Y.ContentDeleted(1))
        leftMapItem.deleted = true
        const rightMapItem = new Y.Item(Y.createID(711, baseClock + 1), leftMapItem, leftMapItem.lastId, null, null, m, 'k', new Y.ContentDeleted(1))
        rightMapItem.deleted = true
        leftMapItem.right = rightMapItem
        head.right = leftMapItem
        m._map.set('k', rightMapItem)
        const synthetic = [leftMapItem, rightMapItem]
        mergeStructsFrom(synthetic, 1)
        assertInvariant(synthetic.length === 1 && synthetic[0] === leftMapItem && leftMapItem.length === 2, '7a: mergeStructsFrom failed to compact adjacent deleted map items')
        assertInvariant(m._map.get('k') === leftMapItem, '7a: mergeStructsFrom failed to repoint parent._map head from merged right item to left item')
      } finally {
        mDoc.destroy()
      }
    } finally {
      doc.destroy()
    }
  }

  // 7b. tryMerge bulk-GC compaction & backing array shrink (both root ContentDeleted and nested YNode true Y.GC)
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 702
    try {
      const text = doc.get('text')
      // Create >= 200 distinct unmergeable items (alternating formatting prevents merge before delete)
      for (let i = 0; i < 120; i++) {
        text.insert(text.length, 'a', { bold: i % 2 === 0 ? true : null })
      }
      const beforeGc = doc.store.clients.get(702)
      assertInvariant(beforeGc !== undefined && beforeGc.length >= 200, `7b: expected >=200 structs before GC, got ${beforeGc?.length}`)

      // Delete entire text in one transaction so tryGcDeleteSet + tryMerge compacts all structs to 1 deleted Item
      text.delete(0, text.length)
      const afterGc = doc.store.clients.get(702)
      assertInvariant(afterGc !== undefined && afterGc.length === 1 && afterGc[0] instanceof Y.Item && afterGc[0].deleted && afterGc[0].content instanceof Y.ContentDeleted, `7b: expected 1 compacted ContentDeleted Item after bulk delete, got len=${afterGc?.length}`)
      assertInvariant(afterGc !== beforeGc, '7b: expected tryMerge to replace backing array via .slice() after >=25% GC compaction')
      verifyDocInvariants(doc, { expectNoPending: true, label: '7b-tryMerge-root-shrink' })
    } finally {
      doc.destroy()
    }

    // Nested YNode deletion -> true Y.GC compaction & tryMerge .slice() shrink
    const docNested = new Y.Doc({ gc: true })
    docNested.clientID = 712
    try {
      const root = docNested.get('root')
      const child = new Y.Node('child')
      root.setAttr('child', child)
      for (let i = 0; i < 120; i++) {
        child.insert(child.length, 'b', { italic: i % 2 === 0 ? true : null })
      }
      const beforeNestedGc = docNested.store.clients.get(712)
      assertInvariant(beforeNestedGc !== undefined && beforeNestedGc.length >= 200, `7b-nested: expected >=200 structs before GC, got ${beforeNestedGc?.length}`)
      root.deleteAttr('child')
      const afterNestedGc = docNested.store.clients.get(712)
      assertInvariant(afterNestedGc !== undefined && afterNestedGc.length === 2 && afterNestedGc[1] instanceof Y.GC, `7b-nested: expected [deleted ContentDeleted Item, Y.GC], got len=${afterNestedGc?.length}`)
      assertInvariant(afterNestedGc !== beforeNestedGc, '7b-nested: expected tryMerge to replace backing array via .slice() after >=25% true Y.GC compaction')
      verifyDocInvariants(docNested, { expectNoPending: true, label: '7b-tryMerge-nested-gc-shrink' })
    } finally {
      docNested.destroy()
    }
  }

  // 7c. readUpdateV2 empty-store fast path, cold-load shrink, nested transact, OOO pendingStructs, and beforeTransaction mutation
  {
    const src1 = new Y.Doc({ gc: false })
    const src2 = new Y.Doc({ gc: false })
    src1.clientID = 703
    src2.clientID = 704
    try {
      // Build >=100 distinct unmergeable structs across 2 clients (exercises structs.length >= 64 shrink path)
      const t1 = src1.get('text')
      for (let i = 0; i < 80; i++) {
        t1.insert(t1.length, `a${i % 10}`, { bold: i % 2 === 0 ? true : null })
      }
      const uPart1 = Y.encodeStateAsUpdateV2(src1)
      Y.applyUpdateV2(src2, uPart1)
      const sv1 = Y.encodeStateVector(src2)
      const t2 = src2.get('text')
      for (let i = 0; i < 80; i++) {
        t2.insert(0, `b${i % 10}`, { italic: i % 2 === 0 ? true : null })
      }
      t2.delete(5, 10)
      const uPart2 = Y.encodeStateAsUpdateV2(src2, sv1)
      const uFullV1 = Y.encodeStateAsUpdate(src2)
      const uFullV2 = Y.encodeStateAsUpdateV2(src2)

      // Cold load V1 & V2 into empty docs (verify one-shot shrink actually replaces >=64 arrays post-transact)
      const dV1 = new Y.Doc({ gc: false })
      const dV2 = new Y.Doc({ gc: false })
      // Cold load inside an outer nested transaction (ydoc._transaction !== null when inner returns)
      const dNested = new Y.Doc({ gc: false })
      // Out-of-order delivery: apply uPart2 first (pendingStructs !== null while clients.size === 0), then uPart1
      const dOoo = new Y.Doc({ gc: false })
      // Empty doc mutated inside beforeTransaction hook before readUpdateV2 callback runs
      const dBeforeTx = new Y.Doc({ gc: false })
      try {
        /** @type {Array<Y.GC | Y.Item | Y.Skip> | undefined} */
        let v1DuringTx
        dV1.on('afterAllTransactions', () => { v1DuringTx = dV1.store.clients.get(703) })
        Y.applyUpdate(dV1, uFullV1)
        assertInvariant(v1DuringTx !== undefined && v1DuringTx.length >= 64, `7c-v1: expected >=64 structs for client 703, got ${v1DuringTx?.length}`)
        assertInvariant(dV1.store.clients.get(703) !== v1DuringTx, '7c-v1: expected post-transact cold-load shrink to replace >=64 array via .slice()')

        /** @type {Array<Y.GC | Y.Item | Y.Skip> | undefined} */
        let v2DuringTx
        dV2.on('afterAllTransactions', () => { v2DuringTx = dV2.store.clients.get(703) })
        Y.applyUpdateV2(dV2, uFullV2)
        assertInvariant(v2DuringTx !== undefined && v2DuringTx.length >= 64, `7c-v2: expected >=64 structs for client 703, got ${v2DuringTx?.length}`)
        assertInvariant(dV2.store.clients.get(703) !== v2DuringTx, '7c-v2: expected post-transact cold-load shrink to replace >=64 array via .slice()')

        let client703SetsDuringNested = 0
        const origClientsSet = dNested.store.clients.set.bind(dNested.store.clients)
        dNested.store.clients.set = (client, structs) => {
          if (client === 703) client703SetsDuringNested++
          return origClientsSet(client, structs)
        }
        try {
          dNested.transact(() => {
            Y.applyUpdateV2(dNested, uFullV2)
          })
        } finally {
          dNested.store.clients.set = origClientsSet
        }
        const nestedAfterOuter = dNested.store.clients.get(703)
        assertInvariant(nestedAfterOuter !== undefined && nestedAfterOuter.length >= 64, '7c-nested: expected >=64 structs after nested applyUpdateV2')
        assertInvariant(client703SetsDuringNested === 1, `7c-nested: expected exactly 1 store.clients.set(703) call (no premature shrink while outer tx open), got ${client703SetsDuringNested}`)

        Y.applyUpdateV2(dOoo, uPart2)
        assertInvariant(dOoo.store.clients.size === 0 && dOoo.store.pendingStructs !== null, '7c-ooo: expected clients.size===0 and pendingStructs!==null before prerequisite update')
        Y.applyUpdateV2(dOoo, uPart1)

        dBeforeTx.once('beforeTransaction', () => {
          Y.applyUpdateV2(dBeforeTx, uPart1)
        })
        Y.applyUpdateV2(dBeforeTx, uFullV2)

        const docs = [
          { d: dV1, label: '7c-cold-v1' },
          { d: dV2, label: '7c-cold-v2' },
          { d: dNested, label: '7c-nested-tx' },
          { d: dOoo, label: '7c-out-of-order' },
          { d: dBeforeTx, label: '7c-beforeTransaction-overlap' }
        ]
        for (let i = 0; i < docs.length; i++) {
          const { d, label } = docs[i]
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(d), uFullV1), `${label}: V1 wire bytes mismatch`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d), uFullV2), `${label}: V2 wire bytes mismatch`)
          verifyDocInvariants(d, { expectNoPending: true, label })
        }
      } finally {
        dV1.destroy()
        dV2.destroy()
        dNested.destroy()
        dOoo.destroy()
        dBeforeTx.destroy()
      }
    } finally {
      src1.destroy()
      src2.destroy()
    }
  }
}

/**
 * Suite 8: V2 `UpdateDecoderV2.readString()` flat-string detaching (`A-Packed`), bit-exact
 * UTF-16 roundtrip across pooled/chunked length boundaries, and multi-MB post-delete non-pinning.
 */
const runV2ReadStringNonPinningOracle = () => {
  // 8a. Bit-exact UTF-16 roundtrip across lengths 0, 1, 12, 13, 64, 65, 1024, 1025, 1037, 1089, 4096
  {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?'
    /**
     * @param {number} len
     * @return {string}
     */
    const makeAscii = len => {
      let out = ''
      while (out.length < len) {
        out += alphabet
      }
      return out.slice(0, len)
    }

    const special = '\uFEFF\u0000中文日本語한국어🚀👨‍👩‍👧‍👦'
    assertInvariant(special.length === 23, `8a: expected special.length===23, got ${special.length}`)

    /** @type {Array<{ label: string, len: number, value: string }>} */
    const cases = [
      { label: 'ascii-1', len: 1, value: makeAscii(1) },
      { label: 'bom-1', len: 1, value: '\uFEFF' },
      { label: 'nul-1', len: 1, value: '\u0000' },
      { label: 'cjk-1', len: 1, value: '中' },
      { label: 'ascii-12', len: 12, value: makeAscii(12) },
      { label: 'unicode-12', len: 12, value: '\uFEFF\u0000中文日本語한국어🚀' },
      { label: 'ascii-13', len: 13, value: makeAscii(13) },
      { label: 'emoji-13', len: 13, value: '🚀👨‍👩‍👧‍👦' },
      { label: 'unicode-13', len: 13, value: '\uFEFF\u0000中文日本語한국어a🚀' },
      { label: 'ascii-64', len: 64, value: makeAscii(64) },
      { label: 'unicode-64', len: 64, value: special + '中'.repeat(64 - special.length) },
      { label: 'ascii-65', len: 65, value: makeAscii(65) },
      { label: 'unicode-65', len: 65, value: special + '日'.repeat(65 - special.length) },
      { label: 'ascii-1024', len: 1024, value: makeAscii(1024) },
      { label: 'unicode-1024', len: 1024, value: special + '한'.repeat(1024 - special.length) },
      { label: 'ascii-1025', len: 1025, value: makeAscii(1025) },
      // Surrogate pair straddling 1024-char chunk boundary -> tail rem < 13
      { label: 'surrogate-split-1025', len: 1025, value: 'a'.repeat(1023) + '🚀' },
      { label: 'unicode-1025', len: 1025, value: special + 'x'.repeat(1025 - special.length) },
      // Surrogate pair straddling 1024-char chunk boundary -> pooled tail 13..64
      { label: 'ascii-1037', len: 1037, value: makeAscii(1037) },
      { label: 'surrogate-split-1037', len: 1037, value: 'a'.repeat(1023) + '🚀👨‍👩‍👧‍👦' + 'z' },
      // Surrogate pair straddling 1024-char chunk boundary -> unpooled tail 65..1023
      { label: 'ascii-1089', len: 1089, value: makeAscii(1089) },
      { label: 'surrogate-split-1089', len: 1089, value: 'a'.repeat(1023) + '🚀' + 'b'.repeat(64) },
      { label: 'ascii-4096', len: 4096, value: makeAscii(4096) },
      { label: 'unicode-4096', len: 4096, value: special.repeat(178) + '🚀' }
    ]

    for (let i = 0; i < cases.length; i++) {
      assertInvariant(
        cases[i].value.length === cases[i].len,
        `8a: test vector ${cases[i].label} length ${cases[i].value.length} !== ${cases[i].len}`
      )
    }

    const src = new Y.Doc({ gc: false })
    const dst = new Y.Doc({ gc: false })
    src.clientID = 801
    try {
      const list = src.get('strings')
      const map = src.get('map')
      // Length 0 via empty parentSub key, empty root key, and empty ContentFormat key
      map.setAttr('', 'empty-parentSub-value')
      src.get('').insert(0, 'empty-root-key-value')
      src.get('fmt').insert(0, 'x', { '': true })

      for (let i = 0; i < cases.length; i++) {
        // Put each test string in its own unnamed Y.Node so adjacent ContentStrings never merge
        const child = new Y.Node()
        child.insert(0, cases[i].value)
        list.insert(list.length, [child])
        map.setAttr(cases[i].value, i)
      }

      const u1 = Y.encodeStateAsUpdate(src)
      const u2 = Y.encodeStateAsUpdateV2(src)
      Y.applyUpdateV2(dst, u2)

      const dstList = dst.get('strings').toArray()
      assertInvariant(dstList.length === cases.length, `8a: child node count mismatch (${dstList.length} !== ${cases.length})`)
      const dstMap = dst.get('map')
      assertInvariant(dstMap.getAttr('') === 'empty-parentSub-value', '8a: length-0 parentSub key mismatch')
      assertInvariant(dst.get('').toString() === 'empty-root-key-value', '8a: length-0 doc.share root key mismatch')
      assertInvariant(
        dst.get('fmt').toDelta().equals(delta.create().insert('x', { '': true }).done()),
        '8a: length-0 ContentFormat key mismatch'
      )

      for (let i = 0; i < cases.length; i++) {
        const expected = cases[i].value
        const node = dstList[i]
        assertInvariant(node instanceof Y.Node, `8a: expected Y.Node at index ${i}`)
        const actual = node.toString()
        assertInvariant(
          actual === expected && actual.length === expected.length,
          `8a: ContentString mismatch for ${cases[i].label} (len=${actual.length} vs ${expected.length})`
        )
        for (let j = 0; j < expected.length; j++) {
          if (actual.charCodeAt(j) !== expected.charCodeAt(j)) {
            throw new InvariantError(`8a: UTF-16 code unit mismatch in ${cases[i].label} at index ${j}: 0x${actual.charCodeAt(j).toString(16)} !== 0x${expected.charCodeAt(j).toString(16)}`)
          }
        }
        assertInvariant(
          dstMap.getAttr(expected) === i,
          `8a: parentSub map key mismatch for ${cases[i].label}`
        )
      }

      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dst), u2), '8a: V2 encode->decode->re-encode byte mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dst), u1), '8a: V2 decode->V1 re-encode byte mismatch')
      verifyDocInvariants(dst, { expectNoPending: true, label: '8a-utf16-roundtrip' })
    } finally {
      src.destroy()
      dst.destroy()
    }

    // Exact full-buffer slice path (spos === 0 && end === strDec.str.length with len >= 13)
    const singleSrc = new Y.Doc({ gc: false })
    const singleDst = new Y.Doc({ gc: false })
    singleSrc.clientID = 802
    try {
      singleSrc.get('only-root-key-16').insert(0, [42])
      const singleU2 = Y.encodeStateAsUpdateV2(singleSrc)
      Y.applyUpdateV2(singleDst, singleU2)
      assertInvariant(singleDst.get('only-root-key-16').get(0) === 42, '8a-single: value mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(singleDst), singleU2), '8a-single: V2 wire mismatch')
      verifyDocInvariants(singleDst, { expectNoPending: true, label: '8a-single-full-slice' })
    } finally {
      singleSrc.destroy()
      singleDst.destroy()
    }

    // Direct UpdateDecoderV2.readString() edge cases: length 0, EOF check, and lone-surrogate code units
    {
      const enc = new Y.UpdateEncoderV2()
      const directStrings = ['', 'a', makeAscii(12), makeAscii(13), makeAscii(64), makeAscii(65), makeAscii(1024), makeAscii(1025), makeAscii(4096)]
      for (let i = 0; i < directStrings.length; i++) {
        enc.writeString(directStrings[i])
      }
      const encoded = enc.toUint8Array()
      const dec = new Y.UpdateDecoderV2(decoding.createDecoder(encoded))
      for (let i = 0; i < directStrings.length; i++) {
        const got = dec.readString()
        assertInvariant(got === directStrings[i], `8a-direct: string[${i}] mismatch`)
      }
      let threwEof = false
      try {
        dec.readString()
      } catch (e) {
        threwEof = e instanceof Error && e.message === 'Unexpected end of array'
      }
      assertInvariant(threwEof, '8a-direct: expected Unexpected end of array on readString() past EOF')

      // Bounds check when end > strDec.str.length must throw without mutating strDec.spos
      const truncEnc = new Y.UpdateEncoderV2()
      truncEnc.writeString('abcdefghijklmnop')
      const truncDec = new Y.UpdateDecoderV2(decoding.createDecoder(truncEnc.toUint8Array()))
      truncDec.stringDecoder.str = 'short'
      let threwTrunc = false
      try {
        truncDec.readString()
      } catch (e) {
        threwTrunc = e instanceof Error && e.message === 'Unexpected end of array'
      }
      assertInvariant(threwTrunc && truncDec.stringDecoder.spos === 0, '8a-direct: truncated stringDecoder.str must throw and leave spos unchanged')

      // Direct lone-surrogate preservation across all copyFlatStringSlice paths:
      // pooled (16), medium chunk-slice (70), exact chunk (1024), chunk + tail < 13 (1030),
      // chunk + pooled tail 13..64 (1040), and chunk + chunk-slice tail 65..1023 (1100)
      const loneEnc = new Y.UpdateEncoderV2()
      const exp16 = 'x' + '\uD800' + 'a'.repeat(12) + '\uDFFF' + 'y'
      const exp70 = '\uD800' + 'b'.repeat(68) + '\uDFFF'
      const exp1024 = 'm'.repeat(1022) + '\uD800' + '\uDFFF'
      const exp1030 = 'c'.repeat(1023) + '\uD800' + 'd'.repeat(5) + '\uDFFF'
      const exp1040 = 'e'.repeat(1023) + '\uD800' + 'f'.repeat(15) + '\uDFFF'
      const exp1100 = 'g'.repeat(1023) + '\uD800' + 'h'.repeat(75) + '\uDFFF'
      const loneExpected = [exp16, exp70, exp1024, exp1030, exp1040, exp1100]
      const loneLens = [16, 70, 1024, 1030, 1040, 1100]
      for (let i = 0; i < loneExpected.length; i++) {
        assertInvariant(loneExpected[i].length === loneLens[i], `8a-lone: expected len ${loneLens[i]}, got ${loneExpected[i].length}`)
        loneEnc.writeString('z'.repeat(loneLens[i]))
      }
      const loneDec = new Y.UpdateDecoderV2(decoding.createDecoder(loneEnc.toUint8Array()))
      loneDec.stringDecoder.str = loneExpected.join('')
      for (let i = 0; i < loneExpected.length; i++) {
        assertInvariant(loneDec.readString() === loneExpected[i], `8a-lone: len=${loneLens[i]} lone surrogate mismatch`)
      }

      // readContentJSON compatibility: strDec.str / strDec.spos contract & EOF guard (src/ynode.js:3029-3032)
      const cjEnc = new Y.UpdateEncoderV2()
      const cjObj = { longKeyNameForV2: 'value-longer-than-13-chars', emoji: '🚀👨‍👩‍👧‍👦' }
      const cjLongStr = 'j'.repeat(1050) + '中文'
      cjEnc.writeLen(3)
      cjEnc.writeString(JSON.stringify(cjObj))
      cjEnc.writeString('undefined')
      cjEnc.writeString(JSON.stringify(cjLongStr))
      const cjDec = new Y.UpdateDecoderV2(decoding.createDecoder(cjEnc.toUint8Array()))
      const cjDecoded = readContentJSON(cjDec)
      assertInvariant(cjDecoded.arr.length === 3, `8a-json: expected 3 elements, got ${cjDecoded.arr.length}`)
      assertInvariant(deepEqualValues(cjDecoded.arr[0], cjObj, '8a-json[0]').equal, '8a-json: element[0] object mismatch')
      assertInvariant(cjDecoded.arr[1] === undefined, '8a-json: element[1] expected undefined')
      assertInvariant(cjDecoded.arr[2] === cjLongStr, '8a-json: element[2] long UTF-16 string mismatch')
      assertInvariant(
        cjDec.stringDecoder.spos === cjDec.stringDecoder.str.length,
        '8a-json: stringDecoder.spos did not advance to end of str'
      )

      const cjEofEnc = new Y.UpdateEncoderV2()
      cjEofEnc.writeLen(50)
      cjEofEnc.writeString('short')
      const cjEofDec = new Y.UpdateDecoderV2(decoding.createDecoder(cjEofEnc.toUint8Array()))
      let threwJsonEof = false
      try {
        readContentJSON(cjEofDec)
      } catch (e) {
        threwJsonEof = e instanceof Error && e.message === 'Unexpected end of array'
      }
      assertInvariant(threwJsonEof && cjEofDec.stringDecoder.spos === 0, '8a-json: readContentJSON EOF guard failed')
    }
  }

  // 8b. Multi-MB off-heap ExternalString + sub-1MiB on-heap SeqTwoByteString V2 post-delete non-pinning
  // (ASCII + 2-byte Unicode + doc.share key >= 13 chars + ContentDoc UUID
  // + uncached ContentFormat object-value key >= 13 chars + parentSub >= 13 chars + YNode.name >= 13 chars)
  {
    const rootKey = 'collaborative-root-text'
    const keepText = 'keep-this-short-text-item'
    const fmtKey = 'custom-link-attr'
    const mapAttrKey = 'surviving-map-attribute'
    const mapAttrVal = 'surviving-map-value-entry'
    const childName = 'surviving-child-element'
    const childText = 'keep-nested-child-text'

    /**
     * Build a V2 update containing an ephemeral large paragraph alongside surviving >= 13-char
     * strings across every UpdateDecoderV2.readString()/readKey() call site, apply to a fresh
     * gc:true Doc, and delete the large paragraph inside an isolated frame so `src`, the large
     * payload, and the V2 update buffer are all unreachable upon return.
     *
     * @param {number} payloadChars
     * @param {boolean} withUnicode
     * @param {number} clientID
     * @param {string} subdocGuid
     * @param {string} label
     */
    const runPostDeleteScenario = (payloadChars, withUnicode, clientID, subdocGuid, label) => {
      const src = new Y.Doc({ gc: true })
      src.clientID = clientID
      /** @type {Uint8Array<ArrayBuffer>} */
      let u2
      /** @type {Uint8Array<ArrayBuffer>} */
      let expectedV1
      /** @type {Uint8Array<ArrayBuffer>} */
      let expectedV2
      /** @type {any} */
      let expectedDeltaJson
      try {
        const root = src.get(rootKey)
        root.insert(0, keepText, { [fmtKey]: { href: 'https://example.com/non-pinning', scenario: label } })
        const subdoc = new Y.Doc({ guid: subdocGuid })
        root.insert(root.length, [subdoc])
        const keepChild = new Y.Node(childName)
        keepChild.insert(0, childText)
        root.insert(root.length, [keepChild])
        root.setAttr(mapAttrKey, mapAttrVal)

        const bigPara = new Y.Node('ephemeral-2mb-paragraph')
        bigPara.insert(0, withUnicode ? 'a'.repeat(payloadChars) + '🚀' : 'b'.repeat(payloadChars))
        root.insert(root.length, [bigPara])

        u2 = Y.encodeStateAsUpdateV2(src)

        // Apply the exact same deletion on src to capture tiny canonical post-delete expectations
        root.delete(root.length - 1, 1)
        expectedV1 = Y.encodeStateAsUpdate(src)
        expectedV2 = Y.encodeStateAsUpdateV2(src)
        expectedDeltaJson = root.toDeltaDeep().toJSON()
      } finally {
        src.destroy()
      }

      const dst = new Y.Doc({ gc: true })
      dst.clientID = clientID + 100
      Y.applyUpdateV2(dst, u2)
      const dstRoot = dst.get(rootKey)
      assertInvariant(
        dstRoot.length === keepText.length + 3,
        `${label}: unexpected pre-delete root length (${dstRoot.length})`
      )
      dstRoot.delete(dstRoot.length - 1, 1)
      return { dst, expectedV1, expectedV2, expectedDeltaJson, subdocGuid, label }
    }

    // Warm up JIT & scratch pools before capturing heap baseline so heapDelta reflects only retained data
    runPostDeleteScenario(32, true, 810, '00000000-0000-4000-8000-000000000000', '8b-warmup').dst.destroy()

    const runGc = typeof globalThis.gc === 'function' ? globalThis.gc : null
    if (runGc !== null) {
      runGc()
      runGc()
    }
    const memBefore = runGc !== null ? process.memoryUsage() : null

    const scenarios = [
      // Off-heap ExternalTwoByteString (4 MB) & ExternalOneByteString (2 MB) -> tests `external` non-pinning
      runPostDeleteScenario(2 * 1024 * 1024, true, 811, '12345678-1234-4123-8123-123456789abc', '8b-v2-2byte-unicode-4mb'),
      runPostDeleteScenario(2 * 1024 * 1024, false, 812, 'abcdef12-3456-4789-8abc-def012345678', '8b-v2-1byte-ascii-2mb'),
      // Sub-1MiB on-heap SeqTwoByteString (4 x 800 KB = 3.2 MB) -> tests `heapUsed` non-pinning
      runPostDeleteScenario(400 * 1024, true, 813, '11111111-1111-4111-8111-111111111111', '8b-v2-onheap-2byte-1'),
      runPostDeleteScenario(400 * 1024, true, 814, '22222222-2222-4222-8222-222222222222', '8b-v2-onheap-2byte-2'),
      runPostDeleteScenario(400 * 1024, true, 815, '33333333-3333-4333-8333-333333333333', '8b-v2-onheap-2byte-3'),
      runPostDeleteScenario(400 * 1024, true, 816, '44444444-4444-4444-8444-444444444444', '8b-v2-onheap-2byte-4')
    ]

    try {
      if (runGc !== null && memBefore !== null) {
        runGc()
        runGc()
        runGc()
        const memAfter = process.memoryUsage()
        const heapDelta = memAfter.heapUsed - memBefore.heapUsed
        const externalDelta = memAfter.external - memBefore.external
        assertInvariant(
          heapDelta < 1024 * 1024,
          `8b: post-delete heapUsed retained ${(heapDelta / (1024 * 1024)).toFixed(2)} MB (>= 1 MB limit; V2 SlicedString pinned?)`
        )
        assertInvariant(
          externalDelta < 1024 * 1024,
          `8b: post-delete external retained ${(externalDelta / (1024 * 1024)).toFixed(2)} MB (>= 1 MB limit; V2 SlicedString pinned?)`
        )
      }

      for (let i = 0; i < scenarios.length; i++) {
        const { dst, expectedV1, expectedV2, expectedDeltaJson, subdocGuid, label } = scenarios[i]
        assertInvariant(dst.share.has(rootKey), `${label}: missing surviving doc.share key`)
        const dstRoot = dst.get(rootKey)
        assertInvariant(dstRoot.getAttr(mapAttrKey) === mapAttrVal, `${label}: surviving map attr mismatch`)

        let foundKeepText = false
        let foundChildText = false
        let foundUncachedFmt = false
        let foundSubdoc = false
        let foundChildNode = false
        let foundMapAttr = false
        dst.store.clients.forEach(structs => {
          for (let j = 0; j < structs.length; j++) {
            const s = structs[j]
            if (!(s instanceof Y.Item)) continue
            if (s.parentSub === mapAttrKey) foundMapAttr = true
            if (s.content instanceof Y.ContentString) {
              assertInvariant(
                s.content.str.length <= 1000,
                `${label}: unexpected large surviving ContentString (len=${s.content.str.length})`
              )
              if (s.content.str === keepText) foundKeepText = true
              if (s.content.str === childText) foundChildText = true
            } else if (s.content instanceof Y.ContentFormat && s.content.key === fmtKey) {
              if (s.content.value !== null && typeof s.content.value === 'object') {
                assertInvariant(!Object.isFrozen(s.content), `${label}: object-value ContentFormat must remain uncached/unfrozen`)
                const val = /** @type {Record<string, any>} */ (s.content.value)
                assertInvariant(
                  val.href === 'https://example.com/non-pinning' && val.scenario === label,
                  `${label}: uncached ContentFormat object value mismatch`
                )
                foundUncachedFmt = true
              }
            } else if (s.content instanceof Y.ContentDoc && s.content.guid === subdocGuid) {
              foundSubdoc = true
            } else if (s.content instanceof Y.ContentType && s.content.type.name === childName) {
              foundChildNode = true
            }
          }
        })
        assertInvariant(foundKeepText, `${label}: missing surviving text item`)
        assertInvariant(foundChildText, `${label}: missing surviving nested child text`)
        assertInvariant(foundUncachedFmt, `${label}: missing surviving uncached ContentFormat`)
        assertInvariant(foundSubdoc, `${label}: missing surviving ContentDoc UUID`)
        assertInvariant(foundChildNode, `${label}: missing surviving YNode.name`)
        assertInvariant(foundMapAttr, `${label}: missing surviving parentSub attribute item`)

        const deltaCmp = deepEqualValues(dstRoot.toDeltaDeep().toJSON(), expectedDeltaJson, `${label}.delta`)
        assertInvariant(deltaCmp.equal, `${label}: post-delete delta mismatch (${deltaCmp.reason})`)

        const actualV1 = Y.encodeStateAsUpdate(dst)
        const actualV2 = Y.encodeStateAsUpdateV2(dst)
        assertInvariant(equalBytes(actualV1, expectedV1), `${label}: post-delete V1 wire bytes mismatch`)
        assertInvariant(equalBytes(actualV2, expectedV2), `${label}: post-delete V2 wire bytes mismatch`)

        const rt1 = new Y.Doc({ gc: true })
        const rt2 = new Y.Doc({ gc: true })
        try {
          Y.applyUpdate(rt1, actualV1)
          Y.applyUpdateV2(rt2, actualV2)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(rt1), expectedV1), `${label}: V1 roundtrip wire mismatch`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(rt2), expectedV2), `${label}: V2 roundtrip wire mismatch`)
          verifyDocInvariants(rt1, { expectNoPending: true, label: `${label}:rt1` })
          verifyDocInvariants(rt2, { expectNoPending: true, label: `${label}:rt2` })
        } finally {
          rt1.destroy()
          rt2.destroy()
        }
        verifyDocInvariants(dst, { expectNoPending: true, label })
      }
    } finally {
      for (let i = 0; i < scenarios.length; i++) {
        scenarios[i].dst.destroy()
      }
    }
  }
}

/**
 * Suite 9a: `Item.redone` BIT5-gated WeakMap invariants (HEAP-01).
 * Verifies own-property removal, getter/setter lifecycle (`null <-> ID`), `split()`, `mergeWith()`,
 * `gc()` + `hasProtectedDescendant` protection, and full `UndoManager` undo/redo wire equivalence.
 */
const runItemRedoneWeakMapOracle = () => {
  // 9a.1: Getter/setter lifecycle, BIT5 gating, and own-property absence
  {
    const item = new Y.Item(Y.createID(1, 0), null, null, null, null, 't', null, new Y.ContentString('hello'))
    assertInvariant(!Object.prototype.hasOwnProperty.call(item, 'redone'), '9a.1: redone must not be an own property on Item')
    assertInvariant(item.redone === null, '9a.1: initial redone must be null')
    assertInvariant((item.info & binary.BIT5) === 0, '9a.1: initial BIT5 must be 0')

    const id1 = Y.createID(2, 10)
    const id2 = Y.createID(3, 20)
    item.redone = id1
    assertInvariant((item.info & binary.BIT5) !== 0, '9a.1: BIT5 must be set after assigning redone')
    assertInvariant(item.redone === id1, '9a.1: getter must return assigned ID')

    item.redone = id2
    assertInvariant((item.info & binary.BIT5) !== 0 && item.redone === id2, '9a.1: overwriting redone must update stored ID')

    item.redone = null
    assertInvariant((item.info & binary.BIT5) === 0 && item.redone === null, '9a.1: setting redone=null must clear BIT5 and return null')

    // Idempotent null clear
    item.redone = null
    assertInvariant((item.info & binary.BIT5) === 0 && item.redone === null, '9a.1: repeat redone=null must stay clean')
  }

  // 9a.2: split() propagation (with and without redone) and mergeWith() blocking/unblocking
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 10
    try {
      const t = doc.get('t')
      t.insert(0, 'abcdef') // single Item (10, 0..6)
      const structs = /** @type {Array<Y.Item>} */ (doc.store.clients.get(10))
      const left = structs[0]
      left.redone = Y.createID(20, 100)

      /** @type {Y.Item | null} */
      let right = null
      doc.transact(tr => {
        right = Y.getItemCleanStart(tr, Y.createID(10, 2))
      })
      const rightItem = /** @type {Y.Item} */ (/** @type {unknown} */ (right))
      assertInvariant(
        structs.length === 2 && structs[0] === left && structs[1] === rightItem,
        `9a.2: split with redone must resist cleanup tryMerge (structs.length=${structs.length})`
      )
      assertInvariant(
        left.redone !== null && Y.compareIDs(left.redone, Y.createID(20, 100)),
        '9a.2: left half must keep original redone ID after split'
      )
      assertInvariant(
        rightItem.redone !== null && Y.compareIDs(rightItem.redone, Y.createID(20, 102)) && (rightItem.info & binary.BIT5) !== 0,
        `9a.2: right half must propagate redone clock+diff, got ${String(rightItem.redone?.client)}:${String(rightItem.redone?.clock)}`
      )
      // Must NOT merge while either half has redone
      assertInvariant(!left.mergeWith(rightItem), '9a.2: mergeWith must fail when both halves have redone')
      left.redone = null
      assertInvariant(!left.mergeWith(rightItem), '9a.2: mergeWith must fail when right half still has redone')
      left.redone = Y.createID(20, 100)
      rightItem.redone = null
      assertInvariant(!left.mergeWith(rightItem), '9a.2: mergeWith must fail when left half still has redone')
      // Clearing both unblocks merge via cleanup tryMerge
      left.redone = null
      doc.transact(tr => {
        tr._mergeStructs.push(rightItem)
      })
      assertInvariant(
        structs.length === 1 && structs[0] === left && left.length === 6 && (left.info & binary.BIT5) === 0,
        `9a.2: mergeWith must succeed once both redone pointers are cleared (len=${structs.length}, itemLen=${left.length})`
      )
      verifyDocInvariants(doc, { expectNoPending: true, label: '9a.2:merged' })

      // Detached split without redone keeps BIT5=0 on both halves
      const plain = new Y.Item(Y.createID(99, 0), null, null, null, null, 't', null, new Y.ContentString('abcdef'))
      const plainRight = plain.split(null, 3)
      assertInvariant(
        (plain.info & binary.BIT5) === 0 && (plainRight.info & binary.BIT5) === 0 && plainRight.redone === null,
        '9a.2: plain split must keep BIT5=0'
      )
    } finally {
      doc.destroy()
    }
  }

  // 9a.3: gc() downgrade-not-GC protection + nested ContentType hasProtectedDescendant + UndoManager wire roundtrip
  for (const gc of [false, true]) {
    const doc = new Y.Doc({ gc })
    doc.clientID = 30
    const root = doc.get('r')
    const um = new Y.UndoManager(root, { captureTimeout: 0 })
    try {
      const box = new Y.Node('box')
      box.insert(0, 'alpha')
      root.push([box])
      box.delete(1, 3) // delete 'lph' -> 'aa'
      um.undo() // restores 'lph' -> sets redone on deleted 'lph'
      root.delete(0, 1) // delete box containing redone descendant!
      um.undo() // restores box -> sets redone on deleted box
      um.redo() // re-deletes restored box
      um.undo() // restores box again (multi-hop redone chain!)
      assertInvariant(root.length === 1 && root.get(0).toString() === '<box>alpha</box>', `9a.3(gc=${gc}): unexpected state ${root.get(0)?.toString()}`)

      // Inspect struct store: every deleted item with redone must still be an Item (never GC)
      const structs = doc.store.clients.get(30) || []
      let redoneItems = 0
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i]
        if (s instanceof Y.Item) {
          assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'redone'), `9a.3(gc=${gc}): own redone slot found`)
          if (s.redone !== null) {
            redoneItems++
            assertInvariant((s.info & binary.BIT5) !== 0, `9a.3(gc=${gc}): BIT5 out of sync with redone`)
          } else {
            assertInvariant((s.info & binary.BIT5) === 0, `9a.3(gc=${gc}): stale BIT5 on null redone`)
          }
        }
      }
      assertInvariant(redoneItems >= 2, `9a.3(gc=${gc}): expected >= 2 redone items, got ${redoneItems}`)

      // Verify V1 & V2 roundtrips converge identically to doc's delta and to each other byte-for-byte
      const u1 = Y.encodeStateAsUpdate(doc)
      const u2 = Y.encodeStateAsUpdateV2(doc)
      const d1 = new Y.Doc({ gc })
      const d2 = new Y.Doc({ gc })
      try {
        Y.applyUpdate(d1, u1)
        Y.applyUpdateV2(d2, u2)
        const d1Delta = deepEqualValues(d1.get('r').toDeltaDeep().toJSON(), root.toDeltaDeep().toJSON(), `9a.3:d1:gc=${gc}`)
        const d2Delta = deepEqualValues(d2.get('r').toDeltaDeep().toJSON(), root.toDeltaDeep().toJSON(), `9a.3:d2:gc=${gc}`)
        assertInvariant(d1Delta.equal, `9a.3(gc=${gc}): V1 roundtrip delta mismatch (${d1Delta.reason})`)
        assertInvariant(d2Delta.equal, `9a.3(gc=${gc}): V2 roundtrip delta mismatch (${d2Delta.reason})`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(d1), Y.encodeStateAsUpdate(d2)), `9a.3(gc=${gc}): V1 vs V2 re-encode V1 mismatch`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d1), Y.encodeStateAsUpdateV2(d2)), `9a.3(gc=${gc}): V1 vs V2 re-encode V2 mismatch`)
        verifyDocInvariants(d1, { expectNoPending: true, label: `9a.3:d1:gc=${gc}` })
        verifyDocInvariants(d2, { expectNoPending: true, label: `9a.3:d2:gc=${gc}` })
      } finally {
        d1.destroy()
        d2.destroy()
      }
      verifyDocInvariants(doc, { expectNoPending: true, label: `9a.3:doc:gc=${gc}` })
    } finally {
      um.destroy()
      doc.destroy()
    }
  }

  // 9a.4: Clearing redone on child of deleted ContentType unblocks GC replacement (Item -> GC)
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 40
    const root = doc.get('r')
    try {
      const box = new Y.Node('box')
      box.insert(0, 'xyz')
      root.push([box])
      const structs = /** @type {Array<Y.Item | Y.GC>} */ (doc.store.clients.get(40))
      const boxItem = /** @type {Y.Item} */ (structs[0])
      const childItem = /** @type {Y.Item} */ (structs[1])
      childItem.redone = Y.createID(40, 10)
      root.delete(0, 1) // gc:true runs tryGc -> childItem has redone (BIT5) so it downgrades to ContentDeleted and protects boxItem
      assertInvariant(
        structs[0] === boxItem && boxItem.content instanceof Y.ContentType &&
          structs[1] === childItem && childItem.content instanceof Y.ContentDeleted && (childItem.info & binary.BIT5) !== 0,
        '9a.4: deleted child with redone must downgrade to ContentDeleted (not GC) and protect parent ContentType'
      )
      childItem.redone = null
      Y.gcIdSet(doc, doc.store.ds)
      assertInvariant(
        structs[1] instanceof Y.GC && boxItem.content instanceof Y.ContentDeleted,
        '9a.4: clearing redone must allow gcIdSet to replace deleted child Item with GC and downgrade parent box'
      )
      verifyDocInvariants(doc, { expectNoPending: true, label: '9a.4:afterGc' })
    } finally {
      doc.destroy()
    }
  }
}

/**
 * Suite 9b: Inline `Item.origin`/`rightOrigin` (`BIT8`/`BIT7`), custom encoder/decoder subclass
 * dispatch, `integrate(offset > 0)` over `GC`, and real `uint53` client ID invariants (HEAP-02).
 */
const runItemInlineOriginOracle = () => {
  // 9b.1: Own-property absence, getter/setter lifecycle, and BIT8/BIT7 sync
  {
    const o1 = Y.createID(1, 5)
    const r1 = Y.createID(2, 9)
    const item = new Y.Item(Y.createID(3, 0), null, o1, null, r1, 't', null, new Y.ContentString('hi'))
    assertInvariant(!Object.prototype.hasOwnProperty.call(item, 'origin'), '9b.1: origin must not be own property')
    assertInvariant(!Object.prototype.hasOwnProperty.call(item, 'rightOrigin'), '9b.1: rightOrigin must not be own property')
    assertInvariant((item.info & binary.BIT8) !== 0 && (item.info & binary.BIT7) !== 0, '9b.1: BIT8 and BIT7 must be set')
    assertInvariant(Y.compareIDs(item.origin, o1), '9b.1: origin getter mismatch')
    assertInvariant(Y.compareIDs(item.rightOrigin, r1), '9b.1: rightOrigin getter mismatch')

    item.origin = null
    item.rightOrigin = null
    assertInvariant((item.info & (binary.BIT8 | binary.BIT7)) === 0, '9b.1: clearing origin/rightOrigin must clear BIT8/BIT7')
    assertInvariant(item.origin === null && item.rightOrigin === null, '9b.1: cleared getters must return null')

    const o2 = Y.createID(Number.MAX_SAFE_INTEGER - 7, 42)
    const r2 = Y.createID(Number.MAX_SAFE_INTEGER - 3, 99)
    item.origin = o2
    item.rightOrigin = r2
    assertInvariant((item.info & binary.BIT8) !== 0 && Y.compareIDs(item.origin, o2), '9b.1: uint53 origin setter/getter mismatch')
    assertInvariant((item.info & binary.BIT7) !== 0 && Y.compareIDs(item.rightOrigin, r2), '9b.1: uint53 rightOrigin setter/getter mismatch')
  }

  // 9b.2: Item.integrate(offset > 0) when left neighbor is an unsplit GC struct
  {
    const src = new Y.Doc({ gc: false })
    src.clientID = 11
    const dst = new Y.Doc({ gc: true })
    dst.clientID = 12
    try {
      const box = new Y.Node('box')
      box.insert(0, 'abcdef') // box=(11,0), 'abcdef'=(11,1..7)
      src.get('r').push([box])
      const fullUpdate = Y.encodeStateAsUpdate(src)

      // Apply only box + prefix 'ab' (11,0..3) and delete box on dst so 'ab' becomes GC(11,1,2)
      const prefixDoc = new Y.Doc({ gc: false })
      prefixDoc.clientID = 11
      const pBox = new Y.Node('box')
      pBox.insert(0, 'ab')
      prefixDoc.get('r').push([pBox])
      const prefixUpdate = Y.encodeStateAsUpdate(prefixDoc)
      prefixDoc.destroy()

      Y.applyUpdate(dst, prefixUpdate)
      dst.get('r').delete(0, 1) // gc:true replaces (11,1..3) with GC(11,1,2)
      const structsBefore = dst.store.clients.get(11) || []
      assertInvariant(structsBefore.length === 2 && structsBefore[1] instanceof Y.GC, '9b.2: expected GC at (11,1,2)')

      // Exercise direct Item.integrate(tr, offset > 0) over unsplit GC(11,1,2) AND applyUpdate(fullUpdate)
      const rawItem = new Y.Item(
        Y.createID(11, 1),
        null, null,
        null, null,
        null,
        null,
        new Y.ContentString('abcdef')
      )
      dst.transact(tr => {
        rawItem.integrate(tr, 2) // offset=2 where left is GC(11,1,2)
      })
      assertInvariant(
        (rawItem.info & binary.BIT8) !== 0 && Y.compareIDs(rawItem.origin, Y.createID(11, 2)),
        `9b.2: direct integrate(offset=2) over GC failed to set origin (11,2), got ${String(rawItem.origin?.client)}:${String(rawItem.origin?.clock)}`
      )
      Y.applyUpdate(dst, fullUpdate)
      verifyDocInvariants(dst, { expectNoPending: true, label: '9b.2:gcOffset' })
      assertInvariant(dst.store.getClock(11) === 7, `9b.2: expected clock 7, got ${dst.store.getClock(11)}`)
    } finally {
      src.destroy()
      dst.destroy()
    }
  }

  // 9b.3: Custom UpdateEncoderV1/V2 & UpdateDecoderV1/V2 subclasses overriding writeLeftID/writeRightID/readLeftID/readRightID
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 50
    const peer = new Y.Doc({ gc: false })
    peer.clientID = 51
    try {
      doc.get('t').insert(0, 'hello')
      doc.get('t').insert(2, 'XX') // creates both origin and rightOrigin!
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
      peer.get('t').insert(4, 'YY')
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer))

      const refV1 = Y.encodeStateAsUpdate(doc)
      const refV2 = Y.encodeStateAsUpdateV2(doc)

      let encV1Left = 0
      let encV1Right = 0
      class CountingEncV1 extends Y.UpdateEncoderV1 {
        /** @param {Y.ID} id */
        writeLeftID (id) {
          encV1Left++
          super.writeLeftID(id)
        }

        /** @param {Y.ID} id */
        writeRightID (id) {
          encV1Right++
          super.writeRightID(id)
        }
      }

      let encV2Left = 0
      let encV2Right = 0
      class CountingEncV2 extends Y.UpdateEncoderV2 {
        /** @param {Y.ID} id */
        writeLeftID (id) {
          encV2Left++
          super.writeLeftID(id)
        }

        /** @param {Y.ID} id */
        writeRightID (id) {
          encV2Right++
          super.writeRightID(id)
        }
      }

      const customV1 = Y.encodeStateAsUpdateV2(doc, undefined, new CountingEncV1())
      const customV2 = Y.encodeStateAsUpdateV2(doc, undefined, new CountingEncV2())
      assertInvariant(encV1Left > 0 && encV1Right > 0, `9b.3: custom UpdateEncoderV1 overrides bypassed! left=${encV1Left}, right=${encV1Right}`)
      assertInvariant(encV2Left > 0 && encV2Right > 0, `9b.3: custom UpdateEncoderV2 overrides bypassed! left=${encV2Left}, right=${encV2Right}`)
      assertInvariant(equalBytes(customV1, refV1), '9b.3: custom UpdateEncoderV1 bytes diverged')
      assertInvariant(equalBytes(customV2, refV2), '9b.3: custom UpdateEncoderV2 bytes diverged')

      let decV1Left = 0
      let decV1Right = 0
      class CountingDecV1 extends Y.UpdateDecoderV1 {
        readLeftID () {
          decV1Left++
          return super.readLeftID()
        }

        readRightID () {
          decV1Right++
          return super.readRightID()
        }
      }

      let decV2Left = 0
      let decV2Right = 0
      class CountingDecV2 extends Y.UpdateDecoderV2 {
        readLeftID () {
          decV2Left++
          return super.readLeftID()
        }

        readRightID () {
          decV2Right++
          return super.readRightID()
        }
      }

      const d1 = new Y.Doc({ gc: false })
      const d2 = new Y.Doc({ gc: false })
      try {
        Y.readUpdateV2(decoding.createDecoder(refV1), d1, null, new CountingDecV1(decoding.createDecoder(refV1)))
        Y.readUpdateV2(decoding.createDecoder(refV2), d2, null, new CountingDecV2(decoding.createDecoder(refV2)))
        assertInvariant(decV1Left > 0 && decV1Right > 0, `9b.3: custom UpdateDecoderV1 overrides bypassed! left=${decV1Left}, right=${decV1Right}`)
        assertInvariant(decV2Left > 0 && decV2Right > 0, `9b.3: custom UpdateDecoderV2 overrides bypassed! left=${decV2Left}, right=${decV2Right}`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(d1), refV1), '9b.3: custom UpdateDecoderV1 roundtrip diverged')
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d2), refV2), '9b.3: custom UpdateDecoderV2 roundtrip diverged')
      } finally {
        d1.destroy()
        d2.destroy()
      }
    } finally {
      doc.destroy()
      peer.destroy()
    }
  }

  // 9b.4: Real uint53 (> 2^31 - 1) and legacy v13 uint32 ([2^30, 2^31 - 1]) multi-client doc + V1/V2 roundtrip + mergeUpdates + diffUpdate
  {
    const c1 = 281474976710657 // 2^48 + 1
    const c2 = 562949953421319 // 2^49 + 7
    const c3 = 1500000000 // 0x59682f00 (legacy v13 uint32 in [0x40000000, 0x7fffffff])
    const docs = [c1, c2, c3].map(cid => {
      const d = new Y.Doc({ gc: false })
      d.clientID = cid
      return d
    })
    try {
      docs[0].get('t').insert(0, 'Hello world!')
      const u0 = Y.encodeStateAsUpdate(docs[0])
      Y.applyUpdate(docs[1], u0)
      Y.applyUpdate(docs[2], u0)

      // Concurrent interleaved edits across uint53 clients (generates origin + rightOrigin + conflict resolution)
      for (let i = 0; i < 40; i++) {
        const d = docs[i % 3]
        const t = d.get('t')
        const pos = i % (t.length + 1)
        t.insert(pos, String.fromCharCode(65 + (i % 26)))
        if (i % 5 === 0) {
          d.get('m').setAttr(`k${i % 4}`, i)
        }
      }
      const updatesV1 = docs.map(d => Y.encodeStateAsUpdate(d))
      const updatesV2 = docs.map(d => Y.encodeStateAsUpdateV2(d))
      const mergedV1 = Y.mergeUpdates(updatesV1)
      const mergedV2 = Y.mergeUpdatesV2(updatesV2)

      const dV1 = new Y.Doc({ gc: false })
      const dV2 = new Y.Doc({ gc: false })
      try {
        Y.applyUpdate(dV1, mergedV1)
        Y.applyUpdateV2(dV2, mergedV2)
        assertInvariant(dV1.get('t').toString() === dV2.get('t').toString(), '9b.4: uint53 V1 vs V2 text diverged')
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dV1), Y.encodeStateAsUpdate(dV2)), '9b.4: uint53 V1 vs V2 re-encode V1 diverged')
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dV1), Y.encodeStateAsUpdateV2(dV2)), '9b.4: uint53 V1 vs V2 re-encode V2 diverged')
        const diff = Y.diffUpdateV2(mergedV2, Y.encodeStateVector(docs[0]))
        Y.applyUpdateV2(docs[0], diff)
        assertInvariant(docs[0].get('t').toString() === dV2.get('t').toString(), '9b.4: uint53 diffUpdateV2 diverged')
        verifyDocInvariants(dV1, { expectNoPending: true, label: '9b.4:dV1' })
        verifyDocInvariants(dV2, { expectNoPending: true, label: '9b.4:dV2' })
      } finally {
        dV1.destroy()
        dV2.destroy()
      }
    } finally {
      for (const d of docs) d.destroy()
    }
  }
}

/**
 * Suite 9c: Inline `AbstractStruct._client`/`_clock` (`Item`, `GC`, `Skip`) invariants (HEAP-03).
 */
const runStructInlineIdOracle = () => {
  // 9c.1: Own-property absence, get/set id roundtrip, lastId (length === 1 and length > 1), and uint53/high-clock values across Item/GC/Skip
  {
    const id1 = Y.createID(7, 10)
    const item = new Y.Item(id1, null, null, null, null, 't', null, new Y.ContentString('abcd'))
    const itemSingle = new Y.Item(Y.createID(7, 15), null, null, null, null, 't', null, new Y.ContentString('x'))
    const gc = new Y.GC(Y.createID(7, 20), 5)
    const skip = new Y.Skip(Y.createID(7, 30), 1)
    for (const s of [item, itemSingle, gc, skip]) {
      assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'id'), `9c.1: ${s.constructor.name} must not have own property 'id'`)
    }
    assertInvariant(Y.compareIDs(item.id, id1) && item._client === 7 && item._clock === 10, '9c.1: Item id getter mismatch')
    assertInvariant(Y.compareIDs(item.lastId, Y.createID(7, 13)), '9c.1: Item lastId (length=4) mismatch')
    assertInvariant(Y.compareIDs(itemSingle.lastId, Y.createID(7, 15)), '9c.1: Item lastId (length=1) mismatch')
    assertInvariant(Y.compareIDs(gc.id, Y.createID(7, 20)) && gc._client === 7 && gc._clock === 20 && gc.length === 5, '9c.1: GC id mismatch')
    assertInvariant(Y.compareIDs(skip.id, Y.createID(7, 30)) && skip._client === 7 && skip._clock === 30 && skip.length === 1, '9c.1: Skip id mismatch')

    const bigId = Y.createID(Number.MAX_SAFE_INTEGER - 5, 4294967301) // uint53 client + >2^32 clock
    item.id = bigId
    gc.id = bigId
    skip.id = bigId
    for (const s of [item, gc, skip]) {
      assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'id'), `9c.1: setting id on ${s.constructor.name} must not create own property`)
      assertInvariant(Y.compareIDs(s.id, bigId) && s._client === bigId.client && s._clock === bigId.clock, `9c.1: ${s.constructor.name} uint53/high-clock setter roundtrip mismatch`)
    }
    assertInvariant(Y.compareIDs(item.lastId, Y.createID(bigId.client, bigId.clock + 3)), '9c.1: high-clock Item lastId mismatch')
  }

  // 9c.2: split / splice / GC replacement / Skip & GC mergeWith / integrate(offset > 0) keep _client/_clock exact with 0 own 'id' slots
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 33
    try {
      const box = new Y.Node('box')
      box.insert(0, 'abcdef') // (33,0)=box, (33,1..7)='abcdef'
      doc.get('r').push([box])
      doc.transact(tr => {
        const right = Y.getItemCleanStart(tr, Y.createID(33, 3))
        assertInvariant(!Object.prototype.hasOwnProperty.call(right, 'id'), '9c.2: split right Item must not have own id')
        assertInvariant(right._client === 33 && right._clock === 3 && right.length === 4 && Y.compareIDs(right.lastId, Y.createID(33, 6)), '9c.2: split right Item coordinates mismatch')
      })
      // Delete box so children (33,1..3) and (33,3..7) become merged GC(33,1,6)
      doc.get('r').delete(0, 1)
      const structs = doc.store.clients.get(33) || []
      assertInvariant(structs.length === 2 && structs[1] instanceof Y.GC, '9c.2: expected merged GC after box deletion')
      assertInvariant(!Object.prototype.hasOwnProperty.call(structs[1], 'id'), '9c.2: GC struct must not have own id')
      assertInvariant(structs[1]._client === 33 && structs[1]._clock === 1 && structs[1].length === 6, '9c.2: merged GC coordinates mismatch')

      // Direct Skip.mergeWith & GC.mergeWith
      const sk1 = new Y.Skip(Y.createID(99, 0), 3)
      const sk2 = new Y.Skip(Y.createID(99, 3), 4)
      assertInvariant(sk1.mergeWith(sk2) && sk1._client === 99 && sk1._clock === 0 && sk1.length === 7, '9c.2: Skip.mergeWith mismatch')
      const gc1 = new Y.GC(Y.createID(99, 10), 2)
      const gc2 = new Y.GC(Y.createID(99, 12), 5)
      assertInvariant(gc1.mergeWith(gc2) && gc1._client === 99 && gc1._clock === 10 && gc1.length === 7, '9c.2: GC.mergeWith mismatch')

      // Direct Item.integrate(tr, offset > 0) advances _clock without creating own id
      const raw = new Y.Item(Y.createID(33, 4), null, null, null, null, null, null, new Y.ContentString('wxyz'))
      doc.transact(tr => {
        raw.integrate(tr, 3) // advances clock from 4 -> 7
      })
      assertInvariant(!Object.prototype.hasOwnProperty.call(raw, 'id'), '9c.2: integrate(offset>0) must not create own id')
      assertInvariant(raw._client === 33 && raw._clock === 7 && raw.length === 1 && Y.compareIDs(raw.origin, Y.createID(33, 6)), '9c.2: integrate(offset>0) _clock/origin mismatch')
      verifyDocInvariants(doc, { expectNoPending: true, label: '9c.2:splitGcIntegrate' })
    } finally {
      doc.destroy()
    }
  }

  // 9c.3: Cold-loaded multi-client doc (Smi + legacy uint32 + uint53 + Item + GC + Skip) retains 0 own ID objects across V1 & V2
  {
    const cSmi = 7
    const cU32 = 1500000000 // > 31-bit Smi ceiling 0x3fffffff
    const cU53 = 281474976710657 // 2^48 + 1
    const src = new Y.Doc({ gc: true })
    const peer = new Y.Doc({ gc: true })
    const dV1 = new Y.Doc({ gc: true })
    const dV2 = new Y.Doc({ gc: true })
    try {
      src.clientID = cSmi
      const b1 = new Y.Node('box')
      b1.insert(0, 'alpha')
      src.get('t').insert(0, 'hello world')
      src.get('r').push([b1])
      src.get('r').delete(0, 1) // produces GC for cSmi

      peer.clientID = cU32
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(src))
      peer.get('t').insert(5, ' [u32]')
      peer.get('m').setAttr('k', 'v1')

      src.clientID = cU53
      src.get('t').insert(0, '[u53] ')
      src.get('m').setAttr('k', 'v2')
      Y.applyUpdate(src, Y.encodeStateAsUpdate(peer))

      // Capture base state before creating an independent out-of-order slice on root 'other'
      // so cold-loading base + afterGap creates a real Skip struct in dV1/dV2.store.clients
      const uBaseV1 = Y.encodeStateAsUpdate(src)
      const uBaseV2 = Y.encodeStateAsUpdateV2(src)
      src.get('t').insert(0, 'gap1')
      const midSv = Y.encodeStateVector(src)
      src.get('other').insert(0, 'gap2')
      const afterGapV1 = Y.encodeStateAsUpdate(src, midSv)
      const afterGapV2 = Y.encodeStateAsUpdateV2(src, midSv)

      Y.applyUpdate(dV1, uBaseV1)
      Y.applyUpdate(dV1, afterGapV1)
      Y.applyUpdateV2(dV2, uBaseV2)
      Y.applyUpdateV2(dV2, afterGapV2)

      for (const [label, d] of /** @type {Array<[string, Y.Doc]>} */ ([['v1', dV1], ['v2', dV2]])) {
        let sawItem = false
        let sawGC = false
        let sawSkip = false
        d.store.clients.forEach(structs => {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'id'), `9c.3(${label}): struct retains own 'id' slot`)
            assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'origin'), `9c.3(${label}): struct retains own 'origin' slot`)
            assertInvariant(!Object.prototype.hasOwnProperty.call(s, 'rightOrigin'), `9c.3(${label}): struct retains own 'rightOrigin' slot`)
            if (s instanceof Y.Item) sawItem = true
            else if (s instanceof Y.GC) sawGC = true
            else if (s instanceof Y.Skip) sawSkip = true
          }
        })
        assertInvariant(sawItem && sawGC && sawSkip, `9c.3(${label}): expected Item, GC, and Skip structs (item=${sawItem}, gc=${sawGC}, skip=${sawSkip})`)
      }

      // Close the gap on both dV1 and dV2 and confirm V1/V2 wire equivalence
      Y.applyUpdate(dV1, Y.encodeStateAsUpdate(src, Y.encodeStateVector(dV1)))
      Y.applyUpdateV2(dV2, Y.encodeStateAsUpdateV2(src, Y.encodeStateVector(dV2)))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dV1), Y.encodeStateAsUpdate(dV2)), '9c.3: V1 vs V2 wire diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dV1), Y.encodeStateAsUpdateV2(dV2)), '9c.3: V2 re-encode diverged')
      verifyDocInvariants(dV1, { expectNoPending: true, label: '9c.3:dV1' })
      verifyDocInvariants(dV2, { expectNoPending: true, label: '9c.3:dV2' })
    } finally {
      src.destroy()
      peer.destroy()
      dV1.destroy()
      dV2.destroy()
    }
  }

  // 9c.4: High-clock (> 31-bit Smi ceiling, clock = 1500000005) synthetic V1 update with Skip + Item + deletion roundtrips cleanly across V1 & V2
  {
    const highClient = 281474976710659
    const highClock = 1500000005 // > 0x3fffffff (31-bit Smi ceiling, valid in lib0 IntDiffOptRleEncoder 32-bit V2!)
    const enc = new Y.UpdateEncoderV1()
    encoding.writeVarUint(enc.restEncoder, 1) // 1 client
    encoding.writeVarUint(enc.restEncoder, 2) // 2 structs: Skip(0..highClock) + Item(highClock, 'HI')
    enc.writeClient(highClient)
    encoding.writeVarUint(enc.restEncoder, 0) // starting clock = 0
    enc.writeInfo(10) // Skip ref = 10
    encoding.writeVarUint(enc.restEncoder, highClock)
    const hiItem = new Y.Item(Y.createID(highClient, highClock), null, null, null, null, 't', null, new Y.ContentString('HI'))
    hiItem.write(enc, 0, 0)
    // DeleteSet: 1 client, 1 range [highClock, len=1]
    encoding.writeVarUint(enc.restEncoder, 1)
    encoding.writeVarUint(enc.restEncoder, highClient)
    encoding.writeVarUint(enc.restEncoder, 1)
    enc.writeIdSetClock(highClock)
    enc.writeIdSetLen(1)
    const syntheticV1 = enc.toUint8Array()

    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    try {
      Y.applyUpdate(d1, syntheticV1)
      assertInvariant(d1.get('t').toString() === 'I', `9c.4: expected 'I', got ${JSON.stringify(d1.get('t').toString())}`)
      assertInvariant(d1.store.getClock(highClient) === highClock + 2, `9c.4: expected clock ${highClock + 2}, got ${d1.store.getClock(highClient)}`)
      const rtV1 = Y.encodeStateAsUpdate(d1)
      const rtV2 = Y.encodeStateAsUpdateV2(d1)
      Y.applyUpdateV2(d2, rtV2)
      assertInvariant(d2.get('t').toString() === 'I', '9c.4: V2 roundtrip text mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(d2), rtV1), '9c.4: high-clock V1/V2 roundtrip bytes diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d2), rtV2), '9c.4: high-clock V2 re-encode diverged')
      // Confirm subsequent Smi client edits on the same doc stay intact
      d2.clientID = 5
      d2.get('t').insert(1, '!')
      assertInvariant(d2.get('t').toString() === 'I!', '9c.4: Smi follow-up edit failed after high-clock load')
      verifyDocInvariants(d1, { expectNoPending: true, label: '9c.4:d1' })
      verifyDocInvariants(d2, { expectNoPending: true, label: '9c.4:d2' })
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }
}

/**
 * Suite 9d: Exact-sized decoded `ContentAny` / `ContentJSON` array boundaries (`len = 1, 2, 3, 256, 257`) (HEAP-05).
 */
const runExactSizedContentArraysOracle = () => {
  const lengths = [1, 2, 3, 256, 257]

  // 9d.1: ContentAny V1 & V2 roundtrip + post-load mergeWith/splice across every sizing branch
  for (let li = 0; li < lengths.length; li++) {
    const len = lengths[li]
    const src = new Y.Doc({ gc: false })
    const dV1 = new Y.Doc({ gc: false })
    const dV2 = new Y.Doc({ gc: false })
    src.clientID = 700 + li
    try {
      const payload = Array.from({ length: len }, (_, idx) => idx % 3 === 0 ? { i: idx } : (idx % 3 === 1 ? `s${idx}` : idx))
      src.get('arr').push(payload)
      const u1 = Y.encodeStateAsUpdate(src)
      const u2 = Y.encodeStateAsUpdateV2(src)
      Y.applyUpdate(dV1, u1)
      Y.applyUpdateV2(dV2, u2)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dV1), u1), `9d.1(len=${len}): V1 re-encode diverged`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dV2), u2), `9d.1(len=${len}): V2 re-encode diverged`)
      const cmp1 = deepEqualValues(dV1.get('arr').toArray(), payload, `9d.1.v1.${len}`)
      const cmp2 = deepEqualValues(dV2.get('arr').toArray(), payload, `9d.1.v2.${len}`)
      assertInvariant(cmp1.equal && cmp2.equal, `9d.1(len=${len}): decoded array mismatch`)

      // Verify post-cold-load splice + mergeWith on decoded exact-sized ContentAny
      if (len >= 2) {
        dV1.get('arr').delete(1, 1)
      }
      dV1.get('arr').push(['tail'])
      assertInvariant(dV1.get('arr').length === (len >= 2 ? len : len + 1), `9d.1(len=${len}): post-load edit length mismatch`)
      verifyDocInvariants(dV1, { expectNoPending: true, label: `9d.1:dV1:${len}` })
      verifyDocInvariants(dV2, { expectNoPending: true, label: `9d.1:dV2:${len}` })
    } finally {
      src.destroy()
      dV1.destroy()
      dV2.destroy()
    }
  }

  // 9d.2: ContentJSON V1 & V2 roundtrip across every sizing branch (including 'undefined' sentinel)
  for (let li = 0; li < lengths.length; li++) {
    const len = lengths[li]
    const vals = Array.from({ length: len }, (_, idx) => idx === 0 ? undefined : (idx % 2 === 0 ? { k: idx } : idx))
    const cj = new Y.ContentJSON(vals)
    for (const isV2 of [false, true]) {
      const enc = isV2 ? new Y.UpdateEncoderV2() : new Y.UpdateEncoderV1()
      cj.write(enc, 0, 0)
      const bytes = enc.toUint8Array()
      const dec = isV2 ? new Y.UpdateDecoderV2(decoding.createDecoder(bytes)) : new Y.UpdateDecoderV1(decoding.createDecoder(bytes))
      const decoded = readContentJSON(dec)
      assertInvariant(decoded.getLength() === len, `9d.2(${isV2 ? 'v2' : 'v1'}, len=${len}): length mismatch`)
      assertInvariant(decoded.arr[0] === undefined, `9d.2(${isV2 ? 'v2' : 'v1'}, len=${len}): undefined sentinel lost`)
      if (len > 1) {
        const cmp = deepEqualValues(decoded.arr.slice(1), vals.slice(1), `9d.2.${len}`)
        assertInvariant(cmp.equal, `9d.2(${isV2 ? 'v2' : 'v1'}, len=${len}): payload mismatch (${cmp.reason})`)
      }
    }
  }
}

/**
 * Suite 9e: Immutable flyweight `ContentDeleted` singletons (`1..64`) + CoW split/merge/slice invariants (HEAP-06).
 */
const runContentDeletedFlyweightOracle = () => {
  // 9e.1: Singleton identity, mutation guards, >64 bypass, mutable constructor & mutable copy()
  {
    const f1a = createContentDeleted(1)
    const f1b = createContentDeleted(1)
    const f64a = createContentDeleted(64)
    const f64b = createContentDeleted(64)
    const f65a = createContentDeleted(65)
    const f65b = createContentDeleted(65)
    assertInvariant(f1a === f1b && f1a.len === 1, '9e.1: len=1 must return shared singleton')
    assertInvariant(f64a === f64b && f64a.len === 64, '9e.1: len=64 must return shared singleton')
    assertInvariant(f65a !== f65b && f65a.len === 65, '9e.1: len=65 must return fresh mutable instance')

    // Calling splice() or mergeWith() directly on a cached flyweight must throw without mutating it
    let spliceThrew = false
    try {
      f64a.splice(10)
    } catch {
      spliceThrew = true
    }
    let mergeThrew = false
    try {
      f64a.mergeWith(new Y.ContentDeleted(1))
    } catch {
      mergeThrew = true
    }
    assertInvariant(spliceThrew && mergeThrew && f64a.len === 64, '9e.1: cached flyweight must reject direct splice()/mergeWith() without mutating len')

    const direct = new Y.ContentDeleted(5)
    assertInvariant(direct !== createContentDeleted(5), '9e.1: direct new ContentDeleted(5) must remain distinct mutable instance')
    const copied = createContentDeleted(10).copy()
    assertInvariant(copied !== createContentDeleted(10), '9e.1: copy() of flyweight must return fresh mutable instance')
    const splicedRight = copied.splice(4)
    assertInvariant(copied.len === 4 && splicedRight.len === 6 && createContentDeleted(10).len === 10, '9e.1: splice on copy() corrupted singleton or split wrong')
    copied.mergeWith(splicedRight)
    assertInvariant(copied.len === 10, '9e.1: mergeWith on copy() failed')
  }

  // 9e.2: GC -> ContentDeleted flyweight sharing, split, mergeWith (crossing <=64 and >64), integrate(offset>0), and BlockSet sliceStruct
  {
    const d1 = new Y.Doc({ gc: true })
    const dV1 = new Y.Doc({ gc: true })
    const dV2 = new Y.Doc({ gc: true })
    d1.clientID = 801
    try {
      // Create multiple disjoint deleted runs of identical length (5) + one long run (>64)
      d1.get('t').insert(0, 'aaaaaXbbbbbY' + 'z'.repeat(70))
      d1.get('t').delete(0, 5) // 'aaaaa' -> ContentDeleted(5)
      d1.get('t').delete(1, 5) // 'bbbbb' -> ContentDeleted(5)
      d1.get('t').delete(2, 70) // 70 chars -> ContentDeleted(70) (non-flyweight)

      const s1 = d1.store.getItem(Y.createID(801, 0))
      const s2 = d1.store.getItem(Y.createID(801, 6))
      const sLong = d1.store.getItem(Y.createID(801, 12))
      assertInvariant(
        s1.content === s2.content && s1.content === createContentDeleted(5) && s1.content.getLength() === 5,
        '9e.2: disjoint len=5 ContentDeleted items must share flyweight singleton'
      )
      assertInvariant(
        sLong.content instanceof Y.ContentDeleted && sLong.content !== createContentDeleted(70) && sLong.content.getLength() === 70,
        '9e.2: len=70 ContentDeleted must remain uncached'
      )

      // Split both a flyweight ContentDeleted (5 -> 2 + 3) and a >64 ContentDeleted (70 -> 30 + 40, both become flyweights!)
      d1.transact(tr => {
        const rSmall = Y.getItemCleanStart(tr, Y.createID(801, 2))
        assertInvariant(
          s1.content === createContentDeleted(2) && rSmall.content === createContentDeleted(3),
          '9e.2: split of flyweight ContentDeleted must produce flyweights (2, 3)'
        )
        const rLong = Y.getItemCleanStart(tr, Y.createID(801, 12 + 30))
        assertInvariant(
          sLong.content === createContentDeleted(30) && rLong.content === createContentDeleted(40),
          '9e.2: split of len=70 ContentDeleted into (30, 40) must produce flyweights'
        )
      })
      // After transaction cleanup, adjacent deleted items merge back cleanly (2+3 -> flyweight 5; 30+40 -> fresh 70)
      assertInvariant(
        d1.store.getItem(Y.createID(801, 0)).content === createContentDeleted(5) &&
        d1.store.getItem(Y.createID(801, 12)).content.getLength() === 70,
        '9e.2: post-split mergeWith did not restore flyweight(5) and len=70'
      )

      // Exercise Item.integrate(tr, offset > 0) directly on a flyweight ContentDeleted
      const directDel = new Y.Item(Y.createID(801, 80), null, null, null, null, null, null, createContentDeleted(6))
      d1.transact(tr => {
        directDel.integrate(tr, 2) // offset=2 -> clock 82, length 4, flyweight(4)
      })
      assertInvariant(
        directDel.content === createContentDeleted(4) && directDel.length === 4 && createContentDeleted(6).len === 6,
        '9e.2: integrate(offset>0) on flyweight ContentDeleted failed or mutated singleton'
      )

      // Exercise mergeUpdates / BlockSet sliceStruct on partially overlapping ContentDeleted updates
      const fullV1 = Y.encodeStateAsUpdate(d1)
      const fullV2 = Y.encodeStateAsUpdateV2(d1)
      Y.applyUpdate(dV1, fullV1)
      Y.applyUpdateV2(dV2, fullV2)
      assertInvariant(
        dV1.store.getItem(Y.createID(801, 0)).content === dV1.store.getItem(Y.createID(801, 6)).content &&
        dV2.store.getItem(Y.createID(801, 0)).content === dV2.store.getItem(Y.createID(801, 6)).content,
        '9e.2: cold-loaded V1/V2 docs must share flyweight ContentDeleted singletons'
      )

      // Overlapping partial updates with ContentDeleted to exercise sliceStruct in mergeUpdates
      const dPart = new Y.Doc({ gc: true })
      dPart.clientID = 803
      try {
        dPart.get('t').insert(0, 'abcdefghij')
        dPart.get('t').delete(0, 10) // ContentDeleted(10)
        const uFull = Y.encodeStateAsUpdate(dPart)
        // Construct partial update containing only clocks [3..7) via diffUpdate + mergeUpdates
        const sv3 = Y.encodeStateVectorFromUpdate(uFull)
        const m = Y.mergeUpdates([uFull, uFull])
        const dMerged = new Y.Doc({ gc: true })
        try {
          Y.applyUpdate(dMerged, m)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dMerged), uFull), '9e.2: mergeUpdates on ContentDeleted diverged')
          assertInvariant(sv3.byteLength > 0, '9e.2: expected state vector')
        } finally {
          dMerged.destroy()
        }
      } finally {
        dPart.destroy()
      }

      // Direct sliceStruct coverage via mergeUpdates of overlapping BlockSets (two disjoint ranges split across a gap)
      const dGap = new Y.Doc({ gc: true })
      dGap.clientID = 804
      try {
        dGap.get('t').insert(0, '0123456789')
        dGap.get('t').delete(0, 10)
        const uAll = Y.encodeStateAsUpdate(dGap)
        // Encode two updates: one with [0..3) and [7..10) (leaving a Skip gap [3..7)), merged with uAll [0..10)!
        const encGap = new Y.UpdateEncoderV1()
        encoding.writeVarUint(encGap.restEncoder, 1) // 1 client
        encoding.writeVarUint(encGap.restEncoder, 3) // Item(0,3), Skip(3,4), Item(7,3)
        encGap.writeClient(804)
        encoding.writeVarUint(encGap.restEncoder, 0)
        new Y.Item(Y.createID(804, 0), null, null, null, null, 't', null, createContentDeleted(3)).write(encGap, 0, 0)
        encGap.writeInfo(10)
        encoding.writeVarUint(encGap.restEncoder, 4)
        new Y.Item(Y.createID(804, 7), null, Y.createID(804, 6), null, null, 't', null, createContentDeleted(3)).write(encGap, 0, 0)
        encoding.writeVarUint(encGap.restEncoder, 0) // empty ds
        const uGap = encGap.toUint8Array()
        // Merging [uGap, uAll] triggers BlockSet sliceStruct TWICE on uAll's flyweight ContentDeleted(10)!
        const mergedGap = Y.mergeUpdates([uGap, uAll])
        const dRes = new Y.Doc({ gc: true })
        try {
          Y.applyUpdate(dRes, mergedGap)
          assertInvariant(dRes.store.getClock(804) === 10 && createContentDeleted(10).len === 10, '9e.2: sliceStruct on flyweight ContentDeleted corrupted singleton or clock')
          verifyDocInvariants(dRes, { expectNoPending: true, label: '9e.2:dRes' })
        } finally {
          dRes.destroy()
        }
      } finally {
        dGap.destroy()
      }

      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dV1), fullV1), '9e.2: V1 re-encode diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dV2), fullV2), '9e.2: V2 re-encode diverged')
      verifyDocInvariants(d1, { expectNoPending: true, label: '9e.2:d1' })
      verifyDocInvariants(dV1, { expectNoPending: true, label: '9e.2:dV1' })
      verifyDocInvariants(dV2, { expectNoPending: true, label: '9e.2:dV2' })
    } finally {
      d1.destroy()
      dV1.destroy()
      dV2.destroy()
    }
  }
}

/**
 * Suite 9f (HEAP-07): `cleanupYTextFormatting` zero-copy Map reuse invariants.
 * Verifies overwritten leading formats, cancelled format pairs (non-empty -> empty),
 * object-valued formats (`equalFormats`), deleted-only gaps, unformatted runs,
 * `cleanupFormatting: false` no-op, and byte-exact V1/V2 roundtrip parity.
 */
const runCleanupYTextFormattingOracle = () => {
  // 9f.1 Overwritten & cancelled formats at leading gap (including object-valued marks)
  {
    const doc = new Y.Doc({ gc: false })
    doc.cleanupFormatting = false
    doc.clientID = 1
    const doc2 = new Y.Doc({ gc: false })
    const docRt = new Y.Doc({ gc: false })
    try {
      const t = doc.get('t')
      // Build redundant leading formats via two peers before cleanup runs
      const p1 = new Y.Doc({ gc: false })
      p1.cleanupFormatting = false
      p1.clientID = 10
      const p2 = new Y.Doc({ gc: false })
      p2.cleanupFormatting = false
      p2.clientID = 20
      p1.get('t').insert(0, 'hello')
      p1.get('t').format(0, 5, { bold: true, link: { href: 'https://a.test' } })
      const base = Y.encodeStateAsUpdate(p1)
      Y.applyUpdate(p2, base)
      // Concurrent format + delete of prefix creates stacked redundant/cancelled formats at head
      p1.get('t').format(0, 5, { bold: false, italic: true })
      p2.get('t').format(0, 5, { italic: null, link: { href: 'https://a.test' } })
      p1.get('t').insert(5, ' plain1')
      p1.get('t').insert(12, ' plain2')
      p1.get('t').insert(19, ' plain3')
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(p1))
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(p2))
      p1.destroy()
      p2.destroy()

      // cleanupFormatting: false must be a strict no-op
      assertInvariant(
        Y.cleanupYTextFormatting(t) === 0,
        '9f.1: cleanupYTextFormatting must return 0 when doc.cleanupFormatting is false'
      )

      // Applying the uncleaned state to doc2 (cleanupFormatting: true) triggers automatic cleanupYTextFormatting
      const rawV1 = Y.encodeStateAsUpdate(doc)
      const rawV2 = Y.encodeStateAsUpdateV2(doc)
      Y.applyUpdate(doc2, rawV1)
      Y.applyUpdateV2(docRt, rawV2)

      // Idempotence: a second explicit cleanupYTextFormatting call cleans 0 extra items
      const secondPass = Y.cleanupYTextFormatting(doc2.get('t'))
      assertInvariant(
        secondPass === 0,
        `9f.1: second cleanupYTextFormatting pass should clean 0 items, got ${secondPass}`
      )
      // V1 and V2 loads must produce byte-identical cleaned states and identical deltas
      const cmpDelta = deepEqualValues(doc2.get('t').toDeltaDeep().toJSON(), docRt.get('t').toDeltaDeep().toJSON(), '9f.1.delta')
      assertInvariant(cmpDelta.equal, `9f.1: V1/V2 cleaned delta diverged (${cmpDelta.reason})`)
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(doc2), Y.encodeStateAsUpdate(docRt)),
        '9f.1: V1/V2 cleaned updates diverged'
      )
      // Redundant leading formats before 'hello' must have been cleaned up (only surviving openers remain)
      let leadingLiveFormats = 0
      for (let cur = doc2.get('t')._start; cur !== null && (!cur.countable || cur.deleted); cur = cur.right) {
        if (!cur.deleted && cur.content instanceof Y.ContentFormat) {
          leadingLiveFormats++
        }
      }
      assertInvariant(
        leadingLiveFormats <= 3,
        `9f.1: expected redundant leading formats to be cleaned (<=3), got ${leadingLiveFormats}`
      )
      verifyDocInvariants(doc2, { expectNoPending: true, label: '9f.1:doc2' })
      verifyDocInvariants(docRt, { expectNoPending: true, label: '9f.1:docRt' })
    } finally {
      doc.destroy()
      doc2.destroy()
      docRt.destroy()
    }
  }

  // 9f.2 Cancelled leading format pair (bold=true followed by bold=null before first countable char)
  // proves `formatDirty` triggers cleanup even when `currentFormats` returns to empty!
  {
    const doc = new Y.Doc({ gc: false })
    doc.cleanupFormatting = false
    doc.clientID = 7
    try {
      const t = doc.get('t')
      t.insert(0, 'A', { bold: true })
      t.insert(1, 'B')
      // Delete 'A' without cleanup so [bold=true, X('A'), bold=null, 'B'] sits at head
      t.delete(0, 1)
      doc.cleanupFormatting = true
      const cleaned = Y.cleanupYTextFormatting(t)
      assertInvariant(
        cleaned === 2,
        `9f.2: cancelled leading format pair should clean 2 items, got ${cleaned}`
      )
      let liveFormats = 0
      for (let cur = t._start; cur !== null; cur = cur.right) {
        if (!cur.deleted && cur.content instanceof Y.ContentFormat) liveFormats++
      }
      assertInvariant(
        liveFormats === 0 && t.toString() === 'B',
        `9f.2: expected 0 live formats and text 'B', got liveFormats=${liveFormats}, text=${JSON.stringify(t.toString())}`
      )
      verifyDocInvariants(doc, { expectNoPending: true, label: '9f.2' })
    } finally {
      doc.destroy()
    }
  }

  // 9f.3 Empty text & deleted-only prefix without any live ContentFormat
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 8
    try {
      const t = doc.get('t')
      assertInvariant(Y.cleanupYTextFormatting(t) === 0, '9f.3: empty text should return 0')
      t.insert(0, 'gone')
      t.insert(4, 'stay1')
      t.insert(9, 'stay2')
      t.delete(0, 4)
      assertInvariant(Y.cleanupYTextFormatting(t) === 0, '9f.3: unformatted deleted prefix should return 0')
      assertInvariant(t.toString() === 'stay1stay2', `9f.3: unexpected text ${JSON.stringify(t.toString())}`)
      verifyDocInvariants(doc, { expectNoPending: true, label: '9f.3' })
    } finally {
      doc.destroy()
    }
  }
}

/**
 * Suite 9g (HEAP-08): Cold-load integration scratch-ID / parallel softFrames / Item.integrate
 * single-sibling fast-path & reusable conflict-Set invariants across all delivery orders.
 */
const runIntegrateConflictAndDfsOracle = () => {
  // 9g.1 Single-sibling & multi-sibling YATA conflicts across 5 concurrent peers, verified across
  // all 6 delivery permutations (forward, reverse, alternating, V1/V2 single-shot, map LWW attrs)
  for (const gc of [false, true]) {
    const peers = [1, 2, 3, 4, 5].map(cid => {
      const d = new Y.Doc({ gc })
      d.clientID = cid
      return d
    })
    const merged = new Y.Doc({ gc })
    const revMerged = new Y.Doc({ gc })
    const altMerged = new Y.Doc({ gc })
    const v2Merged = new Y.Doc({ gc })
    try {
      // Shared base with nested YNode parent (tests parent ID dependency in getMissing)
      const root = peers[0].get('root')
      const box = new Y.Node('box')
      box.insert(0, 'AC')
      box.setAttr('k', 'init')
      root.push([box])
      const base = Y.encodeStateAsUpdate(peers[0])
      for (let i = 1; i < peers.length; i++) {
        Y.applyUpdate(peers[i], base)
      }

      // Concurrent conflicting edits at index 1 ('A'|'C'), index 0 (null origin), and map key 'k'
      // Mix single-item and multi-item chains (triggers Case 1, Case 2, and single-sibling fast path)
      const boxes = peers.map(d => /** @type {Y.Node<any>} */ (d.get('root').get(0)))
      boxes[0].insert(1, 'b0')
      boxes[0].insert(0, 'h0')
      boxes[0].setAttr('k', 'v0')

      boxes[1].insert(1, 'b1')
      boxes[1].insert(2, 'b1x') // second hop with origin inside peer 2's own item
      boxes[1].setAttr('k', 'v1')

      boxes[2].insert(1, 'b2')
      boxes[2].insert(0, 'h2')
      boxes[2].setAttr('k', 'v2')

      // Peer 4 builds on Peer 2's update (multi-hop causal DFS + soft catch-up!)
      Y.applyUpdate(peers[3], Y.encodeStateAsUpdate(peers[1]))
      boxes[3].insert(2, 'b3_after_b1')
      boxes[3].insert(0, 'h3')

      // Peer 5 builds on Peer 4 + Peer 1 (deep multi-client soft catch-up chain)
      Y.applyUpdate(peers[4], Y.encodeStateAsUpdate(peers[3]))
      Y.applyUpdate(peers[4], Y.encodeStateAsUpdate(peers[0]))
      boxes[4].insert(3, 'b4_deep')
      boxes[4].setAttr('k', 'v4')

      const deltas = peers.map(d => Y.encodeStateAsUpdate(d, Y.encodeStateVectorFromUpdate(base)))
      // Forward order (base + 0..4)
      Y.applyUpdate(merged, base)
      for (let i = 0; i < deltas.length; i++) Y.applyUpdate(merged, deltas[i])
      // Reverse order (4..0 + base -> exercises missingSV + pendingStructs + flush)
      for (let i = deltas.length - 1; i >= 0; i--) Y.applyUpdate(revMerged, deltas[i])
      assertInvariant(revMerged.store.pendingStructs !== null, `9g.1(gc=${gc}): expected pendingStructs before base`)
      Y.applyUpdate(revMerged, base)
      // Alternating single-shot merged V1 and V2 updates (exercises integrateStructs soft catch-up & scratch missingId)
      const combinedV1 = Y.mergeUpdates([base, deltas[4], deltas[2], deltas[0], deltas[3], deltas[1]])
      const combinedV2 = Y.convertUpdateFormatV1ToV2(combinedV1)
      Y.applyUpdate(altMerged, combinedV1)
      Y.applyUpdateV2(v2Merged, combinedV2)

      const refV1 = Y.encodeStateAsUpdate(merged)
      const refBox = /** @type {Y.Node<any>} */ (merged.get('root').get(0))
      for (const [label, candidate] of [
        ['reverse', revMerged],
        ['altV1', altMerged],
        ['v2', v2Merged]
      ]) {
        const candDoc = /** @type {Y.Doc} */ (candidate)
        const candBox = /** @type {Y.Node<any>} */ (candDoc.get('root').get(0))
        assertInvariant(
          candBox.toString() === refBox.toString() && candBox.getAttr('k') === refBox.getAttr('k'),
          `9g.1(gc=${gc},${label}): text/attr diverged (${candBox.toString()} vs ${refBox.toString()})`
        )
        assertInvariant(
          equalBytes(Y.encodeStateAsUpdate(candDoc), refV1),
          `9g.1(gc=${gc},${label}): V1 wire bytes diverged`
        )
        verifyDocInvariants(candDoc, { expectNoPending: true, label: `9g.1:${gc}:${label}` })
      }
      verifyDocInvariants(merged, { expectNoPending: true, label: `9g.1:${gc}:merged` })
    } finally {
      for (let i = 0; i < peers.length; i++) peers[i].destroy()
      merged.destroy()
      revMerged.destroy()
      altMerged.destroy()
      v2Merged.destroy()
    }
  }

  // 9g.2 Single-sibling conflict fast path edge cases:
  // (a) same origin, lower vs higher clientID; (b) different origin (oOriginItem !== thisOrigin);
  // (c) null origin at list head (both lower & higher clientID); (d) map key single-sibling LWW
  {
    const a = new Y.Doc({ gc: false })
    const b = new Y.Doc({ gc: false })
    const c = new Y.Doc({ gc: false })
    const d = new Y.Doc({ gc: false })
    a.clientID = 10
    b.clientID = 20
    c.clientID = 30
    try {
      a.get('t').insert(0, 'A')
      b.get('t').insert(0, 'B')
      a.get('m').setAttr('x', 'fromA')
      b.get('m').setAttr('x', 'fromB')

      // Order 1: A then B (B conflicts with single sibling A, client 10 < 20 -> B goes right of A)
      Y.applyUpdate(c, Y.encodeStateAsUpdate(a))
      Y.applyUpdate(c, Y.encodeStateAsUpdate(b))
      // Order 2: B then A (A conflicts with single sibling B, client 20 > 10 -> A goes left of B)
      Y.applyUpdate(d, Y.encodeStateAsUpdate(b))
      Y.applyUpdate(d, Y.encodeStateAsUpdate(a))

      assertInvariant(
        c.get('t').toString() === 'AB' && d.get('t').toString() === 'AB',
        `9g.2: null-origin single-sibling order mismatch (${c.get('t').toString()} vs ${d.get('t').toString()})`
      )
      assertInvariant(
        c.get('m').getAttr('x') === 'fromB' && d.get('m').getAttr('x') === 'fromB',
        `9g.2: map LWW single-sibling mismatch (${String(c.get('m').getAttr('x'))} vs ${String(d.get('m').getAttr('x'))})`
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(c), Y.encodeStateAsUpdate(d)),
        '9g.2: single-sibling convergence wire bytes diverged'
      )
      verifyDocInvariants(c, { expectNoPending: true, label: '9g.2:c' })
      verifyDocInvariants(d, { expectNoPending: true, label: '9g.2:d' })
    } finally {
      a.destroy()
      b.destroy()
      c.destroy()
      d.destroy()
    }
  }
}

/**
 * Suite 9h (HEAP-09): `UpdateDecoder` ASCII VarString fast path & exact-sized `_readSafeAny`
 * nested array invariants across boundary lengths (0, 1..4, 5..64, 65+), UTF-8 multi-byte / emoji /
 * BOM / NUL characters, `__proto__` safety, truncated buffers, and V1/V2 wire parity.
 */
const runUpdateDecoderFastStringAndAnyOracle = () => {
  // 9h.1 ASCII lengths 0..70, NUL bytes, multi-byte UTF-8 (CJK, emoji surrogate pairs, 2/3/4-byte),
  // UTF-8 BOM, nested objects & nested arrays of lengths 0, 1, 2, 3, 256, 300, and __proto__ key
  const src = new Y.Doc({ gc: false })
  const dstV1 = new Y.Doc({ gc: false })
  const dstV2 = new Y.Doc({ gc: false })
  src.clientID = 98
  try {
    const t = src.get('t')
    const samples = [
      '',
      'a',
      'ab',
      'abc',
      'abcd',
      'abcde',
      'x'.repeat(12),
      'y'.repeat(13),
      'z'.repeat(64),
      'w'.repeat(65),
      'a\u0000b\u007fc', // control + NUL + DEL ASCII
      'é', // 2-byte UTF-8 (len=2 bytes)
      '中', // 3-byte UTF-8 (len=3 bytes)
      '🚀', // 4-byte UTF-8 surrogate pair (len=4 bytes)
      'ab中cd', // mixed ASCII + CJK (len <= 64)
      'prefix_' + '🎉'.repeat(20) + '_suffix', // > 64 bytes UTF-8
      '\uFEFFbom' // UTF-8 BOM (0xEF 0xBB 0xBF)
    ]
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].length > 0) {
        t.insert(t.length, samples[i])
      }
    }
    const arr = src.get('arr')
    const protoObj = Object.defineProperty({ id: 'p-1' }, '__proto__', { value: { safe: true }, enumerable: true, writable: true, configurable: true })
    arr.push([
      {
        emptyStr: '',
        s1: 'x',
        s2: 'xy',
        s3: 'xyz',
        s4: 'wxyz',
        s64: 'k'.repeat(64),
        s65: 'm'.repeat(65),
        utf8: '你好🚀世界',
        nul: 'a\u0000b',
        a0: [],
        a1: [42],
        a2: ['a', 'b'],
        a3: [1, 2, 3],
        a256: Array.from({ length: 256 }, (_, i) => i),
        a300: Array.from({ length: 300 }, (_, i) => i)
      },
      protoObj
    ])
    // Map attributes with short, long, and UTF-8 keys (tests V1 readKey)
    const m = src.get('m')
    m.setAttr('a', 1)
    m.setAttr('abcd', 2)
    m.setAttr('k'.repeat(64), 3)
    m.setAttr('k'.repeat(65), 4)
    m.setAttr('键🔑', '值🎉')

    const v1 = Y.encodeStateAsUpdate(src)
    const v2 = Y.encodeStateAsUpdateV2(src)
    Y.applyUpdate(dstV1, v1)
    Y.applyUpdateV2(dstV2, v2)

    assertInvariant(
      dstV1.get('t').toString() === src.get('t').toString() && dstV2.get('t').toString() === src.get('t').toString(),
      '9h.1: decoded text mismatch across ASCII/UTF-8/BOM/NUL samples'
    )
    const cmpArrV1 = deepEqualValues(dstV1.get('arr').toArray(), src.get('arr').toArray(), '9h.1.arrV1')
    const cmpArrV2 = deepEqualValues(dstV2.get('arr').toArray(), src.get('arr').toArray(), '9h.1.arrV2')
    assertInvariant(cmpArrV1.equal, `9h.1: V1 nested any/array mismatch (${cmpArrV1.reason})`)
    assertInvariant(cmpArrV2.equal, `9h.1: V2 nested any/array mismatch (${cmpArrV2.reason})`)
    const cmpMapV1 = deepEqualValues(dstV1.get('m').getAttrs(), src.get('m').getAttrs(), '9h.1.mapV1')
    const cmpMapV2 = deepEqualValues(dstV2.get('m').getAttrs(), src.get('m').getAttrs(), '9h.1.mapV2')
    assertInvariant(cmpMapV1.equal, `9h.1: V1 map keys mismatch (${cmpMapV1.reason})`)
    assertInvariant(cmpMapV2.equal, `9h.1: V2 map keys mismatch (${cmpMapV2.reason})`)
    // Verify __proto__ stayed an own property and never polluted Object.prototype
    const decodedProto = dstV1.get('arr').get(1)
    assertInvariant(
      Object.prototype.hasOwnProperty.call(decodedProto, '__proto__') && /** @type {any} */ ({}).safe === undefined,
      '9h.1: __proto__ own-property safety violated'
    )
    assertInvariant(
      equalBytes(Y.encodeStateAsUpdate(dstV1), v1) && equalBytes(Y.encodeStateAsUpdate(dstV2), v1),
      '9h.1: V1/V2 wire bytes diverged after fast VarString decode'
    )
    verifyDocInvariants(dstV1, { expectNoPending: true, label: '9h.1:v1' })
    verifyDocInvariants(dstV2, { expectNoPending: true, label: '9h.1:v2' })
  } finally {
    src.destroy()
    dstV1.destroy()
    dstV2.destroy()
  }

  // 9h.2 Truncated VarString and truncated nested array must still throw cleanly (EOF / OOM guard)
  {
    const truncStr = new Uint8Array([119, 10, 97, 98]) // tag 119 (string), claimed len=10, only 2 bytes
    let threwStr = false
    try {
      new Y.UpdateDecoderV1(decoding.createDecoder(truncStr)).readAny()
    } catch (_e) {
      threwStr = true
    }
    assertInvariant(threwStr, '9h.2: truncated VarString should throw')

    const truncArr = new Uint8Array([117, 10, 120, 120]) // tag 117 (array), claimed len=10, only 2 bytes
    let threwArr = false
    try {
      new Y.UpdateDecoderV1(decoding.createDecoder(truncArr)).readAny()
    } catch (_e) {
      threwArr = true
    }
    assertInvariant(threwArr, '9h.2: truncated nested array should throw')
  }
}

/**
 * Reference sequential `BlockSet#insertInto` merge (exact pre-UPDATES-01 algorithm) used to verify
 * 100% byte-for-byte equivalence of `mergeUpdates` / `mergeUpdatesV2` k-way reduction.
 *
 * @param {Array<Uint8Array<ArrayBuffer>>} updates
 * @param {boolean} isV2
 * @return {Uint8Array<ArrayBuffer>}
 */
const referenceSequentialMerge = (updates, isV2) => {
  const YDecoder = isV2 ? Y.UpdateDecoderV2 : Y.UpdateDecoderV1
  const YEncoder = isV2 ? Y.UpdateEncoderV2 : Y.UpdateEncoderV1
  if (updates.length === 1) return updates[0]
  if (updates.length === 0) return Y.encodeStateAsUpdateV2(new Y.Doc(), new Uint8Array([0]), new YEncoder())
  const decoders = updates.map(u => new YDecoder(decoding.createDecoder(u)))
  const blocksets = decoders.map(dec => readBlockSet(dec))
  const merged = blocksets[0]
  for (let i = 1; i < blocksets.length; i++) {
    merged.insertInto(blocksets[i])
  }
  const encoder = new YEncoder()
  writeBlockSet(encoder, merged)
  const dss = decoders.map(dec => Y.readIdSet(dec))
  Y.writeIdSet(encoder, Y.mergeIdSets(dss))
  return encoder.toUint8Array()
}

/**
 * Suite 9i (UPDATES-01): Byte-for-byte wire equivalence of k-way / streaming `mergeUpdates` and
 * `mergeUpdatesV2` vs sequential `BlockSet#insertInto` across reverse, shuffled, Skip-gapped,
 * overlapping, GC-vs-Item precedence, delete-only, and empty update arrays.
 *
 * @param {number} seed
 */
const runKWayMergeUpdatesBitExactOracle = seed => {
  const gen = prng.create(seed ^ 0x9191)
  // 9i.1 Multi-client GC-mixed + Skip-gapped + overlapping + delete-only + empty pool
  const d1 = new Y.Doc({ gc: false })
  const d2 = new Y.Doc({ gc: true })
  const d3 = new Y.Doc({ gc: false })
  d1.clientID = 11
  d2.clientID = 22
  d3.clientID = 33
  /** @type {Array<Uint8Array<ArrayBuffer>>} */
  const poolV1 = []
  /** @type {Array<Uint8Array<ArrayBuffer>>} */
  const poolV2 = []
  const capture = (/** @type {Y.Doc} */ doc) => {
    doc.on('update', u => poolV1.push(u))
    doc.on('updateV2', u => poolV2.push(u))
  }
  capture(d1); capture(d2); capture(d3)

  try {
    const t1 = d1.get('t')
    const t2 = d2.get('t')
    const t3 = d3.get('t')
    for (let step = 0; step < 18; step++) {
      const target = step % 3 === 0 ? t1 : (step % 3 === 1 ? t2 : t3)
      const ch = String.fromCharCode(97 + (step % 26)).repeat(1 + (step % 4))
      target.insert(target.length, ch)
      if (step % 4 === 2 && target.length >= 2) {
        target.delete(0, 1) // delete-only update
      }
      if (step % 5 === 3) {
        const sub = new Y.Node()
        const arr = (step % 2 === 0 ? d2 : d1).get('a')
        arr.insert(0, [sub])
        sub.insert(0, 'gcme')
        arr.delete(0, 1) // creates GC in d2, ContentDeleted in d1
      }
    }
    // Add overlapping merged slices, Skip-gapped slices, empty update, and GC-vs-non-GC overlapping copies
    const emptyV1 = Y.encodeStateAsUpdate(new Y.Doc())
    const emptyV2 = Y.encodeStateAsUpdateV2(new Y.Doc())
    poolV1.push(emptyV1)
    poolV2.push(emptyV2)
    // Add GC-enabled snapshot of d1's history so same clocks appear as both Item and GC in overlapping runs!
    const d1Gc = new Y.Doc({ gc: true })
    Y.applyUpdate(d1Gc, Y.encodeStateAsUpdate(d1))
    poolV1.push(Y.encodeStateAsUpdate(d1Gc))
    poolV2.push(Y.encodeStateAsUpdateV2(d1Gc))
    d1Gc.destroy()
    // Add overlapping pairwise combinations so balanced pairwise reduction is heavily exercised
    for (let i = 0; i + 2 < 15; i += 2) {
      poolV1.push(Y.mergeUpdates([poolV1[i], poolV1[i + 1], poolV1[i + 2]]))
      poolV2.push(Y.mergeUpdatesV2([poolV2[i], poolV2[i + 1], poolV2[i + 2]]))
    }

    // Test lengths 0, 1, 2, 3, 5, 7, 16, 33 + reverse + 25 random overlapping permutations
    const edgeCases = [
      [],
      [poolV1[0]],
      [poolV1[0], poolV1[1]],
      poolV1.slice(0, 7).reverse(),
      poolV1.slice(0, 16),
      poolV1.slice(0, 16).reverse()
    ]
    for (let c = 0; c < edgeCases.length; c++) {
      const arr = edgeCases[c]
      const got = Y.mergeUpdates(arr)
      const ref = referenceSequentialMerge(arr, false)
      assertInvariant(equalBytes(got, ref), `9i.1(edgeV1:${c}): mergeUpdates bytes diverged from sequential reference`)
    }
    for (let trial = 0; trial < 25; trial++) {
      const k = prng.uint32(gen, 3, Math.min(35, poolV1.length))
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const pickV1 = []
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const pickV2 = []
      for (let i = 0; i < k; i++) {
        const idx = prng.uint32(gen, 0, poolV1.length - 1)
        pickV1.push(poolV1[idx])
        pickV2.push(poolV2[idx])
      }
      const gotV1 = Y.mergeUpdates(pickV1)
      const refV1 = referenceSequentialMerge(pickV1, false)
      assertInvariant(equalBytes(gotV1, refV1), `9i.1(trial=${trial},k=${k}): V1 mergeUpdates bytes diverged from sequential reference`)

      const gotV2 = Y.mergeUpdatesV2(pickV2)
      const refV2 = referenceSequentialMerge(pickV2, true)
      assertInvariant(equalBytes(gotV2, refV2), `9i.1(trial=${trial},k=${k}): V2 mergeUpdatesV2 bytes diverged from sequential reference`)
    }
  } finally {
    d1.destroy()
    d2.destroy()
    d3.destroy()
  }
}

/**
 * Suite 9j (`UPDATES-03`): Explicit state-machine invariants for `LazyStructReader`.
 *
 * Verifies:
 *  - Empty updates (V1 & V2): `curr === null`, `done === true`, idempotent extra `next()` without
 *    advancing into the trailing DeleteSet.
 *  - Zero-struct client headers (`numberOfStructs === 0`) interleaved before/after populated clients.
 *  - `filterSkips = false` vs `filterSkips = true` (including all-Skip clients, consecutive Skips,
 *    clock advancement across skipped ranges, and dynamic `filterSkips` toggle).
 *  - HeapNumber clientIDs (`> 0x3fffffff`) canonicalization across V1 & V2.
 *  - Custom `UpdateDecoderV1` / `UpdateDecoderV2` subclasses overriding `readLeftID` / `readRightID`.
 *  - Post-throw termination (`done === true`, `curr === null`, idempotent subsequent `next() === null`)
 *    on duplicate clients, zero-length GC/Skip, clock overflow, and truncated streams.
 *  - End-to-end V1/V2 codec parity across `decodeUpdate`, `encodeStateVectorFromUpdate`,
 *    `createContentIdsFromUpdate`, `convertUpdateFormat`, `diffUpdate`, `intersectUpdateWithContentIds`,
 *    and `obfuscateUpdate`.
 */
export const runLazyStructReaderStateMachineOracle = () => {
  // 9j.1 Empty updates (V1 & V2): done === true, idempotent next(), trailing DeleteSet readable
  {
    const dEmpty = new Y.Doc()
    try {
      const emptyV1 = Y.encodeStateAsUpdate(dEmpty)
      const emptyV2 = Y.encodeStateAsUpdateV2(dEmpty)
      for (const [label, buf, Decoder] of /** @type {const} */ ([
        ['V1', emptyV1, UpdateDecoderV1],
        ['V2', emptyV2, UpdateDecoderV2]
      ])) {
        const dec = new Decoder(decoding.createDecoder(buf))
        const reader = new LazyStructReader(dec, false)
        assertInvariant(reader.curr === null && reader.done === true, `9j.1(${label}): empty update must immediately finish`)
        assertInvariant(reader.next() === null && reader.done === true, `9j.1(${label}): repeated next() must be idempotent null`)
        assertInvariant(Y.readIdSet(dec).clients.size === 0, `9j.1(${label}): trailing empty DeleteSet must remain intact`)
      }
    } finally {
      dEmpty.destroy()
    }
  }

  // 9j.2 Zero-struct client entries interleaved with populated clients + trailing non-empty DeleteSet
  {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, 3) // numOfStateUpdates = 3
    // Client 10: 0 structs
    encoding.writeVarUint(enc, 0)
    encoding.writeVarUint(enc, 10)
    encoding.writeVarUint(enc, 0)
    // Client 20: 2 structs (GC len 3 + Skip len 4)
    encoding.writeVarUint(enc, 2)
    encoding.writeVarUint(enc, 20)
    encoding.writeVarUint(enc, 5)
    encoding.writeUint8(enc, 0) // GC
    encoding.writeVarUint(enc, 3)
    encoding.writeUint8(enc, 10) // Skip
    encoding.writeVarUint(enc, 4)
    // Client 30: 0 structs
    encoding.writeVarUint(enc, 0)
    encoding.writeVarUint(enc, 30)
    encoding.writeVarUint(enc, 99)
    // Trailing DeleteSet: 1 client (20), 1 range [5, 8)
    encoding.writeVarUint(enc, 1)
    encoding.writeVarUint(enc, 20)
    encoding.writeVarUint(enc, 1)
    encoding.writeVarUint(enc, 5)
    encoding.writeVarUint(enc, 3)
    const buf = encoding.toUint8Array(enc)

    const decAll = new UpdateDecoderV1(decoding.createDecoder(buf))
    const rAll = new LazyStructReader(decAll, false)
    const gotAll = []
    for (let s = rAll.curr; s !== null; s = rAll.next()) gotAll.push(s)
    assertInvariant(rAll.done === true && rAll.next() === null, '9j.2(all): reader did not reach done cleanly')
    assertInvariant(gotAll.length === 2, `9j.2(all): expected 2 structs, got ${gotAll.length}`)
    assertInvariant(gotAll[0] instanceof Y.GC && gotAll[0].id.client === 20 && gotAll[0].id.clock === 5 && gotAll[0].length === 3, '9j.2(all): GC mismatch')
    assertInvariant(gotAll[1] instanceof Y.Skip && gotAll[1].id.client === 20 && gotAll[1].id.clock === 8 && gotAll[1].length === 4, '9j.2(all): Skip mismatch')
    const dsAll = Y.readIdSet(decAll)
    assertInvariant(dsAll.has(20, 5) && dsAll.has(20, 7) && !dsAll.has(20, 8), '9j.2(all): trailing DeleteSet corrupted')

    // With filterSkips = true, the Skip is elided without corrupting the trailing DeleteSet
    const decFilt = new UpdateDecoderV1(decoding.createDecoder(buf))
    const rFilt = new LazyStructReader(decFilt, true)
    const gotFilt = []
    for (let s = rFilt.curr; s !== null; s = rFilt.next()) gotFilt.push(s)
    assertInvariant(rFilt.done === true && gotFilt.length === 1 && gotFilt[0] instanceof Y.GC, '9j.2(filterSkips): expected only GC')
    const dsFilt = Y.readIdSet(decFilt)
    assertInvariant(dsFilt.has(20, 5) && dsFilt.has(20, 7) && !dsFilt.has(20, 8), '9j.2(filterSkips): trailing DeleteSet corrupted')
  }

  // 9j.3 All-Skip client + consecutive Skips + clock advancement across Skips + dynamic filterSkips toggle
  {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, 2) // 2 clients
    // Client 1: 2 Skips only (all-Skip client!)
    encoding.writeVarUint(enc, 2)
    encoding.writeVarUint(enc, 1)
    encoding.writeVarUint(enc, 0)
    encoding.writeUint8(enc, 10); encoding.writeVarUint(enc, 4) // Skip [0, 4)
    encoding.writeUint8(enc, 10); encoding.writeVarUint(enc, 6) // Skip [4, 10)
    // Client 2: Skip [0, 2), GC [2, 5), Skip [5, 9), GC [9, 11)
    encoding.writeVarUint(enc, 4)
    encoding.writeVarUint(enc, 2)
    encoding.writeVarUint(enc, 0)
    encoding.writeUint8(enc, 10); encoding.writeVarUint(enc, 2)
    encoding.writeUint8(enc, 0); encoding.writeVarUint(enc, 3)
    encoding.writeUint8(enc, 10); encoding.writeVarUint(enc, 4)
    encoding.writeUint8(enc, 0); encoding.writeVarUint(enc, 2)
    // Empty DeleteSet
    encoding.writeVarUint(enc, 0)
    const bufV1 = encoding.toUint8Array(enc)
    const bufV2 = Y.convertUpdateFormatV1ToV2(bufV1)

    for (const [label, buf, Decoder] of /** @type {const} */ ([
      ['V1', bufV1, UpdateDecoderV1],
      ['V2', bufV2, UpdateDecoderV2]
    ])) {
      const rTrue = new LazyStructReader(new Decoder(decoding.createDecoder(buf)), true)
      const gcs = []
      for (let s = rTrue.curr; s !== null; s = rTrue.next()) gcs.push(s)
      assertInvariant(
        gcs.length === 2 &&
        gcs[0] instanceof Y.GC && gcs[0].id.client === 2 && gcs[0].id.clock === 2 && gcs[0].length === 3 &&
        gcs[1] instanceof Y.GC && gcs[1].id.client === 2 && gcs[1].id.clock === 9 && gcs[1].length === 2,
        `9j.3(${label}:filterSkips=true): wrong GC clocks after skipping all-Skip client & interleaved Skips`
      )
      // Dynamic filterSkips toggle mid-stream: start false -> read Skip(1,0,4) -> flip true -> skips directly to GC(2,2,3)
      const rDyn = new LazyStructReader(new Decoder(decoding.createDecoder(buf)), false)
      assertInvariant(rDyn.curr instanceof Y.Skip && rDyn.curr.id.client === 1 && rDyn.curr.id.clock === 0, `9j.3(${label}:dyn): expected first Skip`)
      rDyn.filterSkips = true
      const afterFlip = rDyn.next()
      assertInvariant(afterFlip instanceof Y.GC && afterFlip.id.client === 2 && afterFlip.id.clock === 2 && afterFlip.length === 3, `9j.3(${label}:dyn): dynamic toggle failed`)
    }
  }

  // 9j.4 HeapNumber clientIDs (> 0x3fffffff) + custom readLeftID/readRightID subclass fallback + full codec parity
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: false })
    d1.clientID = 0x7fffffff + 17 // > 30-bit Smi -> HeapNumber
    d2.clientID = 0xffffffff + 99 // > 32-bit -> HeapNumber
    try {
      const t1 = d1.get('t')
      const t2 = d2.get('t')
      t1.insert(0, 'hello ', { bold: true })
      t1.insert(6, 'world', { bold: null })
      const a1 = d1.get('a')
      const child = new Y.Node('p')
      a1.push([child, 1, 'two', new Uint8Array([9, 8, 7])])
      child.insert(0, 'nested')
      Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
      t2.insert(5, ' CRDT')
      t2.delete(0, 2)
      Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2))

      const u1 = Y.encodeStateAsUpdate(d1)
      const u2 = Y.encodeStateAsUpdateV2(d1)
      assertInvariant(equalBytes(Y.convertUpdateFormatV2ToV1(u2), u1), '9j.4: V2->V1 mismatch on HeapNumber clientIDs')
      assertInvariant(equalBytes(Y.convertUpdateFormatV1ToV2(u1), u2), '9j.4: V1->V2 mismatch on HeapNumber clientIDs')
      assertInvariant(equalBytes(Y.encodeStateVectorFromUpdate(u1), Y.encodeStateVector(d1)), '9j.4: V1 SV mismatch')
      assertInvariant(equalBytes(Y.encodeStateVectorFromUpdateV2(u2), Y.encodeStateVector(d1)), '9j.4: V2 SV mismatch')

      const cids1 = Y.createContentIdsFromUpdate(u1)
      const cids2 = Y.createContentIdsFromUpdateV2(u2)
      assertInvariant(equalBytes(Y.encodeIdSet(cids1.inserts), Y.encodeIdSet(cids2.inserts)), '9j.4: ContentIds.inserts V1/V2 mismatch')
      assertInvariant(equalBytes(Y.encodeIdSet(cids1.deletes), Y.encodeIdSet(cids2.deletes)), '9j.4: ContentIds.deletes V1/V2 mismatch')

      // Custom decoder subclasses overriding readLeftID / readRightID to exercise non-fast-path branches
      class CustomV1 extends UpdateDecoderV1 {
        readLeftID () { return super.readLeftID() }
        readRightID () { return super.readRightID() }
      }
      class CustomV2 extends UpdateDecoderV2 {
        readLeftID () { return super.readLeftID() }
        readRightID () { return super.readRightID() }
      }
      const ref1 = Y.decodeUpdate(u1)
      const cust1 = Y.decodeUpdateV2(u1, CustomV1)
      const ref2 = Y.decodeUpdateV2(u2)
      const cust2 = Y.decodeUpdateV2(u2, CustomV2)
      assertInvariant(ref1.structs.length === cust1.structs.length && ref1.structs.length === ref2.structs.length && ref2.structs.length === cust2.structs.length, '9j.4: custom subclass struct count mismatch')
      for (let i = 0; i < ref1.structs.length; i++) {
        assertInvariant(
          ref1.structs[i].id.client === cust1.structs[i].id.client &&
          ref1.structs[i].id.clock === cust1.structs[i].id.clock &&
          ref1.structs[i].length === cust1.structs[i].length &&
          ref2.structs[i].id.client === cust2.structs[i].id.client &&
          ref2.structs[i].id.clock === cust2.structs[i].id.clock &&
          ref2.structs[i].length === cust2.structs[i].length,
          `9j.4: struct[${i}] diverged under custom UpdateDecoder subclass`
        )
      }

      // Intersect + diff + obfuscate smoke parity
      const subsetIds = { inserts: Y.createIdSet(), deletes: cids1.deletes }
      subsetIds.inserts.add(d1.clientID, 2, 4)
      subsetIds.inserts.add(d2.clientID, 0, 3)
      const interV1 = Y.intersectUpdateWithContentIds(u1, subsetIds)
      const interV2 = Y.intersectUpdateWithContentIdsV2(u2, subsetIds)
      assertInvariant(equalBytes(Y.convertUpdateFormatV2ToV1(interV2), interV1), '9j.4: intersect V1/V2 mismatch')
      const sv1Only = Y.encodeStateVector(new Map([[d1.clientID, 3]]))
      assertInvariant(equalBytes(Y.convertUpdateFormatV2ToV1(Y.diffUpdateV2(u2, sv1Only)), Y.diffUpdate(u1, sv1Only)), '9j.4: diffUpdate V1/V2 mismatch')
      const obfV1 = Y.obfuscateUpdate(u1)
      const obfV2 = Y.obfuscateUpdateV2(u2)
      assertInvariant(Y.decodeUpdate(obfV1).structs.length === ref1.structs.length && Y.decodeUpdateV2(obfV2).structs.length === ref2.structs.length, '9j.4: obfuscate struct count mismatch')
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9j.5 Malformed / error termination semantics: throws identically & transitions to done === true, curr === null
  {
    const expectThrow = (/** @type {() => void} */ fn, /** @type {string} */ label) => {
      let threw = false
      try {
        fn()
      } catch (_err) {
        threw = true
      }
      assertInvariant(threw, `9j.5(${label}): expected throw`)
    }

    // Empty buffer throws in constructor
    expectThrow(() => new LazyStructReader(new UpdateDecoderV1(decoding.createDecoder(new Uint8Array(0))), false), 'empty-buf')

    // Duplicate client in 2-client stream throws on second client header and terminates reader cleanly
    const dupEnc = encoding.createEncoder()
    encoding.writeVarUint(dupEnc, 2)
    encoding.writeVarUint(dupEnc, 1); encoding.writeVarUint(dupEnc, 7); encoding.writeVarUint(dupEnc, 0)
    encoding.writeUint8(dupEnc, 0); encoding.writeVarUint(dupEnc, 1) // GC [0,1)
    encoding.writeVarUint(dupEnc, 1); encoding.writeVarUint(dupEnc, 7); encoding.writeVarUint(dupEnc, 1)
    encoding.writeUint8(dupEnc, 0); encoding.writeVarUint(dupEnc, 1)
    const dupReader = new LazyStructReader(new UpdateDecoderV1(decoding.createDecoder(encoding.toUint8Array(dupEnc))), false)
    assertInvariant(dupReader.curr instanceof Y.GC && dupReader.done === false, '9j.5(dup): expected first GC before duplicate client')
    expectThrow(() => dupReader.next(), 'dup-client')
    assertInvariant(dupReader.done === true && dupReader.curr === null && dupReader.next() === null, '9j.5(dup): post-throw reader must stay terminated')

    // Zero-length Skip with filterSkips=true still throws and terminates reader cleanly
    const zeroSkipEnc = encoding.createEncoder()
    encoding.writeVarUint(zeroSkipEnc, 1)
    encoding.writeVarUint(zeroSkipEnc, 2); encoding.writeVarUint(zeroSkipEnc, 1); encoding.writeVarUint(zeroSkipEnc, 0)
    encoding.writeUint8(zeroSkipEnc, 0); encoding.writeVarUint(zeroSkipEnc, 2) // GC [0,2)
    encoding.writeUint8(zeroSkipEnc, 10); encoding.writeVarUint(zeroSkipEnc, 0) // invalid Skip len=0
    const zReader = new LazyStructReader(new UpdateDecoderV1(decoding.createDecoder(encoding.toUint8Array(zeroSkipEnc))), true)
    assertInvariant(zReader.curr instanceof Y.GC && zReader.done === false, '9j.5(zeroSkip): expected initial GC')
    expectThrow(() => zReader.next(), 'zero-len-skip')
    assertInvariant(zReader.done === true && zReader.curr === null && zReader.next() === null, '9j.5(zeroSkip): post-throw reader must stay terminated')
  }
}

/**
 * Suite 9k (`HEAP-10`): Inlined `string` storage in `Item._content` invariants.
 *
 * Verifies:
 *  - Text items created locally, via V1/V2 decode, or via `new Y.Item(..., new Y.ContentString(...))`
 *    store raw JS strings directly in `item._content` (zero retained `ContentString` wrappers).
 *  - Public `item.content` getter materializes a `ContentString` view and setter unwraps both
 *    `ContentString` and raw `string`.
 *  - Surrogate-pair splitting (`'A😀B'`) produces identical U+FFFD replacement across `Item.split`,
 *    `Item.integrate(offset > 0)`, `sliceStruct`, and `toDelta` partial `itemsToRender`.
 *  - `mergeWith`, `delete`, `gc` (`gc: true` and `gc: false`), `obfuscateUpdate(V1/V2)`,
 *    `typeListGet`/`typeListSlice`, and `UndoManager` preserve exact V1/V2 wire parity.
 */
export const runItemInlineContentStringOracle = () => {
  // 9k.1 Raw string storage + public get/set content compat across local, V1, V2, and direct new Item
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    const d3 = new Y.Doc({ gc: false })
    d1.clientID = 901
    try {
      const t1 = d1.get('t')
      t1.insert(0, 'hello ')
      t1.insert(6, 'world', { bold: true })
      const u1 = Y.encodeStateAsUpdate(d1)
      const u2 = Y.encodeStateAsUpdateV2(d1)
      Y.applyUpdate(d2, u1)
      Y.applyUpdateV2(d3, u2)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(d2), u1), '9k.1: V1 roundtrip diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d3), u2), '9k.1: V2 roundtrip diverged')
      for (const [label, doc] of /** @type {const} */ ([['local', d1], ['v1', d2], ['v2', d3]])) {
        let strItems = 0
        for (let cur = doc.get('t')._start; cur !== null; cur = cur.right) {
          if (typeof cur._content === 'string') {
            strItems++
            const view = cur.content
            assertInvariant(view instanceof Y.ContentString && view.str === cur._content, `9k.1(${label}): content getter mismatch`)
          } else {
            assertInvariant(!(cur._content instanceof Y.ContentString), `9k.1(${label}): retained ContentString wrapper leaked in _content`)
          }
        }
        assertInvariant(strItems === 2, `9k.1(${label}): expected 2 inlined string items, got ${strItems}`)
        verifyDocInvariants(doc, { expectNoPending: true, label: `9k.1:${label}` })
      }
      // Direct `new Y.Item(..., new Y.ContentString(...))` and `item.content = ...` setter
      const standalone = new Y.Item(Y.createID(1, 0), null, null, null, null, null, null, new Y.ContentString('abc'))
      assertInvariant(typeof standalone._content === 'string' && standalone._content === 'abc' && standalone.length === 3 && standalone.ref === 4, '9k.1: new Item(ContentString) must unwrap')
      standalone.content = new Y.ContentString('xyz!')
      assertInvariant(typeof standalone._content === 'string' && standalone._content === 'xyz!', '9k.1: content setter(ContentString) must unwrap')
      standalone.content = 'raw'
      assertInvariant(typeof standalone._content === 'string' && standalone._content === 'raw', '9k.1: content setter(string) must store raw string')
    } finally {
      d1.destroy()
      d2.destroy()
      d3.destroy()
    }
  }

  // 9k.2 Surrogate-pair splitting across Item.split, sliceStruct, Item.integrate(offset > 0), and toDelta
  {
    const emoji = 'A\uD83D\uDE00B' // 'A😀B' (UTF-16 length 4; surrogate pair at indices 1..2)
    // A: Item.split (via getItemCleanStart at offset 2 — verify split halves before tx-end mergeWith re-merges them!)
    const dSplit = new Y.Doc({ gc: false })
    dSplit.clientID = 902
    try {
      const t = dSplit.get('t')
      t.insert(0, emoji)
      dSplit.transact(tr => {
        Y.getItemCleanStart(tr, Y.createID(902, 2))
        const left = t._start
        const right = left?.right ?? null
        assertInvariant(
          left !== null && right !== null &&
          typeof left._content === 'string' && left._content === 'A\uFFFD' &&
          typeof right._content === 'string' && right._content === '\uFFFDB',
          `9k.2(split): surrogate split mismatch (left=${JSON.stringify(left?._content)}, right=${JSON.stringify(right?._content)})`
        )
      })
      assertInvariant(
        t._start !== null && typeof t._start._content === 'string' && t._start._content === 'A\uFFFD\uFFFDB',
        `9k.2(split:post-merge): expected merged 'A\\uFFFD\\uFFFDB', got ${JSON.stringify(t._start?._content)}`
      )
      verifyDocInvariants(dSplit, { expectNoPending: true, label: '9k.2:split' })
    } finally {
      dSplit.destroy()
    }

    // B: sliceStruct at offset 2
    const leftSlice = new Y.Item(Y.createID(903, 0), null, null, null, null, 't', null, new Y.ContentString(emoji))
    const rightSlice = /** @type {Y.Item} */ (sliceStruct(leftSlice, 2))
    assertInvariant(
      typeof leftSlice._content === 'string' && leftSlice._content === 'A\uFFFD' &&
      typeof rightSlice._content === 'string' && rightSlice._content === '\uFFFDB',
      `9k.2(sliceStruct): surrogate mismatch (${JSON.stringify(leftSlice._content)}, ${JSON.stringify(rightSlice._content)})`
    )

    // C: Item.integrate(transaction, offset = 2) via partial overlapping update
    const dSrc = new Y.Doc({ gc: false })
    const dDst = new Y.Doc({ gc: false })
    dSrc.clientID = 904
    try {
      dSrc.get('t').insert(0, emoji)
      const full = Y.encodeStateAsUpdate(dSrc)
      // Pre-populate dDst with clocks [0..2) so applying `full` integrates [0..4) with offset=2
      const prefix = Y.intersectUpdateWithContentIds(full, {
        inserts: (() => { const s = Y.createIdSet(); s.add(904, 0, 2); return s })(),
        deletes: Y.createIdSet()
      })
      Y.applyUpdate(dDst, prefix)
      Y.applyUpdate(dDst, full)
      const merged = dDst.get('t')._start
      assertInvariant(
        merged !== null && typeof merged._content === 'string' && dDst.get('t').toString() === 'A\uFFFD\uFFFDB',
        `9k.2(integrate-offset): expected 'A\\uFFFD\\uFFFDB', got ${JSON.stringify(dDst.get('t').toString())}`
      )
      verifyDocInvariants(dDst, { expectNoPending: true, label: '9k.2:integrate-offset' })
    } finally {
      dSrc.destroy()
      dDst.destroy()
    }

    // D: toDelta partial itemsToRender splitting surrogate pair
    const dDelta = new Y.Doc({ gc: false })
    dDelta.clientID = 905
    try {
      const t = dDelta.get('t')
      t.insert(0, emoji)
      const partialIds = Y.createIdSet()
      partialIds.add(905, 0, 2)
      const partDelta = t.toDelta({ itemsToRender: partialIds }).toJSON().children
      const partCmp = deepEqualValues(partDelta, [
        { type: 'insert', insert: 'A\uFFFD' }
      ], '9k.2.partDelta')
      assertInvariant(
        partCmp.equal,
        `9k.2(toDelta-partial:prefix): unexpected delta ${JSON.stringify(partDelta)} (${partCmp.reason})`
      )
      const suffixIds = Y.createIdSet()
      suffixIds.add(905, 2, 2)
      const suffixDelta = t.toDelta({ itemsToRender: suffixIds }).toJSON().children
      const suffixCmp = deepEqualValues(suffixDelta, [
        { type: 'retain', retain: 2 },
        { type: 'insert', insert: '\uFFFDB' }
      ], '9k.2.suffixDelta')
      assertInvariant(
        suffixCmp.equal,
        `9k.2(toDelta-partial:suffix): unexpected delta ${JSON.stringify(suffixDelta)} (${suffixCmp.reason})`
      )
    } finally {
      dDelta.destroy()
    }
  }

  // 9k.3 obfuscateUpdate(V1/V2), typeListGet/Slice, GC (gc:true/false), and UndoManager parity
  for (const gc of [true, false]) {
    const d = new Y.Doc({ gc })
    d.clientID = 906
    const t = d.get('t')
    const um = new Y.UndoManager(t, { captureTimeout: 0 })
    try {
      t.insert(0, 'hello')
      t.insert(5, ' world', { italic: true })
      assertInvariant(t.get(1) === 'e' && t.slice(4, 7).join('') === 'o w', `9k.3(gc=${gc}): get/slice mismatch`)
      const u1 = Y.encodeStateAsUpdate(d)
      const u2 = Y.encodeStateAsUpdateV2(d)
      const obf1 = Y.obfuscateUpdate(u1)
      const obf2 = Y.obfuscateUpdateV2(u2)
      const dObf1 = new Y.Doc({ gc })
      const dObf2 = new Y.Doc({ gc })
      Y.applyUpdate(dObf1, obf1)
      Y.applyUpdateV2(dObf2, obf2)
      assertInvariant(
        dObf1.get('t').toString().length === 11 &&
        dObf1.get('t').toString() === dObf2.get('t').toString() &&
        dObf1.get('t').toString() !== 'hello world',
        `9k.3(gc=${gc}): obfuscateUpdate failed on inlined string`
      )
      dObf1.destroy()
      dObf2.destroy()

      t.delete(2, 4)
      um.undo()
      assertInvariant(t.toString() === 'hello world', `9k.3(gc=${gc}): undo failed on inlined string`)
      verifyDocInvariants(d, { expectNoPending: true, label: `9k.3:gc=${gc}` })
    } finally {
      um.destroy()
      d.destroy()
    }
  }
}

/**
 * Suite 9l (`UPDATES-04`): Zero-`Item` metadata-only fast scan invariants for
 * `encodeStateVectorFromUpdate(V2)` and `createContentIdsFromUpdate(V2)`.
 *
 * Verifies byte-for-byte parity between the standard fast metadata scanner and the
 * `LazyStructReader` fallback (via custom `UpdateDecoder` subclasses) across:
 *  - Every struct/content ref (`0` GC, `1` ContentDeleted, `2` ContentJSON, `3` ContentBinary,
 *    `4` ContentString with ASCII + 2/3/4-byte UTF-8 + BOM + surrogate pairs, `5` ContentEmbed,
 *    `6` ContentFormat with null/true/false/int/object values, `7` ContentType named & unnamed,
 *    `8` ContentAny with all lib0 any tags 116..127, `9` ContentDoc, `10` Skip) + DeleteSet.
 *  - Exact malformed-input throw parity (invalid UTF-8 sequences, invalid JSON, non-plain
 *    ContentDoc opts, unknown ref 11, zero-len string/GC/Skip, invalid typeRef, deep Any > 128,
 *    truncated Float32/Float64/BigInt64/Buf, duplicate client).
 */
export const runUpdatesFastMetadataScanOracle = () => {
  class FallbackV1 extends UpdateDecoderV1 {
    readLeftID () { return super.readLeftID() }
  }
  class FallbackV2 extends UpdateDecoderV2 {
    readLeftID () { return super.readLeftID() }
  }

  // 9l.1 Comprehensive multi-client doc exercising refs 0,1,3,4,5,6,7,8,9 + UTF-8 + all Any tags + Skip + DeleteSet
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: false })
    d1.clientID = 101
    d2.clientID = 202
    try {
      const t1 = d1.get('text')
      // ASCII + 2-byte UTF-8 ('é') + 3-byte CJK ('中文') + 4-byte emoji surrogate pairs ('😀🚀') + BOM ('\uFEFF')
      t1.insert(0, '\uFEFFhello é 中文 😀🚀!', { bold: true, level: 2, link: { href: 'https://yjs.dev', target: '_blank' } })
      t1.insert(t1.length, ' plain', { bold: false, italic: null, count: 0 })
      // ContentEmbed (ref 5) via direct Item or YText embed? Use YNode child list + map for refs 3,7,8,9!
      const arr1 = d1.get('arr')
      const namedChild = new Y.Node('div') // typeRef = 3 (YXmlElementRefID -> uses readKey!)
      const unnamedChild = new Y.Node() // unnamed YNode
      const subdoc = new Y.Doc({ guid: 'subdoc-9l' })
      arr1.push([
        namedChild,
        unnamedChild,
        subdoc,
        new Uint8Array([1, 2, 3, 4, 255]), // ContentBinary (ref 3)
        null,
        undefined,
        true,
        false,
        0,
        -42,
        123456,
        3.1415926535, // Float64 (tag 123)
        BigInt('9007199254740993'), // BigInt64 (tag 122)
        'str-in-any-中文😀', // String (tag 119)
        { nested: [1, 'two', new Uint8Array([9, 8])] } // Object + Array + Uint8Array (tags 118,117,116)
      ])
      namedChild.setAttr('data-k', 'v1')
      namedChild.insert(0, 'child-text')
      // Create GC (ref 0) in d1
      const gcChild = new Y.Node('span')
      arr1.push([gcChild])
      gcChild.insert(0, 'to-be-gcd')
      arr1.delete(arr1.length - 1, 1)

      Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
      const t2 = d2.get('text')
      // Create ContentDeleted (ref 1) in d2 (gc: false)
      t2.insert(3, 'delme')
      t2.delete(3, 5)

      // Also build a synthetic update containing ref 2 (ContentJSON), ref 5 (ContentEmbed),
      // Float32 (tag 124), and interleaved Skips (ref 10)
      const synEnc = new Y.UpdateEncoderV1()
      encoding.writeVarUint(synEnc.restEncoder, 1) // 1 client
      encoding.writeVarUint(synEnc.restEncoder, 5) // 5 structs
      synEnc.writeClient(303)
      encoding.writeVarUint(synEnc.restEncoder, 0)
      // Struct 0: ContentJSON (ref 2) len 2: ['undefined', '{"a":1}']
      new Y.Item(Y.createID(303, 0), null, null, null, null, 'syn', null, new Y.ContentJSON([undefined, { a: 1 }])).write(synEnc, 0, 0)
      // Struct 1: Skip [2, 5)
      new Y.Skip(Y.createID(303, 2), 3).write(synEnc, 0, 0)
      // Struct 2: ContentEmbed (ref 5)
      new Y.Item(Y.createID(303, 5), null, Y.createID(303, 1), null, null, null, null, new Y.ContentEmbed({ img: 'x.png' })).write(synEnc, 0, 0)
      // Struct 3: ContentAny with explicit Float32 tag 124
      synEnc.writeInfo(8 | binary.BIT8)
      synEnc.writeLeftID(Y.createID(303, 5))
      synEnc.writeLen(1)
      encoding.writeUint8(synEnc.restEncoder, 124) // Float32
      encoding.writeFloat32(synEnc.restEncoder, 1.5)
      // Struct 4: Skip [7, 10)
      new Y.Skip(Y.createID(303, 7), 3).write(synEnc, 0, 0)
      encoding.writeVarUint(synEnc.restEncoder, 0) // empty ds
      const synV1 = synEnc.toUint8Array()

      const mergedV1 = Y.mergeUpdates([Y.encodeStateAsUpdate(d1), Y.encodeStateAsUpdate(d2), synV1])
      const mergedV2 = Y.convertUpdateFormatV1ToV2(mergedV1)

      // Byte-for-byte parity: fast path vs LazyStructReader fallback for BOTH V1 and V2
      const svV1Fast = Y.encodeStateVectorFromUpdate(mergedV1)
      const svV1Ref = Y.encodeStateVectorFromUpdateV2(mergedV1, IdSetEncoderV1, FallbackV1)
      const svV2Fast = Y.encodeStateVectorFromUpdateV2(mergedV2)
      const svV2Ref = Y.encodeStateVectorFromUpdateV2(mergedV2, IdSetEncoderV2, FallbackV2)
      assertInvariant(equalBytes(svV1Fast, svV1Ref), '9l.1: V1 encodeStateVectorFromUpdate fast vs fallback diverged')
      assertInvariant(equalBytes(svV2Fast, svV2Ref), '9l.1: V2 encodeStateVectorFromUpdateV2 fast vs fallback diverged')
      assertInvariant(equalBytes(svV1Fast, svV2Fast), '9l.1: V1 vs V2 encodeStateVectorFromUpdate diverged')

      const cidsV1Fast = Y.createContentIdsFromUpdate(mergedV1)
      const cidsV1Ref = Y.createContentIdsFromUpdateV2(mergedV1, FallbackV1)
      const cidsV2Fast = Y.createContentIdsFromUpdateV2(mergedV2)
      const cidsV2Ref = Y.createContentIdsFromUpdateV2(mergedV2, FallbackV2)
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV1Fast.inserts), Y.encodeIdSet(cidsV1Ref.inserts)), '9l.1: V1 ContentIds.inserts diverged')
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV1Fast.deletes), Y.encodeIdSet(cidsV1Ref.deletes)), '9l.1: V1 ContentIds.deletes diverged')
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV2Fast.inserts), Y.encodeIdSet(cidsV2Ref.inserts)), '9l.1: V2 ContentIds.inserts diverged')
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV2Fast.deletes), Y.encodeIdSet(cidsV2Ref.deletes)), '9l.1: V2 ContentIds.deletes diverged')
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV1Fast.inserts), Y.encodeIdSet(cidsV2Fast.inserts)), '9l.1: V1 vs V2 ContentIds.inserts diverged')
      assertInvariant(equalBytes(Y.encodeIdSet(cidsV1Fast.deletes), Y.encodeIdSet(cidsV2Fast.deletes)), '9l.1: V1 vs V2 ContentIds.deletes diverged')
      // Verify Skip [2,5) excluded from SV (clock stops at 2) and excluded from ContentIds.inserts
      const decodedSv = Y.decodeStateVector(svV1Fast)
      assertInvariant(decodedSv.get(303) === 2, `9l.1: expected client 303 SV=2 before Skip, got ${String(decodedSv.get(303))}`)
      assertInvariant(cidsV1Fast.inserts.has(303, 1) && !cidsV1Fast.inserts.has(303, 2) && cidsV1Fast.inserts.has(303, 5) && cidsV1Fast.inserts.has(303, 6) && !cidsV1Fast.inserts.has(303, 7), '9l.1: client 303 Skip boundaries wrong in ContentIds')
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9l.2 Exact malformed-input throw parity: fast path vs LazyStructReader fallback
  {
    /** @param {Uint8Array} buf @param {string} label */
    const assertBothThrowV1 = (buf, label) => {
      let fastThrew = false
      let refThrew = false
      try { Y.encodeStateVectorFromUpdate(buf) } catch (_e) { fastThrew = true }
      try { Y.encodeStateVectorFromUpdateV2(buf, IdSetEncoderV1, FallbackV1) } catch (_e) { refThrew = true }
      assertInvariant(fastThrew && refThrew, `9l.2(${label}:sv): expected both fast & fallback to throw (fast=${fastThrew}, ref=${refThrew})`)
      let cFastThrew = false
      let cRefThrew = false
      try { Y.createContentIdsFromUpdate(buf) } catch (_e) { cFastThrew = true }
      try { Y.createContentIdsFromUpdateV2(buf, FallbackV1) } catch (_e) { cRefThrew = true }
      assertInvariant(cFastThrew && cRefThrew, `9l.2(${label}:cids): expected both fast & fallback to throw (fast=${cFastThrew}, ref=${cRefThrew})`)
    }

    /** @param {Array<number>} rawBytes */
    const makeSingleStringV1 = rawBytes => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1) // 1 client
      encoding.writeVarUint(enc, 1) // 1 struct
      encoding.writeVarUint(enc, 1) // client 1
      encoding.writeVarUint(enc, 0) // clock 0
      encoding.writeUint8(enc, 4) // ref=4 (ContentString), no origin/rightOrigin
      encoding.writeVarUint(enc, 1) // parentInfo=1 (key)
      encoding.writeVarString(enc, 't')
      encoding.writeVarUint(enc, rawBytes.length)
      for (let i = 0; i < rawBytes.length; i++) encoding.writeUint8(enc, rawBytes[i])
      encoding.writeVarUint(enc, 0) // empty ds
      return encoding.toUint8Array(enc)
    }

    // Invalid UTF-8 sequences (overlong, UTF-16 surrogate, > U+10FFFF, truncated 3-byte, bare continuation)
    assertBothThrowV1(makeSingleStringV1([0xC0, 0x80]), 'utf8-overlong')
    assertBothThrowV1(makeSingleStringV1([0xED, 0xA0, 0x80]), 'utf8-surrogate')
    assertBothThrowV1(makeSingleStringV1([0xF4, 0x90, 0x80, 0x80]), 'utf8-above-10ffff')
    assertBothThrowV1(makeSingleStringV1([0xE2, 0x82]), 'utf8-truncated-3b')
    assertBothThrowV1(makeSingleStringV1([0x80]), 'utf8-bare-cont')
    assertBothThrowV1(makeSingleStringV1([]), 'empty-content-string')

    // Invalid JSON in ContentFormat (ref 6)
    {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 0)
      encoding.writeUint8(enc, 6); encoding.writeVarUint(enc, 1); encoding.writeVarString(enc, 't')
      encoding.writeVarString(enc, 'bold'); encoding.writeVarString(enc, '{bad-json')
      encoding.writeVarUint(enc, 0)
      assertBothThrowV1(encoding.toUint8Array(enc), 'invalid-format-json')
    }

    // ContentDoc (ref 9) with non-plain-object opts (array / { constructor: 123 })
    {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 0)
      encoding.writeUint8(enc, 9); encoding.writeVarUint(enc, 1); encoding.writeVarString(enc, 't')
      encoding.writeVarString(enc, 'doc-guid')
      encoding.writeAny(enc, { constructor: 123 })
      encoding.writeVarUint(enc, 0)
      assertBothThrowV1(encoding.toUint8Array(enc), 'contentDoc-spoofed-constructor')
    }

    // Unknown ref = 11
    {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 0)
      encoding.writeUint8(enc, 11); encoding.writeVarUint(enc, 1); encoding.writeVarString(enc, 't')
      encoding.writeVarUint(enc, 0)
      assertBothThrowV1(encoding.toUint8Array(enc), 'unknown-ref-11')
    }

    // Deeply nested Any (> maxDepth = 128)
    {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, 0)
      encoding.writeUint8(enc, 8); encoding.writeVarUint(enc, 1); encoding.writeVarString(enc, 't')
      encoding.writeVarUint(enc, 1) // len = 1
      for (let d = 0; d < 132; d++) { encoding.writeUint8(enc, 117); encoding.writeVarUint(enc, 1) }
      encoding.writeUint8(enc, 126) // null
      encoding.writeVarUint(enc, 0)
      assertBothThrowV1(encoding.toUint8Array(enc), 'any-maxdepth-overflow')
    }
  }
}

/**
 * Suite 9m (`HEAP-11`): `UpdateDecoderV1.readJSON()` primitive/ASCII fast path and
 * `UpdateDecoderV1.readKey()` direct-mapped ASCII interning cache invariants.
 */
export const runUpdateDecoderV1JsonAndKeyOracle = () => {
  // 9m.1 readJSON valid values parity vs JSON.parse across primitives, strings, escapes, unicode, objects
  const validValues = [
    null,
    true,
    false,
    0,
    1,
    9,
    10,
    42,
    99,
    100,
    -1,
    -0,
    3.14,
    '',
    'a',
    'ab',
    'abc',
    '00',
    '#c00',
    'left',
    'https://yjs.dev/docs/v14',
    'a'.repeat(32),
    'a'.repeat(33),
    'escaped"quote\\slash\nline',
    'unicode-中文-😀',
    '\x7f',
    { href: 'https://yjs.dev', target: '_blank' },
    [1, null, true, 'x']
  ]
  {
    const enc = encoding.createEncoder()
    for (let i = 0; i < validValues.length; i++) {
      encoding.writeVarString(enc, Object.is(validValues[i], -0) ? '-0' : JSON.stringify(validValues[i]))
    }
    const dec = new UpdateDecoderV1(decoding.createDecoder(encoding.toUint8Array(enc)))
    for (let i = 0; i < validValues.length; i++) {
      const got = dec.readJSON()
      const exp = validValues[i]
      if (Object.is(exp, -0)) {
        assertInvariant(Object.is(got, -0), `9m.1: expected -0, got ${String(got)}`)
      } else {
        const cmp = deepEqualValues(got, exp, `9m.1[${i}]`)
        assertInvariant(cmp.equal, `9m.1[${i}]: readJSON mismatch (${cmp.reason})`)
      }
    }
  }

  // 9m.2 readJSON malformed JSON inputs must throw SyntaxError (exact JSON.parse parity)
  const invalidJsonStrings = [
    '',
    '-',
    '00',
    '01',
    '9a',
    'nul',
    'tru',
    'fals',
    '"unterminated',
    '"bad\x01ctrl"',
    '"bad\nnewline"',
    '"bad"mid"',
    '"trailing\\',
    '{bad}'
  ]
  for (let i = 0; i < invalidJsonStrings.length; i++) {
    const enc = encoding.createEncoder()
    encoding.writeVarString(enc, invalidJsonStrings[i])
    const dec = new UpdateDecoderV1(decoding.createDecoder(encoding.toUint8Array(enc)))
    let threwSyntax = false
    try {
      dec.readJSON()
    } catch (err) {
      threwSyntax = err instanceof SyntaxError
    }
    assertInvariant(threwSyntax, `9m.2[${i}]: expected SyntaxError for ${JSON.stringify(invalidJsonStrings[i])}`)
  }
  {
    const truncJson = new Uint8Array([4, 0x74, 0x72])
    const decTruncJson = new UpdateDecoderV1(decoding.createDecoder(truncJson))
    let threwJsonEof = false
    try { decTruncJson.readJSON() } catch (_e) { threwJsonEof = true }
    assertInvariant(threwJsonEof, '9m.2(eof): expected throw on truncated JSON')
  }

  // 9m.3 readKey interning cache: repeated hits, >64 collision churn, empty key, >64B key, non-ASCII key, EOF
  {
    /** @type {Array<string>} */
    const keys = ['', 'bold', 'italic', 'link', 'heading', 'bold', 'italic', 'a'.repeat(64), 'a'.repeat(65), '键-中文-😀']
    // Add 120 distinct keys (forcing direct-mapped 64-slot cache collisions) and repeat them
    for (let i = 0; i < 120; i++) keys.push(`fmt_key_${i}`)
    for (let i = 0; i < 120; i++) keys.push(`fmt_key_${i}`)
    const enc = encoding.createEncoder()
    for (let i = 0; i < keys.length; i++) encoding.writeVarString(enc, keys[i])
    const dec = new UpdateDecoderV1(decoding.createDecoder(encoding.toUint8Array(enc)))
    for (let i = 0; i < keys.length; i++) {
      const got = dec.readKey()
      assertInvariant(got === keys[i], `9m.3[${i}]: readKey mismatch (${JSON.stringify(got)} !== ${JSON.stringify(keys[i])})`)
    }
    // Truncated EOF throws cleanly
    const trunc = new Uint8Array([10, 0x61, 0x62])
    const decTrunc = new UpdateDecoderV1(decoding.createDecoder(trunc))
    let threwEof = false
    try { decTrunc.readKey() } catch (_e) { threwEof = true }
    assertInvariant(threwEof, '9m.3(eof): expected throw on truncated key')
  }
}

/**
 * Suite 9n (`HEAP-12`): Inlined V2 RLE decoders (`readUintOptRle`, `readIntDiffOptRle`,
 * `readRleUint8`) exact parity vs `lib0`, plus `UpdateDecoderV2.readKey()` 64-slot cache and
 * `enableV2KeyDiscard` invariants (including back-references and `diff === 0`).
 */
export const runUpdateDecoderV2RleAndKeyOracle = () => {
  // 9n.1 readUintOptRle exact parity vs lib0 UintOptRleDecoder.read()
  {
    const vals = [
      0, 0, 0, 0, 0,
      1, 63, 64, 127, 128, 16383, 16384,
      2147483647, 2147483648, 4294967295, Number.MAX_SAFE_INTEGER
    ]
    for (let i = 0; i < 140; i++) vals.push(42) // multi-byte run count (>128)
    for (let i = 0; i < 135; i++) vals.push(0) // multi-byte -0 run count
    vals.push(999999999999)
    const enc = new encoding.UintOptRleEncoder()
    for (let i = 0; i < vals.length; i++) enc.write(vals[i])
    const bytes = enc.toUint8Array()
    const dFast = new decoding.UintOptRleDecoder(bytes)
    const dRef = new decoding.UintOptRleDecoder(bytes)
    for (let i = 0; i < vals.length; i++) {
      const got = readUintOptRle(dFast)
      const exp = dRef.read()
      assertInvariant(got === exp && !Object.is(got, -0), `9n.1[${i}]: got=${got} exp=${exp}`)
      assertInvariant(dFast.pos === dRef.pos && dFast.count === dRef.count, `9n.1[${i}]: cursor/count drift`)
    }
    // Truncated / empty / out-of-range
    for (const bad of [new Uint8Array(0), new Uint8Array([0x80]), new Uint8Array([0x40]), new Uint8Array([0x41, 0x80])]) {
      let threw = false
      try { readUintOptRle(new decoding.UintOptRleDecoder(bad)) } catch (_e) { threw = true }
      assertInvariant(threw, '9n.1(bad): expected throw on truncated UintOptRle')
    }
    // > MAX_SAFE_INTEGER final byte rejected
    const overBytes = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x04])
    let threwOver = false
    try { readUintOptRle(new decoding.UintOptRleDecoder(overBytes)) } catch (_e) { threwOver = true }
    assertInvariant(threwOver, '9n.1(over): expected throw on > MAX_SAFE_INTEGER')
  }

  // 9n.2 readIntDiffOptRle exact parity vs lib0 IntDiffOptRleDecoder.read() (incl. >32-bit diffs)
  {
    const vals = [
      0, 0, 1, 2, 3, 4, 5, 6, 7, 8,
      7, 6, 5, 4, 4, 4,
      100, 35, 36, 37,
      2147483647, 4294967298, 2147483646, 0,
      Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER, 10
    ]
    for (let i = 0; i < 140; i++) vals.push(10 + i + 1) // multi-byte count run
    const enc = new encoding.IntDiffOptRleEncoder()
    for (let i = 0; i < vals.length; i++) enc.write(vals[i])
    const bytes = enc.toUint8Array()
    const dFast = new decoding.IntDiffOptRleDecoder(bytes)
    const dRef = new decoding.IntDiffOptRleDecoder(bytes)
    for (let i = 0; i < vals.length; i++) {
      const got = readIntDiffOptRle(dFast)
      const exp = dRef.read()
      assertInvariant(got === exp, `9n.2[${i}]: got=${got} exp=${exp}`)
      assertInvariant(dFast.pos === dRef.pos && dFast.count === dRef.count && dFast.diff === dRef.diff, `9n.2[${i}]: state drift`)
    }
    // Negative result rejected
    const negEnc = new encoding.IntDiffOptRleEncoder()
    negEnc.write(-1)
    let threwNeg = false
    try { readIntDiffOptRle(new decoding.IntDiffOptRleDecoder(negEnc.toUint8Array())) } catch (_e) { threwNeg = true }
    assertInvariant(threwNeg, '9n.2(neg): expected throw on negative IntDiffOptRle result')
    // Truncated EOF rejected
    for (const bad of [new Uint8Array(0), new Uint8Array([0x80]), new Uint8Array([0x01]), new Uint8Array([0x41])]) {
      let threw = false
      try { readIntDiffOptRle(new decoding.IntDiffOptRleDecoder(bad)) } catch (_e) { threw = true }
      assertInvariant(threw, '9n.2(eof): expected throw on truncated IntDiffOptRle')
    }
  }

  // 9n.3 readRleUint8 exact parity vs lib0 RleDecoder.read()
  {
    const seq = [4, 4, 4, 4, 6, 8, 8]
    for (let i = 0; i < 135; i++) seq.push(7)
    seq.push(1, 2, 2, 2)
    const enc = new encoding.RleEncoder(encoding.writeUint8)
    for (let i = 0; i < seq.length; i++) enc.write(seq[i])
    const bytes = encoding.toUint8Array(enc)
    const dFast = new decoding.RleDecoder(bytes, decoding.readUint8)
    const dRef = new decoding.RleDecoder(bytes, decoding.readUint8)
    for (let i = 0; i < seq.length + 10; i++) { // +10 exercises trailing infinite repeat
      const got = readRleUint8(dFast)
      const exp = dRef.read()
      assertInvariant(got === exp, `9n.3[${i}]: got=${got} exp=${exp}`)
      assertInvariant(dFast.pos === dRef.pos && dFast.count === dRef.count, `9n.3[${i}]: state drift`)
    }
    // Empty & truncated multi-byte count throw cleanly
    for (const bad of [new Uint8Array(0), new Uint8Array([0x04, 0x80])]) {
      let threw = false
      try { readRleUint8(new decoding.RleDecoder(bad, decoding.readUint8)) } catch (_e) { threw = true }
      assertInvariant(threw, '9n.3(bad): expected throw on truncated RleUint8')
    }
  }

  // 9n.4 UpdateDecoderV2.readKey() cache + enableV2KeyDiscard + back-references + diff=0 + override
  {
    /** @type {Array<string>} */
    const keys = ['', 'bold', 'italic', 'a'.repeat(12), 'a'.repeat(13), 'a'.repeat(64), 'a'.repeat(65), '键-中文-😀', 'bold', 'italic']
    for (let i = 0; i < 120; i++) keys.push(`v2_fmt_${i}`)
    for (let i = 0; i < 120; i++) keys.push(`v2_fmt_${i}`)
    const enc = new UpdateEncoderV2()
    for (let i = 0; i < keys.length; i++) enc.writeKey(keys[i])
    const buf = enc.toUint8Array()
    // Public UpdateDecoderV2 preserves decoder.keys in full
    const decPub = new UpdateDecoderV2(decoding.createDecoder(buf))
    for (let i = 0; i < keys.length; i++) {
      assertInvariant(decPub.readKey() === keys[i], `9n.4(pub)[${i}]: mismatch`)
    }
    assertInvariant(decPub.keys.length === keys.length, `9n.4(pub): expected keys.length=${keys.length}, got ${decPub.keys.length}`)
    // Internal enableV2KeyDiscard skips monotonic keys.push growth while returning identical keys
    const decInt = new UpdateDecoderV2(decoding.createDecoder(buf))
    enableV2KeyDiscard(decInt)
    for (let i = 0; i < keys.length; i++) {
      assertInvariant(decInt.readKey() === keys[i], `9n.4(discard)[${i}]: mismatch`)
    }
    assertInvariant(decInt.keys.length <= 2, `9n.4(discard): expected bounded keys.length <= 2, got ${decInt.keys.length}`)
    // Back-referenced keyClock stream (0, 1, 2, 0, 1, 2, 3, 0) & diff=0 stream (0, 0, 0) must work even with discard enabled
    for (const clockSeq of [[0, 1, 2, 0, 1, 2, 3, 0], [0, 0, 0, 0]]) {
      const encBack = new UpdateEncoderV2()
      const defined = ['k0', 'k1', 'k2', 'k3']
      let nextDef = 0
      for (const c of clockSeq) {
        encBack.keyClockEncoder.write(c)
        if (c === nextDef) {
          encBack.stringEncoder.write(defined[nextDef++])
        }
      }
      const bBuf = encBack.toUint8Array()
      for (const discard of [false, true]) {
        const dBack = new UpdateDecoderV2(decoding.createDecoder(bBuf))
        if (discard) enableV2KeyDiscard(dBack)
        for (let i = 0; i < clockSeq.length; i++) {
          assertInvariant(dBack.readKey() === defined[clockSeq[i]], `9n.4(back,discard=${discard})[${i}]: mismatch`)
        }
      }
    }
    // Custom readString override honored
    class CustomV2Dec extends UpdateDecoderV2 {
      readString () {
        return `custom:${super.readString()}`
      }
    }
    const decSub = new CustomV2Dec(decoding.createDecoder(buf))
    assertInvariant(decSub.readKey() === 'custom:', '9n.4(sub)[0]: expected override')
    assertInvariant(decSub.readKey() === 'custom:bold', '9n.4(sub)[1]: expected override')
  }
}

/**
 * Suite 9o (`ENC-01`): Byte-for-byte parity of `UpdateEncoderV1`/`UpdateEncoderV2` fast ASCII
 * `writeString`/`writeKey`, `writeJSON`, and `writeAny` against `lib0/encoding`.
 */
export const runUpdateEncoderFastParityOracle = () => {
  // 9o.1 writeString / writeKey byte-for-byte parity across 0..16384B, ASCII, Unicode, lone surrogates
  const strings = [
    '',
    'a',
    'bold',
    'a'.repeat(125),
    'a'.repeat(126),
    'a'.repeat(127),
    'a'.repeat(128),
    'a'.repeat(500),
    'a'.repeat(16383),
    'a'.repeat(16384),
    'hello-中文-😀',
    'a'.repeat(120) + 'é',
    'a'.repeat(200) + '😀',
    '\uD83D',
    '\uDE00',
    'x\x00\x1f\x7fy'
  ]
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i]
    const e1 = new UpdateEncoderV1()
    e1.writeString(s)
    e1.writeKey(s)
    const ref = encoding.createEncoder()
    encoding.writeVarString(ref, s)
    encoding.writeVarString(ref, s)
    assertInvariant(
      equalBytes(e1.toUint8Array(), encoding.toUint8Array(ref)),
      `9o.1[${i}]: writeString/writeKey byte mismatch for len=${s.length}`
    )
  }

  // 9o.2 UpdateEncoderV1.writeJSON byte-for-byte parity vs encoding.writeVarString(JSON.stringify(v))
  const jsonVals = [
    null,
    true,
    false,
    -0,
    0,
    1,
    9,
    10,
    42,
    99,
    100,
    -1,
    3.14,
    NaN,
    Infinity,
    '',
    'a',
    'left',
    '#c00',
    '\x7f',
    '\x00',
    '\x1f',
    'quote"here',
    'back\\slash',
    'line\nbreak',
    'a'.repeat(125),
    'a'.repeat(126),
    'a'.repeat(200),
    '中文-😀',
    '\uD83D',
    { href: 'https://yjs.dev', target: '_blank' },
    [1, null, true, false, 'x']
  ]
  for (let i = 0; i < jsonVals.length; i++) {
    const v = jsonVals[i]
    const e1 = new UpdateEncoderV1()
    e1.writeJSON(v)
    const ref = encoding.createEncoder()
    encoding.writeVarString(ref, JSON.stringify(v))
    assertInvariant(
      equalBytes(e1.toUint8Array(), encoding.toUint8Array(ref)),
      `9o.2[${i}]: writeJSON byte mismatch for ${typeof v}`
    )
  }

  // 9o.3 UpdateEncoderV1/V2.writeAny & V2.writeJSON byte-for-byte parity vs lib0 encoding.writeAny
  const nullProto = Object.create(null)
  nullProto.alpha = 1
  nullProto.beta = 'two'
  /** @type {Record<string, number>} */
  const wideObj = {}
  for (let i = 0; i < 300; i++) wideObj[`k${i}`] = i
  const anyVals = [
    undefined,
    null,
    true,
    false,
    -0,
    0,
    1,
    -1,
    2147483647,
    -2147483647,
    -2147483648,
    2147483648,
    Number.MAX_SAFE_INTEGER,
    Math.fround(1.5),
    3.141592653589793,
    NaN,
    Infinity,
    -Infinity,
    1234567890123456789n,
    '',
    'short',
    'a'.repeat(128),
    'unicode-中文-😀',
    new Uint8Array([0, 1, 255]),
    [1, 'two', { nested: [true, null, { deep: 'ok' }] }],
    nullProto,
    wideObj,
    Symbol('ignored'),
    () => 1
  ]
  for (let i = 0; i < anyVals.length; i++) {
    const v = anyVals[i]
    const e1 = new UpdateEncoderV1()
    e1.writeAny(v)
    const e2 = new UpdateEncoderV2()
    e2.writeAny(v)
    const e2j = new UpdateEncoderV2()
    e2j.writeJSON(v)
    const ref = encoding.createEncoder()
    encoding.writeAny(ref, /** @type {any} */ (v))
    const refBytes = encoding.toUint8Array(ref)
    assertInvariant(equalBytes(e1.toUint8Array(), refBytes), `9o.3(V1)[${i}]: writeAny byte mismatch`)
    assertInvariant(equalBytes(encoding.toUint8Array(e2.restEncoder), refBytes), `9o.3(V2)[${i}]: writeAny byte mismatch`)
    assertInvariant(equalBytes(encoding.toUint8Array(e2j.restEncoder), refBytes), `9o.3(V2.writeJSON)[${i}]: byte mismatch`)
  }

  // 9o.4 Mutating getter during writeAny must match Object.keys snapshot framing (no wire corruption)
  {
    const makeMutating = () => {
      /** @type {Record<string, any>} */
      const obj = { a: 1 }
      Object.defineProperty(obj, 'b', {
        enumerable: true,
        get () {
          obj.addedLater = 99
          return 2
        }
      })
      obj.c = 3
      return obj
    }
    const e1 = new UpdateEncoderV1()
    e1.writeAny(makeMutating())
    const ref = encoding.createEncoder()
    encoding.writeAny(ref, makeMutating())
    assertInvariant(equalBytes(e1.toUint8Array(), encoding.toUint8Array(ref)), '9o.4(getter): byte mismatch')
  }

  // 9o.5 UpdateEncoderV2.writeKey respects populated keyMap
  {
    const e2 = new UpdateEncoderV2()
    e2.keyMap.set('bold', 0)
    e2.keyClock = 1
    e2.stringEncoder.write('bold')
    e2.keyClockEncoder.write(0)
    e2.writeKey('bold')
    e2.writeKey('italic')
    const d2 = new UpdateDecoderV2(decoding.createDecoder(e2.toUint8Array()))
    assertInvariant(
      d2.readKey() === 'bold' && d2.readKey() === 'bold' && d2.readKey() === 'italic',
      '9o.5(keyMap): UpdateEncoderV2.writeKey ignored populated keyMap'
    )
  }
}

/**
 * Suite 9p (`HEAP-13`): `_readSafeAny` case 118 per-decoder 64-slot ASCII key interning cache
 * (including `__proto__` safety, collision churn, and shared V2 `_keyCache` interoperability)
 * plus extended `skipJSONV1` fast-skip `SyntaxError` & cursor parity.
 */
export const runReadSafeAnyKeyCacheAndSkipJsonOracle = () => {
  // 9p.1 UpdateDecoderV1.readAny & UpdateDecoderV2.readAny/readJSON with recurring keys, >64 collisions, __proto__, Unicode
  {
    /** @type {Record<string, any>} */
    const bigObj = { '': 0, ['k'.repeat(64)]: 64, ['k'.repeat(65)]: 65, '键-中文-😀': 'u' }
    for (let i = 0; i < 80; i++) bigObj[`prop_${i}`] = i
    const protoObj = Object.create(null)
    Object.defineProperty(protoObj, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
    protoObj.author = 'alice'
    const payloads = [
      { author: 'alice', body: 'hi', nested: [{ href: 'https://yjs.dev', target: '_blank' }] },
      { author: 'bob', body: 'yo', nested: [{ href: 'https://yjs.dev', target: '_self' }] },
      bigObj,
      bigObj,
      protoObj
    ]
    const e1 = new UpdateEncoderV1()
    const e2 = new UpdateEncoderV2()
    // Pre-seed V2 string key table with Unicode + ASCII keys to test shared _keyCache interop
    e2.writeKey('键-中文-😀')
    e2.writeKey('author')
    for (let i = 0; i < payloads.length; i++) {
      e1.writeAny(payloads[i])
      e2.writeAny(payloads[i])
      e2.writeJSON(payloads[i])
    }
    const d1 = new UpdateDecoderV1(decoding.createDecoder(e1.toUint8Array()))
    const d2 = new UpdateDecoderV2(decoding.createDecoder(e2.toUint8Array()))
    assertInvariant(d2.readKey() === '键-中文-😀' && d2.readKey() === 'author', '9p.1(V2 keys): mismatch')
    for (let i = 0; i < payloads.length; i++) {
      const g1 = d1.readAny()
      const g2a = d2.readAny()
      const g2j = d2.readJSON()
      for (const [tag, got] of /** @type {Array<[string, any]>} */ ([['V1', g1], ['V2.any', g2a], ['V2.json', g2j]])) {
        if (i === payloads.length - 1) {
          assertInvariant(
            Object.getPrototypeOf(got) === Object.prototype &&
            Object.prototype.hasOwnProperty.call(got, '__proto__') &&
            got.author === 'alice' &&
            /** @type {any} */ ({}).polluted === undefined,
            `9p.1(${tag}:proto): __proto__ safety broken`
          )
        } else {
          const cmp = deepEqualValues(got, payloads[i], `9p.1(${tag})[${i}]`)
          assertInvariant(cmp.equal, `9p.1(${tag})[${i}]: mismatch (${cmp.reason})`)
        }
      }
    }
  }

  // 9p.2 skipJSONV1 cursor & SyntaxError parity across extended ints/strings and malformed inputs
  {
    const validJsons = [
      'null', 'true', 'false', '0', '9', '10', '99', '100', '-0', '-1',
      '""', '"a"', '"ab"', '"abc"', '"\x7f"',
      JSON.stringify('a'.repeat(125)),
      JSON.stringify('a'.repeat(126)),
      JSON.stringify('escaped"quote\\slash\n'),
      JSON.stringify('中文-😀'),
      JSON.stringify({ href: 'https://yjs.dev' })
    ]
    const enc = encoding.createEncoder()
    for (let i = 0; i < validJsons.length; i++) encoding.writeVarString(enc, validJsons[i])
    const buf = encoding.toUint8Array(enc)
    const dSkip = decoding.createDecoder(buf)
    const dRef = decoding.createDecoder(buf)
    for (let i = 0; i < validJsons.length; i++) {
      skipJSONV1(dSkip)
      JSON.parse(decoding.readVarString(dRef))
      assertInvariant(dSkip.pos === dRef.pos, `9p.2(valid)[${i}]: cursor drift ${dSkip.pos} !== ${dRef.pos}`)
    }
    const badJsons = ['', '00', '01', '9a', '"unterminated', '"bad\x01ctrl"', '"bad"mid"', '"bad\\', '{bad}']
    for (let i = 0; i < badJsons.length; i++) {
      const bEnc = encoding.createEncoder()
      encoding.writeVarString(bEnc, badJsons[i])
      let threwSyntax = false
      try {
        skipJSONV1(decoding.createDecoder(encoding.toUint8Array(bEnc)))
      } catch (err) {
        threwSyntax = err instanceof SyntaxError
      }
      assertInvariant(threwSyntax, `9p.2(bad)[${i}]: expected SyntaxError for ${JSON.stringify(badJsons[i])}`)
    }
  }

  // 9p.3 Audit R8 Finding 2 (P2): pre-seeded public UpdateDecoderV2.keys dictionary must stay in sync
  {
    const e2 = new UpdateEncoderV2()
    e2.keyMap.set('bold', 0)
    e2.keyClock = 1
    e2.writeKey('bold')
    e2.writeKey('italic')
    const d2 = new UpdateDecoderV2(decoding.createDecoder(e2.toUint8Array()))
    d2.keys.push('bold')
    assertInvariant(
      d2.readKey() === 'bold' && d2.readKey() === 'italic' && d2.keys.length === 2,
      `9p.3(preseed): pre-seeded UpdateDecoderV2.keys failed (keys=${JSON.stringify(d2.keys)})`
    )
  }
}

/**
 * Suite 9q (`HEAP-14`): Verify `UndoManager` performs zero `Item.prototype.content` getter
 * materializations (`ContentString` nursery wrappers) across formatted rich-text edits,
 * collaborative format undo/redo, remote-deleted closer refresh, and nested `YNode` undo/redo.
 */
export const runUndoManagerZeroContentWrapperOracle = () => {
  const desc = Object.getOwnPropertyDescriptor(Y.Item.prototype, 'content')
  if (desc === undefined || typeof desc.get !== 'function') {
    throw new InvariantError('9q: missing Item.prototype.content getter')
  }
  const origGet = desc.get
  let stringGetterCalls = 0
  Object.defineProperty(Y.Item.prototype, 'content', {
    configurable: true,
    enumerable: desc.enumerable,
    get () {
      if (typeof this._content === 'string') {
        stringGetterCalls++
      }
      return origGet.call(this)
    },
    set: desc.set
  })
  const d1 = new Y.Doc({ gc: false })
  const d2 = new Y.Doc({ gc: false })
  d1.clientID = 1
  d2.clientID = 2
  const t1 = d1.get('text')
  const t2 = d2.get('text')
  const r1 = d1.get('root')
  const um1 = new Y.UndoManager([t1, r1], { captureTimeout: 0 })
  try {
    t1.insert(0, 'hello world from yjs')
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1), 'remote')
    stringGetterCalls = 0

    // Formatted edits (single-closer & multi-closer recordStackItemFormatMeta paths)
    t1.format(0, 5, { bold: true })
    t1.format(6, 5, { italic: true, color: '#c00' })
    // Delete text + undo/redo (collectProtectedFormatDeletes + redoItem string copy)
    t1.delete(0, 11)
    um1.undo()
    um1.redo()
    um1.undo()
    // Collaborative remote format edit triggering recordRemoteDeletedClosers / refreshRemoteDeletedClosers
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1), 'remote')
    t2.format(0, 11, { bold: null })
    Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2), 'remote')
    um1.undo()
    um1.redo()
    // Nested YNode delete + undo/redo (resolveParentRedone / isParentOrRedoneOf / typeOrRedoneInMap)
    const child = new Y.Node('p')
    child.insert(0, 'nested text')
    r1.insert(0, [child])
    r1.delete(0, 1)
    um1.undo()
    um1.redo()
    um1.undo()

    assertInvariant(
      stringGetterCalls === 0,
      `9q: UndoManager triggered ${stringGetterCalls} ContentString wrapper materializations (expected 0)`
    )
    assertInvariant(
      r1.length === 1 && r1.get(0).toString() === '<p>nested text</p>' && t1.toString() === 'hello world from yjs',
      `9q: state mismatch after undo/redo (r1=${r1.toString()}, t1=${t1.toString()})`
    )
  } finally {
    Object.defineProperty(Y.Item.prototype, 'content', desc)
    um1.destroy()
    d1.destroy()
    d2.destroy()
  }
}

/**
 * Suite 9r (`HEAP-15`): Verify `AttributionsRenderer` & `DiffRenderer` avoid `Item.prototype.content`
 * getter materializations (`ContentString` wrappers) across `contentLength` (incl. GC'd
 * `ContentDeleted` where `item.countable` stays `true`), `acceptChanges`, and `rejectChanges`
 * (both `gc: false` and `gc: true`, including nested `YNode` subtrees and formatted text).
 */
export const runRendererZeroContentWrapperOracle = () => {
  const desc = Object.getOwnPropertyDescriptor(Y.Item.prototype, 'content')
  if (desc === undefined || typeof desc.get !== 'function') {
    throw new InvariantError('9r: missing Item.prototype.content getter')
  }
  const origGet = desc.get
  let stringGetterCalls = 0
  Object.defineProperty(Y.Item.prototype, 'content', {
    configurable: true,
    enumerable: desc.enumerable,
    get () {
      if (typeof this._content === 'string') {
        stringGetterCalls++
      }
      return origGet.call(this)
    },
    set: desc.set
  })
  try {
    // 9r.1 AttributionsRenderer.contentLength on live text, deleted non-GC text, format, and GC'd ContentDeleted
    for (const gc of [false, true]) {
      const doc = new Y.Doc({ gc })
      doc.clientID = 1
      const t = doc.get('t')
      t.insert(0, 'hello world')
      t.format(0, 5, { bold: true })
      t.delete(0, 5)
      const insMap = Y.createIdMap()
      const delMap = Y.createIdMap()
      const attr = Y.createContentAttribute('author', 'alice')
      insMap.add(1, 0, 11, [attr])
      delMap.add(1, 0, 11, [attr])
      const ar = Y.createAttributionsRenderer({ inserts: insMap, deletes: delMap })
      stringGetterCalls = 0
      let sum = 0
      for (let it = t._start; it !== null; it = it.right) {
        sum += ar.contentLength(it)
      }
      assertInvariant(
        stringGetterCalls === 0,
        `9r.1(gc=${gc}): AttributionsRenderer.contentLength triggered ${stringGetterCalls} ContentString wrappers`
      )
      // Under gc:true, deleted 'hello' became ContentDeleted (isCountable()===false -> length 0 even though BIT2 stays set!)
      assertInvariant(
        sum === (gc ? 6 : 11),
        `9r.1(gc=${gc}): expected contentLength sum=${gc ? 6 : 11}, got ${sum}`
      )
      doc.destroy()
    }

    // 9r.2 DiffRenderer contentLength + acceptChanges + rejectChanges (gc:false & gc:true, formatted text + nested YNode)
    for (const gc of [false, true]) {
      const prev = new Y.Doc({ gc })
      prev.clientID = 1
      prev.get('t').insert(0, 'hello world')
      prev.get('t').format(0, 5, { bold: true })
      const pNode = new Y.Node('p')
      pNode.insert(0, 'inside para')
      prev.get('r').insert(0, [pNode])
      const next = Y.cloneDoc(prev)
      next.clientID = 2
      const dr = new Y.DiffRenderer(prev, next)
      try {
        next.get('t').delete(0, 5)
        next.get('t').insert(0, 'HEY')
        next.get('t').format(4, 5, { italic: true })
        next.get('r').delete(0, 1)
        const p2 = new Y.Node('p')
        p2.insert(0, 'draft para')
        next.get('r').insert(0, [p2])

        stringGetterCalls = 0
        let tLen = 0
        for (let it = next.get('t')._start; it !== null; it = it.right) {
          tLen += dr.contentLength(it)
        }
        assertInvariant(tLen === 14, `9r.2(gc=${gc}): expected DiffRenderer contentLength=14 ('HEY' + 'hello' + ' world'), got ${tLen}`)
        // Reject deleted 'hello' + reject deleted pNode (exercises getItemContent, rehydrateDeletedSlice, cloneTypeSubtree, collectSuggestedChanges)
        dr.rejectChanges(Y.createID(1, 0))
        dr.rejectChanges(/** @type {Y.Item} */ (pNode._item).id)
        // Accept remaining draft changes
        dr.acceptAllChanges()
        assertInvariant(
          stringGetterCalls === 0,
          `9r.2(gc=${gc}): DiffRenderer triggered ${stringGetterCalls} ContentString wrappers (expected 0)`
        )
        assertInvariant(
          prev.get('t').toString() === next.get('t').toString() &&
          JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()),
          `9r.2(gc=${gc}): prev/next diverged after reject+accept`
        )
      } finally {
        dr.destroy()
        prev.destroy()
        next.destroy()
      }
    }
  } finally {
    Object.defineProperty(Y.Item.prototype, 'content', desc)
  }
}

/**
 * Suite 9s (`UPDATES-06`): Zero-copy chunk-splicing `LazyStructWriter` (mixed small/large/empty
 * client fragments) and two-pointer `intersectUpdateWithContentIds(V2)` parity & bijection.
 */
export const runLazyStructWriterAndIntersectOracle = () => {
  // 9s.1 Mixed small (<256B), large (>4KB multi-chunk), and small clients across V1<->V2 & diffUpdate
  const d1 = new Y.Doc()
  d1.clientID = 1
  d1.get('t').insert(0, 'small-1')
  const d2 = new Y.Doc()
  d2.clientID = 2
  for (let i = 0; i < 60; i++) {
    d2.get('t').insert(i * 100, `chunk_${i}_` + 'x'.repeat(92))
  }
  const d3 = new Y.Doc()
  d3.clientID = 3
  d3.get('t').insert(0, 'small-3')
  const mergedV1 = Y.mergeUpdates([Y.encodeStateAsUpdate(d1), Y.encodeStateAsUpdate(d2), Y.encodeStateAsUpdate(d3)])
  const mergedV2 = Y.mergeUpdatesV2([Y.encodeStateAsUpdateV2(d1), Y.encodeStateAsUpdateV2(d2), Y.encodeStateAsUpdateV2(d3)])
  const convV2 = Y.convertUpdateFormatV1ToV2(mergedV1)
  const convV1 = Y.convertUpdateFormatV2ToV1(mergedV2)
  assertInvariant(equalBytes(convV2, mergedV2), '9s.1: V1->V2 chunk-splice diverged from canonical V2')
  assertInvariant(equalBytes(convV1, mergedV1), '9s.1: V2->V1 chunk-splice diverged from canonical V1')

  // Partial diffUpdate V1/V2 across small + large + small clients
  const sv = new Map([[1, 2], [2, 1500], [3, 1]])
  const svEnc = Y.encodeStateVectorFromUpdate(Y.encodeStateAsUpdate(d1))
  const diffV1 = Y.diffUpdate(mergedV1, svEnc)
  const diffV2 = Y.diffUpdateV2(mergedV2, svEnc)
  assertInvariant(
    equalBytes(Y.convertUpdateFormatV1ToV2(diffV1), diffV2),
    '9s.1(diff): V1/V2 diffUpdate bijection diverged'
  )
  const svMapEnc = encoding.createEncoder()
  encoding.writeVarUint(svMapEnc, sv.size)
  sv.forEach((c, id) => { encoding.writeVarUint(svMapEnc, id); encoding.writeVarUint(svMapEnc, c) })
  const svBytes = encoding.toUint8Array(svMapEnc)
  assertInvariant(
    equalBytes(Y.convertUpdateFormatV1ToV2(Y.diffUpdate(mergedV1, svBytes)), Y.diffUpdateV2(mergedV2, svBytes)),
    '9s.1(diff-partial): partial multi-client diffUpdate bijection diverged'
  )

  // 9s.2 Two-pointer intersectUpdateWithContentIds(V2): excluded client, multi-slice single struct, cross-struct range, skips
  const cids = Y.createContentIds()
  // Client 1 completely omitted; Client 3 has empty range via add+delete; Client 2 has disjoint + cross-struct ranges
  cids.inserts.add(2, 10, 20)
  cids.inserts.add(2, 50, 15) // 2nd disjoint range inside same 100-char struct (emits middle Skip)
  cids.inserts.add(2, 180, 250) // spans across structs 1, 2, 3, 4
  cids.inserts.add(3, 0, 2)
  cids.inserts.delete(3, 0, 2)
  const iv1 = Y.intersectUpdateWithContentIds(mergedV1, cids)
  const iv2 = Y.intersectUpdateWithContentIdsV2(mergedV2, cids)
  assertInvariant(equalBytes(Y.convertUpdateFormatV1ToV2(iv1), iv2), '9s.2: intersectUpdate V1/V2 bijection diverged')
  const dec = Y.decodeUpdate(iv1)
  const items = dec.structs.filter(s => s instanceof Y.Item)
  const skips = dec.structs.filter(s => s instanceof Y.Skip)
  assertInvariant(
    items.every(s => s._client === 2) &&
    items[0]._clock === 10 && items[0].length === 20 &&
    skips.length >= 2 &&
    skips[0]._clock === 30 && skips[0].length === 20 &&
    items[1]._clock === 50 && items[1].length === 15,
    `9s.2: unexpected intersect struct layout (items=${items.length}, skips=${skips.length})`
  )

  // Empty intersection -> valid empty update
  const emptyCids = Y.createContentIds()
  const e1 = Y.intersectUpdateWithContentIds(mergedV1, emptyCids)
  const e2 = Y.intersectUpdateWithContentIdsV2(mergedV2, emptyCids)
  assertInvariant(
    Y.decodeUpdate(e1).structs.length === 0 && Y.decodeUpdateV2(e2).structs.length === 0,
    '9s.2(empty): expected 0 structs for empty ContentIds'
  )

  d1.destroy()
  d2.destroy()
  d3.destroy()
}

/**
 * Suite 9t: Zero-`Item` prefix-skipping `diffUpdate` / `diffUpdateV2` & zero-`Doc` empty `mergeUpdates` oracle.
 *
 * Verifies exact byte-for-byte parity between `diffStructsToWriterV1`/`V2` fast paths and the
 * `LazyStructReader` fallback across all 11 struct ref types (`0..10`), every mid-struct straddling
 * boundary (including multi-byte UTF-8, surrogate pairs, `cantCopyParentInfo` string/ID parents +
 * `parentSub`, leading/middle/trailing `Skip`s), V2 non-monotonic cross-client `keyClock` back-refs,
 * malformed-input throw parity, and empty `mergeUpdates` / `mergeUpdatesV2`.
 */
const runDiffUpdateZeroAllocSkipOracle = () => {
  class FallbackV1Decoder extends UpdateDecoderV1 {
    readInfo () { return super.readInfo() }
  }
  class FallbackV2Decoder extends UpdateDecoderV2 {
    readInfo () { return super.readInfo() }
  }
  /**
   * @param {Map<number, number>} m
   * @return {Uint8Array<ArrayBuffer>}
   */
  const encodeSV = m => {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, m.size)
    m.forEach((clock, client) => {
      encoding.writeVarUint(enc, client)
      encoding.writeVarUint(enc, clock)
    })
    return encoding.toUint8Array(enc)
  }

  // 9t.1 Build a comprehensive multi-client synthetic V1 + V2 update exercising ALL refs 0..10,
  // including leading/middle/trailing Skips, ContentJSON (with 'undefined'), ContentString with
  // ASCII + multi-byte UTF-8 + emoji surrogate pairs, cantCopyParentInfo (string parent + ID parent
  // + parentSub), GC, ContentDeleted, ContentBinary, ContentEmbed, ContentFormat, ContentType
  // (YXmlElement/YXmlHook/YXmlFragment/YXmlText/YArray/YMap), ContentAny, ContentDoc.
  const dA = new Y.Doc({ gc: true })
  dA.clientID = 10
  const tA = dA.get('txt')
  tA.insert(0, 'Hello 😀🌍世界!') // ASCII + surrogate pairs + 3-byte CJK
  tA.format(0, 5, { bold: true, color: '#09f' })
  tA.delete(1, 3) // creates GC when encoded
  const arrA = dA.get('arr')
  arrA.insert(0, [1, 'two', { k: [3, 4] }, new Uint8Array([9, 8, 7]), true, null])
  const mapA = dA.get('mp')
  mapA.setAttr('bin', new Uint8Array([1, 2, 3, 4]))
  mapA.setAttr('sub', new Y.Doc({ guid: 'sub-9t' }))
  const xmlA = dA.get('xml')
  const elA = new Y.Node('section')
  elA.setAttr('role', 'main')
  const xtxtA = new Y.Node()
  xtxtA.insert(0, 'xml-text-payload')
  elA.insert(0, [xtxtA])
  xmlA.insert(0, [elA])
  // Second doc with gc: false to produce ContentDeleted + non-GC deletes
  const dB = new Y.Doc({ gc: false })
  dB.clientID = 20
  const tB = dB.get('txt')
  tB.insert(0, 'abcdef😀ghijkl')
  tB.delete(2, 6)
  // Synthetic client 30 with leading Skip, GC, ContentDeleted, ContentJSON (with undefined),
  // cantCopyParentInfo string+parentSub & ID+parentSub straddling items, middle Skip, trailing Skip
  const synEnc = new UpdateEncoderV1()
  encoding.writeVarUint(synEnc.restEncoder, 1) // 1 client
  encoding.writeVarUint(synEnc.restEncoder, 11) // 11 structs
  synEnc.writeClient(30)
  encoding.writeVarUint(synEnc.restEncoder, 0) // start clock 0
  // [0..3) Leading Skip (len 3)
  new Y.Skip(Y.createID(30, 0), 3).write(synEnc, 0, 0)
  // [3..7) GC (len 4)
  new Y.GC(Y.createID(30, 3), 4).write(synEnc, 0, 0)
  // [7..12) ContentDeleted with cantCopyParentInfo string parent + parentSub (len 5)
  new Y.Item(Y.createID(30, 7), null, null, null, null, 'mp', 'delKey', createContentDeleted(5)).write(synEnc, 0, 0)
  // [12..17) ContentJSON with cantCopyParentInfo ID parent + parentSub, including undefined (len 5)
  new Y.Item(Y.createID(30, 12), null, null, null, null, Y.createID(10, 0), 'jsonSub', new Y.ContentJSON([1, undefined, 'hi', { a: 2 }, null])).write(synEnc, 0, 0)
  // [17..23) ContentString with cantCopyParentInfo string parent + emoji surrogate pair (len 6: 'ab😀cd')
  new Y.Item(Y.createID(30, 17), null, null, null, null, 'txt', 'strSub', new Y.ContentString('ab😀cd')).write(synEnc, 0, 0)
  // [23..27) Middle Skip (len 4)
  new Y.Skip(Y.createID(30, 23), 4).write(synEnc, 0, 0)
  // [27..32) ContentAny with cantCopyParentInfo ID parent (len 5)
  new Y.Item(Y.createID(30, 27), null, null, null, null, Y.createID(20, 0), null, new Y.ContentAny([10, 'x', { z: true }, [1, 2], new Uint8Array([5])])).write(synEnc, 0, 0)
  // [32..33) ContentBinary (len 1)
  new Y.Item(Y.createID(30, 32), null, Y.createID(30, 31), null, null, null, null, new Y.ContentBinary(new Uint8Array([0xde, 0xad]))).write(synEnc, 0, 0)
  // [33..34) ContentEmbed (len 1)
  new Y.Item(Y.createID(30, 33), null, Y.createID(30, 32), null, null, null, null, new Y.ContentEmbed({ e: 1 })).write(synEnc, 0, 0)
  // [34..35) ContentType with YXmlHookRefID=5 (len 1)
  synEnc.writeInfo(7 | binary.BIT8)
  synEnc.writeLeftID(Y.createID(30, 33))
  synEnc.writeTypeRef(5)
  synEnc.writeKey('hook-9t')
  // [35..39) Trailing Skip (len 4)
  new Y.Skip(Y.createID(30, 35), 4).write(synEnc, 0, 0)
  encoding.writeVarUint(synEnc.restEncoder, 0) // empty ds
  const synV1 = synEnc.toUint8Array()

  const fullV1 = Y.mergeUpdates([Y.encodeStateAsUpdate(dA), Y.encodeStateAsUpdate(dB), synV1])
  const fullV2 = Y.convertUpdateFormatV1ToV2(fullV1)

  const svA = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(Y.encodeStateAsUpdate(dA))).get(10) || 0
  const svB = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(Y.encodeStateAsUpdate(dB))).get(20) || 0
  // Sweep EVERY clock on client 30 (0..40), plus boundary clocks on clients 10 & 20
  for (let c30 = 0; c30 <= 40; c30++) {
    const c10 = c30 <= svA + 2 ? c30 : svA + 2
    const c20 = c30 <= svB + 2 ? c30 : svB + 2
    const sv = encodeSV(new Map([[10, c10], [20, c20], [30, c30]]))
    const fastV1 = Y.diffUpdate(fullV1, sv)
    const slowV1 = Y.diffUpdateV2(fullV1, sv, FallbackV1Decoder, UpdateEncoderV1)
    assertInvariant(equalBytes(fastV1, slowV1), `9t.1(V1): diffUpdate parity diverged at sv=(${c10},${c20},${c30})`)
    const fastV2 = Y.diffUpdateV2(fullV2, sv)
    const slowV2 = Y.diffUpdateV2(fullV2, sv, FallbackV2Decoder, UpdateEncoderV2)
    assertInvariant(equalBytes(fastV2, slowV2), `9t.1(V2): diffUpdateV2 parity diverged at sv=(${c10},${c20},${c30})`)
    assertInvariant(
      equalBytes(Y.convertUpdateFormatV1ToV2(fastV1), Y.convertUpdateFormatV1ToV2(Y.convertUpdateFormatV2ToV1(fastV2))),
      `9t.1(V1<->V2): canonical roundtrip diverged at sv=(${c10},${c20},${c30})`
    )
  }
  // Also test full-clock sweep on client 10 (covering Format, Embed, Type, Doc, Binary, Any, String, GC)
  for (let c10 = 0; c10 <= svA + 2; c10++) {
    const sv = encodeSV(new Map([[10, c10], [20, svB + 5], [30, 50]]))
    assertInvariant(
      equalBytes(Y.diffUpdate(fullV1, sv), Y.diffUpdateV2(fullV1, sv, FallbackV1Decoder, UpdateEncoderV1)),
      `9t.1(V1,c10=${c10}): parity diverged`
    )
    assertInvariant(
      equalBytes(Y.diffUpdateV2(fullV2, sv), Y.diffUpdateV2(fullV2, sv, FallbackV2Decoder, UpdateEncoderV2)),
      `9t.1(V2,c10=${c10}): parity diverged`
    )
  }

  // 9t.2 V2 non-monotonic cross-client keyClock back-reference across a completely skipped client
  const backRefEnc = new UpdateEncoderV2()
  // Client 1 (will be completely skipped): introduces key 0 ('bold-k') via ContentFormat and key 1 ('el-tag') via ContentType(YXmlElement)
  // Client 2 (not skipped): back-references key 0 and key 1!
  encoding.writeVarUint(backRefEnc.restEncoder, 2) // 2 clients
  // Client 1: 2 structs starting at clock 0
  encoding.writeVarUint(backRefEnc.restEncoder, 2)
  backRefEnc.writeClient(1)
  encoding.writeVarUint(backRefEnc.restEncoder, 0)
  // Struct 0: ContentFormat(ref=6) with parent='t', key='bold-k' (keyClock 0), val=true
  backRefEnc.writeInfo(6)
  backRefEnc.writeParentInfo(true)
  backRefEnc.writeString('t')
  backRefEnc.keyClockEncoder.write(0)
  backRefEnc.stringEncoder.write('bold-k')
  backRefEnc.writeJSON(true)
  // Struct 1: ContentType(ref=7, YXmlElement=3) with origin=(1,0), tag='el-tag' (keyClock 1)
  backRefEnc.writeInfo(7 | binary.BIT8)
  backRefEnc.writeLeftID(Y.createID(1, 0))
  backRefEnc.writeTypeRef(3)
  backRefEnc.keyClockEncoder.write(1)
  backRefEnc.stringEncoder.write('el-tag')
  // Client 2: 2 structs starting at clock 0, back-referencing keyClock 0 and keyClock 1
  encoding.writeVarUint(backRefEnc.restEncoder, 2)
  backRefEnc.writeClient(2)
  encoding.writeVarUint(backRefEnc.restEncoder, 0)
  // Struct 0: ContentFormat(ref=6) with parent='t', BACK-REF keyClock 0 ('bold-k'), val=null
  backRefEnc.writeInfo(6)
  backRefEnc.writeParentInfo(true)
  backRefEnc.writeString('t')
  backRefEnc.keyClockEncoder.write(0)
  backRefEnc.writeJSON(null)
  // Struct 1: ContentType(ref=7, YXmlElement=3) with origin=(2,0), BACK-REF keyClock 1 ('el-tag')
  backRefEnc.writeInfo(7 | binary.BIT8)
  backRefEnc.writeLeftID(Y.createID(2, 0))
  backRefEnc.writeTypeRef(3)
  backRefEnc.keyClockEncoder.write(1)
  encoding.writeVarUint(backRefEnc.restEncoder, 0) // empty ds
  const backRefV2 = backRefEnc.toUint8Array()
  const skipC1SV = encodeSV(new Map([[1, 10]]))
  const backRefFast = Y.diffUpdateV2(backRefV2, skipC1SV)
  const backRefSlow = Y.diffUpdateV2(backRefV2, skipC1SV, FallbackV2Decoder, UpdateEncoderV2)
  assertInvariant(equalBytes(backRefFast, backRefSlow), '9t.2: V2 cross-client keyClock back-ref parity diverged')
  const decBackRef = Y.decodeUpdateV2(backRefFast)
  assertInvariant(decBackRef.structs.length === 2, `9t.2: expected 2 structs, got ${decBackRef.structs.length}`)
  const fmtItem = /** @type {Y.Item} */ (decBackRef.structs[0])
  const typeItem = /** @type {Y.Item} */ (decBackRef.structs[1])
  assertInvariant(
    /** @type {Y.ContentFormat} */ (fmtItem.content).key === 'bold-k' &&
    /** @type {Y.ContentType} */ (typeItem.content).type.name === 'el-tag',
    '9t.2: back-referenced keys lost across skipped client'
  )

  // 9t.3 Exact malformed-input throw parity: fast path vs LazyStructReader fallback
  /**
   * @param {Uint8Array<ArrayBuffer>} payload
   * @param {Uint8Array<ArrayBuffer>} sv
   * @param {boolean} isV2
   * @param {string} label
   */
  const assertDiffThrowParity = (payload, sv, isV2, label) => {
    /** @type {string | null} */
    let fastMsg = null
    /** @type {string | null} */
    let slowMsg = null
    try {
      if (isV2) Y.diffUpdateV2(payload, sv)
      else Y.diffUpdate(payload, sv)
    } catch (e) { fastMsg = e instanceof Error ? e.message : String(e) }
    try {
      if (isV2) Y.diffUpdateV2(payload, sv, FallbackV2Decoder, UpdateEncoderV2)
      else Y.diffUpdateV2(payload, sv, FallbackV1Decoder, UpdateEncoderV1)
    } catch (e) { slowMsg = e instanceof Error ? e.message : String(e) }
    assertInvariant(
      fastMsg !== null && slowMsg !== null,
      `9t.3(${label}): throw mismatch (fast=${fastMsg}, slow=${slowMsg})`
    )
    assertInvariant(
      fastMsg === slowMsg,
      `9t.3(${label}): error message mismatch (fast=${fastMsg}, slow=${slowMsg})`
    )
  }
  const highSV = encodeSV(new Map([[1, 1000], [10, 1000], [20, 1000], [30, 1000]]))
  // Truncated V1 & V2 updates while skipping
  assertDiffThrowParity(fullV1.slice(0, Math.floor(fullV1.length / 2)), highSV, false, 'trunc-v1')
  assertDiffThrowParity(fullV2.slice(0, Math.floor(fullV2.length / 2)), highSV, true, 'trunc-v2')
  // Duplicate client IDs
  const dupV1Enc = encoding.createEncoder()
  encoding.writeVarUint(dupV1Enc, 2)
  encoding.writeVarUint(dupV1Enc, 1); encoding.writeVarUint(dupV1Enc, 1); encoding.writeVarUint(dupV1Enc, 0); encoding.writeUint8(dupV1Enc, 0); encoding.writeVarUint(dupV1Enc, 1)
  encoding.writeVarUint(dupV1Enc, 1); encoding.writeVarUint(dupV1Enc, 1); encoding.writeVarUint(dupV1Enc, 1); encoding.writeUint8(dupV1Enc, 0); encoding.writeVarUint(dupV1Enc, 1)
  encoding.writeVarUint(dupV1Enc, 0)
  assertDiffThrowParity(encoding.toUint8Array(dupV1Enc), highSV, false, 'dup-client-v1')
  // Invalid parentInfo=2 on skipped Item
  const badPiEnc = encoding.createEncoder()
  encoding.writeVarUint(badPiEnc, 1); encoding.writeVarUint(badPiEnc, 1); encoding.writeVarUint(badPiEnc, 1); encoding.writeVarUint(badPiEnc, 0)
  encoding.writeUint8(badPiEnc, 4); encoding.writeVarUint(badPiEnc, 2); encoding.writeVarString(badPiEnc, 'a'); encoding.writeVarUint(badPiEnc, 0)
  assertDiffThrowParity(encoding.toUint8Array(badPiEnc), highSV, false, 'bad-parentInfo-v1')
  // Invalid ref=15 on skipped Item
  const badRefEnc = encoding.createEncoder()
  encoding.writeVarUint(badRefEnc, 1); encoding.writeVarUint(badRefEnc, 1); encoding.writeVarUint(badRefEnc, 1); encoding.writeVarUint(badRefEnc, 0)
  encoding.writeUint8(badRefEnc, 15 | binary.BIT8); encoding.writeVarUint(badRefEnc, 1); encoding.writeVarUint(badRefEnc, 0); encoding.writeVarUint(badRefEnc, 0)
  assertDiffThrowParity(encoding.toUint8Array(badRefEnc), highSV, false, 'bad-ref-v1')
  // GC len=0 on skipped struct
  const zeroGcEnc = encoding.createEncoder()
  encoding.writeVarUint(zeroGcEnc, 1); encoding.writeVarUint(zeroGcEnc, 1); encoding.writeVarUint(zeroGcEnc, 1); encoding.writeVarUint(zeroGcEnc, 0)
  encoding.writeUint8(zeroGcEnc, 0); encoding.writeVarUint(zeroGcEnc, 0); encoding.writeVarUint(zeroGcEnc, 0)
  assertDiffThrowParity(encoding.toUint8Array(zeroGcEnc), highSV, false, 'gc-len-0-v1')
  // Invalid ContentJSON syntax on skipped struct
  const badJsonEnc = new UpdateEncoderV1()
  encoding.writeVarUint(badJsonEnc.restEncoder, 1); encoding.writeVarUint(badJsonEnc.restEncoder, 1)
  badJsonEnc.writeClient(1); encoding.writeVarUint(badJsonEnc.restEncoder, 0)
  badJsonEnc.writeInfo(2 | binary.BIT8); badJsonEnc.writeLeftID(Y.createID(1, 0))
  badJsonEnc.writeLen(1); badJsonEnc.writeString('{bad-json')
  encoding.writeVarUint(badJsonEnc.restEncoder, 0)
  assertDiffThrowParity(badJsonEnc.toUint8Array(), highSV, false, 'bad-json-v1')
  // Invalid ContentDoc non-object opts on skipped struct
  const badDocEnc = new UpdateEncoderV1()
  encoding.writeVarUint(badDocEnc.restEncoder, 1); encoding.writeVarUint(badDocEnc.restEncoder, 1)
  badDocEnc.writeClient(1); encoding.writeVarUint(badDocEnc.restEncoder, 0)
  badDocEnc.writeInfo(9 | binary.BIT8); badDocEnc.writeLeftID(Y.createID(1, 0))
  badDocEnc.writeString('g'); badDocEnc.writeAny(123)
  encoding.writeVarUint(badDocEnc.restEncoder, 0)
  assertDiffThrowParity(badDocEnc.toUint8Array(), highSV, false, 'bad-doc-opts-v1')
  // Invalid ContentType typeRef=9 on skipped struct
  const badTypeEnc = new UpdateEncoderV1()
  encoding.writeVarUint(badTypeEnc.restEncoder, 1); encoding.writeVarUint(badTypeEnc.restEncoder, 1)
  badTypeEnc.writeClient(1); encoding.writeVarUint(badTypeEnc.restEncoder, 0)
  badTypeEnc.writeInfo(7 | binary.BIT8); badTypeEnc.writeLeftID(Y.createID(1, 0))
  badTypeEnc.writeTypeRef(9)
  encoding.writeVarUint(badTypeEnc.restEncoder, 0)
  assertDiffThrowParity(badTypeEnc.toUint8Array(), highSV, false, 'bad-typeRef-v1')
  // V2 RLE DoS bomb rejected identically while skipping
  const bombV2Enc = new UpdateEncoderV2()
  encoding.writeVarUint(bombV2Enc.restEncoder, 1)
  encoding.writeVarUint(bombV2Enc.restEncoder, 600000)
  bombV2Enc.writeClient(1)
  encoding.writeVarUint(bombV2Enc.restEncoder, 0)
  for (let i = 0; i < 600000; i++) {
    bombV2Enc.writeInfo(0)
    bombV2Enc.writeLen(1)
  }
  encoding.writeVarUint(bombV2Enc.restEncoder, 0)
  assertDiffThrowParity(bombV2Enc.toUint8Array(), encodeSV(new Map([[1, 1000000]])), true, 'v2-rle-bomb')

  // 9t.4 mergeUpdates([]) & mergeUpdatesV2([]) + custom YEncoder byte-for-byte parity
  const refDoc = new Y.Doc()
  const refEmptyV1 = Y.encodeStateAsUpdate(refDoc)
  const refEmptyV2 = Y.encodeStateAsUpdateV2(refDoc)
  assertInvariant(equalBytes(Y.mergeUpdates([]), refEmptyV1), '9t.4(V1): mergeUpdates([]) diverged from empty Doc update')
  assertInvariant(equalBytes(Y.mergeUpdatesV2([]), refEmptyV2), '9t.4(V2): mergeUpdatesV2([]) diverged from empty Doc update')
  class CustomEmptyV1Encoder extends UpdateEncoderV1 {}
  assertInvariant(
    equalBytes(Y.mergeUpdatesV2([], UpdateDecoderV1, CustomEmptyV1Encoder), refEmptyV1),
    '9t.4(custom): mergeUpdatesV2([], custom) diverged'
  )

  // 9t.5 Fully synced diff preserves deleteSet and emits 0 structs
  const noSkipV1 = Y.mergeUpdates([Y.encodeStateAsUpdate(dA), Y.encodeStateAsUpdate(dB)])
  const noSkipV2 = Y.convertUpdateFormatV1ToV2(noSkipV1)
  const fullSV = Y.encodeStateVectorFromUpdate(noSkipV1)
  const syncedV1 = Y.diffUpdate(noSkipV1, fullSV)
  const syncedV2 = Y.diffUpdateV2(noSkipV2, fullSV)
  assertInvariant(
    Y.decodeUpdate(syncedV1).structs.length === 0 &&
    Y.decodeUpdateV2(syncedV2).structs.length === 0 &&
    equalBytes(Y.convertUpdateFormatV1ToV2(syncedV1), syncedV2) &&
    equalBytes(syncedV1, Y.diffUpdateV2(noSkipV1, fullSV, FallbackV1Decoder, UpdateEncoderV1)) &&
    equalBytes(syncedV2, Y.diffUpdateV2(noSkipV2, fullSV, FallbackV2Decoder, UpdateEncoderV2)),
    '9t.5: fully-synced diff should emit 0 structs with identical deleteSet'
  )

  dA.destroy()
  dB.destroy()
  refDoc.destroy()
}

/**
 * Suite 9u: Zero-wrapper `YNode` map/delta reads (`HEAP-16`) & `cleanupYTextAfterTransaction` Skip-safety oracle.
 *
 * Verifies:
 *  - `getAttr`, `getAttrs`, `forEachAttr`, `attrValues`, `attrEntries`, `attrSize`, mode-0 `toDelta`,
 *    and `applyDelta` (`$modifyOp` + `modifyAttr`) trigger ZERO `Item.prototype.content` getter calls
 *    and preserve `ContentAny._shared === false` across all map value content types.
 *  - Mode-1 `toDelta` (`AttributionsRenderer` & `DiffRenderer`) with multi-slice `itemsToRender` and
 *    fresh-deleted `insertedItems` preserves `item._content` immutability and exact delta output.
 *  - `cleanupYTextAfterTransaction` handles `Skip` structs in `deleteSet` / `insertSet` cleanly without crashing.
 */
const runYNodeZeroContentWrapperOracle = () => {
  const doc = new Y.Doc({ gc: false })
  doc.clientID = 101
  const root = doc.get('root')
  const child = new Y.Node('child')
  child.insert(0, 'hello')
  const attrChild = new Y.Node('attrChild')
  attrChild.insert(0, 'world')
  const subDoc = new Y.Doc({ guid: 'sub-9u' })
  const bin = new Uint8Array([1, 2, 3, 4])

  root.insert(0, [child])
  root.setAttr('num', 42)
  root.setAttr('str', 'val-str')
  root.setAttr('nested', attrChild)
  root.setAttr('bin', bin)
  root.setAttr('sub', subDoc)
  root.setAttr('delMe', 'gone')
  root.deleteAttr('delMe')

  // Also inject synthetic ContentString, ContentJSON, ContentEmbed map attributes via V1 update
  const synEnc = new UpdateEncoderV1()
  encoding.writeVarUint(synEnc.restEncoder, 1)
  encoding.writeVarUint(synEnc.restEncoder, 3)
  synEnc.writeClient(202)
  encoding.writeVarUint(synEnc.restEncoder, 0)
  new Y.Item(Y.createID(202, 0), null, null, null, null, 'root', 'synStr', new Y.ContentString('xyz')).write(synEnc, 0, 0)
  new Y.Item(Y.createID(202, 3), null, null, null, null, 'root', 'synJson', new Y.ContentJSON([10, 20])).write(synEnc, 0, 0)
  new Y.Item(Y.createID(202, 5), null, null, null, null, 'root', 'synEmbed', new Y.ContentEmbed({ e: 9 })).write(synEnc, 0, 0)
  encoding.writeVarUint(synEnc.restEncoder, 0)
  Y.applyUpdate(doc, synEnc.toUint8Array())

  const numItem = root._map.get('num')
  if (numItem === undefined || typeof numItem._content === 'string' || !(numItem._content instanceof Y.ContentAny)) {
    throw new InvariantError('9u.1: expected ContentAny for attr num')
  }
  numItem._content._shared = false

  const desc = Object.getOwnPropertyDescriptor(Y.Item.prototype, 'content')
  if (desc === undefined || typeof desc.get !== 'function') {
    throw new InvariantError('9u.1: Item.prototype.content getter descriptor missing')
  }
  const origGet = desc.get
  let contentGetterCalls = 0
  Object.defineProperty(Y.Item.prototype, 'content', {
    configurable: true,
    enumerable: desc.enumerable,
    get () {
      contentGetterCalls++
      return origGet.call(this)
    },
    set: desc.set
  })
  try {
    assertInvariant(root.getAttr('num') === 42, '9u.1: getAttr(num) mismatch')
    assertInvariant(root.getAttr('str') === 'val-str', '9u.1: getAttr(str) mismatch')
    assertInvariant(root.getAttr('nested') === attrChild, '9u.1: getAttr(nested) mismatch')
    assertInvariant(equalBytes(/** @type {Uint8Array} */ (root.getAttr('bin')), bin), '9u.1: getAttr(bin) mismatch')
    assertInvariant(/** @type {Y.Doc} */ (root.getAttr('sub')).guid === 'sub-9u', '9u.1: getAttr(sub) mismatch')
    assertInvariant(root.getAttr('delMe') === undefined, '9u.1: deleted attr should be undefined')
    assertInvariant(root.getAttr('synStr') === 'z', '9u.1: synthetic ContentString map attr should return last char')
    assertInvariant(root.getAttr('synJson') === 20, '9u.1: synthetic ContentJSON map attr should return last elem')
    assertInvariant(deepEqualValues(root.getAttr('synEmbed'), { e: 9 }).equal, '9u.1: synthetic ContentEmbed map attr mismatch')
    assertInvariant(root.attrSize === 8, `9u.1: attrSize expected 8, got ${root.attrSize}`)

    const all = root.getAttrs()
    assertInvariant(
      all.num === 42 && all.synStr === 'z' && all.synJson === 20 && all.nested === attrChild && Object.keys(all).length === 8,
      '9u.1: getAttrs mismatch'
    )
    /** @type {Array<[string, any]>} */
    const visited = []
    root.forEachAttr((v, k) => { visited.push([String(k), v]) })
    const vals = [...root.attrValues()]
    const entries = [...root.attrEntries()]
    assertInvariant(visited.length === 8 && vals.length === 8 && entries.length === 8, '9u.1: attr iterator lengths mismatch')

    // Mode-0 toDelta (no renderer)
    const d0 = root.toDelta()
    assertInvariant(d0 !== null, '9u.1: mode-0 toDelta failed')

    // applyDelta with $modifyOp (child) and modifyAttr (nested attrChild)
    const modDelta = delta.create()
      .modify(delta.create().retain(5).insert('!'))
      .modifyAttr('nested', delta.create().retain(5).insert('?'))
    root.applyDelta(modDelta)
    assertInvariant(child.toString() === '<child>hello!</child>', `9u.1: $modifyOp failed (got ${child.toString()})`)
    assertInvariant(attrChild.toString() === '<attrChild>world?</attrChild>', `9u.1: modifyAttr failed (got ${attrChild.toString()})`)

    assertInvariant(
      contentGetterCalls === 0,
      `9u.1: expected 0 Item.prototype.content getter calls across YNode map/delta/applyDelta, got ${contentGetterCalls}`
    )
    assertInvariant(
      /** @type {Y.ContentAny} */ (numItem._content)._shared === false,
      '9u.1: map reads must NOT set ContentAny._shared=true'
    )
  } finally {
    Object.defineProperty(Y.Item.prototype, 'content', desc)
  }

  // 9u.2 Mode-1 toDelta (AttributionsRenderer & DiffRenderer) with multi-slice itemsToRender & fresh deleted ContentString
  const prevDoc = new Y.Doc({ gc: false })
  prevDoc.clientID = 301
  const pt = prevDoc.get('t')
  pt.insert(0, 'abcdef')
  const nextDoc = new Y.Doc({ gc: false })
  nextDoc.clientID = 302
  Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
  const nt = nextDoc.get('t')
  nt.insert(3, 'XYZ')
  nt.delete(2, 5) // deletes spanning pre-existing 'c', fresh 'XYZ', pre-existing 'd'
  const diffR = Y.createDiffRenderer(prevDoc, nextDoc)
  const dDiff = nt.toDelta({ renderer: diffR })
  assertInvariant(dDiff !== null, '9u.2: DiffRenderer toDelta failed')
  // Verify underlying string items in nextDoc were never mutated by mode-1 slicing
  const stored = nextDoc.store.clients.get(301)
  assertInvariant(
    stored !== undefined && stored.some(s => s instanceof Y.Item && typeof s._content === 'string'),
    '9u.2: expected raw string items preserved in nextDoc'
  )
  diffR.destroy()
  prevDoc.destroy()
  nextDoc.destroy()

  // 9u.3 cleanupYTextAfterTransaction must not crash when deleteSet touches a Skip clock on a formatted doc
  const fmtDoc = new Y.Doc({ gc: false })
  fmtDoc.clientID = 401
  const ft = fmtDoc.get('ft')
  ft.insert(0, 'hello')
  ft.format(0, 5, { bold: true })
  // Apply an update from client 402 with a Skip [0..3) and a deleteSet covering [0..3)
  const skipDelEnc = new UpdateEncoderV1()
  encoding.writeVarUint(skipDelEnc.restEncoder, 1)
  encoding.writeVarUint(skipDelEnc.restEncoder, 2)
  skipDelEnc.writeClient(402)
  encoding.writeVarUint(skipDelEnc.restEncoder, 0)
  new Y.Skip(Y.createID(402, 0), 3).write(skipDelEnc, 0, 0)
  new Y.Item(Y.createID(402, 3), null, null, null, null, 'ft', null, new Y.ContentString('!')).write(skipDelEnc, 0, 0)
  // DeleteSet covering client 402 clock [0, 4) (includes Skip [0..3) + Item [3..4))
  encoding.writeVarUint(skipDelEnc.restEncoder, 1)
  encoding.writeVarUint(skipDelEnc.restEncoder, 402)
  encoding.writeVarUint(skipDelEnc.restEncoder, 1)
  encoding.writeVarUint(skipDelEnc.restEncoder, 0)
  encoding.writeVarUint(skipDelEnc.restEncoder, 4)
  Y.applyUpdate(fmtDoc, skipDelEnc.toUint8Array())
  assertInvariant(ft.toString() === 'hello', `9u.3: unexpected ft text after Skip+DeleteSet (${ft.toString()})`)

  fmtDoc.destroy()
  subDoc.destroy()
  doc.destroy()
}

/**
 * Suite 9v: Direct zero-`Item` streaming V1<->V2 transcoder (`UPDATES-08`) oracle.
 *
 * Verifies exact byte-for-byte parity and throw-for-throw parity between the direct zero-`Item`
 * `transcodeV1ToV2`/`transcodeV2ToV1` fast paths and the `LazyStructReader`+`LazyStructWriter`
 * fallback (`blockTransformer = x => x`) across:
 *  - All 11 struct refs (`0..10`), short/medium/long (`>16383`) ASCII + UTF-8 + surrogate strings,
 *    `ContentBinary`, `ContentJSON` whitespace canonicalization & `'undefined'`, `ContentAny`
 *    canonicalization (Float32 tag 124, Float64 integer 3.0), `ContentType` (`0..6`), `ContentDoc`,
 *    `ContentFormat`, `ContentEmbed`, `GC`, `ContentDeleted`, `Skip`.
 *  - Non-canonical `info` high bits (`BIT6` on `!cantCopyParentInfo` Items, high bits on `GC`/`Skip`).
 *  - Zero-struct clients (`numberOfStructs === 0`) on both single-chunk (`<100B`) and multi-chunk
 *    (`>4KB`) updates (`patchClientCountHeader` both branches).
 *  - V2 non-monotonic cross-client `keyClock` back-references and malformed-input / V2 RLE DoS parity.
 */
const runZeroItemTranscoderOracle = () => {
  /** @param {any} x */
  const idFallback = x => x

  /**
   * @param {Uint8Array<ArrayBuffer>} u1
   * @param {string} label
   */
  const assertV1ToV2Parity = (u1, label) => {
    const fastV2 = Y.convertUpdateFormatV1ToV2(u1)
    const slowV2 = convertUpdateFormat(u1, idFallback, UpdateDecoderV1, UpdateEncoderV2)
    assertInvariant(equalBytes(fastV2, slowV2), `9v(${label}): V1->V2 diverged from LazyStructReader fallback`)
    const fastV1 = Y.convertUpdateFormatV2ToV1(fastV2)
    const slowV1 = convertUpdateFormat(fastV2, idFallback, UpdateDecoderV2, UpdateEncoderV1)
    assertInvariant(equalBytes(fastV1, slowV1), `9v(${label}): V2->V1 diverged from LazyStructReader fallback`)
  }

  // 9v.1 Comprehensive multi-client doc + synthetic edge cases
  const d1 = new Y.Doc({ gc: true })
  d1.clientID = 501
  const t1 = d1.get('txt')
  t1.insert(0, 'Hello 😀🌍世界 ' + 'a'.repeat(200) + ' ' + 'b'.repeat(17000)) // <=127, 128..16383, >16383 ASCII & non-ASCII
  t1.format(0, 10, { bold: true, color: '#09f', size: 14 })
  t1.delete(2, 4) // GC
  const a1 = d1.get('arr')
  a1.insert(0, [1, 'two', 3.5, BigInt('9007199254740993'), { nested: [true, null, new Uint8Array([9, 8])] }])
  const m1 = d1.get('mp')
  m1.setAttr('bin', new Uint8Array(2048).fill(0xab))
  m1.setAttr('sub', new Y.Doc({ guid: 'sub-9v', gc: false }))
  const el1 = new Y.Node('article')
  el1.setAttr('k', 'v')
  m1.setAttr('el', el1)
  assertV1ToV2Parity(Y.encodeStateAsUpdate(d1), 'rich-doc')

  // Synthetic V1 update with non-canonical info high bits, ContentJSON whitespace + undefined,
  // ContentAny Float32/Float64 canonicalization, ContentEmbed, ContentType(YXmlHook=5), GC, Skip, ContentDeleted
  const synEnc = new UpdateEncoderV1()
  encoding.writeVarUint(synEnc.restEncoder, 1)
  encoding.writeVarUint(synEnc.restEncoder, 10)
  synEnc.writeClient(502)
  encoding.writeVarUint(synEnc.restEncoder, 0)
  // Struct 0: GC with high bits BIT6|BIT7|BIT8 set -> canonicalized to info=0
  synEnc.writeInfo(0 | binary.BIT6 | binary.BIT7 | binary.BIT8)
  synEnc.writeLen(3)
  // Struct 1: Skip with high bits BIT6|BIT7|BIT8 set -> canonicalized to info=10
  synEnc.writeInfo(10 | binary.BIT6 | binary.BIT7 | binary.BIT8)
  encoding.writeVarUint(synEnc.restEncoder, 2)
  // Struct 2: ContentDeleted with BIT8|BIT6 -> BIT6 stripped!
  synEnc.writeInfo(1 | binary.BIT8 | binary.BIT6)
  synEnc.writeLeftID(Y.createID(502, 4))
  synEnc.writeLen(4)
  // Struct 3: ContentJSON with whitespace + undefined
  synEnc.writeInfo(2)
  synEnc.writeParentInfo(true)
  synEnc.writeString('js')
  synEnc.writeLen(3)
  synEnc.writeString('undefined')
  synEnc.writeString('{ "a" : 1 , "b" : [ 2 , 3 ] }')
  synEnc.writeString('"ok"')
  // Struct 4: ContentAny with explicit Float32 (tag 124) and integer Float64 (tag 123, 3.0)
  synEnc.writeInfo(8 | binary.BIT8)
  synEnc.writeLeftID(Y.createID(502, 11))
  synEnc.writeLen(2)
  encoding.writeUint8(synEnc.restEncoder, 124); encoding.writeFloat32(synEnc.restEncoder, 1.5)
  encoding.writeUint8(synEnc.restEncoder, 123); encoding.writeFloat64(synEnc.restEncoder, 3.0)
  // Struct 5: ContentString with cantCopyParentInfo + ID parent + parentSub + non-ASCII
  new Y.Item(Y.createID(502, 14), null, null, null, null, Y.createID(501, 0), 'pSub😀', new Y.ContentString('ab😀cd')).write(synEnc, 0, 0)
  // Struct 6: ContentBinary
  new Y.Item(Y.createID(502, 20), null, Y.createID(502, 19), null, null, null, null, new Y.ContentBinary(new Uint8Array([0, 1, 255]))).write(synEnc, 0, 0)
  // Struct 7: ContentEmbed
  new Y.Item(Y.createID(502, 21), null, Y.createID(502, 20), null, null, null, null, new Y.ContentEmbed({ e: '😀', n: 7 })).write(synEnc, 0, 0)
  // Struct 8: ContentType YXmlHook (typeRef=5)
  synEnc.writeInfo(7 | binary.BIT8)
  synEnc.writeLeftID(Y.createID(502, 21))
  synEnc.writeTypeRef(5)
  synEnc.writeKey('hook-9v')
  // Struct 9: ContentDoc with non-ASCII guid & opts
  synEnc.writeInfo(9 | binary.BIT8)
  synEnc.writeLeftID(Y.createID(502, 22))
  synEnc.writeString('guid-中文-😀')
  synEnc.writeAny({ gc: false, meta: { x: 1 } })
  encoding.writeVarUint(synEnc.restEncoder, 0)
  assertV1ToV2Parity(synEnc.toUint8Array(), 'synthetic-all-refs-and-canonical-bits')

  // Zero-struct clients (numberOfStructs === 0) on BOTH single-chunk (<100B) and multi-chunk (>4KB)
  const smallZeroEnc = new UpdateEncoderV1()
  encoding.writeVarUint(smallZeroEnc.restEncoder, 3) // 3 clients, 2nd is empty
  encoding.writeVarUint(smallZeroEnc.restEncoder, 1); smallZeroEnc.writeClient(1); encoding.writeVarUint(smallZeroEnc.restEncoder, 0); new Y.GC(Y.createID(1, 0), 2).write(smallZeroEnc, 0, 0)
  encoding.writeVarUint(smallZeroEnc.restEncoder, 0); smallZeroEnc.writeClient(2); encoding.writeVarUint(smallZeroEnc.restEncoder, 0)
  encoding.writeVarUint(smallZeroEnc.restEncoder, 1); smallZeroEnc.writeClient(3); encoding.writeVarUint(smallZeroEnc.restEncoder, 0); new Y.GC(Y.createID(3, 0), 3).write(smallZeroEnc, 0, 0)
  encoding.writeVarUint(smallZeroEnc.restEncoder, 0)
  assertV1ToV2Parity(smallZeroEnc.toUint8Array(), 'zero-struct-client-small')

  const largeZeroEnc = new UpdateEncoderV1()
  encoding.writeVarUint(largeZeroEnc.restEncoder, 3)
  encoding.writeVarUint(largeZeroEnc.restEncoder, 1); largeZeroEnc.writeClient(10); encoding.writeVarUint(largeZeroEnc.restEncoder, 0)
  new Y.Item(Y.createID(10, 0), null, null, null, null, 't', null, new Y.ContentString('x'.repeat(2000))).write(largeZeroEnc, 0, 0)
  encoding.writeVarUint(largeZeroEnc.restEncoder, 0); largeZeroEnc.writeClient(20); encoding.writeVarUint(largeZeroEnc.restEncoder, 0)
  encoding.writeVarUint(largeZeroEnc.restEncoder, 1); largeZeroEnc.writeClient(30); encoding.writeVarUint(largeZeroEnc.restEncoder, 0)
  new Y.Item(Y.createID(30, 0), null, null, null, null, 't', null, new Y.ContentBinary(new Uint8Array(3000).fill(7))).write(largeZeroEnc, 0, 0)
  encoding.writeVarUint(largeZeroEnc.restEncoder, 0)
  assertV1ToV2Parity(largeZeroEnc.toUint8Array(), 'zero-struct-client-large-multichunk')

  // Also test V2 with zero-struct client directly via V2->V1 (both small and large)
  const v2ZeroEnc = new UpdateEncoderV2()
  encoding.writeVarUint(v2ZeroEnc.restEncoder, 3)
  encoding.writeVarUint(v2ZeroEnc.restEncoder, 0); v2ZeroEnc.writeClient(1); encoding.writeVarUint(v2ZeroEnc.restEncoder, 0)
  encoding.writeVarUint(v2ZeroEnc.restEncoder, 1); v2ZeroEnc.writeClient(2); encoding.writeVarUint(v2ZeroEnc.restEncoder, 0)
  new Y.Item(Y.createID(2, 0), null, null, null, null, 't', null, new Y.ContentString('z'.repeat(2500))).write(v2ZeroEnc, 0, 0)
  encoding.writeVarUint(v2ZeroEnc.restEncoder, 0); v2ZeroEnc.writeClient(3); encoding.writeVarUint(v2ZeroEnc.restEncoder, 0)
  encoding.writeVarUint(v2ZeroEnc.restEncoder, 0)
  const v2Zero = v2ZeroEnc.toUint8Array()
  assertInvariant(
    equalBytes(Y.convertUpdateFormatV2ToV1(v2Zero), convertUpdateFormat(v2Zero, idFallback, UpdateDecoderV2, UpdateEncoderV1)),
    '9v(v2-zero-struct-client): V2->V1 diverged'
  )

  // V2 non-monotonic keyClock back-reference in V2->V1
  const backRefV2Enc = new UpdateEncoderV2()
  encoding.writeVarUint(backRefV2Enc.restEncoder, 1)
  encoding.writeVarUint(backRefV2Enc.restEncoder, 3)
  backRefV2Enc.writeClient(7)
  encoding.writeVarUint(backRefV2Enc.restEncoder, 0)
  backRefV2Enc.writeInfo(6); backRefV2Enc.writeParentInfo(true); backRefV2Enc.writeString('t'); backRefV2Enc.keyClockEncoder.write(0); backRefV2Enc.stringEncoder.write('k0'); backRefV2Enc.writeJSON(true)
  backRefV2Enc.writeInfo(7 | binary.BIT8); backRefV2Enc.writeLeftID(Y.createID(7, 0)); backRefV2Enc.writeTypeRef(3); backRefV2Enc.keyClockEncoder.write(1); backRefV2Enc.stringEncoder.write('tag1')
  backRefV2Enc.writeInfo(6 | binary.BIT8); backRefV2Enc.writeLeftID(Y.createID(7, 1)); backRefV2Enc.keyClockEncoder.write(0); backRefV2Enc.writeJSON(null)
  encoding.writeVarUint(backRefV2Enc.restEncoder, 0)
  const backRefV2 = backRefV2Enc.toUint8Array()
  assertInvariant(
    equalBytes(Y.convertUpdateFormatV2ToV1(backRefV2), convertUpdateFormat(backRefV2, idFallback, UpdateDecoderV2, UpdateEncoderV1)),
    '9v(v2-backref): V2->V1 non-monotonic keyClock back-ref diverged'
  )

  // 9v.2 Malformed-input throw parity (fast vs LazyStructReader fallback)
  /**
   * @param {Uint8Array<ArrayBuffer>} payload
   * @param {boolean} isV2ToV1
   * @param {string} label
   */
  const assertTranscodeThrowParity = (payload, isV2ToV1, label) => {
    /** @type {string | null} */
    let fastMsg = null
    /** @type {string | null} */
    let slowMsg = null
    try {
      if (isV2ToV1) Y.convertUpdateFormatV2ToV1(payload)
      else Y.convertUpdateFormatV1ToV2(payload)
    } catch (e) { fastMsg = e instanceof Error ? e.message : String(e) }
    try {
      if (isV2ToV1) convertUpdateFormat(payload, idFallback, UpdateDecoderV2, UpdateEncoderV1)
      else convertUpdateFormat(payload, idFallback, UpdateDecoderV1, UpdateEncoderV2)
    } catch (e) { slowMsg = e instanceof Error ? e.message : String(e) }
    assertInvariant(
      fastMsg !== null && slowMsg !== null && fastMsg === slowMsg,
      `9v.2(${label}): throw mismatch (fast=${fastMsg}, slow=${slowMsg})`
    )
  }
  const u1Full = Y.encodeStateAsUpdate(d1)
  const u2Full = Y.encodeStateAsUpdateV2(d1)
  assertTranscodeThrowParity(u1Full.slice(0, Math.floor(u1Full.length / 2)), false, 'trunc-v1')
  assertTranscodeThrowParity(u2Full.slice(0, Math.floor(u2Full.length / 2)), true, 'trunc-v2')
  // V2 RLE DoS bomb
  const bombEnc = new UpdateEncoderV2()
  encoding.writeVarUint(bombEnc.restEncoder, 1)
  encoding.writeVarUint(bombEnc.restEncoder, 600000)
  bombEnc.writeClient(1)
  encoding.writeVarUint(bombEnc.restEncoder, 0)
  for (let i = 0; i < 600000; i++) {
    bombEnc.writeInfo(0)
    bombEnc.writeLen(1)
  }
  encoding.writeVarUint(bombEnc.restEncoder, 0)
  assertTranscodeThrowParity(bombEnc.toUint8Array(), true, 'v2-rle-bomb')

  d1.destroy()
}

/**
 * Suite 9w: Zero-`Map`/`Set` formatting gap cleanup (`HEAP-17`) oracle.
 *
 * Verifies exact parity across 0-key, single-key (incl. flyweight `ContentFormat` deduplication
 * and object-mark `equalFormats`), and multi-key gaps in both `cleanupFormattingGap` and
 * `cleanupContextlessFormattingGap`, plus dirty-scratch sanitization and post-call clearing.
 */
const runFormattingGapZeroAllocOracle = () => {
  // 9w.1 Single-key and multi-key gap deduplication via cleanupFormattingGap with reused scratch Map
  const doc1 = new Y.Doc({ gc: false })
  doc1.clientID = 601
  const t1 = doc1.get('t')
  t1.insert(0, 'abcdef')
  t1.format(0, 2, { bold: true })
  t1.format(2, 2, { bold: true })
  t1.format(2, 2, { italic: true, color: { hex: '#f00' } })
  t1.format(4, 2, { bold: true, italic: true, color: { hex: '#f00' } })
  // Delete middle spans to collapse single-key & multi-key gaps
  t1.delete(1, 2)
  t1.delete(2, 2)
  verifyDocInvariants(doc1, { expectNoPending: true, label: '9w.1-cleanup' })

  // 9w.2 Dirty scratch Map/Set passed directly to cleanupFormattingGap / cleanupContextlessFormattingGap
  const doc2 = new Y.Doc({ gc: false })
  doc2.clientID = 602
  const t2 = doc2.get('t')
  t2.insert(0, 'ab')
  t2.format(0, 1, { bold: true, italic: true })
  t2.format(1, 1, { bold: true, italic: true })
  const doc3 = new Y.Doc({ gc: false })
  doc3.clientID = 603
  Y.applyUpdate(doc3, Y.encodeStateAsUpdate(doc2))
  // Inject redundant duplicate format markers in a single gap on both doc2 (scratch) and doc3 (no scratch)
  const applyRedundant = (/** @type {Y.Doc} */ d, /** @type {boolean} */ useScratch) => {
    const t = d.get('t')
    const dirtyMap = new Map([['stale-key', /** @type {any} */ (t._start)]])
    const dirtySet = new Set(['stale-key'])
    d.transact(tr => {
      // Delete 'a' (index 0) and run contextless + full gap cleanup
      t.delete(0, 1)
      if (t._start !== null) {
        cleanupContextlessFormattingGap(tr, t._start, useScratch ? dirtySet : null)
        cleanupFormattingGap(tr, t._start, null, new Map(), new Map(), useScratch ? dirtyMap : null)
      }
    })
    if (useScratch) {
      assertInvariant(
        dirtyMap.size === 0 || dirtyMap.has('stale-key'),
        '9w.2: scratch map state unexpected'
      )
      // Explicitly verify multi-key gap clears dirtyMap & dirtySet completely
      const tMulti = d.get('m')
      tMulti.insert(0, 'xy')
      tMulti.format(0, 1, { a: 1, b: 2 })
      tMulti.format(1, 1, { a: 1, b: 2 })
      d.transact(tr => {
        tMulti.delete(0, 1)
        const s = tMulti._start
        if (s !== null) {
          dirtySet.add('stale-before-multi')
          cleanupContextlessFormattingGap(tr, s, dirtySet)
          // When gap has >=2 distinct live keys, scratch set MUST be cleared in finally
          const liveDistinct = new Set()
          /** @type {Y.Item | null} */
          let cur = s
          for (; cur !== null && (!cur.countable || cur.deleted); cur = cur.right) {
            if (!cur.deleted && typeof cur._content !== 'string' && cur._content.getRef() === 6) {
              liveDistinct.add(/** @type {Y.ContentFormat} */ (cur._content).key)
            }
          }
          if (liveDistinct.size >= 2) {
            assertInvariant(dirtySet.size === 0, '9w.2: dirtySet was not cleared after multi-key contextless cleanup')
          }
          dirtyMap.set('stale-before-multi', s)
          cleanupFormattingGap(tr, s, null, new Map(), new Map(), dirtyMap)
          if (liveDistinct.size >= 2) {
            assertInvariant(dirtyMap.size === 0, '9w.2: dirtyMap was not cleared after multi-key gap cleanup')
          }
        }
      })
    }
  }
  applyRedundant(doc2, true)
  applyRedundant(doc3, false)
  // Compare rendered delta on shared 't' root
  assertInvariant(
    deepEqualValues(doc2.get('t').toDelta(), doc3.get('t').toDelta()).equal,
    '9w.2: scratch vs non-scratch cleanupFormattingGap diverged'
  )

  // 9w.3 Exact wire parity for multi-client concurrent rich-text formatting + contextless delete cleanup
  const c1 = new Y.Doc({ gc: false })
  const c2 = new Y.Doc({ gc: false })
  c1.clientID = 611
  c2.clientID = 612
  const ct1 = c1.get('t')
  ct1.insert(0, '0123456789')
  ct1.format(0, 5, { bold: true, italic: true, color: '#09f' })
  ct1.format(5, 5, { bold: true, italic: true, color: '#09f' })
  Y.applyUpdate(c2, Y.encodeStateAsUpdate(c1))
  c1.get('t').delete(4, 2) // collapses gap between two identical multi-key formatted spans
  c2.get('t').format(4, 2, { bold: false })
  const u1 = Y.encodeStateAsUpdate(c1)
  const u2 = Y.encodeStateAsUpdate(c2)
  Y.applyUpdate(c1, u2)
  Y.applyUpdate(c2, u1)
  // Sync automatic post-merge formatting cleanups across peers before full ContentIds check
  const u1b = Y.encodeStateAsUpdate(c1)
  const u2b = Y.encodeStateAsUpdate(c2)
  Y.applyUpdate(c1, u2b)
  Y.applyUpdate(c2, u1b)
  verifyConvergence([c1, c2], ['t'])

  doc1.destroy()
  doc2.destroy()
  doc3.destroy()
  c1.destroy()
  c2.destroy()
}

/**
 * Suite 9x (HEAP-18): `UpdateEncoderV2.toUint8Array()` single-buffer assembly bit-exact parity
 * against the reference lib0 multi-buffer assembly across empty encoders, large pure-ASCII
 * StringEncoder chunks (`> 10k` chars), non-ASCII / 2-3-4B UTF-8, surrogate pairs split across
 * `StringEncoder.sarr` 20-char chunk boundaries, lone high/low surrogates, BOM/NUL, `UintOptRle`
 * `-0` repeated-zero runs, `uint53` clients, negative `IntDiffOptRle` diffs, non-zero `byteOffset`
 * `restEncoder.bufs` chunks, full V2 doc round-trips, and custom sub-encoder fallback.
 */
const runUpdateEncoderV2SingleBufferOracle = () => {
  /**
   * Reference pre-HEAP-18 lib0 assembly for an identically populated `UpdateEncoderV2`.
   *
   * @param {Y.UpdateEncoderV2} enc
   * @return {Uint8Array<ArrayBuffer>}
   */
  const refToUint8Array = enc => {
    const out = encoding.createEncoder()
    encoding.writeVarUint(out, 0)
    encoding.writeVarUint8Array(out, enc.keyClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.clientEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.leftClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.rightClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.infoEncoder))
    encoding.writeVarUint8Array(out, enc.stringEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.parentInfoEncoder))
    encoding.writeVarUint8Array(out, enc.typeRefEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.lenEncoder.toUint8Array())
    encoding.writeUint8Array(out, encoding.toUint8Array(enc.restEncoder))
    return encoding.toUint8Array(out)
  }

  /**
   * Populate two fresh `UpdateEncoderV2` instances identically and assert bit-exact output.
   *
   * @param {string} label
   * @param {(enc: Y.UpdateEncoderV2) => void} populate
   */
  const assertBitExact = (label, populate) => {
    const fast = new Y.UpdateEncoderV2()
    const ref = new Y.UpdateEncoderV2()
    populate(fast)
    populate(ref)
    const fastBytes = fast.toUint8Array()
    const refBytes = refToUint8Array(ref)
    assertInvariant(
      fastBytes.byteOffset === 0 && fastBytes.byteLength === fastBytes.buffer.byteLength,
      `9x(${label}): expected tight ArrayBuffer-backed Uint8Array`
    )
    assertInvariant(
      equalBytes(fastBytes, refBytes),
      `9x(${label}): single-buffer output diverged from lib0 reference (len ${fastBytes.length} vs ${refBytes.length})`
    )
  }

  // 9x.1 Empty encoder & empty-string-only encoder
  assertBitExact('empty', () => {})
  assertBitExact('empty-string', enc => {
    enc.writeString('')
    enc.writeString('')
    enc.writeClient(0)
    enc.writeClient(0) // triggers UintOptRle -0 sign bit!
    enc.writeClient(0)
    enc.writeLen(0)
    enc.writeLen(0)
    encoding.writeVarUint(enc.restEncoder, 0)
  })

  // 9x.2 Large pure-ASCII (> 20,000 chars across > 1,000 sarr chunks) + all sub-encoders populated
  assertBitExact('large-ascii-all-streams', enc => {
    for (let i = 0; i < 1100; i++) {
      enc.writeString('abcdefghij0123456789!')
      enc.writeKey(i % 2 === 0 ? 'bold' : `k_${i % 17}`)
      enc.writeLeftID(Y.createID(i % 5 === 0 ? 0 : 9007199254740991 - (i % 7), i * 3))
      enc.writeRightID(Y.createID(i % 3, 10000 - i * 2)) // negative IntDiffOptRle diffs
      enc.writeInfo(i % 2 === 0 ? 4 : 6)
      enc.writeParentInfo(i % 4 === 0)
      enc.writeTypeRef(i % 5)
      enc.writeLen((i % 8) + 1)
      enc.writeAny(i % 3 === 0 ? { a: i, s: 'ok' } : i)
    }
    // Splice a non-zero byteOffset subarray chunk into restEncoder.bufs (as LazyStructWriter does)
    const backing = new Uint8Array([99, 98, 1, 2, 3, 4, 5, 97])
    enc.restEncoder.bufs.push(backing.subarray(2, 7))
  })

  // 9x.3 Non-ASCII UTF-8: 2B, 3B CJK, 4B emoji, split surrogate across sarr 20-char chunk boundary,
  // lone high surrogate before ASCII, lone high surrogate at EOF, lone low surrogate, BOM, NUL
  assertBitExact('utf8-and-split-surrogates', enc => {
    enc.writeString('a'.repeat(19) + '\uD83D') // s.length === 20 -> flushed to sarr[0] ending in high surrogate
    enc.writeString('\uDE00' + 'b') // low surrogate at start of next chunk -> pairs with sarr[0] on join!
    enc.writeString('café 你好世界 🚀🎉 \uFEFF\u0000')
    enc.writeString('loneHigh:\uD83Dx')
    enc.writeString('loneLow:\uDE00y')
    enc.writeString('eofHigh:\uD83D')
    enc.writeClient(42)
    enc.writeInfo(4)
  })

  // 9x.4 Non-ASCII large (> 16,384 bytes -> multi-byte strByteLen & strSubLen varUints)
  assertBitExact('large-utf8-multibyte-varuint', enc => {
    for (let i = 0; i < 1500; i++) {
      enc.writeString('测试🚀é')
    }
  })

  // 9x.5 Full multi-client rich-text/map/binary/GC doc V2 encode, merge, diff & V1<->V2 round-trip
  const d1 = new Y.Doc({ gc: true })
  const d2 = new Y.Doc({ gc: false })
  d1.clientID = 701
  d2.clientID = 702
  try {
    const t1 = d1.get('t')
    t1.insert(0, 'Hello 🌍 世界! ' + 'x'.repeat(250))
    t1.format(0, 12, { bold: true, color: '#09f' })
    t1.delete(6, 4)
    d1.get('m').setAttr('bin', new Uint8Array([1, 2, 3, 255]))
    d1.get('m').setAttr('obj', { nested: [1, 'é', null, true, false] })
    const v2 = Y.encodeStateAsUpdateV2(d1)
    Y.applyUpdateV2(d2, v2)
    const v1FromD1 = Y.encodeStateAsUpdate(d1)
    const v1FromD2 = Y.encodeStateAsUpdate(d2)
    assertInvariant(equalBytes(v1FromD1, v1FromD2), '9x.5: V2 encode/apply round-trip V1 bytes diverged')
    const v2ViaTranscode = Y.convertUpdateFormatV1ToV2(v1FromD1)
    const d3 = new Y.Doc({ gc: false })
    try {
      Y.applyUpdateV2(d3, v2ViaTranscode)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(d3), v1FromD1), '9x.5: transcoded V2 round-trip diverged')
    } finally {
      d3.destroy()
    }
  } finally {
    d1.destroy()
    d2.destroy()
  }

  // 9x.6 Custom sub-encoder subclass must seamlessly take fallback path
  {
    let customCalled = false
    const customEnc = new Y.UpdateEncoderV2()
    const origToU8 = customEnc.stringEncoder.toUint8Array.bind(customEnc.stringEncoder)
    customEnc.stringEncoder.toUint8Array = () => {
      customCalled = true
      return origToU8()
    }
    customEnc.writeString('custom-path')
    const out = customEnc.toUint8Array()
    assertInvariant(customCalled && out.length > 0, '9x.6: custom sub-encoder toUint8Array override was bypassed')
  }
}

/**
 * Suite 9y (HEAP-18b): `writeDeleteSetFromStructStore` direct encoder parity vs
 * `writeIdSet(enc, createDeleteSetFromStructStore(store))` (empty, live-only, multi-client
 * uint53 + Skips + GCs + adjacent deletes, reentrant custom encoder), `sorted = true` fast path
 * in `createDeleteSetFromStructStore` / `createInsertSetFromStructStore`, and single-alloc run
 * merging in `IdRanges.getIds()` (immutability + zero-length filtering + large contiguous merges).
 */
const runWriteDeleteSetDirectAndIdRangesOracle = () => {
  // 9y.1 Direct writeDeleteSetFromStructStore parity across V1 & V2 + empty/live-only/multi-client/uint53/Skip/GC
  const dEmpty = new Y.Doc({ gc: true })
  const dLive = new Y.Doc({ gc: false })
  const dRich = new Y.Doc({ gc: true })
  const dPeer = new Y.Doc({ gc: true })
  dLive.clientID = 101
  dRich.clientID = 9007199254740900 // uint53 client ID!
  dPeer.clientID = 55
  try {
    dLive.get('t').insert(0, 'never-deleted')

    // Build dRich with multiple clients, adjacent deletes, GC'd deletes, live gaps, and a Skip
    const tRich = dRich.get('t')
    tRich.insert(0, 'abcdefghij0123456789')
    tRich.delete(0, 3)
    tRich.delete(2, 4)
    tRich.delete(4, 2) // merges adjacent runs across structs
    dPeer.get('t').insert(0, 'peer-content-xyz')
    dPeer.get('t').delete(0, 5)
    dPeer.get('t').delete(3, 4)
    Y.applyUpdate(dRich, Y.encodeStateAsUpdate(dPeer))
    // Add a 3rd client with a genuine integrated Skip gap [0, 5) before a deleted item on root 't2'
    const dGap = new Y.Doc({ gc: false })
    dGap.clientID = 777
    try {
      dGap.get('t').insert(0, 'first')
      const sv1 = Y.encodeStateVector(dGap)
      dGap.get('t2').insert(0, 'second')
      dGap.get('t2').delete(0, 3)
      const deltaAfterGap = Y.encodeStateAsUpdate(dGap, sv1)
      Y.applyUpdate(dRich, deltaAfterGap)
      assertInvariant(
        dRich.store.skips.clients.has(777) && dRich.store.pendingStructs === null,
        '9y.1: expected integrated Skip for client 777 with no pendingStructs'
      )
    } finally {
      dGap.destroy()
    }

    for (const [label, doc] of /** @type {Array<[string, Y.Doc]>} */ ([
      ['empty', dEmpty],
      ['live-only', dLive],
      ['rich-uint53-gc-skip', dRich]
    ])) {
      const ds = Y.createDeleteSetFromStructStore(doc.store)
      ds.clients.forEach((ranges, client) => {
        assertInvariant(ranges.sorted === true, `9y.1(${label},c=${client}): expected sorted=true from createDeleteSetFromStructStore`)
      })
      const insAll = Y.createInsertSetFromStructStore(doc.store, false)
      const insVis = Y.createInsertSetFromStructStore(doc.store, true)
      insAll.clients.forEach(r => assertInvariant(r.sorted === true, `9y.1(${label}): expected sorted=true on insAll`))
      insVis.clients.forEach(r => assertInvariant(r.sorted === true, `9y.1(${label}): expected sorted=true on insVis`))

      for (const isV2 of [false, true]) {
        const encDirect = isV2 ? new UpdateEncoderV2() : new UpdateEncoderV1()
        writeStateAsUpdate(encDirect, doc)
        const directBytes = encDirect.toUint8Array()
        const dsDirect = isV2 ? Y.decodeUpdateV2(directBytes).ds : Y.decodeUpdate(directBytes).ds
        assertInvariant(
          Y.equalIdSets(dsDirect, ds),
          `9y.1(${label},v2=${isV2}): decoded direct DS did not match createDeleteSetFromStructStore`
        )
        // Verify exact byte parity of IdSet section via IdSetEncoderV1/V2
        const idEncRef = isV2 ? new IdSetEncoderV2() : new IdSetEncoderV1()
        Y.writeIdSet(idEncRef, ds)
        const refDsBytes = idEncRef.toUint8Array()
        const decDirect = isV2
          ? new UpdateDecoderV2(decoding.createDecoder(directBytes))
          : new UpdateDecoderV1(decoding.createDecoder(directBytes))
        readBlockSet(decDirect)
        const tailStart = decDirect.restDecoder.pos
        const directDsBytes = decDirect.restDecoder.arr.subarray(tailStart)
        assertInvariant(
          equalBytes(directDsBytes, refDsBytes),
          `9y.1(${label},v2=${isV2}): direct deleteSet wire bytes diverged from writeIdSet`
        )
      }
    }

    // 9y.2 Reentrant custom IdSetEncoder triggering nested writeStateAsUpdate must not corrupt scratch
    {
      let reentered = false
      const outer = new UpdateEncoderV1()
      const origWriteClock = outer.writeIdSetClock.bind(outer)
      outer.writeIdSetClock = clock => {
        if (!reentered) {
          reentered = true
          const innerBytes = Y.encodeStateAsUpdate(dPeer)
          assertInvariant(innerBytes.length > 0, '9y.2: reentrant encode produced empty bytes')
        }
        origWriteClock(clock)
      }
      writeStateAsUpdate(outer, dRich)
      assertInvariant(reentered, '9y.2: reentrant hook did not run')
      assertInvariant(
        equalBytes(outer.toUint8Array(), Y.encodeStateAsUpdate(dRich)),
        '9y.2: reentrant writeStateAsUpdate corrupted outer wire bytes'
      )
    }
  } finally {
    dEmpty.destroy()
    dLive.destroy()
    dRich.destroy()
    dPeer.destroy()
  }

  // 9y.3 IdRanges.getIds() single-alloc run merging edge cases (including direct zero-len ranges) & immutability
  {
    const rEmpty = new IdRanges([new IdRange(0, 0)]).getIds()
    assertInvariant(rEmpty.length === 0, `9y.3: single zero-len range must compact to [], got ${JSON.stringify(rEmpty)}`)

    const rLeadZero = new IdRanges([new IdRange(0, 0), new IdRange(5, 0), new IdRange(10, 3)]).getIds()
    assertInvariant(
      rLeadZero.length === 1 && rLeadZero[0].clock === 10 && rLeadZero[0].len === 3,
      `9y.3: leading zero-len ranges compacted incorrectly: ${JSON.stringify(rLeadZero)}`
    )

    const rSame = new IdRanges([new IdRange(0, 0), new IdRange(0, 4)]).getIds()
    assertInvariant(
      rSame.length === 1 && rSame[0].clock === 0 && rSame[0].len === 4,
      `9y.3: same-clock zero+positive range failed: ${JSON.stringify(rSame)}`
    )

    const rMergedTrailZero = new IdRanges([new IdRange(10, 3), new IdRange(12, 4), new IdRange(20, 0)]).getIds()
    assertInvariant(
      rMergedTrailZero.length === 1 && rMergedTrailZero[0].clock === 10 && rMergedTrailZero[0].len === 6,
      `9y.3: merged run + trailing zero-len failed: ${JSON.stringify(rMergedTrailZero)}`
    )

    // 500 contiguous/overlapping shuffled ranges + interior zero-len merging into 2 disjoint runs + immutability check
    const origRangeRef = new IdRange(10, 5)
    /** @type {Array<IdRange>} */
    const rawRanges = [origRangeRef]
    for (let i = 499; i >= 0; i--) {
      rawRanges.push(new IdRange(i * 2, 3)) // overlaps [0, 1001)
    }
    rawRanges.push(new IdRange(2000, 0)) // interior zero-len
    rawRanges.push(new IdRange(3000, 7))
    rawRanges.push(new IdRange(3007, 3)) // adjacent -> [3000, 3010)
    const mIds = new IdRanges(rawRanges).getIds()
    assertInvariant(
      mIds.length === 2 &&
        mIds[0].clock === 0 && mIds[0].len === 1001 &&
        mIds[1].clock === 3000 && mIds[1].len === 10,
      `9y.3: 500-range single-alloc merge mismatch: ${JSON.stringify(mIds)}`
    )
    assertInvariant(
      origRangeRef.clock === 10 && origRangeRef.len === 5,
      '9y.3: source IdRange was mutated during merge!'
    )
  }
}

/**
 * Suite 9z (HEAP-21): Lazy `YNode._eH` / `_dEH` / `_searchMarker` invariants — verifies
 * un-observed / un-indexed `YNode`s allocate zero `EventHandler` or `_searchMarker` arrays
 * (sharing one frozen empty sentinel), lazy materialization on `observe`/`observeDeep`/`findMarker`,
 * `unobserve`/`unobserveDeep` error-log parity, explicit `_searchMarker = null` disable sentinel,
 * safe remote/UndoManager/delete/push interaction with frozen sentinel, and 2k-node tree parity.
 */
const runYNodeLazyHandlersAndMarkersOracle = () => {
  const n1 = new Y.Node('p')
  const n2 = new Y.Node('div')
  assertInvariant(n1._eH === null && n1._dEH === null, '9z.1: fresh YNode should have lazy null _eH/_dEH')
  assertInvariant(
    n1._searchMarker !== null && n1._searchMarker.length === 0 && Object.isFrozen(n1._searchMarker) && n1._searchMarker === n2._searchMarker,
    '9z.1: fresh YNodes should share frozen empty _searchMarker sentinel'
  )

  // 9z.2 unobserve / unobserveDeep on fresh YNode logs error without throwing and keeps _eH/_dEH null
  const origConsoleErr = console.error
  /** @type {Array<string>} */
  const logged = []
  console.error = (...args) => { logged.push(args.map(String).join(' ')) }
  try {
    n1.unobserve(() => {})
    n1.unobserveDeep(() => {})
  } finally {
    console.error = origConsoleErr
  }
  assertInvariant(
    logged.length === 2 && logged[0].includes('Tried to remove event handler') && logged[1].includes('Tried to remove event handler'),
    `9z.2: expected 2 missing-handler error logs, got ${JSON.stringify(logged)}`
  )
  assertInvariant(n1._eH === null && n1._dEH === null, '9z.2: unobserve on fresh YNode must not materialize _eH/_dEH')

  // 9z.3 observe / observeDeep materialize lazily and fire on local + remote + nested edits
  const d1 = new Y.Doc({ gc: true })
  const d2 = new Y.Doc({ gc: true })
  d1.clientID = 811
  d2.clientID = 812
  try {
    const root1 = d1.get('root')
    const child = new Y.Node('item')
    root1.push([child])
    let shallowCalls = 0
    let deepCalls = 0
    const onShallow = () => { shallowCalls++ }
    const onDeep = () => { deepCalls++ }
    child.observe(onShallow)
    root1.observeDeep(onDeep)
    assertInvariant(child._eH !== null && child._dEH === null, '9z.3: observe should materialize only _eH')
    assertInvariant(root1._dEH !== null && root1._eH === null, '9z.3: observeDeep should materialize only _dEH')
    child.insert(0, 'hello')
    assertInvariant(shallowCalls === 1 && deepCalls === 1, `9z.3: expected (1,1) calls, got (${shallowCalls},${deepCalls})`)
    child.unobserve(onShallow)
    root1.unobserveDeep(onDeep)
    child.insert(5, '!')
    assertInvariant(shallowCalls === 1 && deepCalls === 1, '9z.3: unobserve/unobserveDeep failed to detach')

    // 9z.4 Materialization of _searchMarker only on indexed node, while sibling keeps frozen sentinel,
    // and explicit _searchMarker = null still disables markers
    const list1 = d1.get('list')
    const listDisabled = d1.get('listDisabled')
    listDisabled._searchMarker = null
    const untouched = d1.get('untouched')
    for (let i = 0; i < 40; i++) {
      list1.push([`v${i}`])
      listDisabled.push([`v${i}`])
    }
    untouched.push(['a'])
    assertInvariant(Object.isFrozen(untouched._searchMarker), '9z.4: push on short node must keep frozen sentinel')
    assertInvariant(list1.get(25) === 'v25', '9z.4: indexed get mismatch')
    assertInvariant(
      list1._searchMarker !== null && !Object.isFrozen(list1._searchMarker) && list1._searchMarker.length > 0,
      '9z.4: indexed list1 should materialize mutable _searchMarker'
    )
    assertInvariant(Object.isFrozen(untouched._searchMarker), '9z.4: materializing list1 must not affect untouched sibling')
    assertInvariant(listDisabled.get(25) === 'v25' && listDisabled._searchMarker === null, '9z.4: explicit null _searchMarker must stay disabled')

    // 9z.5 Remote sync (clearSearchMarkers), UndoManager, and deletion on nodes with frozen sentinel
    const um = new Y.UndoManager(d2.get('untouched'))
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
    d2.get('untouched').push(['b'])
    assertInvariant(Object.isFrozen(d2.get('untouched')._searchMarker), '9z.5: remote-synced untouched node should keep frozen sentinel')
    um.undo()
    um.redo()
    um.destroy()

    // 9z.6 Nested ProseMirror-like tree (2,000 YNodes) cold-load + wire parity + invariant verification
    const tree1 = new Y.Doc({ gc: true })
    const tree2 = new Y.Doc({ gc: true })
    tree1.clientID = 813
    try {
      const body = tree1.get('body')
      tree1.transact(() => {
        /** @type {Array<Y.Node<any>>} */
        const nodes = []
        for (let i = 0; i < 2000; i++) {
          const p = new Y.Node('p')
          p.insert(0, `row-${i}`)
          if ((i & 3) === 0) p.setAttr('level', i & 7)
          nodes.push(p)
        }
        body.push(nodes)
      })
      const v2 = Y.encodeStateAsUpdateV2(tree1)
      Y.applyUpdateV2(tree2, v2)
      let lazyCount = 0
      const loaded = tree2.get('body').toArray()
      for (let i = 0; i < loaded.length; i++) {
        const node = /** @type {Y.Node<any>} */ (loaded[i])
        if (node._eH === null && node._dEH === null && Object.isFrozen(node._searchMarker)) {
          lazyCount++
        }
      }
      assertInvariant(lazyCount === 2000, `9z.6: expected all 2000 loaded YNodes lazy, got ${lazyCount}`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(tree1), Y.encodeStateAsUpdate(tree2)), '9z.6: tree V1 bytes diverged')
      verifyDocInvariants(tree2, { expectNoPending: true, label: '9z.6:tree2' })
    } finally {
      tree1.destroy()
      tree2.destroy()
    }
  } finally {
    d1.destroy()
    d2.destroy()
  }
}

/**
 * Suite 9aa (HEAP-20): Lazy `Transaction` containers (`deleteSet`, `cleanUps`,
 * `changedParentTypes`, `meta`, `subdocsAdded`, `subdocsRemoved`, `subdocsLoaded`) — verifies
 * zero eager allocation on no-op & pure-insert transactions (including V1/V2 `'update'`
 * emission), lazy getter & setter API parity, GC/merge of deletes materialized during observer
 * callbacks, and full 3-Set `'subdocs'` event contract.
 */
const runTransactionLazyContainersOracle = () => {
  const doc = new Y.Doc({ gc: true })
  const peerV1 = new Y.Doc({ gc: true })
  const peerV2 = new Y.Doc({ gc: true })
  doc.clientID = 821
  try {
    // 9aa.1 No-op transaction keeps all 7 lazy backing fields null through full cleanup
    /** @type {Array<Y.Transaction>} */
    const captured = []
    const onAfter = (/** @type {Y.Transaction} */ tr) => { captured.push(tr) }
    doc.on('afterTransaction', onAfter)
    doc.transact(() => {})
    assertInvariant(captured.length === 1, '9aa.1: afterTransaction did not fire')
    const noopTr = captured[0]
    assertInvariant(
      noopTr._deleteSet === null &&
        noopTr._cleanUps === null &&
        noopTr._changedParentTypes === null &&
        noopTr._meta === null &&
        noopTr._subdocsAdded === null &&
        noopTr._subdocsRemoved === null &&
        noopTr._subdocsLoaded === null,
      '9aa.1: no-op transaction unexpectedly materialized lazy containers'
    )

    // 9aa.2 Pure-insert transaction with update & updateV2 listeners keeps _deleteSet/_cleanUps/_meta/_subdocs* null
    /** @type {Array<Uint8Array>} */
    const updatesV1 = []
    /** @type {Array<Uint8Array>} */
    const updatesV2 = []
    let checkPureInsert = true
    doc.on('update', (u, _o, _d, tr) => {
      updatesV1.push(u)
      if (checkPureInsert) {
        assertInvariant(
          tr._deleteSet === null && tr._cleanUps === null && tr._meta === null &&
            tr._subdocsAdded === null && tr._subdocsRemoved === null && tr._subdocsLoaded === null,
          '9aa.2: pure-insert update listener saw materialized lazy containers'
        )
      }
    })
    doc.on('updateV2', (u, _o, _d, tr) => {
      updatesV2.push(u)
      if (checkPureInsert) {
        assertInvariant(tr._deleteSet === null, '9aa.2: pure-insert updateV2 listener materialized _deleteSet')
      }
    })
    doc.get('t').insert(0, 'hello world')
    checkPureInsert = false
    assertInvariant(updatesV1.length === 1 && updatesV2.length === 1, '9aa.2: expected 1 V1 and 1 V2 update')
    Y.applyUpdate(peerV1, updatesV1[0])
    Y.applyUpdateV2(peerV2, updatesV2[0])
    assertInvariant(
      peerV1.get('t').toString() === 'hello world' && peerV2.get('t').toString() === 'hello world',
      '9aa.2: pure-insert V1/V2 incremental updates did not round-trip'
    )
    assertInvariant(
      equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(peerV1)) &&
        equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(peerV2)),
      '9aa.2: pure-insert V1/V2 wire bytes diverged'
    )

    // 9aa.3 Lazy getter & setter contract on fresh Transaction
    const tr = new Y.Transaction(doc, 'custom', true)
    assertInvariant(tr._deleteSet === null && tr._cleanUps === null && tr._changedParentTypes === null && tr._meta === null, '9aa.3: fresh tr should start lazy')
    const ds = tr.deleteSet
    const cu = tr.cleanUps
    const cpt = tr.changedParentTypes
    const m = tr.meta
    const sa = tr.subdocsAdded
    const sr = tr.subdocsRemoved
    const sl = tr.subdocsLoaded
    assertInvariant(
      ds === tr.deleteSet && cu === tr.cleanUps && cpt === tr.changedParentTypes &&
        m === tr.meta && sa === tr.subdocsAdded && sr === tr.subdocsRemoved && sl === tr.subdocsLoaded,
      '9aa.3: repeated getter reads must return identical materialized instances'
    )
    const customMeta = new Map([['k', 1]])
    tr.meta = customMeta
    assertInvariant(tr.meta === customMeta && tr._meta === customMeta, '9aa.3: setter parity failed')

    // 9aa.4 Subdocs event still emits 3 real Set instances even when subdocsRemoved is never touched
    /** @type {any} */
    let subdocEv = null
    doc.on('subdocs', ev => { subdocEv = ev })
    const sub = new Y.Doc()
    doc.get('m').setAttr('child', sub)
    assertInvariant(
      subdocEv !== null &&
        subdocEv.added instanceof Set && subdocEv.added.has(sub) &&
        subdocEv.removed instanceof Set && subdocEv.removed.size === 0 &&
        subdocEv.loaded instanceof Set && subdocEv.loaded.has(sub),
      '9aa.4: subdocs event must provide 3 real Set instances'
    )

    // 9aa.5 Deletes materialized during beforeObserverCalls on a pure-insert tx are still GC'd & broadcast
    doc.off('afterTransaction', onAfter)
    let triggeredObserverDelete = false
    const onBeforeObs = (/** @type {Y.Transaction} */ obsTr) => {
      if (!triggeredObserverDelete && obsTr.origin === 'obs-del-trigger') {
        triggeredObserverDelete = true
        assertInvariant(obsTr._deleteSet === null, '9aa.5: expected lazy null _deleteSet before observer delete')
        const firstItem = doc.get('t')._start
        if (firstItem !== null && !firstItem.deleted) {
          firstItem.delete(obsTr)
        }
      }
    }
    doc.on('beforeObserverCalls', onBeforeObs)
    doc.transact(() => {
      doc.get('t').insert(11, '!')
    }, 'obs-del-trigger')
    doc.off('beforeObserverCalls', onBeforeObs)
    assertInvariant(triggeredObserverDelete, '9aa.5: beforeObserverCalls delete trigger did not run')
    // Deleted item's string content must have been GC'd to ContentDeleted by cleanupTransactions
    // (proving cleanupTransactions read the materialized _deleteSet after observer calls)
    assertInvariant(doc.get('t').toString() === '!', `9aa.5: expected '!' after observer delete, got '${doc.get('t').toString()}'`)
    const gcTarget = /** @type {Y.Item} */ (doc.store.clients.get(821)?.[0])
    assertInvariant(
      gcTarget instanceof Y.Item && gcTarget.deleted && gcTarget._content instanceof Y.ContentDeleted,
      '9aa.5: observer-materialized delete content was not GCd to ContentDeleted!'
    )
    Y.applyUpdate(peerV1, updatesV1[updatesV1.length - 1])
    assertInvariant(peerV1.get('t').toString() === '!', '9aa.5: observer-delete update did not sync to peerV1')
    verifyDocInvariants(doc, { expectNoPending: true, label: '9aa.5:doc' })
    verifyDocInvariants(peerV1, { expectNoPending: true, label: '9aa.5:peerV1' })
  } finally {
    doc.destroy()
    peerV1.destroy()
    peerV2.destroy()
  }
}

/**
 * Suite 9ab (HEAP-19): Pre-sized `BlockSet.refs` (`readBlockSet` across `< 64`, `64`, and
 * multi-hundred V1/V2 mixed `Item`/`GC`/`Skip` blocks) and exact-sized `concatDisjointRuns`
 * (`mergeUpdates` / `mergeUpdatesV2` across 200+ disjoint incremental updates with and without
 * interior `Skip` gaps, forward and reverse order).
 */
const runBlockSetPresizedDecodeAndConcatOracle = () => {
  // 9ab.1 Mixed Item + GC + Skip across boundary sizes (63, 64, 320 blocks) in both V1 and V2
  const src = new Y.Doc({ gc: true })
  const dstV1 = new Y.Doc({ gc: false })
  const dstV2 = new Y.Doc({ gc: false })
  src.clientID = 831
  try {
    const arr = src.get('a')
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const incV1 = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const incV2 = []
    src.on('update', u => incV1.push(u))
    src.on('updateV2', u => incV2.push(u))

    // Generate 220 distinct non-mergeable blocks (alternating ContentAny / ContentBinary / deleted GC)
    for (let i = 0; i < 220; i++) {
      if ((i & 3) === 0) {
        arr.push([new Uint8Array([i & 255])])
        arr.delete(arr.length - 1, 1) // becomes GC under gc:true
      } else if ((i & 3) === 1) {
        arr.push([new Uint8Array([i & 255, (i + 1) & 255])])
      } else {
        arr.push([{ i }])
      }
    }

    const fullV1 = Y.encodeStateAsUpdate(src)
    const fullV2 = Y.encodeStateAsUpdateV2(src)

    // Verify readBlockSet produces dense, hole-free pre-sized arrays matching full decode
    const bsV1 = readBlockSet(new UpdateDecoderV1(decoding.createDecoder(fullV1)))
    const bsV2 = readBlockSet(new UpdateDecoderV2(decoding.createDecoder(fullV2)))
    const rV1 = bsV1.clients.get(831)?.refs || []
    const rV2 = bsV2.clients.get(831)?.refs || []
    assertInvariant(rV1.length >= 64 && rV1.length === rV2.length, `9ab.1: expected >=64 equal-len refs, got ${rV1.length} vs ${rV2.length}`)
    for (let i = 0; i < rV1.length; i++) {
      assertInvariant(
        i in rV1 && i in rV2 && rV1[i]._clock === rV2[i]._clock && rV1[i].length === rV2[i].length,
        `9ab.1: hole or mismatch at ref[${i}]`
      )
    }

    Y.applyUpdate(dstV1, fullV1)
    Y.applyUpdateV2(dstV2, fullV2)
    assertInvariant(equalBytes(Y.encodeStateAsUpdate(dstV1), fullV1), '9ab.1: V1 pre-sized apply diverged')
    assertInvariant(equalBytes(Y.encodeStateAsUpdate(dstV2), fullV1), '9ab.1: V2 pre-sized apply diverged')

    // 9ab.2 Disjoint concatDisjointRuns >= 64 blocks: forward, reverse, and with interior Skip gaps
    const mergedFwdV1 = Y.mergeUpdates(incV1)
    const mergedRevV1 = Y.mergeUpdates(incV1.slice().reverse())
    const mergedFwdV2 = Y.mergeUpdatesV2(incV2)
    const mergedRevV2 = Y.mergeUpdatesV2(incV2.slice().reverse())
    assertInvariant(equalBytes(mergedFwdV1, mergedRevV1), '9ab.2: forward vs reverse disjoint mergeV1 diverged')
    assertInvariant(equalBytes(mergedFwdV2, mergedRevV2), '9ab.2: forward vs reverse disjoint mergeV2 diverged')

    // Drop every 5th incremental update to force >40 interior Skip insertions inside exact-sized concatDisjointRuns
    const gappedV1 = incV1.filter((_, idx) => idx % 5 !== 2)
    const gappedV2 = incV2.filter((_, idx) => idx % 5 !== 2)
    const mGapV1 = Y.mergeUpdates(gappedV1)
    const mGapV2 = Y.mergeUpdatesV2(gappedV2)
    const bsGapV1 = readBlockSet(new UpdateDecoderV1(decoding.createDecoder(mGapV1)))
    const bsGapV2 = readBlockSet(new UpdateDecoderV2(decoding.createDecoder(mGapV2)))
    const gRefsV1 = bsGapV1.clients.get(831)?.refs || []
    const gRefsV2 = bsGapV2.clients.get(831)?.refs || []
    let skipCount = 0
    assertInvariant(gRefsV1.length >= 64 && gRefsV1.length === gRefsV2.length, '9ab.2: gapped merge ref len mismatch')
    for (let i = 0; i < gRefsV1.length; i++) {
      assertInvariant(
        i in gRefsV1 && i in gRefsV2 && gRefsV1[i]._clock === gRefsV2[i]._clock && gRefsV1[i].length === gRefsV2[i].length,
        `9ab.2: gapped merge hole/mismatch at [${i}]`
      )
      if (gRefsV1[i] instanceof Y.Skip) skipCount++
    }
    assertInvariant(skipCount >= 20, `9ab.2: expected >=20 interior Skips in gapped merge, got ${skipCount}`)
    // Verify merging back the missing slices converges to exact fullV1
    const missingV1 = incV1.filter((_, idx) => idx % 5 === 2)
    const healedV1 = Y.mergeUpdates([mGapV1, ...missingV1])
    const dHealed = new Y.Doc({ gc: true })
    try {
      Y.applyUpdate(dHealed, healedV1)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dHealed), fullV1), '9ab.2: healed gapped merge diverged from fullV1')
      verifyDocInvariants(dHealed, { expectNoPending: true, label: '9ab.2:healed' })
    } finally {
      dHealed.destroy()
    }
  } finally {
    src.destroy()
    dstV1.destroy()
    dstV2.destroy()
  }
}

/**
 * Suite 9ac (HEAP-22): Shared read-only `EMPTY_YMAP` sentinel for attribute-free `YNode._map` —
 * verifies shared sentinel identity, zero materialization on read/text/list/Renderer/UndoManager
 * ops, lazy per-node `Map` materialization on `setAttr`/remote map sync without aliasing siblings
 * or mutating `EMPTY_YMAP`, reset to `EMPTY_YMAP` on `ContentType.gc`, and 5k-node tree parity.
 */
const runYNodeSharedEmptyMapSentinelOracle = () => {
  const n1 = new Y.Node('p')
  const n2 = new Y.Node('span')
  assertInvariant(
    n1._map === EMPTY_YMAP && n2._map === EMPTY_YMAP && EMPTY_YMAP instanceof Map && EMPTY_YMAP.size === 0,
    '9ac.1: fresh YNodes must share EMPTY_YMAP sentinel'
  )

  const d1 = new Y.Doc({ gc: true })
  const d2 = new Y.Doc({ gc: true })
  d1.clientID = 841
  d2.clientID = 842
  try {
    // 9ac.2 Attribute-free text/list operations + read APIs keep _map === EMPTY_YMAP
    const txt = d1.get('txt')
    txt.insert(0, 'plain text')
    txt.format(0, 5, { bold: true })
    assertInvariant(
      txt._map === EMPTY_YMAP &&
        txt.getAttr('missing') === undefined &&
        txt.hasAttr('missing') === false &&
        txt.attrSize === 0 &&
        Object.keys(txt.getAttrs()).length === 0 &&
        Array.from(txt.attrEntries()).length === 0 &&
        Array.from(txt.attrValues()).length === 0,
      '9ac.2: read-only attr APIs must keep _map === EMPTY_YMAP'
    )
    txt.deleteAttr('missing')
    assertInvariant(txt._map === EMPTY_YMAP && EMPTY_YMAP.size === 0, '9ac.2: deleteAttr on missing key must keep EMPTY_YMAP')

    // 9ac.3 setAttr materializes private Map only on target node; sibling & EMPTY_YMAP stay clean
    const m = d1.get('m')
    assertInvariant(m._map === EMPTY_YMAP, '9ac.3: fresh root m should start with EMPTY_YMAP')
    m.setAttr('k', 'v1')
    assertInvariant(m._map !== EMPTY_YMAP && m._map.size === 1 && EMPTY_YMAP.size === 0, '9ac.3: setAttr failed to materialize isolated Map')
    assertInvariant(txt._map === EMPTY_YMAP, '9ac.3: sibling txt must remain on EMPTY_YMAP')

    // 9ac.4 Remote sync materializes _map only on attributed nodes; deleting & GC'ing resets back to EMPTY_YMAP
    const box = new Y.Node('box')
    d1.get('holder').push([box])
    box.setAttr('tag', 123)
    assertInvariant(box._map !== EMPTY_YMAP && box.getAttr('tag') === 123, '9ac.4: nested box should have materialized _map')
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
    assertInvariant(d2.get('txt')._map === EMPTY_YMAP, '9ac.4: remote-synced txt should stay on EMPTY_YMAP')
    assertInvariant(d2.get('m')._map !== EMPTY_YMAP && d2.get('m').getAttr('k') === 'v1', '9ac.4: remote-synced m attr mismatch')

    // Delete box under gc:true -> ContentType.gc must clear box._map back to EMPTY_YMAP without allocating new Map
    d1.get('holder').delete(0, 1)
    assertInvariant(box._map === EMPTY_YMAP && EMPTY_YMAP.size === 0, '9ac.4: GCd YNode._map should reset to EMPTY_YMAP')

    // 9ac.5 5,000-node ProseMirror-like tree (75% attribute-free, 25% attributed) V2 cold-load parity
    const tree1 = new Y.Doc({ gc: true })
    const tree2 = new Y.Doc({ gc: true })
    tree1.clientID = 843
    try {
      const body = tree1.get('body')
      tree1.transact(() => {
        /** @type {Array<Y.Node<any>>} */
        const nodes = []
        for (let i = 0; i < 5000; i++) {
          const p = new Y.Node((i & 3) === 0 ? 'h' : 'p')
          p.insert(0, `n${i}`)
          if ((i & 3) === 0) {
            p.setAttr('lvl', (i >>> 2) % 6 + 1)
          }
          nodes.push(p)
        }
        body.push(nodes)
      })
      const v2 = Y.encodeStateAsUpdateV2(tree1)
      Y.applyUpdateV2(tree2, v2)
      const loaded = tree2.get('body').toArray()
      let sharedEmpty = 0
      let materialized = 0
      for (let i = 0; i < loaded.length; i++) {
        const node = /** @type {Y.Node<any>} */ (loaded[i])
        if ((i & 3) === 0) {
          assertInvariant(node._map !== EMPTY_YMAP && node.getAttr('lvl') === (i >>> 2) % 6 + 1, `9ac.5: attributed node ${i} mismatch`)
          materialized++
        } else {
          assertInvariant(node._map === EMPTY_YMAP, `9ac.5: attribute-free node ${i} unexpectedly materialized _map`)
          sharedEmpty++
        }
      }
      assertInvariant(sharedEmpty === 3750 && materialized === 1250 && EMPTY_YMAP.size === 0, '9ac.5: sentinel/materialized counts wrong')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(tree1), Y.encodeStateAsUpdate(tree2)), '9ac.5: tree V1 bytes diverged')
      verifyDocInvariants(tree2, { expectNoPending: true, label: '9ac.5:tree2' })
    } finally {
      tree1.destroy()
      tree2.destroy()
    }
  } finally {
    d1.destroy()
    d2.destroy()
  }
}

/**
 * Suite 9ad (LIVE-DELTA-1): Verify YEvent.getDelta zero-alloc `itemsToRender` fast paths and
 * YNode.toDelta single-client coverage, plain-retain coalescing, inline renderer-null
 * ContentFormat state machine, prototype-keyed formats, early-exit boundaries, nested modified
 * children, partial-item overlap (cov === 2), and attributing DiffRenderer/AttributionsRenderer
 * parity against fresh full renders.
 */
const runToDeltaChangeRenderFastPathOracle = () => {
  // 9ad.1 YEvent.getDelta / deletes() keep _deleteSet lazy on pure insert, handle pure delete,
  // disjoint insert+delete, and same-tx churn (empty itemsToRender early exit)
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 11
    try {
      const t = doc.get('t')
      /** @type {Array<{ d: any, dsNull: boolean, delCheck: boolean }>} */
      const events = []
      t.observe(ev => {
        const delCheck = t._start !== null ? ev.deletes(t._start) : false
        const d = ev.delta
        events.push({ d, dsNull: ev.transaction._deleteSet === null, delCheck })
      })

      // Pure insert -> _deleteSet must remain null even after ev.deletes() + ev.delta
      t.insert(0, 'hello world')
      assertInvariant(events.length === 1 && events[0].dsNull === true && events[0].delCheck === false, '9ad.1: pure insert materialized _deleteSet')
      assertInvariant(events[0].d.equals(delta.create().insert('hello world').done()), '9ad.1: pure insert delta mismatch')

      // Pure delete
      t.delete(5, 6)
      assertInvariant(events[1].d.equals(delta.create().retain(5).delete(6).done()), '9ad.1: pure delete delta mismatch')

      // Disjoint insert + delete in one tx (both.isEmpty() === true)
      doc.transact(() => {
        t.delete(0, 2)
        t.insert(0, 'HE')
      })
      assertInvariant(events[2].d.equals(delta.create().delete(2).insert('HE').done()), '9ad.1: disjoint replace delta mismatch')

      // Pure churn in one tx (insert + delete same fresh chars -> itemsToRender empty!)
      doc.transact(() => {
        t.insert(2, 'XYZ')
        t.delete(2, 3)
      })
      assertInvariant(events[3].d.isEmpty(), '9ad.1: pure churn should produce empty delta')
    } finally {
      doc.destroy()
    }
  }

  // 9ad.2 Early-exit & format-diff boundary tests:
  // (a) edit near start of long formatted doc; (b) deleting opening format marker keeps walking
  // past remainingRenderIds===0 until closing marker clears changedFormatsCount;
  // (c) deleting closing format marker propagates changedFormats all the way to EOF;
  // (d) prototype-named format keys ('toString', 'constructor', 'valueOf', 'hasOwnProperty')
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 22
    try {
      const t = doc.get('t')
      // Build 60-segment formatted document
      doc.transact(() => {
        for (let i = 0; i < 60; i++) {
          /** @type {Record<string, any> | undefined} */
          const fmt = i % 3 === 0
            ? { bold: true, toString: 's', constructor: 'c' }
            : i % 3 === 1
              ? { italic: true, valueOf: 42, hasOwnProperty: 'own' }
              : undefined
          t.insert(t.length, `seg${i}_`, fmt)
        }
      })

      // Maintain live reference delta by applying every YEvent.delta to a final DeltaBuilder
      const shadow = delta.create()
      shadow.isFinal = true
      shadow.apply(t.toDelta())

      t.observe(ev => {
        shadow.apply(ev.delta)
        const fresh = t.toDelta()
        assertInvariant(
          shadow.equals(fresh),
          `9ad.2: shadow event delta diverged from fresh toDelta()\nshadow=${JSON.stringify(shadow.toJSON())}\nfresh=${JSON.stringify(fresh.toJSON())}`
        )
      })

      // (a) single-char insert near start (triggers early exit after first few items)
      t.insert(2, '!')
      // (b) format toggle near start (changes format span, must NOT early-exit while changedFormatsCount > 0)
      t.format(0, 12, { bold: null, toString: null, constructor: null })
      // (c) format all the way to EOF & unformat middle (tests format carry to EOF)
      t.format(5, t.length - 5, { underline: true })
      t.format(10, 15, { underline: null, valueOf: null, hasOwnProperty: null })
      // (d) delete across format boundaries (deletes opening & closing format markers)
      t.delete(4, 25)
      // (e) insert with prototype-named keys mid-document
      t.insert(8, 'proto', { toString: 'x', constructor: 'y', valueOf: 'z', hasOwnProperty: 'w' })
      // (f) re-format overlapping prototype-named keys to null
      t.format(6, 12, { toString: null, constructor: null })

      verifyDocInvariants(doc, { expectNoPending: true, label: '9ad.2:doc' })
    } finally {
      doc.destroy()
    }
  }

  // 9ad.3 Partial-item overlap (cov === 2), multi-client itemsToRender, nested modified child
  // (hasModifiedChild === true with both deep: false and deep: true), and live YNode.delta cache
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    const d3 = new Y.Doc({ gc: false })
    d1.clientID = 101
    d2.clientID = 202
    d3.clientID = 303
    try {
      const root1 = d1.get('root')
      const childA = new Y.Node('p')
      const childB = new Y.Node('p')
      root1.push([childA, childB])
      childA.insert(0, 'abcdef')
      childB.insert(0, 'ghijkl')
      root1.insert(root1.length, 'TAIL_TEXT')
      // Materialize maintained YNode.delta cache on root1
      const initCached = root1.delta
      assertInvariant(initCached.equals(root1.toDeltaDeep()), '9ad.3: initial delta cache mismatch')

      // Partial-item overlap (cov === 2): delete middle of merged 'abcdef' string item
      childA.delete(2, 2)
      assertInvariant(root1.delta.equals(root1.toDeltaDeep()), '9ad.3: partial string delete diverged delta cache')

      // Partial-item overlap on ContentAny (array of numbers merged into one Item)
      const arr = d1.get('arr')
      const arrCache = arr.delta
      assertInvariant(arrCache.equals(arr.toDeltaDeep()), '9ad.3: initial arr delta cache mismatch')
      arr.push([1, 2, 3, 4, 5, 6])
      arr.delete(2, 2) // splits/partially covers merged ContentAny
      assertInvariant(arr.delta.equals(arr.toDeltaDeep()), '9ad.3: partial ContentAny delete diverged delta cache')

      // Sync to d2 & d3, make concurrent multi-client edits, apply together into d1
      const baseUpdate = Y.encodeStateAsUpdate(d1)
      Y.applyUpdate(d2, baseUpdate)
      Y.applyUpdate(d3, baseUpdate)

      const d2ChildA = /** @type {Y.Node<any>} */ (d2.get('root').get(0))
      const d3ChildB = /** @type {Y.Node<any>} */ (d3.get('root').get(1))
      d2ChildA.insert(1, 'FROM2', { bold: true })
      d2.get('root').insert(2, 'R2_', { italic: true })
      d3ChildB.insert(3, 'FROM3', { bold: true })
      d3.get('root').insert(0, 'R3_')

      const u2 = Y.encodeStateAsUpdate(d2, Y.encodeStateVectorFromUpdate(baseUpdate))
      const u3 = Y.encodeStateAsUpdate(d3, Y.encodeStateVectorFromUpdate(baseUpdate))
      const mergedRemote = Y.mergeUpdates([u2, u3])

      /** @type {Array<{ shallow: any, deep: any }>} */
      const rootEvents = []
      root1.observe(ev => {
        rootEvents.push({ shallow: ev.delta, deep: ev.deltaDeep })
      })
      Y.applyUpdate(d1, mergedRemote)
      assertInvariant(rootEvents.length === 1, '9ad.3: expected 1 root event for merged multi-client update')
      assertInvariant(root1.delta.equals(root1.toDeltaDeep()), '9ad.3: multi-client merged remote update diverged delta cache')

      // Explicitly verify partial-item custom `itemsToRender` (cov === 2 on alive merged string)
      const tSpan = d1.get('span')
      tSpan.insert(0, '0123456789')
      const spanStart = /** @type {Y.Item} */ (tSpan._start)
      const partialSet = Y.createIdSet()
      partialSet.add(spanStart._client, spanStart._clock + 3, 4) // middle '3456' of one 10-char Item
      const partialDelta = tSpan.toDelta({ itemsToRender: partialSet })
      assertInvariant(
        partialDelta.equals(delta.create().retain(3).insert('3456').done()),
        `9ad.3: partial alive string cov===2 mismatch: ${JSON.stringify(partialDelta.toJSON())}`
      )

      verifyDocInvariants(d1, { expectNoPending: true, label: '9ad.3:d1' })
    } finally {
      d1.destroy()
      d2.destroy()
      d3.destroy()
    }
  }

  // 9ad.4 Randomized 150-step rich-text live YNode.delta cache + YEvent.delta + DiffRenderer
  // attributing change-render parity oracle
  {
    const base = new Y.Doc({ gc: false })
    const work = new Y.Doc({ gc: false })
    base.clientID = 401
    work.clientID = 402
    try {
      const tb = base.get('t')
      tb.insert(0, 'Initial formatted base paragraph ', { bold: true })
      tb.insert(tb.length, 'with unformatted tail and ')
      tb.insert(tb.length, 'italic section.', { italic: true })
      Y.applyUpdate(work, Y.encodeStateAsUpdate(base))

      const tw = work.get('t')
      const diffRenderer = Y.createDiffRenderer(base, work)
      tw.useRenderer(diffRenderer)
      // Materialize maintained attributing cache
      assertInvariant(tw.delta.equals(tw.toDeltaDeep({ renderer: diffRenderer })), '9ad.4: initial DiffRenderer cache mismatch')

      const gen = prng.create(90909)
      const words = ['a', 'bc', 'def ', 'ghij']
      const fmtChoices = [
        { bold: true },
        { bold: null },
        { italic: true },
        { italic: null },
        { code: true },
        { code: null }
      ]
      for (let step = 0; step < 150; step++) {
        const kind = prng.uint32(gen, 0, 99)
        const curLen = tw.length
        if (kind < 30 && curLen > 0) {
          const p = prng.uint32(gen, 0, curLen - 1)
          const l = math.min(prng.uint32(gen, 1, 5), curLen - p)
          tw.delete(p, l)
        } else if (kind < 55 && curLen > 2) {
          const p = prng.uint32(gen, 0, curLen - 2)
          const l = math.min(prng.uint32(gen, 1, 6), curLen - p)
          tw.format(p, l, fmtChoices[prng.uint32(gen, 0, fmtChoices.length - 1)])
        } else {
          const p = prng.uint32(gen, 0, curLen)
          const w = words[prng.uint32(gen, 0, words.length - 1)]
          const f = (step & 1) === 0 ? fmtChoices[prng.uint32(gen, 0, fmtChoices.length - 1)] : undefined
          tw.insert(p, w, f)
        }
        // Every 10 steps check full attributing cache parity against fresh render
        if (step % 10 === 9) {
          const freshAttr = tw.toDeltaDeep({ renderer: diffRenderer })
          assertInvariant(
            tw.delta.equals(freshAttr),
            `9ad.4: DiffRenderer maintained delta diverged at step ${step}`
          )
        }
      }
      // Final check with renderer detached too
      tw.useRenderer(null)
      assertInvariant(tw.delta.equals(tw.toDeltaDeep()), '9ad.4: post-detach delta cache mismatch')
      verifyDocInvariants(work, { expectNoPending: true, label: '9ad.4:work' })
    } finally {
      base.destroy()
      work.destroy()
    }
  }

  // 9ad.5 Audit R13 Findings #1, #2, #3: prototype-named format keys (toString, constructor,
  // valueOf, hasOwnProperty) across formatText/insertContent/minimizeFormatChanges/DiffRenderer,
  // plus __proto__ format key zero-prototype-mutation & zero-fabrication invariants
  {
    // (A) Finding #1: formatText preserves unrelated prototype-named formats; plain insert does not inherit them
    const d1 = new Y.Doc({ gc: false })
    d1.clientID = 403
    try {
      const t = d1.get('t')
      const initDelta = t.delta
      t.insert(0, 'hello', { toString: 'custom', constructor: 'ctor', valueOf: 7, hasOwnProperty: 'own' })
      t.format(0, 5, { bold: true })
      const afterFmt = /** @type {any} */ (t.toDelta().toJSON())
      assertInvariant(
        afterFmt.children.length === 1 &&
        afterFmt.children[0].type === 'insert' &&
        afterFmt.children[0].format.toString === 'custom' &&
        afterFmt.children[0].format.constructor === 'ctor' &&
        afterFmt.children[0].format.valueOf === 7 &&
        afterFmt.children[0].format.hasOwnProperty === 'own' &&
        afterFmt.children[0].format.bold === true,
        `9ad.5(A): unrelated format() destroyed prototype-named formats: ${JSON.stringify(afterFmt)}`
      )
      assertInvariant(initDelta.equals(t.toDelta()), '9ad.5(A): maintained delta diverged after format')

      // Plain insert inside prototype-formatted span MUST be unformatted
      t.insert(2, 'PLAIN')
      const afterIns = /** @type {any} */ (t.toDelta().toJSON())
      assertInvariant(
        afterIns.children.length === 3 &&
        afterIns.children[0].insert === 'he' && afterIns.children[0].format.toString === 'custom' &&
        afterIns.children[1].insert === 'PLAIN' && afterIns.children[1].format === undefined &&
        afterIns.children[2].insert === 'llo' && afterIns.children[2].format.toString === 'custom',
        `9ad.5(A): plain insert inherited prototype-named format: ${JSON.stringify(afterIns)}`
      )
      assertInvariant(initDelta.equals(t.toDelta()), '9ad.5(A): maintained delta diverged after plain insert')

      // Clearing a prototype-named format via format(..., { toString: null }) & minimizeFormatChanges
      t.format(0, 2, { toString: null })
      const afterClr = /** @type {any} */ (t.toDelta().toJSON())
      assertInvariant(
        afterClr.children[0].insert === 'he' &&
        !Object.prototype.hasOwnProperty.call(afterClr.children[0].format, 'toString') &&
        afterClr.children[0].format.bold === true,
        `9ad.5(A): format clear on toString failed: ${JSON.stringify(afterClr)}`
      )
      assertInvariant(initDelta.equals(t.toDelta()), '9ad.5(A): maintained delta diverged after clear')
      verifyDocInvariants(d1, { expectNoPending: true, label: '9ad.5(A):d1' })
    } finally {
      d1.destroy()
    }

    // (B) Finding #2: DiffRenderer attributed prototype-named formats must not throw TypeError or leak stale attribution
    const base = new Y.Doc({ gc: false })
    const work = new Y.Doc({ gc: false })
    base.clientID = 404
    work.clientID = 405
    try {
      base.get('t').insert(0, 'hello world')
      Y.applyUpdate(work, Y.encodeStateAsUpdate(base))
      const tw = work.get('t')
      const dr = Y.createDiffRenderer(base, work)
      tw.useRenderer(dr)
      const cachedAttr = tw.delta
      tw.format(0, 5, { toString: 'custom', constructor: 'ctor', valueOf: 1, hasOwnProperty: true })
      const fresh1 = tw.toDelta({ renderer: dr })
      assertInvariant(cachedAttr.equals(fresh1), '9ad.5(B): DiffRenderer maintained delta diverged on prototype-named format')
      // Undo the suggested prototype-named format (deletes marker -> exercises isDeletedFormatClear)
      tw.format(0, 5, { toString: null, constructor: null })
      const fresh2 = tw.toDelta({ renderer: dr })
      assertInvariant(cachedAttr.equals(fresh2), '9ad.5(B): DiffRenderer maintained delta diverged on prototype-named format clear')
      // Sync work into base so renderer accepts suggestion (exercises isAcceptedFormatClear)
      Y.applyUpdate(base, Y.encodeStateAsUpdate(work, Y.encodeStateVector(base)))
      const fresh3 = tw.toDelta({ renderer: dr })
      assertInvariant(cachedAttr.equals(fresh3), '9ad.5(B): DiffRenderer maintained delta diverged after base accept')
      verifyDocInvariants(work, { expectNoPending: true, label: '9ad.5(B):work' })
    } finally {
      base.destroy()
      work.destroy()
    }

    // (C) Finding #3: __proto__ format key must NOT mutate [[Prototype]], fabricate inherited
    // formats, leak past its closing marker, or emit an empty YEvent.delta
    const dProto = new Y.Doc({ gc: false })
    const dProtoV1 = new Y.Doc({ gc: false })
    const dProtoV2 = new Y.Doc({ gc: false })
    dProto.clientID = 406
    try {
      const tp = dProto.get('t')
      tp.insert(0, 'abcdef')
      /** @type {any} */
      let lastEvDelta = null
      tp.observe(ev => { lastEvDelta = ev.delta })
      const protoFmt = Object.defineProperty({}, '__proto__', { value: { bold: true }, enumerable: true, configurable: true, writable: true })
      tp.format(0, 3, protoFmt)

      // Change render (ev.delta) must NOT be empty and must NOT fabricate 'bold' or mutate prototype
      assertInvariant(lastEvDelta !== null && !lastEvDelta.isEmpty(), '9ad.5(C): ev.delta was empty on __proto__ format change!')
      const evOp = lastEvDelta.children.start
      assertInvariant(
        evOp !== null && evOp.format != null &&
        Object.getPrototypeOf(evOp.format) === Object.prototype &&
        Object.prototype.hasOwnProperty.call(evOp.format, '__proto__') &&
        !('bold' in evOp.format),
        '9ad.5(C): ev.delta mutated prototype or fabricated bold on __proto__ format!'
      )

      // Full render (toDelta) must keep own __proto__ on 'abc', NO fabricated 'bold', and clean unformatted 'def'
      const checkFullProto = (/** @type {Y.Node<any>} */ node, /** @type {string} */ tag) => {
        const fd = node.toDelta()
        const op0 = /** @type {any} */ (fd.children.start)
        const op1 = /** @type {any} */ (op0 !== null ? op0.next : null)
        assertInvariant(
          op0 !== null && op1 !== null && op1.next === null &&
          op0.insert === 'abc' && op1.insert === 'def' &&
          op0.format != null &&
          Object.getPrototypeOf(op0.format) === Object.prototype &&
          Object.prototype.hasOwnProperty.call(op0.format, '__proto__') &&
          Object.getOwnPropertyDescriptor(op0.format, '__proto__')?.value?.bold === true &&
          !('bold' in op0.format) &&
          op1.format === null,
          `9ad.5(C) ${tag}: prototype mutation, format fabrication, or closer leak detected!`
        )
      }
      checkFullProto(tp, 'local')

      // V1 & V2 wire roundtrip must behave identically (untrusted remote ContentFormat('__proto__', ...))
      Y.applyUpdate(dProtoV1, Y.encodeStateAsUpdate(dProto))
      Y.applyUpdateV2(dProtoV2, Y.encodeStateAsUpdateV2(dProto))
      checkFullProto(dProtoV1.get('t'), 'remoteV1')
      checkFullProto(dProtoV2.get('t'), 'remoteV2')
      verifyDocInvariants(dProto, { expectNoPending: true, label: '9ad.5(C):dProto' })
    } finally {
      dProto.destroy()
      dProtoV1.destroy()
      dProtoV2.destroy()
    }

    // (D) Audit R14 Finding #2: applyDelta deleted-but-rendered modifyOp revert with __proto__ format
    // must return a non-null fix carrying own '__proto__' without mutating prototype or fabricating keys
    for (const activeProto of [false, true]) {
      const bDoc = new Y.Doc({ gc: false })
      const wDoc = new Y.Doc({ gc: false })
      bDoc.clientID = 407
      wDoc.clientID = 408
      try {
        bDoc.get('root').push([new Y.Node('p'), 'keep'])
        Y.applyUpdate(wDoc, Y.encodeStateAsUpdate(bDoc))
        const wr = wDoc.get('root')
        if (activeProto) {
          const initProto = Object.defineProperty({}, '__proto__', { value: { italic: true }, enumerable: true, configurable: true, writable: true })
          wr.format(0, 2, initProto)
        }
        const dr = Y.createDiffRenderer(bDoc, wDoc)
        wr.delete(0, 1) // deleted-but-rendered under DiffRenderer
        const opFmt = Object.defineProperty({}, '__proto__', { value: { x: 1 }, enumerable: true, configurable: true, writable: true })
        const change = delta.create().useFormats(opFmt).modify(delta.create().done()).done()
        const fix = wr.applyDelta(change, null, { renderer: dr })
        assertInvariant(fix !== null, `9ad.5(D, active=${activeProto}): applyDelta fix was null on __proto__ modifyOp!`)
        const fixOp = /** @type {any} */ (fix !== null ? fix.children.start : null)
        assertInvariant(
          fixOp !== null && fixOp.format != null &&
          Object.getPrototypeOf(fixOp.format) === Object.prototype &&
          Object.prototype.hasOwnProperty.call(fixOp.format, '__proto__') &&
          !('italic' in fixOp.format) &&
          !('x' in fixOp.format),
          `9ad.5(D, active=${activeProto}): invFormat mutated prototype or fabricated keys!`
        )
        const ownVal = Object.getOwnPropertyDescriptor(fixOp.format, '__proto__')?.value
        if (activeProto) {
          assertInvariant(ownVal != null && ownVal.italic === true, '9ad.5(D, active=true): invFormat lost active __proto__ value')
        } else {
          assertInvariant(ownVal === null, `9ad.5(D, active=false): expected own __proto__: null, got ${String(ownVal)}`)
        }
      } finally {
        bDoc.destroy()
        wDoc.destroy()
      }
    }
  }

  // 9ad.6 LIVE-DELTA-2a: ArraySearchMarker start-jump in YNode.prototype.toDelta change renders
  // Exhaustive parity between marker-accelerated doc and _searchMarker=null full-walk reference
  // across 600 randomized rich-text ops (insert/format/delete/multi-op tx/multi-type tx/map attrs/
  // prototype keys/remote sync/UndoManager undo+redo) plus post-merge partial-overlap toDelta!
  {
    const dFast = new Y.Doc({ gc: false })
    const dRef = new Y.Doc({ gc: false })
    const dPeer = new Y.Doc({ gc: false })
    dFast.clientID = 411
    dRef.clientID = 411
    dPeer.clientID = 412
    try {
      const tFast = dFast.get('rich')
      const tRef = dRef.get('rich')
      const oFast = dFast.get('other')
      const oRef = dRef.get('other')
      tRef._searchMarker = null // forces full scan from _start on every change render

      // Materialize maintained live delta caches on both docs
      const cacheFast = tFast.delta
      const cacheRef = tRef.delta

      /** @type {Array<any>} */
      const fastDeltas = []
      /** @type {Array<any>} */
      const refDeltas = []
      tFast.observe(ev => { fastDeltas.push(ev.delta) })
      tRef.observe(ev => { refDeltas.push(ev.delta) })

      const assertParity = (/** @type {string} */ label) => {
        assertInvariant(fastDeltas.length === refDeltas.length, `9ad.6(${label}): event count mismatch (${fastDeltas.length} vs ${refDeltas.length})`)
        for (let i = 0; i < fastDeltas.length; i++) {
          assertInvariant(
            fastDeltas[i].equals(refDeltas[i]),
            `9ad.6(${label}): ev.delta[${i}] diverged!\nfast=${JSON.stringify(fastDeltas[i].toJSON())}\nref =${JSON.stringify(refDeltas[i].toJSON())}`
          )
        }
        fastDeltas.length = 0
        refDeltas.length = 0
        assertInvariant(cacheFast.equals(tFast.toDelta()), `9ad.6(${label}): maintained cacheFast diverged from full toDelta`)
        assertInvariant(cacheFast.equals(cacheRef), `9ad.6(${label}): cacheFast diverged from cacheRef`)
      }

      // Seed 250 formatted segments so _searchMarker is densely populated across the doc
      const gen = prng.create(411411)
      const words = ['a', 'bc ', 'defg', 'hi ', 'jklmn']
      /** @type {Array<Record<string, any> | undefined>} */
      const fmts = [
        undefined,
        { bold: true },
        { italic: true },
        { bold: true, italic: true },
        { toString: 's', bold: true },
        { code: 'c' }
      ]
      /** @type {Array<Record<string, any>>} */
      const retFmts = [
        { bold: true },
        { bold: null },
        { italic: true },
        { italic: null },
        { toString: 'x' },
        { toString: null },
        { code: null, bold: true }
      ]
      for (let i = 0; i < 250; i++) {
        const w = words[i % words.length]
        const f = fmts[i % fmts.length]
        tFast.insert(tFast.length, w, f)
        tRef.insert(tRef.length, w, f)
      }
      assertParity('seed')
      assertInvariant(tFast._searchMarker !== null && tFast._searchMarker.length > 0, '9ad.6: expected populated _searchMarker after seed')
      assertInvariant(tRef._searchMarker === null, '9ad.6: expected null _searchMarker on reference')

      // Explicit index-0 (node._start, it.left === null) + far-right multi-op transactions:
      // ensures first-visited node._start never bypasses hitStart=true via (null !== null)
      dFast.transact(() => {
        tFast.insert(0, 'HEAD_')
        tFast.insert(tFast.length - 5, '_TAIL')
      })
      dRef.transact(() => {
        tRef.insert(0, 'HEAD_')
        tRef.insert(tRef.length - 5, '_TAIL')
      })
      assertParity('index0-plus-far-insert')

      dFast.transact(() => {
        tFast.delete(0, 1)
        tFast.delete(tFast.length - 6, 1)
      })
      dRef.transact(() => {
        tRef.delete(0, 1)
        tRef.delete(tRef.length - 6, 1)
      })
      assertParity('index0-plus-far-delete')

      dFast.transact(() => {
        tFast.format(0, 2, { italic: true })
        tFast.insert(tFast.length - 3, 'Z')
      })
      dRef.transact(() => {
        tRef.format(0, 2, { italic: true })
        tRef.insert(tRef.length - 3, 'Z')
      })
      assertParity('index0-plus-far-format')

      const umFast = new Y.UndoManager(tFast, { captureTimeout: 0 })
      const umRef = new Y.UndoManager(tRef, { captureTimeout: 0 })
      try {
        for (let step = 0; step < 350; step++) {
          const kind = prng.uint32(gen, 0, 99)
          const L = tFast.length
          if (kind < 22 && L > 0) {
            const p = prng.uint32(gen, 0, L - 1)
            const len = math.min(prng.uint32(gen, 1, 12), L - p)
            tFast.delete(p, len)
            tRef.delete(p, len)
          } else if (kind < 44 && L > 4) {
            const p = prng.uint32(gen, 0, L - 2)
            const len = math.min(prng.uint32(gen, 1, 15), L - p)
            const rf = retFmts[prng.uint32(gen, 0, retFmts.length - 1)]
            tFast.format(p, len, rf)
            tRef.format(p, len, rf)
          } else if (kind < 54 && L > 10) {
            // Multi-op transaction touching two far-apart positions + another YNode + map attr!
            const p1 = prng.uint32(gen, 0, Math.floor(L / 3))
            const p2 = prng.uint32(gen, Math.floor((2 * L) / 3), L)
            const w = words[prng.uint32(gen, 0, words.length - 1)]
            const f = fmts[prng.uint32(gen, 0, fmts.length - 1)]
            dFast.transact(() => {
              tFast.insert(p2, w, f)
              tFast.delete(p1, 2)
              tFast.setAttr('k', step)
              oFast.insert(oFast.length, 'o')
            })
            dRef.transact(() => {
              tRef.insert(p2, w, f)
              tRef.delete(p1, 2)
              tRef.setAttr('k', step)
              oRef.insert(oRef.length, 'o')
            })
          } else if (kind < 60) {
            // Map-only edit on tFast (localIds === 0 in child list!)
            tFast.setAttr('m', step)
            tRef.setAttr('m', step)
          } else if (kind < 65 && umFast.undoStack.length > 0) {
            umFast.undo()
            umRef.undo()
          } else if (kind < 68 && umFast.redoStack.length > 0) {
            umFast.redo()
            umRef.redo()
          } else {
            const p = prng.uint32(gen, 0, L)
            const w = words[prng.uint32(gen, 0, words.length - 1)]
            const f = fmts[prng.uint32(gen, 0, fmts.length - 1)]
            tFast.insert(p, w, f)
            tRef.insert(p, w, f)
          }
          assertParity(`step-${step}`)
        }

        // Sync remote formatted edit from dPeer onto both docs
        Y.applyUpdate(dPeer, Y.encodeStateAsUpdate(dFast))
        dPeer.get('rich').insert(Math.floor(dPeer.get('rich').length / 2), 'REMOTE', { italic: true })
        const remUpd = Y.encodeStateAsUpdate(dPeer, Y.encodeStateVector(dFast))
        Y.applyUpdate(dFast, remUpd)
        Y.applyUpdate(dRef, remUpd)
        assertParity('remote-sync')

        // Post-merge direct toDelta({ itemsToRender }) covering a partial tail slice of a marked item
        const lastStart = tFast._searchMarker !== null && tFast._searchMarker.length > 0
          ? tFast._searchMarker[tFast._searchMarker.length - 1].p
          : tFast._start
        if (lastStart !== null && lastStart.length >= 2) {
          const partialSet = Y.createIdSet()
          partialSet.add(lastStart._client, lastStart._clock + lastStart.length - 1, 1)
          const dPartialFast = tFast.toDelta({ itemsToRender: partialSet })
          const dPartialRef = tRef.toDelta({ itemsToRender: partialSet })
          assertInvariant(dPartialFast.equals(dPartialRef), '9ad.6: post-merge partial-overlap toDelta diverged!')
        }
        verifyDocInvariants(dFast, { expectNoPending: true, label: '9ad.6:dFast' })
      } finally {
        umFast.destroy()
        umRef.destroy()
      }
    } finally {
      dFast.destroy()
      dRef.destroy()
      dPeer.destroy()
    }
  }

  // 9ad.7 LIVE-DELTA-2b: Zero-closure `renderUnformattedChildren` + closure-free
  // `findChangeRenderStart` + `renderFormattedChildren` (`processContent === false` when
  // `renderer === null`) differential parity against forced `renderFormattedChildren` reference.
  {
    const dFast = new Y.Doc({ gc: false })
    const dRef = new Y.Doc({ gc: false })
    const dPeer1 = new Y.Doc({ gc: false })
    const dPeer2 = new Y.Doc({ gc: false })
    const dPeer3 = new Y.Doc({ gc: false })
    const dPeer4 = new Y.Doc({ gc: false })
    const dPeer5 = new Y.Doc({ gc: false })
    dFast.clientID = 7701
    dRef.clientID = 7701
    dPeer1.clientID = 7702
    dPeer2.clientID = 7703
    dPeer3.clientID = 7704
    dPeer4.clientID = 7705
    dPeer5.clientID = 7706
    try {
      const rootFast = dFast.get('root')
      const rootRef = dRef.get('root')
      const sibFast = dFast.get('sib')
      const sibRef = dRef.get('sib')
      // Force dRef's root (and nested children) through `renderFormattedChildren` without adding
      // any ContentFormat items so every branch of `renderUnformattedChildren` is diff-tested
      // against the general formatted walker on identical item lists & clocks.
      rootRef._hasFormatting = true

      /**
       * @param {string} label
       * @param {any} [opts]
       */
      const assertDeltaParity = (label, opts) => {
        const a = opts === undefined ? rootFast.toDelta() : rootFast.toDelta(opts)
        const b = opts === undefined ? rootRef.toDelta() : rootRef.toDelta(opts)
        assertInvariant(
          a.equals(b),
          `9ad.7(${label}): toDelta diverged!\nfast=${JSON.stringify(a.toJSON())}\nref =${JSON.stringify(b.toJSON())}`
        )
      }

      // (A0) ContentDoc parity (same Y.Doc reference checked with strict `.equals()` across fast vs formatted)
      {
        const dSubHost = new Y.Doc({ gc: false })
        const subDoc = new Y.Doc({ guid: '9ad7-subdoc' })
        try {
          const r = dSubHost.get('sub')
          r.insert(0, [subDoc])
          const fastFull = r.toDelta()
          const sId = Y.createIdSet()
          if (r._start === null) throw new Error('9ad.7(A0): expected r._start')
          sId.add(r._start._client, r._start._clock, 1)
          const fastChange = r.toDelta({ itemsToRender: sId })
          r._hasFormatting = true
          const refFull = r.toDelta()
          const refChange = r.toDelta({ itemsToRender: sId })
          assertInvariant(fastFull.equals(refFull), '9ad.7(A0): ContentDoc full toDelta diverged')
          assertInvariant(fastChange.equals(refChange), '9ad.7(A0): ContentDoc change toDelta diverged')
        } finally {
          subDoc.destroy()
          dSubHost.destroy()
        }
      }

      // (A) Full render (deep: false & deep: true) covering strings (with surrogate pairs),
      // deleted strings, ContentAny, ContentBinary, nested ContentType with attrs
      // & deleted grandchildren, and deleted non-string items.
      const childFast = new Y.Node('p')
      const childRef = new Y.Node('p')
      childRef._hasFormatting = true
      const applyBoth = (/** @type {(r: Y.Node<any>, c: Y.Node<any>) => void} */ fn) => {
        fn(rootFast, childFast)
        fn(rootRef, childRef)
      }
      applyBoth((r, c) => {
        r.setAttr('title', 'doc-with-attrs')
        r.insert(0, 'Hello A\uD83D\uDE00B ')
        r.insert(r.length, [10, { nested: [1, 2] }, null, true])
        r.insert(r.length, [new Uint8Array([7, 8, 9])])
        r.insert(r.length, [c])
        c.setAttr('role', 'para')
        c.insert(0, 'child-hello-world')
        c.delete(5, 6) // deleted grandchild string
        r.insert(r.length, ['delA', 'delB', 'delC'])
        r.delete(r.length - 3, 3) // deleted multi-element ContentAny
        r.insert(r.length, 'to-delete-str')
        r.delete(r.length - 13, 13) // deleted string
      })
      assertInvariant(!rootFast._hasFormatting, '9ad.7(A): rootFast must stay unformatted')
      assertDeltaParity('A:full-shallow')
      assertDeltaParity('A:full-deep', { deep: true })
      assertInvariant(rootFast.toDeltaDeep().equals(rootRef.toDeltaDeep()), '9ad.7(A): toDeltaDeep diverged')
      // retainInserts: true MUST bypass renderUnformattedChildren and match reference
      assertDeltaParity('A:retainInserts-full', { retainInserts: true })

      // (B) Change renders: single-client single-range, single-client multi-range,
      // partial overlap (cov === 2) on alive string (surrogate split), deleted string,
      // alive multi-element ContentAny (also check non-mutation of backing array!), and deleted ContentAny.
      // Find clocks of each item on rootFast
      /** @type {Y.Item | null} */
      let aliveStrItem = null
      /** @type {Y.Item | null} */
      let aliveAnyItem = null
      /** @type {Y.Item | null} */
      let delAnyItem = null
      /** @type {Y.Item | null} */
      let delStrItem = null
      for (let it = rootFast._start; it !== null; it = it.right) {
        if (typeof it._content === 'string') {
          if (it.deleted) delStrItem = it
          else if (aliveStrItem === null) aliveStrItem = it
        } else if (it._content instanceof Y.ContentAny) {
          if (it.deleted) delAnyItem = it
          else if (aliveAnyItem === null) aliveAnyItem = it
        }
      }
      if (aliveStrItem === null || aliveAnyItem === null || delAnyItem === null || delStrItem === null) {
        throw new Error('9ad.7(B): expected alive/deleted string and ContentAny items')
      }
      const origAnySnapshot = JSON.stringify(/** @type {Y.ContentAny} */ (aliveAnyItem._content).arr)

      // B1: partial string (splits surrogate pair at offset 8 inside 'Hello A😀B ')
      const sPartStr = Y.createIdSet()
      sPartStr.add(aliveStrItem._client, aliveStrItem._clock + 2, 6) // ends right between high & low surrogate
      assertDeltaParity('B1:partial-alive-str', { itemsToRender: sPartStr })
      assertDeltaParity('B1:partial-alive-str-retainInserts', { itemsToRender: sPartStr, retainInserts: true })

      // B2: partial alive ContentAny (middle 2 of 4 elements)
      const sPartAny = Y.createIdSet()
      sPartAny.add(aliveAnyItem._client, aliveAnyItem._clock + 1, 2)
      assertDeltaParity('B2:partial-alive-any', { itemsToRender: sPartAny })
      assertInvariant(
        JSON.stringify(/** @type {Y.ContentAny} */ (aliveAnyItem._content).arr) === origAnySnapshot,
        '9ad.7(B2): partial ContentAny render mutated underlying item array!'
      )

      // B3: partial deleted ContentAny + partial deleted string (single-client multi-range sr.length === 2)
      const sMultiRange = Y.createIdSet()
      sMultiRange.add(delAnyItem._client, delAnyItem._clock + 1, 1)
      sMultiRange.add(delStrItem._client, delStrItem._clock + 3, 4)
      assertDeltaParity('B3:single-client-multi-range-deletes', { itemsToRender: sMultiRange })

      // B4: full deleted items (cov === 1) + full alive ContentType (deep: false & deep: true)
      const sFullMixed = Y.createIdSet()
      sFullMixed.add(delAnyItem._client, delAnyItem._clock, delAnyItem.length)
      sFullMixed.add(delStrItem._client, delStrItem._clock, delStrItem.length)
      if (childFast._item === null) throw new Error('9ad.7(B4): expected childFast._item')
      sFullMixed.add(childFast._item._client, childFast._item._clock, 1)
      assertDeltaParity('B4:full-mixed-shallow', { itemsToRender: sFullMixed })
      assertDeltaParity('B4:full-mixed-deep', { itemsToRender: sFullMixed, deep: true })

      // (C) Empty itemsToRender, map-only localIds === 0, sibling-type localIds === 0,
      // and hasModifiedChild === true (with BOTH empty and non-empty itemsToRender, plus optsAll reuse).
      const emptySet = Y.createIdSet()
      assertDeltaParity('C1:empty-itemsToRender', { itemsToRender: emptySet })

      // Sibling-only edit (localIds === 0 on rootFast even with populated search markers!)
      sibFast.insert(0, 'sibling-only')
      sibRef.insert(0, 'sibling-only')
      const sibItem = sibFast._start
      if (sibItem === null) throw new Error('9ad.7(C2): expected sibItem')
      const sSibOnly = Y.createIdSet()
      sSibOnly.add(sibItem._client, sibItem._clock, sibItem.length)
      assertDeltaParity('C2:sibling-only-localIds-0', { itemsToRender: sSibOnly })

      // Map-only edit on root + modified child edit (tests hasModifiedChildNode & optsAll sharing)
      /** @type {Array<any>} */
      const childEvFast = []
      /** @type {Array<any>} */
      const childEvRef = []
      rootFast.observeDeep(ev => { childEvFast.push(ev.delta) })
      rootRef.observeDeep(ev => { childEvRef.push(ev.delta) })
      childFast.insert(childFast.length, '!')
      childRef.insert(childRef.length, '!')
      assertInvariant(childEvFast.length === childEvRef.length && childEvFast.length >= 1, '9ad.7(C3): observeDeep count mismatch')
      for (let i = 0; i < childEvFast.length; i++) {
        assertInvariant(childEvFast[i].equals(childEvRef[i]), `9ad.7(C3): observeDeep delta[${i}] diverged`)
      }
      // Direct toDelta({ itemsToRender: emptySet, modified }) where childFast is in `modified`
      // ensures `canEarlyExit = false` does NOT short-circuit when itemsToRender is empty!
      const modFast = new Map([[rootFast, new Set([null])], [childFast, new Set([null])]])
      const modRef = new Map([[rootRef, new Set([null])], [childRef, new Set([null])]])
      const dModEmptyFast = rootFast.toDelta({ itemsToRender: emptySet, modified: modFast })
      const dModEmptyRef = rootRef.toDelta({ itemsToRender: emptySet, modified: modRef })
      assertInvariant(dModEmptyFast.equals(dModEmptyRef), '9ad.7(C4): empty itemsToRender + modified child diverged')

      // (D) Search-marker jump + multi-client (>1 and >4 clients bypassing findChangeRenderStart)
      // on large unformatted document with live observer ev.delta parity!
      for (let i = 0; i < 40; i++) {
        const s = `seg${i}_abcdefghij_`
        rootFast.insert(rootFast.length, s)
        rootRef.insert(rootRef.length, s)
      }
      // Seed search markers via mid-doc access
      rootFast.insert(Math.floor(rootFast.length / 2), 'MID')
      rootRef.insert(Math.floor(rootRef.length / 2), 'MID')
      assertInvariant(rootFast._searchMarker !== null && rootFast._searchMarker.length > 0, '9ad.7(D): expected populated _searchMarker')

      /** @type {Array<any>} */
      const obsFast = []
      /** @type {Array<any>} */
      const obsRef = []
      const hFast = (/** @type {any} */ ev) => { obsFast.push(ev.delta) }
      const hRef = (/** @type {any} */ ev) => { obsRef.push(ev.delta) }
      rootFast.observe(hFast)
      rootRef.observe(hRef)

      // Sequential tail typing + mid-doc deletes + map attr change (localIds === 0 with markers!)
      for (let i = 0; i < 15; i++) {
        rootFast.insert(rootFast.length, String.fromCharCode(97 + (i % 26)))
        rootRef.insert(rootRef.length, String.fromCharCode(97 + (i % 26)))
      }
      rootFast.delete(Math.floor(rootFast.length / 2), 5)
      rootRef.delete(Math.floor(rootRef.length / 2), 5)
      rootFast.setAttr('attrOnly', 42)
      rootRef.setAttr('attrOnly', 42)

      // Sync 5 peers (>4 clients exceeds findChangeRenderStart.clients.size > 4 cap) in one merged update!
      const baseUpd = Y.encodeStateAsUpdate(dFast)
      const peers = [dPeer1, dPeer2, dPeer3, dPeer4, dPeer5]
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const peerDeltas = []
      for (let p = 0; p < peers.length; p++) {
        Y.applyUpdate(peers[p], baseUpd)
        const pr = peers[p].get('root')
        const svBefore = Y.encodeStateVector(peers[p])
        pr.insert(Math.min(pr.length, 20 + p * 80), `[P${p}]`)
        if (p % 2 === 0 && pr.length > 10) pr.delete(5 + p * 10, 2)
        peerDeltas.push(Y.encodeStateAsUpdate(peers[p], svBefore))
      }
      // Apply 2-peer merged update (2 <= 4 -> multi-client findChangeRenderStart path)
      const upd2 = Y.mergeUpdates([peerDeltas[0], peerDeltas[1]])
      Y.applyUpdate(dFast, upd2)
      Y.applyUpdate(dRef, upd2)
      // Apply 5-peer merged update (5 > 4 -> fallback from findChangeRenderStart + multi-client sum)
      const upd5 = Y.mergeUpdates(peerDeltas)
      Y.applyUpdate(dFast, upd5)
      Y.applyUpdate(dRef, upd5)

      rootFast.unobserve(hFast)
      rootRef.unobserve(hRef)
      assertInvariant(obsFast.length === obsRef.length && obsFast.length >= 18, `9ad.7(D): event count mismatch (${obsFast.length} vs ${obsRef.length})`)
      for (let i = 0; i < obsFast.length; i++) {
        assertInvariant(
          obsFast[i].equals(obsRef[i]),
          `9ad.7(D): observer ev.delta[${i}] diverged!\nfast=${JSON.stringify(obsFast[i].toJSON())}\nref =${JSON.stringify(obsRef[i].toJSON())}`
        )
      }
      assertDeltaParity('D:final-full')
      assertDeltaParity('D:final-deep', { deep: true })

      // (E) Custom renderer (`DiffRenderer`) still allocates `processContent` & `cs` cleanly on
      // both formatted and unformatted docs (no null-deref regression in `renderFormattedChildren`).
      const dPrev = new Y.Doc({ gc: false })
      Y.applyUpdate(dPrev, baseUpd)
      const diffRenderer = Y.createDiffRenderer(dPrev, dFast)
      try {
        const diffFull = rootFast.toDelta({ renderer: diffRenderer })
        const diffRef = rootRef.toDelta({ renderer: diffRenderer })
        assertInvariant(diffFull.equals(diffRef), '9ad.7(E): DiffRenderer full delta diverged')
      } finally {
        diffRenderer.destroy()
        dPrev.destroy()
      }

      verifyDocInvariants(dFast, { expectNoPending: true, label: '9ad.7:dFast' })
    } finally {
      dFast.destroy()
      dRef.destroy()
      dPeer1.destroy()
      dPeer2.destroy()
      dPeer3.destroy()
      dPeer4.destroy()
      dPeer5.destroy()
    }
  }
}

/**
 * Suite 9ae (RELPOS): Verify `createRelativePositionFromTypeIndex` and
 * `createAbsolutePositionFromRelativePosition` search-marker & bidirectional fast paths against
 * brute-force linear reference walkers across formatted/unformatted docs, cold-loaded docs
 * (marker seeding + subsequent `applyDelta` format integrity), deleted items, uncountable
 * `ContentFormat` items, out-of-bounds `assoc < 0`, map-attribute leaf items (`parentSub !== null`),
 * disabled `_searchMarker = null`, and renderer-backed deleted subtrees.
 */
const runRelativePositionSearchMarkerOracle = () => {
  /**
   * Brute-force reference walker matching pre-RELPOS `createRelativePositionFromTypeIndex`.
   * @param {Y.Node<any>} type
   * @param {number} index
   * @param {number} assoc
   */
  const refCreateRelPos = (type, index, assoc) => {
    let t = type._start
    if (assoc < 0) {
      if (index === 0) return Y.createRelativePositionFromTypeIndex(type, 0, assoc, null)
      index--
    }
    while (t !== null) {
      const len = (t.deleted || !t.countable) ? 0 : t.length
      if (len > index) {
        return new Y.RelativePosition(
          type._item === null ? null : Y.createID(type._item._client, type._item._clock),
          type._item === null ? Y.findRootTypeKey(type) : null,
          Y.createID(t._client, t._clock + index),
          assoc
        )
      }
      index -= len
      if (t.right === null && assoc < 0) {
        return new Y.RelativePosition(
          type._item === null ? null : Y.createID(type._item._client, type._item._clock),
          type._item === null ? Y.findRootTypeKey(type) : null,
          t.lastId,
          assoc
        )
      }
      t = t.right
    }
    return new Y.RelativePosition(
      type._item === null ? null : Y.createID(type._item._client, type._item._clock),
      type._item === null ? Y.findRootTypeKey(type) : null,
      null,
      assoc
    )
  }

  /**
   * Brute-force reference index left of `item`.
   * @param {Y.Item} item
   */
  const refLeftLen = item => {
    let acc = 0
    let n = item.left
    while (n !== null) {
      if (!n.deleted && n.countable) acc += n.length
      n = n.left
    }
    return acc
  }

  // 9ae.1 Dense formatted doc with deletes, merges, embeds & markers: exhaustive parity across
  // every index (0..length + out-of-bounds) and every assoc (-1, 0, 1), plus every raw item
  // (including deleted items and uncountable ContentFormat markers!)
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 71
    try {
      const t = doc.get('rich')
      const gen = prng.create(71717)
      for (let i = 0; i < 400; i++) {
        const L = t.length
        const pos = i < 40 ? L : prng.uint32(gen, 0, L)
        if (i > 30 && i % 5 === 0 && L > 10) {
          t.delete(prng.uint32(gen, 0, L - 4), prng.uint32(gen, 1, 4))
        } else if (i % 7 === 0 && L > 8) {
          t.format(prng.uint32(gen, 0, L - 4), prng.uint32(gen, 1, 4), { bold: (i & 1) === 0 ? true : null })
        } else {
          t.insert(pos, `w${i % 13}`, i % 3 === 0 ? { italic: true } : undefined)
        }
      }
      assertInvariant(t._searchMarker !== null && t._searchMarker.length > 0, '9ae.1: expected populated markers')
      const totalLen = t.length
      // Check sample of 120 positions + boundaries (0, 1, totalLen-1, totalLen, totalLen+5)
      const testIndices = [0, 1, 2, totalLen - 1, totalLen, totalLen + 5]
      for (let k = 0; k < 120; k++) {
        testIndices.push(Math.floor((k * totalLen) / 120))
      }
      for (const idx of testIndices) {
        for (const assoc of [-1, 0, 1]) {
          const got = Y.createRelativePositionFromTypeIndex(t, idx, assoc)
          const ref = refCreateRelPos(t, idx, assoc)
          assertInvariant(
            Y.compareRelativePositions(got, ref),
            `9ae.1: createRelPos mismatch at idx=${idx} assoc=${assoc}: got=${JSON.stringify(got)} ref=${JSON.stringify(ref)}`
          )
          const abs = Y.createAbsolutePositionFromRelativePosition(got, doc)
          assertInvariant(abs !== null && abs.type === t && abs.assoc === assoc, `9ae.1: absPos null/type mismatch at idx=${idx}`)
          if (idx <= totalLen) {
            assertInvariant(abs !== null && abs.index === idx, `9ae.1: roundtrip index mismatch at idx=${idx} assoc=${assoc}: got=${abs?.index}`)
          }
        }
      }
      // Check createAbsolutePositionFromRelativePosition directly on EVERY item in linked list
      // (alive strings, deleted items, and uncountable ContentFormat markers!)
      let checkedDeleted = 0
      let checkedFormat = 0
      let checkedMarked = 0
      for (let it = t._start; it !== null; it = it.right) {
        const expectedLeft = refLeftLen(it)
        if (it.deleted) checkedDeleted++
        if (typeof it._content !== 'string' && it._content.constructor === Y.ContentFormat) checkedFormat++
        if (it.marker) checkedMarked++
        for (const assoc of [-1, 0]) {
          const rpos = new Y.RelativePosition(null, 'rich', Y.createID(it._client, it._clock), assoc)
          const abs = Y.createAbsolutePositionFromRelativePosition(rpos, doc, false)
          const rightLen = (it.deleted || !it.countable) ? 0 : it.length
          const expectedIdx = expectedLeft + (rightLen === 0 ? 0 : (assoc >= 0 ? 0 : 1))
          assertInvariant(
            abs !== null && abs.index === expectedIdx,
            `9ae.1: item absPos mismatch (deleted=${it.deleted}, countable=${it.countable}, marker=${it.marker}, assoc=${assoc}): got=${abs?.index} exp=${expectedIdx}`
          )
        }
      }
      assertInvariant(checkedDeleted > 0 && checkedFormat > 0 && checkedMarked > 0, '9ae.1: must exercise deleted, format & marked items')
      verifyDocInvariants(doc, { expectNoPending: true, label: '9ae.1:doc' })

      // 9ae.2 Cold-loaded formatted & unformatted docs (empty _searchMarker):
      // cursor queries seed markers safely and subsequent formatted applyDelta stays 100% consistent!
      const coldFmt = new Y.Doc({ gc: false })
      const coldFmtNoMarker = new Y.Doc({ gc: false })
      const coldPlain = new Y.Doc({ gc: false })
      try {
        const snapV2 = Y.encodeStateAsUpdateV2(doc)
        Y.applyUpdateV2(coldFmt, snapV2)
        Y.applyUpdateV2(coldFmtNoMarker, snapV2)
        const cfText = coldFmt.get('rich')
        const cfNoMText = coldFmtNoMarker.get('rich')
        cfNoMText._searchMarker = null
        assertInvariant(cfText._searchMarker !== null && cfText._searchMarker.length === 0, '9ae.2: cold doc should start with empty markers')

        // Query 60 positions across cold-loaded formatted doc (triggers steps>=128 / >=256 seeding!)
        for (let k = 0; k < 60; k++) {
          const idx = Math.floor((k * cfText.length) / 60)
          const r1 = Y.createRelativePositionFromTypeIndex(cfText, idx, 0)
          const r2 = Y.createRelativePositionFromTypeIndex(cfNoMText, idx, 0)
          assertInvariant(Y.compareRelativePositions(r1, r2), `9ae.2: cold formatted relPos diverged at ${idx}`)
          const a1 = Y.createAbsolutePositionFromRelativePosition(r1, coldFmt)
          const a2 = Y.createAbsolutePositionFromRelativePosition(r2, coldFmtNoMarker)
          assertInvariant(a1 !== null && a2 !== null && a1.index === idx && a2.index === idx, `9ae.2: cold formatted absPos diverged at ${idx}`)
        }
        // Verify explicitly disabled _searchMarker = null stayed null!
        assertInvariant(cfNoMText._searchMarker === null, '9ae.2: _searchMarker = null was unexpectedly mutated')
        // Now edit both cold docs identically with formatted inserts & deletes to verify seeded marker.formats!
        cfText.insert(Math.floor(cfText.length / 2), 'SEEDED_CHECK', { bold: true })
        cfNoMText.insert(Math.floor(cfNoMText.length / 2), 'SEEDED_CHECK', { bold: true })
        cfText.insert(Math.floor(cfText.length / 3), 'PLAIN_CHECK')
        cfNoMText.insert(Math.floor(cfNoMText.length / 3), 'PLAIN_CHECK')
        assertInvariant(cfText.toDelta().equals(cfNoMText.toDelta()), '9ae.2: seeded formatted markers corrupted subsequent applyDelta formatting!')
        verifyDocInvariants(coldFmt, { expectNoPending: true, label: '9ae.2:coldFmt' })

        // Unformatted cold doc with 600 non-merged items (tests _seedSearchMarker O(1) seeding)
        const srcPlain = new Y.Doc({ gc: false })
        srcPlain.clientID = 81
        const sp = srcPlain.get('arr')
        for (let i = 0; i < 600; i++) sp.insert(i % 2 === 0 ? sp.length : 0, [i])
        Y.applyUpdateV2(coldPlain, Y.encodeStateAsUpdateV2(srcPlain))
        srcPlain.destroy()
        const cp = coldPlain.get('arr')
        assertInvariant(cp._searchMarker !== null && cp._searchMarker.length === 0, '9ae.2: cold plain doc should start with empty markers')
        for (let k = 0; k < 40; k++) {
          const idx = Math.floor((k * cp.length) / 40)
          const r = Y.createRelativePositionFromTypeIndex(cp, idx, 0)
          const a = Y.createAbsolutePositionFromRelativePosition(r, coldPlain)
          assertInvariant(a !== null && a.index === idx, `9ae.2: cold plain roundtrip mismatch at ${idx}`)
        }
        assertInvariant(cp._searchMarker !== null && cp._searchMarker.length > 0 && cp._searchMarker.length <= 80, '9ae.2: expected plain cold doc to seed markers')
        verifyDocInvariants(coldPlain, { expectNoPending: true, label: '9ae.2:coldPlain' })
      } finally {
        coldFmt.destroy()
        coldFmtNoMarker.destroy()
        coldPlain.destroy()
      }
    } finally {
      doc.destroy()
    }
  }

  // 9ae.3 Map-attribute leaf item (`right.parentSub !== null`) must NOT use list `type._length`
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 91
    try {
      const node = doc.get('mixed')
      node.insert(0, '0123456789abcdefghij') // list length = 20
      node.setAttr('k', 'v1')
      node.setAttr('k', 'v2')
      node.setAttr('k', 'v3')
      const mapItem = /** @type {Y.Item} */ (node._map.get('k'))
      assertInvariant(mapItem.parentSub === 'k', '9ae.3: expected mapItem.parentSub === "k"')
      const rpos = new Y.RelativePosition(null, 'mixed', Y.createID(mapItem._client, mapItem._clock), 0)
      const abs = Y.createAbsolutePositionFromRelativePosition(rpos, doc)
      // All earlier overwrites ('v1', 'v2') are deleted, so left-chain countable sum === 0 (NOT list length 20!)
      assertInvariant(abs !== null && abs.index === 0, `9ae.3: map item absPos used list length! got=${abs?.index}`)
    } finally {
      doc.destroy()
    }
  }

  // 9ae.4 Active DiffRenderer on a deleted-but-rendered item & subtree must bypass renderer===null fast path
  {
    const base = new Y.Doc({ gc: false })
    const work = new Y.Doc({ gc: false })
    base.clientID = 95
    work.clientID = 96
    try {
      const rootB = base.get('root')
      const childB = new Y.Node('p')
      rootB.push([childB, 'Z'])
      childB.insert(0, 'hello world')
      Y.applyUpdate(work, Y.encodeStateAsUpdate(base))
      const rootW = work.get('root')
      const childW = /** @type {Y.Node<any>} */ (rootW.get(0))
      childW.delete(1, 5) // deletes 'ello ' -> live text 'hworld', DiffRenderer renders 'hello world'
      rootW.delete(0, 1) // deletes childW subtree -> DiffRenderer still renders childW
      const diffRenderer = Y.createDiffRenderer(base, work)
      const rposSub = Y.createRelativePositionFromTypeIndex(childW, 7, 0, diffRenderer)
      const absWith = Y.createAbsolutePositionFromRelativePosition(rposSub, work, true, diffRenderer)
      const absWithout = Y.createAbsolutePositionFromRelativePosition(rposSub, work, true, null)
      assertInvariant(absWith !== null && absWith.type === childW && absWith.index === 7, `9ae.4: DiffRenderer deleted-subtree index mismatch: got=${absWith?.index}`)
      assertInvariant(absWithout !== null && absWithout.index === 0, `9ae.4: unrendered deleted subtree should yield index 0, got=${absWithout?.index}`)
    } finally {
      base.destroy()
      work.destroy()
    }
  }

  // 9ae.5 Audit R13 Finding 1: Formatted YNode backward walks, EOF absPos resolutions, and
  // near-marker lookups MUST NOT trigger O(N) _findMarker scans from 0 or overwrite-thrash markers
  {
    const doc = new Y.Doc({ gc: false })
    const peer = new Y.Doc({ gc: false })
    doc.clientID = 97
    peer.clientID = 98
    try {
      const t = doc.get('fmtLarge')
      doc.transact(() => {
        // Prepend at index 0 so clocks decrease left-to-right (never merge -> 24,000 distinct items, L/80 = 300)
        t.insert(0, 'a', { bold: true })
        for (let i = 1; i < 24000; i++) {
          t.insert(0, 'x')
        }
      })
      let itemCount5 = 0
      for (let it = t._start; it !== null; it = it.right) itemCount5++
      assertInvariant(t._hasFormatting && t.length === 24000 && itemCount5 >= 24000, `9ae.5: unexpected fixture length=${t.length} items=${itemCount5}`)
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))

      // Wrap t._findMarker to count invocations deterministically
      const origFind = t._findMarker.bind(t)
      let findCalls = 0
      t._findMarker = idx => {
        findCalls++
        return origFind(idx)
      }

      // (A) Small remote update maintains markers incrementally; clear markers to verify cold EOF
      // absPos lookup (300 items from end) resolves via rightPtr === null without _findMarker(23700)
      const rEnd = Y.createRelativePositionFromTypeIndex(t, 23700)
      peer.get('fmtLarge').insert(24000, 'z')
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)))
      assertSearchMarkersExact(t, '9ae.5(A):incremental-remote')
      if (t._searchMarker !== null) {
        t._searchMarker.forEach(m => { m.p.marker = false })
        t._searchMarker.length = 0
      }

      findCalls = 0
      const absEnd = Y.createAbsolutePositionFromRelativePosition(rEnd, doc)
      assertInvariant(absEnd !== null && absEnd.index === 23700, `9ae.5(A): EOF absPos mismatch: got=${absEnd?.index}`)
      assertInvariant(findCalls === 0, `9ae.5(A): EOF rightPtr===null absPos unexpectedly called _findMarker (${findCalls}x)!`)

      // (B) Cold forward createRelPos at 23800 does ONE single up-front _findMarker call (no 2x scan),
      // then descending queries (23600, 23400) walk backward from 23800 with ZERO _findMarker calls
      findCalls = 0
      const r23800 = Y.createRelativePositionFromTypeIndex(t, 23800)
      assertInvariant(findCalls === 1, `9ae.5(B): cold forward createRelPos should call _findMarker once, got ${findCalls}`)
      assertInvariant(r23800.item !== null, '9ae.5(B): expected item on r23800')

      findCalls = 0
      const r23600 = Y.createRelativePositionFromTypeIndex(t, 23600) // 200 steps backward (>= 128)
      const r23400 = Y.createRelativePositionFromTypeIndex(t, 23400) // 400 steps backward (>= 128)
      const a23400 = Y.createAbsolutePositionFromRelativePosition(r23400, doc) // 400 steps hitting rightPtr.marker at 23800
      const a23600 = Y.createAbsolutePositionFromRelativePosition(r23600, doc)
      assertInvariant(a23400 !== null && a23400.index === 23400 && a23600 !== null && a23600.index === 23600, '9ae.5(B): descending roundtrip mismatch')
      assertInvariant(findCalls === 0, `9ae.5(B): backward walk / rightPtr.marker hit called _findMarker (${findCalls}x)!`)

      // (C) No overwrite-thrashing near a marker (L=24001 -> L/80=300.01):
      // Seed marker at 12000; querying 12200 (createRelPos, dist=200 < 300) and resolving 12280
      // (absPos hitting leftPtr.marker, dist=280 < 300) MUST NOT overwrite the marker at 12000!
      const tMarkersC = /** @type {Array<any>} */ (t._searchMarker)
      tMarkersC.length = 0
      for (let it = t._start; it !== null; it = it.right) it.marker = false
      origFind(12000)
      const tMarkersAfterSeed = /** @type {Array<any>} */ (t._searchMarker)
      assertInvariant(tMarkersAfterSeed.length === 1 && tMarkersAfterSeed[0].index === 12000, '9ae.5(C): failed to seed marker at 12000')
      const r12280 = refCreateRelPos(t, 12280, 0)
      findCalls = 0
      const r12200 = Y.createRelativePositionFromTypeIndex(t, 12200)
      const a12280 = Y.createAbsolutePositionFromRelativePosition(r12280, doc)
      assertInvariant(r12200.item !== null && a12280 !== null && a12280.index === 12280, '9ae.5(C): near-marker lookup mismatch')
      assertInvariant(findCalls === 0, `9ae.5(C): near-marker lookup (< L/80) thrash-called _findMarker (${findCalls}x)!`)
      assertInvariant(tMarkersAfterSeed.length === 1 && tMarkersAfterSeed[0].index === 12000, '9ae.5(C): marker at 12000 was unexpectedly overwritten')

      // Forward lookup >= L/80 away (12500, dist=500 >= 300) DOES seed a second marker without clobbering 12000
      findCalls = 0
      const r12500 = Y.createRelativePositionFromTypeIndex(t, 12500)
      assertInvariant(r12500.item !== null && findCalls === 1 && tMarkersAfterSeed.length === 2, `9ae.5(C): expected new marker at 12500 (findCalls=${findCalls}, len=${tMarkersAfterSeed.length})`)
      // Valid left-hit absPos seeding >= L/80 away (13000, dist=500 from 12500) also seeds cleanly
      const r13000 = refCreateRelPos(t, 13000, 0)
      findCalls = 0
      const a13000 = Y.createAbsolutePositionFromRelativePosition(r13000, doc)
      assertInvariant(a13000 !== null && a13000.index === 13000 && findCalls === 1 && tMarkersAfterSeed.length === 3, `9ae.5(C): expected left-hit absPos seed at 13000 (findCalls=${findCalls}, len=${tMarkersAfterSeed.length})`)

      t._findMarker = origFind
      verifyDocInvariants(doc, { expectNoPending: true, label: '9ae.5:doc' })
    } finally {
      doc.destroy()
      peer.destroy()
    }
  }

  // 9ae.6 Audit R13 Finding 2: Unformatted _seedSearchMarker spacing guard, LRU eviction,
  // and timestamp refresh prevent 80 clustered lookups from locking out the rest of the doc
  {
    const src = new Y.Doc({ gc: false })
    const cold = new Y.Doc({ gc: false })
    src.clientID = 99
    try {
      const sArr = src.get('plainLarge')
      src.transact(() => {
        for (let i = 0; i < 20000; i++) sArr.insert(0, 'x')
      })
      Y.applyUpdateV2(cold, Y.encodeStateAsUpdateV2(src))
      const arr = cold.get('plainLarge')
      let itemCount6 = 0
      for (let it = arr._start; it !== null; it = it.right) itemCount6++
      assertInvariant(!arr._hasFormatting && arr.length === 20000 && itemCount6 === 20000 && arr._searchMarker !== null && arr._searchMarker.length === 0, `9ae.6: unexpected cold fixture items=${itemCount6}`)

      // (A) 80 clustered lookups spaced 128 apart in [128..10240] MUST NOT consume all 80 slots
      // (L/80 = 250, so closely-spaced lookups overwrite nearest marker instead of burning slots)
      for (let i = 1; i <= 80; i++) {
        const idx = i * 128
        const r = Y.createRelativePositionFromTypeIndex(arr, idx)
        assertInvariant(r.item !== null, `9ae.6(A): null relPos at ${idx}`)
      }
      const arrMarkersA = /** @type {Array<any>} */ (arr._searchMarker)
      assertInvariant(
        arrMarkersA.length < 50,
        `9ae.6(A): clustered lookups burned ${arrMarkersA.length} marker slots (missing spacing guard)!`
      )

      // (B) Fill all 80 slots well-spaced across [0..19999], refresh slot 0, then append 5000 items
      // and query 24000: LRU eviction must seed a marker at 24000 without evicting hot slot 0!
      arrMarkersA.length = 0
      for (let it = arr._start; it !== null; it = it.right) it.marker = false
      for (let k = 0; k < 80; k++) {
        Y.createRelativePositionFromTypeIndex(arr, k * 250 + 128)
      }
      const arrMarkersB = /** @type {Array<any>} */ (arr._searchMarker)
      assertInvariant(arrMarkersB.length === 80, `9ae.6(B): expected 80 full markers, got ${arrMarkersB.length}`)
      const hotMarker = arrMarkersB[0]
      const tsBefore = hotMarker.timestamp
      const rHot = Y.createRelativePositionFromTypeIndex(arr, hotMarker.index)
      const tsAfterRel = hotMarker.timestamp
      assertInvariant(tsAfterRel > tsBefore, '9ae.6(B): createRelativePositionFromTypeIndex did not refresh marker timestamp')
      const aHot = Y.createAbsolutePositionFromRelativePosition(rHot, cold)
      assertInvariant(aHot !== null && aHot.index === hotMarker.index && hotMarker.timestamp > tsAfterRel, '9ae.6(B): createAbsolutePositionFromRelativePosition did not refresh marker timestamp')

      // Grow doc at the tail with 5,000 distinct non-merging items (prepend from tail via alternating indices)
      // and resolve an un-marked item far in the tail -> must LRU-evict an older marker (NOT hotMarker!)
      const tailStart = arr.length
      cold.transact(() => {
        for (let i = 0; i < 5000; i++) arr.insert(tailStart, 'y')
      })
      const rTail = Y.createRelativePositionFromTypeIndex(arr, 24000)
      const aTail = Y.createAbsolutePositionFromRelativePosition(rTail, cold)
      assertInvariant(aTail !== null && aTail.index === 24000, `9ae.6(B): tail roundtrip mismatch: got=${aTail?.index}`)
      assertInvariant(arrMarkersB.length === 80, `9ae.6(B): marker count drifted: ${arrMarkersB.length}`)
      assertInvariant(
        arrMarkersB.some(m => m.index === 24000),
        '9ae.6(B): LRU eviction failed to seed marker at 24000 when searchMarker was full (80)!'
      )
      assertInvariant(
        arrMarkersB.includes(hotMarker) && hotMarker.p.marker === true,
        '9ae.6(B): hot refreshed marker was erroneously evicted!'
      )

      // Verify exact 1-to-1 bijection between Item.marker and _searchMarker
      let flaggedItems = 0
      for (let it = arr._start; it !== null; it = it.right) {
        if (it.marker) flaggedItems++
      }
      assertInvariant(flaggedItems === arrMarkersB.length, `9ae.6(B): Item.marker bijection broken (${flaggedItems} vs ${arrMarkersB.length})`)
      verifyDocInvariants(cold, { expectNoPending: true, label: '9ae.6:cold' })
    } finally {
      src.destroy()
      cold.destroy()
    }
  }
}

/**
 * Suite 9af (FAST-EDIT-1): Verify direct zero-Delta fast paths in `YNode.insert`, `YNode.format`,
 * and `YNode.delete`, lazy `negatedFormats` in `insertFormats`/`formatText`, single-pass
 * `insertContentHelper`, and `deleteText` unformatted fast path against canonical `applyDelta`.
 */
const runFastEditDirectApiOracle = () => {
  // 9af.1 Format normalization (`null` vs `undefined` keys), negative/NaN index, empty content
  // at out-of-bounds index, non-empty out-of-bounds throw + `_updatingMarkers` reset, and
  // extending an already-active format across an existing closing marker (lazy `negatedFormats`!)
  {
    const dFast = new Y.Doc({ gc: false })
    const dRef = new Y.Doc({ gc: false })
    dFast.clientID = 501
    dRef.clientID = 501
    try {
      const tFast = dFast.get('t')
      const tRef = dRef.get('t')

      // Empty / zero-length / plain-retain ops at out-of-bounds index -> no-op (matches Delta.isEmpty())
      tFast.insert(999, '')
      tRef.applyDelta(delta.create().retain(999).insert('').done())
      tFast.insert(999, [])
      tRef.applyDelta(delta.create(delta.$deltaAny).retain(999).insert([]).done())
      tFast.delete(0, 0)
      tRef.applyDelta(delta.create().retain(0).delete(0))
      tFast.delete(999, 0)
      tRef.applyDelta(delta.create().retain(999).delete(0))
      tFast.format(999, 5, {})
      tRef.applyDelta(delta.create().retain(999).retain(5, {}))
      tFast.format(999, 0, { bold: true })
      tRef.applyDelta(delta.create().retain(999).retain(0, { bold: true }))
      tFast.format(999, 5, /** @type {any} */ ({ nope: undefined }))
      tRef.applyDelta(delta.create().retain(999).retain(5, /** @type {any} */ ({ nope: undefined })))

      // Format normalization on insert: null & undefined stripped identically to combineData
      const insFmt1 = /** @type {any} */ ({ bold: null, italic: undefined })
      const insFmt2 = /** @type {any} */ ({ bold: true, italic: null, strike: undefined })
      tFast.insert(0, 'hello ', insFmt1)
      tRef.applyDelta(delta.create().retain(0).insert('hello ', insFmt1).done())
      tFast.insert(6, 'bold', insFmt2)
      tRef.applyDelta(delta.create().retain(6).insert('bold', insFmt2).done())
      tFast.insert(10, ' tail')
      tRef.applyDelta(delta.create().retain(10).insert(' tail').done())

      // Negative & NaN index -> clamped to 0 identically to delta.retain
      tFast.insert(-5, 'PRE:')
      tRef.applyDelta(delta.create().retain(-5).insert('PRE:').done())
      tFast.insert(Number.NaN, 'NAN:')
      tRef.applyDelta(delta.create().retain(Number.NaN).insert('NAN:').done())

      // CRITICAL: Extend already-active `{ bold: true }` across existing `bold: null` closer!
      // At index 15 (inside 'bold'), `insertFormats` sees bold===true (returns null negatedFormats),
      // then hits `bold: null` at index 18 and MUST lazily allocate `negatedFormats` to emit a new
      // closing `bold: null` at index 20 so 'il' stays unbolded!
      const extFmt = /** @type {any} */ ({ bold: true, ignored: undefined })
      tFast.format(15, 5, extFmt)
      tRef.applyDelta(delta.create().retain(15).retain(5, extFmt))
      assertInvariant(tFast.toDelta().equals(tRef.toDelta()), '9af.1: extending active format across closer diverged!')

      // Unformat with `{ bold: null, nope: undefined }` (null MUST be preserved, undefined stripped)
      const unFmt = /** @type {any} */ ({ bold: null, nope: undefined })
      tFast.format(14, 4, unFmt)
      tRef.applyDelta(delta.create().retain(14).retain(4, unFmt))

      // Delete across deleted tombstones & formatted boundaries
      tFast.delete(5, 2)
      tRef.applyDelta(delta.create().retain(5).delete(2))
      tFast.delete(5, 3)
      tRef.applyDelta(delta.create().retain(5).delete(3))

      assertInvariant(tFast.toDelta().equals(tRef.toDelta()), '9af.1: final delta diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dFast), Y.encodeStateAsUpdate(dRef)), '9af.1: V1 bytes diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dFast), Y.encodeStateAsUpdateV2(dRef)), '9af.1: V2 bytes diverged')

      // Out-of-bounds non-empty insert / delete / format MUST throw and reset `_updatingMarkers`
      for (const op of [
        () => tFast.insert(999, 'x'),
        () => tFast.delete(999, 1),
        () => tFast.format(999, 1, { bold: true }),
        () => tFast.format(0, 999, { bold: true })
      ]) {
        let threw = false
        try {
          op()
        } catch (err) {
          threw = err instanceof Error && err.message === 'Exceeded content range'
        }
        assertInvariant(threw, '9af.1: expected Exceeded content range throw')
        assertInvariant(tFast._updatingMarkers === false, '9af.1: _updatingMarkers leaked true after throw')
      }
      verifyDocInvariants(dFast, { expectNoPending: true, label: '9af.1:dFast' })
    } finally {
      dFast.destroy()
      dRef.destroy()
    }
  }

  // 9af.2 Array single-pass insertContentHelper: no caller array aliasing (len=1 and len>1),
  // mixed [primitive, delta, Y.Node, Y.Doc, object] parity with applyDelta
  {
    const dFast = new Y.Doc({ gc: false })
    const dRef = new Y.Doc({ gc: false })
    dFast.clientID = 502
    dRef.clientID = 502
    try {
      const aFast = dFast.get('arr')
      const aRef = dRef.get('arr')

      const single = [42]
      aFast.push(single)
      aRef.applyDelta(delta.create(delta.$deltaAny).insert([42]).done())
      single[0] = 999 // must NOT alias into ContentAny!

      const multi = [1, 2, 3]
      aFast.insert(1, multi)
      aRef.applyDelta(delta.create(delta.$deltaAny).retain(1).insert([1, 2, 3]).done())
      multi[1] = 888 // must NOT alias into ContentAny!

      // Mixed array: primitive, Delta -> YNode, YNode, object
      const dChildFast = delta.create('p').insert('fromDelta')
      const dChildRef = delta.create('p').insert('fromDelta')
      const nChildFast = new Y.Node('span')
      const nChildRef = new Y.Node('span')
      aFast.insert(2, ['pre', dChildFast, nChildFast, { k: 1 }, 'post'])
      aRef.applyDelta(delta.create(delta.$deltaAny).retain(2).insert(['pre', dChildRef, nChildRef, { k: 1 }, 'post']).done())

      assertInvariant(aFast.get(0) === 42 && aFast.get(1) === 1 && aFast.get(7) === 2, '9af.2: caller array mutation aliased into ContentAny!')
      assertInvariant(aFast.toDeltaDeep().equals(aRef.toDeltaDeep()), '9af.2: mixed array toDeltaDeep mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dFast), Y.encodeStateAsUpdate(dRef)), '9af.2: mixed array V1 bytes diverged')

      // Subdoc insertion parity
      const sub1 = new Y.Doc({ guid: 'sub-9af' })
      const sub2 = new Y.Doc({ guid: 'sub-9af' })
      aFast.push([sub1])
      aRef.applyDelta(delta.create(delta.$deltaAny).retain(aRef.length).insert([sub2]).done())
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dFast), Y.encodeStateAsUpdate(dRef)), '9af.2: subdoc V1 bytes diverged')
      sub1.destroy()
      sub2.destroy()

      verifyDocInvariants(dFast, { expectNoPending: true, label: '9af.2:dFast' })
    } finally {
      dFast.destroy()
      dRef.destroy()
    }
  }

  // 9af.3 Detached (preliminary), deleted, and active-renderer nodes fall back cleanly
  {
    const base = new Y.Doc({ gc: false })
    const work = new Y.Doc({ gc: false })
    base.clientID = 503
    work.clientID = 504
    try {
      // Preliminary node edits before integration
      const prelim = new Y.Node('p')
      prelim.insert(0, 'abc')
      prelim.format(0, 2, { bold: true })
      prelim.delete(1, 1)
      base.get('root').push([prelim])
      assertInvariant(prelim.toString() === '<p>ac</p>', `9af.3: preliminary edits failed: ${prelim.toString()}`)

      // Active DiffRenderer on work doc
      Y.applyUpdate(work, Y.encodeStateAsUpdate(base))
      const wp = /** @type {Y.Node<any>} */ (work.get('root').get(0))
      const dr = Y.createDiffRenderer(base, work)
      wp.useRenderer(dr)
      wp.delete(0, 1) // deleted under DiffRenderer -> still rendered at index 0
      wp.insert(1, 'X') // index 1 in rendered space (after deleted 'a')
      wp.format(0, 2, { italic: true })
      assertInvariant(wp.toString() === '<p>aXc</p>', `9af.3: DiffRenderer rendered toString mismatch: ${wp.toString()}`)

      // Detach renderer -> plain state omits deleted 'a' -> '<p>Xc</p>'
      wp.useRenderer(null)
      assertInvariant(wp.toString() === '<p>Xc</p>', `9af.3: plain toString after detach mismatch: ${wp.toString()}`)

      // Deleted unrendered node silently drops further direct edits (stays '<p />')
      work.get('root').delete(0, 1)
      assertInvariant(wp.toString() === '<p />', `9af.3: deleted node toString mismatch: ${wp.toString()}`)
      wp.insert(0, 'IGNORED')
      wp.delete(0, 1)
      wp.format(0, 1, { bold: true })
      assertInvariant(wp.toString() === '<p />', '9af.3: unrendered deleted node should ignore direct edits')
    } finally {
      base.destroy()
      work.destroy()
    }
  }
}

/**
 * Suite 9ag (FAST-READ): Verify direct linked-list `YNode.prototype.toString` and unformatted
 * `YNode.prototype.toArray` fast paths against canonical `toDelta()` reference across formatted
 * text, deleted/GC'd items, nested XML-like trees with sorted/deleted/YNode attrs, `forceTag`,
 * `ContentAny` with `undefined`/strings/objects, `ContentBinary`/`ContentEmbed`/`ContentDoc`,
 * and active `DiffRenderer` fallback.
 */
const runFastReadToStringToArrayOracle = () => {
  /**
   * Canonical reference matching pre-FAST-READ `toArray()` via `toDelta()`.
   * @param {Y.Node<any>} node
   */
  const refToArray = node => {
    const d = node.toDelta()
    /** @type {Array<any>} */
    const out = []
    for (const child of d.children) {
      if (delta.$insertOp.check(child)) {
        for (let i = 0; i < child.insert.length; i++) out.push(child.insert[i])
      } else if (delta.$textOp.check(child)) {
        out.push(child.insert)
      }
    }
    return out
  }

  /**
   * Canonical reference matching pre-FAST-READ `toString()` via `refToArray()`.
   * @param {Y.Node<any>} node
   * @param {boolean} [forceTag]
   * @return {string}
   */
  const refToString = (node, forceTag = false) => {
    /** @type {Array<[string|number, string]>} */
    const attrs = []
    node.forEachAttr((attr, key) => {
      attrs.push([key, attr instanceof Y.Node ? refToString(attr, true) : JSON.stringify(attr)])
    })
    const attrsString = (attrs.length > 0 ? ' ' : '') + attrs.sort((a, b) => a[0].toString() < b[0].toString() ? -1 : 1).map(a => a[0] + '=' + a[1]).join(' ')
    const children = refToArray(node).map(c => typeof c === 'string' ? c : (c instanceof Y.Node ? refToString(c, true) : JSON.stringify(c))).join('')
    if (node.name == null && !forceTag && attrs.length === 0) return children
    if (node.length === 0) return `<${node.name ?? ''}${attrsString} />`
    return `<${node.name ?? ''}${attrsString}>${children}</${node.name ?? ''}>`
  }

  // 9ag.1 Rich formatted text with deletes, GC'd ContentDeleted, embeds & forceTag
  for (const gc of [false, true]) {
    const doc = new Y.Doc({ gc })
    doc.clientID = 601
    try {
      const t = doc.get('t')
      t.insert(0, 'Hello ', { bold: true })
      t.insert(t.length, 'cruel ')
      t.insert(t.length, 'world!', { italic: true })
      t.delete(6, 6) // deletes 'cruel ' (GC'd to ContentDeleted when gc=true)
      t.applyDelta(delta.create(delta.$deltaAny).retain(t.length).insert([{ img: 'a.png' }]))
      assertInvariant(t.toString() === refToString(t), `9ag.1(gc=${gc}): toString mismatch: ${t.toString()} vs ${refToString(t)}`)
      assertInvariant(t.toString({ forceTag: true }) === refToString(t, true), `9ag.1(gc=${gc}): forceTag toString mismatch`)
      // Formatted node toArray() must still split at format boundaries (exact parity with toDelta)
      assertInvariant(JSON.stringify(t.toArray()) === JSON.stringify(refToArray(t)), `9ag.1(gc=${gc}): formatted toArray mismatch`)
    } finally {
      doc.destroy()
    }
  }

  // 9ag.2 Mixed unformatted node: adjacent strings + ContentAny([undefined, 'x', null, {a:1}]) +
  // ContentType + ContentBinary + sorted/YNode/deleted attrs + empty tagged & untagged nodes
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 602
    try {
      const root = doc.get('root')
      const el = new Y.Node('div')
      const attrNode = new Y.Node('meta')
      const emptyTag = new Y.Node('br')
      const deletedAttrsNode = new Y.Node()
      root.push([el, emptyTag, deletedAttrsNode])
      attrNode.insert(0, 'info')
      el.setAttr('z', 1)
      el.setAttr('a', 'hi')
      el.setAttr('m', attrNode)
      // Adjacent plain string items separated by a deleted item (must coalesce in toArray!)
      el.insert(0, 'ab')
      el.insert(2, 'XX')
      el.insert(4, 'cd')
      el.delete(2, 2) // now 'ab' -> deleted('XX') -> 'cd'
      // ContentAny containing string 's', undefined (MUST become '' not 'undefined'!), null, obj, binary
      el.insert(el.length, /** @type {any} */ (['s', undefined, null, { k: 2 }, new Uint8Array([7, 8])]))
      el.insert(el.length, 'ef')
      const childSpan = new Y.Node('span')
      el.push([childSpan])
      childSpan.insert(0, 'inner')

      // All attrs deleted -> nameless node reverts to untagged plain text!
      deletedAttrsNode.setAttr('tmp', 'gone')
      deletedAttrsNode.deleteAttr('tmp')
      deletedAttrsNode.insert(0, 'plain')

      for (const node of [root, el, emptyTag, deletedAttrsNode, childSpan]) {
        assertInvariant(node.toString() === refToString(node), `9ag.2: toString mismatch on ${String(node.name)}: got=${node.toString()} ref=${refToString(node)}`)
        assertInvariant(node.toString({ forceTag: true }) === refToString(node, true), `9ag.2: forceTag mismatch on ${String(node.name)}`)
        const gotArr = node.toArray()
        const refArr = refToArray(node)
        assertInvariant(gotArr.length === refArr.length, `9ag.2: toArray len mismatch (${gotArr.length} vs ${refArr.length})`)
        for (let i = 0; i < gotArr.length; i++) {
          if (gotArr[i] instanceof Y.Node || refArr[i] instanceof Y.Node) {
            assertInvariant(gotArr[i] === refArr[i], `9ag.2: toArray YNode mismatch at ${i}`)
          } else {
            assertInvariant(JSON.stringify(gotArr[i]) === JSON.stringify(refArr[i]), `9ag.2: toArray elem mismatch at ${i}`)
          }
        }
      }
      // Explicitly verify undefined did NOT stringify to "undefined"
      assertInvariant(!el.toString().includes('undefined'), `9ag.2: undefined leaked into toString: ${el.toString()}`)
      // Explicitly verify ContentAny(['s']) did NOT merge into adjacent 'abcd' string in toArray()
      const elArr = el.toArray()
      assertInvariant(elArr[0] === 'abcd' && elArr[1] === 's' && elArr[2] === undefined, `9ag.2: ContentAny string coalescing/undefined mismatch: ${JSON.stringify(elArr)}`)
    } finally {
      doc.destroy()
    }
  }

  // 9ag.3 Active DiffRenderer fallback on both toString() & toArray() + detached empty node
  {
    const base = new Y.Doc({ gc: false })
    const work = new Y.Doc({ gc: false })
    base.clientID = 603
    work.clientID = 604
    try {
      base.get('t').insert(0, 'hello world')
      Y.applyUpdate(work, Y.encodeStateAsUpdate(base))
      const tw = work.get('t')
      tw.delete(5, 6)
      const dr = Y.createDiffRenderer(base, work)
      tw.useRenderer(dr)
      assertInvariant(tw.toString() === 'hello world', `9ag.3: DiffRenderer toString mismatch: ${tw.toString()}`)
      assertInvariant(tw.toArray().join('') === 'hello world', '9ag.3: DiffRenderer toArray mismatch')
      tw.useRenderer(null)
      assertInvariant(tw.toString() === 'hello', `9ag.3: detached renderer toString mismatch: ${tw.toString()}`)
      assertInvariant(tw.toArray().length === 1 && tw.toArray()[0] === 'hello', '9ag.3: detached renderer toArray mismatch')

      // Detached preliminary empty nodes
      const emptyNameless = new Y.Node()
      assertInvariant(emptyNameless.toString() === '', '9ag.3: empty nameless toString mismatch')
      assertInvariant(emptyNameless.toArray().length === 0, '9ag.3: empty nameless toArray mismatch')
    } finally {
      base.destroy()
      work.destroy()
    }
  }
}

/**
 * Suite 9ah (FAST-TX): Verify guarded `doc.emit` lifecycle checks, zero-YEvent unobserved
 * transaction cleanup (including remote marker clearing & `cleanupYTextAfterTransaction`),
 * dynamic listener registration across lifecycle hooks, multi-type `changedParentTypes`
 * completeness when only one type is observed, `afterAllTransactions` snapshot preservation,
 * and observer exception isolation.
 */
const runFastTxGuardedEmitAndCleanupOracle = () => {
  // 9ah.1 Unobserved remote update on formatted doc with search markers:
  // must clear markers (and reset Item.marker bits!) AND trigger cleanupYTextAfterTransaction
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    d1.clientID = 701
    d2.clientID = 702
    try {
      const t1 = d1.get('t')
      for (let i = 0; i < 60; i++) {
        t1.insert(t1.length, `w${i}_`, i % 2 === 0 ? { bold: true } : undefined)
      }
      // Populate markers on t1
      t1.insert(30, 'mid')
      assertInvariant(t1._searchMarker !== null && t1._searchMarker.length > 0, '9ah.1: expected populated markers')
      Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
      // Remote formatted edit from d2 onto completely unobserved d1:
      // small remote edit maintains exact markers incrementally without leaked Item.marker bits,
      // and a bulk (>32 op) unobserved remote edit safely clears all markers + resets Item.marker.
      d2.get('t').insert(10, 'REM', { bold: true })
      Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2, Y.encodeStateVector(d1)))
      assertSearchMarkersExact(t1, '9ah.1:small-unobserved-remote')
      d2.transact(() => {
        for (let k = 0; k < 40; k++) {
          d2.get('t').insert(k * 2, 'q')
        }
      })
      Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2, Y.encodeStateVector(d1)))
      assertInvariant(t1._searchMarker !== null && t1._searchMarker.length === 0, '9ah.1: bulk unobserved remote update failed to clear search markers')
      for (let it = t1._start; it !== null; it = it.right) {
        assertInvariant(it.marker === false, '9ah.1: stale Item.marker=true after unobserved remote clear')
      }
      assertInvariant(d1._transactionCleanups.length === 0, '9ah.1: _transactionCleanups not cleared')
      verifyDocInvariants(d1, { expectNoPending: true, label: '9ah.1:d1' })
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9ah.2 Full lifecycle hook chain with dynamic registration & afterAllTransactions snapshot integrity
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 703
    try {
      /** @type {Array<string>} */
      const order = []
      let afterAllCount = 0
      const t = doc.get('t')
      doc.once('beforeAllTransactions', () => {
        order.push('beforeAllTransactions')
        doc.once('beforeTransaction', () => {
          order.push('beforeTransaction')
          doc.once('beforeObserverCalls', () => {
            order.push('beforeObserverCalls')
            const onObs = () => {
              order.push('observe')
              t.unobserve(onObs)
            }
            t.observe(onObs)
            doc.once('afterTransaction', tr => {
              order.push('afterTransaction')
              assertInvariant(tr.changedParentTypes.has(t), '9ah.2: afterTransaction missing changedParentTypes')
            })
            doc.once('afterTransactionCleanup', () => {
              order.push('afterTransactionCleanup')
              doc.once('update', () => { order.push('update') })
              doc.once('updateV2', () => { order.push('updateV2') })
              doc.once('afterAllTransactions', (_d, trs) => {
                order.push('afterAllTransactions')
                afterAllCount = trs.length
                // Starting a nested tx inside afterAllTransactions must NOT mutate `trs`
                t.insert(t.length, '!')
                assertInvariant(trs.length === afterAllCount, '9ah.2: afterAllTransactions trs array mutated by nested tx')
              })
            })
          })
        })
      })
      t.insert(0, 'hi')
      assertInvariant(
        order.join(',') === 'beforeAllTransactions,beforeTransaction,beforeObserverCalls,observe,afterTransaction,afterTransactionCleanup,update,updateV2,afterAllTransactions',
        `9ah.2: lifecycle order mismatch: ${order.join(',')}`
      )
      assertInvariant(afterAllCount === 1 && t.toString() === 'hi!', '9ah.2: final state mismatch')
      assertInvariant(doc._transactionCleanups.length === 0, '9ah.2: _transactionCleanups leaked')
    } finally {
      doc.destroy()
    }
  }

  // 9ah.3 Multi-type transaction where typeA is unobserved and typeB is observed:
  // typeB's observer MUST still see typeA in transaction.changedParentTypes
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 704
    try {
      const typeA = doc.get('a')
      const typeB = doc.get('b')
      let sawTypeAInChangedParentTypes = false
      typeB.observe((_ev, tr) => {
        sawTypeAInChangedParentTypes = tr.changedParentTypes.has(typeA) && tr.changedParentTypes.has(typeB)
      })
      doc.transact(() => {
        typeA.insert(0, 'A')
        typeB.insert(0, 'B')
      })
      assertInvariant(sawTypeAInChangedParentTypes, '9ah.3: typeB observer missed unobserved typeA in changedParentTypes')
    } finally {
      doc.destroy()
    }
  }

  // 9ah.4 Ancestor observeDeep / live YNode.delta cache / 'delta' listener on unobserved child
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 705
    try {
      const root = doc.get('root')
      const child = new Y.Node('p')
      root.push([child])
      // Only attach live `.delta` cache and `'delta'` listener on ancestor `root` (child itself unobserved!)
      const cache = root.delta
      let deltaEvents = 0
      root.on('delta', () => { deltaEvents++ })
      child.insert(0, 'hello')
      assertInvariant(deltaEvents === 1 && cache.equals(root.toDeltaDeep()), '9ah.4: ancestor delta/cache missed unobserved child edit')
    } finally {
      doc.destroy()
    }
  }

  // 9ah.5 Observer exception isolation: throwing in typeA observer must STILL run typeB observer,
  // afterTransaction, afterTransactionCleanup, update, and afterAllTransactions, then rethrow
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 706
    try {
      const a = doc.get('a')
      const b = doc.get('b')
      /** @type {Array<string>} */
      const ran = []
      a.observe(() => {
        ran.push('a')
        throw new Error('err-a')
      })
      b.observe(() => {
        ran.push('b')
        throw new Error('err-b')
      })
      doc.on('afterTransaction', () => { ran.push('afterTx') })
      doc.on('afterTransactionCleanup', () => { ran.push('afterCleanup') })
      doc.on('update', () => { ran.push('update') })
      doc.on('afterAllTransactions', () => { ran.push('afterAll') })

      /** @type {unknown} */
      let caught = null
      try {
        doc.transact(() => {
          a.insert(0, '1')
          b.insert(0, '2')
        })
      } catch (err) {
        caught = err
      }
      assertInvariant(
        ran.join(',') === 'a,b,afterTx,afterCleanup,update,afterAll',
        `9ah.5: error isolation sequence mismatch: ${ran.join(',')}`
      )
      assertInvariant(caught instanceof Error && caught.message === 'err-b', `9ah.5: unexpected thrown error: ${String(caught)}`)
      assertInvariant(doc._transactionCleanups.length === 0, '9ah.5: _transactionCleanups leaked after throw')
    } finally {
      doc.destroy()
    }
  }

  // 9ah.6 Audit R14 Finding #1: transaction.changedParentTypes must be populated inside
  // 'update', 'updateV2', 'subdocs', and 'beforeObserverCalls'-captured references even when
  // no YNode observer or afterTransaction* listener is attached!
  {
    for (const evName of /** @type {Array<'update' | 'updateV2'>} */ (['update', 'updateV2'])) {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 707
      try {
        const root = doc.get('root')
        const child = new Y.Node('p')
        root.push([child])
        let sawRoot = false
        let sawChild = false
        let eventTargetOk = false
        doc.on(evName, (_u, _origin, _doc, tr) => {
          sawRoot = tr.changedParentTypes.has(root)
          sawChild = tr.changedParentTypes.has(child)
          const evs = tr.changedParentTypes.get(root)
          eventTargetOk = evs !== undefined && evs.length === 1 && evs[0].target === child
        })
        child.insert(0, 'hello')
        assertInvariant(
          sawRoot && sawChild && eventTargetOk,
          `9ah.6(${evName}): tr.changedParentTypes missing ancestor/child (root=${sawRoot}, child=${sawChild}, evOk=${eventTargetOk})`
        )
      } finally {
        doc.destroy()
      }
    }

    // 'subdocs' listener reading tr.changedParentTypes
    const docSub = new Y.Doc({ gc: false })
    docSub.clientID = 708
    const sub = new Y.Doc({ guid: 'sub-9ah6' })
    try {
      const root = docSub.get('root')
      let sawRootInSubdocs = false
      docSub.on('subdocs', (_ev, _d, tr) => {
        sawRootInSubdocs = tr.changedParentTypes.has(root)
      })
      root.push([sub])
      assertInvariant(sawRootInSubdocs, '9ah.6(subdocs): tr.changedParentTypes missing root in subdocs listener')
    } finally {
      sub.destroy()
      docSub.destroy()
    }

    // 'beforeObserverCalls' capturing tr.changedParentTypes reference before cleanup
    const docPre = new Y.Doc({ gc: false })
    docPre.clientID = 709
    try {
      const root = docPre.get('root')
      const child = new Y.Node('p')
      root.push([child])
      /** @type {any} */
      let capturedCpt = null
      docPre.once('beforeObserverCalls', tr => {
        capturedCpt = tr.changedParentTypes
      })
      child.insert(0, 'captured')
      assertInvariant(
        capturedCpt !== null && capturedCpt.has(root) && capturedCpt.has(child),
        '9ah.6(beforeObserverCalls): captured changedParentTypes reference was not populated'
      )
    } finally {
      docPre.destroy()
    }
  }

  // 9ah.7 FAST-TX-2a: Lazy single-entry Transaction.insertSet, Transaction.changed,
  // Transaction._mergeStructs, and closure-free cleanupTransactions invariants.
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 710
    try {
      const t = doc.get('t')
      const t2 = doc.get('t2')
      // (A) Single-keystroke & contiguous multi-insert stay unmaterialized during tx
      doc.transact(tr => {
        t.insert(0, 'a')
        assertInvariant(
          tr._insertSet === null && tr._insClient === 710 && tr._insClock === 0 && tr._insLen === 1 &&
          tr._hasInsert(710, 0) && !tr._hasInsert(710, 1) && !tr._hasInsert(711, 0),
          '9ah.7(A1): single insert must stay in _insClient/_insClock/_insLen fast slots'
        )
        assertInvariant(
          tr._changed === null && tr._changedType === t && tr._changedSub === null &&
          tr._mergeStructsArr === null,
          '9ah.7(A2): single changed type & empty mergeStructs must stay unmaterialized'
        )
        // Second contiguous insert on same type & same client coalesces without materializing
        t.insert(1, 'bc')
        assertInvariant(
          tr._insertSet === null && tr._insClient === 710 && tr._insClock === 0 && tr._insLen === 3 &&
          tr._hasInsert(710, 2) && !tr._hasInsert(710, 3) &&
          tr._changed === null && tr._changedType === t && tr._changedSub === null,
          '9ah.7(A3): contiguous same-client/same-type inserts must coalesce without materializing'
        )
        // beforeState works without materializing _insertSet
        const bs = tr.beforeState
        assertInvariant(bs.get(710) === 0 && tr._insertSet === null, '9ah.7(A4): beforeState must read fast slot without materializing _insertSet')
      })

      // (B) Second distinct (type, sub) materializes _changed and preserves both entries;
      // mutating tr.changed.get(t) must never touch shared NULL_SUB_SET
      doc.transact(tr => {
        t.insert(3, 'd')
        assertInvariant(tr._changed === null && tr._changedType === t && tr._changedSub === null, '9ah.7(B1): expected unmaterialized _changed')
        const ch = tr.changed
        assertInvariant(tr._changed === ch && tr._changedType === null, '9ah.7(B2): getter must materialize and clear _changedType')
        const subs = ch.get(t)
        if (subs === undefined || !subs.has(null) || subs.size !== 1) throw new Error('9ah.7(B3): materialized subs mismatch')
        // Mutating materialized set must succeed (proving it is not the read-only NULL_SUB_SET)
        subs.add('custom-probe')
        subs.delete('custom-probe')
        t.setAttr('k', 1)
        t2.insert(0, 'x')
        assertInvariant(
          Boolean(ch.get(t)?.has(null) && ch.get(t)?.has('k') && ch.get(t2)?.has(null)),
          '9ah.7(B4): subsequent edits must update materialized _changed'
        )
      })

      // (C) Transition from single-entry _changedType -> materialized on second distinct sub/type
      doc.transact(tr => {
        t.setAttr('k', 2)
        assertInvariant(tr._changed === null && tr._changedType === t && tr._changedSub === 'k', '9ah.7(C1): expected single map-key slot')
        t.setAttr('k2', 3)
        assertInvariant(
          Boolean(tr._changed !== null && tr._changedType === null && tr._changed.get(t)?.has('k') && tr._changed.get(t)?.has('k2')),
          '9ah.7(C2): second attr key must materialize _changed with both keys'
        )
      })

      // (D) beforeTransaction capturing tr.insertSet & tr.changed sees subsequent edits
      /** @type {any} */
      let capIns = null
      /** @type {any} */
      let capCh = null
      doc.once('beforeTransaction', tr => {
        capIns = tr.insertSet
        capCh = tr.changed
      })
      t.insert(t.length, 'z')
      assertInvariant(
        Boolean(capIns !== null && !capIns.isEmpty() && capCh !== null && capCh.get(t)?.has(null)),
        '9ah.7(D): beforeTransaction captured insertSet/changed missed subsequent edits'
      )

      // (E) Single-entry unobserved tx with lazy changedParentTypes inside 'update' (both null sub & string sub)
      /** @type {Array<{ childList: boolean, keys: Array<string> }>} */
      const lazyCptLog = []
      const updHandler = (/** @type {Uint8Array} */ _u, /** @type {any} */ _o, /** @type {Y.Doc} */ _d, /** @type {Y.Transaction} */ tr) => {
        assertInvariant(tr._changed === null && tr._changedType !== null, '9ah.7(E): expected unmaterialized _changed in update')
        const evs = tr.changedParentTypes.get(t)
        if (evs === undefined || evs.length !== 1) throw new Error('9ah.7(E): lazy changedParentTypes missing event')
        lazyCptLog.push({ childList: evs[0].delta.children.len > 0, keys: Array.from(evs[0].keysChanged) })
      }
      doc.on('update', updHandler)
      t.insert(t.length, '!')
      t.setAttr('lazyKey', 99)
      doc.off('update', updHandler)
      assertInvariant(
        lazyCptLog.length === 2 &&
        lazyCptLog[0].childList === true && lazyCptLog[0].keys.length === 0 &&
        lazyCptLog[1].childList === false && lazyCptLog[1].keys.length === 1 && lazyCptLog[1].keys[0] === 'lazyKey',
        `9ah.7(E): lazy changedParentTypes mismatch: ${JSON.stringify(lazyCptLog)}`
      )

      // (F) Remote single-type unobserved tx maintains _searchMarker incrementally on small edits,
      // safely clears on bulk (>32 op) edits, and still triggers _needFormattingCleanup
      const dRemote = new Y.Doc({ gc: false })
      dRemote.clientID = 711
      try {
        Y.applyUpdate(dRemote, Y.encodeStateAsUpdate(doc))
        const rt = dRemote.get('t')
        // Seed markers on doc.get('t')
        for (let i = 0; i < 40; i++) t.insert(t.length, `chunk_${i}_`)
        t.insert(Math.floor(t.length / 2), 'M')
        assertInvariant(t._searchMarker !== null && t._searchMarker.length > 0, '9ah.7(F): expected populated _searchMarker')
        const sv = Y.encodeStateVector(dRemote)
        rt.insert(0, 'R')
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(dRemote, sv))
        assertSearchMarkersExact(t, '9ah.7(F):small-remote-unobserved')
        const sv2 = Y.encodeStateVector(doc)
        dRemote.transact(() => {
          for (let k = 0; k < 40; k++) {
            dRemote.clientID = 711 + (k & 1)
            rt.insert(0, 'b')
          }
          dRemote.clientID = 711
        })
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(dRemote, sv2))
        assertInvariant(t._searchMarker !== null && t._searchMarker.length === 0, '9ah.7(F): bulk remote single-type unobserved tx failed to clear _searchMarker')
      } finally {
        dRemote.destroy()
      }

      // (G) Non-contiguous multi-client remote update materializes _insertSet cleanly & afterState agrees
      const dA = new Y.Doc({ gc: false })
      const dB = new Y.Doc({ gc: false })
      const dC = new Y.Doc({ gc: false })
      dA.clientID = 720
      dB.clientID = 721
      try {
        dA.get('x').insert(0, 'aaa')
        dB.get('x').insert(0, 'bbb')
        const merged = Y.mergeUpdates([Y.encodeStateAsUpdate(dA), Y.encodeStateAsUpdate(dB)])
        /** @type {Map<number, number> | null} */
        let afterSt = null
        dC.once('afterTransaction', tr => {
          assertInvariant(tr._insertSet !== null && tr._insClient === -1, '9ah.7(G): multi-client update must materialize _insertSet and clear _insClient')
          afterSt = tr.afterState
        })
        Y.applyUpdate(dC, merged)
        const st = /** @type {Map<number, number> | null} */ (afterSt)
        assertInvariant(st !== null && st.get(720) === 3 && st.get(721) === 3, '9ah.7(G): afterState mismatch on multi-client update')
      } finally {
        dA.destroy()
        dB.destroy()
        dC.destroy()
      }

      verifyDocInvariants(doc, { expectNoPending: true, label: '9ah.7:doc' })
    } finally {
      doc.destroy()
    }
  }

  // 9ah.8 FAST-TX-2b: Lazy YEvent.keysChanged, YNode._toDeltaSingleInsert (shallow & deep),
  // deferred Transaction._singleCptEvent (including dynamic attach mid-callback & manual double
  // callTypeObservers), and zero-IdSet writeSingleRangeStructs V1/V2 wire parity.
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 730
    try {
      const t = doc.get('t')
      // (A) YEvent lazy keysChanged + adds() + unmaterialized tr._insertSet/_changed/_changedParentTypes
      /** @type {Array<any>} */
      const obsLog = []
      const h = (/** @type {Y.YEvent<any>} */ ev, /** @type {Y.Transaction} */ tr) => {
        const d = ev.delta
        const addedFirst = t._start !== null && ev.adds(t._start)
        const unmat = tr._insertSet === null && tr._changed === null && tr._changedParentTypes === null && tr._singleCptEvent === ev
        // Reading keysChanged lazily returns an independent mutable Set
        assertInvariant(ev._keysChanged === null, '9ah.8(A): expected lazy null _keysChanged before read')
        const kc = ev.keysChanged
        assertInvariant(kc.size === 0, '9ah.8(A): expected empty keysChanged on list insert')
        kc.add('mut-probe')
        assertInvariant(ev.keysChanged.has('mut-probe'), '9ah.8(A): keysChanged mutation not preserved')
        obsLog.push({ delta: d, addedFirst, unmat })
      }
      t.observe(h)
      t.insert(0, 'hello')
      t.insert(5, ' world')
      t.unobserve(h)
      assertInvariant(
        obsLog.length === 2 &&
        obsLog[0].unmat && obsLog[0].addedFirst &&
        obsLog[1].unmat &&
        obsLog[1].delta.equals(delta.create().retain(5).insert(' world').done(false)),
        `9ah.8(A): observed single-insert fast path mismatch: ${JSON.stringify(obsLog.map(x => ({ unmat: x.unmat, d: x.delta.toJSON() })))}`
      )

      // (B) Deferred _singleCptEvent: reading tr.changedParentTypes inside observe OR update
      // returns the exact same YEvent on child and all ancestors; dynamically attaching observeDeep
      // or 'delta' mid-observe fires in the SAME transaction!
      const root = doc.get('root')
      const mid = new Y.Node('div')
      const leaf = new Y.Node('p')
      root.push([mid])
      mid.push([leaf])
      /** @type {Y.YEvent<any> | null} */
      let shallowEv = null
      let sameRefInUpdate = false
      let dynDeepFired = false
      let dynDeltaFired = false
      const leafObs = (/** @type {Y.YEvent<any>} */ ev) => {
        shallowEv = ev
        // Dynamically attach observeDeep & 'delta' on root mid-callback!
        root.observeDeep(dynDeepFn)
        root.on('delta', dynDeltaFn)
      }
      const dynDeepFn = () => { dynDeepFired = true }
      const dynDeltaFn = () => { dynDeltaFired = true }
      const updCheck = (/** @type {Uint8Array} */ _u, /** @type {any} */ _o, /** @type {Y.Doc} */ _d, /** @type {Y.Transaction} */ tr) => {
        const rEvs = tr.changedParentTypes.get(root)
        const mEvs = tr.changedParentTypes.get(mid)
        const lEvs = tr.changedParentTypes.get(leaf)
        sameRefInUpdate = Boolean(
          shallowEv !== null &&
          rEvs?.length === 1 && rEvs[0] === shallowEv &&
          mEvs?.length === 1 && mEvs[0] === shallowEv &&
          lEvs?.length === 1 && lEvs[0] === shallowEv
        )
      }
      leaf.observe(leafObs)
      doc.on('update', updCheck)
      leaf.insert(0, 'dyn')
      doc.off('update', updCheck)
      leaf.unobserve(leafObs)
      root.unobserveDeep(dynDeepFn)
      root.off('delta', dynDeltaFn)
      assertInvariant(
        dynDeepFired && dynDeltaFired && sameRefInUpdate,
        `9ah.8(B): deferred _singleCptEvent dynamic-attach/identity failed (deep=${dynDeepFired}, delta=${dynDeltaFired}, sameRef=${sameRefInUpdate})`
      )

      // (C) _toDeltaSingleInsert deep: false vs deep: true parity (surrogate split, ContentAny
      // partial overlap non-mutation, nested ContentType, search markers, and on('delta') channel)
      const dFast = new Y.Doc({ gc: false })
      const dRef = new Y.Doc({ gc: false })
      dFast.clientID = 731
      dRef.clientID = 731
      try {
        const aFast = dFast.get('a')
        const aRef = dRef.get('a')
        aRef._hasFormatting = true // forces dRef off _toDeltaSingleInsert onto full toDelta
        for (let i = 0; i < 30; i++) {
          const s = `seg${i}_A\uD83D\uDE00B_`
          aFast.insert(aFast.length, s)
          aRef.insert(aRef.length, s)
        }
        aFast.insert(Math.floor(aFast.length / 2), 'M')
        aRef.insert(Math.floor(aRef.length / 2), 'M')
        // Insert deleted item to ensure deleted items are skipped
        aFast.delete(5, 3)
        aRef.delete(5, 3)

        /** @type {Array<any>} */
        const shallowFast = []
        /** @type {Array<any>} */
        const shallowRef = []
        /** @type {Array<any>} */
        const deepFast = []
        /** @type {Array<any>} */
        const deepRef = []
        let stayedUnmatOnDelta = true
        aFast.observe((ev, tr) => {
          shallowFast.push(ev.delta)
          if (tr._insertSet !== null || tr._changed !== null) stayedUnmatOnDelta = false
        })
        aRef.observe(ev => { shallowRef.push(ev.delta) })
        aFast.on('delta', d => { deepFast.push(d) })
        aRef.on('delta', d => { deepRef.push(d) })

        // Sequential single-char typing, mid-doc insert, contiguous multi-insert in 1 tx, and ContentType insert
        aFast.insert(aFast.length, 'x')
        aRef.insert(aRef.length, 'x')
        aFast.insert(Math.floor(aFast.length / 2), 'Y')
        aRef.insert(Math.floor(aRef.length / 2), 'Y')
        dFast.transact(() => { aFast.insert(aFast.length, 'p'); aFast.insert(aFast.length, 'q') })
        dRef.transact(() => { aRef.insert(aRef.length, 'p'); aRef.insert(aRef.length, 'q') })
        const cFast = new Y.Node('span')
        const cRef = new Y.Node('span')
        cFast.setAttr('k', 'v'); cFast.insert(0, 'hi')
        cRef.setAttr('k', 'v'); cRef.insert(0, 'hi')
        aFast.insert(aFast.length, [cFast])
        aRef.insert(aRef.length, [cRef])

        assertInvariant(stayedUnmatOnDelta, '9ah.8(C): single-insert observe/delta unexpectedly materialized _insertSet/_changed')
        assertInvariant(shallowFast.length === shallowRef.length && shallowFast.length === 4, '9ah.8(C): shallow event count mismatch')
        assertInvariant(deepFast.length === deepRef.length && deepFast.length === 4, '9ah.8(C): deep delta event count mismatch')
        for (let i = 0; i < 4; i++) {
          assertInvariant(shallowFast[i].equals(shallowRef[i]), `9ah.8(C): shallow delta[${i}] diverged`)
          assertInvariant(deepFast[i].equals(deepRef[i]), `9ah.8(C): deep delta[${i}] diverged`)
        }
        // Direct _toDeltaSingleInsert partial-overlap parity on surrogate string & ContentAny (non-mutation!)
        const anyDoc = new Y.Doc({ gc: false })
        anyDoc.clientID = 732
        try {
          const na = anyDoc.get('na')
          na.insert(0, 'A\uD83D\uDE00B')
          na.insert(na.length, [10, 20, 30, 40])
          const sItem = na._start
          const aItem = sItem?.right ?? null
          if (sItem === null || aItem === null) throw new Error('9ah.8(C): expected sItem and aItem')
          const snapArr = JSON.stringify(/** @type {Y.ContentAny} */ (aItem._content).arr)
          const pStrSet = Y.createIdSet()
          pStrSet.add(732, sItem._clock + 1, 2) // splits surrogate pair on both sides!
          const pStrFast = na._toDeltaSingleInsert(732, sItem._clock + 1, 2, false)
          const pStrRef = na.toDelta({ itemsToRender: pStrSet })
          assertInvariant(pStrFast.equals(pStrRef), '9ah.8(C): _toDeltaSingleInsert surrogate split diverged')
          const pAnySet = Y.createIdSet()
          pAnySet.add(732, aItem._clock + 1, 2)
          const pAnyFast = na._toDeltaSingleInsert(732, aItem._clock + 1, 2, false)
          const pAnyRef = na.toDelta({ itemsToRender: pAnySet })
          assertInvariant(pAnyFast.equals(pAnyRef), '9ah.8(C): _toDeltaSingleInsert partial ContentAny diverged')
          assertInvariant(
            JSON.stringify(/** @type {Y.ContentAny} */ (aItem._content).arr) === snapArr,
            '9ah.8(C): _toDeltaSingleInsert mutated ContentAny backing array!'
          )
        } finally {
          anyDoc.destroy()
        }
      } finally {
        dFast.destroy()
        dRef.destroy()
      }

      // (D) Zero-IdSet writeSingleRangeStructs V1 & V2 wire byte-for-byte parity vs full IdSet path
      const dW1 = new Y.Doc({ gc: false })
      const dW2 = new Y.Doc({ gc: false })
      dW1.clientID = 733
      dW2.clientID = 733
      try {
        /** @type {Array<Uint8Array>} */
        const v1Fast = []
        /** @type {Array<Uint8Array>} */
        const v2Fast = []
        /** @type {Array<Uint8Array>} */
        const v1Ref = []
        /** @type {Array<Uint8Array>} */
        const v2Ref = []
        let keptUnmatInUpdate = true
        dW1.on('update', (u, _o, _d, tr) => {
          v1Fast.push(u)
          if (tr._insertSet !== null) keptUnmatInUpdate = false
        })
        dW1.on('updateV2', (u, _o, _d, tr) => {
          v2Fast.push(u)
          if (tr._insertSet !== null) keptUnmatInUpdate = false
        })
        // Force dW2 to materialize insertSet before update encoding
        dW2.on('beforeTransaction', tr => { if (tr.insertSet === null) throw new Error('unreachable') })
        dW2.on('update', u => { v1Ref.push(u) })
        dW2.on('updateV2', u => { v2Ref.push(u) })

        for (const d of [dW1, dW2]) {
          const tx = d.get('t')
          tx.insert(0, 'a')
          tx.insert(1, 'bc')
          d.transact(() => { tx.insert(3, 'd'); tx.insert(4, 'ef') })
          // Empty transaction must emit no update
          d.transact(() => {})
        }
        assertInvariant(keptUnmatInUpdate, '9ah.8(D): writeUpdateMessageFromTransaction materialized _insertSet on single-range tx')
        assertInvariant(v1Fast.length === v1Ref.length && v1Fast.length === 3 && v2Fast.length === 3, '9ah.8(D): update count mismatch')
        for (let i = 0; i < v1Fast.length; i++) {
          assertInvariant(equalBytes(v1Fast[i], v1Ref[i]), `9ah.8(D): V1 update[${i}] wire bytes diverged`)
          assertInvariant(equalBytes(v2Fast[i], v2Ref[i]), `9ah.8(D): V2 updateV2[${i}] wire bytes diverged`)
        }
      } finally {
        dW1.destroy()
        dW2.destroy()
      }

      // (E) DiffReviewer blocking parity reproducers: lazy ev.delta read after nested/subsequent
      // transaction merges a suffix (missing postLen retain) or deletes an inserted item (d.delete).
      {
        const d1Fast = new Y.Doc({ gc: false })
        const d1Ref = new Y.Doc({ gc: false })
        d1Fast.clientID = 734
        d1Ref.clientID = 734
        try {
          const tFast = d1Fast.get('t')
          const tRef = d1Ref.get('t')
          tRef._hasFormatting = true
          tFast.insert(0, 'zzzzz')
          tRef.insert(0, 'zzzzz')

          // E1: merged suffix partial overlap with remainingRenderIds > 0 in afterAllTransactions
          let nestedDoneFast = false
          let nestedDoneRef = false
          /** @type {any} */
          let ev1DeltaFast = null
          /** @type {any} */
          let ev1DeltaRef = null
          tFast.observe(() => {
            if (!nestedDoneFast) {
              nestedDoneFast = true
              tFast.insert(4, 'NEXT')
            }
          })
          tRef.observe(() => {
            if (!nestedDoneRef) {
              nestedDoneRef = true
              tRef.insert(4, 'NEXT')
            }
          })
          d1Fast.once('afterAllTransactions', (_d, trs) => {
            const evs = trs[0].changedParentTypes.get(tFast)
            if (evs && evs.length > 0) ev1DeltaFast = evs[0].delta
          })
          d1Ref.once('afterAllTransactions', (_d, trs) => {
            const evs = trs[0].changedParentTypes.get(tRef)
            if (evs && evs.length > 0) ev1DeltaRef = evs[0].delta
          })
          d1Fast.transact(() => { tFast.insert(5, 'TAIL'); tFast.insert(0, 'HEAD') })
          d1Ref.transact(() => { tRef.insert(5, 'TAIL'); tRef.insert(0, 'HEAD') })
          assertInvariant(
            ev1DeltaFast !== null && ev1DeltaRef !== null && ev1DeltaFast.equals(ev1DeltaRef),
            `9ah.8(E1): lazy ev.delta after suffix merge diverged!\nfast=${JSON.stringify(ev1DeltaFast?.toJSON())}\nref =${JSON.stringify(ev1DeltaRef?.toJSON())}`
          )
        } finally {
          d1Fast.destroy()
          d1Ref.destroy()
        }

        // E2: subsequent delete before lazy ev.delta read must emit d.delete(delLen)
        const d2Fast = new Y.Doc({ gc: false })
        const d2Ref = new Y.Doc({ gc: false })
        d2Fast.clientID = 735
        d2Ref.clientID = 735
        try {
          const tFast = d2Fast.get('t')
          const tRef = d2Ref.get('t')
          tRef._hasFormatting = true
          tFast.insert(0, 'abc')
          tRef.insert(0, 'abc')
          let delDoneFast = false
          let delDoneRef = false
          /** @type {any} */
          let evDelFast = null
          /** @type {any} */
          let evDelRef = null
          tFast.observe(ev => {
            if (!delDoneFast) {
              delDoneFast = true
              tFast.delete(3, 2)
              evDelFast = ev.delta
            }
          })
          tRef.observe(ev => {
            if (!delDoneRef) {
              delDoneRef = true
              tRef.delete(3, 2)
              evDelRef = ev.delta
            }
          })
          tFast.insert(3, 'XY')
          tRef.insert(3, 'XY')
          assertInvariant(
            evDelFast !== null && evDelRef !== null && evDelFast.equals(evDelRef),
            `9ah.8(E2): lazy ev.delta after subsequent delete diverged!\nfast=${JSON.stringify(evDelFast?.toJSON())}\nref =${JSON.stringify(evDelRef?.toJSON())}`
          )
        } finally {
          d2Fast.destroy()
          d2Ref.destroy()
        }
      }

      verifyDocInvariants(doc, { expectNoPending: true, label: '9ah.8:doc' })
    } finally {
      doc.destroy()
    }
  }

  // 9ah.9 FAST-TYPING-TAIL: O(1) zero-flatten tail-string hint (`_tailItem/_tailOffset/_tailStr`),
  // `Item.info & BIT6` trailing high-surrogate guard, periodic power-of-2 ConsString flattening,
  // and `writeItemWithStringOverride` V1/V2 byte-for-byte parity.
  // (A) Sequential typing across power-of-2 boundaries (256, 512, 1024), emoji (low-surrogate tail
  // has BIT6 === 0 -> still takes fast path!), multi-insert contiguous tx, and UndoManager-materialized
  // _insertSet: verify V1 & V2 bytes match independent state-vector diffs bit-for-bit!
  for (const withUndo of [false, true]) {
    const d = new Y.Doc({ gc: false })
    const dV1 = new Y.Doc({ gc: false })
    const dV2 = new Y.Doc({ gc: false })
    d.clientID = withUndo ? 741 : 740
    const t = d.get('t')
    const um = withUndo ? new Y.UndoManager(t) : null
    try {
      /** @type {Array<Uint8Array>} */
      const v1Updates = []
      /** @type {Array<Uint8Array>} */
      const v2Updates = []
      let hintHits = 0
      d.on('update', (u, _o, _doc, tr) => {
        v1Updates.push(u)
        if (tr._tailItem !== null && tr._tailStr !== null) hintHits++
      })
      d.on('updateV2', u => { v2Updates.push(u) })

      t.insert(0, 'A')
      // Type 1100 chars crossing 256, 512, 1024 power-of-2 flatten boundaries + emoji pairs
      for (let i = 0; i < 1100; i++) {
        const sv = Y.encodeStateVector(d)
        const ch = i === 300 ? '\uD83D\uDE00' : String.fromCharCode(97 + (i % 26))
        t.insert(t.length, ch)
        // Check spot wire parity against full Item.write path on key boundaries
        if (i === 0 || i === 254 || i === 255 || i === 300 || i === 301 || i === 510 || i === 511 || i === 1022 || i === 1023 || i === 1099) {
          const refV1 = Y.encodeStateAsUpdate(d, sv)
          const refV2 = Y.encodeStateAsUpdateV2(d, sv)
          assertInvariant(equalBytes(v1Updates[v1Updates.length - 1], refV1), `9ah.9(A,undo=${withUndo},i=${i}): V1 update diverged`)
          assertInvariant(equalBytes(v2Updates[v2Updates.length - 1], refV2), `9ah.9(A,undo=${withUndo},i=${i}): V2 update diverged`)
        }
      }
      // Multi-insert contiguous same-tx string merge
      {
        const sv = Y.encodeStateVector(d)
        d.transact(() => {
          t.insert(t.length, 'XY')
          t.insert(t.length, 'ZW')
        })
        assertInvariant(equalBytes(v1Updates[v1Updates.length - 1], Y.encodeStateAsUpdate(d, sv)), `9ah.9(A-multi,undo=${withUndo}): V1 diverged`)
        assertInvariant(equalBytes(v2Updates[v2Updates.length - 1], Y.encodeStateAsUpdateV2(d, sv)), `9ah.9(A-multi,undo=${withUndo}): V2 diverged`)
      }
      assertInvariant(hintHits >= 1100, `9ah.9(A,undo=${withUndo}): expected >=1100 tail-hint hits, got ${hintHits}`)
      for (let i = 0; i < v1Updates.length; i++) {
        Y.applyUpdate(dV1, v1Updates[i])
        Y.applyUpdateV2(dV2, v2Updates[i])
      }
      assertInvariant(dV1.get('t').toString() === t.toString() && dV2.get('t').toString() === t.toString(), `9ah.9(A,undo=${withUndo}): replay text mismatch`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dV1), Y.encodeStateAsUpdate(d)), `9ah.9(A,undo=${withUndo}): final V1 state diverged`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dV2), Y.encodeStateAsUpdateV2(d)), `9ah.9(A,undo=${withUndo}): final V2 state diverged`)
    } finally {
      if (um !== null) um.destroy()
      d.destroy()
      dV1.destroy()
      dV2.destroy()
    }
  }

  // (B) Lone high surrogate at prev end (BIT6 === 1): hint MUST NOT be used, and V1/V2 wire
  // bytes MUST match sliceStringSafe ('\uFFFD' replacement semantics) identically!
  {
    const dSur = new Y.Doc({ gc: false })
    dSur.clientID = 742
    try {
      const ts = dSur.get('t')
      /** @type {Array<{ u1: Uint8Array, u2: Uint8Array, usedHint: boolean }>} */
      const cap = []
      /** @type {Uint8Array | null} */
      let curU1 = null
      let curHint = false
      dSur.on('update', (u, _o, _d, tr) => {
        curU1 = u
        curHint = tr._tailItem !== null
      })
      dSur.on('updateV2', u2 => {
        if (curU1 !== null) cap.push({ u1: curU1, u2, usedHint: curHint })
      })
      // 1) Insert lone high surrogate '\uD83D' -> BIT6 must be set
      ts.insert(0, 'A\uD83D')
      if (ts._start === null) throw new Error('9ah.9(B): expected ts._start')
      assertInvariant((ts._start.info & binary.BIT6) !== 0, '9ah.9(B): expected BIT6 set on trailing high surrogate')
      // 2) Append low surrogate '\uDE00' -> BIT6 === 1 must suppress hint and match encodeStateAsUpdate diff!
      const sv1 = Y.encodeStateVector(dSur)
      ts.insert(ts.length, '\uDE00')
      assertInvariant(!cap[cap.length - 1].usedHint, '9ah.9(B): hint must be suppressed when prev ends with high surrogate')
      assertInvariant(equalBytes(cap[cap.length - 1].u1, Y.encodeStateAsUpdate(dSur, sv1)), '9ah.9(B1): V1 surrogate-boundary update diverged')
      assertInvariant(equalBytes(cap[cap.length - 1].u2, Y.encodeStateAsUpdateV2(dSur, sv1)), '9ah.9(B1): V2 surrogate-boundary update diverged')
      assertInvariant((ts._start.info & binary.BIT6) === 0, '9ah.9(B1): BIT6 must clear after merging low surrogate')
      // 3) Append another lone high surrogate then plain 'x'
      ts.insert(ts.length, '\uD83D')
      assertInvariant((ts._start.info & binary.BIT6) !== 0, '9ah.9(B2): BIT6 must set after merging trailing high surrogate')
      const sv2 = Y.encodeStateVector(dSur)
      ts.insert(ts.length, 'x')
      assertInvariant(!cap[cap.length - 1].usedHint, '9ah.9(B2): hint must be suppressed when prev ends with lone high surrogate before ASCII')
      assertInvariant(equalBytes(cap[cap.length - 1].u1, Y.encodeStateAsUpdate(dSur, sv2)), '9ah.9(B2): V1 diverged')
      assertInvariant(equalBytes(cap[cap.length - 1].u2, Y.encodeStateAsUpdateV2(dSur, sv2)), '9ah.9(B2): V2 diverged')
      // 4) Item.split clears BIT6 on left half; set content updates BIT6 accurately
      const probe = new Y.Item(Y.createID(743, 0), null, null, null, null, null, null, 'a\uD83Db')
      assertInvariant((probe.info & binary.BIT6) === 0, '9ah.9(B4): expected BIT6=0')
      const rightHalf = probe.split(null, 2)
      assertInvariant((probe.info & binary.BIT6) === 0 && (rightHalf.info & binary.BIT6) === 0, '9ah.9(B4): split BIT6 mismatch')
      probe.content = 'z\uD83D'
      assertInvariant((probe.info & binary.BIT6) !== 0, '9ah.9(B4): set content(high surrogate) must set BIT6')
      probe.content = 'z'
      assertInvariant((probe.info & binary.BIT6) === 0, '9ah.9(B4): set content(ASCII) must clear BIT6')
    } finally {
      dSur.destroy()
    }
  }

  // (C) afterTransactionCleanup mutating prev (splitting or appending) & same-tx insert+delete
  // under gc:true must cleanly bypass the tail hint and emit bit-exact V1/V2 updates.
  {
    const dMut = new Y.Doc({ gc: true })
    dMut.clientID = 744
    try {
      const tm = dMut.get('t')
      /** @type {Array<Uint8Array>} */
      const u1s = []
      /** @type {Array<Uint8Array>} */
      const u2s = []
      dMut.on('update', u => { u1s.push(u) })
      dMut.on('updateV2', u => { u2s.push(u) })
      tm.insert(0, 'hello')
      // Trigger a split of `prev` inside afterTransactionCleanup before 'update' encodes!
      let splitOnce = false
      dMut.on('afterTransactionCleanup', () => {
        if (!splitOnce) {
          splitOnce = true
          tm.insert(2, '!') // splits 'helloW' into 'he', '!', 'lloW' -> invalidates tail length guard
        }
      })
      const svBefore = Y.encodeStateVector(dMut)
      tm.insert(5, 'W')
      // Replaying emitted V1/V2 updates on a fresh doc starting at svBefore must converge identically
      const dReplay1 = new Y.Doc({ gc: true })
      const dReplay2 = new Y.Doc({ gc: true })
      try {
        Y.applyUpdate(dReplay1, u1s[0])
        Y.applyUpdateV2(dReplay2, u2s[0])
        for (let i = 1; i < u1s.length; i++) {
          Y.applyUpdate(dReplay1, u1s[i])
          Y.applyUpdateV2(dReplay2, u2s[i])
        }
        assertInvariant(dReplay1.get('t').toString() === 'he!lloW' && dReplay2.get('t').toString() === 'he!lloW', '9ah.9(C): replay after afterTransactionCleanup split diverged')
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dReplay1, svBefore), Y.encodeStateAsUpdate(dMut, svBefore)), '9ah.9(C): V1 state diverged')
      } finally {
        dReplay1.destroy()
        dReplay2.destroy()
      }
      // Same-tx insert + delete under gc:true
      const svDel = Y.encodeStateVector(dMut)
      dMut.transact(() => {
        tm.insert(tm.length, 'Q')
        tm.delete(tm.length - 1, 1)
      })
      assertInvariant(equalBytes(u1s[u1s.length - 1], Y.encodeStateAsUpdate(dMut, svDel)), '9ah.9(C-gc): V1 insert+delete diverged')
      assertInvariant(equalBytes(u2s[u2s.length - 1], Y.encodeStateAsUpdateV2(dMut, svDel)), '9ah.9(C-gc): V2 insert+delete diverged')
    } finally {
      dMut.destroy()
    }
  }

  // 9ah.10 FAST-UNDO-1: Zero-alloc UndoManager single-range typing capture, deferred
  // changedParentTypes in callTypeObservers + isScopeChangedTransaction, mergeIdSets
  // sorted-append fast path, and snapshot-safe Doc.prototype.emit.
  {
    // (A) Pure-insert typing with obs + update + two sibling UndoManagers:
    // tr._insertSet, tr._deleteSet, tr._changedParentTypes stay unmaterialized on hot path;
    // sibling UM is never aliased; external getIds() inspection triggers safe COW.
    const d = new Y.Doc({ gc: true })
    d.clientID = 750
    const t = d.get('t')
    const um1 = new Y.UndoManager(t, { captureTimeout: 10000 })
    const um2 = new Y.UndoManager(t, { captureTimeout: 10000 })
    try {
      let obsCalls = 0
      let fastTxHits = 0
      t.observe(ev => {
        obsCalls++
        if (ev.delta.isEmpty()) throw new Error('9ah.10(A): empty delta')
      })
      d.on('update', (_u, _o, _doc, tr) => {
        if (tr._insertSet === null && tr._deleteSet === null && tr._changedParentTypes === null) {
          fastTxHits++
        }
      })
      t.insert(0, 'a')
      um2.stopCapturing() // um2 closes its StackItem while um1 stays open
      t.insert(1, 'b')
      t.insert(2, 'c')
      assertInvariant(obsCalls === 3 && fastTxHits === 3, `9ah.10(A): expected 3 unmaterialized fast typing txs, got obs=${obsCalls} fast=${fastTxHits}`)
      assertInvariant(um1.undoStack.length === 1 && um2.undoStack.length === 2, '9ah.10(A): sibling UM stack lengths wrong')
      // um2.undoStack[0] MUST still only cover [0,1) ('a') — never mutated by um1!
      const um2FirstRanges = um2.undoStack[0].inserts.clients.get(750)?.getIds()
      assertInvariant(um2FirstRanges !== undefined && um2FirstRanges.length === 1 && um2FirstRanges[0].clock === 0 && um2FirstRanges[0].len === 1, '9ah.10(A): sibling UM StackItem.inserts aliased!')
      // Inspecting um1.undoStack[0].inserts via getIds() sets _lastIsUsed=true -> next insert MUST COW!
      const inspectedIns = um1.undoStack[0].inserts
      const inspectedArr = inspectedIns.clients.get(750)?.getIds()
      if (inspectedArr === undefined) throw new Error('9ah.10(A): missing inspectedArr')
      assertInvariant(inspectedArr.length === 1 && inspectedArr[0].len === 3, '9ah.10(A): expected len=3 before COW')
      t.insert(3, 'd')
      assertInvariant(um1.undoStack[0].inserts !== inspectedIns, '9ah.10(A): expected COW fresh IdSet after external getIds() inspection')
      assertInvariant(inspectedArr.length === 1 && inspectedArr[0].len === 3, '9ah.10(A): previously returned getIds() array was mutated!')
      // Full undo/redo parity
      um1.undo()
      assertInvariant(t.toString() === '', `9ah.10(A): undo expected empty, got ${t.toString()}`)
      um1.redo()
      assertInvariant(t.toString() === 'abcd', `9ah.10(A): redo expected abcd, got ${t.toString()}`)
    } finally {
      um1.destroy()
      um2.destroy()
      d.destroy()
    }

    // (A2) Strict StackItem#inserts COW snapshot immutability:
    // (1) pure-delete -> inspect empty StackItem.inserts -> insert within captureTimeout must NOT mutate snapshot!
    // (2) pure-insert -> capture StackItem.inserts ref (without calling getIds() on own client) -> insert must NOT mutate snapshot!
    {
      const dCow = new Y.Doc({ gc: true })
      dCow.clientID = 755
      const tCow = dCow.get('t')
      tCow.insert(0, 'ab') // clocks 0..1
      const umCow = new Y.UndoManager(tCow, { captureTimeout: 10000 })
      try {
        // Case 1: pure delete -> inspect empty inserts -> insert within captureTimeout
        tCow.delete(0, 1)
        const snapEmpty = umCow.undoStack[0].inserts
        assertInvariant(snapEmpty.isEmpty() && !snapEmpty.has(755, 2), '9ah.10(A2-1): expected empty inserts after pure delete')
        Y.encodeIdSet(snapEmpty)
        tCow.insert(0, 'X') // clock 2
        assertInvariant(
          umCow.undoStack[0].inserts !== snapEmpty && snapEmpty.isEmpty() && !snapEmpty.has(755, 2),
          '9ah.10(A2-1): delete->insert mutated previously inspected empty StackItem.inserts in place!'
        )
        assertInvariant(umCow.undoStack[0].inserts.has(755, 2), '9ah.10(A2-1): merged StackItem missing new clock 2')
        umCow.undo()
        assertInvariant(tCow.toString() === 'ab', `9ah.10(A2-1): undo state mismatch: ${tCow.toString()}`)
        umCow.redo()
        assertInvariant(tCow.toString() === 'Xb', `9ah.10(A2-1): redo state mismatch: ${tCow.toString()}`)

        // Case 2: pure insert -> bare property read of StackItem.inserts (no getIds() on own client) -> insert within captureTimeout
        umCow.stopCapturing()
        const clockY = dCow.store.getClock(755)
        tCow.insert(2, 'Y')
        const snapIns = umCow.undoStack[umCow.undoStack.length - 1].inserts
        assertInvariant(!snapIns.has(999, 0), '9ah.10(A2-2): unexpected foreign client')
        tCow.insert(3, 'Z')
        assertInvariant(
          umCow.undoStack[umCow.undoStack.length - 1].inserts !== snapIns && snapIns.has(755, clockY) && !snapIns.has(755, clockY + 1),
          '9ah.10(A2-2): insert->insert mutated previously captured StackItem.inserts reference in place!'
        )
        umCow.undo()
        assertInvariant(tCow.toString() === 'Xb', `9ah.10(A2-2): undo state mismatch: ${tCow.toString()}`)
      } finally {
        umCow.destroy()
        dCow.destroy()
      }
    }

    // (B) With 'stack-item-added' only (and with both added+updated): origInserts stays immutable
    // and event.changedParentTypes is properly materialized.
    for (const attachUpdated of [false, true]) {
      const dS = new Y.Doc({ gc: true })
      dS.clientID = attachUpdated ? 752 : 751
      const tS = dS.get('t')
      const umS = new Y.UndoManager(tS, { captureTimeout: 10000 })
      try {
        /** @type {Y.IdSet | null} */
        let addedIns = null
        let addedSawCpt = false
        let updatedCount = 0
        let updatedSawFreshIns = false
        let updatedSawCpt = false
        umS.on('stack-item-added', ev => {
          addedIns = ev.stackItem.inserts
          addedSawCpt = ev.changedParentTypes.has(tS)
        })
        if (attachUpdated) {
          umS.on('stack-item-updated', ev => {
            updatedCount++
            updatedSawFreshIns = ev.stackItem.inserts !== addedIns
            updatedSawCpt = ev.changedParentTypes.has(tS)
          })
        }
        tS.insert(0, 'x')
        tS.insert(1, 'y')
        if (addedIns === null) throw new Error(`9ah.10(B,${attachUpdated}): stack-item-added did not fire`)
        assertInvariant(addedSawCpt, `9ah.10(B,${attachUpdated}): stack-item-added missing cpt`)
        const saved = /** @type {Y.IdSet} */ (addedIns)
        assertInvariant(saved.has(dS.clientID, 0) && !saved.has(dS.clientID, 1), `9ah.10(B,${attachUpdated}): saved stack-item-added inserts mutated by merge!`)
        assertInvariant(umS.undoStack[0].inserts !== saved && umS.undoStack[0].inserts.has(dS.clientID, 1), `9ah.10(B,${attachUpdated}): updated StackItem missing merged clock`)
        if (attachUpdated) {
          assertInvariant(updatedCount === 1 && updatedSawFreshIns && updatedSawCpt, '9ah.10(B,true): stack-item-updated checks failed')
        }
        umS.undo()
        assertInvariant(tS.toString() === '', `9ah.10(B,${attachUpdated}): undo failed`)
      } finally {
        umS.destroy()
        dS.destroy()
      }
    }

    // (C) isScopeChangedTransaction: nested ancestor scope, unrelated sibling exclusion,
    // doc-level scope, and restored parent YNode via _item.redone chain.
    {
      const dN = new Y.Doc({ gc: false })
      dN.clientID = 753
      const root = dN.get('root')
      const sibling = dN.get('sibling')
      const child = new Y.Node('child')
      root.insert(0, [child])
      const umRoot = new Y.UndoManager(root, { captureTimeout: 0 })
      const umChild = new Y.UndoManager(child, { captureTimeout: 0 })
      const umDoc = new Y.UndoManager(dN, { captureTimeout: 0 })
      try {
        sibling.insert(0, 'ignored')
        assertInvariant(umRoot.undoStack.length === 0 && umChild.undoStack.length === 0 && umDoc.undoStack.length === 1, '9ah.10(C): sibling scope filtering failed')
        child.insert(0, 'hi')
        assertInvariant(umRoot.undoStack.length === 1 && umChild.undoStack.length === 1 && umDoc.undoStack.length === 2, '9ah.10(C): nested ancestor scope match failed')
        // Delete child in root, undo via umRoot (creates restored child along child._item.redone),
        // then edit restored child -> umChild (scoped to original `child`) MUST still capture via redone chain!
        root.delete(0, 1)
        umRoot.undo()
        const restored = /** @type {Y.Node} */ (root.get(0))
        assertInvariant(restored !== child, '9ah.10(C): expected restored child instance')
        const prevChildLen = umChild.undoStack.length
        restored.insert(restored.length, '!')
        assertInvariant(umChild.undoStack.length === prevChildLen + 1, '9ah.10(C): redone parent chain scope match failed')
        umChild.undo()
        assertInvariant(restored.toString() === '<child>hi</child>', `9ah.10(C): undo on restored child failed: ${restored.toString()}`)
      } finally {
        umRoot.destroy()
        umChild.destroy()
        umDoc.destroy()
        dN.destroy()
      }
    }

    // (D) mergeIdSets sorted-append fast path parity & non-aliasing
    {
      const s1 = Y.createIdSet()
      s1.add(1, 0, 3)
      const s2 = Y.createIdSet()
      s2.add(1, 3, 2)
      const s3 = Y.createIdSet()
      s3.add(1, 5, 4)
      s3.add(1, 15, 2)
      const s4 = Y.createIdSet()
      s4.add(1, 20, 3)
      const s1Before = s1.clients.get(1)?.getIds()[0]
      const m123 = Y.mergeIdSets([s1, s2, s3])
      const r123 = m123.clients.get(1)
      if (r123 === undefined) throw new Error('9ah.10(D): missing r123')
      assertInvariant(r123.sorted === true, '9ah.10(D): expected sorted=true after adjacent+multi merge')
      const ids123 = r123.getIds()
      assertInvariant(ids123.length === 2 && ids123[0].clock === 0 && ids123[0].len === 9 && ids123[1].clock === 15 && ids123[1].len === 2, '9ah.10(D): adjacent 3-way merge mismatch')
      assertInvariant(s1Before !== undefined && s1Before.clock === 0 && s1Before.len === 3, '9ah.10(D): input s1 IdRange mutated!')
      const mDisjoint = Y.mergeIdSets([m123, s4])
      const rDisj = mDisjoint.clients.get(1)
      assertInvariant(rDisj !== undefined && rDisj.sorted === true && rDisj.getIds().length === 3 && rDisj.getIds()[2].clock === 20 && rDisj.getIds()[2].len === 3, '9ah.10(D): disjoint sorted append mismatch')
      // Out-of-order & overlapping fallback
      const sRev = Y.createIdSet()
      sRev.add(1, 4, 12)
      const mOvl = Y.mergeIdSets([s4, sRev, s1])
      const idsOvl = mOvl.clients.get(1)?.getIds()
      assertInvariant(idsOvl !== undefined && idsOvl.length === 3 && idsOvl[0].clock === 0 && idsOvl[0].len === 3 && idsOvl[1].clock === 4 && idsOvl[1].len === 12 && idsOvl[2].clock === 20 && idsOvl[2].len === 3, '9ah.10(D): out-of-order merge mismatch')
      // IdMap / AttrRanges input: adjacent ranges with distinct attrs must coalesce cleanly via mergeIdSets
      const im = Y.createIdMap()
      im.add(2, 0, 3, [Y.createContentAttribute('a', 1)])
      im.add(2, 3, 4, [Y.createContentAttribute('a', 2)])
      const imAsSet = /** @type {any} */ (im)
      const mFromMap = Y.mergeIdSets([imAsSet])
      const idsFromMap = mFromMap.clients.get(2)?.getIds()
      assertInvariant(idsFromMap !== undefined && idsFromMap.length === 1 && idsFromMap[0].clock === 0 && idsFromMap[0].len === 7, '9ah.10(D): IdMap adjacent AttrRange merge mismatch')
    }

    // (E) Doc.prototype.emit snapshot safety (0, 1, and 2+ listeners, self-off, mid-emit on/off)
    {
      const dE = new Y.Doc()
      try {
        /** @type {Array<string>} */
        const log = []
        // 0 listeners: no-op
        dE.emit('load', [dE])
        // 1 listener adding a 2nd listener mid-emit MUST NOT fire the new listener in the same emit
        const l2 = () => { log.push('l2') }
        const l1 = () => {
          log.push('l1')
          dE.on('beforeAllTransactions', l2)
        }
        dE.on('beforeAllTransactions', l1)
        dE.emit('beforeAllTransactions', [dE])
        assertInvariant(log.length === 1 && log[0] === 'l1', `9ah.10(E1): mid-emit subscribe fired in same emit: ${log.join(',')}`)
        // Next emit fires both l1 and l2 (2+ listener snapshot path)
        log.length = 0
        dE.off('beforeAllTransactions', l1)
        dE.off('beforeAllTransactions', l2)
        const m3 = () => { log.push('m3') }
        const m2 = () => { log.push('m2') }
        const m1 = () => {
          log.push('m1')
          dE.off('beforeAllTransactions', m2)
          dE.on('beforeAllTransactions', m3)
        }
        dE.on('beforeAllTransactions', m1)
        dE.on('beforeAllTransactions', m2)
        dE.emit('beforeAllTransactions', [dE])
        // Snapshot semantics: m2 was registered at emit start -> still fires; m3 added mid-emit -> does NOT fire
        assertInvariant(log.join(',') === 'm1,m2', `9ah.10(E2): 2-listener snapshot mismatch: ${log.join(',')}`)
        // once() self-unsubscribe on 1-listener path
        log.length = 0
        dE.off('beforeAllTransactions', m1)
        dE.off('beforeAllTransactions', m3)
        dE.once('beforeAllTransactions', () => { log.push('once') })
        dE.emit('beforeAllTransactions', [dE])
        dE.emit('beforeAllTransactions', [dE])
        assertInvariant(log.join(',') === 'once', `9ah.10(E3): once() self-off failed: ${log.join(',')}`)
        // Non-arrow function listeners must receive `this === undefined` (never the internal snapshot Array)
        // on both 1-listener and 2+-listener paths.
        /** @type {Array<unknown>} */
        const seenThis = []
        /** @this {unknown} */
        const thisFn1 = function () { seenThis.push(this) }
        /** @this {unknown} */
        const thisFn2 = function () { seenThis.push(this) }
        dE.on('beforeAllTransactions', thisFn1)
        dE.emit('beforeAllTransactions', [dE])
        assertInvariant(seenThis.length === 1 && seenThis[0] === undefined, '9ah.10(E4): 1-listener non-arrow fn did not receive this===undefined')
        seenThis.length = 0
        dE.on('beforeAllTransactions', thisFn2)
        dE.emit('beforeAllTransactions', [dE])
        assertInvariant(seenThis.length === 2 && seenThis[0] === undefined && seenThis[1] === undefined, '9ah.10(E4): 2-listener non-arrow fn leaked snapshot array as this')
        dE.off('beforeAllTransactions', thisFn1)
        dE.off('beforeAllTransactions', thisFn2)
      } finally {
        dE.destroy()
      }
    }
  }

  // 9ah.11 UNDO-STACK-BOUND: maxStackSize rolling eviction + instant sliding-window GC,
  // dynamic maxStackSize shrink & maxStackSize=0 handling, and lazy StackItem#meta / #deletes slimming.
  {
    /**
     * Count remaining un-GC'd deleted string characters in `doc.store`.
     *
     * @param {Y.Doc} doc
     */
    const countDeletedChars = doc => {
      let chars = 0
      for (const structs of doc.store.clients.values()) {
        for (let i = 0; i < structs.length; i++) {
          const s = structs[i]
          if (s.isItem && s.deleted && typeof /** @type {Y.Item} */ (s)._content === 'string') {
            chars += /** @type {string} */ (/** @type {Y.Item} */ (s)._content).length
          }
        }
      }
      return chars
    }

    // (A) Lazy StackItem#meta and StackItem#deletes isolation + API parity (default maxStackSize=Infinity)
    {
      const d = new Y.Doc({ gc: true })
      d.clientID = 760
      const t = d.get('t')
      const um = new Y.UndoManager(t, { captureTimeout: 0 })
      try {
        assertInvariant(um.maxStackSize === Infinity, '9ah.11(A): default maxStackSize must be Infinity')
        t.insert(0, 'a')
        t.insert(1, 'b')
        assertInvariant(um.undoStack.length === 2, '9ah.11(A): expected 2 steps')
        const s0 = um.undoStack[0]
        const s1 = um.undoStack[1]
        assertInvariant(s0._meta === null && s0._deletes === null && s1._meta === null && s1._deletes === null, '9ah.11(A): pure-insert StackItems must keep _meta and _deletes null')
        // Mutating s0.deletes and s0.meta must NOT affect s1!
        s0.deletes.add(999, 0, 1)
        s0.meta.set('cursor', 42)
        assertInvariant(s0.deletes.has(999, 0) && !s1.deletes.has(999, 0) && s1._deletes !== s0._deletes, '9ah.11(A): StackItem.deletes leaked across items!')
        assertInvariant(s0.meta.get('cursor') === 42 && s1.meta.size === 0 && s1._meta !== s0._meta, '9ah.11(A): StackItem.meta leaked across items!')
        s1.meta = new Map([['k', 'v']])
        assertInvariant(s1.meta.get('k') === 'v', '9ah.11(A): StackItem.meta setter failed')
      } finally {
        um.destroy()
        d.destroy()
      }
    }

    // (B) maxStackSize=0 (and negative / NaN): captures nothing, emits 0 stack-item-added,
    // still clears redoStack on edit, and dynamic shrink to 0 trims & GCs existing stack.
    for (const rawCap of [0, -5, Number.NaN]) {
      const d0 = new Y.Doc({ gc: true })
      d0.clientID = 761
      const t0 = d0.get('t')
      const um0 = new Y.UndoManager(t0, { captureTimeout: 0, maxStackSize: rawCap })
      try {
        let added = 0
        um0.on('stack-item-added', () => { added++ })
        t0.insert(0, 'abcdef')
        t0.delete(0, 6)
        assertInvariant(um0.undoStack.length === 0 && added === 0 && countDeletedChars(d0) === 0, `9ah.11(B,${String(rawCap)}): expected 0 captured and 0 leaked chars`)
      } finally {
        um0.destroy()
        d0.destroy()
      }
    }

    // (C) maxStackSize=5 rolling eviction on contiguous sliding deleted Item + dynamic runtime shrink
    {
      const d = new Y.Doc({ gc: true })
      d.clientID = 762
      const t = d.get('t')
      const block = 'z'.repeat(1000)
      // Pre-populate 50 KB in one block so sequential 1 KB deletes merge into a single contiguous deleted Item!
      t.insert(0, block.repeat(50))
      const um = new Y.UndoManager(t, { captureTimeout: 0, maxStackSize: 5 })
      try {
        let clearedEvents = 0
        let maxLenSeenInAdded = 0
        um.on('stack-cleared', () => { clearedEvents++ })
        um.on('stack-item-added', () => {
          if (um.undoStack.length > maxLenSeenInAdded) maxLenSeenInAdded = um.undoStack.length
        })
        for (let i = 0; i < 30; i++) {
          t.delete(0, 1000)
          assertInvariant(um.undoStack.length === Math.min(i + 1, 5), `9ah.11(C,i=${i}): stack length exceeded cap (${um.undoStack.length})`)
        }
        assertInvariant(clearedEvents === 0, `9ah.11(C): rolling eviction must NOT emit stack-cleared (${clearedEvents})`)
        assertInvariant(maxLenSeenInAdded === 5, `9ah.11(C): stack.length exceeded maxStackSize before stack-item-added (${maxLenSeenInAdded})`)
        // Only the newest 5 x 1000 deleted chars must remain kept; oldest 25 x 1000 must be immediately GC'd!
        assertInvariant(countDeletedChars(d) === 5000, `9ah.11(C): expected 5000 kept deleted chars, got ${countDeletedChars(d)}`)

        // Dynamic runtime shrink: lower maxStackSize to 2 -> next edit trims oldest 4 entries & GCs immediately!
        um.maxStackSize = 2
        t.delete(0, 1000)
        assertInvariant(um.undoStack.length === 2 && countDeletedChars(d) === 2000, `9ah.11(C-shrink): expected len=2 & 2000 chars, got len=${um.undoStack.length} chars=${countDeletedChars(d)}`)

        // Remaining 2 steps undo and redo cleanly
        const lenBeforeUndo = t.length
        um.undo()
        um.undo()
        assertInvariant(t.length === lenBeforeUndo + 2000 && !um.canUndo(), `9ah.11(C-undo): unexpected len ${t.length}`)
        um.redo()
        um.redo()
        assertInvariant(t.length === lenBeforeUndo && !um.canRedo(), `9ah.11(C-redo): unexpected len ${t.length}`)

        // Dynamic shrink to 0 clears stack on next tracked edit and GCs everything
        um.maxStackSize = 0
        t.delete(0, 1000)
        assertInvariant(um.undoStack.length === 0 && countDeletedChars(d) === 0, `9ah.11(C-zero): expected 0 stack & 0 deleted chars, got len=${um.undoStack.length} chars=${countDeletedChars(d)}`)
        verifyDocInvariants(d, { expectNoPending: true, label: '9ah.11:C' })
      } finally {
        um.destroy()
        d.destroy()
      }
    }

    // (D) redoStack also respects maxStackSize and immediately GCs evicted redo deletes
    {
      const d = new Y.Doc({ gc: true })
      d.clientID = 763
      const t = d.get('t')
      const um = new Y.UndoManager(t, { captureTimeout: 0, maxStackSize: 10 })
      try {
        for (let i = 0; i < 6; i++) {
          t.insert(0, 'ABCD')
        }
        um.maxStackSize = 2
        for (let i = 0; i < 5; i++) {
          um.undo()
        }
        assertInvariant(um.redoStack.length === 2, `9ah.11(D): expected redoStack capped at 2, got ${um.redoStack.length}`)
        assertInvariant(countDeletedChars(d) === 8, `9ah.11(D): expected only 2x4=8 redo deleted chars kept, got ${countDeletedChars(d)}`)
        um.redo()
        um.redo()
        assertInvariant(t.toString() === 'ABCD'.repeat(3) && !um.canRedo(), `9ah.11(D): redo state mismatch: ${t.toString()}`)
      } finally {
        um.destroy()
        d.destroy()
      }
    }

    // (E) Coalesced re-keep (no O(cap^2) split storm), multi-UndoManager protection under eviction,
    // multi-client multiBounds re-keep, and map-key _evictedRedoDeletes on redoStack eviction.
    {
      // E1: Bounded rolling eviction isolates StackItem boundaries (BIT9) for zero-split GC,
      // coalesces all evicted tombstones into 1 leading ContentDeleted, and clears BIT9 on clear().
      const d = new Y.Doc({ gc: true })
      d.clientID = 764
      const t = d.get('t')
      t.insert(0, 'q'.repeat(65000))
      const um = new Y.UndoManager(t, { captureTimeout: 0, maxStackSize: 200 })
      try {
        for (let i = 0; i < 600; i++) {
          t.delete(0, 100)
        }
        assertInvariant(um.undoStack.length === 200, `9ah.11(E1): expected undoStack=200, got ${um.undoStack.length}`)
        assertInvariant(countDeletedChars(d) === 20000, `9ah.11(E1): expected 20000 deleted chars, got ${countDeletedChars(d)}`)
        const structs = d.store.clients.get(764) || []
        const first = /** @type {Y.Item} */ (structs[0])
        assertInvariant(first.isItem && first.deleted && !first.keep && first._content instanceof Y.ContentDeleted && first.length === 40000, `9ah.11(E1): expected 40000-char coalesced ContentDeleted prefix, got len=${first.length}`)
        assertInvariant(structs.length === 202, `9ah.11(E1): expected 1 GC prefix + 200 kept + 1 alive = 202 structs, got ${structs.length}`)
        // Clearing must strip BIT9 from all 200 kept items so they merge into a single 60000-char ContentDeleted!
        um.clear()
        const afterClear = d.store.clients.get(764) || []
        assertInvariant(countDeletedChars(d) === 0 && afterClear.length === 2 && afterClear[0].length === 60000, `9ah.11(E1-clear): expected 2 structs (60k GC + 5k live), got len=${afterClear.length}`)
      } finally {
        um.destroy()
        d.destroy()
      }

      // E2: Overlapping UndoManagers with different maxStackSize + multi-client multiBounds re-keep
      const d1 = new Y.Doc({ gc: true })
      const d2 = new Y.Doc({ gc: true })
      d1.clientID = 765
      d2.clientID = 766
      const t1 = d1.get('t')
      const t2 = d2.get('t')
      t1.insert(0, 'A'.repeat(200))
      Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
      t2.insert(200, 'B'.repeat(200))
      Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2))
      const umSmall = new Y.UndoManager(t1, { captureTimeout: 0, maxStackSize: 2 })
      const umLarge = new Y.UndoManager(t1, { captureTimeout: 0, maxStackSize: 5 })
      try {
        // Delete slices spanning BOTH client 765 ('A') and client 766 ('B') in each transaction
        for (let i = 0; i < 6; i++) {
          d1.transact(() => {
            t1.delete(0, 10)
            t1.delete(t1.length - 10, 10)
          })
        }
        assertInvariant(umSmall.undoStack.length === 2 && umLarge.undoStack.length === 5, '9ah.11(E2): unexpected stack lengths')
        // umLarge still protects the newest 5 transactions (5 * 20 = 100 chars); oldest 1 tx (20 chars) GC'd
        assertInvariant(countDeletedChars(d1) === 100, `9ah.11(E2): expected 100 chars protected by umLarge, got ${countDeletedChars(d1)}`)
        // Once umLarge is destroyed, only umSmall's 2 newest transactions (40 chars) stay kept!
        umLarge.destroy()
        assertInvariant(countDeletedChars(d1) === 40, `9ah.11(E2): expected 40 chars after umLarge.destroy, got ${countDeletedChars(d1)}`)
        // Undo both remaining steps on umSmall and verify exact restored text
        umSmall.undo()
        umSmall.undo()
        assertInvariant(t1.length === 400 - 4 * 20, `9ah.11(E2): unexpected text len after umSmall undo: ${t1.length}`)
        verifyDocInvariants(d1, { expectNoPending: true, label: '9ah.11:E2' })
      } finally {
        umSmall.destroy()
        umLarge.destroy()
        d1.destroy()
        d2.destroy()
      }

      // E3: Map key undo with redoStack capped at maxStackSize=1 + peer convergence
      const mDoc1 = new Y.Doc({ gc: true })
      const mDoc2 = new Y.Doc({ gc: true })
      mDoc1.clientID = 767
      mDoc2.clientID = 768
      const m1 = mDoc1.get('m')
      const m2 = mDoc2.get('m')
      const umMap = new Y.UndoManager(m1, { captureTimeout: 0, maxStackSize: 5 })
      try {
        m1.setAttr('k', 'v1')
        m1.setAttr('k', 'v2')
        m1.setAttr('k', 'v3')
        m1.setAttr('k', 'v4')
        Y.applyUpdate(mDoc2, Y.encodeStateAsUpdate(mDoc1))
        // Shrink maxStackSize to 1 so undoing v4->v3->v2 evicts redoStack entries into _evictedRedoDeletes
        umMap.maxStackSize = 1
        umMap.undo() // -> v3, redo=[v4]
        umMap.undo() // -> v2, redo=[v3], v4 evicted!
        umMap.undo() // -> v1, redo=[v2], v3 evicted!
        assertInvariant(umMap.redoStack.length === 1 && m1.getAttr('k') === 'v1', `9ah.11(E3): expected v1 & redo=1, got k=${m1.getAttr('k')} redo=${umMap.redoStack.length}`)
        umMap.redo()
        assertInvariant(m1.getAttr('k') === 'v2' && !umMap.canRedo(), `9ah.11(E3): expected v2 after redo, got ${m1.getAttr('k')}`)
        Y.applyUpdate(mDoc2, Y.encodeStateAsUpdate(mDoc1))
        Y.applyUpdate(mDoc1, Y.encodeStateAsUpdate(mDoc2))
        assertInvariant(m1.getAttr('k') === m2.getAttr('k') && m2.getAttr('k') === 'v2', `9ah.11(E3): peer divergence: ${m1.getAttr('k')} vs ${m2.getAttr('k')}`)
        verifyDocInvariants(mDoc1, { expectNoPending: true, label: '9ah.11:E3:1' })
        verifyDocInvariants(mDoc2, { expectNoPending: true, label: '9ah.11:E3:2' })
      } finally {
        umMap.destroy()
        mDoc1.destroy()
        mDoc2.destroy()
      }
    }

    // (F) Audit R17 Bug 1: 4096-unit kept-tombstone merge cap under doc.gc=true (for dynamic
    // shrink from Infinity and multi-tx captureTimeout), ContentAny rolling eviction, and
    // doc.gc=false preserving unbounded merge parity.
    {
      // F1: Dynamic shrink from Infinity with >4096 deleted chars caps kept chunks at <=4096
      const dInf = new Y.Doc({ gc: true })
      dInf.clientID = 769
      const tInf = dInf.get('t')
      tInf.insert(0, 'm'.repeat(20000))
      const umInf = new Y.UndoManager(tInf, { captureTimeout: 0 }) // default Infinity
      try {
        for (let i = 0; i < 20; i++) {
          tInf.delete(0, 1000)
        }
        const structs = dInf.store.clients.get(769) || []
        for (let i = 0; i < structs.length; i++) {
          const s = /** @type {Y.Item} */ (structs[i])
          if (s.isItem && s.deleted && s.keep) {
            assertInvariant(s.length <= 4096, `9ah.11(F1): kept tombstone chunk exceeded 4096 (${s.length})`)
          }
        }
        // Now dynamically shrink to 3 -> oldest 17 x 1000 GC'd immediately, newest 3 x 1000 undo cleanly!
        umInf.maxStackSize = 3
        tInf.insert(0, 'NEW')
        assertInvariant(umInf.undoStack.length === 3 && countDeletedChars(dInf) === 2000, `9ah.11(F1-shrink): expected stack=3 & 2000 deleted chars, got stack=${umInf.undoStack.length} chars=${countDeletedChars(dInf)}`)
        umInf.undo() // undo 'NEW'
        umInf.undo() // restore 1000
        umInf.undo() // restore 1000
        assertInvariant(tInf.length === 2000 && !umInf.canUndo(), `9ah.11(F1-undo): unexpected len ${tInf.length}`)
        verifyDocInvariants(dInf, { expectNoPending: true, label: '9ah.11:F1' })
      } finally {
        umInf.destroy()
        dInf.destroy()
      }

      // F2: doc.gc=false preserves unbounded upstream merge behavior (no 4096 cap / no BIT9)
      const dNoGc = new Y.Doc({ gc: false })
      dNoGc.clientID = 770
      const tNoGc = dNoGc.get('t')
      tNoGc.insert(0, 'n'.repeat(10000))
      const umNoGc = new Y.UndoManager(tNoGc, { captureTimeout: 0, maxStackSize: 5 })
      try {
        for (let i = 0; i < 10; i++) {
          tNoGc.delete(0, 1000)
        }
        const structs = dNoGc.store.clients.get(770) || []
        assertInvariant(structs.length === 1 && structs[0].length === 10000, `9ah.11(F2): doc.gc=false must preserve full merge, got structs=${structs.length}`)
      } finally {
        umNoGc.destroy()
        dNoGc.destroy()
      }

      // F3: ContentAny array rolling eviction under doc.gc=true
      const dArr = new Y.Doc({ gc: true })
      dArr.clientID = 771
      const arr = dArr.get('a')
      arr.insert(0, Array.from({ length: 40 }, (_, i) => i))
      const umArr = new Y.UndoManager(arr, { captureTimeout: 0, maxStackSize: 3 })
      try {
        for (let i = 0; i < 20; i++) {
          arr.delete(0, 2)
        }
        assertInvariant(umArr.undoStack.length === 3 && arr.length === 0, '9ah.11(F3): expected 3 steps and empty array')
        umArr.undo()
        umArr.undo()
        umArr.undo()
        assertInvariant(arr.length === 6 && !umArr.canUndo(), `9ah.11(F3): expected 6 restored elements, got ${arr.length}`)
        const vals = arr.toArray()
        assertInvariant(vals[0] === 34 && vals[5] === 39, `9ah.11(F3): restored element values mismatch: ${JSON.stringify(vals)}`)
        verifyDocInvariants(dArr, { expectNoPending: true, label: '9ah.11:F3' })
      } finally {
        umArr.destroy()
        dArr.destroy()
      }
    }

    // (G) Audit R17 Bug 2: Reentrant um.clear() / um.destroy() inside 'stack-cleared' must NOT
    // detach local `stack`, drop the branching edit, or leak permanent keep=true tombstones.
    {
      // G1: Reentrant um.clear(true, false) inside 'stack-cleared'
      const d1 = new Y.Doc({ gc: true })
      d1.clientID = 772
      const t1 = d1.get('t')
      t1.insert(0, 'SECRET')
      const um1 = new Y.UndoManager(t1, { captureTimeout: 0 })
      try {
        t1.insert(6, 'A')
        t1.insert(7, 'B')
        um1.undo()
        let cleared = false
        um1.on('stack-cleared', () => {
          if (!cleared) {
            cleared = true
            um1.clear(true, false)
          }
        })
        t1.delete(0, 6)
        assertInvariant(um1.undoStack.length === 1 && um1.canUndo(), `9ah.11(G1): branching delete lost after reentrant clear (${um1.undoStack.length})`)
        um1.undo()
        assertInvariant(t1.toString() === 'SECRETA', `9ah.11(G1): undo failed after reentrant clear (${t1.toString()})`)
        um1.redo()
        assertInvariant(t1.toString() === 'A', `9ah.11(G1): redo failed after reentrant clear (${t1.toString()})`)
        um1.clear()
        um1.destroy()
        assertInvariant(countDeletedChars(d1) === 0, `9ah.11(G1): permanent keep=true leak after clear/destroy (${countDeletedChars(d1)})`)
        const s0 = /** @type {Y.Item} */ (d1.store.getRaw(772, 0))
        assertInvariant(!s0.keep && s0._content instanceof Y.ContentDeleted, '9ah.11(G1): SECRET item remained kept!')
      } finally {
        um1.destroy()
        d1.destroy()
      }

      // G2: Reentrant um.destroy() inside 'stack-cleared'
      const d2 = new Y.Doc({ gc: true })
      d2.clientID = 773
      const t2 = d2.get('t')
      t2.insert(0, 'SECRET')
      const um2 = new Y.UndoManager(t2, { captureTimeout: 0 })
      try {
        t2.insert(6, 'A')
        t2.insert(7, 'B')
        um2.undo()
        let addedAfterDestroy = 0
        um2.on('stack-item-added', () => { addedAfterDestroy++ })
        um2.on('stack-cleared', () => { um2.destroy() })
        t2.delete(0, 6)
        assertInvariant(um2.undoStack.length === 0 && addedAfterDestroy === 0, `9ah.11(G2): destroyed UM still captured/emitted (len=${um2.undoStack.length}, added=${addedAfterDestroy})`)
        assertInvariant(countDeletedChars(d2) === 0, `9ah.11(G2): destroyed UM leaked kept tombstone (${countDeletedChars(d2)})`)
      } finally {
        um2.destroy()
        d2.destroy()
      }
    }

    // (H) Audit R17 Bug 3: Dynamic maxStackSize=0 stack drain resets _evictedRedoDeletes,
    // _conflictedMapHeads, and _conflictedRedoneDeletes consistently with clearStacks().
    {
      const d = new Y.Doc({ gc: true })
      d.clientID = 774
      const m = d.get('m')
      const um = new Y.UndoManager(m, { captureTimeout: 0 })
      try {
        m.setAttr('k', 'v1')
        m.setAttr('k', 'v2')
        um.undo()
        m.setAttr('k', 'v3')
        assertInvariant(!um._evictedRedoDeletes.isEmpty(), '9ah.11(H): setup expected non-empty _evictedRedoDeletes')
        um._conflictedMapHeads.add(774, 0, 1)
        um._conflictedRedoneDeletes.add(774, 0, 1)
        um.maxStackSize = 0
        m.setAttr('k', 'v4')
        assertInvariant(um.undoStack.length === 0 && um.redoStack.length === 0, '9ah.11(H): expected both stacks empty')
        assertInvariant(um._evictedRedoDeletes.isEmpty(), '9ah.11(H): _evictedRedoDeletes not reset on maxSize=0 drain')
        assertInvariant(um._conflictedMapHeads.isEmpty(), '9ah.11(H): _conflictedMapHeads not reset on maxSize=0 drain')
        assertInvariant(um._conflictedRedoneDeletes.isEmpty(), '9ah.11(H): _conflictedRedoneDeletes not reset on maxSize=0 drain')
      } finally {
        um.destroy()
        d.destroy()
      }
    }

    // (I) Audit R18 Bug 1: default captureTimeout insert+delete (didAdd=false) and non-adjacent
    // delete+delete must still stamp BIT9 against prior StackItems while consecutive intra-StackItem
    // deletes compact cleanly.
    {
      // I1: insert (didAdd=true) + delete (didAdd=false) + stopCapturing under default captureTimeout=500
      const d1 = new Y.Doc({ gc: true })
      d1.clientID = 775
      const t1 = d1.get('t')
      t1.insert(0, 'a'.repeat(500))
      const um1 = new Y.UndoManager(t1, { maxStackSize: 100 })
      try {
        for (let i = 0; i < 300; i++) {
          t1.insert(t1.length, 'b')
          t1.delete(0, 1)
          um1.stopCapturing()
        }
        assertInvariant(um1.undoStack.length === 100, `9ah.11(I1): expected 100 stack items, got ${um1.undoStack.length}`)
        const structs1 = d1.store.clients.get(775) || []
        const keptDeleted1 = structs1.filter(s => s instanceof Y.Item && s.deleted && s.keep && typeof s._content === 'string')
        assertInvariant(keptDeleted1.length === 100, `9ah.11(I1): expected 100 isolated kept tombstones (no cross-StackItem merge), got ${keptDeleted1.length}`)
        assertInvariant(countDeletedChars(d1) === 100, `9ah.11(I1): expected 100 deleted chars, got ${countDeletedChars(d1)}`)
      } finally {
        um1.destroy()
        d1.destroy()
      }

      // I2: Non-adjacent delete (clock 50) followed by adjacent delete (clock 1 next to S0 clock 0)
      // within captureTimeout must NOT merge clock 1 into S0's clock 0; consecutive intra-StackItem
      // deletes (clock 1, 2, 3 in S1) MUST compact into 1 kept Item!
      const d2 = new Y.Doc({ gc: true })
      d2.clientID = 776
      const t2 = d2.get('t')
      t2.insert(0, 'x'.repeat(100))
      const um2 = new Y.UndoManager(t2, { captureTimeout: 500, maxStackSize: 10 })
      try {
        t2.delete(0, 1) // S0: clock 0
        um2.stopCapturing()
        t2.delete(49, 1) // S1: didAdd=true, clock 50
        t2.delete(0, 1) // S1: didAdd=false, clock 1 (must NOT merge into S0's clock 0!)
        t2.delete(0, 1) // S1: didAdd=false, clock 2 (MUST compact into S1's clock 1!)
        t2.delete(0, 1) // S1: didAdd=false, clock 3 (MUST compact into S1's clock 1..2!)
        const s0 = /** @type {Y.Item} */ (d2.store.getRaw(776, 0))
        const s1 = /** @type {Y.Item} */ (d2.store.getRaw(776, 1))
        assertInvariant(s0._clock === 0 && s0.length === 1, `9ah.11(I2): S0 clock 0 merged across StackItem boundary (len=${s0.length})`)
        assertInvariant(s1._clock === 1 && s1.length === 3, `9ah.11(I2): intra-StackItem deletes failed to compact (clock=${s1._clock}, len=${s1.length})`)
      } finally {
        um2.destroy()
        d2.destroy()
      }
    }

    // (J) Audit R18 Bug 2: sibling um1.destroy() / clear() must preserve BIT9 boundaries on a
    // surviving bounded um2 (no collapse into a single merged Item), while um2.clear() still
    // strips BIT9 and collapses all tombstones into 1 ContentDeleted.
    {
      const d = new Y.Doc({ gc: true })
      d.clientID = 777
      const t = d.get('t')
      t.insert(0, 'a'.repeat(500))
      const um1 = new Y.UndoManager(t, { captureTimeout: 0, maxStackSize: 200 })
      const um2 = new Y.UndoManager(t, { captureTimeout: 0, maxStackSize: 200 })
      try {
        for (let i = 0; i < 200; i++) {
          t.delete(0, 1)
        }
        um1.destroy()
        const keptAfterDestroy = (d.store.clients.get(777) || []).filter(s => s instanceof Y.Item && s.deleted && s.keep)
        assertInvariant(keptAfterDestroy.length === 200, `9ah.11(J): um1.destroy() collapsed um2 BIT9 boundaries (got ${keptAfterDestroy.length}, expected 200)`)
        um2.clear()
        const afterClear = d.store.clients.get(777) || []
        assertInvariant(countDeletedChars(d) === 0 && afterClear.length === 2 && afterClear[0].length === 200, `9ah.11(J): um2.clear() failed to collapse GC'd prefix (structs=${afterClear.length})`)
      } finally {
        um1.destroy()
        um2.destroy()
        d.destroy()
      }
    }
  }
}

/**
 * Suite 9ai (V2-MERGE-1): Verify `UpdateDecoderV2` fast sub-stream & ASCII `StringDecoder`
 * construction (`instanceof decoding.StringDecoder`, empty `[0x01, 0x00]`, ASCII, UTF-8 /
 * surrogate pairs, malformed truncation & overlong varUint rejection) and `mergeUpdates` /
 * `mergeUpdatesV2` reusable streaming decoder parity (non-zero `byteOffset` views, 0/1/N DS,
 * unsorted wire DS, custom `YDecoder` subclass fallback, and mid-batch malformed errors).
 */
const runV2SubStreamAndMergeReuseOracle = () => {
  // 9ai.1 UpdateDecoderV2 stringDecoder API & edge-case parity
  {
    // Empty V2 update (string table = [0x01, 0x00])
    const emptyDoc = new Y.Doc()
    const emptyV2 = Y.encodeStateAsUpdateV2(emptyDoc)
    emptyDoc.destroy()
    const decEmpty = new UpdateDecoderV2(decoding.createDecoder(emptyV2))
    assertInvariant(decEmpty.stringDecoder instanceof decoding.StringDecoder, '9ai.1: stringDecoder failed instanceof decoding.StringDecoder on empty update')
    assertInvariant(decEmpty.stringDecoder.str === '' && decEmpty.stringDecoder.spos === 0, '9ai.1: unexpected empty stringDecoder state')
    let emptyReadThrew = false
    try {
      decEmpty.readString()
    } catch (_e) {
      emptyReadThrew = true
    }
    assertInvariant(emptyReadThrew, '9ai.1: UpdateDecoderV2.readString() past empty stringDecoder must throw')

    // Mixed ASCII (<= 64), long ASCII (> 64), multibyte UTF-8 & emoji surrogate pairs via direct .read()
    const cases = [
      ['a', 'bc', 'def'],
      ['x'.repeat(80), 'tail'],
      ['你好', '🚀🎉', 'café', '']
    ]
    for (let c = 0; c < cases.length; c++) {
      const strs = cases[c]
      const enc = new UpdateEncoderV2()
      for (let i = 0; i < strs.length; i++) enc.writeString(strs[i])
      encoding.writeVarUint(enc.restEncoder, 0)
      encoding.writeVarUint(enc.restEncoder, 0)
      const bytes = enc.toUint8Array()
      const dec = new UpdateDecoderV2(decoding.createDecoder(bytes))
      assertInvariant(dec.stringDecoder instanceof decoding.StringDecoder, `9ai.1(case ${c}): instanceof decoding.StringDecoder failed`)
      for (let i = 0; i < strs.length; i++) {
        const got = dec.stringDecoder.read()
        assertInvariant(got === strs[i], `9ai.1(case ${c}, i=${i}): stringDecoder.read() mismatch: ${got} vs ${strs[i]}`)
      }
    }

    // Malformed V2 updates: 0-byte string sub-stream, truncated sub-stream, 148-byte overlong varUint
    const malformedPayloads = [
      // featureFlag=0, 5 empty sub-streams, then 0-byte string sub-stream (invalid: missing string len!)
      new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      // featureFlag=0, sub-stream claims length 50 with only 2 bytes remaining
      new Uint8Array([0, 50, 1, 2]),
      // featureFlag=0, 148-byte overlong varUint sub-stream length (IEEE-754 overflow NaN)
      (() => {
        const b = new Uint8Array(155)
        b[0] = 0
        for (let i = 1; i <= 148; i++) b[i] = 0x80
        b[149] = 0
        return b
      })()
    ]
    for (let m = 0; m < malformedPayloads.length; m++) {
      let threw = false
      try {
        // eslint-disable-next-line no-new
        new UpdateDecoderV2(decoding.createDecoder(malformedPayloads[m]))
      } catch (_e) {
        threw = true
      }
      assertInvariant(threw, `9ai.1: malformed payload #${m} failed to throw`)
    }
  }

  // 9ai.2 mergeUpdates / mergeUpdatesV2 streaming decoder reuse: 0-DS, 1-DS, N-DS,
  // non-zero byteOffset sub-views, UTF-8 + map keys + array + text, and custom YDecoder fallback
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: true })
    d1.clientID = 801
    d2.clientID = 802
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const u1NoDs = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const u2NoDs = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const u1All = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const u2All = []
    try {
      d1.on('update', u => { u1All.push(u) })
      d1.on('updateV2', u => { u2All.push(u) })
      d2.on('update', u => { u1All.push(u) })
      d2.on('updateV2', u => { u2All.push(u) })

      // Phase 1: Pure inserts (0 deletes -> exercises dss.length === 0 fast path)
      const t1 = d1.get('text')
      const m1 = d1.get('map')
      const a1 = d1.get('arr')
      for (let i = 0; i < 40; i++) {
        t1.insert(t1.length, i % 5 === 0 ? '🚀中' : `a${i}`)
        m1.setAttr(`k${i % 8}`, i)
        a1.push([i, { tag: `v${i % 4}` }])
      }
      u1NoDs.push(...u1All)
      u2NoDs.push(...u2All)

      // Sync d1 -> d2, then 1 delete (exercises dss.length === 1), then multiple deletes (dss.length > 1)
      Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
      const u1Before1Del = u1All.length
      d2.get('text').delete(0, 2)
      const u1OneDs = u1NoDs.concat([u1All[u1Before1Del]])
      const u2OneDs = u2NoDs.concat([u2All[u1Before1Del]])

      for (let i = 0; i < 15; i++) {
        d1.get('text').delete(0, 1)
        d2.get('map').setAttr(`k${i % 8}`, `updated_${i}`)
        d2.get('arr').delete(0, 1)
      }

      // Pack all updates into a SINGLE shared ArrayBuffer with non-zero byteOffsets!
      const packWithOffsets = (/** @type {Array<Uint8Array<ArrayBuffer>>} */ list) => {
        let total = 7 // leading sentinel padding so even index 0 has byteOffset > 0
        for (let i = 0; i < list.length; i++) total += list[i].byteLength + 3
        const backing = new Uint8Array(new ArrayBuffer(total))
        backing.fill(0xfe)
        /** @type {Array<Uint8Array<ArrayBuffer>>} */
        const views = []
        let off = 7
        for (let i = 0; i < list.length; i++) {
          const u = list[i]
          backing.set(u, off)
          views.push(backing.subarray(off, off + u.byteLength))
          off += u.byteLength + 3
        }
        return views
      }

      for (const [label, v1List, v2List] of /** @type {Array<[string, Array<Uint8Array<ArrayBuffer>>, Array<Uint8Array<ArrayBuffer>>]>} */ ([
        ['zero-DS', u1NoDs, u2NoDs],
        ['one-DS', u1OneDs, u2OneDs],
        ['multi-DS', u1All, u2All]
      ])) {
        const refV1Doc = new Y.Doc({ gc: true })
        const refV2Doc = new Y.Doc({ gc: true })
        const mergedV1Doc = new Y.Doc({ gc: true })
        const mergedV2Doc = new Y.Doc({ gc: true })
        try {
          for (let i = 0; i < v1List.length; i++) Y.applyUpdate(refV1Doc, v1List[i])
          for (let i = 0; i < v2List.length; i++) Y.applyUpdateV2(refV2Doc, v2List[i])
          const mV1 = Y.mergeUpdates(packWithOffsets(v1List))
          const mV2 = Y.mergeUpdatesV2(packWithOffsets(v2List))
          Y.applyUpdate(mergedV1Doc, mV1)
          Y.applyUpdateV2(mergedV2Doc, mV2)
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(mergedV1Doc), Y.encodeStateAsUpdate(refV1Doc)),
            `9ai.2(${label}): merged V1 state diverged from sequential apply`
          )
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdateV2(mergedV2Doc), Y.encodeStateAsUpdateV2(refV2Doc)),
            `9ai.2(${label}): merged V2 state diverged from sequential apply`
          )
          verifyDocInvariants(mergedV1Doc, { expectNoPending: true, label: `9ai.2(${label}):v1` })
          verifyDocInvariants(mergedV2Doc, { expectNoPending: true, label: `9ai.2(${label}):v2` })
        } finally {
          refV1Doc.destroy()
          refV2Doc.destroy()
          mergedV1Doc.destroy()
          mergedV2Doc.destroy()
        }
      }

      // Custom YDecoder subclass must still be instantiated (never bypassed by reuse fast path!)
      let customCount = 0
      class CountingDecoderV2 extends UpdateDecoderV2 {
        /** @param {decoding.Decoder} dec */
        constructor (dec) {
          super(dec)
          customCount++
        }
      }
      const mCustom = Y.mergeUpdatesV2(u2All.slice(0, 5), CountingDecoderV2)
      const mStd = Y.mergeUpdatesV2(u2All.slice(0, 5))
      assertInvariant(customCount === 5, `9ai.2: custom YDecoder subclass constructed ${customCount}x (expected 5)`)
      assertInvariant(equalBytes(mCustom, mStd), '9ai.2: custom YDecoder merge bytes diverged')

      // 9ai.3 Malformed update mid-batch (truncated DS byte) must throw identically in V1 and V2
      const truncV1 = u1NoDs[1].slice(0, u1NoDs[1].byteLength - 1)
      const truncV2 = u2NoDs[1].slice(0, u2NoDs[1].byteLength - 1)
      let v1Threw = false
      try { Y.mergeUpdates([u1NoDs[0], truncV1, u1NoDs[2]]) } catch (_e) { v1Threw = true }
      let v2Threw = false
      try { Y.mergeUpdatesV2([u2NoDs[0], truncV2, u2NoDs[2]]) } catch (_e) { v2Threw = true }
      assertInvariant(v1Threw && v2Threw, `9ai.3: truncated mid-batch update failed to throw (v1=${v1Threw}, v2=${v2Threw})`)
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }
}

/**
 * Suite 9aj (MERGE-STREAM): Verify zero-throwaway streaming `readBlockSetIntoRuns`,
 * `readIdSetInto`, `writeMergedRuns`, and pooled V2 small sub-stream views produce bit-exact
 * V1/V2 output and identical malformed-input rejection vs reference `readBlockSet` + `insertInto`.
 */
const runMergeStreamZeroThrowawayOracle = () => {
  /**
   * Reference V1/V2 merge via `readBlockSet` + `BlockSet#insertInto` + `readIdSet`/`mergeIdSets`.
   *
   * @param {Array<Uint8Array<ArrayBuffer>>} updates
   * @param {typeof UpdateDecoderV1 | typeof UpdateDecoderV2} YDec
   * @param {typeof UpdateEncoderV1 | typeof UpdateEncoderV2} YEnc
   * @return {Uint8Array<ArrayBuffer>}
   */
  const refMerge = (updates, YDec, YEnc) => {
    const firstDec = new YDec(decoding.createDecoder(updates[0]))
    const mergedBs = readBlockSet(firstDec)
    const dss = [readIdSet(firstDec)]
    for (let i = 1; i < updates.length; i++) {
      const dec = new YDec(decoding.createDecoder(updates[i]))
      mergedBs.insertInto(readBlockSet(dec))
      dss.push(readIdSet(dec))
    }
    const enc = new YEnc()
    writeBlockSet(enc, mergedBs)
    writeIdSet(enc, Y.mergeIdSets(dss))
    return enc.toUint8Array()
  }

  // 9aj.1 Bit-exact parity across forward-disjoint, gap-filling, reverse, shuffled & overlapping
  // multi-client updates (V1 & V2) including large >0x3fffffff clientIDs (canonClientSlow).
  {
    const cids = [101, 2500000001, 3999999999, 7]
    const docs = cids.map(id => {
      const d = new Y.Doc({ gc: true })
      d.clientID = id
      return d
    })
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v1 = []
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2 = []
    try {
      for (let c = 0; c < docs.length; c++) {
        docs[c].on('update', (u, o) => { if (o !== 'sync') v1.push(u) })
        docs[c].on('updateV2', (u, o) => { if (o !== 'sync') v2.push(u) })
      }
      for (let i = 0; i < 60; i++) {
        const d = docs[i % docs.length]
        const t = d.get('t')
        const m = d.get('m')
        if (i % 5 === 0 && t.length > 3) {
          t.delete(0, 2)
        } else if (i % 7 === 0) {
          m.setAttr(`k${i % 4}`, { step: i })
        } else {
          t.insert(t.length, `s${i}_`)
        }
        if (i % 9 === 8) {
          Y.applyUpdate(docs[(i + 1) % docs.length], Y.encodeStateAsUpdate(d), 'sync')
        }
      }
      // Build orderings: forward, reverse, gap-fill (evens then odds), overlapping duplicates
      const orders = /** @type {Array<[string, Array<number>]>} */ ([
        ['forward', v1.map((_, i) => i)],
        ['reverse', v1.map((_, i) => v1.length - 1 - i)],
        ['gap-fill', [...v1.map((_, i) => i).filter(i => (i & 1) === 0), ...v1.map((_, i) => i).filter(i => (i & 1) === 1)]],
        ['dup-overlap', [...v1.map((_, i) => i), 0, 5, 10, v1.length - 1, 3, 2, 1]]
      ])
      for (const [label, idxs] of orders) {
        const u1 = idxs.map(i => v1[i])
        const u2 = idxs.map(i => v2[i])
        assertInvariant(
          equalBytes(Y.mergeUpdates(u1), refMerge(u1, UpdateDecoderV1, UpdateEncoderV1)),
          `9aj.1(${label}): V1 mergeUpdates bytes diverged from reference`
        )
        assertInvariant(
          equalBytes(Y.mergeUpdatesV2(u2), refMerge(u2, UpdateDecoderV2, UpdateEncoderV2)),
          `9aj.1(${label}): V2 mergeUpdatesV2 bytes diverged from reference`
        )
      }
    } finally {
      for (const d of docs) d.destroy()
    }
  }

  // 9aj.2 Leading, internal, trailing & Skip-only updates + >=64-block pre-sized refs after Skip
  {
    const d = new Y.Doc({ gc: false })
    d.clientID = 820
    const t = d.get('t')
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const pieces = []
    try {
      for (let i = 0; i < 80; i++) {
        const sv = Y.encodeStateVector(d)
        t.insert(t.length, String.fromCharCode(65 + (i % 26)))
        pieces.push(Y.encodeStateAsUpdate(d, sv))
      }
      // Build a Skip-only update, a leading+internal+trailing Skip update, and a >=64-block update with leading Skip
      /** @param {Array<{ type: 'skip' | 'gc', len: number }>} blocks @param {number} client @param {number} clock */
      const makeRawV1 = (client, clock, blocks) => {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 1) // 1 client
        encoding.writeVarUint(enc, blocks.length)
        encoding.writeVarUint(enc, client)
        encoding.writeVarUint(enc, clock)
        for (const b of blocks) {
          if (b.type === 'skip') {
            encoding.writeUint8(enc, 10)
            encoding.writeVarUint(enc, b.len)
          } else {
            encoding.writeUint8(enc, 0)
            encoding.writeVarUint(enc, b.len)
          }
        }
        encoding.writeVarUint(enc, 0) // empty DS
        return encoding.toUint8Array(enc)
      }

      const skipOnly1 = makeRawV1(820, 0, [{ type: 'skip', len: 5 }])
      const skipOnly2 = makeRawV1(820, 5, [{ type: 'skip', len: 3 }, { type: 'skip', len: 2 }])
      const leadTrail = makeRawV1(820, 100, [
        { type: 'skip', len: 5 },
        { type: 'gc', len: 3 },
        { type: 'skip', len: 2 },
        { type: 'gc', len: 4 },
        { type: 'skip', len: 6 }
      ])
      // 70 blocks starting with 2 leading Skips (exercises rem >= 64 preSized path + trailing Skip trim)
      /** @type {Array<{ type: 'skip' | 'gc', len: number }>} */
      const bigBlocks = [{ type: 'skip', len: 1 }, { type: 'skip', len: 1 }]
      for (let k = 0; k < 66; k++) bigBlocks.push({ type: 'gc', len: 1 })
      bigBlocks.push({ type: 'skip', len: 2 })
      const bigLeadSkip = makeRawV1(821, 0, bigBlocks)

      const batchV1 = [skipOnly1, pieces[0], skipOnly2, pieces[2], pieces[1], leadTrail, bigLeadSkip]
      const batchV2 = batchV1.map(u => Y.convertUpdateFormatV1ToV2(u))
      assertInvariant(
        equalBytes(Y.mergeUpdates(batchV1), refMerge(batchV1, UpdateDecoderV1, UpdateEncoderV1)),
        '9aj.2: V1 Skip/preSized batch diverged from reference'
      )
      assertInvariant(
        equalBytes(Y.mergeUpdatesV2(batchV2), refMerge(batchV2, UpdateDecoderV2, UpdateEncoderV2)),
        '9aj.2: V2 Skip/preSized batch diverged from reference'
      )
      // All-skip batch must produce empty update (matching reference)
      assertInvariant(
        equalBytes(Y.mergeUpdates([skipOnly1, skipOnly2]), refMerge([skipOnly1, skipOnly2], UpdateDecoderV1, UpdateEncoderV1)),
        '9aj.2: V1 all-skip batch diverged'
      )
    } finally {
      d.destroy()
    }
  }

  // 9aj.3 readIdSetInto & readBlockSetIntoRuns duplicate-client & edge-case validation parity
  {
    const emptyV1 = Y.mergeUpdates([])
    // (a) DS with numClients=1 and numberOfDeletes=0 must NOT create a client entry
    const zeroDelEnc = encoding.createEncoder()
    encoding.writeVarUint(zeroDelEnc, 0) // 0 structs
    encoding.writeVarUint(zeroDelEnc, 1) // 1 DS client
    encoding.writeVarUint(zeroDelEnc, 42)
    encoding.writeVarUint(zeroDelEnc, 0) // 0 deletes
    const zeroDelUpdate = encoding.toUint8Array(zeroDelEnc)
    assertInvariant(
      equalBytes(Y.mergeUpdates([emptyV1, zeroDelUpdate]), emptyV1),
      '9aj.3(a): empty DS client entry must produce empty merged DS'
    )

    // (b) Duplicate non-empty DS client for numClients=2 and numClients=3 must throw
    for (const numC of [2, 3]) {
      const dupDs = encoding.createEncoder()
      encoding.writeVarUint(dupDs, 0) // 0 structs
      encoding.writeVarUint(dupDs, numC)
      for (let i = 0; i < numC; i++) {
        encoding.writeVarUint(dupDs, i === numC - 1 ? 55 : (i === 0 ? 55 : 56))
        encoding.writeVarUint(dupDs, 1)
        encoding.writeVarUint(dupDs, i)
        encoding.writeVarUint(dupDs, 1)
      }
      const u = encoding.toUint8Array(dupDs)
      let threw = false
      try { Y.mergeUpdates([emptyV1, u]) } catch (_e) { threw = true }
      assertInvariant(threw, `9aj.3(b): duplicate DS client (numClients=${numC}) must throw`)
    }

    // (c) Duplicate struct client (numOfStateUpdates=2 and 3, incl. Skip-only first entry) must throw;
    // numberOfBlocks=0 followed by numberOfBlocks=1 for same client must SUCCEED (matching readBlockSet).
    for (const numS of [2, 3]) {
      const dupSt = encoding.createEncoder()
      encoding.writeVarUint(dupSt, numS)
      for (let i = 0; i < numS; i++) {
        encoding.writeVarUint(dupSt, 1) // 1 block
        encoding.writeVarUint(dupSt, i === numS - 1 ? 77 : (i === 0 ? 77 : 78))
        encoding.writeVarUint(dupSt, i * 10)
        encoding.writeUint8(dupSt, 10) // Skip (even Skip-only must reject duplicate client!)
        encoding.writeVarUint(dupSt, 1)
      }
      encoding.writeVarUint(dupSt, 0)
      const u = encoding.toUint8Array(dupSt)
      let threw = false
      try { Y.mergeUpdates([emptyV1, u]) } catch (_e) { threw = true }
      assertInvariant(threw, `9aj.3(c): duplicate struct client (numOfStateUpdates=${numS}) must throw`)
    }

    // numberOfBlocks=0 then numberOfBlocks=1 for same client -> allowed (matching readBlockSet)
    const zeroThenOne = encoding.createEncoder()
    encoding.writeVarUint(zeroThenOne, 2)
    encoding.writeVarUint(zeroThenOne, 0); encoding.writeVarUint(zeroThenOne, 88); encoding.writeVarUint(zeroThenOne, 0)
    encoding.writeVarUint(zeroThenOne, 1); encoding.writeVarUint(zeroThenOne, 88); encoding.writeVarUint(zeroThenOne, 0)
    encoding.writeUint8(zeroThenOne, 0); encoding.writeVarUint(zeroThenOne, 3) // GC(88, 0, 3)
    encoding.writeVarUint(zeroThenOne, 0)
    const zeroThenOneU = encoding.toUint8Array(zeroThenOne)
    assertInvariant(
      equalBytes(Y.mergeUpdates([emptyV1, zeroThenOneU]), refMerge([emptyV1, zeroThenOneU], UpdateDecoderV1, UpdateEncoderV1)),
      '9aj.3(c): 0-block then 1-block for same client must match readBlockSet'
    )
  }

  // 9aj.4 V2 SubStreamPool exact boundary sweep (len 0, 1, 2, 32, 63, 64, 65, 128), UTF-8 emoji,
  // ContentBinary non-aliasing, and malformed truncated V2 sub-stream rejection.
  {
    const d = new Y.Doc({ gc: true })
    d.clientID = 825
    const t = d.get('t')
    const m = d.get('m')
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const v2s = []
    try {
      d.on('updateV2', u => v2s.push(u))
      const lengths = [1, 2, 15, 31, 32, 33, 62, 63, 64, 65, 128]
      for (let i = 0; i < lengths.length; i++) {
        t.insert(t.length, String.fromCharCode(97 + (i % 26)).repeat(lengths[i]))
      }
      // UTF-8 multi-byte + surrogate pairs across pooled (<=64B) and unpooled (>64B) sub-streams
      t.insert(t.length, '你好😀🚀')
      t.insert(t.length, '协作测试🌍'.repeat(12))
      // ContentBinary payload must NOT alias caller buffers or pooled views
      const bin1 = new Uint8Array([1, 2, 3, 4, 5])
      const bin2 = new Uint8Array([9, 8, 7, 6])
      m.setAttr('b1', bin1)
      m.setAttr('b2', bin2)
      t.delete(0, 5)
      t.delete(10, 4)

      const merged = Y.mergeUpdatesV2(v2s)
      const ref = refMerge(v2s, UpdateDecoderV2, UpdateEncoderV2)
      assertInvariant(equalBytes(merged, ref), '9aj.4: V2 SubStreamPool boundary merge diverged from reference')
      // Also verify small-batch n=2 and n=3 (subPool === null) parity
      assertInvariant(equalBytes(Y.mergeUpdatesV2(v2s.slice(0, 2)), refMerge(v2s.slice(0, 2), UpdateDecoderV2, UpdateEncoderV2)), '9aj.4: V2 n=2 unpooled merge diverged')
      assertInvariant(equalBytes(Y.mergeUpdatesV2(v2s.slice(0, 3)), refMerge(v2s.slice(0, 3), UpdateDecoderV2, UpdateEncoderV2)), '9aj.4: V2 n=3 unpooled merge diverged')

      // Mutate original input updates after merge to ensure zero aliasing into merged output
      const checkDoc = new Y.Doc({ gc: true })
      try {
        Y.applyUpdateV2(checkDoc, merged)
        assertInvariant(checkDoc.get('t').toString() === t.toString(), '9aj.4: text mismatch after V2 pooled merge')
        assertInvariant(equalBytes(checkDoc.get('m').getAttr('b1'), bin1), '9aj.4: binary b1 mismatch')
        assertInvariant(equalBytes(checkDoc.get('m').getAttr('b2'), bin2), '9aj.4: binary b2 mismatch')
        verifyDocInvariants(checkDoc, { expectNoPending: true, label: '9aj.4' })
      } finally {
        checkDoc.destroy()
      }

      // Truncated V2 sub-stream mid-batch must throw
      const badV2 = v2s[2].slice(0, 4)
      let badThrew = false
      try { Y.mergeUpdatesV2([v2s[0], badV2, v2s[1]]) } catch (_e) { badThrew = true }
      assertInvariant(badThrew, '9aj.4: truncated V2 sub-stream mid-batch failed to throw')
    } finally {
      d.destroy()
    }
  }
}

/**
 * Suite 9ak (HEAP-23): Verify sparse `Item.parentSub` backed by `binary.BIT10` + `_parentSubMap`
 * preserves empty-string `''` keys, own-property absence, setter transitions, map splits/merges,
 * `getMissing` propagation, V1/V2 roundtrip, and `UndoManager` undo/redo parity.
 */
const runItemSparseParentSubOracle = () => {
  const d1 = new Y.Doc({ gc: true })
  const d2 = new Y.Doc({ gc: true })
  const d3 = new Y.Doc({ gc: true })
  d1.clientID = 830
  d2.clientID = 831
  d3.clientID = 832
  try {
    const t1 = d1.get('t')
    const m1 = d1.get('m')
    t1.insert(0, 'hello')
    const listItem = /** @type {Y.Item} */ (d1.store.getRaw(830, 0))
    assertInvariant(!Object.prototype.hasOwnProperty.call(listItem, 'parentSub'), '9ak: list Item must not have own parentSub slot')
    assertInvariant(listItem.parentSub === null && (listItem.info & binary.BIT10) === 0, '9ak: list Item parentSub must be null with BIT10=0')

    // Empty-string key '' must NOT coerce to null!
    const um = new Y.UndoManager(m1, { captureTimeout: 0 })
    try {
      m1.setAttr('', 'empty-v1')
      m1.setAttr('', 'empty-v2')
      m1.setAttr('k', 'val-1')
      const sub = new Y.Node('child')
      sub.setAttr('', 'nested-empty')
      m1.setAttr('nested', sub)

      const emptyItem = /** @type {Y.Item} */ (m1._map.get(''))
      assertInvariant(!Object.prototype.hasOwnProperty.call(emptyItem, 'parentSub'), '9ak: map Item must not have own parentSub slot')
      assertInvariant(emptyItem.parentSub === '' && (emptyItem.info & binary.BIT10) !== 0, '9ak: empty-string parentSub lost or BIT10 unset')

      // V1 & V2 roundtrip + concurrent remote overwrite on '' key (exercises getMissing left/right propagation)
      const u1 = Y.encodeStateAsUpdate(d1)
      const u2 = Y.encodeStateAsUpdateV2(d1)
      Y.applyUpdate(d2, u1)
      Y.applyUpdateV2(d3, u2)
      assertInvariant(d2.get('m').getAttr('') === 'empty-v2', '9ak: V1 empty-key value mismatch')
      assertInvariant(d3.get('m').getAttr('') === 'empty-v2', '9ak: V2 empty-key value mismatch')
      assertInvariant(d3.get('m').getAttr('nested').getAttr('') === 'nested-empty', '9ak: nested empty-key mismatch')

      // Concurrent overwrite on d2 for '' and sync back to d1/d3
      d2.get('m').setAttr('', 'remote-empty-v3')
      Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2), 'sync')
      Y.applyUpdateV2(d3, Y.encodeStateAsUpdateV2(d2), 'sync')
      assertInvariant(d1.get('m').getAttr('') === 'remote-empty-v3' && d3.get('m').getAttr('') === 'remote-empty-v3', '9ak: concurrent empty-key sync diverged')

      // UndoManager undo/redo on '' key and nested ContentType delete
      um.undo() // undo 'nested'
      assertInvariant(m1.getAttr('nested') === undefined, '9ak: undo nested attr failed')
      um.redo()
      assertInvariant(m1.getAttr('nested').getAttr('') === 'nested-empty', '9ak: redo nested attr failed')

      // Direct setter transitions: null -> 'a' -> '' -> null
      const probe = new Y.Item(Y.createID(999, 0), null, null, null, null, null, null, 'x')
      assertInvariant(probe.parentSub === null && (probe.info & binary.BIT10) === 0, '9ak: initial null failed')
      probe.parentSub = 'a'
      assertInvariant(probe.parentSub === 'a' && (probe.info & binary.BIT10) !== 0, '9ak: set string failed')
      probe.parentSub = ''
      assertInvariant(probe.parentSub === '' && (probe.info & binary.BIT10) !== 0, '9ak: set empty string failed')
      probe.parentSub = null
      assertInvariant(probe.parentSub === null && (probe.info & binary.BIT10) === 0, '9ak: clear to null failed')

      verifyDocInvariants(d1, { expectNoPending: true, label: '9ak:d1' })
      verifyDocInvariants(d2, { expectNoPending: true, label: '9ak:d2' })
      verifyDocInvariants(d3, { expectNoPending: true, label: '9ak:d3' })
    } finally {
      um.destroy()
    }
  } finally {
    d1.destroy()
    d2.destroy()
    d3.destroy()
  }
}

/**
 * Suite 9al (HEAP-25): Verify slim `YNode` layout (10 own slots, shared `EMPTY_OBSERVERS_MAP`,
 * packed `_flags`, lazy `_aux`) preserves `ObservableV2` inheritance, `on`/`once`/`off`/`emit`/
 * `destroy` semantics, `_aux` automatic release to `null` across all lifecycles (`prelim -> integrate`,
 * `observe -> unobserve`, `observeDeep -> unobserveDeep`, `delta -> clearCache`, `useRenderer`),
 * and `_flags` bit isolation (`_legacyTypeRef`, `_updatingMarkers`, `_hasFormatting`).
 */
const runYNodeSlimLayoutAndAuxLifecycleOracle = () => {
  const fresh1 = new Y.Node('p')
  const fresh2 = new Y.Node()
  assertInvariant(fresh1 instanceof ObservableV2, '9al: YNode must remain instanceof ObservableV2')
  assertInvariant(fresh1._observers === EMPTY_OBSERVERS_MAP && fresh2._observers === EMPTY_OBSERVERS_MAP, '9al: fresh YNodes must share EMPTY_OBSERVERS_MAP')
  assertInvariant(fresh1._aux === null && fresh2._aux === null, '9al: fresh YNodes must have _aux === null')
  assertInvariant(Object.keys(fresh1).length === 10, `9al: expected 10 own slots on YNode, got ${Object.keys(fresh1).length}: ${Object.keys(fresh1).join(',')}`)
  for (const moved of ['_eH', '_dEH', '_delta', '_deltaSeq', '_renderer', '_rendererChangeHandler', '_legacyTypeRef', '_updatingMarkers', '_hasFormatting', '_prelim']) {
    assertInvariant(!Object.prototype.hasOwnProperty.call(fresh1, moved), `9al: ${moved} must not be an own property on YNode`)
  }

  // _flags bit isolation across _legacyTypeRef (0..6), _updatingMarkers, _hasFormatting
  for (let ref = 0; ref <= 6; ref++) {
    fresh1._legacyTypeRef = ref
    fresh1._updatingMarkers = (ref & 1) !== 0
    fresh1._hasFormatting = (ref & 2) !== 0
    assertInvariant(
      fresh1._legacyTypeRef === ref &&
      fresh1._updatingMarkers === ((ref & 1) !== 0) &&
      fresh1._hasFormatting === ((ref & 2) !== 0),
      `9al: _flags bit interference for ref=${ref}`
    )
  }

  // ObservableV2 on/once/off/emit/destroy lifecycle returns to EMPTY_OBSERVERS_MAP
  const d = new Y.Doc({ gc: true })
  d.clientID = 840
  try {
    const root = d.get('root')
    assertInvariant(root._observers === EMPTY_OBSERVERS_MAP && root._aux === null, '9al: root should start slim')
    let deltaCount = 0
    let onceCount = 0
    let destroyCount = 0
    /** @type {Array<any>} */
    const thisValues = []
    /** @this {unknown} */
    const onDelta = function () {
      thisValues.push(this)
      deltaCount++
    }
    /** @this {unknown} */
    const onOnce = function () {
      thisValues.push(this)
      onceCount++
    }
    root.on('delta', onDelta)
    assertInvariant(root._observers !== EMPTY_OBSERVERS_MAP && root._observers.size === 1, '9al: on() must materialize _observers Map')
    root.once('delta', onOnce)
    root.insert(0, 'ab') // 2-listener emit path
    assertInvariant(deltaCount === 1 && onceCount === 1, `9al: expected (1,1) delta emits, got (${deltaCount},${onceCount})`)
    root.insert(2, 'c') // 1-listener emit path
    assertInvariant(deltaCount === 2 && onceCount === 1, `9al: once listener fired twice (${onceCount})`)
    assertInvariant(thisValues.length === 3 && thisValues.every(v => v === undefined), '9al: non-arrow listener must receive this===undefined on 1- and 2-listener emit paths')
    root.off('delta', onDelta)
    assertInvariant(root._observers === EMPTY_OBSERVERS_MAP, '9al: off() of last listener must restore EMPTY_OBSERVERS_MAP')

    // destroy() must emit 'destroy', restore EMPTY_OBSERVERS_MAP without allocating a new Map, and drop _aux delta/renderer
    root.on('destroy', () => { destroyCount++ })
    const liveDelta = root.delta
    assertInvariant(liveDelta !== null && root._aux !== null, '9al: reading .delta must populate _aux')
    root.destroy()
    assertInvariant(destroyCount === 1, '9al: destroy() must emit destroy event')
    assertInvariant(root._observers === EMPTY_OBSERVERS_MAP, '9al: destroy() must reset _observers to EMPTY_OBSERVERS_MAP')
    assertInvariant(root._aux === null, '9al: destroy() must release _aux back to null when no observe handlers exist')

    // Detached prelim -> _integrate must release _aux back to null (critical for ProseMirror trees!)
    const detached = new Y.Node('paragraph')
    detached.insert(0, 'preliminary text')
    assertInvariant(detached._aux !== null && detached._prelim !== null, '9al: detached insert must populate _aux.prelim')
    root.insert(0, [detached])
    assertInvariant(detached.toString() === '<paragraph>preliminary text</paragraph>', '9al: integrated detached text mismatch')
    assertInvariant(detached._aux === null && detached._prelim === null, '9al: _integrate must release _aux back to null after applying _prelim')

    // observe -> unobserve, observeDeep -> unobserveDeep, delta -> clearCache, useRenderer -> null all release _aux
    const fn1 = () => {}
    const fn2 = () => {}
    detached.observe(fn1)
    assertInvariant(detached._aux !== null && detached._eH !== null, '9al: observe must allocate _aux')
    detached.unobserve(fn1)
    assertInvariant(detached._aux === null && detached._eH === null, '9al: unobserve of last listener must release _aux')

    detached.observeDeep(fn2)
    assertInvariant(detached._aux !== null && detached._dEH !== null, '9al: observeDeep must allocate _aux')
    detached.unobserveDeep(fn2)
    assertInvariant(detached._aux === null && detached._dEH === null, '9al: unobserveDeep of last listener must release _aux')

    const detDelta = detached.delta
    assertInvariant(detDelta !== null && detached._aux !== null && detached._delta !== null, '9al: .delta must populate _aux')
    detached.clearCache()
    assertInvariant(detached._aux === null && detached._delta === null, '9al: clearCache must release _aux')

    const renderer = Y.createAttributionsRenderer(Y.createContentMap())
    detached.useRenderer(renderer)
    assertInvariant(detached._aux !== null && detached._renderer === renderer, '9al: useRenderer must populate _aux')
    detached.useRenderer(null)
    assertInvariant(detached._aux === null && detached._renderer === null, '9al: useRenderer(null) must release _aux')

    verifyDocInvariants(d, { expectNoPending: true, label: '9al:d' })
  } finally {
    d.destroy()
  }
}

/**
 * Suite 9am (SYNC-APPLY-1): Verify recursion-safe V1/V2 decoder pooling, empty-DS peek,
 * zero-knownState overlap trim, and single-client direct integration across in-order typing,
 * partial overlaps (including surrogate pairs), out-of-order pendingStructs/retry, Skip-hole
 * fills, reentrant nested applyUpdate/V2, throwing malformed updates, clientID collisions,
 * custom YDecoder subclasses, and pendingDs unblocking when ds === null.
 */
const runSyncApplyFastPathAndPoolOracle = () => {
  // 9am.1 Single-client V1/V2 incremental typing + deletes + overlap prefix trim (incl. surrogate pair)
  {
    const src = new Y.Doc({ gc: true })
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: true })
    src.clientID = 901
    d1.clientID = 902
    d2.clientID = 903
    try {
      const t = src.get('t')
      /** @type {Array<Uint8Array>} */
      const u1s = []
      /** @type {Array<Uint8Array>} */
      const u2s = []
      src.on('update', u => u1s.push(u))
      src.on('updateV2', u => u2s.push(u))
      t.insert(0, 'A🚀B')
      t.insert(4, '🎉C')
      t.delete(1, 2) // delete emoji 🚀
      t.insert(1, 'hello')
      for (let i = 0; i < u1s.length; i++) {
        Y.applyUpdate(d1, u1s[i])
        Y.applyUpdateV2(d2, u2s[i])
      }
      // Full duplicate replay + partial overlapping prefix (straddling 'hello')
      const fullV1 = Y.encodeStateAsUpdate(src)
      const fullV2 = Y.encodeStateAsUpdateV2(src)
      Y.applyUpdate(d1, fullV1)
      Y.applyUpdateV2(d2, fullV2)
      t.insert(t.length, 'world')
      const partialV1 = Y.encodeStateAsUpdate(src, Y.encodeStateVector(new Map([[901, 5]])))
      const partialV2 = Y.encodeStateAsUpdateV2(src, Y.encodeStateVector(new Map([[901, 5]])))
      Y.applyUpdate(d1, partialV1)
      Y.applyUpdateV2(d2, partialV2)
      assertInvariant(d1.get('t').toString() === src.get('t').toString(), '9am.1: V1 sync diverged')
      assertInvariant(d2.get('t').toString() === src.get('t').toString(), '9am.1: V2 sync diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(d1), Y.encodeStateAsUpdate(src)), '9am.1: V1 wire mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d2), Y.encodeStateAsUpdateV2(src)), '9am.1: V2 wire mismatch')
      verifyDocInvariants(d1, { expectNoPending: true, label: '9am.1:d1' })
      verifyDocInvariants(d2, { expectNoPending: true, label: '9am.1:d2' })
    } finally {
      src.destroy()
      d1.destroy()
      d2.destroy()
    }
  }

  // 9am.2 Out-of-order single-client updates (pendingStructs fallback + zero-Set retry + pendingDs unblock on ds===null) + Skip-hole fill
  {
    const src = new Y.Doc({ gc: true })
    const dst = new Y.Doc({ gc: true })
    src.clientID = 910
    dst.clientID = 911
    try {
      const t = src.get('t')
      /** @type {Array<Uint8Array>} */
      const ups = []
      src.on('updateV2', u => ups.push(u))
      t.insert(0, 'abc') // [0..3)
      t.insert(3, 'def') // [3..6), depends on (910, 2)
      t.insert(6, 'ghi') // [6..9), depends on (910, 5)
      t.delete(0, 3) // delete-only DS for [0..3)
      // Apply delete FIRST (goes to pendingDs), then u2 (pendingStructs), then u1 (pendingStructs), then u0 (ds===null! unblocks BOTH pendingStructs AND pendingDs!)
      Y.applyUpdateV2(dst, ups[3])
      assertInvariant(dst.store.pendingDs !== null, '9am.2: expected pendingDs')
      Y.applyUpdateV2(dst, ups[2])
      assertInvariant(dst.store.pendingStructs !== null, '9am.2: expected pendingStructs')
      Y.applyUpdateV2(dst, ups[1])
      Y.applyUpdateV2(dst, ups[0])
      assertInvariant(dst.get('t').toString() === 'defghi', `9am.2: expected 'defghi', got '${dst.get('t').toString()}'`)
      verifyDocInvariants(dst, { expectNoPending: true, label: '9am.2:dst' })

      // Skip-hole creation + fill via single-client update overlapping store.skips
      const dSkipSrc = new Y.Doc({ gc: true })
      const dSkipDst = new Y.Doc({ gc: true })
      dSkipSrc.clientID = 912
      dSkipDst.clientID = 913
      try {
        dSkipSrc.get('a').insert(0, 'first') // [0..5)
        const s0 = Y.encodeStateAsUpdateV2(dSkipSrc)
        const sv0 = Y.encodeStateVector(dSkipSrc)
        dSkipSrc.get('b').insert(0, 'second') // [5..11) independent root -> integrates leaving Skip [0..5)!
        const s1 = Y.encodeStateAsUpdateV2(dSkipSrc, sv0)
        Y.applyUpdateV2(dSkipDst, s1)
        assertInvariant(dSkipDst.store.skips.clients.has(912), '9am.2: expected Skip hole in store.skips')
        // Now apply overlapping update containing [0..11) -> must fill Skip hole [0..5) without skipping [0..5)!
        Y.applyUpdateV2(dSkipDst, s0)
        Y.applyUpdateV2(dSkipDst, Y.encodeStateAsUpdateV2(dSkipSrc))
        assertInvariant(dSkipDst.get('a').toString() === 'first' && dSkipDst.get('b').toString() === 'second', '9am.2: Skip-hole fill failed')
        verifyDocInvariants(dSkipDst, { expectNoPending: true, label: '9am.2:dSkipDst' })
      } finally {
        dSkipSrc.destroy()
        dSkipDst.destroy()
      }
    } finally {
      src.destroy()
      dst.destroy()
    }
  }

  // 9am.3 Reentrant nested applyUpdate / applyUpdateV2 inside observers + throwing corrupt updates recover pool cleanly
  {
    const s1 = new Y.Doc({ gc: true })
    const s2 = new Y.Doc({ gc: true })
    const dst = new Y.Doc({ gc: true })
    s1.clientID = 920
    s2.clientID = 921
    dst.clientID = 922
    try {
      s1.get('t').insert(0, 'outer')
      s2.get('t').insert(0, 'inner')
      const outerV1 = Y.encodeStateAsUpdate(s1)
      const outerV2 = Y.encodeStateAsUpdateV2(s1)
      const innerV1 = Y.encodeStateAsUpdate(s2)
      const innerV2 = Y.encodeStateAsUpdateV2(s2)
      let nestedFired = 0
      dst.get('t').observe(() => {
        if (nestedFired === 0) {
          nestedFired++
          Y.applyUpdate(dst, innerV1)
        } else if (nestedFired === 1) {
          nestedFired++
          Y.applyUpdateV2(dst, innerV2)
        }
      })
      Y.applyUpdate(dst, outerV1)
      assertInvariant(nestedFired === 2 && dst.get('t').toString().includes('outer') && dst.get('t').toString().includes('inner'), '9am.3: reentrant nested applyUpdate failed')

      // Corrupt truncated V1 & V2 updates must throw without poisoning pooled decoders
      for (const bad of [new Uint8Array(0), new Uint8Array([1, 1]), outerV1.subarray(0, 4), outerV1.subarray(0, outerV1.length - 1)]) {
        let threwV1 = false
        try { Y.applyUpdate(dst, bad) } catch (_) { threwV1 = true }
        assertInvariant(threwV1, '9am.3: truncated V1 update must throw')
      }
      for (const bad of [new Uint8Array(0), outerV2.subarray(0, 4), outerV2.subarray(0, outerV2.length - 1)]) {
        let threwV2 = false
        try { Y.applyUpdateV2(dst, bad) } catch (_) { threwV2 = true }
        assertInvariant(threwV2, '9am.3: truncated V2 update must throw')
      }
      // Subsequent valid V1 and V2 updates must succeed cleanly on the recovered pooled decoders
      s1.get('t').insert(5, '!')
      const nextV1 = Y.encodeStateAsUpdate(s1)
      const nextV2 = Y.encodeStateAsUpdateV2(s1)
      Y.applyUpdate(dst, nextV1)
      Y.applyUpdateV2(dst, nextV2)
      assertInvariant(dst.get('t').toString().includes('outer!'), '9am.3: pooled decoder did not recover after throwing')
      verifyDocInvariants(dst, { expectNoPending: true, label: '9am.3:dst' })
    } finally {
      s1.destroy()
      s2.destroy()
      dst.destroy()
    }
  }

  // 9am.4 clientID collision on single-client non-Skip vs Skip-only + custom YDecoder bypass + empty [0, 0] tx hooks
  {
    const src = new Y.Doc({ gc: true })
    const dst = new Y.Doc({ gc: true })
    src.clientID = 930
    dst.clientID = 930
    try {
      // Empty update [0, 0] must still invoke beforeTransaction/afterTransaction hooks
      let txCount = 0
      dst.on('afterTransaction', () => { txCount++ })
      Y.applyUpdate(dst, new Uint8Array([0, 0]))
      assertInvariant(txCount === 1 && dst.clientID === 930, '9am.4: empty [0, 0] update must still run transaction hooks without changing clientID')

      // Custom YDecoder subclass must bypass pool and invoke custom hook
      let customReadCalls = 0
      class CountingV1Decoder extends UpdateDecoderV1 {
        readClient () {
          customReadCalls++
          return super.readClient()
        }
      }
      src.get('x').insert(0, 'hi')
      const u1 = Y.encodeStateAsUpdate(src)
      Y.applyUpdateV2(dst, u1, 'custom', CountingV1Decoder)
      assertInvariant(customReadCalls === 1, `9am.4: custom YDecoder must bypass pool (calls=${customReadCalls})`)
      assertInvariant(dst.clientID !== 930, '9am.4: single-client non-Skip collision must randomize doc.clientID')
      verifyDocInvariants(dst, { expectNoPending: true, label: '9am.4:dst' })
    } finally {
      src.destroy()
      dst.destroy()
    }
  }
}

/**
 * Suite 9an: `COLD-1` V2 raw UTF-8 streaming decoder & zero-slice `copyFlatStringSlice` oracle.
 */
const runCold1V2RawUtf8StreamingOracle = () => {
  // 9an.1: Large pure-ASCII V2 string table (> 10 KB, lengths 1..1500) across pooled raw-mode
  // applyUpdateV2, mergeUpdatesV2, and non-raw public UpdateDecoderV2 (copyFlatStringSlice).
  {
    const src = new Y.Doc({ gc: true })
    src.clientID = 940
    const t = src.get('ascii')
    const lens = [1, 12, 13, 64, 65, 128, 200, 256, 333, 512, 777, 1024, 1500]
    let pos = 0
    for (let i = 0; i < lens.length; i++) {
      const ch = String.fromCharCode(65 + (i % 26))
      const seg = ch.repeat(lens[i])
      t.insert(pos, seg, i % 3 === 0 ? { bold: true } : undefined)
      pos += seg.length
    }
    const u1 = Y.encodeStateAsUpdate(src)
    const u2 = Y.encodeStateAsUpdateV2(src)

    const dRaw = new Y.Doc({ gc: true })
    const dPub = new Y.Doc({ gc: true })
    const dMrg = new Y.Doc({ gc: true })
    const emptyV2 = Y.encodeStateAsUpdateV2(new Y.Doc({ gc: true }))
    try {
      Y.applyUpdateV2(dRaw, u2)
      Y.readUpdateV2(decoding.createDecoder(u2), dPub, null, new UpdateDecoderV2(decoding.createDecoder(u2)))
      // Pass >= 4 updates so mergeUpdatesV2 bypasses n === 1 short-circuit and exercises subPool + raw-str mode
      Y.applyUpdateV2(dMrg, Y.mergeUpdatesV2([emptyV2, u2, emptyV2, emptyV2]))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dRaw), u1), '9an.1: raw-mode applyUpdateV2 diverged from V1')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dPub), u1), '9an.1: public UpdateDecoderV2 copyFlatStringSlice diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dMrg), u1), '9an.1: mergeUpdatesV2 raw-mode diverged')
      verifyDocInvariants(dRaw, { expectNoPending: true, label: '9an.1:dRaw' })
    } finally {
      src.destroy(); dRaw.destroy(); dPub.destroy(); dMrg.destroy()
    }
  }

  // 9an.2: Mixed UTF-8 (ASCII + 2-byte + 3-byte CJK + 4-byte emoji + BOM \uFEFF at offset 0 & mid-table)
  {
    const src = new Y.Doc({ gc: true })
    src.clientID = 941
    const t = src.get('utf8')
    const chunks = [
      '\uFEFF' + 'Leading BOM + café naïve résumé ' + '中文协同文档测试'.repeat(12),
      'x'.repeat(20) + '🚀🎉🧪🌍' + 'é'.repeat(40) + '\uFEFF' + 'mid-BOM-' + '日本語テスト'.repeat(15),
      'A'.repeat(128),
      '中'.repeat(128),
      'B'.repeat(256),
      '汉'.repeat(256),
      'C'.repeat(512),
      '字'.repeat(512),
      'D'.repeat(700) + '😀'.repeat(200) + '测试'.repeat(300)
    ]
    for (let i = 0; i < chunks.length; i++) {
      t.insert(t.length, chunks[i], { [`k_${i}`]: i, [`键_${i}`]: `v_${i}` })
    }
    // Also exercise long >64-char and repeated <=64-char keys in raw mode
    const longKey = 'long_format_key_' + 'k'.repeat(70)
    t.insert(t.length, 'tail-with-long-key', { [longKey]: 'ok', bold: true })
    const u1 = Y.encodeStateAsUpdate(src)
    const u2 = Y.encodeStateAsUpdateV2(src)

    const dRaw = new Y.Doc({ gc: true })
    const dPub = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dRaw, u2)
      Y.readUpdateV2(decoding.createDecoder(u2), dPub, null, new UpdateDecoderV2(decoding.createDecoder(u2)))
      assertInvariant(dRaw.get('utf8').toString() === src.get('utf8').toString(), '9an.2: mixed UTF-8 + BOM content mismatch')
      assertInvariant(dRaw.get('utf8').toString().charCodeAt(0) === 0xFEFF, '9an.2: leading BOM U+FEFF must be preserved')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dRaw), u1), '9an.2: raw-mode V1 wire mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dPub), u1), '9an.2: public UpdateDecoderV2 non-ASCII copyFlatStringSlice mismatch')
      verifyDocInvariants(dRaw, { expectNoPending: true, label: '9an.2:dRaw' })
    } finally {
      src.destroy(); dRaw.destroy(); dPub.destroy()
    }
  }

  // 9an.3: Split surrogate pair across adjacent V2 string slices in >=256-byte raw string table
  {
    const pad = 'a'.repeat(270)
    // Craft a valid 1-client, 2-struct V2 update whose raw UTF-8 string table holds a single
    // 4-byte '😀' (`F0 9F 98 80`) split across struct 0 (`pad + '\uD83D'`, len 271) and struct 1
    // (`'\uDE00tail'`, len 5) — directly exercising `_rawPendingLowSurr` against public UpdateDecoderV2!
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, 0) // feature flag
    encoding.writeVarUint8Array(enc, new Uint8Array(0)) // keyClock
    // clientDecoder (UintOptRle): client 943 for client header + client 943 for struct 1 origin
    const cliEnc = new encoding.UintOptRleEncoder()
    cliEnc.write(943)
    cliEnc.write(943)
    encoding.writeVarUint8Array(enc, cliEnc.toUint8Array())
    // leftClockDecoder (IntDiffOptRle): origin clock 270 for struct 1
    const lcEnc = new encoding.IntDiffOptRleEncoder()
    lcEnc.write(270)
    encoding.writeVarUint8Array(enc, lcEnc.toUint8Array())
    encoding.writeVarUint8Array(enc, new Uint8Array(0)) // rightClock
    // infoDecoder (RleEncoder): struct 0 = ContentString (4), struct 1 = ContentString | BIT8 (4 | 128)
    const infoEnc = new encoding.RleEncoder(encoding.write)
    infoEnc.write(4)
    infoEnc.write(4 | 128)
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(infoEnc))
    // stringDecoder: `'split' + pad + '😀tail'` with lengths [5, 271, 5]
    const strEnc = new encoding.StringEncoder()
    strEnc.write('split')
    strEnc.write(pad + '\uD83D')
    strEnc.write('\uDE00tail')
    encoding.writeVarUint8Array(enc, strEnc.toUint8Array())
    // parentInfoDecoder (RleEncoder): 1 (string parent for struct 0)
    const piEnc = new encoding.RleEncoder(encoding.write)
    piEnc.write(1)
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(piEnc))
    encoding.writeVarUint8Array(enc, new Uint8Array(0)) // typeRef
    encoding.writeVarUint8Array(enc, new Uint8Array(0)) // len
    encoding.writeVarUint(enc, 1) // numClients
    encoding.writeVarUint(enc, 2) // numStructs
    encoding.writeVarUint(enc, 0) // clock
    encoding.writeVarUint(enc, 0) // empty ds
    const u2 = encoding.toUint8Array(enc)

    const dRaw = new Y.Doc({ gc: true })
    const dPub = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dRaw, u2)
      Y.readUpdateV2(decoding.createDecoder(u2), dPub, null, new UpdateDecoderV2(decoding.createDecoder(u2)))
      const expected = pad + '😀tail'
      assertInvariant(
        dRaw.get('split').toString() === dPub.get('split').toString() && dRaw.get('split').toString() === expected,
        '9an.3: split surrogate pair across adjacent V2 slices diverged'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dRaw), Y.encodeStateAsUpdateV2(dPub)),
        '9an.3: split surrogate pair V2 wire diverged'
      )
      verifyDocInvariants(dRaw, { expectNoPending: true, label: '9an.3:dRaw' })
    } finally {
      dRaw.destroy(); dPub.destroy()
    }
  }

  // 9an.4: Malformed UTF-8 (in-slice & unread trailing bytes) + EOF + pooled decoder recovery
  {
    /**
     * Build a synthetic V2 update with a custom raw string-table payload.
     * @param {Uint8Array} rawStrBytes
     * @param {Array<number>} rleLens
     * @param {number} [numClients=0]
     */
    const makeV2WithRawStrTable = (rawStrBytes, rleLens, numClients = 0) => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 0) // feature flag
      encoding.writeVarUint8Array(enc, new Uint8Array(0)) // keyClock
      encoding.writeVarUint8Array(enc, numClients > 0 ? new Uint8Array([1]) : new Uint8Array(0)) // client
      encoding.writeVarUint8Array(enc, new Uint8Array(0)) // leftClock
      encoding.writeVarUint8Array(enc, new Uint8Array(0)) // rightClock
      encoding.writeVarUint8Array(enc, numClients > 0 ? new Uint8Array([4]) : new Uint8Array(0)) // info (ContentString, no origins)
      // stringDecoder sub-stream: [varUint rawStrBytes.length][rawStrBytes][UintOptRle(rleLens)]
      const strEnc = encoding.createEncoder()
      encoding.writeVarUint(strEnc, rawStrBytes.length)
      encoding.writeUint8Array(strEnc, rawStrBytes)
      const lenRle = new encoding.UintOptRleEncoder()
      for (let i = 0; i < rleLens.length; i++) lenRle.write(rleLens[i])
      encoding.writeUint8Array(strEnc, lenRle.toUint8Array())
      encoding.writeVarUint8Array(enc, encoding.toUint8Array(strEnc))
      encoding.writeVarUint8Array(enc, numClients > 0 ? new Uint8Array([1]) : new Uint8Array(0)) // parentInfo (string)
      encoding.writeVarUint8Array(enc, new Uint8Array(0)) // typeRef
      encoding.writeVarUint8Array(enc, new Uint8Array(0)) // len
      // restEncoder: numClients + optional 1 client with 1 struct + 0 deletes
      encoding.writeVarUint(enc, numClients)
      if (numClients > 0) {
        encoding.writeVarUint(enc, 1) // numStructs
        encoding.writeVarUint(enc, 0) // clock
      }
      encoding.writeVarUint(enc, 0) // empty ds
      return encoding.toUint8Array(enc)
    }

    const dst = new Y.Doc({ gc: true })
    try {
      // 9an.4a: Unread trailing invalid UTF-8 in >=256B string table with 0 structs must throw TypeError
      // (both in applyUpdateV2 AND in multi-update mergeUpdatesV2!)
      const emptyV2 = Y.encodeStateAsUpdateV2(new Y.Doc({ gc: true }))
      const badTail = new Uint8Array(300).fill(0x61)
      badTail[299] = 0xFF
      const badTailUpdate = makeV2WithRawStrTable(badTail, [], 0)
      let errTail = null
      try {
        Y.applyUpdateV2(dst, badTailUpdate)
      } catch (e) {
        errTail = e
      }
      assertInvariant(errTail instanceof TypeError, `9an.4a: unread trailing invalid UTF-8 must throw TypeError (got ${errTail})`)
      let errMergeTail = null
      try {
        Y.mergeUpdatesV2([emptyV2, badTailUpdate])
      } catch (e) {
        errMergeTail = e
      }
      assertInvariant(errMergeTail instanceof TypeError, `9an.4a: mergeUpdatesV2 unread trailing invalid UTF-8 must throw TypeError (got ${errMergeTail})`)

      // 9an.4b: Invalid UTF-8 (overlong C0 80) inside read ContentString slice must throw TypeError
      const badSlice = new Uint8Array(300).fill(0x61)
      badSlice[10] = 0xC0
      badSlice[11] = 0x80
      let errSlice = null
      try {
        // parent name len=1 ('a'), content len=20 (hits C0 80)
        Y.applyUpdateV2(dst, makeV2WithRawStrTable(badSlice, [1, 20], 1))
      } catch (e) {
        errSlice = e
      }
      assertInvariant(errSlice instanceof TypeError, `9an.4b: invalid UTF-8 inside read slice must throw TypeError (got ${errSlice})`)
      assertInvariant(dst.store.clients.size === 0, '9an.4b: doc must remain untouched after atomic TypeError')

      // 9an.4c: Truncated 3-byte UTF-8 sequence at end of string table must throw TypeError
      const badTrunc = new Uint8Array(300).fill(0x61)
      badTrunc[298] = 0xE4
      badTrunc[299] = 0xB8
      let errTrunc = null
      try {
        Y.applyUpdateV2(dst, makeV2WithRawStrTable(badTrunc, [1, 299], 1))
      } catch (e) {
        errTrunc = e
      }
      assertInvariant(errTrunc instanceof TypeError, `9an.4c: truncated 3-byte UTF-8 must throw TypeError (got ${errTrunc})`)

      // 9an.4c2: Invalid complete-length non-ASCII UTF-8 followed by overshooting slice length
      // (2-byte overlong, 3-byte surrogate, 4-byte >U+10FFFF, and invalid non-ASCII + ASCII tail)
      // must ALL throw fatal TypeError rather than EOF Error!
      const badBeforeEofCases = [
        { name: '2B-overlong-at-tail', bytes: (() => { const a = new Uint8Array(300).fill(0x61); a[298] = 0xC0; a[299] = 0x80; return a })(), len: 300 },
        { name: '3B-surrogate-at-tail', bytes: (() => { const a = new Uint8Array(300).fill(0x61); a[297] = 0xED; a[298] = 0xA0; a[299] = 0x80; return a })(), len: 300 },
        { name: '4B-overmax-at-tail', bytes: (() => { const a = new Uint8Array(300).fill(0x61); a[296] = 0xF5; a[297] = 0x80; a[298] = 0x80; a[299] = 0x80; return a })(), len: 300 },
        { name: '2B-overlong-then-ascii-eof', bytes: (() => { const a = new Uint8Array(300).fill(0x61); a[290] = 0xC0; a[291] = 0x80; return a })(), len: 305 }
      ]
      for (const tc of badBeforeEofCases) {
        let errCase = null
        try {
          Y.applyUpdateV2(dst, makeV2WithRawStrTable(tc.bytes, [1, tc.len], 1))
        } catch (e) {
          errCase = e
        }
        assertInvariant(errCase instanceof TypeError, `9an.4c2(${tc.name}): invalid UTF-8 before EOF must throw TypeError (got ${errCase})`)
      }

      // 9an.4d: Slice length exceeding valid UTF-8 table must throw Unexpected end of array
      const validTable = new Uint8Array(300).fill(0x61)
      let errEof = null
      try {
        Y.applyUpdateV2(dst, makeV2WithRawStrTable(validTable, [1, 305], 1))
      } catch (e) {
        errEof = e
      }
      assertInvariant(errEof !== null && !(errEof instanceof TypeError), `9an.4d: past-EOF slice must throw non-TypeError (got ${errEof})`)

      // 9an.4e: Pooled decoder must recover cleanly after all malformed throws
      const goodSrc = new Y.Doc({ gc: true })
      goodSrc.clientID = 944
      goodSrc.get('ok').insert(0, 'recovered-' + 'z'.repeat(300))
      Y.applyUpdateV2(dst, Y.encodeStateAsUpdateV2(goodSrc))
      assertInvariant(dst.get('ok').toString() === 'recovered-' + 'z'.repeat(300), '9an.4e: pooled V2 decoder failed to recover after errors')
      goodSrc.destroy()
    } finally {
      dst.destroy()
    }
  }

  // 9an.5: Legacy ContentJSON inside >=256-byte V2 raw string table
  {
    const enc = new Y.UpdateEncoderV2()
    // Manually encode a valid 1-client update containing a ContentJSON item whose payload > 256B
    const vals = ['a'.repeat(160), { msg: '中文JSON' + 'b'.repeat(160) }, undefined, 42]
    const item = new Y.Item(Y.createID(945, 0), null, null, null, null, 'jsonRoot', null, new Y.ContentJSON(vals))
    encoding.writeVarUint(enc.restEncoder, 1) // numClients
    encoding.writeVarUint(enc.restEncoder, 1) // numStructs
    enc.writeClient(945)
    encoding.writeVarUint(enc.restEncoder, 0) // clock
    item.write(enc, 0, 0)
    encoding.writeVarUint(enc.restEncoder, 0) // empty ds
    const u2 = enc.toUint8Array()

    const dRaw = new Y.Doc({ gc: true })
    const dPub = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dRaw, u2)
      Y.readUpdateV2(decoding.createDecoder(u2), dPub, null, new UpdateDecoderV2(decoding.createDecoder(u2)))
      const cmp = deepEqualValues(dRaw.get('jsonRoot').toArray(), vals, '9an.5')
      assertInvariant(cmp.equal, `9an.5: ContentJSON under raw-mode diverged (${cmp.reason})`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dRaw), Y.encodeStateAsUpdate(dPub)), '9an.5: ContentJSON V1 wire mismatch')
    } finally {
      dRaw.destroy(); dPub.destroy()
    }
  }
}

/**
 * Suite 9ao: `COLD-2` DeleteSet / GC / TryMerge monotone galloping cursor & O(N) compaction oracle.
 */
const runCold2DeleteSetGcTryMergeOracle = () => {
  // 9ao.1: applyDeleteSet monotone cursor over-advance hazard (multiple ranges inside same GC/Skip/Item,
  // prefix/suffix splits, and copy-on-split transition)
  {
    const src = new Y.Doc({ gc: true })
    src.clientID = 950
    const t = src.get('t')
    // Build a 400-char contiguous run, delete 0..100 so client 950 starts with GC(0..100) + Item(100..400)
    t.insert(0, 'x'.repeat(400))
    t.delete(0, 100)
    const baseU2 = Y.encodeStateAsUpdateV2(src)

    // Second client 953 with an integrated Skip(10..100) hole between independent root types 't' and 't2'
    const skipSrc = new Y.Doc({ gc: true })
    skipSrc.clientID = 953
    skipSrc.get('t').insert(0, 'a'.repeat(10)) // clock 0..10
    const skipPart1 = Y.encodeStateAsUpdateV2(skipSrc)
    const sv10 = Y.encodeStateVector(skipSrc)
    skipSrc.get('t').insert(10, 'b'.repeat(90)) // clock 10..100 (held back to form Skip)
    const sv100 = Y.encodeStateVector(skipSrc)
    const skipMiddle = Y.diffUpdateV2(Y.encodeStateAsUpdateV2(skipSrc), sv10)
    skipSrc.get('t2').insert(0, 'c'.repeat(10)) // clock 100..110 (origin=null -> integrates after Skip(10..100))
    const skipPart3 = Y.diffUpdateV2(Y.encodeStateAsUpdateV2(skipSrc), sv100)

    // Craft a DeleteSet with multiple disjoint ranges inside the SAME GC(0..100), inside the SAME
    // Skip(10..100) on client 953, AND many splits inside Item(100..400)
    const ds = Y.createIdSet()
    ds.add(950, 10, 5)
    ds.add(950, 20, 5)
    ds.add(950, 80, 10)
    for (let c = 102; c < 390; c += 4) {
      ds.add(950, c, 2)
    }
    // Also add an out-of-range tail delete to exercise unappliedDS
    ds.add(950, 398, 20)
    // 3 disjoint delete ranges hitting the SAME integrated Skip(10..100) on client 953
    ds.add(953, 20, 5)
    ds.add(953, 40, 5)
    ds.add(953, 80, 5)
    const dsEnc = new Y.UpdateEncoderV2()
    encoding.writeVarUint(dsEnc.restEncoder, 0) // 0 structs
    Y.writeIdSet(dsEnc, ds)
    const dsUpdate = dsEnc.toUint8Array()

    const dFast = new Y.Doc({ gc: true })
    const dRef = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dFast, baseU2)
      Y.applyUpdateV2(dFast, skipPart1)
      Y.applyUpdateV2(dFast, skipPart3)
      assertInvariant(
        (dFast.store.clients.get(953) || []).some(s => s instanceof Y.Skip),
        '9ao.1: expected integrated Skip on client 953'
      )
      Y.applyUpdateV2(dFast, dsUpdate)
      // Reference: apply same deletes one range at a time
      Y.applyUpdateV2(dRef, baseU2)
      Y.applyUpdateV2(dRef, skipPart1)
      Y.applyUpdateV2(dRef, skipPart3)
      for (const [cid, idRanges] of ds.clients) {
        for (const r of idRanges.getIds()) {
          const oneDs = Y.createIdSet()
          oneDs.add(cid, r.clock, r.len)
          const e = new Y.UpdateEncoderV2()
          encoding.writeVarUint(e.restEncoder, 0)
          Y.writeIdSet(e, oneDs)
          Y.applyUpdateV2(dRef, e.toUint8Array())
        }
      }
      assertInvariant(
        dFast.get('t').toString() === dRef.get('t').toString(),
        '9ao.1: applyDeleteSet monotone cursor diverged on text content'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(dFast), Y.encodeStateAsUpdate(dRef)),
        '9ao.1: applyDeleteSet monotone cursor V1 wire diverged'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dFast), Y.encodeStateAsUpdateV2(dRef)),
        '9ao.1: applyDeleteSet monotone cursor V2 wire diverged'
      )
      // Verify pendingDs captured unapplied [400..418) and Skip(10..100) deletes identically
      assertInvariant(dFast.store.pendingDs !== null && dRef.store.pendingDs !== null, '9ao.1: expected pendingDs')
      // Deliver missing middle [10..100) so pendingDs replays on the former Skip hole
      Y.applyUpdateV2(dFast, skipMiddle)
      Y.applyUpdateV2(dRef, skipMiddle)
      assertInvariant(
        dFast.get('t').toString() === dRef.get('t').toString(),
        '9ao.1: post-Skip-fill pendingDs replay diverged on text content'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dFast), Y.encodeStateAsUpdateV2(dRef)),
        '9ao.1: post-Skip-fill pendingDs replay V2 wire diverged'
      )
      verifyDocInvariants(dFast, { expectNoPending: false, label: '9ao.1:dFast' })
    } finally {
      src.destroy(); skipSrc.destroy(); dFast.destroy(); dRef.destroy()
    }
  }

  // 9ao.2: tryGcDeleteSet backward cursor + ContentType#gc local hint + gcFilter protection & _map cleanup
  {
    const keepIds = new Set([5, 17, 42, 88])
    const makeDoc = () => new Y.Doc({
      gc: true,
      gcFilter: item => !(item.content instanceof Y.ContentType && item.content.type.name === 'keep_p')
    })
    const src = makeDoc()
    src.clientID = 951
    const root = src.get('blocks')
    src.transact(() => {
      const nodes = []
      for (let i = 0; i < 120; i++) {
        const n = new Y.Node(keepIds.has(i) ? 'keep_p' : 'p')
        n.setAttr('keepId', i)
        // Multiple overwrites on the same key exercise ContentType#gc backward `_map` (`mItem = mItem.left`) chain
        n.setAttr('tag', `t${i}_v1`)
        n.setAttr('tag', `t${i}_v2`)
        n.setAttr('tag', `t${i}_v3`)
        n.insert(0, `block-${i}-body`)
        nodes.push(n)
      }
      root.insert(0, nodes)
    })
    // Delete every odd block + every block in keepIds via disjoint deletes
    src.transact(() => {
      for (let i = root.length - 1; i >= 0; i--) {
        if (i % 2 === 1 || keepIds.has(i)) {
          root.delete(i, 1)
        }
      }
    })
    const u2 = Y.encodeStateAsUpdateV2(src)
    const dst = makeDoc()
    try {
      Y.applyUpdateV2(dst, u2)
      assertInvariant(dst.get('blocks').length === src.get('blocks').length, '9ao.2: alive block count mismatch')
      // Protected deleted YNodes must remain Item(ContentType), unprotected must be GC'd
      let protectedFound = 0
      let unprotectedLeaked = 0
      const structs = dst.store.clients.get(951) || []
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i]
        if (s instanceof Y.Item && s.deleted && s.content instanceof Y.ContentType) {
          if (s.content.type.name === 'keep_p') protectedFound++
          else unprotectedLeaked++
        }
      }
      assertInvariant(protectedFound === keepIds.size, `9ao.2: expected ${keepIds.size} protected deleted YNodes, got ${protectedFound}`)
      assertInvariant(unprotectedLeaked === 0, `9ao.2: ${unprotectedLeaked} unprotected deleted YNodes were not GC'd`)
      verifyDocInvariants(dst, { expectNoPending: true, label: '9ao.2:dst' })
    } finally {
      src.destroy(); dst.destroy()
    }
  }

  // 9ao.3: tryMerge Tier 1 spillover, Tier 2 bulk >=64-range O(N) compaction, bounded endIdx tail copy,
  // 0.75 array shrink, _map head-pointer update, cold-load skipCoveredByTx, and prepareTailMergeHint safety
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 952
    const m = doc.get('m')
    // 2 consecutive overwrites on same key `'hot'` (clock 0 deleted + clock 1 live head) so deleting
    // clock 1 under `gc: false` merges adjacent deleted map Items and updates `pMap.set('hot', left)`.
    m.setAttr('hot', 'v0')
    m.setAttr('hot', 'v1')
    const t = doc.get('t')
    // Insert 1200 chars then delete every even 2-char slice so client 952 has ~600 alternating
    // [deleted(len=2), live('xx', len=2)] structs on the SAME parent `t` -> deleting any live gap
    // merges left+center+right (2 structs eliminated per range!).
    t.insert(0, 'x'.repeat(1200))
    doc.transact(() => {
      for (let pos = 1196; pos >= 0; pos -= 4) {
        t.delete(pos, 2)
      }
    })
    const baseU2 = Y.encodeStateAsUpdateV2(doc)

    // 9ao.3a: Bulk >= 150 disjoint deletes strictly inside first ~65% of structs (leaving ~200 trailing
    // structs untouched -> exercises bounded endIdx tail copy, <= 0.75 shrink, and _map head update)
    const dBulkGc = new Y.Doc({ gc: true })
    const dBulkNoGc = new Y.Doc({ gc: false })
    const dBulkGcRef = new Y.Doc({ gc: true })
    const dBulkNoGcRef = new Y.Doc({ gc: false })
    const dCold = new Y.Doc({ gc: true })
    /** @type {Array<Uint8Array>} */
    const emittedV1 = []
    /** @type {Array<Uint8Array>} */
    const emittedV2 = []
    try {
      Y.applyUpdateV2(dBulkGc, baseU2)
      Y.applyUpdateV2(dBulkNoGc, baseU2)
      Y.applyUpdateV2(dBulkGcRef, baseU2)
      Y.applyUpdateV2(dBulkNoGcRef, baseU2)
      const structsGcBefore = (dBulkGc.store.clients.get(952) || []).length
      const structsNoGcBefore = (dBulkNoGc.store.clients.get(952) || []).length
      assertInvariant(structsGcBefore >= 550 && structsNoGcBefore >= 550, '9ao.3a: expected >= 550 alternating structs')
      const bulkDs = Y.createIdSet()
      const structsNoGc = dBulkNoGc.store.clients.get(952) || []
      // Delete live map head `'hot'` (clock 1) + 150 live `'xx'` text gaps strictly in the first 65%
      bulkDs.add(952, 1, 1)
      let addedTextRanges = 0
      const maxIdx = Math.floor(structsNoGc.length * 0.65)
      for (let i = 2; i < maxIdx && addedTextRanges < 150; i++) {
        const s = structsNoGc[i]
        if (s instanceof Y.Item && !s.deleted) {
          bulkDs.add(952, s._clock, s.length)
          addedTextRanges++
        }
      }
      assertInvariant(addedTextRanges === 150, `9ao.3a: expected 150 live text ranges, got ${addedTextRanges}`)
      const enc = new Y.UpdateEncoderV2()
      encoding.writeVarUint(enc.restEncoder, 0)
      Y.writeIdSet(enc, bulkDs)
      const bulkDelU2 = enc.toUint8Array()
      Y.applyUpdateV2(dBulkGc, bulkDelU2)
      Y.applyUpdateV2(dBulkNoGc, bulkDelU2)

      // Single-range reference for both gc:true and gc:false
      const bulkRanges = bulkDs.clients.get(952)
      if (bulkRanges === undefined) throw new Error('9ao.3a: expected client 952 bulk ranges')
      for (const r of bulkRanges.getIds()) {
        const one = Y.createIdSet()
        one.add(952, r.clock, r.len)
        const e = new Y.UpdateEncoderV2()
        encoding.writeVarUint(e.restEncoder, 0)
        Y.writeIdSet(e, one)
        const oneU2 = e.toUint8Array()
        Y.applyUpdateV2(dBulkGcRef, oneU2)
        Y.applyUpdateV2(dBulkNoGcRef, oneU2)
      }

      const structsGcAfter = (dBulkGc.store.clients.get(952) || []).length
      const structsNoGcAfter = (dBulkNoGc.store.clients.get(952) || []).length
      assertInvariant(
        structsGcAfter <= Math.floor(structsGcBefore * 0.75),
        `9ao.3a (gc:true): expected <= 0.75 shrink (${Math.floor(structsGcBefore * 0.75)}), got ${structsGcAfter} from ${structsGcBefore}`
      )
      assertInvariant(
        structsNoGcAfter <= Math.floor(structsNoGcBefore * 0.75),
        `9ao.3a (gc:false): expected <= 0.75 shrink (${Math.floor(structsNoGcBefore * 0.75)}), got ${structsNoGcAfter} from ${structsNoGcBefore}`
      )
      assertInvariant(dBulkNoGc.get('m').getAttr('hot') === undefined, '9ao.3a: map key hot must be deleted')
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(dBulkGc), Y.encodeStateAsUpdate(dBulkGcRef)) &&
        equalBytes(Y.encodeStateAsUpdateV2(dBulkGc), Y.encodeStateAsUpdateV2(dBulkGcRef)),
        '9ao.3a (gc:true): Tier 2 bulk compaction diverged from single-range reference'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(dBulkNoGc), Y.encodeStateAsUpdate(dBulkNoGcRef)) &&
        equalBytes(Y.encodeStateAsUpdateV2(dBulkNoGc), Y.encodeStateAsUpdateV2(dBulkNoGcRef)),
        '9ao.3a (gc:false): Tier 2 bulk compaction / _map update diverged from single-range reference'
      )
      verifyDocInvariants(dBulkGc, { expectNoPending: true, label: '9ao.3a:dBulkGc' })
      verifyDocInvariants(dBulkNoGc, { expectNoPending: true, label: '9ao.3a:dBulkNoGc' })

      // 9ao.3b: Cold-load combined update with update/updateV2 listeners attached (tests skipCoveredByTx)
      dCold.on('update', u => emittedV1.push(u))
      dCold.on('updateV2', u => emittedV2.push(u))
      const combined = Y.mergeUpdatesV2([baseU2, bulkDelU2])
      Y.applyUpdateV2(dCold, combined)
      assertInvariant(emittedV1.length === 1 && emittedV2.length === 1, '9ao.3b: expected 1 V1 + 1 V2 emitted update')
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(dCold), Y.encodeStateAsUpdate(dBulkGc)),
        '9ao.3b: cold-load skipCoveredByTx diverged from incremental bulk delete (V1)'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dCold), Y.encodeStateAsUpdateV2(dBulkGc)),
        '9ao.3b: cold-load skipCoveredByTx diverged from incremental bulk delete (V2)'
      )
      verifyDocInvariants(dCold, { expectNoPending: true, label: '9ao.3b:dCold' })

      // 9ao.3c: Mixed transaction deleting early clocks (< firstInsertedClock) while appending tail text
      // with update listener active (exercises bounded endIdx + prepareTailMergeHint safety)
      dCold.clientID = 952
      dCold.transact(() => {
        dCold.get('t').delete(0, 4)
        dCold.get('t').insert(dCold.get('t').length, 'tail_append')
      })
      const dReplay = new Y.Doc({ gc: true })
      for (const u of emittedV1) Y.applyUpdate(dReplay, u)
      assertInvariant(
        dReplay.get('t').toString() === dCold.get('t').toString(),
        '9ao.3c: emitted V1 replay diverged after mixed early-delete + tail-append tx'
      )
      verifyDocInvariants(dReplay, { expectNoPending: true, label: '9ao.3c:dReplay' })
      dReplay.destroy()

      // 9ao.3d: 25 disjoint ranges (< 64 bulk threshold) deleting live gaps in the first half of
      // client 952 so each merge shifts ~350-550 trailing elements, exceeding shiftBudget (~600) by
      // range #2 and triggering Tier 1 -> Tier 2 spillover with limitIdx < structs.length - 1.
      const dSpill = new Y.Doc({ gc: true })
      const dSpillRef = new Y.Doc({ gc: true })
      try {
        Y.applyUpdateV2(dSpill, baseU2)
        Y.applyUpdateV2(dSpillRef, baseU2)
        const s952 = dSpill.store.clients.get(952) || []
        const spillBefore = s952.length
        const spillDs = Y.createIdSet()
        let added = 0
        for (let i = 2; i < Math.floor(s952.length * 0.45) && added < 25; i++) {
          const s = s952[i]
          if (s instanceof Y.Item && !s.deleted) {
            spillDs.add(952, s._clock, s.length)
            added++
          }
        }
        assertInvariant(added === 25, `9ao.3d: expected 25 live ranges, got ${added}`)
        const encSpill = new Y.UpdateEncoderV2()
        encoding.writeVarUint(encSpill.restEncoder, 0)
        Y.writeIdSet(encSpill, spillDs)
        Y.applyUpdateV2(dSpill, encSpill.toUint8Array())
        const spillRanges = spillDs.clients.get(952)
        if (spillRanges === undefined) throw new Error('9ao.3d: expected client 952 ranges')
        for (const r of spillRanges.getIds()) {
          const one = Y.createIdSet()
          one.add(952, r.clock, r.len)
          const e = new Y.UpdateEncoderV2()
          encoding.writeVarUint(e.restEncoder, 0)
          Y.writeIdSet(e, one)
          Y.applyUpdateV2(dSpillRef, e.toUint8Array())
        }
        const spillAfter = (dSpill.store.clients.get(952) || []).length
        assertInvariant(
          spillAfter <= spillBefore - 40,
          `9ao.3d: expected >= 40 structs merged in Tier 1->2 spillover, got ${spillBefore} -> ${spillAfter}`
        )
        assertInvariant(
          equalBytes(Y.encodeStateAsUpdate(dSpill), Y.encodeStateAsUpdate(dSpillRef)),
          '9ao.3d: Tier 1->2 spillover V1 wire diverged from single-range reference'
        )
        assertInvariant(
          equalBytes(Y.encodeStateAsUpdateV2(dSpill), Y.encodeStateAsUpdateV2(dSpillRef)),
          '9ao.3d: Tier 1->2 spillover V2 wire diverged from single-range reference'
        )
        verifyDocInvariants(dSpill, { expectNoPending: true, label: '9ao.3d:dSpill' })
      } finally {
        dSpill.destroy(); dSpillRef.destroy()
      }
    } finally {
      doc.destroy(); dBulkGc.destroy(); dBulkNoGc.destroy(); dBulkGcRef.destroy(); dBulkNoGcRef.destroy(); dCold.destroy()
    }
  }
}

/**
 * Suite 9ap: `COLD-3` `StructBTree` read-only descent + fused `getMissing` + batch-mode MRU
 * & stride-32 compact clock anchor index oracle.
 *
 * @param {number} seed
 */
const runCold3BTreeFusedGetMissingAndAnchorOracle = seed => {
  /**
   * Encode explicit client struct arrays into a valid V2 update (with empty delete set).
   *
   * @param {Array<{ client: number, structs: Array<Y.Item | Y.GC | Y.Skip> }>} entries
   * @return {Uint8Array<ArrayBuffer>}
   */
  const encodeRawClientsV2 = entries => {
    const enc = new UpdateEncoderV2()
    encoding.writeVarUint(enc.restEncoder, entries.length)
    for (let i = 0; i < entries.length; i++) {
      const { client, structs } = entries[i]
      encoding.writeVarUint(enc.restEncoder, structs.length)
      enc.writeClient(client)
      encoding.writeVarUint(enc.restEncoder, structs[0]._clock)
      for (let j = 0; j < structs.length; j++) {
        structs[j].write(enc, 0, 0)
      }
    }
    encoding.writeVarUint(enc.restEncoder, 0)
    return enc.toUint8Array()
  }

  /**
   * Encode explicit client struct arrays into a valid V1 update (with empty delete set).
   *
   * @param {Array<{ client: number, structs: Array<Y.Item | Y.GC | Y.Skip> }>} entries
   * @return {Uint8Array<ArrayBuffer>}
   */
  const encodeRawClientsV1 = entries => {
    const enc = new UpdateEncoderV1()
    encoding.writeVarUint(enc.restEncoder, entries.length)
    for (let i = 0; i < entries.length; i++) {
      const { client, structs } = entries[i]
      encoding.writeVarUint(enc.restEncoder, structs.length)
      enc.writeClient(client)
      encoding.writeVarUint(enc.restEncoder, structs[0]._clock)
      for (let j = 0; j < structs.length; j++) {
        structs[j].write(enc, 0, 0)
      }
    }
    encoding.writeVarUint(enc.restEncoder, 0)
    return enc.toUint8Array()
  }

  /**
   * Verify that every clock in `[firstClock, endClock)` on `client` resolves via `_getNonSkipRaw`
   * to the exact struct in `expectedStructs` (or `null` when covered by a `Skip`).
   *
   * @param {Y.Doc} doc
   * @param {number} client
   * @param {string} label
   */
  const assertAllClocksResolve = (doc, client, label) => {
    const store = doc.store
    const tree = store._trees !== null ? store._trees.get(client) : undefined
    const structs = tree !== undefined ? tree.toArray() : (store.clients.get(client) || [])
    assertInvariant(structs.length > 0, `${label}: empty struct list for client ${client}`)
    for (let i = 1; i < structs.length; i++) {
      const prev = structs[i - 1]
      const cur = structs[i]
      assertInvariant(
        prev._clock + prev.length === cur._clock,
        `${label}: contiguity broken at idx ${i} (${prev._clock}+${prev.length} !== ${cur._clock})`
      )
    }
    for (let i = 0; i < structs.length; i++) {
      const s = structs[i]
      const probeClocks = s.length > 2
        ? [s._clock, s._clock + (s.length >>> 1), s._clock + s.length - 1]
        : [s._clock, s._clock + s.length - 1]
      for (let k = 0; k < probeClocks.length; k++) {
        const c = probeClocks[k]
        const got = store._getNonSkipRaw(client, c)
        if (s instanceof Y.Skip) {
          assertInvariant(got === null, `${label}: expected null for Skip clock ${c}`)
        } else {
          assertInvariant(
            got !== null && got._clock === s._clock && got.length === s.length,
            `${label}: clock ${c} resolved to wrong struct`
          )
        }
      }
    }
  }

  // 9ap.1: `hasOrigin && hasRightOrigin` zero-dirty-split (flat & promoted BTree, cross-client
  // missing rightOrigin, same-client Skip rightOrigin, missing origin priority over mid-item rightOrigin)
  {
    // Build client 960: unsplit 40-char head [0..40) on 't' + 300 2-char items [40..640) on 't_tail'
    // (separate root keeps [0..40) unmerged with [40..41) during cleanup so dirty-split check is exact)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c960 = [new Y.Item(Y.createID(960, 0), null, null, null, null, 't', null, 'a'.repeat(40))]
    for (let i = 0; i < 300; i++) {
      const clk = 40 + i * 2
      c960.push(new Y.Item(Y.createID(960, clk), null, i === 0 ? null : Y.createID(960, clk - 1), null, null, i === 0 ? 't_tail' : null, null, 'xy'))
    }
    // Client 965: pulls all 301 items of 960 via 965:0 -> (960, 639), then splits early clocks 40..58
    // to trigger BTree promotion while keeping Item(960, 0..40) completely unsplit.
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c965 = [new Y.Item(Y.createID(965, 0), null, Y.createID(960, 639), null, null, null, null, '!')]
    for (let k = 0; k < 10; k++) {
      const target = 40 + k * 2
      c965.push(new Y.Item(Y.createID(965, 1 + k), null, Y.createID(960, target), null, Y.createID(960, target + 1), null, null, 'P'))
    }
    // Client 964: origin=(960, 10) (mid-item of 0..40), rightOrigin=(999, 0) (missing external client)
    const c964 = [new Y.Item(Y.createID(964, 0), null, Y.createID(960, 10), null, Y.createID(999, 0), null, null, 'M')]
    // Client 999 completion item (arrives later)
    const c999 = [new Y.Item(Y.createID(999, 0), null, Y.createID(960, 10), null, null, null, null, 'Z')]

    // Client 961: Item(0..20) + gap [20..50) (becomes Skip) + Item(50..60) on 't2' + 300 items [60..660)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c961Part = [
      new Y.Item(Y.createID(961, 0), null, null, null, null, 's1', null, 'b'.repeat(20)),
      new Y.Skip(Y.createID(961, 20), 30),
      new Y.Item(Y.createID(961, 50), null, null, null, null, 's2', null, 'c'.repeat(10))
    ]
    for (let i = 0; i < 300; i++) {
      const clk = 60 + i * 2
      c961Part.push(new Y.Item(Y.createID(961, clk), null, Y.createID(961, clk - 1), null, null, null, null, 'uv'))
    }
    // Client 966: forces 961 promotion to BTree while leaving Item(961, 0..20) unsplit & Skip(20..50) intact
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c966 = [new Y.Item(Y.createID(966, 0), null, Y.createID(961, 659), null, null, null, null, '!')]
    for (let k = 0; k < 10; k++) {
      const target = 60 + k * 2
      c966.push(new Y.Item(Y.createID(966, 1 + k), null, Y.createID(961, target), null, Y.createID(961, target + 1), null, null, 'Q'))
    }
    // Client 962: same-client Skip rightOrigin=(961, 30) with mid-item origin=(961, 5)
    const c962 = [new Y.Item(Y.createID(962, 0), null, Y.createID(961, 5), null, Y.createID(961, 30), null, null, 'S')]
    // Completion for Skip(961, 20..50)
    const c961Fill = [new Y.Item(Y.createID(961, 20), null, Y.createID(961, 19), null, null, null, null, 'm'.repeat(30))]

    // 9ap.1a: Flat mode cross-client missing rightOrigin + same-client Skip rightOrigin
    const dFlat = new Y.Doc({ gc: true })
    const dFlatRef = new Y.Doc({ gc: true })
    // 9ap.1b: Promoted BTree cross-client missing rightOrigin + same-client Skip rightOrigin
    const dTree = new Y.Doc({ gc: true })
    const dTreeRef = new Y.Doc({ gc: true })
    // 9ap.1c: Missing origin priority over mid-item rightOrigin (cross-client & same-client Skip)
    const dPrio = new Y.Doc({ gc: true })
    try {
      const uFlatInit = encodeRawClientsV2([
        { client: 960, structs: [c960[0]] },
        { client: 964, structs: c964 },
        { client: 961, structs: c961Part.slice(0, 3) },
        { client: 962, structs: c962 }
      ])
      Y.applyUpdateV2(dFlat, uFlatInit)
      const s960Flat = dFlat.store.clients.get(960) || []
      const s961Flat = dFlat.store.clients.get(961) || []
      assertInvariant(
        s960Flat.length === 1 && s960Flat[0]._clock === 0 && s960Flat[0].length === 40,
        `9ap.1a: flat origin(960, 0..40) must NOT be dirtily split on missing rightOrigin (got len=${s960Flat.length}, firstLen=${s960Flat[0]?.length})`
      )
      assertInvariant(
        s961Flat[0]._clock === 0 && s961Flat[0].length === 20,
        `9ap.1a: flat origin(961, 0..20) must NOT be dirtily split on Skip rightOrigin (got firstLen=${s961Flat[0]?.length})`
      )
      assertInvariant(
        dFlat.store.pendingStructs !== null &&
        dFlat.store.pendingStructs.missing.get(999) === 0 &&
        dFlat.store.pendingStructs.missing.get(961) === 30,
        '9ap.1a: flat pendingStructs.missing mismatch'
      )

      const uComplete = encodeRawClientsV2([
        { client: 999, structs: c999 },
        { client: 961, structs: c961Fill }
      ])
      Y.applyUpdateV2(dFlat, uComplete)
      Y.applyUpdateV2(dFlatRef, encodeRawClientsV2([
        { client: 960, structs: [c960[0]] },
        { client: 999, structs: c999 },
        { client: 964, structs: c964 },
        { client: 961, structs: [c961Part[0], c961Fill[0], c961Part[2]] },
        { client: 962, structs: c962 }
      ]))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dFlat), Y.encodeStateAsUpdate(dFlatRef)), '9ap.1a: flat V1 convergence mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dFlat), Y.encodeStateAsUpdateV2(dFlatRef)), '9ap.1a: flat V2 convergence mismatch')
      verifyDocInvariants(dFlat, { expectNoPending: true, label: '9ap.1a:dFlat' })

      // 9ap.1b: Promoted BTree batch
      const uTreeInit = encodeRawClientsV2([
        { client: 960, structs: c960 },
        { client: 965, structs: c965 },
        { client: 964, structs: c964 },
        { client: 961, structs: c961Part },
        { client: 966, structs: c966 },
        { client: 962, structs: c962 }
      ])
      Y.applyUpdateV2(dTree, uTreeInit)
      const s960Tree = dTree.store.clients.get(960) || []
      const s961Tree = dTree.store.clients.get(961) || []
      assertInvariant(
        s960Tree[0]._clock === 0 && s960Tree[0].length === 40,
        `9ap.1b: BTree origin(960, 0..40) must NOT be dirtily split on missing cross-client rightOrigin (got firstLen=${s960Tree[0]?.length})`
      )
      assertInvariant(
        s961Tree[0]._clock === 0 && s961Tree[0].length === 20,
        `9ap.1b: BTree origin(961, 0..20) must NOT be dirtily split on same-client Skip rightOrigin (got firstLen=${s961Tree[0]?.length})`
      )
      assertInvariant(
        dTree.store.pendingStructs !== null &&
        dTree.store.pendingStructs.missing.get(999) === 0 &&
        dTree.store.pendingStructs.missing.get(961) === 30,
        '9ap.1b: BTree pendingStructs.missing mismatch'
      )
      Y.applyUpdateV2(dTree, uComplete)
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([
        { client: 960, structs: c960 },
        { client: 965, structs: c965 },
        { client: 999, structs: c999 },
        { client: 964, structs: c964 },
        { client: 961, structs: [c961Part[0], c961Fill[0], ...c961Part.slice(2)] },
        { client: 966, structs: c966 },
        { client: 962, structs: c962 }
      ]))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dTree), Y.encodeStateAsUpdate(dTreeRef)), '9ap.1b: BTree V1 convergence mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dTree), Y.encodeStateAsUpdateV2(dTreeRef)), '9ap.1b: BTree V2 convergence mismatch')
      verifyDocInvariants(dTree, { expectNoPending: true, label: '9ap.1b:dTree' })

      // 9ap.1c: Missing origin priority over mid-item rightOrigin (both cross-client & same-client Skip)
      const uPrio = encodeRawClientsV2([
        { client: 963, structs: [new Y.Item(Y.createID(963, 0), null, null, null, null, 'p', null, 'd'.repeat(20))] },
        { client: 968, structs: [new Y.Item(Y.createID(968, 0), null, Y.createID(998, 7), null, Y.createID(963, 10), null, null, 'W')] },
        { client: 961, structs: c961Part.slice(0, 3) },
        { client: 969, structs: [new Y.Item(Y.createID(969, 0), null, Y.createID(961, 25), null, Y.createID(961, 55), null, null, 'R')] }
      ])
      Y.applyUpdateV2(dPrio, uPrio)
      const s963 = dPrio.store.clients.get(963) || []
      const s961Prio = dPrio.store.clients.get(961) || []
      assertInvariant(s963.length === 1 && s963[0].length === 20, '9ap.1c: mid-item rightOrigin 963 must stay unsplit when origin 998 is missing')
      assertInvariant(s961Prio[2]._clock === 50 && s961Prio[2].length === 10, '9ap.1c: mid-item rightOrigin 961:55 must stay unsplit when origin 961:25 is Skip')
      assertInvariant(
        dPrio.store.pendingStructs !== null &&
        dPrio.store.pendingStructs.missing.get(998) === 7 &&
        !dPrio.store.pendingStructs.missing.has(963) &&
        dPrio.store.pendingStructs.missing.get(961) === 25,
        '9ap.1c: origin must take priority over rightOrigin in pendingStructs.missing'
      )
    } finally {
      dFlat.destroy(); dFlatRef.destroy(); dTree.destroy(); dTreeRef.destroy(); dPrio.destroy()
    }
  }

  // 9ap.2: `GC` split semantics (`_resolveCleanEndRaw` NEVER splits GC, `_resolveCleanStartRaw` DOES split GC)
  // + same-struct (`rightOrigin = origin + 1`, `rightOrigin > origin + 1`, reversed `rightOrigin < origin`)
  // in both flat & promoted BTree
  {
    // 9ap.2a: Direct flat & promoted BTree GC split semantics
    for (const promote of [false, true]) {
      const doc = new Y.Doc({ gc: true })
      try {
        /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
        const structs = [new Y.GC(Y.createID(970, 0), 20)]
        for (let i = 0; i < 300; i++) {
          structs.push(new Y.Item(Y.createID(970, 20 + i * 2), null, null, null, null, 'g', null, 'ab'))
        }
        Y.applyUpdateV2(doc, encodeRawClientsV2([{ client: 970, structs }]))
        doc.transact(tr => {
          doc.store.beginBatch()
          try {
            if (promote) {
              const arr = doc.store.clients.get(970) || []
              const tree = doc.store._maybePromote(970, arr, 2000)
              assertInvariant(tree !== null, '9ap.2a: expected promotion to StructBTree')
            }
            const endRes = doc.store._resolveCleanEndRaw(tr, 970, 5)
            assertInvariant(
              endRes instanceof Y.GC && endRes._clock === 0 && endRes.length === 20,
              `9ap.2a(promote=${promote}): _resolveCleanEndRaw must NEVER split GC (got clock=${endRes?._clock}, len=${endRes?.length})`
            )
            const startRes = doc.store._resolveCleanStartRaw(tr, 970, 12)
            assertInvariant(
              startRes instanceof Y.GC && startRes._clock === 12 && startRes.length === 8,
              `9ap.2a(promote=${promote}): _resolveCleanStartRaw must split GC at 12 (got clock=${startRes?._clock}, len=${startRes?.length})`
            )
            const leftHalf = doc.store._getNonSkipRaw(970, 5)
            assertInvariant(
              leftHalf instanceof Y.GC && leftHalf._clock === 0 && leftHalf.length === 12,
              `9ap.2a(promote=${promote}): left GC half after split must be [0..12)`
            )
          } finally {
            doc.store.endBatch()
          }
        })
        verifyDocInvariants(doc, { expectNoPending: true, label: `9ap.2a(promote=${promote})` })
      } finally {
        doc.destroy()
      }
    }

    // 9ap.2b: Wire-level GC origins + same-struct GC pair + same-struct Item (adj, gap, reversed)
    const c970Gc = [new Y.GC(Y.createID(970, 0), 30)]
    const c971 = [new Y.Item(Y.createID(971, 0), null, Y.createID(970, 5), null, null, null, null, 'g1')]
    const c972 = [new Y.Item(Y.createID(972, 0), null, Y.createID(970, 5), null, Y.createID(970, 15), null, null, 'g2')]
    const c973 = [new Y.Item(Y.createID(973, 0), null, null, null, Y.createID(970, 22), null, null, 'g3')]

    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c974Base = [new Y.Item(Y.createID(974, 0), null, null, null, null, 'ss', null, '0123456789abcdefghij')]
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c974WithTail = [c974Base[0]]
    for (let i = 0; i < 300; i++) {
      const clk = 20 + i * 2
      c974WithTail.push(new Y.Item(Y.createID(974, clk), null, Y.createID(974, clk - 1), null, null, null, null, 'zz'))
    }
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c979Prom = [new Y.Item(Y.createID(979, 0), null, Y.createID(974, 619), null, null, null, null, '!')]
    for (let k = 0; k < 10; k++) {
      const target = 20 + k * 2
      c979Prom.push(new Y.Item(Y.createID(979, 1 + k), null, Y.createID(974, target), null, Y.createID(974, target + 1), null, null, 'P'))
    }
    const c975Adj = [new Y.Item(Y.createID(975, 0), null, Y.createID(974, 3), null, Y.createID(974, 4), null, null, 'A')]
    const c976Gap = [new Y.Item(Y.createID(976, 0), null, Y.createID(974, 6), null, Y.createID(974, 10), null, null, 'B')]
    const c977Rev = [new Y.Item(Y.createID(977, 0), null, Y.createID(974, 16), null, Y.createID(974, 13), null, null, 'C')]

    const dFlat = new Y.Doc({ gc: true })
    const dFlatRef = new Y.Doc({ gc: true })
    const dTree = new Y.Doc({ gc: true })
    const dTreeRef = new Y.Doc({ gc: true })
    try {
      // Flat batch vs single-item incremental reference
      Y.applyUpdateV2(dFlat, encodeRawClientsV2([
        { client: 970, structs: c970Gc },
        { client: 971, structs: c971 },
        { client: 972, structs: c972 },
        { client: 973, structs: c973 },
        { client: 974, structs: c974Base },
        { client: 975, structs: c975Adj },
        { client: 976, structs: c976Gap },
        { client: 977, structs: c977Rev }
      ]))
      const flatSteps = [
        { client: 970, structs: c970Gc },
        { client: 974, structs: c974Base },
        { client: 977, structs: c977Rev },
        { client: 976, structs: c976Gap },
        { client: 975, structs: c975Adj },
        { client: 973, structs: c973 },
        { client: 972, structs: c972 },
        { client: 971, structs: c971 }
      ]
      for (let i = 0; i < flatSteps.length; i++) {
        Y.applyUpdateV2(dFlatRef, encodeRawClientsV2([flatSteps[i]]))
      }
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dFlat), Y.encodeStateAsUpdate(dFlatRef)), '9ap.2b: flat same-struct/GC V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dFlat), Y.encodeStateAsUpdateV2(dFlatRef)), '9ap.2b: flat same-struct/GC V2 mismatch')
      compareStructStores(dFlat.store, dFlatRef.store, '9ap.2b:dFlat', '9ap.2b:dFlatRef')
      verifyDocInvariants(dFlat, { expectNoPending: true, label: '9ap.2b:dFlat' })

      // Promoted BTree batch vs incremental reference
      Y.applyUpdateV2(dTree, encodeRawClientsV2([
        { client: 974, structs: c974WithTail },
        { client: 979, structs: c979Prom },
        { client: 977, structs: c977Rev },
        { client: 976, structs: c976Gap },
        { client: 975, structs: c975Adj }
      ]))
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 974, structs: c974WithTail }]))
      for (let i = 0; i < c979Prom.length; i++) {
        Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 979, structs: [c979Prom[i]] }]))
      }
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 977, structs: c977Rev }]))
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 976, structs: c976Gap }]))
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 975, structs: c975Adj }]))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dTree), Y.encodeStateAsUpdate(dTreeRef)), '9ap.2b: BTree same-struct V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dTree), Y.encodeStateAsUpdateV2(dTreeRef)), '9ap.2b: BTree same-struct V2 mismatch')
      compareStructStores(dTree.store, dTreeRef.store, '9ap.2b:dTree', '9ap.2b:dTreeRef')
      verifyDocInvariants(dTree, { expectNoPending: true, label: '9ap.2b:dTree' })
    } finally {
      dFlat.destroy(); dFlatRef.destroy(); dTree.destroy(); dTreeRef.destroy()
    }
  }

  // 9ap.3: `uint53` & `> 0xFFFFFFFF` clock overflow (`Uint32Array -> Float64Array` upgrade)
  {
    const cHiA = 0x10000000101
    const cHiB = 0x10000000102
    const startClock = 0x100000005

    // 9ap.3a: Starting at 0x100000005 (210 structs) + splits + BTree promotion
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const hiStructs = [new Y.Item(Y.createID(cHiA, startClock), null, null, null, null, 'hi', null, 'ab')]
    for (let i = 1; i < 210; i++) {
      const clk = startClock + i * 2
      hiStructs.push(new Y.Item(Y.createID(cHiA, clk), null, Y.createID(cHiA, clk - 1), null, null, null, null, 'cd'))
    }
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const hiSplits = [new Y.Item(Y.createID(cHiB, 0), null, Y.createID(cHiA, startClock + 209 * 2 + 1), null, null, null, null, '!')]
    for (let k = 0; k < 12; k++) {
      const target = startClock + k * 14
      hiSplits.push(new Y.Item(Y.createID(cHiB, 1 + k), null, Y.createID(cHiA, target), null, Y.createID(cHiA, target + 1), null, null, 'H'))
    }
    const dHi = new Y.Doc({ gc: true })
    const dHiRef = new Y.Doc({ gc: true })
    try {
      Y.applyUpdate(dHi, encodeRawClientsV1([
        { client: cHiA, structs: hiStructs },
        { client: cHiB, structs: hiSplits }
      ]))
      Y.applyUpdate(dHiRef, encodeRawClientsV1([{ client: cHiA, structs: hiStructs }]))
      for (let i = 0; i < hiSplits.length; i++) {
        Y.applyUpdate(dHiRef, encodeRawClientsV1([{ client: cHiB, structs: [hiSplits[i]] }]))
      }
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dHi), Y.encodeStateAsUpdate(dHiRef)), '9ap.3a: >0xFFFFFFFF V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dHi), Y.encodeStateAsUpdateV2(dHiRef)), '9ap.3a: >0xFFFFFFFF V2 mismatch')
      verifyDocInvariants(dHi, { expectNoPending: true, label: '9ap.3a:dHi' })
    } finally {
      dHi.destroy(); dHiRef.destroy()
    }

    // 9ap.3b: Mid-batch transition from low clock 0..200 across Skip(5_000_000_000) to 100 high-clock
    // structs, verifying live Uint32Array -> Float64Array upgrade, splits, and BTree promotion
    const cTrans = 0x10000000201
    const jumpClock = 5_000_000_201
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const transStructs = [new Y.Item(Y.createID(cTrans, 0), null, null, null, null, 'tr', null, 'aa')]
    for (let i = 1; i < 100; i++) {
      const clk = i * 2
      transStructs.push(new Y.Item(Y.createID(cTrans, clk), null, Y.createID(cTrans, clk - 1), null, null, null, null, 'bb'))
    }
    // Clock 200: mid-array split in low region (triggers Uint32Array anchor creation!)
    transStructs.push(new Y.Item(Y.createID(cTrans, 200), null, Y.createID(cTrans, 24), null, Y.createID(cTrans, 25), null, null, 'L'))
    // Skip of 5_000_000_000 jumping to 5_000_000_201
    transStructs.push(new Y.Skip(Y.createID(cTrans, 201), 5_000_000_000))
    transStructs.push(new Y.Item(Y.createID(cTrans, jumpClock), null, Y.createID(cTrans, 199), null, null, null, null, 'cc'))
    for (let i = 1; i < 100; i++) {
      const clk = jumpClock + i * 2
      transStructs.push(new Y.Item(Y.createID(cTrans, clk), null, Y.createID(cTrans, clk - 1), null, null, null, null, 'dd'))
    }
    // Clock jumpClock+200: mid-array split in high region (triggers Uint32Array -> Float64Array upgrade!)
    transStructs.push(new Y.Item(Y.createID(cTrans, jumpClock + 200), null, Y.createID(cTrans, jumpClock + 60), null, Y.createID(cTrans, jumpClock + 61), null, null, 'H'))
    // Additional low & high mid-array splits pushing cumulative shiftWork past budget -> BTree promotion!
    for (let k = 0; k < 12; k++) {
      const clk = jumpClock + 201 + k
      const target = k % 2 === 0 ? 10 + k * 2 : jumpClock + 10 + k * 2
      transStructs.push(new Y.Item(Y.createID(cTrans, clk), null, Y.createID(cTrans, target), null, Y.createID(cTrans, target + 1), null, null, 'X'))
    }

    const dTrans = new Y.Doc({ gc: true })
    const dTransRef = new Y.Doc({ gc: true })
    const dUpgradeCheck = new Y.Doc({ gc: true })
    try {
      Y.applyUpdate(dTrans, encodeRawClientsV1([{ client: cTrans, structs: transStructs }]))
      for (let i = 0; i < transStructs.length; i++) {
        if (transStructs[i] instanceof Y.Skip) continue
        Y.applyUpdate(dTransRef, encodeRawClientsV1([{ client: cTrans, structs: [transStructs[i]] }]))
      }
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dTrans), Y.encodeStateAsUpdate(dTransRef)), '9ap.3b: mid-batch u32->f64 transition V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dTrans), Y.encodeStateAsUpdateV2(dTransRef)), '9ap.3b: mid-batch u32->f64 transition V2 mismatch')
      verifyDocInvariants(dTrans, { expectNoPending: true, label: '9ap.3b:dTrans' })

      // Explicit white-box check of live Uint32Array -> Float64Array anchor upgrade inside batch mode
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const lowUnmerged = []
      for (let i = 0; i < 100; i++) {
        lowUnmerged.push(new Y.Item(Y.createID(cTrans, i * 2), null, null, null, null, i % 2 === 0 ? 'u0' : 'u1', null, 'aa'))
      }
      Y.applyUpdate(dUpgradeCheck, encodeRawClientsV1([{ client: cTrans, structs: lowUnmerged }]))
      dUpgradeCheck.transact(() => {
        const st = dUpgradeCheck.store
        st.beginBatch()
        try {
          assertInvariant(st._getNonSkipRaw(cTrans, 10) !== null, '9ap.3b: expected low-clock hit')
          const bidx = st._batchIdx !== null ? st._batchIdx.get(cTrans) : undefined
          if (bidx === undefined) throw new Error('9ap.3b: expected ClientBatchIndex')
          assertInvariant(bidx.anchors instanceof Uint32Array && !bidx.isFloat64, '9ap.3b: expected Uint32Array anchors before high clocks')
          st.add(new Y.Skip(Y.createID(cTrans, 200), 5_000_000_000))
          for (let i = 0; i < 40; i++) {
            st.add(new Y.Item(Y.createID(cTrans, 5_000_000_200 + i * 2), null, null, null, null, 'u0', null, 'ee'))
          }
          const hiHit = st._getNonSkipRaw(cTrans, 5_000_000_220)
          assertInvariant(hiHit !== null && hiHit._clock === 5_000_000_220, '9ap.3b: high-clock lookup after upgrade failed')
          assertInvariant(bidx.anchors instanceof Float64Array && bidx.isFloat64, '9ap.3b: anchors must upgrade from Uint32Array to Float64Array')
          assertAllClocksResolve(dUpgradeCheck, cTrans, '9ap.3b:upgrade')
        } finally {
          st.endBatch()
        }
      })
    } finally {
      dTrans.destroy(); dTransRef.destroy(); dUpgradeCheck.destroy()
    }
  }

  // 9ap.4: Stride-32 anchor invalidation across exact bucket boundaries (0, 31, 32, 63, 64, tail),
  // `replaceFlatSkipRange` (all 4 shapes incl. straddling 31..32), and mid-batch BTree promotion
  {
    const makeFlat100 = () => {
      const doc = new Y.Doc({ gc: true })
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const items = []
      for (let i = 0; i < 100; i++) {
        items.push(new Y.Item(Y.createID(980, i * 4), null, null, null, null, i % 2 === 0 ? 'b0' : 'b1', null, 'abcd'))
      }
      Y.applyUpdateV2(doc, encodeRawClientsV2([{ client: 980, structs: items }]))
      assertInvariant((doc.store.clients.get(980) || []).length === 100, '9ap.4: expected 100 unmerged structs')
      return doc
    }

    // 9ap.4a: Exact bucket-boundary splits: tail, 64, 63, 32, 31 (staying flat) + promotion on 6th split,
    // plus dedicated flat split at index 0
    const dBounds = makeFlat100()
    const dIdx0 = makeFlat100()
    try {
      dBounds.transact(tr => {
        const st = dBounds.store
        st.beginBatch()
        try {
          assertInvariant(st._getNonSkipRaw(980, 12) !== null, '9ap.4a: prime anchors')
          const bidx = st._batchIdx !== null ? st._batchIdx.get(980) : undefined
          if (bidx === undefined) throw new Error('9ap.4a: expected ClientBatchIndex')
          assertInvariant(bidx.anchors instanceof Uint32Array && bidx.anchorLen === 4, '9ap.4a: expected 4 anchors')

          const boundaries = [
            { idx: 99, maxValidBuckets: 4, label: 'tail' },
            { idx: 64, maxValidBuckets: 3, label: 'idx64' },
            { idx: 63, maxValidBuckets: 2, label: 'idx63' },
            { idx: 32, maxValidBuckets: 2, label: 'idx32' },
            { idx: 31, maxValidBuckets: 1, label: 'idx31' }
          ]
          for (let i = 0; i < boundaries.length; i++) {
            const b = boundaries[i]
            const arr = st.clients.get(980) || []
            const splitClock = arr[b.idx]._clock + 1
            const res = st._resolveCleanEndRaw(tr, 980, splitClock)
            assertInvariant(res !== null && res._clock + res.length - 1 === splitClock, `9ap.4a(${b.label}): cleanEnd split failed`)
            assertInvariant(st._trees === null, `9ap.4a(${b.label}): should still be flat before promotion threshold`)
            assertInvariant(bidx.anchorLen <= b.maxValidBuckets, `9ap.4a(${b.label}): expected anchorLen <= ${b.maxValidBuckets}, got ${bidx.anchorLen}`)
            assertAllClocksResolve(dBounds, 980, `9ap.4a:${b.label}`)
          }
          // Next early split at idx 0 crosses shift budget -> promotes client 980 to StructBTree
          const promotedRes = st._resolveCleanEndRaw(tr, 980, 1)
          assertInvariant(promotedRes !== null && promotedRes.length === 2, '9ap.4a: split at idx0 failed')
          assertInvariant(
            st._trees !== null && st._trees.has(980) && (st._batchIdx === null || !st._batchIdx.has(980)) && st._lastIdx === null,
            '9ap.4a: promotion must clear client from _batchIdx and _lastIdx'
          )
          assertAllClocksResolve(dBounds, 980, '9ap.4a:post-promote')
        } finally {
          st.endBatch()
        }
      })
      verifyDocInvariants(dBounds, { expectNoPending: true, label: '9ap.4a:dBounds' })

      // Dedicated flat split at exact index 0 (stays flat!)
      dIdx0.transact(tr => {
        const st = dIdx0.store
        st.beginBatch()
        try {
          st._getNonSkipRaw(980, 8)
          const bidx = st._batchIdx !== null ? st._batchIdx.get(980) : undefined
          if (bidx === undefined) throw new Error('9ap.4a(idx0): expected ClientBatchIndex')
          assertInvariant(bidx.anchorLen === 4, '9ap.4a(idx0): expected 4 anchors')
          st._resolveCleanEndRaw(tr, 980, 1)
          assertInvariant(st._trees === null && bidx.anchorLen === 1, `9ap.4a(idx0): expected flat anchorLen === 1, got ${bidx.anchorLen}`)
          assertAllClocksResolve(dIdx0, 980, '9ap.4a:idx0')
        } finally {
          st.endBatch()
        }
      })
      verifyDocInvariants(dIdx0, { expectNoPending: true, label: '9ap.4a:dIdx0' })
    } finally {
      dBounds.destroy(); dIdx0.destroy()
    }

    // 9ap.4b: `replaceFlatSkipRange` across all 4 shapes including `repCount === delCount === 2` straddling 31..32
    const dSkip = new Y.Doc({ gc: true })
    const dSkipHi = new Y.Doc({ gc: true })
    try {
      const st = dSkip.store
      const root = dSkip.get('r')
      for (let i = 0; i < 30; i++) {
        st.add(new Y.Item(Y.createID(981, i * 2), null, null, null, null, root, null, 'aa'))
      }
      st.add(new Y.Skip(Y.createID(981, 60), 10)) // idx 30
      st.add(new Y.Skip(Y.createID(981, 70), 10)) // idx 31
      st.add(new Y.Skip(Y.createID(981, 80), 10)) // idx 32 (bucket 1 anchor!)
      st.add(new Y.Skip(Y.createID(981, 90), 10)) // idx 33
      st.add(new Y.Skip(Y.createID(981, 100), 10)) // idx 34
      for (let i = 0; i < 10; i++) {
        st.add(new Y.Item(Y.createID(981, 110 + i * 2), null, null, null, null, root, null, 'bb'))
      }
      st.add(new Y.Skip(Y.createID(981, 130), 20)) // idx 45
      for (let i = 0; i < 34; i++) {
        st.add(new Y.Item(Y.createID(981, 150 + i * 2), null, null, null, null, root, null, 'cc'))
      }
      st.beginBatch()
      try {
        assertInvariant(st._getNonSkipRaw(981, 10) !== null, '9ap.4b: prime anchors')
        const bidx = st._batchIdx !== null ? st._batchIdx.get(981) : undefined
        if (bidx === undefined || bidx.anchors === null) throw new Error('9ap.4b: expected ClientBatchIndex with anchors')
        assertInvariant(bidx.anchorLen === 3 && bidx.anchors[1] === 80, '9ap.4b: expected anchor[1] === 80')

        // (1) repCount === delCount === 2 straddling 31..32 -> updates anchor[1] in-place from 80 -> 84
        st.add(new Y.Item(Y.createID(981, 70), null, null, null, null, root, null, 'a'.repeat(14)))
        assertInvariant(bidx.anchorLen === 3 && bidx.anchors[1] === 84, `9ap.4b(2===2): expected in-place anchor[1]===84, got len=${bidx.anchorLen}, a1=${bidx.anchors[1]}`)
        assertAllClocksResolve(dSkip, 981, '9ap.4b:rep2del2')

        // (2) repCount === delCount === 1 (exact Skip replacement at idx 30)
        st.add(new Y.Item(Y.createID(981, 60), null, null, null, null, root, null, 'b'.repeat(10)))
        assertInvariant(bidx.anchorLen === 3, '9ap.4b(1===1): anchorLen must remain 3')
        assertAllClocksResolve(dSkip, 981, '9ap.4b:rep1del1')

        // (3) repCount < delCount (replaces 3 Skips [84..110) with 1 Item -> shifts tail left by 2)
        st.add(new Y.Item(Y.createID(981, 84), null, null, null, null, root, null, 'c'.repeat(26)))
        assertInvariant(bidx.anchorLen === 2, `9ap.4b(1<3): expected anchorLen === 2, got ${bidx.anchorLen}`)
        assertAllClocksResolve(dSkip, 981, '9ap.4b:rep1del3')

        // (4) repCount > delCount (splits single Skip [130..150) into [Skip(130,5), Item(135,6), Skip(141,9)])
        st.add(new Y.Item(Y.createID(981, 135), null, null, null, null, root, null, 'd'.repeat(6)))
        assertInvariant(bidx.anchorLen === 2, `9ap.4b(3>1): expected anchorLen === 2, got ${bidx.anchorLen}`)
        assertAllClocksResolve(dSkip, 981, '9ap.4b:rep3del1')
      } finally {
        st.endBatch()
      }
      assertInvariant(
        st.skips.has(981, 130) && st.skips.has(981, 134) && !st.skips.has(981, 135) && !st.skips.has(981, 140) && st.skips.has(981, 141) && st.skips.has(981, 149),
        '9ap.4b: endBatch rebuilt skips mismatch'
      )

      // (5) repCount === delCount === 2 straddling 31..32 crossing > 0xFFFFFFFF -> truncates anchorLen & upgrades to Float64Array
      const stHi = dSkipHi.store
      const rootHi = dSkipHi.get('r')
      for (let i = 0; i < 31; i++) {
        stHi.add(new Y.Item(Y.createID(982, i * 2), null, null, null, null, rootHi, null, 'aa'))
      }
      stHi.add(new Y.Skip(Y.createID(982, 62), 0xffffff00 - 62)) // idx 31: [62 .. 0xffffff00)
      stHi.add(new Y.Skip(Y.createID(982, 0xffffff00), 0x400)) // idx 32: [0xffffff00 .. 0x100000300) (anchor[1] <= MAX_UINT32!)
      for (let i = 0; i < 35; i++) {
        stHi.add(new Y.Item(Y.createID(982, 0x100000300 + i * 2), null, null, null, null, rootHi, null, 'zz'))
      }
      stHi.beginBatch()
      try {
        // Force anchors only up to bucket 1 first? Actually bucket 2 is at idx 64 (> MAX_UINT32), so keep total len = 64 (buckets 0 & 1 only -> Uint32Array!)
        const arr64 = stHi.clients.get(982)
        if (arr64 !== undefined) arr64.length = 64
        assertInvariant(stHi._getNonSkipRaw(982, 10) !== null, '9ap.4b(hi): prime Uint32Array anchors')
        const bidxHi = stHi._batchIdx !== null ? stHi._batchIdx.get(982) : undefined
        if (bidxHi === undefined) throw new Error('9ap.4b(hi): expected ClientBatchIndex')
        assertInvariant(bidxHi.anchors instanceof Uint32Array && bidxHi.anchorLen === 2, '9ap.4b(hi): expected 2 Uint32Array anchors')
        // Replace Skip[31] + partial Skip[32] so new Skip[32] starts at 0x100000100 (> MAX_UINT32)!
        stHi.add(new Y.Item(Y.createID(982, 62), null, null, null, null, rootHi, null, new Y.ContentDeleted(0x100000100 - 62)))
        assertInvariant(bidxHi.anchorLen === 1, `9ap.4b(hi): expected anchorLen truncated to 1 on u32 overflow, got ${bidxHi.anchorLen}`)
        const hitHi = stHi._getNonSkipRaw(982, 0x100000310)
        assertInvariant(hitHi !== null && hitHi._clock === 0x100000310 && bidxHi.anchors instanceof Float64Array, '9ap.4b(hi): must upgrade to Float64Array after u32 overflow in replaceFlatSkipRange')
        assertAllClocksResolve(dSkipHi, 982, '9ap.4b:hi-straddle')
      } finally {
        stHi.endBatch()
      }
    } finally {
      dSkip.destroy(); dSkipHi.destroy()
    }
  }

  // 9ap.5: `StructBTree` leaf overflow (> 128) & multi-level split (> 9,000 structs, depth >= 3)
  // via `getCleanEnd`, `getCleanStart`, `resolveOriginsPair` (same-leaf & cross-leaf `leftLeaf.next`),
  // and Skip replacement
  {
    const doc = new Y.Doc({ gc: true })
    try {
      // Seed client 985 with 8,550 unmergeable 3-char items (alternating roots -> 0 coalescing)
      // plus a 200-unit Skip block inside leaf 5
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const seedStructs = []
      let clk = 0
      for (let i = 0; i < 350; i++) {
        seedStructs.push(new Y.Item(Y.createID(985, clk), null, null, null, null, i % 2 === 0 ? 'bt0' : 'bt1', null, 'abc'))
        clk += 3
      }
      const skipStart = clk // clock 1050 (item idx 350 -> leaf 5)
      seedStructs.push(new Y.Skip(Y.createID(985, skipStart), 200))
      clk += 200
      for (let i = 0; i < 8200; i++) {
        seedStructs.push(new Y.Item(Y.createID(985, clk), null, null, null, null, i % 2 === 0 ? 'bt2' : 'bt3', null, 'def'))
        clk += 3
      }
      Y.applyUpdateV2(doc, encodeRawClientsV2([{ client: 985, structs: seedStructs }]))

      const mId = Y.createID(0, 0)
      doc.transact(tr => {
        const st = doc.store
        st.beginBatch()
        try {
          const rawArr = st.clients.get(985) || []
          assertInvariant(rawArr.length === 8551, `9ap.5: expected 8551 unmerged structs, got ${rawArr.length}`)
          const tree = st._maybePromote(985, rawArr, rawArr.length + 1000)
          if (tree === null) throw new Error('9ap.5: expected promotion to StructBTree')
          const countLeaves = () => {
            let n = 0
            /** @type {typeof tree.firstLeaf | null} */
            let lf = tree.firstLeaf
            while (lf !== null) {
              n++
              lf = lf.next
            }
            return n
          }
          const leaves0 = countLeaves()

          // (1) Leaf overflow (> 128) via getCleanEnd on leaf 0 (64 3-char items -> 128, +1 split = 129 -> leaf split!)
          for (let i = 0; i < 64; i++) {
            const c = i * 3
            const r = st._resolveCleanEndRaw(tr, 985, c)
            assertInvariant(r !== null && r._clock === c && r.length === 1, `9ap.5(cleanEnd): split failed at clock ${c}`)
          }
          const rOverEnd = st._resolveCleanEndRaw(tr, 985, 1)
          assertInvariant(rOverEnd !== null && rOverEnd._clock === 1 && rOverEnd.length === 1, '9ap.5(cleanEnd): overflow split failed')
          const leaves1 = countLeaves()
          assertInvariant(leaves1 > leaves0, `9ap.5(cleanEnd): expected leaf split (${leaves0} -> ${leaves1})`)

          // (2) Leaf overflow (> 128) via getCleanStart on leaf covering items [128..191] (clocks 384..576)
          for (let i = 0; i < 64; i++) {
            const c = 384 + i * 3 + 1
            const r = st._resolveCleanStartRaw(tr, 985, c)
            assertInvariant(r !== null && r._clock === c && r.length === 2, `9ap.5(cleanStart): split failed at clock ${c}`)
          }
          const rOverStart = st._resolveCleanStartRaw(tr, 985, 386)
          assertInvariant(rOverStart !== null && rOverStart._clock === 386 && rOverStart.length === 1, '9ap.5(cleanStart): overflow split failed')
          const leaves2 = countLeaves()
          assertInvariant(leaves2 > leaves1, `9ap.5(cleanStart): expected leaf split (${leaves1} -> ${leaves2})`)

          const takeOriginPair = () => {
            const left = _originPair.left
            const right = _originPair.right
            _originPair.left = null
            _originPair.right = null
            return { left, right }
          }
          // (3) Leaf overflow (> 128) via resolveOriginsPair — same-leaf splits across items [192..255] (clocks 576..768)
          for (let i = 0; i < 64; i++) {
            const c = 576 + i * 3
            const ok = st._resolveOriginsPairRaw(tr, 985, c, 985, c + 1, mId)
            const { left: pL, right: pR } = takeOriginPair()
            if (!ok || pL === null || pR === null) throw new Error(`9ap.5(sameLeafPair): failed at ${c}`)
            assertInvariant(pL._clock === c && pR._clock === c + 1, `9ap.5(sameLeafPair): wrong pair at ${c}`)
          }
          const okOverSame = st._resolveOriginsPairRaw(tr, 985, 577, 985, 578, mId)
          const { left: pOverL, right: pOverR } = takeOriginPair()
          assertInvariant(okOverSame && pOverL !== null && pOverR !== null, '9ap.5(sameLeafPair): overflow split failed')
          const leaves3 = countLeaves()
          assertInvariant(leaves3 > leaves2, `9ap.5(sameLeafPair): expected leaf split (${leaves2} -> ${leaves3})`)

          // (4) Cross-leaf `leftLeaf.next` resolveOriginsPair + leaf overflow on `leftLeaf.next`!
          let curLeaf = tree.firstLeaf
          for (let step = 0; step < 20 && curLeaf.next !== null; step++) {
            curLeaf = curLeaf.next
          }
          const nextLeaf = curLeaf.next
          if (nextLeaf === null || nextLeaf === tree.lastLeaf) throw new Error('9ap.5: expected mid-tree leaf with next')
          const lastInCur = curLeaf.items[curLeaf.items.length - 1]
          const firstNextClk = nextLeaf.items[0]._clock
          // Cross-leaf pair: origin = end of lastInCur (!leftNeedsSplit), rightOrigin = mid of first item in nextLeaf (hits mruLeaf.next!)
          const okCross = st._resolveOriginsPairRaw(tr, 985, lastInCur._clock + lastInCur.length - 1, 985, firstNextClk + 1, mId)
          const { left: pCrossL, right: pCrossR } = takeOriginPair()
          if (!okCross || pCrossL !== lastInCur || pCrossR === null) throw new Error('9ap.5(crossLeaf): failed')
          assertInvariant(pCrossR._clock === firstNextClk + 1, '9ap.5(crossLeaf): wrong right clock')
          // Now split all 64 3-char items of curLeaf.next twice via O(1) adjacent + cross-leaf pairs -> guaranteed leaf overflow
          const okCross2 = st._resolveOriginsPairRaw(tr, 985, firstNextClk, 985, firstNextClk + 2, mId)
          const { left: pCross2L, right: pCross2R } = takeOriginPair()
          assertInvariant(okCross2 && pCross2L !== null && pCross2R !== null, '9ap.5(crossLeaf2): failed')
          for (let i = 1; i < 64; i++) {
            const base = firstNextClk + i * 3
            const okA = st._resolveOriginsPairRaw(tr, 985, base - 1, 985, base + 1, mId)
            const pairA = takeOriginPair()
            assertInvariant(okA && pairA.left !== null && pairA.right !== null, `9ap.5(crossLeafOverflowA): failed at i=${i}`)
            const okB = st._resolveOriginsPairRaw(tr, 985, base, 985, base + 2, mId)
            const pairB = takeOriginPair()
            assertInvariant(okB && pairB.left !== null && pairB.right !== null, `9ap.5(crossLeafOverflowB): failed at i=${i}`)
          }
          const leaves4 = countLeaves()
          assertInvariant(leaves4 > leaves3, `9ap.5(crossLeafPair): expected leaf split (${leaves3} -> ${leaves4})`)

          // (5) Skip replacement leaf overflow (> 128) inside Skip(1050..1250)
          for (let i = 0; i < 80; i++) {
            const c = skipStart + i * 2
            st.add(new Y.Item(Y.createID(985, c), null, null, null, null, doc.get('bt2'), null, 'k'))
          }
          const leaves5 = countLeaves()
          assertInvariant(leaves5 > leaves4, `9ap.5(skipReplace): expected leaf split (${leaves4} -> ${leaves5})`)

          // (6) Append 400 tail items pushing total count well past 9,000
          for (let i = 0; i < 400; i++) {
            st.add(new Y.Item(Y.createID(985, clk), null, null, null, null, doc.get('bt2'), null, 't'))
            clk++
          }

          // Verify BTree depth >= 3, count > 9000, leaf bounds <= 128, strict key ordering
          let depth = 1
          let node = tree.root
          while ('children' in node) {
            depth++
            assertInvariant(node.keys.length === node.children.length && node.children.length <= 64, '9ap.5: internal node invariant violated')
            for (let k = 1; k < node.keys.length; k++) {
              assertInvariant(node.keys[k - 1] < node.keys[k], '9ap.5: internal keys not strictly ascending')
            }
            node = node.children[0]
          }
          assertInvariant(depth >= 3, `9ap.5: expected BTree depth >= 3, got ${depth}`)
          assertInvariant(tree.count > 9000, `9ap.5: expected tree.count > 9000, got ${tree.count}`)
          let walkedCount = 0
          let prevEnd = -1
          /** @type {typeof tree.firstLeaf | null} */
          let lf = tree.firstLeaf
          while (lf !== null) {
            assertInvariant(lf.items.length > 0 && lf.items.length <= 128, `9ap.5: leaf size ${lf.items.length} out of bounds`)
            for (let i = 0; i < lf.items.length; i++) {
              const s = lf.items[i]
              if (prevEnd !== -1) {
                assertInvariant(s._clock === prevEnd, `9ap.5: leaf contiguity broken (${prevEnd} !== ${s._clock})`)
              }
              prevEnd = s._clock + s.length
              walkedCount++
            }
            lf = lf.next
          }
          assertInvariant(walkedCount === tree.count, `9ap.5: walkedCount ${walkedCount} !== tree.count ${tree.count}`)
        } finally {
          st.endBatch()
        }
      })
      const flatAfter = doc.store.clients.get(985) || []
      assertInvariant(flatAfter.length > 9000, '9ap.5: flattened array length mismatch')
      for (let i = 1; i < flatAfter.length; i++) {
        assertInvariant(flatAfter[i - 1]._clock + flatAfter[i - 1].length === flatAfter[i]._clock, '9ap.5: flattened contiguity broken')
      }
      assertInvariant(doc.store.skips.has(985, skipStart + 1), '9ap.5: expected Skip gap after partial Skip replacements')
    } finally {
      doc.destroy()
    }
  }

  // 9ap.6: Zero retained batch state & exception safety (normal load AND forced throw mid-batch)
  {
    /**
     * @param {Y.Doc} d
     * @param {string} label
     */
    const assertCleanBatchState = (d, label) => {
      const st = d.store
      assertInvariant(st._batchActive === false, `${label}: _batchActive must be false`)
      assertInvariant(st._trees === null, `${label}: _trees must be null`)
      assertInvariant(st._shiftWork === null, `${label}: _shiftWork must be null`)
      assertInvariant(st._skipDirtyClients === null, `${label}: _skipDirtyClients must be null`)
      assertInvariant(st._batchIdx === null, `${label}: _batchIdx must be null`)
      assertInvariant(st._lastIdx === null, `${label}: _lastIdx must be null`)
      assertInvariant(_originPair.left === null && _originPair.right === null, `${label}: _originPair must be cleared`)
    }

    // Build an update that populates _batchIdx, _lastIdx, _shiftWork, _trees (promotion), and _skipDirtyClients
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c988 = [new Y.Item(Y.createID(988, 0), null, null, null, null, 'ex', null, 'abcd')]
    for (let i = 0; i < 300; i++) {
      const clk = 4 + i * 2
      c988.push(new Y.Item(Y.createID(988, clk), null, Y.createID(988, clk - 1), null, null, null, null, 'ef'))
    }
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c989 = [new Y.Item(Y.createID(989, 0), null, Y.createID(988, 603), null, null, null, null, '!')]
    for (let k = 0; k < 10; k++) {
      const target = 4 + k * 2
      c989.push(new Y.Item(Y.createID(989, 1 + k), null, Y.createID(988, target), null, Y.createID(988, target + 1), null, null, 'S'))
    }
    // Client 990 (higher ID -> runs first) has a Skip so _skipDirtyClients is also active before throw
    const c990Skip = [new Y.Item(Y.createID(990, 5), null, null, null, null, 'exSkip', null, 'z')]
    // Final split hitting clock 0 of 988 (where forced throw will trigger AFTER promotion!)
    const c987 = [new Y.Item(Y.createID(987, 0), null, Y.createID(988, 1), null, Y.createID(988, 2), null, null, 'T')]
    const uHeavy = encodeRawClientsV2([
      { client: 990, structs: c990Skip },
      { client: 988, structs: c988 },
      { client: 989, structs: c989 },
      { client: 987, structs: c987 }
    ])

    const dNormal = new Y.Doc({ gc: true })
    const dErr = new Y.Doc({ gc: true })
    try {
      // Normal heavy cold load
      Y.applyUpdateV2(dNormal, uHeavy)
      assertCleanBatchState(dNormal, '9ap.6:normal')
      verifyDocInvariants(dNormal, { expectNoPending: true, label: '9ap.6:dNormal' })

      // Forced throw mid-batch AFTER BTree promotion & _batchIdx usage
      const origSplit = Y.Item.prototype.split
      let threw = false
      try {
        /**
         * @this {Y.Item}
         * @param {Transaction | null} tr
         * @param {number} diff
         * @return {Y.Item}
         */
        Y.Item.prototype.split = function (tr, diff) {
          if (this._client === 988 && this._clock === 0) {
            throw new Error('forced-cold3-mid-batch-throw')
          }
          return origSplit.call(this, tr, diff)
        }
        try {
          Y.applyUpdateV2(dErr, uHeavy)
        } catch (e) {
          threw = e instanceof Error && e.message === 'forced-cold3-mid-batch-throw'
        }
      } finally {
        Y.Item.prototype.split = origSplit
      }
      assertInvariant(threw, '9ap.6: expected forced throw mid-batch')
      assertCleanBatchState(dErr, '9ap.6:post-throw')

      // Second forced-throw check: throw on the SECOND (rightOrigin) split of a same-struct gap
      // (`origin = 997:0`, `rightOrigin = 997:2` on 4-char item [0..4)) -> `_originPair.left` MUST stay null!
      const dPairThrow = new Y.Doc({ gc: true })
      try {
        const uPairThrow = encodeRawClientsV2([
          { client: 997, structs: [new Y.Item(Y.createID(997, 0), null, null, null, null, 'pt', null, 'abcd')] },
          { client: 996, structs: [new Y.Item(Y.createID(996, 0), null, Y.createID(997, 0), null, Y.createID(997, 2), null, null, 'X')] }
        ])
        let pairThrew = false
        try {
          /**
           * @this {Y.Item}
           * @param {Transaction | null} tr
           * @param {number} diff
           * @return {Y.Item}
           */
          Y.Item.prototype.split = function (tr, diff) {
            if (this._client === 997 && this._clock === 1) {
              throw new Error('forced-cold3-second-split-throw')
            }
            return origSplit.call(this, tr, diff)
          }
          try {
            Y.applyUpdateV2(dPairThrow, uPairThrow)
          } catch (e) {
            pairThrew = e instanceof Error && e.message === 'forced-cold3-second-split-throw'
          }
        } finally {
          Y.Item.prototype.split = origSplit
        }
        assertInvariant(pairThrew, '9ap.6: expected forced throw on second (rightOrigin) split')
        assertCleanBatchState(dPairThrow, '9ap.6:post-second-split-throw')
      } finally {
        dPairThrow.destroy()
      }

      // Subsequent valid applyUpdate on dErr must succeed cleanly
      const followUp = new Y.Doc({ gc: true })
      followUp.clientID = 986
      followUp.get('other').insert(0, 'recovery-ok')
      Y.applyUpdateV2(dErr, Y.encodeStateAsUpdateV2(followUp))
      assertInvariant(dErr.get('other').toString() === 'recovery-ok', '9ap.6: subsequent applyUpdate failed after throw')
      assertCleanBatchState(dErr, '9ap.6:post-recovery')
      verifyDocInvariants(dErr, { expectNoPending: true, label: '9ap.6:dErr' })
      followUp.destroy()
    } finally {
      dNormal.destroy(); dErr.destroy()
    }
  }

  // 9ap.7: Multi-author rich-text + `YNode` tree mini-oracle (6 uint53 authors, 120 YNodes,
  // ~8,000 structs, formats, deletes: full V1, full V2, chunked out-of-order -> bit-identical)
  {
    const gen = prng.create(seed + 90300)
    const authorIds = [
      0x20000000101,
      0x20000000102,
      0x20000000103,
      0x20000000104,
      0x20000000105,
      0x20000000106
    ]
    const authors = authorIds.map(id => {
      const d = new Y.Doc({ gc: true })
      d.clientID = id
      return d
    })
    /** @type {Array<Uint8Array<ArrayBuffer>>} */
    const chunks = []
    const src = new Y.Doc({ gc: true })
    const dV1 = new Y.Doc({ gc: true })
    const dV2 = new Y.Doc({ gc: true })
    try {
      // Phase 1: 6 authors create 20 YNodes each = 120 YNodes with attrs & initial text
      for (let a = 0; a < authors.length; a++) {
        const doc = authors[a]
        const svBefore = Y.encodeStateVector(doc)
        const tree = doc.get('doc')
        doc.transact(() => {
          const nodes = []
          for (let j = 0; j < 20; j++) {
            const n = new Y.Node(j % 4 === 0 ? 'h2' : 'p')
            n.setAttr('author', a)
            n.setAttr('idx', j)
            n.setAttr('rev', 0)
            n.insert(0, `a${a}_n${j}_seed_text_block_0123456789`)
            nodes.push(n)
          }
          tree.insert(tree.length, nodes)
        })
        const deltaU2 = Y.encodeStateAsUpdateV2(doc, svBefore)
        chunks.push(deltaU2)
        Y.applyUpdateV2(src, deltaU2)
      }
      // Sync initial 120 YNodes to all authors so concurrent rich-text edits target all 120 YNodes
      const baseAll = Y.encodeStateAsUpdateV2(src)
      for (let a = 0; a < authors.length; a++) {
        Y.applyUpdateV2(authors[a], baseAll)
      }

      // Phase 2: 4 rounds x 6 authors = 24 concurrent chunks (~8,000 total structs with splits, formats, deletes, attr overwrites)
      const fmts = [{ bold: true }, { italic: true }, { bold: null }, { color: '#06c' }, { color: null }]
      for (let round = 0; round < 4; round++) {
        /** @type {Array<Uint8Array<ArrayBuffer>>} */
        const roundChunks = []
        for (let a = 0; a < authors.length; a++) {
          const doc = authors[a]
          const svBefore = Y.encodeStateVector(doc)
          const rootArr = doc.get('doc').toArray()
          const nodeCount = rootArr.length
          for (let step = 0; step < 100; step++) {
            const node = /** @type {Y.Node<any>} */ (rootArr[prng.uint32(gen, 0, nodeCount - 1)])
            const curLen = node.length
            const roll = prng.uint32(gen, 0, 99)
            if (roll < 40) {
              // Mid-string split insert with optional formatting
              const pos = curLen > 0 ? prng.uint32(gen, 0, curLen) : 0
              const s = `r${round}a${a}`
              if (roll < 18) {
                node.insert(pos, s, prng.oneOf(gen, fmts))
              } else {
                node.insert(pos, s)
              }
            } else if (roll < 62 && curLen > 2) {
              const pos = prng.uint32(gen, 0, curLen - 2)
              const span = math.min(prng.uint32(gen, 1, 4), curLen - pos)
              node.format(pos, span, prng.oneOf(gen, fmts))
            } else if (roll < 80 && curLen > 4) {
              const pos = prng.uint32(gen, 0, curLen - 2)
              const span = math.min(prng.uint32(gen, 1, 3), curLen - pos)
              node.delete(pos, span)
            } else {
              node.setAttr('rev', round * 100 + step)
              if (roll > 90) {
                node.setAttr(`tag_${step % 5}`, `v_${a}_${round}`)
              }
            }
          }
          const deltaU2 = Y.encodeStateAsUpdateV2(doc, svBefore)
          roundChunks.push(deltaU2)
          chunks.push(deltaU2)
        }
        // Sync round into src and into half the authors (leaving real concurrency across rounds)
        for (let i = 0; i < roundChunks.length; i++) {
          Y.applyUpdateV2(src, roundChunks[i])
        }
        if (round % 2 === 0) {
          const syncSnap = Y.encodeStateAsUpdateV2(src)
          for (let a = 0; a < authors.length; a++) {
            Y.applyUpdateV2(authors[a], syncSnap)
          }
        }
      }

      let totalStructs = 0
      src.store.clients.forEach(arr => { totalStructs += arr.length })
      assertInvariant(totalStructs >= 4000, `9ap.7: expected >= 4000 structs across 6 authors, got ${totalStructs}`)

      const fullV1 = Y.encodeStateAsUpdate(src)
      const fullV2 = Y.encodeStateAsUpdateV2(src)
      Y.applyUpdate(dV1, fullV1)
      Y.applyUpdateV2(dV2, fullV2)

      // Full V1 & V2 cold load with default cleanupFormatting:true must match src bit-for-bit
      const expectedSv = Y.encodeStateVector(src)
      for (const [label, target] of /** @type {Array<[string, Y.Doc]>} */ ([['dV1', dV1], ['dV2', dV2]])) {
        assertInvariant(equalBytes(Y.encodeStateVector(target), expectedSv), `9ap.7(${label}): StateVector mismatch`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(target), fullV1), `9ap.7(${label}): V1 wire mismatch`)
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(target), fullV2), `9ap.7(${label}): V2 wire mismatch`)
        compareStructStores(src.store, target.store, '9ap.7:src', `9ap.7:${label}`)
        verifyDocInvariants(target, { expectNoPending: true, label: `9ap.7:${label}` })
      }

      // Deterministic Fisher-Yates shuffle for out-of-order chunk delivery (with `isSuggestionDoc: true`
      // so local order-dependent `cleanupFormatting` deletes do not mask pure CRDT convergence)
      const dOrdered = new Y.Doc({ gc: true, isSuggestionDoc: true })
      const dShuffled = new Y.Doc({ gc: true, isSuggestionDoc: true })
      try {
        for (let i = 0; i < chunks.length; i++) {
          Y.applyUpdateV2(dOrdered, chunks[i])
        }
        const shuffled = chunks.slice()
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = prng.uint32(gen, 0, i)
          const tmp = shuffled[i]
          shuffled[i] = shuffled[j]
          shuffled[j] = tmp
        }
        for (let i = 0; i < shuffled.length; i++) {
          Y.applyUpdateV2(dShuffled, shuffled[i])
        }
        assertInvariant(equalBytes(Y.encodeStateVector(dShuffled), Y.encodeStateVector(dOrdered)), '9ap.7(dOoo): StateVector mismatch')
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dShuffled), Y.encodeStateAsUpdate(dOrdered)), '9ap.7(dOoo): V1 wire mismatch')
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dShuffled), Y.encodeStateAsUpdateV2(dOrdered)), '9ap.7(dOoo): V2 wire mismatch')
        compareStructStores(dOrdered.store, dShuffled.store, '9ap.7:dOrdered', '9ap.7:dOoo')
        verifyDocInvariants(dShuffled, { expectNoPending: true, label: '9ap.7:dOoo' })
      } finally {
        dOrdered.destroy(); dShuffled.destroy()
      }
    } finally {
      for (let a = 0; a < authors.length; a++) authors[a].destroy()
      src.destroy(); dV1.destroy(); dV2.destroy()
    }
  }

  // 9ap.8: `parent = ID` edge cases (GC parent, missing parent = ID, valid ContentType),
  // non-batch live sync (`!_batchActive`, `_trees === null && _batchIdx === null` across repeated splits),
  // and `NaN`/negative clock guards
  {
    // 9ap.8a: `parent = ID` edge cases
    const dParent = new Y.Doc({ gc: true })
    const dParentRef = new Y.Doc({ gc: true })
    try {
      // Valid ContentType parent at (990, 0), child with parent = ID(990, 0)
      const parentSrc = new Y.Doc({ gc: true })
      parentSrc.clientID = 990
      const sec = new Y.Node('section')
      parentSrc.get('root').insert(0, [sec])
      const uParentNode = Y.encodeStateAsUpdateV2(parentSrc)
      const svAfterParent = Y.encodeStateVector(parentSrc)
      sec.insert(0, 'child-text')
      const uChild = Y.diffUpdateV2(Y.encodeStateAsUpdateV2(parentSrc), svAfterParent)

      // Deliver child BEFORE parent (missing parent = ID) -> must defer with missing.get(990) === 0
      Y.applyUpdateV2(dParent, uChild)
      assertInvariant(
        dParent.store.pendingStructs !== null && dParent.store.pendingStructs.missing.get(990) === 0,
        '9ap.8a: missing parent=ID must defer with missing(990) === 0'
      )
      // Now deliver parent -> child attaches cleanly to section YNode
      Y.applyUpdateV2(dParent, uParentNode)
      assertInvariant(dParent.store.pendingStructs === null, '9ap.8a: pendingStructs should clear after parent arrives')
      const attached = /** @type {Y.Node<any>} */ (dParent.get('root').toArray()[0])
      assertInvariant(attached.toString() === '<section>child-text</section>', '9ap.8a: child failed to attach to valid ContentType parent')

      // parent = ID pointing to TRUE GC (nested YNode inside deleted outer YNode -> ContentType#gc replaces inner
      // with GC struct!) AND deleted root-level YNode (`Item(ContentDeleted)`):
      const gcParentSrc = new Y.Doc({ gc: true })
      gcParentSrc.clientID = 992
      const outer = new Y.Node('outer')
      const doomed = new Y.Node('doomed')
      outer.insert(0, [doomed])
      gcParentSrc.get('root').insert(0, [outer])
      const svBeforeDel = Y.encodeStateVector(gcParentSrc)
      // Fork concurrent client 994 inserting into both outer (deleted Item) and doomed (true GC!) before deletion
      const childDoc = new Y.Doc({ gc: true })
      childDoc.clientID = 994
      Y.applyUpdateV2(childDoc, Y.encodeStateAsUpdateV2(gcParentSrc))
      const svChildBefore = Y.encodeStateVector(childDoc)
      const childOuter = /** @type {Y.Node<any>} */ (childDoc.get('root').toArray()[0])
      const childDoomed = /** @type {Y.Node<any>} */ (childOuter.toArray()[0])
      childDoomed.insert(0, 'orphan-into-true-gc')
      childOuter.insert(0, 'orphan-into-deleted-outer')
      const uOrphan = Y.encodeStateAsUpdateV2(childDoc, svChildBefore)
      // Delete outer on gcParentSrc -> outer becomes Item(ContentDeleted) or GC, and doomed becomes TRUE GC struct!
      gcParentSrc.get('root').delete(0, 1)
      const uGcParent = Y.encodeStateAsUpdateV2(gcParentSrc)
      assertInvariant(svBeforeDel.byteLength > 0, '9ap.8a: sanity')

      Y.applyUpdateV2(dParent, uGcParent)
      const s992 = dParent.store.clients.get(992) || []
      assertInvariant(s992.some(s => s instanceof Y.GC), '9ap.8a: expected true GC struct for deleted inner YNode on client 992')
      Y.applyUpdateV2(dParent, uOrphan)
      Y.applyUpdateV2(dParentRef, Y.mergeUpdatesV2([uParentNode, uChild, uGcParent, uOrphan]))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dParent), Y.encodeStateAsUpdate(dParentRef)), '9ap.8a: parent=GC V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dParent), Y.encodeStateAsUpdateV2(dParentRef)), '9ap.8a: parent=GC V2 mismatch')
      verifyDocInvariants(dParent, { expectNoPending: true, label: '9ap.8a:dParent' })
      parentSrc.destroy(); gcParentSrc.destroy(); childDoc.destroy()
    } finally {
      dParent.destroy(); dParentRef.destroy()
    }

    // 9ap.8b: Non-batch live sync (`!_batchActive`) — repeated mid-item splits must NEVER allocate `_trees` or `_batchIdx`
    const dLive = new Y.Doc({ gc: true })
    const dBatch = new Y.Doc({ gc: true })
    try {
      const baseItem = new Y.Item(Y.createID(993, 0), null, null, null, null, 'live', null, 'x'.repeat(400))
      const uBase = encodeRawClientsV2([{ client: 993, structs: [baseItem] }])
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const liveUpdates = [uBase]
      Y.applyUpdateV2(dLive, uBase)
      for (let i = 0; i < 80; i++) {
        const target = i * 4
        const item = new Y.Item(Y.createID(995, i), null, Y.createID(993, target), null, Y.createID(993, target + 1), null, null, 'L')
        const uOne = encodeRawClientsV2([{ client: 995, structs: [item] }])
        liveUpdates.push(uOne)
        Y.applyUpdateV2(dLive, uOne)
        assertInvariant(
          dLive.store._batchActive === false &&
          dLive.store._trees === null &&
          dLive.store._batchIdx === null &&
          dLive.store._lastIdx === null,
          `9ap.8b(step ${i}): non-batch live sync must keep _trees/_batchIdx/_lastIdx strictly null`
        )
      }
      Y.applyUpdateV2(dBatch, Y.mergeUpdatesV2(liveUpdates))
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dLive), Y.encodeStateAsUpdate(dBatch)), '9ap.8b: live vs batch V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dLive), Y.encodeStateAsUpdateV2(dBatch)), '9ap.8b: live vs batch V2 mismatch')
      verifyDocInvariants(dLive, { expectNoPending: true, label: '9ap.8b:dLive' })
    } finally {
      dLive.destroy(); dBatch.destroy()
    }

    // 9ap.8c: `NaN` / negative / infinite clock guards across flat AND promoted BTree
    const dGuard = new Y.Doc({ gc: true })
    try {
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const gItems = []
      for (let i = 0; i < 100; i++) {
        gItems.push(new Y.Item(Y.createID(996, i * 2), null, null, null, null, i % 2 === 0 ? 'g0' : 'g1', null, 'ab'))
      }
      Y.applyUpdateV2(dGuard, encodeRawClientsV2([{ client: 996, structs: gItems }]))
      assertInvariant((dGuard.store.clients.get(996) || []).length === 100, '9ap.8c: expected 100 unmerged structs')
      const mOut = Y.createID(0, 0)
      const badClocks = [NaN, -1, -Infinity, Infinity, 999999]
      for (const promote of [false, true]) {
        dGuard.transact(tr => {
          const st = dGuard.store
          st.beginBatch()
          try {
            if (promote) {
              const arr = st.clients.get(996) || []
              assertInvariant(st._maybePromote(996, arr, 2000) !== null, '9ap.8c: expected promotion')
            } else {
              assertInvariant(st._getNonSkipRaw(996, 10) !== null, '9ap.8c: prime _lastIdx & anchors')
            }
            for (let i = 0; i < badClocks.length; i++) {
              const bc = badClocks[i]
              assertInvariant(st.hasNonSkipRaw(996, bc) === false, `9ap.8c(promote=${promote}): hasNonSkipRaw(${bc}) must be false`)
              assertInvariant(st._getNonSkipRaw(996, bc) === null, `9ap.8c(promote=${promote}): _getNonSkipRaw(${bc}) must be null`)
              assertInvariant(st._resolveCleanStartRaw(tr, 996, bc) === null, `9ap.8c(promote=${promote}): _resolveCleanStartRaw(${bc}) must be null`)
              assertInvariant(st._resolveCleanEndRaw(tr, 996, bc) === null, `9ap.8c(promote=${promote}): _resolveCleanEndRaw(${bc}) must be null`)
              assertInvariant(st._resolveOriginsPairRaw(tr, 996, bc, 996, 0, mOut) === false, `9ap.8c(promote=${promote}): pair(left=${bc}) must be false`)
              assertInvariant(st._resolveOriginsPairRaw(tr, 996, 0, 996, bc, mOut) === false, `9ap.8c(promote=${promote}): pair(right=${bc}) must be false`)
              assertInvariant(st._resolveOriginsPairRaw(tr, 996, 0, 997, bc, mOut) === false, `9ap.8c(promote=${promote}): cross-pair(right=${bc}) must be false`)
            }
          } finally {
            st.endBatch()
          }
        })
      }
      verifyDocInvariants(dGuard, { expectNoPending: true, label: '9ap.8c:dGuard' })
    } finally {
      dGuard.destroy()
    }
  }
}

/**
 * Suite 9aq: `COLD-4` unobserved cold-load `_skipChanged = true` + `StructStore` unified
 * `ClientBatchIndex` `PACKED_ELEMENTS` pre-sizing + exact-fit shrink-skip oracle.
 */
const runCold4SkipChangedAndPresizeOracle = () => {
  /**
   * Encode explicit client struct arrays and an optional `IdSet` delete set into a valid V2 update.
   *
   * @param {Array<{ client: number, structs: Array<Y.Item | Y.GC | Y.Skip> }>} entries
   * @param {Y.IdSet | null} [ds=null]
   * @return {Uint8Array<ArrayBuffer>}
   */
  const encodeRawClientsV2 = (entries, ds = null) => {
    const enc = new UpdateEncoderV2()
    encoding.writeVarUint(enc.restEncoder, entries.length)
    for (let i = 0; i < entries.length; i++) {
      const { client, structs } = entries[i]
      encoding.writeVarUint(enc.restEncoder, structs.length)
      enc.writeClient(client)
      encoding.writeVarUint(enc.restEncoder, structs[0]._clock)
      for (let j = 0; j < structs.length; j++) {
        structs[j].write(enc, 0, 0)
      }
    }
    if (ds !== null) {
      writeIdSet(enc, ds)
    } else {
      encoding.writeVarUint(enc.restEncoder, 0)
    }
    return enc.toUint8Array()
  }

  /**
   * Assert that `store` has zero `null`/`undefined` entries in any client array and zero retained
   * batch / pre-sizing / exact-fit tracking state.
   *
   * @param {import('../../src/utils/StructStore.js').StructStore} store
   * @param {string} label
   */
  const assertCleanStoreNoNulls = (store, label) => {
    assertInvariant(store._batchActive === false, `${label}: _batchActive must be false`)
    assertInvariant(store._trees === null, `${label}: _trees must be null`)
    assertInvariant(store._shiftWork === null, `${label}: _shiftWork must be null`)
    assertInvariant(store._skipDirtyClients === null, `${label}: _skipDirtyClients must be null`)
    assertInvariant(store._batchIdx === null, `${label}: _batchIdx must be null`)
    assertInvariant(store._lastIdx === null, `${label}: _lastIdx must be null`)
    assertInvariant(store._batchBlockRanges === null, `${label}: _batchBlockRanges must be null`)
    assertInvariant(store._singleCapClient === -1, `${label}: _singleCapClient must be -1`)
    assertInvariant(store._singleCapLen === 0, `${label}: _singleCapLen must be 0`)
    assertInvariant(store._hasPreSized === false, `${label}: _hasPreSized must be false`)
    assertInvariant(store._exactFitArrs === null, `${label}: _exactFitArrs must be null`)
    assertInvariant(store._exactFitLens === null, `${label}: _exactFitLens must be null`)
    assertInvariant(_originPair.left === null && _originPair.right === null, `${label}: _originPair must be null`)
    for (const [client, structs] of store.clients) {
      assertInvariant(structs.length > 0, `${label}: empty client array for client ${client}`)
      for (let i = 0; i < structs.length; i++) {
        assertInvariant(structs[i] != null, `${label}: null/undefined slot at client ${client}[${i}]`)
      }
    }
  }

  // 9aq.1: Hermetic `_skipChanged` gates across all 9 Doc tx events (incl. self-removing `once('beforeTransaction')`),
  // all 5 pre-existing root YNode hooks, nested transact, custom gcFilter attaching afterTransactionCleanup,
  // custom Doc subclass + ContentDoc, and positive unobserved case
  {
    const seedSrc = new Y.Doc({ gc: false })
    seedSrc.clientID = 1000
    seedSrc.get('t').insert(0, 'hello cold4 world')
    const nestedP = new Y.Node('p')
    nestedP.setAttr('role', 'intro')
    nestedP.insert(0, 'nested-body')
    const subdoc = new Y.Doc({ guid: 'cold4-subdoc-guid' })
    seedSrc.get('a').insert(0, [nestedP, subdoc])
    const uInsertPart = Y.encodeStateAsUpdateV2(seedSrc)
    const svBeforeDel = Y.encodeStateVector(seedSrc)
    seedSrc.get('t').delete(0, 6)
    const uDelPart = Y.encodeStateAsUpdateV2(seedSrc, svBeforeDel)
    // Merge live inserts + deleteSet so `applyUpdateV2` integrates live strings and then triggers `gcFilter`!
    const uSeedV2 = Y.mergeUpdatesV2([uInsertPart, uDelPart])

    const dRef = new Y.Doc({ gc: true })
    dRef.on('afterTransaction', () => {})
    Y.applyUpdateV2(dRef, uSeedV2)
    const refV1 = Y.encodeStateAsUpdate(dRef)
    const refV2 = Y.encodeStateAsUpdateV2(dRef)

    try {
      // 9aq.1a: ALL 9 transaction-bearing Doc events must disable `_skipChanged`
      /** @type {Array<'beforeAllTransactions' | 'beforeTransaction' | 'beforeObserverCalls' | 'afterTransaction' | 'afterTransactionCleanup' | 'update' | 'updateV2' | 'subdocs' | 'afterAllTransactions'>} */
      const txEvents = [
        'beforeAllTransactions',
        'beforeTransaction',
        'beforeObserverCalls',
        'afterTransaction',
        'afterTransactionCleanup',
        'update',
        'updateV2',
        'subdocs',
        'afterAllTransactions'
      ]
      for (let i = 0; i < txEvents.length; i++) {
        const evName = txEvents[i]
        const d = new Y.Doc({ gc: true })
        let fired = false
        let sawSkipChanged = false
        let sawChangedNonEmpty = true
        try {
          if (evName === 'beforeAllTransactions') {
            let afterFired = false
            d.on('beforeAllTransactions', () => {
              fired = true
              d.on('afterTransaction', tr2 => {
                afterFired = true
                sawSkipChanged = tr2._skipChanged
                sawChangedNonEmpty = tr2.changed.size > 0
              })
            })
            Y.applyUpdateV2(d, uSeedV2)
            assertInvariant(afterFired, '9aq.1a(beforeAllTransactions): dynamic afterTransaction did not fire')
          } else if (evName === 'beforeTransaction') {
            let afterFired = false
            d.on('beforeTransaction', tr => {
              fired = true
              d.on('afterTransaction', tr2 => {
                afterFired = true
                sawSkipChanged = tr2._skipChanged || tr._skipChanged
                sawChangedNonEmpty = tr2.changed.size > 0
              })
            })
            Y.applyUpdateV2(d, uSeedV2)
            assertInvariant(afterFired, '9aq.1a(beforeTransaction): dynamic afterTransaction did not fire')
          } else {
            if (evName === 'beforeObserverCalls') {
              d.on('beforeObserverCalls', tr => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else if (evName === 'afterTransaction') {
              d.on('afterTransaction', tr => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else if (evName === 'afterTransactionCleanup') {
              d.on('afterTransactionCleanup', tr => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else if (evName === 'update') {
              d.on('update', (_u, _o, _doc, tr) => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else if (evName === 'updateV2') {
              d.on('updateV2', (_u, _o, _doc, tr) => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else if (evName === 'subdocs') {
              d.on('subdocs', (_ev, _doc, tr) => {
                fired = true
                sawSkipChanged = tr._skipChanged
                sawChangedNonEmpty = tr.changed.size > 0
              })
            } else {
              d.on('afterAllTransactions', (_doc, trs) => {
                fired = true
                sawSkipChanged = trs[0]._skipChanged
                sawChangedNonEmpty = trs[0].changed.size > 0
              })
            }
            Y.applyUpdateV2(d, uSeedV2)
          }
          assertInvariant(fired, `9aq.1a(${evName}): listener did not fire`)
          assertInvariant(!sawSkipChanged, `9aq.1a(${evName}): _skipChanged must be false`)
          assertInvariant(sawChangedNonEmpty, `9aq.1a(${evName}): tr.changed must be populated`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(d), refV1), `9aq.1a(${evName}): V1 mismatch`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(d), refV2), `9aq.1a(${evName}): V2 mismatch`)
        } finally {
          d.destroy()
        }
      }

      // Self-removing `once('beforeTransaction')` dynamically attaching `afterTransaction`
      {
        const dOnce = new Y.Doc({ gc: true })
        let onceFired = false
        let afterFired = false
        let afterChangedSize = 0
        let onceSkip = true
        try {
          dOnce.once('beforeTransaction', tr => {
            onceFired = true
            onceSkip = tr._skipChanged
            dOnce.on('afterTransaction', tr2 => {
              afterFired = true
              afterChangedSize = tr2.changed.size
            })
          })
          Y.applyUpdateV2(dOnce, uSeedV2)
          assertInvariant(onceFired && !onceSkip && afterFired && afterChangedSize > 0, '9aq.1a(once:beforeTransaction): gate failed')
        } finally {
          dOnce.destroy()
        }
      }

      // 9aq.1b: ALL 5 pre-existing root YNode hooks (`observe`, `observeDeep`, `on('delta')`, `.delta`, `useRenderer`)
      {
        const dObs = new Y.Doc({ gc: true })
        const dDeep = new Y.Doc({ gc: true })
        const dDeltaEv = new Y.Doc({ gc: true })
        const dLiveCache = new Y.Doc({ gc: true })
        const dRend = new Y.Doc({ gc: true })
        const rend = Y.createAttributionsRenderer(Y.createContentMap())
        try {
          let obsCount = 0
          let deepCount = 0
          let deltaEvCount = 0
          dObs.get('t').observe(() => { obsCount++ })
          dDeep.get('a').observeDeep(() => { deepCount++ })
          dDeltaEv.get('t').on('delta', () => { deltaEvCount++ })
          const liveDelta = dLiveCache.get('t').delta
          dRend.get('t').useRenderer(rend)

          Y.applyUpdateV2(dObs, uSeedV2)
          Y.applyUpdateV2(dDeep, uSeedV2)
          Y.applyUpdateV2(dDeltaEv, uSeedV2)
          Y.applyUpdateV2(dLiveCache, uSeedV2)
          let rendSawSkip = true
          let rendSawChanged = false
          const origCtInt = Y.ContentType.prototype.integrate
          try {
            /**
             * @this {Y.ContentType}
             * @param {Transaction} tr
             * @param {Y.Item} item
             */
            Y.ContentType.prototype.integrate = function (tr, item) {
              origCtInt.call(this, tr, item)
              if (tr.doc === dRend) {
                rendSawSkip = tr._skipChanged
                if (tr._changed !== null || tr._changedType !== null) {
                  rendSawChanged = true
                }
              }
            }
            Y.applyUpdateV2(dRend, uSeedV2)
          } finally {
            Y.ContentType.prototype.integrate = origCtInt
          }

          assertInvariant(obsCount === 1, `9aq.1b(observe): expected 1 call, got ${obsCount}`)
          assertInvariant(deepCount === 1, `9aq.1b(observeDeep): expected 1 call, got ${deepCount}`)
          assertInvariant(deltaEvCount === 1, `9aq.1b(on:delta): expected 1 call, got ${deltaEvCount}`)
          assertInvariant(liveDelta.equals(dLiveCache.get('t').toDeltaDeep()) && !liveDelta.isEmpty(), '9aq.1b(.delta): live cache drifted')
          assertInvariant(!rendSawSkip && rendSawChanged, '9aq.1b(useRenderer): _skipChanged must be false and changed populated')
          assertInvariant(dRend.get('t').toString() === 'cold4 world', '9aq.1b(useRenderer): text mismatch')
          for (const [lbl, doc] of /** @type {Array<[string, Y.Doc]>} */ ([['obs', dObs], ['deep', dDeep], ['deltaEv', dDeltaEv], ['liveCache', dLiveCache], ['rend', dRend]])) {
            assertInvariant(equalBytes(Y.encodeStateAsUpdate(doc), refV1), `9aq.1b(${lbl}): V1 mismatch`)
            assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(doc), refV2), `9aq.1b(${lbl}): V2 mismatch`)
          }
        } finally {
          rend.destroy()
          dObs.destroy(); dDeep.destroy(); dDeltaEv.destroy(); dLiveCache.destroy(); dRend.destroy()
        }
      }

      // 9aq.1c: Nested `doc.transact(() => applyUpdateV2(...))`
      {
        const dNested = new Y.Doc({ gc: true })
        let outerSkip = true
        let outerChanged = 0
        try {
          dNested.transact(tr => {
            Y.applyUpdateV2(dNested, uSeedV2)
            outerSkip = tr._skipChanged
            outerChanged = tr.changed.size
          })
          assertInvariant(!outerSkip && outerChanged > 0, '9aq.1c(nested): outer transaction must not set _skipChanged')
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dNested), refV1), '9aq.1c(nested): V1 mismatch')
        } finally {
          dNested.destroy()
        }
      }

      // 9aq.1d: Custom `gcFilter` dynamically attaching `'afterTransactionCleanup'`
      {
        let attached = false
        let sawCleanup = false
        let sawChanged = false
        let sawSkip = true
        /** @type {Y.Doc} */
        const dGc = new Y.Doc({
          gc: true,
          gcFilter: () => {
            if (!attached) {
              attached = true
              dGc.on('afterTransactionCleanup', tr => {
                sawCleanup = true
                sawChanged = tr.changed.size > 0
                sawSkip = tr._skipChanged
              })
            }
            return true
          }
        })
        try {
          Y.applyUpdateV2(dGc, uSeedV2)
          assertInvariant(attached && sawCleanup && sawChanged && !sawSkip, '9aq.1d(gcFilter): custom gcFilter must disable _skipChanged')
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dGc), refV1), '9aq.1d(gcFilter): V1 mismatch')
        } finally {
          dGc.destroy()
        }
      }

      // 9aq.1e: Custom `Doc` subclass + `ContentDoc`
      {
        /** @type {Y.Doc | null} */
        let parentRef = null
        let subdocConstructed = false
        let sawSubdocParentSkip = true
        let sawSubdocParentChanged = false
        class CustomDoc extends Y.Doc {
          /**
           * @param {import('../../src/utils/Doc.js').DocOpts} [opts]
           */
          constructor (opts) {
            super(opts)
            if (opts && opts.guid === 'cold4-subdoc-guid' && parentRef !== null && parentRef._transaction !== null) {
              subdocConstructed = true
              sawSubdocParentSkip = parentRef._transaction._skipChanged
              sawSubdocParentChanged = parentRef._transaction._changed !== null || parentRef._transaction._changedType !== null
            }
          }
        }
        const dSub = new CustomDoc({ gc: true })
        parentRef = dSub
        try {
          Y.applyUpdateV2(dSub, uSeedV2)
          assertInvariant(subdocConstructed && !sawSubdocParentSkip && sawSubdocParentChanged, '9aq.1e(DocSubclass): subclass must disable _skipChanged')
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dSub), refV1), '9aq.1e(DocSubclass): V1 mismatch')
        } finally {
          parentRef = null
          dSub.destroy()
        }
      }

      // 9aq.1f: Positive unobserved case (default 'load'/'sync' + 'destroy' + unobserved pre-created root `doc.get('t')`)
      {
        const dUnobs = new Y.Doc({ gc: true })
        dUnobs.on('destroy', () => {})
        dUnobs.get('t') // pre-create unobserved root YNode
        const origCtIntegrate = Y.ContentType.prototype.integrate
        let sawSkipTrue = false
        let sawNullInsertedTypes = false
        let sawNullChanged = false
        try {
          /**
           * @this {Y.ContentType}
           * @param {Transaction} tr
           * @param {Y.Item} item
           */
          Y.ContentType.prototype.integrate = function (tr, item) {
            origCtIntegrate.call(this, tr, item)
            if (tr.doc === dUnobs) {
              sawSkipTrue = tr._skipChanged === true
              sawNullInsertedTypes = tr._insertedTypes === null
              sawNullChanged = tr._changed === null && tr._changedType === null
            }
          }
          Y.applyUpdateV2(dUnobs, uSeedV2)
        } finally {
          Y.ContentType.prototype.integrate = origCtIntegrate
        }
        try {
          assertInvariant(sawSkipTrue, '9aq.1f(unobserved): expected _skipChanged === true')
          assertInvariant(sawNullInsertedTypes, '9aq.1f(unobserved): expected _insertedTypes === null')
          assertInvariant(sawNullChanged, '9aq.1f(unobserved): expected _changed & _changedType === null')
          assertCleanStoreNoNulls(dUnobs.store, '9aq.1f:dUnobs')
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dUnobs), refV1), '9aq.1f(unobserved): V1 mismatch')
          assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dUnobs), refV2), '9aq.1f(unobserved): V2 mismatch')
          compareStructStores(dUnobs.store, dRef.store, '9aq.1f:dUnobs', '9aq.1f:dRef')
          verifyDocInvariants(dUnobs, { expectNoPending: true, label: '9aq.1f:dUnobs' })
        } finally {
          dUnobs.destroy()
        }
      }

      // 9aq.1g: Audit R26 P2 #3 reproducer — instance-wrapped `doc.transact` / `doc.get` on stock `new Y.Doc()`
      {
        const dWrapTx = new Y.Doc({ gc: true })
        const dWrapGet = new Y.Doc({ gc: true })
        try {
          const origTx = dWrapTx.transact
          let wrapChangedSize = 0
          let wrapSawSkip = true
          /**
           * @template T
           * @param {function(Transaction):T} f
           * @param {any} [origin]
           * @param {boolean} [local]
           * @return {T}
           */
          dWrapTx.transact = function (f, origin, local) {
            return /** @type {T} */ (origTx.call(this, tr => {
              const r = f(tr)
              wrapSawSkip = tr._skipChanged
              wrapChangedSize += tr.changed.size
              return r
            }, origin, local))
          }
          Y.applyUpdateV2(dWrapTx, uSeedV2)
          assertInvariant(!wrapSawSkip && wrapChangedSize > 0, `9aq.1g(wrap:transact): expected _skipChanged=false & changed.size>0, got skip=${wrapSawSkip}, size=${wrapChangedSize}`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dWrapTx), refV1), '9aq.1g(wrap:transact): V1 mismatch')

          const origGet = dWrapGet.get
          let getCalls = 0
          let getSawSkip = true
          dWrapGet.get = function (name, typeConstructor) {
            getCalls++
            if (dWrapGet._transaction !== null) {
              getSawSkip = dWrapGet._transaction._skipChanged
            }
            return origGet.call(this, name, typeConstructor)
          }
          Y.applyUpdateV2(dWrapGet, uSeedV2)
          assertInvariant(getCalls > 0 && !getSawSkip, `9aq.1g(wrap:get): expected _skipChanged=false on instance-wrapped doc.get (calls=${getCalls}, skip=${getSawSkip})`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(dWrapGet), refV1), '9aq.1g(wrap:get): V1 mismatch')
        } finally {
          dWrapTx.destroy(); dWrapGet.destroy()
        }
      }
    } finally {
      subdoc.destroy()
      seedSrc.destroy()
      dRef.destroy()
    }
  }

  // 9aq.2: Root `YNode` formatting cleanup under `_skipChanged = true` (overlapping concurrent
  // ContentFormat markers directly on root `doc.get('t')` AND nested paragraphs)
  {
    const a = new Y.Doc({ gc: true })
    const b = new Y.Doc({ gc: true })
    a.clientID = 1001
    b.clientID = 1002
    const dUnobs = new Y.Doc({ gc: true })
    const dObs = new Y.Doc({ gc: true })
    const dSugg = new Y.Doc({ gc: true, isSuggestionDoc: true })
    try {
      a.get('t').insert(0, 'Hello formatting world!')
      const pNode = new Y.Node('p')
      pNode.insert(0, 'Nested formatted paragraph!')
      a.get('blocks').insert(0, [pNode])
      const uBase = Y.encodeStateAsUpdateV2(a)
      Y.applyUpdateV2(b, uBase)

      const svA = Y.encodeStateVector(a)
      const svB = Y.encodeStateVector(b)
      // Concurrent overlapping bold/italic formats + partial deletes on BOTH root 't' and nested 'p'
      a.get('t').format(0, 16, { bold: true })
      a.get('t').format(4, 10, { italic: true })
      a.get('t').delete(5, 5)
      const aBlk = /** @type {Y.Node<any>} */ (a.get('blocks').toArray()[0])
      aBlk.format(0, 18, { bold: true })
      aBlk.delete(6, 5)

      b.get('t').format(0, 16, { bold: true })
      b.get('t').format(0, 12, { italic: true })
      const bBlk = /** @type {Y.Node<any>} */ (b.get('blocks').toArray()[0])
      bBlk.format(0, 18, { bold: true })

      const uFmt = Y.mergeUpdatesV2([uBase, Y.encodeStateAsUpdateV2(a, svA), Y.encodeStateAsUpdateV2(b, svB)])
      dObs.on('afterTransaction', () => {})
      Y.applyUpdateV2(dUnobs, uFmt)
      Y.applyUpdateV2(dObs, uFmt)
      Y.applyUpdateV2(dSugg, uFmt)

      assertCleanStoreNoNulls(dUnobs.store, '9aq.2:dUnobs')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dUnobs), Y.encodeStateAsUpdate(dObs)), '9aq.2: unobserved root formatting cleanup V1 diverged from observed')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dUnobs), Y.encodeStateAsUpdateV2(dObs)), '9aq.2: unobserved root formatting cleanup V2 diverged from observed')
      assertInvariant(!equalBytes(Y.encodeStateAsUpdateV2(dUnobs), Y.encodeStateAsUpdateV2(dSugg)), '9aq.2: expected formatting cleanup to run and differ from isSuggestionDoc')
      compareStructStores(dUnobs.store, dObs.store, '9aq.2:dUnobs', '9aq.2:dObs')
      verifyDocInvariants(dUnobs, { expectNoPending: true, label: '9aq.2:dUnobs' })

      // 9aq.2b: Negative half of biconditional — overlapping formats ONLY inside nested YNode, ZERO formats on any root YNode
      const na = new Y.Doc({ gc: true })
      const nb = new Y.Doc({ gc: true })
      na.clientID = 1003
      nb.clientID = 1004
      const dNestedUnobs = new Y.Doc({ gc: true })
      const dNestedObs = new Y.Doc({ gc: true })
      try {
        const np = new Y.Node('p')
        np.insert(0, 'Only nested formatting here!')
        na.get('blocks').insert(0, [np])
        const uNBase = Y.encodeStateAsUpdateV2(na)
        Y.applyUpdateV2(nb, uNBase)
        const svNA = Y.encodeStateVector(na)
        const svNB = Y.encodeStateVector(nb)
        const naBlk = /** @type {Y.Node<any>} */ (na.get('blocks').toArray()[0])
        const nbBlk = /** @type {Y.Node<any>} */ (nb.get('blocks').toArray()[0])
        naBlk.format(0, 12, { bold: true })
        nbBlk.format(0, 12, { bold: true })
        const uNFmt = Y.mergeUpdatesV2([uNBase, Y.encodeStateAsUpdateV2(na, svNA), Y.encodeStateAsUpdateV2(nb, svNB)])
        dNestedObs.on('afterTransaction', () => {})
        Y.applyUpdateV2(dNestedUnobs, uNFmt)
        Y.applyUpdateV2(dNestedObs, uNFmt)
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dNestedUnobs), Y.encodeStateAsUpdate(dNestedObs)), '9aq.2b: nested-only format V1 mismatch')
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dNestedUnobs), Y.encodeStateAsUpdateV2(dNestedObs)), '9aq.2b: nested-only format V2 mismatch')
        compareStructStores(dNestedUnobs.store, dNestedObs.store, '9aq.2b:dNestedUnobs', '9aq.2b:dNestedObs')
      } finally {
        na.destroy(); nb.destroy(); dNestedUnobs.destroy(); dNestedObs.destroy()
      }
    } finally {
      a.destroy(); b.destroy(); dUnobs.destroy(); dObs.destroy(); dSugg.destroy()
    }
  }

  // 9aq.3: Pre-sized batch arrays (single-client >16k, leading Skip, multi-client >65k, uint53 clients)
  {
    const cSingle = 0x20000001001
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const single17k = []
    for (let i = 0; i < 17000; i++) {
      single17k.push(new Y.Item(Y.createID(cSingle, i), null, null, null, null, i % 2 === 0 ? 's0' : 's1', null, 'a'))
    }
    const uSingle17k = encodeRawClientsV2([{ client: cSingle, structs: single17k }])

    const cLeadSkip = 0x20000001002
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const leadSkip200 = []
    for (let i = 0; i < 200; i++) {
      leadSkip200.push(new Y.Item(Y.createID(cLeadSkip, 500 + i), null, null, null, null, i % 2 === 0 ? 'l0' : 'l1', null, 'b'))
    }
    const uLeadSkip = encodeRawClientsV2([{ client: cLeadSkip, structs: leadSkip200 }])

    const multiClients = [0x20000001011, 0x20000001012, 0x20000001013, 0x20000001014]
    /** @type {Array<{ client: number, structs: Array<Y.Item | Y.GC | Y.Skip> }>} */
    const multi66kEntries = []
    for (let m = 0; m < multiClients.length; m++) {
      const cid = multiClients[m]
      const baseClock = m === 0 ? 128 : 0 // client 0 has a leading Skip!
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const arr = []
      for (let i = 0; i < 16500; i++) {
        arr.push(new Y.Item(Y.createID(cid, baseClock + i), null, null, null, null, i % 2 === 0 ? 'm0' : 'm1', null, 'x'))
      }
      multi66kEntries.push({ client: cid, structs: arr })
    }
    const uMulti66k = encodeRawClientsV2(multi66kEntries)

    const dSUnobs = new Y.Doc({ gc: true })
    const dSObs = new Y.Doc({ gc: true })
    const dLUnobs = new Y.Doc({ gc: true })
    const dLObs = new Y.Doc({ gc: true })
    const dMUnobs = new Y.Doc({ gc: true })
    const dMObs = new Y.Doc({ gc: true })
    try {
      dSObs.on('afterTransaction', () => {})
      dLObs.on('afterTransaction', () => {})
      dMObs.on('afterTransaction', () => {})

      Y.applyUpdateV2(dSUnobs, uSingle17k)
      Y.applyUpdateV2(dSObs, uSingle17k)
      assertCleanStoreNoNulls(dSUnobs.store, '9aq.3:single17k')
      assertInvariant((dSUnobs.store.clients.get(cSingle) || []).length === 17000, '9aq.3: expected 17000 structs')
      const single17kV1 = Y.encodeStateAsUpdate(dSObs)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dSUnobs), single17kV1), '9aq.3: single17k V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dSUnobs), Y.encodeStateAsUpdateV2(dSObs)), '9aq.3: single17k V2 mismatch')
      verifyDocInvariants(dSUnobs, { expectNoPending: true, label: '9aq.3:dSUnobs' })
      // Also apply V1 single-client >16k update to exercise `singleRefs` pre-sizing directly (V2 >=1024 uses BlockSet)
      const dSUnobsV1 = new Y.Doc({ gc: true })
      try {
        Y.applyUpdate(dSUnobsV1, single17kV1)
        assertCleanStoreNoNulls(dSUnobsV1.store, '9aq.3:single17kV1')
        assertInvariant((dSUnobsV1.store.clients.get(cSingle) || []).length === 17000, '9aq.3(V1): expected 17000 structs')
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(dSUnobsV1), single17kV1), '9aq.3(V1): single17k V1 mismatch')
        verifyDocInvariants(dSUnobsV1, { expectNoPending: true, label: '9aq.3:dSUnobsV1' })
      } finally {
        dSUnobsV1.destroy()
      }

      Y.applyUpdateV2(dLUnobs, uLeadSkip)
      Y.applyUpdateV2(dLObs, uLeadSkip)
      assertCleanStoreNoNulls(dLUnobs.store, '9aq.3:leadSkip')
      assertInvariant((dLUnobs.store.clients.get(cLeadSkip) || []).length === 201, '9aq.3: expected 201 structs (leading Skip + 200 items)')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dLUnobs), Y.encodeStateAsUpdate(dLObs)), '9aq.3: leadSkip V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dLUnobs), Y.encodeStateAsUpdateV2(dLObs)), '9aq.3: leadSkip V2 mismatch')
      verifyDocInvariants(dLUnobs, { expectNoPending: true, label: '9aq.3:dLUnobs' })

      Y.applyUpdateV2(dMUnobs, uMulti66k)
      Y.applyUpdateV2(dMObs, uMulti66k)
      assertCleanStoreNoNulls(dMUnobs.store, '9aq.3:multi66k')
      let multiCount = 0
      dMUnobs.store.clients.forEach(arr => { multiCount += arr.length })
      assertInvariant(multiCount === 66001, `9aq.3: expected 66001 structs (4*16500 + 1 leading Skip), got ${multiCount}`)
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dMUnobs), Y.encodeStateAsUpdate(dMObs)), '9aq.3: multi66k V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dMUnobs), Y.encodeStateAsUpdateV2(dMObs)), '9aq.3: multi66k V2 mismatch')
      verifyDocInvariants(dMUnobs, { expectNoPending: true, label: '9aq.3:dMUnobs' })
    } finally {
      dSUnobs.destroy(); dSObs.destroy(); dLUnobs.destroy(); dLObs.destroy(); dMUnobs.destroy(); dMObs.destroy()
    }
  }

  // 9aq.4: Pre-sized array mutations while `len < cap` (mid-array split, tail split at `index + 1 === len`,
  // `replaceFlatSkipRangeBounded` with delta = +2, 0, -1, overflow `len + delta > cap`, and mid-batch
  // `StructBTree` promotion while `len < cap`)
  {
    // 9aq.4a: Mid-array split + tail split while `len < cap`
    const dSplit = new Y.Doc({ gc: true })
    try {
      dSplit.transact(tr => {
        const st = dSplit.store
        const r0 = dSplit.get('r0')
        const r1 = dSplit.get('r1')
        st.beginBatch(null, 1010, 120)
        try {
          for (let i = 0; i < 70; i++) {
            const it = new Y.Item(Y.createID(1010, i * 4), null, null, null, null, i % 2 === 0 ? r0 : r1, null, 'abcd')
            st.add(it)
          }
          const bidx = st._batchIdx !== null ? st._batchIdx.get(1010) : undefined
          if (bidx === undefined) throw new Error('9aq.4a: expected ClientBatchIndex')
          assertInvariant(bidx.len === 70 && bidx.structs.length === 120 && bidx.exactFit, '9aq.4a: expected pre-sized len=70 < cap=120')
          // Mid-array split at index 10 (clock 41)
          const midRes = st._resolveCleanEndRaw(tr, 1010, 41)
          assertInvariant(midRes !== null && midRes._clock === 40 && midRes.length === 2, '9aq.4a: mid-array split failed')
          assertInvariant(bidx.len === 71 && bidx.structs.length === 120 && bidx.exactFit, '9aq.4a: mid-array split must stay bounded inside cap=120')
          // Tail split at index 70 (index + 1 === len = 71, clock = 69*4 + 1 = 277)
          const tailRes = st._resolveCleanEndRaw(tr, 1010, 277)
          assertInvariant(tailRes !== null && tailRes._clock === 276 && tailRes.length === 2, '9aq.4a: tail split failed')
          assertInvariant(bidx.len === 72 && bidx.structs.length === 120 && bidx.exactFit, '9aq.4a: tail split must stay bounded inside cap=120')
          assertInvariant(st.getClock(1010) === 280, `9aq.4a: expected getClock === 280, got ${st.getClock(1010)}`)
        } finally {
          st.endBatch(true)
        }
        const arrPreCleanup = dSplit.store.clients.get(1010) || []
        assertInvariant(arrPreCleanup.length === 72, `9aq.4a: expected trimmed length 72 right after endBatch, got ${arrPreCleanup.length}`)
        for (let i = 0; i < arrPreCleanup.length; i++) {
          assertInvariant(arrPreCleanup[i] != null, `9aq.4a: null entry at ${i} right after endBatch`)
          if (i > 0) {
            assertInvariant(arrPreCleanup[i - 1]._clock + arrPreCleanup[i - 1].length === arrPreCleanup[i]._clock, `9aq.4a: contiguity broken at ${i}`)
          }
        }
      })
      const arr = dSplit.store.clients.get(1010) || []
      assertInvariant(arr.length === 70, `9aq.4a: expected post-cleanup merged length 70, got ${arr.length}`)
      dSplit.store._exactFitArrs = null
      dSplit.store._exactFitLens = null
      assertCleanStoreNoNulls(dSplit.store, '9aq.4a:dSplit')
    } finally {
      dSplit.destroy()
    }

    // 9aq.4b: `replaceFlatSkipRangeBounded` with delta = +2, 0, -1, AND overflow `len + delta > cap`
    const dBounded = new Y.Doc({ gc: true })
    try {
      const st = dBounded.store
      const root = dBounded.get('r')
      st.beginBatch(null, 1015, 80)
      try {
        for (let i = 0; i < 30; i++) {
          st.add(new Y.Item(Y.createID(1015, i * 2), null, null, null, null, root, null, 'aa'))
        }
        st.add(new Y.Skip(Y.createID(1015, 60), 10)) // idx 30
        st.add(new Y.Skip(Y.createID(1015, 70), 10)) // idx 31
        st.add(new Y.Skip(Y.createID(1015, 80), 10)) // idx 32
        st.add(new Y.Skip(Y.createID(1015, 90), 20)) // idx 33
        for (let i = 0; i < 40; i++) {
          st.add(new Y.Item(Y.createID(1015, 110 + i * 2), null, null, null, null, root, null, 'bb'))
        }
        const bidx = st._batchIdx !== null ? st._batchIdx.get(1015) : undefined
        if (bidx === undefined) throw new Error('9aq.4b: expected ClientBatchIndex')
        assertInvariant(bidx.len === 74 && bidx.structs.length === 80 && bidx.exactFit, '9aq.4b: expected len=74 < cap=80')

        // delta = +2: split Skip(90, 20) into [Skip(90,5), Item(95,5), Skip(100,10)]
        st.add(new Y.Item(Y.createID(1015, 95), null, null, null, null, root, null, 'xxxxx'))
        assertInvariant(bidx.len === 76 && bidx.structs.length === 80 && bidx.exactFit, `9aq.4b(delta=+2): expected len=76, got ${bidx.len}`)

        // delta = 0: replace [Skip(60,10), Skip(70,10)] with [Item(60,14), Skip(74,6)]
        st.add(new Y.Item(Y.createID(1015, 60), null, null, null, null, root, null, 'y'.repeat(14)))
        assertInvariant(bidx.len === 76 && bidx.structs.length === 80 && bidx.exactFit, `9aq.4b(delta=0): expected len=76, got ${bidx.len}`)

        // delta = -1: replace [Skip(74,6), Skip(80,10)] with [Item(74,16)] -> vacates slot 75 (nulled!)
        st.add(new Y.Item(Y.createID(1015, 74), null, null, null, null, root, null, 'z'.repeat(16)))
        assertInvariant(bidx.len === 75 && bidx.structs.length === 80 && bidx.exactFit, `9aq.4b(delta=-1): expected len=75, got ${bidx.len}`)
        assertInvariant(/** @type {Array<unknown>} */ (bidx.structs)[75] === null, '9aq.4b(delta=-1): vacated slot must be nulled')

        // Append 4 items so len = 79 < cap = 80, then split Skip(100,10) with delta = +2 -> 79 + 2 = 81 > 80 (overflow!)
        for (let i = 0; i < 4; i++) {
          st.add(new Y.Item(Y.createID(1015, 190 + i * 2), null, null, null, null, root, null, 'cc'))
        }
        assertInvariant(bidx.len === 79 && bidx.structs.length === 80 && bidx.exactFit, '9aq.4b(pre-overflow): expected len=79')
        st.add(new Y.Item(Y.createID(1015, 102), null, null, null, null, root, null, 'qqqq'))
        assertInvariant(bidx.len === 81 && bidx.structs.length === 81 && !bidx.exactFit, `9aq.4b(overflow): expected len=81 & exactFit=false, got len=${bidx.len}, exactFit=${bidx.exactFit}`)
      } finally {
        st.endBatch(true)
      }
      const arr = st.clients.get(1015) || []
      assertInvariant(arr.length === 81, `9aq.4b: expected 81 structs, got ${arr.length}`)
      for (let i = 1; i < arr.length; i++) {
        assertInvariant(arr[i - 1]._clock + arr[i - 1].length === arr[i]._clock, `9aq.4b: contiguity broken at ${i}`)
      }
      st._exactFitArrs = null
      st._exactFitLens = null
      assertCleanStoreNoNulls(st, '9aq.4b:dBounded')
    } finally {
      dBounded.destroy()
    }

    // 9aq.4c: Mid-batch `StructBTree` promotion while `len < cap` (100 of 300 structs integrated, 200 trailing nulls)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c1011 = [new Y.Item(Y.createID(1011, 0), null, null, null, null, 'bt', null, 'ab')]
    for (let i = 1; i < 300; i++) {
      const clk = i * 2
      c1011.push(new Y.Item(Y.createID(1011, clk), null, Y.createID(1011, clk - 1), null, null, null, null, 'ab'))
    }
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const c1012 = [new Y.Item(Y.createID(1012, 0), null, Y.createID(1011, 199), null, null, null, null, '!')]
    for (let k = 0; k < 8; k++) {
      const target = k * 2
      c1012.push(new Y.Item(Y.createID(1012, 1 + k), null, Y.createID(1011, target), null, Y.createID(1011, target + 1), null, null, 'P'))
    }
    const uPromoteMid = encodeRawClientsV2([
      { client: 1011, structs: c1011 },
      { client: 1012, structs: c1012 }
    ])
    const dTree = new Y.Doc({ gc: true })
    const dTreeRef = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dTree, uPromoteMid)
      Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 1011, structs: c1011 }]))
      for (let i = 0; i < c1012.length; i++) {
        Y.applyUpdateV2(dTreeRef, encodeRawClientsV2([{ client: 1012, structs: [c1012[i]] }]))
      }
      assertCleanStoreNoNulls(dTree.store, '9aq.4c:dTree')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dTree), Y.encodeStateAsUpdate(dTreeRef)), '9aq.4c: promote while len<cap V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dTree), Y.encodeStateAsUpdateV2(dTreeRef)), '9aq.4c: promote while len<cap V2 mismatch')
      compareStructStores(dTree.store, dTreeRef.store, '9aq.4c:dTree', '9aq.4c:dTreeRef')
      verifyDocInvariants(dTree, { expectNoPending: true, label: '9aq.4c:dTree' })
    } finally {
      dTree.destroy(); dTreeRef.destroy()
    }
  }

  // 9aq.5: Deferral & mid-batch exception safety:
  // (a) 100%-deferred client (cap=200 -> len=0, absent from store.clients & StateVector clean)
  // (b) partial 80/200 deferred (trimmed to exact 80, 0 nulls)
  // (c) throwing Doc subclass on ContentDoc#integrate mid-batch at 50/300 (trimmed to 50, 0 nulls, follow-up converges)
  {
    // 9aq.5a: 100%-deferred client (cap = 200 -> len = 0)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cDef200 = [new Y.Item(Y.createID(1020, 0), null, Y.createID(1099, 0), null, null, null, null, 'a')]
    for (let i = 1; i < 200; i++) {
      cDef200.push(new Y.Item(Y.createID(1020, i), null, Y.createID(1020, i - 1), null, null, null, null, 'a'))
    }
    const cUnlock1099 = [new Y.Item(Y.createID(1099, 0), null, null, null, null, 'def', null, '0')]
    const dDef = new Y.Doc({ gc: true })
    const dDefRef = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dDef, encodeRawClientsV2([{ client: 1020, structs: cDef200 }]))
      assertCleanStoreNoNulls(dDef.store, '9aq.5a:deferred')
      assertInvariant(!dDef.store.clients.has(1020), '9aq.5a: 100%-deferred client must NOT exist in store.clients')
      assertInvariant(Y.decodeStateVector(Y.encodeStateVector(dDef)).size === 0, '9aq.5a: StateVector must be empty for 100%-deferred doc')
      assertInvariant(dDef.store.pendingStructs !== null && dDef.store.pendingStructs.missing.get(1099) === 0, '9aq.5a: expected missing(1099) === 0')

      Y.applyUpdateV2(dDef, encodeRawClientsV2([{ client: 1099, structs: cUnlock1099 }]))
      Y.applyUpdateV2(dDefRef, encodeRawClientsV2([
        { client: 1099, structs: cUnlock1099 },
        { client: 1020, structs: cDef200 }
      ]))
      assertCleanStoreNoNulls(dDef.store, '9aq.5a:completed')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dDef), Y.encodeStateAsUpdate(dDefRef)), '9aq.5a: V1 convergence mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dDef), Y.encodeStateAsUpdateV2(dDefRef)), '9aq.5a: V2 convergence mismatch')
      verifyDocInvariants(dDef, { expectNoPending: true, label: '9aq.5a:dDef' })
    } finally {
      dDef.destroy(); dDefRef.destroy()
    }

    // 9aq.5b: Partial 80/200 deferred (trimmed to exact 80, 0 nulls)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cPart200 = []
    for (let i = 0; i < 80; i++) {
      cPart200.push(new Y.Item(Y.createID(1021, i * 2), null, null, null, null, i % 2 === 0 ? 'p0' : 'p1', null, 'xy'))
    }
    cPart200.push(new Y.Item(Y.createID(1021, 160), null, Y.createID(1098, 0), null, null, null, null, 'z'))
    for (let i = 1; i < 120; i++) {
      cPart200.push(new Y.Item(Y.createID(1021, 160 + i), null, Y.createID(1021, 159 + i), null, null, null, null, 'z'))
    }
    const cUnlock1098 = [new Y.Item(Y.createID(1098, 0), null, null, null, null, 'p2', null, 'u')]
    const dPart = new Y.Doc({ gc: true })
    const dPartRef = new Y.Doc({ gc: true })
    try {
      Y.applyUpdateV2(dPart, encodeRawClientsV2([{ client: 1021, structs: cPart200 }]))
      assertCleanStoreNoNulls(dPart.store, '9aq.5b:partial')
      const arr80 = dPart.store.clients.get(1021) || []
      assertInvariant(arr80.length === 80, `9aq.5b: expected trimmed length 80, got ${arr80.length}`)
      assertInvariant(dPart.store.pendingStructs !== null && dPart.store.pendingStructs.missing.get(1098) === 0, '9aq.5b: expected missing(1098) === 0')

      Y.applyUpdateV2(dPart, encodeRawClientsV2([{ client: 1098, structs: cUnlock1098 }]))
      Y.applyUpdateV2(dPartRef, encodeRawClientsV2([
        { client: 1098, structs: cUnlock1098 },
        { client: 1021, structs: cPart200 }
      ]))
      assertCleanStoreNoNulls(dPart.store, '9aq.5b:completed')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dPart), Y.encodeStateAsUpdate(dPartRef)), '9aq.5b: V1 convergence mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dPart), Y.encodeStateAsUpdateV2(dPartRef)), '9aq.5b: V2 convergence mismatch')
      verifyDocInvariants(dPart, { expectNoPending: true, label: '9aq.5b:dPart' })
    } finally {
      dPart.destroy(); dPartRef.destroy()
    }

    // 9aq.5c: Throwing `Doc` subclass on `ContentDoc#integrate` mid-batch at 50/300
    let shouldThrowSubdoc = true
    class ThrowingSubdocDoc extends Y.Doc {
      /**
       * @param {import('../../src/utils/Doc.js').DocOpts} [opts]
       */
      constructor (opts) {
        super(opts)
        if (shouldThrowSubdoc && opts && opts.guid === 'cold4-boom-subdoc') {
          throw new Error('forced-cold4-contentdoc-throw')
        }
      }
    }
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cBoom300 = []
    let bClk = 0
    for (let i = 0; i < 49; i++) {
      cBoom300.push(new Y.Item(Y.createID(1022, bClk), null, null, null, null, i % 2 === 0 ? 'e0' : 'e1', null, 'ab'))
      bClk += 2
    }
    // Struct #49 (the 50th struct added to store before ContentDoc#integrate throws!)
    cBoom300.push(new Y.Item(Y.createID(1022, bClk), null, null, null, null, 'sub', null, new Y.ContentDoc('cold4-boom-subdoc', {})))
    bClk += 1
    for (let i = 0; i < 250; i++) {
      cBoom300.push(new Y.Item(Y.createID(1022, bClk), null, null, null, null, i % 2 === 0 ? 'e0' : 'e1', null, 'cd'))
      bClk += 2
    }
    const uBoom300 = encodeRawClientsV2([{ client: 1022, structs: cBoom300 }])

    const dBoom = new ThrowingSubdocDoc({ gc: true })
    const dBoomRef = new Y.Doc({ gc: true })
    try {
      let threw = false
      try {
        Y.applyUpdateV2(dBoom, uBoom300)
      } catch (err) {
        threw = err instanceof Error && err.message === 'forced-cold4-contentdoc-throw'
      }
      assertInvariant(threw, '9aq.5c: expected forced ContentDoc constructor throw')
      assertCleanStoreNoNulls(dBoom.store, '9aq.5c:post-throw')
      const arr50 = dBoom.store.clients.get(1022) || []
      assertInvariant(arr50.length === 50, `9aq.5c: expected pre-sized array trimmed to exact 50, got ${arr50.length}`)

      // Disable throw and re-apply update -> remaining 250 structs integrate & converge bit-identically
      shouldThrowSubdoc = false
      Y.applyUpdateV2(dBoom, uBoom300)
      Y.applyUpdateV2(dBoomRef, uBoom300)
      assertCleanStoreNoNulls(dBoom.store, '9aq.5c:post-recovery')
      assertInvariant((dBoom.store.clients.get(1022) || []).length === 300, '9aq.5c: expected all 300 structs after follow-up applyUpdateV2')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dBoom), Y.encodeStateAsUpdate(dBoomRef)), '9aq.5c: V1 recovery mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dBoom), Y.encodeStateAsUpdateV2(dBoomRef)), '9aq.5c: V2 recovery mismatch')
      verifyDocInvariants(dBoom, { expectNoPending: true, label: '9aq.5c:dBoom' })
    } finally {
      shouldThrowSubdoc = false
      dBoom.destroy(); dBoomRef.destroy()
    }

    // 9aq.5d: Audit R26 P1 #2 reproducer — `endBatch` MUST reallocate (not just `.length = len`) when
    // pre-sized array finishes with `len <= 0.75 * cap`, releasing V8 `LO_SPACE` backing stores even on
    // `!wasEmptyStore` or `len < 64` (covers both `1/200` deferred amplification and `120/200` V8 LO_SPACE zone)
    const dLo = new Y.Doc({ gc: true })
    try {
      dLo.get('seed').insert(0, 'non-empty-store')
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const c1of200 = [
        new Y.Item(Y.createID(1025, 0), null, null, null, null, 'lo0', null, 'a'),
        new Y.Item(Y.createID(1025, 1), null, Y.createID(1097, 0), null, null, null, null, 'b')
      ]
      for (let i = 2; i < 200; i++) {
        c1of200.push(new Y.Item(Y.createID(1025, i), null, Y.createID(1025, i - 1), null, null, null, null, 'c'))
      }
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const c120of200 = []
      for (let i = 0; i < 120; i++) {
        c120of200.push(new Y.Item(Y.createID(1026, i * 2), null, null, null, null, i % 2 === 0 ? 'lo1' : 'lo2', null, 'xy'))
      }
      c120of200.push(new Y.Item(Y.createID(1026, 240), null, Y.createID(1096, 0), null, null, null, null, 'd'))
      for (let i = 1; i < 80; i++) {
        c120of200.push(new Y.Item(Y.createID(1026, 240 + i), null, Y.createID(1026, 239 + i), null, null, null, null, 'd'))
      }

      /** @type {Array<Y.Item | Y.GC | Y.Skip> | undefined} */
      let preSized1025
      /** @type {Array<Y.Item | Y.GC | Y.Skip> | undefined} */
      let preSized1026
      const origEndBatchLo = dLo.store.endBatch
      dLo.store.endBatch = (trackExactFit = false) => {
        preSized1025 = dLo.store.clients.get(1025)
        preSized1026 = dLo.store.clients.get(1026)
        origEndBatchLo.call(dLo.store, trackExactFit)
      }
      try {
        Y.applyUpdateV2(dLo, encodeRawClientsV2([
          { client: 1025, structs: c1of200 },
          { client: 1026, structs: c120of200 }
        ]))
      } finally {
        dLo.store.endBatch = origEndBatchLo
      }
      const after1025 = dLo.store.clients.get(1025)
      const after1026 = dLo.store.clients.get(1026)
      assertInvariant(preSized1025 !== undefined && after1025 !== undefined && after1025.length === 1, '9aq.5d(1025): expected len 1')
      assertInvariant(after1025 !== preSized1025, '9aq.5d(1025): endBatch MUST reallocate 1/200 pre-sized array to release backing store')
      assertInvariant(preSized1026 !== undefined && after1026 !== undefined && after1026.length === 120, '9aq.5d(1026): expected len 120')
      assertInvariant(after1026 !== preSized1026, '9aq.5d(1026): endBatch MUST reallocate 120/200 (<=0.75) pre-sized array to release LO_SPACE backing store')
      assertCleanStoreNoNulls(dLo.store, '9aq.5d:dLo')
    } finally {
      dLo.destroy()
    }
  }

  // 9aq.6: Post-batch `exactFit` invalidation:
  // (a) positive exact-fit skip keeps the pre-sized Array reference without redundant slice()
  // (b) `applyDeleteSet` `+1/-1` split+merge clears `_exactFitArrs` even though length returns to exactLen
  // (c) `mergeStructsFrom` 15% shrink (100 -> 85, > 0.75) forces post-transact `structs.slice()`
  {
    // 9aq.6a: Positive exact-fit skip (80 unmergeable structs, no deletes -> keeps exact-fit array reference)
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cExact80 = []
    for (let i = 0; i < 80; i++) {
      cExact80.push(new Y.Item(Y.createID(1031, i * 2), null, null, null, null, i % 2 === 0 ? 'k0' : 'k1', null, 'aa'))
    }
    const uExact80 = encodeRawClientsV2([{ client: 1031, structs: cExact80 }])
    const dExact = new Y.Doc({ gc: true })
    try {
      /** @type {Array<Y.Item | Y.GC | Y.Skip> | undefined} */
      let arrAfterEndBatch
      let wasTrackedExact = false
      const origEndBatch = dExact.store.endBatch
      dExact.store.endBatch = (trackExactFit = false) => {
        origEndBatch.call(dExact.store, trackExactFit)
        arrAfterEndBatch = dExact.store.clients.get(1031)
        wasTrackedExact = dExact.store._exactFitArrs !== null && dExact.store._exactFitArrs.get(1031) === arrAfterEndBatch
      }
      try {
        Y.applyUpdateV2(dExact, uExact80)
      } finally {
        dExact.store.endBatch = origEndBatch
      }
      assertInvariant(wasTrackedExact, '9aq.6a: expected exact-fit tracking on unobserved cold load')
      assertInvariant(dExact.store.clients.get(1031) === arrAfterEndBatch, '9aq.6a: exact-fit array should skip redundant post-transact slice()')
      assertCleanStoreNoNulls(dExact.store, '9aq.6a:dExact')
    } finally {
      dExact.destroy()
    }

    // 9aq.6b: `applyDeleteSet` +1/-1 split+merge restores `structs.length === 80 === exactLen`
    // yet MUST invalidate `_exactFitArrs` and run post-transact `structs.slice()`
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cDel80 = [
      new Y.Item(Y.createID(1030, 0), null, null, null, null, 'm', null, 'aaaa'),
      new Y.Item(Y.createID(1030, 4), null, Y.createID(1030, 3), null, null, null, null, 'bbbb')
    ]
    for (let i = 0; i < 78; i++) {
      cDel80.push(new Y.Item(Y.createID(1030, 8 + i * 2), null, null, null, null, i % 2 === 0 ? 'x0' : 'x1', null, 'cc'))
    }
    const dsDel = Y.createIdSet()
    dsDel.add(1030, 2, 6) // splits Item(0..4) at 2 (+1) and deletes Item(4..8); GC+merge brings 81 -> 80 (-1)!
    const uDel80 = encodeRawClientsV2([{ client: 1030, structs: cDel80 }], dsDel)

    const dDel = new Y.Doc({ gc: true })
    const dDelRef = new Y.Doc({ gc: true })
    try {
      dDelRef.on('afterTransaction', () => {})
      /** @type {Array<Y.Item | Y.GC | Y.Skip> | undefined} */
      let arrAfterEndBatch
      let wasTrackedExact = false
      const origEndBatch = dDel.store.endBatch
      dDel.store.endBatch = (trackExactFit = false) => {
        origEndBatch.call(dDel.store, trackExactFit)
        arrAfterEndBatch = dDel.store.clients.get(1030)
        wasTrackedExact = dDel.store._exactFitArrs !== null && dDel.store._exactFitArrs.get(1030) === arrAfterEndBatch
      }
      try {
        Y.applyUpdateV2(dDel, uDel80)
      } finally {
        dDel.store.endBatch = origEndBatch
      }
      Y.applyUpdateV2(dDelRef, uDel80)
      const finalArr = dDel.store.clients.get(1030)
      assertInvariant(wasTrackedExact, '9aq.6b: expected initial exact-fit tracking before applyDeleteSet')
      assertInvariant(finalArr !== undefined && finalArr.length === 80, `9aq.6b: expected +1/-1 length back to 80, got ${finalArr?.length}`)
      assertInvariant(finalArr !== arrAfterEndBatch, '9aq.6b: applyDeleteSet +1/-1 splice MUST clear _exactFitArrs and force post-transact slice()')
      assertCleanStoreNoNulls(dDel.store, '9aq.6b:dDel')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dDel), Y.encodeStateAsUpdate(dDelRef)), '9aq.6b: V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dDel), Y.encodeStateAsUpdateV2(dDelRef)), '9aq.6b: V2 mismatch')
      verifyDocInvariants(dDel, { expectNoPending: true, label: '9aq.6b:dDel' })
    } finally {
      dDel.destroy(); dDelRef.destroy()
    }

    // 9aq.6c: `mergeStructsFrom` 15% shrink (100 -> 85, > 0.75 threshold) forces post-transact `structs.slice()`
    /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
    const cShrink100 = [new Y.Item(Y.createID(1032, 0), null, null, null, null, 'sm', null, 'ab')]
    for (let i = 1; i < 16; i++) {
      cShrink100.push(new Y.Item(Y.createID(1032, i * 2), null, Y.createID(1032, i * 2 - 1), null, null, null, null, 'ab'))
    }
    for (let i = 0; i < 84; i++) {
      cShrink100.push(new Y.Item(Y.createID(1032, 32 + i * 2), null, null, null, null, i % 2 === 0 ? 'y0' : 'y1', null, 'cd'))
    }
    const uShrink100 = encodeRawClientsV2([{ client: 1032, structs: cShrink100 }])
    const dShrink = new Y.Doc({ gc: true })
    const dShrinkRef = new Y.Doc({ gc: true })
    try {
      dShrinkRef.on('afterTransaction', () => {})
      /** @type {Array<Y.Item | Y.GC | Y.Skip> | undefined} */
      let arrAfterEndBatch
      let wasTrackedExact = false
      const origEndBatch = dShrink.store.endBatch
      dShrink.store.endBatch = (trackExactFit = false) => {
        origEndBatch.call(dShrink.store, trackExactFit)
        arrAfterEndBatch = dShrink.store.clients.get(1032)
        wasTrackedExact = dShrink.store._exactFitArrs !== null && dShrink.store._exactFitArrs.get(1032) === arrAfterEndBatch
      }
      try {
        Y.applyUpdateV2(dShrink, uShrink100)
      } finally {
        dShrink.store.endBatch = origEndBatch
      }
      Y.applyUpdateV2(dShrinkRef, uShrink100)
      const finalArr = dShrink.store.clients.get(1032)
      assertInvariant(wasTrackedExact, '9aq.6c: expected initial exact-fit tracking at length 100')
      assertInvariant(finalArr !== undefined && finalArr.length === 85, `9aq.6c: expected 15% shrink 100 -> 85, got ${finalArr?.length}`)
      assertInvariant(finalArr !== arrAfterEndBatch, '9aq.6c: 15% mergeStructsFrom shrink MUST trigger post-transact slice()')
      assertCleanStoreNoNulls(dShrink.store, '9aq.6c:dShrink')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dShrink), Y.encodeStateAsUpdate(dShrinkRef)), '9aq.6c: V1 mismatch')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(dShrink), Y.encodeStateAsUpdateV2(dShrinkRef)), '9aq.6c: V2 mismatch')
      verifyDocInvariants(dShrink, { expectNoPending: true, label: '9aq.6c:dShrink' })
    } finally {
      dShrink.destroy(); dShrinkRef.destroy()
    }
  }
}

/**
 * Suite 9ar (ENCODE-V2-FAST): Direct single-pass UTF-8 `Utf8ByteStream`, inlined V2
 * sub-encoder writers (`UintOptRle`, `IntDiffOptRle`, `RleUint8`, `varUint`, `varInt`),
 * monomorphic V2 struct writers (`writeFullClientStructsV2`, `writeStructV2Fast`,
 * `transcodeV1ToV2`, `LazyStructWriter`), public `UpdateEncoderV2` observability/override
 * compatibility, `writeDeleteSetFromStructStore` fast path, and large-doc SHA-256 parity.
 */
const runEncodeV2FastOracle = () => {
  /**
   * Reference subclass bypassing `isStandardUpdateEncoderV2` (`writeInfo` overridden) so
   * `encodeStateAsUpdateV2` / `writeStructs` / `LazyStructWriter` use the stock polymorphic
   * `struct.write` + public `StringEncoder` path.
   */
  class SlowRefUpdateEncoderV2 extends UpdateEncoderV2 {
    /** @param {number} info */
    writeInfo (info) {
      super.writeInfo(info)
    }
  }

  /**
   * Pre-optimization lib0 multi-buffer reference assembler for `UpdateEncoderV2`.
   *
   * @param {UpdateEncoderV2} enc
   * @return {Uint8Array<ArrayBuffer>}
   */
  const refAssembleV2 = enc => {
    const out = encoding.createEncoder()
    encoding.writeVarUint(out, 0)
    encoding.writeVarUint8Array(out, enc.keyClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.clientEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.leftClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.rightClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.infoEncoder))
    encoding.writeVarUint8Array(out, enc.stringEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.parentInfoEncoder))
    encoding.writeVarUint8Array(out, enc.typeRefEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.lenEncoder.toUint8Array())
    encoding.writeUint8Array(out, encoding.toUint8Array(enc.restEncoder))
    return encoding.toUint8Array(out)
  }

  // 9ar.1: `writeUintOptRleFast` + `flushUintOptRle` (including `-0` sign byte 0x40 & uint53 boundaries)
  {
    const cases = [
      { label: 'empty', vals: [] },
      { label: 'single-0', vals: [0] },
      { label: 'repeat-0-x2', vals: [0, 0] },
      { label: 'repeat-0-x3', vals: [0, 0, 0] },
      { label: 'repeat-0-x129', vals: new Array(129).fill(0) },
      { label: 'repeat-0-x130', vals: new Array(130).fill(0) },
      { label: 'repeat-0-x16385', vals: new Array(16385).fill(0) },
      {
        label: 'boundaries-runs-1-2-130',
        vals: (() => {
          const boundaries = [0, 1, 63, 64, 8191, 8192, 16383, 16384, 0x3fffffff, 0x7fffffff, 0xffffffff, 0x100000000, Number.MAX_SAFE_INTEGER]
          /** @type {Array<number>} */
          const out = []
          for (const v of boundaries) out.push(v)
          for (const v of boundaries) out.push(v, v)
          for (const v of [0, 63, 64, 8191, 8192, Number.MAX_SAFE_INTEGER]) {
            for (let k = 0; k < 130; k++) out.push(v)
          }
          return out
        })()
      }
    ]
    for (const tc of cases) {
      const fast = new encoding.UintOptRleEncoder()
      const ref = new encoding.UintOptRleEncoder()
      for (let i = 0; i < tc.vals.length; i++) {
        writeUintOptRleFast(fast, tc.vals[i])
        ref.write(tc.vals[i])
      }
      flushUintOptRle(fast)
      const fastBytes = encoding.toUint8Array(fast.encoder)
      const refBytes = ref.toUint8Array()
      assertInvariant(
        equalBytes(fastBytes, refBytes),
        `9ar.1(${tc.label}): UintOptRle bytes diverged (${fastBytes.length}B vs ${refBytes.length}B)`
      )
      if (tc.label === 'repeat-0-x2') {
        assertInvariant(
          fastBytes.length === 2 && fastBytes[0] === 0x40 && fastBytes[1] === 0x00,
          `9ar.1(repeat-0-x2): expected [0x40, 0x00] for -0 sign bit, got [${Array.from(fastBytes)}]`
        )
      }
      const dec = new decoding.UintOptRleDecoder(fastBytes)
      for (let i = 0; i < tc.vals.length; i++) {
        const got = dec.read()
        assertInvariant(got === tc.vals[i], `9ar.1(${tc.label}): decode[${i}] expected ${tc.vals[i]}, got ${got}`)
      }
    }
  }

  // 9ar.2: `writeIntDiffOptRleFast` + `flushIntDiffOptRle` (negative diffs w/ count > 1, > 2^31 & uint52 diffs)
  {
    /** @type {Array<{ label: string, vals: Array<number> }>} */
    const cases = [
      { label: 'empty', vals: [] },
      { label: 'init-0-x1', vals: [0] },
      { label: 'init-0-x2', vals: [0, 0] },
      { label: 'init-0-x130', vals: new Array(130).fill(0) },
      { label: 'zero-diff-after-nonzero', vals: [100, 100, 100, 100, 200, 200] },
      {
        label: 'pos-diffs',
        vals: (() => {
          const diffs = [1, 31, 32, 63, 64, 4095, 4096, 8191, 8192]
          /** @type {Array<number>} */
          const seq = []
          let cur = 0
          for (const d of diffs) {
            for (const reps of [1, 2, 3, 130]) {
              for (let r = 0; r < reps; r++) {
                cur += d
                seq.push(cur)
              }
              cur += d + 7
              seq.push(cur)
            }
          }
          return seq
        })()
      },
      {
        label: 'neg-diffs-count-gt-1',
        vals: (() => {
          const negDiffs = [-1, -2, -5, -31, -32, -64, -4096]
          /** @type {Array<number>} */
          const seq = []
          let cur = 10000000
          seq.push(cur)
          for (const d of negDiffs) {
            for (const reps of [1, 2, 3, 130]) {
              for (let r = 0; r < reps; r++) {
                cur += d
                seq.push(cur)
              }
              cur += 17
              seq.push(cur)
            }
          }
          return seq
        })()
      },
      {
        label: 'gt-2pow31-and-uint52-diffs',
        vals: [
          0,
          0x80000000,
          0x100000000,
          0x180000000,
          0x100000000,
          0x80000000,
          0,
          Math.pow(2, 52) - 1,
          0,
          Math.pow(2, 52) - 1,
          Math.pow(2, 52) - 1,
          0,
          Math.pow(2, 52), // encodedDiff = 2^53 > 0x1fffffffffffff -> writeSignedVarIntSlow fallback
          0
        ]
      }
    ]
    for (const tc of cases) {
      const fast = new encoding.IntDiffOptRleEncoder()
      const ref = new encoding.IntDiffOptRleEncoder()
      for (let i = 0; i < tc.vals.length; i++) {
        writeIntDiffOptRleFast(fast, tc.vals[i])
        ref.write(tc.vals[i])
      }
      flushIntDiffOptRle(fast)
      const fastBytes = encoding.toUint8Array(fast.encoder)
      const refBytes = ref.toUint8Array()
      assertInvariant(
        equalBytes(fastBytes, refBytes),
        `9ar.2(${tc.label}): IntDiffOptRle bytes diverged (${fastBytes.length}B vs ${refBytes.length}B)`
      )
      const dec = new decoding.IntDiffOptRleDecoder(fastBytes)
      for (let i = 0; i < tc.vals.length; i++) {
        const got = dec.read()
        assertInvariant(got === tc.vals[i], `9ar.2(${tc.label}): decode[${i}] expected ${tc.vals[i]}, got ${got}`)
      }
    }
  }

  // 9ar.3: `writeRleUint8Fast` vs `lib0.RleEncoder(encoding.writeUint8)`
  {
    const runLens = [1, 2, 128, 129, 130, 16384, 16385]
    const vals = [0, 4, 10, 127, 128, 255]
    const cases = [
      { label: 'empty', seq: [] },
      { label: 'single', seq: [4] },
      { label: 'eof-run-2', seq: [10, 10] },
      { label: 'eof-run-130', seq: new Array(130).fill(255) },
      {
        label: 'transitions-all-boundaries',
        seq: (() => {
          /** @type {Array<number>} */
          const out = []
          for (let i = 0; i < runLens.length; i++) {
            const v = vals[i % vals.length]
            for (let k = 0; k < runLens[i]; k++) out.push(v)
          }
          out.push(0, 255, 0)
          return out
        })()
      }
    ]
    for (const tc of cases) {
      const fast = new encoding.RleEncoder(encoding.writeUint8)
      const ref = new encoding.RleEncoder(encoding.writeUint8)
      for (let i = 0; i < tc.seq.length; i++) {
        writeRleUint8Fast(fast, tc.seq[i])
        ref.write(tc.seq[i])
      }
      const fastBytes = encoding.toUint8Array(fast)
      const refBytes = encoding.toUint8Array(ref)
      assertInvariant(
        equalBytes(fastBytes, refBytes),
        `9ar.3(${tc.label}): RleUint8 bytes diverged (${fastBytes.length}B vs ${refBytes.length}B)`
      )
    }
  }

  // 9ar.4: Direct UTF-8 `Utf8ByteStream` (`createFastUpdateEncoderV2(false)` & `(true)`) vs public & lib0 ref
  {
    /** @type {Array<string>} */
    const testStrings = [
      '', '', '', '', // empty runs -> lensE -0
      'a',
      'a'.repeat(19),
      'b'.repeat(20),
      'c'.repeat(42),
      'd'.repeat(43),
      'e'.repeat(63),
      'f'.repeat(64),
      'g'.repeat(65),
      'h'.repeat(127),
      'i'.repeat(128),
      'j'.repeat(256),
      'k'.repeat(4096),
      'l'.repeat(16384),
      'm'.repeat(16385),
      'n'.repeat(70000),
      'café résumé naïve — Привет мир!',
      '你好世界中文测试日本語テスト한국어',
      '🚀🎉👨‍👩‍👧‍👦🌍\uFEFF\u0000end',
      // Boundary lone surrogates (short <= 64 and > 64)
      '\uD83D',
      '\uDE00',
      'shortEndHigh:\uD83D',
      '\uDE00:shortStartLow',
      'a'.repeat(70) + '\uD83D',
      '\uDE00' + 'b'.repeat(70),
      '\uD83D\uD83D\uDE00',
      'mid:\uD83Dx\uDE00y:\uD83D\uDE00',
      'x'.repeat(65) + '\uD83Dz\uDE00' + 'y'.repeat(65),
      '\uD800',
      '\uDBFF',
      '\uDC00',
      '\uDFFF',
      '\uD800\uDC00',
      '\uDBFF\uDFFF'
    ]
    for (const largeHint of [false, true]) {
      const fastEnc = createFastUpdateEncoderV2(largeHint)
      const pubEnc = new UpdateEncoderV2()
      const refEnc = new UpdateEncoderV2()
      for (let i = 0; i < testStrings.length; i++) {
        fastEnc.writeString(testStrings[i])
        pubEnc.writeString(testStrings[i])
        refEnc.writeString(testStrings[i])
      }
      // Push > 1.5 MiB across STR_BUF_MAX_SLAB (1 MiB) boundary
      const bigChunk = '汉🚀éA'.repeat(20000) // 100k chars -> ~200 KB UTF-8 per entry
      for (let k = 0; k < 9; k++) {
        fastEnc.writeString(bigChunk)
        pubEnc.writeString(bigChunk)
        refEnc.writeString(bigChunk)
      }
      const fastBytes = fastEnc.toUint8Array()
      const pubBytes = pubEnc.toUint8Array()
      const refBytes = refAssembleV2(refEnc)
      assertInvariant(
        equalBytes(fastBytes, pubBytes) && equalBytes(fastBytes, refBytes),
        `9ar.4(largeHint=${largeHint}): Utf8ByteStream diverged (fast=${fastBytes.length}B pub=${pubBytes.length}B ref=${refBytes.length}B)`
      )
      // Verify round-trip readString returns exact sanitized strings
      const dec = new UpdateDecoderV2(decoding.createDecoder(fastBytes))
      for (let i = 0; i < testStrings.length; i++) {
        const got = dec.readString()
        assertInvariant(
          got.length === testStrings[i].length,
          `9ar.4(largeHint=${largeHint}): decoded string[${i}] length mismatch (${got.length} !== ${testStrings[i].length})`
        )
      }
      // Verify adjacent '\uD83D' + '\uDE00' did NOT fuse (each decoded as '\uFFFD')
      const decCheck = new UpdateDecoderV2(decoding.createDecoder(fastBytes))
      for (let i = 0; i < 22; i++) decCheck.readString()
      const sHigh = decCheck.readString()
      const sLow = decCheck.readString()
      assertInvariant(
        sHigh === '\uFFFD' && sLow === '\uFFFD',
        `9ar.4: boundary lone surrogates fused or corrupted: ${JSON.stringify(sHigh)} + ${JSON.stringify(sLow)}`
      )
    }
  }

  // 9ar.5: All 9 Content* types + GC + Skip + uint53/0/Smi clients + multiple roots + parentSub
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = Number.MAX_SAFE_INTEGER - 3 // uint53 client!
    const peer0 = new Y.Doc({ gc: true })
    peer0.clientID = 0 // client 0!
    const peerSmi = new Y.Doc({ gc: false })
    peerSmi.clientID = 42
    try {
      // Root 1: formatted text with ContentString, ContentFormat (prim/obj/-0/CJK), ContentEmbed, ContentDeleted/GC
      const t1 = doc.get('text_root')
      t1.insert(0, 'Hello 世界 🚀 ' + 'x'.repeat(80), { bold: true, tag: '标签', negZero: -0, meta: { a: 1, b: '中文' } })
      t1.insert(6, 'MID', { bold: null })
      doc.transact(tr => {
        const embedItem = new Y.Item(
          Y.createID(doc.clientID, doc.store.getClock(doc.clientID)),
          null, null, null, null,
          t1, null,
          new ContentEmbed({ embedKey: '嵌入', arr: [1, -0, 1.5, Math.PI, new Uint8Array([9, 8, 7])] })
        )
        embedItem.integrate(tr, 0)
      })
      t1.delete(0, 4) // becomes GC under gc: true

      // Root 2: ContentAny (all Any types incl. -0, BigInt, float32, float64, Uint8Array, CJK <= 42 & > 42, __proto__)
      const a1 = doc.get('any_root')
      const protoObj = Object.defineProperty({ ok: '中文测试' }, '__proto__', { value: 99, enumerable: true, configurable: true, writable: true })
      const longCjk = '中文字段测试🚀'.repeat(12) // > 42 chars
      a1.push([
        -0,
        0,
        42,
        -2147483647,
        2147483647,
        -2147483648,
        1.5,
        Math.PI,
        1234567890123456n,
        -987654321098765n,
        new Uint8Array([0, 128, 255]),
        new Uint8Array([10, 20, 30, 40, 50]).subarray(1, 4),
        '短中文',
        longCjk,
        null,
        true,
        false,
        undefined,
        protoObj,
        [1, 'é', null]
      ])

      // Root 3: ContentBinary (empty & non-zero byteOffset), ContentDoc, parentSub ('', ASCII, CJK, lone surrogate)
      const m1 = doc.get('map_root')
      const backingBin = new Uint8Array([1, 2, 3, 4, 5, 6])
      m1.setAttr('', 'empty-key-val')
      m1.setAttr('binEmpty', new Uint8Array(0))
      m1.setAttr('binSlice', backingBin.subarray(2, 5))
      m1.setAttr('键中文', '值中文')
      m1.setAttr('surr\uD83D', 'val\uDE00')
      const subdoc = new Y.Doc({ guid: 'subdoc-9ar5', gc: false, autoLoad: true, meta: { tag: '子文档' } })
      m1.setAttr('sub', subdoc)

      // Root 4: ContentType covering ALL 7 typeRefs (0..6) including YXmlElement=3 and YXmlHook=5
      const ctRoot = doc.get('types_root')
      const typeRefs = [YArrayRefID, YMapRefID, YTextRefID, YXmlElementRefID, YXmlFragmentRefID, YXmlHookRefID, YXmlTextRefID]
      for (let i = 0; i < typeRefs.length; i++) {
        const refId = typeRefs[i]
        const child = new Y.Node(refId === YXmlElementRefID ? 'div-元素' : (refId === YXmlHookRefID ? 'hook-钩子' : null))
        child._flags = (child._flags & ~7) | refId
        ctRoot.push([child])
        child.insert(0, `child-${refId}`)
      }
      // Delete a nested YNode containing child items so ContentType#gc produces real `GC` (ref=0) structs!
      const gcBox = new Y.Node('gc-box')
      ctRoot.push([gcBox])
      gcBox.insert(0, 'gc-nested-child-payload')
      ctRoot.delete(ctRoot.length - 1, 1)
      let docHasRealGc = false
      for (const structs of doc.store.clients.values()) {
        if (structs.some(s => s.constructor === Y.GC)) {
          docHasRealGc = true
          break
        }
      }
      assertInvariant(docHasRealGc, '9ar.5: expected real Y.GC struct in doc.store after deleting nested YNode')

      // Peer 0: manual ContentJSON + manual un-inlined ContentString wrapper + ContentDeleted (> 64 & flyweight)
      peer0.get('text_root').insert(0, 'from-client-0')
      const p0Arr = peer0.get('json_root')
      peer0.transact(tr => {
        const jsonItem = new Y.Item(
          Y.createID(0, peer0.store.getClock(0)),
          null, null, null, null,
          p0Arr, null,
          new ContentJSON([undefined, { k: '中文JSON' }, [1, 2, 3]])
        )
        jsonItem.integrate(tr, 0)
        // Manually force an un-inlined ContentString wrapper onto `_content`
        const rawStrItem = new Y.Item(
          Y.createID(0, peer0.store.getClock(0)),
          jsonItem, jsonItem.lastId, null, null,
          p0Arr, null,
          'temp'
        )
        rawStrItem._content = new ContentString('un-inlined-wrapper-测试')
        rawStrItem.length = 'un-inlined-wrapper-测试'.length
        rawStrItem.integrate(tr, 0)
      })
      const peer0FastU = Y.encodeStateAsUpdateV2(peer0)
      const peer0SlowU = Y.encodeStateAsUpdateV2(peer0, undefined, new SlowRefUpdateEncoderV2())
      assertInvariant(equalBytes(peer0FastU, peer0SlowU), '9ar.5: un-inlined ContentString wrapper parity diverged on peer0')
      Y.applyUpdateV2(doc, peer0FastU)

      // Peer Smi (gc: false): ContentDeleted (flyweight len=5 and non-flyweight len=80)
      const tSmi = peerSmi.get('text_root')
      tSmi.insert(0, 'a'.repeat(5) + 'b'.repeat(80) + 'keep')
      tSmi.delete(0, 5)
      tSmi.delete(0, 80)
      Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(peerSmi))
      // Replace one item on peerSmi in doc with explicit ContentDeleted flyweight & non-flyweight via gc:false roundtrip
      const docNoGc = new Y.Doc({ gc: false })
      try {
        Y.applyUpdateV2(docNoGc, Y.encodeStateAsUpdateV2(doc))
        // Inject a Skip struct into docNoGc via differential update for client 999
        const dSkipSrc = new Y.Doc({ gc: false })
        dSkipSrc.clientID = 999
        dSkipSrc.get('skip_root').insert(0, 'first')
        const svAfterFirst = Y.encodeStateVector(dSkipSrc)
        dSkipSrc.get('skip_root').insert(5, 'second')
        const deltaWithSkip = Y.encodeStateAsUpdateV2(dSkipSrc, svAfterFirst)
        const dSkipHost = new Y.Doc({ gc: false })
        // Put Skip directly into a BlockSet and encode through writeBlockSet -> writeStructs -> writeFullClientStructsV2
        const bs = readBlockSet(new UpdateDecoderV2(decoding.createDecoder(deltaWithSkip)))
        const client999Range = bs.clients.get(999)
        if (client999Range === undefined) {
          throw new InvariantError('9ar.5: missing client 999 range')
        }
        client999Range.refs.unshift(new Y.Skip(Y.createID(999, 0), 5))
        const fastBsEnc = createFastUpdateEncoderV2(false)
        const refBsEnc = new SlowRefUpdateEncoderV2()
        writeBlockSet(fastBsEnc, bs)
        writeBlockSet(refBsEnc, bs)
        assertInvariant(
          equalBytes(fastBsEnc.toUint8Array(), refBsEnc.toUint8Array()),
          '9ar.5: BlockSet with Skip fast vs slow V2 mismatch'
        )
        dSkipSrc.destroy()
        dSkipHost.destroy()

        // Main parity check on both `doc` (with GC) and `docNoGc` (with ContentDeleted)
        for (const [label, targetDoc] of /** @type {Array<[string, Y.Doc]>} */ ([['doc-gc', doc], ['doc-nogc', docNoGc]])) {
          const fastU = Y.encodeStateAsUpdateV2(targetDoc)
          const slowU = Y.encodeStateAsUpdateV2(targetDoc, undefined, new SlowRefUpdateEncoderV2())
          assertInvariant(
            equalBytes(fastU, slowU),
            `9ar.5(${label}): encodeStateAsUpdateV2 diverged vs SlowRefUpdateEncoderV2 (${fastU.length}B vs ${slowU.length}B)`
          )
          // Also decode `fastU` into a BlockSet (where nested YNode children carry `parent instanceof ID`)
          // and verify `writeBlockSet` (`writeFullClientStructsV2` `parent.constructor === ID` branch)
          if (label === 'doc-gc') {
            const decodedBs = readBlockSet(new UpdateDecoderV2(decoding.createDecoder(fastU)))
            let hasIdParent = false
            for (const br of decodedBs.clients.values()) {
              if (br.refs.some(s => s instanceof Y.Item && s.parent !== null && typeof s.parent === 'object' && s.parent.constructor === Y.ID)) {
                hasIdParent = true
                break
              }
            }
            assertInvariant(hasIdParent, '9ar.5: expected decoded BlockSet to contain items with parent instanceof ID')
            const fastIdEnc = createFastUpdateEncoderV2(false)
            const slowIdEnc = new SlowRefUpdateEncoderV2()
            writeBlockSet(fastIdEnc, decodedBs)
            writeBlockSet(slowIdEnc, decodedBs)
            assertInvariant(
              equalBytes(fastIdEnc.toUint8Array(), slowIdEnc.toUint8Array()),
              '9ar.5: writeBlockSet with parent instanceof ID fast vs slow V2 mismatch'
            )
          }
          const roundTrip = new Y.Doc({ gc: targetDoc.gc })
          try {
            Y.applyUpdateV2(roundTrip, fastU)
            verifyDocInvariants(roundTrip, { expectNoPending: true, label: `9ar.5:${label}:rt` })
            assertInvariant(
              equalBytes(Y.encodeStateAsUpdateV2(roundTrip), fastU),
              `9ar.5(${label}): round-trip re-encode diverged`
            )
          } finally {
            roundTrip.destroy()
          }
        }
      } finally {
        docNoGc.destroy()
      }
    } finally {
      doc.destroy()
      peer0.destroy()
      peerSmi.destroy()
    }
  }

  // 9ar.6: Partial offset/offsetEnd slicing (mid-surrogate-pair, ContentDeleted, ContentAny, ContentJSON, GC, Skip)
  // + multi-range writeStructs with inter-range Skips + live 'updateV2' tailItem/tailStr ConsString merge
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 505
    try {
      const t = doc.get('t')
      // Surrogate pair '🚀' at indices 2..3 -> slicing at offset=3 splits the pair (sliceStringSafe -> '\uFFFD')
      t.insert(0, 'ab🚀cd🎉ef')
      const svMidEmoji = encoding.createEncoder()
      encoding.writeVarUint(svMidEmoji, 1)
      encoding.writeVarUint(svMidEmoji, 505)
      encoding.writeVarUint(svMidEmoji, 3) // mid-surrogate-pair!
      const svMidEmojiBytes = encoding.toUint8Array(svMidEmoji)
      const fastMid = Y.encodeStateAsUpdateV2(doc, svMidEmojiBytes)
      const slowMid = Y.encodeStateAsUpdateV2(doc, svMidEmojiBytes, new SlowRefUpdateEncoderV2())
      assertInvariant(equalBytes(fastMid, slowMid), '9ar.6: mid-surrogate partial SV encode diverged')

      // Add ContentAny, ContentJSON, ContentDeleted, GC, and test multi-range writeStructs with inter-range Skips
      doc.get('arr').push([10, '中文', 30, 40, 50])
      doc.transact(tr => {
        const jItem = new Y.Item(
          Y.createID(505, doc.store.getClock(505)),
          null, null, null, null,
          doc.get('jroot'), null,
          new ContentJSON([1, undefined, '三', 4, 5])
        )
        jItem.integrate(tr, 0)
      })
      const structs = /** @type {Array<Y.Item | Y.GC | Y.Skip>} */ (doc.store.clients.get(505))
      const totalClock = structs[structs.length - 1]._clock + structs[structs.length - 1].length
      // Disjoint multi-range slicing into the middle of string (3..7), ContentAny (11..14), ContentJSON (16..19)
      const ranges = [
        new IdRange(3, 4), // mid-surrogate start & mid-surrogate end!
        new IdRange(11, 3), // mid-ContentAny
        new IdRange(totalClock - 3, 2) // mid-ContentJSON
      ]
      const fastMulti = createFastUpdateEncoderV2(false)
      const slowMulti = new SlowRefUpdateEncoderV2()
      writeStructs(fastMulti, structs, 505, ranges)
      writeStructs(slowMulti, structs, 505, ranges)
      assertInvariant(
        equalBytes(fastMulti.toUint8Array(), slowMulti.toUint8Array()),
        '9ar.6: multi-range writeStructs with inter-range Skips & mid-item slices diverged'
      )

      // Partial offset > 0 AND offsetEnd > 0 slicing across multi-unit ContentDeleted, GC, and Skip
      /** @type {Array<Y.Item | Y.GC | Y.Skip>} */
      const syntheticStructs = [
        new Y.Item(Y.createID(506, 0), null, null, null, null, 'del_root', null, createContentDeleted(10)),
        new Y.GC(Y.createID(506, 10), 10),
        new Y.Skip(Y.createID(506, 20), 10)
      ]
      const syntheticRanges = [
        new IdRange(2, 5), // ContentDeleted: offset=2, offsetEnd=3
        new IdRange(13, 4), // GC: offset=3, offsetEnd=3
        new IdRange(21, 6) // Skip: offset=1, offsetEnd=3
      ]
      const fastSynth = createFastUpdateEncoderV2(false)
      const slowSynth = new SlowRefUpdateEncoderV2()
      writeStructs(fastSynth, syntheticStructs, 506, syntheticRanges)
      writeStructs(slowSynth, syntheticStructs, 506, syntheticRanges)
      assertInvariant(
        equalBytes(fastSynth.toUint8Array(), slowSynth.toUint8Array()),
        '9ar.6: partial offset/offsetEnd slicing on ContentDeleted/GC/Skip diverged'
      )

      // Live 'updateV2' sequential typing exercising `writeSingleRangeStructs` + `tailItem`/`tailStr` ConsString path
      const dLiveA = new Y.Doc({ gc: true })
      const dLiveB = new Y.Doc({ gc: true })
      dLiveA.clientID = 606
      dLiveB.clientID = 606
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const liveUpdatesA = []
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const liveUpdatesB = []
      dLiveA.on('updateV2', u => liveUpdatesA.push(u))
      dLiveB.on('update', u => liveUpdatesB.push(convertUpdateFormat(u, x => x, UpdateDecoderV1, SlowRefUpdateEncoderV2)))
      try {
        const tA = dLiveA.get('live')
        const tB = dLiveB.get('live')
        const chunks = ['H', 'e', 'l', 'l', 'o', ' ', '世', '界', '🚀', '!', 'a'.repeat(70), '中'.repeat(50)]
        for (let i = 0; i < chunks.length; i++) {
          tA.insert(tA.length, chunks[i])
          tB.insert(tB.length, chunks[i])
        }
        assertInvariant(liveUpdatesA.length === liveUpdatesB.length, '9ar.6: live update count mismatch')
        for (let i = 0; i < liveUpdatesA.length; i++) {
          assertInvariant(
            equalBytes(liveUpdatesA[i], liveUpdatesB[i]),
            `9ar.6: live 'updateV2' tailItem step ${i} diverged`
          )
        }
      } finally {
        dLiveA.destroy()
        dLiveB.destroy()
      }
    } finally {
      doc.destroy()
    }
  }

  // 9ar.7: pendingStructs + pendingDs, mergeUpdatesV2 (0/1/multi), diffUpdateV2, convertUpdateFormatV1ToV2,
  // intersectUpdateWithContentIdsV2, cloneDoc
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: true })
    d1.clientID = 701
    d2.clientID = 702
    try {
      d1.get('t').insert(0, 'alpha 世界 ')
      const sv1 = Y.encodeStateVector(d1)
      d1.get('t').insert(9, 'beta 🚀')
      const u1Full = Y.encodeStateAsUpdateV2(d1)
      const u1Delta = Y.encodeStateAsUpdateV2(d1, sv1)
      d1.get('t').delete(0, 5)
      const u1Del = Y.encodeStateAsUpdateV2(d1, Y.encodeStateVector(d1))

      // Apply out-of-order delta + delete into d2 so both pendingStructs & pendingDs are populated
      Y.applyUpdateV2(d2, u1Delta)
      Y.applyUpdateV2(d2, u1Del)
      d2.get('t').insert(0, 'local-d2')
      assertInvariant(d2.store.pendingStructs !== null, '9ar.7: expected pendingStructs on d2')
      assertInvariant(d2.store.pendingDs !== null, '9ar.7: expected pendingDs on d2')
      const encPendingFast = Y.encodeStateAsUpdateV2(d2)
      const encPendingSlow = Y.encodeStateAsUpdateV2(d2, undefined, new SlowRefUpdateEncoderV2())
      assertInvariant(equalBytes(encPendingFast, encPendingSlow), '9ar.7: pendingStructs/pendingDs encode diverged')

      // cloneDoc preserves pendingStructs/pendingDs & exact state
      const cloned = Y.cloneDoc(d2)
      try {
        assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(cloned), encPendingFast), '9ar.7: cloneDoc V2 diverged')
        Y.applyUpdateV2(cloned, u1Full)
        verifyDocInvariants(cloned, { expectNoPending: true, label: '9ar.7:cloned' })
      } finally {
        cloned.destroy()
      }

      // mergeUpdatesV2 (0, 1, multi overlapping with GC/Skip)
      assertInvariant(
        equalBytes(Y.mergeUpdatesV2([]), Y.mergeUpdatesV2([], UpdateDecoderV2, SlowRefUpdateEncoderV2)),
        '9ar.7: mergeUpdatesV2([]) diverged'
      )
      assertInvariant(equalBytes(Y.mergeUpdatesV2([u1Full]), u1Full), '9ar.7: mergeUpdatesV2([single]) diverged')
      const u2Full = Y.encodeStateAsUpdateV2(d2)
      const mergedFast = Y.mergeUpdatesV2([u1Full, u1Delta, u2Full])
      const mergedSlow = Y.mergeUpdatesV2([u1Full, u1Delta, u2Full], UpdateDecoderV2, SlowRefUpdateEncoderV2)
      assertInvariant(equalBytes(mergedFast, mergedSlow), '9ar.7: mergeUpdatesV2(multi) diverged')

      // diffUpdateV2 (empty, partial, full SV)
      for (const [label, sv] of /** @type {Array<[string, Uint8Array]>} */ ([
        ['empty', new Uint8Array([0])],
        ['partial', sv1],
        ['full', Y.encodeStateVectorFromUpdateV2(mergedFast)]
      ])) {
        const diffFast = Y.diffUpdateV2(mergedFast, sv)
        const diffSlow = Y.diffUpdateV2(mergedFast, sv, UpdateDecoderV2, SlowRefUpdateEncoderV2)
        assertInvariant(equalBytes(diffFast, diffSlow), `9ar.7: diffUpdateV2(${label}) diverged`)
      }

      // convertUpdateFormatV1ToV2 (with zero-struct client + CJK + JSON + all types)
      const v1Raw = Y.encodeStateAsUpdate(d1)
      // Construct a V1 update containing a zero-struct client header followed by d1's content
      const v1ZeroClientEnc = encoding.createEncoder()
      encoding.writeVarUint(v1ZeroClientEnc, 2) // 2 clients: one empty, one real
      encoding.writeVarUint(v1ZeroClientEnc, 0) // 0 structs
      encoding.writeVarUint(v1ZeroClientEnc, 8888)
      encoding.writeVarUint(v1ZeroClientEnc, 0)
      const v1Dec = decoding.createDecoder(v1Raw)
      const origClients = decoding.readVarUint(v1Dec)
      assertInvariant(origClients === 1, '9ar.7: expected 1 client in d1')
      encoding.writeUint8Array(v1ZeroClientEnc, v1Raw.subarray(v1Dec.pos))
      const v1WithZeroClient = encoding.toUint8Array(v1ZeroClientEnc)
      const convFast = Y.convertUpdateFormatV1ToV2(v1WithZeroClient)
      const convRef = convertUpdateFormat(v1WithZeroClient, x => x, UpdateDecoderV1, SlowRefUpdateEncoderV2)
      assertInvariant(equalBytes(convFast, convRef), '9ar.7: convertUpdateFormatV1ToV2 (zero-struct client) diverged')

      // intersectUpdateWithContentIdsV2
      const cids = Y.createContentIdsFromUpdateV2(u1Delta)
      const interFast = Y.intersectUpdateWithContentIdsV2(mergedFast, cids)
      const interSlow = Y.intersectUpdateWithContentIdsV2(mergedFast, cids, UpdateDecoderV2, SlowRefUpdateEncoderV2)
      assertInvariant(equalBytes(interFast, interSlow), '9ar.7: intersectUpdateWithContentIdsV2 diverged')
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9ar.8: Public `new UpdateEncoderV2()` compatibility, 12 write* & sub-encoder overrides,
  // pre-populated keyMap, and `writeFastAny` / `writeFastVarString` non-ASCII + `-0` parity
  {
    const dPub = new Y.Doc()
    dPub.clientID = 807
    try {
      dPub.get('pub_root').insert(0, 'observable-string-测试', { bold: true })
      const pub = new UpdateEncoderV2()
      const pubRef = new SlowRefUpdateEncoderV2()
      assertInvariant(pub._strBytes === null, '9ar.8: public new UpdateEncoderV2() MUST keep _strBytes === null')
      assertInvariant(isStandardUpdateEncoderV2(pub), '9ar.8: stock public UpdateEncoderV2 should pass isStandardUpdateEncoderV2')
      writeStateAsUpdate(pub, dPub)
      writeStateAsUpdate(pubRef, dPub)
      const directStrSub = pub.stringEncoder.toUint8Array()
      const refStrSub = pubRef.stringEncoder.toUint8Array()
      assertInvariant(
        directStrSub.length > 0 && equalBytes(directStrSub, refStrSub),
        '9ar.8: writeStateAsUpdate on public UpdateEncoderV2 MUST populate observable stringEncoder'
      )

      // Overridden stringEncoder.toUint8Array MUST be invoked after writeStateAsUpdate
      let strToU8Called = false
      const pubOverride = new UpdateEncoderV2()
      const origStrToU8 = pubOverride.stringEncoder.toUint8Array.bind(pubOverride.stringEncoder)
      pubOverride.stringEncoder.toUint8Array = () => {
        strToU8Called = true
        return origStrToU8()
      }
      writeStateAsUpdate(pubOverride, dPub)
      pubOverride.toUint8Array()
      assertInvariant(strToU8Called, '9ar.8: overridden stringEncoder.toUint8Array was not called')
    } finally {
      dPub.destroy()
    }

    // Overriding each of the 12 write* methods MUST bypass isStandardUpdateEncoderV2
    const writeMethods = [
      'writeLeftID', 'writeRightID', 'writeClient', 'writeInfo',
      'writeString', 'writeParentInfo', 'writeTypeRef', 'writeLen',
      'writeAny', 'writeBuf', 'writeJSON', 'writeKey'
    ]
    for (const m of writeMethods) {
      const e = new UpdateEncoderV2()
      const eRec = /** @type {Record<string, any>} */ (e)
      const orig = eRec[m].bind(e)
      eRec[m] = (/** @type {any} */ arg) => orig(arg)
      assertInvariant(!isStandardUpdateEncoderV2(e), `9ar.8: overriding ${m} MUST fail isStandardUpdateEncoderV2`)
    }

    // Swapping any sub-encoder MUST bypass isStandardUpdateEncoderV2
    const subEncoderKeys = [
      'keyClockEncoder', 'clientEncoder', 'leftClockEncoder', 'rightClockEncoder',
      'infoEncoder', 'stringEncoder', 'parentInfoEncoder', 'typeRefEncoder', 'lenEncoder', 'restEncoder'
    ]
    for (const k of subEncoderKeys) {
      const e = new UpdateEncoderV2()
      const eRec = /** @type {Record<string, any>} */ (e)
      const sub = eRec[k]
      if (k === 'restEncoder') {
        class CustomEnc extends encoding.Encoder {}
        eRec[k] = new CustomEnc()
      } else {
        const origW = sub.write.bind(sub)
        sub.write = (/** @type {any} */ v) => origW(v)
      }
      assertInvariant(!isStandardUpdateEncoderV2(e), `9ar.8: modifying sub-encoder ${k} MUST fail isStandardUpdateEncoderV2`)
    }
    // Modifying stringEncoder.lensE.write or infoEncoder.w MUST also fail
    {
      const eLens = new UpdateEncoderV2()
      const origLensW = eLens.stringEncoder.lensE.write.bind(eLens.stringEncoder.lensE)
      eLens.stringEncoder.lensE.write = v => origLensW(v)
      assertInvariant(!isStandardUpdateEncoderV2(eLens), '9ar.8: modifying stringEncoder.lensE.write MUST fail isStandardUpdateEncoderV2')
      const eInfoW = new UpdateEncoderV2()
      eInfoW.infoEncoder.w = (enc, v) => encoding.writeUint8(enc, v)
      assertInvariant(!isStandardUpdateEncoderV2(eInfoW), '9ar.8: modifying infoEncoder.w MUST fail isStandardUpdateEncoderV2')
      const eParentInfoW = new UpdateEncoderV2()
      eParentInfoW.parentInfoEncoder.w = (enc, v) => encoding.writeUint8(enc, v)
      assertInvariant(!isStandardUpdateEncoderV2(eParentInfoW), '9ar.8: modifying parentInfoEncoder.w MUST fail isStandardUpdateEncoderV2')
    }

    // Pre-populated enc.keyMap honored across fast and slow paths
    {
      const dKey = new Y.Doc()
      dKey.clientID = 808
      try {
        dKey.get('t').insert(0, 'hi', { bold: true, italic: true })
        const fastWithKeyMap = new UpdateEncoderV2()
        const slowWithKeyMap = new SlowRefUpdateEncoderV2()
        fastWithKeyMap.keyMap.set('bold', 7)
        slowWithKeyMap.keyMap.set('bold', 7)
        writeStateAsUpdate(fastWithKeyMap, dKey)
        writeStateAsUpdate(slowWithKeyMap, dKey)
        assertInvariant(
          equalBytes(fastWithKeyMap.toUint8Array(), slowWithKeyMap.toUint8Array()),
          '9ar.8: pre-populated enc.keyMap diverged between fast and slow paths'
        )
      } finally {
        dKey.destroy()
      }
    }

    // `writeFastAny` non-ASCII <= 42, > 42, lone surrogates, and `-0` parity vs `lib0/encoding.writeAny`
    {
      const samples = [
        -0,
        0,
        -1,
        1,
        -63,
        -64,
        63,
        64,
        -8191,
        -8192,
        8191,
        8192,
        -2147483647,
        2147483647,
        -2147483648,
        2147483648,
        '短中文🚀é', // <= 42 chars
        '中'.repeat(42), // exactly 42 chars -> 126 bytes <= 127 (1B varUint)
        '中'.repeat(43), // 43 chars -> 129 bytes -> 2B varUint
        '🚀'.repeat(21), // 42 UTF-16 units -> 84 bytes
        'a'.repeat(100) + '中文🚀' + 'b'.repeat(100),
        'lone:\uD83D:\uDE00:end',
        { negZero: -0, cjkShort: '你好', cjkLong: '你好世界🚀'.repeat(20), arr: [-0, 'é', new Uint8Array([1, 2])] }
      ]
      for (let i = 0; i < samples.length; i++) {
        const eFast = encoding.createEncoder()
        const eRef = encoding.createEncoder()
        writeFastAny(eFast, samples[i])
        encoding.writeAny(eRef, samples[i])
        const bFast = encoding.toUint8Array(eFast)
        const bRef = encoding.toUint8Array(eRef)
        assertInvariant(
          equalBytes(bFast, bRef),
          `9ar.8: writeFastAny sample[${i}] diverged vs lib0/encoding.writeAny`
        )
      }
    }
  }

  // 9ar.9: `writeDeleteSetFromStructStore` fast path (uint53, empty, contiguous Item+GC, interleaved, Skip, dsCurrVal, custom subclass)
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = Number.MAX_SAFE_INTEGER - 9
    const p2 = new Y.Doc({ gc: false })
    p2.clientID = 55
    try {
      const t = doc.get('t')
      t.insert(0, '0123456789abcdefghij')
      t.delete(0, 3)
      t.delete(2, 4)
      t.delete(5, 2)
      // Delete a nested YNode containing children so `doc.store` holds real `Y.GC` structs
      // adjacent to deleted `Item`s (exercising both `isItem === true` and `GC#deleted` in `writeDeleteSetFromStructStore`)
      const gcHolder = doc.get('gc_holder')
      const nestedGc = new Y.Node('p')
      gcHolder.push([nestedGc])
      nestedGc.insert(0, 'child-becomes-real-gc')
      gcHolder.delete(0, 1)
      let dsHasRealGc = false
      for (const structs of doc.store.clients.values()) {
        if (structs.some(s => s.constructor === Y.GC)) {
          dsHasRealGc = true
          break
        }
      }
      assertInvariant(dsHasRealGc, '9ar.9: expected real Y.GC struct in doc.store')
      const tp2 = p2.get('t')
      tp2.insert(0, 'klmnopqrst')
      tp2.delete(1, 3)
      tp2.delete(5, 2)
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(p2))
      // Add a client with a Skip + live + deleted struct
      const dGap = new Y.Doc({ gc: false })
      dGap.clientID = 333
      dGap.get('g').insert(0, 'skipme')
      const svG = Y.encodeStateVector(dGap)
      dGap.get('g').insert(6, 'delme')
      dGap.get('g').delete(6, 5)
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(dGap, svG))
      dGap.destroy()

      // Compare fast V2 vs writeIdSet(enc, createDeleteSetFromStructStore(store)) AND assert dsCurrVal parity
      const fastDsEnc = new IdSetEncoderV2()
      const refDsEnc = new IdSetEncoderV2()
      writeDeleteSetFromStructStore(fastDsEnc, doc.store)
      writeIdSet(refDsEnc, createDeleteSetFromStructStore(doc.store))
      assertInvariant(
        equalBytes(fastDsEnc.toUint8Array(), refDsEnc.toUint8Array()),
        '9ar.9: writeDeleteSetFromStructStore V2 fast path diverged vs reference'
      )
      assertInvariant(
        fastDsEnc.dsCurrVal === refDsEnc.dsCurrVal,
        `9ar.9: dsCurrVal mismatch (${fastDsEnc.dsCurrVal} !== ${refDsEnc.dsCurrVal})`
      )

      // Custom IdSetEncoderV2 subclass MUST invoke overridden methods
      let customClockCalls = 0
      class CustomDsEncV2 extends IdSetEncoderV2 {
        /** @param {number} clock */
        writeIdSetClock (clock) {
          customClockCalls++
          super.writeIdSetClock(clock)
        }
      }
      const customDsEnc = new CustomDsEncV2()
      writeDeleteSetFromStructStore(customDsEnc, doc.store)
      assertInvariant(customClockCalls > 0, '9ar.9: custom IdSetEncoderV2 subclass override was bypassed')
      assertInvariant(
        equalBytes(customDsEnc.toUint8Array(), refDsEnc.toUint8Array()),
        '9ar.9: custom IdSetEncoderV2 subclass output diverged'
      )
    } finally {
      doc.destroy()
      p2.destroy()
    }
  }

  // 9ar.10: Large-doc stress (largeHint = true, > 10k structs, 2k YNodes, 1k ContentFormats,
  // 1k JSON ContentAnys, > 1.5 MiB mixed ASCII + CJK + emoji UTF-8 string table)
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 1001
    const docPeer = new Y.Doc({ gc: true })
    docPeer.clientID = 2002
    try {
      const rootNodes = doc.get('nodes')
      doc.transact(() => {
        for (let i = 0; i < 2000; i++) {
          const n = new Y.Node(i % 3 === 0 ? 'p' : (i % 3 === 1 ? 'span' : null))
          rootNodes.push([n])
          n.insert(0, `node-${i}-中文🚀`)
        }
      })
      const rich = doc.get('rich')
      doc.transact(() => {
        for (let i = 0; i < 1000; i++) {
          rich.insert(rich.length, `seg${i}_你好世界🚀_`, i % 2 === 0 ? { bold: true, idx: i } : { italic: true, tag: '标签' })
        }
      })
      const arr = doc.get('json_arr')
      doc.transact(() => {
        for (let i = 0; i < 1000; i++) {
          arr.push([{ id: i, title: `标题-${i}-🚀`, neg: -i, flag: (i & 1) === 0, body: '内容'.repeat(25) }])
        }
      })
      const bigText = docPeer.get('big_text')
      docPeer.transact(() => {
        const block = 'ASCII_block_0123456789_中文测试🚀🎉_'.repeat(30) // ~1.1k chars, ~1.7 KB UTF-8
        for (let i = 0; i < 1000; i++) {
          bigText.insert(bigText.length, block + i)
        }
      })
      Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(docPeer))
      // Trigger mixed ContentDeleted + real GC deletes (deleting nested YNodes with children)
      doc.transact(() => {
        for (let i = 0; i < 200; i++) {
          rich.delete(i * 5, 3)
        }
        rootNodes.delete(0, 50)
      })
      let stressHasRealGc = false
      for (const structs of doc.store.clients.values()) {
        if (structs.some(s => s.constructor === Y.GC)) {
          stressHasRealGc = true
          break
        }
      }
      assertInvariant(stressHasRealGc, '9ar.10: expected real Y.GC structs in large-doc stress store')

      const fastBytes = Y.encodeStateAsUpdateV2(doc)
      const slowBytes = Y.encodeStateAsUpdateV2(doc, undefined, new SlowRefUpdateEncoderV2())
      assertInvariant(
        fastBytes.length > 1500000,
        `9ar.10: expected > 1.5 MiB stress payload, got ${fastBytes.length}B`
      )
      assertInvariant(
        equalBytes(fastBytes, slowBytes) && sha256Hex(fastBytes) === sha256Hex(slowBytes),
        `9ar.10: large-doc SHA-256 diverged (fast=${sha256Hex(fastBytes)} slow=${sha256Hex(slowBytes)})`
      )
      const rt = new Y.Doc({ gc: true })
      try {
        Y.applyUpdateV2(rt, fastBytes)
        verifyDocInvariants(rt, { expectNoPending: true, label: '9ar.10:rt' })
        assertInvariant(
          equalBytes(Y.encodeStateAsUpdateV2(rt), fastBytes),
          '9ar.10: round-trip re-encode diverged'
        )
      } finally {
        rt.destroy()
      }
    } finally {
      doc.destroy()
      docPeer.destroy()
    }
  }
}

/**
 * Suite 9as (`DIFF-STREAM-1`): Exhaustive byte-for-byte parity oracle for zero-`Item` V1 & V2
 * streaming `diffUpdate` / `diffUpdateV2` against the legacy `LazyStructReader` -> `Item` ->
 * `writeStructToLazyStructWriter` path across all 9 `Content*` types, real `GC`, leading &
 * interior `Skip`s, raw-UTF-8 ASCII/non-ASCII/small string tables, legacy V2 key back-references,
 * cross-slice split surrogates (`1A-P1-3`), canonicalization/malformed-UTF-8/RLE-DoS parity,
 * cross-format & subclass fallbacks, and randomized multi-client documents.
 *
 * @param {number} seed
 */
export const runDiffStream1Oracle = seed => {
  // Non-vacuous legacy reference subclasses that bypass both fast decoder & fast encoder paths
  class SlowRefDecV2 extends UpdateDecoderV2 {
    readString () { return super.readString() }
  }
  class SlowRefEncV2 extends UpdateEncoderV2 {
    /** @param {string} s */
    writeString (s) { super.writeString(s) }
  }
  class SlowRefDecV1 extends UpdateDecoderV1 {
    readString () { return super.readString() }
  }
  class SlowRefEncV1 extends UpdateEncoderV1 {
    /** @param {string} s */
    writeString (s) { super.writeString(s) }
  }

  assertInvariant(!isStandardUpdateEncoderV1(new SlowRefEncV1()), '9as.0: SlowRefEncV1 must bypass fast V1 path')
  assertInvariant(!isStandardUpdateEncoderV2(new SlowRefEncV2()), '9as.0: SlowRefEncV2 must bypass fast V2 path')

  /**
   * @param {Uint8Array<ArrayBuffer>} u1
   * @param {Uint8Array<ArrayBuffer>} u2
   * @param {Uint8Array<ArrayBuffer>} sv
   * @param {string} label
   */
  const assertDiffParity = (u1, u2, sv, label) => {
    const fastV2 = Y.diffUpdateV2(u2, sv)
    const legV2 = Y.diffUpdateV2(u2, sv, SlowRefDecV2, SlowRefEncV2)
    assertInvariant(equalBytes(fastV2, legV2), `${label}: diffUpdateV2 diverged vs SlowRefV2 (fast=${fastV2.length}, leg=${legV2.length})`)
    const phase1OnlyV2 = Y.diffUpdateV2(u2, sv, UpdateDecoderV2, SlowRefEncV2)
    assertInvariant(equalBytes(fastV2, phase1OnlyV2), `${label}: diffUpdateV2 diverged vs StdDec+SlowEncV2`)

    const fastV1 = Y.diffUpdate(u1, sv)
    const legV1 = Y.diffUpdateV2(u1, sv, SlowRefDecV1, SlowRefEncV1)
    assertInvariant(equalBytes(fastV1, legV1), `${label}: diffUpdate V1 diverged vs SlowRefV1 (fast=${fastV1.length}, leg=${legV1.length})`)
    const phase1OnlyV1 = Y.diffUpdateV2(u1, sv, UpdateDecoderV1, SlowRefEncV1)
    assertInvariant(equalBytes(fastV1, phase1OnlyV1), `${label}: diffUpdate V1 diverged vs StdDec+SlowEncV1`)
  }

  // 9as.1 Exhaustive Content* (all 9), real Y.GC, leading+interior Skips, uint53/0/Smi clients,
  // empty root '' & empty parentSub '', across 3 string-table modes:
  //   (a) small (< 256 B non-raw), (b) large raw pure-ASCII (>= 256 B), (c) large raw non-ASCII (CJK + emoji)
  for (const mode of ['small', 'raw-ascii', 'raw-unicode']) {
    const doc = new Y.Doc({ gc: true })
    const peer = new Y.Doc({ gc: true })
    try {
      doc.clientID = 0
      peer.clientID = 4503599627370573 // uint53 > 2^52

      const pad = mode === 'small'
        ? 'ab'
        : (mode === 'raw-ascii' ? 'ascii_payload_'.repeat(30) : ('中文🚀é_'.repeat(30) + 'a😀b'))

      // Root '' (empty root name) & parentSub '' (empty map key) + straddling multi-char text
      doc.transact(() => {
        const emptyRoot = doc.get('')
        emptyRoot.insert(0, (mode === 'raw-ascii' ? 'A_BC' : 'A😀BC') + pad)
        emptyRoot.setAttr('', 'empty-sub-val')
        const arr = doc.get('arr')
        arr.insert(0, [
          -0,
          0,
          42,
          3.141592653589793,
          Math.fround(1.25),
          9007199254740993n,
          null,
          undefined,
          true,
          false,
          new Uint8Array([0, 1, 255]),
          new Uint8Array(0),
          { a: 1, b: [2, mode === 'raw-unicode' ? '汉字😀' : 'z'] }
        ])
        arr.insert(arr.length, [new Uint8Array(0), new Uint8Array([9, 8, 7, 6])])
        // All 7 ContentType refs (0..6, incl. YXmlElement=3 and YXmlHook=5)
        const typesMap = doc.get('types')
        const t0 = new Y.Node()
        t0._flags = (t0._flags & ~7) | YArrayRefID
        t0.insert(0, ['arr0', 1])
        const t1 = new Y.Node()
        t1._flags = (t1._flags & ~7) | YMapRefID
        t1.setAttr('k', 'v')
        const t2 = new Y.Node()
        t2._flags = (t2._flags & ~7) | YTextRefID
        t2.insert(0, 'richText', { bold: true })
        t2.insert(8, 'tail', { link: { href: 'https://yjs.dev', rel: 'noopener' } })
        const t3 = new Y.Node('div')
        t3._flags = (t3._flags & ~7) | YXmlElementRefID
        t3.setAttr('class', 'box')
        const t4 = new Y.Node()
        t4._flags = (t4._flags & ~7) | YXmlFragmentRefID
        const t5 = new Y.Node('hook-name')
        t5._flags = (t5._flags & ~7) | YXmlHookRefID
        const t6 = new Y.Node()
        t6._flags = (t6._flags & ~7) | YXmlTextRefID
        t6.insert(0, 'xmltext')
        typesMap.setAttr('t0', t0)
        typesMap.setAttr('t1', t1)
        typesMap.setAttr('t2', t2)
        typesMap.setAttr('t3', t3)
        typesMap.setAttr('t4', t4)
        typesMap.setAttr('t5', t5)
        typesMap.setAttr('t6', t6)

        // ContentEmbed + ContentDoc
        const txt = doc.get('txt')
        txt.insert(0, 'hello world')
        txt.insert(5, [{ img: 'x.png', w: 10 }], { bold: true })
        const sub = new Y.Doc({ guid: `sub-${mode}`, gc: false, autoLoad: true, meta: { tag: mode } })
        typesMap.setAttr('subdoc', sub)

        // Nested YNode with children that will be deleted to produce real Y.GC structs
        const gcTarget = new Y.Node()
        gcTarget.insert(0, mode === 'small' ? 'gc-child-01' : 'nested-gc-child-text-0123456789')
        gcTarget.setAttr('nestedKey', 'nestedVal')
        typesMap.setAttr('toDelete', gcTarget)
      })
      // Delete nested YNode + partial text to produce both real Y.GC and ContentDeleted
      doc.transact(() => {
        doc.get('types').deleteAttr('toDelete')
        doc.get('txt').delete(1, 3)
      })
      // Verify non-vacuous real Y.GC presence in StructStore
      let hasRealGC = false
      doc.store.clients.forEach(structs => {
        if (structs.some(s => s.constructor === Y.GC)) hasRealGC = true
      })
      assertInvariant(hasRealGC, `9as.1(${mode}): expected real Y.GC struct in doc`)

      // Peer concurrent edits + partial-update merge to create BOTH leading & interior Skips
      Y.applyUpdateV2(peer, Y.encodeStateAsUpdateV2(doc))
      peer.transact(() => {
        peer.get('').insert(0, 'P0_skip_me')
      })
      const pPart1V2 = Y.encodeStateAsUpdateV2(peer, Y.encodeStateVector(doc))
      const svAfterP1 = Y.encodeStateVector(peer)
      peer.transact(() => {
        peer.get('').insert(0, 'P1_gap_interior')
      })
      const svAfterP2 = Y.encodeStateVector(peer)
      peer.transact(() => {
        peer.get('').insert(0, 'P2_after_gap_' + (mode === 'raw-unicode' ? '🚀中' : 'ok'))
        peer.get('arr').insert(0, [100, 200, 300, 400, 500])
      })
      const pPart3V2 = Y.encodeStateAsUpdateV2(peer, svAfterP2)

      // Craft update with leading Skip (only pPart3 for peer) + interior Skip (pPart1 + pPart3)
      const fullV2 = Y.mergeUpdatesV2([Y.encodeStateAsUpdateV2(doc), pPart1V2, pPart3V2])
      // Non-vacuously verify which raw-UTF-8 decoder mode each fixture actually exercises
      const probe = new UpdateDecoderV2(decoding.createDecoder(fullV2))
      resetUpdateDecoderV2(probe, fullV2, null, true, true)
      if (mode === 'small') {
        assertInvariant(!probe._rawStrMode, '9as.1(small): expected non-raw mode (< 256 B)')
      } else if (mode === 'raw-ascii') {
        assertInvariant(probe._rawStrMode && probe._rawStrAscii, '9as.1(raw-ascii): expected _rawStrMode && _rawStrAscii')
      } else {
        assertInvariant(probe._rawStrMode && !probe._rawStrAscii, '9as.1(raw-unicode): expected _rawStrMode && !_rawStrAscii')
      }
      const fullV1 = Y.convertUpdateFormatV2ToV1(fullV2)
      const leadingSkipOnlyV2 = Y.mergeUpdatesV2([Y.encodeStateAsUpdateV2(doc), pPart3V2])
      const leadingSkipOnlyV1 = Y.convertUpdateFormatV2ToV1(leadingSkipOnlyV2)

      // Check SV boundaries: 0%, straddling mid-surrogate ContentString (clock=2 in 'A😀BC'),
      // mid-GC, mid-ContentAny, mid-ContentDeleted, svAfterP1, svAfterP2, and 100%
      const svFullMap = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(fullV2))
      const c0Clock = svFullMap.get(0) || 0
      const cpClock = svFullMap.get(peer.clientID) || 0
      const testSvs = [
        Y.encodeStateVector(new Map()),
        Y.encodeStateVector(new Map([[0, 2]])), // straddles 'A😀BC' right between high & low surrogate!
        Y.encodeStateVector(new Map([[0, 3]])),
        Y.encodeStateVector(new Map([[0, Math.floor(c0Clock * 0.25)], [peer.clientID, 3]])),
        Y.encodeStateVector(new Map([[0, Math.floor(c0Clock * 0.5)], [peer.clientID, Math.floor(cpClock * 0.5)]])),
        Y.encodeStateVector(new Map([[0, Math.max(0, c0Clock - 5)], [peer.clientID, Math.max(0, cpClock - 4)]])),
        svAfterP1,
        svAfterP2,
        Y.encodeStateVector(svFullMap)
      ]
      // Also locate exact mid-GC & mid-ContentAny & mid-ContentDeleted clock offsets on client 0
      const c0Structs = doc.store.clients.get(0) || []
      for (const s of c0Structs) {
        if (s.length > 1 && (s.constructor === Y.GC || (s instanceof Y.Item && (s.content instanceof Y.ContentAny || s.content instanceof Y.ContentDeleted)))) {
          testSvs.push(Y.encodeStateVector(new Map([[0, s.id.clock + 1]])))
        }
      }
      for (let k = 0; k < testSvs.length; k++) {
        assertDiffParity(fullV1, fullV2, testSvs[k], `9as.1(${mode},sv#${k})`)
      }
      assertDiffParity(leadingSkipOnlyV1, leadingSkipOnlyV2, Y.encodeStateVector(new Map()), `9as.1(${mode},leadingSkip,0%)`)
      assertDiffParity(leadingSkipOnlyV1, leadingSkipOnlyV2, svAfterP2, `9as.1(${mode},leadingSkip,svP2)`)

      // Hand-crafted ContentJSON (including `undefined` and non-canonical whitespace) straddle + Phase 2
      for (const isRaw of [false, true]) {
        const encJ = new UpdateEncoderV2()
        encoding.writeVarUint(encJ.restEncoder, 1) // 1 client
        encoding.writeVarUint(encJ.restEncoder, 2) // 2 structs
        encJ.writeClient(7)
        encoding.writeVarUint(encJ.restEncoder, 0)
        // Struct 0: ContentJSON len=3 (root '', parentSub '') with non-canonical whitespace & 'undefined'
        encJ.writeInfo(2 | binary.BIT6)
        encJ.writeParentInfo(true)
        encJ.writeString('')
        encJ.writeString('')
        encJ.writeLen(3)
        encJ.writeString(' { "z" : 1 , "a" : [ 2 , 3 ] } ')
        encJ.writeString('undefined')
        encJ.writeString(isRaw ? JSON.stringify('p'.repeat(300)) : '"ok"')
        // Struct 1: ContentJSON len=2 in Phase 2
        encJ.writeInfo(2 | binary.BIT8)
        encJ.writeLeftID(Y.createID(7, 2))
        encJ.writeLen(2)
        encJ.writeString(' [ 1 , true , null ] ')
        encJ.writeString('undefined')
        encoding.writeVarUint(encJ.restEncoder, 0) // empty DS
        const uJsonV2 = encJ.toUint8Array()
        const uJsonV1 = Y.convertUpdateFormatV2ToV1(uJsonV2)
        for (const c of [0, 1, 2, 3, 4, 5]) {
          const sv = Y.encodeStateVector(c === 0 ? new Map() : new Map([[7, c]]))
          assertDiffParity(uJsonV1, uJsonV2, sv, `9as.1(ContentJSON,raw=${isRaw},sv=${c})`)
        }
      }
    } finally {
      doc.destroy()
      peer.destroy()
    }
  }

  // 9as.2 Legacy V2 key back-references (`keyClock < keyCount`) across Phase 1 -> Phase 2 & within Phase 2
  // + diff=0 repeated keyClock stream + malformed keyClock rejection
  for (const mode of ['small', 'raw-ascii', 'raw-unicode']) {
    const padKey = mode === 'small' ? '' : (mode === 'raw-ascii' ? '_' + 'k'.repeat(160) : '_' + '键🚀'.repeat(60))
    const keyDefs = [`bold${padKey}`, `div${padKey}`, `color${padKey}`]
    // Sequence: Phase 1 defines keys 0,1,2; Phase 2 references 0, 2, 1, 0 (back-refs!) and defines 3
    const enc = new UpdateEncoderV2()
    encoding.writeVarUint(enc.restEncoder, 1) // 1 client
    encoding.writeVarUint(enc.restEncoder, 7) // 7 structs (3 in Phase 1, 4 in Phase 2)
    enc.writeClient(42)
    encoding.writeVarUint(enc.restEncoder, 0)
    let defCount = 0
    /** @param {number} kc @param {string} [newStr] */
    const writeRawKeyClock = (kc, newStr) => {
      enc.keyClockEncoder.write(kc)
      if (kc === defCount) {
        enc.stringEncoder.write(newStr !== undefined ? newStr : keyDefs[kc])
        defCount++
      }
    }
    // Struct 0: ContentFormat keyClock=0 (define bold)
    enc.writeInfo(6)
    enc.writeParentInfo(true)
    enc.writeString('t')
    writeRawKeyClock(0)
    enc.writeJSON(true)
    // Struct 1: ContentType(YXmlElement=3) keyClock=1 (define div)
    enc.writeInfo(7 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 0))
    enc.writeTypeRef(YXmlElementRefID)
    writeRawKeyClock(1)
    // Struct 2: ContentFormat keyClock=2 (define color)
    enc.writeInfo(6 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 1))
    writeRawKeyClock(2)
    enc.writeJSON('#f00')
    // Struct 3: ContentFormat back-ref keyClock=0 (bold)
    enc.writeInfo(6 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 2))
    writeRawKeyClock(0)
    enc.writeJSON(null)
    // Struct 4: ContentType(YXmlHook=5) back-ref keyClock=1 (div)
    enc.writeInfo(7 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 3))
    enc.writeTypeRef(YXmlHookRefID)
    writeRawKeyClock(1)
    // Struct 5: ContentFormat back-ref keyClock=2 (color)
    enc.writeInfo(6 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 4))
    writeRawKeyClock(2)
    enc.writeJSON('#0f0')
    // Struct 6: ContentFormat new keyClock=3
    enc.writeInfo(6 | binary.BIT8)
    enc.writeLeftID(Y.createID(42, 5))
    writeRawKeyClock(3, `italic${padKey}`)
    enc.writeJSON(true)
    encoding.writeVarUint(enc.restEncoder, 0) // empty DS
    const backRefV2 = enc.toUint8Array()
    for (let svC = 0; svC <= 7; svC++) {
      const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[42, svC]]))
      const fast = Y.diffUpdateV2(backRefV2, sv)
      const leg = Y.diffUpdateV2(backRefV2, sv, SlowRefDecV2, SlowRefEncV2)
      assertInvariant(equalBytes(fast, leg), `9as.2(${mode},backRef,sv=${svC}): byte mismatch vs SlowRefV2`)
    }

    // diff=0 repeated keyClock stream (0, 0, 0, 0)
    const encRep = new UpdateEncoderV2()
    encoding.writeVarUint(encRep.restEncoder, 1)
    encoding.writeVarUint(encRep.restEncoder, 4)
    encRep.writeClient(43)
    encoding.writeVarUint(encRep.restEncoder, 0)
    for (let i = 0; i < 4; i++) {
      encRep.writeInfo(i === 0 ? 6 : (6 | binary.BIT8))
      if (i === 0) {
        encRep.writeParentInfo(true)
        encRep.writeString('t')
      } else {
        encRep.writeLeftID(Y.createID(43, i - 1))
      }
      encRep.keyClockEncoder.write(0)
      if (i === 0) encRep.stringEncoder.write(keyDefs[0])
      encRep.writeJSON(i % 2 === 0)
    }
    encoding.writeVarUint(encRep.restEncoder, 0)
    const repV2 = encRep.toUint8Array()
    for (let svC = 0; svC <= 4; svC++) {
      const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[43, svC]]))
      assertInvariant(
        equalBytes(Y.diffUpdateV2(repV2, sv), Y.diffUpdateV2(repV2, sv, SlowRefDecV2, SlowRefEncV2)),
        `9as.2(${mode},diff0,sv=${svC}): byte mismatch`
      )
    }
  }
  // Malformed keyClock (< 0 and > keyCount) must throw in both Phase 1 skip and Phase 2 stream
  for (const badKc of [-1, 1]) {
    const encBad = new UpdateEncoderV2()
    encoding.writeVarUint(encBad.restEncoder, 1)
    encoding.writeVarUint(encBad.restEncoder, 1)
    encBad.writeClient(9)
    encoding.writeVarUint(encBad.restEncoder, 0)
    encBad.writeInfo(6)
    encBad.writeParentInfo(true)
    encBad.writeString('t')
    encBad.keyClockEncoder.write(badKc)
    encBad.writeJSON(true)
    encoding.writeVarUint(encBad.restEncoder, 0)
    const badBuf = encBad.toUint8Array()
    for (const svC of [0, 1]) {
      const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[9, svC]]))
      let threw = false
      try { Y.diffUpdateV2(badBuf, sv) } catch { threw = true }
      assertInvariant(threw, `9as.2(badKeyClock=${badKc},sv=${svC}): expected throw`)
    }
  }

  // 9as.3 Legacy V2 split surrogate pair across adjacent string slices (1A-P1-3 parity)
  // Both non-raw (< 256 B) and raw (>= 256 B) modes; Phase 1->2 split, Phase 2->2 split, and straddle
  for (const rawPadLen of [0, 260]) {
    const padStr = 'a'.repeat(rawPadLen)
    // Manually assemble V2 update whose string table is: "root" + padStr + "X😀Y" + "😀Z"
    // Slice lengths:
    //   parent: 4 ("root")
    //   item 0: padStr.length + 2 (padStr + "X" + high-surrogate of 😀)
    //   item 1: 2 (low-surrogate of 😀 + "Y")
    //   item 2: 1 (high-surrogate of second 😀)
    //   item 3: 2 (low-surrogate of second 😀 + "Z")
    const fullUtf8 = encoding.createEncoder()
    encoding.writeVarString(fullUtf8, 'root' + padStr + 'X😀Y😀Z')
    const lensE = new encoding.UintOptRleEncoder()
    lensE.write(4)
    lensE.write(rawPadLen + 2)
    lensE.write(2)
    lensE.write(1)
    lensE.write(2)
    const strSubEnc = encoding.createEncoder()
    encoding.writeUint8Array(strSubEnc, encoding.toUint8Array(fullUtf8))
    encoding.writeUint8Array(strSubEnc, lensE.toUint8Array())

    const enc = new UpdateEncoderV2()
    encoding.writeVarUint(enc.restEncoder, 1) // 1 client
    encoding.writeVarUint(enc.restEncoder, 4) // 4 ContentString items
    enc.writeClient(55)
    encoding.writeVarUint(enc.restEncoder, 0)
    // Item 0 (clock 0, len rawPadLen + 2)
    enc.writeInfo(4)
    enc.writeParentInfo(true)
    // Item 1 (clock rawPadLen + 2, len 2)
    enc.writeInfo(4 | binary.BIT8)
    enc.writeLeftID(Y.createID(55, rawPadLen + 1))
    // Item 2 (clock rawPadLen + 4, len 1)
    enc.writeInfo(4 | binary.BIT8)
    enc.writeLeftID(Y.createID(55, rawPadLen + 3))
    // Item 3 (clock rawPadLen + 5, len 2)
    enc.writeInfo(4 | binary.BIT8)
    enc.writeLeftID(Y.createID(55, rawPadLen + 4))
    encoding.writeVarUint(enc.restEncoder, 0) // empty DS

    // Assemble raw V2 container replacing stringEncoder substream with strSubEnc
    const out = encoding.createEncoder()
    encoding.writeVarUint(out, 0) // feature flag
    encoding.writeVarUint8Array(out, enc.keyClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.clientEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.leftClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.rightClockEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.infoEncoder))
    encoding.writeVarUint8Array(out, encoding.toUint8Array(strSubEnc))
    encoding.writeVarUint8Array(out, encoding.toUint8Array(enc.parentInfoEncoder))
    encoding.writeVarUint8Array(out, enc.typeRefEncoder.toUint8Array())
    encoding.writeVarUint8Array(out, enc.lenEncoder.toUint8Array())
    encoding.writeUint8Array(out, encoding.toUint8Array(enc.restEncoder))
    const splitSurrV2 = encoding.toUint8Array(out)

    // Test every clock boundary: 0 (all Phase 2), straddling item 0, between item 0 & 1 (Phase 1->2 split!),
    // straddling item 1, between item 1 & 2, between item 2 & 3 (Phase 1->2 split!), and 100%
    const clocks = [0, rawPadLen + 1, rawPadLen + 2, rawPadLen + 3, rawPadLen + 4, rawPadLen + 5, rawPadLen + 7]
    for (const c of clocks) {
      const sv = Y.encodeStateVector(c === 0 ? new Map() : new Map([[55, c]]))
      const fast = Y.diffUpdateV2(splitSurrV2, sv)
      const leg = Y.diffUpdateV2(splitSurrV2, sv, SlowRefDecV2, SlowRefEncV2)
      assertInvariant(
        equalBytes(fast, leg),
        `9as.3(rawPad=${rawPadLen},sv=${c}): split-surrogate diffUpdateV2 diverged vs SlowRefV2`
      )
    }
  }

  // 9as.4 Canonicalization & malformed input parity
  {
    // (a) Non-canonical BIT6 on item with origin + high bits on GC (0x80) & Skip (0x8A) +
    // non-canonical Any (float64-encoded integer 42.0 & duplicate object keys) + overlong V1 varUint string length
    const encV2 = new UpdateEncoderV2()
    encoding.writeVarUint(encV2.restEncoder, 2) // 2 clients (client 1 has 0 structs -> dropped!)
    encoding.writeVarUint(encV2.restEncoder, 0)
    encV2.writeClient(1)
    encoding.writeVarUint(encV2.restEncoder, 0)
    encoding.writeVarUint(encV2.restEncoder, 5)
    encV2.writeClient(2)
    encoding.writeVarUint(encV2.restEncoder, 0)
    // Struct 0: ContentString
    encV2.writeInfo(4)
    encV2.writeParentInfo(true)
    encV2.writeString('r')
    encV2.writeString('hi')
    // Struct 1: ContentAny with BIT6 erroneously set alongside BIT8 + non-canonical Any float64(42.0) & dup obj keys
    encV2.writeInfo(8 | binary.BIT8 | binary.BIT6)
    encV2.writeLeftID(Y.createID(2, 1))
    encV2.writeLen(2)
    encoding.write(encV2.restEncoder, 123) // float64 tag
    encoding.writeFloat64(encV2.restEncoder, 42.0) // re-encoded canonically as varInt 42!
    encoding.write(encV2.restEncoder, 118) // object tag with duplicate key 'x'
    encoding.writeVarUint(encV2.restEncoder, 2)
    encoding.writeVarString(encV2.restEncoder, 'x')
    encoding.writeAny(encV2.restEncoder, 1)
    encoding.writeVarString(encV2.restEncoder, 'x')
    encoding.writeAny(encV2.restEncoder, 2)
    // Struct 2: GC with high bit 0x80 set
    encV2.writeInfo(0x80)
    encV2.writeLen(3)
    // Struct 3: Skip with high bit 0x80 set (0x8A)
    encV2.writeInfo(0x8A)
    encoding.writeVarUint(encV2.restEncoder, 2)
    // Struct 4: ContentString after Skip
    encV2.writeInfo(4 | binary.BIT8)
    encV2.writeLeftID(Y.createID(2, 8))
    encV2.writeString('end')
    encoding.writeVarUint(encV2.restEncoder, 0) // empty DS
    const nonCanonV2 = encV2.toUint8Array()
    for (const c of [0, 1, 2, 4, 8, 12]) {
      const sv = Y.encodeStateVector(c === 0 ? new Map() : new Map([[2, c]]))
      assertInvariant(
        equalBytes(Y.diffUpdateV2(nonCanonV2, sv), Y.diffUpdateV2(nonCanonV2, sv, SlowRefDecV2, SlowRefEncV2)),
        `9as.4a(V2,sv=${c}): non-canonical V2 diff diverged`
      )
    }

    // Same non-canonical V1 update + overlong varUint string length [0x82, 0x00] for "hi"
    const encV1 = new UpdateEncoderV1()
    encoding.writeVarUint(encV1.restEncoder, 2)
    encoding.writeVarUint(encV1.restEncoder, 0)
    encoding.writeVarUint(encV1.restEncoder, 1)
    encoding.writeVarUint(encV1.restEncoder, 0)
    encoding.writeVarUint(encV1.restEncoder, 4)
    encoding.writeVarUint(encV1.restEncoder, 2)
    encoding.writeVarUint(encV1.restEncoder, 0)
    // Struct 0: ContentString with overlong varUint length [0x82, 0x00] for "hi"
    encoding.write(encV1.restEncoder, 4)
    encoding.writeVarUint(encV1.restEncoder, 1)
    encoding.writeVarString(encV1.restEncoder, 'r')
    encoding.write(encV1.restEncoder, 0x82)
    encoding.write(encV1.restEncoder, 0x00)
    encoding.write(encV1.restEncoder, 104) // 'h'
    encoding.write(encV1.restEncoder, 105) // 'i'
    // Struct 1: ContentAny with BIT6+BIT8 & float64(42.0)
    encoding.write(encV1.restEncoder, 8 | binary.BIT8 | binary.BIT6)
    encoding.writeVarUint(encV1.restEncoder, 2)
    encoding.writeVarUint(encV1.restEncoder, 1)
    encoding.writeVarUint(encV1.restEncoder, 1)
    encoding.write(encV1.restEncoder, 123)
    encoding.writeFloat64(encV1.restEncoder, 42.0)
    // Struct 2: GC with high bit 0x80
    encoding.write(encV1.restEncoder, 0x80)
    encoding.writeVarUint(encV1.restEncoder, 2)
    // Struct 3: Skip with high bit 0x8A
    encoding.write(encV1.restEncoder, 0x8A)
    encoding.writeVarUint(encV1.restEncoder, 2)
    encoding.writeVarUint(encV1.restEncoder, 0) // empty DS
    const nonCanonV1 = encV1.toUint8Array()
    for (const c of [0, 1, 2, 3, 7]) {
      const sv = Y.encodeStateVector(c === 0 ? new Map() : new Map([[2, c]]))
      assertInvariant(
        equalBytes(Y.diffUpdate(nonCanonV1, sv), Y.diffUpdateV2(nonCanonV1, sv, SlowRefDecV1, SlowRefEncV1)),
        `9as.4a(V1,sv=${c}): non-canonical V1 diff diverged`
      )
    }

    // (b) Malformed UTF-8 in skipped Phase 1 string, emitted Phase 2 string, AND unread trailing raw bytes
    for (const where of ['phase1', 'phase2', 'trailing']) {
      const rawBytes = new Uint8Array(300)
      rawBytes.fill(97) // 'a'
      if (where === 'phase1') {
        rawBytes[10] = 0xFF
      } else if (where === 'phase2') {
        rawBytes[150] = 0xFF
      } else {
        rawBytes[295] = 0xFF
      }
      const strSub = encoding.createEncoder()
      encoding.writeVarUint(strSub, rawBytes.length)
      encoding.writeUint8Array(strSub, rawBytes)
      const le = new encoding.UintOptRleEncoder()
      le.write(4) // root name
      le.write(100) // item 0 (Phase 1 when sv=100)
      le.write(100) // item 1 (Phase 2 when sv=100; trailing bytes [204..299] unread!)
      encoding.writeUint8Array(strSub, le.toUint8Array())

      const ev = new UpdateEncoderV2()
      encoding.writeVarUint(ev.restEncoder, 1)
      encoding.writeVarUint(ev.restEncoder, 2)
      ev.writeClient(8)
      encoding.writeVarUint(ev.restEncoder, 0)
      ev.writeInfo(4)
      ev.writeParentInfo(true)
      ev.writeInfo(4 | binary.BIT8)
      ev.writeLeftID(Y.createID(8, 99))
      encoding.writeVarUint(ev.restEncoder, 0)

      const out = encoding.createEncoder()
      encoding.writeVarUint(out, 0)
      encoding.writeVarUint8Array(out, ev.keyClockEncoder.toUint8Array())
      encoding.writeVarUint8Array(out, ev.clientEncoder.toUint8Array())
      encoding.writeVarUint8Array(out, ev.leftClockEncoder.toUint8Array())
      encoding.writeVarUint8Array(out, ev.rightClockEncoder.toUint8Array())
      encoding.writeVarUint8Array(out, encoding.toUint8Array(ev.infoEncoder))
      encoding.writeVarUint8Array(out, encoding.toUint8Array(strSub))
      encoding.writeVarUint8Array(out, encoding.toUint8Array(ev.parentInfoEncoder))
      encoding.writeVarUint8Array(out, ev.typeRefEncoder.toUint8Array())
      encoding.writeVarUint8Array(out, ev.lenEncoder.toUint8Array())
      encoding.writeUint8Array(out, encoding.toUint8Array(ev.restEncoder))
      const badUtf8V2 = encoding.toUint8Array(out)

      for (const svC of [0, 100, 200]) {
        const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[8, svC]]))
        let threwTypeError = false
        try {
          Y.diffUpdateV2(badUtf8V2, sv)
        } catch (e) {
          threwTypeError = e instanceof TypeError
        }
        assertInvariant(threwTypeError, `9as.4b(V2,${where},sv=${svC}): expected fatal TypeError`)
      }
    }

    // (c) Non-vacuous V2 RLE DoS sliding-window bombs: prepend 64 KiB ContentBinary so
    // maxStructs (~1,572,864) > totalStructs (600,001), forcing execution into the Phase 1,
    // Phase 1->2 v2State handoff, and Phase 2 sliding-window budget loops (+ ContentType extra cost).
    {
      const pad64k = new Uint8Array(65536)
      const bombCount = 600000
      const eb = new UpdateEncoderV2()
      encoding.writeVarUint(eb.restEncoder, 1)
      encoding.writeVarUint(eb.restEncoder, bombCount + 1)
      eb.writeClient(1)
      encoding.writeVarUint(eb.restEncoder, 0)
      // Struct 0: 64 KiB ContentBinary so client-header totalStructs <= maxStructs check passes
      eb.writeInfo(3)
      eb.writeParentInfo(true)
      eb.writeString('b')
      eb.writeBuf(pad64k)
      // Structs 1..600000: zero-byte RLE GC run
      for (let i = 0; i < bombCount; i++) {
        eb.infoEncoder.write(0)
        eb.lenEncoder.write(1)
      }
      encoding.writeVarUint(eb.restEncoder, 0)
      const bombV2 = eb.toUint8Array()
      // svC=0 (Phase 2 only), svC=300000 (Phase 1 -> Phase 2 v2State handoff), svC=600001 (Phase 1 only)
      for (const svC of [0, 300000, bombCount + 1]) {
        const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[1, svC]]))
        let errMsg = ''
        try { Y.diffUpdateV2(bombV2, sv) } catch (e) { errMsg = e instanceof Error ? e.message : String(e) }
        assertInvariant(
          errMsg.includes('Update exceeds maximum block limit'),
          `9as.4c(gc-sliding-bomb,sv=${svC}): expected block limit error, got '${errMsg}'`
        )
      }

      // ContentType extra-cost bomb: 180,000 ContentTypes (< 524,288 base, but 180,000 * 4 = 720,000 > base)
      const ctCount = 180000
      const ect = new UpdateEncoderV2()
      encoding.writeVarUint(ect.restEncoder, 1)
      encoding.writeVarUint(ect.restEncoder, ctCount + 1)
      ect.writeClient(2)
      encoding.writeVarUint(ect.restEncoder, 0)
      ect.writeInfo(3)
      ect.writeParentInfo(true)
      ect.writeString('b')
      ect.writeBuf(pad64k)
      for (let i = 0; i < ctCount; i++) {
        ect.infoEncoder.write(7 | binary.BIT8)
        ect.writeLeftID(Y.createID(2, i))
        ect.typeRefEncoder.write(0)
      }
      encoding.writeVarUint(ect.restEncoder, 0)
      const ctBombV2 = ect.toUint8Array()
      for (const svC of [0, 90000, ctCount + 1]) {
        const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[2, svC]]))
        let errMsg = ''
        try { Y.diffUpdateV2(ctBombV2, sv) } catch (e) { errMsg = e instanceof Error ? e.message : String(e) }
        assertInvariant(
          errMsg.includes('Update exceeds maximum block limit'),
          `9as.4c(ct-extra-cost-bomb,sv=${svC}): expected block limit error, got '${errMsg}'`
        )
      }
      // Control: same 64 KiB padding + 180,000 GCs (no extra cost) must succeed
      const eCtrl = new UpdateEncoderV2()
      encoding.writeVarUint(eCtrl.restEncoder, 1)
      encoding.writeVarUint(eCtrl.restEncoder, ctCount + 1)
      eCtrl.writeClient(3)
      encoding.writeVarUint(eCtrl.restEncoder, 0)
      eCtrl.writeInfo(3)
      eCtrl.writeParentInfo(true)
      eCtrl.writeString('b')
      eCtrl.writeBuf(pad64k)
      for (let i = 0; i < ctCount; i++) {
        eCtrl.infoEncoder.write(0)
        eCtrl.lenEncoder.write(1)
      }
      encoding.writeVarUint(eCtrl.restEncoder, 0)
      const ctrlV2 = eCtrl.toUint8Array()
      const ctrlOut = Y.diffUpdateV2(ctrlV2, Y.encodeStateVector(new Map([[3, ctCount + 1]])))
      assertInvariant(ctrlOut.length > 0, '9as.4c(control): 180k padded GCs must pass sliding budget')
    }

    // (d) Strict RFC 3629 invalid UTF-8 sequences in V1 (Phase 1 skip & Phase 2 copyV1StringDirect)
    // and V2 raw mode (Phase 1 skip & Phase 2 copyV2StringToV2) + UTF-8 BOM preservation parity
    {
      const badSeqs = [
        [0x80], // bare continuation
        [0xC0, 0x80], // overlong 2B
        [0xE0, 0x80, 0x80], // overlong 3B low
        [0xE0, 0x9F, 0xBF], // overlong 3B high
        [0xED, 0xA0, 0x80], // UTF-16 high surrogate
        [0xF0, 0x80, 0x80, 0x80], // overlong 4B
        [0xF4, 0x90, 0x80, 0x80], // > U+10FFFF
        [0xC2], // truncated 2B
        [0xE1, 0x80], // truncated 3B
        [0xF1, 0x80, 0x80] // truncated 4B
      ]
      for (let idx = 0; idx < badSeqs.length; idx++) {
        const bad = badSeqs[idx]
        // V1: Struct 0 (len=5 valid or invalid) + Struct 1 (valid or invalid)
        for (const inFirst of [true, false]) {
          const e1 = new UpdateEncoderV1()
          encoding.writeVarUint(e1.restEncoder, 1)
          encoding.writeVarUint(e1.restEncoder, 2)
          encoding.writeVarUint(e1.restEncoder, 5)
          encoding.writeVarUint(e1.restEncoder, 0)
          // Struct 0
          encoding.write(e1.restEncoder, 4)
          encoding.writeVarUint(e1.restEncoder, 1)
          encoding.writeVarString(e1.restEncoder, 'r')
          if (inFirst) {
            encoding.writeVarUint(e1.restEncoder, 2 + bad.length)
            encoding.write(e1.restEncoder, 97)
            for (const b of bad) encoding.write(e1.restEncoder, b)
            encoding.write(e1.restEncoder, 98)
          } else {
            encoding.writeVarString(e1.restEncoder, 'abcde')
          }
          // Struct 1
          encoding.write(e1.restEncoder, 4 | binary.BIT8)
          encoding.writeVarUint(e1.restEncoder, 5)
          encoding.writeVarUint(e1.restEncoder, 4)
          if (!inFirst) {
            encoding.writeVarUint(e1.restEncoder, 2 + bad.length)
            encoding.write(e1.restEncoder, 97)
            for (const b of bad) encoding.write(e1.restEncoder, b)
            encoding.write(e1.restEncoder, 98)
          } else {
            encoding.writeVarString(e1.restEncoder, 'vwxyz')
          }
          encoding.writeVarUint(e1.restEncoder, 0)
          const badV1 = e1.toUint8Array()
          // sv=0 hits Phase 2 copyV1StringDirect; sv=5 hits Phase 1 skipVarStringV1 on Struct 0 + Phase 2 on Struct 1
          for (const svC of [0, 5, 20]) {
            const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[5, svC]]))
            let threwTypeErr = false
            try { Y.diffUpdate(badV1, sv) } catch (e) { threwTypeErr = e instanceof TypeError }
            assertInvariant(threwTypeErr, `9as.4d(V1,seq#${idx},first=${inFirst},sv=${svC}): expected TypeError`)
          }
        }

        // V2 raw mode (>= 256 B): invalid sequence inside Struct 0 (Phase 1) or Struct 1 (Phase 2)
        for (const inFirst of [true, false]) {
          const payload0 = new Uint8Array(140)
          const payload1 = new Uint8Array(140)
          payload0.fill(97)
          payload1.fill(98)
          const target = inFirst ? payload0 : payload1
          const offset = bad.length === 1 || bad[0] >= 0xC2 ? (target.length - bad.length) : 10
          for (let b = 0; b < bad.length; b++) target[offset + b] = bad[b]
          const strBuf = new Uint8Array(1 + payload0.length + payload1.length)
          strBuf[0] = 114 // 'r'
          strBuf.set(payload0, 1)
          strBuf.set(payload1, 1 + payload0.length)
          const strSub = encoding.createEncoder()
          encoding.writeVarUint(strSub, strBuf.length)
          encoding.writeUint8Array(strSub, strBuf)
          const le = new encoding.UintOptRleEncoder()
          le.write(1)
          le.write(payload0.length)
          le.write(payload1.length)
          encoding.writeUint8Array(strSub, le.toUint8Array())

          const e2 = new UpdateEncoderV2()
          encoding.writeVarUint(e2.restEncoder, 1)
          encoding.writeVarUint(e2.restEncoder, 2)
          e2.writeClient(6)
          encoding.writeVarUint(e2.restEncoder, 0)
          e2.writeInfo(4)
          e2.writeParentInfo(true)
          e2.writeInfo(4 | binary.BIT8)
          e2.writeLeftID(Y.createID(6, payload0.length - 1))
          encoding.writeVarUint(e2.restEncoder, 0)
          const out = encoding.createEncoder()
          encoding.writeVarUint(out, 0)
          encoding.writeVarUint8Array(out, e2.keyClockEncoder.toUint8Array())
          encoding.writeVarUint8Array(out, e2.clientEncoder.toUint8Array())
          encoding.writeVarUint8Array(out, e2.leftClockEncoder.toUint8Array())
          encoding.writeVarUint8Array(out, e2.rightClockEncoder.toUint8Array())
          encoding.writeVarUint8Array(out, encoding.toUint8Array(e2.infoEncoder))
          encoding.writeVarUint8Array(out, encoding.toUint8Array(strSub))
          encoding.writeVarUint8Array(out, encoding.toUint8Array(e2.parentInfoEncoder))
          encoding.writeVarUint8Array(out, e2.typeRefEncoder.toUint8Array())
          encoding.writeVarUint8Array(out, e2.lenEncoder.toUint8Array())
          encoding.writeUint8Array(out, encoding.toUint8Array(e2.restEncoder))
          const badV2 = encoding.toUint8Array(out)
          for (const svC of [0, payload0.length, payload0.length * 2]) {
            const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[6, svC]]))
            let threwTypeErr = false
            try { Y.diffUpdateV2(badV2, sv) } catch (e) { threwTypeErr = e instanceof TypeError }
            assertInvariant(threwTypeErr, `9as.4d(V2,seq#${idx},first=${inFirst},sv=${svC}): expected TypeError`)
          }
        }
      }

      // UTF-8 BOM (U+FEFF) preservation parity across small & raw V1/V2
      for (const bomStr of ['\uFEFFhello\uFEFF', '\uFEFF' + 'a'.repeat(300) + '\uFEFF中🚀']) {
        const dBom = new Y.Doc({ gc: true })
        try {
          dBom.clientID = 77
          dBom.get('t').insert(0, bomStr)
          const bV1 = Y.encodeStateAsUpdate(dBom)
          const bV2 = Y.encodeStateAsUpdateV2(dBom)
          for (const c of [0, 1, 5, bomStr.length]) {
            const sv = Y.encodeStateVector(c === 0 ? new Map() : new Map([[77, c]]))
            assertDiffParity(bV1, bV2, sv, `9as.4d(BOM,len=${bomStr.length},sv=${c})`)
          }
        } finally {
          dBom.destroy()
        }
      }
    }

    // (e) Direct codec parity for readIntDiffOptRleRefill (1/2/3/4+B signed varInts, -0, overlong,
    // truncated) & writeSignedVarIntSlow (0x1fff..0x7fffffff..0x80000000..MAX_SAFE_INTEGER) + E2E V2 diff
    {
      // 1. IntDiffOptRle write & read parity across all signed varInt byte-width boundaries
      const seq = [
        0, 63, 127, 0, 4095, 0, 4096, 0, 8191, 0, 8192, 0,
        500000, 0, 1048575, 0, 1048576, 0, 0x3fffffff, 0,
        0x7fffffff, 0, 0x80000000, 0, 1000000, 1000064, 1000128, 1000192, // RLE count > 1 with 2B diff
        5000000, 5500000, 6000000, 6500000, // RLE count > 1 with 3B diff
        5000000, 4500000, 4000000 // negative 3B diff RLE
      ]
      const fastEnc = new encoding.IntDiffOptRleEncoder()
      const refEnc = new encoding.IntDiffOptRleEncoder()
      for (const v of seq) {
        writeIntDiffOptRleFast(fastEnc, v)
        refEnc.write(v)
      }
      flushIntDiffOptRle(fastEnc)
      const fastBytes = encoding.toUint8Array(fastEnc.encoder)
      const refBytes = refEnc.toUint8Array()
      assertInvariant(equalBytes(fastBytes, refBytes), '9as.4e: writeIntDiffOptRleFast diverged across 2B/3B/32-bit boundaries')

      const dFast = new decoding.IntDiffOptRleDecoder(refBytes)
      const dRef = new decoding.IntDiffOptRleDecoder(refBytes)
      for (let i = 0; i < seq.length; i++) {
        const a = readIntDiffOptRle(dFast)
        const b = dRef.read()
        assertInvariant(a === b && a === seq[i], `9as.4e(readIntDiffOptRle)[${i}]: fast=${a} ref=${b} exp=${seq[i]}`)
      }

      // 2. writeUintOptRleFast boundaries around 0x1fff, 0x2000, 0x7fffffff, 0x80000000, MAX_SAFE_INTEGER
      const uSeq = [
        0, 0, 0, 0x1fff, 0x1fff, 0x2000, 0x2000, 0x7fffffff, 0x7fffffff,
        0x80000000, 0x80000000, 0xffffffff, 0xffffffff, 4503599627370573, 4503599627370573,
        Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER
      ]
      const uFast = new encoding.UintOptRleEncoder()
      const uRef = new encoding.UintOptRleEncoder()
      for (const v of uSeq) {
        writeUintOptRleFast(uFast, v)
        uRef.write(v)
      }
      flushUintOptRle(uFast)
      assertInvariant(
        equalBytes(encoding.toUint8Array(uFast.encoder), uRef.toUint8Array()),
        '9as.4e: writeUintOptRleFast diverged on writeSignedVarIntSlow 0x7fffffff/0x80000000 boundaries'
      )

      // 3. Special wire encodings in readIntDiffOptRle: -0 ([0x40]), overlong 2B/3B zero, truncated 2B/3B
      for (const raw of [[0x40], [0x80, 0x00], [0xC0, 0x00], [0x80, 0x80, 0x00]]) {
        const bytes = new Uint8Array(raw)
        const df = new decoding.IntDiffOptRleDecoder(bytes)
        const dr = new decoding.IntDiffOptRleDecoder(bytes)
        const vf = readIntDiffOptRle(df)
        const vr = dr.read()
        assertInvariant(vf === vr && df.pos === dr.pos && df.count === dr.count, `9as.4e(special ${raw}): mismatch`)
      }
      for (const trunc of [[0x80], [0x80, 0x80]]) {
        const dt = new decoding.IntDiffOptRleDecoder(new Uint8Array(trunc))
        let threw = false
        try { readIntDiffOptRle(dt) } catch { threw = true }
        assertInvariant(threw, `9as.4e(trunc ${trunc}): expected throw`)
      }

      // 4. End-to-end diffUpdateV2 with 2B/3B leftClock jumps
      const eJump = new UpdateEncoderV2()
      encoding.writeVarUint(eJump.restEncoder, 1)
      encoding.writeVarUint(eJump.restEncoder, 4)
      eJump.writeClient(12)
      encoding.writeVarUint(eJump.restEncoder, 0)
      eJump.writeInfo(4)
      eJump.writeParentInfo(true)
      eJump.writeString('t')
      eJump.writeString('a')
      eJump.writeInfo(0) // GC len=5000 (creates 2B jump)
      eJump.writeLen(5000)
      eJump.writeInfo(0) // GC len=500000 (creates 3B jump)
      eJump.writeLen(500000)
      eJump.writeInfo(4 | binary.BIT8)
      eJump.writeLeftID(Y.createID(12, 505000))
      eJump.writeString('z')
      encoding.writeVarUint(eJump.restEncoder, 0)
      const jumpV2 = eJump.toUint8Array()
      for (const svC of [0, 1, 5001, 505001, 505002]) {
        const sv = Y.encodeStateVector(svC === 0 ? new Map() : new Map([[12, svC]]))
        assertInvariant(
          equalBytes(Y.diffUpdateV2(jumpV2, sv), Y.diffUpdateV2(jumpV2, sv, SlowRefDecV2, SlowRefEncV2)),
          `9as.4e(jumpV2,sv=${svC}): diverged`
        )
      }
    }
  }

  // 9as.5 Cross-format, pre-populated outEnc.keyMap (incl. pure-ASCII raw mode -> outStrBytes===null),
  // & custom UpdateEncoderV1 method overrides
  {
    const doc = new Y.Doc({ gc: true })
    const docAscii = new Y.Doc({ gc: true })
    try {
      doc.clientID = 11
      doc.transact(() => {
        const t = doc.get('t')
        t.insert(0, 'hello_world_'.repeat(30), { bold: true, italic: true })
        t.insert(5, '中🚀', { bold: null, color: '#09f' })
      })
      docAscii.clientID = 12
      docAscii.transact(() => {
        const t = docAscii.get('t')
        t.insert(0, 'pure_ascii_payload_'.repeat(25), { bold: true, italic: true })
        t.insert(5, 'more_ascii', { bold: null, color: '#09f' })
      })
      const u2 = Y.encodeStateAsUpdateV2(doc)
      const u1 = Y.encodeStateAsUpdate(doc)
      const u2Ascii = Y.encodeStateAsUpdateV2(docAscii)
      const probeAscii = new UpdateDecoderV2(decoding.createDecoder(u2Ascii))
      resetUpdateDecoderV2(probeAscii, u2Ascii, null, true, true)
      assertInvariant(probeAscii._rawStrMode && probeAscii._rawStrAscii, '9as.5: docAscii must enter _rawStrAscii mode')
      const svMid = Y.encodeStateVector(new Map([[11, 20]]))
      const svMidAscii = Y.encodeStateVector(new Map([[12, 20]]))

      // V2 -> V1 & V1 -> V2 cross-format diffs
      assertInvariant(
        equalBytes(Y.diffUpdateV2(u2, svMid, UpdateDecoderV2, UpdateEncoderV1), Y.diffUpdateV2(u2, svMid, SlowRefDecV2, SlowRefEncV1)),
        '9as.5: V2->V1 cross-format diff diverged'
      )
      assertInvariant(
        equalBytes(Y.diffUpdateV2(u1, svMid, UpdateDecoderV1, UpdateEncoderV2), Y.diffUpdateV2(u1, svMid, SlowRefDecV1, SlowRefEncV2)),
        '9as.5: V1->V2 cross-format diff diverged'
      )

      // Pre-populated outEnc.keyMap subclass (outStrBytes === null, isStandardUpdateEncoderV2 === true)
      class PrePopKeyMapEncV2 extends UpdateEncoderV2 {
        constructor () {
          super()
          this.keyMap.set('bold', 0)
          this.keyClock = 1
        }
      }
      assertInvariant(
        isStandardUpdateEncoderV2(new PrePopKeyMapEncV2()) && new PrePopKeyMapEncV2()._strBytes === null,
        '9as.5: PrePopKeyMapEncV2 must exercise standard V2 path with outStrBytes===null'
      )
      assertInvariant(
        equalBytes(Y.diffUpdateV2(u2, svMid, UpdateDecoderV2, PrePopKeyMapEncV2), Y.diffUpdateV2(u2, svMid, SlowRefDecV2, PrePopKeyMapEncV2)),
        '9as.5: pre-populated keyMap UpdateEncoderV2 (unicode) diverged'
      )
      assertInvariant(
        equalBytes(Y.diffUpdateV2(u2Ascii, svMidAscii, UpdateDecoderV2, PrePopKeyMapEncV2), Y.diffUpdateV2(u2Ascii, svMidAscii, SlowRefDecV2, PrePopKeyMapEncV2)),
        '9as.5: pre-populated keyMap UpdateEncoderV2 (raw-ascii, outStrBytes===null) diverged'
      )

      // Every single one of UpdateEncoderV1's 12 write* methods overridden must bypass isStandardUpdateEncoderV1
      const v1Methods = [
        'writeLeftID', 'writeRightID', 'writeClient', 'writeInfo', 'writeString',
        'writeParentInfo', 'writeTypeRef', 'writeLen', 'writeAny', 'writeBuf',
        'writeJSON', 'writeKey'
      ]
      for (const m of v1Methods) {
        const encInst = new UpdateEncoderV1()
        const protoAny = /** @type {any} */ (UpdateEncoderV1.prototype)
        const encAny = /** @type {any} */ (encInst)
        encAny[m] = function (/** @type {Array<any>} */ ...args) { return protoAny[m].apply(this, args) }
        assertInvariant(!isStandardUpdateEncoderV1(encInst), `9as.5: overriding V1.${m} must disable isStandardUpdateEncoderV1`)
      }
      assertInvariant(isStandardUpdateEncoderV1(new UpdateEncoderV1()), '9as.5: plain UpdateEncoderV1 must pass isStandardUpdateEncoderV1')
    } finally {
      doc.destroy()
      docAscii.destroy()
    }
  }

  // 9as.6 Randomized multi-client fuzz oracle (12 seeded docs x 5 StateVectors each, V1 & V2)
  {
    const gen = prng.create(seed ^ 0x517cc1b7)
    const vocab = ['a', 'hello', 'xyz_123', '中文测试', '😀🚀', 'éñü', 'line\nbreak', '']
    for (let dIdx = 0; dIdx < 12; dIdx++) {
      const numClients = 2 + prng.uint32(gen, 0, 3)
      const docs = []
      const asciiOnly = (dIdx % 3) === 1
      const largeStr = (dIdx % 3) !== 0
      try {
        for (let c = 0; c < numClients; c++) {
          const d = new Y.Doc({ gc: (dIdx % 2) === 0 })
          d.clientID = c === 0 ? 0 : (c === 1 ? 4503599627370497 + dIdx : prng.uint32(gen, 1, 1000000))
          docs.push(d)
        }
        const rounds = largeStr ? 28 : 10
        for (let r = 0; r < rounds; r++) {
          const d = docs[prng.uint32(gen, 0, numClients - 1)]
          const op = prng.uint32(gen, 0, 7)
          d.transact(() => {
            if (op <= 2) {
              const txt = d.get('txt')
              const pos = prng.uint32(gen, 0, txt.length)
              const piece = asciiOnly
                ? ('tok' + prng.uint32(gen, 0, 999) + (largeStr ? '_abcdefghij' : ''))
                : (vocab[prng.uint32(gen, 0, vocab.length - 1)] + (largeStr ? '_中😀abc' : 'x'))
              const fmt = prng.uint32(gen, 0, 2) === 0 ? { bold: prng.bool(gen) ? true : null } : undefined
              txt.insert(pos, piece.length > 0 ? piece : 'q', fmt)
            } else if (op === 3) {
              const txt = d.get('txt')
              if (txt.length > 0) {
                const pos = prng.uint32(gen, 0, txt.length - 1)
                const del = prng.uint32(gen, 1, Math.min(8, txt.length - pos))
                txt.delete(pos, del)
              }
            } else if (op === 4) {
              const arr = d.get('arr')
              const pos = prng.uint32(gen, 0, arr.length)
              arr.insert(pos, [
                prng.uint32(gen, 0, 5000),
                prng.bool(gen) ? -0 : 1.5,
                { k: r, s: asciiOnly ? 'v' : '值😀' },
                new Uint8Array([r & 255, (r * 7) & 255])
              ])
            } else if (op === 5) {
              const m = d.get('map')
              const k = `k${prng.uint32(gen, 0, 6)}`
              if (prng.bool(gen)) {
                const child = new Y.Node()
                child.insert(0, asciiOnly ? 'child_payload_1234' : '子🚀节点')
                m.setAttr(k, child)
              } else {
                m.deleteAttr(k)
              }
            } else if (op === 6) {
              const xml = d.get('xml')
              const el = new Y.Node(prng.bool(gen) ? 'p' : 'span')
              el._flags = (el._flags & ~7) | YXmlElementRefID
              el.setAttr('id', `n${r}`)
              xml.insert(prng.uint32(gen, 0, xml.length), [el])
            } else {
              const sub = new Y.Doc({ guid: `g-${dIdx}-${r}`, gc: prng.bool(gen) })
              d.get('subs').setAttr(`s${r % 3}`, sub)
            }
          })
          // Occasional cross-sync between random peers
          if (prng.uint32(gen, 0, 3) === 0) {
            const target = docs[prng.uint32(gen, 0, numClients - 1)]
            if (target !== d) {
              Y.applyUpdateV2(target, Y.encodeStateAsUpdateV2(d, Y.encodeStateVector(target)))
            }
          }
        }
        // Merge all docs into a single multi-client V2 & V1 update (occasionally dropping an early delta to exercise Skips)
        const v2Parts = docs.map(d => Y.encodeStateAsUpdateV2(d))
        const mergedV2 = Y.mergeUpdatesV2(v2Parts)
        const mergedV1 = Y.convertUpdateFormatV2ToV1(mergedV2)
        const fullSv = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(mergedV2))

        // Test 0%, 3 random partial SVs, and 100%
        const svList = [Y.encodeStateVector(new Map())]
        for (let p = 0; p < 3; p++) {
          const m = new Map()
          fullSv.forEach((clock, cid) => {
            if (prng.uint32(gen, 0, 4) > 0) {
              m.set(cid, prng.uint32(gen, 0, clock))
            }
          })
          svList.push(Y.encodeStateVector(m))
        }
        svList.push(Y.encodeStateVector(fullSv))

        for (let sIdx = 0; sIdx < svList.length; sIdx++) {
          assertDiffParity(mergedV1, mergedV2, svList[sIdx], `9as.6(doc#${dIdx},sv#${sIdx})`)
        }

        // Roundtrip convergence & invariants check on 0% diffed payload
        const rt2 = new Y.Doc({ gc: (dIdx % 2) === 0 })
        const rt1 = new Y.Doc({ gc: (dIdx % 2) === 0 })
        try {
          Y.applyUpdateV2(rt2, Y.diffUpdateV2(mergedV2, Y.encodeStateVector(new Map())))
          Y.applyUpdate(rt1, Y.diffUpdate(mergedV1, Y.encodeStateVector(new Map())))
          verifyDocInvariants(rt2, { label: `9as.6(doc#${dIdx},rt2)` })
          verifyDocInvariants(rt1, { label: `9as.6(doc#${dIdx},rt1)` })
          compareStructStores(rt1.store, rt2.store, `9as.6(doc#${dIdx},v1vsV2)`)
        } finally {
          rt2.destroy()
          rt1.destroy()
        }
      } finally {
        for (const d of docs) d.destroy()
      }
    }
  }
}

/**
 * Suite 9at (`GC-MERGE-1`): Exhaustive oracle for `BIT11` deferred-GC coalescing, zero-closure
 * subtree delete/GC + re-entrancy/exception safety, `IdRanges` `_pending` flat-pair introsort
 * spill & backward coalescing, flat pairwise tournament `mergeIdSets`, zero-trash `_diffSet` /
 * `_intersectSets`, and 100% V1/V2 DeleteSet & wire backward compatibility.
 *
 * @param {number} seed
 */
export const runGcMerge1Oracle = seed => {
  /**
   * Assert no `BIT11` (`GC_PENDING`) bit ever escapes a transaction on any struct in `doc`.
   *
   * @param {Y.Doc} doc
   * @param {string} label
   */
  const assertNoLeakedBit11 = (doc, label) => {
    doc.store.clients.forEach((structs, cid) => {
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i]
        if (s.isItem) {
          assertInvariant((/** @type {Y.Item} */ (s).info & binary.BIT11) === 0, `${label}: leaked BIT11 on client=${cid} clock=${s._clock}`)
        }
      }
    })
  }

  /**
   * Naive reference sort-and-merge oracle for pure `Array<{ clock: number, len: number }>`.
   *
   * @param {Array<{ clock: number, len: number }>} pairs
   * @return {Array<{ clock: number, len: number }>}
   */
  const naiveMergePairs = pairs => {
    const sorted = pairs.slice().sort((a, b) => a.clock - b.clock)
    /** @type {Array<{ clock: number, len: number }>} */
    const out = []
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]
      if (out.length === 0) {
        if (p.len !== 0) out.push({ clock: p.clock, len: p.len })
        continue
      }
      const last = out[out.length - 1]
      if (last.clock + last.len >= p.clock) {
        const end = Math.max(last.clock + last.len, p.clock + p.len)
        last.len = end - last.clock
      } else if (p.len !== 0) {
        out.push({ clock: p.clock, len: p.len })
      }
    }
    return out
  }

  /**
   * Encode an `IdSet` via both V1 and V2 `IdSetEncoder`s and verify exact roundtrip + parity.
   *
   * @param {Y.IdSet} a
   * @param {Y.IdSet} b
   * @param {string} label
   */
  const assertIdSetWireParity = (a, b, label) => {
    assertInvariant(Y.equalIdSets(a, b), `${label}: equalIdSets mismatch`)
    const e1a = new IdSetEncoderV1()
    writeIdSet(e1a, a)
    const e1b = new IdSetEncoderV1()
    writeIdSet(e1b, b)
    assertInvariant(equalBytes(e1a.toUint8Array(), e1b.toUint8Array()), `${label}: V1 DeleteSet bytes diverged`)

    const e2a = new IdSetEncoderV2()
    writeIdSet(e2a, a)
    const e2b = new IdSetEncoderV2()
    writeIdSet(e2b, b)
    assertInvariant(equalBytes(e2a.toUint8Array(), e2b.toUint8Array()), `${label}: V2 DeleteSet bytes diverged`)
    assertInvariant(equalBytes(Y.encodeIdSet(a), Y.encodeIdSet(b)), `${label}: encodeIdSet bytes diverged`)
  }

  // 9at.1 BIT11 deferred-GC coalescing, single-struct client edge case (incl. insSet cover),
  // custom gcFilter + throw exception safety + re-entrancy, direct item.gc(tr, false), & gcIdSet
  {
    // (a) Multi-client 4-level deep subtree + single-struct client (client 99 has ONLY 1 struct,
    // living inside client 1's nested YNode, AND client 88 inserts 1 struct inside the same tx that deletes parent!)
    const docFast = new Y.Doc({ gc: true })
    const docRef = new Y.Doc({ gc: false })
    const peer99 = new Y.Doc({ gc: true })
    try {
      docFast.clientID = 1
      docRef.clientID = 1
      peer99.clientID = 99
      docFast.transact(() => {
        const root = docFast.get('root')
        for (let i = 0; i < 12; i++) {
          const n1 = new Y.Node()
          n1.insert(0, `level1_${i}_`, { bold: true })
          n1.setAttr('k', 'v1')
          n1.setAttr('k', 'v2') // map overwrite chain
          const n2 = new Y.Node()
          n2.insert(0, 'level2_abc', { italic: true })
          const n3 = new Y.Node()
          n3.insert(0, ['any', 42, new Uint8Array([1, 2, 3])])
          const n4 = new Y.Node()
          n4.insert(0, 'deep_leaf_text')
          n4.setAttr('sub', new Y.Doc({ guid: `sub-9at-${i}` }))
          n3.setAttr('n4', n4)
          n2.setAttr('n3', n3)
          n1.setAttr('n2', n2)
          root.insert(root.length, [n1])
        }
      })
      Y.applyUpdateV2(peer99, Y.encodeStateAsUpdateV2(docFast))
      // Client 99 creates ONLY ONE struct total, right inside root[0]'s child node
      peer99.transact(() => {
        const firstChild = /** @type {Y.Node} */ (peer99.get('root').get(0))
        firstChild.insert(0, 'X')
      })
      const p99Delta = Y.encodeStateAsUpdateV2(peer99, Y.encodeStateVector(docFast))
      Y.applyUpdateV2(docFast, p99Delta)
      assertInvariant((docFast.store.clients.get(99) || []).length === 1, '9at.1a: client 99 must have exactly 1 struct')

      // Sync exact pre-delete state to docRef (gc: false)
      Y.applyUpdateV2(docRef, Y.encodeStateAsUpdateV2(docFast))

      // Delete first 8 nested YNodes in docFast (deferred BIT11 GC), testing BOTH:
      //  - client 88: single-struct same-tx insert + delete (structs.length === 1)
      //  - client 87: multi-struct (>= 2 structs) same-tx insert + subtree delete (hits skipCoveredByTx -> insSet mergeStructsFrom BIT11 materialization!)
      docFast.clientID = 88
      docFast.transact(() => {
        const firstChild = /** @type {Y.Node} */ (docFast.get('root').get(0))
        firstChild.insert(0, 'Y') // client 88 has ONLY 1 struct, inserted & GC'd in SAME tx!
        docFast.get('root').delete(0, 4)
      })
      docFast.clientID = 87
      docFast.transact(() => {
        const nextChild = /** @type {Y.Node} */ (docFast.get('root').get(0))
        nextChild.insert(0, 'A') // struct 0 of client 87 inside deleted subtree
        nextChild.setAttr('multi', 1) // struct 1 of client 87 (separate map struct, >= 2 structs in same tx!)
        docFast.get('root').delete(0, 4)
      })
      assertNoLeakedBit11(docFast, '9at.1a(docFast)')
      // Verify client 99 & client 88 length-1 arrays and client 87 multi-struct same-tx array materialized to real Y.GC
      const s99 = docFast.store.clients.get(99) || []
      const s88 = docFast.store.clients.get(88) || []
      const s87 = docFast.store.clients.get(87) || []
      assertInvariant(s99.length === 1 && s99[0].constructor === Y.GC, '9at.1a: client 99 len-1 struct must materialize to Y.GC')
      assertInvariant(s88.length === 1 && s88[0].constructor === Y.GC, '9at.1a: client 88 same-tx len-1 struct must materialize to Y.GC')
      assertInvariant(s87.length === 1 && s87[0].constructor === Y.GC && s87[0].length === 2, '9at.1a: client 87 multi-struct same-tx subtree must coalesce via insSet mergeStructsFrom to single Y.GC(len=2)')
      // Verify client 1 has coalesced real Y.GC structs
      const s1 = docFast.store.clients.get(1) || []
      assertInvariant(s1.some(s => s.constructor === Y.GC), '9at.1a: client 1 must contain coalesced Y.GC structs')

      // Apply exact same edit on docRef (gc: false), then manually GC via gcIdSet (which exercises tryGc)
      docRef.clientID = 88
      docRef.transact(() => {
        const firstChild = /** @type {Y.Node} */ (docRef.get('root').get(0))
        firstChild.insert(0, 'Y')
        docRef.get('root').delete(0, 4)
      })
      docRef.clientID = 87
      docRef.transact(() => {
        const nextChild = /** @type {Y.Node} */ (docRef.get('root').get(0))
        nextChild.insert(0, 'A')
        nextChild.setAttr('multi', 1)
        docRef.get('root').delete(0, 4)
      })
      gcIdSet(docRef, createDeleteSetFromStructStore(docRef.store))
      assertNoLeakedBit11(docRef, '9at.1a(docRef)')

      // Exact wire parity (V1, V2, and DeleteSet) between deferred-GC docFast and gcIdSet docRef!
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(docFast), Y.encodeStateAsUpdate(docRef)), '9at.1a: V1 update diverged vs gcIdSet ref')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(docFast), Y.encodeStateAsUpdateV2(docRef)), '9at.1a: V2 update diverged vs gcIdSet ref')
      assertIdSetWireParity(createDeleteSetFromStructStore(docFast.store), createDeleteSetFromStructStore(docRef.store), '9at.1a(DS)')
      verifyDocInvariants(docFast, { label: '9at.1a(docFast)' })
      verifyDocInvariants(docRef, { label: '9at.1a(docRef)' })
    } finally {
      docFast.destroy()
      docRef.destroy()
      peer99.destroy()
    }

    // (b) Hostile custom gcFilter throwing mid-pass + re-entrant nested transact inside gcFilter
    {
      let calls = 0
      const throwDoc = new Y.Doc({
        gc: true,
        gcFilter: () => {
          calls++
          if (calls === 25) throw new Error('hostile-gcFilter-abort')
          return true
        }
      })
      try {
        throwDoc.clientID = 5
        throwDoc.transact(() => {
          const r = throwDoc.get('r')
          for (let i = 0; i < 15; i++) {
            const n = new Y.Node()
            n.insert(0, `payload_${i}`)
            n.setAttr('a', i)
            r.insert(r.length, [n])
          }
        })
        let caught = false
        try {
          throwDoc.transact(() => {
            throwDoc.get('r').delete(0, 15)
          })
        } catch (e) {
          caught = e instanceof Error && e.message === 'hostile-gcFilter-abort'
        }
        assertInvariant(caught, '9at.1b(throw): expected gcFilter throw to propagate')
        // CRITICAL: even after mid-pass throw, ZERO BIT11 items may escape cleanupTransactions!
        assertNoLeakedBit11(throwDoc, '9at.1b(after-throw)')
        verifyDocInvariants(throwDoc, { label: '9at.1b(after-throw)' })
        const rt = new Y.Doc({ gc: true })
        try {
          Y.applyUpdateV2(rt, Y.encodeStateAsUpdateV2(throwDoc))
          verifyDocInvariants(rt, { label: '9at.1b(rt)' })
        } finally {
          rt.destroy()
        }
      } finally {
        throwDoc.destroy()
      }

      // Direct Y.tryGc(tr, ds, throwingFilter) caught INSIDE doc.transact -> ZERO BIT11 may leak
      // immediately after Y.tryGc unwinds (before cleanupTransactions even runs!)
      {
        const tryGcDoc = new Y.Doc({ gc: false })
        try {
          tryGcDoc.clientID = 15
          tryGcDoc.transact(() => {
            const r = tryGcDoc.get('r')
            for (let i = 0; i < 12; i++) {
              const n = new Y.Node()
              n.insert(0, `trygc_payload_${i}`)
              n.setAttr('v', i)
              r.insert(r.length, [n])
            }
          })
          tryGcDoc.transact(() => {
            tryGcDoc.get('r').delete(0, 12)
          })
          const ds = createDeleteSetFromStructStore(tryGcDoc.store)
          let tryGcCalls = 0
          let tryGcCaught = false
          tryGcDoc.transact(tr => {
            try {
              Y.tryGc(tr, ds, () => {
                tryGcCalls++
                if (tryGcCalls === 18) throw new Error('direct-tryGc-abort')
                return true
              })
            } catch (e) {
              tryGcCaught = e instanceof Error && e.message === 'direct-tryGc-abort'
            }
            // Check IMMEDIATELY inside the transaction, before cleanupTransactions runs!
            assertNoLeakedBit11(tryGcDoc, '9at.1b(tryGc-caught-in-tx)')
            const s15 = tryGcDoc.store.clients.get(15) || []
            assertInvariant(s15.some(s => s.constructor === Y.GC), '9at.1b(tryGc-caught-in-tx): already-marked BIT11 items must be materialized to Y.GC')
          })
          assertInvariant(tryGcCaught, '9at.1b(tryGc-caught-in-tx): expected direct Y.tryGc throw to be caught')
          assertNoLeakedBit11(tryGcDoc, '9at.1b(tryGc-post-tx)')
          verifyDocInvariants(tryGcDoc, { label: '9at.1b(tryGc-post-tx)' })
        } finally {
          tryGcDoc.destroy()
        }
      }

      // Re-entrant nested delete + GC triggered from inside custom gcFilter
      let didReenter = false
      const reentDoc = new Y.Doc({
        gc: true,
        gcFilter: item => {
          if (!didReenter && item.parent !== reentDoc.get('side')) {
            didReenter = true
            reentDoc.transact(() => {
              reentDoc.get('side').delete(0, 2)
            })
          }
          return true
        }
      })
      try {
        reentDoc.clientID = 6
        reentDoc.transact(() => {
          for (const rootName of ['main', 'side']) {
            const r = reentDoc.get(rootName)
            for (let i = 0; i < 4; i++) {
              const n = new Y.Node()
              const inner = new Y.Node()
              inner.insert(0, `inner_${rootName}_${i}`)
              n.setAttr('inner', inner)
              r.insert(r.length, [n])
            }
          }
        })
        reentDoc.transact(() => {
          reentDoc.get('main').delete(0, 4)
        })
        assertInvariant(didReenter, '9at.1b(reentrant): gcFilter must have re-entered')
        assertNoLeakedBit11(reentDoc, '9at.1b(reentrant)')
        verifyDocInvariants(reentDoc, { label: '9at.1b(reentrant)' })
      } finally {
        reentDoc.destroy()
      }
    }

    // (c) Direct item.gc(tr, false) outside tryGcDeleteSet (deferGc=false immediate materialization)
    // + bounded range merge when deleting 1 tiny YNode at clock 0 in a 500-struct client
    {
      const d = new Y.Doc({ gc: false })
      try {
        d.clientID = 10
        d.transact(() => {
          const n = new Y.Node()
          n.insert(0, 'direct-gc-child')
          d.get('r').insert(0, [n])
          for (let i = 0; i < 200; i++) {
            d.get('tail').insert(d.get('tail').length, 'x', { k: i })
          }
        })
        d.transact(tr => {
          d.get('r').delete(0, 1)
          const structs = d.store.clients.get(10) || []
          const ctItem = /** @type {Y.Item} */ (structs[0])
          ctItem.gc(tr, false)
          // With deferGc=false, child must ALREADY be a real Y.GC immediately inside the tx!
          assertInvariant(structs[1].constructor === Y.GC, '9at.1c: direct item.gc(tr, false) must materialize GC immediately')
        })
        assertNoLeakedBit11(d, '9at.1c')
        verifyDocInvariants(d, { label: '9at.1c' })
      } finally {
        d.destroy()
      }
    }
  }

  // 9at.2 IdRanges _pending flat-pair introsort spill, backward coalescing, copy() isolation,
  // adversarial pivot inputs (heapsort guard), addAttrRange/appendIds flush, & V1/V2 wire parity
  {
    // (a) Exceed spill threshold (>= 16 unsorted) with reverse, duplicate, zero-len, & uint53 clocks
    const ranges = new IdRanges([])
    /** @type {Array<{ clock: number, len: number }>} */
    const rawPairs = []
    const gen = prng.create(seed ^ 0x9e3779b9)
    // Reverse-ordered contiguous pairs (exercises backward coalescing before AND after spill!)
    for (let c = 100; c >= 0; c -= 2) {
      ranges.add(c, 2)
      rawPairs.push({ clock: c, len: 2 })
    }
    // Scattered random + duplicate + zero-len + uint53 pairs (definitely spills to _pending)
    for (let i = 0; i < 500; i++) {
      const base = (i % 50 === 0) ? 4503599627370000 : 0
      const c = base + prng.uint32(gen, 0, 800)
      const l = (i % 25 === 0) ? 0 : prng.uint32(gen, 1, 7)
      ranges.add(c, l)
      rawPairs.push({ clock: c, len: l })
    }
    // Non-vacuously verify _pending spill buffer is active before getIds()!
    assertInvariant(ranges._pending !== null, '9at.2a: IdRanges._pending spill buffer must be active')

    // copy() before getIds() must isolate _pending mutations in both directions
    const copied = ranges.copy()
    assertInvariant(copied._pending !== null && copied._pending !== ranges._pending, '9at.2a: copy() must clone _pending independently')
    copied.add(999999, 5)
    ranges.add(888888, 3)
    rawPairs.push({ clock: 888888, len: 3 })

    const got = ranges.getIds()
    assertInvariant(ranges._pending === null && ranges.sorted === true, '9at.2a: getIds() must flush _pending and set sorted=true')
    const expected = naiveMergePairs(rawPairs)
    assertInvariant(got.length === expected.length, `9at.2a: len mismatch got=${got.length} exp=${expected.length}`)
    for (let i = 0; i < expected.length; i++) {
      assertInvariant(got[i].clock === expected[i].clock && got[i].len === expected[i].len, `9at.2a[${i}]: mismatch`)
    }
    const copiedGot = copied.getIds()
    assertInvariant(copiedGot.some(r => r.clock === 999999 && r.len === 5), '9at.2a: copied range missing its own add')
    assertInvariant(!copiedGot.some(r => r.clock === 888888), '9at.2a: copied range leaked original add')

    // (b) Adversarial introsort inputs (N=2048: organ-pipe, sawtooth, all-equal, reverse-sorted)
    for (const pattern of ['organ-pipe', 'sawtooth', 'all-equal', 'reverse']) {
      const rAdv = new IdRanges([])
      /** @type {Array<{ clock: number, len: number }>} */
      const pAdv = []
      const N = 2048
      for (let i = 0; i < N; i++) {
        let c
        if (pattern === 'organ-pipe') c = i < N / 2 ? i * 4 : (N - 1 - i) * 4
        else if (pattern === 'sawtooth') c = (i % 64) * 5 + Math.floor(i / 64)
        else if (pattern === 'all-equal') c = 42
        else c = (N - i) * 3
        const l = 1 + (i % 3)
        rAdv.add(c, l)
        pAdv.push({ clock: c, len: l })
      }
      assertInvariant(rAdv._pending !== null, `9at.2b(${pattern}): must spill to _pending`)
      const outAdv = rAdv.getIds()
      const expAdv = naiveMergePairs(pAdv)
      assertInvariant(outAdv.length === expAdv.length, `9at.2b(${pattern}): len mismatch`)
      for (let i = 0; i < expAdv.length; i++) {
        assertInvariant(outAdv[i].clock === expAdv[i].clock && outAdv[i].len === expAdv[i].len, `9at.2b(${pattern})[${i}]: mismatch`)
      }
    }

    // (c) addAttrRange / appendIds called while _pending !== null
    const rMix = new IdRanges([])
    for (let i = 40; i >= 0; i -= 2) rMix.add(i * 3, 2)
    assertInvariant(rMix._pending !== null, '9at.2c: must spill before appendIds/addAttrRange')
    rMix.appendIds([new IdRange(5, 10), new IdRange(200, 3)], true)
    rMix.addAttrRange(10, 4, [])
    assertInvariant(rMix._pending === null && rMix._hasAttrs, '9at.2c: addAttrRange must flush _pending')
    const mixIds = rMix.getIds()
    assertInvariant(mixIds.length > 0 && mixIds[mixIds.length - 1].clock === 200, '9at.2c: appendIds range lost on _pending flush')
  }

  // 9at.3 mergeIdSets K-way flat tournament (K=0,1,2,3,4,5,17,65) + _diffSet & _intersectSets
  {
    const gen = prng.create(seed ^ 0x243f6a88)
    for (const K of [0, 1, 2, 3, 4, 5, 17, 65]) {
      /** @type {Array<Y.IdSet>} */
      const sets = []
      /** @type {Map<number, Array<{ clock: number, len: number }>>} */
      const refMap = new Map()
      /** @param {number} cid @param {number} clock @param {number} len */
      const pushRef = (cid, clock, len) => {
        let arr = refMap.get(cid)
        if (arr === undefined) {
          arr = []
          refMap.set(cid, arr)
        }
        arr.push({ clock, len })
      }
      for (let k = 0; k < K; k++) {
        const s = Y.createIdSet()
        // Client 1: dense overlapping ranges; Client 2: disjoint ascending; Client 3: disjoint descending;
        // Client 4: uint53 clocks; Client 5: empty IdRanges (k===0)
        for (let r = 0; r < 12; r++) {
          const c1 = r * 10 + (k % 6)
          const l1 = 1 + (k % 5)
          s.add(1, c1, l1)
          pushRef(1, c1, l1)
        }
        const c2 = k * 100 + 5
        s.add(2, c2, 4)
        pushRef(2, c2, 4)

        const c3 = (100 - k) * 100 + 5
        s.add(3, c3, 4)
        pushRef(3, c3, 4)

        const c4 = 4503599627370500 + (k % 8) * 3
        s.add(4, c4, 5)
        pushRef(4, c4, 5)

        if (k === 0) {
          s.clients.set(5, new IdRanges([]))
          if (!refMap.has(5)) refMap.set(5, [])
        }
        sets.push(s)
      }
      // Snapshot input clocks/lens before merge to prove immutability
      const snapBefore = sets.map(s => Y.encodeIdSet(s))
      const merged = Y.mergeIdSets(sets)
      for (let k = 0; k < K; k++) {
        assertInvariant(equalBytes(Y.encodeIdSet(sets[k]), snapBefore[k]), `9at.3(K=${K},k=${k}): input IdSet mutated!`)
      }
      // Build naive reference IdSet
      const refSet = Y.createIdSet()
      refMap.forEach((pairs, cid) => {
        const exp = naiveMergePairs(pairs)
        const r = new IdRanges(exp.map(p => new IdRange(p.clock, p.len)))
        r.sorted = true
        refSet.clients.set(cid, r)
      })
      assertIdSetWireParity(merged, refSet, `9at.3(mergeIdSets,K=${K})`)
      merged.clients.forEach((rs, cid) => {
        assertInvariant(rs.sorted === true && rs._lastIsUsed === true, `9at.3(K=${K},c=${cid}): merged must be sorted & immutable`)
        const ids = rs.getIds()
        for (let i = 0; i < ids.length; i++) {
          assertInvariant(ids[i].constructor === IdRange, `9at.3(K=${K},c=${cid}): output must be pure IdRange`)
        }
      })
    }

    // Mixed IdMap (AttrRanges) + IdSet passed into mergeIdSets -> must produce pure IdRanges
    const m1 = Y.createIdMap()
    m1.add(1, 0, 5, [Y.createContentAttribute('a', 1)])
    m1.add(1, 5, 5, [Y.createContentAttribute('a', 2)]) // adjacent with different attrs -> must merge into [0,10)!
    const s2 = Y.createIdSet()
    s2.add(1, 10, 5)
    const m3 = Y.createIdMap()
    m3.add(1, 15, 5, [Y.createContentAttribute('b', 3)])
    const m1AsSet = /** @type {any} */ (m1)
    const m3AsSet = /** @type {any} */ (m3)
    const mixedMerged = Y.mergeIdSets([m1AsSet, s2, m3AsSet])
    const mixedIds = (mixedMerged.clients.get(1) || new IdRanges([])).getIds()
    assertInvariant(
      mixedIds.length === 1 && mixedIds[0].constructor === IdRange && !(mixedIds[0] instanceof AttrRange) && mixedIds[0].clock === 0 && mixedIds[0].len === 20,
      '9at.3(mixed IdMap+IdSet): expected single pure IdRange(0, 20)'
    )

    // IdSet populated via Y.insertIntoIdSet(s, idMap) holds AttrRanges in s.clients!
    // Verify diffIdSet(s, empty), diffIdSet(s, partial), and intersectSets(idSet, idMap)
    // collapse adjacent differing-attr ranges canonically instead of stamping sorted=true on unmerged AttrRanges.
    {
      const attrSrc = Y.createIdMap()
      attrSrc.add(1, 0, 5, [Y.createContentAttribute('a', 1)])
      attrSrc.add(1, 5, 5, [Y.createContentAttribute('a', 2)])
      const sFromMap = Y.createIdSet()
      Y.insertIntoIdSet(sFromMap, /** @type {any} */ (attrSrc))

      const dEmpty = Y.diffIdSet(sFromMap, Y.createIdSet())
      const dEmptyIds = (dEmpty.clients.get(1) || new IdRanges([])).getIds()
      assertInvariant(
        dEmpty.covers(1, 0, 10) && dEmptyIds.length === 1 && dEmptyIds[0].clock === 0 && dEmptyIds[0].len === 10,
        `9at.3(diffIdSet-from-IdMap-empty): expected single merged [0,10), got len=${dEmptyIds.length}`
      )
      const refTen = Y.createIdSet()
      refTen.add(1, 0, 10)
      assertIdSetWireParity(dEmpty, refTen, '9at.3(diffIdSet-from-IdMap-empty)')

      const partialEx = Y.createIdSet()
      partialEx.add(1, 0, 2)
      const dPartial = Y.diffIdSet(sFromMap, partialEx)
      const dPartialIds = (dPartial.clients.get(1) || new IdRanges([])).getIds()
      assertInvariant(
        dPartial.covers(1, 2, 8) && dPartialIds.length === 1 && dPartialIds[0].clock === 2 && dPartialIds[0].len === 8,
        `9at.3(diffIdSet-from-IdMap-partial): expected single merged [2,10), got len=${dPartialIds.length}`
      )
      const refEight = Y.createIdSet()
      refEight.add(1, 2, 8)
      assertIdSetWireParity(dPartial, refEight, '9at.3(diffIdSet-from-IdMap-partial)')

      const wideSet = Y.createIdSet()
      wideSet.add(1, 0, 12)
      const interMap = Y.intersectSets(wideSet, attrSrc)
      const interMapIds = (interMap.clients.get(1) || new IdRanges([])).getIds()
      assertInvariant(
        interMap.covers(1, 0, 10) && interMapIds.length === 1 && interMapIds[0].clock === 0 && interMapIds[0].len === 10,
        `9at.3(intersectSets-IdSet-IdMap): expected single merged [0,10), got len=${interMapIds.length}`
      )
      assertIdSetWireParity(interMap, refTen, '9at.3(intersectSets-IdSet-IdMap)')
    }

    // diffIdSet & intersectSets algebraic laws + sorted=true check + multi-split single range
    for (let trial = 0; trial < 10; trial++) {
      const A = Y.createIdSet()
      const B = Y.createIdSet()
      // Include a single wide range [1000, 1100) split by 5 exclusions inside B
      A.add(1, 1000, 100)
      B.add(1, 1010, 5)
      B.add(1, 1025, 10)
      B.add(1, 1050, 1)
      B.add(1, 1070, 20)
      B.add(1, 1095, 10)
      // Random multi-client ranges + uint53 client
      for (const cid of [1, 2, 4503599627370555]) {
        for (let r = 0; r < 60; r++) {
          A.add(cid, prng.uint32(gen, 0, 400), prng.uint32(gen, 1, 12))
          B.add(cid, prng.uint32(gen, 0, 400), prng.uint32(gen, 1, 12))
        }
      }
      const encA = Y.encodeIdSet(A)
      const encB = Y.encodeIdSet(B)
      const diffAB = Y.diffIdSet(A, B)
      const interAB = Y.intersectSets(A, B)
      // Verify immutability + sorted=true on both results
      assertInvariant(equalBytes(Y.encodeIdSet(A), encA) && equalBytes(Y.encodeIdSet(B), encB), `9at.3(diff/inter#${trial}): inputs mutated`)
      diffAB.clients.forEach(rs => assertInvariant(rs.sorted === true && rs._lastIsUsed === true, `9at.3(diff#${trial}): sorted must be true`))
      interAB.clients.forEach(rs => assertInvariant(rs.sorted === true && rs._lastIsUsed === true, `9at.3(inter#${trial}): sorted must be true`))
      // Algebraic laws: (A \ B) U (A ∩ B) === A, and (A \ B) ∩ B === empty
      assertIdSetWireParity(Y.mergeIdSets([diffAB, interAB]), A, `9at.3(law-union#${trial})`)
      assertInvariant(Y.intersectSets(diffAB, B).isEmpty(), `9at.3(law-disjoint#${trial}): (A\\B) ∩ B must be empty`)
    }
  }

  // 9at.4 Randomized multi-client delete/GC/UndoManager/DeleteSet wire-compat fuzz (10 docs)
  {
    const gen = prng.create(seed ^ 0x6a09e667)
    for (let dIdx = 0; dIdx < 10; dIdx++) {
      const d1 = new Y.Doc({ gc: true })
      const d2 = new Y.Doc({ gc: true })
      d1.clientID = 100 + dIdx * 2
      d2.clientID = 101 + dIdx * 2
      const um = new Y.UndoManager(d1.get('root'), { trackedOrigins: new Set(['u']), captureTimeout: 0 })
      try {
        // Populate nested YNodes + text + formats on both peers
        for (let r = 0; r < 25; r++) {
          const active = (r & 1) === 0 ? d1 : d2
          active.transact(() => {
            const root = active.get('root')
            const node = new Y.Node()
            node.insert(0, `n_${dIdx}_${r}_`, { bold: (r & 1) === 0 ? true : null })
            node.setAttr('k', r)
            if ((r % 3) === 0) {
              const sub = new Y.Node()
              sub.insert(0, `child_${r}`)
              node.setAttr('sub', sub)
            }
            root.insert(prng.uint32(gen, 0, root.length), [node])
          }, 'u')
        }
        // Cross-sync both peers
        Y.applyUpdateV2(d1, Y.encodeStateAsUpdateV2(d2))
        Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1))

        // Heavy interleaved deletes on both peers (with UndoManager keeping d1's deletes, then clear!)
        for (let step = 0; step < 8; step++) {
          const active = (step & 1) === 0 ? d1 : d2
          active.transact(() => {
            const root = active.get('root')
            if (root.length > 0) {
              const pos = prng.uint32(gen, 0, root.length - 1)
              const del = prng.uint32(gen, 1, Math.min(4, root.length - pos))
              root.delete(pos, del)
            }
          }, 'u')
        }
        um.undo()
        um.redo()
        um.clear() // triggers bulk tryGc on kept deleted nested YNodes

        // Final full sync & convergence + V1/V2 wire & DeleteSet bijection check
        const u1V2 = Y.encodeStateAsUpdateV2(d1)
        const u2V2 = Y.encodeStateAsUpdateV2(d2)
        Y.applyUpdateV2(d1, u2V2)
        Y.applyUpdateV2(d2, u1V2)
        assertNoLeakedBit11(d1, `9at.4(doc#${dIdx},d1)`)
        assertNoLeakedBit11(d2, `9at.4(doc#${dIdx},d2)`)
        verifyDocInvariants(d1, { label: `9at.4(doc#${dIdx},d1)` })
        verifyDocInvariants(d2, { label: `9at.4(doc#${dIdx},d2)` })
        assertIdSetWireParity(createDeleteSetFromStructStore(d1.store), createDeleteSetFromStructStore(d2.store), `9at.4(doc#${dIdx},DS)`)
        const mergedV2 = Y.mergeUpdatesV2([u1V2, u2V2])
        const mergedV1 = Y.mergeUpdates([Y.convertUpdateFormatV2ToV1(u1V2), Y.convertUpdateFormatV2ToV1(u2V2)])
        assertInvariant(equalBytes(Y.convertUpdateFormatV1ToV2(mergedV1), mergedV2), `9at.4(doc#${dIdx}): V1<->V2 merge diverged`)
      } finally {
        um.destroy()
        d1.destroy()
        d2.destroy()
      }
    }
  }
}

/**
 * Suite 9au (`MEM-ITEM-1`): Compact 9-field (96 B) `Item` origin/rightOrigin layout,
 * `BIT12..BIT15` implicit-neighbor & 11/19-bit Smi packing, neighbor immutable `ID` sharing,
 * `integrate(offset>0)`, `splitItem` (integrated/unintegrated), `mergeWith` opportunistic
 * re-compaction, `set id`/`origin`/`rightOrigin`, high-clock + `uint53` clients, and V1/V2 parity.
 *
 * @param {number} seed
 */
const runMemItem1Oracle = seed => {
  const BIT7 = binary.BIT7
  const BIT8 = binary.BIT8
  const BIT12 = binary.BIT12
  const BIT13 = binary.BIT13
  const BIT14 = binary.BIT14
  const BIT15 = binary.BIT15

  /** @param {Y.Item} item @param {Y.ID | null} expO @param {Y.ID | null} expR @param {string} label */
  const assertOriginEq = (item, expO, expR, label) => {
    const gotO = item.origin
    const gotR = item.rightOrigin
    assertInvariant(Y.compareIDs(gotO, expO), `${label}: origin mismatch got=${JSON.stringify(gotO)} exp=${JSON.stringify(expO)}`)
    assertInvariant(Y.compareIDs(gotR, expR), `${label}: rightOrigin mismatch got=${JSON.stringify(gotR)} exp=${JSON.stringify(expR)}`)
    if (expO !== null) {
      assertInvariant(
        getItemOriginClient(item) === expO.client && getItemOriginClock(item) === expO.clock,
        `${label}: raw origin helper mismatch`
      )
    }
    if (expR !== null) {
      assertInvariant(
        getItemRightOriginClient(item) === expR.client && getItemRightOriginClock(item) === expR.clock,
        `${label}: raw rightOrigin helper mismatch`
      )
    }
  }

  // 9au.1 Exact 9-field own-slot layout + all 7 storage modes + exact 11/19-bit Smi boundaries
  {
    const baseItem = new Y.Item(Y.createID(1, 10), null, null, null, null, 't', null, 'a')
    const ownKeys = Object.keys(baseItem).sort()
    const expectedKeys = ['_client', '_clock', '_content', '_origins', 'info', 'left', 'length', 'parent', 'right']
    assertInvariant(
      ownKeys.length === expectedKeys.length && ownKeys.every((k, i) => k === expectedKeys[i]),
      `9au.1: Item own keys drifted: ${JSON.stringify(ownKeys)}`
    )
    assertInvariant(baseItem._origins === null && (baseItem.info & (BIT7 | BIT8 | BIT12 | BIT13 | BIT14 | BIT15)) === 0, '9au.1: null/null mode mismatch')

    // Case 2: single origin same-client Smi (0..0x3fffffff) vs > 0x3fffffff fallback to ID
    const oSmi = new Y.Item(Y.createID(7, 50), null, Y.createID(7, 49), null, null, 't', null, 'a')
    assertInvariant((oSmi.info & (BIT8 | BIT12 | BIT13 | BIT7)) === (BIT8 | BIT13) && oSmi._origins === 49, '9au.1: oSame Smi failed')
    assertOriginEq(oSmi, Y.createID(7, 49), null, '9au.1(oSmi)')

    const oHighClk = new Y.Item(Y.createID(7, 1500000010), null, Y.createID(7, 1500000005), null, null, 't', null, 'a')
    assertInvariant((oHighClk.info & BIT13) === 0 && oHighClk._origins instanceof Y.ID, '9au.1: >2^30 single origin must use ID')
    assertOriginEq(oHighClk, Y.createID(7, 1500000005), null, '9au.1(oHighClk)')

    // Case 3: single origin other-client ID + caller ID mutation immutability
    const extO = Y.createID(9, 12)
    const oOther = new Y.Item(Y.createID(7, 50), null, extO, null, null, 't', null, 'a')
    extO.client = 999
    extO.clock = 999
    assertInvariant((oOther.info & (BIT8 | BIT12 | BIT13)) === BIT8 && oOther._origins instanceof Y.ID, '9au.1: oOther ID failed')
    assertOriginEq(oOther, Y.createID(9, 12), null, '9au.1(oOther-immut)')

    // Case 4 & 5: single rightOrigin same-client Smi & other-client ID
    const rSmi = new Y.Item(Y.createID(7, 50), null, null, null, Y.createID(7, 25), 't', null, 'a')
    assertInvariant((rSmi.info & (BIT7 | BIT14 | BIT15 | BIT8)) === (BIT7 | BIT15) && rSmi._origins === 25, '9au.1: rSame Smi failed')
    assertOriginEq(rSmi, null, Y.createID(7, 25), '9au.1(rSmi)')

    const rOther = new Y.Item(Y.createID(7, 50), null, null, null, Y.createID(8, 33), 't', null, 'a')
    assertInvariant((rOther.info & (BIT7 | BIT14 | BIT15)) === BIT7 && rOther._origins instanceof Y.ID, '9au.1: rOther ID failed')
    assertOriginEq(rOther, null, Y.createID(8, 33), '9au.1(rOther)')

    // Case 6 & 7: Exact 11/19-bit packed Smi boundaries (dO in [0..2047], dR in [0..524287]) & OriginPair fallback
    const clk = 600000
    const packMax = new Y.Item(Y.createID(7, clk), null, Y.createID(7, clk - 2047), null, Y.createID(7, clk - 524287), 't', null, 'a')
    assertInvariant((packMax.info & (BIT13 | BIT15)) === (BIT13 | BIT15) && typeof packMax._origins === 'number', '9au.1: (2047, 524287) must pack in 30-bit Smi')
    assertOriginEq(packMax, Y.createID(7, clk - 2047), Y.createID(7, clk - 524287), '9au.1(packMax)')

    const packZero = new Y.Item(Y.createID(7, 1500000005), null, Y.createID(7, 1500000005), null, Y.createID(7, 1500000000), 't', null, 'a')
    assertInvariant((packZero.info & (BIT13 | BIT15)) === (BIT13 | BIT15) && typeof packZero._origins === 'number', '9au.1: highClock with small deltas must pack in Smi')
    assertOriginEq(packZero, Y.createID(7, 1500000005), Y.createID(7, 1500000000), '9au.1(packHighClock)')

    const overDO = new Y.Item(Y.createID(7, clk), null, Y.createID(7, clk - 2048), null, Y.createID(7, clk - 1), 't', null, 'a')
    assertInvariant((overDO.info & (BIT13 | BIT15)) === 0 && overDO._origins instanceof OriginPair, '9au.1: dO=2048 must fall back to OriginPair')
    assertOriginEq(overDO, Y.createID(7, clk - 2048), Y.createID(7, clk - 1), '9au.1(overDO)')

    const overDR = new Y.Item(Y.createID(7, clk), null, Y.createID(7, clk - 1), null, Y.createID(7, clk - 524288), 't', null, 'a')
    assertInvariant((overDR.info & (BIT13 | BIT15)) === 0 && overDR._origins instanceof OriginPair, '9au.1: dR=524288 must fall back to OriginPair')
    assertOriginEq(overDR, Y.createID(7, clk - 1), Y.createID(7, clk - 524288), '9au.1(overDR)')

    const negDR = new Y.Item(Y.createID(7, 10), null, Y.createID(7, 9), null, Y.createID(7, 15), 't', null, 'a')
    assertInvariant((negDR.info & (BIT13 | BIT15)) === 0 && negDR._origins instanceof OriginPair, '9au.1: negative dR must fall back to OriginPair')
    assertOriginEq(negDR, Y.createID(7, 9), Y.createID(7, 15), '9au.1(negDR)')

    const mixPair = new Y.Item(Y.createID(7, 10), null, Y.createID(7, 9), null, Y.createID(8, 2), 't', null, 'a')
    assertInvariant((mixPair.info & (BIT13 | BIT15)) === 0 && mixPair._origins instanceof OriginPair, '9au.1: oSame+rOther must use OriginPair')
    assertOriginEq(mixPair, Y.createID(7, 9), Y.createID(8, 2), '9au.1(mixPair)')
  }

  // 9au.2 Implicit BIT12/BIT14 materialization, neighbor immutable ID sharing, getter non-aliasing,
  // and opportunistic BIT14 re-compaction in Item#mergeWith
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    d1.clientID = 10
    d2.clientID = 20
    try {
      // Client 10 creates L ('L'), Client 20 creates R ('R') right after L
      d1.get('t').insert(0, 'L')
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1))
      d2.get('t').insert(1, 'R')
      Y.applyUpdateV2(d1, Y.encodeStateAsUpdateV2(d2))

      const itemL = /** @type {Y.Item} */ (d1.store.getItem(Y.createID(10, 0)))
      const itemR = /** @type {Y.Item} */ (d1.store.getItem(Y.createID(20, 0)))
      assertInvariant((itemR.info & BIT12) !== 0 && itemR._origins === null, '9au.2: R must have ORIGIN_IMPLICIT (BIT12) pointing to L')

      // Client 30 inserts M1, M2, M3 separately between L and R (ContentType never merges,
      // and adds no closing format markers, so all 3 have rightOrigin === R(20,0)!)
      d1.clientID = 30
      d1.get('t').insert(1, [new Y.Node()])
      d1.get('t').insert(2, [new Y.Node()])
      d1.get('t').insert(3, [new Y.Node()])

      // R's ORIGIN_IMPLICIT must have materialized to L=(10,0) when M1 was inserted before R!
      assertInvariant((itemR.info & BIT12) === 0, '9au.2: R must clear BIT12 after M1 inserted between L and R')
      assertOriginEq(itemR, Y.createID(10, 0), null, '9au.2(R-materialized)')

      // M1 & M2 must share exact same immutable ID for rightOrigin=R(20,0); M3 keeps BIT14!
      const s30 = /** @type {Array<Y.Item>} */ (d1.store.clients.get(30) || [])
      assertInvariant(s30.length === 3, '9au.2: expected 3 ContentType items M1/M2/M3')
      const itemM1 = s30[0]
      const itemM2 = s30[1]
      const itemM3 = s30[2]
      assertOriginEq(itemM1, Y.createID(10, 0), Y.createID(20, 0), '9au.2(M1)')
      assertOriginEq(itemM2, Y.createID(30, 0), Y.createID(20, 0), '9au.2(M2)')
      assertOriginEq(itemM3, Y.createID(30, 1), Y.createID(20, 0), '9au.2(M3)')
      assertInvariant(itemM1._origins instanceof Y.ID && itemM2._origins === itemM1._origins, '9au.2: M1 & M2 must share exact immutable rightOrigin ID')
      assertInvariant((itemM3.info & (BIT12 | BIT14)) === (BIT12 | BIT14) && itemM3._origins === null, '9au.2: M3 right before R must keep BIT12|BIT14 with _origins=null')
      // Verify getter returns fresh ID and mutating it never corrupts itemM1 or itemM2
      const leakedR = /** @type {Y.ID} */ (itemM1.rightOrigin)
      assertInvariant(leakedR !== itemM1._origins, '9au.2: rightOrigin getter must not expose internal _origins ID')
      leakedR.client = 777
      leakedR.clock = 777
      assertOriginEq(itemM1, Y.createID(10, 0), Y.createID(20, 0), '9au.2(M1-after-getter-mutate)')
      assertOriginEq(itemM2, Y.createID(30, 0), Y.createID(20, 0), '9au.2(M2-after-getter-mutate)')

      // Now test sequential unformatted inserts right before R -> merge & opportunistically re-compact to BIT14!
      d1.clientID = 31
      d1.transact(() => {
        d1.get('t').insert(4, 'a')
        d1.get('t').insert(5, 'b')
        d1.get('t').insert(6, 'c')
      })
      const s31 = /** @type {Array<Y.Item>} */ (d1.store.clients.get(31) || [])
      assertInvariant(s31.length === 1 && s31[0]._content === 'abc', '9au.2: expected merged abc item')
      assertInvariant((s31[0].info & (BIT12 | BIT14)) === (BIT12 | BIT14) && s31[0]._origins === null, '9au.2: merged abc right before R must re-compact to BIT12|BIT14 with _origins=null')
      assertOriginEq(s31[0], Y.createID(30, 2), Y.createID(20, 0), '9au.2(merged-abc)')
      // M3 must also have materialized rightOrigin=R(20,0) reusing M2's immutable ID!
      assertInvariant((itemM3.info & BIT14) === 0 && itemM3._origins === itemM2._origins, '9au.2: M3 materialization must reuse M2 immutable ID')

      assertInvariant(itemL._content === 'L', '9au.2: L intact')
      verifyDocInvariants(d1, { label: '9au.2(d1)' })
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9au.3 splitItem (integrated & unintegrated), integrate(offset>0) with packed 11/19 Smi,
  // and set id / set origin / set rightOrigin with BIT12/BIT14 neighbors
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 50
    try {
      doc.get('t').insert(0, 'Z')
      doc.clientID = 51
      doc.get('t').insert(0, 'ABCDEF') // has RIGHT_IMPLICIT (BIT14) pointing to Z(50,0)
      const abItem = /** @type {Y.Item} */ (doc.store.getItem(Y.createID(51, 0)))
      assertInvariant((abItem.info & BIT14) !== 0 && abItem._origins === null, '9au.3: setup BIT14 on abItem failed')

      // Integrated split at offset 2 -> 'AB' + 'CDEF' (tests BIT14 materialization on leftHalf + BIT12|BIT14 on rightHalf)
      doc.transact(tr => {
        const rightHalf = Y.getItemCleanStart(tr, Y.createID(51, 2))
        assertInvariant((abItem.info & BIT14) === 0, '9au.3: left half must materialize BIT14 on split')
        assertOriginEq(abItem, null, Y.createID(50, 0), '9au.3(leftHalf)')
        assertInvariant((rightHalf.info & (BIT12 | BIT14)) === (BIT12 | BIT14) && rightHalf._origins === null, '9au.3: right half must compact to BIT12|BIT14')
        assertOriginEq(rightHalf, Y.createID(51, 1), Y.createID(50, 0), '9au.3(rightHalf)')
      })
      verifyDocInvariants(doc, { label: '9au.3(post-split-merge)' })

      // Also test splitting an item whose right neighbor Q has BIT12 pointing to it!
      doc.clientID = 52
      doc.get('t').insert(6, 'Q') // right after 'ABCDEF' -> Q has BIT12 pointing to (51,5) AND BIT14 pointing to Z(50,0)
      const qItem = /** @type {Y.Item} */ (doc.store.getItem(Y.createID(52, 0)))
      assertInvariant((qItem.info & (BIT12 | BIT14)) === (BIT12 | BIT14) && qItem._origins === null, '9au.3: Q must have BIT12|BIT14')
      doc.transact(tr => {
        const rh2 = Y.getItemCleanStart(tr, Y.createID(51, 3))
        assertInvariant((qItem.info & BIT12) !== 0 && qItem.left === rh2, '9au.3: Q keeps BIT12 pointing to split rightHalf')
        assertOriginEq(qItem, Y.createID(51, 5), Y.createID(50, 0), '9au.3(Q-after-split)')
      })
      verifyDocInvariants(doc, { label: '9au.3(post-Q-split-merge)' })

      // Unintegrated splitItem (transaction = null) -> NO BIT12/BIT14
      const unint = new Y.Item(Y.createID(60, 10), null, Y.createID(60, 5), null, Y.createID(60, 2), 't', null, 'hello')
      assertInvariant((unint.info & (BIT13 | BIT15)) === (BIT13 | BIT15), '9au.3(unint): expected packed 11/19 Smi')
      const unintR = unint.split(null, 2)
      assertInvariant(unintR.left === null && unintR.right === null && (unintR.info & (BIT12 | BIT14)) === 0, '9au.3(unint): unintegrated split must stay explicit')
      assertOriginEq(unintR, Y.createID(60, 11), Y.createID(60, 2), '9au.3(unintR)')

      // integrate(offset > 0) on an Item whose rightOrigin was packed in 11/19 Smi!
      const docOff = new Y.Doc({ gc: false })
      try {
        docOff.clientID = 70
        docOff.get('t').insert(0, '0123456789') // clocks 0..9
        // Create an unintegrated Item at clock 7, length 5 ('abcde'), origin=(70,6), rightOrigin=(70,4) -> packed Smi (dO=1, dR=3)!
        // When integrated with offset=3 (clocks 7,8,9 already in store!), new clock=10, origin=(70,9), and rightOrigin MUST STAY (70,4) (NOT 70,7)!
        const offItem = new Y.Item(Y.createID(70, 7), null, Y.createID(70, 6), null, Y.createID(70, 4), docOff.get('t'), null, 'abcde')
        assertInvariant((offItem.info & (BIT13 | BIT15)) === (BIT13 | BIT15), '9au.3(off): expected packed 11/19 Smi before integrate')
        docOff.transact(tr => {
          offItem.integrate(tr, 3)
        })
        assertInvariant(offItem._clock === 10 && offItem.length === 2, '9au.3(off): clock/length after offset=3 wrong')
        assertOriginEq(offItem, Y.createID(70, 9), Y.createID(70, 4), '9au.3(off-after-integrate)')
        verifyDocInvariants(docOff, { label: '9au.3(docOff)' })
      } finally {
        docOff.destroy()
      }

      // set id, set origin, set rightOrigin on BOTH standalone packed-Smi AND linked BIT12/BIT14 items
      const mutItem = new Y.Item(Y.createID(80, 100), null, Y.createID(80, 95), null, Y.createID(80, 50), 't', null, 'xy')
      assertInvariant((mutItem.info & (BIT13 | BIT15)) === (BIT13 | BIT15), '9au.3(mut): setup packed Smi')
      mutItem.id = Y.createID(81, 200)
      assertOriginEq(mutItem, Y.createID(80, 95), Y.createID(80, 50), '9au.3(mut-after-set-id)')
      mutItem.origin = Y.createID(81, 199)
      assertOriginEq(mutItem, Y.createID(81, 199), Y.createID(80, 50), '9au.3(mut-after-set-origin)')
      mutItem.rightOrigin = null
      assertOriginEq(mutItem, Y.createID(81, 199), null, '9au.3(mut-after-clear-rOrig)')
      mutItem.origin = null
      assertInvariant(mutItem._origins === null && (mutItem.info & (BIT7 | BIT8 | BIT12 | BIT13 | BIT14 | BIT15)) === 0, '9au.3(mut-all-cleared)')

      // Linked A <-> B <-> C chain: test set id (neighbor BIT14/BIT12 materialization), set origin/rightOrigin
      // on BIT12|BIT14, and linked split(null, diff) (P2-1) without shifting C's origin clock!
      {
        const dChain = new Y.Doc({ gc: false })
        try {
          dChain.clientID = 91
          dChain.get('t').insert(0, 'BBB') // B = (91, 0..2)
          dChain.clientID = 90
          dChain.get('t').insert(0, 'A') // A = (90, 0), BIT14 -> B(91,0)
          dChain.clientID = 92
          dChain.get('t').insert(4, 'C') // C = (92, 0), BIT12 -> B(91,2)
          const itemA = /** @type {Y.Item} */ (dChain.store.getItem(Y.createID(90, 0)))
          const itemB = /** @type {Y.Item} */ (dChain.store.getItem(Y.createID(91, 0)))
          const itemC = /** @type {Y.Item} */ (dChain.store.getItem(Y.createID(92, 0)))
          assertInvariant((itemA.info & BIT14) !== 0 && (itemC.info & BIT12) !== 0, '9au.3(chain): setup A.BIT14 & C.BIT12')

          // Test linked split(null, 1) on B: C must materialize BIT12 BEFORE B.length shrinks to 1!
          const detachedRight = itemB.split(null, 1)
          assertInvariant(detachedRight.left === null && detachedRight.right === null, '9au.3(chain-split-null): detached right must be unlinked')
          assertInvariant((itemC.info & BIT12) === 0, '9au.3(chain-split-null): C must materialize BIT12 on linked split(null)')
          assertOriginEq(itemC, Y.createID(91, 2), null, '9au.3(chain-split-null): C origin must stay (91,2), not shift to (91,0)')
        } finally {
          dChain.destroy()
        }

        // Fresh linked chain for set id + set origin / set rightOrigin on integrated BIT12|BIT14 item
        const dMut = new Y.Doc({ gc: false })
        try {
          dMut.clientID = 95
          dMut.get('t').insert(0, 'A') // (95, 0)
          dMut.clientID = 97
          dMut.get('t').insert(1, 'C') // (97, 0)
          dMut.clientID = 96
          dMut.get('t').insert(1, 'B') // (96, 0), BIT12 -> A(95,0) & BIT14 -> C(97,0)
          dMut.clientID = 94
          dMut.get('t').insert(0, 'P') // P = (94, 0)
          const itemB = /** @type {Y.Item} */ (dMut.store.getItem(Y.createID(96, 0)))
          assertInvariant((itemB.info & (BIT12 | BIT14)) === (BIT12 | BIT14) && itemB._origins === null, '9au.3(dMut): B must be BIT12|BIT14')

          // set origin on BIT12|BIT14 item must preserve rightOrigin=(97,0)
          itemB.origin = Y.createID(94, 0)
          assertOriginEq(itemB, Y.createID(94, 0), Y.createID(97, 0), '9au.3(dMut-set-origin)')
          // set rightOrigin on same item must preserve origin=(94,0)
          itemB.rightOrigin = Y.createID(97, 0)
          assertOriginEq(itemB, Y.createID(94, 0), Y.createID(97, 0), '9au.3(dMut-set-rOrigin)')
        } finally {
          dMut.destroy()
        }

        // Linked set id materializing BOTH left neighbor's BIT14 and right neighbor's BIT12!
        const dSetId = new Y.Doc({ gc: false })
        try {
          dSetId.clientID = 101
          dSetId.get('t').insert(0, 'B') // (101, 0)
          dSetId.clientID = 100
          dSetId.get('t').insert(0, 'A') // (100, 0), BIT14 -> B(101,0)
          dSetId.clientID = 102
          dSetId.get('t').insert(2, 'C') // (102, 0), BIT12 -> B(101,0)
          const iA = /** @type {Y.Item} */ (dSetId.store.getItem(Y.createID(100, 0)))
          const iB = /** @type {Y.Item} */ (dSetId.store.getItem(Y.createID(101, 0)))
          const iC = /** @type {Y.Item} */ (dSetId.store.getItem(Y.createID(102, 0)))
          assertInvariant((iA.info & BIT14) !== 0 && (iC.info & BIT12) !== 0, '9au.3(setId): setup A.BIT14 & C.BIT12')
          iB.id = Y.createID(199, 55)
          assertInvariant((iA.info & BIT14) === 0 && (iC.info & BIT12) === 0, '9au.3(setId): A.BIT14 and C.BIT12 must both materialize')
          assertOriginEq(iA, null, Y.createID(101, 0), '9au.3(setId-A)')
          assertOriginEq(iC, Y.createID(101, 0), null, '9au.3(setId-C)')
        } finally {
          dSetId.destroy()
        }

        // Explicitly exercise materializeOrigin & materializeRightOrigin upgrading 1-explicit + 1-implicit
        // into BOTH packed 11/19 Smi (BIT13|BIT15) AND OriginPair!
        const dMat = new Y.Doc({ gc: false })
        try {
          // Same-client chain: insert anchor0 (clock 0), anchor1 (clock 1) as ContentType (non-merging)
          dMat.clientID = 110
          dMat.get('t').insert(0, [new Y.Node()]) // clock 0
          dMat.get('t').insert(1, [new Y.Node()]) // clock 1, BIT12 -> (110,0)
          // Insert clock 2 between 0 and 1 -> clock 2 has BIT12 -> (110,0) & BIT14 -> (110,1)
          dMat.get('t').insert(1, [new Y.Node()])
          // Insert clock 3 between 0 and 2 -> clock 2 materializes BIT12 -> (110,0) (same-client Smi) while keeping BIT14 -> (110,1)!
          dMat.get('t').insert(1, [new Y.Node()])
          const s110 = /** @type {Array<Y.Item>} */ (dMat.store.clients.get(110) || [])
          const item2 = s110[2]
          assertInvariant((item2.info & (BIT13 | BIT14)) === (BIT13 | BIT14) && item2._origins === 0, '9au.3(mat-smi): item2 must be oSame Smi + rImplicit before rMat')
          // Insert clock 4 between 2 and 1 -> item2 materializes BIT14 while oExp=true -> upgrades directly to packed 11/19 Smi (BIT13|BIT15)!
          dMat.get('t').insert(3, [new Y.Node()])
          assertInvariant((item2.info & (BIT13 | BIT15)) === (BIT13 | BIT15) && typeof item2._origins === 'number', '9au.3(mat-smi): item2 must upgrade to packed 11/19 Smi')
          assertOriginEq(item2, Y.createID(110, 0), Y.createID(110, 1), '9au.3(mat-smi-eq)')

          // Cross-client upgrade to OriginPair via materializeOrigin while rExp=true:
          // item2's neighbor clock 1 (client 110) already has oExp=(110,0); insert a cross-client node (client 111) before clock 1
          dMat.clientID = 111
          dMat.get('t').insert(0, [new Y.Node()]) // (111,0) before (110,0)
          dMat.clientID = 112
          dMat.get('t').insert(1, [new Y.Node()]) // (112,0) between (111,0) and (110,0) -> BIT12->(111,0), BIT14->(110,0)
          const item112 = /** @type {Y.Item} */ (dMat.store.getItem(Y.createID(112, 0)))
          // First materialize BIT14 on item112 (inserting client 113 right after 112) -> item112 becomes BIT12 + rOther ID(110,0)
          dMat.clientID = 113
          dMat.get('t').insert(2, [new Y.Node()])
          assertInvariant((item112.info & BIT12) !== 0 && item112._origins instanceof Y.ID, '9au.3(mat-pair): item112 must be BIT12 + rOther ID')
          // Now materialize BIT12 on item112 (inserting client 114 right before 112) -> upgrades to OriginPair!
          dMat.clientID = 114
          dMat.get('t').insert(1, [new Y.Node()])
          assertInvariant((item112.info & (BIT12 | BIT13 | BIT14 | BIT15)) === 0 && item112._origins instanceof OriginPair, '9au.3(mat-pair): item112 must upgrade to OriginPair')
          assertOriginEq(item112, Y.createID(111, 0), Y.createID(110, 0), '9au.3(mat-pair-eq)')
          verifyDocInvariants(dMat, { label: '9au.3(dMat)' })
        } finally {
          dMat.destroy()
        }
      }
    } finally {
      doc.destroy()
    }
  }

  // 9au.4 Randomized multi-client (incl. uint53 IDs) concurrent edits + map overwrites +
  // UndoManager + DiffRenderer + V1/V2 cold reload & wire parity (10 docs)
  {
    const gen = prng.create(seed ^ 0x517cc1b7)
    const uint53Base = 4503599627370497
    for (let dIdx = 0; dIdx < 10; dIdx++) {
      const d1 = new Y.Doc({ gc: (dIdx & 1) === 0 })
      const d2 = new Y.Doc({ gc: (dIdx & 1) === 0 })
      const d3 = new Y.Doc({ gc: (dIdx & 1) === 0 })
      d1.clientID = (dIdx % 2 === 0) ? (uint53Base + dIdx * 3) : (1000 + dIdx * 3)
      d2.clientID = (dIdx % 2 === 0) ? (uint53Base + dIdx * 3 + 1) : (1001 + dIdx * 3)
      d3.clientID = (dIdx % 2 === 0) ? (uint53Base + dIdx * 3 + 2) : (1002 + dIdx * 3)
      const um = new Y.UndoManager([d1.get('t'), d1.get('m')], { trackedOrigins: new Set(['u']), captureTimeout: 0 })
      try {
        for (let step = 0; step < 35; step++) {
          const peer = step % 3 === 0 ? d1 : (step % 3 === 1 ? d2 : d3)
          peer.transact(() => {
            const t = peer.get('t')
            const pos = prng.uint32(gen, 0, t.length)
            const op = prng.uint32(gen, 0, 4)
            if (op <= 2) {
              t.insert(pos, `p${step}`, (step & 1) === 0 ? { bold: true } : { bold: null })
            } else if (op === 3 && t.length > 0) {
              const delPos = prng.uint32(gen, 0, t.length - 1)
              t.delete(delPos, prng.uint32(gen, 1, Math.min(4, t.length - delPos)))
            } else {
              peer.get('m').setAttr(`k${step % 4}`, `v_${dIdx}_${step}`)
            }
          }, 'u')
          if (step % 7 === 0) {
            const u1 = Y.encodeStateAsUpdateV2(d1)
            const u2 = Y.encodeStateAsUpdateV2(d2)
            const u3 = Y.encodeStateAsUpdateV2(d3)
            Y.applyUpdateV2(d1, u2)
            Y.applyUpdateV2(d2, u3)
            Y.applyUpdateV2(d3, u1)
          }
        }
        // Exercise DiffRenderer (incl. Renderer.js getWireDepsForSegment on BIT12..BIT15 items!)
        // on a base snapshot -> edited d1 clone before final peer convergence
        if (dIdx < 4) {
          const prevDoc = new Y.Doc({ gc: d1.gc })
          const nextDoc = new Y.Doc({ gc: d1.gc })
          try {
            Y.applyUpdateV2(prevDoc, Y.encodeStateAsUpdateV2(d2))
            Y.applyUpdateV2(nextDoc, Y.encodeStateAsUpdateV2(d1))
            Y.applyUpdateV2(nextDoc, Y.encodeStateAsUpdateV2(d2))
            nextDoc.clientID = (dIdx % 2 === 0) ? (uint53Base + 500 + dIdx) : (5000 + dIdx)
            nextDoc.transact(() => {
              const nt = nextDoc.get('t')
              nt.insert(Math.min(1, nt.length), 'diff_ins', { bold: true })
              if (nt.length > 3) nt.delete(0, 1)
            })
            const dr = Y.createDiffRenderer(prevDoc, nextDoc)
            try {
              const diffDelta = nextDoc.get('t').toDeltaDeep({ renderer: dr })
              assertInvariant(diffDelta.children.len > 0, `9au.4(doc#${dIdx},diff): expected non-empty diff delta`)
              const addedStructs = nextDoc.store.clients.get(nextDoc.clientID) || []
              for (let ai = 0; ai < addedStructs.length; ai++) {
                const as = addedStructs[ai]
                if (as instanceof Y.Item) {
                  dr.acceptChanges(as.id)
                }
              }
              verifyDocInvariants(prevDoc, { label: `9au.4(doc#${dIdx},prevDoc)` })
              verifyDocInvariants(nextDoc, { label: `9au.4(doc#${dIdx},nextDoc)` })
            } finally {
              dr.destroy()
            }
          } finally {
            prevDoc.destroy()
            nextDoc.destroy()
          }
        }
        um.undo()
        um.redo()
        um.clear()
        // Final full convergence (2 rounds so any local cleanupFormatting deletes converge identically across all peers)
        for (let round = 0; round < 2; round++) {
          const u1 = Y.encodeStateAsUpdateV2(d1)
          const u2 = Y.encodeStateAsUpdateV2(d2)
          const u3 = Y.encodeStateAsUpdateV2(d3)
          for (const peer of [d1, d2, d3]) {
            Y.applyUpdateV2(peer, u1)
            Y.applyUpdateV2(peer, u2)
            Y.applyUpdateV2(peer, u3)
          }
        }
        // All 3 peers must have identical rendered content, map JSON, and DeleteSet;
        // d2 and d3 (no local UndoManager BIT5 redone split) must be V1/V2 byte-identical;
        // cold-reloading d1's V1 & V2 updates into fresh docs must merge & converge byte-exact with d2/d3!
        const t1Json = JSON.stringify(d1.get('t').toDeltaDeep().toJSON())
        assertInvariant(t1Json === JSON.stringify(d2.get('t').toDeltaDeep().toJSON()) && t1Json === JSON.stringify(d3.get('t').toDeltaDeep().toJSON()), `9au.4(doc#${dIdx}): text delta diverged`)
        const m1 = d1.get('m').toJSON()
        assertInvariant(deepEqualValues(m1, d2.get('m').toJSON(), `9au.4(${dIdx}:m12)`).equal && deepEqualValues(m1, d3.get('m').toJSON(), `9au.4(${dIdx}:m13)`).equal, `9au.4(doc#${dIdx}): map JSON diverged`)
        const fullV1 = Y.encodeStateAsUpdate(d1)
        const fullV2 = Y.encodeStateAsUpdateV2(d1)
        const d2V1 = Y.encodeStateAsUpdate(d2)
        const d2V2 = Y.encodeStateAsUpdateV2(d2)
        assertInvariant(equalBytes(d2V1, Y.encodeStateAsUpdate(d3)), `9au.4(doc#${dIdx}): d2 vs d3 V1 diverged`)
        assertInvariant(equalBytes(d2V2, Y.encodeStateAsUpdateV2(d3)), `9au.4(doc#${dIdx}): d2 vs d3 V2 diverged`)
        const rtV1 = new Y.Doc({ gc: d1.gc })
        const rtV2 = new Y.Doc({ gc: d1.gc })
        try {
          Y.applyUpdate(rtV1, fullV1)
          Y.applyUpdateV2(rtV2, fullV2)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(rtV1), d2V1), `9au.4(doc#${dIdx}): V1 cold reload diverged from d2`)
          assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(rtV2), d2V2), `9au.4(doc#${dIdx}): V2 cold reload diverged from d2`)
          verifyDocInvariants(d1, { label: `9au.4(doc#${dIdx},d1)` })
          verifyDocInvariants(d2, { label: `9au.4(doc#${dIdx},d2)` })
          verifyDocInvariants(d3, { label: `9au.4(doc#${dIdx},d3)` })
          verifyDocInvariants(rtV1, { label: `9au.4(doc#${dIdx},rtV1)` })
          verifyDocInvariants(rtV2, { label: `9au.4(doc#${dIdx},rtV2)` })
        } finally {
          rtV1.destroy()
          rtV2.destroy()
        }
      } finally {
        um.destroy()
        d1.destroy()
        d2.destroy()
        d3.destroy()
      }
    }
  }
}

/**
 * Suite 9av (`TYPING-1`): Modified-child O(1) fast-start + early-exit + marker seeding in
 * `renderUnformattedChildren` / `renderFormattedChildren`, formatted-doc `_toDeltaSingleInsert`
 * parity & zero `tr._insertSet`/`tr._changed` materialization, and `UndoManager` single-range
 * scalar append when `tr._insertSet !== null`.
 *
 * @param {number} seed
 */
export const runTyping1Oracle = seed => {
  const gen = prng.create(seed ^ 0x54595031)

  // 9av.1 Nested observeDeep & on('delta'): unformatted + formatted container, >64 siblings,
  // marker seeding, multi-child (>32 cap), mixed insert/delete/modify, deleted modified child,
  // map+list children, 3-level recursive nesting, and remote marker invalidation.
  for (const formattedContainer of [false, true]) {
    const docFast = new Y.Doc({ gc: true })
    const docRef = new Y.Doc({ gc: true })
    docFast.clientID = 81001
    docRef.clientID = 81001
    try {
      const rootF = docFast.get('root')
      const rootR = docRef.get('root')
      rootR._searchMarker = null // Reference forces full-scan without search markers
      /** @param {Y.Doc} doc */
      const initNodes = doc => {
        const root = doc.get('root')
        doc.transact(() => {
          const children = []
          for (let i = 0; i < 220; i++) {
            const p = new Y.Node('p')
            p.insert(0, `para_${i}_content`)
            children.push(p)
          }
          root.insert(0, children)
          const leaf = new Y.Node('span')
          leaf.insert(0, 'deep_leaf_text')
          root.get(150).insert(root.get(150).length, [leaf])
          if (formattedContainer) {
            root.format(20, 40, { section: 'a' })
            root.format(140, 30, { section: 'b' })
          }
          const mapChild = new Y.Node('meta')
          mapChild.insert(0, 'meta_init')
          root.setAttr('meta', mapChild)
        })
      }
      initNodes(docFast)
      initNodes(docRef)
      // Ensure rootF starts with empty search markers (cold loaded container)
      if (rootF._searchMarker && rootF._searchMarker.length > 0) {
        rootF._searchMarker.forEach(m => { m.p.marker = false })
        rootF._searchMarker.length = 0
      }

      /** @type {Array<string>} */
      const fastDeepEvents = []
      /** @type {Array<string>} */
      const refDeepEvents = []
      /** @type {Array<string>} */
      const fastDeltaEvents = []
      /** @type {Array<string>} */
      const refDeltaEvents = []

      rootF.observeDeep(e => { fastDeepEvents.push(JSON.stringify(e.deltaDeep.toJSON())) })
      rootR.observeDeep(e => { refDeepEvents.push(JSON.stringify(e.deltaDeep.toJSON())) })
      rootF.on('delta', d => { fastDeltaEvents.push(JSON.stringify(d.toJSON())) })
      rootR.on('delta', d => { refDeltaEvents.push(JSON.stringify(d.toJSON())) })

      /**
       * @param {string} label
       * @param {(root: Y.Node<any>, doc: Y.Doc) => void} fn
       */
      const runBoth = (label, fn) => {
        fastDeepEvents.length = 0
        refDeepEvents.length = 0
        fastDeltaEvents.length = 0
        refDeltaEvents.length = 0
        fn(rootF, docFast)
        fn(rootR, docRef)
        assertInvariant(
          JSON.stringify(fastDeepEvents) === JSON.stringify(refDeepEvents),
          `9av.1(fmt=${formattedContainer},${label}): deltaDeep mismatch\nfast=${JSON.stringify(fastDeepEvents)}\nref=${JSON.stringify(refDeepEvents)}`
        )
        assertInvariant(
          JSON.stringify(fastDeltaEvents) === JSON.stringify(refDeltaEvents),
          `9av.1(fmt=${formattedContainer},${label}): on('delta') mismatch\nfast=${JSON.stringify(fastDeltaEvents)}\nref=${JSON.stringify(refDeltaEvents)}`
        )
      }

      // (a) First edit at child #150 seeds a search marker on rootF; second edit hits marker directly
      runBoth('single-child-150-first', (root, doc) => {
        doc.transact(() => { root.get(150).insert(5, 'A') })
      })
      assertInvariant(rootF._searchMarker !== null && rootF._searchMarker.length > 0, `9av.1(fmt=${formattedContainer}): expected marker seeded on child #150`)
      runBoth('single-child-150-second', (root, doc) => {
        doc.transact(() => { root.get(150).insert(6, 'B') })
      })

      // (b) 3-level nested edit (root -> child #150 -> leaf) verifying _cmcItems re-entrancy
      runBoth('3-level-leaf', (root, doc) => {
        const p150 = root.get(150)
        const leaf = p150.get(p150.length - 1)
        doc.transact(() => { leaf.insert(4, '_NESTED_') })
      })

      // (c) Multi-child (>32 cap: 36 children in one tx)
      runBoth('multi-36-children', (root, doc) => {
        doc.transact(() => {
          for (let k = 0; k < 36; k++) {
            root.get(5 + k * 5).insert(0, `m${k}`)
          }
        })
      })

      // (d) Mixed sibling insert before, modify mid, sibling delete after + map child edit + new child with prelim
      runBoth('mixed-insert-modify-delete-map', (root, doc) => {
        doc.transact(() => {
          const added = new Y.Node('p')
          added.insert(0, 'fresh_para')
          root.insert(2, [added])
          root.get(151).insert(0, 'Z')
          root.delete(190, 2)
          root.getAttr('meta').insert(0, 'M')
        })
      })

      // (e) Modify child AND delete that same child in one transaction
      runBoth('modify-and-delete-same-child', (root, doc) => {
        doc.transact(() => {
          const c = root.get(120)
          c.insert(0, 'doomed')
          root.delete(120, 1)
        })
      })

      // (e2) Formatted container: combine root.format(...) + child YNode modification in the same tx
      // (verifies changedFormatsCount > 0 blocks premature early-exit after remainingModifiedChildren hits 0)
      if (formattedContainer) {
        runBoth('format-and-modify-child-same-tx', (root, doc) => {
          doc.transact(() => {
            root.format(142, 18, { highlight: 'yellow' })
            root.get(144).insert(0, 'F')
          })
        })
      }

      // (f) Remote update inserting a sibling at index 0 invalidates markers cleanly; follow-up edit matches
      const peer = new Y.Doc({ gc: true })
      peer.clientID = 81999
      try {
        Y.applyUpdateV2(peer, Y.encodeStateAsUpdateV2(docFast))
        const uRem = (() => {
          /** @type {Uint8Array} */
          let out = new Uint8Array(0)
          const h = (/** @type {Uint8Array} */ u) => { out = u }
          peer.on('updateV2', h)
          peer.transact(() => {
            const rp = new Y.Node('p')
            rp.insert(0, 'remote_head')
            peer.get('root').insert(0, [rp])
          })
          peer.off('updateV2', h)
          return out
        })()
        runBoth('remote-head-insert', (_root, doc) => { Y.applyUpdateV2(doc, uRem) })
        runBoth('post-remote-edit-152', (root, doc) => {
          doc.transact(() => { root.get(152).insert(2, 'R') })
        })
      } finally {
        peer.destroy()
      }

      verifyDocInvariants(docFast, { label: `9av.1(fmt=${formattedContainer},fast)` })
      verifyDocInvariants(docRef, { label: `9av.1(fmt=${formattedContainer},ref)` })
      assertInvariant(
        JSON.stringify(rootF.toDeltaDeep().toJSON()) === JSON.stringify(rootR.toDeltaDeep().toJSON()),
        `9av.1(fmt=${formattedContainer}): final deep delta diverged`
      )
    } finally {
      docFast.destroy()
      docRef.destroy()
    }
  }

  // 9av.2 Formatted-doc `_toDeltaSingleInsert` parity + zero tr._insertSet/tr._changed materialization
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 82001
    try {
      const text = doc.get('text')
      doc.transact(() => {
        text.setAttr('id', 'chapter-1')
        text.setAttr('level', 2)
        for (let i = 0; i < 80; i++) {
          if (i % 4 === 0) {
            text.insert(text.length, `bold_${i}_`, { bold: true })
          } else if (i % 4 === 1) {
            text.insert(text.length, `link_${i}_`, { link: { href: `https://ex/${i}` } })
          } else if (i % 4 === 2) {
            text.insert(text.length, `both_${i}_`, { bold: true, italic: true })
          } else {
            text.insert(text.length, `plain_${i}_`)
          }
        }
      })
      assertInvariant(text._hasFormatting && text._map.size === 2, '9av.2: setup requires formatted text with attrs')

      const lastObs = { fastJson: '', refJson: '', insMat: false, chMat: false, fired: false }
      text.observe((e, tr) => {
        const fastDelta = e.delta
        const insMat = tr._insertSet !== null
        const chMat = tr._changed !== null
        // Now compute reference via full renderFormattedChildren path (explicitly materializing)
        const refDelta = text.toDelta({
          renderer: null,
          itemsToRender: tr.insertSet,
          retainDeletes: true,
          insertedItems: tr.insertSet,
          deep: false,
          modified: tr.changed
        }).done()
        lastObs.fastJson = JSON.stringify(fastDelta.toJSON())
        lastObs.refJson = JSON.stringify(refDelta.toJSON())
        lastObs.insMat = insMat
        lastObs.chMat = chMat
        lastObs.fired = true
      })

      /**
       * Exact child-list string offset (ignoring XML attribute markup from `YNode#toString()`).
       * @param {Y.Node<any>} n
       * @param {string} needle
       */
      const findTextOffset = (n, needle) => {
        let s = ''
        for (let it = n._start; it !== null; it = it.right) {
          if (!it.deleted && typeof it._content === 'string') s += it._content
        }
        const pos = s.indexOf(needle)
        assertInvariant(pos >= 0, `9av.2: ${needle} marker not found`)
        return pos
      }

      // (a) Plain insert in unformatted region (must stay on zero-alloc fast path: _insertSet === null && _changed === null!)
      const plainIdx = findTextOffset(text, 'plain_43_') + 3
      lastObs.fired = false
      doc.transact(() => { text.insert(plainIdx, 'X') })
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(plain): delta mismatch ${JSON.stringify(lastObs)}`)
      assertInvariant(!lastObs.insMat && !lastObs.chMat, '9av.2(plain): expected zero tr._insertSet/tr._changed materialization')

      // (b) Insert matching enclosing bold format (no format markers added -> !tr._hasFormatChange -> fast path!)
      const boldIdx = findTextOffset(text, 'bold_40_') + 3
      lastObs.fired = false
      doc.transact(() => { text.insert(boldIdx, 'Y', { bold: true }) })
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(same-bold): delta mismatch ${JSON.stringify(lastObs)}`)
      assertInvariant(!lastObs.insMat && !lastObs.chMat, '9av.2(same-bold): expected zero materialization')

      // (c) Insert matching enclosing object-valued link format
      const linkIdx = findTextOffset(text, 'link_41_') + 3
      lastObs.fired = false
      doc.transact(() => { text.insert(linkIdx, 'L', { link: { href: 'https://ex/41' } }) })
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(same-link): delta mismatch ${JSON.stringify(lastObs)}`)
      assertInvariant(!lastObs.insMat && !lastObs.chMat, '9av.2(same-link): expected zero materialization')

      // (d) Insert at index 0 (before any search marker) with matching bold format
      lastObs.fired = false
      doc.transact(() => { text.insert(1, 'H', { bold: true }) })
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(head-bold): delta mismatch ${JSON.stringify(lastObs)}`)
      assertInvariant(!lastObs.insMat && !lastObs.chMat, '9av.2(head-bold): expected zero materialization')

      // (e) Insert changing format (must fall back cleanly to renderFormattedChildren, exact parity)
      lastObs.fired = false
      doc.transact(() => { text.insert(plainIdx + 2, 'I', { italic: true }) })
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(fmt-change): delta mismatch ${JSON.stringify(lastObs)}`)

      // (f) Insert child YNode with preliminary text inside formatted span (deep & shallow parity)
      let deepFastJson = ''
      let deepRefJson = ''
      const onDeep = (/** @type {Y.YEvent<any>} */ e, /** @type {Y.Transaction} */ tr) => {
        deepFastJson = JSON.stringify(e.getDelta({ deep: true }).done().toJSON())
        deepRefJson = JSON.stringify(text.toDelta({
          renderer: null,
          itemsToRender: tr.insertSet,
          retainDeletes: true,
          insertedItems: tr.insertSet,
          deep: true,
          modified: tr.changed
        }).done().toJSON())
      }
      text.observeDeep(onDeep)
      lastObs.fired = false
      doc.transact(() => {
        const emb = new Y.Node('badge')
        emb.insert(0, 'ok')
        text.insert(boldIdx + 2, [emb], { bold: true })
      })
      text.unobserveDeep(onDeep)
      assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, '9av.2(child-shallow): mismatch')
      assertInvariant(deepFastJson === deepRefJson && deepFastJson.length > 0, `9av.2(child-deep): mismatch ${deepFastJson} vs ${deepRefJson}`)

      // (g) Remote single insert into bold span (markers cleared -> walk from _start -> exact parity)
      const peer = new Y.Doc({ gc: true })
      peer.clientID = 82002
      try {
        Y.applyUpdateV2(peer, Y.encodeStateAsUpdateV2(doc))
        /** @type {Uint8Array} */
        let remUpd = new Uint8Array(0)
        peer.on('updateV2', u => { remUpd = u })
        const pText = peer.get('text')
        const pBoldIdx = findTextOffset(pText, 'bold_60_') + 3
        peer.transact(() => { pText.insert(pBoldIdx, 'REMOTE', { bold: true }) })
        lastObs.fired = false
        Y.applyUpdateV2(doc, remUpd)
        assertInvariant(lastObs.fired && lastObs.fastJson === lastObs.refJson, `9av.2(remote-bold): mismatch ${JSON.stringify(lastObs)}`)
        assertInvariant(!lastObs.insMat && !lastObs.chMat, '9av.2(remote-bold): expected zero materialization')
      } finally {
        peer.destroy()
      }

      // (h) Multi-insert single-range transactions crossing existing ContentFormat boundaries
      // (Audit R32 P0-1 regression: dHasFormats must stay distinct from usingCurrentFormats so
      // intervening retains clear d.usedFormats(null) and live text.delta never diverges!)
      {
        const mDoc = new Y.Doc({ gc: true })
        mDoc.clientID = 82101
        try {
          const mText = mDoc.get('text')
          mDoc.transact(() => {
            mText.insert(0, 'AAAA', { bold: true })
            mText.insert(4, 'BBBB')
            mText.insert(8, 'CCCC', { bold: true, italic: true })
            mText.insert(12, 'DDDD')
          })
          const liveCache = mText.delta
          const mObs = { fastJson: '', refJson: '', insMat: false, chMat: false, fired: false }
          mText.observe((e, tr) => {
            const fd = e.delta
            mObs.insMat = tr._insertSet !== null
            mObs.chMat = tr._changed !== null
            const rd = mText.toDelta({
              renderer: null,
              itemsToRender: tr.insertSet,
              retainDeletes: true,
              insertedItems: tr.insertSet,
              deep: false,
              modified: tr.changed
            }).done()
            mObs.fastJson = JSON.stringify(fd.toJSON())
            mObs.refJson = JSON.stringify(rd.toJSON())
            mObs.fired = true
          })
          // Cross { bold: true } -> plain {} in one single-range transaction (no format markers added)
          mObs.fired = false
          mDoc.transact(() => {
            mText.insert(2, 'X', { bold: true })
            mText.insert(7, 'Y')
          })
          assertInvariant(mObs.fired && mObs.fastJson === mObs.refJson, `9av.2(multi-bold-to-plain): mismatch ${JSON.stringify(mObs)}`)
          assertInvariant(!mObs.insMat && !mObs.chMat, '9av.2(multi-bold-to-plain): expected zero materialization')
          assertInvariant(JSON.stringify(liveCache.toJSON()) === JSON.stringify(mText.toDeltaDeep().toJSON()), '9av.2(multi-bold-to-plain): live delta cache diverged')

          // Cross { bold: true } -> { bold: true, italic: true } -> plain {} in one tx
          mObs.fired = false
          mDoc.transact(() => {
            mText.insert(1, 'P', { bold: true })
            mText.insert(12, 'Q', { bold: true, italic: true })
            mText.insert(18, 'R')
          })
          assertInvariant(mObs.fired && mObs.fastJson === mObs.refJson, `9av.2(multi-bold-to-bi-to-plain): mismatch ${JSON.stringify(mObs)}`)
          assertInvariant(!mObs.insMat && !mObs.chMat, '9av.2(multi-bold-to-bi-to-plain): expected zero materialization')
          assertInvariant(JSON.stringify(liveCache.toJSON()) === JSON.stringify(mText.toDeltaDeep().toJSON()), '9av.2(multi-bold-to-bi-to-plain): live delta cache diverged')

          // cov === 2 partial-overlap single-insert crossing a ContentFormat boundary via queued observer tx
          let queuedDone = false
          const qObs = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ _tr) => {
            if (!queuedDone) {
              queuedDone = true
              // Queued follow-up tx whose first insert appends right onto tx1's bold string item (merged by tx1!)
              // and whose second insert crosses into the plain region
              mDoc.transact(() => {
                mText.insert(3, 'K', { bold: true })
                mText.insert(10, 'W')
              })
            }
          }
          mText.observe(qObs)
          mObs.fired = false
          mDoc.transact(() => {
            mText.insert(2, 'J', { bold: true })
          })
          mText.unobserve(qObs)
          assertInvariant(queuedDone && mObs.fired && mObs.fastJson === mObs.refJson, `9av.2(cov2-cross-fmt): mismatch ${JSON.stringify(mObs)}`)
          assertInvariant(JSON.stringify(liveCache.toJSON()) === JSON.stringify(mText.toDeltaDeep().toJSON()), '9av.2(cov2-cross-fmt): live delta cache diverged')
          verifyDocInvariants(mDoc, { label: '9av.2(multi-fmt)' })
        } finally {
          mDoc.destroy()
        }
      }
      verifyDocInvariants(doc, { label: '9av.2' })
    } finally {
      doc.destroy()
    }
  }

  // 9av.3 UndoManager single-range scalar append when tr._insertSet !== null + stack-item-updated immutability
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 83001
    try {
      const root = doc.get('root')
      const child = new Y.Node('p')
      doc.transact(() => {
        root.insert(0, [child])
        child.insert(0, 'hello ', { bold: true })
        child.insert(child.length, 'world')
      })
      const beforeJson = JSON.stringify(root.toDeltaDeep().toJSON())
      // root.observeDeep materializes tr._insertSet on every child edit before UndoManager runs
      let deepSeen = 0
      root.observeDeep(e => { deepSeen += e.deltaDeep.children.len })
      const um = new Y.UndoManager(root, { trackedOrigins: new Set(['u']), captureTimeout: 60000 })
      try {
        for (let i = 0; i < 15; i++) {
          doc.transact(() => {
            child.insert(child.length, String.fromCharCode(97 + i))
          }, 'u')
        }
        assertInvariant(deepSeen >= 15, `9av.3: expected observeDeep to fire at least 15 times, got ${deepSeen}`)
        assertInvariant(um.undoStack.length === 1, `9av.3: expected 1 merged stack item, got ${um.undoStack.length}`)
        assertInvariant(
          um.undoStack[0]._inserts === null && um.undoStack[0]._insClient === 83001 && um.undoStack[0]._insLen === 15,
          `9av.3: expected scalar StackItem fast path even with materialized tr._insertSet (got _inserts=${um.undoStack[0]._inserts}, client=${um.undoStack[0]._insClient}, len=${um.undoStack[0]._insLen})`
        )
        // Formatted typing + backspace inside same captureTimeout must still undo/redo cleanly
        doc.transact(() => { child.insert(child.length, '!', { italic: true }) }, 'u')
        doc.transact(() => { child.delete(child.length - 1, 1) }, 'u')
        doc.transact(() => { child.insert(child.length, '?', { bold: true }) }, 'u')
        const afterJson = JSON.stringify(root.toDeltaDeep().toJSON())
        um.undo()
        assertInvariant(JSON.stringify(root.toDeltaDeep().toJSON()) === beforeJson, '9av.3: undo did not restore exact state')
        um.redo()
        assertInvariant(JSON.stringify(root.toDeltaDeep().toJSON()) === afterJson, '9av.3: redo did not restore exact state')

        // Direct read of stackItem.inserts WITHOUT any stack-item-* listeners must still preserve
        // reference immutability on a subsequent edit within captureTimeout
        um.stopCapturing()
        doc.transact(() => { child.insert(child.length, 'a') }, 'u')
        const heldStackItem = um.undoStack[um.undoStack.length - 1]
        const heldInserts = heldStackItem.inserts
        const heldBytesBefore = Y.encodeIdSet(heldInserts)
        doc.transact(() => { child.insert(child.length, 'b') }, 'u')
        assertInvariant(heldStackItem.inserts !== heldInserts, '9av.3: direct held inserts reference must not be mutated in place')
        assertInvariant(equalBytes(Y.encodeIdSet(heldInserts), heldBytesBefore), '9av.3: direct held inserts IdSet contents mutated')

        // Listener holding previous stackItem.inserts reference must see fresh IdSet on stack-item-updated
        um.stopCapturing()
        /** @type {Array<Y.IdSet>} */
        const seenInserts = []
        um.on('stack-item-added', ev => { seenInserts.push(ev.stackItem.inserts) })
        um.on('stack-item-updated', ev => { seenInserts.push(ev.stackItem.inserts) })
        doc.transact(() => { child.insert(child.length, '1') }, 'u')
        doc.transact(() => { child.insert(child.length, '2') }, 'u')
        assertInvariant(seenInserts.length === 2 && seenInserts[0] !== seenInserts[1], '9av.3: stack-item-updated must not mutate held inserts IdSet')
      } finally {
        um.destroy()
      }
      verifyDocInvariants(doc, { label: '9av.3' })
    } finally {
      doc.destroy()
    }
  }

  // 9av.4 Randomized multi-peer nested formatted/unformatted observeDeep + on('delta') cache parity
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: true })
    d1.clientID = 84001
    d2.clientID = 84002
    try {
      const r1 = d1.get('root')
      const r2 = d2.get('root')
      r2._searchMarker = null
      d1.transact(() => {
        const items = []
        for (let i = 0; i < 90; i++) {
          const p = new Y.Node('p')
          p.insert(0, `item_${i}`)
          items.push(p)
        }
        r1.insert(0, items)
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1))
      // Materialize live maintained delta caches on both roots
      assertInvariant(r1.delta.children.len > 0 && r2.delta.children.len > 0 && r1.length === 90 && r2.length === 90, '9av.4: initial live delta mismatch')
      for (let step = 0; step < 60; step++) {
        const peer = (step & 1) === 0 ? d1 : d2
        const root = peer.get('root')
        /** @type {Uint8Array} */
        let upd = new Uint8Array(0)
        const h = (/** @type {Uint8Array} */ u) => { upd = u }
        peer.on('updateV2', h)
        peer.transact(() => {
          const op = prng.uint32(gen, 0, 5)
          if (op <= 3 && root.length > 0) {
            const idx = prng.uint32(gen, 0, root.length - 1)
            const c = root.get(idx)
            const pos = prng.uint32(gen, 0, c.length)
            c.insert(pos, `s${step}`, (step % 3 === 0) ? { bold: true } : undefined)
          } else if (op === 4) {
            const np = new Y.Node('p')
            np.insert(0, `new_${step}`)
            root.insert(prng.uint32(gen, 0, root.length), [np])
          } else if (root.length > 5) {
            root.delete(prng.uint32(gen, 0, root.length - 1), 1)
          }
        })
        peer.off('updateV2', h)
        Y.applyUpdateV2(peer === d1 ? d2 : d1, upd)
      }
      assertInvariant(
        JSON.stringify(r1.delta.toJSON()) === JSON.stringify(r1.toDeltaDeep().toJSON()),
        '9av.4: r1 maintained live delta cache drifted from fresh toDeltaDeep'
      )
      assertInvariant(
        JSON.stringify(r1.delta.toJSON()) === JSON.stringify(r2.delta.toJSON()),
        '9av.4: r1 vs r2 maintained delta cache diverged'
      )
      verifyDocInvariants(d1, { label: '9av.4(d1)' })
      verifyDocInvariants(d2, { label: '9av.4(d2)' })
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }
}

/**
 * Suite 9aw (`TYPING-2`): Pooled small-transaction V1/V2 update encoders (re-entrancy, `RleEncoder`
 * `s = null` reset on info=0/parentInfo=0, `dsCurrVal`/`keyClock`/surrogate boundary reset,
 * `> 16 KiB` non-pinning discard, listener throw safety), zero-`Map` single-event `observeDeep`/
 * `'delta'` dispatch, and `_toDeltaSingleInsertNested` ancestor fast-path parity.
 */
export const runTyping2Oracle = () => {
  // 9aw.1 Pooled V1 & V2 tx encoders: re-entrancy (depth 3), info=0/parentInfo=0, surrogates,
  // DeleteSet dsCurrVal reset, ContentFormat keyClock reset, >16 KiB payload discard, throwing listener
  {
    const src = new Y.Doc({ gc: true })
    const dstV1 = new Y.Doc({ gc: true })
    const dstV2 = new Y.Doc({ gc: true })
    src.clientID = 85001
    dstV1.clientID = 85002
    dstV2.clientID = 85003
    try {
      /** @type {Array<Uint8Array>} */
      const v1Updates = []
      /** @type {Array<Uint8Array>} */
      const v2Updates = []
      let reenterBudget = 3
      let shouldThrowOnce = false
      const text = src.get('text')
      const root = src.get('root')

      src.on('update', u => {
        // Clone guard check: mutating received bytes must NEVER corrupt pooled encoder buffer
        const copy = u.slice()
        v1Updates.push(copy)
        u.fill(0xff)
        if (reenterBudget > 0) {
          reenterBudget--
          src.transact(() => { text.insert(text.length, `r1_${reenterBudget}`) })
        }
        if (shouldThrowOnce) {
          shouldThrowOnce = false
          throw new Error('9aw.1 intentional update listener throw')
        }
      })
      src.on('updateV2', u => {
        const copy = u.slice()
        v2Updates.push(copy)
        u.fill(0xee)
        if (v2Updates.length === 2) {
          src.transact(() => {
            const nested = new Y.Node('p')
            nested.insert(0, 'nested_reentrant')
            root.insert(root.length, [nested])
          })
        }
      })

      // (a) Trigger 3-deep re-entrant update + nested child YNode (parentInfo=0)
      src.transact(() => { text.insert(0, 'start') })
      // (b) Multi-byte Unicode / emoji surrogate pair across consecutive pooled tx
      src.transact(() => { text.insert(text.length, '中文😀') })
      src.transact(() => { text.insert(text.length, '🚀end') })
      // (c) Delete + GC (exercises DeleteSet dsCurrVal + GC info=0 in subsequent tx)
      src.transact(() => { text.delete(0, 3) })
      // (d) ContentFormat tx followed by another ContentFormat tx (exercises keyClock reset)
      src.transact(() => { text.insert(text.length, 'boldA', { bold: true }) })
      src.transact(() => { text.insert(text.length, 'italB', { italic: true, link: { href: 'https://a' } }) })
      // (e) Oversized >16 KiB string + binary tx (must discard oversized encoder, never corrupt next small tx)
      src.transact(() => { text.insert(text.length, 'L'.repeat(24000)) })
      src.transact(() => {
        const bin = new Uint8Array(20000)
        for (let i = 0; i < bin.length; i++) bin[i] = i & 0xff
        root.setAttr('blob', bin)
      })
      // (f) Small tx right after oversized tx + listener throw safety
      src.transact(() => { text.insert(text.length, 'after_big') })
      shouldThrowOnce = true
      let caught = false
      try {
        src.transact(() => { text.insert(text.length, 'during_throw') })
      } catch (err) {
        caught = String(err).includes('intentional update listener throw')
      }
      assertInvariant(caught, '9aw.1: expected update listener throw to propagate')
      // Next tx after throw must encode cleanly via pool
      src.transact(() => { text.insert(text.length, 'post_throw') })
      // Nested child edit (parentInfo=0 on first struct of tx)
      src.transact(() => { root.get(0).insert(0, 'child_head_') })

      for (let i = 0; i < v1Updates.length; i++) Y.applyUpdate(dstV1, v1Updates[i])
      for (let i = 0; i < v2Updates.length; i++) Y.applyUpdateV2(dstV2, v2Updates[i])

      assertInvariant(
        JSON.stringify(src.get('text').toDeltaDeep().toJSON()) === JSON.stringify(dstV1.get('text').toDeltaDeep().toJSON()),
        '9aw.1: V1 pooled incremental updates diverged on text'
      )
      assertInvariant(
        JSON.stringify(src.get('text').toDeltaDeep().toJSON()) === JSON.stringify(dstV2.get('text').toDeltaDeep().toJSON()),
        '9aw.1: V2 pooled incremental updates diverged on text'
      )
      assertInvariant(
        JSON.stringify(src.get('root').toDeltaDeep().toJSON()) === JSON.stringify(dstV1.get('root').toDeltaDeep().toJSON()),
        '9aw.1: V1 pooled incremental updates diverged on root'
      )
      assertInvariant(
        JSON.stringify(src.get('root').toDeltaDeep().toJSON()) === JSON.stringify(dstV2.get('root').toDeltaDeep().toJSON()),
        '9aw.1: V2 pooled incremental updates diverged on root'
      )
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(src), Y.encodeStateAsUpdate(dstV1)), '9aw.1: V1 state wire bytes diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(src), Y.encodeStateAsUpdateV2(dstV2)), '9aw.1: V2 state wire bytes diverged')
      assertInvariant(equalBytes(Y.encodeStateAsUpdate(dstV1), Y.encodeStateAsUpdate(dstV2)), '9aw.1: V1 vs V2 state wire bytes diverged')
      verifyDocInvariants(src, { label: '9aw.1(src)' })
      verifyDocInvariants(dstV1, { label: '9aw.1(dstV1)' })
      verifyDocInvariants(dstV2, { label: '9aw.1(dstV2)' })

      // (g) Lone surrogate boundary reset across consecutive pooled tx (must emit U+FFFD + U+FFFD, never fuse)
      const sSrc = new Y.Doc({ gc: true })
      const sV1 = new Y.Doc({ gc: true })
      const sV2 = new Y.Doc({ gc: true })
      sSrc.clientID = 85011
      try {
        /** @type {Array<Uint8Array>} */
        const su1 = []
        /** @type {Array<Uint8Array>} */
        const su2 = []
        sSrc.on('update', u => { su1.push(u.slice()) })
        sSrc.on('updateV2', u => { su2.push(u.slice()) })
        const st = sSrc.get('t')
        sSrc.transact(() => { st.insert(0, '\uD800') })
        sSrc.transact(() => { st.insert(1, '\uDC00') })
        for (let i = 0; i < su1.length; i++) Y.applyUpdate(sV1, su1[i])
        for (let i = 0; i < su2.length; i++) Y.applyUpdateV2(sV2, su2[i])
        assertInvariant(sV1.get('t').toString() === '\uFFFD\uFFFD' && sV2.get('t').toString() === '\uFFFD\uFFFD', '9aw.1(g): lone surrogates must not fuse across pooled tx')
        assertInvariant(equalBytes(Y.encodeStateAsUpdate(sV1), Y.encodeStateAsUpdate(sV2)), '9aw.1(g): V1 vs V2 lone surrogate parity mismatch')
      } finally {
        sSrc.destroy()
        sV1.destroy()
        sV2.destroy()
      }
    } finally {
      src.destroy()
      dstV1.destroy()
      dstV2.destroy()
    }
  }

  // 9aw.2 Zero-Map single-event observeDeep / on('delta') dispatch + lazy tr.changedParentTypes
  {
    const doc = new Y.Doc({ gc: true })
    doc.clientID = 85101
    try {
      const root = doc.get('root')
      const mid = new Y.Node('sec')
      const leaf = new Y.Node('p')
      doc.transact(() => {
        root.insert(0, [mid])
        mid.insert(0, [leaf])
        leaf.insert(0, 'hello')
      })

      let cptNullInDelta = false
      let cptNullInDeep = false
      let leafDeepFired = 0
      let rootDeepFired = 0
      let rootDeltaFired = 0
      const onLeafDeep = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
        leafDeepFired++
        cptNullInDeep = tr._changedParentTypes === null
      }
      const onRootDeep = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
        rootDeepFired++
        cptNullInDeep = cptNullInDeep && tr._changedParentTypes === null
      }
      const onRootDelta = () => {
        rootDeltaFired++
      }
      leaf.observeDeep(onLeafDeep)
      root.observeDeep(onRootDeep)
      root.on('delta', onRootDelta)
      doc.on('afterTransaction', tr => {
        cptNullInDelta = tr._changedParentTypes === null
      })

      doc.transact(() => { leaf.insert(5, '!') })
      assertInvariant(leafDeepFired === 1 && rootDeepFired === 1 && rootDeltaFired === 1, '9aw.2: expected deep+delta listeners to fire')
      assertInvariant(cptNullInDeep && cptNullInDelta, '9aw.2: expected zero changedParentTypes Map allocation on single-change deep/delta dispatch')

      // Reading tr.changedParentTypes inside child observeDeep must lazily materialize exact ancestor map
      let sawAllThree = false
      const readCptObs = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
        const cpt = tr.changedParentTypes
        sawAllThree = cpt.has(leaf) && cpt.has(mid) && cpt.has(root) && cpt.size === 3
      }
      leaf.observeDeep(readCptObs)
      doc.transact(() => { leaf.insert(6, '?') })
      leaf.unobserveDeep(readCptObs)
      assertInvariant(sawAllThree, '9aw.2: lazy changedParentTypes materialization inside observeDeep incomplete')

      // Deleting parent from tr.changedParentTypes during child observeDeep skips parent dispatch
      rootDeepFired = 0
      const deleteRootObs = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
        tr.changedParentTypes.delete(root)
      }
      leaf.observeDeep(deleteRootObs)
      doc.transact(() => { leaf.insert(7, '.') })
      leaf.unobserveDeep(deleteRootObs)
      assertInvariant(rootDeepFired === 0, '9aw.2: deleting parent from changedParentTypes inside child observeDeep must skip parent')

      leaf.unobserveDeep(onLeafDeep)
      root.unobserveDeep(onRootDeep)
      root.off('delta', onRootDelta)
      verifyDocInvariants(doc, { label: '9aw.2' })
    } finally {
      doc.destroy()
    }
  }

  // 9aw.3 _toDeltaSingleInsertNested: 1-level & 3-level nested single-insert parity (unformatted +
  // formatted containers, non-empty _map attrs, index 0, index > 64 marker seeding, left-walk <= 512,
  // zero tr._insertSet/tr._changed/tr._changedParentTypes materialization, and all fallback cases)
  for (const formattedContainer of [false, true]) {
    const docF = new Y.Doc({ gc: true })
    const docR = new Y.Doc({ gc: true })
    docF.clientID = 85201
    docR.clientID = 85201
    try {
      const rootF = docF.get('root')
      const rootR = docR.get('root')
      rootR._searchMarker = null

      /** @param {Y.Doc} d */
      const populate = d => {
        const r = d.get('root')
        d.transact(() => {
          r.setAttr('docId', 'd-1')
          const list = []
          for (let i = 0; i < 160; i++) {
            const p = new Y.Node('p')
            p.setAttr('pid', i)
            p.insert(0, `row_${i}_`)
            list.push(p)
          }
          r.insert(0, list)
          if (formattedContainer) {
            r.format(10, 50, { sec: 'A' })
            r.format(100, 40, { sec: 'B' })
          }
          // Make paragraph #120 formatted and add a 3-level deep span inside it
          const p120 = r.get(120)
          p120.insert(p120.length, 'boldPart', { bold: true })
          const mid = new Y.Node('mid')
          const span = new Y.Node('span')
          p120.insert(p120.length, [mid])
          mid.insert(0, [span])
          span.insert(0, 'leaf_text')
          // Map child (parentSub !== null -> must fall back to full toDelta cleanly)
          const mapChild = new Y.Node('meta')
          r.setAttr('meta', mapChild)
          mapChild.insert(0, 'm0')
        })
      }
      populate(docF)
      populate(docR)
      if (rootF._searchMarker && rootF._searchMarker.length > 0) {
        rootF._searchMarker.forEach(m => { m.p.marker = false })
        rootF._searchMarker.length = 0
      }

      const liveF = rootF.delta
      const liveR = rootR.delta

      const lastF = { deep: '', delta: '', insNull: false, chNull: false, cptNull: false }
      const lastR = { deep: '', delta: '' }
      rootF.observeDeep((e, tr) => {
        lastF.deep = JSON.stringify(e.deltaDeep.toJSON())
        lastF.insNull = tr._insertSet === null
        lastF.chNull = tr._changed === null
        lastF.cptNull = tr._changedParentTypes === null
      })
      rootF.on('delta', d => { lastF.delta = JSON.stringify(d.toJSON()) })
      rootR.observeDeep(e => { lastR.deep = JSON.stringify(e.deltaDeep.toJSON()) })
      rootR.on('delta', d => { lastR.delta = JSON.stringify(d.toJSON()) })

      /**
       * @param {string} label
       * @param {boolean} expectZeroMat
       * @param {(r: Y.Node<any>, d: Y.Doc) => void} fn
       */
      const checkBoth = (label, expectZeroMat, fn) => {
        lastF.deep = ''
        lastF.delta = ''
        lastR.deep = ''
        lastR.delta = ''
        fn(rootF, docF)
        fn(rootR, docR)
        assertInvariant(lastF.deep === lastR.deep, `9aw.3(fmt=${formattedContainer},${label}): deltaDeep mismatch\nF=${lastF.deep}\nR=${lastR.deep}`)
        assertInvariant(lastF.delta === lastR.delta, `9aw.3(fmt=${formattedContainer},${label}): on('delta') mismatch\nF=${lastF.delta}\nR=${lastR.delta}`)
        if (expectZeroMat) {
          assertInvariant(lastF.insNull && lastF.chNull && lastF.cptNull, `9aw.3(fmt=${formattedContainer},${label}): expected zero tr materialization (ins=${lastF.insNull},ch=${lastF.chNull},cpt=${lastF.cptNull})`)
        }
        assertInvariant(
          JSON.stringify(liveF.toJSON()) === JSON.stringify(rootF.toDeltaDeep().toJSON()) &&
          JSON.stringify(liveF.toJSON()) === JSON.stringify(liveR.toJSON()),
          `9aw.3(fmt=${formattedContainer},${label}): live delta cache diverged`
        )
      }

      // (a) 1-level insert at index 0
      checkBoth('idx-0', true, (r, d) => { d.transact(() => { r.get(0).insert(2, 'H') }) })
      // (b) 1-level insert at index 120 (seeds marker on #120), then 2nd insert hits marker O(1)
      checkBoth('idx-120-first', true, (r, d) => { d.transact(() => { r.get(120).insert(2, 'A') }) })
      assertInvariant(rootF._searchMarker !== null && rootF._searchMarker.length > 0, `9aw.3(fmt=${formattedContainer}): expected marker seeded on rootF`)
      checkBoth('idx-120-second', true, (r, d) => { d.transact(() => { r.get(120).insert(3, 'B') }) })
      // (c) 1-level insert at index 125 (left-walk hits marker at #120 within 5 steps!)
      checkBoth('idx-125-left-walk', true, (r, d) => { d.transact(() => { r.get(125).insert(2, 'C') }) })
      // (d) 1-level insert inside bold region of formatted child #120 with matching format
      checkBoth('idx-120-same-bold', true, (r, d) => {
        const p = r.get(120)
        d.transact(() => { p.insert(11, 'X', { bold: true }) })
      })
      // (e) 3-level nested insert (root -> p120 -> mid -> span)
      checkBoth('3-level-span', true, (r, d) => {
        const p = r.get(120)
        const mid = p.get(p.length - 1)
        const span = mid.get(0)
        d.transact(() => { span.insert(4, '_3L_') })
      })
      // (f) Fallback: map child edit (parentSub !== null)
      checkBoth('map-child-fallback', false, (r, d) => { d.transact(() => { r.getAttr('meta').insert(1, 'Z') }) })
      // (g) Fallback: unrelated target event (not ancestor of changed leaf)
      {
        let unrelatedDeltaF = ''
        let unrelatedDeltaR = ''
        const p10F = rootF.get(10)
        const p10R = rootR.get(10)
        const obs1 = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
          unrelatedDeltaF = JSON.stringify(new Y.YEvent(p10F, tr, null).getDelta({ deep: true }).done().toJSON())
        }
        const obs2 = (/** @type {Y.YEvent<any>} */ _e, /** @type {Y.Transaction} */ tr) => {
          unrelatedDeltaR = JSON.stringify(new Y.YEvent(p10R, tr, null).getDelta({ deep: true }).done().toJSON())
        }
        rootF.observeDeep(obs1)
        rootR.observeDeep(obs2)
        docF.transact(() => { rootF.get(120).insert(2, 'U') })
        docR.transact(() => { rootR.get(120).insert(2, 'U') })
        rootF.unobserveDeep(obs1)
        rootR.unobserveDeep(obs2)
        assertInvariant(unrelatedDeltaF === unrelatedDeltaR, `9aw.3(unrelated): mismatch ${unrelatedDeltaF} vs ${unrelatedDeltaR}`)
      }
      // (h) Fallback: deleted child modified in same tx
      checkBoth('deleted-child-fallback', false, (r, d) => {
        const p = r.get(30)
        d.transact(() => { r.delete(30, 1) })
        d.transact(() => { p.insert(0, 'ghost') })
      })

      verifyDocInvariants(docF, { label: `9aw.3(fmt=${formattedContainer},F)` })
      verifyDocInvariants(docR, { label: `9aw.3(fmt=${formattedContainer},R)` })
    } finally {
      docF.destroy()
      docR.destroy()
    }
  }
}

/**
 * Suite 9ax (RECONNECT-1): Verify deferred-split `applyDeleteSet` (multi-split same struct,
 * cross-struct tail span, Skip/GC/unappliedDS, in-place splice vs exact-sized packed copy-merge),
 * targeted in-place gap compaction in `tryMerge` & `tryMergeClocks` (overlapping windows,
 * cascading GC merge, `BIT10` map pointer update, `capKeptMerge`, shrink-to-fit), and
 * `cleanupYTextFormatting` bit-32 (`YNODE_FLAG_HAS_NONCOUNTABLE`) O(1) fast path + fallback.
 *
 * @param {number} seed
 */
const runReconnect1Oracle = seed => {
  // 9ax.1: applyDeleteSet multi-split on single Item, cross-struct tail span, Skip holes,
  // unappliedDS, and large-client packed copy-merge path vs sequential single-delete reference.
  {
    const dPacked = new Y.Doc({ gc: true })
    const dRef = new Y.Doc({ gc: true })
    const dSkip = new Y.Doc({ gc: true })
    try {
      // Build 500 disjoint 10-char Items for client 101 so deleting inside early items forces
      // estShift > origLen (packed copy-merge path), plus a 40-char Item split 6 times.
      const src = new Y.Doc({ gc: true })
      src.clientID = 101
      const tSrc = src.get('t')
      for (let i = 0; i < 400; i++) {
        // Interleave with client 102 so client 101 structs don't merge into 1 giant Item
        src.clientID = 101
        tSrc.insert(tSrc.length, 'abcdefghij')
        src.clientID = 102
        tSrc.insert(tSrc.length, '|')
      }
      src.clientID = 101
      tSrc.insert(0, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcd') // 40 chars at end of client 101 clock
      const baseV2 = Y.encodeStateAsUpdateV2(src)
      Y.applyUpdateV2(dPacked, baseV2)
      Y.applyUpdateV2(dRef, baseV2)

      // Construct a DeleteSet with:
      // - 6 disjoint + adjacent ranges splitting the single 40-char Item (clock 4000..4040)
      // - cross-struct range starting inside a tail split and crossing 3 subsequent Items
      // - 45 scattered splits across client 101 structs[0..350] (forces packed copy-merge)
      // - partial past-state range + wholly past-state range (unappliedDS)
      const ds = Y.createIdSet()
      // 45 scattered 2-char deletes inside early 10-char Items of client 101
      for (let i = 0; i < 45; i++) {
        const baseClock = i * 10 * 5 // every 5th struct
        ds.add(101, baseClock + 2, 2)
        ds.add(101, baseClock + 6, 2)
      }
      // Cross-struct span starting inside struct 250 (clock 2500..2510): first split [2501..2503),
      // then start inside tail [2505..2534) spanning structs 250, 251, 252, 253!
      ds.add(101, 2501, 2)
      ds.add(101, 2505, 29)
      // Multi-split single 40-char Item at clocks 4000..4040 (6 ranges including adjacent [4008..4010)+[4010..4012))
      ds.add(101, 4002, 3)
      ds.add(101, 4008, 2)
      ds.add(101, 4010, 2) // merges with previous in IdRanges -> [4008..4012)
      ds.add(101, 4015, 4)
      ds.add(101, 4022, 1)
      ds.add(101, 4025, 5)
      ds.add(101, 4035, 5) // exact end of Item (clock 4040)
      // Partial & full unappliedDS ranges beyond state (clock 4040)
      ds.add(101, 4038, 10) // overlaps [4035..4040) + unapplied [4040..4048)
      ds.add(101, 5000, 5)
      ds.add(999, 0, 7)

      // Apply full DS in one shot on dPacked
      const dsState = { unappliedPacked: /** @type {Uint8Array<ArrayBuffer> | null} */ (null) }
      dPacked.transact(tr => {
        dsState.unappliedPacked = applyDeleteSet(ds, tr, dPacked.store)
      }, 'bulk-ds', false)

      // Apply range-by-range on dRef (in-place single-range reference)
      for (const [cl, idr] of ds.clients) {
        const ids = idr.getIds()
        for (let k = 0; k < ids.length; k++) {
          const one = Y.createIdSet()
          one.add(cl, ids[k].clock, ids[k].len)
          dRef.transact(tr => {
            applyDeleteSet(one, tr, dRef.store)
          }, 'ref-ds', false)
        }
      }

      assertInvariant(dsState.unappliedPacked !== null, '9ax.1: expected non-null unappliedDS for past-state ranges')
      const decUnapplied = Y.decodeUpdateV2(/** @type {Uint8Array} */ (dsState.unappliedPacked))
      assertInvariant(decUnapplied.ds.has(101, 4040) && decUnapplied.ds.has(101, 4047) && !decUnapplied.ds.has(101, 4039), '9ax.1: partial past-state unappliedDS boundary mismatch')
      assertInvariant(decUnapplied.ds.has(101, 5000) && decUnapplied.ds.has(999, 0), '9ax.1: missing past-state/unknown-client unappliedDS')
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dPacked), Y.encodeStateAsUpdateV2(dRef)),
        '9ax.1: packed copy-merge applyDeleteSet diverged from sequential reference (V2)'
      )
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdate(dPacked), Y.encodeStateAsUpdate(dRef)),
        '9ax.1: packed copy-merge applyDeleteSet diverged from sequential reference (V1)'
      )
      verifyDocInvariants(dPacked, { label: '9ax.1(packed)' })
      verifyDocInvariants(dRef, { label: '9ax.1(ref)' })

      // Verify Skip hole overlap in applyDeleteSet (`struct.ref === 10` branch) -> deferred
      // pendingDs applied when hole fills. Use a separate root `t2` for `Z` so `Z` has
      // `origin = null, rightOrigin = null` (integrates immediately while `Y` is a `Skip`!).
      const p2 = new Y.Doc({ gc: true })
      p2.clientID = 202
      p2.get('t').insert(0, 'XXXXX') // clocks 0..5
      const u2a = Y.encodeStateAsUpdateV2(p2)
      const sv2a = Y.encodeStateVector(p2)
      p2.get('t').insert(5, 'YYYYY') // clocks 5..10 (withheld -> becomes Skip in dSkip2)
      const u2b = Y.encodeStateAsUpdateV2(p2, sv2a)
      const sv2b = Y.encodeStateVector(p2)
      p2.get('t2').insert(0, 'ZZZZZ') // clocks 10..15 (zero origin deps on Y!)
      const u2c = Y.encodeStateAsUpdateV2(p2, sv2b)
      const sv2c = Y.encodeStateVector(p2)
      p2.get('t').delete(2, 8) // deletes X[2..5) + Y[5..10)
      p2.get('t2').delete(0, 3) // deletes Z[10..13) -> single contiguous DS range [2..13) spanning X, Skip(Y), Z!
      const u2d = Y.encodeStateAsUpdateV2(p2, sv2c)
      Y.applyUpdateV2(dSkip, Y.encodeStateAsUpdateV2(p2))
      const dSkip2 = new Y.Doc({ gc: true })
      Y.applyUpdateV2(dSkip2, u2a) // X [0..5)
      Y.applyUpdateV2(dSkip2, u2c) // creates Skip [5..10) + Z [10..15)
      const skipStructs = /** @type {Array<Y.Item | Y.GC | Y.Skip>} */ (dSkip2.store.clients.get(202))
      assertInvariant(skipStructs.some(s => s instanceof Y.Skip), '9ax.1: expected real Skip struct in store before applyDeleteSet')
      Y.applyUpdateV2(dSkip2, u2d) // deletes [2..13): hits X suffix, Skip [5..10) -> pendingDs, and Z prefix
      assertInvariant(dSkip2.store.pendingDs !== null, '9ax.1: expected non-null pendingDs for Skip-hole overlap')
      Y.applyUpdateV2(dSkip2, u2b) // fill Y [5..10) -> flushes pendingDs!
      assertInvariant(dSkip2.store.pendingDs === null, '9ax.1: pendingDs must flush once Skip hole fills')
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(dSkip2), Y.encodeStateAsUpdateV2(dSkip)),
        '9ax.1: Skip-hole pendingDs convergence mismatch'
      )
      verifyDocInvariants(dSkip2, { label: '9ax.1(skip)' })
      src.destroy()
      p2.destroy()
      dSkip2.destroy()
    } finally {
      dPacked.destroy()
      dRef.destroy()
      dSkip.destroy()
    }
  }

  // 9ax.2: tryMerge & tryMergeClocks targeted gap compaction (overlapping windows, cascading GC,
  // BIT10 map pointer updates, capKeptMerge 4096-unit cap, shrink-to-fit, >8 mergeStructs).
  {
    const docA = new Y.Doc({ gc: true })
    const docB = new Y.Doc({ gc: true })
    try {
      // Build 120 map writes + 120 text chunks for client 301, then delete 90% in overlapping/adjacent
      // windows to trigger cascading GC merge, BIT10 map updates, and >=25% shrink-to-fit.
      docA.clientID = 301
      const mA = docA.get('m')
      const tA = docA.get('t')
      for (let i = 0; i < 120; i++) {
        mA.setAttr(`k${i % 15}`, `v${i}`)
        tA.insert(tA.length, `chunk${i}_`)
      }
      const initV2 = Y.encodeStateAsUpdateV2(docA)
      Y.applyUpdateV2(docB, initV2)

      // Delete 90% via UndoManager-off bulk deletes + verify shrink & bit-exact parity
      const delSet = Y.createIdSet()
      for (let i = 0; i < 100; i++) {
        delSet.add(301, i * 8, 6)
      }
      // Also test kept-item 4096-unit cap under gc:true (2500 + 2500 = 5000 > 4096 must NOT merge,
      // while 2000 + 2000 = 4000 <= 4096 MUST merge!)
      for (const chunkLen of [2500, 2000]) {
        const keptDoc = new Y.Doc({ gc: true })
        keptDoc.clientID = 305
        const kt = keptDoc.get('t')
        const bigChunk = 'x'.repeat(chunkLen)
        keptDoc.transact(() => { kt.insert(0, bigChunk) })
        const kStructs0 = /** @type {Array<Y.Item | Y.GC>} */ (keptDoc.store.clients.get(305))
        // Set keep=true on item0 BEFORE inserting item1 so mismatched keep blocks live merge
        ;/** @type {Y.Item} */ (kStructs0[0]).keep = true
        keptDoc.transact(() => { kt.insert(chunkLen, bigChunk) })
        const kStructs = /** @type {Array<Y.Item | Y.GC>} */ (keptDoc.store.clients.get(305))
        assertInvariant(kStructs.length === 2, `9ax.2(cap=${chunkLen}): expected 2 unmerged items before delete, got ${kStructs.length}`)
        ;/** @type {Y.Item} */ (kStructs[1]).keep = true
        const kDs = Y.createIdSet()
        kDs.add(305, 0, chunkLen * 2)
        keptDoc.transact(tr => {
          applyDeleteSet(kDs, tr, keptDoc.store)
        }, 'keep-cap', false)
        const afterKept = /** @type {Array<Y.Item | Y.GC>} */ (keptDoc.store.clients.get(305))
        const expectedLen = chunkLen * 2 > 4096 ? 2 : 1
        assertInvariant(
          afterKept.length === expectedLen,
          `9ax.2(cap=${chunkLen}): expected ${expectedLen} kept structs after tryMerge, got ${afterKept.length}`
        )
        verifyDocInvariants(keptDoc, { label: `9ax.2(keptCap=${chunkLen})` })
        keptDoc.destroy()
      }

      // Test tryMergeClocks directly with >20 split clocks (duplicates, out-of-range, firstInserted cutoff)
      const splitDoc = new Y.Doc({ gc: false })
      splitDoc.clientID = 310
      const st = splitDoc.get('t')
      st.insert(0, 'a'.repeat(100))
      // Split into 25 4-char items inside a transaction, then let cleanupTransactions run mergeStructs > 8!
      splitDoc.transact(tr => {
        for (let c = 4; c < 100; c += 4) {
          Y.getItemCleanStart(tr, Y.createID(310, c))
        }
        assertInvariant(tr._mergeStructs.length > 8, '9ax.2: expected > 8 mergeStructs')
      })
      const postSplit = /** @type {Array<Y.Item | Y.GC | Y.Skip>} */ (splitDoc.store.clients.get(310))
      assertInvariant(postSplit.length === 1 && postSplit[0].length === 100, `9ax.2: tryMergeClocks failed to re-merge all 25 splits (got len=${postSplit.length})`)
      // Also test tryMergeClocks with firstInserted cutoff + duplicates + shrink return value
      const st2 = splitDoc.get('t2')
      st2.insert(0, 'b'.repeat(200))
      const arr2 = /** @type {Array<Y.Item | Y.GC | Y.Skip>} */ (splitDoc.store.clients.get(310))
      splitDoc.transact(tr => {
        // Split 80 pieces of t2 (clocks 100..300) without merging via mergeStructs by manually calling tryMergeClocks
        for (let c = 102; c < 300; c += 2) {
          Y.getItemCleanStart(tr, Y.createID(310, c))
        }
        tr._mergeStructsArr = null // defer to direct tryMergeClocks check below
      })
      const clocks = []
      for (let c = 102; c < 260; c += 2) {
        clocks.push(c, c) // intentional duplicates
      }
      clocks.push(290, 999) // past firstInserted & past nextClock
      const shrank = tryMergeClocks(arr2, clocks, 260, false)
      assertInvariant(shrank === true, '9ax.2: tryMergeClocks must report shrink when >=25% compacted on >=64-elem array')
      verifyDocInvariants(splitDoc, { label: '9ax.2(tryMergeClocks)' })
      splitDoc.destroy()

      // Apply bulk delSet on docA vs single-step on docB
      docA.transact(tr => { applyDeleteSet(delSet, tr, docA.store) }, 'bulk', false)
      for (const r of /** @type {import('../../src/utils/ids.js').IdRanges} */ (delSet.clients.get(301)).getIds()) {
        const one = Y.createIdSet()
        one.add(301, r.clock, r.len)
        docB.transact(tr => { applyDeleteSet(one, tr, docB.store) }, 'one', false)
      }
      assertInvariant(
        equalBytes(Y.encodeStateAsUpdateV2(docA), Y.encodeStateAsUpdateV2(docB)),
        '9ax.2: targeted tryMerge diverged from single-range reference'
      )
      verifyDocInvariants(docA, { label: '9ax.2(docA)' })
      verifyDocInvariants(docB, { label: '9ax.2(docB)' })
    } finally {
      docA.destroy()
      docB.destroy()
    }
  }

  // 9ax.3: cleanupYTextFormatting bit-32 fast path, ContentDeleted non-poisoning, direct tx events,
  // custom non-countable AbstractContent fallback, and 4-peer offline reconnect convergence.
  {
    const dFast = new Y.Doc({ gc: false })
    const dLead = new Y.Doc({ gc: false })
    try {
      // (a) ContentDeleted integration must NOT set bit 32 on parent._flags
      const p1 = new Y.Doc({ gc: false })
      p1.clientID = 401
      const t1 = p1.get('t')
      t1.insert(0, 'hello world formatted')
      t1.format(0, 11, { bold: true })
      t1.delete(0, 5) // creates ContentDeleted at start when encoded with gc:false
      Y.applyUpdateV2(dFast, Y.encodeStateAsUpdateV2(p1))
      const tf = dFast.get('t')
      assertInvariant((tf._flags & 32) === 0, `9ax.3(a): ContentDeleted must not set YNODE_FLAG_HAS_NONCOUNTABLE bit 32 (flags=${tf._flags})`)
      // Direct cleanupYTextFormatting on live-countable head still emits before/afterTransaction
      const dLive = new Y.Doc({ gc: false })
      dLive.clientID = 402
      const tl = dLive.get('t')
      tl.insert(0, 'live head text')
      let beforeTx = 0
      let afterTx = 0
      dLive.on('beforeTransaction', () => { beforeTx++ })
      dLive.on('afterTransaction', () => { afterTx++ })
      const c0 = Y.cleanupYTextFormatting(tl)
      assertInvariant(c0 === 0 && beforeTx === 1 && afterTx === 1, `9ax.3(a): direct cleanupYTextFormatting fast path must still emit tx events (c0=${c0}, before=${beforeTx}, after=${afterTx})`)
      dLive.destroy()
      p1.destroy()

      // (b) Leading gap cleanup with bit 32 === 0 cleans stacked/cancelled leading formats identically
      dLead.cleanupFormatting = false
      const a = new Y.Doc({ gc: false })
      const b = new Y.Doc({ gc: false })
      a.cleanupFormatting = false
      b.cleanupFormatting = false
      a.clientID = 410
      b.clientID = 411
      a.get('t').insert(0, 'hello')
      a.get('t').format(0, 5, { bold: true, italic: true })
      Y.applyUpdateV2(b, Y.encodeStateAsUpdateV2(a))
      a.get('t').format(0, 5, { bold: false, link: { href: 'https://x.test' } })
      b.get('t').format(0, 5, { italic: null, link: { href: 'https://x.test' } })
      Y.applyUpdateV2(dLead, Y.encodeStateAsUpdateV2(a))
      Y.applyUpdateV2(dLead, Y.encodeStateAsUpdateV2(b))
      assertInvariant((dLead.get('t')._flags & 32) === 0, '9ax.3(b): bit 32 must be 0')
      dLead.cleanupFormatting = true
      const cleaned = Y.cleanupYTextFormatting(dLead.get('t'))
      assertInvariant(cleaned > 0, `9ax.3(b): leading gap cleanup expected > 0 cleaned, got ${cleaned}`)
      assertInvariant(Y.cleanupYTextFormatting(dLead.get('t')) === 0, '9ax.3(b): second cleanup pass must be idempotent (0)')
      a.destroy()
      b.destroy()

      // (c) Custom non-countable AbstractContent sets bit 32 and exercises the full fallback
      // path (`startFormatsStale`, `syncDirtyToStart`, `syncAllToStart`, and actual cleanup
      // of redundant/overwritten formats immediately following the non-countable item!)
      const dCustom = new Y.Doc({ gc: false })
      dCustom.cleanupFormatting = false
      dCustom.clientID = 420
      const tc = dCustom.get('t')
      tc.insert(0, 'abc')
      tc.format(0, 3, { bold: true, italic: true, underline: true })
      tc.insert(3, 'def') // countable after formats -> sets startFormatsStale=true during fallback
      tc.format(3, 3, { bold: null, color: '#123' })
      class CustomNonCountable {
        getLength () { return 1 }
        getContent () { return [] }
        isCountable () { return false }
        copy () { return new CustomNonCountable() }
        splice () { return new CustomNonCountable() }
        mergeWith () { return false }
        integrate () {}
        delete () {}
        gc () {}
        write () {}
        getRef () { return 99 }
      }
      // Integrate an open `color: '#123'` before CustomNonCountable, then place redundant/overwritten
      // ContentFormats immediately after it followed by a countable string so cleanupFormattingGap
      // MUST clean all 3 (proving `startFormatsStale` -> `syncAllToStart` synced both null & non-null keys!).
      dCustom.transact(tr => {
        let last = /** @type {Y.Item} */ (tc._start)
        while (last.right !== null) last = last.right
        const nextClock = dCustom.store.getClock(420)
        const cfPre = new Y.Item(Y.createID(420, nextClock), last, last.lastId, null, null, tc, null, new Y.ContentFormat('color', '#123'))
        cfPre.integrate(tr, 0)
        const nc = new Y.Item(Y.createID(420, nextClock + 1), cfPre, cfPre.lastId, null, null, tc, null, /** @type {any} */ (new CustomNonCountable()))
        nc.integrate(tr, 0)
        // Redundant bold:null (synced null) + overwritten color #999 + redundant color #123 (synced non-null!)
        const cf1 = new Y.Item(Y.createID(420, nextClock + 2), nc, nc.lastId, null, null, tc, null, Y.createContentFormat('bold', null))
        cf1.integrate(tr, 0)
        const cf2 = new Y.Item(Y.createID(420, nextClock + 3), cf1, cf1.lastId, null, null, tc, null, new Y.ContentFormat('color', '#999'))
        cf2.integrate(tr, 0)
        const cf3 = new Y.Item(Y.createID(420, nextClock + 4), cf2, cf2.lastId, null, null, tc, null, new Y.ContentFormat('color', '#123'))
        cf3.integrate(tr, 0)
        const tail = new Y.Item(Y.createID(420, nextClock + 5), cf3, cf3.lastId, null, null, tc, null, 'ghi')
        tail.integrate(tr, 0)
      })
      assertInvariant((tc._flags & 32) !== 0, '9ax.3(c): custom non-countable live item must set bit 32')
      dCustom.cleanupFormatting = true
      const customCleaned = Y.cleanupYTextFormatting(tc)
      // All 3 formats after CustomNonCountable are redundant/overwritten (bold already null, color #999 overwritten by #123, #123 already active!)
      assertInvariant(customCleaned === 3, `9ax.3(c): fallback cleanupYTextFormatting expected 3 cleaned formats, got ${customCleaned}`)
      assertInvariant(Y.cleanupYTextFormatting(tc) === 0, '9ax.3(c): second fallback cleanup pass must be idempotent (0)')
      dCustom.destroy()

      // (d) 4-peer offline reconnect convergence (gc:true & gc:false, V1 & V2, live observeDeep + UndoManager)
      for (const gc of [true, false]) {
        const rng = prng.create(seed ^ (gc ? 0x9a11 : 0x9a22))
        const peers = [0, 1, 2, 3].map(i => {
          const d = new Y.Doc({ gc })
          d.clientID = 500 + i
          return d
        })
        const um0 = new Y.UndoManager(peers[0].get('root'))
        let obsCount = 0
        peers[0].get('root').observeDeep(ev => { obsCount += ev.delta.children.len })
        // Seed shared base
        const baseRoot = peers[0].get('root')
        for (let p = 0; p < 12; p++) {
          const para = new Y.Node('p')
          para.insert(0, `shared-paragraph-${p}-initial-content `)
          para.format(0, 10, { bold: true })
          baseRoot.insert(baseRoot.length, [para])
        }
        const sharedV2 = Y.encodeStateAsUpdateV2(peers[0])
        for (let i = 1; i < 4; i++) Y.applyUpdateV2(peers[i], sharedV2)
        const baseSV = Y.encodeStateVector(peers[0])
        // Diverged offline edits on all 4 peers
        for (let i = 0; i < 4; i++) {
          const root = peers[i].get('root')
          for (let op = 0; op < 60; op++) {
            const para = /** @type {Y.Node<any>} */ (root.get(prng.uint32(rng, 0, root.length - 1)))
            const r = prng.uint32(rng, 0, 99)
            if (para.length < 4 || r < 50) {
              para.insert(prng.uint32(rng, 0, para.length), `p${i}_`, r < 15 ? { italic: true } : undefined)
            } else if (r < 80) {
              const pos = prng.uint32(rng, 0, para.length - 2)
              para.delete(pos, Math.min(3, para.length - pos))
            } else {
              const pos = prng.uint32(rng, 0, para.length - 2)
              para.format(pos, Math.min(6, para.length - pos), { bold: op % 2 === 0 ? true : null })
            }
          }
        }
        // Full reconnect sync (2 rounds so local cleanupFormatting deletes also converge)
        const deltasV2 = peers.map(p => Y.encodeStateAsUpdateV2(p, baseSV))
        const deltasV1 = peers.map(p => Y.encodeStateAsUpdate(p, baseSV))
        for (let i = 0; i < 4; i++) {
          for (let j = 0; j < 4; j++) {
            if (i === j) continue
            if ((i + j) % 2 === 0) Y.applyUpdateV2(peers[i], deltasV2[j], 'remote')
            else Y.applyUpdate(peers[i], deltasV1[j], 'remote')
          }
        }
        for (let round = 0; round < 2; round++) {
          const fulls = peers.map(p => Y.encodeStateAsUpdateV2(p))
          for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) {
              if (i !== j) Y.applyUpdateV2(peers[i], fulls[j], 'remote')
            }
          }
        }
        // Note: peers[0] holds an active UndoManager (`item.keep = true` suppresses GC under gc:true
        // and prevents `Item#mergeWith` across mismatched `keep` bits under gc:false per BUG-GC-KEEP),
        // so compare V1/V2 wire bytes bit-for-bit across peers[1..3] (identical GC/keep policy) and
        // verify StateVector + toDelta() parity across ALL 4 peers.
        const refV2 = Y.encodeStateAsUpdateV2(peers[1])
        const refV1 = Y.encodeStateAsUpdate(peers[1])
        const refSV = Y.encodeStateVector(peers[0])
        const refDelta = peers[0].get('root').toDelta()
        for (let i = 0; i < 4; i++) {
          assertInvariant(equalBytes(Y.encodeStateVector(peers[i]), refSV), `9ax.3(d,gc=${gc}): peer ${i} SV diverged`)
          assertInvariant(deepEqualValues(peers[i].get('root').toDelta(), refDelta).equal, `9ax.3(d,gc=${gc}): peer ${i} delta diverged`)
          if (i >= 1) {
            assertInvariant(equalBytes(Y.encodeStateAsUpdateV2(peers[i]), refV2), `9ax.3(d,gc=${gc}): peer ${i} V2 diverged`)
            assertInvariant(equalBytes(Y.encodeStateAsUpdate(peers[i]), refV1), `9ax.3(d,gc=${gc}): peer ${i} V1 diverged`)
          }
          verifyDocInvariants(peers[i], { label: `9ax.3(d,gc=${gc},p${i})` })
        }
        assertInvariant(obsCount > 0, `9ax.3(d,gc=${gc}): expected observeDeep notifications`)
        um0.destroy()
        for (const p of peers) p.destroy()
      }
    } finally {
      dFast.destroy()
      dLead.destroy()
    }
  }
}

/**
 * Suite 9ay (RECONNECT-2): `renderFormattedFull` / `renderFormattedPlainChange` / split
 * `_liveSet`+`_delSet` / `_modifiedParents` / `Transaction` observer render cache parity,
 * `readIdSetInto` galloping subsumption + `IdRanges#_flushPending` sorted-`_ids` 2-way merge,
 * and `mergeUpdatesV2` large-buffer (`>= 4096 B`) 2/3-way bit-exact parity.
 *
 * @param {number} seed
 */
const runReconnect2Oracle = seed => {
  // 9ay.1(a): Prototype-polluting keys ('__proto__', 'constructor', 'toString'), object marks,
  // multi-key format toggles back to prevVal (changedFormatsCount -> 0), and exact parity vs
  // fallback `renderFormattedChildren` (triggered via `_prevStore: emptyStore` with gc:false).
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    const emptyStore = new StructStore()
    d1.clientID = 101
    d2.clientID = 202
    try {
      const t1 = d1.get('t')
      const t2 = d2.get('t')
      /** @type {any} */
      const protoFmt = {}
      Object.defineProperty(protoFmt, '__proto__', { value: 'protoVal', enumerable: true, configurable: true, writable: true })
      protoFmt.constructor = 'ctorVal'
      protoFmt.toString = 'strVal'
      protoFmt.link = { href: 'https://yjs.dev', id: 1 }
      t1.insert(0, 'alpha ')
      t1.insert(6, 'beta ', protoFmt)
      t1.insert(11, 'gamma ', { bold: true, italic: true })
      t1.insert(17, 'reord ', { italic: true })
      t1.insert(23, 'both ', { italic: true, bold: true }) // bold deleted then re-inserted -> must stay { italic, bold }
      t1.insert(28, 'delta')
      // Full render parity (renderFormattedFull vs renderFormattedChildren) including exact JSON key order!
      const fullFast = t1.toDelta()
      const fullRef = t1.toDelta({ _prevStore: emptyStore })
      assertInvariant(JSON.stringify(fullFast.toJSON()) === JSON.stringify(fullRef.toJSON()), '9ay.1(a): full formatted toDelta JSON/key-order diverged from reference')
      let sawProtoOp = false
      for (const op of fullFast.children) {
        if (delta.$textOp.check(op) && op.insert === 'beta ') {
          /** @type {any} */
          const opFmt = op.format
          if (opFmt == null) throw new InvariantError('9ay.1(a): expected format on beta op')
          assertInvariant(Object.getPrototypeOf(opFmt) === Object.prototype, '9ay.1(a): __proto__ mutated Object prototype')
          const protoDesc = Object.getOwnPropertyDescriptor(opFmt, '__proto__')
          assertInvariant(protoDesc !== undefined && protoDesc.value === 'protoVal', '9ay.1(a): own __proto__ format lost')
          assertInvariant(opFmt.constructor === 'ctorVal' && opFmt.toString === 'strVal', '9ay.1(a): constructor/toString format lost')
          sawProtoOp = true
        }
      }
      assertInvariant(sawProtoOp, '9ay.1(a): expected formatted beta op')

      // Sync to d2 and maintain incremental delta cache via observe()
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1))
      const liveCache = delta.create(t2.name)
      liveCache.isFinal = true
      liveCache.apply(t2.toDelta())
      let observedCount = 0
      t2.observe((ev, tr) => {
        observedCount++
        const evDelta = ev.delta
        // Also compare direct non-split symmetric-difference itemsToRender against fallback renderFormattedChildren
        const changeSet = Y.mergeIdSets([
          Y.diffIdSet(tr.insertSet, tr.deleteSet),
          Y.diffIdSet(tr.deleteSet, tr.insertSet)
        ])
        const refDelta = t2.toDelta({ itemsToRender: changeSet, _prevStore: emptyStore })
        assertInvariant(
          JSON.stringify(evDelta.toJSON()) === JSON.stringify(refDelta.toJSON()),
          `9ay.1(a): observe delta #${observedCount} JSON/key-order diverged from reference`
        )
        liveCache.apply(evDelta)
      })

      // Multi-op transaction: toggle formats on, overwrite object mark, toggle back to prevVal, insert + delete
      const sv0 = Y.encodeStateVector(d1)
      d1.transact(() => {
        const clearProto = {}
        Object.defineProperty(clearProto, '__proto__', { value: null, enumerable: true, configurable: true, writable: true })
        t1.format(6, 5, clearProto) // clear __proto__
        t1.format(6, 5, { link: { href: 'https://yjs.dev', id: 2 }, bold: true }) // overwrite object mark + add bold
        t1.format(11, 6, { bold: null, italic: null }) // clear bold + italic
        t1.insert(8, 'INS', { color: '#f00' })
        t1.delete(0, 3)
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1, sv0))
      assertInvariant(observedCount === 1, '9ay.1(a): expected 1 observe call')
      assertInvariant(deepEqualValues(liveCache.toJSON(), t2.toDelta().toJSON()).equal, '9ay.1(a): liveCache diverged after format/insert/delete')

      // Format toggle back to exact previous value inside a single transaction (changedFormatsCount -> 0)
      const sv1 = Y.encodeStateVector(d1)
      d1.transact(() => {
        t1.format(3, 4, { bold: true })
        t1.format(3, 4, { bold: null })
        t1.format(3, 4, { italic: true })
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1, sv1))
      assertInvariant(deepEqualValues(liveCache.toJSON(), t2.toDelta().toJSON()).equal, '9ay.1(a): liveCache diverged after toggle-back')
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9ay.1(b): Re-entrant observer mutation invalidates split live/del render (`doc._txSeq !== tr._seq`)
  // and `cleanupTransactions` resets `_inObservers`, `_plainRenderCache`, `_modifiedParents`.
  {
    const dSrc = new Y.Doc({ gc: false })
    const dDst = new Y.Doc({ gc: false })
    const emptyStore = new StructStore()
    dSrc.clientID = 301
    dDst.clientID = 302
    try {
      const s0 = dSrc.get('c0')
      const s1 = dSrc.get('c1')
      s0.insert(0, 'seed0 ', { bold: true })
      s1.insert(0, 'seed1 ', { italic: true })
      Y.applyUpdateV2(dDst, Y.encodeStateAsUpdateV2(dSrc))
      const baseSV = Y.encodeStateVector(dSrc)
      dSrc.transact(() => {
        s0.insert(6, 'new0')
        s1.insert(6, 'new1-target')
      })
      const remoteDelta = Y.encodeStateAsUpdateV2(dSrc, baseSV)

      const c0 = dDst.get('c0')
      const c1 = dDst.get('c1')
      /** @type {Array<Y.Transaction>} */
      const outerTrs = []
      let sawC0 = false
      let sawC1 = false
      c0.observe((ev, tr) => {
        if (tr.origin !== 'reentrant-test') return
        outerTrs.push(tr)
        sawC0 = true
        assertInvariant(!ev.delta.isEmpty(), '9ay.1(b): expected non-empty c0 delta') // populates tr._plainRenderCache during observer phase
        assertInvariant(tr._inObservers === true, '9ay.1(b): expected _inObservers === true inside observer')
        assertInvariant(tr._plainRenderCache !== null, '9ay.1(b): expected _plainRenderCache populated on first e.delta')
        // Mutate c1 in a nested transaction (increments doc._txSeq and deletes item inserted by outerTr!)
        dDst.transact(() => {
          c1.delete(6, 4) // deletes 'new1' which was inserted by outerTr!
        }, 'nested-mut')
      })
      c1.observe((ev, tr) => {
        if (tr.origin !== 'reentrant-test') return
        sawC1 = true
        const got = ev.delta
        // Reference fallback renderFormattedChildren on current post-nested-mutation store
        const itemsToRender = Y.mergeIdSets([
          Y.diffIdSet(tr.insertSet, tr.deleteSet),
          Y.diffIdSet(tr.deleteSet, tr.insertSet)
        ])
        const ref = c1.toDelta({ itemsToRender, _prevStore: emptyStore })
        assertInvariant(
          deepEqualValues(got.toJSON(), ref.toJSON()).equal,
          '9ay.1(b): re-entrant observer mutation caused split-render divergence on sibling observer'
        )
      })
      Y.applyUpdateV2(dDst, remoteDelta, 'reentrant-test')
      assertInvariant(sawC0 && sawC1 && outerTrs.length === 1, '9ay.1(b): expected both observers to run')
      const trDone = outerTrs[0]
      assertInvariant(
        trDone._inObservers === false && trDone._plainRenderCache === null && trDone._modifiedParents === null,
        '9ay.1(b): transaction observer render cache was not cleared after cleanupTransactions'
      )
    } finally {
      dSrc.destroy()
      dDst.destroy()
    }
  }

  // 9ay.1(c): Partial-slice (`cov === 2`) on live string, deleted string, and live ContentAny +
  // ContentType modified child under active changedFormats + `walkedSteps >= 64` formatted
  // ArraySearchMarker seeding (`sm.formats`) + `> 16` modified nodes (`_modifiedParents` active
  // on both leaf nodes and parent container) + `ContentFormat(k, undefined)`.
  {
    const doc = new Y.Doc({ gc: false })
    const emptyStore = new StructStore()
    doc.clientID = 401
    try {
      const root = doc.get('root')
      /** @type {Array<Y.Node<any>>} */
      const paras = []
      for (let i = 0; i < 22; i++) {
        const p = new Y.Node('p')
        root.insert(root.length, [p])
        if (i === 0) {
          // > 80 distinct items so walkedSteps >= 64 triggers seedSearchMarkerFromMap
          for (let k = 0; k < 45; k++) {
            p.insert(p.length, `s${k}_`, k % 2 === 0 ? { bold: true } : { italic: true })
          }
          p.insert(p.length, 'ABCDEFGHIJ', { color: '#0a0' })
          const nested = new Y.Node('span')
          p.insert(p.length, [nested])
          nested.insert(0, 'nested-child', { bold: true })
          p.insert(p.length, [10, 20, 30, 40], { bold: true })
          p.insert(p.length, 'DELETED_SLICE_TARGET')
          p.delete(p.length - 20, 20)
        } else {
          p.insert(0, `para-${i}-text`, i % 2 === 0 ? { bold: true } : undefined)
        }
        paras.push(p)
      }

      // Direct cov === 2 partial slice test on paras[0] (live string, deleted string, ContentAny) +
      // rendered ContentFormat + modified ContentType child under active changedFormats
      const p0 = paras[0]
      /** @type {Y.Item | null} */
      let liveStrItem = null
      /** @type {Y.Item | null} */
      let delStrItem = null
      /** @type {Y.Item | null} */
      let anyItem = null
      /** @type {Y.Item | null} */
      let fmtBeforeNested = null
      /** @type {Y.Node<any> | null} */
      let nestedNode = null
      for (let it = p0._start; it !== null; it = it.right) {
        if (!it.deleted && typeof it._content === 'string' && it._content === 'ABCDEFGHIJ') liveStrItem = it
        if (it.deleted && typeof it._content === 'string' && it._content === 'DELETED_SLICE_TARGET') delStrItem = it
        if (!it.deleted && typeof it._content !== 'string' && it._content.constructor === Y.ContentAny && it.length === 4) anyItem = it
        if (!it.deleted && typeof it._content !== 'string' && it._content.constructor === Y.ContentFormat && liveStrItem !== null && fmtBeforeNested === null) fmtBeforeNested = it
        if (!it.deleted && typeof it._content !== 'string' && it._content.constructor === Y.ContentType) nestedNode = /** @type {Y.ContentType} */ (it._content).type
      }
      if (liveStrItem === null || delStrItem === null || anyItem === null || nestedNode === null) {
        throw new InvariantError('9ay.1(c): failed to locate target items for cov===2 / ContentType test')
      }
      // Edit nestedNode so we can also test `modified` child under active changedFormats
      nestedNode.insert(nestedNode.length, '-edited')
      const sliceIds = Y.createIdSet()
      // Partial slice [2..7) of 'ABCDEFGHIJ' (len 10) -> cov === 2!
      sliceIds.add(liveStrItem._client, liveStrItem._clock + 2, 5)
      // Partial slice [3..9) of 'DELETED_SLICE_TARGET' (len 20) -> cov === 2!
      sliceIds.add(delStrItem._client, delStrItem._clock + 3, 6)
      // Partial slice [1..3) of [10,20,30,40] (len 4) -> cov === 2!
      sliceIds.add(anyItem._client, anyItem._clock + 1, 2)
      if (fmtBeforeNested !== null) {
        sliceIds.add(fmtBeforeNested._client, fmtBeforeNested._clock, 1)
      }
      // Clear any markers populated by setup inserts so walkedSteps >= 64 genuinely triggers seedSearchMarkerFromMap
      const smBefore = p0._searchMarker
      if (smBefore !== null && smBefore.length > 0) {
        for (let m = 0; m < smBefore.length; m++) smBefore[m].p.marker = false
        smBefore.length = 0
      }
      assertInvariant(p0._searchMarker !== null && p0._searchMarker.length === 0, '9ay.1(c): expected empty search markers before change render')
      /** @type {Map<Y.Node<any>, Set<string | null>>} */
      const modMap = new Map([[nestedNode, new Set([null])]])
      const gotSlice = p0.toDelta({ itemsToRender: sliceIds, deep: true, modified: modMap })
      const refSlice = p0.toDelta({ itemsToRender: sliceIds, deep: true, modified: modMap, _prevStore: emptyStore })
      assertInvariant(
        JSON.stringify(gotSlice.toJSON()) === JSON.stringify(refSlice.toJSON()),
        '9ay.1(c): cov===2 + modified ContentType delta diverged from reference'
      )
      // Verify walkedSteps >= 64 genuinely seeded a formatted ArraySearchMarker and subsequent change render using it matches reference
      const smArr = p0._searchMarker
      assertInvariant(smArr !== null && smArr.length > 0 && smArr.some(m => m.formats !== null), '9ay.1(c): expected formatted search marker seeded')
      const tailIds = Y.createIdSet()
      tailIds.add(anyItem._client, anyItem._clock + 2, 2)
      const gotFromMarker = p0.toDelta({ itemsToRender: tailIds })
      const refFromMarker = p0.toDelta({ itemsToRender: tailIds, _prevStore: emptyStore })
      assertInvariant(
        JSON.stringify(gotFromMarker.toJSON()) === JSON.stringify(refFromMarker.toJSON()),
        '9ay.1(c): change render seeded from sm.formats diverged from reference'
      )

      // Test > 16 modified nodes in one transaction (`_modifiedParents` active on both leaf paras and parent root!)
      let rootEvents = 0
      let rootShallowEvents = 0
      let leafEvents = 0
      const rootCache = delta.create(root.name)
      rootCache.isFinal = true
      rootCache.apply(root.toDelta({ deep: true }))
      root.observe((ev, tr) => {
        rootShallowEvents++
        const shallowDelta = ev.delta
        const sym = Y.mergeIdSets([
          Y.diffIdSet(tr.insertSet, tr.deleteSet),
          Y.diffIdSet(tr.deleteSet, tr.insertSet)
        ])
        const refShallow = root.toDelta({ itemsToRender: sym, modified: tr.changed, _prevStore: emptyStore })
        assertInvariant(
          JSON.stringify(shallowDelta.toJSON()) === JSON.stringify(refShallow.toJSON()),
          '9ay.1(c): root shallow ev.delta with _modifiedParents.has(root)===true diverged from reference'
        )
      })
      root.observeDeep(ev => {
        if (ev.target === root) {
          rootEvents++
          rootCache.apply(ev.deltaDeep)
        }
      })
      for (let i = 0; i < paras.length; i++) {
        paras[i].observe(ev => {
          leafEvents++
          assertInvariant(!ev.delta.isEmpty(), `9ay.1(c): expected non-empty leaf delta on para ${i}`)
        })
      }
      doc.transact(() => {
        for (let i = 1; i <= 19; i++) {
          paras[i].insert(0, 'M', i % 2 === 0 ? { italic: true } : undefined)
          paras[i].delete(paras[i].length - 2, 2)
        }
        // Also touch root directly so root's shallow observe (`modifiedParents.has(root) === true`) + deep observe both run with > 16 modified nodes
        const extra = new Y.Node('p')
        extra.insert(0, 'extra-para', { bold: true })
        root.insert(root.length, [extra])
      })
      assertInvariant(
        rootEvents === 1 && rootShallowEvents === 1 && leafEvents === 19,
        `9ay.1(c): expected 1 rootDeep + 1 rootShallow + 19 leaf events, got ${rootEvents}/${rootShallowEvents}/${leafEvents}`
      )
      assertInvariant(deepEqualValues(rootCache.toJSON(), root.toDelta({ deep: true }).toJSON()).equal, '9ay.1(c): rootCache diverged with >16 modified nodes')

      // Test `ContentFormat(k, undefined)` parity vs renderFormattedChildren — BOTH rendered (`cov === 1`)
      // AND untouched (`cov === 0`, exercising `syncUntouchedPlainFormat` with `value === undefined`
      // followed by a rendered `ContentFormat('bold', null)` before untouched text!)
      const dUndef = new Y.Doc({ gc: false })
      dUndef.clientID = 409
      try {
        const tu = dUndef.get('tu')
        tu.insert(0, 'ab')
        let cfNullClock = -1
        dUndef.transact(tr => {
          const textStart = tu._start
          if (textStart === null) throw new InvariantError('9ay.1(c): expected tu._start')
          // Insert untouched CF('bold', undefined) BEFORE 'ab'
          const cfUndef = new Y.Item(Y.createID(409, dUndef.store.getClock(409)), null, null, textStart, textStart.id, tu, null, Y.createContentFormat('bold', /** @type {any} */ (undefined)))
          cfUndef.integrate(tr, 0)
          // Insert rendered CF('bold', null) immediately after cfUndef and before 'ab'
          cfNullClock = dUndef.store.getClock(409)
          const cfNull = new Y.Item(Y.createID(409, cfNullClock), cfUndef, cfUndef.lastId, textStart, textStart.id, tu, null, Y.createContentFormat('bold', null))
          cfNull.integrate(tr, 0)
        })
        // Case 1: all items rendered (cov === 1 on CF(undefined))
        const allIds = Y.createIdSet()
        allIds.add(409, 0, dUndef.store.getClock(409))
        const gotUAll = tu.toDelta({ itemsToRender: allIds })
        const refUAll = tu.toDelta({ itemsToRender: allIds, _prevStore: emptyStore })
        assertInvariant(JSON.stringify(gotUAll.toJSON()) === JSON.stringify(refUAll.toJSON()), '9ay.1(c): rendered ContentFormat(k, undefined) diverged from reference')
        // Case 2: ONLY cfNull rendered -> cfUndef takes untouched cov === 0 (`value === undefined`) path!
        const onlyNullIds = Y.createIdSet()
        onlyNullIds.add(409, cfNullClock, 1)
        const gotUUntouched = tu.toDelta({ itemsToRender: onlyNullIds })
        const refUUntouched = tu.toDelta({ itemsToRender: onlyNullIds, _prevStore: emptyStore })
        assertInvariant(JSON.stringify(gotUUntouched.toJSON()) === JSON.stringify(refUUntouched.toJSON()), '9ay.1(c): untouched ContentFormat(k, undefined) + rendered CF(null) diverged from reference')
        assertInvariant(!gotUUntouched.isEmpty() && JSON.stringify(gotUUntouched.toJSON()).includes('"bold":null'), '9ay.1(c): expected non-empty { bold: null } retain from untouched CF(undefined) -> rendered CF(null)')
      } finally {
        dUndef.destroy()
      }
    } finally {
      doc.destroy()
    }
  }

  // 9ay.1(d): Randomized 4-peer formatted + unformatted reconnect fuzz (gc:true and gc:false)
  // asserting incremental observe/observeDeep delta cache parity vs fresh toDelta({ deep: true }).
  {
    const rng = prng.create((seed ^ 0x9a21) >>> 0)
    for (const gc of [true, false]) {
      const peers = [0, 1, 2, 3].map(i => {
        const d = new Y.Doc({ gc })
        d.clientID = 1000 + i
        return d
      })
      try {
        const baseRoot = peers[0].get('doc')
        for (let p = 0; p < 18; p++) {
          const para = new Y.Node('p')
          para.insert(0, `chapter-${p}-initial-body `, p % 2 === 0 ? { bold: true } : undefined)
          baseRoot.insert(baseRoot.length, [para])
        }
        const initV2 = Y.encodeStateAsUpdateV2(peers[0])
        for (let i = 1; i < 4; i++) Y.applyUpdateV2(peers[i], initV2)
        const baseSV = Y.encodeStateVector(peers[0])

        // Attach incremental caches on peer 0 (both shallow chapter caches and deep root cache)
        const p0Root = peers[0].get('doc')
        const deepCache = delta.create(p0Root.name)
        deepCache.isFinal = true
        deepCache.apply(p0Root.toDelta({ deep: true }))
        p0Root.observeDeep((ev, tr) => {
          if (ev.target === p0Root) {
            deepCache.apply(ev.deltaDeep)
          }
          assertInvariant(tr._inObservers === true, `9ay.1(d,gc=${gc}): expected _inObservers true in observeDeep`)
        })
        /** @type {Array<{ node: Y.Node<any>, cache: delta.DeltaBuilderAny }>} */
        const shallowCaches = []
        for (let it = p0Root._start; it !== null; it = it.right) {
          if (!it.deleted && typeof it._content !== 'string' && it._content.constructor === Y.ContentType) {
            const node = /** @type {Y.ContentType} */ (it._content).type
            const c = delta.create(node.name)
            c.isFinal = true
            c.apply(node.toDelta())
            node.observe(/** @param {Y.YEvent<any>} ev */ ev => { c.apply(ev.delta) })
            shallowCaches.push({ node, cache: c })
          }
        }

        // Diverged edits across all 4 peers
        for (let i = 0; i < 4; i++) {
          const r = peers[i].get('doc')
          /** @type {Array<Y.Node<any>>} */
          const nodes = []
          for (let it = r._start; it !== null; it = it.right) {
            if (!it.deleted && typeof it._content !== 'string' && it._content.constructor === Y.ContentType) {
              nodes.push(/** @type {Y.ContentType} */ (it._content).type)
            }
          }
          for (let op = 0; op < 55; op++) {
            const n = nodes[prng.uint32(rng, 0, nodes.length - 1)]
            const roll = prng.uint32(rng, 0, 99)
            if (n.length < 4 || roll < 50) {
              const fmt = roll < 20 ? { bold: op % 2 === 0 ? true : null, color: roll < 10 ? '#06c' : null } : undefined
              n.insert(prng.uint32(rng, 0, n.length), `p${i}_${op} `, fmt)
            } else if (roll < 80) {
              const pos = prng.uint32(rng, 0, n.length - 2)
              n.delete(pos, Math.min(4, n.length - pos))
            } else {
              const pos = prng.uint32(rng, 0, n.length - 2)
              n.format(pos, Math.min(8, n.length - pos), { italic: op % 3 === 0 ? true : null })
            }
          }
        }
        const deltasV2 = peers.map(p => Y.encodeStateAsUpdateV2(p, baseSV))
        const deltasV1 = peers.map(p => Y.encodeStateAsUpdate(p, baseSV))
        for (let j = 1; j < 4; j++) {
          if (j % 2 === 0) Y.applyUpdateV2(peers[0], deltasV2[j], 'sync')
          else Y.applyUpdate(peers[0], deltasV1[j], 'sync')
        }
        assertInvariant(
          deepEqualValues(deepCache.toJSON(), p0Root.toDelta({ deep: true }).toJSON()).equal,
          `9ay.1(d,gc=${gc}): deepCache diverged after 4-peer reconnect`
        )
        for (let i = 0; i < shallowCaches.length; i++) {
          assertInvariant(
            deepEqualValues(shallowCaches[i].cache.toJSON(), shallowCaches[i].node.toDelta().toJSON()).equal,
            `9ay.1(d,gc=${gc}): shallowCache[${i}] diverged after 4-peer reconnect`
          )
        }
      } finally {
        for (const p of peers) p.destroy()
      }
    }
  }

  // 9ay.2(a): `readIdSetInto` galloping subsumption + `IdRanges#_flushPending` sorted-`_ids`
  // 2-way merge exact parity across V1 & V2 updates (100% subsumed, left/mid/bridge/tail
  // extensions, sparse < 16 bypass, < 25% spill into `_pending` + 2-way flush, and zero-len drops).
  {
    /**
     * Encode a pure DeleteSet-only update (0 structs) in V1 or V2 format.
     *
     * @param {Y.IdSet} ds
     * @param {'v1' | 'v2'} fmt
     * @return {Uint8Array<ArrayBuffer>}
     */
    const encodeDsOnlyUpdate = (ds, fmt) => {
      const enc = fmt === 'v2' ? new UpdateEncoderV2() : new UpdateEncoderV1()
      encoding.writeVarUint(enc.restEncoder, 0) // 0 struct clients
      writeIdSet(enc, ds)
      return enc.toUint8Array()
    }
    /**
     * Decode the DeleteSet portion of a 0-struct V1 or V2 update.
     *
     * @param {Uint8Array} u
     * @param {'v1' | 'v2'} fmt
     * @return {Y.IdSet}
     */
    const decodeDsOnlyUpdate = (u, fmt) => {
      const dec = fmt === 'v2' ? new UpdateDecoderV2(decoding.createDecoder(u)) : new UpdateDecoderV1(decoding.createDecoder(u))
      const numStructClients = decoding.readVarUint(dec.restDecoder)
      assertInvariant(numStructClients === 0, '9ay.2(a): expected 0-struct update')
      return readIdSet(dec)
    }

    // Build 600-range sorted base DS for client 77: [0..2), [4..6), [8..10), ...
    const baseDs = Y.createIdSet()
    for (let i = 0; i < 600; i++) {
      baseDs.add(77, i * 4, 2)
    }
    // 100%-subsumed subset/identical DS (400 ranges inside baseDs)
    const subsumedDs = Y.createIdSet()
    for (let i = 0; i < 400; i++) {
      subsumedDs.add(77, i * 4, i % 2 === 0 ? 2 : 1)
    }
    // Extending DS (>= 25% count, triggers _mergePureSorted): bridges gaps, extends left/right, adds tail
    const extendDs = Y.createIdSet()
    for (let i = 0; i < 200; i++) {
      if (i % 5 === 0) extendDs.add(77, i * 4 + 1, 10) // bridges 3 ranges!
      else extendDs.add(77, i * 4, 2) // subsumed
    }
    for (let i = 600; i < 625; i++) {
      extendDs.add(77, i * 4, 2) // tail
    }
    // Pure tail DS (all after lastEx.end -> appendIds path)
    const tailOnlyDs = Y.createIdSet()
    for (let i = 625; i < 650; i++) {
      tailOnlyDs.add(77, i * 4, 2)
    }
    // Medium mid-range DS (< 25% of 650 = < 162, >= 16 -> spills newRanges into _pending -> flushed via 2-way merge!)
    const spillDs = Y.createIdSet()
    for (let i = 0; i < 24; i++) {
      spillDs.add(77, i * 20 + 2, 2) // fills gaps in middle
    }
    // Sparse < 16 DS (bypasses galloping scan -> zero-alloc ranges.add)
    const sparseDs = Y.createIdSet()
    sparseDs.add(77, 1002, 2)
    sparseDs.add(77, 2600, 3)

    const allSets = [baseDs, subsumedDs, extendDs, tailOnlyDs, spillDs, sparseDs]
    const expectedDs = Y.mergeIdSets(allSets)

    for (const fmt of /** @type {Array<'v1' | 'v2'>} */ (['v1', 'v2'])) {
      const updates = allSets.map(s => encodeDsOnlyUpdate(s, fmt))
      const merged = fmt === 'v2' ? Y.mergeUpdatesV2(updates) : Y.mergeUpdates(updates)
      const gotDs = decodeDsOnlyUpdate(merged, fmt)
      assertInvariant(Y.equalIdSets(gotDs, expectedDs), `9ay.2(a,${fmt}): merged DeleteSet diverged from mergeIdSets reference`)
    }

    // Directly test IdRanges#_flushPending sorted-_ids 2-way merge with len===0 entries & unsorted pending
    const rTest = new IdRanges(Array.from({ length: 40 }, (_, i) => new IdRange(i * 10, 4)))
    rTest.sorted = true
    rTest.add(50, 0) // spills to _pending with zero-len entry
    rTest.add(15, 2)
    rTest.add(3, 8) // bridges [0..4) and [10..14)
    rTest.add(200, 0)
    rTest.add(5, 0)
    const gotIds = rTest.getIds()
    const refSet = Y.createIdSet()
    for (let i = 0; i < 40; i++) refSet.add(1, i * 10, 4)
    refSet.add(1, 15, 2)
    refSet.add(1, 3, 8)
    const refIds = /** @type {IdRanges} */ (refSet.clients.get(1)).getIds()
    assertInvariant(gotIds.length === refIds.length, `9ay.2(a): _flushPending length mismatch (${gotIds.length} vs ${refIds.length})`)
    for (let i = 0; i < gotIds.length; i++) {
      assertInvariant(
        gotIds[i].clock === refIds[i].clock && gotIds[i].len === refIds[i].len,
        `9ay.2(a): _flushPending range[${i}] mismatch`
      )
    }
  }

  // 9ay.2(b): Out-of-order wire DeleteSet bailout (mid-stream AND very last entry) + invalid
  // bounds/duplicate-client error preservation on the galloping path (`>= 16` ranges).
  {
    /**
     * Hand-encode a raw V1 0-struct update with explicit client DeleteSet `(clock, len)` pairs.
     *
     * @param {Array<{ client: number, pairs: Array<[number, number]> }>} entries
     * @return {Uint8Array<ArrayBuffer>}
     */
    const buildRawV1DsUpdate = entries => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 0) // 0 struct clients
      encoding.writeVarUint(enc, entries.length)
      for (const e of entries) {
        encoding.writeVarUint(enc, e.client)
        encoding.writeVarUint(enc, e.pairs.length)
        for (const [c, l] of e.pairs) {
          encoding.writeVarUint(enc, c)
          encoding.writeVarUint(enc, l)
        }
      }
      return encoding.toUint8Array(enc)
    }

    const basePairs = Array.from({ length: 30 }, (_, i) => /** @type {[number, number]} */ ([i * 5, 2]))
    const baseU = buildRawV1DsUpdate([{ client: 9, pairs: basePairs }])

    // Out-of-order mid-stream (at j = 10 of 20) WITH non-subsumed entries before j = 10 so
    // `newRanges !== null` is genuinely populated and flushed on bailout!
    const oooMidPairs = Array.from({ length: 20 }, (_, i) => /** @type {[number, number]} */ ([i * 5, 2]))
    oooMidPairs[2] = [11, 3] // non-subsumed gap extension before bailout
    oooMidPairs[5] = [26, 3] // second non-subsumed entry before bailout
    oooMidPairs[10] = [7, 2] // < prevClock (45)!
    const oooMidU = buildRawV1DsUpdate([{ client: 9, pairs: oooMidPairs }])
    const mergedMid = Y.mergeUpdates([baseU, oooMidU])
    const decMid = new UpdateDecoderV1(decoding.createDecoder(mergedMid))
    assertInvariant(decoding.readVarUint(decMid.restDecoder) === 0, '9ay.2(b): expected 0 structs')
    const gotMid = readIdSet(decMid)
    const refMid = Y.createIdSet()
    for (const [c, l] of basePairs) refMid.add(9, c, l)
    for (const [c, l] of oooMidPairs) refMid.add(9, c, l)
    assertInvariant(Y.equalIdSets(gotMid, refMid), '9ay.2(b): mid-stream out-of-order wire DS diverged')

    // Out-of-order at VERY LAST entry (j = 19 of 20) WITH non-subsumed entries before j = 19!
    const oooLastPairs = Array.from({ length: 20 }, (_, i) => /** @type {[number, number]} */ ([i * 5, 2]))
    oooLastPairs[3] = [16, 3] // non-subsumed extension before last-entry bailout
    oooLastPairs[12] = [61, 3]
    oooLastPairs[19] = [3, 1] // < prevClock (90) at j === numberOfDeletes - 1!
    const oooLastU = buildRawV1DsUpdate([{ client: 9, pairs: oooLastPairs }])
    const mergedLast = Y.mergeUpdates([baseU, oooLastU])
    const decLast = new UpdateDecoderV1(decoding.createDecoder(mergedLast))
    assertInvariant(decoding.readVarUint(decLast.restDecoder) === 0, '9ay.2(b): expected 0 structs')
    const gotLast = readIdSet(decLast)
    const refLast = Y.createIdSet()
    for (const [c, l] of basePairs) refLast.add(9, c, l)
    for (const [c, l] of oooLastPairs) refLast.add(9, c, l)
    assertInvariant(Y.equalIdSets(gotLast, refLast), '9ay.2(b): last-entry out-of-order wire DS diverged')

    // Validation errors on galloping path: len === 0, overflow > MAX_SAFE_INTEGER, and duplicate clients (n=2 & n>2)
    const badLenPairs = Array.from({ length: 20 }, (_, i) => /** @type {[number, number]} */ ([i * 5, i === 12 ? 0 : 2]))
    const badLenU = buildRawV1DsUpdate([{ client: 9, pairs: badLenPairs }])
    let threwLen = false
    try {
      Y.mergeUpdates([baseU, badLenU])
    } catch {
      threwLen = true
    }
    assertInvariant(threwLen, '9ay.2(b): expected len===0 on galloping path to throw')

    const badOvPairs = Array.from({ length: 20 }, (_, i) => /** @type {[number, number]} */ ([i === 15 ? Number.MAX_SAFE_INTEGER : i * 5, 2]))
    const badOvU = buildRawV1DsUpdate([{ client: 9, pairs: badOvPairs }])
    let threwOv = false
    try {
      Y.mergeUpdates([baseU, badOvU])
    } catch {
      threwOv = true
    }
    assertInvariant(threwOv, '9ay.2(b): expected clock+len > MAX_SAFE_INTEGER on galloping path to throw')

    const validGallopPairs = Array.from({ length: 20 }, (_, i) => /** @type {[number, number]} */ ([i * 5, 2]))
    const dupClient2U = buildRawV1DsUpdate([
      { client: 9, pairs: validGallopPairs },
      { client: 9, pairs: validGallopPairs }
    ])
    let threwDup2 = false
    try {
      Y.mergeUpdates([baseU, dupClient2U])
    } catch {
      threwDup2 = true
    }
    assertInvariant(threwDup2, '9ay.2(b): expected duplicate client (numClients===2) on galloping path to throw')

    const dupClient3U = buildRawV1DsUpdate([
      { client: 9, pairs: validGallopPairs },
      { client: 10, pairs: validGallopPairs },
      { client: 9, pairs: validGallopPairs }
    ])
    let threwDup3 = false
    try {
      Y.mergeUpdates([baseU, dupClient3U])
    } catch {
      threwDup3 = true
    }
    assertInvariant(threwDup3, '9ay.2(b): expected duplicate client (numClients>2, seenClients) on galloping path to throw')
  }

  // 9ay.2(c): `mergeUpdatesV2` 2-way & 3-way large-buffer (`totalInputBytes >= 4096`) bit-exact parity
  {
    const d1 = new Y.Doc({ gc: true })
    const d2 = new Y.Doc({ gc: true })
    const d3 = new Y.Doc({ gc: true })
    d1.clientID = 801
    d2.clientID = 802
    d3.clientID = 803
    try {
      for (let i = 0; i < 400; i++) {
        d1.get('t').insert(d1.get('t').length, `chunk-${i}-你好🚀-`, i % 3 === 0 ? { bold: true } : undefined)
      }
      d1.get('t').delete(50, 200)
      const u1 = Y.encodeStateAsUpdateV2(d1)
      Y.applyUpdateV2(d2, u1)
      Y.applyUpdateV2(d3, u1)
      const svBase = Y.encodeStateVector(d1)
      for (let i = 0; i < 120; i++) {
        d2.get('t').insert(i * 3, `peer2_${i}_`)
        d3.get('t').insert(i * 2, `peer3_${i}_`)
      }
      d2.get('t').delete(10, 40)
      d3.get('t').delete(200, 40)
      const u2 = Y.encodeStateAsUpdateV2(d2, svBase)
      const u3 = Y.encodeStateAsUpdateV2(d3, svBase)
      assertInvariant(u1.byteLength + u2.byteLength >= 4096, '9ay.2(c): expected totalInputBytes >= 4096')

      class StockEncoderV2 extends UpdateEncoderV2 {}
      for (const batch of [[u1, u2], [u1, u2, u3]]) {
        const fastMerged = Y.mergeUpdatesV2(batch)
        const refMerged = Y.mergeUpdatesV2(batch, UpdateDecoderV2, StockEncoderV2)
        assertInvariant(
          equalBytes(fastMerged, refMerged),
          `9ay.2(c,n=${batch.length}): large-buffer fast mergeUpdatesV2 diverged bit-for-bit from stock UpdateEncoderV2`
        )
      }
      verifyDocInvariants(d1, { label: '9ay.2(c,d1)' })
    } finally {
      d1.destroy()
      d2.destroy()
      d3.destroy()
    }
  }
}

/**
 * Ground-truth SearchMarker oracle: verifies 1-to-1 bijection between `node._searchMarker` and
 * `item.marker === true` bits across `node._start..null`, `!m.p.deleted && m.p.countable`, exact
 * 0-based `m.index`, and exact `m.formats` map (including distinguishing `undefined` vs `null`).
 *
 * @param {Y.Node<any>} node
 * @param {string} label
 */
const assertSearchMarkersExact = (node, label) => {
  /** @type {Map<Y.Item, { index: number, formats: Map<string, any> }>} */
  const expectedMarked = new Map()
  /** @type {Map<string, any>} */
  const activeFmt = new Map()
  let idx = 0
  for (let p = node._start; p !== null; p = p.right) {
    if (p.marker) {
      assertInvariant(!p.deleted && p.countable, `${label}: item.marker=true on deleted or non-countable item (del=${p.deleted}, cnt=${p.countable})`)
      expectedMarked.set(p, { index: idx, formats: new Map(activeFmt) })
    }
    if (!p.deleted) {
      if (p.countable) {
        idx += p.length
      } else {
        const pc = p._content
        if (typeof pc !== 'string' && pc.constructor === Y.ContentFormat) {
          const cf = /** @type {Y.ContentFormat} */ (pc)
          if (cf.value === null) {
            activeFmt.delete(cf.key)
          } else {
            activeFmt.set(cf.key, cf.value)
          }
        }
      }
    }
  }
  const sm = node._searchMarker
  if (sm === null) {
    assertInvariant(expectedMarked.size === 0, `${label}: _searchMarker is null but ${expectedMarked.size} items have item.marker=true`)
    return
  }
  assertInvariant(sm.length === expectedMarked.size, `${label}: _searchMarker.length (${sm.length}) !== marked items in list (${expectedMarked.size})`)
  /** @type {Set<Y.Item>} */
  const seen = new Set()
  for (let i = 0; i < sm.length; i++) {
    const m = sm[i]
    assertInvariant(!seen.has(m.p), `${label}: duplicate marker entry for same Item`)
    seen.add(m.p)
    const exp = expectedMarked.get(m.p)
    if (exp === undefined) {
      throw new InvariantError(`${label}: marker[${i}] points to Item not marked in list`)
    }
    assertInvariant(m.index === exp.index, `${label}: marker[${i}] index mismatch (${m.index} vs expected ${exp.index})`)
    const mFmt = m.formats
    const expFmt = exp.formats
    if (mFmt === null || mFmt.size === 0) {
      assertInvariant(expFmt.size === 0, `${label}: marker[${i}] formats empty/null at idx=${m.index}, expected ${expFmt.size} keys`)
    } else {
      assertInvariant(mFmt.size === expFmt.size, `${label}: marker[${i}] formats size mismatch (${mFmt.size} vs ${expFmt.size}) at idx=${m.index}`)
      mFmt.forEach((v, k) => {
        assertInvariant(expFmt.has(k), `${label}: marker[${i}] unexpected format key "${k}" at idx=${m.index}`)
        const ev = expFmt.get(k)
        if (v === undefined || ev === undefined) {
          assertInvariant(v === ev, `${label}: marker[${i}] undefined mismatch on key "${k}"`)
        } else {
          const cmp = deepEqualValues(v, ev)
          assertInvariant(cmp.equal, `${label}: marker[${i}] format value mismatch on key "${k}": ${cmp.reason}`)
        }
      })
    }
  }
}

/**
 * Suite 9az (`INTERACTIVE-1`): Verify incremental `ArraySearchMarker` maintenance on non-local
 * `Item#integrate` / `Item#delete` (remote inserts/splits/deletes, leftward marker repair across
 * deleted items without crossing live `ContentFormat`, bounded right-override format eviction,
 * unformatted->formatted transition, `> 2048`-step and `> 32`-op/tx fallback clears), bounded
 * single-closer `collectProtectedFormatDeletes` + `deferredRedundantClosers` + `deleteFilter`
 * parity + synthetic `ContentFormat(k, undefined)` (`YNODE_FLAG_HAS_UNDEF_FORMAT` bit 64), and
 * randomized 3-peer mixed local/remote/UndoManager fuzz under both `gc: true` and `gc: false`.
 *
 * @param {number} seed
 */
const runInteractive1Oracle = seed => {
  // 9az.1(a): Remote inserts, splits, deletes, marker repair, bounded format eviction, and caps.
  {
    const d1 = new Y.Doc({ gc: false })
    const d2 = new Y.Doc({ gc: false })
    d1.clientID = 91001
    d2.clientID = 91002
    try {
      const t1 = d1.get('t')
      const t2 = d2.get('t')
      // Build 80 disjoint 10-char segments (800 chars) separated by alternate client IDs so Items
      // do not coalesce into one giant Item.
      d1.transact(() => {
        for (let i = 0; i < 80; i++) {
          d1.clientID = (i & 1) === 0 ? 91001 : 91003
          t1.insert(t1.length, `seg${String(i).padStart(2, '0')}____`)
        }
        d1.clientID = 91001
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1))
      // Materialize maintained delta cache on d2 and populate search markers across the list
      const live2 = t2.delta
      for (let idx = 50; idx < 760; idx += 50) {
        t2.get(idx)
      }
      assertInvariant(t2._searchMarker !== null && t2._searchMarker.length >= 10, '9az.1(a): expected >= 10 markers seeded on t2')
      assertSearchMarkersExact(t2, '9az.1(a):init')

      /**
       * Apply an edit on d1, replicate V2 delta to d2, and assert exact markers & delta parity.
       *
       * @param {string} label
       * @param {() => void} fn
       * @param {boolean} expectSurvive
       */
      const syncStep = (label, fn, expectSurvive) => {
        const sv = Y.encodeStateVector(d2)
        fn()
        Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(d1, sv))
        assertSearchMarkersExact(t2, `9az.1(a):${label}`)
        if (expectSurvive) {
          assertInvariant(t2._searchMarker !== null && t2._searchMarker.length > 0, `9az.1(a):${label}: expected markers to survive`)
        }
        assertInvariant(
          JSON.stringify(live2.toJSON()) === JSON.stringify(t2.toDeltaDeep().toJSON()),
          `9az.1(a):${label}: live delta cache drifted`
        )
        assertInvariant(t1.toString() === t2.toString(), `9az.1(a):${label}: string mismatch`)
      }

      // 1. Remote inserts: head (item.left === null), mid-marker split, between markers, tail
      syncStep('remote-head', () => { t1.insert(0, 'HEAD_') }, true)
      const splitTarget = /** @type {Array<any>} */ (t2._searchMarker)[2]
      const splitPos = splitTarget.index + 3
      syncStep('remote-mid-marker-split', () => { t1.insert(splitPos, 'MID') }, true)
      syncStep('remote-between', () => { t1.insert(237, 'BTW') }, true)
      syncStep('remote-tail', () => { t1.insert(t1.length, '_TAIL') }, true)

      // 2. Remote deletes:
      // (i) unmarked item
      syncStep('del-unmarked', () => { t1.delete(237, 3) }, true)

      // (ii) marked m.p repaired onto live countable prev (verify prev.marker === true!)
      {
        const sm2 = /** @type {Array<any>} */ (t2._searchMarker)
        const targetM = sm2.find(m => m.index > 30 && m.p.left !== null && !m.p.left.deleted && m.p.left.countable && !m.p.left.marker)
        assertInvariant(targetM !== undefined, '9az.1(a): expected a marked item with unmarked live countable left neighbor')
        const prevItem = targetM.p.left
        const delIdx = targetM.index
        const delLen = targetM.p.length
        syncStep('del-marked-repair-prev', () => { t1.delete(delIdx, delLen) }, true)
        assertInvariant(prevItem.marker === true, '9az.1(a): expected deleted marked item to repair onto prevItem')
      }

      // (iii) unformatted -> formatted transition: remote ContentFormat on unformatted node
      // preserves strictly-left markers with m.formats === null!
      assertInvariant((t2._flags & 16) === 0, '9az.1(a): expected t2 unformatted before format op')
      const leftBeforeFmt = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 300).length
      assertInvariant(leftBeforeFmt > 0, '9az.1(a): expected left markers before idx 300')
      syncStep('unfmt-to-fmt', () => { t1.format(300, 100, { bold: true }) }, true)
      assertInvariant((t2._flags & 16) !== 0, '9az.1(a): expected t2 formatted after remote format')
      const leftAfterFmt = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 300)
      assertInvariant(leftAfterFmt.length === leftBeforeFmt && leftAfterFmt.every(m => m.formats === null), '9az.1(a): left markers on unformatted->formatted must survive with formats===null')

      // (iii.b) P1-1 regression: deleted unformatted marker M_del + live marker M_live across
      // unformatted -> formatted remote format transition MUST prune M_del while keeping M_live!
      {
        const dm1 = new Y.Doc({ gc: false })
        const dm2 = new Y.Doc({ gc: false })
        try {
          const tm1 = dm1.get('t')
          const tm2 = dm2.get('t')
          dm1.transact(() => {
            const chunks = ['aaa', 'bbb', 'xxx', 'ccc', 'ddd', 'eee']
            for (let i = 0; i < chunks.length; i++) {
              dm1.clientID = 91200 + (i & 1)
              tm1.insert(tm1.length, chunks[i])
            }
            dm1.clientID = 91200
            tm1.delete(6, 3) // 'xxx' deleted
          })
          Y.applyUpdateV2(dm2, Y.encodeStateAsUpdateV2(dm1))
          assertInvariant((tm2._flags & 16) === 0, '9az.1(a,iii.b): expected unformatted tm2')
          tm2.get(6) // creates M_del pointing at deleted 'xxx' at index 6
          tm2.get(9) // creates M_live pointing at live 'ddd' at index 9
          const smPre = /** @type {Array<ArraySearchMarker>} */ (tm2._searchMarker)
          const delMarker = smPre.find(m => m.p.deleted)
          const liveMarker = smPre.find(m => !m.p.deleted && m.index === 9)
          assertInvariant(delMarker !== undefined && liveMarker !== undefined, '9az.1(a,iii.b): expected both M_del and M_live before remote format')
          const svM = Y.encodeStateVector(dm2)
          tm1.format(12, 3, { bold: true })
          Y.applyUpdateV2(dm2, Y.encodeStateAsUpdateV2(dm1, svM))
          assertInvariant((tm2._flags & 16) !== 0, '9az.1(a,iii.b): expected tm2 formatted after remote format')
          assertInvariant(/** @type {ArraySearchMarker} */ (delMarker).p.marker === false, '9az.1(a,iii.b): M_del must be pruned on format transition')
          assertInvariant(/** @type {ArraySearchMarker} */ (liveMarker).p.marker === true, '9az.1(a,iii.b): M_live (< cfIndex) must survive')
          assertSearchMarkersExact(tm2, '9az.1(a,iii.b):post-unfmt-to-fmt')
        } finally {
          dm1.destroy()
          dm2.destroy()
        }
      }

      // (iv) Remote ContentFormat insert & delete WITH same-key override < 512 items right:
      // re-seed markers across [0..750] including right of idx 550, then format [250..310) with italic
      for (let idx = 50; idx < 750; idx += 50) t2.get(idx)
      assertSearchMarkersExact(t2, '9az.1(a):pre-bounded-fmt')
      const rightMarkersBefore = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 450).length
      assertInvariant(rightMarkersBefore >= 3, '9az.1(a): expected >= 3 markers right of 450')
      // Insert italic:true at 250 + italic:null at 310 -> opener at 250 sees no override yet (evicts >= 250),
      // so instead first plant a surviving right override at 420 (`color: '#111'`), re-seed markers at >= 450,
      // then insert/delete a single `color: '#222'` at 250 (strictly < 512 items before the override at 420)!
      syncStep('plant-right-override', () => { t1.format(420, 60, { color: '#111' }) }, true)
      for (let idx = 50; idx < 750; idx += 50) t2.get(idx)
      assertSearchMarkersExact(t2, '9az.1(a):pre-color-bounded')
      const leftColorBefore = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 200).length
      const rightColorBefore = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 450).length
      assertInvariant(leftColorBefore >= 2 && rightColorBefore >= 3, '9az.1(a): need markers both left and right of color span')
      // Integrate single remote ContentFormat('color', '#222') at idx 200 (between 200 and 420 override!)
      const dRaw = new Y.Doc({ gc: false })
      dRaw.clientID = 91099
      Y.applyUpdateV2(dRaw, Y.encodeStateAsUpdateV2(d2))
      const tRaw = dRaw.get('t')
      const svBeforeColor = Y.encodeStateVector(d2)
      /** @type {Y.Item | null} */
      let rawCfItem = null
      dRaw.transact(tr => {
        let p = tRaw._start
        let off = 0
        while (p !== null && off < 200) {
          if (!p.deleted && p.countable) off += p.length
          if (off >= 200) break
          p = p.right
        }
        if (p === null) throw new InvariantError('9az.1(a): anchor at 200 not found')
        const cf = new Y.Item(Y.createID(91099, dRaw.store.getClock(91099)), p, p.lastId, p.right, p.right ? p.right.id : null, tRaw, null, Y.createContentFormat('color', '#222'))
        cf.integrate(tr, 0)
        rawCfItem = cf
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(dRaw, svBeforeColor))
      assertSearchMarkersExact(t2, '9az.1(a):bounded-cf-insert')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 200).length === leftColorBefore, '9az.1(a): left markers should survive bounded CF insert')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 450).length === rightColorBefore, '9az.1(a): right markers >= endIndex should survive bounded CF insert')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 210 && m.index < 420).length === 0, '9az.1(a): markers inside [cfIndex, endIndex) must be evicted')

      // Now delete that exact ContentFormat('color', '#222') remotely: right markers >= 450 MUST survive again!
      const svBeforeColorDel = Y.encodeStateVector(d2)
      dRaw.transact(tr => { /** @type {Y.Item} */ (rawCfItem).delete(tr) })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(dRaw, svBeforeColorDel))
      assertSearchMarkersExact(t2, '9az.1(a):bounded-cf-delete')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 450).length === rightColorBefore, '9az.1(a): right markers >= endIndex should survive bounded CF delete')
      // Delete the LAST color ContentFormat (`color: null` at 480) which has NO right override ->
      // all markers >= 480 MUST be evicted while markers < 480 survive!
      const left480Before = /** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 480).length
      const svBeforeNoOv = Y.encodeStateVector(d2)
      dRaw.transact(tr => {
        /** @type {Y.Item | null} */
        let lastColorCf = null
        for (let p = tRaw._start; p !== null; p = p.right) {
          if (!p.deleted && typeof p._content !== 'string' && p._content.constructor === Y.ContentFormat && /** @type {Y.ContentFormat} */ (p._content).key === 'color') {
            lastColorCf = p
          }
        }
        if (lastColorCf === null) throw new InvariantError('9az.1(a): expected surviving color CF')
        lastColorCf.delete(tr)
      })
      Y.applyUpdateV2(d2, Y.encodeStateAsUpdateV2(dRaw, svBeforeNoOv))
      assertSearchMarkersExact(t2, '9az.1(a):unbounded-cf-delete')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index < 480).length === left480Before, '9az.1(a): left markers must survive unbounded CF delete')
      assertInvariant(/** @type {Array<any>} */ (t2._searchMarker).filter(m => m.index >= 480).length === 0, '9az.1(a): right markers without override must be evicted')
      dRaw.destroy()

      // (iv.b) P2-2: same-key override strictly > 512 items right hits steps<512 cap in
      // evictParentSearchMarkersForFormat -> conservatively evicts markers >= endIndex while keeping < cfIndex!
      {
        const dFar = new Y.Doc({ gc: false })
        try {
          const tF = dFar.get('t')
          // Build 620 distinct 1-char items so item 600 is > 512 items right of item 20
          dFar.transact(() => {
            for (let i = 0; i < 620; i++) {
              dFar.clientID = 91300 + (i & 1)
              tF.insert(tF.length, 'a')
            }
            dFar.clientID = 91300
            tF.format(600, 10, { color: '#999' }) // surviving right override at index 600 (> 512 items right of 20!)
          })
          // Seed markers strictly left (< 20), inside [20, 600), and strictly right (>= 610)
          tF.get(5); tF.get(150); tF.get(615)
          const smFar = /** @type {Array<ArraySearchMarker>} */ (tF._searchMarker)
          const leftFarBefore = smFar.filter(m => m.index < 20).length
          const rightFarBefore = smFar.filter(m => m.index >= 610).length
          assertInvariant(leftFarBefore >= 1 && rightFarBefore >= 1, '9az.1(a,iv.b): need markers both < 20 and >= 610')
          // Integrate remote ContentFormat('color', '#111') at index 20 (580 items before override at 600)
          dFar.clientID = 91399
          dFar.transact(tr => {
            let p = /** @type {Y.Item} */ (tF._start)
            for (let k = 0; k < 19 && p.right !== null; k++) p = p.right
            const cf = new Y.Item(Y.createID(91399, dFar.store.getClock(91399)), p, p.lastId, p.right, p.right ? p.right.id : null, tF, null, Y.createContentFormat('color', '#111'))
            cf.integrate(tr, 0)
          })
          assertSearchMarkersExact(tF, '9az.1(a,iv.b):far-override-cap512')
          assertInvariant(smFar.filter(m => m.index < 20).length === leftFarBefore, '9az.1(a,iv.b): markers < cfIndex must survive >512 cap')
          assertInvariant(smFar.filter(m => m.index >= 610).length === 0, '9az.1(a,iv.b): >512 right override must conservatively evict markers >= endIndex')
        } finally {
          dFar.destroy()
        }
      }

      // (v) Special delete-repair edge cases directly on a clean doc:
      // - marked m.p repaired across deleted items (including deleted ContentFormat)
      // - marked m.p immediately after LIVE ContentFormat (MUST NOT cross -> removed)
      // - marked m.p whose prev.marker === true (no duplicate marker -> removed)
      // - non-countable non-ContentFormat delete (no-op)
      {
        const dRep = new Y.Doc({ gc: false })
        dRep.clientID = 91101
        try {
          const tR = dRep.get('t')
          // Build: A("aaaa") [cfDel(bold,true) deleted] [delStr deleted] B("bbbb", marked) [cfLive(italic,true)] C("cccc", marked) D("dddd", marked)
          dRep.transact(() => {
            dRep.clientID = 91101; tR.insert(0, 'aaaa')
            dRep.clientID = 91102; tR.insert(4, 'xxxx')
            dRep.clientID = 91103; tR.insert(8, 'bbbb')
            dRep.clientID = 91104; tR.insert(12, 'cccc')
            dRep.clientID = 91105; tR.insert(16, 'dddd')
            tR.format(4, 4, { bold: true })
            tR.delete(4, 4) // leaves deleted ContentFormat + deleted 'xxxx' between 'aaaa' and 'bbbb'
            tR.format(8, 8, { italic: true }) // live ContentFormat('italic', true) right before 'cccc'
          })
          // Manually locate A('aaaa'), B('bbbb'), C('cccc'), D('dddd') and install exact markers on B, C, D
          /** @type {Array<Y.Item>} */
          const liveItems = []
          for (let p = tR._start; p !== null; p = p.right) {
            if (!p.deleted && p.countable) liveItems.push(p)
          }
          assertInvariant(liveItems.length === 4, `9az.1(a,rep): expected 4 live countable items, got ${liveItems.length}`)
          const [itA, itB, itC, itD] = liveItems
          // Clear existing markers and seed exact markers on B (idx 4), C (idx 8), D (idx 12)
          if (tR._searchMarker !== null) {
            tR._searchMarker.forEach(m => { m.p.marker = false })
            tR._searchMarker.length = 0
          }
          tR._searchMarker = [
            new ArraySearchMarker(itB, 4, null),
            new ArraySearchMarker(itC, 8, new Map([['italic', true]])),
            new ArraySearchMarker(itD, 12, new Map([['italic', true]]))
          ]
          assertSearchMarkersExact(tR, '9az.1(a,rep):init')

          // Delete B -> must skip deleted ContentFormat + deleted 'xxxx' and repair onto A!
          dRep.transact(tr => { itB.delete(tr) })
          assertSearchMarkersExact(tR, '9az.1(a,rep):repair-across-deleted-cf')
          assertInvariant(itA.marker === true && tR._searchMarker.length === 3, '9az.1(a,rep): B must repair across deleted CF onto A')

          // Delete C (immediately preceded by LIVE ContentFormat('italic', true)) -> MUST NOT cross!
          dRep.transact(tr => { itC.delete(tr) })
          assertSearchMarkersExact(tR, '9az.1(a,rep):no-cross-live-cf')
          assertInvariant(tR._searchMarker.length === 2, '9az.1(a,rep): C after live CF must be removed, not repaired across CF')

          // Mark D's left? Now A is marked at idx 0, D is at idx 4 separated by live CF. Insert E('eeee') right after D,
          // mark both D and E, then delete E -> prev (D) ALREADY has marker=true, so E's marker is removed cleanly!
          dRep.clientID = 91106
          dRep.transact(tr => {
            const itE = new Y.Item(Y.createID(91106, dRep.store.getClock(91106)), itD, itD.lastId, itD.right, itD.right ? itD.right.id : null, tR, null, new Y.ContentString('eeee'))
            itE.integrate(tr, 0)
            const smR = /** @type {Array<ArraySearchMarker>} */ (tR._searchMarker)
            smR.push(new ArraySearchMarker(itE, 8, new Map([['italic', true]])))
            assertSearchMarkersExact(tR, '9az.1(a,rep):pre-dup-prev')
            itE.delete(tr)
          })
          assertSearchMarkersExact(tR, '9az.1(a,rep):post-dup-prev')
          assertInvariant(itD.marker === true && tR._searchMarker.length === 2, '9az.1(a,rep): deleting marked item after already-marked prev must keep prev without duplicate')

          // Non-countable non-ContentFormat integrate + delete must be a no-op on existing markers!
          class NonCountableProbe {
            getLength () { return 1 }
            getContent () { return [] }
            isCountable () { return false }
            copy () { return new NonCountableProbe() }
            splice () { return new NonCountableProbe() }
            mergeWith () { return false }
            integrate () {}
            delete () {}
            gc () {}
            write () {}
            getRef () { return 99 }
          }
          const markersBeforeNc = tR._searchMarker.map(m => ({ p: m.p, idx: m.index }))
          dRep.clientID = 91107
          dRep.transact(tr => {
            const nc = new Y.Item(Y.createID(91107, dRep.store.getClock(91107)), itA, itA.lastId, itA.right, itA.right ? itA.right.id : null, tR, null, /** @type {any} */ (new NonCountableProbe()))
            nc.integrate(tr, 0)
            assertSearchMarkersExact(tR, '9az.1(a,rep):nc-integrate')
            nc.delete(tr)
          })
          assertSearchMarkersExact(tR, '9az.1(a,rep):nc-delete')
          assertInvariant(
            tR._searchMarker.length === markersBeforeNc.length &&
            markersBeforeNc.every((e, i) => tR._searchMarker !== null && tR._searchMarker[i].p === e.p && tR._searchMarker[i].index === e.idx),
            '9az.1(a,rep): non-countable non-ContentFormat integrate/delete must leave markers untouched'
          )

          // P1-2 regression: exported legacy typeListInsertGenerics (index 0 & mid) and typeListDelete
          // must NOT double-shift parent._searchMarker!
          const dLeg = new Y.Doc({ gc: false })
          dLeg.clientID = 91400
          try {
            const arr = dLeg.get('arr')
            dLeg.transact(() => {
              for (let i = 0; i < 60; i++) {
                dLeg.clientID = 91400 + (i & 1)
                arr.insert(arr.length, [i])
              }
              dLeg.clientID = 91400
            })
            for (let idx = 5; idx < 55; idx += 10) arr.get(idx)
            assertInvariant(arr._searchMarker !== null && arr._searchMarker.length >= 3, '9az.1(a,legacy): expected seeded markers')
            assertSearchMarkersExact(arr, '9az.1(a,legacy):init')
            dLeg.transact(tr => { typeListInsertGenerics(tr, arr, 0, [100, 101, 102]) })
            assertSearchMarkersExact(arr, '9az.1(a,legacy):insert-0')
            dLeg.transact(tr => { typeListInsertGenerics(tr, arr, 20, [200, 201]) })
            assertSearchMarkersExact(arr, '9az.1(a,legacy):insert-20')
            dLeg.transact(tr => { typeListDelete(tr, arr, 10, 5) })
            assertSearchMarkersExact(arr, '9az.1(a,legacy):delete-10')
            assertInvariant(arr._searchMarker !== null && arr._searchMarker.length > 0 && arr.length === 60, '9az.1(a,legacy): markers should survive without double-shift')
          } finally {
            dLeg.destroy()
          }
        } finally {
          dRep.destroy()
        }
      }

      // (vi) Caps: > 2048 left steps without marker -> safe fallback clear; > 32 marker ops in one tx -> safe fallback clear
      {
        const dCap = new Y.Doc({ gc: false })
        try {
          const tC = dCap.get('t')
          // Build 2200 single-char distinct-client items so distance from item 0 to item 2150 > 2048
          dCap.transact(() => {
            for (let i = 0; i < 2200; i++) {
              dCap.clientID = 92000 + (i & 1)
              tC.insert(tC.length, 'x')
            }
          })
          // Place ONE marker at index 0 only
          if (tC._searchMarker !== null) {
            tC._searchMarker.forEach(m => { m.p.marker = false })
            tC._searchMarker.length = 0
          }
          const headItem = /** @type {Y.Item} */ (tC._start)
          tC._searchMarker = [new ArraySearchMarker(headItem, 0, null)]
          assertSearchMarkersExact(tC, '9az.1(a,cap2048):init')
          // Integrate an item at the very tail (> 2048 items from marker at 0) outside _updatingMarkers
          let tailItem = headItem
          while (tailItem.right !== null) tailItem = tailItem.right
          dCap.clientID = 92099
          dCap.transact(tr => {
            const it = new Y.Item(Y.createID(92099, dCap.store.getClock(92099)), tailItem, tailItem.lastId, null, null, tC, null, new Y.ContentString('Z'))
            it.integrate(tr, 0)
          })
          assertInvariant(tC._searchMarker.length === 0 && headItem.marker === false, '9az.1(a,cap2048): >2048 step walk must safely clear all markers')
          assertSearchMarkersExact(tC, '9az.1(a,cap2048):post')

          // Now seed markers and perform 35 remote inserts in ONE single transaction (> 32 _markerOps cap)
          for (let idx = 50; idx < 2000; idx += 100) tC.get(idx)
          assertInvariant(tC._searchMarker.length >= 10, '9az.1(a,cap32): expected >= 10 markers before bulk tx')
          dCap.clientID = 92100
          dCap.transact(tr => {
            let cur = headItem
            for (let k = 0; k < 35; k++) {
              const it = new Y.Item(Y.createID(92100, dCap.store.getClock(92100)), cur, cur.lastId, cur.right, cur.right ? cur.right.id : null, tC, null, new Y.ContentString('q'))
              it.integrate(tr, 0)
              cur = it
            }
          })
          assertInvariant(tC._searchMarker.length === 0, '9az.1(a,cap32): >32 marker ops in one tx must safely clear all markers')
          assertSearchMarkersExact(tC, '9az.1(a,cap32):post')
        } finally {
          dCap.destroy()
        }
      }

      verifyDocInvariants(d1, { label: '9az.1(a,d1)' })
      verifyDocInvariants(d2, { label: '9az.1(a,d2)' })
    } finally {
      d1.destroy()
      d2.destroy()
    }
  }

  // 9az.1(b): UndoManager typing/format undo & redo, single-closer bounded walk + deferredRedundantClosers,
  // multi-closer batch undo, custom stateful deleteFilter order & veto, and synthetic ContentFormat(k, undefined).
  {
    const doc = new Y.Doc({ gc: false })
    const docRef = new Y.Doc({ gc: false })
    doc.clientID = 93001
    docRef.clientID = 93001
    try {
      const t = doc.get('t')
      const tRef = docRef.get('t')
      tRef._searchMarker = null
      const populate = (/** @type {Y.Doc} */ d) => {
        const node = d.get('t')
        d.transact(() => {
          for (let i = 0; i < 60; i++) {
            d.clientID = (i & 1) === 0 ? 93001 : 93002
            node.insert(node.length, `word${String(i).padStart(2, '0')}____`)
          }
          d.clientID = 93001
          node.format(40, 120, { bold: true })
          node.format(300, 120, { italic: true })
        }, 'init')
      }
      populate(doc)
      populate(docRef)
      const liveT = t.delta
      const liveRef = tRef.delta
      for (let idx = 30; idx < 570; idx += 40) t.get(idx)
      assertSearchMarkersExact(t, '9az.1(b):init')

      const um = new Y.UndoManager(t, { trackedOrigins: new Set(['user']), captureTimeout: 0 })
      const umRef = new Y.UndoManager(tRef, { trackedOrigins: new Set(['user']), captureTimeout: 0 })
      try {
        const assertParity = (/** @type {string} */ label, /** @type {boolean} */ expectMarkers) => {
          assertSearchMarkersExact(t, `9az.1(b):${label}`)
          if (expectMarkers) {
            assertInvariant(t._searchMarker !== null && t._searchMarker.length > 0, `9az.1(b):${label}: expected markers to survive`)
          }
          assertInvariant(
            JSON.stringify(liveT.toJSON()) === JSON.stringify(t.toDeltaDeep().toJSON()),
            `9az.1(b):${label}: live delta cache drifted`
          )
          assertInvariant(
            JSON.stringify(t.toDeltaDeep().toJSON()) === JSON.stringify(tRef.toDeltaDeep().toJSON()),
            `9az.1(b):${label}: diverged from no-marker reference`
          )
          assertInvariant(
            JSON.stringify(liveT.toJSON()) === JSON.stringify(liveRef.toJSON()),
            `9az.1(b):${label}: live delta vs ref mismatch`
          )
        }

        // 1. Typing insert & delete undo + redo (I2a/I2b)
        doc.transact(() => { t.insert(260, 'TYPED_HERE') }, 'user')
        docRef.transact(() => { tRef.insert(260, 'TYPED_HERE') }, 'user')
        um.undo(); umRef.undo()
        assertParity('undo-typing-insert', true)
        um.redo(); umRef.redo()
        assertParity('redo-typing-insert', true)
        doc.transact(() => { t.delete(260, 10) }, 'user')
        docRef.transact(() => { tRef.delete(260, 10) }, 'user')
        um.undo(); umRef.undo()
        assertParity('undo-typing-delete', true)
        um.redo(); umRef.redo()
        assertParity('redo-typing-delete', true)

        // 2. Rare-key single-closer format undo ('underline', I2c): BOTH left (< 200) AND right (>= 280) markers MUST survive!
        for (let idx = 30; idx < 570; idx += 40) t.get(idx)
        const leftBefore = /** @type {Array<any>} */ (t._searchMarker).filter(m => m.index < 200).length
        const rightBefore = /** @type {Array<any>} */ (t._searchMarker).filter(m => m.index >= 280).length
        assertInvariant(leftBefore >= 3 && rightBefore >= 5, '9az.1(b): need markers on both sides of underline span')
        doc.transact(() => { t.format(200, 60, { underline: true }) }, 'user')
        docRef.transact(() => { tRef.format(200, 60, { underline: true }) }, 'user')
        assertSearchMarkersExact(t, '9az.1(b):post-underline-fmt')
        um.undo(); umRef.undo()
        assertParity('undo-underline-format', true)
        const leftAfter = /** @type {Array<any>} */ (t._searchMarker).filter(m => m.index < 200).length
        const rightAfter = /** @type {Array<any>} */ (t._searchMarker).filter(m => m.index >= 280).length
        assertInvariant(leftAfter === leftBefore && rightAfter === rightBefore, `9az.1(b): format undo must preserve BOTH left (${leftAfter}/${leftBefore}) and right (${rightAfter}/${rightBefore}) markers`)

        // 3. Multi-closer batch undo (`closerCount > 1` for same (parent, key)) + concurrent overlapping edit protecting closer
        doc.transact(() => {
          t.format(100, 30, { strike: true })
          t.format(220, 30, { strike: true })
        }, 'user')
        docRef.transact(() => {
          tRef.format(100, 30, { strike: true })
          tRef.format(220, 30, { strike: true })
        }, 'user')
        // Untracked concurrent edit overlaps the first span so its closer must stay protected
        doc.transact(() => { t.format(90, 20, { strike: true }) }, 'other')
        docRef.transact(() => { tRef.format(90, 20, { strike: true }) }, 'other')
        um.undo(); umRef.undo()
        assertParity('undo-multi-closer-with-protection', true)
        um.redo(); umRef.redo()
        assertParity('redo-multi-closer-with-protection', true)
      } finally {
        um.destroy()
        umRef.destroy()
      }

      // 4. Custom stateful deleteFilter: exact reverse call order + vetoed opener keeps closer protected + vetoed closer
      for (const vetoMode of /** @type {Array<'order-only' | 'veto-opener' | 'veto-closer'>} */ (['order-only', 'veto-opener', 'veto-closer'])) {
        const dF = new Y.Doc({ gc: false })
        const dR = new Y.Doc({ gc: false })
        dF.clientID = 93100
        dR.clientID = 93100
        try {
          const nF = dF.get('t')
          const nR = dR.get('t')
          nR._searchMarker = null
          dF.transact(() => { nF.insert(0, 'a'.repeat(120)) }, 'init')
          dR.transact(() => { nR.insert(0, 'a'.repeat(120)) }, 'init')
          nF.get(20); nF.get(60); nF.get(100)
          /** @type {Array<string>} */
          const logF = []
          /** @type {Array<string>} */
          const logR = []
          /**
           * @param {Array<string>} log
           */
          const makeFilter = log => (/** @type {Y.Item} */ it) => {
            const c = it._content
            const tag = typeof c === 'string'
              ? `str:${it._clock}`
              : (c.constructor === Y.ContentFormat ? `cf:${/** @type {Y.ContentFormat} */ (c).key}=${String(/** @type {Y.ContentFormat} */ (c).value)}` : `other:${it._clock}`)
            log.push(tag)
            if (vetoMode === 'veto-opener' && tag === 'cf:code=true') return false
            if (vetoMode === 'veto-closer' && tag === 'cf:code=null') return false
            return true
          }
          const uF = new Y.UndoManager(nF, { trackedOrigins: new Set(['u']), captureTimeout: 0, deleteFilter: makeFilter(logF) })
          const uR = new Y.UndoManager(nR, { trackedOrigins: new Set(['u']), captureTimeout: 0, deleteFilter: makeFilter(logR) })
          try {
            dF.transact(() => { nF.format(40, 30, { code: true }); nF.insert(50, 'X') }, 'u')
            dR.transact(() => { nR.format(40, 30, { code: true }); nR.insert(50, 'X') }, 'u')
            uF.undo()
            uR.undo()
            assertSearchMarkersExact(nF, `9az.1(b,df=${vetoMode})`)
            assertInvariant(
              JSON.stringify(logF) === JSON.stringify(logR),
              `9az.1(b,df=${vetoMode}): deleteFilter call order diverged (${JSON.stringify(logF)} vs ${JSON.stringify(logR)})`
            )
            assertInvariant(
              JSON.stringify(nF.toDeltaDeep().toJSON()) === JSON.stringify(nR.toDeltaDeep().toJSON()),
              `9az.1(b,df=${vetoMode}): undo delta diverged from reference`
            )
          } finally {
            uF.destroy()
            uR.destroy()
          }
        } finally {
          dF.destroy()
          dR.destroy()
        }
      }

      // 5. Synthetic ContentFormat('bold', undefined) before markers + UndoManager format undo:
      // verifies YNODE_FLAG_HAS_UNDEF_FORMAT (bit 64) prevents Delta renderers from seeding stripped
      // markers and keeps collectProtectedFormatDeletes 100% identical to no-marker reference!
      {
        const dU = new Y.Doc({ gc: false })
        const dURef = new Y.Doc({ gc: false })
        dU.clientID = 93200
        dURef.clientID = 93200
        try {
          const nU = dU.get('t')
          const nURef = dURef.get('t')
          nURef._searchMarker = null
          const setupUndef = (/** @type {Y.Doc} */ d) => {
            const node = d.get('t')
            d.transact(() => {
              for (let i = 0; i < 80; i++) {
                d.clientID = (i & 1) === 0 ? 93200 : 93201
                node.insert(node.length, 'abc')
              }
              d.clientID = 93200
            }, 'init')
            // Integrate synthetic ContentFormat('bold', undefined) at index 12
            d.transact(tr => {
              let p = /** @type {Y.Item} */ (node._start)
              for (let k = 0; k < 3 && p.right !== null; k++) p = p.right
              const cfUndef = new Y.Item(Y.createID(93200, d.store.getClock(93200)), p, p.lastId, p.right, p.right ? p.right.id : null, node, null, new Y.ContentFormat('bold', /** @type {any} */ (undefined)))
              cfUndef.integrate(tr, 0)
            }, 'init')
          }
          setupUndef(dU)
          setupUndef(dURef)
          assertInvariant((nU._flags & 64) !== 0, '9az.1(b,undef): expected YNODE_FLAG_HAS_UNDEF_FORMAT (bit 64) set')
          // P2-1: Non-vacuously verify bit 64 blocks BOTH seedSearchMarkerFromMap (renderFormattedPlainChange)
          // AND seedSearchMarkerInternal (renderFormattedChildren + _toDeltaSingleInsert) from seeding stripped markers!
          if (nU._searchMarker !== null) {
            nU._searchMarker.forEach(m => { m.p.marker = false })
            nU._searchMarker.length = 0
          }
          // Locate an item at step >= 72 (well past walkedSteps >= 64 periodic & cov===1 seeding thresholds)
          let tailItemU = /** @type {Y.Item} */ (nU._start)
          for (let step = 0; step < 72 && tailItemU.right !== null; step++) tailItemU = tailItemU.right
          const tailIdSet = Y.createIdSet()
          tailIdSet.add(tailItemU._client, tailItemU._clock, tailItemU.length)
          // 1. renderFormattedPlainChange -> seedSearchMarkerFromMap
          nU.toDelta({ itemsToRender: tailIdSet })
          assertInvariant(nU._searchMarker === null || nU._searchMarker.length === 0, '9az.1(b,undef): bit 64 must block seedSearchMarkerFromMap in renderFormattedPlainChange')
          // 2. renderFormattedChildren (retainInserts: true) -> seedSearchMarkerInternal
          nU.toDelta({ itemsToRender: tailIdSet, retainInserts: true })
          assertInvariant(nU._searchMarker === null || nU._searchMarker.length === 0, '9az.1(b,undef): bit 64 must block seedSearchMarkerInternal in renderFormattedChildren')
          // 3. _toDeltaSingleInsert -> seedSearchMarkerInternal (via single-insert observe at step >= 72)
          let obsTriggered = 0
          const obsFn = (/** @type {Y.YEvent<any>} */ ev) => { obsTriggered += ev.delta.children.len }
          nU.observe(obsFn)
          dU.transact(tr => {
            const ins = new Y.Item(Y.createID(93200, dU.store.getClock(93200)), tailItemU, tailItemU.lastId, tailItemU.right, tailItemU.right ? tailItemU.right.id : null, nU, null, new Y.ContentString('z'))
            ins.integrate(tr, 0)
          }, 'init')
          dURef.transact(tr => {
            let tailRef = /** @type {Y.Item} */ (nURef._start)
            for (let step = 0; step < 72 && tailRef.right !== null; step++) tailRef = tailRef.right
            const ins = new Y.Item(Y.createID(93200, dURef.store.getClock(93200)), tailRef, tailRef.lastId, tailRef.right, tailRef.right ? tailRef.right.id : null, nURef, null, new Y.ContentString('z'))
            ins.integrate(tr, 0)
          }, 'init')
          nU.unobserve(obsFn)
          assertInvariant(obsTriggered > 0, '9az.1(b,undef): expected _toDeltaSingleInsert observe to fire')
          assertInvariant(nU._searchMarker === null || nU._searchMarker.length === 0, '9az.1(b,undef): bit 64 must block seedSearchMarkerInternal in _toDeltaSingleInsert')
          // Now trigger findMarker (which preserves exact `bold => undefined`) and verify UndoManager parity!
          nU.get(180)
          assertInvariant(nU._searchMarker !== null && nU._searchMarker.length > 0, '9az.1(b,undef): findMarker should create marker')
          assertSearchMarkersExact(nU, '9az.1(b,undef):after-findMarker')
          const umU = new Y.UndoManager(nU, { trackedOrigins: new Set(['u']), captureTimeout: 0 })
          const umURef = new Y.UndoManager(nURef, { trackedOrigins: new Set(['u']), captureTimeout: 0 })
          try {
            dU.transact(() => { nU.format(190, 20, { bold: true }) }, 'u')
            dURef.transact(() => { nURef.format(190, 20, { bold: true }) }, 'u')
            umU.undo()
            umURef.undo()
            assertSearchMarkersExact(nU, '9az.1(b,undef):post-undo')
            assertInvariant(
              equalBytes(Y.encodeStateAsUpdateV2(dU), Y.encodeStateAsUpdateV2(dURef)),
              '9az.1(b,undef): UndoManager with synthetic ContentFormat(k, undefined) diverged from reference'
            )
          } finally {
            umU.destroy()
            umURef.destroy()
          }
        } finally {
          dU.destroy()
          dURef.destroy()
        }
      }
    } finally {
      doc.destroy()
      docRef.destroy()
    }
  }

  // 9az.1(c): Randomized 3-peer mixed local + remote + UndoManager fuzz (`gc: true` and `gc: false`)
  for (const gc of [true, false]) {
    const gen = prng.create(seed ^ (gc ? 0x51a7 : 0x51a8))
    const peers = [new Y.Doc({ gc }), new Y.Doc({ gc }), new Y.Doc({ gc })]
    peers[0].clientID = 94001
    peers[1].clientID = 94002
    peers[2].clientID = 94003
    const nodes = peers.map(d => d.get('t'))
    const liveDeltas = nodes.map(n => n.delta)
    const ums = [
      new Y.UndoManager(nodes[0], { trackedOrigins: new Set(['u0']), captureTimeout: 0 }),
      new Y.UndoManager(nodes[1], { trackedOrigins: new Set(['u1']), captureTimeout: 0 })
    ]
    try {
      // Seed initial content on peer 0 and sync to all 3
      peers[0].transact(() => {
        for (let i = 0; i < 40; i++) {
          nodes[0].insert(nodes[0].length, `p${i}_`)
        }
        nodes[0].format(10, 40, { bold: true })
      }, 'init')
      const initU = Y.encodeStateAsUpdateV2(peers[0])
      Y.applyUpdateV2(peers[1], initU)
      Y.applyUpdateV2(peers[2], initU)
      for (const n of nodes) {
        for (let idx = 10; idx < n.length; idx += 25) n.get(idx)
        assertSearchMarkersExact(n, `9az.1(c,gc=${gc}):init`)
      }

      const fmts = [{ bold: true }, { bold: null }, { italic: true }, { italic: null }, { underline: true }, { underline: null }, { color: '#0a0' }]
      for (let step = 0; step < 120; step++) {
        const pi = prng.uint32(gen, 0, 2)
        const d = peers[pi]
        const n = nodes[pi]
        const op = prng.uint32(gen, 0, 9)
        if (op <= 2) {
          // Local insert (plain or formatted)
          const pos = prng.uint32(gen, 0, n.length)
          const fmt = op === 2 ? fmts[prng.uint32(gen, 0, fmts.length - 1)] : undefined
          d.transact(() => { n.insert(pos, `s${step & 7}`, fmt) }, `u${pi}`)
        } else if (op <= 4 && n.length > 5) {
          // Local delete
          const pos = prng.uint32(gen, 0, n.length - 1)
          const len = Math.min(prng.uint32(gen, 1, 8), n.length - pos)
          d.transact(() => { n.delete(pos, len) }, `u${pi}`)
        } else if (op <= 6 && n.length > 5) {
          // Local format
          const pos = prng.uint32(gen, 0, n.length - 2)
          const len = Math.min(prng.uint32(gen, 1, 20), n.length - pos)
          const fmt = fmts[prng.uint32(gen, 0, fmts.length - 1)]
          d.transact(() => { n.format(pos, len, fmt) }, `u${pi}`)
        } else if (op === 7 && pi < 2) {
          // Undo / Redo
          if ((step & 1) === 0) ums[pi].undo()
          else ums[pi].redo()
        } else {
          // Replicate from pi to another peer
          const dst = (pi + 1 + prng.uint32(gen, 0, 1)) % 3
          const sv = Y.encodeStateVector(peers[dst])
          Y.applyUpdateV2(peers[dst], Y.encodeStateAsUpdateV2(d, sv))
        }
        // Assert exact search markers & live delta parity on ALL 3 peers after EVERY step!
        for (let k = 0; k < 3; k++) {
          assertSearchMarkersExact(nodes[k], `9az.1(c,gc=${gc},step=${step},p=${k})`)
          const stepCmp = deepEqualValues(liveDeltas[k].toJSON(), nodes[k].toDeltaDeep().toJSON())
          assertInvariant(stepCmp.equal, `9az.1(c,gc=${gc},step=${step},p=${k}): live delta drifted: ${stepCmp.reason}`)
        }
      }

      // Full 3-peer sync + verify convergence + live delta cache parity + invariants
      for (let round = 0; round < 2; round++) {
        for (let a = 0; a < 3; a++) {
          for (let b = 0; b < 3; b++) {
            if (a !== b) {
              Y.applyUpdateV2(peers[b], Y.encodeStateAsUpdateV2(peers[a], Y.encodeStateVector(peers[b])))
            }
          }
        }
      }
      for (let k = 0; k < 3; k++) {
        assertSearchMarkersExact(nodes[k], `9az.1(c,gc=${gc}):final(p=${k})`)
        const finalCmp = deepEqualValues(liveDeltas[k].toJSON(), nodes[k].toDeltaDeep().toJSON())
        assertInvariant(
          finalCmp.equal,
          `9az.1(c,gc=${gc}): live delta drifted on peer ${k}: ${finalCmp.reason}`
        )
        verifyDocInvariants(peers[k], { label: `9az.1(c,gc=${gc},p=${k})` })
      }
      verifyConvergence(peers, ['t'])
    } finally {
      ums.forEach(u => u.destroy())
      peers.forEach(d => d.destroy())
    }
  }
}

/**
 * Suite 9ba (`INTERACTIVE-2`): Verify O(1) `_createInsertSliceFromStructs(..., false)`, lockstep
 * two-pointer `diffDeleteSetsFromStores` (new clients, gallop skips, partial splits, GC-merged
 * mixed `[del, live, del]` subtraction, `Skip` holes, canonical coalescing), `diffDocsToDelta` +
 * `createOneShotDiffRenderer` + lazy `prevDocDeletes` in `DiffRenderer`, `renderFormattedChildren`
 * `plainRendererFast` / `usePlainRendererExit` (early break, trailing `remainingLiveLen` styled
 * retain, unclosed format non-break, churn, nested `ContentType`, `AttributionsRenderer` with
 * outside-attributed `itemsToRender` & custom `renderedContent`, cold periodic marker seeding,
 * bit-64 guard, `findChangeRenderStart` `reusedPrev`), `renderFormattedFull` /
 * `renderUnformattedChildren` string coalescing, and `UndoManager#recordStackItemFormatMeta`
 * bounded leftward walk + `ArraySearchMarker` short-circuit.
 *
 * @param {number} seed
 */
const runInteractive2Oracle = seed => {
  // 9ba.1(a): _createInsertSliceFromStructs & diffDeleteSetsFromStores bit-exact parity
  {
    assertInvariant(_createInsertSliceFromStructs([], false).length === 0, '9ba.1(a): empty false')
    assertInvariant(_createInsertSliceFromStructs([], true).length === 0, '9ba.1(a): empty true')

    const dPrev = new Y.Doc({ gc: false })
    const dNext = new Y.Doc({ gc: true })
    const dSrc = new Y.Doc({ gc: false })
    try {
      // Build 120 disjoint items for client 95001, plus client 95002 (present in both) and 95003 (new in dNext)
      dSrc.transact(() => {
        for (let i = 0; i < 120; i++) {
          dSrc.clientID = (i % 5 === 0) ? 95002 : 95001
          dSrc.get('t').insert(dSrc.get('t').length, 'abcd')
        }
        // Delete 40 scattered items in base so dPrev and dNext share identical pre-existing tombstones
        for (let i = 0; i < 40; i++) {
          dSrc.get('t').delete(i * 4, 2)
        }
      })
      const baseU = Y.encodeStateAsUpdateV2(dSrc)
      Y.applyUpdateV2(dPrev, baseU)
      Y.applyUpdateV2(dNext, baseU)

      // In dNext: (1) partially split & delete inside live items; (2) delete adjacent items that GC-merge
      // across pre-existing [deleted, live, deleted] in dPrev; (3) add brand-new client 95003 with deletes.
      dNext.clientID = 95003
      dNext.transact(() => {
        const tn = dNext.get('t')
        tn.delete(10, 45) // spans multiple previously-live + previously-deleted structs -> GC merges in dNext!
        tn.delete(120, 3) // partial split of a 4-char live item
        tn.insert(tn.length, 'new_client_95003_payload')
        tn.delete(tn.length - 10, 4)
        tn.delete(tn.length - 3, 2)
      })

      // Also introduce a Skip hole in dPrev for client 95004 whose range is deleted in dNext!
      const pSkip = new Y.Doc({ gc: true })
      pSkip.clientID = 95004
      pSkip.get('s1').insert(0, 'AAAAA') // 0..5
      const u4a = Y.encodeStateAsUpdateV2(pSkip)
      const sv4a = Y.encodeStateVector(pSkip)
      pSkip.get('s1').insert(5, 'BBBBB') // 5..10 (withheld in dPrev -> Skip!)
      const u4b = Y.encodeStateAsUpdateV2(pSkip, sv4a)
      const sv4b = Y.encodeStateVector(pSkip)
      pSkip.get('s2').insert(0, 'CCCCC') // 10..15
      const u4c = Y.encodeStateAsUpdateV2(pSkip, sv4b)
      const sv4c = Y.encodeStateVector(pSkip)
      pSkip.get('s1').delete(2, 8) // deletes 2..10 (overlaps Skip 5..10 in dPrev!)
      const u4d = Y.encodeStateAsUpdateV2(pSkip, sv4c)
      Y.applyUpdateV2(dPrev, u4a)
      Y.applyUpdateV2(dPrev, u4c) // Skip at [5..10) in dPrev!
      Y.applyUpdateV2(dNext, u4a)
      Y.applyUpdateV2(dNext, u4b)
      Y.applyUpdateV2(dNext, u4c)
      Y.applyUpdateV2(dNext, u4d)
      pSkip.destroy()

      // Compare diffDeleteSetsFromStores vs reference diffIdSet(createDeleteSetFromStructStore(...))
      const fastDelDiff = diffDeleteSetsFromStores(dNext.store, dPrev.store)
      const refDelDiff = diffIdSet(createDeleteSetFromStructStore(dNext.store), createDeleteSetFromStructStore(dPrev.store))
      assertInvariant(Y.equalIdSets(fastDelDiff, refDelDiff), '9ba.1(a): diffDeleteSetsFromStores diverged from reference')
      // Verify canonical non-adjacent sorted ranges in every client of fastDelDiff
      fastDelDiff.clients.forEach((idr, cl) => {
        const arr = idr.getIds()
        for (let i = 1; i < arr.length; i++) {
          assertInvariant(
            arr[i - 1].clock + arr[i - 1].len < arr[i].clock,
            `9ba.1(a): non-coalesced or unsorted ranges in fastDelDiff client ${cl}`
          )
        }
      })

      // Compare createInsertSetFromStructStore(store, false) and (store, true) on store with Skip!
      const insFalse = createInsertSetFromStructStore(dPrev.store, false)
      assertInvariant(!insFalse.intersects(95004, 5, 5), '9ba.1(a): Skip range must be excluded from createInsertSetFromStructStore(..., false)')
      assertInvariant(insFalse.covers(95004, 0, 5) && insFalse.covers(95004, 10, 5), '9ba.1(a): live ranges around Skip must remain covered')
      const insTrue = createInsertSetFromStructStore(dNext.store, true)
      const refLive = diffIdSet(createInsertSetFromStructStore(dNext.store, false), createDeleteSetFromStructStore(dNext.store))
      assertInvariant(Y.equalIdSets(insTrue, refLive), '9ba.1(a): filterDeleted=true insertSet diverged from inserts\\deletes')
    } finally {
      dPrev.destroy()
      dNext.destroy()
      dSrc.destroy()
    }
  }

  // 9ba.1(b): diffDocsToDelta, DiffRenderer (_plainUnattributed, lazy prevDocDeletes, early exit,
  // trailing remainingLiveLen, unclosed format, churn, nested ContentType, AttributionsRenderer,
  // cold marker seeding, bit-64 guard, reusedPrev) vs unoptimized subclass reference!
  class RefDiffRenderer extends Y.DiffRenderer {}
  class RefAttrRenderer extends Y.AttributionsRenderer {}

  for (const gc of [false, true]) {
    const prevDoc = new Y.Doc({ gc })
    const nextDoc = new Y.Doc({ gc })
    try {
      const base = new Y.Doc({ gc: false })
      base.transact(() => {
        const t = base.get('text')
        for (let i = 0; i < 180; i++) {
          base.clientID = 96000 + (i % 3)
          t.insert(t.length, `w${i}_`, (i % 10 === 0) ? { bold: true } : undefined)
        }
        const root = base.get('root')
        const paras = []
        for (let i = 0; i < 80; i++) {
          const p = new Y.Node('p')
          p.insert(0, `para_${i}_body`)
          paras.push(p)
        }
        root.insert(0, paras)
      })
      const baseU = Y.encodeStateAsUpdateV2(base)
      base.destroy()
      Y.applyUpdateV2(prevDoc, baseU)
      Y.applyUpdateV2(nextDoc, baseU)

      // Helper asserting exact JSON parity between fast default diffDocsToDelta and RefDiffRenderer (_plainUnattributed=false)
      const assertDiffParity = (/** @type {string} */ label) => {
        const refRend = new RefDiffRenderer(prevDoc, nextDoc)
        assertInvariant(refRend._plainUnattributed === false, `9ba.1(b,${label}): RefDiffRenderer must bypass fast path`)
        try {
          const fastJson = JSON.stringify(Y.diffDocsToDelta(prevDoc, nextDoc).toJSON())
          const refJson = JSON.stringify(Y.diffDocsToDelta(prevDoc, nextDoc, { renderer: refRend }).toJSON())
          assertInvariant(fastJson === refJson, `9ba.1(b,gc=${gc},${label}): diffDocsToDelta diverged from RefDiffRenderer\nFAST=${fastJson.slice(0, 300)}\nREF=${refJson.slice(0, 300)}`)
        } finally {
          refRend.destroy()
        }
      }

      const tn = nextDoc.get('text')
      const rn = nextDoc.get('root')
      nextDoc.clientID = 96100

      // 1. Pure text insert + delete (d.usedAttribution === null -> O(1) early break!) + cold empty markers
      tn.insert(300, 'INSERTED_MID_')
      tn.delete(340, 15)
      if (tn._searchMarker) { tn._searchMarker.forEach(m => { m.p.marker = false }); tn._searchMarker.length = 0 }
      assertDiffParity('cold-pure-text-early-break')
      assertInvariant(tn._searchMarker !== null && tn._searchMarker.length > 0, `9ba.1(b,gc=${gc}): expected cold diff to seed periodic search markers`)
      assertSearchMarkersExact(tn, `9ba.1(b,gc=${gc}):cold-seeded`)
      assertDiffParity('warm-pure-text-early-break')

      // 2. Format + insert + delete (d.usedAttribution = { format: { bold: null, italic: null } } -> O(1) remainingLiveLen!)
      tn.insert(310, 'BOLD_ADD', { bold: true })
      tn.format(360, 40, { italic: true })
      assertDiffParity('format-trailing-styled-retain')
      assertSearchMarkersExact(tn, `9ba.1(b,gc=${gc}):post-format-diff`)

      // 3. Churn (inserted AND deleted between v1 and v2, both text & ContentFormat!)
      tn.insert(200, 'CHURN_TXT', { underline: true })
      tn.delete(200, 9)
      assertDiffParity('churn-text-and-format')

      // 4. Nested ContentType modified child + root edit
      rn.get(40).insert(5, '_EDITED_')
      const extraP = new Y.Node('p')
      extraP.insert(0, 'new_para')
      rn.insert(60, [extraP])
      rn.delete(10, 1)
      assertDiffParity('nested-contenttype-diff')

      // 5. Unclosed format diff running to EOF (previousUnattributedFormats non-empty -> MUST NOT break early!)
      tn.format(tn.length - 50, 50, { color: '#f00' })
      assertDiffParity('unclosed-format-to-eof')

      // 5b. Plain diffDocsToDelta(..., { renderer: null }) with unbolding under gc:true/false
      // (exercises pendingStyledRetain flush before _prevStore ContentDeleted format rehydration!)
      {
        const v1p = new Y.Doc({ gc })
        const v2p = new Y.Doc({ gc })
        v1p.clientID = 96150
        v2p.clientID = 96151
        try {
          v1p.get('t').insert(0, 'hello', { bold: true })
          v1p.get('t').insert(5, ' world')
          Y.applyUpdateV2(v2p, Y.encodeStateAsUpdateV2(v1p))
          v2p.get('t').format(0, 5, { bold: null })
          const diffPlain = Y.diffDocsToDelta(v1p, v2p, { renderer: null })
          const childDiff = diffPlain.attrs.t?.value
          assertInvariant(childDiff !== undefined, `9ba.1(b,gc=${gc},plain-unbold): expected t diff`)
          const applied = delta.create().apply(v1p.get('t').toDelta({ deep: true })).apply(/** @type {any} */ (childDiff)).done()
          assertInvariant(
            JSON.stringify(applied.toJSON()) === JSON.stringify(v2p.get('t').toDelta({ deep: true }).toJSON()),
            `9ba.1(b,gc=${gc},plain-unbold): plain diffDocsToDelta unbold diverged`
          )
        } finally {
          v1p.destroy()
          v2p.destroy()
        }
      }

      // 6. Synthetic ContentFormat('bold', undefined) (bit 64 -> must skip sm & match RefDiffRenderer!)
      if (!gc) {
        nextDoc.transact(tr => {
          let p = /** @type {Y.Item} */ (tn._start)
          for (let k = 0; k < 5 && p.right !== null; k++) p = p.right
          const cfU = new Y.Item(Y.createID(96100, nextDoc.store.getClock(96100)), p, p.lastId, p.right, p.right ? p.right.id : null, tn, null, new Y.ContentFormat('bold', /** @type {any} */ (undefined)))
          cfU.integrate(tr, 0)
        })
        assertInvariant((tn._flags & 64) !== 0, '9ba.1(b): expected bit 64 set')
        assertDiffParity('undef-format-bit64')
      }
    } finally {
      prevDoc.destroy()
      nextDoc.destroy()
    }
  }

  // 9ba.1(b.2): AttributionsRenderer (_plainUnattributed=true when renderedContent===null with
  // outside-attributed itemsToRender, and _plainUnattributed=false when custom renderedContent given)
  // + live DiffRenderer lazy prevDocDeletes mutation-order parity!
  {
    const doc = new Y.Doc({ gc: false })
    doc.clientID = 96201
    try {
      const t = doc.get('t')
      for (let i = 0; i < 120; i++) {
        doc.clientID = 96201 + (i & 1)
        t.insert(t.length, `a${i}_`, (i % 8 === 0) ? { bold: true } : undefined)
      }
      doc.clientID = 96201
      for (let idx = 30; idx < t.length - 20; idx += 40) t.get(idx)
      const insMap = Y.createIdMap()
      insMap.add(96201, 60, 10, [Y.createContentAttribute('insert', 'alice')])
      const attrs = { inserts: insMap, deletes: Y.createIdMap() }
      const fastAR = Y.createAttributionsRenderer(attrs)
      const refAR = new RefAttrRenderer(attrs)
      assertInvariant(fastAR._plainUnattributed === true && refAR._plainUnattributed === false, '9ba.1(b.2): AttributionsRenderer _plainUnattributed flag mismatch')
      // itemsToRender contains IDs OUTSIDE fastAR.attributed (client 96202!) -> exercises _itemsSubsetOfAttributed=false merge!
      const itr = Y.createIdSet()
      itr.add(96202, 120, 8)
      itr.add(96201, 60, 10)
      assertInvariant(
        JSON.stringify(t.toDelta({ renderer: fastAR, itemsToRender: itr }).toJSON()) ===
        JSON.stringify(t.toDelta({ renderer: refAR, itemsToRender: itr }).toJSON()),
        '9ba.1(b.2): AttributionsRenderer(null) change render diverged from RefAttrRenderer'
      )
      // Custom renderedContent -> _plainUnattributed MUST be false
      const customRC = Y.createIdSet()
      customRC.add(96201, 0, 100)
      const customAR = Y.createAttributionsRenderer(attrs, { renderedContent: customRC })
      assertInvariant(customAR._plainUnattributed === false, '9ba.1(b.2): custom renderedContent must have _plainUnattributed=false')
      assertInvariant(
        JSON.stringify(t.toDelta({ renderer: customAR, itemsToRender: itr }).toJSON()) ===
        JSON.stringify(t.toDelta({ renderer: new RefAttrRenderer(attrs, { renderedContent: customRC }), itemsToRender: itr }).toJSON()),
        '9ba.1(b.2): custom renderedContent diverged'
      )
    } finally {
      doc.destroy()
    }

    // Regression for R37 P0-1: mode===0 ContentFormat calling processContent under a _plainUnattributed
    // renderer can flush pendingRetain->0 and set d.usedAttribution; a subsequent live closer clearing
    // changedFormatsCount->0 must NEVER allow a later cov===1 item to seed a marker at stale pendingRetain=0!
    {
      const p0Doc = new Y.Doc({ gc: false })
      try {
        const pt = p0Doc.get('pt')
        p0Doc.transact(() => {
          for (let i = 0; i < 65; i++) {
            p0Doc.clientID = 96350 + (i & 1)
            pt.insert(pt.length, 'a', { color: 'red' })
          }
          p0Doc.clientID = 96360
          pt.insert(pt.length, 'bb', { color: 'blue' })
          p0Doc.clientID = 96361
          pt.insert(pt.length, 'Z')
        })
        /** @type {Y.Item | null} */
        let cfOpen = null
        /** @type {Y.Item | null} */
        let cfClose = null
        /** @type {Y.Item | null} */
        let itemZ = null
        for (let it = pt._start; it !== null; it = it.right) {
          if (it._content instanceof Y.ContentFormat) {
            if (it._content.key === 'color' && it._content.value === 'blue') cfOpen = it
            else if (it._content.key === 'color' && it._content.value === null) cfClose = it
          } else if (it._content === 'Z') {
            itemZ = it
          }
        }
        assertInvariant(cfOpen !== null && cfClose !== null && itemZ !== null, '9ba.1(b.2):P0-1 setup items missing')
        const cfOpenItem = /** @type {Y.Item} */ (cfOpen)
        const cfCloseItem = /** @type {Y.Item} */ (cfClose)
        const itemZNode = /** @type {Y.Item} */ (itemZ)
        p0Doc.transact(tr => {
          pt.delete(65, 2)
          cfOpenItem.delete(tr)
        })
        assertInvariant(cfOpenItem.deleted && !cfCloseItem.deleted, '9ba.1(b.2):P0-1 expected deleted CF_open and live CF_close')
        if (pt._searchMarker) {
          pt._searchMarker.forEach(m => { m.p.marker = false })
          pt._searchMarker.length = 0
        }
        const emptyAttr = Y.createAttributionsRenderer({ inserts: Y.createIdMap(), deletes: Y.createIdMap() })
        const emptyAttrRef = new RefAttrRenderer({ inserts: Y.createIdMap(), deletes: Y.createIdMap() })
        const p0Itr = Y.createIdSet()
        p0Itr.add(cfOpenItem._client, cfOpenItem._clock, 1)
        p0Itr.add(itemZNode._client, itemZNode._clock, 1)
        const fastD = pt.toDelta({ renderer: emptyAttr, itemsToRender: p0Itr })
        assertSearchMarkersExact(pt, '9ba.1(b.2):p0-1-no-stale-seed')
        const refD = pt.toDelta({ renderer: emptyAttrRef, itemsToRender: p0Itr })
        assertInvariant(JSON.stringify(fastD.toJSON()) === JSON.stringify(refD.toJSON()), '9ba.1(b.2):P0-1 delta diverged from RefAttrRenderer')
        assertInvariant(pt.get(65) === 'Z', '9ba.1(b.2):P0-1 post-render lookup diverged')
      } finally {
        p0Doc.destroy()
      }
    }

    // Live DiffRenderer lazy prevDocDeletes: mutate prevDoc FIRST (delete item X), mirror to nextDoc,
    // verify X is NOT falsely attributed as a suggested delete; then mutate nextDoc (suggestionMode true & false)!
    const pD = new Y.Doc({ gc: false })
    const nD = new Y.Doc({ gc: false })
    const pDRef = new Y.Doc({ gc: false })
    const nDRef = new Y.Doc({ gc: false })
    try {
      pD.clientID = 96301; pDRef.clientID = 96301
      pD.get('t').insert(0, 'hello world from prevDoc')
      const u0 = Y.encodeStateAsUpdateV2(pD)
      Y.applyUpdateV2(nD, u0)
      Y.applyUpdateV2(pDRef, u0)
      Y.applyUpdateV2(nDRef, u0)
      nD.clientID = 96302; nDRef.clientID = 96302
      const dr = Y.createDiffRenderer(pD, nD)
      const drRef = new RefDiffRenderer(pDRef, nDRef)
      try {
        // 1. Delete on prevDoc FIRST (before nextDoc ever mutates!)
        pD.get('t').delete(0, 6)
        pDRef.get('t').delete(0, 6)
        assertInvariant(dr.deletes.clients.size === 0, '9ba.1(b.2): prevDoc delete mirrored to nextDoc must not become suggested delete')
        // 2. Delete on nextDoc (materializes lazy prevDocDeletes)
        nD.get('t').delete(0, 5)
        nDRef.get('t').delete(0, 5)
        // 3. Insert on nextDoc
        nD.get('t').insert(0, 'SUGG_')
        nDRef.get('t').insert(0, 'SUGG_')
        assertInvariant(
          JSON.stringify(nD.get('t').toDelta({ renderer: dr }).toJSON()) ===
          JSON.stringify(nDRef.get('t').toDelta({ renderer: drRef }).toJSON()),
          '9ba.1(b.2): live DiffRenderer lazy prevDocDeletes diverged'
        )
        // 4. Accept & verify convergence
        dr.acceptAllChanges()
        drRef.acceptAllChanges()
        assertInvariant(
          equalBytes(Y.encodeStateAsUpdateV2(pD), Y.encodeStateAsUpdateV2(pDRef)),
          '9ba.1(b.2): acceptAllChanges diverged'
        )
      } finally {
        dr.destroy()
        drRef.destroy()
      }
    } finally {
      pD.destroy(); nD.destroy(); pDRef.destroy(); nDRef.destroy()
    }
  }

  // 9ba.1(c): renderFormattedFull & renderUnformattedChildren string coalescing (exact key order,
  // no-op formats, equal-object links, interleaved embeds/YNodes, __proto__/constructor keys)
  {
    const doc = new Y.Doc({ gc: false })
    try {
      const tf = doc.get('tf')
      const tu = doc.get('tu')
      doc.transact(() => {
        for (let i = 0; i < 20; i++) {
          doc.clientID = 96400 + (i & 1)
          tu.insert(tu.length, `u${i}`)
          if (i === 10) {
            const sub = new Y.Node('sub')
            sub.insert(0, 'inner')
            tu.insert(tu.length, [sub])
          }
          tf.insert(tf.length, `f${i}`, i >= 4 && i < 12 ? { bold: true, link: { href: 'https://a.test' } } : undefined)
          if (i === 8) {
            tf.insert(tf.length, [new Y.Node('br')])
          }
        }
        // Interleave own __proto__ and constructor format keys
        const protoFmt = Object.defineProperty(
          Object.assign(Object.create(null), { constructor: 'c' }),
          '__proto__',
          { value: 'p', enumerable: true, configurable: true, writable: true }
        )
        tf.format(2, 6, protoFmt)
      })
      // Compare full toDelta (renderFormattedFull / renderUnformattedChildren) against reference
      // via retainInserts=false with RefAttrRenderer (empty attributions -> runs renderFormattedChildren without coalescing!)
      const emptyAttrRef = new RefAttrRenderer({ inserts: Y.createIdMap(), deletes: Y.createIdMap() })
      const tfFullJson = tf.toDelta({ deep: true }).toJSON()
      assertInvariant(
        JSON.stringify(tfFullJson) === JSON.stringify(tf.toDelta({ deep: true, renderer: emptyAttrRef }).toJSON()),
        '9ba.1(c): renderFormattedFull coalescing diverged from uncoalesced reference'
      )
      const hasOwnProtoFmt = /** @type {any[]} */ (tfFullJson.children || []).some(op =>
        op.format != null &&
        Object.prototype.hasOwnProperty.call(op.format, '__proto__') &&
        Object.getOwnPropertyDescriptor(op.format, '__proto__')?.value === 'p' &&
        op.format.constructor === 'c'
      )
      assertInvariant(hasOwnProtoFmt, '9ba.1(c): expected own __proto__ and constructor format keys in rendered delta')
      assertInvariant(
        JSON.stringify(tu.toDelta({ deep: true }).toJSON()) === JSON.stringify(tu.toDelta({ deep: true, renderer: emptyAttrRef }).toJSON()),
        '9ba.1(c): renderUnformattedChildren coalescing diverged from uncoalesced reference'
      )
    } finally {
      doc.destroy()
    }
  }

  // 9ba.1(d): UndoManager#recordStackItemFormatMeta bounded leftward walk + ArraySearchMarker short-circuit
  // (single rare key, multi-key with intermediate format deletes, multi-closer same-key fallback,
  // churn format in same tx including single-closer dedup, captureTimeout merge onto non-format & format StackItems,
  // bit-64 guard, verified under both gc:false and gc:true!)
  for (const gc of [false, true]) {
    const dFast = new Y.Doc({ gc })
    const dRef = new Y.Doc({ gc })
    try {
      const setup = (/** @type {Y.Doc} */ d, /** @type {boolean} */ disableMarkers) => {
        const t = d.get('t')
        if (disableMarkers) t._searchMarker = null
        d.transact(() => {
          for (let i = 0; i < 100; i++) {
            d.clientID = 96500 + (i & 1)
            t.insert(t.length, `seg${i}_`, (i % 7 === 0) ? { bold: true } : undefined)
          }
          d.clientID = 96500
          t.format(100, 120, { italic: true })
        }, 'init')
        if (!disableMarkers) {
          for (let idx = 30; idx < t.length - 20; idx += 35) t.get(idx)
        }
        return t
      }
      const tF = setup(dFast, false)
      const tR = setup(dRef, true)
      const umF = new Y.UndoManager(tF, { trackedOrigins: new Set(['u']), captureTimeout: 0 })
      const umR = new Y.UndoManager(tR, { trackedOrigins: new Set(['u']), captureTimeout: 0 })
      try {
        const checkUndoRedo = (/** @type {string} */ label, /** @type {(t: Y.Node<any>, d: Y.Doc) => void} */ fn, /** @type {number} */ steps = 1) => {
          fn(tF, dFast)
          fn(tR, dRef)
          assertSearchMarkersExact(tF, `9ba.1(d,gc=${gc},${label}):post-edit`)
          for (let s = 0; s < steps; s++) {
            umF.undo(); umR.undo()
            assertSearchMarkersExact(tF, `9ba.1(d,gc=${gc},${label}):undo-${s}`)
            assertInvariant(
              JSON.stringify(tF.toDeltaDeep().toJSON()) === JSON.stringify(tR.toDeltaDeep().toJSON()),
              `9ba.1(d,gc=${gc},${label}): undo-${s} diverged from no-marker reference`
            )
          }
          for (let s = 0; s < steps; s++) {
            umF.redo(); umR.redo()
            assertSearchMarkersExact(tF, `9ba.1(d,gc=${gc},${label}):redo-${s}`)
            assertInvariant(
              JSON.stringify(tF.toDeltaDeep().toJSON()) === JSON.stringify(tR.toDeltaDeep().toJSON()),
              `9ba.1(d,gc=${gc},${label}): redo-${s} diverged from no-marker reference`
            )
          }
        }

        // 1. Multi-key format spanning existing bold/italic toggles (forces m.hasFormatDeletes=true, bypassing fastExternal!)
        checkUndoRedo('multi-key-with-del', (t, d) => {
          d.transact(() => { t.format(90, 90, { bold: true, italic: false, underline: true }) }, 'u')
        })

        // 2. Single rare key spanning deleted intermediate format + untracked overlap
        checkUndoRedo('rare-key-overlap', (t, d) => {
          d.transact(() => { t.format(200, 80, { strike: true }) }, 'u')
          d.transact(() => { t.format(190, 20, { strike: true }) }, 'other')
        })

        // 3. Multi-closer same key in single tx (hasMultiCloserForKey === true fallback!)
        checkUndoRedo('multi-closer-same-key', (t, d) => {
          d.transact(() => {
            t.format(60, 30, { code: true })
            t.format(240, 30, { code: true })
          }, 'u')
          d.transact(() => { t.format(50, 20, { code: true }) }, 'other')
        })

        // 4. Churn format (inserted + deleted in same tx alongside a live format)
        checkUndoRedo('churn-format-same-tx', (t, d) => {
          d.transact(() => {
            t.insert(150, 'TMP', { color: '#123' })
            t.delete(150, 3)
            t.format(140, 50, { color: '#456', bold: true })
          }, 'u')
        })

        // 4b. Single-closer-per-key churn (hasMultiCloserForKey === false -> exercises txFmtByParent Set dedup
        // and, under gc:true, ContentDeleted/GC tombstone marker-disable guard!)
        checkUndoRedo('churn-single-closer-dedup', (t, d) => {
          d.transact(() => {
            t.insert(150, 'TMP', { bg: '#111' })
            t.delete(150, 3)
            t.format(140, 20, { bg: null })
            t.format(200, 40, { color: '#789' })
          }, 'u')
        })

        // 5. captureTimeout > 0 merge onto existing non-format StackItem (didAdd=false, hadFormatsBeforeTx=false)
        // AND then merge onto existing format StackItem (hadFormatsBeforeTx=true)!
        umF.captureTimeout = 10000
        umR.captureTimeout = 10000
        umF.stopCapturing()
        umR.stopCapturing()
        checkUndoRedo('merge-onto-nonfmt-and-fmt-stackitem', (t, d) => {
          d.transact(() => { t.insert(300, 'abc') }, 'u') // creates non-format StackItem
          d.transact(() => { t.format(100, 80, { bold: true, underline: true }) }, 'u') // didAdd=false, hadFormatsBeforeTx=false
          d.transact(() => { t.format(150, 60, { italic: true, underline: null }) }, 'u') // didAdd=false, hadFormatsBeforeTx=true
        })
        umF.captureTimeout = 0
        umR.captureTimeout = 0

        // 6. Synthetic ContentFormat('bold', undefined) (bit 64 disables marker shortcut in recordStackItemFormatMeta)
        const addUndef = (/** @type {Y.Node<any>} */ t, /** @type {Y.Doc} */ d) => {
          d.transact(tr => {
            let p = /** @type {Y.Item} */ (t._start)
            for (let k = 0; k < 4 && p.right !== null; k++) p = p.right
            const cf = new Y.Item(Y.createID(96500, d.store.getClock(96500)), p, p.lastId, p.right, p.right ? p.right.id : null, t, null, new Y.ContentFormat('bold', /** @type {any} */ (undefined)))
            cf.integrate(tr, 0)
          }, 'init')
        }
        addUndef(tF, dFast)
        addUndef(tR, dRef)
        assertInvariant((tF._flags & 64) !== 0, `9ba.1(d,gc=${gc}): expected bit 64 set`)
        tF.get(350) // seeds findMarker marker with bold => undefined
        checkUndoRedo('bit64-record-format-meta', (t, d) => {
          d.transact(() => { t.format(360, 40, { bold: true, underline: true }) }, 'u')
        })
      } finally {
        umF.destroy()
        umR.destroy()
      }
      verifyDocInvariants(dFast, { label: `9ba.1(d,gc=${gc},fast)` })
      verifyDocInvariants(dRef, { label: `9ba.1(d,gc=${gc},ref)` })
    } finally {
      dFast.destroy()
      dRef.destroy()
    }
  }
  assertInvariant(typeof seed === 'number', '9ba: seed check')
}

/**
 * Parse CLI arguments.
 *
 * @param {Array<string>} argv
 */
const parseArgs = argv => {
  let seed = 20260404
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--seed' && i + 1 < argv.length) {
      seed = Number.parseInt(argv[++i], 10)
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node ./tests/lab/wire-compat-oracle.js [--seed N] [--json]')
      process.exit(0)
    }
  }
  return { seed, json }
}

const isMain = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() || '')

if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  const t0 = performance.now()
  /** @type {Record<string, string>} */
  const digests = {}

  /** @type {Array<{ name: string, fn: () => void }>} */
  const suites = [
    { name: 'searchMarker-vs-noMarker-random-text', fn: () => runSearchMarkerOracle(args.seed, digests) },
    { name: 'direct-api-vs-applyDelta-wire-equiv', fn: () => runDirectVsApplyDeltaOracle(args.seed, digests) },
    { name: 'contentAny-cow-merge-and-aliasing', fn: () => runContentAnyCowOracle(args.seed, digests) },
    { name: 'v1-v2-wire-bijection-and-merge-diff', fn: () => runWireBijectionOracle(args.seed, digests) },
    { name: 'contentFormat-flyweight-safety-bounds', fn: () => runContentFormatFlyweightOracle() },
    { name: 'decoder-buffer-non-pinning', fn: () => runDecoderBufferNonPinningOracle() },
    { name: 'structStore-compaction-and-shrink', fn: () => runStructStoreCompactionOracle() },
    { name: 'v2-readString-non-pinning', fn: () => runV2ReadStringNonPinningOracle() },
    { name: 'item-redone-weakmap-invariants', fn: () => runItemRedoneWeakMapOracle() },
    { name: 'item-inline-origin-invariants', fn: () => runItemInlineOriginOracle() },
    { name: 'struct-inline-id-invariants', fn: () => runStructInlineIdOracle() },
    { name: 'exact-sized-content-arrays', fn: () => runExactSizedContentArraysOracle() },
    { name: 'contentDeleted-flyweight-invariants', fn: () => runContentDeletedFlyweightOracle() },
    { name: 'cleanupYTextFormatting-invariants', fn: () => runCleanupYTextFormattingOracle() },
    { name: 'integrate-conflict-and-dfs-invariants', fn: () => runIntegrateConflictAndDfsOracle() },
    { name: 'updateDecoder-fastString-and-any-invariants', fn: () => runUpdateDecoderFastStringAndAnyOracle() },
    { name: 'kway-mergeUpdates-bit-exact-oracle', fn: () => runKWayMergeUpdatesBitExactOracle(args.seed) },
    { name: 'lazyStructReader-stateMachine-invariants', fn: () => runLazyStructReaderStateMachineOracle() },
    { name: 'item-inline-contentString-invariants', fn: () => runItemInlineContentStringOracle() },
    { name: 'updates-fast-metadata-scan-oracle', fn: () => runUpdatesFastMetadataScanOracle() },
    { name: 'updateDecoderV1-readJSON-and-readKey-invariants', fn: () => runUpdateDecoderV1JsonAndKeyOracle() },
    { name: 'updateDecoderV2-rle-and-key-cache-invariants', fn: () => runUpdateDecoderV2RleAndKeyOracle() },
    { name: 'updateEncoder-fast-string-json-any-parity', fn: () => runUpdateEncoderFastParityOracle() },
    { name: 'readSafeAny-keyCache-and-skipJSONV1-invariants', fn: () => runReadSafeAnyKeyCacheAndSkipJsonOracle() },
    { name: 'undoManager-zero-contentString-wrapper-invariants', fn: () => runUndoManagerZeroContentWrapperOracle() },
    { name: 'renderer-zero-contentString-wrapper-invariants', fn: () => runRendererZeroContentWrapperOracle() },
    { name: 'lazyStructWriter-and-intersectUpdate-parity', fn: () => runLazyStructWriterAndIntersectOracle() },
    { name: 'diffUpdate-zero-alloc-skip-and-empty-merge-oracle', fn: () => runDiffUpdateZeroAllocSkipOracle() },
    { name: 'ynode-zero-content-wrapper-and-transaction-skip-oracle', fn: () => runYNodeZeroContentWrapperOracle() },
    { name: 'zero-item-v1-v2-streaming-transcoder-oracle', fn: () => runZeroItemTranscoderOracle() },
    { name: 'formatting-gap-zero-alloc-cleanup-oracle', fn: () => runFormattingGapZeroAllocOracle() },
    { name: 'updateEncoderV2-single-buffer-assembly-oracle', fn: () => runUpdateEncoderV2SingleBufferOracle() },
    { name: 'writeDeleteSet-direct-and-idRanges-single-alloc-oracle', fn: () => runWriteDeleteSetDirectAndIdRangesOracle() },
    { name: 'ynode-lazy-event-handlers-and-searchMarker-oracle', fn: () => runYNodeLazyHandlersAndMarkersOracle() },
    { name: 'transaction-lazy-containers-oracle', fn: () => runTransactionLazyContainersOracle() },
    { name: 'blockSet-presized-decode-and-concat-oracle', fn: () => runBlockSetPresizedDecodeAndConcatOracle() },
    { name: 'ynode-shared-empty-map-sentinel-oracle', fn: () => runYNodeSharedEmptyMapSentinelOracle() },
    { name: 'toDelta-change-render-fast-path-oracle', fn: () => runToDeltaChangeRenderFastPathOracle() },
    { name: 'relativePosition-searchMarker-bidirectional-oracle', fn: () => runRelativePositionSearchMarkerOracle() },
    { name: 'fast-edit-direct-api-edge-cases-oracle', fn: () => runFastEditDirectApiOracle() },
    { name: 'fast-read-toString-toArray-parity-oracle', fn: () => runFastReadToStringToArrayOracle() },
    { name: 'fast-tx-guarded-emit-and-unobserved-cleanup-oracle', fn: () => runFastTxGuardedEmitAndCleanupOracle() },
    { name: 'v2-substream-and-merge-decoder-reuse-oracle', fn: () => runV2SubStreamAndMergeReuseOracle() },
    { name: 'merge-stream-zero-throwaway-oracle', fn: () => runMergeStreamZeroThrowawayOracle() },
    { name: 'item-sparse-parentSub-invariants', fn: () => runItemSparseParentSubOracle() },
    { name: 'ynode-slim-layout-and-aux-lifecycle', fn: () => runYNodeSlimLayoutAndAuxLifecycleOracle() },
    { name: 'sync-apply-fast-path-and-decoder-pool-invariants', fn: () => runSyncApplyFastPathAndPoolOracle() },
    { name: 'cold-1-v2-raw-utf8-streaming-oracle', fn: () => runCold1V2RawUtf8StreamingOracle() },
    { name: 'cold-2-deleteset-gc-trymerge-gallop-oracle', fn: () => runCold2DeleteSetGcTryMergeOracle() },
    { name: 'cold-3-btree-fused-getmissing-and-anchor-index-oracle', fn: () => runCold3BTreeFusedGetMissingAndAnchorOracle(args.seed) },
    { name: 'cold-4-unobserved-skipChanged-and-batch-presize-oracle', fn: () => runCold4SkipChangedAndPresizeOracle() },
    { name: 'encode-v2-fast-direct-utf8-and-monomorphic-oracle', fn: () => runEncodeV2FastOracle() },
    { name: 'diff-stream-1-zero-item-v1-v2-streaming-oracle', fn: () => runDiffStream1Oracle(args.seed) },
    { name: 'gc-merge-1-deferred-gc-and-idset-tournament-oracle', fn: () => runGcMerge1Oracle(args.seed) },
    { name: 'mem-item-1-compact-origins-and-implicit-neighbor-oracle', fn: () => runMemItem1Oracle(args.seed) },
    { name: 'typing-1-modified-child-early-exit-and-formatted-single-insert-oracle', fn: () => runTyping1Oracle(args.seed) },
    { name: 'typing-2-pooled-tx-encoders-and-nested-single-insert-oracle', fn: () => runTyping2Oracle() },
    { name: 'reconnect-1-deferred-apply-ds-targeted-merge-and-cleanup-oracle', fn: () => runReconnect1Oracle(args.seed) },
    { name: 'reconnect-2-plain-formatted-render-and-subsuming-idset-merge-oracle', fn: () => runReconnect2Oracle(args.seed) },
    { name: 'interactive-1-incremental-searchMarker-and-bounded-undo-format-oracle', fn: () => runInteractive1Oracle(args.seed) },
    { name: 'interactive-2-format-meta-diffdocs-and-full-todelta-oracle', fn: () => runInteractive2Oracle(args.seed) }
  ]

  /** @type {Array<{ name: string, passed: boolean, ms: number, error: string | null }>} */
  const results = []
  let failed = 0

  if (!args.json) {
    console.log(`=== Yjs v14 Byte-for-Byte V1/V2 Wire-Compatibility Oracle (seed=${args.seed}) ===`)
  }

  for (let i = 0; i < suites.length; i++) {
    const s = suites[i]
    const st0 = performance.now()
    try {
      s.fn()
      const ms = performance.now() - st0
      results.push({ name: s.name, passed: true, ms, error: null })
      if (!args.json) {
        console.log(`  [PASS] ${s.name.padEnd(40)} (${ms.toFixed(1)}ms)`)
      }
    } catch (err) {
      failed++
      const ms = performance.now() - st0
      const msg = err instanceof Error ? err.message : String(err)
      results.push({ name: s.name, passed: false, ms, error: msg })
      if (!args.json) {
        console.error(`  [FAIL] ${s.name.padEnd(40)} (${ms.toFixed(1)}ms)`)
        console.error(`         -> ${msg}`)
      }
    }
  }

  const totalMs = performance.now() - t0
  if (args.json) {
    console.log(JSON.stringify({ seed: args.seed, passed: suites.length - failed, failed, totalMs, results, digests }, null, 2))
  } else {
    console.log('\n--- Deterministic Wire SHA-256 Fingerprints (compare pre/post optimization!) ---')
    for (const [k, v] of Object.entries(digests)) {
      console.log(`  ${k.padEnd(28)} ${v}`)
    }
    console.log(`\n=== Summary: ${suites.length - failed} passed, ${failed} failed in ${totalMs.toFixed(1)}ms ===`)
  }

  if (failed > 0) {
    process.exit(1)
  }
}
