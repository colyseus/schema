import * as assert from "assert";
import { Schema, type, deprecated, schema, t, MapSchema, Encoder, Decoder, Reflection, $changes, $values } from "../src";
import { EncodeSchemaError } from "../src/encoding/assert";
import { InputEncoder } from "../src/input";
import { $slots } from "../src/types/symbols";
import { Callbacks } from "../src/decoder/strategy/Callbacks";
import { getDecoderStateCallbacks } from "../src/decoder/strategy/getDecoderStateCallbacks";
import { chunksOf, tick } from "./Schema";

/**
 * Number fields are stored in `instance[$values]` and read `0` until
 * set; whether one holds a value is a bit on the instance's tree, which is
 * what `toJSON()`, `clone()`, a full sync and the decoder's change records go
 * by. `.optional()` opts a field out (it reads `undefined` while unset).
 */

class Vec extends Schema {
    @type("number") x: number;
    @type("number") y: number;
    @type("string") label: string;
}
class State extends Schema {
    @type("number") tick: number;
    @type(Vec) vec = new Vec();
    @type({ map: Vec }) vecs = new MapSchema<Vec>();
}

// one fraction-capable number next to other fields: every field in one array (see "storage")
const Tag = schema({ name: t.string(), weight: t.number(), level: t.uint8() }, "Tag");

/** How many chunks of `bytes` are same-shape runs, out of how many. */
function countRuns(bytes: Uint8Array): { runs: number, chunks: number } {
    const chunks = chunksOf(bytes);
    return { runs: chunks.filter((chunk) => chunk.run).length, chunks: chunks.length };
}

function connect<T extends Schema>(state: T, decoded: T) {
    const encoder = new Encoder(state);
    const decoder = new Decoder(decoded);
    return { encoder, decoder, sync: () => tick(encoder, decoder) };
}

