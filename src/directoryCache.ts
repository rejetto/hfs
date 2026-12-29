import { watch } from 'node:fs'
import type { FSWatcher, Stats } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { cacheBoundary, directoryCachePlan, mergeCacheMode, normalizeCachePath } from './directoryCachePlan'
import type { DirectoryCache } from './cross'
import { configReady } from './config'
import { debounceAsync } from './debounceAsync'
import { onProcessExit, quitting } from './first'
import events from './events'
import { statWithTimeout } from './util-files'
import { watchDrive } from './watchDrive'
import { walkDir } from './walkDir'
import { detectNetworkPaths } from './networkPaths'
import { getNodeName, vfs } from './vfs'
import { DESCRIPT_ION } from './comments'
import { isExcludedPath } from './pathExclusions'

export type CachedEntry = {
    name: string
    stats: Stats
    hidden: boolean
    isLink: boolean
}
type CachedDirectory = {
    entries: readonly CachedEntry[]
    hasDescriptIon: boolean
}
type Session = {
    directories: Map<string, CachedDirectory>
    aliases: Map<string, string>
    aliasesByTarget: Map<string, Set<string>>
    unavailable: Set<string>
    failures: Map<string, { code?: string, missingPath?: string }>
    watchFailures: Map<string, string>
    dirty: Map<string, boolean>
    updating: Set<string>
    reading?: { path: string, stats?: Stats }
    watchers: Map<string, FSWatcher>
    parents: Map<string, FSWatcher>
    rootWatching: Map<string, boolean>
    plan: ReturnType<typeof directoryCachePlan>
    boundaries: Map<string, DirectoryCache>
    timers: Map<number, ReturnType<typeof setInterval>>
    drives: Map<string, () => void>
    refreshAll: boolean
    run: () => Promise<void>
}

let session: Session | undefined
let networkPaths: string[] = []
let detecting: Promise<void> = Promise.resolve()
let configuring: Promise<void> = Promise.resolve()
let detectionId = 0
let detectionKey: string | undefined

export type DirectoryCacheListener = (directory: { path: string, entries: readonly CachedEntry[] }) => void

export function onDirectoryCache(listener: DirectoryCacheListener) {
    const off = events.on('directoryCacheUpdated', listener)
    for (const [path, { entries }] of session?.directories || [])
        listener({ path, entries })
    return off
}

export function initDirectoryCache() {
    const configure = debounceAsync(async () => {
        const plan = directoryCachePlan(vfs.compiled(), getNodeName)
        const { sources, modes } = plan
        const previous = session
        if (!sources.length || quitting) {
            stopSession()
            session = undefined
        }
        else if (previous && modes.size === previous.plan.modes.size && [...modes].every(([path, mode]) =>
            cachePolicy(mode) === cachePolicy(previous.plan.modes.get(path)))) {
            // changing a schedule or virtual name does not invalidate the cached tree
            previous.plan = plan
        }
        else {
            stopSession()
            const current: Session = {
                directories: previous?.directories || new Map(),
                aliases: previous?.aliases || new Map(),
                aliasesByTarget: new Map(),
                unavailable: new Set(previous?.unavailable),
                failures: new Map(), watchFailures: new Map(), dirty: new Map(), updating: new Set(),
                watchers: new Map(), parents: new Map(), drives: new Map(), rootWatching: new Map(),
                plan, boundaries: modes, timers: new Map(), refreshAll: true,
                run: debounceAsync(async () => run(current), { wait: 100, maxWait: 1000 }),
            }
            for (const [alias, target] of current.aliases)
                addAliasTarget(current, alias, target)
            session = current
            updateBoundaries(current)
            // excluded snapshots must disappear before plugins can subscribe to the new configuration
            for (const path of current.directories.keys())
                if (!included(current, path))
                    current.directories.delete(path)
            void current.run()
        }
        if (session)
            scheduleRefreshes(session)
        const paths = sources.filter(path => modes.get(path) === 'watch')
        const key = paths.join('\0')
        if (key !== detectionKey) {
            detectionKey = key
            const id = ++detectionId
            networkPaths = []
            // this advisory must not hold up configuration changes or filesystem scans
            detecting = detectNetworkPaths(paths).then(found => {
                if (id === detectionId)
                    networkPaths = found
            }, () => {})
        }
    })
    void configReady.then(() => {
        vfs.sub(scheduleConfiguration)
    })
    events.on('uploadFinished', ({ fullPath }: { fullPath: string }) => invalidateDirectoryCache(fullPath))
    // the first comment must be visible before its watcher notification arrives
    events.on('commentFileCreated', (path: string) => invalidateDirectoryCache(path))
    onProcessExit(() => {
        stopSession()
        session = undefined
    })

    function scheduleConfiguration() {
        configuring = configure()
    }
}

