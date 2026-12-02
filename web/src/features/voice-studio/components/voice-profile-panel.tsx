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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Play, Save, Star, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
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
import { Label } from '@/components/ui/label'
import type { VoiceConfig } from '@/features/playground/types'

import {
  createVoiceProfile,
  deleteVoiceProfile,
  listVoiceProfiles,
  updateVoiceProfile,
  type VoiceProfile,
  type VoiceProfileInput,
} from '../api'
import { useVoiceSelfCheck } from '../hooks/use-voice-self-check'
import { toTuningEffects, toTuningSettings } from '../lib/voice-tuning'

function asInput(
  profile: VoiceProfile,
  patch: Partial<VoiceProfileInput>
): VoiceProfileInput {
  return {
    name: profile.name,
    voice_id: profile.voice_id,
    group: profile.group,
    model: profile.model,
    settings: profile.settings,
    effects: profile.effects,
    dictionary_ids: profile.dictionary_ids,
    tags: profile.tags,
    is_default: profile.is_default,
    ...patch,
  }
}

interface VoiceProfilePanelProps {
  group: string
  config: VoiceConfig
  voiceName?: string
}

export function VoiceProfilePanel(props: VoiceProfilePanelProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [pendingDelete, setPendingDelete] = useState<VoiceProfile | null>(null)
  const { checkingId, check, run } = useVoiceSelfCheck()

  const profiles = useQuery({
    queryKey: ['voice-profiles'],
    queryFn: listVoiceProfiles,
  })
  const rows = profiles.data ?? []

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['voice-profiles'] })
  }

  const save = useMutation({
    mutationFn: async () => {
      const voiceId = props.config.voiceId.trim()
      if (!voiceId || !props.group) {
        throw new Error(t('Choose a voice and a group first'))
      }
      const profileName =
        name.trim() ||
        props.voiceName?.trim() ||
        `${voiceId.slice(0, 12)} · ${props.group}`
      const alreadyDefault = rows.some(
        (row) =>
          row.voice_id === voiceId &&
          row.group === props.group &&
          row.is_default
      )
      return createVoiceProfile({
        name: profileName,
        voice_id: voiceId,
        group: props.group,
        model: props.config.model,
        settings: toTuningSettings(props.config.settings),
        effects: toTuningEffects(props.config.audioEffects),
        dictionary_ids: props.config.officialDictionaryId
          ? [props.config.officialDictionaryId]
          : [],
        tags: '',
        is_default: !alreadyDefault,
      })
    },
    onSuccess: async () => {
      setName('')
      await invalidate()
      toast.success(t('Voice profile saved'))
    },
    onError: (error) => {
      toast.error((error as Error).message)
    },
  })

  const makeDefault = useMutation({
    mutationFn: (profile: VoiceProfile) =>
      updateVoiceProfile(profile.id, asInput(profile, { is_default: true })),
    onSuccess: async () => {
      await invalidate()
      toast.success(t('Default voice profile updated'))
    },
    onError: (error) => {
      toast.error((error as Error).message)
    },
  })

  const remove = useMutation({
    mutationFn: (profile: VoiceProfile) => deleteVoiceProfile(profile.id),
    onSuccess: async () => {
      setPendingDelete(null)
      await queryClient.invalidateQueries({ queryKey: ['voice-profiles'] })
      toast.success(t('Voice profile deleted'))
    },
    onError: (error) => {
      toast.error((error as Error).message)
    },
  })

  const runCheck = (profile: VoiceProfile) => {
    void run({
      id: profile.id,
      model: profile.model || props.config.model,
      voiceId: profile.voice_id,
      group: profile.group || props.group,
      settings: profile.settings,
      effects: profile.effects,
      dictionaryIds: profile.dictionary_ids,
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Voice profiles')}</CardTitle>
        <CardDescription>
          {t(
            'Save the current voice, tuning and effects as a profile for one character. Chat clients only send a voice name, so the default profile is applied automatically on every request — across clients and devices.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>
        <div className='flex flex-wrap items-end gap-2'>
          <div className='min-w-48 flex-1 space-y-2'>
            <Label htmlFor='voice-profile-name'>
              {t('Profile name (optional)')}
            </Label>
            <Input
              id='voice-profile-name'
              placeholder={t('e.g. Xia · gentle')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <Button
            disabled={save.isPending || !props.config.voiceId || !props.group}
            onClick={() => save.mutate()}
          >
            {save.isPending ? (
              <Loader2 className='size-4 animate-spin' />
            ) : (
              <Save className='size-4' />
            )}
            {t('Save current settings')}
          </Button>
        </div>

        {profiles.isPending && (
          <LoadingState
            inline
            className='justify-center py-6'
            message={t('Loading...')}
          />
        )}
        {!profiles.isPending && profiles.isError && (
          <ErrorState
            className='min-h-40'
            onRetry={() => void profiles.refetch()}
          />
        )}
        {!profiles.isPending && !profiles.isError && rows.length === 0 && (
          <EmptyState
            className='min-h-40'
            description={t(
              'No saved profiles yet. Configure the voice above, then save it as a profile.'
            )}
          />
        )}
        {!profiles.isPending && !profiles.isError && rows.length > 0 && (
          <ul className='space-y-2'>
            {rows.map((profile) => (
              <li
                key={profile.id}
                className='flex flex-wrap items-center gap-2 rounded-lg border p-3'
              >
                <div className='min-w-40 flex-1'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='text-sm font-medium'>{profile.name}</span>
                    {profile.is_default ? (
                      <Badge variant='secondary'>{t('Default')}</Badge>
                    ) : null}
                    {profile.group ? (
                      <Badge variant='outline'>{profile.group}</Badge>
                    ) : null}
                  </div>
                  <p className='text-muted-foreground truncate text-xs'>
                    {profile.model ? `${profile.model} · ` : ''}
                    {profile.voice_id}
                  </p>
                </div>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={profile.is_default || makeDefault.isPending}
                  onClick={() => makeDefault.mutate(profile)}
                >
                  <Star className='size-4' />
                  {t('Set as default')}
                </Button>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={checkingId !== null}
                  onClick={() => void runCheck(profile)}
                >
                  {checkingId === profile.id ? (
                    <Loader2 className='size-4 animate-spin' />
                  ) : (
                    <Play className='size-4' />
                  )}
                  {t('Self-check')}
                </Button>
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setPendingDelete(profile)}
                >
                  <Trash2 className='size-4' />
                  <span className='sr-only'>{t('Delete')}</span>
                </Button>
                {check?.id === profile.id && check.url ? (
                  <audio className='w-full' controls src={check.url} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        title={t('Delete this voice profile?')}
        desc={t(
          'Requests will stop applying this profile. The voice and its tuning are not changed.'
        )}
        destructive
        isLoading={remove.isPending}
        confirmText={t('Delete')}
        handleConfirm={() => {
          if (pendingDelete) remove.mutate(pendingDelete)
        }}
      />
    </Card>
  )
}
