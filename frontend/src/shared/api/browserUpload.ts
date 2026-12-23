import type { StartUploadResponse, CompleteUploadResponse } from '../../types/api'
import { apiUrl, postForm, request } from './client'

export interface BrowserUploadFilePlan {
  file: File
  path: string
}

export interface BrowserUploadProgress {
  uploadId: string
  uploadedBytes: number
  totalBytes: number
  status: 'starting' | 'uploading' | 'importing' | 'cancelled'
}

export interface BrowserUploadResult {
  session: NonNullable<CompleteUploadResponse['session']>
  uploadId: string
}

export interface BrowserUploadOptions {
  name: string
  projectId?: number | null
  files: BrowserUploadFilePlan[]
  signal?: AbortSignal
  onProgress?: (progress: BrowserUploadProgress) => void
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError')
}

export function browserUploadDisplayPath(file: File): string {
  const withRelativePath = file as File & { webkitRelativePath?: string }
  return withRelativePath.webkitRelativePath || file.name
}

export function summarizeBrowserUpload(files: BrowserUploadFilePlan[]) {
  return {
    count: files.length,
    totalBytes: files.reduce((sum, item) => sum + item.file.size, 0),
  }
}

export async function uploadBrowserImport({ name, projectId = null, files, signal, onProgress }: BrowserUploadOptions): Promise<BrowserUploadResult> {
  if (files.length === 0) throw new Error('Choose at least one image to upload')
  const totalBytes = files.reduce((sum, item) => sum + item.file.size, 0)
  onProgress?.({ uploadId: '', uploadedBytes: 0, totalBytes, status: 'starting' })

  // No step of an upload has a time limit: large videos on a slow link take as long
  // as they take, and the person can cancel.
  const start = await request<StartUploadResponse>('/uploads/imports/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      project_id: projectId,
      total_bytes: totalBytes,
      files: files.map(({ file, path }) => ({ path, size: file.size })),
    }),
    signal,
  }, null)

  let uploadedBytes = 0
  let completed = false
  try {
    for (const { file, path } of files) {
      let offset = 0
      while (offset < file.size) {
        throwIfAborted(signal)
        const chunk = file.slice(offset, Math.min(file.size, offset + start.chunk_size))
        const form = new FormData()
        form.append('path', path)
        form.append('offset', String(offset))
        form.append('chunk', chunk, file.name)
        await postForm(`/uploads/imports/${start.upload_id}/chunk`, form, { signal, timeoutMs: null })
        offset += chunk.size
        uploadedBytes += chunk.size
        onProgress?.({ uploadId: start.upload_id, uploadedBytes, totalBytes, status: 'uploading' })
      }
    }

    const completedResponse = await request<CompleteUploadResponse>(
      `/uploads/imports/${start.upload_id}/complete`,
      {
        method: 'POST',
        signal,
      },
      null,
    )
    completed = true
    if (!completedResponse.session) throw new Error('Imported session is no longer available')
    onProgress?.({ uploadId: start.upload_id, uploadedBytes, totalBytes, status: 'importing' })
    return { session: completedResponse.session, uploadId: completedResponse.upload_id }
  } catch (error) {
    // #867: never cancel an import whose /complete already succeeded — a
    // network blip after that point must not kill the running import.
    if (!completed) {
      await fetch(apiUrl(`/uploads/imports/${start.upload_id}/cancel`), {
        method: 'POST',
        credentials: 'include',
      }).catch(() => undefined)
    }
    throw error
  }
}
