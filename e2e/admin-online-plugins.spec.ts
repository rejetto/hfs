import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import yaml from 'yaml'
import { LIST } from '../src/cross'

const port = yaml.parse(readFileSync('tests/config.yaml', 'utf8')).port
const url = process.env.ADMIN_ONLINE_PLUGINS_URL || `http://localhost:${port}/~/admin/#/plugins/get`

for (const failFirst of [false, true]) {
    test(`update all skips completed and downloading plugins${failFirst ? ' and continues after an error' : ''}`, async ({ page }) => {
        const requested: string[] = []
        let finishUpdate: () => void = () => {}
        let sendUpdate: (id: string) => void = () => {}
        const pending = new Promise<void>(resolve => finishUpdate = resolve)
        await page.route('**/~/api/**', async route => {
            const cmd = new URL(route.request().url()).pathname.split('/').pop()
            if (cmd !== 'update_plugin')
                return route.fulfill({ json: { username: 'admin', isAdmin: true } })
            const { id } = route.request().postDataJSON()
            requested.push(id)
            if (id === 'first' && failFirst)
                return route.fulfill({ status: 500, json: { error: 'Update failed' } })
            await pending
            sendUpdate(id)
            return route.fulfill({ json: {} })
        })
        await page.routeWebSocket('**/~/api/**', socket => {
            const cmd = new URL(socket.url()).pathname.split('/').pop()
            if (cmd !== 'get_plugin_updates') {
                socket.send(JSON.stringify([['ready']]))
                return
            }
            sendUpdate = id => socket.send(JSON.stringify([[LIST.update, { id }, { updated: true }]]))
            socket.send(JSON.stringify([
                ...[
                    { id: 'first' }, { id: 'second' }, { id: 'completed', updated: true },
                    { id: 'downloading', downloading: .5 },
                ].map(row => ['+', { version: 2, installedVersion: 1, ...row }]),
                ['ready'],
            ]))
        })
        await page.goto(url.replace(/#.*$/, '#/plugins/updates'))
        const updateAll = page.getByRole('columnheader').getByRole('button', { name: 'Update all', exact: true, includeHidden: true })
        await expect(updateAll).toBeEnabled()
        await updateAll.click()
        await expect.poll(() => requested.slice().sort()).toEqual(failFirst ? ['first', 'second'] : ['first'])
        await expect(updateAll).toBeDisabled()
        await expect(page.getByRole('dialog')).toHaveCount(0)
        finishUpdate()
        if (failFirst) {
            await expect(page.getByRole('dialog')).toBeVisible()
            await page.getByRole('button', { name: 'Close', exact: true }).click()
            await expect(updateAll).toBeEnabled()
        }
        else {
            await expect(page.locator('button[aria-label="Already updated"]')).toHaveCount(3)
            await expect(updateAll).toBeDisabled()
        }
        expect(requested.slice().sort()).toEqual(['first', 'second'])
    })
}

for (const cyclic of [false, true]) {
    test(`update all ${cyclic ? 'reports cyclic version requirements without hanging' : 'updates a dependency chain before its dependents'}`, async ({ page }) => {
        const requested: string[] = []
        const versions: Record<string, number> = { first: 1, second: 1, third: 1 }
        const rows = [
            { id: 'first', depend: [{ repo: 'test/second', version: 2 }] },
            { id: 'second', depend: [{ repo: 'test/third', version: 2 }] },
            { id: 'third', depend: cyclic ? [{ repo: 'test/first', version: 2 }] : [] },
        ].map(row => ({ repo: `test/${row.id}`, version: 2, installedVersion: 1, ...row }))
        let sendUpdate: (id: string) => void = () => {}
        await page.route('**/~/api/**', async route => {
            const cmd = new URL(route.request().url()).pathname.split('/').pop()
            if (cmd !== 'update_plugin')
                return route.fulfill({ json: { username: 'admin', isAdmin: true } })
            const { id } = route.request().postDataJSON()
            requested.push(id)
            const missing = rows.find(row => row.id === id)!.depend
                .filter(dep => versions[dep.repo.split('/')[1]] < dep.version)
            if (missing.length)
                return route.fulfill({ status: 424, json: missing.map(dep => ({ ...dep, error: 'version' })) })
            versions[id] = 2
            sendUpdate(id)
            return route.fulfill({ json: {} })
        })
        await page.routeWebSocket('**/~/api/**', socket => {
            const cmd = new URL(socket.url()).pathname.split('/').pop()
            if (cmd === 'get_plugin_updates') {
                sendUpdate = id => socket.send(JSON.stringify([[LIST.update, { id }, { updated: true }]]))
                socket.send(JSON.stringify([...rows.map(row => [LIST.add, row]), [LIST.ready]]))
            }
            else socket.send(JSON.stringify([[LIST.ready]]))
        })
        await page.goto(url.replace(/#.*$/, '#/plugins/updates'))
        const updateAll = page.getByRole('columnheader').getByRole('button', { name: 'Update all', exact: true, includeHidden: true })
        await updateAll.click()
        if (cyclic) {
            await expect(page.getByRole('dialog')).toBeVisible()
            await page.getByRole('button', { name: 'Close', exact: true }).click()
            await expect(updateAll).toBeEnabled()
            expect(requested.slice().sort()).toEqual(['first', 'second', 'third'])
        }
        else {
            await expect(page.locator('button[aria-label="Already updated"]')).toHaveCount(3)
            await expect(updateAll).toBeDisabled()
            expect(requested).toEqual(['third', 'second', 'first'])
            expect(versions).toEqual({ first: 2, second: 2, third: 2 })
            await expect(page.getByRole('dialog')).toHaveCount(0)
        }
    })
}

test('plugin catalog explains certificate failures', async ({ page }) => {
    const code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    await page.route('**/~/api/**', route => route.fulfill({ json: { username: 'admin', isAdmin: true } }))
    await page.routeWebSocket('**/~/api/**', socket => {
        const cmd = new URL(socket.url()).pathname.split('/').pop()
        const messages = cmd === 'get_online_plugins' ? [[LIST.error, code], [LIST.ready]] : []
        socket.send(JSON.stringify(messages))
        socket.close({ code: 1000 })
    })
    await page.goto(url)
    await expect(page.getByRole('alert'))
        .toHaveText("Cannot verify GitHub's HTTPS certificate. Check your proxy or antivirus settings.")
})

test('show all plugin columns clears hidden columns and persists across reloads', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.route('**/~/api/**', route => route.fulfill({ json: { username: 'admin', isAdmin: true } }))
    await page.routeWebSocket('**/~/api/**', socket => {
        const cmd = new URL(socket.url()).pathname.split('/').pop()
        const messages = cmd === 'get_online_plugins' ? [['+', { id: 'test-plugin', version: 1, description: 'Example', license: 'MIT', pushed_at: '2026-09-10', stargazers_count: 1 }], ['ready']] : []
        socket.send(JSON.stringify(messages))
        socket.close({ code: 1000 })
    })
    await page.goto(url)
    const name = page.locator('[role=columnheader][data-field=id]')
    const version = page.locator('[role=columnheader][data-field=version]')
    await expect(page.locator('[role=gridcell][data-field=id]').filter({ hasText: 'test-plugin' })).toBeVisible()
    await expect(page.getByRole('progressbar')).toHaveCount(0)
    await expect(name).toBeVisible()
    await expect(version).toHaveCount(0)
    // use the header keyboard shortcut so autosizing cannot move the hover-only menu button
    await name.focus()
    await name.press('ControlOrMeta+Enter')
    await page.getByRole('menuitem', { name: 'Hide column', exact: true }).click()
    await expect(name).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('admin_state') || 'null')?.dataTablePersistence?.onlinePlugins?.columnVisibility?.id)).toBe(false)
    await page.reload()
    await expect(page.locator('[role=columnheader][data-field=description]')).toBeVisible()
    await expect(name).toHaveCount(0)
    await expect(page.locator('[role=gridcell][data-field=description]').filter({ hasText: 'Example' })).toBeVisible()
    await expect(page.getByRole('progressbar')).toHaveCount(0)
    const description = page.locator('[role=columnheader][data-field=description]')
    await description.focus()
    await description.press('ControlOrMeta+Enter')
    await page.getByRole('menuitem', { name: 'Manage columns', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Show/Hide All', exact: true }).click()
    await expect(version).toBeVisible()
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('admin_state') || 'null')?.dataTablePersistence?.onlinePlugins?.columnVisibility))
        .toEqual({ id: true, version: true, pushed_at: true, license: true, isTheme: true }) // those hidden by the user, by default, or for the width
    await page.reload()
    await expect(version).toBeVisible()
})

