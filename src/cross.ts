// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt
// all content here is shared between client and server
import _ from 'lodash'
import { VfsNodeStored } from './vfs'
import picomatch from 'picomatch/lib/picomatch'
import { CFG, HFS_REPO } from './cross-const' // point directly to the browser-compatible source
export * from './cross-const'

export const WEBSITE = 'https://rejetto.com/hfs/'
export const REPO_URL = `https://github.com/${HFS_REPO}/`
export const WIKI_URL = REPO_URL + 'wiki/'
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const MAX_TILE_SIZE = 10
export const FRONTEND_OPTIONS = {
    [CFG.file_menu_on_link]: true,
    [CFG.menu_at_top]: false,
    [CFG.tile_size]: 0,
    [CFG.page_size]: 100,
    [CFG.sort_by]: 'name',
    [CFG.invert_order]: false,
    [CFG.folders_first]: true,
    [CFG.sort_numerics]: false,
    [CFG.title_with_path]: true,
    [CFG.theme]: '',
    [CFG.auto_play_seconds]: 5,
    [CFG.disableTranslation]: false,
}
export const SORT_BY_OPTIONS = ['name', 'extension', 'size', 'time', 'creation']
export const THEME_OPTIONS = { auto: '', light: 'light', dark: 'dark' }
export const LIST = { add: '+', remove: '-', update: '=', props: 'props', ready: 'ready', error: 'e' }
export type Dict<T=any> = Record<string, T>
export type Falsy = false | null | undefined | '' | 0
type Truthy<T> = T extends false | '' | 0 | null | undefined | void ? never : T
export type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>
export type Callback<IN=void, OUT=void> = (x:IN) => OUT
export type Promisable<T> = T | Promise<T>
export type Functionable<T, Args extends any[] = any[]> = T | ((...args: Args) => T)
export type Timeout = ReturnType<typeof setTimeout>
export interface VfsPerms {
    can_see?: WhoVfs
    can_read?: WhoVfs
    can_list?: WhoVfs
    can_upload?: WhoVfs
    can_delete?: WhoVfs
    can_archive?: WhoVfs
}
export const WHO_ANYONE = true
export const WHO_NO_ONE = false
export const WHO_ANY_ACCOUNT = '*'
export const WHO_ADMIN = 'admin'
type AccountList = string[]
export type Who = typeof WHO_ANYONE | typeof WHO_NO_ONE | typeof WHO_ANY_ACCOUNT | typeof WHO_ADMIN
    | AccountList // use false instead of empty array to keep the type boolean-able
export type WhoVfs = Who | keyof VfsPerms | WhoObject
export interface WhoObject { this?: WhoVfs, children?: WhoVfs }
export type Jsonify<T> = T extends string | number | boolean | null | undefined ? T : // undefined is necessary to preserve union types, like number|undefined
    T extends Date ? string :
    T extends (infer U)[] ? Jsonify<U>[] :
    T extends object ? { [K in keyof T]: Jsonify<T[K]> } :
    never

export const defaultPerms: Required<VfsPerms> = {
    can_read: WHO_ANYONE,
    can_see: 'can_read',
    can_list: 'can_read',
    can_archive: 'can_read',
    can_upload: WHO_ADMIN,
    can_delete: WHO_ADMIN,
}

export type VfsNodeAdminSend = {
    name: string
    type?: 'folder'
    size?: number
    birthtime?: Date
    mtime?: Date
    website?: true
    byMasks?: VfsPerms & Pick<VfsNodeStored, 'gui_asset'>
    inherited?: VfsPerms
    children?: VfsNodeAdminSend[]
} & Omit<VfsNodeStored, 'children'>

export const PERM_KEYS = typedKeys(defaultPerms)

export const DIRECTORY_CACHE_MODES = [false, true, 'watch', 1, 4, 24, 168] as const
export type DirectoryCache = typeof DIRECTORY_CACHE_MODES[number]

