// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { FSWatcher, watch } from 'fs'
import fs from 'fs/promises'
import { readFileWithBusyRetry } from './util-files'
import { watchDrive } from './watchDrive'
import { debounceAsync } from './debounceAsync'
import { BetterEventEmitter } from './events'

type WatchLoadCanceller = () => void

interface Options { failedOnFirstAttempt?: (error: unknown) => void, immediateFirst?: boolean }

type WriteFile = (data: string, options?: { reparse: boolean }) => Promise<void>
interface WatchLoadReturn { unwatch:WatchLoadCanceller, save: WriteFile, emitter: BetterEventEmitter, getText: () => string | undefined, getPath: () => string }
export function watchLoad(path:string, parser:(data:any)=>void|Promise<void>, { failedOnFirstAttempt, immediateFirst }:Options={}): WatchLoadReturn {
    let doing = false
    let stopped = false
    let watcher: FSWatcher | undefined
    const debounced = debounceAsync<true>(load, { wait: 500, maxWait: 1000, reuseRunning: true, cancelable: true })
    let retry: NodeJS.Timeout
    let lastWatchError: string | undefined
    let last: string | undefined
    const emitter = new BetterEventEmitter()
    const save = debounceAsync(async (data: string, { reparse=false }={}) => {
        if (doing)
            await debounced.isWorking()
        await fs.writeFile(path, data, 'utf8')
        last = data
        if (reparse)
            await parser(data)
        emitter.emit('change', last)
    })
    const stopDriveWatch = watchDrive(path, mounted => {
        stop()
        if (mounted) {
            stopped = false
            install()
            // a file deleted while offline has no watcher to deliver the deletion
            if (!watcher && last)
                void debounced()
        }
    })
    install(true)
    return { unwatch, save, emitter, getText: () => last, getPath: () => path }

    function install(first=false) {
        if (stopped) return
        try {
            watcher = watch(path, () => {
                if (!save.isWorking())
                    void debounced()
            })
            lastWatchError = undefined
            debounced().catch(x=>x)
            if (immediateFirst && first)
                void debounced.flush()
        }
        catch(error) {
            const message = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? undefined : String(error)
            // retries should report changes in the failure without repeating the same error indefinitely
            if (message && message !== lastWatchError)
                console.error("Error watching", path, ": ", message)
            lastWatchError = message
            retry = setTimeout(install, 3_000) // manual watching until watch is successful
            if (first)
                failedOnFirstAttempt?.(error)
        }
    }

    function unwatch() {
        stopDriveWatch?.()
        stop()
    }

    function stop() {
        // a pending or running load must not resurrect a stopped watcher
        stopped = true
        debounced.cancel!()
        closeWatcher()
    }

    function closeWatcher() {
        watcher?.close()
        clearTimeout(retry)
        watcher = undefined
    }

    async function load(){
        if (doing) return
        const saving = save.flush() // saves started after this handoff wait for the read, while we wait only for the save captured here
        doing = true
        try {
            await saving // apply pending saves first
            const text = await readFileWithBusyRetry(path).catch(e => { // ignore read errors
                if (e.code === 'EPERM')
                    console.error("Missing permissions on file", path) // warn user, who could be clueless about this problem
                // keep the last good content on transient read failures so we don't apply accidental "empty file" state
                if (e.code === 'ENOENT')
                    return ''
                throw e
            })
            if (stopped)
                return
            if (text === last)
                return
            last = text
            emitter.emit('change', last)
            console.debug('Loaded', path)
            closeWatcher(); install() // reinstall, as the original file could have been renamed. We watch by the name.
            await parser(text)
        }
        catch(e) {
            console.error("Error loading", path, String(e))
        }
        finally {
            doing = false
        }
    }
}
