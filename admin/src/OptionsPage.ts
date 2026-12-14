// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { Box, Button, FormHelperText, Tab, Tabs } from '@mui/material';
import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { t } from './i18n'
import { apiCall, useApiEx } from './api'
import { state, useSnapState } from './state'
import { Link as RouterLink } from 'wouter'
import { EditNote, Refresh, Warning } from '@mui/icons-material'
import { adminApis } from '../../src/adminApis'
import {
    MAX_TILE_SIZE, REPO_URL, SORT_BY_OPTIONS, THEME_OPTIONS, CFG, IMAGE_FILEMASK, Dict, md, with_, try_, ipForUrl, Html,
    useFixSticky, DOWNLOAD_ONLY,
} from './misc'
import {
    iconTooltip, LinkBtn, propsForModifiedValues, wikiLink, useBreakpoint, NetmaskField, WildcardsSupported,
    execDoneMessage,
} from './mui'
import {
    Form, BoolField, NumberField, SelectField, FieldProps, Field, type FieldDescriptor, type FormProps, type FormApi, StringField,
} from '@hfs/mui-grid-form'
import { ArrayField } from './ArrayField'
import FileField from './FileField'
import { alertDialog, confirmDialog, toast } from './dialog'
import { proxyWarning } from './HomePage'
import _ from 'lodash';
import { proxy, subscribe, useSnapshot } from 'valtio'
import { TextEditorField } from './TextEditor'
import { WhoField } from './WhoField';
import { SERVER_CODE_SPLIT, parseServerCode } from '../../src/serverCode'
import { highlight, languages } from 'prismjs'
import { isCertError, isKeyError, suggestMakingCert } from './cert'
import { useRoutedTab } from './routing'
import { useInterval } from 'usehooks-ts'
import DirectoryCacheDetails from './DirectoryCacheDetails'

let loaded: Dict | undefined
const TAB_PATHS = ['net', 'frontend', 'uploads', 'others']
const pageState = proxy({
    changes: {} as Dict
})

//subscribeKey is not working (anymore) on nested changes
subscribe(state, (ops) => {
    if (ops.some(op => op[1][0] === 'config'))
        recalculateChanges()
})

