import { expect, test, type ConsoleMessage, type Page, type Request, type Response, type TestInfo } from '@playwright/test'
import fs from 'fs'
import { UPLOAD_TEMP_PREFIX } from '../src/cross-const'
import { randomBytes, randomUUID } from 'node:crypto'
import { ADMIN_URL, clickAdminMenu, clickIconBtn, gotoFrontend, loginAdmin, password, FRONTEND_URL, username } from './common'

// this test is separated to run serially, as it will modify folder timestamp for a few seconds, during which other tests may fail
test.describe.configure({ mode: 'serial' }) // to disconnect the upload consistently, i need only 1 upload at a time

test('uploaded admin languages render independently and refresh after replacement and deletion', async ({ page }, testInfo) => {
    // admin_lang is global, so only one project may change it while the other browsers run
    test.skip(testInfo.project.name !== 'chromium')
    const code = `zz-${randomUUID().slice(0, 8)}`
    const adminFile = `hfs-admin-lang-${code}.json`
    const frontFile = `hfs-lang-${code}.json`
    const adminMarker = 'Custom Admin Home'
    const updatedMarker = 'Updated Admin Home'
    const frontMarker = 'Custom Frontend Home'
    await loginAdmin(page)
    await expect(page.getByRole('link', { name: /^Home/ })).toBeVisible()
    const original = await api('get_config', { only: ['admin_lang'] })
    try {
        await api('add_langs', { langs: {
            [adminFile]: JSON.stringify({ translate: { Home: adminMarker } }),
            [frontFile]: JSON.stringify({ translate: { Home: frontMarker, home: frontMarker } }),
        } })
        await api('set_config', { values: { admin_lang: code } })
        await page.reload()
        await expect(page.getByRole('link', { name: new RegExp('^' + adminMarker) })).toBeVisible()
        expect(await page.evaluate(() => JSON.stringify((window as any).HFS.lang))).not.toContain(frontMarker)
        await gotoFrontend(page, `${FRONTEND_URL}?lang=${code}`)
        await expect(page.locator('#breadcrumb-home')).toHaveAccessibleName(frontMarker)
        expect(await page.evaluate(() => JSON.stringify((window as any).HFS.lang))).not.toContain(adminMarker)

        await api('add_langs', { langs: { [adminFile]: JSON.stringify({ translate: { Home: updatedMarker } }) } })
        await page.goto(ADMIN_URL)
        await expect(page.getByRole('link', { name: new RegExp('^' + updatedMarker) })).toBeVisible()
        expect(await page.evaluate(() => JSON.stringify((window as any).HFS.lang))).not.toContain(adminMarker)
        await api('set_config', { values: { admin_lang: '' } })
        await page.route('**/~/admin/', route => route.continue({
            headers: { ...route.request().headers(), 'accept-language': code },
        }))
        await page.reload()
        await expect(page.getByRole('link', { name: new RegExp('^' + updatedMarker) })).toBeVisible()
        await api('set_config', { values: { admin_lang: code } })
        await api('del_lang', { code, admin: true })
        await page.reload()
        await expect(page.getByRole('link', { name: /^Home/ })).toBeVisible()
        expect(await page.evaluate(() => JSON.stringify((window as any).HFS.lang))).not.toContain(updatedMarker)
    }
    finally {
        await api('set_config', { values: original })
        for (const file of [adminFile, frontFile])
            fs.rmSync(`tests/work/${file}`, { force: true })
    }

    async function api(name: string, data: object) {
        const response = await page.request.post(`${FRONTEND_URL}~/api/${name}`, {
            headers: { 'x-hfs-anti-csrf': '1' }, data,
        })
        expect(response.ok()).toBe(true)
        return response.json()
    }
})

test('cancelled internal drag does not affect a later external drop', async ({ page, browserName }, testInfo) => {
    if (browserName !== 'chromium') return
    const fixtureName = `cancelled-drag-${testInfo.workerIndex}`
    const sourceName = 'cancelled-drag-source.txt'
    const targetName = 'cancelled-drag-target'
    const fixturePath = `tests/tmp/${fixtureName}`
    const sourcePath = `${fixturePath}/${sourceName}`
    const targetPath = `${fixturePath}/${targetName}`
    let addedName: string | undefined
    cleanup()
    try {
        await page.route('**/~/api/move_files', route => route.fulfill({ json: { errors: [null] } }))
        await gotoFrontend(page)
        await page.getByRole('button', { name: 'Login' }).click()
        await page.getByRole('textbox', { name: 'Username' }).fill(username)
        await page.getByRole('textbox', { name: 'Password' }).fill(password)
        await page.getByRole('button', { name: 'Continue' }).click()
        await expect(page.getByRole('button', { name: username })).toBeVisible()
        addedName = await addDragFixture(page, fixtureName, `../tmp/${fixtureName}/`)
        fs.mkdirSync(targetPath, { recursive: true })
        fs.writeFileSync(sourcePath, 'source')
        await gotoFrontend(page, `${FRONTEND_URL}for-admins/upload/${addedName}/`)

        const source = page.getByRole('link', { name: sourceName })
        const target = page.getByRole('link', { name: `${targetName}, Folder` })
        const internalDrag = await page.evaluateHandle(() => new DataTransfer())
        await source.dispatchEvent('dragstart', { dataTransfer: internalDrag })
        await target.dispatchEvent('dragenter', { dataTransfer: internalDrag })
        await source.dispatchEvent('dragend', { dataTransfer: internalDrag })

        const moveRequest = page.waitForRequest('**/~/api/move_files', { timeout: 500 })
            .then(() => true, () => false)
        const externalDrop = await page.evaluateHandle(() => {
            const data = new DataTransfer()
            data.items.add(new File(['external'], 'external.txt'))
            return data
        })
        await target.dispatchEvent('dragenter', { dataTransfer: externalDrop })
        await target.dispatchEvent('dragover', { dataTransfer: externalDrop })
        await target.dispatchEvent('drop', { dataTransfer: externalDrop })

        expect(await moveRequest).toBe(false)
        await expect(target).not.toHaveClass(/drop-over/)
    }
    finally {
        cleanup()
        if (addedName)
            await deleteDragFixture(page, addedName)
    }

    function cleanup() {
        fs.rmSync(fixturePath, { recursive: true, force: true })
    }
})

