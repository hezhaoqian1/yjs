import * as s from 'lib0/schema'
import * as error from 'lib0/error'
import * as object from 'lib0/object'
import { ObservableV2 } from 'lib0/observable'

import { createIdSet } from './ids.js'

export const attributionJsonSchema = s.$object({
  insert: s.$array(s.$string).optional,
  insertAt: s.$number.optional,
  delete: s.$array(s.$string).optional,
  deleteAt: s.$number.optional,
  format: s.$record(s.$string, s.$array(s.$string)).optional,
  formatAt: s.$number.optional
})

/**
 * @todo rename this to `insertBy`, `insertAt`, ..
 *
 * @typedef {s.Unwrap<typeof attributionJsonSchema>} Attribution
 */

/**
 * @template T
 */
export class AttributedContent {
  /**
   * @param {AbstractContent} content
   * @param {number} clock
   * @param {boolean} deleted
   * @param {Array<ContentAttribute<T>> | null} attrs
   * @param {0|1|2|3} renderBehavior
   */
  constructor (content, clock, deleted, attrs, renderBehavior) {
    this.content = content
    this.clock = clock
    this.deleted = deleted
    this.attrs = attrs
    this.render = renderBehavior === 0 ? false : (renderBehavior === 1 ? (!deleted || attrs != null) : true)
    /**
     * Fresh content that was deleted in the same transaction (mode `3`): even in a
     * `retainDeletes` render it must produce an *insert* — the consuming state (e.g. the
     * maintained `delta` cache) has never seen this content, so there is nothing to retain.
     */
    this.fresh = renderBehavior === 3
  }
}

/**
 * Abstract base class for renderers. A renderer renders Content (with Attributions) to a delta.
 *
 * Should fire an event when the attributions changed _after_ the original change happens. This
 * Event will be used to update the attribution on the current content.
 *
 * Only items claimed via {@link AbstractRenderer#hasItem} reach the renderer — everything else is
 * rendered by the generic fast path (as-is, without attributions, deleted content invisible) or,
 * when `hasItem` returns `2`, ignored.
 *
 * A write (a piece of content) has one of three outcomes in the rendered state:
 * - it **renders**: alive, or deleted under an attribution;
 * - it is a **tombstone**: deleted and unattributed — it was visible while it was alive, so a change
 *   render that deletes it emits a `delete` (lists) or `deleteAttr` (a map key whose newest write it
 *   is), and a map key whose newest write is a tombstone is absent;
 * - it is **ignored**: not part of the rendered state at all, alive or deleted (e.g. content written
 *   after a captured past state). It emits nothing in any render, a map key steps over it to the
 *   value it overwrote, and a delete through the renderer steps over it too (it addresses the
 *   rendered state), so it stays untouched. A whole item is ignored via `hasItem() === 2`; the
 *   ignored parts of a claimed item yield no piece from `readContent`.
 *
 * Rendering garbage-collected content is unspecified — renderers that restore deleted content (e.g.
 * a past-state view) require `gc: false`.
 *
 * @extends {ObservableV2<{change:(idset:IdSet,origin:any,local:boolean)=>void}>}
 */
export class AbstractRenderer extends ObservableV2 {
  constructor () {
    super()
    /**
     * Ids of the content this renderer attributes. May over-approximate —
     * {@link AbstractRenderer#readContent} remains authoritative for what is actually rendered.
     * The default {@link AbstractRenderer#hasItem} claims exactly this set and leaves everything
     * else to the generic fast path; a renderer that also restores or ignores content outside it
     * (e.g. an `AttributionsRenderer` with `renderedContent`) overrides `hasItem`.
     *
     * @type {IdSet}
     */
    this.attributed = createIdSet()
    /**
     * Whether retaining a deleted item under this renderer must clear prior `insert` / `insertAt`
     * attribution keys from a cached delta. `AttributionsRenderer` transitions deleted items from
     * `insert` to `delete` attribution, whereas `DiffRenderer` preserves `insert` on deleted items.
     *
     * @type {boolean}
     */
    this._clearsInsertOnDelete = false
    /**
     * Whether this renderer can rehydrate GC'd `ContentDeleted` tombstones from a baseline store
     * (e.g. `DiffRenderer` backed by `_prevDocStore`) to recover exact pre-GC format and
     * countability boundaries during change renders even after `attributed` no longer claims them.
     *
     * @type {boolean}
     */
    this._rehydratesDeleted = false
    /**
     * Whether every item outside `this.attributed` is guaranteed to return `hasItem(item) === 0`
     * with no custom `renderedContent` filter (true on un-subclassed `DiffRenderer` and on
     * `AttributionsRenderer` when `renderedContent === null`), enabling O(1) attributed-range
     * fast-reject and `ArraySearchMarker` start + early-exit in `renderFormattedChildren`.
     *
     * @type {boolean}
     */
    this._plainUnattributed = false
    /**
     * When `_plainUnattributed === true`, a live `IdSet` or `IdMap` over-approximating deleted
     * items that may render with `contentLength(item) > 0` (`DiffRenderer#deletes` or
     * `AttributionsRenderer#attributed`), enabling O(1) `rendererContentLength` and
     * marker-accelerated `applyDelta` seeks.
     *
     * @type {{ clients: Map<number, { getIds: () => Array<{ clock: number, len: number }> }> } | null}
     */
    this._renderedDeletes = null
    /**
     * Whether this renderer is an un-subclassed {@link AttributionsRenderer} (whose `hasItem` and
     * `readContent` are completely determined by `this.renderAs` and `this.renderedContent`),
     * enabling zero-wrapper single-range attribution lookups and coalesced full-state rendering.
     *
     * @type {boolean}
     */
    this._isPlainAttributions = false
    /**
     * Whether this renderer is an un-subclassed {@link DiffRenderer} (whose `hasItem` and
     * `readContent` are completely determined by `this.inserts`, `this.deletes`, and
     * `this._prevDocStore`), enabling zero-wrapper single-range attribution lookups and coalesced
     * full-state rendering.
     *
     * @type {boolean}
     */
    this._isPlainDiff = false
  }

