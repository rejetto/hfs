import './id3.test'
import './acme-dns.test'
import './acme-dns-providers.test'
import './certificate-files.test'
import './filename-normalization.test'
import './antibrute-expiry.test'
import './path-root.test'
import './file-attr.test'
import './disk-names.test'
import './update-changelog.test'
import './plugin-catalog.test'
import './plugin-changelog.test'
import './plugin-order.test'
import './quick-zip.test'
import './file-cache.test'
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict'
import { promisify } from 'util'
import { srpClientPart, srpClientSequence } from '../src/srp'
import * as srp from 'tssrp6a'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { exec } from 'child_process'
import _ from 'lodash'
import yaml from 'yaml'
import unzipper from 'unzipper'
import { findDefined, FRONTEND_OPTIONS, isIpLocalHost, pathEncode, randomId, try_, tryJson, UPLOAD_TEMP_HASH, UPLOAD_TEMP_PREFIX, wait, waitFor } from '../src/cross'
import { httpStream, httpString, httpWithBody, stream2string, XRequestOptions } from '../src/util-http'
import { ThrottledStream, ThrottleGroup } from '../src/ThrottledStream'
import { makeQ } from '../src/makeQ'
import { mkdir, readdir, rm, rename, writeFile, access, mkdtemp, symlink } from 'fs/promises'
import { PassThrough, Readable } from 'stream'
import { once } from 'events'
import { QuickZipStream } from '../src/QuickZipStream'
import { XMLValidator } from 'fast-xml-parser'
import { BASIC_AUTHENTICATE_HEADER, DOWNLOAD_ONLY, MB, PLUGIN_MAIN_FILE } from '../src/cross'
import { Agent, ClientRequest, createServer, request as httpRequest } from 'http'
import { connect } from 'node:net'
import fswin from 'fswin'
import { tmpdir } from 'os'
import { i18nFromTranslations } from '../src/i18n'
/*
import { PORT, srv } from '../src'

process.chdir('..')
const appStarted = new Promise(resolve =>
    srv.on( 'app_started', resolve) )
*/

const username = 'rejetto'
const password = 'password'
const auth = `${username}:${password}`
const API = '/~/api/'
const ROOT = 'tests/'
// clean artifacts left by interrupted test runs
rmSync(ROOT + 'big', { force: true })
rmSync(ROOT + 'big-limited', { force: true })
const TEST_PORT = Number(yaml.parse(readFileSync(resolve(__dirname, 'config.yaml'), 'utf8')).port)
const BASE_URL = `http://[::1]:${TEST_PORT}`
const BASE_URL_127 = `http://127.0.0.1:${TEST_PORT}`
const UPLOAD_ROOT = '/for-admins/upload/'
// keep generated uploads under the directory reset by test runners
const UPLOAD_DISK_ROOT = resolve(__dirname, 'tmp')
const VIRTUAL_UPLOAD_ROOT = '/renameChild/'
const FUNNY_NAME = 'x%25#x'
const FUNNY_NAME_ENCODED = '/x%2525%23x'
const UPLOAD_DIR = 'temp'
const CANT_OVERWRITE_NAME = 'cant-overwrite'
const CANT_OVERWRITE_URI = `/for-admins/${CANT_OVERWRITE_NAME}/`
const UPLOAD_RELATIVE = `${UPLOAD_DIR}/gpl.png`
const UPLOAD_DEST = UPLOAD_ROOT + UPLOAD_RELATIVE
const BIG_CONTENT = _.repeat(randomId(10), 300_000)
// a 3 MB response can fit entirely in loopback buffers and release the download slot before the next request
const DOWNLOAD_SIZE = 16 * MB
const SAMPLE_FILE_PATH = resolve(__dirname, 'page/gpl.png')
const WEBDAV_UA = 'Microsoft-WebDAV-MiniRedir/10.0.22000'
const OFFICE_WEBDAV_UA = 'Microsoft Office Existence Discovery'
const TOKEN_HEADER = 'lock-token'
const WEBDAV_LOCK_BODY = `<?xml version="1.0" encoding="utf-8"?>
<lockinfo xmlns="DAV:">
  <lockscope><exclusive/></lockscope>
  <locktype><write/></locktype>
</lockinfo>`
const WEBDAV_SHARED_LOCK_BODY = `<?xml version="1.0" encoding="utf-8"?>
<lockinfo xmlns="DAV:">
  <lockscope><shared/></lockscope>
  <locktype><write/></locktype>
</lockinfo>`
const WEBDAV_PROPPATCH_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:">
  <D:set>
    <D:prop>
      <Z:Win32LastModifiedTime>Mon, 04 May 2026 10:00:00 GMT</Z:Win32LastModifiedTime>
      <Z:Win32FileAttributes>00000020</Z:Win32FileAttributes>
      <D:getlastmodified>Mon, 04 May 2026 10:00:00 GMT</D:getlastmodified>
    </D:prop>
  </D:set>
</D:propertyupdate>`
let defaultBaseUrl = BASE_URL

const execP = (cmd: string) => promisify(exec)(cmd).then(x => x.stdout)
const srp6aNimbusRoutines = new srp.SRPRoutines(new srp.SRPParameters())

// these tests use separate child processes, temporary directories and ports; shared-server tests stay serial
// limit concurrency to two because four parallel servers caused timeouts with x64 Bun on Windows ARM
describe('isolated servers', { concurrency: 2 }, () => {
    // start the longest test first so its reload waits overlap other tests
    require('./plugin-server-cleanup.test')
    require('./vfs-masks.test')
    require('./extract.test')
    require('./plugin-search.test')
    require('./listing-prefetch.test')
    require('./directory-cache-status.test')
    require('./acme-config.test')
    require('./plugin-version-required.test')
    require('./shutdown.test')
    require('./upload-shutdown.test')
    require('./multipart-upload.test')
    require('./unfinished-upload-visibility.test')
    require('./xml-upload-approval.test')
    require('./webdav-streaming.test')
    require('./create-admin.test')
    require('./env-bootstrap.test')
    require('./search-pattern.test')
})

describe('http utilities', () => {
    test('httpStream follows redirects but preserves ACME resource locations', async t => {
        const server = createServer((req, res) => {
            req.resume()
            if (req.url === '/account') {
                res.writeHead(405)
                return res.end("Method not allowed")
            }
            res.writeHead(Number(req.url!.slice(1)), { Location: '/account' })
            res.end('{"status":"valid"}')
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => server.close())
        const address = server.address()
        assert(address && typeof address !== 'string')
        const url = `http://127.0.0.1:${address.port}/`
        const options = { body: { payload: 'test' }, headers: { 'Content-Type': 'application/jose+json' }, httpThrow: false }
        for (const status of [201, 200, 304, 400]) {
            const response = await httpWithBody(url + status, options)
            assert.equal(response.statusCode, status)
            assert.equal(response.headers.location, '/account')
            if (status !== 304)
                assert.equal(response.body?.toString(), '{"status":"valid"}')
        }
        for (const status of [300, 301, 302, 303, 307, 308])
            assert.equal((await httpWithBody(url + status, options)).statusCode, 405)
        assert.equal((await httpWithBody(url + 302, { ...options, noRedirect: true })).statusCode, 302)
    })

    test('httpStream preserves explicit Content-Type for JSON bodies', async t => {
        const server = createServer((req, res) => {
            req.resume()
            res.end(req.headers['content-type'])
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => server.close())
        const address = server.address()
        assert(address && typeof address !== 'string')
        const url = `http://127.0.0.1:${address.port}`
        const body = { payload: 'test' }
        const headers = { 'Content-Type': 'application/jose+json' }
        assert.equal(await httpString(url, { body, headers }), 'application/jose+json')
        assert.equal(await httpString(url, { body }), 'application/json')
    })

    test('httpString limits continuously streaming responses', async () => {
        const server = createServer((_req, res) => {
            let sent = 0
            const timer = setInterval(() => {
                if (++sent < 32)
                    res.write(Buffer.alloc(64 * 1024))
                else
                    res.end()
            }, 10)
            res.on('close', () => clearInterval(timer))
        })
        await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
        const address = server.address()
        try {
            if (!address || typeof address === 'string')
                throw Error('missing test server address')
            await httpString(`http://127.0.0.1:${address.port}`, { timeout: 500, maxBytes: 1024 * 1024 })
                .then(() => { throw Error('oversized response accepted') }, e => {
                    if (e.code !== 'ERR_HTTP_RESPONSE_TOO_LARGE') throw e
                })
        }
        finally {
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })
})

describe('languages', () => {
    test('plural forms preserve commas in move results', () => {
        const { t } = i18nFromTranslations({ en: require('../src/langs/hfs-lang-en.json') })
        assert.equal(t('move_results', { good: 2, bad: 0 }), '2 moved')
        assert.equal(t('move_results', { good: 2, bad: 3 }), '2 moved, 3 failed')
    })

    test('translation state changes apply immediately', () => {
        const i18n = i18nFromTranslations({
            it: { translate: { hello: 'ciao' } },
            en: { translate: { hello: 'hello' } },
        })
        if (i18n.t('hello') !== 'ciao') throw Error('selected language ignored')
        i18n.state.disabled = true
        if (i18n.t('hello') !== 'hello') throw Error('embedded language ignored')
    })

    test('uploaded admin languages support selection, replacement and isolated deletion', async () => {
        const code = `zz-${randomId(6).toLowerCase()}`
        const adminReq = { auth, jar: {} }
        const original = await reqApi('get_config', { only: ['admin_lang'] }, 200, adminReq)()
        const frontFile = `hfs-lang-${code}.json`
        const adminFile = `hfs-admin-lang-${code}.json`
        const frontMarker = `frontend-${randomId(8)}`
        const adminMarker = `admin-${randomId(8)}`
        const updatedMarker = `updated-${randomId(8)}`
        try {
            await reqApi('add_langs', { langs: {
                [frontFile]: JSON.stringify({ translate: { Home: frontMarker } }),
                [adminFile]: JSON.stringify({ translate: { Home: adminMarker } }),
            } }, 200, adminReq)()
            await reqApi('get_langs', {}, res =>
                Boolean(_.find(res.list, { code, admin: true, embedded: false }))
                && Boolean(_.find(res.list, { code, admin: false, embedded: false })), adminReq)()
            await reqApi('set_config', { values: { admin_lang: code } }, 200, adminReq)()
            await reqApi('get_config', { only: ['admin_lang'] }, res => res.admin_lang === code, adminReq)()
            if (JSON.parse(readFileSync(resolve(__dirname, 'work', adminFile), 'utf8')).translate.Home !== adminMarker)
                throw Error('admin catalog was not stored')
            await reqApi('add_langs', { langs: {
                [adminFile]: JSON.stringify({ translate: { Home: updatedMarker } }),
            } }, 200, adminReq)()
            if (JSON.parse(readFileSync(resolve(__dirname, 'work', adminFile), 'utf8')).translate.Home !== updatedMarker)
                throw Error('admin catalog was not replaced')
            await reqApi('del_lang', { code, admin: true }, 200, adminReq)()
            if (existsSync(resolve(__dirname, 'work', adminFile)))
                throw Error('admin catalog was not deleted')
            if (JSON.parse(readFileSync(resolve(__dirname, 'work', frontFile), 'utf8')).translate.Home !== frontMarker)
                throw Error('admin deletion changed the frontend catalog')
            await reqApi('get_langs', {}, res => !_.find(res.list, { code, admin: true })
                && Boolean(_.find(res.list, { code, admin: false })), adminReq)()
            await reqApi('del_lang', { code }, 200, adminReq)()
            await reqApi('add_langs', { langs: { 'hfs-admin-lang-../bad.json': '{"translate":{}}' } }, 400, adminReq)()
            await reqApi('add_langs', { langs: { [adminFile]: '{}' } }, 406, adminReq)()
            await reqApi('del_lang', { code: '../bad', admin: true }, 400, adminReq)()
        }
        finally {
            await reqApi('set_config', { values: original }, 200, adminReq)()
            for (const file of [frontFile, adminFile])
                await rm(resolve(__dirname, 'work', file), { force: true })
        }
    })
    test('unwatch cancels pending language load', async () => {
        const marker = `watch-load-${randomId(6)}`
        const file = resolve(__dirname, 'work/hfs-lang-zz.json')
        const adminReq = { auth, jar: {} }
        await writeFile(file, JSON.stringify({ translate: { marker } }))
        try {
            await reqApi('set_config', { values: { force_lang: 'zz' } }, 200, adminReq)()
            await reqApi('set_config', { values: { force_lang: '' } }, 200, adminReq)()
            await wait(600)
            await req('/', data => !data.includes(marker), { jar: {} })()
        }
        finally {
            await reqApi('set_config', { values: { force_lang: '' } }, 200, adminReq)().catch(() => {})
            await rm(file, { force: true })
        }
    })
})

