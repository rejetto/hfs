// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import Koa from 'koa'
import { once } from 'events'
import { Writable } from 'stream'
import { defineConfig } from './config'
import { createWriteStream, renameSync, statSync } from 'fs'
import * as util from 'util'
import _ from 'lodash'
import { createFileWithPath, ensureParentFolder, statWithTimeout } from './util-files'
import { getCurrentUsername } from './auth'
import { DAY, makeNetMatcher, tryJson, Dict, Falsy, CFG, strinsert, repeat, formatTimestamp, HTTP_NOT_FOUND, HTTP_TEMPORARY_REDIRECT_KEEP_METHOD } from './misc'
import { urlToNode } from './vfs'
import { basename, extname } from 'path'
import yazl from 'yazl'
import { pipeline } from 'stream/promises'
import { open, rm, unlink, utimes } from 'fs/promises'
import events from './events'
import { app } from './index'
import { logGui } from './serveGuiFiles'
import glob from 'fast-glob'

const RECENT_LOG_LIMIT = 100
const recentLogLines: Record<string, string[]> = {}

class Logger {
    stream?: Writable
    last?: Date
    path: string = ''

    constructor(readonly name: string){
    }

    async setPath(path: string) {
        this.path = path
        this.stream?.end()
        this.last = undefined
        if (!path) {
            recentLogLines[this.name] = []
            return this.stream = undefined
        }
        try {
            const stats = await statWithTimeout(path)
            this.last = stats.mtime
            recentLogLines[this.name] = await readRecentLogLines(path, stats.size)
        }
        catch {
            recentLogLines[this.name] = []
            if (await ensureParentFolder(path) === false)
                console.log("Cannot create folder for", path)
        }
        this.reopen()
    }

    reopen() {
        const {path} = this
        const s = this.stream = createFileWithPath(path, { flags: 'a' })
        s?.on('error', e => {
            if (this.stream === s) // a late error from an old stream must not detach its replacement
                this.stream = undefined
            console.error("Cannot write log file", path, String(e))
        })
        return s
    }
}

// we'll have names same as config keys. These are used also by the get_log api.
const accessLogger = new Logger(CFG.log)
const accessErrorLog = new Logger(CFG.error_log)
export const loggers = [accessLogger, accessErrorLog]

export function getRecentLogLines(files: string[], limit: number) {
    return limit ? _.sortBy(files.flatMap(file => recentLogLines[file] || []), logLineTime).slice(-limit) : []
}

async function readRecentLogLines(path: string, size: number) {
    const file = await open(path, 'r')
    const chunks: Buffer[] = []
    let position = size
    let newlines = 0
    try {
        while (position && newlines <= RECENT_LOG_LIMIT) {
            const length = Math.min(64 * 1024, position)
            position -= length
            const chunk = Buffer.allocUnsafe(length)
            const { bytesRead } = await file.read(chunk, 0, length, position)
            const read = chunk.subarray(0, bytesRead)
            chunks.unshift(read)
            for (const byte of read)
                if (byte === 10) ++newlines
        }
    }
    finally { await file.close() }
    const lines = Buffer.concat(chunks).toString().split('\n')
    if (position)
        lines.shift() // discard the partial line at the start of the bounded read
    return lines.filter(Boolean).slice(-RECENT_LOG_LIMIT)
}

function logLineTime(line: string) {
    const [, date, time] = /\[(.{11}):(.{14})]/.exec(line) || []
    return Number(new Date(`${date} ${time}`)) || 0
}

defineConfig(accessLogger.name, 'logs/access.log').sub(path => {
    console.debug('Access log file: ' + (path || 'disabled'))
    accessLogger.setPath(path)
})

const errorLogFile = defineConfig(accessErrorLog.name, 'logs/access-error.log')
errorLogFile.sub(path => {
    console.debug('Access error log: ' + (path || 'disabled'))
    accessErrorLog.setPath(path)
})

const logRotation = defineConfig(CFG.log_rotation, 'weekly')
const dontLogNet = defineConfig(CFG.dont_log_net, '127.0.0.1|::1', v => makeNetMatcher(v))
const logUA = defineConfig(CFG.log_ua, false)
const logSpam = defineConfig(CFG.log_spam, false)
const logSpamRegex = defineConfig(CFG.log_spam_regex, /wlwmanifest.xml$|\.(php|asp)$|cgi|robots.txt$|(?:^|[/\\]|%5[cC])(?:\.|%2[eE]){2}(?:$|[/\\]|%5[cC])/.source, v => v ? new RegExp(v) : null)
const logHost = defineConfig(CFG.log_host, false)

