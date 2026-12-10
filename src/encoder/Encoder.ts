import type { Schema } from "../Schema.js";
import { TypeContext } from "../types/TypeContext.js";
import { $childType, $getByIndex } from "../types/symbols.js";
import type { Iterator } from "../encoding/decode.js";
import { KIND_ARRAY, KIND_MAP, OPERATION, PROTOCOL_VERSION } from "../encoding/spec.js";
import { Reflection, populateReflection } from "../Reflection.js";
import { Metadata } from "../Metadata.js";
import { DEFAULT_VIEW_TAG } from "../annotations.js";
import { Root, type Streamable } from "./Root.js";
import type { StateView } from "./StateView.js";
import { IS_FILTERED, IS_NEW, type ChangeQueue, type ChangeTree, refTreeOf } from "./ChangeTree.js";
import type { SchemaChangeRecorder } from "./ChangeRecorder.js";
import { type KeyedRecorder, keyedValueAt } from "./KeyedRecorder.js";
import type { EncodeDescriptor } from "./EncodeDescriptor.js";
import { forEachLiveWithCtx } from "./changeTree/liveIteration.js";
import { adopt, ensureTracked, forEachChildWithCtx, setAdopting } from "./changeTree/treeAttachment.js";
import type { Decoder } from "../decoder/Decoder.js";
import { drainFilterRefresh, fieldPassesViews, grantableViews, orGrantableViews } from "./changeTree/inheritedFlags.js";
import { streamHasViewBacklog } from "./streaming.js";
import {
    MODE_DRAIN, MODE_PATCH, MODE_SNAPSHOT,
    closeChunk, emitLiveChunk, emitViewEntry, encodeKeyedOps, encodeKeyedOpsAt, encodeSchemaBits, encodeSchemaOps, encodeTreeOps,
    enterFrame, passFrame, releaseFrames, writeChunkHeader, type Frame,
    runEligible, runContinues, openRun, addRunMember, endRun,
} from "./EncodeOperation.js";

/** Largest size the overflow warning suggested, and the `BUFFER_SIZE` it was for. */
let warnedSize = 0;
let warnedFor = 0;

/** An encoder's first buffer: most rooms never need the whole `BUFFER_SIZE`, and a server may hold thousands of them. */
const INITIAL_BUFFER_SIZE = 1024;

/**
 * Grow an encoder's output buffer to 1.5× the `usedOffset` bytes the
 * overflowed pass measured (it keeps counting past the end, so one grow
 * fits). The headroom matters: every grow re-encodes the pass, and a state
 * that keeps growing would otherwise pay that at each step. Up to
 * `BUFFER_SIZE` the buffer grows quietly; past it, in `BUFFER_SIZE` steps,
 * warning only when a larger size than already suggested is needed.
 */
function growSharedBuffer(owner: { sharedBuffer: Uint8Array }, buffer: Uint8Array, usedOffset: number): Uint8Array {
    const configured = Encoder.BUFFER_SIZE;
    let newSize: number;
    if (usedOffset <= configured) {
        newSize = Math.min(configured, Math.max(buffer.byteLength * 2, Math.ceil(usedOffset * 1.5 / 1024) * 1024));
    } else {
        newSize = Math.ceil(usedOffset * 1.5 / configured) * configured;
        if (newSize > warnedSize || warnedFor !== configured) {
            warnedSize = newSize;
            warnedFor = configured;
            console.warn(`@colyseus/schema buffer overflow. Encoded state is higher than default BUFFER_SIZE. Use the following to increase default BUFFER_SIZE:

    import { Encoder } from "@colyseus/schema";
    Encoder.BUFFER_SIZE = ${Math.round(newSize / 1024)} * 1024; // ${Math.round(newSize / 1024)} KB
`);
        }
    }

    const newBuffer = new Uint8Array(newSize);
    newBuffer.set(buffer);

    if (buffer === owner.sharedBuffer) {
        owner.sharedBuffer = newBuffer;
    }

    return newBuffer;
}

/**
 * Fan-out of a primitive-element collection (eager — see `_sharesEligible`
 * in inheritedFlags.ts): its own bits, plus each dirty sharing parent's
 * grantable ones — a view pass may grant that parent before reaching `tree`,
 * and `StateView#grantVisible` then marks `tree` too.
 */
function inheritedViews(tree: ChangeTree, out: number[], visited: ChangeTree[]): number[] | undefined {
    const primary = tree.parentTree;
    const viaPrimary = primary !== undefined && grantsMidPass(primary, tree._parentIndex!);
    let viaExtra = false;
    for (let e = tree.aux?.extraParents; e !== undefined && !viaExtra; e = e.next) viaExtra = grantsMidPass(e.tree, e.index);
    if (!viaPrimary && !viaExtra) return tree.visibleViews;
    grantableViews(tree, out, visited); // just its own bits: `tree` doesn't share
    if (viaPrimary) orGrantableViews(primary, out, visited);
    if (viaExtra) {
        for (let e = tree.aux!.extraParents; e !== undefined; e = e.next) {
            if (grantsMidPass(e.tree, e.index)) orGrantableViews(e.tree, out, visited);
        }
    }
    while (visited.length !== 0) visited.pop();
    return out;
}

/** A dirty Schema that may be granted mid-pass, through a field that passes its views to the child. */
function grantsMidPass(parent: ChangeTree, index: number): boolean {
    return parent.isVisibilitySharedWithParent && parent.has() && fieldPassesViews(parent, index);
}

/**
 * The first entry `tree` touched this tick shares the collection's
 * visibility (an untagged or `@view(N)` collection): every viewer then sees
 * every op, and routing them would only duplicate the fan-out.
 */
function entriesShareVisibility(tree: ChangeTree, rec: KeyedRecorder): boolean {
    for (let k = 0, n = rec.count; k < n; k++) {
        const child = refTreeOf(keyedValueAt(tree.ref, rec, rec.order[k]));
        if (child !== undefined) return child.isVisibilitySharedWithParent;
    }
    return false;
}

/**
 * Wire-format encoder.
 *
 * - `encodeAll` / `encodeAllView`: full sync — one nested root chunk with
 *   fresh instances inlined as bodies.
 * - `encode` / `encodeView`: per-tick patch — one chunk per dirty tree
 *   (`uvarint(refId) uvarint(len) ops`), fresh instances inlined as bodies
 *   of the parent's ADD.
 * - `encodeUnreliable` / `encodeUnreliableView`: the `@unreliable` channel.
 * - The view variants return `[shared, viewSlice]` — two views into the
 *   shared buffer, no per-client concat; `Encoder.concat` joins them for
 *   single-buffer transports.
 */
const EMPTY_SLICE = new Uint8Array(0);

