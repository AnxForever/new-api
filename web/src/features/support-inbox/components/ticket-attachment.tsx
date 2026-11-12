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
import { useEffect, useState } from 'react'

import { api } from '@/lib/api'

import { supportTicketAttachmentUrl } from '../api'

type TicketAttachmentProps = {
  ticketId: string
  index: number
  alt?: string
  className?: string
}

/**
 * The dashboard authenticates with a Bearer token, so a plain <img src> would
 * arrive without credentials and get a 401. Fetch the bytes through the shared
 * client instead and render them from an object URL.
 */
export function TicketAttachment({
  ticketId,
  index,
  alt = '',
  className,
}: TicketAttachmentProps) {
  const query = useQuery({
    queryKey: ['support-ticket', ticketId, 'attachment', index],
    queryFn: async ({ signal }) => {
      const response = await api.get<Blob>(
        supportTicketAttachmentUrl(ticketId, index),
        {
          responseType: 'blob',
          signal,
          // React Query owns deduplication; a shared promise could belong to an
          // aborted mount.
          disableDuplicate: true,
          skipErrorHandler: true,
          skipBusinessError: true,
        }
      )
      return response.data.type.startsWith('image/') ? response.data : null
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
    meta: { errorToast: false },
  })
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    if (!query.data) return
    const url = URL.createObjectURL(query.data)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [query.data])

  if (!src) {
    return <span aria-hidden='true' className={className} />
  }
  return <img src={src} alt={alt} className={className} />
}
