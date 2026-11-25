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
    const filter = pattern2filter('*', { remaining: 0 })
    assert.equal(filter(''), false)
    for (const name of ['file.txt', '.hidden', 'é'])
        assert.equal(filter(name), true, name)
})

test('guarded searches charge matching time against their shared budget', () => {
    const budget = { remaining: Number.MIN_VALUE }
    const filter = pattern2filter('file?', budget)
    assert.throws(() => filter('file1'), /total matching time limit/)
    assert.ok(budget.remaining <= 0)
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
    await writeFile(join(normal, 'descript.ion'), 'FILE2.txt Review2\nBAR.txt Foto/estate\n')
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, https_port: -1, listen_interface: '127.0.0.1', open_browser_at_start: false,
        enable_plugins: [], log: '', error_log: '', upnp: false, auto_check_update: false,
        vfs: { children: [{ name: 'normal', source: normal }] },
    }))
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', '--cwd', cwd, '--no-central'], {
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
    const combined = await list({ uri: '/normal/', search: 'file?', fileMask: '*.txt' })
    assert.deepEqual((await combined.json()).list.map((entry: { n: string }) => entry.n), ['FILE2.txt'])
    const comment = await list({ uri: '/normal/', searchComment: 'review?' })
    assert.deepEqual((await comment.json()).list.map((entry: { n: string }) => entry.n), ['FILE2.txt'])
    for (const searchComment of ['foto', 'estate', 'f?to/estate']) {
        const response = await list({ uri: '/normal/', searchComment })
        assert.deepEqual((await response.json()).list.map((entry: { n: string }) => entry.n), ['BAR.txt'], searchComment)
    }
    const sse = await list({ uri: '/normal/', search: 'file?.txt' }, { accept: 'text/event-stream' })
    assert.equal(sse.status, 200)
    assert.match(await sse.text(), /FILE2\.txt/)
    for (const field of ['search', 'fileMask', 'searchComment']) {
        const response = await list({ uri: '/normal/', [field]: '(?=file)file*' })
        assert.equal(response.status, 400, await response.clone().text())
        assert.match(await response.text(), /Invalid or unsupported search pattern/)
    }
    const zip = await send('/?' + new URLSearchParams({ get: 'zip', search: 'file?.txt' }))
    assert.equal(zip.status, 200, await zip.clone().text())
    const files = (await unzipper.Open.buffer(Buffer.from(await zip.arrayBuffer()))).files
    assert.deepEqual(files.map(file => file.path), ['normal/FILE2.txt'])
    const rejected = await send('/normal/?' + new URLSearchParams({ get: 'zip', search: '(?=file)file*' }))
    assert.equal(rejected.status, 400, await rejected.text())
    assert.equal((await list({ uri: '/normal/' })).status, 200)
    assert.doesNotMatch(output, /unhandledRejection|UnhandledPromiseRejection/)

    function list(params: Record<string, string>, headers?: Record<string, string>) {
        return send('/~/api/get_file_list?' + new URLSearchParams(params), { headers })
    }

    function send(path: string, init: RequestInit = {}) {
        return fetch(base + path, { ...init, signal: AbortSignal.timeout(5000) })
    }
})
