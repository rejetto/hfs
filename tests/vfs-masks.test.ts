import test, { before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import unzipper from 'unzipper'

// Independent reference oracle for VFS mask evaluation across direct access,
// recursive walks/searches, full & partial ZIP downloads, and recursive deletion.
// Evaluates masks via explicit brace expansion and recursive segment matching
// without calling src/vfs.ts helpers or picomatch.

type PermKey = 'can_read' | 'can_see' | 'can_list' | 'can_upload' | 'can_delete' | 'can_archive'
type WhoVfs = boolean | string | string[] | { this?: WhoVfs, children?: WhoVfs }
interface Mods { [key: string]: any }

const PERM_KEYS: PermKey[] = ['can_read', 'can_see', 'can_list', 'can_upload', 'can_delete', 'can_archive']
const ASSERTED_PERMS: PermKey[] = ['can_read', 'can_see', 'can_list', 'can_archive', 'can_delete']
const DEFAULT_PERMS: Record<PermKey, WhoVfs> = {
    can_read: true,
    can_see: 'can_read',
    can_list: 'can_read',
    can_archive: 'can_read',
    can_upload: 'admin',
    can_delete: 'admin',
}

function isWhoObject(x: any): x is { this?: WhoVfs, children?: WhoVfs } {
    return x !== null && typeof x === 'object' && !Array.isArray(x)
}

// deterministic PRNG, so any failure can be replayed
function mulberry32(seed: number) {
    return () => {
        seed = seed + 0x6D2B79F5 | 0
        let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
        return ((t ^ t >>> 14) >>> 0) / 4294967296
    }
}
type Rand = ReturnType<typeof mulberry32>

function pick<T>(rnd: Rand, list: readonly T[]): T {
    return list[Math.floor(rnd() * list.length) % list.length]!
}

function shuffle<T>(rnd: Rand, list: T[]): T[] {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}

// splits on a separator that is not nested inside (), {} or []
function refSplit(value: string, separator: string) {
    const parts: string[] = []
    let paren = 0, brace = 0, bracket = 0, from = 0
    for (let i = 0; i < value.length; i++) {
        const c = value[i]
        if (c === '\\') { i++; continue }
        if (bracket) { if (c === ']') bracket--; continue }
        if (c === '[') { bracket++; continue }
        if (c === '(') paren++
        else if (c === ')') paren && paren--
        else if (c === '{') brace++
        else if (c === '}') brace && brace--
        else if (c === separator && !paren && !brace) {
            parts.push(value.slice(from, i))
            from = i + 1
        }
    }
    parts.push(value.slice(from))
    return parts
}

function refClosing(value: string, open: number, openCh: string, closeCh: string) {
    for (let i = open, depth = 0; i < value.length; i++) {
        if (value[i] === '\\') { i++; continue }
        if (value[i] === openCh) depth++
        else if (value[i] === closeCh && --depth === 0) return i
    }
    return -1
}

// expand `{a,b}` braces into concrete pattern alternatives before segment splitting
function expandBraces(pattern: string): string[] {
    for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '\\') { i++; continue }
        if (pattern[i] === '{') {
            const close = refClosing(pattern, i, '{', '}')
            if (close < 0) break
            const arms = refSplit(pattern.slice(i + 1, close), ',')
            if (arms.length < 2) continue
            const prefix = pattern.slice(0, i), suffix = pattern.slice(close + 1)
            return arms.flatMap(arm => expandBraces(prefix + arm + suffix))
        }
    }
    return [pattern]
}

// compile a single non-`**` segment (with `*`, `?`, `|`, `(a|b)`, `!(a|b)`, leading `!`) to a predicate
function compileRefSegment(seg: string): ((name: string) => boolean) | null {
    if (/\([^()]*[+*][^()]*\)[+*]/.test(seg)) return null
    if (seg[0] === '!') {
        if (seg[1] === '(') {
            const close = refClosing(seg, 1, '(', ')')
            if (close === seg.length - 1) {
                const inner = compileRefSegment(seg.slice(2, -1))
                return inner && (name => !inner(name))
            }
            if (close > 1 && refSplit(seg, '|').length === 1) {
                const excluded = compileRefSegment(seg.slice(2, close))
                const tailRe = wildcardToRegExpSource(seg.slice(close + 1))
                if (!excluded || tailRe === null) return null
                const tail = new RegExp('^' + tailRe + '$', 'i')
                return name => {
                    for (let cut = 0; cut <= name.length; cut++)
                        if (tail.test(name.slice(cut)) && !excluded(name.slice(0, cut)))
                            return true
                    return false
                }
            }
        }
        const inner = compileRefSegment(seg.slice(1))
        return inner && (name => !inner(name))
    }
    const arms = refSplit(seg, '|')
    if (arms.length > 1) {
        const compiled = arms.map(compileRefSegment)
        if (compiled.some(x => !x)) return null
        return name => compiled.some(fn => fn!(name))
    }
    if (seg[0] === '(' && refClosing(seg, 0, '(', ')') === seg.length - 1)
        return compileRefSegment(seg.slice(1, -1))
    const src = wildcardToRegExpSource(seg)
    if (src === null) return null
    const re = new RegExp('^' + src + '$', 'i')
    return name => re.test(name)
}

