import {
    dirname, dontBotherWithKeys, formatBytes, getHFS, hfsEvent, hIcon, newDialog, prefix, with_, working,
    parentUri, pathEncode, closeDialog, anyDialogOpen, Falsy, operationSuccessful, err2msg, HIDE_IN_TESTS
} from './misc'
import { createElement as h, Fragment, isValidElement, MouseEvent, ReactNode, useEffect, useState } from 'react'
import { Btn, Bytes, Spinner } from './components'
import _ from 'lodash'
import { getEntryIcon, MISSING_PERM } from './BrowseFiles'
import { DirEntry, state } from './state'
import { deleteFiles } from './menu'
import { Link, LinkProps } from 'wouter'
import { navigate } from 'wouter/use-browser-location'
import { fileShow, getShowComponent } from './show'
import { alertDialog, promptDialog, toast } from './dialog'
import { apiCall, useApi } from '@hfs/shared/api'
import { inputComment } from './upload'
import { cut } from './clip'
import { loginDialog } from './login'
import { useInterval } from 'usehooks-ts'
import { frontEndApis } from '../../src/frontEndApis'
import { canExtract, extractArchive, extractionStatusLabel, useExtractionProgress } from './extract'
import i18n from './i18n'
const { t, useI18N } = i18n

interface FileMenuEntry {
    id?: string
    label: ReactNode
    subLabel?: ReactNode
    href?: string
    icon?: string
    toggled?: boolean
    onClick?: (ev:MouseEvent) => any
}

