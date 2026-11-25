import picomatch from 'picomatch/lib/picomatch'
import _ from 'lodash'
import { ApiError } from './ApiError'
import { HTTP_BAD_REQUEST } from './cross-const'
import { wait, type Promisable } from './cross'

// re2js publishes one set of ESM declarations for both entry points
const { RE2JS, RE2JSCompileException, RE2JSSyntaxException }:
    typeof import('re2js', { with: { 'resolution-mode': 'import' } }) = require('re2js')

const MAX_PATTERN_LENGTH = 4096
const MATCHES_PER_WINDOW = 10
const WINDOW_TIME_MS = 30
const SINGLE_MATCH_LIMIT_MS = 1000
const ANY_CHARACTER = String.raw`[\s\S]`

type SearchBudget = { elapsed: number, matches: number, pause?: Promise<void>, error?: ApiError }

export function pattern2filter(pattern: string, budget?: undefined): (value: string) => boolean
export function pattern2filter(pattern: string, budget?: SearchBudget): (value: string) => Promisable<boolean>
export function pattern2filter(pattern: string, budget?: SearchBudget) {
    if (!pattern) return () => true
    if (pattern.length > MAX_PATTERN_LENGTH)
        throw new ApiError(HTTP_BAD_REQUEST, `Search patterns are limited to ${MAX_PATTERN_LENGTH} characters`)
    // short literal terms need no glob translation or matching budget
    if (pattern.length <= 128 && !/[^\p{L}\p{N}_. -]/u.test(pattern)) {
        const literal = new RegExp(_.escapeRegExp(pattern), 'i')
        return (value: string) => literal.test(value || '')
    }
    if (pattern === '*') return Boolean
    const simple = pattern.length <= 128 && /^(?:\*[\p{L}\p{N}.]+|[\p{L}\p{N}.]+\*)$/u.test(pattern)
    if (simple && !pattern.endsWith('.*')) {
        // one end wildcard with an escaped literal only needs a fixed prefix or suffix check
        const suffix = pattern.startsWith('*')
        const term = _.escapeRegExp(suffix ? pattern.slice(1) : pattern.slice(0, -1))
        const literal = new RegExp(suffix ? term + '$' : '^' + term, 'i')
        return (value: string) => literal.test(value || '')
    }
    const matcher = makeSearchMatcher(pattern.includes('*') ? pattern // explicit stars stay where they are
        : pattern.split('|').map(term => `*${term}*`).join('|'))
    if (!budget) return matcher
    return function test(value: string): Promisable<boolean> {
        if (budget.error) throw budget.error
        // parallel directory walkers of the same request must wait for the same timer
        if (budget.pause) return budget.pause.then(() => test(value))
        const start = performance.now()
        const result = matcher(value)
        // exclude directory traversal and I/O between matches from the window
        const duration = performance.now() - start
        if (duration >= SINGLE_MATCH_LIMIT_MS) {
            budget.error = new ApiError(HTTP_BAD_REQUEST, `Search stopped because a single comparison took ${SINGLE_MATCH_LIMIT_MS} ms or longer`)
            throw budget.error
        }
        budget.elapsed += duration
        const pauseMs = budget.elapsed > WINDOW_TIME_MS ? budget.elapsed : 0
        if (++budget.matches === MATCHES_PER_WINDOW) {
            budget.elapsed = 0
            budget.matches = 0
        }
        if (!pauseMs) return result
        budget.pause = wait(pauseMs).then(() => {
            budget.elapsed = 0
            delete budget.pause
        })
        return budget.pause.then(() => result)
    }
}

