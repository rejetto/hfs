// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import Koa from 'koa'
import {
    API_VERSION, MIME_AUTO, FRONTEND_URI, HTTP_METHOD_NOT_ALLOWED, HTTP_NO_CONTENT, HTTP_NOT_FOUND,
    PLUGINS_PUB_URI, VERSION, SPECIAL_URI, ICONS_URI, DEV
} from './const'
import { serveFile } from './serveFile'
import { getPluginConfigFields, getPluginInfo, mapPlugins, pluginsConfig } from './plugins'
import { authApis } from './api.auth'
import { ApiError } from './apiMiddleware'
import { join, extname, sep } from 'path'
import { readdir } from 'fs/promises'
import {
    CFG, debounceAsync, formatBytes, FRONTEND_OPTIONS, isPrimitive, newObj, onlyTruthy, parseFile,
    enforceStarting, statWithTimeout, shortenAgent, callable, try_
} from './misc'
import { favicon, title } from './adminApis'
import { getAllSections, getSection } from './customHtml'
import _ from 'lodash'
import { defineConfig, getConfig } from './config'
import { getLangData } from './lang'
import { adminLang, getAdminLangs, getAdminLangData } from './adminLang'
import { dontOverwriteUploading } from './upload'
import { customizedIcons, CustomizedIcons } from './icons'
import { getProxyDetected } from './middlewares'

const size1024 = defineConfig(CFG.size_1024, false, x => formatBytes.k = x ? 1024 : 1000) // we both configure formatBytes, and also provide a compiled version (number instead of boolean)
const splitUploads = defineConfig(CFG.split_uploads, 0)
export const logGui = defineConfig(CFG.log_gui, false)
type ConfigDefinitions<T extends Record<string, unknown>> = { [K in keyof T]: ReturnType<typeof defineConfig<T[K]>> }
const frontendOptions = newObj(FRONTEND_OPTIONS, (v,k) => defineConfig(k, v)) as ConfigDefinitions<typeof FRONTEND_OPTIONS> // define default values
frontendOptions[CFG.menu_at_top].sub((v, { version, set }) => {
    if (!v && version?.olderThan('3.3.0-alpha1')) // preserve the layout used before this option existed for upgraded installations
        set(true)
})

function serveStatic(uri: string): Koa.Middleware {
    const folder = (DEV ? 'dist/' : '') + uri.slice(2,-1)
    const root = join(__dirname, '..', folder)
    prewarmGuiAssets(root)  // keep pkg snapshot files in memory before the reported runtime access loss can happen
        .catch(e => console.error(`GUI asset prewarm failed: ${e?.code || e}`))
    return async ctx => {
        if (!logGui.get())
            ctx.state.dontLog = true
        if(ctx.method === 'OPTIONS') {
            ctx.status = HTTP_NO_CONTENT
            ctx.set({ Allow: 'OPTIONS, GET, HEAD' })
            return
        }
        if (!ctx.state.getOrHead)
            return ctx.status = HTTP_METHOD_NOT_ALLOWED
        const serveApp = shouldServeApp(ctx)
        const fullPath = join(root, serveApp ? '/index.html': ctx.path)
        const cached = await parseGuiFile(fullPath)
            .catch(e => {
                if (!/^(?:ENOENT|EISDIR)$/.test(e?.code)) // not supposed to happen, and yet a user reported a strange behavior
                    console.error(`serveStatic/parseFile: ${String(e)}`)
                return null
            })
        if (cached === null)
            return ctx.status = HTTP_NOT_FOUND
        if (!serveApp) {
            const c = cached.content
            return serveFile(ctx, fullPath, MIME_AUTO, { ...cached, content: !c.length ? c : adjustBundlerLinks(ctx, uri, c) })
        }
        // we don't cache the index as it's small and may prevent plugins change to apply
        ctx.body = await treatIndex(ctx, uri, String(cached.content))
    }

    async function prewarmGuiAssets(dir: string) {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const fullPath = join(dir, entry.name)
            if (entry.isDirectory()) {
                await prewarmGuiAssets(fullPath)
                continue
            }
            if (!entry.isFile())
                continue
            await parseGuiFile(fullPath)
        }
    }

    function parseGuiFile(fullPath: string) {
        return parseFile(fullPath, x => x, DEV ? 1000 : Infinity) // cache raw bytes so reverse-proxy URL rewriting can still use the current request context
    }

}

