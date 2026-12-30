import { KvStorage } from '@rejetto/kvstorage'
import { access, rename } from 'fs/promises'
import { getOrSet, tryJson } from './cross'
import { onProcessExit } from './first'
import { utimes } from 'node:fs/promises'
import { sameDiskEntryWithTimeout, statWithTimeout } from './util-files'
import { IS_WINDOWS } from './const'
import { join, relative, resolve, sep } from 'path'
import { nativeFileAttr } from './nativeFileAttr'
import { diskPathKey } from './diskNames'

const FN = 'file-attr.kv'
// index spellings only, since replacing a file or remounting its volume can change its identity
const spellings = new Map<string, Set<string>>()
class FileAttrStorage extends KvStorage {
    override put(...args: Parameters<KvStorage['put']>) {
        const writing = super.put(...args)
        // pending writes are immediately visible to readers, including deletions
        indexKey(args[0])
        void writing.catch(() => indexKey(args[0]))
        return writing
    }
}
export const fileAttrDb = new FileAttrStorage({ defaultPutDelay: 1000, maxPutDelay: 5000 })
fileAttrDb.on('open', () => {
    spellings.clear()
    for (const key of fileAttrDb.keys()) indexKey(key)
})
onProcessExit(() => fileAttrDb.close())
fileAttrDb.open(FN).catch(e =>
    console.error(String(e)))
const FILE_ATTR_PREFIX = 'user.hfs.' // user. prefix to be linux compatible
const FILE_ATTR_KEY_SEPARATOR = '|'
export const ATTR_UPLOADER = 'uploader'

function indexKey(key: string) {
    const entry = splitFileAttrKey(key)
    if (!entry) return
    const bucket = diskPathKey(entry.filePath)
    if (fileAttrDb.has(key))
        getOrSet(spellings, bucket, () => new Set<string>()).add(key)
    else {
        const paths = spellings.get(bucket)
        paths?.delete(key)
        if (!paths?.size) spellings.delete(bucket)
    }
}

async function storedKey(path: string, attr: string) {
    const key = fileAttrKey(path, attr)
    if (!spellings.size) return key
    const candidates = spellings.get(diskPathKey(path))
    let matched: string | undefined
    for (const other of candidates || []) {
        const entry = splitFileAttrKey(other)!
        if (entry.attr !== attr || other !== key && !await sameDiskEntryWithTimeout(path, entry.filePath)) continue
        // old databases may contain conflicting approvals for two spellings of a single file
        if (matched) throw Error("Ambiguous file metadata")
        matched = other
    }
    return matched ?? key
}

/* @param v must be JSON-able or undefined */
export async function storeFileAttr(path: string, k: string, v: any, fallbackPath = path) {
    const s = await statWithTimeout(path).catch(() => null)
    const key = await storedKey(path, k)
    const fallbackKey = fallbackPath === path ? key : await storedKey(fallbackPath, k)
    // an empty native value may read back as missing, so store an explicit tombstone
    if (s && await nativeFileAttr?.set(path, FILE_ATTR_PREFIX + k, JSON.stringify(v ?? null)).then(() => 1, () => 0)) {
        if (IS_WINDOWS)
            await utimes(path, s.atime, s.mtime) // wait before callers can rename or delete the file, otherwise restoring timestamps can race with them
        // a successful native write supersedes any value from a previous fallback
        if (fileAttrDb.isOpen() && fileAttrDb.has(key))
            await fileAttrDb.put(key, undefined, { delay: 0 }).catch(console.error)
        // replace stale destination metadata so it cannot be read if the new native attribute is unavailable
        if (fallbackKey === key || !fileAttrDb.isOpen() || !fileAttrDb.has(fallbackKey))
            return true
    }
    // uploads and extracted entries wait for metadata before publishing each file
    const immediate = k === ATTR_UPLOADER || fallbackPath !== path
    return fileAttrDb.put(fallbackKey, v, immediate ? { delay: 0 } : undefined).then(() => true, (e: any) => {
        console.error("Couldn't store metadata on", path, String(e.message || e))
        return false
    })
}

export async function renameWithFileAttr(from: string, to: string, k: string, value: unknown) {
    const key = await storedKey(to, k)
    const previous = fileAttrDb.isOpen() ? await fileAttrDb.get(key) : undefined
    try {
        // native attributes follow rename; fallback metadata must already use the final path before replacing any bytes
        if (!await storeFileAttr(from, k, value, to))
            throw Error("Could not store file metadata")
        await rename(from, to)
    }
    catch (error) {
        // a rejected KV write can still change its in-memory value, so preparation failures need rollback too
        if (fileAttrDb.isOpen())
            await fileAttrDb.put(key, previous, { delay: 0 }).catch(console.error)
        throw error
    }
}

