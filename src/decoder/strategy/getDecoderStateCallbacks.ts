import { Metadata } from "../../Metadata.js";
import { NonFunctionNonPrimitivePropNames, NonFunctionPropNames, CollectionLike } from "../../types/HelperTypes.js";
import { Ref, refIdOf, decodedRefIdOf } from "../../encoder/ChangeTree.js";
import { valueIfSet } from "../../encoder/EncodeDescriptor.js";
import { Decoder } from "../Decoder.js";
import { DataChange } from "../DecodeOperation.js";
import { OPERATION } from "../../encoding/spec.js";
import { Schema } from "../../Schema.js";
import { $dispatchedGen, $listenedOnly, $onChange, $onRemove } from "../../types/symbols.js";
import type { CollectionCallbacks, SchemaCallbacks } from "../ReferenceTracker.js";
import type { DefinitionType } from "../../annotations.js";

//
// Discussion: https://github.com/colyseus/schema/issues/155
//
// Main points:
// - Decouple structures from their callbacks.
// - Registering deep callbacks can be confusing.
// - Avoid closures by allowing to pass a context. (https://github.com/colyseus/schema/issues/155#issuecomment-1804694081)
//

/**
 * TODO: define a schema interface, which even having duplicate definitions, it could be used to get the callback proxy.
 *
 * ```ts
 *     export type SchemaCallbackProxy<RoomState> = (<T extends Schema>(instance: T) => CallbackProxy<T>);
 * ```
 */
export type SchemaCallbackProxy<RoomState> = (<T>(instance: T) => CallbackProxy<T>);
export type GetCallbackProxy = SchemaCallbackProxy<any>; // workaround for compatibility for < colyseus.js0.16.6. Remove me on next major release.

export type CallbackProxy<T> = unknown extends T // is "any"?
    ? SchemaCallback<T> & CollectionCallback<any, any>
    : T extends CollectionLike<infer K, infer V, infer _>
        ? CollectionCallback<K, V>
        : SchemaCallback<T>;

export type SchemaCallback<T> = {
    /**
     * Trigger callback when value of a property changes.
     *
     * @param prop name of the property
     * @param callback callback to be triggered on property change
     * @param immediate trigger immediatelly if property has been already set.
     * @return callback to detach the listener
     */
    listen<K extends NonFunctionPropNames<T>>(
        prop: K,
        callback: (value: T[K], previousValue: T[K]) => void,
        immediate?: boolean,
    ): () => void;

    /**
     * Trigger callback whenever any property changed within this instance.
     *
     * @param prop name of the property
     * @param callback callback to be triggered on property change
     * @param immediate trigger immediatelly if property has been already set.
     * @return callback to detach the listener
     */
    onChange(callback: () => void): () => void;

    /**
     * Bind properties to another object. Changes on the properties will be reflected on the target object.
     *
     * @param targetObject object to bind properties to
     * @param properties list of properties to bind. If not provided, all properties will be bound.
     */
    bindTo(targetObject: any, properties?: Array<NonFunctionPropNames<T>>): void;
} & {
    [K in NonFunctionNonPrimitivePropNames<T>]: CallbackProxy<T[K]>;
}

export type CollectionCallback<K, V> = {
    /**
     * Trigger callback when an item has been added to the collection.
     *
     * @param callback
     * @param immediate
     * @return callback to detach the onAdd listener
     */
    onAdd(callback: (item: V, index: K) => void, immediate?: boolean): () => void;

    /**
     * Trigger callback when an item has been removed to the collection.
     *
     * @param callback
     * @return callback to detach the onRemove listener
     */
    onRemove(callback: (item: V, index: K) => void): () => void;

    /**
     * Trigger callback when the value on a key has changed.
     *
     * THIS METHOD IS NOT RECURSIVE!
     * If you want to listen to changes on individual items, you need to attach callbacks to the them directly inside the `onAdd` callback.
     *
     * @param callback
     * @return callback to detach the onChange listener
     */
    onChange(callback: (item: V, index: K) => void): () => void;
};

type OnInstanceAvailableCallback = (callback: (ref: Ref, existing: boolean) => void) => void;

type CallContext = {
    instance?: any,
    parentInstance?: any,
    onInstanceAvailable?: OnInstanceAvailableCallback,
}

