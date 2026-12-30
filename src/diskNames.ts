import type { StatsFs } from 'node:fs'
import { lstat, readdir, statfs } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import _ from 'lodash'
import { getOrSet } from './cross'

const MSDOS_SUPER_MAGIC = 0x4d44
const pendingStatfs = new Map<string, Promise<StatsFs | undefined>>()

// FAT can also ignore trailing dots or spaces, but only the live filesystem can confirm a match
export function diskNameKey(name: string) {
    return name.normalize().toUpperCase().replace(/[. ]+$/, '')
}

export function diskPathKey(path: string) {
    return resolve(path).split(sep).map(diskNameKey).join(sep)
}

// compare live directory entries, without following a final symlink or persisting volatile inode numbers
export async function sameDiskEntry(a: string, b: string): Promise<boolean> {
    if (resolve(a) === resolve(b)) return true
    const [left, right] = await Promise.all([entry(a), entry(b)])
    if (!left || !right || left.dev !== right.dev || left.ino !== right.ino) return false
    if (left.ino && (left.isDirectory() || left.nlink === BigInt(1))) return true
    // hard links are separate entries even when they refer to the same file
    if (!await sameDiskEntry(dirname(a), dirname(b))) return false
    if (basename(a) === basename(b)) return true
    const names = await readdir(dirname(a))
    if (names.includes(basename(a)) && names.includes(basename(b))) return false
    if (!left.ino) throw Error("Cannot determine file identity")
    return true
}

function entry(path: string) {
    return lstat(path, { bigint: true }).catch(ignoreMissing)
}

function ignoreMissing(error: NodeJS.ErrnoException) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return undefined
}

// Linux realpath can keep the requested spelling, even when readdir publishes a different name
export async function resolveDiskName(parent: string, name: string, deadline=Infinity) {
    const path = join(parent, name)
    const plain = name.replace(/\.+$/, '')
    if (plain && plain !== name && await sameDiskEntry(path, join(parent, plain)))
        name = plain

    // VFAT can generate 8.3 aliases without a tilde when mounted with nonumtail
    if (process.platform !== 'linux' || !/^[^ .]{1,8}(?:\.[^ .]{1,3})?$/u.test(name)) return name
    // a directory can be remounted, so share only the check in progress
    const volume = await getOrSet(pendingStatfs, parent, () =>
        statfs(parent).catch(ignoreMissing).finally(() => pendingStatfs.delete(parent)))
    if (volume?.type !== MSDOS_SUPER_MAGIC) return name
    const requested = await entry(path)
    if (!requested) return name
    const names = await readdir(parent)
    if (names.includes(name)) return name
    const { dev, ino } = requested
    const folded = diskNameKey(name)
    // preserve case-only rename requests, which already share a metadata lookup key
    const caseMatch = names.find(other => diskNameKey(other) === folded)
    if (caseMatch && await matches(caseMatch)) return name

    // a common prefix is a useful hint, but FAT also generates shortened names with a hash
    const prefix = folded.split(/[.~]/, 1)[0]!
    for (const group of _.partition(names, other => diskNameKey(other).replace(/[. ]/g, '').startsWith(prefix)))
        for (const other of group)
            if (await matches(other)) return other
    throw Error("Cannot determine FAT filename")

    async function matches(other: string) {
        // stop issuing new filesystem operations once the caller has timed out
        if (Date.now() >= deadline) throw Error("timeout")
        const candidate = await entry(join(parent, other))
        return ino && candidate?.dev === dev && candidate.ino === ino
    }
}
