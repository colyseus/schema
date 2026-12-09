import { Metadata } from "../../Metadata.js";
import { refIdOf, decodedRefIdOf } from "../../encoder/ChangeTree.js";
import { valueIfSet } from "../../encoder/EncodeDescriptor.js";
import { Collection, NonFunctionPropNames, CollectionLike } from "../../types/HelperTypes.js";
import type { IRef, Ref } from "../../encoder/ChangeTree.js";
import { Decoder } from "../Decoder.js";
import { DataChange } from "../DecodeOperation.js";
import { OPERATION } from "../../encoding/spec.js";
import { Schema } from "../../Schema.js";
import { $dispatchedGen, $listenedOnly, $onChange, $onRemove } from "../../types/symbols.js";
import { MapSchema } from "../../types/custom/MapSchema.js";
import { ArraySchema } from "../../types/custom/ArraySchema.js";
import { getDecoderStateCallbacks, type SchemaCallbackProxy } from "./getDecoderStateCallbacks.js";
import { getRawChangesCallback } from "./RawChanges.js";
import type { CollectionCallbacks, SchemaCallbacks } from "../ReferenceTracker.js";

//
// C#-style Callbacks API (https://docs.colyseus.io/state/callbacks)
//
// Key features:
// - Uses string property names with TypeScript auto-completion
// - Parameter order (value, key) for onAdd/onRemove callbacks
// - Overloaded methods for nested instance callbacks
//

type PropertyChangeCallback<K> = (currentValue: K, previousValue: K) => void;
type KeyValueCallback<K, V> = (key: K, value: V) => void;
type ValueKeyCallback<V, K> = (value: V, key: K) => void;
type InstanceChangeCallback = () => void;

type PublicPropNames<T> = NonFunctionPropNames<T> & string;

// Extract only properties that extend Collection
type CollectionPropNames<T> = {
    [K in keyof T]: T[K] extends CollectionLike<any, any> ? K : never
}[keyof T] & string;

// Infer the value type of a collection property
type CollectionValueType<T, K extends keyof T> =
    T[K] extends MapSchema<infer V, any> ? V :
    T[K] extends ArraySchema<infer V> ? V :
    T[K] extends CollectionLike<any, infer V, any> ? V : never;

// Infer the key type of a collection property
type CollectionKeyType<T, K extends keyof T> =
    T[K] extends MapSchema<any, infer Key> ? Key :
    T[K] extends ArraySchema<any> ? number :
    T[K] extends CollectionLike<infer Key, any, any> ? Key : never;

export class StateCallbackStrategy<TState extends IRef> {
    protected decoder: Decoder<TState>;
    protected isTriggering: boolean = false;
    /** The batch being dispatched and the change currently dispatched (see `hasPendingChange`). */
    protected batch: DataChange[] | null = null;
    protected batchIndex: number = 0;

    constructor(decoder: Decoder<TState>) {
        this.decoder = decoder;
        const dispatch: any = this.triggerChanges.bind(this);
        dispatch[$listenedOnly] = true;
        decoder.triggerChanges = dispatch;
    }

    protected get callbacks() {
        return this.decoder.root.callbacks;
    }

    protected get state() {
        return this.decoder.state;
    }

    protected addCallback(
        refId: number,
        operationOrProperty: OPERATION | string,
        handler: Function
    ): () => void {
        const $root = this.decoder.root;
        return $root.addCallback(refId, operationOrProperty, handler);
    }

