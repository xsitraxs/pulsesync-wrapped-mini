import {
    Button,
    Caption,
    defineAddon,
    IconButton,
    logger,
    modals,
    notifications,
    Tabs,
    Text,
    Tooltip,
    type AddonApi,
    type CurrentTrack,
    type RenderModalProps,
    type TabItem,
} from '@pulsesync/addon-sdk'
import { useState, useSyncExternalStore } from 'react'

import addonConfig from '../addon.config.mjs'
import { settings } from './settings.ts'
import {
    buildWrappedSummary,
    computeTickDelta,
    didTrackLoopBack,
    extractPositionSeconds,
    formatDurationHuman,
    LOOP_RESTART_THRESHOLD_SEC,
    normalizePeriod,
    normalizeTrackId,
    type WrappedPeriod,
} from './stats.ts'
import { createStoreController } from './store-controller.ts'

const PERIOD_LABELS: Record<WrappedPeriod, string> = {
    day: 'Сегодня',
    week: 'За 7 дней',
    month: 'За 30 дней',
    all: 'За всё время',
}

const PERIOD_TAB_ITEMS: readonly TabItem[] = [
    { value: 'day', label: PERIOD_LABELS.day },
    { value: 'week', label: PERIOD_LABELS.week },
    { value: 'month', label: PERIOD_LABELS.month },
    { value: 'all', label: PERIOD_LABELS.all },
]

const FLUSH_EVERY_DIRTY_TICKS = 10

const storeController = createStoreController()

// Защита от двойного клика: пока окно сводки открыто, повторное открытие не нужно.
let summaryModalOpen = false

function formatSummaryMessage(period: WrappedPeriod, topLimit: number): string {
    const safePeriod = normalizePeriod(period)
    const summary = buildWrappedSummary(storeController.getSnapshot(), safePeriod, topLimit)
    if (summary.totalSeconds === 0 && summary.totalPlays === 0) {
        return `Период: ${PERIOD_LABELS[safePeriod]}\n\nПока недостаточно данных. Послушай пару треков, и здесь появится твой топ.`
    }

    const lines: string[] = [
        `Период: ${PERIOD_LABELS[safePeriod]}`,
        `Время: ${formatDurationHuman(summary.totalSeconds)} · Прослушиваний: ${summary.totalPlays} · Треков: ${summary.uniqueTracks}`,
    ]

    if (summary.topTracks.length > 0) {
        lines.push('', 'Топ треков:')
        summary.topTracks.forEach((track, index) => {
            const playsSuffix = track.plays > 0 ? ` · ${track.plays} просл.` : ''
            lines.push(`${index + 1}. ${track.artists} — ${track.title} (${formatDurationHuman(track.seconds)}${playsSuffix})`)
        })
    }

    if (summary.topArtists.length > 0) {
        lines.push('', 'Топ исполнителей:')
        summary.topArtists.forEach((artist, index) => {
            const playsSuffix = artist.plays > 0 ? ` · ${artist.plays} просл.` : ''
            lines.push(`${index + 1}. ${artist.name} (${formatDurationHuman(artist.seconds)}${playsSuffix})`)
        })
    }

    return lines.join('\n')
}

type WrappedModalProps = RenderModalProps & {
    initialPeriod: WrappedPeriod
    topLimit: number
}