export const VFS_STORED_KEYS: (keyof VfsNodeStored)[] = ['name', 'source', 'masks', 'default', 'accept', 'rename',
    'mime', 'url', 'target', 'comment', 'icon', 'order', 'directory_cache', 'gui_asset', 'see_without_probing', 'children', ...PERM_KEYS]

export function isWhoObject(v: undefined | WhoVfs): v is WhoObject {
    return v !== null && typeof v === 'object' && !Array.isArray(v)
}

const MULTIPLIERS = ['', 'K', 'M', 'G', 'T']
export declare namespace formatBytes { let k: number }
export function formatBytes(n: number, { post='B', k=0, digits=NaN, sep=' ' }={}) {
    if (isNaN(Number(n)) || n < 0)
        return ''
    k ||= formatBytes.k ?? 1024 // default value
    const i = n && Math.min(MULTIPLIERS.length - 1, Math.floor(Math.log2(n) / Math.log2(k)))
    n /= k ** i
    const nAsString = i && !isNaN(digits) ? n.toFixed(digits)
        : _.round(n, isNaN(digits) ? (n >= 100 ? 0 : 1) : digits)
    return nAsString + sep + (MULTIPLIERS[i]||'') + post
} // formatBytes

export function formatSpeed(n: number, options: Parameters<typeof formatBytes>[1]={}) {
    return formatBytes(n, { post: 'B/s', ...options })
}

export function prefix(pre: Falsy | string, v: string | number | undefined | null | false, post: Falsy | string='') {
    return v ? (pre||'') + v + (post || '') : ''
}

export function join(a: string, b: string, joiner='/') { // similar to path.join but OS independent
    if (!b) return a
    if (!a) return b
    const ends = a.at(-1) === joiner
    const starts = b[0] === joiner
    return a + (!ends && !starts ? joiner + b : ends && starts ? b.slice(1) : b)
}

export function wait<T=undefined>(ms: number, val?: T): Promise<T | undefined> {
    return new Promise(res=> setTimeout(res,ms,val))
}

// throws after ms
export function haveTimeout<T>(ms: number, job: Promise<T>, error?: any) {
    let h: Timeout
    return Promise.race([
        job.finally(() => clearTimeout(h)), // don't leave pending timeout if the job is done first
        new Promise<never>((_resolve, reject) =>
            h = setTimeout(() => reject(error || Error('timeout')), ms))
    ])
}

export function objFromKeys<K extends string, VR=unknown>(src: K[], getValue: (value: K)=> VR) {
    return Object.fromEntries(src.map(k => [k, getValue(k)]))
}

// VFS paths use forward slashes; preserve empty paths, names and percent encoding
export function normalizeVfsPath(root: string) {
    return enforceFinal('/', enforceStarting('/', root.replace(/\/{2,}/g, '/')))
}

export function hasFinalSlash(s: string) {
    return /[\\/]$/.test(s)
}

export function enforceFinal(sub:string, s='', evenEmpty=false) {
    return (s ? !s.endsWith(sub) : evenEmpty) ? s + sub : s
}

export function removeFinal(sub:string, s:string) {
    return s.endsWith(sub) ? s.slice(0, -sub.length) : s
}

export function enforceStarting(sub:string, s='', evenEmpty=false) {
    return (s ? !s.startsWith(sub) : evenEmpty) ? sub + s : s
}

export function removeStarting(sub: string, s: string) {
    return s.startsWith(sub) ? s.slice(sub.length) : s
}

export function strinsert(s: string, at: number, insert: string, remove=0) {
    return s.slice(0, at) +  insert + s.slice(at + remove)
}

export function splitAt(sub: string | number, all: string): [string, string] {
    if (typeof sub === 'number')
        return [all.slice(0, sub), all.slice(sub + 1)]
    const i = all.indexOf(sub)
    return i < 0 ? [all,''] : [all.slice(0, i), all.slice(i + sub.length)]
}

