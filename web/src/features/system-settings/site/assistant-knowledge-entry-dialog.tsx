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
import { useEffect, useId, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'

import { Dialog } from '@/components/dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Textarea } from '@/components/ui/textarea'

import { SettingsFormGrid } from '../components/settings-form-layout'
import {
  editKnowledgeEntry,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SURFACES,
  KNOWLEDGE_TASKS,
  KNOWLEDGE_PROTOCOLS,
  KNOWLEDGE_VOICE_ORIGINS,
  KNOWLEDGE_REQUIRES,
  knowledgeContentSchema,
  knowledgeErrorKey,
  type AssistantKnowledgeEntry,
} from './assistant-knowledge'
import { AssistantKnowledgeMetadataFields } from './assistant-knowledge-metadata-fields'

const schema = knowledgeContentSchema
  .omit({ kind: true, scope: true, requires: true })
  .extend({
    kind: z.enum(['', ...KNOWLEDGE_KINDS]),
    surfaces: z.array(z.enum(KNOWLEDGE_SURFACES)),
    tasks: z.array(z.enum(KNOWLEDGE_TASKS)),
    protocols: z.array(z.enum(KNOWLEDGE_PROTOCOLS)),
    voice_origins: z.array(z.enum(KNOWLEDGE_VOICE_ORIGINS)),
    requires: z.array(z.enum(KNOWLEDGE_REQUIRES)),
    approve: z.boolean(),
  })
export type KnowledgeEntryFormValues = z.infer<typeof schema>

type AssistantKnowledgeEntryDialogProps = {
  entry: AssistantKnowledgeEntry | null
  disabled: boolean
  onClose: () => void
  onSave: (entry: AssistantKnowledgeEntry) => void
}

export function AssistantKnowledgeEntryDialog(
  props: AssistantKnowledgeEntryDialogProps
) {
  const { t } = useTranslation()
  const formId = useId()
  const [error, setError] = useState('')
  const active = useRef(true)
  const form = useForm<KnowledgeEntryFormValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      title: props.entry?.title ?? '',
      content: props.entry?.content ?? '',
      source_url: props.entry?.source_url ?? '',
      keywords: props.entry?.keywords ?? [],
      kind: props.entry?.kind ?? '',
      surfaces: props.entry?.scope?.surfaces ?? [],
      tasks: props.entry?.scope?.tasks ?? [],
      protocols: props.entry?.scope?.protocols ?? [],
      voice_origins: props.entry?.scope?.voice_origins ?? [],
      requires: props.entry?.requires ?? [],
      approve: Boolean(props.entry?.reviewed_hash),
    },
  })
  const busy = props.disabled || form.formState.isSubmitting
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])

  const handleSubmit = async (values: KnowledgeEntryFormValues) => {
    if (props.disabled) return
    setError('')
    try {
      const scope = {
        ...(values.surfaces.length ? { surfaces: values.surfaces } : {}),
        ...(values.tasks.length ? { tasks: values.tasks } : {}),
        ...(values.protocols.length ? { protocols: values.protocols } : {}),
        ...(values.voice_origins.length
          ? { voice_origins: values.voice_origins }
          : {}),
      }
      const entry = await editKnowledgeEntry(
        props.entry,
        {
          title: values.title,
          content: values.content,
          source_url: values.source_url,
          keywords: values.keywords,
          kind: values.kind || undefined,
          scope: Object.keys(scope).length ? scope : undefined,
          requires: values.requires.length ? values.requires : undefined,
        },
        values.approve
      )
      if (active.current) props.onSave(entry)
    } catch (failure) {
      if (active.current) setError(knowledgeErrorKey(failure))
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose()
      }}
      showCloseButton={!busy}
      title={props.entry ? t('Edit knowledge entry') : t('Add knowledge entry')}
      description={t(
        'Apply this entry to the draft, then use Save Changes to persist the catalog.'
      )}
      footer={
        <>
          <Button
            type='button'
            variant='outline'
            onClick={props.onClose}
            disabled={busy}
          >
            {t('Cancel')}
          </Button>
          <Button type='submit' form={formId} disabled={busy}>
            {busy ? t('Preparing entry...') : t('Apply entry')}
          </Button>
        </>
      }
    >
      <Form {...form}>
        <form
          id={formId}
          noValidate
          onSubmit={(event) => {
            event.stopPropagation()
            void form.handleSubmit(handleSubmit)(event)
          }}
        >
          <SettingsFormGrid>
            <FormField
              control={form.control}
              name='title'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Knowledge title')}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      disabled={busy}
                      onChange={(event) => {
                        field.onChange(event)
                        form.setValue('approve', false)
                      }}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='source_url'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Source page (optional)')}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      disabled={busy}
                      placeholder='/docs/'
                      onChange={(event) => {
                        field.onChange(event)
                        form.setValue('approve', false)
                      }}
                    />
                  </FormControl>
                  <FormDescription>
                    {t(
                      'Use a page on this site without query parameters, or leave empty to cite the title only.'
                    )}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='content'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Public help content')}</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      rows={7}
                      disabled={busy}
                      onChange={(event) => {
                        field.onChange(event)
                        form.setValue('approve', false)
                      }}
                    />
                  </FormControl>
                  <FormDescription>
                    {t(
                      'Only public help belongs here. Never include API keys, credentials, private supplier information, or company data.'
                    )}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='keywords'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Keywords (one per line)')}</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      value={(field.value ?? []).join('\n')}
                      rows={3}
                      disabled={busy}
                      onChange={(event) => {
                        field.onChange(
                          event.target.value === ''
                            ? []
                            : event.target.value.split('\n')
                        )
                        form.setValue('approve', false)
                      }}
                    />
                  </FormControl>
                  <FormDescription>
                    {t(
                      'Use up to 20 keywords, with at most 40 characters each.'
                    )}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <AssistantKnowledgeMetadataFields disabled={busy} />
            <FormField
              control={form.control}
              name='approve'
              render={({ field }) => (
                <FormItem className='flex items-start gap-3'>
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={busy}
                    />
                  </FormControl>
                  <div className='space-y-1'>
                    <FormLabel>
                      {t(
                        'I checked that this content is public and may be used by the assistant'
                      )}
                    </FormLabel>
                    <FormDescription>
                      {t(
                        'Leave unchecked to keep changes as a draft. Editing approved content requires a new review.'
                      )}
                    </FormDescription>
                  </div>
                </FormItem>
              )}
            />
            {error && (
              <Alert variant='destructive'>
                <AlertDescription>{t(error)}</AlertDescription>
              </Alert>
            )}
          </SettingsFormGrid>
        </form>
      </Form>
    </Dialog>
  )
}