function wildcardToRegExpSource(pat: string): string | null {
    let out = ''
    for (let i = 0; i < pat.length; i++) {
        const c = pat[i]!
        if (c === '\\') {
            const next = pat[++i]
            out += next ? next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '\\\\'
        }
        else if (c === '*') {
            while (pat[i + 1] === '*') i++
            out += '[^/]*'
        }
        else if (c === '?') out += '[^/]'
        else if (c === '(') {
            const close = refClosing(pat, i, '(', ')')
            if (close < 0) return null
            const arms = refSplit(pat.slice(i + 1, close), '|').map(wildcardToRegExpSource)
            if (arms.some(x => x === null)) return null
            out += '(?:' + arms.join('|') + ')'
            i = close
        }
        else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
    return out
}

function compileExpandedPath(expanded: string): ((path: string) => boolean) | null {
    if (/^\*\*(?!\/)/.test(expanded)) {
        // `**.txt` matches the suffix across any number of segments
        const tail = compileRefSegment('*' + expanded.slice(2))
        return tail && (path => tail(path.slice(path.lastIndexOf('/') + 1)))
    }
    const rawSegs = refSplit(expanded, '/')
    const segs: ('**' | ((name: string) => boolean))[] = []
    for (const seg of rawSegs) {
        if (!seg) return () => false
        if (seg === '**') segs.push('**')
        else {
            const fn = compileRefSegment(seg)
            if (!fn) return null
            segs.push(fn)
        }
    }
    return path => {
        const parts = path.split('/')
        const memo = new Set<number>()
        function step(pi: number, si: number): boolean {
            const key = pi * 64 + si
            if (memo.has(key)) return false
            memo.add(key)
            if (pi === segs.length) return si === parts.length
            const pat = segs[pi]!
            if (pat === '**')
                return step(pi + 1, si) || (si < parts.length && step(pi, si + 1))
            return si < parts.length && pat(parts[si]!) && step(pi + 1, si + 1)
        }
        return step(0, 0)
    }
}

interface RefArm { deep: boolean, test: (path: string) => boolean }
interface RefMask {
    negated: boolean
    deep: boolean
    mustBeFolder: boolean | undefined
    nonInheritableOnFolder: boolean
    match: (path: string) => boolean
}

const refMasks = new Map<string, RefMask | null>()

function refCompileMask(raw: string): RefMask | null {
    const cached = refMasks.get(raw)
    if (cached !== undefined) return cached
    const compiled = buildRefMask(raw)
    refMasks.set(raw, compiled)
    return compiled
}

function buildRefMask(raw: string): RefMask | null {
    let mask = raw
    let mustBeFolder: boolean | undefined
    if (mask.endsWith('|')) {
        const cut = mask.lastIndexOf('|', mask.length - 2)
        if (cut >= 0) {
            mustBeFolder = mask.slice(cut + 1, -1) === 'folders'
            mask = mask.slice(0, cut)
        }
    }
    if (!mask) return null
    let negated = false
    if (mask[0] === '!') {
        if (mask[1] === '(') {
            if (refClosing(mask, 1, '(', ')') === mask.length - 1) {
                negated = true
                mask = mask.slice(2, -1)
            }
        }
        else {
            negated = true
            mask = mask.slice(1)
        }
    }
    if (!mask) return null

    // an arm without a slash belongs to the preceding slash path: `sub/a.txt|b.txt`
    const arms: string[] = []
    for (const arm of refSplit(mask, '|')) {
        const previous = arms[arms.length - 1]
        if (!arm.includes('/') && previous !== undefined && previous.includes('/'))
            arms[arms.length - 1] = previous + '|' + arm
        else
            arms.push(arm)
    }
    let rejected = false
    const compiled: RefArm[] = arms.map(arm => {
        let body = arm
        let armNegated = false
        if (!negated && body[0] === '!' && (body[1] !== '(' || refClosing(body, 1, '(', ')') === body.length - 1)) {
            armNegated = true
            body = body[1] === '(' ? body.slice(2, -1) : body.slice(1)
        }
        const deep = body.includes('/') || body.startsWith('**')
        const fns = expandBraces(body).map(compileExpandedPath)
        if (fns.some(x => !x)) rejected = true
        const fn = (path: string) => fns.some(f => f!(path))
        return {
            deep,
            test: (path: string) => (deep || !path.includes('/')) && (armNegated ? Boolean(path) && !fn(path) : fn(path)),
        }
    })
    const deep = compiled.some(arm => arm.deep)
    if (rejected)
        return { negated: false, deep, mustBeFolder, nonInheritableOnFolder: false, match: () => false }
    const anyArm = (path: string) => compiled.some(arm => arm.test(path))
    return {
        negated,
        deep,
        mustBeFolder,
        nonInheritableOnFolder: negated && deep && mustBeFolder !== true,
        match: negated
            ? (path: string) => Boolean(path) && (deep || !path.includes('/')) && !anyArm(path)
            : anyArm,
    }
}

// masks of a nearer scope keep priority, key by key
function refMergeMasks(high: Mods | undefined, low: Mods | undefined): Mods | undefined {
    if (!low) return high ? { ...high } : undefined
    if (!high) return { ...low }
    const out: Mods = {}
    for (const [key, highValue] of Object.entries(high)) {
        const lowValue = low[key]
        out[key] = lowValue && highValue
            ? { ...lowValue, ...highValue, ...(highValue.masks || lowValue.masks ? { masks: refMergeMasks(highValue.masks, lowValue.masks) } : {}) }
            : highValue
    }
    for (const [key, lowValue] of Object.entries(low))
        if (!(key in out))
            out[key] = lowValue
    return out
}

// reference vfs model

interface NodeSpec {
    perms?: Partial<Record<PermKey, WhoVfs>>
    masks?: Mods
    rename?: Record<string, string>
    children?: Record<string, NodeSpec>
}

interface EntrySpec { path: string, folder?: true }

interface TrialSpec {
    root: NodeSpec
    entries: EntrySpec[]
    masks: Mods
}

interface ModelNode {
    name: string
    path: string
    isFolder: boolean
    explicit: boolean
    spec: NodeSpec
    // physical name of a child -> its virtual name, as resolved from the root
    rename: Record<string, string>
    parent?: ModelNode
    children: Map<string, ModelNode>
}

function childPath(parent: ModelNode, name: string) {
    return parent.path ? parent.path + '/' + name : name
}

function modelAncestors(node: ModelNode) {
    const out: ModelNode[] = []
    for (let p = node.parent; p; p = p.parent) out.push(p)
    return out
}

// renaming is declared on the scope holding the renamed entry and is pushed down to children
function renamesForChild(rename: Record<string, string>, physicalName: string) {
    const out: Record<string, string> = {}
    for (const [from, to] of Object.entries(rename)) {
        const slash = from.lastIndexOf('/')
        if (slash < 0) continue
        if (from.slice(0, slash).toLowerCase() !== physicalName.toLowerCase()) continue
        out[from.slice(slash + 1)] = to
    }
    return out
}

// Builds the virtual tree of a trial: disk entries get virtual names through rename tables.
function buildModel(trial: TrialSpec): ModelNode {
    const root: ModelNode = { name: '', path: '', isFolder: true, explicit: true, spec: trial.root, rename: trial.root.rename || {}, children: new Map() }
    const ensure = (segments: string[], explicitSpec: NodeSpec | undefined, isFolder: boolean) => {
        let node = root
        for (const [index, segment] of segments.entries()) {
            const last = index === segments.length - 1
            let child = node.children.get(segment)
            if (!child) {
                child = {
                    name: segment,
                    path: childPath(node, segment),
                    isFolder: last ? isFolder : true,
                    explicit: Boolean(last && explicitSpec),
                    spec: last && explicitSpec ? explicitSpec : {},
                    rename: {},
                    parent: node,
                    children: new Map(),
                }
                node.children.set(segment, child)
            }
            else if (last && explicitSpec) {
                child.spec = explicitSpec
                child.explicit = true
                child.isFolder = isFolder
            }
            node = child
        }
        return node
    }
    const explicitOf = (segments: string[]) => {
        let spec: NodeSpec | undefined = trial.root
        for (const segment of segments) {
            spec = spec?.children?.[segment]
            if (!spec) return undefined
        }
        return spec
    }
    const declare = (node: ModelNode) => {
        const prefix = node.path ? node.path.split('/') : []
        for (const [name, spec] of Object.entries(node.spec.children || {}))
            declare(ensure([...prefix, ...name.split('/')], spec, true))
    }
    for (const entry of trial.entries) {
        const physical = entry.path.split('/')
        let parent = root
        let rename = root.rename
        const virtual: string[] = []
        for (const [index, segment] of physical.entries()) {
            const name = rename[segment] ?? segment
            virtual.push(name)
            const last = index === physical.length - 1
            const explicit = explicitOf(virtual)
            const node = ensure(virtual, last ? explicit : undefined, last ? Boolean(entry.folder) : true)
            if (last) node.isFolder = Boolean(entry.folder)
            // a rename table is pushed down to disk entries only: explicit vfs children carry their own
            rename = explicit ? {} : renamesForChild(parent.rename, segment)
            node.rename = Object.keys(rename).length ? rename : node.rename
            parent = node
        }
    }
    declare(root)
    return root
}

function nodeAt(root: ModelNode, path: string) {
    let node: ModelNode | undefined = root
    for (const segment of path ? path.split('/') : []) {
        node = node?.children.get(segment)
        if (!node) return
    }
    return node
}

function allNodes(root: ModelNode) {
    const out: ModelNode[] = []
    const visit = (node: ModelNode) => {
        for (const child of node.children.values()) {
            out.push(child)
            visit(child)
        }
    }
    visit(root)
    return out.sort((a, b) => a.path.localeCompare(b.path))
}

interface WhoContext { username: string, admin: boolean }

function whoAllows(who: WhoVfs | undefined, ctx: WhoContext) {
    if (typeof who === 'boolean') return who
    if (Array.isArray(who)) return who.includes(ctx.username)
    if (who === '*') return Boolean(ctx.username)
    if (who === 'admin') return ctx.admin
    return false
}

interface Oracle {
    allows: (node: ModelNode, key: PermKey) => boolean
    // the who that decides a permission, needed to tell 401 from 403
    who: (node: ModelNode, key: PermKey) => WhoVfs | undefined
    // the HTTP status the server answers with for a denied permission
    status: (node: ModelNode, key: PermKey) => number
    // recursive walk, honouring visibility, listing and an optional required permission
    walk: (from: ModelNode, requiredPerm?: PermKey) => { path: string, node: ModelNode, archive: string }[]
    // why a folder cannot be deleted, if it cannot
    deleteBlocker: (node: ModelNode) => string | undefined
}

function makeOracle(model: ModelNode, user: WhoContext): Oracle {
    const frameCache = new Map<ModelNode, Mods>()
    const permCache = new Map<ModelNode, Partial<Record<PermKey, WhoVfs>>>()

    // masks applying to the descendants of a node, nearest scope first
    function frameOf(node: ModelNode): Mods {
        const cached = frameCache.get(node)
        if (cached) return cached
        let own: Mods = { ...(node.spec.masks || {}) }
        frameCache.set(node, own)
        let rel = node.name
        for (const ancestor of modelAncestors(node)) {
            for (const [rawMask, mods] of Object.entries(frameOf(ancestor))) {
                const mask = mods && refCompileMask(rawMask)
                if (!mods || !mask) continue
                if (rel.includes('/') && !mask.deep) continue
                if (mask.mustBeFolder !== undefined && mask.mustBeFolder !== node.isFolder) continue
                if (!mask.match(rel)) continue
                if (mods.masks) own = refMergeMasks(own, mods.masks) || {}
            }
            rel = ancestor.name + '/' + rel
        }
        frameCache.set(node, own)
        return own
    }

    function maskPerms(node: ModelNode) {
        const out: Partial<Record<PermKey, WhoVfs>> = {}
        let rel = node.name
        for (const ancestor of modelAncestors(node)) {
            for (const [rawMask, mods] of Object.entries(frameOf(ancestor))) {
                const mask = mods && refCompileMask(rawMask)
                if (!mods || !mask) continue
                if (rel.includes('/') && !mask.deep) continue
                if (mask.mustBeFolder !== undefined && mask.mustBeFolder !== node.isFolder) continue
                if (!mask.match(rel)) continue
                const nonInheritable = mask.nonInheritableOnFolder && node.isFolder
                for (const [key, value] of Object.entries(mods)) {
                    if (key === 'masks' || value === undefined || out[key as PermKey] !== undefined) continue
                    const applied: WhoVfs = nonInheritable && PERM_KEYS.includes(key as PermKey) && !isWhoObject(value)
                        ? { this: value as WhoVfs }
                        : value as WhoVfs
                    out[key as PermKey] = applied
                }
            }
            rel = ancestor.name + '/' + rel
        }
        return out
    }

    function effectivePerms(node: ModelNode): Partial<Record<PermKey, WhoVfs>> {
        const cached = permCache.get(node)
        if (cached) return cached
        const perms: Partial<Record<PermKey, WhoVfs>> = { ...maskPerms(node) }
        for (const [key, value] of Object.entries(node.spec.perms || {}))
            if (value !== undefined)
                perms[key as PermKey] = value as WhoVfs
        permCache.set(node, perms)
        for (const key of PERM_KEYS) {
            if (perms[key] !== undefined) continue
            let inherited: WhoVfs | undefined
            for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
                const candidate = effectivePerms(ancestor)[key]
                if (candidate === undefined) break
                if (!isWhoObject(candidate)) { inherited = candidate; break }
                if (candidate.children !== undefined) { inherited = candidate.children; break }
            }
            if (inherited !== undefined)
                perms[key] = inherited
        }
        return perms
    }

    function who(node: ModelNode, key: PermKey): WhoVfs | undefined {
        // explicit VFS entries and the shared root cannot be deleted through the frontend
        if (key === 'can_delete' && node.explicit) return false
        const perms = effectivePerms(node)
        let current: string = key
        let who: WhoVfs | undefined
        for (let guard = PERM_KEYS.length; ;) {
            who = perms[current as PermKey]
            if (isWhoObject(who)) who = who.this
            if (who === undefined) who = DEFAULT_PERMS[current as PermKey]
            if (typeof who !== 'string' || who === '*' || who === 'admin') break
            if (!guard--) return false
            current = who
        }
        return who
    }

    function allows(node: ModelNode, key: PermKey) {
        return whoAllows(who(node, key), user)
    }

    // an anonymous visitor gets 401 when the rule wants an account or an admin, 403 otherwise
    function status(node: ModelNode, key: PermKey) {
        if (allows(node, key)) return 200
        const decider = who(node, key)
        return typeof decider === 'string' && (decider === '*' || decider === 'admin') ? 401 : 403
    }

    function walk(from: ModelNode, requiredPerm?: PermKey) {
        const out: { path: string, node: ModelNode, archive: string }[] = []
        const visit = (node: ModelNode) => {
            for (const child of node.children.values()) {
                if (!allows(child, 'can_see')) continue
                if (!requiredPerm || allows(child, requiredPerm)) {
                    const path = from.path ? child.path.slice(from.path.length + 1) : child.path
                    out.push({ path, node: child, archive: from.path ? from.path + '/' + path : path })
                }
                if (child.isFolder && allows(child, 'can_list'))
                    visit(child)
            }
        }
        visit(from)
        return out.sort((a, b) => a.path.localeCompare(b.path))
    }

    function deleteBlocker(node: ModelNode): string | undefined {
        if (!allows(node, 'can_delete')) return node.path || 'root'
        for (const child of node.children.values()) {
            const blocked = deleteBlocker(child)
            if (blocked) return blocked
        }
        return undefined
    }

    return { allows, who, status, walk, deleteBlocker }
}

