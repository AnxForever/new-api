/*
Copyright (C) 2023-2026 QuantumNous
二创：登录/注册合并页（stylekit 式 segmented 切换）
*/
import { useLocation, useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useStatus } from '@/hooks/use-status'
import { isCreatorStudio } from '@/lib/creator-studio'

import { AuthLayout } from '../auth-layout'
import { TermsFooter } from '../components/terms-footer'
import { SignUpForm } from '../sign-up/components/sign-up-form'
import { UserAuthForm } from './components/user-auth-form'

type AuthMode = 'login' | 'register'

export function SignIn() {
  const { t } = useTranslation()
  const { redirect } = useSearch({ from: '/(auth)/sign-in' })
  const resetEmail = useLocation({
    select: (current) => current.state.resetEmail,
  })
  const { status } = useStatus()
  const [authMode, setAuthMode] = useState<AuthMode>('login')

  const registerAllowed = status?.register_enabled !== false
  const passwordLoginAllowed =
    (status?.password_login_enabled ?? status?.data?.password_login_enabled) !==
    false
  const signInDescription = passwordLoginAllowed
    ? t(
        'Use your registered email or username. If you have never set an Anx password, choose “Forgot password?” below.'
      )
    : t('Sign in to your account to continue')

  const loginForm = (
    <UserAuthForm initialUsername={resetEmail} redirectTo={redirect} />
  )
  const registerForm = (
    <SignUpForm
      redirectTo={redirect}
      onRegistered={() => setAuthMode('login')}
    />
  )

  if (isCreatorStudio) {
    const activeMode = registerAllowed ? authMode : 'login'
    return (
      <AuthLayout creatorArtwork>
        <div className='mb-7 space-y-2 sm:mb-8'>
          <h1 className='font-serif text-[2.65rem] leading-[1.12] font-medium tracking-tight sm:text-5xl'>
            {activeMode === 'login'
              ? t('Welcome back')
              : t('Create an account')}
          </h1>
          {activeMode === 'login' && (
            <p className='text-muted-foreground text-sm leading-relaxed'>
              {t('Use your existing 11lab.cn account to sign in.')}
            </p>
          )}
        </div>
        {registerAllowed ? (
          <Tabs
            value={activeMode}
            onValueChange={(value) => {
              if (value === 'login' || value === 'register') setAuthMode(value)
            }}
            className='gap-6'
          >
            <TabsList
              aria-label={t('Account action')}
              variant='line'
              className='border-border w-full justify-start gap-6 border-b px-0 group-data-horizontal/tabs:h-11'
            >
              <TabsTrigger value='login' className='flex-none px-2.5'>
                {t('Sign in')}
              </TabsTrigger>
              <TabsTrigger value='register' className='flex-none px-2.5'>
                {t('Sign up')}
              </TabsTrigger>
            </TabsList>
            <TabsContent value='login'>{loginForm}</TabsContent>
            <TabsContent value='register'>{registerForm}</TabsContent>
          </Tabs>
        ) : (
          loginForm
        )}
        <TermsFooter
          variant={activeMode === 'login' ? 'sign-in' : 'sign-up'}
          status={status}
          className='mt-6'
        />
      </AuthLayout>
    )
  }

  return (
    <AuthLayout>
      <div className='mb-5'>
        <div className='mb-4 flex items-center justify-between'>
          <span className='inline-flex items-center gap-2.5'>
            <span className='bg-foreground text-background flex h-8 w-8 items-center justify-center font-serif text-xs font-bold shadow-[4px_4px_0_var(--accent)]'>
              ANX
            </span>
            <span className='text-muted-foreground font-mono text-[11px] tracking-[0.22em] uppercase'>
              Anx
            </span>
          </span>
          <span className='text-muted-foreground font-mono text-[10px] tracking-[0.18em] uppercase'>
            {authMode === 'login' ? t('Secure access') : t('Sign up')}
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

        <h1 className='mb-2 font-serif text-3xl leading-[1.05] sm:text-4xl md:text-[2.75rem]'>
          {authMode === 'login' ? t('Welcome back') : t('Create an account')}
        </h1>
        <p className='text-muted-foreground max-w-sm text-sm leading-relaxed'>
          {authMode === 'login'
            ? signInDescription
            : t('Register with an email address.')}
        </p>
      </div>

      {authMode === 'login' ? loginForm : registerForm}

      <TermsFooter
        variant='sign-in'
        status={status}
        className='mt-5 text-center'
      />
    </AuthLayout>
  )
}