export default function OptionsPage() {
    const { data, reload: reloadConfig, element } = useApiEx('get_config', { omit: ['vfs'] })
    const snap = useSnapState()
    const { changes } = useSnapshot(pageState)
    const statusApi  = useApiEx<typeof adminApis.get_status>(data && 'get_status')
    const [cacheDetailsOpen, setCacheDetailsOpen] = useState(false)
    const cacheApi = useApiEx<typeof adminApis.get_directory_cache_status>(data && 'get_directory_cache_status', { paths: 'none' })
    const status = statusApi.data
    const reloadStatus = statusApi.reload
    const makeCert = () => suggestMakingCert(saved => {
        if (loaded)
            Object.assign(loaded, saved)
        setTimeout(reloadStatus, 1000) // give some time for backend to apply
        setTimeout(reloadStatus, 2000) // try again in case it's very slow
    })
    useEffect(() => void reloadStatus(), [data]) //eslint-disable-line
    useEffect(() => void cacheApi.reload(), [data]) //eslint-disable-line
    const sm = useBreakpoint('sm')
    const saveBtnRef = useRef<HTMLButtonElement>(null)
    const tabsSticky = useFixSticky()
    const formApi = useRef<FormApi>()
    const [tab, setTab] = useRoutedTab('options', TAB_PATHS)
    // polling must not abort a status request that is still waiting on the server
    useInterval(() => { if (!cacheApi.loading) void cacheApi.reload() }, tab === 3 && !cacheDetailsOpen ? 1000 : null)
    const fieldTabs: Dict<number> = {}

    const admins = useApiEx('get_admins').data?.list

    const connectionAddress = status?.connectionAddress
    const isLH = window.location.hostname === 'localhost'
    const isV6 = connectionAddress?.includes(':')
    const listenInterfaceOptions = [
        { label: t`any`, value: '', disabled: false },
        { label: t`any IPv4`, value: '0.0.0.0', disabled: !isLH && (!connectionAddress || isV6) },
        { label: t`any IPv6`, value: '::', disabled: !isLH && (!connectionAddress || !isV6) },
        ...['127.0.0.1', '::1'].map(x => ({ label: x, value: x, disabled: !isLH && connectionAddress !== x })),
        ...status?.ips?.map(x => ({ value: x, disabled: connectionAddress !== x })) || [],
    ]

    if (element)
        return element
    if (statusApi.error)
        return statusApi.element
    const values = (loaded !== data) ? (state.config = loaded = data) : snap.config
    const maxSpeedDefaults = {
        comp: NumberField,
        min: 1,
        unit: "KB/s",
        placeholder: t`no limit`,
        sm: 6,
    }
    const maxDownloadsDefaults = {
        comp: NumberField,
        placeholder: t`no limit`,
        toField: (x: any) => x || '',
        sm: 4,
    }
    const httpsEnabled = values[CFG.https_port] >= 0
    return h(Form, {
        apiRef: formApi,
        sx: { maxWidth: '60em' },
        values,
        set(v, k) {
            state.config[k] = v
        },
        stickyBar: true,
        onError: alertDialog,
        onValidation(errors: false | Dict, submitting: boolean) {
            if (!submitting)
                return
            const firstError = errors && Object.keys(errors).find(k => errors[k])
            // reveal the first invalid field before Form scrolls to it
            if (firstError && fieldTabs[firstError] !== undefined)
                setTab(fieldTabs[firstError])
        },
        save: {
            children: t`Save`,
            ref: saveBtnRef,
            onClick: save,
            ...propsForModifiedValues( Object.keys(changes).length>0),
        },
        barSx: { gap: 2 },
        addToBar: [
            h(Button, {
                onClick() {
                    void reloadConfig().then(() => formApi.current?.resetValidation())
                    reloadStatus()
                },
                startIcon: h(Refresh),
            }, t`Reload`),
            h(Button, { // @ts-ignore
                component: RouterLink,
                href: "/config",
                startIcon: h(EditNote),
            }, sm ? t`Config file` : t`File`),
        ],
        defaults() {
            return { xs: 6 }
        },
        fields: fieldsForTabs({
            "Net": [
                { k: CFG.port, comp: PortField, xs: 12, sm: 4, label:t`HTTP port`, status: status?.http||true, suggestedPort: 80 },
                { k: CFG.https_port, comp: PortField, xs: 12, sm: 4, label: t`HTTPS port`, status: status?.https||true, suggestedPort: 443,
                    onChange(v: number) {
                        if (v >= 0 && !httpsEnabled && !values[CFG.cert])
                            void makeCert()
                        return v
                    }
                },
                { k: CFG.upnp_enabled, comp: BoolField, xs: 12, sm: 4, label: t`UPnP/SSDP`,
                    helperText: t`Port forwarding and double-NAT detection` },

                httpsEnabled && { k: CFG.cert, comp: FileField, sm: 4, label: t`HTTPS certificate file`,
                    helperText: wikiLink('HTTPS#certificate', t`What is this?`),
                    error: with_(status?.https.error, e => isCertError(e) && (
                        status!.https.listening ? e
                            : [e, ' - ', h(LinkBtn, { key: 'fix', onClick: makeCert }, t`make one`)] )),
                },
                httpsEnabled && { k: CFG.private_key, comp: FileField, sm: 4, label: t`HTTPS private key file`,
                    ...with_(status?.https.error, e => isKeyError(e) ? { error: true, helperText: e } : null)
                },
                httpsEnabled && { k: CFG.force_https, comp: BoolField, label: t`Force HTTPS`, sm: 4, disabled: !httpsEnabled || values[CFG.port] < 0,
                    helperText: t`Not applied to localhost. Doesn't work with proxies.`
                },

                {
                    k: CFG.listen_interface,
                    comp: SelectField,
                    label: t`Listen interface`,
                    sm: 4,
                    afterList: listenInterfaceOptions.some(x => x.disabled)
                        && h(Box, { sx: { p: '8px 16px 0', borderTop: '1px solid', fontSize: 'small' } }, t`If an address is disabled, connect through it to select it`),
                    options: listenInterfaceOptions,
                },
                { k: CFG.max_kbps,        ...maxSpeedDefaults, sm: 4, label: t`Limit output`, helperText: t`Doesn't apply to localhost` },
                { k: CFG.max_kbps_per_ip, ...maxSpeedDefaults, sm: 4, label: t`Limit output per-IP` },

                { k : CFG.max_downloads, ...maxDownloadsDefaults, label: t`Max downloads`, helperText: t`Number of simultaneous downloads` },
                { k : CFG.max_downloads_per_ip, ...maxDownloadsDefaults, label: t`Max downloads per-IP` },
                { k : CFG.max_downloads_per_account, ...maxDownloadsDefaults, label: t`Max downloads per-account`, helperText: t`Overrides other limits` },

                { k: CFG.admin_net, comp: NetmaskField, xs: 12, sm: 6, label: t`Admin-panel accessible from`, placeholder: t`any address`,
                    helperText: t`admin_net_localhost_hint`
                },
                { k: CFG.localhost_admin, comp: BoolField, xs: 12, sm: 6, label: t`Consider localhost access as Admin`,
                    getError: x => !x && admins?.length===0 && t`First create at least one admin account`,
                    helperText: t`Access admin-panel without entering credentials`
                },

                { k: CFG.proxies, comp: NumberField, xs: 6, md: 3, max: 9, label: t`Number of incoming HTTP proxies`, placeholder: t`none`,
                    error: proxyWarning(values, status),
                    helperText: values.proxies > 0
                        ? h(Box<'span'>, { component: 'span', sx: { color: 'warning.main' } },
                            t`Configure your firewall to allow only trusted proxies to connect to HFS.`)
                        : t`Necessary to detect users' IP`
                },
                { k: CFG.outbound_interface, comp: SelectField, xs: 6, md: 3, label: t`Outbound interface`,
                    options: [{ label: t`automatic`, value: '' }, ...status?.ips?.map(value => ({ value })) || []] },
                { k: CFG.outbound_proxy, xs: 6, md: 4, label: t`Outbound proxy`, placeholder: t`none`, helperText: t`URL form`,
                    getError: x => try_(() => x && new URL(x) && '', () => "Invalid URL") },
                { k: CFG.allowed_referer, comp: AllowedReferer, md: 2, placeholder: t`any`, label: t`Links from other websites`,
                    helperText: t`In case another website is linking your files` },

                { k: CFG.block, label: false, comp: ArrayField, xs: 12, prepend: true, sm: true, autoRowHeight: true,
                    form: { sx: { maxWidth: '40em' } },
                    fields: [
                        { k: 'ip', label: t`Blocked IP`, sm: 12, required: true, wrap: true, $width: 2, comp: NetmaskField,
                            $column: { mergeRender: { comment: {}, expire: {} } },
                            helperText: t`block_self_warning`,
                        },
                        { k: 'expire', label: t`Expire`, $type: 'dateTime', minDate: new Date(), sm: 6, $hideUnder: 'sm',
                            helperText: t`Leave empty for no expiration` },
                        {
                            k: 'disabled',
                            $type: 'boolean',
                            label: t`Enabled`,
                            helperText: t`geo_rule_disable_hint`,
                            toField: (x: any) => !x,
                            fromField: (x: any) => x ? undefined : true,
                            sm: 6,
                            $width: 80,
                        },
                        { k: 'comment', label: t`Comment`, $hideUnder: 'sm' },
                    ],
                },
            ],
            "Front-end": [
                { k: CFG.file_menu_on_link, comp: SelectField, label: t`Access file menu`, md: 3,
                    options: { [t`by clicking on file name`]: true, [t`by dedicated button`]: false  }
                },
                { k: CFG.menu_at_top, comp: SelectField, md: 3, label: t`Menu panel`, options: { [t`at top`]: true, [t`at bottom`]: false } },
                { k: CFG.title, md: 6, helperText: t`You can see this in the tab of your browser` },

                { k: CFG.auto_play_seconds, comp: NumberField, xs: 6, sm: 3, min: 1, max: 10000, required: true,
                    label: t`Auto-play seconds delay`, helperText: md(t('show_interface_default_help', { docsUrl: REPO_URL + 'discussions/270' })) },
                { k: CFG.tile_size, comp: NumberField, xs: 6, sm: 3, max: MAX_TILE_SIZE, required: true,
                    label: t`Default tiles size`, helperText: wikiLink('Tiles', t`To enable tiles-mode`) },
                { k: CFG.theme, comp: SelectField, xs: 6, sm: 3, options: THEME_OPTIONS },
                { k: CFG.sort_by, comp: SelectField, xs: 6, sm: 3, options: SORT_BY_OPTIONS },

                { k: CFG.invert_order, comp: BoolField, xs: 6, md: 3 },
                { k: CFG.folders_first, comp: BoolField, xs: 6, md: 3 },
                { k: CFG.sort_numerics, comp: BoolField, xs: 6, md: 3, label: t`Sort numeric names` },
                { k: CFG.title_with_path, comp: BoolField, xs: 6, md: 3 },
                { k: CFG.favicon, comp: FileField, placeholder: t`None`, fileMask: '*.ico|' + IMAGE_FILEMASK, xs: 12, sm: 6,
                    helperText: t`The icon associated to your website` },
                { k: CFG.show_uploader, label: t`Show uploader to`, comp: WhoField, xs: true },
                { k: CFG.page_size, comp: NumberField, xs: true, min: 1, required: true, helperText: t`Entries per page` },
            ],
            "Uploads": [
                { k: CFG.dont_overwrite_uploading, comp: BoolField, md: 4, label: t`Uploads don't overwrite`,
                    helperText: t`Files are automatically numbered (frontend only)` },
                { k : CFG.split_uploads, comp: NumberField, unit: 'MB', md: 2, step: .1, min: .1,
                    fromField: x => x * 1E6, toField: x => x ? x / 1E6 : null,
                    placeholder: t`disabled`, label: t`Split uploads in chunks`, helperText: t`Overcome proxy limits (frontend only)` },
                { k: CFG.delete_unfinished_uploads_after, comp: NumberField, md: 3, min : 0, unit: t`seconds`, required: true,
                    label: t`Delete unfinished uploads after` },
                { k: CFG.min_available_mb, comp: NumberField, md: 3, min : 0, unit: "MBytes", placeholder: t`None`,
                    label: t`Min. available disk space`, helperText: t`Reject uploads that don't comply` },
                { k: CFG.require_upload_approval_for_active_content, comp: BoolField, xs: 12, sm: 6, md: 4,
                    label: t`Require approval for uploaded HTML/XML/SVG`,
                    helperText: t`Prevents running scripts on your website` },
                { k: CFG.own_upload_delete_hours, comp: NumberField, xs: 12, sm: 6, md: 3, min: 0, unit: t`hours`, required: true,
                    label: t`Uploaders can delete their files for`, helperText: t`Set to 0 to disable` },
            ],
            "Others": [
                { k: CFG.show_hidden_files, comp: SelectField, sm: 3, label: t`Hidden files`, options: {
                    [t`Exclude`]: false,
                    [t`Include and show`]: true,
                    [t`Include without showing`]: DOWNLOAD_ONLY,
                } },
                { k: CFG.descript_ion_encoding, sm: 3, label: t`Encoding of file DESCRIPT.ION`, comp: SelectField, disabled: values[CFG.comments_storage] === 'attr',
                    options: ['utf8',720,775,819,850,852,862,869,874,808, ..._.range(1250,1257),10029,20866,21866] },
                { k: CFG.comments_storage, comp: SelectField, xs: 12, sm: 6, options: {
                        [t`in file DESCRIPT.ION`]: '',
                        [t`in file attributes`]: 'attr',
                        [t`in file attributes + load DESCRIPT.ION`]: 'attr+ion',
                    } },

                { k: CFG.keep_session_alive, comp: BoolField, sm: 3, helperText: t`frontend_page_open_session_hint` },
                { k: CFG.session_duration, comp: NumberField, sm: 3, md: 3, min: 5, unit: "seconds", required: true },
                { k: CFG.size_1024, label: t`KB size`, comp: SelectField, sm: 3, options: { 1000: false, 1024: true } },
                { k: CFG.directory_cache, comp: SelectField, sm: 3, label: t`Directory cache`,
                    renderOption: ({ label }: { label: string }) => h('span', { style: { whiteSpace: 'normal' } }, label),
                    options: [
                        { label: t`Never`, value: 0 },
                        { label: t`At start + watch for changes`, value: -1 },
                        { label: t`Every 1 hour`, value: 1 },
                        { label: t`Every 4 hours`, value: 4 },
                        { label: t`Every 24 hours`, value: 24 },
                    ], helperText: h('span', { style: { display: 'flex', flexWrap: 'wrap' } },
                        h('span', { style: { display: 'inline-flex', gap: '0.5em' } },
                            cacheApi.error ? h('span', { role: 'alert' }, String(cacheApi.error)) : cacheApi.data?.enabled && h(LinkBtn, {
                                async onClick() {
                                    setCacheDetailsOpen(true)
                                    await alertDialog(h(DirectoryCacheDetails), { title: t`Directory cache` })
                                    setCacheDetailsOpen(false)
                                    cacheApi.reload()
                                },
                            }, cacheApi.data.updatingCount ? t`Updating` : t`Ready`),
                            cacheApi.data?.enabled && values[CFG.directory_cache] && !cacheApi.data.updatingCount && h(LinkBtn, {
                                onClick: () => apiCall('refresh_directory_cache').then(() => toast(t`Refresh requested`), alertDialog),
                            }, t`Refresh now`),
                        ),
                        values[CFG.directory_cache] === -1 && Boolean(cacheApi.data?.networkPaths.length)
                        && wikiLink('Directory-cache', t`Periodic refresh is recommended`),
                    )
                },

                { k: CFG.open_browser_at_start, comp: BoolField, label: t`Open browser on startup`, xs: 12, sm: 6, md: 3,
                    helperText: t`Automatically opens the admin-panel` },
                { k: CFG.zip_calculate_size_for_seconds, comp: NumberField, xs: 12, sm: 6, md: 3, unit: "seconds", required: true,
                    label: t`Calculate ZIP size for`, helperText: t`download_progress_time_hint` },
                { k: CFG.mime, comp: ArrayField, label: t`Custom MIME types`, reorder: true, prepend: true, xs: 12, sm: 12, md: 6,
                    fields: [
                        { k: 'v', label: t`Mime type`, placeholder: t`auto`, $width: 2, helperText: t`Leave empty to get automatic value` },
                        { k: 'k', label: t`File mask`, helperText: h(WildcardsSupported), $width: 1, $column: {
                                renderCell: ({ value, id }: any) => h('code', {},
                                    value,
                                    value === '*' && id < _.size(values[CFG.mime]) - 1
                                    && iconTooltip(Warning, md(t`mime_order_hint`), {
                                        color: 'warning.main', ml: 1
                                    }))
                            } },
                    ],
                    toField: x => Object.entries(x || {}).map(([k,v]) => ({ k, v })),
                    fromField: x => Object.fromEntries(x.map((row: any) => [row.k, row.v || 'auto'])),
                    helperText: t`Most MIME types are detected automatically`,
                },

                { k: CFG.force_webdav_login, comp: WebdavAgentAuthField, sm: true, label: t`WebDAV force login`,
                    fallbackRE: 'Microsoft-WebDAV', // ms-webdav won't send credentials even with the initial_auth – it must be forced, so we offer it as preset regex if you don't like the *always* value
                    helperText: [t`force_login_compat_help`, wikiLink('webdav', t`Why?`) ],
                },
                values[CFG.force_webdav_login] !== true && { k: CFG.webdav_initial_auth, comp: WebdavAgentAuthField, sm: 6, label: t`WebDAV initial auth`,
                    helperText: t`force_login_once_help`,
                },

                { k: CFG.server_code, comp: ArrayField, xs: 12,
                    fields: [
                        { k: 'name', label: t`Name`, $width: 0.4, $render: ({ value }: any) => value.trim() || h('i', {}, t`no name`) },
                        { k: 'code', label: t`Code`, comp: TextEditorField, lang: 'js', $hideUnder: 'sm',
                            $render: ({ value }: any) => typeof value === 'string' ? h(Html, {}, highlight(value, languages.js, 'js')) : '?',
                            helperText: md(t('server_code_plugin_help', { docsUrl: REPO_URL + 'blob/main/dev-plugins.md' })),
                        }
                    ],
                    toField: v => !v || typeof v !== 'string' ? [] : parseServerCode(v),
                    fromField: stringifyServerCode,
                    applyButton: {
                        onClick: (res: any) => save({ [CFG.server_code]: stringifyServerCode(res) }),
                    },
                },
            ],
        })
    })

    function fieldsForTabs(sections: Dict<(FieldDescriptor | false | null | undefined)[]>) {
        const tabs = Object.entries(sections)
        const groupedFields: FormProps<Dict>['fields'] = []
        for (const [sectionIndex, [, fields]] of tabs.entries()) {
            for (const field of fields) {
                if (!field) {
                    groupedFields.push(field)
                    continue
                }
                fieldTabs[field.k] = sectionIndex
                const hidden = sectionIndex !== tab
                groupedFields.push({
                    ...field,
                    ...field.comp === ArrayField && { hidden },
                    parentProps: { ...field.parentProps, hidden },
                })
            }
        }
        return [
            {
                k: '',
                xs: 12,
                comp: h(Tabs, {
                    value: tab,
                    variant: 'scrollable',
                    scrollButtons: 'auto',
                    onChange(_ev, value) {
                        setTab(value)
                    },
                }, tabs.map(([title]) => h(Tab, { key: title, label: t(title), sx: { minWidth: 0 } }))),
                parentProps: {
                    ref: tabsSticky,
                    sx: {
                        position: 'sticky',
                        top: { xs: 56, sm: 64, lg: 0 },
                        zIndex: 2,
                        bgcolor: 'background.paper',
                    },
                },
            },
            ...groupedFields,
        ] satisfies FormProps<Dict>['fields']
    }

    function stringifyServerCode(rows: any) {
        return rows.map(({ name='', code='' }, i: number) => i || name ? `${SERVER_CODE_SPLIT}${name}\n${code}\n` : code).join('')
    }

    async function save(moreChanges: Dict = {}) {
        // changes is a Valtio snapshot, so build the payload without mutating it
        const toSave = { ...changes, ...moreChanges }
        if (_.isEmpty(toSave))
            return toast(t`Nothing to save`)
        const loc = window.location
        const keys = [CFG.port, CFG.https_port]
        if (keys.every(k => toSave[k] !== undefined))
            return alertDialog(t`change_both_ports_warning`, 'warning')
        const working = [status?.http?.listening, status?.https?.listening]
        const onHttps = location.protocol === 'https:'
        if (onHttps) {
            keys.reverse()
            working.reverse()
        }
        const newPort = toSave[keys[0]]
        const otherPort = values[keys[1]]
        const otherIsReliable = otherPort > 0 && working[1]
        const otherProtocol = onHttps ? 'http' : 'https'
        if (newPort < 0 && !otherIsReliable)
            return alertDialog(t('cannot_disable_only_fixed_port', { otherProtocol }), 'warning')
        if (newPort === 0 && !otherIsReliable)
            return alertDialog(t('cannot_randomize_only_fixed_port', { otherProtocol }), 'warning')
        const goingNewPort = newPort > 0 && newPort != loc.port // == loc.port can happen when listening on a temporary port, and the user just set the same port as new config
        if (goingNewPort && !await confirmDialog(t`You are changing the port and you may be disconnected`))
            return
        const certChange = CFG.cert in toSave || CFG.private_key in toSave
        if (onHttps && certChange && !await confirmDialog(t`You may disrupt https service, kicking you out`))
            return
        await apiCall('set_config', { values: toSave })
        if (CFG.directory_cache in toSave)
            cacheApi.reload()
        if (CFG.split_uploads in toSave)
            await alertDialog(t`split_uploads_reload_notice`, 'warning')
        const ip = ipForUrl(loc.hostname)
        const path = loc.pathname + loc.hash
        const redirect = newPort <= 0 ? `${onHttps ? 'http:' : 'https:'}//${ip}:${otherPort}${path}` // jump protocol also in case of random port, because people must know their port while using GUI
            : goingNewPort ? `${loc.protocol}//${ip}:${newPort || values[keys[0]]}${path}`
                : await with_(`https://${ip}:${loc.port}${path}`, httpsUrl => // could we be kicked out because of force_https?
                    !onHttps && (toSave[CFG.force_https] ?? data[CFG.force_https]) && fetch(httpsUrl).then(() => httpsUrl, () => 0)) // only happens if https is working
        if (redirect) {
            await alertDialog(t`redirect_warning`, 'warning')
            return window.location.href = redirect
        }
        const portChange = CFG.port in toSave || CFG.https_port in toSave
        setTimeout(reloadStatus, portChange || certChange ? 1000 : 0) // give some time to apply news
        Object.assign(loaded!, toSave) // since changes are recalculated subscribing state.config, but it depends on 'loaded' to (which cannot be subscribed), be sure to update loaded first
        recalculateChanges()
        execDoneMessage(false, saveBtnRef.current)
    }
}

