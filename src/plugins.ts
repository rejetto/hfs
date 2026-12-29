// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { ctxAdminAccess } from './adminApis'
import { registerAcmeDnsProvider } from './acmeDns'
import glob from 'fast-glob'
import { watchLoad } from './watchLoad'
import { watchDrive } from './watchDrive'
import _ from 'lodash'
import {
    API_VERSION, APP_PATH, COMPATIBLE_API_VERSION, MIME_AUTO, PLUGINS_PUB_URI, EMBEDDED_LANGUAGE, 
    HTTP_BAD_REQUEST, HTTP_NOT_FOUND,PLUGIN_MAIN_FILE,
} from './const'
import { ApiError } from './apiMiddleware'
import * as Const from './const'
import Koa from 'koa'
import {
    escapeGlobPath, callable, Callback, callAsPromise, CFG, debounceAsync, Dict, onlyTruthy, prefix,
    pendingPromise, Promisable, same, tryJson, try_, wait, waitFor, watchDir, objFromKeys, patchKey
} from './misc'
import * as misc from './misc'
import { currentVersion, defineConfig, getConfig, subMultipleConfigs, Version } from './config'
import { DirEntry } from './api.get_file_list'
import { normalizeFilename, VfsNode } from './vfs'
import { serveFile } from './serveFile'
import events from './events'
import { mkdir, readdir, readFile, rm } from 'fs/promises'
import { existsSync, mkdirSync, statSync, watch } from 'fs'
import { getConnections } from './connections'
import { extname, join, resolve, sep } from 'path'
import { watchLoadCustomHtml } from './customHtml'
import { KvStorage, KvStorageOptions } from '@rejetto/kvstorage'
import { registerPluginSearch, PluginSearch } from './pluginSearch'
import { onDirectoryCache, DirectoryCacheListener } from './directoryCache'
import { onProcessExit } from './first'
import { notifyClient } from './frontEndApis'
import { app } from './index'
import { addBlock } from './block'
import { getLangData } from './lang'
import { i18nFromTranslations } from './i18n'
import { addAccount, ctxBelongsTo, delAccount, getAccount, getUsernames, renameAccount, updateAccount } from './perm'
import { getCurrentUsername } from './auth'
import { CustomizedIcons, watchIconsFolder } from './icons'
import { getServerStatus } from './listen'
import { parseServerCode } from './serverCode'
import { pluginRequire, srcDir } from './serverModules'

export const PATH = 'plugins'
export const DISABLING_SUFFIX = '-disabled'
export const DELETE_ME_SUFFIX = '-delete_me' + DISABLING_SUFFIX
export const STORAGE_FOLDER = 'storage'
export const pluginsScanned = pendingPromise()

setTimeout(async () => { // delete leftovers, if any
    for (const x of await readdir(PATH))
        if (x.endsWith(DELETE_ME_SUFFIX))
            await rm(join(PATH, x), { recursive: true, force: true }).catch(() => {})
}, 1000)

const plugins = new Map<string, Plugin>() // now that we care about the order, a simple object wouldn't do, because numbers are always at the beginning
type PublicRouteHandler = (ctx: Koa.Context) => Promisable<unknown>
const publicRoutes = new Map<string, { handler: PublicRouteHandler }>()

export const pluginPublicRoutesMiddleware: Koa.Middleware = async (ctx, next) => {
    // native Windows UPnP clients encode "~" in advertised metadata URLs
    const route = publicRoutes.get(try_(() => decodeURI(ctx.path)) || '')
    if (!route)
        return next()
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
        ctx.set('Allow', 'GET, HEAD')
        ctx.status = 405
        return
    }
    await route.handler(ctx)
}

export function isPluginRunning(id: string) {
    return Boolean(plugins.get(id)?.started)
}

export function isPluginEnabled(id: string, considerSuspension=false) {
    return (!considerSuspension || !suspendPlugins.get()) && enablePlugins.get().includes(id)
}

export function enablePlugin(id: string, state=true) {
    if (state && !getPluginInfo(id))
        throw new ApiError(HTTP_BAD_REQUEST, 'miss')
    enablePlugins.set(arr => {
        if (arr.includes(id) === state)
            return arr
        console.log("Switching plugin", id, state ? "on" : "off")
        return arr.includes(id) === state ? arr
            : state ? [...arr, id]
                : arr.filter((x: string) => x !== id)
    })
}

export async function stopPlugin(id: string) {
    enablePlugin(id, false)
    await waitPluginRunning(id, false)
}

export async function startPlugin(id: string) {
    if (getPluginInfo(id)?.isTheme)
        await Promise.all(mapPlugins((pl, id) => pl.isTheme && stopPlugin(id)))
    enablePlugin(id)
    await waitPluginRunning(id)
}

