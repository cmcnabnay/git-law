import { useState } from "react";
import { api, type Party, type PartyPerson, type Repo } from "../api/client.js";
import { useAuth } from "../context/auth.js";

/**
 * The Parties tab: who is on each side of the negotiation, and the Send
 * button that starts it. Mirrors the server's rules (negotiation.ts):
 * the owner adds party A's people; the owner chooses party B until the
 * contract is sent; party B's leads add their own team.
 */
export function PartiesPanel({ repo, onChange }: { repo: Repo; onChange: (repo: Repo) => void }) {
  const { user } = useAuth();
  const sent = !!repo.sent_at;
  const myRole = repo.parties.B.find((p) => p.username === user?.username)?.role;
  const canManageA = repo.isOwner;
  const canManageB = (repo.isOwner && !sent) || (repo.myParty === "B" && myRole === "lead");
  const canRemoveB = (p: PartyPerson) => (repo.isOwner && !sent) || (canManageB && p.role === "member");

  return (
    <div>
      <SendCard repo={repo} onChange={onChange} />
      <PartyCard
        repo={repo}
        party="A"
        title={`Party A: ${repo.owner?.display_name ?? "the owner"}'s side`}
        note="The repo's owner and the team they add. Before the contract is sent, party A can push to it directly."
        canAdd={canManageA}
        canRemove={(p) => canManageA && p.role !== "lead"}
        addLabel="Add to party A"
        onChange={onChange}
      />
      <PartyCard
        repo={repo}
        party="B"
        title="Party B: the other side"
        note={
          sent
            ? "Party B's leads add the rest of their team here."
            : "Choose who you're negotiating with. They become party B's leads and can add their own team once you send the contract."
        }
        canAdd={canManageB}
        canRemove={canRemoveB}
        addLabel={repo.isOwner && !sent ? "Add party B lead" : "Add to party B"}
        onChange={onChange}
      />
      <p style={{ color: "var(--muted)", fontSize: 13 }}>
        Only the people listed here can push branches, open and decide pull requests, or comment. Anyone else can read
        the repo but not take part.
      </p>
    </div>
  );
}

function SendCard({ repo, onChange }: { repo: Repo; onChange: (repo: Repo) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasContract = (repo.branches ?? []).some((b) => b.name === repo.default_branch);
  const partyB = repo.parties.B.map((p) => p.display_name).join(", ");

  if (repo.sent_at) {
    return (
      <div className="card negotiation-status sent">
        <h3 style={{ marginTop: 0 }}>Negotiating</h3>
        <p style={{ margin: 0, fontSize: 14 }}>
          Sent to {partyB || "party B"} on {new Date(repo.sent_at + "Z").toLocaleString()}.{" "}
          <span className="mono">{repo.default_branch}</span> is the agreed contract: it only changes when a pull
          request is accepted, and nobody can push to it.
        </p>
      </div>
    );
  }

  const blocker = !repo.parties.B.length
    ? "Add party B below first."
    : !hasContract
      ? `Push the contract to ${repo.default_branch} first.`
      : null;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.sendToOtherParty(repo.id));
      setConfirming(false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card negotiation-status">
      <h3 style={{ marginTop: 0 }}>Draft</h3>
      <p style={{ marginTop: 0, fontSize: 14 }}>
        Party A can push to <span className="mono">{repo.default_branch}</span> while it's a draft. Party B can't push
        anything yet. Sending starts the negotiation: after that,{" "}
        <span className="mono">{repo.default_branch}</span> only changes through pull requests the other side accepts.
      </p>
      {repo.isOwner &&
        (confirming ? (
          <div className="send-confirm">
            <p style={{ marginTop: 0, fontSize: 14 }}>
              <strong>Send to {partyB}?</strong> This can't be undone: you won't be able to push to{" "}
              <span className="mono">{repo.default_branch}</span> again.
            </p>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="primary" onClick={send} disabled={busy}>
                {busy ? "Sending…" : "Send"}
              </button>
              <button onClick={() => setConfirming(false)} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button className="primary" onClick={() => setConfirming(true)} disabled={!!blocker} title={blocker ?? undefined}>
            Send to party B
          </button>
        ))}
      {repo.isOwner && blocker && <span style={{ color: "var(--muted)", fontSize: 13, marginLeft: 8 }}>{blocker}</span>}
      {!repo.isOwner && (
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
          Waiting for {repo.owner?.display_name ?? "the owner"} to send it.
        </p>
      )}
      {error && <p style={{ color: "var(--danger)", marginBottom: 0 }}>{error}</p>}
    </div>
  );
}

function PartyCard(props: {
  repo: Repo;
  party: Party;
  title: string;
  note: string;
  canAdd: boolean;
  canRemove: (p: PartyPerson) => boolean;
  addLabel: string;
  onChange: (repo: Repo) => void;
}) {
  const { repo, party } = props;
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const people = repo.parties[party];

  async function run(action: () => Promise<Repo>) {
    setBusy(true);
    setError(null);
    try {
      props.onChange(await action());
      setUsername("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{props.title}</h3>
      <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>{props.note}</p>
      {people.length === 0 && <p style={{ fontSize: 14 }}>Nobody yet.</p>}
      {people.map((p) => (
        <div className="repo-row" key={p.username}>
          <div>
            <strong>{p.username}</strong>
            {p.display_name !== p.username && <span style={{ color: "var(--muted)" }}> · {p.display_name}</span>}
            {p.role === "lead" && (
              <span className="change-tag" style={{ marginLeft: 8 }}>
                {party === "A" && p.username === repo.owner?.username ? "owner" : "lead"}
              </span>
            )}
          </div>
          {props.canRemove(p) && (
            <button onClick={() => run(() => api.removePartyMember(repo.id, party, p.username))} disabled={busy}>
              Remove
            </button>
          )}
        </div>
      ))}
      {props.canAdd && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (username.trim()) run(() => api.addPartyMember(repo.id, party, username.trim()));
          }}
          style={{ display: "flex", gap: 8, marginTop: 12 }}
        >
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="Git Law username"
            style={{ flex: 1 }}
          />
          <button className="primary" disabled={busy || !username.trim()}>
            {busy ? "Adding…" : props.addLabel}
          </button>
        </form>
      )}
      {error && <p style={{ color: "var(--danger)", marginBottom: 0 }}>{error}</p>}
    </div>
  );
}
