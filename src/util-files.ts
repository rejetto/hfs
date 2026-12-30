// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { access, chmod, lstat, mkdir, readFile, stat } from 'fs/promises'
import { CFG, Promisable, try_, wait, isWindowsDrive, haveTimeout } from './cross'
import { defineConfig } from './config'
import { watchDrive } from './watchDrive'
import { createWriteStream, mkdirSync, watch, ftruncate, Stats } from 'fs'
import { basename, dirname, win32 } from 'path'
import glob from 'fast-glob'
import { IS_WINDOWS } from './const'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { expiringCache } from './expiringCache'
import { getStatWorker } from './stat'
import unzipper from 'unzipper'
import { warnIfUnicodePathError } from './filePathErrors'
import { isExcludedPath } from './pathExclusions'
import { resolveDiskName, sameDiskEntry } from './diskNames'

const fileTimeout = defineConfig(CFG.file_timeout, 3, x => x * 1000)
// a smart (and a bit arbitrary) way to decide if we need the stat-workers functionality. Without it, we may be a bit faster. We'll see with experience if we need a dedicated configuration.
const disableStatWorkers = Number(process.env.UV_THREADPOOL_SIZE) >= 10
const resolveRelativePaths = IS_WINDOWS && Boolean(process.versions.bun)

// Bun on Windows mishandles relative paths in recursive mkdir/rm and long relative paths in stat/open
export function fsPath(path: string) {
    return resolveRelativePaths && path && !win32.isAbsolute(path) ? win32.resolve(path) : path
}

export function sameDiskEntryWithTimeout(a: string, b: string) {
    return haveTimeout(fileTimeout.compiled(), sameDiskEntry(a, b))
}

export function resolveDiskNameWithTimeout(parent: string, name: string) {
    if (IS_WINDOWS || process.platform !== 'linux' && !name.endsWith('.')) return name
    const timeout = fileTimeout.compiled()
    return haveTimeout(timeout, resolveDiskName(parent, name, Date.now() + timeout))
}

// some paths (mostly offline networked ones) can take 20+ seconds to fail
export async function statWithTimeout(path: string, mode: 'stat' | 'lstat' = 'stat') {
    path = fsPath(path)
    // with just 4 requests we saturate the default UV_THREADPOOL_SIZE, blocking even local fs operations, so we move all UNC requests to worker threads
    const workerKey = !disableStatWorkers && IS_WINDOWS && getUncHost(path) // pool requests by server name
    const op = mode === 'lstat' ? lstat(path) : workerKey ? getStatWorker(workerKey)(path) : stat(path)
    try {
        return await haveTimeout(fileTimeout.compiled(), op)
    }
    catch (error) {
        void warnIfUnicodePathError(error as NodeJS.ErrnoException, path)
        throw error
    }
}

export function getUncHost(path: string) {
    return /^\\\\([^\\]+)\\/.exec(path)?.[1]
}

export async function isDirectory(path: string) {
    try { return (await statWithTimeout(path)).isDirectory() }
    catch {}
}

export async function readFileWithBusyRetry(path: string): Promise<string> {
    return readFile(path, 'utf8').catch(e => {
        if ((e as any)?.code !== 'EBUSY')
            throw e
        console.debug('Busy')
        return wait(100).then(()=> readFileWithBusyRetry(path))
    })
}

export function watchDir(dir: string, cb: ()=>void, atStart=false) {
    let watcher: ReturnType<typeof watch> | undefined
    let paused = false
    const stopDriveWatch = watchDrive(dir, mounted => {
        close()
        if (mounted) {
            install()
            controlledCb()
        }
    })
    install()
    if (atStart)
        controlledCb()
    return {
        working() { return Boolean(watcher) },
        stop() {
            stopDriveWatch?.()
            close()
        },
        pause() { paused = true },
        unpause() { paused = false },
    }

    function install() {
        try {
            watcher = watch(dir, controlledCb)
        }
        catch {
            // watch the parent until the target directory exists
            const base = basename(dir)
            try {
                watcher = watch(dirname(dir), (event, name) => {
                    if (name !== base) return
                    try {
                        const child = watch(dir, controlledCb)
                        watcher?.close()
                        watcher = child
                    }
                    catch {}
                    controlledCb()
                })
            }
            catch (e) {
                console.debug(String(e))
            }
        }
    }

    function close() {
        watcher?.close()
        watcher = undefined
    }

    function controlledCb() {
        if (!paused)
            cb()
    }
}

export function hasDirTraversal(s?: string) {
    return s && /(^|[/\\])\.\.($|[/\\])/.test(s)
}

// apply this to paths that may contain \ as separator (not supported by fast-glob) and other special chars to be escaped (parenthesis)
export function escapeGlobPath(path: string) {
    return glob.escapePath(path.replace(/\\/g, '/'))
}