    protected addCallbackOrWaitCollectionAvailable<TInstance extends IRef, TReturn extends Ref>(
        instance: TInstance,
        propertyName: string,
        operation: OPERATION,
        handler: Function,
        immediate: boolean = true
    ): () => void {
        let removeHandler: () => void = () => {};
        const removeOnAdd = () => removeHandler();

        const collection = (instance as any)[propertyName] as TReturn;

        // Collection not available yet. Listen for its availability before attaching the handler.
        if (!collection || refIdOf(collection) === undefined) {
            let removePropertyCallback: () => void;
            removePropertyCallback = this.addCallback(
                refIdOf(instance)!,
                propertyName,
                (value: TReturn, _: TReturn) => {
                    if (value !== null && value !== undefined) {
                        // Remove the property listener now that collection is available
                        removePropertyCallback();
                        removeHandler = this.addCallback(refIdOf(value)!, operation, handler);
                    }
                }
            );
            removeHandler = removePropertyCallback;
            return removeOnAdd;

        } else {
            //
            // Call immediately if collection is already available, if it's an ADD operation.
            //
            immediate = immediate && this.isTriggering === false;

            if (operation === OPERATION.ADD && immediate) {
                (collection as Collection<any, any>).forEach((value: any, key: any) => {
                    handler(value, key);
                });
            }

            return this.addCallback(refIdOf(collection)!, operation, handler);
        }
    }

    /**
     * Listen to property changes on the root state.
     */
    listen<K extends PublicPropNames<TState>>(
        property: K,
        handler: PropertyChangeCallback<TState[K]>,
        immediate?: boolean
    ): () => void;

    /**
     * Listen to property changes on a nested instance.
     */
    listen<TInstance, K extends PublicPropNames<TInstance>>(
        instance: TInstance,
        property: K,
        handler: PropertyChangeCallback<TInstance[K]>,
        immediate?: boolean
    ): () => void;

    listen(...args: any[]): () => void {
        if (typeof args[0] === 'string') {
            // listen(property, handler, immediate?)
            return this.listenInstance(this.state, args[0], args[1], args[2]);
        } else {
            // listen(instance, property, handler, immediate?)
            return this.listenInstance(args[0], args[1], args[2], args[3]);
        }
    }

    protected listenInstance<TInstance extends IRef>(
        instance: TInstance,
        propertyName: string,
        handler: PropertyChangeCallback<any>,
        immediate: boolean = true
    ): () => void {
        // While a batch dispatches, a `listen()` registered from inside a
        // callback fires immediately only if no later change for the same
        // field is pending — that change will call it instead. (A shared
        // instance bound twice in one batch: the second binding's listener
        // still sees the value the first binding's body delivered.)
        if (immediate && this.isTriggering) {
            immediate = !this.hasPendingChange(refIdOf(instance)!, propertyName);
        }

        //
        // Call handler immediately if property is already available.
        //
        const currentValue = valueIfSet(instance, propertyName);
        if (immediate && currentValue !== null && currentValue !== undefined) {
            handler(currentValue, undefined as any);
        }

        return this.addCallback(refIdOf(instance)!, propertyName, handler);
    }

    /**
     * Listen to any property change on an instance.
     */
    onChange<TInstance extends object>(
        instance: TInstance,
        handler: InstanceChangeCallback
    ): () => void;

    /**
     * Listen to item changes in a collection on root state.
     */
    onChange<K extends CollectionPropNames<TState>>(
        property: K,
        handler: KeyValueCallback<CollectionKeyType<TState, K>, CollectionValueType<TState, K>>
    ): () => void;

    /**
     * Listen to item changes in a nested collection.
     */
    onChange<TInstance extends object, K extends CollectionPropNames<TInstance>>(
        instance: TInstance,
        property: K,
        handler: KeyValueCallback<CollectionKeyType<TInstance, K>, CollectionValueType<TInstance, K>>
    ): () => void;

    onChange(...args: any[]): () => void {
        if (args.length === 2 && typeof args[0] !== 'string') {
            // onChange(instance, handler) - instance change
            const instance = args[0] as Schema;
            const handler = args[1] as InstanceChangeCallback;
            return this.addCallback(refIdOf(instance)!, OPERATION.REPLACE, handler);
        }

        if (typeof args[0] === 'string') {
            // onChange(property, handler) - collection on root state
            return this.addCallbackOrWaitCollectionAvailable(
                this.state,
                args[0],
                OPERATION.REPLACE,
                args[1]
            );
        } else {
            // onChange(instance, property, handler) - nested collection
            return this.addCallbackOrWaitCollectionAvailable(
                args[0],
                args[1],
                OPERATION.REPLACE,
                args[2]
            );
        }
    }