describe('basics', () => {
    test('IP log snapshots finish their SSE response', async () => {
        for (const skipInitial of [false, true])
            await reqApi('get_log', { file: 'ips', skipInitial }, {
                status: 200, mime: 'text/event-stream', re: /\["ready"\]\]\n\ndata:\n\n$/,
            }, { auth, jar: {}, headers: { accept: 'text/event-stream' }, signal: AbortSignal.timeout(5000) })()
    })

    test('log files can be downloaded through the POST API',
        reqApi('get_log_file', { file: 'log' }, 200, { auth, jar: {} }))

    test('HEAD preserves the method for plugins and serves GET headers without a body', async () => {
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code', 'favicon'] }, 200, adminReq)()
        const script = `exports.middleware = ctx => {
            ctx.set('x-request-method', ctx.method)
            ctx.set('x-get-or-head', String(ctx.state.getOrHead))
            if (ctx.path === '/head-probe') {
                ctx.body = "plugin response"
                ctx.stop()
            }
        }`
        try {
            await reqApi('set_config', { values: { server_code: script, favicon: SAMPLE_FILE_PATH } }, 200, adminReq)()
            // server_code loads asynchronously; wait for its middleware before checking HEAD
            const ready = await waitFor(() => req('/head-probe', /plugin response/, { jar: {} })()
                .then(() => true, () => false), { interval: 50, timeout: 3000 })
            if (!ready) throw Error('HEAD probe plugin did not start')
            for (const uri of ['/head-probe', '/', '/tests/page/gpl.png', '/favicon.ico']) {
                const get = await httpWithBody(BASE_URL + uri, { headers: { 'accept-encoding': 'identity' } })
                await req(uri, (data, res) => {
                    if (res.statusCode !== get.statusCode || data || res.headers['x-request-method'] !== 'HEAD'
                        || res.headers['x-get-or-head'] !== 'true')
                        throw Error(`incorrect HEAD response for ${uri}`)
                    for (const header of ['content-type', 'content-length', 'etag', 'last-modified']) {
                        if (res.headers[header] !== get.headers[header])
                            throw Error(`HEAD ${header} differs from GET for ${uri}`)
                    }
                }, { method: 'HEAD', jar: {} })()
            }
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)()
        }
    })
    //before(async () => appStarted)
    test('frontend', req('/', /<body>/, { headers: { accept: '*/*' } })) // workaround: 'accept' is necessary when running server-for-test-dev, still don't know why
    test('frontend config defaults', reqApi('get_config', { only: Object.keys(FRONTEND_OPTIONS) },
        res => _.isEqual(res, FRONTEND_OPTIONS), { auth, jar: {} }))
    test('status reports HFS connection address', reqApi('get_status', {},
        res => res.connectionAddress === '::1', { auth, jar: {}, headers: {
            'x-hfs-anti-csrf': '1',
            host: 'proxy.example',
        } }))
    test('basic authentication accepts colons and non-ascii in the password', async () => {
        const adminReq = { auth, jar: {} }
        const user = `basic-auth-${randomId(6)}`.toLowerCase()
        const pass = 'pa:ss:è'
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            for (const encoding of ['utf8', 'latin1'] as const)
                await reqApi('refresh_session', {}, res => res?.username === user, { jar: {}, headers: {
                    'x-hfs-anti-csrf': '1',
                    authorization: 'Basic ' + Buffer.from(`${user}:${pass}`, encoding).toString('base64'),
                } })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('proxy detection preserves the original request and raw headers', async () => {
        const started = Date.now()
        // httpStream normalizes header names, but this test needs mixed casing on the wire
        const request = httpRequest(BASE_URL + '/proxy-probe?original=%2F', { headers: {
            'X-Forwarded-For': '203.0.113.10',
            'X-Probe': ['first', 'second'],
        } })
        const [response] = await once(request.end(), 'response')
        response.resume()
        assert.equal(response.statusCode, 404)
        const { proxyDetected: proxy } = await reqApi('get_status', {}, 200, { auth, jar: {} })()
        const detected = Date.parse(proxy.timestamp)
        assert.ok(detected >= started, `Proxy timestamp ${proxy.timestamp} is ${started - detected} ms before the request`)
        const finished = Date.now()
        assert.ok(detected <= finished, `Proxy timestamp ${proxy.timestamp} is ${detected - finished} ms after the response`)
        assert.equal(proxy.from, '::1')
        assert.equal(proxy.for, '203.0.113.10')
        assert.equal(proxy.protocol, 'http')
        assert.match(proxy.request, /^GET \/proxy-probe\?original=%2F HTTP\/1\.1\r\n/)
        assert.ok(proxy.request.includes('X-Forwarded-For: 203.0.113.10\r\n'))
        assert.ok(proxy.request.includes('X-Probe: first\r\nX-Probe: second\r\n'))
        const again = await reqApi('get_status', {}, 200, { auth, jar: {} })()
        assert.deepEqual(again.proxyDetected, proxy)
    })
    test('block closes existing and new connections before HTTP headers', async t => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['block'] }, 200, adminReq)()
        // keep the IPv6 admin connection available to restore the rules
        const ip = '127.0.0.1'
        const idle = connect(TEST_PORT, ip)
        t.after(() => idle.destroy())
        await once(idle, 'connect')
        try {
            await Promise.all([
                once(idle, 'close', { signal: AbortSignal.timeout(3000) }),
                reqApi('set_config', { values: { block: [...old.block, { ip }] } }, 200, adminReq)(),
            ])
            const blocked = connect(TEST_PORT, ip)
            t.after(() => blocked.destroy())
            await once(blocked, 'close', { signal: AbortSignal.timeout(3000) })
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('block rechecks an idle connection when proxy and IP rules change', async t => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['block', 'proxies'] }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { block: [...old.block, { ip: '192.0.2.1' }] } }, 200, adminReq)()
            const pending = httpRequest(BASE_URL_127 + '/f2/alfa.txt', { agent: false })
            t.after(() => pending.destroy())
            const [socket] = await once(pending, 'socket')
            await once(socket, 'connect')
            await reqApi('set_config', { values: { proxies: 1, block: [...old.block, { ip: '127.0.0.1' }] } }, 200, adminReq)()
            // without a forwarded address the client IP is still the socket IP
            await assert.rejects(once(pending.end(), 'response'), { code: 'ECONNRESET' })
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('block checks the forwarded client on a reused proxy connection', async t => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['block', 'proxies'] }, 200, adminReq)()
        const agent = new Agent({ keepAlive: true })
        t.after(() => agent.destroy())
        try {
            await reqApi('set_config', { values: {
                proxies: 1, block: [...old.block, { ip: '127.0.0.1|198.51.100.19' }],
            } }, 200, adminReq)()
            const url = BASE_URL_127 + '/f2/alfa.txt'
            await httpWithBody(url, { agent, headers: { 'x-forwarded-for': '192.0.2.1' } })
            const blocked = httpRequest(url, { agent, headers: { 'x-forwarded-for': '198.51.100.19' } })
            await assert.rejects(once(blocked.end(), 'response'), { code: 'ECONNRESET' })
            assert.ok(blocked.reusedSocket)
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('blocked IP is rejected before credential side effects', async () => {
        const adminReq = { auth, jar: {} }
        const user = `blocked-login-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const blockedIp = '198.51.100.19'
        const old = await reqApi('get_config', { only: ['block', 'proxies'] }, 200, adminReq)()
        const loginReq = {
            auth: `${user}:${pass}`,
            headers: { 'x-forwarded-for': blockedIp, 'x-hfs-anti-csrf': '1' },
            jar: {},
        }
        try {
            await reqApi('add_account', { username: user, password: pass, days_to_live: 1 }, 200, adminReq)()
            await reqApi('set_config', { values: {
                proxies: 1,
                block: [...old.block, { ip: blockedIp }],
            } }, 200, adminReq)()
            await httpWithBody(`${BASE_URL}${API}refresh_session`, loginReq)
                .then(() => { throw Error('blocked login was not disconnected') }, e => {
                    if (e.code !== 'ECONNRESET') throw e
                })
            await reqApi('get_account', { username: user }, res => !res.expire, adminReq)()
            await reqApi('set_config', { values: { block: old.block } }, 200, adminReq)()
            await reqApi('refresh_session', {}, res => res.username === user, loginReq)()
            await reqApi('get_account', { username: user }, res => Boolean(res.expire), adminReq)()
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('loopback address classification rejects IPv6 suffixes', () => {
        if (!isIpLocalHost('127.0.0.1') || !isIpLocalHost('::ffff:127.0.0.1')
        || isIpLocalHost('2001:db8::127.0.0.1'))
            throw Error('loopback address misclassified')
    })
    test('non-loopback IPv6 cannot bypass admin_net', async () => {
        const adminReq = { auth, jar: {} }
        const user = `admin-net-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const oldConfig = await reqApi('get_config', { only: ['proxies', 'admin_net'] }, 200, adminReq)()
        try {
            await reqApi('add_account', { username: user, password: pass, admin: true }, 200, adminReq)()
            await reqApi('set_config', { values: { proxies: 1, admin_net: '192.0.2.1' } }, 200, adminReq)()
            await reqApi('get_status', {}, 200, {
                auth: `${user}:${pass}`,
                jar: {},
                headers: { 'x-forwarded-for': '192.0.2.1' },
            })()
            await reqApi('get_status', {}, 401, {
                auth: `${user}:${pass}`,
                jar: {},
                headers: { 'x-forwarded-for': '127.0.0.1' },
            })()
            await reqApi('get_status', {}, 401, {
                auth: `${user}:${pass}`,
                jar: {},
                headers: { 'x-forwarded-for': '2001:db8::127.0.0.1' },
            })()
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('force slash', req('/f1', 302, { noRedirect: true }))
    test('list', reqList('/f1/', { inList:['f2/', 'page/'] }))
    test('list rejects a non-string file mask', reqList('/f1/', { status: 400, re: /^bad fileMask$/ }, { fileMask: false }))
    test('disconnecting an SSE client closes the API source stream', async () => {
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `let closed = false
            exports.customRest = {
                live_fixture() {
                    const source = new (require('node:stream').Readable)({ objectMode: true, read() {} })
                    source.once('close', () => { closed = true })
                    source.push('ready')
                    return source
                },
                live_fixture_state: () => ({ closed }),
            }`
        const state = reqApi('_live_fixture_state', {}, 200, adminReq)
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            assert.ok(await waitFor(() => state().then(s => s.closed === false, () => false), { timeout: 3000 }))
            const event = await readEventStreamOnce(API + '_live_fixture', { headers: { 'x-hfs-anti-csrf': '1' } })
            assert.equal(event.status, 200)
            assert.match(event.data, /data: "ready"/)
            assert.ok(await waitFor(async () => (await state()).closed, { timeout: 3000 }), 'source did not close')
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)()
        }
    })
    test('unexpected API errors stay private in JSON and streamed listings', async () => {
        const adminReq = { auth, jar: {} }
        const anonymous = { jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `const failure = () => Error('fixture diagnostic')
            exports.customRest = {
                returned_error_fixture: failure,
                async *stream_end_fixture() {
                    yield 'first'
                },
                async *stream_error_fixture() {
                    yield { started: true }
                    await new Promise(resolve => setTimeout(resolve, 100))
                    throw failure()
                },
            }
            exports.unload = require('./events').default.on('dirEntry', ({ listUri }) => {
                if (listUri === '/f1/') throw failure()
            })`
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            const genericError = { status: 500, re: /^Server error$/ }
            // server_code becomes available asynchronously
            assert.ok(await waitFor(() => reqApi('_returned_error_fixture', {}, genericError, anonymous)()
                .then(() => true, () => false), { interval: 50, timeout: 3000 }))
            await reqList('/f1/', genericError, {}, anonymous)()
            const stream = await reqList('/f1/', 200, {}, { ...anonymous, headers: { accept: 'text/event-stream' } })()
            assert.match(stream, /\["e","Server error"/)
            assert.doesNotMatch(stream, /fixture diagnostic/)
            await req('/~/api/_stream_end_fixture', { status: 200, re: /^data: "first"\n\ndata:\n\n$/ },
                { headers: { 'x-hfs-anti-csrf': '1' } })()
            const response = await fetch(BASE_URL + '/~/api/_stream_error_fixture', {
                headers: { 'x-hfs-anti-csrf': '1' }, signal: AbortSignal.timeout(3000),
            })
            assert.equal(response.status, 200)
            const reader = response.body!.getReader()
            const first = await reader.read()
            assert.match(Buffer.from(first.value!).toString(), /"started":true/)
            await assert.rejects(reader.read(), TypeError)
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)()
        }
    })
    test('search', reqList('f1', { inList:['f2/'], outList:['page'] }, { search:'2' }))
    test('search.no wildcards ignores case', reqList('/', { inList:['cantListPage/'] }, { search:'LISTpage', wild:'no' }))
    test('search.no wildcards finds letters with multiple forms', async () => {
        // Greek sigma has 2 lowercase forms (final and not), and German sharp s has a capital form that is not its uppercase
        const name = 'ΟΣΑ STRAẞE.txt'
        const path = resolve(__dirname, name)
        await writeFile(path, '')
        try {
            for (const search of ['ΟΣ', 'STRAẞE', 'straße', 'strasse'])
                await reqList('/cantSearchForMasks/', { inList: [name] }, { search, wild: 'no' })()
            await reqList('/cantSearchForMasks/', { outList: [name] }, { search: 'ΟΣΣ', wild: 'no' })()
        }
        finally {
            await rm(path, { force: true })
        }
    })
    test('search root', reqList('/', { inList:['cantListPage/'], outList:['cantListPage/page/'] }, { search:'page' }))
    test('search metadata ranges and zip', async () => {
        const st = statSync('tests/alfa.txt')
        // Node rounds fractional milliseconds and Bun truncates them, so exclude beyond both possible dates
        const creation = Math.ceil(st.birthtimeMs)
        const mtime = Math.floor(st.mtimeMs)
        const params = { sizeMin: String(st.size), sizeMax: String(st.size),
            creationMin: new Date(creation - 1).toISOString(), creationMax: new Date(creation + 1).toISOString(),
            mtimeMin: new Date(mtime - 1).toISOString(), mtimeMax: new Date(mtime + 1).toISOString() }
        await reqList('/f1/', { inList: ['f2/alfa.txt'], outList: ['f2/', 'page/', 'page/gpl.png'] }, params)()
        const prefixed = Object.fromEntries(Object.entries(params).map(([key, value]) =>
            ['search' + key[0].toUpperCase() + key.slice(1), value]))
        await reqList('/f1/', { inList: ['f2/alfa.txt'], outList: ['f2/', 'page/', 'page/gpl.png'] }, prefixed)()
        await reqList('/f1/', { outList: ['f2/alfa.txt'] }, { mtimeMax: new Date(mtime - 1).toISOString() })()
        await reqList('/f1/', { outList: ['f2/alfa.txt'] }, { creationMin: new Date(creation + 1).toISOString() })()
        await reqList('/f1/', { outList: ['f2/alfa.txt'] }, { sizeMax: '0' })()
        for (const invalid of [{ sizeMin: '-1' }, { sizeMax: 'abc' }, { mtimeMin: 'invalid' }, { sizeMin: '2', sizeMax: '1' }]) {
            await reqList('/f1/', 400, invalid)()
            await reqList('/f1/', 400, Object.fromEntries(Object.entries(invalid).map(([key, value]) =>
                ['search' + key[0].toUpperCase() + key.slice(1), value])))()
        }
        const url = '/f1/?' + new URLSearchParams({ get: 'zip', ...prefixed })
        const { body } = await httpWithBody(BASE_URL + url, { path: url })
        const paths = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
        throwIf(!paths.includes('f2/alfa.txt') || paths.some(x => x !== 'f2/alfa.txt'))
    })
    test('search.fifo order', async () => {
        // deep search queues subdirectory jobs via makeQ; verify results come in FIFO order.
        // tree: root/{d01..d10}/sub/ — with LIFO the sub/ entries reverse relative to parent order (tau≈-1).
        const dir = resolve(__dirname, '_fifo_test')
        const dirCount = 10 // well above dirQ parallelization (3)
        for (let i = 1; i <= dirCount; i++) {
            const name = `d${String(i).padStart(2, '0')}`
            mkdirSync(join(dir, name, 'sub'), { recursive: true })
        }
        try {
            await reqList('/tests/_fifo_test', {
                cb(data: any) {
                    const names: string[] = data.list.map((x: any) => x.n)
                    const parents = names.filter((n: string) => !n.includes('/'))
                    const subs = names.filter((n: string) => n.endsWith('sub/')).map((n: string) => n.split('/')[0])
                    // Kendall's tau: +1 = same order (FIFO), -1 = reversed (LIFO)
                    let concordant = 0, discordant = 0
                    for (let i = 0; i < parents.length; i++)
                        for (let j = i + 1; j < parents.length; j++) {
                            const d = subs.indexOf(parents[i]) - subs.indexOf(parents[j])
                            if (d > 0) discordant++
                            else if (d < 0) concordant++
                        }
                    const tau = (concordant - discordant) / (concordant + discordant)
                    if (tau <= 0)
                        throw `search results not FIFO; tau=${tau.toFixed(2)}, parents: ${parents}, subs: ${subs}`
                }
            }, { search: '*' })()
        }
        finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
    test('download.mime', req('/f1/f2/alfa.txt', { re:/abcd/, mime:'text/plain' }))
    test('download.disposition', req('/f1/f2/alfa.txt', (_data, res) => res.headers['content-disposition'].startsWith('inline; filename=')))
    test('download.disposition quotes', { skip: process.platform === 'win32' }, async () => {
        const name = '"quoted".txt'
        const file = resolve(__dirname, name)
        await writeFile(file, '')
        await req('/tests/' + pathEncode(name), (_data, res) => res.headers['content-disposition'].includes('filename="\\"quoted\\".txt"'))()
            .finally(() => rm(file))
    })
    test('download.not modified', async () => {
        let lm = ''
        await req('/f1/f2/alfa.txt', (_data, res) => lm = res.headers?.['last-modified'])()
        if (!lm)
            throw "last-modified"
        await req('/f1/f2/alfa.txt', { status: 304, empty: true }, { headers: { 'If-Modified-Since': lm } })()
    })
    test('download.if-range', async () => {
        let etag = ''
        await req('/f1/f2/alfa.txt', (_data, res) => etag = res.headers?.etag)()
        if (!etag)
            throw "missing etag"
        await req('/f1/f2/alfa.txt', /a[^d]+$/, { headers: { Range: 'bytes=0-2', 'If-Range': etag } })() // only "abc" is expected
    })
    test('download.partial', req('/f1/f2/alfa.txt', /a[^d]+$/, { headers: { Range: 'bytes=0-2' } })) // only "abc" is expected
    test('bad range', req('/f1/f2/alfa.txt', 416, { headers: { Range: 'bytes=7-' } }))
    test('bad range.inverted', req('/f1/f2/alfa.txt', 416, { headers: { Range: 'bytes=3-2' } }))
    test('bad range.malformed', req('/f1/f2/alfa.txt', 400, { headers: { Range: 'bytes=abc-def' } }))
    test('roots', req('/f2/alfa.txt', 200, { baseUrl: BASE_URL_127 })) // host 127.0.0.1 is rooted in /f1
    test('roots API ignores forged admin referer', async () => {
        const options = {
            baseUrl: BASE_URL_127,
            jar: {},
            headers: { referer: BASE_URL_127 + '/~/admin/' },
        }
        await reqList('/', data => {
            if (isInList(data, 'tests/'))
                throw Error('forged admin referer exposed an outside-root listing')
            if (!isInList(data, 'f2/'))
                throw Error('host root was not applied')
        }, undefined, options)()
        await reqList('/', { inList: ['tests/'], outList: ['f2/'] }, undefined,
            { baseUrl: BASE_URL, auth, jar: {}, headers: {
                ...options.headers,
                host: '127.0.0.1:8081',
            } })() // an authenticated admin still manages the complete VFS

        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['localhost_admin', 'proxies'] }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { localhost_admin: true, proxies: 1 } }, 200, adminReq)()
            await reqList('/', data => {
                if (isInList(data, 'tests/'))
                    throw Error('proxied localhost escaped the host root')
            }, undefined, { ...options, headers: {
                ...options.headers,
                'x-forwarded-for': '127.0.0.1',
            } })()
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
        }
    })
    test('force_address still permits login from the admin page', async () => {
        const adminReq = { auth, jar: {} }
        const loginUser = `force-login-${randomId(6)}`
        const loginPass = randomId(12)
        const oldConfig = await reqApi('get_config', { only: ['force_address', 'proxies', 'admin_net'] }, 200, adminReq)()
        const options = {
            baseUrl: BASE_URL_127,
            jar: {},
            headers: {
                host: 'unmatched.example',
                referer: 'http://unmatched.example/~/admin/',
                'x-forwarded-for': '203.0.113.10',
                'x-hfs-anti-csrf': '1',
            },
        }
        try {
            await reqApi('add_account', {
                username: loginUser, password: loginPass, admin: true, allow_net: '203.0.113.10',
            }, 200, adminReq)()
            await reqApi('set_config', {
                values: { force_address: true, proxies: 1, admin_net: '203.0.113.10' },
            }, 200, adminReq)()
            await reqApi('login', { username: loginUser, password: loginPass }, 200, options)()
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)()
            await reqApi('del_account', { username: loginUser }, 200, adminReq)().catch(() => {})
        }
    })
    test('session IP change invalidates the current request', async () => {
        const adminReq = { auth, jar: {} }
        const user = `session-ip-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const userAuth = `${user}:${pass}`
        const old = await reqApi('get_config', { only: ['proxies'] }, 200, adminReq)()
        const changedIpHeaders = { 'x-forwarded-for': '192.0.2.1', 'x-hfs-anti-csrf': '1' }
        const sessionJar = {}
        const apiJar = {}
        const allowedJar = {}
        await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
        await reqApi('set_config', { values: { proxies: 1 } }, 200, adminReq)()
        try {
            await reqApi('refresh_session', {}, res => res?.username === user, { auth: userAuth, jar: sessionJar })()
            await reqApi('refresh_session', {}, res => !res?.username, {
                headers: changedIpHeaders, jar: sessionJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                auth: userAuth, headers: changedIpHeaders, jar: sessionJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                headers: changedIpHeaders, jar: sessionJar,
            })()

            await reqApi('login', { username: user, password: pass }, 200, { jar: apiJar })()
            await reqApi('refresh_session', {}, res => !res?.username, {
                headers: changedIpHeaders, jar: apiJar,
            })()

            await reqApi('refresh_session?allow_session_ip_change', {}, res => res?.username === user, {
                auth: userAuth, jar: allowedJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                headers: changedIpHeaders, jar: allowedJar,
            })()
        }
        finally {
            await reqApi('set_config', { values: { proxies: old.proxies } }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('website', req('/f1/page/', { re:/This is a test/, mime:'text/html' }))
    test('traversal', req('/f1/page/.%2e/.%2e/README.md', 404))
    test('traversal.double-encoded', req('/f1/page/%252e%252e/%252e%252e/README.md', 404))
    test('traversal.encoded-slash', req('/f1/page/%2e%2e%2f%2e%2e%2fREADME.md', 404))
    test('traversal.backslash', req('/f1/page/..%5c..%5cREADME.md', 404))
    test('traversal.to-admin', req('/f1/page/%2e%2e/%2e%2e/for-admins/alfa.txt', 404))
    test('traversal.mixed-dots', req('/f1/page/.%2e/%2e./README.md', 404))
    test('traversal.lang', async () => {
        const pathNoExt = 'tmp-secret'
        const fullPath = resolve(__dirname, pathNoExt + '.json')
        await mkdir(dirname(fullPath), { recursive: true })
        try {
            const marker = 'TRAVERSAL_READ'
            await writeFile(fullPath, JSON.stringify({ translate: { 'Not found': marker } })) // translating Not found exposes the read through the fallback 404 page when GUI assets are absent
            await req('/?lang=x/../../' + pathNoExt, data => !String(data).includes(marker), {
                headers: { 'user-agent': 'Mozilla/5.0' },
            })()
        }
        finally { await rmAny(fullPath) }
    })
    test('traversal.overlong-utf8', req('/f1/page/%c0%ae%c0%ae/%c0%ae%c0%ae/README.md', 404))
    test('bad url encoding', req('/f1/%E0%A4%A', 404))
    test('hidden folder descendants stay hidden', { skip: process.platform === 'win32' }, async () => {
        const name = `.hidden-${randomId(6)}`
        const dir = resolve(__dirname, name)
        await mkdir(dir)
        await writeFile(join(dir, 'proof.txt'), 'hidden-child-proof')
        try {
            await req(`/tests/${name}/`, 404)()
            await req(`/tests/${name}/proof.txt`, 404)()
        }
        finally {
            await rm(dir, { recursive: true, force: true })
        }
    })
    test('hidden files modes preserve download permissions and explicit shares', { skip: process.platform === 'win32' }, async () => {
        const name = `hidden-modes-${randomId(6)}`
        const source = resolve(__dirname, 'tmp', name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['show_hidden_files', 'server_code'] }, 200, adminReq)()
        await mkdir(join(source, '.folder'), { recursive: true })
        for (const file of ['visible.txt', '.explicit.txt', '.hidden.txt', '.denied.txt', '.folder/child.txt'])
            await writeFile(join(source, file), 'hidden-mode-proof')
        try {
            await reqApi('add_vfs', {
                name, source,
                masks: { '.denied.txt': { can_read: false, can_see: true }, '.hidden.txt': { can_see: true } },
                children: [{ name: 'explicit.txt', source: join(source, '.explicit.txt') }],
            }, 200, adminReq)()
            for (const cache of [false, 'watch']) {
                for (const mode of [false, true, DOWNLOAD_ONLY]) {
                    await reqApi('set_vfs', { uri, props: { directory_cache: cache } }, 200, adminReq)()
                    await reqApi('set_config', { values: { show_hidden_files: mode } }, 200, adminReq)()
                    if (cache && mode === false)
                        throwIf(!await waitFor(() => reqApi('get_directory_cache_status', {}, 200, adminReq)()
                            .then(status => status.enabled && status.directories > 0 && !status.updating.length), { timeout: 5000 }))
                    await reqList(uri, { inList: ['visible.txt', 'explicit.txt', ...(mode === true ? ['.hidden.txt', '.denied.txt', '.folder/'] : [])],
                        outList: mode === true ? [] : ['.hidden.txt', '.denied.txt', '.folder/'] })()
                    await reqList(uri, mode === true ? { inList: ['.folder/child.txt'] } : { outList: ['.folder/child.txt'] }, { search: 'child' })()
                    await req(uri + '.hidden.txt', mode === false ? 404 : /hidden-mode-proof/, { jar: {} })()
                    await req(uri + '.folder/child.txt', mode === false ? 404 : /hidden-mode-proof/, { jar: {} })()
                    await req(uri + '.denied.txt', mode === false ? 404 : 403, { jar: {} })()
                    await req(uri + 'explicit.txt', /hidden-mode-proof/, { jar: {} })()
                }
            }
            await reqApi('set_config', { values: { show_hidden_files: DOWNLOAD_ONLY } }, 200, adminReq)()
            await req(uri + '%2Ehidden.txt', /hidden-mode-proof/, { jar: {} })()
            await reqApi('get_file_details', { uris: [uri + '.hidden.txt'] }, noVisibleDetails, { jar: {} })()
            await req(uri + '.hidden.txt', 403, { ...adminReq, method: 'PROPFIND', headers: { depth: '0' } })()
            await req(uri, data => !String(data).includes('.hidden.txt') && !String(data).includes('.folder/'), {
                ...adminReq, method: 'PROPFIND', headers: { depth: 'infinity' },
            })()
            for (const selected of [undefined, '.hidden.txt', '.denied.txt']) {
                const path = uri + '?get=zip' + (selected ? '&list=' + encodeURIComponent(selected) : '')
                const { body } = await httpWithBody(BASE_URL + path, { path, jar: {} })
                const files = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
                if (selected === '.hidden.txt')
                    throwIf(files.length !== 1 || files[0] !== selected)
                else
                    throwIf(files.some(file => file.startsWith('.')))
            }
            await reqApi('set_vfs', { uri, props: { rename: { '.hidden.txt': 'published.txt' } } }, 200, adminReq)()
            await req(uri + 'published.txt', /hidden-mode-proof/, { jar: {} })()
            await req(uri + '.hidden.txt', 404, { jar: {} })()
            await reqList(uri, { outList: ['published.txt', '.hidden.txt'] })()
            await reqApi('set_vfs', { uri, props: { rename: {} } }, 200, adminReq)()
            await reqApi('set_vfs', { uri, props: { can_read: false } }, 200, adminReq)()
            await req(uri + '.hidden.txt', 403, { jar: {} })()
            await reqApi('set_vfs', { uri, props: { can_read: true } }, 200, adminReq)()
            await req(uri + '.hidden.txt', /hidden-mode-proof/, { jar: {} })()
            await reqList(uri, { outList: ['.hidden.txt'] })()
            // switching between two non-listing modes must not expose entries already being scanned
            const script = `exports.init = api => {
                api.events.on('listDiskFolder', async ({ path }) => {
                    if (require('path').resolve(path) === ${JSON.stringify(source)})
                        await api.require('./config').setConfig({ show_hidden_files: false })
                })
            }`
            for (const cache of [false, 'watch']) {
                await reqApi('set_vfs', { uri, props: { directory_cache: cache } }, 200, adminReq)()
                await reqApi('set_config', { values: { server_code: script, show_hidden_files: DOWNLOAD_ONLY } }, 200, adminReq)()
                throwIf(!await waitFor(() => reqApi('get_directory_cache_status', {}, 200, adminReq)()
                    .then(status => status.enabled === Boolean(cache) && !status.updating.length && (!cache || status.directories > 0)), { timeout: 5000 }))
                await reqList(uri, { inList: ['visible.txt', 'explicit.txt'], outList: ['.hidden.txt', '.denied.txt', '.folder/'] })()
                await reqApi('get_config', { only: ['show_hidden_files'] }, res => res.show_hidden_files === false, adminReq)()
            }
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)()
            await rmAny(source)
        }
    })
    test('descript.ion is private unless explicitly shared', async () => {
        const name = `comments-${randomId(6)}`
        const source = resolve(__dirname, 'tmp', name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['comments_storage'] }, 200, adminReq)()
        await mkdir(source, { recursive: true })
        await writeFile(join(source, 'visible.txt'), 'public')
        await writeFile(join(source, 'secret.txt'), 'private')
        await writeFile(join(source, 'descript.ion'), 'visible.txt public note\nsecret.txt confidential note\n')
        try {
            await reqApi('set_config', { values: { comments_storage: '' } }, 200, adminReq)()
            await reqApi('add_vfs', { name, source, masks: { 'secret.txt': { can_see: false, can_read: false } } }, 200, adminReq)()
            await reqList(uri, res => res?.list?.length === 1 && res.list[0].comment === 'public note')()
            for (const file of ['descript.ion', 'DESCRIPT.ION', 'DeScRiPt.IoN', '%64escript.ion'])
                await req(uri + file, 404, { jar: {} })()
            await req(uri + 'descript.ion', 404, { jar: {}, method: 'HEAD' })()
            await req(uri + 'descript.ion', 404, { ...adminReq, method: 'PROPFIND', headers: { depth: '0' } })()
            for (const query of ['?get=zip', '?get=zip&list=descript.ion']) {
                const path = uri + query
                const { body } = await httpWithBody(BASE_URL + path, { path, jar: {} })
                const files = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
                if (files.includes('descript.ion')) throw Error('comment storage included in ZIP')
            }
            await reqApi('set_vfs', { uri, props: { rename: { 'descript.ion': 'notes.txt' } } }, 200, adminReq)()
            await req(uri + 'notes.txt', 404, { jar: {} })()
            await reqApi('add_vfs', { parent: uri, name: 'published.txt', source: join(source, 'descript.ion') }, 200, adminReq)()
            await req(uri + 'published.txt', /confidential note/, { jar: {} })()
            await reqApi('set_config', { values: { comments_storage: 'attr+ion' } }, 200, adminReq)()
            await req(uri + 'notes.txt', 404, { jar: {} })()
            await reqApi('set_config', { values: { comments_storage: 'attr' } }, 200, adminReq)()
            await req(uri + 'notes.txt', /confidential note/, { jar: {} })()
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)()
            await rmAny(source)
        }
    })
    test('a folder named descript.ion remains browsable and archivable', async () => {
        const name = `comments-folder-${randomId(6)}`
        const source = resolve(__dirname, 'tmp', name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        await mkdir(join(source, 'descript.ion'), { recursive: true })
        await writeFile(join(source, 'descript.ion', 'visible.txt'), 'public content')
        try {
            await reqApi('add_vfs', { name, source }, 200, adminReq)()
            await req(uri + 'descript.ion/visible.txt', /public content/, { jar: {} })()
            await reqList(uri, { inList: ['descript.ion/'] })()
            await reqList(uri + 'descript.ion/', { inList: ['visible.txt'] })()
            const path = uri + '?get=zip'
            const { body } = await httpWithBody(BASE_URL + path, { path, jar: {} })
            const files = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
            if (!files.includes('descript.ion/visible.txt')) throw Error('folder contents missing from ZIP')
        }
        finally {
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)()
            await rmAny(source)
        }
    })
    test('not-found.default page', req('/missing-default-404', /found<\/h1>/))
    test('not-found.custom page overrides default', () =>
        withCustomHtml({ 404: '<strong>custom 404 $MESSAGE</strong>' }, () =>
            req('/missing-custom-404', /^<strong>custom 404 Not found<\/strong>$/)()) )
    test('Host rejects URL delimiters', async () => {
        for (const delimiter of ['/', '\\', '?', '#'])
            await req('/~/admin', 400, { headers: { host: 'files.example' + delimiter + 'path' }, noRedirect: true })()
    })
    test('Host accepts IPv6 and ignores forwarded host without a proxy', req('/~/admin', 302, {
        headers: { host: '[::1]:8081', 'x-forwarded-host': 'files.example/path' }, noRedirect: true,
    }))
    test('reverse proxy prefix is ignored with proxies disabled', req('/missing-proxy-404',
        { status: 404, re: /href="\/">/ }, { headers: { 'x-forwarded-prefix': '/prefix' } }))
    describe('configured reverse proxy', () => {
        const adminReq = { auth, jar: {} }
        let previous: number
        before(async () => {
            previous = (await reqApi('get_config', { only: ['proxies'] }, 200, adminReq)()).proxies
            await reqApi('set_config', { values: { proxies: 1 } }, 200, adminReq)()
        })
        after(() => reqApi('set_config', { values: { proxies: previous } }, 200, adminReq)())
        test('forwarded host rejects URL delimiters', req('/~/admin', 400, {
            headers: { 'x-forwarded-host': 'files.example/path' }, noRedirect: true,
        }))
        test('forwarded host accepts a list of hosts with ports', req('/~/admin', 302, {
            headers: { 'x-forwarded-host': 'files.example:443, proxy.example:8080' }, noRedirect: true,
        }))
        test('reverse proxy prefix is inserted literally in HTML and redirects', async () => {
            const prefix = '/prefix/team%20files$$1/R&D'
            const htmlPrefix = '/prefix/team%20files$$1/R&amp;D'
            const options = { headers: { 'x-forwarded-prefix': prefix }, noRedirect: true }
            await req('/missing-proxy-404', { status: 404, cb: body => assert.ok(body.includes('href="' + htmlPrefix + '"')) }, options)()
            await req('/?get=nobasic', { status: 200, cb: body => assert.ok(body.includes('src="' + htmlPrefix + '/~/frontend/')) }, options)()
            await req('/~/admin', { status: 302, cb: (_, res) => assert.equal(res.headers.location, prefix + '/~/admin/') }, options)()
        })
        test('invalid reverse proxy prefixes are ignored', async () => {
            for (const prefix of ['//example.invalid', '/prefix"suffix', '/prefix\\suffix', '/prefix/%2e%2e']) {
                const options = { headers: { 'x-forwarded-prefix': prefix }, noRedirect: true }
                await req('/missing-proxy-404', { status: 404, re: /href="\/">/ }, options)()
                await req('/~/admin', { status: 302, cb: (_, res) => assert.equal(res.headers.location, '/~/admin/') }, options)()
            }
        })
        test('reverse proxy VFS paths stay quoted in plugin CSS', async () => {
            const server_code = "exports.config = { folder: { type: 'vfs_path', frontend: true, defaultValue: '/rgb(1,2,3)' } }"
            await reqApi('set_config', { values: { server_code } }, 200, adminReq)()
            try {
                await req('/?get=nobasic', { status: 200, re: /-folder: "\/prefix\/rgb\(1,2,3\)";/ },
                    { headers: { 'x-forwarded-prefix': '/prefix' } })()
            }
            finally {
                await reqApi('set_config', { values: { server_code: '' } }, 200, adminReq)()
            }
        })
    })
    test('plugin config of a list with fields given as a function reaches the frontend', async () => {
        const adminReq = { auth, jar: {} }
        // the function is written for the browser, so one row makes it fail here
        const server_code = "exports.config = { list: { type: 'array', frontend: true, fields: { a: {} } },"
            + " byRow: { type: 'array', frontend: true, fields: row => row.b ? { b: {} } : row.c ? { c: {} } : window.missing } }"
        const old = await reqApi('get_config', { only: ['plugins_config', 'server_code'] }, 200, adminReq)()
        await reqApi('set_config', { values: { server_code, plugins_config: { ...old.plugins_config, '/0:': { list: [{ a: 'kept' }], byRow: [{ b: 'kept too' }, { c: 'kept three' }, { failing: 'stale' }] } } } }, 200, adminReq)()
        try {
            await req('/?get=nobasic', { status: 200, cb: data => /"a": "kept"/.test(String(data)) && /"b": "kept too"/.test(String(data)) && /"c": "kept three"/.test(String(data)) && !String(data).includes('stale') })()
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('plugin config with a key that is not declared anymore still reaches the frontend', async () => {
        const adminReq = { auth, jar: {} }
        const server_code = "exports.config = { list: { type: 'array', frontend: true, fields: { a: {} } } }"
        const old = await reqApi('get_config', { only: ['plugins_config', 'server_code'] }, 200, adminReq)()
        await reqApi('set_config', { values: { server_code, plugins_config: { ...old.plugins_config, '/0:': { list: [{ a: 'kept', removed: 'stale', constructor: 'stale too' }] } } } }, 200, adminReq)()
        try {
            await req('/?get=nobasic', { status: 200, cb: data => /"a": "kept"/.test(String(data)) && !String(data).includes('stale') })()
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('custom mime from above', req('/tests/page/index.html', { status: 200, mime:'text/plain' }))
    test('name encoding', req(FUNNY_NAME_ENCODED, 200))
    test('name encoding list', reqList('/', { inList: [FUNNY_NAME] }))
    test('name encoding search', reqList('/', { inList: [FUNNY_NAME] }, { search: FUNNY_NAME }))
    test('basic header and footer are available in the custom HTML editor', reqApi('get_custom_html', {},
        ({ sections }) => 'basicHeader' in sections && 'basicFooter' in sections, { auth, jar: {} }))
    test('basic listing streams custom HTML around the folder entries', () =>
        withCustomHtml({ basicHeader: '<header>Start</header>', basicFooter: '<footer>End</footer>' }, () =>
            req('/tests/page/?get=basic', { status: 200, re: /<header>Start<\/header>.*<ul>.*gpl\.png.*<\/ul>\s*<footer>End<\/footer>$/s })()))
    test('basic listing escapes', { skip: process.platform === 'win32' && 'Windows forbids < and > in filenames' }, async () => {
        const name = '<img src=x onerror=alert(1)>.png'
        const path = resolve(__dirname, name)
        await writeFile(path, '')
        try {
            await req('/tests/?get=basic', { status: 200, cb: data => !String(data).includes(name) }, {
                headers: { 'user-agent': 'Mozilla/5.0' },
            })()
        }
        finally {
            await rm(path, { force: true })
        }
    })
    test('basic protected folder offers a login form before listing', async () => {
        const options = { headers: { 'user-agent': 'Mozilla/5.0', accept: '*/*' }, jar: {} }
        await req('/for-admins/', { mime: 'text/html', re: /HFS =/, cb(_body, res) {
            assert.equal(res.headers['www-authenticate'], undefined)
        } }, options)()
        await req('/for-admins/?get=basic', { status: 401, mime: 'text/html', re: /name="password"/, cb(_body, res) {
            assert.equal(res.headers['www-authenticate'], undefined)
        } }, options)()
        await req('/for-admins/?get=basic', { status: 200, mime: 'text/html', re: /Logout.*rejetto/ }, {
            ...options, auth,
        })()
    })
    test('basic mode overrides apply to folder and file login', async () => {
        for (const uri of ['/for-admins/', '/for-admins/alfa.txt']) {
            for (const userAgent of ['Mozilla/5.0', 'curl/8.0']) {
                for (const get of ['basic', 'nobasic']) {
                    const basic = get === 'basic'
                    await req(uri + '?get=' + get, { status: basic ? 401 : undefined, re: basic ? undefined : /HFS =/, cb(_body, res) {
                        assert.equal(res.headers['www-authenticate'], basic && userAgent.startsWith('curl') ? BASIC_AUTHENTICATE_HEADER : undefined)
                        if (basic && userAgent.startsWith('Mozilla'))
                            assert.match(String(_body), /name="password"/)
                    } }, { headers: { 'user-agent': userAgent, accept: '*/*' }, jar: {} })()
                }
            }
        }
    })
    test('folder list preserves encoded colon in prepend', req('/tests/C%3A/?get=list&folders=*', data => {
        if (!String(data).includes('/tests/C%3A/gpl.png'))
            throw Error('missing correctly encoded path in list: ' + data)
        if (String(data).includes('/tests/C%253A/'))
            throw Error('double encoded path in list: ' + data)
    }))
    test('folder list strips base_url root', req('/f1/f2/?get=list&folders=*', data => {
        data = String(data)
        if (!data.includes(`${BASE_URL_127}/f2/alfa.txt`))
            throw Error('missing base_url-rooted path in list: ' + data)
        if (data.includes(`${BASE_URL_127}/f1/f2/alfa.txt`))
            throw Error('base_url root still present in list: ' + data)
    }))
    test('folder list ignores base_url outside its root', req('/tests/?get=list&folders=*', data => {
        data = String(data)
        if (!data.includes(`${BASE_URL}/tests/page/`))
            throw Error('missing request-host path in list: ' + data)
        if (data.includes(BASE_URL_127))
            throw Error('base_url used outside its root: ' + data)
    }))

    test('missing perm', reqList('/for-admins/', 401))
    test('missing perm.file', req('/for-admins/alfa.txt', 401))
    test('missing anti-csrf', reqApi('rename', { uri: '/f1', dest: 'x' }, 418, { headers: {} })) // overriding anti-csrf
    test('missing anti-csrf.get mutation', req(API + 'add_account?username=csrf&password=x&admin=true', 418, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        jar: {},
    }))
    test('malformed body', reqApi('rename', { uri: '/f1', dest: 'x' }, { status: 400 }, {
        headers: { 'x-hfs-anti-csrf': '1', 'content-type': 'application/json' },
        body: '{'
    }))
    test('api rejects oversized declared body', req(`${API}refresh_session`, (_data, res) => {
        if (res.statusCode !== 413 || res.headers.connection !== 'close')
            throw Error(`expected 413 with Connection: close, got ${res.statusCode} with ${res.headers.connection}`)
    }, {
        method: 'POST',
        headers: { 'content-length': String(10 * 1024 * 1024 + 1) },
    }))
    test('api rejects oversized chunked body', req(`${API}refresh_session`, 413, {
        method: 'POST',
        body: sizedStream(10 * 1024 * 1024 + 1),
    }))
    test('api accepts body at limit', req(`${API}refresh_session`, 200, {
        method: 'POST',
        headers: { 'x-hfs-anti-csrf': '1' },
        body: '{"padding":"' + 'x'.repeat(10 * 1024 * 1024 - 14) + '"}',
    }))
    test('api accepts utf-8 bom', req(`${API}get_file_details`, data => Array.isArray(data?.details), {
        method: 'POST',
        body: Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"uris":["/missing"]}')]),
    }))
    test('force_address rejects invalid host before reading body', async () => {
        const old = await reqApi('get_config', { only: ['force_address', 'proxies', 'roots'] }, 200, { auth, jar: {} })()
        const allowedHost = `roots-guard-${randomId(6)}.example.com`
        const forwardedFor = '198.51.100.1'
        try {
            await reqApi('set_config', { values: {
                force_address: true,
                proxies: 1,
                roots: { ...old.roots, [allowedHost]: '/' },
            } }, 200, { auth, jar: {} })()
            await new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(() => reject(Error('invalid host was not rejected before its body')), 1000)
                const request = httpRequest(defaultBaseUrl + API + 'refresh_session', {
                    method: 'POST',
                    headers: {
                        host: 'invalid.example.com',
                        'content-length': 10 * 1024 * 1024,
                        'x-forwarded-for': forwardedFor,
                    },
                }, response => {
                    clearTimeout(timeout)
                    response.resume()
                    reject(Error(`invalid host returned HTTP ${response.statusCode}`))
                })
                request.on('error', error => {
                    clearTimeout(timeout)
                    if ((error as NodeJS.ErrnoException).code === 'ECONNRESET')
                        resolve()
                    else
                        reject(error)
                })
                request.end()
            })
        }
        finally {
            await reqApi('set_config', { values: old }, 200, { auth, jar: {} })().catch(() => {})
        }
    })
    test('file_details.missing', reqApi('get_file_details', { uris: ['/missing'] }, noVisibleDetails))
    test('file_details.hidden', reqApi('get_file_details', { uris: ['/tests/config.yaml'] }, noVisibleDetails))
    test('file_details.for-admins', reqApi('get_file_details', { uris: ['/for-admins/alfa.txt'] }, noVisibleDetails))
    test('file_details.traversal', reqApi('get_file_details', { uris: ['/f1/%2e%2e/for-admins/alfa.txt'] }, noVisibleDetails))
    test('file_list.traversal', reqApi('get_file_list', { uri: '/f1/%2e%2e/for-admins' }, 404))
    test('file_list.bad encoding', reqApi('get_file_list', { uri: '/f1/%E0%A4%A' }, 404))
    test('send-list api without SSE', reqApi('get_plugins', {}, data => Array.isArray(data.list), { auth, jar: {} })) // jar because we don't want to authenticate also next tests
    test('notification channel cannot subscribe to internal login events', async () => {
        const channel = 'security-probe clearTextLogin'
        const response = await httpStream(BASE_URL + API + 'get_notifications?channel=' + encodeURIComponent(channel), {
            headers: { accept: 'text/event-stream' },
            jar: {},
        })
        let received = ''
        response.on('data', chunk => { received += String(chunk) })
        try {
            // a different client logs in after the anonymous event subscription is active
            await reqApi('login', { username, password }, 200, { jar: {} })()
            await wait(400) // SendList batches events for 200 ms
            if (received.includes('"password"'))
                throw Error('anonymous notification subscriber received another client login credentials')
            if (!received.includes('data:'))
                throw Error('notification stream was not active')
        }
        finally {
            response.destroy()
        }
    })
    test('aborted download stops consuming shared throttle quota', async () => {
        const group = new ThrottleGroup(10)
        const original = group.consume.bind(group)
        let charged = 0
        group.consume = n => {
            charged += n
            return original(n)
        }
        const stream = new ThrottledStream(group)
        const transformed = new Promise<void>((resolve, reject) => {
            stream.write(Buffer.alloc(5000), error => error ? reject(error) : resolve())
        })
        stream.destroy()
        await transformed
        // only the slice already waiting for tokens may be charged after disconnection
        if (charged > group.suggestChunkSize())
            throw Error(`aborted download consumed ${charged} bytes of other clients' quota`)
    })
    test('forbidden list', req('/cantListPage/page/', 403))
    test('forbidden list.api', reqList('/cantListPage/page/', 403))
    test('forbidden list.admin flag', reqApi('get_file_list', { uri: '/for-admins/', admin: true }, 401))
    test('forbidden list.cant see', reqList('/cantListPage/', { outList:['page/'] }))
    test('forbidden list.but readable file', req('/cantListPage/page/gpl.png', 200))
    test('forbidden list.alternative method', reqList('/cantListPageAlt/page/', 403))
    test('forbidden list.match **', req('/cantListPageAlt/page/gpl.png', 401))

    test('cantListBut', reqList('/cantListBut/', 403))
    test('cantListBut.zip', req('/cantListBut/?get=zip', 403))
    test('cantListBut.parent', reqList('/', { permInList: { 'cantListBut/': 'l' } }))
    test('cantListBut.child masked', reqList('/cantListBut/page', 200))
    test('cantSearchForMasks', reqList('/', { outList: ['cantSearchForMasks/page/gpl.png'] }, { search: 'gpl' }))
    test('onlyFiles.deep', reqList('/onlyFilesDeep', { outList: ['top/mid/'] }, { onlyFiles: true, search: 'mid' }))
    test('cantSearchForMasks.deep', reqList('/cantSearchForMasksDeep', { inList: ['gpl-visible.png'], outList: ['page/gpl.png'] }, { search: 'gpl' }))
    test('masks.overlap.basename+path', reqList('/maskOverlap', {
        inList: ['gpl-visible.png'],
        outList: ['page/gpl.png'],
        cb: data => /[rR]/.test(_.find(data?.list, { n: 'gpl-visible.png' })?.p || ''),
    }, { search: 'gpl' }))
    test('mask.onRenamedPath', async () => {
        await reqList('/maskOnRenamedPath', { outList: ['page/renamed-gpl.png'] }, { search: 'renamed-gpl' })()
        await reqList('/maskOnRenamedPath', { outList: ['nested/page/renamed-gpl-nested.png'] }, { search: 'renamed-gpl-nested' })()
    })
    test('cantReadBut', reqList('/cantReadBut/', 403))
    test('cantReadBut.can', req('/cantReadBut/alfa.txt', 200))
    test('cantReadBut.parent', reqList('/', { permInList: { 'cantReadBut/': '!r' } }))
    test('cantReadButChild', req('/cantReadButChild/alfa.txt', 401))
    test('cantReadButChild.parent', reqList('/', { permInList: { 'cantReadButChild/': 'R' } }))

    test('cantReadPage', reqList('/cantReadPage/page', 403))
    test('cantReadPage.zip', req('/cantReadPage/page/?get=zip', 403, { method:'HEAD' }))
    test('cantReadPage.file', req('/cantReadPage/page/gpl.png', 403))
    test('cantReadPage.parent', reqList('/cantReadPage', { permInList: { 'page/': 'lr' } }))
    test('cantReadRealFolder', reqList('/cantReadRealFolder', 403))
    test('cantReadRealFolder.file', req('/cantReadRealFolder/page/gpl.png', 403))

    test('renameChild', reqList('/renameChild/tests', { inList:['renamed1'] }))
    test('renameChild.get', req('/renameChild/tests/renamed1', /abc/))
    test('renameChild.original is not an alias', req('/renameChild/tests/alfa.txt', 404))
    test('renameChild.original cannot be deleted', req('/renameChild/tests/alfa.txt', 404, { method: 'DELETE' }))
    test('renameChild.deeper', reqList('/renameChild/tests/page', { inList:['renamed2'] }))
    test('renameChild.get deeper', req('/renameChild/tests/page/renamed2', /PNG/))
    test('renameChild.original deeper is not an alias', req('/renameChild/tests/page/gpl.png', 404))
    test('renameChild.search', reqList('/renameChild/tests', { inList:['renamed1', 'page/renamed2'] }, { search: 'ren' }))

    test('cantSeeThis', reqList('/', { outList:['cantSeeThis/'] }))
    test('cantSeeThis.children', reqList('/cantSeeThis', { outList:['hi/'] }))
    test('cantSeeThisButChildren', reqList('/', { outList:['cantSeeThisButChildren/'] }))
    test('cantSeeThisButChildren.children', reqList('/cantSeeThisButChildren', { inList:['hi/'] }))
    test('cantZipFolder', req('/cantSeeThisButChildren/?get=zip', 403))
    test('cantZipFolder.butChildren', req('/cantSeeThisButChildren/hi/?get=zip', 200))
    test('cantSeeThisButChildrenMasks', reqList('/', { outList:['cantSeeThisButChildrenMasks/'] }))
    test('cantSeeThisButChildrenMasks.children', reqList('/cantSeeThisButChildrenMasks', { inList:['hi/'] }))

    test('masks.only', reqList('/cantSeeThisButChildren/hi', { inList:['page/'] }))
    test('masks.only.fromDisk', reqList('/cantSeeThisButChildren/hi/page', 403))
    test('masks.only.fromDisk.file', req('/cantSeeThisButChildren/hi/page/gpl.png', 403))

    test('protectFromAbove', req('/protectFromAbove/child/alfa.txt', 403))
    test('protectFromAbove.list', reqList('/protectFromAbove/child/', { inList:['alfa.txt'] }))
    test('inheritNegativeMask', reqList('/tests/page', { outList: ['index.html'] }))

    const zipSize = 13242
    const zipOfs = 0x194E
    const zipLength = 4
    test('zip.abort releases paused source', async () => {
        const source = createReadStream(__filename, { highWaterMark: 1024 })
        const zip = new QuickZipStream((async function* () {
            yield { path: 'test.ts', size: statSync(__filename).size, getData: () => source }
        })())
        try {
            const paused = once(source, 'pause', { signal: AbortSignal.timeout(1000) })
            zip.read(1) // leave the consumer stalled so backpressure pauses the open file
            await paused
            const closed = once(source, 'close', { signal: AbortSignal.timeout(1000) })
            zip.destroy()
            await closed
            // Node's types omit fd, so narrow the property before checking the descriptor
            if (!('fd' in source) || source.fd !== null)
                throw Error('aborted ZIP retained an open file descriptor')
        }
        finally {
            zip.destroy()
            source.destroy()
        }
    })
    test('zip.abort while finding next file', async () => {
        let release!: () => void
        const pending = new Promise<void>(resolve => { release = resolve })
        let opened = false
        const zip = new QuickZipStream((async function* () {
            await pending
            yield { path: 'late.txt', size: 4, getData() {
                opened = true
                return Readable.from('late')
            } }
        })())
        const reading = zip._read()
        zip.destroy()
        release()
        await reading
        if (opened)
            throw Error('aborted ZIP opened another source file')
    })
    test('zip.head', req('/f1/?get=zip', { empty:true, length:zipSize }, { method:'HEAD' }) )
    test('zip.partial', req('/f1/?get=zip', { re:/^page$/, length: zipLength }, { headers: { Range: `bytes=${zipOfs}-${zipOfs+zipLength-1}` } }) )
    test('zip.partial spanning chunks', async () => {
        const zip = new QuickZipStream((async function* () {
            yield { path: 'a' }
            yield { path: 'b' }
        })())
        zip.applyRange(0, 49) // ends inside the second header, while no single chunk is that big
        let got = 0
        for await (const chunk of zip)
            got += chunk.length
        assert.equal(got, 50)
    })
    test('zip.partial.resume', req('/f1/?get=zip', { re:/^page/, length:zipSize-zipOfs }, { headers: { Range: `bytes=${zipOfs}-` } }) )
    test('zip.search matches names, not paths', req('/f1/?get=zip&search=page&wild=no', (data: any) => String(data).includes('page/') && !String(data).includes('gpl.png')))
    test('zip.partial.end', req('/f1/f2/?get=zip', { re:/^6/, length:10 }, { headers: { Range: 'bytes=-10' } }) )
    test('zip.list.compacted folders', req('/f1/?get=zip&list=page%2Fgpl.png%2F%2F%00index.html', /page\/gpl.png.+page\/index.html/s))
    test('zip.list.selected folder decodes prefix', req('/tests/?get=zip&list=C%253A', data =>
        String(data).includes('C:/gpl.png') && !String(data).includes('C%3A/gpl.png')))
    test('zip.list.selected nested folder preserves path', async () => {
        const url = '/?get=zip&list=f1%2Fpage'
        const { body } = await httpWithBody(BASE_URL + url, { path: url })
        const paths = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
        if (!paths.includes('f1/page/') || paths.includes('page/'))
            throw Error('unexpected archive paths: ' + paths)
    })
    test('zip visits each disk branch before collecting its siblings', async () => {
        const root = await mkdtemp(join(UPLOAD_DISK_ROOT, 'zip-branches-'))
        const name = basename(root)
        const branches = Array.from({ length: 32 }, (_, i) => String(i))
        try {
            for (const branch of branches)
                await mkdir(join(root, branch, 'leaf'), { recursive: true })
            for (const selected of [false, true]) {
                const url = UPLOAD_ROOT + (selected ? '?get=zip&list=' + name : name + '/?get=zip')
                const { body } = await httpWithBody(BASE_URL + url, { auth })
                const paths = (await unzipper.Open.buffer(body!)).files.map(file => file.path)
                for (const branch of branches) {
                    const path = (selected ? name + '/' : '') + branch + '/'
                    const index = paths.indexOf(path)
                    assert.notEqual(index, -1)
                    assert.equal(paths[index + 1], path + 'leaf/')
                }
            }
        }
        finally { await rmAny(root) }
    })
    test('zip.list.bad encoding', req('/f1/?get=zip&list=%E0%A4%A//%00', { status: 200, length: 22 })) // basically empty
    test('zip.list.null filename', req('/f1/?get=zip&list=%00', 400)) // tries to name the output with null-byte
    test('zip.masked deep', req('/cantSearchForMasksDeep/?get=zip', {
        status: 200,
        cb: data => !data.includes('page/gpl.png') && data.includes('gpl-visible.png'),
    }))
    test('zip honors path-based plugin grants for disk files', async () => {
        const name = `zip-link-${randomId(6)}`
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => api.events.on('checkVfsPermission', ({ node, perm }) => {
            if (perm === 'can_archive' && ['${name}', '${name}/gpl.png'].includes(node.vfsPath))
                return 0
        })`
        try {
            await reqApi('add_vfs', { name, source: resolve(__dirname, 'page'), can_archive: false }, 200, adminReq)()
            const url = uri + '?get=zip'
            await req(url, 403, { jar: {} })()
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            // server_code loads asynchronously, so wait for the folder grant before inspecting the archive
            assert.ok(await waitFor(() => req(url, 200, { method: 'HEAD', jar: {} })()
                .then(() => true, () => false), { interval: 50, timeout: 3000 }))
            for (const [path, expected] of [[url, 'gpl.png'], ['/?get=zip&list=' + name, name + '/gpl.png']] as const) {
                const { body } = await httpWithBody(BASE_URL + path, { path, jar: {} })
                const { files } = await unzipper.Open.buffer(body!)
                assert.deepEqual(files.filter(f => f.type === 'File').map(f => f.path), [expected])
            }
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)()
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)()
        }
    })
    test('zip preserves disk subfolder permissions', async () => {
        const name = `zip-permissions-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        await mkdir(resolve(dir, 'private'), { recursive: true })
        await writeFile(resolve(dir, 'public.txt'), 'public')
        await writeFile(resolve(dir, 'private/secret.txt'), 'secret')
        try {
            await reqApi('add_vfs', {
                source: dir,
                name,
                can_read: true,
                can_list: true,
                masks: { private: { can_archive: false } },
            }, 200, adminReq)()
            await req(uri + 'private/?get=zip', 403, { jar: {} })()
            const { body } = await httpWithBody(BASE_URL + uri + '?get=zip', { path: uri + '?get=zip', jar: {} })
            const paths = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
            if (!paths.includes('public.txt') || paths.includes('private/secret.txt'))
                throw Error('archive bypassed subfolder permissions: ' + paths)
            await reqApi('set_vfs', { uri, props: { masks: { '*|folders|': { can_archive: false } } } }, 200, adminReq)()
            const foldersOnly = await httpWithBody(BASE_URL + uri + '?get=zip', { path: uri + '?get=zip', jar: {} })
            const folderMaskPaths = (await unzipper.Open.buffer(foldersOnly.body!)).files.map(x => x.path)
            if (!folderMaskPaths.includes('public.txt') || folderMaskPaths.includes('private/secret.txt'))
                throw Error('folder-only mask applied to a file: ' + folderMaskPaths)
        }
        finally {
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('VFS preserves negated path masks for direct access and ZIP selections', async () => {
        const adminReq = { auth, jar: {} }
        for (const [suffix, mask] of [['path', '!private/allowed.txt'], ['globstar', '!**/allowed.txt']] as const) {
            const name = `zip-negated-${suffix}-${randomId(6)}`
            const dir = resolve(UPLOAD_DISK_ROOT, name)
            const uri = `/${name}/`
            await mkdir(resolve(dir, 'private'), { recursive: true })
            await mkdir(resolve(dir, 'public'), { recursive: true })
            await writeFile(resolve(dir, 'private/allowed.txt'), 'allowed')
            await writeFile(resolve(dir, 'private/denied.txt'), 'denied')
            await writeFile(resolve(dir, 'public/allowed.txt'), 'allowed')
            await writeFile(resolve(dir, 'public/denied.txt'), 'denied')
            try {
                await reqApi('add_vfs', {
                    source: dir,
                    name,
                    can_read: true,
                    can_see: true,
                    can_list: true,
                    masks: { [mask]: { can_read: false, can_archive: false } },
                }, 200, adminReq)()
                for (const method of ['GET', 'HEAD']) {
                    await req(uri + 'private/denied.txt', 403, { method, jar: {} })()
                    await req(uri + 'private/allowed.txt', 200, { method, jar: {} })()
                    await req(uri + 'public/denied.txt', 403, { method, jar: {} })()
                    await req(uri + 'public/allowed.txt', suffix === 'globstar' ? 200 : 403, { method, jar: {} })()
                }
                for (const selection of ['', '&list=private/allowed.txt//private/denied.txt']) {
                    const url = uri + '?get=zip' + selection
                    const { body } = await httpWithBody(BASE_URL + url, { path: url, jar: {} })
                    const paths = (await unzipper.Open.buffer(body!)).files.map(x => x.path)
                    if (!paths.includes('private/allowed.txt') || paths.includes('private/denied.txt') || paths.includes('public/denied.txt'))
                        throw Error(`${mask} was not preserved for ${selection}: ` + paths)
                }
            }
            finally {
                await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
                await rmAny(dir)
            }
        }
    })
    test('VFS path masks preserve rule priority, folder flags and child inheritance', async () => {
        const name = `mask-controls-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const denied = { can_read: false, can_archive: false }
        const allowed = { can_read: true, can_archive: true }
        await mkdir(resolve(dir, 'private/deep'), { recursive: true })
        for (const file of ['private/allowed.txt', 'private/denied.txt', 'private/deep/allowed.txt', 'private/deep/denied.txt'])
            await writeFile(resolve(dir, file), file)
        try {
            await reqApi('add_vfs', {
                source: dir, name, can_read: true, can_archive: true, can_see: true, can_list: true,
                masks: {
                    '*.txt': { can_see: true },
                    'private/denied.txt': { can_see: false },
                    '**/private/*|folders|': { can_list: false },
                },
            }, 200, adminReq)()
            await reqList(uri + 'private/', { inList: ['deep/'] }, undefined, { jar: {} })()
            await reqList(uri + 'private/deep/', 403, undefined, { jar: {} })()
            await req(uri + 'private/deep/', 403, { method: 'PROPFIND', headers: { depth: '1' }, auth, jar: {} })()
            await reqList(uri, { inList: ['private/allowed.txt'], outList: ['private/denied.txt'] }, { search: 'txt' }, { jar: {} })()
            const cases = [
                { masks: { 'private/denied.txt': denied }, expected: [200, 403] },
                { masks: { deep: { masks: { '*.txt': allowed } }, '**/deep/denied.txt': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { private: { masks: { '*.txt': allowed } }, '**/deep/denied.txt': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { '*.txt': allowed, '**/private/deep|folders|': denied }, prefix: 'private/deep/', expected: [403, 403] },
                { masks: { '**/other/file': denied, 'private/deep/!allowed.txt|denied.txt': denied }, prefix: 'private/deep/', expected: [200, 200] },
                { masks: { '**/other/file': denied, 'private/deep/allowed.txt|denied.txt': denied }, prefix: 'private/deep/', expected: [403, 403] },
                { masks: { '*.txt': allowed, 'private/denied.txt': denied, '**/other/file': { comment: 'other' } }, expected: [200, 403] },
                { masks: { '*.txt': allowed, '**/private/denied.txt': denied }, expected: [200, 403] },
                { masks: { 'private/denied.txt|**/deep/!allowed.txt': denied }, expected: [200, 403] },
                { masks: { '**/deep/!allowed.txt|private/denied.txt': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { '**/private/denied.txt': denied }, expected: [200, 403] },
                { masks: { '**/d*/den*.txt|files|': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { '**/deep/denied.txt|other/file': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { 'other/file|**/private/denied.txt': denied }, expected: [200, 403] },
                { masks: { 'private/**/deep/denied.txt': denied }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { '**/private/denied.txt': denied }, prefix: 'private/deep/', expected: [200, 200] },
                { masks: { '**/private/denied.txt': denied, 'private/denied.txt': allowed }, expected: [200, 403] },
                { masks: { '**/private/denied.txt': allowed, 'private/denied.txt': denied }, expected: [200, 200] },
                { masks: { '**/other/file': denied, '**.txt': denied }, expected: [403, 403] },
                { masks: { '**/other/file': denied, 'private/!allowed.txt': denied }, expected: [200, 403] },
                { masks: { '**/other/file': denied, '**/!allowed.txt|files|': denied }, expected: [200, 403] },
                { masks: { '!private/allowed.txt': denied, '**/*.txt': allowed }, expected: [200, 403] },
                { masks: { '**/*.txt': allowed, '!private/allowed.txt': denied }, expected: [200, 200] },
                { masks: { '!private/allowed.txt': denied, private: { masks: { 'denied.txt': allowed } } }, expected: [200, 200] },
                { masks: { '!private/allowed.txt': denied }, children: [{ name: 'private', source: resolve(dir, 'private'), children: [
                    { name: 'denied.txt', source: resolve(dir, 'private/denied.txt'), ...allowed },
                ] }], expected: [200, 200] },
                { masks: { '!private/allowed.txt|files|': denied }, expected: [200, 403] },
                { masks: { '!private/allowed.txt|folders|': { can_read: { this: false }, can_archive: { this: false } } }, expected: [200, 200] },
                { masks: { '!private/allowed.txt': denied }, can_read: { this: false, children: true }, expected: [200, 403] },
                { masks: { private: { masks: { '!deep/allowed.txt': denied } } }, prefix: 'private/deep/', expected: [200, 403] },
                { masks: { '!private/allowed.txt': denied, private: { masks: { '*.txt': denied } } }, children: [
                    { name: 'private', source: resolve(dir, 'private'), masks: { 'denied.txt': allowed } },
                ], expected: [403, 200] },
            ]
            for (const [index, fixture] of cases.entries()) {
                const { expected, prefix = 'private/', ...props } = fixture
                await reqApi('set_vfs', { uri, props: { can_read: true, children: [], ...props } }, 200, adminReq)()
                const fullPaths = await archivePaths()
                const folderPaths = prefix === 'private/deep/' ? await archivePaths('private') : undefined
                for (const [i, file] of ['allowed.txt', 'denied.txt'].entries()) {
                    const path = prefix + file
                    await req(uri + path, expected[i]!, { jar: {} })()
                    const selected = await archivePaths(path)
                    for (const [mode, paths] of Object.entries({ full: fullPaths, folder: folderPaths, selected }))
                        if (paths)
                            assert.equal(paths.includes(path), expected[i] === 200, `mask control ${index}, ${mode} ZIP, ${path}`)
                }
            }
            async function archivePaths(selection?: string) {
                const url = uri + '?get=zip' + (selection ? '&list=' + selection : '')
                const { body } = await httpWithBody(BASE_URL + url, { path: url, jar: {} })
                return (await unzipper.Open.buffer(body!)).files.map(x => x.path)
            }
        }
        finally {
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('delete preflight preserves path masks and rule priority', async () => {
        const adminReq = { auth, jar: {} }
        const denied = { can_delete: false }
        for (const masks of [
            { '**/safe/denied.txt': denied },
            { 'safe/denied.txt|**/other/!allowed.txt': denied },
            { '!safe/allowed.txt|files|': denied },
            { '!**/allowed.txt|files|': denied },
            { safe: { masks: { 'allowed.txt': { can_delete: true }, '!**/other.txt|files|': denied } } },
        ]) {
            const name = `delete-mask-${randomId(6)}`
            const dir = resolve(UPLOAD_DISK_ROOT, name)
            const uri = `/${name}/`
            await mkdir(resolve(dir, 'safe'), { recursive: true })
            await writeFile(resolve(dir, 'safe/allowed.txt'), 'allowed')
            await writeFile(resolve(dir, 'safe/denied.txt'), 'denied')
            try {
                await reqApi('add_vfs', { source: dir, name, can_read: true, can_delete: true, masks }, 200, adminReq)()
                await req(uri + 'safe/denied.txt', 403, { method: 'DELETE', jar: {} })()
                await req(uri + 'safe/', 403, { method: 'DELETE', jar: {} })()
                if (!existsSync(resolve(dir, 'safe/allowed.txt')) || !existsSync(resolve(dir, 'safe/denied.txt')))
                    throw Error('preflight removed a file before checking its mask')
                await rmAny(resolve(dir, 'safe/denied.txt'))
                await req(uri + 'safe/', 200, { method: 'DELETE', jar: {} })()
                if (existsSync(resolve(dir, 'safe')))
                    throw Error('allowed-only folder was not deleted')
            }
            finally {
                await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
                await rmAny(dir)
            }
        }
    })
    test('zip.alfa is forbidden', req('/protectFromAbove/child/?get=zip&list=alfa.txt//renamed', { empty: true, length:134 }, { method:'HEAD' }))
    test('zip.cantReadPage', req('/cantReadPage/?get=zip', { length: 4832 }, { method:'HEAD' }))

    test('referer', req('/f1/page/gpl.png', 403, {
        headers: { Referer: 'https://some-website.com/try-to-trick/x.com/' }
    }))

    test('upload.need account', reqUpload( UPLOAD_DEST, 401))
    test('upload.post', async () => { // this is also testing basic-auth
        const output = await execP(`curl -u ${auth} -F upload=@${SAMPLE_FILE_PATH} ${BASE_URL}${UPLOAD_ROOT}`)
        const uri = tryJson(output)?.uris?.[0]
        if (!uri) throw "unexpected output " + output
        const fn = uploadUriToPath(uri)
        const stats = statSync(fn)
        rm(fn).catch(() => {}) // clear
        if (stats?.size !== statSync(SAMPLE_FILE_PATH).size)
            throw "unexpected size for " + fn
    })
    test('upload.post.csrf', async () => {
        const sessionJar = {}
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['allowed_upload_origin'] }, 200, adminReq)()
        const names = ['fetch-site', 'origin', 'same-origin', 'allowed-origin', 'wrong-scheme', 'wrong-suffix']
            .map(x => `csrf-${x}-${randomId(6)}.txt`)
        const paths = names.map(x => resolve(UPLOAD_DISK_ROOT, x))
        await reqApi('refresh_session', {}, res => res?.username === username, { auth, jar: sessionJar })()
        try {
            await upload(names[0]!, 418, { origin: 'http://attacker.example.com', 'sec-fetch-site': 'same-site' })
            await upload(names[1]!, 418, { origin: 'http://attacker.example.com' })
            if (paths.slice(0, 2).some(existsSync))
                throw Error('cross-origin multipart upload created a file')
            await upload(names[2]!, 200, { origin: BASE_URL, 'sec-fetch-site': 'same-origin' })
            if (!existsSync(paths[2]!))
                throw Error('same-origin multipart upload did not create a file')
            await reqApi('set_config', { values: { allowed_upload_origin: 'https://unused.example|https://*.example' } }, 200, adminReq)()
            await upload(names[3]!, 200, { origin: 'https://forms.example', 'sec-fetch-site': 'cross-site' })
            await upload(names[4]!, 418, { origin: 'http://forms.example', 'sec-fetch-site': 'cross-site' })
            await upload(names[5]!, 418, { origin: 'https://forms.example.evil', 'sec-fetch-site': 'cross-site' })
            if (!existsSync(paths[3]!) || paths.slice(4).some(existsSync))
                throw Error('multipart upload origin wildcard escaped its boundary')
        }
        finally {
            await reqApi('set_config', { values: {
                allowed_upload_origin: oldConfig.allowed_upload_origin,
            } }, 200, adminReq)().catch(() => {})
            await Promise.all(paths.map(rmAny))
        }

        async function upload(filename: string, status: number, headers: Record<string, string>) {
            const boundary = `----hfs-${randomId(8)}`
            const body = `--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\ntest\r\n--${boundary}--\r\n`
            await req(UPLOAD_ROOT, status === 418 ? { status, cb(_data, res) {
                if (res.headers.connection !== 'close')
                    throw Error('rejected multipart connection was reusable')
            } } : status, {
                method: 'POST',
                jar: sessionJar,
                headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
                body,
            })()
        }
    })
    test('upload.post.virtual folder', async () => {
        const { status } = await curlWithStatus(`curl -s -u ${auth} -F upload=@${SAMPLE_FILE_PATH} ${BASE_URL}${VIRTUAL_UPLOAD_ROOT}`)
        if (status !== 403)
            throw "unexpected status " + status
    })
    test('upload.put.virtual folder', reqUpload(`${VIRTUAL_UPLOAD_ROOT}gpl.png`, 403))
    test('upload.post.empty filename', async () => {
        const boundary = '----hfs-boundary'
        const body = `--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\nX\r\n--${boundary}--\r\n`
        const response = await req(UPLOAD_ROOT, 400, {
            auth, jar: {}, body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        })()
        const errMsg = response?.errors?.[0]
        if (!['empty filename', 'no files'].includes(errMsg))
            throw 'missing error'
    })
    test('upload.post.missing-boundary', async () => {
        await req(UPLOAD_ROOT, 400, { auth, jar: {}, body: 'x', headers: { 'content-type': 'multipart/form-data' } })()
    })
    test('upload.post.truncated', async () => {
        const boundary = '----hfs-boundary'
        const body = `--${boundary}\r\nContent-Disposition: form-data; name="upload"\r\n`
        await req(UPLOAD_ROOT, 400, {
            auth, jar: {}, body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        })()
    })
    test('upload.post.absolute filename', async () => {
        const absPath = resolve(__dirname, `abs-${randomId(6)}.txt`)
        const absForBody = absPath.replace(/\\\\/g, '/')
        const storedPath = resolve(__dirname, 'tmp', basename(absPath))
        try {
            const { status } = await curlWithStatus(`curl -s -u ${auth} -H "x-hfs-wait: 1" -F "upload=@${SAMPLE_FILE_PATH};filename=${absForBody}" ${BASE_URL}${UPLOAD_ROOT}`)
            throwIf(status !== 418 ? "unexpected status " + status
                : existsSync(absPath) ? "absolute path accepted"
                    : existsSync(storedPath) ? "stored file escaped" : '')
        }
        finally {
            await Promise.all([rmAny(absPath), rmAny(storedPath)])
        }
    })
    test('create_folder', reqApi('create_folder', { uri: UPLOAD_ROOT, name: UPLOAD_DIR }, 401))
    test('create_folder.bad type', reqApi('create_folder', { uri: UPLOAD_ROOT, name: 123 }, { status: 400, re: /name/ }))
    test('delete.no perm', req('/for-admins/', 405, { method: 'delete' }))
    test('delete.need account', req(UPLOAD_ROOT + 'alfa.txt', 401, { method: 'delete'}))
    test('rename.no perm', reqApi('rename', { uri: '/for-admins', dest: 'any' }, 403))

    test('create_folder.bad encoding', reqApi('comment', { uri: '%a' }, 400))
    test('comment.bad encoding', reqApi('comment', { uri: '%a', comment: 'anything' }, 400))
    test('rename.bad encoding', reqApi('rename', { uri: '%a', dest: 'anything' }, 400))
    test('move_files.bad encoding', reqApi('move_files', { uri_from: ['%a'], uri_to: '%a' }, 400))

    test('folder size', reqApi('calculate_folder_size', { uri: 'f1/page' }, res => res.bytes === 6328 ))
    test('folder size requires anti-CSRF for browser navigation', req(API + 'calculate_folder_size?uri=/f1/page&id=test', 418, {
        headers: { 'user-agent': 'Mozilla/5.0' },
    }))
    test('folder size has no get_ alias', reqApi('get_folder_size', { uri: '/f1/page', id: 'test' }, { status: 400, re: /invalid api/ }))
    test('folder size.cant', reqApi('calculate_folder_size', { uri: 'for-admins' }, 401))
    test('folder size progress treats ids as literal strings', async () => {
        const id = 'toString'
        await reqApi('get_folder_size_partial', { id }, 404)()
        await reqApi('calculate_folder_size', { uri: 'f1/page', id },
            res => _.isEqual(res, { bytes: 6328, files: 2, folders: 0 }))()
        await reqApi('get_folder_size_partial', { id }, 404)()
        await reqApi('calculate_folder_size', { uri: 'f1/page', id: [id] }, { status: 400, re: /bad id/ })()
    })

    test('folder size progress uses the calculation ID until completion', async () => {
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => {
            let release
            const gate = new Promise(resolve => { release = resolve })
            api.events.on('listDiskFolder', ({ path }) => {
                if (api.require('path').basename(path) === 'page') return gate
            })
            exports.customRest = { folder_progress_gate: ({ done }) => {
                if (done) release()
                return { ready: true }
            } }
        }`
        const id = randomId()
        let calculation: Promise<unknown> | undefined
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            assert.ok(await waitFor(() => reqApi('_folder_progress_gate', {}, 200, adminReq)()
                .then(() => true, () => false), { interval: 50, timeout: 3000 }))
            calculation = reqApi('calculate_folder_size', { uri: '/f1/page/', id }, 200, { jar: {} })()
            void calculation.catch(() => {})
            assert.ok(await waitFor(() => reqApi('get_folder_size_partial', { id }, 200, { jar: {} })()
                .then(() => true, () => false), { interval: 50, timeout: 2000 }))
            await reqApi('calculate_folder_size', { uri: '/f1/page/', id }, 409, { jar: {} })()
        }
        finally {
            await reqApi('_folder_progress_gate', { done: true }, 200, adminReq)().catch(() => {})
            try { await calculation }
            finally { await reqApi('set_config', { values: previous }, 200, adminReq)() }
        }
        await reqApi('get_folder_size_partial', { id }, 404, { jar: {} })()
    })

    test('get_accounts', reqApi('get_accounts', {}, 401)) // admin api requires login
    test('url login', async () => {
        const { headers } = await httpWithBody(`${BASE_URL}/for-admins/?login=${auth}`, { noRedirect: true })
        if (!headers.location && !headers['set-cookie'])
            throw "failed"
    })
    test('basic login redirects only locally', async () => {
        const external = await redirectLocation('https://attacker.test/return')
        if (external !== BASE_URL + '/?get=basic')
            throw Error(`basic login redirected externally to ${external}`)

        const referer = `${BASE_URL}/for-admins/?get=basic`
        const local = await redirectLocation(referer)
        if (new URL(local, BASE_URL).href !== referer)
            throw Error(`basic login did not return to ${referer}`)

        const doubleSlash = await redirectLocation(`${BASE_URL}//attacker.test`)
        if (new URL(doubleSlash, BASE_URL).origin !== new URL(BASE_URL).origin)
            throw Error(`basic login treated a local double-slash path as an external URL`)

        async function redirectLocation(referer: string) {
            let location = ''
            await req('/?get=login', { status: 302, cb(_body, res) {
                location = String(res.headers.location || '')
            } }, {
                auth,
                headers: { referer, 'x-forwarded-prefix': 'https://attacker.test' },
                noRedirect: true,
            })()
            return location
        }
    })
    test('basic logout clears the session and returns only to a local folder', async () => {
        const folder = BASE_URL + '/f1/?get=basic&sort=name'
        const doubleSlash = BASE_URL + '//double-slash/'
        const fallback = BASE_URL + '/?get=basic'
        for (const [referer, expected] of [
            [folder, folder], [doubleSlash, doubleSlash],
            ['https://other.example/folder/', fallback], ['blob:' + folder, fallback], ['', fallback],
        ] as const) {
            const jar = {}
            await reqApi('refresh_session', {}, res => res.username === username, { auth, jar })()
            let csrf = ''
            await req('/?get=logout', { status: 200, cb(body) {
                csrf = /name="csrf" value="([^"]+)"/.exec(String(body))?.[1] || ''
                assert.ok(csrf)
            } }, { jar })()
            await req('/?get=logout', { status: 303, cb(_body, res) {
                assert.equal(res.headers.location, expected)
            } }, { jar, noRedirect: true, method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', referer },
                body: new URLSearchParams({ csrf }).toString(),
            })()
            await reqApi('refresh_session', {}, res => res.username === '', { auth, jar })()
            await req('/?get=login', 302, { auth, jar, noRedirect: true })()
            await reqApi('refresh_session', {}, res => res.username === username, { jar })()
        }
    })
    test('url login confirms browser account changes', async () => {
        const target = `url-login-${randomId(6)}`.toLowerCase()
        const targetPassword = randomId(12)
        const targetAuth = `${target}:${targetPassword}`
        const currentJar = {}
        const adminReq = { auth, jar: {} }
        const browser = {
            'user-agent': 'Mozilla/5.0',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'same-origin',
        }
        const url = `/for-admins/?login=${encodeURIComponent(targetAuth)}`
        try {
            await reqApi('add_account', { username: target, password: targetPassword }, 200, adminReq)()
            const anonymousJar = {}
            await req(url, { status: 200, re: /Confirm/ }, {
                headers: { ...browser, 'sec-fetch-site': 'cross-site' }, jar: anonymousJar, noRedirect: true,
            })()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: anonymousJar })()
            const headerlessJar = {}
            await req(url, { status: 200, re: /Confirm/ }, {
                headers: { 'user-agent': 'Mozilla/5.0', 'sec-fetch-mode': 'navigate' },
                jar: headerlessJar,
                noRedirect: true,
            })()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: headerlessJar })()

            await reqApi('refresh_session', {}, res => res?.username === username, { auth, jar: currentJar })()
            await req(url, { status: 200, re: /Confirm/ }, {
                method: 'POST', headers: { ...browser, 'sec-fetch-site': 'cross-site' }, jar: currentJar, noRedirect: true,
            })()
            await reqApi('refresh_session', {}, res => res?.username === username, { jar: currentJar })()

            await req(`${url}&login_confirm=forged`, { status: 200, re: /Confirm/ }, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()
            await reqApi('refresh_session', {}, res => res?.username === username, { jar: currentJar })()

            const page = decodeHtml(String(await req(url, { status: 200, cb(_body, res) {
                if (res.headers['x-frame-options'] !== 'DENY')
                    throw Error('URL login confirmation can be framed')
            } }, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()))
            if (!page.includes(target))
                throw Error('URL login confirmation omitted target username')
            if (page.includes(targetPassword) || !page.includes('history.replaceState'))
                throw Error('URL login confirmation did not promptly hide credentials')
            const token = page.match(/login_confirm','([\w-]+)'/)?.[1]
            if (!token)
                throw Error('URL login confirmation token missing')
            await req(`${url}&login_confirm=${token}`, 302, { headers: browser, jar: currentJar, noRedirect: true })()
            await reqApi('refresh_session', {}, res => res?.username === target, { jar: currentJar })()

            await reqApi('set_account', { username: target, changes: { disabled: true } }, 200, adminReq)()
            const recoverUrl = `/for-admins/?login=${encodeURIComponent(auth)}`
            const recoveryPage = decodeHtml(String(await req(recoverUrl, 200, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()))
            const recoveryToken = recoveryPage.match(/login_confirm','([\w-]+)'/)?.[1]
            if (!recoveryToken)
                throw Error('URL login confirmation failed after session invalidation')
            await req(`${recoverUrl}&login_confirm=${recoveryToken}`, 302, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()
            await reqApi('refresh_session', {}, res => res?.username === username, { jar: currentJar })()
            await reqApi('set_account', { username: target, changes: { disabled: false } }, 200, adminReq)()

            await reqApi('refresh_session', {}, res => res?.username === username, { auth, jar: currentJar })()
            const badUrl = `/for-admins/?login=${encodeURIComponent(`${target}:wrong`)}`
            const badPage = decodeHtml(String(await req(badUrl, 200, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()))
            const badToken = badPage.match(/login_confirm','([\w-]+)'/)?.[1]
            if (!badToken)
                throw Error('URL login confirmation token missing for bad credentials')
            const errorPage = decodeHtml(String(await req(`${badUrl}&login_confirm=${badToken}`, 200, {
                headers: browser, jar: currentJar, noRedirect: true,
            })()))
            if (!errorPage.includes('Invalid credentials'))
                throw Error('URL login did not report bad credentials')
            if (errorPage.includes(`${target}:wrong`) || !errorPage.includes('history.replaceState'))
                throw Error('URL login error did not hide credentials')
            await reqApi('refresh_session', {}, res => res?.username === username, { jar: currentJar })()

            await req(badUrl, 302, { headers: { 'user-agent': 'curl' }, jar: currentJar, noRedirect: true })()
            await reqApi('refresh_session', {}, res => res?.username === username, { jar: currentJar })()
        }
        finally {
            await reqApi('del_account', { username: target }, 200, adminReq)().catch(() => {})
        }

        function decodeHtml(s: string) {
            return s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        }
    })
    test('session IP change invalidates the current request', async () => {
        const adminReq = { auth, jar: {} }
        const user = `session-ip-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const userAuth = `${user}:${pass}`
        const old = await reqApi('get_config', { only: ['proxies'] }, 200, adminReq)()
        const changedIpHeaders = { 'x-forwarded-for': '192.0.2.1', 'x-hfs-anti-csrf': '1' }
        const sessionJar = {}
        const allowedJar = {}
        await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
        await reqApi('set_config', { values: { proxies: 1 } }, 200, adminReq)()
        try {
            await reqApi('refresh_session', {}, res => res?.username === user, { auth: userAuth, jar: sessionJar })()
            await reqApi('refresh_session', {}, res => !res?.username, {
                headers: changedIpHeaders, jar: sessionJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                auth: userAuth, headers: changedIpHeaders, jar: sessionJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                headers: changedIpHeaders, jar: sessionJar,
            })()

            await reqApi('refresh_session?allow_session_ip_change', {}, res => res?.username === user, {
                auth: userAuth, jar: allowedJar,
            })()
            await reqApi('refresh_session', {}, res => res?.username === user, {
                headers: changedIpHeaders, jar: allowedJar,
            })()
        }
        finally {
            await reqApi('set_config', { values: { proxies: old.proxies } }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
})

test('account mutations preserve unchanged account identity', async () => {
    const adminReq = { auth, jar: {} }
    const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
    const script = `exports.init = api => {
        const { addAccount, delAccount, getAccount } = api.require('./perm')
        exports.customRest = { account_mutation_probe: async ({ username, other }) => {
            const original = getAccount(username)
            const adding = addAccount(other, {})
            const afterAdd = getAccount(username)
            await adding
            delAccount(other)
            const afterDelete = getAccount(username)
            return { added: afterAdd === original && afterAdd?.username === username,
                deleted: afterDelete === original && afterDelete?.username === username }
        } }
    }`
    try {
        await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
        const result = await reqApi('_account_mutation_probe', { username, other: 'probe-' + randomId(6) }, 200, adminReq)()
        assert.deepEqual(result, { added: true, deleted: true })
    }
    finally {
        await reqApi('set_config', { values: previous }, 200, adminReq)()
    }
})

describe('webdav', () => {
    const jar = {}
    after(() => rmAny(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR)))
    test('webdav force login.scope propfind', req('/f1/', 401, { method: 'PROPFIND', headers: { depth: '0' }, jar }))
    test('webdav force login.scope options', req('/f1/', (_data, res) =>
        res.statusCode === 401 && res.headers?.['www-authenticate'] === BASIC_AUTHENTICATE_HEADER, {
        method: 'OPTIONS',
        headers: { 'user-agent': OFFICE_WEBDAV_UA },
        jar: {},
    }))
    test('webdav force login.scope get', req('/f1/protected', (_data, res) =>
        res.statusCode === 401 && res.headers?.['www-authenticate'] === BASIC_AUTHENTICATE_HEADER, {
        headers: { 'user-agent': OFFICE_WEBDAV_UA },
        jar: {},
    }))
    test('webdav force login.scope head', req('/f1/protected', {
        status: 401, empty: true,
        cb: (_data, res) => res.headers?.['www-authenticate'] === BASIC_AUTHENTICATE_HEADER,
    }, { method: 'HEAD', headers: { 'user-agent': OFFICE_WEBDAV_UA }, jar: {} }))
    test('webdav.get keeps webdav challenge after denied read', async () => {
        const user = `wd-read-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, overwrite: true, password: pass }, res => res?.username === user, adminReq)()
            await req('/f1/protected', (_data, res) =>
                res.statusCode === 401 && res.headers?.['www-authenticate'] === BASIC_AUTHENTICATE_HEADER, {
                auth: `${user}:${pass}`,
                headers: { 'user-agent': OFFICE_WEBDAV_UA },
                jar: {},
            })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('webdav options works after auth', req('/f1/', (data, res) => {
        assert.equal(res.statusCode, 200, JSON.stringify({ status: res.statusCode, headers: res.headers, data }))
        assert.equal(res.headers?.dav, '1,2', JSON.stringify({ headers: res.headers, data }))
    }, {
        method: 'OPTIONS',
        auth,
        headers: { 'user-agent': OFFICE_WEBDAV_UA },
        jar: {},
    }))
    test('webdav.put detects client after propfind', async () => {
        const name = `wd-detected-${randomId(6)}.txt`
        const ua = `hfs-test-detected-${randomId(6)}`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'dest', ua)()
            await req(uri, 207, { method: 'PROPFIND', auth, jar, headers: { depth: '0', 'user-agent': ua } })()
            const secondPath = await webdavUpload(uri, x => x?.uri === uri, 'source', ua)()
            if (secondPath !== destPath)
                throw "destination changed unexpectedly"
            if (readFileSync(destPath, 'utf8') !== 'source')
                throw "destination wasn't overwritten"
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.put default-overwrite with can_delete', async () => {
        const name = `wd-overwrite-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'dest')()
            const secondPath = await webdavUpload(uri, x => x?.uri === uri, 'source')()
            if (secondPath !== destPath)
                throw "destination changed unexpectedly"
            if (readFileSync(destPath, 'utf8') !== 'source')
                throw "destination wasn't overwritten"
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.put overwrite forbidden without can_delete', async () => {
        const name = `wd-nodelete-${randomId(6)}.txt`
        const uri = `${CANT_OVERWRITE_URI}${name}`
        const dir = await ensureCantOverwriteDir()
        const destPath = resolve(dir, name)
        await writeFile(destPath, 'dest')
        try {
            await webdavUpload(uri, 403, 'source')()
            if (readFileSync(destPath, 'utf8') !== 'dest')
                throw "destination changed"
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.put failed overwrite does not grant grace', async () => {
        const name = `wd-failed-grace-${randomId(6)}.txt`
        const uri = `${CANT_OVERWRITE_URI}${name}`
        const dir = await ensureCantOverwriteDir()
        const destPath = resolve(dir, name)
        await writeFile(destPath, 'dest')
        try {
            await req(uri, 403, {
                method: 'PUT',
                auth,
                jar,
                headers: { 'content-length': '0', 'user-agent': WEBDAV_UA },
                body: '',
            })()
            await webdavUpload(uri, 403, 'source')()
            if (readFileSync(destPath, 'utf8') !== 'dest')
                throw "destination changed"
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.put grants grace after successful encoded empty upload', async () => {
        const name = `wd-grace-${randomId(6)} %#.txt`
        const uri = `${CANT_OVERWRITE_URI}${pathEncode(name)}`
        const equivalentUri = uri.replace('wd-grace-', '%77d-grace-')
        const dir = await ensureCantOverwriteDir()
        const destPath = resolve(dir, name)
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['own_upload_delete_hours'] }, 200, adminReq)()
        await reqApi('set_config', { values: { own_upload_delete_hours: 0 } }, 200, adminReq)()
        try {
            await req(equivalentUri, (x, res) => {
                if (res.statusCode !== 200)
                    throw `expected first PUT 200, got ${res.statusCode}`
                if (x?.uri !== uri)
                    throw "first PUT uri mismatch"
            }, {
                method: 'PUT',
                auth,
                jar,
                headers: { 'content-length': '0', 'user-agent': WEBDAV_UA },
                body: '',
            })()
            await req(uri, (x, res) => {
                if (res.statusCode !== 200)
                    throw `expected second PUT 200, got ${res.statusCode}`
                if (x?.uri !== uri)
                    throw "second PUT uri mismatch"
            }, {
                method: 'PUT',
                auth,
                jar,
                headers: { 'x-expected-entity-length': String(Buffer.byteLength('source')), 'user-agent': WEBDAV_UA },
                body: 'source',
            })()
            if (readFileSync(destPath, 'utf8') !== 'source')
                throw "destination not overwritten"
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
            await rmAny(destPath)
        }
    })
    test('webdav.put grace is bound to username', async () => {
        const firstUser = `wd-grace-a-${randomId(6)}`.toLowerCase()
        const secondUser = `wd-grace-b-${randomId(6)}`.toLowerCase()
        const firstPass = `pw-${randomId(8)}`
        const secondPass = `pw-${randomId(8)}`
        const name = `wd-grace-${randomId(6)}.txt`
        const uri = `${CANT_OVERWRITE_URI}${name}`
        const dir = await ensureCantOverwriteDir()
        const destPath = resolve(dir, name)
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: firstUser, overwrite: true, password: firstPass, belongs: ['admins'] }, res => res?.username === firstUser, adminReq)()
            await reqApi('add_account', { username: secondUser, overwrite: true, password: secondPass, belongs: ['admins'] }, res => res?.username === secondUser, adminReq)()
            await rmAny(destPath)
            await req(uri, x => x?.uri === uri, {
                method: 'PUT',
                auth: `${firstUser}:${firstPass}`,
                jar: {},
                headers: { 'content-length': '0', 'user-agent': WEBDAV_UA, },
                body: '',
            })()
            if (!existsSync(destPath))
                throw "first upload did not create the file"
            await req(uri, 403, {
                method: 'PUT',
                auth: `${secondUser}:${secondPass}`,
                jar: {},
                headers: { 'content-length': String(Buffer.byteLength('source')), 'user-agent': WEBDAV_UA },
                body: 'source',
            })()
            if (readFileSync(destPath, 'utf8') !== '')
                throw "second upload unexpectedly overwrote destination"
        }
        finally {
            await reqApi('del_account', { username: [firstUser, secondUser] }, 200, adminReq)().catch(() => {})
            await rmAny(destPath)
        }
    })
    test('webdav.put anonymous grace is bound to session', async () => {
        const name = `wd-anon-grace-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/file.txt`
        const destPath = resolve(dir, 'file.txt')
        const ownerJar = {}
        const otherJar = {}
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['own_upload_delete_hours'] }, 200, adminReq)()
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: true, can_delete: false }, 200, adminReq)()
        await reqApi('set_config', { values: { own_upload_delete_hours: 0 } }, 200, adminReq)()
        try {
            await req(uri, 200, {
                method: 'PUT', jar: ownerJar,
                headers: { 'content-length': '0', 'user-agent': WEBDAV_UA }, body: '',
            })()
            await req(uri, 403, {
                method: 'PUT', jar: otherJar,
                headers: { 'content-length': '5', 'user-agent': WEBDAV_UA }, body: 'other',
            })()
            assert.equal(readFileSync(destPath, 'utf8'), '')
            await req(uri, 200, {
                method: 'PUT', jar: ownerJar,
                headers: { 'content-length': '5', 'user-agent': WEBDAV_UA }, body: 'owner',
            })()
            assert.equal(readFileSync(destPath, 'utf8'), 'owner')
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${name}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('webdav.lock requires write permission', async () => {
        const user = `wd-lock-readonly-${randomId(6)}`.toLowerCase()
        const password = randomId(10)
        const uri = '/tests/page/gpl.png'
        let token = ''
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, password }, res => res?.username === user, adminReq)()
            await req(uri, 401, {
                method: 'LOCK',
                auth: `${user}:${password}`,
                jar: {},
                headers: { 'content-type': 'text/xml', 'user-agent': WEBDAV_UA },
                body: WEBDAV_LOCK_BODY,
            })()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('webdav.lock allows a missing upload destination', async () => {
        const uri = `${UPLOAD_ROOT}wd-lock-missing-${randomId(6)}.txt`
        const otherUser = `wd-lock-missing-${randomId(6)}`.toLowerCase()
        const otherPass = randomId(10)
        const adminReq = { auth, jar: {} }
        let token = ''
        try {
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            if (!token)
                throw "missing lock token"
            await req(uri, 423, {
                method: 'PUT', auth: `${otherUser}:${otherPass}`, jar: {},
                headers: { 'content-length': '5', 'user-agent': WEBDAV_UA }, body: 'other',
            })()
            await req(uri, 200, {
                method: 'PUT', auth, jar,
                headers: { 'content-length': '5', 'user-agent': WEBDAV_UA, If: `(<${token}>)` }, body: 'owner',
            })()
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(uploadUriToPath(uri))
        }
    })
    test('webdav.lock applies to equivalent path and refresh keeps token', async () => {
        const name = `wd-lock-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const equivalentUri = `${UPLOAD_ROOT}${UPLOAD_DIR}%2F%77${name.slice(1)}`
        let destPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            if (!token)
                throw "missing lock token"
            await webdavUpload(equivalentUri, 423, 'replacement')()
            if (readFileSync(destPath, 'utf8') !== 'test')
                throw "locked file was overwritten"
            await webdavLock(equivalentUri, (_data, res) =>
                res.statusCode === 200 && res.headers?.[TOKEN_HEADER] === token, '', { If: `(<${token}>)` })()
        }
        finally {
            if (token)
                await webdavUnlock(equivalentUri, token)().catch(() => {})
            await rmAny(destPath)
        }
    })
    test('webdav.refreshed lock expires for literal percent escapes', async () => {
        const name = `wd-lock-percent-${randomId(6)}%20file.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${pathEncode(name)}`
        let destPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, 200, 'original')()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            assert.ok(token)
            await webdavLock(uri, 200, '', { If: `(<${token}>)`, timeout: 'Second-1' })()
            await wait(1200)
            await webdavUpload(uri, 200, 'replacement')()
            assert.equal(readFileSync(destPath, 'utf8'), 'replacement')
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await rmAny(destPath)
        }
    })
    test('webdav.lock applies to filesystem case aliases', async t => {
        const id = randomId(6)
        const name = `Case-Locked-${id}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const recasedUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name.toLowerCase()}`
        const otherUser = `wd-lock-case-${id}`.toLowerCase()
        const otherPass = randomId(10)
        const adminReq = { auth, jar: {} }
        let destPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'original')()
            const recasedPath = resolve(dirname(destPath), basename(destPath).toLowerCase())
            if (!existsSync(recasedPath)) {
                t.skip('case-sensitive filesystem')
                return
            }
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await req(recasedUri, 423, {
                method: 'PUT', auth: `${otherUser}:${otherPass}`, jar: {},
                headers: { 'content-length': '11', 'user-agent': WEBDAV_UA }, body: 'replacement',
            })()
            if (readFileSync(destPath, 'utf8') !== 'original')
                throw Error('locked file was overwritten through a case alias')
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(destPath)
        }
    })
    test('webdav.lock survives mixed-case VFS rename targets', async () => {
        const id = randomId(6)
        const nodeName = `wd-lock-alias-${id}`
        const physicalName = `wd-lock-physical-${id}.txt`
        const otherPhysicalName = `wd-lock-other-${id}.txt`
        const displayName = `WD-Lock-Alias-${id}.TXT`
        const dir = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR)
        const path = resolve(dir, physicalName)
        const otherPath = resolve(dir, otherPhysicalName)
        const uri = `/${nodeName}/${displayName}`
        const adminReq = { auth, jar: {} }
        let token = ''
        await mkdir(dir, { recursive: true })
        await writeFile(path, 'original')
        await writeFile(otherPath, 'other')
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_delete: true, can_upload: true,
                rename: { [physicalName]: displayName, [otherPhysicalName]: physicalName },
            }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            const recasedUri = process.platform === 'linux' ? uri : `/${nodeName}/${displayName.toLowerCase()}`
            await req(recasedUri, 423, {
                method: 'PUT', auth, jar: {}, body: 'replacement',
                headers: { 'content-length': '11', 'user-agent': WEBDAV_UA },
            })()
            await req(`/${nodeName}/${physicalName}`, 423, {
                method: 'PUT', auth, jar: {}, body: 'replacement',
                headers: { 'content-length': '11', 'user-agent': WEBDAV_UA },
            })()
            if (readFileSync(path, 'utf8') !== 'original')
                throw Error('locked VFS alias was overwritten')
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${nodeName}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(path)
            await rmAny(otherPath)
        }
    })
    test('webdav.lock-null covers a physical VFS folder alias', async () => {
        const id = randomId(6)
        const nodeName = `wd-lock-null-alias-${id}`
        const physicalName = `private-${id}`
        const displayName = `public-${id}`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const displayUri = `/${nodeName}/${displayName}`
        const physicalUri = `/${nodeName}/${physicalName}`
        const adminReq = { auth, jar: {} }
        let token = ''
        await mkdir(dir, { recursive: true })
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: true,
                rename: { [physicalName]: displayName },
            }, 200, adminReq)()
            await webdavLock(displayUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await req(physicalUri, 423, { method: 'MKCOL', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
            if (existsSync(resolve(dir, physicalName)))
                throw Error('locked folder was created through its physical alias')
            await webdavUnlock(displayUri, token)()
            token = ''
            await webdavLock(physicalUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await req(displayUri, 423, { method: 'MKCOL', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
        }
        finally {
            if (token)
                await webdavUnlock(displayUri, token)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${nodeName}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('webdav.existing lock survives a missing duplicate alias', async () => {
        const id = randomId(6)
        const nodeName = `wd-lock-duplicate-${id}`
        const physicalName = `physical-${id}.txt`
        const missingName = `missing-${id}.txt`
        const displayName = `display-${id}.txt`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const physicalPath = resolve(dir, physicalName)
        const physicalUri = `/${nodeName}/${physicalName}`
        const missingUri = `/${nodeName}/${missingName}`
        const adminReq = { auth, jar: {} }
        let token = ''
        await mkdir(dir, { recursive: true })
        await writeFile(physicalPath, 'protected')
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_delete: true,
                rename: { [missingName]: displayName, [physicalName]: displayName },
            }, 200, adminReq)()
            await webdavLock(physicalUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await req(missingUri, 423, { method: 'DELETE', auth, jar: {}, headers: { 'user-agent': WEBDAV_UA } })()
            if (readFileSync(physicalPath, 'utf8') !== 'protected')
                throw Error('missing duplicate alias destroyed an existing lock')
        }
        finally {
            if (token)
                await webdavUnlock(physicalUri, token)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${nodeName}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('webdav.lock applies to frontend rename API', async () => {
        const id = randomId(6).toLowerCase()
        const name = `wd-lock-api-${id}.txt`
        const renamedName = `wd-lock-api-${id}-renamed.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const renamedUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${renamedName}`
        const otherUser = `wd-lock-api-${id}`
        const otherPass = randomId(10)
        const adminReq = { auth, jar: {} }
        let destPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'original')()
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await reqApi('rename', { uri, dest: renamedName }, 423,
                { auth: `${otherUser}:${otherPass}`, jar: {} })()
            await req(uri, 200, { auth })()
            await req(renamedUri, 404, { auth })()
        }
        finally {
            if (token)
                await webdavUnlock(uri, token)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(destPath)
            await rmAny(uploadUriToPath(renamedUri))
        }
    })
    test('webdav.child lock protects parent mutations and clears after authorized removal', async () => {
        const name = `wd-locked-tree-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `${UPLOAD_ROOT}${name}`
        const childUri = `${uri}/child.txt`
        let token = ''
        await mkdir(dir)
        await writeFile(resolve(dir, 'child.txt'), 'protected')
        await writeFile(resolve(dir, 'sibling.txt'), 'sibling')
        try {
            await webdavLock(childUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            assert.ok(token)
            await req(uri, 423, { method: 'DELETE', auth, jar: {}, headers: { 'user-agent': WEBDAV_UA } })()
            await req(uri, 423, { method: 'MOVE', auth, jar: {}, headers: {
                destination: BASE_URL + uri + '-renamed', 'user-agent': WEBDAV_UA,
            } })()
            await reqApi('rename', { uri, dest: name + '-renamed' }, 423, { auth, jar: {} })()
            await reqApi('move_files', { uri_from: [uri], uri_to: UPLOAD_ROOT },
                data => data.errors?.[0] === 423, { auth, jar: {} })()
            assert.equal(readFileSync(resolve(dir, 'child.txt'), 'utf8'), 'protected')
            await req(`${uri}/sibling.txt`, 200, { method: 'DELETE', auth, jar: {} })()
            await mkdir(dir + '-sibling')
            await req(uri + '-sibling', 200, { method: 'DELETE', auth, jar: {} })()
            await reqApi('rename', { uri, dest: name + '-renamed' }, 200,
                { auth, jar: {}, headers: { If: `(<${token}>)`, 'x-hfs-anti-csrf': '1' } })()
            await req(`${uri}-renamed/child.txt`, 200, { method: 'DELETE', auth, jar: {} })()
            await mkdir(dir)
            await writeFile(resolve(dir, 'child.txt'), 'replacement')
            await webdavLock(childUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await req(uri, 200, { method: 'DELETE', auth, jar: {}, headers: { If: `(<${token}>)` } })()
            await mkdir(dir)
            await writeFile(resolve(dir, 'child.txt'), 'replacement')
            await req(childUri, 200, { method: 'DELETE', auth, jar: {} })()
        }
        finally {
            if (token)
                await webdavUnlock(childUri, token)().catch(() => {})
            await rmAny(dir)
            await rmAny(dir + '-renamed')
            await rmAny(dir + '-sibling')
        }
    })
    test('webdav.lock follows shared sources across distinct VFS shares', async () => {
        const name = `wd-shared-lock-${randomId(6)}`
        const alias = name + '-alias'
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const source = resolve(dir, 'folder', 'child.txt')
        const uri = `/${name}/folder/child.txt`
        const aliasUri = `/${alias}/folder/child.txt`
        const otherUser = name.toLowerCase()
        const otherPass = randomId(10)
        const adminReq = { auth, jar: {} }
        let token = ''
        await mkdir(dirname(source), { recursive: true })
        await writeFile(source, 'protected')
        try {
            for (const share of [name, alias])
                await reqApi('add_vfs', { source: dir, name: share, can_upload: true, can_delete: true }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            assert.ok(token)
            await webdavUpload(aliasUri, 423, 'replacement')()
            await reqApi('rename', { uri: aliasUri, dest: 'renamed.txt' }, 423, adminReq)()
            await reqApi('comment', { uri: aliasUri, comment: 'changed' }, 423, adminReq)()
            await webdavLock(aliasUri, 423)()
            await req(`/${alias}/folder`, 423, { method: 'DELETE', auth, jar: {} })()
            assert.equal(readFileSync(source, 'utf8'), 'protected')
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await req(aliasUri, 423, { method: 'DELETE', auth: `${otherUser}:${otherPass}`, jar: {},
                headers: { If: `(<${token}>)` },
            })()
            await webdavLock(aliasUri, (_data, res) => res.headers?.[TOKEN_HEADER] === token,
                '', { If: `(<${token}>)` })()
            await req(aliasUri, 200, { method: 'PUT', auth, jar: {}, body: 'owner', headers: {
                'content-length': '5', 'user-agent': WEBDAV_UA, If: `(<${token}>)`,
            } })()
            assert.equal(readFileSync(source, 'utf8'), 'owner')
            await webdavUnlock(aliasUri, token)()
            token = ''
            await webdavUpload(uri, 200, 'unlocked')()
            await webdavLock(uri + '-missing', (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            await webdavUpload(aliasUri + '-missing', 423, 'blocked')()
            await reqApi('create_folder', { uri: `/${alias}/folder`, name: 'child.txt-missing' }, 423, adminReq)()
            await webdavUnlock(aliasUri + '-missing', token)()
            token = ''
        }
        finally {
            if (token)
                for (const lockedUri of [uri, uri + '-missing'])
                    await webdavUnlock(lockedUri, token)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${name}/`, `/${alias}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('webdav.metadata locks follow final symlink targets without blocking unlink', async t => {
        const name = `wd-lock-link-${randomId(6)}`
        const alias = name + '-alias'
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const source = resolve(dir, 'target.txt')
        const link = resolve(dir, 'link.txt')
        const uri = `${UPLOAD_ROOT}${name}/target.txt`
        const linkUri = `/${alias}/link.txt`
        const linkEntryUri = `${UPLOAD_ROOT}${name}/link.txt`
        const adminReq = { auth, jar: {} }
        const patchReq = { method: 'PROPPATCH', auth, jar: {}, body: WEBDAV_PROPPATCH_BODY,
            headers: { 'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY), 'user-agent': WEBDAV_UA } }
        const oldComments = await reqApi('get_config', { only: ['comments_storage'] }, 200, adminReq)()
        let token = ''
        await mkdir(dir)
        await writeFile(source, 'protected')
        try {
            try { await symlink(source, link) }
            catch (error) {
                if (!['EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code || '')) throw error
                t.skip('filesystem does not allow symlinks')
                return
            }
            await reqApi('add_vfs', { source: dir, name: alias, can_upload: true, can_delete: true }, 200, adminReq)()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            assert.ok(token)
            const mtime = statSync(source).mtimeMs
            await req(linkUri, (_data, res) => {
                assert.equal(statSync(source).mtimeMs, mtime)
                return res.statusCode === 423
            }, patchReq)()
            await reqApi('set_config', { values: { comments_storage: '' } }, 200, adminReq)()
            await reqApi('comment', { uri: linkUri, comment: 'entry comment' }, 200, adminReq)()
            await reqApi('set_config', { values: { comments_storage: 'attr' } }, 200, adminReq)()
            await reqApi('comment', { uri: linkUri, comment: 'target comment' }, 423, adminReq)()
            await reqApi('set_config', { values: oldComments }, 200, adminReq)()
            await reqApi('rename', { uri: linkUri, dest: 'renamed-link.txt' }, 200, adminReq)()
            await req(`/${alias}/renamed-link.txt`, 200, { method: 'DELETE', auth, jar: {} })()
            assert.equal(readFileSync(source, 'utf8'), 'protected')
            await req(uri, 423, patchReq)()
            await symlink(source, link)
            await webdavLock(linkUri, 423)()
            await webdavUnlock(uri, token)()
            token = ''
            await webdavLock(linkUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            assert.ok(token)
            await req(uri, 423, patchReq)()
            await req(linkEntryUri, 423, { method: 'DELETE', auth, jar: {} })()
            await webdavUpload(uri, 423, 'replacement')()
            await webdavLock(uri, 423)()
            await webdavLock(uri, 200, '', { If: `(<${token}>)` })()
            await req(linkUri, 207, { ...patchReq, headers: { ...patchReq.headers, If: `(<${token}>)` } })()
            assert.equal(statSync(source).mtime.toUTCString(), 'Mon, 04 May 2026 10:00:00 GMT')
            await webdavUnlock(uri, token)()
            token = ''
        }
        finally {
            await reqApi('set_config', { values: oldComments }, 200, adminReq)().catch(() => {})
            if (token)
                for (const lockedUri of [uri, linkUri])
                    await webdavUnlock(lockedUri, token)().catch(() => {})
            await reqApi('del_vfs', { uris: [`/${alias}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('webdav.lock rejects shared lock', async () => {
        const name = `wd-lock-shared-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await webdavLock(uri, 409, WEBDAV_SHARED_LOCK_BODY)()
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.lock rejects oversized chunked body', req(`${UPLOAD_ROOT}oversized-lock.txt`, 413, {
        method: 'LOCK',
        auth,
        jar,
        headers: { 'content-type': 'text/xml', 'user-agent': WEBDAV_UA },
        body: sizedStream(1024 * 1024 + 1),
    }))
    test('webdav.lock rejects oversized declared body', req(`${UPLOAD_ROOT}oversized-lock.txt`, (_data, res) => {
        if (res.statusCode !== 413 || res.headers.connection !== 'close')
            throw Error(`expected 413 with Connection: close, got ${res.statusCode} with ${res.headers.connection}`)
    }, {
        method: 'LOCK',
        auth,
        jar,
        headers: {
            'content-length': String(1024 * 1024 + 1),
            'content-type': 'text/xml',
            'user-agent': WEBDAV_UA,
        },
    }))
    test('webdav.proppatch rejects oversized chunked body', req('/f1/f2/alfa.txt', 413, {
        method: 'PROPPATCH',
        auth,
        jar,
        headers: { 'content-type': 'text/xml', 'user-agent': WEBDAV_UA },
        body: sizedStream(1024 * 1024 + 1),
    }))
    test('webdav.stale lock on missing resource is pruned', async () => {
        const name = `wd-stale-lock-${randomId(6)}%20file.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${pathEncode(name)}`
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await webdavLock(uri)()
            // simulate external removal while client forgot to unlock: stale lock must not force 423 forever
            await rmAny(destPath)
            await req(uri, 404, { method: 'DELETE', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
            await req(uri, 404, { method: 'DELETE', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.delete challenges unauthenticated clients', async () => {
        const name = `wd-delete-auth-${randomId(6)}.txt`
        const path = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `${UPLOAD_ROOT}${name}`
        await writeFile(path, 'test')
        try {
            await req(uri, { status: 401, cb: (_data, res) =>
                res.headers?.['www-authenticate'] === BASIC_AUTHENTICATE_HEADER,
            }, { method: 'DELETE', headers: { 'user-agent': WEBDAV_UA }, jar: {} })()
            assert.ok(existsSync(path))
            await req(uri, 200, { method: 'DELETE', headers: { 'user-agent': WEBDAV_UA }, auth, jar: {} })()
            assert.ok(!existsSync(path))
        }
        finally {
            await rmAny(path)
        }
    })
    test('webdav.delete success clears lock for same path', async () => {
        const name = `wd-delete-clears-lock-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        let destPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            if (!token)
                throw "missing lock token"
            await req(uri, 200, { method: 'DELETE', auth, jar, headers: { If: `(<${token}>)`, 'user-agent': WEBDAV_UA } })()
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test2')()
            await req(uri, 200, { method: 'DELETE', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.move success clears lock state', async () => {
        const name = `wd-move-clears-lock-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const renamedName = `WD-Move-Renamed-${randomId(6)}.TXT`
        const renamed = `${UPLOAD_ROOT}${process.platform === 'linux' ? UPLOAD_DIR : UPLOAD_DIR.toUpperCase()}/${renamedName}`
        let destPath = ''
        let renamedPath = ''
        let token = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await webdavLock(uri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            if (!token)
                throw "missing lock token"
            await req(uri, 201, {
                method: 'MOVE',
                auth,
                jar,
                headers: {
                    destination: BASE_URL + renamed,
                    overwrite: 'F',
                    If: `(<${token}>)`,
                    'user-agent': WEBDAV_UA,
                },
            })()
            renamedPath = uploadUriToPath(renamed)
            if (!(await readdir(dirname(renamedPath))).includes(renamedName))
                throw Error('WebDAV MOVE changed the destination filename case')
            await req(renamed, 200, { method: 'DELETE', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test2')()
            await req(uri, 200, { method: 'DELETE', auth, jar, headers: { 'user-agent': WEBDAV_UA } })()
        }
        finally {
            await rmAny(renamedPath)
            await rmAny(destPath)
        }
    })
    test('webdav.move checks lock on actual cross-directory target', async () => {
        const name = `wd-move-target-lock-${randomId(6)}.txt`
        const sourceUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const targetUri = `${UPLOAD_ROOT}${name}`
        const destination = `${BASE_URL}${UPLOAD_ROOT}ignored-${randomId(6)}.txt`
        let sourcePath = ''
        let targetPath = ''
        let token = ''
        try {
            sourcePath = await webdavUpload(sourceUri, x => x?.uri === sourceUri, 'source')()
            targetPath = await webdavUpload(targetUri, x => x?.uri === targetUri, 'target')()
            await webdavLock(targetUri, (_data, res) => token = res.headers?.[TOKEN_HEADER] || '')()
            if (!token)
                throw "missing lock token"
            await req(sourceUri, 423, {
                method: 'MOVE',
                auth,
                jar,
                headers: {
                    destination,
                    overwrite: 'T',
                    'user-agent': WEBDAV_UA,
                },
            })()
            if (readFileSync(sourcePath, 'utf8') !== 'source')
                throw "source file was moved"
            if (readFileSync(targetPath, 'utf8') !== 'target')
                throw "locked target was overwritten"
        }
        finally {
            if (token)
                await webdavUnlock(targetUri, token)().catch(() => {})
            await rmAny(sourcePath)
            await rmAny(targetPath)
        }
    })
    test('webdav.move requires the displayed parent name', async () => {
        const id = randomId(6)
        const nodeName = `wd-move-parent-${id}`
        const physicalDir = `private-${id}`
        const displayDir = `public-${id}`
        const oldName = `old-${id}.txt`
        const newName = `new-${id}.txt`
        const caseDirName = `Case-${id}`
        const root = resolve(UPLOAD_DISK_ROOT, nodeName)
        const dir = resolve(root, physicalDir)
        const caseDir = resolve(root, caseDirName)
        const oldPath = resolve(dir, oldName)
        const newPath = resolve(dir, newName)
        const sourceUri = `/${nodeName}/${displayDir}/${oldName}`
        const destination = `${BASE_URL}/${nodeName}/${physicalDir}/${newName}`
        const adminReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await mkdir(caseDir, { recursive: true })
        await writeFile(oldPath, 'source')
        try {
            await reqApi('add_vfs', {
                source: root, name: nodeName, can_delete: true, can_upload: true,
                rename: { [physicalDir]: displayDir },
            }, 200, adminReq)()
            await req(sourceUri, 404, {
                method: 'MOVE', auth, jar,
                headers: { destination, overwrite: 'F', 'user-agent': WEBDAV_UA },
            })()
            if (!existsSync(oldPath) || existsSync(newPath))
                throw Error('MOVE accepted the original parent name')
            await req(sourceUri, 201, {
                method: 'MOVE', auth, jar,
                headers: { destination: `${BASE_URL}/${nodeName}/${displayDir}/${newName}`, overwrite: 'F', 'user-agent': WEBDAV_UA },
            })()
            if (existsSync(oldPath) || readFileSync(newPath, 'utf8') !== 'source')
                throw Error('MOVE treated aliases of one parent as different folders')
            if (process.platform !== 'linux') {
                const caseOld = resolve(caseDir, oldName)
                const caseNew = resolve(caseDir, newName)
                await writeFile(caseOld, 'source')
                await req(`/${nodeName}/${caseDirName}/${oldName}`, 201, {
                    method: 'MOVE', auth, jar,
                    headers: {
                        destination: `${BASE_URL}/${nodeName}/${caseDirName.toUpperCase()}/${newName}`,
                        overwrite: 'F', 'user-agent': WEBDAV_UA,
                    },
                })()
                if (existsSync(caseOld) || readFileSync(caseNew, 'utf8') !== 'source')
                    throw Error('MOVE treated casing variants of one parent as different folders')
            }
        }
        finally {
            await reqApi('del_vfs', { uris: [`/${nodeName}/`] }, 200, adminReq)().catch(() => {})
            await rmAny(root)
        }
    })
    test('webdav.move rename decodes escaped segment chars', async () => {
        for (const marker of [',', '#', '%']) {
            const name = `wd-move-${randomId(6)}.txt`
            const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
            const renamedName = name.replace('.txt', `${marker}renamed.txt`)
            const renamed = `${UPLOAD_ROOT}${UPLOAD_DIR}/${pathEncode(renamedName)}`
            const destination = `${UPLOAD_ROOT}${UPLOAD_DIR}/${encodeURIComponent(renamedName)}`
            let destPath = ''
            try {
                destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
                await req(uri, 201, {
                    method: 'MOVE',
                    auth,
                    jar,
                    headers: {
                        destination: BASE_URL + destination,
                        overwrite: 'F',
                        'user-agent': WEBDAV_UA,
                    },
                })()
                await req(uri, 404)()
                await req(renamed, 200, { auth })()
            }
            finally {
                await rmAny(uploadUriToPath(uri))
                await rmAny(uploadUriToPath(renamed))
                await rmAny(destPath)
            }
        }
    })
    test('webdav.move rename cannot traverse out of root', async () => {
        const name = `wd-move-trav-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const escapedName = `wd-escaped-${randomId(6)}.txt`
        const traversal = `../../${escapedName}` // climbs above the upload node's source
        // encode as a single path segment so dirname(dest) still matches dirname(path) and we hit the rename branch
        const destination = `${BASE_URL}${UPLOAD_ROOT}${UPLOAD_DIR}/${encodeURIComponent(traversal)}`
        const escapedDiskPath = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, traversal)
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await req(uri, 400, { method: 'MOVE', auth, jar, headers: { destination, overwrite: 'F', 'user-agent': WEBDAV_UA } })()
            if (await access(escapedDiskPath).then(() => true, () => false))
                throw "file escaped the VFS root"
            await req(uri, 200, { auth })() // source must still be there, untouched
        }
        finally {
            await rmAny(escapedDiskPath)
            await rmAny(destPath)
        }
    })
    test('webdav.proppatch accepts dead properties as no-op', async () => {
        const name = `wd-proppatch-${randomId(6)}.txt`
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        let destPath = ''
        try {
            destPath = await webdavUpload(uri, x => x?.uri === uri, 'test')()
            await req(uri, data => data.includes(`<D:href>${uri}</D:href>`) && !data.includes(`<D:href>${uri}/</D:href>`), {
                method: 'PROPFIND',
                auth,
                jar,
                headers: { depth: '0', 'user-agent': WEBDAV_UA },
            })()
            await req(uri, (data, res) => {
                if (res.statusCode !== 207)
                    throw `expected 207, got ${res.statusCode}`
                if (XMLValidator.validate(data) !== true)
                    throw "invalid XML"
                if (!/<D:Win32LastModifiedTime\/>[\s\S]*HTTP\/1\.1 200 OK/.test(data))
                    throw "missing no-op success for Windows property"
                if (!/<D:getlastmodified\/>[\s\S]*HTTP\/1\.1 403 Forbidden/.test(data))
                    throw "missing forbidden status for protected live property"
            }, {
                method: 'PROPPATCH',
                auth,
                jar,
                headers: {
                    'content-type': 'text/xml',
                    'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY),
                    'user-agent': WEBDAV_UA,
                },
                body: WEBDAV_PROPPATCH_BODY,
            })()
            if (Math.abs(statSync(destPath).mtimeMs - Date.parse('Mon, 04 May 2026 10:00:00 GMT')) > 1000)
                throw "mtime was not updated"
        }
        finally {
            await rmAny(destPath)
        }
    })
    test('webdav.proppatch preserves hexadecimal directory attributes', { skip: process.platform !== 'win32' }, async () => {
        const uri = `${UPLOAD_ROOT}wd-attributes-${randomId(6)}`
        const body = `<D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:">
            <D:set><D:prop><Z:Win32FileAttributes>00000010</Z:Win32FileAttributes></D:prop></D:set>
        </D:propertyupdate>`
        const headers = { 'user-agent': WEBDAV_UA }
        try {
            await req(uri, 201, { method: 'MKCOL', auth, jar, headers })()
            await req(uri, (data, res) => res.statusCode === 207 && /HTTP\/1\.1 200 OK/.test(data), {
                method: 'PROPPATCH', auth, jar,
                headers: { ...headers, 'content-type': 'text/xml', 'content-length': Buffer.byteLength(body) },
                body,
            })()
            await req(uri, 207, { method: 'PROPFIND', auth, jar, headers: { ...headers, depth: '0' } })()
            const fileUri = `${uri}/test.txt`
            await webdavUpload(fileUri, x => x?.uri === fileUri, 'roundtrip')()
            await req(fileUri, data => data === 'roundtrip', { auth, jar, headers })()
        }
        finally {
            await rmAny(uploadUriToPath(uri))
        }
    })
    test('webdav.proppatch requires upload permission for timestamp changes', req('/f1/f2/alfa.txt', data =>
        /<D:Win32LastModifiedTime\/>[\s\S]*HTTP\/1\.1 403 Forbidden/.test(data), {
        method: 'PROPPATCH',
        auth,
        jar,
        headers: {
            'content-type': 'text/xml',
            'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY),
            'user-agent': WEBDAV_UA,
        },
        body: WEBDAV_PROPPATCH_BODY,
    }))
    test('webdav.proppatch rejects timestamp changes on virtual nodes', req('/renameChild/orderTest/', data =>
        /<D:Win32LastModifiedTime\/>[\s\S]*HTTP\/1\.1 403 Forbidden/.test(data), {
        method: 'PROPPATCH',
        auth,
        jar,
        headers: {
            'content-type': 'text/xml',
            'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY),
            'user-agent': WEBDAV_UA,
        },
        body: WEBDAV_PROPPATCH_BODY,
    }))
    test('webdav.proppatch metadata grace is bound to recent upload', async () => {
        const staleName = `wd-proppatch-stale-${randomId(6)}.txt`
        const freshName = `wd-proppatch-fresh-${randomId(6)}.txt`
        const staleUri = `${CANT_OVERWRITE_URI}${staleName}`
        const freshUri = `${CANT_OVERWRITE_URI}${freshName}`
        const dir = await ensureCantOverwriteDir()
        const stalePath = resolve(dir, staleName)
        let freshPath = ''
        try {
            await writeFile(stalePath, 'stale')
            await req(staleUri, data => /<D:Win32LastModifiedTime\/>[\s\S]*HTTP\/1\.1 403 Forbidden/.test(data), {
                method: 'PROPPATCH',
                auth,
                jar,
                headers: {
                    'content-type': 'text/xml',
                    'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY),
                    'user-agent': WEBDAV_UA,
                },
                body: WEBDAV_PROPPATCH_BODY,
            })()
            const uploadUri = process.platform === 'linux' ? freshUri : `${CANT_OVERWRITE_URI}${freshName.toUpperCase()}`
            freshPath = await webdavUpload(uploadUri, x => x?.uri === uploadUri, 'fresh')()
            await req(freshUri, data => /<D:Win32LastModifiedTime\/>[\s\S]*HTTP\/1\.1 200 OK/.test(data), {
                method: 'PROPPATCH',
                auth,
                jar,
                headers: {
                    'content-type': 'text/xml',
                    'content-length': Buffer.byteLength(WEBDAV_PROPPATCH_BODY),
                    'user-agent': WEBDAV_UA,
                },
                body: WEBDAV_PROPPATCH_BODY,
            })()
        }
        finally {
            await rmAny(stalePath)
            await rmAny(freshPath)
        }
    })
    test('webdav.escaping', req('/f1/hidden', data => XMLValidator.validate(data) === true, { method: 'PROPFIND', auth, jar: {}, headers: { depth: '1' } }))

    function webdavUpload(uri: string, tester: Tester, body: string, userAgent=WEBDAV_UA) {
        return () => req(uri, tester, {
            method: 'PUT',
            auth,
            jar,
            headers: {
                'content-length': Buffer.byteLength(body),
                'user-agent': userAgent,
            },
            body,
        })().then(res => uploadUriToPath(res?.uri || uri))
    }

    function webdavLock(uri: string, tester: Tester=200, body=WEBDAV_LOCK_BODY, headers?: Record<string, string>) {
        return req(uri, tester, {
            method: 'LOCK',
            auth,
            jar,
            headers: {
                'content-type': 'text/xml',
                'content-length': Buffer.byteLength(body),
                'user-agent': WEBDAV_UA,
                ...headers,
            },
            body,
        })
    }

    function webdavUnlock(uri: string, token: string, tester: Tester=204) {
        return req(uri, tester, {
            method: 'UNLOCK',
            auth,
            jar,
            headers: {
                'user-agent': WEBDAV_UA,
                [TOKEN_HEADER]: `<${token}>`,
            },
        })
    }

})

// do this before login, or max_dl.accounts config will override max_dl
describe('limits', () => {
    const fn = ROOT + 'big'
    const fnLimited = ROOT + 'big-limited'
    before(() => Promise.all([fn, fnLimited].map(x => writeFile(x, sizedStream(DOWNLOAD_SIZE)))))
    test('max_dl', () => testMaxDl('/' + fn, 1, 2, { jar: {} }))
    test('max_dl.zip', () => testMaxDl('/tests/?get=zip&list=big', 1, 2, { jar: {} }))
    test('declared GUI assets inherit the download-limit exemption and can override it', async () => {
        const name = `gui-assets-${randomId(6)}`
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_vfs', {
                name, source: resolve(ROOT), gui_asset: true,
                children: [{ name: 'limited', source: resolve(fnLimited), gui_asset: false }],
            }, 200, adminReq)()
            await testMaxDl(`/${name}/big`, 3, 0, { jar: {} })
            await testMaxDl(`/${name}/limited`, 1, 2, { jar: {} })
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
        }
    })
    test('GUI asset masks are exposed to Admin and override inheritance', async () => {
        const name = `gui-mask-${randomId(6)}`
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_vfs', {
                name, source: resolve(ROOT), gui_asset: true,
                masks: { big: { gui_asset: false } },
                children: [{ source: resolve(fn) }],
            }, 200, adminReq)()
            await testMaxDl(`/${name}/big`, 1, 2, { jar: {} })
            await reqApi('get_vfs', {}, res => {
                const parent = _.find(res?.root?.children, { name })
                const child = _.find(parent?.children, { name: 'big' })
                throwIf(child?.byMasks?.gui_asset === false ? '' : 'GUI asset mask not exposed')
            }, adminReq)()
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
        }
    })
    test('HEAD detects a full download limit while HFS assets remain accessible', async () => {
        const id = 'list-uploader'
        const adminReq = { auth, jar: {} }
        const uri = '/' + fnLimited
        await reqApi('start_plugin', { id }, 200, adminReq)()
        const download = await httpStream(BASE_URL + uri, { jar: {} })
        try {
            await req(uri, (_data, response) => {
                if (response.statusCode !== 429 || response.headers['retry-after'] !== '60')
                    throw Error('HEAD did not report the occupied download slot')
            }, { method: 'HEAD', jar: {}, headers: { 'cache-control': 'no-cache' } })()
            await req(`/~/plugins/${id}/main.js`, 200, { jar: {} })()
        }
        finally {
            download.destroy()
            await reqApi('stop_plugin', { id }, 200, adminReq)()
        }
        if (!await waitFor(() => req(uri, 200, { method: 'HEAD', jar: {} })().then(() => true, () => false)))
            throw Error('HEAD did not observe the released slot')
    })
    for (const key of ['max_downloads', 'max_downloads_per_ip', 'max_downloads_per_account'])
    test(`${key} includes shared previews regardless of request headers`, async () => {
        const adminReq = { auth, jar: {} }
        const values = { max_downloads: 0, max_downloads_per_ip: 0, max_downloads_per_account: 0 }
        const old = await reqApi('get_config', { only: Object.keys(values) }, 200, adminReq)()
        const name = `preview-limit-${randomId(6)}`
        try {
            await reqApi('add_vfs', { name, source: resolve(fn), mime: 'image/png' }, 200, adminReq)()
            await reqApi('set_config', { values: { ...values, [key]: 1 } }, 200, adminReq)()
            for (const headers of [{ referer: BASE_URL + '/' }, { referer: BASE_URL + '/', 'sec-fetch-dest': 'image' }])
                await testMaxDl('/' + name, 1, 2, {
                    jar: {}, headers, ...(key === 'max_downloads_per_account' ? { auth } : {}),
                })
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
        }
    })
    test('max_dl includes shared default HTML pages', async () => {
        const name = `website-limit-${randomId(6)}`
        const source = resolve(__dirname, 'tmp', name)
        const adminReq = { auth, jar: {} }
        await mkdir(source, { recursive: true })
        await writeFile(join(source, 'index.html'), sizedStream(DOWNLOAD_SIZE))
        try {
            await reqApi('add_vfs', { name, source, default: 'index.html' }, 200, adminReq)()
            await testMaxDl('/' + name + '/', 1, 2, { jar: {} })
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
            await rmAny(source)
        }
    })
    test('default document can override its GUI asset folder', async () => {
        const name = `gui-website-${randomId(6)}`
        const source = resolve(__dirname, 'tmp', name)
        const index = join(source, 'index.html')
        const adminReq = { auth, jar: {} }
        await mkdir(source, { recursive: true })
        await writeFile(index, sizedStream(DOWNLOAD_SIZE))
        try {
            await reqApi('add_vfs', {
                name, source, default: 'index.html', gui_asset: true,
                children: [{ source: index, gui_asset: false }],
            }, 200, adminReq)()
            await testMaxDl('/' + name + '/', 1, 2, { jar: {} })
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
            await rmAny(source)
        }
    })
    test('aborted request before stat does not consume a download slot', async () => {
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = () => {
            const fs = require('fs')
            const originalStat = fs.stat
            let waiting = false
            fs.stat = function(...args) {
                if (!waiting && require('path').basename(String(args[0])) === 'big') {
                    waiting = true
                    return setTimeout(() => originalStat(...args), 200)
                }
                return originalStat(...args)
            }
            exports.customRest = { download_stat_state: () => ({ waiting }) }
            return () => { fs.stat = originalStat }
        }`
        let first: ReturnType<typeof httpRequest> | undefined
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            const ready = await waitFor(async () => {
                try {
                    const x = await reqApi('_download_stat_state', {}, x => typeof x?.waiting === 'boolean', adminReq)()
                    return x.waiting === false
                }
                catch {}
            }, { interval: 50, timeout: 3000 })
            if (!ready)
                throw Error('stat-delay probe did not start')
            first = httpRequest(BASE_URL + '/tests/big').on('error', () => {})
            first.end()
            const waiting = await waitFor(async () =>
                reqApi('_download_stat_state', {}, x => typeof x?.waiting === 'boolean', adminReq)()
                    .then(x => x.waiting, () => false), { interval: 50, timeout: 3000 })
            if (!waiting)
                throw Error('download did not reach delayed stat')
            first.destroy()
            await wait(250)
            await req('/tests/big', 200, { jar: {} })()
        }
        finally {
            first?.destroy()
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
        }
    })
    after(() => Promise.all([fn, fnLimited].map(x => rm(x))))
})

describe('sessions', () => {
    test('pending SRP logins keep the account stamp out of the cookie', async () => {
        for (const user of [username, `missing-${randomId(6)}`]) {
            const jar = {}
            await reqApi('loginSrp1', { username: user }, 200, { jar })()
            const session = readSessionCookie(jar)
            assert.equal(session.loggingIn.username, user)
            assert.ok(!('stamp' in session.loggingIn))
            assert.ok(!('stamp' in session))
        }
    })
    test('SRP decoy salts match default dimensions without changing stored salts', async () => {
        const user = `salt-known-${randomId(6)}`.toLowerCase()
        const missing = `salt-missing-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            const realSalt = await getSalt(user)
            const fakeSalt = await getSalt(missing)
            for (const salt of [realSalt, fakeSalt]) {
                // bigint serialization drops leading zeroes, so allow the normal range of a 128-byte random salt
                assert.ok(BigInt(salt) > 2n ** 256n && BigInt(salt) < 2n ** 1024n)
            }
            assert.equal(await getSalt(missing), fakeSalt)
            assert.equal(await getSalt(missing.toUpperCase()), fakeSalt)
            assert.notEqual(await getSalt(missing + '-other'), fakeSalt)
            assert.equal((await logIn()).username, user)

            const imported = await srp.createVerifierAndSalt(srp6aNimbusRoutines, user, pass, 32)
            await reqApi('change_srp', { username: user, salt: String(imported.s), verifier: String(imported.v) },
                200, adminReq)()
            assert.equal(await getSalt(user), String(imported.s))
            assert.equal((await logIn()).username, user)
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)()
        }

        async function getSalt(username: string): Promise<string> {
            return (await reqApi('loginSrp1', { username }, 200, { jar: {} })()).salt
        }

        function logIn() {
            const jar = {}
            return srpClientSequence(srp, user, pass, (cmd, params) => reqApi(cmd, params, 200, { jar })())
        }
    })
    test('basic form rejects tokens from another session and inactive accounts', async () => {
        const adminReq = { auth, jar: {} }
        const user = `basic-rejected-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const firstJar = {}, secondJar = {}
        const firstToken = await formToken(firstJar)
        const secondToken = await formToken(secondJar)
        assert.notEqual(firstToken, secondToken)
        await submit(firstJar, secondToken, username, password, 403)
        await reqApi('refresh_session', {}, x => x.username === '', { jar: firstJar })()
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            for (const changes of [{ disabled: true }, { expire: new Date(0).toISOString() }, { allow_net: '192.0.2.1' }]) {
                await reqApi('set_account', { username: user, changes: { disabled: false, expire: null, allow_net: '', ...changes } }, 200, adminReq)()
                const jar = {}
                await submit(jar, await formToken(jar), user, pass, 401)
                await reqApi('refresh_session', {}, x => x.username === '', { jar })()
            }
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)()
        }

        async function formToken(jar: NonNullable<XRequestOptions['jar']>) {
            let token = ''
            await req('/?get=login', { status: 200, cb(body) {
                token = /name="csrf" value="([^"]+)"/.exec(String(body))?.[1] || ''
                assert.ok(token)
            } }, { jar })()
            return token
        }

        function submit(jar: NonNullable<XRequestOptions['jar']>, csrf: string, username: string, password: string, status: number) {
            return req('/?get=login', status, {
                jar, method: 'POST', noRedirect: true,
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ username, password, csrf }).toString(),
            })()
        }
    })
    test('finalizingLogin veto preserves messages and session identity', async () => {
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => {
            const { app } = api.require('./index')
            let errors = 0
            function onError() { errors++ }
            app.on('error', onError)
            api.events.on('finalizingLogin', () => '')
            api.events.on('finalizingLogin', async ({ username, inputs, via }, event) => {
                if (username !== username.toLowerCase()) return 'non-canonical username'
                if (inputs.expectedVia && via !== inputs.expectedVia) return 'wrong login origin'
                if (inputs.veto === 'message') return 'invalid OTP'
                if (inputs.veto === 'empty') return ''
                if (inputs.veto === 'prevent') event.preventDefault()
                if (inputs.veto === 'stop') return api.events.stop
            })
            exports.customRest = { veto_ready: () => ({ ready: true, errors }) }
            return () => app.off('error', onError)
        }`
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            const ready = await waitFor(() => reqApi('_veto_ready', {}, x => x?.ready, adminReq)()
                .catch(() => false), { interval: 50, timeout: 3000 })
            if (!ready) throw Error('login veto plugin did not start')
            for (const veto of ['message', 'prevent', 'stop']) {
                const jar = {}
                await reqApi('login', { username, password, veto },
                    { status: 401, re: veto === 'message' ? /^invalid OTP$/ : /^Login denied$/ }, { jar })()
                await reqApi('refresh_session', {}, x => x?.username === '', { jar })()
                let csrf = ''
                await req('/?get=login', { status: 200, cb(body) {
                    csrf = /name="csrf" value="([^"]+)"/.exec(String(body))?.[1] || ''
                    assert.ok(csrf)
                } }, { jar })()
                await req('/?get=login&veto=' + veto, { status: 401, re: /name="password"/ }, {
                    jar, method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ username, password, csrf }).toString(),
                })()
                await reqApi('refresh_session', {}, x => x?.username === '', { jar })()
            }
            await reqApi('login', { username, password, expectedVia: 'body' }, 200, { jar: {} })()
            await req(API + 'login?' + new URLSearchParams({ username, password, expectedVia: 'url' }),
                200, { jar: {}, headers: { 'x-hfs-anti-csrf': '1' } })()
            const emptyJar = {}
            await reqApi('login', { username, password, veto: 'empty' }, 200, { jar: emptyJar })()
            await reqApi('refresh_session', {}, x => x?.username === username, { jar: emptyJar })()
            const jar = {}
            await srpClientSequence(srp, username.toUpperCase(), password, (cmd, params) =>
                reqApi(cmd, params, 200, { jar })())
            await reqApi('login', { username, password, veto: 'message' }, 401, { jar })()
            await reqApi('refresh_session', {}, x => x?.username === username, { jar })()
            const srpJar = {}
            const { salt, pubKey } = await reqApi('loginSrp1', { username }, 200, { jar: srpJar })()
            const client = await srpClientPart(srp, username, password, salt, pubKey)
            await reqApi('loginSrp2', { pubKey: String(client.A), proof: String(client.M1), veto: 'message' },
                { status: 401, re: /^invalid OTP$/ }, { jar: srpJar })()
            await reqApi('refresh_session', {}, x => x?.username === '', { jar: srpJar })()
            await req('/for-admins/?veto=message', { status: 401, re: /^invalid OTP$/ }, { auth, jar: {} })()
            await req('/for-admins/?veto=message', { status: 401, re: /^invalid OTP$/ },
                { auth, jar: {}, method: 'PROPFIND' })()
            await req('/for-admins/?login=' + auth + '&veto=message',
                { status: 401, re: /^invalid OTP$/ }, { jar: {}, noRedirect: true })()
            await reqApi('_veto_ready', {}, x => x?.errors === 0, adminReq)()
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)()
        }
    })
    test('password changes during finalizingLogin cannot mint a new session', async () => {
        const user = `revoked-login-${randomId(6)}`.toLowerCase()
        let pass = randomId(12)
        const adminReq = { auth, jar: {} }
        const oldConfig = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => {
            let release, waiting = false
            api.events.on('finalizingLogin', ({ username }) => {
                if (username !== ${JSON.stringify(user)}) return
                waiting = true
                return new Promise(resolve => { release = resolve })
            })
            exports.customRest = { session_gate: ({ resume }) => {
                if (resume) { release?.(); waiting = false }
                return { ready: true, waiting }
            } }
            return () => release?.()
        }`
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            if (!await waitFor(() => reqApi('_session_gate', {}, x => x?.ready, adminReq)().catch(() => false),
                { interval: 50, timeout: 3000 })) throw Error('session gate did not start')
            for (const via of ['body', 'srp']) {
                const jar = {}
                let endpoint = 'login'
                let body: object = { username: user, password: pass }
                if (via === 'srp') {
                    const { salt, pubKey } = await reqApi('loginSrp1', { username: user }, 200, { jar })()
                    const client = await srpClientPart(srp, user, pass, salt, pubKey)
                    endpoint = 'loginSrp2'
                    body = { pubKey: String(client.A), proof: String(client.M1) }
                }
                const pending = httpWithBody(BASE_URL + API + endpoint, {
                    body: JSON.stringify(body), headers: { 'x-hfs-anti-csrf': '1' }, jar, httpThrow: false,
                })
                try {
                    if (!await waitFor(() => reqApi('_session_gate', {}, 200, adminReq)().then(x => x.waiting),
                        { interval: 50, timeout: 3000 })) throw Error('login did not reach session gate')
                    pass = randomId(12)
                    await reqApi('set_account', { username: user, changes: { password: pass } }, 200, adminReq)()
                }
                finally {
                    await reqApi('_session_gate', { resume: true }, 200, adminReq)()
                }
                if ((await pending).statusCode !== 401) throw Error('revoked login minted a fresh session')
                await reqApi('refresh_session', {}, x => !x.username, { jar })()
            }
        }
        finally {
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('login API rejects accounts that cannot log in', async () => {
        const adminReq = { auth, jar: {} }
        for (const changes of [{ disabled: true }, { expire: new Date(0).toISOString() }, { allow_net: '192.0.2.1' }]) {
            const user = `rejected-login-${randomId(6)}`.toLowerCase()
            const pass = randomId(12)
            try {
                await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
                await reqApi('login', { username: user, password: pass }, res => res.username === user, { jar: {} })()
                await reqApi('set_account', { username: user, changes }, 200, adminReq)()
                // the answer must not tell whether the password was right
                const answers: string[] = []
                for (const attempt of [pass, pass + 'x'])
                    await reqApi('login', { username: user, password: attempt }, { status: 401, cb: data => { answers.push(String(data)) } }, { jar: {} })()
                assert.equal(answers[0], answers[1])
            }
            finally {
                await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
            }
        }
    })
    test('of_disabled.cantLogin', () => login('of_disabled').then(() => { throw "in" }, () => {}))
    test('rejected HTTP credentials leave a fresh anonymous session', async () => {
        const adminReq = { auth, jar: {} }
        for (const changes of [{ disabled: true }, { expire: new Date(0).toISOString() }, { allow_net: '192.0.2.1' }]) {
            const user = `rejected-http-${randomId(6)}`.toLowerCase()
            const pass = randomId(12)
            const userAuth = `${user}:${pass}`
            const userJar: NonNullable<XRequestOptions['jar']> = {}
            try {
                await reqApi('add_account', { username: user, password: pass, admin: true }, 200, adminReq)()
                await reqApi('refresh_session', {}, res => res.username === user && res.isAdmin, { auth: userAuth, jar: userJar })()
                const oldId = sessionId(userJar)
                const staleJar = _.cloneDeep(userJar)
                await reqApi('set_account', { username: user, changes }, 200, adminReq)()
                for (const jar of [userJar, {}]) {
                    await reqApi('refresh_session', {}, { status: 200, cb(res) {
                        assert.equal(res.username, '')
                        assert.ok(!res.isAdmin)
                    } }, { auth: userAuth, jar })()
                    assert.notEqual(sessionId(jar), oldId)
                    await reqApi('get_config', {}, 401, { jar })()
                    await reqApi('refresh_session', {}, res => res.username === '', { jar })()
                }
                await reqApi('refresh_session', {}, res => res.username === '', { jar: staleJar })()
                await reqApi('get_config', {}, 401, { jar: staleJar })()
            }
            finally {
                await reqApi('del_account', { username: user }, 200, adminReq)()
            }
        }

        function sessionId(jar: NonNullable<XRequestOptions['jar']>) {
            const { sessionId } = readSessionCookie(jar)
            assert.ok(sessionId)
            return sessionId
        }
    })
    test('allow_net.canLogin', () => login(username))
    test('allow_net.cantLogin', () => {
        defaultBaseUrl = BASE_URL_127 // 127.0.0.1 is not allowed for this account
        return login(username).then(() => { throw "in" }, () => {})
            .finally(() => defaultBaseUrl = BASE_URL)
    })
    test('allow_net.cantLogin.url', reqList('protected', 401, {}, { baseUrl: BASE_URL_127, auth }))
    test('httpStream.jar isolates host cookies', async () => {
        const jar = {}
        await reqApi('loginSrp1', { username }, res => Boolean(res?.salt && res?.pubKey), { jar })()
        await reqApi('loginSrp2', { pubKey: '1', proof: '1' }, 409, { baseUrl: BASE_URL_127, jar })()
        await reqApi('loginSrp2', { pubKey: '1', proof: '1' }, 401, { jar })()
    })
    test('allow_net.recovers after restriction is removed', async () => {
        const user = `allow-net-${randomId(6)}`.toLowerCase()
        const pwd = `pw-${randomId(8)}`
        const userAuth = `${user}:${pwd}`
        const userJar = {}
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, overwrite: true, password: pwd }, res => res?.username === user, adminReq)()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: userJar, auth: userAuth })()
            await reqApi('set_account', { username: user, changes: { allow_net: '127.0.0.1' } }, 200, adminReq)() // block
            await reqApi('refresh_session', {}, res => !res?.username, { jar: userJar })() // kicked out
            await reqApi('set_account', { username: user, changes: { allow_net: '' } }, 200, adminReq)() // re-enable
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: userJar, auth: userAuth })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('allow_net follows account switch', async () => {
        const u = `allow-net-switch-${randomId(6)}`.toLowerCase()
        const p = `pw-${randomId(8)}`
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: u, password: p, allow_net: '192.0.2.1' },
                res => res?.username === u, adminReq)()
            const jar = {}
            // establish a session before presenting credentials for another account
            await reqApi('refresh_session', {}, res => res?.username === username, { auth, jar })()
            await reqApi('refresh_session', {}, res => res?.username === username, { jar })()
            await reqApi('refresh_session', {}, res => {
                if (res?.username)
                    throw Error(`account switch bypassed allow_net as ${res.username}`)
            }, { auth: `${u}:${p}`, jar })()
        }
        finally {
            await reqApi('del_account', { username: u }, 200, adminReq)().catch(() => {})
        }
    })
    test('inactive group inheritance excludes stale privileges', async () => {
        const suffix = randomId(6).toLowerCase()
        const activeGroup = `active-${suffix}`
        const disabledGroup = `disabled-${suffix}`
        const inactiveAdmin = `inactive-admin-${suffix}`
        const expiredGroup = `expired-${suffix}`
        const user = `member-${suffix}`
        const pass = `pw-${randomId(8)}`
        const folder = `inactive-group-${suffix}`
        const dir = resolve(UPLOAD_DISK_ROOT, folder)
        const adminReq = { auth, jar: {} }
        const userJar = {}
        await mkdir(dir, { recursive: true })
        try {
            await reqApi('add_account', { username: activeGroup }, 200, adminReq)()
            await reqApi('add_account', { username: disabledGroup, disabled: true }, 200, adminReq)()
            await reqApi('add_account', { username: inactiveAdmin, admin: true, belongs: [disabledGroup] }, 200, adminReq)()
            await reqApi('add_account', { username: expiredGroup, expire: new Date(0) }, 200, adminReq)()
            await reqApi('add_account', {
                username: user,
                password: pass,
                belongs: [activeGroup, inactiveAdmin, expiredGroup],
            }, 200, adminReq)()
            await reqApi('add_vfs', {
                source: `../tmp/${folder}`,
                name: folder,
                can_read: [expiredGroup],
                can_list: 'can_read',
            }, 200, adminReq)()

            let expanded: string[] = []
            let adminStatus = 0
            let vfsStatus = 0
            await reqApi('refresh_session', {}, data => { expanded = data.expandedUsername }, { auth: `${user}:${pass}`, jar: userJar })()
            await reqApi('get_accounts', {}, (_data, res) => { adminStatus = res.statusCode }, { jar: userJar })()
            await reqList(`/${folder}/`, (_data, res) => { vfsStatus = res.statusCode }, {}, { jar: userJar })()
            const stale = [inactiveAdmin, expiredGroup, disabledGroup].filter(x => expanded.includes(x))
            if (adminStatus !== 401 || vfsStatus !== 401 || stale.length)
                throw Error(`inactive groups still effective: admin=${adminStatus}, vfs=${vfsStatus}, expanded=${stale}`)

            await reqApi('set_vfs', {
                uri: `/${folder}`,
                props: { can_read: [activeGroup], can_list: 'can_read' },
            }, 200, adminReq)()
            await reqList(`/${folder}/`, 200, {}, { jar: userJar })()
        }
        finally {
            await reqApi('del_vfs', { uris: [`/${folder}`] }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', {
                username: [user, inactiveAdmin, expiredGroup, activeGroup, disabledGroup],
            }, 200, adminReq)().catch(() => {})
            await rm(dir, { recursive: true, force: true })
        }
    })
    test('inactive group inheritance refreshes allow_net', async () => {
        const suffix = randomId(6).toLowerCase()
        const allowedGroup = `allowed-${suffix}`
        const restrictedGroup = `restricted-${suffix}`
        const user = `net-member-${suffix}`
        const pass = `pw-${randomId(8)}`
        const adminReq = { auth, jar: {} }
        const userJar = {}
        try {
            await reqApi('add_account', { username: allowedGroup, allow_net: '::1' }, 200, adminReq)()
            await reqApi('add_account', { username: restrictedGroup, allow_net: '127.0.0.1' }, 200, adminReq)()
            await reqApi('add_account', {
                username: user,
                password: pass,
                belongs: [allowedGroup, restrictedGroup],
            }, 200, adminReq)()
            await reqApi('refresh_session', {}, data => data.username === user, { auth: `${user}:${pass}`, jar: userJar })()
            await reqApi('refresh_session', {}, data => data.username === user, { jar: userJar })()
            await reqApi('set_account', { username: allowedGroup, changes: { disabled: true } }, 200, adminReq)()
            await reqApi('refresh_session', {}, data => {
                if (data.username)
                    throw Error(`inactive allow_net group remained cached for ${data.username}`)
            }, { jar: userJar })()
        }
        finally {
            await reqApi('del_account', {
                username: [user, allowedGroup, restrictedGroup],
            }, 200, adminReq)().catch(() => {})
        }
    })
    test('auto_login_net rejects rebinding hosts but preserves configured addresses and credentials', async () => {
        const user = `auto-host-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['base_url', 'roots', 'proxies'] }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { base_url: '', roots: {}, proxies: 0 } }, 200, adminReq)()
            await reqApi('add_account', { username: user, password: pass, auto_login_net: '::1' }, 200, adminReq)()
            for (const host of ['attacker.example', 'localhost.attacker.example', '127.0.0.1.attacker.example'])
                await check(host, false)
            for (const host of ['localhost', 'LOCALHOST:8081', '127.0.0.1:8081', '[::1]:8081'])
                await check(host, true)
            const loginReq = { jar: {}, headers: { host: 'attacker.example', 'x-hfs-anti-csrf': '1' } }
            await reqApi('refresh_session', {}, res => res?.username === user,
                { ...loginReq, auth: `${user}:${pass}` })()
            await reqApi('refresh_session', {}, res => res?.username === user, loginReq)()
            await reqApi('set_config', { values: { base_url: 'http://hfs.example:8081/files/' } }, 200, adminReq)()
            await check('hfs.example:8081', true)
            await check('hfs.example.attacker.example:8081', false)
            for (const base_url of ['http://hfs.example:80/', 'https://hfs.example:443/', 'http://caffè.example/']) {
                await reqApi('set_config', { values: { base_url } }, 200, adminReq)()
                await check(new URL(base_url).host, true)
            }
            await reqApi('set_config', { values: { base_url: 'http://hfs.example:8081/' } }, 200, adminReq)()
            await reqApi('set_config', { values: { roots: { 'files.example:8081': '', '*.home.example:8081': '/' } } }, 200, adminReq)()
            await check('files.example:8081', true)
            await check('nas.home.example:8081', true)
            await reqApi('refresh_session', {}, res => !res?.username, { jar: {},
                headers: { host: 'attacker.example', 'x-forwarded-host': 'localhost', 'x-hfs-anti-csrf': '1' } })()
            await reqApi('set_config', { values: { proxies: 1 } }, 200, adminReq)()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: {},
                headers: { host: 'localhost', 'x-forwarded-host': 'attacker.example', 'x-hfs-anti-csrf': '1' } })()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: {},
                headers: { host: 'proxy.internal', 'x-forwarded-host': 'hfs.example:8081', 'x-hfs-anti-csrf': '1' } })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
            await reqApi('set_config', { values: previous }, 200, adminReq)().catch(() => {})
        }
        function check(host: string, allowed: boolean) {
            return reqApi('refresh_session', {}, { status: 200, cb: res => allowed ? res?.username === user : !res?.username },
                { jar: {}, headers: { host, 'x-hfs-anti-csrf': '1' } })()
        }
    })
    test('auto_login_net.canLogin', async () => {
        const user = `auto-login-${randomId(6)}`.toLowerCase()
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, overwrite: true, auto_login_net: '::1' }, res => res?.username === user, adminReq)()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: {} })()
            await reqApi('refresh_session', {}, res => !res?.username, { baseUrl: BASE_URL_127, jar: {} })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })
    test('change_srp enforces self/admin permissions', async () => {
        const selfUser = `change-srp-self-${randomId(6)}`.toLowerCase()
        const otherUser = `change-srp-other-${randomId(6)}`.toLowerCase()
        const selfPwd = `pw-${randomId(8)}`
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: selfUser, overwrite: true, password: selfPwd }, res => res?.username === selfUser, adminReq)()
            await reqApi('add_account', { username: otherUser, overwrite: true, password: randomId(8) }, res => res?.username === otherUser, adminReq)()

            const selfChange = await makeSrpChange(selfUser)
            const jar = {}
            await reqApi('change_srp', selfChange, 401, { jar })() // no account
            await reqApi('refresh_session', {}, res => res?.username === selfUser, { jar, auth: `${selfUser}:${selfPwd}` })()
            await reqApi('change_srp', selfChange, 200, { jar })() // my account
            const otherChange = await makeSrpChange(otherUser)
            await reqApi('change_srp', otherChange, 401, { jar })() // another account but no admin
            await reqApi('change_srp', otherChange, 200, adminReq)() // another account and i'm admin
        }
        finally {
            await reqApi('del_account', { username: [selfUser, otherUser] }, 200, adminReq)().catch(() => {})
        }

        async function makeSrpChange(username: string, password=`next-${randomId(8)}`) {
            const res = await srp.createVerifierAndSalt(srp6aNimbusRoutines, username, password)
            return { salt: String(res.s), verifier: String(res.v), username }
        }
    })
    test('account credential changes preserve only the current session and recreation rejects old cookies', async () => {
        const user = `session-lifecycle-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const jar = {}
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            await srpClientSequence(srp, user, pass, (cmd: string, params: any) =>
                reqApi(cmd, params, (_x, res) => res.statusCode < 400, { jar })())
            const otherJar = structuredClone(jar)
            const changed = await makeSrpChange(user)
            await reqApi('change_srp', changed, 200, { jar })()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar })()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: otherJar })()

            const adminChange = await makeSrpChange(user)
            await reqApi('change_srp', adminChange, 200, adminReq)()
            await reqApi('refresh_session', {}, res => !res?.username, { jar })()
            const oldJar = {}
            await srpClientSequence(srp, user, adminChange.password, (cmd: string, params: any) =>
                reqApi(cmd, params, (_x, res) => res.statusCode < 400, { jar: oldJar })())
            await reqApi('del_account', { username: user }, 200, adminReq)()
            await reqApi('add_account', { username: user, password: randomId(12) }, 200, adminReq)()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: oldJar })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }

        async function makeSrpChange(username: string) {
            const password = `next-${randomId(8)}`
            const res = await srp.createVerifierAndSalt(srp6aNimbusRoutines, username, password)
            return { salt: String(res.s), verifier: String(res.v), username, password }
        }
    })
    test('self account updates preserve the current session without reviving cookies on rename', async () => {
        const user = `self-update-${randomId(6)}`.toLowerCase()
        const renamed = user + '-renamed'
        const pass = randomId(12)
        const jar = {}
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, password: pass, admin: true }, 200, adminReq)()
            await reqApi('login', { username: user, password: pass }, 200, { jar })()
            for (const api of ['set_account', 'add_account']) {
                const oldJar = structuredClone(jar)
                const password = randomId(12)
                await reqApi(api, api === 'set_account' ? { username: user, changes: { password } }
                    : { username: user, overwrite: true, password }, 200, { jar })()
                await reqApi('refresh_session', {}, res => res?.username === user, { jar })()
                await reqApi('refresh_session', {}, res => !res?.username, { jar: oldJar })()
            }
            const beforeRename = structuredClone(jar)
            await reqApi('set_account', { username: user, changes: { username: renamed } }, 200, { jar })()
            await reqApi('refresh_session', {}, res => res?.username === renamed, { jar })()
            await reqApi('set_account', { username: renamed, changes: { username: user } }, 200, { jar })()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar })()
            await reqApi('refresh_session', {}, res => !res?.username, { jar: beforeRename })()
        }
        finally {
            await reqApi('del_account', { username: [user, renamed] }, 200, adminReq)().catch(() => {})
        }
    })
    test('password changes invalidate pending SRP logins', async () => {
        const user = `pending-srp-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const jar = {}
        const adminReq = { auth, jar: {} }
        try {
            await reqApi('add_account', { username: user, password: pass }, 200, adminReq)()
            const { salt, pubKey } = await reqApi('loginSrp1', { username: user }, 200, { jar })()
            const client = await srpClientPart(srp, user, pass, salt, pubKey)
            await reqApi('set_account', { username: user, changes: { password: randomId(12) } }, 200, adminReq)()
            await reqApi('loginSrp2', { pubKey: String(client.A), proof: String(client.M1) }, 401, { jar })()
            await reqApi('refresh_session', {}, res => !res?.username, { jar })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
        }
    })

    function readSessionCookie(jar: NonNullable<XRequestOptions['jar']>) {
        const cookie = Object.values(jar)[0]?.hfs_http
        assert.ok(cookie)
        return JSON.parse(Buffer.from(cookie, 'base64').toString())
    }
})

describe('accounts', () => {
    before(() => login(username))
    test('get_accounts', reqApi('get_accounts', {}, ({ list }) => _.find(list, { username }) && _.find(list, { username: 'admins' })))
    const add = 'test-Add'
    test('accounts.add', reqApi('add_account', { username: add, overwrite: true }, res => res?.username === add.toLowerCase()))
    test('accounts.remove', reqApi('del_account', { username: add }, 200))
    test('accounts.remove array', reqApi('del_account', { username: [add] }, x => x.errors[add] === 404))
})

describe('after-login', () => {
    before(() => login(username))
    const trickyChars = '%strange#'
    test('create_folder', reqApi('create_folder', { uri: UPLOAD_ROOT, name: UPLOAD_DIR }, 200))
    test('create_folder.empty name', reqApi('create_folder', { uri: UPLOAD_ROOT, name: '' }, 400))
    test('create_folder.tricky chars', async () => {
        await reqApi('create_folder', { uri: UPLOAD_ROOT, name: trickyChars }, 200)()
        const dest = resolve(UPLOAD_DISK_ROOT, trickyChars)
        await access(dest)
        await rm(dest, { recursive: true })
    })
    test('inherit.perm', reqList('/for-admins/', { inList:['alfa.txt'] }))
    test('inherit.disabled', reqList('/for-disabled/', 401))
    test('rename.to existing folder', async () => {
        const from = 'rename'
        const dest = 'cant-overwrite'
        const baseDir = await ensureCantOverwriteDir()
        const fromPath = resolve(baseDir, from)
        const destPath = resolve(baseDir, dest)
        await writeFile(fromPath, 'from')
        await writeFile(destPath, 'dest')
        try { await reqApi('rename', { uri: CANT_OVERWRITE_URI + from, dest }, 403)() }
        finally {
            await rmAny(baseDir)
        }
    })
    test('rename.hidden destination requires delete ownership', { skip: process.platform === 'win32' }, async () => {
        const id = randomId(6)
        const dir = await ensureCantOverwriteDir()
        const source = `source-${id}.txt`
        const replacement = `replacement-${id}.txt`
        const protectedName = `.protected-${id}`
        const ownedName = `.owned-${id}`
        const protectedContent = 'protected'
        const upload = (name: string, body: string) => reqUpload(CANT_OVERWRITE_URI + name,
            (_data, res) => res.statusCode === 200, body)
        await writeFile(resolve(dir, protectedName), protectedContent)
        try {
            await req(CANT_OVERWRITE_URI + protectedName, 404)()
            await upload(source, 'source')()
            await reqApi('rename', { uri: CANT_OVERWRITE_URI + source, dest: protectedName }, 403)()
            if (readFileSync(resolve(dir, protectedName), 'utf8') !== protectedContent)
                throw "protected hidden file overwritten"

            await upload(ownedName, 'old')()
            await upload(replacement, 'replacement')()
            await reqApi('rename', { uri: CANT_OVERWRITE_URI + replacement, dest: ownedName }, 200)()
            if (readFileSync(resolve(dir, ownedName), 'utf8') !== 'replacement')
                throw "owned hidden file not overwritten"
        }
        finally {
            await Promise.all([source, replacement, protectedName, ownedName]
                .map(name => rmAny(resolve(dir, name))))
        }
    })
    test('upload.never', reqUpload('/random', 403))
    test('upload.ok', reqUpload(UPLOAD_DEST, 200))
    test('move.dest is file', reqApi('move_files', { uri_from: [UPLOAD_DEST], uri_to: UPLOAD_DEST }, 405))
    test('upload.dot name', reqUpload(`${UPLOAD_ROOT}%2e`, 418))
    test('upload.unreadable', reqUpload(`${UPLOAD_ROOT}%0a`, 418))
    test('upload.bad encoding', reqUpload(`${UPLOAD_ROOT}%E0%A4%A`, 404))
    test('upload.temp hash traversal', req(`${UPLOAD_ROOT}%2e%2e?get=${UPLOAD_TEMP_HASH}`, 404))
    test('upload.temp hash requires auth', async () => {
        const rel = `${UPLOAD_DIR}/partial.png`
        await reqUpload(`${UPLOAD_ROOT}${rel}?partial=1`, 204)()
        await req(`${UPLOAD_ROOT}${rel}?get=${UPLOAD_TEMP_HASH}`, 401, { jar: {} })()
    })
    test('upload.temp hash missing', req(`${UPLOAD_ROOT}${UPLOAD_DIR}/missing.png?get=${UPLOAD_TEMP_HASH}`, 404))
    test('upload.numbered', async () => {
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/put-plain-${randomId(6)}.txt`
        const res: any = {}
        try {
            res.first = await reqUpload(uri, x => x?.uri === uri, 'some')()
            res.second = await reqUpload(uri, x => x?.uri !== uri, 'more')() // this will be numbered to not overwrite
        }
        finally {
            await rmAny(uploadUriToPath(res.first?.uri))
            await rmAny(uploadUriToPath(res.second?.uri))
        }
    })
    test('file_details.admin', reqApi('get_file_details', { uris: [UPLOAD_DEST] }, res => {
        const u = res?.details?.[0]?.upload
        throwIf(!u?.ip ? 'ip' : u?.username !== username ? 'username' : '')
    }))
    test('uploaded active content requires admin approval', async () => {
        const name = `active-${randomId(6)}.html`
        const folderName = `active-copy-${randomId(6)}`
        const folderUri = `/${folderName}/`
        const uri = folderUri + name
        const copyFolderUri = folderUri + 'copy/'
        const copiedUri = copyFolderUri + name
        const adminUri = UPLOAD_ROOT + name
        const dir = resolve(UPLOAD_DISK_ROOT, folderName)
        const anonJar = {}
        const body = '<h1>uploaded</h1>'
        const partialName = `partial-${name}`
        const partialUri = folderUri + partialName
        const tempUri = folderUri + pathEncode(UPLOAD_TEMP_PREFIX + partialName)
        const slowName = `slow-${name}`
        const slowUri = folderUri + slowName
        const slowTempUri = folderUri + pathEncode(UPLOAD_TEMP_PREFIX + slowName)
        const orphanName = UPLOAD_TEMP_PREFIX + `orphan-${name}`
        const orphanUri = folderUri + pathEncode(orphanName)
        await mkdir(dir)
        await reqApi('add_vfs', { parent: '/', source: `../tmp/${folderName}`, name: folderName, can_upload: true }, 200)()
        try {
            await reqUpload(adminUri, 200, body)()
            await req(adminUri, { status: 200, re: /uploaded/ })()
            await reqApi('get_file_details', { uris: [adminUri] }, res => res?.details?.[0]?.upload?.approved === true)()
            await reqApi('create_folder', { uri: folderUri, name: 'copy' }, 200)()
            await writeFile(resolve(dir, orphanName), body)
            await req(orphanUri, 403)()
            await reqApi('rename', { uri: orphanUri, dest: 'escaped-orphan.html' }, 409)()
            const slowUpload = reqUpload(slowUri, (_x, res) => res.statusCode === 200,
                makeReadableThatTakes(600), undefined, 0, { jar: anonJar })()
            await waitFor(() => existsSync(resolve(dir, UPLOAD_TEMP_PREFIX + slowName)) || undefined)
            await req(slowTempUri, 403)()
            await reqApi('copy_files', { uri_from: [slowTempUri], uri_to: copyFolderUri }, res => res?.errors?.[0] === 409)()
            await reqApi('rename', { uri: slowTempUri, dest: 'escaped.html' }, 409)()
            await req(slowTempUri, 409, {
                method: 'MOVE',
                headers: { destination: BASE_URL + folderUri + 'escaped.html', 'user-agent': WEBDAV_UA },
            })()
            await slowUpload
            await reqUpload(partialUri + '?partial=1', 204, body, undefined, 0, { jar: anonJar })()
            await req(tempUri, 403)()
            await reqUpload(uri, (x, res) => res.statusCode === 200 && x?.uri === uri, body, undefined, 0, { jar: anonJar })()
            await req(uri, 403)()
            await reqApi('get_file_details', { uris: [uri] }, res => res?.details?.[0]?.upload?.approved === false)()
            await req(uri + '?dl', { status: 200, re: /uploaded/ })()
            await reqApi('set_config', { values: { require_upload_approval_for_active_content: false } }, 200)()
            await req(uri, { status: 200, re: /uploaded/ })()
            await req(tempUri, 403)()
            await reqApi('set_config', { values: { require_upload_approval_for_active_content: true } }, 200)()
            await req(uri, 403)()
            await reqApi('copy_files', { uri_from: [uri], uri_to: copyFolderUri }, res => !res?.errors?.[0])()
            await req(copiedUri, 403)()
            await reqApi('set_upload_approved', { uri, approved: true }, 401, { jar: {} })()
            await reqApi('set_upload_approved', { uri, approved: true }, 200)()
            await req(uri, { status: 200, re: /uploaded/ })()
            await reqApi('set_upload_approved', { uri, approved: false }, 200)()
            await req(uri, 403)()
            await reqUpload(uri + '?existing=overwrite', (_x, res) => res.statusCode === 200,
                '<h1>changed</h1>', undefined, 0, { jar: anonJar })()
            await req(uri, 403)()
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200)().catch(() => {})
            await rmAny(uploadUriToPath(adminUri))
            await rmAny(dir)
        }
    })
    test('file_details.non-admin', reqApi('get_file_details', { uris: [UPLOAD_DEST] }, noVisibleDetails, { jar: {} }))
    test('percent name apis.details', async () => {
        const percentName = `x%25-${randomId(4)}`
        const percentUri = `${UPLOAD_ROOT}${pathEncode(percentName)}`
        const comment = `note-${randomId(6)}`
        await reqUpload(percentUri, 200)()
        try {
            await reqApi('get_file_details', { uris: [percentUri] }, res => !!res?.details?.[0]?.upload)()
            await reqApi('comment', { uri: percentUri, comment }, 200)()
            await reqApi('get_file_list', { uri: UPLOAD_ROOT }, res => _.find(res?.list, { n: percentName })?.comment === comment)()
            await reqApi('calculate_folder_size', { uri: percentUri }, 405)()
        }
        finally {
            await req(percentUri, 200, { method: 'delete' })().catch(() => {})
            await rmAny(resolve(UPLOAD_DISK_ROOT, percentName))
        }
    })

    test('percent name apis.rename', async () => {
        const percentName = `x%25-${randomId(4)}`
        const percentUri = `${UPLOAD_ROOT}${pathEncode(percentName)}`
        const renameName = `${percentName}-renamed`
        const renamedUri = `${UPLOAD_ROOT}${pathEncode(renameName)}`
        await reqUpload(percentUri, 200)()
        try {
            await reqApi('rename', { uri: percentUri, dest: renameName }, 200)()
            await req(percentUri, 404)()
            await req(renamedUri, 200)()
        }
        finally {
            await req(renamedUri, 200, { method: 'delete' })().catch(() => {})
            await rmAny(resolve(UPLOAD_DISK_ROOT, renameName))
        }
    })

    test('percent name apis.move-copy', async () => {
        const percentName = `x%25-${randomId(4)}`
        const percentUri = `${UPLOAD_ROOT}${pathEncode(percentName)}`
        const folderName = `pct-${randomId(6)}`
        const folderUri = `${UPLOAD_ROOT}${folderName}/`
        const movedUri = `${UPLOAD_ROOT}${folderName}/${pathEncode(percentName)}`
        await reqUpload(percentUri, 200)()
        try {
            await reqApi('create_folder', { uri: UPLOAD_ROOT, name: folderName }, 200)()
            await reqApi('move_files', { uri_from: [percentUri], uri_to: folderUri }, res => !res?.errors?.[0])()
            await req(movedUri, 200)()
            await reqApi('copy_files', { uri_from: [movedUri], uri_to: UPLOAD_ROOT }, res => !res?.errors?.[0])()
            await req(percentUri, 200)()
        }
        finally {
            await req(percentUri, 200, { method: 'delete' })().catch(() => {})
            await req(movedUri, 200, { method: 'delete' })().catch(() => {})
            await rmAny(resolve(UPLOAD_DISK_ROOT, percentName))
            await rmAny(resolve(UPLOAD_DISK_ROOT, folderName, percentName))
            await rmAny(resolve(UPLOAD_DISK_ROOT, folderName))
        }
    })
    test('zip.no-list but archive', req('/zipNoList/?get=zip', 403, { jar: {} }))
    test('upload but not delete', async () => {
        const name = `cant-delete`
        await mkdir(resolve(UPLOAD_DISK_ROOT, name), { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200)()
        await reqApi('set_config', { values: { own_upload_delete_hours: 0 } }, 200)()
        try {
            const dest = `${UPLOAD_ROOT}${name}/no-delete.txt`
            await reqUpload(dest, 200)()
            await req(dest, 403, { method: 'delete' })()
        }
        finally {
            await reqApi('set_config', { values: { own_upload_delete_hours: 24 } }, 200)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(resolve(UPLOAD_DISK_ROOT, name))
        }
    })
    test('delete checks descendants before removing anything', async () => {
        const name = `delete-tree-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        await mkdir(resolve(dir, 'tree/safe'), { recursive: true })
        await mkdir(resolve(dir, 'tree/restricted'), { recursive: true })
        await writeFile(resolve(dir, 'tree/safe/ok.txt'), 'keep until authorized')
        await writeFile(resolve(dir, 'tree/restricted/descript.ion'), 'protected')
        try {
            await reqApi('add_vfs', { source: dir, name, can_delete: true,
                masks: { 'tree/restricted/descript.ion': { can_delete: false } } }, 200, adminReq)()
            await req(uri + 'tree/', { status: 403, cb: res => res.uri === uri + 'tree/restricted' }, { method: 'delete', ...adminReq })()
            if (!existsSync(resolve(dir, 'tree/safe/ok.txt')))
                throw Error('preflight deleted an authorized sibling')
            await reqApi('rename', { uri: uri + 'tree/', dest: 'renamed' }, 200, adminReq)()
            await mkdir(resolve(dir, 'destination'))
            await reqApi('move_files', { uri_from: [uri + 'renamed/'], uri_to: uri + 'destination/' },
                res => !res?.errors?.some(Boolean), adminReq)()
        }
        finally {
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('delete preflight prunes safe branches and fails closed', async () => {
        const name = `delete-pruning-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => {
            const fs = require('fs/promises')
            const path = require('path')
            const original = fs.opendir
            const opened = []
            fs.opendir = async function(target, ...args) {
                const relative = path.relative(${JSON.stringify(dir)}, String(target)).replaceAll('\\\\', '/')
                if (!relative.startsWith('..')) {
                    opened.push(relative)
                    if (relative.endsWith('/unreadable')) throw Object.assign(Error('test EACCES'), { code: 'EACCES' })
                }
                return original.call(this, target, ...args)
            }
            let off
            exports.customRest = {
                delete_probe: () => opened.splice(0),
                delete_plugin: () => {
                    off = api.events.on('checkVfsPermission', ({ node, perm }) =>
                        perm === 'can_delete' && node.source?.replaceAll('\\\\', '/').endsWith('plugin/protected.txt') ? 403 : undefined)
                    return {}
                }
            }
            return () => { fs.opendir = original; off?.() }
        }`
        try {
            await mkdir(dir, { recursive: true })
            await reqApi('add_vfs', { source: dir, name, can_delete: true, masks: {
                'partial/restricted/**/keep.txt': { can_delete: false },
                'failure/**/keep.txt': { can_delete: false },
                'objects': { can_delete: { this: true, children: false } },
                'indirect': { can_delete: 'can_read', masks: { 'keep.txt': { can_read: false } } },
                'uniform': { masks: { '!sub/metadata.txt': { mime: 'text/plain' } } },
                'negated': { masks: { '!allowed/ok.txt': { can_delete: false } } },
                'private': { can_list: false, masks: { 'secret.txt': { can_delete: false } } },
                'folder-links': { masks: { '*|folders|': { can_delete: false } } },
            } }, 200, adminReq)()
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            if (!await waitFor(() => reqApi('_delete_probe', {}, Array.isArray, adminReq)().then(() => true, () => false), { interval: 50, timeout: 3000 }))
                throw Error('delete probe did not start')

            await mkdir(resolve(dir, 'uniform'))
            await Promise.all(Array.from({ length: 2 }, (_, i) => writeFile(resolve(dir, `uniform/${i}.txt`), 'x')))
            await req(uri + 'uniform/', 200, { method: 'delete', ...adminReq })()
            await reqApi('_delete_probe', {}, x => x.length === 0, adminReq)()

            await mkdir(resolve(dir, 'partial/safe/deep'), { recursive: true })
            await mkdir(resolve(dir, 'partial/restricted'), { recursive: true })
            await writeFile(resolve(dir, 'partial/safe/deep/ok.txt'), 'x')
            await writeFile(resolve(dir, 'partial/restricted/keep.txt'), 'protected')
            await req(uri + 'partial/', { status: 403, re: /restricted\/keep.txt/ }, { method: 'delete', ...adminReq })()
            await reqApi('_delete_probe', {}, x => x.includes('partial') && x.includes('partial/restricted')
                && !x.some((p: string) => p.startsWith('partial/safe')), adminReq)()
            if (!existsSync(resolve(dir, 'partial/safe/deep/ok.txt'))) throw Error('partial deletion')

            for (const folder of ['objects', 'indirect', 'negated']) {
                await mkdir(resolve(dir, folder))
                await writeFile(resolve(dir, folder, 'keep.txt'), 'protected')
                await req(uri + folder + '/', 403, { method: 'delete', ...adminReq })()
                if (!existsSync(resolve(dir, folder, 'keep.txt'))) throw Error('deleted protected ' + folder)
            }
            await mkdir(resolve(dir, 'failure/unreadable'), { recursive: true })
            await writeFile(resolve(dir, 'failure/unreadable/ok.txt'), 'x')
            await req(uri + 'failure/', 500, { method: 'delete', ...adminReq })()
            if (!existsSync(resolve(dir, 'failure/unreadable/ok.txt'))) throw Error('deleted after incomplete scan')

            await mkdir(resolve(dir, 'private'))
            await writeFile(resolve(dir, 'private/secret.txt'), 'protected')
            await req(uri + 'private/', { status: 403, cb: data => {
                if (data.uri !== uri + 'private') throw Error(JSON.stringify(data))
            } },
                { method: 'delete', ...adminReq })()

            if (process.platform !== 'win32') {
                await mkdir(resolve(dir, 'folder-links'))
                await symlink(resolve(dir, 'private'), resolve(dir, 'folder-links/link'))
                await req(uri + 'folder-links/link/', 403, { method: 'delete', ...adminReq })()
                await req(uri + 'folder-links/', 403, { method: 'delete', ...adminReq })()
                await symlink(resolve(dir, 'failure'), resolve(dir, 'link'))
                await req(uri + 'link/', 200, { method: 'delete', ...adminReq })()
                if (!existsSync(resolve(dir, 'failure/unreadable/ok.txt'))) throw Error('followed root symlink')
                await mkdir(resolve(dir, 'links'))
                await symlink(resolve(dir, 'missing'), resolve(dir, 'links/dangling'))
                await req(uri + 'links/', 200, { method: 'delete', ...adminReq })()
            }
            await mkdir(resolve(dir, 'explicit/deep'), { recursive: true })
            await writeFile(resolve(dir, 'explicit/deep/keep.txt'), 'protected')
            await reqApi('set_vfs', { uri, props: { masks: { explicit: { children: [
                { name: 'protected', source: resolve(dir, 'explicit/deep/keep.txt') },
            ] } } } }, 200, adminReq)()
            await req(uri + 'explicit/', { status: 403, re: /protected/ }, { method: 'delete', ...adminReq })()
            await mkdir(resolve(dir, 'plugin'))
            await writeFile(resolve(dir, 'plugin/protected.txt'), 'protected')
            await reqApi('_delete_plugin', {}, 200, adminReq)()
            await req(uri + 'plugin/', { status: 403, re: /protected.txt/ }, { method: 'delete', ...adminReq })()
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('folder owner cannot delete files owned by another uploader', async () => {
        const name = `delete-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/`
        const other = `delete-other-${randomId(6)}`.toLowerCase()
        const pass = randomId(12)
        const adminReq = { auth, jar: {} }
        try {
            await mkdir(dir, { recursive: true })
            await reqApi('add_vfs', { source: dir, name, can_upload: ['admins'], can_delete: false,
                masks: { 'owned/protected.txt': { can_see: false } } }, 200, adminReq)()
            await reqApi('add_account', { username: other, password: pass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('create_folder', { uri, name: 'owned' }, 200, adminReq)()
            await req(uri + 'owned/protected.txt', 200, { method: 'PUT', body: 'protected',
                auth: `${other}:${pass}`, jar: {} })()
            await req(uri + 'owned/', { status: 403, cb: data => {
                if (data.uri !== uri + 'owned') throw Error(JSON.stringify(data))
            } }, { method: 'delete', ...adminReq })()
            if (!existsSync(resolve(dir, 'owned/protected.txt'))) throw Error('owner grant deleted another user file')
            await reqApi('create_folder', { uri, name: 'empty' }, 200, adminReq)()
            await req(uri + 'empty/', 200, { method: 'delete', ...adminReq })()
        }
        finally {
            await reqApi('del_vfs', { uris: [uri] }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: other }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner can delete without delete permission', async () => {
        const name = `owner-delete-${randomId(6)}`
        const otherUser = `owner-other-${randomId(6)}`.toLowerCase()
        const otherPass = `pw-${randomId(8)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const dest = `${UPLOAD_ROOT}${name}/owned.txt`
        const equivalentDest = `${UPLOAD_ROOT}${name}/%6Fwned.txt`
        const destPath = resolve(dir, 'owned.txt')
        const adminReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200)()
        try {
            await reqApi('add_account', { username: otherUser, overwrite: true, password: otherPass, belongs: ['admins'] }, res => res?.username === otherUser, adminReq)()
            await reqUpload(dest, 200)()
            await req(dest, 403, { method: 'delete', auth: `${otherUser}:${otherPass}`, jar: {} })()
            await req(equivalentDest, 200, { method: 'delete' })()
            await writeFile(destPath, 'external')
            await req(dest, 403, { method: 'delete' })()
        }
        finally {
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('case-variant deletion clears upload ownership', async t => {
        const id = randomId(6).toLowerCase()
        const dir = await ensureCantOverwriteDir()
        const lowerName = `owned-${id}.txt`
        const upperName = lowerName.toUpperCase()
        const lowerUri = CANT_OVERWRITE_URI + lowerName
        const upperUri = CANT_OVERWRITE_URI + upperName
        const controlUri = CANT_OVERWRITE_URI + `control-${id}.txt`
        const otherUser = `owner-delete-${id}`
        const otherPass = randomId(12)
        const adminReq = { auth, jar: {} }
        const probe = resolve(dir, `probe-${id}`)
        await writeFile(probe, '')
        if (!existsSync(probe.toUpperCase())) {
            t.skip('case-sensitive filesystem')
            await rmAny(dir)
            return
        }
        try {
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: [otherUser] } }, 200, adminReq)()
            await reqUpload(lowerUri, (_data, res) => res.statusCode === 200)()
            await reqUpload(controlUri, (_data, res) => res.statusCode === 200)()
            await req(upperUri, 200, { method: 'delete', auth: `${otherUser}:${otherPass}`, jar: {} })()
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: false } }, 200, adminReq)()
            await writeFile(resolve(dir, lowerName), 'new owner')
            await req(lowerUri, 403, { method: 'delete' })()
            await req(controlUri, 200, { method: 'delete' })()
        }
        finally {
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: false } }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('unicode-distinct files do not share upload ownership', async t => {
        const id = randomId(6).toLowerCase()
        const dir = await ensureCantOverwriteDir()
        const composedName = `unicode-${id}-\u00e9.txt`
        const decomposedName = `unicode-${id}-e\u0301.txt`
        const composedPath = resolve(dir, composedName)
        const decomposedPath = resolve(dir, decomposedName)
        await writeFile(composedPath, 'victim')
        await writeFile(decomposedPath, 'probe')
        if (statSync(composedPath).ino === statSync(decomposedPath).ino) {
            t.skip('normalization-insensitive filesystem')
            await rmAny(dir)
            return
        }
        await rmAny(decomposedPath)
        try {
            const decomposedUri = CANT_OVERWRITE_URI + encodeURIComponent(decomposedName)
            await reqUpload(decomposedUri,
                (_data, res) => res.statusCode === 200, 'owned')()
            await req(CANT_OVERWRITE_URI + encodeURIComponent(composedName), 403, { method: 'delete' })()
            if (readFileSync(composedPath, 'utf8') !== 'victim')
                throw Error('unicode-distinct file was deleted through another upload owner')
            await req(decomposedUri, 200, { method: 'delete' })()
        }
        finally {
            await rmAny(dir)
        }
    })
    test('move overwrite clears destination upload ownership', async () => {
        const id = randomId(6).toLowerCase()
        const name = `move-owner-${id}.txt`
        const destDir = await ensureCantOverwriteDir()
        const destUri = CANT_OVERWRITE_URI + name
        const sourcePath = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, name)
        const sourceUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const otherUser = `owner-move-${id}`
        const otherPass = randomId(12)
        const adminReq = { auth, jar: {} }
        await mkdir(dirname(sourcePath), { recursive: true })
        try {
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: [otherUser] } }, 200, adminReq)()
            await reqUpload(destUri, (_data, res) => res.statusCode === 200,
                'old', undefined, 0, { auth, jar: {} })()
            await writeFile(sourcePath, 'new')
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: CANT_OVERWRITE_URI },
                data => !data?.errors?.[0], { auth: `${otherUser}:${otherPass}`, jar: {} })()
            if (readFileSync(resolve(destDir, name), 'utf8') !== 'new')
                throw Error('destination was not overwritten')
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: false } }, 200, adminReq)()
            await req(destUri, 403, { method: 'delete', auth, jar: {} })()
            if (readFileSync(resolve(destDir, name), 'utf8') !== 'new')
                throw Error('previous uploader deleted the replacement')
        }
        finally {
            await reqApi('set_vfs', { uri: CANT_OVERWRITE_URI.slice(0, -1), props: { can_delete: false } }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(sourcePath)
            await rmAny(destDir)
        }
    })
    test('folder creator can delete without delete permission', async () => {
        const name = `owner-folder-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const parent = `${UPLOAD_ROOT}${name}/`
        const folder = `${parent}owned/`
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200)()
        try {
            await reqApi('create_folder', { uri: parent, name: 'owned' }, 200)()
            await req(folder, 200, { method: 'delete' })()
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('folder upload grants ownership only to newly created directories', async () => {
        const name = `owner-tree-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const parent = `${UPLOAD_ROOT}${name}/`
        await mkdir(resolve(dir, 'existing'), { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: true, can_delete: false }, 200)()
        const jar = {}
        try {
            const folder = `${parent}existing/new%20folder/`
            await reqUpload(`${folder}nested/file.txt`, 200, undefined, undefined, 0, { jar })()
            await req(`${folder}nested/file.txt`, 200, { method: 'delete', jar })()
            await req(`${folder}nested/`, 200, { method: 'delete', jar })()
            await req(folder, 200, { method: 'delete', jar })()
            await req(`${parent}existing/`, 403, { method: 'delete', jar })()
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner follows rename and move', async () => {
        const name = `owner-move-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const start = `${UPLOAD_ROOT}${name}/start.txt`
        const recased = `${UPLOAD_ROOT}${name}/START.txt`
        const renamed = `${UPLOAD_ROOT}${name}/renamed.txt`
        const folder = `${UPLOAD_ROOT}${name}/folder/`
        const moved = `${folder}renamed.txt`
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200)()
        try {
            await reqUpload(start, 200)()
            await reqApi('rename', { uri: start, dest: 'START.txt' }, 200)()
            await reqApi('rename', { uri: recased, dest: 'renamed.txt' }, 200)()
            await reqApi('create_folder', { uri: `${UPLOAD_ROOT}${name}/`, name: 'folder' }, 200)()
            await reqApi('move_files', { uri_from: [renamed], uri_to: folder }, res => !res?.errors?.[0])()
            await req(moved, 200, { method: 'delete' })()
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner is bound to session', async () => {
        const name = `session-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const sameJar = {}
        const otherJar = {}
        const first = `${UPLOAD_ROOT}${name}/same-session.txt`
        const second = `${UPLOAD_ROOT}${name}/other-session.txt`
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: true, can_delete: false }, 200)()
        try {
            await reqUpload(first, 200, undefined, undefined, 0, { jar: sameJar })()
            await req(first, 200, { method: 'delete', jar: sameJar })()
            await reqUpload(second, 200, undefined, undefined, 0, { jar: sameJar })()
            await req(second, 403, { method: 'delete', jar: otherJar })()
            await req(second, 200, { method: 'delete', jar: sameJar })()
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner session survives login', async () => {
        const name = `session-login-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const anonJar = {}
        const user = `anon-login-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const dest = `${UPLOAD_ROOT}${name}/before-login.txt`
        const adminReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: true, can_delete: false }, 200)()
        try {
            await reqApi('add_account', { username: user, overwrite: true, password: pass }, res => res?.username === user, adminReq)()
            await reqUpload(dest, 200, undefined, undefined, 0, { jar: anonJar })()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: anonJar, auth: `${user}:${pass}` })()
            await req(dest, 200, { method: 'delete', jar: anonJar })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner session is cleared by logout', async () => {
        const name = `session-logout-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const anonJar = {}
        const user = `session-logout-${randomId(6)}`.toLowerCase()
        const pass = `pw-${randomId(8)}`
        const dest = `${UPLOAD_ROOT}${name}/before-logout.txt`
        const adminReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: true, can_delete: false }, 200)()
        try {
            await reqApi('add_account', { username: user, overwrite: true, password: pass }, res => res?.username === user, adminReq)()
            await reqUpload(dest, 200, undefined, undefined, 0, { jar: anonJar })()
            await reqApi('refresh_session', {}, res => res?.username === user, { jar: anonJar, auth: `${user}:${pass}` })()
            await reqApi('logout', {}, 401, { jar: anonJar })()
            await req(dest, 403, { method: 'delete', jar: anonJar })()
        }
        finally {
            await reqApi('del_account', { username: user }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload owner delete window expires', async () => {
        const name = `owner-expire-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const dest = `${UPLOAD_ROOT}${name}/expired.txt`
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200)()
        await reqApi('set_config', { values: { own_upload_delete_hours: 0.00001 } }, 200)()
        try {
            await reqUpload(dest, 200)()
            await wait(60)
            await req(dest, 403, { method: 'delete' })()
        }
        finally {
            await reqApi('set_config', { values: { own_upload_delete_hours: 24 } }, 200)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('move.overwrite needs delete', async () => {
        const destFile = 'locked.txt'
        const destDir = await ensureCantOverwriteDir()
        const destPath = resolve(destDir, destFile)
        const sourceUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${destFile}`
        await writeFile(destPath, 'dest')
        try {
            await reqUpload(sourceUri, 200, 'source')()
            const before = statSync(destPath).size
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: CANT_OVERWRITE_URI }, res => res?.errors?.[0] === 403)()
            const after = statSync(destPath).size
            if (after !== before)
                throw "file overwritten"
        }
        finally {
            await rmAny(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, destFile))
            await rmAny(destDir)
        }
    })
    test('move encoded destination needs delete', async () => {
        const destFile = `%61-${randomId(6)}.txt`
        const destDir = await ensureCantOverwriteDir()
        const destPath = resolve(destDir, destFile)
        const sourceUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${pathEncode(destFile)}`
        await writeFile(destPath, 'protected')
        try {
            await reqUpload(sourceUri, 200, 'replacement')()
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: CANT_OVERWRITE_URI }, res => {
                if (res?.errors?.[0] !== 403)
                    throw Error('encoded destination was overwritten without delete permission')
            })()
            if (readFileSync(destPath, 'utf8') !== 'protected')
                throw Error('encoded destination content was replaced')
        }
        finally {
            await rmAny(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, destFile))
            await rmAny(destPath)
        }
        await rmAny(destDir)
    })
    test('move keeps encoded upload ownership on the moved file', async () => {
        const suffix = `${randomId(6)}.txt`
        const movedName = `%61-owner-${suffix}`
        const victimName = `a-owner-${suffix}`
        const destDir = await ensureCantOverwriteDir()
        const sourceUri = `${UPLOAD_ROOT}${UPLOAD_DIR}/${pathEncode(movedName)}`
        const movedUri = `${CANT_OVERWRITE_URI}${pathEncode(movedName)}`
        const victimUri = `${CANT_OVERWRITE_URI}${victimName}`
        const victimPath = resolve(destDir, victimName)
        const ownerJar = {}
        await writeFile(victimPath, 'protected')
        try {
            await reqUpload(sourceUri, 200, 'uploaded', undefined, 0, { auth, jar: ownerJar })()
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: CANT_OVERWRITE_URI },
                res => !res?.errors?.[0], { auth, jar: ownerJar })()
            await req(victimUri, 403, { method: 'delete', auth, jar: ownerJar })()
            if (readFileSync(victimPath, 'utf8') !== 'protected')
                throw Error('encoded move granted ownership of a different file')
            await req(movedUri, 200, { method: 'delete', auth, jar: ownerJar })()
        }
        finally {
            await rmAny(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, movedName))
            await rmAny(resolve(destDir, movedName))
            await rmAny(victimPath)
            await rmAny(destDir)
        }
    })
    test('move honors destination VFS aliases', async () => {
        const adminReq = { auth, jar: {} }
        const overwritten: string[] = []
        for (const mode of ['rename', 'child', 'duplicate'] as const) {
            const id = randomId(6)
            const physicalName = `private-${id}.txt`
            const displayName = `public-${id}.txt`
            const movedName = process.platform === 'linux' ? physicalName : physicalName.toUpperCase()
            const nodeName = `${mode}-destination-${id}`
            const sourcePath = resolve(UPLOAD_DISK_ROOT, movedName)
            const destDir = resolve(UPLOAD_DISK_ROOT, nodeName)
            const destPath = resolve(destDir, physicalName)
            await mkdir(destDir, { recursive: true })
            await writeFile(sourcePath, 'replacement')
            await writeFile(destPath, 'protected')
            try {
                const alias = mode === 'rename'
                    ? { rename: { [physicalName]: displayName }, masks: { [displayName]: { can_delete: false } } }
                    : mode === 'child'
                        ? { children: [{ source: destPath, name: displayName, can_delete: false }] }
                        : { rename: { missing: displayName, [physicalName]: displayName }, masks: { [displayName]: { can_delete: false } } }
                await reqApi('add_vfs', {
                    source: destDir,
                    name: nodeName,
                    can_upload: true,
                    can_delete: true,
                    ...alias,
                }, 200, adminReq)()
                await reqApi('move_files', {
                    uri_from: [UPLOAD_ROOT + movedName],
                    uri_to: `/${nodeName}/`,
                }, res => {
                    if (res?.errors?.[0] !== 403)
                        overwritten.push(mode)
                }, adminReq)()
                if (readFileSync(destPath, 'utf8') !== 'protected')
                    overwritten.push(`${mode}-content`)
            }
            finally {
                await reqApi('del_vfs', { uris: [`/${nodeName}/`] }, 200, adminReq)().catch(() => {})
                await rmAny(sourcePath)
                await rmAny(destDir)
            }
        }
        if (overwritten.length)
            throw Error(`protected destinations overwritten: ${overwritten}`)
    })
    test('VFS rename hides original physical names', async () => {
        const id = randomId(6).toLowerCase()
        const nodeName = `masked-alias-${id}`
        const physicalName = `private-${id}.txt`
        const displayName = `public-${id}.txt`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const path = resolve(dir, physicalName)
        const folderUri = `/${nodeName}/`
        await mkdir(dir, { recursive: true })
        await writeFile(path, 'protected')
        try {
            await reqApi('add_vfs', {
                source: dir,
                name: nodeName,
                can_read: true,
                can_delete: true,
                rename: { [physicalName]: displayName },
                masks: { [displayName]: { can_read: false, can_delete: false } },
            }, 200)()
            await req(folderUri + displayName, 403)()
            await req(folderUri + physicalName, 404)()
            if (process.platform !== 'linux')
                await req(folderUri + physicalName.toUpperCase(), 404)()
            await req(folderUri + physicalName, 404, { method: 'delete' })()
            if (readFileSync(path, 'utf8') !== 'protected')
                throw Error('physical alias bypassed its VFS rename mask')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('VFS explicit child takes precedence over a renamed physical name', async () => {
        const nodeName = `rename-child-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const folderUri = `/${nodeName}/`
        await mkdir(dir, { recursive: true })
        await writeFile(resolve(dir, 'A.txt'), 'renamed disk file')
        await writeFile(resolve(dir, 'other.txt'), 'explicit VFS child')
        try {
            await reqApi('add_vfs', {
                source: dir,
                name: nodeName,
                can_read: true,
                rename: { 'A.txt': 'B.txt' },
                children: [{ name: 'A.txt', source: resolve(dir, 'other.txt') }],
            }, 200)()
            await reqList(folderUri, { inList: ['A.txt', 'B.txt'] })()
            await req(folderUri + 'A.txt', /^explicit VFS child$/)()
            await req(folderUri + 'B.txt', /^renamed disk file$/)()
            await reqApi('set_vfs', { uri: folderUri + 'A.txt', props: { can_read: false } }, 200)()
            await req(folderUri + 'A.txt', 403)()
            await req(folderUri + 'B.txt', /^renamed disk file$/)()
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('VFS rename masks survive alias collisions and nesting', async () => {
        const id = randomId(6)
        const nodeName = `rename-chain-${id}`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const folderUri = `/${nodeName}/`
        await mkdir(resolve(dir, 'phys'), { recursive: true })
        await writeFile(resolve(dir, 'a.txt'), 'A')
        await writeFile(resolve(dir, 'b.txt'), 'B')
        await writeFile(resolve(dir, 'x.txt'), 'X')
        await writeFile(resolve(dir, 'phys/x.txt'), 'nested')
        try {
            await reqApi('add_vfs', {
                source: dir,
                name: nodeName,
                can_read: true, can_delete: true,
                rename: { 'a.txt': 'c.txt', 'b.txt': 'a.txt', phys: 'disp', 'phys/x.txt': 'y.txt' },
                masks: { 'a.txt': { can_read: false }, 'c.txt': { can_delete: false }, 'disp/y.txt': { can_read: false } },
            }, 200)()
            await req(folderUri + 'a.txt', 403)()
            await req(folderUri + 'disp/y.txt', 403)()
            await req(folderUri + 'phys/y.txt', 404)()
            if (process.platform !== 'linux')
                await req(folderUri + 'PHYS/y.txt', 404)()
            await reqApi('rename', { uri: folderUri + 'x.txt', dest: 'a.txt' }, 403)()
            if (readFileSync(resolve(dir, 'a.txt'), 'utf8') !== 'A')
                throw Error('rename collision overwrote a protected physical destination')
            await rmAny(resolve(dir, 'a.txt'))
            await reqApi('set_vfs', {
                uri: folderUri.slice(0, -1),
                props: {
                    rename: { 'a.txt': 'same.txt', 'b.txt': 'same.txt' },
                    masks: { 'same.txt': { can_delete: false } },
                },
            }, 200)()
            await reqApi('rename', { uri: folderUri + 'x.txt', dest: 'b.txt' }, 403)()
            if (readFileSync(resolve(dir, 'b.txt'), 'utf8') !== 'B')
                throw Error('duplicate display alias hid a protected rename destination')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('move keeps ownership aligned with destination VFS alias', async () => {
        const id = randomId(6).toLowerCase()
        const physicalName = `private-owner-${id}.txt`
        const displayName = `public-owner-${id}.txt`
        const nodeName = `owner-alias-${id}`
        const sourcePath = resolve(UPLOAD_DISK_ROOT, physicalName)
        const destDir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const destPath = resolve(destDir, physicalName)
        const sourceUri = UPLOAD_ROOT + physicalName
        const folderUri = `/${nodeName}/`
        const displayUri = folderUri + displayName
        const ownerUser = `alias-owner-${id}`
        const ownerPass = randomId(12)
        const otherUser = `alias-mover-${id}`
        const otherPass = randomId(12)
        const adminReq = { auth, jar: {} }
        const ownerReq = { auth: `${ownerUser}:${ownerPass}`, jar: {} }
        await mkdir(destDir, { recursive: true })
        try {
            await reqApi('add_account', { username: ownerUser, password: ownerPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('add_vfs', {
                source: destDir,
                name: nodeName,
                can_upload: true,
                can_delete: true,
                rename: { [physicalName]: displayName },
                masks: { [displayName]: { can_delete: [otherUser] } },
            }, 200, adminReq)()
            await reqUpload(sourceUri, 200, 'owned', undefined, 0, ownerReq)()
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: folderUri },
                data => !data?.errors?.[0], ownerReq)()
            await reqList(folderUri, { inList: [displayName], permInList: { [displayName]: 'D' } }, undefined, ownerReq)()

            await writeFile(sourcePath, 'replacement')
            await reqApi('move_files', { uri_from: [sourceUri], uri_to: folderUri },
                data => !data?.errors?.[0], { auth: `${otherUser}:${otherPass}`, jar: {} })()
            await req(displayUri, 401, { method: 'delete', ...ownerReq })()
            if (readFileSync(destPath, 'utf8') !== 'replacement')
                throw Error('previous uploader deleted an aliased replacement')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: ownerUser }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(sourcePath)
            await rmAny(destDir)
        }
    })
    test('VFS aliases share upload ownership identity', async () => {
        const id = randomId(6).toLowerCase()
        const physicalName = `private-direct-${id}.txt`
        const displayName = `public-direct-${id}.txt`
        const nodeName = `owner-direct-${id}`
        const sourcePath = resolve(UPLOAD_DISK_ROOT, physicalName)
        const destDir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const destPath = resolve(destDir, physicalName)
        const folderUri = `/${nodeName}/`
        const physicalUri = folderUri + physicalName
        const displayUri = folderUri + displayName
        const ownerUser = `direct-owner-${id}`
        const ownerPass = randomId(12)
        const otherUser = `direct-mover-${id}`
        const otherPass = randomId(12)
        const adminReq = { auth, jar: {} }
        const ownerReq = { auth: `${ownerUser}:${ownerPass}`, jar: {} }
        const otherReq = { auth: `${otherUser}:${otherPass}`, jar: {} }
        await mkdir(destDir, { recursive: true })
        try {
            await reqApi('add_account', { username: ownerUser, password: ownerPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('add_account', { username: otherUser, password: otherPass, belongs: ['admins'] }, 200, adminReq)()
            await reqApi('add_vfs', {
                source: destDir, name: nodeName, can_upload: true,
                rename: { [physicalName]: displayName },
                masks: { [displayName]: { can_delete: [otherUser] } },
            }, 200, adminReq)()
            const uploaded = await reqUpload(physicalUri, x => x?.uri === physicalUri && x.publicName === displayName,
                'owned', undefined, 0, ownerReq)()
            await req(folderUri + uploaded.publicName, { status: 200, cb: data => data === 'owned' }, ownerReq)()
            await reqUpload(physicalUri + '?existing=overwrite', x => x?.uri === physicalUri, 'updated', undefined, 0, ownerReq)()
            await req(displayUri, 200, { method: 'delete', ...otherReq })()
            await writeFile(sourcePath, 'replacement')
            await reqApi('move_files', { uri_from: [UPLOAD_ROOT + physicalName], uri_to: folderUri },
                data => !data?.errors?.[0], otherReq)()
            await req(physicalUri, 404, { method: 'delete', ...ownerReq })()
            if (readFileSync(destPath, 'utf8') !== 'replacement')
                throw Error('stale alias ownership deleted another uploader\'s file')
            const shadow = await req(displayUri, 200, {
                method: 'PUT', body: 'shadow', ...ownerReq,
                headers: { 'content-length': '6', 'user-agent': WEBDAV_UA },
            })()
            if (shadow.publicName !== null)
                throw Error('upload returned a link to a different file')
            await req(displayUri, 401, {
                method: 'PUT', body: 'attack', ...ownerReq,
                headers: { 'content-length': '6', 'user-agent': WEBDAV_UA },
            })()
            await req(displayUri, 401, { method: 'delete', ...ownerReq })()
            if (readFileSync(destPath, 'utf8') !== 'replacement')
                throw Error('shadowed upload granted access to a protected alias')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: ownerUser }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: otherUser }, 200, adminReq)().catch(() => {})
            await rmAny(sourcePath)
            await rmAny(destDir)
        }
    })
    test('aliased rename overwrite clears ambiguous upload ownership', async () => {
        const id = randomId(6)
        const nodeName = `owner-collision-${id}`
        const firstName = `first-${id}.txt`
        const secondName = `second-${id}.txt`
        const displayName = `display-${id}.txt`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const firstPath = resolve(dir, firstName)
        const secondPath = resolve(dir, secondName)
        const folderUri = `/${nodeName}/`
        const firstUri = folderUri + firstName
        const secondUri = folderUri + secondName
        const displayUri = folderUri + displayName
        const ownerUser = `collision-owner-${id}`.toLocaleLowerCase()
        const ownerPass = randomId(12)
        const moverUser = `collision-mover-${id}`.toLocaleLowerCase()
        const moverPass = randomId(12)
        const adminReq = { auth, jar: {} }
        const ownerReq = { auth: `${ownerUser}:${ownerPass}`, jar: {} }
        const moverReq = { auth: `${moverUser}:${moverPass}`, jar: {} }
        await mkdir(dir, { recursive: true })
        try {
            await reqApi('add_account', { username: ownerUser, password: ownerPass }, 200, adminReq)()
            await reqApi('add_account', { username: moverUser, password: moverPass }, 200, adminReq)()
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: true,
                rename: { [firstName]: displayName, [secondName]: displayName },
                masks: { [displayName]: { can_delete: [moverUser] } },
            }, 200, adminReq)()
            await req(firstUri, 200, {
                method: 'PUT', body: 'owned', ...ownerReq,
                headers: { 'content-length': '5' },
            })()
            await writeFile(secondPath, 'replacement')
            await reqApi('rename', { uri: secondUri, dest: firstName }, 404, moverReq)()
            if (readFileSync(firstPath, 'utf8') !== 'owned' || readFileSync(secondPath, 'utf8') !== 'replacement')
                throw Error('rename through an inaccessible physical name changed files')
            await req(displayUri, 200, { method: 'delete', ...ownerReq })()
            await rmAny(secondPath)
            await req(firstUri, 200, {
                method: 'PUT', body: 'owned', ...ownerReq,
                headers: { 'content-length': '5' },
            })()
            await reqApi('rename', { uri: displayUri, dest: secondName }, 200, moverReq)()
            await writeFile(firstPath, 'new entry')
            await req(displayUri, 401, { method: 'delete', ...ownerReq })()
            if (readFileSync(firstPath, 'utf8') !== 'new entry')
                throw Error('ownership survived an ambiguous rename source')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: ownerUser }, 200, adminReq)().catch(() => {})
            await reqApi('del_account', { username: moverUser }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('VFS upload ownership does not follow symlinks', { skip: process.platform === 'win32' }, async () => {
        const id = randomId(6)
        const nodeName = `owner-symlink-${id}`
        const linkName = `protected-${id}.txt`
        const displayName = `public-${id}.txt`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const linkPath = resolve(dir, linkName)
        const targetPath = resolve(dir, displayName)
        const folderUri = `/${nodeName}/`
        const displayUri = folderUri + displayName
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await symlink(displayName, linkPath)
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: ['admins'], can_delete: false,
                rename: { [linkName]: displayName },
            }, 200, ownerReq)()
            await req(displayUri, 200, {
                method: 'PUT', body: 'uploaded', ...ownerReq,
                headers: { 'content-length': '8', 'user-agent': WEBDAV_UA },
            })()
            await req(displayUri, (_data, res) => [401, 403].includes(res.statusCode!), {
                method: 'delete', ...ownerReq,
            })()
            if (!existsSync(linkPath) || readFileSync(targetPath, 'utf8') !== 'uploaded')
                throw Error('upload ownership removed a protected symlink alias')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('case variants cannot share an upload temporary file', async () => {
        const dir = await ensureCantOverwriteDir()
        const id = randomId(6).toLowerCase()
        const lowerName = `case-${id}.txt`
        const upperName = lowerName.toUpperCase()
        const probe = resolve(dir, `probe-${id}`)
        await writeFile(probe, '')
        const caseInsensitive = existsSync(probe.toUpperCase())
        const users = [`case-a-${id}`, `case-b-${id}`] as const
        const pass = randomId(12)
        const adminReq = { auth, jar: {} }
        const tempPath = resolve(dir, UPLOAD_TEMP_PREFIX + lowerName)
        const finalPath = resolve(dir, lowerName)
        const upperTempPath = resolve(dir, UPLOAD_TEMP_PREFIX + upperName)
        const upperFinalPath = resolve(dir, upperName)
        const requests: ReturnType<typeof httpRequest>[] = []
        const oldConfig = await reqApi('get_config', {
            only: ['delete_unfinished_uploads_after', 'min_available_mb'],
        }, 200, adminReq)()
        try {
            for (const username of users)
                await reqApi('add_account', { username, password: pass, belongs: ['admins'] }, 200, adminReq)()
            if (!caseInsensitive) {
                await reqApi('set_config', {
                    values: { delete_unfinished_uploads_after: 1, min_available_mb: 0 },
                }, 200, adminReq)()
                const aborted = startUpload(lowerName, users[0])
                aborted.request.write('AAAA')
                if (!await waitFor(() => existsSync(tempPath), { timeout: 3000 })) {
                    aborted.request.end('CCCC')
                    throw Error(`aborted upload did not start: ${await aborted.response}`)
                }
                aborted.request.destroy()
                await wait(300)
                const replacement = startUpload(upperName, users[1])
                replacement.request.end('ZZZZYYYY')
                if (await replacement.response !== 200)
                    throw Error('case-distinct replacement upload failed')
                await wait(1500)
                if (existsSync(tempPath))
                    throw Error('case-distinct aborted upload lost its deletion timer')
                if (readFileSync(upperFinalPath, 'utf8') !== 'ZZZZYYYY')
                    throw Error('case-distinct replacement upload was corrupted')
                return
            }
            const first = startUpload(lowerName, users[0])
            first.request.write('AAAA')
            if (!await waitFor(() => existsSync(tempPath) && readFileSync(tempPath, 'utf8') === 'AAAA', { timeout: 3000 }))
                throw Error('first upload did not start')
            const second = startUpload(upperName, users[1])
            second.request.write('ZZZZ')
            if (await waitFor(() => readFileSync(tempPath, 'utf8') === 'ZZZZ', { interval: 20, timeout: 500 })) {
                first.request.end('CCCC')
                const firstStatus = await first.response
                await waitFor(() => existsSync(finalPath), { timeout: 3000 })
                const afterFirst = readFileSync(finalPath, 'utf8')
                second.request.end('YYYY')
                await second.response
                const changed = await waitFor(() => readFileSync(finalPath, 'utf8') !== afterFirst, { timeout: 3000 })
                throw Error(`second account shared the temporary file: first=${firstStatus}, changed=${Boolean(changed)}`)
            }
            if (await second.response !== 409)
                throw Error('case-variant upload was not rejected')
            first.request.end('CCCC')
            if (await first.response !== 200 || readFileSync(finalPath, 'utf8') !== 'AAAACCCC')
                throw Error('first upload was corrupted')

            await rmAny(finalPath)
            await reqApi('set_config', { values: { delete_unfinished_uploads_after: 2 } }, 200, adminReq)()
            const aborted = startUpload(lowerName, users[0])
            aborted.request.write('AAAA')
            if (!await waitFor(() => existsSync(tempPath) && readFileSync(tempPath, 'utf8') === 'AAAA', { timeout: 3000 }))
                throw Error('aborted upload did not start')
            aborted.request.destroy()
            await wait(300)
            const original = readFileSync(tempPath)
            const replacement = startUpload(upperName, users[1])
            replacement.request.end('ZZZZYYYY')
            if (await replacement.response !== 403)
                throw Error('case-variant replacement upload was not rejected')
            if (!readFileSync(tempPath).equals(original))
                throw Error('case-variant replacement changed unfinished content')
            if (!await waitFor(() => !existsSync(tempPath), { timeout: 3000 }))
                throw Error('rejected replacement prevented unfinished-upload cleanup')
        }
        finally {
            for (const request of requests)
                request.destroy()
            await reqApi('set_config', { values: oldConfig }, 200, adminReq)()
            for (const username of users)
                await reqApi('del_account', { username }, 200, adminReq)().catch(() => {})
            await rmAny(probe)
            await rmAny(tempPath)
            await rmAny(finalPath)
            await rmAny(upperTempPath)
            await rmAny(upperFinalPath)
            await rmAny(dir)
        }

        function startUpload(name: string, username: string) {
            let request: ReturnType<typeof httpRequest>
            const response = new Promise<number | undefined>(resolve => {
                request = httpRequest(BASE_URL + CANT_OVERWRITE_URI + name, {
                    method: 'PUT', auth: `${username}:${pass}`,
                    headers: { 'content-length': '8', connection: 'close' },
                }, res => {
                    res.resume()
                    res.on('end', () => resolve(res.statusCode))
                }).on('error', () => resolve(undefined))
                requests.push(request)
            })
            return { request: request!, response }
        }
    })
    test('long filenames sharing an upload temporary file are serialized', async () => {
        const nodeName = `long-upload-${randomId(6)}`
        const suffix = 'x'.repeat(196) + '.txt'
        const firstName = 'a' + suffix
        const secondName = 'b' + suffix
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const firstUri = `${UPLOAD_ROOT}${nodeName}/${firstName}`
        const secondUri = `${UPLOAD_ROOT}${nodeName}/${secondName}`
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + suffix)
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', {
            parent: UPLOAD_ROOT, source: `../tmp/${nodeName}`, name: nodeName,
            can_upload: ['admins'], can_delete: true,
        }, 200, ownerReq)()
        try {
            const first = reqUpload(firstUri, 200, makeReadableThatTakes(600), undefined, 0, ownerReq)()
            if (!await waitFor(() => existsSync(temp), { timeout: 3000 }))
                throw Error('first long-name upload did not start')
            await reqUpload(secondUri, 409, 'replacement', undefined, 0, ownerReq)()
            await first
            await req(firstUri, { status: 200, cb: data => data === BIG_CONTENT }, ownerReq)()
            await req(firstUri, 200, { ...ownerReq, method: 'DELETE' })()
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + nodeName] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload.path bypass', async () => {
        const name = 'no-upload'
        const targetDir = resolve(UPLOAD_DISK_ROOT, name)
        try {
            await execP(`curl -g -s -u ${auth} -F "upload=@${SAMPLE_FILE_PATH};filename=${name}/evil.txt" ${BASE_URL}${UPLOAD_ROOT}`)
            if (existsSync(resolve(targetDir, 'evil.txt')))
                throw "file created"
        }
        finally {
            await rmAny(targetDir)
        }
    })
    test('upload.existing.skip', async () => {
        const filePath = resolve(UPLOAD_DISK_ROOT, UPLOAD_RELATIVE)
        const before = statSync(filePath).size
        await reqUpload(UPLOAD_DEST + '?existing=skip', 409)()
        const after = statSync(filePath).size
        if (after !== before)
            throw "size changed"
    })
    test('upload.crossing', reqUpload(UPLOAD_DEST.replace(UPLOAD_DIR, '../..'), 404))
    test('upload.overlap', async () => {
        const name = `overlap-${randomId(6)}.txt`
        const dest = `${UPLOAD_ROOT}${UPLOAD_DIR}/${name}`
        const temp = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, UPLOAD_TEMP_PREFIX + name)
        const body = new PassThrough()
        const first = reqUpload(dest, 200, body, 2)()
        body.write('a')
        try {
            // wait for the server to reserve the upload and hold the body open until the competing request finishes
            const started = await Promise.race([
                waitFor(() => existsSync(temp), { interval: 25, timeout: 3000 }),
                first.then(() => false),
            ])
            assert.ok(started, 'first upload did not start')
            await reqUpload(dest, 409, 'b')()
        }
        finally {
            body.end('b')
            await first.finally(() => rmAny(uploadUriToPath(dest)))
        }
    })
    test('upload.concurrent', async () => {
        const uploads = _.times(4, i => {
            const name = `concurrent-${i}.bin`
            const body = new PassThrough()
            const data = BIG_CONTENT.slice(0, BIG_CONTENT.length / (i + 1))
            const request = reqUpload(UPLOAD_ROOT + UPLOAD_DIR + '/' + name, 200, body, data.length)()
            body.write(data[0])
            return { body, data, request, temp: resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, UPLOAD_TEMP_PREFIX + name) }
        })
        const completed = Promise.all(uploads.map(x => x.request))
        try {
            // keep all four bodies open until the server has accepted them, independently of disk throughput
            assert.ok(await Promise.race([
                waitFor(() => uploads.every(x => try_(() => statSync(x.temp).size) === 1), { timeout: 5000 }),
                completed.then(() => false),
            ]), 'four uploads must be active together')
        }
        finally {
            for (const { body, data } of uploads) body.end(data.slice(1))
            await completed
        }
    })
    test('upload.interrupted', async () => {
        const fn = resolve(UPLOAD_DISK_ROOT, UPLOAD_RELATIVE.replace('/', '/' + UPLOAD_TEMP_PREFIX))
        await rm(fn, {force: true})
        const neededTime = 600
        const makeAbortedRequest = (afterMs: number) => {
            const r = reqUpload(UPLOAD_DEST + '?supposedToAbort' /*to recognize in the logs*/, 0, makeReadableThatTakes(neededTime))()
            setTimeout(r.abort, afterMs)
            return r.catch(() => {}) // wait for it to fail
                .then(() => wait(500)) // aborted requests don't guarantee that the server has finished and released the file, so we wait some arbitrary time
        }
        const timeFirstRequest = neededTime * .5 // not enough to finish
        await makeAbortedRequest(timeFirstRequest)
        const getTempSize = () => try_(() => statSync(fn)?.size)
        const size = getTempSize()
        if (!size) // temp file is left, not empty
            throw "missing temp file"
        await reqUpload(UPLOAD_DEST + '?resume=0!', 412)()
        await makeAbortedRequest(timeFirstRequest * 1.5) // upload more than r1
        if (!(size < getTempSize()!)) // should be increased, as secondary temp file got bigger and replaced primary one
            throw `temp file not enlarged, it was ${size} and now it's ${getTempSize()}`
        await reqUpload(UPLOAD_DEST, 200, makeReadableThatTakes(0))() // quickly complete the upload, and check for final size
        if (getTempSize())
            throw "temp file should be cleared"
        // test resume
        await makeAbortedRequest(timeFirstRequest)
        const partial = getTempSize()
        if (!partial)
            throw "partial file missing"
        await reqUpload(UPLOAD_DEST, 200, Readable.from(BIG_CONTENT.slice(partial)), BIG_CONTENT.length, partial)()
    })
    test('upload.interrupted cleanup requires owner or delete permission', async () => {
        const name = `unfinished-cleanup-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const dest = `${UPLOAD_ROOT}${name}/unfinished.txt`
        const tempName = UPLOAD_TEMP_PREFIX + 'unfinished.txt'
        const temp = resolve(dir, tempName)
        const tempUri = `${UPLOAD_ROOT}${name}/${pathEncode(tempName)}`
        // use a dedicated session because other suites may change the shared test jar
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { parent: UPLOAD_ROOT, source: `../tmp/${name}`, name, can_upload: ['admins'], can_delete: false }, 200, ownerReq)()
        try {
            await makeAbortedUpload()
            await req(tempUri, 404, { method: 'delete', jar: {} })()
            if (!existsSync(temp))
                throw "temp file removed without permission"
            let deleted = false
            await waitFor(async () => { // client abort does not wait for the server to publish ownership
                await req(tempUri, (_body, res) => {
                    deleted = res.statusCode === 200
                    return deleted || res.statusCode === 403
                }, { method: 'delete', ...ownerReq })()
                return deleted
            }, { interval: 50, timeout: 3000 })
            if (!deleted)
                throw Error('unfinished upload ownership was not published')
            if (existsSync(temp))
                throw "temp file not removed"
        }
        finally {
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }

        async function makeAbortedUpload() {
            await rmAny(temp)
            const body = new PassThrough()
            const request = reqUpload(dest, 0, body, 2, 0, ownerReq)()
            body.write('a')
            try {
                assert.ok(await Promise.race([
                    waitFor(() => try_(() => statSync(temp).size) === 1, { timeout: 5000 }),
                    request.then(() => false),
                ]), 'first byte did not reach the temporary file')
            }
            finally {
                request.abort()
                body.destroy()
                await request.catch(() => {})
            }
        }
    })
    test('unfinished upload reuse requires owner or delete permission', async () => {
        const name = `unfinished-reuse-${randomId(6)}`
        const otherUser = `unfinished-other-${randomId(6)}`.toLowerCase()
        const otherPass = `pw-${randomId(8)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const rootUri = `/${name}`
        const dest = `${rootUri}/unfinished.txt`
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + 'unfinished.txt')
        const ownerReq = { auth, jar: {} }
        const otherReq = { auth: `${otherUser}:${otherPass}`, jar: {} }
        const first = 'owner-'
        const rest = 'continued'
        const complete = first + rest
        await mkdir(dir, { recursive: true })
        await reqApi('add_account', { username: otherUser, password: otherPass }, 200, ownerReq)()
        await reqApi('add_vfs', {
            parent: '/', source: dir, name, can_see: true, can_list: true,
            can_upload: [username, otherUser], can_delete: false,
        }, 200, ownerReq)()
        try {
            await reqUpload(`${dest}?partial=${complete.length}`, 204, first, undefined, 0, ownerReq)()
            const original = readFileSync(temp)
            await reqUpload(dest, 404, 'replacement', undefined, 0, otherReq)()
            await reqUpload(dest, 404, rest, complete.length, first.length, otherReq)()
            if (!readFileSync(temp).equals(original))
                throw Error('foreign upload changed unfinished content')
            await reqUpload(dest, (_data, res) => {
                if (res.statusCode !== 200)
                    throw Error(`expected owner resume 200, got ${res.statusCode}`)
            }, rest, complete.length, first.length, ownerReq)()
            if (readFileSync(resolve(dir, 'unfinished.txt'), 'utf8') !== complete)
                throw Error('owner resume changed content')
        }
        finally {
            await reqApi('del_account', { username: otherUser }, 200, ownerReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [rootUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('split upload continuation is independent of own-delete hours', async () => {
        const name = `split-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/file.txt`
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['own_upload_delete_hours'] }, 200, adminReq)()
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: true, can_delete: false }, 200, adminReq)()
        try {
            for (const hours of [0, 0.000001]) {
                const ownerReq = { jar: {} }
                await reqApi('refresh_session', {}, 200, ownerReq)()
                await reqApi('set_config', { values: { own_upload_delete_hours: hours } }, 200, adminReq)()
                await reqUpload(`${uri}?partial=3`, 204, 'a', undefined, 0, ownerReq)()
                await wait(30) // let the short delete grant expire before continuing the same upload
                await reqUpload(`${uri}?partial=3`, 204, 'b', 2, 1, ownerReq)()
                await reqUpload(uri, (_data, res) => res.statusCode === 200, 'c', 3, 2, ownerReq)()
                if (readFileSync(resolve(dir, 'file.txt'), 'utf8') !== 'abc')
                    throw Error('split upload content changed')
                await wait(30)
                await req(uri, 403, { method: 'delete', ...ownerReq })()
                await rm(resolve(dir, 'file.txt'))
            }
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('del_vfs', { uris: [`/${name}/`] }, 200, adminReq)()
            await rmAny(dir)
        }
    })
    test('upload temporary files honor file-only permission masks', async () => {
        const name = `temp-file-mask-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const uri = `/${name}/file.txt`
        const adminReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await writeFile(resolve(dir, UPLOAD_TEMP_PREFIX + 'file.txt'), 'a')
        await reqApi('add_vfs', {
            source: dir, name, can_upload: true, can_delete: false,
            masks: { '*|files|': { can_delete: true } },
        }, 200, adminReq)()
        try {
            await reqUpload(uri, 404, 'b', 2, 1, { jar: {} })()
            await reqUpload(uri, (_data, res) => res.statusCode === 200, 'b', 2, 1, adminReq)()
            if (readFileSync(resolve(dir, 'file.txt'), 'utf8') !== 'ab')
                throw Error('authorized file-mask resume changed content')
        }
        finally {
            await reqApi('del_vfs', { uris: [`/${name}/`] }, 200, adminReq)()
            await rmAny(dir)
        }
    })
    test('paused upload keep-alive survives immediate cleanup and requires its owner', async () => {
        const name = `pause-keepalive-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const folderUri = `/${name}/`
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['delete_unfinished_uploads_after'] }, 200, adminReq)()
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: true, can_delete: false }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { delete_unfinished_uploads_after: 0 } }, 200, adminReq)()
            await reqApi('keep_upload_alive', { id: 1 }, 400, adminReq)()
            await reqApi('keep_upload_alive', { id: '' }, 404, adminReq)()
            for (const authenticated of [true, false]) {
                const ownerReq = { auth: authenticated ? auth : undefined, jar: {} }
                const foreignReq = { jar: {} }
                await reqApi('refresh_session', {}, 200, ownerReq)()
                await reqApi('refresh_session', {}, 200, foreignReq)()
                const id = randomId(20)
                const filename = `${authenticated}.txt`
                const dest = folderUri + filename
                const temp = resolve(dir, UPLOAD_TEMP_PREFIX + filename)
                const body = new Readable({ read() {} })
                const sending = reqUpload(`${dest}?id=${id}`, 0, body, 8, 0, ownerReq)()
                body.push('AAAA')
                try {
                    assert.ok(await waitFor(() => existsSync(temp) && statSync(temp).size === 4, { timeout: 3000 }))
                    await reqApi('keep_upload_alive', { id }, 403, foreignReq)()
                    await reqApi('keep_upload_alive', { id: randomId(20) }, 404, ownerReq)()
                    await reqApi('keep_upload_alive', { id }, 200, ownerReq)()
                }
                finally {
                    sending.abort()
                    body.destroy()
                    await sending.catch(() => {})
                }
                await wait(1100)
                assert.equal(readFileSync(temp, 'utf8'), 'AAAA')
                await reqApi('keep_upload_alive', { id }, 403, foreignReq)()
                await reqApi('keep_upload_alive', { id }, 200, ownerReq)()
                await rename(temp, temp + '.held')
                await writeFile(temp, 'replacement')
                await reqApi('keep_upload_alive', { id }, 404, ownerReq)()
                assert.equal(readFileSync(temp, 'utf8'), 'replacement')
                await rmAny(temp)
                await rename(temp + '.held', temp)
                await req(`${dest}?id=${id}&resume=4`, 200, {
                    method: 'PUT', body: 'BBBB', headers: { 'content-length': '4' }, ...ownerReq,
                })()
                assert.equal(readFileSync(resolve(dir, filename), 'utf8'), 'AAAABBBB')
                await reqApi('keep_upload_alive', { id }, 404, ownerReq)()

                const unprotected = new Readable({ read() {} })
                const abandoned = reqUpload(`${dest}?id=${id}`, 0, unprotected, 8, 0, ownerReq)()
                unprotected.push('CCCC')
                try {
                    assert.ok(await waitFor(() => existsSync(temp) && statSync(temp).size === 4, { timeout: 3000 }))
                }
                finally {
                    abandoned.abort()
                    unprotected.destroy()
                    await abandoned.catch(() => {})
                }
                assert.ok(await waitFor(() => !existsSync(temp), { timeout: 3000 }))
            }
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('partial upload expires as unfinished', async () => {
        const name = `partial-expiry-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const folderUri = `/${name}/`
        const dest = `${folderUri}unfinished.txt?partial=1`
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + 'unfinished.txt')
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['delete_unfinished_uploads_after'] }, 200, adminReq)()
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: ['admins'], can_delete: false }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { delete_unfinished_uploads_after: 30 * 24 * 60 * 60 } }, 200, adminReq)()
            await reqUpload(dest, 204, 'x', undefined, 0, adminReq)()
            await wait(100)
            if (!existsSync(temp))
                throw Error('long partial-upload retention expired immediately')
            await reqApi('set_config', { values: { delete_unfinished_uploads_after: 0 } }, 200, adminReq)()
            await reqUpload(dest, 204, 'x', undefined, 0, adminReq)()
            if (!await waitFor(() => !existsSync(temp), { timeout: 3000 }))
                throw Error('expired partial upload was not deleted')
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('fresh upload clears stale unfinished ownership', async () => {
        const name = `stale-unfinished-owner-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const folderUri = `/${name}/`
        const dest = `${folderUri}unfinished.txt`
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + 'unfinished.txt')
        const tempUri = `${folderUri}${pathEncode(basename(temp))}`
        const adminReq = { auth, jar: {} }
        const ownerJar = {}
        const otherJar = {}
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: true, can_delete: false }, 200, adminReq)()
        try {
            await reqApi('refresh_session', {}, 200, { jar: ownerJar })()
            await reqApi('refresh_session', {}, 200, { jar: otherJar })()
            await reqUpload(`${dest}?partial=1`, 204, 'old', undefined, 0, { jar: ownerJar })()
            await rm(temp) // simulate cleanup that removed the file but left its persistent ownership record
            const replacement = reqUpload(dest, (_data, res) => res.statusCode === 200,
                makeReadableThatTakes(600), undefined, 0, { jar: otherJar })()
            if (!await waitFor(() => existsSync(temp), { timeout: 3000 }))
                throw Error('replacement upload did not start')
            await req(tempUri, 404, { method: 'delete', jar: ownerJar })()
            await replacement
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, adminReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('unfinished upload cannot overwrite an explicit VFS child source', async () => {
        const id = randomId(6)
        const nodeName = `unfinished-child-${id}`
        const filename = 'unfinished.txt'
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + filename)
        const folderUri = `/${nodeName}/`
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await writeFile(temp, 'protected')
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: ['admins'], can_delete: true,
                children: [{ source: temp, name: 'protected-temp.txt' }],
            }, 200, ownerReq)()
            await req(folderUri + filename, 403, {
                method: 'PUT', body: 'replacement', ...ownerReq,
                headers: { 'content-length': '11' },
            })()
            if (readFileSync(temp, 'utf8') !== 'protected')
                throw Error('explicit VFS child source was overwritten')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('unfinished upload cannot overwrite an aliased explicit VFS child source', { skip: process.platform === 'win32' }, async () => {
        const id = randomId(6)
        const nodeName = `unfinished-child-alias-${id}`
        const filename = 'unfinished.txt'
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + filename)
        const alias = resolve(dir, 'protected-temp-link.txt')
        const folderUri = `/${nodeName}/`
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await writeFile(temp, 'protected')
        await symlink(basename(temp), alias)
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: ['admins'], can_delete: true,
                children: [{ source: alias, name: 'protected-temp.txt' }],
            }, 200, ownerReq)()
            await req(folderUri + filename, 403, {
                method: 'PUT', body: 'replacement', ...ownerReq,
                headers: { 'content-length': '11' },
            })()
            if (readFileSync(temp, 'utf8') !== 'protected')
                throw Error('aliased explicit VFS child source was overwritten')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('aborted upload ownership cannot attach to a shadowed VFS alias', async () => {
        const id = randomId(6)
        const nodeName = `unfinished-alias-${id}`
        const dir = resolve(UPLOAD_DISK_ROOT, nodeName)
        const filename = 'unfinished.txt'
        const tempName = UPLOAD_TEMP_PREFIX + filename
        const victimName = `victim-${id}.txt`
        const victim = resolve(dir, victimName)
        const temp = resolve(dir, tempName)
        const folderUri = `/${nodeName}/`
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await writeFile(victim, 'protected')
        try {
            await reqApi('add_vfs', {
                source: dir, name: nodeName, can_upload: ['admins'], can_delete: false,
                rename: { [victimName]: tempName },
            }, 200, ownerReq)()
            const upload = reqUpload(folderUri + filename, 0, makeReadableThatTakes(600), undefined, 0, ownerReq)()
            setTimeout(upload.abort, 300)
            await upload.catch(() => {})
            if (!await waitFor(() => existsSync(temp), { timeout: 3000 }))
                throw Error('missing aborted upload')
            await req(folderUri + pathEncode(tempName), (_data, res) => [401, 403].includes(res.statusCode!), {
                method: 'delete', ...ownerReq,
            })()
            if (readFileSync(victim, 'utf8') !== 'protected')
                throw Error('aborted upload ownership deleted a shadowed VFS alias')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('unfinished upload reuse requires owner or delete permission', async () => {
        const name = `unfinished-reuse-${randomId(6)}`
        const otherUser = `unfinished-other-${randomId(6)}`.toLowerCase()
        const otherPass = `pw-${randomId(8)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const dest = `${UPLOAD_ROOT}${name}/unfinished.txt`
        const temp = resolve(dir, UPLOAD_TEMP_PREFIX + 'unfinished.txt')
        const ownerReq = { auth, jar: {} }
        const otherReq = { auth: `${otherUser}:${otherPass}`, jar: {} }
        const first = 'owner-'
        const rest = 'continued'
        const complete = first + rest
        await mkdir(dir, { recursive: true })
        await reqApi('add_account', { username: otherUser, password: otherPass }, 200, ownerReq)()
        await reqApi('add_vfs', {
            parent: UPLOAD_ROOT, source: `../tmp/${name}`, name,
            can_upload: [username, otherUser], can_delete: false,
        }, 200, ownerReq)()
        try {
            await reqUpload(`${dest}?partial=${complete.length}`, 204, first, undefined, 0, ownerReq)()
            const original = readFileSync(temp)
            await reqUpload(dest, 404, 'replacement', undefined, 0, otherReq)()
            await reqUpload(dest, 404, rest, complete.length, first.length, otherReq)()
            if (!readFileSync(temp).equals(original))
                throw Error('foreign upload changed unfinished content')
            await reqUpload(dest, 200, rest, complete.length, first.length, ownerReq)()
            if (readFileSync(resolve(dir, 'unfinished.txt'), 'utf8') !== complete)
                throw Error('owner resume changed content')
        }
        finally {
            await reqApi('del_account', { username: otherUser }, 200, ownerReq)().catch(() => {})
            await reqApi('del_vfs', { uris: [UPLOAD_ROOT + name] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('anonymous upload can delete own unfinished upload', async () => {
        const name = `anon-unfinished-cleanup-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const jar = {}
        const folderUri = `/${name}/`
        const dest = `${folderUri}unfinished.txt`
        const tempName = UPLOAD_TEMP_PREFIX + 'unfinished.txt'
        const temp = resolve(dir, tempName)
        const tempUri = `${folderUri}${pathEncode(tempName)}`
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: true, can_delete: false }, 200)()
        try {
            await reqApi('refresh_session', {}, 200, { jar })()
            const r = reqUpload(dest, 0, makeReadableThatTakes(600), undefined, 0, { jar })()
            setTimeout(r.abort, 300)
            await r.catch(() => {})
            if (!existsSync(temp))
                throw "missing temp file"
            let deleted = false
            await waitFor(async () => { // client abort does not wait for the server to publish ownership
                await req(tempUri, (_body, res) => {
                    deleted = res.statusCode === 200
                    return deleted || res.statusCode === 403
                }, { method: 'delete', jar })()
                return deleted
            }, { interval: 50, timeout: 3000 })
            if (!deleted)
                throw Error('unfinished upload ownership was not published')
        }
        finally {
            await reqApi('del_vfs', { uris: [folderUri] }, 200)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('upload.interrupted owner is cleared after resume completes', async () => {
        const name = `unfinished-resume-cleanup-${randomId(6)}`
        const dir = resolve(UPLOAD_DISK_ROOT, name)
        const folderUri = `/${name}/`
        const dest = `${folderUri}unfinished.txt`
        const tempName = UPLOAD_TEMP_PREFIX + 'unfinished.txt'
        const temp = resolve(dir, tempName)
        const tempUri = `${folderUri}${pathEncode(tempName)}`
        // use a dedicated session because other suites may change the shared test jar
        const ownerReq = { auth, jar: {} }
        await mkdir(dir, { recursive: true })
        await reqApi('add_vfs', { source: dir, name, can_upload: ['admins'], can_delete: false }, 200, ownerReq)()
        try {
            const r = reqUpload(dest, 0, makeReadableThatTakes(600), undefined, 0, ownerReq)()
            setTimeout(r.abort, 300)
            await r.catch(() => {})
            await wait(500)
            const partial = statSync(temp).size
            await reqUpload(dest, (_data, res) => res.statusCode === 200,
                Readable.from(BIG_CONTENT.slice(partial)), BIG_CONTENT.length, partial, ownerReq)()
            await writeFile(temp, 'new temp')
            await req(tempUri, 403, { method: 'delete', ...ownerReq })()
        }
        finally {
            await req(dest, 200, { method: 'delete', ...ownerReq })().catch(() => {})
            await reqApi('del_vfs', { uris: [folderUri] }, 200, ownerReq)().catch(() => {})
            await rmAny(dir)
        }
    })
    test('rename.backslash', async () => {
        await reqApi('rename', { uri: UPLOAD_DEST, dest: 'sub\\file' }, process.platform === 'win32' ? 403 : 200)()
        const d = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR)
        await rename(resolve(d, 'sub\\file'), resolve(d, basename(UPLOAD_DEST))).catch(() => {})
    })
    const renameTo = 'z'
    test('rename.ok', reqApi('rename', { uri: UPLOAD_DEST, dest: renameTo }, 200))
    test('delete.miss renamed', req(UPLOAD_DEST, 404, { method: 'delete' }))
    test('delete.ok', async () => {
        const fn = resolve(UPLOAD_DISK_ROOT, dirname(UPLOAD_RELATIVE), renameTo)
        if (!existsSync(fn))
            throw "missing file"
        await req(dirname(UPLOAD_DEST) + '/' + renameTo, 200, { method: 'delete' })()
        if (existsSync(fn))
            throw "not deleted"
    })
    test('reupload', reqUpload(UPLOAD_DEST, 200))
    test('delete.method', req(UPLOAD_DEST, 200, { method: 'DELETE' }))
    test('delete.miss deleted', req(UPLOAD_DEST, 404, { method: 'delete' }))
    test('rename.tricky chars', async () => {
        const dest = trickyChars
        await mkdir(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR), { recursive: true })
        const fn = resolve(UPLOAD_DISK_ROOT, UPLOAD_RELATIVE)
        await writeFile(fn, 'z')
        try {
            await reqApi('rename', { uri: UPLOAD_DEST, dest }, 200)() // dest is not encoded
            await reqApi('rename', { uri: dirname(UPLOAD_DEST) + '/' + pathEncode(dest), dest: basename(UPLOAD_DEST) }, 200)()
        }
        finally { await rm(fn) }
    })
    const declaredSize = BIG_CONTENT.length / 2
    test('upload.too much', reqUpload(UPLOAD_DEST, (x,res)=> {
        if (res instanceof ClientRequest) return // Node may close the connection when the body exceeds Content-Length
        if (res.statusCode === 400) return // status 400 is caused by nodejs itself, intercepting the mismatch, but it's probably an unreliable race condition
        if (res.statusCode !== 200) // it happened sometimes that node didn't block (can't replicate). In such case we should get a 200 with a file the size of declaredSize.
            throw `expected 200, got ${res.statusCode}`
        const size = try_(() => statSync(resolve(UPLOAD_DISK_ROOT, UPLOAD_RELATIVE)).size)
        if (size !== declaredSize)
            throw `expected ${declaredSize}, got ${size}`
    }, BIG_CONTENT, declaredSize))
    test('upload.free space', async () => {
        const res = statfsSync(ROOT)
        const free = res.bavail * res.bsize
        const fakeSize = Math.round(free * 0.51)
        const r1 = reqUpload(`${UPLOAD_ROOT}${UPLOAD_DIR}/free1`, 400, makeReadableThatTakes(1000), fakeSize)()
        const temp = resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR, UPLOAD_TEMP_PREFIX + 'free1')
        try {
            if (!await waitFor(() => existsSync(temp), { timeout: 3000 }))
                throw Error('first upload did not start')
            await req(`${UPLOAD_ROOT}${UPLOAD_DIR}/free2?simulate=${fakeSize}`, 507, { method: 'PUT' })()
        }
        finally {
            r1.abort()
            await r1.catch(() => {})
        }
    })
    test('max_dl.account', async () => {
        const uri = `${UPLOAD_ROOT}${UPLOAD_DIR}/big`
        await reqUpload(uri, 200, sizedStream(DOWNLOAD_SIZE), DOWNLOAD_SIZE)()
        await testMaxDl(uri, 2, 1)
    })
    test('logout', async () => {
        await reqApi('get_accounts', {}, 200)() // we're admin
        await reqApi('logout', {}, 401)()
        await reqApi('get_accounts', {}, 401)() // no more
    })
    after(() => rmAny(resolve(UPLOAD_DISK_ROOT, UPLOAD_DIR)))
})

