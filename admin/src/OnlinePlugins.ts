// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { useApiList } from './api'
import { Fragment, createElement as h, useState } from 'react'
import { locale, t } from './i18n'
import { DataTable } from './DataTable'
import { err2msg, newDialog, wantArray, xlate } from './misc'
import { ArrowBack, ArrowForward, Download, RemoveRedEye, Search } from '@mui/icons-material'
import { StringField } from '@hfs/mui-grid-form'
import { useDebounce } from 'usehooks-ts'
import { descriptionField, themeField } from './InstalledPlugins'
import { Flex, IconBtn } from './mui'
import { installPluginFromResult, PLUGIN_ERRORS, renderPluginName } from './plugin'

// a constant, because DataTable recomputes the visibility when this object changes
const HIDDEN_BY_DEFAULT = { version: false, pushed_at: false, license: false }

export default function OnlinePlugins() {
    const [search, setSearch] = useState('')
    const debouncedSearch = useDebounce(search, 1000)
    // no reconnectGraceSeconds: reload the list on reconnect to include catalog updates missed while disconnected
    const { list, error, initializing, props } = useApiList('get_online_plugins', { text: debouncedSearch })
    return h(Fragment, {},
        h(StringField, {
            value: search,
            onChange: setSearch as any,
            start: h(Search),
            typing: true,
            label: t`Search text`,
            helperText: t("Plugin lists are cached for 5 minutes.")
                + (props?.updatedAt ? ' ' + t("Updated: {time}", { time: new Date(props.updatedAt).toLocaleString(locale) }) : '')
                + (props?.refreshing ? ' ' + t`Updating…` : '')
        }),
        h(DataTable, {
            error: error && err2msg(xlate(error, PLUGIN_ERRORS)),
            rows: list.length ? list : [], // workaround for DataGrid bug causing 'no rows' message to be not displayed after 'loading' was also used
            noRows: t`No compatible plugins have been found`,
            fillFlex: true,
            initializing,
            columnVisibilityModel: HIDDEN_BY_DEFAULT,
            persist: 'onlinePlugins', // DataTable saves only the choices of the user, so the columns hidden by width stay automatic
            columns: [
                {
                    field: 'id',
                    headerName: t`Name`,
                    flex: 1,
                    renderCell: renderPluginName,
                    mergeRender: { description: { sx: { fontSize: 'x-small' } } },
                },
                {
                    field: 'version', headerName: t`Version`,
                    width: 70,
                },
                {
                    field: 'pushed_at',
                    headerName: t`last update`,
                    valueGetter: (value) => new Date(value).toLocaleDateString(locale),
                },
                {
                    field: 'license', headerName: t`License`,
                    width: 80,
                },
                themeField,
                {
                    ...descriptionField,
                    flex: 3,
                    hideUnder: 'sm',
                },
                {
                    field: 'stargazers_count',
                    width: 50,
                    headerName: t`stars`,
                    align: 'center',
                    hideUnder: 'sm',
                },
            ],
            actions: ({ row, id }) => [
                h(IconBtn, {
                    icon: Download,
                    title: t`Install`,
                    progress: row.downloading,
                    disabled: row.installed && "Already installed",
                    tooltipProps: { placement:'bottom-end' }, // workaround problem with horizontal scrolling by moving the tooltip leftward
                    onClick: () => installPluginFromResult(row)
                }),
                h(IconBtn, {
                    icon: RemoveRedEye,
                    disabled: !row.preview,
                    onClick: () => newDialog({
                        title: id,
                        Content: () => h(ShowImages, { imgs: wantArray(row.preview) })
                    })
                }),
            ]
        })
    )
}

export function ShowImages({ imgs }: { imgs: string[] }) {
    const [cur, setCur] = useState(0)
    return h(Flex, { vert: true, flex: 1 },
        h(Flex, { vert: true, center: true, height: 0, flex: 'auto', minHeight: '50vh', minWidth: '50vw'  },
            h('img', { src: imgs[cur], style: { margin: 'auto', /*center*/ maxWidth: '100%', maxHeight: '100%' /*limit*/ } }),
        ),
        imgs.length > 1 && h(Flex, { center: true },
            h(IconBtn, { icon: ArrowBack,    disabled: !cur, onClick: () => setCur(cur - 1) }),
            h(IconBtn, { icon: ArrowForward, disabled: cur >= imgs.length - 1, onClick: () => setCur(cur + 1) }),
        ),
    )
}
