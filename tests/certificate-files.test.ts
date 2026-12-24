import test, { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCertificate } from '../src/certificateFiles'

const windows = process.platform === 'win32'

async function fixture(t: TestContext) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'hfs-certificate-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const name = join(dir, 'test')
    return { name, key: name + '.key', cert: name + '.cer' }
}

test('generated private keys are restricted on creation and replacement', async t => {
    const { name, key, cert } = await fixture(t)
    const open = t.mock.method(fs, 'open')
    assert.deepEqual(await saveCertificate(name, 'certificate', 'original key'), { cert, private_key: key })
    if (!windows) {
        // checking only the final mode would miss a permissive creation followed by chmod
        assert.equal(open.mock.calls.find(call => call.arguments[0] === key)?.arguments[2], 0o600)
        assert.equal((await fs.stat(key)).mode & 0o777, 0o600)
        await fs.chmod(key, 0o644)
        await fs.chmod(cert, 0o644)
    }
    await saveCertificate(name, 'replacement', Buffer.from('new key'))
    assert.equal(await fs.readFile(key, 'utf8'), 'new key')
    assert.equal(await fs.readFile(cert, 'utf8'), 'replacement')
    if (!windows) {
        assert.equal((await fs.stat(key)).mode & 0o777, 0o600)
        assert.equal((await fs.stat(cert)).mode & 0o777, 0o644)
    }
})

for (const [failure, expected] of [
    ['different owner', /owned by another user/],
    ['chmod denied', /permission denied/],
    ['chmod ignored', /owner-only permissions/],
] as const) {
    test(`keep the previous key and certificate on ${failure}`, { skip: windows }, async t => {
        const { name, key, cert } = await fixture(t)
        await saveCertificate(name, 'certificate', 'original key')
        await fs.chmod(key, 0o644)
        const open = fs.open
        let handle: fs.FileHandle
        t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
            handle = await open(...args)
            if (failure === 'different owner') {
                const stats = await handle.stat()
                stats.uid++
                t.mock.method(handle, 'stat', async () => stats)
            }
            else {
                t.mock.method(handle, 'chmod', async () => {
                    if (failure === 'chmod denied') throw Error("permission denied")
                })
            }
            return handle
        })
        await assert.rejects(saveCertificate(name, 'replacement', 'new key'), expected)
        assert.equal(handle!.fd, -1)
        assert.equal((await fs.stat(key)).mode & 0o777, 0o644)
        assert.equal(await fs.readFile(key, 'utf8'), 'original key')
        assert.equal(await fs.readFile(cert, 'utf8'), 'certificate')
    })
}
