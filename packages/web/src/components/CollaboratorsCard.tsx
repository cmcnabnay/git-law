import { useEffect, useState } from "react";
import { api, type Collaborator, type Repo } from "../api/client.js";

/** Settings card (owner only): people who, like the owner, can push to the
 * default branch and approve pull requests. */
export function CollaboratorsCard({ repo }: { repo: Repo }) {
  const [collaborators, setCollaborators] = useState<Collaborator[] | null>(null);
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .listCollaborators(repo.id)
      .then(setCollaborators)
      .catch((e) => setError(e.message));
  }, [repo.id]);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const added = await api.addCollaborator(repo.id, username.trim());
      setCollaborators((list) => [...(list ?? []).filter((c) => c.username !== added.username), added]);
      setUsername("");
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(name: string) {
    setError(null);
    try {
      await api.removeCollaborator(repo.id, name);
      setCollaborators((list) => (list ?? []).filter((c) => c.username !== name));
    } catch (err: any) {
      setError(err.message);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Collaborators</h3>
      <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>
        Only you and the people listed here can push to <span className="mono">{repo.default_branch}</span> and approve
        pull requests. Anyone else with a Git Law account can still push other branches, which open as pull requests.
      </p>

      {collaborators === null && !error && <p>Loading...</p>}
      {collaborators?.length === 0 && <p style={{ fontSize: 14 }}>No collaborators yet.</p>}
      {collaborators?.map((c) => (
        <div className="repo-row" key={c.username}>
          <div>
            <strong>{c.username}</strong>
            {c.display_name !== c.username && <span style={{ color: "var(--muted)" }}> · {c.display_name}</span>}
          </div>
          <button onClick={() => handleRemove(c.username)}>Remove</button>
        </div>
      ))}

      <form onSubmit={handleAdd} style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Git Law username"
          style={{ flex: 1 }}
        />
        <button className="primary" disabled={busy || !username.trim()}>
          {busy ? "Adding…" : "Add collaborator"}
        </button>
      </form>
      {error && <p style={{ color: "var(--danger)", marginBottom: 0 }}>{error}</p>}
    </div>
  );
}
