import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { copyTrackedFixture, indexedDataDir, tool } from './helpers.js'

// FR10050 to FR10055 are traced to this file in policy/traceability.json (FR10055 is the entries themselves). #969: a table's pii lists the members of the
// entity mapped to it and of its own base classes, never those of a sibling subclass of the same base. The repository is fixtures/cs-pii plus one file.
type Table = { qualified_name: string; pii?: { columns: Array<{ column: string; property?: { qualified_name: string } }>; endpoints: unknown[] } }
let d: string
beforeAll(async () => {
  const repo = copyTrackedFixture('cs-pii')
  fs.writeFileSync(path.join(repo, 'src/Shop.Data/Hierarchy.cs'), `using Microsoft.EntityFrameworkCore;
namespace App;
public abstract class BaseEntity { public int Id { get; set; } }
public class Invoice : BaseEntity { public decimal Total { get; set; } }
public class Client : BaseEntity { public string Email { get; set; } = ""; public System.DateTime BirthDate { get; set; } }
public abstract class Person : BaseEntity { public string Email { get; set; } = ""; }
public class Employee : Person { public string Title { get; set; } = ""; }
public class Contractor : Person { public string PhoneNumber { get; set; } = ""; }
public class Ledger : DbContext
{
    public DbSet<Invoice> Invoices { get; set; } = null!;
    public DbSet<Client> Clients { get; set; } = null!;
    public DbSet<Employee> Employees { get; set; } = null!;
}
`)
  fs.writeFileSync(path.join(repo, 'src/Shop.Data/Tpt.cs'), `using Microsoft.EntityFrameworkCore;
namespace App.Tpt;
public class Person { public int Id { get; set; } public string Email { get; set; } = ""; }
public class Contractor : Person { public string PhoneNumber { get; set; } = ""; }
public class Ledger2 : DbContext
{
    public DbSet<Person> People { get; set; } = null!;
    public DbSet<Contractor> Contractors { get; set; } = null!;
}
`)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 240000)

const ask = (table: string) => (tool(d, 'get_table_reach', { table }).data as { tables: Table[] }).tables[0]!
const props = (t: Table) => (t.pii?.columns ?? []).map((c) => c.property?.qualified_name).sort()

describe('FR10050 FR10051 FR10052 a table lists the personal data of its own entity, not of a sibling (#969)', () => {
  it('FR10050 a table whose entity has no personal data has no pii block, though a sibling of the same base class has', () => {
    expect(ask('Invoices').pii).toBeUndefined()
  })
  it('FR10051 the table of the sibling keeps its own personal data', () => {
    expect(props(ask('Clients'))).toEqual(['App.Client.BirthDate', 'App.Client.Email'])
  })
  it('FR10052 a member inherited from the entity own base class is listed, and a sibling subclass of that base is not', () => {
    expect(props(ask('Employees'))).toEqual(['App.Person.Email'])
  })
})

describe('FR10054 the walk down stops at a subclass mapped to its own table (#969)', () => {
  it('FR10054 People does not list the columns of Contractor, mapped to Contractors; Contractors lists its own and those inherited from Person', () => {
    expect(props(ask('People'))).toEqual(['App.Tpt.Person.Email'])
    expect(props(ask('Contractors'))).toEqual(['App.Tpt.Contractor.PhoneNumber', 'App.Tpt.Person.Email'])
  })
})

describe('FR10053 when max_bytes cuts a get_table_reach answer the pii endpoints go before the pii columns (#969)', () => {
  it('FR10053 at every cut, pii.columns is whole whenever any pii.endpoints is left', () => {
    const whole = tool(d, 'get_table_reach', { table: 'Customers' })
    const full = (whole.data as { tables: Table[] }).tables[0]!.pii!
    expect(full.endpoints.length).toBeGreaterThan(1)
    const size = JSON.stringify(whole).length
    let cutWithEndpoints = false
    for (let f = 0.95; f > 0.3; f -= 0.05) {
      let env
      try { env = tool(d, 'get_table_reach', { table: 'Customers', limits: { max_bytes: Math.floor(size * f) } }) } catch { continue }
      const pii = (env.data as { tables: Table[] }).tables[0]!.pii
      if (pii && pii.endpoints.length) expect(pii.columns.length).toBe(full.columns.length)
      if (pii && pii.endpoints.length < full.endpoints.length && env.completion.stop_reasons.includes('max_bytes')) cutWithEndpoints = true
    }
    expect(cutWithEndpoints).toBe(true)
  })
})
