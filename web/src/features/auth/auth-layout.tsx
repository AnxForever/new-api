/*
Copyright (C) 2023-2026 QuantumNous
二创：登录/注册界面（品牌渐变面板 + 玻璃卡片表单）
*/
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Package, RefreshCw, Star } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@/components/ui/skeleton'
import { useSystemConfig } from '@/hooks/use-system-config'

type AuthLayoutProps = {
  children: React.ReactNode
}

const PANEL_STYLE: React.CSSProperties = {
  background:
    'linear-gradient(135deg, #04101f 0%, #0a2a4a 34%, #11607f 64%, #2ea3b8 88%, #7fe0e8 100%)',
}

export function AuthLayout({ children }: AuthLayoutProps) {
  const { t } = useTranslation()
  const { systemName, logo, loading } = useSystemConfig()

  const perks = [
    {
      icon: Star,
      title: '12 个中文音色',
      desc: '甜系少女、低沉男声、ASMR 与动漫音色，注册即可试听',
    },
    {
      icon: Package,
      title: '双协议兼容',
      desc: 'OpenAI /audio/speech 与 ElevenLabs TTS 接口，一行 Base URL 接入',
    },
    {
      icon: RefreshCw,
      title: '官方价 2 折',
      desc: 'v4 ¥0.024 / 100 字符，充 ¥1 到账 ¥1，注册送约 3,600 字符',
    },
  ]

  const brandPanel = (
    <aside
      className='relative hidden overflow-hidden text-white lg:flex lg:flex-col lg:justify-between lg:p-12 xl:p-16'
      style={PANEL_STYLE}
    >
      <style>{`
        @keyframes anxFloatA {
          0%, 100% { transform: translate3d(-8%, -6%, 0) scale(1); }
          50% { transform: translate3d(6%, 8%, 0) scale(1.12); }
        }
        @keyframes anxFloatB {
          0%, 100% { transform: translate3d(10%, 6%, 0) scale(1.05); }
          50% { transform: translate3d(-6%, -10%, 0) scale(0.95); }
        }
        @keyframes anxFloatC {
          0%, 100% { transform: translate3d(0, 12%, 0) scale(1); }
          50% { transform: translate3d(-10%, -6%, 0) scale(1.15); }
        }
        @media (prefers-reduced-motion: reduce) {
          .anx-blob { animation: none !important; }
        }
      `}</style>

      {/* 渐变光斑：对应 contest_hei 左栏的柔光效果 */}
      <div
        aria-hidden
        className='anx-blob pointer-events-none absolute -top-24 -left-24 h-[34rem] w-[34rem] rounded-full opacity-70 blur-[90px]'
        style={{
          background:
            'radial-gradient(circle at 30% 30%, rgba(126,231,255,0.85), rgba(38,132,196,0.15) 62%, transparent 72%)',
          animation: 'anxFloatA 22s ease-in-out infinite',
        }}
      />
      <div
        aria-hidden
        className='anx-blob pointer-events-none absolute top-1/3 -right-32 h-[30rem] w-[30rem] rounded-full opacity-60 blur-[80px]'
        style={{
          background:
            'radial-gradient(circle at 60% 40%, rgba(255,255,255,0.55), rgba(79,196,214,0.18) 58%, transparent 70%)',
          animation: 'anxFloatB 26s ease-in-out infinite',
        }}
      />
      <div
        aria-hidden
        className='anx-blob pointer-events-none absolute -bottom-32 left-1/4 h-[26rem] w-[26rem] rounded-full opacity-50 blur-[80px]'
        style={{
          background:
            'radial-gradient(circle at 50% 50%, rgba(34,211,238,0.65), rgba(8,47,73,0.12) 60%, transparent 72%)',
          animation: 'anxFloatC 30s ease-in-out infinite',
        }}
      />
      {/* 细网格，增加“控制台”质感 */}
      <div
        aria-hidden
        className='pointer-events-none absolute inset-0 opacity-[0.14]'
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.55) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.55) 1px, transparent 1px)',
          backgroundSize: '64px 64px',
          maskImage:
            'radial-gradient(ellipse at 30% 40%, black 10%, transparent 72%)',
        }}
      />
      <div
        aria-hidden
        className='pointer-events-none absolute inset-0'
        style={{
          background:
            'linear-gradient(180deg, rgba(2,8,20,0.45) 0%, rgba(2,8,20,0.08) 35%, rgba(2,8,20,0.52) 100%)',
        }}
      />

      <div className='relative z-10 flex items-center justify-between'>
        <span className='flex items-center gap-3'>
          <span className='flex h-9 w-9 items-center justify-center rounded-xl bg-white/12 ring-1 ring-white/25 backdrop-blur'>
            <span className='flex items-end gap-[3px]'>
              <span className='h-2 w-[3px] rounded-full bg-white/70' />
              <span className='h-3.5 w-[3px] rounded-full bg-white' />
              <span className='h-5 w-[3px] rounded-full bg-cyan-200' />
              <span className='h-3 w-[3px] rounded-full bg-white/80' />
            </span>
          </span>
          <span className='flex flex-col leading-tight'>
            <span className='text-sm font-semibold tracking-wide'>
              {loading ? 'Anx 语音' : systemName}
            </span>
            <span className='font-mono text-[10px] tracking-[0.24em] text-white/60 uppercase'>
              VOICE API
            </span>
          </span>
        </span>
        <span className='rounded-full border border-white/20 bg-white/10 px-3 py-1 font-mono text-[10px] tracking-[0.16em] text-white/75 uppercase backdrop-blur'>
          ElevenLabs Compatible
        </span>
      </div>

      <div className='relative z-10 max-w-md'>
        <p className='mb-5 flex items-center gap-3 font-mono text-[10px] tracking-[0.24em] text-white/65 uppercase'>
          <span className='h-px w-8 bg-white/35' aria-hidden='true' />
          Voice for every story
        </p>
        <h2 className='mb-6 max-w-sm font-serif text-[2.35rem] leading-[1.14] font-medium text-white xl:text-[2.9rem]'>
          让每个角色，
          <br />
          都有自己的声音。
        </h2>
        <p className='mb-9 max-w-xs text-sm leading-relaxed text-white/70'>
          中文情感语音合成，12 个音色覆盖甜系、低沉、ASMR 与动漫场景。
        </p>
        <ul className='divide-y divide-white/12 border-y border-white/12'>
          {perks.map((perk, index) => {
            const Icon = perk.icon
            return (
              <li key={perk.title} className='flex items-start gap-4 py-4'>
                <span className='mt-0.5 font-mono text-[10px] text-white/45 tabular-nums'>
                  {String(index + 1).padStart(2, '0')}
                </span>
                <Icon
                  className='mt-0.5 h-4 w-4 shrink-0 text-cyan-100/90'
                  strokeWidth={1.5}
                />
                <div>
                  <p className='text-sm leading-snug font-medium text-white'>
                    {perk.title}
                  </p>
                  <p className='mt-1 text-xs leading-relaxed text-white/60'>
                    {perk.desc}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>
      </div>

      <div className='relative z-10 flex items-center justify-between font-mono text-[10px] tracking-[0.2em] text-white/50 uppercase'>
        <span>anxforever.shop</span>
        <span>{new Date().getFullYear()}</span>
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
