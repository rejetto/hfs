import {
    Callback, Dict, haveTimeout, HOUR, HTTP_FAILED_DEPENDENCY, HTTP_OK, ipForUrl, MINUTE, PORT_DISABLED, repeat, formatDate, waitFor,
} from './misc'
import { createServer, IncomingMessage, ServerResponse } from 'http'
import { Middleware } from 'koa'
import { getNatInfo, getUpnpClient, upnpEnabled, upnpMappingParam } from './nat'
import { cert, getCertObject, getServerStatus, httpsPortCfg, privateKey } from './listen'
import { configReady } from './config'
import { ApiError } from './apiMiddleware'
import acme from '@rejetto/acme-client'
import { httpWithBody } from './util-http'
import { tryJson } from './cross'
import { debounceAsync } from './debounceAsync'
import { saveCertificate } from './certificateFiles'
import { acmeDomain, acmeRenew, acmeChallenge, acmeDns } from './acmeConfig'
import { certificateNames, getDnsProviders, dnsChallengeRecord, waitForDnsRecord, DnsCleanup } from './acmeDns'
import { getProjectInfo } from './github'
import { Resolver } from 'node:dns/promises'
import { Readable } from 'node:stream'
import events from './events'
import { selfCheck } from './selfCheck'
import { isIP } from 'net'

let acmeOngoing = false
const acmeTokens: Dict<string> = {}
export function hasAcmeHttpChallenge() {
    return acmeOngoing && Object.keys(acmeTokens).length > 0
}

const acmeListener = (req: IncomingMessage, res: ServerResponse) => { // node listener
    const BASE = '/.well-known/acme-challenge/'
    if (!req.url?.startsWith(BASE)) return
    const token = req.url.slice(BASE.length)
    console.debug("Got http challenge", token)
    res.statusCode = HTTP_OK
    res.end(acmeTokens[token])
    return true // true = responded
}
export const acmeMiddleware: Middleware = (ctx, next) => { // koa format
    if (!acmeOngoing || !acmeListener(ctx.req, ctx.res))
        return next()
}

const TEMP_MAP = upnpMappingParam(80, 80, 'hfs temporary', 5000) // from my tests (zyxel VMG8825), lower values won't make a working mapping

// remove temporary port mapping, if any is left from previous execution
repeat(MINUTE, async stop => {
    if (!await upnpEnabled.getWhenReady())
        return stop()
    const client = getUpnpClient()
    await client.getGateway() // without this, the next call will break upnp support
    const res = await client.getMappings()
    const leftover = res.find(x => x.description === TEMP_MAP.description) // in case the process is interrupted
    if (!leftover) return void stop() // we are good
    if (acmeOngoing) return // it doesn't count, as we are in the middle of something. Retry later
    stop()
    return client.removeMapping(TEMP_MAP)
})

