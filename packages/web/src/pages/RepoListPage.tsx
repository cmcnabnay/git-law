import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Repo } from "../api/client.js";
import { useAuth } from "../context/auth.js";

function RepoRow({ repo }: { repo: Repo }) {
  return (
    <div className="repo-row">
      <div>
        <Link to={`/repos/${repo.id}`}>
          {repo.owner && <span className="owner-name">{repo.owner.username} / </span>}
          <strong>{repo.name}</strong>
        </Link>
        <div className="mono">{repo.cloneUrl}</div>
      </div>
      <span className="badge open">
        {repo.openPrCount ?? 0} open PR{repo.openPrCount === 1 ? "" : "s"}
      </span>
    </div>
  );
}

export function RepoListPage() {
  const { user } = useAuth();
  const [repos, setRepos] = useState<Repo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [otherParty, setOtherParty] = useState("");
  const [creating, setCreating] = useState(false);
  const [justCreated, setJustCreated] = useState<Repo | null>(null);

  function load() {
    setLoading(true);
    api
      .listRepos()
      .then(setRepos)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }

  // Re-fetch on sign in/out: each repo's isOwner flag depends on who's asking.
  useEffect(load, [user?.id]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const names = otherParty.split(/[\s,]+/).filter(Boolean);
      const repo = await api.createRepo(name.trim(), names);
      setJustCreated(repo);
      setName("");
      setOtherParty("");
      setShowCreate(false);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setCreating(false);
    }
  }

  // Repos the account owns or is a party to.
  const myRepos = repos.filter((r) => r.isOwner || r.myParty);

  return (
    <div>
      {justCreated && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <h3 style={{ marginTop: 0 }}>Quick setup — {justCreated.name}</h3>
            <button onClick={() => setJustCreated(null)}>Done</button>
          </div>

          <p style={{ color: "var(--muted)", fontSize: 13 }}>…or push an existing repository from the command line</p>
          <pre className="clone-cmd">
{`git remote add origin ${justCreated.cloneUrl}
git branch -M master
git push -u origin master`}
          </pre>

          <p style={{ color: "var(--muted)", fontSize: 13 }}>…or create a new repository on the command line</p>
          <pre className="clone-cmd">
{`echo "# ${justCreated.name}" >> README.md
git init
git add README.md
git commit -m "first commit"
git branch -M master
git remote add origin ${justCreated.cloneUrl}
git push -u origin master`}
          </pre>
        </div>
      )}

      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}

      {user && (
        <>
          <div className="section-heading">
            <h2>My repositories</h2>
            <button className="primary" onClick={() => setShowCreate((v) => !v)}>
              New repo
            </button>
          </div>

          {showCreate && (
            <form className="card" onSubmit={handleCreate}>
              <h3 style={{ marginTop: 0 }}>Create a repo</h3>
              <div style={{ marginBottom: 10 }}>
                <label>Name</label>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. nda-with-acme" autoFocus />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label>Other party (optional)</label>
                <input
                  value={otherParty}
                  onChange={(e) => setOtherParty(e.target.value)}
                  placeholder="Their Git Law username(s), separated by commas"
                />
                <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
                  They become party B. You can push the contract to it until you send it to them from the Parties tab.
                </div>
              </div>
              <button className="primary" disabled={creating || !name.trim()}>
                {creating ? "Creating..." : "Create repo"}
              </button>
            </form>
          )}

          <div className="card">
            {loading && <p>Loading...</p>}
            {!loading && myRepos.length === 0 && <p>You don't own or take part in any repos yet.</p>}
            {myRepos.map((r) => (
              <RepoRow key={r.id} repo={r} />
            ))}
          </div>
        </>
      )}

      <div className="section-heading">
        <h2>All repositories</h2>
        {user === null && (
          <span style={{ color: "var(--muted)", fontSize: 13 }}>
            <Link to="/login">Sign in</Link> to create your own repos.
          </span>
        )}
      </div>
      <div className="card">
        {loading && <p>Loading...</p>}
        {!loading && repos.length === 0 && <p>No repos yet.</p>}
        {repos.map((r) => (
          <RepoRow key={r.id} repo={r} />
        ))}
      </div>
    </div>
  );
}
