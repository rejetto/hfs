// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { ApiError, ApiHandlers } from './apiMiddleware'
import { get_file_list } from './api.get_file_list'
import { authApis } from './api.auth'
import { extractionApis } from './extract'
import events from './events'
import Koa from 'koa'
import { isValidFileName } from './util-files'
import {
    HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_FAILED_DEPENDENCY, HTTP_FORBIDDEN, HTTP_METHOD_NOT_ALLOWED,
    HTTP_NOT_FOUND, HTTP_SERVER_ERROR, HTTP_UNAUTHORIZED
} from './const'
import {
    getVirtualName, hasPermission, isRoot, isSameFilePath, nodeIsFolder, nodeStats,
    simpleWhoToError, statusCodeForMissingPerm, urlToNode, VfsNode, VfsNodeWithPath, walkNode
} from './vfs'
import fs from 'fs'
import { mkdir, rename, copyFile, unlink } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { getUploadMeta, keepUploadAlive, isUploading, saveUploadMeta, setUploadApproved, whileUploadMetaPending } from './upload'
import { getNodeMime, isActiveContentMime } from './serveFile'
import { apiAssertTypes, CFG, join as joinVfs, prepareFileAttrChange, pathDecode, pathEncode, Who, WHO_ADMIN } from './misc'
import { deleteUploadOwner, moveUploadOwner, setUploadOwner } from './uploadOwners'
import { defineConfig, getConfig } from './config'
import { moveCommentFor, setCommentFor } from './comments'
import { SendListReadable } from './SendList'
import { ctxAdminAccess } from './adminApis'
import _ from 'lodash'
import { getWebdavLockTarget, isWebdavLocked, releaseWebdavLock } from './webdav'
import { invalidateDirectoryCache } from './directoryCache'
import { getAdminPlugins } from './api.plugins'

const partialFolderSize = new Map<string, { bytes: number, files: number, folders: number }>()
const showUploader = defineConfig<Who>(CFG.show_uploader, WHO_ADMIN)

