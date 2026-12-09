import { ARRAY_OP, KEYED_OP, KEYED_OP_CODE, KIND_ARRAY, KIND_MAP, KIND_SCHEMA, OPERATION, REF_HAS_BODY, REF_HAS_TYPE } from "../encoding/spec.js";
import type { Iterator } from "../encoding/decode.js";
import { encode, float32, float64, int8, int16, int32, int64, uint64 } from "../encoding/encode.js";
import { uvarint, writeMask64, writeStoredNumber, writeString, endChunk } from "../encoding/varint.js";
import { $elements, $childType, $getByIndex, $keyType } from "../types/symbols.js";
import { Metadata } from "../Metadata.js";
import { isQuantizedType, makeQuantizedEncoder, quantize, type QuantizeDescriptor } from "../types/quantize.js";
import { HAS_OPS, IS_FILTERED, type ChangeTree, refTreeOf, refIdOf, viewTreeOf } from "./ChangeTree.js";
import { ACCESS_DIRECT, ACCESS_NUMBER, ACCESS_SLOT, NUM_DYNAMIC, NUM_FLOAT32, NUM_FLOAT64, NUM_INT8, NUM_INT16, NUM_INT32, NUM_INT64, NUM_QUANTIZED, NUM_UINT64, fieldOf, hasNumber, type EncodeDescriptor } from "./EncodeDescriptor.js";
import type { StateView } from "./StateView.js";
import { SNAPSHOT } from "./StateView.js";
import type { TypeContext } from "../types/TypeContext.js";
import type { ArrayLog } from "./ArrayLog.js";
import type { KeyedRecorder } from "./KeyedRecorder.js";
import type { RefTable } from "../RefTable.js";
import { isEdgeLive } from "./changeTree/parentChain.js";

export const MODE_SNAPSHOT = 0;
export const MODE_PATCH = 1;
export const MODE_DRAIN = 2;
/** Stream broadcast pass: element bodies inline from the live structure, `@unreliable` fields excluded. */
export const MODE_STREAM = 3;

// module constants keep the hot path off the enum object
const OP_ADD = OPERATION.ADD;
const OP_DELETE = OPERATION.DELETE;

// canInline() results
const NO_BODY = 0;
const BODY_LIVE_A = 1;     // live structure, stamp genA (entry consumed; recorder ops still owed)
const BODY_LIVE_B = 2;     // live structure, stamp genB
const BODY_RECORDER_B = 3; // recorder-sourced, stamp genB

type ValueWriter = (bytes: Uint8Array, value: any, it: Iterator) => void;

/**
 * Encode context: the pass-level state (buffer, view, stamps — set once per
 * entry point) and the current tree's state on one object, so the per-field
 * hot path reads everything one hop away. Frames come from a depth-indexed
 * pool: depth 0 is the pass itself; an inline body runs on the next frame
 * with the pass fields copied over, so it never clobbers the parent's tree
 * state.
 */
export interface Frame {
    // ── pass ──
    context: TypeContext;
    buffer: Uint8Array;
    it: Iterator;
    capacity: number;
    view: StateView | undefined;
    hasView: boolean;
    emitFiltered: boolean;
    mode: number;
    genA: number;
    genB: number;
    /**
     * refId of the previous chunk written in this slice; -1 before the first
     * one. Chunk headers are `uvarint(refId*2+1)` (absolute) for the first
     * chunk of a slice and `uvarint(zigzag(refId - prevRefId)*2)` after it —
     * consecutive dirty structures usually have neighbouring refIds, so the
     * delta stays one byte long after absolute ids have grown past 127.
     */
    prevRefId: number;
    // ── tree ──
    depth: number;
    tree: ChangeTree;
    ref: any;
    refTarget: any;
    /** `ref[$values]` / `ref[$slots]` — read once per tree, not per field (undefined on collections). */
    values: number[];
    slots: any[];
    desc: EncodeDescriptor;
    kind: number;
    treeIsFiltered: boolean;
    /**
     * Bit i set iff field i (< 32) belongs to this pass: the class's `@view`
     * bits for the view pass, their complement for the shared pass, and all
     * or nothing when the tree itself is filtered — one AND per field.
     */
    emitMask: number;
    filter: ((ref: any, index: number, view?: StateView) => boolean) | undefined;
    childType: any;
    childEncoder: ValueWriter | undefined;
    /** MapSchema key writer per the map's declared key type (`writeString` for string maps); undefined on every other kind. */
    keyWriter: ValueWriter | undefined;
    /** Collection whose children are refs (Schema instances). */
    isSchemaChild: boolean;
    /** Filtered Schema-child array in a view pass: identity ops (ADD_REF / DELETE_REF), no positions. */
    identityMode: boolean;
    /** Position of the chunk's reserved length byte; -1 while no chunk is open. */
    lenPos: number;
    // body scratch: a Schema body's mask bits; a collection body's values (and map keys) that passed the gate
    maskLow: number;
    maskHigh: number;
    vals: any[];
    keys: number[];
    /** Map keys of the scratch entries (string or number per the map's key type). */
    strs: any[];
    /**
     * High-water marks of `vals` / `strs` since the last `releaseFrames`:
     * every collection body writer raises them to the entries it filled, so the release
     * clears exactly those (a one-chunk tick touches none and pays nothing).
     * `keys` holds numbers only and is never cleared.
     */
    valsLen: number;
    strsLen: number;
    /** Entry a DRAIN body is sourced from (set by `canInline`, consumed by `writeBody`). */
    entryForBody: Map<number | ChangeTree, OPERATION> | undefined;
}

const framePool: Frame[] = [];

/** Frame for `depth` (created on first use). Exported for the frame-pool tests only. */
export function frameAt(depth: number): Frame {
    return framePool[depth] ?? newFrame(depth); // tiny: inlines into every encode entry point
}

function newFrame(depth: number): Frame {
    return framePool[depth] = {
        context: undefined!, buffer: undefined!, it: undefined!, capacity: 0, view: undefined, hasView: false,
        emitFiltered: false, mode: MODE_SNAPSHOT, genA: 0, genB: 0, prevRefId: -1,
        depth, tree: undefined!, ref: undefined, refTarget: undefined, values: undefined!, slots: undefined!, desc: undefined!, kind: 0,
        treeIsFiltered: false, emitMask: 0, filter: undefined, childType: undefined, childEncoder: undefined, keyWriter: undefined,
        isSchemaChild: false, identityMode: false,
        lenPos: -1, maskLow: 0, maskHigh: 0, vals: [], keys: [], strs: [], valsLen: 0, strsLen: 0, entryForBody: undefined,
    };
}

/** The pass frame (depth 0). The entry point fills the pass fields before use. */
export function passFrame(): Frame {
    return frameAt(0);
}

/**
 * Drop the tree references every frame of the finished pass still holds, so
 * a disposed state can be collected. Frames are entered in depth order
 * (`childFrame` = parent depth + 1), so the first frame without a tree ends
 * the used range. Scratch is cleared up to its high-water mark and never
 * truncated: `length = 0` makes V8 drop the backing store, and the next body
 * pass would regrow it.
 */
