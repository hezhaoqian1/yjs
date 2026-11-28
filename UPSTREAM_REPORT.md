# Yjs Latest `main` (`15b0a62` / `14.0.0-rc.30`) — Upstream Bug & Security Audit Report

> **Verified Against Live Upstream `origin/main`**: `15b0a622be2523d5060f78c57c4f7dba6a5e7132` (`git fetch origin main` verified `2026-11-27 17:29 +08:00`: `0` commits ahead of our base `15b0a62`, which is `14.0.0-rc.30` + `ee37f0a` + `91420ac` + PR `#846`).
> **Lab Branch**: `ai-lab/yjs-hardening` (`35` commits merged & pushed to `github` so far: `e6126fd`..`f7268ac`).
> **Compatibility Guarantee**: Every fix preserves 100% Yjs v1/v2 binary wire compatibility (`13/13` bit-identical SHA-256 digests), CRDT algebraic invariants (commutativity / associativity / idempotency), and zero added dependencies.

---

## Triage Summary vs Latest `yjs/yjs` `main` (`15b0a62`)

| Section | Classification vs Latest `origin/main` (`15b0a62`) | Count | Action for Maintainers |
|---|---|---:|---|
| **Section 1** | **Truly Unreported & Still Unfixed on Latest `main`** | **28 core bugs + 7 binary DoS/security findings** | **File new upstream Issues / PRs before v14 GA** |
| **Section 2** | **Known Upstream Open Issue / Unmerged PR — Still Unfixed on Latest `main`** | **8 bug groups** (`#504`, `#799/#506`, `#809`, `#815/#816`, `#819/#820`, `#824/#827`, `#830`, `#833`) | **Add verified fixes & edge-case reproducers to existing Issues/PRs** |
| **Section 3** | **Already Fixed on Latest `main` (Post-`rc.26`..`rc.30`)** | **4 commits** (`ee37f0a` / `#825`/`#826`, `60a3ac4` / `#838`, `817f80b`, `97fceed`) | **DO NOT re-report** (except missed sibling paths listed in Section 1!) |
| **Section 4** | **Architectural Proof (`#830` vs `#828`)** | **1 formal commutativity analysis** | **Do NOT naively fix `#830`; use causal-stability compaction** |
| **Section 5** | **Verified User-Facing O(N²) Performance Cliffs (`Perf PR #1` & `#2`)** | **2 O(N²) fixes (`43×`/`25×`/`58.8×` speedups, `13/13` SHA-256 identical)** | **Upstream PR candidates with 112.8-page collaborative benchmarks** |

---

## Section 1 — Truly Unreported & Still Unfixed on Latest `main` (`15b0a62`)

*(Never reported upstream to our knowledge via GitHub Issues/PRs search + full `main` log audit — highest priority to report before Yjs v14 GA!)*

### Part A — Core Data-Corruption, Crash & Leak Bugs (28 Findings)

#### 1.1 `BUG-1a` & `BUG-1b` (Critical): `UndoManager` `followRedone` Over-Deletes Untracked Text & Under-Deletes Split Redone Items
- **Location**: `src/utils/UndoManager.js` (`popStackItem`, `followRedone`)
- **Impact**: Silent loss of untracked user edits (`BUG-1a`) or orphaned half-undone fragments (`BUG-1b`).
- **Root Cause**:
  - `BUG-1a`: Tracked `'hello'` (`0..5`) merges with untracked `'world'` (`5..10`) into `Item(1, 0..10)`. A tracked delete + undo sets `(1, 0..10).redone = (1, 10)`. Undoing the first tracked op follows `redone` onto the entire 10-char item without clamping/splitting to `[0, 5)`, deleting untracked `'world'`.
  - `BUG-1b`: If redone `Item(1, 2..4, 'ab')` is split by an untracked middle insert `'Z'` into `'a' + 'Z' + 'b'`, `followRedone` only deletes `'a'`, leaving `'b'` behind.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-1a,BUG-1b`
- **Fix (Verified in `c10d58a`)**: Replace single-hop lookup in `popStackItem` with range-clamped multi-hop `followRedoneRange` splitting start/end boundaries and iterating every split fragment covering `[clock, clock + len)`.

#### 1.2 `R-1` (Critical): `diffDocsToDelta(v1, v2)` Leaks Live `DiffRenderer` & Silently Replicates Future `v1` Edits into `v2`!
- **Location**: `src/utils/delta-helpers.js:12` (`diffDocsToDelta`) — missed in `817f80b`
- **Impact**: Silent cross-document data corruption + permanent `update` observer leak.
- **Minimal Reproducer** (`tests/lab/bug-reproducers.js` `R-1`):
  ```js
  const v1 = new Y.Doc({ gc: false }); v1.get('text').insert(0, 'hello')
  const v2 = Y.cloneDoc(v1, { gc: false }); v2.get('text').insert(5, ' world')
  Y.diffDocsToDelta(v1, v2)
  v1.get('text').insert(0, 'LEAKED_')
  // BUG on main (15b0a62): v2.get('text').toString() is now 'LEAKED_hello world'!
  ```
- **Fix (Verified in `20e2746`)**: When `renderer === undefined` (temporary internal `DiffRenderer`, distinct from explicit `{ renderer: null }` or caller-owned `{ renderer }`), wrap computation in `try { ... } finally { renderer.destroy() }`.

#### 1.3 `BUG-11` (High): `Item.mergeWith` Corrupts `_searchMarker` `BIT4` Flag & Creates Duplicate Markers
- **Location**: `src/structs/Item.js` (`Item.prototype.mergeWith`, `ContentFormat.prototype.integrate`), `src/ynode.js` (`clearSearchMarkers`), `src/utils/UndoManager.js`
- **Impact**: Corrupted `_searchMarker` invariants (`m.p.marker === false` and duplicate markers targeting the same `Item`), causing stale index lookups on `YNode` list operations.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-11`
- **Fix (Verified in `c10d58a`)**: Set `this.marker = true` when reassigning markers from `right` to `this`, deduplicate markers pointing to `this`, and clear `m.p.marker = false` whenever emptying `_searchMarker`.

#### 1.4 `ID-COPY-1` (High): `IdRanges.copy()` Omits `cpy._lastIsUsed = true`, Aliasing Mutations Back to Source `IdSet`
- **Location**: `src/utils/ids.js` (`IdRanges.prototype.copy`)
- **Impact**: Mutating a copied `IdSet` silently mutates the source `IdSet` in place (`UndoManager`, `ContentIds`, `IdMap`).
- **Minimal Reproducer** (`tests/lab/bug-reproducers.js` `ID-COPY-1`):
  ```js
  const src = Y.createIdSet(); src.add(1, 0, 5)
  const dest = Y.createIdSet(); Y.insertIntoIdSet(dest, src)
  dest.add(1, 5, 3)
  // BUG on main (15b0a62): src.has(1, 5) === true (range mutated len 5 -> 8)!
  ```
- **Fix (Verified in `c10d58a`)**: Set `cpy._lastIsUsed = true` (and `this._lastIsUsed = true` when sharing `IdRange` objects) in `IdRanges.prototype.copy()`.

