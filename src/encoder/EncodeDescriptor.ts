/**
 * EncodeDescriptor — per-class snapshot of a Ref constructor's fields: what
 * the encode loop needs, the field setters construction / `assign()` use, and
 * the decoder's readers and access policy. Lazily computed once per class
 * (the first time an instance of that class is constructed or decoded) and
 * stashed on the constructor via `$encodeDescriptor`. Each ChangeTree caches a reference to its class's
 * descriptor at construction time, so the encode loop reads a single
 * property from the tree instead of chasing several per-tree lookups.
 *
 * Lives in its own file to break the Encoder.ts ↔ ChangeTree.ts import
 * cycle (ChangeTree caches descriptors at construction; Encoder reads them
 * during encode).
 */
import { DEFAULT_VIEW_TAG } from "../annotations.js";
import { KIND_INDEXED, KIND_MAP, KIND_SCHEMA } from "../encoding/spec.js";
import { $changes, $descriptors, $encodeDescriptor, $encoders, $filter, $filterByChild, $fullSyncSkipIndexes, $numFields, $fullStateOnlyFieldIndexes, $recorder, $slots, $streamFieldIndexes, $unreliableFieldIndexes, $values, $viewFieldIndexes } from "../types/symbols.js";
import type { StateView } from "./StateView.js";
import type { ArrayLog } from "./ArrayLog.js";
import type { KeyedRecorder } from "./KeyedRecorder.js";
import { resolvesTo, setterOf } from "../types/utils.js";
import { Metadata } from "../Metadata.js";
import { isQuantizedType, readerOf } from "../types/quantize.js";
import { float32, float64, int8, int16, int32, int64, uint64, encode } from "../encoding/encode.js";
import { writeNumber } from "../encoding/varint.js";
import type { RefInfo } from "../decoder/DecodeOperation.js";

/** Where a field lives and how a reader may reach it — see `EncodeDescriptor.access`. */
export const ACCESS_NAMED = 0, ACCESS_DIRECT = 1, ACCESS_SLOT = 2, ACCESS_DEPRECATED = 3, ACCESS_NUMBER = 4;

/** How a number field is written — see `EncodeDescriptor.numKinds`. */
export const NUM_OTHER = 0, NUM_DYNAMIC = 1, NUM_FLOAT32 = 2, NUM_FLOAT64 = 3, NUM_INT8 = 4, NUM_INT16 = 5, NUM_INT32 = 6,
    NUM_INT64 = 7, NUM_UINT64 = 8, NUM_QUANTIZED = 9;

// by the stock writer a field resolved to (the signed and unsigned writers of a width store the same bytes)
const NUM_KIND_OF = new Map<unknown, number>([
    [writeNumber, NUM_DYNAMIC], [float32, NUM_FLOAT32], [float64, NUM_FLOAT64],
    [int8, NUM_INT8], [encode.uint8, NUM_INT8], [int16, NUM_INT16], [encode.uint16, NUM_INT16],
    [int32, NUM_INT32], [encode.uint32, NUM_INT32], [int64, NUM_INT64], [uint64, NUM_UINT64],
]);

/**
 * The per-instance field storage, as an instance's tree carries it (a
 * `ChangeTree`, or the decoder's stub): `values` is the instance's `$values`
 * (the number fields), `slots` its `$slots` (everything else), `hasLow` /
 * `hasHigh` the number fields that hold a value (bit = field index). All
 * `undefined` / 0 on a collection's tree.
 */
export interface FieldStore {
    values: number[] | undefined;
    slots: any[] | undefined;
    hasLow: number;
    hasHigh: number;
}

/** Does number field `index` hold a value? (An unset one reads `0` in `values`.) */
export function hasNumber(store: FieldStore, index: number): boolean {
    return (index < 32)
        ? (store.hasLow & (1 << index)) !== 0
        : (store.hasHigh & (1 << (index - 32))) !== 0;
}