export function releaseFrames(): void {
    for (let i = 0; i < framePool.length; i++) {
        const f = framePool[i];
        if (f.tree === undefined) break;
        f.tree = undefined!;
        f.ref = undefined;
        f.refTarget = undefined;
        f.values = undefined!;
        f.slots = undefined!;
        f.entryForBody = undefined;
        // a pooled frame must not keep a reflected class (and its TypeContext) alive
        f.context = undefined!;
        f.desc = undefined!;
        if (f.valsLen !== 0) releaseScratch(f); // strs are only ever filled alongside vals
    }
}

/** Out of line: only frames that wrote a body reach it. */
function releaseScratch(f: Frame): void {
    const vals = f.vals;
    for (let k = 0, n = f.valsLen; k < n; k++) vals[k] = undefined;
    f.valsLen = 0;
    const strs = f.strs;
    for (let k = 0, n = f.strsLen; k < n; k++) strs[k] = undefined;
    f.strsLen = 0;
}

/** Raise the frame's scratch high-water marks after a body filled `n` sequential entries (`strs` only for maps). */
function noteScratch(f: Frame, n: number, withStrs: boolean): void {
    if (n > f.valsLen) f.valsLen = n;
    if (withStrs && n > f.strsLen) f.strsLen = n;
}

/** Load `tree` into `f` (tree fields only). Straight-line on purpose: it must inline into the patch loop. */
export function enterFrame(f: Frame, tree: ChangeTree): void {
    const desc = tree.encDescriptor;
    const refTarget = tree.ref as any;
    const treeIsFiltered = (tree.flags & IS_FILTERED) !== 0;
    // Per-instance child type. A Schema tree has none, and probing for it is a
    // megamorphic MISS (full prototype-chain walk) on every Schema instance,
    // so only collections are asked.
    const childType = (desc.kind === KIND_SCHEMA) ? undefined : refTarget[$childType];
    f.tree = tree;
    f.ref = tree.ref;
    f.refTarget = refTarget;
    // the tree's cached `$values` / `$slots` (monomorphic loads); undefined on collections
    f.values = tree.values!;
    f.slots = tree.slots!;
    f.desc = desc;
    f.kind = desc.kind;
    f.treeIsFiltered = treeIsFiltered;
    const filterBits = treeIsFiltered ? -1 : desc.filterBitmask;
    f.emitMask = f.emitFiltered ? filterBits : ~filterBits;
    f.filter = desc.filter;
    f.childType = childType;
    const childEncoder = childWriterOf(childType);
    f.childEncoder = childEncoder;
    f.keyWriter = (desc.kind === KIND_MAP) ? keyWriterOf(refTarget[$keyType]) : undefined;
    f.isSchemaChild = childType !== undefined && childEncoder === undefined;
    f.identityMode = f.hasView && treeIsFiltered && f.isSchemaChild && desc.kind === KIND_ARRAY;
    f.lenPos = -1;
}

/** Writer for a collection's child type (live `encode` table); `undefined` for ref children. */
function childWriterOf(type: any): ValueWriter | undefined {
    if (type === undefined) return undefined;
    if (typeof type === "string") return (encode as any)[type];
    if (isQuantizedType(type)) return makeQuantizedEncoder(type.quantized);
    return undefined;
}

/** Writer for a MapSchema's declared key type; string (or undeclared) keys ride as `string`. */
function keyWriterOf(keyType: string | undefined): ValueWriter {
    return (keyType === undefined || keyType === "string") ? writeString : (encode as any)[keyType];
}

/** Frame for an inline body of `child` under `parent`. */
function childFrame(parent: Frame, child: ChangeTree): Frame {
    const f = frameAt(parent.depth + 1);
    f.context = parent.context;
    f.buffer = parent.buffer;
    f.it = parent.it;
    f.capacity = parent.capacity;
    f.view = parent.view;
    f.hasView = parent.hasView;
    f.emitFiltered = parent.emitFiltered;
    f.mode = parent.mode;
    f.genA = parent.genA;
    f.genB = parent.genB;
    enterFrame(f, child);
    return f;
}

// The chunk open/close pair keeps its 1–2 byte refId and < 128 length cases
// inline and the rest out of line, so the patch loop fits V8's cumulative
// inlining budget (a cold call site costs no budget until it runs).
export function openChunk(f: Frame): void {
    writeChunkHeader(f, f.tree.refId); // refId read only when a chunk actually opens
    f.lenPos = f.it.offset++;            // reserve the length byte
}

/**
 * Chunk header only (no length byte): absolute `refId*2+1` for the first
 * chunk of a slice, `zigzag(refId - prevRefId)*2` for the following ones.
 * Also used by the per-view chunk cache, which replays a cached body under
 * a header computed against the receiving view's own previous chunk.
 */
export function writeChunkHeader(f: Frame, refId: number): void {
    const prev = f.prevRefId;
    f.prevRefId = refId;
    let h: number;
    if (prev < 0) h = refId * 2 + 1;
    else {
        const d = refId - prev;
        h = (d < 0) ? (-4 * d - 2) : (4 * d); // zigzag(d) * 2
    }
    if (h >= 0x4000) { uvarint(f.buffer, h, f.it); return; }
    const it = f.it;
    const buffer = f.buffer;
    let o = it.offset;
    if (h < 0x80) {
        buffer[o++] = h;
    } else {
        buffer[o++] = (h & 0x7f) | 0x80;
        buffer[o++] = h >>> 7;
    }
    it.offset = o;
}


/** Length prefix `uvarint(byteLen * 2)`: the low bit is the run flag (see `closeRun`). */
export function closeChunk(f: Frame): void {
    const lenPos = f.lenPos;
    if (lenPos === -1) return;
    f.lenPos = -1;
    const v = (f.it.offset - lenPos - 1) * 2;
    if (v < 0x80) f.buffer[lenPos] = v;
    else closeChunkLong(f, lenPos, 0);
}

/** Same as `closeChunk` with the run flag set: `uvarint(byteLen * 2 + 1)`. */
function closeRun(f: Frame): void {
    const lenPos = f.lenPos;
    f.lenPos = -1;
    const v = (f.it.offset - lenPos - 1) * 2 + 1;
    if (v < 0x80) f.buffer[lenPos] = v;
    else closeChunkLong(f, lenPos, 1);
}

function closeChunkLong(f: Frame, lenPos: number, flag: number): void {
    endChunk(f.buffer, lenPos, f.it, f.capacity, flag);
}

// ── same-shape runs ──────────────────────────────────────────────────────
//
// `run := chunkHeader uvarint(byteLen*2+1) uvarint(typeId) mask64 uvarint(extra)
//         values { uvarint(zigzag(refId_k − refId_k−1)) values }×extra`
//
// Dirty Schemas of one class whose dirty fields are the same set of
// primitives, all written (ADD), collapse into one chunk: the class and
// the field mask ride once, each member costs its refId delta plus its values
// — no per-member length, no per-field op byte (bench/realworld-results.md, x7).

/**
 * Can `tree` be a run member? Every dirty field written with ADD (no
 * explicit op pending) and one a run can carry — `EncodeDescriptor.runLow`,
 * which is empty for a collection and for a class no run takes.
 */
