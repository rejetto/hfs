// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { urlToHttpOptions } from 'node:url'
import https from 'node:https'
import http, { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import _ from 'lodash'
import { text as stream2string, buffer } from 'node:stream/consumers'
import * as tls from 'node:tls'
import { enforceStarting, MB } from './cross'
import type Koa from 'koa'
import { HTTP_PAYLOAD_TOO_LARGE } from './cross-const'
export { stream2string }

export async function readTextLimited(stream: IncomingMessage, maxBytes: number) {
    if (Number(stream.headers['content-length']) > maxBytes)
        return { error: 'too_large' as const }
    const chunks: Buffer[] = []
    let size = 0
    // keep the socket alive so callers can send the rejection before closing an undrained request
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buffer.length
        if (size > maxBytes)
            return { error: 'too_large' as const }
        chunks.push(buffer)
    }
    return { text: new TextDecoder().decode(Buffer.concat(chunks, size)) }
}

export async function readRequestBodyLimited(ctx: Koa.Context, maxBytes: number) {
    const body = await readTextLimited(ctx.req, maxBytes)
    if (!('error' in body))
        return body
    ctx.set('Connection', 'close') // an unread rejected body makes this connection unsafe to reuse
    ctx.status = HTTP_PAYLOAD_TOO_LARGE
}

export async function httpString(url: string, { maxBytes=10*MB, ...options }: XStringRequestOptions ={}): Promise<string> {
    const stream = await httpStream(url, options)
    if (maxBytes === Infinity)
        return await stream2string(stream)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of stream) {
        size += chunk.length
        if (size > maxBytes) {
            stream.destroy()
            throw Object.assign(Error('response too large'), { code: 'ERR_HTTP_RESPONSE_TOO_LARGE' })
        }
        chunks.push(chunk)
    }
    return new TextDecoder().decode(Buffer.concat(chunks, size))
}

export async function httpWithBody(url: string, options?: XRequestOptions): Promise<IncomingMessage & { ok: boolean, body: Buffer | undefined }> {
    const req = await httpStream(url, options)
    return Object.assign(req, {
        ok: _.inRange(req.statusCode!, 200, 300),
        body: req.statusCode ? await buffer(req) : undefined,
    })
}

export interface XRequestOptions extends https.RequestOptions {
    body?: string | Buffer | Readable | object
    proxy?: string // url format
    // very basic cookie store
    jar?: { [host: string]: { [cookieName: string]: string } }
    hideQuery?: boolean // credentials in the query string must stay out of logs
    noRedirect?: boolean
    // throw for http-level errors. Default is true.
    httpThrow?: boolean
}

export interface XStringRequestOptions extends XRequestOptions {
    maxBytes?: number
}

