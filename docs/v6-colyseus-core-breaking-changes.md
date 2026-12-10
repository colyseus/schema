# `@colyseus/core` on `@colyseus/schema` 6: what breaks

What `@colyseus/core` has to change before it can depend on `@colyseus/schema` 6.
This is the list for core only; the full list of v6 changes is in
[`CHANGELOG.md`](../CHANGELOG.md) under `6.0.0-alpha.0`.

## What was checked

| | |
|---|---|
| core | `colyseus/packages/core` at `31cb0dcc` (branch `fixed-timestep-patch-on-step`), which resolves `@colyseus/schema` **5.0.8** |
| schema | branch `v6-lean-layout` at `25435d6` plus the working tree of 2026-12-09 |
| Type check | `tsc` over `packages/core/src` with `@colyseus/schema` mapped to the v6 build. Clean on 5.0.8, 9 errors on v6. |
| Tests | core's tests in `bundles/colyseus/test`, run unmodified with every `@colyseus/schema` import redirected to another build (see [Reproducing](#reproducing)). |
| Reading | every `@colyseus/schema` import in `packages/core/src`, compared with the same call on both versions. |

Not audited: `@colyseus/sdk` and the other packages. The SDK breaks that
stopped core's tests are listed in [SDK breaks seen on the way](#sdk-breaks-seen-on-the-way).

## Summary

| # | Where in core | What happens on v6 | Kind |
|---|---|---|---|
| 1 | `RoomMessages.ts:177, 218, 296`, `Protocol.ts:109, 160` | `decode.stringCheck` is gone and `encode.string` writes different bytes: a string message type can no longer be told from a number | Throws at runtime; needs a protocol decision |
| 2 | `serializer/SchemaSerializer.ts:176, 224, 299, 386` | `encodeAllView` / `encodeView` / `encodeUnreliableView` return `[shared, view]`, not one buffer | Compile error; clients with a `StateView` get a broken frame |
| 3 | `serializer/SchemaSerializer.ts:168` | `root.changes.next` is a deprecated getter | Works today |
| 4 | `Rewind.ts:383` | `$values` holds number fields only, and an unset number is `0` | Works for required number fields |
| 5 | `package.json` | peer range `^5.0.8`; a 5.x client cannot join a v6 server | Release coordination |
| 6 | tests | three `UnreliableState` tests fail on any schema ≥ 5.0.12 | Not v6: the lockfile is old |
| 7 | room code, `Room.ts` (client leave) | a stream reaches a client only through `client.view` | No core code breaks; rooms that used a stream without views deliver nothing |

## 1. Message types: `decode.stringCheck` is removed and strings are framed differently

**Must fix. Needs a decision on the wire format of message frames.**

Core frames its own messages (`ROOM_DATA`, `ROOM_DATA_BYTES`, requests,
`ERROR`) with the schema's `encode.string` / `encode.number`, and tells a
string message type from a numeric one with `decode.stringCheck`:

```ts
// RoomMessages.ts:177 (same at 218 and 296)
const messageType = (decode.stringCheck(buffer, it))
  ? decode.string(buffer, it)
  : decode.number(buffer, it);
```

On v6 this throws `TypeError: decode.stringCheck is not a function` on the
first message a client sends (seen in `DevMode.test.ts` and six `input/*`
tests).

Adding the function back is not enough, because the bytes changed. v5 wrote
strings with a msgpack header; v6 writes `uvarint(length)` then UTF-8:

| Value | 5.0.8 | v6 |
|---|---|---|
| `encode.string("move")` | `a4 6d 6f 76 65` | `04 6d 6f 76 65` |
| `encode.string` of 40 × `"x"` | `d9 28 78 …` | `28 78 …` |
| `encode.number(4)` | `04` | `04` |

The v6 string `"move"` starts with the same byte as the number 4, so the
first byte no longer says which one follows.

`encode.number` is unchanged except for integers from 2^31 to 2^32−1, which
are now `0xce` + uint32 instead of a float. Both versions read both forms.

