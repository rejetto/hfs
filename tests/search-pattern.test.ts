import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import unzipper from 'unzipper'
import { makeSearchMatcher, pattern2filter } from '../src/searchPattern'

test('a lone search wildcard keeps its matching rules with no regex timeout budget', () => {
    const filter = pattern2filter('*', { elapsed: 30, matches: 9 })
    assert.equal(filter(''), false)
    for (const name of ['file.txt', '.hidden', 'é'])
        assert.equal(filter(name), true, name)
})

test('search pauses immediately when a 10-match window exceeds 30 ms and resumes all its filters', async t => {
    const budget = { elapsed: 0, matches: 0 }
    const name = pattern2filter('file?', budget)
    const comment = pattern2filter('note?', budget)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0, duration = 1, starting = true
    t.mock.method(performance, 'now', () => {
        now += starting ? 1000 : duration // traversal time between matches is outside the window
        starting = !starting
        return now
    })
    for (let i = 0; i < 500; i++) {
        duration = i % 10 === 0 ? 21 : 1
        assert.equal(i % 2 ? name('file1') : comment('note1'), true)
    }
    assert.deepEqual(budget, { elapsed: 0, matches: 0 })
    duration = 20
    assert.equal(name('file1'), true)
    duration = 990
    const miss = comment('other')
    assert.ok(miss instanceof Promise)
    duration = 1
    const hit = name('file2')
    assert.ok(hit instanceof Promise)
    assert.equal(pattern2filter('file?', { elapsed: 0, matches: 0 })('file3'), true)
    t.mock.timers.tick(1009) // 20 + 990 ms of matching, all in the same window
    await Promise.resolve()
    assert.equal(budget.elapsed, 1010) // still pausing, or a shorter pause would have reset it already
    assert.equal(budget.matches, 2) // the queued comparison has not run
    t.mock.timers.tick(1)
    assert.deepEqual(await Promise.all([miss, hit]), [false, true])
    assert.deepEqual(budget, { elapsed: 1, matches: 3 })

    budget.matches = 9
    budget.elapsed = 30
    const last = name('file4')
    assert.ok(last instanceof Promise)
    t.mock.timers.tick(31)
    assert.equal(await last, true)
    assert.deepEqual(budget, { elapsed: 0, matches: 0 })

    duration = 999
    const slow = comment('note2')
    assert.ok(slow instanceof Promise)
    t.mock.timers.tick(999)
    assert.equal(await slow, true)
    duration = 1000
    assert.throws(() => name('file4'), /single comparison took 1000 ms/)
    duration = 1
    assert.throws(() => comment('note1'), /single comparison took 1000 ms/)
})

test('the RE2 fallback for a native pattern is compiled once on first use', t => {
    const compile = t.mock.method(require('re2js').RE2JS, 'compile')
    const match = pattern2filter('file?.txt')
    assert.ok(match('old-file1.txt'))
    assert.equal(compile.mock.callCount(), 0)
    assert.ok(match('file🎵.txt'))
    assert.ok(match('fileé.txt'))
    assert.equal(compile.mock.callCount(), 1)
})

test('comment wildcards match slashes as ordinary characters', () => {
    const match = (glob: string, text: string) => pattern2filter(glob)(text)
    for (const text of ['album/foto1.jpg', 'album-foto1.jpg', 'album/foto🎵.jpg'])
        assert.ok(match('foto?.jpg', text), text)
    assert.ok(match('foto?.jpg', 'foto/.jpg'))
    assert.ok(match('inizio*fine', 'inizio/un/commento/fine'))
    assert.equal(match('foto[^/].jpg', 'foto/.jpg'), false)
    assert.ok(match('foto[^/]?"-x"*', 'foto1/"-x"'))
    assert.equal(match('foto[^/]?"-x"*', 'foto//"-x"'), false)
    // a stray bracket makes picomatch repair its output, and wildcards must be translated on that path too
    assert.ok(match('foto]?x*', 'foto]/x'))
    assert.equal(match('foto][^/]?x*', 'foto]//x'), false)
    assert.ok(match('cartella/?oto*', 'cartella/.oto'))
})

test('only bounded ASCII basename matches take the native search path', t => {
    const re2 = t.mock.method(require('re2js').RE2JS.prototype, 'test')
    const examples = [
        ['*report*|*notes*', 'Meeting-NOTES.txt', true, false],
        ['*file?.txt*', 'old-file1.txt.bak', true, false],
        ['photo*2026.jpg', 'PHOTO-2026.jpg', true, false],
        ['aba*aba', 'ababa', false, false],
        ['cat|dog*', 'tomcat', false, false],
        ['a*|', 'other', false, false],
        ['*.txt|note?', 'notes', true, false],
        ['*.txt|note?', 'a.txt\n', false, false],
        ['*.txt|note?', 'note\n', true, false],
        ['!*.mp3|*.wav', 'audio.wav', false, false],
        ['*file?.txt*', 'file🎵.txt', true, true],
        ['*k*', 'K', true, true],
        ['*notes*', 'notes/archive', true, true],
        ['report*2026*.txt', 'report-may-2026-v2.txt', true, true],
        ['*file[0-9].txt', 'FILE2.txt', true, true],
        ['*notes*|*file[0-9].txt', 'notes', true, true],
        ['a'.repeat(256) + '*', 'a'.repeat(256), true, true],
        ['file.*', 'file.', false, true],
    ] as const
    for (const [mask, name, expected, usesRe2] of examples) {
        re2.mock.resetCalls()
        assert.equal(makeSearchMatcher(mask)(name), expected, mask)
        assert.equal(re2.mock.callCount(), Number(usesRe2), mask)
    }
})

