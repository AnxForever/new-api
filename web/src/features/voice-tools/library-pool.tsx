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
import { Loader2, Search, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'

import {
  addVoiceLibraryItem,
  getVoiceLibraryPool,
  removeVoiceLibraryItem,
  searchSharedVoices,
} from './api'
import type {
  SharedVoiceCandidate,
  VoiceLibraryItem,
  VoiceLibraryPool,
} from './types'

function formatUnix(seconds?: number) {
  if (!seconds) return '-'
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString()
}

function languageLabel(voice: { language?: string; gender?: string }) {
  return [voice.language, voice.gender].filter(Boolean).join(' · ') || '-'
}

/**
 * Curate community voices. Each added voice becomes a normal account voice and
 * spends one of the slots user clones also need, so the page shows the slot
 * count and lets the operator take a voice out again.
 */
export function LibraryPoolPanel() {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<SharedVoiceCandidate[]>([])
  const [searching, setSearching] = useState(false)
  const [pool, setPool] = useState<VoiceLibraryPool | null>(null)
  const [loading, setLoading] = useState(true)
  const [addingId, setAddingId] = useState<string | null>(null)
  const [pendingRemove, setPendingRemove] = useState<VoiceLibraryItem | null>(
    null
  )
  const [removingId, setRemovingId] = useState<number | null>(null)

  const loadPool = useCallback(async () => {
    setLoading(true)
    try {
      setPool(await getVoiceLibraryPool())
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPool()
  }, [loadPool])

  const search = async () => {
    setSearching(true)
    try {
      const result = await searchSharedVoices({ query: query.trim() })
      setCandidates(result.voices)
      if (result.voices.length === 0) {
        toast.info(t('No community voice matched this search.'))
      }
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setSearching(false)
    }
  }

  const add = async (voice: SharedVoiceCandidate) => {
    setAddingId(voice.voice_id)
    try {
      await addVoiceLibraryItem(voice)
      toast.success(t('Added to the voice pool'))
      setCandidates((current) =>
        current.map((item) =>
          item.voice_id === voice.voice_id ? { ...item, added: true } : item
        )
      )
      await loadPool()
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setAddingId(null)
    }
  }

  const remove = async (item: VoiceLibraryItem) => {
    setRemovingId(item.id)
    try {
      await removeVoiceLibraryItem(item.id)
      toast.success(t('Removed from the voice pool'))
      setPendingRemove(null)
      await loadPool()
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setRemovingId(null)
    }
  }

  const activeCount =
    pool?.items.filter((item) => item.status === 'active').length ?? 0
  const slots = pool?.quota?.accounts ?? []
  const reserve = slots[0]?.reserve ?? 4

  return (
    <div className='space-y-4'>
      <Card>
        <CardHeader>
          <CardTitle>{t('Shared voice pool')}</CardTitle>
          <CardDescription className='space-y-1'>
            <span className='block'>
              {t(
                'Pick voices from the ElevenLabs community library. Each one becomes an account voice, so it takes one of the slots user clones also need.'
              )}
            </span>
            <span className='block'>
              {slots.length > 0
                ? t(
                    'Voice slots: {{used}} ({{reserve}} kept for user clones).',
                    {
                      used: slots
                        .map(
                          (item, index) =>
                            `${t('account {{n}}', { n: index + 1 })} ${item.used ?? '?'}/${item.limit ?? '?'}`
                        )
                        .join(' · '),
                      reserve,
                    }
                  )
                : t('Voice slots are still loading.')}
              {` · ${t('{{active}}/{{max}} curated', { active: activeCount, max: pool?.max_items ?? 16 })}`}
            </span>
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-3'>
          <div className='flex flex-wrap items-center gap-2'>
            <Input
              className='min-w-56 flex-1'
              placeholder={t('Search the community library')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                void search()
              }}
            />
            <Button onClick={() => void search()} disabled={searching}>
              {searching ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <Search className='size-4' />
              )}
              {t('Search')}
            </Button>
          </div>

          {candidates.length === 0 ? (
            <p className='text-muted-foreground rounded-lg border border-dashed p-4 text-sm'>
              {t(
                'Search by name, then add the voices you want the whole site to use.'
              )}
            </p>
          ) : (
            <div className='space-y-2'>
              {candidates.map((voice) => (
                <div
                  className='flex flex-wrap items-center gap-3 rounded-lg border p-3'
                  key={voice.voice_id}
                >
                  <div className='min-w-0 flex-1'>
                    <p className='truncate text-sm font-medium'>{voice.name}</p>
                    <p className='text-muted-foreground truncate text-xs'>
                      {languageLabel(voice)}
                      {voice.accent ? ` · ${voice.accent}` : ''}
                      {voice.use_case ? ` · ${voice.use_case}` : ''}
                    </p>
                    {voice.preview_url ? (
                      <audio
                        className='mt-2 h-8 w-full max-w-72'
                        controls
                        preload='none'
                        src={voice.preview_url}
                      />
                    ) : null}
                  </div>
                  <Button
                    size='sm'
                    variant={voice.added ? 'outline' : 'default'}
                    disabled={voice.added || addingId !== null}
                    onClick={() => void add(voice)}
                  >
                    {addingId === voice.voice_id ? (
                      <Loader2 className='size-4 animate-spin' />
                    ) : null}
                    {voice.added
                      ? t('Already in the account')
                      : t('Add to the pool')}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('Curated voices')}</CardTitle>
          <CardDescription>
            {t(
              'Voices marked “in use” can be picked by anyone in the 语音-官方 group. A voice nobody used for a day may give its slot back automatically when the pool needs room.'
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p className='text-muted-foreground flex items-center gap-2 text-sm'>
              <Loader2 className='size-4 animate-spin' />
              {t('Loading...')}
            </p>
          ) : null}
          {!loading && (pool?.items.length ?? 0) === 0 ? (
            <p className='text-muted-foreground text-sm'>
              {t('No curated voice yet.')}
            </p>
          ) : null}
          {!loading && (pool?.items.length ?? 0) > 0 ? (
            <div className='overflow-x-auto'>
              <table className='w-full text-sm'>
                <thead>
                  <tr className='text-muted-foreground border-b text-left'>
                    <th className='px-3 py-2 font-medium'>{t('Voice')}</th>
                    <th className='px-3 py-2 font-medium'>{t('Language')}</th>
                    <th className='px-3 py-2 font-medium'>{t('Status')}</th>
                    <th className='px-3 py-2 font-medium'>{t('Last used')}</th>
                    <th className='px-3 py-2 font-medium'>{t('Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {pool?.items.map((item) => (
                    <tr className='border-b last:border-0' key={item.id}>
                      <td className='px-3 py-2'>
                        <span className='font-medium'>{item.name}</span>
                      </td>
                      <td className='text-muted-foreground px-3 py-2'>
                        {languageLabel(item)}
                      </td>
                      <td className='px-3 py-2'>
                        <Badge
                          variant={
                            item.status === 'active' ? 'default' : 'secondary'
                          }
                        >
                          {item.status === 'active'
                            ? t('In use')
                            : t('Removed')}
                        </Badge>
                      </td>
                      <td className='text-muted-foreground px-3 py-2'>
                        {item.last_used_at
                          ? formatUnix(item.last_used_at)
                          : t('Never')}
                      </td>
                      <td className='px-3 py-2'>
                        {item.status === 'active' ? (
                          <Button
                            size='sm'
                            variant='outline'
                            disabled={removingId === item.id}
                            onClick={() => setPendingRemove(item)}
                          >
                            {removingId === item.id ? (
                              <Loader2 className='size-4 animate-spin' />
                            ) : (
                              <Trash2 className='size-4' />
                            )}
                            {t('Take out')}
                          </Button>
                        ) : (
                          <span className='text-muted-foreground text-xs'>
                            {t('Search again to add it back')}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null)
        }}
        title={t('Take this voice out of the pool?')}
        desc={t(
          'It is removed from the account and stops using a voice slot. You can search the library again to add it back later.'
        )}
        destructive
        confirmText={t('Take out')}
        isLoading={removingId !== null}
        handleConfirm={() => {
          if (pendingRemove) void remove(pendingRemove)
        }}
      />
    </div>
  )
}
