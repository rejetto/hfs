// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import fs from 'fs/promises'
import { basename, dirname, extname, join, resolve, sep, toNamespacedPath } from 'path'
import picomatch from 'picomatch'
import {
    CFG, type DirectoryCache, setHidden, isValidFileName, throw_, VfsPerms, WhoVfs, debounceAsync, pathEncode, fsPath,
    isWhoObject, WHO_ANY_ACCOUNT, WHO_ADMIN, defaultPerms, PERM_KEYS, HTTP_SERVER_ERROR, try_, matches, Promisable,
    statWithTimeout, safeDecodeURIComponent, getUncHost, Who, enforceFinal, hasFinalSlash, normalizeFilenameForPlatform, pendingPromise, PendingPromise,
    hasNestedMatcherQuantifiers, getOrSet, sameDiskEntryWithTimeout, resolveDiskNameWithTimeout,
} from './misc'
import Koa from 'koa'
import _ from 'lodash'
import { defineConfig, saveConfigAsap } from './config'
import { HTTP_FORBIDDEN, HTTP_UNAUTHORIZED, IS_WINDOWS, DOWNLOAD_ONLY } from './const'
import events from './events'
import { ctxBelongsTo } from './perm'
import { getCurrentUsername } from './auth'
import { Stats } from 'node:fs'
import fswin from 'fswin'
import { DESCRIPT_ION, DESCRIPT_ION_ALT, usingDescriptIon } from './comments'
import { isFatalDirectoryWalkError, walkDir } from './walkDir'
import { Readable } from 'node:stream'
import { ctxAdminAccess } from './adminApis'
import { canAccessUnfinishedUpload, grantUploadOwnerDelete } from './uploadOwners'
import { getDirectoryCacheState } from './directoryCache'
import { ApiError } from './ApiError'
import { isExcludedPath, resolvesToExcludedPath } from './pathExclusions'
import { diskNameKey, diskPathKey } from './diskNames'

const showHiddenFiles = defineConfig<boolean | typeof DOWNLOAD_ONLY>(CFG.show_hidden_files, false,
    v => v === DOWNLOAD_ONLY ? DOWNLOAD_ONLY : v) // reuse the internalized literal so V8 can compare string identity at runtime
const sourceNames = new Map<string, string[]>()

type Masks = Record<string, VfsNode>
const maskScopes = new WeakMap<VfsNode, Masks>()

export interface VfsNodeStored extends VfsPerms {
    name?: string
    source?: string
    url?: string
    target?: string
    children?: VfsNode[]
    default?: string | false // we could have used empty string to override inherited default, but false is clearer, even reading the yaml, and works well with pickProps(), where empty strings are removed
    mime?: string | Record<string, string>
    rename?: Record<string, string>
    masks?: Masks // express fields for descendants that are not in the tree
    accept?: string
    comment?: string
    icon?: string
    order?: number
    directory_cache?: DirectoryCache
    gui_asset?: boolean
    see_without_probing?: boolean // show this folder in its parent without waking its disk source
}
export interface VfsNode extends VfsNodeStored { // include fields that are only filled at run-time
    isTemp?: true // this node doesn't belong to the tree and was created by necessity
    original?: VfsNode // if this is a temp node but reflecting an existing node
    parent?: VfsNode // available when original is available (therefore, only for isTemp)
    isFolder?: boolean // use nodeIsFolder() instead of relying on this field
    stats?: Promisable<Stats>
    parentHasDescriptIon?: boolean
    vfsPath?: string // runtime-only; assign with setHidden so saveVfs doesn't persist it
    vfsSegment?: string // undecoded virtual segment, so %25 and # survive mask evaluation
}
export interface VfsNodeWithPath extends VfsNode {
    parent?: VfsNodeWithPath
    vfsPath: string
}

function setVfsPath(node: VfsNode, vfsPath: string, parent?: VfsNodeWithPath) {
    // only resolve temporary nodes so relative sources stay relative in the saved configuration
    if (IS_WINDOWS && parent && node.source)
        node.source = fsPath(node.source)
    return setHidden(node, { // setHidden because we don't want to persist vfsPath
        vfsPath: enforceFinal('/', parent?.vfsPath) + pathEncode(vfsPath),
        vfsSegment: vfsPath,
    }) as VfsNodeWithPath
}

export function permsFromParent(parent: VfsNode, child: VfsNode) {
    const ret: VfsPerms = {}
    for (const k of PERM_KEYS) {
        let p: VfsNode | undefined = parent
        let inheritedPerm: WhoVfs | undefined
        while (p) {
            inheritedPerm = p[k]
            // in case of object without children, parent is skipped in favor of the parent's parent
            if (!isWhoObject(inheritedPerm)) break
            inheritedPerm = inheritedPerm.children
            if (inheritedPerm !== undefined) break
            p = p.parent
        }
        if (inheritedPerm !== undefined && child[k] === undefined)  // small optimization: don't expand the object
            ret[k] = inheritedPerm
    }
    return _.isEmpty(ret) ? undefined : ret
}

function inheritFromParent(child: VfsNode) {
    const { parent } = child
    if (!parent) return
    Object.assign(child, permsFromParent(parent, child))
    if (typeof parent.mime === 'object' && typeof child.mime === 'object')
        _.defaults(child.mime, parent.mime)
    else
        if (parent.mime) child.mime ??= parent.mime
    if (parent.accept) child.accept ??= parent.accept
    if (parent.default) child.default ??= parent.default
    child.gui_asset ??= parent.gui_asset
    return child
}

export function isSameFilenameAs(name: string) {
    const normalized = normalizeFilename(name)
    return (other: string | VfsNode) =>
        normalized === normalizeFilename(typeof other === 'string' ? other : getNodeName(other))
}

export function normalizeFilename(x: string) {
    return normalizeFilenameForPlatform(x, process.platform)
}

export async function isSameFilePath(a: string, b: string) {
    if (normalizeFilename(resolve(a)) === normalizeFilename(resolve(b)))
        return true
    try {
        if (IS_WINDOWS) { // expanding 8.3 names before following links preserves junction identity
            const [longA, longB] = await Promise.all([convertWindowsPath(a, true), convertWindowsPath(b, true)])
            if (longA && longB && normalizeFilename(resolve(longA)) === normalizeFilename(resolve(longB)))
                return true
        }
        const stats = await Promise.all([fs.lstat(a), fs.lstat(b)])
        if (stats.some(x => x.isSymbolicLink()))
            return false
        const [realA, realB] = await Promise.all([fs.realpath(a), fs.realpath(b)])
        return normalizeFilename(realA) === normalizeFilename(realB)
    }
    catch {
        return false
    }
}

