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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { CopyButton } from '@/components/copy-button'
import { SideDrawerSection } from '@/components/drawer-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { getCurrencyLabel } from '@/lib/currency'
import {
  formatQuota,
  parseQuotaFromDollars,
  quotaUnitsToDollars,
} from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'

import {
  deleteVoiceEntitlement,
  getVoiceEntitlement,
  type VoiceEntitlement,
  upsertVoiceEntitlement,
} from '../voice-entitlement'

function toLocalInput(timestamp: number): string {
  if (timestamp <= 0) return ''
  const date = new Date(timestamp * 1000)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

function fromLocalInput(value: string): number {
  if (!value) return 0
  return Math.floor(new Date(value).getTime() / 1000)
}

function EntitlementFields(props: {
  userId: number
  initial: VoiceEntitlement | null
}) {
  const { t } = useTranslation()
  const currencyLabel = getCurrencyLabel()
  const queryClient = useQueryClient()
  const [enabled, setEnabled] = useState(Boolean(props.initial?.enabled))
  const [quotaDollars, setQuotaDollars] = useState(
    props.initial ? quotaUnitsToDollars(props.initial.quota_limit) : 0
  )
  const [cloneSlots, setCloneSlots] = useState(
    props.initial?.clone_slot_limit ?? 1
  )
  const [expiresAt, setExpiresAt] = useState(
    toLocalInput(props.initial?.expires_at ?? 0)
  )
  const [tokenKey, setTokenKey] = useState(props.initial?.token_key ?? '')
  const [saved, setSaved] = useState(props.initial)

  const save = useMutation({
    mutationFn: async () => {
      if (!enabled) {
        if (saved) await deleteVoiceEntitlement(props.userId)
        return null
      }
      return upsertVoiceEntitlement(props.userId, {
        quota_limit: parseQuotaFromDollars(quotaDollars),
        clone_slot_limit: cloneSlots,
        expires_at: fromLocalInput(expiresAt),
      })
    },
    onSuccess: (data) => {
      if (data) {
        setSaved(data)
        if (data.token_key) setTokenKey(data.token_key)
      } else {
        setSaved(null)
        setTokenKey('')
      }
      void queryClient.invalidateQueries({
        queryKey: ['voice-entitlement', props.userId],
      })
      toast.success(t('11labs permission saved'))
    },
    onError: (error) => handleServerError(error, t('Save failed')),
  })

  const quotaLimit = parseQuotaFromDollars(quotaDollars)

  return (
    <SideDrawerSection>
      <div className='flex items-center justify-between gap-3'>
        <div>
          <h3 className='text-sm font-medium'>{t('11labs permission')}</h3>
          <p className='text-muted-foreground text-xs'>
            {t(
              'Grant this account private ElevenLabs access, a usage quota, and clone slots.'
            )}
          </p>
        </div>
        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={t('Enable 11labs access')}
        />
      </div>

      {enabled ? (
        <div className='mt-3 grid gap-3 sm:grid-cols-2'>
          <div className='space-y-1.5'>
            <Label htmlFor='elevenlabs-quota'>
              {t('Usage quota ({{currency}})', { currency: currencyLabel })}
            </Label>
            <Input
              id='elevenlabs-quota'
              type='number'
              min='0'
              step='0.01'
              value={quotaDollars}
              onChange={(event) => setQuotaDollars(Number(event.target.value))}
            />
            <p className='text-muted-foreground text-xs'>
              {formatQuota(quotaLimit)}
            </p>
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='elevenlabs-clone-slots'>{t('Clone slots')}</Label>
            <Input
              id='elevenlabs-clone-slots'
              type='number'
              min='1'
              max='30'
              value={cloneSlots}
              onChange={(event) => setCloneSlots(Number(event.target.value))}
            />
          </div>
          <div className='space-y-1.5 sm:col-span-2'>
            <Label htmlFor='elevenlabs-expiry'>{t('Expiry')}</Label>
            <Input
              id='elevenlabs-expiry'
              type='datetime-local'
              value={expiresAt}
              onChange={(event) => setExpiresAt(event.target.value)}
            />
            <p className='text-muted-foreground text-xs'>
              {t('Leave empty for no expiry.')}
            </p>
          </div>
        </div>
      ) : null}

      {saved?.enabled ? (
        <div className='mt-3 space-y-2 rounded-md border p-3 text-xs'>
          <p>
            {t('Quota remaining')}: {formatQuota(saved.quota_remaining)} /{' '}
            {formatQuota(saved.quota_limit)}
          </p>
          <p>
            {t('Clone slots used')}: {saved.clone_slots_used} /{' '}
            {saved.clone_slot_limit}
          </p>
          {tokenKey ? (
            <div className='flex items-center gap-2'>
              <Input readOnly value={tokenKey} className='font-mono' />
              <CopyButton value={tokenKey} variant='outline' />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className='mt-3 flex justify-end'>
        <Button
          type='button'
          onClick={() => save.mutate()}
          disabled={save.isPending}
        >
          {save.isPending ? t('Saving...') : t('Save')}
        </Button>
      </div>
    </SideDrawerSection>
  )
}

export function UserVoiceEntitlementForm(props: { userId: number }) {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: ['voice-entitlement', props.userId],
    queryFn: () => getVoiceEntitlement(props.userId),
    enabled: props.userId > 0,
    staleTime: 0,
    meta: { errorToast: false },
  })

  if (query.isLoading) {
    return (
      <SideDrawerSection>
        <p className='text-muted-foreground text-xs'>{t('Loading...')}</p>
      </SideDrawerSection>
    )
  }

  if (query.isError) {
    return (
      <SideDrawerSection>
        <p className='text-destructive text-xs'>
          {(query.error as Error).message}
        </p>
      </SideDrawerSection>
    )
  }

  return (
    <EntitlementFields
      key={query.data?.token_id ?? 'new'}
      userId={props.userId}
      initial={query.data ?? null}
    />
  )
}
