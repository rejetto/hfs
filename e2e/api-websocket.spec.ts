import { expect, test, WebSocketRoute } from '@playwright/test'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { FRONTEND_URL, gotoFrontend } from './common'

test('eight notification subscriptions leave HTTP requests usable', async ({ page }) => {
    await gotoFrontend(page)
    await page.waitForFunction(() => typeof HFS.getNotifications === 'function')
    const channels: string[] = []
    page.on('websocket', socket => {
        if (socket.url().includes('get_notifications')) channels.push(socket.url())
    })
    const count = await page.evaluate(async () => {
        const sources = await Promise.all(Array.from({ length: 8 }, (_, i) => HFS.getNotifications('ws-test-' + i, () => {})))
        const response = await fetch('/~/api/get_file_list')
        const { list } = await response.json()
        for (const source of sources) source.close()
        return list.length
    })
    expect(channels).toHaveLength(8)
    expect(count).toBeGreaterThan(0)
})

test('notification abstractions reconnect after interruption and stop after explicit close', async ({ page }) => {
    const routes: WebSocketRoute[] = []
    await page.routeWebSocket(/get_notifications/, route => {
        routes.push(route)
        route.send(JSON.stringify([['probe', routes.length]]))
    })
    await gotoFrontend(page)
    await page.waitForFunction(() => typeof HFS.getNotifications === 'function')
    await page.evaluate(async () => {
        Object.assign(window, { received: [] })
        const source = await HFS.getNotifications('reconnect-probe', (_name: string, data: unknown) => (window as any).received.push(data))
        const received = (window as any).received
        const removed = () => received.push('removed')
        source.addEventListener('open', removed)
        source.removeEventListener('open', removed)
        source.addEventListener('open', () => received.push('open'))
        Object.assign(window, { notificationSource: source })
    })
    await expect.poll(() => page.evaluate(() => (window as any).received)).toEqual([1])
    routes[0].close({ code: 1012 })
    await expect.poll(() => page.evaluate(() => (window as any).received)).toEqual([1, 'open', 2])
    await page.evaluate(() => (window as any).notificationSource.close())
    await page.waitForTimeout(1200)
    expect(routes).toHaveLength(2)
})

test('folder listing falls back to SSE when a proxy rejects WebSocket upgrades', async ({ page }) => {
    let rejected = 0, streams = 0
    const proxy = createServer((req, res) => {
        if (req.url?.startsWith('/~/api/get_file_list?') && req.headers.accept === 'text/event-stream') streams++
        const upstream = request(FRONTEND_URL, { path: req.url, method: req.method, headers: req.headers }, response => {
            res.writeHead(response.statusCode!, response.headers)
            response.pipe(res)
        })
        upstream.on('error', () => res.destroy())
        res.on('close', () => upstream.destroy())
        req.pipe(upstream)
    })
    proxy.on('upgrade', (req, socket) => {
        if (req.url?.startsWith('/~/api/get_file_list?')) rejected++
        socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n')
    })
    await new Promise<void>(resolve => proxy.listen(0, '::1', resolve))
    try {
        await page.goto(`http://[::1]:${(proxy.address() as AddressInfo).port}/f1/f2/`)
        await expect(page.getByRole('link', { name: 'alfa.txt', exact: true })).toBeVisible()
        await page.waitForFunction(() => !HFS.state.loading)
        expect(await page.evaluate(() => HFS.state.error)).toBeFalsy()
        expect(rejected).toBe(1)
        expect(streams).toBe(1)
    }
    finally {
        proxy.closeAllConnections()
        proxy.close()
    }
})
