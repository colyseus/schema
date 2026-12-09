import * as assert from "assert";

import { Schema, type, ArraySchema, MapSchema, Reflection, Iterator, StateView, view, $changes } from "../src";
import { Decoder } from "../src/decoder/Decoder";
import { Encoder } from "../src/encoder/Encoder";
import { readUvarint } from "../src/encoding/varint";
import { CallbackProxy, getDecoderStateCallbacks, SchemaCallbackProxy } from "../src/decoder/strategy/getDecoderStateCallbacks";

// augment Schema to add encode/decode methods
// (workaround to keep tests working while we don't migrate the tests to the new API)
declare module "../src/Schema" {
  interface Schema {
    encode(it?: Iterator): Uint8Array;
    encodeAll(): Uint8Array;
    decode(bytes: Uint8Array | Uint8Array[]): void;
  }
}


export function getCallbacks<T extends Schema>(state: T): (<F extends Schema>(instance: F) => CallbackProxy<F>) {
    return getDecoderStateCallbacks(getDecoder(state));
}

export function getDecoder<T extends Schema>(state: T) {
    // @ts-ignore
    if (!state['_decoder']) { state['_decoder'] = new Decoder<T>(state); }
    // @ts-ignore
    return state['_decoder'] as Decoder<T>;
}

export function encodeAndAssertEquals<T extends Schema>(state: T, decodedState: T) {
    const encoded = state.encode();
    decodedState.decode(encoded);
    assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
}

/**
 * This assertion simulates a new client joining the room, and receiving the initial state.
 */
export function assertDeepStrictEqualEncodeAll<T extends Schema>(state: T, assetRefIds: boolean = true) {
    const freshDecode = createInstanceFromReflection(state);
    const encodeAll = state.encodeAll();
    freshDecode.decode(encodeAll);
    assert.deepStrictEqual(freshDecode.toJSON(), state.toJSON());

    // assert ref counts
    if (assetRefIds) {
        assertRefIdCounts(state, freshDecode);
    }

    // // perform a regular encode right full decode
    // freshDecode.decode(state.encode());
    // assert.deepStrictEqual(freshDecode.toJSON(), state.toJSON());
}

/**
 * Assert the encoder and decoder agree on every reference:
 * - matching refCounts (encoder vs decoder), and
 * - no orphans — the decoder holds no reference the encoder has dropped
 *   (see `assertNoOrphanRefs`).
 */
export function assertRefIdCounts<T extends Schema>(source: T, target: T) {
    assertRefParity(getEncoder(source).root, getDecoder(target).root, () => Schema.debugRefIds(source));
}

/**
 * Root-level core of `assertRefIdCounts` + `assertNoOrphanRefs`: every
 * encoder refCount matches the decoder's, and the decoder holds no ref the
 * encoder considers dead. `detail` is appended to failure messages.
 */
export function assertRefParity(encoderRoot: { refCount: any, changeTrees: any }, decoderRoot: { refCount: any, refs: { get(refId: number): any, has(refId: number): boolean, keys(): IterableIterator<number> } }, detail: (() => string) | string = "") {
    const more = () => (typeof detail === "function") ? `\n${detail()}` : detail;
    for (const [refId, encoderRefCount] of encoderRoot.refCount as Iterable<[number, number]>) {
        const ref = encoderRoot.changeTrees.get(refId)?.ref;
        const decoderRefCount = decoderRoot.refCount.get(refId) ?? 0;
        assert.strictEqual(encoderRefCount, decoderRefCount, `refCount mismatch for '${ref?.constructor.name}' (refId: ${refId}) => (Encoder count: ${encoderRefCount}, Decoder count: ${decoderRefCount})${more()}`);
    }
    for (const refId of decoderRoot.refs.keys()) {
        assert.ok(
            encoderRoot.refCount.get(refId) > 0,
            `decoder holds orphan refId ${refId} (${decoderRoot.refs.get(refId)?.constructor.name}) — encoder refCount=${encoderRoot.refCount.get(refId) ?? "absent"}${more()}`,
        );
    }
}

/** One tick: encode, discard, and apply the patch on every decoder. Returns the patch. */
export function tick(encoder: Encoder, ...decoders: Decoder[]): Uint8Array {
    const patch = encoder.encode().slice();
    encoder.discardChanges();
    for (const decoder of decoders) decoder.decode(patch);
    return patch;
}

/** Walk a message: `[{ refId, run, len }]` (headers decoded like the Decoder does). */
export function chunksOf(bytes: Uint8Array) {
    const it = { offset: 0 };
    const out: Array<{ refId: number, run: boolean, len: number }> = [];
    let prev = -1;
    while (it.offset < bytes.byteLength) {
        const h = readUvarint(bytes, it);
        let refId: number;
        if (h % 2 === 1) refId = (h - 1) / 2;
        else { const z = h / 2; refId = prev + ((z % 2 === 1) ? -((z + 1) / 2) : z / 2); }
        prev = refId;
        const l = readUvarint(bytes, it);
        const len = (l - (l % 2)) / 2;
        out.push({ refId, run: l % 2 === 1, len });
        it.offset += len;
    }
    return out;
}

