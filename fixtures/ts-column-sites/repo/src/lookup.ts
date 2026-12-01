// No Prisma import: the receiver is only matched by the name of a model.
export function names(db: { customer: { findMany(args: object): unknown } }) {
  return db.customer.findMany({ select: { name: true }, orderBy: { id: 'asc' } })
}