export function runEligible(tree: ChangeTree): boolean {
    if ((tree.flags & HAS_OPS) !== 0 || tree.dirtyHigh !== 0) return false;
    const low = tree.dirtyLow;
    return low !== 0 && (low & ~tree.encDescriptor.runLow) === 0;
}

/**
 * Same run as `first` (eligible): same class descriptor and the same dirty
 * field set, all ADDs — which settles the class- and mask-level checks
 * `first` passed.
 */
export function runContinues(first: ChangeTree, next: ChangeTree): boolean {
    return next.encDescriptor === first.encDescriptor
        && next.dirtyLow === first.dirtyLow
        && (next.flags & HAS_OPS) === 0
        && next.dirtyHigh === 0;
}

/** Open a run for `first` (frame already entered): header, length byte, typeId, mask, member count. */
export function openRun(f: Frame, first: ChangeTree, extra: number): void {
    writeChunkHeader(f, first.refId);
    f.lenPos = f.it.offset++;
    const typeId = f.context.getTypeId(first.ref.constructor);
    uvarint(f.buffer, typeId!, f.it);
    writeMask64(f.buffer, first.dirtyLow, 0, f.it);
    uvarint(f.buffer, extra, f.it);
    writeRunValues(f, first, first.dirtyLow);
}

/** One more run member: refId delta from the previous member, then its values. */
export function addRunMember(f: Frame, tree: ChangeTree): void {
    const refId: number = tree.refId;
    const d = refId - f.prevRefId;
    uvarint(f.buffer, (d < 0) ? (-2 * d - 1) : (2 * d), f.it);
    f.prevRefId = refId;
    writeRunValues(f, tree, tree.dirtyLow);
}

export function endRun(f: Frame): void {
    closeRun(f);
}

/** The values of the masked fields in ascending field order, each with its declared primitive writer. */
function writeRunValues(f: Frame, tree: ChangeTree, mask: number): void {
    const desc = f.desc;
    const buffer = f.buffer;
    const it = f.it;
    const values = tree.values!;
    const slots = tree.slots!;
    const numLow = desc.numLow;
    while (mask !== 0) {
        const bit = mask & -mask;
        const index = 31 - Math.clz32(bit);
        mask ^= bit;
        if ((bit & numLow) !== 0) writeNumberField(buffer, it, desc, values, index);
        else desc.encoders[index]!(buffer, slots[index], it);
    }
}

/**
 * Write number field `index` from `values`, with a call of its own per kind
 * of writer: the value then reaches the writer as the double it is stored
 * as. Through `desc.encoders[index]` the target varies by field, V8 cannot
 * inline it, and a fraction passed as an argument is boxed (an allocation
 * per value written).
 *
 * Two functions, so the callers can afford to inline this one: the switch is
 * four times its size, and inlined at each of their sites it leaves V8 no
 * budget for the rest of their loop.
 */
function writeNumberField(buffer: Uint8Array, it: Iterator, desc: EncodeDescriptor, values: number[], index: number): void {
    const kind = desc.numKinds[index];
    if (kind === NUM_DYNAMIC) writeStoredNumber(buffer, values[index], it);
    else writeTypedNumber(buffer, it, desc, kind, values, index);
}

function writeTypedNumber(buffer: Uint8Array, it: Iterator, desc: EncodeDescriptor, kind: number, values: number[], index: number): void {
    const value = values[index];
    switch (kind) {
        case NUM_FLOAT32: float32(buffer, value, it); return;
        case NUM_FLOAT64: float64(buffer, value, it); return;
        case NUM_INT8: int8(buffer, value, it); return;
        case NUM_INT16: int16(buffer, value, it); return;
        case NUM_INT32: int32(buffer, value, it); return;
        case NUM_INT64: int64(buffer, value, it); return;
        case NUM_UINT64: uint64(buffer, value, it); return;
        case NUM_QUANTIZED: {
            const q: QuantizeDescriptor = desc.types[index].quantized;
            const steps = quantize(q, value);
            if (q.bits === 8) int8(buffer, steps, it);
            else if (q.bits === 16) int16(buffer, steps, it);
            else int32(buffer, steps, it);
            return;
        }
        default: writeValueOf(desc, index, buffer, value, it);
    }
}

/** A primitive field through its own writer — or its type's, on a class built at runtime without pre-baked ones. */
function writeValueOf(desc: EncodeDescriptor, index: number, buffer: Uint8Array, value: any, it: Iterator): void {
    const encoderFn = desc.encoders[index];
    if (encoderFn !== undefined) encoderFn(buffer, value, it);
    else (encode as any)[desc.types[index]]?.(buffer, value, it);
}

/** Schema field gate: filter class of the field, then the class filter; the stream pass drops `@unreliable`. */
function schemaFieldPasses(f: Frame, index: number): boolean {
    if (index < 32 ? (f.emitMask & (1 << index)) === 0 : wideFieldFiltered(f, index) !== f.emitFiltered) return false;
    if (f.mode === MODE_STREAM && fieldIsUnreliable(f, index)) return false;
    return f.filter === undefined || classFilterPasses(f, index);
}

/** Per-instance `[$filter]` of `@view` classes; out of line so it costs inlining budget only where such classes exist. */
function classFilterPasses(f: Frame, index: number): boolean {
    return f.filter!(f.ref, index, f.view);
}

/** Fields past the bitmask (index ≥ 32); out of line so it costs inlining budget only where such classes exist. */
function wideFieldFiltered(f: Frame, index: number): boolean {
    return f.treeIsFiltered || f.desc.tags[index] !== undefined;
}

function fieldIsUnreliable(f: Frame, index: number): boolean {
    const desc = f.desc;
    if (!desc.hasAnyUnreliable) return false;
    if (index < 32) return (desc.unreliableBitmask & (1 << index)) !== 0;
    return Metadata.hasUnreliableAtIndex(desc.metadata, index);
}

// ── recorder walk ────────────────────────────────────────────────────────

/**
 * Emit every pending op of the frame's tree (patch / per-view tick chunk).
 * Walks the recorder storage directly: a shared callback site would go
 * megamorphic and its callback never inline.
 */
export function encodeTreeOps(f: Frame): void {
    if (f.kind === KIND_SCHEMA) encodeSchemaOps(f);
    else if (f.kind === KIND_ARRAY) encodeArrayLog(f);
    else encodeKeyedOps(f);
}

export function encodeSchemaOps(f: Frame): void {
    const tree = f.tree;
    if ((tree.flags & HAS_OPS) !== 0 || tree.dirtyHigh !== 0) { encodeSchemaBits(f, tree.dirtyLow, tree.dirtyHigh, tree.ops); return; }
    // no explicit op, fields below 32: every dirty field is an ADD
    let low = tree.dirtyLow;
    while (low !== 0) {
        const bit = low & -low;
        const index = 31 - Math.clz32(bit);
        low ^= bit;
        schemaFieldOp(f, index, OP_ADD);
    }
}

