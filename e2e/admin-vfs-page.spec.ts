import { test, expect, type Page } from '@playwright/test'

for (const mode of ['empty', 'error'])
    test(`disk content completes with ${mode}`, async ({ page }) => {
        test.skip(!process.env.ADMIN_VFS_PAGE_URL, 'requires the Admin Vite server')
        await page.addInitScript(() => Object.assign(window, { HFS: { pathSeparator: '/', session: { username: 'admin', isAdmin: true } } }))
        await page.routeWebSocket(/\/~\/api\/get_ls(?:\?|$)/, socket => {
            socket.send(JSON.stringify(mode === 'error' ? [['e', 'fixture list error']] : [['ready']]))
            socket.close({ code: 1000 })
        })
        await page.route('**/~/api/**', route => {
            const cmd = new URL(route.request().url()).pathname.split('/').pop()
            if (cmd === 'get_vfs') return route.fulfill({ json: { root: { type: 'folder', source: '/fixture' } } })
            if (cmd === 'get_status') return route.fulfill({ json: { platform: 'linux', urls: { http: [] }, roots: {} } })
            if (cmd === 'get_accounts') return route.fulfill({ json: { list: [] } })
            if (cmd === 'refresh_session') return route.fulfill({ json: { username: 'admin', isAdmin: true } })
            return route.fulfill({ json: {} })
        })
        await page.goto(process.env.ADMIN_VFS_PAGE_URL!)
        await page.getByText('files from /fixture', { exact: true }).click()
        if (mode === 'error')
            await expect(page.getByRole('alert').filter({ hasText: 'fixture list error' })).toBeVisible()
        else {
            await expect(page.getByText('From /fixture', { exact: true })).toBeVisible()
        }
        await expect(page.getByRole('progressbar')).toHaveCount(0)
    })

test('Home in the selection disables cut and removal', async ({ page }) => {
    test.skip(!process.env.ADMIN_VFS_PAGE_URL, 'requires the Admin Vite server')
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.addInitScript(() => Object.assign(window, { HFS: { pathSeparator: '/', session: { username: 'admin', isAdmin: true } } }))
    await page.route('**/~/api/**', route => {
        const cmd = new URL(route.request().url()).pathname.split('/').pop()
        if (cmd === 'get_vfs') return route.fulfill({ json: { root: { type: 'folder', children: [
            { name: 'first', type: 'folder' }, { name: 'second', type: 'folder' },
        ] } } })
        if (cmd === 'get_status') return route.fulfill({ json: { platform: 'linux', urls: { http: [] }, roots: {} } })
        if (cmd === 'get_accounts') return route.fulfill({ json: { list: [] } })
        if (cmd === 'refresh_session') return route.fulfill({ json: { username: 'admin', isAdmin: true } })
        return route.fulfill({ json: {} })
    })
    await page.goto(process.env.ADMIN_VFS_PAGE_URL!)
    await page.getByText('first', { exact: true }).click()
    await page.getByText('second', { exact: true }).click({ modifiers: ['ControlOrMeta'] })
    await page.getByText('Home folder', { exact: true }).click({ modifiers: ['ControlOrMeta'] })
    await expect.poll(() => page.evaluate(() => (window as any).state.selectedFiles.map((node: any) => node.id).sort()))
        .toEqual(['/', '/first/', '/second/'])
    await expect(page.locator('button:has([data-testid="ContentCutIcon"])')).toBeDisabled()
    await expect(page.locator('button:has([data-testid="DeleteIcon"])').first()).toBeDisabled()
    // the compact layout uses VfsPage's bulk action instead of the desktop toolbar
    await page.setViewportSize({ width: 500, height: 900 })
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true })).toBeDisabled()
    await expect.poll(() => page.evaluate(() => ({
        isRoot: (window as any).state.vfs.isRoot,
        names: (window as any).state.vfs.children.map((node: any) => node.name),
    }))).toEqual({ isRoot: true, names: ['first', 'second'] })
})

