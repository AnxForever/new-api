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
import { ArrowRight, FolderOpen, SearchIcon } from 'lucide-react'
import { Suspense, lazy, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { LanguageSwitcher } from '@/components/language-switcher'
import { AppHeader, Main } from '@/components/layout'
import { LoadingState } from '@/components/loading-state'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getCookie } from '@/lib/cookies'
import { useAuthStore } from '@/stores/auth-store'

import {
  audioTools,
  isolation,
  music,
  otherWorkspaces,
  speech,
  voiceAgent,
  voiceCreationTools,
  voiceDesign,
  works,
} from './catalog'
import { CreatorShell } from './shell'
import { CreatorSidebar } from './sidebar'
import { CreatorSpeechDraftForm } from './speech-draft-form'
import { CreatorToolLink } from './tool-link'
import { useCreatorDestinationEnabled } from './use-creator-navigation'
import { CreatorOrb, CreatorSpectrum, CreatorToolShortcut } from './visuals'

const WorkspaceGallery = lazy(() =>
  import('@/features/voice-tools/workspace-gallery').then((module) => ({
    default: module.WorkspaceGallery,
  }))
)

const primaryVoiceTools = [...voiceCreationTools, speech] as const
const otherShortcuts = [
  music,
  audioTools[5],
  audioTools[3],
  audioTools[0],
  isolation,
]
const quickStartTools = [
  ...primaryVoiceTools,
  ...otherShortcuts,
  audioTools[2],
  voiceAgent,
]
const landingTools = [...audioTools, ...otherWorkspaces]

// A calm ink banner for Voice Design, in place of the official promo carousel.
function VoiceDesignBanner() {
  const { t } = useTranslation()

  return (
    <section
      aria-labelledby='home-voice-design'
      className='mt-10 flex flex-col items-center gap-4 overflow-hidden rounded-3xl bg-[#0f0f10] px-6 py-9 text-center text-white sm:py-11 dark:bg-[#1b1b1b]'
    >
      <CreatorSpectrum className='max-w-full text-white/80' />
      <div className='space-y-1.5'>
        <h2
          id='home-voice-design'
          className='text-xl font-medium tracking-tight text-balance sm:text-2xl'
        >
          {t('Voice Design')}
        </h2>
        <p className='text-sm text-white/65'>
          {t('Describe a voice and hear it in seconds.')}
        </p>
      </div>
      <Button
        size='sm'
        className='h-9 rounded-lg bg-white px-3 text-[#0f0f10] hover:bg-white/90 sm:h-8'
        render={<CreatorToolLink destination={voiceDesign} />}
      >
        {t('Create from a description')}
      </Button>
    </section>
  )
}

