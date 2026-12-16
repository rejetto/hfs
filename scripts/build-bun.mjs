// run with bun scripts/build-bun.mjs after building HFS and preparing dist-modules
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

process.chdir(resolve(import.meta.dir, '../dist'))
const outfile = resolve('bun', process.platform === 'win32' ? 'hfs.exe' : 'hfs')
const { dependencies } = await Bun.file('package.json').json()
const modules = readdirSync('src').filter(file => file.endsWith('.js')).map(file => './' + file.slice(0, -3))
// plugins also use Koa's content-disposition dependency
const names = [...modules, ...Object.keys(dependencies), 'content-disposition']
// literal requires let Bun reuse the same module instances as the server
const cases = names.map(name => {
    const id = JSON.stringify(name)
    return `case ${id}: return require(${id})`
}).join('\n')

await Bun.build({
    entrypoints: ['src/start.js', 'src/statWorker.js'],
    root: '.',
    compile: {
        outfile,
        windows: process.platform === 'win32' ? { icon: resolve('hfs.ico') } : undefined,
        assets: ['package.json', 'central.json', 'frontend', 'admin'],
        autoloadDotenv: false,
        autoloadBunfig: false,
    },
    // the development proxy and unzipper's optional S3 client are absent from the distribution
    external: ['koa-better-http-proxy', '@aws-sdk/client-s3'],
    plugins: [{
        name: 'plugin-require',
        setup(build) {
            build.onLoad({ filter: /[/\\]src[/\\]pluginRequire\.js$/ }, () => ({
                loader: 'js',
                contents: `
                    exports.pluginRequire = function pluginRequire(name) {
                        switch (name.startsWith('./') ? name.replace(/\\.js$/, '') : name) {
                            ${cases}
                            default: return require(name)
                        }
                    }
                `,
            }))
        },
    }],
})
if (process.platform === 'darwin')
    execFileSync('codesign', ['--force', '--sign', '-', outfile])