function shouldServeApp(ctx: Koa.Context) {
    return ctx.state.serveApp ||= ctx.path.endsWith('/') && !ctx.headers.upgrade // skip websockets
}

function adjustBundlerLinks(ctx: Koa.Context, uri: string, data: string | Buffer) {
    const ext = extname(ctx.path)
    const filesUri = ctx.state.revProxyPath + uri
    return ext && !ext.match(/\.(css|html|js|ts|scss)/) ? data
        : String(data).replace(/((?:import[ (]| from )['"])\//g, (_, opening) => opening + filesUri)
            .replace(/(=function\(([\w$]+)\)\{return)[`'"]\/[`'"]\+\2\}/g, (_, opening, param) => opening + JSON.stringify(filesUri) + '+' + param + '}') // vite's preload helper uses the configured absolute base for dynamic dependency hints
}

const getFaviconTimestamp = debounceAsync(async () => {
    const f = favicon.get()
    return !f ? 0 : statWithTimeout(f).then(x => x?.mtimeMs || 0, () => 0)
}, { retain: 5_000 })

async function treatIndex(ctx: Koa.Context, filesUri: string, body: string) {
    const session = await authApis.refresh_session({}, ctx)
    ctx.set('etag', '')
    ctx.set('Cache-Control', 'no-store, no-cache, must-revalidate')
    ctx.type = 'html'

    const isFrontend = filesUri === FRONTEND_URI ? ' ' : '' // as a string will allow neater code later

    const pub = ctx.state.revProxyPath + PLUGINS_PUB_URI
    const htmlPrefix = ctx.state.revProxyPath.replaceAll('&', '&amp;')

    // expose plugins' configs that are declared with 'frontend' attribute
    const plugins = Object.fromEntries(onlyTruthy(mapPlugins((pl,name) => {
        let configs = newObj(getPluginConfigFields(name), (v, k, skip) =>
            !v.frontend ? skip() :
                adjustValueByConfig(pluginsConfig.get()?.[name]?.[k], pl.getData().config?.[k])
        )
        configs = getPluginInfo(name).onFrontendConfig?.(configs) || configs
        return !_.isEmpty(configs) && [name, configs]
    })))
    const timestamp = await getFaviconTimestamp()
    const adminLangs = isFrontend ? [] : await getAdminLangs()
    const lang = isFrontend ? await getLangData(ctx) : await getAdminLangData(ctx, adminLangs)
    let group = 0 // this represents the loading-group: all plugins with the same group can be loaded concurrently
    const loadScripts = onlyTruthy(mapPlugins((p, id) => {
        const js = p.frontend_js?.map(f => f.includes('//') ? f : pub + id + '/' + f)
        if (!js?.length) return
        if (p.afterPlugin) // an afterPlugin constraint needs a loading barrier before this plugin's scripts
            group++
        const ret = { id, group, js }
        if (p.beforePlugin) // a beforePlugin constraint creates a loading barrier after this plugin's scripts
            group++
        return ret
    }))
    return body
        .replace(/((?:src|href) *= *['"])\/?(?!([a-z]+:\/)?\/)(?!\?)/g, (_, opening) => opening + htmlPrefix + filesUri)
        .replace(/<(\/)?(head|body)>/g, (all, isClose, name) => { // must make these changes in one .replace call, otherwise we may encounter head/body tags due to customHtml. This simple trick makes html parsing unnecessary.
            const isHead = name === 'head'
            const isBody = !isHead
            const isOpen = !isClose
            if (isHead && isOpen)
                return all + `
                    <script>
                    HFS = ${JSON.stringify({
                        VERSION,
                        API_VERSION,
                        SPECIAL_URI, PLUGINS_PUB_URI, FRONTEND_URI,
                        pathSeparator: sep,
                        platform: isFrontend ? undefined : process.platform,
                        session: session instanceof ApiError ? null : session,
                        plugins,
                        loadScripts,
                        prefixUrl: ctx.state.revProxyPath || '',
                        proxyDetected: Boolean(getProxyDetected()),
                        dontOverwriteUploading: dontOverwriteUploading.get(),
                        splitUploads: splitUploads.get(),
                        disableDefaultStyle: mapPlugins(p => p.disableDefaultStyle).some(Boolean),
                        kb: size1024.compiled(),
                        forceTheme: mapPlugins(p => _.isString(p.isTheme) ? p.isTheme : undefined).find(Boolean),
                        customHtml: _.omit(getAllSections(), ['top', 'bottom', 'htmlHead', 'style']), // exclude the sections we already apply in this phase
                        ...newObj(FRONTEND_OPTIONS, (v, k) => getConfig(k)),
                        icons: Object.assign({}, ...mapPlugins(p => iconsToObj(p.icons, p.id + '/')), iconsToObj(customizedIcons)), // name-to-uri 
                        lang,
                        ...(isFrontend ? {} : { adminLangs, adminLang: adminLang.get() })
                    }, null, 4).replace(/<(\/script)/g, '<"+"$1') /*avoid breaking our script container*/}
                    document.documentElement.setAttribute('ver', HFS.VERSION.split('-')[0])
                    document.documentElement.setAttribute('browser', ${JSON.stringify(shortenAgent(ctx.get('user-agent')))})
                    </script>
                    ${isFrontend && `
                        <title>${title.get()}</title>
                        <link rel="shortcut icon" href="${htmlPrefix}/favicon.ico?${timestamp}" />
                    ${getSection('htmlHead')}`}
                `
            function iconsToObj(icons: CustomizedIcons, pre='') {
                return icons && _.mapValues(icons, (v, k) => ctx.state.revProxyPath + ICONS_URI + pre + k)
            }

            if (isBody && isOpen)
                return `${all}
                    ${isFrontend && getSection('top')}
                    <style>
                    :root {
                        ${_.map(plugins, (configs, pluginName) => // make plugin configs accessible via css
                            _.map(configs, (v, k) => {
                                v = serializeCss(v)
                                return typeof v === 'string' && `\n--${pluginName}-${k}: ${v};`
                            }).filter(Boolean).join('')).join('')}
                    }
                    ${isFrontend && getSection('style')}
                    </style>
                    ${isFrontend && mapPlugins((plug,id) =>
                        plug.frontend_css?.map(f =>
                            `<link rel='stylesheet' type='text/css' href='${f.includes('//') ? f : htmlPrefix + PLUGINS_PUB_URI + id + '/' + f}' plugin=${JSON.stringify(id)}/>`))
                        .flat().filter(Boolean).join('\n')}
                `
            if (isBody && isClose)
                return getSection('bottom') + all
            return all // unchanged
        })

    function adjustValueByConfig(v: any, cfg: any) {
        v ??= cfg.defaultValue
        const {type} = cfg
        if (v && type === 'vfs_path') {
            v = enforceStarting('/', v)
            const { root } = ctx.state
            if (root)
                if (v.startsWith(root))
                    v = v.slice(root.length - 1)
                else
                    return
            if (ctx.state.revProxyPath)
                v = ctx.state.revProxyPath + v
        }
        else if (type === 'array' && Array.isArray(v))
            v = v.map(x => {
                // As in Admin, it can be a function of the row. It's written for the browser, so here it may fail: no fields then, but the rest of the config must survive.
                const fields = try_(() => callable(cfg.fields, x))
                return fields ? _.mapValues(x, (xv, xk) => adjustValueByConfig(xv, fields[xk])) : {}
            })
        return v
    }

}

function serializeCss(v: any) {
    return typeof v === 'string' && /^(?:#[0-9a-fA-F]{3,8}|rgba?\(.+\))$/.test(v) ? v // colors
        : isPrimitive(v) ? JSON.stringify(v)?.replace(/</g, '&lt;') : undefined
}

function serveProxied(port: string | undefined, uri: string) { // used for development only
    if (!port)
        return
    console.debug('Proxied on port', port)
    let proxy: Koa.Middleware
    import('koa-better-http-proxy').then(lib => // dynamic import to avoid having this in final distribution
        proxy = lib.default('127.0.0.1:'+port, {
            parseReqBody: false, // the dev GUI proxy serves app/assets, so avoid koa-better-http-proxy trying to reread ctx.req
            proxyReqPathResolver: (ctx) =>
                shouldServeApp(ctx) ? '/' : ctx.url,
            userResDecorator(_res, data, ctx) {
                return shouldServeApp(ctx) ? treatIndex(ctx, uri, String(data))
                    : adjustBundlerLinks(ctx, uri, data)
            }
        }) )
    return function (ctx, _next) {
        if (!logGui.get())
            ctx.state.dontLog = true
        return proxy(ctx, async () => {})
    } as Koa.Middleware
}

export function serveGuiFiles(proxyPort:string | undefined, uri:string) {
    return serveProxied(proxyPort, uri) || serveStatic(uri)
}
