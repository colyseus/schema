import { DefinitionType, getPropertyDescriptor, type MapKeyType } from "./annotations.js";
import type { FieldAccessor } from "./encoder/EncodeDescriptor.js";
import { MAP_KEY_TYPES } from "./encoding/spec.js";
import { Schema, isSchemaBase } from "./Schema.js";
import { defineRefAccessors } from "./encoder/ChangeTree.js";
import { getType, registeredTypes, TypeDefinition } from "./types/registry.js";
import { $changes, $collectionCtor, $descriptors, $encoders, $fieldIndexesByViewTag, $numFields, $fullStateOnlyFieldIndexes, $fullSyncSkipIndexes, $streamFieldIndexes, $streamPriorities, $track, $patchOnlyFieldIndexes, $unreliableFieldIndexes, $viewFieldIndexes } from "./types/symbols.js";
import { ARRAY_STREAM_NOT_SUPPORTED } from "./encoder/streaming.js";
import { encode } from "./encoding/encode.js";
import { TypeContext } from "./types/TypeContext.js";
import { isQuantizedType, makeQuantizedEncoder, resolveQuantize } from "./types/quantize.js";

/**
 * Field indexes 0..63: the change recorders keep two 32-bit dirty masks per
 * Schema, and inline bodies carry a 64-bit presence mask.
 */
export const MAX_FIELDS = 64;

export type MetadataField = {
    type: DefinitionType,
    name: string,
    index: number,
    tag?: number,
    unreliable?: boolean,
    patchOnly?: boolean,
    deprecated?: boolean,
    fullStateOnly?: boolean,
    stream?: boolean,
    optional?: boolean,
};

export type Metadata =
    { [$numFields]: number; } & // number of fields
    { [$viewFieldIndexes]: number[]; } & // all field indexes with "view" tag
    { [$fieldIndexesByViewTag]: {[tag: number]: number[]}; } & // field indexes by "view" tag
    { [$unreliableFieldIndexes]: number[]; } & // all field indexes tagged with @unreliable
    { [$patchOnlyFieldIndexes]: number[]; } & // all field indexes tagged with @patchOnly (not persisted to snapshots)
    { [$fullSyncSkipIndexes]: number[]; } & // @patchOnly ∪ @deprecated() — never read during full sync

    { [$fullStateOnlyFieldIndexes]: number[]; } & // all field indexes tagged @fullStateOnly / .fullStateOnly() (not tracked after assignment)
    { [$streamFieldIndexes]: number[]; } & // all field indexes holding a t.stream(...) collection
    { [$streamPriorities]: { [field: number]: (view: any, element: any) => number }; } & // per-stream-field priority callback declared at schema definition time
    { [$encoders]: Array<(bytes: Uint8Array, value: any, it: any) => void>; } & // pre-computed encoder fn per primitive field
    { [field: number]: MetadataField; } & // index => field name
    { [field: string]: number; } & // field name => field metadata
    { [$descriptors]: { [field: string]: PropertyDescriptor } }  // property descriptors

/**
 * Given a normalized field type (`"number"`, `{ map: Foo }`, `Player`,
 * etc.), split into the collection-type descriptor (`{ constructor:
 * MapSchema, ... }`) if applicable and the inner child type. Shared by
 * `@type()` decoration and `Metadata.setFields` — both need to build a
 * property accessor that knows whether the slot holds a collection.
 */
export function resolveFieldType(type: any): { complexTypeKlass: TypeDefinition | false, childType: any, keyType: MapKeyType | undefined } {
    const complexTypeKlass = typeof (Object.keys(type)[0]) === "string" && getType(Object.keys(type)[0]);
    return {
        complexTypeKlass,
        childType: complexTypeKlass ? Object.values(type)[0] : type,
        keyType: complexTypeKlass ? type.key : undefined,
    };
}

/**
 * Normalize a field type (enum, `[T]`, `{ map: T }`, quantized, …).
 *
 * Collections hold primitives or Schema classes only — Reflection can't
 * describe a deeper child — so a collection of collections throws here,
 * prefixed with `field` when given.
 */