export async function waitPluginRunning(id: string, state=true) {
    // unload clears started before closing resources; the map entry is removed only after cleanup finishes
    while (state ? !isPluginRunning(id) : plugins.has(id)) {
        await wait(50)
        const error = state && getError(id)
        if (error)
            throw Error(error)
    }
}

// nullish values are equivalent to defaultValues
export function setPluginConfig(id: string, changes: Dict | null) {
    pluginsConfig.set(allConfigs => {
        const fields = getPluginConfigFields(id)
        const oldConfig = allConfigs[id]
        const newConfig = changes && _.pickBy({ ...oldConfig, ...changes },
            (v, k) => v != null && !same(v, fields?.[k]?.defaultValue))
        return { ...allConfigs, [id]: _.isEmpty(newConfig) ? undefined : newConfig }
    })
}

export function getPluginInfo(id: string) {
    const running = plugins.get(id)
    return running && { ...running.getData(), ...running } || inactivePlugins[id]
}

export function findPluginByRepo<T>(repo: string) {
    for (const pl of plugins.values())
        if (match(pl.getData()))
            return pl
    return _.find(inactivePlugins, match)

    function match(rec: any) {
        return repo === (rec?.repo?.main ?? rec?.repo)
    }
}

export function getPluginConfigFields(id: string) {
    return plugins.get(id)?.getData().config
}

async function initPlugin(pl: any, morePassedToInit?: { id: string } & Dict, onInitError?: () => Promisable<unknown>) {
    const cleanups: (() => unknown)[] = []
    const timeouts: NodeJS.Timeout[] = []
    let unloading = false
    let unload = pl.unload
    const controlledEvents = Object.create(events, objFromKeys(['on', 'once', 'multi'], k => ({
        value() {
            if (k === 'multi')
                arguments[0] = _.mapValues(arguments[0], trap)
            else
                arguments[1] = trap(arguments[1])
            const ret = (events[k] as any)(...arguments)
            cleanups.push(ret)
            return ret

            function trap(cb: unknown) {
                return (...args: any[]) => {
                    try {
                        if (!_.isFunction(cb)) return
                        const ret = cb(...args)
                        return ret instanceof Promise ? ret.catch(printError) : ret
                    }
                    catch(e) {
                        printError(e)
                    }

                    function printError(e: any) {
                        const {event} = args.at(-1)
                        console.error(`plugin ${morePassedToInit?.id || '?'} on event ${event}:`, e)
                    }
                }
            }

        }
    })))
    const res = await callAsPromise(() => pl.init?.({
        Const, require: pluginRequire,
        // intercept all subscriptions, so to be able to undo them on unload
        events: controlledEvents,
        log: console.log,
        setError(msg: string) { setError(morePassedToInit?.id || 'server_code', msg) },
        getHfsConfig: getConfig,
        setInterval() { // @ts-ignore
            const ret = setInterval(...arguments)
            timeouts.push(ret) // intervals can be canceled by clearTimeout (source: MDN)
            return ret
        },
        setTimeout(cb: (...args: any[]) => any, delay=0, ...args: any[]) { // @ts-ignore
            let ret: NodeJS.Timeout
            if (_.isFunction(cb)) {
                const original = cb
                cb = function(this: NodeJS.Timeout) { // remove fired one-shot timers so plugin unload only tracks pending work
                    _.pull(timeouts, ret)
                    return original.apply(this, args)
                }
            }
            ret = setTimeout(cb, delay, ...args) as any // 'any' to allow build of frontend and admin
            timeouts.push(ret)
            return ret
        },
        async onServer(cb: Callback<object, unknown>) {
            const res = await getServerStatus()
            if (unloading) return
            // subscribe before awaiting callbacks so new servers are not missed during async setup
            controlledEvents.on('listening', ({ server }: any) => handleServer(server))
            await Promise.all([res.http.srv, res.https.srv].map(server => server && handleServer(server)))

            async function handleServer(server: object) {
                if (unloading) return
                const result = await cb(server)
                if (typeof result === 'function') {
                    // an async callback may finish after the plugin has already unloaded
                    if (unloading)
                        await callAsPromise(() => result()).catch(console.error)
                    else
                        cleanups.push(() => result())
                }
                return result
            }
        },
        registerAcmeDnsProvider(...args: Parameters<typeof registerAcmeDnsProvider>) {
            if (unloading) throw Error("Plugin is unloading")
            const unregister = registerAcmeDnsProvider(...args)
            cleanups.push(unregister)
            return unregister
        },
        registerSearch(provider: PluginSearch) {
            if (unloading) throw Error("Plugin is unloading")
            const off = registerPluginSearch(morePassedToInit?.id || 'server_code', provider)
            cleanups.push(off)
            return off
        },
        registerPublicRoute(name: string, handler: PublicRouteHandler) {
            if (unloading) throw Error("Plugin is unloading")
            if (typeof name !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name) || typeof handler !== 'function')
                throw Error("Expected a resource filename and a handler")
            const path = PLUGINS_PUB_URI + (morePassedToInit?.id || 'server_code') + '/' + name
            if (publicRoutes.has(path)) throw Error("Public route already registered: " + path)
            const route = { handler }
            publicRoutes.set(path, route)
            // repeated unregister calls must not remove a later registration for the same path
            const off = () => {
                if (publicRoutes.get(path) === route)
                    publicRoutes.delete(path)
            }
            cleanups.push(off)
            return off
        },
        onDirectoryCache(listener: DirectoryCacheListener) {
            if (unloading) throw Error("Plugin is unloading")
            const off = onDirectoryCache(directory => {
                try { listener(directory) }
                catch (error) { console.error("Plugin directory cache listener:", error) }
            })
            cleanups.push(off)
            return off
        },
        misc, _,
        customApiCall, notifyClient, addBlock, ctxBelongsTo, ctxAdminAccess, getConnections, normalizeFilename,
        getCurrentUsername, getAccount, getUsernames, addAccount, delAccount, updateAccount, renameAccount,
        ...morePassedToInit
    })).catch(async e => {
        // failed initialization must not leave any partially allocated plugin resources active
        await cleanup().catch(console.error)
        await onInitError?.()
        throw e
    })
    Object.assign(pl, typeof res === 'function' ? { unload: res } : res)
    unload = pl.unload
    patchKey(pl, 'unload', () => cleanup)
    events.emit('pluginInitialized', pl)
    return pl

    async function cleanup() {
        unloading = true
        for (const x of timeouts) clearTimeout(x)
        // run every cleanup even if one fails, and finish before the plugin's unload hook
        await Promise.all(cleanups.map(cb => callAsPromise(cb).catch(console.error)))
        if (typeof unload === 'function')
            return unload()
    }
}

