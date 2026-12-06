import { defineAddonSettings, SettingType } from '@pulsesync/addon-sdk'

export const settings = defineAddonSettings([
    {
        title: 'Wrapped',
        items: {
            enabled: {
                type: SettingType.BOOLEAN,
                name: 'Кнопка в плеере',
                description: 'Показывать иконку мини-Wrapped на панели плеера.',
                default: true,
            },
            period: {
                type: SettingType.SELECT,
                name: 'Период сводки',
                description: 'Период, который открыт по умолчанию в окне мини-Wrapped. Внутри окна период переключается вкладками.',
                default: 'week',
                options: [
                    { value: 'day', label: 'Сегодня' },
                    { value: 'week', label: 'За 7 дней' },
                    { value: 'month', label: 'За 30 дней' },
                    { value: 'all', label: 'За всё время' },
                ],
            },
            minListenSeconds: {
                type: SettingType.NUMBER,
                name: 'Порог засчитывания (сек)',
                description: 'Сколько секунд должен играть трек, чтобы засчитаться в прослушивания.',
                default: 25,
                min: 5,
                max: 120,
                step: 5,
            },
            topLimit: {
                type: SettingType.NUMBER,
                name: 'Размер топа',
                description: 'Сколько позиций выводить в списках топ-треков и исполнителей.',
                default: 5,
                min: 3,
                max: 15,
                step: 1,
            },
        },
    },
])
