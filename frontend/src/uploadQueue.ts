import {
    HTTP_CONFLICT, HTTP_MESSAGES, HTTP_PAYLOAD_TOO_LARGE, HTTP_RANGE_NOT_SATISFIABLE, HTTP_INSUFFICIENT_STORAGE,
    HTTP_PRECONDITION_FAILED, UPLOAD_TEMP_HASH, MTIME_CHECK, UPLOAD_KEEP_ALIVE_SECONDS,
    buildUrlQueryString, dirname, getHFS, pathEncode, pendingPromise, prefix, randomId, tryJson, wait, with_,
} from '@hfs/shared'
import { apiCall } from '@hfs/shared/api'
import type { keepUploadAlive } from '../../src/upload'
import { getUploadOnExisting, state, type UploadOnExisting } from './state'
import { alertDialog, toast } from './dialog'
import { reloadList } from './useFetchList'
import { proxy, ref, snapshot, subscribe } from 'valtio'
import { createElement as h } from 'react'
import _ from 'lodash'
import { UploadStatus } from './upload'
import i18n from './i18n'
const { t } = i18n

export interface ToUpload { file: File, comment?: string, path: string, error?: string }
export const uploadState = proxy<{
    done: (ToUpload & { publicDir: string, response?: any })[] // res will contain the response from the server,
    doneByte: number
    errors: ToUpload[]
    interrupted: ToUpload[]
    adding: ToUpload[]
    qs: { to: string, entries: ToUpload[], existing: UploadOnExisting }[]
    pausing: boolean
    paused: boolean
    uploading?: ToUpload
    hashing?: number
    progress: number // percentage
    partial: number // relative to uploading file. This is how much we have done of the current queue.
    speed: number
    eta: number
    uploadDialogIsOpen: boolean
}>({
    uploadDialogIsOpen: false,
    eta: 0,
    speed: 0,
    partial: 0,
    progress: 0,
    pausing: false,
    paused: false,
    qs: [],
    adding: [],
    interrupted: [],
    errors: [],
    doneByte: 0,
    done: [],
})

window.onbeforeunload = ev => {
    if (!uploadState.qs.length) return
    ev.preventDefault()
    return ev.returnValue = t`Uploading` // modern browsers ignore this message
}

let stuckSince = Infinity
// keep track of speed
let bytesSentTimestamp = Date.now()
let bytesSent = 0
const recentSpeedSamples: number[] = []
setInterval(() => {
    const now = Date.now()
    const passed = (now - bytesSentTimestamp) / 1000
    const speed = bytesSent / passed
    if (currentReq && now - stuckSince >= 10_000) { // this will normally cause the upload to be retried after long time of no progress
        currentReq.abort()
        console.debug('upload stuck, aborting')
    }
    bytesSent = 0 // reset counter
    bytesSentTimestamp = now

    // keep track of ETA
    const qBytes = _.sumBy(uploadState.qs, q => _.sumBy(q.entries, x => x.file.size))
    const left = (qBytes  - uploadState.partial)
    const doSample = uploadState.uploading
    if (doSample)
        recentSpeedSamples.push(speed)
    if (!doSample || recentSpeedSamples.length > 5) // max 5 samples, 10 seconds
        recentSpeedSamples.shift()
    if (uploadState.paused)
        recentSpeedSamples.length = 0
    uploadState.speed = _.mean(recentSpeedSamples)
    uploadState.eta = left / uploadState.speed || 0
}, 2_000)

let currentReq: XMLHttpRequest | undefined
// cleanup must wait for the aborted request to register its temp file server-side
let currentRequestIsOver: Promise<unknown> | undefined
let currentUploadId = ''
let keepAliveNeeded = false
let userAborted = false
let closeLastDialog: undefined | (() => void)

let reloadOnClose = false
export function resetReloadOnClose() {
    if (!reloadOnClose) return
    reloadOnClose = false
    return true
}