export declare namespace httpStream {
    let defaultLocalAddress: string | undefined
    let defaultProxy: string | undefined
    let defaultUA: string | undefined
}
export function httpStream(url: string, { body, proxy, jar, noRedirect, hideQuery, httpThrow=true, ...options }: XRequestOptions ={}, redirected: string[]=[]) {
    const controller = new AbortController()
    options.signal ??= controller.signal
    options.localAddress ??= httpStream.defaultLocalAddress
    return Object.assign(new Promise<IncomingMessage>(async (resolve, reject) => {
        proxy ??= httpStream.defaultProxy
        // defaults and redirect filters must match header names regardless of casing
        const headers = options.headers = _.mapKeys(options.headers, (_, key) => key.toLowerCase())
        if (httpStream.defaultUA)
            headers['user-agent'] ??= httpStream.defaultUA
        if (body) {
            options.method ||= 'POST'
            if (!(body instanceof Readable)) {
                if (typeof body === 'object' && !(body instanceof Buffer)) {
                    headers['content-type'] ??= 'application/json'
                    body = JSON.stringify(body)
                }
                headers['content-length'] ??= Buffer.byteLength(body)
            }
        }
        const { auth, ...parsed } = parseHttpUrl(url)
        const hostJar = jar && (jar[parsed.hostname || ''] ||= {})
        if (hostJar) {
            headers.cookie = _.map(hostJar, (v,k) => `${k}=${v}; `).join('')
                + (headers.cookie || '') // preserve parameter
        }
        const proxyParsed = proxy ? parseHttpUrl(proxy) : null
        Object.assign(options, _.pick(proxyParsed || parsed, ['hostname', 'port', 'path', 'protocol']))
        if (auth) {
            options.auth = auth
            if (proxy)
                url = parsed.protocol + '//' + parsed.host + parsed.path // rewrite without authentication part
        }
        if (proxy) {
            options.path = url // full url as path
            headers.host ??= parsed.host || undefined // keep original host header
        }
        // this needs the prefix "proxy-"
        const proxyAuth = proxyParsed?.auth ? { 'proxy-authorization': `Basic ${Buffer.from(proxyParsed.auth, 'utf8').toString('base64')}` } : undefined

        // https through proxy is better with CONNECT
        const proxyToTunnel = parsed.protocol !== 'http:' && proxy
        if (!proxyToTunnel || !await connect()) {
            Object.assign(headers, proxyAuth)
            if (proxyToTunnel)
                warnProxyWithoutConnect(proxyToTunnel)
        }

        const proto = options.protocol === 'https:' ? https : http
        const req = proto.request(options, res => {
            console.debug("HTTP responded", res.statusCode, "to", hideQuery ? url.split('?', 1)[0] : url)
            if (hostJar) for (const entry of res.headers['set-cookie'] || []) {
                const [, k, v] = /(.+?)=([^;]+)/.exec(entry) || []
                if (!k) continue
                if (v) hostJar[k] = v
                else delete hostJar[k]
            }
            if (!res.statusCode || httpThrow && res.statusCode >= 400)
                return fail(String(res.statusCode), res)
            let r = res.headers.location
            // ACME uses Location to identify the account or order, even on successful responses
            if (r && !noRedirect && [300, 301, 302, 303, 307, 308].includes(res.statusCode)) {
                const dest = new URL(r, url) // rewrite in case r is just a path, and thus relative to the current url
                r = dest.toString()
                const src = new URL(url)
                const sameOrigin = src.protocol === dest.protocol && src.host === dest.host
                return redirected.includes(r) ? fail('endless http redirection')
                    : redirected.length > 20 ? fail('excessive http redirection')
                    : src.protocol === 'https:' && dest.protocol !== 'https:' ? fail('https-to-http is forbidden')
                    : resolve(httpStream(r, {
                            httpThrow, hideQuery, jar, proxy,
                            ..._.pick(options, ['agent', 'rejectUnauthorized', 'timeout']),
                            // forward some headers and exclude authorization if it's cross-origin
                            headers: _.omit(headers, ['content-length', 'host', 'connection', 'transfer-encoding', sameOrigin ? '' : 'authorization']),
                        }, [...redirected, r]))
            }
            resolve(res)

            function fail(message: string, cause?: any) {
                // preserve error responses because callers may inspect their body
                if (!cause)
                    res.destroy()
                return reject(Error(message, cause && { cause }))
            }

        }).on('error', (e: any) => {
            if (proxy && e?.code === 'ECONNREFUSED')
                console.debug("Cannot connect to proxy ", proxy)
            e.cause ??= req // enrich the error
            reject(e)
        })
        if (options.timeout) // node only emits the timeout event, so destroy the request to unblock callers waiting for the body
            req.setTimeout(options.timeout, () => req.destroy(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' })))
        if (body && body instanceof Readable)
            body.on('error', e => req.destroy(e)).pipe(req)
        else
            req.end(body)

        function connect() {
            return proxyParsed && new Promise<boolean>(resolve => {
                const path = `${parsed.hostname}:${parsed.port || 443}`
                ;(proxyParsed.protocol === 'https:' ? https : http).request({
                    ...proxyParsed,
                    auth: undefined, // void proxyParsed.auth
                    localAddress: options.localAddress, // the proxy socket is the actual outbound connection when tunneling HTTPS
                    method: 'CONNECT',
                    path,
                    headers: { Host: path, ...proxyAuth }
                }).on('connect', (res, socket) => {
                    if (res.statusCode !== 200)
                        return resolve(false)
                    // we are creating a TLS for every request, very inefficient. Consider optimizing in the future, especially for reading plugins from github, which makes tens of requests.
                    options.createConnection = () => tls.connect({ socket, servername: parsed.hostname || undefined })
                    resolve(true)
                }).on('response', res => {
                    console.debug("Proxy CONNECT response", res.statusCode, res.statusMessage)
                    resolve(false)
                }).on('error', reject)
                    .end()
            })
        }

    }), {
        abort() { controller.abort() }
    })
}

// we still do as we are told, but the user should know. Only the host is printed, as the url may contain a password.
const warnProxyWithoutConnect = _.once((proxy: string) =>
    console.warn("Proxy refused CONNECT, so it can read and change the content of our https requests:", new URL(proxy).host))

// works the same way as the now deprecated url.parse()
export function parseHttpUrl(url: string) {
    const parsed = new URL(url)
    const options = urlToHttpOptions(parsed)
    const withoutHash = url.split('#', 1)[0]!
    const authority = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(withoutHash)?.[0]
    const unresolvedPath = !authority ? '/' : enforceStarting('/', withoutHash.slice(authority.length))
    return {
        ...options,
        host: parsed.host,
        path: unresolvedPath.replace(/[\u0000-\u0020\u0100-\u{10FFFF}]/gu, encodeURIComponent), // keep unresolved paths for tests, but escape characters that Node request rejects as unescaped
    }
}