function cachePolicy(mode?: DirectoryCache) {
    return typeof mode === 'number' ? 'watch' : mode
}

function scheduleRefreshes(current: Session) {
    for (const [hours, timer] of current.timers)
        if (!current.plan.intervals.has(hours)) {
            clearInterval(timer)
            current.timers.delete(hours)
        }
    for (const hours of current.plan.intervals.keys())
        if (!current.timers.has(hours))
            current.timers.set(hours, setInterval(() => {
                requestRefresh(current, current.plan.intervals.get(hours)!)
            }, hours * 3600_000).unref())
}

function updateBoundaries(current: Session) {
    const modes = new Map(current.plan.modes)
    for (const [source, mode] of current.plan.modes) {
        const physical = cachePath(current, source)
        if (physical !== source)
            mergeCacheMode(modes, physical, mode)
    }
    current.boundaries = modes
}

// recursive watchers can report changes inside exclusions and separately enabled subtrees
function included(current: Session, path: string) {
    const root = cacheBoundary(current.boundaries, path)
    return root ? Boolean(current.boundaries.get(root)) : hasCacheCoverage(current, path)
}

export async function getDirectoryCacheStatus({ paths, uri = '/', counts = true, allProblems = !paths }: {
    paths?: 'none' | 'preview', uri?: string, counts?: boolean, allProblems?: boolean
} = {}) {
    await configuring
    await detecting
    const current = session
    const scope = current?.plan.scopes.get(uri)
    const scoped = current && uri !== '/' ? new Set(Array.from(scope || [], path => cachePath(current, path))) : undefined
    const updating: string[] = []
    const tail: string[] = []
    type ProblemGroup = { kind: 'read' | 'watch', code?: string, count: number }
    const groups = new Map<string, ProblemGroup>()
    const problems: { path: string, kind: 'read' | 'watch', code?: string }[] = []
    const missing: typeof problems = []
    const limit = allProblems ? Infinity : 20
    let updatingCount = 0, problemCount = 0, entries = 0, directories = 0
    if (current && scope?.size) {
        for (const [path, failure] of current.failures)
            problem(path, 'read', failure.code, failure.missingPath)
        // a watched ancestor may provide coverage even if this folder has no watcher of its own
        for (const [path, watching] of current.rootWatching)
            if (watching && !current.failures.has(path) && !hasCacheCoverage(current, path))
                problem(path, 'watch', current.watchFailures.get(path))
        // the queues are individually unique, but a path can be queued again during a scan
        if (paths === 'none' && !scoped)
            updatingCount = current.updating.size
        else
            for (const path of current.updating)
                add(path)
        for (const path of current.dirty.keys())
            if (!current.updating.has(path))
                add(path)
        if (current.refreshAll)
            for (const path of current.plan.sources)
                if (!current.updating.has(path) && !current.dirty.has(path))
                    add(path)
        // the collapsed field only needs activity, so avoid walking every cached directory on each poll
        if (counts)
            for (const [path, directory] of current.directories)
                if (inScope(path)) {
                    directories++
                    entries += directory.entries.length
                }
    }
    updating.push(...tail)
    // missing shares must not crowd read or watch errors out of the bounded preview
    for (const item of missing) {
        if (problems.length >= limit) break
        problems.push(item)
    }
    const problemGroups = [...groups.values()]
    return { enabled: Boolean(scope?.size), ...counts && { directories, entries }, updating, updatingCount, problems, problemCount, problemGroups,
        networkPaths: networkPaths.filter(path => scope?.has(path)) }

    function problem(directory: string, kind: ProblemGroup['kind'], code?: string, path = directory) {
        if (!inScope(directory)) return
        problemCount++
        if (paths === 'none') return
        const key = kind + ':' + code
        const group = groups.get(key)
        if (group)
            group.count++
        else
            groups.set(key, { kind, code, count: 1 })
        const list = !allProblems && kind === 'read' && code === 'ENOENT' ? missing : problems
        if (list.length < limit)
            list.push({ path, kind, code })
    }

    function inScope(path: string, visited?: Set<string>): boolean {
        if (!current || !scoped) return true
        const root = cacheBoundary(current.boundaries, path)
        if (root) return scoped.has(root) || Boolean(scope?.has(root))
        // external targets belong to the shares that link to them, including chains of links
        const target = cacheBoundary(current.aliasesByTarget, path)
        if (!target || visited?.has(target)) return false
        visited ??= new Set()
        visited.add(target)
        for (const alias of current.aliasesByTarget.get(target)!)
            if (inScope(alias, visited)) return true
        return false
    }

    function add(path: string) {
        if (!inScope(path)) return
        updatingCount++
        if (paths === 'none') return
        // keep the first and last ten without allocating a copy of the whole queue
        if (paths === 'preview' && updating.length === 10) {
            if (tail.length === 10)
                tail.shift()
            tail.push(path)
        }
        else
            updating.push(path)
    }
}

