import { isNumberType, PrimitiveType, schema, SchemaType } from "./annotations.js";
import { TypeContext } from "./types/TypeContext.js";
import { Metadata } from "./Metadata.js";
import { Iterator } from "./encoding/decode.js";
import type { Encoder } from "./encoder/Encoder.js";
import { Decoder } from "./decoder/Decoder.js";
import { Schema, isSchemaBase } from "./Schema.js";
import { t, FieldBuilder } from "./types/builder.js";
import { ArraySchema } from "./types/custom/ArraySchema.js";
import { $encodeDescriptor, $encodeReflection, $numFields, $slots, $values } from "./types/symbols.js";
import { dropNumber, markNumber, type FieldAccessor } from "./encoder/EncodeDescriptor.js";
import { treeOf } from "./encoder/ChangeTree.js";
import { isQuantizedType, resolveQuantize } from "./types/quantize.js";
import { PROTOCOL_VERSION } from "./encoding/spec.js";
import { readUvarint } from "./encoding/varint.js";

/**
 * Static methods available on Reflection
 */
interface ReflectionStatic {
    /**
     * Encodes the TypeContext of an Encoder into a buffer.
     *
     * @param encoder Encoder instance
     * @param it
     * @returns
     */
    encode: (encoder: Encoder, it?: Iterator) => Uint8Array;

    /**
     * Decodes the TypeContext from a buffer into a Decoder instance.
     *
     * @param bytes Reflection.encode() output
     * @param it
     * @returns Decoder instance
     */
    decode: <T extends Schema = Schema>(bytes: Uint8Array, it?: Iterator) => Decoder<T>;

    /**
     * Upgrade a class produced by `Reflection.decode` so its instances
     * can be used as encode sources (for `InputEncoder` or `Encoder`).
     *
     * `Reflection.decode` reconstructs classes with decode-only field
     * accessors — `inst.x = 7` stores the value untracked, and there is no
     * encoder table. Calling `makeEncodable(ctor)` installs the same
     * prototype accessor descriptors and `metadata[$encoders]` lookup table
     * that the `schema(...)` / `@type` builders install at class-definition
     * time.
     *
     * Idempotent. Pay-as-you-go: callers that only decode never invoke
     * this and pay nothing extra. Must be called BEFORE any instance of
     * the class is constructed and assigned to.
     */
    makeEncodable: (ctor: typeof Schema) => typeof Schema;
}

/**
 * Reflection
 */

/**
 * `t.quantized()` field descriptor as it rides the reflection handshake —
 * schema-typed (bit-exact float64 bounds), NOT a string grammar, so every
 * language port decodes it with the schema decoder it already has.
 */
export const QuantizedDescriptor = schema({
    min: t.float64(),
    max: t.float64(),
    bits: t.uint8(),
    mode: t.uint8(), // 0 = clamp, 1 = wrap
}, "QuantizedDescriptor");
export type QuantizedDescriptor = SchemaType<typeof QuantizedDescriptor>;

export const ReflectionField = schema({
    name: t.string(),
    type: t.string(),
    /** Type id of a Schema child, -1 for a primitive one (`.optional()`: its absence is the "primitive field" signal on decode). */
    referencedType: t.number().optional(),
    /** Primitive child of a collection (`array`/`map`/... of "string" etc.) —
     *  its own slot, replacing the legacy `"array:string"` colon packing. */
    childPrimitive: t.string(),
    /** Set only on `t.quantized()` fields (`.optional()` — no auto-instantiated
     *  default; its absence is the "not quantized" signal on decode). */
    quantized: t.ref(QuantizedDescriptor).optional(),
    /** Declared key type of a `map` field (`"number"`, `"int32"`, …). Absent
     *  for string-keyed maps, so their handshake bytes are unchanged. */
    keyType: t.string().optional(),
}, "ReflectionField");
export type ReflectionField = SchemaType<typeof ReflectionField>;

