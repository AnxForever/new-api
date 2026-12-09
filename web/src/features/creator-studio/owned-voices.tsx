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
import { AudioLines, Search, X, Zap } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  deleteUserVoice,
  getOfficialCloneQuota,
  renameUserVoice,
  restoreUserVoice,
  stowUserVoice,
  updateUserVoiceVisibility,
} from '@/features/playground/api'
import { toastSpeechError } from '@/features/playground/lib/speech-error-toast'
import {
  getVoiceProviderForVoice,
  OFFICIAL_VOICE_GROUP,
  type VoiceProvider,
} from '@/features/playground/lib/voice/voice-model-options'
import type { VoiceOption } from '@/features/playground/types'
import { copyToClipboard } from '@/lib/copy-to-clipboard'

import {
  OwnedVoiceEditDialog,
  type OwnedVoiceEdit,
} from './owned-voice-edit-dialog'
import { OwnedVoiceRow } from './owned-voice-row'

type OwnedFilter = 'all' | 'ready' | 'stowed'

type OwnedVoiceAction =
  | { kind: 'enable' | 'stow' | 'delete'; voice: VoiceOption }
  | { kind: 'public' | 'private'; voice: VoiceOption }
  | { kind: 'edit'; voice: VoiceOption; edit: OwnedVoiceEdit }

