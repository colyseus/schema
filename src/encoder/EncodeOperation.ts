import { OPERATION, SWITCH_TO_STRUCTURE, TYPE_ID } from "../encoding/spec.js";
import { $changes, $childType, $encoders, $getByIndex, $refId, $values } from "../types/symbols.js";

import { encode } from "../encoding/encode.js";

import { PENDING_SHIPPED_BY_FULL_SYNC, REATTACHED_CHILD, type ChangeTree, type Ref } from "./ChangeTree.js";
import type { Encoder } from "./Encoder.js";
import type { StateView } from "./StateView.js";
import type { Schema } from "../Schema.js";

import type { Iterator } from "../encoding/decode.js";
import type { ArraySchema } from "../types/custom/ArraySchema.js";
import type { Metadata } from "../Metadata.js";

export type EncodeOperation<T extends Ref = any> = (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree<T>,
    index: number,
    operation: OPERATION,
    it: Iterator,
    isEncodeAll: boolean,
    hasView: boolean,
    metadata?: Metadata,
) => void;

export function encodeValue(
    encoder: Encoder,
    bytes: Uint8Array,
    type: any,
    value: any,
    operation: OPERATION,
    it: Iterator,
    encoderFn?: (bytes: Uint8Array, value: any, it: Iterator) => void,
) {
    if (encoderFn !== undefined) {
        // Fast path: pre-computed encoder for primitive types.
        encoderFn(bytes, value, it);

    } else if (typeof (type) === "string") {
        // Fallback for types not pre-computed (e.g. runtime-constructed).
        (encode as any)[type]?.(bytes, value, it);

    } else if (type[Symbol.metadata] != null) {
        //
        // Encode refId for this instance.
        // The actual instance is going to be encoded on next `changeTree` iteration.
        //
        encode.number(bytes, value[$refId], it);

        // Try to encode inherited TYPE_ID if it's an ADD operation.
        if ((operation & OPERATION.ADD) === OPERATION.ADD) {
            encoder.tryEncodeTypeId(bytes, type as typeof Schema, value.constructor as typeof Schema, it);
        }

    } else {
        //
        // Encode refId for this instance.
        // The actual instance is going to be encoded on next `changeTree` iteration.
        //
        encode.number(bytes, value[$refId], it);
    }
}

/**
 * Used for Schema instances.
 * @private
 */
export const encodeSchemaOperation: EncodeOperation = function <T extends Schema> (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree<T>,
    index: number,
    operation: OPERATION,
    it: Iterator,
    _: any,
    __: any,
) {
    // "compress" field index + operation. `DELETE_AND_ADD | n` can land on
    // the two marker bytes: 255 (SWITCH_TO_STRUCTURE) at 63, which
    // `Metadata.MAX_FIELDS` keeps unassignable, and 213 (TYPE_ID) at 21.
    const opByte = (index | operation) & 255;

    // The decoder peeks for TYPE_ID after a child Schema sent without one,
    // so spell that child's type id out before an op that looks like it.
    if (opByte === TYPE_ID && encoder.untypedRefEnd === it.offset) {
        bytes[it.offset++] = TYPE_ID;
        encode.number(bytes, encoder.untypedRefTypeId, it);
    }

    bytes[it.offset++] = opByte;

    // Do not encode value for DELETE operations
    if (operation === OPERATION.DELETE) {
        return;
    }

    // Read field info from the per-class descriptor's parallel arrays —
    // replaces `metadata[index]` (returns a per-field obj) + `.name` /
    // `.type` chains. The `encoders` array is also pre-baked here so we
    // skip a `metadata[$encoders]?.[index]` symbol-keyed lookup per call.
    const desc = changeTree.encDescriptor;
    const ref = changeTree.ref as any;

    // Direct $values[index] read — bypasses prototype getter + metadata name lookup.
    // Falls back to named property for manual fields (which don't use $values).
    const value = ref[$values][index] ?? ref[desc.names[index]];

    encodeValue(
        encoder,
        bytes,
        desc.types[index],
        value,
        operation,
        it,
        desc.encoders[index],
    );
}

