import * as assert from "assert";
import { Encoder, StateView, schema, t, SchemaType } from "../src";
import { createClientWithView, getEncoder, joinSlices } from "./Schema";

/**
 * What a StateView does with a stream beyond queueing and delivering:
 * `@view(tag)` fields of the elements, leaving a stream, adding an element
 * twice, `clear()`, and elements a stream shares with another parent.
 */
describe("StateView: streams", () => {
    const Entity = schema({ x: t.number(), name: t.string() }, "SVEntity");
    const State = schema({ tick: t.number(), entities: t.stream(Entity) }, "SVState");
    type EntityT = SchemaType<typeof Entity>;

    const mk = (x: number): EntityT => new Entity().assign({ x, name: "e" + x });
    const names = (stream: any) => stream.toArray().map((e: any) => e.name);

    function fullSync(encoder: Encoder, client: any) {
        const it = { offset: 0 };
        encoder.encodeAll(it);
        client.state.decode(joinSlices(encoder.encodeAllView(client.view, it.offset, it)));
        client.needFullEncode = false;
    }

    /** One patch for each client; returns the size of each view slice. */
    function patch(encoder: Encoder, ...clients: any[]): number[] {
        const it = { offset: 0 };
        encoder.encode(it);
        const sharedOffset = it.offset;
        const sizes = clients.map((client) => {
            const slices = encoder.encodeView(client.view, sharedOffset, it);
            client.state.decode(joinSlices(slices));
            return slices[1].byteLength;
        });
        encoder.discardChanges();
        return sizes;
    }

    function join(state: any, encoder: Encoder, view = new StateView()) {
        const client: any = createClientWithView(state, view, encoder);
        fullSync(encoder, client);
        return client;
    }

    /** console.warn / console.error lines printed while `fn` runs. */
    function problems(fn: () => void): string[] {
        const lines: string[] = [];
        const warn = console.warn, error = console.error;
        console.warn = console.error = (...args: any[]) => { lines.push(args.map(String).join(" ")); };
        try { fn(); } finally { console.warn = warn; console.error = error; }
        return lines;
    }

    describe("@view(tag) fields of an element", () => {
        const Card = schema({
            x: t.number(),
            secret: t.string().view(1),
            other: t.string().view(2),
            mine: t.string().view(),
        }, "SVCard");
        const Table = schema({ cards: t.stream(Card) }, "SVTable");
        const card = (x: number) => new Card().assign({ x, secret: "s" + x, other: "o" + x, mine: "m" + x });
        const first = (client: any) => client.state.cards.toArray()[0];

        it("a subscriber without the tag is not sent them", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            client.view.subscribe(state.cards);

            const c = card(1);
            state.cards.add(c);
            patch(encoder, client);

            assert.strictEqual(first(client).x, 1);
            assert.strictEqual(first(client).mine, "m1", "@view() fields follow the element");
            assert.strictEqual(first(client).secret, undefined);
            assert.strictEqual(first(client).other, undefined);

            c.secret = "changed";
            c.x = 2;
            patch(encoder, client);
            assert.strictEqual(first(client).x, 2);
            assert.strictEqual(first(client).secret, undefined);
        });

        it("nor when the element is delivered ticks after it was added", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            state.cards.maxPerTick = 1;
            const client = join(state, encoder);
            client.view.subscribe(state.cards);

            state.cards.add(card(1));
            state.cards.add(card(2));
            patch(encoder, client);
            patch(encoder, client);

            const got = client.state.cards.toArray();
            assert.deepStrictEqual(got.map((c: any) => c.x), [1, 2]);
            assert.deepStrictEqual(got.map((c: any) => c.secret), [undefined, undefined]);
            assert.deepStrictEqual(got.map((c: any) => c.mine), ["m1", "m2"]);
        });

        it("each view of the same tick gets its own tags' fields", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const plain = join(state, encoder);
            const tagged = join(state, encoder);
            plain.view.subscribe(state.cards);
            tagged.view.subscribe(state.cards);

            const c = card(1);
            state.cards.add(c);
            tagged.view.add(c, 1);
            patch(encoder, plain, tagged);

            assert.strictEqual(first(plain).secret, undefined);
            assert.strictEqual(first(tagged).secret, "s1");
            assert.strictEqual(first(tagged).other, undefined, "a tag the view was not given");
            assert.strictEqual(first(tagged).x, 1);

            // the other order: the tagged view is encoded first
            const c2 = card(2);
            state.cards.add(c2);
            tagged.view.add(c2, 1);
            patch(encoder, tagged, plain);
            assert.strictEqual(plain.state.cards.toArray()[1].secret, undefined);
            assert.strictEqual(tagged.state.cards.toArray()[1].secret, "s2");
        });

        it("add(element, tag) before delivery: the element arrives with the tag's fields", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            state.cards.maxPerTick = 1;
            const client = join(state, encoder);

            const c1 = card(1), c2 = card(2);
            state.cards.add(c1);
            state.cards.add(c2);
            client.view.add(c1);
            client.view.add(c2, 1);
            patch(encoder, client);
            assert.strictEqual(client.state.cards.length, 1);
            patch(encoder, client);

            const got = client.state.cards.toArray();
            assert.strictEqual(got[0].secret, undefined);
            assert.strictEqual(got[1].secret, "s2");
            assert.ok(client.view.hasTag(c2, 1));

            c2.secret = "next";
            patch(encoder, client);
            assert.strictEqual(client.state.cards.toArray()[1].secret, "next");
        });

        it("add(element, tag) after delivery sends the tag's fields only", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            client.view.subscribe(state.cards);

            const c = card(1);
            state.cards.add(c);
            patch(encoder, client);
            assert.strictEqual(first(client).secret, undefined);

            let adds = 0;
            client.$(client.state).cards.onAdd(() => { adds++; }, false);
            client.view.add(c, 1);
            patch(encoder, client);
            assert.strictEqual(first(client).secret, "s1");
            assert.strictEqual(first(client).other, undefined);
            assert.strictEqual(adds, 0, "the element is not added again");
            assert.strictEqual(client.state.cards.length, 1);
        });

        it("remove(element, tag) takes the tag's fields away and keeps the element", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);

            const c = card(1);
            state.cards.add(c);
            client.view.add(c, 1);
            patch(encoder, client);
            assert.strictEqual(first(client).secret, "s1");

            client.view.remove(c, 1);
            patch(encoder, client);
            assert.strictEqual(client.state.cards.length, 1);
            assert.strictEqual(first(client).secret, undefined);
            assert.strictEqual(first(client).x, 1);

            c.secret = "later";
            c.x = 5;
            patch(encoder, client);
            assert.strictEqual(first(client).secret, undefined);
            assert.strictEqual(first(client).x, 5);
        });

        it("remove(element, tag) while the element is still queued", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);

            const c = card(1);
            state.cards.add(c);
            client.view.add(c, 1);
            client.view.remove(c, 1);
            const lines = problems(() => patch(encoder, client));

            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.cards.length, 1, "the element itself stays queued");
            assert.strictEqual(first(client).secret, undefined);
        });

        it("add(element, tag) and remove(element) in one tick", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const c = card(1);
            state.cards.add(c);
            client.view.add(c);
            patch(encoder, client);

            client.view.add(c, 1);
            client.view.remove(c);
            const lines = problems(() => {
                patch(encoder, client);
                c.secret = "later";
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.cards.length, 0);

            client.view.add(c);
            patch(encoder, client);
            assert.strictEqual(first(client).x, 1);
            assert.strictEqual(first(client).secret, undefined, "remove() dropped the tag");
        });

        it("a full state for the view carries the fields its tags allow", () => {
            const state: any = new Table();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            client.view.subscribe(state.cards);

            const c1 = card(1), c2 = card(2);
            state.cards.add(c1);
            state.cards.add(c2);
            client.view.add(c2, 1);
            patch(encoder, client);

            const rejoined: any = createClientWithView(state, client.view, encoder);
            fullSync(encoder, rejoined);
            const got = rejoined.state.cards.toArray();
            assert.deepStrictEqual(got.map((c: any) => c.secret), [undefined, "s2"]);
            assert.deepStrictEqual(got.map((c: any) => c.mine), ["m1", "m2"]);
        });

        it("a child behind a tagged field follows the tag", () => {
            const Stats = schema({ hp: t.number() }, "SVStats");
            const Unit = schema({ x: t.number(), stats: t.ref(Stats).view(1) }, "SVUnit");
            const Army = schema({ units: t.stream(Unit) }, "SVArmy");
            const unit = (x: number) => new Unit().assign({ x, stats: new Stats().assign({ hp: x * 10 }) });

            const state: any = new Army();
            const encoder = getEncoder(state);
            const plain = join(state, encoder);
            const tagged = join(state, encoder);
            plain.view.subscribe(state.units);

            const u = unit(1);
            state.units.add(u);
            tagged.view.add(u, 1);
            const lines = problems(() => {
                patch(encoder, plain, tagged);
                u.stats.hp = 99;
                patch(encoder, plain, tagged);
            });

            assert.deepStrictEqual(lines, []);
            assert.strictEqual(plain.state.units.toArray()[0].x, 1);
            assert.strictEqual(plain.state.units.toArray()[0].stats, undefined);
            assert.strictEqual(tagged.state.units.toArray()[0].stats.hp, 99);
        });
    });

    describe("leaving a stream", () => {
        it("unsubscribe() hides the elements: later changes send nothing", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));
            client.view.subscribe(state.entities);
            patch(encoder, client);
            assert.strictEqual(client.state.entities.length, 3);

            client.view.unsubscribe(state.entities);
            patch(encoder, client);
            assert.strictEqual(client.state.entities.length, 0);
            assert.strictEqual(client.view.has(es[0]), false);

            let sizes: number[] = [];
            const lines = problems(() => {
                es[0].x = 50;
                state.entities.add(mk(3));
                sizes = patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.deepStrictEqual(sizes, [0]);
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("subscribing again delivers the elements with their current state", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));
            client.view.subscribe(state.entities);
            patch(encoder, client);

            client.view.unsubscribe(state.entities);
            patch(encoder, client);
            es[1].x = 77;
            state.entities.remove(es[2]);
            patch(encoder, client);

            client.view.subscribe(state.entities);
            const lines = problems(() => patch(encoder, client));
            assert.deepStrictEqual(lines, []);
            assert.deepStrictEqual(client.state.entities.toArray().map((e: any) => e.x), [0, 77]);

            es[0].x = 5;
            patch(encoder, client);
            assert.strictEqual(client.state.entities.toArray()[0].x, 5);
        });

        it("unsubscribe() drops the view's priority callback", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            state.entities.maxPerTick = 1;
            const client = join(state, encoder);
            [0, 1, 2].forEach((i) => state.entities.add(mk(i)));

            client.view.subscribe(state.entities, (e: EntityT) => e.x); // highest x first
            client.view.unsubscribe(state.entities);
            client.view.subscribe(state.entities);
            patch(encoder, client);
            assert.deepStrictEqual(names(client.state.entities), ["e0"], "insertion order");
        });

        it("remove(stream) ends the subscription too", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));
            client.view.subscribe(state.entities);
            patch(encoder, client);

            client.view.remove(state.entities);
            const lines = problems(() => {
                patch(encoder, client);
                state.entities.add(mk(9));
                es[1].x = 123;
                patch(encoder, client);
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.entities.length, 0);
            assert.strictEqual(encoder.hasChanges, false);

            client.view.subscribe(state.entities);
            patch(encoder, client);
            assert.deepStrictEqual(names(client.state.entities), ["e0", "e1", "e2", "e9"]);
            assert.strictEqual(client.state.entities.toArray()[1].x, 123);
        });

        it("remove(element) and add(element) again", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const e = mk(1);
            state.entities.add(e);
            client.view.add(e);
            patch(encoder, client);

            client.view.remove(e);
            patch(encoder, client);
            assert.strictEqual(client.state.entities.length, 0);
            e.x = 8;
            assert.deepStrictEqual(problems(() => patch(encoder, client)), []);

            client.view.add(e);
            patch(encoder, client);
            assert.deepStrictEqual(client.state.entities.toArray().map((el: any) => el.x), [8]);
        });

        it("one view leaving does not touch another", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const a = join(state, encoder), b = join(state, encoder);
            const es = [0, 1].map(mk);
            es.forEach((e) => state.entities.add(e));
            a.view.subscribe(state.entities);
            b.view.subscribe(state.entities);
            patch(encoder, a, b);

            a.view.unsubscribe(state.entities);
            es[0].x = 40;
            state.entities.add(mk(2));
            assert.deepStrictEqual(problems(() => patch(encoder, a, b)), []);
            assert.strictEqual(a.state.entities.length, 0);
            assert.deepStrictEqual(b.state.entities.toArray().map((e: any) => e.x), [40, 1, 2]);
        });
    });

    describe("a stream under an object the view stops seeing", () => {
        const Mail = schema({ text: t.string() }, "SVMail");
        const Player = schema({ name: t.string(), inbox: t.stream(Mail) }, "SVPlayer");
        const World = schema({ players: t.map(Player).view() }, "SVWorld");
        const mail = (text: string) => new Mail().assign({ text });

        it("remove(owner) ends the stream for the view; a later entry does not bring the owner back", () => {
            const state: any = new World();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const p = new Player().assign({ name: "p" });
            state.players.set("p", p);
            client.view.add(p);
            client.view.subscribe(p.inbox);
            p.inbox.add(mail("one"));
            patch(encoder, client);
            assert.deepStrictEqual(client.state.players.get("p").inbox.toArray().map((m: any) => m.text), ["one"]);

            client.view.remove(p);
            patch(encoder, client);
            assert.strictEqual(client.state.players.size, 0);

            const lines = problems(() => {
                p.inbox.add(mail("two"));
                patch(encoder, client);
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.players.size, 0, "the owner stays hidden");
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("unsubscribing the collection that holds the owner ends it too", () => {
            const state: any = new World();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const p = new Player().assign({ name: "p" });
            state.players.set("p", p);
            client.view.subscribe(state.players);
            client.view.subscribe(p.inbox);
            p.inbox.add(mail("one"));
            patch(encoder, client);
            assert.strictEqual(client.state.players.get("p").inbox.length, 1);

            client.view.unsubscribe(state.players);
            const lines = problems(() => {
                patch(encoder, client);
                p.inbox.add(mail("two"));
                p.name = "renamed";
                patch(encoder, client);
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.players.size, 0);
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("adding the owner back and subscribing again delivers the whole stream", () => {
            const state: any = new World();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const p = new Player().assign({ name: "p" });
            state.players.set("p", p);
            client.view.add(p);
            client.view.subscribe(p.inbox);
            p.inbox.add(mail("one"));
            patch(encoder, client);

            client.view.remove(p);
            patch(encoder, client);
            p.inbox.add(mail("two"));
            patch(encoder, client);

            client.view.add(p);
            client.view.subscribe(p.inbox);
            assert.deepStrictEqual(problems(() => patch(encoder, client)), []);
            assert.deepStrictEqual(client.state.players.get("p").inbox.toArray().map((m: any) => m.text), ["one", "two"]);
        });
    });

    describe("adding an element twice", () => {
        it("a delivered element is not sent again", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const e = mk(1);
            state.entities.add(e);
            let adds = 0;
            client.$(client.state).entities.onAdd(() => { adds++; });

            const sizes: number[] = [];
            for (let i = 0; i < 4; i++) {
                client.view.add(e);
                sizes.push(patch(encoder, client)[0]);
            }
            assert.ok(sizes[0] > 0);
            assert.deepStrictEqual(sizes.slice(1), [0, 0, 0]);
            assert.strictEqual(adds, 1);
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("nor does it take the budget of the elements still waiting", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            state.entities.maxPerTick = 1;
            state.entities.priority = (_view: any, e: EntityT) => -e.x; // lowest x first
            const client = join(state, encoder);
            const near = mk(0), far = mk(100);
            state.entities.add(near);
            client.view.add(near);
            patch(encoder, client);

            state.entities.add(far);
            client.view.add(far);
            client.view.add(near);
            patch(encoder, client);
            assert.deepStrictEqual(names(client.state.entities), ["e0", "e100"]);
        });

        it("subscribe() after per-element adds queues only what was not sent", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            state.entities.maxPerTick = 1;
            const client = join(state, encoder);
            const es = [0, 1].map(mk);
            es.forEach((e) => state.entities.add(e));
            client.view.add(es[0]);
            patch(encoder, client);

            let adds = 0;
            client.$(client.state).entities.onAdd(() => { adds++; }, false);
            client.view.subscribe(state.entities);
            patch(encoder, client);
            assert.deepStrictEqual(names(client.state.entities), ["e0", "e1"]);
            assert.strictEqual(adds, 1);
        });
    });

    describe("iterable view", () => {
        it("clear() drops the elements still queued", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            state.entities.maxPerTick = 1;
            const client = join(state, encoder, new StateView(true));
            const es = [0, 1, 2].map(mk);
            es.forEach((e) => state.entities.add(e));
            es.forEach((e) => client.view.add(e));
            assert.strictEqual(client.view.items.length, 3, "listed when added, delivered or not");
            patch(encoder, client);
            assert.strictEqual(client.state.entities.length, 1);

            client.view.clear();
            for (let i = 0; i < 4; i++) patch(encoder, client);
            assert.strictEqual(client.state.entities.length, 0);
            assert.strictEqual(client.view.items.length, 0);
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("items lists an element once, and not the ones a subscription delivers", () => {
            const state: any = new State();
            const encoder = getEncoder(state);
            const client = join(state, encoder, new StateView(true));
            const e = mk(1);
            state.entities.add(e);
            client.view.add(e);
            client.view.add(e);
            patch(encoder, client);
            client.view.add(e);
            assert.strictEqual(client.view.items.length, 1);
            client.view.remove(e);
            assert.strictEqual(client.view.items.length, 0);

            const other = join(state, encoder, new StateView(true));
            other.view.subscribe(state.entities);
            patch(encoder, client, other);
            assert.strictEqual(other.state.entities.length, 1);
            assert.strictEqual(other.view.items.length, 0);
        });
    });

    describe("an element with more than one parent", () => {
        const Item = schema({ x: t.number() }, "SVItem");

        it("add(element) / remove(element) on a streamed map entry held under two keys", () => {
            const Bag = schema({ items: t.map(Item).stream() }, "SVBag");
            const state: any = new Bag();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const item = new Item().assign({ x: 1 });
            state.items.set("a", item);
            state.items.set("b", item);

            client.view.add(item);
            patch(encoder, client);
            assert.deepStrictEqual(Array.from(client.state.items.keys()).sort(), ["a", "b"]);
            assert.strictEqual(client.state.items.get("a"), client.state.items.get("b"));

            client.view.remove(item);
            const lines = problems(() => {
                patch(encoder, client);
                item.x = 2;
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.items.size, 0);
        });

        it("add(element) finds the key that is left after the other was deleted", () => {
            const Bag = schema({ items: t.map(Item).stream() }, "SVBag2");
            const state: any = new Bag();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const item = new Item().assign({ x: 1 });
            state.items.set("a", item);
            state.items.set("b", item);
            state.items.delete("b");

            client.view.add(item);
            const lines = problems(() => {
                patch(encoder, client);
                item.x = 2;
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.deepStrictEqual(Array.from(client.state.items.keys()), ["a"]);
            assert.strictEqual(client.state.items.get("a").x, 2);
            assert.strictEqual(encoder.hasChanges, false);
        });

        it("a stream entry also held by a @view() map: the subscriber gets the stream entry only", () => {
            const Both = schema({ s: t.stream(Item), m: t.map(Item).view() }, "SVBoth");
            for (const mapFirst of [false, true]) {
                const state: any = new Both();
                const encoder = getEncoder(state);
                const client = join(state, encoder);
                const item = new Item().assign({ x: 1 });
                if (mapFirst) { state.m.set("k", item); state.s.add(item); }
                else { state.s.add(item); state.m.set("k", item); }

                client.view.subscribe(state.s);
                const lines = problems(() => {
                    patch(encoder, client);
                    item.x = 2;
                    patch(encoder, client);
                });
                assert.deepStrictEqual(lines, []);
                assert.strictEqual(client.state.s.toArray()[0].x, 2);
                assert.strictEqual(client.state.m?.size ?? 0, 0, "the map was never added to the view");

                client.view.unsubscribe(state.s);
                assert.deepStrictEqual(problems(() => {
                    patch(encoder, client);
                    item.x = 3;
                    patch(encoder, client);
                }), []);
                assert.strictEqual(client.state.s.length, 0);
            }
        });

        it("an element held by two streams reaches a subscriber of the second one there", () => {
            const Two = schema({ a: t.stream(Item), b: t.stream(Item) }, "SVTwoStreams");
            const state: any = new Two();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const item = new Item().assign({ x: 1 });
            state.a.add(item);
            state.b.add(item);

            client.view.subscribe(state.b);
            const lines = problems(() => {
                patch(encoder, client);
                item.x = 2;
                patch(encoder, client);
            });
            assert.deepStrictEqual(lines, []);
            assert.strictEqual(client.state.b.length, 1);
            assert.strictEqual(client.state.b.toArray()[0].x, 2);
            assert.strictEqual(client.state.a.length, 0, "not subscribed to the first");

            client.view.unsubscribe(state.b);
            patch(encoder, client);
            assert.strictEqual(client.state.b.length, 0);
        });

        it("add(element) delivers it in every stream holding it", () => {
            const Two = schema({ a: t.stream(Item), b: t.stream(Item) }, "SVTwoStreams2");
            const state: any = new Two();
            const encoder = getEncoder(state);
            const client = join(state, encoder);
            const item = new Item().assign({ x: 1 });
            state.a.add(item);
            state.b.add(item);

            client.view.add(item);
            patch(encoder, client);
            assert.strictEqual(client.state.a.length, 1);
            assert.strictEqual(client.state.b.length, 1);
            assert.strictEqual(client.state.a.toArray()[0], client.state.b.toArray()[0]);

            client.view.remove(item);
            patch(encoder, client);
            assert.strictEqual(client.state.a.length, 0);
            assert.strictEqual(client.state.b.length, 0);
        });
    });

    it("restore() rebuilds a stream from its JSON", () => {
        const state: any = new State();
        state.entities.add(mk(1));
        state.entities.add(mk(2));
        const json = JSON.parse(JSON.stringify(state.toJSON()));

        const restored: any = new State().restore(json);
        assert.deepStrictEqual(names(restored.entities), ["e1", "e2"]);

        const encoder = getEncoder(restored);
        const client = join(restored, encoder);
        client.view.subscribe(restored.entities);
        patch(encoder, client);
        assert.deepStrictEqual(names(client.state.entities), ["e1", "e2"]);
    });
});