// The caller's own clones and designs with everything the official account
// lets them do: use, enable, rename, share, put away and delete.
export function OwnedVoices(props: {
  model: string
  group: string
  provider: VoiceProvider
  voices: VoiceOption[] | undefined
  loading: boolean
  error: boolean
  onRetry: () => void
  onUse: (voice: VoiceOption) => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<OwnedFilter>('all')
  const [editing, setEditing] = useState<VoiceOption | null>(null)
  const [pendingStow, setPendingStow] = useState<VoiceOption | null>(null)
  const [pendingDelete, setPendingDelete] = useState<VoiceOption | null>(null)
  const [pendingPublic, setPendingPublic] = useState<VoiceOption | null>(null)
  const officialGroup = props.group === OFFICIAL_VOICE_GROUP

  const quotaQuery = useQuery({
    queryKey: ['official-clone-quota', props.model, props.group],
    queryFn: () => getOfficialCloneQuota(props.model, props.group),
    enabled: Boolean(props.model) && officialGroup,
    staleTime: 30_000,
    retry: 1,
    meta: { errorToast: false },
  })

  const action = useMutation({
    mutationFn: async (next: OwnedVoiceAction) => {
      const voiceId = next.voice.voice_id
      if (next.kind === 'enable') {
        await restoreUserVoice(props.model, props.group, voiceId)
      } else if (next.kind === 'stow') {
        await stowUserVoice(props.model, props.group, voiceId)
      } else if (next.kind === 'delete') {
        await deleteUserVoice(props.model, props.group, voiceId)
      } else if (next.kind === 'edit') {
        await renameUserVoice(
          props.model,
          props.group,
          voiceId,
          next.edit.name,
          next.edit.labels
        )
      } else {
        await updateUserVoiceVisibility(
          props.model,
          props.group,
          voiceId,
          next.kind
        )
      }
    },
    onSuccess: async (_, next) => {
      const messages: Record<OwnedVoiceAction['kind'], string> = {
        enable: t('Enabled. Ready to use.'),
        stow: t(
          'Put away. It is hidden from your ready voices; click Enable to bring it back whenever you like.'
        ),
        delete: t('Voice deleted'),
        edit: t('Voice updated'),
        public: t('Voice is now public'),
        private: t('Voice is now private'),
      }
      toast.success(messages[next.kind])
      setEditing(null)
      setPendingStow(null)
      setPendingDelete(null)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['creator-voices-catalog'] }),
        queryClient.invalidateQueries({ queryKey: ['official-clone-quota'] }),
      ])
    },
    onError: async (error) => {
      await toastSpeechError(error)
    },
  })
  const busyId = action.isPending ? action.variables?.voice.voice_id : undefined

  const copyVoiceId = async (voice: VoiceOption) => {
    const copied = await copyToClipboard(voice.voice_id)
    if (copied) toast.success(t('Voice ID copied'))
    else toast.error(t('Could not copy the voice ID'))
  }

  if (props.loading) return <LoadingState />
  if (props.error) return <ErrorState onRetry={props.onRetry} />

  const owned = (props.voices ?? []).filter(
    (voice) =>
      voice.source === 'cloned' &&
      voice.owned_by_me === true &&
      getVoiceProviderForVoice(voice, props.provider) === props.provider
  )
  if (owned.length === 0) {
    return (
      <EmptyState
        icon={AudioLines}
        title={t('No voices of your own yet')}
        description={t(
          'Clone a voice you love from a recording, or describe one in words. It shows up here, ready for your companion.'
        )}
        bordered
        className='min-h-56 rounded-2xl'
      />
    )
  }

  const readyCount = owned.filter((voice) => voice.status === 'done').length
  const stowedCount = owned.filter((voice) => voice.status === 'stowed').length
  const term = search.trim().toLocaleLowerCase()
  const visible = owned.filter((voice) => {
    if (filter === 'ready' && voice.status !== 'done') return false
    if (filter === 'stowed' && voice.status !== 'stowed') return false
    return !term || voice.name.toLocaleLowerCase().includes(term)
  })

  let quotaMeter = null
  if (quotaQuery.data) {
    const used = quotaQuery.data.user.clones
    const limit = quotaQuery.data.user.max_clones
    const label =
      quotaQuery.data.provider === 'fish'
        ? t('Fish shared-pool voices left: {{left}}', {
            left: Math.max(0, limit - used),
          })
        : t('Official voices left: {{left}}', {
            left: Math.max(0, limit - used),
          })
    quotaMeter = (
      <div className='bg-card flex min-w-0 items-center gap-2.5 rounded-full border py-1.5 ps-2.5 pe-3.5 text-xs font-medium shadow-xs'>
        <Zap
          aria-hidden='true'
          className='text-muted-foreground size-3.5 shrink-0'
        />
        <span className='truncate'>{label}</span>
        <Progress
          aria-label={label}
          className='w-14'
          value={limit > 0 ? Math.min(100, (used / limit) * 100) : 0}
        />
      </div>
    )
  }

  const filters: { value: OwnedFilter; label: string; count: number }[] = [
    { value: 'all', label: t('All'), count: owned.length },
    { value: 'ready', label: t('Ready'), count: readyCount },
    { value: 'stowed', label: t('Stowed'), count: stowedCount },
  ]

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <InputGroup className='h-10 min-w-48 flex-1 rounded-xl'>
          <InputGroupAddon>
            <Search aria-hidden='true' />
          </InputGroupAddon>
          <InputGroupInput
            aria-label={t('Search your voices')}
            maxLength={100}
            placeholder={t('Search your voices')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search ? (
            <InputGroupAddon align='inline-end'>
              <InputGroupButton
                size='icon-sm'
                aria-label={t('Clear search')}
                onClick={() => setSearch('')}
              >
                <X aria-hidden='true' />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <ToggleGroup
          aria-label={t('Voice status')}
          className='bg-muted h-10 rounded-xl p-1'
          size='sm'
          spacing={1}
          value={[filter]}
          onValueChange={(values) => {
            const next = values[0]
            if (next === 'all' || next === 'ready' || next === 'stowed') {
              setFilter(next)
            }
          }}
        >
          {filters.map((item) => (
            <ToggleGroupItem
              key={item.value}
              value={item.value}
              className='data-[pressed]:bg-background h-8 rounded-lg px-3 data-[pressed]:shadow-sm'
            >
              {item.label}
              <span className='text-muted-foreground tabular-nums'>
                {item.count}
              </span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {quotaMeter}
      </div>

      {visible.length === 0 ? (
        <EmptyState
          icon={Search}
          title={t('No matching voices.')}
          bordered
          className='min-h-36'
        />
      ) : (
        <div className='bg-card divide-y overflow-hidden rounded-2xl border'>
          {visible.map((voice) => (
            <OwnedVoiceRow
              key={voice.voice_id}
              voice={voice}
              enabling={
                busyId === voice.voice_id && action.variables?.kind === 'enable'
              }
              busy={action.isPending}
              onUse={() => props.onUse(voice)}
              onEnable={() => action.mutate({ kind: 'enable', voice })}
              onEdit={() => setEditing(voice)}
              onCopyId={() => void copyVoiceId(voice)}
              onToggleVisibility={() => {
                if (voice.visibility === 'private') setPendingPublic(voice)
                else action.mutate({ kind: 'private', voice })
              }}
              onStow={() => setPendingStow(voice)}
              onDelete={() => setPendingDelete(voice)}
            />
          ))}
        </div>
      )}

      <OwnedVoiceEditDialog
        key={editing?.voice_id ?? 'none'}
        voice={editing}
        isLoading={action.isPending && action.variables?.kind === 'edit'}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
        onSave={(edit) => {
          if (editing) action.mutate({ kind: 'edit', voice: editing, edit })
        }}
      />

      <ConfirmDialog
        open={pendingStow !== null}
        onOpenChange={(open) => {
          if (!open) setPendingStow(null)
        }}
        title={t('Put this voice away?')}
        desc={t(
          'It stops using a slot and the recording is kept. Click Enable whenever you want it back.'
        )}
        confirmText={t('Put away')}
        isLoading={action.isPending && action.variables?.kind === 'stow'}
        handleConfirm={() => {
          if (pendingStow) action.mutate({ kind: 'stow', voice: pendingStow })
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        title={t('Delete this voice?')}
        desc={t(
          'The cloned voice is removed for everyone on this site. This cannot be undone.'
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={action.isPending && action.variables?.kind === 'delete'}
        handleConfirm={() => {
          if (pendingDelete) {
            action.mutate({ kind: 'delete', voice: pendingDelete })
          }
        }}
      />

      <ConfirmDialog
        open={pendingPublic !== null}
        onOpenChange={(open) => {
          if (!open) setPendingPublic(null)
        }}
        title={t('Let everyone on this site use this voice?')}
        desc={t(
          "Please confirm this is your own voice, or that you have the voice owner's permission. Using someone else's voice may get your account banned."
        )}
        confirmText={t('I confirm')}
        handleConfirm={() => {
          const target = pendingPublic
          setPendingPublic(null)
          if (target) action.mutate({ kind: 'public', voice: target })
        }}
      />
    </div>
  )
}
