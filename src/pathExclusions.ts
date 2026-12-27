import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'

// match whole components even on Windows volumes mounted on other operating systems
const excludedPath = /(?:^|\/)\$recycle\.bin(?:\/|$)/i

export function isExcludedPath(path?: string) {
    if (!path) return false
    return excludedPath.test(sep === '\\' ? path.replaceAll('\\', '/') : path)
}

export async function resolvesToExcludedPath(path: string) {
    return isExcludedPath(await realpath(path).catch(() => undefined))
}
