import type { AddonStorage, CurrentTrack } from '@pulsesync/addon-sdk'

export type WrappedPeriod = 'day' | 'week' | 'month' | 'all'

export interface TrackRecord {
    readonly id: string
    readonly title: string
    readonly artists: readonly string[]
    readonly plays: number
    readonly seconds: number
    readonly lastPlayedAt: number
}

export interface DailyBucket {
    readonly date: string
    readonly seconds: number
    readonly plays: number
    readonly tracks: Readonly<Record<string, number>>
    readonly artists: Readonly<Record<string, number>>
}

export interface WrappedStore {
    readonly version: 1
    readonly totalSeconds: number
    readonly totalPlays: number
    readonly tracks: Readonly<Record<string, TrackRecord>>
    readonly daily: Readonly<Record<string, DailyBucket>>
}

export interface WrappedSummary {
    readonly period: WrappedPeriod
    readonly totalSeconds: number
    readonly totalPlays: number
    readonly uniqueTracks: number
    readonly topTracks: readonly { id: string; title: string; artists: string; plays: number; seconds: number }[]
    readonly topArtists: readonly { name: string; seconds: number; plays: number }[]
}

const STORAGE_KEY = 'wrapped_stats_v1'
const MAX_DAILY_RETENTION_DAYS = 365

export function createEmptyStore(): WrappedStore {
    return {
        version: 1,
        totalSeconds: 0,
        totalPlays: 0,
        tracks: {},
        daily: {},
    }
}

