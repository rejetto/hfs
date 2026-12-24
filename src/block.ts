// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { defineConfig, getConfig } from './config'
import { Connection, disconnect, getConnections } from './connections'
import { CFG, makeNetMatcher, MINUTE, onlyTruthy } from './misc'
import { isIP } from 'net'
import _ from 'lodash'
import events from './events'
import { activeSelfChecks } from './selfCheck'
import { hasAcmeHttpChallenge } from './acme'

export interface BlockingRule { ip: string, comment?: string, expire?: Date, disabled?: boolean }

export const block = defineConfig(CFG.block, [] as BlockingRule[], rules => {
    const now = new Date()
    return !Array.isArray(rules) ? []
        : onlyTruthy(rules.map(rule => {
            rule.expire &&= new Date(rule.expire)
            return !rule.disabled && (rule.expire || now) >= now && makeNetMatcher(rule.ip)
        }))
})

const checkedIp = Symbol('checkedIp')
events.on('connection', applyBlock)
events.on('connectionUpdated', (conn: Connection) => {
    // a proxy can reuse one connection for different clients
    if (conn.ctx && conn.ctx.ip !== conn[checkedIp])
        applyBlock(conn)
})
block.sub(() => {
    for (const conn of getConnections()) {
        // invalidate the old decision even when the new check must wait for headers
        conn[checkedIp] = undefined
        applyBlock(conn)
    }
})

function applyBlock(conn: Connection) {
    const { ctx } = conn
    if (!block.compiled().length || ctx?.state.skipFilters) return
    // wait for headers when the client IP or a self-check/ACME exemption depends on the request
    if (!ctx && (getConfig(CFG.proxies) > 0 || activeSelfChecks || hasAcmeHttpChallenge())) return
    const ip = conn.ip
    conn[checkedIp] = ip
    if (ip && isBlocked(ip))
        disconnect(ctx ?? conn, 'block-ip')
}

export function isBlocked(ip: string) {
    return block.compiled().find(rule => rule(ip))
}

setInterval(() => { // twice a minute, check if any block has expired
    const now = new Date()
    const next = block.get().filter(x => !x.expire || x.expire > now)
    const n = block.get().length - next.length
    if (!n) return
    console.log("Blocking rules:", n, "expired")
    block.set(next)
}, MINUTE/2)

export function addBlock(rule: BlockingRule, merge?: Partial<BlockingRule>) {
    if (isIP(rule.ip) && isBlocked(rule.ip)) return // already
    block.set(was => {
        const match = merge && _.matches(merge)
        const foundIdx = match ? _.findIndex(was, v => match(v) && !v.disabled) : -1
        // in case the rule is disabled, and isBlocked returned false
        return foundIdx < 0 ? [...was, { ...merge, ...rule }] // add as new rule
            : was.map((x, i) => i === foundIdx ? { ...x, ...rule, ip: `${x.ip}|${rule.ip}` } : x)
    })
}
