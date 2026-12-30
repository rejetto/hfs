import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import fs, { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { KvStorage } from '@rejetto/kvstorage'
import { resolveDiskName, sameDiskEntry } from '../src/diskNames'
import { compiledServer, serverRuntime } from './server'

test('only overlapping disk name lookups in the same directory share statfs', { skip: process.platform !== 'linux' }, async t => {
    const checks = t.mock.method(fs, 'statfs')
    const dir = tmpdir()
    const other = join(dir, 'hfs-other')
    assert.deepEqual(await Promise.all([...pair(), resolveDiskName(other, 'a.txt')]), ['a.txt', 'b.txt', 'a.txt'])
    assert.deepEqual(checks.mock.calls.map(call => call.arguments[0]), [dir, other])

    const offline = Object.assign(Error('offline'), { code: 'EIO' })
    checks.mock.mockImplementationOnce(async () => { throw offline })
    await Promise.all(pair().map(lookup => assert.rejects(lookup, offline)))
    assert.equal(checks.mock.callCount(), 3)

    assert.equal(await resolveDiskName(dir, 'c.txt'), 'c.txt')
    assert.equal(checks.mock.callCount(), 4)

    function pair() {
        return [resolveDiskName(dir, 'a.txt'), resolveDiskName(dir, 'b.txt')]
    }
})

test('disk name comparisons preserve independent hard links', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'hfs-links-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'first')
    await writeFile(file, '')
    const alias = join(dir, 'FIRST')
    const other = existsSync(alias) ? join(dir, 'second') : alias
    await link(file, other)
    assert.equal(await sameDiskEntry(file, other), false)
    if (other !== alias) assert.equal(await sameDiskEntry(file, alias), true)
    assert.equal(await sameDiskEntry(file, join(file, 'stale')), false)
})

