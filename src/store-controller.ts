import { clearWrappedStore, createEmptyStore, loadWrappedStore, recordListeningDelta, saveWrappedStore, type WrappedStore } from './stats.ts'
import type { AddonLogger, AddonStorage, CurrentTrack } from '@pulsesync/addon-sdk'

export type WrappedStoreController = {
    init: (storage: AddonStorage, logger?: AddonLogger) => Promise<WrappedStore>
    getSnapshot: () => WrappedStore
    subscribe: (listener: () => void) => () => void
    onStoreCleared: (listener: () => void) => () => void
    recordDelta: (track: CurrentTrack, deltaSeconds: number, countedPlay: boolean, now?: number) => WrappedStore
    flush: (storage?: AddonStorage, logger?: AddonLogger) => Promise<void>
    clear: (storage?: AddonStorage) => Promise<WrappedStore>
    isDirty: () => boolean
    resetMemory: () => void
}

export function createStoreController(): WrappedStoreController {
    let store: WrappedStore = createEmptyStore()
    let initialized = false
    let dirty = false
    let revision = 0
    let boundStorage: AddonStorage | undefined
    let boundLogger: AddonLogger | undefined
    let queue: Promise<void> = Promise.resolve()

    const listeners = new Set<() => void>()
    const clearListeners = new Set<() => void>()

    const notify = () => {
        for (const listener of listeners) {
            listener()
        }
    }

    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
        const next = queue.then(task, task)
        queue = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }

    return {
        async init(storage, logger) {
            boundStorage = storage
            boundLogger = logger
            return enqueue(async () => {
                const revBefore = revision
                const loaded = await loadWrappedStore(storage)
                // Only hydrate if nothing mutated memory while awaiting storage.get
                if (revision === revBefore || !initialized) {
                    store = loaded
                    dirty = false
                    initialized = true
                    notify()
                }
                return store
            })
        },

        getSnapshot() {
            return store
        },

        subscribe(listener) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },

        onStoreCleared(listener) {
            clearListeners.add(listener)
            return () => {
                clearListeners.delete(listener)
            }
        },

        recordDelta(track, deltaSeconds, countedPlay, now = Date.now()) {
            const next = recordListeningDelta(store, track, deltaSeconds, countedPlay, now)
            if (next !== store) {
                store = next
                dirty = true
                revision += 1
                initialized = true
                notify()
            }
            return store
        },

        async flush(storage = boundStorage, logger = boundLogger) {
            if (!storage || !dirty) return
            return enqueue(async () => {
                if (!dirty) return
                const snapshotToSave = store
                const revAtSave = revision
                try {
                    await saveWrappedStore(storage, snapshotToSave)
                    if (revision === revAtSave) {
                        dirty = false
                    }
                } catch (error) {
                    // Keep dirty = true so the next tick or pause retries saving
                    logger?.error('Не удалось сохранить статистику Wrapped', error)
                }
            })
        },

        async clear(storage = boundStorage) {
            return enqueue(async () => {
                store = storage ? await clearWrappedStore(storage) : createEmptyStore()
                dirty = false
                revision += 1
                initialized = true
                for (const listener of clearListeners) {
                    listener()
                }
                notify()
                return store
            })
        },

        isDirty() {
            return dirty
        },

        resetMemory() {
            boundStorage = undefined
            boundLogger = undefined
        },
    }
}