export async function refreshDirectoryCache({ uri = '/' }: { uri?: string } = {}) {
    await configuring
    if (!session) return {}
    if (uri === '/') {
        session.refreshAll = true
        void session.run()
    }
    else {
        const scope = session.plan.scopes.get(uri)
        if (scope?.size)
            requestRefresh(session, scope)
    }
    return {}
}

function requestRefresh(current: Session, paths: Iterable<string>) {
    for (const path of paths)
        current.dirty.set(path, true)
    void current.run()
}

export async function getCachedDirectory(source: string) {
    const current = session
    if (!current) return
    const path = cachePath(current, source)
    if (current.unavailable.has(path) || !hasCacheCoverage(current, path)) return
    // on Linux a recursive watcher can miss a replaced symlink because it follows the old target
    if (process.platform === 'linux' && path !== source && current.aliases.size) {
        const alias = cacheBoundary(current.aliases, normalizeCachePath(source))
        if (alias && current.plan.modes.get(alias) === true && isWatching(current, dirname(alias))) {
            const previous = current.aliases.get(alias)
            const target = await realpath(alias).catch(() => undefined)
            if (!target || session !== current) return
            if (target !== previous) {
                requestRefresh(current, [alias])
                return
            }
        }
    }
    const directory = current.directories.get(path)
    if (!directory) return
    // an unwatched or outdated listing cannot rule out a newly created comment file
    const fresh = isWatching(current, path) && !current.dirty.has(path) && !current.updating.has(path)
    return { entries: directory.entries, hasDescriptIon: fresh ? directory.hasDescriptIon : undefined }
}

export function getDirectoryCacheState(path: string) {
    const current = session
    if (!current) return
    path = cachePath(current, path)
    if (current.failures.has(path)) return false
    if (current.directories.has(path) && !current.unavailable.has(path) && hasCacheCoverage(current, path)) return true
}

export function invalidateDirectoryCache(...paths: string[]) {
    const current = session
    if (!current) return
    const { directories, reading } = current
    for (const path of paths) {
        let parent = cachePath(current, dirname(path))
        const target = cachePath(current, path)
        if (!included(current, parent) && !tracked(target)) continue
        while (!tracked(parent) && dirname(parent) !== parent)
            parent = dirname(parent)
        if (tracked(parent)) {
            current.unavailable.add(parent)
            markDirty(current, parent, false)
        }
        if (tracked(target)) {
            for (const directory of directories.keys())
                if (containsPath(target, directory))
                    current.unavailable.add(directory)
            markDirty(current, target, true)
        }
    }
    void current.run()

    function tracked(path: string) {
        // the initial read can already have buffered a listing before its first snapshot exists
        return directories.has(path) || reading?.path === path
    }
}