export function stringAfter(sub: string, all: string) {
    const i = all.indexOf(sub)
    return i < 0 ? '' : all.slice(i + sub.length)
}

export function stringBefore(sub: string, all: string, returnEmptyWhenSubIsMissing=true) {
    const i = all.indexOf(sub)
    return i >= 0 ? all.slice(0, i) : returnEmptyWhenSubIsMissing ? '' : all
}

export function truthy<T>(value: T): value is Truthy<T> {
    return Boolean(value)
}

export function onlyTruthy<T>(arr: T[]) {
    return arr.filter(truthy)
}

export function countUniqueBy<T, K>(items: Iterable<T>, keyFn: (item: T) => K, predicate?: (item: T) => boolean) {
    // use a Set so unique counting stays linear even on very large live lists
    const seen = new Set<K>()
    let count = 0
    for (const item of items) {
        if (predicate && !predicate(item))
            continue
        const key = keyFn(item)
        if (seen.has(key))
            continue
        seen.add(key)
        count++
    }
    return count
}

export function setHidden<T, ADD>(dest: T, src: ADD) {
    return Object.defineProperties(dest, newObj(src as any, value => ({
        enumerable: false,
        writable: true,
        value,
    }))) as T & ADD
}

export function try_<T,E=undefined>(cb: () => T, onException?: (e:any) => E) {
    try { return cb() }
    catch(e) {
        return onException?.(e) as E
    }
}

export function with_<T,RT>(par:T, cb: (par:T) => RT) {
    return cb(par)
}

export function formatPerc(p: number) {
    return (p*100).toFixed(1) + '%'
}

export function wantArray<T>(x?: void | T | T[]) {
    return x == null ? [] : Array.isArray(x) ? x : [x]
}

export function _log(...args: any[]) {
    console.log('**', ...args)
    return args[args.length-1]
}

export function _dbg(x: any) {
    debugger
    return x
}

export type PendingPromise<T=unknown> = Promise<T> & { resolve: (value?: T) => void, reject: (reason?: any) => void }
export function pendingPromise<T>() {
    let takeOut
    const ret = new Promise<T>((resolve, reject) =>
        takeOut = { resolve, reject })
    return Object.assign(ret, takeOut) as PendingPromise<T>
}

export function tryJson(s?: string, except?: (s?: string) => unknown) {
    try { return s && JSON.parse(s) }
    catch { return except?.(s) }
}

export function swap<T>(obj: T, k1: keyof T, k2: keyof T) {
    const temp = obj[k1]
    obj[k1] = obj[k2]
    obj[k2] = temp
    return obj
}

export function isOrderedEqual(a: any, b: any): boolean {
    return _.isEqualWith(a, b, (a1, b1) => {
        if (!_.isPlainObject(a1) || !_.isPlainObject(b1)) return
        const ka = Object.keys(a1)
        const kb = Object.keys(b1)
        return ka.length === kb.length && ka.every((ka1, i) => {
            const kb1 = kb[i]
            return ka1 === kb1 && isOrderedEqual(a1[ka1], b1[kb1])
        })
    })
}

export function findDefined<I, O>(a: I[] | Record<string, I>, cb:(v:I, k: string | number)=>O): any {
    if (a) for (const k in a) {
        const ret = cb((a as any)[k] as I, k)
        if (ret !== undefined)
            return ret
    }
}

