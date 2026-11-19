import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'

export function PricingBillingNotes() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className='bg-card/60 mx-auto mt-5 max-w-4xl rounded-xl border text-sm sm:mt-6'
    >
      <CollapsibleTrigger className='flex w-full cursor-pointer items-center justify-between px-4 py-3 sm:px-5 sm:py-4'>
        <span className='text-base font-semibold'>
          {t('Billing details', { defaultValue: '计费明细' })}
        </span>
        <ChevronDown
          size={16}
          className={`text-muted-foreground transition-transform duration-200 ${open ? 'rotate-180' : 'rotate-0'}`}
        />
      </CollapsibleTrigger>

      <CollapsibleContent className='px-4 pb-4 sm:px-5 sm:pb-5'>
        <ul className='text-muted-foreground mt-1 list-disc space-y-2 pl-5 leading-relaxed'>
          <li>
            {t(
              'Speech billing counts input Unicode code points, including spaces and newlines. A combined emoji or accented character can contain multiple code points. This is not a token or UTF-8 byte count.',
              {
                defaultValue:
                  '语音按输入文本的 Unicode 码点计费，空格、换行也计入；组合 emoji 或组合重音字符可能包含多个码点。不按 token 或 UTF-8 字节计数。',
              }
            )}
          </li>
          <li>
            {t(
              'Speech prices in the model list are per 1,000 input characters. Output audio is not charged separately. Every successful request is billed, including repeated text and cache hits.',
              {
                defaultValue:
                  '模型列表中的语音价格均为每 1,000 输入字符的价格，输出音频不另计费。每次成功请求均计费，重复文本、命中缓存也会扣费。',
              }
            )}
          </li>
        </ul>

        <h3 className='mt-4 font-medium'>
          {t('Speech input limits per request', {
            defaultValue: '语音单次输入上限',
          })}
        </h3>
        <dl className='text-muted-foreground mt-2 space-y-3 break-words'>
          <div className='grid gap-1 sm:grid-cols-[1fr_auto] sm:gap-4'>
            <dt>
              <code>eleven-v3</code> / <code>eleven-v3-conversational</code>
            </dt>
            <dd>{t('5,000 characters', { defaultValue: '5,000 字符' })}</dd>
          </div>
          <div className='grid gap-1 sm:grid-cols-[1fr_auto] sm:gap-4'>
            <dt>
              <code>eleven-v4</code> / <code>eleven-v4-turbo</code> /{' '}
              <code>eleven-multilingual-v2</code> /{' '}
              <code>eleven-storytel-v2</code>
            </dt>
            <dd>{t('10,000 characters', { defaultValue: '10,000 字符' })}</dd>
          </div>
          <div className='grid gap-1 sm:grid-cols-[1fr_auto] sm:gap-4'>
            <dt>
              <code>eleven-flash-v2.5</code> / <code>eleven-turbo-v2.5</code>
            </dt>
            <dd>{t('40,000 characters', { defaultValue: '40,000 字符' })}</dd>
          </div>
        </dl>

        <div className='text-muted-foreground mt-4 space-y-2 leading-relaxed break-words'>
          <p>
            {t(
              'Compatibility aliases: tts-1 and gpt-4o-mini-tts use eleven-v4-turbo; tts-1-hd uses eleven-v4. All three have a 10,000-character limit and are not native OpenAI speech models.',
              {
                defaultValue:
                  '兼容别名：tts-1、gpt-4o-mini-tts 映射到 eleven-v4-turbo；tts-1-hd 映射到 eleven-v4。三个别名均限 10,000 字符，并非 OpenAI 原生语音模型。',
              }
            )}
          </p>
          <p>
            <a
              href='/docs/#audio-rp-voices'
              className='text-primary underline underline-offset-4'
            >
              {t('How to fill in a voice ID', {
                defaultValue: '怎么填 Voice ID',
              })}
            </a>
          </p>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
