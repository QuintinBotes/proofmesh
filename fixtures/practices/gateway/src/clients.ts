import { guard } from './resilience'

export async function getOrder(id: string): Promise<Response> {
  return guard(() => fetch('http://localhost/orders/' + id))
}

export async function getInvoice(id: string): Promise<Response> {
  return fetch('http://localhost/invoices/' + id)
}