test('VFS and upload metadata follow name equivalence on the shared volume', { timeout: 30000 }, async t => {
    // keep the hard-link test on the host filesystem when exercising a mounted FAT volume
    const cwd = await mkdtemp(join(process.env.HFS_TEST_SHARE || tmpdir(), 'hfs-names-'))
    const share = join(cwd, 'share')
    const folder = join(share, 'Photos')
    await mkdir(folder, { recursive: true })
    const aliases = existsSync(join(share, 'PHOTOS'))
    if (!aliases) await mkdir(join(share, 'PHOTOS'))
    await writeFile(join(folder, 'item.txt'), 'original')
    if (!aliases) await writeFile(join(share, 'PHOTOS', 'item.txt'), 'distinct')
    await mkdir(join(share, 'Docs'))
    await writeFile(join(share, 'Docs', 'Guide.txt'), 'guide')
    await writeFile(join(share, 'Docs', 'About.txt'), 'about')
    if (!aliases) await writeFile(join(share, 'Docs', 'guide.txt'), 'other guide')
    const page = join(share, 'Notes.html')
    await writeFile(page, 'text')
    if (!aliases) await writeFile(join(share, 'NOTES.HTML'), 'other')
    await mkdir(join(share, 'Pending'))
    await writeFile(join(share, 'Pending', 'Page.html'), 'draft')
    await writeFile(join(share, 'Upload.html'), 'old')
    await writeFile(join(share, 'Old.html'), 'old')
    await writeFile(join(share, 'Clean.html'), 'local')
    const trip = join(share, 'Summer Trip')
    await mkdir(trip)
    await writeFile(join(trip, 'day.txt'), 'day')
    await writeFile(join(share, 'Journal Entry.log'), 'journal')
    await writeFile(join(share, 'Picnic Album.html'), 'album')
    const vfat = process.platform === 'linux' && (await fs.statfs(share)).type === 0x4d44
    const ignoresDots = existsSync(join(share, 'Journal Entry.log.'))
    if (!ignoresDots) await writeFile(join(share, 'Journal Entry.log.'), 'literal dot')
    if (!vfat && process.platform !== 'win32') await writeFile(join(share, 'PICNIC~1.HTM'), 'literal tilde')
    // existing fallback records must survive a restart, even if the native module is available now
    const db = new KvStorage()
    await db.open(join(cwd, 'file-attr.kv'))
    await db.put(page + '|uploader', { approved: false })
    await db.put(join(share, 'Picnic Album.html') + '|uploader', { approved: false })
    // a stale record can become an alias only once the destination exists
    await db.put(join(share, 'DRAFT.HTML') + '|uploader', { approved: true })
    await db.put(join(share, 'Pending', 'Page.html') + '|uploader', { approved: false })
    await db.put(join(share, 'Upload.html') + '|uploader', { approved: true })
    await db.put(join(share, 'Old.html') + '|uploader', { approved: false })
    await db.put(join(share, 'Old.html') + '|comment', 'keep')
    await db.close()
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, https_port: -1, listen_interface: '127.0.0.1', localhost_admin: false,
        open_browser_at_start: false, enable_plugins: [], log: '', error_log: '', min_available_mb: 0,
        dont_overwrite_uploading: false,
        vfs: { source: share, can_delete: true, can_upload: true,
            masks: { '*.log': { can_read: false } },
            rename: { [aliases ? 'docs/guide.txt' : 'Docs/Guide.txt']: 'Manual.txt',
                [aliases ? 'DOCS/About.txt' : 'Docs/About.txt']: 'Info.txt' },
            children: [
                { name: 'Gallery', source: aliases ? join(cwd, 'SHARE', 'photos') : folder, can_read: false, can_see: false },
                { name: 'Summer', source: trip, can_read: false, can_see: false },
            ] },
    }))
    const child = spawn(serverRuntime, [compiledServer, '--cwd', cwd, '--no-central'], {
        cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stopped = once(child, 'exit')
    t.after(async () => {
        child.kill('SIGKILL')
        await stopped
        await rm(cwd, { recursive: true, force: true })
    })
    let output = '', base = ''
    child.stdout.on('data', chunk => output += chunk)
    child.stderr.on('data', chunk => output += chunk)
    for (let i = 0; i < 250 && !base; i++) {
        assert.equal(child.exitCode, null, output)
        base = /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1] || ''
        if (!base) await delay(50)
    }
    assert.ok(base, output)
    const denied = await send('Photos/item.txt')
    assert.ok([401, 403, 404].includes(denied.status))
    assert.equal((await send('PHOTOS/item.txt')).status, aliases ? denied.status : 200)
    const masked = await send('Journal Entry.log')
    assert.ok([401, 403, 404].includes(masked.status))
    assert.equal((await send('Picnic Album.html')).status, 403)
    // HFS rejects trailing dots on Windows even when NTFS stores the literal name
    if (process.platform === 'win32')
        assert.equal((await send('Journal Entry.log.')).status, 404)
    else if (ignoresDots) {
        assert.equal((await send('Journal Entry.log..')).status, masked.status)
        assert.equal((await send('Summer Trip./day.txt')).status, denied.status)
        assert.equal((await send('Picnic Album.html.')).status, 403)
        assert.equal(await (await send('Picnic Album.html.?dl')).text(), 'album')
    }
    else
        assert.equal(await (await send('Journal Entry.log.')).text(), 'literal dot')
    if (vfat) {
        // the nonumtail mount option omits the numeric suffix for unambiguous short names
        const numeric = existsSync(join(share, 'SUMMER~1'))
        const shortFolder = numeric ? 'SUMMER~1' : 'SUMMERTR'
        const shortLog = numeric ? 'JOURNA~1.LOG' : 'JOURNALE.LOG'
        const shortPage = numeric ? 'PICNIC~1.HTM' : 'PICNICAL.HTM'
        for (const name of [shortFolder, shortLog, shortPage]) assert.ok(existsSync(join(share, name)), name)
        assert.equal((await send(shortFolder + '/day.txt')).status, denied.status)
        assert.equal((await send(shortLog)).status, masked.status)
        assert.equal((await send(shortPage)).status, 403)
        assert.equal(await (await send(shortPage.toLowerCase() + '.?dl')).text(), 'album')
        assert.equal((await send(shortPage, { method: 'PUT', body: 'updated' })).status, 200)
        assert.equal((await send('Picnic Album.html')).status, 403)
        assert.equal(await (await send('Picnic Album.html?dl')).text(), 'updated')
    }
    else if (process.platform !== 'win32')
        assert.equal(await (await send('PICNIC~1.HTM')).text(), 'literal tilde')
    const listing = await api('get_file_list', { uri: '/' })
    const names = (await listing.json()).list.map((x: { n: string }) => x.n)
    assert.ok(!names.includes('Photos/'))
    assert.equal(names.includes('PHOTOS/'), !aliases)
    const docs = await api('get_file_list', { uri: '/Docs/' })
    const listed = (await docs.json()).list.map((x: { n: string }) => x.n)
    assert.deepEqual(listed.sort(), aliases ? ['Info.txt', 'Manual.txt'] : ['Info.txt', 'Manual.txt', 'guide.txt'])
    assert.equal(await (await send('Docs/Manual.txt')).text(), 'guide')
    assert.equal(await (await send(aliases ? 'docs/Info.txt' : 'Docs/Info.txt')).text(), 'about')
    const search = await api('get_file_list', { uri: '/', search: 'Manual' })
    assert.deepEqual((await search.json()).list.map((x: { n: string }) => x.n), ['Docs/Manual.txt'])
    assert.equal((await send('Notes.html')).status, 403)
    assert.equal((await send('NOTES.HTML')).status, aliases ? 403 : 200)
    assert.equal((await send('Notes.html?dl')).status, 200)
    await api('rename', { uri: aliases ? '/NOTES.HTML' : '/Notes.html', dest: 'Draft.html' })
    assert.equal((await send('Draft.html')).status, 403)
    await api('rename', { uri: '/Draft.html', dest: 'draft.html' })
    assert.equal((await send('draft.html')).status, 403)
    const moving = aliases ? 'DRAFT.HTML' : 'draft.html'
    const moved = await api('move_files', { uri_from: ['/' + moving], uri_to: '/Docs/' })
    assert.deepEqual((await moved.json()).errors, [null])
    assert.equal((await send('Docs/draft.html')).status, 403)
    await writeFile(page, 'replacement')
    assert.equal((await send('Notes.html')).status, 200)
    if (!aliases) assert.equal((await send('NOTES.HTML')).status, 200)
    await api('rename', { uri: aliases ? '/PENDING/' : '/Pending/', dest: 'Moved' })
    assert.equal((await send('Moved/Page.html')).status, 403)
    assert.equal((await send(aliases ? 'MOVED/Page.html' : 'Moved/Page.html', { method: 'DELETE' })).status, 200)
    await writeFile(join(share, 'Moved', 'Page.html'), 'replacement')
    assert.equal((await send('Moved/Page.html')).status, 200)
    await api('rename', { uri: '/Clean.html', dest: aliases ? 'OLD.HTML' : 'Old.html' })
    assert.equal((await send('Old.html')).status, 200)
    assert.equal((await send('Upload.html')).status, 200)
    assert.equal((await send('UPLOAD.HTML', { method: 'PUT', body: 'new' })).status, 200)
    assert.equal((await send('UPLOAD.HTML')).status, 403)
    assert.equal((await send('Upload.html')).status, aliases ? 403 : 200)
    assert.equal(await (await send('UPLOAD.HTML?dl')).text(), 'new')

    child.kill('SIGKILL')
    await stopped
    // reopen the journal to check that moves and deletes survive a restart
    await db.open(join(cwd, 'file-attr.kv'))
    try {
        assert.deepEqual(await db.get(join(share, 'Docs', moving) + '|uploader'), { approved: false })
        assert.equal(db.has(page + '|uploader'), false)
        assert.equal(db.has(join(share, 'DRAFT.HTML') + '|uploader'), !aliases)
        assert.equal(db.has(join(share, 'Moved', 'Page.html') + '|uploader'), false)
        assert.equal(db.has(join(share, 'Old.html') + '|uploader'), false)
        assert.equal(await db.get(join(share, 'Old.html') + '|comment'), 'keep')
    }
    finally { await db.close() }

    async function api(name: string, params: object) {
        const res = await send('~/api/' + name, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-hfs-anti-csrf': '1' },
            body: JSON.stringify(params),
        })
        assert.equal(res.status, 200, await res.clone().text())
        return res
    }

    function send(path: string, init?: RequestInit) {
        return fetch(base + '/' + path, { ...init, signal: AbortSignal.timeout(5000) })
    }
})
