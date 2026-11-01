export function PricingBillingNotes() {
  return (
    <section className='bg-card/60 mx-auto mt-5 max-w-4xl rounded-xl border p-4 text-sm sm:mt-6 sm:p-5'>
      <h2 className='text-base font-semibold'>计费明细</h2>
      <ul className='text-muted-foreground mt-3 list-disc space-y-1.5 pl-5 leading-relaxed'>
        <li>
          按 Unicode 字符计费：1 个汉字、1 个英文字母、1 个标点、1 个
          emoji 都算 1 字符；不按 token 或 UTF-8 字节计算。
        </li>
        <li>
          只对输入文本扣费，输出音频不另计费；相同文本命中缓存时不重复扣费。
        </li>
        <li>
          余额 ¥1 等于 ¥1，按量扣费、无有效期；充值 ¥1 起，支付宝到账后即可使用。
        </li>
      </ul>

      <div className='mt-4 overflow-x-auto'>
        <table className='w-full min-w-[560px] border-collapse text-left'>
          <thead>
            <tr className='border-b'>
              <th className='py-2 pr-3 font-medium'>档位</th>
              <th className='py-2 pr-3 font-medium'>模型</th>
              <th className='py-2 pr-3 text-right font-medium'>价格</th>
              <th className='py-2 text-right font-medium'>单次上限</th>
            </tr>
          </thead>
          <tbody className='text-muted-foreground'>
            <tr className='border-b border-dashed'>
              <td className='py-2 pr-3 align-top'>标准</td>
              <td className='py-2 pr-3'>
                <code>eleven-v4</code> / <code>eleven-v3</code> /{' '}
                <code>eleven-multilingual-v2</code> /{' '}
                <code>eleven-storytel-v2</code> / <code>tts-1-hd</code>
              </td>
              <td className='py-2 pr-3 text-right whitespace-nowrap'>
                ¥0.24 / 1000 字符
              </td>
              <td className='py-2 text-right whitespace-nowrap'>
                5,000–10,000
              </td>
            </tr>
            <tr>
              <td className='py-2 pr-3 align-top'>半价</td>
              <td className='py-2 pr-3'>
                <code>eleven-v4-turbo</code> /{' '}
                <code>eleven-v3-conversational</code> /{' '}
                <code>eleven-flash-v2.5</code> /{' '}
                <code>eleven-turbo-v2.5</code> / <code>tts-1</code> /{' '}
                <code>gpt-4o-mini-tts</code>
              </td>
              <td className='py-2 pr-3 text-right whitespace-nowrap'>
                ¥0.12 / 1000 字符
              </td>
              <td className='py-2 text-right whitespace-nowrap'>
                5,000–40,000
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className='text-muted-foreground mt-4 space-y-1.5 leading-relaxed'>
        <p>
          注册赠送 <strong className='text-foreground'>¥1.20 额度</strong>
          （按 v4 约 5,000 字符，Turbo/Flash 约 10,000 字符）。
        </p>
        <p>
          邀请好友注册，<strong className='text-foreground'>双方各得 ¥0.60</strong>
          （按 v4 约 2,500 字符）；每人最多 10 次邀请奖励。
        </p>
        <p>
          <code>eleven-turbo-v2</code> 与 <code>eleven-flash-v2</code>{' '}
          不支持中文语言码，已下架，不会出现在可选列表中。
        </p>
      </div>
    </section>
  )
}