describe("Number fields", () => {

    describe("unset fields", () => {
        it("read 0, and stay out of toJSON(), clone() and the wire", () => {
            const state = new State();
            assert.strictEqual(state.tick, 0);
            assert.strictEqual(state.vec.x, 0);
            assert.strictEqual(state.vec.label, undefined, "only numbers read 0");
            assert.deepStrictEqual(state.toJSON(), { vec: {}, vecs: {} });
            assert.deepStrictEqual(state.clone().toJSON(), { vec: {}, vecs: {} });

            const decoded = new State();
            const changes: string[] = [];
            const { decoder, sync } = connect(state, decoded);
            decoder.triggerChanges = (all) => all.forEach((c) => changes.push(`${String(c.field)}=${c.value}`));
            sync();
            assert.deepStrictEqual(decoded.toJSON(), { vec: {}, vecs: {} });
            assert.ok(!changes.some((c) => c.startsWith("tick") || c.startsWith("x")), "no change reported for a number nobody set");
        });

        it("the first 0 assigned is a change: sent, reported, and part of toJSON()", () => {
            const state = new State();
            const decoded = new State();
            const { decoder, sync } = connect(state, decoded);
            sync();

            const changes: Array<[any, any, any]> = [];
            decoder.triggerChanges = (all) => all.forEach((c) => changes.push([c.field, c.value, c.previousValue]));

            state.tick = 0;
            state.vec.x = 0;
            const bytes = sync();
            assert.ok(bytes.length > 0);
            assert.deepStrictEqual(state.toJSON(), { tick: 0, vec: { x: 0 }, vecs: {} });
            assert.deepStrictEqual(decoded.toJSON(), { tick: 0, vec: { x: 0 }, vecs: {} });
            assert.deepStrictEqual(changes, [["tick", 0, undefined], ["x", 0, undefined]]);

            // ... and only the first one
            state.tick = 0;
            state.vec.x = 0;
            assert.strictEqual(sync().length, 0);
        });

        it("a full sync carries a 0 that was set, not one that was not", () => {
            const state = new State();
            state.vec.y = 0;
            const encoder = new Encoder(state);
            const decoded = new State();
            new Decoder(decoded).decode(encoder.encodeAll());
            assert.deepStrictEqual(decoded.toJSON(), { vec: { y: 0 }, vecs: {} });
        });
    });

    describe("clearing a field", () => {
        it("undefined / null send a DELETE and the field reads 0 again", () => {
            const state = new State();
            const decoded = new State();
            const { decoder, sync } = connect(state, decoded);
            state.tick = 7;
            state.vec.x = 1.5;
            sync();
            assert.strictEqual(decoded.tick, 7);
            assert.strictEqual(decoded.vec.x, 1.5);

            const changes: Array<[any, any, any]> = [];
            decoder.triggerChanges = (all) => all.forEach((c) => changes.push([c.field, c.value, c.previousValue]));
            state.tick = undefined;
            state.vec.x = null;
            sync();

            for (const s of [state, decoded]) {
                assert.strictEqual(s.tick, 0);
                assert.strictEqual(s.vec.x, 0);
                assert.deepStrictEqual(s.toJSON(), { vec: {}, vecs: {} });
            }
            assert.deepStrictEqual(changes, [["tick", undefined, 7], ["x", undefined, 1.5]]);

            // clearing an unset field is not a change
            state.tick = undefined;
            assert.strictEqual(sync().length, 0);
        });

        it("set, clear and set again within one tick arrives as the last value", () => {
            const state = new State();
            const decoded = new State();
            const { sync } = connect(state, decoded);
            state.tick = 1;
            sync();

            state.tick = 2;
            state.tick = undefined;
            state.tick = 3;
            sync();
            assert.strictEqual(decoded.tick, 3);

            state.tick = undefined;
            state.tick = 0;
            sync();
            assert.deepStrictEqual(decoded.toJSON(), { tick: 0, vec: {}, vecs: {} });
        });
    });

    describe("change tracking", () => {
        it("tracks sets across ticks (queued, discarded, queued again)", () => {
            const state = new State();
            const decoded = new State();
            const { encoder, sync } = connect(state, decoded);
            for (let tick = 1; tick <= 5; tick++) {
                state.tick = tick;
                state.vec.x = tick / 2;
                assert.ok(encoder.hasChanges);
                sync();
                assert.ok(!encoder.hasChanges);
                assert.strictEqual(decoded.tick, tick);
                assert.strictEqual(decoded.vec.x, tick / 2);
            }
        });

        it("tracks sets made before and after an instance is attached", () => {
            const state = new State();
            const decoded = new State();
            const { sync } = connect(state, decoded);
            sync();

            const vec = new Vec();
            vec.x = 1;
            state.vecs.set("a", vec);
            vec.y = 2;
            sync();
            assert.deepStrictEqual(decoded.vecs.get("a").toJSON(), { x: 1, y: 2 });

            // detached: the sets are kept and re-sent when it comes back
            state.vecs.delete("a");
            sync();
            vec.x = 10;
            state.vecs.set("b", vec);
            vec.y = 20;
            sync();
            assert.deepStrictEqual(decoded.vecs.get("b").toJSON(), { x: 10, y: 20 });
            vec.x = 11;
            sync();
            assert.strictEqual(decoded.vecs.get("b").x, 11);
        });

        it("a paused set is stored but not sent until a full sync", () => {
            const state = new State();
            const decoded = new State();
            const { encoder, sync } = connect(state, decoded);
            sync();

            state.pauseTracking();
            state.tick = 9;
            state.resumeTracking();
            assert.strictEqual(state.tick, 9);
            assert.strictEqual(sync().length, 0);
            assert.strictEqual(decoded.tick, 0);

            const late = new State();
            new Decoder(late).decode(encoder.encodeAll());
            assert.strictEqual(late.tick, 9);
        });

        it("rejects a non-number, naming the field", () => {
            const state = new State();
            assert.throws(() => { (state as any).tick = "1"; }, (e: Error) =>
                e instanceof EncodeSchemaError && /a 'number' was expected, but '"1"' \(String\) was provided in State#tick/.test(e.message));
            assert.strictEqual(state.tick, 0);
            assert.deepStrictEqual(state.toJSON(), { vec: {}, vecs: {} });
        });

        it("NaN and -0 behave as before", () => {
            const state = new State();
            const decoded = new State();
            const { sync } = connect(state, decoded);
            state.vec.x = NaN;
            sync();
            assert.ok(Number.isNaN(state.vec.x));
            assert.deepStrictEqual(decoded.vec.toJSON(), { x: 0 }, "a `number` NaN rides as 0");
            state.vec.x = 0;
            sync();
            state.vec.x = -0; // equal to the stored 0: not a change
            assert.strictEqual(sync().length, 0);
        });
    });

    describe("storage", () => {
        it("numbers live in $values by field index, everything else in $slots", () => {
            const vec = new Vec();
            vec.x = 1.25;
            vec.y = -3;
            vec.label = "v";
            assert.deepStrictEqual((vec as any)[$values], [1.25, -3]);
            assert.deepStrictEqual((vec as any)[$slots], [undefined, undefined, "v"]);
            assert.strictEqual(vec[$changes].values, (vec as any)[$values]);
            assert.strictEqual((vec[$changes] as any).slots, (vec as any)[$slots]);
        });

        it("a decoded instance uses the same layout", () => {
            const state = new State();
            const decoded = new State();
            const { sync } = connect(state, decoded);
            state.vec.assign({ x: 0.5, y: 2, label: "d" });
            sync();
            assert.deepStrictEqual((decoded.vec as any)[$values], [0.5, 2]);
            assert.deepStrictEqual((decoded.vec as any)[$slots], [undefined, undefined, "d"]);
        });

        // One array is enough unless two or more fields can hold a fraction
        // next to other fields: only those gain from an array of their own.
        const own = (instance: any) => ({ values: Object.hasOwn(instance, $values), slots: Object.hasOwn(instance, $slots) });

        it("a class with fewer than two fraction-capable numbers keeps every field in one array", () => {
            const tag: any = new Tag();
            assert.strictEqual(tag[$values], tag[$slots]);
            assert.deepStrictEqual(tag[$values], [undefined, 0, 0]);
            tag.assign({ name: "t", weight: 1.5, level: 3 });
            assert.deepStrictEqual(tag[$values], ["t", 1.5, 3]);
            assert.strictEqual(tag[$changes].values, tag[$values]);
            assert.strictEqual(tag[$changes].slots, tag[$values]);

            // whole numbers only: any count of them shares the array too
            const Cell = schema({ kind: t.string(), col: t.int16(), row: t.int16(), layer: t.uint8(), seed: t.int32() }, "MergedCell");
            const cell: any = new Cell();
            assert.strictEqual(cell[$values], cell[$slots]);
        });

        it("a class of numbers only, or of none, has the one array it needs", () => {
            const Point = schema({ x: t.number(), y: t.number() }, "NumbersOnly");
            const Name = schema({ first: t.string(), last: t.string() }, "NoNumbers");
            assert.deepStrictEqual(own(new Point()), { values: true, slots: false });
            assert.deepStrictEqual(own(new Name()), { values: false, slots: true });

            const point: any = new Point({ x: 1.5, y: 2 } as any);
            const name: any = new Name({ first: "a", last: "b" } as any);
            assert.deepStrictEqual(point[$values], [1.5, 2]);
            assert.deepStrictEqual(name[$slots], ["a", "b"]);
            assert.deepStrictEqual(point.clone().toJSON(), { x: 1.5, y: 2 });
            assert.deepStrictEqual(name.clone().toJSON(), { first: "a", last: "b" });
        });

        it("two fraction-capable numbers next to other fields get an array of their own", () => {
            const Body = schema({ id: t.string(), x: t.float32(), y: t.float64() }, "SplitBody");
            const body: any = new Body({ id: "b", x: 0.5, y: 0.25 } as any);
            assert.notStrictEqual(body[$values], body[$slots]);
            assert.deepStrictEqual(body[$values], [0, 0.5, 0.25]);
            assert.deepStrictEqual(body[$slots], ["b"]);
        });
    });

    describe("a class with one array for every field", () => {
        const Tags = schema({ main: Tag, all: t.map(Tag) }, "Tags");

        it("tracks, clears and syncs its numbers like any other", () => {
            const state: any = new Tags();
            const decoded: any = new Tags();
            const { sync, encoder } = connect(state, decoded);
            state.main = new Tag();
            sync();
            assert.strictEqual(decoded.main.weight, 0);
            assert.strictEqual(decoded.main.name, undefined);
            assert.deepStrictEqual(decoded.main.toJSON(), {});

            state.main.weight = 0; // the first 0 is a change
            state.main.name = "m";
            sync();
            assert.deepStrictEqual(decoded.main.toJSON(), { name: "m", weight: 0 });

            state.main.weight = 2.5;
            state.main.level = 7;
            sync();
            assert.deepStrictEqual(decoded.main.toJSON(), { name: "m", weight: 2.5, level: 7 });

            state.main.weight = undefined;
            sync();
            assert.strictEqual(decoded.main.weight, 0);
            assert.deepStrictEqual(decoded.main.toJSON(), { name: "m", level: 7 });
            assert.deepStrictEqual(state.main.clone().toJSON(), { name: "m", level: 7 });

            const late: any = new Tags();
            late.decode(encoder.encodeAll());
            assert.deepStrictEqual(late.toJSON(), state.toJSON());
        });

        it("rides same-shape runs", () => {
            const state: any = new Tags();
            const decoded: any = new Tags();
            const { sync } = connect(state, decoded);
            for (let i = 0; i < 5; i++) state.all.set(`t${i}`, new Tag({ name: `t${i}`, weight: i, level: i } as any));
            sync();

            state.all.forEach((tag: any) => { tag.weight += 0.5; tag.name += "!"; });
            const bytes = sync();
            assert.deepStrictEqual(countRuns(bytes), { runs: 1, chunks: 1 });
            assert.deepStrictEqual(decoded.toJSON(), state.toJSON());
            assert.strictEqual(decoded.all.get("t3").weight, 3.5);
            assert.strictEqual(decoded.all.get("t3").name, "t3!");
        });

        it("a subclass's accessor over a number is read through it, and stays unset until set", () => {
            const inherited = Object.getOwnPropertyDescriptor(Tag.prototype, "weight")!;
            const writes: number[] = [];
            class Weighed extends (Tag as any) {
                get weight() { return inherited.get!.call(this); }
                set weight(v: number) { writes.push(v); inherited.set!.call(this, v); }
            }
            const state: any = new Weighed();
            state.name = "w";
            const fresh: any = new Tag();
            fresh.decode(state.encodeAll());
            assert.deepStrictEqual(fresh.toJSON(), { name: "w" }, "an unset number is not sent");
            assert.deepStrictEqual(state.toJSON(), { name: "w" }, "nor reported");
            assert.deepStrictEqual(state.clone().toJSON(), { name: "w" });

            state.weight = 0;
            state.level = 2;
            const decoded: any = new Tag();
            decoded.decode(state.encodeAll());
            assert.deepStrictEqual(decoded.toJSON(), { name: "w", weight: 0, level: 2 });
            assert.deepStrictEqual(writes, [0]);
        });

        it("a decoded class's accessor over a number still reports the first 0 it receives", () => {
            const inherited = Object.getOwnPropertyDescriptor(Tag.prototype, "weight")!;
            class Weighed extends (Tag as any) {
                get weight() { return inherited.get!.call(this); }
                set weight(v: number) { inherited.set!.call(this, v); }
            }
            const state: any = new Tag();
            const decoded: any = new Weighed();
            const { decoder, sync } = connect(state, decoded);
            const changes: any[] = [];
            decoder.triggerChanges = (all) => all.forEach((c) => changes.push([c.field, c.value, c.previousValue]));

            state.weight = 0;
            sync();
            assert.deepStrictEqual(changes, [["weight", 0, undefined]]);

            state.weight = 1.5;
            sync();
            assert.deepStrictEqual(changes[1], ["weight", 1.5, 0]);
        });
    });

    describe("every kind of number writer", () => {
        const Probe = schema({
            dynamic: t.number(), f32: t.float32(), f64: t.float64(),
            i8: t.int8(), u8: t.uint8(), i16: t.int16(), u16: t.uint16(), i32: t.int32(), u32: t.uint32(),
            i64: t.int64(), u64: t.uint64(),
            q8: t.quantized({ min: -1, max: 1, bits: 8 }),
            q16: t.quantized({ min: 0, max: 100, bits: 16 }),
            q32: t.quantized({ min: -1000, max: 1000, bits: 32 }),
            label: t.string(),
        }, "NumberProbe");
        const Probes = schema({ one: Probe, all: t.map(Probe) }, "NumberProbes");
        const sample = (k: number) => ({
            dynamic: k + 0.5, f32: k + 0.25, f64: k + 1e-9,
            i8: -k - 1, u8: 200 + k, i16: -30000 + k, u16: 60000 + k, i32: -2000000000 + k, u32: 4000000000 + k,
            i64: -(2 ** 40) - k, u64: 2 ** 40 + k,
            q8: 0, q16: 50, q32: 500,
            label: `p${k}`,
        });
        const assertSame = (decoded: any, state: any) => {
            for (const name of ["dynamic", "f32", "f64", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64"]) {
                assert.strictEqual(decoded[name], state[name], name);
            }
            // quantized fields arrive within a step of what was set
            assert.ok(Math.abs(decoded.q8 - state.q8) <= 2 / 255, "q8");
            assert.ok(Math.abs(decoded.q16 - state.q16) <= 100 / 65535, "q16");
            assert.ok(Math.abs(decoded.q32 - state.q32) <= 1e-3, "q32");
            assert.strictEqual(decoded.label, state.label);
        };

        it("agrees between a field's own op, a body, a run and a full sync", () => {
            const state: any = new Probes();
            const decoded: any = new Probes();
            const { sync, encoder } = connect(state, decoded);

            // a body: a fresh instance in a patch
            state.one = new Probe(sample(1) as any);
            for (let k = 0; k < 4; k++) state.all.set(`p${k}`, new Probe(sample(k) as any));
            sync();
            assertSame(decoded.one, state.one);
            state.all.forEach((probe: any, key: string) => assertSame(decoded.all.get(key), probe));

            // a field's own op: one instance, every field
            state.one.assign(sample(7));
            sync();
            assertSame(decoded.one, state.one);

            // a run: the same fields on every instance of the map
            state.all.forEach((probe: any, key: string) => probe.assign(sample(10 + Number(key.slice(1)))));
            const bytes = sync();
            assert.deepStrictEqual(countRuns(bytes), { runs: 1, chunks: 1 });
            state.all.forEach((probe: any, key: string) => assertSame(decoded.all.get(key), probe));

            // a full sync
            const late: any = new Probes();
            late.decode(encoder.encodeAll());
            assertSame(late.one, state.one);
            state.all.forEach((probe: any, key: string) => assertSame(late.all.get(key), probe));
        });
    });

    describe("@deprecated(false) on a number", () => {
        class Legacy extends Schema {
            @type("string") name: string;
            @deprecated(false) @type("number") old: number;
            @type("number") current: number;
        }

        it("still reads 0 while unset, holds what it is given, and is not synced", () => {
            const state = new Legacy();
            assert.strictEqual(state.old, 0);
            state.assign({ name: "l", old: 4.5, current: 1 });
            assert.strictEqual(state.old, 4.5);

            const decoded = new Legacy();
            decoded.decode(state.encodeAll());
            assert.strictEqual(decoded.name, "l");
            assert.strictEqual(decoded.current, 1);
            assert.strictEqual(decoded.old, 0, "a deprecated field is left out of a full sync");
        });
    });

    describe(".optional()", () => {
        const Opt = schema({
            required: t.number(),
            maybe: t.number().optional(),
            angle: t.quantized({ min: 0, max: 1, bits: 8 }).optional(),
        }, "Opt");

        it("keeps undefined while unset, and round-trips like any field", () => {
            const state = new Opt();
            assert.strictEqual(state.required, 0);
            assert.strictEqual(state.maybe, undefined);
            assert.strictEqual(state.angle, undefined);

            const decoded = new Opt();
            const { sync } = connect(state, decoded);
            sync();
            assert.strictEqual(decoded.maybe, undefined);

            state.maybe = 0;
            state.angle = 1;
            sync();
            assert.strictEqual(decoded.maybe, 0);
            assert.strictEqual(decoded.angle, 1);

            state.maybe = undefined;
            sync();
            assert.strictEqual(decoded.maybe, undefined);
            assert.deepStrictEqual(decoded.toJSON(), { angle: 1 });
        });
    });

    describe("every number type, on both mask halves", () => {
        // 40 fields: indexes 32+ take the high dirty / presence masks
        const TYPES = ["number", "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float32", "float64"] as const;
        const fields: any = {};
        for (let i = 0; i < 40; i++) fields[`f${i}`] = (t as any)[TYPES[i % TYPES.length]]();
        fields.name = t.string();
        const Wide = schema(fields, "WideNumbers");

        it("round-trips sets, zeros and clears", () => {
            const state: any = new Wide();
            const decoded: any = new Wide();
            const { sync } = connect(state, decoded);
            for (let i = 0; i < 40; i++) state[`f${i}`] = (i % 7 === 0) ? 0 : i + 1;
            state.name = "wide";
            sync();
            assert.deepStrictEqual(decoded.toJSON(), state.toJSON());
            assert.strictEqual(Object.keys(decoded.toJSON()).length, 41);

            state.f3 = undefined;
            state.f35 = undefined;
            state.f39 = 5;
            sync();
            assert.deepStrictEqual(decoded.toJSON(), state.toJSON());
            assert.strictEqual(decoded.f35, 0);
            assert.ok(!("f35" in decoded.toJSON()) && !("f3" in decoded.toJSON()));

            state.f35 = 0;
            sync();
            assert.strictEqual(decoded.toJSON().f35, 0);
        });
    });

    describe("same-shape runs", () => {
        // 12 fields: runs used to stop at 8 (the packed op bytes)
        const fields: any = {};
        for (let i = 0; i < 12; i++) fields[`n${i}`] = t.number();
        const Body = schema(fields, "Body12");
        const World = schema({ bodies: t.map(Body) }, "World12");

        it("arrive the same with and without a listener, a first 0 included", () => {
            const state = new State();
            for (let i = 0; i < 6; i++) state.vecs.set(`v${i}`, new Vec().assign({ label: `v${i}` }));
            const encoder = new Encoder(state);
            const quiet = new Decoder(new State());
            const heard = new Decoder(new State());
            const changes: any[] = [];
            heard.triggerChanges = (all) => all.forEach((c) => changes.push([c.field, c.value, c.previousValue]));
            tick(encoder, quiet, heard);
            changes.length = 0;

            state.vecs.forEach((vec) => { vec.x = 0; vec.y = 1.5; });
            assert.deepStrictEqual(countRuns(tick(encoder, quiet, heard)), { runs: 1, chunks: 1 });
            assert.deepStrictEqual(quiet.state.toJSON(), state.toJSON());
            assert.deepStrictEqual(heard.state.toJSON(), state.toJSON());
            assert.strictEqual(changes.length, 12);
            assert.deepStrictEqual(changes[0], ["x", 0, undefined]);

            // (one field of the two: the other keeps its value and its presence)
            state.vecs.forEach((vec) => { vec.x += 0.25; });
            tick(encoder, quiet, heard);
            assert.deepStrictEqual(quiet.state.toJSON(), state.toJSON());
            assert.strictEqual(changes.length, 18);
            assert.deepStrictEqual(changes[12], ["x", 0.25, 0]);
        });

        it("cover a class with more than 8 fields", () => {
            const state: any = new World();
            const decoded: any = new World();
            const { sync } = connect(state, decoded);
            for (let k = 0; k < 6; k++) {
                const body: any = new Body();
                for (let i = 0; i < 12; i++) body[`n${i}`] = k;
                state.bodies.set(`b${k}`, body);
            }
            sync();

            state.bodies.forEach((body: any, key: string) => { body.n0 += 0.5; body.n11 += 1.5; });
            const bytes = sync();
            assert.deepStrictEqual(countRuns(bytes), { runs: 1, chunks: 1 });
            assert.deepStrictEqual(decoded.toJSON(), state.toJSON());

            // a member with a pending DELETE leaves the run and keeps its own chunk
            let k = 0;
            state.bodies.forEach((body: any) => { body.n0 += 1; if (k++ === 2) body.n5 = undefined; });
            sync();
            assert.deepStrictEqual(decoded.toJSON(), state.toJSON());
        });
    });

    describe("other readers", () => {
        it("a Reflection-built client reads 0 for an unset number and reports only set ones", () => {
            const state = new State();
            state.vec.x = 0;
            const encoder = new Encoder(state);
            const decoder = Reflection.decode<any>(Reflection.encode(encoder));
            decoder.decode(encoder.encodeAll());
            assert.strictEqual(decoder.state.tick, 0);
            assert.strictEqual(decoder.state.vec.y, 0);
            assert.deepStrictEqual(decoder.state.toJSON(), { vec: { x: 0 }, vecs: {} });
        });

        it("a decoded state handed to an Encoder keeps which numbers are set", () => {
            const state = new State();
            state.vec.x = 0;
            state.vec.label = "relay";
            const decoded = new State();
            new Decoder(decoded).decode(new Encoder(state).encodeAll());

            const relayed = new State();
            new Decoder(relayed).decode(new Encoder(decoded).encodeAll());
            assert.deepStrictEqual(relayed.toJSON(), { vec: { x: 0, label: "relay" }, vecs: {} });
        });

        it("InputEncoder.copyInto() copies values and which of them are set", () => {
            const Input = schema({ dx: t.number(), dy: t.number(), fire: t.boolean() }, "NumberInput");
            const input: any = new Input();
            input.dx = 0;
            input.fire = true;
            const copy: any = new Input();
            copy.dy = 4;
            new InputEncoder(input).copyInto(copy);
            assert.deepStrictEqual(copy.toJSON(), { dx: 0, fire: true });
            assert.strictEqual(copy.dy, 0);
        });
    });

    describe("copying a state with unset numbers", () => {
        it("assign() from another instance leaves its unset numbers unset", () => {
            const source = new Vec().assign({ x: 0, label: "a" });
            const copy = new Vec().assign(source);
            assert.deepStrictEqual(copy.toJSON(), { x: 0, label: "a" });
            assert.strictEqual(copy.y, 0);
        });

        it("bindTo() copies the numbers that hold a value", () => {
            const state = new State();
            state.vec.assign({ x: 0, label: "a" });
            const decoded = new State();
            const { decoder, sync } = connect(state, decoded);
            sync();

            const bound: any = {};
            Callbacks.get(decoder).bindTo(decoded.vec, bound);
            assert.deepStrictEqual(bound, { x: 0, label: "a" });

            state.vec.y = 2.5;
            sync();
            assert.deepStrictEqual(bound, { x: 0, y: 2.5, label: "a" });
        });

        it("the legacy bindTo() reports an unset number as undefined", () => {
            const state = new State();
            state.vec.assign({ x: 0, label: "a" });
            const decoded = new State();
            const { decoder, sync } = connect(state, decoded);
            const $ = getDecoderStateCallbacks(decoder);
            sync();

            const bound: any = {};
            $(decoded.vec).bindTo(bound);
            state.vec.label = "b";
            sync();
            assert.deepStrictEqual(bound, { x: 0, y: undefined, label: "b" });
        });
    });
});