export function makeSearchMatcher(mask: string) {
    if (!mask) return () => false
    // picomatch reads double quotes as delimiters of literal text, but it makes no token for that text, so we can't translate the result.
    // People type quotes out of habit from web searches: instead of an error, we treat them as any other character of the name.
    mask = mask.replace(/\\.|"/gs, x => x === '"' ? '\\"' : x) // skip those already escaped
    const wrapped = mask.replace(/^(!)?/, '$1(') + ')'
    const options: picomatch.PicomatchOptions = { noextglob: true, windows: false }
    const state = picomatch.parse(wrapped, options)
    const output = searchPatternSource()
    // the native matcher only receives ASCII without slashes, where these two atoms are equivalent
    const ascii = simpleBasenameRegex(output.replaceAll(ANY_CHARACTER, '[^/]'))
    // validate general patterns up front; the restricted native forms are valid in both engines
    let re2 = ascii ? undefined : compile()
    return (value: string) => Boolean(value) && (value === wrapped || (state.negated
        // picomatch's negation only matches single-line names and comments
        ? !/[\r\n\u2028\u2029]/.test(value) && !test(value)
        : test(value)))

    function test(value: string) {
        if (ascii && !/[^\x00-\x7f]|\//.test(value)) return ascii.test(value)
        re2 ??= compile()
        return re2.test(value)
    }

    function compile() {
        try {
            return RE2JS.compile(`\\A(?:${output})\\z`, RE2JS.CASE_INSENSITIVE)
        }
        catch (error) {
            if (error instanceof RE2JSSyntaxException || error instanceof RE2JSCompileException)
                throw new ApiError(HTTP_BAD_REQUEST, "Invalid or unsupported search pattern")
            throw error
        }
    }

    function searchPatternSource() {
        const parts: string[] = state.tokens.map(token => (token.output ?? token.value)
            + ('suffix' in token ? token.suffix : ''))
        // only translate guards inserted by Picomatch, leaving user-authored assertions for RE2 to reject
        if (parts.join('') !== state.output) {
            // bracket repairs can change the source between tokens; wildcard atoms keep their order
            const atoms = /\\[\s\S]|\[\^\/\]|\[\^\.\\\/\]/g
            const fromWildcard = parts.flatMap((part, i) => (part.match(atoms) || []).filter(atom => atom.startsWith('['))
                .map(() => ['star', 'qmark'].includes(state.tokens[i]!.type)))
            let index = 0
            return state.output.replace(atoms, atom => atom.startsWith('[') && fromWildcard[index++] ? ANY_CHARACTER : atom)
        }
        const dotGuard = String.raw`\.(?!\.{0,1}(?:\/|$))`
        const globstar = String.raw`(?:(?:(?!(?:^|\/)\.).)*?)`
        const lineBreaks = String.raw`\r\n\x{2028}\x{2029}`
        const first = parts.findIndex(part => !/^\(*$/.test(part))
        const groupEnds: boolean[] = []
        let atEnd = true, atEndAfterNext = false
        // walk backwards so a dot-star can distinguish a suffix from the rest of its branch
        for (let i = parts.length - 1; i >= 0; i--) {
            const endOfPart = atEnd
            const { type } = state.tokens[i]!, part = parts[i]!
            if (type === 'paren' || type === 'brace') {
                if (part === ')') groupEnds.push(atEnd)
                if (part === '(' || part === '(?:') {
                    groupEnds.pop()
                    atEnd = false
                }
            }
            else if (part.startsWith('|')) atEnd = groupEnds.at(-1) ?? false
            else if (part) {
                if (type === 'slash')
                    parts[i] = part.replace(String.raw`(?!\.)`, '').replace('(?=.)', '')
                // callers supply basenames or comment text, so wildcards can treat slashes as ordinary characters
                if (type === 'qmark' || type === 'star')
                    parts[i] = part.replace('[^/]', ANY_CHARACTER).replace(String.raw`[^.\/]`, ANY_CHARACTER)
                if (type === 'globstar')
                    parts[i] = part.replace(globstar, i === first
                        ? `(?:[^.${lineBreaks}][^${lineBreaks}]*)?` : `[^${lineBreaks}]*`)
                const next = parts[i + 1]
                if (type === 'dot' && (part === dotGuard || part === dotGuard + '(?=.)')) {
                    parts[i] = String.raw`\.`
                    if (next === ANY_CHARACTER + '*?' && atEndAfterNext) {
                        // a terminal dot-star needs a real extension even though the star can match nothing
                        const lineLimit = part.endsWith('(?=.)') ? lineBreaks : ''
                        parts[i + 1] = String.raw`(?:[^.${lineLimit}]${ANY_CHARACTER}*|\.${ANY_CHARACTER}+)`
                    }
                    else if (next === ANY_CHARACTER + '*?' && part.endsWith('(?=.)'))
                        parts[i + 1] = `(?:[^${lineBreaks}]${ANY_CHARACTER}*?)?`
                }
                atEnd = false
            }
            atEndAfterNext = endOfPart
        }
        return parts.join('')
    }
}

function simpleBasenameRegex(output: string) {
    if (output.length > 256 || !output.startsWith('(') || !output.endsWith(')')) return
    const star = '[^/]*?'
    const alternatives: string[] = []
    for (const branch of output.slice(1, -1).split('|')) {
        const parts = branch.split(star)
        // each atom consumes exactly one ASCII character, so an unanchored search has bounded work per start
        if (!parts.every(part => /^(?:[a-zA-Z0-9_ -]|\\\.|\[\^\/\])*$/.test(part))) return
        const anchorStart = parts[0] !== '' || parts.length === 1
        const anchorEnd = parts.at(-1) !== '' || parts.length === 1
        // edge stars need no matching on a basename, and a single star between anchored terms has only one starting point
        if (parts.length > 2 && (parts.length !== 3 || anchorStart || anchorEnd)) return
        alternatives.push((anchorStart ? '^' : '') + parts.filter(Boolean).join(star) + (anchorEnd ? '$' : ''))
    }
    return new RegExp(alternatives.join('|'), 'i')
}