// One buffer for every reflection handshake in the process (the payload is
// copied out): a room with a large `Encoder.BUFFER_SIZE` must not allocate
// that much per client join. `encodeAll` grows it if a schema's reflection is
// larger, and the grown buffer is kept.
let reflectionBuffer: Uint8Array | undefined;

export class Encoder<T extends Schema = any> {
    /**
     * Size a shared output buffer may reach without a warning. Buffers
     * start small and grow on overflow; past this size the encoder still
     * grows, and warns with a higher value to set (again only when a
     * later overflow needs more), so the default just needs to
     * comfortably cover typical room state.
     * Raise per app via `Encoder.BUFFER_SIZE = N * 1024` before
     * constructing any Encoder.
     */
    static BUFFER_SIZE = 16384; // a literal (16 KB): esbuild keeps the class over `16 * 1024`
    sharedBuffer: Uint8Array;

    context: TypeContext;
    state: T;
    root: Root;

    /** Per-pass stamps written into `ChangeTree._fullSyncGen`. */
    private _gen = 0;

    // per-tick filtered pass (encodeView): trees with filtered dirty state + chunk cache
    private _tickPrepared = false;
    private _filteredDirty: ChangeTree[] = [];
    private _cacheable: boolean[] = [];
    /**
     * Cross-view chunk cache: per tree (index into `_filteredDirty`) a chain
     * of entries, one per tag key encoded this tick — views that hold
     * different custom tags on the same tree produce different chunks, and
     * each must be replayable by the next view with that key. Chains live in
     * the flat `_cacheEntry*` arrays (allocation-free, reset per tick).
     */
    private _cacheHead: number[] = [];
    private _cacheEntryKey: number[] = [];
    private _cacheEntryStart: number[] = [];
    private _cacheEntryEnd: number[] = [];
    private _cacheEntryNext: number[] = [];
    private _cacheEntryLen = 0;
    private _scratch: Uint8Array = EMPTY_SLICE; // grows on first use: only rooms with several views cache chunks
    private _scratchOffset = 0;
    /**
     * Per-view work lists, keyed by `view.id`: indexes into `_filteredDirty`
     * of the trees whose visibility bit that view holds — or, for a tree
     * sharing its parent's visibility, could be granted it on first check
     * (`orGrantableViews`). Built once per tick in `_prepareTick` by fanning
     * each dirty tree out over its bitmap, so a view's pass costs O(its
     * visible dirty trees) instead of O(all filtered dirty trees). A
     * snapshot: bits set after it (a `view.add` between `encodeView` calls)
     * reach the client through `view.changes`, never through these lists.
     */
    private _viewDirty: number[][] = [];
    /**
     * Per-view routed keyed ops, keyed by `view.id`: `(tree index, entry)`
     * pairs in tree then record order, for the filtered keyed collections
     * marked in `_routedOps`. Each op goes only to the views that can see its
     * child (`_routeKeyedOps`), so a view walks its own ops, not the room's.
     */
    private _viewOps: number[][] = [];
    private _routedOps: boolean[] = [];
    /** Scratch for `_prepareTick`: one shared-visibility tree's grantable view bits, and its walk's visited set. */
    private _grantableViews: number[] = [];
    private _grantVisited: ChangeTree[] = [];
    /** Scratch: the current view's filtered work list (indexes into `_filteredDirty`). */
    private _viewSeq: number[] = [];
    /**
     * Live lengths of the scratch arrays above. They are never truncated with
     * `length = 0`: V8 drops the backing store on that and every push then
     * regrows it — one allocation chain per view per tick.
     */
    private _filteredDirtyLen = 0;
    private _viewDirtyLen: number[] = [];
    private _viewOpsLen: number[] = [];

    /**
     * @param bufferSize initial size of this encoder's shared output
     * buffer. It starts small and grows with what the state needs, so
     * `Encoder.BUFFER_SIZE` is paid only by the rooms that fill it.
     */
    constructor(state: T, root?: Root, bufferSize: number = Math.min(Encoder.BUFFER_SIZE, INITIAL_BUFFER_SIZE)) {
        this.sharedBuffer = new Uint8Array(bufferSize);
        // Use .cache() here to avoid re-creating a new context for every new room instance.
        this.context = root?.types ?? TypeContext.cache(state.constructor as typeof Schema);
        this.root = root ?? new Root(this.context);
        this.setState(state);
    }

    /**
     * Take over a decoded state as its new authority (host migration in a
     * relayed setup): the state keeps the refIds, type ids and array
     * revisions it was decoded with, so clients that decoded the same stream
     * keep their decoders and apply this encoder's patches directly.
     *
     * Nothing is re-sent: the first `encode()` carries only changes made
     * after the takeover. New refs are numbered past every refId the decoder
     * has seen. A client that may have missed part of the old stream should
     * apply this encoder's `encodeAll()` through `Decoder.decodeResync`.
     *
     * The decoder can't decode into the state afterwards. Requires every
     * client to have decoded the same, unfiltered stream: refIds of
     * instances hidden from this decoder by `@view()` may be handed out again.
     */
    static fromDecoder<T extends Schema>(decoder: Decoder<T>, bufferSize?: number): Encoder<T> {
        setAdopting(decoder.root);
        try {
            return new Encoder(decoder.state, new Root(decoder.context, decoder.root.getNextUniqueId()), bufferSize);
        } finally {
            setAdopting(undefined);
        }
    }

    protected setState(state: T) {
        this.state = state;
        const tree: any = ensureTracked(refTreeOf(state));
        if (tree.root === undefined && tree.refId !== undefined) {
            // a decoded state's root: keep its id on a takeover, else allocate our own
            if (!adopt(tree, tree.refId)) {
                tree.refId = undefined;
                tree.needsRestage = true;
            }
            if (tree.decodeInfo !== undefined) tree.decodeInfo = undefined; // a later decode into it hits the relay guard
        }
        tree.setRoot(this.root);
    }

    /**
     * `Reflection.encode(encoder)`: `uvarint(PROTOCOL_VERSION)` followed by the
     * `Reflection` schema encoded with the codec itself (nested Schema + array
     * + optional field — a self-hosting fixture).
     *
     * Named by `$encodeReflection`'s value: esbuild keeps an unused class with
     * a computed key that isn't a literal.
     */
    "~encodeReflection"(): Uint8Array {
        const reflection = new Reflection();
        const reflectionEncoder = new Encoder(reflection, undefined, 0);
        reflectionEncoder.sharedBuffer = (reflectionBuffer ??= new Uint8Array(64 * 1024));
        populateReflection(reflection, this.context, this.state.constructor as typeof Schema);
        const encoded = reflectionEncoder.encodeAll();
        reflectionBuffer = reflectionEncoder.sharedBuffer;
        const out = new Uint8Array(1 + encoded.byteLength);
        out[0] = PROTOCOL_VERSION;
        out.set(encoded, 1);
        return out;
    }

