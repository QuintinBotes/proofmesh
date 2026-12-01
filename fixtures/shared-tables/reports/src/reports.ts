import { prisma } from './db'

export const revenue = () => prisma.order.aggregate({ _sum: { total: true } })
export const orderCount = () => prisma.order.count()
export const topCustomer = () => prisma.customer.findFirst()
