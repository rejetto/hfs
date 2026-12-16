// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { Readable } from 'stream'
import { isApiWebSocket } from './apiWebSocket'
import Koa from 'koa'
import { ThrottledStream, ThrottleGroup } from './ThrottledStream'
import { defineConfig } from './config'
import { CFG, isLocalHost } from './misc'
import { Connection, getConnection, updateConnection } from './connections'
import _ from 'lodash'
import events from './events'
import { storedMap } from './persistence'

const mainThrottleGroup = new ThrottleGroup(Infinity)

defineConfig(CFG.max_kbps, Infinity).sub(v =>
    mainThrottleGroup.updateLimit(v))

const ip2group: Record<string, {
    count: number
    group: ThrottleGroup
}> = {}

const SymThrStr = Symbol('stream')
const SymTimeout = Symbol('timeout')

const maxKbpsPerIp = defineConfig(CFG.max_kbps_per_ip, Infinity)
maxKbpsPerIp.sub(v => {
    for (const [ip, {group}] of Object.entries(ip2group))
        if (ip) // empty-string = unlimited group
            group.updateLimit(v)
})

function bypassesBandwidthLimits(ctx: Koa.Context) {
    return ctx.state.account?.ignore_limits || isLocalHost(ctx)
}

export function hasUnlimitedBandwidth(ctx: Koa.Context) {
    return bypassesBandwidthLimits(ctx) || mainThrottleGroup.getLimit() === Infinity && maxKbpsPerIp.get() === Infinity
}

export const throttler: Koa.Middleware = async (ctx, next) => {
    await next()
    let { body } = ctx
    const downloadTotal: number = ctx.response.length
    if (typeof body === 'string' || body && body instanceof Buffer)
        ctx.body = body = Readable.from(body)
    if (!body || !(body instanceof Readable))
        return
    // we wrap the stream also for unlimited connections to get speed and other features
    const noLimit = bypassesBandwidthLimits(ctx)
    const groupKey = noLimit ? '' : ctx.ip
    const ipGroup = ip2group[groupKey] ||= {
        count: 0,
        group: new ThrottleGroup(noLimit ? Infinity : maxKbpsPerIp.get(), noLimit ? undefined : mainThrottleGroup),
    }
    const conn = getConnection(ctx)
    if (!conn) throw 'assert throttler connection'

    // websocket messages must remain whole, including UTF-8 characters, while consuming the same bandwidth quota
    const ts = conn[SymThrStr] = new ThrottledStream(ipGroup.group, conn[SymThrStr], isApiWebSocket(ctx))
    const offset = ts.getBytesSent()
    let closed = false

    const DELAY = 1000
    const update = _.debounce(() => {
        const ts = conn[SymThrStr] as ThrottledStream
        const outSpeed = roundSpeed(ts.getSpeed())
        const { state } = ctx
        const sent = ts.getBytesSent() - offset
        updateConnection(conn, { outSpeedKb: outSpeed, sent: conn.socket.bytesWritten }, {
            opProgress: state.opTotal && ((state.opOffset || 0) + sent / state.opTotal),
            opRemaining: downloadTotal === undefined ? undefined : Math.max(0, downloadTotal - sent),
        })
        /* in case this stream stands still for a while (before the end), we'll have neither 'sent' or 'close' events,
        * so who will take care to updateConnection? This artificial next-call will ensure just that */
        clearTimeout(conn[SymTimeout])
        if (outSpeed || !closed)
            conn[SymTimeout] = setTimeout(update, DELAY)
    }, DELAY, { leading: true, maxWait:DELAY })
    await totalSent.ready()
    ts.on('sent', n => {
        totalSent.set(x => x + n)
        update()
    })

    ++ipGroup.count
    ts.on('close', ()=> {
        update.flush()
        closed = true
        if (--ipGroup.count) return // any left?
        delete ip2group[groupKey]
    })

    ctx.state.originalStream = body
    body.on('error', e => ts.destroy(e)) // pipe doesn't forward source errors, so make Koa's response stream report them
    ctx.body = body.pipe(ts)

    if (downloadTotal !== undefined) // undefined will break SSE
        ctx.response.length = downloadTotal // preserve this info
    ts.once('close', () => // in case of compressed response, we offer calculation of real size
        ctx.state.length = ts.getBytesSent() - offset)
}

declare module "koa" {
    interface DefaultState {
        length?: number
        originalStream?: Parameters<Koa.Middleware>[0]['body']
    }
}

export function roundSpeed(n: number) {
    return _.round(n, 1) || _.round(n, 3) // further precision if necessary
}

export const totalSent = storedMap.singleSync<number>('totalSent', 0)
export const totalGot = storedMap.singleSync<number>('totalGot', 0)
export let totalOutSpeedKb = 0
export let totalInSpeedKb = 0

let lastSent: number | undefined
let lastGot: number | undefined
let last = Date.now()
setInterval(() => {
    const now = Date.now()
    const past = now - last
    last = now
    {
        const v = totalSent.get()
        totalOutSpeedKb = roundSpeed((v - (lastSent ?? v)) / past) // lastSent is bytes, past is milliseconds, so the result is KB/s
        lastSent = v
    }
    {
        const v = totalGot.get()
        totalInSpeedKb = roundSpeed((v - (lastGot ?? v)) / past)
        lastGot = v
    }
}, 1000)

if (!process.versions.bun) {
    events.on('connection', (c: Connection) => {
        const count = (data: Buffer | string) => totalGot.set(x => x + data.length)
        c.socket.on('data', count)
        c.socket.on('secure', s => s.on('data', count)) // secure sockets won't forward 'data' events to the plain ones
    })
}
