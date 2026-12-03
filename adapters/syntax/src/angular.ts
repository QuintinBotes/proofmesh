// Angular component templates (FR9610): the tags and expressions a template uses and the names it binds, read by offset with no Angular compiler.

import type { Use } from './sfc.js'

export type AngularTemplate = { uses: Use[]; locals: Set<string> }
type Piece = { text: string; start: number }

const blank = (s: string) => s.replace(/[^\n\r]/g, ' ')

/** `src` cut at each top-level `sep` (outside quotes and brackets), each piece with its offset in `src`. */
function splitTop(src: string, sep: (c: string, next: string | undefined, prev: string | undefined) => boolean): Piece[] {
  const out: Piece[] = []
  let depth = 0, from = 0
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (c === '"' || c === "'" || c === '`') { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++ }
    else if (!depth && sep(c, src[i + 1], src[i - 1])) { out.push({ text: src.slice(from, i), start: from }); from = i + 1 }
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth--
  }
  return [...out, { text: src.slice(from), start: from }]
}

/** Where the parenthesis opened at `at` closes, past nested ones and strings; the text's end when it does not. */
function parenEnd(code: string, at: number): number {
  const rest = splitTop(code.slice(at + 1), (c) => c === ')')
  return at + 1 + rest[0]!.text.length
}

/**
 * The tags and expressions of a template, in order, and the names the template itself binds (`#ref`, `let x`, `as x`, `@for (x of ...)`, `@let x`),
 * which a component member of the same name does not reach. Pipes are cut off an expression, their arguments kept as expressions.
 */
// shortcut: a name bound anywhere in a template shadows a component member of that name everywhere in it; scope them if a fixture needs it.
export function readAngularTemplate(text: string): AngularTemplate {
  const code = text.replace(/<!--[\s\S]*?(?:-->|$)/g, blank), uses: Use[] = [], locals = new Set<string>()
  const expr = (src: string, start: number): void => {
    const [head, ...pipes] = splitTop(src, (c, next, prev) => c === '|' && next !== '|' && prev !== '|')
    if (head!.text.trim()) uses.push({ expr: head!.text, start: start + head!.start })
    for (const pipe of pipes) for (const arg of splitTop(pipe.text, (c) => c === ':').slice(1)) if (arg.text.trim()) uses.push({ expr: arg.text, start: start + pipe.start + 1 + arg.start })
  }
  /** `{{ }}` interpolations of a text or an attribute value. */
  const interpolations = (src: string, start: number): void => {
    for (let i = src.indexOf('{{'); i >= 0; i = src.indexOf('{{', i)) {
      const close = src.indexOf('}}', i + 2)
      if (close < 0) return
      expr(src.slice(i + 2, close), start + i + 2)
      i = close + 2
    }
  }
  /** `*dir="let o of items; trackBy: f; let i = index"` and `*ngIf="a as b; else tpl"`: the expressions of the microsyntax. */
  const micro = (value: string, start: number): void => {
    splitTop(value, (c) => c === ';' || c === ',').forEach((chunk, i) => {
      const at = start + chunk.start
      const ofm = /^\s*let\s+(\w+)\s+of\s+(.*)$/ds.exec(chunk.text), letm = /^\s*let\s+(\w+)/.exec(chunk.text)
      if (ofm) { locals.add(ofm[1]!); expr(ofm[2]!, at + ofm.indices![2]![0]) }
      else if (letm) locals.add(letm[1]!)
      else {
        const key = /^\s*\w+\s*:\s*(.*)$/ds.exec(chunk.text) ?? (i ? /^\s*\w+\s+(.+)$/ds.exec(chunk.text) : null), as = /^(.*?)\s+as\s+(\w+)\s*$/s.exec(key ? key[1]! : chunk.text)
        if (as) locals.add(as[2]!)
        const body = as ? as[1]! : key ? key[1]! : chunk.text
        expr(body, at + (key ? key.indices![1]![0] : 0))
      }
    })
  }
  /** `@if (a; as b)`, `@for (x of xs; track x.id; let i = $index)`, `@switch (a)`, `@case (b)`, `@else if (c)`, `@let x = e;`. */
  for (const m of code.matchAll(/(?<![\w@.])@(else\s+if|if|for|switch|case|let)\b\s*/g)) {
    const at = m.index + m[0].length
    if (m[1] === 'let') {
      const name = /^(\w+)\s*=\s*/.exec(code.slice(at))
      if (!name) continue
      locals.add(name[1]!)
      const end = splitTop(code.slice(at + name[0].length), (c) => c === ';')[0]!.text.length
      expr(code.slice(at + name[0].length, at + name[0].length + end), at + name[0].length)
      continue
    }
    if (code[at] !== '(') continue
    const inner = code.slice(at + 1, parenEnd(code, at))
    splitTop(inner, (c) => c === ';').forEach((piece, i) => {
      const start = at + 1 + piece.start
      if (m[1] !== 'for') {
        const as = /^\s*as\s+(\w+)/.exec(piece.text)
        if (as) locals.add(as[1]!); else if (!i) expr(piece.text, start)
        return
      }
      const item = /^\s*(\w+)\s+of\s+(.*)$/ds.exec(piece.text), track = /^\s*track\s+(.*)$/ds.exec(piece.text)
      if (item && !i) { locals.add(item[1]!); expr(item[2]!, start + item.indices![2]![0]) }
      else if (track) expr(track[1]!, start + track.indices![1]![0])
      else for (const name of piece.text.matchAll(/\b(\w+)\s*=/g)) locals.add(name[1]!)
    })
  }
  for (let i = 0; i < code.length;) {
    if (code[i] === '<' && /[A-Za-z]/.test(code[i + 1] ?? '')) {
      const tag = /^[A-Za-z][\w.:-]*/.exec(code.slice(i + 1))![0]
      let j = i + 1 + tag.length
      while (j < code.length && code[j] !== '>') {
        if (/\s|\//.test(code[j]!)) { j++; continue }
        const name = /^[^\s=>/]+/.exec(code.slice(j))?.[0] ?? code[j]!
        j += name.length
        const eq = /^\s*=\s*/.exec(code.slice(j))
        if (!eq) { if (/^(#|ref-)/.test(name)) locals.add(name.replace(/^(#|ref-)/, '')); continue }
        j += eq[0].length
        const q = code[j], vstart = q === '"' || q === "'" ? j + 1 : j
        const vend = q === '"' || q === "'" ? (code.indexOf(q, vstart) + 1 || code.length + 1) - 1 : vstart + /^[^\s>]*/.exec(code.slice(vstart))![0].length
        j = q === '"' || q === "'" ? vend + 1 : vend
        const value = text.slice(vstart, vend)
        if (/^(#|ref-)/.test(name)) locals.add(name.replace(/^(#|ref-)/, ''))
        else if (/^let-/.test(name)) locals.add(name.slice(4))
        else if (name.startsWith('*')) micro(value, vstart)
        else if (/^(\[|\(|bind-|on-|bindon-)/.test(name)) expr(value, vstart)
        else interpolations(value, vstart)
      }
      uses.push({ tag, start: i, end: Math.min(j + 1, code.length) })
      i = j + 1
    } else if (code.startsWith('{{', i)) {
      const close = code.indexOf('}}', i + 2)
      if (close < 0) break
      expr(text.slice(i + 2, close), i + 2)
      i = close + 2
    } else i++
  }
  return { uses: uses.sort((a, b) => a.start - b.start), locals }
}