test('search patterns match the supplied text, Unicode wildcards and extensions', () => {
    const examples = [
        ['folder', 'folder/README.TXT', true],
        ['*.txt', 'README.TXT', true],
        ['*.txt', 'README.TXT.bak', false],
        ['*.txt', 'readmetxt', false],
        ['file*', 'FILENAME.txt', true],
        ['file*', 'somefile.txt', false],
        ['file?.txt', 'file🎵.txt', true],
        ['file?.txt', 'file🎵🎵.txt', false],
        ['!*.mp3|*.wav', 'audio.wav', false],
        ['!*.mp3|*.wav', 'audio.txt', true],
        ['!*.mp3', 'file\n.txt', false],
        ['**', '.hidden', false],
        ['folder/**', 'folder', true],
        ['.*', '.hidden', true],
        ['*.*', 'file.', false],
        ['file.*', 'file..', false],
        ['file.*', 'file..txt', true],
        ['file.*|doc.*', 'file.', false],
        ['*(file.*|doc.*)', 'file.', false],
        ['file.**', 'file.\n', true],
        ['(file.*)txt', 'file.txt', true],
        ['file.*.txt', 'file..txt', true],
        ['file.*.txt', 'file.\n.txt', false],
        // double quotes are ordinary characters, not delimiters of literal text
        ['"my file"', 'a "my file" b', true],
        ['"my file"', 'my file', false],
        ['*".tar"*', 'a".tar"', true],
        ['*".tar"*', 'a.tar', false],
        ['my"file', 'a my"file', true],
        ['\\"hi\\"', 'say "hi"', true],
        ['\\"hi\\"', 'say hi', false],
    ] as const
    for (const [pattern, name, expected] of examples)
        assert.equal(pattern2filter(pattern)(name), expected, JSON.stringify({ pattern, name }))
})

test('unsupported or oversized search patterns fail when compiled', () => {
    for (const pattern of ['(?=file)file*', '!(?=file)file*', '(ab)\\1*'])
        assert.throws(() => pattern2filter(pattern), /Invalid or unsupported search pattern/)
    assert.throws(() => pattern2filter('a'.repeat(4097)), /4096 characters/)
})