/**
 * Dirty-bit walk over an op table, where a zero byte (or no table) is an ADD
 * — Schemas with explicit ops or fields from index 32 up, unreliable
 * recorders. Out of line so it only inlines where it runs.
 */
export function encodeSchemaBits(f: Frame, low: number, high: number, ops: Uint8Array | undefined): void {
    while (low !== 0) {
        const bit = low & -low;
        const index = 31 - Math.clz32(bit);
        low ^= bit;
        schemaFieldOp(f, index, opOrAdd(ops, index));
    }
    while (high !== 0) {
        const bit = high & -high;
        const index = 63 - Math.clz32(bit);
        high ^= bit;
        schemaFieldOp(f, index, opOrAdd(ops, index));
    }
}

/** The op a dirty Schema field carries: its explicit byte in `ops` (if the tree has any), else ADD — see `ChangeTree.ops`. */
function opOrAdd(ops: Uint8Array | undefined, index: number): number {
    if (ops === undefined) return OP_ADD;
    const op = ops[index];
    return (op !== 0) ? op : OP_ADD;
}

function schemaFieldOp(f: Frame, index: number, op: number): void {
    if (!schemaFieldPasses(f, index)) return;
    if (f.lenPos === -1) openChunk(f);
    emitSchemaOp(f, index, op);
}

/** Keyed collections (Map / Set / Collection / Stream): CLEAR first, then the per-index ops in record order. */
export function encodeKeyedOps(f: Frame): void {
    // every collection op carries the tree's filter class (CLEAR included)
    if (f.treeIsFiltered !== f.emitFiltered) return;
    const rec = f.tree.rec as KeyedRecorder | undefined;
    if (rec === undefined) return;
    keyedClear(f, rec);
    // first-record order = wire order
    const order = rec.order;
    for (let k = 0, n = rec.count; k < n; k++) {
        const index = order[k];
        keyedOp(f, index, rec.opAt(index)!);
    }
}

/**
 * `encodeKeyedOps` for a view pass over the ops routed to this view
 * (`Encoder._routeKeyedOps`): `pairs[start…end)` holds `(tree index, entry)`
 * pairs in record order. An entry `index` still goes through the filter (its
 * route is a superset); `~index` is an exact route and skips it.
 */
export function encodeKeyedOpsAt(f: Frame, pairs: number[], start: number, end: number): void {
    if (f.treeIsFiltered !== f.emitFiltered) return;
    const rec = f.tree.rec as KeyedRecorder;
    keyedClear(f, rec);
    for (let p = start; p < end; p += 2) {
        const entry = pairs[p + 1];
        if (entry >= 0) {
            keyedOp(f, entry, rec.opAt(entry)!);
        } else {
            const index = ~entry;
            if (f.lenPos === -1) openChunk(f);
            emitKeyedOp(f, index, rec.opAt(index)!);
        }
    }
}

function keyedClear(f: Frame, rec: KeyedRecorder): void {
    if (!rec.cleared) return;
    if (f.lenPos === -1) openChunk(f);
    f.buffer[f.it.offset++] = KEYED_OP.CLEAR;
}

function keyedOp(f: Frame, index: number, op: OPERATION): void {
    if (f.filter !== undefined && !f.filter(f.ref, index, f.view)) return;
    if (f.lenPos === -1) openChunk(f);
    emitKeyedOp(f, index, op);
}

/**
 * ArraySchema: walk the op log. Positional arrays replay the log verbatim
 * (behind a `BASE baseSeq` op when a snapshot was taken this tick, so a
 * client snapshotted mid-tick skips what it already holds); filtered
 * Schema-child arrays in a view pass derive identity ops from the captured
 * values instead. Every op is `uvarint(arg * 16 + op)`: the first operand
 * rides in the op's own varint.
 */
function encodeArrayLog(f: Frame): void {
    if (f.treeIsFiltered !== f.emitFiltered) return;
    const log = f.tree.rec as ArrayLog | undefined;
    if (log === undefined || log.ops.length === 0) return;
    if (f.identityMode) encodeArrayIdentity(f, log);
    else encodeArrayPositional(f, log);
}

function encodeArrayPositional(f: Frame, log: ArrayLog): void {
    if (f.lenPos === -1) openChunk(f);
    const bytes = f.buffer;
    const it = f.it;
    // A snapshot taken this tick left some client at a revision inside the
    // pending range: say where the log resumes. Otherwise every client sits
    // at the revision the previous tick ended on and resumes from its own.
    if (log.snapRev > log.baseSeq) uvarint(bytes, log.baseSeq * 16 + ARRAY_OP.BASE, it);
    const ops = log.ops;
    const vals = log.vals;
    const type = f.childType;
    const enc = f.childEncoder;
    let v = 0;
    for (let i = 0, len = ops.length; i < len; i += 3) {
        const op = ops[i];
        const a = ops[i + 1];
        const b = ops[i + 2];
        switch (op) {
            case ARRAY_OP.PUSH:
                uvarint(bytes, a * 16 + op, it);
                for (let k = 0; k < a; k++) writeValue(f, type, enc, vals[v++], true);
                break;
            case ARRAY_OP.INSERT:
                uvarint(bytes, a * 16 + op, it);
                uvarint(bytes, b, it);
                for (let k = 0; k < b; k++) writeValue(f, type, enc, vals[v++], true);
                break;
            case ARRAY_OP.SET:
                uvarint(bytes, a * 16 + op, it);
                v++; // previous value: identity mode only
                writeValue(f, type, enc, vals[v++], true);
                break;
            case ARRAY_OP.REMOVE:
                uvarint(bytes, a * 16 + op, it);
                uvarint(bytes, b, it);
                v += b;
                break;
            case ARRAY_OP.REORDER:
                uvarint(bytes, a * 16 + op, it);
                uvarint(bytes, b, it);
                for (let k = 0; k < b; k++) uvarint(bytes, vals[v++], it);
                break;
            case ARRAY_OP.RESTATE:
                uvarint(bytes, b * 2 * 16 + op, it); // positional: rev << 1
                uvarint(bytes, a, it);
                for (let k = 0; k < a; k++) writeValue(f, type, enc, vals[v++], true);
                // a client the snapshot put past it skips it and resumes at its own revision: re-anchor
                if (log.snapRev > b) uvarint(bytes, b * 16 + ARRAY_OP.BASE, it);
                break;
            default: // REVERSE / CLEAR
                bytes[it.offset++] = op;
                break;
        }
    }
}

function encodeArrayIdentity(f: Frame, log: ArrayLog): void {
    const ops = log.ops;
    const vals = log.vals;
    let v = 0;
    for (let i = 0, len = ops.length; i < len; i += 3) {
        const op = ops[i];
        const a = ops[i + 1];
        const b = ops[i + 2];
        switch (op) {
            case ARRAY_OP.PUSH:
                for (let k = 0; k < a; k++) identityAdd(f, vals[v++]);
                break;
            case ARRAY_OP.INSERT:
                for (let k = 0; k < b; k++) identityAdd(f, vals[v++]);
                break;
            case ARRAY_OP.SET:
                identityDelete(f, vals[v++]);
                identityAdd(f, vals[v++]);
                break;
            case ARRAY_OP.REMOVE:
                for (let k = 0; k < b; k++) identityDelete(f, vals[v++]);
                break;
            case ARRAY_OP.REORDER:
                v += b; // per-view subsets carry no order
                break;
            case ARRAY_OP.RESTATE:
                identityRestate(f, vals, v, a);
                v += a;
                break;
            case ARRAY_OP.CLEAR:
                if (f.lenPos === -1) openChunk(f);
                f.buffer[f.it.offset++] = ARRAY_OP.CLEAR;
                break;
            default: // REVERSE
                break;
        }
    }
}

