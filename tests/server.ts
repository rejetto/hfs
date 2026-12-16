import { resolve } from 'node:path'

// Bun must start the compiled entry point even for tests that normally launch TypeScript
const bun = process.env.TEST_HFS_BUN
export const serverRuntime = bun || process.execPath
export const compiledServer = resolve(__dirname, bun ? '../dist/src/start.js' : '../dist/src/index.js')
export const sourceServerArgs = bun ? [compiledServer] : ['--import', 'tsx', resolve(__dirname, '../src/index.ts')]
