import { OPERATION } from './encoding/spec.js';
import { descriptorOf, fieldOf, isUnsetNumber, valueIfSet } from './encoder/EncodeDescriptor.js';
import { DEFAULT_VIEW_TAG, type DefinitionType } from "./annotations.js";

import { AssignableProps, NonFunctionPropNames, ToJSON } from './types/HelperTypes.js';

import { ChangeTree, createUntrackedChangeTree, createTree, IRef, Ref, stampTree, treeOf, defineRefAccessors, setTree, peekTree, refTreeOf, refIdOf } from './encoder/ChangeTree.js';
import { $changes, $deleteByIndex, $filter, $getByIndex, $refId, $reset, $schemaBase, $slots, $track, $values } from './types/symbols.js';
import { StateView } from './encoder/StateView.js';

import type { Decoder } from './decoder/Decoder.js';
import type { Metadata, MetadataField } from './Metadata.js';
import { getIndent } from './utils.js';
import { shadowMetadata } from './symbol.shim.js';

/**
 * Schema encoder / decoder
 */
export class Schema<C = any> implements IRef {
    declare static [Symbol.metadata]: Metadata;

    /** Prototype accessors over the private tree slot — see `defineRefAccessors`. */
    declare [$changes]: ChangeTree;
    declare [$refId]?: number;
    /**
     * The number fields and every other field, by field index — see
     * `$values` / `$slots`. An instance has each only when its class declares
     * such a field, and they are one array where it declares few numbers.
     */
    declare [$values]: number[];
    declare [$slots]: any[];

    /**
     * Initialize change tracking on this instance.
     * Field accessor descriptors (getter/setter) live on the prototype,
     * installed once at class-definition time. Per-instance work is limited
     * to allocating a tree ({@link createTree}) and a values array.
     *
     * Public entry point for classes that do NOT extend Schema
     * (`Metadata.setFields` on an external class), possibly called once per
     * level of their own inheritance chain. Schema's constructor and
     * `clone()` take `initializeOwn` instead.
     *
     * The tree lives in a private slot (see `stampTree`), invisible to
     * `assert.deepStrictEqual` / `util.inspect` — it has circular refs.
     */
    static initialize(instance: any) {
        // `Metadata.setFields` installs the accessors at class-definition time; this covers a class that skipped it
        if (!($changes in instance)) { defineRefAccessors(Object.getPrototypeOf(instance)); }
        const existing: any = peekTree(instance);
        if (existing === undefined) {
            stampTree(instance, createTree(instance)); // no slot yet: skips `setTree`'s second brand check
            return;
        }
        // Idempotent on an own TRACKED tree, so per-level calls keep fields
        // assigned between them; a decoder stub (`isTracked === false`) or a
        // foreign tree gets a fresh tree. Contract: `ChangeTree.values`.
        if (existing.ref === instance && existing.isTracked !== false) { return; }
        // a decoder stub of this instance hands its decoded fields to the new tree; another instance's tree is dropped
        setTree(instance, createTree(instance, (existing.ref === instance) ? existing : undefined));
    }

    /** Fast path of {@link Schema.initialize} for a Schema instance with no tree slot yet (the constructor's `this`, `clone()`'s `Object.create`) — `stampTree` throws otherwise. */
    private static initializeOwn(instance: any) {
        stampTree(instance, createTree(instance)); // the tree creates `$values` / `$slots`, sized to the class
    }

    /**
     * Decoder-side factory. Skips the user subclass ctor entirely —
     * decoder-built instances are passive mirrors of server state, so any
     * field initializer / ctor body work would be overwritten by the
     * decoded ADDs immediately after. The stub creates the fields like a
     * tracked tree does (`$values` / `$slots`, then the tree slot), so both
     * kinds of instance add their properties in one order.
     *
     * The `this:` constraint pins the return type to the concrete subclass
     * when called as `Player.initializeForDecoder()`, not the base Schema.
     */
    static initializeForDecoder<T extends Schema = Schema>(this: { prototype: T } & typeof Schema): T {
        const inst: any = Object.create(this.prototype);
        stampTree(inst, createUntrackedChangeTree(inst, descriptorOf(this)));
        return inst;
    }