async function openSharedFolders(page: Page) {
    test.skip(!process.env.ADMIN_VFS_PAGE_URL, 'requires the Admin Vite server')
    await page.addInitScript(() => Object.assign(window, { HFS: { pathSeparator: '/', session: { username: 'admin', isAdmin: true } } }))
    await page.route('**/~/api/**', route => {
        const cmd = new URL(route.request().url()).pathname.split('/').pop()
        if (cmd === 'get_vfs') return route.fulfill({ json: { root: { type: 'folder', children: [
            { name: 'Photos', type: 'folder', source: '/photos', can_upload: true },
            { name: 'Videos', type: 'folder', source: '/videos', can_upload: false },
        ] } } })
        if (cmd === 'get_status') return route.fulfill({ json: { platform: 'linux', urls: { http: [] }, roots: {} } })
        if (cmd === 'get_accounts') return route.fulfill({ json: { list: [] } })
        if (cmd === 'refresh_session') return route.fulfill({ json: { username: 'admin', isAdmin: true } })
        return route.fulfill({ json: {} })
    })
    await page.goto(process.env.ADMIN_VFS_PAGE_URL!)
}

test('folder options stay in their rows when the panel changes width or optional fields disappear', async ({ page }) => {
    await openSharedFolders(page)
    await page.getByText('Photos', { exact: true }).click()
    const pairs = ['gui_asset directory_cache', 'comment masks']
    const names = ['default', 'see_without_probing', 'accept', 'gui_asset', 'directory_cache', 'comment', 'masks']
    await checkRows(1536, ['default see_without_probing accept', ...pairs])
    await checkRows(1199, ['default see_without_probing', 'accept', ...pairs])
    // the navigation opens at lg, leaving less space for the form
    await checkRows(1200, names)
    await checkRows(1366, ['default see_without_probing', 'accept', ...pairs])
    await page.getByText('Videos', { exact: true }).click()
    await checkRows(1366, ['default see_without_probing', ...pairs])
    await page.getByText('Home folder', { exact: true }).first().click()
    await checkRows(1536, ['default', ...pairs])
    await checkRows(375, ['default', 'gui_asset', 'directory_cache', 'comment', 'masks'])

    async function checkRows(width: number, expected: string[]) {
        await page.setViewportSize({ width, height: 930 })
        const fields = page.locator(names.map(name => `form [name="${name}"]`).join(', '))
        await expect.poll(() => fields.evaluateAll(inputs => {
            const rows = new Map<number, string[]>()
            for (const input of inputs) {
                const y = input.closest('.MuiGrid-root')!.getBoundingClientRect().top
                if (!rows.has(y)) rows.set(y, [])
                rows.get(y)!.push(input.getAttribute('name')!)
            }
            return Array.from(rows.values(), names => names.join(' '))
        })).toEqual(expected)
    }
})

test('weekly cache on Home is inherited and can be disabled on one shared folder', async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 930 })
    await openSharedFolders(page)
    const field = page.getByRole('combobox', { name: /^Directory cache/ })
    await page.getByText('Home folder', { exact: true }).first().click()
    await expect(field).toHaveText('Disabled')
    await field.click()
    await expect(page.getByRole('option', { name: /Inherit/ })).toHaveCount(0)
    await page.getByRole('option', { name: 'Watch + rescan every week' }).click()
    await page.getByText('Photos', { exact: true }).click()
    await expect(field).toHaveText('Inherit (Watch + rescan every week)')
    await field.click()
    await page.getByRole('option', { name: 'Disabled', exact: true }).click()
    await page.getByText('Videos', { exact: true }).click()
    await field.click()
    await page.getByRole('option', { name: 'Enabled', exact: true }).click()
    const request = page.waitForRequest('**/~/api/set_vfs')
    await page.locator('button:has([data-testid="SaveIcon"])').click()
    const { props } = (await request).postDataJSON()
    expect(props.directory_cache).toBe(168)
    expect(props.children[0].directory_cache).toBe(false)
    expect(props.children[1].directory_cache).toBe(true)
})
