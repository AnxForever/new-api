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
import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { MultiSelect, type Option } from '@/components/multi-select'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'

import type { KnowledgeEntryFormValues } from './assistant-knowledge-entry-dialog'

export function AssistantKnowledgeMetadataFields(props: { disabled: boolean }) {
  const { t } = useTranslation()
  const form = useFormContext<KnowledgeEntryFormValues>()
  const groups: {
    name: 'surfaces' | 'tasks' | 'protocols' | 'voice_origins' | 'requires'
    label: string
    options: Option[]
  }[] = [
    {
      name: 'surfaces',
      label: t('Applicable surfaces'),
      options: [
        { value: 'site', label: t('This site') },
        { value: 'third_party', label: t('Third-party client') },
        { value: 'official_account', label: t('Official account') },
      ],
    },
    {
      name: 'tasks',
      label: t('Applicable voice tasks'),
      options: [
        { value: 'voice_adjust', label: t('Adjust a voice') },
        { value: 'voice_clone', label: t('Clone a voice') },
        { value: 'voice_library', label: t('Browse the voice library') },
        { value: 'voice_client', label: t('Use a voice in a client') },
        { value: 'voice_troubleshoot', label: t('Resolve voice errors') },
      ],
    },
    {
      name: 'protocols',
      label: t('Applicable protocols'),
      options: [
        { value: 'openai_tts', label: t('OpenAI-compatible TTS') },
        { value: 'elevenlabs', label: t('ElevenLabs API') },
      ],
    },
    {
      name: 'voice_origins',
      label: t('Applicable voice origins'),
      options: [
        { value: 'own_clone', label: t('Own cloned voice') },
        { value: 'site_public_clone', label: t('Public clone on this site') },
        { value: 'external_shared', label: t('External shared voice') },
        { value: 'preset', label: t('Preset voice') },
      ],
    },
    {
      name: 'requires',
      label: t('Clarify before answering'),
      options: [
        { value: 'customization_goal', label: t('Customization goal') },
        { value: 'client_protocol', label: t('Client protocol') },
        { value: 'voice_origin', label: t('Voice origin') },
      ],
    },
  ]

  return (
    <>
      <FormField
        control={form.control}
        name='kind'
        render={({ field }) => (
          <FormItem>
            <FormLabel>{t('Knowledge type')}</FormLabel>
            <FormControl>
              <NativeSelect
                {...field}
                disabled={props.disabled}
                className='w-full'
                onChange={(event) => {
                  field.onChange(event)
                  form.setValue('approve', false)
                }}
              >
                <NativeSelectOption value=''>
                  {t('General (no type)')}
                </NativeSelectOption>
                <NativeSelectOption value='answer'>
                  {t('Answer')}
                </NativeSelectOption>
                <NativeSelectOption value='procedure'>
                  {t('Procedure')}
                </NativeSelectOption>
                <NativeSelectOption value='conditions'>
                  {t('Conditions')}
                </NativeSelectOption>
                <NativeSelectOption value='troubleshooting'>
                  {t('Troubleshooting')}
                </NativeSelectOption>
              </NativeSelect>
            </FormControl>
            <FormDescription>
              {t(
                'Unselected conditions are general guidance, not proof of current permissions or availability.'
              )}
            </FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />
      {groups.map((group) => (
        <FormField
          key={group.name}
          control={form.control}
          name={group.name}
          render={({ field }) => (
            <FormItem>
              <FormLabel>{group.label}</FormLabel>
              <FormControl>
                <MultiSelect
                  selected={field.value}
                  options={group.options}
                  placeholder={group.label}
                  allowCreate={false}
                  disabled={props.disabled}
                  className='w-full max-w-full min-w-0'
                  onChange={(values) => {
                    field.onChange(values)
                    form.setValue('approve', false)
                  }}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ))}
    </>
  )
}
