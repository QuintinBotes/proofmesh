import { prisma } from './db'

export const placeOrder = (total: number) => prisma.order.create({ data: { total } })
export const cancelOrder = (id: number) => prisma.order.update({ where: { id }, data: { total: 0 } })
export const listOrders = () => prisma.order.findMany()
export const openInvoices = () => prisma.invoice.findMany()
export const recordEvent = () => prisma.event.create({ data: {} })
