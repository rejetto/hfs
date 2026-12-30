const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { execFileSync } = require('node:child_process')

// npm installs only the host binding, but dist is also used to build executables for other platforms
const modules = join(__dirname, '../dist/node_modules')
const bindings = require(join(modules, '@napi-rs/xattr/package.json')).optionalDependencies
const missing = Object.entries(bindings).filter(([name]) => !fs.existsSync(join(modules, name)))
if (missing.length) {
    const cwd = fs.mkdtempSync(join(tmpdir(), 'hfs-xattr-'))
    try {
        const specs = missing.map(([name, version]) => name + '@' + version)
        const archives = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--json', '--ignore-scripts', ...specs], { cwd, encoding: 'utf8' })
        for (const { name, filename, integrity } of JSON.parse(archives)) {
            if (integrity !== require('../package-lock.json').packages['node_modules/' + name].integrity)
                throw Error('Unexpected package integrity for ' + name)
            const dest = join(modules, name)
            fs.mkdirSync(dest, { recursive: true })
            execFileSync('tar', ['-xzf', join(cwd, filename), '-C', dest, '--strip-components', '1'])
        }
    }
    finally { fs.rmSync(cwd, { recursive: true, force: true }) }
}
