import { useState, type FormEvent } from 'react'
import { useAuth } from '../hooks/useAuth'

export default function Login() {
  const { login } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await login(username, password)
    } catch {
      setError('Invalid username or password.')
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sw-login">
      <form className="sw-login-card" onSubmit={onSubmit}>
        <div className="sw-login-brand">
          <div className="sw-wordmark">
            <span>spin</span>
            <span className="sw-wordmark-accent">watch</span>
          </div>
          <div className="sw-tagline">disk sleep monitor</div>
        </div>

        <label className="sw-login-field">
          <span className="eyebrow">Username</span>
          <input
            className="sw-input"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoFocus
            required
          />
        </label>

        <label className="sw-login-field">
          <span className="eyebrow">Password</span>
          <input
            className="sw-input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>

        {error && (
          <div className="sw-login-error" role="alert">
            {error}
          </div>
        )}

        <button className="sw-btn sw-btn--primary" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}