// create new object with values returned by callback. Keys are kept the same unless you call `setK('myKey')`. Calling `setK` without parameters, which implies `undefined`, will remove the key.
export function newObj<S extends (object | undefined | null),VR=unknown>(
    src: S,
    returnNewValue: (value: S[keyof S], key: Exclude<keyof S, symbol>, setK:(newK?: string)=>true, depth: number) => any,
    recur: boolean | number=false // recur on the returned value, if it's an object
) {
    let _k: undefined | string
    const entries = Object.entries(src || {}).map( ([k,v]) => {
        const curDepth = typeof recur === 'number' ? recur : 0
        _k = k
        let newV = returnNewValue(v, k as Exclude<keyof S, symbol>, setK, curDepth)
        if ((recur !== false || returnNewValue.length === 4) // if callback is using depth parameter, then it wants recursion
            && _.isPlainObject(newV)) // is it recurrable?
            newV = newObj(newV, returnNewValue, curDepth + 1)
        return _k !== undefined && [_k, newV]
    })
    return Object.fromEntries(onlyTruthy(entries)) as S extends undefined | null ? S : { [K in keyof S]:VR }

    function setK(newK: typeof _k) { // declare once (optimization)
        _k = newK
        return true as const // for convenient expression concatenation: setK('newK') && 'newValue'
    }
}

// returns undefined if timeout is reached, otherwise the value returned by the callback
export async function waitFor<T>(cb: ()=> Promisable<T>, { interval=200, timeout=Infinity }={}) {
    const started = Date.now()
    while (1) {
        const res = await cb()
        if (res)
            return res
        if (Date.now() - started >= timeout)
            return
        await wait(interval)
    }
}

export function getOrSet<T>(o: Record<string,T> | Map<string, T>, k:string, creator:()=>T): T {
    if (o instanceof Map)
        return o.get(k)
            || with_(creator(), x => o.set(k, x) && x)
    return k in o ? o[k]!
        : (o[k] = creator())
}

// non-cryptographic; 10 chars is 51+bits, 8 is 41+bits
export function randomId(len = 10): string {
    if (len > 10)
        return randomId(10) + randomId(len - 10)
    return Math.random()
        .toString(36)
        .substring(2, 2+len)
        .replace(/l/g, 'L'); // avoid confusion reading l1
}

export function objRenameKey(o: Dict | undefined, from: string, to: string) {
    if (!o || !Object.hasOwn(o, from) || from === to) return
    o[to] = o[from]
    delete o[from]
    return true
}

export function typedKeys<T extends {}>(o: T) {
    return Object.keys(o) as (keyof T)[]
}

export function typedEntries<T extends {}>(o: T): [keyof T, T[keyof T]][] {
    return Object.entries(o) as [keyof T, T[keyof T]][];
}

export function hasProp<T extends object>(obj: T, key: PropertyKey): key is keyof T {
    return key in obj;
}

export function throw_(err: any): never {
    throw err
}

export function isAsyncIterable<T>(iterable: AsyncIterable<T> | Iterable<T>): iterable is AsyncIterable<T> {
    return Symbol.asyncIterator in iterable
}

export async function* filterMapGenerator<IN,OUT>(generator: Iterable<IN> | AsyncIterable<IN>, filterMap: (el: IN) => OUT | Promise<OUT>) {
    for await (const x of generator) {
        const res:OUT = await filterMap(x)
        if (res !== undefined)
            yield res as Exclude<OUT,undefined>
    }
}

export async function asyncGeneratorToArray<T>(generator: AsyncIterable<T>): Promise<T[]> {
    const ret: T[] = []
    for await(const x of generator)
        ret.push(x)
    return ret
}

// like setInterval but: async executions don't overlap AND the first execution is immediate
export function repeat(everyMs: number, cb: Callback<Callback>): Callback {
    let stop = false
    ;(async () => {
        while (!stop) {
            try { await cb(stopIt) } // you can use stopIt passed as a parameter or the returned value, whatever makes you happy
            catch {}
            await wait(everyMs)
        }
    })()
    return stopIt
    function stopIt() {
        stop = true
    }
}

export function formatTimestamp(x: number | string | Date, includeSeconds=true) {
    if (!x) return ''
    if (!(x instanceof Date))
        x = new Date(x)
    return formatDate(x) + ' ' + formatTime(x, includeSeconds)
}

