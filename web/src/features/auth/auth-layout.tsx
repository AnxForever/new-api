/*
Copyright (C) 2023-2026 QuantumNous
二创：登录/注册界面（移植 stylekit 设计：WebGL 墨迹品牌面板 + 玻璃卡片表单）
*/
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Package, RefreshCw, Star } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@/components/ui/skeleton'
import { useSystemConfig } from '@/hooks/use-system-config'

import { LoginBrandInk } from './login-brand-ink'

type AuthLayoutProps = {
  children: React.ReactNode
}

export function AuthLayout({ children }: AuthLayoutProps) {
  const { t } = useTranslation()
  const { systemName, logo, loading } = useSystemConfig()

  const perks = [
    {
      icon: Star,
      title: t('One unified entry'),
      desc: t('Claude · GPT · DeepSeek · GLM in a single endpoint'),
    },
    {
      icon: Package,
      title: t('Multi-model routing'),
      desc: t('Auto load-balancing across upstream accounts'),
    },
    {
      icon: RefreshCw,
      title: t('Reliable failover'),
      desc: t('Failed channels switch over automatically'),
    },
  ]

  const brandPanel = (
    <aside className='border-border relative hidden overflow-hidden border-r bg-white text-zinc-900 lg:flex lg:flex-col lg:justify-between lg:p-12 xl:p-16'>
      <LoginBrandInk />
      {/* Legibility wash: soft lift on the far-left edge where copy sits */}
      <div
        aria-hidden
        className='pointer-events-none absolute inset-0'
        style={{
          background:
            'linear-gradient(96deg, rgba(255,255,255,0.72) 0%, rgba(255,255,255,0.28) 32%, rgba(255,255,255,0) 62%)',
        }}
      />
      {/* Oversized watermark wordmark, clipped by the panel edge */}
      <span
        aria-hidden
        className='pointer-events-none absolute -bottom-10 -left-3 font-serif text-[9rem] leading-none tracking-tight text-zinc-900/[0.06] select-none xl:text-[12rem]'
      >
        ANX
      </span>

      <div className='relative z-10 flex items-center justify-between'>
        <span className='font-mono text-[11px] tracking-[0.28em] text-zinc-500 uppercase'>
          {loading ? 'Anx' : systemName}
        </span>
        <span className='rounded-full border border-zinc-900/10 bg-white/40 px-3 py-1 font-mono text-[10px] tracking-[0.16em] text-zinc-500 uppercase backdrop-blur-sm'>
          {t('AI API Gateway')}
        </span>
      </div>

      <div className='relative z-10 max-w-md'>
        <p className='mb-5 flex items-center gap-3 font-mono text-[10px] tracking-[0.24em] text-zinc-500 uppercase'>
          <span className='h-px w-8 bg-zinc-900/30' aria-hidden='true' />
          {t('Why Anx')}
        </p>
        <h2 className='mb-10 max-w-sm font-serif text-3xl leading-[1.12] text-zinc-900 xl:text-[2.75rem]'>
          {t('All models. One gateway.')}
        </h2>
        <ul className='divide-y divide-zinc-900/10 border-y border-zinc-900/10'>
          {perks.map((perk, index) => {
            const Icon = perk.icon
            return (
              <li key={perk.title} className='flex items-start gap-4 py-4'>
                <span className='mt-0.5 font-mono text-[10px] text-zinc-400 tabular-nums'>
                  {String(index + 1).padStart(2, '0')}
                </span>
                <Icon
                  className='mt-0.5 h-4 w-4 shrink-0 text-zinc-600'
                  strokeWidth={1.5}
                />
                <div>
                  <p className='text-sm leading-snug font-medium text-zinc-900'>
                    {perk.title}
                  </p>
                  <p className='mt-1 text-xs leading-relaxed text-zinc-600'>
                    {perk.desc}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>
      </div>

      <div className='relative z-10 font-mono text-[10px] tracking-[0.2em] text-zinc-400 uppercase'>
        ANX — {new Date().getFullYear()}
      </div>
    </aside>
  )

  const topBar = (
    <div className='flex items-center justify-between'>
      <Link
        to='/'
        className='text-muted hover:text-foreground inline-flex items-center gap-1.5 font-mono text-[11px] tracking-[0.16em] uppercase transition-colors'
      >
        <ArrowUpRight className='h-3.5 w-3.5' />
        {t('Back to home')}
      </Link>
      <div className='flex items-center gap-2'>
        <div className='border-border flex h-7 w-7 items-center justify-center overflow-hidden rounded-md border'>
          {loading ? (
            <Skeleton className='h-5 w-5 rounded-md' />
          ) : (
            <img src={logo} alt={t('Logo')} className='h-5 w-5 object-cover' />
          )}
        </div>
      </div>
    </div>
  )

  return (
    <div className='bg-background text-foreground relative min-h-dvh lg:grid lg:h-dvh lg:min-h-0 lg:grid-cols-[0.82fr_1fr] xl:grid-cols-[0.78fr_1.05fr]'>
      {brandPanel}
      <main className='flex min-h-dvh flex-col px-5 py-4 sm:px-10 sm:py-6 md:px-16 lg:min-h-0 lg:overflow-hidden lg:px-12 lg:py-5'>
        {topBar}
        <div className='flex min-h-0 flex-1 items-center justify-center py-5 lg:py-3'>
          <div className='border-border/70 bg-background/90 w-full max-w-[31rem] rounded-[1.75rem] border p-4 shadow-[0_18px_54px_-44px_color-mix(in_srgb,var(--foreground)_36%,transparent)] backdrop-blur-sm sm:p-6 lg:p-6'>
            {children}
          </div>
        </div>
        <div className='border-border text-muted flex flex-col gap-2 border-t pt-5 text-[11px] sm:flex-row sm:items-center sm:justify-between'>
          <span className='font-mono tracking-[0.14em] uppercase'>
            {loading ? 'Anx' : systemName} — {t('AI API Gateway')}
          </span>
        </div>
      </main>
    </div>
  )
}