/** Number field `index` holds a value from now on (the caller stores it in `values`). */
export function markNumber(store: FieldStore, index: number): void {
    if (index < 32) store.hasLow |= (1 << index);
    else store.hasHigh |= (1 << (index - 32));
}

/** Number field `index` holds no value any more (it reads `0`). */
export function dropNumber(store: FieldStore, index: number): void {
    store.values![index] = 0;
    if (index < 32) store.hasLow &= ~(1 << index);
    else store.hasHigh &= ~(1 << (index - 32));
}

/**
 * The `values` / `slots` of every instance whose class declares no field of
 * that kind (see {@link FieldAllocator}): shared, so never written.
 */
const NO_VALUES: number[] = Object.freeze([]) as any;
const NO_SLOTS: any[] = Object.freeze([]) as any;

/**
 * Gives a new instance its fields: `tree.values` / `tree.slots`, which the
 * instance also holds as `$values` / `$slots`. Each is a copy of its template
 * (see `EncodeDescriptor.valuesTemplate`): one array under both names where
 * the class has a single template, and the shared empty one where it declares
 * no field of that kind (the instance then has no such property — nothing
 * reads it: a getter exists per declared field).
 *
 * The same function 16 times over, ON PURPOSE: `r[$values] = …` adds a
 * property to an object shaped by its class, and V8 keeps what it learned
 * about a store with the function literal it is in. One literal for every
 * class sees every shape and takes the generic path (measured: 31 ns per
 * instance against 9); `buildDescriptor` deals the literals to the classes
 * in turn instead, and a store stays fast up to 4 shapes — 64 classes. The
 * copies are in the literal too: apart, behind a second call, construction
 * measured 6 % slower.
 */
export type FieldAllocator = (tree: FieldStore, ref: any, valuesTemplate: number[], slotsTemplate: any[]) => void;
const FIELD_ALLOCATORS: FieldAllocator[] = [
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
    (t, r, v, s) => { const a = t.values = (v.length !== 0) ? (r[$values] = v.slice()) : v; t.slots = (s === v) ? (r[$slots] = a) : (s.length !== 0) ? (r[$slots] = s.slice()) : s; },
];
let allocatorsDealt = 0;

/** Number types whose every value is a small integer: an ordinary array holds those as cheaply as one of doubles. */
const SMALL_INT_TYPES: any[] = ["int8", "uint8", "int16", "uint16", "int32"];

/**
 * `n` zeros with unboxed-double elements. Built from a fraction first: zeros
 * alone make a small-integer array, and each instance's first fractional
 * store would then re-allocate its elements.
 */
function doubles(n: number): number[] {
    return Array.from({ length: n }, () => 0.5).fill(0);
}

/**
 * A field accessor as the library installs it (`metadata[$descriptors]`):
 * `numberField` marks the number accessors, which store in `$values` (with a
 * presence bit) and not in `$slots`; `tracked`, the ones
 * `getPropertyDescriptor` makes (a subclass takes its own: `Metadata.initialize`).
 */
export type FieldAccessor = PropertyDescriptor & { numberField?: boolean, tracked?: true };

