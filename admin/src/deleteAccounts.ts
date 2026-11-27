import { apiCall } from './api'
import { alertDialog, confirmDialog } from './dialog'
import { t } from './i18n'
import type apiAccounts from '../../src/api.accounts'

export async function deleteAccounts(username: string | string[], reload: () => void) {
    const references = await apiCall<typeof apiAccounts.get_account_references>('get_account_references', { username })
    let cleanupReferences = false
    if (references.vfs || references.uploader || references.plugins?.length) {
        const choice = await confirmDialog(t`Remove references to the accounts being deleted?`)
        if (choice === undefined) return
        cleanupReferences = choice
    }
    const { errors } = await apiCall<typeof apiAccounts.del_account>('del_account', { username, cleanupReferences })
    reload()
    if (errors) {
        const failed = Object.keys(errors)
        await alertDialog(t('items_delete_failed', { n: failed.length, list: failed.join(', ') }), 'error')
    }
}