function recalculateChanges() {
    const o: Dict = {}
    if (state.config)
        for (const [k, v] of Object.entries(state.config))
            if (JSON.stringify(v) !== JSON.stringify(loaded?.[k]))
                o[k] = v
    pageState.changes = o
}

function PortField({ label, value, onChange, setApi, status, suggestedPort=1, error, helperText }: FieldProps<number | null>) {
    const lastCustom = useRef(suggestedPort)
    if (value! > 0)
        lastCustom.current = value!
    const selectValue = Number(value! > 0 ? lastCustom.current : value) || 0
    let errMsg = status?.error
    if (errMsg)
        if (isCertError(errMsg) || isKeyError(errMsg))
            errMsg = undefined // never mind, we'll show this error elsewhere
        else
            error = true
    return h(Box, {},
        h(Box, { sx: { display: 'flex' } },
            h(SelectField as Field<number>, {
                sx: { flexGrow: 1 },
                label,
                error,
                value: selectValue,
                options: [
                    { label: t`off`, value: -1 },
                    { label: t`random`, value: 0 },
                    { label: t`choose`, value: lastCustom.current },
                ],
                onChange,
            }),
            value! > 0 && h(NumberField, {
                label: t`Number`,
                fullWidth: false,
                value,
                onChange,
                setApi,
                error,
                min: 1,
                max: 65535,
                helperText,
                sx: { minWidth: '5.5em' }
            }),
        ),
        status && h(FormHelperText, { error },
            status === true ? '...'
                : errMsg ?? (status?.listening && t("Correctly working on port {port}", { port: status.port })) )
    )
}

