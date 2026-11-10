import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

const SEEN_KEY = 'newapi:voice-guide:v1'

/**
 * 音色工坊首次访问的三个要点。
 * 日志里最常见的报错是 `The selected voice was not found`——基本都是
 * 选了社区音色库里别人的音色，或者把别的站点的 Voice ID 粘进来了。
 */
export function VoiceStudioGuide() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    try {
      if (!window.localStorage.getItem(SEEN_KEY)) setOpen(true)
    } catch {
      // 隐私模式下读不到 localStorage 就不弹，避免每次刷新都打扰
    }
  }, [])

  const close = () => {
    try {
      window.localStorage.setItem(SEEN_KEY, '1')
    } catch {
      // ignore
    }
    setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>第一次用音色？先看三条</DialogTitle>
          <DialogDescription>
            选错音色是最常见的报错来源，按下面来基本不会踩坑。
          </DialogDescription>
        </DialogHeader>

        <ol className='space-y-3 text-sm'>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>1</span>
            <span>
              <strong>音色直接用列表里的。</strong>
              音色工坊里点「使用」的音色都挂在本站账号下，能直接合成；复制 Voice
              ID 接到酒馆、阅读等软件时也一样。
            </span>
          </li>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>2</span>
            <span>
              <strong>「社区音色库」里的音色不要直接选。</strong>
              那些属于别人的账号，要先去 ElevenLabs 官方「添加到我的音色」才能用，
              否则会报 <code className='text-xs'>The selected voice was not found</code>。
            </span>
          </li>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>3</span>
            <span>
              <strong>模型要和音色配套。</strong>
              接入外部软件时 Endpoint 填
              <code className='mx-1 text-xs'>https://anxforever.shop/v1</code>
              ，模型选 eleven-v4 / eleven-v3 / eleven-flash，Key 用你自己的令牌。
            </span>
          </li>
        </ol>

        <p className='text-muted-foreground text-xs'>
          报 voice not found 时，回音色工坊重新选一个本站音色即可。
        </p>

        <DialogFooter>
          <Button onClick={close}>知道了</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
