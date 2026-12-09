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
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'

import type { CloneQuotaLeft } from './details-panel'

interface CloneSubmitPanelProps {
  quota: CloneQuotaLeft | null
  isAdmin: boolean
  blocked: string
  submitting: boolean
  canSubmit: boolean
  rightsConfirmed?: boolean
  onRightsConfirmedChange: (confirmed: boolean) => void
  onBack?: () => void
  onSubmit: () => void
}

export function CloneSubmitPanel(props: CloneSubmitPanelProps) {
  const { t } = useTranslation()

  const wizard = Boolean(props.onBack)
  let quotaDescription = null
  if (props.quota) {
    if (props.quota.edits === null) {
      quotaDescription = (
        <div className='text-muted-foreground space-y-1 text-xs'>
          <p>
            {t(
              'Fish does not publish fixed account slot or monthly edit limits. Your personal voice and 30-day operation limits still apply.'
            )}
          </p>
          {!props.isAdmin ? (
            <p>
              {t(
                'You can create {{clones}} more, and do {{ops}} more in 30 days',
                {
                  clones: props.quota.clones,
                  ops: props.quota.ops,
                }
              )}
            </p>
          ) : null}
        </div>
      )
    } else {
      let budgetText = ''
      if (props.isAdmin) {
        budgetText = t(
          'This month’s official clone budget has {{edits}} left. Admins are exempt from the per-user voice limit.',
          { edits: props.quota.edits }
        )
      } else {
        budgetText = t(
          'This month’s official clone budget has {{edits}} left; you can create {{clones}} more official voices.',
          { edits: props.quota.edits, clones: props.quota.clones }
        )
      }
      quotaDescription = (
        <p className='text-muted-foreground text-xs'>{budgetText}</p>
      )
    }
  }
  const content = (
    <>
      {props.rightsConfirmed !== undefined && (
        <div className='flex items-start gap-2.5'>
          <Checkbox
            id='clone-confirm-rights'
            aria-labelledby='clone-confirm-rights-label'
            className='mt-0.5'
            checked={props.rightsConfirmed}
            onCheckedChange={props.onRightsConfirmedChange}
            disabled={props.submitting}
          />
          <Label
            id='clone-confirm-rights-label'
            htmlFor='clone-confirm-rights'
            className='leading-normal'
          >
            {t('I confirm that I have permission to clone this voice.')}
          </Label>
        </div>
      )}

      {quotaDescription}

      {props.blocked ? (
        <p className='text-xs text-amber-600 dark:text-amber-400'>
          {props.blocked}
        </p>
      ) : null}
    </>
  )

  const saveLabel = wizard ? t('Save this voice') : t('Create the clone')
  const save = (
    <Button
      type='button'
      size={wizard ? 'lg' : 'default'}
      className={
        wizard
          ? 'min-h-11 flex-1 @2xl/clone:min-h-9 @2xl/clone:flex-none'
          : 'w-full'
      }
      onClick={props.onSubmit}
      disabled={!props.canSubmit || props.submitting}
    >
      {props.submitting ? (
        <>
          <Loader2 className='size-4 animate-spin' aria-hidden='true' />
          {t('Creating the clone…')}
        </>
      ) : (
        saveLabel
      )}
    </Button>
  )

  if (wizard) {
    return (
      <Card size='sm' className='gap-0 py-0'>
        <CardContent className='space-y-4 px-5 py-5'>
          {content}
          <div className='flex flex-wrap justify-end gap-2 border-t pt-4'>
            <Button
              type='button'
              size='lg'
              variant='outline'
              className='min-h-11'
              onClick={props.onBack}
              disabled={props.submitting}
            >
              {t('Back')}
            </Button>
            {save}
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('3. Create the clone')}</CardTitle>
        <CardDescription>
          {t(
            'The official engine receives the recording as-is. Creation usually finishes in a few seconds.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        {content}
        {save}
      </CardContent>
    </Card>
  )
}
