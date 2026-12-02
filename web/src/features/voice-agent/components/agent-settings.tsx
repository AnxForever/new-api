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
import { useTranslation } from 'react-i18next'

import { VoicePicker } from '@/components/elevenlabs/voice-picker'
import { ModelGroupSelector } from '@/components/model-group-selector'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'

import type { useAgentOptions } from '../hooks/use-agent-options'
import type { AgentDraft } from '../lib/draft'

type AgentSettingsProps = {
  draft: AgentDraft
  options: ReturnType<typeof useAgentOptions>
  onChange: (patch: Partial<AgentDraft>) => void
}

export function AgentSettings({
  draft,
  options,
  onChange,
}: AgentSettingsProps) {
  const { t } = useTranslation()

  return (
    <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain'>
      <div className='mx-auto grid w-full max-w-7xl items-start gap-6 px-4 py-5 sm:px-6 sm:py-7 @3xl/content:grid-cols-[minmax(0,1fr)_18rem] @5xl/content:grid-cols-[minmax(0,1fr)_20rem]'>
        <section className='min-w-0 space-y-5'>
          <div className='max-w-sm space-y-2'>
            <Label htmlFor='agent-name'>{t('Name')}</Label>
            <Input
              id='agent-name'
              value={draft.name}
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='agent-prompt'>{t('System Prompt')}</Label>
            <Textarea
              id='agent-prompt'
              className='field-sizing-fixed h-44 max-h-none resize-y rounded-xl p-3 leading-relaxed sm:p-4 @3xl/content:h-[clamp(14rem,42svh,26rem)]'
              value={draft.prompt}
              onChange={(event) => onChange({ prompt: event.target.value })}
            />
          </div>
        </section>

        <aside aria-label={t('Settings')} className='min-w-0 space-y-5'>
          <div className='space-y-2'>
            <h2 className='text-sm font-medium'>{t('Voice')}</h2>
            <VoicePicker
              value={options.voice?.voice_id ?? ''}
              groups={[
                {
                  label: t('Voice'),
                  items: options.voices.map((voice) => ({
                    value: voice.voice_id,
                    label: voice.name,
                    keywords: Object.values(voice.labels ?? {}),
                  })),
                },
              ]}
              onValueChange={(voiceId) => onChange({ voiceId })}
              disabled={!options.voices.length}
            />
            {options.voiceQuery.isError && (
              <Button
                variant='ghost'
                size='sm'
                onClick={() => void options.voiceQuery.refetch()}
              >
                {t('Retry')}
              </Button>
            )}
            {!options.voiceQuery.isError &&
              options.speechModel &&
              !options.voiceQuery.isLoading &&
              !options.voice && (
                <p className='text-muted-foreground text-xs'>
                  {t(
                    'No compatible voices are available for this speech model.'
                  )}
                </p>
              )}
          </div>

          {options.groupQuery.isError && (
            <Button
              variant='outline'
              size='sm'
              onClick={() => void options.groupQuery.refetch()}
            >
              {t('Retry')}
            </Button>
          )}

          <fieldset className='min-w-0 space-y-2'>
            <legend className='text-sm font-medium'>{t('Chat')}</legend>
            <ModelGroupSelector
              className='w-full max-w-none'
              groups={options.groups}
              models={options.chatModels}
              selectedGroup={options.chatGroup}
              selectedModel={options.chatModel}
              disabled={options.groupQuery.isLoading || !options.groups.length}
              onGroupChange={(chatGroup) =>
                onChange({ chatGroup, chatModel: '' })
              }
              onModelChange={(chatModel) => onChange({ chatModel })}
            />
            {options.chatQuery.isError && (
              <Button
                variant='ghost'
                size='sm'
                onClick={() => void options.chatQuery.refetch()}
              >
                {t('Retry')}
              </Button>
            )}
            {!options.chatQuery.isError &&
              options.chatGroup &&
              !options.chatQuery.isLoading &&
              !options.chatModel && (
                <p className='text-muted-foreground text-xs'>
                  {t('No models available')}
                </p>
              )}
          </fieldset>

          <fieldset className='min-w-0 space-y-2'>
            <legend className='text-sm font-medium'>{t('Speech group')}</legend>
            <ModelGroupSelector
              className='w-full max-w-none'
              groups={options.groups}
              models={options.speechModels}
              selectedGroup={options.speechGroup}
              selectedModel={options.speechModel}
              disabled={options.groupQuery.isLoading || !options.groups.length}
              onGroupChange={(speechGroup) =>
                onChange({ speechGroup, speechModel: '', voiceId: '' })
              }
              onModelChange={(speechModel) =>
                onChange({ speechModel, voiceId: '' })
              }
            />
            {options.speechQuery.isError && (
              <Button
                variant='ghost'
                size='sm'
                onClick={() => void options.speechQuery.refetch()}
              >
                {t('Retry')}
              </Button>
            )}
            {!options.speechQuery.isError &&
              options.speechGroup &&
              !options.speechQuery.isLoading &&
              !options.speechModel && (
                <p className='text-muted-foreground text-xs'>
                  {t('No models available')}
                </p>
              )}
          </fieldset>
        </aside>
      </div>
    </div>
  )
}
