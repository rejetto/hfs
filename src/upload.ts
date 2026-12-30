import { applyParentToChild, getChildBySource, getNodeByName, getVirtualName, normalizeFilename, statusCodeForMissingPerm, VfsNodeWithPath } from './vfs'
import Koa from 'koa'
import { ApiError } from './apiMiddleware'
import {
    HTTP_CONFLICT, HTTP_FOOL, HTTP_INSUFFICIENT_STORAGE, HTTP_RANGE_NOT_SATISFIABLE, HTTP_NO_CONTENT, HTTP_SERVER_ERROR,
    HTTP_PRECONDITION_FAILED, HTTP_LENGTH_REQUIRED, HTTP_NOT_FOUND, HTTP_FORBIDDEN, MTIME_CHECK, UPLOAD_TEMP_PREFIX,
    UPLOAD_KEEP_ALIVE_SECONDS,
} from './const'
import { basename, dirname, extname, join, posix, resolve, toNamespacedPath } from 'path'
import fs from 'fs'
import {
    isValidFileName, loadFileAttr, pendingPromise, storeFileAttr, try_, createStreamLimiter, pathEncode,
    CFG, enforceFinal, fsPath, prepareFileAttrChange, resolveDiskNameWithTimeout, Timeout, waitFor, apiAssertTypes,
} from './misc'
import { defineConfig } from './config'
import { getDiskSpaceSync } from './util-os'
import { disconnect, updateConnection, updateConnectionForCtx } from './connections'
import { roundSpeed } from './throttler'
import { getCurrentUsername } from './auth'
import { setCommentFor } from './comments'
import _ from 'lodash'
import events from './events'
import { rm, rename, utimes } from 'fs/promises'
import { expiringCache } from './expiringCache'
import { onProcessExit, quitting } from './first'
import { deleteUploadOwner, getSessionId, isUnfinishedUploadOwner, registerActiveUpload, setUploadOwner } from './uploadOwners'
import { getWebdavLockTarget, isWebdavLocked } from './webdav'
import { ctxAdminAccess } from './adminApis'
import { ATTR_UPLOADER, renameWithFileAttr } from './fileAttr'
import { invalidateDirectoryCache } from './directoryCache'

export const deleteUnfinishedUploadsAfter = defineConfig<undefined|number>(CFG.delete_unfinished_uploads_after, 86_400)
export const minAvailableMb = defineConfig(CFG.min_available_mb, 100)
export const dontOverwriteUploading = defineConfig(CFG.dont_overwrite_uploading, true)

const waitingToBeDeleted = new Map<string, {
    path: string,
    timeout: Timeout, // pending action
    expires: number, // when
    mtime?: any
    upload: UploadRetention
    tempUri: string
}>()

function fileIdentity(path: string) {
    const stats = try_(() => fs.statSync(path, { bigint: true }))
    return stats && `${stats.dev}:${stats.ino}` // use inode to not be fooled by case-insensitive file systems
}

function cancelDeletion(path: string) {
    const key = fileIdentity(path)
    const pending = key && waitingToBeDeleted.get(key)
    if (!pending) return
    clearTimeout(pending.timeout)
    waitingToBeDeleted.delete(key)
}
onProcessExit(() => {
    if (!waitingToBeDeleted.size) return
    console.log("Removing unfinished uploads")
    for (const [identity, { path }] of waitingToBeDeleted)
        try { if (fileIdentity(path) === identity) fs.rmSync(path, { force: true }) }
        catch {}
})


export interface UploadMeta {
    username?: string
    ip?: string
    approved?: boolean
    completed?: boolean
}

export function getUploadMeta(path: string): Promise<UploadMeta | undefined> {
    return loadFileAttr(path, ATTR_UPLOADER)
}

export function saveUploadMeta(path: string, meta: UploadMeta) {
    return storeFileAttr(path, ATTR_UPLOADER, meta)
}

export async function publishUpload(temp: string, target: string, meta: UploadMeta) {
    await renameWithFileAttr(temp, target, ATTR_UPLOADER, meta)
    invalidateDirectoryCache(temp, target)
}

export async function setUploadApproved(path: string, approved: boolean) {
    const meta = await getUploadMeta(path)
    return Boolean(meta && await saveUploadMeta(path, { ...meta, approved }))
}