    private _beginPass(buffer: Uint8Array, it: Iterator, view: StateView | undefined, emitFiltered: boolean, mode: number): Frame {
        // Settle any pending per-edge filter re-derivations before routing
        // fields to channels (see inheritedFlags.drainFilterRefresh).
        if (this.root.pendingFilterRefresh.length > 0) drainFilterRefresh(this.root);
        const f = passFrame();
        f.context = this.context;
        f.buffer = buffer;
        f.it = it;
        f.capacity = buffer.byteLength;
        f.view = view;
        f.hasView = view !== undefined;
        f.emitFiltered = emitFiltered;
        f.mode = mode;
        f.genA = ++this._gen;
        f.genB = ++this._gen;
        f.prevRefId = -1; // first chunk of this slice carries an absolute refId
        return f;
    }

    // ── snapshot ────────────────────────────────────────────────────────

    encodeAll(it: Iterator = { offset: 0 }, buffer: Uint8Array = this.sharedBuffer): Uint8Array {
        const initialOffset = it.offset;
        const f = this._beginPass(buffer, it, undefined, false, MODE_SNAPSHOT);
        const rootTree = refTreeOf(this.state);
        rootTree._fullSyncGen = f.genB;
        enterFrame(f, rootTree);
        emitLiveChunk(f, forEachLiveWithCtx);
        closeChunk(f);

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = initialOffset;
            return this.encodeAll(it, buffer);
        }
        // `Reflection.encode` builds a throwaway encoder that never discards:
        // drop the frame pool's tree references here as well.
        releaseFrames();
        return buffer.subarray(0, it.offset); // from 0: keeps a caller-written prefix (protocol byte)
    }

    /** View region of a full sync: filtered fields / trees visible to `view`. */
    encodeAllView(view: StateView, sharedOffset: number, it: Iterator, buffer: Uint8Array = this.sharedBuffer): [Uint8Array, Uint8Array] {
        const viewOffset = it.offset;
        const f = this._beginPass(buffer, it, view, true, MODE_SNAPSHOT);
        walkView(f, refTreeOf(this.state));

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = viewOffset;
            return this.encodeAllView(view, sharedOffset, it, buffer);
        }
        releaseFrames();
        // The snapshot carries everything queued for a view nobody has seen
        // yet; draining it again would resend the whole view in the next patch.
        if (!view.encoded) {
            view.encoded = true;
            view.changes.clear();
        }
        return [buffer.subarray(0, sharedOffset), buffer.subarray(viewOffset, it.offset)];
    }

    // ── patch ───────────────────────────────────────────────────────────

    /** Shared (unfiltered) per-tick patch. Carries no stream content: that goes out per view, in `encodeView`. */
    encode(it: Iterator = { offset: 0 }, buffer: Uint8Array = this.sharedBuffer): Uint8Array {
        const initialOffset = it.offset;
        const f = this._beginPass(buffer, it, undefined, false, MODE_PATCH);
        encodeQueue(f, this.root.changes);

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = initialOffset;
            return this.encode(it, buffer);
        }
        return buffer.subarray(0, it.offset); // from 0: keeps a caller-written prefix (protocol byte)
    }

    /**
     * Per-view patch: the stream priority pass, the `view.changes` drain
     * (visibility bootstrap, with inline bodies for newly-visible subtrees)
     * and the tick's filtered ops visible to this view. Returns the shared
     * slice and the view slice.
     */
    encodeView(view: StateView, sharedOffset: number, it: Iterator, buffer: Uint8Array = this.sharedBuffer): [Uint8Array, Uint8Array] {
        // Runs once, BEFORE the (overflow-recursive) body: it moves stream
        // positions from pending to sent, which must not happen twice.
        this._emitStreamPriority(view);
        return this._encodeViewBody(view, sharedOffset, it, buffer);
    }

    private _encodeViewBody(view: StateView, sharedOffset: number, it: Iterator, buffer: Uint8Array): [Uint8Array, Uint8Array] {
        const viewOffset = it.offset;
        view.encoded = true;

        // Idle view: nothing queued for it and none of its visible trees are
        // dirty. Skip the pass setup and the per-view slice allocation — with
        // hundreds of clients most views are idle on most ticks.
        if (view.changes.size === 0) {
            if (!this._tickPrepared) this._prepareTick();
            if ((this._viewDirtyLen[view.id] | 0) === 0) {
                return [this._sharedSlice(buffer, sharedOffset), EMPTY_SLICE];
            }
        }

        const f = this._beginPass(buffer, it, view, true, MODE_DRAIN);
        const root = this.root;

        // 1. view.changes drain — Map insertion order is topological
        for (const [refId, entry] of view.changes) {
            const tree: ChangeTree | undefined = root.changeTrees.get(refId);
            if (tree === undefined) {
                view.changes.delete(refId); // detached instance
                continue;
            }
            if (entry.size === 0) continue;
            const stamp = tree._fullSyncGen;
            if (stamp === f.genA || stamp === f.genB) continue; // inlined already
            enterFrame(f, tree);
            emitViewEntry(f, entry, forEachLiveWithCtx);
            closeChunk(f);
        }

        // 2. per-tick filtered ops for this view (runs, the cross-view chunk
        //    cache); its own method keeps both functions small enough for
        //    TurboFan to optimize well
        f.mode = MODE_PATCH;
        if (!this._tickPrepared) this._prepareTick();
        this._emitViewTrees(f, view, buffer, it);

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = viewOffset;
            return this._encodeViewBody(view, sharedOffset, it, buffer);
        }

        view.changes.clear();
        return [this._sharedSlice(buffer, sharedOffset), buffer.subarray(viewOffset, it.offset)];
    }

    /**
     * Phase 2 of a view pass: this view's dirty filtered trees — same-shape
     * runs, the cross-view chunk cache, plain chunks. Separate from
     * `_encodeViewBody` on purpose: one big function optimizes worse
     * (bench/realworld-results.md, x9).
     */
    private _emitViewTrees(f: Frame, view: StateView, buffer: Uint8Array, it: Iterator): void {
        const root = this.root;
        const useCache = root.activeViews.size > 1;
        const trees = this._filteredDirty;
        // This view's work list (ascending), filtered down to visible,
        // not-yet-emitted trees. Materialized so the run detection below can
        // look ahead.
        const seq = this._viewSeq;
        let seqLen = 0;
        const own = this._viewDirty[view.id];
        const ownLen = this._viewDirtyLen[view.id] | 0; // non-zero only where `own` exists
        for (let a = 0; a < ownLen; a++) {
            const i = own[a];
            const tree = trees[i];
            if (tree._fullSyncGen !== f.genB && view.isChangeTreeVisible(tree)) seq[seqLen++] = i;
        }
        const ops = this._viewOps[view.id];
        const opsLen = this._viewOpsLen[view.id] | 0;
        let opPos = 0;

        const runs = _runs;
        if (runs.open !== 0) runs.clear(); // (a pass that threw: see `encodeQueue`)
        for (let s = 0; s < seqLen; s++) {
            const i = seq[s];
            const tree = trees[i];

            // same-shape run (a lone tree with no bucket open skips even the
            // eligibility check); opening a bucket is out of line
            // (`viewRunOpen`) so this function stays small enough to
            // optimize well
            if (tree.dirtyLow !== 0 && (runs.open !== 0 || s + 1 < seqLen)) {
                const taken = viewRun(f, trees, seq, s, seqLen);
                if (taken >= 0) {
                    s += taken;
                    continue;
                }
            }

            const cacheable = useCache && this._cacheable[i];
            let key = -1;
            if (cacheable) {
                key = tagKey(view, tree);
                let e = this._cacheHead[i];
                while (e !== -1 && this._cacheEntryKey[e] !== key) e = this._cacheEntryNext[e];
                if (e !== -1) {
                    // cached = length byte(s) + body; the refId header is a
                    // delta against THIS view's previous chunk, so it is
                    // rewritten per view
                    const start = this._cacheEntryStart[e];
                    const len = this._cacheEntryEnd[e] - start;
                    if (len > 0) {
                        writeChunkHeader(f, tree.refId);
                        if (it.offset + len <= buffer.byteLength) {
                            copyBytes(this._scratch, start, buffer, it.offset, len);
                        }
                        it.offset += len;
                    }
                    continue;
                }
            }

            if (tree.isNew) tree._fullSyncGen = f.genB;
            enterFrame(f, tree);
            if (this._routedOps[i]) {
                // this view's routed ops of tree i: skip pairs of trees it didn't emit
                while (opPos < opsLen && ops[opPos] < i) opPos += 2;
                let end = opPos;
                while (end < opsLen && ops[end] === i) end += 2;
                encodeKeyedOpsAt(f, ops, opPos, end);
                opPos = end;
            } else {
                encodeTreeOps(f);
            }
            const lenPos = f.lenPos; // -1 when nothing passed the gate (no chunk opened)
            closeChunk(f);

            if (cacheable && it.offset <= buffer.byteLength) {
                this._cacheChunk(i, key, buffer, (lenPos === -1) ? it.offset : lenPos, it.offset);
            }
        }
        if (runs.open !== 0) flushRuns(f);
    }

    /** The tick's shared slice, one Uint8Array view reused by every client (read-only for the transport). */
    private _sharedSlice(buffer: Uint8Array, sharedOffset: number): Uint8Array {
        let slice = this._sharedSliceCache;
        if (slice === undefined || slice.buffer !== buffer.buffer || slice.byteOffset !== buffer.byteOffset || slice.byteLength !== sharedOffset) {
            slice = this._sharedSliceCache = buffer.subarray(0, sharedOffset);
        }
        return slice;
    }
    private _sharedSliceCache: Uint8Array | undefined = undefined;

    /** Collect the tick's trees with filtered dirty state, once per tick. */
    private _prepareTick(): void {
        const trees = this._filteredDirty;
        const cacheable = this._cacheable;
        const cacheHead = this._cacheHead;
        const prevLen = this._filteredDirtyLen;
        let n = 0;
        this._scratchOffset = 0;
        this._cacheEntryLen = 0;
        const viewDirty = this._viewDirty;
        const viewDirtyLen = this._viewDirtyLen;
        for (let k = 0; k < viewDirtyLen.length; k++) {
            trimWorkList(viewDirty[k], viewDirtyLen[k]);
            viewDirtyLen[k] = 0;
        }
        const viewOps = this._viewOps;
        const viewOpsLen = this._viewOpsLen;
        for (let k = 0; k < viewOpsLen.length; k++) {
            trimWorkList(viewOps[k], viewOpsLen[k]);
            viewOpsLen[k] = 0;
        }
        const routedOps = this._routedOps;
        const grantable = this._grantableViews;
        const visited = this._grantVisited;

        const queue = this.root.changes;
        const queued = queue.dense();
        for (let q = 0; q < queue.length; q++) {
            const tree = queued[q];
            if (!tree.has()) continue;
            const desc = tree.encDescriptor;
            let include = tree.isFiltered;
            let canCache = false;
            if (!include && tree._isSchema && desc.hasAnyView) {
                include = (tree.dirtyLow & desc.filterBitmask) !== 0
                    || (tree.dirtyHigh !== 0 && desc.hasTagAbove32);
            }
            if (!include) continue;
            let routed = false;
            if (tree._isSchema) {
                // pure-primitive chunk → a function of (tree, view's custom tags); safe to memcpy
                canCache = (tree.dirtyLow & desc.refTypeBitmask) === 0 && (tree.dirtyHigh === 0 || !desc.hasRefFieldAbove32);
            } else {
                // primitive-child collections carry no per-element visibility
                canCache = typeof (tree.ref as any)[$childType] === "string";
                // not streams: `_emitStreamPriority` grants element visibility per view, after this snapshot
                routed = !canCache && desc.routable && !tree.isStreamCollection
                    && !entriesShareVisibility(tree, tree.rec as KeyedRecorder);
            }
            const i = n++;
            trees[i] = tree;
            cacheable[i] = canCache;
            cacheHead[i] = -1;
            routedOps[i] = routed;
            if (routed) {
                // only views with a routed op visit the tree — unless all must: a new tree's pass stamp, a CLEAR
                const onlyRouted = !tree.isNew && !(tree.rec as KeyedRecorder).cleared;
                this._routeKeyedOps(tree, i, onlyRouted);
                if (onlyRouted) continue;
            }

            // fan out to the views that hold this tree's visibility bit (or could be granted it; each view re-checks)
            const vv = tree.isVisibilitySharedWithParent ? grantableViews(tree, grantable, visited)
                : (canCache && !tree._isSchema) ? inheritedViews(tree, grantable, visited)
                : tree.visibleViews;
            if (vv !== undefined) {
                for (let s = 0; s < vv.length; s++) {
                    let w = vv[s] | 0; // a hole reads as undefined
                    while (w !== 0) {
                        const bit = w & -w;
                        w ^= bit;
                        const id = (s << 5) + (31 - Math.clz32(bit));
                        let list = viewDirty[id];
                        if (list === undefined) { list = viewDirty[id] = []; viewDirtyLen[id] = 0; }
                        list[viewDirtyLen[id]++] = i;
                    }
                }
            }
        }
        // drop stale tree references past this tick's count (no truncation: keeps the backing store)
        for (let k = n; k < prevLen; k++) trees[k] = undefined!;
        this._filteredDirtyLen = n;
        this._tickPrepared = true;
    }

    /**
     * Route each op of keyed collection `i` to the views that can see its
     * child, as `(i, entry)` pairs on `_viewOps`: `~index` when the child's
     * own bit decides (all the stock filter would re-read), `index` when a
     * shared child may be granted visibility mid-pass and must be filtered.
     * `addTree`: also list `i` for each view that gets an op.
     */
    private _routeKeyedOps(tree: ChangeTree, i: number, addTree: boolean): void {
        const rec = tree.rec as KeyedRecorder;
        const ref = tree.ref;
        const order = rec.order;
        const viewOps = this._viewOps;
        const viewOpsLen = this._viewOpsLen;
        const viewDirty = this._viewDirty;
        const viewDirtyLen = this._viewDirtyLen;
        for (let k = 0, count = rec.count; k < count; k++) {
            const index = order[k];
            const child = refTreeOf(keyedValueAt(ref, rec, index));
            if (child === undefined) continue; // no view's filter passes it
            const shared = child.isVisibilitySharedWithParent;
            const vv = shared ? grantableViews(child, this._grantableViews, this._grantVisited) : child.visibleViews;
            if (vv === undefined) continue;
            const entry = shared ? index : ~index;
            for (let s = 0; s < vv.length; s++) {
                let w = vv[s] | 0; // a hole reads as undefined
                while (w !== 0) {
                    const bit = w & -w;
                    w ^= bit;
                    const id = (s << 5) + (31 - Math.clz32(bit));
                    let list = viewOps[id];
                    if (list === undefined) { list = viewOps[id] = []; viewOpsLen[id] = 0; }
                    const at = viewOpsLen[id];
                    if (addTree && (at === 0 || list[at - 2] !== i)) {
                        let trees = viewDirty[id];
                        if (trees === undefined) { trees = viewDirty[id] = []; viewDirtyLen[id] = 0; }
                        trees[viewDirtyLen[id]++] = i;
                    }
                    list[at] = i;
                    list[at + 1] = entry;
                    viewOpsLen[id] = at + 2;
                }
            }
        }
    }

    private _cacheChunk(i: number, key: number, buffer: Uint8Array, start: number, end: number): void {
        const len = end - start;
        if (this._scratchOffset + len > this._scratch.byteLength) {
            const grown = new Uint8Array(Math.max(256, this._scratch.byteLength * 2, this._scratchOffset + len));
            grown.set(this._scratch.subarray(0, this._scratchOffset));
            this._scratch = grown;
        }
        copyBytes(buffer, start, this._scratch, this._scratchOffset, len);
        // prepend to the tree's chain
        const e = this._cacheEntryLen++;
        this._cacheEntryKey[e] = key;
        this._cacheEntryStart[e] = this._scratchOffset;
        this._cacheEntryEnd[e] = this._scratchOffset + len;
        this._cacheEntryNext[e] = this._cacheHead[i];
        this._cacheHead[i] = e;
        this._scratchOffset += len;
    }

    // ── unreliable channel ──────────────────────────────────────────────

    /**
     * Per-tick encode of the UNRELIABLE channel. Walks `root.unreliableChanges`
     * and emits each tree's `unreliableRecorder`. Safe to call at a different
     * cadence than `encode()` (e.g. 60Hz vs 20Hz) — the two channels are
     * fully independent.
     */
    encodeUnreliable(it: Iterator = { offset: 0 }, buffer: Uint8Array = this.sharedBuffer): Uint8Array {
        const initialOffset = it.offset;
        const f = this._beginPass(buffer, it, undefined, false, MODE_PATCH);
        this._encodeUnreliableQueue(f);

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = initialOffset;
            return this.encodeUnreliable(it, buffer);
        }
        return buffer.subarray(0, it.offset); // from 0: keeps a caller-written prefix (protocol byte)
    }

    /**
     * Per-view unreliable encode: only filtered `@unreliable` fields visible
     * to this view. No `view.changes` drain — those belong to the reliable
     * channel's bootstrap.
     */
    encodeUnreliableView(view: StateView, sharedOffset: number, it: Iterator, buffer: Uint8Array = this.sharedBuffer): [Uint8Array, Uint8Array] {
        const viewOffset = it.offset;
        const f = this._beginPass(buffer, it, view, true, MODE_PATCH);
        this._encodeUnreliableQueue(f);

        if (it.offset > buffer.byteLength) {
            buffer = this._resizeBuffer(buffer, it.offset);
            it.offset = viewOffset;
            return this.encodeUnreliableView(view, sharedOffset, it, buffer);
        }
        return [buffer.subarray(0, sharedOffset), buffer.subarray(viewOffset, it.offset)];
    }

    private _encodeUnreliableQueue(f: Frame): void {
        const queue = this.root.unreliableChanges;
        const queued = queue.dense();
        for (let q = 0; q < queue.length; q++) {
            const tree = queued[q];
            const rec = tree.unreliableRecorder as SchemaChangeRecorder | undefined;
            if (rec === undefined || !rec.has()) continue;
            if (f.hasView && !f.view!.isChangeTreeVisible(tree)) continue;
            enterFrame(f, tree);
            encodeSchemaBits(f, rec.dirtyLow, rec.dirtyHigh, rec.ops);
            closeChunk(f);
        }
    }

    // ── streams ─────────────────────────────────────────────────────────

    /**
     * Walk every registered stream, pick up to `maxPerTick` positions from
     * this view's pending backlog (priority-sorted when the view supplies a
     * priority callback), and hand each element to `view.add()`.
     * `view.add()` seeds `view.changes` so the subsequent drain emits both
     * the stream-link (position → refId) and the element's field data.
     *
     * Runs at the very top of `encodeView`, BEFORE the drain loop.
     */
    private _emitStreamPriority(view: StateView): void {
        const streams = this.root.streamTrees;
        if (streams.size === 0) return;

        const viewId = view.id;

        for (const stream of streams) {
            const s: any = stream;
            const st = s._stream!;
            const pending: Set<number> | undefined = st.pendingByView.get(viewId);
            if (pending === undefined || pending.size === 0) continue;

            // A per-view callback (registered by `subscribe(coll, fn)`) wins
            // over the declaration-scope one.
            const perView = st.priorityByView?.get(viewId);
            const usePerView = perView !== undefined;
            const priority = st.priority;
            const max = st.maxPerTick;

            // Select the `max` highest-priority candidates with a bounded
            // top-`max` window (n callback invocations, no sort).
            const positions: number[] = [];
            const stale: number[] = [];

            if (usePerView || priority !== undefined) {
                const bestPos: number[] = [];
                const bestScore: number[] = [];
                let filled = 0;

                for (const pos of pending) {
                    const element = s[$getByIndex](pos);
                    if (element === undefined) {
                        stale.push(pos);
                        continue;
                    }

                    const score = usePerView
                        ? perView!(element)
                        : priority!(view, element);

                    if (filled < max) {
                        let j = filled++;
                        while (j > 0 && bestScore[j - 1] < score) {
                            bestScore[j] = bestScore[j - 1];
                            bestPos[j] = bestPos[j - 1];
                            j--;
                        }
                        bestScore[j] = score;
                        bestPos[j] = pos;

                    } else if (score > bestScore[max - 1]) {
                        let j = max - 1;
                        while (j > 0 && bestScore[j - 1] < score) {
                            bestScore[j] = bestScore[j - 1];
                            bestPos[j] = bestPos[j - 1];
                            j--;
                        }
                        bestScore[j] = score;
                        bestPos[j] = pos;
                    }
                }

                for (let i = 0; i < filled; i++) positions.push(bestPos[i]);

            } else {
                // FIFO — take the head of the backlog, no scoring needed.
                for (const pos of pending) {
                    if (positions.length >= max) break;
                    positions.push(pos);
                }
            }

            for (const pos of stale) pending.delete(pos);

            let sent: Set<number> | undefined = st.sentByView.get(viewId);
            if (sent === undefined) {
                sent = new Set();
                st.sentByView.set(viewId, sent);
            }

            for (let i = 0, count = positions.length; i < count; i++) {
                const pos = positions[i];
                const element = s[$getByIndex](pos);
                if (element === undefined) {
                    pending.delete(pos);
                    continue;
                }
                const elTree = refTreeOf(element);
                if (elTree !== undefined) {
                    // Reveals the element and binds it at `pos`, through view.changes.
                    const held = view._deliverStreamEntry(refTreeOf(s), pos, element, elTree);
                    // Force-seed element fields even when the reveal skipped the
                    // live walk (a new element: this tick's work lists may have
                    // been built before the view could see it). `view.changes`
                    // is drained without a per-field check, so the `@view(tag)`
                    // fields the view holds no tag for stay out here.
                    // `@unreliable` fields ship on the unreliable channel.
                    const elChanges = view.entriesOf(elTree.refId);
                    const elDesc = elTree.encDescriptor;
                    const elMetadata = elDesc.metadata;
                    const elTags = elDesc.tags;
                    elTree.forEachLive((index: number) => {
                        const fieldTag = elTags[index];
                        if (fieldTag !== undefined && fieldTag !== DEFAULT_VIEW_TAG && (fieldTag & held) === 0) return;
                        if (Metadata.hasUnreliableAtIndex(elMetadata, index)) return;
                        elChanges.set(index, OPERATION.ADD);
                    });
                }
                pending.delete(pos);
                sent.add(pos);
            }
        }
    }

    // ── lifecycle ───────────────────────────────────────────────────────

    discardChanges(): void {
        this.root.encodeEpoch++;
        this.root.changes.drain();
        this._tickPrepared = false;
        releaseFrames(); // here, not per pass: a call in `encode()` costs inlining budget on the hot chain
    }

    discardUnreliableChanges(): void {
        this.root.unreliableChanges.drain();
    }

    /**
     * True when the next `encode()` / `encodeView()` has something to send,
     * including a stream backlog still draining under `maxPerTick` while
     * the rest of the state is idle.
     */
    get hasChanges(): boolean {
        const root = this.root;
        return root.changes.size !== 0 || (root.streamTrees.size !== 0 && this._hasStreamBacklog());
    }

    private _hasStreamBacklog(): boolean {
        const root = this.root;
        if (root.activeViews.size === 0) return false; // a backlog is always some view's
        for (const stream of root.streamTrees) {
            if (streamHasViewBacklog(stream, root)) return true;
        }
        return false;
    }

    get hasUnreliableChanges(): boolean {
        return this.root.unreliableChanges.size !== 0;
    }

    /** Join the `[shared, view]` pair into one buffer (tests / single-buffer transports). */
    static concat(parts: Uint8Array[]): Uint8Array {
        let total = 0;
        for (const p of parts) total += p.byteLength;
        const out = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) { out.set(p, offset); offset += p.byteLength; }
        return out;
    }

    private _resizeBuffer(buffer: Uint8Array, usedOffset: number): Uint8Array {
        return growSharedBuffer(this, buffer, usedOffset);
    }
}