export async function startUpload(toUpload: ToUpload, to: string, resume=0, existing=getUploadOnExisting()) {
    // reuse the id on resume so the server can recognize a request whose lock is still being released
    const id = currentUploadId = uploadState.uploading === toUpload ? currentUploadId : randomId()
    console.debug('start upload', toUpload.path, resume)
    uploadState.uploading = toUpload
    uploadState.progress = 0
    userAborted = false
    let strictResume = true // ask to reject our request if a better resume is available
    const splitSize = getHFS().splitUploads
    const fullSize = toUpload.file.size
    const uriPath = to + pathEncode(toUpload.path)
    let stopLooping = false // allow callbacks to stop the loop
    do { // at least one iteration, even for empty files
        if (uploadState.paused)
            break
        let req = currentReq = new XMLHttpRequest()
        const requestIsOver = pendingPromise()
        currentRequestIsOver = requestIsOver
        stuckSince = Date.now()
        // beware of 'abort' event: it isn't triggered if connection isn't established yet
        req.onloadend = async () => { // loadend = fired for both success and error. Safari doesn't always fire this on disconnections, leaving readyState = 3. The problem is mitigated by the abort-when-stuck mechanism above.
            try {
                currentReq = undefined
                if (uploadState.paused)
                    return stopLooping = true
                strictResume = true // reset at each request
                if (!userAborted && !req.status) { // we were disconnected, possibly with a status that we couldn't read, so we give it another chance without the body
                    /* Browsers are unreliable when it comes to read the status before the request is fully sent.
                        - chrome139 works for most of the cases. It seems it doesn't when the disconnection happens a bit late (like for file system errors).
                        - safari18 is inconsistent and it seems random.
                        - firefox141 basically never works.
                    */
                    req = new XMLHttpRequest()
                    req.open('PUT', uriPath + queryString + '&simulating=' + body.size, false) // not async this time
                    try { req.send() }
                    catch(e) { console.log(e) }
                    await wait(500) // on a fast connection (localhost) firefox is aborting next request (without the delay), reporting NS_BINDING_ABORTED. Still don't know why
                }
                const { status } = req
                if (status === HTTP_RANGE_NOT_SATISFIABLE)
                    return stopLooping = true
                if (status === HTTP_PRECONDITION_FAILED) { // resume available
                    const size = Number(req.getResponseHeader('x-size'))
                    if (req.getResponseHeader(MTIME_CHECK)) { // the only value for this header is not-available, so we fallback to the hash check
                        const hashFromServer = fetch(uriPath + '?get=' + UPLOAD_TEMP_HASH).then(r => r.text())
                        const hashed = await calcHash(toUpload.file, size) // therefore, we attempt a check using the hash
                        if (hashed !== await hashFromServer) {
                            strictResume = false
                            return console.debug('upload hash mismatch')
                        }
                        console.debug('upload hash is matching')
                    }
                    resume = size
                    return console.debug('resuming upload', size.toLocaleString())
                }
                if (userAborted || status === HTTP_CONFLICT) { // HTTP_CONFLICT = skipped because existing, or upload in progress
                    if (req.responseText === 'retry') // it's our previous request that didn't release the lock yet
                        return await wait(2000) // wait before resolving `finished`
                    toUpload.error = status ? t`upload_conflict` : t`Interrupted` // the I is uppercase because we are just recycling an old string (with all its translations)
                    uploadState.interrupted.push(toUpload)
                }
                else if (status >= 400)
                    error(status)
                else if (!status) // request failed at a network level, so try again same file (return), but not too often (wait)
                    return await wait(2000) // wait before resolving `finished`
                else {
                    if (splitSize) {
                        resume += splitSize
                        if (resume < fullSize) return // go on with the next chunk
                    }
                    // the request directory already includes the public proxy prefix and excludes the domain root
                    uploadState.done.push({ ...toUpload, publicDir: dirname(uriPath), response: tryJson(req.responseText) })
                    uploadState.doneByte += toUpload!.file.size
                    reloadOnClose = true
                }
                stopLooping = true
                requestIsOver.then(workNextFile)
            }
            finally {
                requestIsOver.resolve()
                if (currentRequestIsOver === requestIsOver) // a stale callback must not hide a newer in-flight upload request
                    currentRequestIsOver = undefined
            }
        }
        let lastProgress = 0
        req.upload.onprogress = (e:any) => {
            uploadState.partial = e.loaded + resume
            uploadState.progress = uploadState.partial / fullSize
            bytesSent += e.loaded - lastProgress
            if (e.loaded > lastProgress) // some progress = not stuck
                stuckSince = Date.now()
            lastProgress = e.loaded
        }
        const partial = splitSize && resume + splitSize < fullSize
        const queryString = buildUrlQueryString({
            id,
            mtime: toUpload.file.lastModified,
            resume: resume + (strictResume ? '!' : ''),
            partial: partial ? fullSize - resume : undefined, // how much space we need
            comment: toUpload.comment || undefined,
            existing: with_(existing, x => x !== 'rename' ? x : undefined), // rename is the default
        })
        req.open('PUT', uriPath + queryString, true)
        const body = toUpload.file.slice(resume, splitSize ? resume + splitSize : undefined)
        req.send(body)
        await requestIsOver
    } while (!stopLooping)

    function error(status: number) {
        const ERRORS = {
            [HTTP_PAYLOAD_TOO_LARGE]: t`file too large` + (getHFS().proxyDetected ?  '\n– ' + t`proxy_413` : ''),
            [HTTP_CONFLICT]: t`upload_conflict`,
            [HTTP_INSUFFICIENT_STORAGE]: t`insufficient storage`,
        }
        const specifier = (ERRORS as any)[status] || HTTP_MESSAGES[status] || status
        toUpload.error = specifier
        if (uploadState.errors.push(toUpload) > 1) return
        const msg = t('failed_upload', { name: toUpload.path }) + prefix(': ', specifier)
        closeLastDialog?.()
        closeLastDialog = alertDialog(msg, 'error')?.close
    }

    function workNextFile() {
        uploadState.uploading = undefined
        uploadState.partial = 0
        const { qs } = uploadState
        if (!qs.length) return
        qs[0].entries.shift()
        if (!qs[0].entries.length)
            qs.shift()
        if (qs.length) return
        setTimeout(reloadList, 500) // workaround: reloading too quickly can meet the new file still with its temp name
        reloadOnClose = false
        if (uploadState.uploadDialogIsOpen) return
        // freeze and reset
        const snap = snapshot(uploadState)
        resetCounters()
        const msg = h('div', {}, t`upload_concluded`,
            h(UploadStatus, { snapshot: snap, display: 'flex', flexDirection: 'column' }) )
        if (snap.errors.length || snap.interrupted.length)
            alertDialog(msg, 'warning')
        else
            toast(msg, 'success')
    }
}

