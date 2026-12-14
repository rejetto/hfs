import { createElement as h, useState } from 'react'
import { useInterval } from 'usehooks-ts'
import type { adminApis } from '../../src/adminApis'
import { useApiEx } from './api'
import { t } from './i18n'
import { LinkBtn } from './mui'

export default function DirectoryCacheDetails() {
    const [showAll, setShowAll] = useState(false)
    const { data, element, reload, loading } = useApiEx<typeof adminApis.get_directory_cache_status>(
        'get_directory_cache_status', showAll ? {} : { paths: 'preview' })
    // polling must not abort a status request that is still waiting on the server
    useInterval(() => { if (!loading) void reload() }, 1000)
    if (element || !data) return element
    const paths = data.updating.map(path => h('li', { key: path }, path))
    if (data.updatingCount > paths.length)
        paths.splice(paths.length / 2, 0, h('li', { key: 'more', style: { listStyle: 'none' } },
            h(LinkBtn, { onClick: () => setShowAll(true) }, '… ', t`Show more`, ' …')))
    return h('div', {},
        h('p', {}, t("{entries} entries in {directories} directories", {
            entries: data.entries.toLocaleString(), directories: data.directories.toLocaleString(),
        })),
        h('p', {}, data.updatingCount ? t`Updating` + ' (' + data.updatingCount.toLocaleString() + ')' : t`Ready`),
        h('ul', { style: { overflowWrap: 'anywhere' } }, paths),
    )
}
