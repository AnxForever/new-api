/*
Copyright (C) 2023-2026 QuantumNous
二创：/login 别名 → /sign-in（兼容旧入口）
*/
import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/(auth)/login')({
  beforeLoad: ({ location }) => {
    throw redirect({
      to: '/sign-in',
      search: location.search,
      replace: true,
    })
  },
})