export async function loadFileAttr(path: string, k: string, target?: string) {
    // only native attributes follow the target, the fallback database is keyed by the original path
    const value = await nativeFileAttr?.get(path, FILE_ATTR_PREFIX + k, target).catch(() => null)
    if (value == null) {
        if (!fileAttrDb.isOpen()) return
        // a lookup failure or conflicting approvals must not be interpreted as a file with no metadata
        const key = await storedKey(path, k)
        return await fileAttrDb.get(key).catch(console.error) ?? undefined
    }
    // older HFS versions cleared an attribute by writing zero bytes, overriding any stale database value
    return value.length ? tryJson(value.toString()) ?? undefined : undefined
}

// remove file-attr for files that don't exist anymore
export async function purgeFileAttr() {
    let n = 0
    await Promise.all(Array.from(fileAttrDb.keys()).map(k => {
        const fn = splitFileAttrKey(k)?.filePath
        return fn && access(fn).catch(() => {
            n++
            return fileAttrDb.del(k)
        })
    }))
    if (n)
        await fileAttrDb.rewrite()
    console.log(`Removed ${n} entrie(s)`)
}

// resolve source spellings while the original entry still exists, then commit only after the filesystem succeeds
export async function prepareFileAttrChange(from: string, to?: string, recursive=true) {
    if (!fileAttrDb.isOpen() || !fileAttrDb.size() || from === to) return
    const { found: affected } = await under(from)
    const { found: replaced, unmatched } = to ? await under(to) : { found: [], unmatched: [] }
    if (!affected.length && !replaced.length && !unmatched.length) return
    const keep = new Set<string>()
    const writes = to ? await Promise.all(affected.map(async ({ key, rel, attr }) => {
        const target = fileAttrKey(join(to, rel), attr)
        if (keep.has(target)) throw Error("Ambiguous file metadata")
        keep.add(target)
        return { key, target, attr, value: await fileAttrDb.get(key) }
    })) : []
    return async (uploadAlreadySaved=false) => {
        try {
            await Promise.all(writes.map(async ({ key, target, attr, value }) => {
                if (uploadAlreadySaved && attr === ATTR_UPLOADER) return
                try { await fileAttrDb.put(target, value, { delay: 0 }) }
                catch (error) {
                    // retain the source for recovery, without keeping the replaced file's approval
                    keep.delete(target)
                    keep.add(key)
                    console.error("Couldn't move file metadata", key, target, String(error))
                }
            }))
            // an orphaned spelling may only become an alias after the destination exists
            const oldEntries = to && unmatched.length ? replaced.concat((await under(to, unmatched)).found) : replaced
            const remove = new Set(affected.map(x => x.key))
            for (const { key, attr } of oldEntries) {
                // comments can survive replacement, approval belongs to the individual upload
                if (attr === ATTR_UPLOADER ? !uploadAlreadySaved : affected.length)
                    remove.add(key)
            }
            for (const key of keep) remove.delete(key)
            await Promise.all(Array.from(remove, key => fileAttrDb.put(key, undefined, { delay: 0 })))
        }
        // metadata sync must not report a completed filesystem operation as failed
        catch (error) { console.error("Couldn't update file metadata", from, to, String(error)) }
    }

    function* keysUnder(prefix: string) {
        yield* spellings.get(prefix) || []
        if (recursive)
            for (const [bucket, keys] of spellings)
                if (bucket.startsWith(prefix + sep)) yield* keys
    }

    async function under(path: string, candidates?: string[]) {
        const prefix = diskPathKey(path)
        const depth = prefix.split(sep).length
        const matches = new Map<string, boolean>()
        const found = []
        const unmatched: string[] = []
        for (const key of candidates || keysUnder(prefix)) {
            const { filePath, attr } = splitFileAttrKey(key)!
            const parent = resolve(filePath).split(sep).slice(0, depth).join(sep)
            if (!matches.has(parent))
                matches.set(parent, await sameDiskEntryWithTimeout(path, parent))
            if (matches.get(parent))
                found.push({ key, attr, rel: relative(parent, filePath) })
            else
                unmatched.push(key)
        }
        return { found, unmatched }
    }
}

function splitFileAttrKey(key: string) {
    const i = key.lastIndexOf(FILE_ATTR_KEY_SEPARATOR)
    if (i < 0)
        return
    return {
        key,
        filePath: key.slice(0, i),
        attr: key.slice(i + 1)
    }
}

function fileAttrKey(path: string, attr: string) {
    return path + FILE_ATTR_KEY_SEPARATOR + attr
}