export function getDateKey(timestamp = Date.now()): string {
    const date = new Date(timestamp)
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

export async function loadWrappedStore(storage: AddonStorage): Promise<WrappedStore> {
    const saved = await storage.get<WrappedStore>(STORAGE_KEY)
    if (!saved || saved.version !== 1) return createEmptyStore()
    return saved
}

export async function saveWrappedStore(storage: AddonStorage, store: WrappedStore): Promise<void> {
    await storage.set(STORAGE_KEY, store as unknown as Record<string, never>)
}

export async function clearWrappedStore(storage: AddonStorage): Promise<WrappedStore> {
    const empty = createEmptyStore()
    await saveWrappedStore(storage, empty)
    return empty
}

export function recordListeningDelta(
    store: WrappedStore,
    track: CurrentTrack,
    deltaSeconds: number,
    countedPlay: boolean,
    now = Date.now(),
): WrappedStore {
    if (deltaSeconds <= 0 && !countedPlay) return store

    const dateKey = getDateKey(now)
    const trackId = String(track.id)
    const title = track.title?.trim() || `Трек #${trackId}`
    const artists = (track.artists ?? [])
        .map(artist => artist.name?.trim())
        .filter((name): name is string => Boolean(name))

    const prevTrack = store.tracks[trackId]
    const nextTrack: TrackRecord = {
        id: trackId,
        title,
        artists: artists.length > 0 ? artists : (prevTrack?.artists ?? ['Неизвестный исполнитель']),
        plays: (prevTrack?.plays ?? 0) + (countedPlay ? 1 : 0),
        seconds: (prevTrack?.seconds ?? 0) + deltaSeconds,
        lastPlayedAt: now,
    }

    const prevBucket = store.daily[dateKey] ?? {
        date: dateKey,
        seconds: 0,
        plays: 0,
        tracks: {},
        artists: {},
    }

    const nextBucketTracks = {
        ...prevBucket.tracks,
        [trackId]: (prevBucket.tracks[trackId] ?? 0) + deltaSeconds,
    }

    const nextBucketArtists: Record<string, number> = { ...prevBucket.artists }
    for (const artistName of nextTrack.artists) {
        nextBucketArtists[artistName] = (nextBucketArtists[artistName] ?? 0) + deltaSeconds
    }

    const nextDaily: Record<string, DailyBucket> = {
        ...store.daily,
        [dateKey]: {
            date: dateKey,
            seconds: prevBucket.seconds + deltaSeconds,
            plays: prevBucket.plays + (countedPlay ? 1 : 0),
            tracks: nextBucketTracks,
            artists: nextBucketArtists,
        },
    }

    const cutoffKey = getDateKey(now - MAX_DAILY_RETENTION_DAYS * 86_400_000)
    for (const key of Object.keys(nextDaily)) {
        if (key < cutoffKey) delete nextDaily[key]
    }

    return {
        version: 1,
        totalSeconds: store.totalSeconds + deltaSeconds,
        totalPlays: store.totalPlays + (countedPlay ? 1 : 0),
        tracks: {
            ...store.tracks,
            [trackId]: nextTrack,
        },
        daily: nextDaily,
    }
}

export function buildWrappedSummary(
    store: WrappedStore,
    period: WrappedPeriod,
    limit: number,
    now = Date.now(),
): WrappedSummary {
    const safeLimit = Math.max(1, Math.min(20, Math.round(limit)))

    if (period === 'all') {
        const artistTotals = new Map<string, { seconds: number; plays: number }>()
        const trackList = Object.values(store.tracks)
        for (const track of trackList) {
            for (const artist of track.artists) {
                const current = artistTotals.get(artist) ?? { seconds: 0, plays: 0 }
                artistTotals.set(artist, {
                    seconds: current.seconds + track.seconds,
                    plays: current.plays + track.plays,
                })
            }
        }

        const topTracks = [...trackList]
            .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)
            .slice(0, safeLimit)
            .map(item => ({
                id: item.id,
                title: item.title,
                artists: item.artists.join(', '),
                plays: item.plays,
                seconds: item.seconds,
            }))

        const topArtists = [...artistTotals.entries()]
            .sort((a, b) => b[1].seconds - a[1].seconds || b[1].plays - a[1].plays)
            .slice(0, safeLimit)
            .map(([name, stat]) => ({ name, seconds: stat.seconds, plays: stat.plays }))

        return {
            period,
            totalSeconds: store.totalSeconds,
            totalPlays: store.totalPlays,
            uniqueTracks: trackList.length,
            topTracks,
            topArtists,
        }
    }

    const daysBack = period === 'day' ? 0 : period === 'week' ? 6 : 29
    const minDateKey = getDateKey(now - daysBack * 86_400_000)

    let totalSeconds = 0
    let totalPlays = 0
    const trackSeconds = new Map<string, number>()
    const artistSeconds = new Map<string, number>()

    for (const bucket of Object.values(store.daily)) {
        if (bucket.date < minDateKey) continue
        totalSeconds += bucket.seconds
        totalPlays += bucket.plays
        for (const [trackId, sec] of Object.entries(bucket.tracks)) {
            trackSeconds.set(trackId, (trackSeconds.get(trackId) ?? 0) + sec)
        }
        for (const [artist, sec] of Object.entries(bucket.artists)) {
            artistSeconds.set(artist, (artistSeconds.get(artist) ?? 0) + sec)
        }
    }

    const topTracks = [...trackSeconds.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, safeLimit)
        .map(([id, seconds]) => {
            const meta = store.tracks[id]
            return {
                id,
                title: meta?.title ?? `Трек #${id}`,
                artists: meta?.artists.join(', ') ?? 'Неизвестный исполнитель',
                plays: meta?.plays ?? 0,
                seconds,
            }
        })

    const topArtists = [...artistSeconds.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, safeLimit)
        .map(([name, seconds]) => ({ name, seconds, plays: 0 }))

    return {
        period,
        totalSeconds,
        totalPlays,
        uniqueTracks: trackSeconds.size,
        topTracks,
        topArtists,
    }
}

export function formatDurationHuman(totalSeconds: number): string {
    const rounded = Math.max(0, Math.round(totalSeconds))
    const hours = Math.floor(rounded / 3600)
    const minutes = Math.floor((rounded % 3600) / 60)
    const seconds = rounded % 60
    if (hours > 0) return `${hours} ч ${minutes} мин`
    if (minutes > 0) return `${minutes} мин ${seconds} сек`
    return `${seconds} сек`
}
