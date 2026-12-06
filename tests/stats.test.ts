import assert from 'node:assert/strict'
import test from 'node:test'

import type { AddonStorage, CurrentTrack, StorageValue } from '@pulsesync/addon-sdk'

import {
    buildWrappedSummary,
    createEmptyStore,
    didTrackLoopBack,
    extractPositionSeconds,
    formatDurationHuman,
    getDateKey,
    getShiftedDateKey,
    loadWrappedStore,
    normalizePeriod,
    normalizeTrackId,
    recordListeningDelta,
    sanitizeWrappedStore,
} from '../src/stats.ts'
import { createStoreController } from '../src/store-controller.ts'

function createMemoryStorage(initial: Record<string, StorageValue> = {}): AddonStorage & { dump: () => Record<string, StorageValue> } {
    const map = new Map<string, StorageValue>(Object.entries(initial))
    return {
        async get<T = unknown>(key: string) {
            const val = map.get(key)
            return (val === undefined ? undefined : structuredClone(val)) as T | undefined
        },
        async set(key: string, value: StorageValue) {
            map.set(key, structuredClone(value))
        },
        async remove(key: string) {
            map.delete(key)
        },
        async keys() {
            return [...map.keys()]
        },
        async clear() {
            map.clear()
        },
        dump() {
            return Object.fromEntries(map.entries())
        },
    }
}

function makeTrack(id: string, title: string, artists: string[]): CurrentTrack {
    return {
        id,
        title,
        artists: artists.map(name => ({ name })),
    }
}

test('normalizeTrackId strips album suffix and whitespace', () => {
    assert.equal(normalizeTrackId('12345:67890'), '12345')
    assert.equal(normalizeTrackId('  998877  '), '998877')
    assert.equal(normalizeTrackId(''), '')
    assert.equal(normalizeTrackId(null), '')
})

test('normalizePeriod validates known values and falls back safely', () => {
    assert.equal(normalizePeriod('day'), 'day')
    assert.equal(normalizePeriod('week'), 'week')
    assert.equal(normalizePeriod('month'), 'month')
    assert.equal(normalizePeriod('all'), 'all')
    assert.equal(normalizePeriod('broken'), 'week')
    assert.equal(normalizePeriod(undefined, 'month'), 'month')
})

test('extractPositionSeconds and didTrackLoopBack detect Repeat-One restarts', () => {
    assert.equal(extractPositionSeconds(42.5), 42.5)
    assert.equal(extractPositionSeconds({ position: 18, duration: 180 }), 18)
    assert.equal(extractPositionSeconds(null), null)

    assert.equal(didTrackLoopBack(175, 1), true)
    assert.equal(didTrackLoopBack(25, 0.5), true)
    assert.equal(didTrackLoopBack(10, 11), false)
    assert.equal(didTrackLoopBack(4, 1), false)
})

test('getShiftedDateKey shifts calendar days reliably across midnight', () => {
    const localMidnight = new Date(2026, 2, 30, 0, 15, 0).getTime()
    assert.equal(getDateKey(localMidnight), '2026-03-30')
    assert.equal(getShiftedDateKey(localMidnight, 1), '2026-03-29')
    assert.equal(getShiftedDateKey(localMidnight, 6), '2026-03-24')
})

test('recordListeningDelta tracks period plays and seconds for tracks and artists', () => {
    const day1 = new Date(2026, 11, 1, 14, 0, 0).getTime()
    const day6 = new Date(2026, 11, 6, 14, 0, 0).getTime()

    let store = createEmptyStore()
    const trackA = makeTrack('100:555', 'Сияние', ['Артист А', 'Артист Б'])
    const trackB = makeTrack('200', 'Ночь', ['Артист А'])

    // Day 1 (5 days ago): Track A played once for 120s
    store = recordListeningDelta(store, trackA, 120, true, day1)
    // Day 6 (today): Track A played once for 30s, Track B played twice for 90s
    store = recordListeningDelta(store, trackA, 30, true, day6)
    store = recordListeningDelta(store, trackB, 45, true, day6)
    store = recordListeningDelta(store, trackB, 45, true, day6)

    const todaySummary = buildWrappedSummary(store, 'day', 5, day6)
    assert.equal(todaySummary.totalSeconds, 120)
    assert.equal(todaySummary.totalPlays, 3)
    assert.equal(todaySummary.uniqueTracks, 2)
    assert.equal(todaySummary.topTracks[0]?.id, '200')
    assert.equal(todaySummary.topTracks[0]?.plays, 2)
    assert.equal(todaySummary.topTracks[1]?.id, '100')
    // Period plays for Track A today must be 1, not all-time 2
    assert.equal(todaySummary.topTracks[1]?.plays, 1)
    assert.equal(todaySummary.topArtists[0]?.name, 'Артист А')
    assert.equal(todaySummary.topArtists[0]?.plays, 3)

    const weekSummary = buildWrappedSummary(store, 'week', 5, day6)
    assert.equal(weekSummary.totalSeconds, 240)
    assert.equal(weekSummary.totalPlays, 4)
    assert.equal(weekSummary.topTracks[0]?.id, '100')
    assert.equal(weekSummary.topTracks[0]?.seconds, 150)
    assert.equal(weekSummary.topTracks[0]?.plays, 2)
})

