import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createMcpHandler } from 'agents/mcp'
import type { Env } from './types'
import { AUTH_REQUIRED_TOOLS } from './helpers'
import { registerPaletteTools } from './tools/palette'
import { registerCommunityTools } from './tools/community'

// ─── MCP Server (stateless) ───────────────────────────────────────────────────

const createServer = (env: Env, token: string | undefined): McpServer => {
  const server = new McpServer({
    name: 'ui-color-palette',
    version: '1.0.0',
  })
  registerPaletteTools(server, env.API_URL)
  registerCommunityTools(server, env.API_URL, () => token)
  return server
}

// ─── Static OAuth clients ─────────────────────────────────────────────────────

interface StaticClient {
  client_id: string
  name?: string
  redirect_uris: string[]
}

const parseStaticClients = (raw: string | undefined): StaticClient[] => {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as StaticClient[]
    return Array.isArray(parsed) ? parsed.filter((c) => typeof c.client_id === 'string' && Array.isArray(c.redirect_uris)) : []
  } catch {
    console.error('Invalid STATIC_CLIENTS JSON, ignoring static clients')
    return []
  }
}

// ─── Dynamic Client Registration de-duplication ───────────────────────────────

const DCR_CACHE_TTL_SECONDS = 60 * 60 * 24

const hashRegistration = async (body: Record<string, unknown>): Promise<string> => {
  const normalized = JSON.stringify({
    client_name: body.client_name ?? null,
    redirect_uris: Array.isArray(body.redirect_uris) ? [...(body.redirect_uris as string[])].sort() : null,
    grant_types: Array.isArray(body.grant_types) ? [...(body.grant_types as string[])].sort() : null,
    response_types: Array.isArray(body.response_types) ? [...(body.response_types as string[])].sort() : null,
    scope: body.scope ?? null,
  })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ─── OAuth challenge for account tools ────────────────────────────────────────
const callsAuthRequiredTool = async (request: Request): Promise<boolean> => {
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return false
  }
  const messages = Array.isArray(body) ? body : [body]
  return messages.some((message) => {
    if (typeof message !== 'object' || message === null) return false
    const { method, params } = message as { method?: unknown; params?: { name?: unknown } | null }
    return method === 'tools/call' && typeof params?.name === 'string' && AUTH_REQUIRED_TOOLS.has(params.name)
  })
}

const unauthorized = (origin: string): Response =>
  new Response(
    JSON.stringify({
      error: 'unauthorized',
      error_description: 'Sign in with your UI Color Palette account to use this tool.',
    }),
    {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    },
  )

// ─── Worker Entry Point ───────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url)

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: `${url.origin}/mcp`,
          authorization_servers: [url.origin],
          bearer_methods_supported: ['header'],
          resource_name: 'UI Color Palette',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    if (url.pathname === '/.well-known/oauth-authorization-server') {
      const res = await fetch(`${env.OAUTH_SERVER_URL}/.well-known/oauth-authorization-server/auth/v1`)
      const metadata = (await res.json()) as Record<string, unknown>
      metadata.issuer = url.origin
      metadata.token_endpoint = `${url.origin}/oauth/token`
      metadata.registration_endpoint = `${url.origin}/oauth/register`
      return new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/oauth/register' && request.method === 'POST') {
      let regBody: Record<string, unknown> = {}
      try {
        regBody = (await request.json()) as Record<string, unknown>
      } catch {
        // ignore
      }
      regBody.token_endpoint_auth_method = 'none'

      // Static clients: reuse a pre-registered Supabase client (one per product, so the
      // consent screen shows the right name) instead of creating a new one per registration
      const requestedUris = Array.isArray(regBody.redirect_uris) ? (regBody.redirect_uris as string[]) : []
      const staticClient =
        requestedUris.length > 0
          ? parseStaticClients(env.STATIC_CLIENTS).find((client) => requestedUris.every((uri) => client.redirect_uris.includes(uri)))
          : undefined
      if (staticClient) {
        return new Response(
          JSON.stringify({
            client_id: staticClient.client_id,
            client_name: staticClient.name ?? regBody.client_name,
            redirect_uris: requestedUris,
            grant_types: regBody.grant_types ?? ['authorization_code', 'refresh_token'],
            response_types: regBody.response_types ?? ['code'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }

      const cache = (caches as unknown as { default: Cache }).default
      const cacheKey = new Request(`${url.origin}/__dcr/${await hashRegistration(regBody)}`)
      const cached = await cache.match(cacheKey)
      if (cached) return cached

      const supabaseRes = await fetch(`${env.OAUTH_SERVER_URL}/auth/v1/oauth/clients/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: env.SUPABASE_ANON_KEY },
        body: JSON.stringify(regBody),
      })

      const responseText = await supabaseRes.text()

      if (supabaseRes.ok) {
        ctx.waitUntil(
          cache.put(
            cacheKey,
            new Response(responseText, {
              status: supabaseRes.status,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': `public, max-age=${DCR_CACHE_TTL_SECONDS}`,
              },
            }),
          ),
        )
      }

      return new Response(responseText, {
        status: supabaseRes.status,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      const body = await request.arrayBuffer()

      const supabaseRes = await fetch(`${env.OAUTH_SERVER_URL}/auth/v1/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': request.headers.get('Content-Type') ?? 'application/x-www-form-urlencoded' },
        body,
      })

      const responseText = await supabaseRes.text()

      if (!supabaseRes.ok) {
        let errBody: Record<string, unknown> = {}
        try {
          errBody = JSON.parse(responseText) as Record<string, unknown>
        } catch {
          // ignore parse failure — fall through with empty errBody
        }
        return new Response(
          JSON.stringify({
            error: String(errBody.error ?? errBody.error_code ?? 'server_error'),
            error_description: String(errBody.error_description ?? errBody.msg ?? 'Unexpected server error'),
          }),
          { status: supabaseRes.status, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(responseText, {
        status: supabaseRes.status,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/mcp') {
      // Stateless server: no standalone SSE stream (GET) or session to close (DELETE).
      // Spec-compliant 405 avoids long-lived streams that exhaust Worker memory.
      if (request.method === 'GET' || request.method === 'DELETE') {
        return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS' } })
      }

      const authHeader = request.headers.get('Authorization')
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined

      if (!token && request.method === 'POST' && (await callsAuthRequiredTool(request))) {
        return unauthorized(url.origin)
      }

      try {
        const handler = createMcpHandler(createServer(env, token), {
          route: '/mcp',
          enableJsonResponse: true,
        })
        return await handler(request, env, ctx)
      } catch (error) {
        console.error('MCP request failure', {
          method: request.method,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        })
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Service temporarily unavailable, please retry.' },
            id: null,
          }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
          },
        )
      }
    }

    return new Response('Not found', { status: 404 })
  },
}
