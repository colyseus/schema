// Many classes: what a room costs when its entities are of K classes instead
// of one or two — every other scenario has a handful, which hides both V8's
// megamorphic cliff (past four shapes at one site) and how same-shape runs
// form when classes interleave in the change queue.
//
// 1920 entities of K classes (every third class a subclass of `Base`, kept in
// the mixed `actors` map; the others in a map per class), each with a nested
// `Vec`. An entity changes one of M field sets per tick, fixed per entity, so
// a tick has up to K × M shapes (class + dirty fields) in its queue.
//
//   set-c24 / read-c24    — ONE user loop over all 24 classes (megamorphic at
//                           the call site): 3 sets + discard / 4 reads per entity
//   enc-<K>x<M>-mixed     — encode(), entities changed in spawn order (classes interleaved)
//   enc-24x1-grouped      — the same changes made class by class
//   enc-2x<M>-wide        — two classes, M of the 255 sets of eight number fields:
//                           what one class costs when its systems dirty fields independently
//   dec-<K>x<M>-mixed     — decode of pre-generated frames (ADD only → replay-safe)
//   view-5x6-mixed[-c16]  — every entity behind @view(), 2 / 16 views that see all of them
//   churn-c24             — 24 despawns + 24 spawns (one per class) per tick, encoded
//
// The enc / dec / view rows change each entity through a function of its own
// class (built with `new Function`, here in the bench only), so the row times
// the encoder and not the megamorphic sets — those are `set-c24`.
import { codecOf, withCodecs, field, setBufferSize, makeRng, serverTick } from "../../lib/realworld.mjs";

const N = 1920;
const FRAMES = 64;
const NUM_TYPES = ["number", "float32", "int16", "uint8", "int32"];

const WIDE = 8;

function define(lib, K, filtered, wide) {
    setBufferSize(lib);
    const { Schema, MapSchema } = lib;

    class Vec extends Schema {}
    field(lib, Vec, "x", "number");
    field(lib, Vec, "y", "number");
    field(lib, Vec, "z", "number");

    class Base extends Schema {}
    field(lib, Base, "id", "string");
    field(lib, Base, "x", "number");
    field(lib, Base, "y", "number");

    const classes = [];
    for (let k = 0; k < K; k++) {
        const parent = (k % 3 === 0) ? Base : Schema;
        const Klass = class extends parent {
            constructor() { super(); this.pos = new Vec(); }
        };
        Object.defineProperty(Klass, "name", { value: "E" + k });
        if (parent === Schema) {
            field(lib, Klass, "id", "string");
            field(lib, Klass, "x", "number");
            field(lib, Klass, "y", "number");
        }
        field(lib, Klass, "hp", NUM_TYPES[k % NUM_TYPES.length]);
        field(lib, Klass, "name", "string");
        field(lib, Klass, "alive", "boolean");
        field(lib, Klass, "pos", Vec);
        for (let j = 0; j < k % 5; j++) field(lib, Klass, "n" + k + "_" + j, NUM_TYPES[(k + j) % NUM_TYPES.length]);
        if (wide) for (let j = 0; j < WIDE; j++) field(lib, Klass, "w" + j, "number");
        classes.push(Klass);
    }

    class State extends Schema {
        constructor() {
            super();
            this.actors = new MapSchema();
            for (let k = 0; k < K; k++) if (k % 3 !== 0) this["m" + k] = new MapSchema();
        }
    }
    const tag = filtered ? true : undefined;
    field(lib, State, "actors", { map: Base }, tag);
    for (let k = 0; k < K; k++) if (k % 3 !== 0) field(lib, State, "m" + k, { map: classes[k] }, tag);

    // One mutator per class: the same source would share its inline caches
    // between classes, so each carries its class in a comment.
    // (wide: pattern p dirties the fields of the bits of p + 1)
    const wideBody = "p += 1;" + Array.from({ length: WIDE }, (_, j) => ` if (p & ${1 << j}) e.w${j} += 1;`).join("");
    const mutators = classes.map((_, k) => wide ? new Function("e", "p", `/* E${k} */ ${wideBody}`) : new Function("e", "p", `/* E${k} */
        switch (p) {
            case 0: e.x += 0.37; e.y -= 0.21; e.hp = (e.hp + 1) % 100; break;
            case 1: e.x += 0.37; e.y -= 0.21; break;
            case 2: e.x += 0.37; break;
            case 3: e.hp = (e.hp + 1) % 100; break;
            case 4: e.y -= 0.21; e.hp = (e.hp + 1) % 100; break;
            default: e.x += 0.37; e.hp = (e.hp + 1) % 100; break;
        }`));

    return { State, classes, mutators, K };
}

const mapOf = (state, k) => (k % 3 === 0) ? state.actors : state["m" + k];

function spawn(ctx, k) {
    const { state, shapes, rng } = ctx;
    const id = "e" + (ctx.serial++);
    const e = new shapes.classes[k]().assign({ id, x: rng() * 100, y: rng() * 100, hp: 50, name: "n" + k, alive: true });
    mapOf(state, k).set(id, e);
    return { e, k, id, p: 0, mutate: shapes.mutators[k] };
}

