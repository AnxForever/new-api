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
import { useQuery } from '@tanstack/react-query'
import {
  CreditCard,
  Loader2,
  RefreshCw,
  ReceiptText,
  TrendingUp,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react'
import { useMemo, useState, type ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts'

import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { IconBadge, type IconBadgeTone } from '@/components/ui/icon-badge'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getBusinessOverview } from '@/features/dashboard/api'
import type { BusinessDaily } from '@/features/dashboard/types'
import {
  formatLocalCurrencyAmount,
  formatQuotaWithCurrency,
  quotaToDisplayAmount,
} from '@/lib/currency'
import { formatNumber } from '@/lib/format'

const RANGE_OPTIONS = [7, 30, 90] as const
type RangeDays = (typeof RANGE_OPTIONS)[number]

const SKELETON_STAT_KEYS = ['revenue', 'consumption', 'users', 'paying'] as const

interface BusinessDashboardProps {
  className?: string
}

interface StatCardProps {
  icon: ComponentType<{ className?: string }>
  tone: IconBadgeTone
  label: string
  value: string
  hint: string
}

function StatCard({ icon: Icon, tone, label, value, hint }: StatCardProps) {
  return (
    <Card className='gap-0 py-0 shadow-xs'>
      <CardContent className='flex flex-col gap-3 p-4'>
        <div className='flex items-center justify-between gap-2'>
          <span className='text-muted-foreground text-xs font-medium'>
            {label}
          </span>
          <IconBadge tone={tone} size='sm'>
            <Icon />
          </IconBadge>
        </div>
        <div className='text-2xl font-semibold tracking-tight tabular-nums'>
          {value}
        </div>
        <div className='text-muted-foreground text-xs'>{hint}</div>
      </CardContent>
    </Card>
  )
}

function BusinessSkeleton() {
  return (
    <div className='space-y-3'>
      <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
        {SKELETON_STAT_KEYS.map((key) => (
          <div key={key} className='rounded-xl border p-4'>
            <Skeleton className='h-4 w-24' />
            <Skeleton className='mt-4 h-7 w-32' />
            <Skeleton className='mt-3 h-3 w-40' />
          </div>
        ))}
      </div>
      <Skeleton className='h-80 w-full rounded-xl' />
    </div>
  )
}

function percent(part: number, total: number): number {
  if (!total) return 0
  return Math.min(100, Math.max(0, Math.round((part / total) * 100)))
}

function shortDate(date: string): string {
  const [, month, day] = date.split('-')
  return month && day ? `${month}/${day}` : date
}

export function BusinessDashboard({ className }: BusinessDashboardProps) {
  const { t, i18n } = useTranslation()
  const [days, setDays] = useState<RangeDays>(30)
  const [refreshKey, setRefreshKey] = useState(0)

  const range = useMemo(() => {
    // Refresh recomputes the window so a long-open tab does not keep stale end.
    void refreshKey
    const end = Math.floor(Date.now() / 1000)
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const start = Math.floor(today.getTime() / 1000) - (days - 1) * 86400
    return { start, end }
  }, [days, refreshKey])

  const timezoneOffset = useMemo(() => {
    // A refresh may happen after a DST change; recompute with the range.
    void refreshKey
    return -new Date().getTimezoneOffset()
  }, [refreshKey])

  const query = useQuery({
    queryKey: [
      'dashboard-business',
      range.start,
      range.end,
      timezoneOffset,
    ],
    queryFn: () =>
      getBusinessOverview({
        start_timestamp: range.start,
        end_timestamp: range.end,
        tz_offset: timezoneOffset,
      }),
    staleTime: 60_000,
  })

  const chartConfig = useMemo<ChartConfig>(
    () => ({
      revenue: {
        label: t('Top-up revenue'),
        color: 'var(--chart-1)',
      },
      consumption: {
        label: t('Consumption value'),
        color: 'var(--chart-2)',
      },
    }),
    [t]
  )

  const chartData = useMemo(
    () =>
      (query.data?.daily ?? []).map((item: BusinessDaily) => ({
        date: shortDate(item.date),
        revenue: Number(item.revenue) || 0,
        consumption: quotaToDisplayAmount(item.consumed_quota),
      })),
    [query.data?.daily]
  )

  const summary = query.data?.summary
  const newUsers = summary?.new_users ?? 0
  const payingRate = percent(summary?.new_paying_users ?? 0, newUsers)
  const callingRate = percent(summary?.new_active_users ?? 0, newUsers)
  const money = (value: number | undefined) =>
    formatLocalCurrencyAmount(value ?? 0, { locale: i18n.language })
  const quota = (value: number | undefined) =>
    formatQuotaWithCurrency(value ?? 0, { locale: i18n.language })

  return (
    <div className={className ?? 'space-y-3'}>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <Tabs
          value={String(days)}
          onValueChange={(value) => setDays(Number(value) as RangeDays)}
        >
          <TabsList>
            {RANGE_OPTIONS.map((option) => (
              <TabsTrigger key={option} value={String(option)}>
                {t('Last {{days}} days', { days: option })}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Button
          variant='outline'
          size='sm'
          onClick={() => setRefreshKey((value) => value + 1)}
          disabled={query.isFetching}
        >
          {query.isFetching ? (
            <Loader2 className='size-4 animate-spin' />
          ) : (
            <RefreshCw className='size-4' />
          )}
          {t('Refresh')}
        </Button>
      </div>

      {query.isLoading ? <BusinessSkeleton /> : null}
      {!query.isLoading && (query.isError || !summary) ? (
        <Card>
          <CardContent className='text-muted-foreground flex flex-col items-center gap-3 py-12 text-sm'>
            <span>{t('Failed to load business data')}</span>
            <Button variant='outline' size='sm' onClick={() => query.refetch()}>
              <RefreshCw className='size-4' />
              {t('Retry')}
            </Button>
          </CardContent>
        </Card>
      ) : null}
      {!query.isLoading && !query.isError && summary ? (
        <>
          <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
            <StatCard
              icon={Wallet}
              tone='chart-1'
              label={t('Top-up revenue')}
              value={money(summary.revenue)}
              hint={t('{{value}} successful top-ups', {
                value: formatNumber(summary.topup_orders),
              })}
            />
            <StatCard
              icon={ReceiptText}
              tone='chart-2'
              label={t('Consumption value')}
              value={quota(summary.consumed_quota)}
              hint={t('{{value}} requests', {
                value: formatNumber(summary.requests),
              })}
            />
            <StatCard
              icon={UserPlus}
              tone='chart-3'
              label={t('New users')}
              value={formatNumber(summary.new_users)}
              hint={t('{{paid}} paid · {{called}} called', {
                paid: formatNumber(summary.new_paying_users),
                called: formatNumber(summary.new_active_users),
              })}
            />
            <StatCard
              icon={CreditCard}
              tone='chart-4'
              label={t('Paying users')}
              value={formatNumber(summary.paying_users)}
              hint={t('{{value}} active users', {
                value: formatNumber(summary.active_users),
              })}
            />
            <StatCard
              icon={TrendingUp}
              tone='chart-5'
              label={t('Average order value')}
              value={money(summary.average_order)}
              hint={t('Revenue per successful top-up')}
            />
            <StatCard
              icon={Wallet}
              tone='success'
              label={t('Outstanding balance')}
              value={quota(summary.outstanding_quota)}
              hint={t('Unused balance across all users')}
            />
            <StatCard
              icon={Users}
              tone='info'
              label={t('Registered → paid')}
              value={`${payingRate}%`}
              hint={t('Users registered in this period who paid')}
            />
            <StatCard
              icon={Users}
              tone='warning'
              label={t('Registered → called')}
              value={`${callingRate}%`}
              hint={t('Users registered in this period who called a model')}
            />
          </div>

          <Card className='gap-0 py-0 shadow-xs'>
            <CardHeader className='gap-1 border-b px-4 py-3 sm:px-5'>
              <CardTitle className='text-base'>
                {t('Revenue and consumption trend')}
              </CardTitle>
              <CardDescription>
                {t(
                  'Daily top-up revenue and the value of consumed quota. Revenue only counts successful top-ups.'
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className='px-2 py-4 sm:px-4'>
              <ChartContainer
                config={chartConfig}
                className='aspect-auto h-[280px] w-full'
              >
                <AreaChart
                  data={chartData}
                  margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient
                      id='business-revenue'
                      x1='0'
                      y1='0'
                      x2='0'
                      y2='1'
                    >
                      <stop
                        offset='5%'
                        stopColor='var(--color-revenue)'
                        stopOpacity={0.35}
                      />
                      <stop
                        offset='95%'
                        stopColor='var(--color-revenue)'
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                    <linearGradient
                      id='business-consumption'
                      x1='0'
                      y1='0'
                      x2='0'
                      y2='1'
                    >
                      <stop
                        offset='5%'
                        stopColor='var(--color-consumption)'
                        stopOpacity={0.3}
                      />
                      <stop
                        offset='95%'
                        stopColor='var(--color-consumption)'
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey='date'
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                    minTickGap={24}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={70}
                    tickFormatter={(value: number) =>
                      formatLocalCurrencyAmount(value, {
                        compact: true,
                        locale: i18n.language,
                      })
                    }
                  />
                  <ChartTooltip
                    content={
                      <ChartTooltipContent
                        formatter={(value) =>
                          formatLocalCurrencyAmount(Number(value), {
                            locale: i18n.language,
                          })
                        }
                      />
                    }
                  />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Area
                    type='monotone'
                    dataKey='revenue'
                    stroke='var(--color-revenue)'
                    strokeWidth={2}
                    fill='url(#business-revenue)'
                  />
                  <Area
                    type='monotone'
                    dataKey='consumption'
                    stroke='var(--color-consumption)'
                    strokeWidth={2}
                    fill='url(#business-consumption)'
                  />
                </AreaChart>
              </ChartContainer>
            </CardContent>
          </Card>

          <Card className='gap-0 py-0 shadow-xs'>
            <CardHeader className='gap-1 border-b px-4 py-3 sm:px-5'>
              <CardTitle className='text-base'>
                {t('New-user conversion')}
              </CardTitle>
              <CardDescription>
                {t(
                  'Among users registered in this period, how many paid or called a model.'
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className='grid gap-5 p-4 sm:grid-cols-2 sm:p-5'>
              <div className='space-y-2'>
                <div className='flex items-center justify-between text-sm'>
                  <span>{t('Registered → paid')}</span>
                  <span className='font-medium tabular-nums'>
                    {formatNumber(summary.new_paying_users)} /{' '}
                    {formatNumber(summary.new_users)} · {payingRate}%
                  </span>
                </div>
                <Progress value={payingRate} className='bg-muted' />
                <p className='text-muted-foreground text-xs'>
                  {t('Users registered in this period who paid')}
                </p>
              </div>
              <div className='space-y-2'>
                <div className='flex items-center justify-between text-sm'>
                  <span>{t('Registered → called')}</span>
                  <span className='font-medium tabular-nums'>
                    {formatNumber(summary.new_active_users)} /{' '}
                    {formatNumber(summary.new_users)} · {callingRate}%
                  </span>
                </div>
                <Progress value={callingRate} className='bg-muted' />
                <p className='text-muted-foreground text-xs'>
                  {t('Users registered in this period who called a model')}
                </p>
              </div>
            </CardContent>
          </Card>

          <div className='grid gap-3 xl:grid-cols-2'>
            <Card className='gap-0 py-0 shadow-xs'>
              <CardHeader className='gap-1 border-b px-4 py-3 sm:px-5'>
                <CardTitle className='text-base'>{t('Top models')}</CardTitle>
                <CardDescription>
                  {t('Ranked by consumed quota in this period')}
                </CardDescription>
              </CardHeader>
              <CardContent className='p-0'>
                {query.data?.top_models.length ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('Model')}</TableHead>
                        <TableHead className='text-right'>
                          {t('Calls')}
                        </TableHead>
                        <TableHead className='text-right'>
                          {t('Consumption value')}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {query.data.top_models.map((item) => (
                        <TableRow key={item.model_name}>
                          <TableCell className='max-w-[240px] truncate font-medium'>
                            {item.model_name || '-'}
                          </TableCell>
                          <TableCell className='text-right tabular-nums'>
                            {formatNumber(item.count)}
                          </TableCell>
                          <TableCell className='text-right tabular-nums'>
                            {quota(item.quota)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : (
                  <div className='text-muted-foreground py-10 text-center text-sm'>
                    {t('No data in this period')}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card className='gap-0 py-0 shadow-xs'>
              <CardHeader className='gap-1 border-b px-4 py-3 sm:px-5'>
                <CardTitle className='text-base'>{t('Top users')}</CardTitle>
                <CardDescription>
                  {t('Ranked by consumed quota in this period')}
                </CardDescription>
              </CardHeader>
              <CardContent className='p-0'>
                {query.data?.top_users.length ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('User')}</TableHead>
                        <TableHead className='text-right'>
                          {t('Calls')}
                        </TableHead>
                        <TableHead className='text-right'>
                          {t('Consumption value')}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {query.data.top_users.map((item) => (
                        <TableRow key={item.user_id}>
                          <TableCell className='max-w-[240px] truncate font-medium'>
                            {item.username || `#${item.user_id}`}
                          </TableCell>
                          <TableCell className='text-right tabular-nums'>
                            {formatNumber(item.count)}
                          </TableCell>
                          <TableCell className='text-right tabular-nums'>
                            {quota(item.quota)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : (
                  <div className='text-muted-foreground py-10 text-center text-sm'>
                    {t('No data in this period')}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      ) : null}
    </div>
  )
}