export const ReflectionType = schema({
    id: t.number(),
    /** Parent type id (`.optional()`: its absence is the "extends Schema" signal). */
    extendsId: t.number().optional(),
    fields: t.array(ReflectionField),
}, "ReflectionType");
export type ReflectionType = SchemaType<typeof ReflectionType>;

export const Reflection = schema({
    types: t.array(ReflectionType),
    rootType: t.number(),
}, "Reflection") as ReturnType<typeof schema<{
    types: FieldBuilder<ArraySchema<ReflectionType>, true, false>;
    rootType: FieldBuilder<number, false, false>;
}>> & ReflectionStatic;

export type Reflection = SchemaType<typeof Reflection>;

/**
 * Fill `reflection` with the type table of `context`, rooted at `rootCtor`.
 * Shared by every codec's handshake encoder (the v5 path keeps creating its
 * `Encoder` BEFORE populating so refIds — and therefore bytes — are unchanged).
 */
export function populateReflection(reflection: Reflection, context: TypeContext, rootCtor: typeof Schema): void {
    // rootType is usually the first schema passed to the Encoder
    // (unless it inherits from another schema)
    const rootType = context.schemas.get(rootCtor);
    if (rootType > 0) { reflection.rootType = rootType; }

    const includedTypeIds = new Set<number>();
    const pendingReflectionTypes: { [typeid: number]: ReflectionType[] } = {};

    // add type to reflection in a way that respects inheritance
    // (parent types should be added before their children)
    const addType = (type: ReflectionType) => {
        if (type.extendsId === undefined || includedTypeIds.has(type.extendsId)) {
            includedTypeIds.add(type.id);

            reflection.types.push(type);

            const deps = pendingReflectionTypes[type.id];
            if (deps !== undefined) {
                delete pendingReflectionTypes[type.id];
                deps.forEach((childType) => addType(childType));
            }
        } else {
            if (pendingReflectionTypes[type.extendsId] === undefined) {
                pendingReflectionTypes[type.extendsId] = [];
            }
            pendingReflectionTypes[type.extendsId].push(type);
        }
    };

    context.schemas.forEach((typeid, klass) => {
        const type = new ReflectionType();
        type.id = Number(typeid);

        // support inheritance
        const inheritFrom = Object.getPrototypeOf(klass);
        if (!isSchemaBase(inheritFrom)) {
            type.extendsId = context.schemas.get(inheritFrom);
        }

        const metadata = klass[Symbol.metadata];

        //
        // FIXME: this is a workaround for inherited types without additional fields
        // if metadata is the same reference as the parent class - it means the class has no own metadata
        //
        if (metadata !== inheritFrom[Symbol.metadata]) {
            // Walk by index rather than `for…in`: `@deprecated()` makes its
            // metadata slot non-enumerable, and dropping it from the payload
            // shifts every later field down one wire index on the peer.
            const numFields = (metadata[$numFields] ?? -1) as number;
            for (let index = 0; index <= numFields; index++) {
                const field = metadata[index];
                if (field === undefined) { continue; }

                const fieldName = field.name;

                // skip fields from parent classes
                if (!Object.prototype.hasOwnProperty.call(metadata, fieldName)) {
                    continue;
                }

                const reflectionField = new ReflectionField();
                reflectionField.name = fieldName;

                let fieldType: string;

                if (typeof (field.type) === "string") {
                    fieldType = field.type;

                } else if (isQuantizedType(field.type)) {
                    // Params ride as a schema-typed descriptor (bit-exact float64) —
                    // no string grammar for the peer (or a language port) to parse.
                    const d = field.type.quantized;
                    fieldType = "quantized";
                    const desc = new QuantizedDescriptor();
                    desc.min = d.min;
                    desc.max = d.max;
                    desc.bits = d.bits;
                    desc.mode = d.wrap ? 1 : 0;
                    reflectionField.quantized = desc;

                } else {
                    let childTypeSchema: typeof Schema;

                    //
                    // TODO: refactor below.
                    //
                    if (Schema.is(field.type)) {
                        fieldType = "ref";
                        childTypeSchema = field.type as typeof Schema;

                    } else {
                        fieldType = Object.keys(field.type)[0];

                        const keyType = (field.type as any).key;
                        if (fieldType === "map" && keyType !== undefined && keyType !== "string") {
                            reflectionField.keyType = keyType;
                        }

                        if (typeof (field.type[fieldType as keyof typeof field.type]) === "string") {
                            // primitive child gets its own slot (was packed as "array:string")
                            reflectionField.childPrimitive = field.type[fieldType as keyof typeof field.type] as string;

                        } else {
                            childTypeSchema = field.type[fieldType as keyof typeof field.type];
                        }
                    }

                    reflectionField.referencedType = (childTypeSchema)
                        ? context.getTypeId(childTypeSchema)
                        : -1;
                }

                reflectionField.type = fieldType;
                type.fields.push(reflectionField);
            }
        }

        addType(type);
    });

    // in case there are types that were not added due to inheritance
    for (const typeid in pendingReflectionTypes) {
        pendingReflectionTypes[typeid].forEach((type) =>
            reflection.types.push(type))
    }
}

