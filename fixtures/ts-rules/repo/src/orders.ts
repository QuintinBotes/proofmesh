import { IsEmail, IsOptional, Length, Min } from 'class-validator'
import { z } from 'zod'

export enum OrderStatus { Open = 'open', Paid = 'paid', Cancelled = 'cancelled' }
export const MAX_ITEMS = 50
export const MIN_TOTAL = 5

export class OrderDto {
  @IsEmail()
  email!: string

  @Length(3, 20)
  nickname!: string

  @Min(1)
  quantity!: number

  @IsOptional()
  note?: string
}

export const OrderSchema = z.object({
  customer: z.string().min(1).max(80),
  quantity: z.number().int().min(1),
  note: z.string(),
})

export function place(order: Order, quantity: number): void {
  if (!order) throw new Error('order required')
  if (quantity <= 0) throw new RangeError('quantity must be positive')
  if (order.items.length > MAX_ITEMS) throw new Error('too many items')
  if (order.status === OrderStatus.Cancelled) throw new Error('cancelled')
  if (order.customer.trim() === '') throw new Error('customer required')
  if (typeof quantity !== 'number') throw new TypeError('quantity')
  if (order.total < MIN_TOTAL) {
    return
  }
  if (order.status === OrderStatus.Paid) {
    order.issueReceipt()
  }
  switch (order.status) {
    case OrderStatus.Open:
      break
    case OrderStatus.Cancelled:
      throw new Error('cancelled')
  }
}

export function factorial(n: number): number {
  if (n <= 1) return 1
  return n * factorial(n - 1)
}

export function drain(queue: Queue): void {
  if (!queue) return
  for (let i = 0; i < queue.size; i++) {
    if (i >= queue.limit) return
    queue.pop()
  }
}