/**
 * Tuning, not wire format.
 *
 * `RUN_DIRECT`: adjacent trees of one shape, this many or more, go straight
 * into the buffer as a run of their own; fewer wait in the shape's bucket
 * for the others of the pass. (Over a block this long a run's header is a
 * fraction of a byte per member, and writing it in place skips the bucket.)
 *
 * `RUN_PEEK`: with no more trees than this left in the pass, a tree looks
 * through them before it opens a bucket, and stays where it is when none can
 * join it. It keeps a small tick in change order, and the look-ahead short:
 * further from the end of a pass a tree opens its bucket unseen, and one that
 * stays alone in it leaves as a plain chunk when the pass ends.
 *
 * `RUN_MASKS`: how many dirty field sets of one class a pass gives a bucket.
 * A tree walks its class's buckets to find its own, so this bounds the walk:
 * a class whose fields are dirtied in hundreds of combinations per tick
 * would pay more for the walk than its runs save. A set past the last
 * bucket keeps one chunk per tree (or one run per block of adjacent trees).
 */
const RUN_DIRECT = 16;
const RUN_PEEK = 8;
const RUN_MASKS = 16;

/**
 * Same-shape trees that are not adjacent in a pass — an entity and its nested
 * child (`entity.position`) alternate in the dirty queue, and so do entities
 * of different classes in one list — collect here while the pass walks on,
 * and leave as one run per shape when the pass ends. A deferred tree only ever
 * moves later, so it stays behind the op that introduces it.
 *
 * A shape is a class and a dirty field set, and has one bucket. A class's
 * buckets are a chain that starts at its descriptor (`runHead`), so a tree
 * finds its bucket in two loads when its class dirties one field set, which
 * is the common tick. One table serves every pass of every Encoder of the
 * process — passes are synchronous and never nest (they share their frames
 * the same way: `passFrame`) — and each pass ends by clearing it.
 */
