#!/usr/bin/env node
// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import Koa from 'koa'
import mount from 'koa-mount'
import './consoleLog' // capture startup messages before the WebSocket module loads const on Bun
import { apiWebSocketMiddleware } from './apiWebSocket'
import { apiMiddleware } from './apiMiddleware'
import { API_URI, DEV, VERSION } from './const'
import { frontEndApis } from './frontEndApis'
import { logMw } from './log'
import { pluginsMiddleware, pluginPublicRoutesMiddleware } from './plugins'
import { throttler } from './throttler'
import { blockFilter, gzipper, someSecurity, prepareConnection, prepareState, paramsDecoder, sessionMiddleware } from './middlewares'
import { serveSharedFiles, guiFilesMiddleware } from './serveGuiAndSharedFiles'
import { webdav } from './webdav'
import './listen'
import './commands'
import { adminApis } from './adminApis'
import { defineConfig, Version } from './config'
import { ok } from 'assert'
import _ from 'lodash'
import { CFG, httpStream } from './misc'
import { randomBytes } from 'node:crypto'
import { selfCheckMiddleware } from './selfCheck'
import { acmeMiddleware } from './acme'
import './geo'
import { geoFilter } from './geo'
import { rootsHostGuard, rootsMiddleware } from './roots'
import events from './events'
import { trackIpsMw } from './ips'
import './outboundProxy'
import './pluginUsage'
import { initDirectoryCache } from './directoryCache'

ok(_.intersection(Object.keys(frontEndApis), Object.keys(adminApis)).length === 0) // they share same endpoints, don't clash

if (new Version(process.versions.node).olderThan('19.6.0')) {
    console.error("Node.js 19.6+ is required, please update")
    process.exit(2)
}

initDirectoryCache()
process.title = 'HFS ' + VERSION
httpStream.defaultUA = 'HFS'
const keys = process.env.COOKIE_SIGN_KEYS?.split(',')
    || [randomBytes(32).toString('base64url')] // cookie signatures need randomness that cannot be reconstructed from observable Math.random() output
export const app = new Koa({ keys })
app.use(apiWebSocketMiddleware)
    .use(sessionMiddleware)
    .use(selfCheckMiddleware)
    .use(acmeMiddleware)
    .use(prepareConnection)
    .use(blockFilter) // denied clients must not reach credential verification or its session/account side effects
    .use(geoFilter)
    .use(prepareState)
    .use(trackIpsMw)
    .use(gzipper)
    .use(logMw)
    .use(pluginPublicRoutesMiddleware) // public protocol metadata must be reachable before HTTPS redirects
    .use(rootsHostGuard)
    .use(someSecurity)
    .use(paramsDecoder) // must be done before plugins, so they can manipulate params
    .use(rootsMiddleware)
    .use(throttler)
    .use(pluginsMiddleware)
    .use(mount(API_URI, apiMiddleware({ ...frontEndApis, ...adminApis })))
    .use(guiFilesMiddleware)
    .use(webdav)
    .use(serveSharedFiles)
    .on('error', errorHandler)
events.emit('app', app)

function errorHandler(err: Error & { code?: string, path?: string }) {
    const { code } = err
    if (DEV && code === 'ENOENT' && err.path?.endsWith('sockjs-node')) return // spam out dev stuff
    if (code === 'ECANCELED' || code === 'ECONNRESET' || code === 'ECONNABORTED'  || code === 'EPIPE'
        || code === 'ERR_STREAM_WRITE_AFTER_END' // happens disconnecting uploads, don't care
        || code === 'ERR_STREAM_PREMATURE_CLOSE' // happens when many files are sent (not locally), but I checked that the files are written completely. Introduced after node18.5.0 and is thrown by pipeline() used by PUT method handler.
        || code === 'ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC' // tls peers/proxies can abort encrypted streams after headers are already sent
        || code === 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC' // corrupted TLS records come from the peer/network, not server logic
        || code?.startsWith('HPE')) return // malformed client/probe HTTP parser errors, not internal failures
    console.error('Server error', err)
}

process.on('uncaughtException', (err: any) => {
    if (err.syscall !== 'watch' && err.code !== 'ECONNRESET' && err.code !== 'EIO') // EIO seems to happen when the terminal is closed
        try { console.error("Uncaught:", err) }
        catch {} // in case we are writing to a closed terminal, we may throw with "write eio at afterwritedispatched", causing an infinite loop
})
// this warning is scaring users, and has been removed in node 20.12.0 https://github.com/nodejs/node/pull/51204
const original = process.emitWarning
process.emitWarning = warn => String(warn).startsWith('An error event has already been emitted') || original.call(process, warn)

defineConfig(CFG.proxies, 0).sub(n => {
    app.proxy = n > 0
    app.maxIpsCount = n
})
