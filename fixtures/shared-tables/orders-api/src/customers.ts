import { prisma } from './db'

export const customers = () => prisma.customer.findMany()
export const rename = (id: number, name: string) => prisma.customer.update({ where: { id }, data: { name } })