export function getNormalizedType(type: any, field?: string): DefinitionType {
    const normalized = normalizeType(type);
    const collection = getCollectionKey(normalized);
    const inner = collection && getCollectionKey((normalized as any)[collection]);
    if (inner) {
        throw new Error(`${field ? `${field}: ` : ""}@colyseus/schema: nested collections are not supported ("${collection}" of "${inner}"). Collections can only hold primitive types or Schema classes, wrap the inner ${inner} in a Schema class.`);
    }
    return normalized;
}

/** The registered collection key of a `{ map: … }`-style descriptor, if any. */
function getCollectionKey(type: any): string | undefined {
    return (typeof type === "object" && type !== null)
        ? Object.keys(type).find(k => registeredTypes[k] !== undefined)
        : undefined;
}

function normalizeType(type: any): DefinitionType {
    if (typeof type !== "object" || type === null) {
        return type; // a class's static `type` is not an alias
    }
    if (Array.isArray(type)) {
        return { array: normalizeType(type[0]) };
    }

    // before the key probes below: an enum may have a `type` or `quantized` member
    const enumType = getEnumType(type);
    if (enumType) {
        return enumType;
    }

    if (isQuantizedType(type)) {
        // `{ quantized: ... }` — a scalar wire type, NOT a collection/ref. Resolve
        // raw options (the `@type({quantized:{min,max}})` path) once; an already-
        // resolved descriptor (the `t.quantized()` builder path) passes through.
        return (typeof (type.quantized as any).wire === "string")
            ? type
            : { quantized: resolveQuantize(type.quantized as any) } as any;
    }
    if (type.type !== undefined) {
        return normalizeType(type.type);
    }

    const collectionType = getCollectionKey(type);
    if (collectionType) {
        const keyType = type.key;
        if (keyType !== undefined) {
            // `{ map: X, key: "number" }` — validate, and rebuild with the
            // collection kind as the FIRST own key: resolveFieldType,
            // TypeContext, Reflection, Schema.restore and the decoder all
            // read the kind as `Object.keys(type)[0]`. A fresh object also
            // keeps a literal the user reuses across fields untouched.
            if (collectionType !== "map") {
                throw new Error(`@colyseus/schema: 'key' is only valid on map fields (got { ${collectionType}: ..., key: "${keyType}" })`);
            }
            if (!MAP_KEY_TYPES.has(keyType)) {
                throw new Error(`@colyseus/schema: invalid map key type "${keyType}" — expected one of ${Array.from(MAP_KEY_TYPES).join(", ")}`);
            }
            const rebuilt: any = { map: normalizeType(type.map), key: keyType };
            for (const k in type) {
                if (k !== "map" && k !== "key") rebuilt[k] = type[k];
            }
            type = rebuilt;
        } else {
            type[collectionType] = normalizeType(type[collectionType]);
        }
        Object.defineProperty(type, $collectionCtor, { value: registeredTypes[collectionType].constructor });
    }
    return type;
}

/** Wire type of a TS enum object, or `undefined` if it isn't one. */
function getEnumType(e: any): "string" | "number" | undefined {
    const keys = Object.keys(e);
    const numericKeys = keys.filter(k => /\d+/.test(k));
    if (numericKeys.length > 0 && numericKeys.length === keys.length / 2 && e[e[numericKeys[0]]] == numericKeys[0]) {
        return "number"; // numeric keys with a reverse mapping
    }
    if (keys.length > 0 && keys.every(k => e[k] === k)) {
        return "string";
    }
}

// Copied parent → subclass on Metadata.initialize, so each class owns its list.
const INHERITED_ARRAY_KEYS = [
    $unreliableFieldIndexes,
    $patchOnlyFieldIndexes,
    $fullSyncSkipIndexes,
    $fullStateOnlyFieldIndexes,
    $streamFieldIndexes,
    $encoders,
];

