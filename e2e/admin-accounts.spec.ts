import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import yaml from 'yaml'
import english from '../src/admin-langs/hfs-admin-lang-en.json'

const port = yaml.parse(readFileSync('tests/config.yaml', 'utf8')).port

test.beforeEach(async ({ page }) => {
    await page.addInitScript(english => {
        Object.assign((window as any).HFS ||= {}, { lang: { en: english } })
    }, english)
    await page.routeWebSocket(/\/~\/api\/get_file_list(?:\?|$)/, socket => {
        socket.send(JSON.stringify([['ready']]))
    })
})

test('selecting another account in multiple groups avoids a self-deletion warning', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.addInitScript(username => {
        localStorage.setItem('admin_state', JSON.stringify({ accountsAsTree: true }))
        Object.assign((window as any).HFS ||= {}, { session: { username, isAdmin: true } })
    }, 'admin')
    const member = { username: 'member', belongs: ['group-a', 'group-b'], hasPassword: true, isGroup: false,
        canLogin: true, canChangePassword: true, members: [], directMembers: [] }
    const list = ['group-a', 'group-b'].map(username => ({ username, isGroup: true, members: ['member'], directMembers: ['member'] }))
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [...list, member] } }))
    await page.route('**/~/api/refresh_session', route => route.fulfill({ json: { username: 'admin', isAdmin: true } }))
    await page.route('**/~/api/get_account_references', route => route.fulfill({ json: { vfs: false, uploader: false } }))
    const deleted: string[][] = []
    await page.route('**/~/api/del_account', route => {
        deleted.push(route.request().postDataJSON().username)
        return route.fulfill({ json: {} })
    })
    await page.goto(process.env.ADMIN_ACCOUNTS_URL || `http://localhost:${port}/~/admin/#/accounts`)
    for (const group of ['group-a', 'group-b'])
        await page.getByRole('treeitem', { name: group, exact: true }).locator('.MuiTreeItem-iconContainer').click()
    await page.evaluate(username => { (window as any).state.username = username }, 'admin')
    const members = page.getByRole('treeitem', { name: 'member (group-a, group-b)', exact: true })
    await members.nth(0).click()
    await members.nth(1).click({ modifiers: ['ControlOrMeta'] })
    await page.getByRole('button', { name: 'Remove', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Delete 1 item?')
    await expect(dialog).not.toContainText('account you are using')
    await dialog.getByRole('button', { name: 'Go', exact: true }).click()
    await expect.poll(() => deleted).toEqual([['member']])
})

for (const action of ['Go', "Don't", 'Cancel']) {
    test(`account deletion reference confirmation handles ${action}`, async ({ page }) => {
        await page.setViewportSize({ width: 1400, height: 900 })
        await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [{
            username: 'member', hasPassword: true, isGroup: false, canLogin: true,
            canChangePassword: true, members: [], directMembers: [],
        }] } }))
        // one case has references only in a plugin, as that alone must be enough to ask
        const references = action === 'Cancel' ? { vfs: false, uploader: false, plugins: ['Settings backup'] } : { vfs: true, uploader: true }
        await page.route('**/~/api/get_account_references', route => route.fulfill({ json: references }))
        const deletions: unknown[] = []
        await page.route('**/~/api/del_account', route => {
            deletions.push(route.request().postDataJSON())
            return route.fulfill({ json: {} })
        })
        await page.goto(process.env.ADMIN_ACCOUNTS_URL || `http://localhost:${port}/~/admin/#/accounts`)
        await page.getByRole('treeitem', { name: 'member', exact: true }).click()
        await page.getByRole('button', { name: 'Delete', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByRole('button', { name: 'Go', exact: true }).click()
        await expect(dialog.getByText('Remove references to the accounts being deleted?', { exact: true })).toBeVisible()
        if (action === 'Cancel') {
            await page.keyboard.press('Escape')
            await expect(dialog).toHaveCount(0)
            await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled()
            expect(deletions).toEqual([])
        }
        else {
            await dialog.getByRole('button', { name: action, exact: true }).click()
            await expect.poll(() => deletions).toEqual([{ username: 'member', cleanupReferences: action === 'Go' }])
        }
    })
}

test('IP auto-login explains the hostname requirement', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [{
        username: 'member', hasPassword: true, isGroup: false, canLogin: true,
        canChangePassword: true, members: [], directMembers: [],
    }] } }))
    await page.goto(process.env.ADMIN_ACCOUNTS_URL || `http://localhost:${port}/~/admin/#/accounts`)
    await page.getByRole('treeitem', { name: 'member', exact: true }).click()
    await expect(page.getByText('Using a hostname?', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: 'Configure it first', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('IP addresses and localhost work without additional configuration.')
    await expect(dialog).toContainText('Internet → Address')
    await expect(dialog).toContainText('login with credentials remains available')
})

test('account selection survives switching from dialog to side panel', async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 900 })
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [{
        username: 'member', hasPassword: true, isGroup: false, canLogin: true,
        canChangePassword: true, members: [], directMembers: [],
    }] } }))
    await page.goto(process.env.ADMIN_ACCOUNTS_URL || `http://localhost:${port}/~/admin/#/accounts`)
    await page.getByRole('treeitem', { name: 'member', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.setViewportSize({ width: 1400, height: 900 })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Username', exact: true })).toHaveValue('member')
    await page.setViewportSize({ width: 700, height: 900 })
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('treeitem', { name: 'member', exact: true })).toHaveAttribute('aria-selected', 'false')
})

test('renaming the current account keeps its Delete button disabled', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    let username = 'admin'
    await page.route('**/~/api/get_accounts', route => route.fulfill({ json: { list: [{
        username, hasPassword: true, isGroup: false, canLogin: true, adminActualAccess: true,
        canChangePassword: true, members: [], directMembers: [],
    }] } }))
    await page.route('**/~/api/get_account', route => {
        expect(route.request().postDataJSON().username).toBe('RenamedAdmin')
        return route.fulfill({ status: 404, json: {} })
    })
    await page.route('**/~/api/set_account', async route => {
        const request = route.request().postDataJSON()
        expect(request.username).toBe('admin')
        expect(request.changes.username).toBe('RenamedAdmin')
        username = 'renamedadmin'
        await route.fulfill({ json: { username } })
    })
    await page.goto(process.env.ADMIN_ACCOUNTS_URL || `http://localhost:${port}/~/admin/#/accounts`)
    await page.getByRole('treeitem', { name: 'admin', exact: true }).waitFor()
    await page.evaluate(() => { (window as any).state.username = 'admin' })
    await page.getByRole('treeitem', { name: 'admin', exact: true }).click()
    const deleteButton = page.getByRole('button', { name: /^(Delete|Cannot delete current account)$/ })
    await expect(deleteButton).toBeDisabled()
    await page.getByRole('textbox', { name: 'Username', exact: true }).fill('RenamedAdmin')
    await page.locator('button.saveBtn').click()
    await expect(page.getByRole('treeitem', { name: 'renamedadmin', exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Username', exact: true })).toHaveValue('renamedadmin')
    await expect(deleteButton).toBeDisabled()
})
