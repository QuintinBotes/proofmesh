import { createFileRoute } from '@tanstack/react-router'
import { OrderView } from '../../OrderView'

const OrderRoute = () => <OrderView />

export const Route = createFileRoute('/orders/$orderId')({ component: OrderRoute })
