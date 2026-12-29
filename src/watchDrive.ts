import { win32 } from 'node:path'
import fswin from 'fswin'
import { isWindowsDrive, repeat } from './cross'
import { debounceAsync } from './debounceAsync'
import { isDirectory } from './util-files'

type DriveListener = (mounted: boolean) => void
const watchedDrives = new Map<string, { type?: fswin.DriveType | null, listeners: Set<DriveListener> }>()
let stopPolling: (() => void) | undefined

// Windows can silently leave fs.watch attached to the old volume after a drive letter returns
export function watchDrive(path: string, listener: DriveListener) {
    if (process.platform !== 'win32') return
    const prefix = win32.resolve(path).slice(0, 2).toLowerCase()
    if (!isWindowsDrive(prefix)) return
    let drive = watchedDrives.get(prefix)
    if (!drive) {
        drive = { listeners: new Set() }
        watchedDrives.set(prefix, drive)
        if (stopPolling)
            void checkDrives() // establish the baseline for a new letter before the next poll
        else
            stopPolling = repeat(5000, checkDrives)
    }
    const { listeners } = drive
    listeners.add(listener)
    return () => {
        if (!listeners.delete(listener) || listeners.size) return
        watchedDrives.delete(prefix)
        if (!watchedDrives.size) {
            stopPolling?.()
            stopPolling = undefined
        }
    }
}

const checkDrives = debounceAsync(async () => {
    const drives = await fswin.getLogicalDriveListAsync()
    if (!drives) return
    for (const [prefix, drive] of watchedDrives) {
        let type: fswin.DriveType | null = drives[prefix[0]!.toUpperCase()] ?? null
        if (drive.type === type) continue
        // Windows can assign the letter before the volume is readable, so retry on the next poll
        if (type && !await isDirectory(prefix + win32.sep))
            type = null
        const previous = drive.type
        drive.type = type
        if (previous === undefined || previous === type) continue
        // a plugin can replace its own file watchers during notification
        for (const listener of [...drive.listeners])
            if (drive.listeners.has(listener))
                listener(Boolean(type))
    }
})
