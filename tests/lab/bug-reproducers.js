import * as Y from '../../src/index.js'
import { writeStructsFromIdSet } from '../../src/utils/encoding-helpers.js'
import { iterateStructsByIdSetWithoutSplits } from '../../src/utils/ids.js'
import { iterateStructsWithoutSplits, tryGc } from '../../src/utils/transaction-helpers.js'
import { BlockSet } from '../../src/utils/BlockSet.js'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as delta from 'lib0/delta'
import * as dpos from 'lib0/delta/position'
import { assertInvariant, compareStructStores, deepEqualValues, equalBytes, InvariantError, verifyDocInvariants } from './invariants.js'

/**
 * @typedef {{
 *   id: string,
 *   title: string,
 *   targetPr: string,
 *   run: () => void
 * }} BugReproducer
 */

/**
 * Read observer listener count for an event name on a Doc.
 *
 * @param {Doc} doc
 * @param {string} eventName
 * @return {number}
 */
const observerCount = (doc, eventName) => {
  const set = doc._observers.get(eventName)
  return set === undefined ? 0 : set.size
}

/** @type {Array<BugReproducer>} */
export const REPRODUCERS = [
  {
    id: 'BUG-1a',
    title: 'UndoManager followRedone over-deletes merged untracked text',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const ytext = doc.get('text')
      const um = new Y.UndoManager(ytext, { captureTimeout: 0 })
      try {
        // Tx1 (tracked): S1.inserts = (1, 0..5) 'hello'
        ytext.insert(0, 'hello')
        um.stopCapturing()
        // Tx2 (untracked, same client): 'world' merges into single Item(1, 0..10, 'helloworld')
        doc.transact(() => {
          ytext.insert(5, 'world')
        }, 'untracked')
        assertInvariant(ytext.toString() === 'helloworld', `Expected 'helloworld', got '${ytext.toString()}'`)
        // Tx3 (tracked): deletes entire merged Item(1, 0..10) -> S2.deletes = (1, 0..10)
        ytext.delete(0, 10)
        um.stopCapturing()
        // First undo (S2): recreates Item(1, 10..20, 'helloworld') and sets (1,0..10).redone = (1,10)
        um.undo()
        assertInvariant(ytext.toString() === 'helloworld', `Expected 'helloworld' after undo S2, got '${ytext.toString()}'`)
        // Second undo (S1): must undo ONLY (1, 0..5) 'hello', preserving untracked 'world'
        um.undo()
        assertInvariant(
          ytext.toString() === 'world',
          `BUG-1a: UndoManager over-deleted untracked text! Expected 'world', got '${ytext.toString()}'`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-1a' })
      } finally {
        um.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-1b',
    title: 'UndoManager followRedone under-deletes when redone item was split',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const ytext = doc.get('text')
      const um = new Y.UndoManager(ytext, { captureTimeout: 0 })
      try {
        ytext.insert(0, 'ab')
        um.stopCapturing()
        ytext.delete(0, 2)
        um.stopCapturing()
        // Restore 'ab' -> sets (1,0..2).redone = (1,2)
        um.undo()
        assertInvariant(ytext.toString() === 'ab', `Expected 'ab' after first undo, got '${ytext.toString()}'`)
        // Untracked insert 'Z' in the middle splits redone Item(1,2,'ab') into 'a' + 'Z' + 'b'
        doc.transact(() => {
          ytext.insert(1, 'Z')
        }, 'untracked')
        assertInvariant(ytext.toString() === 'aZb', `Expected 'aZb', got '${ytext.toString()}'`)
        // Undoing the original 'ab' insert must delete BOTH 'a' and 'b', leaving only 'Z'
        um.undo()
        assertInvariant(
          ytext.toString() === 'Z',
          `BUG-1b: UndoManager under-deleted split redone item! Expected 'Z', got '${ytext.toString()}'`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-1b' })
      } finally {
        um.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-2',
    title: 'UndoManager + gc:true ancestor keep clobbering via clear(false, true)',
    targetPr: 'PR #2',
    run: () => {
      const doc1 = new Y.Doc({ gc: true })
      doc1.clientID = 1
      const doc2 = new Y.Doc({ gc: true })
      doc2.clientID = 2
      const root1 = doc1.get('root')
      const child1 = new Y.Node()
      root1.insert(0, [child1])
      child1.insert(0, 'keep-me')
      Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))

      const keepMeItem = child1._start
      if (keepMeItem === null) throw new InvariantError('Expected child1._start item')
      const keepMeId = Y.createID(keepMeItem.id.client, keepMeItem.id.clock)
      const childWrapperItem = child1._item
      if (childWrapperItem === null) throw new InvariantError('Expected child1._item wrapper')

      const um = new Y.UndoManager(root1, { captureTimeout: 0 })
      try {
        // Delete 'keep-me' -> undoStack[0] holds its deletion and marks child1._item.keep = true
        child1.delete(0, 7)
        um.stopCapturing()
        // Insert 'temp' -> undoStack[1]
        child1.insert(0, 'temp')
        um.stopCapturing()
        // Undo 'temp' insert -> redoStack[0].deletes contains 'temp' inside child1
        um.undo()
        assertInvariant(um.undoStack.length === 1 && um.redoStack.length === 1, 'Expected 1 undo and 1 redo item')
        // Clearing ONLY redoStack must NOT clobber ancestor child1._item.keep needed by undoStack[0]
        um.clear(false, true)
        assertInvariant(
          childWrapperItem.keep === true,
          'BUG-2: clear(false, true) clobbered ancestor child1._item.keep to false while undoStack still needs it'
        )
        // Remote peer deletes child1 and syncs under gc:true
        doc2.get('root').delete(0, 1)
        Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2, Y.encodeStateVector(doc1)))
        const storedAfterGc = doc1.store.get(keepMeId)
        assertInvariant(
          storedAfterGc instanceof Y.Item && !(storedAfterGc.content instanceof Y.ContentDeleted),
          `BUG-2: kept child tombstone was destroyed by GC (${storedAfterGc.constructor.name})`
        )
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-2' })
      } finally {
        um.destroy()
        doc1.destroy()
        doc2.destroy()
      }
    }
  },
  {
    id: 'BUG-3',
    title: 'delete(0, 1) on empty Y.Node crashes deleteText with TypeError',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc()
      const ytext = doc.get('text')
      try {
        /** @type {unknown} */
        let caught = null
        try {
          ytext.delete(0, 1)
        } catch (err) {
          caught = err
        }
        assertInvariant(
          !(caught instanceof TypeError),
          `BUG-3: delete(0, 1) on empty Y.Node threw null-dereference TypeError: ${String(caught)}`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-3' })
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-4',
    title: 'undoContentIds leaks permanent UndoManager listeners on ydoc',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      try {
        doc.get('text').insert(0, 'hello')
        const cids = Y.createContentIdsFromDoc(doc, true)
        const beforeAfterTr = observerCount(doc, 'afterTransaction')
        const beforeDestroy = observerCount(doc, 'destroy')

        Y.undoContentIds(doc, cids)
        doc.get('text').insert(0, 'world')
        Y.undoContentIds(doc, Y.createContentIdsFromDoc(doc, true))

        const afterAfterTr = observerCount(doc, 'afterTransaction')
        const afterDestroy = observerCount(doc, 'destroy')
        assertInvariant(
          afterAfterTr === beforeAfterTr && afterDestroy === beforeDestroy,
          `BUG-4: undoContentIds leaked listeners (afterTransaction: ${beforeAfterTr}->${afterAfterTr}, destroy: ${beforeDestroy}->${afterDestroy})`
        )
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-5',
    title: 'redoItem crashes when redone parent target was deleted and GCd',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: true })
      doc.clientID = 1
      const root = doc.get('root')
      const child = new Y.Node()
      root.insert(0, [child])
      child.setAttr('k', 'v1')

      const um1 = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['o1']) })
      const um2 = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['o2']) })
      try {
        // o1 deletes map attr 'k' inside child
        doc.transact(() => {
          child.deleteAttr('k')
        }, 'o1')
        // o2 deletes child, undoes (creates child2 with child._item.redone = child2._item.id), then redoes (deletes child2)
        doc.transact(() => {
          root.delete(0, 1)
        }, 'o2')
        um2.undo()
        um2.redo()
        // Clearing um2 releases child2._item.keep -> retroactive GC replaces child2._item.content with ContentDeleted
        um2.clear(true, true)
        Y.gcIdSet(doc, Y.createDeleteSetFromStructStore(doc.store))

        // Now um1.undo() follows child._item.redone -> child2._item (deleted & ContentDeleted!)
        // Must NOT throw TypeError (e.g. reading '_map' on undefined) or corrupt invariants
        try {
          um1.undo()
        } catch (err) {
          assertInvariant(false, `BUG-5: redoItem crashed on GCd/deleted redone parent: ${String(err)}`)
        }
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-5' })
      } finally {
        um1.destroy()
        um2.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-6',
    title: 'UndoManager permanently leaks keep=true after destroy() and redoItem()',
    targetPr: 'PR #2',
    run: () => {
      // Part A: um.destroy() without prior clear() leaves deleted items permanently keep=true
      const docA = new Y.Doc({ gc: true })
      docA.clientID = 1
      const textA = docA.get('text')
      const umA = new Y.UndoManager(textA, { captureTimeout: 0 })
      try {
        textA.insert(0, 'leakA')
        umA.stopCapturing()
        textA.delete(0, 5)
        umA.destroy()
        let keptAfterDestroy = 0
        for (const structs of docA.store.clients.values()) {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (s instanceof Y.Item && s.keep) keptAfterDestroy++
          }
        }
        assertInvariant(
          keptAfterDestroy === 0,
          `BUG-6(A): um.destroy() left ${keptAfterDestroy} item(s) permanently keep=true`
        )
      } finally {
        docA.destroy()
      }

      // Part B: redoItem() sets keep=true on live redoneItem which even clear()+destroy() never releases
      const docB = new Y.Doc({ gc: true })
      docB.clientID = 1
      const textB = docB.get('text')
      const umB = new Y.UndoManager(textB, { captureTimeout: 0 })
      try {
        textB.insert(0, 'leakB')
        umB.stopCapturing()
        textB.delete(0, 5)
        umB.stopCapturing()
        umB.undo()
        umB.clear(true, true)
        umB.destroy()
        // Delete redone text under gc:true -> must be GC'd into ContentDeleted, not pinned forever
        textB.delete(0, 5)
        let keptRedone = 0
        for (const structs of docB.store.clients.values()) {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (s instanceof Y.Item && s.keep) keptRedone++
          }
        }
        assertInvariant(
          keptRedone === 0,
          `BUG-6(B): redoItem() left ${keptRedone} redone item(s) permanently keep=true after clear()+destroy()+delete`
        )
      } finally {
        docB.destroy()
      }
    }
  },
  {
    id: 'BUG-7',
    title: 'gcIdSet crashes on unknown client or out-of-range clock',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      try {
        doc.get('text').insert(0, 'hello')
        doc.get('text').delete(0, 5)

        const unknownClientIds = Y.createIdSet()
        unknownClientIds.add(999999, 0, 5)
        try {
          Y.gcIdSet(doc, unknownClientIds)
        } catch (err) {
          assertInvariant(false, `BUG-7: gcIdSet crashed on unknown client: ${String(err)}`)
        }

        const oobClockIds = Y.createIdSet()
        oobClockIds.add(1, 500, 10)
        try {
          Y.gcIdSet(doc, oobClockIds)
        } catch (err) {
          assertInvariant(false, `BUG-7: gcIdSet crashed on out-of-range clock: ${String(err)}`)
        }

        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-7' })
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-8',
    title: 'Regression (PR #1): applyDeleteSet partial-Skip overlap puts only [7,10) in pendingDs',
    targetPr: 'PR #1',
    run: () => {
      const src = new Y.Doc({ gc: false })
      src.clientID = 42
      const dst = new Y.Doc({ gc: false })
      dst.clientID = 1
      try {
        // Produce clock 0..10 on 'other' and independent clock 10..15 on 'text'
        src.get('other').insert(0, '0123456789')
        src.get('text').insert(0, 'abcde')
        const fullUpdate = Y.encodeStateAsUpdate(src)

        // Build state vector { 42: 10 } so diffUpdate yields only clock [10, 15)
        const svEnc = encoding.createEncoder()
        encoding.writeVarUint(svEnc, 1)
        encoding.writeVarUint(svEnc, 42)
        encoding.writeVarUint(svEnc, 10)
        const tailUpdate = Y.diffUpdate(fullUpdate, encoding.toUint8Array(svEnc))

        // Applying tailUpdate creates [Skip(42, 0, len=10), Item(42, 10, len=5, 'abcde')]
        Y.applyUpdate(dst, tailUpdate)
        assertInvariant(dst.store.skips.covers(42, 0, 10), 'Expected Skip [0, 10) for client 42')
        assertInvariant(dst.get('text').toString() === 'abcde', 'Expected tail text "abcde"')

        // Craft a V1 delete-only update deleting [7, 15) (clock=7, len=8) across Skip + Item boundary
        const delEnc = encoding.createEncoder()
        encoding.writeVarUint(delEnc, 0) // 0 structs
        encoding.writeVarUint(delEnc, 1) // 1 client in deleteSet
        encoding.writeVarUint(delEnc, 42) // client 42
        encoding.writeVarUint(delEnc, 1) // 1 delete range
        encoding.writeVarUint(delEnc, 7) // clock = 7
        encoding.writeVarUint(delEnc, 8) // len = 8 -> [7, 15)
        Y.applyUpdate(dst, encoding.toUint8Array(delEnc))

        // [10, 15) must already be deleted; pendingDs must hold ONLY [7, 10), NOT [7, 15)!
        assertInvariant(dst.get('text').length === 0, 'Expected Item [10, 15) to be deleted')
        const pendingDs = dst.store.pendingDs
        if (pendingDs === null) throw new InvariantError('Expected pendingDs for unapplied Skip overlap [7, 10)')
        const decodedPending = Y.decodeUpdateV2(pendingDs).ds
        const ranges = decodedPending.clients.get(42)?.getIds() ?? []
        assertInvariant(
          ranges.length === 1 && ranges[0].clock === 7 && ranges[0].len === 3,
          `BUG-8: pendingDs should contain only [7, 10), got ${JSON.stringify(ranges)}`
        )
        assertInvariant(
          !decodedPending.intersects(42, 10, 5),
          'BUG-8: pendingDs erroneously included already-deleted range [10, 15)'
        )

        // Applying fullUpdate fills [0, 10) and drains pendingDs cleanly
        Y.applyUpdate(dst, fullUpdate)
        assertInvariant(dst.store.pendingDs === null, 'Expected pendingDs === null after healing Skip')
        assertInvariant(dst.get('other').toString() === '0123456', `Expected '0123456', got '${dst.get('other').toString()}'`)
        verifyDocInvariants(dst, { expectNoPending: true, label: 'BUG-8' })
      } finally {
        src.destroy()
        dst.destroy()
      }
    }
  },
  {
    id: 'BUG-PENDING-STUCK',
    title: 'integrateStructs addStackToRestSS head-of-line blocks independent later structs of same client, breaking partial commutativity & duplicate replay idempotency',
    targetPr: 'PR #2',
    run: () => {
      const src = new Y.Doc({ gc: false })
      src.clientID = 1
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const updates = []
      src.on('update', u => {
        updates.push(u)
      })
      const m = src.get('map')
      const sub1 = new Y.Node()
      m.setAttr('a', sub1) // updates[0]: clock 0 (sub1)
      sub1.insert(0, [100]) // updates[1]: clock 1 (parent = ID(1, 0))
      const sub2 = new Y.Node()
      m.setAttr('b', sub2) // updates[2]: clock 2 (sub2, root 'map')
      sub2.insert(0, [200]) // updates[3]: clock 3 (parent = ID(1, 2))

      const doc1 = new Y.Doc({ gc: false })
      const doc2 = new Y.Doc({ gc: false })
      try {
        // Apply same partial update set {u1, u2, u3} (missing u0) in two different orders:
        // doc1: u1 -> u3 -> u2 (u3 merges behind blocked u1 in pendingStructs; retry HOL-blocks u3!)
        Y.applyUpdate(doc1, updates[1])
        Y.applyUpdate(doc1, updates[3])
        Y.applyUpdate(doc1, updates[2])

        // doc2: u1 -> u2 -> u3 (u2 integrates first, so u3 integrates immediately!)
        Y.applyUpdate(doc2, updates[1])
        Y.applyUpdate(doc2, updates[2])
        Y.applyUpdate(doc2, updates[3])

        const json1BeforeDup = JSON.stringify(doc1.get('map').toJSON())
        const json2 = JSON.stringify(doc2.get('map').toJSON())

        // Replaying already-received updates[3] onto doc1 must be strictly idempotent
        Y.applyUpdate(doc1, updates[3])
        const json1AfterDup = JSON.stringify(doc1.get('map').toJSON())

        assertInvariant(
          json1BeforeDup === json2,
          `BUG-PENDING-STUCK (commutativity): {u1,u3,u2} diverged from {u1,u2,u3}: doc1=${json1BeforeDup} vs doc2=${json2}`
        )
        assertInvariant(
          json1BeforeDup === json1AfterDup,
          `BUG-PENDING-STUCK (idempotency): duplicate applyUpdate(u3) mutated doc1 from ${json1BeforeDup} to ${json1AfterDup}`
        )
        verifyDocInvariants(doc1, { expectNoPending: false, label: 'BUG-PENDING-STUCK:doc1' })
        verifyDocInvariants(doc2, { expectNoPending: false, label: 'BUG-PENDING-STUCK:doc2' })
      } finally {
        src.destroy()
        doc1.destroy()
        doc2.destroy()
      }
    }
  },
  {
    id: 'ID-COPY-1',
    title: 'IdRanges.copy() fails to set cpy._lastIsUsed=true, aliasing mutations back to source IdSet',
    targetPr: 'PR #2',
    run: () => {
      const src = Y.createIdSet()
      src.add(1, 0, 5)
      const dest = Y.createIdSet()
      // insertIntoIdSet clones src's IdRanges via srcRanges.copy() when client 1 is absent in dest
      Y.insertIntoIdSet(dest, src)
      // Extending dest's contiguous last range must NOT mutate src's IdRange in place!
      dest.add(1, 5, 3)
      const srcRanges = src.clients.get(1)?.getIds() ?? []
      assertInvariant(
        srcRanges.length === 1 && srcRanges[0].clock === 0 && srcRanges[0].len === 5 && !src.has(1, 5),
        `ID-COPY-1: mutating copied IdSet aliased back into source IdSet (src range len=${srcRanges[0]?.len}, expected 5)`
      )
    }
  },
  {
    id: 'BUG-11',
    title: 'Item.mergeWith searchMarker BIT4 clear / duplicate marker corruption',
    targetPr: 'PR #2',
    run: () => {
      // Sub-case A: marker reassigned from right -> left during mergeWith fails to set left.marker (BIT4)
      const doc1 = new Y.Doc({ gc: false })
      doc1.clientID = 1
      const doc2 = new Y.Doc({ gc: false })
      doc2.clientID = 2
      try {
        doc2.get('array').insert(0, [0])
        Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2))
        const arr1 = doc1.get('array')
        arr1.insert(1, [10])
        arr1.delete(1, 1) // Item(1, 0) deleted
        arr1.insert(1, [20]) // Item(1, 1) alive
        Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1, Y.encodeStateVector(doc2)))
        doc2.get('array').insert(2, [99]) // Item(2, 1) alive at index 2
        Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2, Y.encodeStateVector(doc1)))

        // Place marker m0 on Item(1, 0) (via findMarker walk-left) and marker m1 on Item(2, 1)
        assertInvariant(arr1.get(1) === 20, 'Expected 20 at index 1')
        assertInvariant(arr1.get(2) === 99, 'Expected 99 at index 2')

        // Delete Item(2, 1) then insert at index 2 -> updateMarkerChanges shifts m1 left onto Item(1, 1)
        arr1.delete(2, 1)
        arr1.insert(2, [30])
        // Delete Item(1, 1) -> tryMerge executes Item(1, 0).mergeWith(Item(1, 1))
        arr1.delete(1, 1)

        const markers = arr1._searchMarker
        if (markers === null) throw new InvariantError('Expected searchMarker array')
        /** @type {Set<Item>} */
        const seenTargets = new Set()
        for (let i = 0; i < markers.length; i++) {
          const m = markers[i]
          assertInvariant(
            m.p.marker === true,
            `BUG-11: searchMarker[${i}] target (${m.p.id.client},${m.p.id.clock}) has marker BIT4 === false after mergeWith`
          )
          assertInvariant(
            !seenTargets.has(m.p),
            `BUG-11: duplicate searchMarkers pointing to the same Item (${m.p.id.client},${m.p.id.clock}) after mergeWith`
          )
          seenTargets.add(m.p)
        }
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-11' })
      } finally {
        doc1.destroy()
        doc2.destroy()
      }
    }
  },
  {
    id: 'BUG-13-STACK',
    title: 'Deleting deeply nested Y.Node chain (depth 12000) under gc:true overflows call stack in ContentType.delete/gc',
    targetPr: 'PR #2',
    run: () => {
      const depth = 12000
      const doc = new Y.Doc({ gc: true })
      doc.clientID = 1
      try {
        doc.transact(() => {
          let cur = doc.get('root')
          for (let i = 0; i < depth; i++) {
            const child = new Y.Node()
            cur.insert(0, [child])
            cur = child
          }
        })
        assertInvariant(doc.get('root').length === 1, 'Expected root child before delete')
        // Deleting the top-level nested node under gc:true must NOT trigger RangeError stack overflow
        try {
          doc.get('root').delete(0, 1)
        } catch (err) {
          assertInvariant(false, `BUG-13-STACK: deleting depth-${depth} Y.Node chain threw ${String(err)}`)
        }
        assertInvariant(doc.get('root').length === 0, 'Expected empty root after delete')
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-13-STACK' })
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'TX-1',
    title: 'Throwing once in beforeTransaction permanently bricks Doc',
    targetPr: 'PR #3',
    run: () => {
      const doc = new Y.Doc()
      doc.clientID = 1
      try {
        let shouldThrow = true
        doc.on('beforeTransaction', () => {
          if (shouldThrow) {
            shouldThrow = false
            throw new Error('boom-beforeTransaction')
          }
        })
        let updateCount = 0
        doc.on('update', () => {
          updateCount++
        })

        let threw = false
        try {
          doc.get('text').insert(0, 'first')
        } catch (_err) {
          threw = true
        }
        assertInvariant(threw, 'Expected beforeTransaction listener error to propagate')

        // Subsequent transactions must recover cleanly and fire update/observer events!
        doc.get('text').insert(0, 'second')
        assertInvariant(
          doc._transaction === null && doc._transactionCleanups.length === 0,
          `TX-1: Doc stuck in dirty transaction state (_transaction=${String(doc._transaction !== null)}, cleanups=${doc._transactionCleanups.length})`
        )
        assertInvariant(
          updateCount >= 1,
          `TX-1: Doc permanently bricked after beforeTransaction throw (updateCount=${updateCount}, expected >= 1)`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'TX-1' })
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'TX-2',
    title: 'Throwing once in update listener permanently bricks Doc',
    targetPr: 'PR #3',
    run: () => {
      const doc = new Y.Doc()
      doc.clientID = 1
      try {
        let shouldThrow = true
        let healthyUpdates = 0
        doc.on('update', () => {
          if (shouldThrow) {
            shouldThrow = false
            throw new Error('boom-update')
          }
          healthyUpdates++
        })

        let threw = false
        try {
          doc.get('text').insert(0, 'first')
        } catch (_err) {
          threw = true
        }
        assertInvariant(threw, 'Expected update listener error to propagate')

        // Subsequent transactions must still execute cleanupTransactions and emit update!
        doc.get('text').insert(doc.get('text').length, 'second')
        assertInvariant(
          doc._transactionCleanups.length === 0,
          `TX-2: _transactionCleanups leaked (${doc._transactionCleanups.length} stuck entries)`
        )
        assertInvariant(
          healthyUpdates >= 1,
          `TX-2: Doc permanently bricked after update listener throw (healthyUpdates=${healthyUpdates}, expected >= 1)`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'TX-2' })
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'DOC-1',
    title: 'Deleting subdoc under gc:true / parentDoc.destroy() corrupts ContentDeleted & leaks zombie subdocs',
    targetPr: 'PR #3',
    run: () => {
      // Part A: Deleting a subdoc under gc:true must not mutate ContentDeleted with .doc
      const parent1 = new Y.Doc({ gc: true })
      parent1.clientID = 1
      const sub1 = new Y.Doc({ guid: 'doc1-sub-gc' })
      try {
        parent1.get('arr').insert(0, [sub1])
        const subItem = parent1.get('arr')._start
        if (subItem === null) throw new InvariantError('Expected subdoc item')
        parent1.get('arr').delete(0, 1)
        assertInvariant(
          subItem.content instanceof Y.ContentDeleted,
          `Expected ContentDeleted after GC, got ${subItem.content.constructor.name}`
        )
        assertInvariant(
          !Object.prototype.hasOwnProperty.call(subItem.content, 'doc'),
          'DOC-1: subdoc.destroy() corrupted ContentDeleted by assigning .doc property onto it'
        )
        assertInvariant(
          parent1.subdocs.size === 0,
          `DOC-1: parent1.subdocs still has ${parent1.subdocs.size} subdoc(s) after delete`
        )
      } finally {
        parent1.destroy()
      }

      // Part B: parent.destroy() must not recreate and re-insert zombie subdocs into parent.subdocs
      const parent2 = new Y.Doc({ gc: true })
      parent2.clientID = 2
      const sub2 = new Y.Doc({ guid: 'doc1-sub-destroy' })
      parent2.get('arr').insert(0, [sub2])
      parent2.destroy()
      assertInvariant(
        parent2.subdocs.size === 0,
        `DOC-1: parent2.destroy() leaked ${parent2.subdocs.size} zombie subdoc(s) back into parent2.subdocs`
      )
    }
  },
  {
    id: 'R-1',
    title: 'diffDocsToDelta(v1, v2) leaks live DiffRenderer and replicates future v1 edits into v2',
    targetPr: 'PR #5',
    run: () => {
      const v1 = new Y.Doc({ gc: false })
      v1.clientID = 1
      v1.get('text').insert(0, 'hello')
      const v2 = Y.cloneDoc(v1, { gc: false })
      v2.clientID = 2
      v2.get('text').insert(5, ' world')
      try {
        const beforeV1UpdateObs = observerCount(v1, 'update')
        const d = Y.diffDocsToDelta(v1, v2)
        assertInvariant(!d.isEmpty(), 'Expected non-empty diff delta')

        // Subsequent edits to v1 MUST NOT leak into v2 via a dangling DiffRenderer!
        v1.get('text').insert(0, 'LEAKED_')
        assertInvariant(
          v2.get('text').toString() === 'hello world',
          `R-1: diffDocsToDelta leaked live DiffRenderer; v1 edit mutated v2 to '${v2.get('text').toString()}'`
        )
        const afterV1UpdateObs = observerCount(v1, 'update')
        assertInvariant(
          afterV1UpdateObs === beforeV1UpdateObs,
          `R-1: diffDocsToDelta leaked update observer on v1 (${beforeV1UpdateObs}->${afterV1UpdateObs})`
        )
      } finally {
        v1.destroy()
        v2.destroy()
      }
    }
  },
  {
    id: 'R-2',
    title: 'DiffRenderer.readContent mutates live AttrRange.len causing data loss on subsequent renders',
    targetPr: 'PR #5',
    run: () => {
      const base = new Y.Doc({ gc: false })
      base.clientID = 1
      base.get('text').insert(0, 'ab')

      const prevDoc = new Y.Doc({ gc: false })
      prevDoc.clientID = 2
      Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(base))
      // Split client 1's Item(1,0,'ab',len=2) in prevDoc into 'a'(len=1) + 'X' + 'b'(len=1)
      prevDoc.get('text').insert(1, 'X')

      const nextDoc = new Y.Doc({ gc: true })
      nextDoc.clientID = 3
      Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(base))
      // Delete 'ab' as one contiguous ContentDeleted(len=2) in nextDoc
      nextDoc.get('text').delete(0, 2)

      const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
      try {
        const firstRender = nextDoc.get('text').toDelta({ renderer }).toJSON()
        const secondRender = nextDoc.get('text').toDelta({ renderer }).toJSON()

        const delRanges = renderer.deletes.clients.get(1)?.getIds() ?? []
        const totalDelLen = delRanges.reduce((sum, r) => sum + r.len, 0)
        assertInvariant(
          totalDelLen === 2,
          `R-2: DiffRenderer.readContent mutated live AttrRange.len in renderer.deletes (totalLen=${totalDelLen}, expected 2)`
        )
        assertInvariant(
          JSON.stringify(firstRender) === JSON.stringify(secondRender),
          `R-2: Second render diverged from first render due to live AttrRange mutation:\n  1st: ${JSON.stringify(firstRender)}\n  2nd: ${JSON.stringify(secondRender)}`
        )
      } finally {
        renderer.destroy()
        base.destroy()
        prevDoc.destroy()
        nextDoc.destroy()
      }
    }
  },
  {
    id: 'META-1',
    title: 'createContentIdsFromDocDiff(prev, next) returns empty when prev is a subset of next',
    targetPr: 'PR #5',
    run: () => {
      const prev = new Y.Doc({ gc: false })
      prev.clientID = 1
      prev.get('text').insert(0, 'a')

      const next = Y.cloneDoc(prev, { gc: false })
      next.clientID = 1
      next.get('text').insert(1, 'bc')

      try {
        const diff = Y.createContentIdsFromDocDiff(prev, next)
        assertInvariant(
          !diff.inserts.isEmpty(),
          'META-1: createContentIdsFromDocDiff(prev, next) returned empty inserts when next added "bc"'
        )
        assertInvariant(
          diff.inserts.covers(1, 1, 2) && !diff.inserts.has(1, 0),
          'META-1: createContentIdsFromDocDiff(prev, next) did not return exact delta range [clock=1, len=2)'
        )
      } finally {
        prev.destroy()
        next.destroy()
      }
    }
  },
  {
    id: 'BUG-DELTA-LEN1',
    title: 'YNode.toDelta hardcodes retain(1)/delete(1) on multi-element ContentAny/ContentJSON, corrupting live .delta & delta events',
    targetPr: 'PR #2b',
    run: () => {
      // Part A: Default fast path (src/ynode.js L1547) — sequential push reverses arr.delta & emits wrong retain(1)
      const docPush = new Y.Doc({ gc: false })
      docPush.clientID = 1
      const arrPush = docPush.get('array')
      const livePush = arrPush.delta
      /** @type {Array<unknown>} */
      const emittedPush = []
      const replayedPush = delta.create(delta.$deltaAny)
      replayedPush.isFinal = true
      arrPush.on('delta', d => {
        emittedPush.push(d.toJSON())
        replayedPush.apply(d)
      })

      // Part B: Default fast path (src/ynode.js L1504) — multi-element delete emits delete(1) leaving zombie elements
      const docDel = new Y.Doc({ gc: false })
      docDel.clientID = 2
      const arrDel = docDel.get('array')
      arrDel.insert(0, [10, 20, 30, 40])
      const liveDel = arrDel.delta
      /** @type {Array<unknown>} */
      const emittedDel = []
      arrDel.on('delta', d => emittedDel.push(d.toJSON()))

      // Part C1: AttributionsRenderer processContent path (src/ynode.js L1271) — retainContent on multi-element slice
      const docRendPush = new Y.Doc({ gc: false })
      docRendPush.clientID = 3
      const arrRendPush = docRendPush.get('array')
      const cmapPush = Y.createContentMap()
      cmapPush.inserts.add(3, 0, 1, [Y.createContentAttribute('insert', 'alice')])
      const rendPush = Y.createAttributionsRenderer(cmapPush)
      arrRendPush.useRenderer(rendPush)
      const liveRendPush = arrRendPush.delta

      // Part C2: AttributionsRenderer processContent path (src/ynode.js L1263) — renderDelete on multi-element slice
      const docRendDel = new Y.Doc({ gc: false })
      docRendDel.clientID = 4
      const arrRendDel = docRendDel.get('array')
      arrRendDel.insert(0, [10, 20, 30, 40])
      const cmapDel = Y.createContentMap()
      cmapDel.inserts.add(4, 0, 1, [Y.createContentAttribute('insert', 'bob')])
      const rendDel = Y.createAttributionsRenderer(cmapDel)
      arrRendDel.useRenderer(rendDel)
      const liveRendDel = arrRendDel.delta
      /** @type {Array<{ type: string, delete?: number }>} */
      const rendDelOps = []
      arrRendDel.on('delta', d => {
        for (const op of d.children) {
          if (delta.$deleteOp.check(op)) {
            rendDelOps.push({ type: 'delete', delete: op.delete })
          }
        }
      })

      try {
        // Execute Part A
        arrPush.push([0])
        arrPush.push([1])
        arrPush.push([2])
        arrPush.push([3])
        const freshPush = arrPush.toDeltaDeep()
        assertInvariant(
          JSON.stringify(arrPush.toArray()) === '[0,1,2,3]',
          `BUG-DELTA-LEN1(A): ground-truth array mismatch (${JSON.stringify(arrPush.toArray())})`
        )
        assertInvariant(
          livePush.equals(freshPush),
          `BUG-DELTA-LEN1(A): arr.delta corrupted on sequential push!\n  live:  ${JSON.stringify(livePush.toJSON())}\n  fresh: ${JSON.stringify(freshPush.toJSON())}`
        )
        assertInvariant(
          replayedPush.equals(freshPush),
          `BUG-DELTA-LEN1(A): replaying 'delta' events diverged from toDeltaDeep()!\n  replayed: ${JSON.stringify(replayedPush.toJSON())}\n  fresh:    ${JSON.stringify(freshPush.toJSON())}`
        )
        const expectedPush2 = JSON.stringify(delta.create(delta.$deltaAny).retain(2).insert([2]).done().toJSON())
        const expectedPush3 = JSON.stringify(delta.create(delta.$deltaAny).retain(3).insert([3]).done().toJSON())
        assertInvariant(
          emittedPush.length === 4 &&
          JSON.stringify(emittedPush[2]) === expectedPush2 &&
          JSON.stringify(emittedPush[3]) === expectedPush3,
          `BUG-DELTA-LEN1(A): incremental 'delta' events had wrong retain length (ev[2]=${JSON.stringify(emittedPush[2])}, ev[3]=${JSON.stringify(emittedPush[3])})`
        )

        // Execute Part B
        arrDel.delete(0, 3)
        const freshDel = arrDel.toDeltaDeep()
        assertInvariant(
          liveDel.equals(freshDel),
          `BUG-DELTA-LEN1(B): arr.delta under-deleted on delete(0, 3)!\n  live:  ${JSON.stringify(liveDel.toJSON())}\n  fresh: ${JSON.stringify(freshDel.toJSON())}`
        )
        const expectedDel3 = JSON.stringify(delta.create(delta.$deltaAny).delete(3).done().toJSON())
        assertInvariant(
          emittedDel.length === 1 && JSON.stringify(emittedDel[0]) === expectedDel3,
          `BUG-DELTA-LEN1(B): incremental 'delta' event emitted wrong delete length (got ${JSON.stringify(emittedDel[0])}, expected ${expectedDel3})`
        )

        // Execute Part C1 (AttributionsRenderer retainContent on len>1 ContentAny slice)
        arrRendPush.push([0])
        arrRendPush.push([1])
        arrRendPush.push([2])
        arrRendPush.push([3])
        const freshRendPush = arrRendPush.toDeltaDeep()
        assertInvariant(
          liveRendPush.equals(freshRendPush),
          `BUG-DELTA-LEN1(C1): AttributionsRenderer arr.delta corrupted on sequential push!\n  live:  ${JSON.stringify(liveRendPush.toJSON())}\n  fresh: ${JSON.stringify(freshRendPush.toJSON())}`
        )

        // Execute Part C2 (AttributionsRenderer renderDelete on len>1 ContentAny slice [20, 30])
        arrRendDel.delete(0, 3)
        /** @type {Array<unknown>} */
        const liveRendDelElems = []
        for (const op of liveRendDel.children) {
          if (delta.$insertOp.check(op)) {
            liveRendDelElems.push(...op.insert)
          }
        }
        assertInvariant(
          rendDelOps.length === 1 && rendDelOps[0].delete === 2,
          `BUG-DELTA-LEN1(C2): AttributionsRenderer 'delta' event emitted wrong delete length (got ${JSON.stringify(rendDelOps)}, expected delete=2 for [20, 30])`
        )
        assertInvariant(
          JSON.stringify(liveRendDelElems) === '[10,40]',
          `BUG-DELTA-LEN1(C2): AttributionsRenderer arr.delta left zombie elements on delete(0, 3)! got ${JSON.stringify(liveRendDelElems)}, expected [10,40]`
        )
      } finally {
        rendPush.destroy()
        rendDel.destroy()
        docPush.destroy()
        docDel.destroy()
        docRendPush.destroy()
        docRendDel.destroy()
      }
    }
  },
  {
    id: 'TX-3',
    title: 'cleanupYTextAfterTransaction runs transact(doc, ...) with default origin=null/local=true, polluting UndoManager undoStack & wiping redoStack',
    targetPr: 'PR #3',
    run: () => {
      const doc1 = new Y.Doc({ gc: false })
      const doc2 = new Y.Doc({ gc: false })
      doc1.clientID = 1
      doc2.clientID = 2
      const ytext1 = doc1.get('text')
      const ytext2 = doc2.get('text')
      ytext1.insert(0, 'hello')
      Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))

      const um = new Y.UndoManager(ytext1, { captureTimeout: 0 })
      try {
        // Build 1 undo entry + 1 redo entry on doc1 (with formatting active so _hasFormatting=true)
        ytext1.format(0, 5, { bold: true })
        um.stopCapturing()
        ytext1.insert(5, '!')
        um.stopCapturing()
        um.undo()
        assertInvariant(
          um.undoStack.length === 1 && um.redoStack.length === 1,
          `TX-3: setup expected undo=1,redo=1, got undo=${um.undoStack.length},redo=${um.redoStack.length}`
        )

        // Concurrently on doc2 (unaware of doc1's bold), apply the same bold format -> duplicate ContentFormat markers
        ytext2.format(0, 5, { bold: true })
        const remoteUpdate = Y.encodeStateAsUpdate(doc2, Y.encodeStateVector(doc1))

        // Apply remote update with non-tracked origin 'remote' -> triggers cleanupYTextAfterTransaction
        Y.applyUpdate(doc1, remoteUpdate, 'remote')

        assertInvariant(
          um.undoStack.length === 1 && um.redoStack.length === 1,
          `TX-3: remote formatting cleanup polluted UndoManager! expected undo=1,redo=1, got undo=${um.undoStack.length},redo=${um.redoStack.length}`
        )
      } finally {
        um.destroy()
        doc1.destroy()
        doc2.destroy()
      }
    }
  },
  {
    id: 'DOC-2',
    title: 'subdoc.load() sets shouldLoad=true after transact(), so shouldLoad is still false inside synchronous parent subdocs callback',
    targetPr: 'PR #3',
    run: () => {
      const parent = new Y.Doc()
      const sub = new Y.Doc({ shouldLoad: false, autoLoad: false })
      /** @type {Array<boolean>} */
      const observedShouldLoad = []
      try {
        parent.get('array').insert(0, [sub])
        parent.on('subdocs', ({ loaded }) => {
          if (loaded.has(sub)) {
            observedShouldLoad.push(sub.shouldLoad)
          }
        })
        sub.load()
        assertInvariant(
          observedShouldLoad.length === 1 && observedShouldLoad[0] === true,
          `DOC-2: inside parent 'subdocs' callback, subdoc.shouldLoad was ${JSON.stringify(observedShouldLoad)} (expected [true])`
        )
      } finally {
        sub.destroy()
        parent.destroy()
      }
    }
  },
  {
    id: 'R-3',
    title: 'DiffRenderer.rejectChanges assigns shorter prevDoc Content onto longer GCd ContentDeleted Item, breaking Item.length === content.getLength()',
    targetPr: 'PR #5',
    run: () => {
      const base = new Y.Doc({ gc: false })
      base.clientID = 1
      base.get('text').insert(0, 'ab')

      const prevDoc = new Y.Doc({ gc: false })
      prevDoc.clientID = 2
      Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(base))
      // Fragment client 1's Item(1,0,'ab',len=2) in prevDoc into 'a'(len=1) + 'X' + 'b'(len=1)
      prevDoc.get('text').insert(1, 'X')

      const nextDoc = new Y.Doc({ gc: true })
      nextDoc.clientID = 3
      Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(base))
      // Delete 'ab' as one contiguous ContentDeleted(len=2) in nextDoc
      nextDoc.get('text').delete(0, 2)

      const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
      try {
        renderer.rejectChanges(Y.createID(1, 0), Y.createID(1, 0))
        verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'R-3:nextDoc' })
        verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'R-3:prevDoc' })
        assertInvariant(
          nextDoc.get('text').toString() === 'ab',
          `R-3: rejecting deletion of "ab" lost content (got "${nextDoc.get('text').toString()}", expected "ab")`
        )
      } finally {
        renderer.destroy()
        base.destroy()
        prevDoc.destroy()
        nextDoc.destroy()
      }
    }
  },
  {
    id: 'P-1',
    title: 'mapItemGet & applyDelta modifyAttr ignore rendererMode===2 on past-state AttributionsRenderer',
    targetPr: 'PR #5',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const ymap = doc.get('map')
      const pastChild = new Y.Node()
      pastChild.insert(0, 'old')
      ymap.setAttr('child', pastChild)
      ymap.setAttr('k0', 'initial')

      // Capture frozen past-state renderer BEFORE future writes
      const pastCids = Y.createContentIdsFromDoc(doc, false)
      const pastRenderer = Y.createAttributionsRenderer(Y.createContentMap(), { renderedContent: pastCids.inserts })

      // Future writes (all have rendererMode === 2, completely invisible under pastRenderer)
      ymap.setAttr('futureOnly', 'secret')
      const futureNode = new Y.Node()
      futureNode.insert(0, 'future')
      ymap.setAttr('futureNode', futureNode)
      const futureChild = new Y.Node()
      futureChild.insert(0, 'new')
      ymap.setAttr('child', futureChild)

      try {
        // 1. position-helpers mapItemGet must return null for keys ignored by pastRenderer (rendererMode===2)
        const [rposFutureOnly, rposFutureNode, rposChild] = Y.createRelativePositionsFromDeltaPositions(
          ymap,
          [
            dpos.create(['futureOnly'], 1),
            dpos.create(['futureNode', 0], 1),
            dpos.create(['child', 0], 1)
          ],
          { renderer: pastRenderer }
        )
        assertInvariant(
          rposFutureOnly === null,
          'P-1: mapItemGet resolved a RelativePosition for key "futureOnly" ignored by pastRenderer (mode===2)'
        )
        assertInvariant(
          rposFutureNode === null,
          'P-1: mapItemGet descended into "futureNode" ignored by pastRenderer (mode===2)'
        )
        const futureChildStart = futureChild._start
        if (rposChild !== null && futureChildStart !== null) {
          assertInvariant(
            !Y.compareIDs(rposChild.item, futureChildStart.id),
            'P-1: mapItemGet resolved overwritten key "child" to ignored futureChild instead of rendered pastChild'
          )
        }

        // 2. applyDelta modifyAttr must NOT mutate a map child ignored by pastRenderer (rendererMode===2)
        try {
          ymap.applyDelta(
            delta.create(delta.$deltaAny).modifyAttr('futureNode', delta.create(delta.$deltaAny).insert('X').done()).done(),
            null,
            { renderer: pastRenderer }
          )
        } catch (_err) {
          // Rejecting modifyAttr on an unrendered key is valid; silent mutation is not
        }
        assertInvariant(
          futureNode.toString() === 'future',
          `P-1: applyDelta modifyAttr under pastRenderer mutated invisible futureNode to "${futureNode.toString()}"`
        )
      } finally {
        pastRenderer.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'P-3',
    title: 'createRelativePositionsFromDeltaPositions calls root.get(step0), polluting doc.share with empty YNodes for nonexistent roots',
    targetPr: 'PR #5',
    run: () => {
      const doc = new Y.Doc()
      try {
        doc.get('text').insert(0, 'hi')
        assertInvariant(doc.share.size === 1, 'P-3: expected initial doc.share.size === 1')
        const [rpos] = Y.createRelativePositionsFromDeltaPositions(
          doc,
          [dpos.create(['nonexistent_root', 0], 1)]
        )
        assertInvariant(
          !doc.share.has('nonexistent_root') && doc.share.size === 1,
          `P-3: createRelativePositionsFromDeltaPositions polluted doc.share (size=${doc.share.size}, has('nonexistent_root')=${doc.share.has('nonexistent_root')})`
        )
        assertInvariant(
          rpos === null,
          'P-3: expected null RelativePosition for nonexistent root key'
        )
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-ATTR-STALE-INSERT',
    title: 'Deleting an attributed item under AttributionsRenderer leaves stale insert attribution in live .delta cache',
    targetPr: 'PR #5',
    run: () => {
      // Case A: ContentString with insert attribution deleted under AttributionsRenderer
      const docA = new Y.Doc({ gc: false })
      docA.clientID = 1
      const textA = docA.get('text')
      textA.insert(0, 'hello')
      const cmapA = Y.createContentMap()
      cmapA.inserts.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const rendA = Y.createAttributionsRenderer(cmapA)
      textA.useRenderer(rendA)
      const liveA = textA.delta

      // Case B: ContentAny array with insert attribution on leading element deleted under AttributionsRenderer
      const docB = new Y.Doc({ gc: false })
      docB.clientID = 2
      const arrB = docB.get('array')
      arrB.insert(0, [10, 20, 30, 40])
      const cmapB = Y.createContentMap()
      cmapB.inserts.add(2, 0, 1, [Y.createContentAttribute('insert', 'bob')])
      const rendB = Y.createAttributionsRenderer(cmapB)
      arrB.useRenderer(rendB)
      const liveB = arrB.delta

      // Case C: cmap.deletes-only attribution (empty insert:[] while alive, delete:['carol'] once deleted)
      const docC = new Y.Doc({ gc: false })
      docC.clientID = 3
      const textC = docC.get('text')
      textC.insert(0, 'abc')
      const cmapC = Y.createContentMap()
      cmapC.deletes.add(3, 0, 3, [Y.createContentAttribute('delete', 'carol')])
      const rendC = Y.createAttributionsRenderer(cmapC)
      textC.useRenderer(rendC)
      const liveC = textC.delta

      try {
        textA.delete(0, 5)
        const freshA = textA.toDeltaDeep()
        assertInvariant(
          liveA.equals(freshA),
          `BUG-ATTR-STALE-INSERT(A): ContentString live .delta retained stale insert attribution!\n  live:  ${JSON.stringify(liveA.toJSON())}\n  fresh: ${JSON.stringify(freshA.toJSON())}`
        )

        arrB.delete(0, 3)
        const freshB = arrB.toDeltaDeep()
        assertInvariant(
          liveB.equals(freshB),
          `BUG-ATTR-STALE-INSERT(B): ContentAny live .delta retained stale insert attribution!\n  live:  ${JSON.stringify(liveB.toJSON())}\n  fresh: ${JSON.stringify(freshB.toJSON())}`
        )

        textC.delete(0, 3)
        const freshC = textC.toDeltaDeep()
        assertInvariant(
          liveC.equals(freshC),
          `BUG-ATTR-STALE-INSERT(C): deletes-only live .delta retained stale empty insert:[] attribution!\n  live:  ${JSON.stringify(liveC.toJSON())}\n  fresh: ${JSON.stringify(freshC.toJSON())}`
        )
      } finally {
        rendA.destroy()
        rendB.destroy()
        rendC.destroy()
        docA.destroy()
        docB.destroy()
        docC.destroy()
      }
    }
  },
  {
    id: 'BUG-LAMPORT-CAUSALITY',
    title: 'V1 update with impossible same-client future/self origin reference must be rejected atomically without corrupting doc',
    targetPr: 'PR #2',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      doc.get('text').insert(0, 'seed')
      doc.get('map').setAttr('k1', 'orig')

      const beforeV1 = Y.encodeStateAsUpdate(doc)
      const beforeSV = Y.encodeStateVector(doc)

      // Payload 1: Client 10 Item(10,0,len=2,origin=ID(10,2)) referencing future map Item(10,2,parent='map',parentSub='k1')
      const encFutureOrigin = encoding.createEncoder()
      encoding.writeVarUint(encFutureOrigin, 1) // 1 client
      encoding.writeVarUint(encFutureOrigin, 2) // 2 structs
      encoding.writeVarUint(encFutureOrigin, 10) // client=10
      encoding.writeVarUint(encFutureOrigin, 0) // start clock=0
      // Struct 1: Item(10,0,len=2,origin=ID(10,2),ContentString('ab'))
      encoding.writeUint8(encFutureOrigin, 4 | 0x80)
      encoding.writeVarUint(encFutureOrigin, 10)
      encoding.writeVarUint(encFutureOrigin, 2)
      encoding.writeVarString(encFutureOrigin, 'ab')
      // Struct 2: Item(10,2,len=1,parent='map',parentSub='k1',ContentAny(['val']))
      encoding.writeUint8(encFutureOrigin, 8 | 0x20)
      encoding.writeVarUint(encFutureOrigin, 1) // parentInfo = ykey string
      encoding.writeVarString(encFutureOrigin, 'map')
      encoding.writeVarString(encFutureOrigin, 'k1')
      encoding.writeVarUint(encFutureOrigin, 1) // ContentAny len=1
      encoding.writeAny(encFutureOrigin, 'val')
      encoding.writeVarUint(encFutureOrigin, 0) // empty deleteSet
      const payloadFutureOrigin = encoding.toUint8Array(encFutureOrigin)

      // Payload 2: Client 11 self-referencing origin Item(11,0,len=1,origin=ID(11,0))
      const encSelfOrigin = encoding.createEncoder()
      encoding.writeVarUint(encSelfOrigin, 1)
      encoding.writeVarUint(encSelfOrigin, 1)
      encoding.writeVarUint(encSelfOrigin, 11)
      encoding.writeVarUint(encSelfOrigin, 0)
      encoding.writeUint8(encSelfOrigin, 4 | 0x80)
      encoding.writeVarUint(encSelfOrigin, 11)
      encoding.writeVarUint(encSelfOrigin, 0)
      encoding.writeVarString(encSelfOrigin, 'x')
      encoding.writeVarUint(encSelfOrigin, 0)
      const payloadSelfOrigin = encoding.toUint8Array(encSelfOrigin)

      // Payload 3: Client 12 future rightOrigin Item(12,0,len=1,rightOrigin=ID(12,1)) -> Item(12,1,parent='text')
      const encFutureRight = encoding.createEncoder()
      encoding.writeVarUint(encFutureRight, 1)
      encoding.writeVarUint(encFutureRight, 2)
      encoding.writeVarUint(encFutureRight, 12)
      encoding.writeVarUint(encFutureRight, 0)
      encoding.writeUint8(encFutureRight, 4 | 0x40) // BIT7 = hasRightOrigin
      encoding.writeVarUint(encFutureRight, 12)
      encoding.writeVarUint(encFutureRight, 1)
      encoding.writeVarString(encFutureRight, 'a')
      encoding.writeUint8(encFutureRight, 4) // origin=null, rightOrigin=null, parent='text'
      encoding.writeVarUint(encFutureRight, 1)
      encoding.writeVarString(encFutureRight, 'text')
      encoding.writeVarString(encFutureRight, 'b')
      encoding.writeVarUint(encFutureRight, 0)
      const payloadFutureRight = encoding.toUint8Array(encFutureRight)

      /** @type {Array<{ name: string, payload: Uint8Array }>} */
      const cases = [
        { name: 'same-client-future-origin-map', payload: payloadFutureOrigin },
        { name: 'same-client-self-origin', payload: payloadSelfOrigin },
        { name: 'same-client-future-rightOrigin', payload: payloadFutureRight }
      ]

      try {
        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]
          let threw = false
          try {
            Y.applyUpdate(doc, c.payload)
          } catch (_err) {
            threw = true
          }
          assertInvariant(
            threw,
            `BUG-LAMPORT-CAUSALITY(${c.name}): applyUpdate accepted impossible same-client forward/self causal reference without throwing!`
          )
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(doc), beforeV1) && equalBytes(Y.encodeStateVector(doc), beforeSV),
            `BUG-LAMPORT-CAUSALITY(${c.name}): rejected update mutated doc state (atomicity violation)!`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-LAMPORT-CAUSALITY:${c.name}` })
        }
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-RT-1',
    title: 'insertContent mutates caller op.format in place, corrupting finalized Delta & throwing TypeError on frozen format objects',
    targetPr: 'PR #5',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const ytext = doc.get('text')
      try {
        ytext.insert(0, 'ab', { bold: true })

        // 1. Applying a finalized (.done()) Delta inside a formatted run must NOT mutate its op.format in place
        const d = delta.create().retain(1).insert('X', { italic: true }).done()
        const beforeJson = JSON.stringify(d.toJSON())
        const expected = delta.create().retain(1).insert('X', { italic: true }).done()
        ytext.applyDelta(d)
        const afterJson = JSON.stringify(d.toJSON())
        assertInvariant(
          afterJson === beforeJson && d.equals(expected),
          `BUG-RT-1: applyDelta mutated caller's .done() Delta in place!\n  before: ${beforeJson}\n  after:  ${afterJson}`
        )

        // 2. Passing a frozen format object to insert() inside a formatted run must NOT throw TypeError
        const frozenFmt = Object.freeze({ underline: true })
        /** @type {unknown} */
        let threwErr = null
        try {
          ytext.insert(1, 'Y', frozenFmt)
        } catch (err) {
          threwErr = err
        }
        assertInvariant(
          threwErr === null,
          `BUG-RT-1: ytext.insert() threw on Object.freeze({ underline: true }): ${String(threwErr)}`
        )
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-RT-2',
    title: 'cleanupYTextFormatting passes live countable start into cleanupFormattingGap, skipping every gap after char 0',
    targetPr: 'PR #5',
    run: () => {
      /**
       * Count alive ContentFormat items in a YNode's linked list.
       *
       * @param {Y.Node} node
       * @return {number}
       */
      const countAliveFormats = node => {
        let count = 0
        for (let item = node._start; item !== null; item = item.right) {
          if (!item.deleted && item.content instanceof Y.ContentFormat) {
            count++
          }
        }
        return count
      }

      const d1 = new Y.Doc({ gc: false })
      const d2 = new Y.Doc({ gc: false })
      const d3 = new Y.Doc({ gc: false, isSuggestionDoc: true })
      d1.clientID = 1
      d2.clientID = 2
      d3.clientID = 3
      try {
        d1.get('text').insert(0, 'abc')
        const baseU = Y.encodeStateAsUpdate(d1)
        Y.applyUpdate(d2, baseU)
        Y.applyUpdate(d3, baseU)

        // Concurrent identical bold formatting on char index 1 ('b') creates duplicate ContentFormat markers after 'a' and 'b'
        d1.get('text').format(1, 1, { bold: true })
        d2.get('text').format(1, 1, { bold: true })
        const u1 = Y.encodeStateAsUpdate(d1)
        const u2 = Y.encodeStateAsUpdate(d2)

        // 1. Automatic cleanup during sync on d1 must remove the 2 redundant markers (4 -> 2)
        Y.applyUpdate(d1, u2)
        const aliveD1 = countAliveFormats(d1.get('text'))
        assertInvariant(
          aliveD1 === 2,
          `BUG-RT-2: automatic formatting cleanup after sync left ${aliveD1} alive ContentFormat items (expected 2)`
        )

        // 2. Direct cleanupYTextFormatting call on d3 (which deferred cleanup during sync) must clean 2 redundant markers
        Y.applyUpdate(d3, u1)
        Y.applyUpdate(d3, u2)
        const aliveBefore = countAliveFormats(d3.get('text'))
        assertInvariant(aliveBefore === 4, `BUG-RT-2: expected 4 duplicate markers before manual cleanup, got ${aliveBefore}`)
        d3.cleanupFormatting = true
        const cleaned = Y.cleanupYTextFormatting(d3.get('text'))
        const aliveAfter = countAliveFormats(d3.get('text'))
        assertInvariant(
          cleaned === 2 && aliveAfter === 2,
          `BUG-RT-2: cleanupYTextFormatting cleaned ${cleaned} markers and left ${aliveAfter} alive (expected cleaned=2, alive=2)`
        )
      } finally {
        d1.destroy()
        d2.destroy()
        d3.destroy()
      }
    }
  },
  {
    id: 'BUG-RT-3',
    title: 'cleanupFormattingGap compares format values with === instead of equalFormats, leaking redundant object-mark ContentFormat items',
    targetPr: 'PR #5',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const ytext = doc.get('text')
      try {
        ytext.insert(0, 'a', { link: { href: 'https://yjs.dev' } })
        ytext.insert(1, 'b')
        ytext.insert(2, 'c', { link: { href: 'https://yjs.dev' } })
        // Deleting 'b' makes 'a' and 'c' adjacent with structurally identical object-valued link marks
        ytext.delete(1, 1)

        let aliveFormats = 0
        for (let item = ytext._start; item !== null; item = item.right) {
          if (!item.deleted && item.content instanceof Y.ContentFormat) {
            aliveFormats++
          }
        }
        assertInvariant(
          aliveFormats === 2,
          `BUG-RT-3: deleting 'b' between identical object-valued { link: { href } } runs left ${aliveFormats} alive ContentFormat items (expected 2)`
        )
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-828-SAFETY',
    title: 'Concurrent identical format + anchored insert (#828) must remain commutative and preserve bold on inserted char Z',
    targetPr: 'PR #5',
    run: () => {
      const expected = delta.create().insert('a').insert('Zb', { bold: true }).done()

      // Order 1: A1 -> B first (triggers cleanupYTextAfterTransaction on B), then A2 -> B, then B <-> A
      const a1 = new Y.Doc({ gc: false })
      const b1 = new Y.Doc({ gc: false })
      a1.clientID = 1
      b1.clientID = 2

      // Order 2: B1 -> A first, then A <-> B
      const a2 = new Y.Doc({ gc: false })
      const b2 = new Y.Doc({ gc: false })
      a2.clientID = 1
      b2.clientID = 2

      try {
        // Shared base 'ab' on both pairs
        a1.get('text').insert(0, 'ab')
        const baseU = Y.encodeStateAsUpdate(a1)
        Y.applyUpdate(b1, baseU)
        Y.applyUpdate(a2, baseU)
        Y.applyUpdate(b2, baseU)

        // Pair 1 offline ops
        const svA1Base = Y.encodeStateVector(a1)
        a1.get('text').format(1, 1, { bold: true }) // Tx A1: creates CF_A1(bold:true) before 'b'
        const uA1 = Y.encodeStateAsUpdate(a1, svA1Base)
        const svA1After = Y.encodeStateVector(a1)
        a1.get('text').insert(1, 'Z', { bold: true }) // Tx A2: anchors 'Z' at origin = CF_A1
        const uA2 = Y.encodeStateAsUpdate(a1, svA1After)

        b1.get('text').format(1, 1, { bold: true }) // Tx B1: concurrent identical bold on 'b'

        // Deliver A1 -> B1 first, then A2 -> B1, then full sync
        Y.applyUpdate(b1, uA1)
        Y.applyUpdate(b1, uA2)
        Y.applyUpdate(a1, Y.encodeStateAsUpdate(b1, Y.encodeStateVector(a1)))
        Y.applyUpdate(b1, Y.encodeStateAsUpdate(a1, Y.encodeStateVector(b1)))

        // Pair 2 identical offline ops, reverse delivery order (B1 -> A2 first)
        const svB2Base = Y.encodeStateVector(b2)
        b2.get('text').format(1, 1, { bold: true }) // Tx B1
        const uB2 = Y.encodeStateAsUpdate(b2, svB2Base)
        a2.get('text').format(1, 1, { bold: true }) // Tx A1
        a2.get('text').insert(1, 'Z', { bold: true }) // Tx A2

        Y.applyUpdate(a2, uB2)
        Y.applyUpdate(b2, Y.encodeStateAsUpdate(a2, Y.encodeStateVector(b2)))
        Y.applyUpdate(a2, Y.encodeStateAsUpdate(b2, Y.encodeStateVector(a2)))

        const dA1 = a1.get('text').toDeltaDeep()
        const dB1 = b1.get('text').toDeltaDeep()
        const dA2 = a2.get('text').toDeltaDeep()
        const dB2 = b2.get('text').toDeltaDeep()

        assertInvariant(
          dA1.equals(expected) && dB1.equals(expected),
          `BUG-828-SAFETY(Order1): Z lost bold formatting!\n  A1: ${JSON.stringify(dA1.toJSON())}\n  B1: ${JSON.stringify(dB1.toJSON())}\n  exp:${JSON.stringify(expected.toJSON())}`
        )
        assertInvariant(
          dA2.equals(expected) && dB2.equals(expected),
          `BUG-828-SAFETY(Order2): reverse delivery order diverged!\n  A2: ${JSON.stringify(dA2.toJSON())}\n  B2: ${JSON.stringify(dB2.toJSON())}`
        )
        assertInvariant(
          dA1.equals(dA2) && dB1.equals(dB2),
          'BUG-828-SAFETY: Order 1 and Order 2 failed to commute identically!'
        )
      } finally {
        a1.destroy()
        b1.destroy()
        a2.destroy()
        b2.destroy()
      }
    }
  },
  {
    id: 'BUG-SKIP-WRITE',
    title: 'Skip.prototype.write ignores offsetEnd, shifting subsequent struct clocks when slicing a Skip',
    targetPr: 'PR #5',
    run: () => {
      const src = new Y.Doc({ gc: false })
      const partial = new Y.Doc({ gc: false })
      src.clientID = 1
      try {
        // Build Item(1, 0, len=1), clocks 1..10 gap, Item(1, 11, len=1) with origin=null so it integrates ahead of gap
        src.get('text').insert(0, 'a')
        const u0 = Y.encodeStateAsUpdate(src)
        src.get('text').insert(1, '0123456789')
        const sv11 = Y.encodeStateVector(src)
        src.get('other').insert(0, 'z')
        const u11 = Y.encodeStateAsUpdate(src, sv11)

        // partial.store now holds [Item(1,0,1), Skip(1,1,10), Item(1,11,1)]
        Y.applyUpdate(partial, u0)
        Y.applyUpdate(partial, u11)
        const partialV1 = Y.encodeStateAsUpdate(partial)
        const partialV2 = Y.encodeStateAsUpdateV2(partial)

        // Slice [0, 5) U [11, 12) -> hits Skip(1,1,10) with offset=0, offsetEnd=6 in writeStructs (encoding-helpers.js:65)!
        const inserts = Y.createIdSet()
        inserts.add(1, 0, 5)
        inserts.add(1, 11, 1)

        // 1. Direct writeStructsFromIdSet V1 & V2 (exercises Skip.prototype.write with offsetEnd=6 directly)
        const encV1 = new Y.UpdateEncoderV1()
        writeStructsFromIdSet(encV1, partial.store, inserts)
        Y.writeIdSet(encV1, Y.createIdSet())
        const rawV1 = encV1.toUint8Array()
        const rawItemsV1 = Y.decodeUpdate(rawV1).structs.filter(s => s instanceof Y.Item && s.id.client === 1)
        assertInvariant(
          rawItemsV1.length === 2 && rawItemsV1[1].id.clock === 11,
          `BUG-SKIP-WRITE(writeStructs V1): second Item clock corrupted to ${rawItemsV1.length >= 2 ? String(rawItemsV1[1].id.clock) : 'missing'} (expected 11)`
        )

        const encV2 = new Y.UpdateEncoderV2()
        writeStructsFromIdSet(encV2, partial.store, inserts)
        Y.writeIdSet(encV2, Y.createIdSet())
        const rawV2 = encV2.toUint8Array()
        const rawItemsV2 = Y.decodeUpdateV2(rawV2).structs.filter(s => s instanceof Y.Item && s.id.client === 1)
        assertInvariant(
          rawItemsV2.length === 2 && rawItemsV2[1].id.clock === 11,
          `BUG-SKIP-WRITE(writeStructs V2): second Item clock corrupted to ${rawItemsV2.length >= 2 ? String(rawItemsV2[1].id.clock) : 'missing'} (expected 11)`
        )

        // 2. Also confirm intersectUpdateWithContentIds V1 & V2 preserve exact Item clocks
        const cids = Y.createContentIds(inserts, Y.createIdSet())
        const itemsV1 = Y.decodeUpdate(Y.intersectUpdateWithContentIds(partialV1, cids)).structs.filter(s => s instanceof Y.Item && s.id.client === 1)
        const itemsV2 = Y.decodeUpdateV2(Y.intersectUpdateWithContentIdsV2(partialV2, cids)).structs.filter(s => s instanceof Y.Item && s.id.client === 1)
        assertInvariant(
          itemsV1.length === 2 && itemsV1[1].id.clock === 11,
          `BUG-SKIP-WRITE(intersect V1): second Item clock corrupted to ${itemsV1.length >= 2 ? String(itemsV1[1].id.clock) : 'missing'} (expected 11)`
        )
        assertInvariant(
          itemsV2.length === 2 && itemsV2[1].id.clock === 11,
          `BUG-SKIP-WRITE(intersect V2): second Item clock corrupted to ${itemsV2.length >= 2 ? String(itemsV2[1].id.clock) : 'missing'} (expected 11)`
        )
      } finally {
        src.destroy()
        partial.destroy()
      }
    }
  },
  {
    id: 'BUG-SV-SKIP0',
    title: 'encodeStateVectorFromUpdate(V1/V2) hallucinates clock=len when first client starts with Skip(client, 0, len)',
    targetPr: 'PR #5',
    run: () => {
      const src = new Y.Doc({ gc: false })
      const partial = new Y.Doc({ gc: false })
      src.clientID = 7
      try {
        src.get('text').insert(0, '01234') // clocks 0..5
        const sv5 = Y.encodeStateVector(src)
        src.get('other').insert(0, 'hi') // clocks 5..7, origin=null -> integrates with Skip(7, 0, 5)
        const uTail = Y.encodeStateAsUpdate(src, sv5)

        Y.applyUpdate(partial, uTail)
        const trueSv = Y.decodeStateVector(Y.encodeStateVector(partial))
        assertInvariant((trueSv.get(7) ?? 0) === 0, `BUG-SV-SKIP0: setup expected true SV(7)=0, got ${String(trueSv.get(7))}`)

        const uV1 = Y.encodeStateAsUpdate(partial)
        const uV2 = Y.encodeStateAsUpdateV2(partial)
        const svFromV1 = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(uV1))
        const svFromV2 = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(uV2))

        assertInvariant(
          (svFromV1.get(7) ?? 0) === 0,
          `BUG-SV-SKIP0(V1): encodeStateVectorFromUpdate hallucinated client 7 clock=${String(svFromV1.get(7))} (expected 0)`
        )
        assertInvariant(
          (svFromV2.get(7) ?? 0) === 0,
          `BUG-SV-SKIP0(V2): encodeStateVectorFromUpdateV2 hallucinated client 7 clock=${String(svFromV2.get(7))} (expected 0)`
        )
      } finally {
        src.destroy()
        partial.destroy()
      }
    }
  },
  {
    id: 'BUG-BLOCKSET-LEADSKIP',
    title: 'BlockSet.insertInto slow path emits spurious leading Skip(client, 0, ...) when result is empty',
    targetPr: 'PR #5',
    run: () => {
      const src = new Y.Doc({ gc: false })
      const docA = new Y.Doc({ gc: false })
      const docB = new Y.Doc({ gc: false })
      src.clientID = 7
      try {
        src.get('t0').insert(0, '012') // clocks 0..3
        const sv3 = Y.encodeStateVector(src)
        src.get('t1').insert(0, 'ab') // clocks 3..5
        const tailA = Y.encodeStateAsUpdate(src, sv3)
        const sv5 = Y.encodeStateVector(src)
        src.get('t2').insert(0, 'cd') // clocks 5..7
        const tailB = Y.encodeStateAsUpdate(src, sv5)

        // docA -> [Skip(7,0,3), Item(7,3,2)], docB -> [Skip(7,0,5), Item(7,5,2)]
        Y.applyUpdate(docA, tailA)
        Y.applyUpdate(docB, tailB)

        const uAv1 = Y.encodeStateAsUpdate(docA)
        const uBv1 = Y.encodeStateAsUpdate(docB)
        const uAv2 = Y.encodeStateAsUpdateV2(docA)
        const uBv2 = Y.encodeStateAsUpdateV2(docB)

        // Both orders hit BlockSet.insertInto slow path: [uA, uB] hits L302, [uB, uA] hits L285
        const mergedV1Cases = [
          { name: 'V1(A,B)', u: Y.mergeUpdates([uAv1, uBv1]) },
          { name: 'V1(B,A)', u: Y.mergeUpdates([uBv1, uAv1]) }
        ]
        for (let i = 0; i < mergedV1Cases.length; i++) {
          const c = mergedV1Cases[i]
          const dec = Y.decodeUpdate(c.u)
          assertInvariant(
            dec.structs.length > 0 && !(dec.structs[0] instanceof Y.Skip) && dec.structs[0].id.clock === 3,
            `BUG-BLOCKSET-LEADSKIP(${c.name}): first struct was ${dec.structs[0] ? `${dec.structs[0].constructor.name}@${dec.structs[0].id.clock}` : 'none'} (expected Item@3, no leading Skip)`
          )
          const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(c.u))
          assertInvariant(
            (sv.get(7) ?? 0) === 0,
            `BUG-BLOCKSET-LEADSKIP(${c.name}): encodeStateVectorFromUpdate reported client 7 clock=${String(sv.get(7))} (expected 0)`
          )
        }

        const mergedV2Cases = [
          { name: 'V2(A,B)', u: Y.mergeUpdatesV2([uAv2, uBv2]) },
          { name: 'V2(B,A)', u: Y.mergeUpdatesV2([uBv2, uAv2]) }
        ]
        for (let i = 0; i < mergedV2Cases.length; i++) {
          const c = mergedV2Cases[i]
          const dec = Y.decodeUpdateV2(c.u)
          assertInvariant(
            dec.structs.length > 0 && !(dec.structs[0] instanceof Y.Skip) && dec.structs[0].id.clock === 3,
            `BUG-BLOCKSET-LEADSKIP(${c.name}): first struct was ${dec.structs[0] ? `${dec.structs[0].constructor.name}@${dec.structs[0].id.clock}` : 'none'} (expected Item@3, no leading Skip)`
          )
          const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(c.u))
          assertInvariant(
            (sv.get(7) ?? 0) === 0,
            `BUG-BLOCKSET-LEADSKIP(${c.name}): encodeStateVectorFromUpdateV2 reported client 7 clock=${String(sv.get(7))} (expected 0)`
          )
        }
      } finally {
        src.destroy()
        docA.destroy()
        docB.destroy()
      }
    }
  },
  {
    id: 'ID-COPY-2',
    title: 'mergeIdSets & diffIdSet alias input IdRange with _lastIsUsed=false so subsequent .add() silently mutates inputs',
    targetPr: 'PR #5',
    run: () => {
      // Part A: mergeIdSets([a]) + m.add(1, 5, 3) must NOT mutate input a from [0,5) to [0,8)
      const a = Y.createIdSet()
      a.add(1, 0, 5)
      const m = Y.mergeIdSets([a])
      m.add(1, 5, 3)
      assertInvariant(
        !a.has(1, 5) && !a.has(1, 7),
        `ID-COPY-2(mergeIdSets): m.add(1, 5, 3) silently mutated input IdSet a (a.has(1,5)=${a.has(1, 5)}, a.has(1,7)=${a.has(1, 7)})`
      )

      // Part B: diffIdSet(a2, empty) + d.add(1, 5, 3) must NOT mutate input a2 from [0,5) to [0,8)
      const a2 = Y.createIdSet()
      a2.add(1, 0, 5)
      const d = Y.diffIdSet(a2, Y.createIdSet())
      d.add(1, 5, 3)
      assertInvariant(
        !a2.has(1, 5) && !a2.has(1, 7),
        `ID-COPY-2(diffIdSet): d.add(1, 5, 3) silently mutated input IdSet a2 (a2.has(1,5)=${a2.has(1, 5)}, a2.has(1,7)=${a2.has(1, 7)})`
      )
    }
  },
  {
    id: 'BUG-IDMAP-INSERT',
    title: 'insertIntoIdMap installs IdRanges from IdSet (erasing later attrs) and skips _ensureAttrs (duplicating equal attrs)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: insertIntoIdMap(dest, idSet) installs IdRanges instead of AttrRanges, silently dropping later attrs
      const dest = Y.createIdMap()
      const idSet = Y.createIdSet()
      idSet.add(1, 0, 5)
      Y.insertIntoIdMap(dest, idSet)
      dest.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const slicedA = dest.slice(1, 0, 5)
      const hasAlice = slicedA.length > 0 && slicedA.every(r => r.attrs !== null && r.attrs.some(a => a.name === 'insert' && a.val === 'alice'))
      assertInvariant(
        hasAlice,
        `BUG-IDMAP-INSERT(A1): insertIntoIdMap(dest, idSet) installed IdRanges causing dest.add() to silently erase 'alice' (slice=${JSON.stringify(slicedA)})`
      )
      const dest2 = Y.createIdMap()
      Y.insertIntoIdMap(dest2, idSet)
      const otherMap = Y.createIdMap()
      otherMap.add(1, 0, 5, [Y.createContentAttribute('insert', 'bob')])
      Y.insertIntoIdMap(dest2, otherMap)
      const slicedA2 = dest2.slice(1, 0, 5)
      const hasBob = slicedA2.length > 0 && slicedA2.every(r => r.attrs !== null && r.attrs.some(a => a.name === 'insert' && a.val === 'bob'))
      assertInvariant(
        hasBob,
        `BUG-IDMAP-INSERT(A2): insertIntoIdMap(dest2, idSet) followed by insertIntoIdMap(dest2, otherMap) silently erased 'bob' (slice=${JSON.stringify(slicedA2)})`
      )

      // Part B: insertIntoIdMap(mapA, mapB) skips _ensureAttrs, duplicating equal-value ContentAttribute instances
      const mapA = Y.createIdMap()
      mapA.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const mapB = Y.createIdMap()
      mapB.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      Y.insertIntoIdMap(mapA, mapB)
      const rangesB = mapA.clients.get(1)?.getIds() ?? []
      assertInvariant(
        rangesB.length === 1 && rangesB[0].attrs.length === 1,
        `BUG-IDMAP-INSERT(B): insertIntoIdMap(mapA, mapB) accumulated duplicate equal attrs (attrs.length=${rangesB[0] ? rangesB[0].attrs.length : 0}, expected 1)`
      )
      assertInvariant(
        mapA.attrs.size === 1,
        `BUG-IDMAP-INSERT(B): expected mapA.attrs.size === 1, got ${mapA.attrs.size}`
      )
    }
  },
  {
    id: 'BUG-IDMAP-INTERSECT',
    title: 'intersectMaps duplicates equal attrs & leaves attrs.size=0; diffIdMap aliases src.attrs/attrsH',
    targetPr: 'PR #5',
    run: () => {
      // Part A: intersectMaps(a, b) with equal ContentAttributes duplicates attrs and leaves c.attrs empty
      const a = Y.createIdMap()
      a.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const b = Y.createIdMap()
      b.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const c = Y.intersectMaps(a, b)
      const ranges = c.clients.get(1)?.getIds() ?? []
      assertInvariant(
        ranges.length === 1 && ranges[0].attrs.length === 1,
        `BUG-IDMAP-INTERSECT(A): intersectMaps produced duplicate attrs (attrs.length=${ranges[0] ? ranges[0].attrs.length : 0}, expected 1)`
      )
      assertInvariant(
        c.attrs.size === 1,
        `BUG-IDMAP-INTERSECT(A): intersectMaps left c.attrs.size=${c.attrs.size} (expected 1)`
      )

      // Part B: diffIdMap(src, empty) directly aliases src.attrs & src.attrsH so mutating diffed mutates src
      const src = Y.createIdMap()
      src.add(1, 0, 5, [Y.createContentAttribute('insert', 'alice')])
      const diffed = Y.diffIdMap(src, Y.createIdSet())
      diffed.add(1, 0, 1, [Y.createContentAttribute('insert', 'bob')])
      assertInvariant(
        src.attrs.size === 1 && src.attrsH.size === 1,
        `BUG-IDMAP-INTERSECT(B): diffIdMap aliased src.attrs/attrsH — diffed.add() mutated src (attrs.size=${src.attrs.size}, attrsH.size=${src.attrsH.size}, expected 1)`
      )
    }
  },
  {
    id: 'BUG-IDMAP-ADD-DUP',
    title: 'IdMap.prototype.add and readIdMap do not deduplicate equal ContentAttributes, causing idmapAttrsEqual([a,a],[a,b])===true to silently erase adjacent attributes',
    targetPr: 'PR #5',
    run: () => {
      // Part A: IdMap.prototype.add with duplicate equal ContentAttributes followed by adjacent [a, b]
      /** @type {Y.IdMap<string>} */
      const m = Y.createIdMap()
      const a1 = Y.createContentAttribute('insert', 'alice')
      const a2 = Y.createContentAttribute('insert', 'alice')
      const b = Y.createContentAttribute('insert', 'bob')
      m.add(1, 0, 5, [a1, a2])
      m.add(1, 5, 5, [a1, b])

      const attrsA0 = m.slice(1, 0, 5)[0]?.attrs
      const attrsA1 = m.slice(1, 5, 5)[0]?.attrs
      assertInvariant(
        attrsA0 !== null && attrsA0 !== undefined && attrsA0.length === 1 && attrsA0[0].val === 'alice',
        `BUG-IDMAP-ADD-DUP(A): [0,5) retained duplicate attrs (len=${attrsA0 ? attrsA0.length : -1}, vals=${attrsA0 ? attrsA0.map(x => x.val).join(',') : 'null'}, expected 1 'alice')`
      )
      assertInvariant(
        attrsA1 !== null && attrsA1 !== undefined &&
        attrsA1.length === 2 &&
        attrsA1.some(x => x.val === 'alice') &&
        attrsA1.some(x => x.val === 'bob'),
        `BUG-IDMAP-ADD-DUP(A): [5,10) silently lost 'bob' via idmapAttrsEqual([a,a],[a,b])===true (vals=${attrsA1 ? attrsA1.map(x => x.val).join(',') : 'null'})`
      )

      // Part B: Craft valid binary IdMap V2 payload with duplicate attrId [0, 0] on [0,5) adjacent to [0, 1] on [5,10)
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1) // numClients = 1
      encoding.writeVarUint(enc, 1) // clientDiff = 1 (client = 1)
      encoding.writeVarUint(enc, 2) // numRanges = 2
      // Range 0: clock=0 (diff=0), len=5 (encoded=4), attrs=[attrId 0 ('insert','alice'), attrId 0]
      encoding.writeVarUint(enc, 0)
      encoding.writeVarUint(enc, 4)
      encoding.writeVarUint(enc, 2) // attrsLen = 2
      encoding.writeVarUint(enc, 0) // attrId = 0 (new)
      encoding.writeVarUint(enc, 0) // attrNameId = 0 (new)
      encoding.writeVarString(enc, 'insert')
      encoding.writeAny(enc, 'alice')
      encoding.writeVarUint(enc, 0) // duplicate attrId = 0
      // Range 1: clock=5 (diff=0 from dsCurVal=5), len=5 (encoded=4), attrs=[attrId 0, attrId 1 ('insert','bob')]
      encoding.writeVarUint(enc, 0)
      encoding.writeVarUint(enc, 4)
      encoding.writeVarUint(enc, 2) // attrsLen = 2
      encoding.writeVarUint(enc, 0) // attrId = 0 (known)
      encoding.writeVarUint(enc, 1) // attrId = 1 (new)
      encoding.writeVarUint(enc, 0) // attrNameId = 0 (known: 'insert')
      encoding.writeAny(enc, 'bob')

      /** @type {Y.IdMap<string>} */
      const decoded = Y.decodeIdMap(encoding.toUint8Array(enc))
      const attrsB0 = decoded.slice(1, 0, 5)[0]?.attrs
      const attrsB1 = decoded.slice(1, 5, 5)[0]?.attrs
      assertInvariant(
        attrsB0 !== null && attrsB0 !== undefined && attrsB0.length === 1 && attrsB0[0].val === 'alice',
        `BUG-IDMAP-ADD-DUP(B): decodeIdMap retained duplicate attrId on [0,5) (len=${attrsB0 ? attrsB0.length : -1}, vals=${attrsB0 ? attrsB0.map(x => x.val).join(',') : 'null'})`
      )
      assertInvariant(
        attrsB1 !== null && attrsB1 !== undefined &&
        attrsB1.length === 2 &&
        attrsB1.some(x => x.val === 'alice') &&
        attrsB1.some(x => x.val === 'bob'),
        `BUG-IDMAP-ADD-DUP(B): decodeIdMap silently erased 'bob' on [5,10) (vals=${attrsB1 ? attrsB1.map(x => x.val).join(',') : 'null'})`
      )
    }
  },
  {
    id: 'BUG-ATTR-DELETED-FORMAT-CLEAR',
    title: 'Deleting an unattributed ContentFormat marker under AttributionsRenderer mis-clears/corrupts live .delta cache attribution',
    targetPr: 'PR #5',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      const text = doc.get('text')
      doc.clientID = 1 // attributed author
      text.insert(0, 'ABXYZ', { bold: true, color: 'red' })
      doc.clientID = 2 // unattributed author
      text.format(1, 4, { color: null }) // closes prevUnattr['color'] while 'bold' holds d.usedAttribution open
      text.format(2, 1, { color: 'blue' }) // unattributed CF(color:'blue') before 'X' + CF(color:null) after 'X'

      const cids = Y.createContentIdsFromDoc(doc, false)
      const cmap = Y.createContentMap()
      const c1Ranges = cids.inserts.clients.get(1)
      if (c1Ranges !== undefined) {
        const ids = c1Ranges.getIds()
        for (let i = 0; i < ids.length; i++) {
          cmap.inserts.add(1, ids[i].clock, ids[i].len, [Y.createContentAttribute('insert', 'u0')])
        }
      }
      const rend = Y.createAttributionsRenderer(cmap)
      try {
        text.useRenderer(rend)
        const live = text.delta // materialize cache; 'YZ' has { bold: ['u0'], color: ['u0'] }
        text.delete(1, 2) // deletes 'BX' -> cleanupFormattingGap deletes unattributed CF(color:'blue')!

        const fresh = text.toDeltaDeep()
        const liveJson = live.toJSON()
        const freshJson = fresh.toJSON()
        const cmp = deepEqualValues(liveJson, freshJson, 'BUG-ATTR-DELETED-FORMAT-CLEAR')
        assertInvariant(
          live.equals(fresh) && cmp.equal,
          `BUG-ATTR-DELETED-FORMAT-CLEAR: live .delta drifted from toDeltaDeep() after deleting unattributed ContentFormat (${cmp.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(liveJson)}\n  fresh: ${JSON.stringify(freshJson)}`
        )
      } finally {
        rend.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-DELTA-MODIFY-FORMATS',
    title: 'toDelta change-render leaks currentFormats or drops changedFormats onto d.modify() for modified ContentType children',
    targetPr: 'PR #5',
    run: () => {
      // Part A & Part B: plain mode (mode === 0) stale currentFormats leak + dropped changedFormats diff
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      const v1 = new Y.Doc({ gc: false })
      v1.clientID = 1
      /** @type {Y.Doc | null} */
      let v2 = null
      /** @type {Y.DiffRenderer | null} */
      let renderer = null
      try {
        const root = doc.get('root')
        const child = new Y.Node('p')
        root.insert(0, 'ab')
        root.insert(2, [child])
        child.insert(0, 'hi')

        const live = root.delta
        const rep = delta.create(delta.$deltaAny)
        rep.isFinal = true
        rep.apply(root.toDeltaDeep())
        root.on('delta', d => { rep.apply(d) })

        // Part A: formatted insert IMMEDIATELY before modified child (no retained item in between)
        // must NOT leak bold/italic onto <p> via d.modify()
        doc.transact(() => {
          root.insert(2, 'X', { bold: true, italic: true })
          child.insert(2, '!')
        })
        const freshA = root.toDeltaDeep()
        const cmpLiveA = deepEqualValues(live.toJSON(), freshA.toJSON(), 'BUG-DELTA-MODIFY-FORMATS(A).live')
        const cmpRepA = deepEqualValues(rep.toJSON(), freshA.toJSON(), 'BUG-DELTA-MODIFY-FORMATS(A).rep')
        assertInvariant(
          live.equals(freshA) && cmpLiveA.equal,
          `BUG-DELTA-MODIFY-FORMATS(A): live .delta leaked currentFormats onto modified child (${cmpLiveA.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(live.toJSON())}\n  fresh: ${JSON.stringify(freshA.toJSON())}`
        )
        assertInvariant(
          rep.equals(freshA) && cmpRepA.equal,
          `BUG-DELTA-MODIFY-FORMATS(A): replayed 'delta' leaked currentFormats onto modified child (${cmpRepA.reason ?? 'equals=false'})`
        )

        // Part B: formatting change starting directly on modified child at index 0 (no prior retained item
        // calling d.useFormats(changedFormats)) must NOT drop changedFormats on d.modify()
        const rootB = doc.get('rootB')
        const childB = new Y.Node('p')
        rootB.insert(0, [childB])
        childB.insert(0, 'hi')
        rootB.insert(1, 'tail')
        const liveB = rootB.delta
        const repB = delta.create(delta.$deltaAny)
        repB.isFinal = true
        repB.apply(rootB.toDeltaDeep())
        rootB.on('delta', d => { repB.apply(d) })
        doc.transact(() => {
          rootB.format(0, 1, { color: '#08c' })
          childB.insert(childB.length, '?')
        })
        const freshB = rootB.toDeltaDeep()
        const cmpLiveB = deepEqualValues(liveB.toJSON(), freshB.toJSON(), 'BUG-DELTA-MODIFY-FORMATS(B).live')
        const cmpRepB = deepEqualValues(repB.toJSON(), freshB.toJSON(), 'BUG-DELTA-MODIFY-FORMATS(B).rep')
        assertInvariant(
          liveB.equals(freshB) && cmpLiveB.equal,
          `BUG-DELTA-MODIFY-FORMATS(B): live .delta dropped changedFormats on modified child (${cmpLiveB.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(liveB.toJSON())}\n  fresh: ${JSON.stringify(freshB.toJSON())}`
        )
        assertInvariant(
          repB.equals(freshB) && cmpRepB.equal,
          `BUG-DELTA-MODIFY-FORMATS(B): replayed 'delta' dropped changedFormats on modified child (${cmpRepB.reason ?? 'equals=false'})`
        )

        // Part C: DiffRenderer mode 1 retainContent d.modify() path (formatted insert immediately before <p>)
        const r1 = v1.get('root')
        const p1 = new Y.Node('p')
        r1.insert(0, 'a')
        r1.insert(1, [p1])
        p1.insert(0, 'hi')

        v2 = Y.cloneDoc(v1, { gc: false })
        v2.clientID = 2
        renderer = Y.createDiffRenderer(v1, v2)
        const r2 = v2.get('root')
        r2.useRenderer(renderer)
        const live2 = r2.delta

        v2.transact(() => {
          r2.insert(1, 'Z', { bold: true })
          const p2 = r2.get(2)
          if (!(p2 instanceof Y.Node)) {
            throw new InvariantError('BUG-DELTA-MODIFY-FORMATS(C): expected cloned Y.Node child at index 2')
          }
          p2.insert(2, '!')
        })
        const freshC = r2.toDeltaDeep()
        const cmpLiveC = deepEqualValues(live2.toJSON(), freshC.toJSON(), 'BUG-DELTA-MODIFY-FORMATS(C).live2')
        assertInvariant(
          live2.equals(freshC) && cmpLiveC.equal,
          `BUG-DELTA-MODIFY-FORMATS(C): DiffRenderer live .delta drifted on modified child (${cmpLiveC.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(live2.toJSON())}\n  fresh: ${JSON.stringify(freshC.toJSON())}`
        )
      } finally {
        renderer?.destroy()
        v2?.destroy()
        v1.destroy()
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-DELTA-MODIFYATTR-FRESH-NODE',
    title: 'nodeMapGetDelta emits modifyAttr instead of setAttr when a freshly inserted YNode attr is also populated in the same tx/diff',
    targetPr: 'PR #5',
    run: () => {
      const doc1 = new Y.Doc({ gc: false })
      doc1.clientID = 1
      const doc2 = new Y.Doc({ gc: false })
      doc2.clientID = 2
      const v1 = new Y.Doc({ gc: false })
      v1.clientID = 10
      /** @type {Y.Doc | null} */
      let v2 = null
      const peerScalar = new Y.Doc({ gc: false })
      peerScalar.clientID = 11
      try {
        // Part A: Overwrite existing YNode attr ('OLD') with fresh populated YNode ('NEW') in 1 remote update
        const oldChild = new Y.Node('box')
        oldChild.insert(0, 'OLD')
        doc1.get('root').setAttr('k', oldChild)
        Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))

        const root2 = doc2.get('root')
        const live2 = root2.delta
        const rep2 = delta.create(delta.$deltaAny)
        rep2.isFinal = true
        rep2.apply(root2.toDeltaDeep())
        root2.on('delta', d => { rep2.apply(d) })

        const svBeforeA = Y.encodeStateVector(doc1)
        doc1.transact(() => {
          const newChild = new Y.Node('box')
          doc1.get('root').setAttr('k', newChild)
          newChild.insert(0, 'NEW')
        })
        const updA = Y.encodeStateAsUpdate(doc1, svBeforeA)
        Y.applyUpdate(doc2, updA)

        const freshA = root2.toDeltaDeep()
        const cmpLiveA = deepEqualValues(live2.toJSON(), freshA.toJSON(), 'BUG-DELTA-MODIFYATTR-FRESH-NODE(A).live')
        const cmpRepA = deepEqualValues(rep2.toJSON(), freshA.toJSON(), 'BUG-DELTA-MODIFYATTR-FRESH-NODE(A).rep')
        assertInvariant(
          live2.equals(freshA) && cmpLiveA.equal,
          `BUG-DELTA-MODIFYATTR-FRESH-NODE(A): live .delta corrupted overwritten YNode attr (${cmpLiveA.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(live2.toJSON())}\n  fresh: ${JSON.stringify(freshA.toJSON())}`
        )
        assertInvariant(
          rep2.equals(freshA) && cmpRepA.equal,
          `BUG-DELTA-MODIFYATTR-FRESH-NODE(A): replayed 'delta' corrupted overwritten YNode attr (${cmpRepA.reason ?? 'equals=false'})`
        )

        // A2: diffDocsToDelta (computeModifiedFromItems) overwriting existing YNode ('OLD') with fresh populated YNode ('NEW')
        const snapOld = new Y.Doc({ gc: false })
        try {
          Y.applyUpdate(snapOld, Y.encodeStateAsUpdate(doc1))
          const snapNew = Y.cloneDoc(snapOld, { gc: false })
          try {
            snapNew.clientID = 3
            snapNew.transact(() => {
              const repNode = new Y.Node('box')
              snapNew.get('root').setAttr('k', repNode)
              repNode.insert(0, 'REPLACED')
            })
            const diffReplace = Y.diffDocsToDelta(snapOld, snapNew, { renderer: null })
            const rootReplaceOp = diffReplace.attrs.root
            assertInvariant(
              delta.$modifyAttrOp.check(rootReplaceOp) && delta.$setAttrOp.check(rootReplaceOp.value.attrs.k),
              'BUG-DELTA-MODIFYATTR-FRESH-NODE(A2): diffDocsToDelta emitted modifyAttr instead of setAttr when replacing existing YNode attr'
            )
            if (delta.$modifyAttrOp.check(rootReplaceOp)) {
              const appliedRep = delta.create(delta.$deltaAny)
              appliedRep.isFinal = true
              appliedRep.apply(snapOld.get('root').toDeltaDeep())
              appliedRep.apply(rootReplaceOp.value)
              const expRep = snapNew.get('root').toDeltaDeep()
              assertInvariant(
                appliedRep.equals(expRep),
                `BUG-DELTA-MODIFYATTR-FRESH-NODE(A2): applying diffDocsToDelta corrupted replaced YNode attr\n  applied: ${JSON.stringify(appliedRep.toJSON())}\n  expect:  ${JSON.stringify(expRep.toJSON())}`
              )
            }
          } finally {
            snapNew.destroy()
          }
        } finally {
          snapOld.destroy()
        }

        // Part B: Overwrite scalar attr (123) with fresh populated YNode ('HELLO') -> diffDocsToDelta & live peer
        v1.get('root').setAttr('k', 123)
        Y.applyUpdate(peerScalar, Y.encodeStateAsUpdate(v1))

        const pRoot = peerScalar.get('root')
        const liveScalar = pRoot.delta
        const repScalar = delta.create(delta.$deltaAny)
        repScalar.isFinal = true
        repScalar.apply(pRoot.toDeltaDeep())
        pRoot.on('delta', d => { repScalar.apply(d) })

        v2 = Y.cloneDoc(v1, { gc: false })
        v2.clientID = 12
        const v2Doc = v2
        const svBeforeB = Y.encodeStateVector(v2Doc)
        v2Doc.transact(() => {
          const freshNode = new Y.Node('box')
          v2Doc.get('root').setAttr('k', freshNode)
          freshNode.insert(0, 'HELLO')
        })
        const updB = Y.encodeStateAsUpdate(v2Doc, svBeforeB)

        // B1. Attributed diffDocsToDelta(v1, v2) must emit setAttrOp (not modifyAttrOp) for 'k'
        const diffAttr = Y.diffDocsToDelta(v1, v2)
        const rootOpAttr = diffAttr.attrs.root
        assertInvariant(
          delta.$modifyAttrOp.check(rootOpAttr),
          'BUG-DELTA-MODIFYATTR-FRESH-NODE(B1): expected modifyAttrOp for root share in diffDocsToDelta(v1, v2)'
        )
        if (delta.$modifyAttrOp.check(rootOpAttr)) {
          const kOpAttr = rootOpAttr.value.attrs.k
          assertInvariant(
            delta.$setAttrOp.check(kOpAttr),
            `BUG-DELTA-MODIFYATTR-FRESH-NODE(B1): diffDocsToDelta(v1, v2) emitted ${String(kOpAttr?.type)} instead of setAttrOp for fresh YNode attr`
          )
        }

        // B2. Plain diffDocsToDelta(v1, v2, { renderer: null }) must emit setAttrOp AND apply cleanly onto v1
        const diffPlain = Y.diffDocsToDelta(v1, v2, { renderer: null })
        const rootOpPlain = diffPlain.attrs.root
        assertInvariant(
          delta.$modifyAttrOp.check(rootOpPlain),
          'BUG-DELTA-MODIFYATTR-FRESH-NODE(B2): expected modifyAttrOp for root share in plain diffDocsToDelta'
        )
        if (delta.$modifyAttrOp.check(rootOpPlain)) {
          const kOpPlain = rootOpPlain.value.attrs.k
          assertInvariant(
            delta.$setAttrOp.check(kOpPlain),
            `BUG-DELTA-MODIFYATTR-FRESH-NODE(B2): plain diffDocsToDelta emitted ${String(kOpPlain?.type)} instead of setAttrOp for fresh YNode attr`
          )
          const appliedPlain = delta.create(delta.$deltaAny)
          appliedPlain.isFinal = true
          appliedPlain.apply(v1.get('root').toDeltaDeep())
          appliedPlain.apply(rootOpPlain.value)
          const expectedV2 = v2.get('root').toDeltaDeep()
          const cmpApplied = deepEqualValues(appliedPlain.toJSON(), expectedV2.toJSON(), 'BUG-DELTA-MODIFYATTR-FRESH-NODE(B2).applied')
          assertInvariant(
            appliedPlain.equals(expectedV2) && cmpApplied.equal,
            `BUG-DELTA-MODIFYATTR-FRESH-NODE(B2): applying plain diff onto v1 diverged from v2 (${cmpApplied.reason ?? 'equals=false'})`
          )
        }

        // B3. Live peer overwriting scalar 123 with fresh populated YNode via single update
        Y.applyUpdate(peerScalar, updB)
        const freshB = pRoot.toDeltaDeep()
        const cmpLiveB = deepEqualValues(liveScalar.toJSON(), freshB.toJSON(), 'BUG-DELTA-MODIFYATTR-FRESH-NODE(B3).live')
        const cmpRepB = deepEqualValues(repScalar.toJSON(), freshB.toJSON(), 'BUG-DELTA-MODIFYATTR-FRESH-NODE(B3).rep')
        assertInvariant(
          liveScalar.equals(freshB) && cmpLiveB.equal,
          `BUG-DELTA-MODIFYATTR-FRESH-NODE(B3): live .delta drifted when scalar attr was replaced by fresh YNode (${cmpLiveB.reason ?? 'equals=false'})\n  live:  ${JSON.stringify(liveScalar.toJSON())}\n  fresh: ${JSON.stringify(freshB.toJSON())}`
        )
        assertInvariant(
          repScalar.equals(freshB) && cmpRepB.equal,
          `BUG-DELTA-MODIFYATTR-FRESH-NODE(B3): replayed 'delta' drifted when scalar attr was replaced by fresh YNode (${cmpRepB.reason ?? 'equals=false'})`
        )
      } finally {
        peerScalar.destroy()
        v2?.destroy()
        v1.destroy()
        doc2.destroy()
        doc1.destroy()
      }
    }
  },
  {
    id: 'BUG-CONTENTTYPE-SEARCHMARKER-GC',
    title: 'ContentType.delete and ContentType.gc leave stale/dangling _searchMarker entries and leaked item.marker bits on deleted YNode subtrees',
    targetPr: 'PR #5',
    run: () => {
      const doc1 = new Y.Doc({ gc: false })
      doc1.clientID = 1
      const doc2 = new Y.Doc({ gc: true })
      doc2.clientID = 2
      try {
        // Part A (gc: false): ContentType.delete must clear section._searchMarker & item.marker bits
        const root1 = doc1.get('root')
        const section1 = new Y.Node('section')
        root1.insert(0, [section1])
        section1.insert(0, [new Y.Node('p'), new Y.Node('p')])
        const picked1 = section1.get(1)
        assertInvariant(picked1 instanceof Y.Node, 'BUG-CONTENTTYPE-SEARCHMARKER-GC(A): setup expected Y.Node at index 1')
        assertInvariant(
          section1._searchMarker !== null && section1._searchMarker.length > 0,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(A): setup failed to populate section1._searchMarker'
        )

        root1.delete(0, 1)
        assertInvariant(
          section1._searchMarker === null || section1._searchMarker.length === 0,
          `BUG-CONTENTTYPE-SEARCHMARKER-GC(A): ContentType.delete left ${section1._searchMarker ? section1._searchMarker.length : 0} stale _searchMarker(s) on deleted YNode`
        )
        for (let it = section1._start; it !== null; it = it.right) {
          assertInvariant(
            !it.marker,
            `BUG-CONTENTTYPE-SEARCHMARKER-GC(A): ContentType.delete left leaked item.marker===true on (${it.id.client},${it.id.clock})`
          )
        }
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-CONTENTTYPE-SEARCHMARKER-GC:A' })

        // Part A2 (gc: false, pre-deleted child): ContentType.delete must clear _searchMarker even when all children were already deleted
        const section1b = new Y.Node('section')
        root1.insert(0, [section1b])
        section1b.insert(0, 'hello')
        section1b.delete(0, 5)
        section1b._findMarker(1) // marks the already-deleted item inside section1b._searchMarker
        assertInvariant(
          section1b._searchMarker !== null && section1b._searchMarker.length > 0,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(A2): setup failed to populate section1b._searchMarker on deleted child'
        )
        root1.delete(0, 1)
        assertInvariant(
          (section1b._searchMarker?.length ?? 0) === 0,
          `BUG-CONTENTTYPE-SEARCHMARKER-GC(A2): ContentType.delete left ${section1b._searchMarker ? section1b._searchMarker.length : 0} stale _searchMarker(s) when children were pre-deleted`
        )
        assertInvariant(
          section1b._start !== null && !section1b._start.marker,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(A2): ContentType.delete left leaked item.marker===true on pre-deleted child'
        )
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-CONTENTTYPE-SEARCHMARKER-GC:A2' })

        // Part B (gc: true): ContentType.gc must clear _searchMarker so detached/GCd items are never pinned or returned by .get()
        const root2 = doc2.get('root')
        const section2 = new Y.Node('section')
        const section3 = new Y.Node('section')
        root2.insert(0, [section2, section3])
        section2.insert(0, [new Y.Node('p'), new Y.Node('p')])
        section3.insert(0, 'hello')
        doc2.clientID = 3
        section3.insert(5, 'world')
        doc2.clientID = 2

        const picked2 = section2.get(1)
        assertInvariant(picked2 instanceof Y.Node, 'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): setup expected Y.Node at index 1')
        assertInvariant(
          section2._searchMarker !== null && section2._searchMarker.length > 0,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): setup failed to populate section2._searchMarker'
        )
        section3.get(5)
        assertInvariant(
          section3._searchMarker !== null && section3._searchMarker.length > 0,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): setup failed to populate section3._searchMarker'
        )
        /** @type {Array<Y.Item>} */
        const trackedItems = []
        for (let it = section2._start; it !== null; it = it.right) trackedItems.push(it)
        for (let it = section3._start; it !== null; it = it.right) trackedItems.push(it)

        root2.delete(0, 2)
        assertInvariant(section2._start === null, 'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): expected section2._start === null after GC')
        assertInvariant(section3._start === null, 'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): expected section3._start === null after GC')
        assertInvariant(
          section2._searchMarker === null || section2._searchMarker.length === 0,
          `BUG-CONTENTTYPE-SEARCHMARKER-GC(B): ContentType.gc left ${section2._searchMarker ? section2._searchMarker.length : 0} dangling _searchMarker(s) on GCd section2`
        )
        assertInvariant(
          section3._searchMarker === null || section3._searchMarker.length === 0,
          `BUG-CONTENTTYPE-SEARCHMARKER-GC(B): ContentType.gc left ${section3._searchMarker ? section3._searchMarker.length : 0} dangling _searchMarker(s) on GCd section3`
        )
        for (let i = 0; i < trackedItems.length; i++) {
          assertInvariant(
            !trackedItems[i].marker,
            `BUG-CONTENTTYPE-SEARCHMARKER-GC(B): ContentType.gc left leaked item.marker===true on detached item (${trackedItems[i].id.client},${trackedItems[i].id.clock})`
          )
        }
        assertInvariant(
          section2.get(0) === undefined && section2.get(1) === undefined,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): section2.get() returned a deleted/GCd child via dangling _searchMarker!'
        )
        assertInvariant(
          section3.get(0) === undefined && section3.get(5) === undefined,
          'BUG-CONTENTTYPE-SEARCHMARKER-GC(B): section3.get() returned deleted/GCd text via dangling _searchMarker!'
        )
        verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-CONTENTTYPE-SEARCHMARKER-GC:B' })
      } finally {
        doc2.destroy()
        doc1.destroy()
      }
    }
  },
  {
    id: 'BUG-DIFFRENDERER-CONTENT-ALIAS',
    title: 'DiffRenderer getItemContent aliases length-1 prevDoc Content into nextDoc.store, enabling cross-doc StructStore corruption',
    targetPr: 'PR #5',
    run: () => {
      // Part A1 (ContentString direct aliasing): length-1 ContentString must be copied before assignment into nextDoc.store
      const runPartA1 = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        prevDoc.get('text').insert(0, 'a')
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          nextDoc.get('text').delete(0, 1)
          renderer.rejectChanges(Y.createID(1, 0))
          const prevItem = prevDoc.store.get(Y.createID(1, 0))
          const nextItem = nextDoc.store.get(Y.createID(1, 0))
          if (!(prevItem instanceof Y.Item) || !(nextItem instanceof Y.Item)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(A1): expected Item(1,0) in both prevDoc and nextDoc')
          }
          assertInvariant(
            nextItem.content !== prevItem.content,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(A1): nextDoc Item(1,0) aliases prevDoc live ContentString instance!'
          )
          assertInvariant(
            prevDoc.get('text').toString() === 'a' && nextDoc.get('text').toString() === 'a',
            `BUG-DIFFRENDERER-CONTENT-ALIAS(A1): expected "a" in both docs (prev="${prevDoc.get('text').toString()}", next="${nextDoc.get('text').toString()}")`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:A1:prevDoc' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:A1:nextDoc' })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part A2 (ContentString cross-doc StructStore corruption): merging adjacent rejected length-1 items in nextDoc must not mutate prevDoc's ContentString
      const runPartA2 = () => {
        const base = new Y.Doc({ gc: false })
        base.clientID = 1
        const baseBox = new Y.Node('box')
        base.get('root').insert(0, [baseBox])
        baseBox.insert(0, 'ab')

        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 2
        Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(base))
        const prevBox = prevDoc.get('root').get(0)
        if (!(prevBox instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(A2): setup expected prevBox Y.Node')
        }
        // Split (1,1..3,'ab') in prevDoc into two length-1 ContentString items: (1,1,'a') and (1,2,'b')
        prevBox.insert(1, 'X')

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 3
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(base))
        const nextBox = nextDoc.get('root').get(0)
        if (!(nextBox instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(A2): setup expected nextBox Y.Node')
        }
        // Delete 'ab' under gc:true so (1,1..3) becomes ContentDeleted(2)
        nextBox.delete(0, 2)
        // Delete parent box under UndoManager so box._item.deleted===true (preventing redoItem of child) while keeping (1,1..3) as Item
        const um = new Y.UndoManager(nextDoc.get('root'), { captureTimeout: 0 })
        nextDoc.get('root').delete(0, 1)

        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        /** @type {string | null} */
        let prevBoxTextBeforeAccept = null
        const cleanupListener = () => {
          if (prevBoxTextBeforeAccept === null) {
            prevBoxTextBeforeAccept = prevBox.toString()
          }
        }
        nextDoc.on('afterTransactionCleanup', cleanupListener)
        try {
          renderer.rejectChanges(Y.createID(1, 1), Y.createID(1, 1))
          assertInvariant(
            prevBoxTextBeforeAccept === '<box>aXb</box>',
            `BUG-DIFFRENDERER-CONTENT-ALIAS(A2): nextDoc merge mutated prevDoc live text to "${String(prevBoxTextBeforeAccept)}" (expected "<box>aXb</box>")`
          )
          const prevItem = prevDoc.store.get(Y.createID(1, 1))
          const nextItem = nextDoc.store.get(Y.createID(1, 1))
          if (!(prevItem instanceof Y.Item) || !(prevItem.content instanceof Y.ContentString)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(A2): expected prevDoc Item(1,1) with ContentString')
          }
          const prevContent = prevItem.content
          assertInvariant(
            prevItem.length === 1 && prevContent.getLength() === 1 && prevContent.str === 'a',
            `BUG-DIFFRENDERER-CONTENT-ALIAS(A2): prevDoc Item(1,1) corrupted: length=${prevItem.length}, content.str="${prevContent.str}" (len=${prevContent.getLength()})`
          )
          if (!(nextItem instanceof Y.Item)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(A2): expected nextDoc Item(1,1)')
          }
          assertInvariant(
            nextItem.content !== prevContent,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(A2): nextDoc Item(1,1) still aliases prevDoc ContentString!'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:A2:prevDoc' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:A2:nextDoc' })
        } finally {
          nextDoc.off('afterTransactionCleanup', cleanupListener)
          renderer.destroy()
          um.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
          base.destroy()
        }
      }

      // Part B1 (ContentAny direct aliasing): length-1 ContentAny must be copied before assignment into nextDoc.store
      const runPartB1 = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        prevDoc.get('arr').insert(0, [{ k: 1 }])
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          nextDoc.get('arr').delete(0, 1)
          renderer.rejectChanges(Y.createID(1, 0))
          const prevItem = prevDoc.store.get(Y.createID(1, 0))
          const nextItem = nextDoc.store.get(Y.createID(1, 0))
          if (!(prevItem instanceof Y.Item) || !(nextItem instanceof Y.Item)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(B1): expected Item(1,0) in both prevDoc and nextDoc')
          }
          assertInvariant(
            nextItem.content !== prevItem.content,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(B1): nextDoc Item(1,0) aliases prevDoc live ContentAny instance!'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:B1:prevDoc' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:B1:nextDoc' })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part B2 (ContentAny cross-doc StructStore corruption): merging adjacent rejected length-1 ContentAny items in nextDoc must not mutate prevDoc's ContentAny
      const runPartB2 = () => {
        const base = new Y.Doc({ gc: false })
        base.clientID = 1
        const baseBox = new Y.Node('box')
        base.get('root').insert(0, [baseBox])
        baseBox.insert(0, [{ k: 1 }, { k: 2 }])

        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 2
        Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(base))
        const prevBox = prevDoc.get('root').get(0)
        if (!(prevBox instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(B2): setup expected prevBox Y.Node')
        }
        prevBox.insert(1, [{ k: 99 }])

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 3
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(base))
        const nextBox = nextDoc.get('root').get(0)
        if (!(nextBox instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(B2): setup expected nextBox Y.Node')
        }
        nextBox.delete(0, 2)
        const um = new Y.UndoManager(nextDoc.get('root'), { captureTimeout: 0 })
        nextDoc.get('root').delete(0, 1)

        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          renderer.rejectChanges(Y.createID(1, 1), Y.createID(1, 1))
          const prevItem = prevDoc.store.get(Y.createID(1, 1))
          const nextItem = nextDoc.store.get(Y.createID(1, 1))
          if (!(prevItem instanceof Y.Item) || !(prevItem.content instanceof Y.ContentAny)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(B2): expected prevDoc Item(1,1) with ContentAny')
          }
          const prevContent = prevItem.content
          assertInvariant(
            prevItem.length === 1 && prevContent.getLength() === 1,
            `BUG-DIFFRENDERER-CONTENT-ALIAS(B2): prevDoc Item(1,1) ContentAny corrupted: length=${prevItem.length}, content.getLength()=${prevContent.getLength()}`
          )
          if (!(nextItem instanceof Y.Item)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(B2): expected nextDoc Item(1,1)')
          }
          assertInvariant(
            nextItem.content !== prevContent,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(B2): nextDoc Item(1,1) aliases prevDoc ContentAny!'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:B2:prevDoc' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:B2:nextDoc' })
        } finally {
          renderer.destroy()
          um.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
          base.destroy()
        }
      }

      // Part C (ContentType cross-doc aliasing + GC corruption): rejecting a deleted Y.Node must not alias prevDoc's live ContentType/YNode into nextDoc
      const runPartC = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const prevSection = new Y.Node('section')
        const prevP = new Y.Node('p')
        prevDoc.get('root').insert(0, [prevSection])
        prevSection.insert(0, [prevP])
        prevP.insert(0, 'hello')

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const nextSection = nextDoc.get('root').get(0)
        if (!(nextSection instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(C): setup expected nextSection Y.Node')
        }

        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          nextSection.delete(0, 1)
          renderer.rejectChanges(Y.createID(1, 1))
          const prevPItem = prevDoc.store.get(Y.createID(1, 1))
          const nextPItem = nextDoc.store.get(Y.createID(1, 1))
          if (
            !(prevPItem instanceof Y.Item) || !(prevPItem.content instanceof Y.ContentType) ||
            !(nextPItem instanceof Y.Item)
          ) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(C): expected Item(1,1) in both prevDoc and nextDoc')
          }
          const prevPContent = prevPItem.content
          assertInvariant(
            nextPItem.content instanceof Y.ContentDeleted && nextPItem.redone !== null,
            `BUG-DIFFRENDERER-CONTENT-ALIAS(C): expected deleted nextPItem(1,1) restored to ContentDeleted with redone, got ${nextPItem.content.constructor.name}`
          )
          const nextRedone = nextPItem.redone !== null ? nextDoc.store.get(nextPItem.redone) : null
          if (!(nextRedone instanceof Y.Item) || !(nextRedone.content instanceof Y.ContentType)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(C): expected restored live ContentType at nextPItem.redone')
          }
          const nextPContent = nextRedone.content
          assertInvariant(
            nextPContent !== prevPContent && nextPContent.type !== prevPContent.type,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(C): restored nextDoc ContentType aliases prevDoc live ContentType / YNode!'
          )
          assertInvariant(
            prevPContent.type._item === prevPItem && prevPContent.type.doc === prevDoc,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(C): prevDoc ContentType ownership pointers were corrupted'
          )
          assertInvariant(
            nextPContent.type._item === nextRedone && nextPContent.type.doc === nextDoc,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(C): restored nextDoc ContentType must be integrated (doc===nextDoc && _item===nextRedone)'
          )
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:C:nextDoc:afterReject' })
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:C:prevDoc:afterReject' })

          // Deleting nextSection under gc:true triggers ContentType.gc on nextPItem and must not touch prevDoc's prevP._start
          nextDoc.get('root').delete(0, 1)
          nextDoc.destroy()
          assertInvariant(
            prevPContent.type._start !== null,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(C): nextDoc GC/destroy wiped prevDoc prevP._start!'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:C:prevDoc:afterNextGc' })
        } finally {
          renderer.destroy()
          if (!nextDoc.isDestroyed) nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part D (gc:false non-ContentDeleted preservation): rejectChanges must NOT overwrite live ContentType on gc:false nextDoc
      const runPartD = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const prevSection = new Y.Node('section')
        const prevP = new Y.Node('p')
        prevDoc.get('root').insert(0, [prevSection])
        prevSection.insert(0, [prevP])
        prevP.insert(0, 'hello')

        const nextDoc = new Y.Doc({ gc: false })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const nextSection = nextDoc.get('root').get(0)
        if (!(nextSection instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(D): setup expected nextSection Y.Node')
        }
        const nextP = nextSection.get(0)
        if (!(nextP instanceof Y.Node)) {
          throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(D): setup expected nextP Y.Node')
        }

        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          nextSection.delete(0, 1)
          renderer.rejectChanges(Y.createID(1, 1))
          const nextPItem = nextDoc.store.get(Y.createID(1, 1))
          if (!(nextPItem instanceof Y.Item) || !(nextPItem.content instanceof Y.ContentType)) {
            throw new InvariantError('BUG-DIFFRENDERER-CONTENT-ALIAS(D): expected ContentType Item(1,1) in nextDoc')
          }
          assertInvariant(
            nextPItem.content.type === nextP && nextP._start !== null && nextP._item === nextPItem && nextP.doc === nextDoc,
            'BUG-DIFFRENDERER-CONTENT-ALIAS(D): rejectChanges overwrote live gc:false ContentType and orphaned nextP subtree!'
          )
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:D:nextDoc' })
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-CONTENT-ALIAS:D:prevDoc' })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      runPartA1()
      runPartA2()
      runPartB1()
      runPartB2()
      runPartC()
      runPartD()
    }
  },
  {
    id: 'BUG-DIFFRENDERER-REJECT-SUBTREE',
    title: 'DiffRenderer.rejectChanges wipes deleted ContentType subtree (incl. concurrent prevDoc inserts) under gc:false/true and leaks suggested-insert subtree attributions (AUDIT-01)',
    targetPr: 'PR #5',
    run: () => {
      // Part A (gc:false) & Part B (gc:true): deleting a ContentType in nextDoc while another peer
      // concurrently inserts children & updates attrs inside that ContentType in prevDoc, plus
      // pre-existing deleted content in prevDoc that must NOT be resurrected.
      /**
       * @param {boolean} nextGc
       * @param {string} tag
       */
      const runDeletedSubtreeCase = (nextGc, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        const peer3 = new Y.Doc({ gc: false })
        peer3.clientID = 3
        try {
          const prevRoot = prevDoc.get('root')
          const section = new Y.Node('section')
          const p = new Y.Node('p')
          section.insert(0, [p])
          prevRoot.insert(0, [section])
          p.setAttr('align', 'left')
          p.setAttr('align', 'center')
          p.setAttr('keep', 'yes')
          p.insert(0, 'old')
          p.insert(3, 'hello ', { bold: true })
          p.insert(9, 'world', { italic: true })
          const span = new Y.Node('span')
          p.insert(p.length, [span])
          span.setAttr('data-id', '7')
          span.insert(0, 'inner')
          // Delete 'old' in prevDoc BEFORE fork so rejecting <p>'s deletion must NOT resurrect 'old'
          p.delete(0, 3)

          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          Y.applyUpdate(peer3, Y.encodeStateAsUpdate(prevDoc))

          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            // nextDoc deletes <p> (in gc:true, <p> becomes ContentDeleted(1) and children become GC)
            const nextSection = nextDoc.get('root').get(0)
            if (!(nextSection instanceof Y.Node)) {
              throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected section in nextDoc`)
            }
            nextSection.delete(0, 1)

            // Concurrently, Peer 3 inserts '!' into <p> and updates attr 'align' -> 'right' on prevDoc
            const peer3Section = peer3.get('root').get(0)
            if (!(peer3Section instanceof Y.Node)) {
              throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected section in peer3`)
            }
            const peer3P = peer3Section.get(0)
            if (!(peer3P instanceof Y.Node)) {
              throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected p in peer3`)
            }
            peer3P.insert(peer3P.length, '!')
            peer3P.setAttr('align', 'right')
            Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(peer3))

            const expectedDelta = prevDoc.get('root').toDeltaDeep()

            // Reject the deletion of <p> (Item(1,1))
            renderer.rejectChanges(Y.createID(1, 1))

            const prevAfterDelta = prevDoc.get('root').toDeltaDeep()
            const nextAfterDelta = nextDoc.get('root').toDeltaDeep()
            assertInvariant(
              prevAfterDelta.equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc subtree corrupted/wiped!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(prevAfterDelta.toJSON())}`
            )
            assertInvariant(
              nextAfterDelta.equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): nextDoc subtree corrupted/wiped!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(nextAfterDelta.toJSON())}`
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): leftover attributions after rejectChanges`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          peer3.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part C: rejecting a suggested INSERT of a ContentType must clean up ALL descendant
      // attributions in renderer.inserts & renderer.attributed under both gc:false and gc:true.
      /**
       * @param {boolean} nextGc
       * @param {string} tag
       */
      const runRejectedInsertSubtreeCase = (nextGc, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        try {
          prevDoc.get('root').insert(0, 'base')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            const p = new Y.Node('p')
            p.setAttr('align', 'center')
            const child = new Y.Node('span')
            child.insert(0, 'suggested')
            p.insert(0, [child])
            nextDoc.get('root').insert(nextDoc.get('root').length, [p])

            renderer.rejectChanges(Y.createID(2, 0))

            const prevJson = JSON.stringify(prevDoc.get('root').toDeltaDeep().toJSON())
            const nextJson = JSON.stringify(nextDoc.get('root').toDeltaDeep().toJSON())
            assertInvariant(
              prevJson === nextJson && prevDoc.get('root').toString() === 'base',
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): rejected suggested ContentType insert not cleanly removed (prev=${prevJson}, next=${nextJson})`
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): rejecting suggested ContentType insert leaked descendant attributions (inserts=${renderer.inserts.isEmpty()}, deletes=${renderer.deletes.isEmpty()}, attributed=${renderer.attributed.isEmpty()})`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part D: gc:true deleted ContentType containing a nested ContentDoc must NOT alias prevDoc's live subdoc
      const runNestedContentDocIsolation = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        const sub = new Y.Doc({ guid: 'nested-sub-1' })
        try {
          const p = new Y.Node('p')
          p.insert(0, [sub])
          prevDoc.get('root').insert(0, [p])
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            nextDoc.get('root').delete(0, 1)
            renderer.rejectChanges(Y.createID(1, 0))
            const nextP = nextDoc.get('root').get(0)
            if (!(nextP instanceof Y.Node)) {
              throw new InvariantError('BUG-DIFFRENDERER-REJECT-SUBTREE(D): expected restored p in nextDoc')
            }
            const nextSub = nextP.get(0)
            assertInvariant(
              nextSub instanceof Y.Doc && nextSub.guid === 'nested-sub-1' && nextSub !== sub,
              'BUG-DIFFRENDERER-REJECT-SUBTREE(D): nested ContentDoc inside restored ContentType aliased prevDoc live subdoc or was lost!'
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REJECT-SUBTREE:D:prevDoc' })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REJECT-SUBTREE:D:nextDoc' })
          } finally {
            renderer.destroy()
          }
        } finally {
          sub.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part E (DiffReviewer Finding 1 & 3B, both gc:false & gc:true): nextDoc overwrites primitive
      // & nested ContentType map attrs + inserts draft text & draft child node inside <p> BEFORE
      // deleting <p>; rejectChanges must restore prevDoc's attrs/subtrees, never leak draft
      // attributions, and leave prevDoc.store.skips empty (even when drafts were GC'd into GC).
      /**
       * @param {boolean} nextGc
       * @param {string} tag
       */
      const runOverwrittenAttrAndDraftBeforeDelete = (nextGc, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        try {
          const prevRoot = prevDoc.get('root')
          const p = new Y.Node('p')
          prevRoot.insert(0, [p])
          p.setAttr('align', 'left')
          const metaNode = new Y.Node('meta')
          p.setAttr('meta', metaNode)
          metaNode.insert(0, 'orig-meta')
          p.insert(0, 'hello')

          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            const nextP = nextDoc.get('root').get(0)
            if (!(nextP instanceof Y.Node)) {
              throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected p in nextDoc`)
            }
            // Overwrite primitive attr + ContentType attr + add draft text & draft nested span, then delete <p>
            nextP.setAttr('align', 'center')
            const draftMeta = new Y.Node('meta')
            nextP.setAttr('meta', draftMeta)
            draftMeta.insert(0, 'draft-meta')
            nextP.insert(nextP.length, 'DRAFT')
            const draftSpan = new Y.Node('span')
            nextP.insert(nextP.length, [draftSpan])
            draftSpan.insert(0, 'draft-span')
            nextDoc.get('root').delete(0, 1)

            const expectedDelta = prevDoc.get('root').toDeltaDeep()
            renderer.rejectChanges(Y.createID(1, 0))

            assertInvariant(
              prevDoc.get('root').toDeltaDeep().equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc lost overwritten attr/meta!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(prevDoc.get('root').toDeltaDeep().toJSON())}`
            )
            assertInvariant(
              nextDoc.get('root').toDeltaDeep().equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): nextDoc lost overwritten attr/meta!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(nextDoc.get('root').toDeltaDeep().toJSON())}`
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): leaked draft attributions after rejectChanges`
            )
            assertInvariant(
              prevDoc.store.skips.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc.store.skips left permanent Skip gap`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part F (DiffReviewer Finding 2, both gc:false & gc:true): DiffRenderer constructed AFTER
      // nextDoc inserted draft text inside <p> and deleted <p> must NOT resurrect the deleted draft
      // into prevDoc and must leave zero attribution leaks / Skip gaps.
      /**
       * @param {boolean} nextGc
       * @param {string} tag
       */
      const runPostInsertDeleteDiffRendererDraftNonResurrection = (nextGc, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        try {
          const p = new Y.Node('p')
          prevDoc.get('root').insert(0, [p])
          p.insert(0, 'hello')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))

          const nextP = nextDoc.get('root').get(0)
          if (!(nextP instanceof Y.Node)) {
            throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected p in nextDoc`)
          }
          nextP.insert(nextP.length, 'SECRET_DRAFT')
          nextDoc.get('root').delete(0, 1)

          // Construct DiffRenderer AFTER insert+delete (so deleteDiff initially overlaps insertDiff)
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            const expectedDelta = prevDoc.get('root').toDeltaDeep()
            renderer.rejectChanges(Y.createID(1, 0))

            assertInvariant(
              prevDoc.get('root').toDeltaDeep().equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): resurrected SECRET_DRAFT into prevDoc!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(prevDoc.get('root').toDeltaDeep().toJSON())}`
            )
            assertInvariant(
              nextDoc.get('root').toDeltaDeep().equals(expectedDelta),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): resurrected SECRET_DRAFT into nextDoc!\n  expected: ${JSON.stringify(expectedDelta.toJSON())}\n  actual:   ${JSON.stringify(nextDoc.get('root').toDeltaDeep().toJSON())}`
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): leaked attributions after rejectChanges`
            )
            assertInvariant(
              prevDoc.store.skips.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc.store.skips left permanent Skip gap`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part G (DiffReviewer Finding 3A, both gc:false & gc:true, both rejectChanges & acceptChanges):
      // suggested <section> containing an already-deleted child <p>draft</p> must clean up all
      // descendants (even when GC'd into GC structs) without leaking attributions or Skip gaps.
      /**
       * @param {boolean} nextGc
       * @param {boolean} accept
       * @param {string} tag
       */
      const runSuggestedInsertWithDeletedChildType = (nextGc, accept, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        try {
          prevDoc.get('root').insert(0, 'base')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            const sec = new Y.Node('section')
            nextDoc.get('root').insert(nextDoc.get('root').length, [sec])
            const deletedChild = new Y.Node('p')
            sec.insert(0, [deletedChild])
            deletedChild.setAttr('k', 'v')
            deletedChild.insert(0, 'deleted-draft-child')
            sec.delete(0, 1) // child <p> is now deleted (and GC'd under gc:true) inside live suggested <section>

            if (accept) {
              renderer.acceptChanges(Y.createID(2, 0))
              assertInvariant(
                prevDoc.get('root').toDeltaDeep().equals(nextDoc.get('root').toDeltaDeep()),
                `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): accepted section drifted between prevDoc and nextDoc`
              )
            } else {
              renderer.rejectChanges(Y.createID(2, 0))
              assertInvariant(
                prevDoc.get('root').toString() === 'base' && nextDoc.get('root').toString() === 'base',
                `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): rejected section not cleanly removed`
              )
            }
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): leaked attributions for deleted child ContentType!`
            )
            assertInvariant(
              prevDoc.store.skips.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc.store.skips left permanent Skip gap`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part H (Sign-Off Reviewer Finding 1): accepting Suggestion 2 (<section> with deleted child
      // <p>draft</p>, gc:true) while earlier Suggestion 1 ('keep') from the same client remains
      // pending must sweep Suggestion 2's contiguous tail GC without leaking it, and after accepting
      // Suggestion 1 leave prevDoc.store.skips empty and all attribution sets empty.
      const runAcceptSecondSuggestionWithPendingFirst = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        try {
          prevDoc.get('root').insert(0, 'base')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            // Suggestion 1: 'keep' at (2, 0..4) before 'base'
            nextDoc.get('root').insert(0, 'keep')
            // Suggestion 2: <section> at (2, 4) after 'base' with a deleted child <p>draft</p>
            const sec = new Y.Node('section')
            nextDoc.get('root').insert(nextDoc.get('root').length, [sec])
            const child = new Y.Node('p')
            sec.insert(0, [child])
            child.setAttr('k', 'v')
            child.insert(0, 'deleted-draft-child')
            sec.delete(0, 1)

            // Accept ONLY Suggestion 2 while Suggestion 1 remains pending
            renderer.acceptChanges(Y.createID(2, 4))
            const remIns = renderer.inserts.clients.get(2)?.getIds() || []
            assertInvariant(
              remIns.length === 1 && remIns[0].clock === 0 && remIns[0].len === 4,
              `BUG-DIFFRENDERER-REJECT-SUBTREE(H): leaked tail GC after accepting Suggestion 2 (remaining=${JSON.stringify(remIns)})`
            )

            // Now accept Suggestion 1
            renderer.acceptChanges(Y.createID(2, 0))
            assertInvariant(
              prevDoc.get('root').toDeltaDeep().equals(nextDoc.get('root').toDeltaDeep()),
              'BUG-DIFFRENDERER-REJECT-SUBTREE(H): docs diverged after accepting both suggestions'
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              'BUG-DIFFRENDERER-REJECT-SUBTREE(H): leftover attributions after accepting both suggestions'
            )
            assertInvariant(
              prevDoc.store.skips.isEmpty(),
              'BUG-DIFFRENDERER-REJECT-SUBTREE(H): prevDoc.store.skips left Skip gap'
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REJECT-SUBTREE:H:prevDoc' })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REJECT-SUBTREE:H:nextDoc' })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part I (Sign-Off Reviewer Finding 2): acceptChanges on deleted prevDoc <p> containing
      // nextDoc draft + subsequent accepted edit under both gc:false and gc:true must not leak
      // draft attributions or create Skip gaps in prevDoc.store.
      /**
       * @param {boolean} nextGc
       * @param {string} tag
       */
      const runAcceptDeletedNodeWithDraft = (nextGc, tag) => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: nextGc })
        nextDoc.clientID = 2
        try {
          const p = new Y.Node('p')
          prevDoc.get('root').insert(0, [p])
          p.insert(0, 'hello')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          try {
            const nextP = nextDoc.get('root').get(0)
            if (!(nextP instanceof Y.Node)) {
              throw new InvariantError(`BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): expected p in nextDoc`)
            }
            nextP.insert(nextP.length, 'DRAFT')
            nextDoc.get('root').delete(0, 1)
            nextDoc.get('root').insert(0, 'after')

            renderer.acceptChanges(Y.createID(1, 0))
            assertInvariant(
              prevDoc.get('root').toDeltaDeep().equals(nextDoc.get('root').toDeltaDeep()),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): docs diverged after acceptChanges`
            )
            assertInvariant(
              renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): leaked draft attributions after acceptChanges`
            )
            assertInvariant(
              prevDoc.store.skips.isEmpty(),
              `BUG-DIFFRENDERER-REJECT-SUBTREE(${tag}): prevDoc.store.skips left permanent Skip gap`
            )
            verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:prevDoc` })
            verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-DIFFRENDERER-REJECT-SUBTREE:${tag}:nextDoc` })
          } finally {
            renderer.destroy()
          }
        } finally {
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      runDeletedSubtreeCase(false, 'A:gc=false')
      runDeletedSubtreeCase(true, 'B:gc=true')
      runRejectedInsertSubtreeCase(false, 'C1:insert-gc=false')
      runRejectedInsertSubtreeCase(true, 'C2:insert-gc=true')
      runNestedContentDocIsolation()
      runOverwrittenAttrAndDraftBeforeDelete(false, 'E1:gc=false')
      runOverwrittenAttrAndDraftBeforeDelete(true, 'E2:gc=true')
      runPostInsertDeleteDiffRendererDraftNonResurrection(false, 'F1:gc=false')
      runPostInsertDeleteDiffRendererDraftNonResurrection(true, 'F2:gc=true')
      runSuggestedInsertWithDeletedChildType(false, false, 'G1:reject-gc=false')
      runSuggestedInsertWithDeletedChildType(true, false, 'G2:reject-gc=true')
      runSuggestedInsertWithDeletedChildType(true, true, 'G3:accept-gc=true')
      runAcceptSecondSuggestionWithPendingFirst()
      runAcceptDeletedNodeWithDraft(false, 'I1:accept-del-gc=false')
      runAcceptDeletedNodeWithDraft(true, 'I2:accept-del-gc=true')
    }
  },
  {
    id: 'BUG-V2-OOM-PADDING',
    title: 'V2 RLE trailing/substream/prefix padding bypasses arr.length block cap & BlockSet.toIdSet emits zero-len add',
    targetPr: 'PR #5',
    run: () => {
      /**
       * Encode a UintOptRle run repeating `val` `count` times (`count >= 2`).
       *
       * @param {number} val
       * @param {number} count
       * @return {Uint8Array<ArrayBuffer>}
       */
      const encodeUintOptRleRepeat = (val, count) => {
        const enc = encoding.createEncoder()
        encoding.writeVarInt(enc, val === 0 ? -0 : -val)
        encoding.writeVarUint(enc, count - 2)
        return encoding.toUint8Array(enc)
      }

      /**
       * Build a valid origin-chained V2 ContentType RLE payload with optional padding vectors.
       * With `count = 200000` and `trailingZeros = 746`, produces the exact 36B core + 746B padding = 782B bomb.
       *
       * @param {number} count
       * @param {{ trailingZeros?: number, keyClockPad?: number, unreadStrPad?: number, binaryPrefixBytes?: number, dripTypeRefPeriod?: number }} [opts]
       * @return {Uint8Array<ArrayBuffer>}
       */
      const buildV2ContentTypeBomb = (count, opts = {}) => {
        const empty = new Uint8Array(0)
        const hasBinaryPrefix = (opts.binaryPrefixBytes ?? 0) > 0
        const totalCount = hasBinaryPrefix ? count + 1 : count
        const clientBytes = encodeUintOptRleRepeat(1, totalCount)
        const leftClockEnc = encoding.createEncoder()
        encoding.writeVarInt(leftClockEnc, 0)
        if (totalCount > 3) {
          encoding.writeVarInt(leftClockEnc, 3) // diff=+1 with repeat count
          encoding.writeVarUint(leftClockEnc, totalCount - 4)
        } else if (totalCount === 3) {
          encoding.writeVarInt(leftClockEnc, 2) // single diff=+1
        }
        // info: without binary prefix -> [7 (ContentType), 0 (count=1), 135 (ContentType|BIT8 forever)]
        // with binary prefix -> [3 (ContentBinary), 0 (count=1), 135 (ContentType|BIT8 forever)]
        const infoBytes = new Uint8Array([hasBinaryPrefix ? 3 : 7, 0, 135])
        const strEnc = encoding.createEncoder()
        encoding.writeVarString(strEnc, 'r' + 'x'.repeat(opts.unreadStrPad ?? 0))
        encoding.writeVarInt(strEnc, 1) // read only 'r'
        const parentInfoBytes = new Uint8Array([1])
        /** @type {Uint8Array} */
        let typeRefBytes
        if ((opts.dripTypeRefPeriod ?? 0) > 0) {
          // Periodic 4-byte drip in typeRefDecoder every `period` blocks: (period-1) zeros + 1 one.
          const period = opts.dripTypeRefPeriod ?? 1024
          const typeRefEnc = encoding.createEncoder()
          let rem = count
          while (rem > 0) {
            if (rem >= period) {
              encoding.writeVarInt(typeRefEnc, -0)
              encoding.writeVarUint(typeRefEnc, period - 3)
              encoding.writeVarInt(typeRefEnc, 1)
              rem -= period
            } else if (rem >= 2) {
              encoding.writeVarInt(typeRefEnc, -0)
              encoding.writeVarUint(typeRefEnc, rem - 2)
              rem = 0
            } else {
              encoding.writeVarInt(typeRefEnc, 0)
              rem = 0
            }
          }
          typeRefBytes = encoding.toUint8Array(typeRefEnc)
        } else {
          typeRefBytes = encodeUintOptRleRepeat(0, count)
        }
        const restEnc = encoding.createEncoder()
        encoding.writeVarUint(restEnc, 1) // numOfStateUpdates = 1
        encoding.writeVarUint(restEnc, totalCount)
        encoding.writeVarUint(restEnc, 0) // startClock = 0
        if (hasBinaryPrefix) {
          encoding.writeVarUint8Array(restEnc, new Uint8Array(opts.binaryPrefixBytes ?? 0))
        }
        encoding.writeVarUint(restEnc, 0) // empty deleteSet
        if ((opts.trailingZeros ?? 0) > 0) {
          encoding.writeUint8Array(restEnc, new Uint8Array(opts.trailingZeros ?? 0))
        }
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 0) // feature flag
        encoding.writeVarUint8Array(enc, (opts.keyClockPad ?? 0) > 0 ? new Uint8Array(opts.keyClockPad ?? 0) : empty)
        encoding.writeVarUint8Array(enc, clientBytes)
        encoding.writeVarUint8Array(enc, encoding.toUint8Array(leftClockEnc))
        encoding.writeVarUint8Array(enc, empty)
        encoding.writeVarUint8Array(enc, infoBytes)
        encoding.writeVarUint8Array(enc, encoding.toUint8Array(strEnc))
        encoding.writeVarUint8Array(enc, parentInfoBytes)
        encoding.writeVarUint8Array(enc, typeRefBytes)
        encoding.writeVarUint8Array(enc, empty)
        encoding.writeUint8Array(enc, encoding.toUint8Array(restEnc))
        return encoding.toUint8Array(enc)
      }

      /**
       * Assert that `fn` throws the exact V2 block limit error.
       *
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        /** @type {unknown} */
        let caught = null
        try {
          fn()
        } catch (err) {
          caught = err
        }
        assertInvariant(
          caught instanceof Error && caught.message === 'Update exceeds maximum block limit',
          `${label}: expected Error('Update exceeds maximum block limit'), got ${caught === null ? 'no throw' : String(caught)}`
        )
      }

      // Part A1: Exact 36-byte core V2 ContentType RLE payload + 746 trailing zero bytes (782B claiming 200,000 blocks)
      // plus a 16 KB trailing-zero bomb that bypasses the upfront remaining-bytes ceiling to exercise inner-loop enforcement.
      const core = buildV2ContentTypeBomb(200000)
      assertInvariant(
        core.byteLength === 36,
        `BUG-V2-OOM-PADDING(A1): expected 36-byte core payload, got ${core.byteLength}`
      )
      const trailingZeroBomb = buildV2ContentTypeBomb(200000, { trailingZeros: 746 })
      assertInvariant(
        trailingZeroBomb.byteLength === 782,
        `BUG-V2-OOM-PADDING(A1): expected 782-byte padded payload, got ${trailingZeroBomb.byteLength}`
      )
      const largeTrailingZeroBomb = buildV2ContentTypeBomb(200000, { trailingZeros: 16384 })
      const emptyDoc = new Y.Doc()
      const emptyV2 = Y.encodeStateAsUpdateV2(emptyDoc)
      emptyDoc.destroy()
      const targetDoc = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A1:applyUpdateV2)', () => {
          Y.applyUpdateV2(targetDoc, trailingZeroBomb)
        })
        assertInvariant(
          targetDoc.store.clients.size === 0,
          'BUG-V2-OOM-PADDING(A1:applyUpdateV2): rejected bomb must not mutate targetDoc.store'
        )
        assertThrows('BUG-V2-OOM-PADDING(A1:mergeUpdatesV2)', () => {
          Y.mergeUpdatesV2([trailingZeroBomb, emptyV2])
        })
        assertThrows('BUG-V2-OOM-PADDING(A1:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(trailingZeroBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A1:diffUpdateV2)', () => {
          Y.diffUpdateV2(trailingZeroBomb, new Uint8Array([0]))
        })
        assertThrows('BUG-V2-OOM-PADDING(A1:convertUpdateFormatV2ToV1)', () => {
          Y.convertUpdateFormatV2ToV1(trailingZeroBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A1:largePad:applyUpdateV2)', () => {
          Y.applyUpdateV2(targetDoc, largeTrailingZeroBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A1:largePad:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(largeTrailingZeroBomb)
        })
      } finally {
        targetDoc.destroy()
      }

      // Part A2: Sub-stream padding (16 KB unused keyClock bytes) and unread stringDecoder.str padding (16 KB)
      // Sized above 200,000 / maxV2BlocksPerByte so the inner-loop consumed-bytes check is genuinely exercised.
      const keyClockPaddedBomb = buildV2ContentTypeBomb(200000, { keyClockPad: 16384 })
      const unreadStrPaddedBomb = buildV2ContentTypeBomb(200000, { unreadStrPad: 16384 })
      const docA2 = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A2:keyClock:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA2, keyClockPaddedBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A2:keyClock:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(keyClockPaddedBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A2:unreadStr:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA2, unreadStrPaddedBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A2:unreadStr:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(unreadStrPaddedBomb)
        })
      } finally {
        docA2.destroy()
      }

      // Part A3: Credit-laundering attack (16 KB ContentBinary prefix + 200,000 RLE ContentType tail)
      // 16,384 * 16 = 262,144 > 200,000, so only the capped v2Budget token bucket rejects this attack.
      const binaryPrefixBomb = buildV2ContentTypeBomb(200000, { binaryPrefixBytes: 16384 })
      const docA3 = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A3:binaryPrefix:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA3, binaryPrefixBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A3:binaryPrefix:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(binaryPrefixBomb)
        })
      } finally {
        docA3.destroy()
      }

      // Part A4: Periodic 4-byte-drip bypass (816B alternating typeRef every 1,024 blocks -> 200,000 YNodes)
      // Both unpadded (upfront check) and 16 KB trailing-zero padded (inner-loop check) must be rejected.
      const dripBomb = buildV2ContentTypeBomb(200000, { dripTypeRefPeriod: 1024 })
      const dripBombPadded = buildV2ContentTypeBomb(200000, { dripTypeRefPeriod: 1024, trailingZeros: 16384 })
      const docA4Drip = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A4:drip:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA4Drip, dripBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A4:drip:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(dripBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A4:dripPadded:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA4Drip, dripBombPadded)
        })
        assertThrows('BUG-V2-OOM-PADDING(A4:dripPadded:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(dripBombPadded)
        })
      } finally {
        docA4Drip.destroy()
      }

      // Part A5: Streamed readUpdateV2 prefix isolation (100 KB already-consumed prefix before 36B bomb)
      const framedBuf = new Uint8Array(100000 + core.byteLength)
      framedBuf.set(core, 100000)
      const docA5 = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A5:streamPrefix:readUpdateV2)', () => {
          const streamDec = decoding.createDecoder(framedBuf)
          streamDec.pos = 100000
          Y.readUpdateV2(streamDec, docA5)
        })
      } finally {
        docA5.destroy()
      }

      // Part A6: Hard absolute ceiling (>125 KB padded bomb claiming 2,000,001 blocks so maxV2BlocksHard binds) rejected upfront with zero decoded structs
      const hugePaddedBomb = buildV2ContentTypeBomb(2000001, { trailingZeros: 131072 })
      const docA6 = new Y.Doc({ gc: false })
      try {
        assertThrows('BUG-V2-OOM-PADDING(A6:hardCap:applyUpdateV2)', () => {
          Y.applyUpdateV2(docA6, hugePaddedBomb)
        })
        assertThrows('BUG-V2-OOM-PADDING(A6:hardCap:decodeUpdateV2)', () => {
          Y.decodeUpdateV2(hugePaddedBomb)
        })
        const decA6 = new Y.UpdateDecoderV2(decoding.createDecoder(hugePaddedBomb))
        let a6Err = null
        try {
          Y.readUpdateV2(decA6.restDecoder, docA6, null, decA6)
        } catch (err) {
          a6Err = err
        }
        assertInvariant(
          a6Err !== null && String(a6Err).includes('Update exceeds maximum block limit') && decA6.infoDecoder.pos === 0,
          `BUG-V2-OOM-PADDING(A6:hardCap:upfront): expected upfront maxV2BlocksHard rejection with infoDecoder.pos===0, got err=${a6Err} pos=${decA6.infoDecoder.pos}`
        )
      } finally {
        docA6.destroy()
      }

      // Part A7: Positive compatibility — legitimate high-compression V2 docs must remain accepted
      const srcCompat1 = new Y.Doc({ gc: false })
      srcCompat1.clientID = 1234
      srcCompat1.get('table').insert(0, Array.from({ length: 4000 }, () => new Y.Node()))
      const compatV2a = Y.encodeStateAsUpdateV2(srcCompat1)
      srcCompat1.destroy()
      const dstCompat1 = new Y.Doc({ gc: false })
      try {
        Y.applyUpdateV2(dstCompat1, compatV2a)
        assertInvariant(
          dstCompat1.get('table').length === 4000,
          `BUG-V2-OOM-PADDING(A7:4000): expected 4000 nodes, got ${dstCompat1.get('table').length}`
        )
        assertInvariant(
          Y.decodeUpdateV2(compatV2a).structs.length === 4000,
          'BUG-V2-OOM-PADDING(A7:4000:decodeUpdateV2): expected 4000 structs'
        )
      } finally {
        dstCompat1.destroy()
      }

      // Single-run 10,000 empty Y.Node()s + 100 KB text in BOTH creation orders (no order-dependent false rejection)
      for (const tableFirst of [true, false]) {
        const srcOrder = new Y.Doc({ gc: false })
        srcOrder.clientID = tableFirst ? 1236 : 1237
        if (tableFirst) {
          srcOrder.get('table').insert(0, Array.from({ length: 10000 }, () => new Y.Node()))
          srcOrder.get('text').insert(0, 'Hello world! '.repeat(8000))
        } else {
          srcOrder.get('text').insert(0, 'Hello world! '.repeat(8000))
          srcOrder.get('table').insert(0, Array.from({ length: 10000 }, () => new Y.Node()))
        }
        const orderV2 = Y.encodeStateAsUpdateV2(srcOrder)
        srcOrder.destroy()
        const dstOrder = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(dstOrder, orderV2)
          assertInvariant(
            dstOrder.get('table').length === 10000 && dstOrder.get('text').length === 104000,
            `BUG-V2-OOM-PADDING(A7:10k+100KB:tableFirst=${tableFirst}): legitimate V2 doc was falsely rejected`
          )
          assertInvariant(
            Y.decodeUpdateV2(orderV2).structs.length === 10001,
            `BUG-V2-OOM-PADDING(A7:10k+100KB:decodeUpdateV2:tableFirst=${tableFirst}): expected 10001 structs`
          )
        } finally {
          dstOrder.destroy()
        }
      }

      // Legitimate nested spreadsheet exceeding maxV2BlocksBase (200 rows x 100 empty Y.Node() cells = 20,200 structs)
      /**
       * @param {number} clientID
       * @param {number} numRows
       */
      const makeNestedSheetV2 = (clientID, numRows) => {
        const d = new Y.Doc({ gc: false })
        d.clientID = clientID
        const rows = Array.from({ length: numRows }, () => {
          const row = new Y.Node()
          row.insert(0, Array.from({ length: 100 }, () => new Y.Node()))
          return row
        })
        d.get('sheet').insert(0, rows)
        const u = Y.encodeStateAsUpdateV2(d)
        d.destroy()
        return u
      }
      /**
       * @param {number} clientID
       * @param {number} count
       */
      const makeEmptyNodesV2 = (clientID, count) => {
        const d = new Y.Doc({ gc: false })
        d.clientID = clientID
        d.get('flat').insert(0, Array.from({ length: count }, () => new Y.Node()))
        const u = Y.encodeStateAsUpdateV2(d)
        d.destroy()
        return u
      }
      const compatV2b = makeNestedSheetV2(1235, 200)
      const dstCompat2 = new Y.Doc({ gc: false })
      try {
        Y.applyUpdateV2(dstCompat2, compatV2b)
        assertInvariant(
          dstCompat2.get('sheet').length === 200 && Y.decodeUpdateV2(compatV2b).structs.length === 20200,
          'BUG-V2-OOM-PADDING(A7:200x100): legitimate 20,200-node nested spreadsheet V2 doc was falsely rejected'
        )
      } finally {
        dstCompat2.destroy()
      }

      // Multi-client mergeUpdatesV2 round-trip in BOTH clientID orders (no order-dependent cliff above 16,384)
      for (const [cidFlat, cidSheet, numRows] of [[100, 200, 200], [200, 100, 200], [100, 200, 100], [200, 100, 100]]) {
        const uFlat = makeEmptyNodesV2(cidFlat, 10000)
        const uSheet = makeNestedSheetV2(cidSheet, numRows)
        const merged = Y.mergeUpdatesV2([uFlat, uSheet])
        const expectedStructs = 10000 + numRows * 101
        const dstMerged = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(dstMerged, merged)
          assertInvariant(
            dstMerged.get('flat').length === 10000 && dstMerged.get('sheet').length === numRows,
            `BUG-V2-OOM-PADDING(A7:merge:${cidFlat}/${cidSheet}/rows=${numRows}): merged V2 update rejected or corrupted`
          )
          assertInvariant(
            Y.decodeUpdateV2(merged).structs.length === expectedStructs,
            `BUG-V2-OOM-PADDING(A7:merge:decode:${cidFlat}/${cidSheet}/rows=${numRows}): expected ${expectedStructs} structs`
          )
        } finally {
          dstMerged.destroy()
        }
      }

      // Part B (BUG-BLOCKSET-TOIDSET-ZEROLEN): BlockSet.prototype.toIdSet() must guard lastLen > 0
      const bs = new BlockSet()
      bs.clients.set(1, { i: 0, refs: [new Y.Skip(Y.createID(1, 0), 5)] })
      bs.clients.set(2, { i: 0, refs: [] })
      bs.clients.set(3, {
        i: 0,
        refs: [
          new Y.Skip(Y.createID(3, 0), 2),
          new Y.GC(Y.createID(3, 2), 4),
          new Y.Skip(Y.createID(3, 6), 3)
        ]
      })
      bs.clients.set(4, {
        i: 0,
        refs: [
          new Y.Item(Y.createID(4, 0), null, null, null, null, 'text', null, new Y.ContentString('abc')),
          new Y.Skip(Y.createID(4, 3), 2),
          new Y.GC(Y.createID(4, 5), 2)
        ]
      })
      bs.clients.set(5, {
        i: 0,
        refs: [
          new Y.Item(Y.createID(5, 0), null, null, null, null, 'text', null, new Y.ContentString('xy')),
          new Y.Skip(Y.createID(5, 2), 4)
        ]
      })

      const origAdd = Y.IdSet.prototype.add
      /** @type {Array<{ client: number, clock: number, len: number }>} */
      const zeroLenAdds = []
      /**
       * @this {Y.IdSet}
       * @param {number} client
       * @param {number} clock
       * @param {number} len
       */
      Y.IdSet.prototype.add = function (client, clock, len) {
        if (len <= 0) {
          zeroLenAdds.push({ client, clock, len })
        }
        return origAdd.call(this, client, clock, len)
      }
      /** @type {Y.IdSet} */
      let idSet
      try {
        idSet = bs.toIdSet()
      } finally {
        Y.IdSet.prototype.add = origAdd
      }
      assertInvariant(
        zeroLenAdds.length === 0,
        `BUG-BLOCKSET-TOIDSET-ZEROLEN: BlockSet.toIdSet() called IdSet.add with len<=0: ${JSON.stringify(zeroLenAdds)}`
      )
      assertInvariant(
        idSet.clients.size === 3 && !idSet.clients.has(1) && !idSet.clients.has(2),
        `BUG-BLOCKSET-TOIDSET-ZEROLEN: expected only clients 3, 4 & 5, got ${Array.from(idSet.clients.keys()).join(',')}`
      )
      idSet.forEach((range, client) => {
        assertInvariant(
          range.len > 0,
          `BUG-BLOCKSET-TOIDSET-ZEROLEN: emitted zero-length IdRange (${client}, ${range.clock}, ${range.len})`
        )
      })
      assertInvariant(
        !idSet.has(1, 0) &&
        !idSet.has(3, 1) && idSet.has(3, 2) && idSet.has(3, 5) && !idSet.has(3, 6) &&
        idSet.has(4, 0) && idSet.has(4, 2) && !idSet.has(4, 3) && !idSet.has(4, 4) && idSet.has(4, 5) && idSet.has(4, 6) && !idSet.has(4, 7) &&
        idSet.has(5, 0) && idSet.has(5, 1) && !idSet.has(5, 2) && !idSet.has(5, 5),
        'BUG-BLOCKSET-TOIDSET-ZEROLEN: toIdSet() failed exact has() membership checks'
      )
    }
  },
  {
    id: 'BUG-UM-SPLIT-AND-NESTED-TX',
    title: 'UndoManager corrupts stacks on nested doc.transact undo/redo (AUDIT-03) and leaks split right-half after redoItem (AUDIT-07)',
    targetPr: 'PR #5',
    run: () => {
      // Part A (AUDIT-03 undo): doc.transact(() => um.undo()) must not wipe redoStack or push inverse onto undoStack
      const runPartA = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('text')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        let poppedCount = 0
        let poppedChangedSize = 0
        let poppedHadCurrStackItem = false
        /** @type {Array<string>} */
        const poppedTypes = []
        um.on('stack-item-popped', event => {
          poppedCount++
          poppedChangedSize = event.changedParentTypes.size
          poppedHadCurrStackItem = um.currStackItem === event.stackItem
          poppedTypes.push(event.type)
        })
        try {
          text.insert(0, 'A')
          um.stopCapturing()
          text.insert(1, 'B')
          um.stopCapturing()
          doc.transact(() => {
            um.undo()
          })
          assertInvariant(
            text.toString() === 'A',
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected text "A" after nested undo, got "${text.toString()}"`
          )
          assertInvariant(
            um.undoStack.length === 1 && um.redoStack.length === 1,
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected undoStack=1, redoStack=1 after nested undo, got undoStack=${um.undoStack.length}, redoStack=${um.redoStack.length}`
          )
          assertInvariant(
            poppedCount === 1 && poppedChangedSize > 0 && poppedTypes[0] === 'undo' && poppedHadCurrStackItem && um.currStackItem === null,
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected stack-item-popped with non-empty changedParentTypes and matching currStackItem (count=${poppedCount}, changedSize=${poppedChangedSize}, type=${String(poppedTypes[0])}, hadCurr=${poppedHadCurrStackItem})`
          )
          um.undo()
          assertInvariant(
            text.toString() === '',
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected text "" after 2nd undo, got "${text.toString()}"`
          )
          um.redo()
          assertInvariant(
            text.toString() === 'A',
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected text "A" after 1st redo, got "${text.toString()}"`
          )
          um.redo()
          assertInvariant(
            text.toString() === 'AB',
            `BUG-UM-SPLIT-AND-NESTED-TX(A): expected text "AB" after 2nd redo, got "${text.toString()}"`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-SPLIT-AND-NESTED-TX:A' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part B (AUDIT-03 redo): doc.transact(() => um.redo()) must not wipe remaining redoStack
      const runPartB = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('text')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        let poppedChangedSize = 0
        let poppedType = ''
        um.on('stack-item-popped', event => {
          poppedChangedSize = event.changedParentTypes.size
          poppedType = event.type
        })
        try {
          text.insert(0, 'A')
          um.stopCapturing()
          text.insert(1, 'B')
          um.stopCapturing()
          um.undo()
          um.undo()
          assertInvariant(
            text.toString() === '' && um.undoStack.length === 0 && um.redoStack.length === 2,
            `BUG-UM-SPLIT-AND-NESTED-TX(B): setup expected "", undo=0, redo=2; got "${text.toString()}", undo=${um.undoStack.length}, redo=${um.redoStack.length}`
          )
          poppedChangedSize = 0
          poppedType = ''
          doc.transact(() => {
            um.redo()
          })
          assertInvariant(
            text.toString() === 'A',
            `BUG-UM-SPLIT-AND-NESTED-TX(B): expected text "A" after nested redo, got "${text.toString()}"`
          )
          assertInvariant(
            um.undoStack.length === 1 && um.redoStack.length === 1,
            `BUG-UM-SPLIT-AND-NESTED-TX(B): expected undoStack=1, redoStack=1 after nested redo (remaining redo must not be wiped), got undoStack=${um.undoStack.length}, redoStack=${um.redoStack.length}`
          )
          assertInvariant(
            poppedChangedSize > 0 && poppedType === 'redo',
            `BUG-UM-SPLIT-AND-NESTED-TX(B): expected stack-item-popped for redo with non-empty changedParentTypes (changedSize=${poppedChangedSize}, type=${poppedType})`
          )
          um.redo()
          assertInvariant(
            text.toString() === 'AB',
            `BUG-UM-SPLIT-AND-NESTED-TX(B): expected text "AB" after 2nd redo, got "${text.toString()}"`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-SPLIT-AND-NESTED-TX:B' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part C (AUDIT-07): popStackItem must delete split right-half after redoItem -> getItemCleanStart splits an item queued for deletion
      const runPartC = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('text')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        try {
          text.insert(0, 'ab')
          um.stopCapturing()
          text.delete(0, 2)
          um.stopCapturing()
          um.undo()
          assertInvariant(
            text.toString() === 'ab',
            `BUG-UM-SPLIT-AND-NESTED-TX(C): setup expected "ab", got "${text.toString()}"`
          )
          const inserts = Y.createIdSet()
          inserts.add(1, 2, 2)
          const deletes = Y.createIdSet()
          deletes.add(1, 1, 1)
          Y.undoContentIds(doc, { inserts, deletes })
          assertInvariant(
            text.toString() === '',
            `BUG-UM-SPLIT-AND-NESTED-TX(C): popStackItem leaked split right-half after redoItem! Expected "", got "${text.toString()}"`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-SPLIT-AND-NESTED-TX:C' })
        } finally {
          um.destroy()
          doc.destroy()
        }

        // Part C2 (AUDIT-07 sibling): popStackItem must also redo split right-half when redoItem splits an item queued in itemsToRedo
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 1
        const text2 = doc2.get('text')
        const um2 = new Y.UndoManager(text2, { captureTimeout: 0 })
        try {
          text2.insert(0, 'ab')
          um2.stopCapturing()
          text2.delete(0, 2)
          um2.stopCapturing()
          um2.undo()
          text2.delete(0, 2)
          assertInvariant(
            text2.toString() === '',
            `BUG-UM-SPLIT-AND-NESTED-TX(C2): setup expected "", got "${text2.toString()}"`
          )
          const deletes2 = Y.createIdSet()
          deletes2.add(1, 1, 1)
          deletes2.add(1, 2, 2)
          Y.undoContentIds(doc2, { inserts: Y.createIdSet(), deletes: deletes2 })
          assertInvariant(
            text2.toString() === 'ab',
            `BUG-UM-SPLIT-AND-NESTED-TX(C2): popStackItem dropped split right-half in itemsToRedo! Expected "ab", got "${text2.toString()}"`
          )
          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-UM-SPLIT-AND-NESTED-TX:C2' })
        } finally {
          um2.destroy()
          doc2.destroy()
        }
      }

      // Part D (AUDIT-03 edge cases): nested clear() inside transact + deleteFilter throw cleanup (no currStackItem or keep leak)
      const runPartD = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('text')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        try {
          text.insert(0, 'A')
          um.stopCapturing()
          text.insert(1, 'B')
          um.stopCapturing()
          doc.transact(() => {
            um.undo()
            um.clear(false, true)
          })
          assertInvariant(
            text.toString() === 'A' && um.undoStack.length === 1 && um.redoStack.length === 0,
            `BUG-UM-SPLIT-AND-NESTED-TX(D:nestedClear): expected "A", undo=1, redo=0; got "${text.toString()}", undo=${um.undoStack.length}, redo=${um.redoStack.length}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }

        const doc2 = new Y.Doc({ gc: true })
        doc2.clientID = 1
        const text2 = doc2.get('text')
        let shouldThrow = false
        const um2 = new Y.UndoManager(text2, {
          captureTimeout: 0,
          deleteFilter: () => {
            if (shouldThrow) {
              throw new Error('boom-deleteFilter')
            }
            return true
          }
        })
        try {
          text2.insert(0, 'X')
          um2.stopCapturing()
          text2.delete(0, 1)
          text2.insert(0, 'Y')
          um2.stopCapturing()
          shouldThrow = true
          let threwDeleteFilter = false
          try {
            um2.undo()
          } catch (err) {
            threwDeleteFilter = String(err).includes('boom-deleteFilter')
          }
          assertInvariant(
            threwDeleteFilter,
            'BUG-UM-SPLIT-AND-NESTED-TX(D:deleteFilterThrow): expected deleteFilter throw to propagate'
          )
          shouldThrow = false
          assertInvariant(
            um2.currStackItem === null && !um2.undoing && !um2.redoing,
            'BUG-UM-SPLIT-AND-NESTED-TX(D:deleteFilterThrow): leaked currStackItem/undoing/redoing state'
          )
          // Subsequent undo/redo must still work cleanly
          um2.redo()
          assertInvariant(
            text2.toString() === 'Y',
            `BUG-UM-SPLIT-AND-NESTED-TX(D:deleteFilterThrow:recovery): expected "Y", got "${text2.toString()}"`
          )
          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-UM-SPLIT-AND-NESTED-TX:D' })
        } finally {
          um2.destroy()
          doc2.destroy()
        }
      }

      // Part E (AUDIT-03 reviewer P1 #1): observer-triggered um.undo() under gc:true must not be poisoned by prior tx's redo clear
      const runPartE = () => {
        for (const docScope of [false, true]) {
          const doc = new Y.Doc({ gc: true })
          doc.clientID = 1
          const text = doc.get('text')
          const um = new Y.UndoManager(docScope ? doc : text, { captureTimeout: 0 })
          try {
            text.insert(0, 'A')
            um.stopCapturing()
            text.insert(1, 'B')
            um.stopCapturing()
            // Also seed a pre-existing redoStack entry so txC's clearStacks creates a housekeeping tx
            text.insert(2, 'X')
            um.stopCapturing()
            um.undo()
            assertInvariant(
              text.toString() === 'AB' && um.undoStack.length === 2 && um.redoStack.length === 1,
              `BUG-UM-SPLIT-AND-NESTED-TX(E:setup:docScope=${docScope}): expected "AB", undo=2, redo=1; got "${text.toString()}", undo=${um.undoStack.length}, redo=${um.redoStack.length}`
            )
            let once = true
            text.observe(() => {
              if (once) {
                once = false
                um.undo()
              }
            })
            text.insert(2, 'C')
            assertInvariant(
              text.toString() === 'AC' && um.undoStack.length === 2 && um.redoStack.length === 1,
              `BUG-UM-SPLIT-AND-NESTED-TX(E:observerUndo:docScope=${docScope}): expected "AC", undo=2, redo=1; got "${text.toString()}", undo=${um.undoStack.length}, redo=${um.redoStack.length}`
            )
            um.redo()
            assertInvariant(
              text.toString() === 'ABC',
              `BUG-UM-SPLIT-AND-NESTED-TX(E:observerUndo:redo:docScope=${docScope}): expected "ABC" (Item B must not be prematurely GCd), got "${text.toString()}"`
            )
            um.clear()
            assertInvariant(
              um.undoStack.length === 0 && um.redoStack.length === 0,
              `BUG-UM-SPLIT-AND-NESTED-TX(E:clear:docScope=${docScope}): clear() must not push phantom StackItems (undo=${um.undoStack.length}, redo=${um.redoStack.length})`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-UM-SPLIT-AND-NESTED-TX:E:${docScope}` })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part F (AUDIT-03 reviewer P1 #2): reentrant undo/redo flag isolation, stack-item-popped reentrancy, and side-effect edit routing
      const runPartF = () => {
        // F1: Dual-flag stack inversion & doc-scoped no-op undo preserving redoStack
        for (const docScope of [false, true]) {
          const doc1 = new Y.Doc({ gc: false })
          doc1.clientID = 1
          const text1 = doc1.get('text')
          const um1 = new Y.UndoManager(docScope ? doc1 : text1, { captureTimeout: 0 })
          try {
            text1.insert(0, 'A')
            um1.stopCapturing()
            um1.undo()
            // No-op undo on empty undoStack must neither wipe redoStack nor push phantom undoStack entry
            um1.undo()
            assertInvariant(
              text1.toString() === '' && um1.undoStack.length === 0 && um1.redoStack.length === 1,
              `BUG-UM-SPLIT-AND-NESTED-TX(F1:noopUndo:docScope=${docScope}): expected "", undo=0, redo=1; got "${text1.toString()}", undo=${um1.undoStack.length}, redo=${um1.redoStack.length}`
            )
            let once = true
            doc1.on('afterAllTransactions', () => {
              if (once) {
                once = false
                um1.redo()
              }
            })
            um1.undo()
            assertInvariant(
              text1.toString() === 'A' && um1.undoStack.length === 1 && um1.redoStack.length === 0,
              `BUG-UM-SPLIT-AND-NESTED-TX(F1:dualFlag:docScope=${docScope}): expected "A", undo=1, redo=0; got "${text1.toString()}", undo=${um1.undoStack.length}, redo=${um1.redoStack.length}`
            )
          } finally {
            um1.destroy()
            doc1.destroy()
          }
        }

        // F2: Reentrant um.undo() inside stack-item-popped must not silently no-op
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 1
        const text2 = doc2.get('text')
        const um2 = new Y.UndoManager(text2, { captureTimeout: 0 })
        try {
          text2.insert(0, 'A')
          um2.stopCapturing()
          text2.insert(1, 'B')
          um2.stopCapturing()
          let done = false
          um2.on('stack-item-popped', () => {
            if (!done) {
              done = true
              um2.undo()
            }
          })
          um2.undo()
          assertInvariant(
            text2.toString() === '' && um2.undoStack.length === 0 && um2.redoStack.length === 2 && um2.currStackItem === null,
            `BUG-UM-SPLIT-AND-NESTED-TX(F2:poppedReentrantUndo): expected "", undo=0, redo=2; got "${text2.toString()}", undo=${um2.undoStack.length}, redo=${um2.redoStack.length}`
          )
        } finally {
          um2.destroy()
          doc2.destroy()
        }

        // F3: Normal edit inside stack-item-popped during top-level um.undo() must go onto undoStack with clean flags
        const doc3 = new Y.Doc({ gc: false })
        doc3.clientID = 1
        const text3 = doc3.get('text')
        const um3 = new Y.UndoManager(text3, { captureTimeout: 0 })
        try {
          text3.insert(0, 'A')
          um3.stopCapturing()
          let done = false
          let sawCleanAddState = false
          um3.on('stack-item-added', ev => {
            if (done && ev.type === 'undo') {
              sawCleanAddState = !um3.undoing && !um3.redoing && um3.currStackItem === null
            }
          })
          um3.on('stack-item-popped', () => {
            if (!done) {
              done = true
              text3.insert(0, 'Z')
            }
          })
          um3.undo()
          assertInvariant(
            text3.toString() === 'Z' && um3.undoStack.length === 1 && um3.redoStack.length === 0 && sawCleanAddState,
            `BUG-UM-SPLIT-AND-NESTED-TX(F3:poppedEdit): expected "Z", undo=1, redo=0, cleanState=true; got "${text3.toString()}", undo=${um3.undoStack.length}, redo=${um3.redoStack.length}, cleanState=${sawCleanAddState}`
          )
          um3.undo()
          assertInvariant(
            text3.toString() === '',
            `BUG-UM-SPLIT-AND-NESTED-TX(F3:poppedEdit:undoZ): expected "", got "${text3.toString()}"`
          )
        } finally {
          um3.destroy()
          doc3.destroy()
        }

        // F4: Normal edit inside type.observe during top-level um.undo() must go onto undoStack with clean flags
        const doc4 = new Y.Doc({ gc: false })
        doc4.clientID = 1
        const text4 = doc4.get('text')
        const um4 = new Y.UndoManager(text4, { captureTimeout: 0 })
        try {
          text4.insert(0, 'A')
          um4.stopCapturing()
          let done = false
          let sawCleanAddState = false
          um4.on('stack-item-added', ev => {
            if (done && ev.type === 'undo') {
              sawCleanAddState = !um4.undoing && !um4.redoing && um4.currStackItem === null
            }
          })
          text4.observe(ev => {
            if (!done && ev.transaction.origin === um4) {
              done = true
              text4.insert(0, 'Z')
            }
          })
          um4.undo()
          assertInvariant(
            text4.toString() === 'Z' && um4.undoStack.length === 1 && um4.redoStack.length === 0 && sawCleanAddState,
            `BUG-UM-SPLIT-AND-NESTED-TX(F4:observeEdit): expected "Z", undo=1, redo=0, cleanState=true; got "${text4.toString()}", undo=${um4.undoStack.length}, redo=${um4.redoStack.length}, cleanState=${sawCleanAddState}`
          )
        } finally {
          um4.destroy()
          doc4.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
      runPartF()
    }
  },
  {
    id: 'BUG-UM-GC-REDONE-AND-FILTER',
    title: 'ContentType GC bypasses gcFilter and wipes item.redone on descendants (breaking doc.gcFilter, Y.gcIdSet, and UndoManager)',
    targetPr: 'PR #5',
    run: () => {
      // Part A1: doc.gcFilter on gc:true doc must protect matching ContentType descendants (list + map)
      // while still GCing unprotected deleted ContentType subtrees
      const runPartA1 = () => {
        const doc = new Y.Doc({
          gc: true,
          gcFilter: item => !(item.id.client === 1 && (item.id.clock === 1 || item.id.clock === 16))
        })
        doc.clientID = 1
        try {
          const root = doc.get('root')
          const p = new Y.Node('p')
          root.insert(0, [p]) // Item(1, 0) ContentType(p)
          p.insert(0, 'secret-keep-me') // Item(1, 1..15) ContentString('secret-keep-me')
          const box = new Y.Node('box')
          root.insert(1, [box]) // Item(1, 15) ContentType(box)
          box.setAttr('k', 'secret-attr') // Item(1, 16) ContentAny(['secret-attr'])
          const drop = new Y.Node('drop')
          root.insert(2, [drop]) // Item(1, 17) ContentType(drop)
          drop.insert(0, 'bye') // Item(1, 18..21) ContentString('bye')

          root.delete(0, 3)

          const pStruct = doc.store.get(Y.createID(1, 0))
          const secretChild = doc.store.get(Y.createID(1, 1))
          assertInvariant(
            secretChild instanceof Y.Item &&
            secretChild.content instanceof Y.ContentString &&
            secretChild.content.str === 'secret-keep-me',
            `BUG-UM-GC-REDONE-AND-FILTER(A1): doc.gcFilter bypassed on list descendant Item(1,1) -> ${secretChild.constructor.name}`
          )
          assertInvariant(
            pStruct instanceof Y.Item && pStruct.content instanceof Y.ContentType,
            `BUG-UM-GC-REDONE-AND-FILTER(A1): parent Item(1,0) should remain ContentType while child is protected -> ${pStruct instanceof Y.Item ? pStruct.content.constructor.name : pStruct.constructor.name}`
          )

          const boxStruct = doc.store.get(Y.createID(1, 15))
          const secretAttr = doc.store.get(Y.createID(1, 16))
          assertInvariant(
            secretAttr instanceof Y.Item &&
            secretAttr.content instanceof Y.ContentAny &&
            secretAttr.content.arr[0] === 'secret-attr',
            `BUG-UM-GC-REDONE-AND-FILTER(A1): doc.gcFilter bypassed on map descendant Item(1,16) -> ${secretAttr.constructor.name}`
          )
          assertInvariant(
            boxStruct instanceof Y.Item && boxStruct.content instanceof Y.ContentType,
            `BUG-UM-GC-REDONE-AND-FILTER(A1): parent Item(1,15) should remain ContentType while map attr is protected -> ${boxStruct instanceof Y.Item ? boxStruct.content.constructor.name : boxStruct.constructor.name}`
          )

          const dropStruct = doc.store.get(Y.createID(1, 17))
          const byeStruct = doc.store.get(Y.createID(1, 18))
          assertInvariant(
            dropStruct instanceof Y.Item && dropStruct.content instanceof Y.ContentDeleted,
            `BUG-UM-GC-REDONE-AND-FILTER(A1): unprotected ContentType Item(1,17) was not GCd -> ${dropStruct instanceof Y.Item ? dropStruct.content.constructor.name : dropStruct.constructor.name}`
          )
          assertInvariant(
            byeStruct instanceof Y.GC,
            `BUG-UM-GC-REDONE-AND-FILTER(A1): unprotected descendant Item(1,18) was not replaced with GC -> ${byeStruct.constructor.name}`
          )

          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:A1' })
        } finally {
          doc.destroy()
        }
      }

      // Part A2: Y.gcIdSet(doc2, ds, customFilter) on gc:false doc must respect customFilter on descendants,
      // not collect un-GCd descendants outside ids, and still collect unprotected subtrees inside ids
      const runPartA2 = () => {
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 1
        try {
          const root2 = doc2.get('root')
          const p = new Y.Node('p')
          root2.insert(0, [p]) // Item(1, 0)
          p.insert(0, 'secret-keep-me') // Item(1, 1..15)
          const drop = new Y.Node('drop')
          root2.insert(1, [drop]) // Item(1, 15)
          drop.insert(0, 'bye') // Item(1, 16..19)

          root2.delete(0, 2)

          // Passing ONLY the parent ContentType ID (without its un-GCd descendant) must not wipe descendant
          const onlyDropParent = Y.createIdSet()
          onlyDropParent.add(1, 15, 1)
          Y.gcIdSet(doc2, onlyDropParent)
          const byeAfterPartial = doc2.store.get(Y.createID(1, 16))
          assertInvariant(
            byeAfterPartial instanceof Y.Item &&
            byeAfterPartial.content instanceof Y.ContentString &&
            byeAfterPartial.content.str === 'bye',
            `BUG-UM-GC-REDONE-AND-FILTER(A2): Y.gcIdSet wiped descendant Item(1,16) not present in ids -> ${byeAfterPartial.constructor.name}`
          )

          // Full DeleteSet with customFilter rejecting Item(1,1) must protect Item(1,1) and still GC drop subtree
          const ds = Y.createDeleteSetFromStructStore(doc2.store)
          Y.gcIdSet(doc2, ds, item => !(item.id.client === 1 && item.id.clock === 1))

          const secretChild = doc2.store.get(Y.createID(1, 1))
          assertInvariant(
            secretChild instanceof Y.Item &&
            secretChild.content instanceof Y.ContentString &&
            secretChild.content.str === 'secret-keep-me',
            `BUG-UM-GC-REDONE-AND-FILTER(A2): Y.gcIdSet customFilter bypassed on descendant Item(1,1) -> ${secretChild.constructor.name}`
          )
          const pStruct = doc2.store.get(Y.createID(1, 0))
          assertInvariant(
            pStruct instanceof Y.Item && pStruct.content instanceof Y.ContentType,
            `BUG-UM-GC-REDONE-AND-FILTER(A2): parent Item(1,0) should remain ContentType -> ${pStruct instanceof Y.Item ? pStruct.content.constructor.name : pStruct.constructor.name}`
          )
          const dropStruct = doc2.store.get(Y.createID(1, 15))
          const byeStruct = doc2.store.get(Y.createID(1, 16))
          assertInvariant(
            dropStruct instanceof Y.Item && dropStruct.content instanceof Y.ContentDeleted,
            `BUG-UM-GC-REDONE-AND-FILTER(A2): unprotected ContentType Item(1,15) was not GCd -> ${dropStruct instanceof Y.Item ? dropStruct.content.constructor.name : dropStruct.constructor.name}`
          )
          assertInvariant(
            byeStruct instanceof Y.GC,
            `BUG-UM-GC-REDONE-AND-FILTER(A2): unprotected descendant Item(1,16) was not replaced with GC -> ${byeStruct.constructor.name}`
          )

          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:A2' })
        } finally {
          doc2.destroy()
        }
      }

      // Part B: Y.gcIdSet after UndoManager undo must preserve item.redone on ContentType descendants
      // while downgrading their dead payload to ContentDeleted so string/binary memory is reclaimed
      const runPartB = () => {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 1
        const root = doc.get('root')
        const um = new Y.UndoManager(root, { captureTimeout: 0 })
        try {
          const p = new Y.Node('p')
          root.insert(0, [p]) // Item(1, 0) ContentType(p)
          um.stopCapturing()
          p.insert(0, 'hello') // Item(1, 1..6) ContentString('hello')
          um.stopCapturing()
          root.delete(0, 1) // deletes Item(1,0) & Item(1,1..6)
          um.stopCapturing()

          // 1st undo restores <p>hello</p>, sets redone on Item(1,0) & Item(1,1), and clears keep=false
          um.undo()
          const restoredP = root.get(0)
          assertInvariant(
            root.length === 1 && restoredP instanceof Y.Node && restoredP.toString() === '<p>hello</p>',
            `BUG-UM-GC-REDONE-AND-FILTER(B): expected '<p>hello</p>' after 1st undo, got len=${root.length}`
          )

          // Retroactive GC (even repeated) must NOT replace Item(1,1) with GC (would destroy Item(1,1).redone),
          // AND must reclaim its dead ContentString payload to ContentDeleted.
          Y.gcIdSet(doc, Y.createDeleteSetFromStructStore(doc.store))
          Y.gcIdSet(doc, Y.createDeleteSetFromStructStore(doc.store))

          const childStruct = doc.store.get(Y.createID(1, 1))
          assertInvariant(
            childStruct instanceof Y.Item &&
            childStruct.redone !== null &&
            childStruct.content instanceof Y.ContentDeleted,
            `BUG-UM-GC-REDONE-AND-FILTER(B): expected Item(redone!==null, ContentDeleted), got ${childStruct.constructor.name}(${childStruct instanceof Y.Item ? childStruct.content.constructor.name : 'n/a'})`
          )

          // 2nd undo must undo ONLY 'hello', leaving <p /> intact (not skip 'hello' and delete <p>!)
          um.undo()
          const afterSecondUndoP = root.get(0)
          assertInvariant(
            root.length === 1 &&
            afterSecondUndoP instanceof Y.Node &&
            afterSecondUndoP.name === 'p' &&
            afterSecondUndoP.length === 0 &&
            afterSecondUndoP.toString() === '<p />',
            `BUG-UM-GC-REDONE-AND-FILTER(B): 2nd um.undo() corrupted document (root.length=${root.length}, child=${afterSecondUndoP instanceof Y.Node ? afterSecondUndoP.toString() : String(afterSecondUndoP)}, expected '<p />')`
          )

          // 3rd undo removes <p></p> cleanly
          um.undo()
          assertInvariant(
            root.length === 0,
            `BUG-UM-GC-REDONE-AND-FILTER(B): 3rd um.undo() expected empty root, got length=${root.length}`
          )

          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:B' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part B2: Direct Item.prototype.gc(tr, true) must preserve this.redone !== null while reclaiming payload
      const runPartB2 = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('text')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        try {
          text.insert(0, 'abc')
          um.stopCapturing()
          text.delete(0, 3)
          um.stopCapturing()
          um.undo()
          assertInvariant(text.toString() === 'abc', `BUG-UM-GC-REDONE-AND-FILTER(B2): expected 'abc', got '${text.toString()}'`)

          doc.transact(tr => {
            const it = doc.store.get(Y.createID(1, 0))
            if (it instanceof Y.Item) {
              it.gc(tr, true)
            }
          })
          const structAfter = doc.store.get(Y.createID(1, 0))
          assertInvariant(
            structAfter instanceof Y.Item &&
            structAfter.redone !== null &&
            structAfter.content instanceof Y.ContentDeleted,
            `BUG-UM-GC-REDONE-AND-FILTER(B2): Item.gc(tr, true) expected Item(redone!==null, ContentDeleted), got ${structAfter.constructor.name}(${structAfter instanceof Y.Item ? structAfter.content.constructor.name : 'n/a'})`
          )
          // Calling Item.gc(tr, true, whitelistFilter) again on already-ContentDeleted redone item must not invoke gcFilter
          let filterCallsOnRedone = 0
          doc.transact(tr => {
            const it = doc.store.get(Y.createID(1, 0))
            if (it instanceof Y.Item) {
              it.gc(tr, true, () => { filterCallsOnRedone++; return false })
            }
          })
          assertInvariant(
            filterCallsOnRedone === 0 && doc.store.get(Y.createID(1, 0)) instanceof Y.Item,
            `BUG-UM-GC-REDONE-AND-FILTER(B2:repeat): Item.gc(tr, true) must not call gcFilter on ContentDeleted redone item (calls=${filterCallsOnRedone})`
          )
          // Calling Item.gc(tr, true, whitelistFilter) on already-ContentDeleted non-redone item must replace with GC
          const docGc = new Y.Doc({ gc: false })
          docGc.clientID = 1
          try {
            const pGc = new Y.Node('p')
            docGc.get('root').insert(0, [pGc]) // (1, 0)
            pGc.insert(0, 'xyz') // (1, 1..4)
            pGc.delete(0, 3)
            docGc.transact(tr => {
              const it = docGc.store.get(Y.createID(1, 1))
              if (it instanceof Y.Item) {
                it.gc(tr, false)
                let calls = 0
                it.gc(tr, true, item => { calls++; return item.content instanceof Y.ContentString })
                assertInvariant(
                  calls === 0,
                  `BUG-UM-GC-REDONE-AND-FILTER(B2:parentGCdContentDeleted): must not re-filter already ContentDeleted item (calls=${calls})`
                )
              }
            })
            assertInvariant(
              docGc.store.get(Y.createID(1, 1)) instanceof Y.GC,
              `BUG-UM-GC-REDONE-AND-FILTER(B2:parentGCdContentDeleted): expected GC struct, got ${docGc.store.get(Y.createID(1, 1)).constructor.name}`
            )
          } finally {
            docGc.destroy()
          }
          um.undo()
          assertInvariant(
            text.toString() === '',
            `BUG-UM-GC-REDONE-AND-FILTER(B2): 2nd undo failed after Item.gc(tr, true), got '${text.toString()}'`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:B2' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part C: Automatic gc:true transaction deleting parent ContentType must preserve child item.redone
      // while reclaiming ALL dead redone leaf payloads (multiple siblings, mixed !gcFilter + redone, and nested ContentType)
      const runPartC = () => {
        // C1: Multiple redone siblings (list + map) + !gcFilter sibling preceding a redone sibling
        const doc = new Y.Doc({
          gc: true,
          gcFilter: item => !(item.id.client === 1 && item.id.clock === 1)
        })
        doc.clientID = 1
        const root = doc.get('root')
        const um = new Y.UndoManager(root, { captureTimeout: 0 })
        try {
          const p = new Y.Node('p')
          root.insert(0, [p]) // (1, 0)
          p.insert(0, 'X') // (1, 1) protected by !gcFilter
          p.insert(1, [42]) // (1, 2) separator ContentAny so 'X' and 'hello' cannot merge
          p.insert(2, 'hello') // (1, 3..8)
          p.insert(7, [99]) // (1, 8) separator ContentAny so 'hello' and 'world' cannot merge
          p.insert(8, 'world') // (1, 9..14)
          p.setAttr('k', 'secret-map-payload') // (1, 14)
          um.stopCapturing()
          doc.transact(() => {
            p.delete(2, 5) // deletes 'hello' (1, 3..8)
            p.delete(3, 5) // deletes 'world' (1, 9..14)
            p.deleteAttr('k') // deletes 'k' (1, 14)
          })
          um.stopCapturing()
          um.undo() // sets redone on (1,3..8), (1,9..14), and (1,14), clears keep=false

          doc.transact(() => {
            root.delete(0, 1)
          }, 'remote')

          const keptByFilter = doc.store.get(Y.createID(1, 1))
          const redone1 = doc.store.get(Y.createID(1, 3))
          const redone2 = doc.store.get(Y.createID(1, 9))
          const redoneMap = doc.store.get(Y.createID(1, 14))
          assertInvariant(
            keptByFilter instanceof Y.Item && keptByFilter.content instanceof Y.ContentString && keptByFilter.content.str === 'X',
            'BUG-UM-GC-REDONE-AND-FILTER(C1): !gcFilter sibling (1,1) was unexpectedly collected'
          )
          assertInvariant(
            redone1 instanceof Y.Item && redone1.redone !== null && redone1.content instanceof Y.ContentDeleted &&
            redone2 instanceof Y.Item && redone2.redone !== null && redone2.content instanceof Y.ContentDeleted &&
            redoneMap instanceof Y.Item && redoneMap.redone !== null && redoneMap.content instanceof Y.ContentDeleted,
            'BUG-UM-GC-REDONE-AND-FILTER(C1): all redone siblings (list + map) after !gcFilter sibling must retain redone and reclaim payloads to ContentDeleted'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:C1' })
        } finally {
          um.destroy()
          doc.destroy()
        }

        // C2: Nested ContentType outer -> inner(redone) -> leaf(redone) must reclaim leaf payload on gc:true
        const doc2 = new Y.Doc({ gc: true })
        doc2.clientID = 1
        const root2 = doc2.get('root')
        const um2 = new Y.UndoManager(root2, { captureTimeout: 0 })
        try {
          const outer = new Y.Node('outer')
          root2.insert(0, [outer]) // (1, 0)
          const inner = new Y.Node('inner')
          outer.insert(0, [inner]) // (1, 1)
          inner.insert(0, 'HUGE-NESTED-PAYLOAD') // (1, 2..21)
          um2.stopCapturing()
          outer.delete(0, 1) // deletes inner & leaf
          um2.stopCapturing()
          um2.undo() // sets redone on inner (1,1) & leaf (1,2..21), clears keep=false

          doc2.transact(() => {
            root2.delete(0, 1)
          }, 'remote')

          const innerStruct = doc2.store.get(Y.createID(1, 1))
          const leafStruct = doc2.store.get(Y.createID(1, 2))
          assertInvariant(
            innerStruct instanceof Y.Item && innerStruct.redone !== null &&
            leafStruct instanceof Y.Item && leafStruct.redone !== null && leafStruct.content instanceof Y.ContentDeleted,
            `BUG-UM-GC-REDONE-AND-FILTER(C2): nested redone ContentType leaf must retain redone and reclaim payload to ContentDeleted (leaf=${leafStruct.constructor.name}/${leafStruct instanceof Y.Item ? leafStruct.content.constructor.name : 'n/a'})`
          )
          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:C2' })
        } finally {
          um2.destroy()
          doc2.destroy()
        }
      }

      // Part D: Content-inspecting whitelist gcFilter must be deterministic across multi-tx and
      // fragmented deleteSets (must not re-filter already-collected ContentDeleted descendants)
      const runPartD = () => {
        /** @param {Y.Item} item */
        const whitelistFilter = item => item.content instanceof Y.ContentString || item.content instanceof Y.ContentType
        for (const mode of ['two-tx', 'one-tx-contiguous', 'one-tx-fragmented', 'gcIdSet-fragmented']) {
          const doc = new Y.Doc({
            gc: mode !== 'gcIdSet-fragmented',
            gcFilter: whitelistFilter
          })
          doc.clientID = 1
          try {
            const root = doc.get('root')
            const p = new Y.Node('p')
            root.insert(0, [p]) // Item(1, 0)
            if (mode === 'one-tx-fragmented' || mode === 'gcIdSet-fragmented') {
              doc.get('other').insert(0, 'keep-alive') // Item(1, 1..11) splits deleteSet into 2 ranges
            }
            p.insert(0, 'hello') // Item(1, 1..6) or Item(1, 11..16)
            if (mode === 'two-tx') {
              p.delete(0, 5)
            }
            root.delete(0, 1)
            if (mode === 'gcIdSet-fragmented') {
              Y.gcIdSet(doc, Y.createDeleteSetFromStructStore(doc.store), whitelistFilter)
            }
            const pStruct = doc.store.get(Y.createID(1, 0))
            const cClock = (mode === 'one-tx-fragmented' || mode === 'gcIdSet-fragmented') ? 11 : 1
            const cStruct = doc.store.get(Y.createID(1, cClock))
            assertInvariant(
              pStruct instanceof Y.Item && pStruct.content instanceof Y.ContentDeleted,
              `BUG-UM-GC-REDONE-AND-FILTER(D:${mode}): whitelist gcFilter failed to GC parent ContentType -> ${pStruct instanceof Y.Item ? pStruct.content.constructor.name : pStruct.constructor.name}`
            )
            assertInvariant(
              cStruct instanceof Y.GC,
              `BUG-UM-GC-REDONE-AND-FILTER(D:${mode}): whitelist gcFilter failed to replace child with GC -> ${cStruct.constructor.name}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-UM-GC-REDONE-AND-FILTER:D:${mode}` })
          } finally {
            doc.destroy()
          }
        }
      }

      // Part E: Protected-ancestor memoization must keep sibling unprotected branches collectible
      // and handle deep nested chains with a protected leaf without stack overflow
      const runPartE = () => {
        // Branching tree: p -> { a -> keep, b -> drop }
        const docBranch = new Y.Doc({
          gc: true,
          gcFilter: item => !(item.id.client === 1 && item.id.clock === 2)
        })
        docBranch.clientID = 1
        try {
          const root = docBranch.get('root')
          const p = new Y.Node('p') // (1, 0)
          root.insert(0, [p])
          const branchA = new Y.Node('a') // (1, 1)
          p.insert(0, [branchA])
          branchA.insert(0, 'keep') // (1, 2..6)
          const branchB = new Y.Node('b') // (1, 6)
          p.insert(1, [branchB])
          branchB.insert(0, 'drop') // (1, 7..11)
          root.delete(0, 1)

          const pStruct = docBranch.store.get(Y.createID(1, 0))
          const aStruct = docBranch.store.get(Y.createID(1, 1))
          const keepStruct = docBranch.store.get(Y.createID(1, 2))
          const bStruct = docBranch.store.get(Y.createID(1, 6))
          const dropStruct = docBranch.store.get(Y.createID(1, 7))
          assertInvariant(
            pStruct instanceof Y.Item && pStruct.content instanceof Y.ContentType &&
            aStruct instanceof Y.Item && aStruct.content instanceof Y.ContentType &&
            keepStruct instanceof Y.Item && keepStruct.content instanceof Y.ContentString && keepStruct.content.str === 'keep',
            'BUG-UM-GC-REDONE-AND-FILTER(E:branch): protected ancestor/leaf was unexpectedly GCd'
          )
          assertInvariant(
            bStruct instanceof Y.Item && bStruct.content instanceof Y.ContentDeleted && dropStruct instanceof Y.GC,
            `BUG-UM-GC-REDONE-AND-FILTER(E:branch): unprotected sibling branchB was not GCd (b=${bStruct instanceof Y.Item ? bStruct.content.constructor.name : bStruct.constructor.name}, drop=${dropStruct.constructor.name})`
          )
          verifyDocInvariants(docBranch, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:E:branch' })
        } finally {
          docBranch.destroy()
        }

        // Deep nested chain (depth 1000) via Y.gcIdSet with protected leaf
        const depth = 1000
        const docDeep = new Y.Doc({ gc: false })
        docDeep.clientID = 1
        try {
          docDeep.transact(() => {
            let cur = docDeep.get('root')
            for (let i = 0; i < depth; i++) {
              const n = new Y.Node('n')
              cur.insert(0, [n])
              cur = n
            }
            cur.insert(0, 'leaf') // clock === depth
          })
          docDeep.get('root').delete(0, 1)
          Y.gcIdSet(docDeep, Y.createDeleteSetFromStructStore(docDeep.store), item => !(item.id.client === 1 && item.id.clock === depth))
          const leaf = docDeep.store.get(Y.createID(1, depth))
          assertInvariant(
            leaf instanceof Y.Item && leaf.content instanceof Y.ContentString && leaf.content.str === 'leaf',
            `BUG-UM-GC-REDONE-AND-FILTER(E:deep): deep protected leaf was GCd -> ${leaf.constructor.name}`
          )
          verifyDocInvariants(docDeep, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:E:deep' })
        } finally {
          docDeep.destroy()
        }
      }

      // Part F: Partial middle-slice Y.gcIdSet on a child ContentString inside a deleted ContentType,
      // plus explicit customFilter overriding doc.gcFilter = () => false
      const runPartF = () => {
        const doc = new Y.Doc({ gc: false, gcFilter: () => false })
        doc.clientID = 1
        try {
          const root = doc.get('root')
          const p = new Y.Node('p')
          root.insert(0, [p]) // (1, 0)
          p.insert(0, 'abcde') // (1, 1..6)
          root.delete(0, 1)

          // Collect parent + middle slice 'bc' only, overriding doc.gcFilter with () => true
          const partialIds = Y.createIdSet()
          partialIds.add(1, 0, 1)
          partialIds.add(1, 2, 2)
          Y.gcIdSet(doc, partialIds, () => true)

          const p1 = doc.store.get(Y.createID(1, 0))
          const left = doc.store.get(Y.createID(1, 1))
          const mid = doc.store.get(Y.createID(1, 2))
          const right = doc.store.get(Y.createID(1, 4))
          assertInvariant(
            p1 instanceof Y.Item && p1.content instanceof Y.ContentType &&
            left instanceof Y.Item && left.content instanceof Y.ContentString && left.content.str === 'a' &&
            mid instanceof Y.Item && mid.content instanceof Y.ContentDeleted &&
            right instanceof Y.Item && right.content instanceof Y.ContentString && right.content.str === 'de',
            'BUG-UM-GC-REDONE-AND-FILTER(F:partial): partial middle-slice gcIdSet failed to split/preserve uncovered slices'
          )

          // Second gcIdSet covering remaining slices + parent collects full subtree
          const restIds = Y.createIdSet()
          restIds.add(1, 0, 1)
          restIds.add(1, 1, 1)
          restIds.add(1, 4, 2)
          Y.gcIdSet(doc, restIds, () => true)

          const p2 = doc.store.get(Y.createID(1, 0))
          const childGc = doc.store.get(Y.createID(1, 1))
          assertInvariant(
            p2 instanceof Y.Item && p2.content instanceof Y.ContentDeleted && childGc instanceof Y.GC && childGc.length === 5,
            `BUG-UM-GC-REDONE-AND-FILTER(F:cleanup): expected parent ContentDeleted + merged GC(len=5), got p=${p2 instanceof Y.Item ? p2.content.constructor.name : p2.constructor.name}, child=${childGc.constructor.name}(len=${childGc.length})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-GC-REDONE-AND-FILTER:F' })
        } finally {
          doc.destroy()
        }
      }

      runPartA1()
      runPartA2()
      runPartB()
      runPartB2()
      runPartC()
      runPartD()
      runPartE()
      runPartF()
    }
  },
  {
    id: 'BUG-COLLAB-08-MERGED-MAP-REDO',
    title: 'UndoManager redoItem on merged deleted map Item creates live length>1 map head, leaking old values and crashing remote ContentType.gc (COLLAB-08)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Multi-client collaborative delete+merge+undo must create length===1 live map head,
      // never leak superseded values in updates, and never crash remote gc:true peers in ContentType.gc
      const runPartA = () => {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 2
        const rA = dA.get('r')
        const rB = dB.get('r')
        const cA = new Y.Node('c')
        rA.push([cA])
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const cB = rB.get(0)

        const umTrack = new Y.UndoManager(rA, { captureTimeout: 0, trackedOrigins: new Set([null, 'remote']) })
        const umLocal = new Y.UndoManager(rA, { captureTimeout: 500 })
        try {
          cB.setAttr('k', 'SENSITIVE_OLD_V0')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          cA.deleteAttr('k')
          cB.setAttr('k', 'v1')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          cA.deleteAttr('k') // merges (2,0) & (2,1) into length=2 deleted ContentAny map Item

          const beforeUndo = dA.store.get(Y.createID(2, 0))
          assertInvariant(
            beforeUndo instanceof Y.Item && beforeUndo.length === 2 && beforeUndo.deleted,
            `BUG-COLLAB-08(A:setup): expected merged deleted Item(2,0) length=2, got ${beforeUndo.constructor.name}(len=${beforeUndo.length})`
          )

          umLocal.undo()
          const headA = cA._map.get('k')
          assertInvariant(
            headA !== undefined && !headA.deleted && headA.length === 1 && headA.content.getContent().length === 1 && headA.content.getContent()[0] === 'v1',
            `BUG-COLLAB-08(A:head): expected live length=1 map head ['v1'], got len=${headA?.length}, content=${JSON.stringify(headA?.content.getContent())}`
          )
          // Sync to dB and verify SENSITIVE_OLD_V0 is NOT leaked in the live redo update
          const redoDiff = Y.encodeStateAsUpdate(dA, Y.encodeStateVector(dB))
          const leakedOld = Buffer.from(redoDiff).includes(Buffer.from('SENSITIVE_OLD_V0'))
          assertInvariant(
            !leakedOld,
            'BUG-COLLAB-08(A:leak): superseded value SENSITIVE_OLD_V0 was leaked in redo update!'
          )
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            cA.getAttr('k') === 'v1' && cB.getAttr('k') === 'v1',
            `BUG-COLLAB-08(A:sync): expected 'v1' on both peers, got A=${String(cA.getAttr('k'))}, B=${String(cB.getAttr('k'))}`
          )

          // Undo via second UndoManager + delete parent node -> must NOT crash remote gc:true ContentType.gc!
          umTrack.undo()
          umTrack.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          rA.delete(0, 1)
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            rA.length === 0 && rB.length === 0,
            `BUG-COLLAB-08(A:deleteParent): expected empty roots on both peers, got A=${rA.length}, B=${rB.length}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-08:A:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-08:A:dB' })
        } finally {
          umTrack.destroy()
          umLocal.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B: Same-client setAttr('k', 'v0') in tx1, then setAttr('k', 'v1') + deleteAttr('k') in tx2
      // merges (1,0) & (1,1) into length=2; um.undo() must restore 'v0' (NOT 'v1' and NOT length=2)
      const runPartB = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        const um = new Y.UndoManager(m, { captureTimeout: 0 })
        try {
          m.setAttr('k', 'v0')
          um.stopCapturing()
          doc.transact(() => {
            m.setAttr('k', 'v1')
            m.deleteAttr('k')
          })
          um.stopCapturing()
          um.undo()
          const head = m._map.get('k')
          assertInvariant(
            m.getAttr('k') === 'v0' && head !== undefined && !head.deleted && head.length === 1,
            `BUG-COLLAB-08(B): expected live length=1 head 'v0', got val=${String(m.getAttr('k'))}, len=${head?.length}`
          )
          um.redo()
          assertInvariant(
            !m.hasAttr('k'),
            `BUG-COLLAB-08(B:redo): expected deleted attr after redo, got ${String(m.getAttr('k'))}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-08:B' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part C: 3-element merged deleted map item via undoContentIds must restore ONLY length===1 last element ['v2']
      const runPartC = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        try {
          m.setAttr('k', 'v0')
          m.setAttr('k', 'v1')
          m.setAttr('k', 'v2')
          m.deleteAttr('k')
          const merged = doc.store.get(Y.createID(1, 0))
          assertInvariant(
            merged instanceof Y.Item && merged.length === 3 && merged.deleted,
            `BUG-COLLAB-08(C:setup): expected merged deleted length=3 Item, got len=${merged.length}`
          )
          const deletes = Y.createIdSet()
          deletes.add(1, 0, 3)
          Y.undoContentIds(doc, { inserts: Y.createIdSet(), deletes })
          const head = m._map.get('k')
          assertInvariant(
            m.getAttr('k') === 'v2' && head !== undefined && !head.deleted && head.length === 1 && head.content.getContent().length === 1,
            `BUG-COLLAB-08(C): expected live length=1 head 'v2', got val=${String(m.getAttr('k'))}, len=${head?.length}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-08:C' })
        } finally {
          doc.destroy()
        }
      }

      // Part D: Defense-in-depth — deleting parent ContentType with an already-split undeleted non-head map item
      // (e.g., synced from an unpatched peer) must not crash ContentType.gc under gc:true
      const runPartD = () => {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 1
        const root = doc.get('r')
        try {
          const c = new Y.Node('c')
          root.push([c]) // (1, 0)
          // Craft a legacy live length=2 map Item integrated directly into c, then split & delete only its head clock
          doc.transact(tr => {
            const legacy = new Y.Item(
              Y.createID(99, 0),
              null, null,
              null, null,
              c,
              'k',
              new Y.ContentAny(['legacy-v0', 'legacy-v1'])
            )
            legacy.integrate(tr, 0)
          }, 'remote')
          // Split at (99, 1) and delete only (99, 1), leaving non-head (99, 0) undeleted
          doc.transact(tr => {
            const head = Y.getItemCleanStart(tr, Y.createID(99, 1))
            head.delete(tr)
          }, 'remote')
          // Deleting parent c under gc:true must NOT throw Error: Unexpected case in ContentType.gc
          root.delete(0, 1)
          assertInvariant(
            root.length === 0,
            `BUG-COLLAB-08(D): expected empty root, got ${root.length}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-08:D' })
        } finally {
          doc.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
    }
  },
  {
    id: 'BUG-COLLAB-01-CONCURRENT-SETATTR-UNDO',
    title: 'Concurrent setAttr (higher clientID wins LWW) + undo() silently deletes map attribute to undefined across all peers (COLLAB-01)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Concurrent overwrite over 'v0' (both gc:true and gc:false, both clientID orders) must never wipe attr to undefined
      const runPartA = () => {
        for (const gc of [true, false]) {
          for (const [cidA, cidB] of [[2, 1], [1, 2]]) {
            const dA = new Y.Doc({ gc })
            dA.clientID = cidA
            const dB = new Y.Doc({ gc })
            dB.clientID = cidB
            const mA = dA.get('m')
            const mB = dB.get('m')
            mA.setAttr('k', 'v0')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
            try {
              mA.setAttr('k', 'vA')
              mB.setAttr('k', 'vB')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              const expectedWinner = cidA > cidB ? 'vA' : 'vB'
              assertInvariant(
                mA.getAttr('k') === expectedWinner && mB.getAttr('k') === expectedWinner,
                `BUG-COLLAB-01(A:setup:gc=${gc}:cid=${cidA}/${cidB}): expected ${expectedWinner}`
              )
              umA.undo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                mA.hasAttr('k') && mB.hasAttr('k') && mA.getAttr('k') === expectedWinner && mB.getAttr('k') === expectedWinner,
                `BUG-COLLAB-01(A:gc=${gc}:cid=${cidA}/${cidB}): concurrent setAttr + undo wiped attr! Expected '${expectedWinner}', got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-01:A:dA:${gc}:${cidA}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-01:A:dB:${gc}:${cidA}` })
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }
        }
      }

      // Part B: Concurrent creation on empty map (both gc:true and gc:false) must never wipe attr to undefined
      const runPartB = () => {
        for (const gc of [true, false]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 2
          const dB = new Y.Doc({ gc })
          dB.clientID = 1
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
          try {
            mA.setAttr('k', 'vA')
            mB.setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === 'vA' && mB.getAttr('k') === 'vA',
              `BUG-COLLAB-01(B:gc=${gc}): concurrent creation + undo wiped attr! Got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-01:B:dA:${gc}` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-01:B:dB:${gc}` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part C: Sequential (non-concurrent) remote deleteAttr before local setAttr MUST still undo cleanly to undefined
      const runPartC = () => {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mB.setAttr('k', 'vB')
          mB.deleteAttr('k')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          mA.setAttr('k', 'vA')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            !mA.hasAttr('k') && !mB.hasAttr('k'),
            `BUG-COLLAB-01(C:sequential): sequential deleteAttr -> setAttr -> undo must delete k! Got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-01:C:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-01:C:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part D: Multi-step undo after concurrent creation/overwrite + subsequent local setAttr,
      // plus explicit deleteAttr -> undo -> redo and ignoreRemoteAttributeChanges:true non-regression
      const runPartD = () => {
        // D1: Concurrent creation -> sync -> local overwrite 'vA2' -> 1st undo restores 'vA', 2nd undo preserves 'vA'
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mA.setAttr('k', 'vA')
          mB.setAttr('k', 'vB')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          mA.setAttr('k', 'vA2')
          umA.undo()
          assertInvariant(
            mA.getAttr('k') === 'vA',
            `BUG-COLLAB-01(D1:1stUndo): expected 'vA', got ${String(mA.getAttr('k'))}`
          )
          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA' && mB.getAttr('k') === 'vA',
            `BUG-COLLAB-01(D1:2ndUndo): 2nd undo after redone concurrent creation must not wipe k! Got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
          // Explicit deleteAttr -> undo -> redo must still work cleanly
          mA.deleteAttr('k')
          assertInvariant(!mA.hasAttr('k'), 'BUG-COLLAB-01(D1:delete): expected deleted')
          umA.undo()
          assertInvariant(mA.getAttr('k') === 'vA', 'BUG-COLLAB-01(D1:undoDelete): expected restored vA')
          umA.redo()
          assertInvariant(!mA.hasAttr('k'), 'BUG-COLLAB-01(D1:redoDelete): expected re-deleted')
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-01:D1:dA' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }

        // D2: Mixed transaction with conflicted 'k' + unconflicted 'k2' + text undoes unconflicted parts only
        const dA2 = new Y.Doc({ gc: true })
        dA2.clientID = 2
        const dB2 = new Y.Doc({ gc: true })
        dB2.clientID = 1
        const rootA2 = dA2.get('root')
        const rootB2 = dB2.get('root')
        rootA2.setAttr('k', 'v0')
        Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
        const umA2 = new Y.UndoManager(rootA2, { captureTimeout: 0 })
        try {
          dA2.transact(() => {
            rootA2.setAttr('k', 'vA')
            rootA2.setAttr('k2', 'onlyA')
            rootA2.insert(0, 'hello')
          })
          rootB2.setAttr('k', 'vB')
          Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          umA2.undo()
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          assertInvariant(
            rootA2.getAttr('k') === 'vA' && rootB2.getAttr('k') === 'vA' &&
            !rootA2.hasAttr('k2') && !rootB2.hasAttr('k2') &&
            rootA2.length === 0 && rootB2.length === 0,
            `BUG-COLLAB-01(D2:mixedTx): expected k='vA', k2=undefined, len=0; got k=${String(rootA2.getAttr('k'))}, k2=${String(rootA2.getAttr('k2'))}, len=${rootA2.length}`
          )
          verifyDocInvariants(dA2, { expectNoPending: true, label: 'BUG-COLLAB-01:D2:dA' })
          verifyDocInvariants(dB2, { expectNoPending: true, label: 'BUG-COLLAB-01:D2:dB' })
        } finally {
          umA2.destroy()
          dA2.destroy()
          dB2.destroy()
        }

        // D3: ignoreRemoteAttributeChanges:true must still overwrite back to 'v0'
        const dA3 = new Y.Doc({ gc: false })
        dA3.clientID = 2
        const dB3 = new Y.Doc({ gc: false })
        dB3.clientID = 1
        const mA3 = dA3.get('m')
        const mB3 = dB3.get('m')
        mA3.setAttr('k', 'v0')
        Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
        const umA3 = new Y.UndoManager(mA3, { captureTimeout: 0, ignoreRemoteAttributeChanges: true })
        try {
          mA3.setAttr('k', 'vA')
          mB3.setAttr('k', 'vB')
          Y.applyUpdate(dA3, Y.encodeStateAsUpdate(dB3), 'remote')
          Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
          umA3.undo()
          Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
          assertInvariant(
            mA3.getAttr('k') === 'v0' && mB3.getAttr('k') === 'v0',
            `BUG-COLLAB-01(D3:ignoreRemote=true): expected 'v0', got A=${String(mA3.getAttr('k'))}, B=${String(mB3.getAttr('k'))}`
          )
        } finally {
          umA3.destroy()
          dA3.destroy()
          dB3.destroy()
        }
      }

      // Part E (reviewer P1 #1 & P1 #2): multi-setAttr within one tx/captureTimeout on empty map + 2-hop redone chain
      const runPartE = () => {
        // E1: vA1 -> vA2, vA1 -> vA2 -> vA3 (merged), and vA1 -> deleteAttr -> vA2 within one capture interval concurrent with vB
        for (const mode of ['two-writes', 'three-merged', 'delete-recreate']) {
          const dA = new Y.Doc({ gc: true })
          dA.clientID = 2
          const dB = new Y.Doc({ gc: true })
          dB.clientID = 1
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout: 500 })
          try {
            if (mode === 'two-writes') {
              mA.setAttr('k', 'vA1')
              mA.setAttr('k', 'vA2')
            } else if (mode === 'three-merged') {
              mA.setAttr('k', 'vA1')
              mA.setAttr('k', 'vA2')
              mA.setAttr('k', 'vA3')
            } else {
              mA.setAttr('k', 'vA1')
              mA.deleteAttr('k')
              mA.setAttr('k', 'vA2')
            }
            const expectedVal = mode === 'three-merged' ? 'vA3' : 'vA2'
            mB.setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === expectedVal && mB.getAttr('k') === expectedVal,
              `BUG-COLLAB-01(E1:${mode}): multi-write capture interval + undo wiped k! Expected '${expectedVal}', got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-01:E1:dA:${mode}` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-01:E1:dB:${mode}` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // E2: Non-regression — sequential vA1 -> remote deleteAttr -> vA2 within captureTimeout MUST still undo cleanly to undefined
        const dA2 = new Y.Doc({ gc: true })
        dA2.clientID = 2
        const dB2 = new Y.Doc({ gc: true })
        dB2.clientID = 1
        const mA2 = dA2.get('m')
        const mB2 = dB2.get('m')
        const umA2 = new Y.UndoManager(mA2, { captureTimeout: 500 })
        try {
          mA2.setAttr('k', 'vA1')
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          mB2.deleteAttr('k')
          Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
          mA2.setAttr('k', 'vA2')
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          umA2.undo()
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          assertInvariant(
            !mA2.hasAttr('k') && !mB2.hasAttr('k'),
            `BUG-COLLAB-01(E2:remoteDeleteMidInterval): expected k=undefined after undo, got A=${String(mA2.getAttr('k'))}, B=${String(mB2.getAttr('k'))}`
          )
        } finally {
          umA2.destroy()
          dA2.destroy()
          dB2.destroy()
        }

        // E3: 2-hop redone chain with concurrent sibling integrated at intermediate hop must not wipe k
        const dA3 = new Y.Doc({ gc: true })
        dA3.clientID = 2
        const dB3 = new Y.Doc({ gc: true })
        dB3.clientID = 1
        const mA3 = dA3.get('m')
        const mB3 = dB3.get('m')
        const umA3 = new Y.UndoManager(mA3, { captureTimeout: 0 })
        try {
          mA3.setAttr('k', 'vA') // (2,0) S1
          mA3.deleteAttr('k') // S2
          Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
          umA3.undo() // pops S2 -> (2,1) 'vA', (2,0).redone = (2,1)
          mB3.setAttr('k', 'vB') // (1,0) concurrent with undo of S2
          Y.applyUpdate(dA3, Y.encodeStateAsUpdate(dB3), 'remote')
          Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
          mA3.setAttr('k', 'vA2') // (2,2) S3
          umA3.undo() // pops S3 -> (2,3) 'vA', (2,1).redone = (2,3)
          umA3.undo() // pops S1 -> 2-hop chain (2,0)->(2,1)->(2,3) with (1,0) at hop (2,1)
          Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
          assertInvariant(
            mA3.getAttr('k') === 'vA' && mB3.getAttr('k') === 'vA',
            `BUG-COLLAB-01(E3:2hopRedone): 2-hop redone chain missed intermediate concurrent sibling! Got A=${String(mA3.getAttr('k'))}, B=${String(mB3.getAttr('k'))}`
          )
          verifyDocInvariants(dA3, { expectNoPending: true, label: 'BUG-COLLAB-01:E3:dA' })
          verifyDocInvariants(dB3, { expectNoPending: true, label: 'BUG-COLLAB-01:E3:dB' })
        } finally {
          umA3.destroy()
          dA3.destroy()
          dB3.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-DIFFRENDERER-LWW-REJECT',
    title: 'DiffRenderer rejectChanges/rejectAllChanges accepts rejected draft map attributes into prevDoc on concurrent LWW delete (BUG-3)',
    targetPr: 'PR #5',
    run: () => {
      for (const gc of [false, true]) {
        for (const mode of ['rejectChanges', 'rejectAllChanges']) {
          // Part A: Fresh key — prevDoc concurrently sets + deletes 'k' while higher-clientID nextDoc suggests 'REJECTED_DRAFT'
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            const dr = new Y.DiffRenderer(prev, next)
            try {
              const rootPrev = prev.get('r')
              const rootNext = next.get('r')
              rootNext.setAttr('k', 'REJECTED_DRAFT')
              const draftId = /** @type {Y.Item} */ (rootNext._map.get('k')).id
              rootPrev.setAttr('k', 'temp')
              rootPrev.deleteAttr('k')
              if (mode === 'rejectChanges') {
                dr.rejectChanges(draftId)
              } else {
                dr.rejectAllChanges()
              }
              assertInvariant(
                !rootPrev.hasAttr('k') && !rootNext.hasAttr('k') && dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-LWW-REJECT(A:gc=${gc}:${mode}): rejected draft was accepted or attribution leaked! prev.k=${String(rootPrev.getAttr('k'))}, next.k=${String(rootNext.getAttr('k'))}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-LWW-REJECT:A:prev:gc=${gc}:${mode}` })
              verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-LWW-REJECT:A:next:gc=${gc}:${mode}` })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // Part B: Existing key 'v0' — prevDoc concurrently updates 'v1' then deletes 'k' while higher-clientID nextDoc suggests 'draft'
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            prev.get('r').setAttr('k', 'v0')
            Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
            const dr = new Y.DiffRenderer(prev, next)
            try {
              const rootPrev = prev.get('r')
              const rootNext = next.get('r')
              rootNext.setAttr('k', 'draft')
              const draftId = /** @type {Y.Item} */ (rootNext._map.get('k')).id
              rootPrev.setAttr('k', 'v1')
              rootPrev.deleteAttr('k')
              if (mode === 'rejectChanges') {
                dr.rejectChanges(draftId)
              } else {
                dr.rejectAllChanges()
              }
              assertInvariant(
                !rootPrev.hasAttr('k') && !rootNext.hasAttr('k') && dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-LWW-REJECT(B:gc=${gc}:${mode}): rejected draft was accepted or attribution leaked! prev.k=${String(rootPrev.getAttr('k'))}, next.k=${String(rootNext.getAttr('k'))}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-LWW-REJECT:B:prev:gc=${gc}:${mode}` })
              verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-LWW-REJECT:B:next:gc=${gc}:${mode}` })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // Part C: Existing key 'v0' — prevDoc concurrently updates 'v1' -> 'v2' (live) while nextDoc suggests 'draft' (both clientID orders)
          for (const [prevCid, nextCid] of [[1, 2], [3, 2]]) {
            const prev = new Y.Doc({ gc })
            prev.clientID = prevCid
            const next = new Y.Doc({ gc })
            next.clientID = nextCid
            prev.get('r').setAttr('k', 'v0')
            Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
            const dr = new Y.DiffRenderer(prev, next)
            try {
              const rootPrev = prev.get('r')
              const rootNext = next.get('r')
              rootNext.setAttr('k', 'draft')
              const draftId = /** @type {Y.Item} */ (rootNext._map.get('k')).id
              rootPrev.setAttr('k', 'v1')
              rootPrev.setAttr('k', 'v2')
              if (mode === 'rejectChanges') {
                dr.rejectChanges(draftId)
              } else {
                dr.rejectAllChanges()
              }
              assertInvariant(
                rootPrev.getAttr('k') === 'v2' && rootNext.getAttr('k') === 'v2' && dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-LWW-REJECT(C:gc=${gc}:${mode}:prev=${prevCid},next=${nextCid}): expected 'v2' on both docs with empty attributions, got prev=${String(rootPrev.getAttr('k'))}, next=${String(rootNext.getAttr('k'))}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:C:prev' })
              verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:C:next' })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // Part D: Map-attribute ContentType — prevDoc concurrent setAttr(node)+deleteAttr vs nextDoc winning ContentType draft
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            const dr = new Y.DiffRenderer(prev, next)
            try {
              const rootPrev = prev.get('r')
              const rootNext = next.get('r')
              const draftNode = new Y.Node('draft')
              draftNode.insert(0, 'draftText')
              rootNext.setAttr('k', draftNode)
              const draftId = /** @type {Y.Item} */ (rootNext._map.get('k')).id
              const tempNode = new Y.Node('temp')
              tempNode.insert(0, 'tempText')
              rootPrev.setAttr('k', tempNode)
              rootPrev.deleteAttr('k')
              if (mode === 'rejectChanges') {
                dr.rejectChanges(draftId)
              } else {
                dr.rejectAllChanges()
              }
              assertInvariant(
                !rootPrev.hasAttr('k') && !rootNext.hasAttr('k') && dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-LWW-REJECT(D1:gc=${gc}:${mode}): rejected ContentType draft was accepted or attribution leaked! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:D1:prev' })
              verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:D1:next' })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // Part D2: Map-attribute ContentType — prevDoc concurrent live ContentType vs nextDoc winning ContentType draft
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            const dr = new Y.DiffRenderer(prev, next)
            try {
              const rootPrev = prev.get('r')
              const rootNext = next.get('r')
              const draftNode = new Y.Node('draft')
              draftNode.insert(0, 'draftText')
              rootNext.setAttr('k', draftNode)
              const draftId = /** @type {Y.Item} */ (rootNext._map.get('k')).id
              const liveNode = new Y.Node('live')
              liveNode.insert(0, 'liveText')
              rootPrev.setAttr('k', liveNode)
              if (mode === 'rejectChanges') {
                dr.rejectChanges(draftId)
              } else {
                dr.rejectAllChanges()
              }
              assertInvariant(
                JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
                rootPrev.getAttr('k')?.toString() === '<live>liveText</live>' &&
                rootNext.getAttr('k')?.toString() === '<live>liveText</live>' &&
                dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-LWW-REJECT(D2:gc=${gc}:${mode}): expected live ContentType '<live>liveText</live>' on both docs with empty attributions, got prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:D2:prev' })
              verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-LWW-REJECT:D2:next' })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }
        }
      }
    }
  },
  {
    id: 'BUG-COLLAB-01-COARSE-CONFLICT-FREEZE',
    title: 'Coarse (parent, parentSub) conflictedAttrs in redoItem freezes undo of uncontested later local attribute writes within captureTimeout (BUG-4)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Synced v0 -> A writes v1 -> B writes vB + deleteAttr (k=undefined) -> A writes uncontested v2
      // within captureTimeout=500. umA.undo() must delete v2 back to undefined (and redo must restore v2).
      for (const gc of [true, false]) {
        const dA = new Y.Doc({ gc })
        dA.clientID = 1
        const dB = new Y.Doc({ gc })
        dB.clientID = 2
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 500 })
        try {
          mA.setAttr('k', 'v0')
          umA.stopCapturing()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          mA.setAttr('k', 'v1')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          mB.setAttr('k', 'vB')
          mB.deleteAttr('k')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          assertInvariant(!mA.hasAttr('k') && !mB.hasAttr('k'), `BUG-COLLAB-01-COARSE(A:setup:gc=${gc}): expected undefined before v2`)

          mA.setAttr('k', 'v2')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          const undone = umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            undone !== null && !mA.hasAttr('k') && !mB.hasAttr('k'),
            `BUG-COLLAB-01-COARSE(A:undo:gc=${gc}): uncontested v2 was frozen! res=${String(undone)}, A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )

          const redone = umA.redo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            redone !== null && mA.getAttr('k') === 'v2' && mB.getAttr('k') === 'v2',
            `BUG-COLLAB-01-COARSE(A:redo:gc=${gc}): redo failed to restore v2! A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-01-COARSE:A:dA:gc=${gc}` })
          verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-01-COARSE:A:dB:gc=${gc}` })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B: Synced v0 -> A writes v1 -> B overwrites vB (live) -> A writes v2 within captureTimeout=500.
      // umA.undo() must restore vB (not v0, not v2) and redo must restore v2.
      for (const gc of [true, false]) {
        const dA = new Y.Doc({ gc })
        dA.clientID = 1
        const dB = new Y.Doc({ gc })
        dB.clientID = 2
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 500 })
        try {
          mA.setAttr('k', 'v0')
          umA.stopCapturing()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          mA.setAttr('k', 'v1')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          mB.setAttr('k', 'vB')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          mA.setAttr('k', 'v2')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vB' && mB.getAttr('k') === 'vB',
            `BUG-COLLAB-01-COARSE(B:undo:gc=${gc}): expected vB, got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )

          umA.redo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'v2' && mB.getAttr('k') === 'v2',
            `BUG-COLLAB-01-COARSE(B:redo:gc=${gc}): expected v2, got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part C: Non-regression — if Peer C (lower clientID) genuinely writes vC concurrently with A's v2
      // after B's deleteAttr, umA.undo() must still detect the genuine conflict on v2 and NOT wipe k to undefined.
      {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 3
        const dC = new Y.Doc({ gc: true })
        dC.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        const mC = dC.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 500 })
        try {
          mA.setAttr('k', 'v0')
          umA.stopCapturing()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')

          mA.setAttr('k', 'v1')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')

          mB.setAttr('k', 'vB')
          mB.deleteAttr('k')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dB), 'remote')

          // Concurrent writes on undefined key: A (cid=2) writes v2, C (cid=1) writes vC
          mA.setAttr('k', 'v2')
          mC.setAttr('k', 'vC')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dC), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'v2' && mB.getAttr('k') === 'v2' && mC.getAttr('k') === 'v2',
            `BUG-COLLAB-01-COARSE(C:genuineConflict): concurrent vC was wiped! A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}, C=${String(mC.getAttr('k'))}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
          dC.destroy()
        }
      }

      // Part D: Single-client undoContentIds over v1 -> v2 must not freeze v2 via coarse onAttrConflict
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        try {
          m.setAttr('k', 'v0') // (1,0)
          const sv0 = Y.encodeStateVector(doc)
          m.setAttr('k', 'v1') // (1,1)
          m.setAttr('k', 'v2') // (1,2)
          const diff = Y.encodeStateAsUpdate(doc, sv0)
          const cids = Y.createContentIdsFromUpdate(diff)
          Y.undoContentIds(doc, cids)
          assertInvariant(
            !m.hasAttr('k') || m.getAttr('k') === 'v0',
            `BUG-COLLAB-01-COARSE(D:undoContentIds): v2 was frozen! got k=${String(m.getAttr('k'))}`
          )
        } finally {
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-COLLAB-01-DELETED-ORIGIN-CHAINS',
    title: 'hasConcurrentMapSibling misses concurrent remote LWW writes across deleted local origin chains (redo & non-redo) without false-positiving on synced history (BUG-5)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: All 6 offline deleted-origin sequences (redo AND non-redo) must detect concurrent remote 'vB'
      // and never wipe 'k' to undefined on umA.undo().
      const seqModes = ['undo-redo', 'undo-set', 'del-set', 'double-del-set', 'existing-v0-del-set', 'post-sync-merge']
      for (const gc of [true, false]) {
        for (const captureTimeout of [0, 500]) {
          for (const mode of seqModes) {
            if (mode === 'post-sync-merge' && captureTimeout === 0) continue
            const dA = new Y.Doc({ gc })
            dA.clientID = 2
            const dB = new Y.Doc({ gc })
            dB.clientID = 1
            const mA = dA.get('m')
            const mB = dB.get('m')
            if (mode === 'existing-v0-del-set') {
              mB.setAttr('k', 'v0')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            }
            const umA = new Y.UndoManager(mA, { captureTimeout })
            try {
              let expectedVal = 'vA2'
              if (mode === 'undo-redo') {
                mA.setAttr('k', 'vA1')
                umA.undo()
                umA.redo()
                expectedVal = 'vA1'
              } else if (mode === 'undo-set') {
                mA.setAttr('k', 'vA1')
                umA.undo()
                mA.setAttr('k', 'vA2')
              } else if (mode === 'del-set' || mode === 'existing-v0-del-set' || mode === 'post-sync-merge') {
                mA.setAttr('k', 'vA1')
                umA.stopCapturing()
                mA.deleteAttr('k')
                umA.stopCapturing()
                mA.setAttr('k', 'vA2')
              } else if (mode === 'double-del-set') {
                mA.setAttr('k', 'vA1')
                umA.stopCapturing()
                mA.setAttr('k', 'vA2')
                umA.stopCapturing()
                mA.deleteAttr('k')
                umA.stopCapturing()
                mA.setAttr('k', 'vA3')
                expectedVal = 'vA3'
              }
              mB.setAttr('k', 'vB')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              if (mode === 'post-sync-merge') {
                // Overwrite within captureTimeout so (2,0), (2,1), (2,2) merge into a length-3 deleted Item
                mA.setAttr('k', 'vA3')
                mA.setAttr('k', 'vA4')
                Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
                expectedVal = 'vA4'
              }
              umA.undo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                mA.getAttr('k') === expectedVal && mB.getAttr('k') === expectedVal,
                `BUG-COLLAB-01-DELETED-ORIGIN(A:${mode}:gc=${gc}:ct=${captureTimeout}): concurrent vB wiped k! expected=${expectedVal}, A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-01-DELETED-ORIGIN:A:dA:${mode}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-01-DELETED-ORIGIN:A:dB:${mode}` })
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }
        }
      }

      // Part B1: History Beta (ONLINE sequential non-false-positive):
      // concurrent set1 vs vB -> SYNC -> local deleteAttr -> SYNC -> local set2 -> SYNC -> undo MUST return to undefined!
      for (const gc of [true, false]) {
        for (const captureTimeout of [0, 500]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 2
          const dB = new Y.Doc({ gc })
          dB.clientID = 1
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout })
          try {
            mA.setAttr('k', 'vA1')
            mB.setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.stopCapturing()
            mA.deleteAttr('k')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(!mA.hasAttr('k') && !mB.hasAttr('k'), 'BUG-COLLAB-01-DELETED-ORIGIN(B1:setup): expected undefined after synced delete')
            umA.stopCapturing()
            mA.setAttr('k', 'vA2')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            const undone = umA.undo()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              undone !== null && !mA.hasAttr('k') && !mB.hasAttr('k'),
              `BUG-COLLAB-01-DELETED-ORIGIN(B1:historyBeta:gc=${gc}:ct=${captureTimeout}): false positive froze vA2! res=${String(undone)}, A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            umA.redo()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
              `BUG-COLLAB-01-DELETED-ORIGIN(B1:redo:gc=${gc}:ct=${captureTimeout}): redo failed to restore vA2`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part B2: 3-client non-concurrent late sync (causally resolved before B's vB):
      // v0 (cid=1) synced -> B writes vB + deleteAttr -> synced to A (cid=2) -> A writes vA1 -> vA2 ->
      // offline C (cid=0, branched from v0) syncs vC -> umA.undo() must still undo vA2 -> vA1 -> undefined cleanly!
      {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 1
        const dC = new Y.Doc({ gc: true })
        dC.clientID = 0
        const mA = dA.get('m')
        const mB = dB.get('m')
        const mC = dC.get('m')
        mB.setAttr('k', 'v0')
        Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
        Y.applyUpdate(dC, Y.encodeStateAsUpdate(dB), 'remote')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mB.setAttr('k', 'vB')
          mB.deleteAttr('k')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          mA.setAttr('k', 'vA1')
          mA.setAttr('k', 'vA2')
          mC.setAttr('k', 'vC') // concurrent with vB, NOT with vA1/vA2
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dC), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo() // vA2 -> vA1
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA1' && mB.getAttr('k') === 'vA1' && mC.getAttr('k') === 'vA1',
            `BUG-COLLAB-01-DELETED-ORIGIN(B2:undo1): expected vA1, got A=${String(mA.getAttr('k'))}`
          )
          umA.undo() // vA1 -> undefined
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            !mA.hasAttr('k') && !mB.hasAttr('k') && !mC.hasAttr('k'),
            `BUG-COLLAB-01-DELETED-ORIGIN(B2:undo2): late vC falsely froze vA1! got A=${String(mA.getAttr('k'))}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
          dC.destroy()
        }
      }

      // Part B3: Offline conflict -> sync -> online set3 (new StackItem):
      // B3a (set1 -> undo -> set2): undoStack = [S_vA2, S_vA3]; undo1 restores vA2, undo2 preserves vA2 via _conflictedMapHeads on redone hop
      {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mA.setAttr('k', 'vA1')
          umA.undo()
          mA.setAttr('k', 'vA2')
          mB.setAttr('k', 'vB')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          mA.setAttr('k', 'vA3')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo() // vA3 -> vA2
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
            `BUG-COLLAB-01-DELETED-ORIGIN(B3a:undo1): expected vA2, got A=${String(mA.getAttr('k'))}`
          )
          umA.undo() // must preserve vA2 via redone hop from conflicted (2,1)
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
            `BUG-COLLAB-01-DELETED-ORIGIN(B3a:undo2): expected preserved vA2, got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // B3b (set1 -> del -> set2): undoStack = [S1(vA1), S2(del), S3(vA2), S4(vA3)];
      // undo1 -> vA2, undo2 skips S3 (conflicted vA2) and S2 (must not jump across (2,1).redone to clobber live vA2),
      // preserving vA2 consistently with B3a and never wiping to undefined
      {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mA.setAttr('k', 'vA1')
          mA.deleteAttr('k')
          mA.setAttr('k', 'vA2')
          mB.setAttr('k', 'vB')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          mA.setAttr('k', 'vA3')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo() // vA3 -> vA2
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
            `BUG-COLLAB-01-DELETED-ORIGIN(B3b:undo1): expected vA2, got A=${String(mA.getAttr('k'))}`
          )
          umA.undo() // S3 conflicted, S2 must not clobber live vA2 via (2,1).redone -> preserves vA2
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
            `BUG-COLLAB-01-DELETED-ORIGIN(B3b:undo2): expected preserved vA2, got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
          assertInvariant(
            !umA.canUndo(),
            `BUG-COLLAB-01-DELETED-ORIGIN(B3b:undo2:exhausted): expected undoStack empty, got len=${umA.undoStack.length}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B4 (P1 #1 regression): Merged origin + concurrent remote suffix clock (1,0)+(1,1)->len=2
      // in both 2-step UndoManager (v0 -> vA1 -> vA2 vs concurrent vB) and single-step undoContentIds
      for (const gc of [false, true]) {
        const dA = new Y.Doc({ gc })
        dA.clientID = 2
        const dB = new Y.Doc({ gc })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        mB.setAttr('k', 'v0') // (1,0)
        Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
        const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
        try {
          mA.setAttr('k', 'vA1') // (2,0) origin=(1,0)
          mA.setAttr('k', 'vA2') // (2,1) origin=(2,0)
          mB.setAttr('k', 'vB') // (1,1) origin=(1,0), merges with (1,0) into Item(1,0,len=2)
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          umA.undo() // vA2 -> vA1 (2,2), (2,0).redone=(2,2)
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA1' && mB.getAttr('k') === 'vA1',
            `BUG-COLLAB-01-DELETED-ORIGIN(B4:undo1:gc=${gc}): expected vA1, got A=${String(mA.getAttr('k'))}`
          )
          umA.undo() // S1 must detect merged suffix (1,1) on origin=(1,0) and preserve vA1!
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA1' && mB.getAttr('k') === 'vA1',
            `BUG-COLLAB-01-DELETED-ORIGIN(B4:undo2:gc=${gc}): merged origin suffix missed concurrent vB! got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }
      {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 2
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 1
        const mA = dA.get('m')
        const mB = dB.get('m')
        try {
          mB.setAttr('k', 'v0') // (1,0)
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const sv0 = Y.encodeStateVector(dA)
          mA.setAttr('k', 'vA1') // (2,0) origin=(1,0)
          const diffA = Y.encodeStateAsUpdate(dA, sv0)
          mB.setAttr('k', 'vB') // (1,1) merges with (1,0) into len=2
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          Y.undoContentIds(dA, Y.createContentIdsFromUpdate(diffA))
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vA1' && mB.getAttr('k') === 'vA1',
            `BUG-COLLAB-01-DELETED-ORIGIN(B4:undoContentIds): merged origin suffix wiped k! got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
          )
        } finally {
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B5 (P1 #2 regression): Multi-step offline vA1 -> undo/del -> vA2 -> vA3 concurrent with vB:
      // sync marks entire walked headClient chain (2,2) & (2,1), so undo1 restores vA2 and undo2 preserves vA2
      for (const gc of [true, false]) {
        for (const variant of ['undo-v2-v3', 'del-v2-v3']) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 2
          const dB = new Y.Doc({ gc })
          dB.clientID = 1
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
          try {
            mA.setAttr('k', 'vA1') // (2,0)
            if (variant === 'undo-v2-v3') {
              umA.undo()
            } else {
              mA.deleteAttr('k')
            }
            mA.setAttr('k', 'vA2') // (2,1)
            mA.setAttr('k', 'vA3') // (2,2)
            mB.setAttr('k', 'vB') // (1,0)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            umA.undo() // vA3 -> vA2 (2,3), (2,1).redone=(2,3)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
              `BUG-COLLAB-01-DELETED-ORIGIN(B5:${variant}:undo1:gc=${gc}): expected vA2, got A=${String(mA.getAttr('k'))}`
            )
            umA.undo() // S3 conflicted; for del-v2-v3, S2 must not clobber live vA2 via (2,1).redone -> both variants preserve vA2
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === 'vA2' && mB.getAttr('k') === 'vA2',
              `BUG-COLLAB-01-DELETED-ORIGIN(B5:${variant}:undo2:gc=${gc}): expected preserved vA2, got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            assertInvariant(
              !umA.canUndo(),
              `BUG-COLLAB-01-DELETED-ORIGIN(B5:${variant}:undo2:exhausted:gc=${gc}): expected undoStack empty, got len=${umA.undoStack.length}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part C: Randomized 3-client map-attribute undo/redo property test (convergence, invariants,
      // head.length === 1, and zero false-positive undo freezes on uncontested clean keys)
      let rngState = 20261129 >>> 0
      const nextRand = () => {
        rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0
        return rngState / 4294967296
      }
      const keys = ['a', 'b', 'c']
      for (let trial = 0; trial < 40; trial++) {
        const gc = (trial & 1) === 0
        const captureTimeout = (trial & 2) === 0 ? 0 : 500
        const ignoreRemoteAttributeChanges = (trial & 4) !== 0
        const docs = [new Y.Doc({ gc }), new Y.Doc({ gc }), new Y.Doc({ gc })]
        docs[0].clientID = 1
        docs[1].clientID = 2
        docs[2].clientID = 3
        const maps = docs.map(d => d.get('m'))
        const ums = maps.map(m => new Y.UndoManager(m, { captureTimeout, ignoreRemoteAttributeChanges }))
        try {
          for (let step = 0; step < 30; step++) {
            const p = Math.floor(nextRand() * 3)
            const k = keys[Math.floor(nextRand() * keys.length)]
            const op = nextRand()
            if (op < 0.35) {
              maps[p].setAttr(k, `p${p}_s${step}`)
            } else if (op < 0.5) {
              maps[p].deleteAttr(k)
            } else if (op < 0.65) {
              ums[p].undo()
            } else if (op < 0.75) {
              ums[p].redo()
            } else if (op < 0.8) {
              ums[p].stopCapturing()
            } else {
              const q = (p + 1 + Math.floor(nextRand() * 2)) % 3
              Y.applyUpdate(docs[q], Y.encodeStateAsUpdate(docs[p]), 'remote')
            }
          }
          // Full convergence across all 3 peers
          for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
              if (i !== j) {
                Y.applyUpdate(docs[j], Y.encodeStateAsUpdate(docs[i]), 'remote')
              }
            }
          }
          const snap = (/** @type {Y.Node} */ m) => JSON.stringify(keys.map(k => [k, m.hasAttr(k) ? m.getAttr(k) : null]))
          const refSnap = snap(maps[0])
          for (let i = 0; i < 3; i++) {
            assertInvariant(
              snap(maps[i]) === refSnap,
              `BUG-COLLAB-01-DELETED-ORIGIN(C:trial=${trial}): peer ${i} diverged! ref=${refSnap}, peer=${snap(maps[i])}`
            )
            maps[i]._map.forEach((head, key) => {
              assertInvariant(
                head.right === null && (head.deleted || head.length === 1),
                `BUG-COLLAB-01-DELETED-ORIGIN(C:trial=${trial}:peer=${i}:key=${key}): invalid map head right=${String(head.right)}, len=${head.length}`
              )
            })
            verifyDocInvariants(docs[i], { expectNoPending: true, label: `BUG-COLLAB-01-DELETED-ORIGIN:C:t${trial}:p${i}` })
          }
          // Post-convergence uncontested undo check on peer 1: writing and undoing a synced key must never freeze
          const cleanBefore = maps[1].hasAttr('a') ? maps[1].getAttr('a') : undefined
          ums[1].stopCapturing()
          maps[1].setAttr('a', `clean_t${trial}`)
          Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'remote')
          Y.applyUpdate(docs[2], Y.encodeStateAsUpdate(docs[1]), 'remote')
          const undoneClean = ums[1].undo()
          Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'remote')
          Y.applyUpdate(docs[2], Y.encodeStateAsUpdate(docs[1]), 'remote')
          const after0 = maps[0].hasAttr('a') ? maps[0].getAttr('a') : undefined
          const after1 = maps[1].hasAttr('a') ? maps[1].getAttr('a') : undefined
          const after2 = maps[2].hasAttr('a') ? maps[2].getAttr('a') : undefined
          assertInvariant(
            undoneClean !== null && after0 === cleanBefore && after1 === cleanBefore && after2 === cleanBefore,
            `BUG-COLLAB-01-DELETED-ORIGIN(C:cleanUndo:trial=${trial}): uncontested synced write froze! before=${String(cleanBefore)}, after=[${String(after0)},${String(after1)},${String(after2)}]`
          )
        } finally {
          ums.forEach(u => u.destroy())
          docs.forEach(d => d.destroy())
        }
      }
    }
  },
  {
    id: 'BUG-DIFFRENDERER-REDONE-REJECT',
    title: 'DiffRenderer.rejectChanges double-clones into live redone ContentType (diverging prevDoc/nextDoc) and wipes items when live/re-deleted redone target is in renderer.inserts (BUG-2)',
    targetPr: 'PR #5',
    run: () => {
      // Part A (Case 2a, gc:true): suggestionMode=false um.undo() syncs live (2,0) 'EXISTING' to prevDoc;
      // gcIdSet GCs (1,0) keeping (1,0).redone=(2,0); prevDoc inserts 'ORIG' into (1,0); rejectChanges((1,0))
      // must NOT double-clone into (2,0) or diverge prevDoc vs nextDoc.
      {
        const prev = new Y.Doc({ gc: false })
        prev.clientID = 1
        const next = new Y.Doc({ gc: true })
        next.clientID = 2
        const pNode = new Y.Node('p')
        prev.get('r').insert(0, [pNode])
        const pId = /** @type {Y.Item} */ (pNode._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1) // (1,0) deleted in next, in dr.deletes
          dr.suggestionMode = false
          um.undo() // creates (2,0) and syncs it to prevDoc; (1,0).redone = (2,0)
          next.get('r').get(0).insert(0, 'EXISTING') // synced to prevDoc
          dr.suggestionMode = true
          um.clear()
          um.destroy()
          const gcIds = Y.createIdSet()
          gcIds.add(pId.client, pId.clock, 1)
          Y.gcIdSet(next, gcIds)
          pNode.insert(0, 'ORIG')

          dr.rejectChanges(pId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            next.get('r').length === 1 &&
            next.get('r').get(0).toString() === '<p>EXISTING</p>' &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(A:gc=true): diverged or double-cloned! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:A:prev' })
          verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:A:next' })
        } finally {
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part B (Case 2a variant, gc:false): same setup without GC — prevDoc's 'ORIG' in (1,0) is redone into (2,0)
      // and MUST be shipped to prevDoc so both docs converge identically without losing 'ORIG'.
      {
        const prev = new Y.Doc({ gc: false })
        prev.clientID = 1
        const next = new Y.Doc({ gc: false })
        next.clientID = 2
        const pNode = new Y.Node('p')
        prev.get('r').insert(0, [pNode])
        const pId = /** @type {Y.Item} */ (pNode._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1)
          dr.suggestionMode = false
          um.undo()
          next.get('r').get(0).insert(0, 'EXISTING')
          dr.suggestionMode = true
          um.clear()
          um.destroy()
          pNode.insert(0, 'ORIG')

          dr.rejectChanges(pId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            prev.get('r').get(0).toString().includes('ORIG') &&
            prev.get('r').get(0).toString().includes('EXISTING') &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(B:gc=false): prev/next diverged or lost ORIG! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:B:prev' })
          verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:B:next' })
        } finally {
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part C (Case 2b, gc:false & gc:true): suggestionMode=true delete -> um.undo() puts live redone target
      // in renderer.inserts; rejectChanges(origId) AND rejectChanges(redoneId) must NOT wipe ContentType or ContentString!
      for (const gc of [false, true]) {
        for (const targetKind of ['orig', 'redone']) {
          // C1: ContentType
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            const pNode = new Y.Node('p')
            pNode.insert(0, 'hello')
            prev.get('r').insert(0, [pNode])
            const origId = /** @type {Y.Item} */ (pNode._item).id
            Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
            try {
              next.get('r').delete(0, 1)
              um.undo()
              const redoneId = /** @type {Y.Item} */ (next.get('r').get(0)._item).id
              um.clear()
              um.destroy()
              if (gc) {
                const gcIds = Y.createIdSet()
                gcIds.add(origId.client, origId.clock, 1)
                Y.gcIdSet(next, gcIds)
              }
              dr.rejectChanges(targetKind === 'orig' ? origId : redoneId)
              assertInvariant(
                JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
                prev.get('r').length === 1 &&
                prev.get('r').get(0).toString() === '<p>hello</p>' &&
                dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-REDONE-REJECT(C1:type:gc=${gc}:${targetKind}): wiped or double-cloned! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:C1:prev:gc=${gc}` })
              verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:C1:next:gc=${gc}` })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // C2: Plain ContentString
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 1
            const next = new Y.Doc({ gc })
            next.clientID = 2
            prev.get('t').insert(0, 'hello')
            const origId = Y.createID(1, 0)
            Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
            try {
              next.get('t').delete(0, 5)
              um.undo()
              const startItem = /** @type {Y.Item} */ (next.get('t')._start)
              const redoneId = (startItem.right ?? startItem).id
              um.clear()
              um.destroy()
              dr.rejectChanges(targetKind === 'orig' ? origId : redoneId)
              assertInvariant(
                prev.get('t').toString() === 'hello' &&
                next.get('t').toString() === 'hello' &&
                dr.attributed.isEmpty(),
                `BUG-DIFFRENDERER-REDONE-REJECT(C2:str:gc=${gc}:${targetKind}): wiped string! prev=${JSON.stringify(prev.get('t').toString())}, next=${JSON.stringify(next.get('t').toString())}, attrEmpty=${dr.attributed.isEmpty()}`
              )
              verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:C2:prev:gc=${gc}` })
              verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:C2:next:gc=${gc}` })
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }
        }
      }

      // Part D (Subcase III, gc:false & gc:true): suggestionMode=true delete -> um.undo() -> delete again
      // (both whole ContentType and partial ContentString slice) -> rejectChanges(origId) must restore content on both docs!
      for (const gc of [false, true]) {
        // D1: ContentType delete -> undo -> delete
        {
          const prev = new Y.Doc({ gc })
          prev.clientID = 1
          const next = new Y.Doc({ gc })
          next.clientID = 2
          const pNode = new Y.Node('p')
          pNode.insert(0, 'hello')
          prev.get('r').insert(0, [pNode])
          const origId = /** @type {Y.Item} */ (pNode._item).id
          Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
          const dr = new Y.DiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
          try {
            next.get('r').delete(0, 1)
            um.undo()
            next.get('r').delete(0, 1)
            um.clear()
            um.destroy()
            dr.rejectChanges(origId)
            assertInvariant(
              JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
              prev.get('r').length === 1 &&
              prev.get('r').get(0).toString() === '<p>hello</p>' &&
              dr.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REDONE-REJECT(D1:type:gc=${gc}): re-deleted redone node not restored! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
            )
            verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:D1:prev:gc=${gc}` })
            verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:D1:next:gc=${gc}` })
          } finally {
            dr.destroy()
            prev.destroy()
            next.destroy()
          }
        }

        // D2: ContentString delete -> undo -> partial middle delete ('ell') -> rejectChanges(origId)
        {
          const prev = new Y.Doc({ gc })
          prev.clientID = 1
          const next = new Y.Doc({ gc })
          next.clientID = 2
          prev.get('t').insert(0, 'hello')
          const origId = Y.createID(1, 0)
          Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
          const dr = new Y.DiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
          try {
            next.get('t').delete(0, 5)
            um.undo()
            next.get('t').delete(1, 3) // leaves 'h' and 'o' live, 'ell' deleted
            um.clear()
            um.destroy()
            dr.rejectChanges(origId)
            assertInvariant(
              prev.get('t').toString() === 'hello' &&
              next.get('t').toString() === 'hello' &&
              dr.attributed.isEmpty(),
              `BUG-DIFFRENDERER-REDONE-REJECT(D2:partialStr:gc=${gc}): partial re-deleted redone string not restored! prev=${JSON.stringify(prev.get('t').toString())}, next=${JSON.stringify(next.get('t').toString())}, attrEmpty=${dr.attributed.isEmpty()}`
            )
            verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:D2:prev:gc=${gc}` })
            verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:D2:next:gc=${gc}` })
          } finally {
            dr.destroy()
            prev.destroy()
            next.destroy()
          }
        }
      }

      // Part E (P0 #1 regression): Unattributed live prevDoc nodeSep separates origId from its live
      // redone target; rejectChanges(origId) must still ship the live redone target to prevDoc.
      for (const gc of [false, true]) {
        const prev = new Y.Doc({ gc })
        prev.clientID = 3
        const next = new Y.Doc({ gc })
        next.clientID = 2
        const nodeA = new Y.Node('a')
        nodeA.insert(0, 'A')
        prev.get('r').insert(0, [nodeA])
        const origId = /** @type {Y.Item} */ (nodeA._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1)
          um.undo() // creates live nodeA_redone (2,0) left of deleted (3,0)
          um.clear()
          um.destroy()
          const nodeSep = new Y.Node('sep')
          nodeSep.insert(0, 'SEP')
          prev.get('r').insert(0, [nodeSep]) // integrates between (2,0) and (3,0) because cid 3 > 2
          dr.rejectChanges(origId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            prev.get('r').length === 2 &&
            prev.get('r').get(0).toString() === '<a>A</a>' &&
            prev.get('r').get(1).toString() === '<sep>SEP</sep>' &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(E:sep:gc=${gc}): diverged or dropped live redone target! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:E:prev:gc=${gc}` })
          verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:E:next:gc=${gc}` })
        } finally {
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part F (P0 #2 regression): D1 (delete -> um.undo() -> clear/destroy -> delete) + subsequent
      // prevDoc edit '!' under gc:true with prevCid=3 > nextCid=2 must NOT double-clone to <p>hello!!</p>.
      {
        const prev = new Y.Doc({ gc: true })
        prev.clientID = 3
        const next = new Y.Doc({ gc: true })
        next.clientID = 2
        const pNode = new Y.Node('p')
        pNode.insert(0, 'hello')
        prev.get('r').insert(0, [pNode])
        const origId = /** @type {Y.Item} */ (pNode._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1)
          um.undo()
          um.clear()
          um.destroy()
          next.get('r').delete(0, 1) // auto-GCs (2,0) to ContentDeleted while (3,0) stays ContentType
          pNode.insert(5, '!') // integrates into deleted (3,0) on next with redone===null
          dr.rejectChanges(origId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            prev.get('r').length === 1 &&
            prev.get('r').get(0).toString() === '<p>hello!</p>' &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(F:doubleClone): expected <p>hello!</p>, got prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:F:prev' })
          verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:F:next' })
        } finally {
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part G1 (P1 #3A regression): D1 + subsequent prevDoc edit '!' with prevCid=1 < nextCid=2 under
      // both gc:false and gc:true (active um keeping redone node as ContentType) must preserve '!'.
      for (const gc of [false, true]) {
        const prev = new Y.Doc({ gc })
        prev.clientID = 1
        const next = new Y.Doc({ gc })
        next.clientID = 2
        const pNode = new Y.Node('p')
        pNode.insert(0, 'hello')
        prev.get('r').insert(0, [pNode])
        const origId = /** @type {Y.Item} */ (pNode._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1)
          um.undo()
          next.get('r').delete(0, 1) // keep um alive so (2,0) stays ContentType under gc:true too
          pNode.insert(5, '!')
          dr.rejectChanges(origId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            prev.get('r').length === 1 &&
            prev.get('r').get(0).toString() === '<p>hello!</p>' &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(G1:prevLtNext:gc=${gc}): dropped '!'! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:G1:prev:gc=${gc}` })
          verifyDocInvariants(next, { expectNoPending: true, label: `BUG-DIFFRENDERER-REDONE-REJECT:G1:next:gc=${gc}` })
        } finally {
          um.destroy()
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part G2 (P1 #3B regression): gc:true empty orig ContentType GC'd to ContentDeleted while
      // re-deleted redone ContentType stays ContentType via active um; prevDoc inserts 'hello' into orig.
      {
        const prev = new Y.Doc({ gc: true })
        prev.clientID = 1
        const next = new Y.Doc({ gc: true })
        next.clientID = 2
        const pNode = new Y.Node('p')
        prev.get('r').insert(0, [pNode])
        const origId = /** @type {Y.Item} */ (pNode._item).id
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const dr = new Y.DiffRenderer(prev, next)
        const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
        try {
          next.get('r').delete(0, 1)
          um.undo()
          next.get('r').delete(0, 1)
          // GC empty orig (1,0) to ContentDeleted while (2,0) stays ContentType via active um
          const gcIds = Y.createIdSet()
          gcIds.add(origId.client, origId.clock, 1)
          Y.gcIdSet(next, gcIds)
          pNode.insert(0, 'hello')
          dr.rejectChanges(origId)
          assertInvariant(
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            prev.get('r').length === 1 &&
            prev.get('r').get(0).toString() === '<p>hello</p>' &&
            dr.attributed.isEmpty(),
            `BUG-DIFFRENDERER-REDONE-REJECT(G2:gcOrigLiveTarget): lost 'hello'! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, attrEmpty=${dr.attributed.isEmpty()}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:G2:prev' })
          verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-DIFFRENDERER-REDONE-REJECT:G2:next' })
        } finally {
          um.destroy()
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part H (StrictReadOnlyAuditor Finding 3 P0): DiffRenderer.rejectChanges across unattributed
      // separators, multi-hop live/re-deleted .redone chains, partial slices, and non-.redone wire
      // causal dependencies (origin, offset > 0, parent._item) must converge prevDoc === nextDoc with
      // prevDoc.store.pendingStructs === null and empty attributions under both gc:false and gc:true.
      {
        /**
         * @param {string} label
         * @param {Y.Doc} prev
         * @param {Y.Doc} next
         * @param {Y.DiffRenderer} dr
         * @param {string} rootKey
         */
        const assertConvergedClean = (label, prev, next, dr, rootKey) => {
          assertInvariant(
            prev.get(rootKey).toDeltaDeep().equals(next.get(rootKey).toDeltaDeep()) &&
            JSON.stringify(prev.toJSON()) === JSON.stringify(next.toJSON()) &&
            dr.inserts.isEmpty() && dr.deletes.isEmpty() && dr.attributed.isEmpty() &&
            prev.store.pendingStructs === null && prev.store.pendingDs === null,
            `${label}: diverged or wedged! prev=${JSON.stringify(prev.toJSON())}, next=${JSON.stringify(next.toJSON())}, insEmpty=${dr.inserts.isEmpty()}, delEmpty=${dr.deletes.isEmpty()}, attrEmpty=${dr.attributed.isEmpty()}, pending=${prev.store.pendingStructs !== null}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: `${label}:prev` })
          verifyDocInvariants(next, { expectNoPending: true, label: `${label}:next` })
        }

        // H1: Unattributed separator before 1-hop re-deleted redone target (text + nested ContentType, gc:false/true)
        for (const gc of [false, true]) {
          // H1a: Y.Text exact Finding 3 reproducer
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 10
            prev.get('text').insert(0, 'AB')
            const next = Y.cloneDoc(prev)
            next.clientID = 5
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next, { captureTimeout: 0 })
            try {
              next.get('text').delete(0, 1)
              um.undo()
              prev.get('text').insert(0, 'X') // unattributed sep between I1(5,0) and I0(10,0)
              next.get('text').delete(0, 1) // re-delete I1
              dr.rejectChanges(Y.createID(10, 0))
              assertInvariant(
                prev.get('text').toString() === 'AXB' && next.get('text').toString() === 'AXB',
                `BUG-DIFFRENDERER-REDONE-REJECT(H1a:text,gc=${gc}): expected 'AXB', got prev='${prev.get('text').toString()}', next='${next.get('text').toString()}'`
              )
              assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H1a:text,gc=${gc})`, prev, next, dr, 'text')
            } finally {
              um.destroy()
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // H1b: Nested ContentType with sep + um destroyed before re-delete (auto-GC under gc:true) + prevDoc edit inside P0
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 10
            const p0 = new Y.Node('p')
            p0.insert(0, 'hello')
            prev.get('r').insert(0, [p0])
            const origId = /** @type {Y.Item} */ (p0._item).id
            const next = Y.cloneDoc(prev)
            next.clientID = 5
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
            try {
              next.get('r').delete(0, 1)
              um.undo()
              um.destroy()
              prev.get('r').insert(0, ['SEP'])
              next.get('r').delete(0, 1)
              p0.insert(5, '!')
              dr.rejectChanges(origId)
              assertInvariant(
                prev.get('r').length === 2 && prev.get('r').get(0).toString() === '<p>hello!</p>' && prev.get('r').get(1) === 'SEP',
                `BUG-DIFFRENDERER-REDONE-REJECT(H1b:type,gc=${gc}): expected [<p>hello!</p>, 'SEP'], got ${JSON.stringify(prev.toJSON())}`
              )
              assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H1b:type,gc=${gc})`, prev, next, dr, 'r')
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }
        }

        // H2: 2-hop live redone target (I0 -> I1(del) -> I2(live)) WITH and WITHOUT unattributed sep (text + ContentType + map)
        for (const gc of [false, true]) {
          for (const withSep of [false, true]) {
            // H2a: Y.Text
            {
              const prev = new Y.Doc({ gc })
              prev.clientID = 10
              prev.get('text').insert(0, 'AB')
              const next = Y.cloneDoc(prev)
              next.clientID = 5
              const dr = new Y.DiffRenderer(prev, next)
              const um = new Y.UndoManager(next, { captureTimeout: 0 })
              try {
                next.get('text').delete(0, 1)
                um.undo() // I1
                if (withSep) {
                  prev.get('text').insert(0, 'X')
                }
                next.get('text').delete(0, 1) // delete I1
                um.undo() // I2 live
                dr.rejectChanges(Y.createID(10, 0))
                const expected = withSep ? 'AXB' : 'AB'
                assertInvariant(
                  prev.get('text').toString() === expected && next.get('text').toString() === expected,
                  `BUG-DIFFRENDERER-REDONE-REJECT(H2a:text,gc=${gc},sep=${withSep}): expected '${expected}', got prev='${prev.get('text').toString()}', next='${next.get('text').toString()}'`
                )
                assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H2a:text,gc=${gc},sep=${withSep})`, prev, next, dr, 'text')
              } finally {
                um.destroy()
                dr.destroy()
                prev.destroy()
                next.destroy()
              }
            }

            // H2b: Nested ContentType (2-hop live)
            {
              const prev = new Y.Doc({ gc })
              prev.clientID = 10
              const p0 = new Y.Node('p')
              p0.insert(0, 'hello')
              prev.get('r').insert(0, [p0])
              const origId = /** @type {Y.Item} */ (p0._item).id
              const next = Y.cloneDoc(prev)
              next.clientID = 5
              const dr = new Y.DiffRenderer(prev, next)
              const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
              try {
                next.get('r').delete(0, 1)
                um.undo()
                if (withSep) {
                  prev.get('r').insert(0, ['SEP'])
                }
                next.get('r').delete(0, 1)
                um.undo()
                dr.rejectChanges(origId)
                assertInvariant(
                  prev.get('r').get(0).toString() === '<p>hello</p>' && prev.get('r').length === (withSep ? 2 : 1),
                  `BUG-DIFFRENDERER-REDONE-REJECT(H2b:type,gc=${gc},sep=${withSep}): expected <p>hello</p>, got ${JSON.stringify(prev.toJSON())}`
                )
                assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H2b:type,gc=${gc},sep=${withSep})`, prev, next, dr, 'r')
              } finally {
                um.destroy()
                dr.destroy()
                prev.destroy()
                next.destroy()
              }
            }
          }
        }

        // H3: Sep + 2-hop and 3-hop re-deleted chains (Y.Text + ContentType gc:true intermediate ContentDeleted)
        for (const gc of [false, true]) {
          // H3a: 2-hop and 3-hop re-deleted Y.Text across sep
          for (const hops of [2, 3]) {
            const prev = new Y.Doc({ gc })
            prev.clientID = 10
            prev.get('text').insert(0, 'AB')
            const next = Y.cloneDoc(prev)
            next.clientID = 5
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next, { captureTimeout: 0 })
            try {
              next.get('text').delete(0, 1)
              um.undo()
              prev.get('text').insert(0, 'X')
              for (let h = 1; h < hops; h++) {
                next.get('text').delete(0, 1)
                um.undo()
              }
              next.get('text').delete(0, 1)
              dr.rejectChanges(Y.createID(10, 0))
              assertInvariant(
                prev.get('text').toString() === 'AXB',
                `BUG-DIFFRENDERER-REDONE-REJECT(H3a:hops=${hops},gc=${gc}): expected 'AXB', got '${prev.get('text').toString()}'`
              )
              assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H3a:hops=${hops},gc=${gc})`, prev, next, dr, 'text')
            } finally {
              um.destroy()
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }

          // H3b: 2-hop ContentType where P1 has draft child & gets deleted, P2 gets GC'd under gc:true -> no double-clone or content loss
          {
            const prev = new Y.Doc({ gc })
            prev.clientID = 10
            const p0 = new Y.Node('p')
            p0.insert(0, 'hello')
            prev.get('r').insert(0, [p0])
            const origId = /** @type {Y.Item} */ (p0._item).id
            const next = Y.cloneDoc(prev)
            next.clientID = 5
            const dr = new Y.DiffRenderer(prev, next)
            const um = new Y.UndoManager(next.get('r'), { captureTimeout: 0 })
            try {
              next.get('r').delete(0, 1)
              um.undo() // P1
              prev.get('r').insert(0, ['SEP'])
              next.get('r').get(0).insert(5, 'DRAFT')
              next.get('r').delete(0, 1) // delete P1 (and 'DRAFT')
              um.undo() // P2
              um.destroy()
              next.get('r').delete(0, 1) // re-delete P2 (auto-GC under gc:true)
              dr.rejectChanges(origId)
              assertInvariant(
                prev.get('r').length === 2 && prev.get('r').get(0).toString() === '<p>hello</p>' && prev.get('r').get(1) === 'SEP',
                `BUG-DIFFRENDERER-REDONE-REJECT(H3b:2hopType,gc=${gc}): expected [<p>hello</p>, 'SEP'], got ${JSON.stringify(prev.toJSON())}`
              )
              assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H3b:2hopType,gc=${gc})`, prev, next, dr, 'r')
            } finally {
              dr.destroy()
              prev.destroy()
              next.destroy()
            }
          }
        }

        // H4: Partial multi-char slice across 2-hop redone chain + sep
        for (const gc of [false, true]) {
          const prev = new Y.Doc({ gc })
          prev.clientID = 10
          prev.get('t').insert(0, 'hello')
          const next = Y.cloneDoc(prev)
          next.clientID = 5
          const dr = new Y.DiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
          try {
            next.get('t').delete(0, 5) // delete 'hello'
            um.undo() // I1 'hello'
            next.get('t').delete(1, 3) // delete 'ell'
            um.undo() // I2 'ell'
            prev.get('t').insert(0, 'SEP') // unattributed sep before I0
            um.destroy()
            next.get('t').delete(2, 1) // re-delete middle 'l' (auto-GC to ContentDeleted(1) under gc:true)
            dr.rejectChanges(Y.createID(10, 0))
            assertInvariant(
              prev.get('t').toString() === 'helloSEP' && next.get('t').toString() === 'helloSEP',
              `BUG-DIFFRENDERER-REDONE-REJECT(H4:partial2hop,gc=${gc}): expected 'helloSEP', got prev='${prev.get('t').toString()}', next='${next.get('t').toString()}'`
            )
            assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H4:partial2hop,gc=${gc})`, prev, next, dr, 't')
          } finally {
            dr.destroy()
            prev.destroy()
            next.destroy()
          }
        }

        // H5: Non-.redone wire causal dependencies (H5a deleted draft origin, H5b offset>0 split, H5c mixed suggestionMode)
        {
          // H5a: Deleted draft X before I1 (I1.origin = X) + sep before I0
          const prev = new Y.Doc({ gc: false })
          prev.clientID = 10
          prev.get('t').insert(0, 'AB')
          const next = Y.cloneDoc(prev)
          next.clientID = 5
          const dr = new Y.DiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
          try {
            next.get('t').insert(0, 'D') // draft X=(5,0)
            next.get('t').delete(1, 1) // delete 'A' (10,0)
            um.undo() // I1=(5,1) 'A' with origin=(5,0)
            next.get('t').delete(0, 1) // delete draft X=(5,0)
            prev.get('t').insert(0, 'S') // sep between I1 and I0
            dr.rejectChanges(Y.createID(10, 0))
            assertInvariant(
              prev.get('t').toString() === 'ASB',
              `BUG-DIFFRENDERER-REDONE-REJECT(H5a:draftOrigin): expected 'ASB', got prev='${prev.get('t').toString()}'`
            )
            assertConvergedClean('BUG-DIFFRENDERER-REDONE-REJECT(H5a:draftOrigin)', prev, next, dr, 't')
          } finally {
            um.destroy()
            dr.destroy()
            prev.destroy()
            next.destroy()
          }

          // H5b: prevDoc splits I0='abc' with 'S' at index 1 while I1=(5,0..3,'abc') is live (offset>0 wire origin (5,0))
          const prev2 = new Y.Doc({ gc: false })
          prev2.clientID = 10
          prev2.get('t').insert(0, 'abc')
          const next2 = Y.cloneDoc(prev2)
          next2.clientID = 5
          const dr2 = new Y.DiffRenderer(prev2, next2)
          const um2 = new Y.UndoManager(next2.get('t'), { captureTimeout: 0 })
          try {
            next2.get('t').delete(0, 3) // delete 'abc' (10,0..3)
            um2.undo() // live I1=(5,0..3,'abc')
            prev2.get('t').insert(1, 'S') // splits I0 into (10,0,'a') + 'S'(10,3) + (10,1..3,'bc')
            dr2.rejectChanges(Y.createID(10, 1)) // (5,1..3) needs unaccepted prefix (5,0) -> cleanly withheld without duplicating 'a' or wedging pendingStructs
            assertInvariant(
              prev2.store.pendingStructs === null && prev2.store.pendingDs === null && prev2.get('t').toString() === 'aSbc',
              `BUG-DIFFRENDERER-REDONE-REJECT(H5b:offsetOrigin): expected prev='aSbc' & no pendingStructs, got prev='${prev2.get('t').toString()}', pending=${prev2.store.pendingStructs !== null}`
            )
            dr2.rejectChanges(Y.createID(10, 0)) // ships (5,0) + deletes (10,0), unblocking (5,1..3)
            dr2.rejectChanges(Y.createID(10, 1)) // now integrates (5,1..3) cleanly
            assertConvergedClean('BUG-DIFFRENDERER-REDONE-REJECT(H5b:offsetOrigin)', prev2, next2, dr2, 't')
          } finally {
            um2.destroy()
            dr2.destroy()
            prev2.destroy()
            next2.destroy()
          }

          // H5c: Mixed suggestionMode = false (syncs P1 + prevDoc edits 'EXIST' inside P1) -> suggestionMode = true (deletes P1 + sep)
          const prev3 = new Y.Doc({ gc: false })
          prev3.clientID = 10
          const p3 = new Y.Node('p')
          p3.insert(0, 'hi')
          prev3.get('r').insert(0, [p3])
          const origId3 = /** @type {Y.Item} */ (p3._item).id
          const next3 = Y.cloneDoc(prev3)
          next3.clientID = 5
          const dr3 = new Y.DiffRenderer(prev3, next3)
          const um3 = new Y.UndoManager(next3.get('r'), { captureTimeout: 0 })
          try {
            next3.get('r').delete(0, 1) // delete P0 in suggestionMode=true
            dr3.suggestionMode = false
            um3.undo() // creates P1 synced to prevDoc!
            prev3.get('r').get(0).insert(2, 'EXIST')
            dr3.suggestionMode = true
            prev3.get('r').insert(1, ['SEP']) // unattributed sep between P1 and P0
            next3.get('r').delete(0, 1) // delete P1 in suggestionMode=true
            dr3.rejectChanges(origId3)
            assertInvariant(
              prev3.get('r').length === 2 && prev3.get('r').get(0).toString() === '<p>hiEXIST</p>' && prev3.get('r').get(1) === 'SEP',
              `BUG-DIFFRENDERER-REDONE-REJECT(H5c:mixedMode): expected [<p>hiEXIST</p>, 'SEP'], got ${JSON.stringify(prev3.toJSON())}`
            )
            assertConvergedClean('BUG-DIFFRENDERER-REDONE-REJECT(H5c:mixedMode)', prev3, next3, dr3, 'r')
          } finally {
            um3.destroy()
            dr3.destroy()
            prev3.destroy()
            next3.destroy()
          }

          // H5d (DiffReviewer P1): 2-hop mixed suggestionMode=false->true ContentType chain under gc:false & gc:true
          // (P0 -> P1 synced & edited 'EXIST' in prevDoc -> P2 nextDoc-only deleted & GC'd) MUST preserve 'EXIST'!
          for (const gc of [false, true]) {
            const prev4 = new Y.Doc({ gc })
            prev4.clientID = 10
            const p4 = new Y.Node('p')
            p4.insert(0, 'hi')
            prev4.get('r').insert(0, [p4])
            const origId4 = /** @type {Y.Item} */ (p4._item).id
            const next4 = Y.cloneDoc(prev4)
            next4.clientID = 5
            const dr4 = new Y.DiffRenderer(prev4, next4)
            const um4 = new Y.UndoManager(next4.get('r'), { captureTimeout: 0 })
            try {
              next4.get('r').delete(0, 1) // delete P0 in suggestionMode=true
              dr4.suggestionMode = false
              um4.undo() // creates P1 synced to prevDoc!
              prev4.get('r').get(0).insert(2, 'EXIST') // prevDoc commits 'EXIST' inside P1
              dr4.suggestionMode = true
              prev4.get('r').insert(1, ['SEP']) // unattributed sep between P1 and P0
              next4.get('r').delete(0, 1) // delete P1 in suggestionMode=true
              um4.undo() // creates P2 (nextDoc-only, in renderer.inserts)
              um4.destroy()
              next4.get('r').delete(0, 1) // re-delete P2 -> auto-GCs P2 to ContentDeleted under gc:true
              dr4.rejectChanges(origId4)
              assertInvariant(
                prev4.get('r').length === 2 && prev4.get('r').get(0).toString() === '<p>hiEXIST</p>' && prev4.get('r').get(1) === 'SEP',
                `BUG-DIFFRENDERER-REDONE-REJECT(H5d:2hopMixedMode,gc=${gc}): committed 'EXIST' lost! got ${JSON.stringify(prev4.toJSON())}`
              )
              assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(H5d:2hopMixedMode,gc=${gc})`, prev4, next4, dr4, 'r')
            } finally {
              dr4.destroy()
              prev4.destroy()
              next4.destroy()
            }
          }
        }

        // Part I (Audit Finding 2 P1): Deleted renderer.inserts draft child inside a prevDoc-committed
        // intermediate hop (unstrippedPrevTypes) must enter StackItem.inserts when its live redone clone
        // is still an unaccepted draft (so um.undo deletes D2 instead of accepting it into prevDoc),
        // while preserving D2 if D2 was already committed to prevDoc.
        // I1: Unaccepted redone draft D2='DRAFT' inside terminal live child2 must be deleted, NOT accepted
        for (const gc of [false, true]) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          const prevRoot = prevDoc.get('r')
          const child0 = new Y.Node()
          child0.insert(0, 'A')
          prevRoot.insert(0, [child0]) // I0=(1,0), A0=(1,1)
          const nextDoc = Y.cloneDoc(prevDoc, { gc })
          nextDoc.clientID = 2
          const nextRoot = nextDoc.get('r')
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          const um = new Y.UndoManager(nextRoot, { captureTimeout: 0 })
          try {
            renderer.suggestionMode = true
            nextRoot.delete(0, 1) // delete I0, A0
            renderer.suggestionMode = false
            um.undo() // restores I0 -> I1 (child1) & A0 -> A1 synced to prevDoc!
            prevRoot.insert(1, 'S') // committed separator between I1 and I0
            renderer.suggestionMode = true
            nextRoot.get(0).insert(1, 'DRAFT') // unaccepted draft D1 inside prevDoc-committed child1
            nextRoot.delete(0, 1) // deletes I1, A1, D1
            um.undo() // restores I1 -> I2 (child2), A1 -> A2 ('A'), D1 -> D2 ('DRAFT')

            renderer.rejectChanges(Y.createID(1, 0))
            assertInvariant(
              prevRoot.get(0).toString() === 'A' && nextRoot.get(0).toString() === 'A',
              `BUG-DIFFRENDERER-REDONE-REJECT(I1:prevHopDraft,gc=${gc}): silently accepted unaccepted draft 'DRAFT'! prev='${prevRoot.get(0).toString()}', next='${nextRoot.get(0).toString()}'`
            )
            assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(I1:prevHopDraft,gc=${gc})`, prevDoc, nextDoc, renderer, 'r')
          } finally {
            um.destroy()
            renderer.destroy()
            nextDoc.destroy()
            prevDoc.destroy()
          }
        }

        // I2: If D2 inside terminal child2 WAS already committed to prevDoc (e.g. acceptChanges(I2)),
        // rejecting I0 must NOT delete already-committed D2!
        for (const gc of [false, true]) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          const prevRoot = prevDoc.get('r')
          const child0 = new Y.Node()
          child0.insert(0, 'A')
          prevRoot.insert(0, [child0])
          const nextDoc = Y.cloneDoc(prevDoc, { gc })
          nextDoc.clientID = 2
          const nextRoot = nextDoc.get('r')
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          const um = new Y.UndoManager(nextRoot, { captureTimeout: 0 })
          try {
            renderer.suggestionMode = true
            nextRoot.delete(0, 1)
            renderer.suggestionMode = false
            um.undo() // I1 synced to prevDoc
            prevRoot.insert(1, 'S')
            renderer.suggestionMode = true
            nextRoot.get(0).insert(1, 'OK') // D1 inside child1
            nextRoot.delete(0, 1)
            um.undo() // I2 (child2) + A2 ('A') + D2 ('OK')
            const i2Id = /** @type {Y.Item} */ (nextRoot.get(0)._item).id
            renderer.acceptChanges(i2Id) // commits I2 + A2 + D2 ('AOK') to prevDoc!
            assertInvariant(
              prevRoot.get(0).toString() === 'AOK',
              `BUG-DIFFRENDERER-REDONE-REJECT(I2:setup,gc=${gc}): expected prev child 'AOK', got '${prevRoot.get(0).toString()}'`
            )

            renderer.rejectChanges(Y.createID(1, 0))
            assertInvariant(
              prevRoot.get(0).toString() === 'AOK' && nextRoot.get(0).toString() === 'AOK',
              `BUG-DIFFRENDERER-REDONE-REJECT(I2:committedD2,gc=${gc}): deleted already-committed 'OK'! prev='${prevRoot.get(0).toString()}', next='${nextRoot.get(0).toString()}'`
            )
            assertConvergedClean(`BUG-DIFFRENDERER-REDONE-REJECT(I2:committedD2,gc=${gc})`, prevDoc, nextDoc, renderer, 'r')
          } finally {
            um.destroy()
            renderer.destroy()
            nextDoc.destroy()
            prevDoc.destroy()
          }
        }
      }
    }
  },
  {
    id: 'BUG-V2-LEGIT-YNODE-BUDGET',
    title: 'V2 sliding-window block budget false-rejects legitimate unnamed Y.Node() docs (>=17,401 populated / >=16,769 empty), breaking cloneDoc and V2 APIs (BUG-1)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: 17,401 populated unnamed Y.Node()s (78.8 KB V2 update) must pass all 9 V2 APIs + cloneDoc
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        try {
          doc.transact(() => {
            const arr = Array.from({ length: 17401 }, () => new Y.Node())
            doc.get('r').insert(0, arr)
            for (let i = 0; i < 17401; i++) arr[i].setAttr('x', i)
          })
          const u2 = Y.encodeStateAsUpdateV2(doc)
          const emptyDoc = new Y.Doc()
          const emptyU2 = Y.encodeStateAsUpdateV2(emptyDoc)
          emptyDoc.destroy()

          const cloned = Y.cloneDoc(doc)
          try {
            assertInvariant(
              cloned.get('r').length === 17401 && cloned.get('r').get(17400).getAttr('x') === 17400,
              `BUG-V2-LEGIT-YNODE-BUDGET(A:cloneDoc): expected 17401 populated nodes, got len=${cloned.get('r').length}`
            )
          } finally {
            cloned.destroy()
          }

          const dst = new Y.Doc({ gc: false })
          try {
            Y.applyUpdateV2(dst, u2)
            assertInvariant(
              dst.get('r').length === 17401 && dst.get('r').get(0).getAttr('x') === 0 && dst.get('r').get(17400).getAttr('x') === 17400,
              `BUG-V2-LEGIT-YNODE-BUDGET(A:applyUpdateV2): expected 17401 populated nodes, got len=${dst.get('r').length}`
            )
          } finally {
            dst.destroy()
          }

          assertInvariant(
            Y.decodeUpdateV2(u2).structs.length === 34802,
            'BUG-V2-LEGIT-YNODE-BUDGET(A:decodeUpdateV2): expected 34802 structs'
          )
          const merged = Y.mergeUpdatesV2([u2, emptyU2])
          assertInvariant(merged.byteLength > 0, 'BUG-V2-LEGIT-YNODE-BUDGET(A:mergeUpdatesV2): empty merge')
          const diffed = Y.diffUpdateV2(u2, new Uint8Array([0]))
          assertInvariant(diffed.byteLength > 0, 'BUG-V2-LEGIT-YNODE-BUDGET(A:diffUpdateV2): empty diff')
          const convV1 = Y.convertUpdateFormatV2ToV1(u2)
          const dstV1 = new Y.Doc({ gc: false })
          try {
            Y.applyUpdate(dstV1, convV1)
            assertInvariant(dstV1.get('r').length === 17401, 'BUG-V2-LEGIT-YNODE-BUDGET(A:convertV2ToV1): length mismatch')
          } finally {
            dstV1.destroy()
          }
          const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(u2))
          assertInvariant(sv.get(1) === 34802, `BUG-V2-LEGIT-YNODE-BUDGET(A:sv): expected clock 34802, got ${sv.get(1)}`)
          const cids = Y.createContentIdsFromUpdateV2(u2)
          assertInvariant(cids.inserts.has(1, 34801), 'BUG-V2-LEGIT-YNODE-BUDGET(A:createContentIds): missing last clock')
          const inter = Y.intersectUpdateWithContentIdsV2(u2, cids)
          assertInvariant(inter.byteLength > 0, 'BUG-V2-LEGIT-YNODE-BUDGET(A:intersect): empty intersection')
        } finally {
          doc.destroy()
        }
      }

      // Part B: 20,000 empty unnamed Y.Node()s (exceeding old 16,768 limit) must roundtrip through V2 APIs
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        try {
          doc.get('r').insert(0, Array.from({ length: 20000 }, () => new Y.Node()))
          const u2 = Y.encodeStateAsUpdateV2(doc)
          const dst = new Y.Doc({ gc: false })
          try {
            Y.applyUpdateV2(dst, u2)
            assertInvariant(
              dst.get('r').length === 20000 && Y.decodeUpdateV2(u2).structs.length === 20000,
              `BUG-V2-LEGIT-YNODE-BUDGET(B:empty20k): expected 20000 empty nodes, got ${dst.get('r').length}`
            )
          } finally {
            dst.destroy()
          }
        } finally {
          doc.destroy()
        }
      }

      // Part C: Y.cloneDoc() on 70,000 empty unnamed Y.Node()s (exceeding even the 65,536 untrusted burst limit)
      // must succeed via trusted internal V2 roundtrip.
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        try {
          doc.get('r').insert(0, Array.from({ length: 70000 }, () => new Y.Node()))
          const cloned = Y.cloneDoc(doc)
          try {
            assertInvariant(
              cloned.get('r').length === 70000,
              `BUG-V2-LEGIT-YNODE-BUDGET(C:cloneDoc70k): expected 70000 nodes, got ${cloned.get('r').length}`
            )
          } finally {
            cloned.destroy()
          }
        } finally {
          doc.destroy()
        }
      }

      // Part D: V1-accepted deferred pendingStructs retry containing 70,000 empty unnamed Y.Node()s
      // must not fail when re-decoded internally from pendingStructs.update.
      {
        const src = new Y.Doc({ gc: false })
        src.clientID = 1
        const dst = new Y.Doc({ gc: false })
        try {
          const container = new Y.Node('box')
          src.get('r').insert(0, [container]) // (1,0)
          const u1Head = Y.encodeStateAsUpdate(src)
          const svHead = Y.encodeStateVector(src)
          container.insert(0, Array.from({ length: 70000 }, () => new Y.Node())) // (1,1..70000)
          const u1Tail = Y.encodeStateAsUpdate(src, svHead)
          // Deliver tail first (deferred into V2 pendingStructs.update), verify V1 & V2 state export
          // while pendingStructs holds 70,000 empty unnamed Y.Node()s, then deliver head to trigger retry
          Y.applyUpdate(dst, u1Tail)
          assertInvariant(dst.store.pendingStructs !== null, 'BUG-V2-LEGIT-YNODE-BUDGET(D:pending): expected deferred pendingStructs')
          const exportedV1WhilePending = Y.encodeStateAsUpdate(dst)
          const exportedV2WhilePending = Y.encodeStateAsUpdateV2(dst)
          assertInvariant(exportedV2WhilePending.byteLength > 0, 'BUG-V2-LEGIT-YNODE-BUDGET(D:exportV2Pending): expected non-empty V2 export')
          const dstFromExportedV1 = new Y.Doc({ gc: false })
          try {
            Y.applyUpdate(dstFromExportedV1, exportedV1WhilePending)
            Y.applyUpdate(dstFromExportedV1, u1Head)
            assertInvariant(
              dstFromExportedV1.store.pendingStructs === null && dstFromExportedV1.get('r').length === 1 && dstFromExportedV1.get('r').get(0).length === 70000,
              `BUG-V2-LEGIT-YNODE-BUDGET(D:exportV1Pending): expected 70000 nodes after V1 pending export + head, got len=${dstFromExportedV1.get('r').get(0)?.length}`
            )
          } finally {
            dstFromExportedV1.destroy()
          }
          Y.applyUpdate(dst, u1Head)
          assertInvariant(
            dst.store.pendingStructs === null && dst.get('r').length === 1 && dst.get('r').get(0).length === 70000,
            `BUG-V2-LEGIT-YNODE-BUDGET(D:retry): expected 70000 nodes after pending retry, got pending=${dst.store.pendingStructs !== null}, len=${dst.get('r').get(0)?.length}`
          )
        } finally {
          src.destroy()
          dst.destroy()
        }
      }

      /**
       * Helper asserting all 9 public V2 APIs succeed on a legitimate V2 update.
       *
       * @param {string} label
       * @param {Uint8Array<ArrayBuffer>} u2
       * @param {number} expectedStructs
       * @param {function(Y.Doc):void} assertApplied
       */
      const assertAll9V2Apis = (label, u2, expectedStructs, assertApplied) => {
        const emptyDoc = new Y.Doc()
        const emptyU2 = Y.encodeStateAsUpdateV2(emptyDoc)
        emptyDoc.destroy()

        const dst = new Y.Doc()
        try {
          Y.applyUpdateV2(dst, u2)
          assertApplied(dst)
        } finally {
          dst.destroy()
        }
        const decoded = Y.decodeUpdateV2(u2)
        assertInvariant(
          decoded.structs.length === expectedStructs,
          `${label}(decodeUpdateV2): expected ${expectedStructs} structs, got ${decoded.structs.length}`
        )
        const merged = Y.mergeUpdatesV2([u2, emptyU2])
        assertInvariant(merged.byteLength > 0, `${label}(mergeUpdatesV2): empty merge`)
        const diffed = Y.diffUpdateV2(u2, new Uint8Array([0]))
        assertInvariant(diffed.byteLength > 0, `${label}(diffUpdateV2): empty diff`)
        const convV1 = Y.convertUpdateFormatV2ToV1(u2)
        const dstV1 = new Y.Doc()
        try {
          Y.applyUpdate(dstV1, convV1)
          assertApplied(dstV1)
        } finally {
          dstV1.destroy()
        }
        const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(u2))
        assertInvariant(sv.size > 0, `${label}(encodeStateVectorFromUpdateV2): empty sv`)
        const cids = Y.createContentIdsFromUpdateV2(u2)
        assertInvariant(!cids.inserts.isEmpty(), `${label}(createContentIdsFromUpdateV2): empty inserts`)
        const inter = Y.intersectUpdateWithContentIdsV2(u2, cids)
        assertInvariant(inter.byteLength > 0, `${label}(intersectUpdateWithContentIdsV2): empty intersection`)
        const obf = Y.obfuscateUpdateV2(u2)
        assertInvariant(obf.byteLength > 0, `${label}(obfuscateUpdateV2): empty obfuscated update`)
      }

      // Part E (Finding 2 Scenario A): 2-peer interleaved 70,000 deleted Y.Text chars under default gc:true
      // (~80 B standalone AND +50 KB extra live text in both orders) must pass all 9 public V2 APIs.
      for (const mode of ['standalone', 'liveBefore', 'liveAfter']) {
        const doc = new Y.Doc() // default gc: true
        const t = doc.get('t')
        try {
          if (mode === 'liveBefore') {
            doc.clientID = 3
            t.insert(0, 'x'.repeat(50000))
          }
          // Fast-construct 70,000 alternating client 1 / client 2 single-char inserts -> 70,000 unmergeable ContentDeleted(1)
          const baseOffset = mode === 'liveBefore' ? 50000 : 0
          doc.transact(() => {
            for (let i = 0; i < 35000; i++) {
              doc.clientID = 1
              t.insert(baseOffset + i * 2, 'a')
              doc.clientID = 2
              t.insert(baseOffset + i * 2 + 1, 'b')
            }
          })
          doc.clientID = 2
          t.delete(baseOffset, 70000)
          if (mode === 'liveAfter') {
            doc.clientID = 3
            t.insert(0, 'x'.repeat(50000))
          }
          const u2 = Y.encodeStateAsUpdateV2(doc)
          const expectedStructs = mode === 'standalone' ? 70000 : 70001
          const expectedTextLen = mode === 'standalone' ? 0 : 50000
          assertAll9V2Apis(`BUG-V2-LEGIT-YNODE-BUDGET(E:${mode})`, u2, expectedStructs, d => {
            assertInvariant(
              d.get('t').length === expectedTextLen,
              `BUG-V2-LEGIT-YNODE-BUDGET(E:${mode}): expected text len ${expectedTextLen}, got ${d.get('t').length}`
            )
          })
        } finally {
          doc.destroy()
        }
      }

      // Part F (Finding 2 Scenario B): 100,000 empty unnamed Y.Node()s (~35 B V2) must pass all 9 public V2 APIs
      {
        const doc = new Y.Doc()
        doc.clientID = 1
        try {
          doc.get('r').insert(0, Array.from({ length: 100000 }, () => new Y.Node()))
          const u2 = Y.encodeStateAsUpdateV2(doc)
          assertAll9V2Apis('BUG-V2-LEGIT-YNODE-BUDGET(F:empty100k)', u2, 100000, d => {
            assertInvariant(
              d.get('r').length === 100000,
              `BUG-V2-LEGIT-YNODE-BUDGET(F:empty100k): expected 100000 nodes, got ${d.get('r').length}`
            )
          })
        } finally {
          doc.destroy()
        }
      }

      // Part G (Finding 2 Scenario C): Multi-MB legitimate V2 update (>2,000,000 structs with >1 struct/byte)
      // must stream cleanly via remainingBytes * maxV2BlocksHardPerByte without hitting the old 1.0 struct/byte cap.
      {
        const count = 2050000
        const enc = new Y.UpdateEncoderV2()
        // Encode 2,050,000 1-char ContentString structs for client 1 (info=0x04 first, then 0x84 with origin)
        encoding.writeVarUint(enc.restEncoder, 1) // 1 client
        encoding.writeVarUint(enc.restEncoder, count)
        enc.writeClient(1)
        encoding.writeVarUint(enc.restEncoder, 0) // start clock 0
        enc.writeInfo(4) // first ContentString without origin, parent='t'
        enc.writeParentInfo(true)
        enc.writeString('t')
        enc.writeString('a')
        for (let i = 1; i < count; i++) {
          enc.writeInfo(4 | 0x80) // ContentString with origin=(1, i-1)
          enc.writeLeftID(Y.createID(1, i - 1))
          enc.writeString('a')
        }
        encoding.writeVarUint(enc.restEncoder, 0) // empty deleteSet
        const bigU2 = enc.toUint8Array()
        const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(bigU2))
        assertInvariant(
          sv.get(1) === count,
          `BUG-V2-LEGIT-YNODE-BUDGET(G:multiMb2M): expected sv clock ${count}, got ${sv.get(1)}`
        )
      }

      // Part H (Finding 2 DoS Regressions): huge declared count, 1M GC RLE bomb (unpadded & 64KB padded),
      // and truncated RLE substream must still be rejected cleanly.
      {
        const buildV2GcBomb = (/** @type {number} */ count, /** @type {number} */ trailingZeros, /** @type {number} */ lenRepeat = count) => {
          const empty = new Uint8Array(0)
          const clientEnc = encoding.createEncoder()
          encoding.writeVarInt(clientEnc, 1)
          const lenEnc = encoding.createEncoder()
          if (lenRepeat >= 2) {
            encoding.writeVarInt(lenEnc, -1)
            encoding.writeVarUint(lenEnc, lenRepeat - 2)
          } else {
            encoding.writeVarInt(lenEnc, 1)
          }
          const restEnc = encoding.createEncoder()
          encoding.writeVarUint(restEnc, 1) // numOfStateUpdates = 1
          encoding.writeVarUint(restEnc, count)
          encoding.writeVarUint(restEnc, 0) // startClock = 0
          encoding.writeVarUint(restEnc, 0) // empty deleteSet
          if (trailingZeros > 0) {
            encoding.writeUint8Array(restEnc, new Uint8Array(trailingZeros))
          }
          const enc = encoding.createEncoder()
          encoding.writeVarUint(enc, 0) // feature flag
          encoding.writeVarUint8Array(enc, empty) // keyClock
          encoding.writeVarUint8Array(enc, encoding.toUint8Array(clientEnc)) // client
          encoding.writeVarUint8Array(enc, empty) // leftClock
          encoding.writeVarUint8Array(enc, empty) // rightClock
          encoding.writeVarUint8Array(enc, new Uint8Array([0])) // info: RLE 0 (GC)
          encoding.writeVarUint8Array(enc, new Uint8Array([0])) // string: empty VarString
          encoding.writeVarUint8Array(enc, empty) // parentInfo
          encoding.writeVarUint8Array(enc, empty) // typeRef
          encoding.writeVarUint8Array(enc, encoding.toUint8Array(lenEnc)) // len: RLE 1
          encoding.writeUint8Array(enc, encoding.toUint8Array(restEnc))
          return encoding.toUint8Array(enc)
        }

        // H1: 1e9 and 0x7fffffff declared blocks rejected upfront O(1) with infoDecoder.pos === 0
        for (const huge of [1000000000, 0x7fffffff]) {
          const hugeBomb = buildV2GcBomb(huge, 0)
          const dec = new Y.UpdateDecoderV2(decoding.createDecoder(hugeBomb))
          const d = new Y.Doc()
          let err = null
          try {
            Y.readUpdateV2(dec.restDecoder, d, null, dec)
          } catch (e) {
            err = e
          } finally {
            d.destroy()
          }
          assertInvariant(
            err !== null && String(err).includes('Update exceeds maximum block limit') && dec.infoDecoder.pos === 0,
            `BUG-V2-LEGIT-YNODE-BUDGET(H1:${huge}): expected upfront reject with infoDecoder.pos===0, got err=${err}, pos=${dec.infoDecoder.pos}`
          )
        }

        // H2: 1,000,000 GC RLE bomb (unpadded and 64KB padded) rejected cleanly without OOM
        for (const pad of [0, 65536]) {
          const gcBomb = buildV2GcBomb(1000000, pad)
          const d = new Y.Doc()
          let threwApply = false
          let threwDecode = false
          try {
            try {
              Y.applyUpdateV2(d, gcBomb)
            } catch (e) {
              threwApply = String(e).includes('Update exceeds maximum block limit')
            }
            try {
              Y.decodeUpdateV2(gcBomb)
            } catch (e) {
              threwDecode = String(e).includes('Update exceeds maximum block limit')
            }
            assertInvariant(
              threwApply && threwDecode && d.store.clients.size === 0,
              `BUG-V2-LEGIT-YNODE-BUDGET(H2:gc1M,pad=${pad}): expected block-limit rejection, apply=${threwApply}, decode=${threwDecode}`
            )
          } finally {
            d.destroy()
          }
        }

        // H3: Truncated RLE substream (declares 1000 GC blocks but lenDecoder only encodes 10)
        {
          const trunc = buildV2GcBomb(1000, 0, 10)
          let threw = false
          try {
            Y.decodeUpdateV2(trunc)
          } catch (e) {
            threw = true
          }
          assertInvariant(threw, 'BUG-V2-LEGIT-YNODE-BUDGET(H3:truncatedRle): expected truncated RLE substream to throw')
        }
      }
    }
  },
  {
    id: 'BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER',
    title: 'Split _activeTx vs _nestedTxOps ignores um.clear() in observe on top-level undo/redo and reverses stack-item-popped order on reentrant undo/redo (BUG-6)',
    targetPr: 'PR #5',
    run: () => {
      // Part A (BUG-6a): um.clear() called inside observe during top-level vs nested um.undo() and um.redo()
      for (const nested of [false, true]) {
        for (const op of ['undo', 'redo']) {
          const doc = new Y.Doc({ gc: false })
          const t = doc.get('t')
          const um = new Y.UndoManager(t, { captureTimeout: 0 })
          try {
            t.insert(0, 'hello')
            if (op === 'redo') {
              um.undo()
            }
            let clearedEvents = 0
            let armed = true
            um.on('stack-cleared', () => { clearedEvents++ })
            t.observe(() => {
              if (armed) {
                armed = false
                um.clear()
              }
            })
            if (nested) {
              doc.transact(() => { op === 'undo' ? um.undo() : um.redo() })
            } else {
              op === 'undo' ? um.undo() : um.redo()
            }
            assertInvariant(
              um.undoStack.length === 0 && um.redoStack.length === 0 && clearedEvents === 1,
              `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(A:nested=${nested}:op=${op}): expected empty stacks & 1 stack-cleared, got undo=${um.undoStack.length}, redo=${um.redoStack.length}, cleared=${clearedEvents}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part B1 (BUG-6b): Reentrant um.undo() inside observe must emit stack-item-popped in chronological order ['S2', 'S1']
      {
        const doc = new Y.Doc({ gc: false })
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          let labelIdx = 1
          um.on('stack-item-added', e => {
            if (e.type === 'undo') {
              e.stackItem.meta.set('id', `S${labelIdx++}`)
            }
          })
          t.insert(0, 'a') // S1
          t.insert(1, 'b') // S2
          /** @type {Array<string>} */
          const popped = []
          um.on('stack-item-popped', e => {
            popped.push(String(e.stackItem.meta.get('id')))
          })
          let triggered = false
          t.observe(() => {
            if (!triggered) {
              triggered = true
              um.undo()
            }
          })
          um.undo()
          assertInvariant(
            t.toString() === '' && JSON.stringify(popped) === JSON.stringify(['S2', 'S1']),
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(B1:observeUndo): expected popped=['S2','S1'], got text=${JSON.stringify(t.toString())}, popped=${JSON.stringify(popped)}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part B2 (BUG-6b): Reentrant um.redo() inside stack-item-added must emit ['added:redo', 'popped:undo', 'added:undo', 'popped:redo']
      {
        const doc = new Y.Doc({ gc: false })
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          t.insert(0, 'a')
          /** @type {Array<string>} */
          const events = []
          let didRedo = false
          um.on('stack-item-added', e => {
            events.push(`added:${e.type}`)
            if (e.type === 'redo' && !didRedo) {
              didRedo = true
              um.redo()
            }
          })
          um.on('stack-item-popped', e => {
            events.push(`popped:${e.type}`)
          })
          um.undo()
          assertInvariant(
            t.toString() === 'a' &&
            JSON.stringify(events) === JSON.stringify(['added:redo', 'popped:undo', 'added:undo', 'popped:redo']),
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(B2:addedRedo): unexpected order ${JSON.stringify(events)}, text=${JSON.stringify(t.toString())}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part C: Multi-op nested undo where first stack-item-popped throws must still emit second stack-item-popped
      {
        const doc = new Y.Doc({ gc: false })
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          let labelIdx = 1
          um.on('stack-item-added', e => {
            if (e.type === 'undo') {
              e.stackItem.meta.set('id', `S${labelIdx++}`)
            }
          })
          t.insert(0, 'a') // S1
          t.insert(1, 'b') // S2
          /** @type {Array<string>} */
          const popped = []
          um.on('stack-item-popped', e => {
            const id = String(e.stackItem.meta.get('id'))
            popped.push(id)
            if (id === 'S2') {
              throw new Error('boom-popped')
            }
          })
          let caught = null
          try {
            doc.transact(() => {
              um.undo()
              um.undo()
            })
          } catch (err) {
            caught = err
          }
          assertInvariant(
            caught instanceof Error && caught.message === 'boom-popped' &&
            JSON.stringify(popped) === JSON.stringify(['S2', 'S1']) &&
            !um.undoing && !um.redoing && um.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(C:multiOpThrow): popped=${JSON.stringify(popped)}, caught=${String(caught)}, undoing=${um.undoing}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part D (P1 #1 regression): observe() must always see the exact (undoing, redoing, currStackItem)
      // for the active transaction across reentrant stack-item-popped -> um.redo(), observe -> um.undo(),
      // stack-item-added -> um.redo(), side-effect edits inside observe/stack-item-popped, and nested doc.transact(() => um.undo())
      {
        // D1: top-level um.undo() -> stack-item-popped calls um.redo()
        const doc = new Y.Doc({ gc: false })
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          t.insert(0, 'a')
          const s1 = um.undoStack[0]
          /** @type {Array<{ undoing: boolean, redoing: boolean, curr: Y.UndoManager['currStackItem'] }>} */
          const seen = []
          t.observe(() => {
            seen.push({ undoing: um.undoing, redoing: um.redoing, curr: um.currStackItem })
          })
          /** @type {Y.UndoManager['currStackItem']} */
          let r1 = null
          um.on('stack-item-added', e => {
            if (e.type === 'redo') r1 = e.stackItem
          })
          let didRedo = false
          um.on('stack-item-popped', e => {
            if (!didRedo && e.type === 'undo') {
              didRedo = true
              um.redo()
            }
          })
          um.undo()
          assertInvariant(
            seen.length === 2 &&
            seen[0].undoing === true && seen[0].redoing === false && seen[0].curr === s1 &&
            seen[1].undoing === false && seen[1].redoing === true && seen[1].curr === r1 &&
            !um.undoing && !um.redoing && um.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(D1:poppedRedo): wrong observe flags ${JSON.stringify(seen.map(s => [s.undoing, s.redoing, s.curr === s1 ? 'S1' : s.curr === r1 ? 'R1' : String(s.curr)]))}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }

        // D2: reentrant observe -> um.undo(), stack-item-added -> um.redo(), side-effect edit in stack-item-popped, and nested doc.transact(() => um.undo())
        const doc2 = new Y.Doc({ gc: false })
        const t2 = doc2.get('t')
        const um2 = new Y.UndoManager(t2, { captureTimeout: 0 })
        try {
          t2.insert(0, 'a')
          const s1 = um2.undoStack[0]
          t2.insert(1, 'b')
          const s2 = um2.undoStack[1]
          /** @type {Array<string>} */
          const obsLog = []
          let armedObsUndo = true
          let armedPoppedEdit = true
          t2.observe(() => {
            const label = `${um2.undoing ? 'U' : ''}${um2.redoing ? 'R' : ''}:${um2.currStackItem === s2 ? 'S2' : um2.currStackItem === s1 ? 'S1' : um2.currStackItem === null ? 'null' : 'other'}`
            obsLog.push(label)
            if (armedObsUndo) {
              armedObsUndo = false
              um2.undo()
            }
          })
          um2.on('stack-item-popped', e => {
            if (armedPoppedEdit && e.stackItem === s1) {
              armedPoppedEdit = false
              t2.insert(0, 'Z')
            }
          })
          um2.undo()
          assertInvariant(
            JSON.stringify(obsLog) === JSON.stringify(['U:S2', 'U:S1', ':null']) &&
            t2.toString() === 'Z' && !um2.undoing && !um2.redoing && um2.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(D2:reentrantFlags): expected ['U:S2','U:S1',':null'], got ${JSON.stringify(obsLog)}`
          )

          // Nested doc.transact(() => um.undo()) must also show undoing===true and currStackItem===sZ inside observe
          const sZ = um2.undoStack[um2.undoStack.length - 1]
          let nestedSawExact = false
          const nestedObs = () => {
            nestedSawExact = um2.undoing === true && um2.redoing === false && um2.currStackItem === sZ
          }
          t2.observe(nestedObs)
          doc2.transact(() => { um2.undo() })
          t2.unobserve(nestedObs)
          assertInvariant(
            nestedSawExact && t2.toString() === '' &&
            !um2.undoing && !um2.redoing && um2.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(D2:nestedObserve): nestedSawExact=${nestedSawExact}`
          )
        } finally {
          um2.destroy()
          doc2.destroy()
        }
      }

      // Part E (P1 #2 regression): throwing inside stack-item-added during um.undo() must still emit
      // stack-item-popped, propagate the original error, and restore undoing/redoing/currStackItem cleanly.
      {
        const doc = new Y.Doc({ gc: false })
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          t.insert(0, 'hello')
          let poppedCount = 0
          um.on('stack-item-added', e => {
            if (e.type === 'redo') {
              throw new Error('boom-added')
            }
          })
          um.on('stack-item-popped', () => {
            poppedCount++
          })
          let caught = null
          try {
            um.undo()
          } catch (err) {
            caught = err
          }
          assertInvariant(
            caught instanceof Error && caught.message === 'boom-added' &&
            poppedCount === 1 &&
            !um.undoing && !um.redoing && um.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(E:addedThrow): poppedCount=${poppedCount}, caught=${String(caught)}, undoing=${um.undoing}`
          )
        } finally {
          um.destroy()
          doc.destroy()
        }

        // E2: captureTransaction throwing during nested doc.transact(() => um.undo()) must NOT latch undoing=true
        const docCap = new Y.Doc({ gc: false })
        const tCap = docCap.get('t')
        let throwCap = false
        const umCap = new Y.UndoManager(tCap, {
          captureTimeout: 0,
          captureTransaction: () => {
            if (throwCap) throw new Error('boom-capture')
            return true
          }
        })
        try {
          tCap.insert(0, 'hello')
          throwCap = true
          let capCaught = null
          try {
            docCap.transact(() => { umCap.undo() })
          } catch (err) {
            capCaught = err
          }
          throwCap = false
          assertInvariant(
            capCaught instanceof Error && capCaught.message === 'boom-capture' &&
            !umCap.undoing && !umCap.redoing && umCap.currStackItem === null,
            `BUG-UM-TOPLEVEL-CLEAR-AND-POP-ORDER(E2:captureThrow): latched flags! undoing=${umCap.undoing}, curr=${String(umCap.currStackItem)}`
          )
        } finally {
          umCap.destroy()
          docCap.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-COLLAB-03-REDO-REMOTE-ATTR',
    title: 'UndoManager redoItem bypasses ignoreRemoteAttributeChanges: false across 5 map conflict paths (3a-3e) and merged map siblings (COLLAB-03)',
    targetPr: 'PR #5',
    run: () => {
      // Part A (Bypass 3a): left.right.redone blind jump clobbers live remote value (deleteAttr & overwrite variants)
      // plus legitimate multi-step local delete+undo counterexamples
      const runPartA = () => {
        for (const variant of ['deleteAttr', 'overwrite']) {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
          try {
            mA.setAttr('a', 1)
            mA.setAttr('a', 2)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            mB.setAttr('a', 99)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            if (variant === 'deleteAttr') {
              mA.deleteAttr('a')
            } else {
              mA.setAttr('a', 3)
            }
            umA.undo() // restores 99 -> 99' (sets itemB.redone)
            assertInvariant(
              mA.getAttr('a') === 99,
              `BUG-COLLAB-03(A:${variant}:step1): expected 99, got ${String(mA.getAttr('a'))}`
            )
            umA.undo() // undoes a=2; must NOT jump across itemB.redone and clobber 99 with 1
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('a') === 99 && mB.getAttr('a') === 99,
              `BUG-COLLAB-03(A:${variant}): left.right.redone bypassed ignoreRemoteAttributeChanges:false! Expected 99, got A=${String(mA.getAttr('a'))}, B=${String(mB.getAttr('a'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:A:${variant}:dA` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:A:${variant}:dB` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // A3 (legitimate counterexample): single-client set 0 -> del -> set 1 -> del -> undo x3 (1-hop & 2-hop redone chain)
        for (const extraCycle of [false, true]) {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          const um = new Y.UndoManager(m, { captureTimeout: 0 })
          try {
            m.setAttr('a', 0)
            m.deleteAttr('a') // S1
            m.setAttr('a', 1) // S2
            m.deleteAttr('a') // S3
            um.undo() // restores 1 -> 1'
            if (extraCycle) {
              um.redo() // deletes 1'
              um.undo() // restores 1' -> 1''
            }
            um.undo() // deletes 1' / 1''
            um.undo() // must restore 0 cleanly!
            assertInvariant(
              m.getAttr('a') === 0,
              `BUG-COLLAB-03(A3:extra=${extraCycle}): legitimate local multi-step undo failed! Expected 0, got ${String(m.getAttr('a'))}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-COLLAB-03:A3:${extraCycle}` })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part B (Bypass 3b): same-captureTimeout clientID Map-order clobbering (both client orders & both ignoreRemoteAttributeChanges settings)
      const runPartB = () => {
        for (const ignoreRemote of [false, true]) {
          for (const [cidB, cidC] of [[100, 50], [50, 100]]) {
            const dA = new Y.Doc({ gc: false })
            dA.clientID = 1
            const dB = new Y.Doc({ gc: false })
            dB.clientID = cidB
            const dC = new Y.Doc({ gc: false })
            dC.clientID = cidC
            const mA = dA.get('m')
            const mB = dB.get('m')
            const mC = dC.get('m')
            const umA = new Y.UndoManager(mA, { captureTimeout: 500, ignoreRemoteAttributeChanges: ignoreRemote })
            try {
              mC.setAttr('other', 'x')
              mB.setAttr('k', 'vB_old')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dC), 'remote')
              Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')

              mA.deleteAttr('other') // inserts cidC first in S1.deletes.clients
              mA.setAttr('k', 'vA1') // inserts cidB second in S1.deletes.clients
              Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
              mC.setAttr('k', 'vC_newer')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dC), 'remote')
              mA.setAttr('k', 'vA2') // deletes vC_newer within same captureTimeout
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')

              umA.undo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                mA.getAttr('k') === 'vC_newer' && mB.getAttr('k') === 'vC_newer' && mC.getAttr('k') === 'vC_newer',
                `BUG-COLLAB-03(B:ignore=${ignoreRemote}:cid=${cidB}/${cidC}): expected 'vC_newer', got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}, C=${String(mC.getAttr('k'))}`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:B:dA:${ignoreRemote}:${cidB}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:B:dB:${ignoreRemote}:${cidB}` })
              verifyDocInvariants(dC, { expectNoPending: true, label: `BUG-COLLAB-03:B:dC:${ignoreRemote}:${cidB}` })
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
              dC.destroy()
            }
          }
        }
      }

      // Part C (Bypass 3c): item.right === null on deleted-and-redone parent YNode
      const runPartC = () => {
        for (const remoteAlsoDeletes of [false, true]) {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const rA = dA.get('r')
          const rB = dB.get('r')
          const m = new Y.Node('m')
          m.setAttr('k', 'v1')
          rA.push([m])
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            m.deleteAttr('k') // S1: item_v1.right === null
            rA.delete(0, 1) // S2
            umA.undo() // restores m -> m' (empty)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            rB.get(0).setAttr('k', 'vB_remote')
            if (remoteAlsoDeletes) {
              rB.get(0).deleteAttr('k')
            }
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo() // S1: must NOT clobber vB_remote (or resurrect over remote delete) on m'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const expected = remoteAlsoDeletes ? undefined : 'vB_remote'
            assertInvariant(
              rA.get(0).getAttr('k') === expected && rB.get(0).getAttr('k') === expected,
              `BUG-COLLAB-03(C:del=${remoteAlsoDeletes}): item.right===null on redone parent clobbered remote attr! Expected ${String(expected)}, got A=${String(rA.get(0).getAttr('k'))}, B=${String(rB.get(0).getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:C:${remoteAlsoDeletes}:dA` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:C:${remoteAlsoDeletes}:dB` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // C3 (legitimate counterexample): local edit on m' undone first, then S1 restores 'v1' onto m'
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const r = doc.get('r')
          const m = new Y.Node('m')
          m.setAttr('k', 'v1')
          r.push([m])
          const um = new Y.UndoManager(r, { captureTimeout: 0 })
          try {
            m.deleteAttr('k') // S1
            r.delete(0, 1) // S2
            um.undo() // restores m -> m'
            r.get(0).setAttr('k', 'v2') // S3 on m'
            um.undo() // deletes v2 on m' (R3.deletes = {v2})
            um.undo() // S1 must still restore 'v1' onto m'!
            assertInvariant(
              r.get(0).getAttr('k') === 'v1',
              `BUG-COLLAB-03(C3:legit): expected 'v1' restored on m', got ${String(r.get(0).getAttr('k'))}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-03:C3' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part D (Bypass 3d): remote deleteAttr silently resurrected (both single & merged multi-overwrite + legit counterexamples)
      const runPartD = () => {
        for (const gc of [false, true]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 1
          const dB = new Y.Doc({ gc })
          dB.clientID = 2
          const mA = dA.get('m')
          const mB = dB.get('m')
          mA.setAttr('k', 'v0')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
          try {
            mA.setAttr('other', 'keep') // S0
            mA.setAttr('k', 'v1') // S1: deletes v0, inserts v1
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            mB.deleteAttr('k') // remote delete of v1
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo() // S1 must abort (not resurrect v0!) and fall through to undo S0 ('other')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              !mA.hasAttr('k') && !mB.hasAttr('k') && !mA.hasAttr('other') && !mB.hasAttr('other'),
              `BUG-COLLAB-03(D1:gc=${gc}): remote deleteAttr was resurrected! kA=${String(mA.getAttr('k'))}, kB=${String(mB.getAttr('k'))}, otherA=${String(mA.getAttr('other'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:D1:dA:${gc}` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:D1:dB:${gc}` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // D2: Merged length=2 overwrite in one StackItem (v0 -> v1 -> v2) followed by remote mB.deleteAttr('k')
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const mA = dA.get('m')
          const mB = dB.get('m')
          mA.setAttr('k', 'v0')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(mA, { captureTimeout: 500 })
          try {
            mA.setAttr('k', 'v1')
            mA.setAttr('k', 'v2') // S1: inserts={v1,v2}, deletes={v0,v1}
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            mB.deleteAttr('k') // deletes v2 -> merges v0..v2 into len=3 on dA!
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              !mA.hasAttr('k') && !mB.hasAttr('k'),
              `BUG-COLLAB-03(D2:merged): remote deleteAttr after merged v1->v2 was resurrected! A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-03:D2:dA' })
            verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-03:D2:dB' })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // D3 (legitimate counterexample): local v0 -> (v1 + deleteAttr in same S1) MUST restore v0;
        // and ignoreRemoteAttributeChanges:true MUST still restore v0 over remote deleteAttr
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          m.setAttr('k', 'v0')
          const um = new Y.UndoManager(m, { captureTimeout: 500 })
          try {
            m.setAttr('k', 'v1')
            m.deleteAttr('k') // same StackItem deletes v1
            um.undo()
            assertInvariant(
              m.getAttr('k') === 'v0',
              `BUG-COLLAB-03(D3:localSameStack): expected 'v0', got ${String(m.getAttr('k'))}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }

          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const mA = dA.get('m')
          const mB = dB.get('m')
          mA.setAttr('k', 'v0')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umIgnore = new Y.UndoManager(mA, { captureTimeout: 0, ignoreRemoteAttributeChanges: true })
          try {
            mA.setAttr('k', 'v1')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            mB.deleteAttr('k')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umIgnore.undo()
            assertInvariant(
              mA.getAttr('k') === 'v0',
              `BUG-COLLAB-03(D3:ignoreTrue): expected 'v0' with ignoreRemoteAttributeChanges:true, got ${String(mA.getAttr('k'))}`
            )
          } finally {
            umIgnore.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part E (Bypass 3e): item.right !== null on deleted-and-redone parent YNode falling through left.parent._item !== parentItem
      const runPartE = () => {
        // E1: S1 has both set('v2') and deleteAttr('k') on m (so 3d passes on m!), then m deleted & restored -> m',
        // then Peer B sets 'vB_remote' on m', then Peer A undoes S1 -> must NOT clobber 'vB_remote' on m'
        for (const variant of ['localDeleteInS1', 'remoteDeleteBeforeParentDel']) {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const rA = dA.get('r')
          const rB = dB.get('r')
          const m = new Y.Node('m')
          m.setAttr('k', 'v1')
          rA.push([m])
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            if (variant === 'localDeleteInS1') {
              dA.transact(() => {
                m.setAttr('k', 'v2')
                m.deleteAttr('k')
              }) // S1: ins={v2}, del={v1,v2} -> item1.right === item2
            } else {
              m.setAttr('k', 'v2') // S1: ins={v2}, del={v1}
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              rB.get(0).deleteAttr('k')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            }
            rA.delete(0, 1) // S2: deletes m
            umA.undo() // restores m -> m' (empty)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            rB.get(0).setAttr('k', 'vB_remote')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo() // S1: must NOT clobber vB_remote on m'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              rA.get(0).getAttr('k') === 'vB_remote' && rB.get(0).getAttr('k') === 'vB_remote',
              `BUG-COLLAB-03(E:${variant}): item.right!==null on redone parent clobbered remote attr! Expected 'vB_remote', got A=${String(rA.get(0).getAttr('k'))}, B=${String(rB.get(0).getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:E:${variant}:dA` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:E:${variant}:dB` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part F: Merged length > 1 deleted map sibling containing an untracked clock must NOT be skipped via left.right.id alone
      const runPartF = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        const um = new Y.UndoManager(m, { captureTimeout: 0 })
        try {
          m.setAttr('k', 'v0') // (1, 0)
          m.deleteAttr('k') // S1: deletes (1, 0)
          m.setAttr('k', 'v1') // S2: inserts (1, 1)
          um.undo() // deletes (1, 1) -> R2.deletes = {(1, 1)}
          doc.transact(() => {
            m.setAttr('k', 'v_untracked') // (1, 2)
            m.deleteAttr('k') // merges (1, 0..3) or (1, 1..3) with (1, 2) untracked!
          }, 'untracked')
          um.undo() // S1: (1, 1) is in R2.deletes, but (1, 2) is untracked -> must NOT resurrect 'v0'
          assertInvariant(
            !m.hasAttr('k'),
            `BUG-COLLAB-03(F:mergedUntracked): merged length>1 map sibling bypassed conflict check! Expected undefined, got ${String(m.getAttr('k'))}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-03:F' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part G (DiffReviewer red-team catches):
      // G1: Same-parent .redone teleportation over concurrent remote sibling
      // G2: Restored-parent .redone teleportation over concurrent remote sibling on m'
      // G3: Merged length > 1 terminal .redone target hiding untracked trailing clock
      // G4: Legitimate single-client v0 -> v1 -> v2 -> undo(v2) -> edit('other') -> undo('other') -> undo(v1)
      const runPartG = () => {
        // G1: same-parent concurrent remote sibling under .redone hop
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 10
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 5
          const mA = dA.get('m')
          const mB = dB.get('m')
          const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
          try {
            mA.setAttr('k', 'v0') // (10,0)
            mA.setAttr('k', 'v1') // S1: (10,1)
            mA.deleteAttr('k') // S2: del (10,1)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo() // S2: redoes (10,1)->(10,2) with origin=(10,1)
            mB.setAttr('k', 'vB') // (5,0) with origin=(10,1), concurrent with (10,2)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo() // S1: must NOT jump over (5,0) via (10,1).redone=(10,2) and clobber v1 with v0
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              mA.getAttr('k') === 'v1' && mB.getAttr('k') === 'v1',
              `BUG-COLLAB-03(G1:sameParentRedoneTeleport): expected 'v1', got A=${String(mA.getAttr('k'))}, B=${String(mB.getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-03:G1:dA' })
            verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-03:G1:dB' })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // G2: restored-parent concurrent remote sibling under .redone hop to m'
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 10
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 5
          const rA = dA.get('r')
          const rB = dB.get('r')
          const m = new Y.Node('m')
          m.setAttr('k', 'v0')
          rA.push([m])
          const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            m.setAttr('k', 'v1') // S1
            m.deleteAttr('k') // S2
            rA.delete(0, 1) // S3
            umA.undo() // S3: restores empty m'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo() // S2: redoes v1 -> v1' on m' with origin=null
            rB.get(0).setAttr('k', 'vB') // (5,0) on m' with origin=null, concurrent with v1'
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo() // S1: must NOT jump over (5,0) on m' and clobber v1' with v0
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              rA.get(0).getAttr('k') === 'v1' && rB.get(0).getAttr('k') === 'v1',
              `BUG-COLLAB-03(G2:restoredParentRedoneTeleport): expected 'v1', got A=${String(rA.get(0).getAttr('k'))}, B=${String(rB.get(0).getAttr('k'))}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-03:G2:dA' })
            verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-03:G2:dB' })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // G3: merged length > 1 terminal .redone target hiding an untracked trailing overwrite+delete
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          const um = new Y.UndoManager(m, { captureTimeout: 0 })
          try {
            m.setAttr('k', 'v0') // (1,0)
            m.setAttr('k', 'v1') // S1: ins={(1,1)}, del={(1,0)}
            m.deleteAttr('k') // S2: del={(1,1)}
            um.undo() // S2: redoes (1,1) -> (1,2)
            doc.transact(() => {
              m.setAttr('k', 'v_untracked') // (1,3) deletes (1,2)
              m.deleteAttr('k') // deletes (1,3) -> merges (1,2..4) into len=2!
            }, 'untracked')
            m.setAttr('k', 'v_temp') // S3: (1,4)
            um.undo() // deletes (1,4) -> R3.deletes={(1,4)}
            um.undo() // S1: must NOT skip untracked trailing clock (1,3) on merged (1,2..4)
            assertInvariant(
              !m.hasAttr('k'),
              `BUG-COLLAB-03(G3:mergedTerminalRedone): expected undefined, got ${String(m.getAttr('k'))}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-03:G3' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // G4 (legitimate counterexample): single-client v0 -> v1 -> v2 -> undo(v2) -> edit('other') -> undo('other') -> undo(v1)
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          const um = new Y.UndoManager(m, { captureTimeout: 0 })
          try {
            m.setAttr('k', 'v0') // (1,0)
            m.setAttr('k', 'v1') // S1: (1,1)
            m.setAttr('k', 'v2') // S2: (1,2)
            um.undo() // S2: restores v1 -> (1,3) with origin=(1,2)
            m.setAttr('other', 'x') // S3: wipes redoStack (R2)
            um.undo() // S3: deletes 'other'
            um.undo() // S1: must still restore 'v0' cleanly!
            assertInvariant(
              m.getAttr('k') === 'v0',
              `BUG-COLLAB-03(G4:legitAfterRedoStackWipe): expected 'v0', got ${String(m.getAttr('k'))}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-03:G4' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part H (StrictReadOnlyAuditor Finding 4 P1): offline set -> undo -> redo (or set -> undo -> set)
      // on an existing map key must NOT bypass _conflictedMapHeads and revert conflicted head back to
      // stale pre-conflict value under ignoreRemoteAttributeChanges: false, with zero false positives.
      const runPartH = () => {
        // H1: Core offline set('vA') -> undo(I0') -> redo(IA') vs remote IB('vB'), across gc:false/true & I0 author A/B
        for (const gc of [false, true]) {
          for (const author of ['B', 'A']) {
            const dA = new Y.Doc({ gc })
            dA.clientID = 2
            const dB = new Y.Doc({ gc })
            dB.clientID = 1
            if (author === 'B') {
              dB.get('m').setAttr('k', 'v0')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            } else {
              dA.get('m').setAttr('k', 'v0')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            }
            const umA = new Y.UndoManager(dA.get('m'), { captureTimeout: 0 })
            try {
              dA.get('m').setAttr('other', 'keep')
              dA.get('m').setAttr('k', 'vA')
              umA.undo()
              umA.redo()
              dB.get('m').setAttr('k', 'vB')
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

              // undo() must abort rolling 'vA' back to stale pre-conflict 'v0' and fall through to 'other'
              umA.undo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                dA.get('m').getAttr('k') === 'vA' && dB.get('m').getAttr('k') === 'vA' && !dA.get('m').hasAttr('other'),
                `BUG-COLLAB-03(H1:gc=${gc},author=${author}): expected k==='vA' & other deleted, got A=${String(dA.get('m').getAttr('k'))}, B=${String(dB.get('m').getAttr('k'))}, other=${String(dA.get('m').getAttr('other'))}`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:H1:dA:gc=${gc}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:H1:dB:gc=${gc}` })
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }
        }

        // H2: Multi-hop offline set -> undo -> redo -> undo -> redo vs remote IB('vB')
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 2
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 1
          dB.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const umA = new Y.UndoManager(dA.get('m'), { captureTimeout: 0 })
          try {
            dA.get('m').setAttr('k', 'vA')
            umA.undo()
            umA.redo()
            umA.undo()
            umA.redo()
            dB.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo()
            assertInvariant(
              dA.get('m').getAttr('k') === 'vA',
              `BUG-COLLAB-03(H2:multiHop): expected 'vA', got ${String(dA.get('m').getAttr('k'))}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // H3: Offline set('vA') -> undo(I0') -> set('vA2') (IA + I0' merge via Item.mergeWith) vs remote IB('vB')
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 2
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 1
          dB.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const umA = new Y.UndoManager(dA.get('m'), { captureTimeout: 0 })
          try {
            dA.get('m').setAttr('k', 'vA')
            umA.undo()
            dA.get('m').setAttr('k', 'vA2') // merges IA + I0' into length=2 deleted Item!
            dB.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo()
            assertInvariant(
              dA.get('m').getAttr('k') === 'vA2',
              `BUG-COLLAB-03(H3:mergedUndoSet): expected 'vA2', got ${String(dA.get('m').getAttr('k'))}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // H4: Synced IA1 then offline undo(I0') -> redo(IA1') vs remote IB(origin=IA1)
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 2
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 1
          dB.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const umA = new Y.UndoManager(dA.get('m'), { captureTimeout: 0 })
          try {
            dA.get('m').setAttr('k', 'vA1')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            umA.undo()
            umA.redo()
            dB.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo()
            assertInvariant(
              dA.get('m').getAttr('k') === 'vA1',
              `BUG-COLLAB-03(H4:syncedIA1): expected 'vA1', got ${String(dA.get('m').getAttr('k'))}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // H5: Zero false positives on post-conflict & non-conflicting chains + ignoreRemoteAttributeChanges:true
        {
          // H5a: Offline I0 -> IA1 -> undo(I0') -> redo(IA1') -> set('vA2') vs IB: undo #1 reverts vA2->vA1, undo #2 keeps vA1
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 2
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 1
          dB.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const umA = new Y.UndoManager(dA.get('m'), { captureTimeout: 0 })
          try {
            dA.get('m').setAttr('k', 'vA1')
            umA.undo()
            umA.redo()
            dA.get('m').setAttr('k', 'vA2')
            dB.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo()
            assertInvariant(
              dA.get('m').getAttr('k') === 'vA1',
              `BUG-COLLAB-03(H5a:undo1): expected 'vA1', got ${String(dA.get('m').getAttr('k'))}`
            )
            umA.undo()
            assertInvariant(
              dA.get('m').getAttr('k') === 'vA1',
              `BUG-COLLAB-03(H5a:undo2): expected preserved 'vA1', got ${String(dA.get('m').getAttr('k'))}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }

          // H5b: Offline I0 -> IA -> undo(I0') vs IB (I0' wins at sync), then online set('vA2') -> undo MUST revert vA2 -> 'v0'
          const dA2 = new Y.Doc({ gc: false })
          dA2.clientID = 2
          const dB2 = new Y.Doc({ gc: false })
          dB2.clientID = 1
          dB2.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
          const umA2 = new Y.UndoManager(dA2.get('m'), { captureTimeout: 0 })
          try {
            dA2.get('m').setAttr('k', 'vA')
            umA2.undo() // I0' is head ('v0')
            dB2.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
            dA2.get('m').setAttr('k', 'vA2') // online post-sync edit
            umA2.undo()
            assertInvariant(
              dA2.get('m').getAttr('k') === 'v0',
              `BUG-COLLAB-03(H5b:onlineAfterHeadUndo): expected 'v0', got ${String(dA2.get('m').getAttr('k'))}`
            )
          } finally {
            umA2.destroy()
            dA2.destroy()
            dB2.destroy()
          }

          // H5c: ignoreRemoteAttributeChanges: true still reverts to 'v0'
          const dA3 = new Y.Doc({ gc: false })
          dA3.clientID = 2
          const dB3 = new Y.Doc({ gc: false })
          dB3.clientID = 1
          dB3.get('m').setAttr('k', 'v0')
          Y.applyUpdate(dA3, Y.encodeStateAsUpdate(dB3), 'remote')
          const umA3 = new Y.UndoManager(dA3.get('m'), { captureTimeout: 0, ignoreRemoteAttributeChanges: true })
          try {
            dA3.get('m').setAttr('k', 'vA')
            umA3.undo()
            umA3.redo()
            dB3.get('m').setAttr('k', 'vB')
            Y.applyUpdate(dA3, Y.encodeStateAsUpdate(dB3), 'remote')
            umA3.undo()
            assertInvariant(
              dA3.get('m').getAttr('k') === 'v0',
              `BUG-COLLAB-03(H5c:ignoreTrue): expected 'v0', got ${String(dA3.get('m').getAttr('k'))}`
            )
          } finally {
            umA3.destroy()
            dA3.destroy()
            dB3.destroy()
          }
        }
      }

      // Part I (StrictReadOnlyAuditor Finding 5 P1): single-user branching undo (unrelated edit or
      // clear(false,true) evicting redoStack) must NOT misclassify evicted local map tombstones as
      // remote conflicts on root maps or restored parent YNodes, while keeping _evictedRedoDeletes
      // strictly memory-bounded and preserving all COLLAB-03 remote-conflict protections.
      const runPartI = () => {
        // I1: Root map branching undo across gc:false & gc:true
        for (const gc of [false, true]) {
          const doc = new Y.Doc({ gc })
          const m = doc.get('m')
          const um = new Y.UndoManager(m, { captureTimeout: 0 })
          try {
            m.setAttr('color', 'red')
            m.deleteAttr('color')
            m.setAttr('color', 'green')
            um.undo() // deletes 'green', pushes R to redoStack
            m.setAttr('other', 1) // evicts redoStack!
            um.undo() // undoes 'other'
            um.undo() // MUST restore 'red'
            assertInvariant(
              m.getAttr('color') === 'red',
              `BUG-COLLAB-03(I1:rootBranch,gc=${gc}): expected 'red', got ${String(m.getAttr('color'))}`
            )
            um.undo() // reverts 'red' -> undefined and drains undoStack
            assertInvariant(
              !m.hasAttr('color') && um._evictedRedoDeletes.isEmpty(),
              `BUG-COLLAB-03(I1:drain,gc=${gc}): expected attr cleared & _evictedRedoDeletes empty, has=${m.hasAttr('color')}, empty=${um._evictedRedoDeletes.isEmpty()}`
            )
            // Redo round-trip after _evictedRedoDeletes cleared
            um.redo()
            assertInvariant(m.getAttr('color') === 'red', `BUG-COLLAB-03(I1:redo1,gc=${gc}): expected 'red', got ${String(m.getAttr('color'))}`)
            um.redo()
            assertInvariant(!m.hasAttr('color'), `BUG-COLLAB-03(I1:redo2,gc=${gc}): expected deleted attr, got ${String(m.getAttr('color'))}`)
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-COLLAB-03:I1:gc=${gc}` })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // I2: Restored parent YNode branching undo (exact Finding 5 reproducer) across gc:false & gc:true
        for (const gc of [false, true]) {
          const doc = new Y.Doc({ gc })
          const root = doc.get('root')
          const um = new Y.UndoManager(root, { captureTimeout: 0 })
          try {
            const child = new Y.Node('box')
            root.insert(0, [child]) // S0
            child.setAttr('color', 'red') // S1
            child.deleteAttr('color') // S2
            root.delete(0, 1) // S3
            um.undo() // restores box -> P1
            const box = root.get(0)
            box.setAttr('color', 'green') // S4
            um.undo() // R4 = { del: green }
            box.setAttr('other', 1) // S5 -> evicts R4!
            um.undo() // pops S5
            um.undo() // pops S2 -> MUST restore 'red', NOT delete box!
            assertInvariant(
              root.length === 1 && root.get(0).getAttr('color') === 'red' && um.undoStack.length === 2,
              `BUG-COLLAB-03(I2:restoredParent,gc=${gc}): expected box with color='red' & undoStack=2, got rootLen=${root.length}, color=${String(root.get(0)?.getAttr('color'))}, undoLen=${um.undoStack.length}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-COLLAB-03:I2:gc=${gc}` })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // I3: Multi-step evicted redoStack chain + explicit um.clear(false, true) + reentrant observe clear(false, true)
        {
          const doc = new Y.Doc({ gc: false })
          const m = doc.get('m')
          const um = new Y.UndoManager(m, { captureTimeout: 0 })
          try {
            m.setAttr('color', 'red')
            m.deleteAttr('color')
            m.setAttr('color', 'green')
            m.setAttr('color', 'blue')
            um.undo()
            um.undo()
            um.clear(false, true) // explicit redoStack clear
            um.undo()
            assertInvariant(
              m.getAttr('color') === 'red',
              `BUG-COLLAB-03(I3:explicitClear): expected 'red', got ${String(m.getAttr('color'))}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }

          // Reentrant observe() -> um.clear(false, true) during um.undo()
          const doc2 = new Y.Doc({ gc: false })
          const m2 = doc2.get('m')
          const um2 = new Y.UndoManager(m2, { captureTimeout: 0 })
          try {
            m2.setAttr('color', 'red')
            m2.deleteAttr('color')
            m2.setAttr('color', 'green')
            let clearOnce = true
            m2.observe(() => {
              if (clearOnce && um2.undoing) {
                clearOnce = false
                um2.clear(false, true)
              }
            })
            um2.undo() // deletes 'green', observe clears redoStack -> captured in _evictedRedoDeletes
            um2.undo() // MUST restore 'red'
            assertInvariant(
              m2.getAttr('color') === 'red',
              `BUG-COLLAB-03(I3:reentrantClear): expected 'red', got ${String(m2.getAttr('color'))}`
            )
            // Memory boundedness on clear(true, false) and destroy()
            um2.clear(true, false)
            assertInvariant(um2._evictedRedoDeletes.isEmpty(), 'BUG-COLLAB-03(I3:clearUndo): _evictedRedoDeletes not cleared')
          } finally {
            um2.destroy()
            assertInvariant(um2._evictedRedoDeletes.isEmpty(), 'BUG-COLLAB-03(I3:destroy): _evictedRedoDeletes not cleared on destroy')
            doc2.destroy()
          }
        }

        // I4: Zero COLLAB-03 remote bypass — remote write or remote deleteAttr after branching must still abort!
        {
          // I4a: Remote write arriving between I_red and evicted I_green (idB=1 < idA=2 -> LWW loser)
          // OR winning after evicted I_green (idB=3 > idA=2 -> LWW winner) MUST still abort undo!
          for (const idB of [1, 3]) {
            const dA = new Y.Doc({ gc: false })
            dA.clientID = 2
            const dB = new Y.Doc({ gc: false })
            dB.clientID = idB
            const mA = dA.get('m')
            const mB = dB.get('m')
            const umA = new Y.UndoManager(mA, { captureTimeout: 0 })
            try {
              mA.setAttr('color', 'red')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              mA.deleteAttr('color')
              mA.setAttr('color', 'green')
              umA.undo()
              mA.setAttr('other', 1) // evicts green
              umA.undo()
              mB.setAttr('color', 'remoteBlue') // remote write!
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              const expectedAfterSync = idB > 2 ? 'remoteBlue' : undefined
              assertInvariant(
                mA.getAttr('color') === expectedAfterSync,
                `BUG-COLLAB-03(I4a:setup,idB=${idB}): expected ${String(expectedAfterSync)}, got ${String(mA.getAttr('color'))}`
              )
              umA.undo() // MUST NOT resurrect 'red' over remote write in either clientID order!
              assertInvariant(
                mA.getAttr('color') === expectedAfterSync,
                `BUG-COLLAB-03(I4a:remoteWrite,idB=${idB}): evicted redo deletes bypassed remote write! got ${String(mA.getAttr('color'))}`
              )
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }

          // I4b: Remote deleteAttr on restored parent after branching still cannot be resurrected
          const dA2 = new Y.Doc({ gc: false })
          dA2.clientID = 1
          const dB2 = new Y.Doc({ gc: false })
          dB2.clientID = 2
          const rA = dA2.get('r')
          const umA2 = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            const box = new Y.Node('box')
            rA.insert(0, [box])
            box.setAttr('color', 'red')
            box.deleteAttr('color')
            rA.delete(0, 1)
            umA2.undo() // restores box -> P1
            rA.get(0).setAttr('color', 'green')
            umA2.undo() // deletes green
            rA.get(0).setAttr('other', 1) // evicts green
            umA2.undo()
            Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
            dB2.get('r').get(0).setAttr('color', 'remoteTmp')
            dB2.get('r').get(0).deleteAttr('color') // remote deleteAttr on P1!
            Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
            umA2.undo() // MUST NOT resurrect 'red' over Peer B's remote deleteAttr!
            assertInvariant(
              !rA.get(0)?.hasAttr('color'),
              `BUG-COLLAB-03(I4b:remoteDelete): evicted redo deletes bypassed remote deleteAttr! got ${String(rA.get(0)?.getAttr('color'))}`
            )
          } finally {
            umA2.destroy()
            dA2.destroy()
            dB2.destroy()
          }
        }
      }

      // Part J (Audit Finding 4 P1): recordConcurrentMapConflicts must include a deleted redone
      // map head (head.deleted === true) in _conflictedRedoneDeletes so offline
      // deleteAttr -> undo -> deleteAttr and setAttr -> undo -> deleteAttr cannot resurrect
      // stale pre-conflict values over a concurrent remote write, while preserving online
      // post-sync deleteAttr undo on a converged live redone head.
      const runPartJ = () => {
        for (const gc of [false, true]) {
          // J1: Offline deleteAttr -> undo -> deleteAttr vs remote setAttr('vB')
          for (const variant of ['deleteUndoDelete', 'setUndoDelete']) {
            const dA = new Y.Doc({ gc })
            dA.clientID = 2
            const dB = new Y.Doc({ gc })
            dB.clientID = 1
            dA.get('map').setAttr('k', 'v0')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const umA = new Y.UndoManager(dA.get('map'), { captureTimeout: 0 })
            try {
              dA.get('map').setAttr('other', 'keep')
              // Offline edits
              dB.get('map').setAttr('k', 'vB')
              if (variant === 'deleteUndoDelete') {
                dA.get('map').deleteAttr('k')
              } else {
                dA.get('map').setAttr('k', 'vA1')
              }
              umA.undo() // restores I0 -> I0' (live head)
              dA.get('map').deleteAttr('k') // deletes I0' -> deleted redone head!

              // Sync both ways: both converge to k === undefined
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                !dA.get('map').hasAttr('k') && !dB.get('map').hasAttr('k'),
                `BUG-COLLAB-03(J1:${variant},gc=${gc}): expected undefined after sync`
              )

              // Undo on Doc A must abort resurrecting stale 'v0' and fall through to 'other'
              umA.undo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                !dA.get('map').hasAttr('k') && !dB.get('map').hasAttr('k') && !dA.get('map').hasAttr('other'),
                `BUG-COLLAB-03(J1:${variant},gc=${gc}): resurrected stale 'v0'! A=${String(dA.get('map').getAttr('k'))}, B=${String(dB.get('map').getAttr('k'))}, other=${String(dA.get('map').getAttr('other'))}`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-03:J1:${variant}:A:gc=${gc}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-03:J1:${variant}:B:gc=${gc}` })
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }

          // J2 (zero false positive): Online post-sync deleteAttr on a converged LIVE redone head
          // must STILL undo cleanly back to 'v0'.
          const dA2 = new Y.Doc({ gc })
          dA2.clientID = 2
          const dB2 = new Y.Doc({ gc })
          dB2.clientID = 1
          dA2.get('map').setAttr('k', 'v0')
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          const umA2 = new Y.UndoManager(dA2.get('map'), { captureTimeout: 0 })
          try {
            dB2.get('map').setAttr('k', 'vB')
            dA2.get('map').setAttr('k', 'vA1')
            umA2.undo() // live redone head I0' ('v0')
            // Sync while I0' is LIVE -> I0' wins at sync ('v0')
            Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
            assertInvariant(dA2.get('map').getAttr('k') === 'v0', `BUG-COLLAB-03(J2:setup,gc=${gc}): expected 'v0'`)
            // Online post-sync deleteAttr -> undo MUST restore 'v0'
            dA2.get('map').deleteAttr('k')
            umA2.undo()
            assertInvariant(
              dA2.get('map').getAttr('k') === 'v0',
              `BUG-COLLAB-03(J2:onlineDelete,gc=${gc}): false positive blocked post-sync deleteAttr undo! got ${String(dA2.get('map').getAttr('k'))}`
            )
          } finally {
            umA2.destroy()
            dA2.destroy()
            dB2.destroy()
          }
        }

        // J3: ignoreRemoteAttributeChanges: true still restores 'v0'
        const dA3 = new Y.Doc({ gc: false })
        dA3.clientID = 2
        const dB3 = new Y.Doc({ gc: false })
        dB3.clientID = 1
        dA3.get('map').setAttr('k', 'v0')
        Y.applyUpdate(dB3, Y.encodeStateAsUpdate(dA3), 'remote')
        const umA3 = new Y.UndoManager(dA3.get('map'), { captureTimeout: 0, ignoreRemoteAttributeChanges: true })
        try {
          dB3.get('map').setAttr('k', 'vB')
          dA3.get('map').deleteAttr('k')
          umA3.undo()
          dA3.get('map').deleteAttr('k')
          Y.applyUpdate(dA3, Y.encodeStateAsUpdate(dB3), 'remote')
          umA3.undo()
          assertInvariant(
            dA3.get('map').getAttr('k') === 'v0',
            `BUG-COLLAB-03(J3:ignoreTrue): expected 'v0', got ${String(dA3.get('map').getAttr('k'))}`
          )
        } finally {
          umA3.destroy()
          dA3.destroy()
          dB3.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
      runPartF()
      runPartG()
      runPartH()
      runPartI()
      runPartJ()
    }
  },
  {
    id: 'BUG-COLLAB-11-REDO-DELETEFILTER',
    title: 'UndoManager redoItem overwrites live map head via Item.integrate without consulting deleteFilter (COLLAB-11)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Collaborative ignoreRemoteAttributeChanges:true + owner-based deleteFilter
      // Peer A's undo must NOT overwrite Peer B's protected attribute, calling deleteFilter exactly once.
      const runPartA = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        const mA = dA.get('m')
        const mB = dB.get('m')
        mA.setAttr('k', 'v0')
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        let filterCalls = 0
        const umA = new Y.UndoManager(mA, {
          captureTimeout: 0,
          ignoreRemoteAttributeChanges: true,
          deleteFilter: item => {
            filterCalls++
            return item.id.client === dA.clientID
          }
        })
        try {
          mA.setAttr('k', 'vA')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          mB.setAttr('k', 'vB_protected')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            mA.getAttr('k') === 'vB_protected' && mB.getAttr('k') === 'vB_protected' && filterCalls === 1,
            `BUG-COLLAB-11(A): deleteFilter bypassed on remote map head! kA=${String(mA.getAttr('k'))}, kB=${String(mB.getAttr('k'))}, filterCalls=${filterCalls}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-11:A:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-11:A:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B: Default ignoreRemoteAttributeChanges:false with deleteFilter
      // B1: blocks overwrite with filterCalls===1 and falls through to earlier undoable step
      // B2: deleteAttr + deleteFilter:()=>false still restores deleted attr with filterCalls===0
      // B3: stateful non-idempotent deleteFilter (false on call 1, true on call 2) must only be called once
      const runPartB = () => {
        // B1
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          m.setAttr('k', 'v0')
          let kFilterCalls = 0
          const um = new Y.UndoManager(m, {
            captureTimeout: 0,
            deleteFilter: item => {
              if (item.parentSub === 'k') {
                kFilterCalls++
                return false
              }
              return true
            }
          })
          try {
            m.setAttr('other', 'ok') // S0
            m.setAttr('k', 'v1') // S1: overwrites v0
            um.undo() // S1 blocked on 'k', must fall through to undo S0 ('other')
            assertInvariant(
              m.getAttr('k') === 'v1' && !m.hasAttr('other') && kFilterCalls === 1,
              `BUG-COLLAB-11(B1): expected k='v1', other=undefined, kFilterCalls=1; got k=${String(m.getAttr('k'))}, other=${String(m.getAttr('other'))}, calls=${kFilterCalls}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:B1' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // B2: undoing deleteAttr does not delete any live head, so deleteFilter:()=>false must allow restore
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          m.setAttr('k', 'v0')
          let calls = 0
          const um = new Y.UndoManager(m, {
            captureTimeout: 0,
            deleteFilter: () => {
              calls++
              return false
            }
          })
          try {
            m.deleteAttr('k')
            um.undo()
            assertInvariant(
              m.getAttr('k') === 'v0' && calls === 0,
              `BUG-COLLAB-11(B2:deleteAttrRestore): expected 'v0' with 0 deleteFilter calls, got k=${String(m.getAttr('k'))}, calls=${calls}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:B2' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // B3: stateful deleteFilter returning false on 1st call and true on 2nd must NOT be called twice
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const m = doc.get('m')
          m.setAttr('k', 'v0')
          let calls = 0
          const um = new Y.UndoManager(m, {
            captureTimeout: 0,
            deleteFilter: () => {
              calls++
              return calls > 1
            }
          })
          try {
            m.setAttr('k', 'v1')
            um.undo()
            assertInvariant(
              m.getAttr('k') === 'v1' && calls === 1,
              `BUG-COLLAB-11(B3:statefulFilter): deleteFilter called ${calls} times (expected 1), k=${String(m.getAttr('k'))}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:B3' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part C: redo() must also respect deleteFilter when overwriting live map head restored by undo()
      const runPartC = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        m.setAttr('k', 'v0')
        let protectV0 = false
        let redoFilterCalls = 0
        const um = new Y.UndoManager(m, {
          captureTimeout: 0,
          deleteFilter: item => {
            if (!protectV0) return true
            redoFilterCalls++
            return !(item.content instanceof Y.ContentAny && item.content.arr[0] === 'v0')
          }
        })
        try {
          m.setAttr('k', 'v1')
          um.undo() // restores v0 -> v0'
          assertInvariant(m.getAttr('k') === 'v0', 'BUG-COLLAB-11(C:setup): expected v0')
          protectV0 = true
          um.redo() // must NOT overwrite protected v0'
          assertInvariant(
            m.getAttr('k') === 'v0' && redoFilterCalls === 1,
            `BUG-COLLAB-11(C:redo): expected protected 'v0' with calls=1, got k=${String(m.getAttr('k'))}, calls=${redoFilterCalls}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:C' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part D: Nested ContentType map attribute with deleted children in itemsToRedo
      // Rejecting box1 via deleteFilter must protect box1, skip box0 & box0's children, and call deleteFilter(box1) only once
      const runPartD = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const root = doc.get('r')
        const box0 = new Y.Node('box')
        box0.insert(0, 'old-text')
        root.setAttr('box', box0)
        const box1 = new Y.Node('box')
        box1.insert(0, 'protected-text')
        let box1FilterCalls = 0
        const um = new Y.UndoManager(root, {
          captureTimeout: 0,
          deleteFilter: item => {
            if (item.content instanceof Y.ContentType && item.content.type === box1) {
              box1FilterCalls++
              return false
            }
            return true
          }
        })
        try {
          root.setAttr('box', box1) // deletes box0 and 'old-text'
          um.undo()
          const currentBox = root.getAttr('box')
          assertInvariant(
            currentBox === box1 && box1FilterCalls === 1,
            `BUG-COLLAB-11(D:nestedContentType): expected box1 protected with calls=1, got same=${currentBox === box1}, calls=${box1FilterCalls}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:D' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part E: deleteFilter throwing inside redoItem map overwrite must leave item.redone=null and clean UM flags
      const runPartE = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        m.setAttr('k', 'v0') // (1,0)
        const um = new Y.UndoManager(m, {
          captureTimeout: 0,
          deleteFilter: () => {
            throw new Error('boom-map-deleteFilter')
          }
        })
        try {
          m.setAttr('k', 'v1') // (1,1)
          let caught = null
          try {
            um.undo()
          } catch (err) {
            caught = err
          }
          const v0Struct = doc.store.get(Y.createID(1, 0))
          assertInvariant(
            caught instanceof Error && caught.message === 'boom-map-deleteFilter' &&
            m.getAttr('k') === 'v1' &&
            v0Struct instanceof Y.Item && v0Struct.redone === null &&
            !um.undoing && !um.redoing && um.currStackItem === null,
            `BUG-COLLAB-11(E:throw): dirty state after deleteFilter throw! k=${String(m.getAttr('k'))}, redone=${String(v0Struct instanceof Y.Item ? v0Struct.redone : 'n/a')}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:E' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part F: undoContentIds with custom deleteFilter must also protect live map head
      const runPartF = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const m = doc.get('m')
        m.setAttr('k', 'v0')
        const sv = Y.encodeStateVector(doc)
        m.setAttr('k', 'v1')
        const diff = Y.encodeStateAsUpdate(doc, sv)
        let calls = 0
        try {
          Y.undoContentIds(doc, Y.createContentIdsFromUpdate(diff), {
            deleteFilter: () => {
              calls++
              return false
            }
          })
          assertInvariant(
            m.getAttr('k') === 'v1' && calls === 1,
            `BUG-COLLAB-11(F:undoContentIds): expected 'v1' with calls=1, got k=${String(m.getAttr('k'))}, calls=${calls}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-11:F' })
        } finally {
          doc.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
      runPartF()
    }
  },
  {
    id: 'BUG-COLLAB-06-REDO-CONTENTDELETED',
    title: 'UndoManager redoItem copies GCd ContentDeleted items, deleting live remote map attributes and broadcasting ghost tombstones (COLLAB-06)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: ignoreRemoteAttributeChanges:true + addToScope on gc:true doc must NOT delete live remote map attr
      const runPartA = () => {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 2
        const t1 = dA.get('t1')
        const m2A = dA.get('m2')
        const m2B = dB.get('m2')
        m2A.setAttr('k', 'v0')
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

        const umA = new Y.UndoManager(t1, { captureTimeout: 0, ignoreRemoteAttributeChanges: true })
        try {
          dA.transact(() => {
            t1.insert(0, 'x')
            m2A.setAttr('k', 'v1') // deletes v0 while m2 is not in umA.scope -> v0 GC'd to ContentDeleted
          })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          m2B.setAttr('k', 'vB_live')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          const clockBefore = dA.store.getClock(1)
          umA.addToScope(m2A)
          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          const clockAfter = dA.store.getClock(1)
          assertInvariant(
            m2A.getAttr('k') === 'vB_live' && m2B.getAttr('k') === 'vB_live' &&
            t1.toString() === '' && clockAfter === clockBefore,
            `BUG-COLLAB-06(A): GCd ContentDeleted deleted live remote attr or broadcast ghost! kA=${String(m2A.getAttr('k'))}, kB=${String(m2B.getAttr('k'))}, clockDelta=${clockAfter - clockBefore}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-06:A:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-06:A:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B: Default ignoreRemoteAttributeChanges:false + addToScope on gc:true doc must NOT integrate/broadcast ghost ContentDeleted head
      const runPartB = () => {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 2
        const t1 = dA.get('t1')
        const m2A = dA.get('m2')
        const m2B = dB.get('m2')
        m2A.setAttr('k', 'v0') // (1,0)
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

        const umA = new Y.UndoManager(t1, { captureTimeout: 0 })
        try {
          dA.transact(() => {
            t1.insert(0, 'x') // (1,1)
            m2A.setAttr('k', 'v1') // (1,2), deletes (1,0) -> GC'd to ContentDeleted
          })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          const clockBefore = dA.store.getClock(1)
          umA.addToScope(m2A)
          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          const clockAfter = dA.store.getClock(1)
          const v0Struct = dA.store.get(Y.createID(1, 0))
          const headB = m2B._map.get('k')
          assertInvariant(
            clockAfter === clockBefore &&
            v0Struct instanceof Y.Item && v0Struct.redone === null &&
            headB !== undefined && headB.id.client === 1 && headB.id.clock === 2 &&
            t1.toString() === '',
            `BUG-COLLAB-06(B): ghost ContentDeleted head broadcast! clockDelta=${clockAfter - clockBefore}, v0.redone=${String(v0Struct instanceof Y.Item ? v0Struct.redone : 'n/a')}, headB=${headB ? `${headB.id.client}:${headB.id.clock}` : 'none'}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-06:B:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-06:B:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part C: List ContentDeleted tombstone must NOT emit ghost struct or block undo fallthrough;
      // undoContentIds on gc:true doc must skip GCd ContentDeleted list & map items cleanly
      const runPartC = () => {
        // C1: Stack fallthrough over GC'd list delete
        {
          const doc = new Y.Doc({ gc: true })
          doc.clientID = 1
          const t1 = doc.get('t1')
          const t2 = doc.get('t2')
          t2.insert(0, 'abc') // (1,0..3)
          const um = new Y.UndoManager(t1, { captureTimeout: 0 })
          try {
            t1.insert(0, 'keep') // S0
            doc.transact(() => {
              t1.insert(4, 'x')
              t2.delete(0, 3) // t2 not in scope -> GC'd to ContentDeleted
            }) // S1
            doc.transact(() => {
              t1.delete(4, 1) // remove 'x' via untracked origin so S1 only has GC'd t2 delete left
            }, 'remote')

            const clockBefore = doc.store.getClock(1)
            um.addToScope(t2)
            um.undo() // S1 has only GC'd ContentDeleted -> must skip S1 (no ghost!) and undo S0 ('keep')
            const clockAfter = doc.store.getClock(1)
            assertInvariant(
              t1.toString() === '' && t2.toString() === '' && clockAfter === clockBefore,
              `BUG-COLLAB-06(C1:listFallthrough): expected t1='' and clockDelta=0, got t1='${t1.toString()}', clockDelta=${clockAfter - clockBefore}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-06:C1' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // C2: undoContentIds on gc:true doc with GC'd list and map tombstones
        {
          const doc = new Y.Doc({ gc: true })
          doc.clientID = 1
          const t = doc.get('t')
          const m = doc.get('m')
          t.insert(0, 'abc')
          m.setAttr('k', 'v0')
          const sv0 = Y.encodeStateVector(doc)
          t.delete(0, 3) // GC'd to ContentDeleted
          m.setAttr('k', 'v1') // v0 GC'd to ContentDeleted
          const diff = Y.encodeStateAsUpdate(doc, sv0)
          m.setAttr('k', 'v_live') // later live value

          const clockBefore = doc.store.getClock(1)
          try {
            Y.undoContentIds(doc, Y.createContentIdsFromUpdate(diff), { ignoreRemoteAttributeChanges: true })
            const clockAfter = doc.store.getClock(1)
            assertInvariant(
              m.getAttr('k') === 'v_live' && t.toString() === '' && clockAfter === clockBefore,
              `BUG-COLLAB-06(C2:undoContentIds): expected v_live & clockDelta=0, got k=${String(m.getAttr('k'))}, clockDelta=${clockAfter - clockBefore}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-06:C2' })
          } finally {
            doc.destroy()
          }
        }
      }

      // Part D: Newer GC'd ContentDeleted map item in deletesToRedo must still shadow older non-GC'd map item
      const runPartD = () => {
        const dA = new Y.Doc({ gc: true })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: true })
        dB.clientID = 100
        const dC = new Y.Doc({ gc: true })
        dC.clientID = 50
        const t1 = dA.get('t1')
        const mA = dA.get('m')
        const mB = dB.get('m')
        const mC = dC.get('m')

        mB.setAttr('k', 'vB_old')
        Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
        // Second UM keeps vB_old un-GC'd while vC_newer gets GC'd
        const umKeep = new Y.UndoManager(mA, { captureTimeout: 0, trackedOrigins: new Set(['keep-only']) })
        const umA = new Y.UndoManager(t1, { captureTimeout: 500, ignoreRemoteAttributeChanges: true, trackedOrigins: new Set([null, 'keep-only']) })
        try {
          dA.transact(() => {
            t1.insert(0, 'a')
            mA.setAttr('k', 'vA1') // deletes vB_old (kept by umKeep!)
          }, 'keep-only')
          Y.applyUpdate(dC, Y.encodeStateAsUpdate(dA), 'remote')
          mC.setAttr('k', 'vC_newer')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dC), 'remote')
          dA.transact(() => {
            t1.insert(1, 'b')
            mA.setAttr('k', 'vA2') // deletes vC_newer while mA not in umA & origin=null not in umKeep -> vC_newer GC'd!
          })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          mB.setAttr('k', 'v_current')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          umA.addToScope(mA)
          umA.undo() // vC_newer (GC'd) must still shadow stale vB_old -> must NOT resurrect vB_old over v_current!
          assertInvariant(
            mA.getAttr('k') === 'v_current',
            `BUG-COLLAB-06(D:shadowByGcdNewer): stale vB_old resurrected over newer GCd vC_newer! got ${String(mA.getAttr('k'))}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-06:D' })
        } finally {
          umA.destroy()
          umKeep.destroy()
          dA.destroy()
          dB.destroy()
          dC.destroy()
        }
      }

      // Part E: ContentDeleted WITH redone !== null must still resolve via getRedoneItem (not broken by ContentDeleted guard)
      const runPartE = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('t')
        const root = doc.get('r')
        text.insert(0, 'hello') // (1,0..5)
        const p = new Y.Node('p')
        root.push([p]) // (1,5)
        const um1 = new Y.UndoManager([text, root], { captureTimeout: 0 })
        try {
          text.delete(0, 5) // S1
          root.delete(0, 1) // S2
          um1.undo() // S2: restores p -> p' ((1,5).redone = (1,6)), clears keep on (1,5)
          um1.undo() // S1: restores 'hello' -> (1,0..5).redone = (1,7), clears keep on (1,0..5)
          const gcIds = Y.createIdSet()
          gcIds.add(1, 0, 6)
          Y.gcIdSet(doc, gcIds)
          const oldText = doc.store.get(Y.createID(1, 0))
          const oldP = doc.store.get(Y.createID(1, 5))
          assertInvariant(
            oldText instanceof Y.Item && oldText.content instanceof Y.ContentDeleted && oldText.redone !== null &&
            oldP instanceof Y.Item && oldP.content instanceof Y.ContentDeleted && oldP.redone !== null,
            'BUG-COLLAB-06(E:setup): expected GCd ContentDeleted items with non-null redone'
          )
          // undoContentIds invoking redoItem on ContentDeleted with redone !== null must resolve cleanly with 0 new structs
          const clockBefore = doc.store.getClock(1)
          Y.undoContentIds(doc, { inserts: Y.createIdSet(), deletes: gcIds })
          assertInvariant(
            doc.store.getClock(1) === clockBefore && text.toString() === 'hello' && root.length === 1,
            `BUG-COLLAB-06(E:redonePreserved): unexpected mutation on already-redone ContentDeleted! clockDelta=${doc.store.getClock(1) - clockBefore}`
          )
          um1.redo() // redoes S1 (deletes 'hello'')
          assertInvariant(text.toString() === '', `BUG-COLLAB-06(E:redo1): expected '', got '${text.toString()}'`)
          um1.redo() // redoes S2 (deletes p')
          assertInvariant(root.length === 0, `BUG-COLLAB-06(E:redo2): expected 0, got ${root.length}`)
          um1.undo() // restores p''
          um1.undo() // restores 'hello'''
          assertInvariant(
            text.toString() === 'hello' && root.length === 1,
            `BUG-COLLAB-06(E:undoBack): expected 'hello' & root=1, got '${text.toString()}' & ${root.length}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-06:E' })
        } finally {
          um1.destroy()
          doc.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-COLLAB-09-REDO-TRACE-ANCHOR',
    title: 'UndoManager redoItem leftTrace/rightTrace follows redone START clock instead of surviving END/START clock, causing mid-word corruption and index-0/EOF teleportation (COLLAB-09)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: 1-hop leftTrace split causes mid-word corruption ('<p>H!Qello world</p>' instead of '<p>HQello world!</p>')
      const runPartA = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        const rA = dA.get('r')
        const rB = dB.get('r')
        const pA = new Y.Node('p')
        pA.insert(0, 'Hello world!')
        rA.push([pA])
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
        try {
          pA.delete(11, 1) // S1: delete '!'
          rA.delete(0, 1) // S2: delete pA
          umA.undo() // S2: restore pA'
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          rB.get(0).insert(1, 'Q') // splits redone 'Hello world' into 'H' + 'Q' + 'ello world'
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          umA.undo() // S1: restore '!' after 'd'
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            rA.toString() === '<p>HQello world!</p>' && rB.toString() === '<p>HQello world!</p>',
            `BUG-COLLAB-09(A:1hopSplit): expected '<p>HQello world!</p>', got A='${rA.toString()}', B='${rB.toString()}'`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-09:A:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-09:A:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part B: 2-hop leftTrace teleportation (B1: leading 'H' deleted; B2: trailing 'd' deleted)
      const runPartB = () => {
        for (const variant of ['deleteLeading', 'deleteTrailing']) {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const rA = dA.get('r')
          const rB = dB.get('r')
          const pA = new Y.Node('p')
          pA.insert(0, 'Hello world!')
          rA.push([pA])
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            pA.delete(11, 1) // S1: delete '!'
            rA.delete(0, 1) // S2: delete p0
            umA.undo() // restore p1
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            if (variant === 'deleteLeading') {
              rB.get(0).delete(0, 1) // delete 'H' -> 'ello world'
            } else {
              rB.get(0).delete(10, 1) // delete 'd' -> 'Hello worl'
            }
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            rA.delete(0, 1) // S3: delete p1
            umA.undo() // restore p2
            umA.undo() // S1: restore '!'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const expected = variant === 'deleteLeading' ? '<p>ello world!</p>' : '<p>Hello worl!</p>'
            assertInvariant(
              rA.toString() === expected && rB.toString() === expected,
              `BUG-COLLAB-09(B:${variant}): expected '${expected}', got A='${rA.toString()}', B='${rB.toString()}'`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-COLLAB-09:B:${variant}:dA` })
            verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-COLLAB-09:B:${variant}:dB` })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part C: 1-hop leftTrace merged suffix on restored parent (must split cleanly via getItemCleanEnd)
      const runPartC = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        const rA = dA.get('r')
        const rB = dB.get('r')
        const pA = new Y.Node('p')
        pA.insert(0, 'Hello world!')
        rA.push([pA])
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
        try {
          pA.delete(11, 1) // S1: delete '!'
          rA.delete(0, 1) // S2: delete p0
          umA.undo() // restore p1 ('Hello world')
          // Append '??' via untracked local origin so tryMerge merges 'Hello world??' into one Item
          dA.transact(() => {
            rA.get(0).insert(11, '??')
          }, 'untracked')
          umA.undo() // S1: restore '!' immediately after 'Hello world' and before '??'
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            rA.toString() === '<p>Hello world!??</p>' && rB.toString() === '<p>Hello world!??</p>',
            `BUG-COLLAB-09(C:mergedSuffix): expected '<p>Hello world!??</p>', got A='${rA.toString()}', B='${rB.toString()}'`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-09:C:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-09:C:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part D: Symmetric rightTrace 2-hop leading deletion (must anchor before surviving 'ello world', not EOF)
      const runPartD = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        const rA = dA.get('r')
        const rB = dB.get('r')
        const pA = new Y.Node('p')
        pA.insert(0, '!Hello world')
        rA.push([pA])
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
        try {
          pA.delete(0, 1) // S1: delete '!' at index 0 (left===null, anchored only by right='Hello world')
          rA.delete(0, 1) // S2: delete p0
          umA.undo() // restore p1
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          rB.get(0).delete(0, 1) // delete 'H' -> 'ello world'
          rB.get(0).insert(10, 'ZZ') // 'ello worldZZ'
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          rA.delete(0, 1) // S3: delete p1
          umA.undo() // restore p2
          umA.undo() // S1: restore '!' at start before 'ello worldZZ'
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          assertInvariant(
            rA.toString() === '<p>!ello worldZZ</p>' && rB.toString() === '<p>!ello worldZZ</p>',
            `BUG-COLLAB-09(D:rightTrace2hop): expected '<p>!ello worldZZ</p>', got A='${rA.toString()}', B='${rB.toString()}'`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-09:D:dA' })
          verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-09:D:dB' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part E: Nested ContentAny array split + O(1) span jump over large 15,000-char deleted suffix
      const runPartE = () => {
        // E1: ContentAny array split
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          const rA = dA.get('r')
          const rB = dB.get('r')
          const arrA = new Y.Node('a')
          arrA.insert(0, [1, 2, 3, 4, 99])
          rA.push([arrA])
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(rA, { captureTimeout: 0 })
          try {
            arrA.delete(4, 1) // delete 99
            rA.delete(0, 1) // delete arrA
            umA.undo() // restore arrA'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            rB.get(0).insert(1, [77]) // [1, 77, 2, 3, 4]
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
            umA.undo() // restore 99 at end
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            assertInvariant(
              JSON.stringify(rA.get(0).toArray()) === '[1,77,2,3,4,99]' &&
              JSON.stringify(rB.get(0).toArray()) === '[1,77,2,3,4,99]',
              `BUG-COLLAB-09(E1:arraySplit): expected [1,77,2,3,4,99], got A=${JSON.stringify(rA.get(0).toArray())}`
            )
            verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-09:E1:dA' })
            verifyDocInvariants(dB, { expectNoPending: true, label: 'BUG-COLLAB-09:E1:dB' })
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // E2: Large 20,000-char string with 15,000-char deleted suffix (verifying O(1) span jump)
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const r = doc.get('r')
          const p = new Y.Node('p')
          p.insert(0, 'a'.repeat(5000) + 'b'.repeat(15000) + '!')
          r.push([p])
          const um = new Y.UndoManager(r, { captureTimeout: 0 })
          try {
            p.delete(20000, 1) // S1: delete '!'
            r.delete(0, 1) // S2: delete p0
            um.undo() // restore p1
            doc.transact(() => {
              r.get(0).delete(5000, 15000) // delete trailing 15,000 'b's via untracked origin
            }, 'remote')
            r.delete(0, 1) // S3: delete p1
            um.undo() // restore p2
            const t0 = performance.now()
            um.undo() // S1: restore '!' after 5,000 'a's via O(1) span jump
            const dt = performance.now() - t0
            const str = r.get(0).toString()
            assertInvariant(
              str.length === 5008 && str.endsWith('a!</p>') && dt < 200,
              `BUG-COLLAB-09(E2:largeSpanJump): len=${str.length}, end='${str.slice(-8)}', dt=${dt.toFixed(1)}ms`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-09:E2' })
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-NT1-NESTED-APPLYUPDATE-CLIENTID',
    title: 'Nested applyUpdate inside local doc.transact (including DiffRenderer.rejectAllChanges) falsely randomizes doc.clientID (NT-1)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Nested applyUpdate / applyUpdateV2 mixed with local edits (both orders & echo) must NOT change doc.clientID
      const runPartA = () => {
        for (const useV2 of [false, true]) {
          for (const order of ['applyFirst', 'localFirst']) {
            const dA = new Y.Doc({ gc: false })
            dA.clientID = 1
            const dB = new Y.Doc({ gc: false })
            dB.clientID = 2
            try {
              dA.get('t').insert(0, 'base')
              const baseU = useV2 ? Y.encodeStateAsUpdateV2(dA) : Y.encodeStateAsUpdate(dA)
              if (useV2) Y.applyUpdateV2(dB, baseU)
              else Y.applyUpdate(dB, baseU)

              dB.get('t').insert(4, '-remote')
              // Include dA's own echoed structs alongside dB's new structs
              const remoteU = useV2 ? Y.encodeStateAsUpdateV2(dB) : Y.encodeStateAsUpdate(dB)

              dA.transact(() => {
                if (order === 'applyFirst') {
                  if (useV2) Y.applyUpdateV2(dA, remoteU, 'remote')
                  else Y.applyUpdate(dA, remoteU, 'remote')
                  dA.get('t').insert(0, 'local-')
                } else {
                  dA.get('t').insert(0, 'local-')
                  if (useV2) Y.applyUpdateV2(dA, remoteU, 'remote')
                  else Y.applyUpdate(dA, remoteU, 'remote')
                }
              })

              assertInvariant(
                dA.clientID === 1,
                `BUG-NT1(A:v2=${useV2}:${order}): nested applyUpdate falsely changed doc.clientID from 1 to ${dA.clientID}`
              )
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              assertInvariant(
                dA.get('t').toString() === dB.get('t').toString(),
                `BUG-NT1(A:v2=${useV2}:${order}): peers diverged A='${dA.get('t').toString()}' B='${dB.get('t').toString()}'`
              )
              verifyDocInvariants(dA, { expectNoPending: true, label: `BUG-NT1:A:dA:${useV2}:${order}` })
              verifyDocInvariants(dB, { expectNoPending: true, label: `BUG-NT1:A:dB:${useV2}:${order}` })
            } finally {
              dA.destroy()
              dB.destroy()
            }
          }
        }
      }

      // Part B: DiffRenderer.rejectAllChanges() must NOT falsely randomize prevDoc.clientID
      const runPartB = () => {
        const prev = new Y.Doc({ gc: true })
        prev.clientID = 1
        const next = new Y.Doc({ gc: true, isSuggestionDoc: true })
        next.clientID = 2
        prev.get('t').insert(0, 'hello')
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev), 'init')
        const dr = Y.createDiffRenderer(prev, next)
        try {
          next.get('t').delete(0, 5)
          next.get('t').insert(0, 'draft')
          dr.rejectAllChanges()
          assertInvariant(
            prev.clientID === 1 && prev.get('t').toString() === 'hello' && next.get('t').toString() === 'hello',
            `BUG-NT1(B:rejectAll): prev.clientID=${prev.clientID} (expected 1), prev='${prev.get('t').toString()}', next='${next.get('t').toString()}'`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-NT1:B:prev' })
          verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-NT1:B:next' })
        } finally {
          dr.destroy()
          prev.destroy()
          next.destroy()
        }
      }

      // Part C: Genuine remote clientID collisions (top-level V1/V2, GC-only, nested, and deferred pendingStructs) MUST still regenerate doc.clientID
      const runPartC = () => {
        // C1: top-level Item & GC collisions (V1 and V2)
        for (const useV2 of [false, true]) {
          for (const gcOnly of [false, true]) {
            const evil = new Y.Doc({ gc: true })
            evil.clientID = 42
            const victim = new Y.Doc({ gc: true })
            victim.clientID = 42
            try {
              if (gcOnly) {
                const p = new Y.Node('p')
                evil.get('r').push([p]) // (42, 0)
                p.insert(0, 'secret') // (42, 1..7)
                evil.get('r').delete(0, 1) // child becomes GC(42, 1, 6)
                const sv = Y.encodeStateVector(new Map([[42, 1]]))
                const gcDiff = useV2 ? Y.encodeStateAsUpdateV2(evil, sv) : Y.encodeStateAsUpdate(evil, sv)
                if (useV2) Y.applyUpdateV2(victim, gcDiff)
                else Y.applyUpdate(victim, gcDiff)
              } else {
                evil.get('t').insert(0, 'boom')
                const u = useV2 ? Y.encodeStateAsUpdateV2(evil) : Y.encodeStateAsUpdate(evil)
                if (useV2) Y.applyUpdateV2(victim, u)
                else Y.applyUpdate(victim, u)
              }
              assertInvariant(
                victim.clientID !== 42,
                `BUG-NT1(C1:v2=${useV2}:gcOnly=${gcOnly}): real collision failed to change clientID!`
              )
            } finally {
              evil.destroy()
              victim.destroy()
            }
          }
        }

        // C2: nested collision in both orders
        for (const order of ['applyFirst', 'localFirst']) {
          const evil = new Y.Doc({ gc: false })
          evil.clientID = 77
          const victim = new Y.Doc({ gc: false })
          victim.clientID = 77
          try {
            evil.get('t').insert(0, 'XY') // (77, 0..2)
            const evilU = Y.encodeStateAsUpdate(evil)
            victim.transact(() => {
              if (order === 'applyFirst') {
                Y.applyUpdate(victim, evilU, 'remote')
                victim.get('t').insert(0, 'a')
              } else {
                victim.get('t').insert(0, 'a') // (77, 0) -> evil's (77, 1) still collides!
                Y.applyUpdate(victim, evilU, 'remote')
              }
            })
            assertInvariant(
              victim.clientID !== 77,
              `BUG-NT1(C2:${order}): nested real collision failed to change clientID!`
            )
          } finally {
            evil.destroy()
            victim.destroy()
          }
        }

        // C3: deferred pendingStructs collision (missing dependency from client 99) must regenerate clientID immediately
        {
          const peer99 = new Y.Doc({ gc: false })
          peer99.clientID = 99
          const evil = new Y.Doc({ gc: false })
          evil.clientID = 88
          const victim = new Y.Doc({ gc: false })
          victim.clientID = 88
          try {
            peer99.get('t').insert(0, 'A') // (99, 0)
            Y.applyUpdate(evil, Y.encodeStateAsUpdate(peer99))
            const svBefore = Y.encodeStateVector(evil)
            evil.get('t').insert(1, 'B') // (88, 0) depends on origin=(99, 0)
            const uDeferred = Y.encodeStateAsUpdate(evil, svBefore)

            // Deliver uDeferred to victim WITHOUT (99, 0): (88, 0) is deferred in pendingStructs!
            Y.applyUpdate(victim, uDeferred)
            assertInvariant(
              victim.clientID !== 88,
              `BUG-NT1(C3:deferredCollision): deferred colliding struct failed to change clientID immediately! clientID=${victim.clientID}`
            )
          } finally {
            peer99.destroy()
            evil.destroy()
            victim.destroy()
          }
        }
      }

      // Part D: Non-collision negative cases (self-echo, remote delete-only, Skip-only) must preserve doc.clientID
      const runPartD = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 55
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 66
        try {
          dA.get('t').insert(0, 'hello')
          const selfU = Y.encodeStateAsUpdate(dA)
          Y.applyUpdate(dA, selfU) // idempotent self-echo
          assertInvariant(dA.clientID === 55, `BUG-NT1(D1:echo): clientID changed to ${dA.clientID}`)

          Y.applyUpdate(dB, selfU)
          const svB = Y.encodeStateVector(dB)
          dB.get('t').delete(0, 5) // delete-only update deleting client 55's items
          const delU = Y.encodeStateAsUpdate(dB, svB)
          Y.applyUpdate(dA, delU)
          assertInvariant(dA.clientID === 55, `BUG-NT1(D2:deleteOnly): clientID changed to ${dA.clientID}`)

          // D3: Skip-only update for doc.clientID must NOT trigger clientID collision
          const skipDoc = new Y.Doc({ gc: false })
          skipDoc.clientID = 55
          try {
            const enc = new Y.UpdateEncoderV1()
            encoding.writeVarUint(enc.restEncoder, 1) // 1 client
            encoding.writeVarUint(enc.restEncoder, 1) // 1 struct
            encoding.writeVarUint(enc.restEncoder, 55) // clientID
            encoding.writeVarUint(enc.restEncoder, 0) // clock
            new Y.Skip(Y.createID(55, 0), 3).write(enc, 0)
            Y.writeIdSet(enc, Y.createIdSet())
            Y.applyUpdate(skipDoc, enc.toUint8Array())
            assertInvariant(skipDoc.clientID === 55, `BUG-NT1(D3:skipOnly): clientID changed to ${skipDoc.clientID}`)
          } finally {
            skipDoc.destroy()
          }
        } finally {
          dA.destroy()
          dB.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
    }
  },
  {
    id: 'BUG-COLLAB-10-DIFFRENDERER-ORIGINS',
    title: 'DiffRenderer internal applyUpdate/transact calls omit non-null origin, poisoning UndoManagers and prematurely mirroring rejectChanges (COLLAB-10)',
    targetPr: 'COLLAB-10',
    run: () => {
      // Part A: prevDoc -> nextDoc mirroring (_prevUpdateListener) must pass non-null origin (renderer)
      // so nextDoc UndoManager does not capture prevDoc edits, does not wipe redoStack, and still
      // records concurrent map LWW conflicts.
      const runPartA = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: false, isSuggestionDoc: true })
        nextDoc.clientID = 2
        prevDoc.get('t').insert(0, 'hello')
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        const nextText = nextDoc.get('t')
        nextText.useRenderer(renderer)
        const umNext = new Y.UndoManager(nextText, { captureTimeout: 0 })
        try {
          // Local suggestion + undo so umNext has a live redoStack entry
          nextText.insert(5, '!')
          umNext.undo()
          assertInvariant(umNext.undoStack.length === 0 && umNext.canRedo(), 'BUG-COLLAB-10(A): setup redoStack failed')

          /** @type {Array<any>} */
          const nextUpdateOrigins = []
          /** @type {Array<any>} */
          const nextDeltaOrigins = []
          nextDoc.on('update', (_u, origin) => { nextUpdateOrigins.push(origin) })
          nextText.on('delta', (_d, origin) => { nextDeltaOrigins.push(origin) })

          // Local edit on prevDoc (origin=null) and remote edit on prevDoc (origin='peer')
          prevDoc.get('t').insert(5, ' world')
          const peer = new Y.Doc({ gc: false })
          peer.clientID = 3
          try {
            Y.applyUpdate(peer, Y.encodeStateAsUpdate(prevDoc))
            peer.get('t').insert(11, '2')
            Y.applyUpdate(prevDoc, Y.encodeStateAsUpdate(peer), 'peer')
          } finally {
            peer.destroy()
          }

          assertInvariant(
            umNext.undoStack.length === 0,
            `BUG-COLLAB-10(A): nextDoc UndoManager captured prevDoc mirrored edits! undoStack=${umNext.undoStack.length}`
          )
          assertInvariant(
            umNext.canRedo(),
            'BUG-COLLAB-10(A): prevDoc mirrored edits wiped nextDoc UndoManager redoStack!'
          )
          assertInvariant(
            nextUpdateOrigins.length === 2 && nextUpdateOrigins.every(o => o === renderer),
            `BUG-COLLAB-10(A): nextDoc update origins should equal renderer, got ${nextUpdateOrigins.length}`
          )
          assertInvariant(
            nextDeltaOrigins.length === 2 && nextDeltaOrigins.every(o => o === renderer),
            `BUG-COLLAB-10(A): nextDoc delta origins should equal renderer, got ${nextDeltaOrigins.length}`
          )

          // Redo must restore only '!', and subsequent undo must leave 'hello world2' intact
          umNext.redo()
          assertInvariant(nextText.toString() === 'hello world2!', `BUG-COLLAB-10(A): redo unexpected text=${JSON.stringify(nextText.toString())}`)
          umNext.undo()
          assertInvariant(nextText.toString() === 'hello world2', `BUG-COLLAB-10(A): undo corrupted prevDoc content, text=${JSON.stringify(nextText.toString())}`)

          // Concurrent map overwrite arriving from prevDoc must be recorded as conflict by umNext (ignoreRemoteAttributeChanges:false)
          const prevMap = prevDoc.get('m')
          const nextMap = nextDoc.get('m')
          prevMap.setAttr('k', 'base')
          const umMap = new Y.UndoManager(nextMap, { captureTimeout: 0, ignoreRemoteAttributeChanges: false })
          try {
            nextMap.setAttr('k', 'local') // client 2 (higher clientID)
            prevMap.setAttr('k', 'remote') // client 1 (lower clientID) -> concurrent LWW sibling under 'local'
            assertInvariant(umMap.undoStack.length === 1, `BUG-COLLAB-10(A:map): umMap captured remote prevDoc attr! len=${umMap.undoStack.length}`)
            assertInvariant(nextMap.getAttr('k') === 'local', 'BUG-COLLAB-10(A:map): expected LWW winner local')
            umMap.undo()
            // Because 'remote' was concurrent and untracked, ignoreRemoteAttributeChanges:false must NOT roll back 'local' over 'remote'
            assertInvariant(
              nextMap.getAttr('k') === 'local',
              `BUG-COLLAB-10(A:map): umMap failed to record prevDoc concurrent map conflict! k=${JSON.stringify(nextMap.getAttr('k'))}`
            )
          } finally {
            umMap.destroy()
          }
        } finally {
          umNext.destroy()
          renderer.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part B: rejectAllChanges() must NOT poison prevDoc or nextDoc UndoManagers, MUST still mirror
      // rejection back to nextDoc, and umPrev.undo() must never destroy base content.
      const runPartB = () => {
        for (const nextGc of [false, true]) {
          const prevDoc = new Y.Doc({ gc: false })
          prevDoc.clientID = 10
          const nextDoc = new Y.Doc({ gc: nextGc, isSuggestionDoc: true })
          nextDoc.clientID = 20
          prevDoc.get('t').insert(0, 'base')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          const prevText = prevDoc.get('t')
          const nextText = nextDoc.get('t')
          const umPrev = new Y.UndoManager(prevText, { captureTimeout: 0 })
          try {
            // Give umPrev a redoStack entry so we verify rejectAllChanges preserves redoStack
            prevText.insert(4, 'P')
            umPrev.undo()
            assertInvariant(prevText.toString() === 'base' && umPrev.undoStack.length === 0 && umPrev.canRedo(), 'BUG-COLLAB-10(B): prev setup')

            // Make suggestions on nextDoc (delete 'base' and insert 'draft')
            nextText.delete(0, 4)
            nextText.insert(0, 'draft')

            // Attach umNext after suggestion and give it a redoStack entry
            const umNext = new Y.UndoManager(nextText, { captureTimeout: 0 })
            try {
              nextText.insert(5, 'N')
              umNext.undo()
              assertInvariant(umNext.undoStack.length === 0 && umNext.canRedo(), 'BUG-COLLAB-10(B): next setup')

              /** @type {Array<any>} */
              const prevUpdateOrigins = []
              prevDoc.on('update', (_u, origin) => { prevUpdateOrigins.push(origin) })

              renderer.rejectAllChanges()

              assertInvariant(prevText.toString() === 'base', `BUG-COLLAB-10(B,gc=${nextGc}): prevText=${JSON.stringify(prevText.toString())}`)
              assertInvariant(nextText.toString() === 'base', `BUG-COLLAB-10(B,gc=${nextGc}): rejection did not mirror to nextDoc! nextText=${JSON.stringify(nextText.toString())}`)
              assertInvariant(
                renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
                `BUG-COLLAB-10(B,gc=${nextGc}): leftover attributions after rejectAllChanges`
              )
              assertInvariant(
                prevUpdateOrigins.length === 1 && prevUpdateOrigins[0] !== null && prevUpdateOrigins[0] !== renderer,
                `BUG-COLLAB-10(B,gc=${nextGc}): expected single non-null non-renderer origin on prevDoc update`
              )
              assertInvariant(
                umPrev.undoStack.length === 0 && umPrev.canRedo(),
                `BUG-COLLAB-10(B,gc=${nextGc}): rejectAllChanges poisoned umPrev! undo=${umPrev.undoStack.length} canRedo=${umPrev.canRedo()}`
              )
              assertInvariant(
                umNext.undoStack.length === 0 && umNext.canRedo(),
                `BUG-COLLAB-10(B,gc=${nextGc}): rejectAllChanges poisoned umNext! undo=${umNext.undoStack.length} canRedo=${umNext.canRedo()}`
              )

              // Calling umPrev.undo() must be a no-op and NEVER destroy 'base'
              umPrev.undo()
              assertInvariant(prevText.toString() === 'base' && nextText.toString() === 'base', `BUG-COLLAB-10(B,gc=${nextGc}): umPrev.undo() destroyed base!`)
              // Calling umPrev.redo() must still restore 'P' on both docs
              umPrev.redo()
              assertInvariant(prevText.toString() === 'baseP' && nextText.toString() === 'baseP', `BUG-COLLAB-10(B,gc=${nextGc}): umPrev.redo() failed! prev=${prevText.toString()} next=${nextText.toString()}`)
              verifyDocInvariants(prevDoc, { label: `BUG-COLLAB-10(B,gc=${nextGc}:prev)` })
              verifyDocInvariants(nextDoc, { label: `BUG-COLLAB-10(B,gc=${nextGc}:next)` })
            } finally {
              umNext.destroy()
            }
          } finally {
            umPrev.destroy()
            renderer.destroy()
            prevDoc.destroy()
            nextDoc.destroy()
          }
        }
      }

      // Part C: rejectChanges(start, end) must isolate both UndoManagers AND must NOT prematurely
      // mirror intermediate nextDoc state to prevDoc when suggestionMode === false.
      const runPartC = () => {
        // C1: UndoManager isolation on both prevDoc and nextDoc
        for (const nextGc of [false, true]) {
          const prevDoc = new Y.Doc({ gc: false })
          prevDoc.clientID = 11
          const nextDoc = new Y.Doc({ gc: nextGc, isSuggestionDoc: true })
          nextDoc.clientID = 21
          prevDoc.get('t').insert(0, 'base') // (11, 0..3)
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
          const prevText = prevDoc.get('t')
          const nextText = nextDoc.get('t')
          const umPrev = new Y.UndoManager(prevText, { captureTimeout: 0 })
          try {
            prevText.insert(4, 'P') // (11, 4)
            umPrev.undo()
            assertInvariant(prevText.toString() === 'base' && umPrev.undoStack.length === 0 && umPrev.canRedo(), 'BUG-COLLAB-10(C1): prev setup')

            nextText.delete(0, 4) // suggested delete of (11, 0..3)
            nextText.insert(0, 'draft') // (21, 0..4)

            const umNext = new Y.UndoManager(nextText, { captureTimeout: 0 })
            try {
              nextText.insert(5, 'N')
              umNext.undo()
              assertInvariant(umNext.undoStack.length === 0 && umNext.canRedo(), 'BUG-COLLAB-10(C1): next setup')

              renderer.rejectChanges(Y.createID(11, 0), Y.createID(11, 3))
              renderer.rejectChanges(Y.createID(21, 0), Y.createID(21, 4))

              assertInvariant(prevText.toString() === 'base' && nextText.toString() === 'base', `BUG-COLLAB-10(C1,gc=${nextGc}): prev=${prevText.toString()} next=${nextText.toString()}`)
              assertInvariant(
                renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
                `BUG-COLLAB-10(C1,gc=${nextGc}): leftover attributions`
              )
              assertInvariant(
                umPrev.undoStack.length === 0 && umPrev.canRedo(),
                `BUG-COLLAB-10(C1,gc=${nextGc}): rejectChanges poisoned umPrev! undo=${umPrev.undoStack.length} canRedo=${umPrev.canRedo()}`
              )
              assertInvariant(
                umNext.undoStack.length === 0 && umNext.canRedo(),
                `BUG-COLLAB-10(C1,gc=${nextGc}): rejectChanges poisoned umNext! undo=${umNext.undoStack.length} canRedo=${umNext.canRedo()}`
              )
              umPrev.undo()
              assertInvariant(prevText.toString() === 'base' && nextText.toString() === 'base', `BUG-COLLAB-10(C1,gc=${nextGc}): umPrev.undo() destroyed base!`)
              umPrev.redo()
              assertInvariant(prevText.toString() === 'baseP' && nextText.toString() === 'baseP', `BUG-COLLAB-10(C1,gc=${nextGc}): umPrev.redo() failed!`)
            } finally {
              umNext.destroy()
            }
          } finally {
            umPrev.destroy()
            renderer.destroy()
            prevDoc.destroy()
            nextDoc.destroy()
          }
        }

        // C2: rejectChanges when suggestionMode === false must NOT prematurely mirror intermediate
        // nextDoc state (which transiently duplicates deleted nodes on prevDoc before the delete arrives).
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 12
        const nextDoc = new Y.Doc({ gc: false, isSuggestionDoc: true })
        nextDoc.clientID = 22
        const p = new Y.Node('paragraph')
        p.insert(0, 'hello')
        prevDoc.get('pm').insert(0, [p])
        const pId = /** @type {Y.Item} */ (prevDoc.get('pm')._start).id
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        const umPrev = new Y.UndoManager(prevDoc.get('pm'), { captureTimeout: 0 })
        try {
          // Make a suggested deletion while suggestionMode === true
          nextDoc.get('pm').delete(0, 1)
          // Switch back to direct-edit mode (suggestionOrigins === null)
          renderer.suggestionMode = false

          let prevTxCount = 0
          let maxParagraphsSeen = 0
          prevDoc.on('afterTransaction', () => {
            prevTxCount++
            const len = prevDoc.get('pm').length
            if (len > maxParagraphsSeen) maxParagraphsSeen = len
          })

          renderer.rejectChanges(pId, pId)

          assertInvariant(
            prevTxCount === 1,
            `BUG-COLLAB-10(C2): rejectChanges with suggestionMode=false triggered ${prevTxCount} prevDoc transactions (expected 1 atomic tx)!`
          )
          assertInvariant(
            maxParagraphsSeen === 1,
            `BUG-COLLAB-10(C2): prevDoc transiently observed ${maxParagraphsSeen} duplicate paragraphs during rejectChanges!`
          )
          assertInvariant(umPrev.undoStack.length === 0, `BUG-COLLAB-10(C2): umPrev captured rejectChanges! len=${umPrev.undoStack.length}`)
          assertInvariant(
            prevDoc.get('pm').toDeltaDeep().equals(nextDoc.get('pm').toDeltaDeep()),
            'BUG-COLLAB-10(C2): prevDoc and nextDoc diverged'
          )
          assertInvariant(
            renderer.inserts.isEmpty() && renderer.deletes.isEmpty() && renderer.attributed.isEmpty(),
            'BUG-COLLAB-10(C2): leftover attributions'
          )
        } finally {
          umPrev.destroy()
          renderer.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part D: acceptAllChanges() and acceptChanges() must isolate both UndoManagers, preserve
      // maintained ynode.delta cache, and still fire prevDoc 'update' with non-null origin.
      const runPartD = () => {
        for (const mode of ['acceptAll', 'acceptRange']) {
          const prevDoc = new Y.Doc({ gc: false })
          prevDoc.clientID = 13
          const nextDoc = new Y.Doc({ gc: false, isSuggestionDoc: true })
          nextDoc.clientID = 23
          prevDoc.get('t').insert(0, 'base')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const renderer = Y.createDiffRenderer(prevDoc, nextDoc, { attributions: Y.createContentMap() })
          const prevText = prevDoc.get('t')
          const nextText = nextDoc.get('t')
          nextText.useRenderer(renderer)
          assertInvariant(nextText.delta != null, 'BUG-COLLAB-10(D): materialize delta cache')
          const umPrev = new Y.UndoManager(prevText, { captureTimeout: 0 })
          try {
            prevText.insert(4, 'P')
            umPrev.undo()
            assertInvariant(prevText.toString() === 'base' && umPrev.undoStack.length === 0 && umPrev.canRedo(), 'BUG-COLLAB-10(D): prev setup')

            nextText.insert(4, '!') // (23, 0)
            const umNext = new Y.UndoManager(nextText, { captureTimeout: 0 })
            try {
              nextText.insert(5, 'N')
              umNext.undo()
              assertInvariant(umNext.undoStack.length === 0 && umNext.canRedo(), 'BUG-COLLAB-10(D): next setup')

              /** @type {Array<any>} */
              const prevUpdateOrigins = []
              prevDoc.on('update', (_u, origin) => { prevUpdateOrigins.push(origin) })

              if (mode === 'acceptAll') {
                renderer.acceptAllChanges()
              } else {
                renderer.acceptChanges(Y.createID(23, 0), Y.createID(23, 0))
              }

              assertInvariant(prevText.toString() === 'base!' && nextText.toString() === 'base!', `BUG-COLLAB-10(D,${mode}): text mismatch`)
              assertInvariant(nextText.delta.equals(nextText.toDelta({ deep: true })), `BUG-COLLAB-10(D,${mode}): delta cache drifted`)
              assertInvariant(
                prevUpdateOrigins.length === 1 && prevUpdateOrigins[0] !== null && prevUpdateOrigins[0] !== renderer,
                `BUG-COLLAB-10(D,${mode}): prevDoc update must emit non-null non-renderer origin`
              )
              assertInvariant(
                umPrev.undoStack.length === 0 && umPrev.canRedo(),
                `BUG-COLLAB-10(D,${mode}): accept poisoned umPrev! undo=${umPrev.undoStack.length} canRedo=${umPrev.canRedo()}`
              )
              assertInvariant(
                umNext.undoStack.length === 0 && umNext.canRedo(),
                `BUG-COLLAB-10(D,${mode}): accept poisoned umNext! undo=${umNext.undoStack.length} canRedo=${umNext.canRedo()}`
              )
              umPrev.redo()
              assertInvariant(prevText.toString() === 'baseP!' || prevText.toString() === 'base!P', `BUG-COLLAB-10(D,${mode}): umPrev.redo() failed: ${prevText.toString()}`)
              assertInvariant(prevText.toString() === nextText.toString(), `BUG-COLLAB-10(D,${mode}): docs diverged after umPrev.redo()`)
            } finally {
              umNext.destroy()
            }
          } finally {
            umPrev.destroy()
            renderer.destroy()
            prevDoc.destroy()
            nextDoc.destroy()
          }
        }
      }

      // Part E: Multi-renderer topologies (sibling renderers sharing prevDoc + chained renderers d0 -> d1 -> d2)
      const runPartE = () => {
        // E1: Sibling renderers sharing prevDoc
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 30
        const s1 = new Y.Doc({ gc: false, isSuggestionDoc: true })
        s1.clientID = 31
        const s2 = new Y.Doc({ gc: false, isSuggestionDoc: true })
        s2.clientID = 32
        prevDoc.get('t').insert(0, 'init')
        Y.applyUpdate(s1, Y.encodeStateAsUpdate(prevDoc))
        Y.applyUpdate(s2, Y.encodeStateAsUpdate(prevDoc))
        const r1 = Y.createDiffRenderer(prevDoc, s1)
        const r2 = Y.createDiffRenderer(prevDoc, s2)
        const umPrev = new Y.UndoManager(prevDoc.get('t'), { captureTimeout: 0 })
        const umS2 = new Y.UndoManager(s2.get('t'), { captureTimeout: 0 })
        try {
          s1.get('t').insert(4, '1')
          r1.acceptAllChanges()
          assertInvariant(prevDoc.get('t').toString() === 'init1' && s2.get('t').toString() === 'init1', 'BUG-COLLAB-10(E1:accept): sibling sync failed')
          assertInvariant(umPrev.undoStack.length === 0 && umS2.undoStack.length === 0, 'BUG-COLLAB-10(E1:accept): sibling accept poisoned UndoManagers')

          s1.get('t').insert(5, 'X')
          r1.rejectAllChanges()
          assertInvariant(prevDoc.get('t').toString() === 'init1' && s1.get('t').toString() === 'init1' && s2.get('t').toString() === 'init1', 'BUG-COLLAB-10(E1:reject): sibling reject sync failed')
          assertInvariant(umPrev.undoStack.length === 0 && umS2.undoStack.length === 0, 'BUG-COLLAB-10(E1:reject): sibling reject poisoned UndoManagers')
        } finally {
          umPrev.destroy()
          umS2.destroy()
          r1.destroy()
          r2.destroy()
          prevDoc.destroy()
          s1.destroy()
          s2.destroy()
        }

        // E2: Chained renderers d0 -> d1 -> d2
        const d0 = new Y.Doc({ gc: false })
        d0.clientID = 40
        const d1 = new Y.Doc({ gc: false, isSuggestionDoc: true })
        d1.clientID = 41
        const d2 = new Y.Doc({ gc: false, isSuggestionDoc: true })
        d2.clientID = 42
        d0.get('t').insert(0, 'root')
        Y.applyUpdate(d1, Y.encodeStateAsUpdate(d0))
        Y.applyUpdate(d2, Y.encodeStateAsUpdate(d0))
        const r01 = Y.createDiffRenderer(d0, d1)
        const r12 = Y.createDiffRenderer(d1, d2)
        const umD1 = new Y.UndoManager(d1.get('t'), { captureTimeout: 0 })
        const umD2 = new Y.UndoManager(d2.get('t'), { captureTimeout: 0 })
        try {
          d0.get('t').insert(4, '+')
          assertInvariant(d1.get('t').toString() === 'root+' && d2.get('t').toString() === 'root+', 'BUG-COLLAB-10(E2): chain propagation failed')
          assertInvariant(umD1.undoStack.length === 0 && umD2.undoStack.length === 0, 'BUG-COLLAB-10(E2): chain propagation poisoned UndoManagers')
        } finally {
          umD1.destroy()
          umD2.destroy()
          r01.destroy()
          r12.destroy()
          d0.destroy()
          d1.destroy()
          d2.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-COLLAB-07-OVERLAPPING-UM-REDONE',
    title: 'Overlapping UndoManager treats already-redone redoItem as performedChange=true, emitting empty changedParentTypes and skipping real undo/redo steps (COLLAB-07)',
    targetPr: 'COLLAB-07',
    run: () => {
      // Part A: Overlapping UndoManagers — um2.undo() must skip an already-redone deletion
      // StackItem and immediately undo the previous real StackItem without emitting an empty event.
      const runPartA = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const text = doc.get('t')
        text.insert(0, 'hello')
        const um1 = new Y.UndoManager(doc, { captureTimeout: 0 })
        const um2 = new Y.UndoManager(text, { captureTimeout: 0 })
        try {
          text.insert(5, ' world') // S1
          text.delete(0, 5) // S2 (deletes 'hello')
          assertInvariant(text.toString() === ' world', 'BUG-COLLAB-07(A): setup')
          assertInvariant(um1.undoStack.length === 2 && um2.undoStack.length === 2, 'BUG-COLLAB-07(A): expected 2 items on both stacks')

          // um1 undoes S2 -> sets 'hello'.redone
          const r1 = um1.undo()
          assertInvariant(r1 !== null && text.toString() === 'hello world', 'BUG-COLLAB-07(A): um1.undo failed')

          /** @type {Array<{ changedParentTypes: Map<any, any>, type: string }>} */
          const poppedEvents = []
          um2.on('stack-item-popped', e => {
            poppedEvents.push({ changedParentTypes: e.changedParentTypes, type: e.type })
          })

          // um2.undo() must skip no-op S2 and undo S1 (' world') in one call
          const r2 = um2.undo()
          assertInvariant(
            text.toString() === 'hello',
            `BUG-COLLAB-07(A): um2.undo() stalled on already-redone S2 instead of undoing S1! text=${JSON.stringify(text.toString())}`
          )
          assertInvariant(r2 !== null, 'BUG-COLLAB-07(A): expected non-null StackItem for S1')
          assertInvariant(
            poppedEvents.length === 1 && poppedEvents[0].changedParentTypes.size > 0,
            `BUG-COLLAB-07(A): expected 1 non-empty stack-item-popped event, got count=${poppedEvents.length} size=${poppedEvents[0]?.changedParentTypes.size}`
          )
          assertInvariant(um2.canRedo(), 'BUG-COLLAB-07(A): um2.redoStack was dropped!')
          um2.redo()
          assertInvariant(text.toString() === 'hello world', `BUG-COLLAB-07(A): um2.redo() failed, text=${JSON.stringify(text.toString())}`)
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-07:A' })
        } finally {
          um1.destroy()
          um2.destroy()
          doc.destroy()
        }
      }

      // Part B: When the ONLY StackItem on undoStack has already-redone deletes (whether redone
      // target is live OR subsequently re-deleted), um2.undo() must return null and emit 0 events.
      const runPartB = () => {
        for (const reDeleteRedone of [false, true]) {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const text = doc.get('t')
          text.insert(0, 'hello')
          const um1 = new Y.UndoManager(text, { captureTimeout: 0 })
          const um2 = new Y.UndoManager(text, { captureTimeout: 0 })
          try {
            text.delete(0, 5) // S1
            um1.undo() // restores 'hello' -> 'hello'.redone !== null
            if (reDeleteRedone) {
              um1.redo() // deletes 'hello'' -> 'hello'.redone points to a deleted Item
            }
            let poppedCount = 0
            um2.on('stack-item-popped', () => { poppedCount++ })
            const res = um2.undo()
            assertInvariant(
              res === null,
              `BUG-COLLAB-07(B,reDel=${reDeleteRedone}): um2.undo() returned non-null StackItem on no-op already-redone item!`
            )
            assertInvariant(
              poppedCount === 0,
              `BUG-COLLAB-07(B,reDel=${reDeleteRedone}): um2 emitted ${poppedCount} fake stack-item-popped event(s)!`
            )
            assertInvariant(
              um2.undoStack.length === 0 && um2.redoStack.length === 0,
              `BUG-COLLAB-07(B,reDel=${reDeleteRedone}): stacks should both be empty`
            )
            assertInvariant(
              text.toString() === (reDeleteRedone ? '' : 'hello'),
              `BUG-COLLAB-07(B,reDel=${reDeleteRedone}): unexpected text=${JSON.stringify(text.toString())}`
            )
          } finally {
            um1.destroy()
            um2.destroy()
            doc.destroy()
          }
        }
      }

      // Part C: DiffRenderer.rejectChanges + nextDoc UndoManager — user undo skips already-rejected deletion
      const runPartC = () => {
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 1
        const nextDoc = new Y.Doc({ gc: false, isSuggestionDoc: true })
        nextDoc.clientID = 2
        prevDoc.get('t').insert(0, 'hello!') // (1, 0..5), '!' separates the two suggestions
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        const nextText = nextDoc.get('t')
        const umNext = new Y.UndoManager(nextText, { captureTimeout: 0 })
        try {
          nextText.insert(6, ' world') // S1 (after untouched '!')
          nextText.delete(0, 5) // S2 (deletes 'hello', (1, 0..4))
          renderer.rejectChanges(Y.createID(1, 0), Y.createID(1, 4)) // redoes 'hello' on nextDoc
          assertInvariant(nextText.toString() === 'hello! world', `BUG-COLLAB-07(C): setup rejectChanges got ${JSON.stringify(nextText.toString())}`)

          /** @type {Array<number>} */
          const changedSizes = []
          umNext.on('stack-item-popped', e => { changedSizes.push(e.changedParentTypes.size) })

          const res = umNext.undo()
          assertInvariant(
            nextText.toString() === 'hello!',
            `BUG-COLLAB-07(C): umNext.undo() stalled on already-rejected deletion! text=${JSON.stringify(nextText.toString())}`
          )
          assertInvariant(res !== null && changedSizes.length === 1 && changedSizes[0] > 0, 'BUG-COLLAB-07(C): expected 1 non-empty undo event')
          assertInvariant(umNext.canRedo(), 'BUG-COLLAB-07(C): umNext.canRedo() should be true')
        } finally {
          umNext.destroy()
          renderer.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part D: Symmetric redo() skip + mixed StackItem (already-redone deletes + still-live inserts)
      const runPartD = () => {
        // D1: um.redo() skips already-redone StackItem to redo the earlier real redo item
        const doc1 = new Y.Doc({ gc: false })
        doc1.clientID = 1
        const text1 = doc1.get('t')
        const um = new Y.UndoManager(text1, { captureTimeout: 0 })
        try {
          text1.insert(0, 'X') // (1,0) -> S1
          text1.insert(1, 'Y') // (1,1) -> S2
          um.undo() // deletes 'Y', redoStack = [R(Y)]
          um.undo() // deletes 'X', redoStack = [R(Y), R(X)]
          // External undoContentIds redoes 'X' ((1,0).redone !== null) while 'Y' is still deleted
          const xIds = Y.createIdSet()
          xIds.add(1, 0, 1)
          Y.undoContentIds(doc1, { inserts: Y.createIdSet(), deletes: xIds })
          assertInvariant(text1.toString() === 'X', `BUG-COLLAB-07(D1): setup expected 'X', got ${JSON.stringify(text1.toString())}`)

          /** @type {Array<number>} */
          const poppedSizes = []
          um.on('stack-item-popped', e => { poppedSizes.push(e.changedParentTypes.size) })
          const res = um.redo()
          assertInvariant(
            text1.toString() === 'XY',
            `BUG-COLLAB-07(D1): um.redo() stalled on already-redone R(X) instead of redoing R(Y)! text=${JSON.stringify(text1.toString())}`
          )
          assertInvariant(res !== null && poppedSizes.length === 1 && poppedSizes[0] > 0, 'BUG-COLLAB-07(D1): expected 1 non-empty redo event')
          assertInvariant(um.canUndo(), 'BUG-COLLAB-07(D1): um.undoStack should capture R(Y) inverse')
        } finally {
          um.destroy()
          doc1.destroy()
        }

        // D2: Mixed StackItem — deletes already redone externally, but inserts still live -> must NOT skip!
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 1
        const text2 = doc2.get('t')
        text2.insert(0, 'hello') // (1,0..4)
        const um2 = new Y.UndoManager(text2, { captureTimeout: 0 })
        try {
          text2.insert(5, '!') // S1
          doc2.transact(() => {
            text2.delete(0, 5) // deletes 'hello'
            text2.insert(0, 'XYZ') // inserts 'XYZ'
          }) // S2 (both deletes 'hello' AND inserts 'XYZ')
          // External undoContentIds redoes 'hello' only, leaving 'XYZ' live
          const helloIds = Y.createIdSet()
          helloIds.add(1, 0, 5)
          Y.undoContentIds(doc2, { inserts: Y.createIdSet(), deletes: helloIds })
          assertInvariant(text2.toString() === 'helloXYZ!' || text2.toString() === 'XYZhello!', 'BUG-COLLAB-07(D2): setup')

          const r = um2.undo()
          assertInvariant(r !== null && text2.toString() === 'hello!', `BUG-COLLAB-07(D2): mixed S2 should delete XYZ and keep S1 '!'. text=${JSON.stringify(text2.toString())}`)
          assertInvariant(um2.undoStack.length === 1 && um2.canRedo(), 'BUG-COLLAB-07(D2): S1 must remain on undoStack and S2 inverse on redoStack')
        } finally {
          um2.destroy()
          doc2.destroy()
        }
      }

      // Part E: No false negatives on (E1) recursive parent redo where child returns null,
      // (E2) partially redone multi-char Item, and (E3) exception thrown during redoItem after an
      // earlier item was already redone in the same StackItem.
      const runPartE = () => {
        // E1: client 2 creates <p>; client 1 creates k='v1'; um tracks S1 (insert 'keep')
        // and S2 (deletes k='v1' and <p>); then untracked remote writes k='remote' inside deleted <p>.
        // During um.undo(): itemsToRedo visits k='v1' (client 1) FIRST -> recursively redoes <p> -> <p>'
        // (advancing store clock!), then sees remote k='remote' and returns null! Next itemsToRedo visits
        // <p> (client 2) -> sees <p>.redone !== null and returns <p>'! Every top-level redoItem either
        // returned null or hit item.redone !== null, yet <p>' WAS integrated!
        const d2 = new Y.Doc({ gc: false })
        d2.clientID = 2
        const d1 = new Y.Doc({ gc: false })
        d1.clientID = 1
        try {
          d2.get('root').push([new Y.Node('p')]) // (2, 0)
          Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2))
          const p1 = /** @type {Y.Node} */ (d1.get('root').get(0))
          p1.setAttr('k', 'v1') // (1, 0)
          Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))

          const um2 = new Y.UndoManager(d2.get('root'), { captureTimeout: 0, ignoreRemoteAttributeChanges: false })
          try {
            d2.get('root').push([new Y.Node('keep')]) // S1
            d2.transact(() => {
              const pNode = /** @type {Y.Node} */ (d2.get('root').get(0))
              pNode.deleteAttr('k') // deletes (1, 0)
              d2.get('root').delete(0, 1) // deletes (2, 0)
            }) // S2: deletes = {(1, 0), (2, 0)}

            // Remote client 1 concurrently overwrites k='remote' inside <p> and syncs to d2
            p1.setAttr('k', 'remote') // (1, 1)
            Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1), 'remote')

            assertInvariant(d2.get('root').length === 1, 'BUG-COLLAB-07(E1): setup expected only <keep>')
            const popped = um2.undo()
            assertInvariant(
              popped !== null && d2.get('root').length === 2,
              `BUG-COLLAB-07(E1): recursive parent redo must set performedChange=true (do not skip into S1)! rootLen=${d2.get('root').length}`
            )
            assertInvariant(
              /** @type {Y.Node} */ (d2.get('root').get(0)).name === 'p' &&
              /** @type {Y.Node} */ (d2.get('root').get(1)).name === 'keep',
              'BUG-COLLAB-07(E1): S1 <keep> must still be live alongside restored <p>'
            )
            assertInvariant(um2.undoStack.length === 1 && um2.canRedo(), 'BUG-COLLAB-07(E1): S1 must stay on undoStack and S2 inverse on redoStack')
          } finally {
            um2.destroy()
          }
        } finally {
          d2.destroy()
          d1.destroy()
        }

        // E2: Partially redone multi-char Item — 'he' already redone externally, 'llo' not redone
        const d3 = new Y.Doc({ gc: false })
        d3.clientID = 1
        const t3 = d3.get('t')
        t3.insert(0, 'hello') // (1, 0..4)
        const um3 = new Y.UndoManager(t3, { captureTimeout: 0 })
        try {
          t3.insert(5, '!') // S1
          t3.delete(0, 5) // S2: deletes 'hello' (1, 0..4)
          const heIds = Y.createIdSet()
          heIds.add(1, 0, 2)
          Y.undoContentIds(d3, { inserts: Y.createIdSet(), deletes: heIds }) // redoes 'he' only
          assertInvariant(t3.toString() === 'he!', `BUG-COLLAB-07(E2): setup expected 'he!', got ${JSON.stringify(t3.toString())}`)

          const popped = um3.undo()
          assertInvariant(
            popped !== null && t3.toString() === 'hello!',
            `BUG-COLLAB-07(E2): expected 'hello!' without skipping into S1, got ${JSON.stringify(t3.toString())}`
          )
          assertInvariant(um3.undoStack.length === 1 && um3.canRedo(), 'BUG-COLLAB-07(E2): S1 must remain on undoStack')
        } finally {
          um3.destroy()
          d3.destroy()
        }

        // E3: deleteFilter throws inside redoItem AFTER an earlier item in the same StackItem was
        // already redone -> finally must detect clock advance and record the partial undo on redoStack!
        const d4 = new Y.Doc({ gc: false })
        d4.clientID = 1
        const m4 = d4.get('m')
        const t4 = d4.get('t')
        t4.insert(0, 'ok') // (1, 0..1)
        m4.setAttr('k', 'v1') // (1, 2)
        let shouldThrow = false
        const um4 = new Y.UndoManager([t4, m4], {
          captureTimeout: 0,
          deleteFilter: () => {
            if (shouldThrow) throw new Error('boom-e3')
            return true
          }
        })
        try {
          d4.transact(() => {
            t4.delete(0, 2) // deletes (1, 0..1) — redone FIRST in itemsToRedo
            m4.setAttr('k', 'v2') // deletes (1, 2) — redoing (1, 2) overwrites live 'v2' -> calls deleteFilter!
          })
          shouldThrow = true
          let caught = false
          try {
            um4.undo()
          } catch (err) {
            caught = err instanceof Error && err.message === 'boom-e3'
          }
          shouldThrow = false
          assertInvariant(caught, 'BUG-COLLAB-07(E3): expected deleteFilter error to propagate')
          assertInvariant(t4.toString() === 'ok', `BUG-COLLAB-07(E3): earlier redoItem should have restored 'ok', got ${JSON.stringify(t4.toString())}`)
          assertInvariant(um4.canRedo(), 'BUG-COLLAB-07(E3): partial undo must still be pushed to redoStack when deleteFilter throws mid-redoItem!')
          um4.redo()
          assertInvariant(t4.toString() === '', `BUG-COLLAB-07(E3): um4.redo() must reverse partial undo! got ${JSON.stringify(t4.toString())}`)
        } finally {
          um4.destroy()
          d4.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-COLLAB-12-NESTED-SCOPE-REDONE',
    title: 'Nested-scope UndoManager(child) loses tracking and drops redoStack after child or ancestor delete+restore (child -> child\') (COLLAB-12)',
    targetPr: 'COLLAB-12',
    run: () => {
      // Part A: Deletion captured on `child` before `child -> child'` restore — `umChild.undo()`
      // mutates `child'` and must NOT silently drop `redoStack`.
      const runPartA = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const root = doc.get('root')
        const child = new Y.Node('p')
        root.push([child])
        child.insert(0, 'hello')

        const umRoot = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        const umChild = new Y.UndoManager(child, { captureTimeout: 0 })
        try {
          child.delete(0, 5) // S1: deletes 'hello' under child
          assertInvariant(umChild.undoStack.length === 1, 'BUG-COLLAB-12(A): setup S1')

          // Delete and restore child via outer root UndoManager -> child -> child'
          doc.transact(() => { root.delete(0, 1) }, 'root')
          umRoot.undo()
          const childPrime = /** @type {Y.Node} */ (root.get(0))
          assertInvariant(childPrime !== child && childPrime.toString() === '<p />', `BUG-COLLAB-12(A): setup restore, got ${JSON.stringify(childPrime.toString())}`)

          // umChild.undo() restores 'hello' into child'
          const popped = umChild.undo()
          assertInvariant(popped !== null && childPrime.toString() === '<p>hello</p>', `BUG-COLLAB-12(A): undo failed, childPrime=${JSON.stringify(childPrime.toString())}`)
          assertInvariant(
            umChild.canRedo() && umChild.redoStack.length === 1,
            `BUG-COLLAB-12(A): umChild silently dropped redoStack after mutating restored child'! redoLen=${umChild.redoStack.length}`
          )
          // umChild.redo() must delete restored 'hello' from child'
          const redone = umChild.redo()
          assertInvariant(redone !== null && childPrime.toString() === '<p />', `BUG-COLLAB-12(A): redo failed, childPrime=${JSON.stringify(childPrime.toString())}`)
          assertInvariant(umChild.canUndo(), 'BUG-COLLAB-12(A): redo inverse missing from undoStack')
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-12:A' })
        } finally {
          umChild.destroy()
          umRoot.destroy()
          doc.destroy()
        }
      }

      // Part B: Ancestor delete+restore (`section -> section'`, `child -> child'`, `sibling -> sibling'`) —
      // pre-restore insert undo, post-restore capture on `child'`, and isolation from `sibling'`.
      const runPartB = () => {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const root = doc.get('root')
        const section = new Y.Node('section')
        root.push([section])
        const child = new Y.Node('p')
        const sibling = new Y.Node('p')
        section.push([child, sibling])
        child.insert(0, 'hello')
        sibling.insert(0, 'sib')

        const umRoot = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        const umChild = new Y.UndoManager(child, { captureTimeout: 0 })
        try {
          child.insert(5, '!') // S1: inserts '!' under child
          assertInvariant(umChild.undoStack.length === 1, 'BUG-COLLAB-12(B): setup S1')

          // Delete and restore ancestor section -> section', child -> child', sibling -> sibling'
          doc.transact(() => { root.delete(0, 1) }, 'root')
          umRoot.undo()
          const sectionPrime = /** @type {Y.Node} */ (root.get(0))
          const childPrime = /** @type {Y.Node} */ (sectionPrime.get(0))
          const siblingPrime = /** @type {Y.Node} */ (sectionPrime.get(1))
          assertInvariant(childPrime !== child && childPrime.toString() === '<p>hello!</p>', 'BUG-COLLAB-12(B): setup restore')

          // Undo pre-restore insert S1 ('!' -> '!'' inside child')
          const popped = umChild.undo()
          assertInvariant(
            popped !== null && childPrime.toString() === '<p>hello</p>',
            `BUG-COLLAB-12(B): umChild.undo() failed to delete redone insert in child'! text=${JSON.stringify(childPrime.toString())}`
          )
          assertInvariant(umChild.canRedo(), 'BUG-COLLAB-12(B): redoStack dropped after S1 undo')
          umChild.redo()
          assertInvariant(childPrime.toString() === '<p>hello!</p>', `BUG-COLLAB-12(B): S1 redo failed, text=${JSON.stringify(childPrime.toString())}`)

          // New edits on restored child' must be captured
          childPrime.insert(6, '?')
          assertInvariant(umChild.undoStack.length === 2, `BUG-COLLAB-12(B): umChild failed to capture new edit on child'! undoLen=${umChild.undoStack.length}`)

          // Edits on sibling' must NOT leak into umChild
          siblingPrime.insert(3, 'X')
          assertInvariant(umChild.undoStack.length === 2, `BUG-COLLAB-12(B): sibling edit leaked into umChild! undoLen=${umChild.undoStack.length}`)

          umChild.undo()
          assertInvariant(childPrime.toString() === '<p>hello!</p>' && siblingPrime.toString() === '<p>sibX</p>', 'BUG-COLLAB-12(B): undo of childPrime edit affected wrong node')
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-12:B' })
        } finally {
          umChild.destroy()
          umRoot.destroy()
          doc.destroy()
        }
      }

      // Part C: Multi-hop `child -> child' -> child''` with (C1) intermediate `child'` GC'd to
      // ContentDeleted (preserving `.redone`) plus `keep = true` / `clear()` lifecycle under `gc: true`,
      // and (C2) pre-restore edit undone across 2 restore hops.
      const runPartC = () => {
        // C1: Intermediate ContentDeleted hop + gc:true keep protection & clear() release
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 1
        const root = doc.get('root')
        const child = new Y.Node('p')
        root.push([child])

        const umRoot = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        const umChild = new Y.UndoManager(child, { captureTimeout: 0 })
        try {
          // Hop 1: child -> child'
          doc.transact(() => { root.delete(0, 1) }, 'root')
          umRoot.undo()
          const child1 = /** @type {Y.Node} */ (root.get(0))
          const child1Item = /** @type {Y.Item} */ (child1._item)
          const child1Id = child1Item.id

          // Hop 2: child' -> child''
          doc.transact(() => { root.delete(0, 1) }, 'root')
          umRoot.undo()
          const child2 = /** @type {Y.Node} */ (root.get(0))
          assertInvariant(child2 !== child1 && child2 !== child, 'BUG-COLLAB-12(C1): setup hop2')

          // Downgrade intermediate child'._item to ContentDeleted while preserving its `.redone` pointer
          umRoot.clear()
          const gcIds = Y.createIdSet()
          gcIds.add(child1Id.client, child1Id.clock, 1)
          Y.gcIdSet(doc, gcIds)
          const midStruct = doc.store.get(child1Id)
          assertInvariant(
            midStruct instanceof Y.Item && midStruct.content instanceof Y.ContentDeleted && midStruct.redone !== null,
            'BUG-COLLAB-12(C1): expected intermediate ContentDeleted item preserving redone'
          )

          // Edit and delete inside child'' under gc:true — must traverse ContentDeleted hop
          child2.insert(0, 'abc1') // S1
          child2.insert(4, '2') // S2
          child2.delete(0, 5) // S3: deletes 'abc12' -> must be kept (keep=true) against gc:true!
          assertInvariant(child2.toString() === '<p />' && umChild.undoStack.length === 3, `BUG-COLLAB-12(C1): expected 3 stack items, got ${umChild.undoStack.length}`)

          // Undo S3, S2, S1 cleanly across ContentDeleted hop
          umChild.undo()
          assertInvariant(child2.toString() === '<p>abc12</p>', `BUG-COLLAB-12(C1): undo S3 failed, got ${JSON.stringify(child2.toString())}`)
          umChild.undo()
          assertInvariant(child2.toString() === '<p>abc1</p>', `BUG-COLLAB-12(C1): undo S2 failed, got ${JSON.stringify(child2.toString())}`)
          umChild.undo()
          assertInvariant(child2.toString() === '<p />', `BUG-COLLAB-12(C1): undo S1 failed, got ${JSON.stringify(child2.toString())}`)

          // Redo S1, S2, S3
          umChild.redo()
          assertInvariant(child2.toString() === '<p>abc1</p>', `BUG-COLLAB-12(C1): redo S1 failed, got ${JSON.stringify(child2.toString())}`)
          umChild.redo()
          assertInvariant(child2.toString() === '<p>abc12</p>', `BUG-COLLAB-12(C1): redo S2 failed, got ${JSON.stringify(child2.toString())}`)
          umChild.redo()
          assertInvariant(child2.toString() === '<p />', `BUG-COLLAB-12(C1): redo S3 failed, got ${JSON.stringify(child2.toString())}`)

          // Clear must release keep=true on all deleted items inside child''
          umChild.clear()
          let leakedKeep = 0
          let cur = child2._start
          while (cur !== null) {
            if (cur.deleted && cur.keep) leakedKeep++
            cur = cur.right
          }
          assertInvariant(leakedKeep === 0, `BUG-COLLAB-12(C1): umChild.clear() leaked keep=true on ${leakedKeep} deleted item(s) in child''!`)
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-COLLAB-12:C1' })
        } finally {
          umChild.destroy()
          umRoot.destroy()
          doc.destroy()
        }

        // C2: Pre-restore edit on `child` (hop 0) + mid-hop edit on `child'` (hop 1) both undoable on `child''` (hop 2)
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 1
        const root2 = doc2.get('root')
        const c0 = new Y.Node('p')
        root2.push([c0])
        c0.insert(0, 'abc')
        const umRoot2 = new Y.UndoManager(root2, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        const umC = new Y.UndoManager(c0, { captureTimeout: 0 })
        try {
          c0.insert(3, '1') // S1 on c0
          doc2.transact(() => { root2.delete(0, 1) }, 'root')
          umRoot2.undo()
          const c1 = /** @type {Y.Node} */ (root2.get(0))
          c1.insert(4, '2') // S2 on c1
          doc2.transact(() => { root2.delete(0, 1) }, 'root')
          umRoot2.undo()
          const c2 = /** @type {Y.Node} */ (root2.get(0))
          assertInvariant(c2.toString() === '<p>abc12</p>' && umC.undoStack.length === 2, 'BUG-COLLAB-12(C2): setup')

          umC.undo()
          assertInvariant(c2.toString() === '<p>abc1</p>', `BUG-COLLAB-12(C2): undo S2 failed, got ${JSON.stringify(c2.toString())}`)
          umC.undo()
          assertInvariant(c2.toString() === '<p>abc</p>', `BUG-COLLAB-12(C2): undo S1 failed, got ${JSON.stringify(c2.toString())}`)
          umC.redo()
          umC.redo()
          assertInvariant(c2.toString() === '<p>abc12</p>', `BUG-COLLAB-12(C2): redo S1+S2 failed, got ${JSON.stringify(c2.toString())}`)
          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-COLLAB-12:C2' })
        } finally {
          umC.destroy()
          umRoot2.destroy()
          doc2.destroy()
        }

        // C3 (DiffReviewer P1): Same-captureTimeout map attribute deletions across
        // `child -> child'[ContentDeleted] -> child''` must deduplicate via `resolveParentRedone`
        // to the newer `child''` value regardless of `IdSet` client iteration order.
        for (const reverseOrder of [false, true]) {
          const doc3 = new Y.Doc({ gc: true })
          const clientOld = reverseOrder ? 10 : 1
          const clientNew = reverseOrder ? 1 : 10
          doc3.clientID = clientOld
          const root3 = doc3.get('root')
          const b0 = new Y.Node('box')
          root3.push([b0])
          b0.setAttr('k', 'old') // clientOld on b0
          // Seed an unrelated attr under clientNew so when reverseOrder=true, clientNew appears
          // BEFORE clientOld in `undoStack[0].deletes.clients` Map order!
          doc3.clientID = clientNew
          b0.setAttr('other', 'x')

          const umRoot3 = new Y.UndoManager(root3, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
          const umBox = new Y.UndoManager(b0, { captureTimeout: 500, ignoreRemoteAttributeChanges: true })
          try {
            if (reverseOrder) {
              b0.deleteAttr('other') // inserts clientNew first into umBox.undoStack[0].deletes
              b0.deleteAttr('k') // inserts clientOld second into umBox.undoStack[0].deletes
            } else {
              b0.deleteAttr('k')
              b0.deleteAttr('other')
            }
            assertInvariant(umBox.undoStack.length === 1, 'BUG-COLLAB-12(C3): setup S0')

            // Hop 1: b0 -> b1, Hop 2: b1 -> b2, then GC b1._item -> ContentDeleted preserving redone
            doc3.clientID = clientOld
            doc3.transact(() => { root3.delete(0, 1) }, 'root')
            umRoot3.undo()
            const b1 = /** @type {Y.Node} */ (root3.get(0))
            const b1Id = /** @type {Y.Item} */ (b1._item).id
            doc3.transact(() => { root3.delete(0, 1) }, 'root')
            umRoot3.undo()
            const b2 = /** @type {Y.Node} */ (root3.get(0))
            umRoot3.clear()
            const b1Gc = Y.createIdSet()
            b1Gc.add(b1Id.client, b1Id.clock, 1)
            Y.gcIdSet(doc3, b1Gc)
            const b1Struct = doc3.store.get(b1Id)
            assertInvariant(
              b1Struct instanceof Y.Item && b1Struct.content instanceof Y.ContentDeleted && b1Struct.redone !== null,
              'BUG-COLLAB-12(C3): expected b1 ContentDeleted preserving redone'
            )

            // Seed untracked 'new' on b2 under clientNew, then delete it within the same captureTimeout
            doc3.clientID = clientNew
            doc3.transact(() => { b2.setAttr('k', 'new') }, 'seed')
            b2.deleteAttr('k') // merges delete of 'new' (clientNew) into umBox.undoStack[0]!
            assertInvariant(
              umBox.undoStack.length === 1 && b2.getAttr('k') === undefined,
              `BUG-COLLAB-12(C3,rev=${reverseOrder}): expected merged StackItem, len=${umBox.undoStack.length}`
            )

            const clockBefore = doc3.store.getClock(doc3.clientID)
            umBox.undo()
            assertInvariant(
              b2.getAttr('k') === 'new',
              `BUG-COLLAB-12(C3,rev=${reverseOrder}): resolveParentRedone stopped at ContentDeleted hop and clobbered 'new' with ${JSON.stringify(b2.getAttr('k'))}!`
            )
            // Must redo only 2 attrs ('other' + 'new'), NEVER a duplicate ghost 'old'
            assertInvariant(
              doc3.store.getClock(doc3.clientID) - clockBefore === 2,
              `BUG-COLLAB-12(C3,rev=${reverseOrder}): expected 2 redone structs ('other' + 'new'), got ${doc3.store.getClock(doc3.clientID) - clockBefore}`
            )
            verifyDocInvariants(doc3, { expectNoPending: true, label: `BUG-COLLAB-12:C3:rev=${reverseOrder}` })
          } finally {
            umBox.destroy()
            umRoot3.destroy()
            doc3.destroy()
          }
        }
      }

      // Part D: `recordConcurrentMapConflicts` must still track conflicts on restored `child'`
      // when `umChild` has `ignoreRemoteAttributeChanges: false`.
      const runPartD = () => {
        const d1 = new Y.Doc({ gc: false })
        d1.clientID = 1
        const d2 = new Y.Doc({ gc: false })
        d2.clientID = 2
        const child = new Y.Node('box')
        d2.get('root').push([child])
        Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2))

        const umRoot = new Y.UndoManager(d2.get('root'), { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        const umChild = new Y.UndoManager(child, { captureTimeout: 0, ignoreRemoteAttributeChanges: false })
        try {
          // Delete + restore child -> child' on d2 and sync to d1
          d2.transact(() => { d2.get('root').delete(0, 1) }, 'root')
          umRoot.undo()
          Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2), 'sync')

          const child2 = /** @type {Y.Node} */ (d2.get('root').get(0))
          const child1 = /** @type {Y.Node} */ (d1.get('root').get(0))
          assertInvariant(child2 !== child && child2.getAttr('k') === undefined, 'BUG-COLLAB-12(D): setup restore')

          // Local d2 builds a deleted local origin chain on child': v1 -> delete -> v2
          // (S3 has inserts: {v2}, deletes: empty; v2.origin = deleted v1)
          child2.setAttr('k', 'v1')
          child2.deleteAttr('k')
          child2.setAttr('k', 'v2')
          assertInvariant(umChild.undoStack.length === 3, `BUG-COLLAB-12(D): expected 3 stack items on child', got ${umChild.undoStack.length}`)

          // Remote d1 (lower clientID=1) concurrently writes 'remote' on child' -> loses LWW to v2 (clientID=2)
          // sitting left of deleted origin v1
          child1.setAttr('k', 'remote')
          Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1), 'remote')
          assertInvariant(child2.getAttr('k') === 'v2', 'BUG-COLLAB-12(D): expected LWW winner v2')

          // Because 'remote' conflicted under deleted origin v1 on child', recordConcurrentMapConflicts
          // must have recorded v2 in umChild._conflictedMapHeads so bare deletion of v2 is blocked!
          umChild.undo()
          assertInvariant(
            child2.getAttr('k') === 'v2',
            `BUG-COLLAB-12(D): umChild missed concurrent map conflict on restored child'! k=${JSON.stringify(child2.getAttr('k'))}`
          )
        } finally {
          umChild.destroy()
          umRoot.destroy()
          d1.destroy()
          d2.destroy()
        }
      }

      // Part E: Defensive check — foreign Doc in `um.scope` must not throw on `_item === undefined`.
      const runPartE = () => {
        const doc = new Y.Doc({ gc: false })
        const otherDoc = new Y.Doc({ gc: false })
        const text = doc.get('t')
        const um = new Y.UndoManager(text, { captureTimeout: 0 })
        try {
          um.scope.unshift(otherDoc) // foreign Doc ahead of `text` in scope
          text.insert(0, 'ok')
          assertInvariant(um.undoStack.length === 1, 'BUG-COLLAB-12(E): capture failed with foreign Doc in scope')
          um.undo()
          assertInvariant(text.toString() === '' && um.canRedo(), 'BUG-COLLAB-12(E): undo failed with foreign Doc in scope')
          um.redo()
          assertInvariant(text.toString() === 'ok', 'BUG-COLLAB-12(E): redo failed with foreign Doc in scope')
        } finally {
          um.destroy()
          doc.destroy()
          otherDoc.destroy()
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
    }
  },
  {
    id: 'BUG-COLLAB-02-COLLAB-FORMAT-UNDO',
    title: 'Collaborative rich-text undo deletes shared closing ContentFormat markers, leaking or stripping formatting to EOF (COLLAB-02)',
    targetPr: 'COLLAB-02',
    run: () => {
      /**
       * Helper to inspect the effective format of a tail substring in a YNode delta.
       *
       * @param {Y.Node} ytext
       * @return {Array<{ insert: any, format?: Record<string, any> }>}
       */
      const getTextOps = ytext => {
        const json = /** @type {any} */ (ytext.toDelta().toJSON())
        return Array.isArray(json.children) ? json.children : []
      }

      // Part A: Bold undo leak to EOF (plain insert variant, subrange unbold variant, redo round-trip,
      // and concurrent offline undo commutativity in both clientID orders).
      const runPartA = () => {
        // A1: Peer A formats 0..5 bold; Peer B inserts plain 'XX' at 2 -> umA.undo() must NOT leak bold onto ', rest of doc.'
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        const tA = dA.get('t')
        const tB = dB.get('t')
        tA.insert(0, 'Hello, rest of doc.')
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(tA, { captureTimeout: 0 })
        try {
          tA.format(0, 5, { bold: true })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          tB.insert(2, 'XX')
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const beforeUndo = tA.toDelta()

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const opsA = getTextOps(tA)
          const lastOp = opsA[opsA.length - 1]
          assertInvariant(
            lastOp != null && lastOp.insert === ', rest of doc.' && lastOp.format === undefined,
            `BUG-COLLAB-02(A1): umA.undo() leaked bold onto untouched tail! ops=${JSON.stringify(opsA)}`
          )
          assertInvariant(tA.toDelta().equals(tB.toDelta()), 'BUG-COLLAB-02(A1): peers diverged')
          assertInvariant(umA.canRedo(), 'BUG-COLLAB-02(A1): expected redoStack to remain available')

          // Redo round-trip must restore exact pre-undo state, and 2nd undo must repeat cleanly
          umA.redo()
          assertInvariant(tA.toDelta().equals(beforeUndo), `BUG-COLLAB-02(A1:redo): round-trip failed! got=${JSON.stringify(getTextOps(tA))}`)
          umA.undo()
          const opsA2 = getTextOps(tA)
          assertInvariant(
            opsA2[opsA2.length - 1].insert === ', rest of doc.' && opsA2[opsA2.length - 1].format === undefined,
            `BUG-COLLAB-02(A1:undo2): 2nd undo leaked bold! ops=${JSON.stringify(opsA2)}`
          )
          verifyDocInvariants(dA, { expectNoPending: true, label: 'BUG-COLLAB-02:A1' })
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }

        // A2: Peer B unbolds subrange 1..3 inside Peer A's bold 0..5 -> umA.undo() must NOT leak bold onto ', rest of doc.'
        const dA2 = new Y.Doc({ gc: false })
        dA2.clientID = 1
        const dB2 = new Y.Doc({ gc: false })
        dB2.clientID = 2
        dA2.get('t').insert(0, 'Hello, rest of doc.')
        Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
        const umA2 = new Y.UndoManager(dA2.get('t'), { captureTimeout: 0 })
        try {
          dA2.get('t').format(0, 5, { bold: true })
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          dB2.get('t').format(1, 2, { bold: null })
          Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')
          umA2.undo()
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          const ops = getTextOps(dA2.get('t'))
          assertInvariant(
            ops[ops.length - 1].insert === ', rest of doc.' && ops[ops.length - 1].format === undefined,
            `BUG-COLLAB-02(A2): subrange unbold + undo leaked bold to EOF! ops=${JSON.stringify(ops)}`
          )
          assertInvariant(dA2.get('t').toDelta().equals(dB2.get('t').toDelta()), 'BUG-COLLAB-02(A2): peers diverged')
        } finally {
          umA2.destroy()
          dA2.destroy()
          dB2.destroy()
        }

        // A3: Concurrent offline undo of Peer A and Peer B (both clientID orders) must converge to plain base text
        for (const [idA, idB] of [[1, 2], [2, 1]]) {
          const pA = new Y.Doc({ gc: false })
          pA.clientID = idA
          const pB = new Y.Doc({ gc: false })
          pB.clientID = idB
          pA.get('t').insert(0, 'Hello, rest of doc.')
          Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
          const uA = new Y.UndoManager(pA.get('t'), { captureTimeout: 0 })
          const uB = new Y.UndoManager(pB.get('t'), { captureTimeout: 0 })
          try {
            pA.get('t').format(0, 5, { bold: true })
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            pB.get('t').insert(2, 'XX')
            Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')

            // Concurrent offline undos
            uA.undo()
            uB.undo()
            Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            const expectedPlain = delta.create().insert('Hello, rest of doc.').done()
            assertInvariant(
              pA.get('t').toDelta().equals(expectedPlain) && pB.get('t').toDelta().equals(expectedPlain),
              `BUG-COLLAB-02(A3,${idA}/${idB}): concurrent undo failed to converge to plain base! A=${JSON.stringify(getTextOps(pA.get('t')))}`
            )
          } finally {
            uA.destroy()
            uB.destroy()
            pA.destroy()
            pB.destroy()
          }
        }
      }

      // Part B: Mirror cases — stripping bold to EOF on unbold undo, and object-valued mark overwrite
      const runPartB = () => {
        // B1: All-bold doc, Peer A unbolds 0..5, Peer B inserts bold 'XX' at 2 -> umA.undo() must preserve bold on ', rest of doc.'
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        dA.get('t').insert(0, 'Hello, rest of doc.', { bold: true })
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
        try {
          dA.get('t').format(0, 5, { bold: null })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          dB.get('t').insert(2, 'XX', { bold: true })
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
          const beforeUndo = dA.get('t').toDelta()

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const ops = getTextOps(dA.get('t'))
          assertInvariant(
            ops[ops.length - 1].insert === ', rest of doc.' && ops[ops.length - 1].format?.bold === true,
            `BUG-COLLAB-02(B1): unbold undo stripped bold from tail! ops=${JSON.stringify(ops)}`
          )
          umA.redo()
          assertInvariant(dA.get('t').toDelta().equals(beforeUndo), 'BUG-COLLAB-02(B1:redo): round-trip mismatch')
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }

        // B2: Object-valued mark ({ link: { href } }) overwrite undo must preserve base link on tail
        const mA = new Y.Doc({ gc: false })
        mA.clientID = 1
        const mB = new Y.Doc({ gc: false })
        mB.clientID = 2
        mA.get('t').insert(0, 'Hello, rest.', { link: { href: 'https://base' } })
        Y.applyUpdate(mB, Y.encodeStateAsUpdate(mA), 'remote')
        const umM = new Y.UndoManager(mA.get('t'), { captureTimeout: 0 })
        try {
          mA.get('t').format(0, 5, { link: { href: 'https://a' } })
          Y.applyUpdate(mB, Y.encodeStateAsUpdate(mA), 'remote')
          mB.get('t').insert(2, 'XX', { link: { href: 'https://b' } })
          Y.applyUpdate(mA, Y.encodeStateAsUpdate(mB), 'remote')
          umM.undo()
          const ops = getTextOps(mA.get('t'))
          assertInvariant(
            ops[ops.length - 1].insert === ', rest.' && ops[ops.length - 1].format?.link?.href === 'https://base',
            `BUG-COLLAB-02(B2): object-mark undo leaked link onto tail! ops=${JSON.stringify(ops)}`
          )
        } finally {
          umM.destroy()
          mA.destroy()
          mB.destroy()
        }
      }

      // Part C: Right-extension undo + deleted/GC'd opening marker (gc:false and gc:true)
      const runPartC = () => {
        // C1: Right extension (bold 0..5 extended to 0..8, Peer B inserts plain 'XX' at 6)
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        dA.get('t').insert(0, 'Hello world!')
        dA.get('t').format(0, 5, { bold: true })
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
        try {
          dA.get('t').format(3, 5, { bold: true }) // extends 0..5 -> 0..8 (deletes CF_0_end at 5, inserts CF_A2 at 8)
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          dB.get('t').insert(6, 'XX') // plain insert inside 5..8 -> inserts CF_B1(null), 'XX', CF_B2(true)
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          umA.undo()
          const ops = getTextOps(dA.get('t'))
          assertInvariant(
            ops[ops.length - 1].insert === 'rld!' && ops[ops.length - 1].format === undefined,
            `BUG-COLLAB-02(C1): right-extension undo leaked bold onto 'rld!'! ops=${JSON.stringify(ops)}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }

        // C2: Peer B unbolds 0..2 (deleting CF_A1(true) and inserting CF_B2(true) at 2) under both gc:false and gc:true
        for (const gc of [false, true]) {
          const pA = new Y.Doc({ gc })
          pA.clientID = 1
          const pB = new Y.Doc({ gc })
          pB.clientID = 2
          pA.get('t').insert(0, 'Hello, rest of doc.')
          Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
          const uA = new Y.UndoManager(pA.get('t'), { captureTimeout: 0 })
          try {
            pA.get('t').format(0, 5, { bold: true })
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            pB.get('t').format(0, 2, { bold: null }) // deletes CF_A1(true) (GC'd under gc:true!), inserts CF_B2(true) at 2
            Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')

            const popped = uA.undo()
            const ops = getTextOps(pA.get('t'))
            assertInvariant(
              ops[ops.length - 1].insert === ', rest of doc.' && ops[ops.length - 1].format === undefined,
              `BUG-COLLAB-02(C2,gc=${gc}): undo with deleted/GC'd opening marker leaked bold to EOF! ops=${JSON.stringify(ops)}`
            )
            assertInvariant(popped === null, `BUG-COLLAB-02(C2,gc=${gc}): expected null return when only closing marker remained`)
          } finally {
            uA.destroy()
            pA.destroy()
            pB.destroy()
          }
        }
      }

      // Part D: Multi-span same-captureTimeout, left extension + 2nd span, and mixed-range overwrite
      // (ensuring ZERO false positives on real opening markers!)
      const runPartD = () => {
        // D1: Two disjoint bold spans in ONE captureTimeout, Peer B bolds middle + splits both spans
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        dA.get('t').insert(0, 'aaa bbb Hello ddd')
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
        try {
          dA.get('t').format(0, 3, { bold: true }) // 'aaa'
          dA.get('t').format(8, 5, { bold: true }) // 'Hello' (same StackItem!)
          assertInvariant(umA.undoStack.length === 1, 'BUG-COLLAB-02(D1): expected 1 merged StackItem')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

          dB.get('t').format(4, 3, { bold: true }) // 'bbb'
          dB.get('t').insert(1, 'XX') // split 'aaa' -> 'aXXaa'
          dB.get('t').insert(12, 'YY') // split 'Hello' -> 'HeYYllo'
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          umA.undo()
          const ops = getTextOps(dA.get('t'))
          // 'aXX' must be plain (opening CF_1 deleted), 'bbb' bold, 'HeYY' plain (opening CF_3 deleted), ' ddd' plain (CF_4 kept!)
          assertInvariant(
            ops[0].insert === 'aXX' && ops[0].format === undefined,
            `BUG-COLLAB-02(D1): opening CF_1 was falsely protected! ops=${JSON.stringify(ops)}`
          )
          assertInvariant(
            ops[ops.length - 1].insert === ' ddd' && ops[ops.length - 1].format === undefined,
            `BUG-COLLAB-02(D1): closing CF_4 leaked bold onto ' ddd'! ops=${JSON.stringify(ops)}`
          )
          // Verify 'HeYY' is plain (opening CF_3 was NOT falsely protected!)
          const hasPlainHeYY = ops.some(op => typeof op.insert === 'string' && op.insert.includes('HeYY') && op.format === undefined)
          assertInvariant(hasPlainHeYY, `BUG-COLLAB-02(D1): 2nd opening CF_3 was falsely protected! ops=${JSON.stringify(ops)}`)
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }

        // D2: Left extension (0..3 prepending to bold 3..5) + disjoint 2nd span (8..10) in ONE captureTimeout
        const d2 = new Y.Doc({ gc: false })
        d2.clientID = 1
        d2.get('t').insert(0, 'aaabb   cc end')
        d2.get('t').format(3, 2, { bold: true }) // 'bb' bold
        const um2 = new Y.UndoManager(d2.get('t'), { captureTimeout: 500 })
        try {
          const baseline = d2.get('t').toDelta()
          d2.get('t').format(0, 3, { bold: true }) // left extension
          d2.get('t').format(8, 2, { bold: true }) // 2nd span 'cc' (same StackItem!)
          assertInvariant(um2.undoStack.length === 1, 'BUG-COLLAB-02(D2): expected 1 merged StackItem')
          um2.undo()
          assertInvariant(
            d2.get('t').toDelta().equals(baseline),
            `BUG-COLLAB-02(D2): left-extension + 2nd span undo failed! got=${JSON.stringify(getTextOps(d2.get('t')))}`
          )
        } finally {
          um2.destroy()
          d2.destroy()
        }

        // D3: Format over mixed range ('a' + bold('b') + 'c' + 'd'), both uncontested & with Peer B split in 'c'
        for (const withPeerSplit of [false, true]) {
          const pA = new Y.Doc({ gc: false })
          pA.clientID = 1
          const pB = new Y.Doc({ gc: false })
          pB.clientID = 2
          pA.get('t').insert(0, 'abccdd')
          pA.get('t').format(1, 1, { bold: true }) // 'b' bold
          Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
          const baseline = pA.get('t').toDelta()
          const uA = new Y.UndoManager(pA.get('t'), { captureTimeout: 0 })
          try {
            pA.get('t').format(0, 4, { bold: true }) // 'abcc' bold
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            if (withPeerSplit) {
              pB.get('t').insert(3, 'XX') // plain insert between 'c' and 'c'
              Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')
            }
            uA.undo()
            if (!withPeerSplit) {
              assertInvariant(
                pA.get('t').toDelta().equals(baseline),
                `BUG-COLLAB-02(D3,uncontested): failed to restore baseline! got=${JSON.stringify(getTextOps(pA.get('t')))}`
              )
            } else {
              const ops = getTextOps(pA.get('t'))
              assertInvariant(
                ops[ops.length - 1].insert === 'dd' && ops[ops.length - 1].format === undefined,
                `BUG-COLLAB-02(D3,split): mixed-range undo leaked bold onto 'dd'! ops=${JSON.stringify(ops)}`
              )
            }
          } finally {
            uA.destroy()
            pA.destroy()
            pB.destroy()
          }
        }
      }

      // Part E: Formatted insert + Peer B plain insert inside it -> EOF closing marker preserved so
      // subsequent typing at EOF does not inherit bold.
      const runPartE = () => {
        const dA = new Y.Doc({ gc: false })
        dA.clientID = 1
        const dB = new Y.Doc({ gc: false })
        dB.clientID = 2
        dA.get('t').insert(0, 'Hello')
        Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
        const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
        try {
          dA.get('t').insert(5, ' world', { bold: true })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          dB.get('t').insert(7, 'XX') // plain insert inside Peer A's bold ' world'
          Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

          umA.undo()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          // Typing at EOF must remain plain!
          dA.get('t').insert(dA.get('t').length, '!')
          const ops = getTextOps(dA.get('t'))
          assertInvariant(
            ops.length === 1 && ops[0].insert === 'HelloXX!' && ops[0].format === undefined,
            `BUG-COLLAB-02(E): formatted-insert undo deleted EOF close marker, leaking bold onto '!'! ops=${JSON.stringify(ops)}`
          )
        } finally {
          umA.destroy()
          dA.destroy()
          dB.destroy()
        }
      }

      // Part F (DiffReviewer P0/P1 regressions): Single-client overlapping-start & nested/overlapping-end
      // 3-valued formats under default captureTimeout:500, plus gc:true multi-span, deleted-text,
      // and remote color overwrite at index 0.
      const runPartF = () => {
        // F1: Single-client overlapping-start bold in one captureTimeout (self-deleted CF_1)
        {
          const doc = new Y.Doc({ gc: false })
          doc.clientID = 1
          const t = doc.get('t')
          t.insert(0, 'Hello world, rest.')
          const baseline = t.toDelta()
          const um = new Y.UndoManager(t, { captureTimeout: 500 })
          try {
            t.format(0, 11, { bold: true }) // CF_1(true)@0, CF_2(null)@11
            t.format(0, 5, { bold: null }) // self-deletes CF_1(true)@0, inserts CF_3(true)@5
            assertInvariant(um.undoStack.length === 1, 'BUG-COLLAB-02(F1): expected 1 merged StackItem')
            um.undo()
            assertInvariant(
              t.toDelta().equals(baseline),
              `BUG-COLLAB-02(F1): single-client self-deleted opening bold corrupted undo! ops=${JSON.stringify(getTextOps(t))}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // F2: Single-client nested & overlapping-end 3-valued color in one captureTimeout (plain & red base)
        for (const baseColor of [null, 'red']) {
          for (const mode of ['nested', 'overlappingEnd']) {
            const doc = new Y.Doc({ gc: false })
            doc.clientID = 1
            const t = doc.get('t')
            if (baseColor === null) {
              t.insert(0, 'Hello world, rest.')
            } else {
              t.insert(0, 'Hello world, rest.', { color: baseColor })
            }
            const baseline = t.toDelta()
            const um = new Y.UndoManager(t, { captureTimeout: 500 })
            try {
              t.format(0, 11, { color: 'blue' })
              if (mode === 'nested') {
                t.format(3, 5, { color: 'green' })
              } else {
                t.format(6, 5, { color: 'green' })
              }
              assertInvariant(um.undoStack.length === 1, `BUG-COLLAB-02(F2,${baseColor},${mode}): expected 1 StackItem`)
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(F2,${baseColor},${mode}): single-client 3-valued color undo corrupted! ops=${JSON.stringify(getTextOps(t))}`
              )
            } finally {
              um.destroy()
              doc.destroy()
            }
          }
        }

        // F3: gc:true two-span captureTimeout where Peer B unbolds 0..2 (GCing CF_1 while Span 2 stays live)
        for (const gc of [false, true]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 1
          const dB = new Y.Doc({ gc })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello, mid, World, end.')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
          try {
            dA.get('t').format(0, 5, { bold: true }) // Span 1: 'Hello'
            dA.get('t').format(12, 5, { bold: true }) // Span 2: 'World'
            assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(F3,gc=${gc}): expected 1 StackItem`)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            dB.get('t').format(0, 2, { bold: null }) // deletes (& GCs under gc:true) CF_1, inserts CF_B2(true)@2
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo()
            const ops = getTextOps(dA.get('t'))
            const expectedF3 = delta.create().insert('He').insert('llo', { bold: true }).insert(', mid, World, end.').done()
            assertInvariant(
              dA.get('t').toDelta().equals(expectedF3),
              `BUG-COLLAB-02(F3,gc=${gc}): multi-span gc undo leaked bold across mid/World! ops=${JSON.stringify(ops)}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // F4: gc:true deleted text 'X' + Peer B rightward bold extension must match gc:false (no false protection of CF_A1)
        {
          /** @type {Array<any>} */
          const deltas = []
          for (const gc of [false, true]) {
            const dA = new Y.Doc({ gc })
            dA.clientID = 1
            const dB = new Y.Doc({ gc })
            dB.clientID = 2
            dA.get('t').insert(0, 'P1', { bold: true })
            dA.get('t').insert(2, '. Hello world')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
            try {
              dA.get('t').insert(4, 'X') // '. XHello world'
              dA.get('t').format(5, 5, { bold: true }) // 'Hello'
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

              dB.get('t').delete(4, 1) // deletes (& GCs) 'X'
              dB.get('t').format(7, 8, { bold: true }) // extends bold rightward across 'Hello world' (deletes CF_A2)
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

              umA.undo()
              deltas.push(dA.get('t').toDelta())
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }
          assertInvariant(
            deltas[0].equals(deltas[1]),
            `BUG-COLLAB-02(F4): gc:true diverged from gc:false! gc=false:${JSON.stringify(deltas[0].toJSON())} gc=true:${JSON.stringify(deltas[1].toJSON())}`
          )

          // F4b: gc:true deleted text 'X' INSIDE bold 'P1' + uncontested bold 'Hello' in same captureTimeout
          const dA2 = new Y.Doc({ gc: true })
          dA2.clientID = 1
          const dB2 = new Y.Doc({ gc: true })
          dB2.clientID = 2
          dA2.get('t').insert(0, 'P1', { bold: true })
          dA2.get('t').insert(2, '. Hello world')
          const baselineF4b = dA2.get('t').toDelta()
          Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
          const umA2 = new Y.UndoManager(dA2.get('t'), { captureTimeout: 500 })
          try {
            dA2.get('t').insert(1, 'X', { bold: true }) // inside bold 'P1'
            dA2.get('t').format(5, 5, { bold: true }) // uncontested bold 'Hello'
            Y.applyUpdate(dB2, Y.encodeStateAsUpdate(dA2), 'remote')
            dB2.get('t').delete(1, 1) // deletes & GCs 'X' inside bold 'P1'
            Y.applyUpdate(dA2, Y.encodeStateAsUpdate(dB2), 'remote')

            umA2.undo()
            assertInvariant(
              dA2.get('t').toDelta().equals(baselineF4b),
              `BUG-COLLAB-02(F4b): GC'd 'X' inside bold P1 falsely protected CF_A1 on 'Hello'! ops=${JSON.stringify(getTextOps(dA2.get('t')))}`
            )
          } finally {
            umA2.destroy()
            dA2.destroy()
            dB2.destroy()
          }
        }

        // F5: remote color:'green' overwrite at 0..2 (inserting CF_B1('green') immediately left of deleted/GC'd CF_A1('blue'))
        // tested under both gc:false and gc:true, both plain base and 'red' base, and both clientID orders!
        for (const gc of [false, true]) {
          for (const baseColor of [null, 'red']) {
            for (const [idA, idB] of [[1, 2], [2, 1]]) {
              const dA = new Y.Doc({ gc })
              dA.clientID = idA
              const dB = new Y.Doc({ gc })
              dB.clientID = idB
              if (baseColor === null) {
                dA.get('t').insert(0, 'Hello, rest.')
              } else {
                dA.get('t').insert(0, 'Hello, rest.', { color: baseColor })
              }
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
              try {
                dA.get('t').format(0, 5, { color: 'blue' }) // CF_A1('blue')@0, CF_A2(baseColor)@5
                Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
                dB.get('t').format(0, 2, { color: 'green' }) // inserts CF_B1('green')@0, deletes (& GCs) CF_A1, inserts CF_B2('blue')@2
                Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

                umA.undo()
                const ops = getTextOps(dA.get('t'))
                const tail = ops[ops.length - 1]
                const tailColor = tail.format?.color ?? null
                assertInvariant(
                  tail.insert === ', rest.' && tailColor === baseColor,
                  `BUG-COLLAB-02(F5,gc=${gc},base=${String(baseColor)},${idA}/${idB}): color leaked onto tail! ops=${JSON.stringify(ops)}`
                )
              } finally {
                umA.destroy()
                dA.destroy()
                dB.destroy()
              }
            }
          }
        }
      }

      // Part G (DiffReviewer Re-Review P0/P1 regressions): exact closing-marker provenance across
      // single-client gc:true formatCleanupOrigin, collaborative gc:true GC'd Span 1 closer,
      // adjacent-span bold & 3-valued color (gc:false & gc:true), gc:true odd-count right markers,
      // uncontested undo->redo->Peer B edit->2nd undo, and multi-call doc.transact + overlapping UMs.
      const runPartG = () => {
        // G1: Single-client default new Y.Doc() (gc:true) + default UndoManager(t) with formatCleanupOrigin
        for (const explicitCleanup of [false, true]) {
          const doc = new Y.Doc() // default gc: true
          const t = doc.get('t')
          t.insert(0, 'Hello', { color: 'red' })
          t.insert(5, ' World!', { color: 'green' })
          const baseline = t.toDelta()
          const um = new Y.UndoManager(t, explicitCleanup ? { trackedOrigins: new Set(['user']) } : undefined)
          try {
            /** @param {function():void} fn */
            const doEdit = fn => explicitCleanup ? doc.transact(fn, 'user') : fn()
            doEdit(() => t.insert(0, 'A', { color: 'blue' })) // CF_1('blue'), 'A', CF_2(null)
            if (explicitCleanup) {
              // Untracked cleanup deletes & GCs CF_2(null) right before CF_red('red')
              Y.cleanupYTextFormatting(t)
            }
            doEdit(() => t.format(8, 3, { color: null })) // uncolors 'orl' inside green ' World!'
            assertInvariant(um.undoStack.length === 1, `BUG-COLLAB-02(G1,cleanup=${explicitCleanup}): expected 1 StackItem`)
            um.undo()
            assertInvariant(
              t.toDelta().equals(baseline),
              `BUG-COLLAB-02(G1,cleanup=${explicitCleanup}): single-client default gc:true undo corrupted! ops=${JSON.stringify(getTextOps(t))}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }
        }

        // G2: Collaborative gc:true — Peer A bolds 'Hello' + unbolds 'orl' in one captureTimeout,
        // Peer B right-extends 'Hello' (deleting & GCing CF_A2) -> umA.undo() must NOT strip bold from 'd!'
        for (const gc of [false, true]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 1
          const dB = new Y.Doc({ gc })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello world ')
          dA.get('t').insert(12, 'World!', { bold: true })
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
          try {
            dA.get('t').format(0, 5, { bold: true }) // Span 1: 'Hello'
            dA.get('t').format(13, 3, { bold: null }) // Span 2: unbold 'orl' inside bold 'World!'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            dB.get('t').format(3, 5, { bold: true }) // extends 'Hello' -> 'Hello wo' (deletes & GCs CF_A2)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo()
            const ops = getTextOps(dA.get('t'))
            const tail = ops[ops.length - 1]
            assertInvariant(
              tail.insert === 'World!' && tail.format?.bold === true,
              `BUG-COLLAB-02(G2,gc=${gc}): Span 1 GC'd closer hijacked Span 2 opening marker! ops=${JSON.stringify(ops)}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // G3: Adjacent-span collaborative bold AND 3-valued color (gc:false & gc:true)
        for (const gc of [false, true]) {
          // G3a: Plain bold — Peer A bolds 'lo' (3..5), Peer B bolds adjacent 'Hel' (0..3) deleting CF_A1
          const dA = new Y.Doc({ gc })
          dA.clientID = 1
          const dB = new Y.Doc({ gc })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello, rest.')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
          try {
            dA.get('t').format(3, 2, { bold: true })
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            dB.get('t').format(0, 3, { bold: true })
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo()
            const ops = getTextOps(dA.get('t'))
            assertInvariant(
              ops[ops.length - 1].insert === ', rest.' && ops[ops.length - 1].format === undefined,
              `BUG-COLLAB-02(G3a,gc=${gc}): adjacent bold undo leaked bold to EOF! ops=${JSON.stringify(ops)}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }

          // G3b: 3-valued color (including CF_A1 STILL LIVE after cleanup deletes CF_B2!) — all 'red',
          // Peer A formats 'lo' 'blue', Peer B formats 'Hel'/'Hell' 'green'
          for (const [bLen, cleanupB] of [[3, false], [3, true], [4, false]]) {
            const cA = new Y.Doc({ gc })
            cA.clientID = 1
            const cB = new Y.Doc({ gc })
            cB.clientID = 2
            cA.get('t').insert(0, 'Hello, rest.', { color: 'red' })
            Y.applyUpdate(cB, Y.encodeStateAsUpdate(cA), 'remote')
            const umC = new Y.UndoManager(cA.get('t'), { captureTimeout: 0 })
            try {
              cA.get('t').format(3, 2, { color: 'blue' })
              Y.applyUpdate(cB, Y.encodeStateAsUpdate(cA), 'remote')
              cB.get('t').format(0, /** @type {number} */ (bLen), { color: 'green' })
              if (cleanupB) {
                // Deletes redundant CF_B2('red') right before live CF_A1('blue')!
                Y.cleanupYTextFormatting(cB.get('t'))
              }
              Y.applyUpdate(cA, Y.encodeStateAsUpdate(cB), 'remote')

              umC.undo()
              const ops = getTextOps(cA.get('t'))
              const tail = ops[ops.length - 1]
              assertInvariant(
                tail.insert.endsWith(', rest.') && tail.format?.color === 'red',
                `BUG-COLLAB-02(G3b,gc=${gc},bLen=${bLen},cleanup=${cleanupB}): adjacent/overlapping color undo leaked onto tail! ops=${JSON.stringify(ops)}`
              )
            } finally {
              umC.destroy()
              cA.destroy()
              cB.destroy()
            }
          }
        }

        // G4: gc:true odd-cardinality trailing markers (no rightCount % 2 bug!)
        {
          // G4a: Single-span 3-marker overlapping-end color + only deleted text 'X' (zero remote format edits!)
          const dA = new Y.Doc({ gc: true })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: true })
          dB.clientID = 2
          dA.get('t').insert(0, 'P1', { color: 'blue' })
          dA.get('t').insert(2, '. Hello world, rest.')
          const baseline = dA.get('t').toDelta()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
          try {
            dA.get('t').insert(1, 'X', { color: 'blue' })
            dA.get('t').format(5, 11, { color: 'blue' }) // 'Hello world'
            dA.get('t').format(11, 5, { color: 'green' }) // 'world' (3 live markers: CF_1, CF_3, CF_2)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            dB.get('t').delete(1, 1) // deletes & GCs 'X' only
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo()
            assertInvariant(
              dA.get('t').toDelta().equals(baseline),
              `BUG-COLLAB-02(G4a): gc:true 3-marker overlapping-end color undo corrupted! ops=${JSON.stringify(getTextOps(dA.get('t')))}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }

          // G4b: 2-span gc:true + deleted 'X' inside bold 'P1' + Peer B unbolds 'Wo' (GCing CF_A3)
          const pA = new Y.Doc({ gc: true })
          pA.clientID = 1
          const pB = new Y.Doc({ gc: true })
          pB.clientID = 2
          pA.get('t').insert(0, 'P1', { bold: true })
          pA.get('t').insert(2, '. Hello, World!')
          Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
          const uA = new Y.UndoManager(pA.get('t'), { captureTimeout: 500 })
          try {
            pA.get('t').insert(1, 'X', { bold: true })
            pA.get('t').format(5, 5, { bold: true }) // 'Hello'
            pA.get('t').format(12, 5, { bold: true }) // 'World'
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')

            pB.get('t').delete(1, 1) // deletes & GCs 'X'
            pB.get('t').format(11, 2, { bold: null }) // unbolds 'Wo' (deletes & GCs CF_A3)
            Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')

            uA.undo()
            const expectedG4b = delta.create().insert('P1', { bold: true }).insert('. Hello, Wo').insert('rld', { bold: true }).insert('!').done()
            assertInvariant(
              pA.get('t').toDelta().equals(expectedG4b),
              `BUG-COLLAB-02(G4b): 2-span gc:true parity corruption! ops=${JSON.stringify(getTextOps(pA.get('t')))}`
            )
          } finally {
            uA.destroy()
            pA.destroy()
            pB.destroy()
          }
        }

        // G5: Uncontested undo -> redo -> Peer B plain insert -> 2nd undo (verifying deletedClosers -> closers propagation!)
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello, rest of doc.')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
          try {
            dA.get('t').format(0, 5, { bold: true })
            umA.undo() // uncontested: deletes CF_A1 & CF_A2 -> R1.deletedClosers tracks CF_A2
            umA.redo() // redoes CF_A1' & CF_A2' -> S2.closers tracks CF_A2'
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            dB.get('t').insert(2, 'XX') // plain insert inside redone bold span
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo() // 2nd undo MUST still protect CF_A2'!
            const ops = getTextOps(dA.get('t'))
            assertInvariant(
              ops[ops.length - 1].insert === ', rest of doc.' && ops[ops.length - 1].format === undefined,
              `BUG-COLLAB-02(G5): undo->redo->PeerB->undo2 lost closer provenance! ops=${JSON.stringify(ops)}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // G6: Multi-call doc.transact + overlapping UndoManagers (both UMs get independent exact provenance!)
        {
          const dA = new Y.Doc({ gc: false })
          dA.clientID = 1
          const dB = new Y.Doc({ gc: false })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello world, rest.')
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const um1 = new Y.UndoManager(dA, { captureTimeout: 0 })
          const um2 = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
          try {
            dA.transact(() => {
              dA.get('t').format(0, 11, { color: 'blue' })
              dA.get('t').format(3, 5, { color: 'green' })
            })
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            dB.get('t').insert(9, 'XX') // plain insert inside blue tail 'ld' -> CF_B2('blue') right before CF_2(null)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            um2.undo()
            const ops = getTextOps(dA.get('t'))
            assertInvariant(
              ops[ops.length - 1].insert === ', rest.' && ops[ops.length - 1].format === undefined,
              `BUG-COLLAB-02(G6): multi-call transact + overlapping UM leaked color to EOF! ops=${JSON.stringify(ops)}`
            )
            // Nested inner 'green' marker CF_3/CF_4 must have been deleted cleanly (not stuck green!)
            const hasGreen = ops.some(op => op.format?.color === 'green')
            assertInvariant(!hasGreen, `BUG-COLLAB-02(G6): inner green marker was falsely protected! ops=${JSON.stringify(ops)}`)
          } finally {
            um1.destroy()
            um2.destroy()
            dA.destroy()
            dB.destroy()
          }
        }

        // G7: Rightward extension of existing bold (deletedSource provenance) — both uncontested
        // undo->redo->PeerB->2nd undo and direct contested undo must protect CF_new(null)!
        for (const gc of [false, true]) {
          const dA = new Y.Doc({ gc })
          dA.clientID = 1
          const dB = new Y.Doc({ gc })
          dB.clientID = 2
          dA.get('t').insert(0, 'Hello', { bold: true })
          dA.get('t').insert(5, ' world, rest.')
          const baseline = dA.get('t').toDelta()
          Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
          const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
          try {
            dA.get('t').format(3, 5, { bold: true }) // deletes CF_old(null)@5, inserts CF_new(null)@8
            umA.undo() // uncontested undo restores baseline cleanly
            assertInvariant(
              dA.get('t').toDelta().equals(baseline),
              `BUG-COLLAB-02(G7:uncontested,gc=${gc}): rightward-extension undo did not restore baseline! ops=${JSON.stringify(getTextOps(dA.get('t')))}`
            )
            umA.redo() // redoes CF_new' (propagating deletedClosers -> closers)
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')

            dB.get('t').insert(6, 'XX') // plain insert inside ' wo' -> inserts CF_B2(bold:true) before CF_new'(null)
            Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')

            umA.undo() // MUST protect CF_new'(null) so 'rld, rest.' does NOT become bold!
            const ops = getTextOps(dA.get('t'))
            const tail = ops[ops.length - 1]
            assertInvariant(
              tail.insert === 'rld, rest.' && tail.format === undefined,
              `BUG-COLLAB-02(G7:contested,gc=${gc}): rightward-extension undo leaked bold onto tail! ops=${JSON.stringify(ops)}`
            )
          } finally {
            umA.destroy()
            dA.destroy()
            dB.destroy()
          }
        }
      }

      // Part H (StrictReadOnlyAuditor Finding 1 P0): deleting an external format and inserting a new
      // format in the same doc.transact or captureTimeout MUST NOT protect the non-external closer
      // over the redone external format; and deleteFilter vetoing an opening ContentFormat must
      // keep the closing marker protected without double-invoking deleteFilter.
      const runPartH = () => {
        for (const gc of [false, true]) {
          // H1 (Variant A): single doc.transact (captureTimeout: 0) — unbold all then bold prefix
          {
            const doc = new Y.Doc({ gc })
            const t = doc.get('t')
            t.insert(0, 'abcdef', { bold: true })
            const baseline = t.toDelta()
            const um = new Y.UndoManager(t, { captureTimeout: 0 })
            try {
              doc.transact(() => {
                t.format(0, 6, { bold: null })
                t.format(0, 3, { bold: true })
              })
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(H1:transact,gc=${gc}): undo corrupted single-user unbold+rebold! ops=${JSON.stringify(getTextOps(t))}`
              )
              um.redo()
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(H1:redoUndo,gc=${gc}): redo+undo corrupted! ops=${JSON.stringify(getTextOps(t))}`
              )
            } finally {
              um.destroy()
              doc.destroy()
            }
          }

          // H2 (Variant B): two sequential calls merged via default captureTimeout: 500
          {
            const doc = new Y.Doc({ gc })
            const t = doc.get('t')
            t.insert(0, 'abcdef', { bold: true })
            const baseline = t.toDelta()
            const um = new Y.UndoManager(t)
            try {
              t.format(0, 6, { bold: null })
              t.format(0, 3, { bold: true })
              assertInvariant(um.undoStack.length === 1, `BUG-COLLAB-02(H2,gc=${gc}): expected 1 merged StackItem`)
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(H2:captureTimeout,gc=${gc}): undo corrupted merged unbold+rebold! ops=${JSON.stringify(getTextOps(t))}`
              )
            } finally {
              um.destroy()
              doc.destroy()
            }
          }

          // H3 (Variant C): unbold all + insert bold 'X' at 0 in one transact -> undo must NOT wipe bold from entire doc
          {
            const doc = new Y.Doc({ gc })
            const t = doc.get('t')
            t.insert(0, 'abcdef', { bold: true })
            const baseline = t.toDelta()
            const um = new Y.UndoManager(t, { captureTimeout: 0 })
            try {
              doc.transact(() => {
                t.format(0, 6, { bold: null })
                t.insert(0, 'X', { bold: true })
              })
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(H3:insert,gc=${gc}): undo wiped bold from entire doc! ops=${JSON.stringify(getTextOps(t))}`
              )
            } finally {
              um.destroy()
              doc.destroy()
            }
          }

          // H4 (Variant D): non-null 3-valued external color ('red' + 'blue') -> format to 'red' then 'green'
          {
            const doc = new Y.Doc({ gc })
            const t = doc.get('t')
            t.insert(0, 'ab', { color: 'red' })
            t.insert(2, 'cdef', { color: 'blue' })
            const baseline = t.toDelta()
            const um = new Y.UndoManager(t, { captureTimeout: 0 })
            try {
              doc.transact(() => {
                t.format(2, 4, { color: 'red' })
                t.format(2, 2, { color: 'green' })
              })
              um.undo()
              assertInvariant(
                t.toDelta().equals(baseline),
                `BUG-COLLAB-02(H4:3color,gc=${gc}): undo corrupted 'ef' from blue to red! ops=${JSON.stringify(getTextOps(t))}`
              )
            } finally {
              um.destroy()
              doc.destroy()
            }
          }

          // H5 (Boundary extension): unbold 0..6 then bold 4..9 (extending past deleted F1(null)@6)
          // Uncontested undo restores baseline; contested undo (Peer B bold inside 6..9) protects close2(null)@9!
          {
            const dA = new Y.Doc({ gc })
            dA.clientID = 1
            const dB = new Y.Doc({ gc })
            dB.clientID = 2
            dA.get('t').insert(0, 'abcdef', { bold: true })
            dA.get('t').insert(6, 'ghijk')
            const baseline = dA.get('t').toDelta()
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 0 })
            try {
              dA.transact(() => {
                dA.get('t').format(0, 6, { bold: null })
                dA.get('t').format(4, 5, { bold: true }) // 'efghi', close2(null)@9
              })
              umA.undo()
              assertInvariant(
                dA.get('t').toDelta().equals(baseline),
                `BUG-COLLAB-02(H5:uncontested,gc=${gc}): boundary extension uncontested undo failed! ops=${JSON.stringify(getTextOps(dA.get('t')))}`
              )
              umA.redo()
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              dB.get('t').insert(7, 'Z') // plain insert inside bold 'ghi' -> inserts CF_B2(bold:true) before close2(null)@9
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              umA.undo()
              const ops = getTextOps(dA.get('t'))
              const tail = ops[ops.length - 1]
              assertInvariant(
                tail.insert === 'jk' && tail.format === undefined,
                `BUG-COLLAB-02(H5:contested,gc=${gc}): boundary extension contested undo leaked bold onto 'jk'! ops=${JSON.stringify(ops)}`
              )
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }
          }

          // H6 (Secondary flaw): deleteFilter vetoes opening ContentFormat(bold:true) while allowing
          // closing ContentFormat(bold:null) -> must protect closer (no bold leak to EOF) and call
          // deleteFilter at most once per item!
          {
            const doc = new Y.Doc({ gc })
            const t = doc.get('t')
            t.insert(0, 'Hello, rest of doc.')
            /** @type {Map<Y.Item, number>} */
            const filterCalls = new Map()
            const um = new Y.UndoManager(t, {
              captureTimeout: 0,
              deleteFilter: item => {
                filterCalls.set(item, (filterCalls.get(item) ?? 0) + 1)
                if (item.content instanceof Y.ContentFormat && item.content.value === true) {
                  return false
                }
                return true
              }
            })
            try {
              t.format(0, 5, { bold: true })
              um.undo()
              const ops = getTextOps(t)
              const tail = ops[ops.length - 1]
              assertInvariant(
                tail.insert === ', rest of doc.' && tail.format === undefined,
                `BUG-COLLAB-02(H6:deleteFilter,gc=${gc}): vetoed opener leaked bold to EOF! ops=${JSON.stringify(ops)}`
              )
              filterCalls.forEach((count, it) => {
                assertInvariant(
                  count === 1,
                  `BUG-COLLAB-02(H6:deleteFilterCount,gc=${gc}): deleteFilter invoked ${count} times on (${it.id.client},${it.id.clock})`
                )
              })
            } finally {
              um.destroy()
              doc.destroy()
            }
          }

          // H7 (DiffReviewer P1): Intervening remote plain insert inside Span 1 within captureTimeout
          // must NOT poison extVal for (a) rightward extension deleting CF_A2 or (b) disjoint Span 2!
          {
            // H7a: Rightward extension within captureTimeout after Peer B plain insert inside Span 1
            const dA = new Y.Doc({ gc })
            dA.clientID = 1
            const dB = new Y.Doc({ gc })
            dB.clientID = 2
            dA.get('t').insert(0, 'Hello world, tail.')
            Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
            const umA = new Y.UndoManager(dA.get('t'), { captureTimeout: 500 })
            try {
              dA.get('t').format(0, 5, { bold: true }) // Tx 1: CF_A1(true)@0, CF_A2(null)@5
              Y.applyUpdate(dB, Y.encodeStateAsUpdate(dA), 'remote')
              dB.get('t').insert(2, 'XX') // CF_B1(null) 'XX' CF_B2(true) inside 'Hello'
              Y.applyUpdate(dA, Y.encodeStateAsUpdate(dB), 'remote')
              dA.get('t').format(5, 8, { bold: true }) // Tx 2 (same captureTimeout): deletes CF_A2, inserts CF_A3(null)@13
              assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(H7a,gc=${gc}): expected 1 merged StackItem`)
              umA.undo()
              const ops = getTextOps(dA.get('t'))
              const tail = ops[ops.length - 1]
              assertInvariant(
                tail.insert === ', tail.' && tail.format === undefined,
                `BUG-COLLAB-02(H7a:rightExtend,gc=${gc}): intervening remote insert poisoned extVal -> leaked bold to EOF! ops=${JSON.stringify(ops)}`
              )
            } finally {
              umA.destroy()
              dA.destroy()
              dB.destroy()
            }

            // H7b: Disjoint Span 2 within captureTimeout after Peer B plain insert inside Span 1
            const pA = new Y.Doc({ gc })
            pA.clientID = 1
            const pB = new Y.Doc({ gc })
            pB.clientID = 2
            pA.get('t').insert(0, 'Hello, rest, tail.')
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            const uA = new Y.UndoManager(pA.get('t'), { captureTimeout: 500 })
            try {
              pA.get('t').format(0, 5, { bold: true }) // Span 1: 'Hello'
              Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
              pB.get('t').insert(2, 'XX') // Peer B insert inside Span 1
              Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')
              pA.get('t').format(9, 4, { bold: true }) // Span 2: 'rest' (same captureTimeout)
              assertInvariant(uA.undoStack.length === 1, `BUG-COLLAB-02(H7b,gc=${gc}): expected 1 merged StackItem`)
              Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
              pB.get('t').insert(11, 'YY') // Peer B insert inside Span 2
              Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')
              uA.undo()
              const ops = getTextOps(pA.get('t'))
              const tail = ops[ops.length - 1]
              assertInvariant(
                tail.insert === ', tail.' && tail.format === undefined,
                `BUG-COLLAB-02(H7b:disjointSpan2,gc=${gc}): intervening remote insert in Span 1 poisoned Span 2 closer! ops=${JSON.stringify(ops)}`
              )
            } finally {
              uA.destroy()
              pA.destroy()
              pB.destroy()
            }
          }
        }
      }

      // Part I (Audit Findings 3 P1 & 5 P2):
      // I1: Intervening remote format deletion of an earlier closer within captureTimeout must NOT
      //     misclassify a subsequent closer as non-external and leak pre-StackItem formatting onto
      //     the remote peer's unformatted tail (gc: false & true).
      // I2: Multi-format tx after intervening remote closer deletion must still classify inner
      //     internal closer as non-external while protecting the outer external closer.
      // I3: Multi-format batch (N=15,000 items, K=1,000 distinct format keys) must run in O(N+K)
      //     linear time (<500ms) rather than O(K*N) quadratic backward scans.
      // I4: Earlier live closer C_prev from Tx 1 in same captureTimeout left of remotely deleted C1
      //     must NOT poison liveExtVal in either single-closer or multi-closer branch.
      const runPartI = () => {
        for (const gc of [false, true]) {
          // I1: Exact Finding 3 reproducer
          const docA = new Y.Doc({ gc })
          docA.clientID = 1
          const docB = new Y.Doc({ gc })
          docB.clientID = 2
          const ytextA = docA.get('t')
          const ytextB = docB.get('t')
          ytextA.insert(0, 'AAABBBCCC', { bold: true })
          Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
          const umA = new Y.UndoManager(ytextA, { captureTimeout: 500 })
          try {
            // Tx 1 (Doc A): unbold 'AAABBB', leaving closer C1(bold=true) before 'CCC'
            ytextA.format(0, 6, { bold: null })
            Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
            // Tx 2 (Doc B, remote): unbold 'CCC' -> deletes C1 and F_end
            ytextB.format(6, 3, { bold: null })
            Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
            // Tx 3 (Doc A, within captureTimeout -> merges into ST1): bold 'BBB' -> O2(bold=true) + C2(bold=null)
            ytextA.format(3, 3, { bold: true })
            assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(I1,gc=${gc}): expected 1 merged StackItem`)
            Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

            // Undo on Doc A must restore 'AAABBB' bold while preserving Doc B's remote unbold on 'CCC'!
            umA.undo()
            Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
            const opsA = getTextOps(ytextA)
            const opsB = getTextOps(ytextB)
            const tailA = opsA[opsA.length - 1]
            assertInvariant(
              deepEqualValues(opsA, opsB) && tailA.insert === 'CCC' && tailA.format === undefined,
              `BUG-COLLAB-02(I1:remoteCloserDelete,gc=${gc}): leaked bold onto Doc B's unbolded 'CCC'! opsA=${JSON.stringify(opsA)}, opsB=${JSON.stringify(opsB)}`
            )
            assertInvariant(
              opsA.length === 2 && opsA[0].insert === 'AAABBB' && opsA[0].format?.bold === true,
              `BUG-COLLAB-02(I1:remoteCloserDelete,gc=${gc}): expected 'AAABBB' bold + 'CCC' plain, got ${JSON.stringify(opsA)}`
            )
            verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:I1:A:gc=${gc}` })
            verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:I1:B:gc=${gc}` })
          } finally {
            umA.destroy()
            docA.destroy()
            docB.destroy()
          }

          // I2: Multi-format Tx 3 after Doc B deleted C1: outer closer C2(null) is external,
          // inner closer C3(bold=true) is internal (preTxVal=null !== true) and NOT falsely protected.
          const pA = new Y.Doc({ gc })
          pA.clientID = 1
          const pB = new Y.Doc({ gc })
          pB.clientID = 2
          const tA = pA.get('t')
          const tB = pB.get('t')
          tA.insert(0, 'AAABBBCCC', { bold: true })
          Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
          const uA = new Y.UndoManager(tA, { captureTimeout: 500 })
          try {
            tA.format(0, 6, { bold: null })
            Y.applyUpdate(pB, Y.encodeStateAsUpdate(pA), 'remote')
            tB.format(6, 3, { bold: null }) // deletes C1
            Y.applyUpdate(pA, Y.encodeStateAsUpdate(pB), 'remote')
            pA.transact(() => {
              tA.format(0, 6, { bold: true }) // O2(true) + C2(null) before 'CCC'
              tA.format(2, 2, { bold: null }) // O3(null) + inner C3(true) before 'BB'
            })
            assertInvariant(uA.undoStack.length === 1, `BUG-COLLAB-02(I2,gc=${gc}): expected 1 merged StackItem`)
            uA.undo()
            const ops = getTextOps(tA)
            const tail = ops[ops.length - 1]
            assertInvariant(
              tail.insert === 'CCC' && tail.format === undefined && ops[0].insert === 'AAABBB' && ops[0].format?.bold === true,
              `BUG-COLLAB-02(I2:multiFormatAfterRemoteDel,gc=${gc}): unexpected ops=${JSON.stringify(ops)}`
            )
            verifyDocInvariants(pA, { expectNoPending: true, label: `BUG-COLLAB-02:I2:gc=${gc}` })
          } finally {
            uA.destroy()
            pA.destroy()
            pB.destroy()
          }

          // I4 (DiffReviewer P1): Earlier live closer C_prev from Tx 1 in same captureTimeout left
          // of remotely deleted C1 must NOT poison liveExtVal in single-closer or multi-closer branch.
          for (const multiCloser of [false, true]) {
            const qA = new Y.Doc({ gc })
            qA.clientID = 1
            const qB = new Y.Doc({ gc })
            qB.clientID = 2
            const qtA = qA.get('t')
            const qtB = qB.get('t')
            qtA.insert(0, 'AAABBBCCCDDD', { bold: true })
            Y.applyUpdate(qB, Y.encodeStateAsUpdate(qA), 'remote')
            const quA = new Y.UndoManager(qtA, { captureTimeout: 500 })
            try {
              qA.transact(() => {
                qtA.format(0, 3, { bold: null })
                qtA.format(6, 3, { bold: null })
              })
              Y.applyUpdate(qB, Y.encodeStateAsUpdate(qA), 'remote')
              qtB.format(9, 3, { bold: null }) // deletes C1(true)@9 and F_end
              Y.applyUpdate(qA, Y.encodeStateAsUpdate(qB), 'remote')
              if (!multiCloser) {
                qtA.format(6, 3, { bold: true }) // Branch A: single closer C2(null)@9
              } else {
                qA.transact(() => {
                  qtA.format(6, 3, { bold: true }) // Branch B: C2(null)@9 + inner closer@7
                  qtA.format(6, 1, { bold: null })
                })
              }
              assertInvariant(quA.undoStack.length === 1, `BUG-COLLAB-02(I4,gc=${gc},multi=${multiCloser}): expected 1 merged StackItem`)
              Y.applyUpdate(qB, Y.encodeStateAsUpdate(qA), 'remote')

              quA.undo()
              Y.applyUpdate(qB, Y.encodeStateAsUpdate(qA), 'remote')
              const opsA = getTextOps(qtA)
              const opsB = getTextOps(qtB)
              const tail = opsA[opsA.length - 1]
              assertInvariant(
                deepEqualValues(opsA, opsB) && tail.insert === 'DDD' && tail.format === undefined,
                `BUG-COLLAB-02(I4:priorCloserBeforeRemoteDel,gc=${gc},multi=${multiCloser}): C_prev poisoned liveExtVal & leaked bold onto 'DDD'! opsA=${JSON.stringify(opsA)}`
              )
              assertInvariant(
                opsA.length === 2 && opsA[0].insert === 'AAABBBCCC' && opsA[0].format?.bold === true,
                `BUG-COLLAB-02(I4:priorCloserBeforeRemoteDel,gc=${gc},multi=${multiCloser}): expected 'AAABBBCCC' bold + 'DDD' plain, got ${JSON.stringify(opsA)}`
              )
              verifyDocInvariants(qA, { expectNoPending: true, label: `BUG-COLLAB-02:I4:A:gc=${gc}:m=${multiCloser}` })
              verifyDocInvariants(qB, { expectNoPending: true, label: `BUG-COLLAB-02:I4:B:gc=${gc}:m=${multiCloser}` })
            } finally {
              quA.destroy()
              qA.destroy()
              qB.destroy()
            }
          }
        }

        // I3 (Audit Finding 5 P2): O(N + K) linear classification for multi-format batch (N=15,000 items, K=1,000 closers)
        {
          const doc = new Y.Doc({ gc: false })
          const ytext = doc.get('t')
          const doc2 = new Y.Doc({ gc: false })
          doc.clientID = 1
          doc2.clientID = 2
          const t2 = doc2.get('t')
          doc.transact(() => {
            for (let i = 0; i < 7500; i++) {
              ytext.insert(i, 'a')
            }
          })
          Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc))
          doc2.transact(() => {
            for (let i = 0; i < 7500; i++) {
              t2.insert(i * 2, 'b')
            }
          })
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(doc2))
          doc2.destroy()
          const um = new Y.UndoManager(ytext, { captureTimeout: 0 })
          try {
            const t0 = performance.now()
            doc.transact(() => {
              for (let i = 0; i < 1000; i++) {
                ytext.insert(ytext.length, 'x', { [`mark_${i}`]: true })
              }
            })
            const elapsed = performance.now() - t0
            assertInvariant(
              elapsed < 500,
              `BUG-COLLAB-02(I3:linearMultiFormat): expected <500ms for O(N+K) scan, got ${elapsed.toFixed(1)}ms`
            )
            um.undo()
            assertInvariant(
              ytext.length === 15000,
              `BUG-COLLAB-02(I3:linearMultiFormat): expected len=15000 after undo, got ${ytext.length}`
            )
          } finally {
            um.destroy()
            doc.destroy()
          }
        }
      }

      // Part J (Audit Round 2 Finding 1 P1): When a remote peer deletes an earlier closer C1 from
      // targetStackItem while an earlier live opener O1 from targetStackItem is active to the left of
      // C1, the effective external state at C1 is O1's pre-tx live format value (NOT null / pre-O1
      // external value). Both single-closer and multi-closer paths must record C2 in m.closers under
      // gc:false and gc:true so undo() preserves disjoint remote formatting.
      const runPartJ = () => {
        for (const gc of [false, true]) {
          for (const multiCloser of [false, true]) {
            // J1 (Reproducer 1A): Plain 'AAABBBCCC' -> A bolds 'AAABBB' (O1+C1) -> B bolds 'CCC'
            // (deletes C1) -> A unbolds 'BBB' within captureTimeout (O2+C2(bold=true)).
            // umA.undo() must preserve B's bold on 'CCC'; umA.redo() must restore 'AAA' bold + 'CCC' bold.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCC')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 6, { bold: true }) // O1(true)@0, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 3, { bold: true }) // deletes C1(null)@6, inserts CB(null)@9
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(3, 3, { bold: null }) // single closer C2(true)@6
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true }) // second closer -> multi-closer forward pass
                    tA.format(3, 3, { bold: null }) // C2(true)@6
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J1,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    opsA.length === 2 &&
                    opsA[0].insert === 'AAABBB' && opsA[0].format === undefined &&
                    opsA[1].insert === 'CCC' && opsA[1].format?.bold === true,
                  `BUG-COLLAB-02(J1:liveOpenerBeforeRemDel,gc=${gc},m=${multiCloser}): undo destroyed Doc B's bold on 'CCC'! opsA=${JSON.stringify(opsA)}`
                )

                umA.redo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const redoOpsA = getTextOps(tA)
                const redoOpsB = getTextOps(tB)
                const redoTail = redoOpsA[redoOpsA.length - 1]
                assertInvariant(
                  deepEqualValues(redoOpsA, redoOpsB) && redoTail.insert === 'CCC' && redoTail.format?.bold === true,
                  `BUG-COLLAB-02(J1:redo,gc=${gc},m=${multiCloser}): redo diverged! opsA=${JSON.stringify(redoOpsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J1:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J1:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J2 (Reproducer 1B): Pre-existing live external F_ext(bold=true) on '000AAABBBCCC' ->
            // A unbolds 'AAABBB' (O1(null)@3 + C1(true)@9) -> B unbolds 'CCC' (deletes C1 + F_end) ->
            // A re-bolds either 'BBB' (O1 stays live) or 'AAABBB' (deletes O1 in Tx 3!) within captureTimeout.
            // umA.undo() must restore '000AAABBB' bold while keeping Doc B's unbold on 'CCC'.
            for (const fullRebold of [false, true]) {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '000AAABBBCCC', { bold: true })
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 6, { bold: null }) // F_ext(true) stays LIVE; O1(null)@3, C1(true)@9
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(9, 3, { bold: null }) // deletes C1(true)@9 and F_end(null)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                const reboldStart = fullRebold ? 3 : 6
                const reboldLen = fullRebold ? 6 : 3
                if (!multiCloser) {
                  tA.format(reboldStart, reboldLen, { bold: true }) // C2(null)@9
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true }) // second closer -> multi-closer forward pass
                    tA.format(reboldStart, reboldLen, { bold: true }) // C2(null)@9
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J2,gc=${gc},m=${multiCloser},full=${fullRebold}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    opsA.length === 2 &&
                    opsA[0].insert === '000AAABBB' && opsA[0].format?.bold === true &&
                    opsA[1].insert === 'CCC' && opsA[1].format === undefined,
                  `BUG-COLLAB-02(J2:preExtLiveOpener,gc=${gc},m=${multiCloser},full=${fullRebold}): undo wiped Doc B's unbold on 'CCC'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J2:A:gc=${gc}:m=${multiCloser}:f=${fullRebold}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J2:B:gc=${gc}:m=${multiCloser}:f=${fullRebold}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J3 (Audit R3 Finding 1 P1): Doc A TX1 formats 'AAA' red (O1+C1) -> Doc B formats
            // 'BBBCCC' red (deletes C1 while O1(red) is live; Doc B NEVER sets 'blue') ->
            // Doc A TX2 (same captureTimeout) formats 'AAABBB' blue (deletes O1, inserts O2(blue)+C2(red)) ->
            // Doc A TX3 (same captureTimeout) formats 'BB' green (inserts O3(green)+C3(blue) right of C1).
            // umA.undo() MUST delete C3(blue) and must NOT leak Doc A's undone 'blue' onto 'B'!
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 3, { color: 'red' }) // TX1: O1(red)@0, C1(null)@3
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(3, 6, { color: 'red' }) // B deletes C1 while O1(red) is live, inserts C_B(null)@9
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(0, 6, { color: 'blue' }) // TX2: deletes O1(red), inserts O2(blue)@0, C2(red)@6
                if (!multiCloser) {
                  tA.format(3, 2, { color: 'green' }) // TX3 single-closer: O3(green)@3, C3(blue)@5
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true }) // second closer -> multi-closer forward pass
                    tA.format(3, 2, { color: 'green' }) // O3(green)@3, C3(blue)@5
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J3,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const leakedBlue = opsA.some(op => op.format?.color === 'blue')
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    !leakedBlue &&
                    opsA.length === 3 &&
                    opsA[0].insert === 'AAABBB' && opsA[0].format === undefined &&
                    opsA[1].insert === 'CCC' && opsA[1].format?.color === 'red' &&
                    opsA[2].insert === 'DDD' && opsA[2].format === undefined,
                  `BUG-COLLAB-02(J3:noBlueLeak,gc=${gc},m=${multiCloser}): undo leaked undone 'blue' format! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J3:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J3:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J4 (Audit R3 Finding 1 positive control): Doc A TX1 formats 'AAA' red (O1+C1) ->
            // Doc A TX2 (same captureTimeout) formats 'AAA' blue (replaces O1 with O2(blue), reusing C1) ->
            // sync -> Doc B formats 'BBBCCC' blue (deletes C1 AFTER O2(blue) is live, genuinely adopting 'blue') ->
            // Doc A TX3 formats 'BB' green (inserts O3(green)+C3(blue) right of C1).
            // umA.undo() MUST protect C3(blue) so Doc B's 'blue' on 'BCCC' is preserved!
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 3, { color: 'red' }) // TX1: O1(red)@0, C1(null)@3
                tA.format(0, 3, { color: 'blue' }) // TX2: replaces O1 with O2(blue), reuses C1(null)@3
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(3, 6, { color: 'blue' }) // B deletes C1 AFTER O2(blue) is live -> adopts 'blue'
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(3, 2, { color: 'green' }) // TX3 single-closer: O3(green)@3, C3(blue)@5
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(3, 2, { color: 'green' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J4,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    opsA.length === 3 &&
                    opsA[0].insert === 'AAABB' && opsA[0].format === undefined &&
                    opsA[1].insert === 'BCCC' && opsA[1].format?.color === 'blue' &&
                    opsA[2].insert === 'DDD' && opsA[2].format === undefined,
                  `BUG-COLLAB-02(J4:adoptedBluePreserved,gc=${gc},m=${multiCloser}): undo wiped Doc B's adopted 'blue' on 'BCCC'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J4:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J4:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J5 (DiffReviewer Reproducer A): Remote format overwrite left of remotely deleted closer C1
            // (both between O1 and C1, and deleting O1 from index 0) must refresh recorded adoptedVal
            // so a subsequent TX2 closer C2(yellow) is classified & protected when Doc B inserts inside TX2.
            for (const deleteO1 of [false, true]) {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 6, { color: 'red' }) // O1(red)@0, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 3, { color: 'red' }) // Remote Tx 1: deletes C1@6, inserts C_B1(null)@9
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!deleteO1) {
                  tB.format(3, 6, { color: 'yellow' }) // Remote Tx 2a: O_B2(yellow)@3 between O1 and C1
                } else {
                  tB.format(0, 9, { color: 'yellow' }) // Remote Tx 2b: deletes O1(red), inserts O_B2(yellow)@0
                }
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(6, 2, { color: 'green' }) // TX2: O2(green)@6, C2(yellow)@8
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(6, 2, { color: 'green' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J5,gc=${gc},m=${multiCloser},dO1=${deleteO1}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.insert(7, 'X') // Plain insert inside 'CC' -> emits CF_B3(null) 'X' CF_B4(green) before C2(yellow)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                // The trailing 'C' (originally index 8..9, right of C2(yellow)) MUST stay 'yellow', never leak 'green'
                const tailC = opsA.find(op => op.insert.includes('C') && op.format?.color === 'yellow')
                const leakedGreenOnTail = opsA[opsA.length - 2]?.format?.color === 'green'
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    tailC !== undefined &&
                    !leakedGreenOnTail &&
                    opsA[opsA.length - 1].insert === 'DDD' && opsA[opsA.length - 1].format === undefined,
                  `BUG-COLLAB-02(J5:remoteOverwriteRefresh,gc=${gc},m=${multiCloser},dO1=${deleteO1}): undo leaked 'green' onto Doc B's 'yellow' tail! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J5:A:gc=${gc}:m=${multiCloser}:dO1=${deleteO1}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J5:B:gc=${gc}:m=${multiCloser}:dO1=${deleteO1}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J6 (DiffReviewer Reproducer B): Remote unformat (color: null) deleting O1 after C1 was
            // remotely deleted must refresh adoptedVal to null so TX2's C2(null) is protected on undo()
            // and never leaks 'green' to EOF.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 6, { color: 'red' }) // O1(red)@0, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 3, { color: 'red' }) // Remote Tx 1: deletes C1@6, inserts C_B1(null)@9
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tB.format(0, 9, { color: null }) // Remote Tx 2: unformats all to plain (deletes O1 & C_B1)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(6, 2, { color: 'green' }) // TX2: O2(green)@6, C2(null)@8
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(6, 2, { color: 'green' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J6,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.insert(7, 'X')
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const tailOp = opsA[opsA.length - 1]
                assertInvariant(
                  deepEqualValues(opsA, opsB) &&
                    tailOp.insert === 'CDDD' && tailOp.format === undefined,
                  `BUG-COLLAB-02(J6:remoteUnformatRefresh,gc=${gc},m=${multiCloser}): undo leaked 'green' onto 'CDDD' to EOF! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J6:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J6:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J7 (J3 + unrelated remote format edit after TX2): An unrelated remote format transaction
            // arriving after TX2 replaced O1(red) with O2(blue) must NOT poison C1's recorded 'red'
            // with TX2's local O2(blue) -> undo() still must not leak 'blue'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(0, 3, { color: 'red' }) // TX1: O1(red)@0, C1(null)@3
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(3, 6, { color: 'red' }) // Remote Tx 1: deletes C1 while O1(red) is live
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(0, 6, { color: 'blue' }) // TX2: deletes O1(red), inserts O2(blue)@0, C2(red)@6
                tB.format(9, 3, { underline: true }) // Unrelated remote format edit on 'DDD'
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(3, 2, { color: 'green' }) // TX3: O3(green)@3, C3(blue)@5
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(3, 2, { color: 'green' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J7,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const leakedBlue = opsA.some(op => op.format?.color === 'blue')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !leakedBlue,
                  `BUG-COLLAB-02(J7:unrelatedRemoteNoBlueLeak,gc=${gc},m=${multiCloser}): unrelated remote format poisoned C1 and leaked 'blue'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J7:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J7:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J8 (DiffReviewer Re-Review P1): Remote same-key unformat strictly to the LEFT of a
            // still-live local topStackItem opener (O3(red)@6) must NOT corrupt C1's recorded 'red'
            // to null -> TX3's C4(red)@12 stays protected and preserves Doc B's 'red' on 'CCC'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '000', { color: 'purple' })
              tA.insert(3, '111AAABBBCCCDDD')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(6, 3, { color: 'red' }) // TX1: O1(red)@6, C1(null)@9
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(9, 6, { color: 'red' }) // Remote Tx 1: deletes C1@9, inserts C_B1(null)@15
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                // TX2 (offline from B's Remote Tx 2): replaces O1(red) leaving live O3(red)@6 in ST1.inserts
                tA.format(6, 9, { color: 'blue' })
                tA.format(6, 9, { color: 'red' })
                // Remote Tx 2 (offline from TX2): unformats only '000' (strictly left of '111' and O3(red)@6)
                tB.format(0, 3, { color: null })
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(9, 3, { color: 'green' }) // TX3: O4(green)@9, C4(red)@12
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(9, 3, { color: 'green' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J8,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const redC = opsA.find(op => op.insert === 'CCC' && op.format?.color === 'red')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && redC !== undefined,
                  `BUG-COLLAB-02(J8:remoteLeftOfLiveLocalOpener,gc=${gc},m=${multiCloser}): undo wiped Doc B's 'red' on 'CCC'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J8:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J8:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J9 (Audit R4 Finding 1A P1): Disjoint remote prefix format strictly left of a live
            // local barrier (C2(red)@5) must NOT corrupt C1's recorded 'red' via line 658 insertSet
            // check -> TX3's C3(red)@7 stays protected and preserves Doc B's 'red' on '7'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: '345' red -> O1(red)@3, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 2, { color: 'red' }) // R1: '67' red -> deletes C1@6, inserts C_B1(null)@8
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(3, 2, { color: 'blue' }) // TX2: '34' blue, C2(red)@5 shields '567'
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(0, 2, { color: 'green' }) // R2: disjoint prefix '01' green (left of C2@5)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(5, 2, { color: 'purple' }) // TX3: '56' purple -> O3(purple)@5, C3(red)@7
                } else {
                  docA.transact(() => {
                    tA.format(8, 1, { italic: true })
                    tA.format(5, 2, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J9,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const red7 = opsA.find(op => op.insert === '7' && op.format?.color === 'red')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && red7 !== undefined,
                  `BUG-COLLAB-02(J9:disjointRemoteLeftOfBarrier,gc=${gc},m=${multiCloser}): undo destroyed Doc B's 'red' on '7'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J9:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J9:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J10 (Audit R4 Finding 1B P1): Remote unformat deleting old opener O1 strictly left of
            // a live local barrier (C2(red)@5) must NOT wipe C1's recorded 'red' via pre-initialized
            // openerDeletedNow -> TX3's C3(red)@7 stays protected and preserves Doc B's 'red' on '7'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: '345' red -> O1(red)@3, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 2, { color: 'red' }) // R1: '67' red -> deletes C1@6, rec={val:'red', opener:O1}
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(4, 1, { color: 'blue' }) // TX2: '4' blue -> '3' stays via O1, '567' shielded by live C2(red)@5
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(3, 2, { color: null }) // R2: unformats '34' (deletes O1 & O2 left of live C2(red)@5)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(5, 2, { color: 'purple' }) // TX3: '56' purple -> O3(purple)@5, C3(red)@7
                } else {
                  docA.transact(() => {
                    tA.format(8, 1, { italic: true })
                    tA.format(5, 2, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J10,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const red7 = opsA.find(op => op.insert === '7' && op.format?.color === 'red')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && red7 !== undefined,
                  `BUG-COLLAB-02(J10:openerDeletedLeftOfBarrier,gc=${gc},m=${multiCloser}): undo destroyed Doc B's 'red' on '7'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J10:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J10:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J11 (Audit R4 Finding 2 P1): Remote plain-text delete coalescing two same-StackItem
            // red spans (deleting C1(null) and O2(red) via cleanupFormattingGap with zero remote
            // formats) must NOT register C1 as remote format adoption -> undo leaves text 100% plain.
            // Negative control J11b: remote format(6, 1, { color: 'red' }) on live '6' MUST still
            // register adoption and preserve Doc B's 'red' on '6' after undo.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: '345' red -> O1(red)@3, C1(null)@6
                tA.format(7, 2, { color: 'red' }) // TX2 (same S1): '78' red -> O2(red)@7, C2(null)@9
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.delete(6, 1) // R1: pure text delete of '6' -> cleanupFormattingGap deletes C1 & O2
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(3, 4, { color: 'blue' }) // TX3: '3457' blue -> O3(blue)@3, C3(red)@7
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(3, 4, { color: 'blue' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J11,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const hasGhostColor = opsA.some(op => op.format?.color !== undefined)
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !hasGhostColor && tA.toString() === '012345789',
                  `BUG-COLLAB-02(J11:coalescedSpansNoGhost,gc=${gc},m=${multiCloser}): undo left ghost color after plain-text delete! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J11:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J11:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }

              // Negative control J11b: Doc B formats live '6' red (NOT deleting '6') -> '6' MUST stay red on undo!
              const docA2 = new Y.Doc({ gc })
              docA2.clientID = 1
              const docB2 = new Y.Doc({ gc })
              docB2.clientID = 2
              const tA2 = docA2.get('t')
              const tB2 = docB2.get('t')
              tA2.insert(0, '0123456789')
              Y.applyUpdate(docB2, Y.encodeStateAsUpdate(docA2), 'remote')
              const umA2 = new Y.UndoManager(tA2, { captureTimeout: 500 })
              try {
                tA2.format(3, 3, { color: 'red' })
                tA2.format(7, 2, { color: 'red' })
                Y.applyUpdate(docB2, Y.encodeStateAsUpdate(docA2), 'remote')
                tB2.format(6, 1, { color: 'red' }) // Live '6' formatted red -> deletes C1 & O2 across live '6'
                Y.applyUpdate(docA2, Y.encodeStateAsUpdate(docB2), 'remote')
                tA2.format(3, 3, { color: 'blue' }) // '345' blue -> C3(red) before live '6'
                Y.applyUpdate(docB2, Y.encodeStateAsUpdate(docA2), 'remote')

                umA2.undo()
                Y.applyUpdate(docB2, Y.encodeStateAsUpdate(docA2), 'remote')
                const opsA2 = getTextOps(tA2)
                const opsB2 = getTextOps(tB2)
                const red6 = opsA2.find(op => op.insert.includes('6') && op.format?.color === 'red')
                assertInvariant(
                  deepEqualValues(opsA2, opsB2) && red6 !== undefined,
                  `BUG-COLLAB-02(J11b:liveSpanAdoptionControl,gc=${gc},m=${multiCloser}): undo lost Doc B's red on live '6'! opsA2=${JSON.stringify(opsA2)}`
                )
                verifyDocInvariants(docA2, { expectNoPending: true, label: `BUG-COLLAB-02:J11b:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB2, { expectNoPending: true, label: `BUG-COLLAB-02:J11b:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA2.destroy()
                docA2.destroy()
                docB2.destroy()
              }
            }

            // J12 (DiffReviewer Blocking Reproducer A): Pure plain-text remote delete between live
            // local non-closer O2(blue)@3 and C1(del)@6 (deleting local O_g/C_g via cleanup) must
            // NOT poison rec[C1] with local non-closer O2's 'blue' -> undo must leave zero ghost 'blue'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: O1(red)@3, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 3, { color: 'red' }) // R1: '678' red -> deletes C1, rec[C1]={val:'red',opener:O1}
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(3, 5, { color: 'blue' }) // TX2: O2(blue)@3 (local non-closer), C2(red)@8
                tA.format(4, 1, { color: 'green' }) // local O_g(green)@4, C_g(blue)@5
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.delete(4, 1) // R2: pure text delete of '4' -> deletes local O_g & C_g
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(4, 2, { color: 'purple' }) // TX3: '56' purple -> O3(purple)@4, C3(blue)@6
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(4, 2, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J12,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const leakedBlue = opsA.some(op => op.format?.color === 'blue')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !leakedBlue,
                  `BUG-COLLAB-02(J12:localNonCloserPoisonDelete,gc=${gc},m=${multiCloser}): undo leaked ghost 'blue'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J12:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J12:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J13 (DiffReviewer Blocking Reproducer B): Remote format inserting external C_B2(blue)
            // between local non-closer O2(blue) and C1, followed by remote deletion of C_B2 (rec.opener),
            // must walk past live local non-closer O2(blue) and reset rec[C1] to null (not 'blue') ->
            // undo must leave zero ghost 'blue'.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: O1(red)@3, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 3, { color: 'red' }) // R1: deletes C1, rec[C1]={val:'red',opener:O1}
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(3, 5, { color: 'blue' }) // TX2: O2(blue)@3 (local non-closer), C2(red)@8
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(4, 1, { color: 'green' }) // R2: inserts external O_B2(green)@4, C_B2(blue)@5
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tB.delete(4, 1) // R3: deletes '4', O_B2 & C_B2 (rec.opener)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(4, 2, { color: 'purple' }) // TX3: '56' purple -> C3(blue) before '7'
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(4, 2, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J13,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const leakedBlue = opsA.some(op => op.format?.color === 'blue')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !leakedBlue,
                  `BUG-COLLAB-02(J13:externalOpenerDeletedWalkPastLocal,gc=${gc},m=${multiCloser}): undo leaked ghost 'blue'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J13:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J13:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J14 (Audit R4b Finding 1 P1): When refreshRemoteDeletedClosers walks past a live local
            // non-closer (O2(blue)), it must respect external closers in topStackItem.deletes (E1(null),
            // which undo() will redo) instead of falling through to earlier live prefix E0(green).
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              tA.format(0, 2, { color: 'green' }) // Pre-existing [E0: green] '01' [E1: null] '23456789'
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(4, 2, { color: 'red' }) // TX1: '45' red -> O1(red)@4, C1(null)@6
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 2, { color: 'red' }) // R1: '67' red -> deletes C1, rec[C1]={val:'red',opener:O1}
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(2, 2, { color: 'blue' }) // TX2: deletes E1(null) into S1.deletes, inserts O2(blue), C2(null)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(4, 4, { color: 'blue' }) // R2: deletes C2(null) & O1(red) -> refresh walks left past O2
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(4, 4, { color: 'green' }) // TX3: '4567' green -> O3(green)@4, C3(blue)@8
                if (!multiCloser) {
                  tA.format(4, 3, { color: 'purple' }) // TX4: '456' purple -> O4(purple)@4, C4(green)@7
                } else {
                  docA.transact(() => {
                    tA.format(8, 1, { italic: true })
                    tA.format(4, 3, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J14,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const ghostGreen7 = opsA.some(op => op.insert.includes('7') && op.format?.color === 'green')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !ghostGreen7,
                  `BUG-COLLAB-02(J14:deletedExternalCloserBarrier,gc=${gc},m=${multiCloser}): undo leaked ghost 'green' onto '7'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J14:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J14:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J15 (Audit R4b Finding 2 P1): Remote plain-text delete of both separator AND second
            // local span ('678') deletes C1(null) & O2(red) while leaving C2(null) live to the right
            // of O2 -> recordRemoteDeletedClosers must break immediately upon matching O2 so C2(null)
            // does not negate coalescing detection and leave ghost 'red' on '9' after undo.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(3, 3, { color: 'red' }) // TX1: '345' red -> O1(red), C1(null)
                tA.format(7, 2, { color: 'red' }) // TX2: '78' red -> O2(red), C2(null)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.delete(6, 3) // R1: deletes '678' -> cleanup deletes C1 & O2, keeps C2(null) live before '9'
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(3, 3, { color: 'blue' }) // TX3: '345' blue -> inserts C3(red) right before C2(null)
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(3, 3, { color: 'blue' })
                  })
                }
                tA.format(6, 1, { color: 'red' }) // TX4: '9' red -> reuses C3(red), deletes C2(null)
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J15,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const hasGhostColor = opsA.some(op => op.format?.color !== undefined)
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !hasGhostColor && tA.toString() === '0123459',
                  `BUG-COLLAB-02(J15:coalescedBreakBeforeLiveC2,gc=${gc},m=${multiCloser}): undo left ghost color on '9'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J15:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J15:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J16 (Audit R4c Finding 1 P1): When remote peer overwrites O2(blue) to the LEFT of E1(null, del by TX2)
            // in either a single tx (R2) or two split txs (R2 then R3) — inserting O_B2(yellow) or extending pre-existing
            // E0(green) across '234567' — no live local non-closer remains between C1 and O_B2/E0, so E1 in
            // topStackItem.deletes must NOT shadow O_B2 / extended E0 -> undo preserves Doc B's untouched color on '7'.
            for (const splitTx of [false, true]) {
              for (const variant of ['yellow', 'yellowLocalC2', 'extendGreen']) {
                const docA = new Y.Doc({ gc })
                docA.clientID = 1
                const docB = new Y.Doc({ gc })
                docB.clientID = 2
                const tA = docA.get('t')
                const tB = docB.get('t')
                tA.insert(0, '0123456789')
                tA.format(0, 2, { color: 'green' }) // [E0: green] '01' [E1: null] '23456789'
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
                try {
                  tA.format(4, 2, { color: 'red' }) // TX1: '45' red
                  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                  tB.format(6, 2, { color: 'red' }) // R1: '67' red -> deletes C1
                  Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                  if (variant === 'yellowLocalC2') {
                    tA.format(2, 3, { color: 'blue' }) // TX2: deletes E1 & O1, inserts O2(blue)@2 and local non-closer C2(red)@5
                  } else {
                    tA.format(2, 2, { color: 'blue' }) // TX2: deletes E1, inserts O2(blue)@2 and closer C2(null)@4
                  }
                  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                  const expectedColor = variant === 'extendGreen' ? 'green' : 'yellow'
                  if (!splitTx) {
                    tB.format(2, 6, { color: expectedColor }) // R2: single tx deleting O2 left of E1
                    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                  } else {
                    tB.format(2, 2, { color: expectedColor }) // R2: deletes O2 and inserts O_B2 / extends E0
                    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                    tB.format(4, 4, { color: expectedColor }) // R3: deletes O1/C2 without re-inserting O_B2 or deleting O2
                    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                  }
                  if (!multiCloser) {
                    tA.format(4, 3, { color: 'purple' }) // TX3: '456' purple -> inserts C3(expectedColor) before '7'
                  } else {
                    docA.transact(() => {
                      tA.format(8, 1, { italic: true })
                      tA.format(4, 3, { color: 'purple' })
                    })
                  }
                  assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J16:${variant},split=${splitTx},gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                  umA.undo()
                  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                  const opsA = getTextOps(tA)
                  const opsB = getTextOps(tB)
                  const kept7 = opsA.some(op => op.insert.includes('7') && op.format?.color === expectedColor)
                  assertInvariant(
                    deepEqualValues(opsA, opsB) && kept7,
                    `BUG-COLLAB-02(J16:${variant},split=${splitTx},gc=${gc},m=${multiCloser}): undo destroyed Doc B's '${expectedColor}' on '7'! opsA=${JSON.stringify(opsA)}`
                  )
                  verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J16:${variant}:split=${splitTx}:A:gc=${gc}:m=${multiCloser}` })
                  verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J16:${variant}:split=${splitTx}:B:gc=${gc}:m=${multiCloser}` })
                } finally {
                  umA.destroy()
                  docA.destroy()
                  docB.destroy()
                }
              }
            }

            // J17 (Audit R4c companion invariants for sawLiveLocalNonCloser):
            // (a) Ordering B: live local O2(blue) to the RIGHT of E1(null, del by TX2a) must still honor E1
            //     so E0(green) does not leak onto '7' when R2 extends O2(blue).
            // (b) Explicit remote unformat to null across E1(green, del by TX2) with no live opener left
            //     of C1 (cur === null, sawLiveLocalNonCloser === false) must preserve Doc B's null on '7'.
            {
              // (a) Ordering B
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              tA.format(0, 2, { color: 'green' })
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(4, 2, { color: 'red' })
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 2, { color: 'red' })
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(2, 2, { color: 'green' }) // TX2a: deletes E1(null)
                tA.format(3, 1, { color: 'blue' }) // TX2b: live local O2(blue) RIGHT of deleted E1(null)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(4, 4, { color: 'blue' }) // R2: extends live O2(blue) across '4567'
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(4, 4, { color: 'green' })
                if (!multiCloser) {
                  tA.format(4, 3, { color: 'purple' })
                } else {
                  docA.transact(() => {
                    tA.format(8, 1, { italic: true })
                    tA.format(4, 3, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J17:orderingB,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const ghostGreen7 = opsA.some(op => op.insert.includes('7') && op.format?.color === 'green')
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !ghostGreen7,
                  `BUG-COLLAB-02(J17:orderingB,gc=${gc},m=${multiCloser}): undo leaked ghost 'green' onto '7'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J17:orderingB:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J17:orderingB:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }
            {
              // (b) Explicit remote unformat to null across E1(green, del by TX2)
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, '0123456789')
              tA.format(0, 2, { color: 'blue' })
              tA.format(2, 8, { color: 'green' })
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(4, 2, { color: 'red' })
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(6, 2, { color: 'red' })
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                tA.format(0, 4, { color: null }) // TX2: deletes E0(blue) & E1(green) into topStackItem.deletes
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                tB.format(4, 4, { color: null }) // R2: unformats '4567' to null (cur walks to null)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote')
                if (!multiCloser) {
                  tA.format(4, 3, { color: 'purple' })
                } else {
                  docA.transact(() => {
                    tA.format(8, 1, { italic: true })
                    tA.format(4, 3, { color: 'purple' })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J17:unformatNull,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const keptNull7 = opsA.some(op => op.insert.includes('7') && op.format?.color === undefined)
                assertInvariant(
                  deepEqualValues(opsA, opsB) && keptNull7,
                  `BUG-COLLAB-02(J17:unformatNull,gc=${gc},m=${multiCloser}): undo overwrote Doc B's null on '7'! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J17:unformatNull:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J17:unformatNull:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J18 (Audit R5 Finding 2 P1): Concurrent remote plain-text delete ('c') between two
            // same-StackItem bold spans triggers cleanupContextlessFormattingGap, which deletes Closer1
            // while keeping Opener2(bold:true) ALIVE. recordRemoteDeletedClosers must recognize live
            // same-StackItem openers with equal format value as coalescing (not remote adoption) so
            // subsequent unbold + undo leaves 'abdef' completely unformatted with canUndo() === false.
            {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'abcdef')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(1, 1, { bold: true }) // 'b' bold
                tA.format(3, 2, { bold: true }) // 'de' bold (same StackItem S1)
                // Concurrently Doc B deletes plain 'c' (Doc B never touches bold)
                const svBeforeB = Y.encodeStateVector(docB)
                tB.delete(2, 1)
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB, svBeforeB), 'remote')
                if (!multiCloser) {
                  tA.format(2, 1, { bold: null }) // unbold 'd' (merged into S1)
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(2, 1, { bold: null })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J18,gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const hasBold = opsA.some(op => op.format?.bold !== undefined)
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !hasBold && tA.toString() === 'abdef' && !umA.canUndo(),
                  `BUG-COLLAB-02(J18:contextlessLiveCoalesce,gc=${gc},m=${multiCloser}): undo left stuck bold! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J18:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J18:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }

            // J18b (DiffReviewer blocking finding on J18): Distinct-value adjacent same-StackItem spans
            // ('b' red, 'de' blue) separated by plain 'c' — a pure remote plain-text delete of 'c' (both
            // sequential cleanupFormattingGap and concurrent cleanupContextlessFormattingGap) deletes C1
            // while keeping live O2(blue). Any live same-StackItem non-closer opener across zero live
            // countable items is pure gap cleanup (zero characters exposed to 'red'), so TX3+TX4+undo
            // must NOT leave ghost 'red' on 'e'.
            for (const concurrent of [false, true]) {
              const docA = new Y.Doc({ gc })
              docA.clientID = 1
              const docB = new Y.Doc({ gc })
              docB.clientID = 2
              const tA = docA.get('t')
              const tB = docB.get('t')
              tA.insert(0, 'abcdef')
              Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
              const umA = new Y.UndoManager(tA, { captureTimeout: 500 })
              try {
                tA.format(1, 1, { color: 'red' }) // O1(red), C1(null)
                tA.format(3, 2, { color: 'blue' }) // O2(blue), C2(null)
                if (!concurrent) {
                  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                }
                const svBeforeB = Y.encodeStateVector(docB)
                tB.delete(2, 1) // pure plain-text delete of 'c'
                Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB, svBeforeB), 'remote')
                tA.format(2, 2, { color: 'red' }) // TX3: 'de' red (deletes O2(blue))
                if (!multiCloser) {
                  tA.format(2, 1, { color: null }) // TX4: unformat 'd' -> inserts C3(red) before 'e'
                } else {
                  docA.transact(() => {
                    tA.format(0, 1, { italic: true })
                    tA.format(2, 1, { color: null })
                  })
                }
                assertInvariant(umA.undoStack.length === 1, `BUG-COLLAB-02(J18b:conc=${concurrent},gc=${gc},m=${multiCloser}): expected 1 merged StackItem`)
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')

                umA.undo()
                Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote')
                const opsA = getTextOps(tA)
                const opsB = getTextOps(tB)
                const hasColor = opsA.some(op => op.format?.color !== undefined)
                assertInvariant(
                  deepEqualValues(opsA, opsB) && !hasColor && tA.toString() === 'abdef' && !umA.canUndo(),
                  `BUG-COLLAB-02(J18b:conc=${concurrent},gc=${gc},m=${multiCloser}): undo left ghost color! opsA=${JSON.stringify(opsA)}`
                )
                verifyDocInvariants(docA, { expectNoPending: true, label: `BUG-COLLAB-02:J18b:conc=${concurrent}:A:gc=${gc}:m=${multiCloser}` })
                verifyDocInvariants(docB, { expectNoPending: true, label: `BUG-COLLAB-02:J18b:conc=${concurrent}:B:gc=${gc}:m=${multiCloser}` })
              } finally {
                umA.destroy()
                docA.destroy()
                docB.destroy()
              }
            }
          }
        }
      }

      runPartA()
      runPartB()
      runPartC()
      runPartD()
      runPartE()
      runPartF()
      runPartG()
      runPartH()
      runPartI()
      runPartJ()
    }
  },
  {
    id: 'BUG-AUDIT-08A-COLDLOAD-SKIP-SPLICE',
    title: 'integrateStructs cold-load Skip-splice storm, soft catch-up edge cases, IdRanges.add sorted, and _insertedTypes',
    targetPr: 'AUDIT-08a',
    run: () => {
      /**
       * Helper: encode an array of `{ client, structs }` entries into a V2 update.
       *
       * @param {Array<{ client: number, structs: Array<Y.Item | Y.GC | Y.Skip> }>} entries
       * @return {Uint8Array<ArrayBuffer>}
       */
      const encodeClientsV2 = entries => {
        const enc = new Y.UpdateEncoderV2()
        encoding.writeVarUint(enc.restEncoder, entries.length)
        for (let e = 0; e < entries.length; e++) {
          const { client, structs } = entries[e]
          encoding.writeVarUint(enc.restEncoder, structs.length)
          enc.writeClient(client)
          encoding.writeVarUint(enc.restEncoder, structs[0].id.clock)
          for (let i = 0; i < structs.length; i++) {
            structs[i].write(enc, 0, 0)
          }
        }
        encoding.writeVarUint(enc.restEncoder, 0) // empty deleteSet
        return enc.toUint8Array()
      }

      // Part A: Pattern A (~50B V2 reverse cross-client deps, N=15,000) + realistic 2-client cold load
      // must integrate with ZERO Skip allocations / ZERO Skip-splices and complete fast.
      {
        const N = 15000
        const enc = new Y.UpdateEncoderV2()
        encoding.writeVarUint(enc.restEncoder, 2) // 2 clients: 2 and 1
        // Client 2: N ContentDeleted(1) items referencing 1:(N-1), 1:(N-2), ..., 1:0
        encoding.writeVarUint(enc.restEncoder, N)
        enc.writeClient(2)
        encoding.writeVarUint(enc.restEncoder, 0)
        for (let i = 0; i < N; i++) {
          enc.writeInfo(1 | 0x80) // ContentDeleted with origin
          enc.writeLeftID(Y.createID(1, N - 1 - i))
          enc.writeLen(1)
        }
        // Client 1: N independent GC(1) structs at clocks 0..N-1 (~55B total V2 payload!)
        encoding.writeVarUint(enc.restEncoder, N)
        enc.writeClient(1)
        encoding.writeVarUint(enc.restEncoder, 0)
        for (let i = 0; i < N; i++) {
          enc.writeInfo(0) // GC
          enc.writeLen(1)
        }
        encoding.writeVarUint(enc.restEncoder, 0)
        const u2 = enc.toUint8Array()

        const doc = new Y.Doc({ gc: false })
        try {
          let skipAdds = 0
          const origAdd = doc.store.add.bind(doc.store)
          /** @param {any} s */
          doc.store.add = s => {
            if (s.ref === 10) skipAdds++
            return origAdd(s)
          }
          const t0 = performance.now()
          Y.applyUpdateV2(doc, u2)
          const elapsed = performance.now() - t0
          assertInvariant(
            skipAdds === 0,
            `BUG-AUDIT-08A(A1:patternA): expected 0 Skip allocations via soft catch-up, got ${skipAdds} (${elapsed.toFixed(1)}ms)`
          )
          assertInvariant(
            elapsed < 500,
            `BUG-AUDIT-08A(A1:patternA): expected <500ms for N=${N}, got ${elapsed.toFixed(1)}ms`
          )
          assertInvariant(
            doc.store.skips.isEmpty() && doc.store.pendingStructs === null,
            'BUG-AUDIT-08A(A1:patternA): expected empty skips & no pendingStructs'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-08A:A1' })
        } finally {
          doc.destroy()
        }

        // A2: Realistic 2-client cold load where high clientID references late clocks of low clientID
        const srcA = new Y.Doc({ gc: false })
        srcA.clientID = 10
        const srcB = new Y.Doc({ gc: false })
        srcB.clientID = 20
        try {
          const mapA = srcA.get('m')
          for (let i = 0; i < 400; i++) {
            mapA.setAttr(`k${i}`, i)
          }
          Y.applyUpdate(srcB, Y.encodeStateAsUpdate(srcA))
          // High client 20 overwrites late keys in reverse order -> depends on 10:399, 10:398, ...
          const mapB = srcB.get('m')
          for (let i = 399; i >= 200; i--) {
            mapB.setAttr(`k${i}`, i + 1000)
          }
          const fullUpdate = Y.encodeStateAsUpdateV2(srcB)
          const cold = new Y.Doc({ gc: false })
          try {
            let skipAdds = 0
            const origAdd = cold.store.add.bind(cold.store)
            /** @param {any} s */
            cold.store.add = s => {
              if (s.ref === 10) skipAdds++
              return origAdd(s)
            }
            Y.applyUpdateV2(cold, fullUpdate)
            assertInvariant(
              skipAdds === 0,
              `BUG-AUDIT-08A(A2:realisticColdLoad): expected 0 Skip allocations, got ${skipAdds}`
            )
            assertInvariant(
              equalBytes(Y.encodeStateAsUpdate(cold), Y.encodeStateAsUpdate(srcB)),
              'BUG-AUDIT-08A(A2:realisticColdLoad): state diverged from source doc'
            )
            verifyDocInvariants(cold, { expectNoPending: true, label: 'BUG-AUDIT-08A:A2' })
          } finally {
            cold.destroy()
          }
        } finally {
          srcA.destroy()
          srcB.destroy()
        }
      }

      // Part B: Soft catch-up correctness edge cases (partial update, hard cycle, soft cycles)
      // B1: Partial update where L:10 depends on externally missing X:0, while H:0 depends on L:25
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i <= 25; i++) {
          if (i === 10) {
            lStructs.push(new Y.Item(Y.createID(1, 10), null, Y.createID(99, 0), null, null, null, null, new Y.ContentString('M')))
          } else {
            lStructs.push(new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a')))
          }
        }
        const hStructs = [
          new Y.Item(Y.createID(2, 0), null, Y.createID(1, 25), null, null, null, null, new Y.ContentString('H'))
        ]
        const uPartial = encodeClientsV2([
          { client: 2, structs: hStructs },
          { client: 1, structs: lStructs }
        ])
        const uMissing = encodeClientsV2([
          { client: 99, structs: [new Y.Item(Y.createID(99, 0), null, null, null, null, 't', null, new Y.ContentString('X'))] }
        ])

        const doc = new Y.Doc({ gc: false })
        const ref = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, uPartial)
          const skipIds = doc.store.skips.clients.get(1)?.getIds() || []
          assertInvariant(
            skipIds.length === 1 && skipIds[0].clock === 10 && skipIds[0].len === 1,
            `BUG-AUDIT-08A(B1:partial): expected exact Skip [10,1), got ${JSON.stringify(skipIds)}`
          )
          assertInvariant(
            doc.store.getClock(2) === 1 && doc.store.getClock(1) === 26 && doc.store.pendingStructs !== null && doc.store.pendingStructs.missing.get(99) === 0,
            'BUG-AUDIT-08A(B1:partial): expected H:0 and L:0..9,11..25 integrated and only L:10 pending on 99:0'
          )
          // Now deliver X:0 -> must drain pendingStructs and match reference doc applied in causal order
          Y.applyUpdateV2(doc, uMissing)
          Y.applyUpdateV2(ref, uMissing)
          Y.applyUpdateV2(ref, uPartial)
          assertInvariant(
            doc.store.pendingStructs === null && doc.store.skips.isEmpty(),
            'BUG-AUDIT-08A(B1:resolved): expected pendingStructs=null & skips empty'
          )
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(ref)),
            'BUG-AUDIT-08A(B1:converge): doc diverged from causal reference'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-08A:B1' })
        } finally {
          doc.destroy()
          ref.destroy()
        }
      }

      // B2: Hard causal cycle H:0 -> L:5 -> H:0 with L:0..4 independent
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i < 5; i++) {
          lStructs.push(new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a')))
        }
        lStructs.push(new Y.Item(Y.createID(1, 5), null, Y.createID(2, 0), null, null, null, null, new Y.ContentString('C')))
        const hStructs = [
          new Y.Item(Y.createID(2, 0), null, Y.createID(1, 5), null, null, null, null, new Y.ContentString('D'))
        ]
        const uHardCycle = encodeClientsV2([
          { client: 2, structs: hStructs },
          { client: 1, structs: lStructs }
        ])
        const doc = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, uHardCycle)
          assertInvariant(
            doc.store.getClock(1) === 5 && doc.store.getClock(2) === 0,
            `BUG-AUDIT-08A(B2:hardCycle): expected L:0..4 integrated and L:5/H:0 deferred, got clocks L=${doc.store.getClock(1)}, H=${doc.store.getClock(2)}`
          )
          assertInvariant(
            doc.store.pendingStructs !== null &&
            doc.store.pendingStructs.missing.get(1) === 5 &&
            doc.store.pendingStructs.missing.get(2) === 0,
            `BUG-AUDIT-08A(B2:hardCycle): expected missingSV {1:5, 2:0}, got ${JSON.stringify(Array.from(doc.store.pendingStructs?.missing.entries() || []))}`
          )
          verifyDocInvariants(doc, { expectNoPending: false, label: 'BUG-AUDIT-08A:B2' })
        } finally {
          doc.destroy()
        }
      }

      // B3: Soft cycle L:2 -> H:0 while H:0 -> L:5 (acyclic in hard edges) -> ZERO deferrals!
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i <= 5; i++) {
          if (i === 2) {
            lStructs.push(new Y.Item(Y.createID(1, 2), null, Y.createID(2, 0), null, null, null, null, new Y.ContentString('S')))
          } else {
            lStructs.push(new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a')))
          }
        }
        const hStructs = [
          new Y.Item(Y.createID(2, 0), null, Y.createID(1, 5), null, null, null, null, new Y.ContentString('H'))
        ]
        const uSoftCycle = encodeClientsV2([
          { client: 2, structs: hStructs },
          { client: 1, structs: lStructs }
        ])
        const doc = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, uSoftCycle)
          assertInvariant(
            doc.store.pendingStructs === null && doc.store.skips.isEmpty(),
            'BUG-AUDIT-08A(B3:softCycle): expected 0 deferrals & empty skips'
          )
          assertInvariant(
            doc.store.getClock(1) === 6 && doc.store.getClock(2) === 1 && doc.get('t').toString().length === 7,
            `BUG-AUDIT-08A(B3:softCycle): expected all 7 structs integrated, got len=${doc.get('t').toString().length}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-08A:B3' })
        } finally {
          doc.destroy()
        }
      }

      // B4: Nested 3-client soft cycle (H:0 -> L:5, L:2 -> M:5, M:2 -> L:4; hits inStack.has(cand) in popNext) -> ZERO deferrals!
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i <= 5; i++) {
          lStructs.push(
            i === 2
              ? new Y.Item(Y.createID(1, 2), null, Y.createID(2, 5), null, null, null, null, new Y.ContentString('L'))
              : new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a'))
          )
        }
        /** @type {Array<Y.Item>} */
        const mStructs = []
        for (let i = 0; i <= 5; i++) {
          mStructs.push(
            i === 2
              ? new Y.Item(Y.createID(2, 2), null, Y.createID(1, 4), null, null, null, null, new Y.ContentString('M'))
              : new Y.Item(Y.createID(2, i), null, null, null, null, 't', null, new Y.ContentString('b'))
          )
        }
        const hStructs = [
          new Y.Item(Y.createID(3, 0), null, Y.createID(1, 5), null, null, null, null, new Y.ContentString('H'))
        ]
        const u3 = encodeClientsV2([
          { client: 3, structs: hStructs },
          { client: 2, structs: mStructs },
          { client: 1, structs: lStructs }
        ])
        const doc = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, u3)
          assertInvariant(
            doc.store.pendingStructs === null && doc.store.skips.isEmpty(),
            'BUG-AUDIT-08A(B4:3clientSoftCycle): expected 0 deferrals & empty skips'
          )
          assertInvariant(
            doc.store.getClock(1) === 6 && doc.store.getClock(2) === 6 && doc.store.getClock(3) === 1,
            'BUG-AUDIT-08A(B4:3clientSoftCycle): expected all structs integrated'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-08A:B4' })
        } finally {
          doc.destroy()
        }
      }

      // B5: Same-client soft cycle H:0 -> L:5 -> H:2 (H:1 independent) -> ZERO deferrals!
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i <= 5; i++) {
          lStructs.push(
            i === 5
              ? new Y.Item(Y.createID(1, 5), null, Y.createID(2, 2), null, null, null, null, new Y.ContentString('L'))
              : new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a'))
          )
        }
        const hStructs = [
          new Y.Item(Y.createID(2, 0), null, Y.createID(1, 5), null, null, null, null, new Y.ContentString('H')),
          new Y.Item(Y.createID(2, 1), null, null, null, null, 't', null, new Y.ContentString('i')),
          new Y.Item(Y.createID(2, 2), null, null, null, null, 't', null, new Y.ContentString('j'))
        ]
        const uSameClient = encodeClientsV2([
          { client: 2, structs: hStructs },
          { client: 1, structs: lStructs }
        ])
        const doc = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, uSameClient)
          assertInvariant(
            doc.store.pendingStructs === null && doc.store.skips.isEmpty(),
            'BUG-AUDIT-08A(B5:sameClientSoftCycle): expected 0 deferrals & empty skips'
          )
          assertInvariant(
            doc.store.getClock(1) === 6 && doc.store.getClock(2) === 3 && doc.get('t').toString().length === 9,
            'BUG-AUDIT-08A(B5:sameClientSoftCycle): expected all 9 structs integrated'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-08A:B5' })
        } finally {
          doc.destroy()
        }
      }

      // B6: Nested true hard cycle (L:2 <-> M:5) encountered inside soft catch-up frame (H:0 -> L:5)
      // must unwind soft catch-up cleanly, integrate H:0 + L:0,1,3,4,5 + M:0..4, and defer ONLY L:2 & M:5.
      {
        /** @type {Array<Y.Item>} */
        const lStructs = []
        for (let i = 0; i <= 5; i++) {
          lStructs.push(
            i === 2
              ? new Y.Item(Y.createID(1, 2), null, Y.createID(2, 5), null, null, null, null, new Y.ContentString('C'))
              : new Y.Item(Y.createID(1, i), null, null, null, null, 't', null, new Y.ContentString('a'))
          )
        }
        /** @type {Array<Y.Item>} */
        const mStructs = []
        for (let i = 0; i <= 5; i++) {
          mStructs.push(
            i === 5
              ? new Y.Item(Y.createID(2, 5), null, Y.createID(1, 2), null, null, null, null, new Y.ContentString('D'))
              : new Y.Item(Y.createID(2, i), null, null, null, null, 't', null, new Y.ContentString('b'))
          )
        }
        const hStructs = [
          new Y.Item(Y.createID(3, 0), null, Y.createID(1, 5), null, null, null, null, new Y.ContentString('H'))
        ]
        const uNestedHard = encodeClientsV2([
          { client: 3, structs: hStructs },
          { client: 2, structs: mStructs },
          { client: 1, structs: lStructs }
        ])
        const doc = new Y.Doc({ gc: false })
        try {
          Y.applyUpdateV2(doc, uNestedHard)
          assertInvariant(
            doc.store.getClock(3) === 1 && doc.store.getClock(1) === 6 && doc.store.getClock(2) === 5,
            `BUG-AUDIT-08A(B6:nestedHardCycle): unexpected clocks H=${doc.store.getClock(3)}, L=${doc.store.getClock(1)}, M=${doc.store.getClock(2)}`
          )
          const skipIds = doc.store.skips.clients.get(1)?.getIds() || []
          assertInvariant(
            skipIds.length === 1 && skipIds[0].clock === 2 && skipIds[0].len === 1,
            `BUG-AUDIT-08A(B6:nestedHardCycle): expected exact Skip [2,1) on L, got ${JSON.stringify(skipIds)}`
          )
          assertInvariant(
            doc.store.pendingStructs !== null &&
            doc.store.pendingStructs.missing.get(1) === 2 &&
            doc.store.pendingStructs.missing.get(2) === 5,
            `BUG-AUDIT-08A(B6:nestedHardCycle): expected missingSV {1:2, 2:5}, got ${JSON.stringify(Array.from(doc.store.pendingStructs?.missing.entries() || []))}`
          )
          verifyDocInvariants(doc, { expectNoPending: false, label: 'BUG-AUDIT-08A:B6' })
        } finally {
          doc.destroy()
        }
      }

      // Part C: Ascending disjoint IdSet.add / IdRanges.add preserves sorted === true
      {
        const s = Y.createIdSet()
        for (let i = 0; i < 100; i++) {
          s.add(1, i * 2, 1)
        }
        const ranges = s.clients.get(1)
        assertInvariant(
          ranges !== undefined && ranges.sorted === true,
          `BUG-AUDIT-08A(C1:ascendingDisjoint): expected ranges.sorted === true before getIds(), got ${String(ranges?.sorted)}`
        )
        if (ranges === undefined) throw new Error('unreachable')
        assertInvariant(
          ranges.getIds().length === 100,
          `BUG-AUDIT-08A(C1:ascendingDisjoint): expected 100 ranges, got ${ranges.getIds().length}`
        )
        // Out-of-order add must clear sorted and merge properly on getIds()
        s.add(1, 1, 1)
        assertInvariant(
          ranges.sorted === false,
          'BUG-AUDIT-08A(C2:outOfOrder): expected sorted=false after out-of-order add'
        )
        const merged = ranges.getIds()
        assertInvariant(
          merged.length === 99 && merged[0].clock === 0 && merged[0].len === 3,
          `BUG-AUDIT-08A(C2:outOfOrder): expected merged [0,3), got ${JSON.stringify(merged.slice(0, 2))}`
        )
        // Zero-length add on IdRanges directly must not leak a 0-len entry in getIds()
        ranges.add(1000, 0)
        const afterZero = ranges.getIds()
        assertInvariant(
          afterZero.every(r => r.len > 0),
          'BUG-AUDIT-08A(C3:zeroLen): 0-len range leaked into getIds()'
        )
      }

      // Part D: Transaction._insertedTypes parity with local _prelim flush & remote nested YNode
      {
        const doc1 = new Y.Doc({ gc: false })
        const doc2 = new Y.Doc({ gc: false })
        try {
          const root1 = doc1.get('root')
          let root1Events = 0
          let child1Events = 0
          root1.observe(() => { root1Events++ })

          const child = new Y.Node('box')
          child.insert(0, 'prelim')
          child.setAttr('k', 1)
          child.observe(() => { child1Events++ })

          // Local insert with _prelim flush: child must NOT fire observe in the insert tx
          root1.insert(0, [child])
          assertInvariant(
            root1Events === 1 && child1Events === 0,
            `BUG-AUDIT-08A(D1:localPrelim): expected rootEvents=1, childEvents=0, got root=${root1Events}, child=${child1Events}`
          )
          // Subsequent mutation on already-integrated child MUST fire observe
          child.setAttr('k', 2)
          assertInvariant(
            child1Events === 1,
            `BUG-AUDIT-08A(D2:postInsertMutate): expected childEvents=1, got ${child1Events}`
          )

          // Remote update inserting nested YNode + its children in same tx: only root in transaction.changed
          const root2 = doc2.get('root')
          /** @type {Array<Y.Node<any>>} */
          const changedTypes = []
          doc2.on('afterTransaction', tr => {
            tr.changed.forEach((_, t) => changedTypes.push(t))
          })
          Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1))
          assertInvariant(
            changedTypes.length === 1 && changedTypes[0] === root2,
            `BUG-AUDIT-08A(D3:remoteNested): expected only root2 in transaction.changed, got count=${changedTypes.length}`
          )
          verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-AUDIT-08A:D:doc1' })
          verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-AUDIT-08A:D:doc2' })
        } finally {
          doc1.destroy()
          doc2.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-DIFFRENDERER-REJECT-NO-ACCEPT-LIVE',
    title: 'DiffRenderer.rejectChanges must never silently accept unrelated live pending suggestions into prevDoc (Audit Finding 1 P0)',
    targetPr: 'Audit-F1',
    run: () => {
      // Part A (Reproducer 1A): Rejecting a suggested attr inside a live suggested YNode must NOT
      // accept the parent YNode or its live sibling children into prevDoc (gc: false & true).
      for (const gc of [false, true]) {
        const prevDoc = new Y.Doc({ gc })
        prevDoc.clientID = 1
        prevDoc.get('root').insert(0, 'A')
        const nextDoc = Y.cloneDoc(prevDoc, { gc })
        nextDoc.clientID = 2
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          const nextRoot = nextDoc.get('root')
          const child = new Y.Node()
          nextRoot.insert(1, [child]) // (2, 0) live pending suggestion
          child.insert(0, 'keep') // (2, 1..4) live pending suggestion
          child.setAttr('tag', 'bad') // (2, 5) live pending suggestion

          // Reject ONLY tag (2, 5)
          renderer.rejectChanges(Y.createID(2, 5))

          const prevRoot = prevDoc.get('root')
          assertInvariant(
            prevRoot.length === 1 && prevRoot.toString() === 'A',
            `Audit-F1(1A:gc=${gc}): rejectChanges(tag) silently accepted live parent YNode into prevDoc! prevLen=${prevRoot.length}`
          )
          assertInvariant(
            prevDoc.store.pendingStructs === null,
            `Audit-F1(1A:gc=${gc}): prevDoc has pendingStructs after rejecting tag inside live YNode`
          )
          assertInvariant(
            !renderer.inserts.isEmpty() && renderer.inserts.has(2, 0) && renderer.inserts.has(2, 1),
            `Audit-F1(1A:gc=${gc}): live parent YNode & 'keep' lost renderer.inserts attribution`
          )
          assertInvariant(
            nextRoot.length === 2 && nextRoot.get(1).toString() === 'keep' && !nextRoot.get(1).hasAttr('tag'),
            `Audit-F1(1A:gc=${gc}): nextDoc state wrong after rejecting tag`
          )
          // Follow-up: accepting child later must converge cleanly with 'tag' remaining absent
          renderer.acceptChanges(Y.createID(2, 0))
          assertInvariant(
            prevRoot.length === 2 && prevRoot.get(1).toString() === 'keep' && !prevRoot.get(1).hasAttr('tag'),
            `Audit-F1(1A:acceptAfter,gc=${gc}): prevDoc diverged after accepting child`
          )
          assertInvariant(
            renderer.inserts.isEmpty(),
            `Audit-F1(1A:acceptAfter,gc=${gc}): expected empty renderer.inserts after accepting child`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `Audit-F1:1A:prev:gc=${gc}` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `Audit-F1:1A:next:gc=${gc}` })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          prevDoc.destroy()
        }
      }

      // Part B (Reproducer 1B): Plain Y.Text, 3 clients — rejecting Y whose rightOrigin is live
      // pending suggestion X (separated by committed B) must NOT silently accept X into prevDoc.
      for (const gc of [false, true]) {
        const doc1 = new Y.Doc({ gc })
        doc1.clientID = 1
        const prevDoc = new Y.Doc({ gc })
        prevDoc.clientID = 2
        const doc3 = new Y.Doc({ gc })
        doc3.clientID = 3
        doc1.get('t').insert(0, 'A') // (1, 0)
        const initUpd = Y.encodeStateAsUpdate(doc1)
        Y.applyUpdate(prevDoc, initUpd)
        Y.applyUpdate(doc3, initUpd)

        const nextDoc = Y.cloneDoc(prevDoc, { gc })
        nextDoc.clientID = 4
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          // doc3 inserts live suggestion X=(3,0) at 1 (origin=(1,0), rightOrigin=null)
          doc3.get('t').insert(1, 'X')
          const uX = Y.encodeStateAsUpdate(doc3)
          Y.applyUpdate(doc1, uX)
          Y.applyUpdate(nextDoc, uX)
          // doc1 inserts live suggestion Y=(1,1) at 1 (origin=(1,0), rightOrigin=(3,0))
          doc1.get('t').insert(1, 'Y')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc1))
          // Concurrently prevDoc inserts committed B=(2,0) at 1 (origin=(1,0), rightOrigin=null)
          prevDoc.get('t').insert(1, 'B') // auto-synced to nextDoc
          // YATA order on nextDoc: A(1,0) [committed], Y(1,1) [suggested], B(2,0) [committed], X(3,0) [suggested]
          assertInvariant(
            nextDoc.get('t').toString() === 'AYBX' && prevDoc.get('t').toString() === 'AB',
            `Audit-F1(1B:setup,gc=${gc}): unexpected setup strings next='${nextDoc.get('t').toString()}', prev='${prevDoc.get('t').toString()}'`
          )

          // Reject ONLY Y=(1,1)
          renderer.rejectChanges(Y.createID(1, 1))

          assertInvariant(
            prevDoc.get('t').toString() === 'AB',
            `Audit-F1(1B:gc=${gc}): rejectChanges(Y) silently accepted X into prevDoc! prev='${prevDoc.get('t').toString()}'`
          )
          assertInvariant(
            prevDoc.store.pendingStructs === null,
            `Audit-F1(1B:gc=${gc}): prevDoc has pendingStructs after rejecting Y`
          )
          assertInvariant(
            nextDoc.get('t').toString() === 'ABX' && renderer.inserts.has(3, 0),
            `Audit-F1(1B:gc=${gc}): expected next='ABX' with X still pending in renderer.inserts`
          )
          // Follow-up: rejecting X later leaves both docs at 'AB' cleanly
          renderer.rejectChanges(Y.createID(3, 0))
          assertInvariant(
            prevDoc.get('t').toString() === 'AB' && nextDoc.get('t').toString() === 'AB',
            `Audit-F1(1B:rejectX,gc=${gc}): expected both 'AB', got prev='${prevDoc.get('t').toString()}', next='${nextDoc.get('t').toString()}'`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `Audit-F1:1B:prev:gc=${gc}` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `Audit-F1:1B:next:gc=${gc}` })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          doc1.destroy()
          doc3.destroy()
          prevDoc.destroy()
        }
      }

      // Part C: Multi-hop chain of deleted drafts (Z -> deleted D -> live X) must withhold BOTH Z and D
      // so neither live X is accepted nor orphaned D/Z creates pendingStructs on prevDoc.
      {
        const doc1 = new Y.Doc({ gc: false })
        doc1.clientID = 1
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 2
        const doc3 = new Y.Doc({ gc: false })
        doc3.clientID = 3
        doc1.get('t').insert(0, 'A') // (1, 0)
        const initUpd = Y.encodeStateAsUpdate(doc1)
        Y.applyUpdate(prevDoc, initUpd)
        Y.applyUpdate(doc3, initUpd)

        const nextDoc = Y.cloneDoc(prevDoc, { gc: false })
        nextDoc.clientID = 4
        const renderer = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          // doc3 inserts live X=(3,0) at 1, then D=(3,1) at 1 (origin=A, rightOrigin=X), then deletes D
          doc3.get('t').insert(1, 'X')
          doc3.get('t').insert(1, 'D')
          Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc3))
          doc3.get('t').delete(1, 1) // D=(3,1) is now a deleted draft whose rightOrigin is live X=(3,0)
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc3))
          // doc1 inserts Z=(1,1) at 1 (origin=A, rightOrigin=D=(3,1) — 2 hops away from live X!)
          doc1.get('t').insert(1, 'Z')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc1))
          // prevDoc concurrently inserts committed B=(2,0) at 1 separating Z from D/X
          prevDoc.get('t').insert(1, 'B')
          assertInvariant(
            nextDoc.get('t').toString() === 'AZBX' && prevDoc.get('t').toString() === 'AB',
            `Audit-F1(1C:setup): unexpected strings next='${nextDoc.get('t').toString()}', prev='${prevDoc.get('t').toString()}'`
          )
          // Verify Z's direct rightOrigin is deleted D=(3,1) and NOT X=(3,0)
          const zItem = nextDoc.store.getItem(Y.createID(1, 1))
          assertInvariant(
            zItem.rightOrigin !== null && zItem.rightOrigin.client === 3 && zItem.rightOrigin.clock === 1,
            'Audit-F1(1C:setup): expected Z.rightOrigin to be deleted D=(3,1)'
          )

          // Reject ONLY Z=(1,1)
          renderer.rejectChanges(Y.createID(1, 1))
          assertInvariant(
            prevDoc.get('t').toString() === 'AB' && prevDoc.store.pendingStructs === null,
            `Audit-F1(1C:multiHop): expected prev='AB' & no pendingStructs, got prev='${prevDoc.get('t').toString()}', pending=${prevDoc.store.pendingStructs !== null}`
          )
          // Neither D=(3,1) nor X=(3,0) nor Z=(1,1) may have been shipped into prevDoc
          assertInvariant(
            prevDoc.store.getClock(3) === 0 && prevDoc.store.getClock(1) === 1,
            `Audit-F1(1C:multiHop): leaked blocked draft D or X into prevDoc! clocks c3=${prevDoc.store.getClock(3)}, c1=${prevDoc.store.getClock(1)}`
          )
          assertInvariant(
            nextDoc.get('t').toString() === 'ABX' && renderer.inserts.has(3, 0),
            'Audit-F1(1C:multiHop): expected next=\'ABX\' with X still pending'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'Audit-F1:1C:prev' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'Audit-F1:1C:next' })
        } finally {
          renderer.destroy()
          nextDoc.destroy()
          doc1.destroy()
          doc3.destroy()
          prevDoc.destroy()
        }
      }

      // Part D (DiffReviewer P0 #1): Blocked LIVE restored item (rejectTrInserts B' -> deleted D -> live X)
      // must withhold BOTH live B' and source delete B so prevDoc neither loses committed 'B' nor wedges pendingStructs.
      for (const gc of [false, true]) {
        const doc1 = new Y.Doc({ gc })
        doc1.clientID = 1
        const doc2 = new Y.Doc({ gc })
        doc2.clientID = 2
        const prevDoc = new Y.Doc({ gc })
        prevDoc.clientID = 3
        const doc4 = new Y.Doc({ gc })
        doc4.clientID = 4
        doc1.get('t').insert(0, 'ABC') // A=(1,0), B=(1,1), C=(1,2)
        const init = Y.encodeStateAsUpdate(doc1)
        Y.applyUpdate(doc2, init)
        Y.applyUpdate(prevDoc, init)
        Y.applyUpdate(doc4, init)

        const nextDoc = Y.cloneDoc(prevDoc, { gc })
        nextDoc.clientID = 5
        const dr = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          // doc4 inserts live suggestion X=(4,0) between B and C
          doc4.get('t').insert(2, 'X')
          const uX = Y.encodeStateAsUpdate(doc4)
          Y.applyUpdate(doc2, uX)
          Y.applyUpdate(nextDoc, uX)

          // doc2 inserts draft D=(2,0) between B and X, deletes D and deletes committed B=(1,1)
          doc2.get('t').insert(2, 'D')
          doc2.get('t').delete(2, 1) // D=(2,0) deleted draft with rightOrigin=X=(4,0)
          doc2.get('t').delete(1, 1) // B=(1,1) pending delete suggestion
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc2))

          // prevDoc concurrently inserts committed separator S=(3,0) between B and C
          prevDoc.get('t').insert(2, 'S')
          assertInvariant(
            prevDoc.get('t').toString() === 'ABSC' && nextDoc.get('t').toString() === 'ASXC',
            `Audit-F1(1D:setup,gc=${gc}): unexpected prev='${prevDoc.get('t').toString()}', next='${nextDoc.get('t').toString()}'`
          )

          dr.rejectChanges(Y.createID(1, 1))
          assertInvariant(
            prevDoc.get('t').toString() === 'ABSC' && prevDoc.store.pendingStructs === null,
            `Audit-F1(1D:blockedLive,gc=${gc}): committed 'B' lost or pendingStructs wedged! prev='${prevDoc.get('t').toString()}', pending=${prevDoc.store.pendingStructs !== null}`
          )
          assertInvariant(
            dr.inserts.has(4, 0) && nextDoc.get('t').toString() === 'ABSXC',
            `Audit-F1(1D:blockedLive,gc=${gc}): expected X still pending & next='ABSXC', got next='${nextDoc.get('t').toString()}', hasX=${dr.inserts.has(4, 0)}`
          )
          // Follow-up: rejecting X then B converges cleanly
          dr.rejectChanges(Y.createID(4, 0))
          dr.rejectChanges(Y.createID(1, 1))
          assertInvariant(
            prevDoc.get('t').toString() === 'ABSC' && nextDoc.get('t').toString() === 'ABSC' && prevDoc.store.pendingStructs === null,
            `Audit-F1(1D:afterRejectX,gc=${gc}): expected both 'ABSC', got prev='${prevDoc.get('t').toString()}', next='${nextDoc.get('t').toString()}'`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `Audit-F1:1D:prev:gc=${gc}` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `Audit-F1:1D:next:gc=${gc}` })
        } finally {
          dr.destroy()
          nextDoc.destroy()
          doc1.destroy()
          doc2.destroy()
          doc4.destroy()
          prevDoc.destroy()
        }
      }

      // Part E (DiffReviewer P0 #2): Unaccepted prefix (5,0) and live suggestion 'X'=(5,3) inserted
      // inside redone Item I1=(5,0..3,'abc') must NEVER be silently accepted or duplicate 'a' on prevDoc.
      for (const gc of [false, true]) {
        // 1E1: H5b prefix (5,0) withheld without duplicating 'a' on prevDoc
        {
          const prev = new Y.Doc({ gc })
          prev.clientID = 10
          prev.get('t').insert(0, 'abc') // I0=(10,0..3)
          const next = Y.cloneDoc(prev, { gc })
          next.clientID = 5
          const dr = Y.createDiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
          try {
            next.get('t').delete(0, 3)
            um.undo() // live I1=(5,0..3,'abc')
            prev.get('t').insert(1, 'S') // splits I0 into 'a'(10,0) + 'S'(10,3) + 'bc'(10,1..3)

            dr.rejectChanges(Y.createID(10, 1))
            assertInvariant(
              prev.get('t').toString() === 'aSbc' && prev.store.pendingStructs === null && dr.inserts.has(5, 0),
              `Audit-F1(1E1:prefixWithheld,gc=${gc}): duplicated 'a' or wedged pendingStructs! prev='${prev.get('t').toString()}', pending=${prev.store.pendingStructs !== null}, has5_0=${dr.inserts.has(5, 0)}`
            )
            dr.rejectChanges(Y.createID(10, 0))
            assertInvariant(
              prev.get('t').toString() === 'aSbc' && prev.store.pendingStructs === null,
              `Audit-F1(1E1:afterA,gc=${gc}): unexpected prev='${prev.get('t').toString()}'`
            )
            dr.rejectChanges(Y.createID(10, 1))
            assertInvariant(
              prev.get('t').toString() === 'abcS' && next.get('t').toString() === 'abcS' && dr.inserts.isEmpty(),
              `Audit-F1(1E1:afterBC,gc=${gc}): expected clean convergence to 'abcS', prev='${prev.get('t').toString()}', next='${next.get('t').toString()}', insEmpty=${dr.inserts.isEmpty()}`
            )
            verifyDocInvariants(prev, { expectNoPending: true, label: `Audit-F1:1E1:prev:gc=${gc}` })
            verifyDocInvariants(next, { expectNoPending: true, label: `Audit-F1:1E1:next:gc=${gc}` })
          } finally {
            um.destroy()
            dr.destroy()
            prev.destroy()
            next.destroy()
          }
        }

        // 1E2: Live pending suggestion 'X'=(5,3) inserted inside I1 ('abXc'), separated from I0a
        // by committed 'P' and from I0bc by committed 'S', so redone 'c'=(5,2) depends on live
        // unaccepted 'X'=(5,3). Rejecting 'bc'(10,1..3) then 'a'(10,0) then 'bc'(10,1..3) must
        // NEVER accept 'X', NEVER leak trailing 'b' when shipping 'a', NEVER lose 'c', and NEVER
        // wedge prevDoc.store.pendingStructs.
        {
          const prev = new Y.Doc({ gc })
          prev.clientID = 10
          prev.get('t').insert(0, 'abc') // I0=(10,0..3)
          const next = Y.cloneDoc(prev, { gc })
          next.clientID = 5
          const dr = Y.createDiffRenderer(prev, next)
          const um = new Y.UndoManager(next.get('t'), { captureTimeout: 0 })
          try {
            next.get('t').delete(0, 3)
            um.undo() // live I1=(5,0..3,'abc')
            next.get('t').insert(2, 'X') // splits I1 into 'ab'(5,0..2) + 'X'(5,3) + 'c'(5,2); c.origin=X!
            prev.get('t').insert(0, 'P') // committed separator between I1('abXc') and I0a
            prev.get('t').insert(2, 'S') // splits I0 into 'a'(10,0) + 'S'(10,4) + 'bc'(10,1..3)
            assertInvariant(
              prev.get('t').toString() === 'PaSbc',
              `Audit-F1(1E2:setup,gc=${gc}): expected prev='PaSbc', got '${prev.get('t').toString()}'`
            )

            dr.rejectChanges(Y.createID(10, 1))
            assertInvariant(
              prev.get('t').toString() === 'PaSbc' && prev.store.pendingStructs === null,
              `Audit-F1(1E2:splitWithLiveX,gc=${gc}): accepted 'X', lost 'bc', or wedged! prev='${prev.get('t').toString()}', pending=${prev.store.pendingStructs !== null}`
            )
            assertInvariant(
              dr.inserts.has(5, 3) && dr.inserts.has(5, 0),
              `Audit-F1(1E2:splitWithLiveX,gc=${gc}): expected X=(5,3) and (5,0) still in dr.inserts`
            )
            // Rejecting 'a'(10,0) ships ONLY (5,0) — never trailing 'b'(5,1) or 'X'(5,3)!
            dr.rejectChanges(Y.createID(10, 0))
            assertInvariant(
              prev.get('t').toString() === 'aPSbc' && dr.inserts.has(5, 3) && dr.inserts.has(5, 1) && prev.store.pendingStructs === null,
              `Audit-F1(1E2:afterA,gc=${gc}): rejecting 'a' leaked 'b' or 'X'! prev='${prev.get('t').toString()}', hasX=${dr.inserts.has(5, 3)}, hasB=${dr.inserts.has(5, 1)}`
            )
            // Rejecting 'bc'(10,1..3) now ships (5,1..3) (since c.origin=(5,1), not X!) while keeping 'X'(5,3) unaccepted!
            dr.rejectChanges(Y.createID(10, 1))
            assertInvariant(
              prev.get('t').toString() === 'abcPS' && dr.inserts.has(5, 3) && prev.store.pendingStructs === null,
              `Audit-F1(1E2:partialBC,gc=${gc}): expected prev='abcPS' with 'X' still pending! prev='${prev.get('t').toString()}', hasX=${dr.inserts.has(5, 3)}`
            )
            // Rejecting 'X'(5,3) converges cleanly to 'abcPS' with empty dr.inserts
            dr.rejectChanges(Y.createID(5, 3))
            assertInvariant(
              prev.get('t').toString() === 'abcPS' && next.get('t').toString() === 'abcPS' && prev.store.pendingStructs === null && dr.inserts.isEmpty(),
              `Audit-F1(1E2:afterRejectX,gc=${gc}): expected clean convergence to 'abcPS', prev='${prev.get('t').toString()}', next='${next.get('t').toString()}', insEmpty=${dr.inserts.isEmpty()}`
            )
            verifyDocInvariants(prev, { expectNoPending: true, label: `Audit-F1:1E2:prev:gc=${gc}` })
            verifyDocInvariants(next, { expectNoPending: true, label: `Audit-F1:1E2:next:gc=${gc}` })
          } finally {
            um.destroy()
            dr.destroy()
            prev.destroy()
            next.destroy()
          }
        }
      }

      // Part F (DiffReviewer P1): Unblocked rejected draft U=(2,0) depending on deleted intermediate
      // redone hop B1=(0,0) whose terminal live redone B2=(5,0) is withheld on D->X must NOT have
      // B1 stripped from `inserts` (which would wedge prevDoc.store.pendingStructs on (0,0)).
      {
        const doc0 = new Y.Doc({ gc: false })
        doc0.clientID = 0
        const doc1 = new Y.Doc({ gc: false })
        doc1.clientID = 1
        const doc2 = new Y.Doc({ gc: false })
        doc2.clientID = 2
        const prevDoc = new Y.Doc({ gc: false })
        prevDoc.clientID = 3
        const doc4 = new Y.Doc({ gc: false })
        doc4.clientID = 4
        doc1.get('t').insert(0, 'ABC') // A=(1,0), B=(1,1), C=(1,2)
        const init = Y.encodeStateAsUpdate(doc1)
        for (const d of [doc0, doc2, prevDoc, doc4]) {
          Y.applyUpdate(d, init)
        }
        const nextDoc = Y.cloneDoc(prevDoc, { gc: false })
        nextDoc.clientID = 5
        const dr = Y.createDiffRenderer(prevDoc, nextDoc)
        const um0 = new Y.UndoManager(doc0.get('t'), { captureTimeout: 0 })
        try {
          // doc0 deletes B(1,1) & undoes -> B1=(0,0) (origin=B, rightOrigin=C; UNBLOCKED)
          doc0.get('t').delete(1, 1)
          um0.undo()
          const uB1 = Y.encodeStateAsUpdate(doc0)
          Y.applyUpdate(doc2, uB1)
          Y.applyUpdate(nextDoc, uB1)

          // doc2 inserts U=(2,0) right after B1 (U.origin=B1(0,0), rightOrigin=C; UNBLOCKED)
          doc2.get('t').insert(2, 'U')
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc2))

          // doc4 inserts live pending suggestion X=(4,0) between B and C
          doc4.get('t').insert(2, 'X')
          const uX = Y.encodeStateAsUpdate(doc4)
          Y.applyUpdate(doc0, uX)
          Y.applyUpdate(nextDoc, uX)

          // doc0 (doesn't see U) inserts draft D=(0,1) between B1 and X, deletes D & B1
          doc0.get('t').insert(2, 'D')
          doc0.get('t').delete(2, 1) // D=(0,1) del -> X
          doc0.get('t').delete(1, 1) // B1=(0,0) del
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(doc0))

          // prevDoc inserts committed separator S=(3,0) between B and C
          prevDoc.get('t').insert(2, 'S')

          dr.rejectChanges(Y.createID(1, 1))
          assertInvariant(
            prevDoc.get('t').toString() === 'ABSC' && prevDoc.store.pendingStructs === null,
            `Audit-F1(1F:unblockedDepOnHop): expected prev='ABSC' & no pendingStructs, got prev='${prevDoc.get('t').toString()}', pending=${prevDoc.store.pendingStructs !== null}`
          )
          assertInvariant(
            dr.inserts.has(4, 0),
            'Audit-F1(1F:unblockedDepOnHop): live suggestion X=(4,0) was silently accepted!'
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'Audit-F1:1F:prev' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'Audit-F1:1F:next' })
        } finally {
          um0.destroy()
          dr.destroy()
          nextDoc.destroy()
          doc0.destroy()
          doc1.destroy()
          doc2.destroy()
          doc4.destroy()
          prevDoc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-ITERATE-WITHOUT-SPLITS-LEN',
    title: 'iterateStructsWithoutSplits over-reports slice len by offset when clockStart lands mid-struct',
    targetPr: 'Audit Helper',
    run: () => {
      const doc = new Y.Doc({ gc: false })
      doc.clientID = 1
      try {
        const t = doc.get('t')
        t.insert(0, '0123456789') // single merged Item: clock=0, length=10
        doc.transact(() => {
          t.insert(10, 'abcde') // clock=10, length=5 (merged into clock=0..15 or separate; force separate via format/map)
        })
        // Force a second distinct struct at clock 15..20 on a second root
        doc.get('t2').insert(0, 'VWXYZ') // clock=15, length=5

        const structs = /** @type {Array<Y.Item | Y.GC>} */ (doc.store.clients.get(1))
        assertInvariant(structs !== undefined && structs.length >= 2 && structs[0].length >= 10, 'setup: expected multi-clock first struct and second struct')

        // Part A: Strict middle sub-slice [3, 7) inside first struct [0, 15)
        {
          /** @type {Array<{ clock: number, offset: number, len: number }>} */
          const visits = []
          iterateStructsWithoutSplits(structs, 3, 4, (s, offset, len) => {
            visits.push({ clock: s.id.clock, offset, len })
          })
          assertInvariant(
            visits.length === 1 && visits[0].clock === 0 && visits[0].offset === 3 && visits[0].len === 4,
            `BUG-ITERATE-WITHOUT-SPLITS-LEN(A:mid): expected [{clock:0,offset:3,len:4}], got ${JSON.stringify(visits)}`
          )
        }

        // Part B: Trailing sub-slice [12, 15) inside first struct [0, 15)
        {
          /** @type {Array<{ clock: number, offset: number, len: number }>} */
          const visits = []
          iterateStructsWithoutSplits(structs, 12, 3, (s, offset, len) => {
            visits.push({ clock: s.id.clock, offset, len })
          })
          assertInvariant(
            visits.length === 1 && visits[0].clock === 0 && visits[0].offset === 12 && visits[0].len === 3,
            `BUG-ITERATE-WITHOUT-SPLITS-LEN(B:tail): expected [{clock:0,offset:12,len:3}], got ${JSON.stringify(visits)}`
          )
        }

        // Part C: Cross-struct slice [12, 18) spanning end of first struct [0, 15) and start of second [15, 20)
        {
          /** @type {Array<{ clock: number, offset: number, len: number }>} */
          const visits = []
          iterateStructsWithoutSplits(structs, 12, 6, (s, offset, len) => {
            visits.push({ clock: s.id.clock, offset, len })
          })
          assertInvariant(
            visits.length === 2 &&
              visits[0].clock === 0 && visits[0].offset === 12 && visits[0].len === 3 &&
              visits[1].clock === 15 && visits[1].offset === 0 && visits[1].len === 3,
            `BUG-ITERATE-WITHOUT-SPLITS-LEN(C:cross): expected [{0,12,3},{15,0,3}], got ${JSON.stringify(visits)}`
          )
        }

        // Part D: Full IdSet wrapper iterateStructsByIdSetWithoutSplits with mid-struct range [4, 6) + [17, 19)
        {
          const ids = Y.createIdSet()
          ids.add(1, 4, 2)
          ids.add(1, 17, 2)
          /** @type {Array<{ start: number, len: number, offset: number }>} */
          const visits = []
          iterateStructsByIdSetWithoutSplits(doc.store, ids, (s, offset, len) => {
            visits.push({ start: s.id.clock + offset, len, offset })
          })
          assertInvariant(
            visits.length === 2 &&
              visits[0].start === 4 && visits[0].offset === 4 && visits[0].len === 2 &&
              visits[1].start === 17 && visits[1].offset === 2 && visits[1].len === 2,
            `BUG-ITERATE-WITHOUT-SPLITS-LEN(D:idSet): expected [{4,2,4},{17,2,2}], got ${JSON.stringify(visits)}`
          )
        }

        // Part E: Zero-length no-op and exact struct-aligned prefix [0, 5)
        {
          let zeroCount = 0
          iterateStructsWithoutSplits(structs, 3, 0, () => { zeroCount++ })
          assertInvariant(zeroCount === 0, `BUG-ITERATE-WITHOUT-SPLITS-LEN(E:zero): called ${zeroCount} times`)
          /** @type {Array<{ offset: number, len: number }>} */
          const visits = []
          iterateStructsWithoutSplits(structs, 0, 5, (_s, offset, len) => {
            visits.push({ offset, len })
          })
          assertInvariant(
            visits.length === 1 && visits[0].offset === 0 && visits[0].len === 5,
            `BUG-ITERATE-WITHOUT-SPLITS-LEN(E:prefix): got ${JSON.stringify(visits)}`
          )
        }
      } finally {
        doc.destroy()
      }
    }
  },
  {
    id: 'BUG-AUDIT-08B1-APPLYDS-SPLICE',
    targetPr: 'AUDIT-08b1',
    title: 'applyDeleteSet O(N^2) structs.splice bomb on strided splits of giant items and multi-item stores',
    run: () => {
      // Part A: Single 60,000-char ContentString followed by 30,000 trailing structs on the same client,
      // split 30,000 times by strided 1-char deletes [0,1), [2,1), ..., [59998,1).
      // Without copy-on-split, every structs.splice shifts all 30,000 trailing structs -> O(M * K).
      {
        const M = 30000
        const K = 30000
        const dst = new Y.Doc({ gc: false })
        try {
          const encBase = new Y.UpdateEncoderV2()
          encoding.writeVarUint(encBase.restEncoder, 1) // 1 client
          encoding.writeVarUint(encBase.restEncoder, 1 + K) // 1 giant item + K trailing structs
          encBase.writeClient(1)
          encoding.writeVarUint(encBase.restEncoder, 0)
          new Y.Item(
            Y.createID(1, 0),
            null,
            null,
            null,
            null,
            't',
            null,
            new Y.ContentString('ab'.repeat(M))
          ).write(encBase, 0, 0)
          for (let i = 0; i < K; i++) {
            const c = (i & 1) === 0 ? new Y.ContentString('x') : new Y.ContentAny([1])
            new Y.Item(
              Y.createID(1, 2 * M + i),
              null,
              i === 0 ? null : Y.createID(1, 2 * M + i - 1),
              null,
              null,
              i === 0 ? 'arr' : null,
              null,
              c
            ).write(encBase, 0, 0)
          }
          encoding.writeVarUint(encBase.restEncoder, 0) // empty ds
          Y.applyUpdateV2(dst, encBase.toUint8Array())

          const ds = Y.createIdSet()
          for (let i = 0; i < M; i++) {
            ds.add(1, i * 2, 1)
          }
          const enc = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc.restEncoder, 0) // 0 structs
          Y.writeIdSet(enc, ds)
          const delUpdateV2 = enc.toUint8Array()

          const t0 = performance.now()
          Y.applyUpdateV2(dst, delUpdateV2)
          const elapsedMs = performance.now() - t0

          const actual = dst.get('t').toString()
          assertInvariant(
            actual.length === M && actual[0] === 'b' && actual[M - 1] === 'b' && !actual.includes('a'),
            `AUDIT-08b1(A:giantItem): unexpected text len=${actual.length}`
          )
          assertInvariant(
            dst.get('arr').length === K && (dst.store.clients.get(1) || []).length === 2 * M + K,
            `AUDIT-08b1(A:giantItem): unexpected tail/store size (${dst.get('arr').length}, ${(dst.store.clients.get(1) || []).length})`
          )
          assertInvariant(
            elapsedMs < 300,
            `AUDIT-08b1(A:giantItem): applyDeleteSet O(N^2) splice took ${elapsedMs.toFixed(1)}ms (budget < 300ms for M=${M}, K=${K})`
          )
          verifyDocInvariants(dst, { expectNoPending: true, label: 'AUDIT-08b1:A' })
        } finally {
          dst.destroy()
        }
      }

      // Part B: 40,000 separate non-mergeable length-2 items split 40,000 times from left to right
      // (alternating suffix and prefix splits) by a single deleteSet -> O(N^2) without copy-on-split.
      {
        const N = 40000
        const dst = new Y.Doc({ gc: false })
        try {
          const encBase = new Y.UpdateEncoderV2()
          encoding.writeVarUint(encBase.restEncoder, 1) // 1 client
          encoding.writeVarUint(encBase.restEncoder, N) // N structs
          encBase.writeClient(10)
          encoding.writeVarUint(encBase.restEncoder, 0)
          for (let i = 0; i < N; i++) {
            const c = (i & 1) === 0 ? new Y.ContentString('xy') : new Y.ContentAny(['p', 'q'])
            new Y.Item(
              Y.createID(10, i * 2),
              null,
              i === 0 ? null : Y.createID(10, i * 2 - 1),
              null,
              null,
              i === 0 ? 'arr' : null,
              null,
              c
            ).write(encBase, 0, 0)
          }
          encoding.writeVarUint(encBase.restEncoder, 0) // empty ds
          Y.applyUpdateV2(dst, encBase.toUint8Array())
          assertInvariant((dst.store.clients.get(10) || []).length === N, `AUDIT-08b1(B:setup): expected ${N} structs`)

          // Delete clock 0 of even items (suffix split) and clock 1 of odd items (prefix split)
          const ds = Y.createIdSet()
          for (let i = 0; i < N; i++) {
            ds.add(10, i * 2 + (i & 1), 1)
          }
          const encDel = new Y.UpdateEncoderV2()
          encoding.writeVarUint(encDel.restEncoder, 0)
          Y.writeIdSet(encDel, ds)

          const t0 = performance.now()
          Y.applyUpdateV2(dst, encDel.toUint8Array())
          const elapsedMs = performance.now() - t0

          assertInvariant(
            (dst.store.clients.get(10) || []).length === N * 2 && dst.get('arr').length === N,
            `AUDIT-08b1(B:multiItem): unexpected struct/arr length (${(dst.store.clients.get(10) || []).length}, ${dst.get('arr').length})`
          )
          assertInvariant(
            elapsedMs < 300,
            `AUDIT-08b1(B:multiItem): applyDeleteSet O(N^2) splice took ${elapsedMs.toFixed(1)}ms (budget < 300ms for N=${N})`
          )
          verifyDocInvariants(dst, { expectNoPending: true, label: 'AUDIT-08b1:B' })
        } finally {
          dst.destroy()
        }
      }

      // Part C: Semantic & wire equivalence of copy-on-split mode vs single-range fast path across all
      // edge cases (gc=false and gc=true): middle-hole punches, multi-item deletes, pre-existing GC/deleted
      // structs, nested ContentType cascade deleting later same-client children, Skip partial overlaps
      // producing pendingDs, straddling state boundary, and out-of-range tail deletes.
      for (const gc of [false, true]) {
        const N = 600 // exceeds 256 shift threshold to guarantee copy-on-split mode triggers
        const src = new Y.Doc({ gc })
        const ref = new Y.Doc({ gc })
        const doc = new Y.Doc({ gc })
        const rt = new Y.Doc({ gc })
        try {
          src.clientID = 55
          // Create N non-mergeable length-4 chunks so store has >= N structs before deletes
          for (let i = 0; i < N; i++) {
            if ((i & 1) === 0) {
              src.get('t').insert(src.get('t').length, 'abcd')
            } else {
              src.get('a').push(['w', 'x', 'y', 'z'])
            }
          }
          // Pre-delete chunk 10 completely so it becomes a deleted Item (or GC when gc=true)
          src.get('t').delete(20, 4)
          // Also add a pre-deleted 8-char chunk so we can test multiple disjoint ranges inside one GC/deleted struct
          src.get('t').insert(src.get('t').length, '01234567')
          src.get('t').delete(src.get('t').length - 8, 8)
          const gcChunkClock = N * 4
          const baseClock = src.store.getClock(55) // 4 * N + 8
          const box = new Y.Node('box')
          box.insert(0, 'hello')
          src.get('r').push([box]) // box at baseClock, 'hello' at baseClock+1..baseClock+5
          const preGapUpdate = Y.encodeStateAsUpdate(src)

          src.get('t').insert(0, 'GAP_0123456789') // baseClock+6..baseClock+19 (14-char Skip on doc & ref)
          const svAfterGap = Y.encodeStateVector(src)
          src.get('other').insert(0, 'tail') // baseClock+20..baseClock+23 -> creates Skip(55, baseClock+6, 14)
          const afterGapUpdate = Y.encodeStateAsUpdate(src, svAfterGap)

          Y.applyUpdate(doc, preGapUpdate)
          Y.applyUpdate(doc, afterGapUpdate)
          Y.applyUpdate(ref, preGapUpdate)
          Y.applyUpdate(ref, afterGapUpdate)

          /** @type {Array<[number, number]>} */
          const delRanges = []
          for (let i = 0; i < N; i++) {
            delRanges.push([i * 4 + 1, 2]) // middle hole in [4i, 4i+4) -> triggers both prefix & suffix split
          }
          // Two disjoint ranges strictly inside the same pre-deleted / GC length-8 struct
          delRanges.push([gcChunkClock + 1, 2])
          delRanges.push([gcChunkClock + 5, 2])
          delRanges.push([baseClock, 1]) // deletes box (cascades to same-client child 'hello' at baseClock+1..baseClock+5)
          delRanges.push([baseClock + 2, 2]) // already deleted by box cascade
          // Three disjoint ranges overlapping the SAME 14-char Skip [baseClock+6, baseClock+20):
          // two strictly inside the Skip + one crossing from the Skip into the first char of 'tail'
          delRanges.push([baseClock + 7, 2])
          delRanges.push([baseClock + 11, 2])
          delRanges.push([baseClock + 17, 4]) // Skip [17..20) + 'tail'[0] at baseClock+20
          delRanges.push([baseClock + 22, 4]) // straddles state boundary [22..24) + future [24..26)
          delRanges.push([baseClock + 30, 2]) // strictly beyond state -> pendingDs

          // Apply all deletes in one shot on `doc` (triggers copy-on-split mode)
          const ds = Y.createIdSet()
          for (let i = 0; i < delRanges.length; i++) {
            ds.add(55, delRanges[i][0], delRanges[i][1])
          }
          // Also include a client that has no structs in store yet
          ds.add(999, 0, 5)
          const encDel = new Y.UpdateEncoderV2()
          encoding.writeVarUint(encDel.restEncoder, 0)
          Y.writeIdSet(encDel, ds)
          Y.applyUpdateV2(doc, encDel.toUint8Array())

          // Apply the exact same deletes in tiny batches of 1 range on `ref` (stays on in-place fast path)
          for (let i = 0; i < delRanges.length; i++) {
            const single = Y.createIdSet()
            single.add(55, delRanges[i][0], delRanges[i][1])
            const encSingle = new Y.UpdateEncoderV2()
            encoding.writeVarUint(encSingle.restEncoder, 0)
            Y.writeIdSet(encSingle, single)
            Y.applyUpdateV2(ref, encSingle.toUint8Array())
          }
          {
            const single999 = Y.createIdSet()
            single999.add(999, 0, 5)
            const encSingle = new Y.UpdateEncoderV2()
            encoding.writeVarUint(encSingle.restEncoder, 0)
            Y.writeIdSet(encSingle, single999)
            Y.applyUpdateV2(ref, encSingle.toUint8Array())
          }

          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(ref)),
            `AUDIT-08b1(C:gc=${gc}:preGap): V1 update diverged from single-range reference`
          )
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdateV2(doc), Y.encodeStateAsUpdateV2(ref)),
            `AUDIT-08b1(C:gc=${gc}:preGap): V2 update diverged from single-range reference`
          )
          assertInvariant(
            doc.store.pendingDs !== null && ref.store.pendingDs !== null && equalBytes(doc.store.pendingDs, ref.store.pendingDs),
            `AUDIT-08b1(C:gc=${gc}:pendingDs): pendingDs diverged from single-range reference`
          )
          compareStructStores(doc.store, ref.store, `AUDIT-08b1:C:gc=${gc}:doc`, `AUDIT-08b1:C:gc=${gc}:ref`)
          assertInvariant(doc.get('r').length === 0, `AUDIT-08b1(C:gc=${gc}:box): box should be deleted`)
          assertInvariant(doc.get('other').toString() === 'a', `AUDIT-08b1(C:gc=${gc}:tail): expected 'a', got ${JSON.stringify(doc.get('other').toString())}`)

          // Fill missing gap and verify pendingDs flushes ALL 3 Skip-overlapping deletes identically on both docs
          // 'GAP_0123456789' (indices 0..13): deleted [1..3)='AP', [5..7)='12', [11..14)='789' -> survives 'G_03456'
          const gapFill = Y.encodeStateAsUpdate(src, Y.encodeStateVector(doc))
          Y.applyUpdate(doc, gapFill)
          Y.applyUpdate(ref, gapFill)
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(ref)),
            `AUDIT-08b1(C:gc=${gc}:afterGapFill): V1 update diverged after gap fill`
          )
          assertInvariant(
            doc.get('t').toString().startsWith('G_03456'),
            `AUDIT-08b1(C:gc=${gc}:afterGapFill): expected 'G_03456' prefix from 3 disjoint Skip deletes, got ${JSON.stringify(doc.get('t').toString().slice(0, 12))}`
          )

          // Roundtrip V1/V2 check
          const v1 = Y.encodeStateAsUpdate(doc)
          const v2 = Y.encodeStateAsUpdateV2(doc)
          Y.applyUpdateV2(rt, v2)
          assertInvariant(equalBytes(Y.encodeStateAsUpdate(rt), v1), `AUDIT-08b1(C:gc=${gc}:rt): V1/V2 roundtrip diverged`)
          assertInvariant(
            doc.store.pendingDs !== null && rt.store.pendingDs !== null && equalBytes(rt.store.pendingDs, doc.store.pendingDs),
            `AUDIT-08b1(C:gc=${gc}:rt:pendingDs): rt pendingDs diverged`
          )
          verifyDocInvariants(doc, { expectNoPending: false, label: `AUDIT-08b1:C:gc=${gc}:doc` })
          verifyDocInvariants(rt, { expectNoPending: false, label: `AUDIT-08b1:C:gc=${gc}:rt` })
        } finally {
          src.destroy()
          ref.destroy()
          doc.destroy()
          rt.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-AUDIT-08B2-BTREE-DOS',
    targetPr: 'AUDIT-08b2',
    title: 'Worst-case O(N^2) StructStore.add / Item.split / store.skips DoS on forced reverse & strided updates',
    run: () => {
      // Part A (Pattern D1): Forced non-Lamport reverse cross-client chain
      // 1:(N-1) -> 2:0 -> 1:(N-2) -> 2:1 -> ... -> 2:(N-2) -> 1:0 (~60B V2).
      // Forces abortSoftCatchup() and reverse Skip splits at index 0 -> O(N^2) without StructBTree.
      {
        const N = 20000
        const doc = new Y.Doc({ gc: false })
        try {
          const enc = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc.restEncoder, 2) // 2 clients: 2 and 1
          // Client 2: N-1 items, clock k depends on 1:(N-1-k)
          encoding.writeVarUint(enc.restEncoder, N - 1)
          enc.writeClient(2)
          encoding.writeVarUint(enc.restEncoder, 0)
          for (let k = 0; k < N - 1; k++) {
            new Y.Item(
              Y.createID(2, k),
              null,
              Y.createID(1, N - 1 - k),
              null,
              null,
              null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc, 0, 0)
          }
          // Client 1: N items, clock N-1 is root, clock k < N-1 depends on 2:(N-2-k)
          encoding.writeVarUint(enc.restEncoder, N)
          enc.writeClient(1)
          encoding.writeVarUint(enc.restEncoder, 0)
          for (let k = 0; k < N; k++) {
            const isRoot = k === N - 1
            new Y.Item(
              Y.createID(1, k),
              null,
              isRoot ? null : Y.createID(2, N - 2 - k),
              null,
              null,
              isRoot ? 't' : null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc, 0, 0)
          }
          encoding.writeVarUint(enc.restEncoder, 0) // empty ds
          const payload = enc.toUint8Array()

          const t0 = performance.now()
          Y.applyUpdateV2(doc, payload)
          const elapsedMs = performance.now() - t0

          assertInvariant(
            doc.store.pendingStructs === null && doc.store.skips.isEmpty(),
            'AUDIT-08b2(A:D1): expected zero pendingStructs and zero skips'
          )
          assertInvariant(
            doc.store.getClock(1) === N && doc.store.getClock(2) === N - 1,
            `AUDIT-08b2(A:D1): unexpected clocks (${doc.store.getClock(1)}, ${doc.store.getClock(2)})`
          )
          assertInvariant(
            elapsedMs < 500,
            `AUDIT-08b2(A:D1): forced reverse cross-client chain took ${elapsedMs.toFixed(1)}ms (budget < 500ms for N=${N})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'AUDIT-08b2:A' })
        } finally {
          doc.destroy()
        }
      }

      // Part B (Pattern D3): Forced strided reverse chain hitting odd clocks 1:(2N-1), 1:(2N-3), ..., 1:1
      // First apply WITHOUT even clocks to verify exact N sorted Skips in store.skips & getStateVector,
      // then apply even clocks in a second update and verify skips drain cleanly to empty!
      {
        const N = 12000
        const doc = new Y.Doc({ gc: false })
        try {
          const enc1 = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc1.restEncoder, 2)
          // Client 2: N-1 items, clock k depends on 1:(2*(N-1-k) + 1)
          encoding.writeVarUint(enc1.restEncoder, N - 1)
          enc1.writeClient(2)
          encoding.writeVarUint(enc1.restEncoder, 0)
          for (let k = 0; k < N - 1; k++) {
            new Y.Item(
              Y.createID(2, k),
              null,
              Y.createID(1, 2 * (N - 1 - k) + 1),
              null,
              null,
              null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc1, 0, 0)
          }
          // Client 1: alternating Skip(2j, 1) and Item(2j+1, 1) where odd item 2j+1 depends on 2:(N-2-j)
          encoding.writeVarUint(enc1.restEncoder, 2 * N)
          enc1.writeClient(1)
          encoding.writeVarUint(enc1.restEncoder, 0)
          for (let j = 0; j < N; j++) {
            new Y.Skip(Y.createID(1, 2 * j), 1).write(enc1, 0, 0)
            const isRoot = j === N - 1
            new Y.Item(
              Y.createID(1, 2 * j + 1),
              null,
              isRoot ? null : Y.createID(2, N - 2 - j),
              null,
              null,
              isRoot ? 't' : null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc1, 0, 0)
          }
          encoding.writeVarUint(enc1.restEncoder, 0)
          const payload1 = enc1.toUint8Array()

          const t0 = performance.now()
          Y.applyUpdateV2(doc, payload1)
          const elapsed1 = performance.now() - t0

          const skipRanges = doc.store.skips.clients.get(1)
          assertInvariant(
            skipRanges !== undefined && skipRanges.sorted === true && skipRanges.getIds().length === N,
            `AUDIT-08b2(B:D3:partial): expected ${N} sorted Skip ranges, got ${skipRanges ? skipRanges.getIds().length : 0}`
          )
          // Clock 0 is a Skip so state vector must omit client 1 (clock 0 missing)
          const sv1 = Y.decodeStateVector(Y.encodeStateVector(doc))
          assertInvariant(
            !sv1.has(1) && sv1.get(2) === N - 1,
            `AUDIT-08b2(B:D3:sv): unexpected state vector (c1=${String(sv1.get(1))}, c2=${String(sv1.get(2))})`
          )
          assertInvariant(
            elapsed1 < 500,
            `AUDIT-08b2(B:D3:partial): strided reverse chain took ${elapsed1.toFixed(1)}ms (budget < 500ms for N=${N})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'AUDIT-08b2:B:partial' })

          // Now fill all N even clocks 1:0, 1:2, ..., 1:(2N-2) in ascending order (Attack 7 in-place Skip fill!)
          const enc2 = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc2.restEncoder, 1)
          encoding.writeVarUint(enc2.restEncoder, 2 * N - 1)
          enc2.writeClient(1)
          encoding.writeVarUint(enc2.restEncoder, 0)
          for (let j = 0; j < N; j++) {
            new Y.Item(
              Y.createID(1, 2 * j),
              null,
              j === 0 ? null : Y.createID(1, 2 * (j - 1)),
              null,
              null,
              j === 0 ? 'even' : null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc2, 0, 0)
            if (j < N - 1) {
              new Y.Skip(Y.createID(1, 2 * j + 1), 1).write(enc2, 0, 0)
            }
          }
          encoding.writeVarUint(enc2.restEncoder, 0)

          const t1 = performance.now()
          Y.applyUpdateV2(doc, enc2.toUint8Array())
          const elapsed2 = performance.now() - t1

          assertInvariant(
            doc.store.skips.isEmpty() && doc.store.getClock(1) === 2 * N,
            `AUDIT-08b2(B:D3:fill): expected empty skips and clock=${2 * N}`
          )
          assertInvariant(
            elapsed2 < 500,
            `AUDIT-08b2(B:D3:Attack7): ascending in-place Skip(2k,1) fill took ${elapsed2.toFixed(1)}ms (budget < 500ms for N=${N})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'AUDIT-08b2:B:filled' })
        } finally {
          doc.destroy()
        }
      }

      // Part C (Pattern E): Reverse `getItemCleanEnd` split bomb on a single ContentDeleted(N)
      // Client 1 has 1 ContentDeleted(N) at clock 0; Client 2 has N-1 items with origin = 1:(N-2)..1:0.
      {
        const N = 25000
        const doc = new Y.Doc({ gc: false })
        try {
          const enc = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc.restEncoder, 2)
          // Client 2: N-1 items pointing at 1:(N-2), 1:(N-3), ..., 1:0
          encoding.writeVarUint(enc.restEncoder, N - 1)
          enc.writeClient(2)
          encoding.writeVarUint(enc.restEncoder, 0)
          for (let k = 0; k < N - 1; k++) {
            new Y.Item(
              Y.createID(2, k),
              null,
              Y.createID(1, N - 2 - k),
              null,
              Y.createID(1, N - 1 - k),
              null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc, 0, 0)
          }
          // Client 1: single giant ContentDeleted(N)
          encoding.writeVarUint(enc.restEncoder, 1)
          enc.writeClient(1)
          encoding.writeVarUint(enc.restEncoder, 0)
          new Y.Item(
            Y.createID(1, 0),
            null,
            null,
            null,
            null,
            't',
            null,
            new Y.ContentDeleted(N)
          ).write(enc, 0, 0)
          encoding.writeVarUint(enc.restEncoder, 0)

          const t0 = performance.now()
          Y.applyUpdateV2(doc, enc.toUint8Array())
          const elapsedMs = performance.now() - t0

          assertInvariant(
            doc.store.getClock(1) === N && doc.store.getClock(2) === N - 1 && doc.store.pendingStructs === null,
            `AUDIT-08b2(C:PatternE): unexpected clocks (${doc.store.getClock(1)}, ${doc.store.getClock(2)})`
          )
          assertInvariant(
            elapsedMs < 500,
            `AUDIT-08b2(C:PatternE): reverse getItemCleanEnd split bomb took ${elapsedMs.toFixed(1)}ms (budget < 500ms for N=${N})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'AUDIT-08b2:C' })
        } finally {
          doc.destroy()
        }
      }

      // Part D (Pre-existing Skip fill + getItemCleanStart split bomb + uint53 client canonicalization in BTree):
      // Update 1 creates Skip(uint53Client, 0, N) ahead of 5000 tail structs;
      // Update 2 fills clocks 0..N-1 in ascending order ahead of the 5000-struct tail AND triggers reverse
      // getItemCleanStart splits on a single ContentString('a'.repeat(5000)).
      {
        const N = 15000
        const TAIL = 5000
        const BIG_CLIENT = 4294967297 // 2^32 + 1 (> 0x3fffffff uint53 HeapNumber canonicalization test)
        const doc = new Y.Doc({ gc: false })
        try {
          // Update 1: Skip(BIG_CLIENT, 0, N) + TAIL non-mergeable items at N..N+TAIL-1
          const enc1 = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc1.restEncoder, 1)
          encoding.writeVarUint(enc1.restEncoder, 1 + TAIL)
          enc1.writeClient(BIG_CLIENT)
          encoding.writeVarUint(enc1.restEncoder, 0)
          new Y.Skip(Y.createID(BIG_CLIENT, 0), N).write(enc1, 0, 0)
          for (let i = 0; i < TAIL; i++) {
            const c = (i & 1) === 0 ? new Y.ContentString('z') : new Y.ContentAny([i])
            new Y.Item(
              Y.createID(BIG_CLIENT, N + i),
              null,
              i === 0 ? null : Y.createID(BIG_CLIENT, N + i - 1),
              null,
              null,
              i === 0 ? 'tail' : null,
              null,
              c
            ).write(enc1, 0, 0)
          }
          encoding.writeVarUint(enc1.restEncoder, 0)
          Y.applyUpdateV2(doc, enc1.toUint8Array())

          // Update 2: fill clocks 0..N-1 of BIG_CLIENT (promotes BIG_CLIENT to StructBTree!)
          // PLUS client 3 reverse getItemCleanStart splits on client 4's giant ContentString(5000)
          const SPLIT_N = 5000
          const enc2 = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc2.restEncoder, 3)
          // Client BIG_CLIENT: N non-mergeable items filling Skip(0, N)
          encoding.writeVarUint(enc2.restEncoder, N)
          enc2.writeClient(BIG_CLIENT)
          encoding.writeVarUint(enc2.restEncoder, 0)
          for (let i = 0; i < N; i++) {
            const c = (i & 1) === 0 ? new Y.ContentString('a') : new Y.ContentAny([i])
            new Y.Item(
              Y.createID(BIG_CLIENT, i),
              null,
              i === 0 ? null : Y.createID(BIG_CLIENT, i - 1),
              null,
              null,
              i === 0 ? 'head' : null,
              null,
              c
            ).write(enc2, 0, 0)
          }
          // Client 4: single 5000-char ContentString
          encoding.writeVarUint(enc2.restEncoder, 1)
          enc2.writeClient(4)
          encoding.writeVarUint(enc2.restEncoder, 0)
          new Y.Item(
            Y.createID(4, 0),
            null,
            null,
            null,
            null,
            'splitTarget',
            null,
            new Y.ContentString('s'.repeat(SPLIT_N))
          ).write(enc2, 0, 0)
          // Client 3: SPLIT_N-1 items with origin = 4:(SPLIT_N-2-k) and rightOrigin = 4:(SPLIT_N-1-k)
          // triggering getItemCleanStart splits from right to left on client 4 with zero YATA conflict
          encoding.writeVarUint(enc2.restEncoder, SPLIT_N - 1)
          enc2.writeClient(3)
          encoding.writeVarUint(enc2.restEncoder, 0)
          for (let k = 0; k < SPLIT_N - 1; k++) {
            new Y.Item(
              Y.createID(3, k),
              null,
              Y.createID(4, SPLIT_N - 2 - k),
              null,
              Y.createID(4, SPLIT_N - 1 - k),
              null,
              null,
              new Y.ContentDeleted(1)
            ).write(enc2, 0, 0)
          }
          encoding.writeVarUint(enc2.restEncoder, 0)

          const t0 = performance.now()
          Y.applyUpdateV2(doc, enc2.toUint8Array())
          const elapsedMs = performance.now() - t0

          assertInvariant(
            doc.store.skips.isEmpty() && doc.store.getClock(BIG_CLIENT) === N + TAIL && doc.store.getClock(4) === SPLIT_N,
            `AUDIT-08b2(D:preSkip+cleanStart): unexpected state (skips=${doc.store.skips.isEmpty()}, big=${doc.store.getClock(BIG_CLIENT)}, c4=${doc.store.getClock(4)})`
          )
          assertInvariant(
            doc.get('splitTarget').toString().length === SPLIT_N,
            `AUDIT-08b2(D:cleanStart): expected splitTarget len=${SPLIT_N}, got ${doc.get('splitTarget').toString().length}`
          )
          assertInvariant(
            elapsedMs < 500,
            `AUDIT-08b2(D:preSkip+cleanStart): pre-existing Skip fill + getItemCleanStart took ${elapsedMs.toFixed(1)}ms (budget < 500ms)`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'AUDIT-08b2:D' })
        } finally {
          doc.destroy()
        }
      }

      // Part E: Exhaustive StructBTree branch coverage & byte-exact parity against flat-array reference:
      // exercises all 4 Skip-replacement cases (middle, prefix, suffix, exact), rightmost-append leaf
      // overflow (> BTREE_MAX_LEAF=128) AFTER promotion, partial leftover Skips in endBatch(), and
      // ContentType map overwrite during `_batchActive`.
      {
        const N = 800 // triggers promotion (> 256 shift threshold)
        const docTree = new Y.Doc({ gc: false })
        const docRef = new Y.Doc({ gc: false })
        try {
          // Step 1: Pre-create Skip(77, 0, N * 4) + tail of 600 items at clocks 4N .. 4N+599
          const TAIL = 600
          const enc1 = new Y.UpdateEncoderV2()
          encoding.writeVarUint(enc1.restEncoder, 1)
          encoding.writeVarUint(enc1.restEncoder, 1 + TAIL)
          enc1.writeClient(77)
          encoding.writeVarUint(enc1.restEncoder, 0)
          new Y.Skip(Y.createID(77, 0), N * 4).write(enc1, 0, 0)
          for (let i = 0; i < TAIL; i++) {
            const c = (i & 1) === 0 ? new Y.ContentString('t') : new Y.ContentAny([i])
            new Y.Item(
              Y.createID(77, N * 4 + i),
              null,
              i === 0 ? null : Y.createID(77, N * 4 + i - 1),
              null,
              null,
              i === 0 ? 'tail' : null,
              null,
              c
            ).write(enc1, 0, 0)
          }
          encoding.writeVarUint(enc1.restEncoder, 0)
          const u1 = enc1.toUint8Array()
          Y.applyUpdateV2(docTree, u1)
          Y.applyUpdateV2(docRef, u1)

          // Step 2: Build operations covering:
          // - middle-of-Skip punches [4i+1] (diffStart > 0 && diffEnd > 0) for all i=0..N-1
          // - suffix-of-Skip fills [4i] (diffStart === 0 && diffEnd > 0) for even i
          // - prefix-of-Skip fills [4i+2] (diffStart > 0 && diffEnd === 0) for even i (leaves [4i+3] as Skip!)
          // - exact-Skip fills [4i+3] (diffStart === 0 && diffEnd === 0) for i % 4 === 0
          // - PLUS 200 rightmost appends at 4N+TAIL .. 4N+TAIL+199 (overflows BTREE_MAX_LEAF=128 on lastLeaf!)
          const APPEND = 200
          /** @type {Array<{ clock: number, item: Y.Item }>} */
          const ops = []
          for (let i = 0; i < N; i++) {
            ops.push({
              clock: i * 4 + 1,
              item: new Y.Item(Y.createID(77, i * 4 + 1), null, null, null, null, 'm', `a${i}`, new Y.ContentAny([i]))
            })
            if ((i & 1) === 0) {
              ops.push({
                clock: i * 4,
                item: new Y.Item(Y.createID(77, i * 4), null, null, null, null, 'm', `b${i}`, new Y.ContentAny([i]))
              })
              ops.push({
                clock: i * 4 + 2,
                item: new Y.Item(Y.createID(77, i * 4 + 2), null, null, null, null, 'm', `c${i}`, new Y.ContentAny([i]))
              })
              if ((i & 3) === 0) {
                ops.push({
                  clock: i * 4 + 3,
                  item: new Y.Item(Y.createID(77, i * 4 + 3), null, null, null, null, 'm', `d${i}`, new Y.ContentAny([i]))
                })
              }
            }
          }
          // Append 200 items strictly past current clock 4N+TAIL (forces lastLeaf overflow split inside BTree!)
          for (let j = 0; j < APPEND; j++) {
            const clk = N * 4 + TAIL + j
            const c = (j & 1) === 0 ? new Y.ContentString('r') : new Y.ContentAny([j])
            ops.push({
              clock: clk,
              item: new Y.Item(
                Y.createID(77, clk),
                null,
                Y.createID(77, clk - 1),
                null,
                null,
                null,
                null,
                c
              )
            })
          }
          ops.sort((a, b) => a.clock - b.clock)

          // Encode ALL ops into ONE update for docTree (promotes to StructBTree and hits all 4 Skip branches + rightmost append overflow!)
          /** @param {Array<{ clock: number, item: Y.Item }>} list */
          const encodeOps = list => {
            const enc = new Y.UpdateEncoderV2()
            encoding.writeVarUint(enc.restEncoder, 1)
            // Build contiguous list with Skips between non-adjacent clocks
            /** @type {Array<Y.Item | Y.Skip>} */
            const seq = []
            for (let k = 0; k < list.length; k++) {
              if (k > 0) {
                const prevEnd = list[k - 1].clock + list[k - 1].item.length
                const gap = list[k].clock - prevEnd
                if (gap > 0) {
                  seq.push(new Y.Skip(Y.createID(77, prevEnd), gap))
                }
              }
              seq.push(list[k].item)
            }
            encoding.writeVarUint(enc.restEncoder, seq.length)
            enc.writeClient(77)
            encoding.writeVarUint(enc.restEncoder, list[0].clock)
            for (let k = 0; k < seq.length; k++) {
              seq[k].write(enc, 0, 0)
            }
            encoding.writeVarUint(enc.restEncoder, 0)
            return enc.toUint8Array()
          }

          Y.applyUpdateV2(docTree, encodeOps(ops))
          // Apply ops one-by-one on docRef (never exceeds promotion threshold -> stays on flat array!)
          for (let k = 0; k < ops.length; k++) {
            Y.applyUpdateV2(docRef, encodeOps([ops[k]]))
          }

          assertInvariant(
            equalBytes(Y.encodeStateAsUpdate(docTree), Y.encodeStateAsUpdate(docRef)),
            'AUDIT-08b2(E:parity): V1 bytes diverged between StructBTree and flat-array reference'
          )
          assertInvariant(
            equalBytes(Y.encodeStateAsUpdateV2(docTree), Y.encodeStateAsUpdateV2(docRef)),
            'AUDIT-08b2(E:parity): V2 bytes diverged between StructBTree and flat-array reference'
          )
          assertInvariant(
            Y.equalIdSets(docTree.store.skips, docRef.store.skips),
            'AUDIT-08b2(E:skips): rebuilt store.skips diverged from flat-array reference'
          )
          compareStructStores(docTree.store, docRef.store, 'AUDIT-08b2:E:tree', 'AUDIT-08b2:E:ref')
          verifyDocInvariants(docTree, { expectNoPending: true, label: 'AUDIT-08b2:E:tree' })
          verifyDocInvariants(docRef, { expectNoPending: true, label: 'AUDIT-08b2:E:ref' })
        } finally {
          docTree.destroy()
          docRef.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-AUDIT-R5-SPLIT-SKIP-ADD',
    targetPr: 'Audit R5 Finding 1 P0',
    title: 'StructStore.add and StructBTree.add corrupt store with overlapping clocks when replacing split adjacent Skips',
    run: () => {
      // Part A: Observer applies u0 during undoContentIds after Skip(0,10) was split into [Skip(0,5), Skip(5,5)]
      {
        const doc1 = new Y.Doc()
        doc1.clientID = 1
        /** @type {Array<Uint8Array>} */
        const updates = []
        doc1.on('update', u => updates.push(u))
        doc1.get('text').insert(0, 'abcdefghij') // u0: Item(1, 0, 10)
        doc1.get('other').insert(0, 'Z') // u1: Item(1, 10, 1)

        const doc2 = new Y.Doc()
        doc2.clientID = 2
        Y.applyUpdate(doc2, updates[1])

        let applied = false
        doc2.get('other').observe(() => {
          if (!applied) {
            applied = true
            Y.applyUpdate(doc2, updates[0])
          }
        })
        const ins = Y.createIdSet()
        ins.add(1, 5, 6) // splits Skip(1,0,10) -> [Skip(1,0,5), Skip(1,5,5)], deletes Item(1,10,1)
        Y.undoContentIds(doc2, { inserts: ins, deletes: Y.createIdSet() })

        /** @type {Array<Uint8Array<ArrayBuffer>>} */
        const delUpdates = []
        /** @param {Uint8Array<ArrayBuffer>} u */
        const onUpd = u => { delUpdates.push(u) }
        doc1.on('update', onUpd)
        doc1.get('text').delete(5, 5)
        doc1.off('update', onUpd)
        Y.applyUpdate(doc2, delUpdates[0])

        const sv2 = Y.decodeStateVector(Y.encodeStateVector(doc2))
        assertInvariant(
          doc1.get('text').toString() === 'abcde' && doc2.get('text').toString() === 'abcde' && sv2.get(1) === 11,
          `BUG-AUDIT-R5-SPLIT-SKIP-ADD(PartA): diverged! doc1=${doc1.get('text').toString()}, doc2=${doc2.get('text').toString()}, sv2[1]=${String(sv2.get(1))}`
        )
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-AUDIT-R5-SPLIT-SKIP-ADD:PartA:doc1' })
        verifyDocInvariants(doc2, { expectNoPending: true, label: 'BUG-AUDIT-R5-SPLIT-SKIP-ADD:PartA:doc2' })
        doc1.destroy()
        doc2.destroy()
      }

      // Part B: 4-way split Skip(0,12) partially replaced across interior boundaries (diffStart>0 && diffEnd>0, delCount=4)
      {
        const src = new Y.Doc({ gc: false })
        src.clientID = 1
        /** @type {Array<Uint8Array>} */
        const ups = []
        src.on('update', u => ups.push(u))
        src.get('t0').insert(0, 'ab') // clocks 0..1
        src.get('t1').insert(0, 'cdefghij') // clocks 2..9
        src.get('t2').insert(0, 'kl') // clocks 10..11
        src.get('t3').insert(0, 'Z') // clock 12

        const dst = new Y.Doc({ gc: false })
        dst.clientID = 2
        Y.applyUpdate(dst, ups[3]) // [Skip(0,12), Item(12,1)]
        dst.transact(tr => {
          Y.getItemCleanStart(tr, Y.createID(1, 3))
          Y.getItemCleanStart(tr, Y.createID(1, 6))
          Y.getItemCleanStart(tr, Y.createID(1, 9))
          // Now store[1] = [Skip(0,3), Skip(3,3), Skip(6,3), Skip(9,3), Item(12,1)]
          Y.applyUpdate(dst, ups[1]) // Item(2,8) spans all 4 split Skips with diffStart=2, diffEnd=2!
        })
        Y.applyUpdate(dst, ups[0])
        Y.applyUpdate(dst, ups[2])

        const wireSrc = Y.encodeStateAsUpdate(src)
        const wireDst = Y.encodeStateAsUpdate(dst)
        assertInvariant(
          wireSrc.length === wireDst.length && wireSrc.every((b, i) => b === wireDst[i]),
          'BUG-AUDIT-R5-SPLIT-SKIP-ADD(PartB): wire bytes diverged after 4-way split Skip replacement'
        )
        verifyDocInvariants(dst, { expectNoPending: true, label: 'BUG-AUDIT-R5-SPLIT-SKIP-ADD:PartB:dst' })
        src.destroy()
        dst.destroy()
      }

      // Part C: StructBTree promotion path with pre-existing split Skips + large suffix forcing promotion
      {
        const src = new Y.Doc({ gc: false })
        src.clientID = 1
        /** @type {Array<Uint8Array<ArrayBuffer>>} */
        const ups = []
        src.on('update', u => ups.push(u))
        src.get('head').insert(0, '0123456789') // u0: clocks 0..9
        src.get('mid').insert(0, 'abcdefghij') // u1: clocks 10..19
        const tail = src.get('tail')
        src.transact(() => {
          for (let i = 0; i < 320; i++) {
            tail.insert(0, 'x') // 320 separate items at clocks 20..339
          }
        }) // u2: clocks 20..339

        const dst = new Y.Doc({ gc: false })
        dst.clientID = 2
        Y.applyUpdate(dst, ups[2]) // [Skip(0,20), 320 items]
        dst.transact(tr => {
          // Split Skip(0,20) into 4 pieces [0..5, 5..10, 10..15, 15..20] before batch promotion
          Y.getItemCleanStart(tr, Y.createID(1, 5))
          Y.getItemCleanStart(tr, Y.createID(1, 10))
          Y.getItemCleanStart(tr, Y.createID(1, 15))
          // Single merged update filling clocks 0..19 triggers shiftWork > 256 -> StructBTree promotion
          Y.applyUpdate(dst, Y.mergeUpdates([ups[0], ups[1]]))
        })

        const wireSrc = Y.encodeStateAsUpdate(src)
        const wireDst = Y.encodeStateAsUpdate(dst)
        assertInvariant(
          wireSrc.length === wireDst.length && wireSrc.every((b, i) => b === wireDst[i]),
          'BUG-AUDIT-R5-SPLIT-SKIP-ADD(PartC): wire bytes diverged on StructBTree promotion over split Skips'
        )
        verifyDocInvariants(dst, { expectNoPending: true, label: 'BUG-AUDIT-R5-SPLIT-SKIP-ADD:PartC:dst' })
        src.destroy()
        dst.destroy()
      }
    }
  },
  {
    id: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL',
    targetPr: 'Audit R5 Finding 3 P0',
    title: 'DiffRenderer collectSuggestedChanges breaks on attributed ContentFormat(null) openers, wedging pendingStructs on accept and diverging on reject',
    run: () => {
      // Part A: acceptChanges on plain 'XYZ' inside bold 'hello world!' must integrate cleanly
      // without wedging prevDoc.store.pendingStructs and without swallowing unrelated later 'QQQ'
      {
        const prev = new Y.Doc()
        prev.clientID = 1
        prev.get('text').insert(0, 'hello world!', { bold: true })
        const next = new Y.Doc({ isSuggestionDoc: true })
        next.clientID = 2
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const r = Y.createDiffRenderer(prev, next)

        next.get('text').insert(6, 'XYZ') // (2,0) bold:null, (2,1..3) 'XYZ', (2,4) bold:true
        next.get('text').insert(15, 'QQQ', { bold: true }) // (2,5..7) unrelated suggestion
        r.acceptChanges(Y.createID(2, 1))

        assertInvariant(
          prev.store.pendingStructs === null,
          'BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartA): prevDoc.store.pendingStructs wedged after acceptChanges'
        )
        assertInvariant(
          prev.get('text').toString() === 'hello XYZworld!',
          `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartA): expected 'hello XYZworld!', got ${JSON.stringify(prev.get('text').toString())}`
        )
        const expectedPrev = [
          { type: 'insert', insert: 'hello ', format: { bold: true } },
          { type: 'insert', insert: 'XYZ' },
          { type: 'insert', insert: 'world!', format: { bold: true } }
        ]
        assertInvariant(
          deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal,
          `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartA): prev delta mismatch: ${JSON.stringify(prev.get('text').toDelta().toJSON().children)}`
        )
        verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartA:prev' })
        verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartA:next' })
        prev.destroy()
        next.destroy()
      }

      // Part B: rejectChanges on plain 'XYZ' inside bold 'hello world!' must restore full bold
      // and keep unrelated later 'QQQ' intact without diverging prevDoc vs nextDoc
      {
        const prev = new Y.Doc()
        prev.clientID = 1
        prev.get('text').insert(0, 'hello world!', { bold: true })
        const next = new Y.Doc({ isSuggestionDoc: true })
        next.clientID = 2
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const r = Y.createDiffRenderer(prev, next)

        next.get('text').insert(6, 'XYZ')
        next.get('text').insert(15, 'QQQ', { bold: true })
        r.rejectChanges(Y.createID(2, 1))

        assertInvariant(
          prev.store.pendingStructs === null && next.store.pendingStructs === null,
          'BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartB): pendingStructs left non-null after rejectChanges'
        )
        const expectedPrev = [{ type: 'insert', insert: 'hello world!', format: { bold: true } }]
        const expectedNext = [{ type: 'insert', insert: 'hello world!QQQ', format: { bold: true } }]
        assertInvariant(
          deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal &&
          deepEqualValues(next.get('text').toDelta().toJSON().children, expectedNext).equal,
          `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartB): diverged! prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}, next=${JSON.stringify(next.get('text').toDelta().toJSON().children)}`
        )
        verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartB:prev' })
        verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartB:next' })
        prev.destroy()
        next.destroy()
      }

      // Part C: Suggested unformat (bold: null) inside bold text — both acceptChanges and rejectChanges across gc modes
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prev = new Y.Doc({ gc })
          prev.clientID = 1
          prev.get('text').insert(0, 'hello world!', { bold: true })
          const next = new Y.Doc({ gc, isSuggestionDoc: true })
          next.clientID = 2
          Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
          const r = Y.createDiffRenderer(prev, next)

          next.get('text').format(6, 5, { bold: null }) // (2,0) bold:null, (2,1) bold:true
          if (mode === 'accept') {
            r.acceptChanges(Y.createID(2, 0))
          } else {
            r.rejectChanges(Y.createID(2, 0))
          }
          assertInvariant(
            prev.store.pendingStructs === null &&
            deepEqualValues(prev.get('text').toDelta().toJSON().children, next.get('text').toDelta().toJSON().children).equal,
            `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartC:${mode}:gc=${gc}): prev/next diverged! prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}, next=${JSON.stringify(next.get('text').toDelta().toJSON().children)}`
          )
          verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartC:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(next, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartC:${mode}:gc=${gc}:next` })
          prev.destroy()
          next.destroy()
        }
      }

      // Part D: Adjacent bold + italic suggestions on plain text — rejecting italic must NOT
      // delete bold's closing ContentFormat(bold: null) marker and leak bold onto ' world'
      {
        const prev = new Y.Doc()
        prev.clientID = 1
        prev.get('text').insert(0, 'hello world')
        const next = new Y.Doc({ isSuggestionDoc: true })
        next.clientID = 2
        Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
        const r = Y.createDiffRenderer(prev, next)

        next.get('text').format(0, 5, { bold: true }) // (2,0) bold:true, (2,1) bold:null
        next.get('text').format(5, 5, { italic: true }) // (2,2) italic:true, (2,3) italic:null
        r.rejectChanges(Y.createID(2, 2))

        const expectedNext = [
          { type: 'insert', insert: 'hello', format: { bold: true } },
          { type: 'insert', insert: ' world' }
        ]
        assertInvariant(
          deepEqualValues(next.get('text').toDelta().toJSON().children, expectedNext).equal,
          `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartD): rejecting italic leaked bold! next=${JSON.stringify(next.get('text').toDelta().toJSON().children)}`
        )
        verifyDocInvariants(prev, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartD:prev' })
        verifyDocInvariants(next, { expectNoPending: true, label: 'BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartD:next' })
        prev.destroy()
        next.destroy()
      }

      // Part E (DiffReviewer blocking finding under gc:true): Deleting committed (1,0) bold:true
      // downgrades it to ContentDeleted in nextDoc while prevDocStore still holds live ContentFormat.
      // Baseline lookup must resolve deleted ContentDeleted against _prevDocStore across gc modes.
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prev = new Y.Doc({ gc })
          prev.clientID = 1
          prev.get('text').insert(0, 'hello world!', { bold: true }) // (1,0) bold:true
          const next = new Y.Doc({ gc, isSuggestionDoc: true })
          next.clientID = 2
          Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
          const r = Y.createDiffRenderer(prev, next)

          next.get('text').format(0, 2, { bold: null }) // deletes (1,0) -> ContentDeleted under gc:true; inserts (2,0) bold:true
          next.get('text').insert(6, 'XYZ') // (2,1) bold:null, (2,2..4) 'XYZ', (2,5) bold:true
          next.get('text').insert(15, 'QQQ', { bold: true }) // (2,6..8) unrelated suggestion

          if (mode === 'accept') {
            r.acceptChanges(Y.createID(2, 2))
            const expectedPrev = [
              { type: 'insert', insert: 'hello ', format: { bold: true } },
              { type: 'insert', insert: 'XYZ' },
              { type: 'insert', insert: 'world!', format: { bold: true } }
            ]
            assertInvariant(
              prev.store.pendingStructs === null &&
              deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal,
              `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartE:accept:gc=${gc}): failed! pending=${String(prev.store.pendingStructs !== null)}, prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}`
            )
          } else {
            r.rejectChanges(Y.createID(2, 2))
            const expectedPrev = [{ type: 'insert', insert: 'hello world!', format: { bold: true } }]
            const expectedNext = [
              { type: 'insert', insert: 'he' },
              { type: 'insert', insert: 'llo world!QQQ', format: { bold: true } }
            ]
            assertInvariant(
              prev.store.pendingStructs === null &&
              deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal &&
              deepEqualValues(next.get('text').toDelta().toJSON().children, expectedNext).equal,
              `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartE:reject:gc=${gc}): failed! prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}, next=${JSON.stringify(next.get('text').toDelta().toJSON().children)}`
            )
          }
          verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartE:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(next, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartE:${mode}:gc=${gc}:next` })
          prev.destroy()
          next.destroy()
        }

        // Also test unformatting from index 0 (deleting committed (1,0) directly) + unrelated 'QQQ'
        for (const mode of ['accept', 'reject']) {
          const prev = new Y.Doc({ gc })
          prev.clientID = 1
          prev.get('text').insert(0, 'hello world!', { bold: true })
          const next = new Y.Doc({ gc, isSuggestionDoc: true })
          next.clientID = 2
          Y.applyUpdate(next, Y.encodeStateAsUpdate(prev))
          const r = Y.createDiffRenderer(prev, next)

          next.get('text').format(0, 5, { bold: null }) // deletes (1,0) -> ContentDeleted under gc:true; inserts (2,0) bold:true
          next.get('text').insert(12, 'QQQ', { bold: true }) // (2,1..3) unrelated suggestion
          if (mode === 'accept') {
            r.acceptChanges(Y.createID(1, 0), Y.createID(2, 0))
            const expectedPrev = [
              { type: 'insert', insert: 'hello' },
              { type: 'insert', insert: ' world!', format: { bold: true } }
            ]
            assertInvariant(
              prev.store.pendingStructs === null &&
              deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal,
              `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartE2:accept:gc=${gc}): failed! prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}`
            )
          } else {
            r.rejectChanges(Y.createID(1, 0), Y.createID(2, 0))
            const expectedPrev = [{ type: 'insert', insert: 'hello world!', format: { bold: true } }]
            const expectedNext = [{ type: 'insert', insert: 'hello world!QQQ', format: { bold: true } }]
            assertInvariant(
              prev.store.pendingStructs === null &&
              deepEqualValues(prev.get('text').toDelta().toJSON().children, expectedPrev).equal &&
              deepEqualValues(next.get('text').toDelta().toJSON().children, expectedNext).equal,
              `BUG-AUDIT-R5-RENDERER-FORMAT-NULL(PartE2:reject:gc=${gc}): failed! prev=${JSON.stringify(prev.get('text').toDelta().toJSON().children)}, next=${JSON.stringify(next.get('text').toDelta().toJSON().children)}`
            )
          }
          verifyDocInvariants(prev, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartE2:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(next, { expectNoPending: true, label: `BUG-AUDIT-R5-RENDERER-FORMAT-NULL:PartE2:${mode}:gc=${gc}:next` })
          prev.destroy()
          next.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-AUDIT-R5-MERGESTRUCTS-DOS',
    targetPr: 'Audit R5 Finding 5 P1',
    title: 'cleanupTransactions mergeStructs loop triggers O(N^2) structs.splice storm on descending GC splits and YNode deletion',
    run: () => {
      // Part A: Pure local root.delete(0, 1) on a YNode with N=18,000 pre-deleted prepended children
      // (ContentType.gc walks _start in descending clock order, pushing 18,000 GC structs to _mergeStructs)
      {
        const N = 18000
        const doc = new Y.Doc() // gc: true
        doc.clientID = 1
        const root = doc.get('root')
        const container = new Y.Node()
        root.insert(0, [container])
        doc.transact(() => {
          for (let i = 0; i < N; i++) {
            container.insert(0, 'a') // origin === null => clocks N..1 in reverse list order
          }
        })
        container.delete(0, N)

        const t0 = performance.now()
        root.delete(0, 1)
        const elapsed = performance.now() - t0

        const structs = doc.store.clients.get(1)
        assertInvariant(
          structs !== undefined && structs.length === 2 && structs[0].length === 1 && structs[1].length === N,
          `BUG-AUDIT-R5-MERGESTRUCTS-DOS(PartA): expected 2 compacted structs [len=1, GC len=${N}], got len=${String(structs?.length)}`
        )
        assertInvariant(
          elapsed < 250,
          `BUG-AUDIT-R5-MERGESTRUCTS-DOS(PartA): root.delete O(N^2) mergeStructs storm took ${elapsed.toFixed(1)}ms (expected <250ms)`
        )
        verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-AUDIT-R5-MERGESTRUCTS-DOS:PartA' })
        doc.destroy()
      }

      // Part B: Remote GC split bomb (Client 2 items referencing descending rightOrigin clocks in Client 1's GC)
      // StructBTree splits GC in O(N log N), and cleanupTransactions mergeStructs must NOT fall back to O(N^2) splice!
      {
        const N = 15000
        const doc1 = new Y.Doc() // gc: true
        doc1.clientID = 1
        const root1 = doc1.get('root')
        const sub1 = new Y.Node()
        root1.insert(0, [sub1]) // clock 0
        sub1.insert(0, 'a'.repeat(N)) // clocks 1..N
        root1.delete(0, 1) // compacts children into a single GC(1, 1, N) in doc1.store

        // Build remote update from client 2 with N-1 items referencing rightOrigin=(1, N)..(1, 2)
        // in descending order (splitting GC(1, 1, N) into N GC(1) structs pushed to _mergeStructs)
        const enc = new Y.UpdateEncoderV1()
        encoding.writeVarUint(enc.restEncoder, 1) // 1 client
        encoding.writeVarUint(enc.restEncoder, N - 1) // N-1 structs
        enc.writeClient(2)
        encoding.writeVarUint(enc.restEncoder, 0) // start clock 0
        for (let i = 0; i < N - 1; i++) {
          const rightClock = N - i // N down to 2
          // ContentString (ref=4), hasRightOrigin (BIT7=0x40), and hasOrigin (BIT8=0x80) for i > 0
          if (i === 0) {
            enc.writeInfo(4 | 0x40)
            enc.writeRightID(Y.createID(1, rightClock))
            enc.writeString('x')
          } else {
            enc.writeInfo(4 | 0x40 | 0x80)
            enc.writeLeftID(Y.createID(2, i - 1))
            enc.writeRightID(Y.createID(1, rightClock))
            enc.writeString('x')
          }
        }
        encoding.writeVarUint(enc.restEncoder, 0) // empty deleteSet
        const bomb = enc.toUint8Array()

        const t0 = performance.now()
        Y.applyUpdate(doc1, bomb)
        const elapsed = performance.now() - t0

        const structs1 = doc1.store.clients.get(1)
        assertInvariant(
          structs1 !== undefined && structs1.length === 2 && structs1[0].length === 1 && structs1[1].length === N,
          `BUG-AUDIT-R5-MERGESTRUCTS-DOS(PartB): expected Client 1 re-compacted to [Item(0,1), GC(1,${N})], got len=${String(structs1?.length)}`
        )
        assertInvariant(
          elapsed < 400,
          `BUG-AUDIT-R5-MERGESTRUCTS-DOS(PartB): remote GC split bomb took ${elapsed.toFixed(1)}ms (expected <400ms)`
        )
        verifyDocInvariants(doc1, { expectNoPending: true, label: 'BUG-AUDIT-R5-MERGESTRUCTS-DOS:PartB' })
        doc1.destroy()
      }
    }
  },
  {
    id: 'BUG-UPDATES-01-MERGE-QUADRATIC',
    targetPr: 'UPDATES-01',
    title: 'mergeUpdates/mergeUpdatesV2 suffer O(K^2) quadratic collapse on reverse, shuffled, and overlapping updates',
    run: () => {
      const K = 5000
      const d = new Y.Doc()
      d.clientID = 1
      const t = d.get('t')
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const fwdV1 = []
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const fwdV2 = []
      /** @type {Array<Uint8Array<ArrayBuffer>>} */
      const overlapV1 = []
      d.on('update', u => fwdV1.push(u))
      d.on('updateV2', u => fwdV2.push(u))
      for (let i = 0; i < K; i++) {
        t.insert(t.length, 'ab')
        overlapV1.push(i > 0 ? Y.mergeUpdates([fwdV1[i - 1], fwdV1[i]]) : fwdV1[0])
      }
      const revV1 = fwdV1.slice().reverse()
      const revV2 = fwdV2.slice().reverse()
      // Deterministic Fisher-Yates shuffle of fwdV1
      const shufV1 = fwdV1.slice()
      let s = 20261130
      for (let i = shufV1.length - 1; i > 0; i--) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0
        const j = s % (i + 1)
        const tmp = shufV1[i]
        shufV1[i] = shufV1[j]
        shufV1[j] = tmp
      }

      const refV1 = Y.mergeUpdates(fwdV1)
      const refV2 = Y.mergeUpdatesV2(fwdV2)

      const tRev1 = performance.now()
      const gotRevV1 = Y.mergeUpdates(revV1)
      const dtRev1 = performance.now() - tRev1

      const tShuf1 = performance.now()
      const gotShufV1 = Y.mergeUpdates(shufV1)
      const dtShuf1 = performance.now() - tShuf1

      const tOv1 = performance.now()
      const gotOvV1 = Y.mergeUpdates(overlapV1)
      const dtOv1 = performance.now() - tOv1

      const tRev2 = performance.now()
      const gotRevV2 = Y.mergeUpdatesV2(revV2)
      const dtRev2 = performance.now() - tRev2

      const eqBytes = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) =>
        a.length === b.length && a.every((v, i) => v === b[i])

      assertInvariant(eqBytes(gotRevV1, refV1), 'BUG-UPDATES-01: revV1 merged bytes diverged from fwdV1')
      assertInvariant(eqBytes(gotShufV1, refV1), 'BUG-UPDATES-01: shufV1 merged bytes diverged from fwdV1')
      assertInvariant(eqBytes(gotOvV1, refV1), 'BUG-UPDATES-01: overlapV1 merged bytes diverged from fwdV1')
      assertInvariant(eqBytes(gotRevV2, refV2), 'BUG-UPDATES-01: revV2 merged bytes diverged from fwdV2')
      assertInvariant(
        dtRev1 < 60 && dtShuf1 < 60 && dtOv1 < 80 && dtRev2 < 80,
        `BUG-UPDATES-01: O(K^2) compaction regression (K=${K}): revV1=${dtRev1.toFixed(1)}ms, shufV1=${dtShuf1.toFixed(1)}ms, overlapV1=${dtOv1.toFixed(1)}ms, revV2=${dtRev2.toFixed(1)}ms`
      )
      d.destroy()
    }
  },
  {
    id: 'BUG-UPDATES-02-EXCLUDE-SPLICE',
    targetPr: 'UPDATES-02',
    title: 'BlockSet.exclude suffers O(N^2) structs.splice DoS on many disjoint excluded ranges during sync',
    run: () => {
      // Part A: End-to-end applyUpdate sync when receiver has 7,999 real disjoint Skips (triggers
      // ss.exclude(knownState) with 8,000 d=2 structs.splice shifts over 24,000 independent map attrs)
      {
        const N = 24000
        const src = new Y.Doc({ gc: false })
        src.clientID = 1
        const m = src.get('m')
        src.transact(() => {
          for (let i = 0; i < N; i++) {
            m.setAttr('k' + i, i)
          }
        })
        const fullUpdate = Y.encodeStateAsUpdate(src)

        // Receiver already has clocks [0..2), [3..5), [6..8), ... (8,000 disjoint len-2 known ranges, 7,999 Skips)
        const knownIds = Y.createIdSet()
        for (let i = 0; i < N; i += 3) {
          knownIds.add(1, i, 2)
        }
        const partial = Y.intersectUpdateWithContentIds(fullUpdate, { inserts: knownIds, deletes: Y.createIdSet() })

        const dst = new Y.Doc({ gc: false })
        dst.clientID = 2
        Y.applyUpdate(dst, partial)
        assertInvariant(
          dst.store.pendingStructs === null && dst.store.skips.clients.get(1)?.getIds().length === 7999,
          `BUG-UPDATES-02(PartA): expected 7999 integrated Skips with no pending, got skips=${String(dst.store.skips.clients.get(1)?.getIds().length)}`
        )

        const t0 = performance.now()
        Y.applyUpdate(dst, fullUpdate) // triggers ss.exclude(knownState) with 8,000 d=2 splices!
        const elapsed = performance.now() - t0

        const wireSrc = Y.encodeStateAsUpdate(src)
        const wireDst = Y.encodeStateAsUpdate(dst)
        assertInvariant(
          wireSrc.length === wireDst.length && wireSrc.every((b, i) => b === wireDst[i]),
          'BUG-UPDATES-02(PartA): wire bytes diverged after applyUpdate over 7,999 disjoint Skips'
        )
        assertInvariant(
          elapsed < 120,
          `BUG-UPDATES-02(PartA): applyUpdate/BlockSet.exclude O(N^2) took ${elapsed.toFixed(1)}ms (expected <120ms)`
        )
        verifyDocInvariants(dst, { expectNoPending: true, label: 'BUG-UPDATES-02:PartA:dst' })
        src.destroy()
        dst.destroy()
      }

      // Part B: Multi-range splits on single multi-char Item + leading/trailing/full exclusion parity
      {
        const src = new Y.Doc({ gc: false })
        src.clientID = 1
        src.get('t').insert(0, '0123456789') // single Item(1, 0, 10)
        const fullUpdate = Y.encodeStateAsUpdate(src)

        // Receiver already has clocks [0..2), [4..6), [8..10) -> exclude splits single Item(0,10) 4 times!
        const knownIds = Y.createIdSet()
        knownIds.add(1, 0, 2)
        knownIds.add(1, 4, 2)
        knownIds.add(1, 8, 2)
        const partial = Y.intersectUpdateWithContentIds(fullUpdate, { inserts: knownIds, deletes: Y.createIdSet() })

        const dst = new Y.Doc({ gc: false })
        dst.clientID = 2
        Y.applyUpdate(dst, partial)
        Y.applyUpdate(dst, fullUpdate)

        const wireSrc = Y.encodeStateAsUpdate(src)
        const wireDst = Y.encodeStateAsUpdate(dst)
        assertInvariant(
          wireSrc.length === wireDst.length && wireSrc.every((b, i) => b === wireDst[i]),
          'BUG-UPDATES-02(PartB): wire bytes diverged on multi-split single-Item exclusion'
        )
        // Re-applying fullUpdate when 100% already known (full exclusion -> empty client) must be a clean no-op
        Y.applyUpdate(dst, fullUpdate)
        const wireDst2 = Y.encodeStateAsUpdate(dst)
        assertInvariant(
          wireSrc.length === wireDst2.length && wireSrc.every((b, i) => b === wireDst2[i]),
          'BUG-UPDATES-02(PartB): wire bytes diverged after 100% known replay'
        )
        verifyDocInvariants(dst, { expectNoPending: true, label: 'BUG-UPDATES-02:PartB:dst' })
        src.destroy()
        dst.destroy()
      }
    }
  },
  {
    id: 'BUG-PERF-SEARCHMARKER-QUADRATIC',
    targetPr: 'PERF-SEARCHMARKER',
    title: 'findMarker walk-left loop disables search markers on YNode child lists and causes O(N^2) push/insert in transact',
    run: () => {
      // Part A: YArray<Y.Node> separate transactions (ContentType is never mergeable, yet findMarker
      // walked all the way back to index 0 on every push/get -> O(N^2) and markers.length === 1!)
      {
        const N = 8000
        const d = new Y.Doc()
        d.clientID = 1
        const a = d.get('a')
        const t0 = performance.now()
        for (let i = 0; i < N; i++) {
          a.push([new Y.Node()])
        }
        const elapsed = performance.now() - t0
        assertInvariant(
          a._searchMarker !== null && a._searchMarker.length >= 20,
          `BUG-PERF-SEARCHMARKER(PartA): searchMarker collapsed to ${String(a._searchMarker?.length)} on YArray<Y.Node>`
        )
        assertInvariant(
          elapsed < 350,
          `BUG-PERF-SEARCHMARKER(PartA): YArray<Y.Node> push (N=${N}) O(N^2) took ${elapsed.toFixed(1)}ms (expected <350ms)`
        )
        assertInvariant(a.length === N && a.get(0) instanceof Y.Node && a.get(N / 2) instanceof Y.Node && a.get(N - 1) instanceof Y.Node, 'BUG-PERF-SEARCHMARKER(PartA): lookup mismatch')
        a.delete(N / 2, 10)
        a.insert(N / 2, [new Y.Node()])
        assertInvariant(a.length === N - 9, 'BUG-PERF-SEARCHMARKER(PartA): post-edit length mismatch')
        verifyDocInvariants(d, { expectNoPending: true, label: 'BUG-PERF-SEARCHMARKER:PartA' })
        d.destroy()
      }

      // Part B: YArray.push([i]) inside a single transact + mergeWith marker folding + parity vs _searchMarker = null
      {
        const N = 12000
        const d = new Y.Doc()
        d.clientID = 1
        const a = d.get('a')
        let midTxMarkers = 0
        const t0 = performance.now()
        d.transact(() => {
          for (let i = 0; i < N; i++) {
            a.push([i])
          }
          midTxMarkers = a._searchMarker !== null ? a._searchMarker.length : 0
        })
        const elapsed = performance.now() - t0
        assertInvariant(
          midTxMarkers >= 20,
          `BUG-PERF-SEARCHMARKER(PartB): mid-transact searchMarker collapsed to ${midTxMarkers}`
        )
        assertInvariant(
          elapsed < 250,
          `BUG-PERF-SEARCHMARKER(PartB): YArray.push inside transact (N=${N}) O(N^2) took ${elapsed.toFixed(1)}ms (expected <250ms)`
        )
        assertInvariant(
          a._searchMarker !== null && a._searchMarker.length === 1,
          `BUG-PERF-SEARCHMARKER(PartB): expected merged ContentAny to fold markers to 1, got ${String(a._searchMarker?.length)}`
        )
        assertInvariant(a.length === N && a.get(0) === 0 && a.get(N / 2) === N / 2 && a.get(N - 1) === N - 1, 'BUG-PERF-SEARCHMARKER(PartB): content mismatch')
        verifyDocInvariants(d, { expectNoPending: true, label: 'BUG-PERF-SEARCHMARKER:PartB' })
        d.destroy()
      }

      // Part C: Formatted YText.insert(end) with alternating formats + mid-transact & post-transact edits
      {
        const N = 8000
        const dFast = new Y.Doc()
        dFast.clientID = 1
        const tFast = dFast.get('t')
        let midTxMarkers = 0
        const t0 = performance.now()
        dFast.transact(() => {
          for (let i = 0; i < N; i++) {
            const fmt = i % 500 === 0 ? { bold: true } : i % 500 === 250 ? { bold: null } : undefined
            tFast.insert(tFast.length, 'a', fmt)
          }
          midTxMarkers = tFast._searchMarker !== null ? tFast._searchMarker.length : 0
          // Exercise mid-transact delete & interior insert while unmerged items hold markers
          tFast.delete(1000, 200)
          tFast.insert(2500, 'XYZ', { italic: true })
        })
        const elapsed = performance.now() - t0
        assertInvariant(
          midTxMarkers >= 20,
          `BUG-PERF-SEARCHMARKER(PartC): mid-transact formatted searchMarker collapsed to ${midTxMarkers}`
        )
        assertInvariant(
          elapsed < 250,
          `BUG-PERF-SEARCHMARKER(PartC): formatted YText.insert inside transact (N=${N}) O(N^2) took ${elapsed.toFixed(1)}ms (expected <250ms)`
        )
        verifyDocInvariants(dFast, { expectNoPending: true, label: 'BUG-PERF-SEARCHMARKER:PartC:afterTx1' })
        // Follow-up post-merge edits exercising migrated markers + marker.formats
        tFast.insert(3200, 'Q', { underline: true })
        tFast.delete(4100, 150)
        verifyDocInvariants(dFast, { expectNoPending: true, label: 'BUG-PERF-SEARCHMARKER:PartC:afterTx2' })
        dFast.destroy()
      }

      // Part D: Byte-exact wire parity vs `_searchMarker = null` reference on alternating-format transact + follow-up edits
      {
        const N = 1500
        /** @param {Y.Doc} doc @param {boolean} disableMarkers */
        const runScenario = (doc, disableMarkers) => {
          doc.clientID = 1
          const t = doc.get('t')
          if (disableMarkers) t._searchMarker = null
          doc.transact(() => {
            for (let i = 0; i < N; i++) {
              const fmt = i % 100 === 0 ? { bold: true } : i % 100 === 50 ? { bold: null } : undefined
              t.insert(t.length, 'a', fmt)
            }
            t.delete(300, 80)
            t.insert(700, 'XYZ', { italic: true })
          })
          t.insert(900, 'Q', { underline: true })
          t.delete(1100, 75)
          return Y.encodeStateAsUpdate(doc)
        }
        const dFast = new Y.Doc()
        const dRef = new Y.Doc()
        const wireFast = runScenario(dFast, false)
        const wireRef = runScenario(dRef, true)
        assertInvariant(
          wireFast.length === wireRef.length && wireFast.every((b, i) => b === wireRef[i]),
          'BUG-PERF-SEARCHMARKER(PartD): wire bytes diverged from _searchMarker=null reference'
        )
        verifyDocInvariants(dFast, { expectNoPending: true, label: 'BUG-PERF-SEARCHMARKER:PartD:fast' })
        dFast.destroy()
        dRef.destroy()
      }
    }
  },
  {
    id: 'BUG-AUDIT-R6-RENDERER-FORMAT-SYNC',
    targetPr: 'Audit R6 Findings 1-2 P1',
    title: 'DiffRenderer collectSuggestedChanges misses deleted committed format openers and fails to close on deleted-format reconciliation or unattributed non-null formats',
    run: () => {
      // Part A (Audit R6 Finding 1): Unformat prefix of bold text -> deletes E0(1,0) without inserting an opener,
      // inserts closing C1(2,0) after 'AAA'. Both acceptChanges(1,0) and rejectChanges(1,0) must collect C1 across gc modes.
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          prevDoc.get('t').insert(0, 'AAABBB', { bold: true })
          const nextDoc = new Y.Doc({ gc, isSuggestionDoc: true })
          nextDoc.clientID = 2
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const r = Y.createDiffRenderer(prevDoc, nextDoc)
          nextDoc.get('t').format(0, 3, { bold: null }) // deletes E0(1,0), inserts C1(2,0): bold=true

          if (mode === 'accept') {
            r.acceptChanges(Y.createID(1, 0))
            const expected = [
              { type: 'insert', insert: 'AAA' },
              { type: 'insert', insert: 'BBB', format: { bold: true } }
            ]
            assertInvariant(
              prevDoc.store.pendingStructs === null &&
              r.inserts.isEmpty() && r.deletes.isEmpty() &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expected).equal &&
              deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expected).equal,
              `BUG-AUDIT-R6-RENDERER(PartA:accept:gc=${gc}): diverged or leaked C1! prev=${JSON.stringify(prevDoc.get('t').toDelta().toJSON().children)}, next=${JSON.stringify(nextDoc.get('t').toDelta().toJSON().children)}, insEmpty=${r.inserts.isEmpty()}, delEmpty=${r.deletes.isEmpty()}`
            )
          } else {
            r.rejectChanges(Y.createID(1, 0))
            const expected = [{ type: 'insert', insert: 'AAABBB', format: { bold: true } }]
            assertInvariant(
              prevDoc.store.pendingStructs === null &&
              r.inserts.isEmpty() && r.deletes.isEmpty() &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expected).equal &&
              deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expected).equal,
              `BUG-AUDIT-R6-RENDERER(PartA:reject:gc=${gc}): diverged or leaked C1! prev=${JSON.stringify(prevDoc.get('t').toDelta().toJSON().children)}, next=${JSON.stringify(nextDoc.get('t').toDelta().toJSON().children)}, insEmpty=${r.inserts.isEmpty()}, delEmpty=${r.deletes.isEmpty()}`
            )
          }
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartA:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartA:${mode}:gc=${gc}:next` })
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part B (Audit R6 Finding 1 mid-document): "012"[red] "AAABBB"[blue] -> format(3, 3, { color: 'red' })
      // deletes committed E_blue and inserts closing C_blue after 'AAA' (no opener inserted).
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          const pt = prevDoc.get('t')
          pt.insert(0, '012', { color: 'red' })
          pt.insert(3, 'AAABBB', { color: 'blue' })
          const nextDoc = new Y.Doc({ gc, isSuggestionDoc: true })
          nextDoc.clientID = 2
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const r = Y.createDiffRenderer(prevDoc, nextDoc)
          nextDoc.get('t').format(3, 3, { color: 'red' })
          // Locate the deleted committed color='blue' marker ID
          /** @type {Array<Y.ID>} */
          const delIds = []
          r.deletes.forEach((range, client) => {
            delIds.push(Y.createID(client, range.clock))
          })
          assertInvariant(delIds.length > 0, `BUG-AUDIT-R6-RENDERER(PartB:${mode}:gc=${gc}): expected committed format delete`)
          if (mode === 'accept') {
            r.acceptChanges(delIds[0])
            const expected = [
              { type: 'insert', insert: '012AAA', format: { color: 'red' } },
              { type: 'insert', insert: 'BBB', format: { color: 'blue' } }
            ]
            assertInvariant(
              r.inserts.isEmpty() && r.deletes.isEmpty() &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expected).equal &&
              deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expected).equal,
              `BUG-AUDIT-R6-RENDERER(PartB:accept:gc=${gc}): mid-doc format delete diverged!`
            )
          } else {
            r.rejectChanges(delIds[0])
            const expected = [
              { type: 'insert', insert: '012', format: { color: 'red' } },
              { type: 'insert', insert: 'AAABBB', format: { color: 'blue' } }
            ]
            assertInvariant(
              r.inserts.isEmpty() && r.deletes.isEmpty() &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expected).equal &&
              deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expected).equal,
              `BUG-AUDIT-R6-RENDERER(PartB:reject:gc=${gc}): mid-doc format reject diverged!`
            )
          }
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartB:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartB:${mode}:gc=${gc}:next` })
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part C (Audit R6 Finding 2 — deleted committed format reconciliation):
      // Extend yellow leftward over 'AAA' -> inserts O1(yellow) and deletes committed E2(yellow) (no closer).
      // Unrelated suggestion 'ZZZ' inside 'BBBCCC' must NOT be swallowed by acceptChanges(O1) or rejectChanges(O1).
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          const pt = prevDoc.get('t')
          pt.insert(0, 'AAA')
          pt.insert(3, 'BBBCCC', { color: 'yellow' })
          const nextDoc = new Y.Doc({ gc, isSuggestionDoc: true })
          nextDoc.clientID = 2
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const r = Y.createDiffRenderer(prevDoc, nextDoc)
          nextDoc.get('t').format(0, 3, { color: 'yellow' }) // O1: (2,0) yellow, deletes E2
          nextDoc.get('t').insert(6, 'ZZZ', { color: 'yellow' }) // unrelated suggestion (2,1..3)

          if (mode === 'accept') {
            r.acceptChanges(Y.createID(2, 0))
            assertInvariant(
              r.deletes.isEmpty() &&
              prevDoc.get('t').toString() === 'AAABBBCCC' &&
              nextDoc.get('t').toString() === 'AAABBBZZZCCC' &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, [{ type: 'insert', insert: 'AAABBBCCC', format: { color: 'yellow' } }]).equal,
              `BUG-AUDIT-R6-RENDERER(PartC:accept:gc=${gc}): swallowed unrelated ZZZ or leaked delete! prev=${prevDoc.get('t').toString()}, next=${nextDoc.get('t').toString()}, delEmpty=${r.deletes.isEmpty()}`
            )
          } else {
            r.rejectChanges(Y.createID(2, 0))
            const expectedPrev = [
              { type: 'insert', insert: 'AAA' },
              { type: 'insert', insert: 'BBBCCC', format: { color: 'yellow' } }
            ]
            const expectedNext = [
              { type: 'insert', insert: 'AAA' },
              { type: 'insert', insert: 'BBBZZZCCC', format: { color: 'yellow' } }
            ]
            assertInvariant(
              r.deletes.isEmpty() &&
              prevDoc.get('t').toString() === 'AAABBBCCC' &&
              nextDoc.get('t').toString() === 'AAABBBZZZCCC' &&
              deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expectedPrev).equal &&
              deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expectedNext).equal,
              `BUG-AUDIT-R6-RENDERER(PartC:reject:gc=${gc}): destroyed unrelated ZZZ or leaked delete! delEmpty=${r.deletes.isEmpty()}, prev=${JSON.stringify(prevDoc.get('t').toDelta().toJSON().children)}, next=${JSON.stringify(nextDoc.get('t').toDelta().toJSON().children)}`
            )
          }
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartC:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartC:${mode}:gc=${gc}:next` })
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part D (Audit R6 Finding 2 — unattributed live non-null ContentFormat reconciliation):
      // "AAA" [E3: color='green'] "BBBCCC" -> format(0, 3, { color: 'yellow' }) stops at E3(green) without emitting null.
      // Unrelated 'ZZZ' inside green 'BBBCCC' must NOT be swallowed by acceptChanges(O1) or rejectChanges(O1).
      for (const gc of [false, true]) {
        for (const mode of ['accept', 'reject']) {
          const prevDoc = new Y.Doc({ gc })
          prevDoc.clientID = 1
          const pt = prevDoc.get('t')
          pt.insert(0, 'AAA')
          pt.insert(3, 'BBBCCC', { color: 'green' })
          const nextDoc = new Y.Doc({ gc, isSuggestionDoc: true })
          nextDoc.clientID = 2
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
          const r = Y.createDiffRenderer(prevDoc, nextDoc)
          nextDoc.get('t').format(0, 3, { color: 'yellow' }) // O1: (2,0) yellow, reconciled by unattributed E3(green)
          nextDoc.get('t').insert(6, 'ZZZ', { color: 'green' }) // unrelated suggestion

          if (mode === 'accept') {
            r.acceptChanges(Y.createID(2, 0))
            assertInvariant(
              prevDoc.get('t').toString() === 'AAABBBCCC' &&
              nextDoc.get('t').toString() === 'AAABBBZZZCCC',
              `BUG-AUDIT-R6-RENDERER(PartD:accept:gc=${gc}): unattributed non-null format failed to close! prev=${prevDoc.get('t').toString()}`
            )
          } else {
            r.rejectChanges(Y.createID(2, 0))
            assertInvariant(
              prevDoc.get('t').toString() === 'AAABBBCCC' &&
              nextDoc.get('t').toString() === 'AAABBBZZZCCC',
              `BUG-AUDIT-R6-RENDERER(PartD:reject:gc=${gc}): unattributed non-null format failed to close! next=${nextDoc.get('t').toString()}`
            )
          }
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartD:${mode}:gc=${gc}:prev` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartD:${mode}:gc=${gc}:next` })
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Part E (Audit R6b Finding 1): Multi-hop `.redone` chain (format -> userUm.undo -> userUm.redo -> rejectChanges)
      // must follow the full `.redone` chain so committed E2(1,3) is shipped in Pass 2 deletes alongside E2_hop2.
      for (const gc of [false, true]) {
        const prevDoc = new Y.Doc({ gc })
        prevDoc.clientID = 1
        const pt = prevDoc.get('t')
        pt.insert(0, 'AAA')
        pt.insert(3, 'BBBCCC', { color: 'yellow' })
        const nextDoc = new Y.Doc({ gc, isSuggestionDoc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const r = Y.createDiffRenderer(prevDoc, nextDoc)
        const nt = nextDoc.get('t')
        const userUm = new Y.UndoManager(nt, { captureTimeout: 0 })
        try {
          nt.format(0, 3, { color: 'yellow' }) // O1(2,0), deletes E2(1,3)
          userUm.undo() // E2(1,3) -> E2_hop1(2,1), deletes O1(2,0)
          userUm.redo() // O1(2,0) -> O1_hop1(2,2), deletes E2_hop1(2,1)
          r.rejectChanges(Y.createID(2, 2))
          const expected = [
            { type: 'insert', insert: 'AAA' },
            { type: 'insert', insert: 'BBBCCC', format: { color: 'yellow' } }
          ]
          assertInvariant(
            r.inserts.isEmpty() && r.deletes.isEmpty() &&
            deepEqualValues(prevDoc.get('t').toDelta().toJSON().children, expected).equal &&
            deepEqualValues(nextDoc.get('t').toDelta().toJSON().children, expected).equal,
            `BUG-AUDIT-R6-RENDERER(PartE:multi-hop:gc=${gc}): multi-hop redone leaked E2! insEmpty=${r.inserts.isEmpty()}, delEmpty=${r.deletes.isEmpty()}`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartE:gc=${gc}:prev` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-AUDIT-R6-RENDERER:PartE:gc=${gc}:next` })
        } finally {
          userUm.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-WRITE-SURROGATE-SLICE',
    title: 'Item.write & ContentString.write slice surrogate pairs raw, causing V1/V2 wire divergence and lone-surrogate corruption',
    targetPr: 'PR #5',
    run: () => {
      const hasLoneSurrogate = (/** @type {string} */ s) => {
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i)
          if (c >= 0xD800 && c <= 0xDBFF) {
            const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
            if (next < 0xDC00 || next > 0xDFFF) return true
            i++
          } else if (c >= 0xDC00 && c <= 0xDFFF) {
            return true
          }
        }
        return false
      }

      // Part A: intersectUpdateWithContentIds V1 vs V2 slicing '😀😀' at [0,1) and [3,4)
      {
        const doc = new Y.Doc()
        doc.clientID = 1
        doc.get('t').insert(0, '😀😀')
        const u1 = Y.encodeStateAsUpdate(doc)
        const u2 = Y.encodeStateAsUpdateV2(doc)
        const cids = Y.createContentIds()
        cids.inserts.add(1, 0, 1)
        cids.inserts.add(1, 3, 1)
        const i1 = Y.intersectUpdateWithContentIds(u1, cids)
        const i2 = Y.intersectUpdateWithContentIdsV2(u2, cids)
        const d1 = Y.decodeUpdate(i1)
        const d2 = Y.decodeUpdateV2(i2)
        const s1 = d1.structs.filter(s => s instanceof Y.Item).map(s => s.content.getContent().join(''))
        const s2 = d2.structs.filter(s => s instanceof Y.Item).map(s => s.content.getContent().join(''))
        assertInvariant(
          s1.length === 2 && s2.length === 2 &&
          s1[0] === '\uFFFD' && s1[1] === '\uFFFD' &&
          s2[0] === '\uFFFD' && s2[1] === '\uFFFD' &&
          !hasLoneSurrogate(s2[0]) && !hasLoneSurrogate(s2[1]),
          `BUG-WRITE-SURROGATE-SLICE(A): V1/V2 diverged or emitted lone surrogates! s1=${JSON.stringify(s1)}, s2=${JSON.stringify(s2)}`
        )
        doc.destroy()
      }

      // Part B: Middle slice [1, 3) (both offset > 0 and offsetEnd > 0) on '😀😀'
      {
        const doc = new Y.Doc()
        doc.clientID = 1
        doc.get('t').insert(0, '😀😀')
        const u1 = Y.encodeStateAsUpdate(doc)
        const u2 = Y.encodeStateAsUpdateV2(doc)
        const cids = Y.createContentIds()
        cids.inserts.add(1, 1, 2)
        const d1 = Y.decodeUpdate(Y.intersectUpdateWithContentIds(u1, cids))
        const d2 = Y.decodeUpdateV2(Y.intersectUpdateWithContentIdsV2(u2, cids))
        const s1 = d1.structs.filter(s => s instanceof Y.Item).map(s => s.content.getContent().join(''))
        const s2 = d2.structs.filter(s => s instanceof Y.Item).map(s => s.content.getContent().join(''))
        assertInvariant(
          s1.length === 1 && s2.length === 1 &&
          s1[0] === '\uFFFD\uFFFD' && s2[0] === '\uFFFD\uFFFD',
          `BUG-WRITE-SURROGATE-SLICE(B:mid): expected ['\\uFFFD\\uFFFD'], got s1=${JSON.stringify(s1)}, s2=${JSON.stringify(s2)}`
        )
        doc.destroy()
      }

      // Part C: Cross-client V2 concatenation via encodeStateAsUpdateV2 with mid-surrogate target state vector
      {
        const doc = new Y.Doc()
        doc.clientID = 1
        doc.get('t').insert(0, '😀')
        const doc2 = new Y.Doc()
        doc2.clientID = 2
        doc2.get('t').insert(0, '😀')
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(doc2))
        // Client 2 written first (high clientID), sliced [0,1) -> high surrogate; client 1 sliced [1,2) -> low surrogate
        const cids = Y.createContentIds()
        cids.inserts.add(2, 0, 1)
        cids.inserts.add(1, 1, 1)
        const u2 = Y.intersectUpdateWithContentIdsV2(Y.encodeStateAsUpdateV2(doc), cids)
        const dec = Y.decodeUpdateV2(u2)
        const strs = dec.structs.filter(s => s instanceof Y.Item).map(s => s.content.getContent().join(''))
        assertInvariant(
          strs.length === 2 && strs[0] === '\uFFFD' && strs[1] === '\uFFFD' && !strs.some(hasLoneSurrogate),
          `BUG-WRITE-SURROGATE-SLICE(C:crossClient): V2 combined cross-client lone surrogates! strs=${JSON.stringify(strs)}`
        )
        doc.destroy()
        doc2.destroy()
      }

      // Part D: Direct ContentString.prototype.write(encoder, offset, offsetEnd) on UpdateEncoderV2
      {
        const cs = new Y.ContentString('😀😀')
        const enc = new Y.UpdateEncoderV2()
        cs.write(enc, 0, 3) // [0,1) -> \uFFFD
        cs.write(enc, 3, 0) // [3,4) -> \uFFFD
        cs.write(enc, 1, 1) // [1,3) -> \uFFFD\uFFFD
        const dec = new Y.UpdateDecoderV2(decoding.createDecoder(enc.toUint8Array()))
        const a = dec.readString()
        const b = dec.readString()
        const c = dec.readString()
        assertInvariant(
          a === '\uFFFD' && b === '\uFFFD' && c === '\uFFFD\uFFFD',
          `BUG-WRITE-SURROGATE-SLICE(D:ContentString.write): got [${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(c)}]`
        )
      }
    }
  },
  {
    id: 'BUG-MERGE-IDSET-QUADRATIC',
    title: 'mergeIdSets and mergeIdMaps suffer O(C*K) quadratic lookup blowup across many distinct clients (UPDATES-05)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: mergeIdSets with K=8000 single-client IdSets (distinct clients -> 32M Map.get before fix)
      {
        const K = 8000
        /** @type {Array<Y.IdSet>} */
        const sets = []
        for (let i = 0; i < K; i++) {
          const s = Y.createIdSet()
          s.add(i + 1, 0, 3)
          sets.push(s)
        }
        const t0 = performance.now()
        const merged = Y.mergeIdSets(sets)
        const elapsed = performance.now() - t0
        assertInvariant(
          merged.clients.size === K && merged.has(1, 0) && merged.has(K, 2) && !merged.has(K, 3),
          `BUG-MERGE-IDSET-QUADRATIC(A): merged size=${merged.clients.size}`
        )
        assertInvariant(
          elapsed < 120,
          `BUG-MERGE-IDSET-QUADRATIC(A:IdSet): K=${K} distinct clients took ${elapsed.toFixed(1)}ms (expected <120ms, O(K) single-pass)`
        )
      }

      // Part B: mergeIdMaps with K=8000 single-client IdMaps (distinct clients -> 32M Map.get before fix)
      {
        const K = 8000
        const attr = Y.createContentAttribute('author', 'alice')
        /** @type {Array<Y.IdMap<any>>} */
        const maps = []
        for (let i = 0; i < K; i++) {
          const m = Y.createIdMap()
          m.add(i + 1, 0, 2, [attr])
          maps.push(m)
        }
        const t0 = performance.now()
        const merged = Y.mergeIdMaps(maps)
        const elapsed = performance.now() - t0
        assertInvariant(
          merged.clients.size === K && merged.attrs.size === 1 && merged.has(K, 1),
          `BUG-MERGE-IDSET-QUADRATIC(B): merged size=${merged.clients.size}, attrs=${merged.attrs.size}`
        )
        assertInvariant(
          elapsed < 150,
          `BUG-MERGE-IDSET-QUADRATIC(B:IdMap): K=${K} distinct clients took ${elapsed.toFixed(1)}ms (expected <150ms, O(K) single-pass)`
        )
      }

      // Part C: Overlapping/adjacent/empty multi-client merge parity + non-aliasing after subsequent .add()
      {
        const s1 = Y.createIdSet()
        s1.add(1, 10, 5)
        s1.add(2, 0, 3)
        const s2 = Y.createIdSet()
        s2.add(1, 0, 12) // overlaps [10,15)
        s2.add(3, 5, 2)
        const s3 = Y.createIdSet()
        s3.add(1, 15, 4) // adjacent to [0,15)
        const m = Y.mergeIdSets([s1, s2, s3])
        // Mutating merged must NOT alias input IdRange instances (ID-COPY-2 invariant)
        m.add(2, 3, 5)
        m.add(3, 7, 5)
        assertInvariant(
          !s1.has(2, 3) && !s2.has(3, 7) &&
          m.has(1, 0) && m.has(1, 18) && !m.has(1, 19) &&
          m.has(2, 7) && m.has(3, 11),
          'BUG-MERGE-IDSET-QUADRATIC(C:IdSet): overlap/adjacency or aliasing failure'
        )
        const a1 = Y.createContentAttribute('k', 'v1')
        const a2 = Y.createContentAttribute('k', 'v2')
        const a1Dup = Y.createContentAttribute('k', 'v1')
        const im1 = Y.createIdMap()
        im1.add(1, 0, 5, [a1])
        const im2 = Y.createIdMap()
        im2.add(1, 3, 5, [a2])
        im2.add(2, 0, 4, [a1Dup])
        const im = Y.mergeIdMaps([im1, im2])
        const r1 = im.clients.get(1)?.getIds() || []
        assertInvariant(
          im.attrs.size === 2 &&
          r1.length === 3 &&
          r1[0].clock === 0 && r1[0].len === 3 && r1[0].attrs.length === 1 &&
          r1[1].clock === 3 && r1[1].len === 2 && r1[1].attrs.length === 2 &&
          r1[2].clock === 5 && r1[2].len === 3 && r1[2].attrs.length === 1 &&
          (im.clients.get(2)?.getIds()[0].attrs[0] === r1[0].attrs[0]),
          'BUG-MERGE-IDSET-QUADRATIC(C:IdMap): overlap/dedup mismatch'
        )
      }
    }
  },
  {
    id: 'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES',
    title: 'mergeIdSets falsely marks AttrRanges from IdMap as sorted=true, breaking covers(), equalIdSets(), and wire roundtrip (Audit R8 Finding 1 P1)',
    targetPr: 'PR #5',
    run: () => {
      // Part A: Single-source IdMap (AttrRanges) with contiguous differing-attribute ranges [0,5) + [5,5)
      {
        const im = Y.createIdMap()
        im.add(1, 0, 5, [Y.createContentAttribute('author', 'alice')])
        im.add(1, 5, 5, [Y.createContentAttribute('author', 'bob')])
        const imAsSet = /** @type {Y.IdSet} */ (/** @type {unknown} */ (im))
        const merged = Y.mergeIdSets([imAsSet])
        const expected = Y.createIdSet()
        expected.add(1, 0, 10)
        assertInvariant(
          merged.covers(1, 0, 10),
          'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(A:covers): merged.covers(1, 0, 10) returned false'
        )
        assertInvariant(
          Y.equalIdSets(merged, expected),
          'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(A:equal): equalIdSets(merged, expected) returned false'
        )
        const roundtripped = Y.decodeIdSet(Y.encodeIdSet(merged))
        assertInvariant(
          Y.equalIdSets(merged, roundtripped),
          'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(A:wire): wire roundtrip diverged'
        )
        // Must strip AttrRange wrapper (no own .attrs array retained on pure IdRange)
        const r0 = merged.clients.get(1)?.getIds()[0]
        assertInvariant(
          r0 !== undefined && !Object.prototype.hasOwnProperty.call(r0, 'attrs') && r0.constructor.name === 'IdRange',
          'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(A:strip): merged range retained AttrRange instead of pure IdRange'
        )
        merged.add(1, 10, 5)
        assertInvariant(
          merged.covers(1, 0, 15),
          'BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(A:postAdd): covers(1, 0, 15) failed after .add()'
        )
      }

      // Part B: Multi-source (IdSet + IdMap on same client with non-adjacent AttrRange) strips AttrRange cleanly
      {
        const s = Y.createIdSet()
        s.add(1, 0, 3)
        const im = Y.createIdMap()
        im.add(1, 10, 4, [Y.createContentAttribute('author', 'alice')])
        im.add(1, 14, 2, [Y.createContentAttribute('author', 'bob')])
        const imAsSet = /** @type {Y.IdSet} */ (/** @type {unknown} */ (im))
        const merged = Y.mergeIdSets([s, imAsSet])
        const ranges = merged.clients.get(1)?.getIds() || []
        assertInvariant(
          ranges.length === 2 &&
          ranges[0].clock === 0 && ranges[0].len === 3 &&
          ranges[1].clock === 10 && ranges[1].len === 6 &&
          ranges.every(r => !Object.prototype.hasOwnProperty.call(r, 'attrs') && r.constructor.name === 'IdRange'),
          `BUG-AUDIT-R8-MERGEIDSET-ATTRRANGES(B:multi): expected [[0,3],[10,6]] pure IdRanges, got ${JSON.stringify(ranges)}`
        )
      }
    }
  },
  {
    id: 'BUG-AUDIT-R10-OVERLONG-VARUINT-UPDATES',
    targetPr: 'Audit R10 Findings 1-2 P1',
    title: 'Overlong 148B zero varUint returns NaN from lib0 readVarUint, causing wire corruption in transcode/diffUpdate and infinite-loop DoS in diffUpdate fallback',
    run: () => {
      // 148-byte overlong zero varUint: mult overflows binary64 to Infinity, 0 * Infinity === NaN
      const overlongNaN = new Uint8Array(148).fill(0x80)
      overlongNaN[147] = 0x00
      const emptySV = new Uint8Array([0])
      /**
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        assertInvariant(threw, `${label}: expected throw on overlong NaN varUint, but succeeded silently`)
      }
      /**
       * Build a V2 update with empty sub-streams (clientEncoder pre-seeded with `clients`,
       * infoEncoder with `infos`, lenEncoder with `lens`) and explicit raw `restBytes`.
       *
       * @param {Array<number>} clients
       * @param {Array<number>} infos
       * @param {Array<number>} lens
       * @param {Array<number>} restBytes
       * @return {Uint8Array<ArrayBuffer>}
       */
      const buildRawV2 = (clients, infos, lens, restBytes) => {
        const enc = new Y.UpdateEncoderV2()
        for (let i = 0; i < clients.length; i++) enc.writeClient(clients[i])
        for (let i = 0; i < infos.length; i++) enc.writeInfo(infos[i])
        for (let i = 0; i < lens.length; i++) enc.writeLen(lens[i])
        encoding.writeUint8Array(enc.restEncoder, new Uint8Array(restBytes))
        return enc.toUint8Array()
      }

      // Part A: numOfStateUpdates = NaN (V1 & V2)
      {
        const u1 = new Uint8Array([...overlongNaN, 0x00])
        assertThrows('BUG-R10(A:V1:transcode)', () => Y.convertUpdateFormatV1ToV2(u1))
        assertThrows('BUG-R10(A:V1:diff)', () => Y.diffUpdate(u1, emptySV))
        assertThrows('BUG-R10(A:V1:sv)', () => Y.encodeStateVectorFromUpdate(u1))
        assertThrows('BUG-R10(A:V1:cids)', () => Y.createContentIdsFromUpdate(u1))
        assertThrows('BUG-R10(A:V1:decode)', () => Y.decodeUpdate(u1))

        const u2 = buildRawV2([], [], [], [...overlongNaN, 0x00])
        assertThrows('BUG-R10(A:V2:transcode)', () => Y.convertUpdateFormatV2ToV1(u2))
        assertThrows('BUG-R10(A:V2:diff)', () => Y.diffUpdateV2(u2, emptySV))
        assertThrows('BUG-R10(A:V2:sv)', () => Y.encodeStateVectorFromUpdateV2(u2))
        assertThrows('BUG-R10(A:V2:cids)', () => Y.createContentIdsFromUpdateV2(u2))
        assertThrows('BUG-R10(A:V2:decode)', () => Y.decodeUpdateV2(u2))
      }

      // Part B: numberOfStructs = NaN (V1 & V2)
      {
        const u1 = new Uint8Array([0x01, ...overlongNaN, 0x01, 0x00, 0x00])
        assertThrows('BUG-R10(B:V1:transcode)', () => Y.convertUpdateFormatV1ToV2(u1))
        assertThrows('BUG-R10(B:V1:diff)', () => Y.diffUpdate(u1, emptySV))
        assertThrows('BUG-R10(B:V1:sv)', () => Y.encodeStateVectorFromUpdate(u1))
        assertThrows('BUG-R10(B:V1:cids)', () => Y.createContentIdsFromUpdate(u1))
        assertThrows('BUG-R10(B:V1:decode)', () => Y.decodeUpdate(u1))

        const u2 = buildRawV2([1], [], [], [0x01, ...overlongNaN, 0x00, 0x00])
        assertThrows('BUG-R10(B:V2:transcode)', () => Y.convertUpdateFormatV2ToV1(u2))
        assertThrows('BUG-R10(B:V2:diff)', () => Y.diffUpdateV2(u2, emptySV))
        assertThrows('BUG-R10(B:V2:sv)', () => Y.encodeStateVectorFromUpdateV2(u2))
        assertThrows('BUG-R10(B:V2:cids)', () => Y.createContentIdsFromUpdateV2(u2))
        assertThrows('BUG-R10(B:V2:decode)', () => Y.decodeUpdateV2(u2))
      }

      // Part C: clock = NaN -> previously emitted corrupt GC(0) in diffUpdate(V2) & hung forever in fallback!
      {
        const u1 = new Uint8Array([0x01, 0x01, 0x01, ...overlongNaN, 0x00, 0x01, 0x00])
        assertThrows('BUG-R10(C:V1:diff)', () => Y.diffUpdate(u1, emptySV))
        assertThrows('BUG-R10(C:V1:transcode)', () => Y.convertUpdateFormatV1ToV2(u1))
        assertThrows('BUG-R10(C:V1:sv)', () => Y.encodeStateVectorFromUpdate(u1))
        assertThrows('BUG-R10(C:V1:cids)', () => Y.createContentIdsFromUpdate(u1))
        // Must reject inside LazyStructReader BEFORE entering diffUpdateV2's fallback loop (prevents infinite-loop DoS)
        assertThrows('BUG-R10(C:V1:decode)', () => Y.decodeUpdate(u1))
        class FallbackV1 extends Y.UpdateDecoderV1 {
          readInfo () { return super.readInfo() }
        }
        assertThrows('BUG-R10(C:V1:diffFallback)', () => Y.diffUpdateV2(u1, emptySV, FallbackV1, Y.UpdateEncoderV1))

        const u2 = buildRawV2([1], [0], [1], [0x01, 0x01, ...overlongNaN, 0x00])
        assertThrows('BUG-R10(C:V2:diff)', () => Y.diffUpdateV2(u2, emptySV))
        assertThrows('BUG-R10(C:V2:transcode)', () => Y.convertUpdateFormatV2ToV1(u2))
        assertThrows('BUG-R10(C:V2:sv)', () => Y.encodeStateVectorFromUpdateV2(u2))
        assertThrows('BUG-R10(C:V2:cids)', () => Y.createContentIdsFromUpdateV2(u2))
        assertThrows('BUG-R10(C:V2:decode)', () => Y.decodeUpdateV2(u2))
        class FallbackV2 extends Y.UpdateDecoderV2 {
          readInfo () { return super.readInfo() }
        }
        assertThrows('BUG-R10(C:V2:diffFallback)', () => Y.diffUpdateV2(u2, emptySV, FallbackV2, Y.UpdateEncoderV2))
      }

      // Part D: Skip.len = NaN (solo and followed by valid GC(1)) -> previously emitted corrupt Skip(0) / poisoned clock
      {
        const u1Solo = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x0a, ...overlongNaN, 0x00])
        assertThrows('BUG-R10(D:V1:transcode-solo)', () => Y.convertUpdateFormatV1ToV2(u1Solo))
        assertThrows('BUG-R10(D:V1:diff-solo)', () => Y.diffUpdate(u1Solo, emptySV))
        assertThrows('BUG-R10(D:V1:decode-solo)', () => Y.decodeUpdate(u1Solo))

        const u1Follow = new Uint8Array([0x01, 0x02, 0x01, 0x00, 0x0a, ...overlongNaN, 0x00, 0x01, 0x00])
        assertThrows('BUG-R10(D:V1:transcode-follow)', () => Y.convertUpdateFormatV1ToV2(u1Follow))
        assertThrows('BUG-R10(D:V1:diff-follow)', () => Y.diffUpdate(u1Follow, emptySV))
        assertThrows('BUG-R10(D:V1:sv-follow)', () => Y.encodeStateVectorFromUpdate(u1Follow))
        assertThrows('BUG-R10(D:V1:cids-follow)', () => Y.createContentIdsFromUpdate(u1Follow))
        assertThrows('BUG-R10(D:V1:decode-follow)', () => Y.decodeUpdate(u1Follow))

        const u2Follow = buildRawV2([1], [10, 0], [1], [0x01, 0x02, 0x00, ...overlongNaN, 0x00])
        assertThrows('BUG-R10(D:V2:transcode-follow)', () => Y.convertUpdateFormatV2ToV1(u2Follow))
        assertThrows('BUG-R10(D:V2:diff-follow)', () => Y.diffUpdateV2(u2Follow, emptySV))
        assertThrows('BUG-R10(D:V2:sv-follow)', () => Y.encodeStateVectorFromUpdateV2(u2Follow))
        assertThrows('BUG-R10(D:V2:cids-follow)', () => Y.createContentIdsFromUpdateV2(u2Follow))
        assertThrows('BUG-R10(D:V2:decode-follow)', () => Y.decodeUpdateV2(u2Follow))
      }

      // Part E: ContentBinary with overlongNaN length in transcodeV1ToV2 & transcodeV2ToV1
      {
        const u1Bin = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x03, 0x01, 0x01, 0x74, ...overlongNaN, 0x00])
        assertThrows('BUG-R10(E:V1:transcode-bin)', () => Y.convertUpdateFormatV1ToV2(u1Bin))

        const enc2 = new Y.UpdateEncoderV2()
        enc2.writeClient(1)
        enc2.writeInfo(3)
        enc2.writeParentInfo(true)
        enc2.writeString('t')
        encoding.writeUint8Array(enc2.restEncoder, new Uint8Array([0x01, 0x01, 0x00, ...overlongNaN, 0x00]))
        assertThrows('BUG-R10(E:V2:transcode-bin)', () => Y.convertUpdateFormatV2ToV1(enc2.toUint8Array()))
      }
    }
  },
  {
    id: 'BUG-AUDIT-R10-OVERLONG-VARUINT-DECODER',
    targetPr: 'Audit R10 Decoder Hardening P1',
    title: 'Overlong 148B zero varUint/varInt bypasses lib0 subarray/readVarUint in UpdateDecoder helpers (skipBuf/readBuf/skipVarString/readSafeAny/readRleUint8/IdSetDecoderV2)',
    run: () => {
      const overlongNaN = new Uint8Array(148).fill(0x80)
      overlongNaN[147] = 0x00
      // 149-byte overlong zero varInt: first byte 0x80 (sign+, val=0, mult=64), 147 x 0x80 -> Infinity, 0x00 -> NaN
      const overlongVarIntNaN = new Uint8Array(149).fill(0x80)
      overlongVarIntNaN[148] = 0x00
      const emptySV = new Uint8Array([0])
      /**
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        assertInvariant(threw, `${label}: expected throw on overlong NaN varUint/varInt, but succeeded silently`)
      }

      // Part A: ContentBinary (readBuf / skipBuf) with overlongNaN length
      {
        const u1Bin = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x03, 0x01, 0x01, 0x74, ...overlongNaN, 0x00])
        assertThrows('BUG-R10-DEC(A:decode-bin)', () => Y.decodeUpdate(u1Bin))
        assertThrows('BUG-R10-DEC(A:sv-bin)', () => Y.encodeStateVectorFromUpdate(u1Bin))
        const svHigh = encoding.createEncoder()
        encoding.writeVarUint(svHigh, 1); encoding.writeVarUint(svHigh, 1); encoding.writeVarUint(svHigh, 10)
        assertThrows('BUG-R10-DEC(A:diff-bin)', () => Y.diffUpdate(u1Bin, encoding.toUint8Array(svHigh)))
      }

      // Part B: ContentString / ContentFormat / ContentEmbed (readFastVarString / skipVarStringV1 / readJSONV1 / skipJSONV1 / readInternedVarKey)
      {
        const u1Str = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x04, 0x01, 0x01, 0x74, ...overlongNaN, 0x00])
        assertThrows('BUG-R10-DEC(B:decode-str)', () => Y.decodeUpdate(u1Str))
        assertThrows('BUG-R10-DEC(B:sv-str)', () => Y.encodeStateVectorFromUpdate(u1Str))

        const u1FmtKey = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x06, 0x01, 0x01, 0x74, ...overlongNaN, 0x04, 0x74, 0x72, 0x75, 0x65, 0x00])
        assertThrows('BUG-R10-DEC(B:decode-fmtKey)', () => Y.decodeUpdate(u1FmtKey))
        assertThrows('BUG-R10-DEC(B:sv-fmtKey)', () => Y.encodeStateVectorFromUpdate(u1FmtKey))

        const u1Embed = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x05, 0x01, 0x01, 0x74, ...overlongNaN, 0x00])
        assertThrows('BUG-R10-DEC(B:decode-embed)', () => Y.decodeUpdate(u1Embed))
        assertThrows('BUG-R10-DEC(B:sv-embed)', () => Y.encodeStateVectorFromUpdate(u1Embed))
      }

      // Part C: ContentAny tags 116 (Uint8Array), 117 (Array), 118 (Object), 125 (VarInt) with overlongNaN
      for (const [name, tag, payload] of /** @type {Array<[string, number, Uint8Array]>} */ ([
        ['any-buf-116', 116, overlongNaN],
        ['any-arr-117', 117, overlongNaN],
        ['any-obj-118', 118, overlongNaN],
        ['any-varint-125', 125, overlongVarIntNaN]
      ])) {
        const u1Any = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x08, 0x01, 0x01, 0x74, 0x01, tag, ...payload, 0x00])
        assertThrows(`BUG-R10-DEC(C:decode-${name})`, () => Y.decodeUpdate(u1Any))
        assertThrows(`BUG-R10-DEC(C:sv-${name})`, () => Y.encodeStateVectorFromUpdate(u1Any))
      }

      // Part D: V2 constructor feature flag & sub-stream header + RLE count + IdSetDecoderV2 dsClock/dsLen
      {
        // Feature flag = overlongNaN
        const v2Feat = new Uint8Array([...overlongNaN, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])
        assertThrows('BUG-R10-DEC(D:v2-featureFlag)', () => Y.decodeUpdateV2(v2Feat))

        // Sub-stream header length = overlongNaN (keyClockDecoder)
        const v2SubLen = new Uint8Array([0, ...overlongNaN, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])
        assertThrows('BUG-R10-DEC(D:v2-substreamLen)', () => Y.decodeUpdateV2(v2SubLen))

        // RleDecoder (infoDecoder) count = overlongNaN (previously produced dec.count = NaN -> infinite RLE run!)
        const encRle = encoding.createEncoder()
        encoding.writeVarUint(encRle, 0) // feature flag
        encoding.writeVarUint8Array(encRle, new Uint8Array(0)) // keyClock
        const clientEnc = new encoding.UintOptRleEncoder(); clientEnc.write(1)
        encoding.writeVarUint8Array(encRle, clientEnc.toUint8Array()) // client
        encoding.writeVarUint8Array(encRle, new Uint8Array(0)) // leftClock
        encoding.writeVarUint8Array(encRle, new Uint8Array(0)) // rightClock
        encoding.writeVarUint8Array(encRle, new Uint8Array([0x00, ...overlongNaN])) // infoDecoder: val=0 (GC), count=NaN!
        encoding.writeVarUint8Array(encRle, new Uint8Array([0])) // stringDecoder
        encoding.writeVarUint8Array(encRle, new Uint8Array(0)) // parentInfo
        encoding.writeVarUint8Array(encRle, new Uint8Array(0)) // typeRef
        const lenEnc = new encoding.UintOptRleEncoder(); lenEnc.write(1); lenEnc.write(1)
        encoding.writeVarUint8Array(encRle, lenEnc.toUint8Array()) // lenDecoder
        encoding.writeUint8Array(encRle, new Uint8Array([1, 2, 0, 0])) // 1 client, 2 structs, clock=0, ds=0
        const v2Rle = encoding.toUint8Array(encRle)
        assertThrows('BUG-R10-DEC(D:v2-rle-count-NaN)', () => Y.decodeUpdateV2(v2Rle))
        assertThrows('BUG-R10-DEC(D:v2-rle-count-NaN:diff)', () => Y.diffUpdateV2(v2Rle, emptySV))

        // IdSetDecoderV2 readDsClock / readDsLen with overlongNaN
        const encDs = new Y.UpdateEncoderV2()
        encoding.writeVarUint(encDs.restEncoder, 0) // 0 struct clients
        encoding.writeVarUint(encDs.restEncoder, 1) // 1 ds client
        encoding.writeVarUint(encDs.restEncoder, 1) // client 1
        encoding.writeVarUint(encDs.restEncoder, 1) // 1 range
        encoding.writeUint8Array(encDs.restEncoder, overlongNaN) // dsClock = NaN!
        encoding.writeVarUint(encDs.restEncoder, 0) // dsLen = 1
        assertThrows('BUG-R10-DEC(D:v2-dsClock-NaN)', () => Y.decodeUpdateV2(encDs.toUint8Array()))

        // V2 StringDecoder inner payload starts with overlongNaN -> previously poisoned stringDecoder.decoder.pos = NaN!
        const encStrNaN = encoding.createEncoder()
        encoding.writeVarUint(encStrNaN, 0) // feature flag
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // keyClock
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // client
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // leftClock
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // rightClock
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // info
        encoding.writeVarUint8Array(encStrNaN, overlongNaN) // stringDecoder payload = overlongNaN!
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // parentInfo
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // typeRef
        encoding.writeVarUint8Array(encStrNaN, new Uint8Array(0)) // lenDecoder
        encoding.writeUint8Array(encStrNaN, new Uint8Array([0, 0]))
        const v2StrNaN = encoding.toUint8Array(encStrNaN)
        assertThrows('BUG-R10-DEC(D:v2-stringDecoder-NaN:decode)', () => Y.decodeUpdateV2(v2StrNaN))
        assertThrows('BUG-R10-DEC(D:v2-stringDecoder-NaN:sv)', () => Y.encodeStateVectorFromUpdateV2(v2StrNaN))
      }
    }
  },
  {
    id: 'BUG-AUDIT-R10-OVERLONG-VARUINT-STATE',
    targetPr: 'Audit R10 BlockSet & StateVector Hardening P1',
    title: 'Overlong 148B zero varUint returns NaN in readBlockSet (applyUpdate/mergeUpdates) and readStateVector (decodeStateVector)',
    run: () => {
      const overlongNaN = new Uint8Array(148).fill(0x80)
      overlongNaN[147] = 0x00
      /**
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        assertInvariant(threw, `${label}: expected throw on overlong NaN varUint, but succeeded silently`)
      }

      // Part A: readBlockSet via applyUpdate & mergeUpdates (numOfStateUpdates, numberOfBlocks, clock, Skip.len)
      {
        const emptyV1 = new Uint8Array([0, 0])
        const u1NumClients = new Uint8Array([...overlongNaN, 0x00])
        const u1NumBlocks = new Uint8Array([0x01, ...overlongNaN, 0x01, 0x00, 0x00])
        const u1Clock = new Uint8Array([0x01, 0x01, 0x01, ...overlongNaN, 0x00, 0x01, 0x00])
        const u1Skip = new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x0a, ...overlongNaN, 0x00])
        for (const [name, payload] of /** @type {Array<[string, Uint8Array<ArrayBuffer>]>} */ ([
          ['numClients', u1NumClients],
          ['numBlocks', u1NumBlocks],
          ['clock', u1Clock],
          ['skipLen', u1Skip]
        ])) {
          const doc = new Y.Doc()
          assertThrows(`BUG-R10-STATE(A:applyV1-${name})`, () => Y.applyUpdate(doc, payload))
          doc.destroy()
          assertThrows(`BUG-R10-STATE(A:mergeV1-${name})`, () => Y.mergeUpdates([payload, emptyV1]))
        }
      }

      // Part B: readStateVector via decodeStateVector (ssLength, client, clock)
      assertThrows('BUG-R10-STATE(B:sv-ssLength)', () => Y.decodeStateVector(overlongNaN))
      assertThrows('BUG-R10-STATE(B:sv-client)', () => Y.decodeStateVector(new Uint8Array([0x01, ...overlongNaN, 0x00])))
      assertThrows('BUG-R10-STATE(B:sv-clock)', () => Y.decodeStateVector(new Uint8Array([0x01, 0x01, ...overlongNaN])))
    }
  },
  {
    id: 'BUG-AUDIT-R10-OVERLONG-VARUINT-IDS',
    targetPr: 'Audit R10 IdSet & IdMap Hardening P1',
    title: 'Overlong 148B zero varUint returns NaN in readIdSet (decodeIdSet) and readIdMap (decodeIdMap), corrupting client keys / attr lookups',
    run: () => {
      const overlongNaN = new Uint8Array(148).fill(0x80)
      overlongNaN[147] = 0x00
      /**
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        assertInvariant(threw, `${label}: expected throw on overlong NaN varUint, but succeeded silently`)
      }

      // Part A: decodeIdSet (IdSetDecoderV2 -> readIdSet)
      assertThrows('BUG-R10-IDS(A:idset-numClients)', () => Y.decodeIdSet(overlongNaN))
      assertThrows('BUG-R10-IDS(A:idset-client)', () => Y.decodeIdSet(new Uint8Array([0x01, ...overlongNaN, 0x01, 0x00, 0x00])))
      assertThrows('BUG-R10-IDS(A:idset-numDeletes)', () => Y.decodeIdSet(new Uint8Array([0x01, 0x01, ...overlongNaN])))

      // Part B: decodeIdMap (IdSetDecoderV2 -> readIdMap)
      assertThrows('BUG-R10-IDS(B:idmap-numClients)', () => Y.decodeIdMap(overlongNaN))
      assertThrows('BUG-R10-IDS(B:idmap-clientDiff)', () => Y.decodeIdMap(new Uint8Array([0x01, ...overlongNaN, 0x01, 0x00, 0x00, 0x00])))
      assertThrows('BUG-R10-IDS(B:idmap-numDeletes)', () => Y.decodeIdMap(new Uint8Array([0x01, 0x01, ...overlongNaN])))
      assertThrows('BUG-R10-IDS(B:idmap-attrsLen)', () => Y.decodeIdMap(new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x00, ...overlongNaN])))
      // attrId = NaN bypasses `attrId > visitedAttributions.length`, pushing `undefined` into `attrs`
      assertThrows('BUG-R10-IDS(B:idmap-attrId)', () => Y.decodeIdMap(new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x00, 0x01, ...overlongNaN])))
      // attrNameId = NaN bypasses `attrNameId > visitedAttrNames.length` (tag 126 = null for readSafeAny)
      assertThrows('BUG-R10-IDS(B:idmap-attrNameId)', () => Y.decodeIdMap(new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, ...overlongNaN, 126])))
      // attrName varString length = overlongNaN poisons decoder.pos = NaN in lib0 readVarString
      assertThrows('BUG-R10-IDS(B:idmap-attrName-strLen)', () => Y.decodeIdMap(new Uint8Array([0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, ...overlongNaN, 126])))
    }
  },
  {
    id: 'BUG-AUDIT-R10-OVERLONG-VARUINT-RPOS',
    targetPr: 'Audit R10 ID & RelativePosition Hardening P1',
    title: 'Overlong 148B zero varUint/varInt returns NaN in readID and readRelativePosition (item/type IDs, tname string, assoc)',
    run: () => {
      const overlongNaN = new Uint8Array(148).fill(0x80)
      overlongNaN[147] = 0x00
      /**
       * @param {string} label
       * @param {() => void} fn
       */
      const assertThrows = (label, fn) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        assertInvariant(threw, `${label}: expected throw on overlong NaN varUint/varInt, but succeeded silently`)
      }

      // case 0: itemID (readID client / clock)
      assertThrows('BUG-R10-RPOS(case0-item-client)', () => Y.decodeRelativePosition(new Uint8Array([0x00, ...overlongNaN, 0x00])))
      assertThrows('BUG-R10-RPOS(case0-item-clock)', () => Y.decodeRelativePosition(new Uint8Array([0x00, 0x01, ...overlongNaN])))
      // case 1: tname (readVarString length = overlongNaN)
      assertThrows('BUG-R10-RPOS(case1-tname-strLen)', () => Y.decodeRelativePosition(new Uint8Array([0x01, ...overlongNaN])))
      // case 2: type ID (readID client / clock)
      assertThrows('BUG-R10-RPOS(case2-type-client)', () => Y.decodeRelativePosition(new Uint8Array([0x02, ...overlongNaN, 0x00])))
      assertThrows('BUG-R10-RPOS(case2-type-clock)', () => Y.decodeRelativePosition(new Uint8Array([0x02, 0x01, ...overlongNaN])))
      // trailing assoc (readVarInt = overlongNaN -> assoc = NaN)
      assertThrows('BUG-R10-RPOS(assoc-varInt-NaN)', () => Y.decodeRelativePosition(new Uint8Array([0x00, 0x01, 0x00, ...overlongNaN])))
    }
  },
  {
    id: 'BUG-LIVE-DELTA-DOUBLE-APPLY',
    targetPr: 'Audit R16 Live Delta Cache Sync',
    title: 'First reading YNode#delta inside transact/observe/observeDeep causes cleanupTransactions to double-apply delta (duplicate inserts / illegal DeleteOp)',
    run: () => {
      // Variant A: first reading t.delta inside doc.transact after insert
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          /** @type {any} */
          let liveRef = null
          doc.transact(() => {
            t.insert(0, 'hello')
            liveRef = t.delta
          })
          assertInvariant(
            t.delta.equals(t.toDeltaDeep()) && liveRef === t.delta,
            `BUG-LIVE-DELTA-DOUBLE-APPLY(A): expected 'hello', got ${JSON.stringify(t.delta.toJSON())}`
          )
          t.insert(5, '!')
          assertInvariant(
            liveRef.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(A-live): held ref drifted after follow-up edit: ${JSON.stringify(liveRef.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant B: first reading t.delta inside observe on insert (FAST-TX-2b deferred cpt promotion)
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          t.insert(0, 'hello')
          t.observe(() => {
            const cur = t.delta
            if (cur.isEmpty()) throw new Error('unexpected empty')
          })
          t.insert(5, ' world')
          assertInvariant(
            t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(B): observe insert double-applied -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant C: first reading t.delta inside observe on delete (must not leave illegal DeleteOp)
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          t.insert(0, 'hello')
          t.observe(() => {
            const cur = t.delta
            if (cur === null) throw new Error('unexpected null')
          })
          t.delete(0, 5)
          assertInvariant(
            t.delta.equals(t.toDeltaDeep()) && t.delta.isEmpty(),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(C): observe delete corrupted cache -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant D: observeDeep initializes t.delta while 'delta' listener is also attached
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          let emitted = 0
          t.on('delta', () => { emitted++ })
          t.observeDeep(() => {
            const cur = t.delta
            if (cur === null) throw new Error('unexpected null')
          })
          t.insert(0, 'abc')
          assertInvariant(
            emitted === 1 && t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(D): observeDeep + delta listener double-applied -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant E: mid-transact t.delta followed by more mutations (both insert and net-empty insert+delete)
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          /** @type {any} */
          let ref1 = null
          doc.transact(() => {
            t.insert(0, 'a')
            ref1 = t.delta
            t.insert(1, 'b')
          })
          assertInvariant(
            ref1 === t.delta && t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(E1): mid-tx insert->delta->insert drifted -> ${JSON.stringify(t.delta.toJSON())}`
          )
          t.clearCache()
          /** @type {any} */
          let ref2 = null
          doc.transact(() => {
            t.insert(2, 'X')
            ref2 = t.delta
            t.delete(2, 1) // net change is empty while ref2 captured 'abX' mid-tx!
          })
          assertInvariant(
            ref2 === t.delta && t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(E2): mid-tx insert->delta->delete left stale cache -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant F: nested transaction inside observe both before and after reading t.delta
      for (const readBeforeNested of [false, true]) {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          let didNested = false
          t.observe(() => {
            if (!didNested) {
              didNested = true
              if (readBeforeNested) {
                if (t.delta.isEmpty()) throw new Error('unexpected empty')
                t.insert(t.length, '!')
              } else {
                t.insert(t.length, '!')
                if (t.delta.isEmpty()) throw new Error('unexpected empty')
              }
            }
          })
          t.insert(0, 'hi')
          assertInvariant(
            t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(F,before=${readBeforeNested}): nested observe tx diverged -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant G: mid-transact t.delta + observe queuing a nested insert (must not double-apply nested tx)
      {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          let didNested = false
          t.observe(() => {
            if (!didNested) {
              didNested = true
              t.insert(t.length, 'c')
            }
          })
          /** @type {any} */
          let ref = null
          doc.transact(() => {
            t.insert(0, 'a')
            ref = t.delta
            t.insert(1, 'b')
          })
          assertInvariant(
            ref === t.delta && t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(G): mid-tx delta + nested observe insert drifted -> ${JSON.stringify(t.delta.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }

      // Variant H (DiffReviewer P0 catch): first reading t.delta inside a nested doc.transact(...)
      // spawned from observe or observeDeep (both mutating and read-only nested transact)
      for (const mode of ['observe-mutating', 'observe-readonly', 'observeDeep-mutating']) {
        const doc = new Y.Doc()
        const t = doc.get('text')
        try {
          let ran = false
          /** @type {any} */
          let ref = null
          const handler = () => {
            if (ran) return
            ran = true
            doc.transact(() => {
              if (mode !== 'observe-readonly') {
                t.insert(t.length, 'b')
                ref = t.delta
                t.insert(t.length, 'c')
              } else {
                ref = t.delta
              }
            })
          }
          if (mode === 'observeDeep-mutating') {
            t.observeDeep(handler)
          } else {
            t.observe(handler)
          }
          t.insert(0, 'a')
          assertInvariant(
            ref === t.delta && t.delta.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(H:${mode}): nested transact delta double-applied -> ${JSON.stringify(t.delta.toJSON())} vs ${JSON.stringify(t.toDeltaDeep().toJSON())}`
          )
          // Follow-up edit must continue updating held live ref incrementally
          t.insert(t.length, '!')
          assertInvariant(
            ref === t.delta && ref.equals(t.toDeltaDeep()),
            `BUG-LIVE-DELTA-DOUBLE-APPLY(H:${mode}:followup): held ref drifted -> ${JSON.stringify(ref.toJSON())}`
          )
        } finally {
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-UM-CLEAR-GC-LEAK',
    targetPr: 'UNDO-GC-RECLAIM',
    title: 'UndoManager clear()/destroy()/popStackItem() unkeeps deleted items without running tryGc, leaking deleted content forever under doc.gc=true (plus Audit Bugs 2-4 & 3-peer concurrent undo convergence)',
    run: () => {
      /**
       * Count remaining un-GC'd deleted string characters and kept items in `doc.store`.
       *
       * @param {Y.Doc} doc
       */
      const inspectStore = doc => {
        let deletedChars = 0
        let keptItems = 0
        for (const structs of doc.store.clients.values()) {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (s.isItem) {
              const it = /** @type {Y.Item} */ (s)
              if (it.keep) keptItems++
              if (it.deleted && typeof it._content === 'string') {
                deletedChars += it._content.length
              }
            }
          }
        }
        return { deletedChars, keptItems }
      }

      // Part A: clear() & destroy() under doc.gc=true reclaim all deleted strings with 0 wire updates and 0 splits
      for (const action of ['clear', 'destroy']) {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = action === 'clear' ? 901 : 902
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          const chunk = 'k'.repeat(1024)
          for (let i = 0; i < 20; i++) {
            t.insert(0, chunk)
            um.stopCapturing()
            t.delete(0, chunk.length)
            um.stopCapturing()
          }
          const before = inspectStore(doc)
          assertInvariant(before.deletedChars === 20 * 1024 && before.keptItems > 0, `BUG-UM-CLEAR-GC-LEAK(A:${action}): expected 20KB kept before ${action}`)
          let updates = 0
          let updatesV2 = 0
          let splitCalls = 0
          doc.on('update', () => { updates++ })
          doc.on('updateV2', () => { updatesV2++ })
          const origSplit = Y.Item.prototype.split
          /**
           * @this {Y.Item}
           * @param {Y.Transaction | null} tr
           * @param {number} diff
           */
          Y.Item.prototype.split = function (tr, diff) {
            splitCalls++
            return origSplit.call(this, tr, diff)
          }
          try {
            if (action === 'clear') {
              um.clear()
            } else {
              um.destroy()
            }
          } finally {
            Y.Item.prototype.split = origSplit
          }
          const after = inspectStore(doc)
          assertInvariant(
            after.deletedChars === 0 && after.keptItems === 0,
            `BUG-UM-CLEAR-GC-LEAK(A:${action}): deleted content leaked after ${action}! deletedChars=${after.deletedChars} keptItems=${after.keptItems}`
          )
          assertInvariant(updates === 0 && updatesV2 === 0, `BUG-UM-CLEAR-GC-LEAK(A:${action}): emitted spurious wire update (${updates}/${updatesV2})`)
          assertInvariant(splitCalls === 0, `BUG-UM-CLEAR-GC-LEAK(A:${action}): coalesced ${action} must not split merged deleted string (got ${splitCalls} splits)`)
          verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-UM-CLEAR-GC-LEAK:A:${action}` })
        } finally {
          if (action === 'clear') um.destroy()
          doc.destroy()
        }
      }

      // Part B: doc.gc=false must NEVER GC deleted items on clear(), destroy(), or undo()
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 903
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          t.insert(0, 'abcdef')
          um.stopCapturing()
          t.delete(0, 6)
          um.stopCapturing()
          um.undo()
          assertInvariant(inspectStore(doc).deletedChars === 6, 'BUG-UM-CLEAR-GC-LEAK(B): gc:false GCd item during undo()')
          um.clear()
          assertInvariant(inspectStore(doc).deletedChars === 6, 'BUG-UM-CLEAR-GC-LEAK(B): gc:false GCd item during clear()')
          um.destroy()
          assertInvariant(inspectStore(doc).deletedChars === 6, 'BUG-UM-CLEAR-GC-LEAK(B): gc:false GCd item during destroy()')
        } finally {
          doc.destroy()
        }
      }

      // Part C: doc.gcFilter returning false protects selected items (direct + inside deleted ContentType)
      {
        const doc = new Y.Doc({
          gc: true,
          gcFilter: item => !(typeof item._content === 'string' && item._content === 'PROTECT')
        })
        doc.clientID = 904
        const root = doc.get('root')
        const child = new Y.Node('box')
        root.insert(0, [child])
        child.insert(0, 'PROTECT')
        const other = doc.get('other')
        other.insert(0, 'DISPOSABLE')
        const um = new Y.UndoManager(doc, { captureTimeout: 0 })
        try {
          other.delete(0, 10)
          um.stopCapturing()
          root.delete(0, 1)
          um.stopCapturing()
          um.clear()
          const st = inspectStore(doc)
          assertInvariant(st.deletedChars === 7, `BUG-UM-CLEAR-GC-LEAK(C): expected only PROTECT (7 chars) preserved by gcFilter, got ${st.deletedChars}`)
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:C' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part D: Sibling overlapping UndoManagers (D1 identical range, D2 partial-overlap merged item)
      {
        const d1 = new Y.Doc({ gc: true })
        d1.clientID = 905
        const t1 = d1.get('t')
        t1.insert(0, 'hello')
        const um1 = new Y.UndoManager(t1, { captureTimeout: 0 })
        const um2 = new Y.UndoManager(t1, { captureTimeout: 0 })
        try {
          t1.delete(0, 5)
          um1.clear()
          assertInvariant(inspectStore(d1).deletedChars === 5 && inspectStore(d1).keptItems > 0, 'BUG-UM-CLEAR-GC-LEAK(D1): um1.clear() broke um2 keep protection')
          um2.undo()
          assertInvariant(t1.toString() === 'hello', `BUG-UM-CLEAR-GC-LEAK(D1): um2.undo() failed: ${t1.toString()}`)
          um2.clear()
          assertInvariant(inspectStore(d1).deletedChars === 0, 'BUG-UM-CLEAR-GC-LEAK(D1): um2.clear() leaked deleted content')
        } finally {
          um1.destroy()
          um2.destroy()
          d1.destroy()
        }

        const d2 = new Y.Doc({ gc: true })
        d2.clientID = 906
        const t2 = d2.get('t')
        t2.insert(0, '0123456789')
        const umA = new Y.UndoManager(t2, { captureTimeout: 10000 })
        let umB = /** @type {Y.UndoManager | null} */ (null)
        try {
          t2.delete(0, 5)
          umB = new Y.UndoManager(t2, { captureTimeout: 10000 })
          t2.delete(0, 5)
          assertInvariant(inspectStore(d2).deletedChars === 10, 'BUG-UM-CLEAR-GC-LEAK(D2): expected 10 kept chars before umA.clear()')
          umA.clear()
          assertInvariant(inspectStore(d2).deletedChars === 5, `BUG-UM-CLEAR-GC-LEAK(D2): expected 5 chars left after umA.clear(), got ${inspectStore(d2).deletedChars}`)
          umB.undo()
          assertInvariant(t2.toString() === '56789', `BUG-UM-CLEAR-GC-LEAK(D2): umB.undo() failed: ${t2.toString()}`)
          umB.clear()
          assertInvariant(inspectStore(d2).deletedChars === 0, `BUG-UM-CLEAR-GC-LEAK(D2): umB.clear() leaked remaining half (${inspectStore(d2).deletedChars})`)
          verifyDocInvariants(d2, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:D2' })
        } finally {
          umA.destroy()
          if (umB !== null) umB.destroy()
          d2.destroy()
        }
      }

      // Part E: Nested deleted ContentType ancestor kept solely via children (depth 2: gp -> p -> c1, c2)
      {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 907
        const root = doc.get('root')
        const gp = new Y.Node('gp')
        const p = new Y.Node('p')
        root.insert(0, [gp])
        gp.insert(0, [p])
        p.insert(0, 'AAAA')
        p.insert(4, 'BBBB')
        const um1 = new Y.UndoManager(p, { captureTimeout: 0, trackedOrigins: new Set(['o1']) })
        const um2 = new Y.UndoManager(p, { captureTimeout: 0, trackedOrigins: new Set(['o2']) })
        try {
          doc.transact(() => { p.delete(0, 4) }, 'o1')
          doc.transact(() => { p.delete(0, 4) }, 'o2')
          doc.transact(() => { root.delete(0, 1) }, 'remote')
          const gpItem = /** @type {Y.Item} */ (gp._item)
          const pItem = /** @type {Y.Item} */ (p._item)
          assertInvariant(gpItem.keep && pItem.keep && gpItem.deleted, 'BUG-UM-CLEAR-GC-LEAK(E1): ancestors must be kept before um1.clear()')
          um1.clear()
          assertInvariant(gpItem.keep && pItem.keep, 'BUG-UM-CLEAR-GC-LEAK(E1): ancestor keep lost while sibling child still kept')
          assertInvariant(inspectStore(doc).deletedChars === 4, `BUG-UM-CLEAR-GC-LEAK(E1): expected c1 GCd and c2 (4 chars) kept, got ${inspectStore(doc).deletedChars}`)
          um2.clear()
          assertInvariant(inspectStore(doc).deletedChars === 0 && inspectStore(doc).keptItems === 0, `BUG-UM-CLEAR-GC-LEAK(E2): nested ancestor leaked after um2.clear(): ${JSON.stringify(inspectStore(doc))}`)
          const gpSlot = doc.store.getRaw(gpItem._client, gpItem._clock)
          const pSlot = doc.store.getRaw(pItem._client, pItem._clock)
          assertInvariant(
            gpSlot.isItem && /** @type {Y.Item} */ (gpSlot).content instanceof Y.ContentDeleted && !pSlot.isItem,
            'BUG-UM-CLEAR-GC-LEAK(E2): deleted ancestor gpItem must downgrade to ContentDeleted and child pItem must be replaced by GC!'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:E' })
        } finally {
          um1.destroy()
          um2.destroy()
          doc.destroy()
        }
      }

      // Part F & G: popStackItem (undo -> redo -> undo) frees redone tombstone payload while preserving .redone,
      // and branching edit clearing redoStack immediately reclaims evicted redoStack deletes.
      {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 908
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0 })
        try {
          t.insert(0, 'HELLO_WORLD')
          um.stopCapturing()
          t.delete(0, 11)
          um.stopCapturing()
          assertInvariant(inspectStore(doc).deletedChars === 11, 'BUG-UM-CLEAR-GC-LEAK(F): expected 11 deleted chars kept before undo')
          um.undo()
          assertInvariant(t.toString() === 'HELLO_WORLD', 'BUG-UM-CLEAR-GC-LEAK(F): undo text mismatch')
          assertInvariant(inspectStore(doc).deletedChars === 0, `BUG-UM-CLEAR-GC-LEAK(F): redone tombstone leaked string payload (${inspectStore(doc).deletedChars} chars)`)
          um.redo()
          assertInvariant(t.toString() === '' && inspectStore(doc).deletedChars === 11, 'BUG-UM-CLEAR-GC-LEAK(F): redo mismatch')
          um.undo()
          assertInvariant(t.toString() === 'HELLO_WORLD' && inspectStore(doc).deletedChars === 0, 'BUG-UM-CLEAR-GC-LEAK(F): second undo failed or leaked')
          // Part G: fresh doc to test branching edit reclaiming evicted redoStack deletes
          um.redo() // t='', 11 deleted chars kept on undoStack
          t.insert(0, 'BRANCH')
          um.stopCapturing()
          um.undo() // deletes 'BRANCH' (6 chars kept on redoStack; 11 chars still on undoStack -> 17 total)
          assertInvariant(inspectStore(doc).deletedChars === 17, `BUG-UM-CLEAR-GC-LEAK(G): expected 17 kept deleted chars (11 undo + 6 redo), got ${inspectStore(doc).deletedChars}`)
          t.insert(0, 'NEW') // branching edit evicts redoStack -> must immediately GC the 6 deleted chars (17 -> 11)!
          assertInvariant(inspectStore(doc).deletedChars === 11, `BUG-UM-CLEAR-GC-LEAK(G): branching edit leaked evicted redoStack deletes (${inspectStore(doc).deletedChars})`)
          um.clear()
          assertInvariant(inspectStore(doc).deletedChars === 0 && inspectStore(doc).keptItems === 0, 'BUG-UM-CLEAR-GC-LEAK(G): final clear leaked')
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:FG' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part H (Audit Bug 2): directly-unkept ContentType item whose descendant is still kept
      // must preserve ancestor keep invariant and fully GC subtree once descendant clears!
      {
        // H1: Single UndoManager: p.delete -> root.delete -> um.undo() (releases pItem while leaf kept) -> um.clear()
        const d1 = new Y.Doc({ gc: true })
        d1.clientID = 909
        const root1 = d1.get('root')
        const p1 = new Y.Node('p')
        root1.insert(0, [p1])
        p1.insert(0, 'SECRET')
        const um1 = new Y.UndoManager(root1, { captureTimeout: 0 })
        try {
          p1.delete(0, 6)
          root1.delete(0, 1)
          const pItem1 = /** @type {Y.Item} */ (p1._item)
          um1.undo() // pops root.delete (releases pItem1 while leaf still kept in S1)
          assertInvariant(pItem1.keep, 'BUG-UM-CLEAR-GC-LEAK(H1): pItem1.keep dropped while child still kept!')
          um1.clear()
          const pSlot1 = d1.store.getRaw(pItem1._client, pItem1._clock)
          assertInvariant(
            pSlot1.isItem && /** @type {Y.Item} */ (pSlot1).content instanceof Y.ContentDeleted && inspectStore(d1).deletedChars === 0,
            'BUG-UM-CLEAR-GC-LEAK(H1): ContentType(p1) subtree permanently leaked after um1.clear()!'
          )
          verifyDocInvariants(d1, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:H1' })
        } finally {
          um1.destroy()
          d1.destroy()
        }

        // H2: Two UndoManagers (umChild on p, umRoot on root) + depth-2 (gp -> p -> c2)
        const d2 = new Y.Doc({ gc: true })
        d2.clientID = 910
        const root2 = d2.get('root')
        const gp2 = new Y.Node('gp')
        const p2 = new Y.Node('p')
        root2.insert(0, [gp2])
        gp2.insert(0, [p2])
        p2.insert(0, 'SECRET2')
        const umChild = new Y.UndoManager(p2, { captureTimeout: 0, trackedOrigins: new Set(['child']) })
        const umRoot = new Y.UndoManager(root2, { captureTimeout: 0, trackedOrigins: new Set(['root']) })
        try {
          d2.transact(() => { p2.delete(0, 7) }, 'child')
          d2.transact(() => { root2.delete(0, 1) }, 'root')
          const gpItem2 = /** @type {Y.Item} */ (gp2._item)
          const pItem2 = /** @type {Y.Item} */ (p2._item)
          umRoot.clear()
          assertInvariant(gpItem2.keep && pItem2.keep && inspectStore(d2).deletedChars === 7, 'BUG-UM-CLEAR-GC-LEAK(H2): umRoot.clear() dropped ancestor keep while umChild still kept leaf!')
          umChild.clear()
          const gpSlot2 = d2.store.getRaw(gpItem2._client, gpItem2._clock)
          const pSlot2 = d2.store.getRaw(pItem2._client, pItem2._clock)
          assertInvariant(
            gpSlot2.isItem && /** @type {Y.Item} */ (gpSlot2).content instanceof Y.ContentDeleted && !pSlot2.isItem && inspectStore(d2).deletedChars === 0 && inspectStore(d2).keptItems === 0,
            'BUG-UM-CLEAR-GC-LEAK(H2): depth-2 ContentType subtree leaked after umChild.clear()!'
          )
          verifyDocInvariants(d2, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:H2' })
        } finally {
          umChild.destroy()
          umRoot.destroy()
          d2.destroy()
        }

        // H3: Single um.clear() releasing BOTH pItem (clock 0) and child leaf (clock 1..7) together
        const d3 = new Y.Doc({ gc: true })
        d3.clientID = 911
        const root3 = d3.get('root')
        const p3 = new Y.Node('p')
        root3.insert(0, [p3])
        p3.insert(0, 'COUPLED')
        const um3 = new Y.UndoManager(root3, { captureTimeout: 0 })
        try {
          p3.delete(0, 7)
          root3.delete(0, 1)
          const pItem3 = /** @type {Y.Item} */ (p3._item)
          um3.clear()
          const pSlot3 = d3.store.getRaw(pItem3._client, pItem3._clock)
          assertInvariant(
            pSlot3.isItem && /** @type {Y.Item} */ (pSlot3).content instanceof Y.ContentDeleted && inspectStore(d3).deletedChars === 0 && inspectStore(d3).keptItems === 0,
            'BUG-UM-CLEAR-GC-LEAK(H3): simultaneous clear of parent + child leaked ContentType!'
          )
        } finally {
          um3.destroy()
          d3.destroy()
        }
      }

      // Part I (Audit Bug 3): O(D) nested-chain clear & O(K) live-container undo (no O(D^2) or O(K*N))
      {
        const dDeep = new Y.Doc({ gc: true })
        try {
          let cur = dDeep.get('root')
          for (let i = 0; i < 1500; i++) {
            const child = new Y.Node('n')
            cur.insert(0, [child])
            cur = child
          }
          cur.insert(0, 'x')
          const umDeep = new Y.UndoManager(dDeep.get('root'))
          cur.delete(0, 1)
          const t0 = performance.now()
          umDeep.clear()
          const dtDeep = performance.now() - t0
          assertInvariant(inspectStore(dDeep).deletedChars === 0 && inspectStore(dDeep).keptItems === 0, 'BUG-UM-CLEAR-GC-LEAK(I1): depth-1500 clear leaked')
          assertInvariant(dtDeep < 200, `BUG-UM-CLEAR-GC-LEAK(I1): depth-1500 clear regressed to O(D^2) (${dtDeep.toFixed(1)}ms)`)
          umDeep.destroy()
        } finally {
          dDeep.destroy()
        }

        const dLive = new Y.Doc({ gc: true })
        try {
          const rootL = dLive.get('root')
          const para = new Y.Node('p')
          rootL.insert(0, [para])
          dLive.transact(() => {
            for (let i = 0; i < 2000; i++) para.insert(i, [i])
          })
          const umLive = new Y.UndoManager(rootL, { captureTimeout: 0 })
          const t0 = performance.now()
          for (let k = 0; k < 200; k++) {
            para.delete(0, 1)
            umLive.undo()
          }
          const dtLive = performance.now() - t0
          assertInvariant(dtLive < 500, `BUG-UM-CLEAR-GC-LEAK(I2): 200 undos in 2000-item live container regressed to O(K*N) (${dtLive.toFixed(1)}ms)`)
          umLive.destroy()
        } finally {
          dLive.destroy()
        }
      }

      // Part J (Audit Bug 4 + FIX-GC-1-KEEP): local keep=true + remote keep=false under dynamic gcFilter
      // must NOT merge or strand orphaned keep=true on the unowned remote half after um.clear();
      // and legitimately merged keep=true + keep=true across two UndoManagers must unkeep cleanly too.
      {
        let allowGc = false
        const doc = new Y.Doc({ gc: true, gcFilter: () => allowGc })
        doc.clientID = 912
        const t = doc.get('t')
        t.insert(0, 'AABB')
        const um = new Y.UndoManager(t, { trackedOrigins: new Set(['local']) })
        try {
          doc.transact(() => t.delete(0, 2), 'local')
          doc.transact(() => t.delete(0, 2), 'remote')
          allowGc = true
          um.clear()
          const owned = doc.store.getRaw(912, 0)
          const remoteHalf = doc.store.getRaw(912, 2)
          assertInvariant(
            owned.isItem && !(/** @type {Y.Item} */ (owned)).keep && /** @type {Y.Item} */ (owned).content instanceof Y.ContentDeleted && owned.length === 2,
            'BUG-UM-CLEAR-GC-LEAK(J): owned local half failed to GC on um.clear()'
          )
          assertInvariant(
            remoteHalf.isItem && !(/** @type {Y.Item} */ (remoteHalf)).keep && inspectStore(doc).keptItems === 0,
            'BUG-UM-CLEAR-GC-LEAK(J): orphaned keep=true stranded on unowned remote half!'
          )
          // Prove remoteHalf is completely unblocked for GC once allowGc === true
          const remoteDs = Y.createIdSet()
          remoteDs.add(912, 2, 2)
          doc.transact(tr => {
            tryGc(tr, remoteDs, doc.gcFilter)
          })
          const remoteAfterGc = doc.store.getRaw(912, 2)
          assertInvariant(
            remoteAfterGc.isItem && /** @type {Y.Item} */ (remoteAfterGc).content instanceof Y.ContentDeleted && inspectStore(doc).deletedChars === 0,
            'BUG-UM-CLEAR-GC-LEAK(J): unowned remote half failed to GC after allowGc=true!'
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-UM-CLEAR-GC-LEAK:J' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // Part K (3-peer concurrent undo/redo convergence across scrambled delivery orders & gc:true/false)
      for (const gc of [true, false]) {
        const docs = [new Y.Doc({ gc }), new Y.Doc({ gc }), new Y.Doc({ gc })]
        docs[0].clientID = 101
        docs[1].clientID = 102
        docs[2].clientID = 103
        const roots = docs.map(d => d.get('root'))
        const texts = docs.map(d => d.get('text'))
        const maps = docs.map(d => d.get('map'))
        // Seed shared baseline
        texts[0].insert(0, 'The quick brown fox jumps over the lazy dog.')
        maps[0].setAttr('title', 'v0')
        const initState = Y.encodeStateAsUpdate(docs[0])
        Y.applyUpdate(docs[1], initState, 'sync')
        Y.applyUpdate(docs[2], initState, 'sync')

        const ums = docs.map(d => new Y.UndoManager([d.get('text'), d.get('map'), d.get('root')], {
          captureTimeout: 10000,
          trackedOrigins: new Set(['local'])
        }))
        /** @type {Array<Array<Uint8Array>>} */
        const outboxes = [[], [], []]
        for (let p = 0; p < 3; p++) {
          docs[p].on('update', (u, origin) => {
            if (origin !== 'sync') outboxes[p].push(u)
          })
        }
        const syncAllScrambled = (/** @type {Array<number>} */ order) => {
          for (let dst = 0; dst < 3; dst++) {
            for (let oi = 0; oi < order.length; oi++) {
              const src = order[oi]
              if (src === dst) continue
              const batch = outboxes[src]
              // Apply in reverse-adjacent pairs to scramble arrival order while preserving causal deps via Yjs pending queue
              for (let k = batch.length - 1; k >= 0; k--) {
                Y.applyUpdate(docs[dst], batch[k], 'sync')
              }
            }
          }
          for (let p = 0; p < 3; p++) outboxes[p].length = 0
        }
        try {
          // Round 1: All 3 peers concurrently edit within captureTimeout (including delete->inspect->insert COW path!),
          // inspect their own StackItem.inserts snapshots, then concurrently undo before syncing!
          docs[0].transact(() => { texts[0].delete(4, 6) }, 'local')
          const snap0 = ums[0].undoStack[0].inserts
          assertInvariant(snap0.isEmpty(), 'BUG-UM-CLEAR-GC-LEAK(K): peer0 empty snapshot failed')
          docs[0].transact(() => { texts[0].insert(4, 'SLOW '); maps[0].setAttr('title', 'p0') }, 'local')
          assertInvariant(ums[0].undoStack[0].inserts !== snap0 && snap0.isEmpty(), 'BUG-UM-CLEAR-GC-LEAK(K): peer0 COW violated')

          docs[1].transact(() => { texts[1].insert(0, '[P1]'); texts[1].format(0, 4, { bold: true }); maps[1].setAttr('k1', 1) }, 'local')
          const child1 = new Y.Node('note')
          docs[1].transact(() => { roots[1].insert(0, [child1]); child1.insert(0, 'note-1') }, 'local')

          docs[2].transact(() => { texts[2].delete(texts[2].length - 4, 4); texts[2].insert(texts[2].length, 'CAT!') }, 'local')
          docs[2].transact(() => { maps[2].setAttr('title', 'p2') }, 'local')

          // Sync Round 1 in scrambled order [2, 0, 1]
          syncAllScrambled([2, 0, 1])

          // Round 2: ALL 3 peers concurrently call undo() BEFORE exchanging updates!
          ums[0].undo()
          ums[1].undo()
          ums[2].undo()
          syncAllScrambled([1, 2, 0])

          // Verify 3-peer convergence after concurrent undo!
          for (let p = 1; p < 3; p++) {
            assertInvariant(texts[p].toDeltaDeep().equals(texts[0].toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r2-text): peer ${p} diverged!`)
            assertInvariant(maps[p].toDeltaDeep().equals(maps[0].toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r2-map): peer ${p} diverged!`)
            assertInvariant(roots[p].toDeltaDeep().equals(roots[0].toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r2-root): peer ${p} diverged!`)
          }

          // Round 3: Peer 0 redoes, Peer 1 edits + branches (clearing redoStack), Peer 2 redoes + undoes again, all concurrently!
          ums[0].redo()
          docs[1].transact(() => { texts[1].insert(0, 'HEAD:'); maps[1].setAttr('k1', 2) }, 'local')
          ums[2].redo()
          ums[2].undo()
          syncAllScrambled([0, 2, 1])

          // Verify 3-peer convergence + fresh V1/V2 replay convergence!
          const freshV1 = new Y.Doc({ gc })
          const freshV2 = new Y.Doc({ gc })
          try {
            Y.applyUpdate(freshV1, Y.encodeStateAsUpdate(docs[0]))
            Y.applyUpdateV2(freshV2, Y.encodeStateAsUpdateV2(docs[2]))
            for (let p = 0; p < 3; p++) {
              assertInvariant(texts[p].toDeltaDeep().equals(freshV1.get('text').toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r3-v1): peer ${p} diverged`)
              assertInvariant(texts[p].toDeltaDeep().equals(freshV2.get('text').toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r3-v2): peer ${p} diverged`)
              assertInvariant(maps[p].toDeltaDeep().equals(freshV1.get('map').toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r3-map): peer ${p} diverged`)
              assertInvariant(roots[p].toDeltaDeep().equals(freshV1.get('root').toDeltaDeep()), `BUG-UM-CLEAR-GC-LEAK(K,gc=${gc},r3-root): peer ${p} diverged`)
              verifyDocInvariants(docs[p], { expectNoPending: true, label: `BUG-UM-CLEAR-GC-LEAK:K:gc=${gc}:p=${p}` })
            }
          } finally {
            freshV1.destroy()
            freshV2.destroy()
          }

          // Clear all 3 UndoManagers: under gc:true, zero leaked deleted characters on all 3 peers!
          for (let p = 0; p < 3; p++) {
            ums[p].clear()
            if (gc) {
              assertInvariant(inspectStore(docs[p]).deletedChars === 0 && inspectStore(docs[p]).keptItems === 0, `BUG-UM-CLEAR-GC-LEAK(K,gc=true): peer ${p} leaked deleted chars after clear: ${JSON.stringify(inspectStore(docs[p]))}`)
            }
          }
        } finally {
          for (let p = 0; p < 3; p++) {
            ums[p].destroy()
            docs[p].destroy()
          }
        }
      }
    }
  },
  {
    id: 'BUG-V2-AUDIT',
    title: 'Legacy V2 codec audit: lone high surrogate split, V2 StringEncoder cross-entry surrogate fusion, custom encoder subclass pending drops, non-zero V2 featureFlag acceptance',
    targetPr: 'FIX-V2-CODEC-AUDIT',
    run: () => {
      /**
       * @param {string} str
       * @return {boolean}
       */
      const hasLoneSurrogate = str => {
        for (let i = 0; i < str.length; i++) {
          const c = str.charCodeAt(i)
          if (c >= 0xD800 && c <= 0xDBFF) {
            if (i + 1 >= str.length) return true
            const next = str.charCodeAt(i + 1)
            if (next < 0xDC00 || next > 0xDFFF) return true
            i++
          } else if (c >= 0xDC00 && c <= 0xDFFF) {
            return true
          }
        }
        return false
      }

      /**
       * @param {Y.Doc} doc
       * @param {string} label
       */
      const assertNoLoneSurrogatesInDoc = (doc, label) => {
        for (const rootKey of doc.share.keys()) {
          assertInvariant(!hasLoneSurrogate(rootKey), `${label}: lone surrogate in root key ${JSON.stringify(rootKey)}`)
        }
        doc.store.clients.forEach(structs => {
          for (let i = 0; i < structs.length; i++) {
            const s = structs[i]
            if (s instanceof Y.Item) {
              if (typeof s._content === 'string') {
                assertInvariant(!hasLoneSurrogate(s._content), `${label}: lone surrogate in Item string ${JSON.stringify(s._content)}`)
              } else if (s._content instanceof Y.ContentFormat) {
                assertInvariant(!hasLoneSurrogate(s._content.key), `${label}: lone surrogate in ContentFormat key ${JSON.stringify(s._content.key)}`)
              } else if (s._content instanceof Y.ContentType) {
                const nodeName = s._content.type.name
                if (typeof nodeName === 'string') {
                  assertInvariant(!hasLoneSurrogate(nodeName), `${label}: lone surrogate in ContentType name ${JSON.stringify(nodeName)}`)
                }
              }
              if (typeof s.parent === 'string') {
                assertInvariant(!hasLoneSurrogate(s.parent), `${label}: lone surrogate in Item parent ${JSON.stringify(s.parent)}`)
              }
              const sub = s.parentSub
              if (typeof sub === 'string') {
                assertInvariant(!hasLoneSurrogate(sub), `${label}: lone surrogate in Item parentSub ${JSON.stringify(sub)}`)
              }
            }
          }
        })
      }

      /**
       * @param {() => void} fn
       * @param {string} label
       */
      const assertThrows = (fn, label) => {
        /** @type {unknown} */
        let caught = null
        try {
          fn()
        } catch (err) {
          caught = err ?? new Error('thrown')
        }
        assertInvariant(caught !== null, `${label}: expected to throw, but succeeded`)
      }

      /** @type {Array<string>} */
      const failures = []

      // Part A (1A-P1-4): splitStringRight & ContentString#splice lone high surrogate + valid char
      try {
        // A.1: '\uD800A' synced via V1/V2, then delete index 0 (len 1) -> all peers must have 'A'
        const runA1 = () => {
          const d1 = new Y.Doc()
          const d2 = new Y.Doc()
          const d3 = new Y.Doc()
          d1.clientID = 11
          d2.clientID = 12
          d3.clientID = 13
          try {
            d1.get('t').insert(0, '\uD800A')
            Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
            Y.applyUpdateV2(d3, Y.encodeStateAsUpdateV2(d1))
            const sv2 = Y.encodeStateVector(d2)
            const sv3 = Y.encodeStateVector(d3)
            d1.get('t').delete(0, 1)
            Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1, sv2))
            Y.applyUpdateV2(d3, Y.encodeStateAsUpdateV2(d1, sv3))
            assertInvariant(d1.get('t').toString() === 'A', `A.1 d1 expected 'A', got ${JSON.stringify(d1.get('t').toString())}`)
            assertInvariant(d2.get('t').toString() === 'A', `A.1 d2 (V1) expected 'A', got ${JSON.stringify(d2.get('t').toString())}`)
            assertInvariant(d3.get('t').toString() === 'A', `A.1 d3 (V2) expected 'A', got ${JSON.stringify(d3.get('t').toString())}`)
            verifyDocInvariants(d1, { expectNoPending: true, label: 'BUG-V2-AUDIT:A1:d1' })
            verifyDocInvariants(d2, { expectNoPending: true, label: 'BUG-V2-AUDIT:A1:d2' })
            verifyDocInvariants(d3, { expectNoPending: true, label: 'BUG-V2-AUDIT:A1:d3' })
          } finally {
            d1.destroy()
            d2.destroy()
            d3.destroy()
          }
        }
        runA1()

        // A.2: '\uD800\uD83D\uDE00' delete index 0 (len 1) -> remaining must be '\uD83D\uDE00' (valid emoji)
        const runA2 = () => {
          const d1 = new Y.Doc()
          d1.clientID = 14
          try {
            d1.get('t').insert(0, '\uD800\uD83D\uDE00')
            d1.get('t').delete(0, 1)
            const actual = d1.get('t').toString()
            assertInvariant(actual === '\uD83D\uDE00', `A.2 expected '\\uD83D\\uDE00', got ${JSON.stringify(actual)}`)
            assertInvariant(!hasLoneSurrogate(actual), `A.2 remaining text contains lone surrogate: ${JSON.stringify(actual)}`)
            verifyDocInvariants(d1, { expectNoPending: true, label: 'BUG-V2-AUDIT:A2' })
          } finally {
            d1.destroy()
          }
        }
        runA2()

        // A.3: Valid surrogate pair '\uD83D\uDE00' split at index 1 must still yield '\uFFFD' (Yjs #248)
        const runA3 = () => {
          const d1 = new Y.Doc()
          d1.clientID = 15
          try {
            d1.get('t').insert(0, '\uD83D\uDE00')
            d1.get('t').delete(0, 1)
            const actual = d1.get('t').toString()
            assertInvariant(actual === '\uFFFD', `A.3 expected '\\uFFFD', got ${JSON.stringify(actual)}`)
            assertInvariant(!hasLoneSurrogate(actual), `A.3 remaining text contains lone surrogate: ${JSON.stringify(actual)}`)
            verifyDocInvariants(d1, { expectNoPending: true, label: 'BUG-V2-AUDIT:A3' })
          } finally {
            d1.destroy()
          }
        }
        runA3()

        // A.4: Direct ContentString#splice checks
        const runA4 = () => {
          const cs1 = new Y.ContentString('\uD800A')
          const cs1Right = cs1.splice(1)
          assertInvariant(cs1.str === '\uFFFD', `A.4 cs1 left expected '\\uFFFD', got ${JSON.stringify(cs1.str)}`)
          assertInvariant(cs1Right.str === 'A', `A.4 cs1 right expected 'A', got ${JSON.stringify(cs1Right.str)}`)

          const cs2 = new Y.ContentString('\uD800\uD83D\uDE00')
          const cs2Right = cs2.splice(1)
          assertInvariant(cs2.str === '\uFFFD', `A.4 cs2 left expected '\\uFFFD', got ${JSON.stringify(cs2.str)}`)
          assertInvariant(cs2Right.str === '\uD83D\uDE00', `A.4 cs2 right expected '\\uD83D\\uDE00', got ${JSON.stringify(cs2Right.str)}`)

          const cs3 = new Y.ContentString('\uD83D\uDE00')
          const cs3Right = cs3.splice(1)
          assertInvariant(cs3.str === '\uFFFD', `A.4 cs3 left expected '\\uFFFD', got ${JSON.stringify(cs3.str)}`)
          assertInvariant(cs3Right.str === '\uFFFD', `A.4 cs3 right expected '\\uFFFD', got ${JSON.stringify(cs3Right.str)}`)
        }
        runA4()

        // A.5: State-vector partial-slice encode (sliceStringSafe) at clock 1
        const runA5 = () => {
          const dSrc = new Y.Doc()
          const dPair = new Y.Doc()
          dSrc.clientID = 16
          dPair.clientID = 17
          try {
            dSrc.get('t').insert(0, '\uD800A')
            const svEnc1 = encoding.createEncoder()
            encoding.writeVarUint(svEnc1, 1)
            encoding.writeVarUint(svEnc1, 16)
            encoding.writeVarUint(svEnc1, 1)
            const svAt1 = encoding.toUint8Array(svEnc1)
            const decV1 = Y.decodeUpdate(Y.encodeStateAsUpdate(dSrc, svAt1))
            const decV2 = Y.decodeUpdateV2(Y.encodeStateAsUpdateV2(dSrc, svAt1))
            assertInvariant(decV1.structs.length === 1 && decV1.structs[0] instanceof Y.Item, 'A.5 V1: expected 1 Item')
            assertInvariant(decV2.structs.length === 1 && decV2.structs[0] instanceof Y.Item, 'A.5 V2: expected 1 Item')
            const tailV1 = /** @type {Y.Item} */ (decV1.structs[0])._content
            const tailV2 = /** @type {Y.Item} */ (decV2.structs[0])._content
            assertInvariant(tailV1 === 'A', `A.5 V1 expected tail 'A', got ${JSON.stringify(tailV1)}`)
            assertInvariant(tailV2 === 'A', `A.5 V2 expected tail 'A', got ${JSON.stringify(tailV2)}`)

            // Valid surrogate pair partial-slice must still sanitize to '\uFFFD'
            dPair.get('t').insert(0, '\uD83D\uDE00')
            const svEnc2 = encoding.createEncoder()
            encoding.writeVarUint(svEnc2, 1)
            encoding.writeVarUint(svEnc2, 17)
            encoding.writeVarUint(svEnc2, 1)
            const svPairAt1 = encoding.toUint8Array(svEnc2)
            const decPairV1 = Y.decodeUpdate(Y.encodeStateAsUpdate(dPair, svPairAt1))
            const decPairV2 = Y.decodeUpdateV2(Y.encodeStateAsUpdateV2(dPair, svPairAt1))
            const pTailV1 = /** @type {Y.Item} */ (decPairV1.structs[0])._content
            const pTailV2 = /** @type {Y.Item} */ (decPairV2.structs[0])._content
            assertInvariant(pTailV1 === '\uFFFD', `A.5 pair V1 expected '\\uFFFD', got ${JSON.stringify(pTailV1)}`)
            assertInvariant(pTailV2 === '\uFFFD', `A.5 pair V2 expected '\\uFFFD', got ${JSON.stringify(pTailV2)}`)
          } finally {
            dSrc.destroy()
            dPair.destroy()
          }
        }
        runA5()
      } catch (err) {
        failures.push(`Part A: ${err instanceof Error ? err.message : String(err)}`)
      }

      // Part B (1A-P1-3): V2 StringEncoder cross-entry lone surrogate fusion
      try {
        // B.1 & B.2: Cross-entry lone surrogate fusion across V1 full, V2 full, and V2 incremental sync
        const runB12 = () => {
          const dSrc = new Y.Doc()
          const dV1 = new Y.Doc()
          const dV2Full = new Y.Doc()
          const dV2Inc = new Y.Doc()
          dSrc.clientID = 100
          dV1.clientID = 101
          dV2Full.clientID = 102
          dV2Inc.clientID = 103
          /** @type {Array<Uint8Array>} */
          const incV2Updates = []
          dSrc.on('updateV2', u => { incV2Updates.push(u) })
          try {
            dSrc.transact(() => {
              const t1 = dSrc.get('t1')
              t1.insert(0, 'A\uD83D')
              t1.insert(2, [123])
              t1.insert(3, '\uDE00B')

              const t2 = dSrc.get('t2')
              t2.insert(0, '\uD83D')
              t2.insert(1, [123])
              t2.insert(2, '\uDE00')
            })
            dSrc.transact(() => {
              const t3 = dSrc.get('t3')
              t3.insert(0, '\uDE00\uD83D')
              t3.insert(2, [1])
              t3.insert(3, '\uDE00\uD83D')

              const t4 = dSrc.get('t4')
              t4.insert(0, '\uD83D\uDE00')
            })

            Y.applyUpdate(dV1, Y.encodeStateAsUpdate(dSrc))
            Y.applyUpdateV2(dV2Full, Y.encodeStateAsUpdateV2(dSrc))
            for (let i = 0; i < incV2Updates.length; i++) {
              Y.applyUpdateV2(dV2Inc, incV2Updates[i])
            }

            /** @type {Array<{ name: string, doc: Y.Doc }>} */
            const synced = [
              { name: 'V1-full', doc: dV1 },
              { name: 'V2-full', doc: dV2Full },
              { name: 'V2-inc', doc: dV2Inc }
            ]
            for (let i = 0; i < synced.length; i++) {
              const { name, doc } = synced[i]
              assertInvariant(
                deepEqualValues(doc.get('t1').toArray(), ['A\uFFFD', 123, '\uFFFDB']).equal,
                `B.1 ${name} t1 mismatch: ${JSON.stringify(doc.get('t1').toArray())}`
              )
              assertInvariant(
                deepEqualValues(doc.get('t2').toArray(), ['\uFFFD', 123, '\uFFFD']).equal,
                `B.1 ${name} t2 mismatch: ${JSON.stringify(doc.get('t2').toArray())}`
              )
              assertInvariant(
                deepEqualValues(doc.get('t3').toArray(), ['\uFFFD\uFFFD', 1, '\uFFFD\uFFFD']).equal,
                `B.1 ${name} t3 mismatch: ${JSON.stringify(doc.get('t3').toArray())}`
              )
              assertInvariant(
                deepEqualValues(doc.get('t4').toArray(), ['\uD83D\uDE00']).equal,
                `B.1 ${name} t4 valid emoji corrupted: ${JSON.stringify(doc.get('t4').toArray())}`
              )
              assertInvariant(doc.get('t1').toDeltaDeep().equals(dV1.get('t1').toDeltaDeep()), `B.2 ${name} t1 delta diverged from V1`)
              assertInvariant(doc.get('t2').toDeltaDeep().equals(dV1.get('t2').toDeltaDeep()), `B.2 ${name} t2 delta diverged from V1`)
              assertInvariant(doc.get('t3').toDeltaDeep().equals(dV1.get('t3').toDeltaDeep()), `B.2 ${name} t3 delta diverged from V1`)
              assertInvariant(doc.get('t4').toDeltaDeep().equals(dV1.get('t4').toDeltaDeep()), `B.2 ${name} t4 delta diverged from V1`)
              assertNoLoneSurrogatesInDoc(doc, `BUG-V2-AUDIT:B1:${name}`)
              verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-V2-AUDIT:B1:${name}` })
            }
          } finally {
            dSrc.destroy()
            dV1.destroy()
            dV2Full.destroy()
            dV2Inc.destroy()
          }
        }
        runB12()

        // B.3: Root key & writeKey (ContentFormat / ContentType name) boundary before ContentString starting with '\uDE00'
        const runB3 = () => {
          const dRootSrc = new Y.Doc()
          const dRootV1 = new Y.Doc()
          const dRootV2 = new Y.Doc()
          const dFmtSrc = new Y.Doc()
          const dFmtV1 = new Y.Doc()
          const dFmtV2 = new Y.Doc()
          const dTagSrc = new Y.Doc()
          const dTagV1 = new Y.Doc()
          const dTagV2 = new Y.Doc()
          dRootSrc.clientID = 110
          dFmtSrc.clientID = 111
          dTagSrc.clientID = 112
          try {
            // Root key ending in '\uD83D' + ContentString starting in '\uDE00'
            dRootSrc.get('root\uD83D').insert(0, '\uDE00tail')
            Y.applyUpdate(dRootV1, Y.encodeStateAsUpdate(dRootSrc))
            Y.applyUpdateV2(dRootV2, Y.encodeStateAsUpdateV2(dRootSrc))
            assertInvariant(dRootV1.share.has('root\uFFFD') && !dRootV1.share.has('root\uD83D'), 'B.3 root V1 key mismatch')
            assertInvariant(dRootV2.share.has('root\uFFFD') && !dRootV2.share.has('root\uD83D'), 'B.3 root V2 key mismatch')
            assertInvariant(dRootV1.get('root\uFFFD').toString() === '\uFFFDtail', `B.3 root V1 text mismatch: ${JSON.stringify(dRootV1.get('root\uFFFD').toString())}`)
            assertInvariant(dRootV2.get('root\uFFFD').toString() === '\uFFFDtail', `B.3 root V2 text mismatch: ${JSON.stringify(dRootV2.get('root\uFFFD').toString())}`)
            assertNoLoneSurrogatesInDoc(dRootV1, 'BUG-V2-AUDIT:B3:rootV1')
            assertNoLoneSurrogatesInDoc(dRootV2, 'BUG-V2-AUDIT:B3:rootV2')

            // ContentFormat writeKey ending in '\uD83D' + ContentString starting in '\uDE00'
            dFmtSrc.transact(() => {
              const t = dFmtSrc.get('t')
              t.insert(0, 'x')
              t.format(0, 1, { 'fmt\uD83D': true })
              t.insert(1, '\uDE00y')
            })
            Y.applyUpdate(dFmtV1, Y.encodeStateAsUpdate(dFmtSrc))
            Y.applyUpdateV2(dFmtV2, Y.encodeStateAsUpdateV2(dFmtSrc))
            assertInvariant(dFmtV1.get('t').toString() === 'x\uFFFDy', `B.3 fmt V1 text mismatch: ${JSON.stringify(dFmtV1.get('t').toString())}`)
            assertInvariant(dFmtV2.get('t').toString() === 'x\uFFFDy', `B.3 fmt V2 text mismatch: ${JSON.stringify(dFmtV2.get('t').toString())}`)
            assertInvariant(dFmtV2.get('t').toDeltaDeep().equals(dFmtV1.get('t').toDeltaDeep()), 'B.3 fmt V2 delta diverged from V1')
            assertNoLoneSurrogatesInDoc(dFmtV1, 'BUG-V2-AUDIT:B3:fmtV1')
            assertNoLoneSurrogatesInDoc(dFmtV2, 'BUG-V2-AUDIT:B3:fmtV2')

            // ContentType node name writeKey ending in '\uD83D' + ContentString starting in '\uDE00'
            dTagSrc.transact(() => {
              const r = dTagSrc.get('r')
              const el = new Y.Node('tag\uD83D')
              r.insert(0, [el])
              r.insert(1, '\uDE00z')
            })
            Y.applyUpdate(dTagV1, Y.encodeStateAsUpdate(dTagSrc))
            Y.applyUpdateV2(dTagV2, Y.encodeStateAsUpdateV2(dTagSrc))
            assertInvariant(dTagV2.get('r').toDeltaDeep().equals(dTagV1.get('r').toDeltaDeep()), 'B.3 tag V2 delta diverged from V1')
            const tagArrV2 = dTagV2.get('r').toArray()
            assertInvariant(tagArrV2.length === 2 && tagArrV2[0] instanceof Y.Node && tagArrV2[0].name === 'tag\uFFFD', `B.3 tag V2 name mismatch: ${JSON.stringify(tagArrV2)}`)
            assertInvariant(tagArrV2[1] === '\uFFFDz', `B.3 tag V2 text mismatch: ${JSON.stringify(tagArrV2[1])}`)
            assertNoLoneSurrogatesInDoc(dTagV1, 'BUG-V2-AUDIT:B3:tagV1')
            assertNoLoneSurrogatesInDoc(dTagV2, 'BUG-V2-AUDIT:B3:tagV2')
          } finally {
            dRootSrc.destroy()
            dRootV1.destroy()
            dRootV2.destroy()
            dFmtSrc.destroy()
            dFmtV1.destroy()
            dFmtV2.destroy()
            dTagSrc.destroy()
            dTagV1.destroy()
            dTagV2.destroy()
          }
        }
        runB3()
      } catch (err) {
        failures.push(`Part B: ${err instanceof Error ? err.message : String(err)}`)
      }

      // Part C (1A-P2-1): encodeStateAsUpdateV2 with custom UpdateEncoderV2/UpdateEncoderV1 subclasses drops pendingStructs/pendingDs
      try {
        class CustomEncoderV2 extends Y.UpdateEncoderV2 {}
        class CustomEncoderV1 extends Y.UpdateEncoderV1 {}

        const dOrigin = new Y.Doc()
        const dPending = new Y.Doc()
        const dBase = new Y.Doc()
        dOrigin.clientID = 201
        dPending.clientID = 202
        dBase.clientID = 203
        /** @type {Array<Uint8Array>} */
        const originUpdates = []
        dOrigin.on('updateV2', u => { originUpdates.push(u) })
        try {
          dOrigin.get('t').insert(0, 'hello')
          dOrigin.get('t').insert(5, ' world')
          dOrigin.get('t').delete(0, 2)
          assertInvariant(originUpdates.length === 3, `Part C: expected 3 origin updates, got ${originUpdates.length}`)

          dPending.get('other').insert(0, 'local')
          // Apply update 2 before update 1 -> creates pendingStructs
          Y.applyUpdateV2(dPending, originUpdates[1])
          // Apply delete of unseen items -> creates pendingDs
          Y.applyUpdateV2(dPending, originUpdates[2])
          assertInvariant(
            dPending.store.pendingStructs !== null && dPending.store.pendingDs !== null,
            'Part C: expected dPending to hold both pendingStructs and pendingDs'
          )

          Y.applyUpdateV2(dBase, originUpdates[0])
          const svBase = Y.encodeStateVector(dBase)

          /** @type {Array<{ label: string, isV2: boolean, bytes: Uint8Array }>} */
          const cases = [
            { label: 'default-V2', isV2: true, bytes: Y.encodeStateAsUpdateV2(dPending) },
            { label: 'custom-V2', isV2: true, bytes: Y.encodeStateAsUpdateV2(dPending, undefined, new CustomEncoderV2()) },
            { label: 'default-V1', isV2: false, bytes: Y.encodeStateAsUpdate(dPending) },
            { label: 'custom-V1', isV2: false, bytes: Y.encodeStateAsUpdateV2(dPending, undefined, new CustomEncoderV1()) },
            { label: 'custom-V2-sv', isV2: true, bytes: Y.encodeStateAsUpdateV2(dPending, svBase, new CustomEncoderV2()) },
            { label: 'custom-V1-sv', isV2: false, bytes: Y.encodeStateAsUpdateV2(dPending, svBase, new CustomEncoderV1()) }
          ]

          for (let i = 0; i < cases.length; i++) {
            const c = cases[i]
            const dTarget = new Y.Doc()
            dTarget.clientID = 210 + i
            try {
              Y.applyUpdateV2(dTarget, originUpdates[0])
              if (c.isV2) {
                Y.applyUpdateV2(dTarget, c.bytes)
              } else {
                Y.applyUpdate(dTarget, c.bytes)
              }
              assertInvariant(
                dTarget.get('t').toString() === 'llo world',
                `Part C (${c.label}): expected 'llo world', got ${JSON.stringify(dTarget.get('t').toString())}`
              )
              assertInvariant(
                dTarget.get('other').toString() === 'local',
                `Part C (${c.label}): expected 'local', got ${JSON.stringify(dTarget.get('other').toString())}`
              )
              assertInvariant(
                dTarget.store.pendingStructs === null && dTarget.store.pendingDs === null,
                `Part C (${c.label}): expected pendingStructs & pendingDs resolved`
              )
              verifyDocInvariants(dTarget, { expectNoPending: true, label: `BUG-V2-AUDIT:C:${c.label}` })
            } finally {
              dTarget.destroy()
            }
          }
        } finally {
          dOrigin.destroy()
          dPending.destroy()
          dBase.destroy()
        }
      } catch (err) {
        failures.push(`Part C: ${err instanceof Error ? err.message : String(err)}`)
      }

      // Part D (1A-P2-2): UpdateDecoderV2 accepts non-zero featureFlag
      try {
        const dSrc = new Y.Doc()
        const dOther = new Y.Doc()
        const dReject = new Y.Doc()
        const dAfter = new Y.Doc()
        dSrc.clientID = 301
        dOther.clientID = 302
        dReject.clientID = 303
        dAfter.clientID = 304
        try {
          dSrc.get('t').insert(0, 'hello v2')
          dOther.get('t').insert(0, 'other')
          const validUpdate = Y.encodeStateAsUpdateV2(dSrc)
          const otherValid = Y.encodeStateAsUpdateV2(dOther)
          const emptySv = new Uint8Array([0])
          assertInvariant(validUpdate[0] === 0, `Part D: expected valid V2 featureFlag 0, got ${validUpdate[0]}`)

          /** @type {Array<{ flag: number, bytes: Uint8Array<ArrayBuffer> }>} */
          const badUpdates = []
          const singleByteFlags = [1, 2, 127]
          for (let i = 0; i < singleByteFlags.length; i++) {
            const flag = singleByteFlags[i]
            const cloned = validUpdate.slice()
            cloned[0] = flag
            badUpdates.push({ flag, bytes: cloned })
          }
          // Multi-byte varUint featureFlag = 128 (0x80, 0x01)
          const bad128 = new Uint8Array(validUpdate.length + 1)
          bad128[0] = 0x80
          bad128[1] = 0x01
          bad128.set(validUpdate.subarray(1), 2)
          badUpdates.push({ flag: 128, bytes: bad128 })

          for (let i = 0; i < badUpdates.length; i++) {
            const { flag, bytes } = badUpdates[i]
            assertThrows(() => Y.decodeUpdateV2(bytes), `Part D (flag=${flag}) decodeUpdateV2`)
            assertThrows(() => Y.applyUpdateV2(dReject, bytes), `Part D (flag=${flag}) applyUpdateV2 #1`)
            assertThrows(() => Y.applyUpdateV2(dReject, bytes), `Part D (flag=${flag}) applyUpdateV2 #2 (pooled)`)
            assertThrows(() => Y.readUpdateV2(decoding.createDecoder(bytes), dReject), `Part D (flag=${flag}) readUpdateV2`)
            assertThrows(() => Y.createContentIdsFromUpdateV2(bytes), `Part D (flag=${flag}) createContentIdsFromUpdateV2`)
            assertThrows(() => Y.encodeStateVectorFromUpdateV2(bytes), `Part D (flag=${flag}) encodeStateVectorFromUpdateV2`)
            assertThrows(() => Y.mergeUpdatesV2([otherValid, bytes]), `Part D (flag=${flag}) mergeUpdatesV2 [valid, bad]`)
            assertThrows(() => Y.mergeUpdatesV2([bytes, otherValid]), `Part D (flag=${flag}) mergeUpdatesV2 [bad, valid]`)
            assertThrows(() => Y.diffUpdateV2(bytes, emptySv), `Part D (flag=${flag}) diffUpdateV2`)
            assertThrows(() => Y.convertUpdateFormatV2ToV1(bytes), `Part D (flag=${flag}) convertUpdateFormatV2ToV1`)
          }

          assertInvariant(
            dReject.store.clients.size === 0 && dReject.get('t').toString() === '',
            'Part D: rejected non-zero featureFlag updates must not mutate target Doc'
          )

          // Verify a valid featureFlag === 0 update applies cleanly right after the throws (no corrupted pool state)
          Y.applyUpdateV2(dAfter, validUpdate)
          assertInvariant(
            dAfter.get('t').toString() === 'hello v2',
            `Part D after-throws valid apply expected 'hello v2', got ${JSON.stringify(dAfter.get('t').toString())}`
          )
          const decValid = Y.decodeUpdateV2(validUpdate)
          assertInvariant(decValid.structs.length === 1, 'Part D after-throws decodeUpdateV2 expected 1 struct')
          verifyDocInvariants(dAfter, { expectNoPending: true, label: 'BUG-V2-AUDIT:D-after' })
        } finally {
          dSrc.destroy()
          dOther.destroy()
          dReject.destroy()
          dAfter.destroy()
        }
      } catch (err) {
        failures.push(`Part D: ${err instanceof Error ? err.message : String(err)}`)
      }

      if (failures.length > 0) {
        throw new InvariantError(`BUG-V2-AUDIT failed (${failures.length}/4 parts): ${failures.join(' | ')}`)
      }
    }
  },
  {
    id: 'BUG-GC-KEEP',
    title: 'Item#mergeWith ignores keep (BIT1), wiping gcFilter-protected tombstones on UndoManager release and leaking keep on undo',
    targetPr: 'FIX-GC-1-KEEP',
    run: () => {
      /** @type {Array<'clear' | 'destroy' | 'maxStackSize'>} */
      const releaseModes = ['clear', 'destroy', 'maxStackSize']

      // T1a-exact: gcFilter matching exact 'SSSSS' must NOT wipe 'SSSSS' when adjacent 'AAAAA' (keep=true) releases
      for (let mi = 0; mi < releaseModes.length; mi++) {
        const mode = releaseModes[mi]
        for (const sFirst of [false, true]) {
          const doc = new Y.Doc({
            gc: true,
            gcFilter: item => {
              const c = item.content
              return !(c instanceof Y.ContentString && c.str === 'SSSSS')
            }
          })
          const cid = 500 + mi * 2 + (sFirst ? 1 : 0)
          doc.clientID = cid
          const t = doc.get('t')
          const um = new Y.UndoManager(t, {
            captureTimeout: 0,
            trackedOrigins: new Set(['tracked']),
            maxStackSize: mode === 'maxStackSize' ? 1 : Infinity
          })
          try {
            if (sFirst) {
              t.insert(0, 'SSSSS')
              t.insert(5, 'AAAAA')
            } else {
              t.insert(0, 'AAAAA')
              t.insert(5, 'SSSSS')
            }
            if (mode === 'maxStackSize') {
              t.insert(10, 'ZZZZZ')
            }
            if (sFirst) {
              doc.transact(() => t.delete(0, 5), 'untracked')
              doc.transact(() => t.delete(0, 5), 'tracked')
            } else {
              doc.transact(() => t.delete(0, 5), 'tracked')
              doc.transact(() => t.delete(0, 5), 'untracked')
            }

            if (mode === 'clear') {
              um.clear()
            } else if (mode === 'destroy') {
              um.destroy()
            } else {
              // Evict first StackItem ('AAAAA') via maxStackSize: 1
              doc.transact(() => t.delete(0, 5), 'tracked')
            }

            const clockA = sFirst ? 5 : 0
            const clockS = sFirst ? 0 : 5
            const slotA = doc.store.getRaw(cid, clockA)
            const slotS = doc.store.getRaw(cid, clockS)
            assertInvariant(
              slotA instanceof Y.Item && slotA.content instanceof Y.ContentDeleted && slotA.length === 5 && !slotA.keep && !slotA.countable,
              `T1a-exact(${mode},sFirst=${sFirst}): expected 'AAAAA' GC'd to ContentDeleted(5, countable=false), got ${slotA instanceof Y.Item ? `${slotA.content.constructor.name}(len=${slotA.length},keep=${slotA.keep},countable=${slotA.countable})` : slotA.constructor.name}`
            )
            assertInvariant(
              slotS instanceof Y.Item && slotS.content instanceof Y.ContentString && slotS.content.str === 'SSSSS' && !slotS.keep,
              `T1a-exact(${mode},sFirst=${sFirst}): gcFilter-protected 'SSSSS' was wiped or leaked keep! got ${slotS instanceof Y.Item ? `${slotS.content.constructor.name}(len=${slotS.length},keep=${slotS.keep})` : slotS.constructor.name}`
            )
            verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-GC-KEEP:T1a-exact:${mode}:${sFirst}` })
          } finally {
            if (mode !== 'destroy') um.destroy()
            doc.destroy()
          }
        }
      }

      // T1a-includes: gcFilter using includes('SSSSS') must still allow 'AAAAA' to GC while preserving 'SSSSS'
      for (const sFirst of [false, true]) {
        const doc = new Y.Doc({
          gc: true,
          gcFilter: item => {
            const c = item.content
            return !(c instanceof Y.ContentString && c.str.includes('SSSSS'))
          }
        })
        const cid = sFirst ? 511 : 510
        doc.clientID = cid
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0, trackedOrigins: new Set(['tracked']) })
        try {
          if (sFirst) {
            t.insert(0, 'SSSSS')
            t.insert(5, 'AAAAA')
            doc.transact(() => t.delete(0, 5), 'untracked')
            doc.transact(() => t.delete(0, 5), 'tracked')
          } else {
            t.insert(0, 'AAAAA')
            t.insert(5, 'SSSSS')
            doc.transact(() => t.delete(0, 5), 'tracked')
            doc.transact(() => t.delete(0, 5), 'untracked')
          }
          um.clear()
          const clockA = sFirst ? 5 : 0
          const clockS = sFirst ? 0 : 5
          const slotA = doc.store.getRaw(cid, clockA)
          const slotS = doc.store.getRaw(cid, clockS)
          assertInvariant(
            slotA instanceof Y.Item && slotA.content instanceof Y.ContentDeleted && slotA.length === 5 && !slotA.keep && !slotA.countable,
            `T1a-includes(sFirst=${sFirst}): 'AAAAA' failed to GC (merged with 'SSSSS'!), got ${slotA instanceof Y.Item ? `${slotA.content.constructor.name}(len=${slotA.length},keep=${slotA.keep},countable=${slotA.countable})` : slotA.constructor.name}`
          )
          assertInvariant(
            slotS instanceof Y.Item && slotS.content instanceof Y.ContentString && slotS.content.str === 'SSSSS' && !slotS.keep,
            `T1a-includes(sFirst=${sFirst}): 'SSSSS' corrupted or leaked keep`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-GC-KEEP:T1a-includes:${sFirst}` })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // T1b: um.undo() restores 'AAAAA' without leaking keep=true onto adjacent gcFilter-protected 'SSSSS'
      for (const sFirst of [false, true]) {
        const doc = new Y.Doc({
          gc: true,
          gcFilter: item => {
            const c = item.content
            return !(c instanceof Y.ContentString && c.str.includes('SSSSS'))
          }
        })
        const cid = sFirst ? 521 : 520
        doc.clientID = cid
        const t = doc.get('t')
        const um = new Y.UndoManager(t, { captureTimeout: 0, trackedOrigins: new Set(['tracked']) })
        try {
          if (sFirst) {
            t.insert(0, 'SSSSS')
            t.insert(5, 'AAAAA')
            doc.transact(() => t.delete(0, 5), 'untracked')
            doc.transact(() => t.delete(0, 5), 'tracked')
          } else {
            t.insert(0, 'AAAAA')
            t.insert(5, 'SSSSS')
            doc.transact(() => t.delete(0, 5), 'tracked')
            doc.transact(() => t.delete(0, 5), 'untracked')
          }
          um.undo()
          assertInvariant(t.toString() === 'AAAAA', `T1b(sFirst=${sFirst}): expected 'AAAAA' after undo, got ${JSON.stringify(t.toString())}`)
          const clockS = sFirst ? 0 : 5
          const slotS = doc.store.getRaw(cid, clockS)
          assertInvariant(
            slotS instanceof Y.Item && slotS.content instanceof Y.ContentString && slotS.content.str === 'SSSSS' && !slotS.keep,
            `T1b(sFirst=${sFirst}): keep=true leaked onto 'SSSSS' after undo! keep=${slotS instanceof Y.Item ? String(slotS.keep) : 'non-item'}`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: `BUG-GC-KEEP:T1b:${sFirst}` })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }

      // T1c: two adjacent keep=true items still merge cleanly AND release _keptChildCounts to 0 on unkeep
      {
        const doc = new Y.Doc({ gc: true })
        doc.clientID = 530
        const root = doc.get('root')
        const box = new Y.Node('box')
        root.insert(0, [box])
        box.insert(0, 'AAAAABBBBB')
        const boxItem = /** @type {Y.Item} */ (box._item)
        const um = new Y.UndoManager(box, { captureTimeout: 0, trackedOrigins: new Set(['tracked']) })
        try {
          doc.transact(() => box.delete(0, 5), 'tracked')
          doc.transact(() => box.delete(0, 5), 'tracked')
          const merged = doc.store.getRaw(530, 1)
          assertInvariant(
            merged instanceof Y.Item && merged.length === 10 && merged.keep === true && merged.deleted,
            `T1c: expected adjacent keep=true items to merge to length 10, got ${merged instanceof Y.Item ? `len=${merged.length},keep=${merged.keep}` : merged.constructor.name}`
          )
          // Delete parent box untracked so boxItem is kept strictly by _keptChildCounts
          doc.transact(() => root.delete(0, 1), 'untracked')
          assertInvariant(boxItem.deleted && boxItem.keep, 'T1c: expected deleted parent boxItem kept by children')
          um.clear()
          const boxSlot = doc.store.getRaw(boxItem._client, boxItem._clock)
          const childSlot = doc.store.getRaw(530, 1)
          assertInvariant(
            boxSlot instanceof Y.Item && boxSlot.content instanceof Y.ContentDeleted && !boxSlot.keep && !boxSlot.countable && childSlot instanceof Y.GC,
            `T1c: deleted parent box failed to GC after clear (_keptChildCounts stuck? box=${boxSlot instanceof Y.Item ? `${boxSlot.content.constructor.name},keep=${boxSlot.keep},countable=${boxSlot.countable}` : boxSlot.constructor.name}, child=${childSlot.constructor.name})`
          )
          verifyDocInvariants(doc, { expectNoPending: true, label: 'BUG-GC-KEEP:T1c' })
        } finally {
          um.destroy()
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-GC-FMT-DEL',
    title: 'gc:true deleting formatted text or unbolding emits bogus delete ops in diffDocsToDelta and corrupts live text in DiffRenderer#acceptAllChanges',
    targetPr: 'FIX-GC-2-FMT-DEL',
    run: () => {
      /**
       * @param {Y.Doc} src
       * @param {boolean} isV2
       * @param {number} cid
       * @return {Y.Doc}
       */
      const cloneViaWireGc = (src, isV2, cid) => {
        const dst = new Y.Doc({ gc: true })
        dst.clientID = cid
        if (isV2) {
          Y.applyUpdateV2(dst, Y.encodeStateAsUpdateV2(src))
        } else {
          Y.applyUpdate(dst, Y.encodeStateAsUpdate(src))
        }
        return dst
      }

      /**
       * @param {Y.Doc} v1
       * @param {Y.Doc} v2
       * @param {string} key
       */
      const applyRootDiff = (v1, v2, key) => {
        const diffDelta = Y.diffDocsToDelta(v1, v2, { renderer: null }).done()
        const base = delta.clone(v1.get(key).toDeltaDeep())
        const op = diffDelta.attrs[key]
        /** @type {delta.Delta<any> | null} */
        let shareDiff = null
        if (op !== undefined && delta.$modifyAttrOp.check(op)) {
          shareDiff = op.value
          base.apply(shareDiff)
        }
        return { shareDiff, applied: base.done(), expected: v2.get(key).toDeltaDeep() }
      }

      // T2a: delete formatted text <b>hello</b> world -> ' world' (NOT 'orld', delete: 5 NOT delete: 7)
      {
        const v1 = new Y.Doc({ gc: true })
        v1.clientID = 1
        v1.get('t').applyDelta(delta.create().insert('hello', { bold: true }).insert(' world').done())
        const v2Local = cloneViaWireGc(v1, false, 2)
        v2Local.get('t').delete(0, 5)
        const v2WireV1 = cloneViaWireGc(v2Local, false, 3)
        const v2WireV2 = cloneViaWireGc(v2Local, true, 4)
        try {
          /** @type {Array<{ label: string, doc: Y.Doc }>} */
          const variants = [
            { label: 'local', doc: v2Local },
            { label: 'wire-V1', doc: v2WireV1 },
            { label: 'wire-V2', doc: v2WireV2 }
          ]
          for (let i = 0; i < variants.length; i++) {
            const { label, doc: v2 } = variants[i]
            const { shareDiff, applied, expected } = applyRootDiff(v1, v2, 't')
            assertInvariant(
              shareDiff !== null && shareDiff.equals(delta.create().delete(5).done()),
              `T2a(${label}): expected plain diff delete(5), got ${JSON.stringify(shareDiff?.toJSON())}`
            )
            assertInvariant(
              applied.equals(expected),
              `T2a(${label}): diffDocsToDelta applied to v1 diverged from v2: got ${JSON.stringify(applied.toJSON())}, expected ${JSON.stringify(expected.toJSON())}`
            )
          }

          // DiffRenderer#acceptAllChanges on both local v2 and wire-decoded v2
          for (const useWire of [false, true]) {
            const v1c = cloneViaWireGc(v1, false, 10 + (useWire ? 1 : 0))
            const targetV2 = useWire ? cloneViaWireGc(v2Local, false, 21) : cloneViaWireGc(v1, false, 20)
            if (!useWire) {
              targetV2.get('t').delete(0, 5)
            }
            const t2 = targetV2.get('t')
            const diff = Y.createDiffRenderer(v1c, targetV2)
            try {
              t2.useRenderer(diff)
              const before = t2.delta
              assertInvariant(before.equals(t2.toDelta({ deep: true })), `T2a-accept(wire=${useWire}): pre-accept cache mismatch`)
              diff.acceptAllChanges()
              assertInvariant(
                t2.delta.equals(t2.toDelta({ deep: true })) && t2.delta.equals(delta.create().insert(' world').done()),
                `T2a-accept(wire=${useWire}): acceptAllChanges corrupted t2.delta: got ${JSON.stringify(t2.delta.toJSON())}, expected ${JSON.stringify(t2.toDelta({ deep: true }).toJSON())}`
              )
            } finally {
              diff.destroy()
              v1c.destroy()
              targetV2.destroy()
            }
          }
        } finally {
          v1.destroy()
          v2Local.destroy()
          v2WireV1.destroy()
          v2WireV2.destroy()
        }
      }

      // T2b: pure unbolding (flat + wire-decoded _hasFormatting===false + nested <p> child node)
      {
        const v1 = new Y.Doc({ gc: true })
        v1.clientID = 1
        v1.get('t').applyDelta(delta.create().insert('hello', { bold: true }).insert(' world').done())
        v1.get('nested').applyDelta(delta.create().insert([delta.create('p').insert('hello', { bold: true }).insert(' world')]).done())

        const v2Local = cloneViaWireGc(v1, false, 2)
        v2Local.get('t').format(0, 5, { bold: null })
        const pChild = v2Local.get('nested').get(0)
        assertInvariant(pChild instanceof Y.Node, 'T2b: expected nested <p> Y.Node')
        if (pChild instanceof Y.Node) {
          pChild.format(0, 5, { bold: null })
        }
        const v2WireV1 = cloneViaWireGc(v2Local, false, 3)
        const v2WireV2 = cloneViaWireGc(v2Local, true, 4)
        try {
          assertInvariant(v2WireV1.get('t')._hasFormatting === false, 'T2b: expected wire-decoded v2 t._hasFormatting === false')
          /** @type {Array<{ label: string, doc: Y.Doc }>} */
          const variants = [
            { label: 'local', doc: v2Local },
            { label: 'wire-V1', doc: v2WireV1 },
            { label: 'wire-V2', doc: v2WireV2 }
          ]
          for (let i = 0; i < variants.length; i++) {
            const { label, doc: v2 } = variants[i]
            for (const rootKey of ['t', 'nested']) {
              const { applied, expected } = applyRootDiff(v1, v2, rootKey)
              assertInvariant(
                applied.equals(expected),
                `T2b(${label},${rootKey}): diffDocsToDelta applied to v1 diverged from v2: got ${JSON.stringify(applied.toJSON())}, expected ${JSON.stringify(expected.toJSON())}`
              )
            }
          }

          // DiffRenderer acceptAllChanges & rejectChanges under gc:true (local + wire-decoded)
          for (const useWire of [false, true]) {
            const v1a = cloneViaWireGc(v1, false, 30 + (useWire ? 1 : 0))
            const v2a = useWire ? cloneViaWireGc(v2Local, false, 32) : cloneViaWireGc(v1, false, 33)
            if (!useWire) {
              v2a.get('t').format(0, 5, { bold: null })
            }
            const t2a = v2a.get('t')
            const diffA = Y.createDiffRenderer(v1a, v2a)
            try {
              t2a.useRenderer(diffA)
              const preA = t2a.delta
              assertInvariant(preA.equals(t2a.toDelta({ deep: true })), `T2b-accept(wire=${useWire}): pre-accept cache mismatch`)
              diffA.acceptAllChanges()
              assertInvariant(
                t2a.delta.equals(t2a.toDelta({ deep: true })) && t2a.delta.equals(delta.create().insert('hello world').done()),
                `T2b-accept(wire=${useWire}): corrupted t2.delta or leaked format attribution: ${JSON.stringify(t2a.delta.toJSON())}`
              )
            } finally {
              diffA.destroy()
              v1a.destroy()
              v2a.destroy()
            }

            const v1r = cloneViaWireGc(v1, false, 34 + (useWire ? 1 : 0))
            const v2r = useWire ? cloneViaWireGc(v2Local, false, 36) : cloneViaWireGc(v1, false, 37)
            if (!useWire) {
              v2r.get('t').format(0, 5, { bold: null })
            }
            const t2r = v2r.get('t')
            const diffR = Y.createDiffRenderer(v1r, v2r)
            try {
              t2r.useRenderer(diffR)
              const preR = t2r.delta
              assertInvariant(preR.equals(t2r.toDelta({ deep: true })), `T2b-reject(wire=${useWire}): pre-reject cache mismatch`)
              diffR.rejectChanges(Y.createID(1, 0))
              assertInvariant(
                t2r.delta.equals(t2r.toDelta({ deep: true })) && t2r.delta.equals(v1r.get('t').toDelta({ deep: true })),
                `T2b-reject(wire=${useWire}): rejectChanges drifted or leaked format attribution: cached=${JSON.stringify(t2r.delta.toJSON())} fresh=${JSON.stringify(t2r.toDelta({ deep: true }).toJSON())}`
              )
            } finally {
              diffR.destroy()
              v1r.destroy()
              v2r.destroy()
            }
          }
        } finally {
          v1.destroy()
          v2Local.destroy()
          v2WireV1.destroy()
          v2WireV2.destroy()
        }
      }

      // T2c: mixed pre-deleted prefix + formatted delete + partial unbold + format value change red->blue
      {
        const v1 = new Y.Doc({ gc: true })
        v1.clientID = 1
        const t1 = v1.get('t')
        t1.insert(0, 'PRE')
        t1.delete(0, 3)
        t1.applyDelta(
          delta.create()
            .insert('DEL', { italic: true })
            .insert('BOLD', { bold: true })
            .insert('COLOR', { color: 'red' })
            .insert('END')
            .done()
        )
        /** @type {Y.ID | null} */
        let delTextId = null
        /** @type {Y.ID | null} */
        let colorRedId = null
        for (let it = t1._start; it !== null; it = it.right) {
          if (it.deleted) continue
          const ic = it._content
          if (typeof ic === 'string' && ic === 'DEL') {
            delTextId = it.id
          } else if (typeof ic !== 'string' && ic instanceof Y.ContentFormat && ic.key === 'color' && ic.value === 'red') {
            colorRedId = it.id
          }
        }
        assertInvariant(delTextId !== null && colorRedId !== null, 'T2c: expected DEL and color=red item IDs')

        const applyT2cEdits = (/** @type {Y.Doc} */ doc) => {
          const t = doc.get('t')
          t.delete(0, 3)
          t.format(0, 2, { bold: null })
          t.format(4, 5, { color: 'blue' })
        }

        const v2Local = cloneViaWireGc(v1, false, 2)
        applyT2cEdits(v2Local)
        const v2WireV1 = cloneViaWireGc(v2Local, false, 3)
        const v2WireV2 = cloneViaWireGc(v2Local, true, 4)
        try {
          /** @type {Array<{ label: string, doc: Y.Doc }>} */
          const variants = [
            { label: 'local', doc: v2Local },
            { label: 'wire-V1', doc: v2WireV1 },
            { label: 'wire-V2', doc: v2WireV2 }
          ]
          for (let i = 0; i < variants.length; i++) {
            const { label, doc: v2 } = variants[i]
            const { applied, expected } = applyRootDiff(v1, v2, 't')
            assertInvariant(
              applied.equals(expected),
              `T2c(${label}): diffDocsToDelta applied to v1 diverged from v2: got ${JSON.stringify(applied.toJSON())}, expected ${JSON.stringify(expected.toJSON())}`
            )
          }

          // DiffRenderer partial acceptChanges
          const v1Acc = cloneViaWireGc(v1, false, 41)
          const v2Acc = cloneViaWireGc(v1, false, 42)
          applyT2cEdits(v2Acc)
          const t2Acc = v2Acc.get('t')
          const diffAcc = Y.createDiffRenderer(v1Acc, v2Acc)
          try {
            t2Acc.useRenderer(diffAcc)
            const initAcc = t2Acc.delta
            assertInvariant(initAcc.equals(t2Acc.toDeltaDeep()), 'T2c-accept: initial cache mismatch')
            diffAcc.acceptChanges(/** @type {Y.ID} */ (colorRedId))
            assertInvariant(
              t2Acc.delta.equals(t2Acc.toDeltaDeep()),
              `T2c-accept(color): cache drifted: cached=${JSON.stringify(t2Acc.delta.toJSON())} fresh=${JSON.stringify(t2Acc.toDeltaDeep().toJSON())}`
            )
            diffAcc.acceptChanges(/** @type {Y.ID} */ (delTextId))
            assertInvariant(
              t2Acc.delta.equals(t2Acc.toDeltaDeep()),
              `T2c-accept(del+unbold): cache drifted: cached=${JSON.stringify(t2Acc.delta.toJSON())} fresh=${JSON.stringify(t2Acc.toDeltaDeep().toJSON())}`
            )
          } finally {
            diffAcc.destroy()
            v1Acc.destroy()
            v2Acc.destroy()
          }

          // DiffRenderer rejectAllChanges
          const v1Rej = cloneViaWireGc(v1, false, 43)
          const v2Rej = cloneViaWireGc(v1, false, 44)
          applyT2cEdits(v2Rej)
          const t2Rej = v2Rej.get('t')
          const diffRej = Y.createDiffRenderer(v1Rej, v2Rej)
          try {
            t2Rej.useRenderer(diffRej)
            const initRej = t2Rej.delta
            assertInvariant(initRej.equals(t2Rej.toDeltaDeep()), 'T2c-rejectAll: initial cache mismatch')
            diffRej.rejectAllChanges()
            assertInvariant(
              t2Rej.delta.equals(t2Rej.toDeltaDeep()) && t2Rej.delta.equals(v1Rej.get('t').toDeltaDeep()),
              `T2c-rejectAll: cache drifted: cached=${JSON.stringify(t2Rej.delta.toJSON())} fresh=${JSON.stringify(t2Rej.toDeltaDeep().toJSON())}`
            )
          } finally {
            diffRej.destroy()
            v1Rej.destroy()
            v2Rej.destroy()
          }
        } finally {
          v1.destroy()
          v2Local.destroy()
          v2WireV1.destroy()
          v2WireV2.destroy()
        }
      }

      // T2d: custom AbstractRenderer returning 0 from hasItem must NEVER have readContent invoked
      // on unclaimed ContentDeleted tombstones, and generic fast path must still emit delete
      {
        class StrictNoClaimRenderer extends Y.AbstractRenderer {
          constructor () {
            super()
            this.readContentCalls = 0
          }

          /** @return {0} */
          hasItem () {
            return 0
          }

          readContent () {
            this.readContentCalls++
            throw new Error('readContent must not be called for unclaimed ContentDeleted')
          }

          contentLength () {
            return 0
          }
        }

        const doc = new Y.Doc({ gc: true })
        doc.clientID = 55
        const t = doc.get('t')
        const customR = new StrictNoClaimRenderer()
        try {
          t.insert(0, 'hello world')
          t.delete(0, 5)
          const changeIds = Y.createIdSet()
          changeIds.add(55, 0, 5)
          const d = t.toDelta({ renderer: customR, itemsToRender: changeIds, deep: true })
          assertInvariant(customR.readContentCalls === 0, `T2d: unclaimed ContentDeleted invoked readContent (${customR.readContentCalls} calls)`)
          assertInvariant(d.equals(delta.create().delete(5).done()), `T2d: expected generic fast-path delete(5), got ${JSON.stringify(d.toJSON())}`)
        } finally {
          customR.destroy()
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-GC-REJECT',
    title: 'DiffRenderer#rejectChanges leaves empty ContentType shells and leaked rehydrated payloads on GCd tombstones in nextDoc',
    targetPr: 'FIX-GC-3-REJECT',
    run: () => {
      /**
       * Verify every deleted `Item` in `doc.store` for `client` overlapping `[startClock, endClock)`
       * is a `ContentDeleted` (with optional `countable === false` and `redone !== null` checks),
       * ensuring zero leftover `ContentType` shells or rehydrated string/format payloads.
       *
       * @param {Y.Doc} doc
       * @param {number} client
       * @param {number} startClock
       * @param {number} endClock
       * @param {boolean} expectCountableFalse
       * @param {boolean} expectRedone
       * @param {string} label
       */
      const assertDeletedRangeClean = (doc, client, startClock, endClock, expectCountableFalse, expectRedone, label) => {
        const structs = doc.store.clients.get(client)
        assertInvariant(structs !== undefined, `${label}: missing client ${client} in store`)
        if (structs === undefined) return
        let checked = 0
        for (let i = 0; i < structs.length; i++) {
          const s = structs[i]
          if (s._clock + s.length <= startClock || s._clock >= endClock) continue
          if (!(s instanceof Y.Item)) continue
          checked++
          assertInvariant(s.deleted, `${label}: expected struct (${client},${s._clock}) deleted`)
          assertInvariant(
            s.content instanceof Y.ContentDeleted,
            `${label}: leaked non-ContentDeleted tombstone (${client},${s._clock},len=${s.length}): ${s.content.constructor.name}`
          )
          if (expectCountableFalse) {
            assertInvariant(
              s.countable === false,
              `${label}: deleted ContentDeleted tombstone (${client},${s._clock}) left countable=true`
            )
          }
          if (expectRedone) {
            assertInvariant(
              s.redone !== null,
              `${label}: expected deleted tombstone (${client},${s._clock}) to keep redone !== null`
            )
          }
        }
        assertInvariant(checked > 0, `${label}: expected at least 1 deleted Item in [${startClock}, ${endClock})`)
      }

      // T3a: Nested ContentType (<box>hi</box>) + formatted text under gc:true AND gc:false with wire-decoded ContentDeleted
      for (const nextGc of [true, false]) {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        const root1 = prevDoc.get('root')
        const box = new Y.Node('box')
        root1.insert(0, [box])
        box.insert(0, 'hi')
        root1.applyDelta(delta.create().retain(1).insert('bold', { bold: true }).done())

        const tmpGc = new Y.Doc({ gc: true })
        tmpGc.clientID = 2
        Y.applyUpdate(tmpGc, Y.encodeStateAsUpdate(prevDoc))
        tmpGc.get('root').delete(0, 5)

        const nextDoc = nextGc ? tmpGc : new Y.Doc({ gc: false })
        if (!nextGc) {
          nextDoc.clientID = 3
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(tmpGc))
        }
        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          diff.rejectChanges(Y.createID(1, 0), Y.createID(1, 8))
          assertInvariant(
            nextDoc.get('root').toDeltaDeep().equals(prevDoc.get('root').toDeltaDeep()),
            `T3a(gc=${nextGc}): restored root mismatch: ${JSON.stringify(nextDoc.get('root').toDeltaDeep().toJSON())}`
          )
          assertDeletedRangeClean(nextDoc, 1, 0, 1, true, true, `T3a(gc=${nextGc}):box`)
          assertDeletedRangeClean(nextDoc, 1, 3, 9, true, true, `T3a(gc=${nextGc}):bold`)
          nextDoc.store.clients.forEach((structs, c) => {
            for (let i = 0; i < structs.length; i++) {
              const s = structs[i]
              if (s instanceof Y.Item && s.deleted) {
                assertInvariant(
                  s.content instanceof Y.ContentDeleted && s.countable === false,
                  `T3a(gc=${nextGc}): leaked deleted payload at (${c},${s._clock}): ${s.content.constructor.name} countable=${s.countable}`
                )
              }
            }
          })
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-GC-REJECT:T3a:prev:${nextGc}` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-GC-REJECT:T3a:next:${nextGc}` })
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
          if (!nextGc) tmpGc.destroy()
        }
      }

      // T3b: Split on a rehydrated ContentString (sub-slice reject & multi-fragment split under gc:true & gc:false)
      for (const nextGc of [true, false]) {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        prevDoc.get('t').insert(0, 'abcdef')

        const tmpGc = new Y.Doc({ gc: true })
        tmpGc.clientID = 2
        Y.applyUpdate(tmpGc, Y.encodeStateAsUpdate(prevDoc))
        tmpGc.get('t').delete(0, 6)

        prevDoc.get('t').delete(0, 2)
        prevDoc.get('t').delete(2, 2)

        const nextDoc = nextGc ? tmpGc : new Y.Doc({ gc: false })
        if (!nextGc) {
          nextDoc.clientID = 3
          Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(tmpGc))
        }
        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          diff.rejectChanges(Y.createID(1, 2))
          assertInvariant(
            nextDoc.get('t').toString() === 'cd',
            `T3b-subslice(gc=${nextGc}): expected 'cd', got ${JSON.stringify(nextDoc.get('t').toString())}`
          )
          assertDeletedRangeClean(nextDoc, 1, 0, 6, true, false, `T3b-subslice(gc=${nextGc})`)
          assertDeletedRangeClean(nextDoc, 1, 2, 4, true, true, `T3b-subslice-redone(gc=${nextGc})`)
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: `BUG-GC-REJECT:T3b1:prev:${nextGc}` })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: `BUG-GC-REJECT:T3b1:next:${nextGc}` })
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
          if (!nextGc) tmpGc.destroy()
        }

        const prev2 = new Y.Doc({ gc: true })
        prev2.clientID = 1
        prev2.get('t').insert(0, 'abcdef')

        const tmp2 = new Y.Doc({ gc: true })
        tmp2.clientID = 2
        Y.applyUpdate(tmp2, Y.encodeStateAsUpdate(prev2))
        const umTmp = new Y.UndoManager(tmp2.get('t'), { captureTimeout: 0 })
        tmp2.get('t').delete(0, 6)
        umTmp.undo()
        tmp2.get('t').delete(0, 6)
        umTmp.clear()
        umTmp.destroy()

        prev2.get('t').delete(2, 2)

        const next2 = nextGc ? tmp2 : new Y.Doc({ gc: false })
        if (!nextGc) {
          next2.clientID = 3
          Y.applyUpdate(next2, Y.encodeStateAsUpdate(tmp2))
        }
        const diff2 = Y.createDiffRenderer(prev2, next2)
        try {
          diff2.rejectChanges(Y.createID(1, 0), Y.createID(1, 5))
          assertInvariant(
            next2.get('t').toString() === 'abef',
            `T3b-split(gc=${nextGc}): expected 'abef', got ${JSON.stringify(next2.get('t').toString())}`
          )
          assertDeletedRangeClean(next2, 1, 0, 6, true, false, `T3b-split(gc=${nextGc}):c1`)
          assertDeletedRangeClean(next2, 2, 0, 6, true, false, `T3b-split(gc=${nextGc}):c2`)
          if (nextGc) {
            assertDeletedRangeClean(next2, 2, 0, 2, true, true, 'T3b-split(gc=true):c2-ab')
            assertDeletedRangeClean(next2, 2, 4, 6, true, true, 'T3b-split(gc=true):c2-ef')
          } else {
            assertDeletedRangeClean(next2, 1, 0, 2, true, true, 'T3b-split(gc=false):c1-ab')
            assertDeletedRangeClean(next2, 1, 4, 6, true, true, 'T3b-split(gc=false):c1-ef')
          }
          verifyDocInvariants(prev2, { expectNoPending: true, label: `BUG-GC-REJECT:T3b2:prev:${nextGc}` })
          verifyDocInvariants(next2, { expectNoPending: true, label: `BUG-GC-REJECT:T3b2:next:${nextGc}` })
        } finally {
          diff2.destroy()
          prev2.destroy()
          next2.destroy()
          if (!nextGc) tmp2.destroy()
        }
      }

      // T3c: Multi-hop .redone chain (resolveRedoneDeletesForReject) with nextDoc-only GC'd hops (string + ContentType)
      {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        prevDoc.get('t').insert(0, 'hello')

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const umNext = new Y.UndoManager(nextDoc.get('t'), { captureTimeout: 0 })
        nextDoc.get('t').delete(0, 5)
        umNext.undo()
        nextDoc.get('t').delete(0, 5)
        umNext.undo()
        nextDoc.get('t').delete(0, 5)
        umNext.clear()
        umNext.destroy()

        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          diff.rejectChanges(Y.createID(1, 0))
          assertInvariant(
            nextDoc.get('t').toString() === 'hello',
            `T3c-str: expected 'hello', got ${JSON.stringify(nextDoc.get('t').toString())}`
          )
          assertDeletedRangeClean(nextDoc, 1, 0, 5, true, true, 'T3c-str:hop0')
          assertDeletedRangeClean(nextDoc, 2, 0, 5, true, true, 'T3c-str:hop1')
          assertDeletedRangeClean(nextDoc, 2, 5, 10, true, true, 'T3c-str:hop2')
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-GC-REJECT:T3c-str:prev' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-GC-REJECT:T3c-str:next' })
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }

        const prevBox = new Y.Doc({ gc: true })
        prevBox.clientID = 1
        const b0 = new Y.Node('box')
        prevBox.get('root').insert(0, [b0])
        b0.insert(0, 'hi')

        const nextBox = new Y.Doc({ gc: true })
        nextBox.clientID = 2
        Y.applyUpdate(nextBox, Y.encodeStateAsUpdate(prevBox))
        const umBox = new Y.UndoManager(nextBox.get('root'), { captureTimeout: 0 })
        nextBox.get('root').delete(0, 1)
        umBox.undo()
        nextBox.get('root').delete(0, 1)
        umBox.undo()
        nextBox.get('root').delete(0, 1)
        umBox.clear()
        umBox.destroy()

        const diffBox = Y.createDiffRenderer(prevBox, nextBox)
        try {
          /** @type {Array<{ c: number, clock: number, len: number }>} */
          const preDeletedGcd = []
          nextBox.store.clients.forEach((structs, c) => {
            for (let i = 0; i < structs.length; i++) {
              const s = structs[i]
              if (s instanceof Y.Item && s.deleted && s.content instanceof Y.ContentDeleted) {
                preDeletedGcd.push({ c, clock: s._clock, len: s.length })
              }
            }
          })
          assertInvariant(
            preDeletedGcd.some(e => e.c === 2 && e.clock === 3),
            'T3c-box: expected final hop (2,3) to be GCd ContentDeleted before rejectChanges'
          )
          diffBox.rejectChanges(Y.createID(1, 0))
          assertInvariant(
            nextBox.get('root').toDeltaDeep().equals(prevBox.get('root').toDeltaDeep()),
            `T3c-box: restored <box>hi</box> mismatch: ${JSON.stringify(nextBox.get('root').toDeltaDeep().toJSON())}`
          )
          assertDeletedRangeClean(nextBox, 2, 3, 4, true, true, 'T3c-box:hop2')
          for (let i = 0; i < preDeletedGcd.length; i++) {
            const e = preDeletedGcd[i]
            assertDeletedRangeClean(nextBox, e.c, e.clock, e.clock + e.len, true, false, `T3c-box:preGcd(${e.c},${e.clock})`)
          }
          verifyDocInvariants(prevBox, { expectNoPending: true, label: 'BUG-GC-REJECT:T3c-box:prev' })
          verifyDocInvariants(nextBox, { expectNoPending: true, label: 'BUG-GC-REJECT:T3c-box:next' })
        } finally {
          diffBox.destroy()
          prevBox.destroy()
          nextBox.destroy()
        }
      }

      // T3d: Partial reject with withheldLive restores tombstones & preserves readContent/delta
      {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        prevDoc.get('t').insert(0, 'AB')

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const t2 = nextDoc.get('t')
        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          t2.useRenderer(diff)
          const initD = t2.delta
          assertInvariant(initD.equals(t2.toDeltaDeep()), 'T3d: initial delta mismatch')
          t2.insert(1, 'X')
          t2.format(1, 1, { bold: true })
          t2.delete(2, 1)
          diff.rejectChanges(Y.createID(1, 1))
          assertInvariant(
            prevDoc.get('t').toString() === 'AB',
            `T3d: expected withheldLive to leave prevDoc intact as 'AB', got ${JSON.stringify(prevDoc.get('t').toString())}`
          )
          assertDeletedRangeClean(nextDoc, 1, 1, 2, true, true, 'T3d:withheldLive')
          const slotB = nextDoc.store.getRaw(1, 1)
          assertInvariant(slotB instanceof Y.Item, 'T3d: expected Item at (1,1)')
          if (slotB instanceof Y.Item) {
            /** @type {Parameters<Y.DiffRenderer['readContent']>[0]} */
            const cs = []
            diff.readContent(cs, 1, 1, true, slotB.content, 1)
            assertInvariant(
              cs.length === 1 && cs[0].content instanceof Y.ContentString && cs[0].content.str === 'B',
              `T3d: diff.readContent failed after reject: ${cs.length}`
            )
          }
          assertInvariant(
            t2.delta.equals(t2.toDeltaDeep()),
            `T3d: t2.delta drifted after withheldLive reject: cached=${JSON.stringify(t2.delta.toJSON())} fresh=${JSON.stringify(t2.toDeltaDeep().toJSON())}`
          )
          verifyDocInvariants(prevDoc, { expectNoPending: true, label: 'BUG-GC-REJECT:T3d:prev' })
          verifyDocInvariants(nextDoc, { expectNoPending: true, label: 'BUG-GC-REJECT:T3d:next' })
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-GC-RELPOS',
    title: 'createAbsolutePositionFromRelativePosition & createRelativePositionFromTypeIndex miscompute intra-item offset on merged ContentDeleted / partial renderedContent under renderers',
    targetPr: 'FIX-GC-4-RELPOS',
    run: () => {
      // Case 1: <b>hello</b> world with 'hello' deleted under gc:true -> merged ContentDeleted(7)
      {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        prevDoc.get('t').applyDelta(delta.create().insert('hello', { bold: true }).insert(' world').done())

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const t2 = nextDoc.get('t')
        t2.delete(0, 5)

        const merged = nextDoc.store.getRaw(1, 0)
        assertInvariant(
          merged instanceof Y.Item && merged.length === 7 && merged.content instanceof Y.ContentDeleted,
          `T4-Case1: expected merged ContentDeleted(7), got ${merged instanceof Y.Item ? `${merged.content.constructor.name}(${merged.length})` : merged.constructor.name}`
        )

        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          const absFmt0 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 0), 0), nextDoc, true, diff)
          const absFmt0Neg = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 0), -1), nextDoc, true, diff)
          const absH = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 1), 0), nextDoc, true, diff)
          const absFmt6 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 6), 0), nextDoc, true, diff)
          const absFmt6Neg = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 6), -1), nextDoc, true, diff)
          assertInvariant(absFmt0 !== null && absFmt0.index === 0, `T4-Case1: Format@0 assoc=0 expected 0, got ${String(absFmt0?.index)}`)
          assertInvariant(absFmt0Neg !== null && absFmt0Neg.index === 0, `T4-Case1: Format@0 assoc=-1 expected 0, got ${String(absFmt0Neg?.index)}`)
          assertInvariant(absH !== null && absH.index === 0, `T4-Case1: 'h'@1 assoc=0 expected 0, got ${String(absH?.index)}`)
          assertInvariant(absFmt6 !== null && absFmt6.index === 5, `T4-Case1: Format@6 assoc=0 expected 5, got ${String(absFmt6?.index)}`)
          assertInvariant(absFmt6Neg !== null && absFmt6Neg.index === 5, `T4-Case1: Format@6 assoc=-1 expected 5, got ${String(absFmt6Neg?.index)}`)

          for (let i = 0; i <= 11; i++) {
            for (const assoc of [0, -1]) {
              const rel = Y.createRelativePositionFromTypeIndex(t2, i, assoc, diff)
              const abs = Y.createAbsolutePositionFromRelativePosition(rel, nextDoc, true, diff)
              assertInvariant(
                abs !== null && abs.type === t2 && abs.index === i && abs.assoc === assoc,
                `T4-Case1 roundtrip(i=${i},assoc=${assoc}): expected index ${i}, got ${String(abs?.index)} (rel.item=${rel.item ? `(${rel.item.client},${rel.item.clock})` : 'null'})`
              )
            }
          }
          const dPositions1 = []
          for (let i = 0; i <= 11; i++) {
            dPositions1.push(dpos.create([i], 1), dpos.create([i], -1))
          }
          const rPositions1 = Y.createRelativePositionsFromDeltaPositions(t2, dPositions1, { renderer: diff })
          const backPositions1 = Y.createDeltaPositionsFromRelativePositions(t2, rPositions1, { renderer: diff })
          for (let k = 0; k < dPositions1.length; k++) {
            const back = backPositions1[k]
            assertInvariant(
              back !== null && back.path.length === 1 && back.path[0] === dPositions1[k].path[0] && back.assoc === dPositions1[k].assoc,
              `T4-Case1 dpos roundtrip(${JSON.stringify(dPositions1[k])}): got ${JSON.stringify(back)}`
            )
          }
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Case 2: Merged [preDeleted@0..2, newlyDeleted@2..6] -> ContentDeleted(6)
      {
        const prevDoc = new Y.Doc({ gc: true })
        prevDoc.clientID = 1
        prevDoc.get('t').insert(0, 'abcdef')
        prevDoc.get('t').delete(0, 2)

        const nextDoc = new Y.Doc({ gc: true })
        nextDoc.clientID = 2
        Y.applyUpdate(nextDoc, Y.encodeStateAsUpdate(prevDoc))
        const t2 = nextDoc.get('t')
        t2.delete(0, 4)

        const merged = nextDoc.store.getRaw(1, 0)
        assertInvariant(
          merged instanceof Y.Item && merged.length === 6 && merged.content instanceof Y.ContentDeleted,
          `T4-Case2: expected merged ContentDeleted(6), got ${merged instanceof Y.Item ? `${merged.content.constructor.name}(${merged.length})` : merged.constructor.name}`
        )

        const diff = Y.createDiffRenderer(prevDoc, nextDoc)
        try {
          const absPre0 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 0), 0), nextDoc, true, diff)
          const absClk2 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 2), 0), nextDoc, true, diff)
          const absClk5 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 5), 0), nextDoc, true, diff)
          assertInvariant(absPre0 !== null && absPre0.index === 0, `T4-Case2: preDeleted@0 expected 0, got ${String(absPre0?.index)}`)
          assertInvariant(absClk2 !== null && absClk2.index === 0, `T4-Case2: newlyDeleted@2 expected 0 (NOT 2!), got ${String(absClk2?.index)}`)
          assertInvariant(absClk5 !== null && absClk5.index === 3, `T4-Case2: newlyDeleted@5 expected 3 (NOT 5!), got ${String(absClk5?.index)}`)

          for (let i = 0; i <= 4; i++) {
            for (const assoc of [0, -1]) {
              const rel = Y.createRelativePositionFromTypeIndex(t2, i, assoc, diff)
              const abs = Y.createAbsolutePositionFromRelativePosition(rel, nextDoc, true, diff)
              assertInvariant(
                abs !== null && abs.type === t2 && abs.index === i && abs.assoc === assoc,
                `T4-Case2 roundtrip(i=${i},assoc=${assoc}): expected index ${i}, got ${String(abs?.index)} (rel.item=${rel.item ? `(${rel.item.client},${rel.item.clock})` : 'null'})`
              )
            }
          }
          const dPositions2 = []
          for (let i = 0; i <= 4; i++) {
            dPositions2.push(dpos.create([i], 1), dpos.create([i], -1))
          }
          const rPositions2 = Y.createRelativePositionsFromDeltaPositions(t2, dPositions2, { renderer: diff })
          const backPositions2 = Y.createDeltaPositionsFromRelativePositions(t2, rPositions2, { renderer: diff })
          for (let k = 0; k < dPositions2.length; k++) {
            const back = backPositions2[k]
            assertInvariant(
              back !== null && back.path.length === 1 && back.path[0] === dPositions2[k].path[0] && back.assoc === dPositions2[k].assoc,
              `T4-Case2 dpos roundtrip(${JSON.stringify(dPositions2[k])}): got ${JSON.stringify(back)}`
            )
          }
        } finally {
          diff.destroy()
          prevDoc.destroy()
          nextDoc.destroy()
        }
      }

      // Case 3: AttributionsRenderer with partial custom renderedContent (clocks 2..5 of 6-char live item 'abcdef')
      {
        const doc = new Y.Doc({ gc: false })
        doc.clientID = 1
        const t = doc.get('t')
        t.insert(0, 'abcdef')
        const rc = Y.createIdSet()
        rc.add(1, 2, 4) // renders only 'cdef'
        const attrs = Y.createContentMap()
        const r = Y.createAttributionsRenderer(attrs, { renderedContent: rc })
        try {
          const absClk2 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 2), 0), doc, true, r)
          const absClk5 = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, 't', Y.createID(1, 5), 0), doc, true, r)
          assertInvariant(absClk2 !== null && absClk2.index === 0, `T4-Case3: renderedContent@2 expected 0, got ${String(absClk2?.index)}`)
          assertInvariant(absClk5 !== null && absClk5.index === 3, `T4-Case3: renderedContent@5 expected 3, got ${String(absClk5?.index)}`)
          for (let i = 0; i <= 4; i++) {
            for (const assoc of [0, -1]) {
              const rel = Y.createRelativePositionFromTypeIndex(t, i, assoc, r)
              const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc, true, r)
              assertInvariant(
                abs !== null && abs.type === t && abs.index === i && abs.assoc === assoc,
                `T4-Case3 roundtrip(i=${i},assoc=${assoc}): expected index ${i}, got ${String(abs?.index)}`
              )
            }
          }
          const dPositions3 = []
          for (let i = 0; i <= 4; i++) {
            dPositions3.push(dpos.create([i], 1), dpos.create([i], -1))
          }
          const rPositions3 = Y.createRelativePositionsFromDeltaPositions(t, dPositions3, { renderer: r })
          const backPositions3 = Y.createDeltaPositionsFromRelativePositions(t, rPositions3, { renderer: r })
          for (let k = 0; k < dPositions3.length; k++) {
            const back = backPositions3[k]
            assertInvariant(
              back !== null && back.path.length === 1 && back.path[0] === dPositions3[k].path[0] && back.assoc === dPositions3[k].assoc,
              `T4-Case3 dpos roundtrip(${JSON.stringify(dPositions3[k])}): got ${JSON.stringify(back)}`
            )
          }
        } finally {
          r.destroy()
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-GC-SUBDOC',
    title: 'ContentDoc#delete and Doc#load emit phantom subdocs.loaded for subdocs deleted in the same transaction',
    targetPr: 'FIX-GC-5-SUBDOC',
    run: () => {
      // (a) Local add(shouldLoad: true) + delete in same tx
      {
        const doc = new Y.Doc()
        doc.clientID = 1
        /** @type {Array<string>} */
        const loadedGuids = []
        /** @type {Array<string>} */
        const addedGuids = []
        doc.on('subdocs', ev => {
          ev.loaded.forEach(d => { loadedGuids.push(d.guid) })
          ev.added.forEach(d => { addedGuids.push(d.guid) })
        })
        try {
          const m = doc.get('m')
          doc.transact(() => {
            m.setAttr('k', new Y.Doc({ guid: 's1', shouldLoad: true }))
            m.deleteAttr('k')
          })
          assertInvariant(!loadedGuids.includes('s1'), `T5a: same-tx deleted subdoc fired subdocs.loaded: ${JSON.stringify(loadedGuids)}`)
          assertInvariant(!addedGuids.includes('s1'), `T5a: same-tx deleted subdoc fired subdocs.added: ${JSON.stringify(addedGuids)}`)
          assertInvariant(doc.subdocs.size === 0, `T5a: expected doc.subdocs.size === 0, got ${doc.subdocs.size}`)
        } finally {
          doc.destroy()
        }
      }

      // (b) Remote applyUpdate of merged [add(autoLoad: true), delete] under both gc:false and gc:true
      {
        const src = new Y.Doc({ gc: false })
        src.clientID = 10
        src.get('m').setAttr('k', new Y.Doc({ guid: 's-remote', autoLoad: true }))
        src.get('m').deleteAttr('k')
        const mergedUpdate = Y.encodeStateAsUpdate(src)
        try {
          for (const gc of [false, true]) {
            const dst = new Y.Doc({ gc })
            dst.clientID = gc ? 12 : 11
            /** @type {Array<string>} */
            const loadedGuids = []
            /** @type {Array<string>} */
            const addedGuids = []
            dst.on('subdocs', ev => {
              ev.loaded.forEach(d => { loadedGuids.push(d.guid) })
              ev.added.forEach(d => { addedGuids.push(d.guid) })
            })
            try {
              Y.applyUpdate(dst, mergedUpdate)
              assertInvariant(!loadedGuids.includes('s-remote'), `T5b(gc=${gc}): remote merged add+delete fired subdocs.loaded: ${JSON.stringify(loadedGuids)}`)
              assertInvariant(!addedGuids.includes('s-remote'), `T5b(gc=${gc}): remote merged add+delete fired subdocs.added: ${JSON.stringify(addedGuids)}`)
              assertInvariant(dst.subdocs.size === 0, `T5b(gc=${gc}): expected dst.subdocs.size === 0, got ${dst.subdocs.size}`)
            } finally {
              dst.destroy()
            }
          }
        } finally {
          src.destroy()
        }
      }

      // (c) Pre-existing unloaded subdoc: transact(() => { sub.load(); m.deleteAttr('k') })
      {
        const doc = new Y.Doc()
        doc.clientID = 3
        const m = doc.get('m')
        const sub = new Y.Doc({ guid: 's-pre-c', shouldLoad: false })
        m.setAttr('k', sub)
        /** @type {Set<Y.Doc>} */
        const loaded = new Set()
        /** @type {Set<Y.Doc>} */
        const removed = new Set()
        doc.on('subdocs', ev => {
          ev.loaded.forEach(d => { loaded.add(d) })
          ev.removed.forEach(d => { removed.add(d) })
        })
        try {
          doc.transact(() => {
            sub.load()
            m.deleteAttr('k')
          })
          assertInvariant(removed.has(sub), 'T5c: expected removed to contain sub')
          assertInvariant(!loaded.has(sub), 'T5c: same-tx load()+deleteAttr() must NOT fire subdocs.loaded for deleted subdoc')
          assertInvariant(doc.subdocs.size === 0, `T5c: expected doc.subdocs.size === 0, got ${doc.subdocs.size}`)
        } finally {
          doc.destroy()
        }
      }

      // (d) Reverse order on pre-existing unloaded subdoc: transact(() => { m.deleteAttr('k'); sub.load() })
      {
        const doc = new Y.Doc()
        doc.clientID = 4
        const m = doc.get('m')
        const sub = new Y.Doc({ guid: 's-pre-d', shouldLoad: false })
        m.setAttr('k', sub)
        /** @type {Set<Y.Doc>} */
        const loaded = new Set()
        /** @type {Set<Y.Doc>} */
        const removed = new Set()
        doc.on('subdocs', ev => {
          ev.loaded.forEach(d => { loaded.add(d) })
          ev.removed.forEach(d => { removed.add(d) })
        })
        try {
          doc.transact(() => {
            m.deleteAttr('k')
            sub.load()
          })
          assertInvariant(removed.has(sub), 'T5d: expected removed to contain sub')
          assertInvariant(!loaded.has(sub), 'T5d: same-tx deleteAttr()+load() must NOT fire subdocs.loaded for deleted subdoc')
          assertInvariant(doc.subdocs.size === 0, `T5d: expected doc.subdocs.size === 0, got ${doc.subdocs.size}`)
        } finally {
          doc.destroy()
        }
      }
    }
  },
  {
    id: 'BUG-GC-ROOTJSON',
    title: 'relativePositionToJSON drops empty default root name tname === "" causing JSON roundtrip corruption',
    targetPr: 'FIX-GC-6-ROOTJSON',
    run: () => {
      const emptyDoc = new Y.Doc()
      emptyDoc.clientID = 1
      const filledDoc = new Y.Doc()
      filledDoc.clientID = 2
      filledDoc.get().insert(0, 'abc')
      try {
        /** @type {Array<{ label: string, doc: Y.Doc, pos: Y.RelativePosition, expectedIndex: number }>} */
        const cases = [
          { label: 'empty(0,0)', doc: emptyDoc, pos: Y.createRelativePositionFromTypeIndex(emptyDoc.get(), 0, 0), expectedIndex: 0 },
          { label: 'empty(0,-1)', doc: emptyDoc, pos: Y.createRelativePositionFromTypeIndex(emptyDoc.get(), 0, -1), expectedIndex: 0 },
          { label: 'filled(3,0)', doc: filledDoc, pos: Y.createRelativePositionFromTypeIndex(filledDoc.get(), 3, 0), expectedIndex: 3 },
          { label: 'filled(0,-1)', doc: filledDoc, pos: Y.createRelativePositionFromTypeIndex(filledDoc.get(), 0, -1), expectedIndex: 0 }
        ]
        for (let i = 0; i < cases.length; i++) {
          const { label, doc, pos, expectedIndex } = cases[i]
          assertInvariant(pos.item === null && pos.tname === '', `T6(${label}): setup expected item===null and tname===''`)
          const json = Y.relativePositionToJSON(pos)
          assertInvariant(json.tname === '', `T6(${label}): relativePositionToJSON dropped empty tname: ${JSON.stringify(json)}`)
          const rt = Y.createRelativePositionFromJSON(JSON.parse(JSON.stringify(json)))
          assertInvariant(
            Y.compareRelativePositions(rt, pos) === true,
            `T6(${label}): JSON roundtrip RelativePosition mismatch: ${JSON.stringify(rt)} vs ${JSON.stringify(pos)}`
          )
          const abs = Y.createAbsolutePositionFromRelativePosition(rt, doc)
          assertInvariant(
            abs !== null && abs.type === doc.get() && abs.index === expectedIndex && abs.assoc === pos.assoc,
            `T6(${label}): resolved AbsolutePosition mismatch: ${String(abs?.index)} (expected ${expectedIndex})`
          )
          // Also verify binary encode/decode parity for empty tname === ''
          const binRt = Y.decodeRelativePosition(Y.encodeRelativePosition(rt))
          assertInvariant(Y.compareRelativePositions(binRt, pos) === true, `T6(${label}): binary roundtrip mismatch`)
        }
      } finally {
        emptyDoc.destroy()
        filledDoc.destroy()
      }
    }
  }
]

/**
 * Parse CLI arguments.
 *
 * @param {Array<string>} argv
 */
const parseArgs = argv => {
  let listOnly = false
  let reportOnly = false
  /** @type {Array<string>} */
  let filters = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--list') {
      listOnly = true
    } else if (arg === '--report') {
      reportOnly = true
    } else if (arg === '--filter' && i + 1 < argv.length) {
      filters = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node ./tests/lab/bug-reproducers.js [--list] [--filter id1,id2] [--report]')
      process.exit(0)
    }
  }
  return { listOnly, reportOnly, filters }
}

const isMain = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() || '')

if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (args.listOnly) {
    for (let i = 0; i < REPRODUCERS.length; i++) {
      const r = REPRODUCERS[i]
      console.log(`${r.id.padEnd(8)} [${r.targetPr}] ${r.title}`)
    }
    process.exit(0)
  }

  const selected = args.filters.length === 0
    ? REPRODUCERS
    : REPRODUCERS.filter(r => args.filters.some(f => r.id.toLowerCase().includes(f) || r.targetPr.toLowerCase().includes(f)))

  if (selected.length === 0) {
    console.error(`No reproducers matched --filter=${args.filters.join(',')}`)
    process.exit(2)
  }

  const t0 = performance.now()
  let passed = 0
  let failed = 0

  console.log(`=== Yjs v14 Audited Bug Reproducers (${selected.length} tests, mode=${args.reportOnly ? 'report' : 'strict'}) ===`)
  for (let i = 0; i < selected.length; i++) {
    const rep = selected[i]
    const rt0 = performance.now()
    try {
      rep.run()
      passed++
      console.log(`  [PASS] ${rep.id.padEnd(8)} (${rep.targetPr}) ${rep.title} (${(performance.now() - rt0).toFixed(1)}ms)`)
    } catch (err) {
      failed++
      const msg = err instanceof Error ? err.message : String(err)
      console.log(`  [FAIL] ${rep.id.padEnd(8)} (${rep.targetPr}) ${rep.title} (${(performance.now() - rt0).toFixed(1)}ms)`)
      console.log(`         -> ${msg}`)
    }
  }

  console.log(`=== Summary: ${passed} passed, ${failed} failed in ${(performance.now() - t0).toFixed(1)}ms ===`)
  if (failed > 0 && !args.reportOnly) {
    process.exit(1)
  }
}
