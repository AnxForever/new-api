import { api } from '@/lib/api'

export interface GalleryWork {
  id: string
  prompt: string
  model: string
  size: string
  ip: string
  hidden: boolean
  createdAt: number
  url: string
}

export interface GalleryWorkPage {
  items: GalleryWork[]
  nextBefore: number | null
}

/** 作品墙列表：只对管理员可用的代理接口 */
export async function listGalleryWorks(params: {
  before?: number | null
  q?: string
  limit?: number
}): Promise<GalleryWorkPage> {
  const res = await api.get('/api/gallery/works', {
    params: {
      limit: params.limit ?? 30,
      ...(params.before ? { before: params.before } : {}),
      ...(params.q ? { q: params.q } : {}),
    },
  })
  return res.data as GalleryWorkPage
}

export async function deleteGalleryWork(id: string): Promise<void> {
  await api.delete(`/api/gallery/works/${id}`)
}

export async function setGalleryWorkHidden(
  id: string,
  hidden: boolean
): Promise<void> {
  await api.patch(`/api/gallery/works/${id}`, { hidden })
}
