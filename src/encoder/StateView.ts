import { ChangeTree, Ref, viewTreeOf } from "./ChangeTree.js";
import { isEdgeLive } from "./changeTree/parentChain.js";
import { fieldPassesViews, itemsShareVisibility } from "./changeTree/inheritedFlags.js";
import { $childType, $fieldIndexesByViewTag, $getByIndex, $viewFieldIndexes } from "../types/symbols.js";
import { DEFAULT_VIEW_TAG } from "../annotations.js";
import { KIND_INDEXED, KIND_MAP, OPERATION } from "../encoding/spec.js";
import type { KeyedRecorder } from "./KeyedRecorder.js";
import { Metadata, resolveFieldType } from "../Metadata.js";
import { spliceOne } from "../types/utils.js";
import { fieldOf } from "./EncodeDescriptor.js";
import { ensureStreamState, streamDequeueForView, streamEnqueueForView, type StreamableState } from "./streaming.js";
import type { StreamSchema } from "../types/custom/StreamSchema.js";
import type { MapSchema } from "../types/custom/MapSchema.js";
import type { SetSchema } from "../types/custom/SetSchema.js";
import type { CollectionSchema } from "../types/custom/CollectionSchema.js";
import type { Schema } from "../Schema.js";
import type { Root, Streamable } from "./Root.js";

/**
 * RefIds of the trees a view set a bit on, so disposing it costs the view's
 * size instead of the state's. Ids may repeat or be stale (the tree left):
 * clearing a bit that is not set is harmless.
 */
interface TouchedTrees {
    ids: number[];
    /** `ids.length` that triggers the next compaction. */
    limit: number;
    /** The view outgrew `TOUCHED_MAX`: nothing is recorded, disposing scans every tree. */
    all: boolean;
}

const TOUCHED_MIN_LIMIT = 256;
/** A view holding more trees than this is a large share of most states: scanning them all costs less than 8 bytes per tree per view. */
const TOUCHED_MAX = 4096;

function clearViewBitsOn(tree: ChangeTree, slot: number, clearMask: number): void {
    const v = tree.visibleViews;
    if (v !== undefined && slot < v.length) v[slot] &= clearMask;
    const aux = tree.aux;
    if (aux !== undefined) {
        const s = aux.subscribedViews;
        if (s !== undefined && slot < s.length) s[slot] &= clearMask;
        clearBitmapsOf(aux.openViews, slot, clearMask);
    }
    clearBitmapsOf(tree.tagViews, slot, clearMask);
}

function clearBitmapsOf(bitmaps: (number[] | undefined)[] | undefined, slot: number, clearMask: number): void {
    if (bitmaps === undefined) return;
    for (let j = 0; j < bitmaps.length; j++) {
        const bitmap = bitmaps[j];
        if (bitmap !== undefined && slot < bitmap.length) bitmap[slot] &= clearMask;
    }
}

function holdsBitIn(bitmaps: (number[] | undefined)[] | undefined, slot: number, bit: number): boolean {
    if (bitmaps === undefined) return false;
    for (let j = 0; j < bitmaps.length; j++) {
        const bitmap = bitmaps[j];
        if (bitmap !== undefined && slot < bitmap.length && (bitmap[slot] & bit) !== 0) return true;
    }
    return false;
}

/**
 * Clear the bit for `(slot, bit)` on every tree the view touched. Called
 * from `dispose()` and from the FinalizationRegistry callback so a view's
 * leftover visibility bits don't leak to whoever next acquires its ID.
 */
function _clearViewBits(root: Root, slot: number, bit: number, touched: TouchedTrees): void {
    const clearMask = ~bit;
    const trees = root.changeTrees;
    if (touched.all) {
        // forEach, not the `values()` generator: this visits every tree in the state
        trees.forEach((tree) => clearViewBitsOn(tree, slot, clearMask));
    } else {
        const ids = touched.ids;
        for (let i = 0; i < ids.length; i++) {
            const tree = trees.get(ids[i]);
            if (tree !== undefined) clearViewBitsOn(tree, slot, clearMask);
        }
    }
    touched.ids = [];
    touched.limit = TOUCHED_MIN_LIMIT;
    touched.all = false;
}

/**
 * `FinalizationRegistry` returns a view's ID to its Root's freelist AND
 * clears the view's leftover bits from the trees it touched. Backstop for
 * forgotten `view.dispose()` calls; timing is non-deterministic but bounded.
 */
const _disposeRegistry = /*#__PURE__*/ new FinalizationRegistry<{ root: Root; id: number; slot: number; bit: number; touched: TouchedTrees }>(
    ({ root, id, slot, bit, touched }) => {
        _clearViewBits(root, slot, bit, touched);
        // Stream backlog too: it would keep `encoder.hasChanges` true, and leak into the id's next owner.
        root.activeViews.delete(id);
        for (const stream of root.streamTrees) stream._dropView(id);
        root.releaseViewId(id);
    },
);

/** `EncodeDescriptor.viewInheritFields` of `tree`'s class. */
function viewInheritFieldsOf(tree: ChangeTree): number[] {
    const out: number[] = [];
    const desc = tree.encDescriptor;
    const refIndexes = desc.refIndexes;
    for (let k = 0; k < refIndexes.length; k++) {
        const i = refIndexes[k];
        if (fieldPassesViews(tree, i) && typeof resolveFieldType(desc.types[i]).childType === "string") out.push(i);
    }
    return out;
}

/**
 * A child's entry may address its keyed parent by `index` only while it
 * holds that index (live there, or removed from it this tick): Map / Set /
 * Collection indexes are recycled, so a removed child's stale index can name
 * another entry. Streams never recycle.
 */
function holdsKeyedIndex(parent: ChangeTree, index: number, child: ChangeTree): boolean {
    const kind = parent.encDescriptor.kind;
    if (kind !== KIND_MAP && (kind !== KIND_INDEXED || parent.isStreamCollection || (parent.ref.constructor as any).$isStream === true)) return true;
    const ref = child.ref;
    return (parent.ref as any)[$getByIndex](index) === ref
        || (parent.rec as KeyedRecorder | undefined)?.deleted?.get(index) === ref;
}

/**
 * Compact description of a rejected argument, for warning messages.
 * Passing the value itself to `console.warn` is not an option — a
 * populated collection inspects into dozens of lines of encoder
 * internals and buries the message that matters.
 */
/**
 * Sentinel inner-map key: "send this tree's live state, as a full sync
 * would", emitted from the live structure at drain time:
 * - ArraySchema (`_add`, instead of one entry per element): positional
 *   RESTATE with its revision, or the visible refs of a filtered
 *   Schema-child array;
 * - any tree `_introduce` reveals: every live field / entry through the
 *   pass filter, so the tags it reads are the ones held at encode time.
 * Real indexes are never negative, so -1 cannot collide.
 */
export const SNAPSHOT = -1;

function describeArg(value: any): string {
    if (value === undefined) { return "undefined"; }
    if (value === null) { return "null"; }
    const type = typeof value;
    if (type === "string") {
        return JSON.stringify(value.length > 30 ? `${value.slice(0, 30)}…` : value);
    }
    if (type !== "object" && type !== "function") { return `${type} ${String(value)}`; }
    if (Array.isArray(value)) { return `Array(${value.length})`; }
    return value.constructor?.name ?? "Object";
}

export class StateView {
    /**
     * Iterable list of items that are visible to this view
     * (Available only if constructed with `iterable: true`)
     */
    items: Ref[];

    /**
     * Unique ID assigned by the Root that owns this view's encoder. Used
     * to address per-StateView visibility bits stored on each ChangeTree.
     * Lazily allocated on first `add()` because the StateView itself
     * doesn't know its Root until then.
     */
    id: number = -1;
    private _root?: Root;

    /** Cached `id >> 5` and `1 << (id & 31)` for the hot encode-loop check. */
    private _slot: number = 0;
    private _bit: number = 0;

    /** Shared with the FinalizationRegistry entry, which must not hold the view itself. */
    private _touched: TouchedTrees = { ids: [], limit: TOUCHED_MIN_LIMIT, all: false };

