import * as assert from "assert";

import { State, Player, getCallbacks, getEncoder, createInstanceFromReflection, getDecoder, assertDeepStrictEqualEncodeAll, assertRefIdCounts, assertNoOrphanRefs, createClientWithView, encodeMultiple, encodeAndAssertEquals } from "./Schema";
import { ArraySchema, Schema, type, view, $changes, $refId, MapSchema, ChangeTree, OPERATION, schema, t } from "../src";

describe("ArraySchema Tests", () => {

    it("replacing ArraySchema reference should remove previous decoder reference", () => {
        class Player extends Schema {
            @type("string") name: string;
        }
        class State extends Schema {
            @type([Player]) players = new ArraySchema<Player>();
        }
        const state = new State();

        const decodedState = createInstanceFromReflection(state);
        const referenceTracker = getDecoder(decodedState).root;

        decodedState.decode(state.encode());
        const playersRefId = state.players[$refId];
        assert.ok(referenceTracker.refs.has(playersRefId));

        state.players = new ArraySchema();
        decodedState.decode(state.encode());
        assert.ok(!referenceTracker.refs.has(playersRefId));
    });

    describe("Internals", () => {
        it("Symbol.species", () => {
            assert.strictEqual(ArraySchema[Symbol.species], ArraySchema);
        });

        describe("property access through the Proxy", () => {
            class State extends Schema {
                @type(["number"]) numbers = new ArraySchema<number>();
            }

            // encoder side (`new ArraySchema()`) and decoder side
            // (`ArraySchema.initializeForDecoder()`) share one handler
            function createArrays() {
                const state = new State();
                state.numbers.push(10, 20, 30);
                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());
                return [
                    { side: "encoder", numbers: state.numbers as any },
                    { side: "decoder", numbers: decodedState.numbers as any },
                ];
            }

            it("reads elements by number and by index string", () => {
                for (const { side, numbers } of createArrays()) {
                    assert.strictEqual(numbers[0], 10, side);
                    assert.strictEqual(numbers[2], 30, side);
                    assert.strictEqual(numbers["0"], 10, side);
                    assert.strictEqual(numbers["2"], 30, side);
                    assert.strictEqual(numbers[3], undefined, side);
                    assert.strictEqual(numbers["3"], undefined, side);
                }
            });

            it("reads properties and methods by name", () => {
                for (const { side, numbers } of createArrays()) {
                    assert.strictEqual(numbers.length, 3, side);
                    assert.strictEqual(numbers["length"], 3, side);
                    assert.strictEqual(numbers.at(-1), 30, side);
                    assert.strictEqual(numbers.find((value: number) => value > 10), 20, side);
                    assert.strictEqual(numbers.includes(20), true, side);
                    assert.deepStrictEqual(numbers.map((value: number) => value / 10), [1, 2, 3], side);
                    assert.deepStrictEqual(numbers.toJSON(), [10, 20, 30], side);
                    assert.deepStrictEqual([...numbers], [10, 20, 30], side);
                    assert.strictEqual(numbers.constructor, ArraySchema, side);
                    assert.strictEqual(numbers.unknownProperty, undefined, side);
                }
            });

            it("reads names that start with a symbol character", () => {
                for (const { side, numbers } of createArrays()) {
                    assert.strictEqual(typeof numbers["$changeAt"], "function", side);
                    assert.strictEqual(numbers["$unknown"], undefined, side);
                }
            });

            it("number-like keys that are not an index read as undefined", () => {
                const keys = [
                    "Infinity", "+Infinity", "-Infinity", "NaN",
                    "", " ", " 1", "1 ", " 1", "﻿1",
                    "-1", "+1", "1.5", ".5", "01", "1e0", "0x1", "0b1",
                ];
                for (const { side, numbers } of createArrays()) {
                    for (const key of keys) {
                        assert.strictEqual(numbers[key], undefined, `${side}: ${JSON.stringify(key)}`);
                    }
                    assert.strictEqual(numbers[-1], undefined, side);
                    assert.strictEqual(numbers[1.5], undefined, side);
                    assert.strictEqual(numbers[Infinity], undefined, side);
                    assert.strictEqual(numbers[NaN], undefined, side);
                }
            });

            // all but the last pass isNaN(), yet none is a canonical index
            const NON_INDEX_KEYS = [
                "Infinity", "\u00A01", "\uFEFF1", "", " 1", "+1", "-1", "01", "1e0", "1.5",
                "customProperty",
            ];

            it("a key that is not an index is a plain property for set, get and `in`", () => {
                for (const key of NON_INDEX_KEYS) {
                    for (const { side, numbers } of createArrays()) {
                        const message = `${side}: ${JSON.stringify(key)}`;
                        assert.strictEqual(key in numbers, false, message);

                        numbers[key] = 7;

                        assert.strictEqual(numbers[key], 7, message);
                        assert.strictEqual(key in numbers, true, message);
                        assert.strictEqual(numbers.length, 3, message);
                        assert.deepStrictEqual(numbers.toJSON(), [10, 20, 30], message);
                    }
                }
            });

            it("writing a key that is not an index sends nothing to clients", () => {
                for (const key of NON_INDEX_KEYS) {
                    const state = new State();
                    state.numbers.push(10, 20, 30);
                    const encoder = getEncoder(state);
                    const decodedState = createInstanceFromReflection(state);
                    decodedState.decode(state.encode());

                    (state.numbers as any)[key] = 7;

                    assert.strictEqual(encoder.hasChanges, false, JSON.stringify(key));
                    decodedState.decode(state.encode());
                    assert.deepStrictEqual(decodedState.numbers.toJSON(), [10, 20, 30], JSON.stringify(key));
                }
            });

            it("nulling an index past the end sends nothing to clients", () => {
                const state = new State();
                state.numbers.push(10, 20, 30);
                const encoder = getEncoder(state);
                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());

                (state.numbers as any)[3] = null;
                (state.numbers as any)[10] = undefined;

                assert.strictEqual(encoder.hasChanges, false);
                assert.deepStrictEqual(state.numbers.toJSON(), [10, 20, 30]);
            });

            it("arr[-1] after shift() in the same patch stays in sync", () => {
                const state = new State();
                state.numbers.push(1, 2, 3);
                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());

                state.numbers.shift();
                (state.numbers as any)[-1] = 9;

                decodedState.decode(state.encode());
                assert.deepStrictEqual(decodedState.numbers.toJSON(), [2, 3]);
                assertDeepStrictEqualEncodeAll(state);
            });

            it("index writes and `in` still address the elements", () => {
                const state = new State();
                state.numbers.push(10, 20, 30);
                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());

                state.numbers[1] = 21;
                (state.numbers as any)["2"] = 31;

                assert.strictEqual(0 in state.numbers, true);
                assert.strictEqual("2" in state.numbers, true);
                assert.strictEqual(3 in state.numbers, false);
                assert.strictEqual("3" in state.numbers, false);
                assert.strictEqual("length" in state.numbers, true);

                decodedState.decode(state.encode());
                assert.deepStrictEqual(decodedState.numbers.toJSON(), [10, 21, 31]);

                state.numbers.length = 0;
                decodedState.decode(state.encode());
                assert.deepStrictEqual(decodedState.numbers.toJSON(), []);
            });
        });

        it("should allow to assign a regular array", () => {
            class State extends Schema {
                @type(['number']) cardIdsPool: number[];
            }

            const state = new State();
            state.cardIdsPool = [1, 2, 3, 4, 5];

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode())

            state.cardIdsPool = state.cardIdsPool.filter(id => id < 2);
            decodedState.decode(state.encode())

            assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
        })
    });

    describe("ArraySchema#shift()", () => {
        it("shift + push", () => {
            class State extends Schema {
                @type(["string"]) turns = new ArraySchema<string>();
            }

            const state = new State();
            state.turns.push("one");
            state.turns.push("two");
            state.turns.push("three");

            const decodedState = new State();
            decodedState.decode(state.encode());

            assert.strictEqual(3, state.turns.length);
            assert.strictEqual("one", state.turns[0]);
            assert.strictEqual("two", state.turns[1]);
            assert.strictEqual("three", state.turns[2]);

            state.turns.push(state.turns.shift());
            decodedState.decode(state.encode());

            assert.strictEqual("two", state.turns[0]);
            assert.strictEqual("three", state.turns[1]);
            assert.strictEqual("one", state.turns[2]);

            state.turns.push(state.turns.shift());
            decodedState.decode(state.encode());

            assert.strictEqual("three", state.turns[0]);
            assert.strictEqual("one", state.turns[1]);
            assert.strictEqual("two", state.turns[2]);

            state.turns.push(state.turns.shift());
            decodedState.decode(state.encode());

            assert.strictEqual("one", state.turns[0]);
            assert.strictEqual("two", state.turns[1]);
            assert.strictEqual("three", state.turns[2]);

            state.turns.clear();
            decodedState.decode(state.encode());
            assert.strictEqual(0, state.turns.length);
        });

        it("consecutive shift calls should not break 'encodeAll'", () => {
            class Entity extends Schema {
                @type("number") i: number;
            }
            class MyState extends Schema {
                @type([Entity]) entities: Entity[];
            }

            const state = new MyState();
            state.entities = [];

            for (let i = 0; i < 5; i++) {
                state.entities.push(new Entity().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode())

            const entitiesChangeTree: ChangeTree = state.entities[$changes];
            const collectAll = () => {
                const out: number[] = [];
                entitiesChangeTree.forEachLive((idx) => out.push(idx));
                return out;
            };
            // Full-sync iterates live items — after each shift, indexes
            // collapse toward the current array positions.
            assert.deepStrictEqual(collectAll(), [0, 1, 2, 3, 4]);

            state.entities.shift();
            assert.deepStrictEqual(collectAll(), [0, 1, 2, 3]);

            state.entities.shift();
            assert.deepStrictEqual(collectAll(), [0, 1, 2]);

            state.entities.shift();
            assert.deepStrictEqual(collectAll(), [0, 1]);

            state.entities.shift();
            assert.deepStrictEqual(collectAll(), [0]);

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode())
            assertRefIdCounts(state, decodedState);

            state.entities.shift();

            decodedState.decode(state.encode())
            assertRefIdCounts(state, decodedState);

            // encode all
            assertDeepStrictEqualEncodeAll(state);
        });

        it("shift + repopulate should not trigger refId not found", () => {
            class Entity extends Schema {
                @type("number") i: number;
            }
            class MyState extends Schema {
                @type([Entity]) entities: Entity[];
            }

            const state = new MyState();
            state.entities = [];

            const populate = (count: number = 100) => {
                for (let i = 0; i < count; i++) {
                    const entity = new Entity();
                    entity.i = i;
                    state.entities.push(new Entity().assign({ i }));
                }
            }

            populate();

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode())

            for (let i = 0; i < 1000; i++) {
                state.entities.forEach((entity) => entity.i++);
                state.entities.shift();

                // encode every other iteration
                if (i % 20 === 0) {
                    decodedState.decode(state.encode())
                }

                if (state.entities.length === 0) {
                    populate();
                }
            }

            decodedState.decode(state.encode())
            assertRefIdCounts(state, decodedState);

            // encode all
            assertDeepStrictEqualEncodeAll(state);
        });

        it("2: shift + repopulate should not trigger refId not found", () => {
            const Entity = schema({
                i: t.number()
            }, "Entity");
            const MyState = schema({
                entities: t.array(Entity)
            }, "MyState");

            const state = new MyState();
            state.entities = new ArraySchema();

            const populate = (count: number) => {
                for (let i = 0; i < count; i++) {
                    const ent = new Entity();
                    ent.i = i;
                    state.entities.push(ent);
                }
            }
            populate(100);

            // Define the sequence of lengths and their corresponding encode actions
            const encodeActions = [
                { length: 100, action: "FULL!" },
                { length: 95, action: "PATCH!" },
                { length: 89, action: "PATCH!" },
                { length: 83, action: "FULL!" },
                { length: 83, action: "PATCH!" },
                { length: 77, action: "PATCH!" },
                { length: 71, action: "PATCH!" },
                { length: 66, action: "FULL!" },
                { length: 65, action: "PATCH!" },
                { length: 59, action: "PATCH!" },
                { length: 53, action: "PATCH!" },
                { length: 46, action: "PATCH!" },
                { length: 46, action: "FULL!" },
                { length: 41, action: "PATCH!" },
                { length: 35, action: "PATCH!" }
            ];

            let actionIndex = 0;
            let newClient = createInstanceFromReflection(state); // Initial client
            newClient.decode(state.encodeAll()); // Initial FULL! decode

            for (let i = 0; i < 100; i++) {
                state.entities.forEach((entity) => entity.i++);
                state.entities.shift();

                // Check if the current length matches the next action in the sequence
                if (actionIndex < encodeActions.length && state.entities.length === encodeActions[actionIndex].length) {
                    if (encodeActions[actionIndex].action === "FULL!") {
                        newClient = createInstanceFromReflection(state); // New client for FULL!
                        newClient.decode(state.encodeAll());
                    } else if (encodeActions[actionIndex].action === "PATCH!") {
                        newClient.decode(state.encode()); // Use existing client for PATCH!
                    }
                    actionIndex++;
                }

                if (state.entities.length === 0) {
                    populate(100);
                    // After repopulating, check if the new length matches an action
                    if (actionIndex < encodeActions.length && state.entities.length === encodeActions[actionIndex].length) {
                        if (encodeActions[actionIndex].action === "FULL!") {
                            newClient = createInstanceFromReflection(state); // New client for FULL!
                            newClient.decode(state.encodeAll());
                        } else if (encodeActions[actionIndex].action === "PATCH!") {
                            newClient.decode(state.encode()); // Use existing client for PATCH!
                        }
                        actionIndex++;
                    }
                }
            }

            assertDeepStrictEqualEncodeAll(state);
        });

        it("mutate previous instance + shift", () => {
            /**
             * This test shows that flagging the `changeSet` item as `undefined`
             * is important at `encoder.root.removeChangeFromChangeSet()`
             *
             * By flagging the `changeSet` as `undefined`, it is required to
             * check if the ChangeTree is `undefined` at encoding time.  (see `if (!changeTree) { continue; }` at Encoder#encode() method)
             */

            class Entity extends Schema {
                @type("number") i: number;
            }
            class MyState extends Schema {
                @type([Entity]) entities: Entity[];
            }

            const state = new MyState();
            state.entities = [];

            for (let i = 0; i < 5; i++) {
                state.entities.push(new Entity().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode())

            for (let i = 0; i < 2; i++) {
                for (let j = 0; j < 2; j++) {
                    state.entities.forEach((entity) => entity.i++);
                    state.entities.shift();
                }
                decodedState.decode(state.encode());
            }

            assertDeepStrictEqualEncodeAll(state);
            assertRefIdCounts(state, decodedState);

            state.entities.shift();
            assertDeepStrictEqualEncodeAll(state);
        });

        it("encodeAll() + with enqueued encode() shifts with Schema children", () => {
            class Entity extends Schema {
                @type("number") thing: number;
            }
            class State extends Schema {
                @type([Entity]) entities: ArraySchema<Entity>;
            }

            const state = new State();
            state.entities = new ArraySchema<Entity>();

            const repopulateEntitiesArray = (count: number) => {
                for (let i = 0; i < count; i++) {
                    const ent = new Entity();
                    ent.thing = i;
                    state.entities.push(ent);
                }
            };
            repopulateEntitiesArray(35);

            function mutateAllAndShift(count: number = 6) {
                for (let i = 0; i < count; i++) {
                    state.entities.forEach((entity) => entity.thing++);
                    state.entities.shift();
                }
            }

            const decoded1 = createInstanceFromReflection(state);
            decoded1.decode(state.encodeAll());
            mutateAllAndShift(6);
            decoded1.decode(state.encode());
            mutateAllAndShift(6);
            decoded1.decode(state.encode());

            mutateAllAndShift(9);

            const decoded2 = createInstanceFromReflection(state);
            decoded2.decode(state.encodeAll());

            console.log("FULL STATE:", decoded2.toJSON())
            console.log("Pending operations:\n", Schema.debugChanges(state.entities));

            console.log("FULL REFS:", getDecoder(decoded2).root.refs.size, '=>', Array.from(getDecoder(decoded2).root.refs.keys()));

            mutateAllAndShift(3);
            decoded2.decode(state.encode());

            console.log("PATCH REFS:", getDecoder(decoded2).root.refs.size, '=>', Array.from(getDecoder(decoded2).root.refs.keys()));
            assert.deepStrictEqual(state.toJSON(), decoded2.toJSON());

            mutateAllAndShift(6);
            decoded2.decode(state.encode()); // TODO: this is triggering "refId not found"

            assert.deepStrictEqual(state.toJSON(), decoded2.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("mid-tick join: stale DELETEs in shared patch must not corrupt fresh client", () => {
            class Entity extends Schema {
                @type("number") thing: number;
            }
            class State extends Schema {
                @type([Entity]) entities = new ArraySchema<Entity>();
            }
            const mkEntity = (n: number) => {
                const e = new Entity();
                e.thing = n;
                return e;
            };

            const state = new State();
            for (let i = 0; i < 5; i++) state.entities.push(mkEntity(i));

            const oldClient = createInstanceFromReflection(state);
            oldClient.decode(state.encodeAll());
            oldClient.decode(state.encode());

            // tick in progress: deletions recorded, not yet broadcast
            state.entities.shift();
            state.entities.shift();

            // fresh client joins mid-tick — snapshot already reflects deletions
            const freshClient = createInstanceFromReflection(state);
            freshClient.decode(state.encodeAll());

            state.entities.shift();

            // same patch bytes broadcast to both
            const patch = state.encode();
            oldClient.decode(patch);
            freshClient.decode(patch);

            assert.deepStrictEqual(state.toJSON(), oldClient.toJSON());
            assert.deepStrictEqual(state.toJSON(), freshClient.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("same-tick interleaved index writes and shift()s (primitives)", () => {
            //
            // index writes record in items-space while shift() records in
            // tmpItems (wire) space — $wireIndex translates between them.
            //
            class State extends Schema {
                @type(["number"]) numbers = new ArraySchema<number>();
            }
            const state = new State();
            for (let i = 0; i < 10; i++) state.numbers.push(i);

            const client = createInstanceFromReflection(state);
            client.decode(state.encodeAll());
            client.decode(state.encode());

            // several [increment-all, shift] rounds inside one tick
            for (let round = 0; round < 3; round++) {
                for (let j = 0; j < state.numbers.length; j++) state.numbers[j]++;
                state.numbers.shift();
            }
            client.decode(state.encode());
            assert.deepStrictEqual(state.toJSON(), client.toJSON());

            // again across a second patch, mixed with push
            for (let round = 0; round < 2; round++) {
                for (let j = 0; j < state.numbers.length; j++) state.numbers[j]++;
                state.numbers.shift();
                state.numbers.push(100 + round);
            }
            client.decode(state.encode());
            assert.deepStrictEqual(state.toJSON(), client.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("same-tick shift/splice + push with Schema children", () => {
            class Entity extends Schema {
                @type("number") thing: number;
            }
            class State extends Schema {
                @type([Entity]) entities = new ArraySchema<Entity>();
            }
            const mkEntity = (n: number) => {
                const e = new Entity();
                e.thing = n;
                return e;
            };

            const state = new State();
            for (let i = 0; i < 3; i++) state.entities.push(mkEntity(i));
            const client = createInstanceFromReflection(state);
            client.decode(state.encodeAll());
            client.decode(state.encode());

            // churn: delete head + append new, one tick
            state.entities.shift();
            state.entities.push(mkEntity(99));
            client.decode(state.encode());
            assert.deepStrictEqual([1, 2, 99], client.entities.map((e) => e.thing));

            // move: remove first + re-append the SAME instance, one tick
            const first = state.entities[0];
            state.entities.splice(0, 1);
            state.entities.push(first);
            client.decode(state.encode());
            assert.deepStrictEqual([2, 99, 1], client.entities.map((e) => e.thing));
            assertRefIdCounts(state, client);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("replacing at an index after a same-tick shift (Schema children)", () => {
            //
            // arr[j] = x after a shift in the same tick: the replace must
            // record at the translated wire index ($wireIndex), and the
            // DELETE_BY_REFID for the shifted head must still resolve the
            // original item from its (unclobbered) tmpItems slot.
            //
            class Entity extends Schema {
                @type("number") thing: number;
            }
            class State extends Schema {
                @type([Entity]) entities = new ArraySchema<Entity>();
            }
            const mkEntity = (n: number) => {
                const e = new Entity();
                e.thing = n;
                return e;
            };

            const state = new State();
            for (let i = 0; i < 3; i++) state.entities.push(mkEntity(i));
            const client = createInstanceFromReflection(state);
            client.decode(state.encodeAll());
            client.decode(state.encode());

            state.entities.shift();
            state.entities[0] = mkEntity(90);
            client.decode(state.encode());
            assert.deepStrictEqual([90, 2], client.entities.map((e) => e.thing));
            assertRefIdCounts(state, client);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("mid-tick join with drained queue keeps primitive arrays in sync", () => {
            //
            // Primitive ops have no refId to make them idempotent — a fresh
            // client must only ever snapshot a DRAINED queue (colyseus 0.18:
            // broadcastPatch() before encodeAll on join). Under that
            // invariant, primitive arrays stay in sync through heavy churn.
            //
            class State extends Schema {
                @type(["number"]) numbers = new ArraySchema<number>();
            }
            const mutateAllAndShift = (state: State, count: number) => {
                for (let i = 0; i < count; i++) {
                    for (let j = 0; j < state.numbers.length; j++) state.numbers[j]++;
                    state.numbers.shift();
                }
            };

            const state = new State();
            for (let i = 0; i < 35; i++) state.numbers.push(i);

            state.encode(); // drain before first snapshot
            const oldClient = createInstanceFromReflection(state);
            oldClient.decode(state.encodeAll());

            mutateAllAndShift(state, 6);
            oldClient.decode(state.encode());
            mutateAllAndShift(state, 6);
            oldClient.decode(state.encode());

            mutateAllAndShift(state, 9);
            oldClient.decode(state.encode()); // drain to existing clients...
            const freshClient = createInstanceFromReflection(state);
            freshClient.decode(state.encodeAll()); // ...then snapshot

            mutateAllAndShift(state, 3);
            const patch1 = state.encode();
            oldClient.decode(patch1);
            freshClient.decode(patch1);
            assert.deepStrictEqual(state.toJSON(), oldClient.toJSON());
            assert.deepStrictEqual(state.toJSON(), freshClient.toJSON());

            mutateAllAndShift(state, 6);
            const patch2 = state.encode();
            oldClient.decode(patch2);
            freshClient.decode(patch2);
            assert.deepStrictEqual(state.toJSON(), oldClient.toJSON());
            assert.deepStrictEqual(state.toJSON(), freshClient.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });
    });

    it("should allow mutating primitive value by index", () => {
        class State extends Schema {
            @type(['number']) primativeArr = new ArraySchema<Number>()
        }

        const state = new State();
        const decodedState = createInstanceFromReflection(state);

        state.primativeArr.push(1);
        state.primativeArr.push(2);
        state.primativeArr.push(3);

        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.primativeArr.length);

        state.primativeArr[0] = -1
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.primativeArr.length);

        state.primativeArr[1] = -2
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.primativeArr.length);

        state.primativeArr[2] = -3
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.primativeArr.length);

        assert.deepStrictEqual(state.toJSON(), decodedState.toJSON());
        assertRefIdCounts(state, decodedState);
    });

    it("should allow mutating Schema value by index", () => {
        class Item extends Schema {
            @type('number') i: number;
        }
        class State extends Schema {
            @type([Item]) schemaArr = new ArraySchema<Item>()
        }

        const state = new State();
        const decodedState = createInstanceFromReflection(state);

        state.schemaArr.push(new Item().assign({ i: 1 }));
        state.schemaArr.push(new Item().assign({ i: 2 }));
        state.schemaArr.push(new Item().assign({ i: 3 }));

        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.schemaArr.length);

        state.schemaArr[0] = new Item({ i: -1 });
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.schemaArr.length);

        state.schemaArr[1] = new Item({ i: -2 })
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.schemaArr.length);

        state.schemaArr[2] = new Item({ i: -3 })
        decodedState.decode(state.encode());
        assert.strictEqual(3, decodedState.schemaArr.length);

        assert.deepStrictEqual(state.toJSON(), decodedState.toJSON());
        assertRefIdCounts(state, decodedState);
    });

    it("should not crash when pushing an undefined value", () => {
        class Block extends Schema {
            @type("number") num: number;
        }
        class State extends Schema {
            @type([Block]) blocks = new ArraySchema<Block>();
        }
        const state = new State();
        state.blocks.push(new Block().assign({ num: 1 }));
        state.blocks.push(undefined);

        const decodedState = new State();
        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.blocks.length, 1);
        assert.ok(decodedState.blocks.at(0) instanceof Block);
        assert.ok(decodedState.blocks.at(1) === undefined);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should trigger onAdd / onRemove properly on splice", () => {
        class Item extends Schema {
            @type("string") name: string = "no_name";
        }

        class State extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }

        const state: State = new State();
        state.items.push(new Item().assign({ name: "A" }));
        state.items.push(new Item().assign({ name: "B" }));
        state.items.push(new Item().assign({ name: "C" }));
        state.items.push(new Item().assign({ name: "D" }));
        state.items.push(new Item().assign({ name: "E" }));

        const decodedState = new State();
        const $ = getCallbacks(decodedState);

        let onAddCount = 0;
        let onRemoveCount = 0;
        let onChangeCount = 0;
        let removedItem: Item;
        $(decodedState).items.onAdd(() => onAddCount++);
        $(decodedState).items.onChange(() => onChangeCount++);
        $(decodedState).items.onRemove((item) => {
            removedItem = item;
            onRemoveCount++;
        });

        decodedState.decode(state.encodeAll());
        assert.strictEqual(5, onAddCount);
        assert.strictEqual(5, onChangeCount);

        // state.items.shift();
        state.items.splice(0, 1);

        decodedState.decode(state.encode());

        assert.strictEqual(1, onRemoveCount);
        assert.strictEqual(6, onChangeCount);
        assert.deepStrictEqual(["B", "C", "D", "E"], decodedState.items.map(it => it.name))
        assert.strictEqual("A", removedItem.name);

        state.items.splice(2, 1, new Item().assign({ name: "F" }));
        decodedState.decode(state.encode());

        assert.strictEqual(2, onRemoveCount);
        assert.strictEqual("D", removedItem.name);
        assert.strictEqual(7, onChangeCount);
        assert.deepStrictEqual(["B", "C", "F", "E"], decodedState.items.map(it => it.name))

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should encode array with two values", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(
            new Player("Jake Badlands"),
            new Player("Snake Sanders"),
        );

        const decodedState = new State();

        let encoded = state.encode();
        decodedState.decode(encoded);

        const jake = decodedState.arrayOfPlayers[0];
        const snake = decodedState.arrayOfPlayers[1];

        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.strictEqual(jake.name, "Jake Badlands");
        assert.strictEqual(snake.name, "Snake Sanders");

        state.arrayOfPlayers.push(new Player("Katarina Lyons"));
        encoded = state.encode();
        decodedState.decode(encoded);

        const tarquinn = decodedState.arrayOfPlayers[2];

        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);
        assert.strictEqual(decodedState.arrayOfPlayers[0], jake);
        assert.strictEqual(decodedState.arrayOfPlayers[1], snake);
        assert.strictEqual(tarquinn.name, "Katarina Lyons");

        state.arrayOfPlayers.pop();
        state.arrayOfPlayers[0].name = "Tarquinn"

        encoded = state.encode();
        // assert.deepStrictEqual(encoded, [3, 2, 1, 0, 0, 168, 84, 97, 114, 113, 117, 105, 110, 110, 193]);

        decodedState.decode(encoded);

        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.strictEqual(decodedState.arrayOfPlayers[0], jake);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Tarquinn");
        assert.strictEqual(decodedState.arrayOfPlayers[1], snake);
        assert.strictEqual(decodedState.arrayOfPlayers[2], undefined);
    });

    it("should allow to pop an array", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(new Player("Jake"), new Player("Snake"), new Player("Player 3"));

        const decodedState = new State();
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);
        state.arrayOfPlayers.pop();

        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.deepStrictEqual(decodedState.arrayOfPlayers.map(p => p.name), ["Jake", "Snake"]);
    });

    it("should allow to pop an array of numbers", () => {
        class State extends Schema {
            @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            @type("string") str: string;
        }

        const state = new State();
        state.arrayOfNumbers.push(1);
        state.arrayOfNumbers.push(2);
        state.arrayOfNumbers.push(3);
        state.arrayOfNumbers.push(4);

        const decodedState = new State();
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfNumbers.length, 4);
        assert.deepStrictEqual(decodedState.arrayOfNumbers.toArray(), [1,2,3,4]);

        state.arrayOfNumbers.pop();
        state.arrayOfNumbers.pop();

        state.str = "hello!";
        const encoded = state.encode();
        decodedState.decode(encoded);

        assert.strictEqual(decodedState.arrayOfNumbers.length, 2);
        assert.deepStrictEqual(decodedState.arrayOfNumbers.toArray(), [1, 2]);
        assert.strictEqual(decodedState.str, 'hello!');
    });

    describe("ArraySchema#shift()", () => {
        it("shift, push, splice", () => {
            class State extends Schema {
                @type(["string"]) turns = new ArraySchema<string>();
            }

            const state = new State();
            const decodedState = new State();
            const $ = getCallbacks(decodedState);

            state.turns[0] = "one";
            state.turns[1] = "two";
            state.turns[2] = "three";

            const onAddIndexes: Array<{ item: string, index: number }> = [];
            const onRemoveIndexes: Array<{ item: string, index: number }> = [];
            $(decodedState).turns.onAdd((item, index) => {
                console.log("ON ADD", { item, index });
                onAddIndexes.push({ item, index });
            });
            $(decodedState).turns.onRemove((item, index) => {
                console.log("ON REMOVE:", { item, index });
                onRemoveIndexes.push({ item, index });
            });

            decodedState.decode(state.encode());
            console.log("--- 1 ---")

            assert.strictEqual(3, state.turns.length);
            assert.strictEqual("one", state.turns[0]);
            assert.strictEqual("two", state.turns[1]);
            assert.strictEqual("three", state.turns[2]);
            assert.deepStrictEqual(
                [
                    { item: "one", index: 0 },
                    { item: "two", index: 1 },
                    { item: "three", index: 2 }
                ],
                onAddIndexes
            );

            state.turns.push(state.turns.shift());
            state.turns.splice(1, 1);
            decodedState.decode(state.encode());
            console.log("--- 2 ---")

            assert.strictEqual("two", state.turns[0]);
            assert.strictEqual("one", state.turns[1]);
            assert.strictEqual(undefined, state.turns[2]);
            // assert.deepStrictEqual(
            //     [
            //         { item: "one", index: 0 },
            //         { item: "two", index: 1 },
            //         { item: "three", index: 2 },
            //         { item: "one", index: 1 },
            //     ],
            //     onAddIndexes
            // );

            state.turns.push(state.turns.shift());
            decodedState.decode(state.encode());
            console.log("--- 3 ---")

            assert.strictEqual("one", state.turns[0]);
            assert.strictEqual("two", state.turns[1]);

            state.turns.push(state.turns.shift());
            decodedState.decode(state.encode());
            console.log("--- 4 ---")

            assert.strictEqual("two", state.turns[0]);
            assert.strictEqual("one", state.turns[1]);

            state.turns.clear();
            decodedState.decode(state.encode());
            console.log("--- 5 ---")

            assert.strictEqual(0, state.turns.length);

            assertDeepStrictEqualEncodeAll(state);
        });
    });

    describe("ArraySchema#unshift()", () => {
        it("only unshift", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1);
            state.arrayOfNumbers.push(2);
            state.arrayOfNumbers.push(3);
            state.arrayOfNumbers.push(4);

            const decodedState = new State();
            decodedState.decode(state.encode());

            // state.arrayOfNumbers.push(5)
            state.arrayOfNumbers.unshift(0);
            assert.strictEqual(0, state.arrayOfNumbers[0]);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2, 3, 4], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("consecutive unshift calls should not break 'encodeAll'", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1);
            state.arrayOfNumbers.push(2);
            state.arrayOfNumbers.push(3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.unshift(0);
            state.arrayOfNumbers.unshift(-1);
            assert.strictEqual(-1, state.arrayOfNumbers[0]);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([-1, 0, 1, 2, 3], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("multi-item unshift", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1, 2, 3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.unshift(-1, -2);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([-1, -2, 1, 2, 3], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("unshift with pending same-tick operations", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1, 2, 3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            // pending REPLACE + ADD get re-keyed past the inserts
            state.arrayOfNumbers[2] = 99;
            state.arrayOfNumbers.push(4);
            state.arrayOfNumbers.unshift(0);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2, 99, 4], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("consecutive unshift of Schema instances", () => {
            class Item extends Schema {
                @type("number") price: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }
            const mkItem = (price: number) => {
                const item = new Item();
                item.price = price;
                return item;
            };

            const state = new State();
            state.items.push(mkItem(1), mkItem(2));

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.items.unshift(mkItem(0));
            state.items.unshift(mkItem(-1));

            decodedState.decode(state.encode());
            assert.deepStrictEqual([-1, 0, 1, 2], decodedState.items.map((i) => i.price));
            assertRefIdCounts(state, decodedState);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("unshift interleaved with same-tick shift/pop", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1, 2, 3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            // pop leaves a staged delete; unshift must keep flags aligned
            state.arrayOfNumbers.pop();
            state.arrayOfNumbers.unshift(0);
            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2], decodedState.arrayOfNumbers.toJSON());

            state.arrayOfNumbers.shift();
            state.arrayOfNumbers.unshift(-1);
            decodedState.decode(state.encode());
            assert.deepStrictEqual([-1, 1, 2], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("clear + unshift in the same tick", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1, 2, 3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.clear();
            state.arrayOfNumbers.unshift(9);
            state.arrayOfNumbers.unshift(8);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([8, 9], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("consecutive unshift on a @view() filtered primitive array", () => {
            //
            // positional ADDs survive into the per-view encode pass — it must
            // drain the recorder in the same rebuilt (ascending) order as the
            // shared pass.
            //
            class ViewState extends Schema {
                @view() @type(["number"]) nums = new ArraySchema<number>();
            }
            const state = new ViewState();
            const encoder = getEncoder(state);
            state.nums.push(1, 2, 3);

            const client = createClientWithView(state);
            client.view.add(state.nums);
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual([1, 2, 3], client.state.nums.toJSON());

            state.nums.unshift(0);
            state.nums.unshift(-1);
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual([-1, 0, 1, 2, 3], client.state.nums.toJSON());

            // mixed same-tick ops
            state.nums[2] = 99;
            state.nums.push(4);
            state.nums.unshift(-2);
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual([-2, -1, 0, 99, 2, 3, 4], client.state.nums.toJSON());
        });

        it("push and unshift", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1);
            state.arrayOfNumbers.push(2);
            state.arrayOfNumbers.push(3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.push(4)
            state.arrayOfNumbers.unshift(0);
            assert.strictEqual(0, state.arrayOfNumbers[0]);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2, 3, 4], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("push, unshift, pop", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1);
            state.arrayOfNumbers.push(2);
            state.arrayOfNumbers.push(3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.push(4)
            state.arrayOfNumbers.unshift(0);
            state.arrayOfNumbers.pop();

            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2, 3], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("push, pop, unshift", () => {
            class State extends Schema {
                @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            }

            const state = new State();
            state.arrayOfNumbers.push(1);
            state.arrayOfNumbers.push(2);
            state.arrayOfNumbers.push(3);

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.arrayOfNumbers.push(4)
            state.arrayOfNumbers.pop();
            state.arrayOfNumbers.unshift(0);

            decodedState.decode(state.encode());
            assert.deepStrictEqual([0, 1, 2, 3], decodedState.arrayOfNumbers.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("push, shift, unshift", () => {
            class State extends Schema {
                @type(["number"]) cards = new ArraySchema<number>();
            }

            const state = new State();

            const decodedState = new State();
            decodedState.decode(state.encode());

            state.cards.push(1);
            state.cards.push(2);
            state.cards.shift();
            state.cards.unshift(3);

            assert.strictEqual(3, state.cards[0]);
            assert.strictEqual(3, state.cards.at(0));

            decodedState.decode(state.encode());

            assert.deepStrictEqual(decodedState.cards.toJSON(), state.cards.toJSON());

            assert.strictEqual(3, state.cards[0]);
            assert.strictEqual(3, state.cards[0]);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("push, pop -> encode -> unshift", () => {
            class State extends Schema {
                @type(["number"]) items = new ArraySchema<number>();
            }

            const state = new State();
            const decodedState = createInstanceFromReflection(state);

            state.items.push(1);
            // console.log('push(1)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.push(2);
            // console.log('push(2)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.push(3);
            // console.log('push(3)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.push(4);
            // console.log('push(4)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.push(5);
            // console.log('push(5)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.pop();
            // console.log('pop()', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.pop();
            // console.log('pop()', state.items[$changes].indexedOperations, state.items[$changes].changes);

            state.items.push(9);
            // console.log('push(9)', state.items[$changes].indexedOperations, state.items[$changes].changes);

            decodedState.decode(state.encode());

            assert.deepStrictEqual([ 1, 2, 3, 9 ], decodedState.items.toArray());
            assert.deepStrictEqual([ 1, 2, 3, 9 ], state.items.toArray());

            state.items.unshift(8)
            decodedState.decode(state.encode());

            assert.deepStrictEqual([8, 1, 2, 3, 9], decodedState.items.toArray());
            assert.deepStrictEqual([8, 1, 2, 3, 9], state.items.toArray());

            assertDeepStrictEqualEncodeAll(state);
        });
    });

    describe("ArraySchema#splice()", () => {
        it("splicing invalid index should be no-op", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 10; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(0, 1);
            state.items.splice(9, 1); // index 9 doesn't exist

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow to replace a single item", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 10; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(0, 1, new Item().assign({ i: 10 }));
            decodedState.decode(state.encode());

            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());
            assertDeepStrictEqualEncodeAll(state);
        });

        describe("inserting more items than deleted", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }
            class PrimitiveState extends Schema {
                @type(["number"]) items = new ArraySchema<number>();
            }

            const item = (i: number) => new Item().assign({ i });

            /** 10 items (0..9), already delivered to a client. */
            function setup() {
                const state = new State();
                for (let i = 0; i < 10; i++) { state.items.push(item(i)); }
                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());
                return { state, decodedState };
            }

            function assertInSync(state: State, decodedState: any, expected: number[]) {
                assert.deepStrictEqual(expected, state.items.map((entry) => entry.i));
                assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());
                assertRefIdCounts(state, decodedState);
                assertDeepStrictEqualEncodeAll(state);
            }

            it("should allow to replace 1 item and add another", () => {
                const { state, decodedState } = setup();

                state.items.splice(0, 1, item(10), item(11));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [10, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
            });

            it("should insert in the middle", () => {
                const { state, decodedState } = setup();

                state.items.splice(3, 1, item(10), item(11), item(12));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [0, 1, 2, 10, 11, 12, 4, 5, 6, 7, 8, 9]);
            });

            it("should insert at the end", () => {
                const { state, decodedState } = setup();

                state.items.splice(9, 1, item(10), item(11));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11]);
            });

            it("should insert without deleting (deleteCount = 0)", () => {
                const { state, decodedState } = setup();

                state.items.splice(0, 0, item(10));
                state.items.splice(5, 0, item(11), item(12));
                state.items.splice(state.items.length, 0, item(13));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [10, 0, 1, 2, 3, 11, 12, 4, 5, 6, 7, 8, 9, 13]);
            });

            it("should keep deleting more than inserted working", () => {
                const { state, decodedState } = setup();

                state.items.splice(0, 1, item(10)); // equal
                state.items.splice(4, 3, item(11)); // fewer
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [10, 1, 2, 3, 11, 7, 8, 9]);
            });

            it("should insert more than deleted with primitive children", () => {
                const state = new PrimitiveState();
                for (let i = 0; i < 10; i++) { state.items.push(i); }

                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());

                state.items.splice(0, 1, 10, 11);
                state.items.splice(6, 1, 12, 13);
                state.items.splice(2, 0, 14);
                decodedState.decode(state.encode());

                assert.deepStrictEqual([10, 11, 14, 1, 2, 3, 4, 12, 13, 6, 7, 8, 9], state.items.toJSON());
                assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());
                assertDeepStrictEqualEncodeAll(state);
            });

            it("should insert alongside other mutations in the same tick", () => {
                const { state, decodedState } = setup();

                state.items.unshift(item(90));
                state.items.splice(5, 1, item(10), item(11));
                state.items[3] = item(93);
                state.items.push(item(94));
                state.items.splice(0, 0, item(95));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [95, 90, 0, 1, 93, 3, 10, 11, 5, 6, 7, 8, 9, 94]);
            });

            it("should insert in the same tick the items were pushed", () => {
                const state = new State();
                for (let i = 0; i < 10; i++) { state.items.push(item(i)); }
                state.items.splice(2, 1, item(10), item(11));

                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode()); // single encode: push + splice

                assertInSync(state, decodedState, [0, 1, 10, 11, 3, 4, 5, 6, 7, 8, 9]);
            });

            it("should insert after a same-tick shift()", () => {
                const { state, decodedState } = setup();

                state.items.shift();
                state.items.splice(0, 1, item(10), item(11));
                decodedState.decode(state.encode());

                assertInSync(state, decodedState, [10, 11, 2, 3, 4, 5, 6, 7, 8, 9]);
            });
        });

        describe("arguments are normalized like Array#splice (#252)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }
            class PrimitiveState extends Schema {
                @type(["number"]) items = new ArraySchema<number>();
            }

            // args[2..] are inserted
            const cases: any[][] = [
                [-1, 1],
                [-1],
                [-2, 1, 9],
                [-1, 0, 9],
                [-10, 1],
                [-Infinity, 1],
                [1, -1, 9],
                [1.5, 1],
                [-0.5, 1],
                [NaN, 1],
                [1, 1.7, 9],
                [1, 10],
                [1, Infinity],
                [10, 1, 9],
                [0, undefined],
                [],
            ];

            /** `before` runs on both the native and the tracked array, in the splice's tick. */
            function run(isRef: boolean, args: any[], before?: (items: any) => void) {
                const wrap = (i: number) => isRef ? new Item().assign({ i }) : i;
                const unwrap = (v: any) => isRef ? v.i : v;
                const state: any = isRef ? new State() : new PrimitiveState();
                for (let i = 0; i < 4; i++) { state.items.push(wrap(i)); }

                const decodedState = createInstanceFromReflection(state);
                decodedState.decode(state.encode());

                const expected = [0, 1, 2, 3];
                before?.(expected);
                before?.(state.items);
                const expectedRemoved = expected.splice(...(args as [number, number]));

                const warn = console.warn;
                let warnings = 0;
                console.warn = () => { warnings++; };
                try {
                    const removed = state.items.splice(...args.map((v, i) => (i >= 2) ? wrap(v) : v));
                    assert.deepStrictEqual(removed.map(unwrap), expectedRemoved);
                    decodedState.decode(state.encode());
                } finally {
                    console.warn = warn;
                }

                assert.strictEqual(warnings, 0);
                assert.deepStrictEqual(state.items.map(unwrap), expected);
                assert.deepStrictEqual(decodedState.items.toJSON(), state.items.toJSON());
                if (isRef) { assertRefIdCounts(state, decodedState); }
                assertDeepStrictEqualEncodeAll(state);
            }

            for (const args of cases) {
                const label = `splice(${args.map(String).join(", ")})`;
                it(`primitives: ${label}`, () => run(false, args));
                it(`Schema children: ${label}`, () => run(true, args));
            }

            it("negative start after a same-tick shift()", () => {
                run(false, [-2, 1, 9], (items) => items.shift());
                run(true, [-2, 1, 9], (items) => items.shift());
            });
        });

        it("should allow consecutive splices (same place, 3 items)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 3; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow consecutive splices (same place, 10 items)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 10; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            state.items.splice(0, 1);
            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow consecutive splices (last 2)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 5; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(4, 1);
            state.items.splice(3, 1);

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow deleteCount to exceed actual length", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 10; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.items.splice(5, 15);

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow consecutive splices (forwards)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 10; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const itemsChangeTree = state.items[$changes];
            const checkItemsSameAsOperations = () => {
                let count = 0;
                itemsChangeTree.forEachLive((fieldIndex) => {
                    count++;
                    const value = itemsChangeTree.getValue(fieldIndex, true);
                    assert.ok(value);
                });
                assert.strictEqual(state.items.length, count);
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());
            checkItemsSameAsOperations();

            state.items.splice(0, 1);
            checkItemsSameAsOperations();

            state.items.splice(1, 1);
            checkItemsSameAsOperations();

            state.items.splice(2, 1);
            checkItemsSameAsOperations();

            state.items.splice(3, 1);
            checkItemsSameAsOperations();

            state.items.splice(4, 1);
            checkItemsSameAsOperations();

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow consecutive splices (backwards)", () => {
            class Item extends Schema {
                @type("number") i: number;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            for (let i = 0; i < 3; i++) {
                state.items.push(new Item().assign({ i }));
            }

            const itemsChangeTree = state.items[$changes];
            const checkItemsSameAsOperations = () => {
                let count = 0;
                itemsChangeTree.forEachLive((fieldIndex) => {
                    count++;
                    const value = itemsChangeTree.getValue(fieldIndex, true);
                    assert.ok(value);
                });
                assert.strictEqual(state.items.length, count);
            }

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());
            checkItemsSameAsOperations();

            state.items.splice(4, 1);
            checkItemsSameAsOperations();

            state.items.splice(3, 1);
            checkItemsSameAsOperations();

            state.items.splice(2, 1);
            checkItemsSameAsOperations();

            state.items.splice(1, 1);
            checkItemsSameAsOperations();

            state.items.splice(0, 1);
            checkItemsSameAsOperations();

            assertDeepStrictEqualEncodeAll(state);

            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });
    });

    it("push, splice, push", () => {
        class State extends Schema {
            @type(["number"]) cards = new ArraySchema<number>();
        }

        const state = new State();
        const decodedState = createInstanceFromReflection(state);
        const $ = getCallbacks(decodedState);

        const onAddIndexes: Array<{ item: number, index: number }> = [];
        const onRemoveIndexes: Array<{ item: number, index: number }> = [];
        $(decodedState).cards.onAdd((item, index) => onAddIndexes.push({ item, index }));
        $(decodedState).cards.onRemove((item, index) => onRemoveIndexes.push({ item, index }));

        decodedState.decode(state.encodeAll());

        state.cards.push(1);
        decodedState.decode(state.encode());

        assert.strictEqual(1, state.cards[0]);
        assert.deepStrictEqual([{ item: 1, index: 0 }], onAddIndexes);

        state.cards.splice(0, 1);
        decodedState.decode(state.encode());

        assert.strictEqual(undefined, state.cards[0]);
        assert.deepStrictEqual([{ item: 1, index: 0 }], onAddIndexes);

        state.cards.push(2);
        decodedState.decode(state.encode());
        assert.strictEqual(2, state.cards[0]);
        assert.deepStrictEqual([{ item: 1, index: 0 }, { item: 2, index: 0 }], onAddIndexes);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow using push/pop before encoding", () => {
        class State extends Schema {
            @type(["number"]) numbers = new ArraySchema<number>();
        }

        const state = new State();

        // push from 10 to 19.
        for (let i=10; i<19; i++) { state.numbers.push(i); }

        // pop last 4 values.
        state.numbers.pop();
        state.numbers.pop();
        state.numbers.pop();
        state.numbers.pop();

        const decoded = new State();
        decoded.decode(state.encode());

        assert.strictEqual(decoded.numbers.length, 5);
        assert.strictEqual(decoded.numbers[0], 10);
        assert.strictEqual(decoded.numbers[1], 11);
        assert.strictEqual(decoded.numbers[2], 12);
        assert.strictEqual(decoded.numbers[3], 13);
        assert.strictEqual(decoded.numbers[4], 14);

        // push from 20 to 29.
        for (let i=20; i<29; i++) { state.numbers.push(i); }

        // pop last 4 values.
        state.numbers.pop();
        state.numbers.pop();
        state.numbers.pop();
        state.numbers.pop();

        decoded.decode(state.encode());

        assert.strictEqual(decoded.numbers.length, 10);
        assert.strictEqual(decoded.numbers[0], 10);
        assert.strictEqual(decoded.numbers[1], 11);
        assert.strictEqual(decoded.numbers[2], 12);
        assert.strictEqual(decoded.numbers[3], 13);
        assert.strictEqual(decoded.numbers[4], 14);
        assert.strictEqual(decoded.numbers[5], 20);
        assert.strictEqual(decoded.numbers[6], 21);
        assert.strictEqual(decoded.numbers[7], 22);
        assert.strictEqual(decoded.numbers[8], 23);
        assert.strictEqual(decoded.numbers[9], 24);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow using push/pop between patches", () => {
        class State extends Schema {
            @type(["number"]) numbers = new ArraySchema<number>();
        }

        const state = new State();

        // push from 10 to 15.
        for (let i = 10; i < 15; i++) {
            state.numbers.push(i);
        }

        const decoded = new State();
        decoded.decode(state.encode());

        assert.strictEqual(decoded.numbers.length, 5);

        state.numbers.pop();
        state.numbers.pop();

        // push from 20 to 25.
        for (let i = 20; i < 25; i++) {
            state.numbers.push(i);
        }

        // remove latest ADD value
        state.numbers.pop();

        decoded.decode(state.encode());

        assert.strictEqual(decoded.numbers.length, 7);
        assert.strictEqual(decoded.numbers[0], 10);
        assert.strictEqual(decoded.numbers[1], 11);
        assert.strictEqual(decoded.numbers[2], 12);
        assert.strictEqual(decoded.numbers[3], 20);
        assert.strictEqual(decoded.numbers[4], 21);
        assert.strictEqual(decoded.numbers[5], 22);
        assert.strictEqual(decoded.numbers[6], 23);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should not encode a higher number of items than array actually have", () => {
        // Thanks @Ramus on Discord
        class State extends Schema {
            @type(["number"]) arrayOfNumbers = new ArraySchema<number>();
            @type(["number"]) anotherOne = new ArraySchema<number>();
        }

        const state = new State();

        state.arrayOfNumbers.push(0, 0, 0, 1, 1, 1, 2, 2, 2);
        assert.strictEqual(state.arrayOfNumbers.length, 9);

        //
        // TODO: when re-assigning another ArraySchema, the previous one is
        // still being held at the $root level.
        //
        // // state.arrayOfNumbers = new ArraySchema<number>(...[0, 0, 0, 1, 1, 1, 2, 2, 2]);
        // // assert.strictEqual(state.arrayOfNumbers.length, 9);

        // console.log("CHANGES (1) =>", dumpChanges(state));

        for (let i = 0; i < 5; i++) {
            const value = state.arrayOfNumbers.pop();
            state.anotherOne.push(value);
        }

        assert.strictEqual(state.arrayOfNumbers.length, 4);
        assert.strictEqual(state.anotherOne.length, 5);

        // console.log("CHANGES (2) =>", dumpChanges(state));

        const encoded = state.encode();
        // console.log("ENCODED:", encoded.length, encoded);

        const decodedState = new State();
        decodedState.decode(encoded);

        // console.log("DECODED =>", decodedState.toJSON());
        assert.strictEqual(decodedState.anotherOne.length, 5);
        assert.strictEqual(decodedState.arrayOfNumbers.length, 4);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to shift an array", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(new Player("Jake"), new Player("Snake"), new Player("Cyberhawk"));

        const decodedState = new State();
        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);

        const snake = decodedState.arrayOfPlayers[1];
        const cyberhawk = decodedState.arrayOfPlayers[2];

        // BATTLE OF MOVING INDEXES!

        state.arrayOfPlayers[1].name = "Snake updated!";
        // console.log("BEFORE SHIFT =>", state.arrayOfPlayers.toArray().map(n => n.name));
        state.arrayOfPlayers.shift();
        // console.log("AFTER SHIFT =>", state.arrayOfPlayers.toArray().map(n => n.name));
        state.arrayOfPlayers[1].name = "Cyberhawk updated!";

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Snake updated!");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "Cyberhawk updated!");
        assert.strictEqual(snake, decodedState.arrayOfPlayers[0]);
        assert.strictEqual(cyberhawk, decodedState.arrayOfPlayers[1]);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to splice an array", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(
            new Player("Jake"),
            new Player("Snake"),
            new Player("Cyberhawk"),
        );

        const decodedState = new State();
        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);

        const jake = decodedState.arrayOfPlayers[0];

        const removedItems = state.arrayOfPlayers.splice(1);
        assert.strictEqual(2, removedItems.length);
        assert.deepStrictEqual(['Snake', 'Cyberhawk'], removedItems.map((player) => player.name));

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 1);
        assert.strictEqual("Jake", decodedState.arrayOfPlayers[0].name);
        assert.strictEqual(jake, decodedState.arrayOfPlayers[0]);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to replace elements with splice", () => {
        const state = new State();
        const p1 = new Player("Jake")
        const p2 = new Player("Snake")
        const p3 = new Player("Cyberhawk")
        const p4 = new Player("Katarina Lyons")

        const _ = getEncoder(state);

        state.arrayOfPlayers = new ArraySchema(p1, p2)
        state.arrayOfPlayers.splice(0, 2, p3, p4)

        const decodedState = new State();
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Cyberhawk");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "Katarina Lyons");

        assertDeepStrictEqualEncodeAll(state);
    })

    it("should adjust the indexes of the elements after a splice", () => {
        const state = new State();
        const p1 = new Player("Jake");
        const p2 = new Player("Snake");
        const p3 = new Player("Cyberhawk");
        const p4 = new Player("Katarina Lyons");

        const newPlayer = new Player("John");

        state.arrayOfPlayers = new ArraySchema(p1, p2, p3, p4);
        state.arrayOfPlayers.splice(1, 2, newPlayer);

        const decodedState = new State();
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Jake");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "John");
        assert.strictEqual(decodedState.arrayOfPlayers[2].name, "Katarina Lyons");

        const freshDecode = new State();
        freshDecode.decode(state.encodeAll());
        assert.strictEqual(freshDecode.arrayOfPlayers.length, 3);
        assert.strictEqual(freshDecode.arrayOfPlayers[0].name, "Jake");
        assert.strictEqual(freshDecode.arrayOfPlayers[1].name, "John");
        assert.strictEqual(freshDecode.arrayOfPlayers[2].name, "Katarina Lyons");

        assertDeepStrictEqualEncodeAll(state);
    })

    it("should allow to push and shift", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(
            new Player("Jake"),
            new Player("Snake"),
            new Player("Cyberhawk")
        );

        const decodedState = new State();
        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);

        //
        // PUSH & SHIFT (1st time)
        //
        // state.arrayOfPlayers[0].name = "XXX";
        state.arrayOfPlayers[1].name = "Snake Sanders";
        state.arrayOfPlayers.push(new Player("Katarina Lyons"));
        state.arrayOfPlayers.shift();

        assertDeepStrictEqualEncodeAll(state);

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Snake Sanders");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "Cyberhawk");
        assert.strictEqual(decodedState.arrayOfPlayers[2].name, "Katarina Lyons");

        //
        // PUSH & SHIFT (2nd time)
        //
        state.arrayOfPlayers.push(new Player("Jake Badlands"));
        state.arrayOfPlayers.shift();

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Cyberhawk");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "Katarina Lyons");
        assert.strictEqual(decodedState.arrayOfPlayers[2].name, "Jake Badlands");

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to shift and push", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema(
            new Player("Jake"),
            new Player("Snake"),
            new Player("Cyberhawk")
        );

        const decodedState = new State();
        decodedState.decode(state.encode());
        assert.strictEqual(decodedState.arrayOfPlayers.length, 3);

        // first `shift`, then `push`
        state.arrayOfPlayers.shift();
        state.arrayOfPlayers.shift();
        state.arrayOfPlayers.push(new Player("Katarina Lyons"));

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.arrayOfPlayers.length, 2);
        assert.strictEqual(decodedState.arrayOfPlayers[0].name, "Cyberhawk");
        assert.strictEqual(decodedState.arrayOfPlayers[1].name, "Katarina Lyons");

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should trigger onAdd / onChange / onRemove", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema<Player>();
        state.arrayOfPlayers.push(new Player("One", 10, 0));
        state.arrayOfPlayers.push(new Player("Two", 30, 1));
        state.arrayOfPlayers.push(new Player("Three", 20, 2));

        const decodedState = new State();
        const $ = getCallbacks(decodedState);

        let onAddCount = 0;
        $(decodedState).arrayOfPlayers.onAdd(() => onAddCount++);

        let onRemoveCount = 0;
        $(decodedState).arrayOfPlayers.onRemove(() => onRemoveCount++);

        decodedState.decode(state.encode());
        assert.strictEqual(3, onAddCount);
        assert.strictEqual(0, onRemoveCount);

        state.arrayOfPlayers[0].x += 100;
        state.arrayOfPlayers.push(new Player("Four", 50, 3));
        state.arrayOfPlayers.push(new Player("Five", 40, 4));

        decodedState.decode(state.encode());

        assert.strictEqual(5, onAddCount);
        assert.strictEqual(0, onRemoveCount);

        state.arrayOfPlayers.pop();
        state.arrayOfPlayers.pop();
        decodedState.decode(state.encode());
        assert.strictEqual(2, onRemoveCount);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should support 'in' operator", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema<Player>();
        state.arrayOfPlayers.push(new Player("One", 10, 0));
        state.arrayOfPlayers.push(new Player("Two", 30, 0));
        state.arrayOfPlayers.push(new Player("Three", 20, 0));

        assert.ok(0 in state.arrayOfPlayers === true);
        assert.ok(2 in state.arrayOfPlayers === true);
        assert.ok(3 in state.arrayOfPlayers === false);
        assert.ok(Symbol.iterator in state.arrayOfPlayers === true);
        assert.ok("length" in state.arrayOfPlayers === true);

        // decoded
        const decodedState = createInstanceFromReflection(state);
        decodedState.decode(state.encode());
        assert.ok(0 in decodedState.arrayOfPlayers === true);
        assert.ok(2 in decodedState.arrayOfPlayers === true);
        assert.ok(3 in decodedState.arrayOfPlayers === false);
        assert.ok(Symbol.iterator in decodedState.arrayOfPlayers === true);
        assert.ok("length" in decodedState.arrayOfPlayers === true);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to sort", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema<Player>();
        state.arrayOfPlayers.push(new Player().assign({ name: "One", x: 10, y: 0 }));
        state.arrayOfPlayers.push(new Player().assign({ name: "Two", x: 30, y: 1 }));
        state.arrayOfPlayers.push(new Player().assign({ name: "Three", x: 20, y: 2 }));
        state.arrayOfPlayers.push(new Player().assign({ name: "Four", x: 50, y: 3 }));
        state.arrayOfPlayers.push(new Player().assign({ name: "Five", x: 40, y: 4 }));

        const decodedState = new State();

        // decodedState.arrayOfPlayers.onAdd = function(item, i) {};
        // const onAddSpy = sinon.spy(decodedState.arrayOfPlayers, 'onAdd');

        // decodedState.arrayOfPlayers.onChange = function(item, i) {};
        // const onChangeSpy = sinon.spy(decodedState.arrayOfPlayers, 'onChange');

        decodedState.decode(state.encode());
        // sinon.assert.callCount(onAddSpy, 5);
        // sinon.assert.callCount(onChangeSpy, 0);
        assert.deepStrictEqual(state.arrayOfPlayers.toArray(), decodedState.arrayOfPlayers.toArray());
        assert.deepStrictEqual(decodedState.arrayOfPlayers.map(p => p.name), ['One', 'Two', 'Three', 'Four', 'Five']);

        state.arrayOfPlayers.sort((a, b) => b.y - a.y);

        // assert.strictEqual(encoded.length, 23, "should encode only index changes");
        decodedState.decode(state.encode());

        assert.deepStrictEqual(state.arrayOfPlayers.toArray(), decodedState.arrayOfPlayers.toArray());
        assert.deepStrictEqual(decodedState.arrayOfPlayers.map(p => p.name), [ 'Five', 'Four', 'Three', 'Two', 'One' ]);
        // sinon.assert.callCount(onAddSpy, 5);
        // sinon.assert.callCount(onChangeSpy, 5);

        state.arrayOfPlayers.sort((a, b) => a.x - b.x);
        decodedState.decode(state.encode());
        // sinon.assert.callCount(onAddSpy, 5);
        // sinon.assert.callCount(onChangeSpy, 10);

        assert.deepStrictEqual(state.arrayOfPlayers.toArray(), decodedState.arrayOfPlayers.toArray());
        assert.deepStrictEqual(decodedState.arrayOfPlayers.map(p => p.name), ['One', 'Three', 'Two', 'Five', 'Four']);

        for (var a = 0; a < 100; a++) {
            for (var b = 0; b < state.arrayOfPlayers.length; b++) {
                var player = state.arrayOfPlayers[b];
                player.x = Math.floor(Math.random() * 100000);
            }

            state.arrayOfPlayers.sort((a, b) => b.x - a.x);
            decodedState.decode(state.encode());
            assert.deepStrictEqual(state.arrayOfPlayers.toArray(), decodedState.arrayOfPlayers.toArray());
            // sinon.assert.callCount(onAddSpy, 5);
        }

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to filter and then sort", () => {
        const state = new State();
        state.arrayOfPlayers = new ArraySchema<Player>();
        state.arrayOfPlayers.push(new Player("One", 10, 0));
        state.arrayOfPlayers.push(new Player("Two", 30, 0));
        state.arrayOfPlayers.push(new Player("Three", 20, 0));

        assert.doesNotThrow(() => {
            state.arrayOfPlayers
                .filter(p => p.x >= 20)
                .sort((a, b) => b.x - a.x);
        }, "arraySchema.filter().sort() shouldn't throw errors");

        assertDeepStrictEqualEncodeAll(state);
    });

    it("updates all items properties after removing middle item", () => {
        /**
         * In this scenario, after splicing middle item, I'm updating
         * each item's `idx` property, to reflect its current "index".
         * After remiving "Item 3", items 4 and 5 would get their
         * `idx` updated. Rest of properties should remain unchanged.
         */

        class Item extends Schema {
            @type("uint8") id: number = Math.round(Math.random() * 250);
            @type("uint8") idx: number;
            @type("string") name: string;
        }
        class Player extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }
        class State extends Schema {
            @type(Player) player1 = new Player();
        }

        const state = new State();
        const decodedState = new State();
        decodedState.decode(state.encodeAll());

        state.player1.items.push(new Item().assign({ name: "Item 0", idx: 0 }));
        state.player1.items.push(new Item().assign({ name: "Item 1", idx: 1 }));
        state.player1.items.push(new Item().assign({ name: "Item 2", idx: 2 }));
        state.player1.items.push(new Item().assign({ name: "Item 3", idx: 3 }));
        state.player1.items.push(new Item().assign({ name: "Item 4", idx: 4 }));

        decodedState.decode(state.encodeAll());
        assert.strictEqual(decodedState.player1.items.length, 5);

        // Remove one item
        const [spliced] = state.player1.items.splice(2, 1);
        assert.strictEqual("Item 2", spliced.name);

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.player1.items.length, 4);

        // Update `idx` of each item
        state.player1.items.forEach((item, idx) => item.idx = idx);

        // After below encoding, Item 4 is not marked as `changed`
        decodedState.decode(state.encode());

        // Ensure all data is perserved and `idx` is updated for each item
        assert.deepStrictEqual(
            state.player1.items.toJSON(),
            decodedState.player1.items.toJSON(),
            `There's a difference between state and decoded state on some items`
        );

        const decodedState2 = new State();
        decodedState2.decode(state.encodeAll());

        // Ensure all data is perserved and `idx` is updated for each item
        assert.deepStrictEqual(
            state.player1.items.toJSON(),
            decodedState2.player1.items.toJSON(),
            `There's a difference between state and decoded state on some items`
        );

        assertDeepStrictEqualEncodeAll(state);
    });

    it("updates an item after removing another", () => {
        class Item extends Schema {
            @type("string") name: string;
            constructor(name: string) {
                super();
                this.name = name;
            }
        }
        class Player extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }
        class State extends Schema {
            @type(Player) player = new Player();
        }

        const state = new State();
        const decodedState = new State();
        decodedState.decode(state.encodeAll());

        state.player.items.push(new Item("Item 1"));
        state.player.items.push(new Item("Item 2"));
        state.player.items.push(new Item("Item 3"));
        state.player.items.push(new Item("Item 4"));
        state.player.items.push(new Item("Item 5"));
        decodedState.decode(state.encodeAll());

        // Remove Item 2
        const [ removedItem ] = state.player.items.splice(1, 1);
        assert.strictEqual(removedItem.name, "Item 2");
        decodedState.decode(state.encode());

        // Update `name` of remaining item
        const preEncoding = state.player.items[1].name = "Item 3 changed!";
        decodedState.decode(state.encode());

        assert.strictEqual(
            decodedState.player.items[1].name,
            preEncoding,
            `new name of Item 3 was not reflected during recent encoding/decoding.`
        );

        assertDeepStrictEqualEncodeAll(state);
    });

    it("tests splicing one item out and adding it back again", () => {
        /**
         * Scenario: splice out the middle item
         * and push it back at the last index.
         */
        class Item extends Schema {
            @type("string") name: string;
            @type("uint8") x: number;
            constructor(name: string, x: number) {
                super();
                this.name = name;
                this.x = x;
            }
        }
        class State extends Schema {
            @type([Item]) items = new ArraySchema();
        }
        // Just updates x position on item
        const updateItem = (item: Item, idx: number) => item.x = idx * 10;

        const state = new State();
        const decodedState = new State();

        state.items = new ArraySchema<Item>();
        state.items.push(new Item("Item One", 1 * 10));
        state.items.push(new Item("Item Two", 2 * 10));
        state.items.push(new Item("Item Three", 3 * 10));
        state.items.push(new Item("Item Four", 4 * 10));
        state.items.push(new Item("Item Five", 5 * 10));
        decodedState.decode(state.encodeAll());

        /**
         * Splice one item out (and remember its reference)
         */
        const [itemThree] = state.items.splice(2, 1);

        // console.log("CHANGES =>", util.inspect({
        //     $changes: state.items['$changes'],
        //     $items: state.items['$items'],
        // }, true, 3, true));

        state.items.forEach(updateItem);

        decodedState.decode(state.encode());

        assert.strictEqual(state.items[0].name, 'Item One');
        assert.strictEqual(state.items[1].name, 'Item Two');
        assert.strictEqual(state.items[2].name, 'Item Four');
        assert.strictEqual(state.items[3].name, 'Item Five');

        assert.deepStrictEqual(state.items.toJSON(), decodedState.items.toJSON());

        /**
         * Add the item back in
         */
        state.items.push(itemThree);
        state.items.forEach(updateItem);
        decodedState.decode(state.encode());

        assert.strictEqual(state.items[0].name, 'Item One');
        assert.strictEqual(state.items[1].name, 'Item Two');
        assert.strictEqual(state.items[2].name, 'Item Four');
        assert.strictEqual(state.items[3].name, 'Item Five');
        assert.strictEqual(state.items[4].name, 'Item Three');

        assertDeepStrictEqualEncodeAll(state);
    });

    it("multiple splices in one go", () => {
        class Item extends Schema {
            @type("string") name: string;
        }
        class Player extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }
        class State extends Schema {
            @type(Player) player = new Player();
        }

        const state = new State();
        const decodedState = new State();

        decodedState.decode(state.encode());

        state.player.items.push(new Item().assign({ name: "Item 1" }));
        state.player.items.push(new Item().assign({ name: "Item 2" }));
        state.player.items.push(new Item().assign({ name: "Item 3" }));

        console.log(Schema.debugChanges(state.player.items));

        decodedState.decode(state.encode());

        // ========================================

        // Remove Items 1 and 2 in two separate splice executions
        state.player.items.splice(0, 1);
        console.log(Schema.debugChanges(state.player.items));

        state.player.items.splice(0, 1);
        console.log(Schema.debugChanges(state.player.items));

        decodedState.decode(state.encode());
        assert.deepStrictEqual(state.player.items.toJSON(), decodedState.player.items.toJSON());

        assert.strictEqual(decodedState.player.items.length, 1);
        assert.strictEqual(decodedState.player.items[0].name, `Item 3`);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("keeps items in order after splicing multiple items in one go", () => {
        class Item extends Schema {
            @type("string") name: string;
            constructor(name: string) {
                super();
                this.name = name;
            }
        }
        class Player extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }
        class State extends Schema {
            @type(Player) player = new Player();
        }

        const state = new State();
        const decodedState = new State();
        decodedState.decode(state.encodeAll());

        state.player.items.push(new Item("Item 1"));
        state.player.items.push(new Item("Item 2"));
        state.player.items.push(new Item("Item 3"));
        state.player.items.push(new Item("Item 4"));
        state.player.items.push(new Item("Item 5"));
        assert.strictEqual(state.player.items.length, 5);
        decodedState.decode(state.encodeAll());
        assert.strictEqual(decodedState.player.items.length, 5);
        // ========================================

        // Remove Item 1
        const [ removedItem1 ] = state.player.items.splice(0, 1);
        assert.strictEqual(removedItem1.name, "Item 1");
        assert.strictEqual(state.player.items.length, 4);

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.player.items.length, 4);

        const expectedA = [2, 3, 4, 5];
        decodedState.player.items.forEach((item, index) => {
            assert.strictEqual(item.name, `Item ${expectedA[index]}`);
        })
        // ========================================

        // Remove Items 2 and 3 in two separate splice executions
        const [ removedItem2 ] = state.player.items.splice(0, 1);
        const [ removedItem3 ] = state.player.items.splice(0, 1);

        assert.strictEqual(removedItem2.name, "Item 2");
        assert.strictEqual(removedItem3.name, "Item 3");
        assert.strictEqual(state.player.items.length, 2);

        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.player.items.length, 2);
        const expectedB = [4, 5];
        decodedState.player.items.forEach((item, index) => {
            assert.strictEqual(item.name, `Item ${expectedB[index]}`);
        })

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to transfer object between ArraySchema", () => {
        class Item extends Schema {
            @type("uint8") id: number;
            @type("string") name: string;
            constructor(name: string) {
                super();
                this.name = name;
                this.id = Math.round(Math.random() * 250);
            }
        }
        class Player extends Schema {
            @type([Item]) items = new ArraySchema<Item>();
        }
        class State extends Schema {
            @type(Player) player1 = new Player();
            @type(Player) player2 = new Player();
        }

        const state = new State();
        const decodedState = new State();
        decodedState.decode(state.encodeAll());
        // decodedState.decode(state.encode());

        state.player1.items.push(new Item("Item 1"));
        state.player1.items.push(new Item("Item 2"));
        state.player1.items.push(new Item("Item 3"));
        state.player1.items.push(new Item("Item 4"));

        decodedState.decode(state.encode());

        const decodedItem0 = decodedState.player1.items[0];
        assert.strictEqual(decodedState.player1.items[0].name, "Item 1");
        assert.strictEqual(decodedState.player1.items[1].name, "Item 2");
        assert.strictEqual(decodedState.player1.items[2].name, "Item 3");
        assert.strictEqual(decodedState.player1.items[3].name, "Item 4");

        const item0 = state.player1.items[0];
        state.player1.items.splice(0, 1);
        state.player2.items.push(item0);

        const encoded = state.encode();
        decodedState.decode(encoded);

        assert.strictEqual(decodedState.player1.items.length, 3);
        assert.strictEqual(decodedState.player1.items[0].name, "Item 2");

        assert.strictEqual(decodedState.player2.items.length, 1);
        assert.strictEqual(decodedState.player2.items[0], decodedItem0, "should hold the same Item reference.");
        assert.strictEqual(decodedState.player2.items[0].name, "Item 1");

        state.player2.items.push(state.player1.items.splice(1, 1)[0]);
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.player1.items.length, 2);
        assert.strictEqual(decodedState.player2.items.length, 2);

        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());

        assert.strictEqual(decodedState.player1.items.length, 1);
        assert.strictEqual(decodedState.player2.items.length, 3);

        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());

        // console.log("FULL 1 >");
        // console.log(decodedState.player1.items.map(item => item.name));
        // console.log(decodedState.player2.items.map(item => item.name));
        assert.strictEqual(decodedState.player1.items.length, 0);
        assert.strictEqual(decodedState.player2.items.length, 4);
        assert.deepStrictEqual(decodedState.player2.items.map(item => item.name), ['Item 1', 'Item 3', 'Item 2', 'Item 4']);

        state.player1.items.push(state.player2.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player1.items.push(state.player2.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player1.items.push(state.player2.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player1.items.push(state.player2.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());

        // console.log("FULL 2 >");
        // console.log(decodedState.player1.items.map(item => item.name));
        // console.log(decodedState.player2.items.map(item => item.name));
        assert.deepStrictEqual(decodedState.player1.items.map(item => item.name), ['Item 1', 'Item 3', 'Item 2', 'Item 4']);
        assert.strictEqual(decodedState.player1.items.length, 4);
        assert.strictEqual(decodedState.player2.items.length, 0);

        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());
        state.player2.items.push(state.player1.items.splice(0, 1)[0]);
        decodedState.decode(state.encode());

        // console.log("FULL 3 >");
        // console.log(decodedState.player1.items.map(item => item.name));
        // console.log(decodedState.player2.items.map(item => item.name));
        assert.strictEqual(decodedState.player1.items.length, 0);
        assert.strictEqual(decodedState.player2.items.length, 4);
        assert.deepStrictEqual(decodedState.player2.items.map(item => item.name), ['Item 1', 'Item 3', 'Item 2', 'Item 4']);

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow to swap items between two ArraySchema", () => {
        class Item extends Schema {
            @type("string") name: string;
        }
        class State extends Schema {
            @type([Item]) items1 = new ArraySchema<Item>();
            @type([Item]) items2 = new ArraySchema<Item>();
        }

        const state = new State();
        const decodedState = new State();

        state.items1.push(new Item().assign({ name: "Item 1" }));
        state.items1.push(new Item().assign({ name: "Item 2" }));

        decodedState.decode(state.encode());
        assert.strictEqual(2, decodedState.items1.length);

        const decodedItem1 = decodedState.items1[0];
        state.items2.push(state.items1.shift());

        const swapOperation = state.encode();
        console.log("(can we have less bytes here?)", Array.from(swapOperation));
        // TODO: encode length should be less than 10 bytes
        // assert.ok(swapOperation.byteLength < 10);
        decodedState.decode(swapOperation);

        const movedItem1 = decodedState.items2[0];

        assert.strictEqual(1, decodedState.items1.length);
        assert.strictEqual(1, decodedState.items2.length);

        assert.strictEqual(decodedItem1, movedItem1, "should hold the same Item reference.");

        assert.deepStrictEqual(state.toJSON(), decodedState.toJSON());

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should splice an ArraySchema of primitive values", () => {
        class Player extends Schema {
            @type(["string"]) itemIds = new ArraySchema<string>();
        }
        class State extends Schema {
            @type(Player) player = new Player();
        }

        const state = new State();
        const decodedState = new State();
        decodedState.decode(state.encodeAll());

        state.player.itemIds.push("Item 1");
        state.player.itemIds.push("Item 2");
        state.player.itemIds.push("Item 3");
        state.player.itemIds.push("Item 4");
        state.player.itemIds.push("Item 5");
        decodedState.decode(state.encodeAll());

        // Remove Item 2
        const removedItems = state.player.itemIds.splice(1, 1);
        assert.strictEqual(removedItems.length, 1);
        assert.strictEqual(removedItems[0], "Item 2");
        decodedState.decode(state.encode());

        // Update remaining item
        const preEncoding = state.player.itemIds[1] = "Item 3 changed!";
        decodedState.decode(state.encode());

        assert.strictEqual(4, decodedState.player.itemIds.length);

        assert.strictEqual(
            decodedState.player.itemIds[1],
            preEncoding,
            `new name of Item 3 was not reflected during recent encoding/decoding.`
        );

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow ArraySchema of repeated primitive values", () => {
        class State extends Schema {
            @type(["string"]) strings = new ArraySchema<string>();
            @type(["float64"]) floats = new ArraySchema<number>();
            @type(["number"]) numbers = new ArraySchema<number>();
        };

        const state = new State();
        state.numbers.push(1);
        state.floats.push(Math.PI);
        state.strings.push("one");

        const decodedState = new State();
        decodedState.decode(state.encode());

        assert.deepStrictEqual(["one"], decodedState.strings.toJSON());
        assert.deepStrictEqual([Math.PI], decodedState.floats.toJSON());
        assert.deepStrictEqual([1], decodedState.numbers.toJSON());

        state.numbers.push(1);
        state.floats.push(Math.PI);
        state.strings.push("one");
        decodedState.decode(state.encode());

        assert.deepStrictEqual(["one", "one"], decodedState.strings.toJSON());
        assert.deepStrictEqual([Math.PI, Math.PI], decodedState.floats.toJSON());
        assert.deepStrictEqual([1, 1], decodedState.numbers.toJSON());

        assertDeepStrictEqualEncodeAll(state);
    });

    it("should allow sort unbound array", () => {
        const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
        assert.doesNotThrow(() => arr.sort());
    });

    it("should allow slice and sort unbound array", () => {
        const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
        assert.doesNotThrow(() => arr.slice(0).sort());
    });

    it("replacing ArraySchema should trigger onRemove on previous items", () => {
        class State extends Schema {
            @type(["number"]) numbers: ArraySchema<number>;
        }

        const state = new State();
        state.numbers = new ArraySchema(1, 2, 3, 4, 5, 6);

        const decodedState = new State();
        const $ = getCallbacks(decodedState);
        decodedState.decode(state.encode());

        let onRemoveCount = 0;
        $(decodedState).numbers.onRemove(() => onRemoveCount++)

        // state.numbers = undefined;
        state.numbers = new ArraySchema(7, 8, 9);
        decodedState.decode(state.encode());

        assert.strictEqual(6, onRemoveCount);

        const refCounts = getDecoder(decodedState).root.refCount;
        assert.deepStrictEqual(refCounts, {
            0: 1,
            2: 1
        });

        assertDeepStrictEqualEncodeAll(state);
    });

    it("re-assignments should be ignored", () => {
        class State extends Schema {
            @type(["number"]) numbers = new ArraySchema<number>();
        }
        const state = new State();
        state.numbers[0] = 1;
        state.numbers[1] = 2;
        state.numbers[2] = 3;
        assert.ok(state.encode().length > 0);

        // re-assignments, should not be enqueued
        state.numbers[0] = 1;
        state.numbers[1] = 2;
        state.numbers[2] = 3;
        assert.ok(state.encode().length === 0);

        assertDeepStrictEqualEncodeAll(state);
    });

    describe("mixed operations along with sort", () => {
        class Card extends Schema {
            @type("uint16") id: number;
          }

        class MyState extends Schema {
            @type([Card]) cards = new ArraySchema<Card>();
        }

        it("should push and move entries", () => {
            const state = new MyState();
            state.cards.push(new Card().assign({ id: 2 }));
            state.cards.push(new Card().assign({ id: 3 }));
            state.cards.push(new Card().assign({ id: 4 }));
            state.cards.push(new Card().assign({ id: 5 }));

            const decodedState = new MyState();
            decodedState.decode(state.encode());

            state.cards.push(new Card().assign({ id: 6 }));

            state.cards.move(() => {
                [state.cards[4], state.cards[3]] = [state.cards[3], state.cards[4]];
                [state.cards[3], state.cards[2]] = [state.cards[2], state.cards[3]];
                [state.cards[2], state.cards[0]] = [state.cards[0], state.cards[2]];
                [state.cards[1], state.cards[1]] = [state.cards[1], state.cards[1]];
                [state.cards[0], state.cards[0]] = [state.cards[0], state.cards[0]];
            });

            decodedState.decode(state.encode());

            assert.deepStrictEqual(state.cards.toJSON(), decodedState.cards.toJSON());
            assert.strictEqual(state.cards.length, decodedState.cards.length);

            const $root = getDecoder(decodedState).root;
            const refCounts = $root.refCount;

            assert.strictEqual($root.refs.size, 7, "should have 7 refs");
            assert.strictEqual(refCounts[0], 1, JSON.stringify(($root.refs.get(0) as Schema).toJSON()));
            assert.strictEqual(refCounts[1], 1, JSON.stringify(($root.refs.get(1) as Schema).toJSON()));
            assert.strictEqual(refCounts[2], 1, JSON.stringify(($root.refs.get(2) as Schema).toJSON()));
            assert.strictEqual(refCounts[3], 1, JSON.stringify(($root.refs.get(3) as Schema).toJSON()));
            assert.strictEqual(refCounts[4], 1, JSON.stringify(($root.refs.get(4) as Schema).toJSON()));
            assert.strictEqual(refCounts[5], 1, JSON.stringify(($root.refs.get(5) as Schema).toJSON()));
            assert.strictEqual(refCounts[6], 1, JSON.stringify(($root.refs.get(6) as Schema).toJSON()));

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should pop and shuffle", () => {
            const state = new MyState();

            state.cards.push(new Card().assign({ id: 1 }));
            state.cards.push(new Card().assign({ id: 2 }));
            state.cards.push(new Card().assign({ id: 3 }));
            state.cards.push(new Card().assign({ id: 4 }));

            const decodedState = new MyState();
            decodedState.decode(state.encode());

            state.cards.pop();
            state.cards.shuffle();

            decodedState.decode(state.encode());
            assert.deepStrictEqual(
                decodedState.cards.map(c => c.id).sort(),
                [1, 2, 3]
            );

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should splice and move", () => {
            //
            // TODO: this test conflicts with ChangeTree.test.ts: "using ArraySchema: replace should be DELETE_AND_ADD operation"
            //
            const state = new MyState();
            const encoder = getEncoder(state);

            state.cards.push(new Card().assign({ id: 2 }));
            state.cards.push(new Card().assign({ id: 3 }));
            state.cards.push(new Card().assign({ id: 4 }));
            state.cards.push(new Card().assign({ id: 5 }));

            const decodedState = new MyState();
            const decoder = getDecoder(decodedState);
            const $ = getCallbacks(decodedState);

            let onAddIds: number[] = [];
            let onRemoveIds: number[] = [];
            $(decodedState).cards.onAdd((item, i) => onAddIds.push(item.id));
            $(decodedState).cards.onRemove((item, i) => onRemoveIds.push(item.id));

            decodedState.decode(state.encode());

            assert.strictEqual(1, encoder.root.refCount[state.cards[0][$refId]]);
            assert.strictEqual(1, encoder.root.refCount[state.cards[1][$refId]]);
            assert.strictEqual(1, encoder.root.refCount[state.cards[2][$refId]]);
            assert.strictEqual(1, encoder.root.refCount[state.cards[3][$refId]]);

            const removedCard = state.cards.splice(2, 1)[0];
            console.log("removedCard, refId =>", removedCard[$refId]);
            state.cards.forEach((card, i) => {
                console.log(`state.cards[${i}] =>`, card[$refId], card.toJSON());
            });

            // swap refId 5 <=> 2
            state.cards.move(() => {
                [state.cards[2], state.cards[0]] = [state.cards[0], state.cards[2]];
            });

            assert.strictEqual(1, encoder.root.refCount[state.cards[0][$refId]]);
            assert.strictEqual(1, encoder.root.refCount[state.cards[1][$refId]]);
            assert.strictEqual(1, encoder.root.refCount[state.cards[2][$refId]]);

            const encoded = state.encode();
            console.log({ encoded: Array.from(encoded) });
            // assert.strictEqual(8, encoded.length);

            decodedState.decode(encoded);

            // assert.deepStrictEqual(onAddIds, [2, 3, 4, 5]);
            // assert.deepStrictEqual(onRemoveIds, [4]);

            console.log(Schema.debugRefIds(state));

            assert.deepStrictEqual(decoder.root.refCount, {
                0: 1,
                1: 1,
                2: 1,
                3: 1,
                5: 1
            });

            assert.deepStrictEqual(
                decodedState.cards.map(c => c.id).sort(),
                [2, 3, 5]
            );

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should splice and shuffle", () => {
            const state = new MyState();

            state.cards.push(new Card().assign({ id: 2 }));
            state.cards.push(new Card().assign({ id: 3 }));
            state.cards.push(new Card().assign({ id: 4 }));
            state.cards.push(new Card().assign({ id: 5 }));

            const decodedState = new MyState();
            decodedState.decode(state.encode());

            state.cards.splice(2, 1);
            state.cards.shuffle();

            decodedState.decode(state.encode());

            const refCounts = getDecoder(decodedState).root.refCount;
            assert.deepStrictEqual(refCounts, {
                0: 1,
                1: 1,
                2: 1,
                3: 1,
                5: 1
            });

            assert.deepStrictEqual(
                decodedState.cards.map(c => c.id).sort(),
                [2, 3, 5]
            );
            assertDeepStrictEqualEncodeAll(state);
        });
    });

    describe("#clear", () => {
        class Point extends Schema {
            @type("number") x: number;
            @type("number") y: number;
        }
        class State extends Schema {
            @type([Point]) points = new ArraySchema<Point>();
        }

        it("should have 0 entries after clear", () => {
            const state = new State();
            state.points.push(
                new Point().assign({ x: 0, y: 0 }),
                new Point().assign({ x: 1, y: 1 }),
                new Point().assign({ x: 2, y: 2 }),
            );

            const decodedState = new State();
            let encoded = state.encodeAll();
            decodedState.decode(encoded);
            assert.strictEqual(3, decodedState.points.length);

            state.points.clear();

            encoded = state.encode();
            decodedState.decode(encoded);
            assert.strictEqual(0, decodedState.points.length);

            const decodedState2 = new State();

            encoded = state.encodeAll();
            decodedState2.decode(encoded);
            assert.strictEqual(0, decodedState2.points.length);

            assertDeepStrictEqualEncodeAll(state);

            const refCounts = getDecoder(decodedState).root.refCount;
            assert.deepStrictEqual(refCounts, {
                0: 1,
                1: 1,
            });
        });

        it("clear should trigger onRemove + onChange", () => {
            const state = new State();
            state.points.push(
                new Point().assign({ x: 0, y: 0 }),
                new Point().assign({ x: 1, y: 1 }),
                new Point().assign({ x: 2, y: 2 }),
            );

            const decodedState = new State();
            const $ = getCallbacks(decodedState);

            let onAddCallCount = 0;
            let onRemoveCallCount = 0;
            let onChangeCallCount = 0;

            $(decodedState).points.onAdd(() => { onAddCallCount++; });
            $(decodedState).points.onRemove(() => { onRemoveCallCount++; });
            $(decodedState).points.onChange(() => { onChangeCallCount++; });

            let encoded = state.encodeAll();
            decodedState.decode(encoded);
            assert.strictEqual(3, decodedState.points.length);
            assert.strictEqual(3, onAddCallCount);
            assert.strictEqual(0, onRemoveCallCount);
            assert.strictEqual(3, onChangeCallCount);

            state.points.clear();

            encoded = state.encode();
            decodedState.decode(encoded);
            assert.strictEqual(0, decodedState.points.length);

            assert.strictEqual(3, onAddCallCount);
            assert.strictEqual(3, onRemoveCallCount);
            assert.strictEqual(6, onChangeCallCount);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("clear should trigger callbacks properly", () => {
            const state = new State();
            const decodedState = new State();

            decodedState.decode(state.encodeAll());
            const $ = getCallbacks(decodedState);

            let onAddCallCount = 0;
            let onRemoveCallCount = 0;
            let onChangeCallCount = 0;
            $(decodedState).points.onAdd(() => { onAddCallCount++; });
            $(decodedState).points.onRemove(() => { onRemoveCallCount++; });
            $(decodedState).points.onChange(() => { onChangeCallCount++; });

            state.points.push(new Point().assign({ x: 0, y: 0 }));
            state.points.push(new Point().assign({ x: 1, y: 1 }));
            decodedState.decode(state.encode());

            assert.strictEqual(2, onAddCallCount);
            assert.strictEqual(0, onRemoveCallCount);
            assert.strictEqual(2, onChangeCallCount);

            state.points.clear();
            decodedState.decode(state.encode());

            assert.strictEqual(2, onAddCallCount);
            assert.strictEqual(2, onRemoveCallCount);
            assert.strictEqual(4, onChangeCallCount);
        });

        it("should trigger onAdd callback only once after clearing and adding one item", () => {
            //
            // `encodeAll()` does not consume the change queue, so a client
            // snapshotting an undrained one replays the pending [CLEAR, ADD,
            // ADD] on top of the snapshot and fires onAdd twice per item.
            // Draining first (colyseus 0.18: broadcastPatch() before
            // encodeAll on join) is the supported join order.
            //
            const state = new State();
            const decodedState = new State();
            const $ = getCallbacks(decodedState);

            state.points.push(new Point().assign({ x: 0, y: 0 }));
            state.points.push(new Point().assign({ x: 1, y: 1 }));
            state.points.clear();
            state.points.push(new Point().assign({ x: 2, y: 2 }));
            state.points.push(new Point().assign({ x: 3, y: 3 }));

            let onAddCallCount = 0;
            $(decodedState).points.onAdd(() => onAddCallCount++);

            state.encode(); // drain before the snapshot
            decodedState.decode(state.encodeAll());
            decodedState.decode(state.encode());

            assert.deepStrictEqual([
                { x: 2, y: 2 },
                { x: 3, y: 3 }
            ], decodedState.points.toJSON());

            assert.strictEqual(2, onAddCallCount);

            assertDeepStrictEqualEncodeAll(state);
        });

        it("should allow clear + push", () => {
            class Player extends Schema {
                @type(["string"]) public hand = new ArraySchema<string>();
                @type(["string"]) public deck = new ArraySchema<string>();
            }
            class State extends Schema {
                @type({ map: Player }) players = new MapSchema<Player>();
            }
            const state = new State();
            const decodedState = createInstanceFromReflection(state);

            function createPlayer() {
                const player = new Player();
                for (let i = 0; i < 10; i++) {
                    player.deck.push(`card${i}`);
                }
                player.hand.push(player.deck.pop());
                player.hand.push(player.deck.pop());
                player.hand.push(player.deck.pop());
                return player;
            }

            const player1 = createPlayer();
            const player2 = createPlayer();

            state.players.set("one", player1);
            state.players.set("two", player2);

            decodedState.decode(state.encode());
            assert.strictEqual(decodedState.players.size, 2);
            assert.strictEqual(decodedState.players.get("one").hand.length, 3);
            assert.strictEqual(decodedState.players.get("one").deck.length, 7);
            assert.strictEqual(decodedState.players.get("two").hand.length, 3);
            assert.strictEqual(decodedState.players.get("two").deck.length, 7);

            player1.hand.clear();
            player1.hand.push("card1");
            player1.hand.push("card2");

            player2.hand.clear();
            player2.hand.push("card1");
            player2.hand.push("card2");

            decodedState.decode(state.encode());
            assert.strictEqual(decodedState.players.size, 2);
            assert.strictEqual(decodedState.players.get("one").hand.length, 2);
            assert.strictEqual(decodedState.players.get("one").deck.length, 7);
            assert.strictEqual(decodedState.players.get("two").hand.length, 2);
            assert.strictEqual(decodedState.players.get("two").deck.length, 7);
            assert.deepStrictEqual(state.toJSON(), decodedState.toJSON());

            assertDeepStrictEqualEncodeAll(state);
        });
    })

    describe("array methods", () => {
        it("#find()", () => {
            const arr = new ArraySchema<number>(1,2,3,4,5);
            assert.strictEqual(3, arr.find((v) => v === 3));
        });

        it("#concat()", () => {
            const arr = new ArraySchema<number>(1, 2, 3);
            const concat = arr.concat([4, 5, 6]);
            assert.deepStrictEqual([1, 2, 3, 4, 5, 6], concat.toJSON());
        });

        it("#join()", () => {
            const arr = new ArraySchema<number>(1, 2, 3);
            assert.strictEqual("1,2,3", arr.join(","));
        });

        it("#indexOf()", () => {
            const arr = new ArraySchema<number>(1, 2, 3);
            assert.strictEqual(1, arr.indexOf(2));
        });

        it("#lastIndexOf()", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 1, 2, 3);
            assert.strictEqual(4, arr.lastIndexOf(2));
        });

        it("#reverse()", () => {
            class State extends Schema {
                @type(["number"]) numbers = new ArraySchema<number>();
            }

            const state = new State();
            state.numbers =  new ArraySchema<number>(1, 2, 3, 4, 5);

            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(state.encode());

            state.numbers.reverse();
            assert.deepStrictEqual([5, 4, 3, 2, 1], state.numbers.toJSON());

            decodedState.decode(state.encode());
            assert.deepStrictEqual([5, 4, 3, 2, 1], decodedState.numbers.toJSON());
        });

        // Shared by the reverse() and sort() blocks: a ref-typed and a
        // primitive array, synced to `initial`.
        class SameTickItem extends Schema {
            @type("string") name: string;
        }
        class SameTickState extends Schema {
            @type([SameTickItem]) items = new ArraySchema<SameTickItem>();
            @type(["string"]) strings = new ArraySchema<string>();
        }
        const item = (name: string) => new SameTickItem().assign({ name });
        const nameOf = (v: any) => (typeof v === "string") ? v : v.name;

        function synced(initial: string[]) {
            const state = new SameTickState();
            const decodedState = createInstanceFromReflection(state);
            state.items.push(...initial.map(item));
            state.strings.push(...initial);
            decodedState.decode(state.encode());
            return { state, decodedState };
        }

        // Run `mutate` against both arrays in one tick; one patch must bring
        // the decoder to `expected` with matching refCounts (a REPLACE merged
        // into a ref slot desyncs them even when the order comes out right),
        // and a fresh encodeAll must agree.
        function assertSameTick(
            initial: string[],
            mutate: (arr: ArraySchema<any>, wrap: (name: string) => any) => void,
            expected: string[],
        ) {
            const { state, decodedState } = synced(initial);
            mutate(state.items, item);
            mutate(state.strings, (name) => name);

            assert.deepStrictEqual(state.items.map(nameOf), expected, "server items");
            assert.deepStrictEqual([...state.strings], expected, "server strings");

            decodedState.decode(state.encode());
            assert.deepStrictEqual(decodedState.items.map(nameOf), expected, "decoded items");
            assert.deepStrictEqual([...decodedState.strings], expected, "decoded strings");
            assertRefIdCounts(state, decodedState);

            assertDeepStrictEqualEncodeAll(state);
        }

        // An untracked mutation stays on the server: clients get the tick's
        // tracked ops as if it never ran.
        function assertUntracked(
            mutate: (arr: ArraySchema<any>, wrap: (name: string) => any) => void,
            expectedServer: string[],
            expectedClient: string[],
        ) {
            const { state, decodedState } = synced(["d", "b", "c", "a"]);
            mutate(state.items, item);
            mutate(state.strings, (name) => name);

            assert.deepStrictEqual(state.items.map(nameOf), expectedServer, "server items");
            assert.deepStrictEqual([...state.strings], expectedServer, "server strings");

            decodedState.decode(state.encode());
            assert.deepStrictEqual(decodedState.items.map(nameOf), expectedClient, "decoded items");
            assert.deepStrictEqual([...decodedState.strings], expectedClient, "decoded strings");
            assertRefIdCounts(state, decodedState);
        }

        describe("#reverse() following another same-tick operation", () => {
            it("ADDs then reverse() on a fresh array", () => {
                assertSameTick([], (arr, wrap) => {
                    arr.push(wrap("a"), wrap("b"), wrap("c"));
                    arr.reverse();
                }, ["c", "b", "a"]);
            });

            it("push() then reverse()", () => {
                assertSameTick(["a", "b"], (arr, wrap) => {
                    arr.push(wrap("c"));
                    arr.reverse();
                }, ["c", "b", "a"]);
            });

            it("pop() then reverse()", () => {
                assertSameTick(["a", "b", "c"], (arr) => {
                    arr.pop();
                    arr.reverse();
                }, ["b", "a"]);
            });

            it("shift() then reverse()", () => {
                assertSameTick(["a", "b", "c"], (arr) => {
                    arr.shift();
                    arr.reverse();
                }, ["c", "b"]);
            });

            it("unshift() then reverse()", () => {
                assertSameTick(["a", "b"], (arr, wrap) => {
                    arr.unshift(wrap("z"));
                    arr.reverse();
                }, ["b", "a", "z"]);
            });

            it("splice() then reverse()", () => {
                assertSameTick(["a", "b", "c"], (arr) => {
                    arr.splice(0, 1);
                    arr.reverse();
                }, ["c", "b"]);
            });

            it("index write then reverse()", () => {
                assertSameTick(["a", "b", "c"], (arr, wrap) => {
                    arr[0] = wrap("a2");
                    arr.reverse();
                }, ["c", "b", "a2"]);
            });

            it("pop() + push() then reverse()", () => {
                assertSameTick(["a", "b", "c"], (arr, wrap) => {
                    arr.pop();
                    arr.push(wrap("d"));
                    arr.reverse();
                }, ["d", "b", "a"]);
            });

            // Already-working orderings — guard the fix against regressions.
            it("reverse() then push()", () => {
                assertSameTick(["a", "b", "c"], (arr, wrap) => {
                    arr.reverse();
                    arr.push(wrap("d"));
                }, ["c", "b", "a", "d"]);
            });

            it("reverse() then pop()", () => {
                assertSameTick(["a", "b", "c"], (arr) => {
                    arr.reverse();
                    arr.pop();
                }, ["c", "b"]);
            });

            it("reverse() twice in the same tick", () => {
                assertSameTick(["a", "b", "c"], (arr) => {
                    arr.reverse();
                    arr.reverse();
                }, ["a", "b", "c"]);
            });

            it("pop() then reverse() across separate ticks", () => {
                const { state, decodedState } = synced(["a", "b", "c"]);

                state.items.pop();
                decodedState.decode(state.encode());

                state.items.reverse();
                decodedState.decode(state.encode());

                assert.deepStrictEqual(decodedState.items.map((i) => i.name), ["b", "a"]);
                assertDeepStrictEqualEncodeAll(state);
            });
        });

        describe("#sort() in the same patch as another operation (#249)", () => {
            const byName = (a: any, b: any) => nameOf(a).localeCompare(nameOf(b));

            it("shift() then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.shift();
                    arr.sort(byName);
                }, ["a", "b", "c"]);
            });

            it("pop() then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.pop();
                    arr.sort(byName);
                }, ["b", "c", "d"]);
            });

            it("push() then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr.push(wrap("0"));
                    arr.sort(byName);
                }, ["0", "a", "b", "c", "d"]);
            });

            it("unshift() then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr.unshift(wrap("e"));
                    arr.sort(byName);
                }, ["a", "b", "c", "d", "e"]);
            });

            it("splice() then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.splice(1, 1);
                    arr.sort(byName);
                }, ["a", "c", "d"]);
            });

            it("index write then sort()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr[0] = wrap("z");
                    arr.sort(byName);
                }, ["a", "b", "c", "z"]);
            });

            it("sort() then shift()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.sort(byName);
                    arr.shift();
                }, ["b", "c", "d"]);
            });

            it("sort() then pop()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.sort(byName);
                    arr.pop();
                }, ["a", "b", "c"]);
            });

            it("sort() then splice()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr.sort(byName);
                    arr.splice(0, 2, wrap("x"));
                }, ["x", "c", "d"]);
            });

            it("sort() then index write", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr.sort(byName);
                    arr[3] = wrap("z");
                }, ["a", "b", "c", "z"]);
            });

            it("sort() then unshift() and push()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr.sort(byName);
                    arr.unshift(wrap("0"));
                    arr.push(wrap("e"));
                }, ["0", "a", "b", "c", "d", "e"]);
            });

            it("unshift(), sort(), unshift() on an array the client already holds", () => {
                assertSameTick(["b", "c", "a"], (arr, wrap) => {
                    arr.unshift(wrap("x"));
                    arr.sort(byName);
                    arr.unshift(wrap("y"));
                }, ["y", "a", "b", "c", "x"]);
            });

            it("sort() twice", () => {
                assertSameTick(["d", "b", "c", "a"], (arr) => {
                    arr.sort(byName);
                    arr.sort((a, b) => byName(b, a));
                }, ["d", "c", "b", "a"]);
            });

            it("sort() with an inconsistent comparator", () => {
                // seeded PRNG: sorting a second copy would not reproduce the order
                let seed = 1;
                const flaky = () => (seed = (seed * 16807) % 2147483647) % 3 - 1;
                const { state, decodedState } = synced(["a", "b", "c", "d", "e", "f"]);

                state.items.sort(flaky);
                decodedState.decode(state.encode());

                assert.deepStrictEqual(decodedState.items.map(nameOf), state.items.map(nameOf));
                assertRefIdCounts(state, decodedState);
            });

            it("sort() of an already-sorted array records nothing", () => {
                const { state } = synced(["a", "b", "c"]);

                state.items.sort(byName);
                state.strings.sort();
                assert.strictEqual(state.items[$changes].changed, false);
                assert.strictEqual(state.strings[$changes].changed, false);
            });

            describe("while tracking is paused", () => {
                it("push() then untracked sort()", () => {
                    assertUntracked((arr, wrap) => {
                        arr.push(wrap("e"));
                        arr.untracked(() => arr.sort(byName));
                    }, ["a", "b", "c", "d", "e"], ["d", "b", "c", "a", "e"]);
                });

                it("pop() then untracked sort()", () => {
                    assertUntracked((arr) => {
                        arr.pop();
                        arr.untracked(() => arr.sort(byName));
                    }, ["b", "c", "d"], ["d", "b", "c"]);
                });

                it("index write then untracked sort()", () => {
                    assertUntracked((arr, wrap) => {
                        arr[0] = wrap("z");
                        arr.untracked(() => arr.sort(byName));
                    }, ["a", "b", "c", "z"], ["z", "b", "c", "a"]);
                });

                it("sort() then untracked sort()", () => {
                    assertUntracked((arr) => {
                        arr.sort(byName);
                        arr.untracked(() => arr.sort((a, b) => byName(b, a)));
                    }, ["d", "c", "b", "a"], ["a", "b", "c", "d"]);
                });

                it("untracked sort() then push()", () => {
                    assertUntracked((arr, wrap) => {
                        arr.untracked(() => arr.sort(byName));
                        arr.push(wrap("e"));
                    }, ["a", "b", "c", "d", "e"], ["d", "b", "c", "a", "e"]);
                });

                it("push() then untracked reverse()", () => {
                    assertUntracked((arr, wrap) => {
                        arr.push(wrap("e"));
                        arr.untracked(() => arr.reverse());
                    }, ["e", "a", "c", "b", "d"], ["d", "b", "c", "a", "e"]);
                });

                it("sort() then untracked shift()", () => {
                    assertUntracked((arr) => {
                        arr.sort(byName);
                        arr.untracked(() => arr.shift());
                    }, ["b", "c", "d"], ["a", "b", "c", "d"]);
                });

                it("sort() then untracked pop()", () => {
                    assertUntracked((arr) => {
                        arr.sort(byName);
                        arr.untracked(() => arr.pop());
                    }, ["a", "b", "c"], ["a", "b", "c", "d"]);
                });
            });
        });

        describe("#pop() / #shift() while tracking is paused (#251)", () => {
            it("untracked pop()", () => {
                assertUntracked((arr) => {
                    arr.untracked(() => arr.pop());
                }, ["d", "b", "c"], ["d", "b", "c", "a"]);
            });

            it("untracked shift()", () => {
                assertUntracked((arr) => {
                    arr.untracked(() => arr.shift());
                }, ["b", "c", "a"], ["d", "b", "c", "a"]);
            });

            it("index write then untracked pop() of that slot", () => {
                assertUntracked((arr, wrap) => {
                    arr[3] = wrap("z");
                    arr.untracked(() => arr.pop());
                }, ["d", "b", "c"], ["d", "b", "c", "z"]);
            });

            it("index write then untracked shift() of that slot", () => {
                assertUntracked((arr, wrap) => {
                    arr[0] = wrap("z");
                    arr.untracked(() => arr.shift());
                }, ["b", "c", "a"], ["z", "b", "c", "a"]);
            });

            it("index write of a falsy value then untracked shift() of that slot", () => {
                assertUntracked((arr, wrap) => {
                    arr[0] = wrap("");
                    arr.untracked(() => arr.shift());
                }, ["b", "c", "a"], ["", "b", "c", "a"]);
            });

            it("push() then untracked pop()", () => {
                assertUntracked((arr, wrap) => {
                    arr.push(wrap("e"));
                    arr.untracked(() => arr.pop());
                }, ["d", "b", "c", "a"], ["d", "b", "c", "a", "e"]);
            });

            it("unshift() then untracked shift()", () => {
                assertUntracked((arr, wrap) => {
                    arr.unshift(wrap("e"));
                    arr.untracked(() => arr.shift());
                }, ["d", "b", "c", "a"], ["e", "d", "b", "c", "a"]);
            });

            it("index write then untracked splice() of that slot", () => {
                assertUntracked((arr, wrap) => {
                    arr[1] = wrap("z");
                    arr.untracked(() => arr.splice(1, 1));
                }, ["d", "c", "a"], ["d", "z", "c", "a"]);
            });

            it("index write then pauseTracking() pop()", () => {
                assertUntracked((arr, wrap) => {
                    arr[3] = wrap("z");
                    arr.pauseTracking();
                    arr.pop();
                    arr.resumeTracking();
                }, ["d", "b", "c"], ["d", "b", "c", "z"]);
            });

            it("index write then tracked pop() / shift() of that slot", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr[3] = wrap("z");
                    arr[0] = wrap("y");
                    arr.pop();
                    arr.shift();
                }, ["b", "c"]);
            });

            it("index write of a falsy value then tracked shift()", () => {
                assertSameTick(["d", "b", "c", "a"], (arr, wrap) => {
                    arr[1] = wrap("");
                    arr.shift();
                }, ["", "c", "a"]);
            });
        });

        describe("`arr[i] = null | undefined` removes the element on both sides (#254)", () => {
            const nextTick: Record<string, (arr: ArraySchema<any>, wrap: (name: string) => any) => void> = {
                "arr[1] = x": (arr, wrap) => { arr[1] = wrap("x"); },
                "push()": (arr, wrap) => { arr.push(wrap("x")); },
                "pop()": (arr) => { arr.pop(); },
                "shift()": (arr) => { arr.shift(); },
                "unshift()": (arr, wrap) => { arr.unshift(wrap("x")); },
            };

            for (const [label, op] of Object.entries(nextTick)) {
                it(`then ${label} next tick`, () => {
                    for (const nullish of [null, undefined]) {
                        const { state, decodedState } = synced(["a", "b", "c"]);
                        (state.items as any)[1] = nullish;
                        (state.strings as any)[1] = nullish;
                        assert.deepStrictEqual(state.items.map(nameOf), ["a", "c"]);
                        assert.deepStrictEqual([...state.strings], ["a", "c"]);
                        encodeAndAssertEquals(state, decodedState);

                        op(state.items, item);
                        op(state.strings, (name) => name);
                        encodeAndAssertEquals(state, decodedState);
                        assertRefIdCounts(state, decodedState);
                        assertDeepStrictEqualEncodeAll(state);
                    }
                });
            }

            it("child mutation after removal reaches the right element", () => {
                const { state, decodedState } = synced(["a", "b", "c"]);
                (state.items as any)[1] = null;
                decodedState.decode(state.encode());

                state.items[1].name = "C";
                encodeAndAssertEquals(state, decodedState);
                assert.deepStrictEqual(decodedState.items.map(nameOf), ["a", "C"]);
            });
        });

        it("#flat", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            assert.throws(() => { arr.flat(); }, /not supported/i);
        })

        it("#flatMap", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            assert.throws(() => { arr.flatMap(() => {}); }, /not supported/i);
        });

        it(".length = 0", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            arr.length = 0;

            assert.deepStrictEqual([], arr.toJSON());
        });

        it(".length = x", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            arr.length = 3;

            assert.deepStrictEqual([1,2,3], arr.toJSON());
        });

        it(".every()", () => {
            const arr = new ArraySchema<Player>();
            arr.push(new Player().assign({ x: 1, y: 1 }));
            arr.push(new Player().assign({ x: 2, y: 2 }));
            arr.push(new Player().assign({ x: 3, y: 3 }));
            arr.push(new Player().assign({ x: 4, y: 4 }));
            arr.every((player) => player.x !== undefined);
        });

        it(".some()", () => {
            const arr = new ArraySchema<Player>();
            arr.push(new Player().assign({ x: 1, y: 1 }));
            arr.push(new Player().assign({ x: 2, y: 2 }));
            assert.strictEqual(true, arr.some((player) => player.x === 1));
        });

        it("#at()", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            assert.strictEqual(1, arr.at(0));
            assert.strictEqual(3, arr.at(2));
            assert.strictEqual(5, arr.at(-1));
            assert.strictEqual(1, arr.at(-5));
            assert.strictEqual(undefined, arr.at(5));
            assert.strictEqual(undefined, arr.at(-6));
        });

        it("#with()", () => {
            const arr = new ArraySchema<number>(1, 2, 3, 4, 5);
            assert.deepStrictEqual([1, 6, 3, 4, 5], arr.with(1, 6).toJSON());
            assert.deepStrictEqual([1, 2, 3, 4, 7], arr.with(-1, 7).toJSON());
            assert.deepStrictEqual([1, 2, 3, 8, 5], arr.with(-2, 8).toJSON());
        });

        it("#toSpliced()", () => {
            const arr = new ArraySchema<number>(1, 2, 3);
            assert.deepStrictEqual([1, 9, 3], arr.toSpliced(1, 1, 9));
            assert.deepStrictEqual([1, 2, 3], arr.toJSON());

            // omitted deleteCount removes to the end; explicit undefined removes nothing
            assert.deepStrictEqual([1], arr.toSpliced(1));
            assert.deepStrictEqual([1, 2, 3], arr.toSpliced(1, undefined));
            assert.deepStrictEqual([1, 2, 3], arr.toSpliced());
            assert.deepStrictEqual([1, 2, 4, 3], arr.toSpliced(-1, 0, 4));
        });

        it("#reduce()", () => {
            const arr = new ArraySchema<string>("a", "b", "c");
            assert.strictEqual("abc", arr.reduce((acc, v) => acc + v));
            assert.strictEqual("_abc", arr.reduce((acc, v) => acc + v, "_"));
            assert.strictEqual("undefinedabc", arr.reduce((acc: any, v) => acc + v, undefined));

            let calls = 0;
            assert.strictEqual("x", new ArraySchema<string>("x").reduce((acc, v) => { calls++; return acc + v; }));
            assert.strictEqual(0, calls);

            assert.throws(() => new ArraySchema<string>().reduce((acc, v) => acc + v), TypeError);
        });

        it("#reduceRight()", () => {
            const arr = new ArraySchema<string>("a", "b", "c");
            assert.strictEqual("cba", arr.reduceRight((acc, v) => acc + v));
            assert.strictEqual("_cba", arr.reduceRight((acc, v) => acc + v, "_"));
            assert.strictEqual("undefinedcba", arr.reduceRight((acc: any, v) => acc + v, undefined));

            let calls = 0;
            assert.strictEqual("x", new ArraySchema<string>("x").reduceRight((acc, v) => { calls++; return acc + v; }));
            assert.strictEqual(0, calls);

            assert.throws(() => new ArraySchema<string>().reduceRight((acc, v) => acc + v), TypeError);
        });

        it("#toSpliced() does not record changes on the source array", () => {
            const state = new State();
            state.arrayOfPlayers = new ArraySchema(new Player("A"), new Player("B"));

            const encoder = getEncoder(state);
            encoder.discardChanges();

            const spliced = state.arrayOfPlayers.toSpliced(0, 1);
            assert.strictEqual(1, spliced.length);
            assert.strictEqual("B", spliced[0].name);
            assert.strictEqual(2, state.arrayOfPlayers.length);
            assert.strictEqual(false, encoder.hasChanges);
        });

        it(".from()", () => {
            const numbers = [1,2,3,4,5];
            assert.deepStrictEqual(numbers, ArraySchema.from(numbers).toJSON());

            const strings = ["one", "two", "three"];
            assert.deepStrictEqual(strings, ArraySchema.from(strings).toJSON());

            const map = new Map();
            map.set("one", 1);
            map.set("two", 2);

            assert.deepStrictEqual(Array.from(map.values()), ArraySchema.from(map.values()).toJSON());
        });
    });

    describe("ArraySchema <-> Array type interchangability", () => {
        it("should allow assigning array to an ArraySchema", () => {
            class State extends Schema {
                @type(["number"]) numbers: number[] = new ArraySchema<number>();
            }

            const state = new State();
            state.numbers = [1, 2, 3, 4, 5];

            const decodedState = new State();
            decodedState.decode(state.encode());
            assert.deepStrictEqual([1, 2, 3, 4, 5], Array.from(decodedState.numbers));

            assertDeepStrictEqualEncodeAll(state);
        });
    });

    describe("Edge cases", () => {
        it("set values by index, sort, and then get values by index", () => {
            const arr = new ArraySchema<number>();
            arr[0] = 100;
            arr[1] = 50;

            const copy = arr.slice(0).sort((a, b) => a - b);
            assert.strictEqual(50, copy[0]);
            assert.strictEqual(100, copy[1]);
        });

        it("should not crash when setting undefined values within sparse arrays", () => {
            class Item extends Schema {
                @type("string") name: string;
            }
            class State extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }

            const state = new State();
            const decodedState = new State();
            decodedState.decode(state.encodeAll());

            // Add some items
            state.items.push(new Item().assign({ name: "Item 1" }));
            state.items.push(new Item().assign({ name: "Item 2" }));
            state.items.push(new Item().assign({ name: "Item 3" }));

            decodedState.decode(state.encodeAll());
            assert.strictEqual(3, decodedState.items.length);

            // Scenario 1: Explicitly set item to undefined
            // This should trigger the undefined value issue in encodeValue
            state.items[1] = undefined;

            // This should not throw an error, but internally it might cause issues
            // when encodeValue tries to access value[$refId] on undefined
            assert.doesNotThrow(() => {
                const encoded = state.encode();
                decodedState.decode(encoded);
            }, "Setting array item to undefined should not throw during encoding");

            // Verify the item was removed
            assert.strictEqual(2, state.items.length);
            assert.strictEqual(2, decodedState.items.length);
            assert.strictEqual("Item 1", decodedState.items[0].name);
            assert.strictEqual("Item 3", decodedState.items[1].name);

            // Scenario 2: Create sparse array with holes
            state.items = new ArraySchema<Item>();
            state.items[0] = new Item().assign({ name: "Sparse 0" });
            state.items[2] = new Item().assign({ name: "Sparse 2" }); // Skip index 1
            state.items[4] = new Item().assign({ name: "Sparse 4" }); // Skip index 3

            // This should handle sparse arrays correctly
            assert.doesNotThrow(() => {
                const encoded = state.encode();
                decodedState.decode(encoded);
            }, "Sparse arrays should not throw during encoding");

            // Verify sparse array handling
            assert.strictEqual(3, decodedState.items.length);
            assert.strictEqual("Sparse 0", decodedState.items[0].name);
            assert.strictEqual("Sparse 2", decodedState.items[1].name);
            assert.strictEqual("Sparse 4", decodedState.items[2].name);


            // Scenario 3: Delete items and then try to encode
            state.items = new ArraySchema<Item>();
            state.items.push(new Item().assign({ name: "Delete 1" }));
            state.items.push(new Item().assign({ name: "Delete 2" }));
            state.items.push(new Item().assign({ name: "Delete 3" }));

            assertDeepStrictEqualEncodeAll(state);
        });

        it("fix 'Decode warning: trying to remove refId that doesn't exist'", () => {
            /**
             * This test was triggering "Decode warning: trying to remove refId that doesn't exist"
             * when removing items from an ArraySchema.
             *
             * The issue was caused by ArraySchema using `tmpItems` during `$getByIndex`.
             * TODO: need to avoid using `tmpItems` during decoding.
             */
            class Item extends Schema {
                @type("string") name: string;
            }
            class Player extends Schema {
                @type([Item]) items = new ArraySchema<Item>();
            }
            class State extends Schema {
                @type(Player) player = new Player();
            }

            const state = new State();
            const decodedState = new State();
            state.player.items.push(new Item().assign({ name: "Item 1" }));
            state.player.items.push(new Item().assign({ name: "Item 2" }));
            decodedState.decode(state.encodeAll());

            decodedState.decode(state.encode());

            state.player.items.splice(0, 1);
            decodedState.decode(state.encode());

            state.player.items.splice(0, 1);
            decodedState.decode(state.encode());

            assert.deepStrictEqual(state.toJSON(), decodedState.toJSON());
            assertDeepStrictEqualEncodeAll(state);
        });
    });

    /**
     * An ArraySchema of Schema children encodes deletes as DELETE_BY_REFID, which
     * the decoder resolves against *every* reference to the instance. An item
     * pushed and removed within the same tick must therefore never reach the wire
     * as a DELETE: the client was never sent the ADD, so the delete would
     * decrement a refCount owned by whichever other collection still holds it.
     *
     * `ArraySchema.$cancelAdd` erases the staged wire slot instead
     * (`ChangeTree.removeAt`, the inverse of `insertAt`), so the add never
     * happened from any emitter's point of view — and later slots shift down,
     * which is what keeps a mid-array cancel (unshift + shift) positionally
     * correct on the client.
     */
    describe("same-tick add + remove of Schema children", () => {
        describe("shared instance refCount", () => {
            class Child extends Schema {
                @type("string") kind = "bag";
            }
            class Entity extends Schema {
                @type("string") name = "";
                @type(Child) child: Child;
            }
            class State extends Schema {
                @type({ map: Entity }) entities = new MapSchema<Entity>();
                @type([Entity]) list = new ArraySchema<Entity>();
            }

            function setup() {
                const state = new State();
                const encoder = getEncoder(state);
                const decodedState = createInstanceFromReflection(state);
                const decoder = getDecoder(decodedState);
                return { state, encoder, decodedState, decoder };
            }

            const entity = () => Object.assign(new Entity(), { name: "e0", child: new Child() });

            for (const [label, remove] of [
                ["splice()", (list: ArraySchema<Entity>) => list.splice(0, 1)],
                ["pop()", (list: ArraySchema<Entity>) => list.pop()],
                ["shift()", (list: ArraySchema<Entity>) => list.shift()],
            ] as const) {
                it(`push + ${label} in the same tick must not drop the shared instance's refCount`, () => {
                    const { state, encoder, decodedState, decoder } = setup();

                    const e = entity();
                    state.entities.set("e0", e);
                    state.list.push(e);
                    remove(state.list);

                    decodedState.decode(state.encode());

                    const refId = e[$refId];
                    assert.strictEqual(
                        decoder.root.refCount[refId],
                        encoder.root.refCount[refId],
                        `refCount diverged for the entity still held by 'entities'`
                    );
                    assert.ok(decoder.root.refs.has(refId), "decoder dropped a live reference");
                    assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
                });
            }

            it("does not warn when the instance is later removed for real", () => {
                const { state, decodedState } = setup();

                const e = entity();
                state.entities.set("e0", e);
                state.list.push(e);
                state.list.splice(0, 1);
                decodedState.decode(state.encode());

                const warnings: string[] = [];
                const originalWarn = console.warn;
                console.warn = (...args: any[]) => warnings.push(String(args[0]));
                try {
                    state.entities.delete("e0");
                    decodedState.decode(state.encode());
                } finally {
                    console.warn = originalWarn;
                }

                assert.deepStrictEqual(warnings, []);
                assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
            });

            it("does not disturb an instance the client already knows", () => {
                const { state, encoder, decodedState, decoder } = setup();

                const e = entity();
                state.entities.set("e0", e);
                decodedState.decode(state.encode());

                const refId = e[$refId];
                assert.strictEqual(decoder.root.refCount[refId], 1);

                // transient visit to the array, a tick after the entity became known
                state.list.push(e);
                state.list.splice(0, 1);

                const patch = state.encode();
                assert.strictEqual(patch.byteLength, 0, "nothing changed — the patch must be empty");

                decodedState.decode(patch);
                assert.strictEqual(decoder.root.refCount[refId], encoder.root.refCount[refId]);
                assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
            });

            it("still deletes an item the client did receive", () => {
                const { state, encoder, decodedState, decoder } = setup();

                const e = entity();
                state.entities.set("e0", e);
                state.list.push(e);
                decodedState.decode(state.encode());
                assert.strictEqual(decodedState.list.length, 1);

                state.list.splice(0, 1);
                decodedState.decode(state.encode());

                const refId = e[$refId];
                assert.strictEqual(decodedState.list.length, 0);
                assert.strictEqual(decoder.root.refCount[refId], encoder.root.refCount[refId]);
                assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
            });

            it("clear() in the same tick is unaffected", () => {
                const { state, encoder, decodedState, decoder } = setup();

                const e = entity();
                state.entities.set("e0", e);
                state.list.push(e);
                state.list.clear();

                decodedState.decode(state.encode());

                const refId = e[$refId];
                assert.strictEqual(decoder.root.refCount[refId], encoder.root.refCount[refId]);
                assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
            });
        });

        describe("staged layout", () => {
            class Item extends Schema {
                @type("string") name = "";
            }
            class State extends Schema {
                @type([Item]) list = new ArraySchema<Item>();
            }

            const item = (name: string) => Object.assign(new Item(), { name });
            const names = (arr: ArraySchema<Item>) => Array.from(arr).map((i) => i.name);

            /** Client bootstrapped with `list = [a, b, ...]` (one name per entry). */
            function bootstrapped(...initial: string[]) {
                const state = new State();
                const encoder = getEncoder(state);
                const decodedState = createInstanceFromReflection(state);
                const decoder = getDecoder(decodedState);
                state.list.push(...initial.map(item));
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), initial);
                return { state, encoder, decodedState, decoder };
            }

            function assertInSync(state: State, decodedState: State) {
                assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
                assertRefIdCounts(state, decodedState);
                assertNoOrphanRefs(state, decodedState);
            }

            // The cases that only slot erasure fixes: the cancelled slot is *inside*
            // the client's range, so a suppressed DELETE would leave ADD@1 to
            // splice-insert at an occupied index.
            it("unshift two, shift one: the survivor lands at index 0", () => {
                const { state, decodedState } = bootstrapped("a", "b");
                state.list.unshift(item("X"), item("Y"));
                state.list.shift();
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), ["Y", "a", "b"]);
                assertInSync(state, decodedState);
            });

            it("unshift then splice-replace at 0: the client keeps its first element", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                state.list.unshift(item("P"));
                state.list.splice(0, 1, item("Y"));
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), ["Y", "a", "b", "c"]);
                assertInSync(state, decodedState);
            });

            it("unshift twice, shift once", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                state.list.unshift(item("X"));
                state.list.unshift(item("Z"));
                state.list.shift();
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), ["X", "a", "b", "c"]);
                assertInSync(state, decodedState);
            });

            it("push then splice-replace the pushed slot", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                state.list.push(item("X"));
                state.list.splice(3, 1, item("Y"));
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), ["a", "b", "c", "Y"]);
                assertInSync(state, decodedState);
            });

            it("push then splice a range that excludes the pushed slot (byte-identical control)", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                state.list.push(item("X"));
                state.list.splice(1, 2, item("Y"));
                const patch = state.encode();
                assert.strictEqual(patch.byteLength, 20);
                decodedState.decode(patch);
                assert.deepStrictEqual(names(decodedState.list), ["a", "Y", "X"]);
                assertInSync(state, decodedState);
            });

            it("push then splice a range that ends on the pushed slot (leftover cancel)", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                state.list.push(item("X"));
                state.list.splice(2, 2);
                const patch = state.encode();
                assert.strictEqual(patch.byteLength, 4, "only c's DELETE_BY_REFID should go out");
                decodedState.decode(patch);
                assert.deepStrictEqual(names(decodedState.list), ["a", "b"]);
                assertInSync(state, decodedState);
            });

            it("primitive arrays are cancelled too", () => {
                class Prim extends Schema {
                    @type(["string"]) list = new ArraySchema<string>();
                }
                const state = new Prim();
                const decodedState = createInstanceFromReflection(state);
                state.list.push("a", "b");
                decodedState.decode(state.encode());

                state.list.push("X");
                state.list.pop();
                const patch = state.encode();
                assert.strictEqual(patch.byteLength, 0, "nothing changed — the patch must be empty");
                decodedState.decode(patch);
                assert.deepStrictEqual(Array.from(decodedState.list), ["a", "b"]);

                // a positional DELETE here would hit the client's "a"
                state.list.unshift("X");
                state.list.shift();
                decodedState.decode(state.encode());
                assert.deepStrictEqual(Array.from(decodedState.list), ["a", "b"]);
            });

            it("a full sync inside the tick makes the pending indexes load-bearing", () => {
                // encodeAll() emits from `items` without draining `collDirty`, so the
                // client already holds every pending slot positionally. Cancelling one
                // would shift the rest down and splice-insert at occupied indexes.
                const state = new State();
                const encoder = getEncoder(state);
                const decodedState = createInstanceFromReflection(state);
                state.list.push(item("a"), item("b"), item("c"), item("d"));
                decodedState.decode(encoder.encodeAll()); // no discardChanges
                state.list.splice(1, 1);
                decodedState.decode(state.encode());
                assert.deepStrictEqual(names(decodedState.list), ["a", "c", "d"]);
                assertInSync(state, decodedState);
            });

            it("proxy `arr[i] = undefined` cancels a same-tick push", () => {
                const { state, decodedState } = bootstrapped("a", "b", "c");
                const warnings: string[] = [];
                const originalWarn = console.warn;
                console.warn = (...args: any[]) => warnings.push(String(args[0]));
                try {
                    state.list.push(item("X"));
                    (state.list as any)[3] = undefined;
                    decodedState.decode(state.encode());
                } finally {
                    console.warn = originalWarn;
                }
                assert.deepStrictEqual(warnings, []);
                assert.deepStrictEqual(names(state.list), ["a", "b", "c"]);
                assertInSync(state, decodedState);
            });

            describe("StateView", () => {
                class Entity extends Schema {
                    @type("string") name = "";
                }
                class ViewState extends Schema {
                    @view() @type([Entity]) list = new ArraySchema<Entity>();
                }

                function trapWarnings(fn: () => void): string[] {
                    const warnings: string[] = [];
                    const originalWarn = console.warn, originalError = console.error;
                    console.warn = (...args: any[]) => warnings.push(String(args[0]));
                    console.error = (...args: any[]) => warnings.push(String(args[0]));
                    try { fn(); } finally { console.warn = originalWarn; console.error = originalError; }
                    return warnings;
                }

                it("push + view.add + pop in one tick", () => {
                    const state = new ViewState();
                    const encoder = getEncoder(state);
                    const client = createClientWithView(state);
                    client.view.add(state);
                    const a = Object.assign(new Entity(), { name: "a" });
                    state.list.push(a);
                    client.view.add(a);
                    encodeMultiple(encoder, state, [client]);
                    assert.deepStrictEqual(client.state.list.map((e) => e.name), ["a"]);

                    const warnings = trapWarnings(() => {
                        const e = Object.assign(new Entity(), { name: "e" });
                        state.list.push(e);
                        client.view.add(e);
                        state.list.pop();
                        encodeMultiple(encoder, state, [client]);
                    });
                    assert.deepStrictEqual(warnings, []);
                    assert.deepStrictEqual(client.state.list.map((e) => e.name), ["a"]);
                    assertNoOrphanRefs(state, client.state);
                });

                it("push + pop + view.remove in one tick", () => {
                    const state = new ViewState();
                    const encoder = getEncoder(state);
                    const client = createClientWithView(state);
                    client.view.add(state);
                    const a = Object.assign(new Entity(), { name: "a" });
                    state.list.push(a);
                    client.view.add(a);
                    encodeMultiple(encoder, state, [client]);

                    const warnings = trapWarnings(() => {
                        const e = Object.assign(new Entity(), { name: "e" });
                        state.list.push(e);
                        state.list.pop();
                        client.view.remove(e);
                        encodeMultiple(encoder, state, [client]);
                    });
                    assert.deepStrictEqual(warnings, []);
                    assert.deepStrictEqual(client.state.list.map((e) => e.name), ["a"]);
                    assertNoOrphanRefs(state, client.state);
                });

                /** Client bootstrapped with `list = names`, only `visible` added to its view. */
                function viewClient(names: string[], visible: string[]) {
                    const state = new ViewState();
                    const encoder = getEncoder(state);
                    const client = createClientWithView(state);
                    client.view.add(state);
                    for (const name of names) {
                        const e = Object.assign(new Entity(), { name });
                        state.list.push(e);
                        if (visible.includes(name)) { client.view.add(e); }
                    }
                    encodeMultiple(encoder, state, [client]);
                    return { state, encoder, client };
                }

                it("unshift + view.add + shift: the neighbour inheriting the slot stays hidden", () => {
                    // `e`'s parent edge still names slot 0, which hidden `a` now holds
                    const { state, encoder, client } = viewClient(["a", "b"], ["b"]);

                    const warnings = trapWarnings(() => {
                        const e = Object.assign(new Entity(), { name: "e" });
                        state.list.unshift(e);
                        client.view.add(e);
                        state.list.shift();
                        encodeMultiple(encoder, state, [client]);
                    });
                    assert.deepStrictEqual(warnings, []);
                    assert.deepStrictEqual(client.state.list.map((e) => e.name), ["b"]);
                    assertNoOrphanRefs(state, client.state);
                });

                it("unshift two + view.add + shift: the survivor is re-addressed to its new slot", () => {
                    // `e2` moves from slot 1 to 0; a stale index would send hidden `a` instead
                    const { state, encoder, client } = viewClient(["a", "b"], []);

                    const warnings = trapWarnings(() => {
                        const e1 = Object.assign(new Entity(), { name: "e1" });
                        const e2 = Object.assign(new Entity(), { name: "e2" });
                        state.list.unshift(e1, e2);
                        client.view.add(e1);
                        client.view.add(e2);
                        state.list.shift();
                        encodeMultiple(encoder, state, [client]);
                    });
                    assert.deepStrictEqual(warnings, []);
                    assert.deepStrictEqual(client.state.list.map((e) => e.name), ["e2"]);
                    assertNoOrphanRefs(state, client.state);
                });
            });
        });

        describe("instance aliased into a Schema field while its array slot is cancelled", () => {
            // Real-world shape (reported from a game server): a path of Points is
            // pushed into `moves`, and each movement step aliases `moves[0]` into
            // `targetMove` and shifts it out — many steps per encode window. The
            // array's ADD for the aliased Point never reaches the client, its slot
            // does, and the field's later DELETE_AND_ADD then removeRef's an already
            // collected refId. The client warns on every tick after, and its `moves`
            // is silently off by one before that. Fires on the Schema *field* op
            // (`decodeSchemaOperation`), which is the stack users actually see.
            class Point extends Schema {
                @type("number") x = 0;
                @type("number") y = 0;
            }
            class Player extends Schema {
                @type("number") speed = 1;
                @type([Point]) moves = new ArraySchema<Point>();
                @type(Point) targetMove = new Point();
                @type(Point) pos = new Point();
            }
            class State extends Schema {
                @type({ map: Player }) players = new MapSchema<Player>();
            }

            // The bug needs the Player tree enqueued BEFORE the path is pushed, so the
            // field op that introduces the aliased Point decodes ahead of the array's
            // phantom delete (the other way round the delete names an unknown refId
            // and is ignored). The real handler guarantees that order by reassigning
            // `moves` first; a scalar write is the minimal form of the same condition.
            const orderings: Array<[string, (p: Player) => void]> = [
                ["moves reassigned first (the real handler)", (p) => { p.moves = new ArraySchema<Point>(); }],
                ["scalar Player field written first", (p) => { p.speed = 2; }],
            ];

            for (const [ordering, dirtyPlayer] of orderings) {
                for (const stepsPerPatch of [1, 20]) {
                    it(`${ordering}, ${stepsPerPatch} step(s) per patch`, () => {
                        const state = new State();
                        getEncoder(state);
                        const decodedState = createInstanceFromReflection(state);
                        const player = new Player();
                        state.players.set("p1", player);
                        decodedState.decode(state.encode());

                        dirtyPlayer(player);
                        for (let i = 2; i <= 30; i++) {
                            player.moves.push(Object.assign(new Point(), { x: i, y: i }));
                        }

                        const warnings: string[] = [];
                        const originalWarn = console.warn;
                        console.warn = (...args: any[]) => warnings.push(String(args[0]));
                        try {
                            let patches = 0;
                            while (player.moves.length > 0 && patches < 40) {
                                for (let s = 0; s < stepsPerPatch && player.moves.length > 0; s++) {
                                    const move = player.moves[0];
                                    player.targetMove = move; // alias: two parents
                                    player.pos.x = move.x;
                                    player.pos.y = move.y;
                                    player.moves.shift(); // consumed inside the same patch window
                                }
                                decodedState.decode(state.encode());
                                patches++;

                                // Index skew is the primary symptom: it appears a full patch
                                // before the warning, and an app that never aliases a second
                                // instance would desync silently and never log at all.
                                const decodedPlayer = decodedState.players.get("p1")!;
                                assert.deepStrictEqual(
                                    decodedPlayer.moves.map((p) => p.x),
                                    player.moves.map((p) => p.x),
                                    `moves misaligned after patch ${patches}`,
                                );
                                assert.strictEqual(decodedPlayer.targetMove.x, player.targetMove.x);
                                assert.deepStrictEqual(warnings, [], `decoder warned during patch ${patches}`);
                                assertRefIdCounts(state, decodedState);
                                assertNoOrphanRefs(state, decodedState);
                            }
                        } finally {
                            console.warn = originalWarn;
                        }
                    });
                }
            }
        });
    });

    describe("remove then insert in the same patch", () => {
        class Item extends Schema {
            @type("number") id: number;
        }
        class State extends Schema {
            @type(["number"]) numbers = new ArraySchema<number>();
            @type([Item]) items = new ArraySchema<Item>();
        }

        const item = (id: number) => new Item().assign({ id });
        const ids = (arr: ArraySchema<Item>) => arr.map((i) => i.id);

        /** Client bootstrapped via encodeAll(); `mutate` then runs as a single patch. */
        function sync(initial: (state: State) => void, mutate: (state: State) => void) {
            const state = new State();
            initial(state);
            const encoder = getEncoder(state);
            const decodedState = createInstanceFromReflection(state);
            decodedState.decode(encoder.encodeAll());
            encoder.discardChanges();

            mutate(state);
            decodedState.decode(encoder.encode());

            assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
            assertRefIdCounts(state, decodedState);
            assertNoOrphanRefs(state, decodedState);
            return decodedState;
        }

        it("splice() append after a staged delete lands after the survivors", () => {
            const decoded = sync((s) => s.numbers.push(1, 2), (s) => {
                s.numbers.splice(0, 1);
                s.numbers.splice(1, 0, 3);
            });
            assert.deepStrictEqual(Array.from(decoded.numbers), [2, 3]);
        });

        it("unshift(shift()) keeps the instance", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                s.items.unshift(s.items.shift());
            });
            assert.deepStrictEqual(ids(decoded.items), [1, 2]);
        });

        it("unshift(pop()) moves the instance to the front", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2), item(3)), (s) => {
                s.items.unshift(s.items.pop());
            });
            assert.deepStrictEqual(ids(decoded.items), [3, 1, 2]);
        });

        it("splice() re-insert of a removed instance ahead of its old slot", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2), item(3)), (s) => {
                const [removed] = s.items.splice(2, 1);
                s.items.splice(0, 0, removed);
            });
            assert.deepStrictEqual(ids(decoded.items), [3, 1, 2]);
        });

        it("unshift() + shift() on primitives keeps the client's first element", () => {
            const decoded = sync((s) => s.numbers.push(1, 2), (s) => {
                s.numbers.unshift(3);
                s.numbers.unshift(4);
                s.numbers.shift();
            });
            assert.deepStrictEqual(Array.from(decoded.numbers), [3, 1, 2]);
        });

        it("splice-replace then pop() deletes the element the client holds", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                s.items.splice(1, 1, item(3));
                s.items.pop();
            });
            assert.deepStrictEqual(ids(decoded.items), [1]);
        });

        it("index write then pop() deletes the element the client holds", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                s.items[1] = item(3);
                s.items.pop();
            });
            assert.deepStrictEqual(ids(decoded.items), [1]);
        });

        it("splice-replace, then an insert ahead of it, then delete it", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2), item(3)), (s) => {
                s.items.splice(1, 1, item(4));
                s.items.unshift(item(5));
                s.items.splice(2, 1);
            });
            assert.deepStrictEqual(ids(decoded.items), [5, 1, 3]);
        });

        it("unshift() then an index write over the unshifted slot", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                s.items.unshift(item(3));
                s.items[0] = item(4);
            });
            assert.deepStrictEqual(ids(decoded.items), [4, 1, 2]);
        });

        it("pop() of an instance duplicated in an earlier patch deletes the last copy", () => {
            const one = item(1);
            const decoded = sync((s) => s.items.push(one, item(2), one), (s) => {
                s.items.pop();
                s.items.unshift(item(3));
            });
            assert.deepStrictEqual(ids(decoded.items), [3, 1, 2]);
        });

        it("unshift() of more items than were shifted off", () => {
            const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                s.items.shift();
                s.items.unshift(item(3), item(4));
            });
            assert.deepStrictEqual(ids(decoded.items), [3, 4, 2]);
        });

        // `decodeArray` skips an ADD equal to the client's value at that index;
        // undrained mid-tick joins rely on it. Enable with the decoder fix.
        describe("inserting the value the client holds at that index", () => {
            xit("unshift() of the value already first", () => {
                const decoded = sync((s) => s.numbers.push(1, 2), (s) => {
                    s.numbers.unshift(1);
                });
                assert.deepStrictEqual(Array.from(decoded.numbers), [1, 1, 2]);
            });

            xit("splice() insert of the value already at that index", () => {
                const decoded = sync((s) => s.numbers.push(1, 2, 3), (s) => {
                    s.numbers.splice(1, 0, 2);
                });
                assert.deepStrictEqual(Array.from(decoded.numbers), [1, 2, 2, 3]);
            });

            xit("unshift() of the instance already first", () => {
                const one = item(1);
                const decoded = sync((s) => s.items.push(one, item(2)), (s) => {
                    s.items.unshift(one);
                });
                assert.deepStrictEqual(ids(decoded.items), [1, 1, 2]);
            });

            // unshift() inserts after staged deletes: the ADD lands on the next survivor
            xit("shift() then unshift() of the next survivor", () => {
                const decoded = sync((s) => s.numbers.push(1, 2), (s) => {
                    s.numbers.shift();
                    s.numbers.unshift(2);
                });
                assert.deepStrictEqual(Array.from(decoded.numbers), [2, 2]);
            });

            xit("shift() then unshift() of the next surviving instance", () => {
                const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                    s.items.shift();
                    s.items.unshift(s.items[0]);
                });
                assert.deepStrictEqual(ids(decoded.items), [2, 2]);
            });

            xit("unshift(shift()) ahead of an equal value", () => {
                const decoded = sync((s) => s.numbers.push(1, 1, 2), (s) => {
                    s.numbers.unshift(s.numbers.shift());
                });
                assert.deepStrictEqual(Array.from(decoded.numbers), [1, 1, 2]);
            });

            xit("index write, then unshift() of the overwritten value", () => {
                const decoded = sync((s) => s.numbers.push(1, 2), (s) => {
                    s.numbers[0] = 3;
                    s.numbers.unshift(1);
                });
                assert.deepStrictEqual(Array.from(decoded.numbers), [1, 3, 2]);
            });

            xit("index write, then unshift() of the overwritten instance", () => {
                const decoded = sync((s) => s.items.push(item(1), item(2)), (s) => {
                    const first = s.items[0];
                    s.items[0] = item(3);
                    s.items.unshift(first);
                });
                assert.deepStrictEqual(ids(decoded.items), [1, 3, 2]);
            });

            xit("moving an instance back past its old slot leaves no extra copy", () => {
                const decoded = sync((s) => s.items.push(item(1), item(2), item(3)), (s) => {
                    s.items.unshift(s.items.pop());
                    s.items.pop();
                    s.items.unshift(s.items.pop());
                });
                assert.deepStrictEqual(ids(decoded.items), [1, 3]);
            });
        });
    });

    it("clear() then re-adding a shared instance keeps its fields", () => {
        class Item extends Schema {
            @type("number") v: number;
        }
        class State extends Schema {
            @type({ map: Item }) a = new MapSchema<Item>();
            @type([Item]) arr = new ArraySchema<Item>();
        }

        const state = new State();
        const encoder = getEncoder(state);
        const decodedState = createInstanceFromReflection(state);
        decodedState.decode(encoder.encodeAll());
        encoder.discardChanges();

        const x = new Item().assign({ v: 1 });
        state.arr.push(x);
        state.arr.clear();
        decodedState.decode(encoder.encode());
        encoder.discardChanges();

        // a stale link to `arr` made the re-add dedup against it, so `x`'s
        // fields reached the decoder before `x` did
        state.a.set("k", x);
        state.arr.push(x);
        state.a.set("k", new Item().assign({ v: 2 }));
        decodedState.decode(encoder.encode());

        assert.deepStrictEqual(decodedState.toJSON(), state.toJSON());
        assertRefIdCounts(state, decodedState);
    });

});
