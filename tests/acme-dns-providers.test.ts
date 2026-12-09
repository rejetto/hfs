import test from 'node:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { presentHttpDns, DnsRecipe } from '../src/acmeDns'

test('additional DNS catalog providers preserve records and authenticate HTTP requests', async t => {
    const recipes: DnsRecipe[] = JSON.parse(readFileSync(resolve(__dirname, '../central.json'), 'utf8')).acmeDns
        .filter((r: DnsRecipe) => r.driver === 'http-json1' && !('Cloudflare' in r.providers) && !('DigitalOcean' in r.providers))
    for (const recipe of recipes) for (const provider of Object.keys(recipe.providers)) await t.test(provider, async () => {
        const ovh = provider.startsWith('OVHcloud')
        const records = new Map([['old', 'preexisting']])
        const failures: unknown[] = []
        let serial = 0, mode = '', refreshes = 0
        const serverTime = 1700000000
        const basePath = new URL(recipe.providers[provider]!.endpoint).pathname
        const server = createServer(async (req, res) => {
            try {
                let raw = ''; for await (const chunk of req) raw += chunk
                const body = raw ? JSON.parse(raw) : undefined
                const path = req.url!.slice(basePath.length)
                function reply(data: unknown, status = 200) { res.writeHead(status, {'content-type':'application/json'}); res.end(data === undefined ? '' : JSON.stringify(data)) }
                if (provider === 'Porkbun') { assert.equal(body.apikey, 'key'); assert.equal(body.secretapikey, 'secret') }
                else if (ovh) {
                    if (path === '/auth/time') {
                        assert.equal(req.headers['x-ovh-signature'], undefined)
                        return reply(mode === 'time' ? 'invalid' : serverTime)
                    }
                    assert.equal(req.headers['x-ovh-application'], 'app-key')
                    assert.equal(req.headers['x-ovh-consumer'], 'consumer-key')
                    const time = Number(req.headers['x-ovh-timestamp'])
                    assert(Math.abs(time - serverTime) < 3)
                    const signed = ['app-secret', 'consumer-key', req.method, 'http://' + req.headers.host + req.url, raw, time].join('+')
                    assert.equal(req.headers['x-ovh-signature'], '$1$' + createHash('sha1').update(signed).digest('hex'))
                }
                else if (provider === 'IONOS') assert.equal(req.headers['x-api-key'], 'token')
                else if (provider === 'Dynu') assert.equal(req.headers['api-key'], 'key')
                else if (provider === 'Name.com') assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('user:token').toString('base64'))
                else assert.equal(req.headers.authorization, 'Bearer token')
                if (mode === 'redirect') { res.writeHead(302, { location: 'https://other.example' }); return res.end() }
                if (mode === 'business') return reply({ status: 'ERROR' })
                if (mode === 'message') return reply({ message: 'This call has not been granted: token secret' }, 403)
                if (mode === 'denied') return reply({message:'token secret', errorCode:'NOT_GRANTED_CALL'}, 403)
                if (path.endsWith('/refresh')) {
                    assert.equal(req.method, 'POST'); assert.equal(path, '/domain/zone/example.test/refresh')
                    refreshes++
                    if (mode === 'refresh') { mode = ''; return reply({message:'failed refresh'},500) }
                    return reply(null)
                }
                if (req.method === 'GET') {
                    if (provider === 'Dynu') {
                        assert.equal(path, '/dns/getroot/_acme-challenge.user.ddns.test')
                        return reply({statusCode:200,id:23,domainName:'user.ddns.test',node:'_acme-challenge'})
                    }
                    if (provider === 'Linode') { assert.equal(path, '/domains'); assert.deepEqual(JSON.parse(String(req.headers['x-filter'])), {domain:'example.test'}); return reply({results:1,data:[{id:23}]}) }
                    if (provider === 'DNSimple') { assert.equal(path, '/whoami'); return reply({data:{account:{id:42}}}) }
                    assert.equal(provider, 'IONOS'); assert.equal(path, '/zones')
                    return reply([{name:'other.test',id:'wrong'}, ...mode === 'missing' ? [] : [{name:'example.test',id:'zone-id'}], ...mode === 'duplicate' ? [{name:'example.test',id:'ambiguous'}] : []])
                }
                const prefix = ovh ? '/domain/zone/example.test/record' : provider === 'Porkbun' ? '/dns/create/example.test' : provider === 'Linode' ? '/domains/23/records' : provider === 'Dynu' ? '/dns/23/record'
                    : provider === 'DNSimple' ? '/42/zones/example.test/records' : provider === 'IONOS' ? '/zones/zone-id/records' : '/domains/example.test/records'
                if (req.method === 'POST' && path === prefix) {
                    const record = provider === 'IONOS' ? body[0] : body
                    assert.equal(record.type ?? record.fieldType ?? record.recordType, 'TXT')
                    assert.equal(record.name ?? record.host ?? record.subDomain ?? record.nodeName, provider === 'IONOS' ? '_acme-challenge.example.test' : '_acme-challenge')
                    const value = record.content ?? record.data ?? record.target ?? record.answer ?? record.textData
                    assert.equal(record.ttl ?? record.ttl_sec, provider === 'Porkbun' ? '300' : ovh ? 60 : 300)
                    const id = String(++serial); records.set(id, value)
                    return reply(provider === 'Dynu' ? {statusCode:200,id:Number(id)} : provider === 'Porkbun' ? {status:'SUCCESS',id} : provider === 'Vultr' ? {record:{id}}
                        : provider === 'DNSimple' ? {data:{id:Number(id)}} : provider === 'IONOS' ? [{id}] : {id:Number(id)}, 201)
                }
                const id = path.split('/').pop()!
                assert.equal(path, provider === 'Porkbun' ? '/dns/delete/example.test/'+id : prefix+'/'+id)
                assert.equal(req.method, provider === 'Porkbun' ? 'POST' : 'DELETE')
                assert(records.delete(id)); reply(provider === 'Dynu' ? {statusCode:200} : provider === 'Porkbun' ? {status:'SUCCESS'} : undefined, ['Porkbun', 'Dynu'].includes(provider) ? 200 : 204)
            }
            catch (e) { failures.push(e); res.writeHead(500); res.end('{}') }
        })
        server.listen(0,'127.0.0.1'); await once(server,'listening')
        try {
            const endpoint = 'http://127.0.0.1:'+(server.address() as {port:number}).port + basePath
            // dynu must use the account's domain and node even when the public SOA belongs to a shared DDNS zone
            const record = provider === 'Dynu'
                ? {name:'_acme-challenge.user.ddns.test',zone:'ddns.test',relative:'_acme-challenge.user'}
                : {name:'_acme-challenge.example.test',zone:'example.test',relative:'_acme-challenge'}
            const create = (value: string) => presentHttpDns(recipe,endpoint,{...record,value},{token:'token',key:'key',secret:'secret',username:'user',applicationKey:'app-key',applicationSecret:'app-secret',consumerKey:'consumer-key'})
            const cleanups = await Promise.all([create('apex'),create('wildcard')])
            assert.deepEqual(new Set(records.values()),new Set(['preexisting',...provider==='Vultr'?['"apex"','"wildcard"']:['apex','wildcard']]))
            await Promise.all(cleanups.map(fn=>fn()))
            assert.deepEqual([...records], [['old','preexisting']])
            if (ovh) {
                assert.equal(refreshes, 4)
                mode = 'refresh'
                await assert.rejects(create('refresh-failed'))
                assert.deepEqual([...records], [['old','preexisting']])
                assert.equal(refreshes, 6)
                mode = 'time'; await assert.rejects(create('invalid-time'), /server time/)
            }
            if (provider === 'IONOS') for (const failure of ['missing', 'duplicate']) {
                mode = failure
                await assert.rejects(create('missing-zone'), /zone missing or ambiguous/)
                assert.deepEqual([...records], [['old','preexisting']])
            }
            if (ovh) {
                mode = 'message'
                await assert.rejects(create('message-only'), (e: Error) =>
                    e.message.includes('This call has not been granted') && !e.message.includes('token secret'))
            }
            for (const failure of ['denied', 'redirect', ...provider === 'Porkbun' ? ['business'] : []]) {
                mode = failure
                await assert.rejects(create('failure'), (e: Error) => !e.message.includes('token secret') && (mode !== 'denied' || !ovh || e.message.includes('NOT_GRANTED_CALL')))
            }
            assert.deepEqual(failures,[])
        }
        finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())) }
    })
})