const debounce = _.debounce(cb => cb(), 1000) // with this technique, i'll be able to debounce some code respecting the references in its closure

export const logMw: Koa.Middleware = async (ctx, next) => {
    const reqStart = new Date() // request start
    const userAtStart = getCurrentUsername(ctx)
    // do it now so it's available for returning plugins
    ctx.state.completed = Promise.race([ once(ctx.res, 'finish'), once(ctx.res, 'close') ])
    await next()
    if (!ctx.state.dontLog) // with Finder's webdav spam, it's best to not report even in console
        console.debug(ctx.status, ctx.method, ctx.originalUrl, ctx.isAborted() ? '(aborted)' : '')
    if (!logSpam.get()
        && (ctx.querystring.includes('{.exec|') // v2's bug
            // requests generated by security scanners, other bots, and macos' finder
            || logSpamRegex.compiled()?.test(ctx.path)
                && (ctx.status === HTTP_NOT_FOUND
                    || ctx.status === HTTP_TEMPORARY_REDIRECT_KEEP_METHOD && !await urlToNode(ctx.path, ctx)))) {
        events.emit('spam', ctx)
        return
    }
    if (ctx.isAborted())
        ctx.logExtra({ aborted: true })
    // don't await, as we don't want to hold the middlewares chain
    ctx.state.completed.then(() => {
        if (ctx.state.dontLog || ctx.state.considerAsGui && !logGui.get()) return
        if (dontLogNet.compiled()(ctx.ip)) return
        const isError = ctx.status >= 400
        const logger = isError && accessErrorLog || accessLogger
        let { stream, last, path } = logger
        if (!stream) return
        if (events.emit('beforeLog', { ctx })?.isDefaultPrevented()) return
        const rotate = logRotation.get()?.[0]
        const reqEnd = logger.last = new Date()
        if (rotate && last) { // rotation enabled and a file exists?
            const passed = Number(reqEnd) - Number(last)
                - 3600_000 // be pessimistic and count a possible DST change
            const t = reqEnd
            if (rotate === 'm' && (passed >= 31 * DAY || t.getMonth() !== last.getMonth())
                || rotate === 'd' && (passed >= DAY || t.getDate() !== last.getDate()) // checking passed will solve the case when the day of the month is the same but a month has passed
                || rotate === 'w' && (passed >= 7 * DAY || t.getDay() < last.getDay())) {
                stream.end()
                const suffix = '-' + last.getFullYear() + '-' + doubleDigit(last.getMonth() + 1) + '-' + doubleDigit(last.getDate())
                const newPath = strinsert(path, path.length - extname(path).length, suffix)
                try { // other logging requests shouldn't happen while we are renaming. Since this is very infrequent we can tolerate solving this by making it sync.
                    renameSync(path, newPath)
                    void zipLogFile(newPath, last).catch(console.error)
                }
                catch(e: any) {  // ok, rename failed, but this doesn't mean we ain't gonna log
                    console.error(e.message || String(e))
                }
                stream = logger.reopen() // keep variable updated
                if (!stream) return
            }
        }
        const format = '%s - %s [%s] "%s %s HTTP/%s" %d %s %s\n' // Apache's Common Log Format
        const a = reqEnd.toString().split(' ') // like nginx, our default log contains the time of log writing
        const date = `${a[2]}/${a[1]}/${a[3]}:${a[4]} ${a[5]?.slice(3)}`
        const user = getCurrentUsername(ctx) || userAtStart
        const length = ctx.state.length ?? ctx.length
        const uri = ctx.state.safeUrl
        const duration = (Number(reqEnd) - Number(reqStart)) / 1000
        // HEAD sends no content, and an error (like exceeding max_downloads) sends its page instead of the file
        const isDownload = ctx.state.vfsNode && ctx.method !== 'HEAD' && ctx.status < 400
        ctx.logExtra(isDownload && {
            speed: Math.round(length / duration),
            ...ctx.state.includesLastByte && ctx.res.finished && { dl: 1 }
        } || ctx.state.uploadSize !== undefined && {
            ul: ctx.state.uploads,
            size: ctx.state.uploadSize,
            speed: Math.round(ctx.state.uploadSize / duration),
        })
        if (ctx.state.geoCountry)
            ctx.logExtra({ country: ctx.state.geoCountry })
        if (logUA.get())
            ctx.logExtra({ ua: ctx.get('user-agent') || undefined })
        if (logHost.get())
            ctx.logExtra({ host: ctx.get('host') || undefined })
        const extra = ctx.state.logExtra
        if (events.anyListener(logger.name)) // small optimization: this event can happen often, while most times there's no listener, and the parameters object is constructed pointlessly. A benchmark measured it 20% faster (just the line), while maybe it was not necessary.
            events.emit(logger.name, { ctx, length, user, ts: reqEnd, uri, extra })
        debounce(() => // once in a while we check if the file is still good (not deleted, etc), or we'll reopen it
            statWithTimeout(logger.path).catch(() => logger.reopen())) // async = smoother but we may lose some entries
        const line = util.format(format,
            ctx.ip,
            user || '-',
            date,
            ctx.method,
            uri,
            ctx.req.httpVersion,
            ctx.status,
            length?.toString() ?? '-',
            _.isEmpty(extra) ? '' : JSON.stringify(JSON.stringify(extra)), // jsonize twice, as we need a field enclosed by double-quotes
        )
        stream!.write(line)
        const recent = recentLogLines[logger.name] ||= []
        recent.push(line)
        if (recent.length > RECENT_LOG_LIMIT)
            recent.shift()
    }).catch(e => console.error('log completion:', e.message || String(e)))
}