// security state follows the displayed VFS identity even when I/O uses its physical alias
export function getVirtualName(name: string, parent: VfsNodeWithPath, source?: string) {
    if (source) {
        const child = getChildBySource(parent, source)
        if (child)
            return getNodeName(child)
    }
    const entries = Object.entries(parent.rename || {})
    const fromSource = source && entries.find(([from]) => isSameFilenameAs(basename(source))(from))
    if (fromSource)
        return fromSource[1]
    const sameName = isSameFilenameAs(name)
    return entries.find(([, to]) => sameName(to))?.[1]
        || entries.find(([from]) => sameName(from))?.[1]
        || name
}

export function getChildBySource(parent: VfsNode, source: string) {
    const normalizedSource = normalizeFilename(resolve(source))
    return parent.children?.find(x => x.source
        && normalizeFilename(resolve(x.source)) === normalizedSource)
}

export function getFreeVfsName(siblings: VfsNode[] | undefined, name: string) {
    const ext = extname(name)
    const noExt = ext ? name.slice(0, -ext.length) : name
    let idx = 2
    while (siblings?.find(isSameFilenameAs(name)))
        name = `${noExt} ${idx++}${ext}`
    return name
}

export function applyParentToChild(child: VfsNode | undefined, parent: VfsNodeWithPath, name?: string) {
    name ||= child ? getNodeName(child) : ''
    const ret = setVfsPath({
        original: child, // this can be overridden by passing an 'original' in `child`
        ...child,
        isFolder: child?.isFolder ?? (child?.children?.length! > 0 || undefined), // isFolder is hidden in original node, so we must copy it explicitly
        isTemp: true,
        parent,
    }, name, parent)
    applyParentMasks(ret, parent, name)
    inheritFromParent(ret)
    return ret
}

export async function urlToNode(
    url: string,
    ctx?: Koa.Context,
    parent: VfsNodeWithPath=vfs.compiled(),
    options: { allowMissing?: boolean, includeHidden?: boolean }={}
) : Promise<VfsNodeWithPath | undefined> {
    let initialSlashes = 0
    while (url[initialSlashes] === '/')
        initialSlashes++
    let nextSlash = url.indexOf('/', initialSlashes)
    const slice = url.slice(initialSlashes, nextSlash < 0 ? undefined : nextSlash)
    if (!slice)
        return !ctx || await canAccess(parent, ctx) ? parent : undefined
    const name = safeDecodeURIComponent(slice, '')
    if (!name) // failed decoding
        return
    const hasTrailingSlash = url.endsWith('/')
    const rest = nextSlash < 0 ? '' : url.slice(nextSlash+1, hasTrailingSlash ? -1 : undefined)
    const assumeFolder = options.allowMissing && (rest > '' || hasTrailingSlash)
    const ret = await getNodeByName(name, parent, assumeFolder)
    if (!ret)
        return
    if (ctx && !await canAccess(ret, ctx, Boolean(rest || ret.original)))
        return
    const hiddenMode = showHiddenFiles.compiled()
    if (!ret.original && ret.source && hiddenMode !== true && await isHiddenFile(ret.source)) {
        if (!options.includeHidden && !hiddenMode) return
        if (hiddenMode === DOWNLOAD_ONLY)
            ret.can_see = false
    }
    if (rest || ret?.original)
        return urlToNode(rest, ctx, ret, options)
    if (ret.source)
        if (!options.allowMissing && await setIsFolder(ret) === undefined)  // undefined = not found on disk
            return
    return ret

    async function canAccess(node: VfsNodeWithPath, ctx: Koa.Context, intermediate=false) {
        if (isExcludedPath(node.vfsSegment) || isExcludedPath(node.source)) return false
        // resolving the final path covers parent links too, unless the destination may not exist yet
        if (node.source && (!intermediate || options.allowMissing) && await resolvesToExcludedPath(node.source)) return false
        return canAccessUnfinishedUpload(node, ctx)
    }
}

export async function nodeStats(node: VfsNode) {
    if (node.stats || !node.source)
        return node.stats
    const stats = statWithTimeout(node.source).catch(() => {
        setHidden(node, { stats: null }) // don't cache rejected promises
    })
    setHidden(node, { stats })
    return stats
}

async function isHiddenFile(path: string) {
    return IS_WINDOWS ? new Promise(res => fswin.getAttributes(toNamespacedPath(path), x => res(x?.IS_HIDDEN)))
        : path[path.lastIndexOf('/') + 1] === '.'
}