function fillUploadMeta(path: string, ctx: Koa.Context, completed=false) {
    return saveUploadMeta(path, {
        username: getCurrentUsername(ctx) || undefined,
        ip: ctx.ip,
        approved: Boolean(ctxAdminAccess(ctx)),
        completed,
    })
}

export function getUploadTempFor(fullPath: string) {
    return fsPath(join(dirname(fullPath), UPLOAD_TEMP_PREFIX + basename(fullPath).slice(-200)))
}

const diskSpaceCache = expiringCache<ReturnType<typeof getDiskSpaceSync>>(3_000) // invalidate shortly
interface UploadRetention {
    ctx: Koa.Context
    keepAliveUntil: number
    identity?: string
}

const uploadingFiles = new Map<string, UploadRetention & { size: number, got: number }>()
const uploadMetaPending = new Set<string>()

export async function keepUploadAlive({ id }: { id: string }, ctx: Koa.Context) {
    apiAssertTypes({ string: { id } })
    const pending = Array.from(waitingToBeDeleted.values()).find(x => x.upload.ctx.query.id === id)
    const upload = pending?.upload || Array.from(uploadingFiles.values()).find(x => x.ctx.query.id === id)
    if (!upload || !id)
        return new ApiError(HTTP_NOT_FOUND)
    // a matching upload id must not protect a replacement file at the same path
    const identity = fileIdentity(pending?.path || upload.ctx.state.uploadDestinationPath!)
    if (!identity || upload.identity && upload.identity !== identity
        || pending && waitingToBeDeleted.get(identity) !== pending)
        return new ApiError(HTTP_NOT_FOUND)
    const username = getCurrentUsername(upload.ctx)
    const sessionId = upload.ctx.session?.sessionId
    if (!(username ? username === getCurrentUsername(ctx) : sessionId && sessionId === ctx.session?.sessionId))
        return new ApiError(HTTP_FORBIDDEN)
    upload.identity = identity
    // allow a full renewal interval of margin before cleanup
    upload.keepAliveUntil = Date.now() + UPLOAD_KEEP_ALIVE_SECONDS * 2 * 1000
    if (pending) {
        pending.expires = Math.max(pending.expires, upload.keepAliveUntil)
        await setUploadOwner(pending.tempUri, upload.ctx, pending.path, pending.expires)
    }
    return { keepAlive: _.isNumber(deleteUnfinishedUploadsAfter.get()) }
}

export function isUploading(path: string) {
    const key = normalizeFilename(fsPath(path))
    return basename(path).startsWith(UPLOAD_TEMP_PREFIX)
        || uploadingFiles.has(key)
        || uploadingFiles.has(normalizeFilename(getUploadTempFor(path))) // active uploads are keyed by their temporary file
        || uploadMetaPending.has(key)
}

export async function whileUploadMetaPending<T>(path: string, cb: () => Promise<T>) {
    const key = normalizeFilename(fsPath(path))
    uploadMetaPending.add(key)
    try { return await cb() }
    finally { uploadMetaPending.delete(key) }
}

export const supportsUploadCommitCheck = true