describe('admin', () => {
    test('directory cache watches disk while VFS permissions and file access stay live', async () => {
        const name = `directory-cache-${randomId(6)}`
        const uri = `/${name}/`
        const dir = await mkdtemp(join(tmpdir(), name + '-'))
        const initial = join(dir, 'initial.txt')
        const watched = join(dir, 'watched.txt')
        const casedDir = join(dir, 'Docs')
        const lateParent = await mkdtemp(join(tmpdir(), name + '-late-'))
        const lateSource = join(lateParent, 'media', 'FILM')
        const lateName = name + '-late'
        const lateUri = `/${lateName}/`
        const adminReq = { auth, jar: {} }
        const oldCache = (await reqApi('get_config', { only: ['vfs'] }, 200, adminReq)()).vfs.directory_cache
        await writeFile(initial, 'before')
        if (process.platform === 'win32') {
            await mkdir(casedDir)
            await writeFile(join(casedDir, 'initial.txt'), 'before')
        }
        try {
            await reqApi('set_vfs', { uri: '/', props: { directory_cache: false } }, 200, adminReq)()
            await mkdir(lateSource, { recursive: true })
            await writeFile(join(lateSource, 'mounted.txt'), 'mounted')
            await reqApi('add_vfs', { source: lateSource, name: lateName, can_list: true }, 200, adminReq)()
            await rm(join(lateParent, 'media'), { recursive: true, force: true })
            await reqApi('set_vfs', { uri: '/', props: { directory_cache: 'watch' } }, 200, adminReq)()
            const baseline = await waitFor(async () => {
                const status = await reqApi('get_directory_cache_status', {}, 200, adminReq)()
                return status.enabled && status.directories || undefined
            }, { timeout: 5000 })
            if (!baseline)
                throw Error('directory cache did not start')
            await reqList('/', { outList: [lateName + '/'] }, { search: lateName }, { jar: {} })()
            await reqApi('add_vfs', { source: dir, name, can_list: ['admins'], can_upload: ['admins'], can_delete: ['admins'] }, 200, adminReq)()
            if (!await waitFor(async () => {
                const status = await reqApi('get_directory_cache_status', {}, 200, adminReq)()
                return status.directories > baseline
            }, { timeout: 5000 }))
                throw Error('directory cache did not scan the added VFS source')

            await reqList(uri, 401, undefined, { jar: {} })()
            await reqApi('set_vfs', { uri, props: { can_list: true } }, 200, adminReq)()
            await reqList(uri, { inList: ['initial.txt'] }, undefined, { jar: {} })()
            const cached = await reqApi('get_file_list', { uri, search: 'initial' }, 200, { jar: {} })()
            const uncached = await reqApi('get_file_list', { uri, search: 'initial', cache: 'no' }, 200, { jar: {} })()
            // parallel traversal can return matches from different folders in either order
            for (const result of [cached, uncached])
                result.list = _.sortBy(result.list, 'n')
            assert.deepEqual(_.map(cached.list, 'n'), process.platform === 'win32' ? ['Docs/initial.txt', 'initial.txt'] : ['initial.txt'])
            assert.deepEqual(cached, uncached)

            await writeFile(initial, 'after')
            await req(uri + 'initial.txt', /^after$/, { jar: {} })()

            await req(uri + 'initial.txt', 207, {
                method: 'PROPPATCH', auth, jar: {},
                headers: { 'content-type': 'text/xml', 'user-agent': WEBDAV_UA },
                body: WEBDAV_PROPPATCH_BODY,
            })()
            await req(uri, /Mon, 04 May 2026 10:00:00 GMT/, {
                method: 'PROPFIND', auth, jar: {}, headers: { depth: '1' },
            })()

            await writeFile(watched, 'seen through watcher')
            if (!await waitFor(async () => {
                const list = await reqApi('get_file_list', { uri }, 200, { jar: {} })()
                return isInList(list, 'watched.txt')
            }, { interval: 50, timeout: 5000 }))
                throw Error('directory cache did not apply a filesystem event')

            await reqApi('create_folder', { uri, name: 'created-through-api' }, 200, adminReq)()
            await reqList(uri, { inList: ['created-through-api/'] }, undefined, { jar: {} })()
            await reqApi('mkdir', { path: join(dir, 'created-through-admin-api') }, 200, adminReq)()
            await reqList(uri, { inList: ['created-through-admin-api/'] }, undefined, { jar: {} })()

            if (process.platform === 'win32') {
                await reqList(uri + 'Docs/', { inList: ['initial.txt'] }, undefined, { jar: {} })()
                await reqApi('create_folder', { uri: uri + 'docs/', name: 'created-with-other-case' }, 200, adminReq)()
                await reqList(uri + 'Docs/', { inList: ['created-with-other-case/'] }, undefined, { jar: {} })()
            }

            await wait(500) // the source must appear after its initial cache attempt
            const beforeMount = await reqApi('get_directory_cache_status', {}, 200, adminReq)()
            await mkdir(lateSource, { recursive: true })
            await writeFile(join(lateSource, 'mounted.txt'), 'mounted')
            if (!await waitFor(async () => {
                const status = await reqApi('get_directory_cache_status', {}, 200, adminReq)()
                return status.directories > beforeMount.directories
            }, { timeout: 5000 }))
                throw Error('directory cache did not detect an appearing source')
            await reqList(lateUri, { inList: ['mounted.txt'] }, undefined, { jar: {} })()
        }
        finally {
            await reqApi('del_vfs', { uris: [uri, lateUri] }, 200, adminReq)().catch(() => {})
            await reqApi('set_vfs', { uri: '/', props: { directory_cache: oldCache ?? null } }, 200, adminReq)().catch(() => {})
            await reqApi('get_directory_cache_status', {}, 200, adminReq)().catch(() => {})
            await Promise.all([dir, lateParent].map(path => rm(path, { recursive: true, force: true })))
        }
    })
    test('folder size avoids symlink cycles', { skip: process.platform === 'win32' }, async () => {
        const root = await mkdtemp(resolve(UPLOAD_DISK_ROOT, 'walk-cycle-'))
        try {
            await mkdir(join(root, 'dir'))
            await symlink('..', join(root, 'dir/loop'))
            await reqApi('calculate_folder_size', {
                uri: UPLOAD_ROOT + basename(root),
                id: randomId(6),
            }, res => res?.folders === 2 && res?.files === 0, { auth, jar: {}, timeout: 1000 })()
        }
        finally {
            await rm(root, { recursive: true, force: true })
        }
    })
    test('add folder', async () => {
        const name = 'added'
        try {
            await reqApi('add_vfs', { source: '.', name, can_see: { this: false, children: true } }, 200, { auth })() // add an invisible folder
            await reqList(name, { inList: ['plugins/'] })()
        }
        finally {
            await reqApi('del_vfs', { uris: ['/'+name] }, data => data?.errors?.[0] === 0, { auth })() // remove
        }
    })
    for (const useJunction of [false, true])
    test('windows subfolders remain browsable' + (useJunction ? ' through junction' : ''), { skip: process.platform !== 'win32' }, async t => {
        const root = await mkdtemp(join(tmpdir(), 'hfs-junction-'))
        const target = join(root, 'Administrator', 'Music')
        const folder = useJunction ? join(root, 'Music Junction') : target
        const name = `junction-${randomId(6)}`
        try {
            for (const album of ['Album One', 'Album Two']) {
                await mkdir(join(target, album), { recursive: true })
                await writeFile(join(target, album, 'track.txt'), 'music')
            }
            if (useJunction)
                await symlink(target, folder, 'junction')
            const short = fswin.convertPathSync(folder)
            if (!short || short === folder)
                return t.skip('volume does not provide an 8.3 alias')
            for (const source of [folder, short]) {
                await reqApi('add_vfs', { source, name }, 200, { auth })()
                await reqList(`/${name}/`, { inList: ['Album One/', 'Album Two/'] })()
                for (const album of ['Album One', 'Album Two']) {
                    const uri = `/${name}/${pathEncode(album)}/`
                    await reqList(uri, { inList: ['track.txt'] })()
                    await req(uri + 'track.txt', /music/)()
                }
                await reqApi('del_vfs', { uris: [`/${name}/`] }, 200, { auth })()
            }
        }
        finally {
            await reqApi('del_vfs', { uris: [`/${name}/`] }, 200, { auth })().catch(() => {})
            await rmAny(root)
        }
    })
    for (const junction of [false, true])
    test('windows short names preserve VFS permissions' + (junction ? ' through junction' : ''), { skip: process.platform !== 'win32' }, async t => {
        const parentName = `short-name-${randomId(6)}`
        const childName = `Very Secret Directory ${randomId(6)}`
        const virtualName = `Private ${randomId(6)}`
        const collisionName = `Collision Secret ${randomId(6)}`
        const publicName = `Public Directory ${randomId(6)}`
        const renamedName = `Renamed Secret ${randomId(6)}`
        const renamedDisplay = `Private ${randomId(6)}`
        const parentUri = `/${parentName}/`
        const root = resolve(tmpdir(), parentName)
        const parentPath = junction ? join(root, 'Music Junction') : root
        if (junction) {
            const target = join(root, 'Music Storage')
            await mkdir(target, { recursive: true })
            await symlink(target, parentPath, 'junction')
        }
        const childPath = join(parentPath, childName)
        const collisionPath = join(parentPath, collisionName)
        const publicPath = join(parentPath, publicName)
        const renamedPath = join(parentPath, renamedName)
        await Promise.all([childPath, collisionPath, publicPath, renamedPath].map(path => mkdir(path, { recursive: true })))
        await writeFile(join(childPath, 'secret.txt'), 'secret')
        await writeFile(join(collisionPath, 'marker.txt'), 'secret')
        await writeFile(join(publicPath, 'marker.txt'), 'public')
        await writeFile(join(renamedPath, 'marker.txt'), 'renamed')
        try {
            const shortPath = fswin.convertPathSync(childPath)
            const shortName = shortPath && basename(shortPath)
            const collisionShortPath = fswin.convertPathSync(collisionPath)
            const collisionShortName = collisionShortPath && basename(collisionShortPath)
            const renamedShortPath = fswin.convertPathSync(renamedPath)
            const renamedShortName = renamedShortPath && basename(renamedShortPath)
            const parentShortPath = fswin.convertPathSync(parentPath)
            if (!shortName || shortName === childName || !collisionShortName || collisionShortName === collisionName
            || !renamedShortName || renamedShortName === renamedName || !parentShortPath || parentShortPath === parentPath)
                return t.skip('volume does not provide an 8.3 alias')
            const resolvedShortPath = fswin.convertPathSync(join(parentPath, shortName), true)
            if (!resolvedShortPath || resolve(resolvedShortPath).toLowerCase() !== resolve(childPath).toLowerCase())
                throw Error('8.3 alias did not resolve to the protected folder')
            await reqApi('add_vfs', {
                source: parentShortPath,
                name: parentName,
                can_read: true,
                rename: { [publicName]: collisionShortName, [renamedName]: renamedDisplay },
                masks: { [renamedDisplay]: { can_read: false } },
            }, 200, { auth })()
            await reqApi('add_vfs', {
                parent: parentUri,
                source: shortPath,
                name: virtualName,
                can_read: ['admins'],
            }, 200, { auth })()
            await reqApi('add_vfs', {
                parent: parentUri,
                source: collisionPath,
                can_read: ['admins'],
            }, 200, { auth })()
            await req(`${parentUri}${pathEncode(virtualName)}/secret.txt`, 401, { jar: {} })()
            await req(`${parentUri}${pathEncode(childName)}/secret.txt`, 401, { jar: {} })()
            await req(`${parentUri}${pathEncode(shortName)}/secret.txt`, 401, { jar: {} })()
            await req(`${parentUri}${pathEncode(renamedDisplay)}/marker.txt`, 403, { jar: {} })()
            await req(`${parentUri}${pathEncode(renamedShortName)}/marker.txt`, 404, { jar: {} })()
            await reqList(parentUri, {
                inList: [virtualName + '/', collisionName + '/', collisionShortName + '/'],
                outList: [childName + '/'],
            }, undefined, { auth })()
            await req(`${parentUri}${pathEncode(collisionShortName)}/marker.txt`, { status: 200, re: /public/ }, { jar: {} })()
        }
        finally {
            await reqApi('del_vfs', { uris: [parentUri] }, 200, { auth })().catch(() => {})
            await rmAny(root)
        }
    })
    test('add_vfs source without name', async () => {
        const res = await reqApi('add_vfs', { source: '.' }, 200, { auth })()
        const name = res?.name
        if (typeof name !== 'string' || !name)
            throw "missing name"
        await reqApi('del_vfs', { uris: ['/' + name] }, data => [0, 404].includes(data?.errors?.[0]), { auth })().catch(() => {})
    })
    test('see_without_probing lists VFS node without its source', async () => {
        const name = `no-probe-${randomId(6)}`
        const source = resolve(UPLOAD_DISK_ROOT, name)
        try {
            await reqApi('add_vfs', { source: source + '/', name, see_without_probing: true }, 404, { auth })()
            await reqApi('add_vfs', { source: source + '/', name, see_without_probing: true, skip_source_check: true }, 200, { auth })()
            await reqList('/', { inList: [name + '/'] })()
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, { auth })().catch(() => {})
        }
    })
    test('account rename updates nested VFS permissions', async () => {
        const oldUsername = `vfs-old-${randomId(6)}`.toLowerCase()
        const newUsername = `vfs-new-${randomId(6)}`.toLowerCase()
        const name = `vfs-account-${randomId(6)}`
        try {
            await reqApi('add_account', { username: oldUsername }, 200, { auth })()
            await reqApi('add_vfs', {
                source: '.',
                name,
                can_read: { this: [oldUsername], children: [oldUsername] },
            }, 200, { auth })()
            await reqApi('set_account', { username: oldUsername, changes: { username: newUsername } }, 200, { auth })()
            await reqApi('get_vfs', {}, res => {
                const permission = _.find(res?.root?.children, { name })?.can_read
                throwIf(!_.isEqual(permission, { this: [newUsername], children: [newUsername] })
                    ? 'nested VFS permission not updated' : '')
            }, { auth })()
        }
        finally {
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, { auth })().catch(() => {})
            await reqApi('del_account', { username: [newUsername, oldUsername] }, 200, { auth })().catch(() => {})
        }
    })
    test('set_vfs root saves preserve domain roots', async () => {
        const old = await reqApi('get_config', { only: ['vfs', 'roots'] }, 200, { auth })()
        const roots = { 'root-save.example.com': '/f1/', 'default.example.com': '' }
        try {
            await reqApi('set_config', { values: { roots } }, 200, { auth })()
            for (let i = 0; i < 2; i++) {
                await reqApi('set_vfs', { uri: '/', props: { source: resolve(__dirname, '..'), comment: `save ${i}` } }, 200, { auth })()
                await reqApi('get_config', { only: ['roots'] }, res =>
                    throwIf(_.isEqual(res.roots, roots) ? '' : JSON.stringify(res.roots)), { auth })()
            }
        }
        finally {
            await reqApi('set_config', { values: old }, 200, { auth })()
        }
    })
    test('set_vfs.rename and props', async () => {
        const name = `set vfs ${randomId(6)}`
        const renamed = `${name}-renamed`
        const uri = '/' + name
        const renamedUri = '/' + renamed
        const rootsHost = `set-vfs-${randomId(6)}.example.com`
        const oldRoots = await reqApi('get_config', { only: ['roots'] }, 200, { auth })().then(res => res.roots)
        try {
            await reqApi('add_vfs', { source: '.', name }, 200, { auth })()
            await reqApi('set_config', { values: { roots: { ...oldRoots, [rootsHost]: uri } } }, 200, { auth })()
            await reqApi('set_vfs', { uri, props: { name: renamed, comment: 'test note', can_list: false } }, 200, { auth })()
            await reqApi('get_vfs', {}, res => {
                const children = res?.root?.children || []
                const oldNode = _.find(children, { name })
                const renamedNode = _.find(children, { name: renamed })
                throwIf(oldNode ? 'old node still present'
                    : !renamedNode ? 'renamed node missing'
                        : renamedNode.comment !== 'test note' ? 'comment not updated'
                            : renamedNode.can_list !== false ? 'can_list not updated' : '')
            }, { auth })()
            await reqApi('get_config', { only: ['roots'] }, res =>
                throwIf(res?.roots?.[rootsHost] === renamedUri + '/' ? '' : 'root not updated'), { auth })()
        }
        finally {
            await reqApi('set_config', { values: { roots: oldRoots } }, 200, { auth })().catch(() => {})
            await reqApi('del_vfs', { uris: [renamedUri] }, data =>
                [0, 404].includes(data?.errors?.[0]), { auth })().catch(() => {})
            await reqApi('del_vfs', { uris: [uri] }, data =>
                [0, 404].includes(data?.errors?.[0]), { auth })().catch(() => {})
        }
    })
    test('del_vfs.bad uris', reqApi('del_vfs', { uris: ['', '/', '//'] }, (res: any) =>
        throwIf(res?.errors.some((x: any) => x === 406) ? '' : res?.errors || 'missing'), { auth }))
    test('plugins.missing', async () => {
        for (const id of ['missing-plugin', 'toString'])
            await reqApi('set_plugin', { id, enabled: true }, { status: 400, re: /^miss$/ }, { auth })()
    })
    test('plugins.update.missing', reqApi('update_plugin', { id: 'missing-plugin' }, 404, { auth }))
    test('monitor.connections safe path decode', async () => {
        const body = makeReadableThatTakes(1000)
        const size = body.length
        const rawName = '%2'
        const uploadPromise = reqUpload(`${UPLOAD_ROOT}${pathEncode(rawName)}`, () => true, body, size)()
        try {
            await wait(200)
            const res = await readEventStreamOnce(`${API}get_connections`, { auth })
            await uploadPromise
            if (res.status !== 200)
                throw `unexpected status ${res.status}`
        }
        finally { await rmAny(resolve(UPLOAD_DISK_ROOT, rawName)) }
    })
    test('monitor.connections upload path decodes colon folder', { skip: process.platform === 'win32' && 'Windows forbids : in folder names' }, async () => {
        const body = makeReadableThatTakes(700)
        const size = body.length
        const folderName = `colon:${randomId(4)}`
        const fileName = 'slow-upload.txt'
        const uploadPromise = reqUpload(`${UPLOAD_ROOT}${pathEncode(folderName)}/${fileName}`, () => true, body, size, 0, { auth })()
        try {
            await wait(200)
            const res = await readEventStreamOnce(`${API}get_connections`, { auth })
            await uploadPromise
            const expectedPath = `${UPLOAD_ROOT}${folderName}/${fileName}`
            const encodedPath = `${UPLOAD_ROOT}${pathEncode(folderName)}/${fileName}`
            if (!res.data.includes(expectedPath))
                throw Error('missing decoded upload path: ' + res.data)
            if (res.data.includes(encodedPath))
                throw Error('upload path still encoded: ' + res.data)
        }
        finally { await rmAny(resolve(UPLOAD_DISK_ROOT, folderName)) }
    })
    test('plugins.start_stop', async () => {
        const id = 'download-counter'
        await reqApi('stop_plugin', { id }, 200, { auth })()
        await reqApi('start_plugin', { id }, res => res?.id === id && typeof res.config === 'string'
            && res.configDialog?.sx?.maxWidth === '20em', { auth })()
        await reqApi('start_plugin', { id }, res => res?.id === id && typeof res.config === 'string', { auth })()
        await reqApi('stop_plugin', { id }, res => {
            if (res?.msg === 'already stopped')
                throw "plugin didn't start"
        }, { auth })()
    })
    test('plugins.dirEntry event', async () => {
        const script = `exports.init = api => api.events.on('dirEntry', ({ entry }) => entry.n === 'f2/' && api.events.stop)`
        await switchIt(true).finally(() => switchIt(false).catch(() => {}))

        async function switchIt(on: boolean) {
            let lastNames: any
            await reqApi('set_config', { values: { server_code: on ? script : '' } }, 200, { auth })()
            const good = await waitFor(async () => {
                const res = await reqList('/f1/', { status: 200 })()
                lastNames = res?.list?.map((x: any) => x.n)
                return on === !isInList(res, 'f2/')
            }, { interval: 100, timeout: 3000 })
            if (!good)
                throw Error("condition not met on list: " + JSON.stringify(lastNames))
        }
    })
    test('plugins.failed init cleans event handlers', async () => {
        const script = `exports.init = api => {
            api.events.on('dirEntry', ({ entry }) => entry.n === 'f2/' && api.events.stop)
            throw Error('expected init failure')
        }`
        await reqApi('set_config', { values: { server_code: script } }, 200, { auth })()
        try {
            await reqList('/f1/', { status: 200, inList: ['f2/'] })()
        }
        finally {
            await reqApi('set_config', { values: { server_code: '' } }, 200, { auth })().catch(() => {})
        }
    })
    test('watchLoad.save waits for active reads', async () => {
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, { auth })().then(x => x.server_code)
        const marker = `watch-load-race-${randomId(6)}`
        const script = `// ${marker}
exports.init = api => {
    const fs = require('fs/promises')
    const fsSync = require('fs')
    const { configFile } = require('./config')
    const originalReadFile = fs.readFile
    const originalWriteFile = fs.writeFile
    let testing = false
    let reading = false
    let writeStarted = false
    let startRead, releaseRead, releaseWrite
    const readStarted = new Promise(resolve => startRead = resolve)
    const readGate = new Promise(resolve => releaseRead = resolve)
    const writeGate = new Promise(resolve => releaseWrite = resolve)

    fs.readFile = async (path, ...args) => {
        if (testing && String(path).endsWith(api.Const.CONFIG_FILE)) {
            testing = false
            reading = true
            startRead()
            await readGate
        }
        return originalReadFile(path, ...args)
    }
    fs.writeFile = async (path, data, ...args) => {
        if (reading && String(path).endsWith(api.Const.CONFIG_FILE)) {
            writeStarted = true
            // emulate writeFile's truncate-to-write window deterministically
            fsSync.truncateSync(path, 0)
            await writeGate
        }
        return originalWriteFile(path, data, ...args)
    }
    exports.customRest = {
        async watch_load_race({ text }) {
            let saving
            try {
                testing = true
                await originalWriteFile(api.Const.CONFIG_FILE, await originalReadFile(api.Const.CONFIG_FILE))
                await Promise.race([
                    readStarted,
                    new Promise((_, reject) => setTimeout(() => reject(Error('watcher did not reload config')), 3000)),
                ])
                saving = configFile.save(text, { reparse: true })
                // let save reach its first blocking point before inspecting it
                await new Promise(resolve => setImmediate(resolve))
                const overlapped = writeStarted
                releaseRead()
                await new Promise(resolve => setImmediate(resolve))
                releaseWrite()
                await saving
                reading = false
                return { overlapped, saved: await originalReadFile(api.Const.CONFIG_FILE, 'utf8') === text }
            }
            finally {
                reading = false
                releaseRead()
                releaseWrite()
                await saving?.catch(() => {})
            }
        },
    }
    return () => {
        fs.readFile = originalReadFile
        fs.writeFile = originalWriteFile
        releaseRead()
        releaseWrite()
    }
}`
        await reqApi('set_config', { values: { server_code: script } }, 200, { auth })()
        try {
            const saved = await waitFor(async () =>
                (await reqApi('get_config_text', {}, 200, { auth })()).text.includes(marker),
            { interval: 50, timeout: 3000 })
            if (!saved)
                throw Error('server_code was not saved')
            await wait(1100) // let watcher activity from installing server_code settle before arranging the race
            const text = (await reqApi('get_config_text', {}, 200, { auth })()).text + '\n'
            const res = await reqApi('_watch_load_race', { text }, x =>
                typeof x?.overlapped === 'boolean' && typeof x?.saved === 'boolean', { auth })()
            if (res.overlapped)
                throw Error('save started while config was being read')
            if (!res.saved)
                throw Error('save did not reach the config file')
        }
        finally {
            await reqApi('set_config', { values: { server_code: previous } }, 200, { auth })().catch(() => {})
        }
    })
    test('plugins.download-counter percent name', async () => {
        const id = 'download-counter'
        await reqApi('start_plugin', { id }, 200, { auth })()
        try {
            const before = await getHits()
            await req(FUNNY_NAME_ENCODED, 200)()
            let after = 0
            for (const _x of _.range(10)) {
                await wait(100)
                after = await getHits()
                if (after > before)
                    break
            }
            if (after <= before)
                throw `counter not incremented (before ${before}, after ${after})`
        }
        finally {
            await reqApi('stop_plugin', { id }, 200, { auth })()
        }

        async function getHits() {
            const listRes = await reqList('/', { status: 200 })()
            const entry = _.find(listRes?.list, { n: FUNNY_NAME })
            if (!entry)
                throw "missing entry in list"
            return entry.hits || 0
        }
    })
    test('plugins.public traversal', async () => {
        const id = 'list-uploader'
        await reqApi('start_plugin', { id }, 200, { auth })()
        return req(`/~/plugins/${id}/../../../tests/config.yaml`, 404)()
            .finally(() => reqApi('stop_plugin', { id }, 200, { auth })())
    })
    const antibruteCfg = {
        increment: 1,           max: 60,
        blockAfter: 9999,       maxQueuePerIp: 128,
        maxQueuePerAccount: 128, maxQueueGlobal: 512,
    }
    test('antibrute.valid basic auth has no progressive delay', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const first = await reqBasicAuth('/for-admins/', auth)
            const second = await reqBasicAuth('/for-admins/', auth)
            if (first.status !== 200) throw "first request failed"
            if (second.status !== 200) throw "second request failed"
            if (first.delay !== 0) throw "first request delayed"
            if (second.delay !== 0) throw "second request delayed"
        })
    })
    test('antibrute.valid burst has no anti-brute delay', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const burst = await Promise.all(_.times(20, () => reqBasicAuth('/for-admins/', auth)))
            if (burst.some(x => x.status !== 200)) throw `unexpected statuses in valid burst: ${burst.map(x => x.status)}`
            if (burst.some(x => x.delay !== 0)) throw `unexpected delay in valid burst: ${burst.map(x => x.delay)}`
        })
    })
    test('antibrute.valid burst x100 has no anti-brute delay', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const burst = await Promise.all(_.times(100, () => reqBasicAuth('/for-admins/', auth)))
            if (burst.some(x => x.status !== 200)) throw `unexpected statuses in x100 valid burst: ${burst.map(x => x.status)}`
            if (burst.some(x => x.delay !== 0)) throw `unexpected delay in x100 valid burst: ${burst.map(x => x.delay)}`
        })
    })
    test('antibrute.valid basic burst waits only once after a failure', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            const burst = await Promise.all(_.times(3, () => reqBasicAuth('/for-admins/', auth)))
            const delayed = burst.filter(x => x.delay > 0)
            if (burst.some(x => x.status !== 200)) throw `unexpected statuses in valid burst: ${burst.map(x => x.status)}`
            if (delayed.length !== 1) throw `valid burst waited ${delayed.length} times: ${burst.map(x => x.delay)}`
        })
    })
    test('antibrute.failed basic auth escalates delay', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const first = await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            const second = await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            if (first.status !== 401) throw "first wrong login was not rejected"
            if (second.status !== 401) throw "second wrong login was not rejected"
            if (second.delay < 500) throw `missing delay escalation: ${second.delay}`
        })
    })
    test('antibrute.failed loginSrp1 escalates delay', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const user = `missing-srp-${randomId(6)}`
            const first = await reqLoginSrp1(user)
            if (first.status !== 200) throw "unknown srp login was rejected at step 1"
            const repeated = await reqLoginSrp1(user)
            if (first.salt !== repeated.salt) throw "unknown srp salt was not stable"
            await login(user).then(() => { throw "unknown srp login succeeded" }, () => {})
            const second = await reqLoginSrp1(user)
            if (second.status !== 200) throw "unknown srp login was rejected at step 1"
            if (second.delay < 500) throw `missing srp delay escalation: ${second.delay}`
        })
    })
    test('antibrute.valid loginSrp1 does not count as failed login', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const first = await reqLoginSrp1(username)
            const second = await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            if (first.status !== 200) throw "valid srp step1 was rejected"
            if (first.delay !== 0) throw `valid srp step1 was delayed: ${first.delay}`
            if (second.status !== 401) throw "wrong login was not rejected"
            if (second.delay !== 0) throw `valid srp step1 was counted as failed login: ${second.delay}`
        })
    })
    test('antibrute.SRP proof bursts observe preceding failures', async () => {
        await withPluginConfig('antibrute', { ...antibruteCfg, max: 1 }, async () => {
            const attempts = await Promise.all(_.times(3, () => prepareSrpAttempt('wrong-password')))
            const started = Date.now()
            const burst = await Promise.all(attempts.map(requestSrpAttempt))
            assert.deepEqual(burst.map(x => x.statusCode), [401, 401, 401])
            assert.equal(burst.filter(x => Number(x.headers['x-anti-brute-force']) > 0).length, 2)
            // each proof must observe the preceding failure rather than sharing its penalty window
            assert.ok(Date.now() - started >= 1500, 'SRP proofs did not wait in series')
        })
    })
    test('antibrute.SRP proof queue rejects overflow and releases admissions', async () => {
        await withPluginConfig('antibrute', {
            ...antibruteCfg, max: 1, maxQueuePerIp: 1, maxQueuePerAccount: 1, maxQueueGlobal: 1,
        }, async () => {
            const attempts = []
            for (let i = 0; i < 4; i++)
                attempts.push(await prepareSrpAttempt('wrong-password'))
            assert.equal((await requestSrpAttempt(attempts[0]!)).statusCode, 401)
            const burst = await Promise.all(attempts.slice(1).map(requestSrpAttempt))
            assert.deepEqual(_.countBy(burst, 'statusCode'), { 401: 1, 429: 2 })
            const jar = {}
            await srpClientSequence(srp, username, password, (cmd, params) => reqApi(cmd, params, 200, { jar })())
            await reqApi('refresh_session', {}, x => x.username === username, { jar })()
        })
    })
    test('antibrute.SRP prevention and finalization veto release admissions', async () => {
        const adminReq = { auth, jar: {} }
        const previous = await reqApi('get_config', { only: ['server_code'] }, 200, adminReq)()
        const script = `exports.init = api => {
            let finished = 0
            api.events.on('attemptingLogin', ({ ctx, via }) => {
                if (via === 'srp2' && ctx.state.params.prevent) {
                    ctx.status = 403
                    return api.events.stop
                }
            })
            api.events.on('loginAttemptFinished', ({ via }) => {
                if (via === 'srp') finished++
            })
            api.events.on('finalizingLogin', ({ inputs }) => inputs.veto ? 'denied' : undefined)
            exports.customRest = { srp_veto_ready: () => ({ ready: true, finished }) }
        }`
        try {
            await reqApi('set_config', { values: { server_code: script } }, 200, adminReq)()
            assert.ok(await waitFor(() => reqApi('_srp_veto_ready', {}, x => x?.ready, adminReq)()
                .catch(() => false), { interval: 50, timeout: 3000 }))
            await withPluginConfig('antibrute', {
                ...antibruteCfg, max: 1, maxQueuePerIp: 1, maxQueuePerAccount: 1, maxQueueGlobal: 1,
            }, async () => {
                for (const [extra, status] of [[{ prevent: true }, 403], [{ veto: true }, 401]] as const) {
                    const { jar, body } = await prepareSrpAttempt(password)
                    await reqApi('loginSrp2', { ...body, ...extra }, status, { jar })()
                    await reqApi('refresh_session', {}, x => !x.username, { jar })()
                    await srpClientSequence(srp, username, password, (cmd, params) => reqApi(cmd, params, 200, { jar })())
                    await reqApi('refresh_session', {}, x => x.username === username, { jar })()
                }
                await reqApi('_srp_veto_ready', {}, x => x.finished === 4, adminReq)()
            })
        }
        finally {
            await reqApi('set_config', { values: previous }, 200, adminReq)()
        }
    })
    test('antibrute.prototype-key username does not pollute Object prototype', async () => {
        const antibrute = require(`../plugins/antibrute/${PLUGIN_MAIN_FILE}`)
        const handlers: any = {}
        const proto: any = Object.prototype
        const hadTimer = Object.hasOwn(proto, 'timer')
        const previousTimer = proto.timer
        let failure = ''
        try {
            delete proto.timer
            antibrute.init({
                misc: { HOUR: 0, isLocalHost: () => true, netMatches: () => false },
                require: () => ({ makeQ }),
                events: { stop: Symbol('stop'), multi: (x: any) => Object.assign(handlers, x) },
                getConfig: (k: keyof typeof antibruteCfg) => antibruteCfg[k] ?? 0,
                getAccount: (username: string) => ({ username }),
                log() {},
                addBlock() {},
            })
            const ctx = { ip: '127.0.0.1', set() {} }
            await handlers.attemptingLogin({ ctx, username: '__proto__' })
            handlers.loginAttemptFinished({ ctx, success: false })
            if (Object.hasOwn(proto, 'timer')) {
                let yamlError = ''
                try { yaml.stringify({ accounts: { victim: {} } }) }
                catch (e: any) { yamlError = e.message }
                failure = `magic username __proto__ polluted Object.prototype.timer${yamlError ? ` and broke YAML serialization: ${yamlError}` : ''}`
            }
        }
        finally {
            if (Object.hasOwn(proto, 'timer') && proto.timer !== previousTimer)
                clearTimeout(proto.timer)
            if (hadTimer) proto.timer = previousTimer
            else delete proto.timer
            delete proto.waiting
        }
        if (failure) throw failure
    })
    test('antibrute.prototype-key usernames do not corrupt state', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            const self = `prototype-self-${randomId(6)}`.toLowerCase() // account names are normalized, randomId can contain uppercase L
            const selfPassword = randomId(12)
            const victim = `prototype-victim-${randomId(6)}`
            const selfJar = {}
            await reqApi('add_account', { username: self, password: selfPassword, admin: true }, 200, { auth })()
            await reqApi('add_account', { username: victim, password: randomId(12) }, 200, { auth })()
            try {
                await srpClientSequence(srp, self, selfPassword, (cmd: string, params: any) =>
                    reqApi(cmd, params, (_x,res) => res.statusCode < 400, { jar: selfJar })())
                for (const user of ['__proto__', 'constructor']) {
                    await reqApi('add_account', { username: user }, 400, { auth })()
                    const response = await reqLoginSrp1(user)
                    const victimResponse = await reqLoginSrp1(victim)
                    if (victimResponse.status !== 200)
                        throw `magic username ${user} corrupted unrelated loginSrp1: ${victimResponse.status}`
                    if (response.status !== 200) throw `magic username ${user} returned ${response.status}`
                    await reqApi('set_account', { username: self, changes: { username: user } },
                        res => res?.username === self, { jar: selfJar })()
                    await reqApi('refresh_session', {}, res => res?.username === self, { jar: selfJar })()
                }
                await reqApi('set_account', { username: self, changes: { username: self.toUpperCase() } },
                    res => res?.username === self, { jar: selfJar })()
                await reqApi('refresh_session', {}, res => res?.username === self, { jar: selfJar })()
                const normal = await reqBasicAuth('/for-admins/', auth)
                if (normal.status !== 200) throw `normal login returned ${normal.status}`
            }
            finally {
                await reqApi('del_account', { username: [self, victim] }, 200, { auth })()
            }
        })
    })
    test('antibrute.successful login resets penalty', async () => {
        await withPluginConfig('antibrute', antibruteCfg, async () => {
            await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            const penalized = await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            const success = await reqBasicAuth('/for-admins/', auth)
            const afterReset = await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            if (penalized.status !== 401) throw "penalized wrong login status mismatch"
            if (penalized.delay < 500) throw `missing pre-reset delay: ${penalized.delay}`
            if (success.status !== 200) throw "successful login failed"
            if (afterReset.status !== 401) throw "post-reset wrong login status mismatch"
            if (afterReset.delay !== 0) throw `delay not reset after successful login: ${afterReset.delay}`
        })
    })
    test('antibrute.burst serializes wrong logins from a clean state', async () => {
        await withPluginConfig('antibrute', {
            ...antibruteCfg,
            increment: 1,
            max: 1,
            maxQueuePerIp: 3,
            maxQueuePerAccount: 3,
            maxQueueGlobal: 3,
        }, async () => {
            const started = Date.now()
            const burst = await Promise.all(_.times(3, () => reqBasicAuth('/for-admins/', `${username}:wrong-password`)))
            const elapsed = Date.now() - started
            const delays = burst.map(x => x.delay)
            if (burst.some(x => x.status !== 401)) throw `unexpected statuses in burst: ${burst.map(x => x.status)}`
            if (delays.filter(x => x > 0).length !== 2) throw `wrong delays in burst: ${delays.join(',')}`
            // the wall clock check proves requests waited in series instead of sharing one penalty window
            if (elapsed < 1500) throw `burst was not serialized: ${elapsed}`
        })
    })
    test('antibrute.queue limit rejects overflowing logins before credentials are checked', async () => {
        await withPluginConfig('antibrute', {
            ...antibruteCfg,
            increment: 1,
            max: 1,
            maxQueuePerIp: 1,
            maxQueuePerAccount: 1,
            maxQueueGlobal: 1,
        }, async () => {
            // seed penalty so the queue slot remains occupied long enough to overflow
            await reqBasicAuth('/for-admins/', `${username}:wrong-password`)
            const burst = await Promise.all(_.times(3, () => reqBasicAuth('/for-admins/', auth)))
            const counts = _.countBy(burst, 'status')
            if (counts[200] !== 1 || counts[429] !== 2)
                throw `unexpected queue limit statuses: ${burst.map(x => x.status)}`
        })
    })

    async function prepareSrpAttempt(password: string) {
        const jar = {}
        const { salt, pubKey } = await reqApi('loginSrp1', { username }, 200, { jar })()
        const client = await srpClientPart(srp, username, password, salt, pubKey)
        return { jar, body: { pubKey: String(client.A), proof: String(client.M1) } }
    }

    function requestSrpAttempt({ jar, body }: Awaited<ReturnType<typeof prepareSrpAttempt>>) {
        return httpWithBody(BASE_URL + API + 'loginSrp2', {
            body, jar, httpThrow: false, headers: { 'x-hfs-anti-csrf': '1' },
        })
    }
})

