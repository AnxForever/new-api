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
import { zodResolver } from '@hookform/resolvers/zod'
import type { TFunction } from 'i18next'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'

import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

import { FormDirtyIndicator } from '../components/form-dirty-indicator'
import { FormNavigationGuard } from '../components/form-navigation-guard'
import { SettingsCard } from '../components/settings-card'
import {
  SettingsForm,
  SettingsFormGrid,
  SettingsSwitchContent,
  SettingsSwitchItem,
} from '../components/settings-form-layout'
import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import { useSettingsForm } from '../hooks/use-settings-form'
import { useUpdateOption } from '../hooks/use-update-option'
import type { AssistantSettings } from '../types'
import { safeNumberFieldProps } from '../utils/numeric-field'
import {
  knowledgeErrorKey,
  parseKnowledgeEntries,
  validateKnowledgeReviews,
} from './assistant-knowledge'
import { AssistantKnowledgeEditor } from './assistant-knowledge-editor'

type AssistantSettingsSectionProps = {
  defaultValues: AssistantSettings
}

function assistantIntegerSchema(min: number, max: number, t: TFunction) {
  const error = t('Enter a whole number between {{min}} and {{max}}', {
    min,
    max,
  })
  return z.number({ error }).int(error).min(min, error).max(max, error)
}