    /**
     * Reset a DETACHED instance to construction defaults so it can be returned
     * to a {@link SchemaPool} and reused, avoiding the cost of `new`. Recurses
     * into ref-type fields (child Schemas / collections).
     *
     * Preconditions (enforced):
     * - The instance must be tracked (encoder-side), not a decoder mirror.
     * - The instance must NOT be shared across multiple parents.
     * - The instance must already be removed from its parent collection/field
     *   (so the encoder detached it: `root === undefined`).
     *
     * NOTE: primitive field values are NOT reset to class defaults — re-assign
     * the fields you care about when you reuse the instance (standard
     * object-pool discipline).
     */
    static reset(instance: Schema): void {
        const changeTree: ChangeTree = refTreeOf(instance);

        // Only tracked (encoder-side) instances are poolable. Decoder-side
        // instances carry an UntrackedChangeTree, which has no recycle().
        if (changeTree === undefined || typeof (changeTree as any).recycle !== "function") {
            throw new Error(`@colyseus/schema: Schema.reset() requires a tracked (encoder-side) instance.`);
        }

        // Instances reachable through more than one parent are unsafe to pool:
        // another owner may still hold this instance.
        if (changeTree.aux?.extraParents !== undefined) {
            throw new Error(`@colyseus/schema: cannot reset a shared instance (${instance.constructor.name}) with multiple parents.`);
        }

        (instance as any)[$reset]();
    }

    /**
     * Per-instance reset primitive (the recursive worker behind
     * {@link Schema.reset}). Resets ref-type children first (depth-first),
     * then recycles this instance's ChangeTree and drops its `$refId` so a
     * re-add is assigned a fresh refId exactly like a freshly constructed
     * instance. Dropping `$refId` is what makes instance reuse
     * wire-format-identical to `new T()`.
     */
    [$reset](): void {
        const desc = descriptorOf(this.constructor);
        const refIndexes = desc.refIndexes;
        const tree = treeOf(this);

        for (let i = 0; i < refIndexes.length; i++) {
            const child = fieldOf(desc, this, tree, refIndexes[i]);
            // ref fields hold a child Schema or collection (both implement
            // [$reset]); skip undefined/null. Optional-chain is a cheap guard.
            child?.[$reset]?.();
        }

        tree.recycle();
        // Clear the refId by ASSIGNMENT (not `delete`): `delete` would force the
        // instance into V8 dictionary mode, making release() as expensive as the
        // construction it saves. `=== undefined` in Root.add still assigns a fresh
        // refId exactly like a freshly-constructed instance.
    }

    /**
     * Check whether `type` describes a Schema *class* (a subclass
     * constructor carrying `Symbol.metadata`, as installed by `@type`).
     * Returns false for primitive type strings like `"number"`, descriptor
     * objects like `{ map: Player }`, and Schema *instances*.
     *
     * For the instance-level check — "is this value a Schema instance?" —
     * see {@link Schema.isSchema}.
     */
    static is(type: DefinitionType) {
        const m = (type as typeof Schema)[Symbol.metadata];
        return typeof m === "object" && m !== null;
    }

    /**
     * Check if a value is an *instance* of Schema. Uses duck-typing on
     * `.assign` to work across multiple `@colyseus/schema` versions that
     * may be loaded in the same process (e.g. bundled server types vs.
     * client types in a p2p setup).
     *
     * For the class-level check — "is this type a Schema subclass?" —
     * see {@link Schema.is}.
     *
     * @param obj Value to check
     * @returns true if the value is a Schema instance
     */
    static isSchema(obj: any): obj is Schema {
        return typeof obj?.assign === "function";
    }

    /**
     * Track property changes. Exposed as an override point so downstream
     * tools (debuggers, transparent proxies, custom instrumentation) can
     * intercept per-field writes. Hot-path code in `annotations.ts` calls
     * `(this.constructor as typeof Schema)[$track](...)` rather than
     * `changeTree.change(...)` directly so any subclass override wins.
     */
    static [$track] (changeTree: ChangeTree, index: number, operation: OPERATION = OPERATION.ADD) {
        changeTree.change(index, operation);
    }

