import { createLazyFileRoute } from '@tanstack/react-router'

export const Route = createLazyFileRoute('/_shell/settings/')({ component: () => null })