function elementVisible(f: Frame, value: any): boolean {
    return value !== undefined && f.view!.isChangeTreeVisible(viewTreeOf(value));
}

function identityAdd(f: Frame, value: any): void {
    if (value === undefined) return;
    const tree = viewTreeOf(value)!;
    if (!f.view!.isChangeTreeVisible(tree)) return;
    if (tree._fullSyncGen === f.genA) return; // this view's drain body already carried it
    if (f.lenPos === -1) openChunk(f);
    f.buffer[f.it.offset++] = ARRAY_OP.ADD_REF;
    writeRef(f, f.childType, value, true);
}

function identityDelete(f: Frame, value: any): void {
    if (!elementVisible(f, value)) return;
    if (f.lenPos === -1) openChunk(f);
    uvarint(f.buffer, refIdOf(value) * 16 + ARRAY_OP.DELETE_REF, f.it);
}

/** Identity-form RESTATE from `n` scratch values starting at `from`: the visible refs, merged by the decoder. */
function identityRestate(f: Frame, source: any[], from: number, n: number): void {
    const scratch = f.vals;
    let count = 0;
    for (let k = 0; k < n; k++) {
        const value = source[from + k];
        if (elementVisible(f, value)) scratch[count++] = value;
    }
    noteScratch(f, count, false);
    if (f.lenPos === -1) openChunk(f);
    uvarint(f.buffer, 1 * 16 + ARRAY_OP.RESTATE, f.it); // identity form
    uvarint(f.buffer, count, f.it);
    for (let k = 0; k < count; k++) writeRef(f, f.childType, scratch[k], true);
}

/**
 * Whole-array snapshot as one RESTATE op: positional (authoritative, carries
 * the revision) or identity (the visible refs). Used by full syncs and the
 * `SNAPSHOT` view-drain entry.
 */
function emitArraySnapshotChunk(f: Frame): void {
    const arr: any[] = f.refTarget[$elements];
    const log = f.tree.rec as ArrayLog;
    if (f.identityMode) {
        identityRestate(f, arr, 0, arr.length);
        return;
    }
    if (f.lenPos === -1) openChunk(f);
    const bytes = f.buffer;
    const it = f.it;
    uvarint(bytes, log.rev * 2 * 16 + ARRAY_OP.RESTATE, it);
    const n = arr.length;
    uvarint(bytes, n, it);
    const type = f.childType;
    const enc = f.childEncoder;
    for (let i = 0; i < n; i++) writeValue(f, type, enc, arr[i], true);
    log.snapRev = log.rev; // a client now holds this revision: entries at or below it are final
}

/** Pending op of DIRTY Schema field `index`: its explicit byte, else ADD (see `ChangeTree.ops`). */
function schemaOpAt(tree: ChangeTree, index: number): number {
    return opOrAdd((tree.flags & HAS_OPS) !== 0 ? tree.ops : undefined, index);
}

// ── field emission ───────────────────────────────────────────────────────

/** Live-walk callback (`forEachLiveWithCtx`): every populated field as ADD through the gate. Schemas and keyed collections only. */
function fullSyncCb(f: Frame, index: number): void {
    if (!fullSyncPasses(f, index)) return;
    if (f.lenPos === -1) openChunk(f);
    if (f.kind === KIND_SCHEMA) emitSchemaOp(f, index, OPERATION.ADD);
    else emitKeyedOp(f, index, OPERATION.ADD);
}

/** Does a full sync of the frame's tree carry populated index `index` (Schemas and keyed collections)? */
function fullSyncPasses(f: Frame, index: number): boolean {
    if (f.kind === KIND_SCHEMA) return schemaFieldPasses(f, index);
    return f.treeIsFiltered === f.emitFiltered && (f.filter === undefined || f.filter(f.ref, index, f.view));
}

/** Emit the live structure of the frame's tree as one chunk (full sync). */
export function emitLiveChunk(f: Frame, forEachLiveWithCtx: (tree: ChangeTree, ctx: Frame, cb: (f: Frame, index: number) => void) => void): void {
    if (f.kind === KIND_ARRAY) {
        if (f.treeIsFiltered !== f.emitFiltered) return;
        if (f.tree.isPatchOnly) return;
        if (f.refTarget.length === 0 && !f.identityMode) {
            // an empty positional array still needs its revision on a fresh client
            if ((f.tree.rec as ArrayLog).rev === 0) return;
        }
        emitArraySnapshotChunk(f);
    } else {
        forEachLiveWithCtx(f.tree, f, fullSyncCb);
    }
}

/**
 * Field `index` of the frame's Schema, which is not a number kept in
 * `values` (`access`: its kind): its slot, or what `fieldOf` reads where the
 * class keeps it elsewhere (`{ manual: true }`, an accessor override).
 */
function readSlot(f: Frame, access: number, index: number): any {
    return (access === ACCESS_DIRECT || access === ACCESS_SLOT) ? f.slots[index] : fieldOf(f.desc, f.ref, f.tree, index);
}

function emitSchemaOp(f: Frame, index: number, op: OPERATION): void {
    const buffer = f.buffer;
    const it = f.it;
    const h = (index << 2) | (op >>> 6);
    if (h < 0x80) buffer[it.offset++] = h;
    else uvarint(buffer, h, it);
    if (op === OP_DELETE) return;
    const desc = f.desc;
    const access = desc.access[index];
    // (an op with the ADD bit: a number field holds a value, no presence check)
    if (access === ACCESS_NUMBER) { writeNumberField(buffer, it, desc, f.values, index); return; }
    const value = readSlot(f, access, index);
    // One call site for every other primitive writer (megamorphic on a
    // mixed-type schema); the pre-resolved function slot beat direct `string`
    // calls behind type-name compares (bench/realworld-results.md, x4).
    const encoderFn = desc.encoders[index];
    if (encoderFn !== undefined) encoderFn(buffer, value, it); // primitive fast path stays inline
    else writeSchemaRef(f, index, value, op);
}

function writeSchemaRef(f: Frame, index: number, value: any, op: OPERATION): void {
    writeNonPrimitive(f, f.desc.types[index], value, (op & OP_ADD) === OP_ADD);
}

/**
 * Keyed op: `uvarint(index * 4 + code)`, the map key (ADD-bit ops of a
 * MapSchema only, per its declared key type), then the value. A recorded
 * DELETE_AND_ADD goes out as ADD — the decoder derives the replacement
 * from the slot being occupied.
 */