    /**
     * Determine if a property must be filtered.
     * - If returns false, the property is NOT going to be encoded.
     * - If returns true, the property is going to be encoded.
     *
     * Encoding with "filters" happens in two steps:
     * - First, the encoder iterates over all "not owned" properties and encodes them.
     * - Then, the encoder iterates over all "owned" properties per instance and encodes them.
     */
    static [$filter] (ref: Schema, index: number, view: StateView) {
        const metadata: Metadata = (ref.constructor as typeof Schema)[Symbol.metadata];
        const tag = metadata[index]?.tag;

        if (view === undefined) {
            // shared pass/encode: encode if doesn't have a tag
            return tag === undefined;

        } else if (tag === undefined) {
            // view pass: no tag
            return true;

        } else if (tag === DEFAULT_VIEW_TAG) {
            // view pass: default tag
            return view.isChangeTreeVisible(refTreeOf(ref));

        } else {
            // view pass: custom tag (bitmask) — field's stored mask matches
            // if it shares any bit with a tag this view was add()ed with,
            // or a nested add() opened this field for the view.
            const tree = refTreeOf(ref);
            return view.hasTagOnTree(tree, tag) || view.isFieldOpen(tree, index);
        }
    }

    // allow inherited classes to have a constructor
    constructor(arg?: C) {
        Schema.initializeOwn(this);
        if (arg) {
            Schema.assignProps(this, arg);
        }
    }

    /**
     * Assign properties to the instance.
     * @param props Properties to assign to the instance
     * @returns
     */
    public assign<T extends Partial<this>>(props: AssignableProps<T>,): this {
        Schema.assignProps(this, props);
        return this;
    }

