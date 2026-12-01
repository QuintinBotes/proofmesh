import { describe, expect, it } from 'vitest'
import { parseSql } from '../src/query/sql-parse.js'

const cols = (sql: string) => parseSql(sql).columns.map((c) => `${c.table}.${c.column}:${c.access[0]}`)

describe('FR4005 FR4006 parseSql: the columns a statement reads and writes, from a parser', () => {
  it('FR4005 a join resolves each qualified column through its alias, and a select alias is not a column', () => {
    const s = parseSql('select o.id, o.total as t, u.email from orders o join users u on u.id = o.user_id where o.total > 5 and u.motto = :m order by t')
    expect(s).toMatchObject({ op: 'select', tables: ['orders', 'users'] })
    expect(cols('select o.id, o.total as t, u.email from orders o join users u on u.id = o.user_id where u.motto = :m order by t')).toEqual(
      ['orders.id:r', 'orders.total:r', 'orders.user_id:r', 'users.email:r', 'users.id:r', 'users.motto:r'])
  })

  it('FR4005 an unqualified column belongs to the only table in scope, and to none when several could own it', () => {
    expect(cols("select id, count(*) total from orders where kind = 'x' group by id")).toEqual(['orders.id:r', 'orders.kind:r'])
    expect(cols('select id from orders o join users u on u.id = o.user_id')).toEqual(['null.id:r', 'orders.user_id:r', 'users.id:r'])
  })

  it('FR4005 insert names the columns it writes, an on conflict update writes its set targets, and excluded is not a table', () => {
    expect(cols('insert into orders (kind, total) values (?, ?) on conflict (id) do update set total = excluded.total returning id')).toEqual(
      ['orders.id:r', 'orders.kind:w', 'orders.total:w'])
  })

  it('FR4005 update writes its set targets and reads the columns it computes from, a subquery has its own scope, and delete reads its where', () => {
    expect(cols('update orders set total = total + 1, kind = $1 where id in (select order_id from lines where sku = ?)')).toEqual(
      ['lines.order_id:r', 'lines.sku:r', 'orders.id:r', 'orders.kind:w', 'orders.total:r', 'orders.total:w'])
    expect(cols('delete from orders where id = 1')).toEqual(['orders.id:r'])
  })

  it('FR4005 a CTE is not a table, a derived table has no columns of its own, a correlated subquery reaches the outer alias, and a union reads both sides', () => {
    expect(parseSql('with r as (select id from orders) select r.id, x.name from r join items x on x.rid = r.id').tables).toEqual(['items', 'orders'])
    expect(cols('select o.*, (select max(l.qty) from lines l where l.order_id = o.id) m from orders o')).toEqual(['lines.order_id:r', 'lines.qty:r', 'orders.*:r', 'orders.id:r'])
    expect(cols('select d.n from (select count(*) n from orders) d')).toEqual([])
    expect(cols('select a from t1 union select b from t2')).toEqual(['t1.a:r', 't2.b:r'])
  })

  it('FR4005 a cast, a typed literal and a quoted name are read, not mistaken for columns', () => {
    expect(cols(`select x::int, interval '1 day', "Total" from t where d > date '2020-01-01'`)).toEqual(['t.d:r', 't.Total:r', 't.x:r'])
  })

  it('FR4006 a statement the parser does not read throws, and so does one that is not whole', () => {
    expect(() => parseSql('vacuum analyze')).toThrow(/unsupported/)
    expect(() => parseSql('create table x (a int)')).toThrow()
    expect(() => parseSql('select a from')).toThrow()
    expect(() => parseSql('')).toThrow()
  })
})
