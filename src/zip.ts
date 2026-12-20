// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { getNodeName, hasPermission, nodeIsFolder, nodeIsLink, nodeStats, urlToNode, VfsNode, VfsNodeWithPath, walkNode, statusCodeForMissingPerm } from './vfs'
import Koa from 'koa'
import { CFG, filterMapGenerator, isWindowsDrive, pathDecodeSegments, safeDecodeURIComponent, statWithTimeout, wantArray } from './misc'
import { QuickZipStream } from './QuickZipStream'
import { defineConfig } from './config'
import { basename, dirname } from 'path'
import { applyRange, createAuthorizedReadStream, enforceDownloadLimits, forceDownload, monitorAsDownload } from './serveFile'
import { HTTP_OK, IS_WINDOWS } from './const'
import { paramsToFilter } from './api.get_file_list'
import { getCommentFor } from './comments'
import { decodeUrlList } from './urlList'
import { preparePluginSearch } from './pluginSearch'

// expects 'node' to have had permissions checked by caller
export async function zipStreamFromFolder(node: VfsNodeWithPath, ctx: Koa.Context) {
    const pluginSearch = await preparePluginSearch(ctx.query, ctx)
    const list = decodeUrlList(wantArray(ctx.query.list)[0])
    if (!list && statusCodeForMissingPerm(node, 'can_archive', ctx)) return
    ctx.status = HTTP_OK
    ctx.mime = 'zip'
    // ctx.query.list is undefined | string | string[]
    const name = list?.length === 1 ? safeDecodeURIComponent(basename(list[0]!), '') : getNodeName(node)
    try {
        forceDownload(ctx, (isWindowsDrive(name) ? name[0] : (name || 'archive')) + '.zip')
    }
    catch { return ctx.status = 400 }
    const { filterName, filterComment, filterStats } = paramsToFilter(ctx.query)
    // visit disk folders serially so a slow download cannot queue an entire level of the tree
    const walkOptions = { ctx, requiredPerm: 'can_archive', parallelizeRecursion: false } as const
    const walker = !list ? walkNode(node, walkOptions)
        : (async function*(): AsyncIterableIterator<VfsNode> {
            for await (const uri of list) {
                if (ctx.isAborted()) return
                const subNode = await urlToNode(uri, ctx, node)
                if (!subNode)
                    continue
                if (nodeIsFolder(subNode)) { // a directory needs to be walked
                    if (hasPermission(subNode, 'can_list', ctx)) {
                        const archivePath = pathDecodeSegments(uri)
                        if (hasPermission(subNode, 'can_archive', ctx))
                            // setIsFolder marks isFolder non-enumerable, so preserve it across the spread copy
                            yield { ...subNode, name: archivePath, isFolder: true } // keep empty selected folders at the same path used for their contents
                        yield* walkNode(subNode, { ...walkOptions, prefixPath: archivePath + '/' })
                    }
                    continue
                }
                let folder = dirname(pathDecodeSegments(uri)) // uri is safe because otherwise urlToNode above would have already returned undefined
                folder = folder === '.' ? '' : folder + '/'
                yield { ...subNode, name: folder + getNodeName(subNode) } // reflect relative path in archive, otherwise way may have name-clashes
            }
        })()
    const mappedWalker = filterMapGenerator(walker, async (el:VfsNode) => {
        if (nodeIsLink(el)) return
        if (!hasPermission(el, 'can_archive', ctx)) return // the fact you see it doesn't mean you can get it
        const { source } = el
        let name = getNodeName(el)
        // same as the list: search is about the name, while here we have a path. Do it before the name is adapted to the archive.
        if (filterName && !await filterName(basename(name) || name)
        || filterComment && !await filterComment(await getCommentFor(source) || ''))
            return
        if (!IS_WINDOWS) // posix supports \ in file names, but zip tools don't
            name = name.replaceAll('\\', '_')
        if (filterStats) {
            try {
                if (!filterStats(await nodeStats(el), nodeIsFolder(el))) return
            }
            catch { return }
        }
        if (pluginSearch.active && !await pluginSearch.test(el as VfsNodeWithPath))
            return
        try {
            if (nodeIsFolder(el))
                return { path: name + '/' }
            if (!source) return
            let st = await (el.stats || statWithTimeout(source))
            if (!st || !st.isFile())
                return
            if (st.dev === undefined || st.ino === undefined)
                st = await statWithTimeout(source)
            if (!st)
                return
            return {
                path: name,
                size: st.size,
                ts: st.mtime,
                mode: st.mode,
                sourcePath: source,
                getData: () => createAuthorizedReadStream(source, st, ctx, { start: 0, end: Math.max(0, st.size - 1) })
            }
        }
        catch {}
    })
    const zip = new QuickZipStream(mappedWalker)
    ctx.body = zip
    if (await enforceDownloadLimits(ctx)) return
    const time = 1000 * zipSeconds.get()
    const size = await zip.calculateSize(time)
    const range = applyRange(ctx, size) // keep var size as ctx.response.length won't preserve a NaN
    if (ctx.status >= 400)
        return
    if (range)
        zip.applyRange(range.start, range.end)
    // Bun can turn a failed pipeline into an empty 200 if the ZIP fails before its first write
    if (process.versions.bun)
        zip.once('error', () => ctx.socket.destroy())
    ctx.req.on('close', ()=> zip.destroy())
    ctx.state.archive = 'zip'
    monitorAsDownload(ctx, size, range?.start)
}

const zipSeconds = defineConfig(CFG.zip_calculate_size_for_seconds, 5)

declare module "koa" {
    interface DefaultState {
        archive?: string
    }
}