// trial generation

const MASK_POOL: string[] = [
    // axis 1: overlapping globstars and explicit paths
    '**/*.txt', '**.txt', '**~', '**/deep/*.txt', 'sub/**/deep/*.txt', '**/priv/*|folders|', '**/deep/deny.txt',
    'sub/a.txt', 'sub/deep/allow.txt', 'priv/a.txt', '**/a.txt', '**/b.txt', 'pub/*',
    // axis 3: alternatives and negations
    'sub/a.txt|b.txt', '**/a.txt|b.txt', 'sub/!a.txt', 'sub/!a.txt|b.txt', '**/!a.txt|files|', 'sub/!(a|b).txt',
    '!sub/a.txt', '!**/a.txt', '!**~', '!sub/a.txt|files|', '!sub/a.txt|folders|', '{sub,pub}/{a,b}.txt', '{sub/a,pub/deep/b}.txt',
    'sub/a.txt|**/deep/!allow.txt', '**/deep/*|files|', '!**/deep/deny.txt',
]

const MOD_POOL: Mods[] = [
    { can_read: false }, { can_read: true }, { can_see: false }, { can_list: false }, { can_archive: false },
    { can_delete: false }, { can_read: false, can_archive: false }, { can_see: true, can_read: true },
    { can_delete: 'can_read' }, { can_read: { this: false, children: true } }, { can_delete: { this: false } },
    { can_list: { this: false, children: true } }, { mime: 'text/plain' }, { mime: 'text/plain', can_see: false },
    { can_see: false, can_archive: false, can_delete: false }, { can_archive: true, can_read: true },
]