function AllowedReferer({ label, value, onChange, error }: FieldProps<string>) {
    const yesNo = !value || value==='-'
    const example = 'example.com'
    return h(Box, { sx: { display: 'flex' } },
        h(SelectField as Field<string>, {
            label,
            value: yesNo ? value : example,
            options: { [t`allow all`]: '', [t`forbid all`]: '-', [t`allow some`]: example, },
            onChange,
            error,
            sx: yesNo ? undefined : { maxWidth: '11em' },
        }),
        !yesNo && h(StringField, {
            label: t`Domain to allow`,
            value,
            placeholder: 'example.com',
            onChange,
            error,
            helperText: h(WildcardsSupported)
        })
    )
}

function WebdavAgentAuthField({ label, value, onChange, error, helperText, fallbackRE='.*' }: FieldProps<boolean | string>) {
    const [lastRegex, setLastRegex] = useState('')
    const isRE = typeof value === 'string'
    useEffect(() => setLastRegex(isRE ? value : fallbackRE), [value])
    const helperId = useId()
    return h(Box, {},
        h(Box, { sx: { display: 'flex' } },
            h(SelectField as Field<boolean | string>, {
                label, value, onChange, error,
                'aria-describedby': helperId,
                options: { [t`Off`]: false, [t`Always`]: true, [t`RegEx`]: lastRegex },
                sx: isRE ? { maxWidth: '9em' } : undefined,
            }),
            isRE && h(StringField, { label: t`User-Agent regex`, value, onChange, error }),
        ),
        h(FormHelperText, { id: helperId }, helperText),
    )
}
