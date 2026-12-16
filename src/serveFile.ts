// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import Koa from 'koa'
import { canAccessUnfinishedUpload } from './uploadOwners'
import { close, createReadStream, fstat, open, stat, Stats } from 'fs'
import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_METHOD_NOT_ALLOWED, HTTP_NO_CONTENT, HTTP_NOT_FOUND, HTTP_NOT_MODIFIED,
    HTTP_OK, HTTP_PARTIAL_CONTENT, HTTP_RANGE_NOT_SATISFIABLE, HTTP_TOO_MANY_REQUESTS, MIME_AUTO } from './const'
import { getNodeName, VfsNode } from './vfs'
import mimetypes from 'mime-types'
import { defineConfig } from './config'
import { CFG, Dict, KB, MB, makeMatcher, matches, try_ } from './misc'
import { hasUnlimitedBandwidth } from './throttler'
import _ from 'lodash'
import { basename, extname } from 'path'
import { promisify } from 'util'
import { getConnection, updateConnection } from './connections'
import { getCurrentUsername } from './auth'
import { sendErrorPage } from './errorPages'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import iconv from 'iconv-lite'
import { getUploadMeta, isUploading } from './upload'
import { warnIfUnicodePathError } from './filePathErrors'
import { once } from 'node:events'

const allowedReferer = defineConfig(CFG.allowed_referer, '')
const requireUploadApprovalForActiveContent = defineConfig(CFG.require_upload_approval_for_active_content, true)
const maxDownloads = downloadLimiter(defineConfig(CFG.max_downloads, 0), () => true)
const maxDownloadsPerIp = downloadLimiter(defineConfig(CFG.max_downloads_per_ip, 0), ctx => ctx.ip)
const maxDownloadsPerAccount = downloadLimiter(defineConfig(CFG.max_downloads_per_account, 0), ctx => getCurrentUsername(ctx) || undefined)

function toAsciiEquivalent(s: string) {
    return iconv.encode(iconv.decode(Buffer.from(s), 'utf-8'), 'ascii').toString().replaceAll('?', '')
}

export function forceDownload(ctx: Koa.Context, name: string) {
    disposition(ctx, name, true)
}

export function disposition(ctx: Koa.Context, name: string, forceDownload=false) {
    // override Koa's question-mark fallback for decomposed Unicode filenames on Windows
    ctx.attachment(name, {
        type: forceDownload ? 'attachment' : 'inline',
        fallback: toAsciiEquivalent(name),
    })
}

export async function serveFileNode(ctx: Koa.Context, node: VfsNode) {
    const { source } = node
    const name = getNodeName(node)
    const effectiveMime = getNodeMime(node, ctx, String(ctx.response.get('Content-Type') || ''))
    if (allowedReferer.get()) {
        const ref = try_(() => new URL(ctx.get('referer')||'').host)
        if (ref && ref !== ctx.host // automatically accept if the referer is basically the hosting domain
        && !matches(ref, allowedReferer.get()))
            return ctx.status = HTTP_FORBIDDEN
    }

    ctx.state.vfsNode = node // useful to tell service files from files shared by the user
    const download = 'dl' in ctx.query
    disposition(ctx, name, download)
    if (!download && source && isActiveContentMime(effectiveMime)) {
        if (isUploading(source)
        || requireUploadApprovalForActiveContent.get() && (await getUploadMeta(source))?.approved === false)
            return sendErrorPage(ctx, HTTP_FORBIDDEN)
    }
    // shared files count even when embedded: client headers cannot grant exemptions from limits or logging
    await serveFile(ctx, source||'', effectiveMime)

    await enforceDownloadLimits(ctx)
}

export async function enforceDownloadLimits(ctx: Koa.Context) {
    return await maxDownloadsPerAccount(ctx)
        ?? (await maxDownloads(ctx) || await maxDownloadsPerIp(ctx)) // a configured account limit overrides the global and IP limits
}

const mimeCfg = defineConfig<Dict<string>, (name: string) => string | undefined>(CFG.mime, {}, obj => {
    const matchers = Object.keys(obj).map(k => makeMatcher(k))
    const values = Object.values(obj)
    return (name: string) => values[matchers.findIndex(matcher => matcher(name))]
})

export function resolveFileMime(filePath: string, mime?: string) {
    mime ??= mimeCfg.compiled()(basename(filePath))
    return mime === undefined || mime === MIME_AUTO ? mimetypes.lookup(filePath) || '' : mime
}