Sites that write these frames: `Protocol.ts:160` (string type), `:163`
(number type), `:109` (the `ERROR` message string). The SDK mirrors all of
them (`sdk/src/Room.ts:283, 373, 443, 466, 646, 674`).

Two ways to fix it:

- **Keep message frames as they are on the wire.** Move the msgpack-style
  string writer, reader and `stringCheck` from 5.x's `encoding/` into
  `@colyseus/shared-types`, and use them in core and the SDK
  instead of the schema's helpers. Message frames stay byte-identical, so the
  other-language SDKs only have to port the state decoder. **Recommended.**
- **Change the frame.** Add a discriminator (a flag byte, or the low bit of a
  varint) before the message type. Every SDK has to change its message
  framing as well as its state decoder.

## 2. View encodes return a pair

**Must fix.**

```ts
// v5
encodeView(view, sharedOffset, it): Uint8Array
// v6
encodeView(view, sharedOffset, it): [shared: Uint8Array, view: Uint8Array]
```

The same holds for `encodeAllView` and `encodeUnreliableView`. `shared` starts
at offset 0, so it includes the protocol byte core wrote there. `encode`,
`encodeAll` and `encodeUnreliable` still return one `Uint8Array`.

`Encoder.concat(parts)` joins a pair into one new buffer. `Decoder.decode`
accepts either form.

What it does to `SchemaSerializer.ts` today:

| Line | Code | Effect on v6 |
|---|---|---|
| 176–184 | `getFullState`: `encodeAllView(…)` then `buildTimedFrame(body, …)` | The pair reaches `body.subarray(1)`: throws for a client with a view. Without `timing` the pair is returned as the full state. |
| 224 | `sendClientFrame(client, this.encoder.encodeView(…))` | `client.raw()` receives an array |
| 299 | `encodedView = … this.encoder.encodeView(…)` | Same, and the pair is what `encodedViews` caches |
| 386 | `encodedView = … this.encoder.encodeUnreliableView(…)` | `client.rawUnreliable()` receives an array (`UnreliableState.test.ts`, "emits a @view + @unreliable field only to the views that can see it", fails) |

The smallest fix is `Encoder.concat(...)` at the four sites. It costs one
copy per view per tick, which the TIMED path already pays in
`buildTimedFrame`. Sending the two parts without a copy means changing
`Client.raw` and each transport to take a list of buffers.

`Serializer.getFullState`'s declared return type (`Uint8Array`) stays valid
once the pair is joined.

## 3. `root.changes.next`

**Works today; will break when the getter is removed.**

```ts
// SchemaSerializer.ts:168
if (this.needFullEncode || this.encoder.root.changes.next !== undefined) {
```

The change queue is no longer a linked list. `next` remains as a deprecated
getter so this line keeps working. Replace it with
`this.encoder.root.changes.size !== 0`.

`encoder.hasChanges` is not the same test: on v6 it is also true while a
stream still has a backlog to send.

## 4. `$values` in `Rewind.ts`

**Works for the fields Rewind supports. The comments and two edge cases are out of date.**

`Rewind` reads tracked fields straight from `entity[$values][fieldIndex]`
(`Rewind.ts:383`). On v6:

- `$values` holds the **number fields** only (`number`, `int*`, `uint*`,
  `float*`, `t.quantized()`), still at their field index. Everything else
  moved to `$slots`. A class that mixes numbers with other fields can have
  two separate arrays; a class with few numbers keeps one array under both
  symbols.
- An **unset number is `0`**, not `undefined`. A history that starts before
  the field was first written now starts at 0.
- A number declared **`.optional()`** lives in `$slots`. Reading it from
  `$values` is right only in a class that keeps one array under both symbols.
- A class with **no required number field has no `$values`** at all.
  `h.record(now, undefined)` would then throw.

Example, `schema({ name: t.string(), x: t.number(), y: t.number(), hp: t.number().optional() })`
with `x = 1.5`, `hp = 7`:

| | 5.x | v6 |
|---|---|---|
| `$values` | `["a", 1.5, undefined, 7]` | `[0, 1.5, 0]` |
| `$slots` | n/a | `["a", undefined, undefined, 7]` |

`Rewind.test.ts` passes on v6 (15 of 15): its tracked fields are required
numbers. To do: reject optional and non-number fields in `resolveFields`, and
update the "dense `$values`" comments at `Rewind.ts:10, 29, 59, 80`.

## 5. Releasing

- **Peer dependency.** `packages/core/package.json` declares
  `"@colyseus/schema": "^5.0.8"` (peer and dev). It becomes `^6.0.0`.
- **No mixed versions.** Wire format 6 is not readable by a 5.x decoder; a
  5.x client fails at the reflection handshake. Server and SDK have to be
  released together, and the other-language SDKs need the new decoder
  (`SPEC.md` ends with a porting checklist).
- **Handshake bytes pass through.** `Reflection.encode` output now starts
  with a version byte (`06`). Core only forwards it (`SchemaSerializer.handshake`,
  `input/RoomInput.ts:156`), so nothing changes in core.

## 6. Three tests that fail before v6

Core's lockfile resolves schema 5.0.8. Since **5.0.12**, an `@unreliable`
field's first value ships on the reliable channel with its instance's ADD.
Three tests in `UnreliableState.test.ts` assert the old behaviour and fail on
5.0.40 as well as on v6:

- "a full state sync carries @unreliable values, but a mid-session ADD does not"
- "a datagram that overtakes its entity's ADD is skipped, not applied"
- "a faster unreliable cadence costs one report per flush before the ADD ships"

When they are rewritten: an unset number on v6 reads `0`, so the
`assert.strictEqual(x, undefined)` lines (`:352`, `:381`) need `0` either way.

## 7. Streams are per view

**Nothing in core fails to compile or throws. Rooms that relied on the old behaviour stop delivering stream entries.**

On 5.x a stream (`t.stream()`, `.stream()` collections) was also sent to every
client while the room had no `StateView`. v6 removes that: entries go out only
in `encodeView`, to views that called `view.subscribe(stream)` or
`view.add(entry)`. `encode()` and `encodeAll()` carry none.

What this means for core:

- **A client without `client.view` gets no stream entries.** A state with a
  stream has `context.hasFilters === true`, so `applyPatches` already takes the
  per-client path, and such a client receives the shared slice only
  (`SchemaSerializer.ts:293`). Room code needs, in `onJoin`:

  ```ts
  client.view = new StateView();
  client.view.subscribe(this.state.enemies);
  ```

  To decide: whether core should warn when a state has a stream and a joined
  client has no view. Subscribing every client to every stream automatically
  is not an option for per-player streams (an inbox under a map entry).
- **Idle ticks are handled.** `encoder.hasChanges` is true while any live view
  still has a backlog, so `applyPatches` reaches `encodeView` on ticks where
  nothing else changed.
- **Dispose the view when a client leaves for good.** Core never calls
  `client.view.dispose()` (`Room.ts:2049` only hands the view over on
  reconnection). A view that is not disposed keeps its backlog until it is
  garbage-collected, and `encoder.hasChanges` stays true for as long: the room
  encodes a patch every tick for a client that is gone.
- **Reconnection works with the handed-over view.** Its full state
  (`encodeAllView`) carries every entry the view was sent, and the backlog goes
  on from where it was.

## Checked and unaffected

These are used by core and behave the same on v6:

- `state[$changes]?.root` and `root.nextUniqueId` (`utils/DevMode.ts:73, 127`),
  `JSON.stringify(state)` and `state.restore()`. An unset number is still left
  out of the JSON.
- The schema detection in the `state` setter (`Room.ts:486–490`).
- `new Encoder(state)`, `encoder.context.hasFilters`, `context.schemas`,
  `Metadata.hasUnreliableAtIndex`, `$numFields`, `Encoder.BUFFER_SIZE`
  (still 16384), `encoder.sharedBuffer`, `hasChanges`, `hasUnreliableChanges`,
  `discardChanges`, `discardUnreliableChanges`, `view.changes.size`,
  `dumpChanges`, `Reflection.encode(encoder)`.