class RunBuckets {
    /** Buckets opened in this pass. */
    open = 0;
    /** Per bucket: its dirty field set, the class's next bucket and how many follow it, members (the class is the first member's), member count. */
    low: number[] = [];
    next: number[] = [];
    depth: number[] = [];
    items: ChangeTree[][] = [];
    count: number[] = [];

    /** The bucket of a shape, or -1. */
    find(desc: EncodeDescriptor, low: number): number {
        let b = desc.runHead;
        while (b !== -1 && this.low[b] !== low) b = this.next[b];
        return b;
    }

    /** Open a bucket for a shape that has none (the caller puts its first member in); -1 when its class has `RUN_MASKS` of them. */
    take(desc: EncodeDescriptor, low: number): number {
        const head = desc.runHead;
        const depth = (head === -1) ? 1 : this.depth[head] + 1;
        if (depth > RUN_MASKS) return -1;
        const b = this.open;
        if (b === this.items.length) this.items.push([]);
        this.low[b] = low;
        this.next[b] = head;
        this.depth[b] = depth;
        desc.runHead = b;
        this.open = b + 1;
        return b;
    }

    /** End of a pass (or the start of one, after a pass that threw): no bucket, no chain, no tree left behind. */
    clear(): void {
        for (let b = 0; b < this.open; b++) {
            const items = this.items[b];
            const count = this.count[b];
            items[0].encDescriptor.runHead = -1;
            // a disposed state must not stay reachable (the arrays keep their
            // size: one table per process, and a bucket's count changes with
            // every tick — shrinking them only makes the next tick grow them)
            for (let k = 0; k < count; k++) items[k] = undefined!;
        }
        this.open = 0;
    }
}

