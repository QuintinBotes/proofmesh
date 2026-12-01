import express from 'express'
import { EventBus, acmeHttp, settings } from './acme'
import { InvoiceIssued, OrderPlaced, PaymentCaptured } from './events'

const app = express()
const bus = new EventBus()

app.post('/v1/invoices', (_req, res) => res.send('ok'))
app.get('/v1/invoices/:id', (_req, res) => res.send('ok'))
app.get('/v1/statements', (_req, res) => res.send('ok'))
app.post('/v1/refunds', (_req, res) => res.send('ok'))

export async function capture(orderId: string, env: string, service: string) {
  await acmeHttp.send('storefront', 'POST', '/v1/orders')
  await acmeHttp.send('storefront', 'GET', `/v1/orders/${orderId}`)
  await acmeHttp.send(settings.get('Services__Storefront__Name'), 'GET', '/v1/catalog')
  await acmeHttp.send(service, 'GET', '/v1/unknown-service')
  await bus.publish<PaymentCaptured>(new PaymentCaptured(orderId))
  await bus.emit<InvoiceIssued>(new InvoiceIssued(orderId))
  await bus.publishTo(`${env}-ledger`, {})
}

bus.subscribe<OrderPlaced>((placed) => placed)
bus.subscribeTo('stock-reserved', (reserved) => reserved)
bus.subscribeTo(`${process.env.ENVIRONMENT}.stock-low`, (low) => low)

export default app
