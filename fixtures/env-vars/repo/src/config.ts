// Reads every variable the service needs; process.env.COMMENTED_OUT in this comment is not a read.
export function databaseUrl(): string | undefined {
  return process.env.DATABASE_URL
}

export function apiKey(): string | undefined {
  return process.env['API_KEY']
}

export function env(key: string): string | undefined {
  return process.env[key]
}

export function cacheTtl(): string | undefined {
  return env('CACHE_TTL')
}

export function logging(): string {
  const { LOG_LEVEL, DATABASE_URL } = process.env
  return `${LOG_LEVEL}:${DATABASE_URL}`
}

export function viteMode(): string {
  return import.meta.env.VITE_MODE
}