export function AssistantSettingsSection(props: AssistantSettingsSectionProps) {
  const { t } = useTranslation()
  const updateOption = useUpdateOption()
  const [batchSaving, setBatchSaving] = useState(false)
  const temperatureError = t('Enter a number between {{min}} and {{max}}', {
    min: 0,
    max: 2,
  })
  const schema = z.object({
    assistant_setting: z.object({
      enabled: z.boolean(),
      knowledge_enabled: z.boolean(),
      knowledge_entries: z.string(),
      model: z.string().trim().min(1, t('Model name is required')),
      group: z.string().trim().min(1, t('Group is required')),
      channel_id: assistantIntegerSchema(0, Number.MAX_SAFE_INTEGER, t),
      daily_limit: assistantIntegerSchema(0, 1000, t),
      max_tool_rounds: assistantIntegerSchema(0, 5, t),
      max_history_messages: assistantIntegerSchema(1, 30, t),
      max_input_chars: assistantIntegerSchema(200, 8000, t),
      max_output_tokens: assistantIntegerSchema(64, 4096, t),
      max_concurrent: assistantIntegerSchema(1, 500, t),
      allow_write_actions: z.boolean(),
      confirm_ttl_seconds: assistantIntegerSchema(60, 900, t),
      temperature: z
        .number({ error: temperatureError })
        .min(0, temperatureError)
        .max(2, temperatureError),
      request_timeout_seconds: assistantIntegerSchema(10, 300, t),
      support_enabled: z.boolean(),
      support_cooldown_minutes: assistantIntegerSchema(1, 1440, t),
      system_prompt: z.string(),
    }),
  })
  type FormValues = z.infer<typeof schema>
  type NumericName = {
    [
      K in keyof FormValues['assistant_setting']
    ]: FormValues['assistant_setting'][K] extends number ? K : never
  }[keyof FormValues['assistant_setting']]

  const {
    form,
    handleSubmit,
    handleReset,
    isDirty,
    isSubmitting: formSubmitting,
  } = useSettingsForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      assistant_setting: {
        enabled: props.defaultValues['assistant_setting.enabled'],
        knowledge_enabled:
          props.defaultValues['assistant_setting.knowledge_enabled'],
        knowledge_entries:
          props.defaultValues['assistant_setting.knowledge_entries'],
        model: props.defaultValues['assistant_setting.model'],
        group: props.defaultValues['assistant_setting.group'],
        channel_id: props.defaultValues['assistant_setting.channel_id'],
        daily_limit: props.defaultValues['assistant_setting.daily_limit'],
        max_tool_rounds:
          props.defaultValues['assistant_setting.max_tool_rounds'],
        max_history_messages:
          props.defaultValues['assistant_setting.max_history_messages'],
        max_input_chars:
          props.defaultValues['assistant_setting.max_input_chars'],
        max_output_tokens:
          props.defaultValues['assistant_setting.max_output_tokens'],
        max_concurrent: props.defaultValues['assistant_setting.max_concurrent'],
        allow_write_actions:
          props.defaultValues['assistant_setting.allow_write_actions'],
        confirm_ttl_seconds:
          props.defaultValues['assistant_setting.confirm_ttl_seconds'],
        temperature: props.defaultValues['assistant_setting.temperature'],
        request_timeout_seconds:
          props.defaultValues['assistant_setting.request_timeout_seconds'],
        support_enabled:
          props.defaultValues['assistant_setting.support_enabled'] ?? false,
        support_cooldown_minutes:
          props.defaultValues['assistant_setting.support_cooldown_minutes'] ??
          10,
        system_prompt: props.defaultValues['assistant_setting.system_prompt'],
      },
    },
    onSubmit: async (values, changedFields) => {
      setBatchSaving(true)
      try {
        const knowledgeKey = 'assistant_setting.knowledge_entries'
        if (
          knowledgeKey in changedFields ||
          changedFields['assistant_setting.knowledge_enabled'] === true ||
          (changedFields['assistant_setting.enabled'] === true &&
            values.assistant_setting.knowledge_enabled)
        ) {
          try {
            await validateKnowledgeReviews(
              parseKnowledgeEntries(values.assistant_setting.knowledge_entries)
            )
          } catch (failure) {
            form.setError('assistant_setting.knowledge_entries', {
              message: t(knowledgeErrorKey(failure)),
            })
            throw failure
          }
        }
        const enabledKey = 'assistant_setting.enabled'
        const knowledgeEnabledKey = 'assistant_setting.knowledge_enabled'
        // Disable before changing other settings; enable only after they save.
        const updates = Object.entries(changedFields).filter(
          ([key]) => key !== enabledKey && key !== knowledgeEnabledKey
        )
        for (const toggleKey of [knowledgeEnabledKey, enabledKey]) {
          if (!(toggleKey in changedFields)) continue
          const enabledUpdate: [string, unknown] = [
            toggleKey,
            changedFields[toggleKey],
          ]
          if (changedFields[toggleKey] === true) updates.push(enabledUpdate)
          else updates.unshift(enabledUpdate)
        }
        for (const [key, value] of updates) {
          await updateOption.mutateAsync({ key, value: String(value) })
        }
      } finally {
        setBatchSaving(false)
      }
    },
  })
  const isSubmitting = formSubmitting || batchSaving

  const numericGroups: {
    title: string
    fields: {
      name: NumericName
      label: string
      min: number
      max: number
      step?: number
      description?: string
    }[]
  }[] = [
    {
      title: t('Assistant limits'),
      fields: [
        {
          name: 'daily_limit',
          label: t('Daily questions per user'),
          min: 0,
          max: 1000,
          description: t('Set to 0 to stop accepting questions.'),
        },
        {
          name: 'max_tool_rounds',
          label: t('Maximum tool rounds'),
          min: 0,
          max: 5,
        },
        {
          name: 'max_history_messages',
          label: t('Maximum history messages'),
          min: 1,
          max: 30,
        },
        {
          name: 'max_input_chars',
          label: t('Maximum input characters'),
          min: 200,
          max: 8000,
        },
        {
          name: 'max_output_tokens',
          label: t('Maximum output tokens'),
          min: 64,
          max: 4096,
        },
        {
          name: 'max_concurrent',
          label: t('Maximum concurrent questions'),
          min: 1,
          max: 500,
        },
      ],
    },
    {
      title: t('Advanced settings'),
      fields: [
        {
          name: 'temperature',
          label: t('Temperature'),
          min: 0,
          max: 2,
          step: 0.1,
        },
        {
          name: 'request_timeout_seconds',
          label: t('Request timeout (seconds)'),
          min: 10,
          max: 300,
        },
      ],
    },
  ]

  return (
    <>
      <FormNavigationGuard when={isDirty && !isSubmitting} />
      <FormDirtyIndicator isDirty={isDirty} />
      <SettingsSection title={t('AI Assistant')}>
        <Form {...form}>
          <SettingsForm
            noValidate
            onSubmit={(event) => void handleSubmit(event).catch(() => {})}
          >
            <SettingsPageFormActions
              onSave={() => void handleSubmit().catch(() => {})}
              onReset={handleReset}
              isSaving={isSubmitting}
              isSaveDisabled={!isDirty}
              isResetDisabled={!isDirty || isSubmitting}
            />
            <SettingsCard title={t('Assistant configuration')}>
              <SettingsFormGrid>
                <FormField
                  control={form.control}
                  name='assistant_setting.enabled'
                  render={({ field }) => (
                    <SettingsSwitchItem>
                      <SettingsSwitchContent>
                        <FormLabel>{t('Enable AI Assistant')}</FormLabel>
                        <FormDescription>
                          {t(
                            'The site pays for assistant usage. Verify model tool support before enabling.'
                          )}
                        </FormDescription>
                      </SettingsSwitchContent>
                      <FormControl>
                        <Switch
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                    </SettingsSwitchItem>
                  )}
                />
                {(
                  [
                    { name: 'model', label: t('Model') },
                    { name: 'group', label: t('Group') },
                  ] as const
                ).map((item) => (
                  <FormField
                    key={item.name}
                    control={form.control}
                    name={`assistant_setting.${item.name}`}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{item.label}</FormLabel>
                        <FormControl>
                          <Input {...field} disabled={isSubmitting} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                ))}
                <FormField
                  control={form.control}
                  name='assistant_setting.channel_id'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Channel ID')}</FormLabel>
                      <FormControl>
                        <Input
                          type='number'
                          min={0}
                          step={1}
                          {...safeNumberFieldProps(field)}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                      <FormDescription>
                        {t('Use 0 to select a channel automatically.')}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SettingsFormGrid>
            </SettingsCard>
            <SettingsCard
              title={t('Assistant knowledge')}
              description={t(
                'Only reviewed public help is available to the assistant. Existing FAQ settings are managed separately.'
              )}
            >
              <SettingsFormGrid>
                <FormField
                  control={form.control}
                  name='assistant_setting.knowledge_enabled'
                  render={({ field }) => (
                    <SettingsSwitchItem>
                      <SettingsSwitchContent>
                        <FormLabel>{t('Use reviewed knowledge')}</FormLabel>
                        <FormDescription>
                          {t(
                            'Keep disabled until the public entries have been reviewed and saved.'
                          )}
                        </FormDescription>
                      </SettingsSwitchContent>
                      <FormControl>
                        <Switch
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                    </SettingsSwitchItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name='assistant_setting.knowledge_entries'
                  render={({ field }) => (
                    <FormItem data-settings-form-span='full'>
                      <AssistantKnowledgeEditor
                        value={field.value}
                        onChange={field.onChange}
                        disabled={isSubmitting}
                      />
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SettingsFormGrid>
            </SettingsCard>
            <SettingsCard
              title={t('Human support')}
              description={t(
                'Let users leave a question with screenshots for the operator after an unsolved answer.'
              )}
            >
              <SettingsFormGrid>
                <FormField
                  control={form.control}
                  name='assistant_setting.support_enabled'
                  render={({ field }) => (
                    <SettingsSwitchItem>
                      <SettingsSwitchContent>
                        <FormLabel>{t('Enable human support')}</FormLabel>
                        <FormDescription>
                          {t(
                            'Tickets are queued in the support inbox. The assistant pauses for the cooldown below afterwards.'
                          )}
                        </FormDescription>
                      </SettingsSwitchContent>
                      <FormControl>
                        <Switch
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                    </SettingsSwitchItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name='assistant_setting.support_cooldown_minutes'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        {t('Human support cooldown (minutes)')}
                      </FormLabel>
                      <FormControl>
                        <Input
                          type='number'
                          min={1}
                          max={1440}
                          step={1}
                          {...safeNumberFieldProps(field)}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                      <FormDescription>
                        {t(
                          'During the cooldown the assistant replies with a fixed message instead of calling the model.'
                        )}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SettingsFormGrid>
            </SettingsCard>
            {numericGroups.map((group) => (
              <SettingsCard key={group.title} title={group.title}>
                <SettingsFormGrid>
                  {group.fields.map((item) => (
                    <FormField
                      key={item.name}
                      control={form.control}
                      name={`assistant_setting.${item.name}`}
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{item.label}</FormLabel>
                          <FormControl>
                            <Input
                              type='number'
                              min={item.min}
                              max={item.max}
                              step={item.step ?? 1}
                              {...safeNumberFieldProps(field)}
                              disabled={isSubmitting}
                            />
                          </FormControl>
                          {item.description && (
                            <FormDescription>
                              {item.description}
                            </FormDescription>
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  ))}
                </SettingsFormGrid>
              </SettingsCard>
            ))}
            <SettingsCard title={t('Security')}>
              <SettingsFormGrid>
                <FormField
                  control={form.control}
                  name='assistant_setting.allow_write_actions'
                  render={({ field }) => (
                    <SettingsSwitchItem>
                      <SettingsSwitchContent>
                        <FormLabel>{t('Allow API key creation')}</FormLabel>
                        <FormDescription>
                          {t(
                            'Users must confirm each proposed API key before it is created.'
                          )}
                        </FormDescription>
                      </SettingsSwitchContent>
                      <FormControl>
                        <Switch
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                    </SettingsSwitchItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name='assistant_setting.confirm_ttl_seconds'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        {t('Confirmation expiry (seconds)')}
                      </FormLabel>
                      <FormControl>
                        <Input
                          type='number'
                          min={60}
                          max={900}
                          step={1}
                          {...safeNumberFieldProps(field)}
                          disabled={isSubmitting}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SettingsFormGrid>
            </SettingsCard>
            <FormField
              control={form.control}
              name='assistant_setting.system_prompt'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('System prompt')}</FormLabel>
                  <FormControl>
                    <Textarea {...field} rows={6} disabled={isSubmitting} />
                  </FormControl>
                  <FormDescription>
                    {t(
                      'Leave empty to use the built-in assistant instructions. Never include credentials.'
                    )}
                  </FormDescription>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    disabled={isSubmitting || field.value === ''}
                    onClick={() =>
                      form.setValue('assistant_setting.system_prompt', '', {
                        shouldDirty: true,
                      })
                    }
                  >
                    {t('Restore defaults')}
                  </Button>
                  <FormMessage />
                </FormItem>
              )}
            />
          </SettingsForm>
        </Form>
      </SettingsSection>
    </>
  )
}
