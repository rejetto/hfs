import test from 'node:test'
import yaml from 'yaml'
import fswin from 'fswin'
import unzipper from 'unzipper'
import { directoryCachePlan, normalizeCachePath } from '../src/directoryCachePlan'
import { isExcludedPath } from '../src/pathExclusions'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, rename, utimes, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, toNamespacedPath } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeFilenameForPlatform } from '../src/cross'

test('path exclusions match only whole components regardless of case', () => {
    for (const path of ['$RECYCLE.BIN', '/volume/$recycle.bin/', join('volume', '$Recycle.Bin', 'user')])
        assert.ok(isExcludedPath(path), path)
    for (const path of ['recycle.bin', '$RECYCLE-BIN', 'my$recycle.bin', '$recycle.bin.old', '/dir/$recycle.bin2/file'])
        assert.ok(!isExcludedPath(path), path)
    assert.equal(isExcludedPath('volume\\$recycle.bin\\user'), process.platform === 'win32')
})

test('cache status counts complete snapshots and includes active recursive scans', { timeout: 30000 }, async t => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hfs-cache-status-')))
    // the cache scans and reports paths using its Windows case normalization
    const source = process.platform === 'win32' ? normalizeFilenameForPlatform(join(cwd, 'shared'), 'win32') : join(cwd, 'shared')
    const comments = normalizeCachePath(join(cwd, 'comments'))
    const probe = join(cwd, 'comment-probe')
    const vanishing = join(cwd, 'manual-test', 'race', 'vanishing.txt')
    await mkdir(join(source, 'child'), { recursive: true })
    await writeFile(join(source, 'first.txt'), 'first')
    await writeFile(join(source, 'child/slow.txt'), 'slow')
    if (process.platform === 'win32') {
        await writeFile(join(cwd, 'custom.html'), 'original')
        // an old access time makes NTFS notify the watcher when the scan opens child
        const old = new Date(Date.now() - 86_400_000)
        await utimes(join(source, 'child'), old, old)
    }
    // hold a real metadata read so the API can inspect a partially built recursive cache
    await writeFile(join(cwd, 'preload.cjs'), `
const fs = require('node:fs/promises');
const access = fs.access;
fs.access = async function(path, ...args) {
    if (String(path) === ${JSON.stringify(join(comments, 'DESCRIPT.ION'))})
        await fs.writeFile(${JSON.stringify(probe)}, '');
    return access.call(this, path, ...args);
};
const windows = process.platform === 'win32';
const native = require('node:fs');
const watch = native.watch;
global.watchers = new Map();
native.watch = function(path, ...args) {
    const firstOutage = String(path).endsWith('watch-outage') && !global.watchFailed;
    if (args[0]?.recursive && (firstOutage || String(path).endsWith('watch-preview'))) {
        global.watchFailed = true;
        throw Object.assign(new Error('watch unavailable'), { code: 'ENOSPC' });
    }
    const watcher = watch.call(this, path, ...args);
    // Node on Linux calls fs.watch internally for each entry of a recursive watch
    if (args[0]?.recursive === undefined) return watcher;
    global.watchers.set(watcher, String(path));
    watcher.once('close', () => global.watchers.delete(watcher));
    return watcher;
};
// capture the actual seven-day timer so the test can fire it without changing the system clock
const interval = global.setInterval;
global.setInterval = (fn, ms, ...args) => {
    if (ms === 168 * 3600000) global.weekly = fn;
    return interval(fn, ms, ...args);
};
const metadata = windows ? require(${JSON.stringify(require.resolve('fswin'))}) : fs;
if (windows) {
    // simulate unplugging the volume without touching any drive mappings on the test machine
    const cross = require(${JSON.stringify(resolve(__dirname, '../dist/src/cross.js'))});
    const repeat = cross.repeat;
    cross.repeat = (ms, fn) => {
        if (ms !== 5000) return repeat(ms, fn);
        global.checkDrives = fn;
        fn();
        return () => { delete global.checkDrives };
    };
    const drive = require('node:path').parse(${JSON.stringify(source)}).root;
    metadata.getLogicalDriveListAsync = async () => global.drive === '/detach' ? {} : { [drive[0].toUpperCase()]: 'FIXED' };
    const stat = fs.stat;
    fs.stat = async (path, ...args) => {
        if (global.drive === '/mounting' && path === drive) throw Object.assign(new Error('not ready'), { code: 'ENOENT' });
        return stat(path, ...args);
    };
}
const method = windows ? 'getAttributesAsync' : 'stat';
const read = metadata[method];
metadata[method] = async function(path, ...args) {
    if (String(path) === ${JSON.stringify(vanishing)}) await fs.unlink(path);
    if (windows && String(path).endsWith('locked-entry.txt')) return null;
    if (windows && String(path) === ${JSON.stringify(toNamespacedPath(join(source, 'first.txt')))})
        await fs.appendFile(${JSON.stringify(join(cwd, 'root-reads'))}, '1');
    if (String(path) === ${JSON.stringify(toNamespacedPath(join(source, 'child/slow.txt')))}) {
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
            if (ctx.path === '/watchers') {
                ctx.body = [...global.watchers.values()]
                return ctx.stop()
            }
            if (ctx.path === '/unnamed') {
                for (const [watcher, path] of global.watchers)
                    if (path === ${JSON.stringify(source)}) watcher.emit('change', 'rename', null)
                ctx.body = 'ok'
                return ctx.stop()
            }
            if (ctx.path === '/weekly') {
                global.weekly()
                ctx.body = 'ok'
                return ctx.stop()
            }
            if (['/detach', '/mounting', '/attach'].includes(ctx.path)) {
                global.drive = ctx.path
                await global.checkDrives()
                ctx.body = 'ok'
                return ctx.stop()
            }
            if (ctx.path !== '/cached-walk') return
            const { walkDir } = api.require('./walkDir')
            const source = ${JSON.stringify(source)}
            const cached = Boolean(await api.require('./directoryCache').getCachedDirectory(source))
            let replayed
            const off = api.onDirectoryCache(({ path, entries }) => {
                if (path === source) replayed = entries.map(e => e.name).sort()
            })
            off()
            let visited = 0, timerFired = false, yielded = false
            await walkDir(source, { useCache: true }, () => {
                if (++visited === 1) {
                    setTimeout(() => { timerFired = true }, 0)
                    // simulate synchronous per-entry work while the timer is pending
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
                }
                else yielded = timerFired
            })
            ctx.body = { cached, visited, yielded, replayed }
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
    await waitFor(async () => {
        const config = yaml.parse(await readFile(join(cwd, 'config.yaml'), 'utf8'))
        return config?.vfs?.directory_cache === 'watch' && !('directory_cache' in config)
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
    assert.deepEqual(await api('get_directory_cache_status', { paths: 'none' }), ready)
    const activity = await api('get_directory_cache_status', { paths: 'none', counts: false })
    assert.equal('entries' in activity, false)
    assert.equal('directories' in activity, false)
    assert.deepEqual(ready.updating, [])
    if (process.platform === 'win32')
        assert.equal(await readFile(join(cwd, 'root-reads'), 'utf8'), '1', 'reading child must not queue a second scan of its parent')
    await t.test('a cached walk lets a pending timer run between entries', async () => {
        const walk = await fetch(base + '/cached-walk')
        assert.deepEqual(await walk.json(), { cached: true, visited: 2, yielded: true, replayed: ['child', 'first.txt'] })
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
    await api('set_vfs', { uri: '/', props: { directory_cache: false } })
    const disabled = await status()
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.entries, 0)
    assert.equal(disabled.directories, 0)
    assert.deepEqual(disabled.updating, [])
    await api('set_vfs', { uri: '/', props: { directory_cache: 'watch' } })
    assert.deepEqual((await status()).updating, [source])
    await writeFile(join(cwd, 'release'), '')
    await waitFor(async () => !(await status()).updating.length)
    assert.equal((await status()).entries, 4)

    await t.test('cache preview keeps both ends of the pending queue', async () => {
        await rm(join(cwd, 'release'))
        await rm(join(cwd, 'blocked'))
        const extra = Array.from({ length: 30 }, (_, i) => source + '-extra-' + i)
        await Promise.all(extra.map(path => mkdir(path)))
        await api('set_config', { values: { vfs: { source, directory_cache: 'watch', children: extra.map(source => ({ source })) } } })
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

    await t.test('folder rules exclude watched subtrees and allow nested opt-ins', async () => {
        await waitFor(async () => !(await status()).updating.length)
        const excluded = join(source, 'child')
        const nested = join(excluded, 'nested')
        await mkdir(nested)
        await writeFile(join(nested, 'index.txt'), 'test')
        const vfs = { source, directory_cache: 168, children: [
            { source: excluded, directory_cache: false, children: [{ source: nested, directory_cache: 'watch' }] },
        ] }
        await api('set_config', { values: { vfs, directory_cache: 4 } })
        await waitFor(async () => !(await status()).updating.length)
        assert.equal((await api('get_vfs')).root.directory_cache, 168)
        assert.equal((await status()).directories, 2)
        const uri = '/child/nested/'
        assert.equal((await api('get_directory_cache_status', { uri })).directories, 1)
        await writeFile(join(excluded, 'skip.txt'), 'ignored')
        await writeFile(join(nested, 'new.txt'), 'included')
        await waitFor(async () => (await api('get_directory_cache_status', { uri })).entries === 2)
        assert.equal((await status()).directories, 2)
        await api('refresh_directory_cache', { uri })
        assert.deepEqual((await status()).updating, [nested])
        await waitFor(async () => !(await status()).updating.length)
        await api('set_vfs', { uri, props: { directory_cache: null } })
        await waitFor(async () => !(await status()).updating.length)
        assert.equal((await status()).directories, 1)
        assert.equal((await api('get_directory_cache_status', { uri })).enabled, false)
        await api('set_vfs', { uri: '/child/', props: { directory_cache: null } })
        await waitFor(async () => !(await status()).updating.length)
        assert.equal((await status()).directories, 3)
    })

    await t.test('weekly refresh skips a nested folder on a different schedule', async () => {
        await rm(join(cwd, 'blocked'))
        await api('set_vfs', { uri: '/child/', props: { directory_cache: 4 } })
        assert.deepEqual((await status()).updating, [], 'changing just the interval must not restart the scan')
        assert.equal((await fetch(base + '/weekly')).status, 200)
        assert.deepEqual((await status()).updating, [source])
        await waitFor(async () => !(await status()).updating.length)
        // the metadata probe leaves a marker whenever the child is scanned
        await assert.rejects(readFile(join(cwd, 'blocked')), { code: 'ENOENT' })
    })

    await t.test('Enabled reuses parent notifications without adding watchers or inheriting rescans', async () => {
        await api('set_vfs', { uri: '/child/', props: { directory_cache: true } })
        await idle()
        assert.deepEqual(await watchers(source), [source])
        await writeFile(join(source, 'child/external.txt'), 'external')
        await waitFor(() => listed('/child/', 'external.txt'))
        await idle()
        await rm(join(cwd, 'blocked'))
        assert.equal((await fetch(base + '/weekly')).status, 200)
        await idle()
        await assert.rejects(readFile(join(cwd, 'blocked')), { code: 'ENOENT' })
        // a notification without a filename must also refresh separately configured sources
        assert.equal((await fetch(base + '/unnamed')).status, 200)
        await idle()
        await rm(join(cwd, 'blocked'))
        await api('refresh_directory_cache', { uri: '/child/' })
        await idle()
        await readFile(join(cwd, 'blocked'))
        assert.deepEqual(await watchers(source), [source])
    })

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await t.test('a directory link respects the target schedule', async () => {
        await api('set_vfs', { uri: '/child/', props: { directory_cache: 4 } })
        await idle()
        await symlink(join(source, 'child'), join(source, 'link'), linkType)
        await api('refresh_directory_cache')
        await waitFor(async () => !(await status()).updating.length)
        await rm(join(cwd, 'blocked'))
        assert.equal((await fetch(base + '/weekly')).status, 200)
        await waitFor(async () => !(await status()).updating.length)
        await assert.rejects(readFile(join(cwd, 'blocked')), { code: 'ENOENT' })
    })

    await t.test('a directory link cannot bypass a cache exclusion', async () => {
        await api('set_vfs', { uri: '/child/', props: { directory_cache: false } })
        await waitFor(async () => !(await status()).updating.length)
        await api('refresh_directory_cache')
        await waitFor(async () => !(await status()).updating.length)
        assert.equal((await status()).directories, 1)
    })

    await t.test('folder status counts cached directories reached through links outside the share', async () => {
        const target = join(cwd, 'external')
        const other = join(cwd, 'other')
        await mkdir(target)
        await mkdir(other)
        await writeFile(join(target, 'external.txt'), 'linked')
        await symlink(target, join(source, 'external'), linkType)
        await api('set_config', { values: { vfs: { children: [
            { name: 'my share', source, directory_cache: 'watch' },
            { name: 'other', source: other, directory_cache: 'watch' },
        ] } } })
        await waitFor(async () => !(await status()).updating.length)
        const all = await status()
        const share = await api('get_directory_cache_status', { uri: '/my%20share/' })
        assert.equal(all.directories, 5)
        assert.equal(share.directories, 4)
        assert.equal(share.entries, all.entries)
        assert.equal((await api('get_directory_cache_status', { uri: '/other/' })).directories, 1)
    })

    const baseDir = normalizeCachePath(join(cwd, 'manual-test'))
    const disk = join(baseDir, 'disk')
    const nested = join(disk, 'nested')
    await mkdir(nested, { recursive: true })

    await t.test('manual cache serves snapshots without watchers and supports HFS writes and refresh', async () => {
        const external = join(baseDir, 'external')
        await mkdir(external)
        await symlink(external, join(disk, 'link'), linkType)
        await api('set_config', { values: { vfs: { source: disk, directory_cache: true, can_upload: true } } })
        await idle()
        assert.equal((await status()).directories, 3)
        assert.deepEqual(await watchers(), [])
        await writeFile(join(nested, 'outside.txt'), 'external')
        await writeFile(join(external, 'linked.txt'), 'external')
        assert.equal(await listed('/nested/', 'outside.txt'), false)
        assert.equal(await listed('/link/', 'linked.txt'), false)
        await api('create_folder', { uri: '/', name: 'created' })
        await idle()
        assert.equal(await listed('/', 'created/'), true)
        assert.equal((await status()).directories, 4)
        await api('refresh_directory_cache')
        await idle()
        assert.equal(await listed('/nested/', 'outside.txt'), true)
        assert.equal(await listed('/link/', 'linked.txt'), true)
        assert.deepEqual(await watchers(), [])
    })

    await t.test('switching watching on and off also starts and closes replacement watchers', async () => {
        await api('set_vfs', { uri: '/', props: { directory_cache: 'watch' } })
        await idle()
        const active = await watchers()
        assert.ok(active.includes(disk) && active.includes(baseDir))
        await writeFile(join(nested, 'watched.txt'), 'external')
        await waitFor(() => listed('/nested/', 'watched.txt'))
        await api('set_vfs', { uri: '/', props: { directory_cache: true } })
        await idle()
        assert.deepEqual(await watchers(), [])
        await writeFile(join(nested, 'after.txt'), 'external')
        assert.equal(await listed('/nested/', 'after.txt'), false)
    })

    await t.test('a manual parent allows a watched child', async () => {
        await api('set_config', { values: { vfs: { source: disk, directory_cache: true,
            children: [{ source: nested, directory_cache: 'watch' }] } } })
        await idle()
        await writeFile(join(disk, 'manual-parent.txt'), 'external')
        await writeFile(join(nested, 'active.txt'), 'external')
        await waitFor(() => listed('/nested/', 'active.txt'))
        assert.equal(await listed('/', 'manual-parent.txt'), false)
    })

    await t.test('removing the watched link leaves the shared target in manual mode', async () => {
        const other = join(baseDir, 'watched')
        const external = join(baseDir, 'external')
        await mkdir(other)
        await symlink(external, join(other, 'link'), linkType)
        await api('set_config', { values: { vfs: { children: [
            { source: disk, directory_cache: true }, { source: other, directory_cache: 'watch' },
        ] } } })
        await idle()
        assert.ok((await watchers()).includes(external))
        await rm(join(other, 'link'), { recursive: true })
        await api('refresh_directory_cache')
        await idle()
        assert.deepEqual((await watchers()).sort(), [baseDir, other].sort())
        await writeFile(join(external, 'manual-only.txt'), 'external')
        assert.equal(await listed('/disk/link/', 'manual-only.txt'), false)
    })

    await t.test('an HFS write during the first manual scan is visible when the cache becomes ready', async () => {
        await rm(join(cwd, 'blocked'))
        await rm(join(cwd, 'release'))
        await api('set_config', { values: { vfs: { source: join(source, 'child'), directory_cache: true, can_upload: true } } })
        await waitFor(() => readFile(join(cwd, 'blocked')).then(() => true, () => false))
        await api('create_folder', { uri: '/', name: 'during-scan' })
        await writeFile(join(cwd, 'release'), '')
        await idle()
        assert.equal(await listed('/', 'during-scan/'), true)
    })

    await t.test('Enabled picks up sources moved into a watched parent and follows replaced links', async () => {
        const parent = join(baseDir, 'monitored')
        const late = join(parent, 'late')
        const link = join(parent, 'link')
        const first = join(baseDir, 'first')
        const second = join(baseDir, 'second')
        const incoming = join(baseDir, 'incoming')
        for (const path of [parent, first, second, incoming])
            await mkdir(path)
        await writeFile(join(first, 'old.txt'), 'old')
        await writeFile(join(second, 'new.txt'), 'new')
        await writeFile(join(second, 'extra.txt'), 'extra')
        await writeFile(join(incoming, 'file.txt'), 'moved')
        await symlink(first, link, linkType)
        await api('set_config', { values: { vfs: { source: parent, directory_cache: 'watch', children: [
            { source: late, directory_cache: true }, { source: link, directory_cache: true },
        ] } } })
        await idle()
        // checking the cache itself rules out a successful listing from disk
        const counts = () => api('get_directory_cache_status', { uri: '/late/' })
        assert.equal((await counts()).directories, 0)
        assert.deepEqual((await counts()).problems, [{ path: late, kind: 'read', code: 'ENOENT' }])
        assert.deepEqual((await counts()).problemGroups, [{ kind: 'read', code: 'ENOENT', count: 1 }])
        assert.equal((await api('get_directory_cache_status', { uri: '/link/' })).problemCount, 0)
        await rename(incoming, late)
        await waitFor(async () => (await counts()).entries === 1)
        assert.equal((await counts()).problemCount, 0)
        await rename(late, incoming)
        await waitFor(async () => (await counts()).directories === 0)
        await mkdir(late)
        await waitFor(async () => (await counts()).directories === 1)
        assert.equal(await listed('/link/', 'old.txt'), true)
        await rm(link, { recursive: true })
        await symlink(second, link, linkType)
        await waitFor(() => listed('/link/', 'new.txt'))
        await idle()
        assert.equal((await api('get_directory_cache_status', { uri: '/link/' })).entries, 2)
        assert.equal(await listed('/link/', 'old.txt'), false)
        assert.deepEqual((await watchers()).sort(), [baseDir, parent].sort())
    })

    await t.test('only watched snapshots can skip checking for a missing comment file', async () => {
        const album = join(comments, 'album')
        await mkdir(album, { recursive: true })
        await writeFile(join(comments, 'song.mp3'), '')
        await writeFile(join(album, 'track.mp3'), '')
        await writeFile(join(album, 'DESCRIPT.ION'), 'track.mp3 existing note\n')
        await api('set_config', { values: { vfs: { source: comments, directory_cache: 'watch', can_upload: true } } })
        await idle()
        const query = { search: '*.mp3', searchComment: 'note' }
        const found = await api('get_file_list', query)
        assert.equal(found.list.length, 1)
        assert.equal(found.list[0].comment, 'existing note')
        assert.equal((await api('get_file_list', { search: '*.mp3' })).list.length, 2)
        await assert.rejects(readFile(probe), { code: 'ENOENT' })
        await api('get_file_list', { ...query, cache: 'no' })
        await readFile(probe)

        await api('comment', { uri: '/song.mp3', comment: 'first note' })
        assert.equal((await api('get_file_list', query)).list.length, 2)
        await api('comment', { uri: '/song.mp3', comment: '' })
        assert.equal((await api('get_file_list', query)).list.length, 1)
        await api('set_vfs', { uri: '/', props: { directory_cache: true } })
        await idle()
        await writeFile(join(comments, 'descript.ion'), 'song.mp3 external note\n')
        await waitFor(async () => (await api('get_file_list', query)).list.length === 2)
    })

    await t.test('Windows reconnects silent watchers and refreshes each share on a returning drive', { skip: process.platform !== 'win32' }, async () => {
        const root = join(baseDir, 'drive')
        const nested = join(root, 'nested')
        const manual = join(baseDir, 'independent')
        const excluded = join(root, 'excluded')
        await mkdir(nested, { recursive: true })
        await mkdir(manual)
        await mkdir(excluded)
        const vfs = { source: root, directory_cache: 4, children: [
            { source: nested, directory_cache: true },
            { source: excluded, directory_cache: false },
            { source: manual, directory_cache: true },
        ] }
        await api('set_config', { values: { vfs } })
        await idle()
        assert.deepEqual(await watchers(root), [root])
        assert.equal((await fetch(base + '/detach')).status, 200)
        await waitFor(async () => !(await watchers(root)).length)
        assert.equal((await fetch(base + '/mounting')).status, 200)
        assert.equal((await status()).updatingCount, 0)
        assert.equal((await status()).problemCount, 1)
        // the disk can be readable again before the next drive check
        await rename(nested, join(root, 'old'))
        assert.equal(await listed('/', 'nested/'), false)
        await mkdir(nested)
        await writeFile(join(nested, 'offline.txt'), '')
        await writeFile(join(excluded, 'uncached.txt'), '')
        await writeFile(join(manual, 'manual.txt'), '')
        assert.ok(await listed('/nested/', 'offline.txt'))
        assert.equal((await fetch(base + '/attach')).status, 200)
        await idle()
        assert.equal((await status()).problemCount, 0)
        assert.deepEqual(await watchers(root), [root])
        assert.equal((await status()).entries, 4)
        assert.equal(await listed('/independent/', 'manual.txt'), false)
        await writeFile(join(nested, 'later.txt'), '')
        await waitFor(async () => (await status()).entries === 5)
        assert.ok(await listed('/nested/', 'later.txt'))
    })

    await t.test('Windows keeps long paths and locked entries in complete listings', { skip: process.platform !== 'win32' }, async () => {
        const root = join(baseDir, 'long-path')
        const subfolder = 'a'.repeat(140)
        const folder = join(root, subfolder)
        const name = 'b'.repeat(140) + '.txt'
        const hidden = 'hidden-locked-entry.txt'
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, name), 'long')
        await writeFile(join(root, 'locked-entry.txt'), 'locked')
        await writeFile(join(root, hidden), 'hidden')
        assert.ok(await fswin.setAttributesAsync(join(root, hidden), { IS_HIDDEN: true }))
        await api('set_config', { values: { vfs: { source: root, directory_cache: true } } })
        await idle()
        assert.deepEqual((await status()).problems, [])
        assert.equal((await status()).entries, 4)
        for (const cache of [undefined, 'no']) {
            assert.ok(await listed('/', 'locked-entry.txt', cache))
            assert.equal(await listed('/', hidden, cache), false)
            assert.ok(await listed('/' + subfolder + '/', name, cache))
        }
    })

    await t.test('the recycle bin stays out of shares and cache even when hidden files are shown', async t => {
        const root = join(baseDir, 'volume')
        const bin = join(root, '$ReCyClE.BiN')
        const nested = join(bin, 'user')
        await mkdir(nested, { recursive: true })
        await writeFile(join(nested, 'discarded.txt'), '')
        await writeFile(join(root, '$RECYCLE.BIN.txt'), '')
        await symlink(nested, join(root, 'link'), linkType)
        const vfs = { source: root, directory_cache: 'watch', can_upload: true, can_archive: true,
            children: [{ name: 'alias', source: nested }] }
        t.after(async () => { await api('set_config', { values: { show_hidden_files: false, force_webdav_login: true } }) })
        await api('set_config', { values: { vfs, show_hidden_files: true, force_webdav_login: false } })
        await idle()
        assert.equal((await status()).directories, 1)
        assert.equal((await status()).entries, 1)
        for (const cache of [undefined, 'no']) {
            const { list } = await api('get_file_list', { uri: '/', cache })
            assert.deepEqual(list.map(({ n }: { n: string }) => n), ['$RECYCLE.BIN.txt'])
            assert.deepEqual((await api('get_file_list', { cache, search: 'discarded.txt' })).list, [])
        }
        for (const path of ['%24ReCyClE.BiN/user', 'alias', 'link'])
            assert.equal((await fetch(base + '/' + path + '/discarded.txt')).status, 404, path)
        const archive = await unzipper.Open.buffer(Buffer.from(await (await fetch(base + '/?get=zip')).arrayBuffer()))
        assert.deepEqual(archive.files.map(file => file.path), ['$RECYCLE.BIN.txt'])
        const dav = await fetch(base + '/', { method: 'PROPFIND', headers: { depth: 'infinity' } })
        assert.equal(dav.status, 207)
        assert.doesNotMatch(await dav.text(), /discarded\.txt|recycle\.bin\//i)
        assert.equal((await fetch(base + '/$recycle.bin/new.txt', { method: 'PUT', body: 'test' })).status, 404)
        await writeFile(join(nested, 'later.txt'), '')
        await writeFile(join(root, 'visible.txt'), '')
        await waitFor(() => listed('/', 'visible.txt'))
        await idle()
        const afterWrite = await status()
        assert.equal(afterWrite.directories, 1)
        assert.equal(afterWrite.entries, 2)
        assert.deepEqual(afterWrite.problems, [])
        await api('refresh_directory_cache')
        await idle()
        assert.equal((await status()).directories, 1)

        const link = join(root, 'link')
        const children = [
            { name: 'lazy', source: link, see_without_probing: true },
            { name: 'mixed', source: link, children: [{ name: 'virtual' }] },
        ]
        await api('set_config', { values: { vfs: { directory_cache: 'watch', children } } })
        await idle()
        assert.equal((await status()).directories, 0)
        assert.deepEqual(await watchers(root), [])
        assert.ok(await listed('/', 'lazy/'))
        assert.deepEqual((await api('get_file_list', { search: 'discarded.txt' })).list, [])
    })

    await t.test('missing watcher warns until refresh and a deleted subfolder leaves no warning', async () => {
        const root = join(baseDir, 'watch-outage')
        const child = join(root, 'child')
        await mkdir(child, { recursive: true })
        await api('set_config', { values: { vfs: { source: root, directory_cache: 'watch' } } })
        await idle()
        assert.deepEqual((await status()).problems, [{ path: root, kind: 'watch', code: 'ENOSPC' }])
        await api('refresh_directory_cache')
        await idle()
        assert.equal((await status()).problemCount, 0)
        await rm(child, { recursive: true })
        await waitFor(async () => (await status()).directories === 1)
        await idle()
        assert.deepEqual((await status()).problems, [])
    })

    await t.test('a file removed during a scan does not mark its parent as missing', { skip: process.platform === 'win32' }, async () => {
        const root = join(baseDir, 'race')
        await mkdir(root)
        await writeFile(vanishing, '')
        await api('set_config', { values: { vfs: { source: root, directory_cache: true } } })
        await idle()
        assert.deepEqual((await status()).problems, [{ path: vanishing, kind: 'read', code: 'ENOENT' }])
        await api('refresh_directory_cache')
        await idle()
        assert.equal((await status()).problemCount, 0)
    })

    await t.test('warnings respect preview limits and keep paths out of collapsed status', async () => {
        const children = Array.from({ length: 25 }, (_, i) => ({ source: join(baseDir, 'absent-' + i) }))
        await api('set_config', { values: { vfs: { directory_cache: true, children } } })
        await idle()
        const summary = await api('get_directory_cache_status', { paths: 'none', counts: false })
        assert.equal(summary.problemCount, 25)
        assert.deepEqual(summary.problems, [])
        assert.equal((await api('get_directory_cache_status', { paths: 'preview' })).problems.length, 20)
        assert.equal((await api('get_directory_cache_status', { paths: 'preview', allProblems: true })).problems.length, 25)
        assert.equal((await api('get_directory_cache_status', { allProblems: false })).problems.length, 20)
        assert.equal((await status()).problems.length, 25)
        const watched = join(baseDir, 'watch-preview')
        await mkdir(watched)
        await api('set_config', { values: { vfs: { directory_cache: true, children: [
            ...children, { source: watched, directory_cache: 'watch' },
        ] } } })
        await idle()
        const preview = await api('get_directory_cache_status', { paths: 'preview' })
        assert.equal(preview.problemCount, 26)
        assert.equal(preview.problems.length, 20)
        assert.deepEqual(preview.problems[0], { path: watched, kind: 'watch', code: 'ENOSPC' })
        assert.deepEqual(preview.problemGroups, [
            { kind: 'read', code: 'ENOENT', count: 25 },
            { kind: 'watch', code: 'ENOSPC', count: 1 },
        ])
        assert.deepEqual((await api('get_directory_cache_status', { paths: 'none' })).problemGroups, [])
        assert.deepEqual((await api('get_directory_cache_status', { uri: '/watch-preview/' })).problemGroups,
            [{ kind: 'watch', code: 'ENOSPC', count: 1 }])
    })

    await t.test('legacy global settings migrate without overriding an explicit root', async () => {
        await api('set_config', { values: { directory_cache: 0 } })
        assert.equal((await api('get_vfs')).root.directory_cache, false)
        await api('set_config', { values: { directory_cache: 1 } })
        assert.equal((await api('get_vfs')).root.directory_cache, 1)
        await api('set_config', { values: { directory_cache: -1, vfs: { source, directory_cache: false } } })
        assert.equal((await api('get_vfs')).root.directory_cache, false)
        assert.equal((await status()).enabled, false)
    })

    await t.test('Windows restores file, folder and plugin watches with the cache disabled', { skip: process.platform !== 'win32' }, async () => {
        const plugin = join(cwd, 'plugins/drive-test')
        await mkdir(plugin)
        await writeFile(join(plugin, 'plugin.js'), `
exports.apiRequired = 1
exports.init = api => {
    const value = require('./helper')
    global.starts = (global.starts || 0) + 1
    api.registerPublicRoute('value', ctx => { ctx.body = value + global.starts })
}
`)
        await writeFile(join(plugin, 'helper.js'), 'module.exports = "original"')
        await api('set_config', { values: { enable_plugins: ['drive-test'] } })
        const value = () => fetch(base + '/~/plugins/drive-test/value').then(r => r.text())
        const html = async () => (await api('get_custom_html')).sections.top
        await waitFor(async () => await value() === 'original1')
        assert.equal(await html(), 'original')
        assert.equal((await fetch(base + '/detach')).status, 200)
        await mkdir(join(cwd, 'icons'))
        await edit('offline')
        assert.equal((await fetch(base + '/attach')).status, 200)
        await check('offline', 2)
        await edit('later')
        await check('later', 3)
        assert.equal((await fetch(base + '/detach')).status, 200)
        await rename(join(cwd, 'custom.html'), join(cwd, 'old.html'))
        await rename(join(plugin, 'plugin.js'), join(plugin, 'old.js'))
        assert.equal((await fetch(base + '/attach')).status, 200)
        await waitFor(async () => await html() === '')
        await waitFor(async () => (await fetch(base + '/~/plugins/drive-test/value')).status === 404)

        async function edit(name: string) {
            await writeFile(join(cwd, 'custom.html'), name)
            await writeFile(join(cwd, 'icons', name + '.svg'), name)
            await writeFile(join(plugin, 'helper.js'), 'module.exports = "' + name + '"')
        }

        async function check(name: string, starts: number) {
            await waitFor(async () => await value() === name + starts)
            assert.equal(await html(), name)
            assert.equal(await fetch(base + '/~/icons/' + name).then(r => r.text()), name)
        }
    })

    async function watchers(root = baseDir) {
        const paths: string[] = await (await fetch(base + '/watchers')).json()
        return paths.map(normalizeCachePath).filter(path => path.startsWith(root))
    }

    async function listed(uri: string, name: string, cache?: string) {
        const { list } = await api('get_file_list', { uri, cache })
        return list.some((entry: { n: string }) => entry.n === name)
    }

    function idle() {
        return waitFor(async () => !(await status()).updatingCount)
    }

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

test('virtual folders inherit schedules and shared sources use the shortest interval', () => {
    const plan = directoryCachePlan({ directory_cache: 168, children: [
        { name: 'virtual', children: [{ name: 'a', source: 'a' }, { name: 'b', source: 'b' }] },
        { name: 'alias', source: 'a', directory_cache: 4 },
        { name: 'disabled', source: 'a', directory_cache: false },
        { name: 'other', source: 'b', directory_cache: 'watch' },
    ] }, node => node.name!)
    assert.deepEqual([...plan.intervals.keys()].sort((a, b) => a - b), [4, 168])
    assert.deepEqual(plan.intervals.get(4), [normalizeCachePath('a')])
    assert.equal(plan.scopes.get('/virtual/')?.size, 2)
    assert.equal(plan.scopes.get('/disabled/')?.size, 0)
})

test('Enabled is inherited and yields to watching on a shared path in either order', () => {
    const plan = directoryCachePlan({ directory_cache: true, children: [
        { name: 'manual', source: 'a' }, { name: 'disabled', source: 'a', directory_cache: false },
        { name: 'first', source: 'b' }, { name: 'second', source: 'b', directory_cache: 'watch' },
        { name: 'third', source: 'c', directory_cache: 'watch' }, { name: 'fourth', source: 'c' },
    ] }, node => node.name!)
    assert.deepEqual([...plan.modes.values()], [true, 'watch', 'watch'])
    assert.equal(plan.intervals.size, 0)
})

test('only numeric modes schedule rescans, even when true shares a path with 1', () => {
    const plan = directoryCachePlan({ directory_cache: true, children: [
        { name: 'enabled', source: 'a' }, { name: 'other', source: 'b' },
        { name: 'hourly', source: 'b', directory_cache: 1 },
        { name: 'weekly', source: 'c', directory_cache: 168 }, { name: 'alias', source: 'c' },
    ] }, node => node.name!)
    assert.deepEqual([...plan.modes.values()], [true, 1, 168])
    assert.deepEqual(plan.intervals.get(1), [normalizeCachePath('b')])
})