/**
 * Encode a single MapSchema entry. Splits the legacy
 * `encodeKeyValueOperation` so the per-emission `typeof ref['set']` check
 * is gone — MapSchema instances are routed here via their `[$encoder]`
 * static, the dynamic-key string emission is unconditional on ADD.
 *
 * @private
 */
export const encodeMapEntry: EncodeOperation = function (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree,
    index: number,
    operation: OPERATION,
    it: Iterator,
) {
    bytes[it.offset++] = operation & 255;
    encode.number(bytes, index, it);

    if (operation === OPERATION.DELETE) return;

    const ref = changeTree.ref;

    // ADD or DELETE_AND_ADD: emit the user-facing string key for dynamic
    // map fields. SetSchema/CollectionSchema use a different encoder and
    // skip this entirely (no dynamic key).
    if ((operation & OPERATION.ADD) === OPERATION.ADD) {
        const dynamicIndex = (ref as any)['$indexes'].get(index);
        encode.string(bytes, dynamicIndex, it);
    }

    encodeValue(
        encoder,
        bytes,
        (ref as any)[$childType],
        ref[$getByIndex](index),
        operation,
        it,
    );
}

/**
 * Encode a single SetSchema / CollectionSchema entry. Wire format is the
 * same as MapSchema minus the dynamic-key string, so this path skips the
 * legacy `typeof ref['set']` check entirely.
 *
 * @private
 */
export const encodeIndexedEntry: EncodeOperation = function (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree,
    index: number,
    operation: OPERATION,
    it: Iterator,
) {
    bytes[it.offset++] = operation & 255;
    encode.number(bytes, index, it);

    if (operation === OPERATION.DELETE) return;

    const ref = changeTree.ref;
    encodeValue(
        encoder,
        bytes,
        (ref as any)[$childType],
        ref[$getByIndex](index),
        operation,
        it,
    );
}

/**
 * Unified encoder kept for back-compat with external consumers that may
 * have registered it directly via `static [$encoder] =
 * encodeKeyValueOperation`. New code (and all internal collections)
 * should use the split variants — `encodeMapEntry` for MapSchema and
 * `encodeIndexedEntry` for SetSchema / CollectionSchema.
 *
 * The runtime `typeof ref['set']` check below is the per-emission cost
 * the split is designed to remove.
 */
export const encodeKeyValueOperation: EncodeOperation = function (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree,
    index: number,
    operation: OPERATION,
    it: Iterator,
) {
    const ref = changeTree.ref as any;
    if ((operation & OPERATION.ADD) === OPERATION.ADD && typeof ref['set'] === "function") {
        encodeMapEntry(encoder, bytes, changeTree, index, operation, it, false, false);
    } else {
        encodeIndexedEntry(encoder, bytes, changeTree, index, operation, it, false, false);
    }
}

/**
 * The element a DELETE at wire slot `field` removes: the one the client holds
 * there. `tmpItems` names the slot's latest staged value, which differs when
 * the slot was replaced earlier in the tick (`ArraySchema.replacedItems`).
 * `ref` is the raw ArraySchema target.
 */
function deletedArrayItem(ref: any, field: number) {
    return ref.replacedItems?.[field] ?? ref.tmpItems[field];
}

/**
 * True when `item` also sits at a wire slot below `field`: staged there, or
 * still held by the client under a same-tick replacement.
 */
function hasEarlierCopy(ref: any, item: any, field: number): boolean {
    const staged = ref.tmpItems.indexOf(item);
    if (staged !== -1 && staged < field) { return true; }
    const held = ref.replacedItems?.indexOf(item) ?? -1;
    return held !== -1 && held < field;
}

/**
 * Used for collections (MapSchema, ArraySchema, etc.)
 * @private
 */
