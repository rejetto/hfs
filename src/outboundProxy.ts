import { configReady, defineConfig } from './config'
import { httpStream, httpString, parseHttpUrl } from './util-http'
import { reg } from './util-os'
import { IS_WINDOWS } from './const'
import { CFG, try_ } from './cross'
import { isIP } from 'node:net'

defineConfig(CFG.outbound_interface, '', v => {
    if (!v || isIP(v))
        return httpStream.defaultLocalAddress = v || undefined
    console.warn("Invalid outbound interface IP", v)
    httpStream.defaultLocalAddress = undefined
})

const outboundProxy = defineConfig(CFG.outbound_proxy, '', v => {
    httpStream.defaultProxy = undefined
    if (!v) return
    try {
        parseHttpUrl(v) // just validate
        httpStream.defaultProxy = v
        if (!v || process.env.HFS_SKIP_PROXY_TEST) return
        const test = 'https://google.com'
        console.debug("Testing proxy using", test)
        httpString(test, { noRedirect: true }).catch(e =>
            console.error(`Proxy test failed on ${test} : ${e?.errors?.[0] || e}`)) // `.errors` in case of AggregateError
    }
    catch {
        console.warn("Invalid URL", v)
        return ''
    }
})

/* The value is a list of entries separated by semicolons or spaces, each like "HOST:PORT" (for any protocol) or "PROTOCOL=HOST:PORT",
   like "http=HOST:PORT;https=HOST:PORT;ftp=HOST:PORT". HOST is an IP, a name, or an IPv6 in brackets, optionally preceded by a scheme. */
export function parseWindowsProxy(value: string) {
    // we can only talk to http(s) proxies, so skip those declaring another scheme, like socks
    const entries = value.split(/[;\s]+/).filter(x => x && (!x.includes('://') || /(^|=)https?:\/\//i.test(x)))
    const forProtocol = (protocol: string) => entries.find(x => x.toLowerCase().startsWith(protocol + '='))?.slice(protocol.length + 1)
    const address = forProtocol('https') // most of our requests are https
        || entries.find(x => !x.includes('=')) // without a protocol, it's for all those not listed, so for https in this case
        || forProtocol('http')
    if (!address) return
    // the key above is the protocol of the destination, while the proxy itself is reached in plain http unless it says otherwise
    return address.includes('://') ? address : 'http://' + address
}

configReady.then(async (startedWithoutConfig) => {
    if (!IS_WINDOWS || !startedWithoutConfig) return
    // try to read Windows system setting for proxy
    const out = await reg('query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings')
        .catch(() => '')
    if (!Number(/ProxyEnable\s+\w+\s+(.+)/.exec(out)?.[1])) return
    const read = /ProxyServer\s+\w+\s+(.+)/.exec(out)?.[1]?.trim() // the output has CRLF line endings
    if (!read) return
    const url = parseWindowsProxy(read)
    if (!url) return
    outboundProxy.set(url)
    console.log("Detected proxy", try_(() => new URL(url).host)) // not the whole value, as it may contain a password
})