export function getNodeMime(node: VfsNode, ctx: Koa.Context, fallbackType='') {
    const name = getNodeName(node)
    const mime = typeof node.mime === 'string' ? node.mime
        : _.find(node.mime, (_val, mask) => matches(name, mask))
    const previousType = ctx.response.get('Content-Type')
    try {
        // use Koa's MIME database so classification and serving resolve aliases identically
        ctx.type = resolveFileMime(node.source || '', mime)
        // attachment falls back to the published name when the response has no MIME type yet
        if (!ctx.response.get('Content-Type'))
            ctx.type = fallbackType || extname(name)
        return ctx.response.get('Content-Type') || ''
    }
    finally {
        // details APIs also call this, so MIME resolution must not change their response headers
        if (previousType !== undefined) ctx.set('Content-Type', previousType)
        else ctx.remove('Content-Type')
    }
}

export function isActiveContentMime(mime: string) {
    // xml documents can embed executable HTML or SVG namespaces
    const type = mime.split(';', 1)[0]?.trim() || ''
    return /^(?:text\/html|(?:application|text)\/xml|[^/\s]+\/[^/\s]*\+xml)$/i.test(type)
}

// after this number of seconds, the browser should check the server to see if there's a newer version of the file
const cacheControlDiskFiles = defineConfig(CFG.cache_control_disk_files, 5)

export async function serveFile(ctx: Koa.Context, filePath:string, mime?:string, cached?: { stats: Stats, content: string | Buffer }) {
    if (!filePath)
        return
    mime = resolveFileMime(filePath, mime)
    if (mime)
        ctx.type = mime
    if (ctx.method === 'OPTIONS') {
        ctx.status = HTTP_NO_CONTENT
        ctx.set({ Allow: 'OPTIONS, GET, HEAD' })
        return
    }
    if (!ctx.state.getOrHead)
        return ctx.status = HTTP_METHOD_NOT_ALLOWED
    try {
        const stats = cached?.stats || await promisify(stat)(filePath) // using fs's function instead of fs/promises, because only the former is supported by pkg
        if (!stats.isFile())
            return ctx.status = HTTP_METHOD_NOT_ALLOWED
        const t = stats.mtime.toUTCString()
        ctx.set('Last-Modified', t)
        ctx.set('Etag', createHash('sha256').update(filePath).update(t).digest('hex'))
        ctx.state.fileSource = filePath
        ctx.state.fileStats = stats
        ctx.status = HTTP_OK
        if (ctx.fresh)
            return ctx.status = HTTP_NOT_MODIFIED
        if (cached)
            return ctx.body = cached.content
        const cc = cacheControlDiskFiles.get()
        if (_.isNumber(cc))
            ctx.set('Cache-Control', `max-age=${cc}`)
        const { size } = stats
        const range = applyRange(ctx, size)
        if (ctx.status >= 400) return // applyRange may have set an error
        // catch open failures before Koa starts sending the response
        if (ctx.state.vfsNode) {
            // larger reads save CPU on long transfers but tie up more memory on throttled connections
            const highWaterMark = ctx.method === 'GET' && ctx.response.length >= MB && hasUnlimitedBandwidth(ctx)
                ? 256 * KB : undefined
            ctx.body = await openAuthorizedReadStream(filePath, await ctx.state.vfsNode.stats || stats, ctx, range || undefined, highWaterMark)
        }
        else {
            const stream = createReadStream(filePath, range || undefined)
            await once(stream, 'open')
            ctx.body = stream
        }
        if (ctx.state.vfsNode)
            monitorAsDownload(ctx, size, range?.start)
    }
    catch (e: any) {
        void warnIfUnicodePathError(e, filePath)
        const status = {
            ENOENT: HTTP_NOT_FOUND,
            ENOTDIR: HTTP_NOT_FOUND,
            EACCES: HTTP_FORBIDDEN,
            EPERM: HTTP_FORBIDDEN,
        }[String(e?.code)]
        if (!status)
            throw e
        // failed opens must not cache the error page as the file's content
        for (const header of ['Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified', 'Cache-Control'])
            ctx.remove(header)
        await sendErrorPage(ctx, e.status === HTTP_NOT_FOUND ? HTTP_NOT_FOUND : status)
    }
}

export function createAuthorizedReadStream(source: string, expected: Stats, ctx: Koa.Context, range?: { start: number, end: number }) {
    return Readable.from((async function* () {
        yield* await openAuthorizedReadStream(source, expected, ctx, range)
    })())
}