const _runs = /*#__PURE__*/ new RunBuckets();

/** Can a tree of `queued` from `from` on share a run with `first`? (The caller keeps the stretch short: `RUN_PEEK`.) */
function peekShape(queued: ChangeTree[], from: number, length: number, first: ChangeTree, genB: number): boolean {
    for (let k = from; k < length; k++) {
        const next = queued[k];
        if (next._fullSyncGen !== genB && (next.flags & IS_FILTERED) === 0 && runContinues(first, next)) return true;
    }
    return false;
}

/** `peekShape` over a view's work list. */
function peekShapeSeq(trees: ChangeTree[], seq: number[], from: number, seqLen: number, first: ChangeTree): boolean {
    for (let q = from; q < seqLen; q++) {
        const next = trees[seq[q]];
        if (next.isFiltered && runContinues(first, next)) return true;
    }
    return false;
}

/** A Schema tree's ops as a chunk of its own. */
function plainChunk(f: Frame, tree: ChangeTree): void {
    enterFrame(f, tree);
    encodeSchemaOps(f);
    closeChunk(f);
}

/** `queued[q…end)`, trees of one shape whose class the context has no id for (a subclass that declares nothing): a chunk each. */
function plainChunks(f: Frame, queued: ChangeTree[], q: number, end: number): void {
    for (let k = q; k < end; k++) {
        const member = queued[k];
        if ((member.flags & IS_NEW) !== 0) member._fullSyncGen = f.genB;
        plainChunk(f, member);
    }
}

