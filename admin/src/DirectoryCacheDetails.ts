import { createElement as h, ReactNode, useState } from 'react'
import { useInterval } from 'usehooks-ts'
import type { adminApis } from '../../src/adminApis'
import type { DirectoryCache } from '../../src/cross'
import { apiCall, useApiEx } from './api'
import { locale, t } from './i18n'
import { LinkBtn, wikiLink } from './mui'
import { alertDialog, toast } from './dialog'
import { useSnapState, VfsNodeAdmin } from './state'
import { SelectField } from '@hfs/mui-grid-form'
import { Alert, Box } from '@mui/material'
import { Warning } from '@mui/icons-material'
import _ from 'lodash'

export function directoryCacheField(file: VfsNodeAdmin, value?: DirectoryCache) {
    const rescans = h(Box, { sx: { maxWidth: '25em', whiteSpace: 'normal', fontWeight: 'normal' } },
        h(Box, { sx: { fontWeight: 'bold', color: 'text.primary' } }, t`Periodic rescans`),
        h('div', {}, t`Only needed when watching is unreliable, as can happen on network shares.`))
    const options: { label: string, value: DirectoryCache, subheader?: ReactNode }[] = [
        { label: t('directory_cache_disabled', "Disabled"), value: false },
        { label: t('directory_cache_enabled', "Enabled"), value: true },
        { label: t`Enabled and watching`, value: 'watch' },
        { label: t`Watch + rescan every hour`, value: 1, subheader: rescans },
        { label: t`Watch + rescan every 4 hours`, value: 4 },
        { label: t`Watch + rescan every 24 hours`, value: 24 },
        { label: t`Watch + rescan every week`, value: 168 },
    ]
    let parent = file.parent
    while (parent && parent.directory_cache == null)
        parent = parent.parent
    const inherited = parent?.directory_cache ?? false
    const inherit = { label: _.upperFirst(t`inherit`) + ' (' + options.find(o => o.value === inherited)?.label + ')', value: null }
    return {
        k: 'directory_cache', comp: SelectField, label: t`Directory cache`,
        options: file.isRoot ? options : [inherit, ...options],
        // keep the interval visible even when the inherited label wraps on narrow screens
        renderOption: (option: { label?: string, value: DirectoryCache | null }) =>
            wrapped(option.value === 'watch' ? t`Enabled and watching (recommended)` : option.label),
        slotProps: { select: { renderValue: value === 'watch' ? () => wrapped(t`Enabled and watching`) : undefined } },
        value: value ?? (file.isRoot ? false : null),
        helperText: h(CacheStatus, { key: file.id, uri: file.id }),
    }

    function wrapped(label?: string) {
        return h('span', { style: { whiteSpace: 'normal' } }, label)
    }
}

function CacheStatus({ uri }: { uri: string }) {
    const [open, setOpen] = useState(false)
    const { vfsModified } = useSnapState()
    const { data, error, reload, loading } = useApiEx<typeof adminApis.get_directory_cache_status>(
        !vfsModified && 'get_directory_cache_status', { paths: 'none', counts: false, uri })
    // only the open dialog should poll, and a slow request must be allowed to finish
    useInterval(() => { if (!loading) void reload() }, open || vfsModified || !data?.enabled && !error ? null : 1000)
    return h('span', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' } },
        !vfsModified && (error ? h('span', { role: 'alert' }, String(error)) : data?.enabled && h('span', { style: { display: 'inline-flex', gap: '0.5em' } },
            h(LinkBtn, { onClick: showDetails },
                data.updatingCount ? t`Updating` : t`Ready`,
                data.problemCount > 0 && h(Warning, {
                    titleAccess: t`Warnings`, color: 'warning', sx: { ml: 0.5, fontSize: '1.25em', verticalAlign: 'text-bottom' },
                })),
            !data.updatingCount && h(LinkBtn, {
                onClick: () => apiCall('refresh_directory_cache', { uri }).then(() => toast(t`Refresh requested`), alertDialog),
            }, t`Refresh now`),
        )),
        !vfsModified && data?.enabled && Boolean(data.networkPaths.length) && wikiLink('Directory-cache', t`Periodic rescans are recommended`),
    )

    async function showDetails() {
        setOpen(true)
        await alertDialog(h(DirectoryCacheDetails, { uri }), { title: t`Directory cache` })
        setOpen(false)
        reload()
    }
}

function DirectoryCacheDetails({ uri }: { uri: string }) {
    const [allPaths, setAllPaths] = useState(false)
    const [allProblems, setAllProblems] = useState(false)
    const { data, element, reload, loading } = useApiEx<typeof adminApis.get_directory_cache_status>(
        'get_directory_cache_status', { uri, paths: allPaths ? undefined : 'preview', allProblems })
    // polling must not abort a status request that is still waiting on the server
    useInterval(() => { if (!loading) void reload() }, 1000)
    if (element || !data) return element
    const paths = data.updating.map(path => h('li', { key: path }, diskPath(path)))
    if (data.updatingCount > paths.length)
        paths.splice(paths.length / 2, 0, h('li', { key: 'more', style: { listStyle: 'none' } }, showMore(setAllPaths)))
    const groups = _.sortBy(data.problemGroups, group => group.kind === 'read' && group.code === 'ENOENT')
    return h('div', {},
        h('p', {}, t('directory_cache_counts', {
            entryCount: data.entries, directoryCount: data.directories,
            entries: data.entries?.toLocaleString(locale), directories: data.directories?.toLocaleString(locale),
        })),
        h('p', {}, data.updatingCount ? t`Updating` + ' (' + data.updatingCount.toLocaleString(locale) + ')' : t`Ready`),
        data.problemCount > 0 && h(Alert, { severity: 'warning', sx: { overflowWrap: 'anywhere' } },
            h('strong', {}, t`Warnings`, ' (', data.problemCount.toLocaleString(locale), ')'),
            groups.map(({ kind, code, count }) => {
                const missing = kind === 'read' && code === 'ENOENT'
                const label = kind === 'watch' ? t`Cannot watch for changes`
                    : missing ? t`Path not found`
                    : code === 'EPERM' || code === 'EACCES' ? t`Access denied`
                    : t`Could not read folder`
                const items = data.problems.filter(p => p.kind === kind && p.code === code)
                const errorCode = code && h('code', { dir: 'ltr', style: { fontSize: '0.9em' } }, code)
                return h('details', { key: kind + ':' + code, open: !missing, style: { marginTop: '0.5em' } },
                    h('summary', { style: { cursor: 'pointer', fontWeight: 500 } },
                        label, ' (', count.toLocaleString(locale), ') ', !missing && errorCode),
                    h('div', { style: { paddingInlineStart: '1em', display: 'grid', gap: '0.3em', marginTop: '0.25em' } },
                        missing && errorCode,
                        items.map(({ path }) => h('div', { key: path }, diskPath(path))),
                        count > items.length && showMore(setAllProblems)))
            })),
        h('ul', { style: { overflowWrap: 'anywhere' } }, paths),
    )

    function showMore(expand: (value: boolean) => void) {
        return h(LinkBtn, { onClick: () => expand(true) }, '… ', t`Show more`, ' …')
    }

    function diskPath(path: string) {
        // keep the leading slash on the left even in a right-to-left dialog
        return h('bdi', { dir: 'ltr' }, path)
    }
}
