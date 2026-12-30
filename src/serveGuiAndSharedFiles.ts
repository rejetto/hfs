import Koa from 'koa'
import { checkDeletePermission } from './deletePermission'
import { basename, dirname, join } from 'path'
import { getDefaultFile, getNodeName, getVirtualName, nodeIsFolder, statusCodeForMissingPerm, urlToNode, vfs, VfsNodeWithPath, walkNode } from './vfs'
import { sendErrorPage } from './errorPages'
import events from './events'
import {
    ADMIN_URI, FRONTEND_URI, HTTP_FORBIDDEN, HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND,
    HTTP_UNAUTHORIZED, HTTP_SERVER_ERROR, HTTP_OK, ICONS_URI, HTTP_FAILED_DEPENDENCY, UPLOAD_TEMP_HASH,
    BASIC_AUTHENTICATE_HEADER
} from './cross-const'
import { getUploadTempFor, uploadWriter } from './upload'
import { handleMultipartUpload } from './multipartUpload'
import { pipeline } from 'stream/promises'
import { Readable, Transform } from 'stream'
import { serveFile, serveFileNode } from './serveFile'
import { BUILD_TIMESTAMP, DEV, MIME_AUTO, VERSION } from './const'
import { zipStreamFromFolder } from './zip'
import { preventAdminAccess, favicon } from './adminApis'
import { serveGuiFiles } from './serveGuiFiles'
import mount from 'koa-mount'
import { baseUrl } from './listen'
import {
    prepareFileAttrChange, filterMapGenerator, isValidFileName, loadFileCached, pathEncode,
    pathDecodeSegments, safeDecodeURIComponent, try_, enforceFinal,
} from './misc'
import { roots } from './roots'
import XXH from 'xxhashjs'
import fs from 'fs'
import { rm } from 'fs/promises'
import { invalidateDirectoryCache } from './directoryCache'
import { setCommentFor } from './comments'
import { basicWeb, shouldBeBasic } from './basicWeb'
import { basicLoginForm, handleBasicAuth } from './basicAuth'
import { customizedIcons, ICONS_FOLDER } from './icons'
import { getPluginInfo } from './plugins'
import { deleteUploadOwner, getNodeMatchingSource } from './uploadOwners'

const serveFrontendFiles = serveGuiFiles(process.env.FRONTEND_PROXY, FRONTEND_URI)
const serveFrontendPrefixed = mount(FRONTEND_URI.slice(0,-1), serveFrontendFiles)
const serveAdminFiles = serveGuiFiles(process.env.ADMIN_PROXY, ADMIN_URI)
const serveAdminPrefixed = mount(ADMIN_URI.slice(0,-1), serveAdminFiles)

export const guiFilesMiddleware: Koa.Middleware = async (ctx, next) => {
    const { path } = ctx
    // dynamic import on frontend|admin (used for non-https login) while developing (vite4) is not producing a relative path
    if (DEV && path.startsWith('/node_modules/')) {
        const { referer: r } = ctx.headers
        return try_(() => r && new URL(r).pathname?.startsWith(ADMIN_URI)) ? serveAdminFiles(ctx, next)
            : serveFrontendFiles(ctx, next)
    }
    if (path.startsWith(FRONTEND_URI) && !path.endsWith('/'))
        return serveFrontendPrefixed(ctx, next)
    if (path.length === ADMIN_URI.length - 1 && ADMIN_URI.startsWith(path))
        return ctx.redirect(ctx.state.revProxyPath + ADMIN_URI)
    if (path.startsWith(ADMIN_URI))
        return preventAdminAccess(ctx) ? sendErrorPage(ctx, HTTP_FORBIDDEN) : serveAdminPrefixed(ctx, next)
    if (path.startsWith(ICONS_URI)) {
        const a = path.substring(ICONS_URI.length).split('/')
        const iconName = a.at(-1)
        if (!iconName) return
        const plugin = a.length > 1 && getPluginInfo(a[0]!) // an extra level in the path indicates a plugin
        const file = plugin ? plugin.icons?.[iconName] : customizedIcons?.[iconName]
        if (!file) return
        ctx.state.considerAsGui = true
        return serveFile(ctx, join(plugin?.folder || '', ICONS_FOLDER, file), MIME_AUTO)
    }
    return next()
}

