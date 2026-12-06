import type { AddonStorage, CurrentTrack, PlayerSnapshot } from '@pulsesync/addon-sdk'

export type WrappedPeriod = 'day' | 'week' | 'month' | 'all'

export const WRAPPED_PERIODS: readonly WrappedPeriod[] = ['day', 'week', 'month', 'all']

export type TrackRecord = {
    readonly id: string
    readonly title: string
    readonly artists: readonly string[]
    readonly plays: number
    readonly seconds: number
    readonly lastPlayedAt: number
}

export type DailyBucket = {
    readonly date: string
    readonly seconds: number
    readonly plays: number
    readonly tracks: Readonly<Record<string, number>>
    readonly trackPlays?: Readonly<Record<string, number>>
    readonly artists: Readonly<Record<string, number>>
    readonly artistPlays?: Readonly<Record<string, number>>
}

export type WrappedStore = {
    readonly version: 1
    readonly totalSeconds: number
    readonly totalPlays: number
    readonly tracks: Readonly<Record<string, TrackRecord>>
    readonly daily: Readonly<Record<string, DailyBucket>>
}

export type WrappedSummary = {
    readonly period: WrappedPeriod
    readonly totalSeconds: number
    readonly totalPlays: number
    readonly uniqueTracks: number
    readonly topTracks: readonly { id: string; title: string; artists: string; plays: number; seconds: number }[]
    readonly topArtists: readonly { name: string; seconds: number; plays: number }[]
}

const STORAGE_KEY = 'wrapped_stats_v1'
const MAX_DAILY_RETENTION_DAYS = 365
const MAX_TRACK_RECORDS = 5000

/** Потолок wall-clock дельты, когда позиция плеера недоступна или не двигалась. */
export const MAX_TICK_DELTA_SECONDS = 5
/** Допуск при сравнении позиции плеера с wall-clock (страховка от seek-вперёд и дрейфа часов). */
export const POSITION_GRACE_SECONDS = 3
/** Позиция (сек), ниже которой рестарт трека считается новым проходом. */
export const LOOP_RESTART_THRESHOLD_SEC = 5

export function isWrappedPeriod(value: unknown): value is WrappedPeriod {
    return value === 'day' || value === 'week' || value === 'month' || value === 'all'
}

export function normalizePeriod(value: unknown, fallback: WrappedPeriod = 'week'): WrappedPeriod {
    return isWrappedPeriod(value) ? value : fallback
}

export function normalizeTrackId(rawId: unknown): string {
    const str = String(rawId ?? '').trim()
    if (!str) return ''
    const colonIndex = str.indexOf(':')
    return colonIndex > 0 ? str.slice(0, colonIndex) : str
}

export function extractPositionSeconds(progress: PlayerSnapshot['progress'] | undefined): number | null {
    if (typeof progress === 'number') {
        return Number.isFinite(progress) && progress >= 0 ? progress : null
    }
    if (progress && typeof progress === 'object' && typeof progress.position === 'number') {
        return Number.isFinite(progress.position) && progress.position >= 0 ? progress.position : null
    }
    return null
}

export function didTrackLoopBack(
    prevPositionSec: number | null,
    nextPositionSec: number | null,
    minBackwardJumpSec = 10,
    restartThresholdSec = LOOP_RESTART_THRESHOLD_SEC,
): boolean {
    if (prevPositionSec === null || nextPositionSec === null) return false
    return (
        nextPositionSec <= restartThresholdSec &&
        prevPositionSec >= restartThresholdSec + minBackwardJumpSec &&
        prevPositionSec - nextPositionSec >= minBackwardJumpSec
    )
}

export type TickDeltaResult = {
    /** Сколько секунд засчитать за этот тик (может быть дробным). */
    readonly deltaSeconds: number
    /** Базовая позиция для следующего тика. */
    readonly nextPositionSec: number | null
    /** true, если откат позиции означает рестарт трека (Repeat-One / перемотка в начало). */
    readonly loopRestart: boolean
}