export function formatTime(d: Date, includeSeconds=true) {
// bundled nodejs doesn't have locales
    return String(d.getHours()).padStart(2, '0')
        + ':' + String(d.getMinutes()).padStart(2, '0')
        + (includeSeconds ? ':' + String(d.getSeconds()).padStart(2, '0') : '')
}

export function formatDate(d: Date) {
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(x => x.toString().padStart(2, '0')).join('-')
}

export function isNumeric(x: unknown) {
    return _.isNumber(x) || _.isString(x) && !isNaN(Number(x))
}

export function isPrimitive(x: unknown): x is boolean | string | number | undefined | null {
    return x === null || typeof x !== 'object' && typeof x !== 'function' // from node's documentation
}

export function isIP(address: string) {
    return /^([.:\da-f]+)$/i.test(address)
}

export function isWindowsDrive(s?: string) {
    return s && /^[a-zA-Z]:$/.test(s)
}

export function isTimestampString(v: unknown) {
    return typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z*$/.test(v)
}

export function isEqualLax(a: any,b: any, overrideRule?: (a: any, b: any) => boolean | undefined): boolean {
    return overrideRule?.(a, b) ?? (
        a == b || a && b && typeof a === 'object' && typeof b === 'object'
            && Object.entries(a).every(([k, v]) => isEqualLax(v, b[k], overrideRule))
            && Object.entries(b).every(([k, v]) => k in a /*already checked*/ || isEqualLax(v, a[k], overrideRule))
    )
}

export function xlate(input: any, table: Record<string, any>) {
    return table[input] ?? input
}

// remove brackets and port (if any)
export function normalizeHost(host: string) {
    return host[0] === '[' ? host.slice(1, host.indexOf(']')) : host.split(':')[0]!
}

// compare only hosts, because TLS termination can make the public and internal protocols differ
export function urlHasHost(url: string, host: string) {
    return try_(() => new URL(url).host.toLowerCase() === host.toLowerCase(), () => false)
}

export function isIpLocalHost(ip: string) {
    return ip === '::1' || /^(?:::ffff:)?127\.0\.0\.1$/i.test(ip)
}

