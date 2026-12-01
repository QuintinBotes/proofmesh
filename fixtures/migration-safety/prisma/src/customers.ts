import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

export async function nicknames() {
  return prisma.customer.findMany({ select: { nickname: true } })
}

export async function clearNickname(id: number) {
  await prisma.customer.update({ where: { id }, data: { nickname: null } })
}

export async function rawNicknames() {
  return prisma.$queryRaw`SELECT nickname FROM customer`
}

export async function emails() {
  return prisma.customer.findMany({ select: { email: true } })
}
