import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import glob from 'fast-glob'
import WebSocket from 'ws'
import { waitFor } from '../src/cross'

const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'
const target = process.env.HFS_TARGET || platform + '-' + process.arch
const packageDir = process.env.HFS_PACKAGE_DIR || resolve('dist/bun', target)

test('Bun executable serves embedded assets and loads plugins outside the build tree', { timeout: 60000 }, async t => {
    // a missing module or asset must not silently resolve from the build directory
    const cwd = await mkdtemp(join(tmpdir(), 'hfs-package-'))
    let server: ChildProcess | undefined
    t.after(async () => {
        if (server && server.exitCode === null && server.signalCode === null) {
            const stopped = once(server, 'exit')
            server.kill()
            await stopped
        }
        await rm(cwd, { recursive: true, force: true, maxRetries: 5 })
    })
    await cp(packageDir, cwd, { recursive: true })
    const exe = join(cwd, process.platform === 'win32' ? 'hfs.exe' : 'hfs')
    const options = { cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd } }
    if (process.platform === 'win32') {
        const icon = await readFile('hfs.ico')
        const start = icon.readUInt32LE(18)
        assert((await readFile(exe)).includes(icon.subarray(start, start + icon.readUInt32LE(14))), 'Missing HFS icon')
    }
    assert.equal(execFileSync(exe, ['--version'], { ...options, encoding: 'utf8', timeout: 20000 }).trim(),
        require('../package.json').version)
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, listen_interface: '127.0.0.1', open_browser_at_start: false, auto_check_update: false,
        upnp_enabled: false, enable_plugins: ['antibrute'],
        server_code: `
            const { makeQ } = require('./makeQ')
            exports.init = async api => {
                const assert = require('node:assert/strict')
                // copying the executable on the build machine still leaves absolute paths accessible
                const src = api.require('./serverModules').srcDir
                const path = require('node:path')
                assert.equal(path.resolve(src), path.resolve(Bun.main, '..', 'src'))
                assert.equal(typeof makeQ, 'function')
                assert.equal(makeQ, api.require('./makeQ.js').makeQ)
                assert.equal(api.require('lodash'), api._)
                const file = require('node:path').resolve('config.yaml')
                const stats = await api.require('./stat').getStatWorker('test')(file)
                assert(stats.isFile())
                if (process.platform === 'win32') assert(await api.require('fswin').getAttributesAsync(file))
                else assert(api.require('./nativeFileAttr').nativeFileAttr)
                require('./plugins').waitPluginRunning('antibrute').then(() => console.log('Package modules ready'))
                return { async middleware(ctx) {
                    if (ctx.path !== '/~/api/get_file_list') return
                    await new Promise(resolve => setTimeout(resolve, 20))
                    ctx.append('Set-Cookie', 'probe=renewed; HttpOnly')
                } }
            }
        `,
    }))
    const child = spawn(exe, ['--cwd', cwd, '--no-central'], { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    server = child
    let output = ''
    child.stdout.on('data', chunk => output += chunk)
    child.stderr.on('data', chunk => output += chunk)
    const origin = await waitFor(() => {
        assert.equal(child.exitCode, null, output)
        return output.includes('Package modules ready') && /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1]
    }, { timeout: 25000 })
    assert(origin, output)
    // the built-in ws fails delayed upgrades and loses renewal cookies
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/~/api/get_file_list', { origin })
    const [response] = await once(ws, 'upgrade')
    ws.close()
    assert(response.headers['set-cookie']?.includes('probe=renewed; HttpOnly'))
    for (const app of ['frontend', 'admin']) {
        const files = await glob('**/*', { cwd: resolve('dist', app) })
        assert(files.includes('index.html'))
        for (const file of files) {
            const url = origin + '/~/' + app + '/' + file
            const response = await fetch(url)
            assert.equal(response.status, 200, url)
            assert((await response.arrayBuffer()).byteLength, url)
        }
    }
})
