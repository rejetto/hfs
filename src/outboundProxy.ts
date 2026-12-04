import { configReady, defineConfig } from './config'
import { httpStream, httpString, parseHttpUrl } from './util-http'
import { reg } from './util-os'
import { IS_WINDOWS } from './const'
import { CFG, prefix } from './cross'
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

configReady.then(async (startedWithoutConfig) => {
    if (!IS_WINDOWS || !startedWithoutConfig) return
    // try to read Windows system setting for proxy
    const out = await reg('query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings')
        .catch(() => '')
    if (!Number(/ProxyEnable\s+\w+\s+(.+)/.exec(out)?.[1])) return
    const read = /ProxyServer\s+\w+\s+(.+)/.exec(out)?.[1]
    if (!read) return
    // it can be like "IP:PORT" or "http=IP:PORT;https=IP:PORT;ftp=IP:PORT"
    // the key is the protocol of the destination, while the proxy itself is reached in plain http
    const url = prefix('http://', /https=([\d:.]+)/.exec(out)?.[1] // prefer the one for https, as most of our requests are
            || /http=([\d:.]+)/.exec(out)?.[1])
        || !read.includes('=') && (read.includes('://') ? read : 'http://' + read) // simpler form
    if (!url) return
    outboundProxy.set(url)
    console.log("Detected proxy", read)
})
