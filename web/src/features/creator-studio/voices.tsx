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
import { AudioLines, Library } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getUserGroups, getUserVoices } from '@/features/playground/api'
import { VoiceLibraryDialog } from '@/features/playground/components/voice/voice-library-dialog'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import {
  getVoiceProviders,
  preferredSpeechGroup,
  preferredVoiceModel,
  type VoiceProvider,
} from '@/features/playground/lib/voice/voice-model-options'
import type { VoiceLibraryItem, VoiceOption } from '@/features/playground/types'
import type { CreatorVoiceSelection } from '@/features/voice-studio'
import { useAuthStore } from '@/stores/auth-store'

import { CreateVoiceShowcase } from './create-voice-showcase'
import { OwnedVoices } from './owned-voices'

declare module '@tanstack/react-router' {
  interface HistoryState {
    creatorVoiceSelection?: CreatorVoiceSelection
  }
}

export function CreatorVoices() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const [view, setView] = useState<'explore' | 'owned'>('explore')
  const [pickedGroup, setPickedGroup] = useState('')
  const [pickedProvider, setPickedProvider] = useState<VoiceProvider>()

  const groupsQuery = useQuery({
    queryKey: ['playground-groups'],
    queryFn: getUserGroups,
  })
  const speech = useSpeechGroups(groupsQuery.data ?? [])
  const group = speech.groups.some((item) => item.value === pickedGroup)
    ? pickedGroup
    : (preferredSpeechGroup(speech.groups) ?? '')
  const models = speech.modelsByGroup[group] ?? []
  const providers = getVoiceProviders(models)
  const provider =
    pickedProvider && providers.includes(pickedProvider)
      ? pickedProvider
      : (providers[0] ?? 'elevenlabs')
  const model = preferredVoiceModel(models, provider) ?? models[0]?.value ?? ''
  const catalog = useQuery({
    queryKey: ['creator-voices-catalog', sessionId, group, model],
    queryFn: () => getUserVoices(model, group),
    enabled: Boolean(model),
  })
  const ownedCount = catalog.data?.voices.filter(
    (voice) => voice.source === 'cloned' && voice.owned_by_me === true
  ).length

  const pickVoice = (voice: VoiceLibraryItem, owned: boolean) => {
    void navigate({
      to: '/voice-studio',
      search: { tool: 'single' },
      state: { creatorVoiceSelection: { group, model, voice, owned } },
    })
  }

  const pickOwnedVoice = (voice: VoiceOption) => {
    pickVoice(
      {
        voice_id: voice.voice_id,
        name: voice.name,
        labels: voice.labels,
        source: 'catalog',
        provider: voice.provider,
        official: voice.official === true,
        verification_required: voice.verification_required === true,
      },
      true
    )
  }

  const browse = (ownerOnly: boolean) => {
    if (groupsQuery.isLoading || speech.isLoading) return <LoadingState />
    if (groupsQuery.isError) {
      return <ErrorState onRetry={() => void groupsQuery.refetch()} />
    }
    if (!model) {
      return (
        <EmptyState
          title={t('No speech model is available in this group yet.')}
        />
      )
    }
    if (ownerOnly) {
      return (
        <OwnedVoices
          key={`${group}:${model}`}
          model={model}
          group={group}
          provider={provider}
          voices={catalog.data?.voices}
          loading={catalog.isLoading}
          error={catalog.isError || Boolean(catalog.data?.cloned_error)}
          onRetry={() => void catalog.refetch()}
          onUse={pickOwnedVoice}
        />
      )
    }
    return (
      <VoiceLibraryDialog
        key={`${group}:${model}`}
        presentation='workspace'
        model={model}
        group={group}
        provider={provider}
        catalogVoices={catalog.data?.voices}
        catalogLoading={catalog.isLoading}
        catalogError={catalog.isError || Boolean(catalog.data?.cloned_error)}
        onRetryCatalog={() => void catalog.refetch()}
        onSelect={(voice: VoiceLibraryItem) => pickVoice(voice, false)}
      />
    )
  }

  const groupOptions = speech.groups.map((item) => ({
    value: item.value,
    label: item.label,
  }))
  const providerOptions = providers.map((value) => ({ value, label: t(value) }))

  const pickers =
    groupOptions.length > 1 || providerOptions.length > 1 ? (
      <div className='flex flex-wrap items-center gap-2'>
        {groupOptions.length > 1 ? (
          <Select
            items={groupOptions}
            value={group}
            onValueChange={(value) => value && setPickedGroup(value)}
          >
            <SelectTrigger
              size='sm'
              aria-label={t('Speech group')}
              className='rounded-full'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {groupOptions.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {providerOptions.length > 1 ? (
          <Select
            items={providerOptions}
            value={provider}
            onValueChange={(value) => value && setPickedProvider(value)}
          >
            <SelectTrigger
              size='sm'
              aria-label={t('Speech provider')}
              className='rounded-full'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providerOptions.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
    ) : null

  return (
    <div className='min-h-0 flex-1 overflow-auto px-4 pb-16 sm:px-8'>
      <div className='mx-auto w-full max-w-[1130px] space-y-10 pt-8 lg:space-y-12 lg:pt-14'>
        <header className='anx-rise flex flex-wrap items-end justify-between gap-x-6 gap-y-4'>
          <div className='max-w-2xl space-y-2.5'>
            <h1 className='text-3xl leading-tight font-semibold tracking-tight sm:text-4xl'>
              {t('Voices')}
            </h1>
            <p className='text-muted-foreground text-sm leading-relaxed text-pretty sm:text-base'>
              {t(
                'Find the voice that feels like them. Make one from a recording or a few words, or take your time browsing thousands of voices.'
              )}
            </p>
          </div>
          {pickers}
        </header>

        <CreateVoiceShowcase />

        <Tabs value={view} onValueChange={setView} className='gap-0'>
          <div className='flex min-h-10 items-center border-b'>
            <TabsList
              variant='line'
              aria-label={t('Voices')}
              className='bg-transparent px-0'
            >
              <TabsTrigger value='explore' className='px-3'>
                <Library aria-hidden='true' />
                {t('Explore')}
              </TabsTrigger>
              <TabsTrigger value='owned' className='px-3'>
                <AudioLines aria-hidden='true' />
                {t('Your voices')}
                {ownedCount ? (
                  <span className='bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] leading-5 font-medium tabular-nums'>
                    {ownedCount}
                  </span>
                ) : null}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value='explore' className='pt-6'>
            {view === 'explore' ? browse(false) : null}
          </TabsContent>
          <TabsContent value='owned' className='pt-6'>
            {view === 'owned' ? browse(true) : null}
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
