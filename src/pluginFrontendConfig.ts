import Koa from 'koa'
import _ from 'lodash'
import { callable, enforceStarting, newObj, try_ } from './misc'
import { getPluginConfigFields, getPluginInfo, pluginsConfig } from './plugins'

export function getPluginFrontendConfig(id: string, ctx: Koa.Context) {
    let config = newObj(getPluginConfigFields(id), (field, key, skip) =>
        !field.frontend ? skip() : adjustValueByConfig(pluginsConfig.get()?.[id]?.[key], field))
    config = getPluginInfo(id)?.onFrontendConfig?.(config) || config
    return config

    function adjustValueByConfig(value: any, field: any): any {
        value ??= field.defaultValue
        if (value && field.type === 'vfs_path') {
            value = enforceStarting('/', value)
            const { root } = ctx.state
            if (root) {
                if (!value.startsWith(root)) return
                value = value.slice(root.length - 1)
            }
            if (ctx.state.revProxyPath)
                value = ctx.state.revProxyPath + value
        }
        else if (field.type === 'array' && Array.isArray(value))
            value = value.map(item => {
                // As in Admin, it can be a function of the row. It's written for the browser, so here it may fail: no fields then, but the rest of the config must survive.
                const fields = try_(() => callable(field.fields, item))
                return newObj(item, (nestedValue, nestedKey, skip) => {
                    // not a plain lookup, or names that every object inherits, like "constructor", would look declared
                    const nestedField = _.has(fields, nestedKey) && fields[nestedKey]
                    // stored items can have keys that the current version of the plugin doesn't declare anymore: don't expose what we can't adjust
                    return nestedField ? adjustValueByConfig(nestedValue, nestedField) : skip()
                })
            })
        return value
    }
}