export async function getNodeByName(name: string, parent: VfsNodeWithPath, assumeMissingToBeFolder=false) {
    // does the tree node have a child that goes by this name, otherwise attempt disk
    let virtualName = name
    const sameName = isSameFilenameAs(name)
    let child = parent.children?.find(sameName)
    // display names take precedence: with { A: B, C: A }, A must resolve to C
    const asDisplayName = Object.entries(parent.rename || {}).find(([, to]) => sameName(to))
    const requestedSource = asDisplayName?.[0] || name
    let sourceName = requestedSource
    let aliases: string[] | undefined
    if (!child) {
        if (parent.source && !IS_WINDOWS) {
            if (!isValidFileName(sourceName)) return
            // masks, MIME detection and stored attributes must all see the published disk name
            sourceName = await resolveDiskNameWithTimeout(parent.source, sourceName)
            if (!asDisplayName) virtualName = sourceName
        }
        // collect possible aliases while checking configured children, without probing unrelated mounts
        const diskKey = !IS_WINDOWS && parent.source && (parent.children?.length || parent.rename)
            ? diskNameKey(sourceName) : undefined
        const matches = new Set<string>()
        // the configured source itself may use the short spelling
        child = findSourceChild(sourceName === requestedSource ? [sourceName] : [requestedSource, sourceName])
        if (!child && diskKey !== undefined && parent.source) {
            for (const from of Object.keys(parent.rename || {}))
                consider(from.split('/', 1)[0]!)
            if (matches.size) {
                aliases = await diskAliases(parent.source, sourceName, matches)
                if (aliases.length) child = findSourceChild(aliases)
            }
        }
        // a shared alias may publish comment storage only through its explicit VFS name
        if (child?.source && isCommentsFileName(basename(child.source))) return
        if (!child && IS_WINDOWS && parent.source) {
            const aliases = await windowsPathNames(join(parent.source, sourceName), parent.source)
            if (!aliases) return
            child = findSourceChild(aliases)
            if (!child) {
                const normalized = new Set(aliases.map(normalizeFilename))
                const candidates = parent.children?.filter(candidate => candidate.source
                    && normalized.has(normalizeFilename(basename(candidate.source)))) || []
                if (candidates.length > 1) return // an unverified physical alias must identify one VFS child
                const [candidate] = candidates
                if (candidate?.source && await isSameFilePath(dirname(candidate.source), parent.source))
                    child = candidate
            }
        }

        function findSourceChild(names: string[]) {
            const normalized = new Set(names.map(normalizeFilename))
            return parent.children?.find(x => getSourceNames(x, parent).some(source => {
                if (normalized.has(normalizeFilename(source))) return true
                consider(source)
                return false
            }))
        }

        function consider(other: string) {
            if (diskKey !== undefined && other !== sourceName && diskKey === diskNameKey(other))
                matches.add(other)
        }
    }
    if (child) { // found as vfs node
        virtualName = getNodeName(child)
        await setIsFolder(child) // in case it's pointing to a folder that didn't exist at loading time
    }
    else
        child = await childFromDisk()
    return child && applyParentToChild(child, parent, virtualName)

    async function childFromDisk() {
        if (!parent.source) return
        const ret: VfsNode = {}
        let onDisk = sourceName
        if (parent.rename) { // reverse the mapping
            if (asDisplayName)
                virtualName = asDisplayName[1]
            else {
                if (!await canonicalizeWindowsAlias()) return
                const sameSourceName = isSameFilenameAs(onDisk)
                const asPhysicalName = Object.keys(parent.rename).find(from => sameSourceName(from) || aliases?.includes(from))
                if (asPhysicalName) return // a VFS rename replaces the original public name
            }
            ret.rename = renameUnderPath(parent.rename, onDisk, aliases)
        }
        else if (!await canonicalizeWindowsAlias()) return
        if (!isValidFileName(onDisk)) return
        ret.source = join(parent.source, onDisk)
        ret.original = undefined // this will overwrite the 'original' set in applyParentToChild, so we know this is not part of the vfs
        await setIsFolder(ret)
        if (ret.isFolder === false && isCommentsFileName(onDisk)) return // implicit comment storage contains metadata for files the requester may not be allowed to see
        if (assumeMissingToBeFolder)
            ret.isFolder ??= true
        return ret

        async function canonicalizeWindowsAlias() {
            if (!IS_WINDOWS || !name.includes('~')) return true
            // Windows exposes 8.3 aliases that must keep the long name's VFS identity
            const longPath = await convertWindowsPath(join(parent.source!, name), true)
            if (!longPath) return true // new names containing '~' are still valid
            if (!await isSameFilePath(dirname(longPath), parent.source!)) return false
            onDisk = virtualName = basename(longPath)
            return true
        }
    }
}

// different spellings of a folder can each contribute nested rename rules
async function diskAliases(parent: string, name: string, candidates: Set<string>) {
    const aliases: string[] = []
    for (const other of candidates)
        if (other !== name && await sameDiskEntryWithTimeout(join(parent, name), join(parent, other)))
            aliases.push(other)
    return aliases
}

function indexRenameSources(rename?: Record<string, string>) {
    const names = new Map<string, Set<string>>()
    for (const from of Object.keys(rename || {})) {
        const name = from.split('/', 1)[0]!
        getOrSet(names, diskNameKey(name), () => new Set<string>()).add(name)
    }
    return names
}

function isCommentsFileName(name: string) {
    return name.length === DESCRIPT_ION.length && usingDescriptIon() && [DESCRIPT_ION, DESCRIPT_ION_ALT].some(isSameFilenameAs(name))
}

const smartUncFolderDetection = defineConfig(CFG.smart_unc_folder_detection, false)

async function setIsFolder(node: VfsNode) {
    if (!node.source) return
    const isFolder = hasFinalSlash(node.source)
        || smartUncFolderDetection.get() && getUncHost(node.source) && !basename(node.source).includes('.') // no dot = folder; not very reliable but fast for unreachable unc hosts, and it's an opt-in
        || await nodeStats(node).then(x => x?.isDirectory(), () => undefined)
    setHidden(node, { isFolder })
    if (isFolder)
        persistFolderMarker(node)
    return isFolder
}

// compiled is the stable mutable tree, while get() may return a fresh clone of the default
export const vfs = defineConfig<VfsNode, VfsNodeWithPath>(CFG.vfs, {}, x =>
    setVfsPath(structuredClone(x && typeof x === 'object' ? x : {}), '')) // ensure the type is right
vfs.sub(async () => {
    await reviewVfs()
    console.log('VFS ready')
})

async function reviewVfs() {
    await (async function recur(node: VfsNode) {
        if (node.source && !node.children?.length && node.isFolder === undefined)
            await setIsFolder(node)
        if (!node.children) return
        // we rename your node in case you got 2 nodes with the same name
        const usedNames = new Set<string>()
        for (const child of node.children) {
            const name = getNodeName(child)
            const normalized = normalizeFilename(name)
            if (usedNames.has(normalized))
                child.name = getFreeVfsName(node.children, name)
            usedNames.add(normalizeFilename(getNodeName(child)))
        }

        await Promise.allSettled(node.children.map(recur))
        await Promise.allSettled(node.children.map(child => setSourceNames(child, node)))
    })(vfs.compiled())

}

async function setSourceNames(node: VfsNode, parent: VfsNode) {
    if (!node.source || !parent.source) return
    const dir = dirname(resolve(node.source))
    if (normalizeFilename(dir) !== normalizeFilename(resolve(parent.source))) {
        const sameParent = IS_WINDOWS ? await isSameFilePath(dir, parent.source)
            : diskPathKey(dir) === diskPathKey(parent.source) && await sameDiskEntryWithTimeout(dir, parent.source)
        if (!sameParent) return
    }
    const names = [basename(node.source)]
    const key = sourceNamesKey(node, parent)
    if (IS_WINDOWS) {
        const converted = await Promise.all([convertWindowsPath(node.source), convertWindowsPath(node.source, true)])
        names.push(...converted.map(x => x && basename(x)).filter(Boolean) as string[])
    }
    sourceNames.set(key, _.uniq(names))
}