const ROOT_PERM_POOL: Partial<Record<PermKey, WhoVfs>>[] = [
    { can_read: true, can_see: true, can_list: true, can_archive: true, can_delete: true },
    { can_read: true, can_see: true, can_list: true, can_archive: true, can_delete: 'can_read' },
    { can_read: true, can_see: { this: false, children: true }, can_list: true, can_archive: true, can_delete: true },
    { can_read: 'can_list', can_see: 'can_read', can_list: true, can_archive: true, can_delete: true },
    { can_read: '*', can_see: 'can_read', can_list: true, can_archive: true, can_delete: 'can_archive' },
    { can_read: true, can_see: true, can_list: true, can_archive: { this: false, children: true }, can_delete: true },
]

const TRIAL_ENTRIES: EntrySpec[] = [
    { path: 'sub', folder: true }, { path: 'sub/deep', folder: true }, { path: 'pub', folder: true },
    { path: 'pub/deep', folder: true }, { path: 'priv', folder: true }, { path: 'x%25#x', folder: true },
    { path: 'top.txt' }, { path: 'top.png' }, { path: 'sub/a.txt' }, { path: 'sub/b.txt' }, { path: 'sub/c.txt' },
    { path: 'sub/deep/allow.txt' }, { path: 'sub/deep/deny.txt' }, { path: 'pub/a.txt' }, { path: 'pub/deep/b.txt' },
    { path: 'priv/a.txt' }, { path: 'priv/secret.png' }, { path: 'top~' }, { path: 'sub/backup~' },
    { path: 'x%25#x/keep.txt' }, { path: 'x%25#x/drop.png' },
]

const COVERAGE_KEYS = ['globstar', 'globstarDeep', 'explicitPath', 'swappedOrder', 'nestedMasks', 'rename',
    'explicitChild', 'permReference', 'fileFolderSuffix', 'inlineNegation', 'wholeNegation', 'braceAlternative',
    'pipeAlternative', 'whoObject'] as const
type Coverage = Record<typeof COVERAGE_KEYS[number], number>

function emptyCoverage(): Coverage {
    return Object.fromEntries(COVERAGE_KEYS.map(key => [key, 0])) as Coverage
}