describe('logging', () => {
    test('get_log optionally preloads recent rows', async () => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['dont_log_net', 'log'] }, 200, adminReq)()
        const seed = randomId(8)
        const seededUri = `/seeded-log-${seed}-119`
        const uri = `/f1/f2/alfa.txt?recent-log=${randomId(8)}`
        const logPath = resolve(__dirname, 'work/logs/recent-tail.log')
        try {
            await mkdir(dirname(logPath), { recursive: true })
            await writeFile(logPath, _.range(120).map(i =>
                `127.0.0.1 - user [03/Nov/2026:12:00:00 +0100] "GET /seeded-log-${seed}-${i} HTTP/1.1" 200 1 \n`).join(''))
            await reqApi('set_config', { values: { dont_log_net: '', log: logPath } }, 200, adminReq)()
            const seeded = await waitFor(() =>
                reqApi('get_log', { file: 'log|error_log', initial: 100 }, () => true, adminReq)()
                    .then(res => res.list.some((line: unknown) => typeof line === 'string' && line.includes(seededUri)) && res.list),
                { timeout: 2000 })
            if (!seeded)
                throw Error('initial log snapshot was not loaded from disk')
            if (seeded.length !== 100 || seeded.some((line: string) => line.includes(`/seeded-log-${seed}-0`)))
                throw Error('initial log snapshot was not limited to the newest 100 rows')
            await req(uri, 200, { jar: {} })()
            if (!await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes(uri), { timeout: 2000 }))
                throw Error('request was not written to the access log')
            await reqApi('get_log', { file: 'log|error_log' }, res => {
                if (res.list.length)
                    throw Error('get_log changed its default empty snapshot')
            }, adminReq)()
            await reqApi('get_log', { file: 'log|error_log', initial: 100 }, res => {
                if (!res.list.some((line: unknown) => typeof line === 'string' && line.includes(uri)))
                    throw Error('recent request missing from initial log snapshot')
            }, adminReq)()
            await reqApi('get_log', { file: 'log|error_log', initial: 100, skipInitial: true }, res => {
                if (res.list.length)
                    throw Error('skipInitial replayed recent log rows')
            }, adminReq)()
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('plugin public files follow interface logging without trusting request headers', async () => {
        const id = 'list-uploader'
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['dont_log_net', 'log_gui'] }, 200, adminReq)()
        const logPath = resolve(__dirname, 'work/logs/access.log')
        const hiddenUri = `/~/plugins/${id}/main.js?hidden=${randomId(8)}`
        const loggedUri = `/~/plugins/${id}/main.js?logged=${randomId(8)}`
        try {
            await reqApi('start_plugin', { id }, 200, adminReq)()
            await reqApi('set_config', { values: { dont_log_net: '', log_gui: false } }, 200, adminReq)()
            await req(hiddenUri, 200, { jar: {} })()
            await wait(300)
            if (existsSync(logPath) && readFileSync(logPath, 'utf8').includes(hiddenUri))
                throw Error('plugin GUI asset ignored the interface logging setting')
            await reqApi('set_config', { values: { dont_log_net: '', log_gui: true } }, 200, adminReq)()
            await req(loggedUri, 200, { jar: {} })()
            if (!await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes(loggedUri), { timeout: 2000 }))
                throw Error('plugin GUI asset was not logged with interface logging enabled')
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('stop_plugin', { id }, 200, adminReq)().catch(() => {})
        }
    })
    test('declared GUI assets follow interface logging', async () => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['dont_log_net', 'log_gui'] }, 200, adminReq)()
        const name = `gui-log-${randomId(6)}`
        const logPath = resolve(__dirname, 'work/logs/access.log')
        const hiddenUri = `/${name}?hidden=${randomId(8)}`
        const loggedUri = `/${name}?logged=${randomId(8)}`
        try {
            await reqApi('add_vfs', { name, source: resolve(ROOT + 'page/gpl.png'), gui_asset: true }, 200, adminReq)()
            await reqApi('set_config', { values: { dont_log_net: '', log_gui: false } }, 200, adminReq)()
            await req(hiddenUri, 200, { jar: {} })()
            await wait(300)
            if (existsSync(logPath) && readFileSync(logPath, 'utf8').includes(hiddenUri))
                throw Error('GUI asset ignored the interface logging setting')
            await reqApi('set_config', { values: { dont_log_net: '', log_gui: true } }, 200, adminReq)()
            await req(loggedUri, 200, { jar: {} })()
            if (!await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes(loggedUri), { timeout: 2000 }))
                throw Error('GUI asset was not logged with interface logging enabled')
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
            await reqApi('del_vfs', { uris: ['/' + name] }, 200, adminReq)()
        }
    })
    test('shared previews are logged even when GUI logging is disabled', async () => {
        const adminReq = { auth, jar: {} }
        const old = await reqApi('get_config', { only: ['dont_log_net', 'log_gui'] }, 200, adminReq)()
        const uri = `/f1/page/gpl.png?preview-log=${randomId(8)}`
        const logPath = resolve(__dirname, 'work/logs/access.log')
        try {
            await reqApi('set_config', { values: { dont_log_net: '', log_gui: false } }, 200, adminReq)()
            await req(uri, 200, { jar: {}, headers: { referer: BASE_URL + '/', 'sec-fetch-dest': 'image' } })()
            if (!await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes(uri), { timeout: 2000 }))
                throw Error('shared preview bypassed access logging')
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
    test('url login password is not written to the access log', async () => {
        const logPath = resolve(__dirname, 'work/logs/access.log')
        const safeUri = `/url-login-log-${randomId(8)}`
        const uri = `${safeUri}?keep=1&%6cogin=${encodeURIComponent(auth)}&after=2`
        const adminJar = {}
        await reqApi('set_config', { values: { dont_log_net: '' } }, 200, { auth, jar: adminJar })()
        try {
            await req(uri, 302, { baseUrl: BASE_URL_127, jar: {}, noRedirect: true })()
            const line = await waitFor(() => existsSync(logPath)
                && readFileSync(logPath, 'utf8').split('\n').find(line => line.includes(safeUri)))
            if (!line)
                throw Error('url login request was not written to the access log')
            if (!line.includes(`${safeUri}?keep=1&login=...&after=2`) || line.includes(password))
                throw Error(`url login was not safely logged: ${line}`)
        }
        finally {
            await reqApi('set_config', { values: { dont_log_net: '127.0.0.1|::1' } }, 200, { auth, jar: adminJar })()
        }
    })
    test('security-filtered traversal is logged only when spam logging is enabled', async () => {
        const logPath = resolve(__dirname, 'work/logs/access-error.log')
        const adminJar = {}
        const adminReq = { auth, jar: adminJar }
        const old = await reqApi('get_config', { only: ['dont_log_net', 'log_spam'] }, 200, adminReq)()
        try {
            await reqApi('set_config', { values: { dont_log_net: '', log_spam: false } }, 200, adminReq)()
            for (const path of ['/f1/../missing', '/f1/.%2e/missing', '/f1/%2E%2e/missing', '/f1%5c..%5Cmissing']) {
                const uri = `${path}?log-test=${randomId(8)}`
                await new Promise<void>((resolve, reject) => {
                    const request = httpRequest({ host: '127.0.0.1', port: TEST_PORT, path: uri }, response => {
                        response.resume()
                        response.on('end', () => response.statusCode === 404 ? resolve() : reject(Error(`unexpected status: ${response.statusCode}`)))
                    })
                    request.on('error', reject).end()
                })
                await wait(300)
                assert.ok(!existsSync(logPath) || !readFileSync(logPath, 'utf8').includes(uri), `traversal was logged: ${uri}`)
            }
            await reqApi('set_config', { values: { log_spam: true } }, 200, adminReq)()
            const uri = `/f1/.%2e/missing?log-test=${randomId(8)}`
            await req(uri, 404, { jar: {} })()
            assert.ok(await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes(uri)), 'traversal was not logged with spam enabled')
        }
        finally {
            await reqApi('set_config', { values: old }, 200, adminReq)()
        }
    })
})

