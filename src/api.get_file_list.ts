// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import {
    applyParentToChild, getNodeName, getDefaultFile, hasPermission, masksCouldGivePermission, nodeIsFolder, nodeStats,
    statusCodeForMissingPerm, urlToNode, VfsNode, VfsNodeWithPath, WalkFileOptions, walkNode
} from './vfs'
import { ApiError, ApiHandler } from './apiMiddleware'
import { mapPlugins } from './plugins'
import { apiAssertTypes, asyncGeneratorToArray, callAsPromise, textFinder, WHO_NO_ONE } from './misc'
import { pattern2filter } from './searchPattern'
import { HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND, IS_WINDOWS } from './const'
import Koa from 'koa'
import { getCommentFor, areCommentsEnabled, usingCommentAttributes } from './comments'
import { basename } from 'path'
import { updateConnectionForCtx } from './connections'
import { ctxAdminAccess } from './adminApis'
import { dontOverwriteUploading } from './upload'
import { SendListReadable } from './SendList'
import events from './events'
import { Stats } from 'fs'
import { getPluginSearchFields, preparePluginSearch } from './pluginSearch'
import { readSearchQuery } from './searchQuery'

export interface DirEntry { // common properties are single letter to reduce the payload size
    n: string, // name/path
    s?: number, // size
    m?: Date, // last-modification-time
    c?: Date, // creation-time
    p?: string, // permissions
    comment?: string,
    web?: boolean,
    url?: string,
    target?: string,
    icon?: string | true,
    order?: number
}

export function paramsToFilter({ fileMask, ...query }: any) {
    apiAssertTypes({ string_undefined: { fileMask } })
    const params = readSearchQuery(query)
    const { wild } = params
    const ranges = (['creation', 'mtime', 'size'] as const).map(key => {
        const min = bound(key, 'Min')
        const max = bound(key, 'Max')
        if (min !== undefined && max !== undefined && min > max)
            throw new ApiError(400, `Invalid ${key} range`)
        return { key, min, max }
    }).filter(({ min, max }) => min !== undefined || max !== undefined)
    const filterStats = ranges.length ? (st: Stats | void | null, isFolder: boolean | undefined) => ranges.every(({ key, min, max }) => {
        if (!st || key === 'size' && isFolder) return false
        const value = Number(st[key === 'creation' ? 'birthtime' : key])
        return (min === undefined || value >= min) && (max === undefined || value <= max)
    }) : undefined
    const search = String(params.search || '').toLocaleLowerCase()
    const searchComment = String(params.searchComment || '').toLocaleLowerCase()
    const budget = { elapsed: 0, matches: 0 }
    return {
        depth: search || searchComment || filterStats ? Infinity : 0,
        filterStats,
        filterName: search > '' && (wild === 'no' ? textFinder(search) : pattern2filter(search, budget)),
        fileMask: fileMask > '' && pattern2filter(fileMask, budget),
        filterComment: searchComment > '' && (wild === 'no' ? textFinder(searchComment) : pattern2filter(searchComment, budget))
    }

    function bound(key: 'creation' | 'mtime' | 'size', suffix: 'Min' | 'Max') {
        const raw = params[`${key}${suffix}`]
        if (raw === undefined || raw === '') return
        const value = key === 'size' ? Number(raw) : Date.parse(String(raw))
        if (typeof raw !== 'string' && typeof raw !== 'number' || !Number.isFinite(value)
        || key === 'size' && (value < 0 || !Number.isSafeInteger(value)))
            throw new ApiError(400, `Invalid ${key}${suffix}`)
        return value
    }
}

