// The installed parser only reads Astro syntax. All offsets returned to the TS adapter are UTF-16.
import { createRequire } from 'node:module'
import type { Node } from '@astrojs/compiler/types'
import type { Sfc, TemplateScope, Use } from './sfc.js'

export function readAstro(text: string): Sfc {
  const empty = (error: string): Sfc => ({ scripts: [], markup: [], error })
  const { parse } = createRequire(import.meta.url)('@astrojs/compiler/sync') as typeof import('@astrojs/compiler/sync')
  let parsed: ReturnType<typeof parse>
  try { parsed = parse(text, { position: true }) } catch { return empty('astro_parse_error') }
  const error = parsed.diagnostics.find(d => d.severity === 1)
  if (error) return empty('astro_parse_error:' + error.code)

  const scripts: Sfc['scripts'] = [], uses: Use[] = []
  // Astro's source offsets are bytes, including when a tag follows a non-ASCII character on the same line.
  const bytes = Buffer.byteLength(text)
  let offsets: Uint32Array | undefined
  if (bytes !== text.length) {
    offsets = new Uint32Array(bytes + 1)
    let byte = 0, index = 0
    for (const char of text) {
      offsets[byte] = index
      byte += Buffer.byteLength(char)
      index += char.length
    }
    offsets[bytes] = index
  }
  const position = (byte: number) => offsets ? offsets[byte]! : byte
  const stack: Array<{ node: Node; scope?: TemplateScope }> = [{ node: parsed.ast }]
  while (stack.length) {
    const item = stack.pop()!, node = item.node
    const scope = item.scope
    if (node.type === 'frontmatter' && node.position) {
      const start = position(node.position.start.offset) + 3, end = start + node.value.length
      if (text.slice(start, end) !== node.value || !text.startsWith('---', end)) return empty('unclosed_frontmatter')
      scripts.push({ start, end, lang: 'ts' })
    }
    if (node.type === 'component' && node.position) {
      let start = position(node.position.start.offset)
      if (text[start] === '<') start++
      if (text[start - 1] !== '<' || !text.startsWith(node.name, start)) return empty('astro_tag_position')
      uses.push({ tag: node.name, start, end: start + node.name.length, scope })
    }
    if ('children' in node) {
      if (node.type === 'expression') {
        // A placeholder for each nested tag keeps its position inside surrounding JS scopes.
        const expression = { text: '' }
        const nested = node.children.map(child => {
          const offset = expression.text.length
          expression.text += child.type === 'text' ? child.value : 'null'
          return { node: child, scope: { expression, offset, outer: scope } }
        })
        for (let i = nested.length - 1; i >= 0; i--) stack.push(nested[i]!)
        continue
      }
      for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, scope })
    }
  }
  return { scripts, markup: [], uses }
}
