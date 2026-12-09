import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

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

/** First-visit tips on voice selection, access and model compatibility. */
export function VoiceStudioGuide(props: { fish?: boolean }) {
  const { t } = useTranslation()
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
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>
            {t('Using voices? Start with these three tips')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'Check voice availability and model compatibility before generating speech.'
            )}
          </DialogDescription>
        </DialogHeader>

        <ol className='space-y-3 text-sm'>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>
              1
            </span>
            <span>
              <strong>{t('Choose an available voice first.')}</strong>{' '}
              {t(
                'Prefer voices available on this site or your own completed clones. Clicking Use selects a voice; it does not verify synthesis access.'
              )}
            </span>
          </li>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>
              2
            </span>
            <span>
              <strong>{t('A preview is not synthesis authorization.')}</strong>{' '}
              {t(
                'Community visibility, previews and selection do not guarantee synthesis access here. Adding a voice to a personal external account does not guarantee access on this site.'
              )}
            </span>
          </li>
          <li className='flex gap-2'>
            <span className='text-muted-foreground w-4 shrink-0 font-medium'>
              3
            </span>
            <span>
              <strong>{t('Match the model to the voice.')}</strong>{' '}
              {t(
                'Choose a speech model compatible with the selected voice. Do not assume every voice works with the same model.'
              )}
            </span>
          </li>
          {props.fish ? (
            <li className='flex gap-2'>
              <span className='text-muted-foreground w-4 shrink-0 font-medium'>
                4
              </span>
              <span>
                <strong>{t('Fish serves the official voice pool.')}</strong>{' '}
                {t(
                  'Choose a Fish voice or your own clone. ElevenLabs-only tools such as Audio Isolation are not available in this mode.'
                )}
              </span>
            </li>
          ) : (
            <li className='flex gap-2'>
              <span className='text-muted-foreground w-4 shrink-0 font-medium'>
                4
              </span>
              <span>
                <strong>{t('Pick eleven-v3 for natural Chinese RP.')}</strong>{' '}
                {t(
                  'Prefer eleven-v3 for expressive Chinese reads and natural tags like [laughs]; avoid forcing [whispers] on eleven-v4. Clean noisy clone samples with Audio Isolation before cloning.'
                )}
              </span>
            </li>
          )}
        </ol>

        <p className='text-muted-foreground text-xs'>
          {t(
            'If synthesis reports voice not found, choose another available voice or contact support to check access.'
          )}
        </p>

        <DialogFooter>
          <Button onClick={close}>{t('Got it')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