function stopSession() {
    if (!session) return
    for (const stop of session.drives.values())
        stop()
    session.timers.forEach(clearInterval)
    for (const watcher of session.watchers.values())
        watcher.close()
    for (const watcher of session.parents.values())
        watcher.close()
}

function driveChanged(current: Session, prefix: string, mounted: boolean) {
    // include physical targets of junctions and mapped drives as well as configured sources
    const roots = new Set<string>()
    for (const [path, mode] of current.boundaries)
        if (path.startsWith(prefix) && cachePolicy(mode) === 'watch')
            roots.add(path)
    for (const [path, watching] of current.rootWatching)
        if (watching && path.startsWith(prefix))
            roots.add(path)
    if (!roots.size) return
    for (const watchers of [current.watchers, current.parents])
        for (const [path, watcher] of watchers)
            if (path.startsWith(prefix)) {
                watchers.delete(path)
                watcher.close()
            }
    // keep old snapshots out of listings until the returning drive has been scanned
    for (const path of current.directories.keys())
        if (path.startsWith(prefix) && cacheBoundary(roots, path))
            current.unavailable.add(path)
    if (mounted) {
        // explicit children can reuse a parent's watcher but are skipped by the parent's recursive scan
        for (const path of current.plan.sources)
            if (cacheBoundary(roots, path))
                roots.add(path)
        requestRefresh(current, roots)
    }
}

function cachePath(current: Session, path: string) {
    path = normalizeCachePath(path)
    // aliases only contain resolved roots and symlinks; ordinary children share their physical snapshot
    const visited = new Set<string>()
    while (!visited.has(path)) {
        visited.add(path)
        let alias = path
        while (!current.aliases.has(alias)) {
            const parent = dirname(alias)
            if (parent === alias) return path
            alias = parent
        }
        path = normalizeCachePath(join(current.aliases.get(alias)!, relative(alias, path)))
    }
    return path
}

