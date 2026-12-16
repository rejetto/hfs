// run after build-all and dist-modules, which prepares the native bindings for every target
import { execFileSync } from 'node:child_process'
import { cpSync, createWriteStream, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import glob from 'fast-glob'

if (!Bun.semver.satisfies(Bun.version, '>=1.5.0'))
    throw Error("Building HFS executables requires Bun 1.5.0 or later")

const targets = {
    'windows-x64': 'bun-windows-x64-baseline',
    'linux-x64': 'bun-linux-x64-baseline',
    'linux-arm64': 'bun-linux-arm64',
    'mac-x64': 'bun-darwin-x64',
    'mac-arm64': 'bun-darwin-arm64',
}
process.chdir(resolve(import.meta.dir, '../dist'))
const { dependencies, version } = await Bun.file('package.json').json()
const modules = readdirSync('src').filter(file => file.endsWith('.js')).map(file => './' + file.slice(0, -3))
// plugins also use Koa's content-disposition dependency
const names = [...modules, ...Object.keys(dependencies), 'content-disposition']
// literal requires let Bun reuse the same module instances as the server
const cases = names.map(name => {
    // Bun reserves the bare ws specifier for its built-in implementation, even with a build alias
    const path = name === 'ws' ? '../node_modules/ws' : name
    return `case ${JSON.stringify(name)}: return require(${JSON.stringify(path)})`
}).join('\n')

const serverModules = {
    name: 'server-modules',
    setup(build) {
        build.onLoad({ filter: /[/\\]src[/\\]serverModules\.js$/ }, () => ({
            loader: 'js',
            contents: `
                // __dirname points to the build machine and Windows workers require forward slashes
                exports.srcDir = require('node:path').dirname(Bun.main).replaceAll('\\\\', '/') + '/src'
                exports.pluginRequire = function pluginRequire(name) {
                    switch (name.startsWith('./') ? name.replace(/\\.js$/, '') : name) {
                        ${cases}
                        default: return require(name)
                    }
                }
                exports.WebSocketServer = exports.pluginRequire('ws').WebSocketServer
            `,
        }))
    },
}

const tag = 'bun-v' + Bun.version
const license = await fetch(`https://raw.githubusercontent.com/oven-sh/bun/${tag}/LICENSE.md`)
if (!license.ok) throw Error(`Cannot download Bun notices for ${tag}: ${license.status}`)
const notices = `Bun ${Bun.version}\nhttps://github.com/oven-sh/bun/tree/${tag}\n\n` + await license.text()

const platform = { darwin: 'mac', win32: 'windows' }[process.platform] || process.platform
const nativeTarget = `${platform}-${process.arch}`
const requested = process.argv[2] || nativeTarget
for (const name of requested === 'all' ? Object.keys(targets) : [requested])
    await buildPackage(name)

async function buildPackage(name) {
    if (!Object.hasOwn(targets, name)) throw Error("Unsupported target " + name)
    // Bun can only generate AOT code for the host OS and architecture
    const aot = name === nativeTarget
    console.log("Building", name, aot ? "with AOT and trim" : "with JIT and trim (cross-compiling)")
    const dir = resolve('bun', name)
    const windows = name === 'windows-x64'
    const filename = windows ? 'hfs.exe' : 'hfs'
    const outfile = resolve(dir, filename)
    const crossWindows = windows && process.platform !== 'win32'
    const temp = crossWindows && mkdtempSync(resolve(tmpdir(), 'hfs-runtime-'))
    try {
        await compile(temp ? windowsRuntime(temp) : undefined)
    }
    finally {
        if (temp) rmSync(temp, { recursive: true, force: true })
    }
    if (name.startsWith('mac-') && process.platform === 'darwin')
        execFileSync('codesign', ['--force', '--sign', '-', outfile])

    await archivePackage(name, dir, filename)

    function compile(executablePath) {
        return Bun.build({
            // AOT keeps the entry path in Bun.main, so start at the root of the embedded assets
            files: { 'entry.js': "require('./src/start.js')" },
            entrypoints: ['entry.js', 'src/statWorker.js'],
            root: '.',
            compile: {
                target: targets[name], outfile,
                ...executablePath && { executablePath },
                windows: windows && !crossWindows ? { icon: resolve('hfs.ico') } : undefined,
                assets: ['package.json', 'central.json', 'frontend', 'admin'],
                aot,
                trim: true,
                // external plugins load code from disk and native modules such as sharp need package metadata
                aotAllowCodeFromDisk: aot,
                autoloadPackageJson: true,
                autoloadDotenv: false,
                autoloadBunfig: false,
            },
            // the development proxy and unzipper's optional S3 client are absent from the distribution
            external: ['koa-better-http-proxy', '@aws-sdk/client-s3'],
            plugins: [serverModules],
        })
    }
}

// cross-compilation ignores windows.icon, and resedit cannot edit the extra section added by Bun
function windowsRuntime(cwd) {
    const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json',
        '@oven/bun-windows-x64-baseline@' + Bun.version], { cwd, encoding: 'utf8' }))
    execFileSync('tar', ['-xf', filename, 'package/bin/bun.exe'], { cwd })
    execFileSync('npx', ['--yes', 'resedit-cli@3.1.1', '--ignore-signed', '--in', 'package/bin/bun.exe',
        '--icon', '1,' + resolve('hfs.ico'), '--out', 'runtime.exe'], { cwd })
    return resolve(cwd, 'runtime.exe')
}

async function archivePackage(name, dir, filename) {
    // archive only distribution files, even when the staging directory was already used
    const zip = new ZipFile()
    zip.addFile(resolve(dir, filename), filename, { mode: 0o100755 })
    for (const file of await glob(['plugins/**/*', '*.txt'])) {
        const dest = resolve(dir, file)
        cpSync(file, dest)
        zip.addFile(dest, file)
    }
    const noticeFile = resolve(dir, 'BUN-NOTICES.txt')
    await Bun.write(noticeFile, notices)
    zip.addFile(noticeFile, 'BUN-NOTICES.txt')
    const archive = `hfs-${name}-${version}.zip`
    zip.end()
    await pipeline(zip.outputStream, createWriteStream(archive))
    console.log(archive)
}
