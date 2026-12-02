declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    MEDIA_BUCKET: R2Bucket
    TEST_MIGRATIONS: import('cloudflare:test').D1Migration[]
    MCP_ENABLED?: string
    MCP_MAX_RESOURCE_BYTES?: string
  }

  interface GlobalProps {
    mainModule: typeof import('../src/index.js')
    durableNamespaces: never
  }
}
