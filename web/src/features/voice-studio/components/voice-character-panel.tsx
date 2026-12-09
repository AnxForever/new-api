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
import { Loader2, Play, Save, Trash2 } from 'lucide-react'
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
  deleteVoiceCharacter,
  listVoiceCharacters,
  saveVoiceCharacter,
  type VoiceCharacter,
} from '../api'
import { useVoiceSelfCheck } from '../hooks/use-voice-self-check'
import { toTuningEffects, toTuningSettings } from '../lib/voice-tuning'

interface VoiceCharacterPanelProps {
  group: string
  config: VoiceConfig
}

export function VoiceCharacterPanel(props: VoiceCharacterPanelProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [pendingDelete, setPendingDelete] = useState<VoiceCharacter | null>(
    null
  )
  const { checkingId, check, run } = useVoiceSelfCheck()

  const characters = useQuery({
    queryKey: ['voice-characters'],
    queryFn: listVoiceCharacters,
  })
  const rows = characters.data ?? []

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['voice-characters'] })
  }

  const save = useMutation({
    mutationFn: async () => {
      const characterName = name.trim()
      if (!characterName) {
        throw new Error(t('Enter a character name first'))
      }
      const voiceId = props.config.voiceId.trim()
      if (!voiceId || !props.group) {
        throw new Error(t('Choose a voice and a group first'))
      }
      return saveVoiceCharacter({
        name: characterName,
        voice_id: voiceId,
        group: props.group,
        model: props.config.model,
        settings: toTuningSettings(props.config.settings),
        effects: toTuningEffects(props.config.audioEffects),
        dictionary_ids: props.config.officialDictionaryId
          ? [props.config.officialDictionaryId]
          : [],
      })
    },
    onSuccess: async () => {
      setName('')
      await invalidate()
      toast.success(t('Character voice saved'))
    },
    onError: (error) => {
      toast.error((error as Error).message)
    },
  })

  const remove = useMutation({
    mutationFn: (character: VoiceCharacter) =>
      deleteVoiceCharacter(character.id),
    onSuccess: async () => {
      setPendingDelete(null)
      await invalidate()
      toast.success(t('Character voice deleted'))
    },
    onError: (error) => {
      toast.error((error as Error).message)
    },
  })

  const runCheck = (character: VoiceCharacter) => {
    void run({
      id: character.id,
      model: character.model || props.config.model,
      voiceId: character.voice_id,
      group: character.group || props.group,
      settings: character.settings,
      effects: character.effects,
      dictionaryIds: character.dictionary_ids,
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Character voices')}</CardTitle>
        <CardDescription>
          {t(
            'Bind a character name to the voice and tuning above. In your chat client, set the voice to this name: the gateway swaps in the bound voice, so a group chat can give each character their own voice.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>
        <div className='flex flex-wrap items-end gap-2'>
          <div className='min-w-48 flex-1 space-y-2'>
            <Label htmlFor='voice-character-name'>{t('Character name')}</Label>
            <Input
              id='voice-character-name'
              placeholder={t('e.g. Xia')}
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !save.isPending) save.mutate()
              }}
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
            {t('Save as a character')}
          </Button>
        </div>
        <p className='text-muted-foreground text-xs'>
          {t(
            'Saving the same name again updates that character. Do not use a voice ID as the name: a voice ID always wins over a binding.'
          )}
        </p>

        {characters.isPending && (
          <LoadingState
            inline
            className='justify-center py-6'
            message={t('Loading...')}
          />
        )}
        {!characters.isPending && characters.isError && (
          <ErrorState
            className='min-h-40'
            onRetry={() => void characters.refetch()}
          />
        )}
        {!characters.isPending && !characters.isError && rows.length === 0 && (
          <EmptyState
            className='min-h-40'
            description={t(
              'No characters yet. Set up the voice above, then save it under the name you use in your chat client.'
            )}
          />
        )}
        {!characters.isPending && !characters.isError && rows.length > 0 && (
          <ul className='space-y-2'>
            {rows.map((character) => (
              <li
                key={character.id}
                className='flex flex-wrap items-center gap-2 rounded-lg border p-3'
              >
                <div className='min-w-40 flex-1'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='text-sm font-medium'>
                      {character.name}
                    </span>
                    {character.group ? (
                      <Badge variant='outline'>{character.group}</Badge>
                    ) : null}
                  </div>
                  <p className='text-muted-foreground truncate text-xs'>
                    {character.model ? `${character.model} · ` : ''}
                    {character.voice_id}
                  </p>
                </div>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={checkingId !== null}
                  onClick={() => runCheck(character)}
                >
                  {checkingId === character.id ? (
                    <Loader2 className='size-4 animate-spin' />
                  ) : (
                    <Play className='size-4' />
                  )}
                  {t('Self-check')}
                </Button>
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setPendingDelete(character)}
                >
                  <Trash2 className='size-4' />
                  <span className='sr-only'>{t('Delete')}</span>
                </Button>
                {check?.id === character.id && check.url ? (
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
        title={t('Delete this character voice?')}
        desc={t(
          'Requests that send this name will stop using the bound voice. The voice itself is not changed.'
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
