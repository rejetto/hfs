import { dirname } from 'node:path'

// the Bun executable replaces these exports with references to the bundled modules
export const srcDir = __dirname
export const pluginRequire = require
// Bun's built-in ws drops Set-Cookie and rejects upgrades after async middleware yields to I/O
export const { WebSocketServer }: typeof import('ws') = process.versions.bun
    ? require(dirname(require.resolve('ws/package.json')))
    : require('ws')
