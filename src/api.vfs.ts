// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import {
    getFreeVfsName, getNodeName, isSameFilenameAs, nodeIsFolder, saveVfs, urlToNode, vfs, VfsNode, applyParentToChild,
    permsFromParent, isRoot, nodeStats
} from './vfs'
import _ from 'lodash'
import { mkdir } from 'fs/promises'
import { ApiError, ApiHandlers } from './apiMiddleware'
import { dirname, join, resolve } from 'path'
import {
    enforceFinal, enforceStarting, hasFinalSlash, isDirectory, isValidFileName, isWindowsDrive, makeMatcher, pathDecode, pathEncode, PERM_KEYS,
    VFS_STORED_KEYS, statWithTimeout, VfsNodeAdminSend, normalizeVfsPath, apiAssertTypes, fsPath
} from './misc'
import {
    IS_WINDOWS, HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_SERVER_ERROR, HTTP_CONFLICT, HTTP_NOT_ACCEPTABLE,
    IS_BINARY, APP_PATH
} from './const'
import { getDiskSpace, getDiskSpaces, getDrives, reg } from './util-os'
import { getBaseUrlOrDefault, getServerStatus } from './listen'
import { SendListReadable } from './SendList'
import { walkDir } from './walkDir'
import { roots } from './roots'
import { invalidateDirectoryCache } from './directoryCache'

// to manipulate the tree we need the original node
async function urlToNodeOriginal(uri: string) {
    const n = await urlToNode(uri)
    return n?.isTemp ? n.original : n
}

export interface LsEntry { n:string, s?:number, m?:string, c?:string, k?:'d' }