/**
 * Handshake: `uvarint(PROTOCOL_VERSION)` followed by the `Reflection` schema
 * encoded with the codec itself — see `Encoder[$encodeReflection]`. Reached
 * through the instance instead of a static import, so a decoder-only bundle
 * keeps `Reflection` (the client handshake) without the whole encoder.
 */
Reflection.encode = function (encoder: Encoder, _it?: Iterator) {
    return encoder[$encodeReflection]();
};

Reflection.decode = function <T extends Schema = Schema>(bytes: Uint8Array, it: Iterator = { offset: 0 }): Decoder<T> {
    const first = bytes[it.offset];
    if (first >= 0x80) {
        // a pre-v6 handshake always starts with byte 0x80 (root field 0, op ADD)
        throw new Error(`@colyseus/schema: received a pre-v6 handshake — server and client must both run @colyseus/schema ${PROTOCOL_VERSION}.x`);
    }
    const version = readUvarint(bytes, it);
    if (version !== PROTOCOL_VERSION) {
        throw new Error(`@colyseus/schema: unsupported reflection protocol version ${version} (expected ${PROTOCOL_VERSION})`);
    }

    const reflection = new Reflection();
    new Decoder(reflection).decode(bytes, it);

    const { typeContext, state } = materializeReflection<T>(reflection);
    return new Decoder<T>(state, typeContext);
}

const slotAccessors: FieldAccessor[] = [];
const numberAccessors: FieldAccessor[] = [];

/**
 * A reflected field's accessor, shared by every reflected class (per field
 * index): the generated getter over `this[$slots][index]` — or, for a number
 * field (`numberField`), `this[$values][index]` — with an untracked setter. The
 * decoder writes such slots directly (`EncodeDescriptor.access`);
 * `makeEncodable` swaps in the tracked accessors.
 */
function slotAccessor(index: number, numberField: boolean): FieldAccessor {
    const accessors = numberField ? numberAccessors : slotAccessors;
    let accessor = accessors[index];
    if (accessor === undefined) {
        accessor = accessors[index] = numberField ? {
            get: function (this: any) { return this[$values][index]; },
            set: function (this: any, value: any) {
                // like the tracked setter: a number is stored with its presence bit, anything else clears the field
                const tree = treeOf(this);
                if (typeof value !== "number") { dropNumber(tree, index); return; }
                tree.values![index] = value;
                markNumber(tree, index);
            },
            enumerable: true, configurable: true, numberField: true,
        } : {
            get: function (this: any) { return this[$slots][index]; },
            set: function (this: any, value: any) { this[$slots][index] = value; },
            enumerable: true, configurable: true,
        };
    }
    return accessor;
}

