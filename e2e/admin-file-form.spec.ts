import { expect, Page, test } from '@playwright/test'
import { resolve } from 'node:path'
import english from '../src/admin-langs/hfs-admin-lang-en.json'

test.beforeEach(async ({ page }) => {
    test.skip(!process.env.ADMIN_FILE_FORM_URL, 'requires the Admin Vite server for the component fixture')
    await page.addInitScript(english => Object.assign(window, {
        HFS: { session: { username: 'admin', isAdmin: true }, lang: { en: english } },
    }), english)
    await page.route('**/~/api/refresh_session', route => route.fulfill({ json: { username: 'admin', isAdmin: true } }))
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [] } }))
    await page.route('**/~/api/get_directory_cache_status', route => route.fulfill({ json: {
        enabled: false, directories: 0, entries: 0, updating: [], updatingCount: 0, networkPaths: [],
    } }))
    // replace the surrounding page only; FileForm and LinkField render unchanged
    await page.route('**/src/MonitorPage.ts*', route => route.fulfill({ contentType: 'text/javascript',
        body: `export { default } from ${JSON.stringify('/@fs/' + resolve('e2e/fixtures/file-form.ts'))}` }))
})

for (const file of [
    { id: '/new link', name: 'new link', url: 'https://example.com' },
    { id: '/report.txt', name: 'report.txt', type: 'file', source: '/fixture/report.txt', size: 1024 },
    { id: '/documents/', name: 'documents', type: 'folder', source: '/fixture/documents' },
])
    test(`${file.type ?? 'link'} form exposes its complete controls`, async ({ page }) => {
        await page.addInitScript(file => Object.assign(window, { fileFormNode: file }), file)
        await page.route('**/~/api/get_status', route => route.fulfill({ json: {
            baseUrl: 'https://files.example', urls: { http: ['https://files.example'] }, roots: {},
        } }))
        await page.goto(process.env.ADMIN_FILE_FORM_URL!)
        await expect(page.locator('a[target="frontend"]')).toHaveAttribute('href', `https://files.example${file.id}`)
        await expect(page.locator('form')).toMatchAriaSnapshot()
    })

const cases = [
    ...['/docs/'].map(root => ({ root, uri: '/docs/report.txt', expected: 'https://files.example/report.txt' })),
    { root: 'docs', uri: '/docs-old/report.txt', expected: undefined },
]
for (const { root, uri, expected } of cases)
    test(`file link follows domain root ${root} for ${uri}`, async ({ page }) => {
        await page.addInitScript(uri => Object.assign(window, { fileFormUri: uri }), uri)
        await page.route('**/~/api/get_status', route => route.fulfill({ json: {
            baseUrl: 'https://files.example', urls: { http: ['https://files.example'] }, roots: { 'files.example': root, 'other.example': 'other/' },
        } }))
        await page.goto(process.env.ADMIN_FILE_FORM_URL!)
        if (expected)
            await expect(page.locator('a[target="frontend"]')).toHaveAttribute('href', expected)
        else {
            await expect(page.getByRole('textbox', { name: 'Link', exact: true })).toHaveValue('outside of configured main address (files.example)')
            await expect(page.locator('a[target="frontend"]')).toHaveCount(0)
        }
    })

async function openCacheFolder(page: Page) {
    await page.addInitScript(() => Object.assign(window, { fileFormNode: {
        name: 'photos', id: '/photos/', type: 'folder', source: '/disk/photos',
        parent: { name: 'Home', id: '/', type: 'folder', directory_cache: 'watch', isRoot: true },
    } }))
    await page.route('**/~/api/get_status', route => route.fulfill({ json: { urls: { http: [] }, roots: {} } }))
    await page.goto(process.env.ADMIN_FILE_FORM_URL!)
}

