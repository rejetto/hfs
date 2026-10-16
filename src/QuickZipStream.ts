// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { Readable } from 'stream'
import assert from 'assert'
import { buf as crc32 } from 'crc-32'

const ZIP64_SIZE_LIMIT = 0xffffffff
const ZIP64_NUMBER_LIMIT = 0xffff

const FLAGS = 0x0808 // bit3 = no crc in local header + bit11 = utf8

interface ZipSource {
    path: string
    sourcePath?: string
    getData?: () => Readable // deferred stream, so that we don't keep many open files because of calculateSize()
    size?: number
    ts?: Date
    mode?: number
}
interface QuickZipEntry {
    size: number,
    crc: number,
    ts: Date,
    pathAsBuffer: Buffer,
    offset: number,
    version: number,
    extAttr: number,
}
// the point of this class is the method applyRange, which allows seeking forward in the zip file quickly (useful to resume downloads)
export class QuickZipStream extends Readable {
    private workingFile: Readable | undefined
    private findingFile = false
    private finished = false
    private readonly entries: QuickZipEntry[] = []
    private centralDirectory?: Generator<number[] | Buffer>
    private dataWritten = 0
    private consumedCalculating: ZipSource[] = []
    private skip = 0
    private limit?: number
    private now = new Date()

    constructor(private readonly walker:  AsyncIterableIterator<ZipSource>) {
        super({})
    }

    _destroy(error: Error | null, callback: (error: Error | null) => void) {
        // a paused source will not emit more data, so its data handler cannot clean up after an abort
        this.workingFile?.destroy()
        // a bounded directory producer can be suspended until its iterator is explicitly closed
        Promise.resolve(this.walker.return?.()).then(() => callback(error), callback)
    }

    getArchiveEntries() {
        return this.entries.map(x => String(x.pathAsBuffer))
    }

    closeStream() {
        this.finished = true
        this.push(null) // EOF
    }

    continuePiping() {
        setImmediate(() => this.push('')) // stimulate the pipe. In some situations this needs to be done at next tick; not sure when, but maybe it's when we are inside a _read call that writes nothing
    }

    applyRange(start: number, end: number) {
        if (end < start)
            return this.closeStream()
        this.skip = start
        this.limit = end - start + 1
    }

    controlledPush(chunk: number[] | Buffer) {
        if (this.finished) return
        if (Array.isArray(chunk))
            chunk = buffer(chunk)
        this.dataWritten += chunk.length
        if (this.skip) {
            if (this.skip >= chunk.length) {
                this.skip -= chunk.length
                return true
            }
            chunk = chunk.subarray(this.skip)
            this.skip = 0
        }
        let lastBit = false
        if (this.limit !== undefined) {
            lastBit = this.limit <= chunk.length
            chunk = chunk.subarray(0, this.limit)
            this.limit -= chunk.length // a range can span several chunks
        }

        const ret = this.push(chunk)
        if (lastBit)
            this.closeStream()
        return ret
    }

    async calculateSize(howLong:number = 1000) {
        const endBy = Date.now() + howLong
        // explicit next() keeps the walker open when the calculation budget expires
        while (true) {
            if (Date.now() >= endBy)
                return NaN
            const { value, done } = await this.walker.next()
            if (done) break
            this.consumedCalculating.push(value) // keep the same shape of the generator, so
        }
        // if we reach here, then we were able to consume all entries of the walker (in time)
        let offset = 0
        let centralDirSize = 0
        for (const file of this.consumedCalculating) {
            const pathSize = Buffer.from(file.path, 'utf8').length
            const { size=0, getData } = file
            const extraLength = (size > ZIP64_SIZE_LIMIT ? 2 : 0) + (offset > ZIP64_SIZE_LIMIT ? 1 : 0)
            const extraDataSize = extraLength && (2+2 + extraLength*8)
            offset += 4+2+2+2+ 4+4+4+4+ 2+2+ pathSize + size
            if (getData)
                offset += 4+4+2*(size > ZIP64_SIZE_LIMIT ? 8 : 4)
            centralDirSize += 4+2+2+2+2+ 4+4+4+4+ 2+2+2+2+2+ 4+4 + pathSize + extraDataSize
        }
        const n = this.consumedCalculating.length
        const centralDirOffset = offset
        if (n >= ZIP64_NUMBER_LIMIT
        || centralDirOffset >= ZIP64_SIZE_LIMIT
        || centralDirSize >= ZIP64_SIZE_LIMIT)
            centralDirSize += 4+8+2+2+4+4+8+8+8+8+4+4+8+4
        centralDirSize += 4+4+2+2+4+4+2
        return offset + centralDirSize
    }