export async function openFileMenu(entry: DirEntry, ev: MouseEvent, addToMenu: (Falsy | FileMenuEntry | 'open' | 'delete' | 'show')[]) {
    const { uri, isFolder, s } = entry
    const canRead = !entry.p?.includes('r')
    const canList = !entry.p?.match(/L/i)
    const forbidden = entry.cantOpen === DirEntry.FORBIDDEN
    const cantDownload = forbidden || isFolder && !(canRead && entry.canArchive() && canList) // folders needs list+read+archive
    const extract = canExtract(entry)
    const menu = [
        extract && { id: 'extract', label: t`Extract`, icon: 'archive', onClick: () => extractArchive(entry) },
        !cantDownload && { id: 'download', label: t`Download`, href: uri + (isFolder ? '?get=zip' : '?dl'), icon: 'download', target: '_blank' },
        state.props?.can_comment && { id: 'comment', label: t`Comment`, icon: 'comment', onClick: () => editComment(entry) },
        ...addToMenu.map(x => {
            if (x === 'open') {
                if (forbidden) return
                const open = {
                    id: 'open',
                    icon: 'play',
                    label: t`file_open`,
                    href: uri,
                    target: isFolder || entry.web ? undefined : '_blank',
                    rel: isFolder || entry.web ? undefined : 'noopener noreferrer',
                    onClick: makeOnClickOpen(entry)
                }
                return !isFolder || open.onClick ? open : h(LinkClosingDialog, { to: uri, reloadDocument: entry.web }, hIcon(open.icon), open.label)
            }
            if (x === 'delete')
                return entry.canDelete() && {
                    id: 'delete',
                    label: t`Delete`,
                    icon: 'delete',
                    onClick: () => deleteFiles([entry.uri])
                }
            if (x === 'show')
                return !entry.cantOpen && getShowComponent(entry) && {
                    id: 'show',
                    label: t`Show`,
                    icon: 'image',
                    onClick: () => fileShow(entry)
                }
            return x
        }),
        entry.canDelete() && { id: 'rename', label: t`Rename`, icon: 'edit', onClick: () => rename(entry) },
        entry.canDelete() && { id: 'cut', label: t`Cut`, icon: 'cut', onClick: () => close(cut([entry])) },
        isFolder && !entry.web && !entry.cantOpen && { id: 'list', label: t`Get list`, href: uri + '?get=list&folders=*', icon: 'list', target: '_blank' },
    ].filter(Boolean)
    const folder = dirname(entry.n) || (entry.n.startsWith('/') ? '/' : '')
    const props = [
        { id: 'name', label: t`Name`, value: entry.name },
        typeof s === 'number' && { id: 'size', label: t`Size`,
            value: h(Fragment, {}, formatBytes(s), h('small', { className: HIDE_IN_TESTS }, prefix(' (', s > getHFS().kb && s.toLocaleString(), ')')) ) },
        entry.m && { id: 'timestamp', label: t`Modified`, value: entry.m.toLocaleString() },
        entry.c && { id: 'creation', label: t`Created`, value: entry.c.toLocaleString() },
        folder && {
            id: 'folder',
            label: t`Folder`,
            value: h(Link, {
                href: parentUri(uri),
                onClick: () => closeDialog(null, true)
            }, folder.replaceAll('/', ' / '))
        },
        isFolder && !entry.cantOpen && { id: 'folderSize', label: t`Size`, value: h(FolderSize) },
    ].filter(Boolean)
    const returned = hfsEvent('fileMenu', { entry, menu, props })
    const [promises, sync] = _.partition(returned, v => v instanceof Promise)
    applyReturned(sync)
    const ico = getEntryIcon(entry)
    const { close } = newDialog({
        title: isFolder ? t`Folder menu` : t`File menu`,
        className: 'file-dialog',
        icon: () => ico,
        position: Math.min(innerWidth, innerHeight) < 800 ? undefined
            : [ev.pageX, ev.pageY - scrollY] as [number, number],
        restoreFocus: ev.screenY || ev.screenX ? false : undefined,
        Content() {
            const {t} = useI18N()
            const extraction = useExtractionProgress(extract ? entry.uri : undefined)
            const { data, reload } = useApi<typeof frontEndApis.get_file_details>('get_file_details', { uris: [entry.uri] })
            const details = data?.details?.[0]
            const revoked = details?.upload?.approved === false
            const [pending, setPending] = useState(promises.length)
            useEffect(() => {
                let active = true
                for (const promise of promises)
                    promise.then(res => {
                        if (!active) return // a closed dialog must not apply late plugin results
                        applyReturned([res])
                        setPending(x => x - 1)
                    })
                return () => { active = false }
            }, [])
            const showProps = [ ...props,
                with_(renderUploaderFromDetails(details), value =>
                    value && { id: 'uploader', label: t`Uploader`, value })
            ]
            return h(Fragment, {},
                h('dl', { className: 'file-dialog-properties' },
                    dontBotherWithKeys(showProps.map(prop => isValidElement(prop) ? prop
                        : _.isPlainObject(prop) ? h('div', { id: `menu-prop-${prop.id}` }, h('dt', {}, prop.label), h('dd', {}, prop.value))
                            : null
                    )),
                    entry.cantOpen && h('div', {}, hIcon('password', { style: { marginRight: '.5em', marginTop: '.5em' } }), t(MISSING_PERM)),
                ),
                h('div', { className: 'file-menu' },
                    dontBotherWithKeys([
                        ...menu.map(item => item?.id === 'extract' && extraction.status
                            ? { ...item, label: `${extractionStatusLabel(extraction.status)} ${extraction.progress}%`, onClick: () => false }
                            : item),
                        details?.activeContent && {
                            id: 'approve-active-content',
                            label: revoked ? t`Approve active content` : t`Revoke approval`,
                            icon: revoked ? 'check' : 'cancel',
                            async onClick() {
                                await apiCall('set_upload_approved', {
                                    uri: entry.uri,
                                    approved: revoked,
                                }, { modal: working })
                                operationSuccessful()
                                reload()
                                return false
                            }
                        }
                    ].filter(Boolean).map((entry: FileMenuEntry, i) => // render menu entries
                        isValidElement(entry) ? entry
                            : entry?.label && h('a', {
                                key: i,
                                href: '#',
                                ..._.omit(entry, ['label', 'icon', 'toggled']),
                                id: entry.id && `menu-entry-${entry.id}`,
                                className: entry.toggled ? 'toggled' : undefined,
                                async onClick(ev: MouseEvent) {
                                    if (!entry.href)
                                        ev.preventDefault()
                                    try {
                                        if (false !== await entry.onClick?.(ev))
                                            close()
                                    }
                                    catch(e: any) {
                                        alertDialog(e)
                                    }
                                }
                            },
                                hIcon(entry.icon || 'file'),
                                h('label', { style: { display: 'flex', flexDirection: 'column' } },
                                    h('div', {}, entry.label),
                                    h('small', {}, entry.subLabel) )
                            )
                    )),
                    Boolean(pending) && h('div', { className: 'file-menu-skeleton', 'aria-hidden': true })
                )
            )
        }
    })

    function applyReturned(results: unknown[]) {
        menu.push(...results.flat().filter(Boolean) as typeof menu) // plugins may return an array of entries
        _.remove(menu, (x, i) => _.find(menu, y => x.id ? x.id === y.id : (!y.id && x.label === y.label), i + 1)) // later entries override earlier duplicates
    }

    function FolderSize() {
        const [id, setId] = useState('')
        const { data, error, loading } = useApi(id && 'calculate_folder_size', { uri: entry.uri, id }, { timeout: false })
        const partial = useApi(loading && 'get_folder_size_partial', { id })
        useInterval(partial.reload, 1000)
        return showRes(data || error)
            || (!loading ? h(Btn, {
                asText: true,
                label: t`Calculate`,
                onClick() { // anyone with this ID can read progress while the calculation is running
                    setId(crypto.getRandomValues(new Uint32Array(4)).join('-'))
                }
            }) : h('span', {},
                showRes(partial.data), ' ',
                h(Btn, {
                    asText: true,
                    label: t`Cancel`,
                    icon: h(Spinner),
                    onClick: () => setId(''),
                })
            ))

        function showRes(data: any) {
            return data && (
                data.code ? err2msg(data)
                    : h('span', {}, h(Bytes, _.pick(data,'bytes')),
                        ' / ', formatCount('n_files', data.files),
                        ' / ', formatCount('n_folders', data.folders),
                    )
            )
        }

        function formatCount(key: 'n_files' | 'n_folders', n: number) {
            // plural rules need the number before we add locale-specific grouping
            return t(key, { n }).replace(String(n), n.toLocaleString())
        }
    }
}