test('directory cache distinguishes manual refresh, watching and scheduled rescans', async ({ page }) => {
    await openCacheFolder(page)
    const field = page.getByRole('combobox', { name: /^Directory cache/ })
    await expect(field).toHaveText('Inherit (Enabled and watching)')
    await field.click()
    await expect(page.getByRole('option', { name: /\S/ })).toHaveText([
        'Inherit (Enabled and watching)', 'Disabled', 'Enabled', 'Enabled and watching (recommended)', 'Watch + rescan every hour',
        'Watch + rescan every 4 hours', 'Watch + rescan every 24 hours', 'Watch + rescan every week',
    ])
    const heading = page.getByText('Periodic rescans', { exact: true })
    await heading.click()
    await expect(page.getByRole('listbox')).toContainText('Only needed when watching is unreliable, as can happen on network shares.')
    await page.getByRole('option', { name: 'Enabled and watching (recommended)', exact: true }).click()
    await expect(field).toHaveText('Enabled and watching')
    await expect(heading).toBeHidden()
    await page.setViewportSize({ width: 320, height: 740 })
    await field.click()
    await expect(heading).toBeVisible()
    const list = page.getByRole('listbox')
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('option', { name: 'Watch + rescan every hour' })).toBeFocused()
    await page.getByRole('option', { name: 'Watch + rescan every 24 hours' }).click()
    await expect(field).toHaveText('Watch + rescan every 24 hours')
    expect(await field.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('directory cache status opens live counts and pending directories', async ({ page }) => {
    let status = { enabled: true, directories: 2, entries: 7, updating: ['/disk/photos'], networkPaths: ['/disk/photos'] }
    let refreshes = 0
    await page.route('**/~/api/get_directory_cache_status', route => route.fulfill({ json: { ...status, updatingCount: status.updating.length } }))
    await page.route('**/~/api/refresh_directory_cache', route => {
        expect(route.request().postDataJSON().uri).toBe('/photos/')
        refreshes++
        status = { ...status, updating: ['/disk/videos'] }
        return route.fulfill({ json: {} })
    })
    await openCacheFolder(page)
    const refresh = page.getByRole('button', { name: 'Refresh now', exact: true })
    await expect(refresh).toHaveCount(0)
    expect(refreshes).toBe(0)
    await expect(page.getByRole('link', { name: 'Periodic rescans are recommended', exact: true }))
        .toHaveAttribute('href', 'https://github.com/rejetto/hfs/wiki/Directory-cache')
    await expect(page.locator('a[href="https://github.com/rejetto/hfs/wiki/Directory-cache"]')).toHaveCount(1)
    await page.getByRole('button', { name: 'Updating', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('7 entries in 2 directories')
    await expect(dialog.getByRole('listitem')).toHaveText(['/disk/photos'])
    await page.screenshot({ path: '/tmp/hfs-directory-cache-status.png', animations: 'disabled' })
    status = { ...status, directories: 3, entries: 12, updating: [] }
    await expect(dialog).toContainText('12 entries in 3 directories')
    await expect(dialog.getByText('Ready', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('listitem')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeVisible()
    await expect(refresh).toBeVisible()
    await expect(refresh).toHaveJSProperty('tagName', 'A')
    const readyBox = await page.getByRole('button', { name: 'Ready', exact: true }).boundingBox()
    const refreshBox = await refresh.boundingBox()
    expect(refreshBox!.y).toBe(readyBox!.y)
    await refresh.click()
    await page.getByRole('button', { name: 'Updating', exact: true }).click()
    await expect(dialog.getByRole('listitem')).toHaveText(['/disk/videos'])
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(refresh).toHaveCount(0)
    expect(refreshes).toBe(1)
    status = { ...status, enabled: false, directories: 0, entries: 0, updating: [] }
    await expect(page.getByRole('button', { name: 'Updating', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Refresh now', exact: true })).toHaveCount(0)
})

test('Ready groups warnings, collapses missing paths and clears recovered errors', async ({ page }) => {
    const problems = [
        { path: '/photos/missing.zip', kind: 'read', code: 'ENOENT' },
        { path: '/photos/one', kind: 'read', code: 'EPERM' },
        { path: '/photos/two', kind: 'read', code: 'EPERM' },
        { path: '/photos/private', kind: 'read', code: 'EACCES' },
        { path: '/photos/share', kind: 'watch', code: 'EACCES' },
        { path: '/photos/remote', kind: 'watch' },
    ]
    const problemGroups = [
        { kind: 'read', code: 'ENOENT', count: 1 },
        { kind: 'read', code: 'EPERM', count: 2 },
        { kind: 'read', code: 'EACCES', count: 1 },
        { kind: 'watch', code: 'EACCES', count: 1 },
        { kind: 'watch', count: 1 },
    ]
    await page.route('**/~/api/get_directory_cache_status', route => route.fulfill({ json: {
        enabled: true, directories: 1, entries: 1, networkPaths: [], updatingCount: 0, updating: [],
        problemCount: problems.length, problems: route.request().postDataJSON().paths === 'none' ? [] : problems, problemGroups,
    } }))
    await openCacheFolder(page)
    const ready = page.getByRole('button', { name: /^Ready/ })
    await expect(ready.getByRole('img', { name: 'Warnings' })).toBeVisible()
    await ready.click()
    const warning = page.getByRole('dialog').getByRole('alert')
    await expect(page.getByRole('dialog')).toContainText('1 entry in 1 directory')
    await expect(warning).toContainText('Warnings (6)')
    const groups = warning.locator('details')
    await expect(groups.locator('summary')).toHaveText([
        'Access denied (2) EPERM', 'Access denied (1) EACCES', 'Cannot watch for changes (1) EACCES',
        'Cannot watch for changes (1)', 'Path not found (1)',
    ])
    await expect(groups.first().locator('bdi')).toHaveText(['/photos/one', '/photos/two'])
    await expect(groups.nth(1)).toContainText('/photos/private')
    await expect(groups.nth(2)).toContainText('/photos/share')
    await expect(groups.nth(3)).toContainText('/photos/remote')
    const missing = groups.last()
    await expect(missing.getByText('ENOENT')).toBeHidden()
    await expect(missing.locator('bdi')).toBeHidden()
    await missing.locator('summary').click()
    await expect(missing.getByText('ENOENT')).toBeVisible()
    await expect(missing.locator('bdi')).toHaveText('/photos/missing.zip')
    problems.push({ path: '/photos/gone', kind: 'read', code: 'ENOENT' })
    problemGroups[0].count++
    await expect(missing.getByText('/photos/gone')).toBeVisible()
    problems.length = 0
    problemGroups.length = 0
    await expect(warning).toHaveCount(0)
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(ready).toHaveAccessibleName('Ready')
    await expect(ready.getByRole('img')).toHaveCount(0)
})

test('directory cache preview updates both ends and expands on demand', async ({ page }) => {
    const paths = Array.from({ length: 35 }, (_, i) => '/disk/photos/' + i)
    const problems = Array.from({ length: 20 }, (_, i) => ({ path: '/unreadable/' + i, kind: 'read', code: 'EIO' }))
    problems.push({ path: '/missing.zip', kind: 'read', code: 'ENOENT' })
    await page.route('**/~/api/get_directory_cache_status', route => {
        expect(route.request().postDataJSON().uri).toBe('/photos/')
        const { paths: mode, allProblems } = route.request().postDataJSON()
        const updating = mode === 'none' ? [] : mode === 'preview' ? [...paths.slice(0, 10), ...paths.slice(-10)] : paths
        return route.fulfill({ json: {
            enabled: true, directories: 1, entries: 2, networkPaths: [], updating, updatingCount: paths.length,
            problemCount: problems.length, problems: allProblems ? problems : problems.slice(0, 20),
            problemGroups: [{ kind: 'read', code: 'EIO', count: 20 }, { kind: 'read', code: 'ENOENT', count: 1 }],
        } })
    })
    await openCacheFolder(page)
    await page.getByRole('button', { name: /^Updating/ }).click()
    const dialog = page.getByRole('dialog')
    const rows = dialog.getByRole('listitem')
    await expect(dialog).toContainText('Updating (35)')
    await expect(rows).toHaveText([...paths.slice(0, 10), /Show more/, ...paths.slice(-10)])
    paths.shift()
    paths.push('/disk/photos/new')
    await expect(rows).toHaveText([...paths.slice(0, 10), /Show more/, ...paths.slice(-10)])
    const warning = dialog.getByRole('alert')
    await expect(warning.locator('summary')).toHaveText(['Could not read folder (20) EIO', 'Path not found (1)'])
    await expect(warning).not.toContainText('/missing.zip')
    await warning.locator('summary').last().click()
    await warning.getByRole('button', { name: /Show more/ }).click()
    await expect(warning.getByText('/missing.zip')).toBeVisible()
    await expect(rows).toHaveCount(21)
    await dialog.getByRole('button', { name: /Show more/ }).click()
    await expect(rows).toHaveText(paths)
})

test('cache polling lets slow requests finish in both the field and details', async ({ page }) => {
    let stall = false, pending = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/~/api/get_directory_cache_status', async route => {
        if (stall) {
            pending++
            await gate
        }
        await route.fulfill({ json: {
            enabled: true, directories: 1, entries: 2, networkPaths: [], updatingCount: stall ? 1 : 0, updating: stall ? ['/disk/slow'] : [],
        } })
    })
    await openCacheFolder(page)
    await page.getByRole('button', { name: 'Ready', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('2 entries in 1 directory')
    await page.clock.install()
    stall = true
    await page.clock.runFor(1000)
    await expect.poll(() => pending).toBe(1)
    await page.clock.runFor(3000)
    expect(pending).toBe(1)
    release()
    await expect(dialog.getByRole('listitem')).toHaveText(['/disk/slow'])
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await page.clock.runFor(500)
    await expect(page.getByRole('button', { name: 'Updating', exact: true })).toBeVisible()
})
