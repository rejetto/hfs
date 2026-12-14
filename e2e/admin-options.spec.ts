import { expect, Page, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import yaml from 'yaml'
import { DOWNLOAD_ONLY } from '../src/cross-const'

const port = yaml.parse(readFileSync('tests/config.yaml', 'utf8')).port
const url = process.env.ADMIN_OPTIONS_URL || `http://localhost:${port}/~/admin/#/options/others`

test.beforeEach(async ({ page }) => {
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [] } }))
    await page.route('**/~/api/get_directory_cache_status', route => route.fulfill({ json: {
        enabled: false, directories: 0, entries: 0, updating: [], networkPaths: [],
    } }))
})

test('directory cache explains watching only for enabled modes', async ({ page }) => {
    await openOptions(page)
    const field = page.getByRole('combobox', { name: /^Directory cache/ })
    const hint = page.getByText('HFS also watches for changes.', { exact: true })
    await expect(field).toHaveText('At start')
    await expect(hint).toBeVisible()
    await field.click()
    await page.getByRole('option', { name: 'Every 4 hours' }).click()
    await expect(hint).toBeVisible()
    await field.click()
    await page.getByRole('option', { name: 'Never' }).click()
    await expect(hint).toHaveCount(0)
})

test('directory cache status opens live counts and pending directories', async ({ page }) => {
    let status = { enabled: true, directories: 2, entries: 7, updating: ['/disk/photos'], networkPaths: ['/disk/photos'] }
    let refreshes = 0
    await page.route('**/~/api/get_directory_cache_status', route => route.fulfill({ json: { ...status, updatingCount: status.updating.length } }))
    await page.route('**/~/api/refresh_directory_cache', route => {
        refreshes++
        status = { ...status, updating: ['/disk/videos'] }
        return route.fulfill({ json: {} })
    })
    await openOptions(page)
    const refresh = page.getByRole('button', { name: 'Refresh now', exact: true })
    await expect(refresh).toHaveCount(0)
    expect(refreshes).toBe(0)
    await expect(page.getByRole('link', { name: 'Periodic refresh is recommended', exact: true }))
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

test('directory cache preview updates both ends and expands on demand', async ({ page }) => {
    const paths = Array.from({ length: 35 }, (_, i) => '/disk/photos/' + i)
    await page.route('**/~/api/get_directory_cache_status', route => {
        const mode = route.request().postDataJSON().paths
        const updating = mode === 'none' ? [] : mode === 'preview' ? [...paths.slice(0, 10), ...paths.slice(-10)] : paths
        return route.fulfill({ json: {
            enabled: true, directories: 1, entries: 2, networkPaths: [], updating, updatingCount: paths.length,
        } })
    })
    await openOptions(page)
    await page.getByRole('button', { name: 'Updating', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const rows = dialog.getByRole('listitem')
    await expect(dialog).toContainText('Updating (35)')
    await expect(rows).toHaveText([...paths.slice(0, 10), /Show more/, ...paths.slice(-10)])
    paths.shift()
    paths.push('/disk/photos/new')
    await expect(rows).toHaveText([...paths.slice(0, 10), /Show more/, ...paths.slice(-10)])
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
    await openOptions(page)
    await page.getByRole('button', { name: 'Ready', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('2 entries in 1 directories')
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

test('proxy firewall reminder is shown only for a positive count', async ({ page }) => {
    await page.route('**/~/api/get_config', route => route.fulfill({ json: {
        port: 80, https_port: -1, proxies: 0, server_code: '', mime: {}, block: [],
    } }))
    await page.route('**/~/api/get_status', route => route.fulfill({ json: {
        http: { listening: true, port: 80 }, https: {}, ips: [], connectionAddress: '127.0.0.1',
    } }))
    await page.route('**/~/api/get_admins', route => route.fulfill({ json: { list: [] } }))
    await page.goto(url.replace('/others', '/net'))
    const count = page.getByRole('spinbutton', { name: 'Number of incoming HTTP proxies' })
    const reminder = page.getByText('Configure your firewall to allow only trusted proxies to connect to HFS.', { exact: true })
    await expect(count).toBeVisible()
    await expect(reminder).toHaveCount(0)
    await count.fill('1')
    await count.blur()
    await expect(reminder).toBeVisible()
    await count.fill('0')
    await count.blur()
    await expect(reminder).toHaveCount(0)
    await count.fill('')
    await count.blur()
    await expect(reminder).toHaveCount(0)
})

test('comment encoding follows storage mode despite the enabled legacy setting', async ({ page }) => {
    await openOptions(page)
    const encoding = page.getByRole('combobox', { name: /^Encoding of file DESCRIPT\.ION/ })
    const storage = page.getByRole('combobox', { name: /^Comments storage/ })
    await expect(encoding).toBeDisabled()
    for (const name of ['in file DESCRIPT.ION', 'in file attributes + load DESCRIPT.ION']) {
        await storage.click()
        await page.getByRole('option', { name, exact: true }).click()
        await expect(encoding).toBeEnabled()
    }
    await storage.click()
    await page.getByRole('option', { name: 'in file attributes', exact: true }).click()
    await expect(encoding).toBeDisabled()
})

for (const restored of ['', 'http://proxy.example:8080'])
    test(`reload clears validation errors when restoring ${restored || 'the original value'}`, async ({ page }) => {
        const config = { port: 80, https_port: -1, proxies: 0, outbound_proxy: '', server_code: '', mime: {}, block: [] }
        await page.route('**/~/api/get_config', route => route.fulfill({ json: config }))
        await page.route('**/~/api/get_status', route => route.fulfill({ json: {
            http: { listening: true, port: 80 }, https: {}, ips: [], connectionAddress: '127.0.0.1',
        } }))
        await page.route('**/~/api/get_admins', route => route.fulfill({ json: { list: [] } }))
        await page.goto(url.replace('/others', '/net'))
        const field = page.getByRole('textbox', { name: 'Outbound proxy', exact: true })
        await field.fill('invalid proxy')
        await field.blur()
        await expect(page.getByText('Invalid URL', { exact: true })).toBeVisible()
        config.outbound_proxy = restored
        await page.getByRole('button', { name: 'Reload', exact: true }).click()
        await expect(field).toHaveValue(restored)
        await expect(page.getByText('Invalid URL', { exact: true })).toHaveCount(0)
        await field.fill('still invalid')
        await field.blur()
        await expect(page.getByText('Invalid URL', { exact: true })).toBeVisible()
    })

test('hidden files supports all three modes', async ({ page }) => {
    let saved: unknown
    await page.route('**/~/api/set_config', route => {
        saved = route.request().postDataJSON().values.show_hidden_files
        return route.fulfill({ json: {} })
    })
    await openOptions(page)
    const hidden = page.getByRole('combobox', { name: /^Hidden files/ })
    for (const [label, value] of [['Include without showing', DOWNLOAD_ONLY], ['Include and show', true], ['Exclude', false]] as const) {
        await hidden.click()
        await page.getByRole('option', { name: label, exact: true }).click()
        await page.getByRole('button').filter({ hasText: /^Save$/ }).click()
        await expect.poll(() => saved).toBe(value)
    }
})

test('only mounts tables in the active tab', async ({ page }) => {
    await openOptions(page)
    const tables = page.locator('.MuiDataGrid-root')
    await tables.first().waitFor()
    expect(await tables.count()).toBe(2)
})

async function openOptions(page: Page) {
    await page.route('**/~/api/get_config', route => route.fulfill({ json: {
        port: 80, https_port: -1, descript_ion: true, directory_cache: -1,
        comments_storage: 'attr', descript_ion_encoding: 'utf8', show_hidden_files: false,
        localhost_admin: true, auto_play_seconds: 5, tile_size: 0, page_size: 100,
        delete_unfinished_uploads_after: 60, own_upload_delete_hours: 0, session_duration: 86400,
        zip_calculate_size_for_seconds: 1,
        server_code: '', mime: {}, block: [],
    } }))
    await page.route('**/~/api/get_status', route => route.fulfill({ json: {
        http: { listening: true, port: 80 }, https: {}, ips: [], connectionAddress: '127.0.0.1',
    } }))
    await page.route('**/~/api/get_admins', route => route.fulfill({ json: { list: [] } }))
    await page.goto(url)
}
