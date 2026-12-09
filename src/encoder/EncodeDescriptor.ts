/**
 * EncodeDescriptor — per-class snapshot of the values the encode loop needs
 * from a Ref's constructor. Lazily computed once per class (the first time
 * a tree of that class is constructed) and stashed on the constructor via
 * `$encodeDescriptor`. Each ChangeTree caches a reference to its class's
 * descriptor at construction time, so the encode loop reads a single
 * property from the tree instead of chasing 5 separate per-tree lookups:
 *
 *   ctor[$encoder]
 *   ctor[$filter]
 *   ctor[Symbol.metadata]
 *   Metadata.isValidInstance(ref)
 *
 * Lives in its own file to break the Encoder.ts ↔ ChangeTree.ts import
 * cycle (ChangeTree caches descriptors at construction; Encoder reads them
 * during encode).
 */
import { Metadata, resolveFieldType } from "../Metadata.js";
import { $encodeDescriptor, $encoder, $encoders, $filter, $numFields, $fullStateOnlyFieldIndexes, $refTypeFieldIndexes, $streamFieldIndexes, $unreliableFieldIndexes, $viewFieldIndexes } from "../types/symbols.js";
import type { StateView } from "./StateView.js";
import type { EncodeOperation } from "./EncodeOperation.js";

export interface EncodeDescriptor {
    encoder: EncodeOperation;
    filter: ((ref: any, index: number, view?: StateView) => boolean) | undefined;
    metadata: any;
    isSchema: boolean;
    /**
     * Bit i set iff field i has a @view tag. 0 for collection trees.
     * Lets `encodeChangeCb` do a single bitwise op instead of a per-field
     * metadata[i]?.tag chase. Fields 0–31 only, like the bitmasks below —
     * `encodeChangeCb` reads `tags` past that.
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
    /** Any ref-typed field carries a `@view` tag: the full-sync walk gates this class's edges (see `_fullSyncWalk`). */
    hasViewRef: boolean;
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
     * encoder fn for primitive-typed fields. Cached here so encode loops
     * skip a `metadata[$encoders]?.[i]` symbol-chain per emission.
     */
    names: string[];
    types: any[];
    tags: (number | undefined)[];
    encoders: (((bytes: Uint8Array, value: any, it: any) => void) | undefined)[];

    /**
     * Untagged, non-stream fields holding a primitive-element collection —
     * `StateView#grantVisible` marks them along with the Schema (see
     * `_sharesEligible` in inheritedFlags.ts). Undefined when there are none.
     */
    viewInheritFields: number[] | undefined;

    /** The only mutable field: `Root.add` sets it once an instance of the class was checked for fields shadowing their accessors. */
    accessorsChecked: boolean;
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
 * Build the per-field parallel arrays once at descriptor construction.
 * For collection trees (no metadata or no $numFields) this returns empty
 * arrays — readers branch on `isSchema` before touching them anyway.
 */
function buildFieldArrays(metadata: any): {
    names: string[];
    types: any[];
    tags: (number | undefined)[];
    encoders: (((bytes: Uint8Array, value: any, it: any) => void) | undefined)[];
} {
    const names: string[] = [];
    const types: any[] = [];
    const tags: (number | undefined)[] = [];
    const encoders: (((bytes: Uint8Array, value: any, it: any) => void) | undefined)[] = [];

    const numFields = metadata?.[$numFields];
    if (numFields === undefined) return { names, types, tags, encoders };

    const srcEncoders = metadata[$encoders];
    for (let i = 0; i <= numFields; i++) {
        const field = metadata[i];
        if (field === undefined) {
            // Holes are normal — inheritance can leave gaps. Fill with
            // undefined so indexing is valid.
            names[i] = undefined!;
            types[i] = undefined;
            tags[i] = undefined;
            encoders[i] = undefined;
            continue;
        }
        names[i] = field.name;
        types[i] = field.type;
        tags[i] = field.tag;
        encoders[i] = srcEncoders?.[i];
    }
    return { names, types, tags, encoders };
}

function viewInheritFields(metadata: any): number[] | undefined {
    const refIndexes: number[] | undefined = metadata?.[$refTypeFieldIndexes];
    if (refIndexes === undefined) return undefined;
    let out: number[] | undefined;
    for (const i of refIndexes) {
        const field = metadata[i];
        if (field.tag !== undefined || Metadata.hasStreamAtIndex(metadata, i)) continue;
        if (typeof resolveFieldType(field.type).childType === "string") (out ??= []).push(i);
    }
    return out;
}

export function getEncodeDescriptor(ref: any): EncodeDescriptor {
    const ctor = ref.constructor;

    // Use hasOwn — Object.defineProperty on a parent class would otherwise
    // be inherited by every subclass via the prototype chain, and a
    // subclass's instance would read the parent's metadata/encoder. See
    // "should encode the correct class inside an array" for the regression.
    if (Object.prototype.hasOwnProperty.call(ctor, $encodeDescriptor)) {
        return ctor[$encodeDescriptor];
    }

    const metadata = ctor[Symbol.metadata];
    const isSchema = Metadata.isValidInstance(ref);
    const hasAnyView = (metadata?.[$viewFieldIndexes]?.length ?? 0) > 0;
    const arrays = buildFieldArrays(metadata);
    // For Schema classes with no `@view`-tagged fields, the per-field
    // `ctx.filter(ref, index, view)` call on the encode hot path is a
    // provable no-op: `Schema[$filter]` does `metadata[index]?.tag === undefined`
    // which is always true when no field carries a tag. Setting filter to
    // `undefined` here lets the `ctx.filter !== undefined && …` short-circuit
    // in `encodeChangeCb` skip the call entirely — the metadata lookup +
    // comparison adds up across 10k+ field encodes/tick.
    // Collection classes keep their filter — their `[$filter]` does
    // instance-level `ref[$childType]` / view-visibility checks that can't
    // be decided class-wide.
    const filter = (isSchema && !hasAnyView) ? undefined : ctor[$filter];
    const desc: EncodeDescriptor = {
        encoder: ctor[$encoder],
        filter,
        metadata,
        isSchema,
        filterBitmask: isSchema ? indexesToBitmask(metadata?.[$viewFieldIndexes]) : 0,
        hasAnyFullStateOnly: (metadata?.[$fullStateOnlyFieldIndexes]?.length ?? 0) > 0,
        hasAnyUnreliable: (metadata?.[$unreliableFieldIndexes]?.length ?? 0) > 0,
        hasAnyStream: (metadata?.[$streamFieldIndexes]?.length ?? 0) > 0,
        hasAnyView,
        hasViewRef: metadata?.[$refTypeFieldIndexes]?.some((i: number) => metadata[i].tag !== undefined) ?? false,
        fullStateOnlyBitmask: indexesToBitmask(metadata?.[$fullStateOnlyFieldIndexes]),
        unreliableBitmask: indexesToBitmask(metadata?.[$unreliableFieldIndexes]),
        streamBitmask: indexesToBitmask(metadata?.[$streamFieldIndexes]),
        names: arrays.names,
        types: arrays.types,
        tags: arrays.tags,
        encoders: arrays.encoders,
        viewInheritFields: viewInheritFields(metadata),
        accessorsChecked: !isSchema, // collections have no accessors
    };
    Object.defineProperty(ctor, $encodeDescriptor, {
        value: desc,
        enumerable: false,
        writable: true,
        configurable: true,
    });
    return desc;
}