export interface EncodeDescriptor {
    /** The class this describes (`descriptorOf`'s own-descriptor check). */
    ctor: Function;
    /**
     * Encoder scratch, -1 between passes: the first of this class's open
     * same-shape-run buckets in the pass that is running (`Encoder`'s
     * `RunBuckets`).
     */
    runHead: number;
    filter: ((ref: any, index: number, view?: StateView) => boolean) | undefined;
    metadata: any;
    isSchema: boolean;
    /** KIND_SCHEMA / KIND_MAP / KIND_ARRAY / KIND_INDEXED — per class, so frames don't probe the instance. */
    kind: number;
    /** A collection class's own recorder factory (`static [$recorder]`), if it declares one; `ChangeTree` otherwise picks one by `kind`. */
    newRecorder: (() => ArrayLog | KeyedRecorder) | undefined;
    /** Highest field index (`metadata[$numFields]`), -1 for collections. */
    numFields: number;
    /**
     * What a new instance's fields start as, by field index: `valuesTemplate`
     * for the number fields (`0`: unset), `slotsTemplate` for every other
     * field (`undefined`). An instance's `$values` / `$slots` are a
     * `.slice()` of them: exact size (`[]` would grow a larger store).
     *
     * Three layouts, by what the class declares (`buildDescriptor`):
     * - numbers only, or none: one array, the other template is empty;
     * - two or more numbers that can hold a fraction, next to other fields:
     *   two arrays, the numbers' with unboxed-double elements (see
     *   {@link doubles}) — a set stores in place, where a fraction in an
     *   ordinary array allocates a boxed number each time;
     * - any other mix: ONE array for both (`valuesTemplate ===
     *   slotsTemplate`), as a second array costs each instance 72 bytes and
     *   small integers gain nothing from it.
     *
     * Both PACKED (`new Array(n)` is as small but HOLEY, which slows every
     * field read in tight loops).
     */
    valuesTemplate: number[];
    slotsTemplate: any[];
    /** Creates an instance's `$values` / `$slots` from the two templates — see {@link FieldAllocator}. */
    allocFields: FieldAllocator;
    /**
     * Per field, whether the accessor the library installed keeps it as a
     * number: `values[i]` plus its presence bit. Where it is stored, whatever
     * `access` says of how a reader reaches it — an accessor override or
     * `@deprecated(false)` over such a field still stores there.
     */
    isNumber: boolean[];
    /** Bit i set iff field i (0–31) is a number a reader may take from `values` (`ACCESS_NUMBER`). */
    numLow: number;
    /** Bit i set iff field i (0–31) is one a reader may take from `slots` (`ACCESS_DIRECT` / `ACCESS_SLOT`). */
    slotLow: number;
    /**
     * Per number field, which writer `encoders[i]` is (a `NUM_*` code), so
     * the encoder can call it by name with the value still a double — see
     * `EncodeOperation.writeNumberField`. `NUM_OTHER` for a writer it does
     * not know (a stock number type redefined through `defineCustomTypes`),
     * and for every other field.
     */
    numKinds: number[];
    /**
     * Bit i set iff field i has a @view tag. 0 for collection trees.
     * Fields 0–31 only, like the bitmasks below — readers consult `tags`
     * past that.
     */
    filterBitmask: number;

    /**
     * Class-level "any field has the flag" booleans + per-field bitmasks.
     * Hot path: per-mutation `_routeAndRecord` calls `isFieldFullStateOnly` and
     * `isFieldUnreliable`. The common case is "no static/unreliable fields
     * anywhere on this class" (booleans short-circuit before the symbol-keyed
     * metadata lookup); the secondary common case is "this class has some
     * such fields and we need to know if THIS field is one" — the bitmask
     * answers in one bitwise op instead of an `Array.includes` linear scan.
     *
     * Bitmasks cover fields 0–31 only — shift counts wrap at 32. Fields ≥32
     * fall back to `Metadata.hasXAtIndex`.
     */
    hasAnyFullStateOnly: boolean;
    hasAnyUnreliable: boolean;
    hasAnyStream: boolean;
    /**
     * Class-level "any field carries a `@view` tag". Read by
     * `ChangeTree.hasFilteredFields` to decide whether a parent tree must
     * be included in a view's bootstrap.
     */
    hasAnyView: boolean;
    fullStateOnlyBitmask: number;
    unreliableBitmask: number;
    /**
     * Bit i set iff field i holds a `t.stream(...)` collection. Hot encode
     * path reads this to dispatch stream fields into the priority/budget
     * gate instead of the normal recorder iteration.
     */
    streamBitmask: number;