export const pluginsMiddleware: Koa.Middleware = async (ctx, next) => {
    const after: Dict<CallMeAfter> = {}
    // run middleware plugins
    let lastStatus = ctx.status
    let lastBody = ctx.body
    const res = await events.emitAsync('request', { ctx })
    if (ctx.isAborted() || res?.isDefaultPrevented())
        return
    if (res?.length)
        after['/event'] = () => res.forEach(callable)
    await Promise.all(mapPlugins(async (pl, id) => {
        try {
            const res = await pl.middleware?.(ctx)
            printChange(id)
            if (ctx.isAborted())
                ctx.stop()
            // don't just check ctx.isStopped, as the async plugin that called ctx.stop will reach here after sync ones
            if (ctx.isStopped && !ctx.pluginBlockedRequest)
                console.debug("Plugin blocked request", ctx.pluginBlockedRequest = id)
            if (typeof res === 'function')
                after[id] = res
        }
        catch(e){
            printError(id, e)
        }
    }))
    // expose public plugins' files
    if (!ctx.isStopped) {
        const { path } = ctx
        if (path.startsWith(PLUGINS_PUB_URI)) {
            const a = path.substring(PLUGINS_PUB_URI.length).split('/')
            const name = a.shift()!
            if (plugins.has(name)) { // do it only if the plugin is loaded
                // this server-owned route is GUI content; client headers must not grant the exemption
                ctx.state.considerAsGui = true
                await serveFile(ctx, plugins.get(name)!.folder + '/public/' + a.join('/'), MIME_AUTO)
            }
            return
        }
        if (ctx.body === undefined && ctx.status === HTTP_NOT_FOUND) // no response was provided by plugins, so we'll do
            await next()
    }
    lastStatus = ctx.status
    lastBody = ctx.body
    for (const [id, f] of Object.entries(after))
        try {
            await f()
            printChange(id)
        }
        catch (e) { printError(id, e) }


    function printChange(id: string) {
        if (id.startsWith(SERVER_CODE_ID) || (lastStatus === ctx.status && lastBody === ctx.body)) return
        console.debug("Plugin changed response:", id)
        lastStatus = ctx.status
        lastBody = ctx.body
    }

    function printError(id: string, e: any) {
        console.log(`Error middleware plugin ${id}: ${e?.message || e}`)
        console.debug(e)
    }
}