export function isIpLan(ip: string) {
    return /^(?:10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/i.test(normalizeIp(ip))
}

export function normalizeIp(ip: string) {
    // proxy headers may contain invalid addresses; do not interpret URL paths or credentials as an IP
    if (!/^[\da-f:.\[\]]+$/i.test(ip)) return ip
    // URL canonicalizes IPv6 and alternate IPv4 spellings before matching
    const host = try_(() => new URL(`http://${ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip}`).hostname) || ip
    const bare = host.startsWith('[') ? host.slice(1, -1) : host
    if (bare.startsWith('::ffff:')) {
        const words = bare.slice(7).split(':').map(x => parseInt(x, 16))
        return words.flatMap(x => [x >> 8, x & 255]).join('.')
    }
    return bare
}

export function ipForUrl(ip: string) {
    if (ip.startsWith('['))
        return ip
    const i = ip.indexOf(':')
    return i >= 0 && ip.indexOf(':', i + 1) >= 0 ? `[${ip}]` : ip
}

export function escapeHTML(text: string) {
    return text.replace(/[\u0000-\u002F\u003A-\u0040\u005B-\u0060\u007B-\u00FF]/g,
        c => '&#' + ('000' + c.charCodeAt(0)).slice(-4) + ';')
}

// wait for all, but returns only those that resolved
export async function promiseBestEffort<T>(promises: Promise<T>[]) {
    const res = await Promise.allSettled(promises)
    return res.filter(x => x.status === 'fulfilled').map((x: any) => x.value as T)
}

export function normalizeFilenameForPlatform(name: string, platform: string) {
    const cased = platform === 'win32' || platform === 'darwin' ? name.toLocaleLowerCase() : name
    // only macOS treats canonically equivalent Unicode filenames as the same name
    return platform === 'darwin' ? cased.normalize() : cased
}

// encode paths leaving / separator unencoded (not like encodeURIComponent), but still encode #
export function pathEncode(s: string, all=false) {
    return all ? encodeURI(s).replace(/#/g, escape) : s.replace(/[:&#'"% ?\\]/g, escape) // escape() is not utf8, but we are encoding only ascii chars
}
export function pathDecode(s: string) {
    return decodeURI(s).replace(/%23/g, '#')
}
export function pathDecodeSegments(s: string, map: (segment: string) => string = String) {
    // decode segment by segment so reserved escapes are decoded without turning encoded slashes into separators
    return s.split('/').map(x => map(safeDecodeURIComponent(x)).replaceAll('/', '%2F')).join('/')
}

// run at a specific point in time, also solving the limit of setTimeout, which doesn't work with +32bit delays
export function runAt(ts: number, cb: Callback) {
    let cancel = false
    let t: any
    setTimeout(async () => {
        if (missing() < 0) return
        const max = 0x7FFFFFFF
        while (!cancel && missing() > max)
            await wait(max)
        if (cancel) return
        t = setTimeout(cb, missing())

        function missing() {
            return ts - Date.now()
        }
    })
    return () => {
        cancel = true
        clearTimeout(t)
    }
}

export function makeMatcher(mask: string, emptyMaskReturns=false, extglobs=true) {
    if (!mask) return () => emptyMaskReturns
    const wrapped = mask.replace(/^(!)?/, '$1(') + ')' // adding () will allow us to use the pipe at root level
    const opts = { nocase: true, noextglob: !extglobs }
    // reject patterns that compile to nested quantified groups, causing catastrophic backtracking (CVE-2026-33671)
    return hasNestedMatcherQuantifiers(picomatch.makeRe(wrapped, opts).source) ? () => false
        : picomatch(wrapped, opts)
}

export function hasNestedMatcherQuantifiers(source: string) {
    return /\)\)[+*]/.test(source)
}

// this is caching all matchers, so don't use it with frequently changing masks. Benchmarks revealed that _.memoize make it slower than not using it, while this simple cache can speed up to 30x
export function matches(s: string, mask: string, emptyMaskReturns=false) {
    const cache = (matches as any).cache ||= {}
    return (cache[mask + (emptyMaskReturns ? '1' : '0')] ||= makeMatcher(mask, emptyMaskReturns))(s)
}

// if delimiter is specified, it is prefixed to symbols. If it contains a space, the part after the space is considered as suffix.
export function replace(s: string, symbols: Dict<string | Callback<string, string>>, delimiter='') {
    const [open, close] = splitAt(' ', delimiter)
    for (const [k, v] of Object.entries(symbols))
        s = s.replaceAll(open + k + close, v as any) // typescript doesn't handle overloaded functions (like replaceAll) with union types https://stackoverflow.com/a/66510061/646132
    return s
}

// case-insensitive search of a plain text
export function textFinder(term: string) {
    /* Lowercase alone is not enough, because some letters have more than one lowercase form but a single uppercase one.
       E.g. the Greek sigma "Σ" is written "ς" at the end of a word and "σ" elsewhere, so "ΟΣ".toLowerCase() is "ος"
       while "ΟΣΑ".toLowerCase() is "οσα", and the first would not be found inside the second. Uppercase makes them equal.
       Uppercase alone is not enough either: the German "ß" becomes "SS", but its rare capital form "ẞ" stays as it is,
       so we first go lowercase, where both are "ß".
       As a side effect, letters sharing the same uppercase are considered equal, like the Turkish dotless "ı" and "i":
       finding a bit more is better than missing a file. */
    const normalize = (s: string) => s.toLocaleLowerCase().toLocaleUpperCase()
    term = normalize(term)
    return (text: string) => normalize(text).includes(term)
}

