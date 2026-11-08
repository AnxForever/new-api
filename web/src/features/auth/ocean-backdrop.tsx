import { lazy, Suspense, useEffect, useState } from 'react'

const OceanCanvas = lazy(() => import('./ocean-canvas'))

const PALETTE = [
  'hsl(195, 70%, 86%)',
  'hsl(199, 95%, 72%)',
  'hsl(184, 68%, 62%)',
  'hsl(190, 80%, 50%)',
  'hsl(204, 85%, 38%)',
  'hsl(203, 85%, 28%)',
]

function supportsWebGL2() {
  if (typeof document === 'undefined') return false
  if (typeof WebGL2RenderingContext === 'undefined') return false
  try {
    const canvas = document.createElement('canvas')
    return Boolean(canvas.getContext('webgl2'))
  } catch {
    return false
  }
}

/**
 * 浅海背景：CSS 海面兜底 → WebGL 流体渐变增强 → 暗角与颗粒保读性。
 * 搬运自 contest_hei 的实现，保证 fallback、reduced-motion 和 WebGL 降级一致。
 */
export function OceanBackdrop({ className = '' }: { className?: string }) {
  const [ready, setReady] = useState(false)
  const [canAnimate, setCanAnimate] = useState(false)

  useEffect(() => {
    if (!supportsWebGL2()) return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setCanAnimate(!query.matches)
    sync()
    query.addEventListener?.('change', sync)
    setReady(true)
    return () => query.removeEventListener?.('change', sync)
  }, [])

  return (
    <div
      aria-hidden='true'
      className={`pointer-events-none absolute inset-0 overflow-hidden bg-[hsl(var(--ocean-mist))] ${className}`}
    >
      <div className='ocean-mesh-fallback absolute inset-0' />
      <div className='ocean-drift-a absolute -top-24 -left-24 size-[22rem]' />
      <div className='ocean-drift-b absolute top-1/4 -right-20 size-[20rem]' />
      <div className='ocean-drift-c absolute -bottom-28 left-1/3 size-[24rem]' />

      {ready ? (
        <Suspense fallback={null}>
          <div className='animate-fade-in absolute inset-0'>
            <OceanCanvas colors={PALETTE} animated={canAnimate} />
          </div>
        </Suspense>
      ) : null}

      <div className='ocean-depth absolute inset-0' />
      <div className='absolute inset-0 bg-gradient-to-b from-[hsl(var(--ocean-mist))]/15 via-transparent to-transparent' />
      <div className='absolute inset-0 bg-gradient-to-t from-[hsl(var(--ocean-mist))]/55 via-[hsl(var(--ocean-mist))]/8 to-transparent' />
      <div className='absolute inset-0 bg-gradient-to-r from-[hsl(var(--ocean-mist))]/40 from-0% via-[hsl(var(--ocean-mist))]/12 via-[38%] to-transparent to-[72%]' />
      <div className='ocean-sheen absolute inset-0' />
      <div className='ocean-sweep absolute inset-0' />
      <div className='ocean-grain absolute inset-0 opacity-[0.2] mix-blend-soft-light' />
    </div>
  )
}
