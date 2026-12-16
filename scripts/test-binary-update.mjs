// both archives must be trusted because this test runs their executables
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import unzipper from 'unzipper'

const [previous, upgrade] = process.argv.slice(2)
if (!previous || !upgrade) throw Error("Expected paths to the previous and new ZIP files")
const name = process.platform === 'win32' ? 'hfs.exe' : 'hfs'
const cwd = await mkdtemp(join(tmpdir(), 'hfs-update-'))
const exe = join(cwd, name)
const source = createServer((_, res) => createReadStream(upgrade).pipe(res))
try {
    const original = await binary(previous)
    const next = await binary(upgrade)
    assert.notEqual(await hash(original), await hash(next))
    await writeFile(exe, original, { mode: 0o755 })
    await copyFile(previous, join(cwd, 'hfs-installed.zip'))
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, listen_interface: '127.0.0.1', open_browser_at_start: false,
        auto_check_update: false, upnp_enabled: false, enable_plugins: [],
    }))
    source.listen(0, '127.0.0.1')
    await once(source, 'listening')
    await run(original, 'http://127.0.0.1:' + source.address().port + '/update.zip')
    await run(next, 'previous')
    await run(original)
    console.log("Upgrade and rollback passed")
}
finally {
    source.close()
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 })
}

async function binary(zip) {
    const entry = (await unzipper.Open.file(zip)).files.find(f => f.path === name)
    assert(entry, "Missing " + name + " in " + zip)
    return entry.buffer()
}

async function hash(input) {
    const digest = createHash('sha256')
    if (typeof input === 'string') {
        for await (const chunk of createReadStream(input)) digest.update(chunk)
    }
    else digest.update(input)
    return digest.digest('hex')
}

async function run(expected, tag) {
    assert.equal(await hash(exe), await hash(expected))
    // no terminal, so the test plays the role of a service supervisor between updates
    const child = spawn(exe, ['--cwd', cwd, '--no-central'], {
        cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stopped = once(child, 'exit')
    let log = ''
    child.stdout.on('data', data => log += data)
    child.stderr.on('data', data => log += data)
    const timeout = setTimeout(() => child.kill(), 60000)
    try {
        let origin
        while (!(origin = /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1])) {
            assert(child.exitCode === null && !child.signalCode, log)
            await delay(100)
        }
        const page = await fetch(origin)
        assert.equal(page.status, 200)
        assert.match(await page.text(), /<html/i)
        console.log(log.match(/Version [^\r\n]+/)[0], /\bBun \d/.test(log) ? 'Bun' : 'pkg')
        if (!tag) return
        const response = await fetch(origin + '/~/api/update', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hfs-anti-csrf': '1' },
            body: JSON.stringify({ tag }),
        })
        assert(response.ok, await response.text())
        const [code] = await stopped
        assert.equal(code, 100, log)
        assert.equal(await hash(join(cwd, 'old-' + name)), await hash(expected))
    }
    finally {
        clearTimeout(timeout)
        child.kill()
        await stopped
    }
}
