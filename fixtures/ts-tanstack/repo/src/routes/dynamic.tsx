import { createFileRoute } from '@tanstack/react-router'

const where = ['/dyn', 'amic'].join('')

export const Route = createFileRoute(where as any)({ component: () => null })