    /**
     * Listen to items added to a collection on root state.
     */
    onAdd<K extends CollectionPropNames<TState>>(
        property: K,
        handler: ValueKeyCallback<CollectionValueType<TState, K>, CollectionKeyType<TState, K>>,
        immediate?: boolean
    ): () => void;

    /**
     * Listen to items added to a nested collection.
     */
    onAdd<TInstance, K extends CollectionPropNames<TInstance>>(
        instance: TInstance,
        property: K,
        handler: ValueKeyCallback<CollectionValueType<TInstance, K>, CollectionKeyType<TInstance, K>>,
        immediate?: boolean
    ): () => void;

    onAdd(...args: any[]): () => void {
        if (typeof args[0] === 'string') {
            // onAdd(property, handler, immediate?) - collection on root state
            return this.addCallbackOrWaitCollectionAvailable(
                this.state,
                args[0],
                OPERATION.ADD,
                args[1],
                args[2] !== false
            );
        } else {
            // onAdd(instance, property, handler, immediate?) - nested collection
            return this.addCallbackOrWaitCollectionAvailable(
                args[0],
                args[1],
                OPERATION.ADD,
                args[2],
                args[3] !== false
            );
        }
    }

    /**
     * Listen to items removed from a collection on root state.
     */
    onRemove<K extends CollectionPropNames<TState>>(
        property: K,
        handler: ValueKeyCallback<CollectionValueType<TState, K>, CollectionKeyType<TState, K>>
    ): () => void;

    /**
     * Listen to items removed from a nested collection.
     */
    onRemove<TInstance, K extends CollectionPropNames<TInstance>>(
        instance: TInstance,
        property: K,
        handler: ValueKeyCallback<CollectionValueType<TInstance, K>, CollectionKeyType<TInstance, K>>
    ): () => void;

    onRemove(...args: any[]): () => void {
        if (typeof args[0] === 'string') {
            // onRemove(property, handler) - collection on root state
            return this.addCallbackOrWaitCollectionAvailable(
                this.state,
                args[0],
                OPERATION.DELETE,
                args[1]
            );
        } else {
            // onRemove(instance, property, handler) - nested collection
            return this.addCallbackOrWaitCollectionAvailable(
                args[0],
                args[1],
                OPERATION.DELETE,
                args[2]
            );
        }
    }

    /**
     * Bind properties from a Schema instance to a target object.
     * Changes will be automatically reflected on the target object.
     */
    bindTo<TInstance, TTarget>(
        from: TInstance,
        to: TTarget,
        properties?: string[],
        immediate: boolean = true
    ): () => void {
        const metadata: Metadata = (from.constructor as typeof Schema)[Symbol.metadata];

        // If no properties specified, bind all properties
        if (!properties) {
            properties = Object.keys(metadata)
                .filter(key => !isNaN(Number(key)))
                .map((index) => metadata[index as any as number].name);
        }

        const action = () => {
            for (const prop of properties!) {
                const fromValue = valueIfSet(from, prop);
                if (fromValue !== undefined) {
                    (to as any)[prop] = fromValue;
                }
            }
        };

        if (immediate) {
            action();
        }

        return this.addCallback(refIdOf(from)!, OPERATION.REPLACE, action);
    }

    /** True iff a change for (`refId`, `field`) is still ahead in the batch being dispatched. */
    protected hasPendingChange(refId: number, field: string): boolean {
        const batch = this.batch;
        if (batch === null) return false;
        for (let i = this.batchIndex + 1, l = batch.length; i < l; i++) {
            const change = batch[i];
            if (change.refId === refId && change.field === field) return true;
        }
        return false;
    }