export function convertWindowsPath(path: string, isLong=false) {
    return new Promise<string | undefined>(resolvePromise => {
        if (!fswin.convertPath(path, converted => resolvePromise(converted || undefined), isLong))
            resolvePromise(undefined)
    })
}

async function windowsPathNames(path: string, parent: string) {
    const converted = await Promise.all([convertWindowsPath(path), convertWindowsPath(path, true)])
    const existing = converted.find(Boolean)
    if (existing && !await isSameFilePath(dirname(existing), parent)) return
    return _.uniq([basename(path), ...converted.map(x => x && basename(x)).filter(Boolean) as string[]])
}

function getSourceNames(node: VfsNode, parent: VfsNode) {
    return node.source && parent.source ? sourceNames.get(sourceNamesKey(node, parent)) || [] : []
}

function sourceNamesKey(node: VfsNode, parent: VfsNode) {
    return normalizeFilename(resolve(parent.source!)) + '\0' + normalizeFilename(resolve(node.source!))
}

export const saveVfs = debounceAsync(async () => {
    await reviewVfs() // refresh runtime-derived folder flags before saving mutated VFS state
    vfs.set(vfs.compiled()) // sync the mutable runtime tree back to config state before persisting it
    saveConfigAsap()
})

export function isRoot(node: VfsNode) {
    return node === vfs.compiled()
}

export function getNodeName(node: VfsNode) {
    if (isRoot(node))
        return ''
    if (node.name)
        return node.name
    const { source } = node
    if (!source)
        return '' // shoulnd't happen
    if (source === '/')
        return 'root' // better name than
    if (/^[a-zA-Z]:\\?$/.test(source))
        return source.slice(0, 2) // exclude trailing slash
    const base = basename(source)
    if (/^[./\\]*$/.test(base)) // if empty or special-chars-only
        return basename(resolve(source)) // resolve to try to get more
    if (base.includes('\\') && !source.includes('/')) // source was Windows but now we are running posix. This probably happens only debugging, so it's DX
        return source.slice(source.lastIndexOf('\\') + 1)
    return base
}

// this is sync
export function nodeIsFolder(node: VfsNode) {
    return node.isFolder ?? node.original?.isFolder
        ?? (nodeIsLink(node) ? false : (node.children?.length! > 0 || !node.source || reconsider()))

    function reconsider() {
        // a networked source may be offline at startup, and become online later: recalculate in the background
        nodeStats(node).then(s => {
            if (s) {
                const isFolder = s.isDirectory()
                setHidden(node.original || node, { isFolder })
                if (isFolder)
                    persistFolderMarker(node)
            }
        }, () => {})
        return undefined
    }
}

// we mark folder paths with a final slash – the UI already does so, but the config may be modified
function persistFolderMarker(node: VfsNode) {
    if ('original' in node && !node.original) return // disk-derived nodes are temporary and must not persist VFS changes
    const stored = node.original || node // temporary VFS nodes must update their stored original for saveVfs to persist the marker
    if (!stored.source || hasFinalSlash(stored.source)) return
    stored.source += sep
    void saveVfs()
}

export async function getDefaultFile(node: VfsNodeWithPath, ctx: Koa.Context) {
    return node.default && nodeIsFolder(node) && await urlToNode(node.default, ctx, node) || undefined
}

export function nodeIsLink(node: VfsNode) {
    return node.url
}

export function hasCustomPermissionChecks() {
    // the built-in listener only handles deletion, while plugins may override any permission
    return events.hasOtherListeners('checkVfsPermission', grantUploadOwnerDelete)
}

export function hasPermission(node: VfsNode, perm: keyof VfsPerms, ctx: Koa.Context): boolean {
   return !statusCodeForMissingPerm(node, perm, ctx, false)
}

export function statusCodeForMissingPerm(node: VfsNode, perm: keyof VfsPerms, ctx: Koa.Context, assign=true, checkListeners=true) {
    const ret = getCode()
    if (ret && assign) {
        ctx.status = ret
        ctx.body = ret === HTTP_UNAUTHORIZED ? "Unauthorized" : "Forbidden"
    }
    return ret

    function getCode() {
        if (perm === 'can_delete' && (isRoot(node) || node.original) // we currently don't allow deleting of vfs nodes from frontend
        || perm === 'can_upload' && !node.source) // uploads need a storage location
            return HTTP_FORBIDDEN
        // calculate value of permission resolving references to other permissions, avoiding infinite loop
        let who: WhoVfs | undefined
        let max = PERM_KEYS.length
        let cur = perm
        do {
            who = node[cur]
            if (isWhoObject(who))
                who = who.this
            who ??= defaultPerms[cur]
            if (typeof who !== 'string' || who === WHO_ANY_ACCOUNT || who === WHO_ADMIN)
                break
            if (!max--) {
                console.error(`Endless loop in permission ${perm}=${node[perm] ?? defaultPerms[perm]} for ${node.url || getNodeName(node)}`)
                return HTTP_SERVER_ERROR
            }
            cur = who
        } while (1)
        if (isWhoObject(who) || isWhoVfsPerms(who))
            throw Error(`permission type-guard: ${JSON.stringify(who)}`)
        if (checkListeners && (perm === 'can_delete' || hasCustomPermissionChecks())) {
            const first = _.max(events.emit('checkVfsPermission', { who, node, perm, ctx }))
            if (first !== undefined)
                return first
        }

        return simpleWhoToError(who, ctx)
            ?? throw_(Error(`invalid permission: ${perm}=${try_(() => JSON.stringify(who))}`))
    }
}

export function simpleWhoToError(who: Who, ctx: Koa.Context) {
    if (Array.isArray(who))
        return ctxBelongsTo(ctx, who) ? 0 : HTTP_UNAUTHORIZED
    return typeof who === 'boolean' ? (who ? 0 : HTTP_FORBIDDEN)
        : who === WHO_ANY_ACCOUNT ? (getCurrentUsername(ctx) ? 0 : HTTP_UNAUTHORIZED)
            : who === WHO_ADMIN ? (ctxAdminAccess(ctx) ? 0 : HTTP_UNAUTHORIZED)
                : undefined
}

