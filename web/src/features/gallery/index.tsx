import { useCallback, useEffect, useRef, useState } from 'react'
import { Image as ImageIcon, Loader2, RefreshCw, Search, Trash2 } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

import {
  deleteGalleryWork,
  listGalleryWorks,
  setGalleryWorkHidden,
  type GalleryWork,
} from './api'

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

function WorkCard({
  work,
  onToggleHidden,
  onDelete,
  onPreview,
}: {
  work: GalleryWork
  onToggleHidden: (work: GalleryWork) => void
  onDelete: (work: GalleryWork) => void
  onPreview: (work: GalleryWork) => void
}) {
  const [expanded, setExpanded] = useState(false)

  return (
    <Card
      className={cn(
        'gap-0 overflow-hidden p-0 transition-opacity',
        work.hidden && 'opacity-50'
      )}
    >
      <button
        type='button'
        onClick={() => onPreview(work)}
        className='block aspect-square w-full cursor-zoom-in overflow-hidden bg-muted'
      >
        <img
          src={work.url}
          alt=''
          loading='lazy'
          className='h-full w-full object-cover transition-transform duration-200 hover:scale-[1.02]'
        />
      </button>
      <div className='flex flex-col gap-2 p-3'>
        <p
          onClick={() => setExpanded((value) => !value)}
          className={cn(
            'cursor-pointer text-xs leading-relaxed text-foreground/85',
            !expanded && 'line-clamp-3'
          )}
          title={work.prompt}
        >
          {work.prompt || '（无提示词）'}
        </p>
        <div className='text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]'>
          {work.model && <span>{work.model}</span>}
          {work.size && <span>{work.size}</span>}
          <span>{formatTime(work.createdAt)}</span>
          {work.ip && <span className='opacity-70'>{work.ip}</span>}
        </div>
        <div className='flex items-center gap-1.5'>
          <Button
            size='sm'
            variant='ghost'
            className='h-7 px-2 text-xs'
            onClick={() => onToggleHidden(work)}
          >
            {work.hidden ? '恢复' : '隐藏'}
          </Button>
          <Button
            size='sm'
            variant='ghost'
            className='text-destructive hover:text-destructive h-7 px-2 text-xs'
            onClick={() => onDelete(work)}
          >
            <Trash2 className='size-3.5' />
            删除
          </Button>
        </div>
      </div>
    </Card>
  )
}

export function Gallery() {
  const [works, setWorks] = useState<GalleryWork[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [nextBefore, setNextBefore] = useState<number | null>(null)
  const [preview, setPreview] = useState<GalleryWork | null>(null)
  const requestId = useRef(0)

  const load = useCallback(
    async (options: { append?: boolean; q?: string } = {}) => {
      const id = ++requestId.current
      setLoading(true)
      setError('')
      try {
        const page = await listGalleryWorks({
          before: options.append ? nextBefore : null,
          q: options.q ?? query,
          limit: 30,
        })
        if (id !== requestId.current) return
        setWorks((current) =>
          options.append ? [...current, ...page.items] : page.items
        )
        setNextBefore(page.nextBefore)
      } catch (err) {
        if (id !== requestId.current) return
        setError(err instanceof Error ? err.message : '加载失败')
      } finally {
        if (id === requestId.current) setLoading(false)
      }
    },
    [nextBefore, query]
  )

  useEffect(() => {
    void load()
    // 只在首次挂载时拉第一页
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleToggleHidden = async (work: GalleryWork) => {
    const next = !work.hidden
    setWorks((current) =>
      current.map((item) =>
        item.id === work.id ? { ...item, hidden: next } : item
      )
    )
    try {
      await setGalleryWorkHidden(work.id, next)
    } catch {
      setWorks((current) =>
        current.map((item) =>
          item.id === work.id ? { ...item, hidden: work.hidden } : item
        )
      )
      setError('更新失败，请重试')
    }
  }

  const handleDelete = async (work: GalleryWork) => {
    if (!window.confirm('删除后图片和记录都会消失，确认？')) return
    try {
      await deleteGalleryWork(work.id)
      setWorks((current) => current.filter((item) => item.id !== work.id))
    } catch {
      setError('删除失败，请重试')
    }
  }

  return (
    <div className='mx-auto w-full max-w-[1600px] px-3 py-5 sm:px-6 sm:py-7'>
      <div className='mb-4 flex flex-wrap items-center gap-3'>
        <div className='flex items-center gap-2'>
          <ImageIcon className='text-muted-foreground size-5' />
          <h1 className='text-xl font-semibold tracking-tight'>作品墙</h1>
          <Badge variant='secondary'>{works.length}</Badge>
        </div>
        <div className='ms-auto flex w-full items-center gap-2 sm:w-auto'>
          <div className='relative flex-1 sm:w-64'>
            <Search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void load({ q: event.currentTarget.value })
              }}
              placeholder='搜索提示词，回车确认'
              className='h-9 pl-8'
            />
          </div>
          <Button
            size='sm'
            variant='outline'
            className='h-9'
            onClick={() => void load({ q: query })}
            disabled={loading}
          >
            {loading ? (
              <Loader2 className='size-3.5 animate-spin' />
            ) : (
              <RefreshCw className='size-3.5' />
            )}
            刷新
          </Button>
        </div>
      </div>

      <p className='text-muted-foreground mb-3 text-xs'>
        工作台每次生成成功后会自动上报缩略图（长边 768px），这里可以审核、隐藏或删除。
      </p>

      {error && (
        <p className='text-destructive mb-3 text-sm' role='alert'>
          {error}
        </p>
      )}

      {works.length === 0 && !loading ? (
        <div className='text-muted-foreground rounded-xl border border-dashed py-20 text-center text-sm'>
          {query ? '没有匹配的作品' : '还没有作品，等用户生成后就会出现'}
        </div>
      ) : (
        <div className='grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5'>
          {works.map((work) => (
            <WorkCard
              key={work.id}
              work={work}
              onToggleHidden={handleToggleHidden}
              onDelete={handleDelete}
              onPreview={setPreview}
            />
          ))}
        </div>
      )}

      {nextBefore && (
        <div className='mt-5 flex justify-center'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => void load({ append: true })}
            disabled={loading}
          >
            {loading ? <Loader2 className='size-3.5 animate-spin' /> : null}
            加载更多
          </Button>
        </div>
      )}

      {preview && (
        <div
          className='fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/85 p-4'
          onClick={() => setPreview(null)}
        >
          <img
            src={preview.url}
            alt={preview.prompt}
            className='max-h-[92vh] max-w-full rounded-lg object-contain'
          />
        </div>
      )}
    </div>
  )
}
