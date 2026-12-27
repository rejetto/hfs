// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { createElement as h, Fragment, MouseEvent, ReactElement, useLayoutEffect, useRef } from 'react'
import { Link } from 'wouter'
import { anyDialogOpen, getPrefixUrl, hIcon } from './misc'
import { DirEntry, state, useSnapState } from './state'
import { usePath, reloadList } from './useFetchList'
import { openFileMenu } from './fileMenu'
import { createFolder } from './upload'
import { dragFilesDestination } from './dragFiles'
import i18n from './i18n'
const { useI18N } = i18n

export function Breadcrumbs() {
    const base = getPrefixUrl() + '/'
    const currentPath = usePath().slice(base.length,-1)
    let prev = base
    const breadcrumbs = currentPath ? currentPath.split('/').map(x => [prev += x + '/', decodeURIComponent(x)]) : []
    const {t} = useI18N()
    return h(Fragment, {},
        h(Breadcrumb, { id: 'breadcrumb-parent', path: '..', disabled: currentPath.length <= 0, label: hIcon('parent', { alt: t`parent folder` }) }),
        h(Breadcrumb, { id: 'breadcrumb-home', path: base, ...currentLabel(!currentPath, hIcon('home', { alt: t`home` })) }),
        breadcrumbs.map(([path,label], i) =>
            h(Breadcrumb, { key: path, path, ...currentLabel(i === breadcrumbs.length - 1, label) }) )
    )

    function currentLabel(isCurrent: boolean, label: string | ReactElement) {
        return !isCurrent ? { label } : {
            current: true,
            label: h(Fragment, {}, label, hIcon('menu', { style: { position: 'relative', top: 1 } }))
        }
    }
}

function Breadcrumb({ path, label, current, id, disabled }: { disabled?: boolean, id?: string, current?: boolean, path: string, label?: string | ReactElement }) {
    const PAD = '\u00A0\u00A0' // make small elements easier to tap. Don't use min-width 'cause it requires display-inline that breaks word-wrapping
    if (typeof label === 'string' && label.length < 3)
        label = PAD + label + PAD
    const {t} = useI18N()
    const snap = useSnapState()
    // the menu captures permissions at creation, so wait for folder properties, not the entire listing
    const waiting = current && (snap.uri !== location.pathname || snap.loading && !snap.props)
    const pending = useRef<MouseEvent>()
    useLayoutEffect(() => {
        const ev = pending.current
        if (!ev || waiting) return
        pending.current = undefined
        if (current && !anyDialogOpen())
            openMenu(ev)
    }, [waiting])
    return h(Link, {
        className: 'breadcrumb' + (disabled ? ' disabled' : ''),
        href: path || '/',
        ...!current && dragFilesDestination, // we don't really know if this folder allows upload, but in the worst case the user will get an error
        id,
        onClick(ev: MouseEvent) {
            if (disabled) return ev.preventDefault()
            if (!current) return
            ev.preventDefault()
            if (waiting)
                pending.current = ev
            else
                openMenu(ev)
        }
    }, label)

    function openMenu(ev: MouseEvent) {
        const { props } = state
        const p = (props?.can_archive ? '' : 'a') + (props?.can_delete ? 'D' : 'd')
        // the prefix is already encoded and is not part of the virtual folder name
        const folder = decodeURIComponent(path.slice(getPrefixUrl().length))
        void openFileMenu(new DirEntry(folder, { p, comment: props?.comment }, path), ev, [
            props?.can_upload && {
                id: 'create-folder',
                label: t`Create folder`,
                icon: 'folder',
                onClick: createFolder,
            },
            {
                id: 'reload',
                label: t`Reload`,
                icon: 'reload',
                onClick() {
                    state.remoteSearch = undefined
                    state.stopSearch?.()
                    reloadList()
                }
            }
        ])
    }
}