function isWhoVfsPerms(who: WhoVfs | undefined): who is keyof VfsPerms {
    return typeof who === 'string' && (PERM_KEYS as readonly string[]).includes(who)
}

export interface WalkFileOptions {
    prefetchStats?: boolean
    attributePaths?: WeakMap<VfsNode, { source: string, target: string }>
}

interface WalkNodeOptions extends WalkFileOptions {
    ctx?: Koa.Context,
    depth?: number,
    prefixPath?: string,
    requiredPerm?: undefined | keyof VfsPerms,
    onlyFolders?: boolean,
    onlyFiles?: boolean,
    parallelizeRecursion?: boolean,
    useCache?: boolean,
    filterName?: (name: string) => Promisable<boolean>,
}
// it's the responsibility of the caller to verify you have list permission on parent, as callers have different needs.
export async function* walkNode(parent: VfsNodeWithPath, options: WalkNodeOptions = {}) {
    const { ctx, depth = Infinity, prefixPath = '', requiredPerm, onlyFolders = false, onlyFiles = false,
        parallelizeRecursion = true, useCache = false, filterName } = options
    const hiddenMode = showHiddenFiles.compiled() // keep disk filtering and visibility consistent if the config changes during the scan
    let started = false
    let readable: PendingPromise<void> | undefined
    const stream = new Readable({
        objectMode: true,
        read() {
            readable?.resolve()
            readable = undefined
            if (started) return
            started = true
            void produce().catch(error => stream.destroy(error))
        },
        destroy(error, callback) {
            // cancellation must wake a producer waiting for a consumer that has gone away
            readable?.resolve()
            callback(error)
        },
    })

    type PendingFile = () => Promise<VfsNodeWithPath | undefined>

    async function emit(item: VfsNodeWithPath | PendingFile) {
        if (stream.destroyed) return false
        if (!stream.push(item)) {
            readable ??= pendingPromise<void>()
            await readable
        }
        return !stream.destroyed
    }

    async function produce() {
        const { source } = parent
        const taken = new Set()
        const takenSources = new Set()
        const configuredNames = indexRenameSources(parent.rename)
        const visitLater: [VfsNodeWithPath, string][] = []
        const children = parent.children || []
        for (const child of children) {
            const nodeName = getNodeName(child)
            const name = prefixPath + nodeName
            taken.add(normalizeFilename(name))
            for (const sourceName of getSourceNames(child, parent)) {
                takenSources.add(normalizeFilename(sourceName))
                if (!IS_WINDOWS)
                    getOrSet(configuredNames, diskNameKey(sourceName), () => new Set<string>()).add(sourceName)
            }
        }
        // share the iterator so a slow mount leaves other probes free, while serial walks preserve entry order
        const pendingChildren = children.values()
        const probes = Math.min(children.length, parallelizeRecursion ? 3 : 1)
        await Promise.all([produceDisk(), ...Array.from({ length: probes }, produceChildren)])
        for (const [item, name] of visitLater) {
            if (stream.destroyed || ctx?.isAborted()) break
            for await (const x of walkNode(item, { ...options, depth: depth - 1, prefixPath: name + '/' })) {
                if (ctx?.isAborted()) return stream.push(null)
                if (!await emit(x)) return
            }
        }
        stream.push(null)

        async function produceDisk() {
            if (!source)
                return
            // plugins can grant access by virtual path, so inherited permissions alone cannot rule out a subtree
            if (requiredPerm && ctx && !hasCustomPermissionChecks()) {
                const inherited = { ...permsFromParent(parent, {}), source }
                if (!hasPermission(inherited, requiredPerm, ctx)
                    && !hasDescendantMaskRules(parent, referencedPermKeys(parent, inherited, requiredPerm)))
                    return
            }

            const diskFolders = new Map<string, { node: VfsNodeWithPath, virtualPath: string, names?: Map<string, Set<string>> }>()
            diskFolders.set('', { node: parent, virtualPath: '', names: configuredNames })
            try {
                await walkDir(source, { depth, ctx, hidden: Boolean(hiddenMode), parallelizeRecursion, useCache,
                    onDirectoryEnd: path => { diskFolders.delete(path) },
                }, async (entry, parentHasDescriptIon, parentPath) => {
                    if (stream.destroyed || ctx?.isAborted())
                        return null
                    const { path, name: physicalName } = entry // walkDir supplies a relative path
                    const isFolder = entry.isDirectory()
                    if (!isFolder && (onlyFolders && !onlyFiles || isCommentsFileName(physicalName)))
                        return
                    const evaluatedParent = diskFolders.get(parentPath)
                    if (!evaluatedParent) return false
                    // a listed name must resolve to the same virtual entry when opened, including nested renames
                    const { names, node } = evaluatedParent
                    const candidates = names?.size && names.get(diskNameKey(physicalName))
                    const aliases = candidates && (candidates.size > 1 || !candidates.has(physicalName))
                        ? await diskAliases(node.source!, physicalName, candidates) : undefined
                    if (!parentPath && takenSources.size && (takenSources.has(normalizeFilename(physicalName))
                        || aliases?.some(name => takenSources.has(normalizeFilename(name))))) return false
                    const renamed = aliases?.find(name => node.rename?.[name])
                    const virtualName = node.rename?.[physicalName] || renamed && node.rename?.[renamed] || physicalName
                    if (virtualName !== physicalName && isExcludedPath(virtualName)) return false
                    const virtualPath = evaluatedParent.virtualPath
                        ? evaluatedParent.virtualPath + '/' + virtualName
                        : virtualName
                    const name = prefixPath + virtualPath
                    if (taken.size && taken.has(normalizeFilename(name))) return false
                    const matches = !filterName || await filterName(name)
                    if (!matches && !isFolder) return
                    const item = setVfsPath({
                        name: virtualName,
                        isFolder,
                        source: join(source, path),
                        parent: evaluatedParent.node,
                        rename: renameUnderPath(node.rename, physicalName, aliases),
                        stats: entry.stats,
                        parentHasDescriptIon,
                    }, virtualName, evaluatedParent.node)
                    applyParentMasks(item, evaluatedParent.node, virtualName)
                    inheritFromParent(item)
                    if (hiddenMode === DOWNLOAD_ONLY && entry.hidden)
                        item.can_see = false
                    if (!isFolder)
                        return await queueFile(item, name) ? undefined : null
                    if (!await visible(item))
                        return false
                    item.name = name
                    if (matches && canEmit(item, isFolder) && !await emit(item))
                        return null
                    if (path.split('/').length <= depth) {
                        if (cantRecur(item)) return false
                        diskFolders.set(path, { node: item, virtualPath, names: item.rename && indexRenameSources(item.rename) })
                    }
                })
            }
            catch(e) {
                if (e instanceof ApiError || isFatalDirectoryWalkError(e)) throw e
                console.debug('walkNode', source, String(e)) // ENOTDIR, or lacking permissions
            }

            function queueFile(item: VfsNodeWithPath, name: string) {
                // even cached files need live checks because they may have become symlinks to private uploads
                const access = ctx && canAccessUnfinishedUpload(item, ctx, options).catch(error => {
                    stream.destroy(error)
                    return false
                })
                // the stream bounds pending checks and preserves file order for permission hooks and output
                return emit(async () => {
                    if (!await visible(item, access)) return
                    item.name = name
                    if (canEmit(item, false)) return item
                })
            }
        }

        async function produceChildren() {
            for (const child of pendingChildren) {
                if (stream.destroyed || ctx?.isAborted()) return
                const nodeName = getNodeName(child)
                if (isExcludedPath(nodeName) || isExcludedPath(child.source)) continue
                const name = prefixPath + nodeName
                const item = setVfsPath({ ...child, original: child, name, parent }, nodeName, parent)
                const isFolder = nodeIsFolder(child)
                const matches = !filterName || await filterName(name)
                if (!matches && !isFolder) continue
                applyParentMasks(item, parent, nodeName)
                inheritFromParent(item)
                if (!await visible(item)) continue
                const recurse = depth && isFolder && !cantRecur(item)
                // a folder shown without probing still needs its target checked before a recursive walk
                const probe = !item.children?.length && !item.see_without_probing
                if (item.source && (probe || recurse)) {
                    const cached = useCache ? getDirectoryCacheState(item.source) : undefined
                    if (probe && cached === false) continue // a watched parent will retry when an unavailable source appears
                    if (probe && cached !== true)
                        try { await statWithTimeout(item.source) }
                        catch { continue }
                    if (cached !== true && await resolvesToExcludedPath(item.source)) continue
                }
                if (matches && canEmit(item, isFolder) && !await emit(item)) return
                if (recurse)
                    visitLater.push([item, name]) // prioritize siblings
            }
        }

        function cantRecur(item: VfsNodeWithPath) {
            return ctx && !hasPermission(item, 'can_list', ctx)
        }

        function canEmit(item: VfsNodeWithPath, isFolder: boolean | undefined) {
            return !(requiredPerm && ctx && !hasPermission(item, requiredPerm, ctx))
                && (onlyFiles ? !isFolder : (!onlyFolders || isFolder))
        }

        // item will be changed, so be sure to pass a temp node
        async function visible(item: VfsNodeWithPath, access = ctx && canAccessUnfinishedUpload(item, ctx)) {
            if (ctx && (!await access || !hasPermission(item, 'can_see', ctx))) return false
            item.isTemp = true
            return true
        }
    }

    // must use a stream to be able to work with the callback-based mechanism of walkDir, but Readable is not typed so we wrap it with a generator
    try {
        for await (const entry of stream as AsyncIterable<VfsNodeWithPath | PendingFile>) {
            if (ctx?.isAborted()) return
            const item = typeof entry === 'function' ? await entry() : entry
            if (item) yield item
        }
    }
    finally {
        stream.destroy()
    }
}