function login(usr: string, pwd=password) {
    return srpClientSequence(srp, usr, pwd, (cmd: string, params: any) =>
        reqApi(cmd, params, 200)())
}

function reqUpload(dest: string, tester: Tester, body?: string | Readable, size?: number, resume=0, options?: ReqOptions) {
    if (resume)
        dest += (dest.includes('?') ? '&' : '?') + 'resume=' + resume
    size ??= (body as any)?.length ?? statSync(SAMPLE_FILE_PATH).size  // it's ok that Readable.length is undefined
    const status = (tester as any).status || tester
    if (status === 200)
        tester = {
            status,
            cb(data) {
                const fn = uploadUriToPath(data.uri)
                const stats = try_(() => statSync(fn))
                if (!stats)
                    throw "uploaded file not found: " + fn
                if (size !== stats.size)
                    throw `uploaded file wrong size: ${fn} = ${stats.size.toLocaleString()} expected ${size?.toLocaleString()}`
                return true
            }
        }
    return req(dest, tester, {
        method: 'PUT',
        headers: { connection: 'close', 'content-length': size === undefined ? size : size - resume },
        body: body ?? createReadStream(SAMPLE_FILE_PATH),
        ...options,
    })
}

function uploadUriToPath(uri: string) {
    return resolve(UPLOAD_DISK_ROOT, decodeURI(uri).replace(UPLOAD_ROOT, ''))
}

