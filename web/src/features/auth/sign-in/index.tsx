/*
Copyright (C) 2023-2026 QuantumNous
二创：登录/注册合并页（stylekit 式 segmented 切换）
*/
import { useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useStatus } from '@/hooks/use-status'

import { AuthLayout } from '../auth-layout'
import { TermsFooter } from '../components/terms-footer'
import { SignUpForm } from '../sign-up/components/sign-up-form'
import { UserAuthForm } from './components/user-auth-form'

type AuthMode = 'login' | 'register'

export function SignIn() {
  const { t } = useTranslation()
  const { redirect } = useSearch({ from: '/(auth)/sign-in' })
  const { status } = useStatus()
  const [authMode, setAuthMode] = useState<AuthMode>('login')

  const registerAllowed = status?.register_enabled !== false

  return (
    <AuthLayout>
      <div className='mb-5'>
        <div className='mb-4 flex items-center justify-between'>
          <span className='inline-flex items-center gap-2.5'>
            <span className='bg-foreground text-background flex h-8 w-8 items-center justify-center font-serif text-xs font-bold shadow-[4px_4px_0_var(--accent)]'>
              ANX
            </span>
            <span className='text-muted font-mono text-[11px] tracking-[0.22em] uppercase'>
              Anx
            </span>
          </span>
          <span className='text-muted font-mono text-[10px] tracking-[0.18em] uppercase'>
            {authMode === 'login'
              ? t('Secure access')
              : status?.register_invitation_code_enabled ? t('Invite only') : t('Sign up')}
          </span>
        </div>

        {/* 登录/注册切换 */}
        {registerAllowed && (
          <div
            role='group'
            aria-label={t('Account action')}
            className='border-border bg-foreground/[0.025] mb-5 grid grid-cols-2 rounded-xl border p-1'
          >
            <button
              type='button'
              aria-pressed={authMode === 'login'}
              onClick={() => setAuthMode('login')}
              className={`min-h-11 rounded-lg px-3 text-sm font-medium transition-colors ${
                authMode === 'login'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-foreground/70 hover:text-foreground'
              }`}
            >
              {t('Sign in')}
            </button>
            <button
              type='button'
              aria-pressed={authMode === 'register'}
              onClick={() => setAuthMode('register')}
              className={`min-h-11 rounded-lg px-3 text-sm font-medium transition-colors ${
                authMode === 'register'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-foreground/70 hover:text-foreground'
              }`}
            >
              {t('Sign up')}
            </button>
          </div>
        )}

        <h1 className='mb-2 font-serif text-4xl leading-[1.05] md:text-[2.75rem]'>
          {authMode === 'login' ? t('Welcome back') : t('Create an account')}
        </h1>
        <p className='text-muted max-w-sm text-sm leading-relaxed'>
          {authMode === 'login'
            ? t('Sign in to your account to continue')
            : status?.register_invitation_code_enabled
              ? t('Register with your invitation code to get started')
              : '使用 QQ 邮箱验证后即可注册，无需邀请码。'}
        </p>
      </div>

      {authMode === 'login' ? (
        <UserAuthForm redirectTo={redirect} />
      ) : (
        <SignUpForm />
      )}

      <TermsFooter
        variant='sign-in'
        status={status}
        className='mt-5 text-center'
      />
    </AuthLayout>
  )
}