#### 1.5 `BUG-ATTR-STALE-INSERT` (High): `AttributionsRenderer` Incremental `.delta` Cache Retains Stale `insert` Attribution After Deletion
- **Location**: `src/ynode.js:1215, 1242, 1249` (`toDelta` `retainDeletes` branch)
- **Impact**: Live `node.delta` permanently diverges from fresh `node.toDeltaDeep()` on both `ContentString` (text) and `ContentAny`/`ContentJSON` (arrays), emitting contradictory `{ insert: ['alice'], delete: [] }` while `toDeltaDeep()` emits `{ delete: [] }`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-ATTR-STALE-INSERT`
- **Fix (Verified in `f8678db`)**: Add typed `_clearsInsertOnDelete` flag on `AbstractRenderer` (`true` on `AttributionsRenderer`, `false` on `DiffRenderer` to preserve `tests/attribution.tests.js:227` and zero `dpdm` cycles) and emit `object.assign({ insert: null, insertAt: null }, attribution)` on `c.deleted && retainDeletes && !c.fresh`.

#### 1.6 `R-2` (High): `DiffRenderer.readContent()` Mutates Live `@readonly` `AttrRange.len`, Truncating Subsequent Renders
- **Location**: `src/utils/Renderer.js:559-588`
- **Impact**: Calling `node.toDelta({ renderer })` twice with a `DiffRenderer` mutates `s.len = clen` on live `AttrRange` instances inside `renderer.deletes`, losing deleted content on the second render!
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter R-2`
- **Fix (Verified in `30e1eb7`)**: Use a local `let slen = s.len` variable instead of mutating `s.len`, and guard `_prevDocStore.getItem` against GC'd `_prevDoc` structs / `skips`.

#### 1.7 `R-3` (High): `collectSuggestedChanges` Breaks `Item.length === content.getLength()` Invariant on Split `_prevDoc` Items
- **Location**: `src/utils/Renderer.js:215-228, 314-356` — introduced/missed in `97fceed`
- **Impact**: Leaves corrupted `Item`s in `StructStore` (`Item (1,0) length=2 !== content.getLength()=1`).
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter R-3`
- **Fix (Verified in `3815bfb`)**: Loop `cClock` across `[s.clock, s.clock + s.len)` splitting `splicedItem` at `cClock + clen` whenever `clen < splicedItem.length`, sync `BIT2` countable flag, and capture `const nextRight = item.right` before splitting.

#### 1.8 `DOC-1` & `DOC-2` (High): Subdoc Deletion Under `gc: true` / `parentDoc.destroy()` Corrupts `ContentDeleted` & Leaks Zombie Subdocs; `Doc.load()` Ordering
- **Location**: `src/utils/Doc.js:149-157, 232`
- **Impact**: Deleting a subdoc under `gc: true` assigns `.doc` directly onto `ContentDeleted` and leaks it into `parent.subdocs`; `parent.destroy()` recreates zombie subdocs inside `parent.subdocs`; `Doc.load()` fires `subdocs` callbacks while `subdoc.shouldLoad === false`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter DOC-1,DOC-2`
- **Fix (Verified in `17c79b8`)**: Only spawn replacement placeholder subdoc when `!item.deleted && !parentDoc.isDestroyed && item.content instanceof ContentDoc`; call `this.subdocs.clear()` in `parentDoc.destroy()`; set `this.shouldLoad = true` before `transact` in `Doc.load()`.

#### 1.9 `BUG-8` (High): `applyDeleteSet` Partial-`Skip` Overlap Puts Already-Deleted Range into `pendingDs`
- **Location**: `src/utils/ids.js` (`applyDeleteSet`)
- **Impact**: When a delete range `[7, 15)` overlaps `Skip [0, 10)` and integrated `Item [10, 15)`, `pendingDs` retains `[7, 15)` instead of `[7, 10)`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-8`
- **Fix (Verified in `e6126fd`)**: Clamp the `unappliedDS` slice to `[max(dsClock, skip.clock), min(dsEnd, skipEnd))`.

#### 1.10 `BUG-13-STACK` (High): Recursive `ContentType.delete()` / `ContentType.gc()` Overflows Call Stack on Deep `Y.Node` Chains
- **Location**: `src/structs/Item.js` (`ContentType.delete`, `ContentType.gc`)
- **Impact**: Deleting a depth-12,000 chain of `Y.Node`s under `gc: true` throws `RangeError: Maximum call stack size exceeded` mid-transaction, leaving partially corrupted state.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-13-STACK`
- **Fix (Verified in `c10d58a`)**: Iterative explicit-stack traversal for `ContentType.delete`, `ContentType.gc`, and `hasKeptDescendant`.

#### 1.11 `TX-3` (High): Remote Formatting Cleanup (`cleanupYTextAfterTransaction`) Pollutes Local `UndoManager` Stacks
- **Location**: `src/utils/Transaction.js:360-396`
- **Impact**: Remote rich-text formatting merges trigger a nested `transact(doc, ..., null)` with `origin = null`, hijacking the local user's `UndoManager` (`undoStack` grows and `redoStack` clears unexpectedly!).
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter TX-3`
- **Fix (Verified in `86c7082`)**: Use a dedicated internal non-`null` origin `Symbol('yjs-format-cleanup')` (NOT `transaction.origin`, so network providers still broadcast cleanup deletes while `UndoManager` stops capturing remote formatting cleanups).

#### 1.12 `BUG-4` (High): `undoContentIds()` Permanently Leaks `UndoManager` Listeners & `keep = true` Flags on `ydoc`
- **Location**: `src/utils/UndoManager.js` (`undoContentIds`)
- **Impact**: Every call leaks permanent `afterTransaction` and `destroy` listeners on `ydoc`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-4`
- **Fix (Verified in `c10d58a`)**: Wrap temporary `UndoManager` in `try { ... } finally { um.clear(true, true); um.destroy() }`.

#### 1.13 `P-1` (Medium-High): `mapItemGet` & `applyDelta` `modifyAttr` Ignore `rendererMode === 2` (Sibling Missed by `60a3ac4` / `#838`)
- **Location**: `src/utils/position-helpers.js:64-67`, `src/ynode.js:1753-1765`
- **Impact**: While `60a3ac4` fixed `nodeMapGetDelta` (`#838`), `mapItemGet` still resolves `RelativePosition`s for future-only map keys hidden by a past renderer, and `applyDelta` `modifyAttr` can silently mutate invisible future nodes!
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter P-1`
- **Fix (Verified in `ac9b6ca`)**: Step `.left` past `rendererMode(renderer, it) === 2` and check `rendererContentLength(renderer, it) === 0` in both `mapItemGet` and `modifyAttr`.

#### 1.14 `P-3` (Medium): `createRelativePositionsFromDeltaPositions()` Pollutes `doc.share` With Nonexistent Root Types
- **Location**: `src/utils/position-helpers.js:108`
- **Impact**: Read-only position lookup calls `root.get(step0)` instead of `root.share.get(step0)`, materializing phantom root types in `doc.share`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter P-3`
- **Fix (Verified in `ac9b6ca`)**: Use `const rootNode = root.share.get(step0); if (rootNode === undefined) continue`.