function build(lib, codec, shapes, { masks, order, clients }) {
    const state = new shapes.State();
    const encoder = new codec.Encoder(state);
    const views = [];
    for (let c = 0; c < clients; c++) {
        const view = new lib.StateView();
        view.add(state);
        views.push(view);
    }
    const ctx = { codec, shapes, state, encoder, views, rng: makeRng(7), serial: 0, rows: [] };
    // spawn order: the classes in turn
    for (let i = 0; i < N; i++) {
        const row = spawn(ctx, i % shapes.K);
        row.p = Math.floor(ctx.rng() * masks);
        for (let v = 0; v < views.length; v++) views[v].add(row.e);
        ctx.rows.push(row);
    }
    if (order === "grouped") ctx.rows.sort((a, b) => a.k - b.k || a.p - b.p);
    return ctx;
}

function mutate(rows) {
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        row.mutate(row.e, row.p);
    }
}

/** What a game loop does with a list of mixed entities: every class meets these three sites. */
function mutateShared(rows) {
    for (let i = 0; i < rows.length; i++) {
        const e = rows[i].e;
        e.x += 0.37; e.y -= 0.21; e.hp = (e.hp + 1) % 100;
    }
}

function readShared(rows) {
    let sum = 0;
    for (let i = 0; i < rows.length; i++) {
        const e = rows[i].e;
        sum += e.x + e.y + e.hp + e.pos.x;
    }
    return sum;
}

export default {
    name: "realworld/many-classes",
    unit: "ms/tick",
    reps: 7,
    iterations: 150,
    variants: withCodecs([
        { name: "set-c24", mode: "set", K: 24, masks: 1 },
        { name: "read-c24", mode: "read", K: 24, masks: 1, iterations: 600 },
        { name: "enc-2x4-mixed", mode: "enc", K: 2, masks: 4 },
        { name: "enc-5x6-mixed", mode: "enc", K: 5, masks: 6 },
        { name: "enc-24x1-mixed", mode: "enc", K: 24, masks: 1 },
        { name: "enc-24x1-grouped", mode: "enc", K: 24, masks: 1, order: "grouped" },
        { name: "enc-2x40-wide", mode: "enc", K: 2, masks: 40, wide: true },
        { name: "enc-2x250-wide", mode: "enc", K: 2, masks: 250, wide: true },
        { name: "dec-5x6-mixed", mode: "dec", K: 5, masks: 6 },
        { name: "dec-24x1-mixed", mode: "dec", K: 24, masks: 1 },
        { name: "view-5x6-mixed", mode: "view", K: 5, masks: 6, clients: 2 },
        { name: "view-5x6-mixed-c16", mode: "view", K: 5, masks: 6, clients: 16, iterations: 40 },
        { name: "churn-c24", mode: "churn", K: 24, masks: 1 },
    ]),
    setup(lib, variant) {
        const codec = codecOf(lib, variant);
        const clients = variant.clients ?? 0;
        const shapes = define(lib, variant.K, clients > 0, variant.wide === true);
        const ctx = build(lib, codec, shapes, { masks: variant.masks, order: variant.order ?? "mixed", clients });
        ctx.mode = variant.mode;
        const { encoder } = ctx;
        if (clients > 0) serverTick(codec, encoder, ctx.views);
        else encoder.discardChanges();
        if (variant.mode === "dec") {
            const decoder = new codec.Decoder(new shapes.State());
            decoder.decode(encoder.encodeAll());
            const frames = [];
            for (let f = 0; f < FRAMES; f++) {
                mutate(ctx.rows);
                frames.push(encoder.encode().slice());
                encoder.discardChanges();
            }
            ctx.decoder = decoder;
            ctx.frames = frames;
        }
        return ctx;
    },
    run(ctx, i) {
        const { encoder, rows } = ctx;
        switch (ctx.mode) {
            case "set":
                mutateShared(rows);
                encoder.discardChanges();
                return undefined;
            case "read":
                ctx.sink = readShared(rows);
                return undefined;
            case "dec": {
                const frame = ctx.frames[i % FRAMES];
                ctx.decoder.decode(frame);
                return frame.byteLength;
            }
            case "view":
                mutate(rows);
                return serverTick(ctx.codec, encoder, ctx.views);
            case "churn": {
                // one despawn + one spawn per class, the victims taken in turn
                const K = ctx.shapes.K;
                for (let k = 0; k < K; k++) {
                    const at = (i * K + k) % rows.length;
                    const old = rows[at];
                    mapOf(ctx.state, old.k).delete(old.id);
                    rows[at] = spawn(ctx, old.k);
                }
                const bytes = encoder.encode().byteLength;
                encoder.discardChanges();
                return bytes;
            }
            default: { // enc
                mutate(rows);
                const bytes = encoder.encode().byteLength;
                encoder.discardChanges();
                return bytes;
            }
        }
    },
};
