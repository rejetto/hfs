import { readFile, realpath, writeFile } from 'node:fs/promises'
import { try_ } from './cross'

interface NativeFileAttr {
    get(path: string, key: string, target?: string): Promise<Buffer | null>
    set(path: string, key: string, value: string): Promise<void>
}

export const nativeFileAttr: NativeFileAttr | undefined = process.platform === 'win32' ? {
    get: (path, key) => readFile(path + ':' + key),
    set: (path, key, value) => writeFile(path + ':' + key, value),
} : try_((): NativeFileAttr => {
    // @napi-rs/xattr distinguishes legacy empty deletion markers from missing attributes, which fs-x-attributes conflated on Linux
    const attrs: typeof import('@napi-rs/xattr') = require('@napi-rs/xattr')
    // HFS metadata belongs to the target, while the Unix binding operates on the symlink itself
    return {
        get: async (path, key, target) => attrs.getAttribute(target ?? await realpath(path), key),
        set: async (path, key, value) => attrs.setAttribute(await realpath(path), key, value),
    }
}, () => {
    console.warn("@napi-rs/xattr not available")
    return undefined
})