declare module "koa" {
    interface BaseContext {
        stop(): void
    }
}
events.once('app', () => Object.assign(app.context, {
    isStopped: false,
    stop() { return this.isStopped = true }
}))

// return false to ask to exclude this entry from results
interface OnDirEntryParams { entry:DirEntry, ctx:Koa.Context, node:VfsNode }
type OnDirEntry = (params:OnDirEntryParams) => Promisable<unknown | false>

export class Plugin implements CommonPluginInterface {
    started: Date | null = new Date()
    icons: CustomizedIcons
    log: { ts: Date, msg: string }[]

    constructor(readonly id:string, readonly folder:string, private readonly data:any, private onUnload:(reloading:boolean)=>unknown){
        if (!data) throw 'invalid data'

        this.log = []
        this.data = data = { ...data } // clone to make object modifiable. Objects coming from import are not.
        // some validation
        for (const k of ['frontend_css', 'frontend_js', 'admin_css', 'admin_js']) {
            const v = data[k]
            if (typeof v === 'string')
                data[k] = [v]
            else if (v && !Array.isArray(v)) {
                delete data[k]
                console.warn('Invalid', k)
            }
        }
        plugins.set(id, this)

        const keys = Array.from(plugins.keys())
        const idx = keys.indexOf(id)
        // initialize moveDown with existing plugins that want to be after this
        const moveDown = onlyTruthy(mapPlugins(((pl, plId, plIdx) => matches(pl.afterPlugin, this, id) && plIdx < idx && plId)))
        const {beforePlugin, afterPlugin} = data // then consider what this plugin wants
        const afterId = resolveId(afterPlugin)
        const beforeId = resolveId(beforePlugin)
        if (afterId && keys.indexOf(afterId) > idx)
            moveDown.push(id) // move down this plugin
        if (beforeId && keys.indexOf(beforeId) < idx)
            moveDown.push(beforeId) // move down the other plugin
        for (const k of moveDown) {
            const temp = plugins.get(k)
            if (!temp) continue
            plugins.delete(k)
            plugins.set(k, temp)
        }

        function resolveId(selector: string | undefined) {
            // preserve id semantics when another plugin declares the same value as its repo
            if (!selector || plugins.has(selector)) return selector
            return keys.find(id => matches(selector, plugins.get(id)!, id))
        }
        function matches(selector: string | undefined, plugin: Plugin, id: string) {
            const { repo } = plugin
            return Boolean(selector) && (selector === id || selector === (_.isString(repo) ? repo : repo?.main))
        }
    }
    get version(): undefined | number { return this.data?.version }
    get description(): undefined | string { return this.data?.description }
    get apiRequired(): undefined | number | [number,number] { return this.data?.apiRequired }
    get versionRequired(): undefined | string | [string,string] { return this.data?.versionRequired }
    get isTheme(): undefined | boolean { return this.data?.isTheme }
    get repo(): undefined | Repo { return this.data?.repo }
    get depend(): undefined | Depend { return this.data?.depend }
    get afterPlugin(): undefined | string { return this.data?.afterPlugin }
    get beforePlugin(): undefined | string { return this.data?.beforePlugin }
    get disableDefaultStyle(): undefined | boolean { return this.data?.disableDefaultStyle }

    get middleware(): undefined | PluginMiddleware {
        return this.data?.middleware
    }
    get frontend_css(): undefined | string[] {
        return this.data?.frontend_css
    }
    get frontend_js(): undefined | string[] {
        return this.data?.frontend_js
    }
    get admin_css(): undefined | string[] {
        return this.data?.admin_css
    }
    get admin_js(): undefined | string[] {
        return this.data?.admin_js
    }
    get onDirEntry(): undefined | OnDirEntry {
        return this.data?.onDirEntry
    }

    getData(): any {
        return this.data
    }

    async unload(reloading=false) {
        if (!this.started) return
        this.started = null
        const { id } = this
        try { await this.data?.unload?.() }
        catch(e) {
            console.log('Error unloading plugin', id, String(e))
        }
        await this.onUnload(reloading)
        if (!reloading && !id.startsWith(SERVER_CODE_ID)) // we already printed 'reloading'
            console.log('Unloaded plugin', id)
        if (this.data)
            this.data.unload = undefined
    }
}

