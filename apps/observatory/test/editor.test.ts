import { describe, expect, it } from 'vitest'
import { editorUrl, isEditor, loadEditor } from '../src/editor'

describe('FR9701 FR9705 a path:line opens by the URL scheme of the chosen editor, from the registered root', () => {
  it('builds each editor its own URL', () => {
    expect(editorUrl('vscode', '/work/app', 'src/a.ts', 12)).toBe('vscode://file/work/app/src/a.ts:12')
    expect(editorUrl('cursor', '/work/app/', 'src/a.ts', 3)).toBe('cursor://file/work/app/src/a.ts:3')
    expect(editorUrl('zed', '/work/app', 'src/a.ts', 3)).toBe('zed://file/work/app/src/a.ts:3')
    expect(editorUrl('idea', '/work/app', 'src/a.ts', 7)).toBe('idea://open?file=/work/app/src/a.ts&line=7')
    // A Windows root keeps its drive and uses forward slashes.
    expect(editorUrl('vscode', 'C:\\work\\app', 'src\\a.ts', 1)).toBe('vscode://file/C:/work/app/src/a.ts:1')
  })
})

describe('FR9702 FR9704 no editor, no root or no line means no URL, and a path cannot change the URL it is in', () => {
  it('is null without an editor, a root, a path or a line of one or more', () => {
    expect(editorUrl(null, '/r', 'a.ts', 1)).toBeNull()
    expect(editorUrl('vscode', undefined, 'a.ts', 1)).toBeNull()
    expect(editorUrl('vscode', '/r', '', 1)).toBeNull()
    expect(editorUrl('vscode', '/r', 'a.ts', 0)).toBeNull()
    expect(editorUrl('vscode', '/r', 'a.ts', 1.5)).toBeNull()
  })
  it('encodes each segment so a file name cannot end the path or start a query', () => {
    expect(editorUrl('idea', '/r', 'a b&line=9#x?y.ts', 4)).toBe('idea://open?file=/r/a%20b%26line%3D9%23x%3Fy.ts&line=4')
    expect(editorUrl('vscode', '/r', 'a b#c.ts', 2)).toBe('vscode://file/r/a%20b%23c.ts:2')
  })
  it('knows only the four editors, and a browser without storage has none chosen', () => {
    expect(['vscode', 'cursor', 'idea', 'zed'].every(isEditor)).toBe(true)
    expect(isEditor('javascript:alert(1)')).toBe(false)
    expect(isEditor('toString')).toBe(false)
    expect(loadEditor()).toBeNull()
  })
})