export default {

    async get_vfs() {
        return { root: await recur() }

        async function recur(node=vfs.compiled()): Promise<VfsNodeAdminSend> {
            const { source } = node
            const stats = await nodeStats(node)
            const isFolder = nodeIsFolder(node)
            const copyStats: Pick<VfsNodeAdminSend, 'size' | 'birthtime' | 'mtime'> = stats ? _.pick(stats, ['size', 'birthtime', 'mtime'])
                : { size: source ? -1 : undefined }
            if (copyStats.mtime && (stats?.mtimeMs! - stats?.birthtimeMs!) < 1000)
                delete copyStats.mtime
            const inherited = node.parent && permsFromParent(node.parent, {})
            const byMasks = node.original && _.pickBy(node, (v,k) =>
                v !== (node.original as any)[k] // something is changing me...
                && (k === 'gui_asset'
                    ? v !== node.parent?.gui_asset // gui_asset inherits outside the permission helpers
                    : !(inherited && k in inherited) && PERM_KEYS.includes(k as any))) // ...must be masks
            return {
                ...copyStats,
                ...node.original || node,
                inherited,
                byMasks: _.isEmpty(byMasks) ? undefined : byMasks,
                website: node.children?.some(isSameFilenameAs('index.html'))
                    || isFolder && source && await statWithTimeout(join(source, 'index.html')).then(() => true, () => undefined)
                    || undefined,
                name: getNodeName(node),
                type: isFolder ? 'folder' : undefined,
                children: node.children && await Promise.all(node.children.map(async child =>
                    recur(await applyParentToChild(child, node)) ))
            }
        }
    },

    async set_vfs({ uri, props, uriRemaps={} }) {
        const n = uri && await urlToNodeOriginal(uri)
        if (!n)
            return new ApiError(HTTP_NOT_FOUND, 'path not found')
        if (props.name && props.name !== getNodeName(n)) {
            if (!isValidFileName(props.name))
                return new ApiError(HTTP_BAD_REQUEST, 'bad name')
            // check for siblings with the same name
            const parent = await urlToNodeOriginal(dirname(uri))
            if (parent?.children?.find(x => x !== n && isSameFilenameAs(props.name)(x)))
                return new ApiError(HTTP_CONFLICT, 'name already present')
        }
        Object.assign(n, sanitizeVfsProps(props))
        simplifyName(n)
        n.isFolder = undefined // reset field, it will be set by saveVfs
        // compute the remap before saveVfs replaces the tree and invalidates node identity
        if (!isRoot(n)) // not actually used by admin-panel but still
            uriRemaps[uri] = uriForNode(uri, n) // just in case the current node was modified
        await saveVfs()
        await updateRootsForVfsUriRemaps(uriRemaps)
        return n

        function uriForNode(uri: string, n: VfsNode) {
            return enforceFinal('/', dirname(uri).replace(/\\/g, '/')) + pathEncode(getNodeName(n)) + (nodeIsFolder(n) ? '/' : '')
        }
    },

    // legacy – not currently used by the UI
    async move_vfs({ from, parent }) {
        if (!from || !parent)
            return new ApiError(HTTP_BAD_REQUEST)
        const fromNode = await urlToNodeOriginal(from)
        if (!fromNode)
            return new ApiError(HTTP_NOT_FOUND, 'from not found')
        if (isRoot(fromNode))
            return new ApiError(HTTP_BAD_REQUEST, 'from is root')
        if (parent.startsWith(from))
            return new ApiError(HTTP_BAD_REQUEST, 'incompatible parent')
        const parentNode = await urlToNodeOriginal(parent)
        if (!parentNode)
            return new ApiError(HTTP_NOT_FOUND, 'parent not found')
        const name = getNodeName(fromNode)
        if (parentNode.children?.find(x => name === getNodeName(x)))
            return new ApiError(HTTP_CONFLICT, 'item with same name already present in destination')
        const oldParent = await urlToNodeOriginal(dirname(from))
        _.pull(oldParent!.children!, fromNode)
        if (_.isEmpty(oldParent!.children)) {
            delete oldParent!.children
        }
        ;(parentNode.children ||= []).push(fromNode)
        await saveVfs()
        await updateRootsForVfsUriRemaps({
            [from]: enforceFinal('/', parent) + pathEncode(name) + (nodeIsFolder(fromNode) ? '/' : '')
        })
        return {}
    },

    // legacy – not currently used by the UI
    async add_vfs({ parent, source, name, skip_source_check, ...rest }) {
        if (!source && !name)
            return new ApiError(HTTP_BAD_REQUEST, 'name or source required')
        if (name && !isValidFileName(name))
            return new ApiError(HTTP_BAD_REQUEST, 'bad name')
        const parentNode = parent ? await urlToNodeOriginal(parent) : vfs.compiled()
        if (!parentNode)
            return new ApiError(HTTP_NOT_FOUND, 'parent not found')
        if (!nodeIsFolder(parentNode))
            return new ApiError(HTTP_NOT_ACCEPTABLE, 'parent not a folder')
        if (isWindowsDrive(source))
            source += '\\' // slash must be included, otherwise it will refer to the cwd of that drive
        const isFolder = source && (skip_source_check ? hasFinalSlash(source) : await isDirectory(source))
        if (source && !skip_source_check && isFolder === undefined)
            return new ApiError(HTTP_NOT_FOUND, 'source not found')
        const child = { source, name, ...sanitizeVfsProps(rest) }
        name = getNodeName(child) // could be not given as input
        name = getFreeVfsName(parentNode.children, name)
        child.name = name
        simplifyName(child)
        ;(parentNode.children ||= []).unshift(child)
        await saveVfs()
        const link = rest.url ? undefined : await getBaseUrlOrDefault()
            + (parent ? enforceStarting('/', enforceFinal('/', parent)) : '/')
            + encodeURIComponent(getNodeName(child))
            + (isFolder ? '/' : '')
        return { name, link }
    },

    // legacy – not currently used by the UI
    async del_vfs({ uris }) {
        if (!uris || !Array.isArray(uris))
            return new ApiError(HTTP_BAD_REQUEST, 'bad uris')
        return {
            errors: await Promise.all(uris.map(async uri => {
                if (typeof uri !== 'string')
                    return HTTP_BAD_REQUEST
                const node = await urlToNodeOriginal(uri)
                if (!node)
                    return HTTP_NOT_FOUND
                if (isRoot(node))
                    return HTTP_NOT_ACCEPTABLE
                const parentNode = await urlToNodeOriginal(dirname(uri))
                const c = parentNode?.children // since node is not root, parentNode must exist and have children
                if (!c) // inconsistent state
                    return HTTP_SERVER_ERROR
                const idx = c.indexOf(node)
                if (idx < 0) // inconsistent state
                    return HTTP_SERVER_ERROR
                c.splice(idx, 1)
                if (!c.length)
                    parentNode.children = undefined
                return 0 // error code 0 is OK
            })).finally(saveVfs)
        }
    },

    get_cwd() {
        return { path: process.cwd() }
    },

    async resolve_path({ path, closestFolder }) {
        path = resolve(path)
        if (closestFolder)
            while (path && !await isDirectory(path)) {
                const parent = dirname(path)
                if (parent === path) break // an unavailable root has no other parent to try
                path = parent
            }
        return { path, isFolder: await isDirectory(path) }
    },

    async mkdir({ path }) {
        await mkdir(fsPath(path), { recursive: true })
        invalidateDirectoryCache(path)
        return {}
    },

    get_disk_spaces: getDiskSpaces,

    get_ls({ path, files=true, fileMask }, ctx) {
        return new SendListReadable<LsEntry>({
            async doAtStart(list) {
                if (!path && IS_WINDOWS) {
                    try {
                        for (const n of await getDrives())
                            list.add({ n, k: 'd' })
                    } catch (error) {
                        list.error(String(error))
                        console.debug(error)
                    }
                    return list.close()
                }
                const sendPropsAsap = getDiskSpace(path).then(x => x && list.props(x)).catch(() => {}) // listing can fail before we await the disk-space query
                try {
                    const matching = makeMatcher(fileMask)
                    path = isWindowsDrive(path) ? path + '\\' : resolve(path || '/')
                    await walkDir(path, { ctx }, async entry => {
                        if (ctx.isAborted())
                            return null
                        const {path:name} = entry
                        const isDir = entry.isDirectory()
                        if (!isDir)
                            if (!files || fileMask && !matching(name))
                                return
                        try {
                            const stats = entry.stats || await statWithTimeout(join(path, name))
                            list.add({
                                n: name,
                                s: stats.size,
                                c: stats.birthtime.toJSON(),
                                m: stats.mtime.toJSON(),
                                k: isDir ? 'd' : undefined,
                            })
                        } catch {} // just ignore entries we can't stat
                    })
                    await sendPropsAsap
                    list.close()
                } catch (e: any) {
                    list.error(e.code || e.message || String(e), true)
                }
            }
        })
    },

    async windows_integration({ parent }) {
        apiAssertTypes({ string: { parent } })
        // keep the VFS path out of PowerShell syntax and Explorer's placeholder expansion
        const encodedParent = Buffer.from(parent, 'utf8').toString('base64')
        const status = await getServerStatus(true)
        const useHttp = status.http.listening
        const h = useHttp ? status.http : status.https // prefer http on localhost
        const url = h.srv!.name + '://localhost:' + h.port
        for (const k of ['*', 'Directory']) {
            await reg('add', WINDOWS_REG_KEY.replace('*', k), '/ve', '/f', '/d', 'Add to HFS (new)')
            await reg('add', WINDOWS_REG_KEY.replace('*', k), '/v', 'icon', '/f', '/d', IS_BINARY ? process.execPath : APP_PATH + '\\hfs.ico')
            await reg('add', WINDOWS_REG_KEY.replace('*', k) + '\\command', '/ve', '/f', '/d', `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12;
            $wsh = New-Object -ComObject Wscript.Shell;
            $j = @{parent=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedParent}')); source=@'\n%1\n'@} | ConvertTo-Json -Compress
            $j = [System.Text.Encoding]::UTF8.GetBytes($j);
            ${useHttp ? '' : '[System.Net.ServicePointManager]::ServerCertificateValidationCallback = {$true}'}  
            try {
                $res = Invoke-WebRequest -Uri '${url}/~/api/add_vfs' -UseBasicParsing -Method POST -Headers @{ 'x-hfs-anti-csrf' = '1' } -ContentType 'application/json' -TimeoutSec 3 -Body $j; 
                $json = $res.Content | ConvertFrom-Json; $link = $json.link; $link | Set-Clipboard;
                $wsh.Popup('The link is ready to be pasted');
            } catch { $wsh.Popup($_.Exception.Message + ' – ' + '${url}', 0, 'Error', 16); }"`)
        }
        return {}
    },

    async windows_integrated() {
        return {
            is: await reg('query', WINDOWS_REG_KEY)
                .then(x => x.includes('REG_SZ'), () => false)
        }
    },

    async windows_remove() {
        for (const k of ['*', 'Directory'])
            await reg('delete', WINDOWS_REG_KEY.replace('*',k), '/f')
        return {}
    },

} satisfies ApiHandlers