/**
 * The items a collection already holds, to a newly registered `onAdd`
 * handler. An array goes by index: `forEach` would put a closure between
 * the loop and the handler, one more call per item.
 */
export function callWithExistingItems(collection: any, handler: (value: any, key: any) => void): void {
    if (Array.isArray(collection)) {
        for (let i = 0, len = collection.length; i < len; i++) handler(collection[i], i);
    } else {
        collection.forEach((value: any, key: any) => handler(value, key));
    }
}

/**
 * Legacy callback system
 *
 * @param decoder
 * @returns
 */
export function getDecoderStateCallbacks<T extends Schema>(decoder: Decoder<T>): SchemaCallbackProxy<T> {
    const $root = decoder.root;
    const callbacks = $root.callbacks;

    const onAddCalls: WeakMap<Function, boolean> = new WeakMap();
    let currentOnAddCallback: Function | undefined;

    // The batch being dispatched: a `listen()` registered from inside a
    // callback fires immediately only if no later change for the same field
    // is still ahead (that change calls it instead). Covers both #147 (a
    // listen registered inside onAdd, whose field follows in the batch) and
    // a shared instance bound twice in one batch (the second binding's
    // listener still sees the value the first binding delivered).
    let currentBatch: DataChange[] | null = null;
    let currentBatchIndex = 0;
    const hasPendingChange = (refId: number, field: string): boolean => {
        const batch = currentBatch;
        if (batch === null) return false;
        for (let i = currentBatchIndex + 1, l = batch.length; i < l; i++) {
            const change = batch[i];
            if (change.refId === refId && change.field === field) return true;
        }
        return false;
    };

    const dispatch: any = function (allChanges: DataChange[]) {
        const gen = ++$root.dispatchGen;
        currentBatch = allChanges;

        for (let i = 0, l = allChanges.length; i < l; i++) {
            const change = allChanges[i];
            currentBatchIndex = i;
            const refId = change.refId;
            const ref = change.ref;
            const $callbacks = callbacks.get(refId);

            if (!$callbacks) { continue; }

            //
            // trigger onRemove on child structure.
            //
            if (
                (change.op & OPERATION.DELETE) === OPERATION.DELETE &&
                Schema.isSchema(change.previousValue)
            ) {
                const deleteCallbacks = (callbacks.get(decodedRefIdOf(change.previousValue)!) as SchemaCallbacks)?.[$onRemove];
                for (let i = deleteCallbacks?.length - 1; i >= 0; i--) {
                    deleteCallbacks[i]();
                }
            }

            if (Schema.isSchema(ref)) {
                //
                // Handle schema instance
                //

                // trigger onChange, once per batch (only tables with an onChange list carry the stamp)
                const schemaCallbacks = $callbacks as SchemaCallbacks;
                const replaceCallbacks = schemaCallbacks[$onChange];
                if (replaceCallbacks !== undefined && schemaCallbacks[$dispatchedGen] !== gen) {
                    schemaCallbacks[$dispatchedGen] = gen;
                    for (let i = replaceCallbacks.length - 1; i >= 0; i--) {
                        replaceCallbacks[i]();
                    }
                }

                if (schemaCallbacks.hasOwnProperty(change.field)) {
                    const fieldCallbacks = schemaCallbacks[change.field];
                    for (let i = fieldCallbacks?.length - 1; i >= 0; i--) {
                        fieldCallbacks[i](change.value, change.previousValue);
                    }
                }


            } else {
                //
                // Handle collection of items
                //
                const collectionCallbacks = $callbacks as CollectionCallbacks;

                if ((change.op & OPERATION.DELETE) === OPERATION.DELETE) {
                    // DELETE can arrive with `previousValue === undefined` in
                    // two legitimate cases — neither is fixable decoder-side:
                    //   1. DELETE_AND_ADD (op byte 192) for an index/refId the
                    //      decoder never held (e.g. a client whose @view
                    //      subscription just began sees the replacement op
                    //      first). The ADD half still fires below.
                    //   2. DELETE_BY_REFID (decodeArray) for a filtered
                    //      ArraySchema ref that was never ADDed on this
                    //      decoder; that push site is unconditional.
                    // The guard prevents `onRemove(undefined, key)` from firing.
                    if (change.previousValue !== undefined) {
                        // triger onRemove
                        const deleteCallbacks = collectionCallbacks.onRemove;
                        for (let i = deleteCallbacks?.length - 1; i >= 0; i--) {
                            deleteCallbacks[i](change.previousValue, change.dynamicIndex ?? change.field);
                        }
                    }

                    // Handle DELETE_AND_ADD operations
                    if ((change.op & OPERATION.ADD) === OPERATION.ADD) {
                        const addCallbacks = collectionCallbacks.onAdd;
                        for (let i = addCallbacks?.length - 1; i >= 0; i--) {
                            addCallbacks[i](change.value, change.dynamicIndex ?? change.field);
                        }
                    }

                } else if (
                    (change.op & OPERATION.ADD) === OPERATION.ADD &&
                    change.previousValue !== change.value
                ) {
                    // triger onAdd
                    const addCallbacks = collectionCallbacks.onAdd;
                    for (let i = addCallbacks?.length - 1; i >= 0; i--) {
                        addCallbacks[i](change.value, change.dynamicIndex ?? change.field);
                    }
                }

                // trigger onChange
                // The `value !== undefined || previousValue !== undefined` half
                // suppresses spurious onChange calls for DELETEs the decoder
                // never had context for — same two cases documented above
                // (DELETE_AND_ADD post-view-grant, DELETE_BY_REFID for unseen
                // refIds), plus the historical "ADD+DELETE collapsed to DELETE
                // on the wire" path now neutralized at the push site.
                if (
                    change.value !== change.previousValue &&
                    (change.value !== undefined || change.previousValue !== undefined)
                ) {
                    const replaceCallbacks = collectionCallbacks.onChange;
                    for (let i = replaceCallbacks?.length - 1; i >= 0; i--) {
                        replaceCallbacks[i](change.value, change.dynamicIndex ?? change.field);
                    }
                }
            }
        }
        currentBatch = null;
    };
    dispatch[$listenedOnly] = true;
    decoder.triggerChanges = dispatch;

    function getProxy(
        metadataOrType: Metadata | DefinitionType,
        context: CallContext
    ) {
        let metadata: Metadata = context.instance?.constructor[Symbol.metadata] || metadataOrType;
        let isCollection = (
            (context.instance && typeof (context.instance['forEach']) === "function") ||
            (metadataOrType && !Schema.is(metadataOrType as DefinitionType))
        );

        if (metadata && !isCollection) {

            const onAddListen = function (
                ref: Ref,
                prop: string,
                callback: (value: any, previousValue: any) => void, immediate: boolean
            ) {
                // immediate trigger — unless a later change in the batch
                // being dispatched will deliver the value anyway (#147)
                if (
                    immediate &&
                    valueIfSet(ref, prop) !== undefined &&
                    !hasPendingChange(refIdOf(ref), prop)
                ) {
                    callback((ref as any)[prop], undefined);
                }
                return $root.addCallback(refIdOf(ref), prop, callback);
            }

            /**
             * Schema instances
             */
            return new Proxy({
                listen: function listen(prop: string, callback: (value: any, previousValue: any) => void, immediate: boolean = true) {
                    if (context.instance) {
                        return onAddListen(context.instance, prop, callback, immediate);

                    } else {
                        // collection instance not received yet
                        let detachCallback = () => {};

                        context.onInstanceAvailable((ref: Ref, _existing: boolean) => {
                            detachCallback = onAddListen(ref, prop, callback, immediate)
                        });

                        return () => detachCallback();
                    }
                },

                onChange: function onChange(callback: () => void) {
                    return $root.addCallback(
                        refIdOf(context.instance),
                        OPERATION.REPLACE,
                        callback
                    );
                },

                //
                // TODO: refactor `bindTo()` implementation.
                // There is room for improvement.
                //
                bindTo: function bindTo(targetObject: any, properties?: string[]) {
                    if (!properties) {
                        properties = Object.keys(metadata).map((index) => metadata[index as any as number].name);
                    }
                    return $root.addCallback(
                        refIdOf(context.instance),
                        OPERATION.REPLACE,
                        () => {
                            for (let i = 0; i < properties.length; i++) {
                                targetObject[properties[i]] = valueIfSet(context.instance, properties[i]);
                            }
                        }
                    );
                }
            }, {
                get(target, prop: string) {
                    const metadataField = metadata[metadata[prop]];
                    if (metadataField) {
                        const instance = context.instance?.[prop];
                        const onInstanceAvailable: OnInstanceAvailableCallback = (
                            (callback: (ref: Ref, existing: boolean) => void) => {
                                const unbind = $(context.instance).listen(prop, (value, _) => {
                                    callback(value, false);

                                    // FIXME: by "unbinding" the callback here,
                                    // it will not support when the server
                                    // re-instantiates the instance.
                                    //
                                    unbind?.();
                                }, false);

                                // has existing value
                                if (refIdOf(instance) !== undefined) {
                                    callback(instance, true);
                                }
                            }
                        );

                        return getProxy(metadataField.type, {
                            // make sure refId is available, otherwise need to wait for the instance to be available.
                            instance: (refIdOf(instance) !== undefined && instance),
                            parentInstance: context.instance,
                            onInstanceAvailable,
                        });

                    } else {
                        // accessing the function
                        return target[prop as keyof typeof target];
                    }
                },
                has(target, prop: string) { return metadata[prop] !== undefined; },
                set(_, _1, _2) { throw new Error("not allowed"); },
                deleteProperty(_, _1) { throw new Error("not allowed"); },
            });

        } else {
            /**
             * Collection instances
             */

            const onAdd = function (ref: Ref, callback: (value: any, key: any) => void, immediate: boolean) {
                // Trigger callback on existing items
                if (immediate) {
                    callWithExistingItems(ref, callback);
                }

                return $root.addCallback(refIdOf(ref), OPERATION.ADD, (value: any, key: any) => {
                    onAddCalls.set(callback, true);
                    currentOnAddCallback = callback;
                    callback(value, key);
                    onAddCalls.delete(callback)
                    currentOnAddCallback = undefined;
                });
            };

            const onRemove = function (ref: Ref, callback: (value: any, key: any) => void) {
                return $root.addCallback(refIdOf(ref), OPERATION.DELETE, callback);
            };

            const onChange = function (ref: Ref, callback: (value: any, key: any) => void) {
                return $root.addCallback(refIdOf(ref), OPERATION.REPLACE, callback);
            };

            return new Proxy({
                onAdd: function(callback: (value: any, key: any) => void, immediate: boolean = true) {
                    //
                    // https://github.com/colyseus/schema/issues/147
                    // If parent instance has "onAdd" registered, avoid triggering immediate callback.
                    //

                    if (context.instance) {
                        return onAdd(context.instance, callback, immediate && !onAddCalls.has(currentOnAddCallback));

                    } else if (context.onInstanceAvailable) {
                        // collection instance not received yet
                        let detachCallback = () => {};

                        context.onInstanceAvailable((ref: Ref, existing: boolean) => {
                            detachCallback = onAdd(ref, callback, immediate && existing && !onAddCalls.has(currentOnAddCallback));
                        });

                        return () => detachCallback();
                    }
                },
                onRemove: function(callback: (value: any, key: any) => void) {
                    if (context.instance) {
                        return onRemove(context.instance, callback);

                    } else if (context.onInstanceAvailable) {
                        // collection instance not received yet
                        let detachCallback = () => {};

                        context.onInstanceAvailable((ref: Ref) => {
                            detachCallback = onRemove(ref, callback)
                        });

                        return () => detachCallback();
                    }
                },
                onChange: function(callback: (value: any, key: any) => void) {
                    if (context.instance) {
                        return onChange(context.instance, callback);

                    } else if (context.onInstanceAvailable) {
                        // collection instance not received yet
                        let detachCallback = () => {};

                        context.onInstanceAvailable((ref: Ref) => {
                            detachCallback = onChange(ref, callback)
                        });

                        return () => detachCallback();
                    }
                },
            }, {
                get(target, prop: string) {
                    if (!target[prop as keyof typeof target]) {
                        throw new Error(`Can't access '${prop}' through callback proxy. access the instance directly.`);
                    }
                    return target[prop as keyof typeof target];
                },
                has(target, prop) { return target[prop as keyof typeof target] !== undefined; },
                set(_, _1, _2) { throw new Error("not allowed"); },
                deleteProperty(_, _1) { throw new Error("not allowed"); },
            });
        }
    }

    function $<T>(instance: T): CallbackProxy<T> {
        return getProxy(undefined, { instance }) as unknown as CallbackProxy<T>;
    }

    return $;
}
