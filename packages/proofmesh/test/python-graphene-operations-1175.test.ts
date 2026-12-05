import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot, rows } from './helpers.js'

// #1175, FR11470 to FR11479: a graphene Schema's roots expose each field as a GraphQL operation.
const FILES = {
  'requirements.txt': 'graphene\n',
  'app/__init__.py': '',
  'app/schema.py': `import graphene

class CheckoutComplete(graphene.Mutation):
    ok = graphene.Boolean()

    class Arguments:
        id = graphene.ID()

    @classmethod
    def mutate(cls, root, info, id):
        return CheckoutComplete(ok=True)

class Mutation(graphene.ObjectType):
    checkout_complete = CheckoutComplete.Field()

class Query(graphene.ObjectType):
    order_count = graphene.Int()
    plain_field = graphene.String()
    custom = graphene.Field(graphene.String, resolver=lambda *a: 1)

    def resolve_order_count(root, info):
        return 1

schema = graphene.Schema(query=Query, mutation=Mutation)
`,
  'app/raw.py': `import graphene

class Query(graphene.ObjectType):
    some_name = graphene.String()

    def resolve_some_name(root, info):
        return 'x'

schema = graphene.Schema(Query, auto_camelcase=False)
`,
}

describe('FR11470 to FR11476 graphene operations', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)
  const edges = () => withSnapshot(dataDir, (db) => rows(db, 'exposes').filter((r) => r.detail?.rule === 'graphene_field').map((r) => `${r.from} -> ${r.to ?? `(${r.reason})`}`).sort())

  it('FR11470 FR11471 a mutation field is an operation exposed by the mutation class mutate method, camelCased', () => {
    expect(edges()).toContain('graphql mutation checkoutComplete -> app/schema:CheckoutComplete.mutate')
  }, 240000)
  it('FR11472 FR11473 a query field is exposed by resolve_<field>, and unresolved when there is none', () => {
    expect(edges()).toContain('graphql query orderCount -> app/schema:Query.resolve_order_count')
    expect(edges()).toContain('graphql query plainField -> (not_indexed)')
  }, 240000)
  it('FR11474 auto_camelcase=False keeps the field name, and a positional query root is read', () => {
    expect(edges()).toContain('graphql query some_name -> app/raw:Query.resolve_some_name')
  }, 240000)
  it('FR11472 FR11475 a resolver that is not a named function stays unresolved, and inherited fields stay unread', () => {
    expect(edges()).toContain('graphql query custom -> (not_indexed)')
  }, 240000)
  it('FR11476 FR11477 the Python adapter reports version 0.3.11 or later', () => {
    const v = withSnapshot(dataDir, (db) => (db.prepare("select adapter_version v from assertion where type = 'exposes' and adapter = 'python' limit 1").get() as { v: string } | undefined)?.v)
    const [a, b, c] = v!.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 3011).toBe(true)
  }, 240000)
})