export const SERVER_CODE_ID = '/' // a name that will surely be not found among plugin folders
let unloadServerCode = _.noop
defineConfig(CFG.server_code, '').sub(async text => {
    await unloadServerCode()
    const asPlugins = await Promise.all(parseServerCode(text).map(async ({ name, code }, i) => {
        const res: any = {}
        try {
            new Function('exports,require', code)(res, pluginRequire) // parse
            await initPlugin(res)
            res.getCustomHtml = () => callable(res.customHtml) || {}
            // server-code sections can share or omit names, so include the index to keep internal plugin ids unique
            return new Plugin(SERVER_CODE_ID + i + ':' + name, '', res, _.noop)
        }
        catch (e: any) {
            return console.error(name + ':', e.message || String(e))
        }
    }))
    // server_code is a side-effect config, so keep its cleanup outside compiled()
    unloadServerCode = () => Promise.all(asPlugins.map(p => {
        try { return p?.unload() } // catch sync errors
        catch(e) { console.error(e) }
    })).catch(console.error)
})

export function mapPlugins<T>(cb:(plugin:Readonly<Plugin>, pluginName:string, idx:number)=> T, includeServerCode=true) {
    let i = 0
    return Array.from(plugins).map(([plName,pl]) => {
        if (!includeServerCode && plName.startsWith(SERVER_CODE_ID)) return
        try { return cb(pl,plName,i++) }
        catch(e) {
            console.log('Plugin error', plName, String(e))
        }
    }).filter(x => x !== undefined) as Exclude<T,undefined>[]
}

export function firstPlugin<T>(cb:(plugin:Readonly<Plugin>, pluginName:string)=> T, includeServerCode=true) {
    for (const [plName, pl] of plugins.entries()) {
        if (!includeServerCode && plName.startsWith(SERVER_CODE_ID)) continue
        try {
            const ret = cb(pl,plName)
            if (ret !== undefined)
                return ret
        }
        catch(e) {
            console.log('Plugin error', plName, String(e))
        }
    }
}

type PluginMiddleware = (ctx:Koa.Context) => Promisable<void | Stop | CallMeAfter>
type Stop = true
type CallMeAfter = ()=>any

export type Repo = string | { web?: string, main: string, zip?: string, zipRoot?: string } // string is github, object is custom
type Depend = { repo: string, version?: number }[]
export type CommonPluginInterface = {
    id: string
    description?: string
    version?: number
    apiRequired?: number | [number,number]
    versionRequired?: string | [string,string]
    repo?: Repo
    depend?: Depend
    isTheme?: boolean | 'light' | 'dark'
    disableDefaultStyle?: boolean
    preview?: string | string[]
    changelog?: { version: number, message: string }[]
}
export type InactivePlugin = CommonPluginInterface & {
    branch?: string
    badApi?: string
    error?: string
}

const inactivePlugins: Record<string, InactivePlugin> = Object.create(null)

export function getInactivePlugins() {
    return Object.values(inactivePlugins)
}

const rescanAsap = debounceAsync(rescan, { wait: 1000 })
if (!existsSync(PATH))
    try { mkdirSync(PATH) }
    catch {}
export const pluginsWatcher = watchDir(PATH, rescanAsap)

export const enablePlugins = defineConfig(CFG.enable_plugins, ['antibrute'])
enablePlugins.sub(rescanAsap)

export const suspendPlugins = defineConfig(CFG.suspend_plugins, false)

export const pluginsConfig = defineConfig(CFG.plugins_config, {} as Record<string,any>)

const pluginWatchers = new Map<string, ReturnType<typeof watchPlugin>>()

export async function rescan() {
    console.debug('Scanning plugins')
    const patterns = [PATH + '/*']
    if (APP_PATH !== process.cwd())
        patterns.unshift(escapeGlobPath(APP_PATH) + '/' + patterns[0]) // first search bundled plugins, because otherwise they won't be loaded because of the folders with same name in .hfs/plugins (used for storage)
    const existing = new Set<string>()
    for (const { path, dirent } of await glob(patterns, { onlyFiles: false, suppressErrors: true, objectMode: true })) {
        if (!dirent.isDirectory() || path.endsWith(DISABLING_SUFFIX)) continue
        const id = path.split('/').slice(-1)[0]!
        if (existing.has(id)) continue
        existing.add(id)
        const watcher = pluginWatchers.get(id) ?? watchPlugin(id, resolve(path))
        pluginWatchers.set(id, watcher)
        watcher.refresh()
    }
    for (const [id, watcher] of pluginWatchers.entries())
        if (!existing.has(id)) {
            enablePlugin(id, false)
            watcher.close()
            pluginWatchers.delete(id)
        }
    pluginsScanned.resolve()
}

