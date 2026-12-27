import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import { FRONTEND_URL, gotoFrontend, password, username } from './common'
import { pendingPromise } from '../src/cross'

// simulate a mount point without changing the proxy settings of the shared test server
async function openPrefixedRoot(page: Page, prefix: string) {
    await page.routeWebSocket(url => url.pathname === prefix + '/~/api/get_file_list', async socket => {
        socket.send(JSON.stringify([['props', { can_delete: true }], ['+', { n: 'child/' }]]))
        await socket.close({ code: 1000 })
    })
    await page.route('**/~/api/get_file_details', route => route.fulfill({ json: { details: [] } }))
    await gotoFrontend(page)
    await page.evaluate(prefix => {
        HFS.prefixUrl = prefix
        history.replaceState(null, '', prefix + '/')
    }, prefix)
    await expect(page.locator('#breadcrumb-home')).toHaveAttribute('href', prefix + '/')
    await expect(page.getByRole('link', { name: 'child, Folder' })).toBeVisible()
}

test('login and plugin navigation keep virtual folders named like the proxy prefix', async ({ page }) => {
    await openPrefixedRoot(page, '/f1')
    await page.route('**/f1/~/api/login*', async route => {
        const url = route.request().url().replace('/f1/~/api/', '/~/api/')
        const response = await route.fetch({ url })
        await route.fulfill({ response, json: { ...await response.json(), redirect: '/f1/f2/' } })
    })
    await page.getByRole('button', { name: 'Login' }).click()
    await page.getByRole('textbox', { name: 'Username' }).fill(username)
    await page.getByRole('textbox', { name: 'Password' }).fill(password)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(FRONTEND_URL + 'f1/f1/f2/')
    await page.evaluate(() => HFS.navigate('/f1/'))
    await expect(page).toHaveURL(FRONTEND_URL + 'f1/f1/')
    expect(await page.evaluate(() => new HFS.DirEntry('/f1/f2/').uri)).toBe('/f1/f2/')
})

test('folder actions preserve the encoded proxy prefix exactly once', async ({ page }) => {
    const prefix = '/R&D/team%20files'
    await openPrefixedRoot(page, prefix)
    await page.keyboard.press('Control+Backspace')
    await expect(page).toHaveURL(new URL(prefix + '/', FRONTEND_URL).href)
    await page.locator('#breadcrumb-home').click()
    await expect(page.locator('#menu-entry-rename')).toHaveCount(0)
    await expect(page.locator('#menu-entry-list')).toHaveAttribute('href', prefix + '/?get=list&folders=*')
    await page.getByRole('button', { name: 'Close' }).click()
    const folder = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'child, Folder' }) })
    await folder.getByRole('button', { name: 'Menu' }).click()
    await page.getByRole('dialog').getByRole('link', { name: 'Open' }).click()
    await expect(page).toHaveURL(new URL(prefix + '/child/', FRONTEND_URL).href)
    await page.locator('.breadcrumb').last().click()
    await expect(page.locator('#menu-prop-folder a')).toHaveAttribute('href', prefix + '/')
    await page.locator('#menu-prop-folder a').click()
    await expect(page).toHaveURL(new URL(prefix + '/', FRONTEND_URL).href)
    await page.getByRole('link', { name: 'child, Folder' }).click()
    await expect(page).toHaveURL(new URL(prefix + '/child/', FRONTEND_URL).href)
    await page.keyboard.press('Control+Backspace')
    await expect(page).toHaveURL(new URL(prefix + '/', FRONTEND_URL).href)
})

test('opening the current folder menu before permissions arrive keeps permitted actions', async ({ page }) => {
    await gotoFrontend(page)
    const connected = pendingPromise<WebSocketRoute>()
    await page.routeWebSocket(url => url.pathname === '/~/api/get_file_list', connected.resolve)
    await page.getByRole('link', { name: 'f1, Folder' }).click()
    const listing = await connected
    await page.locator('.breadcrumb').last().click()
    listing.send(JSON.stringify([['props', { can_delete: true, can_upload: true }]]))
    await expect(page.locator('#menu-entry-cut')).toBeVisible()
    await expect(page.locator('#menu-entry-create-folder')).toBeVisible()
    await listing.close({ code: 1000 })
})

test('file menu opens with synchronous plugin entries while asynchronous entries load', async ({ page }) => {
    await gotoFrontend(page)
    await page.getByRole('link', { name: 'cantListPage, Folder', exact: true }).click()
    await page.evaluate(() => {
        HFS.onEvent('fileMenu', () => ({ id: 'probe', label: 'Sync entry' }))
        HFS.onEvent('fileMenu', () => new Promise(resolve => {
            ;(window as any).resolveFastFileMenu = () =>
                resolve([{ id: 'probe', label: 'Fast replacement' }, { id: 'fast', label: 'Fast entry' }])
        }))
        HFS.onEvent('fileMenu', ({ props }) => new Promise(resolve => {
            ;(window as any).resolveSlowFileMenu = () => {
                props.push({ id: 'async-prop', label: 'Async property', value: 'Ready' })
                resolve([{ id: 'probe', label: 'Slow replacement' }, { id: 'slow', label: 'Slow entry' }])
            }
        }))
    })
    await page.getByRole('link', { name: 'alfa.txt', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'File menu', exact: true })).toBeVisible()
    await expect(page.locator('#menu-entry-download')).toBeVisible()
    await expect(page.locator('#menu-entry-probe')).toHaveText('Sync entry')
    await expect(page.locator('.file-menu-skeleton')).toBeVisible()
    await expect(page.locator('#menu-entry-fast')).toHaveCount(0)
    await expect(page.locator('#menu-entry-slow')).toHaveCount(0)
    await page.evaluate(() => (window as any).resolveFastFileMenu())
    await expect(page.locator('#menu-entry-probe')).toHaveText('Fast replacement')
    await expect(page.locator('#menu-entry-fast')).toHaveText('Fast entry')
    await expect(page.locator('#menu-entry-slow')).toHaveCount(0)
    await expect(page.locator('.file-menu-skeleton')).toBeVisible()
    await page.evaluate(() => (window as any).resolveSlowFileMenu())
    await expect(page.locator('#menu-entry-probe')).toHaveText('Slow replacement')
    await expect(page.locator('#menu-entry-slow')).toHaveText('Slow entry')
    await expect(page.locator('#menu-prop-async-prop')).toContainText('Ready')
    await expect(page.locator('.file-menu-skeleton')).toHaveCount(0)
})

test('folder size uses the correct plural for grouped file and folder counts', async ({ page }) => {
    await page.route('**/~/api/calculate_folder_size', route =>
        route.fulfill({ json: { bytes: 42, files: 1001, folders: 1002 } }))
    await gotoFrontend(page, FRONTEND_URL + '?lang=ru')
    const folder = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: /^f1,/ }) })
    await folder.getByRole('button', { name: 'Меню' }).click()
    await page.getByRole('button', { name: 'Рассчитать' }).click()
    const counts = await page.evaluate(() => (1001).toLocaleString() + ' файл / ' + (1002).toLocaleString() + ' папки')
    await expect(page.locator('#menu-prop-folderSize')).toContainText(counts)
})