function coverMask(coverage: Coverage, mask: string, mods: Mods) {
    if (mask.includes('**')) coverage.globstar++
    if (/(^|\/)\*\*\/|\/\*\*(\/|$)/.test(mask)) coverage.globstarDeep++
    if (mask.includes('/') && !/[*!?[\]{}()|]/.test(mask)) coverage.explicitPath++
    if (mask.endsWith('|')) coverage.fileFolderSuffix++
    if (/\/!|^!\(/.test(mask)) coverage.inlineNegation++
    if (/^!/.test(mask)) coverage.wholeNegation++
    if (mask.includes('{')) coverage.braceAlternative++
    if (mask.includes('|') && !mask.endsWith('|')) coverage.pipeAlternative++
    if (mods.masks) coverage.nestedMasks++
    for (const value of Object.values(mods)) {
        if (typeof value === 'string' && PERM_KEYS.includes(value as PermKey)) coverage.permReference++
        if (isWhoObject(value)) coverage.whoObject++
    }
}

// Trial pairs declare the same rules in both orders, so "first declared wins" is checked everywhere.
function buildTrials(seed: number, count: number) {
    const rnd = mulberry32(seed)
    const trials: TrialSpec[] = []
    const coverage = emptyCoverage()
    while (trials.length < count) {
        const root: NodeSpec = { perms: { ...pick(rnd, ROOT_PERM_POOL) } }
        const ordered: [string, Mods][] = shuffle(rnd, MASK_POOL)
            .slice(0, 2 + Math.floor(rnd() * 2))
            .map(mask => [mask, structuredClone(pick(rnd, MOD_POOL))])
        if (rnd() < 0.45) { // axis 2: nested masks under a rule
            ordered.push([pick(rnd, ['sub', 'pub', 'sub/deep', 'priv']),
                { masks: { [pick(rnd, ['*.txt', 'a.txt', '!a.txt', '**/*.txt', '*|files|'])]: structuredClone(pick(rnd, MOD_POOL)) } }])
            coverage.nestedMasks++
        }
        if (rnd() < 0.3) {
            root.rename = rnd() < 0.5
                ? { 'top.txt': 'renamed-top.txt' }
                : { 'sub/a.txt': 'renamed-a.txt' }
            coverage.rename++
        }
        if (rnd() < 0.4) {
            root.children = { [pick(rnd, ['sub', 'pub', 'priv'])]: {
                perms: rnd() < 0.5 ? { can_read: true, can_delete: true } : undefined,
                masks: rnd() < 0.7 ? { [pick(rnd, ['a.txt', '*.txt', '!b.txt'])]: structuredClone(pick(rnd, MOD_POOL)) } : undefined,
            } }
            coverage.explicitChild++
        }
        for (const order of [ordered, [...ordered].reverse()]) {
            if (trials.length >= count) break
            const masks: Mods = {}
            for (const [mask, mods] of order)
                masks[mask] = structuredClone(mods)
            const trial: TrialSpec = { root: structuredClone({ ...root, masks }), entries: TRIAL_ENTRIES, masks }
            for (const [mask, mods] of Object.entries(masks)) {
                coverMask(coverage, mask, mods)
                for (const nested of Object.values(mods.masks || {}))
                    coverMask(coverage, String(nested), {})
            }
            trials.push(trial)
        }
        coverage.swappedOrder++
    }
    return { trials, coverage }
}

// fixtures

async function writeDiskTree(dir: string, entries: EntrySpec[]) {
    await mkdir(dir, { recursive: true })
    await Promise.all(entries.filter(entry => entry.folder).map(entry => mkdir(join(dir, entry.path), { recursive: true })))
    await Promise.all(entries.filter(entry => !entry.folder).map(entry => writeFile(join(dir, entry.path), entry.path)))
}

function encodePath(path: string, isFolder: boolean) {
    return path.split('/').map(encodeURIComponent).join('/') + (isFolder ? '/' : '')
}

// in-process driver: booting the server modules is required to import the mask
// evaluator, and that must not happen inside the shared test runner process

const RESULT_MARKER = '__VFS_MASK_RESULT__'

interface WorkerCase { name: string, ok: boolean, detail: string }
interface WorkerResult {
    trials: number
    coverage: Coverage
    mismatches: string[]
    cases: WorkerCase[]
}

async function inProcessMain() {
    require('../src/index') // load first: it settles the module init order of the server
    const { urlToNode, hasPermission, walkNode } = require('../src/vfs')
    const { checkDeletePermission } = require('../src/deletePermission')

    const workDir = await mkdtemp(join(tmpdir(), 'hfs-vfs-masks-'))
    const entriesDir = join(workDir, 'entries')
    await writeDiskTree(entriesDir, TRIAL_ENTRIES)
    const ctx: any = {
        state: { account: { username: 'probe', belongs: [] } },
        ip: '127.0.0.1', headers: {}, method: 'GET', status: 200,
        get: () => '', set: () => {}, isAborted: () => false,
    }
    const who: WhoContext = { username: 'probe', admin: false }
    const mismatches: string[] = []
    const cases: WorkerCase[] = []
    let coverage = emptyCoverage()

    try {
        for (const edge of EDGE_CASES) {
            const trial: TrialSpec = { root: edge.root, entries: TRIAL_ENTRIES, masks: edge.root.masks || {} }
            const failures: string[] = []
            for (const check of edge.checks) {
                const root = vfsRoot(trial, entriesDir)
                const resolved = await urlToNode(check.url, ctx, root)
                if (!resolved) { failures.push(`${check.url}: not found`); continue }
                const actual = hasPermission(resolved, check.perm, ctx)
                if (actual !== check.expected)
                    failures.push(`${check.url} ${check.perm}: expected ${check.expected}, got ${actual}`)
            }
            cases.push({ name: edge.name, ok: !failures.length, detail: failures.join('; ') })
        }

        const built = buildTrials(0xC0FFEE, 1000)
        const { trials } = built
        coverage = built.coverage
        const fail = (text: string) => { if (mismatches.length < 30) mismatches.push(text) }
        for (const [index, trial] of trials.entries()) {
            const model = buildModel(trial)
            const oracle = makeOracle(model, who)
            const root = vfsRoot(trial, entriesDir)
            const context = `trial ${index} masks=${JSON.stringify(trial.masks)} perms=${JSON.stringify(trial.root.perms)} children=${JSON.stringify(trial.root.children || null)} rename=${JSON.stringify(trial.root.rename || null)}`
            for (const node of allNodes(model)) {
                const url = '/share/' + encodePath(node.path, node.isFolder)
                const resolved = await urlToNode(url, ctx, root)
                if (!resolved) { fail(`${context} ${url}: urlToNode found nothing`); continue }
                for (const perm of ASSERTED_PERMS) {
                    const actual = hasPermission(resolved, perm, ctx)
                    const expected = oracle.allows(node, perm)
                    if (actual !== expected)
                        fail(`${context} ${url} ${perm}: impl=${actual} oracle=${expected}`)
                }
                const deletable = await checkDeletePermission(resolved, ctx)
                const blocker = oracle.deleteBlocker(node)
                if (deletable !== !blocker)
                    fail(`${context} ${url} delete: impl=${deletable} oracle=${!blocker} blocked by ${blocker}`)
            }
            for (const walkRoot of ['', 'sub', 'pub']) {
                const start = walkRoot ? nodeAt(model, walkRoot) : model
                if (!start) continue
                const startNode = await urlToNode('/share/' + (walkRoot ? walkRoot + '/' : ''), ctx, root)
                if (!startNode) { fail(`${context} walk root ${walkRoot || '/'} not resolved`); continue }
                const expected = oracle.walk(start, 'can_archive')
                const expectedNames = expected.map(item => item.path)
                const actualNames: string[] = []
                for await (const item of walkNode(startNode, { ctx, requiredPerm: 'can_archive' }))
                    actualNames.push(item.name || '')
                if (actualNames.sort().join('|') !== expectedNames.sort().join('|'))
                    fail(`${context} walk(${walkRoot || '/'}) archive: impl=[${actualNames.sort()}] oracle=[${expectedNames.sort()}]`)

                const expectedList = oracle.walk(start)
                    .map(item => item.path + (item.node.isFolder ? '/' : ''))
                const actualList: string[] = []
                for await (const item of walkNode(startNode, { ctx }))
                    actualList.push((item.name || '') + ((item.isFolder ?? item.original?.isFolder) ? '/' : ''))
                if (actualList.sort().join('|') !== expectedList.sort().join('|'))
                    fail(`${context} walk(${walkRoot || '/'}) list: impl=[${actualList.sort()}] oracle=[${expectedList.sort()}]`)
            }
        }
        // cached directory walks must follow live mask updates, as set_vfs mutates the stored tree in place
        const liveRoot = vfsRoot({ root: { perms: { ...ALL_ALLOWED }, masks: {} }, entries: TRIAL_ENTRIES, masks: {} }, entriesDir)
        const liveFailures: string[] = []
        for (const masks of [
            { '*.txt': { can_archive: false }, '**/priv|folders|': { can_see: false } },
            { 'sub/!a.txt': { can_archive: false }, '**/deep/*|files|': { can_see: true } },
        ] as Mods[]) {
            liveRoot.children![0].masks = masks
            const trial: TrialSpec = { root: { perms: { ...ALL_ALLOWED }, masks }, entries: TRIAL_ENTRIES, masks }
            const model = buildModel(trial)
            const oracle = makeOracle(model, who)
            const start = await urlToNode('/share/', ctx, liveRoot)
            if (!start) { liveFailures.push('share not resolved'); continue }
            const asFolder = (item: any) => item.isFolder ?? item.original?.isFolder ? '/' : ''
            for (const [label, options, expected] of [
                ['cached list', { useCache: true }, oracle.walk(model).map(item => item.path + (item.node.isFolder ? '/' : ''))],
                ['cached archive', { useCache: true, requiredPerm: 'can_archive' as const }, oracle.walk(model, 'can_archive').map(item => item.path)],
            ] as const) {
                const actual: string[] = []
                for await (const item of walkNode(start, { ctx, ...options }))
                    actual.push((item.name || '') + (label === 'cached list' ? asFolder(item) : ''))
                if (actual.sort().join('|') !== [...expected].sort().join('|'))
                    liveFailures.push(`${JSON.stringify(masks)} ${label}: impl=[${actual.sort()}] oracle=[${[...expected].sort()}]`)
            }
        }
        cases.push({ name: 'cached directory walk follows live mask updates', ok: !liveFailures.length, detail: liveFailures.join('; ') })
    }
    finally {
        await rm(workDir, { recursive: true, force: true })
    }
    const result: WorkerResult = { trials: 1000, coverage, mismatches, cases }
    process.stdout.write('\n' + RESULT_MARKER + JSON.stringify(result) + '\n')
    process.exit(0)
}

function vfsNodeOf(spec: NodeSpec | undefined, name: string, source: string, isFolder: boolean): any {
    const node: any = { name, source, isFolder }
    if (spec?.perms) Object.assign(node, spec.perms)
    if (spec?.masks) node.masks = spec.masks
    if (spec?.children)
        node.children = Object.entries(spec.children).map(([childName, childSpec]) =>
            vfsNodeOf(childSpec, childName, join(source, childName) + '/', true))
    return node
}

// one share: a global root holding the share as an explicit VFS child, like a configured share
function vfsRoot(trial: TrialSpec, dir: string) {
    const share = vfsNodeOf(trial.root, 'share', dir + '/', true)
    const rename = trial.root.rename
    if (rename) share.rename = rename
    return { vfsPath: '', children: [share] } as any
}

// targeted edge cases, with hand written expectations

interface EdgeCase {
    name: string
    root: NodeSpec
    checks: { url: string, perm: PermKey, expected: boolean }[]
}

const ALL_ALLOWED: Partial<Record<PermKey, WhoVfs>> = { can_read: true, can_see: true, can_list: true, can_archive: true, can_delete: true }

const EDGE_CASES: EdgeCase[] = [
    {
        // percent and hash characters in a folder name must still match ancestor masks
        name: 'percent and hash folder names under ancestor masks',
        root: { perms: ALL_ALLOWED, masks: { 'x%25#x/!keep.txt': { can_read: false } } },
        checks: [
            { url: '/share/x%2525%23x/keep.txt', perm: 'can_read', expected: true },
            { url: '/share/x%2525%23x/drop.png', perm: 'can_read', expected: false },
        ],
    },
    {
        name: 'cross slash brace alternatives',
        root: { perms: ALL_ALLOWED, masks: { '{sub/a,sub/deep/allow}.txt': { can_read: false } } },
        checks: [
            { url: '/share/sub/a.txt', perm: 'can_read', expected: false },
            { url: '/share/sub/deep/allow.txt', perm: 'can_read', expected: false },
            { url: '/share/sub/b.txt', perm: 'can_read', expected: true },
            { url: '/share/pub/a.txt', perm: 'can_read', expected: true },
        ],
    },
    {
        // `!(a|b).txt` negates the stem, it must never swallow another extension
        name: 'extglob negation keeps the extension',
        root: { perms: ALL_ALLOWED, masks: { 'sub/!(a|b).txt': { can_read: false } } },
        checks: [
            { url: '/share/sub/a.txt', perm: 'can_read', expected: true },
            { url: '/share/sub/b.txt', perm: 'can_read', expected: true },
            { url: '/share/sub/c.txt', perm: 'can_read', expected: false },
            { url: '/share/top.png', perm: 'can_read', expected: true },
            { url: '/share/sub/deep/deny.txt', perm: 'can_read', expected: true },
        ],
    },
    {
        name: 'explicit child masks outrank nested parent masks',
        root: {
            perms: ALL_ALLOWED,
            masks: { sub: { masks: { '*.txt': { can_read: false } } } },
            children: { sub: { masks: { 'a.txt': { can_read: true } } } },
        },
        checks: [
            { url: '/share/sub/a.txt', perm: 'can_read', expected: true },
            { url: '/share/sub/b.txt', perm: 'can_read', expected: false },
        ],
    },
    {
        name: 'can_archive this false children true',
        root: { perms: { can_read: true, can_see: true, can_list: true, can_archive: { this: false, children: true }, can_delete: true } },
        checks: [
            { url: '/share/', perm: 'can_archive', expected: false },
            { url: '/share/sub/', perm: 'can_archive', expected: true },
            { url: '/share/sub/a.txt', perm: 'can_archive', expected: true },
        ],
    },
    {
        // metadata only rules must not disturb permissions on other paths
        name: 'metadata only negated mask leaves permissions alone',
        root: {
            perms: { can_read: false, can_see: true, can_list: true, can_archive: true, can_delete: true },
            masks: { '!sub/a.txt': { mime: 'text/plain' }, '**/*.txt': { can_read: true } },
        },
        checks: [
            { url: '/share/top.txt', perm: 'can_read', expected: true },
            { url: '/share/sub/b.txt', perm: 'can_read', expected: true },
            { url: '/share/top.png', perm: 'can_read', expected: false },
        ],
    },
    {
        // nested-quantifier patterns never match (matching makeMatcher's ReDoS rejection), even when negated
        name: 'nested quantifier mask never matches even when negated',
        root: {
            perms: { can_read: false, can_see: true, can_list: true, can_archive: true, can_delete: true },
            masks: { '*((a+))z*': { can_read: true }, '!**((a+))z*': { can_read: true }, 'top.png': { can_read: true } },
        },
        checks: [
            { url: '/share/top.txt', perm: 'can_read', expected: false },
            { url: '/share/sub/a.txt', perm: 'can_read', expected: false },
            { url: '/share/top.png', perm: 'can_read', expected: true },
        ],
    },
    {
        name: 'first declared rule wins within a frame',
        root: { perms: ALL_ALLOWED, masks: { '**/*.txt': { can_read: false }, 'sub/a.txt': { can_read: true } } },
        checks: [
            { url: '/share/sub/a.txt', perm: 'can_read', expected: false },
            { url: '/share/top.txt', perm: 'can_read', expected: false },
        ],
    },
    {
        name: 'file and folder suffixes select the target type',
        root: { perms: ALL_ALLOWED, masks: { '**/deep|folders|': { can_list: false }, '**/deep/*|files|': { can_read: false } } },
        checks: [
            { url: '/share/sub/deep/', perm: 'can_list', expected: false },
            { url: '/share/sub/deep/allow.txt', perm: 'can_read', expected: false },
            { url: '/share/sub/deep/', perm: 'can_read', expected: true },
            { url: '/share/sub/a.txt', perm: 'can_read', expected: true },
        ],
    },
    {
        name: 'leading globstar suffix without slash or dot matches at any depth',
        root: { perms: ALL_ALLOWED, masks: { '**~': { can_read: false } } },
        checks: [
            { url: '/share/top~', perm: 'can_read', expected: false },
            { url: '/share/sub/backup~', perm: 'can_read', expected: false },
            { url: '/share/sub/a.txt', perm: 'can_read', expected: true },
        ],
    },
    {
        // renaming moves both the published name and the path masks see
        name: 'renamed entries are matched by their virtual path',
        root: { perms: ALL_ALLOWED, rename: { 'sub/a.txt': 'renamed-a.txt' }, masks: { 'sub/renamed-a.txt': { can_read: false } } },
        checks: [
            { url: '/share/sub/renamed-a.txt', perm: 'can_read', expected: false },
            { url: '/share/sub/b.txt', perm: 'can_read', expected: true },
        ],
    },
]

// live server trials

const SHARE_ENTRIES: EntrySpec[] = [
    { path: 'sub', folder: true }, { path: 'sub/deep', folder: true }, { path: 'pub', folder: true },
    { path: 'priv', folder: true }, { path: 'x%25#x', folder: true },
    { path: 'top.txt' }, { path: 'top~' }, { path: 'sub/a.txt' }, { path: 'sub/b.txt' }, { path: 'sub/backup~' },
    { path: 'sub/deep/c.txt' }, { path: 'pub/a.txt' }, { path: 'priv/p.txt' }, { path: 'x%25#x/keep.txt' },
]

function httpTrials(count: number) {
    const rnd = mulberry32(0x5EED)
    const trials: TrialSpec[] = []
    const coverage = emptyCoverage()
    while (trials.length < count) {
        const masks: Mods = {}
        for (const mask of shuffle(rnd, MASK_POOL).slice(0, 2 + Math.floor(rnd() * 2))) {
            const mods = structuredClone(pick(rnd, MOD_POOL))
            masks[mask] = mods
            coverMask(coverage, mask, mods)
        }
        if (rnd() < 0.4) {
            masks[pick(rnd, ['sub', 'pub', 'priv'])] = {
                masks: { [pick(rnd, ['*.txt', 'a.txt', '!a.txt'])]: structuredClone(pick(rnd, MOD_POOL)) },
            }
            coverage.nestedMasks++
        }
        const root: NodeSpec = { perms: { ...pick(rnd, ROOT_PERM_POOL) }, masks }
        if (rnd() < 0.4) {
            root.children = { [pick(rnd, ['sub', 'pub'])]: { masks: { [pick(rnd, ['a.txt', 'b.txt'])]: structuredClone(pick(rnd, MOD_POOL)) } } }
            coverage.explicitChild++
        }
        if (rnd() < 0.3) {
            root.rename = { 'sub/a.txt': 'renamed-a.txt' }
            coverage.rename++
        }
        coverage.swappedOrder++
        trials.push({ root, entries: SHARE_ENTRIES, masks })
    }
    return { trials, coverage }
}

function shareConfig(name: string, dir: string, spec: NodeSpec, cached = false) {
    const node: any = { name, source: dir + '/' }
    if (cached) node.directory_cache = 'watch'
    if (spec.perms) Object.assign(node, spec.perms)
    if (spec.masks) node.masks = spec.masks
    if (spec.rename) node.rename = spec.rename
    if (spec.children)
        node.children = Object.entries(spec.children).map(([childName, childSpec]) => {
            const child: any = { name: childName, source: join(dir, childName) + '/' }
            if (childSpec.masks) child.masks = childSpec.masks
            if (childSpec.perms) Object.assign(child, childSpec.perms)
            return child
        })
    return node
}

async function readJson(path: string, init?: RequestInit) {
    const res = await fetch(path, { ...init, signal: AbortSignal.timeout(15000) })
    const text = await res.text()
    try { return { status: res.status, body: JSON.parse(text) as any, text } }
    catch { return { status: res.status, body: undefined, text } }
}

async function archivePaths(url: string) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
    if (res.status !== 200) return { status: res.status, paths: [] as string[] }
    const buffer = Buffer.from(await res.arrayBuffer())
    try {
        return { status: res.status, paths: (await unzipper.Open.buffer(buffer)).files.map(file => file.path) }
    }
    catch { return { status: res.status, paths: ['<unreadable archive>'] } }
}