/**
 * `field` of `ref` never received a value: it is left out of `toJSON()` and
 * reads as nothing — `undefined`, or the `0` a number field reads while unset.
 */
export function assertUnset(ref: any, field: string, message?: string): void {
    assert.strictEqual(ref.toJSON()[field], undefined, message);
    const value = ref[field];
    assert.ok(value === undefined || value === 0, message ?? `"${field}" holds ${value}`);
}

/** Every reachable tree has an id of this Root, registered to itself (a collision overwrites the table entry). */
export function assertOwnIds(encoder: Encoder) {
    const seen = new Set<any>();
    const walk = (tree: any) => {
        if (seen.has(tree)) { return; }
        seen.add(tree);
        assert.notStrictEqual(tree.refId, undefined);
        assert.strictEqual(encoder.root.changeTrees.get(tree.refId), tree, `refId ${tree.refId} collides`);
        tree.forEachChild((child: any) => walk(child));
    };
    walk((encoder.state as any)[$changes]);
    assert.strictEqual(new Set([...seen].map((t) => t.refId)).size, seen.size);
}

/**
 * Assert the decoder isn't holding onto any reference the encoder has dropped.
 *
 * Complements `assertRefIdCounts`: that compares refCounts (and so catches an
 * encoder/decoder count mismatch), but a leak that survives only in the
 * decoder's `refs` Map — the structure `"refId not found"` reads from — after
 * its refCount entry is gone would slip past it. A decoder ref is an orphan
 * when the encoder no longer considers it live (`refCount[refId] > 0`).
 */
export function assertNoOrphanRefs<T extends Schema>(source: T, target: T) {
    const encoder = getEncoder(source);
    const decoder = getDecoder(target);

    for (const refId of decoder.root.refs.keys()) {
        assert.ok(
            encoder.root.refCount.get(refId) > 0,
            `decoder holds orphan refId ${refId} (${decoder.root.refs.get(refId)?.constructor.name}) — encoder refCount=${encoder.root.refCount.get(refId) ?? "absent"}
\n${Schema.debugRefIds(source)}`,
        );
    }
}

export function getEncoder<T extends Schema>(state: T) {
    // @ts-ignore
    if (!state['_encoder']) { state['_encoder'] = new Encoder(state); }
    // @ts-ignore
    return state['_encoder'] as Encoder;
}

export function createInstanceFromReflection<T extends Schema>(state: T, encoder?: Encoder<T>) {
    encoder ??= getEncoder(state);
    const decoder = Reflection.decode<T>(Reflection.encode(encoder));
    // @ts-ignore
    decoder.state['_decoder'] = decoder;
    return decoder.state;
}

Schema.prototype.encode = function(it: Iterator) {
    const encoder = getEncoder(this);
    const bytes = encoder.encode(it);
    encoder.discardChanges();
    return bytes;
}

Schema.prototype.decode = function(bytes: Uint8Array | Uint8Array[]) {
    // `encodeView` / `encodeAllView` return a `[shared, view]` pair
    return getDecoder(this).decode(bytes);
}

Schema.prototype.encodeAll = function() {
    return getEncoder(this).encodeAll();
}

export interface ClientWithState<T extends Schema> {
    state: T;
    view: StateView;
    decoder: Decoder<T>;
    $: SchemaCallbackProxy<T>;
    needFullEncode: boolean;
}

export function createClientWithView<T extends Schema>(from: T, stateView: StateView = new StateView(), encoder?: Encoder): ClientWithState<T> {
    const state = createInstanceFromReflection(from, encoder);
    const decoder = getDecoder(state);
    return {
        state,
        view: stateView,
        decoder,
        $: getDecoderStateCallbacks(decoder),
        needFullEncode: true,
    };
}

export function encodeAllForView<T extends Schema>(encoder: Encoder<T>, client: ClientWithState<T>, printEncodeAll?: boolean) {
    const buf = new Uint8Array(4096);
    const itAll = { offset: 0 };
    const fullEncode = encoder.encodeAll(itAll, buf);

    // console.log(`FULL ENCODE: (${fullEncode.length})`, Array.from(fullEncode));

    if (printEncodeAll) {
        const tmpState = createInstanceFromReflection(client.state);
        tmpState.decode(fullEncode);
        console.log("TMP STATE =>", tmpState);
        console.log({ fullEncode: Array.from(fullEncode) });
    }

    const sharedOffset = itAll.offset;
    const fullEncodeForView = joinSlices(encoder.encodeAllView(client.view, sharedOffset, itAll, buf));

    // console.log(`FULL ENCODE FOR VIEW: (${fullEncodeForView.length})`, Array.from(fullEncodeForView));

    client.state.decode(fullEncodeForView);
    client.needFullEncode = false;
}