export function masksCouldGivePermission(masks: Masks | undefined, perm: keyof VfsPerms): boolean {
    return masks !== undefined && Object.values(masks).some(props =>
        props && (props[perm] || masksCouldGivePermission(props.masks, perm)))
}

export function referencedPermKeys(parent: VfsNode, inherited: VfsPerms, initial: keyof VfsPerms) {
    const keys = new Set<keyof VfsPerms>([initial])
    for (const key of keys) {
        add(parent[key] ?? defaultPerms[key])
        add(inherited[key] ?? defaultPerms[key])
    }
    return keys

    function add(who: WhoVfs | undefined) {
        if (isWhoObject(who)) {
            add(who.this)
            add(who.children)
        }
        else if (isWhoVfsPerms(who))
            keys.add(who)
    }
}

type CompiledAlt = {
    isDeep: boolean
    segments: string[]
    segMatchers: (((s: string) => boolean) | undefined)[]
    match: (s: string) => boolean
}
type CompiledMask = {
    isDeep: boolean
    negated: boolean
    mustBeFolder?: boolean
    nonInheritableOnFolder: boolean
    alts: CompiledAlt[]
    match: (relPath: string) => boolean
}

const vfsMaskCache = new Map<string, CompiledMask | null>()
const vfsSegCache = new Map<string, ((s: string) => boolean) | null>()
const compiledFrames = new WeakMap<Masks, { compiled: CompiledMask, mods: VfsNode }[]>()
const nodesWithMasks = new WeakMap<VfsNode, boolean>()
const NO_MASKS: Masks = Object.freeze({})
// dot: true keeps *.env / **/*.env masks effective on dotfiles when show_hidden_files is enabled
const VFS_PICOMATCH_OPTS = { nocase: true, noextglob: false, dot: true } as const
const lastSegment = (p: string) => p.slice(p.lastIndexOf('/') + 1)

function hasMaskEntries(masks?: Masks): masks is Masks {
    for (const _ in masks) return true
    return false
}

function compilePicomatch(pattern: string) {
    return try_(() => hasNestedMatcherQuantifiers(picomatch.makeRe(pattern, VFS_PICOMATCH_OPTS).source)
        ? null
        : picomatch(pattern, VFS_PICOMATCH_OPTS), () => null)
}

function findClosingParen(s: string, openIdx: number) {
    let depth = 0
    for (let i = openIdx; i < s.length; i++) {
        if (s[i] === '\\') { i++; continue }
        if (s[i] === '(') depth++
        else if (s[i] === ')' && --depth === 0) return i
    }
    return -1
}