- `encode.utf8Write`, `encode.uint16`, `encode.uint32`, `decode.uint16`,
  `decode.uint32`, `decode.number`.
- `schema()` / `t` in `rooms/RelayRoom.ts`, `InputDecoder` from
  `@colyseus/schema/input`.

Core never writes `array[i] = value` on a state array, so the v6 rule that
index writes are not tracked does not touch core itself. It does apply to
room code written by users.

## SDK breaks seen on the way

Not an audit of the SDK: these are the ones that stopped core's tests.

- `sdk/src/Room.ts:542` assigns `decoder.root.callbacks = {}`. On v6
  `callbacks` is a table with methods, and the next `clearRefs()` throws
  `this.callbacks.clear is not a function` (14 `input/*` failures, 2 in
  `DevMode.test.ts`). Call `decoder.root.callbacks.clear()` instead.
- `sdk/src/Room.ts:674` uses `decode.stringCheck`; `:283, 373, 443, 466, 646`
  use `encode.string` / `decode.string` for message frames. See section 1.
- `sdk/src/core/schema-reflect.ts`, `sdk/src/predict/Predictor.ts` and
  `sdk/src/input/` rely on `$values` being "every field, by index" (found by
  search, not read through). See section 4.

## Test results

Core's tests, unmodified, against three schema builds:

| Suite (`bundles/colyseus/test`) | 5.0.8 | 5.0.40 | v6 |
|---|---|---|---|
| `Rewind.test.ts` | 15 pass | 15 pass | 15 pass |
| `DevMode.test.ts` | 17 pass | 17 pass | 15 pass, 4 failures (sections 1 and SDK) |
| `UnreliableState.test.ts` | 21 pass | 18 pass, 3 fail (section 6) | 17 pass, 4 fail (section 6, plus section 2) |
| `input/*.test.ts` | 72 pass | 72 pass | 52 pass, 26 failures (sections 1 and SDK) |
| `Room.test.ts` | 5 pass, 1 fail | not run | 5 pass, 1 fail (same test) |

Failure counts on v6 include mocha's "done() called multiple times" reports
that follow an uncaught error. The other suites were not run. Because
sections 1 and SDK stop a test at the first message or disconnect, later
breaks in the same tests would not have shown.

## Reproducing

Nothing in the colyseus repository has to change. Save this as `redirect.mjs`
anywhere:

```js
// Send every `@colyseus/schema` import to another build.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const root = process.env.SCHEMA_BUILD; // e.g. "C:/…/schema/build/"
const esm = { "@colyseus/schema": "index.mjs", "@colyseus/schema/input": "input/index.mjs" };
const cjs = { "@colyseus/schema": "index.cjs", "@colyseus/schema/input": "input/index.cjs" };
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in esm) {
            const table = context.conditions?.includes("require") ? cjs : esm;
            return { url: pathToFileURL(root + table[specifier]).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
```

Then, after `npm run build` in the schema repository:

```sh
cd colyseus/bundles/colyseus
SCHEMA_BUILD="/abs/path/to/schema/build/" \
NODE_OPTIONS="--import file:///abs/path/to/redirect.mjs" \
COLYSEUS_SEAT_RESERVATION_TIME=0.3 COLYSEUS_PRESENCE_SHORT_TIMEOUT=300 \
npx mocha test/UnreliableState.test.ts --exit --timeout 15000
```

The tests load `packages/core/build` and `packages/sdk/build`, so they
exercise the built packages, not `src`.

For the type check, a `tsconfig.json` that extends the colyseus root config,
includes `packages/core/src/**/*.ts` and adds:

```json
"paths": {
  "@colyseus/schema": ["/abs/path/to/schema/build/index.d.ts"],
  "@colyseus/schema/input": ["/abs/path/to/schema/build/input/index.d.ts"]
}
```
