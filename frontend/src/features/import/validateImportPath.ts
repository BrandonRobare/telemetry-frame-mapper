// Client-side mirror of the backend import-path rules (backend/routers/sessions.py):
// the path must be relative and stay inside the server's imports/ directory.
// The backend remains authoritative. This only says so before a wrong path is sent.
export function validateImportPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Write the folder first.'
  if (/^[a-zA-Z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) {
    return 'Write the path as seen from imports/, with no drive letter or slash in front.'
  }
  const segments = trimmed.split(/[\\/]/).filter((segment) => segment !== '')
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
    return 'The folder has to lie in imports/, so its path cannot hold “.” or “..”.'
  }
  return null
}