export const frontEndApis: ApiHandlers = {
    get_file_list,
    keep_upload_alive: keepUploadAlive,
    ...authApis,
    ...extractionApis,
    get_admin_plugins: getAdminPlugins,

    get_notifications({ channel }, ctx) {
        apiAssertTypes({ string: { channel } })
        const list = new SendListReadable()
        list.ready() // on chrome109 EventSource doesn't emit 'open' until something is sent
        // channel names are literal: events.multi would split spaces into subscriptions to unrelated internal events
        ctx.res.once('close', events.on(NOTIFICATION_PREFIX + channel, (name, data) => {
            list.custom(name, data)
        }, { warnAfter: 10_000 })) // many clients may share a channel (eg: chat)
        return list
    },

    async get_file_details({ uris }, ctx) {
        if (!Array.isArray(uris) || typeof uris[0] !== 'string')
            return new ApiError(HTTP_BAD_REQUEST, 'bad uris')
        const isAdmin = ctxAdminAccess(ctx)
        return {
            details: simpleWhoToError(showUploader.get(), ctx) ? [] // return early because at the moment we only have the uploader
                : await Promise.all(uris.map(async (uri: any) => {
                    if (typeof uri !== 'string')
                        return false // false means error
                    const node = await urlToNode(uri, ctx)
                    if (!node || !hasPermission(node, 'can_see', ctx))
                        return false
                    let upload = node.source && await getUploadMeta(node.source).catch(() => undefined)
                    if (!upload) return
                    if (!isAdmin)
                        upload = _.omit(upload, 'ip')
                    return { upload, activeContent: isAdmin && isActiveContentMime(getNodeMime(node, ctx)) }
                }))
        }
    },

    async set_upload_approved({ uri, approved }, ctx) {
        apiAssertTypes({ string: { uri }, boolean: { approved } })
        if (!ctxAdminAccess(ctx))
            return new ApiError(HTTP_UNAUTHORIZED)
        const node = await urlToNode(uri, ctx)
        if (!node?.source)
            return new ApiError(HTTP_NOT_FOUND)
        if (!isActiveContentMime(getNodeMime(node, ctx)))
            return new ApiError(HTTP_BAD_REQUEST)
        return await setUploadApproved(node.source, approved) ? {} : new ApiError(HTTP_FAILED_DEPENDENCY)
    },

    async create_folder({ uri, name }, ctx) {
        apiAssertTypes({ string: { uri, name } })
        try { ctx.logExtra(null, { name, target: pathDecode(uri) }) }
        catch { return new ApiError(HTTP_BAD_REQUEST) }
        if (!name || !isValidFileName(name))
            return new ApiError(HTTP_BAD_REQUEST, 'bad name')
        const parentNode = await urlToNode(uri, ctx)
        if (!parentNode)
            return new ApiError(HTTP_NOT_FOUND, 'parent not found')
        const err = statusCodeForMissingPerm(parentNode, 'can_upload', ctx)
        if (err)
            return new ApiError(err)
        if (!parentNode.source)
            return new ApiError(HTTP_BAD_REQUEST)
        const dest = join(parentNode.source, name)
        const destUri = joinVfs(parentNode.vfsPath, pathEncode(getVirtualName(name, parentNode, dest)))
        if (isWebdavLocked(await getWebdavLockTarget(destUri, dest), ctx))
            return new ApiError(ctx.status)
        try {
            await mkdir(dest)
            invalidateDirectoryCache(dest)
            await setUploadOwner(destUri, ctx, dest)
            return {}
        }
        catch(e:any) {
            return new ApiError(e.code === 'EEXIST' ? HTTP_CONFLICT : HTTP_BAD_REQUEST, e)
        }
    },

    // dest is not encoded
    async rename({ uri, dest }, ctx) {
        apiAssertTypes({ string: { uri, dest } })
        try { ctx.logExtra(null, { target: pathDecode(uri), destination: dest }) }
        catch { return new ApiError(HTTP_BAD_REQUEST) }
        const node = await urlToNode(uri, ctx)
        if (!node)
            throw new ApiError(HTTP_NOT_FOUND)
        if (isRoot(node) || !isValidFileName(dest))
            return new ApiError(HTTP_FORBIDDEN)
        await requestedRename(node, dest, ctx)
        return {}
    },

    async move_files({ uri_from, uri_to }, ctx) {
        return moveFiles(uri_from, uri_to, ctx)
    },

    async copy_files({ uri_from, uri_to }, ctx) {
        return moveFiles(uri_from, uri_to, ctx, async (srcNode: VfsNode, dest: string) => { // override behavior
            const err = statusCodeForMissingPerm(srcNode, 'can_read', ctx)
            if (err) return err
            const upload = await getUploadMeta(srcNode.source!)
            try {
                return await whileUploadMetaPending(dest, async () => {
                    await copyFile(srcNode.source!, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
                    if (upload && !await saveUploadMeta(dest, upload)) {
                        await unlink(dest)
                        return HTTP_SERVER_ERROR
                    }
                })
            }
            catch(e: any) { return e.code || String(e) }
        })
    },

    async comment({ uri, comment }, ctx) {
        apiAssertTypes({ string: { uri, comment } })
        try { ctx.logExtra(null, { target: pathDecode(uri) }) }
        catch { return new ApiError(HTTP_BAD_REQUEST) }
        const node = await urlToNode(uri, ctx)
        if (!node)
            return new ApiError(HTTP_NOT_FOUND)
        if (!hasPermission(node, 'can_upload', ctx))
            return new ApiError(HTTP_UNAUTHORIZED)
        if (!node.source)
            return new ApiError(HTTP_FAILED_DEPENDENCY)
        // attributes follow symlink targets, whereas descript.ion comments belong to the named entry
        const lockTarget = await getWebdavLockTarget(node.vfsPath, node.source, Boolean(getConfig(CFG.comments_storage)))
        if (isWebdavLocked(lockTarget, ctx))
            return new ApiError(ctx.status)
        if (!await setCommentFor(node.source, comment))
            return new ApiError(HTTP_SERVER_ERROR)
        return {}
    },

    async get_folder_size_partial({ id }) {
        apiAssertTypes({ string: { id } })
        return partialFolderSize.get(id) || new ApiError(HTTP_NOT_FOUND)
    },

    // avoid the get_ prefix so a cross-site navigation cannot start a calculation with a known progress ID (an attacker may give a link with an ID and then read the result)
    async calculate_folder_size({ uri, id }, ctx) {
        apiAssertTypes({ string: { uri }, string_undefined: { id } })
        const folder = await urlToNode(uri, ctx)
        if (!folder)
            return new ApiError(HTTP_NOT_FOUND)
        if (!nodeIsFolder(folder))
            return new ApiError(HTTP_METHOD_NOT_ALLOWED)
        if (statusCodeForMissingPerm(folder, 'can_list', ctx))
            return new ApiError(ctx.status)
        const size = { bytes: 0, files: 0, folders: 0 }
        if (id !== undefined) {
            // overlapping calculations must not overwrite or delete each other's progress
            if (partialFolderSize.has(id)) return new ApiError(HTTP_CONFLICT)
            partialFolderSize.set(id, size)
        }
        try {
            for await (const n of walkNode(folder, { ctx, depth: Infinity })) {
                if (n.isFolder)
                    size.folders++
                else {
                    size.bytes += await nodeStats(n).then(x => x?.size || 0, () => 0)
                    size.files++
                }
            }
            return size
        }
        finally {
            if (id !== undefined) partialFolderSize.delete(id)
        }
    },
}

export function notifyClient(channel: string | Koa.Context, name: string, data: any) {
    if (typeof channel !== 'string')
        channel = String(channel.query.notifications)
    events.emit(NOTIFICATION_PREFIX + channel, name, data)
}

const NOTIFICATION_PREFIX = 'notificationChannel:'

export async function moveFiles(uri_from: any, uri_to: any, ctx: Koa.Context, override?: Function) {
    apiAssertTypes({ array: { uri_from }, string: { uri_to } })
    try { ctx.logExtra(null, { target: uri_from.map(pathDecode), destination: pathDecode(uri_to) }) }
    catch { return new ApiError(HTTP_BAD_REQUEST) }
    const destNode = await urlToNode(uri_to, ctx)
    const err = !destNode ? HTTP_NOT_FOUND
        : !nodeIsFolder(destNode) ? HTTP_METHOD_NOT_ALLOWED
            : statusCodeForMissingPerm(destNode, 'can_upload', ctx)
    if (err)
        return new ApiError(err)
    return {
        errors: await Promise.all(uri_from.map(async (from1: any) => {
            if (typeof from1 !== 'string') return HTTP_BAD_REQUEST
            const srcNode = await urlToNode(from1, ctx)
            const src = srcNode?.source
            if (!src) return HTTP_NOT_FOUND
            if (isUploading(src)) return HTTP_CONFLICT
            const destName = basename(src)
            const dest = join(destNode!.source!, destName)
            const visibleName = getVirtualName(destName, destNode!, dest)
            const destChild = await urlToNode(pathEncode(visibleName), ctx, destNode!, { includeHidden: true })
            if (fs.existsSync(dest) && (!destChild?.source || !await isSameFilePath(destChild.source, dest)))
                return HTTP_FORBIDDEN
            if (destChild && statusCodeForMissingPerm(destChild, 'can_delete', ctx))
                return ctx.status
            const destUri = destChild?.vfsPath || joinVfs(destNode!.vfsPath, pathEncode(visibleName))
            const [destLock, srcLock] = await Promise.all([
                getWebdavLockTarget(destUri, dest),
                !override ? getWebdavLockTarget(srcNode.vfsPath, src) : undefined,
            ])
            if (isWebdavLocked(destLock, ctx, true) || srcLock && isWebdavLocked(srcLock, ctx, true))
                return ctx.status
            if (_.isFunction(override)) {
                try { return await override(srcNode, dest) }
                finally { invalidateDirectoryCache(dest) }
            }
            const denied = statusCodeForMissingPerm(srcNode, 'can_delete', ctx)
            if (denied) return denied
            try {
                const upload = await getUploadMeta(src)
                const moveAttrs = await prepareFileAttrChange(src, dest, srcNode.isFolder)
                let uploadAlreadySaved = false
                await rename(src, dest).catch(async e => {
                    if (e.code !== 'EXDEV') throw e // exdev = different drive
                    await whileUploadMetaPending(dest, async () => {
                        await copyFile(src, dest)
                        if (upload && !await saveUploadMeta(dest, upload)) {
                            await unlink(dest)
                            throw Error("couldn't move upload metadata")
                        }
                        uploadAlreadySaved = Boolean(upload)
                        await unlink(src)
                    })
                })
                invalidateDirectoryCache(src, dest)
                await moveAttrs?.(uploadAlreadySaved)
                await moveUploadOwner(srcNode.vfsPath, destUri, dest)
                await moveCommentFor(src, dest)
                if (srcLock) releaseWebdavLock(srcLock, true)
            }
            catch (e: any) { return e.code || String(e) }
        }))
    }
}

export async function requestedRename(node: VfsNodeWithPath | undefined, newName: string, ctx: Koa.Context) {
    if (!node)
        throw new ApiError(HTTP_NOT_FOUND)
    if (node.source && isUploading(node.source))
        throw new ApiError(HTTP_CONFLICT)
    // requestedRename is exported, so keep disk rename confinement here even when callers pre-validate
    if (!isValidFileName(newName))
        throw new ApiError(HTTP_BAD_REQUEST)
    if (statusCodeForMissingPerm(node, 'can_delete', ctx))
        throw new ApiError(ctx.status)
    const uri = node.vfsPath
    const destSource = !node.name && node.source ? join(dirname(node.source), newName) : undefined
    const virtualDestName = node.name || !node.parent ? newName : getVirtualName(newName, node.parent, destSource)
    const destUri = joinVfs(dirname(uri), pathEncode(virtualDestName))
    const [srcLock, destLock] = await Promise.all([
        getWebdavLockTarget(uri, node.name ? undefined : node.source),
        getWebdavLockTarget(destUri, destSource),
    ])
    if (isWebdavLocked(srcLock, ctx, true) || isWebdavLocked(destLock, ctx, true))
        throw new ApiError(ctx.status)
    if (node.name) { // virtual name = virtual rename
        node.name = newName
        releaseWebdavLock(srcLock, true)
    }
    else {
        if (!node.source)
            throw new ApiError(HTTP_FAILED_DEPENDENCY)
        const destNode = await urlToNode(pathEncode(virtualDestName), ctx, node.parent, { includeHidden: true })
        if (destSource && fs.existsSync(destSource)
        && (!destNode?.source || !await isSameFilePath(destNode.source, destSource)))
            throw new ApiError(HTTP_FORBIDDEN)
        if (destNode && statusCodeForMissingPerm(destNode, 'can_delete', ctx)) // if destination exists, you need delete permission
            throw new ApiError(ctx.status)
        const overwritesAliasedEntry = uri === destUri && destNode?.source
            && !await isSameFilePath(node.source, destNode.source)
        try {
            const moveAttrs = await prepareFileAttrChange(node.source, destSource!, node.isFolder)
            await rename(node.source, destSource!)
            invalidateDirectoryCache(node.source, destSource!)
            await moveAttrs?.()
            // one VFS key cannot preserve ownership while overwriting a different physical alias
            if (overwritesAliasedEntry)
                await deleteUploadOwner(destUri)
            else
                await moveUploadOwner(uri, destUri, destSource!)
            // moving a tree removes every source lock root; destination locks remain in place
            releaseWebdavLock(srcLock, true)
            void moveCommentFor(node.source, destSource!)
            return {}

        }
        catch (e: any) {
            throw new ApiError(HTTP_SERVER_ERROR, e)
        }
    }
}
