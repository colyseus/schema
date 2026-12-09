//
// Cross-bundle symbol sharing.
//
// When @colyseus/schema is loaded more than once into the same JS realm
// (e.g. main bundle + ./input subpath bundle), plain `Symbol("$x")` calls
// in each copy produce distinct values — breaking identity checks like
// `instance[$values]` when the reader and the writer come from different
// copies.
//
// `Symbol.for(key)` resolves to the engine's process-wide Symbol Registry,
// so every copy gets the same symbol regardless of which one created it.
// (`Symbol.for` is ES2015; the ES2022 output cannot load where it is missing.)
//

export const $refId: unique symbol = Symbol.for("$refId");
export const $track = "~track";

/**
 * Static factory on every collection class returning its change recorder
 * (`ArrayLog` for ArraySchema, `KeyedRecorder` for the keyed collections).
 * Read once per class by `EncodeDescriptor`'s builder.
 */
export const $recorder = "~recorder";

export const $filter = "~filter";

/** `Encoder` method behind `Reflection.encode` (keeps the encoder out of decoder-only bundles). */
export const $encodeReflection = "~encodeReflection";

export const $getByIndex = "~getByIndex";
/**
 * Marker on a collection's `[$filter]` function: an entry is visible to a
 * view exactly when its child is, so the encoder may route each op to the
 * views holding the child's bit instead of asking every view. A subclass
 * that overrides `[$filter]` defines a new, unmarked function.
 */
export const $filterByChild = "~filterByChild";

/**
 * Marks a `Decoder.triggerChanges` consumer that dispatches only to refs with
 * callbacks: `decode()` then skips recording the changes nobody can receive.
 * On the function itself, so a wrapper (unmarked) gets every change.
 */
export const $listenedOnly = "~listenedOnly";
// a Schema instance's own lists and dispatch stamp in its decoder callback table (`SchemaCallbacks`)
export const $onChange = "~onChange";
export const $onRemove = "~onRemove";
export const $dispatchedGen = "~dispatchedGen";
export const $deleteByIndex = "~deleteByIndex";

/** An array-kind collection's elements as an array indexed from 0 (`ArraySchema`: itself). */
export const $elements = "~elements";
/**
 * Resync-sweep hook (see decoder/Resync.ts): prune every entry the rejoin
 * snapshot did not visit. Each collection owns its storage-specific
 * bookkeeping (journal pruning, compaction, item indexes); the generic
 * DELETE/ref/callback bookkeeping arrives via the `prune`/`keep` callbacks.
 */
export const $resyncPrune = "~resyncPrune";

/** Own static brand of the `Schema` base class, the same in every copy of this library. */
export const $schemaBase: unique symbol = Symbol.for("@colyseus/schema:SchemaBase");

/** Non-enumerable tag on a normalized collection type (`{ map: X }`): the declaring copy's collection class, which the decoder builds. */
export const $collectionCtor: unique symbol = Symbol.for("@colyseus/schema:collectionCtor");

/**
 * Used to hold ChangeTree instances whitin the structures.
 *
 * Real JS Symbol — see the `$values` comment for rationale.
 */
export const $changes: unique symbol = Symbol.for("$changes");

/**
 * Used to keep track of the type of the child elements of a collection
 * (MapSchema, ArraySchema, etc.). Real Symbol — same rationale as $values.
 */
export const $childType: unique symbol = Symbol.for("$childType");

/**
 * Declared key type of a MapSchema (`"string"` / `"number"` / a numeric
 * primitive name). `undefined` on a map that has not been attached to a
 * typed field yet (legacy behavior: keys are stringified). Real Symbol —
 * same rationale as $childType.
 */
export const $keyType: unique symbol = Symbol.for("$keyType");

/** Attach-time hook: `MapSchema[$applyKeyType](keyType)` sets `$keyType` and re-keys pre-existing entries if needed. */
export const $applyKeyType = "~applyKeyType";

/**
 * Optional "discard" method for custom types (ArraySchema)
 * (Discards changes for next serialization)
 */
export const $onEncodeEnd = '~onEncodeEnd';

/**
 * Optional "reset" method on every poolable Ref (Schema + collections).
 * Empties the instance's backing store and recycles its ChangeTree WITHOUT
 * emitting any wire op, and recurses into ref-type children — so the instance
 * can be returned to a SchemaPool and reused, avoiding the cost of `new`.
 * See encoder/Pool.ts and Schema.reset().
 */
export const $reset = "~reset";

/**
 * Decoder-side revision of an `ArraySchema` (the encoder keeps it on the
 * `ArrayLog`). Real Symbol so it stays out of `for…in` / `JSON` / `Object.keys`.
 */
export const $rev: unique symbol = Symbol.for("$rev");

/**
 * Per-instance array of the NUMBER fields, by field index: `number`, the
 * `int*` / `uint*` / `float*` types and `t.quantized()`, unless `.optional()`.
 * An unset field holds `0`: whether it was ever set is a bit on the
 * instance's tree. Every other field lives in {@link $slots}.
 *
 * Where a class declares two or more numbers that can hold a fraction next
 * to other fields, this is an array of its own with unboxed-double elements
 * (a fractional value costs no heap number); a class with fewer keeps ONE
 * array under both symbols, and a class without number fields has none
 * (see `EncodeDescriptor.valuesTemplate`).
 *
 * Real JS Symbol (not "~"-prefixed string) so plain assignment is safe —
 * symbols are non-enumerable to Object.keys / JSON.stringify / for-in,
 * which means we can drop Object.defineProperty(...{ enumerable: false })
 * and avoid the slow-path / dictionary-mode hazards that come with it.
 */
export const $values: unique symbol = Symbol.for("$values");

/**
 * Per-instance array of the fields that are not number fields, by field
 * index: strings, booleans, bigints, optional numbers, custom types and refs
 * (`undefined` when unset). The same array as {@link $values} in some
 * classes, absent in a class of number fields only.
 */
export const $slots: unique symbol = Symbol.for("$slots");

/**
 * Brand for FieldBuilder instances so schema() can detect them.
 */
export const $builder = "~builder";

/**
 * Metadata
 */
export const $descriptors = "~descriptors";

/**
 * Cached per-class encode descriptor: bundles encoder fn, filter fn,
 * metadata, isSchema flag and the per-field arrays into one object stashed
 * on the constructor. Replaces several separate per-tree property chases /
 * function calls in the encode loop with a single property load.
 */
export const $encodeDescriptor = "~__encodeDescriptor";
export const $encoders = "~encoders";
export const $numFields = "~__numFields";
export const $viewFieldIndexes = "~__viewFieldIndexes";
export const $fieldIndexesByViewTag = "$__fieldIndexesByViewTag";
export const $unreliableFieldIndexes = "~__unreliableFieldIndexes";
export const $patchOnlyFieldIndexes = "~__patchOnlyFieldIndexes";
// @patchOnly ∪ @deprecated() — indexes the full-sync walk must not read (the
// deprecated accessor may throw). Maintained at decoration time.
export const $fullSyncSkipIndexes = "~__fullSyncSkipIndexes";
export const $fullStateOnlyFieldIndexes = "~__fullStateOnlyFieldIndexes";
export const $streamFieldIndexes = "~__streamFieldIndexes";
export const $streamPriorities = "~__streamPriorities";
