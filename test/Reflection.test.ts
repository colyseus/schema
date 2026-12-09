import * as util from "util";
import * as assert from "assert";
import { Reflection, Schema, type, MapSchema, ArraySchema, $changes, TypeContext, Decoder, entity, schema, t, Encoder } from "../src";
import { InputEncoder, InputDecoder } from "../src/input";
import { createInstanceFromReflection, encodeAndAssertEquals, getEncoder } from "./Schema";
import { populateReflection } from "../src/Reflection";

// `$values` is shared cross-bundle via Symbol.for. Re-derive locally
// for the white-box assertion in the encode-source tests below.
const $values = Symbol.for("$values");

/**
 * No filters example
 */
class Player extends Schema {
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

describe("Reflection", () => {

    it("should allow to encode and decode empty structures", () => {
        class EmptyState extends Schema {}
        const state = new EmptyState();

        const reflected = new Reflection();
        const encoder = getEncoder(state);

        const encoded = Reflection.encode(encoder);
        console.log(Array.from(encoded));

        reflected.decode(encoded.subarray(1)); // past the protocol version prefix
        assert.strictEqual(reflected.types.length, 1);
    });

    it("should encode schema definitions", () => {
        const state = new State();

        const reflected = new Reflection();
        reflected.decode(Reflection.encode(getEncoder(state)).subarray(1)); // past the protocol version prefix

        assert.deepStrictEqual(
            reflected.toJSON(),
            {
                types: [
                    {
                        id: 0,
                        fields: [
                            { name: 'fieldString', type: 'string' },
                            { name: 'fieldNumber', type: 'number' },
                            { name: 'player', type: 'ref', referencedType: 1 },
                            { name: 'arrayOfPlayers', type: 'array', referencedType: 1 },
                            { name: 'mapOfPlayers', type: 'map', referencedType: 1 }
                        ]
                    },
                    {
                        id: 1,
                        fields: [
                            { name: 'name', type: 'string' },
                            { name: 'x', type: 'number' },
                            { name: 'y', type: 'number' }
                        ]
                    }
                ]
            }
        );
    });

    it("reflected fields must initialize as undefined", () => {
        const state = new State();
        const stateReflected = createInstanceFromReflection(state);

        assert.strictEqual(stateReflected.arrayOfPlayers, undefined);
        assert.strictEqual(stateReflected.mapOfPlayers, undefined);
        assert.strictEqual(stateReflected.player, undefined);
        assert.strictEqual(stateReflected.toJSON().fieldNumber, undefined);
        assert.strictEqual(stateReflected.fieldString, undefined);
    });

    it("should decode schema and be able to use it", () => {
        const state = new State();
        const stateReflected = createInstanceFromReflection(state);

        state.fieldString = "Hello world!";
        state.fieldNumber = 10;
        state.player = new Player("directly referenced player", 1, 1);
        state.mapOfPlayers = new MapSchema({
            'one': new Player("player one", 2, 2),
            'two': new Player("player two", 3, 3)
        })
        state.arrayOfPlayers = new ArraySchema(new Player("in array", 4, 4));

        stateReflected.decode(state.encode());

        assert.strictEqual(stateReflected.fieldString, "Hello world!");
        assert.strictEqual(stateReflected.fieldNumber, 10);

        assert.strictEqual(stateReflected.player.name, "directly referenced player");
        assert.strictEqual(stateReflected.player.x, 1);
        assert.strictEqual(stateReflected.player.y, 1);

        assert.strictEqual(Array.from(stateReflected.mapOfPlayers.keys()).length, 2);
        assert.strictEqual(stateReflected.mapOfPlayers.get('one').name, "player one");
        assert.strictEqual(stateReflected.mapOfPlayers.get('one').x, 2);
        assert.strictEqual(stateReflected.mapOfPlayers.get('one').y, 2);
        assert.strictEqual(stateReflected.mapOfPlayers.get('two').name, "player two");
        assert.strictEqual(stateReflected.mapOfPlayers.get('two').x, 3);
        assert.strictEqual(stateReflected.mapOfPlayers.get('two').y, 3);

        assert.strictEqual(stateReflected.arrayOfPlayers.length, 1);
        assert.strictEqual(stateReflected.arrayOfPlayers[0].name, "in array");
        assert.strictEqual(stateReflected.arrayOfPlayers[0].x, 4);
        assert.strictEqual(stateReflected.arrayOfPlayers[0].y, 4);
    });

    it("reflected fields are prototype accessors, like class-built ones", () => {
        const state = new State();
        state.fieldNumber = 10;
        state.player = new Player("p", 1, 1);
        const stateReflected = createInstanceFromReflection(state);
        encodeAndAssertEquals(state, stateReflected);

        assert.strictEqual(Object.prototype.hasOwnProperty.call(stateReflected, "fieldNumber"), false); // the root also holds the test's `_decoder`
        assert.deepStrictEqual(Object.keys(stateReflected.player), []);

        stateReflected.fieldNumber = 11;
        assert.strictEqual(stateReflected.fieldNumber, 11);
    });

    it("should support inheritance", () => {
        class Point extends Schema {
            @type("number") x: number;
            @type("number") y: number;
        }

        class Player extends Point {
            @type("string") name: string;
        }

        class MyState extends Schema {
            @type([Point]) points = new ArraySchema<Point>();
            @type([Player]) players = new ArraySchema<Player>();
        }

        const reflected = new Reflection();
        const encoded = Reflection.encode(getEncoder(new MyState()));
        reflected.decode(encoded.subarray(1)); // past the protocol version prefix

        assert.deepStrictEqual(reflected.toJSON(), {
            types: [
                {
                    id: 0,
                    fields: [
                        { name: 'points', type: 'array', referencedType: 1 },
                        { name: 'players', type: 'array', referencedType: 2 }
                    ]
                },
                {
                    id: 1,
                    fields: [
                        { name: 'x', type: 'number' },
                        { name: 'y', type: 'number' },
                    ]
                },
                {
                    id: 2,
                    extendsId: 1,
                    fields: [
                        { name: 'name', type: 'string' }
                    ]
                }
            ]
        });
    });

    it("should reflect map of primitive type", () => {
        class MyState extends Schema {
            @type({ map: "string" })
            mapOfStrings: MapSchema<string> = new MapSchema();
        }

        const state = new MyState();
        const decodedState = createInstanceFromReflection(state);

        state.mapOfStrings.set('one', "one");
        state.mapOfStrings.set('two', "two");
        decodedState.decode(state.encode());

        assert.strictEqual(JSON.stringify(decodedState), '{"mapOfStrings":{"one":"one","two":"two"}}');
    });

    it("should reflect the key type of number-keyed maps (absent for string keys)", () => {
        class Item extends Schema {
            @type("string") name: string;
        }
        class MyState extends Schema {
            @type({ map: Item, key: "number" }) byId = new MapSchema<Item, number>();
            @type({ map: "number", key: "int32" }) scores = new MapSchema<number, number>();
            @type({ map: Item }) byName = new MapSchema<Item>();
        }

        const state = new MyState();
        const encoder = new Encoder(state);
        const reflection = new Reflection();
        populateReflection(reflection, encoder.context, MyState);
        const fields = reflection.types.find((t) => t.id === encoder.context.getTypeId(MyState)).fields;
        assert.strictEqual(fields.find((f) => f.name === "byId").keyType, "number");
        assert.strictEqual(fields.find((f) => f.name === "scores").keyType, "int32");
        assert.strictEqual(fields.find((f) => f.name === "byName").keyType, undefined);

        const decodedState = Reflection.decode<MyState>(Reflection.encode(encoder)).state;
        const metadata = (decodedState.constructor as any)[Symbol.metadata];
        assert.deepStrictEqual(metadata[metadata.byId].type.key, "number");
        assert.deepStrictEqual(metadata[metadata.scores].type.key, "int32");
        assert.strictEqual(metadata[metadata.byName].type.key, undefined);

        state.byId.set(42, new Item().assign({ name: "answer" }));
        state.scores.set(-7, 3);
        state.byName.set("x", new Item().assign({ name: "x" }));
        decodedState.decode(encoder.encodeAll());
        assert.deepStrictEqual(Array.from(decodedState.byId.keys()), [42]);
        assert.deepStrictEqual(Array.from(decodedState.scores.keys()), [-7]);
        assert.deepStrictEqual(Array.from(decodedState.byName.keys()), ["x"]);
        assert.strictEqual(decodedState.byId.get(42).name, "answer");
    });

    it("should reflect array of primitive type", () => {
        class MyState extends Schema {
            @type([ "string" ])
            arrayOfStrings: ArraySchema<string> = new ArraySchema();
        }

        const state = new MyState();
        const decodedState = createInstanceFromReflection(state);

        state.arrayOfStrings.push("one")
        state.arrayOfStrings.push("two");
        decodedState.decode(state.encode());

        assert.strictEqual(JSON.stringify(decodedState), '{"arrayOfStrings":["one","two"]}');
    });

    it("should reflect and be able to use multiple structures of primitive tyes", () => {
        class MyState extends Schema {
            @type("string") currentTurn: string;
            @type({ map: "number" }) players: MapSchema<number>;
            @type(["number"]) board: ArraySchema<number>;
            @type("string") winner: string;
            @type("boolean") draw: boolean;
        }

        const state = new MyState();
        state.currentTurn = "one";
        state.players = new MapSchema();
        state.board = new ArraySchema(0, 0, 0, 0, 0, 0, 0, 0, 0);
        state.players.set('one', 1);

        const decodedState = createInstanceFromReflection(state);
        decodedState.decode(state.encodeAll());

        const decodedState2 = createInstanceFromReflection(state);
        decodedState2.decode(state.encodeAll());

        assert.strictEqual(JSON.stringify(decodedState), '{"currentTurn":"one","players":{"one":1},"board":[0,0,0,0,0,0,0,0,0]}');
        assert.strictEqual(JSON.stringify(decodedState2), '{"currentTurn":"one","players":{"one":1},"board":[0,0,0,0,0,0,0,0,0]}');
    });

    it("should support an inheritance with a Schema type without fields", () => {
        abstract class Component extends Schema {}
        class MyComponent extends Component {
            @type("number") num: number = Math.random();
        }

        class State extends Schema {
            @type({ map: Component }) components = new Map<string, Component>();
        }

        const state = new State();
        state.components.set("one", new MyComponent());
        state.components.set("two", new MyComponent());

        const decodedState = createInstanceFromReflection(state);
        assert.doesNotThrow(() => decodedState.decode(state.encode()));
    });

    it("should allow to be re-constructed from previous reflected state", () => {
        const state = new State();
        state.fieldString = "Hello world!";
        state.fieldNumber = 100;
        state.player = new Player().assign({ name: "p1", x: 1, y: 2 });
        state.arrayOfPlayers = new ArraySchema();
        state.arrayOfPlayers.push(new Player().assign({ name: "p2", x: 3, y: 4 }));
        state.mapOfPlayers = new MapSchema();
        state.mapOfPlayers.set("one", new Player().assign({ name: "p2", x: 3, y: 4 }));
        const encoded = state.encodeAll();

        // reflect each class through an Encoder over a spare instance: an Encoder takes over its
        // state, and decoding into a taken-over instance is unsupported (relay)
        const reflectClassOf = (s: Schema) => createInstanceFromReflection(s, new Encoder(new (s.constructor as any)()));
        const reflected1 = createInstanceFromReflection(state);
        const reflected2 = reflectClassOf(reflected1);
        const reflected3 = reflectClassOf(reflected2);
        const reflected4 = reflectClassOf(reflected3);

        reflected1.decode(encoded);
        reflected2.decode(encoded);
        reflected3.decode(encoded);
        reflected4.decode(encoded);

        assert.deepStrictEqual(state.toJSON(), reflected1.toJSON());
        assert.deepStrictEqual(state.toJSON(), reflected2.toJSON());
        assert.deepStrictEqual(state.toJSON(), reflected3.toJSON());
        assert.deepStrictEqual(state.toJSON(), reflected4.toJSON());
    });

    it("order of decoded types must follow inheritance order", () => {
        class Vector2D extends Schema {
            @type("number") x: number;
            @type("number") y: number;
        }
        class Health extends Schema {
            @type("number") max: number;
            @type("number") current: number;
        }
        class Entity extends Schema {
            @type("string") uuid: string;
            @type(Vector2D) position = new Vector2D();
        }
        class DynamicEntity extends Entity {
            @type(Health) health = new Health();
        }
        class Player extends DynamicEntity {
            @type("string") name: string;
        }

        @entity class SlimeEntity extends DynamicEntity { }

        abstract class EntitiesMap<T extends Entity = Entity> extends Schema {
            @type({ map: Entity }) entities = new MapSchema<T>();
        }

        class StaticEntitiesMap extends EntitiesMap {}
        class DynamicEntitiesMap<T extends DynamicEntity = DynamicEntity> extends EntitiesMap<T> {}
        class PlayerMap extends DynamicEntitiesMap<Player> {}

        class State extends Schema {
            @type(StaticEntitiesMap) staticEntities = new StaticEntitiesMap();
            @type(DynamicEntitiesMap) dynamicEntities = new DynamicEntitiesMap();
            @type(PlayerMap) players = new PlayerMap();
        }

        const state = new State();
        const encoded = Reflection.encode(getEncoder(state));

        const reflected = new Reflection();
        const decoder = new Decoder(reflected);
        decoder.decode(encoded, { offset: 1 }); // past the protocol version prefix

        const types = reflected.types;
        assert.strictEqual(11, types.length)

        const addedTypeIds = new Set<number>();

        types.forEach((type) => {
            addedTypeIds.add(type.id);

            if (type.extendsId !== undefined) {
                assert.ok(addedTypeIds.has(type.extendsId), "Base type must be added before its children");
            }
        });
    });

    describe("encode source compatibility (makeEncodable)", () => {

        it("makeEncodable + InputEncoder reliable+full mode round-trips into the original class", () => {
            const MoveInput = schema({
                seq: t.number(),
                x: t.number(),
                y: t.number(),
                jump: t.boolean(),
            });

            const bytes = Reflection.encode(new Encoder(new MoveInput()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            Reflection.makeEncodable(Reconstructed);

            const inst = new Reconstructed();
            inst.seq = 1;
            inst.x = 7;
            inst.y = 8;
            inst.jump = true;

            const ie = new InputEncoder(inst);
            const out = ie.encode();
            assert.ok(out.length > 0, "encoder must produce non-empty output");

            // Decode against the ORIGINAL class — what a Colyseus server does.
            const target = new MoveInput();
            new InputDecoder(target).decode(out);

            assert.strictEqual(target.seq, 1);
            assert.strictEqual(target.x, 7);
            assert.strictEqual(target.y, 8);
            assert.strictEqual(target.jump, true);
        });

        it("makeEncodable + InputEncoder unreliable+delta+ring delivers latest values", () => {
            const Inp = schema({ seq: t.number(), x: t.number() });

            const bytes = Reflection.encode(new Encoder(new Inp()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            Reflection.makeEncodable(Reconstructed);

            const inst = new Reconstructed();
            const ie = new InputEncoder(inst, { mode: "unreliable", historySize: 4 });

            inst.seq = 1; inst.x = 10; ie.encode();
            inst.seq = 2; inst.x = 20; ie.encode();
            const last = ie.encode(); // empty tick — ring still re-emits

            const target = new Inp();
            const dec = new InputDecoder(target);
            const seqs: number[] = [];
            dec.decodeAll(last, (s: any) => seqs.push(s.seq));

            // After draining the framed packet, target reflects the latest applied tick.
            assert.strictEqual(target.seq, 2);
            assert.strictEqual(target.x, 20);
            assert.ok(seqs.length >= 1);
        });

        it("makeEncodable lets reconstructed class drive a regular Encoder as state", () => {
            const State = schema({ tick: t.number(), name: t.string() });

            const bytes = Reflection.encode(new Encoder(new State()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            Reflection.makeEncodable(Reconstructed);

            const enc = new Encoder(new Reconstructed());
            (enc.state as any).tick = 42;
            (enc.state as any).name = "alice";
            const patch = enc.encodeAll();

            const target = new State();
            new Decoder(target).decode(patch);
            assert.strictEqual(target.tick, 42);
            assert.strictEqual(target.name, "alice");
        });

        it("without makeEncodable, InputEncoder rejects the reconstructed class", () => {
            const Inp = schema({ x: t.number() });

            const bytes = Reflection.encode(new Encoder(new Inp()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            // Decode-only Reflection.decode path: no $encoders, so
            // InputEncoder's primitive-only guard must throw.
            assert.throws(
                () => new InputEncoder(new Reconstructed()),
                /non-primitive field/,
            );
        });

        it("after makeEncodable, primitive setters route through $values and $encoders is populated", () => {
            const Inp = schema({ x: t.number() });

            const bytes = Reflection.encode(new Encoder(new Inp()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            Reflection.makeEncodable(Reconstructed);

            const meta: any = Reconstructed[Symbol.metadata];
            // $encoders populated for the primitive field at index 0.
            const encodersKey = Object.getOwnPropertyNames(meta).find((k: string) => k.includes("encoders"));
            assert.ok(encodersKey, "metadata should expose an $encoders slot");
            assert.strictEqual(typeof meta[encodersKey!][0], "function");

            // Setter routes the assignment into instance[$values][0].
            const inst = new Reconstructed();
            inst.x = 99;
            assert.strictEqual((inst as any)[$values][0], 99);
        });

        it("makeEncodable is idempotent", () => {
            const Inp = schema({ x: t.number(), y: t.number() });

            const bytes = Reflection.encode(new Encoder(new Inp()));
            const Reconstructed = Reflection.decode(bytes).state.constructor as any;

            Reflection.makeEncodable(Reconstructed);
            Reflection.makeEncodable(Reconstructed); // second call must not throw

            const inst = new Reconstructed();
            inst.x = 3;
            inst.y = 4;

            const out = new InputEncoder(inst).encode();
            const target = new Inp();
            new InputDecoder(target).decode(out);
            assert.strictEqual(target.x, 3);
            assert.strictEqual(target.y, 4);
        });

    });

});