function splitTopLevel(s: string, sep: string) {
    const parts: string[] = []
    let p = 0, b = 0, k = 0, start = 0
    for (let i = 0; i < s.length; i++) {
        const c = s[i]
        if (c === '\\') { i++; continue }
        if (c === '[') k++
        else if (c === ']' && k > 0) k--
        else if (k > 0) continue
        else if (c === '(') p++
        else if (c === ')' && p > 0) p--
        else if (c === '{') b++
        else if (c === '}' && b > 0) b--
        else if (c === sep && p === 0 && b === 0) {
            parts.push(s.slice(start, i))
            start = i + 1
        }
    }
    parts.push(s.slice(start))
    return parts
}

function stripWholeNeg(s: string) {
    if (s[0] !== '!') return
    return s[1] !== '(' ? s.slice(1) : findClosingParen(s, 1) === s.length - 1 ? s.slice(2, -1) : undefined
}

function normalizeMaskSegment(seg: string): string {
    if (!seg || seg === '**') return seg
    const bare = stripWholeNeg(seg)
    if (bare !== undefined && seg[1] !== '(') return `!(${bare})`
    return splitTopLevel(seg, '|').length > 1 ? `(${seg})` : seg
}

function compileSingleSegment(seg: string) {
    let fn = vfsSegCache.get(seg)
    if (fn === undefined) {
        if (vfsSegCache.size > 4096) vfsSegCache.clear()
        vfsSegCache.set(seg, fn = compilePicomatch(normalizeMaskSegment(seg)))
    }
    return fn
}

function compileVfsMask(rawMask: string): CompiledMask | null {
    const cached = vfsMaskCache.get(rawMask)
    if (cached !== undefined) return cached
    if (vfsMaskCache.size > 4096) vfsMaskCache.clear()
    const fail = () => (vfsMaskCache.set(rawMask, null), null)

    let mask = rawMask
    let mustBeFolder: boolean | undefined
    if (mask.at(-1) === '|') { // parse special |files| / |folders| suffix
        const i = mask.lastIndexOf('|', mask.length - 2)
        if (i >= 0) {
            mustBeFolder = mask.slice(i + 1, -1) === 'folders'
            mask = mask.slice(0, i)
        }
    }
    const bare = stripWholeNeg(mask)
    const negated = bare !== undefined
    mask = bare ?? mask
    if (!mask) return fail()

    // an arm without '/' attaches as a filename alternative to a preceding path arm (`sub/a.txt|b.txt`)
    const pathAlts: string[] = []
    for (const arm of splitTopLevel(mask, '|'))
        if (arm.includes('/') || !pathAlts.at(-1)?.includes('/')) pathAlts.push(arm)
        else pathAlts[pathAlts.length - 1] += '|' + arm

    const alts: CompiledAlt[] = []
    for (const altStr of pathAlts) {
        const stripped = negated ? undefined : stripWholeNeg(altStr)
        const altNegated = stripped !== undefined
        const body = stripped ?? altStr
        const isDeep = body.includes('/') || body.startsWith('**')
        if (!body.includes('/') && body.startsWith('**')) { // leading `**` without `/` matches basename at any depth
            const baseFn = compileSingleSegment('*' + body.slice(2))
            if (!baseFn) return fail()
            const fn = altNegated ? (s: string) => Boolean(s) && !baseFn(s) : baseFn
            alts.push({ isDeep: true, segments: ['**'], segMatchers: [undefined],
                match: relPath => Boolean(relPath) && fn(lastSegment(relPath)) })
            continue
        }
        const segments = splitTopLevel(body, '/')
        const rawFn = compilePicomatch(segments.map(normalizeMaskSegment).join('/'))
        if (!rawFn) return fail()
        const segMatchers: (((s: string) => boolean) | undefined)[] = []
        for (const seg of segments) {
            if (seg.includes('**') || seg.includes('/')) { segMatchers.push(undefined); continue }
            const segFn = compileSingleSegment(seg)
            if (!segFn) return fail()
            segMatchers.push(segFn)
        }
        const fn = altNegated ? (s: string) => Boolean(s) && !rawFn(s) : rawFn
        alts.push({
            isDeep,
            segments: altNegated ? ['**'] : segments,
            segMatchers: altNegated ? [undefined] : segMatchers,
            match: relPath => (isDeep || !relPath.includes('/')) && fn(relPath),
        })
    }

    const isDeep = alts.some(alt => alt.isDeep)
    const posMatch = alts.length === 1 ? alts[0]!.match : (relPath: string) => alts.some(alt => alt.match(relPath))
    const compiled: CompiledMask = {
        isDeep, negated, mustBeFolder, alts,
        nonInheritableOnFolder: negated && isDeep && mustBeFolder !== true,
        match: negated
            ? relPath => Boolean(relPath) && (isDeep || !relPath.includes('/')) && !posMatch(relPath)
            : posMatch,
    }
    vfsMaskCache.set(rawMask, compiled)
    return compiled
}

function mergeMasks(high: Masks | undefined, low: Masks | undefined): Masks | undefined {
    if (!low) return high ? { ...high } : undefined
    if (!high) return { ...low }
    const out: Masks = {}
    for (const [k, hv] of Object.entries(high)) {
        const lv = low[k]
        out[k] = lv && hv ? { ...lv, ...hv, ...(hv.masks || lv.masks ? { masks: mergeMasks(hv.masks, lv.masks) } : {}) } : hv
    }
    for (const [k, lv] of Object.entries(low))
        if (!(k in out))
            out[k] = lv
    return out
}

function nodeSegment(node: VfsNodeWithPath) {
    return node.vfsSegment ?? safeDecodeURIComponent(lastSegment(node.vfsPath), '')
}

function getCompiledFrame(masks: Masks) {
    let rules = compiledFrames.get(masks)
    if (!rules) {
        rules = []
        for (const [rawMask, mods] of Object.entries(masks)) {
            const compiled = mods && compileVfsMask(rawMask)
            if (compiled) rules.push({ compiled, mods })
        }
        compiledFrames.set(masks, rules)
    }
    return rules
}

function applyMaskFrame(masks: Masks, item: VfsNode, relPath: string, ownMasks: Masks | undefined): Masks | undefined {
    const deep = relPath.includes('/')
    let isFolder: boolean | undefined
    for (const { compiled, mods } of getCompiledFrame(masks)) {
        if (deep && !compiled.isDeep) continue
        if (compiled.mustBeFolder !== undefined) {
            isFolder ??= Boolean(nodeIsFolder(item))
            if (compiled.mustBeFolder !== isFolder) continue
        }
        if (!compiled.match(relPath)) continue
        if (mods.masks)
            ownMasks = mergeMasks(ownMasks, mods.masks)
        const nonInheritable = compiled.nonInheritableOnFolder && (isFolder ??= Boolean(nodeIsFolder(item)))
        for (const [k, val] of Object.entries(mods)) {
            if (k === 'masks' || val === undefined || (item as any)[k] !== undefined) continue
            (item as any)[k] = nonInheritable && (PERM_KEYS as readonly string[]).includes(k) && !isWhoObject(val)
                ? { this: val } // this-only, so children of the folder are not affected
                : val
        }
    }
    return ownMasks
}

