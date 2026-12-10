import * as assert from "assert";
import { Schema, MapSchema, StateView, schema, t, SchemaType } from "../src";
import {
    createClientWithView,
    encodeMultiple,
    getEncoder,
} from "./Schema";

describe("Streamable MapSchema (t.map(X).stream())", () => {

    it("maxPerTick caps ADDs per tick for a subscribed view", () => {
        const Entity = schema({ id: t.number() }, "Entity");
        const State = schema({ entities: t.map(Entity).stream() }, "State");

        const state: SchemaType<typeof State> = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.subscribe(state.entities);

        for (let i = 0; i < 5; i++) {
            const e: SchemaType<typeof Entity> = new Entity();
            e.id = i;
            state.entities.set(`e${i}`, e);
        }

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 2);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 4);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 5);
    });

    it("an element sent under two keys keeps updating after one key is deleted", () => {
        const Entity = schema({ x: t.number() }, "Entity");
        const State = schema({ entities: t.map(Entity).stream() }, "State");

        const state: SchemaType<typeof State> = new State();
        const encoder = getEncoder(state);
        const client = createClientWithView(state);
        client.view.subscribe(state.entities);

        const e: SchemaType<typeof Entity> = new Entity();
        e.x = 1;
        state.entities.set("a", e);
        state.entities.set("b", e);
        encodeMultiple(encoder, state, [client]);
        assert.deepStrictEqual(Array.from(client.state.entities.keys()).sort(), ["a", "b"]);
        assert.strictEqual(client.state.entities.get("a"), client.state.entities.get("b"));

        state.entities.delete("b"); // the key sent last
        encodeMultiple(encoder, state, [client]);

        e.x = 2;
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.get("a")!.x, 2);
    });

    it("priority sort per StateView", () => {
        const Entity = schema({ id: t.number() }, "Entity");
        // Builder form: `.stream().priority((view, el) => ...)`. Prioritizes
        // higher-id entities first.
        const State = schema({
            entities: t.map(Entity).stream()
                .priority((_view: any, el: SchemaType<typeof Entity>) => el.id),
        }, "State");

        const state: SchemaType<typeof State> = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const ids = [1, 50, 10, 99];
        for (const id of ids) {
            const e: SchemaType<typeof Entity> = new Entity();
            e.id = id;
            state.entities.set(`e${id}`, e);
            client.view.add(e);
        }

        encodeMultiple(encoder, state, [client]);

        const decodedIds: number[] = [];
        client.state.entities.forEach((v) => decodedIds.push(v.id));
        decodedIds.sort((a, b) => a - b);
        assert.deepStrictEqual(decodedIds, [50, 99]);
    });

    it("delete() before sent drops silently; after sent emits DELETE", () => {
        const Entity = schema({ id: t.number() }, "Entity");
        const State = schema({ entities: t.map(Entity).stream() }, "State");

        const state: SchemaType<typeof State> = new State();
        state.entities.maxPerTick = 1;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.subscribe(state.entities);

        const e1: SchemaType<typeof Entity> = new Entity();
        e1.id = 1;
        state.entities.set("e1", e1);

        const e2: SchemaType<typeof Entity> = new Entity();
        e2.id = 2;
        state.entities.set("e2", e2);

        // e2 was pending but never emitted — silent drop.
        state.entities.delete("e2");

        encodeMultiple(encoder, state, [client]);
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 1);
        assert.strictEqual(client.state.entities.get("e1")?.id, 1);

        // Now remove e1 after it was emitted → DELETE on the wire next tick.
        state.entities.delete("e1");
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 0);
    });

    it("late-joining view explicitly subscribes to existing entries", () => {
        const Entity = schema({ id: t.number() }, "Entity");
        const State = schema({ entities: t.map(Entity).stream() }, "State");

        const state: SchemaType<typeof State> = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        // Populated, and through a tick, before the client exists.
        for (let i = 0; i < 4; i++) {
            const e: SchemaType<typeof Entity> = new Entity();
            e.id = i;
            state.entities.set(`e${i}`, e);
        }
        encoder.discardChanges();

        const client = createClientWithView(state);
        client.view.add(state);
        // Game-loop responsibility: bulk-subscribe.
        state.entities.forEach((e) => client.view.add(e));

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 2);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.size, 4);
    });

    describe("map operations reach a subscribed view", () => {
        const Entity = schema({ id: t.number() }, "StreamMapOpEntity");
        const State = schema({ entities: t.map(Entity).stream() }, "StreamMapOpState");
        const mk = (id: number): SchemaType<typeof Entity> => new Entity().assign({ id });
        const ids = (client: any) => Array.from(client.state.entities.entries() as Iterable<[string, any]>)
            .map(([key, e]) => `${key}:${e.id}`).sort();

        it("set() on an existing key replaces the value", () => {
            const state: SchemaType<typeof State> = new State();
            const encoder = getEncoder(state);
            const client = createClientWithView(state);
            client.view.subscribe(state.entities);

            state.entities.set("k", mk(1));
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), ["k:1"]);

            const next = mk(2);
            state.entities.set("k", next);
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), ["k:2"]);

            next.id = 3;
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), ["k:3"]);
        });

        it("clear() empties it, and entries set afterwards arrive", () => {
            const state: SchemaType<typeof State> = new State();
            const encoder = getEncoder(state);
            const client = createClientWithView(state);
            client.view.subscribe(state.entities);

            state.entities.set("a", mk(1));
            state.entities.set("b", mk(2));
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), ["a:1", "b:2"]);

            state.entities.clear();
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), []);

            state.entities.set("c", mk(3));
            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(ids(client), ["c:3"]);
        });

        it("delete() of an entry one view holds and another is still owed", () => {
            const state: SchemaType<typeof State> = new State();
            state.entities.maxPerTick = 1;
            const encoder = getEncoder(state);
            state.entities.set("a", mk(0));
            state.entities.set("b", mk(1));

            const holds = createClientWithView(state);
            holds.view.subscribe(state.entities, (e) => e.id);    // sent "b" first
            const owed = createClientWithView(state);
            owed.view.subscribe(state.entities, (e) => -e.id);    // sent "a" first

            encodeMultiple(encoder, state, [holds, owed]);
            assert.deepStrictEqual(ids(holds), ["b:1"]);
            assert.deepStrictEqual(ids(owed), ["a:0"]);

            state.entities.delete("b");
            encodeMultiple(encoder, state, [holds, owed]);
            encodeMultiple(encoder, state, [holds, owed]);
            assert.deepStrictEqual(ids(holds), ["a:0"]);
            assert.deepStrictEqual(ids(owed), ["a:0"]);
        });
    });

});