export function encodeMultiple<T extends Schema>(encoder: Encoder<T>, state: T, clients: Array<ClientWithState<T>>) {
    // console.log("---- ENCODE MULTIPLE ----");

    // check if "encode all" is needed for each client.
    clients.map((client, i) => {
        // construct state if needed
        if (!client.state) { client.state = createInstanceFromReflection(state); }

        // decode full state if needed
        if (client.needFullEncode) {
            // console.log("> encodeAllForView()");
            encodeAllForView(encoder, client);
        }
    });

    const it = { offset: 0 };

    // perform shared encode
    // console.log("\n\n\n\n>> SHARED ENCODE!");
    encoder.encode(it);

    const sharedOffset = it.offset;
    const encodedViews = clients.map((client, i) => {
        // encode each view
        // console.log(">> encodeView()", i + 1);
        const encoded = joinSlices(encoder.encodeView(client.view, sharedOffset, it));
        client.state.decode(encoded);
        return encoded;
    });

    encoder.discardChanges();
    return encodedViews;
}

/** View encodes return `[shared, view]`; these helpers hand tests one buffer. */
export function joinSlices(encoded: Uint8Array | Uint8Array[]): Uint8Array {
    return Array.isArray(encoded) ? Encoder.concat(encoded) : encoded;
}

export function encodeAllMultiple<T extends Schema>(encoder: Encoder<T>, state: T, referenceClients: Array<{ state: Schema, view: StateView }>) {
    const clients = referenceClients.map((client) => createClientWithView(state, client.view));

    const it = { offset: 0 };

    // perform shared encode
    encoder.encodeAll(it);

    const sharedOffset = it.offset;
    const encodedViews = clients.map((client, i) => {
        if (!client.state) {
            client.state = createInstanceFromReflection(state);
        }

        // encode each view
        // console.log(`> ENCODE VIEW: client${i + 1}`);

        const encoded = joinSlices(encoder.encodeAllView(client.view, sharedOffset, it));
        client.state.decode(encoded);

        return encoded;
    });

    return { clients, encodedViews };
}

export function assertEncodeAllMultiple<T extends Schema>(encoder: Encoder<T>, state: T, referenceClients: Array<{ state: Schema, view: StateView }>) {
    const { clients, encodedViews } = encodeAllMultiple(encoder, state, referenceClients);

    referenceClients.forEach((referenceClient, i) => {
        assert.deepStrictEqual(referenceClient.state.toJSON(), clients[i].state.toJSON(), `client${i + 1} state mismatch`);
    });

    return encodedViews;
}

/**
 * No filters example
 */
export class Player extends Schema {
  @type("string") name: string;
  @type("number") x: number;
  @type("number") y: number;

  constructor (name?: string, x?: number, y?: number) {
    super();
    this.name = name;
    this.x = x;
    this.y = y;
  }
}

export class State extends Schema {
  @type('string') fieldString: string;
  @type('number') fieldNumber: number;
  @type(Player) player: Player;
  @type([ Player ]) arrayOfPlayers: ArraySchema<Player>;
  @type({ map: Player }) mapOfPlayers: MapSchema<Player>;
}

/**
 * Deep example
 */
export class Position extends Schema {
    @type("float32") x: number;
    @type("float32") y: number;
    @type("float32") z: number;

    constructor(x: number, y: number, z: number) {
        super();
        this.x = x;
        this.y = y;
        this.z = z;
    }
}

export class InheritanceParent extends Schema {
    @type(Position) standardChild: Position | undefined = undefined;
    @view() @type(Position) viewChild: Position | undefined = undefined;
    @type([Position]) arrayChild: ArraySchema<Position> = new ArraySchema<Position>();
}

export class InheritanceRoot extends Schema {
    @view() @type(InheritanceParent) parent = new InheritanceParent();
}

export class Another extends Schema {
    @type(Position) position: Position = new Position(0, 0, 0);
}

export class DeepEntity extends Schema {
    @type("string") name: string;
    @type(Another) another: Another = new Another();
}

export class DeepEntity2 extends DeepEntity { }

export class DeepChild extends Schema {
    @type(DeepEntity) entity = new DeepEntity();
}

export class DeepMap extends Schema {
    @type([DeepChild]) arrayOfChildren = new ArraySchema<DeepChild>();
}

export class DeepState extends Schema {
    @type({ map: DeepMap }) map = new MapSchema<DeepMap>();
}
