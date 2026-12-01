// Declared clients (#622): in-house HTTP and messaging wrappers a repository names in `.proofmesh/clients.yaml`. A call to a declared method
// makes the facts a built-in client makes: calls_service, dispatches_to an endpoint, publishes, consumes. Each fact's rule is
// `declared:<name>`. A declared value that is not a constant is unresolved on the caller, never guessed. Data, not code.
import type * as TS from 'typescript'

type Source = { const?: string; arg?: number | string; type_argument?: number; argument_type?: number; config?: boolean; unknown_prefix?: boolean; capture?: string; via?: { attribute?: string; member?: string; argument?: number; property?: string } }
type Value = string | Source
export type ClientRule = { name: string; kind: 'http' | 'publish' | 'consume'; match: { type?: string; method?: string }; service?: Value; path?: Value; verb?: Value; channel?: Value; transport?: string }
/** A fact a declared call makes: the symbol it names (an endpoint, service or channel) and the relationship to it, or why it stays open. */
export type DeclaredFact = { type: 'calls_service' | 'dispatches_to' | 'publishes' | 'consumes'; rule: string; symbol?: { kind: 'service' | 'endpoint' | 'channel'; name: string; qualified: string }; why?: string }

type Result = { text: string } | { why: string }
const last = (s: string) => s.split('.').pop()!
const CONFIG_READS = new Set(['get', 'getOrThrow', 'getString', 'getValue', 'require'])

export function declaredFacts(ts: typeof TS, checker: TS.TypeChecker, rules: ClientRule[], call: TS.CallExpression): DeclaredFact[] {
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ts.isIdentifier(call.expression) ? call.expression.text : undefined
  const candidates = rules.filter((r) => callee !== undefined && (r.match.method === undefined || r.match.method === callee))
  if (!candidates.length) return []
  const declaration = checker.getResolvedSignature(call)?.declaration
  if (!declaration) return []
  const { name, owners } = declarationOf(ts, declaration)
  const out: DeclaredFact[] = []
  for (const r of candidates) {
    if ((r.match.method !== undefined && r.match.method !== name) || (r.match.type !== undefined && !owners.some((o) => o === last(r.match.type!)))) continue
    const rule = `declared:${r.name}`
    const emit = (type: DeclaredFact['type'], kind: 'service' | 'endpoint' | 'channel', res: Result, what: string, qualified = (t: string) => t, short = (t: string) => t) =>
      out.push('text' in res ? { type, rule, symbol: { kind, name: short(res.text), qualified: qualified(res.text) } } : { type, rule, why: `${what} is not known: ${res.why}` })
    if (r.kind === 'http') {
      if (r.service !== undefined) emit('calls_service', 'service', resolve(ts, checker, call, declaration, r.service), 'the service')
      if (r.path !== undefined) {
        const path = resolve(ts, checker, call, declaration, r.path, true), verb = r.verb === undefined ? { text: 'ANY' } : resolve(ts, checker, call, declaration, r.verb)
        if ('text' in path && 'text' in verb) {
          const clean = path.text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/, '').split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, '')
          out.push({ type: 'dispatches_to', rule, symbol: { kind: 'endpoint', name: clean || '/', qualified: `${verb.text.toUpperCase()} ${clean || '/'}` } })
        } else out.push({ type: 'dispatches_to', rule, why: 'text' in path ? `the verb is not known: ${(verb as { why: string }).why}` : `the path is not known: ${path.why}` })
      }
    } else if (r.channel !== undefined) {
      emit(r.kind === 'publish' ? 'publishes' : 'consumes', 'channel', resolve(ts, checker, call, declaration, r.channel), 'the channel', (t) => (r.transport ? `${r.transport}:${t}` : t))
    }
  }
  return out
}

/** The name of a declared function or method, and the names of what declares it: its class, interface, namespace or object, and what a class extends or implements. */
function declarationOf(ts: typeof TS, declaration: TS.SignatureDeclaration | TS.JSDocSignature): { name?: string; owners: string[] } {
  let d: TS.Node = declaration
  if ((ts.isArrowFunction(d) || ts.isFunctionExpression(d)) && d.parent) d = d.parent
  const id = (d as unknown as { name?: TS.Node }).name, name = id && ts.isIdentifier(id) ? id.text : undefined
  const p = d.parent, owners: string[] = []
  if (!p) return { name, owners }
  if (ts.isClassLike(p) || ts.isInterfaceDeclaration(p)) {
    if (p.name) owners.push(p.name.text)
    for (const h of p.heritageClauses ?? []) for (const t of h.types) owners.push(last(t.expression.getText()))
  } else if (ts.isModuleBlock(p)) owners.push(p.parent.name.getText())
  else if (ts.isObjectLiteralExpression(p) && ts.isVariableDeclaration(p.parent)) owners.push(p.parent.name.getText())
  else if (ts.isTypeLiteralNode(p) && ts.isTypeAliasDeclaration(p.parent)) owners.push(p.parent.name.text)
  return { name, owners }
}

