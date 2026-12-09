import { setTimeout as delay } from 'node:timers/promises'
import type { DnsCleanup, DnsCredentials, DnsField, DnsRecord } from './acmeDns'
import { pendingPromise } from './cross'
import { httpStream, readTextLimited } from './util-http'

type Present = (endpoint: string, record: DnsRecord, credentials: DnsCredentials) => Promise<DnsCleanup>
interface NativeDnsDriver {
    present: Present
    fields: Record<string, DnsField>
    help_url: string
}
const token = { token: { label: "API token", secret: true } }
export const nativeDnsDrivers = new Map<string, NativeDnsDriver>([
    ['hetzner-cloud1', { present: presentHetzner, fields: token, help_url: 'https://console.hetzner.com/' }],
    ['desec1', { present: presentDesec, fields: token, help_url: 'https://desec.io/tokens' }],
    ['route53-1', {
        fields: { zoneId: { label: "Hosted zone ID" }, accessKeyId: { label: "Access key ID" },
            secretAccessKey: { label: "Secret access key", secret: true } },
        help_url: 'https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-permissions.html',
        present(...args) {
            // load the AWS SDK only when this provider is used, including in packaged HFS
            const { presentRoute53 } = require('./acmeRoute53') as typeof import('./acmeRoute53')
            return presentRoute53(...args)
        },
    }],
])

const updates = new Map<string, Promise<void>>()
export async function acquireDnsLock(key: string) {
    const previous = updates.get(key)
    const done = pendingPromise<void>()
    updates.set(key, done)
    await previous
    return () => {
        done.resolve()
        if (updates.get(key) === done) updates.delete(key)
    }
}

// serialize mutations within one zone while allowing parallel ACME authorizations
export async function presentDnsChange(zone: string, change: (add: boolean) => Promise<boolean>): Promise<DnsCleanup> {
    const created = await update(true)
    return async () => { if (created) await update(false) }

    async function update(add: boolean) {
        const release = await acquireDnsLock(zone)
        try { return await change(add) }
        finally { release() }
    }
}

async function dnsJson<T>(url: string, authorization: string, method: string, body?: object, allowMissing=false): Promise<T | undefined> {
    const until = Date.now() + 60_000
    for (;;) {
        const response = await httpStream(url, {
            method, body, headers: { authorization }, noRedirect: true, httpThrow: false, timeout: 20_000,
        })
        try {
            // deSEC throttles writes per zone even when several independent names are validated together
            const retryMs = Number(response.headers['retry-after']) * 1000
            if (response.statusCode === 429 && retryMs > 0 && Date.now() + retryMs <= until) {
                response.destroy()
                await delay(retryMs)
                continue
            }
            if (allowMissing && response.statusCode === 404) return
            if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300)
                throw Error(`DNS API returned HTTP ${response.statusCode}`)
            const data = await readTextLimited(response, 1024 * 1024)
            if ('error' in data) throw Error("DNS API response exceeds 1 MB")
            if (!data.text) return
            try { return JSON.parse(data.text) }
            catch { throw Error("DNS API returned invalid JSON") }
        }
        finally { response.destroy() }
    }
}

function presentHetzner(endpoint: string, record: DnsRecord, { token }: DnsCredentials) {
    const path = endpoint + '/zones/' + encodeURIComponent(record.zone) + '/rrsets/' + encodeURIComponent(record.relative || '@') + '/TXT/actions/'
    type Result = { action: { status: string, id: number } }
    return presentDnsChange(record.zone, async add => {
        const auth = 'Bearer ' + token
        const records = [{ value: JSON.stringify(record.value) }]
        let result = await dnsJson<Result>(path + (add ? 'add_records' : 'remove_records'), auth, 'POST', add ? { records, ttl: 60 } : { records })
        // an accepted action may still fail or lock the zone until it completes
        const until = Date.now() + 120_000
        while (result?.action.status === 'running' && Date.now() < until) {
            await delay(1000)
            result = await dnsJson<Result>(endpoint + '/zones/actions/' + result.action.id, auth, 'GET')
        }
        if (result?.action.status !== 'success') throw Error("Hetzner DNS action did not complete successfully")
        return true
    })
}

function presentDesec(endpoint: string, record: DnsRecord, { token }: DnsCredentials) {
    const collection = endpoint + '/domains/' + encodeURIComponent(record.zone) + '/rrsets/'
    const path = collection + encodeURIComponent(record.relative || '@') + '/TXT/'
    const value = JSON.stringify(record.value)
    const auth = 'Token ' + token
    return presentDnsChange(record.zone, async add => {
        const current = await dnsJson<{ records: string[] }>(path, auth, 'GET', undefined, true)
        const values = current ? current.records : []
        if (values.includes(value) === add) return false
        const records = add ? [...values, value] : values.filter(v => v !== value)
        if (current)
            // PATCH preserves the existing TTL; an empty record list deletes the RRset
            await dnsJson(path, auth, 'PATCH', { records })
        else
            await dnsJson(collection, auth, 'POST', { subname: record.relative, type: 'TXT', ttl: 3600, records })
        return true
    })
}