  /**
   * How `item` renders:
   * - `0` — generic fast path: as-is, without attributions, deleted content is a tombstone;
   * - `1` — through this renderer ({@link AbstractRenderer#readContent},
   *   {@link AbstractRenderer#contentLength}); any part of the item may render non-normally;
   * - `2` — ignored: the whole item is not part of the rendered state, whether alive or deleted. It
   *   contributes no ops in any render (full or change), has length `0`, never reaches the format
   *   state machine, a map key steps over it to the value it overwrote, and a delete through this
   *   renderer leaves it untouched.
   *
   * `false` and `true` are accepted as `0` and `1`.
   *
   * @param {Item} item
   * @return {0|1|2|boolean}
   */
  hasItem (item) {
    return this.attributed.intersects(item._client, item._clock, item.length) ? 1 : 0
  }

  /**
   * @param {Array<AttributedContent<any>>} _contents - where to write the result
   * @param {number} _client
   * @param {number} _clock
   * @param {boolean} _deleted
   * @param {AbstractContent} _content
   * @param {0|1|2|3} _shouldRender - 0: if undeleted or attributed, render as a retain operation. 1: render only if undeleted or attributed. 2: render as insert operation (if unattributed and deleted, render as delete). 3: fresh content deleted in the same transaction, marked {@link AttributedContent#fresh} — render as insert where attributed (it must insert even in a `retainDeletes` render: the consuming state has never seen it), as *nothing* where unattributed (invisible; a delete op would misapply).
   */
  readContent (_contents, _client, _clock, _deleted, _content, _shouldRender) {
    error.methodUnimplemented()
  }

  /**
   * Calculate the length of the attributed content. This is used by iterators that walk through the
   * content.
   *
   * If the content is not countable, it should return 0.
   *
   * @param {Item} _item
   * @return {number}
   */
  contentLength (_item) {
    error.methodUnimplemented()
  }
}

export const $renderer = AbstractRenderer.prototype.$type = s.$type('y:renderer', AbstractRenderer)

/**
 * Whether `renderer` has un-overridden plain unattributed behavior (`_plainUnattributed === true`
 * and no own overrides on `hasItem`, `readContent`, or `contentLength`).
 *
 * @param {AbstractRenderer} renderer
 * @return {boolean}
 */
export const isPlainUnattributedRenderer = renderer =>
  renderer._plainUnattributed === true &&
  !object.hasProperty(renderer, 'hasItem') &&
  !object.hasProperty(renderer, 'readContent') &&
  !object.hasProperty(renderer, 'contentLength')

/**
 * Whether `renderer` has un-overridden plain `AttributionsRenderer` behavior.
 *
 * @param {AbstractRenderer} renderer
 * @return {boolean}
 */
export const isPlainAttributionsRenderer = renderer =>
  renderer._isPlainAttributions === true &&
  !object.hasProperty(renderer, 'hasItem') &&
  !object.hasProperty(renderer, 'readContent') &&
  !object.hasProperty(renderer, 'contentLength')

/**
 * Whether `renderer` has un-overridden plain `DiffRenderer` behavior.
 *
 * @param {AbstractRenderer} renderer
 * @return {boolean}
 */
export const isPlainDiffRenderer = renderer =>
  renderer._isPlainDiff === true &&
  !object.hasProperty(renderer, 'hasItem') &&
  !object.hasProperty(renderer, 'readContent') &&
  !object.hasProperty(renderer, 'contentLength')

/**
 * Rendered length of `item` under `renderer`: the generic rule — alive countable content renders
 * at full length, everything else at length `0` — unless the renderer claims the item (or ignores
 * it: length `0`).
 *
 * @param {AbstractRenderer?} renderer
 * @param {Item} item
 * @return {number}
 */
export const rendererContentLength = (renderer, item) => {
  if (renderer === null) {
    return (item.deleted || !item.countable) ? 0 : item.length
  }
  if (isPlainUnattributedRenderer(renderer)) {
    if (!item.deleted) {
      return item.countable ? item.length : 0
    }
    const delSet = renderer._renderedDeletes
    if (delSet !== null && (delSet.clients.size === 0 || !delSet.clients.has(item._client))) {
      return 0
    }
    return renderer.contentLength(item)
  }
  const mode = rendererMode(renderer, item)
  return mode === 2
    ? 0
    : (mode === 1
        ? renderer.contentLength(item)
        : ((item.deleted || !item.countable) ? 0 : item.length))
}

/**
 * {@link AbstractRenderer#hasItem} normalized to `0|1|2` (`false`/`true` → `0`/`1`); `0` without a
 * renderer.
 *
 * @param {AbstractRenderer?} renderer
 * @param {Item} item
 * @return {0|1|2}
 */
export const rendererMode = (renderer, item) => renderer === null ? 0 : /** @type {0|1|2} */ (+renderer.hasItem(item))
