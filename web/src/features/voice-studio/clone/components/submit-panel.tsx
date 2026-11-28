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

import type { CloneQuotaLeft } from './details-panel'

interface CloneSubmitPanelProps {
  quota: CloneQuotaLeft | null
  isAdmin: boolean
  blocked: string
  submitting: boolean
  canSubmit: boolean
  onSubmit: () => void
}

export function CloneSubmitPanel(props: CloneSubmitPanelProps) {
  const { t } = useTranslation()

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
        {props.quota ? (
          <p className='text-muted-foreground text-xs'>
            {props.isAdmin
              ? t(
                  'This month’s official clone budget has {{edits}} left. Admins are exempt from the per-user voice limit.',
                  { edits: props.quota.edits }
                )
              : t(
                  'This month’s official clone budget has {{edits}} left; you can create {{clones}} more official voices.',
                  { edits: props.quota.edits, clones: props.quota.clones }
                )}
          </p>
        ) : null}

        {props.blocked ? (
          <p className='text-xs text-amber-600 dark:text-amber-400'>
            {props.blocked}
          </p>
        ) : null}

        <Button
          type='button'
          className='w-full'
          onClick={props.onSubmit}
          disabled={!props.canSubmit || props.submitting}
        >
          {props.submitting ? (
            <>
              <Loader2 className='size-4 animate-spin' aria-hidden='true' />
              {t('Creating the clone…')}
            </>
          ) : (
            t('Create the clone')
          )}
        </Button>
      </CardContent>
    </Card>
  )
}
