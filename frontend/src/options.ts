// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { newDialog } from './dialog'
import { state, useSnapState } from './state'
import { createElement as h, Fragment } from 'react'
import { Checkbox, CustomCode, FlexV, Select } from './components'
import { getHFS, hIcon, MAX_TILE_SIZE, SORT_BY_OPTIONS, THEME_OPTIONS } from './misc'
import { MenuLink } from './menu'
import _ from 'lodash'
import i18n from './i18n'
const { useI18N } = i18n

export function showOptions (){
    newDialog({
        title: () => h(Fragment, {}, useI18N().t(`Options`)),
        className: 'options-dialog',
        icon: () => hIcon('options'),
        Content
    })

    function Content(){
        const snap = useSnapState()
        const {t} = useI18N()
        return h(FlexV, { gap: '1.5em' },
            h(CustomCode, { name: 'beforeOptions' }),

            snap.adminUrl && h(MenuLink, {
                id: 'admin-link',
                icon: 'admin',
                label: t`Admin-panel`,
                href: snap.adminUrl,
                target: 'admin',
            }),
            h(Select, {
                id: 'option-sort-by',
                options: SORT_BY_OPTIONS.map(x => ({
                    value: x,
                    label: t("Sort by:", { by: t(x) })
                })),
                value: snap.sort_by,
                onChange(v) { state.sort_by = v }
            }),
            h(Checkbox, {
                id: 'option-invert-order',
                value: snap.invert_order,
                onChange(v) { state.invert_order = v }
            }, t`Invert order`),
            h(Checkbox, {
                id: 'option-folders-first',
                value: snap.folders_first,
                onChange(v) { state.folders_first = v }
            }, t`Folders first`),
            h(Checkbox, {
                id: 'option-sort-numerics',
                value: snap.sort_numerics,
                onChange(v) { state.sort_numerics = v }
            }, t`Numeric names`),

            h('div', { id: 'option-tile-size' },
                h('div', {}, t`Tiles mode:`, ' ', state.tile_size || t`off`),
                h('input', {
                    type: 'range',
                    'aria-label': t`Tiles mode:`,
                    min: 0, max: MAX_TILE_SIZE,
                    value: snap.tile_size,
                    onChange(ev: any) {
                        state.tile_size = Number(ev.target.value)
                    }
                }),
            ),

            !getHFS().forceTheme && h(Select, {
                id: 'option-theme',
                options: _.map(THEME_OPTIONS, (value, label) => ({ label: t`theme:` + ' ' + t(label), value })),
                value: snap.theme,
                onChange(v) {
                    state.theme = v
                }
            }),

            !_.isEmpty(getHFS().lang) && h(Checkbox, {
                id: 'option-english',
                value: snap.disableTranslation,
                onChange(v) {
                    i18n.state.disabled = state.disableTranslation = v
                }
            }, "English"),

            h(CustomCode, { name: 'afterOptions' }),
        )
    }
}