export const encodeArray: EncodeOperation = function (
    encoder: Encoder,
    bytes: Uint8Array,
    changeTree: ChangeTree<ArraySchema>,
    field: number,
    operation: OPERATION,
    it: Iterator,
    isEncodeAll: boolean,
    hasView: boolean,
) {
    // Read through `refTarget` so every property access below skips the
    // ArraySchema Proxy `get` trap. `refTarget` points at the raw backing
    // instance; `ref` (the Proxy) stays the user-facing identity.
    const ref = changeTree.refTarget as any;
    // ArraySchema stores its per-instance child type at `$childType`.
    // This encoder is array-only — there's no Schema fallback to consider.
    const type = ref[$childType];
    const isSchemaChild = typeof type !== "string";
    const useOperationByRefId = hasView && changeTree.isFiltered && isSchemaChild;

    let refOrIndex: number;

    if (useOperationByRefId) {
        const item = (operation === OPERATION.DELETE)
            ? deletedArrayItem(ref, field)
            : ref.tmpItems[field];

        // Skip encoding if item is undefined (e.g. when clear() is called)
        if (!item) { return; }

        refOrIndex = item[$refId];

        if (operation === OPERATION.DELETE) {
            operation = OPERATION.DELETE_BY_REFID;

        } else if ((operation & OPERATION.ADD) === OPERATION.ADD) {
            // ADD, DELETE_AND_ADD, MOVE_AND_ADD. The wire index below is a
            // refId — positional ops would make the decoder misread it as a
            // slot, so everything must degrade to a BY_REFID op here.
            operation = OPERATION.ADD_BY_REFID;

        } else {
            return; // pure reorder (REPLACE / MOVE): order isn't synced for per-view subsets
        }

    } else if (operation === OPERATION.DELETE && isSchemaChild) {
        //
        // DELETE by identity: idempotent, so a stale positional DELETE
        // (pending in the shared queue when a client bootstraps via
        // encodeAll) can't corrupt that client — its snapshot no longer
        // holds the item, the refId is unknown, and the decoder skips.
        //
        const item = deletedArrayItem(ref, field);
        if (!item) { return; }

        // An earlier copy in the staged layout (`unshift(pop())`, a duplicate)
        // can reach the client first, and a by-identity DELETE would remove
        // that one. Stay positional: the slot names the copy (issue #246).
        if (
            (changeTree.flags & REATTACHED_CHILD) !== 0 &&
            item[$changes].root !== undefined &&
            hasEarlierCopy(ref, item, field)
        ) {
            refOrIndex = field;
        } else {
            refOrIndex = item[$refId];
            operation = OPERATION.DELETE_BY_REFID;
        }

    } else {
        refOrIndex = field;
    }

    // encode operation
    bytes[it.offset++] = operation & 255;

    // encode index
    encode.number(bytes, refOrIndex, it);

    // Do not encode value for DELETE operations
    if (operation === OPERATION.DELETE || operation === OPERATION.DELETE_BY_REFID) {
        return;
    }

    // `type` was already read above. Direct $getByIndex call — skips
    // ChangeTree.getValue's pass-through wrapper.
    const value = ref[$getByIndex](field, isEncodeAll);

    encodeValue(
        encoder,
        bytes,
        type,
        value,
        operation,
        it
    );
}

/** Is `item` (possibly an empty slot) an array element this view's client gets? */
function isItemVisible(item: any, view: StateView): boolean {
    return item !== undefined && view.isChangeTreeVisible(item[$changes]);
}

/**
 * Would `encodeArray`'s by-identity ops leave this view's client with a
 * different array than the server's? ADD_BY_REFID appends, so that takes:
 * - an item inserted ahead of one the client already holds;
 * - a replaced slot: the op names the new item only, not the one it displaced;
 * - an instance removed after its re-insert (`push(a[0]); shift()`): the ADD
 *   is a no-op on a client still holding it, then the DELETE drops it.
 *
 * Tail churn (push / pop / shift) never walks past this tick's own ops.
 */
