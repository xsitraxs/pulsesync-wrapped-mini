import {
    defineAddon,
    IconButton,
    logger,
    modals,
    notifications,
    storage,
    Tooltip,
    type AddonApi,
    type CurrentTrack,
} from '@pulsesync/addon-sdk'

import addonConfig from '../addon.config.mjs'
import { settings } from './settings'
import {
    buildWrappedSummary,
    clearWrappedStore,
    createEmptyStore,
    formatDurationHuman,
    loadWrappedStore,
    recordListeningDelta,
    saveWrappedStore,
    type WrappedPeriod,
    type WrappedStore,
} from './stats'

const PERIOD_LABELS: Record<WrappedPeriod, string> = {
    day: 'Сегодня',
    week: 'За 7 дней',
    month: 'За 30 дней',
    all: 'За всё время',
}

let liveStore: WrappedStore = createEmptyStore()

function formatSummaryMessage(period: WrappedPeriod, topLimit: number): string {
    const summary = buildWrappedSummary(liveStore, period, topLimit)
    if (summary.totalSeconds === 0 && summary.totalPlays === 0) {
        return `Период: ${PERIOD_LABELS[period]}\n\nПока недостаточно данных. Послушай пару треков, и здесь появится твой топ.`
    }

    const lines: string[] = [
        `Период: ${PERIOD_LABELS[period]}`,
        `Время: ${formatDurationHuman(summary.totalSeconds)} · Прослушиваний: ${summary.totalPlays} · Треков: ${summary.uniqueTracks}`,
    ]

    if (summary.topTracks.length > 0) {
        lines.push('', 'Топ треков:')
        summary.topTracks.forEach((track, index) => {
            lines.push(`${index + 1}. ${track.artists} — ${track.title} (${formatDurationHuman(track.seconds)})`)
        })
    }

    if (summary.topArtists.length > 0) {
        lines.push('', 'Топ исполнителей:')
        summary.topArtists.forEach((artist, index) => {
            lines.push(`${index + 1}. ${artist.name} (${formatDurationHuman(artist.seconds)})`)
        })
    }

    return lines.join('\n')
}

function PlayerBarButton() {
    const { enabled, period, topLimit } = settings.use()

    if (!enabled) return null

    const openSummary = async () => {
        const latest = await loadWrappedStore(storage)
        liveStore = latest
        const typedPeriod = period as WrappedPeriod

        const wantsReset = await modals.confirm({
            title: 'PulseSync Wrapped Mini',
            message: formatSummaryMessage(typedPeriod, topLimit),
            confirmLabel: 'Сбросить статистику',
            cancelLabel: 'Закрыть',
        })

        if (!wantsReset) return

        const confirmed = await modals.confirm({
            title: 'Сбросить статистику?',
            message: 'Вся локальная история прослушиваний мини-Wrapped будет очищена без возможности восстановления.',
            confirmLabel: 'Да, очистить',
            cancelLabel: 'Отмена',
        })

        if (confirmed) {
            liveStore = await clearWrappedStore(storage)
            await notifications.info('Статистика мини-Wrapped очищена')
        }
    }

    return (
        <Tooltip content="Мини-Wrapped">
            <IconButton
                icon="chartUp"
                label="Мини-Wrapped"
                variant="text"
                onClick={() => {
                    void openSummary().catch(error => {
                        logger.error('Ошибка открытия мини-Wrapped', error)
                    })
                }}
            />
        </Tooltip>
    )
}

async function startTracker(api: AddonApi) {
    liveStore = await loadWrappedStore(api.storage)

    let activeTrack: CurrentTrack | null = null
    let isPlaying = false
    let activeTrackId: string | null = null
    let sessionSeconds = 0
    let playCounted = false
    let pendingDelta = 0
    let dirtyTicks = 0

    const flush = async () => {
        if (pendingDelta <= 0 && dirtyTicks === 0) return
        pendingDelta = 0
        dirtyTicks = 0
        try {
            await saveWrappedStore(api.storage, liveStore)
        } catch (error) {
            logger.error('Не удалось сохранить статистику Wrapped', error)
        }
    }

    const syncTrack = (track: CurrentTrack | null) => {
        const nextId = track?.id ? String(track.id) : null
        if (nextId !== activeTrackId) {
            activeTrackId = nextId
            sessionSeconds = 0
            playCounted = false
        }
        activeTrack = track
    }

    try {
        const snapshot = await api.player.getSnapshot()
        isPlaying = Boolean(snapshot?.isPlaying)
        syncTrack(snapshot?.track ?? null)
    } catch (error) {
        logger.warn('Не удалось прочитать начальное состояние плеера', error)
    }

    const unsubPlayer = api.player.onChange(snapshot => {
        const wasPlaying = isPlaying
        isPlaying = Boolean(snapshot?.isPlaying)
        syncTrack(snapshot?.track ?? null)
        if (wasPlaying && !isPlaying) {
            void flush()
        }
    })

    const unsubTrack = api.player.onTrackChange(track => {
        syncTrack(track)
        void flush()
    })

    const stopInterval = api.setInterval(() => {
        if (!isPlaying || !activeTrack) return

        sessionSeconds += 1
        pendingDelta += 1
        dirtyTicks += 1

        const threshold = Math.max(5, settings.store.minListenSeconds)
        const shouldCountPlay = !playCounted && sessionSeconds >= threshold
        if (shouldCountPlay) playCounted = true

        liveStore = recordListeningDelta(liveStore, activeTrack, 1, shouldCountPlay)

        if (dirtyTicks >= 10 || shouldCountPlay) {
            void flush()
        }
    }, 1000)

    api.onCleanup(() => {
        stopInterval()
        unsubPlayer()
        unsubTrack()
        void flush()
    })
}

export default defineAddon({
    id: addonConfig.id,
    name: addonConfig.name,
    settings,
    start: startTracker,
    slots: {
        playerBarButton: PlayerBarButton,
    },
    trackMenuItems: [
        {
            id: 'wrapped-track-stats',
            label: 'Статистика в Wrapped',
            icon: 'chartUp',
            position: 'end',
            onClick: async ({ track, api }) => {
                const latest = await loadWrappedStore(api.storage)
                const stat = latest.tracks[String(track.id)]
                if (!stat) {
                    await notifications.info('Этот трек ещё не попадал в статистику Wrapped')
                    return
                }
                await notifications.info(
                    `${stat.title}: ${stat.plays} просл. (${formatDurationHuman(stat.seconds)})`,
                )
            },
        },
    ],
})
