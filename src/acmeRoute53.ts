import { Route53Client, ChangeResourceRecordSetsCommand, ListResourceRecordSetsCommand, type Change } from '@aws-sdk/client-route-53'
import type { HttpRequest } from '@smithy/types'
import type { DnsCredentials, DnsRecord } from './acmeDns'
import { presentDnsChange } from './acmeDnsProviders'
import { httpStream } from './util-http'

export function presentRoute53(endpoint: string, record: DnsRecord, credentials: DnsCredentials) {
    const { zoneId, accessKeyId, secretAccessKey } = credentials
    const client = new Route53Client({
        region: 'us-east-1', endpoint, credentials: { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! },
        // keep HFS proxy and outbound interface settings for the signed requests
        requestHandler: {
            async handle(request: HttpRequest) {
                const url = new URL(request.path, request.protocol + '//' + request.hostname + (request.port ? ':' + request.port : ''))
                for (const [k, v] of Object.entries(request.query || {}))
                    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, item || '')
                const body = await httpStream(url.href, { method: request.method, headers: request.headers, body: request.body,
                    httpThrow: false, noRedirect: true, timeout: 20_000 })
                return { response: { statusCode: body.statusCode!, headers: Object.fromEntries(
                    Object.entries(body.headers).map(([k, v]) => [k, String(v)])), body } }
            },
        },
    })
    const Name = record.name + '.', Value = JSON.stringify(record.value)
    return presentDnsChange(record.zone, async add => {
        const response = await client.send(new ListResourceRecordSetsCommand({
            HostedZoneId: zoneId, StartRecordName: Name, StartRecordType: 'TXT', MaxItems: 1,
        }))
        const first = response.ResourceRecordSets?.[0]
        const current = first?.Name === Name && first.Type === 'TXT' ? first : undefined
        if (current && (current.SetIdentifier || current.TrafficPolicyInstanceId || !current.ResourceRecords))
            throw Error("Route 53 requires a simple TXT record set for the challenge")
        const values = current?.ResourceRecords || []
        if (values.some(r => r.Value === Value) === add) return false
        const ResourceRecords = add ? [...values, { Value }] : values.filter(r => r.Value !== Value)
        // deleting the exact old set and creating its replacement atomically protects concurrent external edits
        const Changes: Change[] = []
        if (current) Changes.push({ Action: 'DELETE', ResourceRecordSet: current })
        if (ResourceRecords.length) Changes.push({ Action: 'CREATE', ResourceRecordSet: {
            ...current, Name, Type: 'TXT', TTL: current?.TTL ?? 60, ResourceRecords,
        } })
        await client.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: zoneId, ChangeBatch: { Changes } }))
        return true
    })
}