#### 1.15 `BUG-7` (Medium-High): `gcIdSet()` Crashes on Unknown Client ID or Out-of-Range Clock
- **Location**: `src/utils/ids.js` / `src/utils/transaction-helpers.js`
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-7`
- **Fix (Verified in `c10d58a`)**: Guard absent clients and clamp iteration ranges to `[structs[0].id.clock, lastEnd)`.

#### 1.16 `META-1` (Medium-High): `createContentIdsFromDocDiff(ydocPrev, ydocNext)` Has Reversed Argument Order
- **Location**: `src/utils/meta.js:88-89` (0 callers in `src/` or `tests/`)
- **Impact**: Computes `prev \ next` instead of `next \ prev`, returning empty `inserts` whenever `ydocNext` extends `ydocPrev`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter META-1`
- **Fix (Verified in `bc93c4d`)**: Swap to `excludeContentIds(createContentIdsFromDoc(ydocNext, true), createContentIdsFromDoc(ydocPrev, true))`.

#### 1.17 `BUG-RT-1` (High): `insertContent` Mutates Caller's Immutable `.done()` `Delta` In-Place & Corrupts Memoized `fingerprint`
- **Location**: `src/ynode.js:339-344` (`insertContent`), invoked with `op.format` from `applyDelta` (`src/ynode.js:1707, 1710`)
- **Impact**: Inserting formatted text inside an active format run writes `formats[key] = null` directly onto caller's `op.format`, mutating `.done()` `Delta`s in place, invalidating their memoized `d.fingerprint`, and throwing `TypeError` on `Object.freeze`d format objects!
- **Minimal Reproducer**:
  ```js
  const ytext = new Y.Doc().get('text')
  ytext.insert(0, 'ab', { bold: true })
  const d = delta.create().retain(1).insert('X', { italic: true }).done()
  const fpBefore = d.fingerprint
  ytext.applyDelta(d)
  // BUG on main (15b0a62): d is mutated to { italic: true, bold: null }, fpBefore is now stale!
  ```
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-RT-1`
- **Fix (Verified in `e95d678`)**: Lazy-copy `formats` (`object.assign({}, formats)`) on first mutation inside `insertContent` (zero allocation when unformatted).

#### 1.18 `BUG-RT-3` (Medium-High): `cleanupFormattingGap` Uses `===` Instead of `equalFormats` for Object Format Values
- **Location**: `src/utils/transaction-helpers.js:418, 423`
- **Impact**: ProseMirror/v14 object marks (`{ link: { href: '...' } }`, `{ strong: {} }`) fail reference equality `===` in `cleanupFormattingGap`, leaving redundant `ContentFormat` markers uncollected after deletions between identical object-formatted spans.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-RT-3`
- **Fix (Verified in `cd0f8a3`)**: Export deep structural `equalFormats = fun.equalityDeep` from `transaction-helpers.js` (also fixes nested object/array marks & `['a']` vs `{0:'a'}` false positives; re-exported from `ynode.js` with 0 `dpdm` cycles) and use it at `L424` and `L429`.

#### 1.19 `BUG-SKIP-WRITE` (Critical — Silent Binary Wire Clock Corruption): `Skip.prototype.write` Ignores `offsetEnd`
- **Location**: `src/structs/Skip.js:48-52` vs `src/utils/encoding-helpers.js:61-67`
- **Impact**: `writeStructs` passes `(clock - struct.id.clock, offsetEnd)` to `struct.write` and advances `clock = structEnd - offsetEnd`. Unlike `Item` and `GC`, `Skip.prototype.write` ignores `offsetEnd` and writes `this.length - offset`, silently shifting every subsequent struct clock for that client on decode (e.g., `Item(1, 11)` silently corrupted to clock `17`!).
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-SKIP-WRITE`
- **Fix (Verified in `339b65d`)**: `write (encoder, offset, offsetEnd = 0)` -> `encoding.writeVarUint(encoder.restEncoder, this.length - offset - offsetEnd)`.

#### 1.20 `BUG-SV-SKIP0` (High — State-Vector Hallucination & Zero-Clock Leakage): `encodeStateVectorFromUpdateV2` Reports Non-Zero Clock & `getStateVector` Leaks `(client, 0)` on Leading `Skip(0, len)`
- **Location**: `src/utils/updates.js:231-253`, `src/utils/StructStore.js:123-133`, `src/utils/encoding.js:56-60`
- **Impact**:
  1. `updates.js:232` initializes `let currClock = stopCounting ? 0 : curr.id.clock + curr.length` *before* checking `if (curr.constructor === Skip) { stopCounting = true }` (`L247`), so any update whose first client begins with `Skip(client, 0, len=5)` causes `encodeStateVectorFromUpdate` / `V2` to report `(client -> 5)` even though `[0, 5)` is missing!
  2. Twin bug caught live by `idset-blockset-algebra-fuzzer.js`: `StructStore.js:130` (`getStateVector`) sets `sm.set(client, range.getIds()[0].clock)` even when the first skip starts at `clock === 0`, emitting bogus `(client, 0)` wire entries in `encodeStateVector(doc)` and breaking `encodeStateVector(doc) === encodeStateVectorFromUpdate(encodeStateAsUpdate(doc))`!
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-SV-SKIP0` + `node ./tests/lab/idset-blockset-algebra-fuzzer.js --suite 2`
- **Fix (Verified in `a547671`)**: Initialize `let currClock = 0` at `updates.js:232`; delete `clock === 0` entries in `getStateVector` (`StructStore.js:129-137`); and iterate `store.clients` directly in `writeClientsStructs` (`encoding.js:56-60`) so gapped clients starting with `Skip(0, len)` are still encoded by `encodeStateAsUpdate`.

#### 1.21 `BUG-BLOCKSET-LEADSKIP` (High): `BlockSet.insertInto` Slow Path Emits Spurious Leading `Skip` Blocks at Clock 0
- **Location**: `src/utils/BlockSet.js:284-287, 301-303` (and `BlockSet.exclude` `L183-L210`, `readBlockSet`)
- **Impact**: When merging partial updates via the `insertInto` slow path, `nclock > clock` pushes `new Skip(new ID(clientid, 0), ...)` even when `result.length === 0`, emitting invalid leading `Skip` blocks (which also directly trigger `BUG-SV-SKIP0`!).
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-BLOCKSET-LEADSKIP`
- **Fix (Verified in `a547671`)**: Guard `if (result.length > 0)` before pushing `new Skip(...)` at `L310` and `L328`, and extract shared `trimBlockRangeSkips` invoked post-loop in both `readBlockSet` (preserving duplicate-client security rejection) and `BlockSet.exclude` (removing empty/all-`Skip` client entries).

#### 1.22 `ID-COPY-2` (High — Silent Cross-`IdSet` Aliasing): `mergeIdSets` & `diffIdSet` Leave `_lastIsUsed = false` on Shared `IdRange` Objects
- **Location**: `src/utils/ids.js:596-604` (`mergeIdSets`), `src/utils/ids.js:682-723` (`_diffSet`/`diffIdSet`)
- **Impact**: Twin of `ID-COPY-1`: calling `const m = Y.mergeIdSets([a]); m.add(1, 5, 3)` (or `Y.diffIdSet(a, empty).add(1, 5, 3)`) mutates `a`'s shared `IdRange` in place (`a.has(1, 6)` becomes `true`!).
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter ID-COPY-2`
- **Fix (Verified in `c41c35f`)**: Set `ranges._lastIsUsed = true` on newly constructed `IdRanges` in `mergeIdSets` and `_diffSet`.

