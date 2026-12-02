/*
Copyright (C) 2023-2026 QuantumNous
二创：登录/注册外壳（移植 contest_hei 的浅海面板：WebGL 流体 + CSS 兜底）
*/
import { Link } from '@tanstack/react-router'
import {
  ArrowUpRight,
  Package,
  RefreshCw,
  ShieldCheck,
  Star,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@/components/ui/skeleton'
import { useSystemConfig } from '@/hooks/use-system-config'
import { creatorStudioName, isCreatorStudio } from '@/lib/creator-studio'

import { OceanBackdrop } from './ocean-backdrop'

import './ocean-auth.css'

type AuthLayoutProps = {
  children: React.ReactNode
  creatorArtwork?: boolean
}

const perks = [
  {
    icon: Star,
    title: '12 个中文音色',
    detail: '甜系少女、低沉男声、ASMR 与动漫音色，免登录试听',
  },
  {
    icon: Package,
    title: '双协议兼容',
    detail: '支持 OpenAI /audio/speech 与 ElevenLabs TTS 接口',
  },
  {
    icon: RefreshCw,
    title: '约 ¥0.12 / 1000 字符起',
    detail: 'Turbo/Flash 档实扣 ¥0.12045，充 ¥1 到账 ¥1',
  },
]

export function AuthLayout({
  children,
  creatorArtwork = false,
}: AuthLayoutProps) {
  const { t } = useTranslation()
  const { systemName, logo, loading } = useSystemConfig()

  if (isCreatorStudio) {
    if (creatorArtwork) {
      return (
        <main className='bg-background text-foreground grid min-h-svh lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]'>
          <div className='flex min-w-0 flex-col px-6 sm:px-10 lg:px-12 xl:px-16'>
            <Link
              to='/'
              aria-label={t('Back to home')}
              className='my-6 inline-flex w-fit items-center gap-2.5 rounded-lg font-semibold tracking-tight sm:my-8'
            >
              <img src='/anx-logo.png' alt='' className='size-8 rounded-full' />
              {creatorStudioName}
            </Link>
            <div className='flex flex-1 items-center justify-center pt-4 pb-12 sm:pt-8 sm:pb-14'>
              <div className='w-full max-w-[25rem] [&_button[type=submit]]:min-h-11 [&_input:not([type=checkbox])]:min-h-10'>
                {children}
              </div>
            </div>
          </div>
          <figure
            aria-hidden='true'
            className='relative sticky top-4 m-4 ms-0 hidden h-[calc(100svh-2rem)] overflow-hidden rounded-2xl bg-neutral-950 lg:block'
          >
            <picture>
              <source
                media='(min-width: 1024px)'
                srcSet='/creator-auth-art.webp'
              />
              <img
                src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
                alt=''
                className='absolute inset-0 size-full object-cover [object-position:53%_50%]'
                decoding='async'
                fetchPriority='high'
              />
            </picture>
          </figure>
        </main>
      )
    }

    return (
      <main className='bg-background text-foreground flex min-h-svh items-center justify-center px-5 py-8'>
        <div className='w-full max-w-sm'>
          <Link
            to='/'
            className='mb-8 inline-flex items-center gap-2.5 font-semibold'
          >
            <img src='/anx-logo.png' alt='' className='size-8 rounded-full' />
            {creatorStudioName}
          </Link>
          {children}
        </div>
      </main>
    )
  }

  return (
    <div className='anx-auth text-foreground relative min-h-screen overflow-hidden bg-[hsl(var(--ocean-mist))]'>
      <div aria-hidden='true' className='pointer-events-none absolute inset-0'>
        <div className='absolute -top-40 -left-32 size-[34rem] rounded-full bg-[hsl(var(--ocean-sky)/0.4)] blur-[120px]' />
        <div className='absolute -right-32 -bottom-48 size-[36rem] rounded-full bg-[hsl(var(--ocean-aqua)/0.3)] blur-[140px]' />
      </div>

      <main className='relative flex min-h-screen items-start justify-center px-4 py-6 sm:px-6 lg:px-8 lg:py-8'>
        <div className='my-auto grid w-full max-w-[1120px] overflow-hidden rounded-[1.75rem] border border-[hsl(var(--ocean-line))]/80 bg-white shadow-[0_40px_120px_-60px_hsl(var(--ocean-marine))] lg:min-h-[700px] lg:grid-cols-[1.06fr_0.94fr]'>
          <aside className='relative hidden flex-col overflow-hidden lg:flex'>
            <OceanBackdrop />

            <div className='relative z-10 flex h-full flex-col p-10 xl:p-14'>
              <Link
                to='/'
                className='inline-flex w-fit items-center gap-3 rounded-xl'
              >
                {loading ? (
                  <Skeleton className='size-11 rounded-xl' />
                ) : (
                  <img
                    src={logo}
                    alt=''
                    aria-hidden='true'
                    className='size-11 rounded-xl object-cover'
                  />
                )}
                <span className='leading-none'>
                  <span className='block font-serif text-xl tracking-[0.18em] text-[hsl(var(--ocean-ink))]'>
                    {loading ? 'Anx 语音' : systemName}
                  </span>
                  <span className='mt-1.5 block font-mono text-[10px] tracking-[0.32em] text-[hsl(var(--ocean-accent))]'>
                    VOICE API
                  </span>
                </span>
              </Link>

              <div className='mt-auto max-w-md'>
                <p className='font-mono text-[10px] tracking-[0.3em] text-[hsl(var(--ocean-accent))] uppercase'>
                  Voice for every story
                </p>
                <p className='mt-5 font-serif text-[2.6rem] leading-[1.15] text-[hsl(var(--ocean-ink))] xl:text-[3.1rem]'>
                  让每个角色，
                  <br />
                  <span className='text-[hsl(var(--ocean-accent))] italic'>
                    都有自己的声音。
                  </span>
                </p>
                <div className='mt-7 h-px w-16 bg-[hsl(var(--ocean-accent))]/60' />
                <p className='mt-5 max-w-sm text-sm leading-relaxed text-[hsl(var(--ocean-ink-soft))]'>
                  中文情感语音合成，12 个音色覆盖甜系、低沉、ASMR 与动漫场景。
                </p>

                <ul className='mt-9 space-y-4'>
                  {perks.map(({ icon: Icon, title, detail }) => (
                    <li key={title} className='flex gap-3'>
                      <span className='mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-[hsl(var(--ocean-line))] bg-white/70 text-[hsl(var(--ocean-marine))]'>
                        <Icon aria-hidden='true' className='size-4' />
                      </span>
                      <span>
                        <span className='block text-sm font-medium text-[hsl(var(--ocean-ink))]'>
                          {title}
                        </span>
                        <span className='mt-0.5 block text-xs text-[hsl(var(--ocean-ink-soft))]'>
                          {detail}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className='mt-12 flex items-center justify-between font-mono text-[10px] tracking-[0.2em] text-[hsl(var(--ocean-ink-soft))] uppercase'>
                <span>{window.location.hostname}</span>
                <span>{new Date().getFullYear()}</span>
              </div>
            </div>
          </aside>

          <section className='anx-auth-surface relative isolate flex flex-col'>
            <div
              aria-hidden='true'
              className='anx-auth-grid pointer-events-none absolute inset-0 -z-10'
            />

            <div className='flex flex-1 items-center justify-center px-3 py-8 sm:px-6 lg:px-8 lg:py-8'>
              <div className='anx-auth-form-card w-full max-w-[28rem] rounded-[1.5rem] px-5 py-5 sm:px-6 sm:py-6 lg:p-8'>
                {children}

                <div className='mt-5 flex items-center justify-between gap-3 border-t border-[hsl(var(--ocean-line))]/60 pt-3 text-[11px] text-[hsl(var(--ocean-ink-soft))]'>
                  <span className='inline-flex items-center gap-1.5'>
                    <ShieldCheck
                      aria-hidden='true'
                      className='size-3.5 text-[hsl(var(--ocean-marine))]/80'
                    />
                    {t('Secure access')}
                  </span>
                  <Link
                    to='/'
                    className='inline-flex min-h-8 items-center gap-1 rounded underline-offset-4 transition-colors hover:text-[hsl(var(--ocean-ink))] hover:underline'
                  >
                    <ArrowUpRight className='size-3.5' />
                    {t('Back to home')}
                  </Link>
                </div>
              </div>
            </div>
          </section>
        </div>
      </main>
    </div>
  )
}