async function rename(entry: DirEntry) {
    const dest = await promptDialog(t`Name`, {
        value: entry.name,
        title: t`Rename`,
        onField: el => el.setSelectionRange(0, entry.name.lastIndexOf('.'))
    })
    if (!dest) return
    const { n, uri } = entry
    await apiCall('rename', { uri, dest }, { modal: working })
    const MSG = t`Operation successful`
    // location is fully encoded, while entry.uri uses pathEncode
    if (decodeURI(uri) === decodeURI(location.pathname)) //current folder
        return alertDialog(MSG)?.then(() =>
            navigate(uri + '../' + pathEncode(dest) + '/') )
    // update state instead of re-getting the list
    const newN = n.replace(/(.*?)[^/]+$/, (_,before) => before + dest)
    const newEntry = new DirEntry(newN, { key: n, ...entry }) // by keeping the old key, we avoid unmounting the element, that's causing focus lost
    const i = _.findIndex(state.list, { n })
    state.list[i] = newEntry
    // update filteredList too
    const j = _.findIndex(state.filteredList, { n })
    if (j >= 0)
        state.filteredList![j] = newEntry
    toast(MSG, 'success')
}

async function editComment(entry: DirEntry) {
    const res = await inputComment(entry.name, entry.comment)
    if (res === undefined) return
    await apiCall('comment', { uri: entry.uri, comment: res }, { modal: working })
    // location is fully encoded, while entry.uri uses pathEncode
    if (decodeURI(entry.uri) === decodeURI(location.pathname)) // is current folder = is from breadcrumb
        _.set(state, 'props.comment', res)
    else
        updateEntry(entry, e => e.comment = res)
    operationSuccessful()
}

function updateEntry(entry: DirEntry, cb: (e: DirEntry) => unknown) {
    cb(_.find(state.list, { n: entry.n })!)
}

export function LinkClosingDialog({ to, reloadDocument, ...props }: LinkProps & { to: string, reloadDocument?: boolean }) {
    return reloadDocument ? h('a', { ...props, href: to }) : h(Link, {
        ...props,
        href: '', // workaround to get dialogs and browser-history work correctly
        async onClick(ev: MouseEvent) {
            ev.preventDefault()
            while (anyDialogOpen())
                await closeDialog()?.closed
            navigate(to)
        }
    })
}

export function makeOnClickOpen(entry: DirEntry) {
    return !entry.cantOpen ? undefined : async (ev: any) => {
        ev.preventDefault()
        if (entry.cantOpen === DirEntry.FORBIDDEN)
            return alertDialog(t`Forbidden`, 'warning')
        if (!await loginDialog(true, false)) return // if we get here, login is required, and we can go on only if it succeeds
        if (entry.isFolder && !entry.web) // internal navigation
            return setTimeout(() => navigate(entry.uri)) // couldn't find the reason why navigating sync is reverted, so setTimeout
        location.href = entry.uri
    }
}

function renderUploaderFromDetails(details: any) {
    if (!details) return
    const { upload: u } = details
    return u && `${u.username||''}${prefix('@', u.ip)}`
}
