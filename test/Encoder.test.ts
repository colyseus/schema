import * as assert from "assert";
import { MapSchema, Schema, type, ArraySchema, defineTypes, Reflection, Encoder, $changes } from "../src";

import { State, Player, getCallbacks, assertDeepStrictEqualEncodeAll, createInstanceFromReflection } from "./Schema";
import { collected } from "./helpers/test_helpers";
import { encode, utf8LengthFallback } from "../src/encoding/encode";
import { decode } from "../src/encoding/decode";

describe("Encoder", () => {
    const bufferSize = Encoder.BUFFER_SIZE;

    before(() => Encoder.BUFFER_SIZE = 16);
    after(() => Encoder.BUFFER_SIZE = bufferSize);

    it("releases encoder state after attaching a child collection", async () => {
        assert.ok(await collected(() => {
            const state = new State();
            const encoder = new Encoder(state);
            state.arrayOfPlayers = new ArraySchema(new Player());
            return [state, encoder.root];
        }));
    });

    it("should resize buffer", () => {
        const state = new State();

        state.mapOfPlayers = new MapSchema<Player>();
        for (let i=0;i<5000;i++) {
            state.mapOfPlayers.set("player" + i, new Player().assign({
                name: "Player " + i,
                x: 50 * i,
                y: 50 * i,
            }));
        }

        const decodedState = createInstanceFromReflection(state);
        decodedState.decode(state.encode());
    });

    // what `useDefineForClassFields: true` emits for a class field
    const defineField = <T extends object>(ref: T, field: string, value: unknown) =>
        Object.defineProperty(ref, field, { value, writable: true, enumerable: true, configurable: true });

    it("should throw a clear error when a root field is an own property (useDefineForClassFields)", () => {
        class Item extends Schema {
            @type("string") name: string;
        }
        class GameState extends Schema {
            @type({ map: Item }) items = new MapSchema<Item>();
        }

        const state = defineField(new GameState(), "items", new MapSchema<Item>());

        const expected = /GameState\.items is an own property.*"useDefineForClassFields": false/;
        assert.throws(() => new Encoder(state), expected);
        assert.throws(() => new Encoder(state), expected, "a retry must not slip through");

        assert.doesNotThrow(() => new Encoder(new GameState()));
    });

    it("should warn once per class when an attached child's field is an own property", () => {
        class Inventory extends Schema {
            @type("number") gold: number;
        }
        class Hero extends Schema {
            @type({ map: Inventory }) stash = new MapSchema<Inventory>();
        }
        const shadowed = () => defineField(new Inventory(), "gold", 1);

        const hero = new Hero();
        new Encoder(hero);

        const warnings: string[] = [];
        const warn = console.warn;
        console.warn = (message: string) => { warnings.push(message); };
        try {
            hero.stash.set("a", shadowed());
            hero.stash.set("b", shadowed());
        } finally {
            console.warn = warn;
        }

        assert.strictEqual(warnings.length, 1);
        assert.match(warnings[0], /Inventory\.gold is an own property/);
        assert.strictEqual(hero.stash.size, 2);
    });

    describe("strings with lone surrogates", () => {
        // e.g. a string sliced mid-emoji
        const cases: Array<[string, string]> = [
            ["\uD83D", "\uFFFD"],
            ["\uDE00", "\uFFFD"],
            ["a\uD83Db", "a\uFFFDb"],
            ["x\uDE00y", "x\uFFFDy"],
            ["\uDE00\uD83D", "\uFFFD\uFFFD"],
            ["ok \uD83D\uDE00", "ok \uD83D\uDE00"],
        ];

        it("should write the same bytes as TextEncoder", () => {
            for (const [value] of cases) {
                const bytes: number[] = [];
                encode.utf8Write(bytes, value, { offset: 0 });
                assert.deepStrictEqual(bytes, Array.from(new TextEncoder().encode(value)), JSON.stringify(value));
            }
        });

        it("should count the same length in the browser fallback as Buffer.byteLength", () => {
            for (const [value] of cases) {
                assert.strictEqual(utf8LengthFallback(value), Buffer.byteLength(value), JSON.stringify(value));
            }
        });

        it("should not corrupt the values encoded after it", () => {
            for (const [value, expected] of cases) {
                const bytes: number[] = [];
                const it = { offset: 0 };
                encode.string(bytes, value, it);
                encode.string(bytes, "next", it);
                encode.number(bytes, 42, it);

                const readIt = { offset: 0 };
                assert.strictEqual(decode.string(bytes, readIt), expected, JSON.stringify(value));
                assert.strictEqual(decode.string(bytes, readIt), "next", JSON.stringify(value));
                assert.strictEqual(decode.number(bytes, readIt), 42, JSON.stringify(value));
                assert.strictEqual(readIt.offset, bytes.length, JSON.stringify(value));
            }
        });

        it("should decode the fields after a truncated name", () => {
            const state = new Player("Bob \uD83D", 42, 7);

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encodeAll());

            assert.strictEqual(decodedState.name, "Bob \uFFFD");
            assert.strictEqual(decodedState.x, 42);
            assert.strictEqual(decodedState.y, 7);
        });
    });

});
