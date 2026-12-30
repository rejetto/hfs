// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import compress from 'koa-compress'
import Koa from 'koa'
import { API_URI, DEV, HTTP_BAD_REQUEST, HTTP_TEMPORARY_REDIRECT_KEEP_METHOD, HTTP_UNAUTHORIZED } from './const'
import { ALLOW_SESSION_IP_CHANGE, CFG, DAY, escapeHTML, hasDirTraversal, isLocalHost, netMatches, normalizeHost, normalizeIp, readRequestBodyLimited, splitAt, try_, tryJson, urlHasHost } from './misc'
import { Account, accountCanLogin, accounts, getAccount, getFromAccount } from './perm'
import { Connection, socket2connection, updateConnectionForCtx } from './connections'
import { clearTextLogin, setLoggedIn } from './auth'
import { getSessionStamp } from './sessionStamp'
import { constants } from 'zlib'
import { baseUrl, getHttpsWorkingPort } from './listen'
import { roots } from './roots'
import { isIP } from 'node:net'
import { defineConfig } from './config'
import session from 'koa-session'
import { app } from './index'
import events from './events'
import { randomUUID } from 'node:crypto'
import { getLangData } from './lang'
import { i18nFromTranslations } from './i18n'
import _ from 'lodash'

const forceHttps = defineConfig(CFG.force_https, true)
defineConfig(CFG.ignore_proxies, false)
const allowAuthorizationHeader = defineConfig(CFG.authorization_header, true)
export const sessionDuration = defineConfig(CFG.session_duration, Number(process.env.SESSION_DURATION) || DAY/1000,
    v => v * 1000)

// plugins can use ctx.compress: false disables compression, true bypasses the MIME filter, an object overrides per-response options; object overrides still use the MIME filter and replace each encoding's options, so preserve flush for SSE
export const gzipper = compress({
    threshold: 2048,
    gzip: { flush: constants.Z_SYNC_FLUSH }, // flush is necessary for SSE, at least in Chrome145
    deflate: { flush: constants.Z_SYNC_FLUSH },
    zstd: { flush: constants.Z_SYNC_FLUSH },
    br: false, // disable brotli
    filter: type=> /^text|javascript$|wasm$|xml$|json$|ttf$|otf$/i.test(type),
})

