import { Hono } from 'hono'
import {
  type AuthConfig,
  verifyCredentials,
  signSession,
  setSessionCookie,
  clearSessionCookie,
  authenticate,
} from '../auth'

// Unprotected auth endpoints. Mounted at /api/auth, BEFORE the auth middleware.
export function authRoutes(cfg: AuthConfig) {
  const app = new Hono()

  // Whether auth is on and whether this request is already authenticated.
  // The frontend calls this on load to decide between the login page and app.
  app.get('/status', async c => {
    if (!cfg.enabled) return c.json({ enabled: false, authenticated: true, user: null })
    const user = await authenticate(c, cfg)
    return c.json({ enabled: true, authenticated: Boolean(user), user })
  })

  app.post('/login', async c => {
    if (!cfg.enabled) return c.json({ ok: true, user: null })
    let body: { username?: string; password?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid request body' }, 400)
    }
    const username = (body.username ?? '').trim()
    const password = body.password ?? ''
    if (!username || !password) return c.json({ error: 'username and password required' }, 400)
    const ok = await verifyCredentials(cfg, username, password)
    if (!ok) return c.json({ error: 'invalid credentials' }, 401)
    const token = await signSession(cfg, username)
    setSessionCookie(c, cfg, token)
    return c.json({ ok: true, user: username })
  })

  app.post('/logout', c => {
    clearSessionCookie(c)
    return c.json({ ok: true })
  })

  return app
}
