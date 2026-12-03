// Opening a path:line in the person's editor (#893, FR9700 to FR9709). The page builds a URL from a setting kept in this browser and makes no request:
// the editor's own URL handler does the opening, and with no setting there is no action at all.
import { createContext, useContext } from 'react'

export const EDITORS = { vscode: 'VS Code', cursor: 'Cursor', idea: 'JetBrains IDE', zed: 'Zed' } as const
export type Editor = keyof typeof EDITORS
const KEY = 'proofmesh.observatory.editor'

export const isEditor = (v: unknown): v is Editor => typeof v === 'string' && Object.hasOwn(EDITORS, v)
/** The stored choice, or null: off by default, and a browser that blocks storage behaves as off. */
export function loadEditor(): Editor | null { try { const v = window.localStorage.getItem(KEY); return isEditor(v) ? v : null } catch { return null } }
export function saveEditor(e: Editor | null): void { try { if (e) window.localStorage.setItem(KEY, e); else window.localStorage.removeItem(KEY) } catch { /* shortcut: not persisted when storage is blocked, the choice still holds for this page view */ } }

/** The URL that opens `path` (relative to the registered `root`) at `line`, or null when there is no editor, root or line to open. */
export function editorUrl(editor: Editor | null, root: string | undefined, path: string, line: number): string | null {
  if (!editor || !root || !path || !Number.isInteger(line) || line < 1) return null
  // The path is repository content: each segment is encoded, so nothing in it can end the path or start a query.
  const abs = `${root.replace(/[\\/]+$/, '')}/${path}`.replace(/\\/g, '/')
  const enc = (abs.startsWith('/') ? abs : `/${abs}`).split('/').map((s) => encodeURIComponent(s).replace(/%3A/g, ':')).join('/')
  return editor === 'idea' ? `idea://open?file=${enc}&line=${line}` : `${editor}://file${enc}:${line}`
}

export const EditorContext = createContext<(path: string, line: number) => string | null>(() => null)

/** A link beside a path:line; a link, so it is reached by Tab and opened by Enter, and named for a screen reader by what it opens. */
export function OpenInEditor({ path, line }: { path: string; line: number }) {
  const href = useContext(EditorContext)(path, line)
  return href ? <a className="open-editor" href={href} aria-label={`Open ${path}:${line} in editor`}>Open in editor</a> : null
}

export function EditorSetting({ value, onChange }: { value: Editor | null; onChange: (e: Editor | null) => void }) {
  return (
    <details className="settings">
      <summary aria-label="Settings" title="Settings">⚙</summary>
      <label>Open in editor <select value={value ?? ''} onChange={(e) => onChange(isEditor(e.target.value) ? e.target.value : null)}>
        <option value="">Off</option>
        {(Object.keys(EDITORS) as Editor[]).map((k) => <option key={k} value={k}>{EDITORS[k]}</option>)}
      </select></label>
    </details>
  )
}