/**
 * Считает дельту одного тика трекера.
 *
 * Источник истины — реальная позиция плеера: она переживает троттлинг setInterval в фоне
 * и не засчитывает сон/паузу, когда позиция не двигалась. Wall-clock служит только
 * потолком (защита от seek-вперёд) и запасным путём, когда progress недоступен.
 */
export function computeTickDelta(wallSeconds: number, livePositionSec: number | null, lastPositionSec: number | null): TickDeltaResult {
    const safeWall = Number.isFinite(wallSeconds) && wallSeconds > 0 ? wallSeconds : 1
    const cappedWallDelta = Math.min(MAX_TICK_DELTA_SECONDS, Math.max(1, Math.round(safeWall)))

    if (livePositionSec !== null && lastPositionSec !== null) {
        const positionDiff = livePositionSec - lastPositionSec
        if (positionDiff > 0) {
            // Позиция ушла вперёд — доверяем ей, но не больше wall + grace (seek вперёд не засчитываем).
            return {
                deltaSeconds: Math.min(positionDiff, safeWall + POSITION_GRACE_SECONDS),
                nextPositionSec: livePositionSec,
                loopRestart: false,
            }
        }
        if (positionDiff < 0) {
            // Откат (автоповтор или перемотка назад): не считаем, но ловим рестарт сессии.
            return {
                deltaSeconds: 0,
                nextPositionSec: livePositionSec,
                loopRestart: didTrackLoopBack(lastPositionSec, livePositionSec),
            }
        }
        // Позиция не двигается (устаревший progress или буферизация): считаем по wall-часам
        // и продвигаем базу на засчитанное, чтобы время не задвоилось при догоняющем обновлении.
        return {
            deltaSeconds: cappedWallDelta,
            nextPositionSec: lastPositionSec + cappedWallDelta,
            loopRestart: false,
        }
    }

    // Позиции нет — legacy wall-clock путь с потолком MAX_TICK_DELTA_SECONDS.
    if (lastPositionSec !== null) {
        return { deltaSeconds: cappedWallDelta, nextPositionSec: lastPositionSec + cappedWallDelta, loopRestart: false }
    }
    return { deltaSeconds: cappedWallDelta, nextPositionSec: livePositionSec, loopRestart: false }
}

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