async function testMaxDl(uri: string, good: number, bad: number, options: XRequestOptions={}) {
    const requests = _.times(good + bad, i => {
        const path = uri + (uri.includes('?') ? '&' : '?') + i
        return httpStream(defaultBaseUrl + path, { path, jar, ...options, httpThrow: false })
    })
    // keep the response bodies paused until the server has decided every request, then drain even on failure
    await Promise.allSettled(requests)
    const statuses = await Promise.all(requests.map(async request => {
        const res = await request
        await once(res.resume(), 'end')
        return res.statusCode
    }))
    assert.deepEqual(statuses.sort(), [...Array(good).fill(200), ...Array(bad).fill(429)])
}

type TesterFunction = ((data: any, fullResponse: any) => boolean | void) // true or void for ok, false or throw for error
type Tester = number
    | TesterFunction
    | RegExp
    | {
        mime?: string
        status?: number
        re?: RegExp
        inList?: string[]
        outList?: string[]
        permInList?: Record<string, string>
        empty?: true
        length?: number
        cb?: TesterFunction
    }

type ReqOptions = XRequestOptions & { baseUrl?: string }

const jar = {}

function req(url: string, test:Tester, { baseUrl, ...requestOptions }: ReqOptions={}) {
    // passing 'path' keeps it as it is, avoiding internal resolving
    let abortable // copy abortable interface to returned promise
    return () => Object.assign(
        (abortable = httpStream((baseUrl || defaultBaseUrl) + url, { path: url, jar, ...requestOptions }))
            .catch(e => {
                if (e.code === 'ECONNREFUSED')
                    throw e
                return e.cause
            })
            .then(process),
        _.pick(abortable, 'abort')
    )

    async function process(res:any) {
        if (!res)
            return console.log('got', { res })
        //console.debug('sent', requestOptions, 'got', res instanceof Error ? String(res) : [res.status])
        if (test && test instanceof RegExp)
            test = { re:test }
        if (typeof test === 'number')
            test = { status: test }
        const data = await stream2string(res).catch(() => '')
        const obj = tryJson(data)
        if (typeof test === 'object') {
            let { status, mime, re, inList, outList, length, permInList } = test
            if (inList || outList)
                status ||= 200
            const gotMime = res.headers?.['content-type']
            const gotStatus = res.statusCode
            const gotLength = res.headers?.['content-length']
            const err = mime && !gotMime?.startsWith(mime) && 'expected mime ' + mime + ' got ' + gotMime
                || status && gotStatus !== status && `expected status ${status} got ${gotStatus} for ${url}\n${data || '-empty-'}`
                || re && !re.test(data) && 'expected content '+String(re)+' got '+(data || '-empty-')
                || inList && !inList.every(x => isInList(obj, x)) && 'expected in list '+inList
                || outList && !outList.every(x => !isInList(obj, x)) && 'expected not in list '+outList
                || permInList && findDefined(permInList, (v, k) => {
                    const got = _.find(obj.list, { n: k })?.p
                    const negate = v[0] === '!'
                    return findDefined(v.slice(negate ? 1 : 0).split(''), char =>
                        got?.includes(char) === negate ? `expected perm ${v} on ${k}, got ${got}` : undefined)
                })
                || test.empty && data && 'expected empty body'
                || length !== undefined && gotLength !== String(length) && "expected content-length " + length + " got " + gotLength
                || test.cb?.(obj ?? data, res) === false && 'error'
                || ''
            if (err)
                throw Error(err)
        }
        if (typeof test === 'function')
            if (test(obj ?? data, res) === false)
                throw "failed test: " + test
        return obj ?? data
    }
}