test('uploadable folder accepts drops even when it cannot be deleted', async ({ page, browserName }, testInfo) => {
    if (browserName !== 'chromium') return
    const fixtureName = `upload-only-fixture-${testInfo.workerIndex}`
    const sourceName = `upload-only-source-${testInfo.workerIndex}.txt`
    const targetName = `upload-only-${testInfo.workerIndex}`
    const fixturePath = `tests/tmp/${fixtureName}`
    const sourcePath = `${fixturePath}/${sourceName}`
    const targetPath = `${fixturePath}/${targetName}`
    let fixtureVfsName: string | undefined
    try {
        await page.route('**/~/api/move_files', route => route.fulfill({ json: { errors: [null] } }))
        await gotoFrontend(page)
        await page.getByRole('button', { name: 'Login' }).click()
        await page.getByRole('textbox', { name: 'Username' }).fill(username)
        await page.getByRole('textbox', { name: 'Password' }).fill(password)
        await page.getByRole('button', { name: 'Continue' }).click()
        await expect(page.getByRole('button', { name: username })).toBeVisible()
        fixtureVfsName = await addDragFixture(page, fixtureName, `../tmp/${fixtureName}/`)
        fs.mkdirSync(targetPath, { recursive: true })
        fs.writeFileSync(sourcePath, 'source')
        const added = await page.request.post(`${FRONTEND_URL}~/api/add_vfs`, {
            headers: { 'x-hfs-anti-csrf': '1' },
            data: {
                parent: `/for-admins/upload/${fixtureVfsName}/`,
                source: `../tmp/${fixtureName}/${targetName}/`,
                name: targetName,
                can_delete: false,
                skip_source_check: true,
            },
        })
        expect(added.ok()).toBe(true)
        const addedName = (await added.json()).name
        await gotoFrontend(page, `${FRONTEND_URL}for-admins/upload/${fixtureVfsName}/`)

        const source = page.getByRole('link', { name: sourceName })
        const target = page.getByRole('link', { name: `${addedName}, Folder` })
        await expect(source).toHaveAttribute('draggable', 'true')
        await expect(target).not.toHaveAttribute('draggable', 'true')
        const data = await page.evaluateHandle(() => new DataTransfer())
        const moveRequest = page.waitForRequest('**/~/api/move_files', { timeout: 500 })
            .then(() => true, () => false)
        await source.dispatchEvent('dragstart', { dataTransfer: data })
        await target.dispatchEvent('dragenter', { dataTransfer: data })
        await target.dispatchEvent('dragover', { dataTransfer: data })
        await target.dispatchEvent('drop', { dataTransfer: data })

        expect(await moveRequest).toBe(true)
    }
    finally {
        fs.rmSync(fixturePath, { recursive: true, force: true })
        if (fixtureVfsName)
            await deleteDragFixture(page, fixtureVfsName)
    }
})

test('dropping on the parent breadcrumb sends its absolute path', async ({ page, browserName }, testInfo) => {
    if (browserName !== 'chromium') return
    const folderName = `parent-drop-current-${testInfo.workerIndex}`
    const sourceName = 'parent-drop-source.txt'
    const folderPath = `tests/tmp/${folderName}`
    let addedName: string | undefined
    fs.rmSync(folderPath, { recursive: true, force: true })
    try {
        await page.route('**/~/api/move_files', route => route.fulfill({ json: { errors: [null] } }))
        await gotoFrontend(page)
        await page.getByRole('button', { name: 'Login' }).click()
        await page.getByRole('textbox', { name: 'Username' }).fill(username)
        await page.getByRole('textbox', { name: 'Password' }).fill(password)
        await page.getByRole('button', { name: 'Continue' }).click()
        await expect(page.getByRole('button', { name: username })).toBeVisible()
        addedName = await addDragFixture(page, folderName, `../tmp/${folderName}/`)
        fs.mkdirSync(folderPath, { recursive: true })
        fs.writeFileSync(`${folderPath}/${sourceName}`, 'source')
        await gotoFrontend(page, `${FRONTEND_URL}for-admins/upload/${addedName}/`)

        const source = page.getByRole('link', { name: sourceName })
        const parent = page.locator('#breadcrumb-parent')
        const data = await page.evaluateHandle(() => new DataTransfer())
        const moveRequest = page.waitForRequest('**/~/api/move_files')
        await source.dispatchEvent('dragstart', { dataTransfer: data })
        await parent.dispatchEvent('dragenter', { dataTransfer: data })
        await parent.dispatchEvent('dragover', { dataTransfer: data })
        await parent.dispatchEvent('drop', { dataTransfer: data })

        expect((await moveRequest).postDataJSON().uri_to).toBe('/for-admins/upload/')
    }
    finally {
        fs.rmSync(folderPath, { recursive: true, force: true })
        if (addedName)
            await deleteDragFixture(page, addedName)
    }
})

async function addDragFixture(page: Page, name: string, source: string) {
    const response = await page.request.post(`${FRONTEND_URL}~/api/add_vfs`, {
        headers: { 'x-hfs-anti-csrf': '1' },
        data: {
            parent: '/for-admins/upload/',
            source,
            name,
            can_see: { this: false, children: true },
            skip_source_check: true,
        },
    })
    expect(response.ok()).toBe(true)
    return (await response.json()).name as string
}

async function deleteDragFixture(page: Page, name: string) {
    await page.request.post(`${FRONTEND_URL}~/api/del_vfs`, {
        headers: { 'x-hfs-anti-csrf': '1' },
        data: { uris: [`/for-admins/upload/${encodeURIComponent(name)}`] },
    })
}