async function generateSSLCert(names: string[], email?: string) {
    const domain = names[0]!
    const method = acmeChallenge.get()
    const ipCertificate = names.some(isIP)
    if (!['http-01', 'dns-01'].includes(method)) throw Error("Invalid certificate validation method")
    if (method === 'http-01' && names.some(n => n.startsWith('*.'))) throw Error("Select a DNS provider for wildcard certificates")
    if (method === 'dns-01' && ipCertificate) throw Error("DNS validation cannot be used for IP addresses")
    const config = structuredClone(acmeDns.get()[0])
    const info = method === 'dns-01' ? await getProjectInfo() : undefined
    const provider = info && config && getDnsProviders(info.acmeDns).get(config.provider)
    if (method === 'dns-01') {
        if (!provider?.available || config?.config_version !== provider.config_version)
            throw Error("DNS provider unavailable or incompatible; update HFS or reconfigure the provider")
        if (Object.keys(provider.fields).some(k => !config!.credentials?.[k])) throw Error("Enter the DNS provider credentials")
    }
    const resolver = new Resolver({ timeout: 3000, tries: 2 })
    if (info) resolver.setServers(info.dnsServers)
    const cleanups = new Map<string, DnsCleanup>()
    const cleanupErrors: string[] = []
    let tempSrv: ReturnType<typeof createServer> | undefined
    let tempMap: Awaited<ReturnType<ReturnType<typeof getUpnpClient>['createMapping']>> | undefined
    acmeOngoing = true
    try {
        if (method === 'http-01') {
            progress("Checking port 80")
            const nat = await getNatInfo()
            const { http } = await getServerStatus()
            if (!(nat.externalPort === 80 || http.listening && http.port === 80)) {
                tempSrv = createServer((req, res) => acmeListener(req, res) || res.end('HFS'))
                await new Promise<void>(resolve => tempSrv!.listen(80, resolve).on('error', () => resolve()))
            }
            const checkUrl = `http://${ipForUrl(domain)}`
            let check = await selfCheck(checkUrl)
            if (check?.success === false && nat.upnp && !nat.mapped80) {
                tempMap = await haveTimeout(10_000, getUpnpClient().createMapping(TEMP_MAP)).catch(() => undefined)
                check = await selfCheck(checkUrl)
            }
            if (check?.success === false) throw new ApiError(HTTP_FAILED_DEPENDENCY, "port 80 is not working on the specified domain")
        }
        progress("Requesting certificate")
        const acmeClient = new acme.Client({
            accountKey: await acme.crypto.createPrivateKey(),
            directoryUrl: acme.directory.letsencrypt.production,
            // use HFS networking so ACME inherits the configured proxy and outbound interface
            async transport({ url, data, method, headers, timeout }) {
                const response = await httpWithBody(url, { body: data, headers, httpThrow: false, method, timeout })
                const text = response.body?.toString() || ''
                return {
                    data: text && String(response.headers['content-type']).includes('json')
                        ? tryJson(text, () => text) : text,
                    headers: response.headers,
                    status: response.statusCode!,
                }
            },
        })
        if (ipCertificate) {
            const original = acmeClient.createOrder.bind(acmeClient)
            acmeClient.createOrder = order => original({
                ...order, // acme-client auto() hardcodes every order identifier as DNS and cannot select the profile required for IP certificates
                profile: 'shortlived',
                identifiers: order.identifiers.map(({ value }) => ({ value, type: isIP(value) ? 'ip' : 'dns' }))
            } as any) // profile key is not declared in types, but is needed for letsencrypt
        }
        acme.setLogger(console.debug)
        const [key, csr] = await acme.crypto.createCsr({
            commonName: isIP(domain) ? undefined : domain, // rejected because Boulder doesn't accept IP addresses in the Common Name
            altNames: names,
        })
        const cert = await acmeClient.auto({
            csr,
            email,
            challengePriority: [method],
            skipChallengeVerification: true, // on NAT, trying to connect to your external ip will likely get your modem instead of the challenge server
            termsOfServiceAgreed: true,
            async challengeCreateFn(auth, challenge, value) {
                if (challenge.type !== method) throw Error("Unsupported ACME challenge")
                if (method === 'http-01') {
                    acmeTokens[challenge.token] = value
                }
                else {
                    progress("Creating DNS TXT record", auth.identifier.value)
                    const record = await dnsChallengeRecord(auth.identifier.value, value, resolver)
                    cleanups.set(challenge.token, await provider!.present(record, config!.credentials))
                    progress("Waiting for DNS propagation", auth.identifier.value)
                    await waitForDnsRecord(record, resolver, provider!.propagation_timeout === undefined ? undefined : provider!.propagation_timeout * 1000)
                }
                progress("Validating domain", auth.identifier.value)
            },
            async challengeRemoveFn(_, challenge) {
                delete acmeTokens[challenge.token]
                const cleanup = cleanups.get(challenge.token)
                if (cleanup) {
                    cleanups.delete(challenge.token)
                    // acme-client suppresses cleanup errors, so keep them visible in the final status
                    try { await cleanup() }
                    catch { cleanupErrors.push("Could not remove a DNS challenge TXT record") }
                }
            },
        })
        console.log("ACME certificate generated")
        return { key, cert, warning: cleanupErrors.join("; ") || undefined }
    }
    catch (error) {
        if (method === 'http-01' && error instanceof Error) {
            if (error.message.includes('Timeout')) error = Error("ensure your router is forwarding port 80 correctly")
            else if (error.message.includes('not match this challenge')) error = Error("a different server is responding on port 80 of your domain(s)")
        }
        if (cleanupErrors.length) throw Error(`${error instanceof Error ? error.message : error}; ${cleanupErrors.join('; ')}`)
        throw error
    }
    finally {
        if (tempMap && upnpEnabled.get()) {
            console.debug("Removing temporary port forward")
            getUpnpClient().removeMapping(TEMP_MAP).catch(() => {}) // clean after ourselves
        }
        acmeOngoing = false
        if (tempSrv?.listening) await new Promise<void>(res => tempSrv!.close(() => res()))
        console.debug('ACME terminated')
    }
}

