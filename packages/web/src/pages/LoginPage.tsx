import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api/client.js";
import { useAuth } from "../context/auth.js";

/** Only same-site paths, so a crafted ?next= can't send people elsewhere. */
function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
}

export function LoginPage({ mode }: { mode: "login" | "signup" }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const { setUser } = useAuth();

  const [login, setLogin] = useState("");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { user } =
        mode === "login"
          ? await api.login(login, password)
          : await api.signup({ username, displayName, email, password });
      setUser(user);
      navigate(next);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const otherLink = `${mode === "login" ? "/signup" : "/login"}${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`;

  return (
    <div className="auth-page">
      <form className="card" onSubmit={handleSubmit}>
        <h2 style={{ marginTop: 0 }}>{mode === "login" ? "Sign in to Git Law" : "Create your account"}</h2>

        {mode === "login" ? (
          <div className="field">
            <label htmlFor="login">Username or email</label>
            <input id="login" autoComplete="username" value={login} onChange={(e) => setLogin(e.target.value)} autoFocus />
          </div>
        ) : (
          <>
            <div className="field">
              <label htmlFor="username">Username</label>
              <input
                id="username"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
              />
            </div>
            <div className="field">
              <label htmlFor="displayName">Name (optional)</label>
              <input id="displayName" autoComplete="name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="email">Email</label>
              <input id="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          </>
        )}

        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {mode === "signup" && <div className="hint">At least 8 characters.</div>}
        </div>

        {error && <p style={{ color: "var(--danger)" }}>{error}</p>}

        <button className="primary" style={{ width: "100%" }} disabled={busy}>
          {busy ? "…" : mode === "login" ? "Sign in" : "Create account"}
        </button>
      </form>

      <p className="auth-switch">
        {mode === "login" ? "New to Git Law? " : "Already have an account? "}
        <Link to={otherLink}>{mode === "login" ? "Create an account" : "Sign in"}</Link>
      </p>
    </div>
  );
}