function chainHasMasks(node: VfsNode | undefined): boolean {
    if (!node) return false
    const cached = nodesWithMasks.get(node)
    if (cached !== undefined) return cached
    const scoped = maskScopes.get(node)
    const res = hasMaskEntries(scoped ?? node.masks) || chainHasMasks(node.parent)
    if (scoped !== undefined) // only cache evaluated temp nodes, as the stored root can be mutated by set_vfs
        nodesWithMasks.set(node, res)
    return res
}

// retain rule origins, so transformed inherited masks cannot gain nearer-rule priority
function applyParentMasks(item: VfsNode, parent: VfsNodeWithPath, name: string) {
    let ownMasks = item.masks
    if (!chainHasMasks(parent)) {
        const hasOwn = hasMaskEntries(ownMasks)
        maskScopes.set(item, hasOwn ? ownMasks! : NO_MASKS)
        nodesWithMasks.set(item, hasOwn)
        return
    }
    let relPath = name
    for (let node: VfsNodeWithPath | undefined = parent; node; node = node.parent) {
        const masks = maskScopes.get(node) ?? node.masks
        if (hasMaskEntries(masks))
            ownMasks = applyMaskFrame(masks, item, relPath, ownMasks)
        if (!node.parent || !chainHasMasks(node.parent))
            break
        relPath = nodeSegment(node) + '/' + relPath
    }
    const hasOwn = hasMaskEntries(ownMasks)
    maskScopes.set(item, hasOwn ? ownMasks! : NO_MASKS)
    nodesWithMasks.set(item, true)
    item.masks = ownMasks
    inheritMasks(item, parent, name)
}

function modsTouchKeys(mods: VfsNode, keys: Set<keyof VfsPerms>): boolean {
    if (mods.children?.length) return true
    for (const k of keys)
        if (mods[k] !== undefined) return true
    return Boolean(mods.masks && Object.values(mods.masks).some(m => m && modsTouchKeys(m, keys)))
}

function canAltMatchDescendants(alt: CompiledAlt, prefixSegments: string[]): boolean {
    for (let i = 0; i < prefixSegments.length; i++) {
        if (i >= alt.segments.length) return false
        const segMatcher = alt.segMatchers[i]
        if (!segMatcher) return true // '**' or segment containing '/'
        if (!segMatcher(prefixSegments[i]!)) return false
    }
    return alt.segments.length > prefixSegments.length
}

export function hasDescendantMaskRules(parent: VfsNodeWithPath, keys: Set<keyof VfsPerms>): boolean {
    if (!chainHasMasks(parent)) return false
    const prefixReversed: string[] = []
    for (let node: VfsNodeWithPath | undefined = parent; node; node = node.parent) {
        const masks = maskScopes.get(node) ?? node.masks
        if (hasMaskEntries(masks)) {
            let prefix: string[] | undefined
            for (const { compiled, mods } of getCompiledFrame(masks)) {
                if (!modsTouchKeys(mods, keys)) continue
                if (!prefixReversed.length) return true
                if (!compiled.isDeep) continue
                prefix ??= [...prefixReversed].reverse()
                if (compiled.negated || compiled.alts.some(alt => canAltMatchDescendants(alt, prefix!)))
                    return true
            }
        }
        if (node.parent)
            prefixReversed.push(nodeSegment(node))
    }
    return false
}

// populate item.masks for callers inspecting remaining child rules (e.g. filesInsideCould); evaluation uses maskScopes
function inheritMasks(item: VfsNode, parent: VfsNode, virtualBasename=getNodeName(item)) {
    const { masks } = parent
    if (!masks) return
    const o: Masks = {}
    for (const [k,v] of Object.entries(masks)) {
        if (k.startsWith('!') && k.includes('/')) continue
        if (/^!?\*\*/.test(k)) {
            o[k] = v
            continue
        }
        const i = k.indexOf('/')
        if (i < 0) continue
        if (!matches(virtualBasename, k.slice(0, i))) continue
        o[k.slice(i + 1)] = v
    }
    if (Object.keys(o).length)
        item.masks = mergeMasks(item.masks, o) // don't change item.masks object as it is the same object of item.original
}

export function renameUnderPath(rename: undefined | Record<string, string>, path: string, aliases?: string[]) {
    if (!rename) return
    const sameName = isSameFilenameAs(path)
    const nested = Object.entries(rename).flatMap(([k, v]) => {
        const i = k.indexOf('/')
        if (i < 0) return []
        const dir = k.slice(0, i)
        return sameName(dir) || aliases?.includes(dir) ? [[k.slice(i + 1), v]] : []
    })
    return nested.length ? Object.fromEntries(nested) : undefined
}

events.on('accountRenamed', ({ from, to }) => {
    if (mapVfsAccountLists(list => list.includes(from) ? list.map(name => name === from ? to : name) : list))
        void saveVfs()
})

export function mapVfsAccountLists(map: (list: string[]) => string[] | false) {
    let changed = false
    visitNode(vfs.compiled())
    return changed

    function visitNode(node: VfsNode) {
        for (const key of PERM_KEYS) {
            const who = node[key]
            const next = visitPermission(who)
            if (next !== who)
                node[key] = next
        }
        // empty YAML masks are ignored when applying rules, so they have no references to scan
        for (const mask of Object.values(node.masks ?? {}))
            if (mask)
                visitNode(mask)
        node.children?.forEach(visitNode)
    }

    function visitPermission(who?: WhoVfs): WhoVfs | undefined {
        if (isWhoObject(who)) {
            const forNode = visitPermission(who.this)
            const forChildren = visitPermission(who.children)
            if (forNode !== who.this || forChildren !== who.children)
                return { ...who, this: forNode, children: forChildren }
        }
        if (Array.isArray(who)) {
            const next = map(who)
            if (next !== who)
                changed = true
            return next
        }
        return who
    }
}