    _read() {
        // node does not await _read, so a rejected producer must destroy the archive explicitly
        void this.readNext().catch(error => this.destroy(error))
    }

    private async readNext() {
        if (this.finished || this.destroyed) return
        if (this.centralDirectory) return this.writeCentralDirectory(this.centralDirectory)
        if (this.workingFile)
            return this.workingFile.resume()
        if (this.findingFile) return
        // _read can reenter while slow enumeration is pending, but files must stream one at a time
        this.findingFile = true
        const file = this.consumedCalculating.shift()
            || (await this.walker.next()).value as ZipSource
        this.findingFile = false
        if (this.destroyed) return // the client may disconnect while the next entry is being resolved
        if (!file) {
            this.centralDirectory = this.archiveDirectory()
            return this.writeCentralDirectory(this.centralDirectory)
        }
        let { path, sourcePath, getData, size=0, ts=this.now, mode=0o40775 } = file
        const pathAsBuffer = Buffer.from(path, 'utf8')
        const offset = this.dataWritten
        const version = 20
        this.controlledPush([
            4, 0x04034b50,
            2, version,
            2, FLAGS,
            2, 0, // compression = store
            ...ts2buf(ts || this.now),
            // in our mode, crc and sizes are zero in local file header, and written in the data-descriptor after the file data, and in the central directory
            4, 0, // crc
            4, 0, // compressed size
            4, 0, // uncompressed size
            2, pathAsBuffer.length,
            2, 0, // length of the extra field
        ])
        this.controlledPush(pathAsBuffer)
        if (this.finished) return

        const cache = sourcePath ? crcCache[sourcePath] : undefined
        const cacheHit = Number(cache?.ts) === Number(ts)
        let crc = cacheHit ? cache!.crc : getData ? crc32([]) : 0
        const extAttr = !mode ? 0 : (mode | 0x8000) * 0x10000 // it's like <<16 but doesn't overflow so easily
        const entry = { size, crc, pathAsBuffer, ts, offset, version, extAttr }
        if (!getData) {
            this.entries.push(entry)
            return this.continuePiping()
        }
        if (this.skip >= size && cacheHit) {
            this.skip -= size
            this.dataWritten += size
            this.entries.push(entry)
        }
        else await new Promise<void>(resolve => {
            const data = this.workingFile = getData()
            data.on('error', (err) => {
                if ((err as any)?.code !== 'EACCES')
                    console.error('Zipping:', String(err))
                data.destroy(err)
                this.destroy(err)
                resolve()
            })
            data.on('end', ()=>{
                entry.crc = crc
                if (sourcePath)
                    crcCache[sourcePath] = { ts, crc }
                this.entries.push(entry)
                resolve()
            })
            data.on('data', chunk => {
                if (this.destroyed)
                    return data.destroy()
                if (!this.controlledPush(chunk)) // destination buffer full
                    data.pause() // slow down
                if (!cacheHit)
                    crc = crc32(chunk, crc)
                if (this.finished)
                    return data.destroy()
            })
        })
        this.workingFile = undefined
        if (this.destroyed) return
        const sizeForSize = size > ZIP64_SIZE_LIMIT ? 8 : 4
        if (this.controlledPush([
            4, 0x08074b50,
            4, entry.crc,
            sizeForSize, size,
            sizeForSize, size,
        ]))
            this.continuePiping()
    }

