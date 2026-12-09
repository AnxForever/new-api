/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { addOfficialAccount, updateOfficialAccount } from './api'
import {
  OFFICIAL_ACCOUNT_STATE_LABELS,
  type OfficialAccount,
  type OfficialAccountState,
} from './types'

const NEW_ACCOUNT_STATES: OfficialAccountState[] = ['spare', 'active']
const ALL_STATES = Object.keys(
  OFFICIAL_ACCOUNT_STATE_LABELS
) as OfficialAccountState[]

function dateInputValue(seconds: number | null | undefined): string {
  if (!seconds) return ''
  const date = new Date(seconds * 1000)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

type OfficialAccountDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The account to edit; adding a new one when absent. */
  account?: OfficialAccount
  onSaved: () => void
}

/**
 * Adds a bought account or changes one already in the registry. The key is
 * only typed here and sent once; the adapter never returns it.
 */
export function OfficialAccountDialog(props: OfficialAccountDialogProps) {
  const { t } = useTranslation()
  const editing = props.account !== undefined
  const [key, setKey] = useState('')
  const [label, setLabel] = useState(props.account?.label ?? '')
  const [note, setNote] = useState(props.account?.note ?? '')
  const [expires, setExpires] = useState(dateInputValue(props.account?.expires))
  const [state, setState] = useState<OfficialAccountState>(
    props.account?.state ?? 'spare'
  )
  const states = editing ? ALL_STATES : NEW_ACCOUNT_STATES
  const stateItems = states.map((value) => ({
    value,
    label: t(OFFICIAL_ACCOUNT_STATE_LABELS[value]),
  }))

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        label: label.trim(),
        state,
        ...(expires ? { expires } : {}),
      }
      if (props.account) {
        await updateOfficialAccount(props.account.key_id, {
          ...input,
          note: note.trim(),
        })
        return
      }
      await addOfficialAccount({ ...input, key: key.trim() })
    },
    onSuccess: () => {
      setKey('')
      toast.success(editing ? t('Account updated') : t('Account added'))
      props.onOpenChange(false)
      props.onSaved()
    },
  })

  const canSave = editing || key.trim().length > 0

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={editing ? t('Edit account') : t('Add an account')}
      description={
        editing
          ? t('Account {{id}}', { id: props.account?.key_id })
          : t(
              'The key is checked with the provider, saved on the adapter and never shown again.'
            )
      }
      contentClassName='sm:max-w-md'
      footer={
        <Button
          disabled={!canSave || save.isPending}
          onClick={() => save.mutate()}
        >
          {t('Save')}
        </Button>
      }
    >
      <form
        className='space-y-4'
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave) save.mutate()
        }}
      >
        {editing ? null : (
          <div className='space-y-1.5'>
            <Label htmlFor='official-account-key'>{t('API key')}</Label>
            <Input
              id='official-account-key'
              type='password'
              autoComplete='off'
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          </div>
        )}
        <div className='space-y-1.5'>
          <Label htmlFor='official-account-label'>{t('Label')}</Label>
          <Input
            id='official-account-label'
            maxLength={64}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='official-account-expires'>{t('Ends on')}</Label>
          <Input
            id='official-account-expires'
            type='date'
            value={expires}
            onChange={(event) => setExpires(event.target.value)}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='official-account-state'>{t('State')}</Label>
          <Select
            value={state}
            onValueChange={(value) => {
              if (value) setState(value as OfficialAccountState)
            }}
            items={stateItems}
          >
            <SelectTrigger id='official-account-state' className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {stateItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {editing ? (
          <div className='space-y-1.5'>
            <Label htmlFor='official-account-note'>{t('Note')}</Label>
            <Input
              id='official-account-note'
              maxLength={200}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}