#### 1.23 `BUG-IDMAP-INSERT` (High — Attribute Erasure & Duplicates): `insertIntoIdMap` Installs `IdRanges` Instead of `AttrRanges` and Skips `_ensureAttrs` Interning
- **Location**: `src/utils/ids.js:615-641` (live in `DiffRenderer` at `Renderer.js:403, 406`)
- **Impact**: (A) `insertIntoIdMap(dest, idSet)` installs `IdRanges` on `dest.clients`, causing subsequent `dest.add(..., [attr])` or `insertIntoIdMap(dest, otherMap)` to silently drop/wipe attributes! (B) `insertIntoIdMap(mapA, mapB)` skips `_ensureAttrs`, accumulating duplicate equal-value `ContentAttribute` entries and breaking range coalescing.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-IDMAP-INSERT`
- **Fix (Verified in `c41c35f`)**: Dedicated `insertIntoIdMap` preserving `IdRanges` container identity when `IdSet` arrives first (required by native `tests/schema.tests.js:245`), adding `IdRanges._hasAttrs` + `addAttrRange`/`appendAttrRanges` delegating `getIds()` to shared `sortAndMergeAttrRanges`, and interning/deduping via `mapAttrsWithCache`.

#### 1.24 `BUG-IDMAP-INTERSECT` (High): `intersectMaps` Concatenates Duplicate Un-Interned Attributes & `diffIdMap` Aliases Mutable `attrs`/`attrsH`
- **Location**: `src/utils/ids.js:768-771`, `src/utils/ids.js:1741-1746`
- **Impact**: `Y.intersectMaps(a, b)` produces duplicate attributes (`length === 2`) with `c.attrs.size === 0` (and drops `bRange.attrs` when `setA` holds an `IdRange`); `Y.diffIdMap(src, empty)` directly aliases `src.attrs` and `src.attrsH` so mutating the diff mutates `src`.
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-IDMAP-INTERSECT`
- **Fix (Verified in `c41c35f`)**: Dispatch on `!(setA instanceof IdSet)` in `_intersectSets` and intern/dedup via `mapAttrsWithCache`; rebuild fresh surviving-range `diffed.attrs`/`diffed.attrsH` in `diffIdMap` (eliminating both aliasing and stale excluded attrs).

#### 1.25 `BUG-IDMAP-ADD-DUP` (Critical — Silent Attribution Obliteration): `IdMap.prototype.add` & `readIdMap` Do Not Deduplicate Equal `ContentAttribute`s, Causing `idmapAttrsEqual` to Erase Adjacent Authors!
- **Location**: `src/utils/ids.js:1427-1436` (`IdMap.prototype.add`), `L1461` (`idmapAttrsEqual`), `L1674-1691` (`readIdMap`), `L1716-1722` (`_ensureAttrs`) — caught live by `tests/lab/idset-blockset-algebra-fuzzer.js`!
- **Impact**: `_ensureAttrs` maps `[alice1, alice2]` to `[alice, alice]` without deduplicating. Because `idmapAttrsEqual` checks `a.length === b.length && a.every(v => idmapAttrsHas(b, v))`, `idmapAttrsEqual([alice, alice], [alice, bob])` evaluates **`true`**! `AttrRanges.getIds()` then merges `[0, 5)` (`[alice, alice]`) and `[5, 10)` (`[alice, bob]`) into `[0, 10)` with `[alice, alice]`, **silently obliterating `'bob'` forever**! Also exploitable over the wire via `readIdMap` using either repeated `attrId` (`[0, 0]`, Vector A) or two distinct `attrId`s carrying equal `(name, val)` (Vector B).
- **Minimal 7-Line Reproducer**:
  ```js
  const m = Y.createIdMap()
  const a1 = Y.createContentAttribute('insert', 'alice')
  const a2 = Y.createContentAttribute('insert', 'alice')
  const b = Y.createContentAttribute('insert', 'bob')
  m.add(1, 0, 5, [a1, a2])
  m.add(1, 5, 5, [a1, b])
  // BUG on main (15b0a62): m.slice(1, 5, 5) returns [alice, alice] — 'bob' is GONE!
  ```
- **Fix (Verified in `c41c35f`, wire vectors in `1bd6be7`)**: Intern & deduplicate inside `_ensureAttrs` and `readIdMap` (interning newly decoded `ContentAttribute`s into `visitedAttributions` to collapse Vector B, plus an O(N) `Set` guard when `attrsLen > 16` to prevent O(N²) CPU DoS).

#### 1.26 `BUG-ATTR-DELETED-FORMAT-CLEAR` (High — Live `.delta` Format-Attribution Corruption): `isDeletedFormatClear` Clobbers Ambient Attributed Format Context
- **Location**: `src/ynode.js:1414-1427` (`YNode.prototype.toDelta`) — caught live by our 10× Rich-Text Fuzzer (`tests/lab/richtext-fuzzer.js --seed 20323280` & `20636650`)!
- **Impact**: Unlike `isAcceptedFormatClear` (which guards `&& changedAttributedFormats[key] == null`), `isDeletedFormatClear` unconditionally writes `changedAttributedFormats[key] = null`. When deleting an unattributed `ContentFormat(color)` marker inside an ambient attributed context (held open by another attributed key like `bold`), `live.delta` wipes `attribution.format.color` on all following retained spans while fresh `toDeltaDeep()` keeps it!
- **Reproducer**: `node ./tests/lab/bug-reproducers.js --filter BUG-ATTR-DELETED-FORMAT-CLEAR` (10-line minimal reproducer).
- **Fix (Verified in `6d10e08`)**: Guard BOTH predicates symmetrically: `if ((isDeletedFormatClear || isAcceptedFormatClear) && changedAttributedFormats[key] == null) { ... } else if (isDeletedFormatClear || isAcceptedFormatClear) {}` (fixed all 5/40 failing 10× rich-text fuzzer seeds!).

#### 1.27 `BUG-DELTA-MODIFY-FORMATS` (Critical — Live `.delta` & `'delta'` Event Corruption): `toDelta` Emits `d.modify(...)` Without Calling `d.useFormats(changedFormats)`
- **Location**: `src/ynode.js` (`YNode.prototype.toDelta` — `processContent` `retainContent` branch, generic `mode === 0` `!idrange.exists` and `retainInserts` branches; plus deleted `ContentType` retain `retainAttribution ?? null`) — caught live by our 10× soak campaign (`v14-delta-attribution-fuzzer.js --seed 20490490 --suite 1 --intensity high`, 6/24 failing high-intensity seeds!).
- **Impact**: In `lib0/delta`, `DeltaBuilder.prototype.modify` inherits `d.usedFormats` identically to `d.retain`. Because all three `d.modify(content.type.toDelta(optsAll))` call sites skip `d.useFormats(changedFormats); usingChangedFormats = true`:
  1. **Stale `currentFormats` leak**: inserting formatted text immediately before a modified nested `YNode` child (e.g. `root.insert(2, 'X', { bold: true, italic: true }); child.insert(2, '!')` in one tx) leaves `d.usedFormats` pointing to `{ bold: true, italic: true }` after the closing `ContentFormat` clones `currentFormats`, stamping bogus `{ bold: true, italic: true }` onto `<p>` in both `root.delta` and the `'delta'` event stream!
  2. **Dropped `changedFormats` diff**: formatting a modified nested `YNode` child at index 0 in the same tx (`rootB.format(0, 1, { color: '#08c' }); childB.insert(2, '?')`) drops `{ color: '#08c' }` from `rootB.delta` and `'delta'` events!