    private writeCentralDirectory(directory: Generator<number[] | Buffer>) {
        // resume the central directory on the next read when the download buffer fills
        while (!this.finished) {
            const chunk = directory.next()
            if (chunk.done) return this.closeStream()
            if (!this.controlledPush(chunk.value)) return
        }
    }

    private *archiveDirectory() {
        let centralDirOffset = this.dataWritten
        for (let { size, ts, crc, offset, pathAsBuffer, version, extAttr } of this.entries) {
            const extra = []
            if (size > ZIP64_SIZE_LIMIT) {
                extra.push(size, size)
                size = ZIP64_SIZE_LIMIT
            }
            if (offset > ZIP64_SIZE_LIMIT) {
                extra.push(offset)
                offset = ZIP64_SIZE_LIMIT
            }
            const extraData = buffer(!extra.length ? []
                : [ 2,1, 2,8*extra.length, ...extra.flatMap(x=> [8,x]) ])
            if (extraData.length && version < 45)
                version = 45
            yield [
                4, 0x02014b50, // central dir signature
                2, version,
                2, version,
                2, FLAGS,
                2, 0,    // compression method = store
                ...ts2buf(ts),
                4, crc,
                4, size, // compressed
                4, size,
                2, pathAsBuffer.length,
                2, extraData.length,
                2, 0, //comment length
                2, 0, // disk
                2, 0, // attr
                4, extAttr,
                4, offset,
            ]
            yield pathAsBuffer
            yield extraData
        }
        const after = this.dataWritten
        let centralDirSize = after - centralDirOffset
        let n = this.entries.length
        if (n >= ZIP64_NUMBER_LIMIT
            || centralDirOffset >= ZIP64_SIZE_LIMIT
            || centralDirSize >= ZIP64_SIZE_LIMIT) {
            yield [
                4, 0x06064b50, // end of central dir zip64
                8, 44,
                2, 45,
                2, 45,
                4, 0,
                4, 0,
                8, n,
                8, n,
                8, centralDirSize,
                8, centralDirOffset,
            ]
            yield [
                4, 0x07064b50,
                4, 0,
                8, after,
                4, 1,
            ]
            centralDirOffset = ZIP64_SIZE_LIMIT
            centralDirSize = ZIP64_SIZE_LIMIT
            n = ZIP64_NUMBER_LIMIT
        }
        yield [
            4, 0x06054b50, // end of central directory signature
            4, 0, // disk-related stuff
            2, n,
            2, n,
            4, centralDirSize,
            4, centralDirOffset,
            2, 0, // comment length
        ]
    }
}

function buffer(pairs: number[]) {
    assert(pairs.length % 2 === 0)
    let total = 0
    for (let i=0; i < pairs.length; i+=2)
        total += pairs[i]!
    const ret = Buffer.alloc(total, 0)
    let offset = 0
    let i = 0
    while (i < pairs.length) {
        const size = pairs[i++]
        const data = pairs[i++]!
        if (size === 1)
            ret.writeUInt8(data, offset)
        else if (size === 2)
            ret.writeUInt16LE(data, offset)
        else if (size === 4)
            if (data < 0) // needed for crc32
                ret.writeInt32LE(data, offset)
            else
                ret.writeUInt32LE(data, offset)
        else if (size === 8)
            ret.writeBigUInt64LE(BigInt(data), offset)
        else
            throw 'unsupported'
        offset += size
    }
    return ret
}

function ts2buf(ts: Date) {
    const date = ((ts.getFullYear() - 1980) & 0x7F) << 9 | (ts.getMonth() + 1) << 5 | ts.getDate()
    const time = ts.getHours() << 11 | ts.getMinutes() << 5 | (ts.getSeconds() / 2) & 0x1F
    return [
        2, time,
        2, date,
    ]
}

interface CrcCacheEntry { ts: Date, crc: number }
const crcCache: Record<string, CrcCacheEntry> = {}