test('showing a plugin column on a narrow window keeps the automatic ones for a wide window', async ({ page }) => {
    await page.setViewportSize({ width: 500, height: 900 })
    await page.route('**/~/api/**', route => route.fulfill({ json: { username: 'admin', isAdmin: true } }))
    await page.routeWebSocket('**/~/api/**', socket => {
        const cmd = new URL(socket.url()).pathname.split('/').pop()
        const messages = cmd === 'get_online_plugins' ? [['+', { id: 'test-plugin', version: 1, description: 'Example', license: 'MIT', pushed_at: '2026-09-10', stargazers_count: 1 }], ['ready']] : []
        socket.send(JSON.stringify(messages))
        socket.close({ code: 1000 })
    })
    await page.goto(url)
    const header = (field: string) => page.locator(`[role=columnheader][data-field=${field}]`)
    await expect(page.locator('[role=gridcell][data-field=id]').filter({ hasText: 'test-plugin' })).toBeVisible()
    await expect(header('description')).toHaveCount(0) // no room for it
    // use the header keyboard shortcut so autosizing cannot move the hover-only menu button
    await header('id').focus()
    await header('id').press('ControlOrMeta+Enter')
    await page.getByRole('menuitem', { name: 'Manage columns', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Version', exact: true }).click()
    await expect(header('version')).toBeVisible()
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('admin_state') || 'null')?.dataTablePersistence?.onlinePlugins?.columnVisibility)
    await expect.poll(saved).toEqual({ version: true })
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1280, height: 900 })
    await expect(header('description')).toBeVisible()
    await expect(header('version')).toBeVisible()
    await page.reload()
    await expect(header('description')).toBeVisible()
    await expect(header('version')).toBeVisible()
    // a choice made on the wide window survives toggles made on the narrow one, even when they end where they started
    await hide('description')
    await page.setViewportSize({ width: 500, height: 900 })
    await expect(header('stargazers_count')).toHaveCount(0) // the table has adapted to the new width
    await hide('version')
    await expect.poll(saved).toEqual({ version: false, description: false })
    await page.setViewportSize({ width: 1280, height: 900 })
    await expect(header('id')).toBeVisible()
    await expect(header('description')).toHaveCount(0)
    // while reset forgets every choice
    await header('id').focus()
    await header('id').press('ControlOrMeta+Enter')
    await page.getByRole('menuitem', { name: 'Manage columns', exact: true }).click()
    await page.getByRole('button', { name: 'Reset', exact: true }).click()
    await expect(header('description')).toBeVisible()
    await expect(header('version')).toHaveCount(0)
    await expect.poll(saved).toBeUndefined()

    async function hide(field: string) {
        await header(field).focus()
        await header(field).press('ControlOrMeta+Enter')
        await page.getByRole('menuitem', { name: 'Hide column', exact: true }).click()
        await expect(header(field)).toHaveCount(0)
    }
})

