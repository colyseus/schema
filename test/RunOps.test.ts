import * as assert from "assert";
import { Schema, type, view, MapSchema, Callbacks } from "../src";
import { chunksOf, createInstanceFromReflection, createClientWithView, encodeMultiple, getDecoder, getEncoder, tick } from "./Schema";

/**
 * Same-shape runs (SPEC.md "Message and chunks"): dirty Schemas of one class
 * whose dirty fields are the same primitives, all ADDs, collapse into one
 * chunk whose length prefix carries the run flag.
 */

class Entity extends Schema {
    @type("number") x: number;
    @type("number") y: number;
    @type("string") name: string;
}
class Other extends Schema {
    @type("number") hp: number;
}
class Child extends Schema {
    @type("number") v: number;
}
class Vec2 extends Schema {
    @type("number") x: number;
    @type("number") y: number;
}
class Unit extends Schema {
    @type(Vec2) position = new Vec2();
    @type("number") rotation: number;
}
class State extends Schema {
    @type({ map: Entity }) entities = new MapSchema<Entity>();
    @type({ map: Other }) others = new MapSchema<Other>();
    @type(Child) child: Child;
    @type("number") tick: number;
}

function populate(state: State, n: number) {
    for (let i = 0; i < n; i++) state.entities.set(`e${i}`, new Entity().assign({ x: i, y: i * 2, name: `e${i}` }));
}

