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
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { CheckCircle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { CreatorOrb } from '@/features/creator-studio/visuals'
import { getUserGroups, getUserModels } from '@/features/playground/api'
import { VoiceDesignDialog } from '@/features/playground/components/voice/voice-design-dialog'
import { useOfficialVoiceCapabilities } from '@/features/playground/hooks/use-official-voice-capabilities'
import {
  isOfficialVoiceModel,
  OFFICIAL_VOICE_GROUP,
} from '@/features/playground/lib/voice/voice-model-options'

export function VoiceDesignWorkspace(props: { mode?: 'design' | 'remix' }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [savedVoiceId, setSavedVoiceId] = useState('')
  const groups = useQuery({
    queryKey: ['playground-groups'],
    queryFn: getUserGroups,
  })
  const hasOfficialGroup =
    groups.data?.some((group) => group.value === OFFICIAL_VOICE_GROUP) ?? false
  const models = useQuery({
    queryKey: ['voice-design-models', OFFICIAL_VOICE_GROUP],
    queryFn: () => getUserModels(OFFICIAL_VOICE_GROUP, 'audio'),
    enabled: hasOfficialGroup,
  })
  const model =
    models.data?.find((item) => item.value === 'eleven-v4')?.value ??
    models.data?.find((item) => isOfficialVoiceModel(item.value))?.value ??
    ''
  const official = useOfficialVoiceCapabilities(model, OFFICIAL_VOICE_GROUP)
  const remixableVoices = (official.catalog?.voices ?? []).filter(
    (voice) =>
      voice.owned_by_me &&
      voice.engine === 'official' &&
      voice.status === 'done'
  )

  const catalogUnavailable =
    official.isError || Boolean(official.catalog?.cloned_error)

  let content
  if (
    groups.isLoading ||
    models.isLoading ||
    (hasOfficialGroup && Boolean(model) && official.loading)
  ) {
    content = <LoadingState />
  } else if (groups.isError || models.isError) {
    content = (
      <ErrorState
        onRetry={() =>
          void (groups.isError ? groups.refetch() : models.refetch())
        }
      />
    )
  } else if (!hasOfficialGroup || !model) {
    content = (
      <EmptyState
        title={t('Unavailable')}
        description={
          hasOfficialGroup
            ? t('No speech model is available in this group yet.')
            : t(
                'Design voices live on the official account, so this only works in the 语音-官方 group.'
              )
        }
      />
    )
  } else if (!official.supports('voice_design')) {
    content = (
      <EmptyState
        title={t('Voice Design is unavailable')}
        description={t(
          'The active Fish voice pool does not offer Voice Design or remix.'
        )}
      />
    )
  } else if (savedVoiceId) {
    content = (
      <EmptyState
        icon={CheckCircle}
        title={t('Voice saved to the official account')}
        action={
          <div className='flex flex-wrap justify-center gap-2'>
            <Button
              onClick={() =>
                void navigate({
                  to: '/voice-studio',
                  search: { tool: 'single' },
                  state: { creatorVoiceId: savedVoiceId },
                })
              }
            >
              {t('Text to speech')}
            </Button>
            <Button variant='outline' onClick={() => setSavedVoiceId('')}>
              {t('Create from a description')}
            </Button>
          </div>
        }
      />
    )
  } else {
    content = (
      <>
        {catalogUnavailable ? (
          <Alert variant='destructive'>
            <AlertDescription>
              {t(
                'The official voice list could not be read just now, so this list is not known to be complete. Try again in a minute.'
              )}
            </AlertDescription>
            <Button
              variant='outline'
              size='sm'
              disabled={official.isFetching}
              onClick={() => void official.refetch()}
            >
              {t('Retry')}
            </Button>
          </Alert>
        ) : null}
        <VoiceDesignDialog
          presentation='workspace'
          hero={<CreatorOrb className='size-16' size={64} />}
          initialMode={props.mode}
          open
          model={model}
          group={OFFICIAL_VOICE_GROUP}
          provider={official.catalog?.official_provider}
          voices={remixableVoices}
          remixAvailable={
            !official.isLoading &&
            !catalogUnavailable &&
            official.catalog?.official_provider !== 'fish'
          }
          onSaved={(voiceId) => {
            setSavedVoiceId(voiceId)
            void official.refetch()
          }}
        />
      </>
    )
  }

  return (
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <div className='mx-auto flex min-h-full w-full max-w-[34.5rem] flex-col px-4'>
        {content}
      </div>
    </div>
  )
}