test('DuckDNS serializes shared TXT updates through cleanup and accepts only OK', { timeout: 5000 }, async t => {
    const recipe: DnsRecipe = JSON.parse(readFileSync(resolve(__dirname, '../central.json'), 'utf8')).acmeDns
        .find((r: DnsRecipe) => 'DuckDNS' in r.providers)
    const requests: string[][] = []
    let reply = 'OK\n'
    const server = createServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost')
        requests.push([url.pathname, ...['domains', 'token', 'txt', 'clear'].map(k => url.searchParams.get(k) || '')])
        res.end(reply)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const token = 'dummy&token'
    const present = (name: string, value: string) => presentHttpDns(recipe, endpoint,
        { name, value, zone: 'duckdns.org', relative: '' }, { token })
    const root = '_acme-challenge.files.duckdns.org'
    const first = await present(root, 'apex')
    const second = present('_acme-challenge.sub.files.duckdns.org', 'wildcard')
    const independent = await present('_acme-challenge.other.duckdns.org', 'independent')
    await independent()
    assert.deepEqual(requests.splice(1), [
        ['/update', 'other', token, 'independent', ''], ['/update', 'other', token, 'independent', 'true'],
    ])
    await first()
    await (await second)()
    assert.deepEqual(requests, [
        ['/update', 'files', token, 'apex', ''], ['/update', 'files', token, 'apex', 'true'],
        ['/update', 'files', token, 'wildcard', ''], ['/update', 'files', token, 'wildcard', 'true'],
    ])
    await assert.rejects(present(root + '.example', 'wrong-zone'), /duckdns\.org/)
    await assert.rejects(present('invalid,name.duckdns.org', 'invalid-hostname'), /duckdns\.org/)
    reply = 'KO'
    await assert.rejects(present(root, 'invalid-token'), /rejected/)
    reply = 'OK'
    const cleanup = await present(root, 'retry')
    reply = 'KO'
    await assert.rejects(cleanup(), /rejected/)
    reply = 'OK'
    await (await present(root, 'after-failure'))()
})