export async function unzip(stream: Readable, cb: (path: string) => Promisable<false | string>, options?: {
    write: (entry: unzipper.Entry, dest: string) => Promise<void>
    onInvalid: (path: string) => void
}) {
    const extracted = new Map<string, string>()
    let chain = Promise.resolve()
    let active: unzipper.Entry | undefined
    let failure: Error | undefined
    const parser = unzipper.Parse()
    stream.once('error', e => parser.destroy(e)) // pipe doesn't forward source errors, so make the parser reject and release its resources
    return new Promise((resolve, reject) => {
        function fail(e: Error) {
            failure = e
            active?.destroy(e)
            stream.destroy()
            parser.destroy()
            // wait for the writer cleanup before exposing a failed job as finished
            void chain.then(() => reject(e), reject)
        }
        stream.pipe(parser)
            .on('close', () => chain.then(value => failure ? reject(failure) : resolve(value), reject))
            .on('error', fail)
            .on('entry', (entry: unzipper.Entry) =>
                chain = chain.then(async () => {
                    if (failure) return
                    active = entry
                    entry.once('error', () => {}) // the parser can fail before the asynchronous destination callback returns
                    const { path, type } = entry
                    if (hasDirTraversal(path) || win32.isAbsolute(path) || /^[a-z]:/i.test(path)) {
                        options?.onInvalid(path)
                        return entry.autodrain().promise()
                    }
                    const dest = await (options ? cb(path) : try_(() => cb(path), e => console.warn(String(e))))
                    if (failure) return
                    if (!dest || type !== 'File')
                        return entry.autodrain().promise()
                    if (options)
                        return options.write(entry, dest)
                    extracted.set(path, dest)
                    console.debug('Unzip', dest)
                    // keep writes serialized so archive entries can't race while callers map paths asynchronously
                    await pipeline(entry, await createSafeWriteStream(dest))
                }).catch(fail))
            // unix modes live in the central directory, so we reapply them after the file stream has been written
            .on('entryInCentral', (entry: any) =>
                chain = chain.then(async () => {
                    if (failure || entry.type !== 'File') return
                    const dest = extracted.get(entry.path)
                    if (dest && entry.unixAttrs)
                        await chmod(dest, entry.unixAttrs).catch(() => {})
                }))
    })
}

export async function ensureParentFolder(path: string, dirnameIt=true) {
    if (dirnameIt)
        path = dirname(path)
    if (isWindowsDrive(path)) return
    try {
        await mkdir(fsPath(path), { recursive: true })
        return true
    }
    catch {
        return false
    }
}

export function createFileWithPath(path: string, options?: Parameters<typeof createWriteStream>[1]) {
    path = fsPath(path)
    const folder = dirname(path)
    if (!isWindowsDrive(folder)) // can't use prepareFolder because it's async
        try { mkdirSync(folder, { recursive: true }) }
        catch {
            return
        }
    return createWriteStream(path, options)
}

export async function createSafeWriteStream(path: string, options?: Parameters<typeof createWriteStream>[1]) {
    path = fsPath(path)
    await ensureParentFolder(path)
    return new Promise<ReturnType<typeof createWriteStream>>((resolve, reject) => {
        const first = createWriteStream(path, options)
            .on('open', () => resolve(first))
            .on('error', (e: any) => {
                if (!IS_WINDOWS || e.code !== 'EPERM')  // Windows throws EPERM for hidden files with flags 'w' and 'a'
                    return reject(e)
                if (typeof options === 'string')
                    options = { encoding: options }
                else
                    options ||= {}
                if (options.flags && options.flags !== 'w') // we only handle the 'w' case
                    return reject(e)
                options.flags = 'r+'
                const second = createWriteStream(path, options)
                    .on('open', fd => ftruncate(fd, 0, () => resolve(second)))
                    .on('error', reject)
            })
    })
}

export function isValidFileName(name: string, acceptUnreadable=false) {
    return name && name !== '.' && !isExcludedPath(name) && !(IS_WINDOWS ? !isValidWindowsFileName(name) : /\//.test(name)) && !hasDirTraversal(name)
        && (acceptUnreadable || !/[\u0000-\u001F\u007F]/.test(name))
}

export function isValidWindowsFileName(name: string) {
    return !/[/:"*?<>|\\]/.test(name)
        && !/[. ]$/.test(name)
        // windows treats these legacy DOS device names as device paths even when an extension is present
        && !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i.test(name)
}

export function exists(path: string) {
    return access(path).then(() => true, () => false)
}

// parse a file, caching unless timestamp has changed
export interface CachedFile<T> { stats: Stats, content: T }
export const parseFileCache = new Map<string, { stats: Stats, lastCheck: number, content: Promise<unknown> }>()
const fileStatFailures = expiringCache<unknown>(100)
export function invalidateFileCache(path: string) {
    // local writes must be visible immediately, including creation after a cached failure
    parseFileCache.delete(path)
    fileStatFailures.delete(path)
}

export async function loadFileCached<T>(path: string, loader: (path: string) => T, minInterval=0) {
    if (fileStatFailures.has(path))
        throw fileStatFailures.get(path)
    const cached = parseFileCache.get(path)
    const now = Date.now()
    if (cached && now - cached.lastCheck < minInterval)
        return { stats: cached.stats, content: await cached.content } as CachedFile<Awaited<T>>
    const stats = await statWithTimeout(path).catch(e => {
        if (e?.message === 'timeout' && cached)
            return cached.stats // on timeout (e.g. thread pool saturated), serve cache if any
        // missing comment files would otherwise be probed again for every directory entry
        fileStatFailures.try(path, () => e)
        throw e
    })
    if (cached)
        cached.lastCheck = now
    if (cached && Number(stats.mtime) === Number(cached.stats.mtime))
        return { stats, content: await cached.content } as CachedFile<Awaited<T>>
    const content = Promise.resolve(loader(path))
    parseFileCache.set(path, { stats, content, lastCheck: now })
    return { stats, content: await content } as CachedFile<Awaited<T>>
}

export async function parseFile<T>(path: string, parse: (raw: Buffer) => T, skipStatIfFresherThan=0) {
    return loadFileCached(path, () => readFile(path).then(parse), skipStatIfFresherThan)
}