export function emitKeyedOp(f: Frame, index: number, op: OPERATION): void {
    const buffer = f.buffer;
    const it = f.it;
    uvarint(buffer, index * 4 + KEYED_OP_CODE[op >>> 6], it);
    if (op === OP_DELETE) return;
    const isAdd = (op & OP_ADD) === OP_ADD;
    if (isAdd && f.kind === KIND_MAP) {
        f.keyWriter!(buffer, f.refTarget.keyByIndex.get(index), it);
    }
    writeValue(f, f.childType, f.childEncoder, f.refTarget[$getByIndex](index), isAdd);
}

function writeValue(f: Frame, type: any, encoderFn: ValueWriter | undefined, value: any, allowBody: boolean): void {
    if (encoderFn !== undefined) encoderFn(f.buffer, value, f.it);
    else writeNonPrimitive(f, type, value, allowBody);
}

function writeNonPrimitive(f: Frame, type: any, value: any, allowBody: boolean): void {
    if (typeof type === "string") (encode as any)[type]?.(f.buffer, value, f.it); // runtime-constructed type without a pre-baked writer
    else writeRef(f, type, value, allowBody);
}

/**
 * Ref value: `uvarint(refId*4 + hasBody*2 + hasType) [uvarint typeId] [body]`.
 * `baseType` is the declared field / child type; a typeId rides only when the
 * instance is a registered subclass of it.
 */
function writeRef(f: Frame, baseType: any, value: any, allowBody: boolean): void {
    const child: ChangeTree | undefined = refTreeOf(value);
    const refId = child?.refId;
    if (refId === undefined) {
        throw new Error(`@colyseus/schema: cannot encode a ${value.constructor?.name} without a refId (detached from the state tree?)`);
    }

    let header = refId * 4;
    let typeId: number | undefined;
    if (value.constructor !== baseType && typeof baseType === "function" && baseType[Symbol.metadata] != null) {
        const context = f.context;
        const targetTypeId = context.getTypeId(value.constructor);
        if (targetTypeId === undefined) {
            console.warn(`@colyseus/schema WARNING: Class "${value.constructor.name}" is not registered on TypeRegistry - Please either tag the class with @entity or define a @type() field.`);
        } else if (targetTypeId !== context.getTypeId(baseType)) {
            header += REF_HAS_TYPE;
            typeId = targetTypeId;
        }
    }

    const body = (allowBody && child !== undefined && child.rec !== undefined || allowBody && child !== undefined && child._isSchema) ? canInline(f, child!) : NO_BODY;
    if (body !== NO_BODY) header += REF_HAS_BODY;

    uvarint(f.buffer, header, f.it);
    if (typeId !== undefined) uvarint(f.buffer, typeId, f.it);

    if (body !== NO_BODY) {
        child!._fullSyncGen = (body === BODY_LIVE_A) ? f.genA : f.genB;
        const entry = (body === BODY_LIVE_A) ? f.entryForBody : undefined;
        f.entryForBody = undefined;
        writeBody(f, child!, body === BODY_RECORDER_B, entry);
    }
}

function entryIsAllAdd(entry: Map<number | ChangeTree, OPERATION>): boolean {
    for (const op of entry.values()) {
        if ((op & OPERATION.ADD) !== OPERATION.ADD) return false;
    }
    return true;
}

/**
 * True iff a recorder-sourced body can stand in for the tree's own chunk:
 * the recorder holds nothing but plain ADDs (arrays: pure PUSH). A client
 * that snapshotted the array mid-tick then applies exactly the ops it is
 * missing through the chunk's revision gate; a body would re-state the
 * array positionally and report slot changes instead of the real ops.
 */
function recorderIsPureAdd(f: Frame, tree: ChangeTree): boolean {
    if (tree._isSchema) {
        if ((tree.flags & HAS_OPS) === 0) return true; // nothing explicit: every dirty field is an ADD
        for (let low = tree.dirtyLow; low !== 0; low &= low - 1) {
            if (schemaOpAt(tree, 31 - Math.clz32(low & -low)) !== OPERATION.ADD) return false;
        }
        for (let high = tree.dirtyHigh; high !== 0; high &= high - 1) {
            if (schemaOpAt(tree, 63 - Math.clz32(high & -high)) !== OPERATION.ADD) return false;
        }
        return true;
    }
    const rec = tree.rec;
    return rec !== undefined && rec.isPureAdd();
}

/**
 * PATCH rule: a fresh instance queued this tick on this side of the filter
 * split, whose recorder qualifies for a body (see `recorderIsPureAdd`). A
 * body decodes as a merge, so this stays correct even for a client that
 * already received the instance through a mid-tick `encodeAll`; anything
 * else falls back to the tree's own chunk.
 */
function patchRule(f: Frame, child: ChangeTree): boolean {
    return child.changesNode !== undefined
        && child.isNew
        && child.has()
        && child._fullSyncGen !== f.genA
        && child._fullSyncGen !== f.genB
        && child.isFiltered === f.emitFiltered
        && (!f.hasView || f.view!.isChangeTreeVisible(child))
        && recorderIsPureAdd(f, child);
}

function canInline(f: Frame, child: ChangeTree): number {
    const stamp = child._fullSyncGen;
    switch (f.mode) {
        case MODE_SNAPSHOT:
            if (stamp === f.genB) return NO_BODY;
            if (f.hasView) {
                if (!child.isFiltered || !f.view!.isChangeTreeVisible(child)) return NO_BODY;
            } else if (child.isFiltered) {
                return NO_BODY;
            }
            return BODY_LIVE_B;

        case MODE_PATCH:
            return patchRule(f, child) ? BODY_RECORDER_B : NO_BODY;

        case MODE_STREAM:
            // broadcast stream element: its full live state rides inline
            return (stamp === f.genB || child.isFiltered !== f.emitFiltered) ? NO_BODY : BODY_LIVE_B;

        default: { // MODE_DRAIN
            if (stamp === f.genA || stamp === f.genB) return NO_BODY;
            const entry = f.view!.changes.get(child.refId);
            if (entry !== undefined && entry.size > 0) {
                // the child's own entry drains normally unless it is a pure
                // visibility bootstrap (all ADDs) we can fold into this body
                if (entryIsAllAdd(entry) && f.view!.isChangeTreeVisible(child)) {
                    f.entryForBody = entry;
                    return BODY_LIVE_A;
                }
                return NO_BODY;
            }
            // no entry (fresh subtree added via the isNew fast path): PATCH rule
            return patchRule(f, child) ? BODY_RECORDER_B : NO_BODY;
        }
    }
}

// ── bodies ───────────────────────────────────────────────────────────────

/**
 * Body sources: SNAPSHOT / STREAM → live structure through the pass filter;
 * PATCH → the child's recorder (Schemas / keyed) or the live array; DRAIN →
 * the child's `view.changes` entry (already tag-filtered by `StateView.add`).
 */
