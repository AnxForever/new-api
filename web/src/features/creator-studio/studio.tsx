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
import { AudioLines } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  type CarouselApi,
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
} from '@/components/ui/carousel'
import { WorkspaceGallery } from '@/features/voice-tools/workspace-gallery'

import { audioTools, musicStudio } from './catalog'
import { CreatorSpeechDraftForm } from './speech-draft-form'
import { useCreatorDestinationEnabled } from './use-creator-navigation'
import { CreatorToolCard } from './visuals'

const studioTools = [
  {
    destination: audioTools[3],
    description: 'Transcribe audio into text and subtitles.',
    art: 'stt',
  },
  {
    destination: audioTools[5],
    description: 'Translate speech into other languages.',
    art: 'dubbing',
  },
  {
    destination: musicStudio,
    description: 'Compose songs and instrumentals.',
    art: 'music',
  },
  {
    destination: audioTools[0],
    description: 'Turn long scripts into narration.',
    art: 'longform',
  },
  {
    destination: audioTools[1],
    description: 'Voice a conversation between speakers.',
    art: 'dialogue',
  },
  {
    destination: audioTools[2],
    description: 'Generate sound effects from a prompt.',
    art: 'sfx',
  },
] as const

export function CreatorStudioWorkspace() {
  const { t } = useTranslation()
  const [toolCarousel, setToolCarousel] = useState<CarouselApi>()
  const isToolEnabled = useCreatorDestinationEnabled()

  return (
    <div className='min-h-0 flex-1 overflow-y-auto px-4 sm:px-6'>
      <div className='mx-auto w-full max-w-[1130px] pt-10 pb-10 sm:pt-14 lg:pt-20'>
        <h1 className='anx-rise text-center text-2xl leading-tight font-medium tracking-tight sm:text-[28px]'>
          {t('What would you like to create?')}
        </h1>
        <CreatorSpeechDraftForm className='anx-composer anx-rise mx-auto mt-5 w-full max-w-[660px] sm:mt-6' />

        <section className='mt-10 sm:mt-14'>
          <Carousel
            opts={{ align: 'start' }}
            aria-labelledby='studio-tools'
            setApi={setToolCarousel}
            onKeyDownCapture={(event) => {
              const key = event.key
              if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
              if (!(event.target instanceof HTMLAnchorElement)) return
              const links = [
                ...event.currentTarget.querySelectorAll<HTMLAnchorElement>(
                  '[data-slot=carousel-item] a'
                ),
              ]
              const index = links.indexOf(event.target)
              if (index < 0) return

              event.preventDefault()
              const nextIndex = index + (key === 'ArrowRight' ? 1 : -1)
              const next = links[nextIndex]
              if (!next) return

              if (toolCarousel) {
                const lastSnap = toolCarousel.scrollSnapList().length - 1
                toolCarousel.scrollTo(Math.min(nextIndex, lastSnap), true)
              }
              next.focus({ preventScroll: Boolean(toolCarousel) })
            }}
          >
            <div className='mb-3 flex items-center justify-between gap-2'>
              <h2 id='studio-tools' className='text-base font-medium'>
                {t('Tools')}
              </h2>
              <div className='flex items-center gap-1.5'>
                <CarouselPrevious
                  className='static size-8 translate-y-0 rounded-full'
                  aria-label={t('Previous')}
                />
                <CarouselNext
                  className='static size-8 translate-y-0 rounded-full'
                  aria-label={t('Next')}
                />
              </div>
            </div>
            <CarouselContent>
              {studioTools
                .filter((tool) => isToolEnabled(tool.destination))
                .map((tool) => (
                  <CarouselItem
                    key={tool.destination.title}
                    className='basis-[min(85%,17rem)]'
                  >
                    <CreatorToolCard
                      destination={tool.destination}
                      description={t(tool.description)}
                      art={tool.art}
                      className='h-28 sm:h-32'
                    />
                  </CarouselItem>
                ))}
            </CarouselContent>
          </Carousel>
        </section>

        <section
          className='mt-10 space-y-3 sm:mt-14'
          aria-labelledby='studio-recent'
        >
          <div className='flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b pb-3'>
            <h2 id='studio-recent' className='text-base font-medium'>
              {t('Recent generations')}
            </h2>
            <Button
              size='sm'
              className='rounded-lg px-3'
              render={<Link to='/voice-studio' search={{ tool: 'single' }} />}
            >
              <AudioLines aria-hidden='true' />
              {t('Text to speech')}
            </Button>
          </div>
          <WorkspaceGallery presentation='list' />
        </section>
      </div>
    </div>
  )
}