function CreatorHomeWorkspace() {
  const { t } = useTranslation()
  const name = useAuthStore(
    (state) => state.auth.user?.display_name || state.auth.user?.username || ''
  )
  const [query, setQuery] = useState('')
  const isToolEnabled = useCreatorDestinationEnabled()
  const primaryShortcuts = primaryVoiceTools.filter(isToolEnabled)
  const visibleTools = quickStartTools
    .filter(isToolEnabled)
    .filter((tool) =>
      t(tool.title).toLowerCase().includes(query.trim().toLowerCase())
    )
  const suggestions = [
    {
      label: t('Bedtime story'),
      text: t(
        'Once upon a time, in a village wrapped in fog, a little fox found a lantern that could sing.'
      ),
    },
    {
      label: t('Product promo'),
      text: t(
        'Meet the headphones that listen back: crystal-clear sound, all-day comfort, and silence on demand.'
      ),
    },
    {
      label: t('Podcast intro'),
      text: t(
        'Welcome back to the show. Grab a coffee, because today we are talking about the sounds that shape our cities.'
      ),
    },
    {
      label: t('Game character'),
      text: t(
        'Stay behind me, traveler. The northern pass is no place for the unprepared.'
      ),
    },
  ]

  return (
    <CreatorShell>
      <Main className='min-h-0 flex-1 overflow-y-auto overscroll-y-contain'>
        <div className='mx-auto w-full max-w-[1130px] px-4 pb-12 sm:px-6'>
          <section className='anx-rise flex min-h-[19rem] flex-col items-center justify-center gap-4 pt-6 pb-6 text-center sm:min-h-[24rem] sm:gap-5 sm:pt-12'>
            <h1 className='text-2xl font-medium tracking-tight text-balance sm:text-[28px]'>
              {name
                ? t('What would you like to create, {{name}}?', { name })
                : t('What would you like to create?')}
            </h1>
            {primaryShortcuts.length > 0 && (
              <nav
                aria-label={t('Voice')}
                className='flex flex-wrap justify-center gap-x-3 gap-y-2 sm:gap-x-5'
              >
                {primaryShortcuts.map((tool) => (
                  <CreatorToolShortcut key={tool.title} destination={tool} />
                ))}
              </nav>
            )}
            {isToolEnabled(speech) && (
              <CreatorSpeechDraftForm
                className='anx-composer'
                suggestions={suggestions}
              />
            )}
          </section>

          <nav
            aria-label={t('Tools')}
            className='flex flex-wrap justify-center gap-x-3 gap-y-5 sm:gap-x-5'
          >
            {otherShortcuts.filter(isToolEnabled).map((tool) => (
              <CreatorToolShortcut key={tool.title} destination={tool} />
            ))}
          </nav>

          {isToolEnabled(voiceDesign) && <VoiceDesignBanner />}

          <Tabs defaultValue='tools' className='mt-10'>
            <TabsList variant='line' className='w-full justify-start border-b'>
              <TabsTrigger value='recent' className='flex-none px-3'>
                {t('Recent')}
              </TabsTrigger>
              <TabsTrigger value='tools' className='flex-none px-3'>
                {t('Quick start')}
              </TabsTrigger>
            </TabsList>
            <TabsContent value='recent'>
              <Suspense fallback={<LoadingState inline />}>
                <WorkspaceGallery presentation='list' />
              </Suspense>
            </TabsContent>
            <TabsContent value='tools' className='py-3'>
              <div className='relative'>
                <SearchIcon
                  aria-hidden='true'
                  className='text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2'
                />
                <Input
                  type='search'
                  className='ps-9'
                  aria-label={t('Search')}
                  placeholder={t('Search...')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              {visibleTools.length === 0 ? (
                <p className='text-muted-foreground px-2 py-5 text-sm'>
                  {t('No results found.')}
                </p>
              ) : (
                <ul className='mt-2 grid gap-1 sm:grid-cols-2'>
                  {visibleTools.map((tool) => (
                    <li key={tool.title}>
                      <CreatorToolLink
                        destination={tool}
                        className='group hover:bg-muted focus-visible:ring-ring flex min-h-12 items-center gap-3 rounded-xl px-2 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none'
                      >
                        <span className='anx-icon-tile size-8 rounded-lg'>
                          <tool.icon
                            aria-hidden='true'
                            className='size-4'
                            strokeWidth={1.75}
                          />
                        </span>
                        {t(tool.title)}
                        <ArrowRight
                          aria-hidden='true'
                          className='text-muted-foreground ms-auto size-4 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 rtl:rotate-180'
                        />
                      </CreatorToolLink>
                    </li>
                  ))}
                </ul>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </Main>
    </CreatorShell>
  )
}

export function CreatorHome() {
  const { t } = useTranslation()
  const signedIn = useAuthStore((state) => Boolean(state.auth.user))
  const isToolEnabled = useCreatorDestinationEnabled()

  if (signedIn) return <CreatorHomeWorkspace />
  return (
    <SidebarProvider
      className='flex-col'
      defaultOpen={getCookie('sidebar_state') !== 'false'}
    >
      <AppHeader
        showTopNav={false}
        showSearch={false}
        showNotifications={false}
        showConfigDrawer={false}
        rightContent={
          <div className='ms-auto flex shrink-0 items-center gap-1 sm:gap-2'>
            <LanguageSwitcher />
            <ThemeSwitch />
            <Button size='sm' className='h-9' render={<Link to='/sign-in' />}>
              {t('Sign in')}
            </Button>
          </div>
        }
      />
      <div className='flex min-h-0 w-full flex-1'>
        <CreatorSidebar />
        <SidebarInset className='min-w-0'>
          <div className='mx-auto w-full max-w-[1130px] px-4 pb-16 sm:px-8'>
            <section className='anx-rise flex min-h-[22rem] flex-col items-center justify-center gap-5 pt-12 pb-10 text-center sm:min-h-[26rem]'>
              <CreatorOrb className='size-12' size={48} />
              <div className='space-y-2'>
                <h1 className='text-3xl font-medium tracking-tight text-balance sm:text-4xl'>
                  {t('What would you like to create?')}
                </h1>
                <p className='text-muted-foreground mx-auto max-w-md text-sm text-balance sm:text-base'>
                  {t(
                    'Create speech, voices, music and sound effects in one studio.'
                  )}
                </p>
              </div>
              <div className='flex flex-wrap justify-center gap-2'>
                {voiceCreationTools.filter(isToolEnabled).map((tool, index) => (
                  <Button
                    key={tool.title}
                    variant={index === 0 ? 'default' : 'outline'}
                    className='h-10 rounded-lg px-4'
                    render={<CreatorToolLink destination={tool} />}
                  >
                    <tool.icon aria-hidden='true' />
                    {t(tool.title)}
                  </Button>
                ))}
                {isToolEnabled(speech) && (
                  <Button
                    variant='outline'
                    className='h-10 rounded-lg px-4'
                    render={<CreatorToolLink destination={speech} />}
                  >
                    {t('Generate speech')}
                    <ArrowRight aria-hidden='true' className='rtl:rotate-180' />
                  </Button>
                )}
                {isToolEnabled(works) && (
                  <Button
                    variant='outline'
                    className='h-10 rounded-lg px-4'
                    render={<CreatorToolLink destination={works} />}
                  >
                    <FolderOpen aria-hidden='true' />
                    {t('My works')}
                  </Button>
                )}
              </div>
            </section>

            <nav
              aria-label={t('Tools')}
              className='flex flex-wrap justify-center gap-x-3 gap-y-5 sm:gap-x-5'
            >
              {landingTools.filter(isToolEnabled).map((tool) => (
                <CreatorToolShortcut key={tool.title} destination={tool} />
              ))}
            </nav>

            {isToolEnabled(voiceDesign) && <VoiceDesignBanner />}
          </div>
        </SidebarInset>
      </div>
    </SidebarProvider>
  )
}