- **Minimal Reproducer** (`node ./tests/lab/bug-reproducers.js --filter BUG-DELTA-MODIFY-FORMATS`):
  ```js
  const doc = new Y.Doc({ gc: false }), root = doc.get('root'), child = new Y.Node('p')
  root.insert(0, 'ab'); root.insert(2, [child]); child.insert(0, 'hi')
  const live = root.delta
  doc.transact(() => { root.insert(2, 'X', { bold: true, italic: true }); child.insert(2, '!') })
  // BUG on main (15b0a62): live.equals(root.toDeltaDeep()) === false (live stamps bold/italic onto <p>!)
  ```
- **Fix (Verified in `503cebe`)**: Hoist `d.useFormats(changedFormats); usingChangedFormats = true` above the `ContentType && modified?.has(...)` check at all 3 sites, and pass `retainAttribution ?? clearedOwnAttribution()` on deleted `ContentType` retains (`v14-delta` 10× high went **96/96 PASS**!).

#### 1.28 `BUG-DELTA-MODIFYATTR-FRESH-NODE` (Critical — `diffDocsToDelta` & Change-Render Corruption): `nodeMapGetDelta` Emits `modifyAttr` Instead of `setAttr` for Newly Created & Populated `YNode` Attributes
- **Location**: `src/ynode.js` (`nodeMapGetDelta`, `renderAttrs`) — discovered during red-team audit of `toDelta` + `nodeMapGetDelta`.
- **Impact**: `diffDocsToDelta(v1, v2)` and `node.toDelta({ deep: true, itemsToRender })` populate `modified` via `computeModifiedFromItems(store, itemsToRender)`, which includes newly created nested `YNode`s. When a change both sets/overwrites a map attribute with a fresh `YNode` (`root.setAttr('k', newNode)`) AND populates `newNode` (`newNode.insert(0, 'HELLO')`), `nodeMapGetDelta` checks `else if (deep && c instanceof YNode && modified?.has(c))` and emits **`d.modifyAttr('k', ...)` instead of `d.setAttr('k', fullDelta, attribution)`**! Applying the resulting diff onto `v1` either fails/diverges when `'k'` was scalar (`123`) or absent, or **corrupts an older `YNode` value (`'OLD'`) into `'REPLACEDOLD'`**!
- **Minimal Reproducer** (`node ./tests/lab/bug-reproducers.js --filter BUG-DELTA-MODIFYATTR-FRESH-NODE`):
  ```js
  const v1 = new Y.Doc({ gc: false }); v1.get('root').setAttr('k', 123)
  const v2 = Y.cloneDoc(v1, { gc: false })
  v2.transact(() => { const n = new Y.Node('box'); v2.get('root').setAttr('k', n); n.insert(0, 'HELLO') })
  const diff = Y.diffDocsToDelta(v1, v2)
  // BUG on main (15b0a62): diff.attrs.root.value.attrs.k.type === 'modify' instead of 'insert' (setAttrOp)!
  ```