export async function pauseCurrentUpload() {
    uploadState.pausing = true
    try {
        while (uploadState.uploading && uploadState.qs.length) {
            const req = currentReq
            const { uploading } = uploadState
            try { // cleanup may run immediately after abort, so the server must acknowledge protection first
                const { keepAlive } = await apiCall<typeof keepUploadAlive>('keep_upload_alive', { id: currentUploadId })
                if (req !== currentReq || uploading !== uploadState.uploading) // a completed chunk or file may have changed the request while we awaited the acknowledgement
                    continue
                keepAliveNeeded = keepAlive
                uploadState.paused = true
                await abortCurrentUpload()
                break
            }
            catch (e) { // a completed or cancelled file no longer needs protection
                if (uploading !== uploadState.uploading || !uploadState.qs.length)
                    continue
                throw e
            }
        }
        if (uploadState.qs.length)
            uploadState.paused = true
    }
    finally {
        uploadState.pausing = false
    }
}

export function abortCurrentUpload(userAskedForIt=false) {
    userAborted = userAskedForIt
    const requestIsOver = currentRequestIsOver
    currentReq?.abort()
    return requestIsOver
}

setInterval(() => {
    const { paused, uploading, qs } = uploadState
    // clearing the queue must stop renewals even while the aborted request is still finishing
    if (keepAliveNeeded && paused && uploading && qs[0]?.entries.includes(uploading))
        void apiCall('keep_upload_alive', { id: currentUploadId }).catch(console.warn)
}, UPLOAD_KEEP_ALIVE_SECONDS * 1000)