export function inCommon<T extends string | unknown[]>(a: T, b: T) {
    let i = 0
    const n = a.length
    while (i < n && a[i] === b[i]) i++
    return i
}

type MapFilterResult<R, F> = F extends undefined ? Exclude<R, undefined>[]
    : F extends (x: R) => x is (infer S extends R) ? S[]
    : R[]

export function mapFilter<T=unknown, R=T, F extends ((x: R) => unknown) | undefined=undefined>(
    arr: T[],
    map: (x:T, idx: number) => R,
    filter?: F,
    invert=false
): MapFilterResult<R, F> {
    const keep = filter ?? ((x: R) => x !== undefined)
    return arr[invert ? 'reduceRight' : 'reduce']((ret, x, idx) => {
        const y = map(x, idx)
        if (keep(y))
            ret.push(y) // push is much faster than unshift, therefore, invert using reduceRight https://measurethat.net/Benchmarks/Show/29/0/array-push-vs-unshift
        return ret
    }, [] as R[]) as MapFilterResult<R, F>
}

export function callable<T>(x: Functionable<T>, ...args: unknown[]) {
    return _.isFunction(x) ? x(...args) : x
}

export function safeDecodeURIComponent(s: string, fallback: string=s) {
    try { return decodeURIComponent(s) }
    catch { return fallback }
}

export function popKey(o: any, k: string) {
    if (!o) return
    const x = o[k]
    delete o[k]
    return x
}

export function patchKey<T, K extends keyof T>(o: T, k: K, replacer: (was: T[K]) => T[K]) {
    return o[k] = replacer(o[k])
}

// retry rejected operations because filesystem resources may be released late
export async function retry(cb: () => Promise<any>, delay=1000) {
    let retries = 3
    while (true)
        try { return await cb() }
        catch (e) {
            if (!retries--)
                throw e
            await wait(delay)
        }
}

// normalize callback results and synchronous throws into a promise
export function callAsPromise<R>(callback: () => R) {
    return Promise.resolve().then(callback)
}

export type Mutable<T> = { -readonly [K in keyof T]: T[K] }
export function toMutable<T>(value: readonly T[]): T[]
export function toMutable<T extends object>(value: T): Mutable<T>
export function toMutable(value: readonly unknown[] | object) {
    return Array.isArray(value) ? value.slice() : { ...value }
}

export function shortenAgent(agent: string) {
    return _.findKey(BROWSERS, re => re.test(agent))
        || /^[^/(]+ ?/.exec(agent)?.[0]
        || agent
}
const BROWSERS = {
    YaBrowser: /yabrowser/i,
    AlamoFire: /alamofire/i,
    Edge: /edge|edga|edgios|edg/i,
    PhantomJS: /phantomjs/i,
    Konqueror: /konqueror/i,
    Amaya: /amaya/i,
    Epiphany: /epiphany/i,
    SeaMonkey: /seamonkey/i,
    Flock: /flock/i,
    OmniWeb: /omniweb/i,
    Opera: /opera|OPR\//i,
    Chromium: /chromium/i,
    Facebook: /FBA[NV]/,
    Chrome: /chrome|crios/i,
    WinJs: /msapphost/i,
    IE: /msie|trident/i,
    Firefox: /firefox|fxios/i,
    Safari: /safari/i,
    PS5: /playstation 5/i,
    PS4: /playstation 4/i,
    PS3: /playstation 3/i,
    PSP: /playstation portable/i,
    PS: /playstation/i,
    Xbox: /xbox/i,
    UC: /UCBrowser/i,
    Finder: /WebDAVFS.+Darwin|WebDAVLib/,
    Cyberduck: /^Cyberduck/,
    ForkLift: /^ForkLift/,
    Explorer: /^Microsoft-WebDAV-MiniRedir/,
    'Windows UPnP': /^(?:Microsoft-Windows\/\S+\s+UPnP\/|DAFUPnP$|FDSSDP$)/i,
}
