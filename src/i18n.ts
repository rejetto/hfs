// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import _ from 'lodash'

export const ANY_LANGUAGE = 'all'

interface I18nReactivity {
    proxy<T extends object>(value: T): T
    useSnapshot<T extends object>(value: T): unknown
}

// this code is in the backend to give the chance to plugins to translate http's body
export function i18nFromTranslations(translations: Record<string, any>, embedded='en', reactivity?: I18nReactivity) {
    const state = (reactivity?.proxy || _.identity)({
        embedded,
        disabled: false,
        translations, // all dictionaries
    })

    const warns = new Set() // avoid duplicates

    function getLangs() {
        return Object.keys(state.translations)
    }

// If one of the keys is an "id", that should be the first. If one of the keys should work as a fallback, that should be the last. Use 'fallback' parameter if you don't want the fallback to work as a key.
    function t(keyOrTpl: string | string[] | TemplateStringsArray, params?: any, fallback?: string) {
        if (!keyOrTpl)
            return ''
        // memoize?
        const keys = isTemplateStringsArray(keyOrTpl) ? [(fallback ??= keyOrTpl[0] as string)]
            : Array.isArray(keyOrTpl) ? keyOrTpl : [keyOrTpl]
        if (typeof params === 'string' && !fallback) {
            fallback = params
            params = null
        }
        let found
        let selectedLang = '' // keep track of where we find the translation
        const { embedded } = state
        const langs = Object.keys(state.translations)
        const english = state.translations[embedded]?.translate || {}
        for (let key of keys) {
            const originalKey = key
            if (!(key in english))
                key = Object.keys(english).find(k => english[k] === key) || key // support extensions still passing English text
            const legacyKey = english[key] === key ? undefined : english[key]
            const searchLangs = [ANY_LANGUAGE, ...(state.disabled ? [] : Object.keys(state.translations)), state.embedded]
            for (const lang of searchLangs)
                if (found = state.translations[selectedLang=lang]?.translate?.[key]
                    || legacyKey && state.translations[selectedLang=lang]?.translate?.[legacyKey]) break
            if (found) break
            if (!fallback && english[key])
                fallback = english[key]
            key = originalKey
            if (!warns.has(key) && langs.length && langs[0] !== embedded) {
                warns.add(key)
                console.debug("i18n miss:", key)
            }
        }
        if (!found) {
            found = fallback || keys[keys.length - 1]
            selectedLang = embedded
        }
        return Array.from(tokenizer(found)).map(([s,inside]) => {
            if (!inside) return s
            // commas after the command belong to its text, including punctuation inside plural forms
            const [key = '', command, ...args] = s.split(',')
            const k = key.trim()
            if (!params) throw "missing params on " + keys[0]
            const v = k && params[k]
            if (command?.trim() === 'plural' && args.length)
                return plural(v, args.join(','))
            return v || v === 0 ? v : ''
        }).join('')

        function plural(v: any, rest: string) {
            const plural = !Intl.PluralRules ? 'other'
                : new Intl.PluralRules(selectedLang || embedded).select(Number(v))
            let other = ''
            let pickNext = false
            let collectOther = false
            for (const [s,inside] of tokenizer(rest)) {
                if (pickNext)
                    return pick(s)
                if (collectOther) {
                    other = s
                    collectOther = false
                }
                if (inside) continue
                const selectors = s.trim().split(/\s+/)
                pickNext = selectors.some(sel =>
                    sel[0] === '=' && v === Number(sel.slice(1))
                    || sel === plural )
                collectOther = !pickNext && selectors.includes('other')
            }
            return pick(other)

            function pick(s: string) {
                return s.replaceAll('#', String(v)).replace(/\{(\w+)\}/g, (_, key) => params[key] ?? '')
            }
        }
    }

    function* tokenizer(s:string): Generator<[string,boolean]> {
        let ofs = 0
        while (1) {
            const open = s.indexOf('{', ofs)
            if (open < 0) break
            yield [s.slice(ofs, open), false]
            let stack = 1
            ofs = open + 1
            while (stack && ofs < s.length) {
                if (s[ofs] === '{')
                    stack++
                else if (s[ofs] === '}')
                    stack--
                ofs++
            }
            if (stack)
                return console.debug('Tokenizer: unclosed') // invalid, abort
            yield [s.slice(open + 1, ofs-1), true]
        }
        yield [s.slice(ofs), false]
    }

    function isTemplateStringsArray(x: any): x is TemplateStringsArray {
        return x?.raw && Array.isArray(x)
    }

    return {
        t,
        state,
        getLangs,
        i18nWrapperProps: () => {
            const lang = state.disabled ? state.embedded : getLangs()[0] || state.embedded
            return { lang, dir: lang === 'ar' ? 'rtl' : 'ltr' }
        },
        useI18N() { // the hook ensures translation is refreshed when language changes
            reactivity?.useSnapshot(state)
            return { t }
        }
    }
}