test('sanitizeWrappedStore migrates composite track IDs and rejects malformed data', async () => {
    assert.deepEqual(sanitizeWrappedStore(null), createEmptyStore())
    assert.deepEqual(sanitizeWrappedStore({ version: 2 }), createEmptyStore())

    const storage = createMemoryStorage({
        wrapped_stats_v1: {
            version: 1,
            totalSeconds: 60,
            totalPlays: 2,
            tracks: {
                '777:11': {
                    id: '777:11',
                    title: 'Трек',
                    artists: ['Автор'],
                    plays: 1,
                    seconds: 30,
                    lastPlayedAt: 100,
                },
                '777': {
                    id: '777',
                    title: 'Трек (обновл.)',
                    artists: ['Автор'],
                    plays: 1,
                    seconds: 30,
                    lastPlayedAt: 200,
                },
            },
            daily: {
                '2026-12-06': {
                    date: '2026-12-06',
                    seconds: 60,
                    plays: 2,
                    tracks: { '777:11': 30, '777': 30 },
                    artists: { Автор: 60 },
                },
            },
        },
    })

    const loaded = await loadWrappedStore(storage)
    assert.equal(Object.keys(loaded.tracks).length, 1)
    assert.equal(loaded.tracks['777']?.plays, 2)
    assert.equal(loaded.tracks['777']?.seconds, 60)
    assert.equal(loaded.tracks['777']?.title, 'Трек (обновл.)')
    assert.equal(loaded.daily['2026-12-06']?.tracks['777'], 60)
})

test('storeController serializes flush/clear without losing dirty state on failure', async () => {
    let shouldFailSave = true
    const baseStorage = createMemoryStorage()
    const flakyStorage: AddonStorage = {
        ...baseStorage,
        async set(key, value) {
            if (shouldFailSave) {
                throw new Error('disk busy')
            }
            return baseStorage.set(key, value)
        },
    }

    const controller = createStoreController()
    await controller.init(flakyStorage)

    const track = makeTrack('1', 'Песня', ['Группа'])
    controller.recordDelta(track, 10, true, Date.now())

    // First flush fails -> dirty flag must stay true
    await controller.flush(flakyStorage)
    assert.equal(baseStorage.dump().wrapped_stats_v1, undefined)

    // Next flush succeeds without needing new deltas
    shouldFailSave = false
    await controller.flush(flakyStorage)
    const saved = await loadWrappedStore(baseStorage)
    assert.equal(saved.totalSeconds, 10)
    assert.equal(saved.totalPlays, 1)

    // Clear resets both memory and storage atomically
    let clearedNotified = false
    controller.onStoreCleared(() => {
        clearedNotified = true
    })
    await controller.clear(flakyStorage)
    assert.equal(clearedNotified, true)
    assert.equal(controller.getSnapshot().totalSeconds, 0)
    assert.equal((await loadWrappedStore(baseStorage)).totalSeconds, 0)
})

test('formatDurationHuman formats seconds, minutes, and hours cleanly', () => {
    assert.equal(formatDurationHuman(0), '0 сек')
    assert.equal(formatDurationHuman(45), '45 сек')
    assert.equal(formatDurationHuman(125), '2 мин 5 сек')
    assert.equal(formatDurationHuman(3661), '1 ч 1 мин')
})