async function readEventStreamOnce(url: string, { baseUrl, ...requestOptions }: XRequestOptions & { baseUrl?: string }={}) {
    const res = await httpStream((baseUrl || defaultBaseUrl) + url, {
        path: url,
        httpThrow: false,
        headers: { accept: 'text/event-stream', ...requestOptions.headers },
        ...requestOptions,
    })
    const data = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
            res.destroy()
            reject(Error('event stream timeout'))
        }, 2000)
        res.once('data', chunk => {
            clearTimeout(timer)
            resolve(String(chunk))
            res.destroy()
        })
        res.once('end', () => {
            clearTimeout(timer)
            resolve('')
        })
        res.once('error', err => {
            clearTimeout(timer)
            reject(err)
        })
    })
    return { status: res.statusCode, data }
}

function reqApi(api: string, params: object, test:Tester, options?: ReqOptions) {
    const isGet = api.startsWith('/')
    return req(API+api, test, {
        body: JSON.stringify(params),
        headers: isGet ? undefined : { 'x-hfs-anti-csrf': '1'},
        ...options,
    })
}

function sizedStream(size: number) {
    return Readable.from(function*() {
        while (size) {
            const chunkSize = Math.min(size, 64 * 1024)
            size -= chunkSize
            yield Buffer.alloc(chunkSize)
        }
    }())
}