export function needsArrayOrder(changeTree: ChangeTree, view: StateView): boolean {
    const ref = changeTree.refTarget as any; // raw ArraySchema
    if (typeof ref[$childType] === "string") { return false; } // primitives keep positional ops

    // after a CLEAR every item is an ADD, recorded lowest slot first
    if (changeTree.collPureOps?.[0]?.[1] === OPERATION.CLEAR) { return false; }

    const { items, tmpItems, deletedIndexes, replacedItems } = ref;
    const ops = changeTree.collDirty!;
    let firstAdd = Infinity;
    let lastAdd = -1;

    // `view.add()` bindings went out first, in the order they were added
    const bound = view.changes.get(ref[$refId]);
    if (bound !== undefined) {
        for (const [key, op] of bound) {
            if (typeof key === "number" || op !== OPERATION.ADD) { continue; }
            const slot = key.indexInParent(changeTree.ref);
            if (slot === undefined || tmpItems[slot]?.[$changes] !== key) { continue; } // gone since
            if (slot < lastAdd) { return true; }
            firstAdd = Math.min(firstAdd, slot);
            lastAdd = slot;
        }
    }
    const isBound = (item: any) => bound?.get(item[$changes]) === OPERATION.ADD;

    for (const [slot, op] of ops) {
        if (isItemVisible(replacedItems?.[slot], view)) { return true; }

        if ((op & OPERATION.ADD) === OPERATION.ADD) {
            if (!isItemVisible(tmpItems[slot], view) || isBound(tmpItems[slot])) { continue; }
            if (slot < lastAdd) { return true; }
            firstAdd = Math.min(firstAdd, slot);
            lastAdd = slot;

        } else if (
            op === OPERATION.DELETE && lastAdd !== -1 &&
            (changeTree.flags & REATTACHED_CHILD) !== 0 &&
            items.includes(tmpItems[slot])
        ) {
            return true;
        }
    }

    if (lastAdd === -1) { return false; }

    // a client that joined mid-tick holds some of these ADDs already
    if ((changeTree.flags & PENDING_SHIPPED_BY_FULL_SYNC) !== 0) { return true; }

    for (let slot = tmpItems.length - 1; slot > firstAdd; slot--) {
        if (deletedIndexes[slot] === true || (ops.get(slot)! & OPERATION.ADD) === OPERATION.ADD) { continue; }
        if (isItemVisible(tmpItems[slot], view) && !isBound(tmpItems[slot])) { return true; }
    }
    return false;
}

/**
 * Per-view patch of a filtered array when `needsArrayOrder`: settle which
 * items the client holds by identity, then state the index of each. Wire
 * slots mean nothing to a client that may hold a subset, so indexes count the
 * items visible to `view`. They go out as REPLACE, as in `sort()`: it moves an
 * instance without touching its refCount, and is a no-op where it already is.
 *
 * All of them, not just the ones past the insert: the client's order may
 * already differ (`view.add()` of an item mid-array appends it), and moving
 * only some would then overwrite an item without placing it elsewhere.
 */
export function encodeArrayInOrder(encoder: Encoder, bytes: Uint8Array, changeTree: ChangeTree, it: Iterator, view: StateView) {
    const ref = changeTree.refTarget as any; // raw ArraySchema
    const items: any[] = ref.items;
    const ops = changeTree.collDirty!;

    const deleted = new Set<any>(); // re-inserted then removed again, an item has two
    for (const [slot, op] of ops) {
        if ((op & OPERATION.DELETE) !== OPERATION.DELETE) { continue; }
        const item = deletedArrayItem(ref, slot);
        if (!isItemVisible(item, view) || deleted.has(item) || items.includes(item)) { continue; }
        bytes[it.offset++] = OPERATION.DELETE_BY_REFID;
        encode.number(bytes, item[$refId], it);
        deleted.add(item);
    }

    for (const [slot, op] of ops) {
        if ((op & OPERATION.ADD) === OPERATION.ADD && isItemVisible(ref.tmpItems[slot], view)) {
            encodeArray(encoder, bytes, changeTree, slot, OPERATION.ADD, it, false, true);
        }
    }

    // the decoder closes the holes DELETEs leave when it switches structure
    if (deleted.size > 0) {
        bytes[it.offset++] = SWITCH_TO_STRUCTURE & 255;
        encode.number(bytes, ref[$refId], it);
    }

    let index = 0;
    for (const item of items) {
        if (!isItemVisible(item, view)) { continue; }
        bytes[it.offset++] = OPERATION.REPLACE;
        encode.number(bytes, index++, it);
        encode.number(bytes, item[$refId], it);
    }
}