function watchPlugin(id: string, folder: string) {
    console.debug('Plugin watch', id)
    const module = join(folder, PLUGIN_MAIN_FILE)
    let lifecycle = Promise.resolve()
    let directoryIdentity: string | undefined
    let unwatch: (() => void) | undefined
    let unwatchIcons: (() => void) | undefined
    // entrypoint and helper saves share a debounce so an editor's burst causes one reload
    const reload = debounceAsync(
        () => runSerially(() => unwatch && isPluginEnabled(id, true) ? start() : undefined)
            .catch(error => console.warn('Cannot reload plugin', id, String(error))),
        { wait: 1000, maxWait: 1500, cancelable: true })
    const unsub = subMultipleConfigs(() => runSerially(() => {
        if (!getPluginInfo(id)) return // not loaded yet
        const should = isPluginEnabled(id, true)
        if (should === isPluginRunning(id)) return
        return should ? start() : stop()
    }), [enablePlugins, suspendPlugins])
    const stopDriveWatch = watchDrive(folder, mounted => {
        // the same directory identity can return with edited helpers and unchanged plugin.js
        reload.cancel!()
        unwatch?.()
        unwatch = undefined
        if (mounted)
            refresh()
    })
    return { refresh, close }

    function refresh() {
        const stats = try_(() => statSync(folder, { bigint: true }))
        const identity = stats && `${stats.dev}:${stats.ino}`
        if (unwatch && (!identity || identity === directoryIdentity)) return
        directoryIdentity = identity
        // an update can replace the directory at the same path, leaving watchers on the old files
        unwatch?.()
        const sources = try_(() => watch(folder, { recursive: true }, (_, name) => {
            if (!name || name === PLUGIN_MAIN_FILE) return
            if (['public', STORAGE_FOLDER].includes(name.split(/[/\\]/)[0]!)) return
            if (['.js', '.cjs', '.mjs', '.json', '.node'].includes(extname(name)))
                void reload()
        }), error => { console.warn('Cannot watch plugin helpers', id, String(error)) })
        const entry = watchLoad(module, onSource, {
            failedOnFirstAttempt(error) {
                // the folder may have returned without its old entrypoint
                if ((error as NodeJS.ErrnoException).code === 'ENOENT' && getPluginInfo(id))
                    void onSource('')
            },
        })
        unwatch = () => {
            stopWatchingIcons() // when icons/ is absent its watcher shares the plugin directory handle on Bun for Windows
            entry.unwatch()
            sources?.close()
        }
    }

    function stopWatchingIcons() {
        unwatchIcons?.()
        unwatchIcons = undefined
    }

    function close() {
        console.debug('Plugin unwatch', id)
        stopDriveWatch?.()
        reload.cancel!()
        unsub()
        unwatch?.()
        unwatch = undefined // a reload already queued on the lifecycle must also skip a removed plugin
        return runSerially(() => onUninstalled("plugin folder absent from scan"))
    }

    function onSource(source: string) {
        // keep reading saves while the previous version is still starting
        if (source && isPluginEnabled(id, true))
            return void reload()
        return runSerially(() => {
            const notRunning = inactivePlugins[id]
            if (!source)
                return onUninstalled(`${PLUGIN_MAIN_FILE} missing or empty`)
            const p = parsePluginSource(id, source) // plugin not running = json parsing
            if (same(notRunning, p)) return
            inactivePlugins[id] = p
            events.emit(notRunning ? 'pluginUpdated' : 'pluginInstalled', p)
        })
    }

    async function onUninstalled(reason: string) {
        await stop()
        const info = getPluginInfo(id)
        if (!info) return // already missing
        console.log("Removing plugin from registry", id, module, reason)
        delete inactivePlugins[id]
        events.emit('pluginUninstalled', id, info.repo)
    }

    async function markItInactive() {
        plugins.delete(id)
        inactivePlugins[id] = await parsePlugin()
    }

    async function parsePlugin() {
        return parsePluginSource(id, await readFile(module, 'utf8'))
    }

    async function stop() {
        const p = plugins.get(id)
        if (!p) return
        await p.unload()
        await markItInactive().catch(error => {
            console.warn("Cannot register stopped plugin", id, module, error)
            events.emit('pluginUninstalled', id, p.repo)
        })
        events.emit('pluginStopped', p)
    }

    async function start() {
        reload.cancel!() // this start loads the current sources, including edits that still have a reload scheduled
        try {
            // if dependencies are not ready right now, we give some time. Not super-solid but good enough for now.
            const info = await parsePlugin()
            if (!await waitFor(() => _.isEmpty(getMissingDependencies(info)), { timeout: 5_000 }))
                throw Error("plugin missing dependencies: " + _.map(getMissingDependencies(info), x => x.repo).join(', '))
            if (getPluginInfo(id))
                setError(id, '')
            const alreadyRunning = plugins.get(id)
            console.log(alreadyRunning ? "Reloading plugin" : "Loading plugin", id)
            const moduleId = require.resolve(module)
            deleteModule(moduleId)
            const pluginData = require(module)
            calculateBadApi(pluginData)
            if (pluginData.badApi)
                throw Error(pluginData.badApi)

            await alreadyRunning?.unload(true)
            console.debug("Starting plugin", id)
            const storageDir = resolve(PATH, id, STORAGE_FOLDER) + sep
            await mkdir(storageDir, { recursive: true })
            const openDbs: KvStorage[] = []
            const subbedConfigs: Callback[] = []
            const pluginReady = pendingPromise()
            const MAX_LOG = 100
            await initPlugin(pluginData, { // following properties are not available in server_code
                id,
                srcDir,
                storageDir,
                async openDb(filename: string, options?: KvStorageOptions){
                    if (!filename) throw Error("missing filename")
                    const db = new KvStorage(options)
                    await db.open(join(storageDir, filename))
                    openDbs.push(db)
                    return db
                },
                log(...args: any[]) {
                    console.log(`Plugin "${id}":`, ...args)
                    pluginReady.then(() => { // log() maybe invoked during init(), while plugin is undefined
                        if (!plugin) return
                        const msg = { ts: new Date, msg: args.map(x => x && typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ') }
                        plugin.log.push(msg)
                        if (plugin.log.length > MAX_LOG)
                            plugin.log.splice(0, 10) // truncate
                        events.emit('pluginLog:' + id, msg)
                        events.emit('pluginLog', id, msg)
                    })
                },
                getConfig(cfgKey?: string) {
                    const cur = pluginsConfig.get()?.[id]
                    return cfgKey ? cur?.[cfgKey] ?? pluginData.config?.[cfgKey]?.defaultValue
                        : _.defaults(cur, _.mapValues(pluginData.config, x => x.defaultValue))
                },
                setConfig: (cfgKey: string, value: any) =>
                    setPluginConfig(id, { [cfgKey]: value }),
                subscribeConfig(cfgKey: string | string[], cb: Callback<any>) {
                    const get = () => Array.isArray(cfgKey) ? objFromKeys(cfgKey, k => this.getConfig(k))
                        : this.getConfig(cfgKey)
                    let last = get()
                    cb(last)
                    const ret = pluginsConfig.sub(() => {
                        const now = get()
                        if (same(now, last)) return
                        try { cb(last = now) }
                        catch(e){ this.log(String(e)) }
                    })
                    subbedConfigs.push(ret)
                    return ret
                },
                async i18n(ctx: any) {
                    return i18nFromTranslations(await getLangData(ctx), EMBEDDED_LANGUAGE)
                },
            }, unloadResources)
            const { sections, unwatch } = watchLoadCustomHtml(folder)
            pluginData.getCustomHtml = () =>
                Object.assign(Object.fromEntries(sections), callable(pluginData.customHtml) || {})

            unwatchIcons = watchIconsFolder(folder, v => plugin.icons = v)
            const plugin = new Plugin(id, folder, pluginData, async reloading => {
                stopWatchingIcons()
                unwatch()
                await unloadResources()
                if (!reloading)
                    deleteModule(moduleId)
            })
            pluginReady.resolve()
            if (alreadyRunning)
                events.emit('pluginUpdated', Object.assign(_.pick(plugin, 'started'), getPluginInfo(id)))
            else {
                const wasInstalled = inactivePlugins[id]
                if (wasInstalled)
                    delete inactivePlugins[id]
                events.emit(wasInstalled ? 'pluginStarted' : 'pluginInstalled', plugin)
            }
            events.emit('pluginStarted:'+id)

            async function unloadResources() {
                for (const x of subbedConfigs) x()
                await Promise.allSettled(openDbs.map(x => x.close()))
                openDbs.length = 0
            }
        } catch (e: any) {
            await plugins.get(id)?.unload()
            await markItInactive()
            const parsed = e.stack?.split('\n\n') // this form is used by syntax-errors inside the plugin, which is useful to show
            const where = parsed?.length > 1 ? `\n${parsed[0]}` : ''
            e = prefix('', e.message, where) || String(e)
            setError(id, e)
        }
    }

    function runSerially(action: () => void | Promise<void>) {
        return lifecycle = lifecycle.then(action, action) // serialize config changes and reloads so old cleanup cannot remove a newer instance
    }
}

function customApiCall(method: string, ...params: any[]) {
    return mapPlugins(pl => pl.getData().customApi?.[method]?.(...params))
}

function getError(id: string) {
    return getPluginInfo(id)?.error as undefined | string
}

// returns true if there's an error, and it has changed
function setError(id: string, error: string) {
    const info = getPluginInfo(id)
    if (!info) return
    if (info.error === error) return
    info.error = error
    events.emit('pluginUpdated', info)
    if (!error) return
    console.warn(`Plugin error: ${id}:`, error)
    return true
}

function deleteModule(id: string) {
    const { cache } = require
    // build reversed map of dependencies
    const requiredBy: Record<string,string[]> = { '.':['.'] } // don't touch main entry
    for (const k in cache)
        if (k !== id)
            for (const child of cache[k]?.children || [])
                (requiredBy[child.id] ||= []).push(k)
    const deleted: string[] = []
    ;(function deleteCache(id: string) {
        const mod = cache[id]
        if (!mod) return
        delete cache[id]
        deleted.push(id)
        for (const child of mod.children)
            if (! _.difference(requiredBy[child.id], deleted).length)
                deleteCache(child.id)
    })(id)
}

onProcessExit(() =>
    Promise.allSettled(mapPlugins(pl => pl.unload())))

export function parsePluginSource(id: string, source: string) {
    const pl: InactivePlugin = { id }
    pl.description = tryJson(/exports.description\s*=\s*(".*")/.exec(source)?.[1])
    pl.repo = tryJson(/exports.repo\s*=\s*([^\s;]+)/.exec(source)?.[1])
    const version = /exports.version\s*=\s*(\d*\.?\d+)/.exec(source)?.[1]
    pl.version = version === undefined ? undefined : Number(version) // Number(undefined) would be NaN, which is never equal to the version of another copy of the plugin
    pl.apiRequired = tryJson(/exports.apiRequired\s*=\s*([ \d.,[\]]+)/.exec(source)?.[1]) ?? undefined
    pl.versionRequired = tryJson(/exports.versionRequired\s*=\s*("(?:[^"\\]|\\.)*"|\[[\s\S]*?])/.exec(source)?.[1]) ?? undefined
    pl.isTheme = tryJson(/exports.isTheme\s*=\s*(true|false|"light"|"dark")/.exec(source)?.[1]) ?? (id.endsWith('-theme') || undefined)
    pl.preview = tryJson(/exports.preview\s*=\s*("(?:[^"\\]|\\.)*"|\[[\s\S]*?\])/.exec(source)?.[1]) ?? undefined
    pl.depend = tryJson(/exports.depend\s*=\s*(\[[\s\S]*?])/m.exec(source)?.[1])?.filter((x: any) =>
        typeof x.repo === 'string' && x.version === undefined || typeof x.version === 'number'
            || console.warn("Plugin dependency discarded", x) )
    pl.changelog = tryJson(/exports.changelog\s*=\s*(\[[\s\S]*?])/m.exec(source)?.[1])
    if (!Array.isArray(pl.changelog))
        delete pl.changelog
    else if (_.remove(pl.changelog, entry => !Number.isFinite(entry?.version) || typeof entry?.message !== 'string').length)
        console.warn("Invalid plugin changelog entries discarded", id)
    if (Array.isArray(pl.apiRequired) && (pl.apiRequired.length !== 2 || !pl.apiRequired.every(_.isFinite))) // validate [from,to] form
        pl.apiRequired = undefined
    calculateBadApi(pl)
    return pl
}

function calculateBadApi(data: InactivePlugin) {
    const r = data.apiRequired
    const v = data.versionRequired
    const [min=0, max=Infinity] = Array.isArray(r) ? r : [r] // normalize data type
    const versions = Array.isArray(v) ? v : v === undefined ? [] : [v]
    const [minVersion, maxVersion] = versions
    data.badApi = !r && !v ? "missing mandatory property apiRequired or versionRequired"
        : (Array.isArray(v) && v.length !== 2) || !versions.every(version => typeof version === 'string' && Number.isFinite(new Version(version).scalar)) ? "invalid versionRequired"
        : min > API_VERSION || minVersion && currentVersion.olderThan(minVersion) ? "may not work correctly as it is designed for a newer version of HFS - check for updates"
        : r && (min < COMPATIBLE_API_VERSION || max < API_VERSION) || maxVersion && new Version(maxVersion).olderThan(Const.VERSION) ? "may not work correctly as it is designed for an older version of HFS - check for updates"
            : undefined
}

export function getMissingDependencies(plugin: CommonPluginInterface) {
    return onlyTruthy((plugin?.depend || []).map((dep: any) => {
        const res = findPluginByRepo(dep.repo)
        const error = !res ? 'missing'
            : (res.version || 0) < dep.version ? 'version'
                : !isPluginEnabled(res.id) ? 'disabled'
                    : !isPluginRunning(res.id) ? 'stopped'
                        : ''
        return error && { repo: dep.repo, error, id: res?.id }
    }))
}