async function loginAndOpenUpload(page: Page) {
    await gotoFrontend(page)
    await page.getByRole('button', { name: 'Login' }).click()
    await page.getByRole('textbox', { name: 'Username' }).fill(username)
    await page.getByRole('textbox', { name: 'Password' }).fill(password)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('link', { name: 'for-admins, Folder' }).click()
    await page.getByRole('link', { name: 'upload, Folder' }).click()
    await page.getByRole('button', { name: 'Upload' }).click()
}

for (const publicName of [undefined, 'public #1.txt'])
    test('Copy links uses the public upload folder and ' + (publicName ? 'the VFS alias' : 'the final filename'), async ({ page }) => {
        await loginAndOpenUpload(page)
        await pasteFiles(page, ['shadow.txt', 'report.txt'])
        await page.route('**/shadow.txt?*', route => route.fulfill({
            json: { uri: '/domain-root/for-admins/upload/shadow.txt', publicName: null },
        }))
        await page.route('**/report.txt?*', route => route.fulfill({
            json: { uri: '/domain-root/for-admins/upload/report%20(1).txt', publicName },
        }))
        await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: (text: string) => { document.body.dataset.copied = text } },
        }))
        await page.getByRole('button', { name: 'Send', exact: true }).click()
        await page.getByText('Copy links', { exact: true }).click()
        await expect(page.locator('body')).toHaveAttribute('data-copied', new URL(publicName ? 'public%20%231.txt' : 'report%20(1).txt', page.url()).href)
    })

test('pasted files wait for Send and upload with Enter', async ({ page }) => {
    const names = [`paste-${randomUUID()}-caffè #%.txt`, `paste-${randomUUID()}.txt`]
    let uploads = 0
    page.on('request', request => {
        if (request.method() === 'PUT') uploads++
    })
    try {
        await loginAndOpenUpload(page)
        await gotoFrontend(page, `${FRONTEND_URL}for-admins/upload/`)
        await expect(page.locator('#upload-dialog')).toHaveCount(0)

        expect(await pasteFiles(page, [names[0]])).toBe(true)
        const send = page.getByRole('button', { name: 'Send', exact: true })
        await expect(send).toBeFocused()
        await expect(page.locator('.upload-adding')).toContainText(names[0])

        await page.getByRole('button', { name: 'Pick files' }).focus()
        expect(await pasteFiles(page, [names[1]])).toBe(true)
        await expect(page.locator('#upload-dialog')).toHaveCount(1)
        await expect(page.locator('.upload-adding tr')).toHaveCount(2)
        await expect(send).toBeFocused()
        expect(uploads).toBe(0)
        for (const name of names)
            expect(fs.existsSync(`tests/tmp/${name}`)).toBe(false)

        await page.keyboard.press('Enter')
        await expect(page.locator('.upload-status')).toContainText('2 finished')
        expect(uploads).toBe(2)
        for (const name of names)
            expect(fs.readFileSync(`tests/tmp/${name}`, 'utf8')).toBe(name)
    }
    finally {
        for (const name of names)
            fs.rmSync(`tests/tmp/${name}`, { force: true })
    }
})

test('pasted files focus Send in an empty upload dialog and respect accept', async ({ page }) => {
    await loginAndOpenUpload(page)
    const name = 'paste-accept-' + randomUUID()
    try {
        await page.evaluate(name => (window as any).HFS.apiCall('add_vfs', {
            parent: '/for-admins/upload/', name, source: '../tmp/', accept: '.txt',
        }), name)
        await gotoFrontend(page, `${FRONTEND_URL}for-admins/upload/${name}/`)
        await page.getByRole('button', { name: 'Upload' }).click()
        expect(await pasteFiles(page, ['rejected.png'])).toBe(true)
        await expect(page.locator('.upload-adding')).toHaveCount(0)
        expect(await pasteFiles(page, ['accepted.txt', 'rejected.png'])).toBe(true)
        await expect(page.locator('.upload-adding tr')).toHaveCount(1)
        await expect(page.locator('.upload-adding')).toContainText('accepted.txt')
        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeFocused()
    }
    finally {
        await page.evaluate(name => (window as any).HFS.apiCall('del_vfs', {
            uris: ['/for-admins/upload/' + name],
        }), name)
    }
})

test('pasting leaves text fields and editors alone', async ({ page }) => {
    await loginAndOpenUpload(page)
    await page.getByRole('button', { name: 'Create folder', exact: true }).click()
    const input = page.locator('.dialog-prompt input')
    await expect(input).toBeFocused()
    expect(await pasteFiles(page, ['ignored.txt'], '.dialog-prompt input')).toBe(false)
    await expect(page.locator('.upload-adding')).toHaveCount(0)
    await page.keyboard.press('Escape')

    await page.evaluate(() => {
        const editor = document.createElement('div')
        editor.id = 'paste-editor'
        editor.contentEditable = 'true'
        editor.innerHTML = '<span>Editor</span>'
        document.body.append(editor)
    })
    expect(await pasteFiles(page, ['ignored.txt'], '#paste-editor span')).toBe(false)
    const textPrevented = await page.locator('body').evaluate(body => {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', 'text to paste')
        const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
        body.dispatchEvent(event)
        return event.defaultPrevented
    })
    expect(textPrevented).toBe(false)
    await expect(page.locator('.upload-adding')).toHaveCount(0)
})

test('pasted files require upload permission', async ({ page }) => {
    await gotoFrontend(page)
    expect(await pasteFiles(page, ['ignored.txt'])).toBe(false)
    await expect(page.locator('#upload-dialog')).toHaveCount(0)
})

