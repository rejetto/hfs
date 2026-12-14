import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeFilenameForPlatform } from '../src/cross'

test('cache status counts complete snapshots and includes active recursive scans', { timeout: 30000 }, async t => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hfs-cache-status-')))
    // the cache scans and reports paths using its Windows case normalization
    const source = process.platform === 'win32' ? normalizeFilenameForPlatform(join(cwd, 'shared'), 'win32') : join(cwd, 'shared')
    await mkdir(join(source, 'child'), { recursive: true })
    await writeFile(join(source, 'first.txt'), 'first')
    await writeFile(join(source, 'child/slow.txt'), 'slow')
    if (process.platform === 'win32') {
        // an old access time makes NTFS notify the watcher when the scan opens child
        const old = new Date(Date.now() - 86_400_000)
        await utimes(join(source, 'child'), old, old)
    }
    // hold a real metadata read so the API can inspect a partially built recursive cache
    await writeFile(join(cwd, 'preload.cjs'), `
const fs = require('node:fs/promises');
const windows = process.platform === 'win32';
const metadata = windows ? require(${JSON.stringify(require.resolve('fswin'))}) : fs;
const method = windows ? 'getAttributesAsync' : 'stat';
const read = metadata[method];
metadata[method] = async function(path, ...args) {
    if (windows && String(path) === ${JSON.stringify(join(source, 'first.txt'))})
        await fs.appendFile(${JSON.stringify(join(cwd, 'root-reads'))}, '1');
    if (String(path) === ${JSON.stringify(join(source, 'child/slow.txt'))}) {
        await fs.writeFile(${JSON.stringify(join(cwd, 'blocked'))}, '');
        while (!await fs.readFile(${JSON.stringify(join(cwd, 'release'))}).then(() => true, () => false))
            await new Promise(resolve => setTimeout(resolve, 10));
    }
    return read.call(this, path, ...args);
};
`)
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, https_port: -1, listen_interface: '127.0.0.1', open_browser_at_start: false,
        log: '', error_log: '', upnp: false, directory_cache: -1,
        vfs: { source },
        server_code: `exports.init = api => ({ async middleware(ctx) {
            if (ctx.path !== '/cached-walk') return
            const { walkDir } = api.require('./walkDir')
            const source = ${JSON.stringify(source)}
            const cached = Boolean(api.require('./directoryCache').getCachedDirectory(source))
            let visited = 0, timerFired = false, yielded = false
            await walkDir(source, { useCache: true }, () => {
                if (++visited === 1) {
                    setTimeout(() => { timerFired = true }, 0)
                    // simulate synchronous per-entry work while the timer is pending
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
                }
                else yielded = timerFired
            })
            ctx.body = { cached, visited, yielded }
            ctx.stop()
        } })`,
    }))
    const child = spawn(process.execPath, ['--require', join(cwd, 'preload.cjs'), resolve(__dirname, '../dist/src/index.js'), '--cwd', cwd, '--no-central'], {
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = once(child, 'exit')
    t.after(async () => { child.kill(); await exited; await rm(cwd, { recursive: true, force: true }) })
    let output = '', base = ''
    child.stdout.on('data', chunk => output += chunk)
    child.stderr.on('data', chunk => output += chunk)
    await waitFor(async () => {
        assert.equal(child.exitCode, null, output)
        base = /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1] || ''
        return Boolean(base) && await readFile(join(cwd, 'blocked')).then(() => true, () => false)
    })
    const building = await status()
    assert.equal(building.enabled, true)
    assert.equal(building.directories, 1)
    assert.equal(building.entries, 2)
    assert.deepEqual(building.updating, [source])
    await writeFile(join(cwd, 'release'), '')
    await waitFor(async () => !(await status()).updating.length)
    const ready = await status()
    assert.equal(ready.directories, 2)
    assert.equal(ready.entries, 3)
    assert.deepEqual(ready.updating, [])
    if (process.platform === 'win32')
        assert.equal(await readFile(join(cwd, 'root-reads'), 'utf8'), '1', 'reading child must not queue a second scan of its parent')
    await t.test('a cached walk lets a pending timer run between entries', async () => {
        const walk = await fetch(base + '/cached-walk')
        assert.deepEqual(await walk.json(), { cached: true, visited: 2, yielded: true })
    })
    await rm(join(cwd, 'release'))
    await rm(join(cwd, 'blocked'))
    await api('refresh_directory_cache')
    const refreshing = await status()
    assert.equal(refreshing.entries, 3)
    assert.deepEqual(refreshing.updating, [source])
    await waitFor(() => readFile(join(cwd, 'blocked')).then(() => true, () => false))
    await writeFile(join(source, 'child/late.txt'), 'arrived during scan')
    await waitFor(async () => (await status()).updating.includes(join(source, 'child')))
    await writeFile(join(cwd, 'release'), '')
    await waitFor(async () => !(await status()).updating.length)
    assert.equal((await status()).entries, 4)
    await rm(join(cwd, 'release'))
    await rm(join(cwd, 'blocked'))
    await api('refresh_directory_cache')
    await waitFor(() => readFile(join(cwd, 'blocked')).then(() => true, () => false))
    await api('set_config', { values: { directory_cache: 0 } })
    const disabled = await status()
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.entries, 0)
    assert.equal(disabled.directories, 0)
    assert.deepEqual(disabled.updating, [])
    await api('set_config', { values: { directory_cache: -1 } })
    assert.deepEqual((await status()).updating, [source])
    await writeFile(join(cwd, 'release'), '')
    await waitFor(async () => !(await status()).updating.length)
    assert.equal((await status()).entries, 4)

    await t.test('cache preview keeps both ends of the pending queue', async () => {
        await rm(join(cwd, 'release'))
        await rm(join(cwd, 'blocked'))
        const extra = Array.from({ length: 30 }, (_, i) => source + '-extra-' + i)
        await Promise.all(extra.map(path => mkdir(path)))
        await api('set_config', { values: { vfs: { source, children: extra.map(source => ({ source })) } } })
        await waitFor(() => readFile(join(cwd, 'blocked')).then(() => true, () => false))
        const all = (await status()).updating
        assert.equal(all.length, 31)
        // a second refresh queues the same roots while the first scan is blocked
        await api('refresh_directory_cache')
        const summary = await api('get_directory_cache_status', { paths: 'none' })
        assert.equal(summary.updatingCount, all.length)
        assert.deepEqual(summary.updating, [])
        const preview = await api('get_directory_cache_status', { paths: 'preview' })
        assert.equal(preview.updatingCount, all.length)
        assert.deepEqual(preview.updating, [...all.slice(0, 10), ...all.slice(-10)])
        await writeFile(join(cwd, 'release'), '')
    })

    function status() {
        return api('get_directory_cache_status')
    }

    async function api(command: string, body = {}) {
        const response = await fetch(base + '/~/api/' + command, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-hfs-anti-csrf': '1' }, body: JSON.stringify(body),
        })
        assert.equal(response.status, 200)
        return response.json()
    }

    async function waitFor(check: () => Promise<boolean>) {
        for (let i = 0; i < 100; i++) {
            if (await check()) return
            await delay(50)
        }
        assert.fail(output)
    }
})