/**
 * End of a pass: every bucket leaves as a run — or as plain chunks, when
 * nothing joined its first tree or the context has no id for the class.
 */
function flushRuns(f: Frame): void {
    const runs = _runs;
    for (let b = 0; b < runs.open; b++) {
        const items = runs.items[b];
        const count = runs.count[b];
        const typeId = (count === 1) ? undefined : f.context.getTypeId(items[0].encDescriptor.ctor as typeof Schema);
        if (typeId === undefined) {
            plainChunks(f, items, 0, count);
        } else {
            enterFrame(f, items[0]);
            openRun(f, items[0], count - 1, typeId);
            for (let k = 1; k < count; k++) addRunMember(f, items[k]);
            endRun(f);
        }
    }
    runs.clear();
}

/**
 * Run handling for `trees[seq[s]]` in a view pass. Returns how many further
 * work-list entries went with it (the adjacent members of its shape: written
 * as a run, or deferred into the shape's bucket with it), -1 when it keeps
 * its own chunk. Same rules as the shared pass: see `encodeQueue`.
 *
 * Kept this short so it is inlined into `_emitViewTrees`: with an entity and
 * its child alternating, every tree of the pass ends in the first `return 0`.
 */
function viewRun(f: Frame, trees: ChangeTree[], seq: number[], s: number, seqLen: number): number {
    const runs = _runs;
    const tree = trees[seq[s]];
    if (!tree.isFiltered || !runEligible(tree)) return -1;
    if (runs.open !== 0) {
        // its shape's bucket, if the pass has one
        const b = runs.find(tree.encDescriptor, tree.dirtyLow);
        if (b !== -1) {
            if (tree.isNew) tree._fullSyncGen = f.genB; // no parent op inlines it meanwhile
            runs.items[b][runs.count[b]++] = tree;
            return 0;
        }
    }
    return viewRunOpen(f, trees, seq, s, seqLen);
}

/** The rest of `viewRun`, for an eligible tree whose shape has no bucket yet: the same choice as in `encodeQueue`, over a view's work list. */
function viewRunOpen(f: Frame, trees: ChangeTree[], seq: number[], s: number, seqLen: number): number {
    const runs = _runs;
    const tree = trees[seq[s]];
    let n = 0; // adjacent members
    while (s + 1 + n < seqLen) {
        const next = trees[seq[s + 1 + n]];
        if (!next.isFiltered || !runContinues(tree, next)) break;
        n++;
    }
    const after = s + 1 + n;
    const direct = n + 1 >= RUN_DIRECT || (seqLen - after <= RUN_PEEK && !peekShapeSeq(trees, seq, after, seqLen, tree));
    const b = direct ? -1 : runs.take(tree.encDescriptor, tree.dirtyLow);
    if (b !== -1) {
        const items = runs.items[b];
        for (let k = 0; k <= n; k++) {
            const member = trees[seq[s + k]];
            if (member.isNew) member._fullSyncGen = f.genB; // no parent op inlines it meanwhile
            items[k] = member;
        }
        runs.count[b] = n + 1;
        return n;
    }
    if (n === 0) return -1;
    const typeId = f.context.getTypeId(tree.encDescriptor.ctor as typeof Schema);
    for (let k = 0; k <= n; k++) {
        const member = trees[seq[s + k]];
        if (member.isNew) member._fullSyncGen = f.genB;
        if (typeId === undefined) plainChunk(f, member);
        else if (k !== 0) addRunMember(f, member);
        else { enterFrame(f, member); openRun(f, member, n, typeId); }
    }
    if (typeId !== undefined) endRun(f);
    return n;
}