declare module "koa" {
    interface BaseContext {
        logExtra(o: Falsy | Dict<any>, params?: Dict<any>): void
    }
    interface DefaultState {
        dontLog?: boolean // don't log this request
        logExtra?: object
        completed?: Promise<unknown>
        spam?: boolean // this request was marked as spam
        considerAsGui?: boolean
    }
}

events.once('app', () => { // wait for app to be set
    app.context.logExtra = function(anything, params) { // no => as we need 'this'
        _.merge((this as any).state, { logExtra: { ...anything, params } }) // params will be considered as parameters of the API
    }
})

export async function zipLogFile(path: string, touch: Date) {
    const zipPath = path + '.zip'
    try {
        const zip = new yazl.ZipFile()
        const output = createWriteStream(zipPath)
        zip.addFile(path, basename(path))
        zip.end()
        await pipeline(zip.outputStream, output)
    }
    catch (e) {
        await rm(zipPath, { force: true }).catch(() => {})
        throw e
    }
    await utimes(zipPath, touch, touch).catch(console.error)
    await events.emitAsync('logRotated', { path, zipPath })
    await unlink(path).catch(console.error)
}

function doubleDigit(n: number) {
    return n > 9 ? n : '0'+n
}

export async function getRotatedFiles() {
    return Object.fromEntries(await Promise.all(loggers.map(async x => {
        const mask = strinsert(x.path, x.path.length - extname(x.path).length, '-2*') // including 2, initial digit of the year, will only take rotated files and not "-error"
        const list = await Promise.all(['', '.zip'].map(async postfix => // before 3.2 rotated logs were not zipped, and even today there's a very small (negligible) chance that the zipping fails
            (await glob(mask + postfix, { stats: true }))
                .map(x => ({ path: x.path, size: x.stats?.size }))
        ))
        return [x.name, list.flat()]
    })))
}

// dump console.error to file
let debugLogFile = createWriteStream('debug.log', { flags: 'a' })
debugLogFile.once('open', () => {
    const was = console.error
    console.error = function(...args: any[]) {
        was.apply(this, args)
        args = args.map(x => typeof x === 'string' ? x : (tryJson(x) ?? String(x)))
        debugLogFile.write(formatTimestamp(new Date) + ' - ' + args.join(' ') + '\n')
    }
    // limit log size
    const LIMIT = 1_000_000
    const { path } = debugLogFile
    repeat(DAY, () => { // do it sync, to avoid overlapping
        if (statSync(path).size < LIMIT) return // no need
        renameSync(path, 'old-' + path)
        debugLogFile = createWriteStream(path) // new file
    })
}).on('error', () => console.log("Cannot create debug.log"))