async function openAuthorizedReadStream(source: string, expected: Stats, ctx: Koa.Context, range?: { start: number, end: number }, highWaterMark?: number) {
    const fd = await promisify(open)(source, 'r')
    try {
        const stats = await promisify(fstat)(fd)
        // authorization belongs to the opened inode, not a pathname replaced after listing or stat
        if (stats.dev !== expected.dev || stats.ino !== expected.ino
            || !await canAccessUnfinishedUpload({ source, stats }, ctx))
            throw Object.assign(Error("File changed before reading"), { code: 'EACCES', status: HTTP_NOT_FOUND })
        // the stream owns the descriptor, including when a download is aborted
        return createReadStream(source, { ...range, fd, highWaterMark })
    }
    catch (error) {
        await promisify(close)(fd)
        throw error
    }
}

export function monitorAsDownload(ctx: Koa.Context, size?: number, offset?: number) {
    if (!(ctx.body instanceof Readable))
        throw 'incompatible body'
    const conn = getConnection(ctx)
    ctx.body.on('end', () =>
        updateConnection(conn, {}, { opProgress: 1 }) )
    updateConnection(conn, {}, {
        opProgress: 0,
        opTotal: size,
        opOffset: size && offset && (offset / size),
        opRemaining: ctx.response.length,
    })
}

declare module "koa" {
    interface DefaultState {
        opProgress?: number
        opTotal?: number
        opOffset?: number
        opRemaining?: number
        vfsNode?: VfsNode
        includesLastByte?: boolean
        fileSource?: string
        fileStats?: Stats
    }
}

export function applyRange(ctx: Koa.Context, totalSize=ctx.response.length): { start: number, end: number } | void {
    ctx.set('Accept-Ranges', 'bytes')
    const { range } = ctx.request.header
    if (!range || isNaN(totalSize)) {
        ctx.state.includesLastByte = true
        if (!isNaN(totalSize))
            ctx.response.length = totalSize
        return
    }
    const [unit, ranges] = range.split('=')
    if (unit !== 'bytes')
        return badRequest('bad range unit')
    if (ranges?.includes(','))
        return badRequest('multi-range not supported')
    const bytes = ranges?.split('-')
    if (bytes?.length !== 2)
        return badRequest('bad range')
    const max = totalSize - 1
    const [startTxt, endTxt] = bytes
    const start = startTxt ? Number(startTxt) : Math.max(0, totalSize-Number(endTxt)) // a negative start is relative to the end
    const end = (startTxt && endTxt) ? Math.min(max, Number(endTxt)) : max
    if (isNaN(start) || startTxt && endTxt && isNaN(end))
        return badRequest('bad range')
    // we don't support last-bytes without knowing max
    if (isNaN(end) && isNaN(max) || end > max || start > max || start > end) {
        ctx.set('Content-Range', `bytes */${totalSize}`)
        return badRequest('Requested Range Not Satisfiable', HTTP_RANGE_NOT_SATISFIABLE)
    }
    ctx.state.includesLastByte = end === max
    ctx.status = HTTP_PARTIAL_CONTENT
    ctx.set('Content-Range', `bytes ${start}-${isNaN(end) ? '' : end}/${isNaN(totalSize) ? '*' : totalSize}`)
    ctx.response.length = end - start + 1
    return { start, end }

    function badRequest(message: string, status=HTTP_BAD_REQUEST) {
        ctx.status = status
        ctx.body = message
    }
}

function downloadLimiter<T>(configMax: { get: () => number | undefined }, cbKey: (ctx: Koa.Context) => T | undefined) {
    const map = new Map<T, number>()
    return (ctx: Koa.Context) => {
        if (!ctx.body || ctx.state.considerAsGui || ctx.isAborted()) return // !body = no file sent, cache hit
        const k = cbKey(ctx)
        if (k === undefined) return // undefined = skip limit
        const max = configMax.get()
        const now = map.get(k) || 0
        if (max && now >= max) {
            ctx.set('retry-after', '60')
            return sendErrorPage(ctx, HTTP_TOO_MANY_REQUESTS)
                .then(() => true) // true = limit exceeded
        }
        map.set(k, now + 1)
        ctx.req.on('close', () => {
            const n = map.get(k)!
            if (n > 1)
                map.set(k, n - 1)
            else
                map.delete(k)
        })
        return false // limit is enforced but passed
    }
}