export const validateHost: Koa.Middleware = (ctx, next) => {
    // URL delimiters can make Koa's host and the authority in ctx.URL disagree
    const invalid = /[/?#\\]/
    if (invalid.test(ctx.get('host')) || ctx.app.proxy && invalid.test(ctx.get('x-forwarded-host')))
        ctx.status = HTTP_BAD_REQUEST
    else
        return next()
}

let proxyDetected: undefined | Koa.Context
export let cloudflareDetected: undefined | Date
export const someSecurity: Koa.Middleware = (ctx, next) => {
    enforceSessionIp(ctx)

    const decodedPath = try_(() => decodeURI(ctx.path))
    if (!decodedPath || hasDirTraversal(decodedPath))
        return

    if (ctx.get('cf-ray'))
        cloudflareDetected = new Date()
    if (!ctx.secure && forceHttps.get() && getHttpsWorkingPort() && !isLocalHost(ctx)) {
        const { URL } = ctx
        URL.protocol = 'https'
        URL.port = getHttpsWorkingPort()
        ctx.status = HTTP_TEMPORARY_REDIRECT_KEEP_METHOD // this ensures the client doesn't switch to a simpler GET request
        return ctx.redirect(URL.href)
    }
    const page = ctx.state.urlLoginPage
    if (page) return sendUrlLoginPage(page.cleanUrl, page.username)
    return next()

    function sendUrlLoginPage(cleanUrl: string, username?: string) {
        return sendPage(ctx, username === undefined ? 'login_bad_credentials' : 'Confirm', t => {
            if (username === undefined)
                return `<script>history.replaceState(null,'',location.pathname)</script>
                    <p><a href="${escapeHTML(cleanUrl)}">${escapeHTML(t('Continue'))}</a></p>`
            const token = randomUUID()
            ;(ctx.session ??= {} as session.Session).urlLoginConfirmation = { // account validation may have cleared the previous session before rendering this page
                token,
                username,
                expires: Date.now() + 5 * 60_000,
            }
            return `<p>${escapeHTML(t('confirm_url_login', { username }))}</p>
                <p><strong><a class="confirm" href="${escapeHTML(cleanUrl)}">${escapeHTML(t('Continue'))}</a></strong>
                <a href="${escapeHTML(cleanUrl)}">${escapeHTML(t('Cancel'))}</a></p>
                <script>
                    const loginUrl=new URL(location.href);
                    history.replaceState(null,'',loginUrl.pathname);
                    document.querySelector('.confirm').onclick=ev=>{ev.preventDefault();loginUrl.searchParams.set('login_confirm','${token}');location.replace(loginUrl)}
                </script>`
        })
    }
}

type Translator = ReturnType<typeof i18nFromTranslations>['t']

async function sendPage(ctx: Koa.Context, titleKey: string, content: (t: Translator) => string) {
    const { t } = i18nFromTranslations(await getLangData(ctx))
    const title = t(titleKey)
    ctx.status = 200
    ctx.type = 'html'
    ctx.set('cache-control', 'no-store')
    ctx.set('referrer-policy', 'no-referrer')
    ctx.set('content-security-policy', "frame-ancestors 'none'")
    ctx.set('x-frame-options', 'DENY')
    ctx.body = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>${escapeHTML(title)}</title><style>
        body{margin-top:30vh;text-align:center;font-family:sans-serif}a{margin:1em}
        </style></head><body><h1>${escapeHTML(title)}</h1>${content(t)}</body></html>`
}

export const prepareConnection: Koa.Middleware = (ctx, next) => {
    // normalize once so auth, filters and logging agree on the same client address
    ctx.request.ip = normalizeIp(ctx.ip)
    ctx.state.connection = socket2connection(ctx.socket)!
    updateConnectionForCtx(ctx)
    // connection listeners can disconnect a forwarded client before authentication
    if (!ctx.isAborted())
        return next()
}

function enforceSessionIp(ctx: Koa.Context) {
    const s = ctx.session
    if (!s?.username || s[ALLOW_SESSION_IP_CHANGE]) return
    if (!s.ip)
        s.ip = ctx.ip
    else if (s.ip !== ctx.ip) {
        delete s.username
        s.ip = ctx.ip
    }
}

// limited to http proxies
export function getProxyDetected() {
    if (Number(proxyDetected?.state.whenProxyDetected) < Date.now() - DAY) // detection is reset after a day
        proxyDetected = undefined
    return proxyDetected && {
        from: proxyDetected.socket.remoteAddress,
        for: proxyDetected.get('X-Forwarded-For'),
        timestamp: proxyDetected.state.whenProxyDetected!,
        ip: proxyDetected.ip,
        protocol: proxyDetected.protocol,
        request: `${proxyDetected.method} ${proxyDetected.originalUrl} HTTP/${proxyDetected.req.httpVersion}\r\n`
            + _.chunk(proxyDetected.req.rawHeaders, 2).map(pair => pair.join(': ')).join('\r\n') + '\r\n\r\n',
    }
}

export const prepareState: Koa.Middleware = async (ctx, next) => {
    ctx.state.getOrHead = ctx.method === 'GET' || ctx.method === 'HEAD'
    // invalidate before account resolution; someSecurity calls again to bind logins made below
    enforceSessionIp(ctx)
    // rootsMiddleware consults proxy-aware admin access before someSecurity runs
    if (ctx.get('X-Forwarded-For')
    // we have some dev-proxies to ignore
    && !(DEV && [process.env.FRONTEND_PROXY, process.env.ADMIN_PROXY].includes(ctx.get('X-Forwarded-port')))) {
        proxyDetected = ctx
        ctx.state.whenProxyDetected = new Date()
    }
    ctx.state.safeUrl = ctx.originalUrl
    if (ctx.query.login) {
        const query = new URLSearchParams(ctx.querystring)
        query.set('login', '...')
        ctx.state.safeUrl = `${ctx.path}?${query}`
    }
    const s = ctx.session
    if (s?.username) {
        const account = getAccount(s.username, false)
        if (!account || !s.stamp || s.stamp !== getSessionStamp(s.username)) {
            delete s.username
            delete s.stamp
        }
        s.maxAge = sessionDuration.compiled()
    }
    // explicit credentials and existing sessions must take precedence, so a matching IP cannot override a chosen account
    let via: 'url' | 'header' | 'net' | undefined
    const urlAccount = await urlLogin()
    const implicitLogin = !s?.basicLoggedOut || ctx.query.get === 'login' && ctx.state.getOrHead
    let a = ctx.state.urlLoginPage ? undefined
        : urlAccount || (implicitLogin ? await getHttpAccount() || !s?.username && autoLogin() : undefined)
    const loggedInNotBySession = a
    ctx.state.account = a ||= getAccount(s?.username, false) // with least precedence, we consider session
    if (a)
        if (!accountCanLogin(a) || failAllowNet(ctx, a)) { // enforce allow_net also after login
            await setLoggedIn(ctx, false)
            ctx.session = {} as session.Session // downstream handlers still need an anonymous session after the rejected identity is cleared
        }
        else if (loggedInNotBySession) {
            try {
                if (a.username)
                    await setLoggedIn(ctx, a.username, via)
            }
            catch (e) {
                events.emit('failedLogin', { ctx, username: a.username, via: ctx.query.login ? 'url' : ctx.get('authorization') ? 'header' : undefined })
                ctx.status = HTTP_UNAUTHORIZED
                ctx.body = e instanceof Error ? e.message : String(e)
                return
            }
            ctx.headers['x-username'] = a.username // give an easier way to determine if the login was successful
        }

    ctx.state.revProxyPath = getValidatedProxyPrefix(ctx.app.proxy ? ctx.get('x-forwarded-prefix') : '')
    updateConnectionForCtx(ctx) // publish the resolved account after the initial pre-auth connection update
    await next()

    async function urlLogin() {
        via = 'url'
        const { login }  = ctx.query
        if (!login) return
        const [u, p] = splitAt(':', String(login))
        const cleanUrl = ctx.originalUrl.slice(0, -ctx.querystring.length-1)
        const token = String(ctx.query.login_confirm || '')
        const pending = s?.urlLoginConfirmation
        const confirmed = Boolean(token && pending?.token === token && pending.username === u
            && pending.expires > Date.now())
        if (token && s)
            delete s.urlLoginConfirmation // confirmation tokens are single-use, including failed attempts
        if (!confirmed && needsConfirmation(u)) {
            ctx.state.urlLoginPage = { username: u, cleanUrl }
            return
        }
        if (s)
            delete s.urlLoginConfirmation
        const account = u && await clearTextLogin(ctx, u, p, 'url')
        if (!account && confirmed)
            ctx.state.urlLoginPage = { cleanUrl }
        else
            ctx.redirect(cleanUrl) // redirect to hide credentials
        return account

        function needsConfirmation(username: string) {
            if (ctx.get('sec-fetch-mode') !== 'navigate' && !/^Mozilla\//.test(ctx.get('user-agent')))
                return false
            const current = s?.username
            if (current)
                return getAccount(username)?.username !== getAccount(current)?.username
            const fetchSite = ctx.get('sec-fetch-site')
            if (fetchSite)
                return fetchSite === 'same-site' || fetchSite === 'cross-site'
            const referer = ctx.get('referer')
            return !referer || !urlHasHost(referer, ctx.host)
        }
    }

    function getHttpAccount() {
        via = 'header'
        const b64 = allowAuthorizationHeader.get() && ctx.get('authorization')?.split(' ')[1]
        if (!b64) return
        try {
            const raw = Buffer.from(b64, 'base64') // atob can only be used for latin1
            // clients send utf8 nowadays, but older ones use latin1, which is what we used to accept
            const decoded = try_(() => new TextDecoder('utf-8', { fatal: true }).decode(raw), () => raw.toString('latin1'))
            const [u, p] = splitAt(':', decoded) // only the first colon is a separator, as the password can contain it
            if (!u || u === s?.username) return // providing credentials, but not needed
            return clearTextLogin(ctx, u, p, 'header')
        }
        catch {}
    }

    function autoLogin() {
        const host = ctx.host.toLowerCase()
        const hostname = normalizeHost(host)
        // a rebinding page uses the victim's real IP, but retains the attacker's hostname
        if (hostname !== 'localhost' && !isIP(hostname)
            // URL normalization matches browsers' default-port removal and internationalized domain names
            && host !== (baseUrl.get() && try_(() => new URL(baseUrl.get()).host.toLowerCase()))
            && roots.compiled()(host) === undefined)
            return
        via = 'net'
        // keep the mask direct so group inheritance cannot make identity depend on account order
        return Object.values(accounts.get()).find(a =>
            accountCanLogin(a) && a.auto_login_net && netMatches(ctx.ip, a.auto_login_net, true))
    }
}

export function failAllowNet(ctx: Koa.Context, a: Account | undefined) {
    const mask = getFromAccount(a || '', a => a.allow_net)
    const ret = mask && !netMatches(ctx.ip, mask, true)
    if (ret)
        console.debug("Login failed: allow_net")
    return ret
}

declare module "koa" {
    interface DefaultState {
        params: Record<string, any>
        getOrHead: boolean
        account?: Account // user logged in
        revProxyPath: string // must not have final slash
        safeUrl: string // url with credentials removed
        connection: Connection
        whenProxyDetected?: Date
        urlLoginPage?: { cleanUrl: string, username?: string }
    }
}

declare module "koa-session" {
    interface Session {
        basicLoggedOut?: boolean
        urlLoginConfirmation?: { token: string, username: string, expires: number }
        stamp?: string
    }
}
export const paramsDecoder: Koa.Middleware = async (ctx, next) => {
    if (ctx.method !== 'POST' || !ctx.originalUrl.startsWith(API_URI))
        return next()
    const body = await readRequestBodyLimited(ctx, 10 * 1024 * 1024)
    if (!body) return
    ctx.state.params = tryJson(body.text) || {}
    await next()
}

let lastProxyPrefix = ''
function getValidatedProxyPrefix(path: string) {
    if (path === lastProxyPrefix)
        return path
    return lastProxyPrefix = path.startsWith('/') && path.slice(1).split('/').every(segment => {
        // browsers normalize dot segments even when the dots are percent-encoded
        const name = segment.replace(/%2e/gi, '.')
        return name !== '.' && name !== '..' && /^(?:[\w.!$&()*+,;=:@~-]|%[\da-f]{2})+$/i.test(segment)
    }) ? path : ''
}

// once https cookie is created, http cannot do the same. The solution is to use 2 different cookies.
// But koa-session doesn't support 2 cookies, so I made this hacky solution: keep track of the options object, to modify the key at run-time.
let internalSessionMw: any
let options: any
events.once('app', () => // wait for app to be defined
    internalSessionMw = session(options = { signed: true, renew: true, sameSite: 'lax' } as const, app) )
export const sessionMiddleware: Koa.Middleware = (ctx, next) => {
    options.key = 'hfs_' + ctx.protocol
    return internalSessionMw(ctx, next)
}