// pick only selected props, and consider null and empty string as undefined, as it's the default value and we don't want to store it
export function pickProps(o: any, keys: string[]) {
    const ret: any = {}
    if (o && typeof o === 'object')
        for (const k in o)
            if (keys.includes(k))
                ret[k] = o[k] === null || o[k] === '' ? undefined : o[k]
    return ret
}

function sanitizeVfsProps(props: any) {
    const ret = pickProps(props, VFS_STORED_KEYS)
    if (ret.masks && typeof ret.masks !== 'object')
        ret.masks = undefined
    if (props?.children === null)
        delete ret.children
    else if (Array.isArray(props?.children))
        ret.children = !props.children.length ? undefined
            : props.children.map(sanitizeVfsProps)
    return ret
}

function updateRootsForVfsUriRemaps(uriRemaps={}) {
    const remaps = Object.entries(uriRemaps)
        .map(([from, to]) => [normalizeVfsId(from), normalizeVfsId(to)] as const)
        .filter(x => x[0] !== x[1])
        .sort(([a], [b]) => b.length - a.length) // longest first because, in case of both parent and child, it's more specific
    let changed = false
    const updatedRoots = _.mapValues(roots.get(), root => {
        if (typeof root !== 'string' || !root) return root
        const normalizedRoot = normalizeVfsPath(root)
        for (const [from, to] of remaps) {
            // roots are stored outside the VFS tree, so rename/move edits need an explicit path remap
            const remappedRoot = replaceUriPrefix(normalizedRoot, from, to)
            if (!remappedRoot) continue
            if (remappedRoot !== root)
                changed = true
            return remappedRoot
        }
        return root
    })
    if (changed)
        roots.set(updatedRoots)

    function normalizeVfsId(uri: unknown) {
        return normalizeVfsPath(pathDecode(String(uri)) || '/') // admin remaps come from tree ids, while roots are stored as readable VFS paths
    }

    function replaceUriPrefix(uri: string, oldPrefix: string, newPrefix: string) {
        return uri === oldPrefix ? newPrefix
            : uri.startsWith(oldPrefix) ? newPrefix + uri.slice(oldPrefix.length)
                : ''
    }
}

export function simplifyName(node: VfsNode) {
    const { name, ...noName } = node
    if (getNodeName(noName) === name)
        delete node.name
}

const WINDOWS_REG_KEY = 'HKCU\\Software\\Classes\\*\\shell\\AddToHFS3'
