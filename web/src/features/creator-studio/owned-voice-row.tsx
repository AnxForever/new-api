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
import {
  Archive,
  Copy,
  Globe,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Trash2,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { formatVoiceLabels } from '@/features/playground/lib/voice/voice-library-labels'
import type { VoiceOption } from '@/features/playground/types'
import { getAvatarColorClass } from '@/lib/colors'
import { cn } from '@/lib/utils'

export function OwnedVoiceRow(props: {
  voice: VoiceOption
  enabling: boolean
  busy: boolean
  onUse: () => void
  onEnable: () => void
  onEdit: () => void
  onCopyId: () => void
  onToggleVisibility: () => void
  onStow: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const voice = props.voice
  const officialClone = voice.engine === 'official'
  // Only a finished official clone of the caller's own can be renamed or put
  // away; the upstream keeps the rest read-only.
  const manageable =
    voice.owned_by_me === true && officialClone && voice.status === 'done'
  const stowed = voice.status === 'stowed'
  const canEnable = stowed && (voice.owned_by_me || voice.can_delete)
  const labels = formatVoiceLabels(voice.labels, t)
  const initial = [...voice.name.trim()][0]?.toUpperCase() ?? '·'

  let status: { label: string; variant: 'secondary' | 'destructive' } | null =
    null
  if (voice.status === 'processing') {
    status = { label: t('Processing'), variant: 'secondary' }
  } else if (voice.status === 'failed') {
    status = { label: t('Failed'), variant: 'destructive' }
  } else if (stowed) {
    status = { label: t('Stowed'), variant: 'secondary' }
  }

  let primary = (
    <Button
      size='sm'
      variant='outline'
      className='rounded-full px-4'
      disabled={voice.status !== 'done' || voice.verification_required === true}
      onClick={props.onUse}
    >
      {t('Use')}
    </Button>
  )
  if (canEnable) {
    primary = (
      <Button
        size='sm'
        className='rounded-full px-4'
        disabled={props.busy}
        title={t(
          'Rebuild this voice from its saved recording. It takes about 10 seconds.'
        )}
        onClick={props.onEnable}
      >
        {props.enabling ? (
          <Loader2 aria-hidden='true' className='animate-spin' />
        ) : null}
        {props.enabling ? t('Enabling...') : t('Enable')}
      </Button>
    )
  }

  return (
    <div
      role='group'
      aria-label={voice.name}
      className='hover:bg-muted/40 flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4 transition-colors sm:flex-nowrap sm:px-5'
    >
      <Avatar size='lg' className='size-11'>
        <AvatarFallback
          className={cn(
            'text-base font-semibold',
            getAvatarColorClass(voice.name),
            stowed && 'opacity-60'
          )}
        >
          {initial}
        </AvatarFallback>
      </Avatar>
      <div className='min-w-0 flex-1'>
        <p className='flex flex-wrap items-center gap-x-2 gap-y-1'>
          <span
            className={cn(
              'min-w-0 truncate text-sm font-medium',
              stowed && 'text-muted-foreground'
            )}
            title={voice.name}
          >
            {voice.name}
          </span>
          {officialClone ? (
            <Badge variant='outline'>{t('Official')}</Badge>
          ) : null}
          {status ? (
            <Badge variant={status.variant}>{status.label}</Badge>
          ) : null}
          {voice.verification_required ? (
            <Badge variant='warning'>{t('Needs verification')}</Badge>
          ) : null}
        </p>
        <p className='text-muted-foreground mt-1 flex min-w-0 items-center gap-1.5 text-xs'>
          {voice.visibility === 'private' ? (
            <Lock aria-hidden='true' className='size-3 shrink-0' />
          ) : (
            <Globe aria-hidden='true' className='size-3 shrink-0' />
          )}
          <span className='shrink-0'>
            {voice.visibility === 'private' ? t('Private') : t('Public')}
          </span>
          {labels ? <span className='truncate'>· {labels}</span> : null}
        </p>
        {voice.status === 'processing' ? (
          <p className='text-muted-foreground mt-1 text-xs'>
            {t(
              'Still processing. This usually takes a few minutes and carries on if you leave the page.'
            )}
          </p>
        ) : null}
        {voice.status === 'failed' ? (
          <p className='text-destructive mt-1 text-xs'>
            {t(
              'This clone did not finish. Delete it and upload a cleaner recording: one speaker, no background noise, 30 seconds or more.'
            )}
          </p>
        ) : null}
      </div>
      <div className='ms-auto flex shrink-0 items-center gap-1'>
        {primary}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant='ghost'
                size='icon-sm'
                className='rounded-full'
                aria-label={t('More actions')}
              />
            }
          >
            <MoreHorizontal aria-hidden='true' />
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end' className='min-w-44'>
            {manageable ? (
              <DropdownMenuItem onClick={props.onEdit}>
                <Pencil aria-hidden='true' />
                {t('Edit')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onClick={props.onCopyId}>
              <Copy aria-hidden='true' />
              {t('Copy voice ID')}
            </DropdownMenuItem>
            {voice.owned_by_me ? (
              <DropdownMenuItem onClick={props.onToggleVisibility}>
                {voice.visibility === 'private' ? (
                  <Globe aria-hidden='true' />
                ) : (
                  <Lock aria-hidden='true' />
                )}
                {voice.visibility === 'private'
                  ? t('Make public')
                  : t('Make private')}
              </DropdownMenuItem>
            ) : null}
            {manageable ? (
              <DropdownMenuItem onClick={props.onStow}>
                <Archive aria-hidden='true' />
                {t('Put away')}
              </DropdownMenuItem>
            ) : null}
            {voice.can_delete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant='destructive'
                  onClick={props.onDelete}
                >
                  <Trash2 aria-hidden='true' />
                  {t('Delete voice')}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}