test('DNS providers preserve other TXT values through concurrent challenges', async t => {
    const { nativeDnsDrivers } = await import('../src/acmeDnsProviders')
    const recipes: DnsRecipe[] = JSON.parse(readFileSync(resolve(__dirname, '../central.json'), 'utf8')).acmeDns
    const record = { name: '_acme-challenge.example.test', relative: '_acme-challenge', zone: 'example.test' }
    for (const id of ['bunny.net', 'Hetzner DNS', 'deSEC', 'Amazon Route 53']) await t.test(id, async t => {
        const recipe = recipes.find(r => id in r.providers)!
        const names = new Set(['other'])
        const ids = new Map<number, string>()
        const failures: unknown[] = []
        const server = createServer(async (req, res) => {
            try {
                let raw = ''
                for await (const chunk of req) raw += chunk
                const url = new URL(req.url!, 'http://localhost')
                const path = url.pathname
                if (id === 'Amazon Route 53') {
                    assert.match(String(req.headers.authorization), /^AWS4-HMAC-SHA256 Credential=key\//)
                    assert.equal(path, '/2013-04-01/hostedzone/ZONE/rrset')
                    res.setHeader('content-type', 'text/xml')
                    if (req.method === 'GET') {
                        assert.equal(url.searchParams.get('name'), record.name + '.')
                        if (!names.size) return res.end('<ListResourceRecordSetsResponse><ResourceRecordSets/></ListResourceRecordSetsResponse>')
                        const records = [...names].map(n => '<ResourceRecord><Value>"' + n + '"</Value></ResourceRecord>').join('')
                        return res.end('<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>' + record.name +
                            '.</Name><Type>TXT</Type><TTL>' + (names.has('other') ? 77 : 60) + '</TTL><ResourceRecords>' + records +
                            '</ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>')
                    }
                    const { XMLParser } = await import('fast-xml-parser')
                    const { Change } = new XMLParser().parse(raw).ChangeResourceRecordSetsRequest.ChangeBatch.Changes
                    const changes = [Change].flat()
                    if (names.has('other')) assert.deepEqual(changes.map(c => c.Action), ['DELETE', 'CREATE'])
                    const before = new Set(names)
                    for (const change of changes) {
                        assert.equal(change.ResourceRecordSet.TTL, before.has('other') ? 77 : 60)
                        const records = [change.ResourceRecordSet.ResourceRecords.ResourceRecord].flat()
                            .map((r: { Value: string }) => JSON.parse(r.Value))
                        if (change.Action === 'DELETE') { assert.deepEqual(new Set(records), before); names.clear() }
                        else { names.clear(); for (const r of records) names.add(r) }
                    }
                    return res.end('<ChangeResourceRecordSetsResponse><ChangeInfo><Id>/change/1</Id><Status>PENDING</Status></ChangeInfo></ChangeResourceRecordSetsResponse>')
                }
                const body = raw && JSON.parse(raw)
                function reply(value: unknown) { res.end(JSON.stringify(value)) }
                if (id === 'bunny.net') {
                    assert.equal(req.headers.accesskey, 'key')
                    if (req.method === 'GET') { assert.equal(path, '/dnszone/ZONE'); return reply({ Domain: record.zone }) }
                    if (req.method === 'PUT') {
                        assert.equal(path, '/dnszone/ZONE/records')
                        assert.equal(body.Type, 3); assert.equal(body.Name, record.relative)
                        const Id = ids.size + 1
                        names.add(body.Value); ids.set(Id, body.Value)
                        return reply({ Id })
                    }
                    assert.equal(req.method, 'DELETE')
                    assert(names.delete(ids.get(Number(path.split('/').pop()))!))
                    return res.end()
                }
                if (id === 'Hetzner DNS') {
                    assert.equal(req.headers.authorization, 'Bearer token')
                    if (req.method === 'GET') { assert.equal(path, '/zones/actions/1'); return reply({ action: { status: 'success' } }) }
                    const prefix = '/zones/example.test/rrsets/_acme-challenge/TXT/actions/'
                    const name = JSON.parse(body.records[0].value)
                    if (path === prefix + 'add_records') names.add(name)
                    else { assert.equal(path, prefix + 'remove_records'); assert(names.delete(name)) }
                    return reply({ action: { id: 1, status: names.size === 1 ? 'running' : 'success' } })
                }
                assert.equal(req.headers.authorization, 'Token token')
                if (req.method === 'POST') {
                    assert.equal(path, '/domains/example.test/rrsets/')
                    assert.deepEqual(body, { subname: record.relative, type: 'TXT', ttl: 3600, records: ['"new"'] })
                    names.add('new')
                    return reply(body)
                }
                assert.equal(path, '/domains/example.test/rrsets/_acme-challenge/TXT/')
                if (!names.size) { res.writeHead(404); return res.end() }
                if (req.method === 'GET') return reply({ records: [...names].map(n => JSON.stringify(n)), ttl: 77 })
                assert.equal(req.method, 'PATCH')
                assert.equal(body.ttl, undefined)
                names.clear()
                for (const s of body.records) names.add(JSON.parse(s))
                if (!names.size) { res.writeHead(204); return res.end() }
                reply({})
            }
            catch (e) { failures.push(e); res.writeHead(400); res.end() }
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => { server.closeAllConnections(); server.close() })
        const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port
        const present = nativeDnsDrivers.get(recipe.driver)?.present || presentHttpDns.bind(null, recipe)
        const create = (value: string) => present(endpoint, { ...record, value },
            { token: 'token', zoneId: 'ZONE', apiKey: 'key', accessKeyId: 'key', secretAccessKey: 'secret' })
        try {
            const cleanups = await Promise.all(['apex', 'wildcard'].map(create))
            assert.deepEqual(names, new Set(['other', 'apex', 'wildcard']))
            await Promise.all(cleanups.map(cleanup => cleanup()))
            assert.deepEqual([...names], ['other'])
            if (id === 'deSEC' || id === 'Amazon Route 53') {
                names.clear()
                const cleanup = await create('new')
                assert.deepEqual([...names], ['new'])
                await cleanup()
                assert.equal(names.size, 0)
            }
        }
        finally { assert.deepEqual(failures, []) }
    })
})