function reqList(uri:string, tester:Tester, params?: object, options?: ReqOptions) {
    return reqApi('get_file_list', { uri, ...params }, tester, options)
}

function isInList(res:any, name:string) {
    return Array.isArray(res?.list) && (res.list as any[]).some(x => x.n===name)
}

function noVisibleDetails(res: any) {
    return Array.isArray(res?.details) && res.details.length === 0
}

function rmAny(path: string) {
    return path && rm(path, { recursive: true, force: true }).catch(() => {})
}

function throwIf(msg: any) {
    if (msg)
        throw msg
}

async function ensureCantOverwriteDir() {
    const baseDir = resolve(__dirname, 'work', CANT_OVERWRITE_NAME)
    await mkdir(baseDir, { recursive: true })
    return baseDir
}

function makeReadableThatTakes(ms: number) {
    return Object.assign(Readable.from(BIG_CONTENT).pipe(new ThrottledStream(new ThrottleGroup(BIG_CONTENT.length / ms))),
        { length: BIG_CONTENT.length })
}

async function curlWithStatus(cmd: string) {
    const out = (await execP(`${cmd} -w "\\nSTATUS:%{http_code}"`)).trimEnd()
    const idx = out.lastIndexOf('\nSTATUS:')
    if (idx < 0)
        throw "missing status in curl output"
    return { status: Number(out.slice(idx + 8)), body: out.slice(0, idx) }
}

async function withPluginConfig(id: string, config: object, cb: () => Promise<void>) {
    const prev = await reqApi('get_plugin', { id }, res => res?.config && 'enabled' in res, { auth })()
    // force a deterministic plugin lifecycle to avoid races where set_plugin returns before plugin init is completed
    await reqApi('stop_plugin', { id }, 200, { auth })()
    await reqApi('set_plugin', { id, enabled: false, config }, 200, { auth })()
    await reqApi('start_plugin', { id }, 200, { auth })()
    try {
        await cb()
    }
    finally {
        await reqApi('stop_plugin', { id }, 200, { auth })()
        await reqApi('set_plugin', { id, enabled: false, config: prev.config }, 200, { auth })()
        if (prev.enabled)
            await reqApi('start_plugin', { id }, 200, { auth })()
    }
}

async function withCustomHtml(sections: Record<string, string>, cb: () => Promise<void>) {
    const prev = await reqApi('get_custom_html', {}, res => res?.sections, { auth, jar: {} })()
    await reqApi('set_custom_html', { sections: { ...prev.sections, ...sections } }, 200, { auth, jar: {} })()
    try {
        await cb()
    }
    finally {
        await reqApi('set_custom_html', { sections: prev.sections }, 200, { auth, jar: {} })()
    }
}

async function reqBasicAuth(url: string, credentials: string) {
    const authorization = 'Basic ' + Buffer.from(credentials).toString('base64')
    const response = await httpStream(defaultBaseUrl + url, {
        path: url,
        httpThrow: false,
        jar: {},
        headers: { authorization },
    })
    await stream2string(response).catch(() => '')
    const rawDelay = response.headers?.['x-anti-brute-force']
    const delayValue = Array.isArray(rawDelay) ? rawDelay[0] : rawDelay
    return {
        status: response.statusCode,
        delay: Number(delayValue) || 0,
    }
}

async function reqLoginSrp1(username: string) {
    const response = await httpStream(defaultBaseUrl + API + 'loginSrp1', {
        path: API + 'loginSrp1',
        method: 'POST',
        httpThrow: false,
        jar: {},
        headers: { 'content-type': 'application/json', 'x-hfs-anti-csrf': '1' },
        body: JSON.stringify({ username }),
    })
    const data = tryJson(await stream2string(response).catch(() => ''))
    const rawDelay = response.headers?.['x-anti-brute-force']
    const delayValue = Array.isArray(rawDelay) ? rawDelay[0] : rawDelay
    return {
        status: response.statusCode,
        delay: Number(delayValue) || 0,
        salt: data?.salt,
    }
}