async function runHttpTrials(t: { after: (fn: () => any) => void }, count = 200, cached = false) {
    const cwd = await mkdtemp(join(tmpdir(), 'hfs-vfs-masks-http-'))
    const { trials, coverage } = httpTrials(count)
    const children = []
    for (const [index, trial] of trials.entries()) {
        const dir = join(cwd, 'share' + index)
        await writeDiskTree(dir, SHARE_ENTRIES)
        children.push(shareConfig('t' + index, dir, trial.root, cached))
    }
    await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
        port: 0, https_port: -1, listen_interface: '127.0.0.1', open_browser_at_start: false,
        enable_plugins: [], log: '', error_log: '', upnp: false, auto_check_update: false,
        vfs: { children },
    }))
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', '--cwd', cwd, '--no-central'], {
        cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stopped = once(child, 'exit')
    const deadline = setTimeout(() => child.kill('SIGKILL'), 120000)
    let output = '', base = ''
    child.stdout.on('data', chunk => output += chunk)
    child.stderr.on('data', chunk => output += chunk)
    t.after(async () => {
        clearTimeout(deadline)
        child.kill('SIGKILL')
        await stopped
        await rm(cwd, { recursive: true, force: true })
    })
    for (let i = 0; i < 400 && !base; i++) {
        assert.equal(child.exitCode, null, output)
        base = /Serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1] || ''
        if (!base) await delay(50)
    }
    assert.ok(base, output)
    return { base, trials, coverage, cwd }
}

