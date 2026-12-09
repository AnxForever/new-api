/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'

import { getOfficialCloneOverview, getVoiceLibraryPool } from './api'
import type { OfficialCloneOverview, VoiceLibraryQuota } from './types'

function formatUnix(seconds?: number) {
  if (!seconds) return '-'
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString()
}

function leftOf(used?: number | null, limit?: number | null) {
  if (used == null || limit == null) return null
  return limit - used
}

/**
 * The official accounts cap voice slots and monthly creates/edits, and both
 * are shared by every user. This page shows the pressure before callers start
 * hitting slots_full or edits_exhausted, and who is holding the slots.
 */
export function OfficialClonesPanel(props: { fish?: boolean }) {
  const { t } = useTranslation()
  const [overview, setOverview] = useState<OfficialCloneOverview | null>(null)
  const [quota, setQuota] = useState<VoiceLibraryQuota | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [next, pool] = await Promise.all([
        getOfficialCloneOverview(),
        props.fish
          ? Promise.resolve(null)
          : getVoiceLibraryPool().catch(() => null),
      ])
      setOverview(next)
      setQuota(pool?.quota ?? null)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('Could not read the official clone usage.')
      )
    } finally {
      setLoading(false)
    }
  }, [t, props.fish])

  useEffect(() => {
    void load()
  }, [load])

  const accounts = quota?.accounts ?? []
  const idleDays = overview
    ? Math.max(1, Math.round(overview.limits.idle_seconds / 86400))
    : 0

  return (
    <div className='space-y-4'>
      <Card>
        <CardHeader>
          <CardTitle className='flex items-center gap-2'>
            {t('Official clones')}
            <Button
              className='ms-auto'
              disabled={loading}
              size='sm'
              variant='outline'
              onClick={() => void load()}
            >
              <RefreshCw aria-hidden='true' />
              {t('Refresh')}
            </Button>
          </CardTitle>
          <CardDescription>
            {props.fish
              ? t(
                  'Clone usage in the active Fish shared pool. Fish does not use ElevenLabs account slots or idle stow.'
                )
              : t(
                  'Who holds official clone slots, which are put away, and which will be put away within a day.'
                )}
          </CardDescription>
          {error ? <p className='text-destructive text-sm'>{error}</p> : null}
        </CardHeader>
        <CardContent className='space-y-4'>
          {loading && !overview ? (
            <Loader2 aria-hidden='true' className='size-4 animate-spin' />
          ) : null}

          {props.fish ? (
            <div className='grid gap-3 sm:grid-cols-3'>
              {[
                [t('Official clones'), overview?.totals.all ?? 0],
                [t('Active'), overview?.totals.active ?? 0],
                [t('Stowed'), overview?.totals.stowed ?? 0],
              ].map(([label, value]) => (
                <div className='rounded-xl border p-3' key={label}>
                  <p className='text-muted-foreground text-xs'>{label}</p>
                  <p className='text-2xl font-semibold tabular-nums'>{value}</p>
                </div>
              ))}
            </div>
          ) : (
            <>
              <div>
                <p className='mb-2 text-sm font-medium'>
                  {t('Account capacity')}
                </p>
                <div className='space-y-2 text-sm'>
                  {accounts.length === 0 ? (
                    <p className='text-muted-foreground'>
                      {t('Account capacity is still loading.')}
                    </p>
                  ) : (
                    accounts.map((item, index) => {
                      const slotsLeft = leftOf(item.used, item.limit)
                      const editsLeft = leftOf(
                        item.edits_used,
                        item.edits_limit
                      )
                      const slotsTight =
                        slotsLeft !== null && slotsLeft <= item.reserve
                      const editsTight = editsLeft !== null && editsLeft <= 3
                      const slotsPercent =
                        item.used != null && item.limit
                          ? Math.min(
                              100,
                              Math.round((item.used / item.limit) * 100)
                            )
                          : 0
                      const editsPercent =
                        item.edits_used != null && item.edits_limit
                          ? Math.min(
                              100,
                              Math.round(
                                (item.edits_used / item.edits_limit) * 100
                              )
                            )
                          : 0
                      return (
                        <div
                          key={item.key ?? index}
                          className='bg-muted/25 space-y-2.5 rounded-xl border p-3'
                        >
                          <div className='flex flex-wrap items-center justify-between gap-2'>
                            <span className='font-medium'>
                              {t('account {{n}}', { n: index + 1 })}
                            </span>
                            {slotsTight || editsTight ? (
                              <Badge variant='destructive'>
                                {t('Close to the limit')}
                              </Badge>
                            ) : null}
                          </div>
                          <div className='grid gap-3 sm:grid-cols-2'>
                            <div className='space-y-1.5'>
                              <div className='flex flex-wrap items-baseline justify-between gap-1 text-xs'>
                                <span className='font-medium tabular-nums'>
                                  {t('Voice slots: {{used}}/{{limit}}', {
                                    used: item.used ?? '?',
                                    limit: item.limit ?? '?',
                                  })}
                                </span>
                                <span className='text-muted-foreground'>
                                  {t('{{reserve}} kept for user clones', {
                                    reserve: item.reserve,
                                  })}
                                </span>
                              </div>
                              <Progress
                                value={slotsPercent}
                                className='h-1.5'
                              />
                            </div>
                            <div className='space-y-1.5'>
                              <div className='flex flex-wrap items-baseline justify-between gap-1 text-xs'>
                                <span className='font-medium tabular-nums'>
                                  {t(
                                    'Monthly creates/edits: {{used}}/{{limit}}',
                                    {
                                      used: item.edits_used ?? '?',
                                      limit: item.edits_limit ?? '?',
                                    }
                                  )}
                                </span>
                                {item.edits_reset_unix ? (
                                  <span className='text-muted-foreground'>
                                    {t('resets {{date}}', {
                                      date: formatUnix(item.edits_reset_unix),
                                    })}
                                  </span>
                                ) : null}
                              </div>
                              <Progress
                                value={editsPercent}
                                className='h-1.5'
                              />
                            </div>
                          </div>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              {overview ? (
                <div className='flex flex-wrap gap-x-6 gap-y-1 text-sm'>
                  <span>
                    {t('All clones')}: <strong>{overview.totals.all}</strong>
                  </span>
                  <span>
                    {t('Usable now')}: <strong>{overview.totals.active}</strong>
                  </span>
                  <span>
                    {t('Put away')}: <strong>{overview.totals.stowed}</strong>
                  </span>
                  <span>
                    {t('Owners')}: <strong>{overview.totals.owners}</strong>
                  </span>
                </div>
              ) : null}
              {overview ? (
                <p className='text-muted-foreground text-xs'>
                  {t(
                    'Per user: {{clones}} clones ({{legacy}} for accounts registered before {{cutoff}}); {{ops}} creates/restores per 30 days; idle {{days}} days puts a clone away.',
                    {
                      clones: overview.limits.per_user,
                      legacy: overview.limits.per_user_legacy,
                      cutoff: formatUnix(overview.limits.legacy_cutoff),
                      ops: overview.limits.ops_30d,
                      days: idleDays,
                    }
                  )}
                </p>
              ) : null}
            </>
          )}
          {!props.fish && overview && overview.near_stow.length > 0 ? (
            <div>
              <p className='mb-2 text-sm font-medium'>
                {t('Put away within 24 hours')}
              </p>
              <div className='overflow-x-auto rounded-lg border'>
                <table className='w-full text-sm'>
                  <thead className='bg-muted/50 text-left'>
                    <tr>
                      <th className='p-2'>{t('Voice')}</th>
                      <th className='p-2'>{t('Owner')}</th>
                      <th className='p-2'>{t('Last used')}</th>
                      <th className='p-2'>{t('Put away at')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.near_stow.map((item) => (
                      <tr key={item.voice_id} className='border-t'>
                        <td className='p-2'>
                          {item.voice_name || item.voice_id}
                        </td>
                        <td className='p-2'>{item.username}</td>
                        <td className='p-2'>
                          {formatUnix(item.last_active_at)}
                        </td>
                        <td className='p-2'>{formatUnix(item.stow_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {overview ? (
            <div>
              <p className='mb-2 text-sm font-medium'>{t('Holders')}</p>
              {overview.users.length === 0 ? (
                <p className='text-muted-foreground text-sm'>
                  {t('No official clones yet.')}
                </p>
              ) : (
                <div className='overflow-x-auto rounded-lg border'>
                  <table className='w-full text-sm'>
                    <thead className='bg-muted/50 text-left'>
                      <tr>
                        <th className='p-2'>{t('User')}</th>
                        <th className='p-2'>{t('All clones')}</th>
                        <th className='p-2'>{t('Usable now')}</th>
                        <th className='p-2'>{t('Put away')}</th>
                        <th className='p-2'>{t('Limit')}</th>
                        <th className='p-2'>{t('Last active')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.users.map((item) => (
                        <tr key={item.user_id} className='border-t'>
                          <td className='p-2'>{item.username}</td>
                          <td className='p-2'>{item.total}</td>
                          <td className='p-2'>{item.active}</td>
                          <td className='p-2'>{item.stowed}</td>
                          <td className='p-2'>{item.limit}</td>
                          <td className='p-2'>
                            {formatUnix(item.last_active_at)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
