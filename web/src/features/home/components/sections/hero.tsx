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
import { Link } from '@tanstack/react-router'
import { AudioLines, Image, Plug } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { AnimateInView } from '@/components/animate-in-view'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

interface HeroProps {
  className?: string
  isAuthenticated?: boolean
}

export function Hero(props: HeroProps) {
  const { t } = useTranslation()
  const voiceTarget = props.isAuthenticated ? (
    <Link to='/voice-studio' />
  ) : (
    <Link to='/sign-in' search={{ redirect: '/voice-studio' }} />
  )
  const keysTarget = props.isAuthenticated ? (
    <Link to='/keys' />
  ) : (
    <Link to='/sign-in' search={{ redirect: '/keys' }} />
  )
  return (
    <section
      id='get-started'
      aria-label={t('Choose what you want to do')}
      className='relative px-4 pt-16 pb-10 sm:px-6 md:pt-24 md:pb-16'
    >
      <div className='mx-auto max-w-6xl'>
        <AnimateInView className='mx-auto mb-10 max-w-3xl text-center'>
          <p className='text-primary mb-3 text-xs font-medium tracking-wider'>
            {t('Choose what you want to do')}
          </p>
          <h1 className='text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-4xl md:text-5xl'>
            {t('Create images, generate speech, or connect your client.')}
          </h1>
          <p className='text-muted-foreground mx-auto mt-5 max-w-2xl text-base leading-relaxed'>
            {t(
              'Pick a task below. Work in the browser or follow your client’s setup guide.'
            )}
          </p>
        </AnimateInView>
        <div className='grid items-stretch gap-4 md:grid-cols-3'>
          <Card role='article' aria-labelledby='home-image-title'>
            <CardHeader>
              <Image className='text-primary mb-2 size-6' aria-hidden='true' />
              <CardTitle>
                <h2 id='home-image-title'>{t('Generate an image')}</h2>
              </CardTitle>
            </CardHeader>
            <CardContent className='text-muted-foreground flex-1 leading-relaxed'>
              {t('Describe an image, then follow the studio steps.')}
            </CardContent>
            <CardFooter className='flex-wrap gap-2'>
              <Button
                size='lg'
                className='h-auto min-h-10 py-2 whitespace-normal'
                render={<a href='/studio/' />}
              >
                {t('Open image studio')}
              </Button>
            </CardFooter>
          </Card>
          <Card role='article' aria-labelledby='home-voice-title'>
            <CardHeader>
              <AudioLines
                className='text-primary mb-2 size-6'
                aria-hidden='true'
              />
              <CardTitle>
                <h2 id='home-voice-title'>{t('Generate speech')}</h2>
              </CardTitle>
            </CardHeader>
            <CardContent className='text-muted-foreground flex-1 leading-relaxed'>
              {t(
                'Choose a voice, enter your text, and generate an audio clip.'
              )}
            </CardContent>
            <CardFooter className='flex-wrap gap-2'>
              <Button
                size='lg'
                className='h-auto min-h-10 py-2 whitespace-normal'
                render={voiceTarget}
              >
                {t('Open voice studio')}
              </Button>
              <Button
                size='lg'
                variant='outline'
                className='h-auto min-h-10 py-2 whitespace-normal'
                render={<a href='/voices' />}
              >
                {t('Preview voices')}
              </Button>
            </CardFooter>
          </Card>
          <Card role='article' aria-labelledby='home-client-title'>
            <CardHeader>
              <Plug className='text-primary mb-2 size-6' aria-hidden='true' />
              <CardTitle>
                <h2 id='home-client-title'>{t('Connect a client')}</h2>
              </CardTitle>
            </CardHeader>
            <CardContent className='text-muted-foreground flex-1 leading-relaxed'>
              {t(
                'Read your client’s setup guide, then create a key for the matching group.'
              )}
            </CardContent>
            <CardFooter className='flex-wrap gap-2'>
              <Button
                size='lg'
                className='h-auto min-h-10 py-2 whitespace-normal'
                render={<a href='/docs/' />}
              >
                {t('View client setup')}
              </Button>
              <Button
                size='lg'
                variant='outline'
                className='h-auto min-h-10 py-2 whitespace-normal'
                render={keysTarget}
              >
                {t('Create API Key')}
              </Button>
            </CardFooter>
          </Card>
        </div>
        <div className='text-muted-foreground mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm'>
          <span>{t('Check current model prices before you start.')}</span>
          <Button variant='link' render={<Link to='/pricing' />}>
            {t('View Pricing')}
          </Button>
        </div>
      </div>
    </section>
  )
}
