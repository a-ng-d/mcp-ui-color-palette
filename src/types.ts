export interface Env {
  API_URL: string
  OAUTH_SERVER_URL: string
  SUPABASE_ANON_KEY: string
  /** JSON array of pre-registered public Supabase clients: [{ client_id, name?, redirect_uris[] }] */
  STATIC_CLIENTS?: string
}

export interface Props extends Record<string, unknown> {
  accessToken?: string
}