    /** Record a tree this view is about to set its first bit of a kind on. */
    private _touch(tree: ChangeTree): void {
        const touched = this._touched;
        if (touched.all) return;
        const refId = tree.refId;
        if (refId === undefined) return; // not in a Root: nothing can look it up
        if (touched.ids.length >= touched.limit) this._compactTouched();
        touched.ids.push(refId);
    }

    /** Drop repeated ids and the ones whose tree left or holds none of this view's bits. */
    private _compactTouched(): void {
        const touched = this._touched;
        const trees = this._root!.changeTrees;
        const ids = touched.ids;
        const seen = new Set<number>();
        let kept = 0;
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (seen.has(id)) continue;
            seen.add(id);
            const tree = trees.get(id);
            if (tree === undefined) continue;
            if (this.isVisible(tree) || this.isSubscribed(tree) || holdsBitIn(tree.tagViews, this._slot, this._bit) || holdsBitIn(tree.aux?.openViews, this._slot, this._bit)) ids[kept++] = id;
        }
        if (kept >= TOUCHED_MAX) {
            touched.ids = [];
            touched.all = true;
            return;
        }
        ids.length = kept;
        touched.limit = Math.max(TOUCHED_MIN_LIMIT, kept * 2);
    }

    /**
     * Per-tree custom-tag membership lives on each ChangeTree's `tagBits` /
     * `tagViews` (per tag bit, a per-view bitmap). The StateView only needs
     * its slot/bit pair to read/write it.
     */

    /**
     * Manual "ADD" operations for changes per ChangeTree, specific to this view.
     * (Used to force encoding a property even if it was not changed.)
     *
     * Inner storage is a Map so the encode loop in `encodeView` can iterate
     * directly with numeric keys — the legacy `{[index]: OPERATION}` shape
     * forced an `Object.keys(...)` allocation + `Number(key)` parse per ref.
     *
     * Inner keys are numbers (Schema field indexes, MapSchema journal
     * indexes, Set/Collection indexes, stream positions — all stable within
     * a tick), EXCEPT element bindings under a ref-typed ArraySchema parent,
     * which are keyed by the child's ChangeTree. An array wire slot captured
     * at `view.add()` time goes stale if the array reindexes (unshift /
     * reverse / move) later in the same tick — identity keys let
     * `encodeView` resolve the CURRENT slot at drain time instead.
     */
    changes = new Map<number, Map<number | ChangeTree, OPERATION>>();
    /** In `Root.viewsWithChanges`. */
    listed = false;
    /** A full sync or a patch was encoded for this view: `changes` may be owed to a client that is already in sync. */
    encoded = false;

    /** `changes` entry of `refId`, created on demand; the first one lists this view in `Root.viewsWithChanges`. */
    entriesOf(refId: number): Map<number | ChangeTree, OPERATION> {
        let changes = this.changes.get(refId);
        if (changes === undefined) {
            changes = new Map();
            this.changes.set(refId, changes);
            if (!this.listed && this._root !== undefined) {
                this.listed = true;
                this._root.viewsWithChanges.push(this.id);
            }
        }
        return changes;
    }

    constructor(public iterable: boolean = false) {
        if (iterable) {
            this.items = [];
        }
    }

    /**
     * Lazily bind this view to a Root and acquire a view ID. Called on
     * the first add() because StateView is constructed before its target
     * Root is known.
     */
    private _bindRoot(root: Root): void {
        if (this._root !== undefined) return;
        this._root = root;
        this.id = root.acquireViewId();
        this._slot = this.id >> 5;
        this._bit = 1 << (this.id & 31);
        root.registerView(this);
        _disposeRegistry.register(
            this,
            { root, id: this.id, slot: this._slot, bit: this._bit, touched: this._touched },
            this,
        );
    }

    /**
     * Release this view's ID back to the Root for reuse, AND clear all
     * visibility bits this view set on any ChangeTree. The clear is
     * essential — without it, a future view that acquires this same ID
     * would inherit our visibility state and see things it shouldn't
     * (privacy bug). Documented in StateViewInternals.test.ts.
     *
     * Optional API but strongly recommended on client-leave; otherwise
     * the FinalizationRegistry backstop runs at GC (non-deterministic).
     */
    public dispose(): void {
        if (this._root === undefined) return;
        this._root.unregisterView(this);
        _clearViewBits(this._root, this._slot, this._bit, this._touched);
        this._root.releaseViewId(this.id);
        _disposeRegistry.unregister(this);
        this._root = undefined;
        this.id = -1;
        this.listed = false;
        this.encoded = false;
    }

    // ──────────────────────────────────────────────────────────────────
    // Per-tree visibility bitmap helpers. Replace the old WeakSet ops
    // with O(1) bitwise ops on a chunked number[] stored on each tree.
    // ──────────────────────────────────────────────────────────────────

    /** True iff this view can see `tree`. */
    public isVisible(tree: ChangeTree): boolean {
        const arr = tree.visibleViews;
        const slot = this._slot;
        return arr !== undefined && slot < arr.length && (arr[slot] & this._bit) !== 0;
    }

    /** Mark `tree` as visible to this view. */
    public markVisible(tree: ChangeTree): void {
        const slot = this._slot;
        let arr = tree.visibleViews;
        if (arr === undefined) {
            arr = tree.visibleViews = [];
        }
        while (arr.length <= slot) arr.push(0);
        const bit = this._bit;
        if ((arr[slot] & bit) !== 0) return;
        arr[slot] |= bit;
        this._touch(tree);
    }

    /**
     * `markVisible`, plus the tree's primitive-element collections — they
     * don't share visibility lazily (see `_sharesEligible` in
     * inheritedFlags.ts). Not for `_add`'s walk: it reads a child's bit as
     * "already bootstrapped".
     */
    public grantVisible(tree: ChangeTree): void {
        this.markVisible(tree);
        const desc = tree.encDescriptor;
        const fields = desc.viewInheritFields ??= viewInheritFieldsOf(tree);
        if (fields.length === 0) return;
        const ref = tree.ref;
        for (let i = 0; i < fields.length; i++) {
            const child = viewTreeOf(fieldOf(desc, ref, tree, fields[i]));
            if (child !== undefined) this.markVisible(child);
        }
    }

    /** Clear visibility bit. */
    public unmarkVisible(tree: ChangeTree): void {
        const arr = tree.visibleViews;
        if (arr === undefined) return;
        const slot = this._slot;
        if (slot < arr.length) arr[slot] &= ~this._bit;
    }

    /** True iff this view is subscribed to `tree`. */
    public isSubscribed(tree: ChangeTree): boolean {
        const arr = tree.subscribedViews;
        const slot = this._slot;
        return arr !== undefined && slot < arr.length && (arr[slot] & this._bit) !== 0;
    }

    /** Set the subscription bit on `tree`. */
    private _setSubscribed(tree: ChangeTree): void {
        const slot = this._slot;
        let arr = tree.subscribedViews;
        if (arr === undefined) {
            arr = tree.subscribedViews = [];
        }
        while (arr.length <= slot) arr.push(0);
        const bit = this._bit;
        if ((arr[slot] & bit) !== 0) return;
        arr[slot] |= bit;
        this._touch(tree);
    }

    /** Clear the subscription bit on `tree`. */
    private _clearSubscribed(tree: ChangeTree): void {
        const arr = tree.subscribedViews;
        if (arr === undefined) return;
        const slot = this._slot;
        if (slot < arr.length) arr[slot] &= ~this._bit;
    }

    // ──────────────────────────────────────────────────────────────────
    // Per-tag, per-view bitmap. Replaces the legacy
    // `tags: WeakMap<ChangeTree, Set<number>>` storage. Hot read site is
    // `Schema.ts` filter check — `hasTagOnTree` is O(1) bitwise.
    // ──────────────────────────────────────────────────────────────────

    /**
     * True iff this view shares at least one tag bit with `tree`.
     *
     * `tree.tagBits` holds individual power-of-two bits (custom tags must
     * be powers of two; `@view(A|B)` field masks are decomposed on store),
     * `tree.tagViews[j]` the per-view bitmap of bit `j`. A field whose mask
     * is `tag` is visible if the view was `add()`ed with any overlapping
     * bit — so we scan the tree's bits and return on the first match.
     * Passing DEFAULT_VIEW_TAG (-1, all bits) answers "does this view hold
     * ANY custom tag on the tree".
     */
    public hasTagOnTree(tree: ChangeTree, tag: number): boolean {
        const tagBits = tree.tagBits;
        if (tagBits === undefined) return false;
        const bitmaps = tree.tagViews!;
        const slot = this._slot;
        const bit = this._bit;
        for (let j = 0; j < tagBits.length; j++) {
            if ((tagBits[j] & tag) === 0) continue;
            const arr = bitmaps[j];
            if (slot < arr.length && (arr[slot] & bit) !== 0) return true;
        }
        return false;
    }

    /**
     * True if a nested `add()` without its tag opened `tree`'s `@view(N)`
     * field `index` for this view (see `addParentOf`), and the view sees the
     * ref the field holds now. Only ref fields open, so tagged primitive
     * chunks stay a function of the view's tags (the cross-view chunk cache
     * relies on it).
     */
    public isFieldOpen(tree: ChangeTree, index: number): boolean {
        const arr = tree.aux?.openViews?.[index];
        const slot = this._slot;
        if (arr === undefined || slot >= arr.length || (arr[slot] & this._bit) === 0) return false;
        const child = viewTreeOf(fieldOf(tree.encDescriptor, tree.ref, tree, index));
        return child !== undefined && this.isVisible(child);
    }

    /** Record that an `add()` opened `tree`'s `@view(N)` field `index` for this view. */
    private _openField(tree: ChangeTree, index: number): void {
        const arr = tree.openViewsOf(index);
        const slot = this._slot;
        while (arr.length <= slot) arr.push(0);
        const bit = this._bit;
        if ((arr[slot] & bit) !== 0) return;
        arr[slot] |= bit;
        this._touch(tree);
    }

    /** Mask of every custom tag bit this view holds on `tree` (0 when none). */
    public tagsOnTree(tree: ChangeTree): number {
        const tagBits = tree.tagBits;
        if (tagBits === undefined) return 0;
        const bitmaps = tree.tagViews!;
        const slot = this._slot;
        const bit = this._bit;
        let mask = 0;
        for (let j = 0; j < tagBits.length; j++) {
            const arr = bitmaps[j];
            if (slot < arr.length && (arr[slot] & bit) !== 0) mask |= tagBits[j];
        }
        return mask;
    }

    /** Mark `tree` as carrying `tag` (each of its bits) for this view. */
    public addTag(tree: ChangeTree, tag: number): void {
        // DEFAULT_VIEW_TAG visibility lives in `visibleViews`, not here.
        if (tag === DEFAULT_VIEW_TAG) return;
        let tagBits = tree.tagBits;
        let bitmaps = tree.tagViews;
        if (tagBits === undefined || bitmaps === undefined) {
            tagBits = tree.tagBits = [];
            bitmaps = tree.tagViews = [];
        }
        const slot = this._slot;
        const bit = this._bit;
        for (let bits = tag; bits > 0; bits &= bits - 1) {
            const b = bits & -bits; // isolate lowest set bit
            let j = tagBits.indexOf(b);
            if (j === -1) {
                j = tagBits.length;
                tagBits.push(b);
                bitmaps.push([]);
            }
            const arr = bitmaps[j];
            while (arr.length <= slot) arr.push(0);
            if ((arr[slot] & bit) !== 0) continue;
            arr[slot] |= bit;
            this._touch(tree);
        }
    }

    /** Clear each of `tag`'s bits for this view on `tree`. */
    public removeTag(tree: ChangeTree, tag: number): void {
        if (tag === DEFAULT_VIEW_TAG) return;
        const tagBits = tree.tagBits;
        if (tagBits === undefined) return;
        const bitmaps = tree.tagViews!;
        const slot = this._slot;
        const clearMask = ~this._bit;
        for (let bits = tag; bits > 0; bits &= bits - 1) {
            const j = tagBits.indexOf(bits & -bits);
            if (j !== -1 && slot < bitmaps[j].length) bitmaps[j][slot] &= clearMask;
        }
    }

    /** Clear ALL tag bits this view holds on `tree` (used when the per-tag isn't known). */
    public removeAllTagsOnTree(tree: ChangeTree): void {
        clearBitmapsOf(tree.tagViews, this._slot, ~this._bit);
    }

    /**
     * Make `obj` visible to this view, with what it holds right now.
     *
     * Adding a `@view()` collection covers the items it has at this moment:
     * an item pushed or set later stays hidden until it is added too. For a
     * collection whose future items should all reach this view, use
     * {@link subscribe} instead.
     *
     * An element of a stream (`t.stream()`, `.stream()` collections) joins
     * this view's backlog of that stream and arrives within `maxPerTick`;
     * `has()` answers false until then. Adding one the view was already sent
     * sends nothing.
     *
     * @param tag only the fields declared with this `@view(tag)` (default: the untagged `@view()` ones).
     *   On an object this view already sees, the tag reaches only what the view sees below it:
     *   objects attached since need their own `add()`.
     */
    // TODO: allow to set multiple tags at once
    add(obj: Ref, tag: number = DEFAULT_VIEW_TAG, checkIncludeParent: boolean = true) {
        return this._add(obj, tag, checkIncludeParent, /* _skipStreamRouting */ false);
    }

    /**
     * Internal: reveal a stream element to this view and bind it at `index`
     * of `stream`, through `view.changes`. Called by
     * `Encoder._emitStreamPriority` for each entry it takes out of the
     * backlog. Returns the custom tags the view holds on the element (0 for
     * none), which decide the tagged fields it may be sent.
     */
    _deliverStreamEntry(stream: ChangeTree, index: number, element: Ref, elTree: ChangeTree): number {
        const held = this.tagsOnTree(elTree); // from `add(element, tag)` while it was queued
        const tag = held === 0 ? DEFAULT_VIEW_TAG : held;
        if (elTree.parentTree === stream && elTree.parentIndex === index) {
            this._add(element, tag, /* checkIncludeParent */ true, /* _skipStreamRouting */ true);
            return held;
        }
        // The element's primary parent is another entry (a second key of a
        // map) or another collection: bind this entry, not that one.
        if (!this.isVisible(stream)) {
            if (stream.parentTree !== undefined) this.addParentOf(stream, DEFAULT_VIEW_TAG);
            this._add(stream.ref, DEFAULT_VIEW_TAG, false, false);
        }
        this.entriesOf(stream.refId).set(index, OPERATION.ADD); // before the element's own: Map order is topological
        this._add(element, tag, false, true, stream);
        return held;
    }

    /** Queue entry `index` of `stream` for this view, unless the view was sent it. Returns whether it is new to the backlog. */
    private _queueStreamEntry(stream: ChangeTree, index: number): boolean {
        const streamable = stream.ref as unknown as Streamable;
        if (streamable._stream?.sentByView.get(this.id)?.has(index)) return false;
        return streamEnqueueForView(streamable, this.id, index);
    }

    /**
     * End this view's use of a stream: its subscription, its backlog and the
     * record of what it was sent. With `notify` the client keeps the stream,
     * so each entry it holds gets a DELETE and its element is hidden;
     * without it the stream leaves the client along with an ancestor.
     */
    private _dropStream(stream: ChangeTree, notify: boolean): void {
        this._clearSubscribed(stream);
        const streamable: any = stream.ref;
        const st: StreamableState | undefined = streamable._stream;
        if (st === undefined) return;
        const id = this.id;
        st.priorityByView?.delete(id);
        st.pendingByView.get(id)?.clear();
        const sent = st.sentByView.get(id);
        if (sent === undefined || sent.size === 0) return;
        if (notify) {
            const changes = this.entriesOf(stream.refId);
            for (const index of sent) {
                changes.set(index, OPERATION.DELETE);
                const elTree: ChangeTree | undefined = viewTreeOf(streamable[$getByIndex](index));
                if (elTree !== undefined) this._removeStreamElement(elTree);
            }
        }
        sent.clear();
    }

    /**
     * Queue (`queue`) or dequeue `tree` at every stream entry holding it.
     * Dequeuing sends a DELETE where the view was sent the entry. Returns
     * whether a backlog gained an entry.
     */
    private _routeStreamEntries(tree: ChangeTree, queue: boolean): boolean {
        const ref = tree.ref;
        let changed = false;
        let edges = 0;
        let exact = true;
        const primary = tree.parentTree;
        if (primary !== undefined) {
            edges++;
            if (primary.isStreamCollection) {
                const index = tree.parentIndex!;
                if ((primary.ref as any)[$getByIndex](index) !== ref) exact = false;
                else if (this._routeStreamEntry(primary, index, queue)) changed = true;
            }
        }
        for (let e = tree.aux?.extraParents; e !== undefined; e = e.next) {
            edges++;
            if (!e.tree.isStreamCollection) continue;
            if ((e.tree.ref as any)[$getByIndex](e.index) !== ref) exact = false;
            else if (this._routeStreamEntry(e.tree, e.index, queue)) changed = true;
        }
        // A parent holding the instance at two indexes records one of them
        // (see `addParent`), which may be the one it was since removed from:
        // look the others up.
        if (exact && (this._root?.refCount.get(tree.refId) ?? 0) <= edges) return changed;
        const scan = (child: ChangeTree, index: number, stream: ChangeTree) => {
            if (child === tree && this._routeStreamEntry(stream, index, queue)) changed = true;
        };
        if (primary?.isStreamCollection) primary.forEachChild((child, index) => scan(child, index, primary));
        for (let e = tree.aux?.extraParents; e !== undefined; e = e.next) {
            const stream = e.tree;
            if (stream.isStreamCollection) stream.forEachChild((child, index) => scan(child, index, stream));
        }
        return changed;
    }

    private _routeStreamEntry(stream: ChangeTree, index: number, queue: boolean): boolean {
        if (queue) return this._queueStreamEntry(stream, index);
        this._dequeueStreamEntry(stream, index);
        return false;
    }

    /**
     * Hide a stream element: out of the backlog of every stream holding it,
     * a DELETE where it was sent, and its tags and subtree with it.
     */
    private _removeStreamElement(tree: ChangeTree): void {
        this._routeStreamEntries(tree, false);
        this.removeAllTagsOnTree(tree);
        if (!this.isVisible(tree)) return; // still queued: the client never held it
        this.unmarkVisible(tree);
        this._dropPendingEntries(tree); // e.g. a tagged add this tick
        this._unbindGated(tree);
        this._recursiveDeleteVisibleChangeTree(tree);
    }

    private _dequeueStreamEntry(stream: ChangeTree, index: number): void {
        streamDequeueForView(stream.ref as unknown as Streamable, this.id, stream.refId, index, this.changes);
    }

    /** `via`: the parent whose recursion or snapshot reaches `obj`, and binds it there. */
    private _add(obj: Ref, tag: number, checkIncludeParent: boolean, _skipStreamRouting: boolean, via?: ChangeTree): boolean {
        const changeTree: ChangeTree = viewTreeOf(obj);
        if (!changeTree) {
            console.warn(
                `StateView#add(): expected a Schema instance or collection, received ${describeArg(obj)}`,
            );
            return false;
        }

        const parentChangeTree = changeTree.parent;

        if (
            !parentChangeTree &&
            changeTree.refId !== 0 // allow root object
        ) {
            /**
             * Detached adds are refused: addParentOf() walks the parent
             * chain to propagate visibility upward, which requires a real
             * parent reference. A detached instance has neither a parent
             * ChangeTree nor a parentIndex, so we can't decide whether an
             * ancestor carries a @view tag that should bring the subtree
             * along. Users must assign the ref into the state tree before
             * calling view.add().
             */
            throw new Error(
                `Cannot add a detached instance to the StateView. Make sure to assign the "${changeTree.ref.constructor.name}" instance to the state before calling view.add()`
            );
        }

        // Bind to Root + acquire view ID on first add(). Until then, we have
        // no per-tree bit position to write into.
        if (this._root === undefined && changeTree.root !== undefined) {
            this._bindRoot(changeTree.root);
        }

        // Streamable-element routing: when `obj` is a child of a streamable
        // collection (StreamSchema element, or an entry in a .stream()
        // MapSchema), subscribe this element to the stream's per-view
        // pending. The element is NOT marked visible here — visibility is
        // flipped on by the encoder's priority pass (`_deliverStreamEntry`) when
        // it actually ships the element. This is load-bearing: if the
        // element were visible before the priority pass, `encodeAllView`
        // would full-sync-emit it on bootstrap and `encodeView`'s normal
        // pass would emit its dirty state — both bypass `maxPerTick`.
        //
        // StateView mode is imperative by design — users call
        // `view.add(entity)` per-entity as the game loop's AOI / interest
        // logic discovers visibility. This matches the rationale that led
        // to StateView in the first place: per-client visibility as a
        // game-loop-cadence operation, not an encode-time predicate.
        //
        // Every stream entry holding the element is queued, unless the view
        // was sent it already: the client holds that one, and sending it
        // again would spend the budget of the entries still waiting.
        if (!_skipStreamRouting) {
            const stream = changeTree.parentTree;
            const inStream = stream !== undefined && stream.isStreamCollection;
            if (inStream || changeTree.aux?.extraParents !== undefined) {
                const queued = this._routeStreamEntries(changeTree, true);
                if (inStream) {
                    if (!this.isVisible(changeTree)) {
                        // kept on the tree until the priority pass delivers the element with it
                        if (tag !== DEFAULT_VIEW_TAG) this.addTag(changeTree, tag);
                        // `items`: the explicitly added elements, so `clear()` reaches the ones still queued
                        if (queued && this.iterable && checkIncludeParent) this.items.push(obj);
                        return true;
                    }
                    if (tag === DEFAULT_VIEW_TAG) return false;
                    // Delivered: a tagged add opens that tag's fields, as on any
                    // object the view sees. Its entries stay the stream's to bind.
                    if (this.iterable && checkIncludeParent && this.items.indexOf(obj) === -1) this.items.push(obj);
                    return this._add(obj, tag, false, true, stream);
                }
            }
        }

        // Collection types (ArraySchema / MapSchema / etc.) have no
        // `Symbol.metadata` — `metadata` is undefined here and consumers
        // below use `metadata?.[...]` null-safe access. Only Schema
        // subclasses yield a real Metadata object.
        const metadata: Metadata = (obj.constructor as typeof Schema)[Symbol.metadata];

        const wasVisible = this.isVisible(changeTree);

        // Add to iterable list (only the explicitly added items), deduping
        // re-adds of an already-visible instance; indexOf runs only on the
        // re-add path.
        // NOTE: dedup applies to `items` only — a default-tag re-add still
        // re-queues the full snapshot on purpose (shared-view bootstrap
        // re-add: a late-attached client may not have consumed earlier
        // drains). Callers wanting cheap idempotence can guard with
        // `view.has(obj)`.
        // (not from the priority pass: a stream element is listed when it is added)
        if (this.iterable && checkIncludeParent && !_skipStreamRouting
            && (!wasVisible || this.items.indexOf(obj) === -1)) {
            this.items.push(obj);
        }

        this.markVisible(changeTree);

        // add parent ChangeTree's
        // - if it was invisible to this view
        // - if it were previously filtered out
        if (checkIncludeParent && parentChangeTree) {
            this.addParentOf(changeTree, tag);
        }
        if (!wasVisible && !changeTree.isNew) this._syncGatedEdges(changeTree, true, checkIncludeParent ? changeTree.parentTree : via); // after addParentOf: the path it binds comes first

        // Streamable-collection (the stream itself, not an element): mark
        // visible only. No auto-seed of elements — users must explicitly
        // `view.add(entity)` per element (see rationale above).
        if (!_skipStreamRouting && changeTree.isStreamCollection) {
            return true;
        }

        // Fast path: fresh (isNew) subtree added with default tag. The
        // shared encode pass walks the whole subtree and emits ADDs for
        // every field, so the view pass only needs visibility bits — no
        // `view.changes` entries are needed for this subtree itself.
        // `addParentOf` above already emitted the parent collection's
        // ADD. Skipping the full `_add` cascade avoids ~N empty Map
        // allocations per bootstrap where N = descendant count.
        //
        // Safe against the insertion-order invariant below because this
        // path performs no writes — there is no order to preserve.
        if (tag === DEFAULT_VIEW_TAG && changeTree.isNew) {
            this._markSubtreeVisible(changeTree, tag);
            return false;
        }

        // Insertion order here is load-bearing: the encoder drains
        // `view.changes` in Map iteration order, and the decoder needs the
        // parent's SWITCH_TO_STRUCTURE to register its refId before any
        // entries for nested refs arrive. `forEachChild` below recurses
        // into `this.add(child, ...)`, which inserts child refIds — if we
        // deferred this insert past that point, children would be emitted
        // first and the decoder would see "refId not found".
        const refId = changeTree.refId!;
        const changes = this.entriesOf(refId);

        let isChildAdded = false;

        //
        // Add children of this ChangeTree first.
        // If successful, we must link the current ChangeTree to the child.
        //
        // Read per-field tags from the class's precomputed `tags[]` array
        // rather than chasing `metadata[index].tag` — same source, but a
        // direct array index instead of a per-field-object hop.
        const tags = changeTree.encDescriptor.tags;
        // a tagged add on a tree this view saw already opens that tag's fields only
        const tagOnly = tag !== DEFAULT_VIEW_TAG && wasVisible;
        changeTree.forEachChild((change, index) => {
            // Do not ADD children whose field tag shares no bit with `tag`.
            // DEFAULT_VIEW_TAG fields are visible to all clients; custom-tag
            // fields only when bits overlap, and never to default-tag clients.
            const fieldTag = tags[index];
            if (fieldTag === undefined || fieldTag === DEFAULT_VIEW_TAG) {
                if (tagOnly && !this.isChangeTreeVisible(change)) return; // e.g. a @view() map item never added
            } else if (tag === DEFAULT_VIEW_TAG || (fieldTag & tag) === 0) {
                return;
            }

            if (this._add(change.ref, tag, false, false, changeTree)) {
                isChildAdded = true;
            }
        });

        // set tag
        if (tag !== DEFAULT_VIEW_TAG) {
            this.addTag(changeTree, tag);

            // Ref: add tagged properties. `$fieldIndexesByViewTag` is keyed
            // per-bit, so a combined add-tag (`view.add(obj, A|B)`) must look
            // up each set bit to force-ADD every field that shares a bit.
            const byTag = metadata?.[$fieldIndexesByViewTag];
            if (byTag !== undefined) {
                for (let bits = tag; bits > 0; bits &= bits - 1) {
                    const indexes = byTag[bits & -bits];
                    if (indexes === undefined) continue;
                    for (let i = 0; i < indexes.length; i++) {
                        if (changeTree.getChange(indexes[i]) !== OPERATION.DELETE) {
                            changes.set(indexes[i], OPERATION.ADD);
                        }
                    }
                }
            }
        }

        // Full-sync snapshot of a non-new tree (fresh ones ship via .encode()).
        // Also runs for custom tags when bootstrapping the tree for this view
        // (!wasVisible) — the per-field filter admits untagged fields, and
        // collections behind tagged fields have no `byTag`: without the
        // snapshot their elements are never introduced ("refId" not found).
        // A tagged add on an already-visible tree stays incremental (byTag
        // only); default-tag re-adds re-snapshot on purpose (see `items`
        // dedup note above).
        if (!tagOnly && (!changeTree.isNew || isChildAdded)) {
            if (changeTree.isArray) {
                // ArraySchema: one sentinel entry — encodeView emits a whole-
                // array RESTATE from the live array at drain time (one Map
                // insert, and no slot can go stale).
                if ((changeTree.ref as any).length > 0) {
                    changes.set(SNAPSHOT, OPERATION.ADD);
                    isChildAdded = true;
                }

            } else {
                // Full-sync snapshot: walk the live ref structurally instead of
                // iterating a cumulative recorder bucket. Every populated index
                // is emitted as ADD. Per-field tags come from the descriptor's
                // precomputed `tags[]` array — direct index vs a metadata[i].tag
                // object hop.
                //
                // Non-matching custom-tagged fields are NEVER included here —
                // `view.changes` is drained without a per-field tag re-check,
                // so anything added leaks straight to the wire.
                const tags = changeTree.encDescriptor.tags;
                changeTree.forEachLive((index) => {
                    const tagAtIndex = tags[index];
                    if (
                        tagAtIndex === undefined || // "all change" with no tag
                        tagAtIndex === DEFAULT_VIEW_TAG || // visible to all clients
                        (tag !== DEFAULT_VIEW_TAG && (tagAtIndex & tag) !== 0) // tag bits overlap
                    ) {
                        changes.set(index, OPERATION.ADD);
                        isChildAdded = true;
                    }
                });
            }
        }

        return isChildAdded;
    }

    /**
     * Walk an isNew subtree marking each descendant visible. Counterpart
     * to the `_add()` fast path: skips `view.changes` allocations because
     * the shared encode pass emits the whole fresh subtree structurally
     * — the view pass just needs visibility bits to let those emissions
     * through the per-tree filter.
     *
     * Preserves the `@view()`-tag filter from `_add`'s forEachChild: a
     * Schema descendant behind a non-matching field tag is skipped so
     * tagged fields don't leak into a default-tag view. Collections have
     * no per-field tags (`encDescriptor.tags` is empty), so the filter
     * is a no-op for collection children.
     *
     * If a descendant has `isNew=false` (rare: a detached sub-collection
     * was re-attached to a fresh parent), fall back to the full `_add`
     * path for that branch so its cumulative state is emitted correctly.
     *
     * Stops at a stream: its elements reach a view only through the
     * stream's own backlog (`subscribe()` / `add(element)`), as in `_add`.
     */
    private _markSubtreeVisible(tree: ChangeTree, tag: number): void {
        const tags = tree.encDescriptor.tags;
        tree.forEachChild((child, index) => {
            const fieldTag = tags[index];
            if (fieldTag !== undefined) {
                const tagMatch = fieldTag === DEFAULT_VIEW_TAG ||
                    (tag !== DEFAULT_VIEW_TAG && (fieldTag & tag) !== 0);
                if (!tagMatch) return;
            }

            if (child.isNew) {
                this.markVisible(child);
                if (!child.isStreamCollection) this._markSubtreeVisible(child, tag);
            } else {
                this._add(child.ref, tag, false, false, tree);
            }
        });
    }

    protected addParentOf(childChangeTree: ChangeTree, tag: number) {
        const changeTree = childChangeTree.parentTree;
        const parentIndex = childChangeTree.parentIndex;

        // Recurse all the way to the root REGARDLESS of whether this parent
        // is already visible. Walking the full chain keeps `view.changes`
        // topologically ordered by construction (ancestors touched before
        // the descendant's entry), and — crucially — re-queues the ancestor
        // binding ops every time: visibility bits are per-VIEW, but the ADD
        // ops they once queued are consumed per-ENCODE. With a shared view,
        // an earlier encode (for other clients) or a dropped backlog leaves
        // an already-visible ancestor whose binding a late-attached client
        // never received — its filtered-container refId would then arrive
        // unbound ("refId not found"). Re-writing the entry ops is cheap
        // (Map.set dedupes within a patch) and decodes as a no-op for
        // clients that already hold the refs. The entry-write below is
        // still gated on `hasFilteredFields` so non-filtered ancestors
        // don't emit redundant wire bytes (the decoder already knows them
        // via the shared encode pass).
        const parentChangeTree: ChangeTree = changeTree.parentTree;
        if (parentChangeTree) {
            this.addParentOf(changeTree, tag);
        }

        // after the recursion: an ancestor revealed above has introduced this one if it hands it visibility
        if (!this.isChangeTreeVisible(changeTree)) {
            if (changeTree.isNew) {
                this.grantVisible(changeTree); // its recorder still holds its whole state
            } else {
                this.markVisible(changeTree);
                this._introduce(changeTree, changeTree.parentTree);
            }
        }

        // Skip the entry-write for non-filtered ancestors: their refIds
        // are already known to the decoder through the shared pass, and
        // an extra ADD on a non-filtered field's index would only emit
        // bytes for a no-op (`value === previousValue` on the decoder).
        if (!changeTree.hasFilteredFields) return;

        // add parent's tag properties (arrays: only while the child is still an element)
        const bound = changeTree.isArray
            ? isEdgeLive(childChangeTree, changeTree, parentIndex ?? -1)
            : changeTree.getChange(parentIndex) !== OPERATION.DELETE && holdsKeyedIndex(changeTree, parentIndex, childChangeTree);
        if (bound) {
            const changes = this.entriesOf(changeTree.refId);

            // Grant the tag on the parent only when the field pointing at
            // the child carries an overlapping tag — that field is the sole
            // reason the parent needs it. Granting unconditionally handed
            // the view every OTHER same-tag field on the parent, which then
            // rode out on its next mutation (never at add() time, so it read
            // as "the field only shows up after it changes").
            // Without the tag, the binding written below opens that one
            // field: record it so full syncs and later patches pass it too.
            const parentFieldTag = changeTree.encDescriptor.tags[parentIndex];
            if (parentFieldTag !== undefined && parentFieldTag !== DEFAULT_VIEW_TAG) {
                if (tag !== DEFAULT_VIEW_TAG && (parentFieldTag & tag) !== 0) this.addTag(changeTree, tag);
                else this._openField(changeTree, parentIndex);
            }

            // ArraySchema parents: key by the child's identity — elements are
            // never addressed by slot on the wire. Other parents keep numeric
            // keys (Schema fields, Map / Set / Collection wire indexes are
            // stable within a tick).
            changes.set(
                changeTree.isArray ? childChangeTree : parentIndex,
                OPERATION.ADD,
            );
        }
    }

    /**
     * Queue what a full sync would send this view for `tree`, an ancestor
     * that a nested `add()` just revealed, and recurse into the children the
     * reveal hands visibility to. Only for trees encoded in an earlier tick:
     * their recorders no longer hold their state, and the client never got it.
     *
     * `tree` carries this view's bit already (plain `markVisible`: a child's
     * bit still means "the client holds it" while its parent introduces it).
     */
    private _introduce(tree: ChangeTree, bound: ChangeTree | undefined): void {
        this._syncGatedEdges(tree, true, bound); // its @view() collections' entries before its own: Map order is topological
        const isSchema = tree._isSchema;
        const filtered = tree.isFiltered;
        if (!isSchema) {
            if (!filtered) return; // public items: every client holds them
            // per-item gating: none become visible, and addParentOf binds the added one
            if (typeof (tree.ref as any)[$childType] !== "string" && !itemsShareVisibility(tree)) return;
        }

        const changes = this.entriesOf(tree.refId); // before the children's: Map order is topological
        const inherit = isSchema ? (tree.encDescriptor.viewInheritFields ??= viewInheritFieldsOf(tree)) : undefined;
        tree.forEachChild((child, index) => {
            if (!child.isFiltered || this.isVisible(child)) return; // the client holds it
            // the grant rules of `_parentGrantsVisibility` (primary edge unguarded) and `grantVisible`
            if (child.isVisibilitySharedWithParent ? (child.parentTree !== tree && !filtered) : inherit?.includes(index) !== true) return;
            this.markVisible(child);
            if (!child.isNew) this._introduce(child, tree); // a new child's edges are pending ADDs
        });

        if (!tree.isArray || (tree.ref as any).length > 0) changes.set(SNAPSHOT, OPERATION.ADD);
    }

    /**
     * Keep `tree`'s entries in the per-item-gated collections holding it
     * (default-tag `@view()` maps and arrays) in step with its visibility, as
     * a full sync would: bind when this view starts seeing it, unbind when it
     * stops. A patch otherwise carries only entries attached this tick and the
     * path `addParentOf` walks. Collections whose items share visibility send
     * theirs with the collection.
     *
     * `bound` is a parent whose edge the caller has already written (an
     * `addParentOf` entry, the parent's snapshot, `remove()`'s DELETE).
     * Skipping it saves `isEdgeLive`'s scan of an array whose slots moved.
     */
    private _syncGatedEdges(tree: ChangeTree, bind: boolean, bound?: ChangeTree): void {
        const extra = tree.aux?.extraParents;
        if (!tree.isFiltered && extra === undefined) return; // one public edge: no @view() collection holds it
        const parent = tree.parentTree;
        if (parent !== undefined && parent !== bound) this._syncGatedEdge(tree, parent, tree.parentIndex!, bind);
        for (let e = extra; e !== undefined; e = e.next) if (e.tree !== bound) this._syncGatedEdge(tree, e.tree, e.index, bind);
    }

    private _syncGatedEdge(tree: ChangeTree, parent: ChangeTree, index: number, bind: boolean): void {
        if (parent._isSchema || !parent.isFiltered) return;
        if (parent.isStreamCollection) {
            // a stream queues its own elements; one hidden through another parent leaves it
            if (!bind) this._dequeueStreamEntry(parent, index);
            return;
        }
        if (itemsShareVisibility(parent)) return;
        if (!this.isVisible(parent) && !parent.isVisibilitySharedWithParent) return; // hidden for good: skip the scan below
        if (parent.root !== tree.root || !isEdgeLive(tree, parent, index)) return; // detached edges linger
        if (!this.isChangeTreeVisible(parent)) return; // the client doesn't hold the collection

        const key = parent.isArray ? tree : index; // arrays: identity keys, see `changes`
        const changes = this.entriesOf(parent.refId);
        if (!bind && changes.get(key) === OPERATION.ADD) {
            changes.delete(key); // bound this tick: it never reached the client
            return;
        }
        changes.set(key, bind ? OPERATION.ADD : OPERATION.DELETE);
    }

    /**
     * Walk `tree`'s parent chain to root and insert an empty entry into
     * `view.changes` for any ancestor not already present. Empty entries
     * are skipped by `encodeView` (`changes.size === 0` continue), so no
     * wire bytes are emitted — but the Map's insertion order now puts
     * each ancestor BEFORE the descendant entry that the caller is about
     * to write. Combined with `addParentOf`'s full-recursion walk on
     * `view.add`, this preserves the global invariant that
     * `view.changes` iteration order is topological.
     *
     * Iterative (not recursive) so the stack is bounded by tree depth
     * regardless of call patterns. Stops the walk as soon as it hits an
     * ancestor that's already in `view.changes` — at that point the
     * remainder of the chain is guaranteed to also be present (invariant
     * upheld by every prior caller).
     */
    private _touchAncestorsOf(tree: ChangeTree): void {
        let cursor = tree.parentTree;
        if (cursor === undefined) return;

        // Collect the missing prefix of the chain, deepest-first. Only
        // FILTERED ancestors need entries — non-filtered ones never
        // appear in `view.changes` (mirrors the addParentOf gate), so
        // they don't need a Map slot reserved either.
        const stack: ChangeTree[] = [];
        while (cursor !== undefined) {
            if (cursor.hasFilteredFields) {
                const refId = cursor.refId;
                if (this.changes.has(refId)) break;
                stack.push(cursor);
            }
            cursor = cursor.parentTree;
        }

        // Insert root-first so Map order is topological.
        for (let i = stack.length - 1; i >= 0; i--) {
            this.entriesOf(stack[i].refId);
        }
    }

    /**
     * Hide `obj` from this view.
     *
     * Hiding a stream, or an object that holds one, also ends this view's
     * subscription to that stream and drops its backlog.
     *
     * @param tag only the fields declared with this `@view(tag)`: `obj` itself stays visible (default: `obj` and its subtree)
     */
    remove(obj: Ref, tag?: number): this; // hide _isClear parameter from public API
    remove(obj: Ref, tag?: number, _isClear?: boolean): this;
    remove(obj: Ref, tag: number = DEFAULT_VIEW_TAG, _isClear: boolean = false): this {
        const changeTree: ChangeTree = viewTreeOf(obj);
        if (!changeTree) {
            console.warn(
                `StateView#remove(): expected a Schema instance or collection, received ${describeArg(obj)}`,
            );
            return this;
        }

        // the entries written below must be visible to `Root.pendingViewChanges`
        if (this._root === undefined && changeTree.root !== undefined) {
            this._bindRoot(changeTree.root);
        }

        // ── Streamable-element unsubscribe ─────────────────────────────
        // Symmetric to the `add(streamElement)` routing: pull the element
        // out of the stream's per-view state. If it never made it to the
        // wire (still in pending), silent drop; if already sent, queue
        // DELETE via `view.changes` for the next encodeView drain.
        const parentTree = changeTree.parentTree;
        if (parentTree?.isStreamCollection) {
            if (tag === DEFAULT_VIEW_TAG) {
                if (this.iterable && !_isClear) {
                    spliceOne(this.items, this.items.indexOf(obj));
                }
                this._removeStreamElement(changeTree);
                return this;
            }
            if (!this.isVisible(changeTree)) {
                // still queued: the client holds no field to delete
                this.removeTag(changeTree, tag);
                return this;
            }
            // delivered: a tagged remove closes that tag's fields, as on any object
        }

        // ── Streamable collection (the stream itself) ─────────────────
        // DELETE for every entry the view was sent, each element hidden,
        // the backlog dropped and the subscription ended: nothing of the
        // stream reaches this view until it is added or subscribed again.
        if (changeTree.isStreamCollection) {
            if (this.iterable && !_isClear) {
                spliceOne(this.items, this.items.indexOf(obj));
            }
            this._dropStream(changeTree, true);
            this.unmarkVisible(changeTree);
            return this;
        }

        const ref = changeTree.ref;
        const metadata: Metadata = ref.constructor[Symbol.metadata]; // ArraySchema/MapSchema do not have metadata

        const refId = changeTree.refId!;

        // Pre-insert any missing ancestors into view.changes so the Map's
        // iteration order stays topological — the entries we're about to
        // write (either on this obj, or on its parent collection below)
        // must come AFTER every ancestor in the chain on the wire.
        this._touchAncestorsOf(changeTree);

        const changes = this.entriesOf(refId);

        if (tag === DEFAULT_VIEW_TAG) {
            const wasVisible = this.isVisible(changeTree);
            this.unmarkVisible(changeTree); // only here: a tagged remove keeps the object visible
            if (this.iterable && !_isClear) spliceOne(this.items, this.items.indexOf(obj)); // clear() empties `items` wholesale

            // parent is collection (Map/Array)
            const parent = changeTree.parent;
            const viaCollection = parent && !Metadata.isValidInstance(parent) && changeTree.isFiltered;
            if (viaCollection) {
                // ArraySchema parents use identity keys (see `changes` field
                // docs); Map parents keep the (stable) journal index.
                const key = parentTree!.isArray
                    ? changeTree
                    : changeTree.parentIndex;
                // skip a Map child removed in an earlier tick (its DELETE shipped);
                // one replaced this tick still addresses its index
                if (
                    parentTree!.isArray ||
                    holdsKeyedIndex(parentTree!, key as number, changeTree) ||
                    parentTree!.getChange(key as number) === OPERATION.DELETE_AND_ADD
                ) {
                    const changes = this.entriesOf(parentTree!.refId!);
                    if (changes.get(key) === OPERATION.ADD) {
                        //
                        // SAME PATCH ADD + REMOVE:
                        // cancel the structure's pending ops and its descendants' —
                        // their introduction never reaches this client.
                        //
                        this._dropPendingEntries(changeTree);
                    }

                    // DELETE / DELETE BY REF ID
                    changes.set(key, OPERATION.DELETE);
                }

                // Remove child schema from visible set
                this._recursiveDeleteVisibleChangeTree(changeTree);

            } else {
                // delete all "tagged" properties.
                const indexes = metadata?.[$viewFieldIndexes];
                if (indexes !== undefined) {
                    for (let i = 0; i < indexes.length; i++) this._removeViewField(changeTree, changes, indexes[i]);
                }
            }

            if (wasVisible) this._unbindGated(changeTree, viaCollection ? parentTree : undefined); // after the branch above: it reads the pending ADD this drops

        } else {
            // delete only tagged properties. `$fieldIndexesByViewTag` is
            // keyed per-bit, so a combined tag iterates each set bit.
            const byTag = metadata?.[$fieldIndexesByViewTag];
            if (byTag !== undefined) {
                for (let bits = tag; bits > 0; bits &= bits - 1) {
                    const indexes = byTag[bits & -bits];
                    if (indexes === undefined) continue;
                    for (let i = 0; i < indexes.length; i++) this._removeViewField(changeTree, changes, indexes[i]);
                }
            }
        }

        // remove tag bits for this view
        if (tag === DEFAULT_VIEW_TAG) {
            this.removeAllTagsOnTree(changeTree);
        } else {
            this.removeTag(changeTree, tag);
        }

        return this;
    }

    has(obj: Ref) {
        return this.isVisible(viewTreeOf(obj));
    }

    hasTag(ob: Ref, tag: number = DEFAULT_VIEW_TAG) {
        return this.hasTagOnTree(viewTreeOf(ob), tag);
    }

    /**
     * Persistent subscription to a collection's contents. Unlike `add()`,
     * which is a one-shot bootstrap, `subscribe()` enrolls this view in
     * future content changes — every subsequent push / set / add to the
     * collection automatically flows to this view, and every removal
     * queues a DELETE op. Works on every collection type:
     *
     * - `ArraySchema` / `MapSchema` / `SetSchema` / `CollectionSchema`:
     *   new children are force-shipped immediately (equivalent to
     *   `view.add(child)` per item).
     * - `StreamSchema` (or `.stream()` maps/sets): new positions are
     *   enqueued into `_pendingByView` so the priority pass drains them
     *   respecting `maxPerTick`.
     *
     * On a streaming collection, pass a `priority` callback to order THIS
     * client's backlog. It receives only the element, so whatever the
     * client sorts by is captured in the closure — nothing is attached to
     * the view, and both the element and the captured entity stay typed:
     *
     * ```ts
     * onJoin(client) {
     *     const player = this.state.players.get(client.sessionId);
     *     client.view.subscribe(this.state.enemies, (enemy) =>
     *         -((enemy.x - player.x) ** 2 + (enemy.y - player.y) ** 2));
     * }
     * ```
     *
     * A per-view callback overrides the collection's declaration-scope
     * `.priority()` for this client only.
     *
     * Idempotent on re-subscribe: subscribing to an already-subscribed
     * collection is a no-op, EXCEPT that a supplied `priority` always
     * replaces the previous one — re-subscribe to retarget the ordering.
     * Omitting the argument leaves any existing callback in place; pass
     * `null` to drop it and fall back to the declaration-scope callback.
     */
    subscribe<V>(
        collection: StreamSchema<V> | MapSchema<V, any> | SetSchema<V> | CollectionSchema<V>,
        priority?: ((element: V) => number) | null,
    ): this;
    subscribe(collection: Ref): this;
    subscribe(collection: Ref, priority?: ((element: any) => number) | null): this {
        const tree: ChangeTree = viewTreeOf(collection);
        if (!tree) {
            console.warn(
                `StateView#subscribe(): expected a Schema collection, received ${describeArg(collection)}`,
            );
            return this;
        }
        if (this._root === undefined && tree.root !== undefined) {
            this._bindRoot(tree.root);
        }

        if (priority !== undefined) {
            if (!tree.isStreamCollection) {
                // Name the field rather than dumping the collection — a
                // populated MapSchema inspects into dozens of lines of
                // internals and buries the message.
                const kind = (collection as any)?.constructor?.name ?? "collection";
                const parent: any = tree.parent;
                if (parent === undefined) {
                    console.warn(
                        `StateView#subscribe(): \`priority\` ignored — this ${kind} is not ` +
                        `attached to a state yet, so it cannot be identified as a stream. ` +
                        `Subscribe after assigning it to the state.`,
                    );
                } else {
                    const field = parent?.constructor?.[Symbol.metadata]?.[tree.parentIndex]?.name;
                    const where = field ? `${parent.constructor.name}#${field}` : kind;
                    console.warn(
                        `StateView#subscribe(): \`priority\` ignored — ${where} is a ${kind}, ` +
                        `not a streaming collection. Declare the field with .stream() ` +
                        `(e.g. t.map(X).stream()) or use t.stream(X) to enable priority batching.`,
                    );
                }
            } else {
                // Set before the idempotency return below, so re-subscribing
                // is the documented way to retarget this view's ordering.
                const st = ensureStreamState(collection as unknown as Streamable);
                if (priority === null) {
                    st.priorityByView?.delete(this.id);
                } else {
                    (st.priorityByView ??= new Map()).set(this.id, priority);
                }
            }
        }

        if (this.isSubscribed(tree)) return this;

        // Introduce the collection like add() would: without the parent's
        // field ADD a `.view()` collection never reaches the client. Ancestors
        // first, so view.changes stays topological. Skips `items` on purpose.
        // Marks the collection and (non-stream) children visible.
        const introduced = tree.parent !== undefined && !this.isVisible(tree);
        if (introduced) {
            this.addParentOf(tree, DEFAULT_VIEW_TAG);
            this._add(collection, DEFAULT_VIEW_TAG, false, false);
        } else {
            // Its own ADD/DELETE ops must pass the view filter.
            this.markVisible(tree);
        }
        this._setSubscribed(tree);

        // Already-visible collection: walk current children and mark them
        // visible. We DO NOT force-seed through view.changes
        // — the encoder's natural emission paths handle it:
        //
        //   - `encodeAllView` (first-tick bootstrap): walks the tree
        //     structurally and emits every visible child.
        //   - Normal `encodeView` pass: walks `root.changes` and emits
        //     dirty children + parent collection's ADD ops.
        //
        // Seeding view.changes ourselves would cause duplicate emission,
        // fine for idempotent collections (Array/Map/Set dedup by index
        // or value), but breaks `CollectionSchema` which appends on
        // every decode-side ADD (no dedup).
        //
        // Streams are the exception — they bypass the recorder flow, so
        // subscription must enqueue positions into `_pendingByView`
        // where the priority pass drains them per `maxPerTick`.
        if (tree.isStreamCollection) {
            // (not the entries a per-element `add()` already delivered)
            tree.forEachChild((_child, index) => {
                this._queueStreamEntry(tree, index);
            });
        } else if (!introduced) {
            tree.forEachChild((child) => {
                this.grantVisible(child);
            });
        }

        return this;
    }

    /**
     * End a persistent subscription. Queues DELETE for every already-sent
     * child, hides it from this view, and clears any pending. After this
     * call, future content changes on the collection no longer auto-flow to
     * this view (though direct `view.add(element)` calls still work for
     * per-entity use). On a stream this also drops the view's `priority`
     * callback.
     */
    unsubscribe(collection: Ref): this {
        const tree: ChangeTree = viewTreeOf(collection);
        if (!tree) {
            console.warn(
                `StateView#unsubscribe(): expected a Schema collection, received ${describeArg(collection)}`,
            );
            return this;
        }
        if (!this.isSubscribed(tree)) return this;
        this._clearSubscribed(tree);

        const collectionRefId = tree.refId;

        if (tree.isStreamCollection) {
            // Streams: clear pending + DELETE and hide everything in sent.
            this._dropStream(tree, true);
        } else {
            // Non-streams: queue DELETE for every current child and
            // unmark it and its subtree, which leaves the client with it, so
            // subsequent mutations stop reaching this view. ArraySchema
            // children are keyed by identity (see `changes` field docs);
            // others by their stable index.
            const isArray = tree.isArray;
            tree.forEachChild((childTree, index) => {
                this.entriesOf(collectionRefId).set(isArray ? childTree : index, OPERATION.DELETE);
                this.unmarkVisible(childTree);
                this._recursiveDeleteVisibleChangeTree(childTree);
            });
        }

        // Unmark the collection itself so future ops don't emit to this
        // view (add() / subscribe() again re-marks it).
        this.unmarkVisible(tree);

        return this;
    }

    clear() {
        if (!this.iterable) {
            throw new Error("StateView#clear() is only available for iterable StateView's. Use StateView(iterable: true) constructor.");
        }

        for (let i = 0, l = this.items.length; i < l; i++) {
            this.remove(this.items[i], DEFAULT_VIEW_TAG, true);
        }

        // clear items array
        this.items.length = 0;
    }

    isChangeTreeVisible(changeTree: ChangeTree) {
        if (this.isVisible(changeTree)) return true;

        // The parent-visibility fallback handles child collections without
        // their own @view tag (see StateView.test.ts "should not be required
        // to manually call view.add() items to child arrays..."). The
        // `isVisibilitySharedWithParent` flag — precomputed at attach-time in
        // inheritedFlags.ts — short-circuits for the common case, and
        // the view's bit memoizes the grant, so the branch fires at most once
        // per (tree, view) pair.
        if (!changeTree.isVisibilitySharedWithParent || !this._parentGrantsVisibility(changeTree)) return false;
        this.grantVisible(changeTree);
        return true;
    }

    /**
     * Does a parent that `tree` shares visibility with make it visible to
     * this view? `isChangeTreeVisible`'s fallback, without memoizing the grant.
     *
     * Grant rules mirrored by `orGrantableViews` (inheritedFlags.ts),
     * `inheritedViews` (Encoder.ts) and `_introduce`: a grant added here must
     * be added there.
     */
    private _parentGrantsVisibility(tree: ChangeTree): boolean {
        if (this.isVisible(tree.parentTree)) return true; // the primary parent always grants
        // a shared instance's sharing parent can be any container: addParent promotes the last one to primary
        for (let e = tree.aux?.extraParents; e !== undefined; e = e.next) {
            if (e.tree.isFiltered && this.isVisible(e.tree)) return true; // public parents never share visibility downward
        }
        return false;
    }

    protected _recursiveDeleteVisibleChangeTree(changeTree: ChangeTree) {
        changeTree.forEachChild((childChangeTree) => {
            this._hide(childChangeTree);
            this._recursiveDeleteVisibleChangeTree(childChangeTree);
        });
    }

    /** Hide a descendant that `remove()` takes out with its owner. */
    private _hide(tree: ChangeTree): void {
        // (a stream may hold a backlog for a view that never saw it)
        if (tree.isStreamCollection) this._dropStream(tree, false);
        if (!this.isVisible(tree)) return;
        this.unmarkVisible(tree);
        this._unbindGated(tree);
    }

    /** Unbind `tree` from the `@view()` collections holding it, unless a sharing parent still shows it, as a full sync would. */
    private _unbindGated(tree: ChangeTree, bound?: ChangeTree): void {
        if (!(tree.isVisibilitySharedWithParent && this._parentGrantsVisibility(tree))) this._syncGatedEdges(tree, false, bound);
    }

    /**
     * Drop the pending `view.changes` entries of `tree` and every descendant.
     * Called when a same-patch pending ADD is cancelled: the subtree's
     * introduction never reaches this client, so its entries would emit
     * refIds the decoder cannot resolve ("refId" not found).
     */
    private _dropPendingEntries(tree: ChangeTree): void {
        this.changes.delete(tree.refId);
        tree.forEachChild((child) => this._dropPendingEntries(child));
    }

    /**
     * Queue DELETE for a @view field on `changes` and hide the field
     * value's subtree from this view. When the field's ADD is still
     * pending (same-patch add + remove), the value's introduction never
     * ships — its pending subtree entries are dropped along with it.
     */
    private _removeViewField(changeTree: ChangeTree, changes: Map<number | ChangeTree, OPERATION>, index: number): void {
        const wasPendingAdd = changes.get(index) === OPERATION.ADD;
        changes.set(index, OPERATION.DELETE);

        const value = fieldOf(changeTree.encDescriptor, changeTree.ref, changeTree, index);
        const valueTree: ChangeTree = viewTreeOf(value);
        if (valueTree) {
            this._hide(valueTree);
            this._recursiveDeleteVisibleChangeTree(valueTree);
            if (wasPendingAdd) {
                this._dropPendingEntries(valueTree);
            }
        }
    }
}
