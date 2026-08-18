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
import { useQuery } from '@tanstack/react-query'
import { Copy } from 'lucide-react'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { CopyButton } from '@/components/copy-button'
import {
  SideDrawerSection,
  sideDrawerContentClassName,
  sideDrawerFooterClassName,
  sideDrawerFormClassName,
  sideDrawerHeaderClassName,
} from '@/components/drawer-layout'
import { MultiSelect } from '@/components/multi-select'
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
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { getGroups } from '@/features/users/api'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { getCurrencyDisplay, getCurrencyLabel } from '@/lib/currency'
import { getEditableQuotaStep, parseQuotaFromDollars } from '@/lib/format'

import { generateInvitationCodes } from '../api'
import {
  ERROR_MESSAGES,
  INVITATION_CODE_VALIDATION,
  SUCCESS_MESSAGES,
} from '../constants'
import {
  INVITATION_CODE_FORM_DEFAULT_VALUES,
  getInvitationCodeFormSchema,
  type InvitationCodeFormValues,
} from '../lib/invitation-form'
import { useInvitationCodes } from './invitation-codes-provider'

type InvitationCodesGenerateDrawerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function InvitationCodesGenerateDrawer({
  open,
  onOpenChange,
}: InvitationCodesGenerateDrawerProps) {
  const { t } = useTranslation()
  const { triggerRefresh } = useInvitationCodes()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [generatedCodes, setGeneratedCodes] = useState<string[] | null>(null)
  const { copyToClipboard } = useCopyToClipboard({ notify: false })

  // 分组列表来源与用户编辑页一致（GroupRatio 已配置的分组）
  const { data: groupsData } = useQuery({
    queryKey: ['groups'],
    queryFn: getGroups,
    staleTime: 5 * 60 * 1000,
  })
  const groups = groupsData?.data || []

  const form = useForm<InvitationCodeFormValues>({
    resolver: zodResolver(getInvitationCodeFormSchema(t)),
    defaultValues: INVITATION_CODE_FORM_DEFAULT_VALUES,
  })

  const handleOpenChange = (isOpen: boolean) => {
    onOpenChange(isOpen)
    if (!isOpen) {
      form.reset()
      setGeneratedCodes(null)
    }
  }

  const onSubmit = async (data: InvitationCodeFormValues) => {
    setIsSubmitting(true)
    try {
      const result = await generateInvitationCodes({
        count: data.count,
        quota: parseQuotaFromDollars(data.quota_dollars),
        remark: data.remark.trim(),
        usable_groups: data.usable_groups,
      })
      if (result.success) {
        toast.success(t(SUCCESS_MESSAGES.INVITATION_CODES_CREATED))
        setGeneratedCodes(result.data || [])
        triggerRefresh()
      } else {
        toast.error(result.message || t(ERROR_MESSAGES.CREATE_FAILED))
      }
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleCopyAll = async () => {
    if (!generatedCodes?.length) return
    const success = await copyToClipboard(generatedCodes.join('\n'))
    if (success) {
      toast.success(t(SUCCESS_MESSAGES.COPY_ALL_SUCCESS))
    }
  }

  const handleDone = () => {
    handleOpenChange(false)
  }

  const { meta: currencyMeta } = getCurrencyDisplay()
  const currencyLabel = getCurrencyLabel()
  const tokensOnly = currencyMeta.kind === 'tokens'
  const quotaStep = getEditableQuotaStep()
  const quotaLabel = t('Quota ({{currency}})', { currency: currencyLabel })
  const quotaPlaceholder = tokensOnly
    ? t('Enter quota in tokens')
    : t('Enter quota in {{currency}}', { currency: currencyLabel })

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent className={sideDrawerContentClassName('sm:max-w-[520px]')}>
        <SheetHeader className={sideDrawerHeaderClassName()}>
          <SheetTitle>{t('Generate Invitation Codes')}</SheetTitle>
          <SheetDescription>
            {generatedCodes
              ? t(
                  'Copy the generated codes and share them with invitees. Each code can be used once.'
                )
              : t(
                  'Generate invitation code(s) for registration. Each code grants its quota when used.'
                )}
          </SheetDescription>
        </SheetHeader>

        {generatedCodes ? (
          <div className={sideDrawerFormClassName()}>
            <SideDrawerSection>
              <ul className='divide-border overflow-hidden rounded-lg border'>
                {generatedCodes.map((code) => (
                  <li
                    key={code}
                    className='hover:bg-muted/50 flex items-center justify-between gap-2 border-b px-3 py-2 last:border-b-0'
                  >
                    <span className='font-mono text-sm'>{code}</span>
                    <CopyButton
                      value={code}
                      tooltip={t('Copy code')}
                      aria-label={t('Copy invitation code {{code}}', { code })}
                    />
                  </li>
                ))}
              </ul>
            </SideDrawerSection>
          </div>
        ) : (
          <Form {...form}>
            <form
              id='invitation-code-form'
              onSubmit={form.handleSubmit(onSubmit)}
              className={sideDrawerFormClassName()}
            >
              <SideDrawerSection>
                <FormField
                  control={form.control}
                  name='count'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Quantity')}</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          type='number'
                          min={INVITATION_CODE_VALIDATION.COUNT_MIN}
                          max={INVITATION_CODE_VALIDATION.COUNT_MAX}
                          placeholder={t('Number of codes to create')}
                          onChange={(e) =>
                            field.onChange(
                              Number.parseInt(e.target.value, 10) || 1
                            )
                          }
                        />
                      </FormControl>
                      <FormDescription>
                        {t('Create multiple invitation codes at once (1-100)')}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name='quota_dollars'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{quotaLabel}</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          type='number'
                          step={quotaStep}
                          placeholder={quotaPlaceholder}
                          onChange={(e) =>
                            field.onChange(
                              Number.parseFloat(e.target.value) || 0
                            )
                          }
                        />
                      </FormControl>
                      <FormDescription>
                        {tokensOnly
                          ? t('Enter the quota amount in tokens')
                          : t('Enter the quota amount in {{currency}}', {
                              currency: currencyLabel,
                            })}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name='remark'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Remark')}</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder={t('Optional remark')} />
                      </FormControl>
                      <FormDescription>
                        {t('Remark for this batch of invitation codes')}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name='usable_groups'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Usable Groups')}</FormLabel>
                      <FormControl>
                        <MultiSelect
                          options={groups.map((group) => ({
                            value: group,
                            label: group,
                          }))}
                          selected={field.value}
                          onChange={field.onChange}
                          placeholder={t(
                            'Select the groups granted on registration'
                          )}
                        />
                      </FormControl>
                      <FormDescription>
                        {t(
                          'Users who register with these codes can additionally use the selected groups.'
                        )}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SideDrawerSection>
            </form>
          </Form>
        )}
        <SheetFooter className={sideDrawerFooterClassName()}>
          <SheetClose render={<Button variant='outline' />}>
            {t('Close')}
          </SheetClose>
          {generatedCodes ? (
            <>
              <Button variant='outline' onClick={handleCopyAll}>
                <Copy className='h-4 w-4' />
                {t('Copy All')}
              </Button>
              <Button onClick={handleDone}>{t('Done')}</Button>
            </>
          ) : (
            <Button
              form='invitation-code-form'
              type='submit'
              disabled={isSubmitting}
            >
              {isSubmitting ? t('Creating...') : t('Generate')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
