import * as assert from "assert";
import { Schema, type, ArraySchema, Encoder, StreamSchema, StateView, schema, t, SchemaType } from "../src";
import {
    createClientWithView,
    createInstanceFromReflection,
    encodeMultiple,
    getEncoder,
    joinSlices,
} from "./Schema";

describe("Type: StreamSchema", () => {

    it("add() Schema instances and encode via view", () => {
        class Entity extends Schema {
            @type("number") x: number = 0;
            @type("number") y: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const e1 = new Entity().assign({ x: 1, y: 1 });
        const e2 = new Entity().assign({ x: 2, y: 2 });
        state.entities.add(e1);
        state.entities.add(e2);
        client.view.add(e1);
        client.view.add(e2);

        encodeMultiple(encoder, state, [client]);

        assert.strictEqual(client.state.entities.length, 2);
        const arr = client.state.entities.toArray();
        assert.strictEqual(arr[0].x, 1);
        assert.strictEqual(arr[1].x, 2);
    });

    it("maxPerTick caps ADDs per tick per view", () => {
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        state.entities.maxPerTick = 3;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        for (let i = 0; i < 10; i++) {
            const e = new Entity().assign({ id: i });
            state.entities.add(e);
            client.view.add(e);
        }

        // Tick 1: 3 added
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 3);

        // Tick 2: 6 added total (3 more)
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 6);

        // Tick 3: 9 total
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 9);

        // Tick 4: 10 total (1 more)
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 10);
    });

    it("streamPriority selects top-N by descending priority", () => {
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            // Prioritize higher-id entities first. Declared at schema scope
            // via the decorator shorthand.
            @type({ stream: Entity, priority: (_view: any, el: Entity) => el.id })
            entities = new StreamSchema<Entity>();
        }

        const state = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        for (const id of [1, 50, 10, 99]) {
            const e = new Entity().assign({ id });
            state.entities.add(e);
            client.view.add(e);
        }

        encodeMultiple(encoder, state, [client]);

        // Top 2 by priority: 99 and 50
        const ids = client.state.entities.toArray().map((e) => e.id).sort((a, b) => a - b);
        assert.deepStrictEqual(ids, [50, 99]);
    });

    it("remove() before sent drops silently (no wire op)", () => {
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        state.entities.maxPerTick = 1;
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const e1 = new Entity().assign({ id: 1 });
        const e2 = new Entity().assign({ id: 2 });
        state.entities.add(e1);
        state.entities.add(e2);
        client.view.add(e1);
        client.view.add(e2);

        // Remove e2 BEFORE any encode — it was in pending, never sent.
        state.entities.remove(e2);

        encodeMultiple(encoder, state, [client]);
        encodeMultiple(encoder, state, [client]);

        // Client sees only e1.
        assert.strictEqual(client.state.entities.length, 1);
        assert.strictEqual(client.state.entities.toArray()[0].id, 1);
    });

    it("remove() after sent emits DELETE next tick", () => {
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const e1 = new Entity().assign({ id: 1 });
        state.entities.add(e1);
        client.view.add(e1);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 1);

        state.entities.remove(e1);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 0);
    });

    it("mutable elements propagate field changes after being sent", () => {
        class Entity extends Schema {
            @type("number") x: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const e = new Entity().assign({ x: 0 });
        state.entities.add(e);
        client.view.add(e);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.toArray()[0].x, 0);

        e.x = 42;
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.toArray()[0].x, 42);
    });

    it("static elements suppress field changes after being sent", () => {
        // schema() factory builder needed because `.fullStateOnly()` chains from
        // `t.stream(...)` — @type({ stream: Entity }) can't express it.
        const Entity = schema({ x: t.number() }, "Entity");
        const State = schema({ entities: t.stream(Entity).fullStateOnly() }, "State");
        type EntityT = SchemaType<typeof Entity>;

        const state: SchemaType<typeof State> = new State();
        const encoder = getEncoder(state);

        const client = createClientWithView(state);
        client.view.add(state);

        const e: EntityT = new Entity();
        e.x = 7;
        state.entities.add(e);
        client.view.add(e);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.toArray()[0].x, 7);

        // Mutate after send — static suppression means this should be a no-op.
        e.x = 999;
        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.toArray()[0].x, 7);
    });

    it("late-joining view explicitly subscribes to existing entities", () => {
        // Under the "explicit membership" rule, a late-joining client
        // doesn't auto-receive the current backlog. The game loop
        // iterates and calls `view.add(entity)` for whichever entities
        // the view should care about — then the priority/maxPerTick
        // system drains them batch-by-batch like any other subscription.
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            @type({ stream: Entity }) entities = new StreamSchema<Entity>();
        }

        const state = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        // Populate the stream BEFORE the view exists. (A view exists
        // conceptually for the first client; the second client joins
        // later. Use a placeholder view to put the stream into view
        // mode so stream.add doesn't seed broadcast pending.)
        const placeholder = new StateView();
        placeholder.add(state);
        for (let i = 0; i < 5; i++) {
            state.entities.add(new Entity().assign({ id: i }));
        }
        encoder.discardChanges();
        placeholder.dispose();

        // New client joins mid-session.
        const client = createClientWithView(state);
        client.view.add(state);
        // Game-loop responsibility: iterate + subscribe.
        state.entities.forEach((e) => client.view.add(e));

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 2);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 4);

        encodeMultiple(encoder, state, [client]);
        assert.strictEqual(client.state.entities.length, 5);
    });

    describe("streamPriority real-world use cases", () => {

        it("distance-based priority: 500 entities stream to a client closest-first", () => {
            // Simulates an MMO / RTS client receiving entities nearest to its
            // camera/character first. Server has many more entities than
            // `maxPerTick` can fit per tick; the priority callback ensures
            // the client's immediate surroundings populate before the fringe.
            class Entity extends Schema {
                @type("uint16") id: number = 0;
                @type("float32") x: number = 0;
                @type("float32") y: number = 0;
            }
            class State extends Schema {
                // Priority declared at schema scope — closure over `view`
                // (expected to carry an `anchor` position set per client).
                @type({
                    stream: Entity,
                    priority: (view: any, el: Entity) => {
                        const dx = el.x - view.anchor.x;
                        const dy = el.y - view.anchor.y;
                        return -(dx * dx + dy * dy);
                    },
                })
                entities = new StreamSchema<Entity>();
            }

            const state = new State();
            state.entities.maxPerTick = 50;
            const encoder = getEncoder(state);

            const client = createClientWithView(state);

            // Client anchored near grid centroid (asymmetric offset avoids
            // distance ties across the grid-point reflections).
            const clientX = 123.5;
            const clientY = 97.5;
            (client.view as any).anchor = { x: clientX, y: clientY };
            client.view.add(state);

            // 500 entities on a 25 × 20 grid with 10-unit spacing.
            const GRID_W = 25, GRID_H = 20, SPACING = 10;
            const TOTAL = GRID_W * GRID_H; // 500
            for (let i = 0; i < TOTAL; i++) {
                const e = new Entity();
                e.id = i;
                e.x = (i % GRID_W) * SPACING;
                e.y = Math.floor(i / GRID_W) * SPACING;
                state.entities.add(e);
                // Game-loop subscribes all entities to the view (this
                // test's "AOI" is the whole world).
                client.view.add(e);
            }

            // Ground truth: server-side entities sorted by squared distance
            // to the client position (stable sort preserves insertion order
            // on ties, matching the stream's stable priority sort).
            const allEntities = state.entities.toArray();
            const sqDist = (e: Entity) =>
                (e.x - clientX) * (e.x - clientX) + (e.y - clientY) * (e.y - clientY);
            const sortedByDist = allEntities.slice().sort((a, b) => sqDist(a) - sqDist(b));

            // Tick 1: the 50 closest entities should arrive.
            encodeMultiple(encoder, state, [client]);
            const received1 = client.state.entities.toArray().map((e) => e.id).sort((a, b) => a - b);
            const expected1 = sortedByDist.slice(0, 50).map((e) => e.id).sort((a, b) => a - b);
            assert.deepStrictEqual(received1, expected1,
                "tick 1 should deliver the 50 entities closest to the client");

            // The first entity on the wire should be the absolute closest.
            assert.strictEqual(
                client.state.entities.toArray()[0].id,
                sortedByDist[0].id,
                "the very first delivered entity should be the closest one",
            );

            // Tick 2: next 50 closest layer arrives.
            encodeMultiple(encoder, state, [client]);
            const received2 = client.state.entities.toArray().map((e) => e.id).sort((a, b) => a - b);
            const expected2 = sortedByDist.slice(0, 100).map((e) => e.id).sort((a, b) => a - b);
            assert.deepStrictEqual(received2, expected2,
                "tick 2 should deliver the next 50 closest entities");

            // Drain remaining. 500 / 50 = 10 ticks total.
            for (let tick = 3; tick <= 10; tick++) {
                encodeMultiple(encoder, state, [client]);
            }
            assert.strictEqual(client.state.entities.length, TOTAL);
        });

        it("priority re-evaluates each tick — viewer that moves changes delivery order", () => {
            // The priority callback runs on every pending element every tick,
            // so a moving camera/character causes the remaining backlog to
            // re-rank. Here the viewer starts at one corner, teleports to
            // the opposite corner mid-drain, and entities near the NEW
            // position start arriving preferentially.
            class Entity extends Schema {
                @type("uint16") id: number = 0;
                @type("float32") x: number = 0;
                @type("float32") y: number = 0;
            }
            class State extends Schema {
                // Declaration-scope priority — the closure reads
                // `view.anchor`, which the test mutates between ticks.
                @type({
                    stream: Entity,
                    priority: (view: any, el: Entity) => {
                        const dx = el.x - view.anchor.x;
                        const dy = el.y - view.anchor.y;
                        return -(dx * dx + dy * dy);
                    },
                })
                entities = new StreamSchema<Entity>();
            }

            const state = new State();
            state.entities.maxPerTick = 20;
            const encoder = getEncoder(state);

            const client = createClientWithView(state);
            const anchor = { x: 0, y: 0 };
            (client.view as any).anchor = anchor;
            client.view.add(state);

            // 200 entities on a 20 × 10 grid.
            const GRID_W = 20, SPACING = 10;
            for (let i = 0; i < 200; i++) {
                const e = new Entity();
                e.id = i;
                e.x = (i % GRID_W) * SPACING;
                e.y = Math.floor(i / GRID_W) * SPACING;
                state.entities.add(e);
                client.view.add(e);
            }

            // Viewer at (0, 0): ticks 1–2 drain 40 entities closest to origin.
            encodeMultiple(encoder, state, [client]);
            encodeMultiple(encoder, state, [client]);
            assert.strictEqual(client.state.entities.length, 40);

            // Teleport the viewer to the far corner.
            anchor.x = 190;
            anchor.y = 90;

            // Tick 3: 20 more entities arrive — these should be the 20
            // closest to (190, 90) among the 160 still pending.
            encodeMultiple(encoder, state, [client]);
            const tick3Batch = client.state.entities.toArray().slice(40);
            assert.strictEqual(tick3Batch.length, 20);

            // Every entity in the tick-3 batch should be closer to the NEW
            // viewer position than any of the remaining 140 pending ones.
            const tick3MaxSqDist = Math.max(
                ...tick3Batch.map((e) => (e.x - 190) ** 2 + (e.y - 90) ** 2),
            );
            const deliveredIds = new Set(client.state.entities.toArray().map((e) => e.id));
            const stillPendingMinSqDist = Math.min(
                ...state.entities.toArray()
                    .filter((e) => !deliveredIds.has(e.id))
                    .map((e) => (e.x - 190) ** 2 + (e.y - 90) ** 2),
            );
            assert.ok(
                tick3MaxSqDist <= stillPendingMinSqDist,
                `tick-3 batch (max sqDist=${tick3MaxSqDist}) should be closer to new ` +
                `viewer than any still-pending entity (min sqDist=${stillPendingMinSqDist})`,
            );
        });

    });

    describe("ECS structure", () => {

        it("entity stream → components array → polymorphic component schemas → nested schemas/primitives", () => {
            // Leaf nested schema (Schema child of a component).
            class Vec2 extends Schema {
                @type("number") x: number = 0;
                @type("number") y: number = 0;
            }
            // Base component — subclasses add their own fields.
            class Component extends Schema {
                @type("string") kind: string = "";
            }
            class Position extends Component {
                @type("number") x: number = 0;
                @type("number") y: number = 0;
            }
            class Velocity extends Component {
                @type("number") dx: number = 0;
                @type("number") dy: number = 0;
            }
            class Sprite extends Component {
                @type("string") texture: string = "";
                @type(Vec2) offset: Vec2 = new Vec2();
            }
            class Entity extends Schema {
                @type("string") name: string = "";
                @type([Component]) components = new ArraySchema<Component>();
            }
            class State extends Schema {
                @type({ stream: Entity }) entities = new StreamSchema<Entity>();
            }

            const state = new State();
            const encoder = getEncoder(state);

            const client = createClientWithView(state);
            client.view.add(state);

            // Entity 1: player with Position, Velocity, Sprite (nested Vec2).
            const player = new Entity().assign({ name: "player" });
            player.components.push(new Position().assign({ kind: "position", x: 10, y: 20 }));
            player.components.push(new Velocity().assign({ kind: "velocity", dx: 1, dy: -1 }));
            const sprite = new Sprite().assign({ kind: "sprite", texture: "warrior.png" });
            sprite.offset.assign({ x: 5, y: 7 });
            player.components.push(sprite);
            state.entities.add(player);
            client.view.add(player);

            // Entity 2: enemy with just a Position.
            const enemy = new Entity().assign({ name: "enemy" });
            enemy.components.push(new Position().assign({ kind: "position", x: 100, y: 50 }));
            state.entities.add(enemy);
            client.view.add(enemy);

            encodeMultiple(encoder, state, [client]);

            const decodedEntities = client.state.entities.toArray();
            assert.strictEqual(decodedEntities.length, 2);

            // Player
            const dPlayer = decodedEntities[0];
            assert.strictEqual(dPlayer.name, "player");
            assert.strictEqual(dPlayer.components.length, 3);

            // Position (polymorphic subclass of Component)
            const dPos = dPlayer.components[0] as Position;
            assert.strictEqual(dPos.kind, "position");
            assert.strictEqual(dPos.x, 10);
            assert.strictEqual(dPos.y, 20);

            // Velocity
            const dVel = dPlayer.components[1] as Velocity;
            assert.strictEqual(dVel.kind, "velocity");
            assert.strictEqual(dVel.dx, 1);
            assert.strictEqual(dVel.dy, -1);

            // Sprite — includes a nested Vec2 schema child.
            const dSprite = dPlayer.components[2] as Sprite;
            assert.strictEqual(dSprite.kind, "sprite");
            assert.strictEqual(dSprite.texture, "warrior.png");
            assert.strictEqual(dSprite.offset.x, 5);
            assert.strictEqual(dSprite.offset.y, 7);

            // Enemy
            const dEnemy = decodedEntities[1];
            assert.strictEqual(dEnemy.name, "enemy");
            assert.strictEqual(dEnemy.components.length, 1);
            assert.strictEqual((dEnemy.components[0] as Position).x, 100);
        });

        it("ECS: low maxPerTick spreads nested-child entities across ticks without losing state", () => {
            // Regression: entities not selected in tick 1 have dirty state
            // in root.changes that `discardChanges` resets + flips
            // `isNew=false`. On a later tick, `view.add(entity)` recurses
            // and uses `forEachLive` (structural walk) rather than the
            // reset recorder — so children's full state still arrives.
            class Vec2 extends Schema {
                @type("number") x: number = 0;
                @type("number") y: number = 0;
            }
            class Component extends Schema {
                @type("string") kind: string = "";
            }
            class Sprite extends Component {
                @type("string") texture: string = "";
                @type(Vec2) offset: Vec2 = new Vec2();
            }
            class Entity extends Schema {
                @type("string") name: string = "";
                @type([Component]) components = new ArraySchema<Component>();
            }
            class State extends Schema {
                @type({ stream: Entity }) entities = new StreamSchema<Entity>();
            }

            const state = new State();
            state.entities.maxPerTick = 2;
            const encoder = getEncoder(state);
            const client = createClientWithView(state);
            client.view.add(state);

            // 5 entities × 2 components each = 10 component trees.
            // maxPerTick=2 → need 3 ticks to drain.
            const makeEntity = (name: string, tex: string, ox: number) => {
                const e = new Entity().assign({ name });
                e.components.push(new Component().assign({ kind: "tag" }));
                const sprite = new Sprite().assign({ kind: "sprite", texture: tex });
                sprite.offset.assign({ x: ox, y: ox + 1 });
                e.components.push(sprite);
                return e;
            };

            const entities: Entity[] = [];
            for (let i = 0; i < 5; i++) {
                const e = makeEntity(`e${i}`, `t${i}.png`, i * 10);
                entities.push(e);
                state.entities.add(e);
                client.view.add(e);
            }

            // Tick 1: 2 emitted (positions 0, 1).
            encodeMultiple(encoder, state, [client]);
            assert.strictEqual(client.state.entities.length, 2);

            // Tick 2: 2 more (positions 2, 3).
            encodeMultiple(encoder, state, [client]);
            assert.strictEqual(client.state.entities.length, 4);

            // Tick 3: final one (position 4).
            encodeMultiple(encoder, state, [client]);
            assert.strictEqual(client.state.entities.length, 5);

            // Verify each entity still has its full nested state — including
            // children that were enqueued + `discardChanges`-reset before
            // their parent entity was priority-selected.
            const decoded = client.state.entities.toArray();
            for (let i = 0; i < 5; i++) {
                const e = decoded[i];
                assert.strictEqual(e.name, `e${i}`);
                assert.strictEqual(e.components.length, 2);
                assert.strictEqual(e.components[0].kind, "tag");

                const sprite = e.components[1] as Sprite;
                assert.strictEqual(sprite.kind, "sprite");
                assert.strictEqual(sprite.texture, `t${i}.png`);
                assert.strictEqual(sprite.offset.x, i * 10);
                assert.strictEqual(sprite.offset.y, i * 10 + 1);
            }
        });

        it("ECS: mutations after initial send propagate through the nested tree", () => {
            class Vec2 extends Schema {
                @type("number") x: number = 0;
                @type("number") y: number = 0;
            }
            class Component extends Schema {
                @type("string") kind: string = "";
            }
            class Sprite extends Component {
                @type("string") texture: string = "";
                @type(Vec2) offset: Vec2 = new Vec2();
            }
            class Entity extends Schema {
                @type("string") name: string = "";
                @type([Component]) components = new ArraySchema<Component>();
            }
            class State extends Schema {
                @type({ stream: Entity }) entities = new StreamSchema<Entity>();
            }

            const state = new State();
            const encoder = getEncoder(state);
            const client = createClientWithView(state);
            client.view.add(state);

            const e = new Entity().assign({ name: "e1" });
            const sprite = new Sprite().assign({ kind: "sprite", texture: "v1.png" });
            sprite.offset.assign({ x: 1, y: 2 });
            e.components.push(sprite);
            state.entities.add(e);
            client.view.add(e);

            encodeMultiple(encoder, state, [client]);
            {
                const s = client.state.entities.toArray()[0].components[0] as Sprite;
                assert.strictEqual(s.texture, "v1.png");
                assert.strictEqual(s.offset.x, 1);
            }

            // Mutate a nested-schema field (Vec2.x) AND a primitive on the
            // component itself (texture). Both should propagate.
            sprite.texture = "v2.png";
            sprite.offset.x = 99;

            encodeMultiple(encoder, state, [client]);
            {
                const s = client.state.entities.toArray()[0].components[0] as Sprite;
                assert.strictEqual(s.texture, "v2.png");
                assert.strictEqual(s.offset.x, 99);
                assert.strictEqual(s.offset.y, 2);
            }
        });

    });

    describe("delivery is per view only", () => {
        const Entity = schema({ x: t.number(), name: t.string() }, "PerViewEntity");
        const State = schema({ tick: t.number(), entities: t.stream(Entity) }, "PerViewState");
        type StateT = SchemaType<typeof State>;
        type EntityT = SchemaType<typeof Entity>;

        const mk = (x: number): EntityT => new Entity().assign({ x, name: "e" + x });
        const names = (decoded: any) => decoded.entities.toArray().map((e: EntityT) => e.name);

        /** One patch, the way a room sends it: the shared slice to everyone, plus each view's own. */
        function patch(encoder: Encoder, viewless: any[], viewed: any[]) {
            const it = { offset: 0 };
            const shared = encoder.encode(it).slice();
            for (const decoded of viewless) decoded.decode(shared);
            for (const client of viewed) {
                client.state.decode(joinSlices(encoder.encodeView(client.view, it.offset, it)));
            }
            encoder.discardChanges();
        }

        function fullSync(encoder: Encoder, client: any) {
            const it = { offset: 0 };
            encoder.encodeAll(it);
            client.state.decode(joinSlices(encoder.encodeAllView(client.view, it.offset, it)));
            client.needFullEncode = false;
        }

        /** console.warn / console.error lines printed while `fn` runs. */
        function problems(fn: () => void): string[] {
            const lines: string[] = [];
            const warn = console.warn, error = console.error;
            console.warn = console.error = (...args: any[]) => { lines.push(args.map(String).join(" ")); };
            try { fn(); } finally { console.warn = warn; console.error = error; }
            return lines;
        }

        it("a client without a view receives no stream elements", () => {
            const state: StateT = new State();
            const encoder = getEncoder(state);

            const decoded: any = createInstanceFromReflection(state);
            decoded.decode(encoder.encodeAll());

            const e = mk(1);
            state.entities.add(e);
            state.entities.add(mk(2));

            const lines = problems(() => {
                state.tick = 1;
                patch(encoder, [decoded], []);
                e.x = 50;                       // a change to an element nobody holds
                state.entities.remove(e);
                state.tick = 2;
                patch(encoder, [decoded], []);
            });

            assert.strictEqual(decoded.tick, 2);
            assert.strictEqual(decoded.entities.length, 0);
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(encoder.hasChanges, false, "no view is owed anything");

            // neither does a full state
            const late: any = createInstanceFromReflection(state);
            late.decode(encoder.encodeAll());
            assert.strictEqual(late.entities.length, 0);
        });

        it("a viewless client next to a subscribed one stays consistent", () => {
            const state: StateT = new State();
            const encoder = getEncoder(state);

            const spectator: any = createInstanceFromReflection(state);
            spectator.decode(encoder.encodeAll());

            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));

            const player = createClientWithView(state);
            player.view.subscribe(state.entities);
            fullSync(encoder, player);

            const lines = problems(() => {
                patch(encoder, [spectator], [player]);
                es[1].x = 77;
                state.entities.remove(es[0]);
                state.entities.add(mk(3));
                patch(encoder, [spectator], [player]);
            });

            assert.deepStrictEqual(names(player.state), ["e1", "e2", "e3"]);
            assert.strictEqual(player.state.entities.toArray()[0].x, 77);
            assert.strictEqual(spectator.entities.length, 0);
            assert.deepStrictEqual(lines, []);
        });

        it("a view joining later is sent everything, through its own backlog", () => {
            const state: StateT = new State();
            state.entities.maxPerTick = 2;
            const encoder = getEncoder(state);

            const first = createClientWithView(state);
            first.view.subscribe(state.entities);
            for (let i = 0; i < 5; i++) state.entities.add(mk(i));
            for (let i = 0; i < 3; i++) encodeMultiple(encoder, state, [first]);
            assert.strictEqual(first.state.entities.length, 5);

            const late = createClientWithView(state);
            late.view.subscribe(state.entities);
            encodeMultiple(encoder, state, [first, late]);
            assert.strictEqual(late.state.entities.length, 2, "its own budget, from the start");
            encodeMultiple(encoder, state, [first, late]);
            encodeMultiple(encoder, state, [first, late]);
            assert.deepStrictEqual(names(late.state), names(first.state));
        });

        it("elements added before the Encoder existed reach a subscriber", () => {
            const state: StateT = new State();
            state.entities.add(mk(1));
            state.entities.add(mk(2));

            const encoder = getEncoder(state);
            const client = createClientWithView(state);
            client.view.subscribe(state.entities);

            encodeMultiple(encoder, state, [client]);
            assert.deepStrictEqual(names(client.state), ["e1", "e2"]);
        });

        it("view.add() of the state does not deliver the stream's elements", () => {
            const state: StateT = new State();
            const encoder = getEncoder(state);
            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));

            // a state no client has seen yet, and one that has been through a tick
            const early = createClientWithView(state);
            early.view.add(state);
            encodeMultiple(encoder, state, [early]);
            assert.strictEqual(early.state.entities.length, 0);
            assert.strictEqual(early.view.has(es[0]), false);

            const late = createClientWithView(state);
            late.view.add(state);
            encodeMultiple(encoder, state, [early, late]);
            assert.strictEqual(late.state.entities.length, 0);

            // adding the elements does
            early.view.add(es[0]);
            encodeMultiple(encoder, state, [early, late]);
            assert.deepStrictEqual(names(early.state), ["e0"]);

            state.entities.remove(es[0]);
            encodeMultiple(encoder, state, [early, late]);
            assert.strictEqual(early.state.entities.length, 0);
        });

        it("a patch that outgrows the buffer loses no element", () => {
            const state: StateT = new State();
            state.entities.maxPerTick = 200;
            const encoder = new Encoder(state, undefined, 64);

            const client = createClientWithView(state, new StateView(), encoder);
            client.view.subscribe(state.entities);
            fullSync(encoder, client);

            for (let i = 0; i < 150; i++) state.entities.add(mk(i));

            const sizeBefore = encoder.sharedBuffer.byteLength;
            const lines = problems(() => patch(encoder, [], [client]));
            assert.ok(encoder.sharedBuffer.byteLength > sizeBefore, "the patch did outgrow the buffer");
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.entities.length, 150);
            assert.strictEqual(encoder.hasChanges, false);
        });
    });

    it("two views with different per-view state see different orderings", () => {
        class Entity extends Schema {
            @type("number") id: number = 0;
        }
        class State extends Schema {
            // Single declaration-scope callback — each view drives its own
            // ordering by exposing per-client state on the view itself.
            @type({
                stream: Entity,
                priority: (view: any, el: Entity) =>
                    view.sortAscending ? -el.id : el.id,
            })
            entities = new StreamSchema<Entity>();
        }

        const state = new State();
        state.entities.maxPerTick = 2;
        const encoder = getEncoder(state);

        const clientA = createClientWithView(state);
        (clientA.view as any).sortAscending = false; // highest id first
        clientA.view.add(state);

        const clientB = createClientWithView(state);
        (clientB.view as any).sortAscending = true;  // lowest id first
        clientB.view.add(state);

        for (const id of [1, 2, 3, 4]) {
            const e = new Entity().assign({ id });
            state.entities.add(e);
            clientA.view.add(e);
            clientB.view.add(e);
        }

        encodeMultiple(encoder, state, [clientA, clientB]);

        // First tick: A sees [3, 4] (top 2 by desc id); B sees [1, 2].
        const idsA = clientA.state.entities.toArray().map((e) => e.id).sort((a, b) => a - b);
        const idsB = clientB.state.entities.toArray().map((e) => e.id).sort((a, b) => a - b);
        assert.deepStrictEqual(idsA, [3, 4]);
        assert.deepStrictEqual(idsB, [1, 2]);
    });

});