export function getShiftedDateKey(timestamp: number, daysBack: number): string {
    const date = new Date(timestamp)
    date.setHours(12, 0, 0, 0)
    date.setDate(date.getDate() - Math.max(0, Math.trunc(daysBack)))
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeNumberMap(raw: unknown): Record<string, number> {
    if (!isPlainRecord(raw)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (key && typeof value === 'number' && Number.isFinite(value) && value > 0) {
            out[key] = value
        }
    }
    return out
}

export function sanitizeWrappedStore(raw: unknown): WrappedStore {
    if (!isPlainRecord(raw) || raw.version !== 1) return createEmptyStore()

    const totalSeconds = typeof raw.totalSeconds === 'number' && Number.isFinite(raw.totalSeconds) ? Math.max(0, raw.totalSeconds) : 0
    const totalPlays = typeof raw.totalPlays === 'number' && Number.isFinite(raw.totalPlays) ? Math.max(0, Math.trunc(raw.totalPlays)) : 0

    const tracks: Record<string, TrackRecord> = {}
    if (isPlainRecord(raw.tracks)) {
        for (const [rawKey, item] of Object.entries(raw.tracks)) {
            if (!isPlainRecord(item)) continue
            const id = normalizeTrackId(item.id ?? rawKey)
            if (!id) continue
            const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `Трек #${id}`
            const artists = Array.isArray(item.artists)
                ? item.artists.filter((name): name is string => typeof name === 'string' && Boolean(name.trim())).map(name => name.trim())
                : []
            const plays = typeof item.plays === 'number' && Number.isFinite(item.plays) ? Math.max(0, Math.trunc(item.plays)) : 0
            const seconds = typeof item.seconds === 'number' && Number.isFinite(item.seconds) ? Math.max(0, item.seconds) : 0
            const lastPlayedAt = typeof item.lastPlayedAt === 'number' && Number.isFinite(item.lastPlayedAt) ? item.lastPlayedAt : 0

            const existing = tracks[id]
            tracks[id] = existing
                ? {
                      id,
                      title: lastPlayedAt >= existing.lastPlayedAt ? title : existing.title,
                      artists: artists.length > 0 ? artists : existing.artists,
                      plays: existing.plays + plays,
                      seconds: existing.seconds + seconds,
                      lastPlayedAt: Math.max(existing.lastPlayedAt, lastPlayedAt),
                  }
                : {
                      id,
                      title,
                      artists: artists.length > 0 ? artists : ['Неизвестный исполнитель'],
                      plays,
                      seconds,
                      lastPlayedAt,
                  }
        }
    }

    const daily: Record<string, DailyBucket> = {}
    if (isPlainRecord(raw.daily)) {
        for (const [dateKey, item] of Object.entries(raw.daily)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !isPlainRecord(item)) continue
            const seconds = typeof item.seconds === 'number' && Number.isFinite(item.seconds) ? Math.max(0, item.seconds) : 0
            const plays = typeof item.plays === 'number' && Number.isFinite(item.plays) ? Math.max(0, Math.trunc(item.plays)) : 0
            const bucketTracks: Record<string, number> = {}
            for (const [rawTrackId, sec] of Object.entries(sanitizeNumberMap(item.tracks))) {
                const trackId = normalizeTrackId(rawTrackId)
                if (trackId) bucketTracks[trackId] = (bucketTracks[trackId] ?? 0) + sec
            }
            const bucketTrackPlays: Record<string, number> = {}
            for (const [rawTrackId, count] of Object.entries(sanitizeNumberMap(item.trackPlays))) {
                const trackId = normalizeTrackId(rawTrackId)
                if (trackId) bucketTrackPlays[trackId] = (bucketTrackPlays[trackId] ?? 0) + Math.trunc(count)
            }
            const bucketArtists = sanitizeNumberMap(item.artists)
            const bucketArtistPlays: Record<string, number> = {}
            for (const [artist, count] of Object.entries(sanitizeNumberMap(item.artistPlays))) {
                bucketArtistPlays[artist] = Math.trunc(count)
            }
            daily[dateKey] = {
                date: dateKey,
                seconds,
                plays,
                tracks: bucketTracks,
                trackPlays: bucketTrackPlays,
                artists: bucketArtists,
                artistPlays: bucketArtistPlays,
            }
        }
    }

    return {
        version: 1,
        totalSeconds,
        totalPlays,
        tracks,
        daily,
    }
}

export async function loadWrappedStore(storage: AddonStorage): Promise<WrappedStore> {
    const saved = await storage.get<WrappedStore>(STORAGE_KEY)
    return sanitizeWrappedStore(saved)
}

export async function saveWrappedStore(storage: AddonStorage, store: WrappedStore): Promise<void> {
    await storage.set(STORAGE_KEY, store)
}

export async function clearWrappedStore(storage: AddonStorage): Promise<WrappedStore> {
    const empty = createEmptyStore()
    await saveWrappedStore(storage, empty)
    return empty
}

function pruneTrackRecords(tracks: Record<string, TrackRecord>, keepId: string): Readonly<Record<string, TrackRecord>> {
    const entries = Object.values(tracks)
    if (entries.length <= MAX_TRACK_RECORDS) return tracks

    entries.sort((a, b) => {
        if (a.id === keepId) return -1
        if (b.id === keepId) return 1
        return b.seconds - a.seconds || b.plays - a.plays || b.lastPlayedAt - a.lastPlayedAt
    })

    const next: Record<string, TrackRecord> = {}
    for (const entry of entries.slice(0, MAX_TRACK_RECORDS)) {
        next[entry.id] = entry
    }
    return next
}