/** Append to a non-enumerable metadata index list, creating it on first use. */
function pushIndexList(metadata: any, key: string, index: number) {
    if (!metadata[key]) {
        Object.defineProperty(metadata, key, {
            value: [],
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    metadata[key].push(index);
}

/**
 * Accessors of its own for the fields `constructor` inherits, in place of
 * its parent's (see `annotations.accessorCopyOf`: an accessor shared with the
 * parent meets the instances of every subclass). Not the fields without the
 * library's tracked accessor — a `manual` field, a `@deprecated()` one that
 * throws, a reflected class's — nor one the class declares itself.
 */
function ownInheritedAccessors(constructor: any, metadata: any) {
    const descriptors: { [name: string]: FieldAccessor } = metadata[$descriptors];
    for (let i = 0, last = metadata[$numFields] ?? -1; i <= last; i++) {
        const field = metadata[i];
        if (field === undefined || descriptors[field.name]?.tracked !== true || Object.prototype.hasOwnProperty.call(constructor.prototype, field.name)) continue;
        const { complexTypeKlass, childType, keyType } = resolveFieldType(field.type);
        Object.defineProperty(constructor.prototype, field.name,
            descriptors[field.name] = getPropertyDescriptor(metadata, field.name, i, childType, complexTypeKlass, keyType, field.optional === true));
    }
}

export const Metadata = {

    addField(metadata: any, index: number, name: string, type: DefinitionType, descriptor?: PropertyDescriptor) {
        if (index >= MAX_FIELDS) {
            throw new Error(`Can't define field '${name}'.\nSchema instances may only have up to ${MAX_FIELDS} fields.`);
        }

        metadata[index] = Object.assign(
            metadata[index] || {}, // avoid overwriting previous field metadata (@deprecated / @unreliable)
            {
                type: getNormalizedType(type),
                index,
                name,
            }
        );

        // create "descriptors" map
        Object.defineProperty(metadata, $descriptors, {
            value: metadata[$descriptors] || {},
            enumerable: false,
            configurable: true,
        });

        // installed on the prototype by the caller, at class-definition time
        if (descriptor) metadata[$descriptors][name] = descriptor;

        // map -1 as last field index
        Object.defineProperty(metadata, $numFields, {
            value: index,
            enumerable: false,
            configurable: true
        });

        // map field name => index (non enumerable)
        Object.defineProperty(metadata, name, {
            value: index,
            enumerable: false,
            configurable: true,
        });

        // `{ stream: ... }` collections are always view-scoped (priority-
        // batched emit). Auto-flag here so both `@type({stream: ...})` and
        // the `t.stream(...)` builder route into the same filter / encoder
        // dispatch without the caller needing an extra setStream() call.
        const t = metadata[index].type;
        if (t && typeof t === "object" && (t as any)["stream"] !== undefined) {
            // Reject the combined shorthand `@type({ array: X, stream:
            // true })` at decoration time — same diagnostic as the
            // builder chainable throws for `t.array(X).stream()`.
            if ((t as any).array !== undefined) {
                throw new Error(ARRAY_STREAM_NOT_SUPPORTED);
            }
            metadata[index].stream = true;
            if (!metadata[$streamFieldIndexes]) {
                Object.defineProperty(metadata, $streamFieldIndexes, {
                    value: [],
                    enumerable: false,
                    configurable: true,
                    writable: true,
                });
            }
            if (!metadata[$streamFieldIndexes].includes(index)) {
                metadata[$streamFieldIndexes].push(index);
            }
            // Pick up the declaration-scope priority callback if present in
            // the `@type({ stream: X, priority: fn })` shorthand.
            const priorityFn = (type as any)?.priority;
            if (typeof priorityFn === "function") {
                Metadata.setStreamPriority(metadata as any, name, priorityFn);
            }
        }
    },

    setTag(metadata: Metadata, fieldName: string, tag: number) {
        const index = metadata[fieldName];
        const field = metadata[index];

        // add 'tag' to the field
        field.tag = tag;

        if (!metadata[$viewFieldIndexes]) {
            // -2: all field indexes with "view" tag
            Object.defineProperty(metadata, $viewFieldIndexes, {
                value: [],
                enumerable: false,
                configurable: true
            });

            // -3: field indexes by "view" tag
            Object.defineProperty(metadata, $fieldIndexesByViewTag, {
                value: {},
                enumerable: false,
                configurable: true
            });
        }

        metadata[$viewFieldIndexes].push(index);

        // Populate $fieldIndexesByViewTag: for a bitmask tag, register the field
        // index under each individual set bit so that view.add(obj, Tag.ONE) finds
        // fields tagged @view(Tag.ONE|Tag.TWO).
        // Negative tags (i.e. DEFAULT_VIEW_TAG = -1) are stored as-is.
        if (tag < 0) {
            if (!metadata[$fieldIndexesByViewTag][tag]) {
                metadata[$fieldIndexesByViewTag][tag] = [];
            }
            metadata[$fieldIndexesByViewTag][tag].push(index);
        } else {
            for (let bits = tag; bits > 0; bits &= bits - 1) {
                const bit = bits & (-bits); // isolate lowest set bit
                if (!metadata[$fieldIndexesByViewTag][bit]) {
                    metadata[$fieldIndexesByViewTag][bit] = [];
                }
                metadata[$fieldIndexesByViewTag][bit].push(index);
            }
        }
    },

    setUnreliable(metadata: Metadata, fieldName: string) {
        const index = metadata[fieldName];
        const fieldType = metadata[index].type;
        // `@unreliable` is only valid on primitive fields. Ref-type fields
        // (Schema sub-classes, MapSchema, ArraySchema, SetSchema,
        // CollectionSchema) carry refIds whose ADD/DELETE must arrive
        // on the reliable channel — otherwise a dropped unreliable packet
        // would leave the decoder unable to interpret subsequent packets
        // referencing the orphan refId. Primitive types are encoded as
        // strings ("number", "string", "int32", ...); anything else is a
        // ref. Reject at decoration time so the bug surfaces in dev, not
        // under packet loss in prod.
        if (typeof fieldType !== "string") {
            throw new Error(
                `@unreliable cannot be applied to ref-type field "${fieldName}". ` +
                `For ref-type fields, mark each primitive sub-field with @unreliable instead. ` +
                `See README "Limitations and best practices".`
            );
        }
        metadata[index].unreliable = true;

        if (!metadata[$unreliableFieldIndexes]) {
            Object.defineProperty(metadata, $unreliableFieldIndexes, {
                value: [],
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }
        metadata[$unreliableFieldIndexes].push(index);
    },

    setPatchOnly(metadata: Metadata, fieldName: string) {
        const index = metadata[fieldName];
        // patchOnly + fullStateOnly are the only two delivery channels —
        // excluding a field from both would silently never reach a client.
        // (The builder validates earlier; this guards the decorator path.)
        if (metadata[index].fullStateOnly) {
            throw new Error(
                `field "${fieldName}" cannot be both patchOnly and fullStateOnly — ` +
                `those are the only two delivery channels, so the field would never reach a client.`
            );
        }
        metadata[index].patchOnly = true;

        pushIndexList(metadata, $patchOnlyFieldIndexes, index);
        pushIndexList(metadata, $fullSyncSkipIndexes, index); // not persisted to snapshots
    },

    /**
     * `@deprecated()` bookkeeping: the field keeps its wire index (so peers
     * that still carry it stay compatible) but is excluded from full sync —
     * its accessor may throw — and hidden from `for..in` consumers.
     */
    setDeprecated(metadata: Metadata, fieldName: string) {
        const index = metadata[fieldName];
        metadata[index].deprecated = true;

        pushIndexList(metadata, $fullSyncSkipIndexes, index);

        Object.defineProperty(metadata, index, {
            value: metadata[index],
            enumerable: false,
            configurable: true
        });
    },

    setFullStateOnly(metadata: Metadata, fieldName: string) {
        const index = metadata[fieldName];
        // Mirror of the guard in setPatchOnly — covers both decorator orders.
        if (metadata[index].patchOnly) {
            throw new Error(
                `field "${fieldName}" cannot be both patchOnly and fullStateOnly — ` +
                `those are the only two delivery channels, so the field would never reach a client.`
            );
        }
        metadata[index].fullStateOnly = true;

        pushIndexList(metadata, $fullStateOnlyFieldIndexes, index);
    },

    setStream(metadata: Metadata, fieldName: string) {
        const index = metadata[fieldName];
        metadata[index].stream = true;

        if (!metadata[$streamFieldIndexes]) {
            Object.defineProperty(metadata, $streamFieldIndexes, {
                value: [],
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }
        metadata[$streamFieldIndexes].push(index);
    },

    /**
     * Attach a declaration-scope priority callback to a stream field.
     * Called at schema definition time (via `t.stream(X).priority(fn)` or
     * `@type({ stream: X, priority: fn })`), looked up at stream-attach
     * time to seed the instance's `_stream.priority` slot. The callback
     * signature is `(view: StateView, element: V) => number` — only fires
     * during `encodeView`, broadcast mode emits FIFO regardless.
     */
    setStreamPriority(
        metadata: Metadata,
        fieldName: string,
        fn: (view: any, element: any) => number,
    ) {
        const index = metadata[fieldName];
        if (!metadata[$streamPriorities]) {
            Object.defineProperty(metadata, $streamPriorities, {
                value: {},
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }
        metadata[$streamPriorities][index] = fn;
    },

    getStreamPriority(metadata: Metadata | undefined, index: number) {
        return metadata?.[$streamPriorities]?.[index];
    },

    /**
     * Install a single field with full encoder wiring: accessor descriptor
     * on the prototype + `metadata[$encoders]` slot for primitives. Shared
     * between `Metadata.setFields` (build path) and
     * `Reflection.makeEncodable` (Reflection upgrade path).
     */
    defineField(
        target: any,
        metadata: any,
        fieldIndex: number,
        fieldName: string,
        type: DefinitionType,
    ) {
        const normalized = getNormalizedType(type, `${target.name}.${fieldName}`);
        const { complexTypeKlass, childType, keyType } = resolveFieldType(normalized);

        Metadata.addField(
            metadata,
            fieldIndex,
            fieldName,
            normalized,
            getPropertyDescriptor(metadata, fieldName, fieldIndex, childType, complexTypeKlass, keyType),
        );

        // Install accessor descriptor on the prototype (once per class field).
        if (metadata[$descriptors][fieldName]) {
            Object.defineProperty(target.prototype, fieldName, metadata[$descriptors][fieldName]);
        }

        // Pre-compute encoder function for primitive + quantized types.
        if (typeof normalized === "string" || isQuantizedType(normalized)) {
            if (!metadata[$encoders]) {
                Object.defineProperty(metadata, $encoders, {
                    value: [],
                    enumerable: false,
                    configurable: true,
                    writable: true,
                });
            }
            metadata[$encoders][fieldIndex] = (typeof normalized === "string")
                ? (encode as any)[normalized]
                : makeQuantizedEncoder((normalized as any).quantized);
        }
    },

    setFields<T extends { new (...args: any[]): InstanceType<T> } = any>(target: T, fields: { [field in keyof InstanceType<T>]?: DefinitionType }) {
        // A class that does not extend Schema reads its tree / refId through the
        // same prototype accessors (inherited ones count).
        if (!($changes in target.prototype)) { defineRefAccessors(target.prototype); }
        // for inheritance support
        const constructor = target.prototype.constructor;
        TypeContext.register(constructor);

        const parentClass = Object.getPrototypeOf(constructor);
        const parentMetadata = parentClass && parentClass[Symbol.metadata];
        const metadata = Metadata.initialize(constructor);

        // Use Schema's methods if not defined in the class
        if (!constructor[$track]) { constructor[$track] = Schema[$track]; }
        if (!constructor.prototype.toJSON) { constructor.prototype.toJSON = Schema.prototype.toJSON; }

        //
        // detect index for this field, considering inheritance
        //
        let fieldIndex = metadata[$numFields] // current structure already has fields defined
            ?? (parentMetadata && parentMetadata[$numFields]) // parent structure has fields defined
            ?? -1; // no fields defined

        fieldIndex++;

        // Pre-computed encoder function table: metadata[$encoders][fieldIndex] = encode.uint8 etc.
        if (!metadata[$encoders]) {
            Object.defineProperty(metadata, $encoders, {
                value: parentMetadata?.[$encoders] ? [...parentMetadata[$encoders]] : [],
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }

        for (const field in fields) {
            // metadata inherits the parent's, so this also catches a redeclared parent field
            if (metadata[field] !== undefined) {
                throw new Error(`@colyseus/schema: Duplicate '${field}' definition on '${constructor.name || "(anonymous)"}'.`);
            }
            Metadata.defineField(constructor, metadata, fieldIndex, field, fields[field] as DefinitionType);
            fieldIndex++;
        }

        return target;
    },

    isDeprecated(metadata: any, field: string) {
        return metadata[field].deprecated === true;
    },

    initialize(constructor: any) {
        const parentClass = Object.getPrototypeOf(constructor);
        const parentMetadata: Metadata = parentClass[Symbol.metadata];

        let metadata: Metadata = constructor[Symbol.metadata] ?? Object.create(null);

        // make sure inherited classes have their own metadata object.
        if (!isSchemaBase(parentClass) && metadata === parentMetadata) {
            metadata = Object.create(null);

            if (parentMetadata) {
                //
                // assign parent metadata to current
                //
                Object.setPrototypeOf(metadata, parentMetadata);

                // $numFields
                Object.defineProperty(metadata, $numFields, {
                    value: parentMetadata[$numFields],
                    enumerable: false,
                    configurable: true,
                    writable: true,
                });

                // $viewFieldIndexes / $fieldIndexesByViewTag
                if (parentMetadata[$viewFieldIndexes] !== undefined) {
                    Object.defineProperty(metadata, $viewFieldIndexes, {
                        value: [...parentMetadata[$viewFieldIndexes]],
                        enumerable: false,
                        configurable: true,
                        writable: true,
                    });
                    Object.defineProperty(metadata, $fieldIndexesByViewTag, {
                        value: { ...parentMetadata[$fieldIndexesByViewTag] },
                        enumerable: false,
                        configurable: true,
                        writable: true,
                    });
                }

                // per-class arrays the subclass extends independently
                for (const key of INHERITED_ARRAY_KEYS) {
                    const list = parentMetadata[key] as unknown as any[] | undefined;
                    if (list !== undefined) {
                        Object.defineProperty(metadata, key, {
                            value: [...list],
                            enumerable: false,
                            configurable: true,
                            writable: true,
                        });
                    }
                }

                // $descriptors
                Object.defineProperty(metadata, $descriptors, {
                    value: { ...parentMetadata[$descriptors] },
                    enumerable: false,
                    configurable: true,
                    writable: true,
                });

                ownInheritedAccessors(constructor, metadata);
            }
        }

        Object.defineProperty(constructor, Symbol.metadata, {
            value: metadata,
            writable: false,
            configurable: true
        });

        return metadata;
    },

    isValidInstance(klass: any) {
        return (
            klass.constructor[Symbol.metadata] &&
            Object.prototype.hasOwnProperty.call(klass.constructor[Symbol.metadata], $numFields) as boolean
        );
    },

    getFields(klass: any) {
        const metadata: Metadata = klass[Symbol.metadata];
        const fields: any = {};
        for (let i = 0; i <= metadata[$numFields]; i++) {
            fields[metadata[i].name] = metadata[i].type;
        }
        return fields;
    },

    hasViewTagAtIndex(metadata: Metadata, index: number) {
        return metadata?.[$viewFieldIndexes]?.includes(index);
    },

    hasUnreliableAtIndex(metadata: Metadata, index: number) {
        return metadata?.[$unreliableFieldIndexes]?.includes(index);
    },

    hasPatchOnlyAtIndex(metadata: Metadata, index: number) {
        return metadata?.[$patchOnlyFieldIndexes]?.includes(index);
    },

    hasFullStateOnlyAtIndex(metadata: Metadata, index: number) {
        return metadata?.[$fullStateOnlyFieldIndexes]?.includes(index);
    },

    hasStreamAtIndex(metadata: Metadata, index: number) {
        return metadata?.[$streamFieldIndexes]?.includes(index);
    }
}