export const get_file_list: ApiHandler = async ({ uri='/', offset, limit, c, onlyFolders, onlyFiles, admin, cache, ...rest }, ctx) => {
    apiAssertTypes({ string: { uri }})
    const node = await urlToNode(uri, ctx)
    const list = ctx.get('accept') === 'text/event-stream' ? new SendListReadable() : undefined
    if (!node)
        return fail(HTTP_NOT_FOUND)
    admin &&= ctxAdminAccess(ctx) // validate 'admin' flag
    if (await getDefaultFile(node, ctx) || !nodeIsFolder(node)) // for files without permission, the frontend is sent, and the location is the file itself
        // so, we first check if you have a permission problem, to tell frontend to show login, otherwise we fall back to method_not_allowed, as it's proper for files.
        return fail(!admin && statusCodeForMissingPerm(node, 'can_read', ctx) ? undefined : HTTP_METHOD_NOT_ALLOWED)
    if (!admin && statusCodeForMissingPerm(node, 'can_list', ctx))
        return fail()
    offset = Number(offset)
    limit = Number(limit)
    const { filterName, filterComment, filterStats, fileMask, depth } = paramsToFilter(rest)
    const pluginSearch = await preparePluginSearch(rest, ctx)
    const prefetchComments = usingCommentAttributes()
    const attributePaths: WalkFileOptions['attributePaths'] = prefetchComments && !IS_WINDOWS ? new WeakMap() : undefined
    const walker = walkNode(node, {
        ctx: admin ? undefined : ctx, onlyFolders, onlyFiles, depth: pluginSearch.active ? Infinity : depth, useCache: cache !== 'no',
        // post-walk filters can discard most entries before their stats are needed
        prefetchStats: !fileMask && !filterComment, attributePaths,
        filterName: filterName ? name => filterName(basename(name) || name) : undefined,
    })
    const onDirEntryHandlers = mapPlugins((plug, id) => plug.onDirEntry && { id, cb: plug.onDirEntry })
    const can_upload = admin || hasPermission(node, 'can_upload', ctx)
    const can_delete = admin || hasPermission(node, 'can_delete', ctx)
    const fakeChild = await applyParentToChild({ source: 'dummy-file', original: undefined }, node) // used to check permission; simple but can produce false results; 'original' to simulate a non-vfs node
    const can_delete_children = admin || hasPermission(fakeChild, 'can_delete', ctx)
    const can_archive = admin || hasPermission(node, 'can_archive', ctx)
    const can_comment = can_upload && areCommentsEnabled()
    const can_overwrite = can_upload && (can_delete_children || !dontOverwriteUploading.get())
    const comment = node.comment ?? await getCommentFor(node.source)
    const props = { can_archive, can_upload, can_delete, can_delete_children, can_overwrite, can_comment, comment, accept: node.accept, icon: getNodeIcon(node),
        searchFields: getPluginSearchFields(), searchIncomplete: [] as string[] }
    ctx.state.browsing = uri.replace(/\/{2,}/g, '/')
    updateConnectionForCtx(ctx)
    if (!list) {
        const entries = await asyncGeneratorToArray(produceEntries())
        return { ...props, list: entries }
    }
    setTimeout(async () => { // defer production until the stream has been returned and attached to the response
        try {
            list.props(props)
            for await (const entry of produceEntries())
                list.add(entry)
            if (pluginSearch.incomplete.size)
                list.props(props)
            list.close()
        }
        catch (error) {
            // streamed searches must report a rejected pattern and release their directory walker
            const { message, status } = ApiError.from(error)
            list.error(message || status, true)
        }
    })
    return list

    function fail(code=ctx.status) {
        if (!list)
            return new ApiError(code)
        list.error(code, true)
        return list
    }

    async function* produceEntries() {
        const pending: ReturnType<typeof prefetch>[] = []
        let done = false
        try {
            while (!done || pending.length) {
                // overlap disk reads while preserving entry order and sequential plugin hooks
                while (!done && pending.length < 4) {
                    const next = await walker.next()
                    if (next.done) {
                        done = true
                        break
                    }
                    const sub = next.value
                    let name = getNodeName(sub)
                    name = basename(name) || name // on Windows, basename('C:') === ''
                    if (fileMask && !nodeIsFolder(sub) && !await fileMask(name))
                        continue
                    pending.push(prefetch(sub))
                }
                if (!pending.length || ctx.isAborted()) break
                const { sub, comment, matches } = pending.shift()!
                if (matches && !await matches)
                    continue
                const entry = await nodeToDirEntry(ctx, sub, comment)
                if (!entry)
                    continue
                const cbParams = { entry, ctx, listUri: uri, node: sub }
                try {
                    const res = await Promise.all(onDirEntryHandlers.map(({ id, cb }) =>
                        callAsPromise(() => cb(cbParams)).catch(error => { throw { id, error } })))
                    if (res.some(x => x === false))
                        continue
                }
                catch(e: any) {
                    console.warn(`Plugin ${e?.id || '?'} is causing problems on onDirEntry:`, e?.error ?? e)
                }
                if ((await events.emitAsync('dirEntry', cbParams))?.isDefaultPrevented())
                    continue
                if (pluginSearch.active && !await pluginSearch.test(sub))
                    continue
                if (offset) {
                    --offset
                    continue
                }
                if (c === 'no' && entry.c) // allow excluding c for smaller payload
                    entry.c = undefined
                yield entry
                if (limit && !--limit)
                    break
            }
        }
        finally {
            props.searchIncomplete = [...pluginSearch.incomplete]
            await walker.return()
        }

        function prefetch(sub: VfsNodeWithPath) {
            if (!filterComment) {
                prefetchStats(sub)
                if (!prefetchComments || sub.see_without_probing || sub.comment != null)
                    return { sub }
            }
            const checked = attributePaths?.get(sub)
            const target = checked && checked.source === sub.source ? checked.target : undefined
            const comment = getCommentFor(sub.source, sub.parentHasDescriptIon, target)
            // start stats as soon as a comment matches, even if earlier entries are still pending
            const matches = filterComment ? comment.then(async value => {
                const match = await filterComment(value || '')
                if (match)
                    prefetchStats(sub)
                return match
            }) : undefined
            void (matches ?? comment).catch(() => {}) // the consumer may stop before awaiting this entry
            return { sub, comment, matches }
        }

        function prefetchStats(sub: VfsNodeWithPath) {
            if (!sub.see_without_probing && !sub.stats)
                void nodeStats(sub)
        }
    }

    function getNodeIcon(node: VfsNode) {
        return node.icon?.includes('.') || node.icon // send just true when the icon is specific and must be retrieved by the frontend with ?get=icon, otherwise is a SYS_ICONS
    }

    async function nodeToDirEntry(ctx: Koa.Context, node: VfsNodeWithPath, prefetchedComment?: Promise<string | undefined>): Promise<DirEntry | null> {
        const { source, url } = node
        const name = getNodeName(node)
        const isFolder = nodeIsFolder(node)
        try {
            const [web, comment, st] = node.see_without_probing
                ? [undefined, node.comment, undefined] as const
                : await Promise.all([
                    getDefaultFile(node, ctx).then(x => x ? true : undefined),
                    node.comment ?? prefetchedComment ?? getCommentFor(source, node.parentHasDescriptIon),
                    nodeStats(node).catch(e => {
                        if (!isFolder || !node.children?.length) // folders with virtual children, keep them
                            throw e
                    })
                ])
            // compare original timestamps before the payload omits mtime values close to birthtime
            if (filterStats && !filterStats(st, isFolder))
                return null
            // permissions of entries are sent as a difference with permissions of parent
            const pl = node.can_list === WHO_NO_ONE ? 'l'
                : !hasPermission(node, 'can_list', ctx) ? 'L'
                : ''
            // no download here, but maybe inside?
            const pr = node.can_read === WHO_NO_ONE && !(isFolder && filesInsideCould()) ? 'r'
                : !hasPermission(node, 'can_read', ctx) ? 'R'
                : ''
            // for delete, the diff is based on can_delete_children instead of can_delete, because it will produce less data
            const pd = Boolean(can_delete_children) === hasPermission(node, 'can_delete', ctx) ? '' : can_delete_children ? 'd' : 'D'
            const pa = Boolean(can_archive) === hasPermission(node, 'can_archive', ctx) ? '' : can_archive ? 'a' : 'A'
            const pu = !isFolder || Boolean(can_upload) === hasPermission(node, 'can_upload', ctx) ? '' : can_upload ? 'u' : 'U'
            return {
                n: name + (isFolder ? '/' : ''),
                c: st?.birthtime,
                m: !st || Math.abs(st.mtimeMs - st.birthtimeMs) < 1000 ? undefined : st.mtime,
                s: isFolder ? undefined : st?.size,
                p: (pr + pl + pd + pa + pu) || undefined,
                url,
                target: node.target,
                order: node.order,
                comment,
                icon: getNodeIcon(node),
                web,
            }
        }
        catch {
            return null // ignore files with problems
        }

        function filesInsideCould(n: VfsNode=node): boolean | undefined {
            return masksCouldGivePermission(n.masks, 'can_read')
                || n.children?.some(c => c.can_read || filesInsideCould(c)) // we count on the boolean-compliant nature of the permission type here
        }
    }
}
declare module "koa" {
    interface DefaultState {
        browsing?: string // for admin/monitoring
    }
}
