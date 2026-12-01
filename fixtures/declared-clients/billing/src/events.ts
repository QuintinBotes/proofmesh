import { Topic } from './acme'

// Event types a shared contract package carries: the publisher and the consumer both use them.
export class OrderPlaced {
  static readonly topic = 'orders.placed'
  constructor(readonly orderId: string) {}
}

export class PaymentCaptured {
  constructor(readonly orderId: string) {}
}

@Topic('billing.invoice-issued')
export class InvoiceIssued {
  constructor(readonly invoiceId: string) {}
}
