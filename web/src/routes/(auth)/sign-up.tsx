/*
Copyright (C) 2023-2026 QuantumNous
二创：/sign-up 重定向到 /sign-in（登录/注册已合并为一页）
*/
import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/(auth)/sign-up')({
  beforeLoad: ({ location }) => {
    throw redirect({
      to: '/sign-in',
      search: location.search,
      replace: true,
    })
  },
})
