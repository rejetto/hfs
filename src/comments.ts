import { defineConfig } from './config'
import { dirname, basename, join } from 'path'
import { CFG } from './cross'
import { parseFile, parseFileCache, createSafeWriteStream, exists, invalidateFileCache } from './util-files'
import { loadFileAttr, singleWorkerFromBatchWorker, storeFileAttr } from './misc'
import _ from 'lodash'
import iconv from 'iconv-lite'
import { rm } from 'node:fs/promises'
import { finished } from 'stream/promises'
import { expiringCache } from './expiringCache'
import events from './events'

export const DESCRIPT_ION = 'descript.ion'
export const DESCRIPT_ION_ALT = 'DESCRIPT.ION'
const commentsStorage = defineConfig<'' | 'attr' | 'attr+ion'>(CFG.comments_storage, '',
        v => ['', 'attr+ion'].includes(v)) // compiled tell us if we are using descript.ion
const descriptIonEncoding = defineConfig(CFG.descript_ion_encoding, 'utf8')

export function usingDescriptIon() {
    return commentsStorage.compiled()
}

export function usingCommentAttributes() {
    return Boolean(commentsStorage.get())
}

const COMMENT_ATTR = 'comment'

export async function getCommentFor(path?: string, parentHasDescriptIon = true, target?: string): Promise<string | undefined> {
    if (!path) return
    const fromAttr = usingCommentAttributes() ? await loadFileAttr(path, COMMENT_ATTR, target) : undefined
    if (fromAttr || !parentHasDescriptIon || !usingDescriptIon())
        return fromAttr || undefined
    return readDescriptIon(dirname(path)).then(x => x.get(basename(path)) || undefined, () => undefined)
}

export async function setCommentFor(path: string, comment: string) {
    if (usingCommentAttributes())
        return prep(storeFileAttr(path, COMMENT_ATTR, comment || undefined)).then(v => {
            if (v)
                void setCommentDescriptIon(path, '').catch(() => {})
            return v
        })
    // should we also remove from file-attr, similarly as above we remove from descript.ion? not sure, but for the time we won't because #1 storeFileAttr is not really deleting, and we would store a lot of empty attributes, #2 more people will switch from descript.ion to attr (because introduced later) than the opposite
    return prep(setCommentDescriptIon(path, comment))

    function prep(p: Promise<any>): Promise<boolean> {
        return p.then(v => v !== false, (e: any) => {
            console.error(`${comment ? "Error setting comment" : "Error removing comment"}: ${String(e)}`)
            return false
        })
    }
}

// descript.ion entries are keyed by name inside their folder, so they don't follow a file that is renamed or moved
export async function moveCommentFor(from: string, to: string) {
    const comment = await getCommentFor(from)
    /* By choice, we only replace the comment of the destination with the one of the source:
       if the source has none, a file that gets overwritten leaves its comment to the new content. */
    if (!comment) return
    // the destination is written last because the two paths may be the same file (case-only rename, aliases, same folder)
    const clearing = setCommentFor(from, '')
    // changes to the same descript.ion requested together are applied in order with a single write, so in that case we don't wait:
    // otherwise the file would be deleted and created again. This is not true for file attributes, or for 2 folders,
    // which are written independently even when they are the same folder reached by different paths.
    const sameFile = !commentsStorage.get() && dirname(from) === dirname(to)
    if (!sameFile)
        await clearing
    const stored = await setCommentFor(to, comment)
    await clearing
    if (!stored)
        await setCommentFor(from, comment) // better misplaced than lost
}

const setCommentDescriptIon = singleWorkerFromBatchWorker((jobs: [path: string, comment: string][]) => {
    const byFolder = _.groupBy(jobs, job => dirname(job[0])) // jobs in the same folder share one write and its success or failure
    const resultByFolder = _.mapValues(byFolder, async (jobs, folder) => {
        let creating = false
        const comments = await readDescriptIon(folder).catch(e => {
            if (e?.code !== 'ENOENT') throw e
            creating = true
            return new Map()
        })
        for (const [path, comment] of jobs) {
            const file = basename(path) // a root folder already ends with the separator, so don't count on its length
            if (!comment)
                comments.delete(file)
            else
                comments.set(file, comment)
        }
        const path = await filePathHelper(folder)
        if (!comments.size) {
            await rm(path, { force: true })
            invalidateFileCache(path)
            return
        }
        // encode comments in descript.ion format
        const ws = await createSafeWriteStream(path)
        comments.forEach((comment, filename) => {
            const multiline = comment.includes('\n')
            const line = (filename.includes(' ') ? `"${filename}"` : filename)
                + ' ' + (multiline ? comment.replaceAll('\n', '\\n') : comment)
            ws.write( iconv.encode(line, descriptIonEncoding.get()) )
            if (multiline)
                ws.write(MULTILINE_SUFFIX, 'binary')
            ws.write('\n')
        })
        ws.end()
        await finished(ws)
        invalidateFileCache(path)
        if (creating)
            events.emit('commentFileCreated', path)
    })
    return jobs.map(([path]) => resultByFolder[dirname(path)])
})

export function areCommentsEnabled() {
    return true // true since we introduced comments in file-attr
}

async function filePathHelper(folder: string) {
    const main = join(folder, DESCRIPT_ION)
    const alt = join(folder, DESCRIPT_ION_ALT)
    return await exists(alt) && !await exists(main) ? alt : main
}

const MULTILINE_SUFFIX = Buffer.from([4, 0xC2])
const pathCache = expiringCache<Promise<string>>(2_000)
const pendingReads = new Map<string, Promise<Map<string, string>>>()
// this can be called many times when listing a folder, and we want to also not check too often as it can be expensive, especially on a networked drive
async function readDescriptIon(path: string) {
    const file = await pathCache.try(path, filePathHelper)
    // concurrent attribute misses can reach the same file before parseFile has cached its first stat
    const pending = pendingReads.get(file)
    if (pending) return pending
    const read = parseFile(file, parse, 2000).then(x => x.content)
    pendingReads.set(file, read)
    try { return await read }
    finally { pendingReads.delete(file) }

    function parse(raw: Buffer) {
        // for simplicity, we "remove" the sequence MULTILINE_SUFFIX before iconv.decode messes it up
        for (let i=0; i<raw.length; i++)
            if (raw[i] === MULTILINE_SUFFIX[0] && raw[i+1] === MULTILINE_SUFFIX[1] && [undefined,13,10].includes(raw[i+2]))
                raw[i] = raw[i+1] = 10
        // decoding could also be done with native TextDecoder.decode, but we need iconv for the encoding anyway
        const decoded = iconv.decode(raw, descriptIonEncoding.get())
        const ret = new Map(decoded.split('\n').map(line => {
            const quoted = line[0] === '"' ? 1 : 0
            const i = quoted ? line.indexOf('"', 2) + 1 : line.indexOf(' ')
            const fn = line.slice(quoted, i - quoted)
            const comment = line.slice(i + 1).replaceAll('\\n', '\n')
            return [fn, comment]
        }))
        ret.delete('')
        return ret
    }
}

descriptIonEncoding.sub(() => { // invalidate cache at encoding change
    for (const k of parseFileCache.keys())
        if (k.endsWith(DESCRIPT_ION) || k.endsWith(DESCRIPT_ION_ALT))
            parseFileCache.delete(k)
})