/** Rebuild classes + a `TypeContext` from a decoded `Reflection`; returns the root instance. */
export function materializeReflection<T extends Schema = Schema>(reflection: Reflection): { typeContext: TypeContext, state: T } {
    const typeContext = new TypeContext();

    // 1st pass, initialize metadata + inheritance
    reflection.types.forEach((reflectionType) => {
        const parentClass: typeof Schema = typeContext.get(reflectionType.extendsId) ?? Schema;
        const schema: typeof Schema = class _ extends parentClass { };

        // register for inheritance support
        TypeContext.register(schema);

        typeContext.add(schema, reflectionType.id);
    }, {});

    // define fields
    const addFields = (schema: typeof Schema, metadata: Metadata, reflectionType: ReflectionType, parentFieldIndex: number) => {
        reflectionType.fields.forEach((field, i) => {
            const fieldIndex = parentFieldIndex + i;
            let type: any;

            if (field.quantized !== undefined) {
                // Schema-typed descriptor → resolved codec (validation stays in
                // resolveQuantize, same as the builder path).
                const q = field.quantized;
                type = { quantized: resolveQuantize({ min: q.min, max: q.max, bits: q.bits as 8 | 16 | 32, mode: q.mode === 1 ? "wrap" : "clamp" }) };

            } else if (field.referencedType !== undefined) {
                // Schema child by type id; a primitive child (referencedType -1)
                // rides its own childPrimitive slot.
                const refType: PrimitiveType = typeContext.get(field.referencedType)
                    ?? field.childPrimitive as PrimitiveType;

                if (field.type === "ref") {
                    type = refType;
                } else {
                    type = { [field.type]: refType };
                    if (field.type === "map" && field.keyType) type.key = field.keyType;
                }

            } else {
                type = field.type;
            }

            // (the handshake does not carry `.optional()`: a reflected number field always reads `0` while unset)
            const accessor = slotAccessor(fieldIndex, isNumberType(type));
            Metadata.addField(metadata, fieldIndex, field.name, type, accessor);
            Object.defineProperty(schema.prototype, field.name, accessor);
        });
    };

    // 2nd pass, set fields
    reflection.types.forEach((reflectionType) => {
        const schema = typeContext.get(reflectionType.id);

        // for inheritance support
        const metadata = Metadata.initialize(schema);

        const inheritedTypes: ReflectionType[] = [];

        let parentType: ReflectionType = reflectionType;
        do {
            inheritedTypes.push(parentType);
            parentType = reflection.types.find((t) => t.id === parentType.extendsId);
        } while (parentType);

        let parentFieldIndex = 0;

        inheritedTypes.reverse().forEach((reflectionType) => {
            // add fields from all inherited classes
            // TODO: refactor this to avoid adding fields from parent classes
            addFields(schema, metadata, reflectionType, parentFieldIndex);
            parentFieldIndex += reflectionType.fields.length;
        });
    });

    const state: T = new (typeContext.get(reflection.rootType || 0) as unknown as any)();

    return { typeContext, state };
}

Reflection.makeEncodable = function (ctor: typeof Schema): typeof Schema {
    const metadata: any = (ctor as any)[Symbol.metadata];
    if (!metadata) return ctor;

    const numFields = metadata[$numFields];
    if (numFields === undefined) return ctor;

    // Walk every field index across the inheritance chain. Repeat calls
    // are cheap: defineField overwrites the same descriptor and re-stamps
    // the same `metadata[$encoders]` slot (idempotent).
    for (let i = 0; i <= numFields; i++) {
        const field = metadata[i];
        if (!field) continue;
        Metadata.defineField(ctor, metadata, i, field.name, field.type);
    }

    // Drop the class's cached descriptor (built by any earlier construction
    // or decode) so the next read sees the upgraded accessors; refs decoded
    // before keep their record, whose access policy this does not change.
    delete (ctor as any)[$encodeDescriptor];

    return ctor;
};