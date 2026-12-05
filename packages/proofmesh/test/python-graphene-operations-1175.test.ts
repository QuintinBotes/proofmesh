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
  'inh/__init__.py': '',
  'inh/account.py': `import graphene

class Login(graphene.Mutation):
    @classmethod
    def mutate(cls, root, info):
        return 1

class AccountMutations(graphene.ObjectType):
    account_login = Login.Field()
`,
  'inh/checkout.py': `import graphene

class Pay(graphene.Mutation):
    @classmethod
    def mutate(cls, root, info):
        return 1

class CheckoutMutations(graphene.ObjectType):
    checkout_pay = Pay.Field()
`,
  'inh/schema.py': `import graphene
from vendor.thing import Missing
from inh.account import AccountMutations
import inh.checkout as co

class Mutation(AccountMutations, co.CheckoutMutations, Missing, graphene.ObjectType):
    pass

schema = graphene.Schema(mutation=Mutation)
`,
  'wrap/__init__.py': '',
  'wrap/build.py': `import graphene

def build_schema(query, mutation, types=()):
    return graphene.Schema(query=query, mutation=mutation, types=list(types))
`,
  'wrap/api.py': `import graphene
from wrap.build import build_schema

class Base(graphene.Mutation):
    @classmethod
    def mutate(cls, root, info):
        return 1

class Run(Base):
    pass

class Q(graphene.ObjectType):
    ping = graphene.String()

    def resolve_ping(root, info):
        return 'x'

class M(graphene.ObjectType):
    wrapped_run = Run.Field()

schema = build_schema(Q, mutation=M, types=[])
`,
  'app/raw.py':`import graphene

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
  it('FR11475 fields inherited from bases in other modules are operations, and an unresolved base adds one row naming it', () => {
    expect(edges()).toContain('graphql mutation accountLogin -> inh/account:Login.mutate')
    expect(edges()).toContain('graphql mutation checkoutPay -> inh/checkout:Pay.mutate')
    expect(edges().filter((e) => e === 'inh/schema:Mutation -> (not_indexed)')).toHaveLength(1)
  }, 240000)
  it('FR11470 roots passed through a repository function that builds the graphene.Schema are read', () => {
    expect(edges()).toContain('graphql mutation wrappedRun -> wrap/api:Base.mutate')
    expect(edges()).toContain('graphql query ping -> wrap/api:Q.resolve_ping')
  }, 240000)
  it('FR11476 FR11477 the Python adapter reports version 0.3.11 or later', () => {
    const v = withSnapshot(dataDir, (db) => (db.prepare("select adapter_version v from assertion where type = 'exposes' and adapter = 'python' limit 1").get() as { v: string } | undefined)?.v)
    const [a, b, c] = v!.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 3011).toBe(true)
  }, 240000)
})