export function recordListeningDelta(
    store: WrappedStore,
    track: CurrentTrack,
    deltaSeconds: number,
    countedPlay: boolean,
    now = Date.now(),
): WrappedStore {
    const safeDelta = Number.isFinite(deltaSeconds) ? Math.max(0, deltaSeconds) : 0
    if (safeDelta <= 0 && !countedPlay) return store

    const trackId = normalizeTrackId(track.id)
    if (!trackId) return store

    const dateKey = getDateKey(now)
    const title = track.title?.trim() || store.tracks[trackId]?.title || `Трек #${trackId}`
    const artists = Array.from(new Set((track.artists ?? []).map(artist => artist.name?.trim()).filter((name): name is string => Boolean(name))))

    const prevTrack = store.tracks[trackId]
    const resolvedArtists = artists.length > 0 ? artists : (prevTrack?.artists ?? ['Неизвестный исполнитель'])
    const nextTrack: TrackRecord = {
        id: trackId,
        title,
        artists: resolvedArtists,
        plays: (prevTrack?.plays ?? 0) + (countedPlay ? 1 : 0),
        seconds: (prevTrack?.seconds ?? 0) + safeDelta,
        lastPlayedAt: now,
    }

    const prevBucket = store.daily[dateKey] ?? {
        date: dateKey,
        seconds: 0,
        plays: 0,
        tracks: {},
        trackPlays: {},
        artists: {},
        artistPlays: {},
    }

    const nextBucketTracks =
        safeDelta > 0
            ? {
                  ...prevBucket.tracks,
                  [trackId]: (prevBucket.tracks[trackId] ?? 0) + safeDelta,
              }
            : prevBucket.tracks

    const prevTrackPlays = prevBucket.trackPlays ?? {}
    const nextBucketTrackPlays = countedPlay
        ? {
              ...prevTrackPlays,
              [trackId]: (prevTrackPlays[trackId] ?? 0) + 1,
          }
        : prevTrackPlays

    const nextBucketArtists: Record<string, number> = { ...prevBucket.artists }
    if (safeDelta > 0) {
        for (const artistName of resolvedArtists) {
            nextBucketArtists[artistName] = (nextBucketArtists[artistName] ?? 0) + safeDelta
        }
    }

    const nextBucketArtistPlays: Record<string, number> = { ...(prevBucket.artistPlays ?? {}) }
    if (countedPlay) {
        for (const artistName of resolvedArtists) {
            nextBucketArtistPlays[artistName] = (nextBucketArtistPlays[artistName] ?? 0) + 1
        }
    }

    const nextDaily: Record<string, DailyBucket> = {
        ...store.daily,
        [dateKey]: {
            date: dateKey,
            seconds: prevBucket.seconds + safeDelta,
            plays: prevBucket.plays + (countedPlay ? 1 : 0),
            tracks: nextBucketTracks,
            trackPlays: nextBucketTrackPlays,
            artists: nextBucketArtists,
            artistPlays: nextBucketArtistPlays,
        },
    }

    const cutoffKey = getShiftedDateKey(now, MAX_DAILY_RETENTION_DAYS)
    for (const key of Object.keys(nextDaily)) {
        if (key < cutoffKey) delete nextDaily[key]
    }

    const nextTracks = pruneTrackRecords(
        {
            ...store.tracks,
            [trackId]: nextTrack,
        },
        trackId,
    )

    return {
        version: 1,
        totalSeconds: store.totalSeconds + safeDelta,
        totalPlays: store.totalPlays + (countedPlay ? 1 : 0),
        tracks: nextTracks,
        daily: nextDaily,
    }
}