test('started installation reveals its row in installed plugins', async ({ page }) => {
    const target = 'rejetto/hfs-zz-target'
    const localId = 'zz-target'
    const installed = Array.from({ length: 120 }, (_, i) => ({
        id: `rejetto/hfs-aa-${String(i).padStart(2, '0')}`,
        repo: `rejetto/hfs-aa-${String(i).padStart(2, '0')}`,
        version: 1,
        started: '2026-09-26T12:00:00Z',
    })).concat({ id: localId, repo: target, version: 1, started: '2026-09-26T12:00:00Z' })
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.route('**/~/api/**', route => {
        const cmd = new URL(route.request().url()).pathname.split('/').pop()
        if (cmd === 'download_plugin') return route.fulfill({ json: { id: localId } })
        if (cmd === 'start_plugin') return route.fulfill({ json: { id: localId, repo: target, version: 1, started: installed.at(-1)!.started } })
        return route.fulfill({ json: { username: 'admin', isAdmin: true } })
    })
    await page.routeWebSocket('**/~/api/**', socket => {
        const cmd = new URL(socket.url()).pathname.split('/').pop()
        const rows = cmd === 'get_online_plugins'
            ? [{ id: target, repo: target, version: 1, description: 'Target plugin' }]
            : cmd === 'get_plugins' ? installed : []
        socket.send(JSON.stringify([...rows.map(row => ['+', row]), ['ready']]))
        socket.close({ code: 1000 })
    })
    await page.goto(url)
    await page.getByRole('button', { name: 'Install', exact: true }).click()
    await page.getByRole('button', { name: 'Start', exact: true }).click()

    await expect(page).toHaveURL(/#\/plugins\/installed$/)
    await expect(page.getByPlaceholder('Search')).toHaveValue(target)
    const revealed = page.getByRole('row').filter({ hasText: 'zz-target' })
    await expect(revealed).toBeVisible()

    await page.goto(url)
    await page.getByRole('button', { name: 'Install', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible()
    await page.evaluate(() => location.hash = '/plugins/installed')
    await page.getByRole('button', { name: 'Start', exact: true }).click()
    await expect(page.getByPlaceholder('Search')).toHaveValue(target)
    await expect(revealed).toBeVisible()
})
