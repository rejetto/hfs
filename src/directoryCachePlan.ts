import { dirname, resolve } from 'node:path'
import { DIRECTORY_CACHE_MODES, type DirectoryCache, normalizeFilenameForPlatform, pathEncode } from './cross'
import type { VfsNodeStored } from './vfs'
import { isExcludedPath } from './pathExclusions'

export function normalizeCachePath(path: string) {
    path = resolve(path)
    return process.platform === 'win32' ? normalizeFilenameForPlatform(path, 'win32') : path
}

// shares of one physical snapshot combine watching and the shortest requested interval
export function mergeCacheMode(modes: Map<string, DirectoryCache>, path: string, mode: DirectoryCache) {
    const previous = modes.get(path)
    const addWatching = previous === true && mode === 'watch'
    const faster = typeof mode === 'number' && (typeof previous !== 'number' || mode < previous)
    if (!previous || addWatching || faster)
        modes.set(path, mode)
}

export function directoryCachePlan(root: VfsNodeStored, getName: (node: VfsNodeStored) => string) {
    const modes = new Map<string, DirectoryCache>()
    const scopes = new Map<string, Set<string>>()
    collect(root, '/', false)
    const sources = [...modes.keys()].filter(path => modes.get(path)).sort()
    const intervals = new Map<number, string[]>()
    for (const path of sources) {
        const hours = modes.get(path)!
        if (typeof hours !== 'number') continue
        if (!intervals.has(hours))
            intervals.set(hours, [])
        intervals.get(hours)!.push(path)
    }
    return { modes, sources, scopes, intervals }

    function collect(node: VfsNodeStored, uri: string, inherited: DirectoryCache) {
        const paths = new Set<string>()
        if (isExcludedPath(node.source) || isExcludedPath(node.name)) return paths
        const value = node.directory_cache ?? inherited
        const mode = DIRECTORY_CACHE_MODES.includes(value) ? value : false
        if (node.source) {
            const path = normalizeCachePath(node.source)
            mergeCacheMode(modes, path, mode)
            if (mode)
                paths.add(path)
        }
        for (const child of node.children || [])
            for (const path of collect(child, uri + pathEncode(getName(child)) + '/', mode))
                paths.add(path)
        scopes.set(uri, paths)
        return paths
    }
}

export function cacheBoundary(roots: ReadonlyMap<string, unknown> | ReadonlySet<string>, path: string) {
    while (!roots.has(path)) {
        const parent = dirname(path)
        if (parent === path) return
        path = parent
    }
    return path
}