subscribe(uploadState, () => {
    const [cur] = uploadState.qs
    // pause acknowledgements must also stop the next file from starting
    if (cur?.entries.length && !uploadState.uploading && !uploadState.paused && !uploadState.pausing)
        void startUpload(cur.entries[0], cur.to, 0, cur.existing)
})

export async function enqueueUpload(entries: ToUpload[], to=location.pathname, accept=state.props?.accept,
                                    existing=getUploadOnExisting()) {
    // keep queued uploads independent from later navigation or option changes
    if (_.remove(entries, x => !simulateBrowserAccept(x.file, accept)).length)
        await alertDialog(t`upload_file_rejected`, 'warning')

    entries = _.uniqBy(entries, x => x.path)
    if (!entries.length) return
    entries = entries.map(x => ({ ...x, file: ref(x.file) })) // avoid valtio to mess with File object
    const q = _.find(uploadState.qs, { to, existing })
    if (!q)
        return uploadState.qs.push({ to, entries, existing })
    const missing = _.differenceBy(entries, q.entries, x => x.path)
    q.entries.push(...missing.map(ref))
}

export function simulateBrowserAccept(f: File, accept=state.props?.accept) {
    if (!accept) return true
    return normalizeAccept(accept)!.split(/ *[|,] */).some(pattern =>
        pattern.startsWith('.') ? f.name.endsWith(pattern)
            : f.type.match(pattern.replace('.','\\.').replace('*', '.*')) // '.' for .ext and '*' for 'image/*'
    )
}

export function normalizeAccept(accept?: string) {
    return accept?.replace(/\|/g, ',').replace(/ +/g, '')
}

export function getFilePath(f: File) {
    return (f.webkitRelativePath || f.name).replaceAll('//','/')
}

export function resetCounters() {
    Object.assign(uploadState, {
        errors: [],
        done: [],
        doneByte: 0,
        interrupted: [],
    })
}

async function calcHash(file: File, limit=Infinity) {
    const hash = await hasher()
    const t = Date.now()
    const reader = file.stream().getReader()
    let left = limit
    const updateUI = _.debounce(() => uploadState.hashing = (limit - left) / limit, 100, { maxWait: 500 })
    try {
        while (left > 0) {
            const res = await reader.read()
            if (res.done) break
            const chunk = res.value.slice(0, left)
            hash.update(chunk.buffer)
            left -= chunk.length
            updateUI()
            await wait(1) // cooperative: without this, the browser may freeze
        }
    }
    finally {
        updateUI.flush()
        uploadState.hashing = undefined
    }
    const ret = hash.digest().toString(16)
    console.debug('hash calculated in', Date.now() - t, 'ms', ret)
    return ret

    async function hasher() {
        /* using this lib because it's much faster, works on legacy browsers, and we don't need it to be cryptographic. Sure 32bit isn't much.
           Benchmark on 2GB:
                18.5s aws-crypto/sha256-browser
                43.6s js-sha512
                73.3s sha512@hash-wasm
                8.2s xxhash-wasm/64
                8.2s xxhash-wasm/32
                41s xxhashjs/64
                9.1s xxhashjs/32
         */
        //if (BigInt !== Number && BigInt) return (await (await import('xxhash-wasm')).default()).create64() // at 32bit, a 9% difference is not worth having 2 libs, but 64bit is terrible without wasm
        const ret = (await import('xxhashjs')).h32()
        const original = ret.update
        ret.update = (x: Buffer) => original.call(ret, x) // xxhashjs only works with ArrayBuffer, not UInt8Array
        return ret
    }
}