test('removing a staged file does not focus Send', async ({ page }) => {
    const names = [`paste-remove-${randomUUID()}.txt`, `paste-remove-${randomUUID()}.txt`]
    try {
        await loginAndOpenUpload(page)
        expect(await pasteFiles(page, names)).toBe(true)
        const send = page.getByRole('button', { name: 'Send', exact: true })
        await expect(send).toBeFocused()
        const cancel = page.locator('.upload-adding .action-cancel').last()
        if (await cancel.isVisible())
            await cancel.focus()
        else {
            await page.locator('.upload-adding tr').last().getByRole('button', { name: 'Menu' }).click()
            await page.getByRole('link', { name: 'Cancel', exact: true }).focus()
        }
        await page.keyboard.press('Enter')
        await expect(page.locator('.upload-adding tr')).toHaveCount(1)
        await expect(send).not.toBeFocused()
        await page.keyboard.press('Enter')
        await expect(page.locator('.upload-adding tr')).toHaveCount(1)
        await expect(page.locator('.upload-queue')).toHaveCount(0)
    }
    finally {
        for (const name of names)
            fs.rmSync(`tests/tmp/${name}`, { force: true })
    }
})

test('closing Upload does not swallow immediately pasted files', async ({ page }) => {
    await loginAndOpenUpload(page)
    // keep the browser history transition pending after the dialog has disappeared
    await page.evaluate(() => {
        const back = history.back.bind(history)
        history.back = () => { setTimeout(back, 500) }
    })
    await page.keyboard.press('Escape')
    await expect(page.locator('#upload-dialog')).toHaveCount(0)
    expect(await pasteFiles(page, ['after-close.txt'])).toBe(true)
    await expect(page.locator('.upload-adding')).toContainText('after-close.txt')
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeFocused()
    expect(await pasteFiles(page, ['second-paste.txt'])).toBe(true)
    await expect(page.locator('#upload-dialog')).toHaveCount(1)
    await expect(page.locator('.upload-adding tr')).toHaveCount(2)
})

async function pasteFiles(page: Page, names: string[], selector = 'body') {
    return page.locator(selector).evaluate((target, names) => {
        const clipboardData = new DataTransfer()
        for (const name of names)
            clipboardData.items.add(new File([name], name, { type: name.endsWith('.txt') ? 'text/plain' : 'image/png' }))
        const event = new Event('paste', { bubbles: true, cancelable: true })
        // Firefox drops files from synthetic ClipboardEvent initializers
        Object.defineProperty(event, 'clipboardData', { value: clipboardData })
        target.dispatchEvent(event)
        return event.defaultPrevented
    }, names)
}

test('dropped folder reads all entry batches while staged', async ({ page }) => {
    await loginAndOpenUpload(page)

    await page.locator('#root > div').evaluate(root => {
        const entries = ['first.txt', 'second.txt'].map(name => ({
            isFile: true,
            file(callback: (file: File) => void) {
                callback(new File(['test'], name))
            },
        }))
        const directory = {
            isFile: false,
            name: 'nested',
            createReader() {
                let batch = 0
                return { readEntries: (callback: (batchEntries: typeof entries) => void) => callback(entries.slice(batch, ++batch)) }
            },
        }
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', {
            value: { items: [{ webkitGetAsEntry: () => directory }] },
        })
        root.dispatchEvent(event)
    })

    await expect(page.locator('.upload-list').getByText('nested/first.txt', { exact: true })).toBeVisible()
    await expect(page.locator('.upload-list').getByText('nested/second.txt', { exact: true })).toBeVisible()
})

