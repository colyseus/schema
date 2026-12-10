/**
 * Shared routing helpers for streamable collections (`StreamSchema`,
 * `MapSchema.stream()`, etc.).
 *
 * A stream reaches a client only through that client's `StateView`
 * (`view.subscribe(stream)` or `view.add(element)`): what a client has been
 * sent and what it is still owed differ per client, so there is no shared
 * ("broadcast") delivery. `encode()` and `encodeAll()` carry no stream
 * content; `encodeView()` / `encodeAllView()` do.
 *
 * Each streamable class carries exactly one lazy slot (`_stream`) that
 * holds the per-view bookkeeping. Keeping the slot undefined until
 * streaming actually activates means non-streaming `MapSchema` /
 * `SetSchema` instances pay zero Map/Set allocations. One declared slot →
 * hidden-class shape stays stable across streaming and non-streaming
 * instances, so V8's ICs on `$items` / `journal` / etc. stay monomorphic.
 *
 * Lives alongside `changeTree/*.ts` — another directory of module-level
 * free functions that operate on ChangeTree instances.
 */
import { OPERATION } from "../encoding/spec.js";
import type { Root, Streamable } from "./Root.js";

/**
 * Thrown (from both the `FieldBuilder` chainable and the decorator's
 * `addField` auto-flag) when a user attempts to stream an ArraySchema.
 * Centralized so the two callsites emit the same diagnostic.
 */
export const ARRAY_STREAM_NOT_SUPPORTED =
    "ArraySchema does not support streaming — positional ops " +
    "(splice / unshift / reverse) shift subsequent indexes, so holding " +
    "ADDs back for a later tick under `maxPerTick` would desync the " +
    "decoder. Use `t.stream(X)` (stable monotonic positions) or " +
    "`t.map(X).stream()` (stable keys) instead.";

/**
 * Per-instance bookkeeping for a streamable collection. Lazily allocated
 * by `ensureStreamState` when the collection's ChangeTree picks up the
 * `isStreamCollection` flag (or when the user touches `maxPerTick`).
 */
export interface StreamableState {
    /** Per-view ADD backlog: wire-indexes not yet sent to that view. */
    pendingByView: Map<number, Set<number>>;
    /** Per-view SENT set — decides whether a removal emits a DELETE. */
    sentByView: Map<number, Set<number>>;
    /** Max ADD ops emitted per tick per view. */
    maxPerTick: number;
    /**
     * Priority callback seeded from the schema declaration. Receives the
     * client's StateView and the candidate element; higher return values
     * emit first. Instance-level override: assign to `stream.priority`.
     */
    priority?: (view: any, element: any) => number;
    /**
     * Per-view priority registered by `StateView.subscribe(collection, fn)`.
     * Takes precedence over the declaration-scope `priority` for that view.
     * Receives only the element — the client's own entity is captured in
     * the closure, so nothing has to be attached to the view.
     */
    priorityByView?: Map<number, (element: any) => number>;
}

export function createStreamableState(): StreamableState {
    return {
        pendingByView: new Map(),
        sentByView: new Map(),
        maxPerTick: 32,
    };
}

/** Allocate `_stream` on first use (idempotent). Returns the state. */
export function ensureStreamState(s: Streamable): StreamableState {
    return (s._stream ??= createStreamableState());
}

/** Queue a DELETE of `index` on `view.changes[refId]`, ahead of the next `encodeView` drain. */
function queueViewDelete(viewChanges: Map<number, Map<number | object, number>>, refId: number, index: number): void {
    let changes = viewChanges.get(refId);
    if (changes === undefined) {
        changes = new Map();
        viewChanges.set(refId, changes);
    }
    changes.set(index, OPERATION.DELETE);
}

/**
 * Route a removal to every view: dropped from the backlog of the views
 * still owed the entry, a DELETE for the views it was sent to. Returns
 * `true` iff no DELETE was queued (the caller can skip follow-on work like
 * snapshotting the removed value).
 */
export function streamRouteRemove(
    s: Streamable,
    root: Root,
    refId: number,
    index: number,
): boolean {
    // If `_stream` is still undefined, no view ever saw this collection.
    const st = s._stream;
    if (st === undefined) return true;

    let silent = true;
    root.forEachActiveView((view) => {
        if (st.pendingByView.get(view.id)?.delete(index)) return;
        if (st.sentByView.get(view.id)?.delete(index)) {
            queueViewDelete(view.changes, refId, index);
            silent = false;
        }
    });
    return silent;
}

/**
 * Drop every view's backlog and queue a DELETE for each entry a view was
 * sent. Caller is responsible for actually clearing its own storage and
 * releasing any element refs it owns.
 */
export function streamRouteClear(s: Streamable, root: Root, refId: number): void {
    const st = s._stream;
    if (st === undefined) return;

    root.forEachActiveView((view) => {
        st.pendingByView.get(view.id)?.clear();

        const sent = st.sentByView.get(view.id);
        if (sent !== undefined && sent.size > 0) {
            for (const index of sent) queueViewDelete(view.changes, refId, index);
            sent.clear();
        }
    });
}

/**
 * True while a live view still has positions waiting on `maxPerTick`.
 * Entries of garbage-collected views are ignored — they never drain.
 */
export function streamHasViewBacklog(s: Streamable, root: Root): boolean {
    const byView = s._stream?.pendingByView;
    if (byView === undefined) return false;
    for (const [viewId, pending] of byView) {
        if (pending.size > 0 && root.activeViews.get(viewId)?.deref() !== undefined) return true;
    }
    return false;
}

/**
 * Push a single position into `_pendingByView[viewId]` — the building
 * block for `StateView.add(element)` when the element lives under a
 * streamable collection. Returns false for a position already pending.
 */
export function streamEnqueueForView(s: Streamable, viewId: number, index: number): boolean {
    const st = ensureStreamState(s);
    let pending = st.pendingByView.get(viewId);
    if (pending === undefined) {
        pending = new Set();
        st.pendingByView.set(viewId, pending);
    }
    if (pending.has(index)) return false;
    pending.add(index);
    return true;
}

/**
 * Unsubscribe a single position from a view. Returns true iff the
 * element had already been sent and a DELETE op was queued on
 * `view.changes`; false if it was only pending (silent drop) or not
 * present at all.
 */
export function streamDequeueForView(
    s: Streamable,
    viewId: number,
    refId: number,
    index: number,
    // widened key: StateView.changes carries identity-keyed array entries too
    viewChanges: Map<number, Map<number | object, number>>,
): boolean {
    const st = s._stream;
    if (st === undefined) return false;
    if (st.pendingByView.get(viewId)?.delete(index)) return false;
    if (st.sentByView.get(viewId)?.delete(index)) {
        queueViewDelete(viewChanges, refId, index);
        return true;
    }
    return false;
}

/**
 * Drop all per-view state for a disposing/GC'd StateView. Keeps memory
 * bounded in long-running rooms with client churn.
 */
export function streamDropView(s: Streamable, viewId: number): void {
    const st = s._stream;
    if (st === undefined) return;
    st.pendingByView.delete(viewId);
    st.sentByView.delete(viewId);
    st.priorityByView?.delete(viewId);
}
