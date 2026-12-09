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
import { Link, createFileRoute, redirect } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Main } from '@/components/layout'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { CreateVoiceShowcase } from '@/features/creator-studio/create-voice-showcase'
import { useOfficialVoiceCapabilities } from '@/features/playground/hooks/use-official-voice-capabilities'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'
import { isCreatorStudio } from '@/lib/creator-studio'
import { isSidebarModuleEnabled } from '@/lib/nav-modules'

export const Route = createFileRoute('/_authenticated/voice-studio/create')({
  beforeLoad: () => {
    if (!isCreatorStudio || !isSidebarModuleEnabled('chat', 'voice')) {
      throw redirect({ to: isCreatorStudio ? '/' : '/dashboard' })
    }
  },
  component: CreateVoicePage,
})

function CreateVoicePage() {
  const { t } = useTranslation()
  const official = useOfficialVoiceCapabilities(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP
  )
  const remixSupported = official.supports('voice_design') && !official.isFish

  return (
    <Main className='min-h-0 flex-1 overflow-y-auto overscroll-y-contain'>
      <div className='@container/create-voice mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:pt-[min(6dvh,3.5rem)] 2xl:px-0'>
        <h1 className='mb-6 text-2xl font-semibold tracking-tight sm:text-3xl'>
          {t('Create voice')}
        </h1>
        <CreateVoiceShowcase />
        {remixSupported ? (
          <>
            <h2 className='text-muted-foreground mt-8 mb-2 text-sm font-medium'>
              {t('Other tools')}
            </h2>
            <Card className='bg-muted/75 gap-3 rounded-2xl border-0 p-4 ring-0 @xl/create-voice:flex-row @xl/create-voice:items-center @xl/create-voice:justify-between @xl/create-voice:px-6'>
              <div className='min-w-0'>
                <h3 className='font-medium'>{t('Remix a voice')}</h3>
                <p className='text-muted-foreground mt-1 text-sm'>
                  {t(
                    'The original voice is not changed; saving creates a new one.'
                  )}
                </p>
              </div>
              <Link
                to='/voice-studio/design'
                search={{ mode: 'remix' }}
                className={buttonVariants({
                  variant: 'outline',
                  className: 'min-h-11',
                })}
              >
                {t('Remix my voice')}
                <ArrowRight aria-hidden='true' />
              </Link>
            </Card>
          </>
        ) : null}
      </div>
    </Main>
  )
}