function containsPath(parent: string, path: string) {
    const rel = relative(parent, path)
    return rel === '' || rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function run(current: Session) {
    // ponytail: sequential scans bound disk pressure; parallelize directories if startup becomes too slow
    while (session === current && !quitting && (current.refreshAll || current.dirty.size)) {
        const started = Date.now()
        const full = current.refreshAll
        current.refreshAll = false
        if (full)
            console.debug('directory cache: building')
        const jobs = full ? current.plan.sources.map(path => [path, true] as const) : [...current.dirty]
        // dirty is cleared before scanning; keep active subtrees visible until their recursive scan finishes
        current.updating = new Set(jobs.map(([path]) => path))
        current.dirty.clear()
        const seen = new Set<string>()
        const roots = new Set<string>()
        for (const [path, recursive] of jobs) {
            if (session !== current || quitting) return
            await scan(path, recursive, full || current.plan.modes.has(path) || current.rootWatching.has(path))
            current.updating.delete(path)
        }
        if (full && session === current) {
            for (const path of current.watchFailures.keys())
                if (!roots.has(path))
                    current.watchFailures.delete(path)
            // a failed first read has no snapshot to clean up when the path disappears
            for (const path of current.failures.keys())
                if (!seen.has(path))
                    current.failures.delete(path)
            for (const path of current.directories.keys())
                if (!seen.has(path)) {
                    current.directories.delete(path)
                    current.unavailable.delete(path)
                }
            for (const [path, watcher] of current.watchers)
                if (!seen.has(path) || !current.rootWatching.get(path)) {
                    watcher.close()
                    current.watchers.delete(path)
                }
            for (const path of current.rootWatching.keys())
                if (!seen.has(path))
                    current.rootWatching.delete(path)
            for (const [path, watcher] of current.parents)
                if (!roots.has(path) || !isWatching(current, path)) {
                    watcher.close()
                    current.parents.delete(path)
                }
            for (const path of current.aliases.keys())
                if (!roots.has(path))
                    deleteAlias(current, path)
            const entries = [...current.directories.values()].reduce((total, directory) => total + directory.entries.length, 0)
            console.log(`directory cache: ready in ${((Date.now() - started) / 1000).toFixed(1)}s, ${entries.toLocaleString()} entries in ${current.directories.size.toLocaleString()} directories`)
        }

        async function scan(path: string, recursive: boolean, isRoot=false) {
            if (session !== current || quitting) return
            path = normalizeCachePath(path)
            const watching = isRoot && isWatching(current, path)
            let watchable = watching
            let rootError: string | undefined
            if (isRoot) {
                const source = path
                try {
                    const physical = normalizeCachePath(await realpath(path))
                    if (isExcludedPath(physical)) return
                    const linkedRoot = physical !== source && !current.plan.modes.has(source)
                        ? cacheBoundary(current.boundaries, physical) : undefined
                    if (linkedRoot && !current.boundaries.get(linkedRoot)) return
                    const stats = await statWithTimeout(physical)
                    if (session !== current) return
                    if (!stats.isDirectory()) {
                        current.unavailable.delete(source)
                        current.failures.delete(source)
                        return
                    }
                    const previousTarget = current.aliases.get(path)
                    if (!full && previousTarget && previousTarget !== physical)
                        current.refreshAll = true
                    deleteAlias(current, path)
                    if (physical !== path)
                        setAlias(current, path, physical)
                    // keep the alias for lookups, but let the other source run on its own schedule
                    if (linkedRoot && linkedRoot !== cacheBoundary(current.boundaries, source)) {
                        roots.add(source)
                        if (watchable)
                            watchParent(current, source)
                        return
                    }
                    path = physical
                    // recompute on a full scan since the last watched link to a shared target may be gone
                    if (watching || (full ? !roots.has(path) : !current.rootWatching.has(path)))
                        current.rootWatching.set(path, watching)
                }
                catch (error) {
                    rootError = (error as NodeJS.ErrnoException)?.code
                    path = cachePath(current, path)
                    current.watchers.get(path)?.close()
                    current.watchers.delete(path)
                    current.rootWatching.delete(path)
                    watchable = false
                }
                if (session !== current || quitting) return
                roots.add(source)
                roots.add(path)
                current.watchFailures.delete(path)
                if (watching)
                    watchParent(current, source)
                if (watchable) {
                    watchParent(current, path)
                    ensureWatcher(current, path)
                }
            }
            if (seen.has(path)) return
            seen.add(path)
            const previous = current.directories.get(path)
            const entries: CachedEntry[] = []
            let hasDescriptIon = false
            try {
                const rootStats = process.platform === 'win32' ? await statWithTimeout(path) : undefined
                current.reading = { path, stats: rootStats }
                await walkDir(path, { diskOnly: true, rootStats }, async entry => {
                    if (session !== current || quitting) return null
                    const stats = entry.stats || await statWithTimeout(join(path, entry.name))
                    if (entry.name.length === DESCRIPT_ION.length && entry.name.toLowerCase() === DESCRIPT_ION)
                        hasDescriptIon = true
                    entries.push({
                        name: entry.name, stats,
                        hidden: Boolean(entry.hidden), isLink: Boolean(entry.isLink),
                    })
                })
                if (session !== current || quitting) return
                // publish only complete directories; events arriving during the read remain queued for another pass
                current.directories.set(path, { entries, hasDescriptIon })
                events.emit('directoryCacheUpdated', { path, entries })
                current.failures.delete(path)
                if (!current.dirty.has(path)) {
                    if (hasCacheCoverage(current, path))
                        current.unavailable.delete(path)
                    else
                        current.unavailable.add(path)
                }
            }
            catch (error) {
                if (session !== current) return
                current.unavailable.add(path)
                // a child may disappear between readdir and stat, invalidating the snapshot of its still existing parent
                const err = error as NodeJS.ErrnoException
                const missingPath = !rootError && err?.code === 'ENOENT' && err.path && dirname(err.path) === path ? err.path : undefined
                current.failures.set(path, { code: rootError ?? err?.code, missingPath })
                preserve(path)
                if (watchable) {
                    current.watchers.get(path)?.close()
                    current.watchers.delete(path)
                    ensureWatcher(current, path)
                }
                return
            }
            finally {
                current.reading = undefined
            }
            const names = new Set(entries.filter(isFolder).map(x => x.name))
            for (const entry of previous?.entries || [])
                if (isFolder(entry) && !names.has(entry.name)) {
                    const removed = join(path, entry.name)
                    if (entry.isLink)
                        current.refreshAll = true
                    deleteAlias(current, removed)
                    for (const key of current.failures.keys())
                        if (containsPath(removed, key) && !current.boundaries.has(key))
                            current.failures.delete(key)
                    for (const key of current.directories.keys())
                        if (containsPath(removed, key)) {
                            // a queued event for this deleted subfolder would report a spurious read error
                            if (!full && !current.boundaries.has(key))
                                seen.add(key)
                            current.directories.delete(key)
                            current.unavailable.delete(key)
                        }
                }
            for (const entry of entries) {
                if (!isFolder(entry)) continue
                const child = join(path, entry.name)
                // explicit sources are scheduled separately or excluded
                if (current.boundaries.has(normalizeCachePath(child))) continue
                if (recursive || entry.isLink || !current.directories.has(cachePath(current, child)))
                    await scan(child, recursive, entry.isLink)
            }
        }

        function preserve(path: string) {
            // an unreachable source is not an empty directory; retain its last complete subtree
            for (const entry of current.directories.get(path)?.entries || []) {
                if (!isFolder(entry)) continue
                const child = cachePath(current, join(path, entry.name))
                if (current.boundaries.has(child)) continue
                if (entry.isLink) {
                    roots.add(join(path, entry.name))
                    roots.add(child)
                }
                if (seen.has(child)) continue
                seen.add(child)
                current.unavailable.add(child)
                preserve(child)
            }
        }
    }
}

function isFolder(entry: CachedEntry) {
    return entry.stats.isDirectory()
}

function markDirty(current: Session, path: string, recursive: boolean) {
    // a later file event must not downgrade an already queued subtree refresh
    path = cachePath(current, path)
    if (!included(current, path)) return
    current.dirty.set(path, recursive || current.dirty.get(path) || false)
}

function isWatching(current: Session, path: string) {
    const mode = current.boundaries.get(path)
    if (mode !== undefined) return cachePolicy(mode) === 'watch'
    const root = cacheBoundary(current.rootWatching, path)
    return root !== undefined && current.rootWatching.get(root)!
}

function hasCacheCoverage(current: Session, path: string) {
    // every watched root needs both change and replacement observers before its snapshot is safe to serve
    let foundRoot = false
    let foundWatcher = false
    while (true) {
        const watching = current.rootWatching.get(path)
        if (watching === false && !foundRoot) return true
        if (watching) {
            foundRoot = true
            if (!hasParentWatcher(path)) return false
            for (const alias of current.aliasesByTarget.get(path) || [])
                if (isWatching(current, alias) && !hasParentWatcher(alias)) return false
        }
        if (current.watchers.has(path))
            foundWatcher = true
        const parent = dirname(path)
        if (parent === path) break
        path = parent
    }
    return foundRoot && foundWatcher

    function hasParentWatcher(path: string) {
        return dirname(path) === path || current.parents.has(path)
    }
}

function setAlias(current: Session, alias: string, target: string) {
    deleteAlias(current, alias)
    // a drive missing at startup recorded its failure under the letter, before its target was known
    current.failures.delete(alias)
    current.unavailable.delete(alias)
    current.aliases.set(alias, target)
    addAliasTarget(current, alias, target)
    if ([...current.plan.modes.keys()].some(source => containsPath(alias, source)))
        updateBoundaries(current)
}

function addAliasTarget(current: Session, alias: string, target: string) {
    // keep watcher coverage lookup proportional to path depth instead of the total alias count
    const aliases = current.aliasesByTarget.get(target) || new Set<string>()
    aliases.add(alias)
    current.aliasesByTarget.set(target, aliases)
}

function deleteAlias(current: Session, alias: string) {
    const target = current.aliases.get(alias)
    if (!target) return
    current.aliases.delete(alias)
    if ([...current.plan.modes.keys()].some(source => containsPath(alias, source)))
        updateBoundaries(current)
    const aliases = current.aliasesByTarget.get(target)
    aliases?.delete(alias)
    if (!aliases?.size)
        current.aliasesByTarget.delete(target)
}

function watchParent(current: Session, path: string) {
    path = normalizeCachePath(path)
    // drive roots have no parent to notify us when they return
    if (process.platform === 'win32' && path[1] === ':') {
        const prefix = path.slice(0, 2)
        if (!current.drives.has(prefix))
            current.drives.set(prefix, watchDrive(path, mounted => driveChanged(current, prefix, mounted))!)
    }
    if (current.parents.has(path) || dirname(path) === path) return
    let parent = dirname(path)
    while (true)
        try {
            const child = normalizeCachePath(join(parent, relative(parent, path).split(sep)[0]!))
            // an available ancestor lets missing mount points and replaced roots rejoin the cache later
            const watcher = watch(parent, { recursive: false, persistent: false }, (event, filename) => {
                if (session !== current || event !== 'rename'
                    || filename && normalizeCachePath(join(parent, String(filename))) !== child) return
                watcher.close()
                current.parents.delete(path)
                const root = cachePath(current, path)
                current.watchers.get(root)?.close()
                current.watchers.delete(root)
                current.refreshAll = true
                void current.run()
            })
            watcher.on('error', error => {
                watcher.close()
                current.parents.delete(path)
                watchFailed(current, cachePath(current, path), error)
            })
            current.parents.set(path, watcher)
            return
        }
        catch (error) {
            const ancestor = dirname(parent)
            if (ancestor === parent) {
                watchFailed(current, cachePath(current, path), error)
                return
            }
            parent = ancestor
        }
}

function ensureWatcher(current: Session, path: string) {
    path = normalizeCachePath(path)
    if ([...current.watchers.keys()].some(root => containsPath(root, path))) return
    try {
        const watcher = watch(path, { recursive: true, persistent: false }, async (event, filename) => {
            if (session !== current) return
            if (filename) {
                const changed = normalizeCachePath(join(path, String(filename)))
                // recursive watchers can queue a directory that the initial walk skipped
                if (isExcludedPath(changed)) return
                // NTFS can report our own directory read as a change to its last access time
                if (event === 'change' && current.reading?.path === changed && current.reading.stats) {
                    const before = current.reading.stats
                    current.reading.stats = undefined
                    const after = await statWithTimeout(changed).catch(() => undefined)
                    if (session !== current) return
                    if (after && after.atimeMs !== before.atimeMs && after.ctimeMs === before.ctimeMs
                        && after.mtimeMs === before.mtimeMs && after.ino === before.ino) return
                }
                // enabled subfolders can use an ancestor's notifications without requesting their own watcher
                markDirty(current, dirname(changed), false)
                // a replacement may have no snapshot or may point to a new target
                if (event === 'rename' && current.plan.modes.get(changed) === true)
                    current.dirty.set(changed, true)
                else if (current.directories.has(changed))
                    markDirty(current, changed, event === 'rename')
            }
            else {
                markDirty(current, path, true)
                // the ancestor scan stops at explicitly configured subfolders
                for (const [source, mode] of current.plan.modes)
                    if (mode === true && containsPath(path, source))
                        current.dirty.set(source, true)
            }
            void current.run()
        })
        watcher.on('error', error => {
            watcher.close()
            current.watchers.delete(path)
            current.unavailable.add(path)
            watchFailed(current, path, error)
            // retry on the next full refresh; immediate retries can loop on unsupported filesystems
        })
        current.watchers.set(path, watcher)
    }
    catch (error) {
        watchFailed(current, path, error)
    }
}

function watchFailed(current: Session, path: string, error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code) current.watchFailures.set(path, code)
}
