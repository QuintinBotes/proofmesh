import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

export function emails() {
  return prisma.customer.findMany({ select: { email: true } })
}

export async function nameOf(id: number) {
  const customer = await prisma.customer.findUnique({ where: { id } })
  return customer?.name
}

export async function register(email: string, name: string) {
  await prisma.customer.create({ data: { email, name } })
}

export async function rename(id: number, name: string) {
  await prisma.customer.update({ where: { id }, data: { name } })
}

export async function settle(id: number, total: number) {
  await prisma.order.upsert({ where: { id }, create: { id, total }, update: { total } })
}

export async function importOrders() {
  await prisma.order.createMany({ data: [{ total: 1, status: 'new' }, { total: 2, customerId: 3 }] })
}

export function invoices() {
  return prisma.invoice.findMany()
}

export function paid(email: string) {
  return prisma.$queryRaw`select o.id, o.total from orders o join customers c on c.id = o.customer_id where c.email = ${email}`
}

export function archive(id: number) {
  return prisma.$executeRaw`update orders set status = 'archived' where id = ${id}`
}

export function table(name: string) {
  return prisma.$queryRawUnsafe('select * from ' + name)
}

export function fixed() {
  return prisma.$queryRawUnsafe('select email from customers where notes is not null')
}

export function book() {
  return prisma.customer.findMany({
    where: { OR: [{ email: 'a' }, { NOT: { notes: null } }] },
    orderBy: [{ name: 'asc' }],
    include: { orders: { select: { total: true }, where: { status: 'new' } } },
  })
}

export function trimmed() {
  return prisma.customer.findFirst({ omit: { notes: true } })
}