    /**
     * Per-field parallel arrays — Schemas only (empty arrays for
     * collections). Replaces hot-path `metadata[i].name` / `metadata[i].type`
     * / `metadata[i].tag` chains with direct array indexing on a small
     * fixed-shape object.
     *
     * Sparse where natural: `tags[i]` is undefined unless field i carries
     * a @view tag; readers should null-check before comparing.
     *
     * `encoders[i]` mirrors `metadata[$encoders]` — the pre-computed
     * encoder fn for primitive-typed fields.
     */
    names: string[];
    /**
     * Per field: what a `ref[name] = value` store runs — the prototype
     * setter, or a plain store for a data field (`manual: true`, a reflected
     * decoder class). Construction, `assign()` and `clone()` call it
     * directly: a store under a changing key takes V8's generic path (~3×).
     */
    setters: ((this: any, value: any) => void)[];
    types: any[];
    tags: (number | undefined)[];
    encoders: (((bytes: Uint8Array, value: any, it: any) => void) | undefined)[];
    /**
     * Decoder: a pre-resolved reader per primitive / quantized field
     * (`undefined` for refs), so the per-slot path is one array load instead
     * of a string-keyed dispatch. Taken from the live `decode` table when the
     * descriptor is built, so custom primitive types registered after import
     * (before the class is first used) are honoured.
     */
    readers: (((bytes: Uint8Array, it: any) => any) | undefined)[];
    /**
     * Per field, whether a reader may bypass the accessor ({@link fieldOf},
     * the encoder, the decoder). Behind the one the library installed
     * (`metadata[$descriptors]`) the value lives in the instance's arrays and
     * the setter adds only validation and change tracking, which decoding has
     * no use for: a number is `values[index]` plus its presence bit
     * (`ACCESS_NUMBER`), any other primitive `slots[index]`
     * (`ACCESS_DIRECT`), a ref `slots[index]` too, read and written by
     * `decodeSlot` (`ACCESS_SLOT`). `ACCESS_NAMED` otherwise — `ref[name]`
     * for `{ manual: true }` fields, and to call a user's accessor override.
     * `ACCESS_DEPRECATED` fields are read off the wire and dropped.
     */
    access: number[];
    /** Decoder: the class's shared decode record (`DecodeOperation.schemaRefInfo`), built on first use. */
    refInfo: RefInfo | undefined;

    /**
     * Class-level half of same-shape-run eligibility: the fields (0–31) a
     * run can carry — primitives the instance's arrays hold, without a
     * `@view` tag (the stock filter passes those in both passes; tagged ones
     * need the per-view check). 0 for a class no run takes: one with its own
     * `[$filter]`, or with stream fields. The per-tree half (dirty set, op
     * kinds) is checked per tick by `runEligible`.
     */
    runLow: number;
    /**
     * Class-level half of keyed-op routing: a Map / Set / Collection whose
     * `[$filter]` is child visibility (`$filterByChild`). The per-tree half
     * (Schema children, not a stream, children not sharing visibility) is
     * checked per tick in `Encoder._prepareTick`.
     */
    routable: boolean;
    /** Field indexes a full sync walks: declared and not `@patchOnly` / `@deprecated`. */
    liveIndexes: number[];
    /** `liveIndexes` below 32 as a bitmask, and the rest as a list. */
    liveLow: number;
    liveHigh: number[];
    /** Every live field resolves to the accessor the library installed, so the instance's arrays say what is set (no `ref[name]` read needed). */
    liveStored: boolean;
    /** Ref-typed field indexes (Schema / collection children), ascending; read them with {@link fieldOf}. */
    refIndexes: number[];
    /** `refIndexes` below 32 as a bitmask. */
    refTypeBitmask: number;
    hasRefFieldAbove32: boolean;
    /** Any `@view` tag on a field index ≥ 32 (past `filterBitmask`). */
    hasTagAbove32: boolean;
    /** Mask of the custom `@view(tag)` bits declared on this class. */
    customTagMask: number;
    /**
     * Untagged, non-stream fields holding a primitive-element collection:
     * `StateView#grantVisible` marks them along with the Schema (see
     * `_sharesEligible` in inheritedFlags.ts). Filled in by its first grant,
     * which keeps the computation out of the decoder bundle.
     */
    viewInheritFields: number[] | undefined;
}