function resolve(ts: typeof TS, checker: TS.TypeChecker, call: TS.CallExpression, declaration: TS.SignatureDeclaration | TS.JSDocSignature, value: Value, template = false): Result {
  const v: Source = typeof value === 'string' ? { const: value } : value
  const constant = (e: TS.Expression): string | undefined => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression
    if (ts.isStringLiteralLike(e)) return e.text
    const t = checker.getTypeAtLocation(e)
    return t.isStringLiteral() ? t.value : undefined
  }
  const parts = (e: TS.Expression): Array<string | null> => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression
    const c = constant(e)
    if (c !== undefined) return [c]
    if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.flatMap((s) => [...parts(s.expression), s.literal.text])]
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return [...parts(e.left), ...parts(e.right)]
    return [null]
  }
  const configKey = (e: TS.Expression): string | undefined => {
    if (ts.isPropertyAccessExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.expression.getText() === 'process' && e.expression.name.text === 'env') return e.name.text
    if (ts.isElementAccessExpression(e)) return constant(e.argumentExpression)
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && CONFIG_READS.has(e.expression.name.text) && e.arguments[0]) return constant(e.arguments[0])
    return undefined
  }
  let text: string | undefined
  if (v.const !== undefined) text = v.const
  else if (v.arg !== undefined) {
    const index = typeof v.arg === 'number' ? v.arg : declaration.parameters.findIndex((p) => p.name.getText() === v.arg)
    const e = index < 0 ? undefined : call.arguments[index]
    if (!e) return { why: `argument ${v.arg} is not passed` }
    if (v.config) text = configKey(e)
    else {
      text = constant(e)
      if (text === undefined && v.unknown_prefix) {
        const p = parts(e), rest = p.slice(p.lastIndexOf(null) + 1).join('').replace(/^[._\-:/]+/, '')
        text = rest || undefined
      } else if (text === undefined && template) {
        const p = parts(e)
        text = p.some((x) => x) ? p.map((x) => x ?? '{param}').join('') : undefined
      }
    }
    if (text === undefined) return { why: v.config ? 'it does not read a constant configuration key' : 'it is not a compile-time constant' }
  } else {
    const index = (v.type_argument ?? v.argument_type)!
    const node = v.type_argument !== undefined ? call.typeArguments?.[index] : call.arguments[index]
    const type = !node ? undefined : v.type_argument !== undefined ? checker.getTypeFromTypeNode(node as TS.TypeNode) : checker.getTypeAtLocation(node)
    const r = fromType(ts, constant, type, v)
    if (!('text' in r)) return r
    text = r.text
  }
  if (v.capture) {
    const m = new RegExp(v.capture).exec(text)
    text = m ? (m[1] ?? m[0]) : undefined
    if (!text) return { why: 'it does not match the capture pattern' }
  }
  return { text }
}

/** A type as a value: its simple name, or what a decorator on it or a static property of it gives. */
function fromType(ts: typeof TS, constant: (e: TS.Expression) => string | undefined, type: TS.Type | undefined, v: Source): Result {
  const symbol = type && !(type.flags & ts.TypeFlags.TypeParameter) ? type.aliasSymbol ?? type.getSymbol() : undefined
  if (!symbol || symbol.name.startsWith('__')) return { why: 'the type is not known here' }
  if (!v.via) return { text: symbol.name }
  const position = v.via.argument ?? 0
  const literal = (e: TS.Expression | undefined) => (e === undefined ? undefined : constant(e))
  const decl = symbol.declarations?.find(ts.isClassDeclaration)
  if (!decl) return { why: `${symbol.name} is not a class declared in the repository or its packages` }
  if (v.via.attribute) {
    const wanted = last(v.via.attribute).replace(/Attribute$/, '')
    for (const d of ts.getDecorators(decl) ?? []) {
      const e = d.expression
      if (!ts.isCallExpression(e) || last(e.expression.getText()).replace(/Attribute$/, '') !== wanted) continue
      const arg = v.via.property
        ? (() => { const o = e.arguments[position]; const p = o && ts.isObjectLiteralExpression(o) ? o.properties.find((x): x is TS.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === v.via!.property) : undefined; return p?.initializer })()
        : e.arguments[position]
      const text = literal(arg)
      return text === undefined ? { why: 'the decorator argument is not a constant string' } : { text }
    }
    return { why: `${symbol.name} has no ${v.via.attribute} decorator` }
  }
  const member = decl.members.find((m): m is TS.PropertyDeclaration => ts.isPropertyDeclaration(m) && m.name.getText() === v.via!.member && !!ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword))
  if (!member) return { why: `${symbol.name} has no static property ${v.via.member}` }
  const init = member.initializer
  const text = literal(init && ts.isNewExpression(init) ? init.arguments?.[position] : init)
  return text === undefined ? { why: `${symbol.name}.${v.via.member} is not a constant string, nor created with one` } : { text }
}