describe("same-shape runs", () => {
    it("collapses consecutive same-class same-field patches into one run", () => {
        const state = new State();
        populate(state, 5);
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        state.entities.forEach((e) => { e.x += 1; e.y += 2; });
        const patch = getEncoder(state).encode().slice();
        const chunks = chunksOf(patch);
        assert.strictEqual(chunks.length, 1, "one run for the five entities");
        assert.strictEqual(chunks[0].run, true);
        assert.strictEqual(chunks[0].refId, state.entities.get("e0")[Symbol.for("$refId") as any]);

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("is smaller than the same patch emitted as separate chunks", () => {
        const state = new State();
        populate(state, 50);
        getEncoder(state).encode(); getEncoder(state).discardChanges();

        state.entities.forEach((e) => { e.x += 0.5; e.y += 0.25; });
        const run = getEncoder(state).encode().byteLength;
        getEncoder(state).discardChanges();
        // 50 × (header 1 + len 1 + 2 × (op 1 + f32 5)) = 700 B as chunks; the run drops len + op bytes
        assert.ok(run < 700 * 0.85, `run ${run} B should be well below 700 B`);
    });

    it("leaves out a different class, a different field set, a DELETE or a ref field", () => {
        const state = new State();
        populate(state, 6);
        state.others.set("o", new Other().assign({ hp: 1 }));
        state.child = new Child().assign({ v: 1 });
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        const e = [0, 1, 2, 3, 4, 5].map((i) => state.entities.get(`e${i}`));
        e[0].x = 10; e[1].x = 11;          // run
        state.others.get("o").hp = 2;      // other class: own chunk
        e[2].x = 12; e[2].y = 20;          // different field set: own chunk
        e[3].x = 13; e[3].name = undefined; // DELETE inside: own chunk
        e[4].x = 14; e[5].x = 15;          // same run, across the three above
        state.child = new Child().assign({ v: 2 }); // ref field on the root: plain chunk
        state.tick = 1;

        const patch = getEncoder(state).encode().slice();
        const chunks = chunksOf(patch);
        const runs = chunks.filter((c) => c.run).length;
        assert.strictEqual(runs, 1, `expected one run, got ${JSON.stringify(chunks)}`);
        assert.ok(chunks.some((c) => !c.run), "plain chunks remain for the non-eligible structures");

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
        assert.strictEqual(client.entities.get("e3").name, undefined);
    });

    it("fires listen() with previous values for every run member", () => {
        const state = new State();
        populate(state, 4);
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        const $ = Callbacks.get(getDecoder(client));
        const seen: Array<[string, number, number]> = [];
        client.entities.forEach((e, key) => {
            $.listen(e, "x", (value, previousValue) => { seen.push([key, value, previousValue]); }, false);
        });

        state.entities.forEach((e) => { e.x += 100; });
        client.decode(getEncoder(state).encode());
        getEncoder(state).discardChanges();

        assert.deepStrictEqual(seen.sort(), [["e0", 100, 0], ["e1", 101, 1], ["e2", 102, 2], ["e3", 103, 3]]);
    });

    it("consumes members the client does not know", () => {
        const state = new State();
        populate(state, 3);
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        // e3 is added but that frame never reaches the client
        state.entities.set("e3", new Entity().assign({ x: 3, y: 6, name: "e3" }));
        getEncoder(state).encode(); getEncoder(state).discardChanges();

        state.entities.forEach((e) => { e.x += 1; e.y += 1; });
        const patch = getEncoder(state).encode().slice();
        assert.strictEqual(chunksOf(patch).length, 1, "one run of four");

        const error = console.error;
        const errors: string[] = [];
        console.error = (...args: any[]) => { errors.push(String(args[0])); };
        try { client.decode(patch); } finally { console.error = error; }
        getEncoder(state).discardChanges();

        assert.ok(errors.some((m) => m.includes("not found")), "the unknown member is reported");
        assert.strictEqual(client.entities.size, 3);
        assert.strictEqual(client.entities.get("e0").x, 1);
        assert.strictEqual(client.entities.get("e2").y, 5);
    });

    it("round-trips long runs and large refIds", () => {
        const state = new State();
        populate(state, 400);
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        for (let round = 0; round < 3; round++) {
            state.entities.forEach((e) => { e.x += 1.5; e.y -= 0.5; e.name = `n${round}`; });
            const patch = getEncoder(state).encode().slice();
            assert.ok(patch.byteLength > 128, "length prefix takes two bytes");
            client.decode(patch);
            getEncoder(state).discardChanges();
            assert.deepStrictEqual(client.toJSON(), state.toJSON());
        }
    });

    it("runs inside a view slice cover only that client's visible entities", () => {
        class VState extends Schema {
            @view() @type({ map: Entity }) entities = new MapSchema<Entity>();
        }
        const state = new VState();
        const encoder = getEncoder(state);
        const client1 = createClientWithView(state);
        const client2 = createClientWithView(state);
        const ents: Entity[] = [];
        for (let i = 0; i < 6; i++) {
            const e = new Entity().assign({ x: i, y: i, name: `e${i}` });
            state.entities.set(`e${i}`, e);
            ents.push(e);
        }
        [0, 1, 2].forEach((i) => client1.view.add(ents[i]));
        [2, 3, 4].forEach((i) => client2.view.add(ents[i]));
        encodeMultiple(encoder, state, [client1, client2]);

        ents.forEach((e) => { e.x += 10; e.y += 10; });

        // the view slice is one run per client
        const it = { offset: 0 };
        encoder.encode(it);
        const shared = it.offset;
        const pair1 = encoder.encodeView(client1.view, shared, it);
        const pair2 = encoder.encodeView(client2.view, shared, it);
        assert.deepStrictEqual(chunksOf(pair1[1]).map((c) => c.run), [true]);
        assert.deepStrictEqual(chunksOf(pair2[1]).map((c) => c.run), [true]);
        client1.state.decode([pair1[0], pair1[1]]);
        client2.state.decode([pair2[0], pair2[1]]);
        encoder.discardChanges();

        assert.deepStrictEqual(Array.from(client1.state.entities.keys()), ["e0", "e1", "e2"]);
        assert.deepStrictEqual(Array.from(client2.state.entities.keys()), ["e2", "e3", "e4"]);
        assert.strictEqual(client1.state.entities.get("e1").x, 11);
        assert.strictEqual(client2.state.entities.get("e4").y, 14);
        assert.strictEqual(client1.state.entities.get("e2").x, 12);
    });

    it("gives interleaved classes one run each", () => {
        class NState extends Schema {
            @type({ map: Unit }) units = new MapSchema<Unit>();
        }
        const state = new NState();
        for (let i = 0; i < 20; i++) {
            const u = new Unit();
            u.rotation = i;
            u.position.assign({ x: i, y: i });
            state.units.set(`u${i}`, u);
        }
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        // the queue alternates Unit, Vec2, Unit, Vec2, …
        state.units.forEach((u) => { u.rotation += 0.5; u.position.x += 1; u.position.y += 2; });
        const patch = getEncoder(state).encode().slice();
        assert.deepStrictEqual(chunksOf(patch).map((c) => c.run), [true, true]);

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("finds the rest of a shape however far it is in the queue", () => {
        const shapes = (between: number) => {
            const state = new State();
            populate(state, 2);
            for (let i = 0; i < between; i++) state.others.set(`o${i}`, new Other().assign({ hp: 1 }));
            const client = createInstanceFromReflection(state);
            client.decode(state.encodeAll());
            getEncoder(state).discardChanges();

            state.entities.get("e0").x = 10;
            state.others.forEach((o) => { o.hp = 2; });
            state.entities.get("e1").x = 11;
            const patch = getEncoder(state).encode().slice();
            client.decode(patch);
            getEncoder(state).discardChanges();
            assert.deepStrictEqual(client.toJSON(), state.toJSON());
            return chunksOf(patch).map((c) => c.run);
        };
        assert.deepStrictEqual(shapes(4), [true, true], "the others, then e0 + e1");
        assert.deepStrictEqual(shapes(40), [true, true], "forty others between them: still e0 + e1");
    });

    it("leaves a small tick in change order: a tree alone in its shape keeps its chunk where it is", () => {
        const state = new State();
        populate(state, 2);
        state.others.set("o", new Other().assign({ hp: 1 }));
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        const refId = (ref: any): number => ref[Symbol.for("$refId")];
        state.entities.get("e0").x = 10;
        state.others.get("o").hp = 2;
        state.entities.get("e1").assign({ x: 11, y: 12 });
        state.tick = 1;
        const patch = getEncoder(state).encode().slice();
        const chunks = chunksOf(patch);
        assert.deepStrictEqual(chunks.map((c) => c.run), [false, false, false, false]);
        assert.deepStrictEqual(chunks.map((c) => c.refId),
            [state.entities.get("e0"), state.others.get("o"), state.entities.get("e1"), state].map(refId));

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("writes a long block where it is, and the rest of its shape as a run of its own", () => {
        const state = new State();
        populate(state, 22);
        state.others.set("o", new Other().assign({ hp: 1 }));
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        for (let i = 0; i < 20; i++) state.entities.get(`e${i}`).x += 0.5;
        state.others.get("o").hp = 2;
        state.entities.get("e20").x += 0.5;
        state.entities.get("e21").x += 0.5;
        const patch = getEncoder(state).encode().slice();
        assert.deepStrictEqual(chunksOf(patch).map((c) => c.run), [true, false, true]);

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("gives each of several interleaved shapes its run", () => {
        class A extends Schema { @type("number") v: number; }
        class B extends Schema { @type("number") v: number; }
        class C extends Schema { @type("number") v: number; }
        class MState extends Schema {
            @type({ map: Entity }) entities = new MapSchema<Entity>();
            @type({ map: A }) as = new MapSchema<A>();
            @type({ map: B }) bs = new MapSchema<B>();
            @type({ map: C }) cs = new MapSchema<C>();
        }
        const state = new MState();
        for (let i = 0; i < 14; i++) state.entities.set(`e${i}`, new Entity().assign({ x: i, y: i, name: `e${i}` }));
        for (let i = 0; i < 2; i++) {
            state.as.set(`${i}`, new A().assign({ v: i }));
            state.bs.set(`${i}`, new B().assign({ v: i }));
            state.cs.set(`${i}`, new C().assign({ v: i }));
        }
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        // ten shapes, two trees each: seven field sets of Entity, then A, B, C
        const e = (i: number) => state.entities.get(`e${i}`);
        const touch: Array<(n: number) => void> = [];
        for (let mask = 1; mask <= 7; mask++) {
            touch.push((n) => {
                const ent = e((mask - 1) * 2 + n);
                if (mask & 1) ent.x += 1;
                if (mask & 2) ent.y += 1;
                if (mask & 4) ent.name += "!";
            });
        }
        touch.push((n) => { state.as.get(`${n}`).v += 1; });
        touch.push((n) => { state.bs.get(`${n}`).v += 1; });
        touch.push((n) => { state.cs.get(`${n}`).v += 1; });
        // interleaved in pairs: s0 s1 s0 s1 s2 s3 s2 s3 …
        for (let k = 0; k < touch.length; k += 2) {
            touch[k](0); touch[k + 1](0); touch[k](1); touch[k + 1](1);
        }

        const patch = getEncoder(state).encode().slice();
        const runs = chunksOf(patch).map((c) => c.run);
        assert.strictEqual(runs.filter((r) => r).length, 10, JSON.stringify(runs));
        assert.strictEqual(runs.filter((r) => !r).length, 0, JSON.stringify(runs));

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("gives every class of a mixed list its run", () => {
        // twelve classes taking turns in the queue: each shape comes back every twelfth tree
        class Kind extends Schema {
            @type("number") x: number;
        }
        const classes: Array<typeof Kind> = [];
        for (let k = 0; k < 12; k++) {
            class Sub extends Kind {
                @type("number") y: number;
            }
            classes.push(Sub);
        }
        class Mixed extends Schema {
            @type({ map: Kind }) all = new MapSchema<Kind>();
        }
        const state = new Mixed();
        const list: any[] = [];
        for (let i = 0; i < 60; i++) {
            const item = new (classes[i % 12] as any)().assign({ x: i, y: i });
            state.all.set(`i${i}`, item);
            list.push(item);
        }
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        list.forEach((item) => { item.x += 0.5; item.y -= 0.5; });
        const patch = getEncoder(state).encode().slice();
        assert.deepStrictEqual(chunksOf(patch).map((c) => c.run), new Array(12).fill(true));

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    it("keeps the field sets past a class's last bucket in chunks of their own", () => {
        // 140 field sets of one class, two trees each: a pass gives a class 16 buckets
        class Wide extends Schema {
            @type("number") f0: number; @type("number") f1: number; @type("number") f2: number; @type("number") f3: number;
            @type("number") f4: number; @type("number") f5: number; @type("number") f6: number; @type("number") f7: number;
        }
        class WState extends Schema {
            @type({ map: Wide }) all = new MapSchema<Wide>();
        }
        const SHAPES = 140;
        const state = new WState();
        for (let i = 0; i < SHAPES * 2; i++) state.all.set(`w${i}`, new Wide().assign({ f0: i }));
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        for (let n = 0; n < 2; n++) {
            for (let mask = 1; mask <= SHAPES; mask++) {
                const wide: any = state.all.get(`w${(mask - 1) * 2 + n}`);
                for (let bit = 0; bit < 8; bit++) if (mask & (1 << bit)) wide[`f${bit}`] = mask + n + 0.5;
            }
        }
        const patch = getEncoder(state).encode().slice();
        const runs = chunksOf(patch).map((c) => c.run);
        assert.strictEqual(runs.filter((r) => r).length, 16);
        assert.strictEqual(runs.filter((r) => !r).length, (SHAPES - 16) * 2);

        client.decode(patch);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());

        // the next pass starts with an empty table
        state.all.forEach((wide) => { wide.f0 += 1; });
        const next = getEncoder(state).encode().slice();
        assert.deepStrictEqual(chunksOf(next).map((c) => c.run), [true]);
        client.decode(next);
        getEncoder(state).discardChanges();
        assert.deepStrictEqual(client.toJSON(), state.toJSON());
    });

    // A subclass that declares nothing is not in the context: it has no id a
    // run could name, so its instances keep their chunks — wherever the run
    // code meets them (adjacent, in a bucket, in a view pass).
    it("leaves the instances of a subclass without an id in chunks of their own", () => {
        class Bare extends Entity {}
        class BState extends Schema {
            @type({ map: Entity }) entities = new MapSchema<Entity>();
            @view() @type({ map: Entity }) hidden = new MapSchema<Entity>();
            @type({ map: Other }) others = new MapSchema<Other>();
        }
        const state = new BState();
        const encoder = getEncoder(state);
        const client = createClientWithView(state);
        const warn = console.warn;
        console.warn = () => {};
        try {
            for (let i = 0; i < 6; i++) state.entities.set(`b${i}`, new Bare().assign({ x: i, y: i, name: `b${i}` }));
            for (let i = 0; i < 12; i++) state.others.set(`o${i}`, new Other().assign({ hp: i }));
            for (let i = 0; i < 4; i++) {
                const bare = new Bare().assign({ x: i, y: i, name: `h${i}` });
                state.hidden.set(`h${i}`, bare);
                client.view.add(bare);
            }
            encodeMultiple(encoder, state, [client]);
        } finally {
            console.warn = warn;
        }

        const bare = (i: number) => state.entities.get(`b${i}`);
        bare(0).x = 10; bare(1).x = 11; bare(2).x = 12;      // adjacent, and more of them further on: a bucket
        state.others.forEach((o) => { o.hp += 1; });
        bare(3).x = 13;                                        // joins it
        bare(4).y = 14; bare(5).y = 15;                        // adjacent, the last of the pass: where they are
        state.hidden.forEach((h) => { h.x += 1; });            // the view pass: adjacent
        const it = { offset: 0 };
        encoder.encode(it);
        const pair = encoder.encodeView(client.view, it.offset, it);
        // the twelve others are the one run; every Bare has its chunk
        assert.deepStrictEqual(chunksOf(pair[0]).map((c) => c.run).sort(), [false, false, false, false, false, false, true]);
        assert.deepStrictEqual(chunksOf(pair[1]).map((c) => c.run), [false, false, false, false]);
        client.state.decode([pair[0], pair[1]]);
        encoder.discardChanges();

        assert.deepStrictEqual(client.state.toJSON(), state.toJSON());
    });

    it("starts clean after a pass that threw half way", () => {
        class Note extends Schema {
            @type("number") x: number;
            @type("string", { manual: true }) text: string;
        }
        class TState extends Schema {
            @type({ map: Entity }) entities = new MapSchema<Entity>();
            @type({ map: Other }) others = new MapSchema<Other>();
            @type(Note) note = new Note();
        }
        /** The patch of one tick, after `failures` encodes of it that threw at the note. */
        const patchAfter = (failures: number) => {
            const state = new TState();
            for (let i = 0; i < 4; i++) state.entities.set(`e${i}`, new Entity().assign({ x: i, y: i, name: `e${i}` }));
            for (let i = 0; i < 12; i++) state.others.set(`o${i}`, new Other().assign({ hp: i }));
            let failing = false;
            Object.defineProperty(state.note, "text", {
                get() { if (failing) throw new Error("no text"); return "text"; },
            });
            const client = createInstanceFromReflection(state);
            client.decode(state.encodeAll());
            getEncoder(state).discardChanges();

            // two entities wait in their bucket, the others in theirs, when the note is reached
            state.entities.get("e0").x = 10;
            state.entities.get("e1").x = 11;
            state.note.x = 1;
            state.note.setDirty("text");
            state.others.forEach((o) => { o.hp += 1; });
            state.entities.get("e2").x = 12;

            failing = true;
            for (let k = 0; k < failures; k++) assert.throws(() => getEncoder(state).encode(), /no text/);
            failing = false;
            const patch = getEncoder(state).encode().slice();
            client.decode(patch);
            getEncoder(state).discardChanges();
            assert.deepStrictEqual(client.toJSON(), state.toJSON());
            return patch;
        };
        const clean = patchAfter(0);
        assert.deepStrictEqual(chunksOf(clean).map((c) => c.run), [false, true, true]);
        assert.deepStrictEqual(patchAfter(2), clean);
    });

    it("keeps a re-attached instance behind the op that re-introduces it", () => {
        const state = new State();
        populate(state, 3);
        state.others.set("o", new Other().assign({ hp: 1 }));
        const client = createInstanceFromReflection(state);
        client.decode(state.encodeAll());
        getEncoder(state).discardChanges();

        const e2 = state.entities.get("e2");
        state.entities.delete("e2");
        client.decode(getEncoder(state).encode());
        getEncoder(state).discardChanges();
        assert.strictEqual(client.entities.size, 2);

        // e0 and the re-staged e2 have the same dirty fields, with two chunks between them
        state.entities.get("e0").assign({ x: 50, y: 51, name: "moved" });
        state.others.get("o").hp = 2;
        state.entities.set("back", e2);
        client.decode(getEncoder(state).encode());
        getEncoder(state).discardChanges();

        assert.deepStrictEqual(client.toJSON(), state.toJSON());
        assert.strictEqual(client.entities.get("back").name, "e2");
    });

    it("keeps an instance that turned public behind the op that introduces it", () => {
        class PState extends Schema {
            @type({ map: Entity }) entities = new MapSchema<Entity>();
            @view() @type({ map: Entity }) hidden = new MapSchema<Entity>();
            @type({ map: Other }) others = new MapSchema<Other>();
        }
        const state = new PState();
        const encoder = getEncoder(state);
        const client = createClientWithView(state);
        state.entities.set("e0", new Entity().assign({ x: 0, y: 0, name: "e0" }));
        state.others.set("o", new Other().assign({ hp: 1 }));
        const h = new Entity().assign({ x: 7, y: 8, name: "h" });
        state.hidden.set("h", h);
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.hidden, undefined);

        // e0 and the re-staged h have the same dirty fields, with two chunks between them
        state.entities.get("e0").assign({ x: 50, y: 51, name: "moved" });
        state.others.get("o").hp = 2;
        state.entities.set("pub", h);
        encodeMultiple(encoder, state, [client]);

        assert.deepStrictEqual(client.state.entities.get("pub").toJSON(), { x: 7, y: 8, name: "h" });
        assert.strictEqual(client.state.entities.get("e0").name, "moved");
    });

    it("gives interleaved classes one run each inside a view slice", () => {
        class VState extends Schema {
            @view() @type({ map: Unit }) units = new MapSchema<Unit>();
        }
        const state = new VState();
        const encoder = getEncoder(state);
        const client = createClientWithView(state);
        const units: Unit[] = [];
        for (let i = 0; i < 8; i++) {
            const u = new Unit();
            u.rotation = i;
            u.position.assign({ x: i, y: i });
            state.units.set(`u${i}`, u);
            units.push(u);
        }
        [1, 3, 4, 6].forEach((i) => client.view.add(units[i]));
        encodeMultiple(encoder, state, [client]);

        units.forEach((u) => { u.rotation += 0.5; u.position.x += 1; u.position.y += 2; });
        const it = { offset: 0 };
        encoder.encode(it);
        const pair = encoder.encodeView(client.view, it.offset, it);
        assert.deepStrictEqual(chunksOf(pair[1]).map((c) => c.run), [true, true]);
        client.state.decode([pair[0], pair[1]]);
        encoder.discardChanges();

        assert.deepStrictEqual(Array.from(client.state.units.keys()), ["u1", "u3", "u4", "u6"]);
        for (const i of [1, 3, 4, 6]) {
            assert.deepStrictEqual(client.state.units.get(`u${i}`).toJSON(), units[i].toJSON());
        }
    });

    it("gives each of many interleaved shapes its run inside a view slice", () => {
        class Wide extends Schema {
            @type("number") f0: number; @type("number") f1: number; @type("number") f2: number; @type("number") f3: number;
        }
        class VState extends Schema {
            @view() @type({ map: Wide }) all = new MapSchema<Wide>();
        }
        const SHAPES = 12;
        const state = new VState();
        const encoder = getEncoder(state);
        const client = createClientWithView(state);
        const hidden = createClientWithView(state);
        const list: Wide[] = [];
        for (let i = 0; i < SHAPES * 2; i++) {
            const wide = new Wide().assign({ f0: i });
            state.all.set(`w${i}`, wide);
            list.push(wide);
            client.view.add(wide);
        }
        encodeMultiple(encoder, state, [client, hidden]);

        // twelve field sets, two trees each: a shape comes back twelve trees later
        for (let n = 0; n < 2; n++) {
            for (let mask = 1; mask <= SHAPES; mask++) {
                const wide: any = list[(mask - 1) * 2 + n];
                for (let bit = 0; bit < 4; bit++) if (mask & (1 << bit)) wide[`f${bit}`] = mask + n + 0.5;
            }
        }
        const it = { offset: 0 };
        encoder.encode(it);
        const shared = it.offset;
        const pair = encoder.encodeView(client.view, shared, it);
        const none = encoder.encodeView(hidden.view, shared, it);
        assert.deepStrictEqual(chunksOf(pair[1]).map((c) => c.run), new Array(SHAPES).fill(true));
        assert.strictEqual(none[1].byteLength, 0);
        client.state.decode([pair[0], pair[1]]);
        hidden.state.decode([none[0], none[1]]);
        encoder.discardChanges();

        for (let i = 0; i < list.length; i++) {
            assert.deepStrictEqual(client.state.all.get(`w${i}`).toJSON(), list[i].toJSON());
        }
    });

    // A `{ manual: true }` field is the application's own property: the
    // instance's arrays do not hold it, so a run (which writes straight from
    // them) must leave such a class to per-instance chunks.
    it("a class with a { manual: true } field keeps per-instance chunks, and its values arrive", () => {
        class Marker extends Schema {
            @type("number") x: number;
            @type("string", { manual: true }) note: string;
        }
        class Markers extends Schema {
            @type({ map: Marker }) all = new MapSchema<Marker>();
        }
        const state = new Markers();
        const encoder = getEncoder(state);
        const decoded = new Markers();
        const decoder = getDecoder(decoded);
        for (let i = 0; i < 4; i++) state.all.set(`m${i}`, new Marker().assign({ x: i }));
        tick(encoder, decoder);

        state.all.forEach((marker, key) => {
            marker.x += 0.5;
            marker.note = `note of ${key}`;
            marker.setDirty("note");
        });
        const bytes = tick(encoder, decoder);

        assert.deepStrictEqual(chunksOf(bytes).map((chunk) => chunk.run), [false, false, false, false]);
        state.all.forEach((marker, key) => {
            assert.strictEqual(decoded.all.get(key)!.note, `note of ${key}`);
            assert.strictEqual(decoded.all.get(key)!.x, marker.x);
        });
    });
});