/**
 * Bitmask of field indexes 0–31 in `indexes`. For fields ≥32 callers must
 * fall back to the array lookup — shift counts wrap at 32, so an unguarded
 * `1 << 40` would set bit 8 and misclassify field 8.
 */
function indexesToBitmask(indexes: number[] | undefined): number {
    if (indexes === undefined) return 0;
    let bm = 0;
    for (let i = 0, len = indexes.length; i < len; i++) {
        const idx = indexes[i];
        if (idx < 32) bm |= (1 << idx);
    }
    return bm;
}

/**
 * Field `index` of Schema `ref` (`store`: its tree) where its class keeps
 * it: in the instance's arrays behind the library's accessor, `ref[name]`
 * otherwise (`{ manual: true }`, an accessor override). `undefined` for a
 * number field that holds no value. A deprecated field is never read through
 * its getter, which may throw: `@deprecated(false)` still stores in the
 * arrays, `@deprecated()` stores nothing.
 */
export function fieldOf(desc: EncodeDescriptor, ref: any, store: FieldStore, index: number): any {
    const access = desc.access[index];
    if (access === ACCESS_NUMBER) return hasNumber(store, index) ? store.values![index] : undefined;
    const slots = store.slots;
    if (access === ACCESS_NAMED || slots === undefined) {
        if (access === ACCESS_DEPRECATED) return undefined;
        const value = ref[desc.names[index]];
        // a subclass's accessor over a number field reads `0` while unset, like the one it overrides
        return (value === 0 && isUnsetNumber(desc, store, index)) ? undefined : value;
    }
    // `@deprecated(false)` on a number field keeps the number accessor
    if (access === ACCESS_DEPRECATED && desc.isNumber[index]) {
        return hasNumber(store, index) ? store.values![index] : undefined;
    }
    return slots[index];
}

/**
 * Is field `index` a number field that holds no value (and so reads `0`)?
 * The one rule for it, whichever way the field is read.
 */
export function isUnsetNumber(desc: EncodeDescriptor, store: FieldStore, index: number): boolean {
    return desc.isNumber[index] === true && !hasNumber(store, index);
}

/**
 * `ref[name]` for a reader that asks whether the field has a value:
 * `undefined` for a number field that holds none, where the getter reads
 * `0`. `ref`: a Schema, or any other object (read as it is).
 */
export function valueIfSet(ref: any, name: string): any {
    const value = ref[name];
    if (value !== 0) return value;
    const store: FieldStore | undefined = ref[$changes];
    const index = (store !== undefined) ? ref.constructor[Symbol.metadata]?.[name] : undefined;
    return (index !== undefined && isUnsetNumber(descriptorOf(ref.constructor), store!, index)) ? undefined : value;
}

/** `ref`'s class descriptor (public alias of {@link descriptorOf}, for the `/input` bundle). */
export function getEncodeDescriptor(ref: any): EncodeDescriptor {
    return descriptorOf(ref.constructor);
}

/**
 * The class's descriptor, built on first use. Own descriptor only: a subclass
 * must not read its parent's, inherited through the constructor's prototype
 * chain (see "should encode the correct class inside an array"). Checked by
 * identity rather than `hasOwnProperty` (a builtin call), and tiny so it
 * inlines into construction and `createRef`.
 */
export function descriptorOf(ctor: any): EncodeDescriptor {
    const cached: EncodeDescriptor | undefined = ctor[$encodeDescriptor];
    return (cached !== undefined && cached.ctor === ctor) ? cached : buildDescriptor(ctor);
}