export async function uploadWriter(base: VfsNodeWithPath, baseUri: string, filename: string, ctx: Koa.Context,
    beforeCommit?: (tempName: string, destination: string) => Promise<void>) {
    if (!filename || !isValidFileName(filename) || !filename)
        return fail(HTTP_FOOL)
    if (statusCodeForMissingPerm(base, 'can_upload', ctx))
        return fail()
    // a replacement must carry the same metadata key as the file opened through the VFS
    filename = await resolveDiskNameWithTimeout(base.source!, filename)
    const fullPath = fsPath(join(base.source!, filename))
    const tempName = getUploadTempFor(fullPath)
    const vfsUri = enforceFinal('/', base.vfsPath || baseUri) + pathEncode(getVirtualName(filename, base, fullPath))
    const target = await getWebdavLockTarget(vfsUri, fullPath)
    if (ctx.isAborted()) return
    if (isWebdavLocked(target, ctx))
        return fail()
    // keep the reservation and stream setup synchronous once the target has been resolved
    const uploadKey = normalizeFilename(tempName)
    const already = uploadingFiles.get(uploadKey) // this can be checked so early because this function is sync
    if (already) { // if it's the same client, we tell to retry later
        const username = getCurrentUsername(ctx)
        const own = username && username === getCurrentUsername(already.ctx)
            || ctx.session?.sessionId && ctx.session.sessionId === already.ctx.session?.sessionId
        return !ctxAdminAccess(ctx) && !own ? fail(HTTP_NOT_FOUND)
            : fail(HTTP_CONFLICT, ctx.query.id && ctx.query.id === already.ctx.query.id ? 'retry' : 'already uploading')
    }
    const dir = dirname(fullPath)
    if (!getCurrentUsername(ctx))
        getSessionId(ctx)
    // enforce minAvailableMb
    const min = minAvailableMb.get() * (1 << 20)
    const {simulate} = ctx.query // `simulate` is used to get the same error but with an empty body, so that the request is processed quickly
    const contentLength = Number(simulate ?? ctx.headers["content-length"]
        ?? ctx.headers['x-expected-entity-length']) // some webdav clients send this; it's not equivalent to content-length, but can get the job done in some cases
    const isPartial = ctx.query.partial !== undefined // while the presence of "partial" conveys that the upload is split...
    const stillToWrite = Math.max(contentLength, Number(ctx.query.partial) || 0) // ...the number is used to tell how much space we need (fullSize - offset)
    if (isNaN(stillToWrite)) {
        if (min)
            return fail(HTTP_LENGTH_REQUIRED)
    }
    else if (!hasUploadSpace(base, stillToWrite))
        return fail(HTTP_INSUFFICIENT_STORAGE)
    // optionally 'skip'
    if (ctx.query.existing === 'skip' && fs.existsSync(fullPath))
        return fail(HTTP_CONFLICT, 'exists')
    let overwriteRequestedButForbidden = false
    const mtime = Number(ctx.query.mtime) || 0
    try {
        const createdFolders = createUploadFolders()
        // use temporary name while uploading
        const tempVirtualName = getVirtualName(basename(tempName), base, tempName)
        const tempOwnerUri = enforceFinal('/', base.vfsPath || baseUri)
            + pathEncode(tempVirtualName)
        if (fs.existsSync(tempName)) {
            let tempOriginal = getChildBySource(base, tempName) // retain restrictions of an explicit VFS child using this source
            const identity = !tempOriginal && fileIdentity(tempName) // different paths may be aliases of the same file
            if (identity)
                tempOriginal = base.children?.find(x => x.source && fileIdentity(x.source) === identity)
            const tempNode = applyParentToChild(
                tempOriginal || { source: tempName, original: undefined, isFolder: fs.statSync(tempName).isDirectory() }, // file-only masks need the type before permission evaluation
                base, tempVirtualName)
            const own = isUnfinishedUploadOwner(tempNode, ctx)
            if (!ctxAdminAccess(ctx) && !own)
                return fail(HTTP_NOT_FOUND)
            if (own)
                tempNode.can_delete = true // allow continuation through the normal permission check, including plugin vetoes
            if (statusCodeForMissingPerm(tempNode, 'can_delete', ctx))
                return fail()
        }
        // try to catch errors early (sync): this is avoiding on chrome139 when uploading a big file (1GB) to get miss the error code and have to make a `simulate`
        try { fs.accessSync(tempName, fs.constants.W_OK) }
        catch {
            fs.closeSync(fs.openSync(tempName, 'w'))
            fs.unlinkSync(tempName)
        }
        const stats = try_(() => fs.statSync(tempName))
        const resumableSize = stats?.size || 0
        // checks for resume feature
        const par = String(ctx.query.resume || '')
        const resume = parseInt(par) || 0
        const strictResume = par.at(-1) === '!'
        if (resume > resumableSize || resume < 0)
            return fail(HTTP_RANGE_NOT_SATISFIABLE)
        const resumeInfo = resumableSize && waitingToBeDeleted.get(fileIdentity(tempName)!)
        if (strictResume) // frontend asked to be notified about resumable uploads
            if (resumableSize > resume && (!resumeInfo || resumeInfo.mtime === mtime)) {
                ctx.set('x-size', String(resumableSize))
                if (!resumeInfo) // if unavailable, the client can request hashing
                    ctx.set(MTIME_CHECK, 'not-available')
                return fail(HTTP_PRECONDITION_FAILED)
            }
        if (!resume) {
            cancelDeletion(tempName)
            // a fresh upload must not inherit ownership left by external or shutdown cleanup
            deleteUploadOwner(tempOwnerUri)
            if (stats)
                fs.unlinkSync(tempName)
        }
        const writeStream = createStreamLimiter(isNaN(contentLength) ? Infinity : contentLength)
        const fullSize = stillToWrite + resume
        // allow plugins to mess with the write-stream, because the read-stream can be complicated in case of multipart
        const obj = { ctx, writeStream, fullPath, tempName, resume, fullSize, uri: '' }
        const resEvent = events.emit('uploadStart', obj)
        ctx.state.uploadDestinationPath = tempName
        if (resEvent?.isDefaultPrevented()) return

        cancelDeletion(tempName)
        const fileStream = fs.createWriteStream(tempName, resume ? { flags: 'r+', start: resume } : undefined)
        let releaseActiveOwner: (() => void) | undefined
        fileStream.once('open', fd => { releaseActiveOwner = registerActiveUpload(fs.fstatSync(fd), ctx) })

        let errored = false
        writeStream.on('error', e => {
            errored = true // don't releaseFile, keep the lock until the file is closed and prevent publishing a failed input stream
            console.debug(e)
        })
        writeStream.pipe(fileStream)
        Object.assign(obj, { fileStream })
        trackProgress()
        const tracked: UploadRetention & { got: number, size: number } = { ctx, got: 0, size: stillToWrite, keepAliveUntil: 0 }
        uploadingFiles.set(uploadKey, tracked)
        console.debug('Upload started')
        // the file stream doesn't have an event for data being written, so we use 'data' of its feeder, which happens before, so we postpone a bit, trying to have a fresher number
        writeStream.on('data', () => setTimeout(() => tracked.got = bytesGot()))

        const lockMiddleware = pendingPromise<string>() // expose outside, to let know when all operations stopped
        fileStream.on('error', (e: any) => {
            console.warn('File error while uploading', filename, ':', e.message)
            errored = true
            fail(HTTP_SERVER_ERROR, e.code) // don't send e.message as it may contain a disk paths we don't want to leak
        })
        writeStream.once('close', async () => {
            try {
                ctx.state.uploadSize = bytesGot() // in case content-length is not specified
                await new Promise(res => fileStream.close(res)) // this only seems necessary on Windows
                for (const { uri, source } of createdFolders)
                    await setUploadOwner(uri, ctx, source)
                if (simulate)
                    return rm(tempName).catch(() => {})
                // a protected upload must not transfer its metadata or cleanup lease to a replacement file
                if (tracked.identity && fileIdentity(tempName) !== tracked.identity)
                    return
                if (!await fillUploadMeta(tempName, ctx)) {
                    await rm(tempName).catch(() => {})
                    return fail(HTTP_SERVER_ERROR)
                }
                if (errored && !ctx.isAborted()) {
                    await rm(tempName).catch(() => {})
                    return
                }
                if (ctx.isAborted()) { // in the very unlikely case the connection is interrupted between last-byte and here, we still consider it unfinished, as the client had no way to know, and will resume, but it would get an error if we finish the process
                    const sec = quitting ? undefined : deleteUnfinishedUploadsAfter.get() // preserve uploads interrupted by shutdown for resuming
                    await preserveUnfinished(sec)
                    return
                }
                if (isPartial) { // we are supposed to leave the unfinished upload as it is, with its temp name
                    const sec = deleteUnfinishedUploadsAfter.get()
                    await preserveUnfinished(sec)
                    return ctx.status = HTTP_NO_CONTENT // lockMiddleware contains an empty string, so we must take care of the status
                }
                let dest = fullPath // final destination, considering numbering if necessary
                if (dontOverwriteUploading.get() && fs.existsSync(dest) && !await overwriteAnyway()) {
                    if (overwriteRequestedButForbidden) {
                        await rm(tempName).catch(e => console.warn(String(e)))
                        releaseFile()
                        return fail() // status code set by overwriteAnyway
                    }
                    const ext = extname(dest)
                    const base = dest.slice(0, -ext.length || Infinity)
                    let i = 1
                    do dest = `${base} (${i++})${ext}`
                    while (fs.existsSync(dest))
                }
                try {
                    const done = await waitFor( // an antivirus may lock the temp file to scan it
                        async () => {
                            const moveAttrs = await prepareFileAttrChange(tempName, dest, false)
                            await beforeCommit?.(tempName, dest) // delegated editors must recheck authorization and conflicts after writing, including retries; introduced this for the onlyoffice plugin
                            return rename(tempName, dest).then(async () => {
                                await moveAttrs?.()
                                return true
                            }, e => e?.code !== 'EBUSY' && Promise.reject(e))
                        },
                        { timeout: 10_000 })
                    if (!done)
                        throw 'EBUSY'
                    deleteUploadOwner(tempOwnerUri) // the temp URI no longer exists after rename; final ownership is recorded below
                    if (mtime) // so we use it to touch the file
                        await utimes(dest, Date.now() / 1000, mtime / 1000)
                    obj.fullPath = ctx.state.uploadDestinationPath = dest
                    if (!await fillUploadMeta(dest, ctx, true)) {
                        const restoreAttrs = await prepareFileAttrChange(dest, tempName, false)
                        await rename(dest, tempName)
                        await restoreAttrs?.()
                        throw Error("couldn't store upload metadata")
                    }
                    if (ctx.query.comment)
                        void setCommentFor(dest, String(ctx.query.comment))
                    obj.uri = enforceFinal('/', baseUri) + pathEncode(basename(dest))
                    await setUploadOwner(enforceFinal('/', base.vfsPath || baseUri)
                        + pathEncode(getVirtualName(basename(dest), base, dest)), ctx, dest)
                    events.emit('uploadFinished', obj)
                    console.debug("Upload finished", dest)
                    if (resEvent) for (const cb of resEvent)
                        if (_.isFunction(cb))
                            cb(obj)
                }
                catch (err: any) {
                    await fillUploadMeta(tempName, ctx)
                    console.error("Couldn't rename temp to", dest, String(err))
                    fail(HTTP_SERVER_ERROR)
                }
            }
            finally {
                releaseActiveOwner?.()
                releaseFile()
                lockMiddleware.resolve(obj.uri)
            }
        })
        return Object.assign(obj.writeStream, { lockMiddleware })

        async function preserveUnfinished(sec: number | undefined) {
            // acknowledge the pause before aborting, then carry its lease into unfinished-file cleanup
            const expires = _.isNumber(sec) ? Math.max(Date.now() + sec * 1000, tracked.keepAliveUntil) : null
            if (expires !== null)
                delayedDelete(tempName, expires, tempOwnerUri, tracked)
            await setUploadOwner(tempOwnerUri, ctx, tempName, expires)
        }

        function trackProgress() {
            let lastGot = 0
            let lastGotTime = 0
            Object.assign(ctx.state, {
                opTotal: fullSize,
                opOffset: resume / fullSize,
                opProgress: 0,
                opRemaining: fullSize - resume,
            })
            const conn = updateConnectionForCtx(ctx)
            if (!conn) return
            if (writeStream.closed || writeStream.destroyed || writeStream.writableFinished) return
            // tracking
            const h = setInterval(() => {
                const now = Date.now()
                const got = bytesGot()
                const inSpeedKb = roundSpeed((got - lastGot) / (now - lastGotTime))
                lastGot = got
                lastGotTime = now
                updateConnection(conn, { inSpeedKb, got }, {
                    opProgress: (resume + got) / fullSize,
                    opRemaining: Math.max(0, fullSize - resume - got),
                })
            }, 1000)
            const stopTracking = () => clearInterval(h)
            writeStream.once('close', stopTracking)
            writeStream.once('error', stopTracking)
        }

        function bytesGot() {
            return fileStream.bytesWritten + fileStream.writableLength
        }

    }
    catch (e: any) {
        releaseFile()
        return fail(HTTP_SERVER_ERROR, e.code || e.message || String(e))
    }

    function createUploadFolders() {
        const createdFolders: { uri: string, source: string }[] = []
        const firstCreated = !dir.endsWith(':\\') && fs.mkdirSync(dir, { recursive: true })
        if (firstCreated) {
            fillUploadMeta(dir, ctx)
            // recursive mkdir returns the first created directory; existing ancestors must not receive ownership
            const firstCreatedPath = toNamespacedPath(resolve(firstCreated)) // Node 24 mkdir can return a namespace-prefixed Windows path
            let source = resolve(dir)
            let uri = posix.dirname(vfsUri)
            while (true) {
                createdFolders.push({ uri, source })
                // stop before the existing parent: namespaced drive and UNC roots can differ in their trailing separator
                if (toNamespacedPath(source) === firstCreatedPath) break
                source = dirname(source)
                uri = posix.dirname(uri)
            }
        }
        return createdFolders
    }

    async function overwriteAnyway() {
        if (ctx.query.existing !== 'overwrite') return false
        const n = await getNodeByName(getVirtualName(filename, base, fullPath), base)
        if (n && !statusCodeForMissingPerm(n, 'can_delete', ctx)) return true
        overwriteRequestedButForbidden = true
        return false
    }

    function delayedDelete(path: string, expires: number, tempUri: string, upload: UploadRetention) {
        const key = fileIdentity(path)
        if (key === undefined) return
        const identity = key
        clearTimeout(waitingToBeDeleted.get(identity)?.timeout)
        // Node clamps larger delays to 1ms, so long retention is scheduled in chunks
        const timeout = setTimeout(remove, Math.min(expires - Date.now(), 2 ** 31 - 1))
        const entry = { path, mtime, upload, tempUri, expires, timeout }
        waitingToBeDeleted.set(identity, entry)

        function remove() {
            if (waitingToBeDeleted.get(identity) !== entry) return
            // renewals extend expires without replacing the timer; recheck before deleting
            const remaining = entry.expires - Date.now()
            if (remaining > 0) {
                entry.timeout = setTimeout(remove, Math.min(remaining, 2 ** 31 - 1))
                return
            }
            waitingToBeDeleted.delete(identity)
            if (fileIdentity(path) !== identity) return
            try {
                fs.rmSync(path, { force: true })
                deleteUploadOwner(tempUri)
            }
            catch {}
        }
    }

    function releaseFile() {
        uploadingFiles.delete(uploadKey)
    }

    function fail(status=ctx.status, msg?: string) {
        console.debug('Upload failed', status, msg||'')
        ctx.status = status
        if (msg)
            ctx.body = msg
        if (status >= 400 // with other codes Chrome will report ERR_CONNECTION_RESET
        && !ctx.get('x-hfs-wait') // you can disable the following behavior
        && !ctx.req.complete) // if request body is already complete, forcing a disconnect can interfere with follow-up requests on reused sockets.
            setTimeout(() => disconnect(ctx), 200) // don't wait, if the upload is still in progress
    }
}

declare module "koa" {
    interface DefaultState {
        uploadDestinationPath?: string
        uploadSize?: number
    }
}

// shared with extraction so uploads keep reserving the bytes they have yet to write
export function hasUploadSpace(base: VfsNodeWithPath, stillToWrite: number) {
    try {
        // refer to the source of the closest node that actually belongs to the vfs, so that cache is more effective
        let closestVfsNode = base // if base=root, there's no parent and no original
        while (closestVfsNode?.parent && !closestVfsNode.original)
            closestVfsNode = closestVfsNode.parent! // if it's not original, it surely has a parent
        const dirToCheck = closestVfsNode!.source!
        const res = diskSpaceCache.try(dirToCheck, () => getDiskSpaceSync(dirToCheck))
        if (!res) throw 'miss'
        const { free } = res
        if (typeof free !== 'number' || isNaN(free))
            throw JSON.stringify(res)
        const reservedSpace = _.sumBy(Array.from(uploadingFiles.values()), x => x.size - x.got)
        if (stillToWrite > free - (minAvailableMb.get() * (1 << 20) || 0) - reservedSpace)
            return false
    }
    catch (e) { // retain the upload policy when disk information is unavailable
        console.warn("Can't check disk size:", String(e))
    }
    return true
}
