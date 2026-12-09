import * as assert from "assert";
import { Schema, type, schema, t, Encoder, Decoder } from "../src";
import { InputEncoder, InputDecoder } from "../src/input";

describe("InputEncoder / InputDecoder", () => {

    // Silence the one-time buffer-growth console.warn (large strings below).
    let originalWarn: typeof console.warn;
    before(() => { originalWarn = console.warn; console.warn = () => {}; });
    after(() => { console.warn = originalWarn; });

    it("should emit wire-compatible bytes matching the full Encoder", () => {
        class Input extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("number") vy: number;
            @type("boolean") key_l: boolean;
            @type("boolean") key_r: boolean;
            @type("boolean") key_u: boolean;
            @type("boolean") key_d: boolean;
        }

        // Full-encoder reference bytes.
        const refState = new Input();
        const encoder = new Encoder(refState);
        refState.seq = 42;
        refState.vx = 0.5;
        refState.vy = -0.25;
        refState.key_l = true;
        refState.key_r = false;
        refState.key_u = true;
        refState.key_d = false;

        const it1 = { offset: 0 };
        const bufFull = encoder.encode(it1).slice(0, it1.offset);

        // InputEncoder path.
        const oneState = new Input();
        oneState.seq = 42;
        oneState.vx = 0.5;
        oneState.vy = -0.25;
        oneState.key_l = true;
        oneState.key_r = false;
        oneState.key_u = true;
        oneState.key_d = false;

        const input = new InputEncoder(oneState);
        const bufOne = input.encode();

        assert.deepStrictEqual(Array.from(bufOne), Array.from(bufFull));
    });

    it("should emit bytes matching encoder.encodeAll() (full-sync snapshot)", () => {
        class Input extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("number") vy: number;
            @type("boolean") key_l: boolean;
            @type("boolean") key_r: boolean;
            @type("boolean") key_u: boolean;
            @type("boolean") key_d: boolean;
        }

        const refState = new Input();
        const encoder = new Encoder(refState);
        refState.seq = 42;
        refState.vx = 0.5;
        refState.vy = -0.25;
        refState.key_l = true;
        refState.key_r = false;
        refState.key_u = true;
        refState.key_d = false;

        // Drain pending tick changes first so encodeAll's output isn't
        // conflated with the initial ADDs.
        encoder.encode();
        encoder.discardChanges();

        const itAll = { offset: 0 };
        const bufAll = encoder.encodeAll(itAll).slice(0, itAll.offset);

        const oneState = new Input();
        oneState.seq = 42;
        oneState.vx = 0.5;
        oneState.vy = -0.25;
        oneState.key_l = true;
        oneState.key_r = false;
        oneState.key_u = true;
        oneState.key_d = false;

        const input = new InputEncoder(oneState);
        const bufOne = input.encode();

        assert.deepStrictEqual(Array.from(bufOne), Array.from(bufAll));
    });

    it("should round-trip through InputDecoder", () => {
        class Input extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("number") vy: number;
            @type("boolean") key_l: boolean;
            @type("boolean") key_r: boolean;
            @type("boolean") key_u: boolean;
            @type("boolean") key_d: boolean;
        }

        const src = new Input();
        src.seq = 1337;
        src.vx = 1.5;
        src.vy = -2.25;
        src.key_l = true;
        src.key_r = false;
        src.key_u = true;
        src.key_d = true;

        const enc = new InputEncoder(src);
        const bytes = enc.encode();

        const dst = new Input();
        const dec = new InputDecoder(dst);
        const decoded = dec.decode(bytes);

        assert.strictEqual(decoded, dst); // returns the bound instance
        assert.strictEqual(dst.seq, 1337);
        assert.strictEqual(dst.vx, 1.5);
        assert.strictEqual(dst.vy, -2.25);
        assert.strictEqual(dst.key_l, true);
        assert.strictEqual(dst.key_r, false);
        assert.strictEqual(dst.key_u, true);
        assert.strictEqual(dst.key_d, true);
    });

    it("should round-trip through the standard Decoder (wire-compat)", () => {
        class Input extends Schema {
            @type("number") seq: number;
            @type("boolean") pressed: boolean;
        }

        const src = new Input();
        src.seq = 99;
        src.pressed = true;

        const bytes = new InputEncoder(src).encode();

        const dst = new Input();
        new Decoder(dst).decode(bytes);

        assert.strictEqual(dst.seq, 99);
        assert.strictEqual(dst.pressed, true);
    });

    it("should expose `mode` (defaults to 'reliable')", () => {
        class Input extends Schema {
            @type("number") x: number;
        }

        const a = new InputEncoder(new Input());
        assert.strictEqual(a.mode, "reliable");

        const b = new InputEncoder(new Input(), { mode: "unreliable" });
        assert.strictEqual(b.mode, "unreliable");

        const c = new InputEncoder(new Input(), { mode: "reliable" });
        assert.strictEqual(c.mode, "reliable");
    });

    describe("unreliable mode (ring-buffer)", () => {

        class RingInput extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("boolean") pressed: boolean;
        }

        it("first encode packs a single length-framed input equal to reliable bytes", () => {
            const reliableSrc = new RingInput();
            reliableSrc.seq = 5;
            reliableSrc.vx = 1.25;
            reliableSrc.pressed = true;

            const unreliableSrc = new RingInput();
            unreliableSrc.seq = 5;
            unreliableSrc.vx = 1.25;
            unreliableSrc.pressed = true;

            const reliable = new InputEncoder(reliableSrc);
            const unreliable = new InputEncoder(unreliableSrc, { mode: "unreliable", historySize: 3 });

            const bR = reliable.encode();
            const bU = unreliable.encode();

            // Unreliable output = [baseSeq][len][reliable bytes].
            // First encode → framework baseSeq = 1.
            assert.strictEqual(bU[0], 1);            // base seq (varint, 1 byte)
            assert.strictEqual(bU[1], bR.length);    // slot length
            assert.deepStrictEqual(Array.from(bU.slice(2)), Array.from(bR));
        });

        it("accumulates inputs into the packet up to historySize", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            const decodedSeqs: number[][] = [];
            for (let i = 1; i <= 3; i++) {
                src.seq = i;
                src.vx = i * 0.5;
                src.pressed = (i & 1) === 1;
                const bytes = enc.encode();

                const seqs: number[] = [];
                dec.decodeAll(bytes, (inst) => seqs.push(inst.seq));
                decodedSeqs.push(seqs);
            }

            assert.deepStrictEqual(decodedSeqs, [
                [1],
                [1, 2],
                [1, 2, 3],
            ]);
        });

        it("drops oldest once historySize is exceeded (ring wrap)", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            let lastBytes: Uint8Array = new Uint8Array();
            for (let i = 1; i <= 5; i++) {
                src.seq = i;
                src.vx = i * 0.5;
                src.pressed = (i & 1) === 1;
                lastBytes = enc.encode();
            }

            const seqs: number[] = [];
            dec.decodeAll(lastBytes, (inst) => seqs.push(inst.seq));
            assert.deepStrictEqual(seqs, [3, 4, 5]);
        });

        it("decodeAll passes the framework seq (base seq + position) — monotonic, consecutive", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 4 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            for (let i = 10; i < 14; i++) {
                src.seq = i; src.vx = i; src.pressed = false;
                enc.encode();
            }
            src.seq = 14; src.vx = 14; src.pressed = true;
            const bytes = enc.encode();   // 5th encode → ring holds framework seqs 2,3,4,5

            const observed: Array<[number, number]> = [];
            const count = dec.decodeAll(bytes, (inst, seq) => {
                observed.push([seq, inst.seq]);   // [frameworkSeq, schemaSeq]
            });

            assert.strictEqual(count, 4);
            // Framework seq is independent of the schema field and consecutive across the window.
            assert.deepStrictEqual(observed, [[2, 11], [3, 12], [4, 13], [5, 14]]);
        });

        it("framework seq enables receiver dedupe across the redundancy ring under loss", () => {
            // historySize 3: each packet carries the last 3 inputs. Drop two packets;
            // a receiver that accepts only strictly-increasing framework seqs must
            // still apply every input exactly once, in order. Schema seq is set to
            // i*100 to prove dedupe keys off the FRAMEWORK seq, not any schema field.
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            const packets: Uint8Array[] = [];
            for (let i = 1; i <= 6; i++) {
                src.seq = i * 100; src.vx = i; src.pressed = (i & 1) === 1;
                packets.push(enc.encode().slice());   // copy — encoder reuses its buffer
            }

            // Drop packets #2 and #4 (0-indexed 1 and 3); dropped inputs survive in neighbors.
            const arrived = [packets[0], packets[2], packets[4], packets[5]];

            let lastSeq = 0;
            const applied: number[] = [];
            for (const pkt of arrived) {
                dec.decodeAll(pkt, (inst, seq) => {
                    if (seq <= lastSeq) return;   // dedupe on the framework seq
                    lastSeq = seq;
                    applied.push(inst.seq);
                });
            }
            assert.deepStrictEqual(applied, [100, 200, 300, 400, 500, 600]);
        });

        it("reset() drops the ring so the next packet contains only the new input", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            for (let i = 1; i <= 3; i++) {
                src.seq = i; src.vx = i; src.pressed = false;
                enc.encode();
            }

            enc.reset();

            src.seq = 99; src.vx = 99; src.pressed = true;
            const bytes = enc.encode();

            const seqs: number[] = [];
            dec.decodeAll(bytes, (inst) => seqs.push(inst.seq));
            assert.deepStrictEqual(seqs, [99]);
        });

        it("ring-buffer snapshots are independent (mutating src between encodes doesn't rewrite past slots)", () => {
            // Regression guard: if _encodeInto wrote into a shared scratch
            // buffer that overlapped with a past ring slot, the older slot
            // would contain the newer bytes after a later encode.
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new RingInput();
            const dec = new InputDecoder(dst);

            src.seq = 1; src.vx = 1.5; src.pressed = false;
            enc.encode();

            src.seq = 2; src.vx = 2.5; src.pressed = true;
            const bytes = enc.encode();

            const observed: Array<[number, number, boolean]> = [];
            dec.decodeAll(bytes, (inst) => observed.push([inst.seq, inst.vx, inst.pressed]));

            assert.deepStrictEqual(observed, [
                [1, 1.5, false],
                [2, 2.5, true],
            ]);
        });

        it("historySize defaults to 3", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src, { mode: "unreliable" });
            assert.strictEqual(enc.historySize, 3);
        });

        it("reliable mode has historySize = 1", () => {
            const src = new RingInput();
            const enc = new InputEncoder(src);
            assert.strictEqual(enc.historySize, 1);
        });

    });

    it("does not depend on change tracking (diffs field values)", () => {
        class Input extends Schema {
            @type("number") x: number;
            @type("number") y: number;
        }

        const src = new Input();
        const enc = new InputEncoder(src);
        assert.strictEqual(src.isTrackingPaused, false, "leaves the instance's tracking alone");

        src.untracked(() => { src.x = 1; });
        src.pauseTracking();
        src.y = 2;
        src.resumeTracking();

        const dst = new Input();
        new InputDecoder(dst).decode(enc.encode());
        assert.strictEqual(dst.x, 1);
        assert.strictEqual(dst.y, 2);
    });

    it("should skip undefined fields", () => {
        class Partial extends Schema {
            @type("number") a: number;
            @type("number") b: number;
            @type("number") c: number;
        }

        const src = new Partial();
        src.a = 10;
        // b left undefined
        src.c = 30;

        const bytes = new InputEncoder(src).encode();

        const dst = new Partial();
        new InputDecoder(dst).decode(bytes);

        assert.strictEqual(dst.a, 10);
        assert.strictEqual(dst.toJSON().b, undefined);
        assert.strictEqual(dst.c, 30);
    });

    it("should support strings", () => {
        class Msg extends Schema {
            @type("string") name: string;
            @type("number") count: number;
        }

        const src = new Msg();
        src.name = "hello";
        src.count = 7;

        const bytes = new InputEncoder(src).encode();

        const dst = new Msg();
        new InputDecoder(dst).decode(bytes);

        assert.strictEqual(dst.name, "hello");
        assert.strictEqual(dst.count, 7);
    });

    it("should reuse its internal buffer across encode() calls", () => {
        class Input extends Schema {
            @type("number") seq: number;
        }

        const src = new Input();
        const enc = new InputEncoder(src);

        src.seq = 1;
        const b1 = enc.encode();
        const first = Array.from(b1);

        src.seq = 2;
        const b2 = enc.encode();

        // Same underlying ArrayBuffer — enc owns one buffer for its lifetime.
        assert.strictEqual(b1.buffer, b2.buffer);

        // Bytes are fresh per call: decoding the second output yields seq=2,
        // not seq=1, even though the view was mutated in place.
        const dst = new Input();
        new InputDecoder(dst).decode(b2);
        assert.strictEqual(dst.seq, 2);

        // And the first subarray now reflects the mutation (same memory).
        assert.notDeepStrictEqual(Array.from(b1), first);
    });

    it("should throw on non-primitive fields (nested Schema)", () => {
        class Position extends Schema {
            @type("number") x: number;
            @type("number") y: number;
        }
        class Thing extends Schema {
            @type("number") id: number;
            @type(Position) position = new Position();
        }

        assert.throws(() => new InputEncoder(new Thing()), /non-primitive/i);
    });

    it("should throw on classes without fields", () => {
        class Empty extends Schema {}
        assert.throws(() => new InputEncoder(new Empty()), /no fields/i);
    });

    it("should throw on fields marked .view(), .unreliable() or .fullStateOnly()", () => {
        // through Encoder.encode() these were never sent (or sent once): reject instead of dropping them
        const modifiers = {
            view: t.number().view(),
            unreliable: t.number().unreliable(),
            fullStateOnly: t.number().fullStateOnly(),
        };
        for (const [name, field] of Object.entries(modifiers)) {
            const Input = schema({ seq: t.uint8(), x: field }, `ModifierInput_${name}`);
            assert.throws(() => new InputEncoder(new Input()), new RegExp(`'x'.*\\.${name}\\(\\)`));
        }

        // patchOnly / deprecated(false) stay accepted: Encoder.encode() sends them too
        const Ok = schema({ seq: t.uint8(), a: t.number().patchOnly(), b: t.number().deprecated(false) }, "ModifierInput_ok");
        new InputEncoder(new Ok());
    });

    it("round-trips random mutation sequences, including reset() with a surviving receiver", () => {
        const Input = schema({
            up: t.boolean(),
            x: t.float32(),
            name: t.string(),
            seq: t.uint16(),
            n: t.number(),
            i8: t.int8(),
            q: t.quantized({ min: -10, max: 10 }),
            text: t.string(), // long values: multi-byte chunk length + buffer growth
        }, "FuzzInput");
        const VALUES: Record<string, any[]> = {
            up: [true, false, undefined],
            x: [0, 1.5, -2.25, 0.125, undefined],
            name: ["", "ab", "héllo", undefined, null],
            seq: [0, 1, 7, 65535, undefined],
            n: [0, 1, -1, 0.5, 2 ** 40, undefined],
            i8: [0, -128, 127, 5, undefined],
            q: [0, 10, -10, undefined],
            text: ["x".repeat(100), "y".repeat(300), undefined],
        };
        const FIELDS = Object.keys(VALUES);

        let state = 42;
        const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
        const pick = <V>(a: V[]): V => a[Math.floor(rand() * a.length)];
        const snapshot = (o: any) => JSON.stringify(FIELDS.map((k) => o[k] ?? null));

        for (const mode of ["reliable", "unreliable"] as const) {
            for (let trial = 0; trial < 100; trial++) {
                const src: any = new Input();
                for (const k of FIELDS) if (rand() < 0.3) src[k] = pick(VALUES[k]);
                const enc = new InputEncoder(src, { mode, historySize: 3 });
                const dst: any = new Input();
                const dec = new InputDecoder(dst);

                for (let tick = 0; tick < 30; tick++) {
                    for (let n = Math.floor(rand() * 4); n > 0; n--) {
                        const k = pick(FIELDS);
                        if (rand() < 0.2) { const before = src[k]; src[k] = pick(VALUES[k]); src[k] = before; }
                        else { src[k] = pick(VALUES[k]); }
                    }
                    if (rand() < 0.05) enc.reset();

                    const bytes = enc.encode();
                    if (mode === "reliable") { if (bytes.length > 0) dec.decode(bytes); }
                    else { dec.decodeAll(bytes, () => {}); }

                    assert.strictEqual(snapshot(dst), snapshot(src), `${mode} trial ${trial} tick ${tick}`);
                }
            }
        }
    });

    describe("buffer overflow", () => {

        it("reliable mode auto-grows the buffer when a string exceeds initial size", () => {
            class Msg extends Schema {
                @type("string") text: string;
                @type("number") seq: number;
            }

            const src = new Msg();
            // 8KB text — well beyond the 256-byte default.
            const longText = "x".repeat(8 * 1024);
            src.text = longText;
            src.seq = 42;

            const enc = new InputEncoder(src);
            const bytes = enc.encode();

            // Round-trip must preserve the full string (no silent truncation).
            const dst = new Msg();
            new InputDecoder(dst).decode(bytes);
            assert.strictEqual(dst.text.length, longText.length);
            assert.strictEqual(dst.text, longText);
            assert.strictEqual(dst.seq, 42);
        });

        it("unreliable mode auto-grows a ring slot when a single input overflows", () => {
            class Msg extends Schema {
                @type("string") text: string;
                @type("number") seq: number;
            }

            const src = new Msg();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 2 });

            src.text = "x".repeat(4 * 1024);
            src.seq = 1;
            enc.encode();

            src.text = "y".repeat(4 * 1024);
            src.seq = 2;
            const bytes = enc.encode();

            const dst = new Msg();
            const dec = new InputDecoder(dst);
            const seqs: Array<[number, number]> = [];
            dec.decodeAll(bytes, (inst) => seqs.push([inst.seq, inst.text.length]));

            assert.deepStrictEqual(seqs, [
                [1, 4 * 1024],
                [2, 4 * 1024],
            ]);
        });

        it("unreliable mode auto-grows the output buffer when the packet exceeds its size", () => {
            // 6-slot ring × ~2KB per input easily exceeds the default output buffer.
            class Msg extends Schema {
                @type("string") text: string;
                @type("uint32") seq: number;
            }

            const src = new Msg();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 6 });

            for (let i = 0; i < 6; i++) {
                src.text = String.fromCharCode(65 + i).repeat(2 * 1024);
                src.seq = i;
                enc.encode();
            }

            src.text = "Z".repeat(2 * 1024);
            src.seq = 99;
            const bytes = enc.encode();

            const dst = new Msg();
            const dec = new InputDecoder(dst);
            const seqs: number[] = [];
            dec.decodeAll(bytes, (inst) => {
                seqs.push(inst.seq);
                assert.strictEqual(inst.text.length, 2 * 1024);
            });

            assert.deepStrictEqual(seqs, [1, 2, 3, 4, 5, 99]);
        });

        it("subsequent encodes reuse the grown buffer (no repeated allocation)", () => {
            class Msg extends Schema {
                @type("string") text: string;
            }

            const src = new Msg();
            const enc = new InputEncoder(src);

            // Grow once
            src.text = "x".repeat(4 * 1024);
            const a = enc.encode();
            const aBuffer = a.buffer;

            // Encode something smaller — should still use the already-grown buffer.
            src.text = "hi";
            const b = enc.encode();
            assert.strictEqual(b.buffer, aBuffer, "buffer should be retained, not re-shrunk");

            // And another large encode is a no-grow fast path now.
            src.text = "y".repeat(3 * 1024);
            const c = enc.encode();
            assert.strictEqual(c.buffer, aBuffer);
        });

    });

    describe("delta encoding (reliable)", () => {

        class DeltaInput extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("number") vy: number;
            @type("boolean") fire: boolean;
        }

        it("first call emits a full snapshot", () => {
            const src = new DeltaInput();
            src.seq = 1;
            src.vx = 0.5;
            src.vy = -0.25;
            src.fire = true;

            // Reference bytes from a full-snapshot encoder on a twin.
            const twin = new DeltaInput();
            twin.seq = 1; twin.vx = 0.5; twin.vy = -0.25; twin.fire = true;
            const refBytes = new InputEncoder(twin).encode();

            const enc = new InputEncoder(src);
            const deltaBytes = enc.encode();

            assert.deepStrictEqual(Array.from(deltaBytes), Array.from(refBytes));
        });

        it("second call emits only changed fields", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0.5; src.vy = -0.25; src.fire = false;

            const enc = new InputEncoder(src);
            const first = enc.encode().slice(); // a view into the shared buffer: copy to retain
            assert.ok(first.length > 0);

            src.seq = 2;
            const second = enc.encode().slice();

            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);
            dec.decode(first);
            dec.decode(second);

            assert.strictEqual(dst.seq, 2);
            assert.strictEqual(dst.vx, 0.5);
            assert.strictEqual(dst.vy, -0.25);
            assert.strictEqual(dst.fire, false);

            assert.ok(second.length < first.length, `expected delta < full (${second.length} vs ${first.length})`);
        });

        it("returns an empty Uint8Array when nothing changed", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0.5; src.vy = 0.5; src.fire = true;

            const enc = new InputEncoder(src);
            enc.encode(); // baseline

            const noop = enc.encode();
            assert.strictEqual(noop.length, 0);
            assert.ok(noop instanceof Uint8Array);
        });

        it("re-emits a field if it flips back and forth", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0; src.vy = 0; src.fire = false;

            const enc = new InputEncoder(src);
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            dec.decode(enc.encode()); // baseline

            src.fire = true;
            dec.decode(enc.encode());
            assert.strictEqual(dst.fire, true);

            src.fire = false;
            dec.decode(enc.encode());
            assert.strictEqual(dst.fire, false);

            src.fire = true;
            dec.decode(enc.encode());
            assert.strictEqual(dst.fire, true);
        });

        it("handles multiple independent changes across calls", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0; src.vy = 0; src.fire = false;

            const enc = new InputEncoder(src);
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            // Baseline.
            dec.decode(enc.encode());

            // Tick 1: vx + seq change
            src.seq = 2; src.vx = 1.25;
            dec.decode(enc.encode());
            assert.strictEqual(dst.seq, 2);
            assert.strictEqual(dst.vx, 1.25);
            assert.strictEqual(dst.vy, 0);
            assert.strictEqual(dst.fire, false);

            // Tick 2: only vy changes
            src.vy = -0.5;
            dec.decode(enc.encode());
            assert.strictEqual(dst.vy, -0.5);

            // Tick 3: nothing changes
            assert.strictEqual(enc.encode().length, 0);
        });

        it("reset() clears the delta baseline — next encode() is full", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0.5; src.vy = 0.5; src.fire = true;

            const enc = new InputEncoder(src);
            const first = enc.encode(); // full snapshot

            assert.strictEqual(enc.encode().length, 0); // nothing changed

            enc.reset();
            const afterReset = enc.encode();
            assert.deepStrictEqual(Array.from(afterReset), Array.from(first));
        });

        it("overflow-retry doesn't corrupt the baseline", () => {
            // Regression guard: if overflow retry re-walked the delta loop
            // after `last[]` was updated mid-emit, the retry would see "no
            // changes" and produce corrupt (truncated) output.
            class BigMsg extends Schema {
                @type("string") text: string;
                @type("number") seq: number;
            }

            const src = new BigMsg();
            const enc = new InputEncoder(src);

            // Small baseline — buffer fits.
            src.text = "x"; src.seq = 1;
            enc.encode();

            // Now both fields change and text is huge — triggers overflow.
            src.text = "y".repeat(8 * 1024);
            src.seq = 2;
            const bytes = enc.encode();

            const dst = new BigMsg();
            const dec = new InputDecoder(dst);
            dec.decode(bytes);
            assert.strictEqual(dst.text.length, 8 * 1024);
            assert.strictEqual(dst.seq, 2);

            assert.strictEqual(enc.encode().length, 0);
        });

        it("a field set and reverted between encodes is not re-sent", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0.5;
            const enc = new InputEncoder(src);
            enc.encode();

            src.vx = 2; src.vx = 0.5;
            src.fire = true; src.fire = undefined;
            assert.strictEqual(enc.encode().length, 0);
        });

        it("NaN is sent once, not on every encode", () => {
            const src = new DeltaInput();
            const enc = new InputEncoder(src);
            src.vx = NaN;
            assert.ok(enc.encode().length > 0);
            assert.strictEqual(enc.encode().length, 0);
        });

        it("sends { manual: true } fields when they change, without setDirty()", () => {
            class ManualInput extends Schema {
                @type("string", { manual: true }) text: string;
            }
            const src = new ManualInput();
            const enc = new InputEncoder(src);
            src.text = "hi";

            const dst = new ManualInput();
            new InputDecoder(dst).decode(enc.encode());
            assert.strictEqual(dst.text, "hi");
        });

        it("reset() sends a DELETE for fields cleared before the reset", () => {
            // the receiver outlives the reset (reconnect reusing the server instance)
            const src = new DeltaInput();
            const enc = new InputEncoder(src);
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            src.seq = 1; src.fire = true;
            dec.decode(enc.encode());

            src.fire = undefined;
            enc.reset();
            dec.decode(enc.encode());
            assert.strictEqual(dst.seq, 1);
            assert.strictEqual(dst.fire, undefined);
        });

    });

    describe("delta encoding (unreliable + ring-buffer)", () => {

        class DeltaInput extends Schema {
            @type("number") seq: number;
            @type("number") vx: number;
            @type("boolean") fire: boolean;
        }

        it("first call emits one slot containing a full snapshot", () => {
            const src = new DeltaInput();
            src.seq = 1; src.vx = 0.5; src.fire = true;

            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const bytes = enc.encode();
            assert.ok(bytes.length > 0);

            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);
            const seqs: number[] = [];
            dec.decodeAll(bytes, (inst) => seqs.push(inst.seq));

            assert.deepStrictEqual(seqs, [1]);
            assert.strictEqual(dst.vx, 0.5);
            assert.strictEqual(dst.fire, true);
        });

        it("no-change tick still pushes a (carry-forward) slot — every tick gets a seq", () => {
            const src = new DeltaInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            src.seq = 1; src.vx = 0.5; src.fire = true;
            enc.encode();                       // slot 0: full snapshot (framework seq 1)

            // No mutation: push-every-tick emits an EMPTY delta slot (carry-forward),
            // framework seq advances. (One-input-per-tick rollback needs every tick.)
            const second = enc.encode();
            const observed: Array<[number, number, number, boolean]> = [];
            dec.decodeAll(second, (inst, seq) => observed.push([seq, inst.seq, inst.vx, inst.fire]));

            assert.deepStrictEqual(observed, [
                [1, 1, 0.5, true],   // slot 0
                [2, 1, 0.5, true],   // slot 1: empty delta → values carry forward
            ]);
        });

        it("accumulates per-tick deltas into the ring", () => {
            const src = new DeltaInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            src.seq = 1; src.vx = 0.5; src.fire = false;
            enc.encode();                        // slot 0: full snapshot delta

            src.seq = 2;                         // only seq changed
            enc.encode();                        // slot 1: seq delta

            src.fire = true;                     // only fire changed
            const bytes = enc.encode();          // slot 2: fire delta

            const observed: Array<[number, number, boolean]> = [];
            dec.decodeAll(bytes, (inst) => observed.push([inst.seq, inst.vx, inst.fire]));

            // Deltas are applied in order, each mutating only its changed fields.
            assert.deepStrictEqual(observed, [
                [1, 0.5, false],
                [2, 0.5, false],
                [2, 0.5, true],
            ]);
        });

        it("drops oldest delta when historySize is exceeded", () => {
            const src = new DeltaInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 2 });
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);

            src.seq = 1; src.vx = 0.5; src.fire = false; enc.encode();
            src.seq = 2; enc.encode();
            src.seq = 3; enc.encode();
            src.seq = 4; const bytes = enc.encode();

            const seqs: number[] = [];
            dec.decodeAll(bytes, (inst) => seqs.push(inst.seq));
            assert.deepStrictEqual(seqs, [3, 4]);
        });

        it("a tick with no populated fields still pushes a slot (push-every-tick)", () => {
            // Fresh encoder, no field set: push-every-tick emits [baseSeq][0-len slot]
            // rather than nothing, so the tick still has a framework seq.
            const src = new DeltaInput();
            const enc = new InputEncoder(src, { mode: "unreliable" });
            const bytes = enc.encode();
            assert.ok(bytes.length > 0);

            const dst = new DeltaInput();
            const seqs: number[] = [];
            new InputDecoder(dst).decodeAll(bytes, (_inst, seq) => seqs.push(seq));
            assert.deepStrictEqual(seqs, [1]);
        });

        it("reset() drops both the ring and the delta baseline", () => {
            const src = new DeltaInput();
            const enc = new InputEncoder(src, { mode: "unreliable", historySize: 3 });

            src.seq = 1; src.vx = 0.5; src.fire = true; enc.encode();
            src.seq = 2; enc.encode();

            enc.reset();

            // After reset: ring is empty and baseline is cleared. Next
            // encode() sees the instance's current values as "all changed"
            // vs the fresh empty baseline and emits a full snapshot as a
            // single slot.
            const afterReset = enc.encode();
            const dst = new DeltaInput();
            const dec = new InputDecoder(dst);
            const seqs: number[] = [];
            dec.decodeAll(afterReset, (inst) => seqs.push(inst.seq));
            assert.deepStrictEqual(seqs, [2]);
            assert.strictEqual(dst.vx, 0.5);
            assert.strictEqual(dst.fire, true);

            // Push-every-tick: a no-mutation tick pushes an empty carry-forward
            // slot, so the ring now holds 2 slots with consecutive framework seqs.
            const dst2 = new DeltaInput();
            const seqs2: number[] = [];
            new InputDecoder(dst2).decodeAll(enc.encode(), (_inst, seq) => seqs2.push(seq));
            assert.deepStrictEqual(seqs2, [3, 4]);
        });

    });

    it("should allow re-encoding after mutation", () => {
        class Input extends Schema {
            @type("number") seq: number;
        }

        const src = new Input();
        const enc = new InputEncoder(src);

        for (let i = 0; i < 5; i++) {
            src.seq = i * 10;
            const bytes = enc.encode();

            const dst = new Input();
            new InputDecoder(dst).decode(bytes);
            assert.strictEqual(dst.seq, i * 10, `iteration ${i}`);
        }
    });

});