test('JSON, SSE and ZIP use the same wildcard search', { timeout: 30000 }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'hfs-search-pattern-'))
    const normal = join(cwd, 'normal')
    await mkdir(normal)
    const names = ['REPORT.pdf', 'BAR.txt', 'FILE2.txt', 'audio.wav', 'audio.MP3', 'audio2mp3', 'ababZtail', 'aaabtail', 'literal+name']
    await Promise.all(names.map(name => writeFile(join(normal, name), name)))
    await writeFile(join(normal, 'descript.ion'), 'FILE2.txt Review2/test\nBAR.txt Foto/estate/Foto1.jpg\n')
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, https_port: -1, listen_interface: '127.0.0.1', open_browser_at_start: false,
        enable_plugins: [], log: '', error_log: '', upnp: false, auto_check_update: false,
        vfs: { children: [{ name: 'normal', source: normal }] },
    }))
    // simulate slow comparisons for disk names, virtual names and comments without burning CPU
    const preload = join(cwd, 'search-clock.cjs')
    await writeFile(preload, `
        const proto = require(${JSON.stringify(require.resolve('re2js'))}).RE2JS.prototype
        const test = proto.test, now = performance.now.bind(performance)
        let extra = 0
        Object.defineProperty(performance, 'now', { value: () => now() + extra })
        proto.test = function (value) {
            if (['BAR.txt', 'normal', 'Review2/test'].includes(value)) extra += 31
            if (value === 'slow-comparison.txt') extra += 1000
            return test.call(this, value)
        }
    `)
    const child = spawn(process.execPath, ['--require', preload, '--import', 'tsx', 'src/index.ts', '--cwd', cwd, '--no-central'], {
        cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stopped = once(child, 'exit')
    // an external deadline also bounds a regression that stops the server's event loop
    const deadline = setTimeout(() => child.kill('SIGKILL'), 20000)
    let output = '', base = ''
    child.stdout.on('data', chunk => output += chunk)
    child.stderr.on('data', chunk => output += chunk)
    t.after(async () => {
        clearTimeout(deadline)
        child.kill('SIGKILL')
        await stopped
        await rm(cwd, { recursive: true, force: true })
    })
    for (let i = 0; i < 200 && !base; i++) {
        assert.equal(child.exitCode, null, output)
        base = /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1] || ''
        if (!base) await delay(50)
    }
    assert.ok(base, output)
    const controls = [
        ['report', ['REPORT.pdf']],
        ['report.pdf', ['REPORT.pdf']],
        ['*mp3', ['audio.MP3', 'audio2mp3']],
        ['*.mp3', ['audio.MP3']],
        ['audio*', ['audio.MP3', 'audio2mp3', 'audio.wav']],
        ['audio.*', ['audio.MP3', 'audio.wav']],
        ['report|bar', ['REPORT.pdf', 'BAR.txt']],
        ['{report,bar}*', ['REPORT.pdf', 'BAR.txt']],
        ['file[0-9]*', ['FILE2.txt']],
        ['!*.mp3', names.filter(name => name !== 'audio.MP3')],
        ['file?.txt', ['FILE2.txt']],
        ['(ab)+Z*', ['ababZtail']],
        ['a+b*', ['ababZtail', 'aaabtail']],
        ['literal\\+name', ['literal+name']],
        ['', names],
    ] as const
    for (const [search, expected] of controls) {
        const response = await list({ uri: '/normal/', search })
        assert.equal(response.status, 200, await response.clone().text())
        const body = await response.json()
        assert.deepEqual(body.list.map((entry: { n: string }) => entry.n).sort(), [...expected].sort(), search)
    }
    const combined = await list({ uri: '/normal/', search: '*.txt', fileMask: 'file[0-9]*' })
    assert.deepEqual((await combined.json()).list.map((entry: { n: string }) => entry.n), ['FILE2.txt'])
    const comment = await list({ uri: '/normal/', searchComment: 'review?' })
    assert.deepEqual((await comment.json()).list.map((entry: { n: string }) => entry.n), ['FILE2.txt'])
    for (const searchComment of ['foto', 'estate', 'f?to/estate', 'foto?.jpg']) {
        const response = await list({ uri: '/normal/', searchComment })
        assert.deepEqual((await response.json()).list.map((entry: { n: string }) => entry.n), ['BAR.txt'], searchComment)
    }
    const sse = await list({ uri: '/', search: 'file[0-9]*' }, { accept: 'text/event-stream' })
    assert.equal(sse.status, 200)
    const events = await sse.text()
    assert.match(events, /normal\/FILE2\.txt/)
    assert.doesNotMatch(events, /BAR\.txt|"normal\/"/)
    for (const field of ['search', 'fileMask', 'searchComment']) {
        const response = await list({ uri: '/normal/', [field]: '(?=file)file*' })
        assert.equal(response.status, 400, await response.clone().text())
        assert.match(await response.text(), /Invalid or unsupported search pattern/)
    }
    const zip = await send('/?' + new URLSearchParams({ get: 'zip', search: 'file[0-9]*' }))
    assert.equal(zip.status, 200, await zip.clone().text())
    const files = (await unzipper.Open.buffer(Buffer.from(await zip.arrayBuffer()))).files
    assert.deepEqual(files.map(file => file.path), ['normal/FILE2.txt'])
    const zipComments = await send('/?' + new URLSearchParams({ get: 'zip', searchComment: 'foto?.jpg' }))
    const archive = await unzipper.Open.buffer(Buffer.from(await zipComments.arrayBuffer()))
    assert.deepEqual(archive.files.map(file => file.path), ['normal/BAR.txt'])
    const rejected = await send('/normal/?' + new URLSearchParams({ get: 'zip', search: '(?=file)file*' }))
    assert.equal(rejected.status, 400, await rejected.text())
    await writeFile(join(normal, 'slow-comparison.txt'), '')
    const query = { uri: '/normal/', search: 'file[0-9]*', cache: 'no' }
    const failure = await list(query)
    assert.equal(failure.status, 400)
    assert.match(await failure.text(), /single comparison took 1000 ms/)
    const streamFailure = await list(query, { accept: 'text/event-stream' })
    assert.match(await streamFailure.text(), /single comparison took 1000 ms/)
    const zipFailure = await send('/normal/?' + new URLSearchParams({ get: 'zip', search: query.search }))
    assert.equal(zipFailure.status, 400)
    assert.equal((await list({ uri: '/normal/' })).status, 200)
    assert.doesNotMatch(output, /unhandledRejection|UnhandledPromiseRejection/)

    function list(params: Record<string, string>, headers?: Record<string, string>) {
        return send('/~/api/get_file_list?' + new URLSearchParams(params), { headers })
    }

    function send(path: string, init: RequestInit = {}) {
        return fetch(base + path, { ...init, signal: AbortSignal.timeout(5000) })
    }
})