function buildDescriptor(ctor: any): EncodeDescriptor {
    const metadata = ctor[Symbol.metadata];
    const isSchema = !!Metadata.isValidInstance(ctor.prototype);
    const hasAnyView = (metadata?.[$viewFieldIndexes]?.length ?? 0) > 0;

    const collectionKind = ctor.COLLECTION_KIND;
    const kind = (collectionKind === undefined) ? KIND_SCHEMA : (collectionKind <= 2 ? collectionKind : KIND_INDEXED);

    // Per-field parallel arrays (Schemas only; empty for collections).
    const names: string[] = [];
    const setters: EncodeDescriptor["setters"] = [];
    const types: any[] = [];
    const tags: (number | undefined)[] = [];
    const encoders: EncodeDescriptor["encoders"] = [];
    const readers: EncodeDescriptor["readers"] = [];
    const access: number[] = [];
    const numKinds: number[] = [];
    const liveIndexes: number[] = [];
    let liveStored = true;
    const descriptors = metadata?.[$descriptors];
    const refIndexes: number[] = [];
    let hasTagAbove32 = false;
    let customTagMask = 0;
    const numFields: number = isSchema ? metadata[$numFields] : -1;
    let numLow = 0, slotLow = 0;
    const isNumber: boolean[] = [];
    let valuesLength = 0, slotsLength = 0, fractional = 0;
    const srcEncoders = metadata?.[$encoders];
    const skip: number[] | undefined = metadata?.[$fullSyncSkipIndexes];

    for (let i = 0; i <= numFields; i++) {
        const field = metadata[i];
        if (field === undefined) {
            // Holes are normal — inheritance can leave gaps.
            names[i] = undefined!;
            setters[i] = undefined!;
            types[i] = undefined;
            tags[i] = undefined;
            encoders[i] = undefined;
            readers[i] = undefined;
            access[i] = ACCESS_NAMED;
            numKinds[i] = NUM_OTHER;
            isNumber[i] = false;
            continue;
        }
        names[i] = field.name;
        setters[i] = setterOf(ctor.prototype, field.name);
        types[i] = field.type;
        tags[i] = field.tag;
        encoders[i] = srcEncoders?.[i];
        readers[i] = readerOf(field.type);
        const installed: FieldAccessor | undefined = descriptors?.[field.name];
        const inValues = resolvesTo(ctor.prototype, field.name, installed);
        // sized by what the installed accessor stores, even where a subclass overrides it (and may still call it)
        const numberField = isNumber[i] = installed !== undefined && installed.numberField === true;
        numKinds[i] = NUM_OTHER;
        if (numberField) {
            valuesLength = i + 1;
            if (!SMALL_INT_TYPES.includes(field.type)) fractional++;
            // (a reflected class has no pre-baked writers: by its type's stock one)
            numKinds[i] = isQuantizedType(field.type) ? NUM_QUANTIZED
                : NUM_KIND_OF.get(encoders[i] ?? (encode as any)[field.type]) ?? NUM_OTHER;
        } else {
            slotsLength = i + 1;
        }
        const kind = access[i] = (field.deprecated === true) ? ACCESS_DEPRECATED
            : !inValues ? ACCESS_NAMED
            : numberField ? ACCESS_NUMBER
            : (readers[i] !== undefined) ? ACCESS_DIRECT : ACCESS_SLOT;
        if (i < 32) {
            if (kind === ACCESS_NUMBER) numLow |= (1 << i);
            else if (kind === ACCESS_DIRECT || kind === ACCESS_SLOT) slotLow |= (1 << i);
        }
        if (skip === undefined || !skip.includes(i)) {
            liveIndexes.push(i);
            if (!inValues) liveStored = false;
        }

        const isRef = typeof field.type !== "string" && field.type.quantized === undefined;
        if (isRef) {
            refIndexes.push(i);
        }
        const tag = field.tag;
        if (tag !== undefined && i >= 32) hasTagAbove32 = true;
        if (tag !== undefined && tag !== DEFAULT_VIEW_TAG) {
            customTagMask |= tag;
        }
    }

    // For Schema classes with no `@view`-tagged fields the per-field
    // `filter(ref, index, view)` call is a provable no-op — leave it
    // undefined so the emitter's `filter !== undefined && …` short-circuit
    // skips the call. Keyed collections keep their instance-level filter;
    // arrays have none (the emitter checks element visibility directly).
    const filter = (isSchema && !hasAnyView) ? undefined : ctor[$filter];
    // stock filter = the one owned by the root Schema class (its [[Prototype]] is Function.prototype)
    let filterOwner: any = ctor;
    while (filterOwner && !Object.prototype.hasOwnProperty.call(filterOwner, $filter)) filterOwner = Object.getPrototypeOf(filterOwner);
    const stockFilter = filterOwner === null || filterOwner === undefined || Object.getPrototypeOf(filterOwner) === Function.prototype;
    const hasAnyStream = (metadata?.[$streamFieldIndexes]?.length ?? 0) > 0;
    // the instances' layout — see `EncodeDescriptor.valuesTemplate`
    let valuesTemplate = NO_VALUES, slotsTemplate = NO_SLOTS;
    if (valuesLength !== 0 && slotsLength !== 0 && fractional < 2) {
        valuesTemplate = slotsTemplate = Array.from({ length: Math.max(valuesLength, slotsLength) },
            (_, i): any => (isNumber[i] === true) ? 0 : undefined);
    } else {
        if (valuesLength !== 0) valuesTemplate = doubles(valuesLength);
        if (slotsLength !== 0) slotsTemplate = Array.from({ length: slotsLength }, (): any => undefined);
    }

    const filterBitmask = isSchema ? indexesToBitmask(metadata?.[$viewFieldIndexes]) : 0;
    const refTypeBitmask = indexesToBitmask(refIndexes);
    const desc: EncodeDescriptor = {
        ctor,
        runHead: -1,
        filter,
        metadata,
        isSchema,
        kind,
        newRecorder: ctor[$recorder],
        numFields,
        valuesTemplate,
        slotsTemplate,
        // (the accessors are dealt their copies the same way, per class definition: `annotations.accessorCopyOf`)
        allocFields: FIELD_ALLOCATORS[isSchema ? allocatorsDealt++ % FIELD_ALLOCATORS.length : 0],
        isNumber,
        numLow,
        slotLow,
        numKinds,
        filterBitmask,
        hasAnyFullStateOnly: (metadata?.[$fullStateOnlyFieldIndexes]?.length ?? 0) > 0,
        hasAnyUnreliable: (metadata?.[$unreliableFieldIndexes]?.length ?? 0) > 0,
        hasAnyStream,
        hasAnyView,
        runLow: (isSchema && stockFilter && !hasAnyStream) ? (numLow | slotLow) & ~refTypeBitmask & ~filterBitmask : 0,
        routable: (kind === KIND_MAP || kind === KIND_INDEXED) && (filter as any)?.[$filterByChild] === true,
        fullStateOnlyBitmask: indexesToBitmask(metadata?.[$fullStateOnlyFieldIndexes]),
        unreliableBitmask: indexesToBitmask(metadata?.[$unreliableFieldIndexes]),
        streamBitmask: indexesToBitmask(metadata?.[$streamFieldIndexes]),
        names,
        setters,
        types,
        tags,
        encoders,
        readers,
        access,
        refInfo: undefined,
        liveIndexes,
        liveLow: indexesToBitmask(liveIndexes),
        liveHigh: liveIndexes.filter((i) => i >= 32),
        liveStored,
        refIndexes,
        refTypeBitmask,
        hasRefFieldAbove32: refIndexes.length > 0 && refIndexes[refIndexes.length - 1] >= 32,
        hasTagAbove32,
        customTagMask,
        viewInheritFields: undefined, // in the literal: keeps every descriptor one shape
    };
    Object.defineProperty(ctor, $encodeDescriptor, {
        value: desc,
        enumerable: false,
        writable: true,
        configurable: true,
    });
    return desc;
}
