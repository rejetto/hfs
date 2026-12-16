import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const cwd = resolve(process.argv[2])
const exe = resolve(cwd, process.platform === 'win32' ? 'hfs.exe' : 'hfs')
const version = JSON.parse(readFileSync('package.json')).version
if (process.platform === 'win32') {
    const icon = readFileSync('hfs.ico')
    const start = icon.readUInt32LE(18)
    assert(readFileSync(exe).includes(icon.subarray(start, start + icon.readUInt32LE(14))), 'Missing HFS icon')
    console.log('HFS icon found')
}
assert.equal(execFileSync(exe, ['--version'], { cwd, timeout: 15000, encoding: 'utf8' }).trim(), version)
console.log('Verified HFS version', version)

writeFileSync(resolve(cwd, 'config.yaml'), `port: 18192
listen_interface: 127.0.0.1
upnp_enabled: false
open_browser_at_start: false
auto_check_update: false
enable_plugins: [antibrute]
server_code: |
    require('./plugins').waitPluginRunning('antibrute').then(() => require('fs').writeFileSync('plugin-ready', 'ok'))
`)
const server = spawn(exe, ['--cwd', cwd], { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
let passed = false
try {
    for (let i = 0; i < 60; i++) {
        await delay(250)
        assert.equal(server.exitCode, null, 'HFS exited early')
        if (!existsSync(resolve(cwd, 'plugin-ready'))) continue
        const response = await fetch('http://127.0.0.1:18192/', { signal: AbortSignal.timeout(3000) }).catch(() => null)
        if (!response) continue
        assert.equal(response.status, 200)
        assert.match(await response.text(), /<html/i)
        console.log('Verified antibrute and HTTP 200')
        passed = true
        break
    }
    assert(passed, "HFS did not serve its UI with antibrute running")
} finally {
    server.kill()
}