    protected triggerChanges(allChanges: DataChange[]): void {
        const callbacks = this.callbacks;
        const gen = ++this.decoder.root.dispatchGen;
        this.batch = allChanges;

        // Flag stays set for the whole dispatch pass — any `listen()` /
        // `onAdd(...)` registered while a callback is firing needs to
        // suppress its immediate-trigger. One toggle per pass is enough;
        // every callback invocation below is wrapped in try/catch so
        // nothing bubbles out to leave the flag stuck.
        this.isTriggering = true;

        for (let i = 0, l = allChanges.length; i < l; i++) {
            const change = allChanges[i];
            const refId = change.refId;
            const ref = change.ref;
            this.batchIndex = i;

            const $callbacks = callbacks.get(refId);
            if (!$callbacks) {
                continue;
            }

            //
            // trigger onRemove on child structure.
            //
            if (
                (change.op & OPERATION.DELETE) === OPERATION.DELETE &&
                Schema.isSchema(change.previousValue)
            ) {
                const childRefId = decodedRefIdOf(change.previousValue)!;
                const deleteCallbacks = (callbacks.get(childRefId) as SchemaCallbacks)?.[$onRemove];
                if (deleteCallbacks) {
                    for (let j = deleteCallbacks.length - 1; j >= 0; j--) {
                        try { deleteCallbacks[j](); } catch (e) { console.error(e); }
                    }
                }
            }

            if (Schema.isSchema(ref)) {
                //
                // Handle Schema instance
                //

                // trigger onChange, once per batch (only tables with an onChange list carry the stamp)
                const schemaCallbacks = $callbacks as SchemaCallbacks;
                const replaceCallbacks = schemaCallbacks[$onChange];
                if (replaceCallbacks !== undefined && schemaCallbacks[$dispatchedGen] !== gen) {
                    schemaCallbacks[$dispatchedGen] = gen;
                    for (let j = replaceCallbacks.length - 1; j >= 0; j--) {
                        try { replaceCallbacks[j](); } catch (e) { console.error(e); }
                    }
                }

                // trigger field callbacks
                const fieldCallbacks = schemaCallbacks[change.field];
                if (fieldCallbacks) {
                    for (let j = fieldCallbacks.length - 1; j >= 0; j--) {
                        try { fieldCallbacks[j](change.value, change.previousValue); } catch (e) { console.error(e); }
                    }
                }

            } else {
                //
                // Handle collection of items
                //
                const dynamicIndex = change.dynamicIndex ?? change.field;
                const collectionCallbacks = $callbacks as CollectionCallbacks;

                if ((change.op & OPERATION.DELETE) === OPERATION.DELETE) {
                    // DELETE can arrive with `previousValue === undefined` in two
                    // legitimate cases — neither is fixable decoder-side:
                    //   1. DELETE_AND_ADD (op byte 192) for an index/refId the
                    //      decoder never held — e.g. a client whose @view
                    //      subscription just began sees the replacement op
                    //      first. `previousValue` is undefined; `value` is the
                    //      newly-decoded instance. The ADD half still fires below.
                    //   2. DELETE_BY_REFID (decodeArray, DecodeOperation.ts) for
                    //      a filtered ArraySchema ref that was never ADDed on
                    //      this decoder. That push site is unconditional because
                    //      `removeRef` has already run; raw-change observers
                    //      still want the event even with unknown previousValue.
                    // The guard prevents `onRemove(undefined, key)` from firing.
                    if (change.previousValue !== undefined) {
                        // trigger onRemove (value, key)
                        const deleteCallbacks = collectionCallbacks.onRemove;
                        if (deleteCallbacks) {
                            for (let j = deleteCallbacks.length - 1; j >= 0; j--) {
                                try { deleteCallbacks[j](change.previousValue, dynamicIndex); } catch (e) { console.error(e); }
                            }
                        }
                    }

                    // Handle DELETE_AND_ADD operation
                    if ((change.op & OPERATION.ADD) === OPERATION.ADD) {
                        const addCallbacks = collectionCallbacks.onAdd;
                        if (addCallbacks) {
                            for (let j = addCallbacks.length - 1; j >= 0; j--) {
                                try { addCallbacks[j](change.value, dynamicIndex); } catch (e) { console.error(e); }
                            }
                        }
                    }

                } else if (
                    (change.op & OPERATION.ADD) === OPERATION.ADD &&
                    change.previousValue !== change.value
                ) {
                    // trigger onAdd (value, key)
                    const addCallbacks = collectionCallbacks.onAdd;
                    if (addCallbacks) {
                        for (let j = addCallbacks.length - 1; j >= 0; j--) {
                            try { addCallbacks[j](change.value, dynamicIndex); } catch (e) { console.error(e); }
                        }
                    }
                }

                // trigger onChange (key, value)
                if (change.value !== change.previousValue) {
                    const replaceCallbacks = collectionCallbacks.onChange;
                    if (replaceCallbacks) {
                        for (let j = replaceCallbacks.length - 1; j >= 0; j--) {
                            try { replaceCallbacks[j](dynamicIndex, change.value); } catch (e) { console.error(e); }
                        }
                    }
                }
            }
        }

        this.isTriggering = false;
        this.batch = null;
    }
}

