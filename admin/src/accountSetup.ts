import { createElement as h, useState } from 'react'
import { Form } from '@hfs/mui-grid-form'
import { t } from './i18n'
import { ApiError, apiCall } from './api'
import { apiNewPassword, HTTP_CONFLICT } from './misc'
import { alertDialog, newDialog } from './dialog'
import type apiAccounts from '../../src/api.accounts'

export async function requireAdminLogin() {
    const { list } = await apiCall<typeof apiAccounts.get_admins>('get_admins')
    if (!list.length && !await createAdminAccount()) return
    await apiCall('set_config', { values: { localhost_admin: false } })
    window.location.reload()
}

function createAdminAccount() {
    return new Promise<boolean | undefined>(resolve => {
        const { close } = newDialog({
            title: t`First create at least one admin account`,
            onClose: resolve,
            Content() {
                const [values, setValues] = useState({ username: '', password: '', password2: '' })
                const [takenUsername, setTakenUsername] = useState<string>()
                return h(Form, {
                    values,
                    set(value, key) { setValues(values => ({ ...values, [key]: value })) },
                    fields: [
                        { k: 'username', label: t`Username`, autoComplete: 'off', autoFocus: true, required: true, typing: true,
                            error: values.username === takenUsername && t`already used` },
                        { k: 'password', label: t`Password`, type: 'password', autoComplete: 'new-password', required: true },
                        { k: 'password2', label: t`Repeat password`, type: 'password', autoComplete: 'new-password',
                            getError: value => value !== values.password && t`Enter same password` },
                    ],
                    onError: alertDialog,
                    saveOnEnter: true,
                    save: {
                        children: t`Save`,
                        'aria-label': t`Save`,
                        async onClick() {
                            try { await addAccount({ username: values.username, admin: true }, values.password) }
                            catch (error) {
                                if (!(error instanceof ApiError) || error.code !== HTTP_CONFLICT) throw error
                                setTakenUsername(values.username)
                                return
                            }
                            close(true)
                        },
                    },
                })
            },
        })
    })
}

export async function addAccount(account: { username: string } & Record<string, unknown>, password: string) {
    const { username } = await apiCall<typeof apiAccounts.add_account>('add_account', account)
    if (password)
        try { await apiNewPassword(username, password) }
        catch (error) {
            // let the user retry with the same username if password setup fails
            await apiCall('del_account', { username }).catch(() => {})
            throw error
        }
    return username
}