function writeBody(parent: Frame, child: ChangeTree, fromRecorder: boolean, entry?: Map<number | ChangeTree, OPERATION>): void {
    const f = childFrame(parent, child);
    switch (f.kind) {
        case KIND_SCHEMA:
            if (entry !== undefined && !entry.has(SNAPSHOT)) writeSchemaBodyEntry(f, entry);
            else if (fromRecorder) writeSchemaBodyRecorder(f);
            else writeSchemaBodyLive(f);
            break;
        case KIND_MAP:
            if (entry !== undefined && !entry.has(SNAPSHOT)) writeMapBodyEntry(f, entry);
            else writeMapBody(f);
            break;
        case KIND_ARRAY:
            if (entry !== undefined) writeArrayBodyEntry(f, entry);
            else writeArrayBody(f);
            break;
        default: writeIndexedBody(f); break;
    }
}

/** DRAIN body for a Schema: the entry's field indexes (no per-field re-check, as the drain itself). */
function writeSchemaBodyEntry(f: Frame, entry: Map<number | ChangeTree, OPERATION>): void {
    f.maskLow = 0;
    f.maskHigh = 0;
    for (const key of entry.keys()) {
        if (typeof key === "number" && schemaFieldIsSet(f, key)) maskAdd(f, key);
    }
    writeSchemaMaskAndValues(f);
}

/** DRAIN body for a Map: the entry's wire indexes that still hold a value. */
function writeMapBodyEntry(f: Frame, entry: Map<number | ChangeTree, OPERATION>): void {
    const ref = f.refTarget;
    const keys = f.keys;
    const vals = f.vals;
    let n = 0;
    const keyByIndex: RefTable<any> = ref.keyByIndex;
    const strs = f.strs;
    for (const index of entry.keys()) {
        if (typeof index !== "number") continue;
        const value = ref[$getByIndex](index);
        if (value === undefined) continue;
        keys[n] = index;
        strs[n] = keyByIndex.get(index);
        vals[n++] = value;
    }
    writeMapEntries(f, n);
}

/** `count` then `{ index key value }` for the first `n` scratch entries (`keys` hold wire indexes, `strs` the map keys). */
function writeMapEntries(f: Frame, n: number): void {
    const keys = f.keys;
    const strs = f.strs;
    const vals = f.vals;
    const keyWriter = f.keyWriter!;
    noteScratch(f, n, true);
    uvarint(f.buffer, n, f.it);
    for (let i = 0; i < n; i++) {
        uvarint(f.buffer, keys[i], f.it);
        keyWriter(f.buffer, strs[i], f.it);
        writeValue(f, f.childType, f.childEncoder, vals[i], true);
    }
}

function maskAdd(f: Frame, index: number): void {
    if (index < 32) f.maskLow = (f.maskLow | (1 << index)) >>> 0;
    else f.maskHigh = (f.maskHigh | (1 << (index - 32))) >>> 0;
}

/** The body: its mask, then each masked field off the instance's arrays. */
function writeSchemaMaskAndValues(f: Frame): void {
    const buffer = f.buffer;
    const it = f.it;
    writeMask64(buffer, f.maskLow, f.maskHigh, it);
    const desc = f.desc;
    const numLow = desc.numLow;
    const slotLow = desc.slotLow;
    const values = f.values;
    const slots = f.slots;
    let low = f.maskLow;
    while (low !== 0) {
        const bit = low & -low;
        const index = 31 - Math.clz32(bit);
        low ^= bit;
        if ((bit & numLow) !== 0) writeNumberField(buffer, it, desc, values, index);
        else writeValue(f, desc.types[index], desc.encoders[index], (bit & slotLow) !== 0 ? slots[index] : fieldOf(desc, f.ref, f.tree, index), true);
    }
    if (f.maskHigh !== 0) writeHighValues(f);
}

/** Fields 32–63 of a body; out of line so it costs inlining budget only where a class is that wide. */
function writeHighValues(f: Frame): void {
    const desc = f.desc;
    for (let high = f.maskHigh; high !== 0; high &= high - 1) {
        const index = 63 - Math.clz32(high & -high);
        const access = desc.access[index];
        if (access === ACCESS_NUMBER) writeNumberField(f.buffer, f.it, desc, f.values, index);
        else writeValue(f, desc.types[index], desc.encoders[index], readSlot(f, access, index), true);
    }
}

/** Add field `index` to the body's mask if it holds a value and passes this pass's gate. */
function maskField(f: Frame, index: number): void {
    if (schemaFieldIsSet(f, index) && schemaFieldPasses(f, index)) maskAdd(f, index);
}

/** Does field `index` of the frame's Schema hold a value? */
function schemaFieldIsSet(f: Frame, index: number): boolean {
    const access = f.desc.access[index];
    if (access === ACCESS_NUMBER) return hasNumber(f.tree, index);
    const value = readSlot(f, access, index);
    return value !== undefined && value !== null;
}

/** Live-structure body: every populated, non-skipped field passing this pass's gate (the `forEachLive` rule). */
function writeSchemaBodyLive(f: Frame): void {
    const desc = f.desc;
    f.maskLow = gateLow(f, setLow(f, desc.liveLow & f.emitMask));
    f.maskHigh = 0;
    const high = desc.liveHigh;
    for (let k = 0; k < high.length; k++) maskField(f, high[k]);
    writeSchemaMaskAndValues(f);
}

/** The fields of `low` (bits: fields below 32) that hold a value — the numbers by their presence bits, all at once. */
function setLow(f: Frame, low: number): number {
    const desc = f.desc;
    const slotLow = desc.slotLow;
    const slots = f.slots;
    let mask = f.tree.hasLow & desc.numLow & low;
    for (let rest = low & ~desc.numLow; rest !== 0; rest &= rest - 1) {
        const bit = rest & -rest;
        const index = 31 - Math.clz32(bit);
        const value = (bit & slotLow) !== 0 ? slots[index] : fieldOf(desc, f.ref, f.tree, index);
        if (value !== undefined && value !== null) mask |= bit;
    }
    return mask;
}

/** The fields of `low` (below 32) that pass this pass's gate — `emitMask` alone, for most classes and passes. */
function gateLow(f: Frame, low: number): number {
    low = (low & f.emitMask) >>> 0;
    return (f.filter === undefined && f.mode !== MODE_STREAM) ? low : gateLowEach(f, low);
}

/** {@link gateLow} for the passes that ask about each field: a class with its own filter, the stream pass. */
function gateLowEach(f: Frame, low: number): number {
    for (let rest = low; rest !== 0; rest &= rest - 1) {
        const bit = rest & -rest;
        if (!schemaFieldPasses(f, 31 - Math.clz32(bit))) low = (low ^ bit) >>> 0;
    }
    return low;
}

function recorderMaskField(f: Frame, index: number): void {
    if ((schemaOpAt(f.tree, index) & OPERATION.ADD) === OPERATION.ADD) maskField(f, index);
}

/** Recorder-sourced body (fresh instance in a patch): ADD-bit fields with a value. */
function writeSchemaBodyRecorder(f: Frame): void {
    f.maskLow = 0;
    f.maskHigh = 0;
    const tree = f.tree;
    for (let low = tree.dirtyLow; low !== 0; low &= low - 1) recorderMaskField(f, 31 - Math.clz32(low & -low));
    for (let high = tree.dirtyHigh; high !== 0; high &= high - 1) recorderMaskField(f, 63 - Math.clz32(high & -high));
    writeSchemaMaskAndValues(f);
}