/** A Decoder of any library copy. */
const isDecoder = (x: any): x is Decoder<any> => x instanceof Decoder || (typeof x.decode === "function" && x.root !== undefined);

/**
 * Factory class for retrieving the callbacks API.
 */
export const Callbacks = {
    /**
     * Get the new callbacks standard API.
     *
     * Usage:
     * ```ts
     * const callbacks = Callbacks.get(roomOrDecoder);
     *
     * // Listen to property changes
     * callbacks.listen("currentTurn", (currentValue, previousValue) => { ... });
     *
     * // Listen to collection additions
     * callbacks.onAdd("entities", (entity, sessionId) => {
     *     // Nested property listening
     *     callbacks.listen(entity, "hp", (currentHp, previousHp) => { ... });
     * });
     *
     * // Listen to collection removals
     * callbacks.onRemove("entities", (entity, sessionId) => { ... });
     *
     * // Listen to any property change on an instance
     * callbacks.onChange(entity, () => { ... });
     *
     * // Bind properties to another object
     * callbacks.bindTo(player, playerVisual);
     * ```
     *
     * @param roomOrDecoder - Room or Decoder instance to get the callbacks for.
     * @returns the new callbacks standard API.
     */
    get<T extends IRef>(
        roomOrDecoder: Decoder<T> | { serializer: { decoder: Decoder<T> } } | { state: T; serializer: object }
    ): StateCallbackStrategy<T> {
        if (isDecoder(roomOrDecoder)) {
            return new StateCallbackStrategy<T>(roomOrDecoder);

        } else if ('decoder' in roomOrDecoder.serializer) {
            return new StateCallbackStrategy<T>(roomOrDecoder.serializer.decoder);

        } else {
            throw new Error('Invalid room or decoder');
        }
    },

    /**
     * Get the legacy callbacks API.
     *
     * We aim to deprecate this API on 1.0, and iterate on improving Callbacks.get() API.
     *
     * @param roomOrDecoder - Room or Decoder instance to get the legacy callbacks for.
     * @returns the legacy callbacks API.
     */
    getLegacy<T extends Schema>(
        roomOrDecoder: Decoder<T> | { serializer: { decoder: Decoder<T> } } | { state: T; serializer: object }
    ): SchemaCallbackProxy<T> {
        if (isDecoder(roomOrDecoder)) {
            return getDecoderStateCallbacks(roomOrDecoder);

        } else if ('decoder' in roomOrDecoder.serializer) {
            return getDecoderStateCallbacks((roomOrDecoder.serializer as { decoder: Decoder<T> }).decoder);
        }

        throw new Error('Invalid room or decoder');
    },

    getRawChanges(decoder: Decoder, callback: (changes: DataChange[]) => void) {
        return getRawChangesCallback(decoder, callback);
    }
};

