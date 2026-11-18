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
import { CherryStudio } from '@lobehub/icons'
import { useTranslation } from 'react-i18next'

import { AnimateInView } from '@/components/animate-in-view'
import { Button } from '@/components/ui/button'
import { useStatus } from '@/hooks/use-status'

import { HeroTerminalDemo } from '../hero-terminal-demo'

export function Integration() {
  const { t } = useTranslation()
  const { status } = useStatus()
  const docsUrl =
    (status?.docs_link as string | undefined) || 'https://docs.newapi.pro'
  return (
    <section
      aria-label={t('Connect using the protocol your client supports')}
      className='border-border border-t px-4 py-12 sm:px-6 md:py-20'
    >
      <div className='mx-auto grid max-w-6xl items-center gap-8 lg:grid-cols-2 lg:gap-12'>
        <AnimateInView>
          <h2 className='text-2xl leading-tight font-semibold tracking-tight md:text-3xl'>
            {t('Connect using the protocol your client supports')}
          </h2>
          <p className='text-muted-foreground mt-4 text-sm leading-relaxed'>
            {t(
              'Use your client’s guide to choose the API address, model and key group.'
            )}
          </p>
          <div className='mt-6 flex flex-wrap gap-3'>
            <Button size='lg' render={<a href='/docs/' />}>
              {t('View client setup')}
            </Button>
            <Button
              variant='outline'
              size='lg'
              render={
                <a
                  href={docsUrl}
                  target={docsUrl.startsWith('http') ? '_blank' : undefined}
                  rel='noopener noreferrer'
                />
              }
            >
              {t('Docs')}
            </Button>
          </div>
          <div className='mt-8'>
            <p className='text-foreground text-sm font-medium'>
              {t('Supported Applications')}
            </p>
            <p className='text-muted-foreground mt-2 text-sm leading-relaxed'>
              {t(
                'Supports one-click configuration and perfectly adapts to NewAPI multi-protocol configuration.'
              )}
            </p>
            <div className='mt-4 flex flex-wrap gap-2'>
              <Button
                variant='outline'
                size='lg'
                render={
                  <a
                    href='https://cherry-ai.com'
                    target='_blank'
                    rel='noopener noreferrer'
                  />
                }
              >
                <CherryStudio.Color size={20} aria-hidden='true' />
                Cherry Studio
              </Button>
              <Button
                variant='outline'
                size='lg'
                render={
                  <a
                    href='https://ccswitch.io'
                    target='_blank'
                    rel='noopener noreferrer'
                  />
                }
              >
                CC Switch
              </Button>
              <span className='text-muted-foreground self-center text-sm sm:text-xs'>
                {t('More Apps')}
              </span>
            </div>
          </div>
        </AnimateInView>
        <AnimateInView delay={100}>
          <HeroTerminalDemo />
        </AnimateInView>
      </div>
    </section>
  )
}