/**
 * Shared patch loop: one chunk per dirty tree, skipping trees inlined earlier
 * in the pass. Reads flag bits and recorder state directly so the whole
 * per-tree + per-field path fits V8's cumulative inlining budget (no call
 * per tree).
 *
 * Same-shape runs: a tree joins its shape's bucket if the pass has one.
 * Otherwise it and the adjacent trees of its shape open the bucket, or are
 * written where they are: a long block (`RUN_DIRECT`), or one near the end
 * of the pass that nothing left in it can join (`RUN_PEEK`). That loop is
 * written out here, and only the opening of a bucket is a call: inlined
 * together they use up the budget, and the per-member writer is what stays
 * a call (+4…10 % on a tick of one block).
 */
function encodeQueue(f: Frame, queue: ChangeQueue): void {
    const runs = _runs;
    // (a pass that threw left its buckets open. Checked here and in
    // `_emitViewTrees`, not once in `_beginPass`: there it cost a tick of one
    // 200-member run 7 %)
    if (runs.open !== 0) runs.clear();
    const queued = queue.dense();
    const length = queue.length; // (nothing joins the queue during a pass)
    for (let q = 0; q < length; q++) {
        const tree = queued[q];
        if (tree._fullSyncGen === f.genB) continue;
        const flags = tree.flags;
        if ((flags & IS_FILTERED) !== 0) continue; // every op of a filtered tree belongs to the view pass
        const isSchema = tree._isSchema;
        if (isSchema ? (tree.dirtyLow | tree.dirtyHigh) === 0 : !tree.has()) continue;
        // only a fresh tree can be inlined by a later parent op → only those need the "emitted" stamp
        if ((flags & IS_NEW) !== 0) tree._fullSyncGen = f.genB;
        // (a lone tree with no bucket open skips even the eligibility check)
        if (isSchema && (runs.open !== 0 || q + 1 < length) && runEligible(tree)) {
            const desc = tree.encDescriptor;
            if (runs.open !== 0) {
                const b = runs.find(desc, tree.dirtyLow);
                if (b !== -1) {
                    runs.items[b][runs.count[b]++] = tree;
                    continue;
                }
            }
            let end = q + 1; // one past the adjacent members
            while (end < length && queued[end]._fullSyncGen !== f.genB && (queued[end].flags & IS_FILTERED) === 0 && runContinues(tree, queued[end])) end++;
            if (end - q < RUN_DIRECT && deferRun(queued, q, end, length, f.genB)) {
                q = end - 1; // the members wait with it
                continue;
            }
            if (end > q + 1) {
                const typeId = f.context.getTypeId(desc.ctor as typeof Schema);
                if (typeId === undefined) {
                    plainChunks(f, queued, q, end);
                } else {
                    enterFrame(f, tree);
                    openRun(f, tree, end - q - 1, typeId);
                    for (let k = q + 1; k < end; k++) {
                        const member = queued[k];
                        if ((member.flags & IS_NEW) !== 0) member._fullSyncGen = f.genB;
                        addRunMember(f, member);
                    }
                    endRun(f);
                }
                q = end - 1; // the members are done
                continue;
            }
        }
        enterFrame(f, tree);
        if (isSchema) encodeSchemaOps(f);
        else if (tree.encDescriptor.kind === KIND_ARRAY) encodeTreeOps(f);
        else encodeKeyedOps(f);
        closeChunk(f);
    }
    if (runs.open !== 0) flushRuns(f);
}

/**
 * `queued[q…end)`: an eligible tree and the adjacent members of its shape,
 * which has no bucket yet. Opens it and puts them in — unless the pass is
 * about to end with nothing left that can join them, or their class has all
 * the buckets it gets: false, and they are written where they are.
 */
function deferRun(queued: ChangeTree[], q: number, end: number, length: number, genB: number): boolean {
    const runs = _runs;
    const tree = queued[q];
    if (length - end <= RUN_PEEK && !peekShape(queued, end, length, tree, genB)) return false;
    const b = runs.take(tree.encDescriptor, tree.dirtyLow);
    if (b === -1) return false;
    const items = runs.items[b];
    items[0] = tree;
    for (let k = q + 1; k < end; k++) {
        const member = queued[k];
        if ((member.flags & IS_NEW) !== 0) member._fullSyncGen = genB; // no parent op inlines it meanwhile
        items[k - q] = member;
    }
    runs.count[b] = end - q;
    return true;
}

/**
 * Structural DFS for `encodeAllView`: visible trees emit their filtered-side
 * live fields as a chunk unless an inline body already carried them;
 * recursion continues either way so public trees with tagged fields deeper
 * down are reached.
 */
function walkView(f: Frame, tree: ChangeTree): void {
    const stamp = tree._fullSyncGen;
    if (stamp === f.genA) return;
    const visible = f.view!.isChangeTreeVisible(tree);
    // a public tree without @view fields has nothing for this pass: don't walk its fields only to reject each
    if (stamp !== f.genB && visible && tree.hasFilteredFields) {
        enterFrame(f, tree);
        emitLiveChunk(f, forEachLiveWithCtx);
        closeChunk(f);
    }
    tree._fullSyncGen = f.genA;
    // Adding a tree to a view marks its ancestors visible, so nothing below
    // a filtered tree this view cannot see is visible either.
    if (!visible && tree.isFiltered) return;
    if (tree.encDescriptor.kind === KIND_MAP) {
        // forEachChild resolves each entry's wire index, which this walk never reads
        const ref: any = tree.ref;
        if (typeof ref[$childType] !== "string") {
            for (const value of ref.$items.values()) walkView(f, refTreeOf(value));
        }
        return;
    }
    forEachChildWithCtx(tree, f, walkViewChildCb);
}

function walkViewChildCb(f: Frame, child: ChangeTree, _index: any): void {
    walkView(f, child);
}

/**
 * Halve a per-view work list that last tick used under a quarter of: one
 * heavy tick (a join, a burst) would otherwise size it for the room's life.
 * Never to zero, which drops the backing store.
 */
function trimWorkList(list: number[] | undefined, used: number): void {
    if (list !== undefined && list.length > 64 && used * 4 < list.length) list.length = list.length >> 1;
}

/** Small chunks are copied byte by byte: `set(subarray())` allocates a view per call. */
function copyBytes(src: Uint8Array, from: number, dst: Uint8Array, to: number, len: number): void {
    if (len > 48) {
        dst.set(src.subarray(from, from + len), to);
    } else {
        for (let k = 0; k < len; k++) dst[to + k] = src[from + k];
    }
}

/** Cross-view chunk cache key: the custom tag bits `view` holds on `tree` that the tree's class declares. */
function tagKey(view: StateView, tree: ChangeTree): number {
    return view.tagsOnTree(tree) & tree.encDescriptor.customTagMask;
}