- **Fix (Verified in `f7268ac`)**: Compute `const isNewAttrItem = itemsToRender != null && itemsToRender.hasId(item.lastId) && !opts?.retainInserts` and guard the `d.modifyAttr` branch with `&& !isNewAttrItem` (matching the list path's fresh-`ContentType` rule while preserving the `retainInserts: true` attribution-heal `modifyAttr` path).

---

### Part B — Unreported Binary Decoder Security & DoS Vulnerabilities (7 Findings — All Fixed in `e6126fd`, `63e81b1`, `c41c35f`, `2b8a862`, `7d997e9`)

Verified via `tests/lab/malformed-binary.js --seed 1337` (7,581 adversarial checks: **64+ findings -> 0 findings**):

1. **Untrusted `new Array(numberOfBlocks)` OOM (`src/utils/BlockSet.js`)**: Tiny crafted varuint triggers immediate `RangeError` / multi-GB OOM before reading any struct. **Fix**: build `refs = []` dynamically; reject empty/duplicate clients.
2. **24-Byte V2 RLE Bomb -> 2m28s+ CPU Hang & 32MB+ Heap Amplification (`src/utils/BlockSet.js`)**: 24B V2 payload expanding to 200,000 `ContentDeleted`/`ContentType` structs causes O(N²) hang. **Fix**: enforce V2 struct ceiling `max(16384, byteLength * 256)` (verified: 4,000 empty `Y.Node`s in 43B V2 still round-trip cleanly; 200k bombs rejected in `<0.01ms`).
3. **`decoding.readAny` Depth-5000 Stack Overflow & `lib0` Case-125 Silent EOF / `__proto__` (`src/utils/UpdateDecoder.js`, `src/utils/ids.js`)**: Nested `any` poison pills crash V8 stack; truncated containers return silent `0`/partial objects or `__proto__`. **Fix**: exported `readSafeAny(decoder, maxDepth = 128)` across `UpdateDecoderV1/V2` and `readIdMap`.
4. **Non-Atomic `readUpdateV2` Trailing DeleteSet Corruption (`src/utils/encoding.js`)**: Structs were integrated into `doc.store` before decoding the trailing `IdSet`, leaving partial state on truncated DeleteSet. **Fix**: decode both `readBlockSet` and `readIdSet` before opening `ydoc.transact`.
5. **`BUG-LAMPORT-CAUSALITY` — Same-Client Future-Origin Silent Map Corruption (`src/utils/encoding.js`, caught by bitflip `validV2_flip1_pos20_bit4`)**: A bitflipped/crafted `Item(C, clock)` referencing `origin`/`rightOrigin`/`parent` `(C, clock2)` with `clock2 >= clock` violates Lamport causality and can inherit `parentSub` onto a `len > 1` item that splits while alive. **Fix (Verified in `63e81b1`)**: atomic pre-transaction Lamport causality validation in `readUpdateV2` (`dep.client === client && dep.clock >= item.id.clock` -> throw) + defensive guard in `integrateStructs`.
6. **Hardening Gaps in `readContentDoc` / `readID` / `readRelativePosition` / `writeStructs` / `findIndexSS`**: Non-plain `Uint8Array` opts in `readContentDoc`, clocks `> Number.MAX_SAFE_INTEGER` in `readID`, unknown tags in `readRelativePosition`, `writeStructs` skip count, and NaN/OOB `findIndexSS` pivot.
7. **Severe User-Facing O(N²) Performance Cliffs (FIXED in `2b8a862` & `7d997e9`, 13/13 bit-identical SHA-256)**: `YNode.applyDelta` random formatted & plain edits (`ContentFormat.integrate` permanently set `_searchMarker = null` and `applyDelta` ignored `_searchMarker`: 112.8-page 26k build **`19.93s -> 0.46s` (`43.2×`)**, 1k live random formatted edits **`1,580ms -> 62.4ms` (`25.3×`)**, `text_random_edit_20k` **`21.0s -> 0.36s` (`58.8×`)**) and `ContentAny`/`ContentJSON.mergeWith` `concat` (5k live annotation pushes **`155.5ms -> 42.6ms` (`3.65×`)**, 20k pushes **`183.7ms`** true `O(N)` via Copy-on-Write `_shared`).

---

## Section 2 — Known Upstream Issues / Unmerged PRs Still Unfixed on Latest `main` (`15b0a62`)

*(Already reported on `github.com/yjs/yjs`, verified STILL reproducible on live `origin/main` `15b0a62` — link our minimal reproducers and hardened fixes to these existing threads!)*

| Lab ID | Upstream Issue / PR | Confirmed Status on Latest `main` (`15b0a62`) | Lab Fix Status |
|---|---|---|---|
| `BUG-DELTA-LEN1` | [Issue #819](https://github.com/yjs/yjs/issues/819) / [PR #820](https://github.com/yjs/yjs/pull/820) | **Still unmerged/broken on `15b0a62`**: `src/ynode.js:1263,1271,1504,1547` hardcode `retain(1)`/`delete(1)` for `ContentAny`/`ContentJSON`, reversing sequential `arr.push` in `arr.delta` (`[0,3,2,1]`). | **Fixed in `11efac0`** (4-line fix; `wire-compat-oracle.js` 4/4 PASS). |
| `BUG-PENDING-STUCK` | [Issue #824](https://github.com/yjs/yjs/issues/824) / [PR #827](https://github.com/yjs/yjs/pull/827) | **Still unmerged/broken on `15b0a62`**: `addStackToRestSS` HOL-blocks independent ready later structs of the same client — breaking both partial-sync commutativity & duplicate-replay idempotency (`undo-gc-fuzzer.js` seeds `20260202`, `20364931`). | **Fixed in `63e81b1`** (full 7-trap DFS + Skip + GC-unblock + Lamport causality; `undo-gc-fuzzer.js` 4/4 PASS). |
| `BUG-2` / `BUG-5` | [Issue #809](https://github.com/yjs/yjs/issues/809) | **Still unfixed on `15b0a62`**: `UndoManager` + `gc: true` clobbers ancestor `keep` on `clear(false, true)` (`BUG-2`) and crashes in `redoItem` on deleted/GC'd `ContentDeleted` parent (`BUG-5`). | **Fixed in `c10d58a`** (`docUndoManagers` `WeakMap` re-keep, iterative `hasKeptDescendant`, `getRedoneItem` guards). |
| `BUG-6` | [Issue #833](https://github.com/yjs/yjs/issues/833) | **Still unfixed on `15b0a62`**: `UndoManager.clear()` / `destroy()` / `redoItem()` leak `keep = true` permanently. | **Fixed in `c10d58a`** (`BUG-6(A)` & `BUG-6(B)` PASS). |
| `TX-1` / `TX-2` | [Issue #799](https://github.com/yjs/yjs/issues/799) & [Issue #506](https://github.com/yjs/yjs/issues/506) | **Still unfixed on `15b0a62`**: Throwing once in `beforeTransaction` (`TX-1`) or `update`/`subdocs`/`gcFilter` (`TX-2`) permanently bricks `Doc`; recursive `cleanupTransactions` risks stack overflow (`#506`). | **Fixed in `8f25b66`** (`try/finally` recovery + iterative `cleanupTransactions`; `TX-1` & `TX-2` PASS). |
| `BUG-RT-2` | [Issue #830](https://github.com/yjs/yjs/issues/830) *(WARNING: directly coupled to [#828](https://github.com/yjs/yjs/issues/828)!)* | **Still unfixed on `15b0a62` — DO NOT fix naively!** See dedicated formal proof & architectural analysis in **[Section 4 below](#section-4--deep-dive-why-bug-rt-2-830-cannot-be-fixed-naively-formal-2-peer-commutativity-proof-vs-828)**. | **Intentionally NOT altered** (protected by `BUG-828-SAFETY` PASS). |
| `BUG-3` | [Issue #504](https://github.com/yjs/yjs/issues/504) | **Still unfixed on `15b0a62`**: `ytext.delete(0, 1)` on empty `Y.Node` throws null-dereference `TypeError` in `deleteText`. | **Fixed in `c10d58a`** (`BUG-3` PASS). |
| `BlockSet` empty/zero-len | [Issue #815](https://github.com/yjs/yjs/issues/815) / [PR #816](https://github.com/yjs/yjs/pull/816) | **Still unmerged on `15b0a62`**: degenerate zero-len / empty-client updates throw in `BlockSet`/`mergeUpdates`. | **Fixed in `e6126fd`**. |

---

## Section 3 — Already Fixed on Latest `main` (`15b0a62`) — DO NOT Re-Report

*(Verified present in `git log -n 40 FETCH_HEAD` — do NOT duplicate upstream!)*

1. **`ee37f0a` (Post-`14.0.0-rc.30`)** — *`BlockSet.exclude: re-read the last struct after splitting / fix dropped content`*: Already fixed [Issue #825](https://github.com/yjs/yjs/issues/825) / [PR #826](https://github.com/yjs/yjs/pull/826) on `main`. *(Only `#824`/`#827` `BUG-PENDING-STUCK` remains open in Section 2.)*
2. **`60a3ac4` (In `14.0.0-rc.30`)** — *`toDelta: render a map key's value at the snapshot when its newest item is hidden - fixes #838`*: Already fixed `nodeMapGetDelta` on `main`. *(Only its missed siblings `mapItemGet` & `applyDelta` `modifyAttr` remain unreported in Section 1.13 `P-1`.)*
3. **`817f80b` (In `14.0.0-rc.29`)** — *`diffDocsToDelta: leave churn out of the change; allow any renderer or null`*: Already fixed diff churn & `{ renderer: null }` support. *(Only the leaked internal `DiffRenderer` remains unreported in Section 1.2 `R-1`.)*
4. **`97fceed` (In `14.0.0-rc.26`)** — *`collect changes when accepting / rejecting ranges`*: Base feature landed. *(Only the split-item `length !== content.getLength()` invariant bug remains unreported in Section 1.7 `R-3`.)*

---

## Section 4 — Deep-Dive: Why `BUG-RT-2` (`#830`) Cannot Be Fixed Naively (Formal 2-Peer Commutativity Proof vs `#828`)

> **TL;DR for Upstream Maintainers:** Fixing [Issue #830](https://github.com/yjs/yjs/issues/830) with the "obvious" 1-line change (`start = end.right` at `src/utils/Transaction.js:197`) **breaks CRDT 2-peer commutativity** by amplifying [Issue #828](https://github.com/yjs/yjs/issues/828) (silent non-commutative formatting loss on concurrent edits) AND breaks native test `testRepeatGenerateQuillChanges2Repeat`. Correctness takes precedence over redundant tombstone cleanup; safe remediation requires causal stability rather than local gap heuristics.

### 4.1 Problem Symptom & Root Cause
- In [`cleanupYTextFormatting`](https://github.com/yjs/yjs/blob/15b0a62/src/utils/Transaction.js#L180-L205) (`src/utils/Transaction.js:180-205`):
  - After scanning up to each alive countable `Item` `end`, `L197` sets **`start = end`** (pointing *at* the alive countable item) rather than `start = end.right`.
  - When [`cleanupFormattingGap`](https://github.com/yjs/yjs/blob/15b0a62/src/utils/transaction-helpers.js#L390-L439) (`src/utils/transaction-helpers.js:400` on `15b0a62`) advances `end` while `end && (!end.countable || end.deleted)`, the loop terminates immediately because `start` is itself an alive countable item (`end === start`), so `while (start !== end)` (`L409` on `15b0a62`) executes **0 iterations**.
  - Additionally, trailing `ContentFormat` markers after the last countable item never reach `L195` before `while (end)` exits.
  - **Observable symptom:** `cleanupYTextFormatting` only cleans the *leading* gap `[type._start, firstCountableItem)` and leaves redundant interior and trailing `ContentFormat` items alive.

### 4.2 Minimal Reproducer of the Surface Symptom (`BUG-RT-2`)
```js
import * as Y from '@y/y'

const doc = new Y.Doc({ gc: false })
const text = doc.get('text')
text.insert(0, 'abc')
// Apply identical overlapping bold formatting on interior char 'b' via two peers
const doc2 = Y.cloneDoc(doc, { gc: false })
doc.get('text').format(1, 1, { bold: true })
doc2.get('text').format(1, 1, { bold: true })
Y.applyUpdate(doc, Y.encodeStateAsUpdate(doc2))
// Calling cleanupYTextFormatting(doc.get('text')) returns 0 and leaves both
// ContentFormat(bold: true) items alive in the interior gap between 'a' and 'b'.
```
Reproducible via `node ./tests/lab/bug-reproducers.js --filter BUG-RT-2` (intentionally kept as a diagnostic marker while `BUG-828-SAFETY` enforces commutativity).

### 4.3 Formal 2-Peer Commutativity Counterexample (Why Naive `start = end.right` Breaks CRDT Safety)
Suppose a maintainer "fixes" `#830` by changing `src/utils/Transaction.js:197` from `start = end` to `start = end.right` (so `cleanupYTextAfterTransaction` -> `cleanupYTextFormatting` eagerly deletes overwritten `ContentFormat` markers in interior gaps).

- **Initial synced state** (Peer A `clientID = 1`, Peer B `clientID = 2`): `'ab'` (items `'a'`, `'b'`).
- **Concurrent offline edits:**
  - **Peer A:**
    - `Tx A1`: `text.format(1, 1, { bold: true })` -> inserts `CF_A1(bold: true)` (`origin = 'a'`, `rightOrigin = 'b'`) and `CF_A1_end(bold: null)`.
    - `Tx A2`: `text.insert(1, 'Z', { bold: true })` -> inserts `'Z'` **anchored strictly to `CF_A1`** (`origin = CF_A1`, `rightOrigin = 'b'`).
  - **Peer B:**
    - `Tx B1`: `text.format(1, 1, { bold: true })` -> inserts `CF_B1(bold: true)` (`origin = 'a'`, `rightOrigin = 'b'`) and `CF_B1_end(bold: null)`.
- **Deterministic YATA total order (`clientID 1 < 2`):**
  ```
  'a'  <  CF_A1(bold: true)  <  'Z'  <  CF_B1(bold: true)  <  'b'  <  CF_A1_end(bold: null)  <  CF_B1_end(bold: null)
  ```
  Crucially, **`CF_A1` sits to the LEFT of `'Z'`**, while **`CF_B1` sits to the RIGHT of `'Z'`**.
- **Delivery Order 1 (`A1 -> B` first, then `A2 -> B`, then full sync) WITH naive `start = end.right`:**
  1. Upon receiving `Tx A1` (while `Tx A2` is still in flight), Peer B's list is: `'a' — CF_A1(bold: true) — CF_B1(bold: true) — 'b'`.
  2. Automatic post-transaction `cleanupYTextFormatting` scans the interior gap `('a', 'b')`, sees `endFormats.get('bold') === CF_B1 !== CF_A1`, and **deletes `CF_A1`**!
  3. `Tx A2` (`'Z'`, `origin = CF_A1`) arrives at Peer B and integrates between deleted `CF_A1` and alive `CF_B1`:
     `'a' — [DELETED CF_A1] — 'Z' — CF_B1(bold: true) — 'b'`.
  4. Peer B's cleanup tombstone propagates back to Peer A. **Both peers converge to `'a' + 'Z' (PLAIN / UNBOLDED!) + 'b' (bold)`.**
- **Delivery Order 2 (`B1 -> A` first, then full sync):**
  1. When `Tx B1` arrives at Peer A, `'Z'` is already present between `CF_A1` and `CF_B1`:
     `'a' — CF_A1(bold: true) — 'Z' — CF_B1(bold: true) — 'b'`.
  2. `CF_A1` is the sole format marker in `('a', 'Z')` and survives; `CF_B1` in `('Z', 'b')` matches active `startFormats.get('bold') === true` and is deleted instead.
  3. **Both peers converge to `'a' + 'Zb' (bold)`.**
- **Conclusion:** Delivery Order 1 yields `'a' + 'Z'(plain) + 'b'(bold)` whereas Delivery Order 2 yields `'a' + 'Zb'(bold)` — **non-commutative formatting data loss**! Pinned as a permanent positive regression test **`BUG-828-SAFETY`** in `tests/lab/bug-reproducers.js` (`L1455-L1532`).

### 4.4 Native Regression Suite Confirmation
- In `tests/y-text.tests.js:2337-2343` (`testRepeatGenerateQuillChanges2Repeat`), Yjs explicitly asserts `Y.cleanupYTextFormatting(users[0].get('text')) === 0` after 1,000 random Quill edits.
- Because `cleanupContextlessFormattingGap` (`src/utils/transaction-helpers.js:340-360`) intentionally retains the rightmost `ContentFormat` per key in an interior gap (even when it equals `startFormats`, e.g., `CF(bold: null)` when `bold` is already `null`), enabling interior gap cleanup in `cleanupYTextFormatting` immediately causes `cleanupYTextFormatting(...) > 0` and fails `testRepeatGenerateQuillChanges2Repeat`.

### 4.5 Safe Alternative Directions for Upstream
Because a peer receiving `Tx A1` cannot distinguish *"no peer will ever anchor a concurrent insert at `CF_A1`"* from *"an offline peer already anchored `'Z'` at `CF_A1` and `Tx A2` is still in flight"*, **no purely local post-transaction deletion of overwritten interior `ContentFormat` markers can be CRDT-safe**. Viable upstream directions:
1. **Causal-Stability Horizon / Epoch Compaction:** Only compact redundant `ContentFormat` items whose `ID`s lie strictly below a globally acknowledged stable state vector (guaranteeing no active peer can emit a new item with `origin = CF`).
2. **Explicit Quiescent / Server-Side Compaction (`compactFormatting(doc)`):** Offer an opt-in compaction pass invoked only during coordinated checkpoints / snapshot rewrites, never automatically inside `cleanupYTextAfterTransaction`.
3. **Format-Anchor Redesign (v15+):** Anchor text insertions to countable characters rather than `ContentFormat` items, or adopt CRDT-native range marks (Peritext-style intervals) so format markers never act as YATA `origin` anchors for user text.

---

## Section 5 — Verified User-Facing O(N²) Performance Cliffs & 100-Page Benchmarks (`Perf PR #1` & `Perf PR #2`)

> **Wire Compatibility Guarantee**: Both optimizations below produce **100% byte-for-byte identical V1 & V2 binary output** — verified across all **13 / 13 locked SHA-256 fingerprints** (`10` in `tests/lab/wire-compat-oracle.js` + `3` in `benchmarks/lab/longdoc-bench.js`), zero new dependencies, and `312/312` 10× fuzz soak runs.

### 5.1 O(N²) Cliff #1: Formatted & Plain `YNode.applyDelta` Linear Full-Document Scans (`2b8a862`)
- **Location**: `src/structs/Item.js` (`ContentFormat.prototype.integrate`, `Item.prototype.integrate`, `Item.prototype.delete`), `src/ynode.js` (`ArraySearchMarker`, `findMarker`, `updateMarkerChanges`, `applyDelta`, `insertContent`, `deleteText`, `formatText`), `src/utils/renderer-helpers.js` (`rendererContentLength`)
- **Root Cause**:
  1. `ContentFormat.prototype.integrate` permanently set `parent._searchMarker = null` the moment *any* single formatting attribute (bold/italic/link) existed in a `Y.Text` / `Y.Node`.
  2. Even on unformatted text, `YNode.prototype.applyDelta` always initialized `currPos = new ItemTextListPosition(null, this._start, 0, ...)` and scanned from item 0 on every `insert` / `delete` / `format`!
  3. On a realistic 112.8-page rich-text document (~259k chars, 26k formatted edits by 14 editors), **every single keystroke or format edit scanned O(N) structs from the start of the document** (`1.58 ms/edit`, `19.93 s` total build!).
- **Fix (Verified in `2b8a862`)**:
  - Keep `_searchMarker` alive on formatted `YNode`s by storing an optional `formats: Map<string, any> | null` snapshot on `ArraySearchMarker` (enforcing strictly forward walks `m.index <= index` in formatted mode so non-invertible `ContentFormat`s are never crossed backwards).
  - Seek the leading pure `retain` op in `applyDelta` via `findMarker(this, op.retain - 1)` when `renderer === null`, maintain markers in-place during local `insertContent` / `deleteText` / `formatText` via `this._updatingMarkers`, and clear markers safely on remote/arbitrary `integrate`/`delete`.
  - Fast-path `rendererContentLength(null, item)` inline (`item.deleted ? 0 : (item.countable ? item.length : 0)`).
  - Pinned exact `ArraySearchMarker.formats` + 1-to-1 `Item.marker` (`BIT4`) bijection invariant in `tests/lab/invariants.js` (`748f456`).

### 5.2 O(N²) Cliff #2: `ContentAny.mergeWith` & `ContentJSON.mergeWith` Quadratic `Array.concat` (`7d997e9`)
- **Location**: `src/structs/Item.js` (`ContentAny`, `ContentJSON` — `constructor`, `getContent`, `splice`, `mergeWith`)
- **Root Cause**: `this.arr = this.arr.concat(right.arr)` re-allocated and copied the entire growing array on every sequential `push()` / `insert()` merge (`1 + 2 + ... + N = O(N²)` allocations — ~1.6 GB garbage churn for 20k sequential pushes!).
- **Fix (Verified in `7d997e9`)**:
  - Add a Copy-on-Write `_shared` flag (initialized `true` so caller-supplied arrays passed to `new ContentAny(arr)` are never mutated, and set `true` whenever `getContent()` exposes `this.arr` externally).
  - On first `mergeWith` while `_shared === true`, clone `this.arr = this.arr.slice()` once (`_shared = false`); all subsequent merges append in-place via an explicit indexed loop (`for (let i = 0; i < rarr.length; i++) arr.push(rarr[i])` — avoiding `Function.prototype.apply` / spread argument stack overflow on `>125k` elements!).
  - Pinned anti-aliasing & `130k`-element stack safety tests in `tests/lab/wire-compat-oracle.js` (`748f456`).

### 5.3 Realistic 112.8-Page Collaborative Benchmark (`benchmarks/lab/longdoc-bench.js --scale realistic`)
Workload: `259,372` chars (`112.8` pages), `14+1` concurrent editors, `26,000` formatted rich-text ops + `2,800` comments, `68,833` total structs (`Node v24.19.0`, `--expose-gc`).

| Metric | Baseline (`c41c35f` / `main`) | Post-Perf #1 + #2 (`7d997e9`) | Improvement |
|---|---:|---:|---|
| **Build 26k Formatted Ops (14 editors)** | `19,933.94 ms` | **`461.35 ms`** | **`43.2× FASTER`** |
| **Live 1,000 Random Formatted Edits** | `1,580.0 ms` (`633 ops/s`, `+59.32 MB`) | **`62.38 ms`** (`16,030 ops/s`, `+25.49 MB`) | **`25.3× FASTER`, `-57%` heap** |
| **Live 5,000 Annotation Pushes** | `155.53 ms` (`32,148 ops/s`) | **`42.62 ms`** (`117,317 ops/s`) | **`3.65× FASTER`** |
| **Microbench `text_random_edit_20k`** | `21,000 ms` | **`357.3 ms`** | **`58.8× FASTER`** |
| **Microbench `array_seq_push_20k`** | O(N²) ~1.6 GB concat churn | **`183.7 ms`** (`structs = 1`, O(N)) | **True O(N) scaling** |
| **Binary Wire Size (V1 / V2)** | `1,410.2 KB` / `1,119.1 KB` | **`1,410.2 KB` / `1,119.1 KB`** | **0 bytes diff (`13/13` SHA-256)** |
| **Full-Doc Encode (V1 / V2)** | `20.61 ms` / `24.65 ms` | **`18.40 ms` / `22.18 ms`** | **`-10.7%` / `-10.0%`** |
| **Cold Binary Load (V1 / V2)** | `154.91 ms` / `154.88 ms` | **`146.75 ms` / `159.65 ms`** | **~Flat (next target: heap & cold load)** |
| **95% Joiner Catch-Up Sync (V1 / V2)** | `32.63 ms` / `30.41 ms` | **`30.14 ms` / `32.61 ms`** | **~Flat** |

---

## Reproduction Commands

```bash
# Run all 41 audited core bug reproducers (40/40 fixable PASS; BUG-RT-2 is diagnostic-only per Section 4)
node ./tests/lab/bug-reproducers.js --report

# Run 7,581 malformed-binary security checks (3 seeds = 22,743 checks, 0 findings)
node ./tests/lab/malformed-binary.js --seed 1337

# Verify 100% byte-for-byte V1/V2 wire-compatibility oracle (10 SHA-256 digests + CoW anti-aliasing)
node ./tests/lab/wire-compat-oracle.js

# Run multi-client out-of-order convergence, UndoManager+GC, v14 delta/attribution, rich-text, subdoc & algebra fuzzers
node ./tests/lab/convergence-fuzzer.js
node ./tests/lab/undo-gc-fuzzer.js
node ./tests/lab/richtext-fuzzer.js --runs 40 --clients 18 --ops 300
node ./tests/lab/v14-delta-attribution-fuzzer.js
node ./tests/lab/subdoc-nested-fuzzer.js
node ./tests/lab/idset-blockset-algebra-fuzzer.js

# Run full serialized 10x soak campaign (312/312 PASS + 22,743 binary checks, 0 findings) & 112.8-page long-doc benchmark
node ./tests/lab/fuzz-campaign.js --scale 10x
node --expose-gc ./benchmarks/lab/longdoc-bench.js --scale realistic
```
