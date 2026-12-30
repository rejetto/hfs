import { constants } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'

const PRIVATE_KEY_MODE = 0o600

export async function saveCertificate(fileName: string, cert: string, key: string | Buffer) {
    const files = { cert: fileName + '.cer', private_key: fileName + '.key' }
    await writePrivateKey(files.private_key, key)
    await writeFile(files.cert, cert)
    return files
}

async function writePrivateKey(path: string, key: string | Buffer) {
    // Windows uses ACLs and does not implement POSIX owner-only permissions
    if (process.platform === 'win32')
        return writeFile(path, key, { mode: PRIVATE_KEY_MODE })

    // the creation mode doesn't affect existing keys, so protect the open file before truncating it
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT, PRIVATE_KEY_MODE)
    try {
        const { uid, mode } = await file.stat()
        if (uid !== process.geteuid?.())
            throw Error(`Cannot replace ${path}: the private key is owned by another user`)
        if ((mode & 0o777) !== PRIVATE_KEY_MODE) {
            await file.chmod(PRIVATE_KEY_MODE)
            const updated = await file.stat()
            if ((updated.mode & 0o777) !== PRIVATE_KEY_MODE)
                throw Error(`Cannot set owner-only permissions on ${path}`)
        }
        await file.truncate(0)
        await file.writeFile(key)
    }
    finally {
        await file.close()
    }
}