test('file picker keeps the initial upload list capped at 100 items', async ({ page }) => {
    await loginAndOpenUpload(page)
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Pick files' }).click()
    await (await chooser).setFiles(Array.from({ length: 101 }, (_, i) => ({
        name: `picked-${i}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from('test'),
    })))

    const stagedFiles = page.locator('.upload-list')
    await expect(stagedFiles.getByText(/^picked-\d+\.txt$/)).toHaveCount(100)
    await expect(stagedFiles.getByText('picked-100.txt', { exact: true })).toHaveCount(0)
    await stagedFiles.getByRole('button', { name: '1 more item(s)' }).click()
    await expect(stagedFiles.getByText('picked-100.txt', { exact: true })).toBeVisible()

    const nextChooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Pick files' }).click()
    await (await nextChooser).setFiles({ name: 'picked-101.txt', mimeType: 'text/plain', buffer: Buffer.from('test') })
    await expect(stagedFiles.getByText('picked-100.txt', { exact: true })).toHaveCount(0)
    await expect(stagedFiles.getByRole('button', { name: '2 more item(s)' })).toBeVisible()
})

test('dropped folder scan blocks upload actions until staging completes', async ({ page }) => {
    // each execution owns its upload directory, including concurrent browser projects
    const folderName = 'nested-' + randomUUID()
    const folderPath = `tests/tmp/${folderName}`
    try {
        let putRequests = 0
        page.on('response', response => {
            if (response.request().method() === 'PUT' && response.ok())
                putRequests++
        })
        await loginAndOpenUpload(page)

        await page.clock.install()
        await page.locator('#root > div').evaluate((root, folderName) => {
            const entries = ['first.txt', 'second.txt'].map((name, i) => ({
                isFile: true,
                file(callback: (file: File) => void) {
                    const done = () => callback(new File(['test'], name))
                    if (i) (window as any).finishDrop = done
                    else done()
                },
            }))
            const directory = {
                isFile: false,
                name: folderName,
                createReader() {
                    let done = false
                    return { readEntries(callback: (batchEntries: typeof entries) => void) {
                        callback(done ? [] : (done = true, entries))
                    } }
                },
            }
            const event = new Event('drop', { bubbles: true, cancelable: true })
            Object.defineProperty(event, 'dataTransfer', { value: {
                items: [{ webkitGetAsEntry: () => directory }],
            } })
            root.dispatchEvent(event)
        }, folderName)

        await expect.poll(() => page.evaluate(() => typeof (window as any).finishDrop)).toBe('function')
        await page.clock.runFor(1_000)
        const uploadDialog = page.locator('#upload-dialog')
        const send = uploadDialog.locator('button.upload-send')
        const clear = uploadDialog.locator('button').filter({ hasText: /^Clear$/ })
        const scanDialog = page.getByRole('dialog').filter({ hasText: 'Scanning files: 1' })
        await expect(scanDialog).toBeVisible()
        await expect.poll(async () => {
            const box = await scanDialog.boundingBox()
            const viewport = page.viewportSize()
            return box && viewport && box.x >= 0 && box.x + box.width <= viewport.width
        }).toBe(true)
        await expect(page.getByText(/1 file, .*ready to upload/)).toBeVisible()
        const stagedFiles = page.locator('.upload-list')
        await expect(stagedFiles.getByText(`${folderName}/first.txt`, { exact: true })).toBeVisible()
        await expect(stagedFiles.getByText(`${folderName}/second.txt`, { exact: true })).toHaveCount(0)
        await expect(send).toBeDisabled()
        await expect(clear).toBeDisabled()
        await page.keyboard.press('Escape')
        await expect(uploadDialog).toBeVisible()
        expect(putRequests).toBe(0)
        await scanDialog.evaluate(target => {
            const event = new Event('drop', { bubbles: true, cancelable: true })
            Object.defineProperty(event, 'dataTransfer', { value: { items: [{
                webkitGetAsEntry: () => ({
                    isFile: true,
                    file() { (window as any).secondDropStarted = true },
                }),
            }] } })
            target.dispatchEvent(event)
        })
        expect(await page.evaluate(() => (window as any).secondDropStarted)).toBeUndefined()

        await page.evaluate(() => (window as any).finishDrop())
        await expect(page.getByText(/Scanning files:/)).toHaveCount(0)
        await page.clock.resume()
        await expect(page.getByText(/2 files, .*ready to upload/)).toBeVisible()
        await expect(stagedFiles.getByText(`${folderName}/second.txt`, { exact: true })).toHaveCount(0)
        const uploadUrl = page.url()
        await stagedFiles.getByRole('button', { name: '1 more item(s)' }).click()
        await expect(stagedFiles.getByText(`${folderName}/second.txt`, { exact: true })).toBeVisible()
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        await expect(uploadDialog).toBeVisible()
        expect(page.url()).toBe(uploadUrl)
        expect(putRequests).toBe(0)
        await expect(send).toBeEnabled()
        await send.click()
        await expect.poll(() => putRequests).toBe(2)
        await uploadDialog.getByRole('button', { name: 'Close' }).click()
        await page.getByRole('link', { name: `${folderName}, Folder` }).click()
        await expect(page.getByRole('link', { name: 'first.txt' })).toBeVisible()
        await expect(page.getByRole('link', { name: 'second.txt' })).toBeVisible()
    }
    finally {
        fs.rmSync(folderPath, { recursive: true, force: true })
    }
})

test('failed folder entry releases the upload scan lock', async ({ page }) => {
    await loginAndOpenUpload(page)

    await page.locator('#root > div').evaluate(root => {
        const entries = [{
            isFile: true,
            file(_callback: (file: File) => void, onError: (error: DOMException) => void) {
                onError(new DOMException('File became unavailable'))
            },
        }, {
            isFile: true,
            file(callback: (file: File) => void) {
                (window as any).finishRemainingDrop = () => callback(new File(['test'], 'remaining.txt'))
            },
        }]
        const directory = {
            isFile: false,
            name: 'nested',
            createReader() {
                let done = false
                return { readEntries(callback: (batchEntries: typeof entries) => void) {
                    callback(done ? [] : (done = true, entries))
                } }
            },
        }
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: {
            items: [{ webkitGetAsEntry: () => directory }],
        } })
        root.dispatchEvent(event)
    })

    await expect.poll(() => page.evaluate(() => typeof (window as any).finishRemainingDrop)).toBe('function')
    await expect(page.getByText(/Scanning files:/)).toBeVisible()
    await page.evaluate(() => (window as any).finishRemainingDrop())
    await expect(page.getByText(/Scanning files:/)).toHaveCount(0, { timeout: 1_000 })
    await expect(page.getByText(/1 file, .*ready to upload/)).toBeVisible()
    await expect(page.locator('#upload-dialog')).toBeVisible()
})

test('non-file drop does not break the next upload scan lock', async ({ page }) => {
    await loginAndOpenUpload(page)

    const root = page.locator('#root > div')
    await root.evaluate(async target => {
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: {
            types: ['text/plain'],
            items: [{ webkitGetAsEntry: () => null }],
        } })
        target.dispatchEvent(event)
        await new Promise(requestAnimationFrame)
    })
    await root.evaluate(target => {
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: { items: [{
            webkitGetAsEntry: () => ({
                isFile: true,
                file(callback: (file: File) => void) {
                    (window as any).finishValidDrop = () => callback(new File(['test'], 'valid.txt'))
                },
            }),
        }] } })
        target.dispatchEvent(event)
    })

    await expect(page.getByText('Scanning files: 0')).toBeVisible()
    await page.evaluate(() => (window as any).finishValidDrop())
    await expect(page.getByText(/Scanning files:/)).toHaveCount(0)
    await expect(page.getByText(/1 file, .*ready to upload/)).toBeVisible()
})

test('dropped folder keeps its upload policy while batching updates', async ({ page }) => {
    await page.route('**/*', route => route.request().method() === 'PUT'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
        : route.continue())
    await gotoFrontend(page)
    await page.getByRole('button', { name: 'Login' }).click()
    await page.getByRole('textbox', { name: 'Username' }).fill(username)
    await page.getByRole('textbox', { name: 'Password' }).fill(password)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('link', { name: 'for-admins, Folder' }).click()
    await page.getByRole('link', { name: 'upload, Folder' }).click()
    await expect(page.getByRole('button', { name: 'Upload' })).toBeEnabled()

    await page.evaluate(() => (window as any).HFS.state.uploadOnExisting = 'overwrite')
    await page.clock.install()
    const uploadRequest = page.waitForRequest(request => request.method() === 'PUT')
    await page.locator('#root > div').evaluate(root => {
        const entries = ['first.txt', 'second.txt'].map((name, i) => ({
            isFile: true,
            file(callback: (file: File) => void) {
                if (i) return
                callback(new File(['test'], name))
            },
        }))
        const directory = {
            isFile: false,
            name: 'nested',
            createReader() {
                let done = false
                return { readEntries(callback: (batchEntries: typeof entries) => void) {
                    callback(done ? [] : (done = true, entries))
                } }
            },
        }
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: {
            items: [{ webkitGetAsEntry: () => directory }],
        } })
        root.dispatchEvent(event)
    })
    await page.evaluate(() => (window as any).HFS.state.uploadOnExisting = 'skip')
    await page.clock.runFor(1_000)

    expect(new URL((await uploadRequest).url()).searchParams.get('existing')).toBe('overwrite')
})

test('dropped folder encodes its destination when uploaded immediately', async ({ page }) => {
    const pageErrors: Error[] = []
    page.on('pageerror', error => pageErrors.push(error))
    await page.route('**/*', route => route.request().method() === 'PUT'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
        : route.continue())
    await gotoFrontend(page)
    await page.getByRole('button', { name: 'Login' }).click()
    await page.getByRole('textbox', { name: 'Username' }).fill(username)
    await page.getByRole('textbox', { name: 'Password' }).fill(password)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('link', { name: 'for-admins, Folder' }).click()
    await page.getByRole('link', { name: 'upload, Folder' }).click()
    await expect(page.getByRole('button', { name: 'Upload' })).toBeEnabled()

    const uploadRequest = page.waitForRequest(request => request.method() === 'PUT')
    await page.locator('#root > div').evaluate(root => {
        const file = new File(['test'], 'file.txt')
        const entry = {
            isFile: true,
            file(callback: (file: File) => void) {
                callback(file)
            },
        }
        const directory = {
            isFile: false,
            name: 'unsafe #?%',
            createReader() {
                let done = false
                return { readEntries(callback: (entries: typeof entry[]) => void) {
                    const entries = done ? [] : [entry]
                    done = true
                    callback(entries)
                } }
            },
        }
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', {
            value: { items: [{ webkitGetAsEntry: () => directory }] },
        })
        root.dispatchEvent(event)
    })

    expect(new URL((await uploadRequest).url()).pathname)
        .toBe('/for-admins/upload/unsafe%20%23%3F%25/file.txt')
    expect(pageErrors).toEqual([])
})

test('upload1', async ({ page, context, browserName }, testInfo) => {
    test.skip(browserName !== 'chromium', "Upload throttling requires Chromium CDP")
    const uploadName = 'uploaded-' + randomUUID()
    const fileToUpload = { name: 'upload-test.bin', mimeType: 'application/octet-stream', buffer: randomBytes(256_000) }
    const destination = 'tests/tmp/' + uploadName
    const partial = 'tests/tmp/' + UPLOAD_TEMP_PREFIX + uploadName
    // keep the page available to failure diagnostics until Playwright tears down the context
    context.once('close', () => {
        for (const path of [destination, partial]) fs.rmSync(path, { force: true })
    })
    const diagnostics = await startUpload1Diagnostics(page)
    try {
        await gotoFrontend(page)
        await page.getByRole('button', { name: 'Login' }).click()
        await page.getByRole('textbox', { name: 'Username' }).fill(username)
        await page.getByRole('textbox', { name: 'Password' }).fill(password)
        await page.getByRole('button', { name: 'Continue' }).click()
        await page.locator('div').filter({ hasText: 'Logged in' }).nth(3).click()

        await page.getByRole('link', { name: 'for-admins, Folder' }).click()
        await page.getByRole('link', { name: 'upload, Folder' }).click()

        await page.getByRole('button', { name: 'Options' }).click()
        const pageAdminPromise = page.waitForEvent('popup')
        await page.getByRole('button', { name: 'Admin-panel' }).click()
        const pageAdmin = await pageAdminPromise
        diagnostics.trackPage(pageAdmin, 'admin')
        await pageAdmin.goto(ADMIN_URL + '#/monitoring'); // cross-device way of changing page
        await page.locator('div').filter({ hasText: 'xOptionsAdmin-panelSort by:' }).nth(2).click()
        await page.getByRole('button', { name: 'Close' }).click()
        await page.getByRole('button', { name: 'Upload' }).click()
        const fileChooserPromise = page.waitForEvent('filechooser')
        await page.getByRole('button', { name: 'Pick files' }).click()
        const fileChooser = await fileChooserPromise
        await fileChooser.setFiles(fileToUpload)
        // can't do without cdp to slow down the upload. I tried using route.continue, but i can't send half-body keeping the full content-length, and i also cannot pass a stream (to throttle)
        const cdpSession = await context.newCDPSession(page)
        await cdpSession.send('Network.emulateNetworkConditions', NETWORK_PRESETS.Regular2G)
        await openUploadRename(page)
        const renameDialog = page.locator('.dialog-prompt')
        const renameInput = renameDialog.getByRole('textbox')
        await expect(renameInput).toHaveValue(fileToUpload.name) // promptDialog initializes the field value in useEffect, so we wait for that init to avoid our fill being overwritten
        await renameInput.fill(uploadName)
        await renameDialog.getByRole('button', { name: 'Continue' }).click()
        await expect(page.locator('.upload-list').getByText(uploadName, { exact: true })).toBeVisible() // rename was effective
        // we send the upload, slowly, so that we can interrupt it in the admin-panel to test the upload resume
        await page.getByRole('button', { name: 'Send' }).click()
        const uploadCells = pageAdmin.locator('.MuiDataGrid-cell')
            .filter({ hasText: uploadName })
            .filter({ hasText: '/for-admins/upload' })
        await expect(uploadCells.first()).toBeVisible()
        // during upload resume, monitoring can briefly show two rows for the same path
        await uploadCells.last().click()
        // a disconnect before the server writes any bytes can only exercise a restart from zero
        await expect.poll(() => fs.statSync(partial, { throwIfNoEntry: false })?.size || 0).toBeGreaterThan(0)
        const [resumed] = await Promise.all([
            page.waitForRequest(req => {
                const url = new URL(req.url())
                const offset = parseInt(url.searchParams.get('resume') || '0')
                return req.method() === 'PUT' && url.pathname === '/for-admins/upload/' + uploadName
                    && !url.searchParams.has('simulating') && offset > 0 && offset < fileToUpload.buffer.length
            }),
            clickIconBtn('Disconnect', pageAdmin),
        ])
        await cdpSession.send('Network.emulateNetworkConditions', NETWORK_PRESETS.NoThrottle)
        expect((await resumed.response())?.status()).toBe(200)
        await clickIconBtn('Close', pageAdmin)
        await pageAdmin.close()
        await page.getByText('Copy links').click()
        await page.getByText('Operation successful').click()
        await page.getByRole('button', { name: 'Close' }).click()
        expect(fs.readFileSync(destination).equals(fileToUpload.buffer)).toBe(true)
    }
    catch (err) {
        await diagnostics.attach(testInfo)
        throw err
    }
})

async function openUploadRename(page: Page) {
    const editButton = page.getByRole('button', { name: 'Edit' })
    if (await editButton.isVisible())
        return editButton.click()
    await page.locator('.upload-list').getByRole('button', { name: 'Menu' }).click()
    await page.getByRole('link', { name: 'Rename' }).click()
}

const MAX_DIAGNOSTIC_LINES = 300

async function startUpload1Diagnostics(page: Page) {
    const lines: string[] = []
    const started = Date.now()
    addLine('diagnostics started')
    await page.exposeBinding('__upload1Diag', (_source, entry: Record<string, unknown>) => {
        addLine(`xhr ${formatEntry(entry)}`)
    })
    await page.addInitScript(() => {
        const originalOpen = XMLHttpRequest.prototype.open
        const originalSend = XMLHttpRequest.prototype.send
        XMLHttpRequest.prototype.open = function(method: string, url: string | URL, ...args: any[]) {
            ;(this as any).__upload1DiagRequest = { method: String(method), url: String(url) }
            return Reflect.apply(originalOpen, this, [method, url, ...args])
        }
        XMLHttpRequest.prototype.send = function(...args: any[]) {
            const req = (this as any).__upload1DiagRequest
            if (req?.method === 'PUT' && req.url.includes('/for-admins/upload/')) {
                const log = (event: string, progress?: ProgressEvent) => {
                    // record XHR state before Playwright closes the browser
                    Promise.resolve((window as any).__upload1Diag?.({
                        event,
                        readyState: this.readyState,
                        status: this.status,
                        url: req.url,
                        loaded: progress?.loaded,
                        total: progress?.lengthComputable ? progress.total : undefined,
                    })).catch(() => {})
                }
                for (const event of ['loadstart', 'abort', 'error', 'timeout', 'loadend'] as const)
                    this.addEventListener(event, e => log(event, e))
                this.upload.addEventListener('progress', e => log('upload-progress', e))
                this.addEventListener('readystatechange', () => log('readystatechange'))
            }
            return Reflect.apply(originalSend, this, args)
        }
    })
    trackPage(page, 'main')
    return { attach, trackPage }

    function trackPage(trackedPage: Page, label: string) {
        trackedPage.on('console', msg => addLine(`console:${label} ${formatConsole(msg)}`))
        trackedPage.on('requestfailed', request => addLine(`requestfailed:${label} ${formatRequest(request)} ${request.failure()?.errorText ?? ''}`))
        trackedPage.on('response', response => {
            if (isUploadResponse(response))
                addLine(`response:${label} ${response.status()} ${response.request().method()} ${response.url()}`)
        })
    }

    async function attach(testInfo: TestInfo) {
        await testInfo.attach('upload1-diagnostics', {
            body: lines.join('\n') + '\n',
            contentType: 'text/plain',
        })
    }

    function addLine(text: string) {
        const offset = `${Date.now() - started}ms`.padStart(7)
        lines.push(`${offset} ${text}`)
        if (lines.length > MAX_DIAGNOSTIC_LINES)
            lines.splice(0, lines.length - MAX_DIAGNOSTIC_LINES)
    }

    function formatConsole(msg: ConsoleMessage) {
        return `${msg.type()} ${msg.text()}`
    }

    function formatRequest(request: Request) {
        return `${request.method()} ${request.url()}`
    }

    function isUploadResponse(response: Response) {
        const request = response.request()
        return request.method() === 'PUT' && response.url().includes('/for-admins/upload/')
    }

    function formatEntry(entry: Record<string, unknown>) {
        return Object.entries(entry)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(' ')
    }

}

const NETWORK_PRESETS = {
    Offline: {
        offline: true,
        downloadThroughput: 0,
        uploadThroughput: 0,
        latency: 0,
        connectionType: 'none',
    },
    NoThrottle: {
        offline: false,
        downloadThroughput: -1,
        uploadThroughput: -1,
        latency: 0,
    },
    Regular2G: {
        offline: false,
        downloadThroughput: (250 * 1024) / 8,
        uploadThroughput: (120 * 1024) / 8,
        latency: 300,
        connectionType: 'cellular2g',
    },
} as const

// some interactions, no screenshots
test('admin2', async ({ page, browserName }) => {
    test.slow(browserName === 'firefox', 'this long interaction flow needs more time in Firefox')
    const isPhone = await loginAdmin(page)

    await clickAdminMenu(page, 'Accounts')
    await expect(page.getByText('admins', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Add' }).click()
    await page.getByRole('menuitem', { name: 'user' }).click()
    const usernameField = page.getByRole('textbox', { name: 'Username' })
    const passwordField = page.getByRole('textbox', { name: 'Password', exact: true })
    await usernameField.fill('admin2-temp-user')
    await passwordField.fill('admin2-temp-pass')
    await page.getByRole('textbox', { name: 'Repeat password' }).fill('admin2-temp-pass')
    await expect(usernameField).toHaveValue('admin2-temp-user')
    const adminAccess = page.getByRole('switch', { name: 'Admin-panel access' })
    await adminAccess.check()
    await expect(adminAccess).toBeChecked()
    await page.getByRole('textbox', { name: 'Notes' }).fill('admin2 expanded interactions')
    if (isPhone)
        await clickIconBtn('Close', page)

    await clickAdminMenu(page, 'Options')
    await expect(page.getByText('Correctly working on port')).toBeVisible()
    const firstOptionsTab = page.getByRole('tab').first()
    await expect(firstOptionsTab).toHaveAttribute('aria-selected', 'true')
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(firstOptionsTab).toBeInViewport()
    await page.getByRole('tab', { name: 'Front-end' }).click()
    await expect(page).toHaveURL(/#\/options\/frontend$/)
    await page.getByRole('spinbutton', { name: 'Auto-play seconds delay' }).fill('0')
    await page.getByRole('tab', { name: 'Uploads' }).click()
    await expect(page).toHaveURL(/#\/options\/uploads$/)
    await expect(page.getByRole('switch', { name: 'Require approval for uploaded HTML/XML/SVG' })).toBeChecked()
    await expect(page.getByText('Prevents running scripts on your website')).toBeVisible()
    await page.locator('button.saveBtn').click()
    await expect(page.getByText('Please review errors')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tab', { name: 'Front-end' })).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#\/options\/frontend$/)
    await page.getByRole('button', { name: 'Reload' }).click()
    await firstOptionsTab.click()
    const blockedRow = page.getByRole('row', { name: /^Blocked/ })
    await blockedRow.getByRole('button', { name: /Add/ }).press('Enter')
    const addDialog = page.getByRole('dialog', { name: /Add/ })
    await expect(addDialog).toBeVisible()
    await addDialog.getByRole('textbox', { name: 'Blocked IP' }).fill('5.6.7.8')
    if (!isPhone) {
        // This field uses a masked input: selecting from picker is more reliable than typing.
        await addDialog.getByRole('button', { name: 'Choose date' }).click()
        const picker = page.getByRole('dialog', { name: 'Expire' })
        // desktop calendars render hidden fillers and disabled days as gridcells too, so click a real enabled day button
        await picker.locator('button[role="gridcell"]:not([disabled]):not([aria-disabled="true"])').first().click()
        await page.keyboard.press('Escape')
    }
    await addDialog.getByRole('button').last().click()
    await expect(addDialog).not.toBeVisible()
    await expect(page.getByRole('heading', { name: 'Options', exact: true })).toBeVisible() // still on the same page
    await expect(page.getByText('5.6.7.8')).toBeVisible()
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect(page.getByText('5.6.7.8')).not.toBeVisible()

    await clickAdminMenu(page, 'Logs')
    await expect(page.getByRole('tab', { name: 'Served', exact: true })).toBeVisible()
    const logTabs = page.getByRole('tab')
    await logTabs.nth(1).click()
    await logTabs.nth(2).click()
    await logTabs.nth(3).click()
    await logTabs.nth(4).click()
    await logTabs.nth(0).click()
    const pauseBtn = page.getByLabel('Pause').getByRole('button')
    await expect(pauseBtn).toHaveAttribute('aria-pressed', 'true')
    await pauseBtn.click()
    await expect(pauseBtn).toHaveAttribute('aria-pressed', 'false')
    await pauseBtn.click()
    await expect(pauseBtn).toHaveAttribute('aria-pressed', 'true')
    const showApisBtn = page.getByRole('button', { name: 'Show APIs' })
    await expect(showApisBtn).toHaveAttribute('aria-pressed', 'true')
    await showApisBtn.click()
    await expect(showApisBtn).toHaveAttribute('aria-pressed', 'false')
    await showApisBtn.click()
    await expect(showApisBtn).toHaveAttribute('aria-pressed', 'true')
    await clickIconBtn('Options', page)
    if (!isPhone) {
        const logsDialog = page.getByRole('dialog', { name: /Log options/ })
        const logApisToggle = logsDialog.getByRole('switch', { name: 'Log API requests' })
        await expect(logApisToggle).toBeChecked()
        await logApisToggle.click()
        await expect(logApisToggle).not.toBeChecked()
        await logApisToggle.click()
        await expect(logApisToggle).toBeChecked()
    }
    await clickIconBtn('Close', page)

    await clickAdminMenu(page, 'Plugins')
    await expect(page.getByText('antibrute')).toBeVisible()
    const pluginTabs = page.getByRole('tab')
    await pluginTabs.nth(0).click()
    // plugin state is shared by all browser projects, so mutate it from one project to avoid cross-browser races
    if (!isPhone && browserName === 'chromium') {
        const downloadCounterRow = page.getByRole('row', { name: /download-counter/ })
        const startDownloadCounter = downloadCounterRow.getByRole('button', { name: 'Start download-counter' })
        const stopDownloadCounter = downloadCounterRow.getByRole('button', { name: 'Stop download-counter' })
        // keep the test independent from whatever state a previous run left this plugin in
        const wasRunning = await stopDownloadCounter.isVisible()
        if (!wasRunning)
            await startDownloadCounter.click()
        await downloadCounterRow.getByRole('button', { name: 'Options' }).click()
        const whereField = page.getByRole('combobox', { name: 'Where to display counter' })
        await whereField.click()
        await page.getByRole('option', { name: 'list', exact: true }).click()
        const pluginOptionsDialog = page.getByRole('dialog')
        const pluginSaveBtn = pluginOptionsDialog.locator('button:has-text("Save")').first()
        await expect(pluginSaveBtn).toBeEnabled()
        await clickIconBtn('Close', page)
        if (!wasRunning)
            await stopDownloadCounter.click()
    }
    await pluginTabs.nth(1).click() // get more
    await page.getByRole('textbox', { name: 'Search text' }).fill('download')

    await clickAdminMenu(page, 'Custom HTML')
    const section = page.getByRole('combobox', { name: /^Section(?: |$)/ })
    await expect(section).toBeVisible()
    await section.click()
    await page.getByRole('option', { name: 'Style', exact: true }).click()

    await clickAdminMenu(page, 'Internet')
    await expect(page.getByText('Server')).toBeVisible()

    await clickAdminMenu(page, 'Logout')
})
