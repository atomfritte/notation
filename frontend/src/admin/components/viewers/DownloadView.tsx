import { Download, FileQuestion } from 'lucide-react'
import { baseName } from '../../lib/fileTypes'

/** Fallback for files with no in-browser preview: name + a download button. */
export function DownloadView({ url, path, note }: { url: string; path: string; note?: string }) {
  const filename = baseName(path)
  return (
    <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
      <FileQuestion size={48} className="text-[var(--notation-fg)] mb-4" />
      <p className="text-[var(--notation-fg)] font-medium mb-1 break-all">{filename}</p>
      <p className="text-sm text-[var(--notation-fg-muted)] mb-6">
        {note ?? 'No inline preview available for this file type.'}
      </p>
      <a
        href={url}
        download={filename}
        className="inline-flex items-center gap-2 px-4 py-2 bg-[var(--notation-accent)] text-[var(--notation-fg-on-accent)] hover:opacity-90 font-medium text-sm rounded-md transition-colors"
      >
        <Download size={14} /> Download
      </a>
    </div>
  )
}