export const serveSharedFiles: Koa.Middleware = async (ctx, next) => {
    if (await handleBasicAuth(ctx)) return
    const { path } = ctx
    const { get } = ctx.query
    const getUploadTempHash = get === UPLOAD_TEMP_HASH
    if (ctx.method === 'PUT' || getUploadTempHash) { // PUT is what you get with `curl -T file url/`
        const decPath = safeDecodeURIComponent(path, '')
        const fn = basename(decPath)
        const folderUri = pathEncode(dirname(decPath)) // re-encode to get readable urls
        const folder = await urlToNode(folderUri, ctx, vfs.compiled(), { allowMissing: true }) // we don't require the folder to already exist, but to be mapped on disk AND to have proper permissions
        if (!folder)
            return sendErrorPage(ctx, HTTP_NOT_FOUND)
        ctx.state.uploadPath = decPath
        if (getUploadTempHash) {
            if (!folder.source || !isValidFileName(fn))
                return sendErrorPage(ctx, HTTP_NOT_FOUND)
            if (statusCodeForMissingPerm(folder, 'can_upload', ctx))
                return
            const source = getUploadTempFor(join(folder.source, fn))
            const uri = enforceFinal('/', folder.vfsPath) + pathEncode(getVirtualName(basename(source), folder, source))
            if (!await getNodeMatchingSource(uri, ctx, source))
                return sendErrorPage(ctx, HTTP_NOT_FOUND)
            return loadFileCached(source, calcHash) // negligible memory leak
                .then(x => ctx.body = x.content, e => ctx.status = e?.code === 'ENOENT' ? HTTP_NOT_FOUND : HTTP_SERVER_ERROR)
        }
        const dest = await uploadWriter(folder, folderUri, fn, ctx)
        if (dest) {
            ctx.req.pipe(dest).on('error', err => {
                ctx.status = HTTP_SERVER_ERROR
                ctx.body = err.message || String(err)
            })
            ctx.req.on('close', () => dest.end())
            const uri = await dest.lockMiddleware  // we need to wait more than just the stream
            if (uri) { // falsy = aborted
                const source = ctx.state.uploadDestinationPath!
                const name = basename(source)
                const publicName = getVirtualName(name, folder, source)
                // keep the original URI for upload clients that use the physical name
                const result: { uri: string, publicName?: string | null } = { uri }
                if (publicName !== name)
                    result.publicName = publicName
                if (folder.rename || folder.children?.length) {
                    const publicUri = enforceFinal('/', folderUri) + pathEncode(publicName)
                    // a display name can resolve to a different file that shadows this upload
                    if (!await getNodeMatchingSource(publicUri, ctx, source))
                        result.publicName = null
                }
                ctx.body = result
            }
            else if (ctx.status === 404) // nodejs already sent 400, but koa ignores it (ctx.headersSent is false and ctx.status is 404), so we adjust koa state to have correct data in the log
                ctx.status = 400
        }
        return
    }
    if (ctx.state.getOrHead && /^\/favicon.ico(\??.*)/.test(ctx.originalUrl) && favicon.get()) // originalUrl to not be subject to changes (vhosting plugin)
        return serveFile(ctx, favicon.get())
    let node = await urlToNode(path, ctx)
    if (!node)
        return sendErrorPage(ctx, HTTP_NOT_FOUND)
    if (ctx.method === 'POST') // curl -F upload=@file url/
        return handleMultipartUpload(ctx, node)
    if (ctx.method === 'DELETE') {
        const { source } = node
        if (!source)
            return ctx.status = HTTP_METHOD_NOT_ALLOWED
        try {
            if (!await checkDeletePermission(node, ctx))
                return
            if ((await events.emitAsync('deleting', { node, ctx }))?.isDefaultPrevented())
                return ctx.status = HTTP_FAILED_DEPENDENCY
            const deleteAttrs = await prepareFileAttrChange(source, undefined, node.isFolder)
            await rm(source, { recursive: true })
            invalidateDirectoryCache(source)
            await deleteAttrs?.()
            deleteUploadOwner(node.vfsPath)
            void setCommentFor(source, '') // necessary only to clean a possible descript.ion or kvstorage
            return ctx.status = HTTP_OK
        } catch (e: any) {
            ctx.body = String(e)
            return ctx.status = HTTP_SERVER_ERROR
        }
    }
    if (path.endsWith('/') && !get) // final slash needed on browsers to make resource urls working with html pages
        node = await getDefaultFile(node, ctx) || node
    // classify the resolved default so a file can override its folder's GUI status
    if (node.gui_asset)
        ctx.state.considerAsGui = true
    if (get === 'icon')
        return serveFile(ctx, node.icon || '|') // pipe to cause not-found
    if (!nodeIsFolder(node))
        return node.url ? ctx.redirect(node.url)
            : !node.source ? sendErrorPage(ctx, HTTP_METHOD_NOT_ALLOWED) // !dir && !source is not supported at this moment
            : !statusCodeForMissingPerm(node, 'can_read', ctx) ? serveFileNode(ctx, node) // all good
            : ctx.status !== HTTP_UNAUTHORIZED ? null // all errors don't need extra handling, except unauthorized
            : shouldBeBasic(ctx) ? requestBasicLogin()
            : ctx.query.dl === undefined && (ctx.state.serveApp = true) && serveFrontendFiles(ctx, next)
    if (!path.endsWith('/'))
        return ctx.redirect(ctx.state.revProxyPath + ctx.originalUrl.replace(/(\?|$)/, '/$1')) // keep query-string, if any
    if (statusCodeForMissingPerm(node, 'can_list', ctx)) {
        if (ctx.status === HTTP_FORBIDDEN)
            return sendErrorPage(ctx, HTTP_FORBIDDEN)
        // download managers may need an HTTP authentication challenge instead of an HTML form
        const { authenticate } = ctx.query
        const downloadManagerDetected = /DAP|FDM|[Mm]anager/.test(ctx.get('user-agent'))
        if (downloadManagerDetected || authenticate)
            return ctx.set('WWW-Authenticate', authenticate || BASIC_AUTHENTICATE_HEADER)
        if (shouldBeBasic(ctx))
            return requestBasicLogin()
        ctx.state.serveApp = true
        return serveFrontendFiles(ctx, next)
    }
    ctx.set({ server: `HFS ${VERSION} ${BUILD_TIMESTAMP}` })
    return get === 'zip' ? zipStreamFromFolder(node, ctx)
        : get === 'list' ? sendFolderList(node, ctx)
        : (basicWeb(ctx, node) || serveFrontendFiles(ctx, next))

    function requestBasicLogin() {
        if (/^Mozilla\//.test(ctx.get('user-agent')) || ctx.get('accept').includes('text/html'))
            return basicLoginForm(ctx)
        ctx.set('WWW-Authenticate', BASIC_AUTHENTICATE_HEADER)
        return sendErrorPage(ctx)
    }
}

async function sendFolderList(node: VfsNodeWithPath, ctx: Koa.Context) {
    if ((await events.emitAsync('getList', { node, ctx }))?.isDefaultPrevented())
        return
    let { depth=0, folders, prepend } = ctx.query
    ctx.type = 'text'
    if (prepend === undefined || prepend === '*') { // * = force auto-detection even if we have baseUrl set
        const { URL } = ctx
        const requestBase = URL.protocol + '//' + URL.host + ctx.state.revProxyPath
        const configuredBaseUrl = prepend === undefined && baseUrl.get()
        const configuredRoot = configuredBaseUrl && roots.compiled()(baseUrl.compiled() || '')
        const pathInConfiguredRoot = configuredRoot && (configuredRoot === '/' ? ctx.path
            : ctx.path.startsWith(configuredRoot) ? ctx.path.slice(configuredRoot.length - 1)
                : ctx.path === configuredRoot.slice(0, -1) ? '/'
                    : false)
        // base_url may expose a host-rooted home; use it only for VFS paths inside that host root
        const [base, path] = !configuredBaseUrl ? [requestBase, ctx.path]
            : pathInConfiguredRoot === false ? [requestBase, ctx.path]
                : [configuredBaseUrl, pathInConfiguredRoot || ctx.path]
        // redo the encoding our way, keeping unicode chars unchanged. decode each segment separately because decodeURI preserves reserved escapes like %3A, which pathEncode would double-encode
        prepend = base + pathDecodeSegments(path, pathEncode)
    }
    const walker = walkNode(node, { ctx, depth: depth === '*' ? Infinity : Number(depth), parallelizeRecursion: false, useCache: true }) // parallelization produces out-of-order results, and we don't want it like that here
    ctx.body = Readable.from(filterMapGenerator(walker, async el => {
        const isFolder = nodeIsFolder(el)
        return !folders && isFolder ? undefined
            : prepend + pathEncode(getNodeName(el)) + (isFolder ? '/' : '') + '\n'
    }))
}

async function calcHash(fn: string, limit=Infinity) {
    const hash = XXH.h32()
    const stream = new Transform({
        transform(chunk, enc, done) {
            hash.update(chunk)
            done()
        }
    })
    console.debug('Hashing', fn)
    await pipeline(fs.createReadStream(fn, { end: limit - 1 }), stream)
    console.debug('Hashed', fn)
    return hash.digest().toString(16)
}

declare module "koa" {
    interface DefaultState {
        serveApp?: boolean // please, serve the frontend app
        uploadPath?: string // current one
        uploads?: string[] // in case of request with potentially multiple uploads (POST), we register all filenames (no full path)
    }
}