    /**
     * Writes each tracked field present on `source` through its setter, in
     * field-index order (ref fields attach, and get refIds, in that order),
     * then copies the remaining own properties (non-tracked fields).
     */
    protected static assignProps(target: any, source: any) {
        const desc = treeOf(target).encDescriptor ?? descriptorOf(target.constructor); // decoder stubs carry no descriptor
        const names = desc.names;
        const setters = desc.setters;
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (name === undefined) continue;
            const value = valueIfSet(source, name); // (a Schema as `source`: its unset numbers stay unset)
            if (value !== undefined) setters[i].call(target, value);
        }
        // Copy non-tracked own properties (e.g. `notSynched: true`).
        const metadata: Metadata = desc.metadata;
        const keys = Object.keys(source);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (metadata && metadata[key] !== undefined) { continue; }
            target[key] = source[key];
        }
    }

    /**
     * Restore the instance from JSON data.
     * @param jsonData JSON data to restore the instance from
     * @returns
     */
    public restore(jsonData: ToJSON<this>): this {
        const metadata: Metadata = (this.constructor as typeof Schema)[Symbol.metadata];

        for (const fieldIndex in metadata) {
            const field = metadata[fieldIndex as any as number];
            const fieldName = field.name as keyof this;
            const fieldType = field.type;
            const value = (jsonData as any)[fieldName];

            if (value === undefined || value === null) {
                continue;
            }

            if (typeof fieldType === "string") {
                // Primitive type: assign directly
                this[fieldName] = value;

            } else if (Schema.is(fieldType)) {
                // Schema type: create instance and restore
                const instance = new (fieldType as typeof Schema)();
                instance.restore(value);
                this[fieldName] = instance as any;

            } else if (typeof fieldType === "object") {
                // Collection types: { map: ... }, { array: ... }, etc.
                const collectionType = Object.keys(fieldType)[0] as string;
                const childType = (fieldType as any)[collectionType];

                if (collectionType === "map") {
                    const mapSchema = this[fieldName] as any;
                    for (const key in value) {
                        if (Schema.is(childType)) {
                            const childInstance = new (childType as typeof Schema)();
                            childInstance.restore(value[key]);
                            mapSchema.set(key, childInstance);
                        } else {
                            mapSchema.set(key, value[key]);
                        }
                    }

                } else if (collectionType === "array") {
                    const arraySchema = this[fieldName] as any;
                    for (let i = 0; i < value.length; i++) {
                        if (Schema.is(childType)) {
                            const childInstance = new (childType as typeof Schema)();
                            childInstance.restore(value[i]);
                            arraySchema.push(childInstance);
                        } else {
                            arraySchema.push(value[i]);
                        }
                    }

                } else if (collectionType === "stream") {
                    const streamSchema = this[fieldName] as any;
                    for (let i = 0; i < value.length; i++) {
                        const childInstance = new (childType as typeof Schema)();
                        childInstance.restore(value[i]);
                        streamSchema.add(childInstance);
                    }
                }
            }
        }

        return this;
    }

    /**
     * (Server-side): Flag a property to be encoded for the next patch.
     * @param instance Schema instance
     * @param property string representing the property name, or number representing the index of the property.
     * @param operation OPERATION to perform (detected automatically)
     */
    public setDirty<K extends NonFunctionPropNames<this>>(property: K | number, operation?: OPERATION) {
        const metadata: Metadata = (this.constructor as typeof Schema)[Symbol.metadata];
        treeOf(this).change(
            metadata[metadata[property as string]].index,
            operation
        );
    }

    // ────────────────────────────────────────────────────────────────────
    // Change-tracking control API
    //
    // By default, every mutation to a @type() property is automatically
    // recorded as a change. These methods let you opt out for bulk-load
    // scenarios or custom batching.
    //
    // @example
    //   // Bulk-load without emitting changes:
    //   player.untracked(() => {
    //     player.hp = 100;
    //     player.name = "alice";
    //   });
    //
    //   // Pause / resume pattern:
    //   player.pauseTracking();
    //   player.hp = 100;   // not tracked
    //   player.resumeTracking();
    //   player.hp = 50;    // tracked
    // ────────────────────────────────────────────────────────────────────

    /** Stop recording mutations until resumeTracking() is called. */
    public pauseTracking(): void {
        treeOf(this).pause();
    }

    /** Re-enable automatic change tracking. */
    public resumeTracking(): void {
        treeOf(this).resume();
    }

    /**
     * Run `fn` with change tracking paused, then resume.
     * Returns the function's return value. Safe to nest.
     */
    public untracked<T>(fn: () => T): T {
        return treeOf(this).untracked(fn);
    }

    /** True while tracking is paused. */
    public get isTrackingPaused(): boolean {
        return treeOf(this).paused;
    }

    clone (): this {
        // Create instance without calling custom constructor
        const cloned = Object.create(this.constructor.prototype);
        Schema.initializeOwn(cloned);

        // TODO: clone all properties, not only annotated ones
        const desc = treeOf(cloned).encDescriptor ?? descriptorOf(cloned.constructor);
        const names = desc.names;
        const setters = desc.setters;
        const tree = treeOf(this);
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (name === undefined) continue;
            let value = fieldOf(desc, this, tree, i);
            if (value === undefined) continue; // already unset on a fresh instance
            if (typeof value === "object" && typeof value?.clone === "function") value = value.clone();
            setters[i].call(cloned, value);
        }

        return cloned;
    }

    toJSON (this: any): ToJSON<this> {
        const obj: any = {};
        const metadata = this.constructor[Symbol.metadata];
        const desc = descriptorOf(this.constructor);
        const tree = treeOf(this);
        for (const index in metadata) {
            const field = metadata[index] as MetadataField;
            if (field.deprecated) continue;
            const fieldName = field.name;
            const value = this[fieldName];
            if (value === null || value === undefined) continue;
            // a number field reads 0 while unset: only one that holds a value is reported
            if (value === 0 && isUnsetNumber(desc, tree, field.index)) continue;
            obj[fieldName] = (typeof (value['toJSON']) === "function") ? value['toJSON']() : value;
        }
        return obj;
    }

    /**
     * Used in tests only
     * @internal
     */
    discardAllChanges() {
        treeOf(this).discardAll();
    }

    [$getByIndex](index: number): any {
        return fieldOf(descriptorOf(this.constructor), this, treeOf(this), index);
    }

    [$deleteByIndex](index: number): void {
        const metadata: Metadata = (this.constructor as typeof Schema)[Symbol.metadata];
        this[metadata[index].name as keyof this] = undefined;
    }

    /**
     * Inspect the `refId` of all Schema instances in the tree. Optionally display the contents of the instance.
     *
     * @param ref Schema instance
     * @param showContents display JSON contents of the instance
     * @returns
     */
    static debugRefIds<T extends Schema>(ref: T, showContents: boolean = false, level: number = 0, decoder?: Decoder, keyPrefix: string = "") {
        const contents = (showContents) ? ` - ${JSON.stringify(ref.toJSON())}` : "";
        const changeTree: ChangeTree = refTreeOf(ref);

        const refId = refIdOf(ref);
        const root = (decoder) ? decoder.root : changeTree.root;

         // log reference count if > 1
        // encoder Root and decoder ReferenceTracker: both a RefTable
        const count: number | undefined = root?.refCount.get(refId);
        const refCount = (count > 1)
            ? ` [×${count}]`
            : '';

        let output = `${getIndent(level)}${keyPrefix}${ref.constructor.name} (refId: ${refId})${refCount}${contents}\n`;

        changeTree.forEachChild((childChangeTree, indexOrKey) => {
            let key = indexOrKey;
            if (typeof indexOrKey === 'number' && (ref as any)['keyByIndex'] !== undefined) {
                // MapSchema
                key = (ref as any)['keyByIndex'].get(indexOrKey) ?? indexOrKey;
            }
            const keyPrefix = ((ref as any)['forEach'] !== undefined && key !== undefined) ? `["${key}"]: ` : "";
            output += this.debugRefIds(childChangeTree.ref, showContents, level + 1, decoder, keyPrefix);
        });

        return output;
    }

    /**
     * @param changeSet
     *  - "changes": iterate the current-tick dirty queue (per-tick encode order)
     *  - "allChanges" / "allFilteredChanges" (legacy): structurally walk the
     *    tree in DFS preorder (matches the order in which full-sync emits
     *    trees). The two legacy modes differ by which side of the filter
     *    split they include.
     */
    static debugRefIdEncodingOrder<T extends Ref>(
        ref: T,
        changeSet: "changes" | "allChanges" | "allFilteredChanges" = 'allChanges'
    ) {
        const encodeOrder: number[] = [];
        const rootChangeTree = refTreeOf(ref);

        if (changeSet === "changes") {
            const queue = rootChangeTree.root.changes;
            const queued = queue.dense();
            for (let i = 0; i < queue.length; i++) encodeOrder.push(queued[i].refId);
            return encodeOrder;
        }

        // Full-sync modes: DFS preorder from root, filtered by tree's
        // filter-status to match the unfiltered / filtered split.
        const wantFiltered = (changeSet === "allFilteredChanges");
        const visited = new Set<ChangeTree>();
        const walk = (changeTree: ChangeTree) => {
            if (visited.has(changeTree)) return;
            visited.add(changeTree);
            if (changeTree.isFiltered === wantFiltered) {
                encodeOrder.push(changeTree.refId);
            }
            changeTree.forEachChild((child, _) => walk(child));
        };
        walk(rootChangeTree);
        return encodeOrder;
    }

    static debugRefIdsFromDecoder(decoder: Decoder) {
        return this.debugRefIds(decoder.state, false, 0, decoder);
    }

    /**
     * Return a string representation of the changes on a Schema instance.
     * The list of changes is cleared after each encode.
     *
     * @param instance Schema instance
     * @param isEncodeAll Return "full encode" instead of current change set.
     * @returns
     */
    static debugChanges<T extends Ref>(instance: T, isEncodeAll: boolean = false) {
        const changeTree: ChangeTree = refTreeOf(instance);
        const label = isEncodeAll ? "allChanges" : "changes";
        let output = `${instance.constructor.name} (${refIdOf(instance)}) -> .${label}:\n`;

        if (isEncodeAll) {
            changeTree.forEachLive((index) => {
                output += `- [${index}]: ADD (${JSON.stringify(changeTree.getValue(Number(index), true))})\n`;
            });
        } else {
            changeTree.forEach((index, op) => {
                if (index < 0 || !op) return;
                output += `- [${index}]: ${OPERATION[op]} (${JSON.stringify(changeTree.getValue(Number(index), false))})\n`;
            });
        }

        return output;
    }

}

defineRefAccessors(Schema.prototype);
// `declare static` above types the slot without emitting one, under either
// `useDefineForClassFields` setting — this is its only runtime source.
// Subclasses inherit it from here; collections get theirs via `registerType`.
shadowMetadata(Schema);
Object.defineProperty(Schema, $schemaBase, { value: true });

/** The `Schema` base of any copy of this library loaded in the process (subclasses only inherit the brand). */
export const isSchemaBase = (klass: any): boolean => Object.prototype.hasOwnProperty.call(klass, $schemaBase);
