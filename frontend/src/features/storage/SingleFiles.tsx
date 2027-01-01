import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { del, get } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Choice } from '../../shared/components/Choice'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import ReadError from '../../shared/components/ReadError'
import Table from '../../shared/components/Table'
import { useToast } from '../../shared/hooks/useToast'
import { formatWhen } from '../../shared/utils/day'
import type { StorageFileItem, StorageFileList } from '../../types/api'
import { formatBytes } from './formatBytes'

const FOLDERS = { imports: 'Imports', processed: 'Processed files', exports: 'Exports' }

/** What lies directly in a folder of the app, one file at a time. */
export default function SingleFiles() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  const [folder, setFolder] = useState<keyof typeof FOLDERS>('imports')
  const [asked, setAsked] = useState<StorageFileItem | null>(null)
  const { data, isLoading, isLoadingError } = useQuery<StorageFileList>({
    queryKey: ['storage-files', folder],
    queryFn: () => get<StorageFileList>(`/storage/files?directory=${folder}`),
  })
  const remove = useMutation({
    mutationFn: (file: StorageFileItem) => del(`/storage/file?directory=${folder}&filename=${encodeURIComponent(file.name)}`),
    onSuccess: () => {
      setAsked(null)
      void qc.invalidateQueries({ queryKey: ['storage-summary'] })
      return qc.invalidateQueries({ queryKey: ['storage-files', folder] })
    },
    onError: (error: Error, file) => addToast(`Could not delete ${file.name}: ${error.message}`, 'error'),
  })
  const files = data?.files ?? []
  return (
    <section>
      <h2>Single files</h2>
      <p className="fm-muted">What lies directly in a folder. Files in the folders inside it are not listed.</p>
      <Choice label="Folder" options={FOLDERS} value={folder} onChange={setFolder} />
      {isLoading && <p role="status">Loading the list…</p>}
      {isLoadingError && <ReadError />}
      {data && files.length === 0 && <p className="fm-muted">No files directly in {FOLDERS[folder]}.</p>}
      {files.length > 0 && (
        <Table label={`Files in ${FOLDERS[folder]}`} columns={['Name', 'Size', 'Changed', '']}>
          {files.map((file) => (
            <tr key={file.path}>
              <td>{file.name}</td>
              <td>{formatBytes(file.size_bytes)}</td>
              <td>{formatWhen(new Date(file.modified * 1000).toISOString())}</td>
              <td><Button variant="quiet" aria-label={`Delete ${file.name}`} disabled={remove.isPending} onClick={() => setAsked(file)}>Delete</Button></td>
            </tr>
          ))}
        </Table>
      )}
      <ConfirmDialog
        open={asked !== null}
        title="Delete this file?"
        description={<>This deletes <strong>{asked?.name}</strong> ({formatBytes(asked?.size_bytes ?? 0)}). It cannot be brought back.</>}
        confirmLabel="Delete file"
        danger
        loading={remove.isPending}
        onCancel={() => setAsked(null)}
        onConfirm={() => { if (asked) remove.mutate(asked) }}
      />
    </section>
  )
}