function WrappedSummaryModal({ controller, initialPeriod, topLimit }: WrappedModalProps) {
    const [selectedPeriod, setSelectedPeriod] = useState<WrappedPeriod>(initialPeriod)
    const [confirmingReset, setConfirmingReset] = useState(false)
    const [resetting, setResetting] = useState(false)

    const store = useSyncExternalStore(storeController.subscribe, storeController.getSnapshot, storeController.getSnapshot)
    const summary = buildWrappedSummary(store, selectedPeriod, topLimit)
    const isEmpty = summary.totalSeconds === 0 && summary.totalPlays === 0

    const handleReset = async () => {
        if (resetting) return
        setResetting(true)
        try {
            await storeController.clear()
            setConfirmingReset(false)
            await notifications.info('Статистика мини-Wrapped очищена')
        } catch (error) {
            logger.error('Не удалось очистить статистику мини-Wrapped', error)
            await notifications.error('Не удалось очистить статистику')
        } finally {
            setResetting(false)
        }
    }

    return (
        <div style={{ display: 'grid', gap: '16px', minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                <Caption as="div" size="l" weight="bold">
                    PulseSync Wrapped Mini
                </Caption>
            </div>

            <Tabs
                label="Период сводки"
                items={PERIOD_TAB_ITEMS}
                value={selectedPeriod}
                onChange={next => {
                    setSelectedPeriod(normalizePeriod(next, selectedPeriod))
                    setConfirmingReset(false)
                }}
            >
                {isEmpty ? (
                    <div style={{ padding: '8px 0' }}>
                        <Text size="m">Пока недостаточно данных за этот период. Послушай пару треков, и здесь появится твой топ.</Text>
                    </div>
                ) : (
                    <div style={{ display: 'grid', gap: '14px' }}>
                        <Caption as="div" size="m" weight="medium">
                            {`Время: ${formatDurationHuman(summary.totalSeconds)} · Прослушиваний: ${summary.totalPlays} · Треков: ${summary.uniqueTracks}`}
                        </Caption>

                        {summary.topTracks.length > 0 && (
                            <div style={{ display: 'grid', gap: '6px' }}>
                                <Caption as="div" size="m" weight="bold">
                                    Топ треков
                                </Caption>
                                {summary.topTracks.map((track, index) => {
                                    const playsText = track.plays > 0 ? ` · ${track.plays} просл.` : ''
                                    return (
                                        <Text key={track.id} as="div" size="s" lineClamp={1}>
                                            {`${index + 1}. ${track.artists} — ${track.title} (${formatDurationHuman(track.seconds)}${playsText})`}
                                        </Text>
                                    )
                                })}
                            </div>
                        )}

                        {summary.topArtists.length > 0 && (
                            <div style={{ display: 'grid', gap: '6px' }}>
                                <Caption as="div" size="m" weight="bold">
                                    Топ исполнителей
                                </Caption>
                                {summary.topArtists.map((artist, index) => {
                                    const playsText = artist.plays > 0 ? ` · ${artist.plays} просл.` : ''
                                    return (
                                        <Text key={artist.name} as="div" size="s" lineClamp={1}>
                                            {`${index + 1}. ${artist.name} (${formatDurationHuman(artist.seconds)}${playsText})`}
                                        </Text>
                                    )
                                })}
                            </div>
                        )}
                    </div>
                )}
            </Tabs>

            {confirmingReset ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <Caption as="span" size="s" weight="medium">
                        Очистить всю историю без возврата?
                    </Caption>
                    <div style={{ display: 'flex', gap: '8px' }}>
                        <Button variant="outline" size="s" disabled={resetting} onClick={() => setConfirmingReset(false)}>
                            Отмена
                        </Button>
                        <Button color="primary" size="s" icon="bucket" disabled={resetting} onClick={handleReset}>
                            Да, очистить
                        </Button>
                    </div>
                </div>
            ) : (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <div>
                        {(store.totalSeconds > 0 || store.totalPlays > 0) && (
                            <Button variant="text" size="s" icon="reset" onClick={() => setConfirmingReset(true)}>
                                Сбросить статистику
                            </Button>
                        )}
                    </div>
                    <Button color="primary" size="s" onClick={() => controller.close(false)}>
                        Закрыть
                    </Button>
                </div>
            )}
        </div>
    )
}

function PlayerBarButton() {
    const { enabled, period, topLimit } = settings.use()

    if (!enabled) return null

    const openSummary = async () => {
        if (summaryModalOpen) return
        summaryModalOpen = true
        try {
            const safePeriod = normalizePeriod(period)
            try {
                await modals.open(props => <WrappedSummaryModal {...props} initialPeriod={safePeriod} topLimit={topLimit} />)
            } catch {
                // Fallback for older host builds where custom modal rendering may be unavailable
                await modals.alert({
                    title: 'PulseSync Wrapped Mini',
                    message: formatSummaryMessage(safePeriod, topLimit),
                    confirmLabel: 'Закрыть',
                })
            }
        } finally {
            summaryModalOpen = false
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
    await storeController.init(api.storage, api.logger)

    let activeTrack: CurrentTrack | null = null
    let isPlaying = false
    let activeTrackId: string | null = null
    let sessionSeconds = 0
    let playCounted = false
    let dirtyTicks = 0
    let lastTickAt: number | null = null
    let lastKnownPositionSec: number | null = null

    const resetSession = () => {
        sessionSeconds = 0
        playCounted = false
    }

    const unsubStoreCleared = storeController.onStoreCleared(() => {
        resetSession()
        dirtyTicks = 0
    })

    const flush = async () => {
        dirtyTicks = 0
        await storeController.flush(api.storage, api.logger)
    }

    const syncTrack = (track: CurrentTrack | null, positionSec?: number | null) => {
        const nextId = track ? normalizeTrackId(track.id) || null : null
        if (nextId !== activeTrackId) {
            activeTrackId = nextId
            resetSession()
            lastKnownPositionSec = positionSec ?? null
        } else if (positionSec !== undefined && positionSec !== null) {
            // Detect Repeat-One or manual rewind back to the beginning after a play was already counted.
            // Если предыдущая позиция никогда не наблюдалась, но пришёл явный рестарт (0с),
            // тоже начинаем новую сессию — иначе повторы одного трека не засчитаются.
            if (
                playCounted &&
                (didTrackLoopBack(lastKnownPositionSec, positionSec) || (lastKnownPositionSec === null && positionSec <= LOOP_RESTART_THRESHOLD_SEC))
            ) {
                resetSession()
            }
            lastKnownPositionSec = positionSec
        }
        activeTrack = nextId ? track : null
    }

    try {
        const snapshot = await api.player.getSnapshot()
        isPlaying = Boolean(snapshot?.isPlaying)
        lastTickAt = isPlaying ? Date.now() : null
        syncTrack(snapshot?.track ?? null, extractPositionSeconds(snapshot?.progress))
    } catch (error) {
        api.logger.warn('Не удалось прочитать начальное состояние плеера', error)
    }

    const unsubPlayer = api.player.onChange(snapshot => {
        const wasPlaying = isPlaying
        const nextPlaying = Boolean(snapshot?.isPlaying)
        const now = Date.now()

        isPlaying = nextPlaying
        if (!wasPlaying && nextPlaying) {
            lastTickAt = now
        } else if (wasPlaying && !nextPlaying) {
            lastTickAt = null
        }

        syncTrack(snapshot?.track ?? null, extractPositionSeconds(snapshot?.progress))
        if (wasPlaying && !nextPlaying) {
            void flush()
        }
    })

    const unsubTrack = api.player.onTrackChange(track => {
        const prevTrackId = activeTrackId
        syncTrack(track, 0)
        if (isPlaying) {
            lastTickAt = Date.now()
        }
        if (prevTrackId !== activeTrackId) {
            void flush()
        }
    })

    let tickBusy = false

    const stopInterval = api.setInterval(() => {
        if (!isPlaying || !activeTrack) {
            lastTickAt = null
            return
        }
        // Предыдущий снапшот ещё в пути — не запускаем параллельные тики.
        if (tickBusy) return

        const now = Date.now()
        const wallSeconds = lastTickAt === null ? 1 : (now - lastTickAt) / 1000
        lastTickAt = now
        const trackIdAtTick = activeTrackId
        tickBusy = true

        void (async () => {
            try {
                // Реальная позиция плеера надёжнее wall-clock: не теряет время при троттлинге
                // таймера в фоне и не засчитывает сон/паузу, когда позиция не двигалась.
                // Таймаут страхует от зависшего RPC — иначе тик потерялся бы навсегда.
                let livePositionSec: number | null = null
                try {
                    const snapshot = await Promise.race([
                        api.player.getSnapshot(),
                        new Promise<Awaited<ReturnType<typeof api.player.getSnapshot>> | null>(resolve => {
                            api.setTimeout(() => resolve(null), 1000)
                        }),
                    ])
                    livePositionSec = extractPositionSeconds(snapshot?.progress)
                } catch {
                    // Плеер недоступен — computeTickDelta откатится на wall-clock с потолком.
                }

                // Смена трека во время ожидания снапшота: не приписываем прошлому треку время нового.
                if (activeTrackId !== trackIdAtTick) return

                const tick = computeTickDelta(wallSeconds, livePositionSec, lastKnownPositionSec)
                lastKnownPositionSec = tick.nextPositionSec
                if (tick.loopRestart) resetSession()

                const deltaSeconds = tick.deltaSeconds
                sessionSeconds += deltaSeconds
                dirtyTicks += 1

                const threshold = Math.max(5, settings.store.minListenSeconds)
                const shouldCountPlay = !playCounted && sessionSeconds >= threshold
                if (shouldCountPlay) playCounted = true

                storeController.recordDelta(activeTrack, deltaSeconds, shouldCountPlay, now)

                if (dirtyTicks >= FLUSH_EVERY_DIRTY_TICKS || shouldCountPlay) {
                    void flush()
                }
            } finally {
                tickBusy = false
            }
        })()
    }, 1000)

    api.onCleanup(() => {
        stopInterval()
        unsubPlayer()
        unsubTrack()
        unsubStoreCleared()
        void (async () => {
            try {
                await flush()
                // Один повтор: если запись не удалась, флаг dirty останется true.
                if (storeController.isDirty()) await flush()
            } catch (error) {
                api.logger.warn('Не удалось сохранить статистику Wrapped при остановке', error)
            } finally {
                storeController.resetMemory()
            }
        })()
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
            onClick: async ({ track }) => {
                const trackId = normalizeTrackId(track.id)
                const stat = trackId ? storeController.getSnapshot().tracks[trackId] : undefined
                if (!stat) {
                    await notifications.info('Этот трек ещё не попадал в статистику Wrapped')
                    return
                }
                await notifications.info(`${stat.title}: ${stat.plays} просл. (${formatDurationHuman(stat.seconds)})`)
            },
        },
    ],
})