export interface AcmeStatus {
    id: number
    state: 'idle' | 'running' | 'done' | 'error'
    message: string
    domain?: string
    warning?: string
}
let acmeStatus: AcmeStatus = { id: 0, state: 'idle', message: '' }
export function getAcmeStatus() { return acmeStatus }
function progress(message: string, domain?: string) {
    acmeStatus = { ...acmeStatus, message, domain }
    events.emit('acmeStatus', acmeStatus)
}
export function getAcmeStatusEvents() {
    let off: (() => void) | undefined
    return new Readable({
        objectMode: true,
        read() {
            if (off) return
            off = events.on('acmeStatus', status => this.push(status))
            this.once('close', off)
            this.push(acmeStatus)
        },
    })
}
export async function makeCert(domain: string, email?: string, altNames: string[] = []) {
    if (acmeStatus.state === 'running') throw Error("Certificate request already running")
    acmeStatus = { id: acmeStatus.id + 1, state: 'running', message: '' }
    progress("Starting certificate request")
    try {
        const names = certificateNames([domain, ...altNames])
        const res = await generateSSLCert(names, email)
        progress("Installing certificate")
        const files = await saveCertificate('acme', res.cert, res.key)
        cert.set(files.cert)
        privateKey.set(files.private_key)
        // the admin reads the loaded certificate as soon as we announce completion, even when the paths haven't changed
        const key = res.key.toString()
        if (!await waitFor(() => cert.compiled() === res.cert && privateKey.compiled() === key, { timeout: 10_000 }))
            throw Error("Timed out loading the new certificate and private key")
        acmeRenewError = ''
        acmeStatus = { ...acmeStatus, state: 'done', warning: res.warning }
        progress("Certificate created")
    }
    catch (error) {
        acmeStatus = { ...acmeStatus, state: 'error' }
        progress(error instanceof Error ? error.message : String(error))
        throw error
    }
}

export let acmeRenewError = ''
let stopRenewal: Callback | undefined
events.on('httpsReady', () => {
    // reloading the certificate also emits httpsReady
    if (!stopRenewal && httpsPortCfg.get() !== PORT_DISABLED)
        stopRenewal = repeat(HOUR, renewCert)
})
configReady.then(() => httpsPortCfg.sub(port => {
    if (port !== PORT_DISABLED) return
    stopRenewal?.()
    stopRenewal = undefined
    renewCert.cancel!()
    acmeRenewError = ''
}))

// re-enabling HTTPS during a renewal must queue a fresh check for the current certificate
const renewCert = debounceAsync(async (stop: Callback) => {
    const [domain, ...altNames] = acmeDomain.get().split(',')
    if (!acmeRenew.get() || !domain) return
    const cert = getCertObject()
    if (!cert) return
    const now = new Date()
    const validFrom = new Date(cert.validFrom)
    const validTo = new Date(cert.validTo)
    // renew during the final third, adapting automatically to short-lived certificates
    const renewBefore = (validTo.getTime() - validFrom.getTime()) / 3
    if (now > validFrom && now < validTo && validTo.getTime() - now.getTime() >= renewBefore)
        return console.log("Certificate still good")
    await makeCert(domain, undefined, altNames).catch(e => {
        if (stop !== stopRenewal) return // ignore late failures from a previous renewal loop
        acmeRenewError = `Error renewing certificate, expiring ${formatDate(validTo)}: ${String(e.message || e)}`
        console.log(acmeRenewError)
    })
}, { cancelable: true })