async function checkHttpTrial(base: string, cwd: string, index: number, trial: TrialSpec) {
    const name = 't' + index
    const model = buildModel(trial)
    const oracle = makeOracle(model, { username: '', admin: false })
    const problems: string[] = []
    const context = `http trial ${index} masks=${JSON.stringify(trial.masks)} perms=${JSON.stringify(trial.root.perms)}`
    const check = (what: string, actual: unknown, expected: unknown) => {
        if (JSON.stringify(actual) !== JSON.stringify(expected))
            problems.push(`${context} ${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    }
    const url = '/~/api/get_file_list?'
    const nodes = allNodes(model)

    // 1. direct GET and HEAD
    for (const node of nodes) {
        const path = `/${name}/${encodePath(node.path, node.isFolder)}`
        const wanted = oracle.status(node, node.isFolder ? 'can_list' : 'can_read')
        for (const method of ['GET', 'HEAD'])
            check(`${method} ${path}`, (await fetch(base + path, { method, signal: AbortSignal.timeout(15000) })).status, wanted)
    }

    // 2. folder listing
    const listed = await readJson(base + url + new URLSearchParams({ uri: `/${name}/` }))
    const expectedList = [...model.children.values()].filter(node => oracle.allows(node, 'can_see'))
        .map(node => node.name + (node.isFolder ? '/' : '')).sort()
    check(`list ${name} status`, listed.status, oracle.status(model, 'can_list'))
    if (oracle.allows(model, 'can_list'))
        check(`list ${name}`, (listed.body?.list || []).map((entry: any) => entry.n).sort(), expectedList)

    // 3. recursive search from the share root
    const search = await readJson(base + url + new URLSearchParams({ uri: `/${name}/`, search: '*' }))
    const expectedSearch = oracle.walk(model).map(item => item.path + (item.node.isFolder ? '/' : '')).sort()
    check(`search ${name} status`, search.status, oracle.status(model, 'can_list'))
    if (oracle.allows(model, 'can_list'))
        check(`search ${name}`, (search.body?.list || []).map((entry: any) => entry.n).sort(), expectedSearch)

    // 4. archives: full, one folder, and a partial multi-file selection
    const fullZip = await archivePaths(base + `/${name}/?get=zip`)
    check(`zip ${name} status`, fullZip.status, oracle.status(model, 'can_archive'))
    if (oracle.allows(model, 'can_archive')) {
        check(`zip ${name}`, fullZip.paths.sort(),
            oracle.walk(model, 'can_archive').map(item => item.archive + (item.node.isFolder ? '/' : '')).sort())
    }
    const folder = nodeAt(model, 'sub')!
    const folderZip = await archivePaths(base + `/${name}/?get=zip&list=sub`)
    check(`zip ${name} subfolder`, folderZip.paths.sort(), !oracle.allows(folder, 'can_list') ? []
        : [
            ...(oracle.allows(folder, 'can_archive') ? ['sub/'] : []),
            ...oracle.walk(folder, 'can_archive').map(item => `sub/${item.path}${item.node.isFolder ? '/' : ''}`),
        ].sort())
    const partialZip = await archivePaths(base + `/${name}/?get=zip&list=` + encodeURIComponent('sub/a.txt//sub/b.txt'))
    const partial: [string, ModelNode][] = [['sub/a.txt', nodeAt(model, 'sub/a.txt')], ['sub/b.txt', nodeAt(model, 'sub/b.txt')]]
        .filter((pair): pair is [string, ModelNode] => Boolean(pair[1]))
    check(`zip ${name} partial`, partialZip.paths.sort(),
        partial.filter(([, node]) => oracle.allows(node, 'can_archive')).map(([path]) => path).sort())

    // 5. real deletions, on disk
    for (const folderName of ['sub', 'pub']) {
        const target = nodeAt(model, folderName)!
        const blocker = oracle.deleteBlocker(target)
        const response = await fetch(base + `/${name}/${folderName}/`, { method: 'DELETE', signal: AbortSignal.timeout(15000) })
        // the target decides the code; a descendant blocking the preflight reports its own, or 403 when it is an explicit vfs node
        const own = oracle.status(target, 'can_delete')
        if (own !== 200)
            check(`DELETE ${name}/${folderName}`, response.status, own)
        else if (!blocker)
            check(`DELETE ${name}/${folderName}`, response.status, 200)
        else {
            const subtree = [target, ...allNodes(target)]
            const codes = subtree.filter(node => !oracle.allows(node, 'can_delete') || node.explicit)
                .map(node => oracle.status(node, 'can_delete'))
            if (!codes.includes(response.status))
                problems.push(`${context} DELETE ${name}/${folderName}: got ${response.status}, expected one of ${JSON.stringify(codes)}`)
        }
        check(`DELETE ${name}/${folderName} disk`, existsSync(join(cwd, 'share' + index, folderName)), Boolean(blocker))
    }
    return problems
}

// suite

const isWorker = process.env.HFS_VFS_MASK_WORKER === '1'

if (isWorker)
    void inProcessMain()

else
    describe('VFS masks', () => {
        let worker: WorkerResult = { trials: 0, coverage: emptyCoverage(), mismatches: [], cases: [] }

        before(async () => {
            const cwd = await mkdtemp(join(tmpdir(), 'hfs-vfs-masks-worker-'))
            await writeFile(join(cwd, 'config.yaml'), JSON.stringify({
                port: -1, https_port: -1, enable_plugins: [], log: '', error_log: '',
                upnp: false, auto_check_update: false, open_browser_at_start: false, vfs: {},
            }))
            try {
                worker = await new Promise<WorkerResult>((resolvePromise, reject) => {
                    const child = spawn(process.execPath, ['--import', 'tsx', __filename, '--cwd', cwd, '--no-central'], {
                        cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
                        env: { ...process.env, HFS_VFS_MASK_WORKER: '1' },
                    })
                    let output = ''
                    child.stdout.on('data', chunk => output += chunk)
                    child.stderr.on('data', chunk => output += chunk)
                    const deadline = setTimeout(() => child.kill('SIGKILL'), 300000)
                    child.on('close', code => {
                        clearTimeout(deadline)
                        const line = output.split('\n').find(line => line.startsWith(RESULT_MARKER))
                        if (!line)
                            return reject(Error(`in-process driver failed (${code}):\n` + output.slice(-4000)))
                        resolvePromise(JSON.parse(line.slice(RESULT_MARKER.length)))
                    })
                })
            }
            finally { await rm(cwd, { recursive: true, force: true }) }
        })

        for (const edge of EDGE_CASES)
            test(`edge case: ${edge.name}`, () => {
                const result = worker.cases.find(entry => entry.name === edge.name)
                assert.ok(result, 'case was not evaluated')
                assert.equal(result!.detail, '', result!.detail)
            })

        test('cached directory walk follows live mask updates', () => {
            const result = worker.cases.find(entry => entry.name === 'cached directory walk follows live mask updates')
            assert.ok(result, 'case was not evaluated')
            assert.equal(result!.detail, '', result!.detail)
        })

        test('randomized in-process trials agree with the reference oracle', () => {
            assert.ok(worker.trials >= 1000, 'ran ' + worker.trials + ' trials')
            assert.deepEqual(worker.mismatches, [])
            for (const [key, value] of Object.entries(worker.coverage))
                assert.ok(value > 0, `coverage axis ${key} was never exercised`)
        })

        test('live server: 200 randomized configurations agree with the oracle over HTTP', { timeout: 120000 }, async t => {
            const { base, trials, coverage, cwd } = await runHttpTrials(t)
            const problems: string[] = []
            for (let start = 0; start < trials.length; start += 16) {
                const batch = await Promise.all(trials.slice(start, start + 16)
                    .map((trial, offset) => checkHttpTrial(base, cwd, start + offset, trial)))
                for (const list of batch)
                    for (const problem of list)
                        if (problems.length < 30) problems.push(problem)
            }
            for (const [key, value] of Object.entries(coverage))
                assert.ok(value > 0, `coverage axis ${key} was never exercised over HTTP`)
            assert.deepEqual(problems, [])
        })
    
        test('live server: cached directory listings agree with the oracle', { timeout: 120000 }, async t => {
            const { base, trials, cwd } = await runHttpTrials(t, 24, true)
            const problems: string[] = []
            for (let start = 0; start < trials.length; start += 8) {
                const batch = await Promise.all(trials.slice(start, start + 8)
                    .map((trial, offset) => checkHttpTrial(base, cwd, start + offset, trial)))
                for (const list of batch)
                    for (const problem of list)
                        if (problems.length < 30) problems.push(problem)
            }
            assert.deepEqual(problems, [])
        })
    })