/**
 * Live map body: every entry, in the map's own (insertion) order. Iterating
 * `$items` costs one `indexByKey` lookup per entry and never meets the
 * mappings of keys removed this tick (they linger in `keyByIndex` until end
 * of tick). Unfiltered maps know the count up front and stream straight to
 * the buffer; filtered maps collect the passing entries first.
 */
function writeMapBody(f: Frame): void {
    const ref = f.refTarget;
    const indexByKey: Map<any, number> = ref.indexByKey;
    const $items: Map<any, any> = ref.$items;
    const filter = f.filter;
    if (filter === undefined) {
        const buffer = f.buffer;
        const it = f.it;
        const keyWriter = f.keyWriter!;
        const type = f.childType;
        const enc = f.childEncoder;
        uvarint(buffer, $items.size, it);
        for (const [key, value] of $items) {
            uvarint(buffer, indexByKey.get(key)!, it);
            keyWriter(buffer, key, it);
            writeValue(f, type, enc, value, true);
        }
        return;
    }
    const keys = f.keys;
    const strs = f.strs;
    const vals = f.vals;
    let n = 0;
    const view = f.view;
    if (view !== undefined && f.desc.routable && typeof ref[$childType] !== "string") {
        // What the filter answers for a live entry, without its two lookups
        // per entry: a join pays this for every entry of the map.
        for (const [key, value] of $items) {
            if (!view.isChangeTreeVisible(refTreeOf(value))) continue;
            keys[n] = indexByKey.get(key)!;
            strs[n] = key;
            vals[n++] = value;
        }
    } else {
        for (const [key, value] of $items) {
            const index = indexByKey.get(key)!;
            if (!filter(f.ref, index, view)) continue;
            keys[n] = index;
            strs[n] = key;
            vals[n++] = value;
        }
    }
    writeMapEntries(f, n);
}

function writeIndexedBody(f: Frame): void {
    const $items: Map<number, any> = f.refTarget.$items;
    const filter = f.filter;
    const keys = f.keys;
    const vals = f.vals;
    let n = 0;
    for (const [index, value] of $items) {
        if (filter !== undefined && !filter(f.ref, index, f.view)) continue;
        keys[n] = index;
        vals[n++] = value;
    }
    noteScratch(f, n, false);
    uvarint(f.buffer, n, f.it);
    for (let i = 0; i < n; i++) {
        uvarint(f.buffer, keys[i], f.it);
        writeValue(f, f.childType, f.childEncoder, vals[i], true);
    }
}

/**
 * Array body — the RESTATE payload without the op byte: positional
 * `uvarint(rev*2) uvarint(count) value*` (authoritative), or identity
 * `uvarint(1) uvarint(count) refValue*` (merged by the decoder).
 */
function writeArrayBody(f: Frame): void {
    const arr: any[] = f.refTarget[$elements];
    const log = f.tree.rec as ArrayLog;
    if (f.identityMode) {
        const scratch = f.vals;
        let count = 0;
        for (let i = 0, len = arr.length; i < len; i++) {
            if (elementVisible(f, arr[i])) scratch[count++] = arr[i];
        }
        noteScratch(f, count, false);
        uvarint(f.buffer, 1, f.it);
        uvarint(f.buffer, count, f.it);
        for (let k = 0; k < count; k++) writeRef(f, f.childType, scratch[k], true);
        return;
    }
    uvarint(f.buffer, log.rev * 2, f.it);
    const n = arr.length;
    uvarint(f.buffer, n, f.it);
    const type = f.childType;
    const enc = f.childEncoder;
    for (let i = 0; i < n; i++) writeValue(f, type, enc, arr[i], true);
    log.snapRev = log.rev;
}

/**
 * DRAIN body for an array. `SNAPSHOT` (an explicit `view.add(array)`)
 * means the whole array; otherwise the entry holds the elements this view
 * was just bound to (`view.add(element)`) and only those ride along — the
 * client already holds everything else.
 */
function writeArrayBodyEntry(f: Frame, entry: Map<number | ChangeTree, OPERATION>): void {
    if (!f.identityMode || entry.has(SNAPSHOT)) {
        writeArrayBody(f);
        return;
    }
    const scratch = f.vals;
    let count = 0;
    for (const key of entry.keys()) {
        if (typeof key === "number") continue;
        if (!isEdgeLive(key, f.tree, key._parentIndex ?? -1)) {
            f.view!.changes.delete(key.refId); // removed this patch: its own entry must not ship
            continue;
        }
        if (elementVisible(f, key.ref)) scratch[count++] = key.ref;
    }
    noteScratch(f, count, false);
    uvarint(f.buffer, 1, f.it);
    uvarint(f.buffer, count, f.it);
    for (let k = 0; k < count; k++) writeRef(f, f.childType, scratch[k], true);
}

// ── view drain ───────────────────────────────────────────────────────────

/**
 * Drain one `view.changes` entry into the current frame's chunk (the
 * `encodeView` inner loop). The chunk opens lazily.
 */
export function emitViewEntry(f: Frame, entry: Map<number | ChangeTree, OPERATION>, forEachLiveWithCtx: (tree: ChangeTree, ctx: Frame, cb: (f: Frame, index: number) => void) => void): void {
    const view = f.view!;
    const refTarget = f.refTarget;

    if (f.kind === KIND_ARRAY) {
        for (const [key, op] of entry) {
            if (key === SNAPSHOT) {
                emitArraySnapshotChunk(f);
                continue;
            }
            if (typeof key === "number") continue; // arrays are never addressed by slot
            // identity binding of one element (view.add / view.remove / unsubscribe)
            if (!f.identityMode) continue;
            if (op === OPERATION.DELETE) {
                if (f.lenPos === -1) openChunk(f);
                uvarint(f.buffer, key.refId * 16 + ARRAY_OP.DELETE_REF, f.it);
                continue;
            }
            // same-patch view.add + state removal: the binding is moot and the
            // child's own pending entry must not ship (its refId was never
            // introduced to this client)
            if (!isEdgeLive(key, f.tree, key._parentIndex ?? -1)) {
                view.changes.delete(key.refId);
                continue;
            }
            if (f.lenPos === -1) openChunk(f);
            f.buffer[f.it.offset++] = ARRAY_OP.ADD_REF;
            writeRef(f, f.childType, key.ref, true);
        }
        return;
    }

    const snapshot = entry.has(SNAPSHOT);
    if (snapshot) emitLiveChunk(f, forEachLiveWithCtx);
    for (const [key, op] of entry) {
        if (typeof key !== "number" || key === SNAPSHOT) continue; // identity keys only exist under array parents
        if (snapshot && op !== OPERATION.DELETE && fullSyncPasses(f, key)) continue; // the live chunk carried it
        const isSet = (f.kind === KIND_SCHEMA) ? schemaFieldIsSet(f, key) : refTarget[$getByIndex](key) != null;
        const operation = (isSet && op) || OPERATION.DELETE;
        if (f.lenPos === -1) openChunk(f);
        if (f.kind === KIND_SCHEMA) emitSchemaOp(f, key, operation);
        else emitKeyedOp(f, key, operation);
    }
}
