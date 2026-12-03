// Credentials committed in source (FR9400 to FR9408): a span shaped like a well-known token, a private key's material, or a high-entropy
// string assigned to a name such as `secret`, `token` or `password` is overwritten in the captured copy, byte for byte, before anything
// reads it, so no answer, signature, doc comment, search term, bundle or Observatory view can return it. Adapters analyse the captured
// copy, ranges and line numbers stay those of the working tree, and the snapshot records only how many spans each rule redacted per file.
import { redactValues } from './env-vars.js'

/** Part of snapshot identity: a change to the rules captures, and so indexes, again. */
export const SECRETS_VERSION = '1'

/**
 * The well-known token shapes, one alternative per rule, each named by its group (`AccountKey=` stays: only the key after it is a secret).
 * Every rule is pinned here and none downloads anything. One scan with literal prefixes keeps capture fast; a word character on either
 * side means the shape is part of a longer word, which is no token.
 */
const TOKENS = new RegExp([
  '(?<aws>(?:AKIA|ASIA)[0-9A-Z]{16})', '(?<gcp>AIza[0-9A-Za-z_-]{35})', 'AccountKey=(?<azure>[A-Za-z0-9+/]{86}==)',
  '(?<github>gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})', '(?<gitlab>glpat-[A-Za-z0-9_-]{20,})', '(?<slack>xox[abprs]-[A-Za-z0-9-]{10,})',
  '(?<jwt>eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})', '(?<private_key>-----BEGIN )',
].join('|'), 'dg')
/** A quoted value long enough to be a credential; it counts only when it looks random and a credential's name is assigned it. */
const QUOTED = /(["'`])[^"'`\\\x00-\x20\x7f-\xff]{16,256}\1/g
/** What stands before such a value: a name that holds a credential, an optional type, and an assignment (`=`, `:`, `:=`, `=>`). */
const ASSIGNED = /(?<![A-Za-z0-9_])[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|credential|api_?key|access_?key|private_?key|signing_?key|auth_?key|encryption_?key|client_?key)[A-Za-z0-9_-]*["']?\s*(?::\s*[A-Za-z_][\w.<>?[\]]*\s*)?(?::=|=>|=|:)\s*[@$rbuf]{0,2}$/i
/** A private key block; only its key material is redacted, so the header and any code between its lines stay as they are. */
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,16384}?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/y
/** A run of base64 key material: not part of an escape such as `\n`, whose letter it would otherwise take. */
const MATERIAL = /(?:(?<=\\[nr])|(?<![\\A-Za-z0-9+/=]))[A-Za-z0-9+/=]{16,}/g

/** Bits per character: a random token has many, a word or a placeholder few. */
function entropy(s: string): number {
  const n = new Map<string, number>()
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1)
  let h = 0
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length)
  return h
}

/** A value assigned to a credential name that is one: letters and digits mixed at random, not a template, a URL or a word with a version. */
const credentialValue = (v: string) => /\d/.test(v) && /[A-Za-z]/.test(v) && !/[${}<>%]|:\/\/|(?:x{4}|\*{4}|example|change|placeholder|dummy|sample)/i.test(v) && entropy(v) >= 3.5 && !/^(?:[A-Za-z]+[-_.])+[A-Za-z]*\d{0,3}$/.test(v)

export type Span = { start: number; end: number; rule: string }

/** The credential spans of a text read as latin1, so offsets are byte offsets; sorted, not overlapping. */
export function secretSpans(text: string): Span[] {
  const out: Span[] = []
  const word = (i: number) => /\w/.test(text[i] ?? '')
  for (const m of text.matchAll(TOKENS)) {
    if (word(m.index - 1)) continue
    const [rule, at] = Object.entries(m.indices!.groups!).find(([, v]) => v)!
    if (rule === 'private_key') {
      PRIVATE_KEY.lastIndex = m.index
      const block = PRIVATE_KEY.exec(text)
      if (block) for (const k of block[0].matchAll(MATERIAL)) out.push({ start: block.index + k.index, end: block.index + k.index + k[0].length, rule: 'private-key' })
    } else if (!word(at![1])) out.push({ start: at![0], end: at![1], rule: rule.replaceAll('_', '-') })
  }
  for (const m of text.matchAll(QUOTED)) {
    const v = m[0].slice(1, -1)
    if (credentialValue(v) && ASSIGNED.test(text.slice(Math.max(0, m.index - 160), m.index))) out.push({ start: m.index + 1, end: m.index + m[0].length - 1, rule: 'secret' })
  }
  out.sort((a, b) => a.start - b.start || b.end - a.end)
  let end = 0
  return out.filter((s) => s.start >= end && (end = s.end) >= 0)
}

/**
 * The bytes with every credential span overwritten: `[redacted:<rule>]` where it fits, `[redacted]` where only that does, `*` for the rest,
 * and line breaks kept, so every range and line stays where it was. `rules` counts the spans by rule; it holds no value.
 */
export function redactSecrets(bytes: Buffer): { bytes: Buffer; rules: Record<string, number> } {
  const text = bytes.toString('latin1')
  const spans = secretSpans(text)
  if (!spans.length) return { bytes, rules: {} }
  const out = Buffer.from(bytes)
  const rules: Record<string, number> = {}
  for (const s of spans) {
    rules[s.rule] = (rules[s.rule] ?? 0) + 1
    const marker = [`[redacted:${s.rule}]`, '[redacted]'].find((m) => m.length <= s.end - s.start) ?? ''
    for (let i = s.start, j = 0; i < s.end; i++) if (out[i] !== 10 && out[i] !== 13) out[i] = j < marker.length ? marker.charCodeAt(j++) : 0x2a
  }
  return { bytes: out, rules }
}

/** A file's bytes as the snapshot captures them: a deploy file's variable values blanked (FR2263), then any credential redacted. */
export const capturedBytes = (p: string, language: string | null | undefined, bytes: Buffer) => redactSecrets(language === 'deploy' ? redactValues(p, bytes) : bytes)