export function buildWrappedSummary(store: WrappedStore, period: WrappedPeriod, limit: number, now = Date.now()): WrappedSummary {
    const safePeriod = normalizePeriod(period)
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(20, Math.round(limit))) : 5

    if (safePeriod === 'all') {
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
            .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays || a.title.localeCompare(b.title))
            .slice(0, safeLimit)
            .map(item => ({
                id: item.id,
                title: item.title,
                artists: item.artists.join(', '),
                plays: item.plays,
                seconds: item.seconds,
            }))

        const topArtists = [...artistTotals.entries()]
            .sort((a, b) => b[1].seconds - a[1].seconds || b[1].plays - a[1].plays || a[0].localeCompare(b[0]))
            .slice(0, safeLimit)
            .map(([name, stat]) => ({ name, seconds: stat.seconds, plays: stat.plays }))

        return {
            period: safePeriod,
            totalSeconds: store.totalSeconds,
            totalPlays: store.totalPlays,
            uniqueTracks: trackList.length,
            topTracks,
            topArtists,
        }
    }

    const daysBack = safePeriod === 'day' ? 0 : safePeriod === 'week' ? 6 : 29
    const minDateKey = getShiftedDateKey(now, daysBack)
    const maxDateKey = getDateKey(now)

    let totalSeconds = 0
    let totalPlays = 0
    const trackTotals = new Map<string, { seconds: number; plays: number }>()
    const artistTotals = new Map<string, { seconds: number; plays: number }>()

    for (const bucket of Object.values(store.daily)) {
        if (bucket.date < minDateKey || bucket.date > maxDateKey) continue
        totalSeconds += bucket.seconds
        totalPlays += bucket.plays

        for (const [trackId, sec] of Object.entries(bucket.tracks)) {
            const current = trackTotals.get(trackId) ?? { seconds: 0, plays: 0 }
            trackTotals.set(trackId, { seconds: current.seconds + sec, plays: current.plays })
        }
        for (const [trackId, plays] of Object.entries(bucket.trackPlays ?? {})) {
            const current = trackTotals.get(trackId) ?? { seconds: 0, plays: 0 }
            trackTotals.set(trackId, { seconds: current.seconds, plays: current.plays + plays })
        }
        for (const [artist, sec] of Object.entries(bucket.artists)) {
            const current = artistTotals.get(artist) ?? { seconds: 0, plays: 0 }
            artistTotals.set(artist, { seconds: current.seconds + sec, plays: current.plays })
        }
        for (const [artist, plays] of Object.entries(bucket.artistPlays ?? {})) {
            const current = artistTotals.get(artist) ?? { seconds: 0, plays: 0 }
            artistTotals.set(artist, { seconds: current.seconds, plays: current.plays + plays })
        }
    }

    const topTracks = [...trackTotals.entries()]
        .sort((a, b) => b[1].seconds - a[1].seconds || b[1].plays - a[1].plays || a[0].localeCompare(b[0]))
        .slice(0, safeLimit)
        .map(([id, stat]) => {
            const meta = store.tracks[id]
            return {
                id,
                title: meta?.title ?? `Трек #${id}`,
                artists: meta?.artists.join(', ') ?? 'Неизвестный исполнитель',
                plays: stat.plays,
                seconds: stat.seconds,
            }
        })

    const topArtists = [...artistTotals.entries()]
        .sort((a, b) => b[1].seconds - a[1].seconds || b[1].plays - a[1].plays || a[0].localeCompare(b[0]))
        .slice(0, safeLimit)
        .map(([name, stat]) => ({ name, seconds: stat.seconds, plays: stat.plays }))

    return {
        period: safePeriod,
        totalSeconds,
        totalPlays,
        uniqueTracks: trackTotals.size,
        topTracks,
        topArtists,
    }
}

export function formatDurationHuman(totalSeconds: number): string {
    const safeSeconds = Number.isFinite(totalSeconds) ? Math.max(0, Math.round(totalSeconds)) : 0
    const hours = Math.floor(safeSeconds / 3600)
    const minutes = Math.floor((safeSeconds % 3600) / 60)
    const seconds = safeSeconds % 60
    if (hours > 0) return `${hours} ч ${minutes} мин`
    if (minutes > 0) return `${minutes} мин ${seconds} сек`
    return `${seconds} сек`
}
