export interface Repo {
  id: string;
  name: string;
  default_branch: string;
  created_at: string;
  owner: { username: string; display_name: string } | null;
  /** True when the signed-in account owns this repo. */
  isOwner: boolean;
  /** When the owner sent the contract to party B; null while a draft. */
  sent_at: string | null;
  /** The signed-in account's party, or null when it isn't a party. */
  myParty: Party | null;
  parties: { A: PartyPerson[]; B: PartyPerson[] };
  /** May push to the default branch: party A, until the contract is sent. */
  canPush: boolean;
  /** Why the signed-in account can't push anything here, if it can't. */
  pushBlockedReason: string | null;
  /** Why no branches can be made yet (the contract is still a draft), or null. */
  branchCreateBlockedReason: string | null;
  openPrCount?: number;
  branches?: BranchInfo[];
  cloneUrl: string;
}

export type Party = "A" | "B";

export interface PartyPerson {
  username: string;
  display_name: string;
  role: "lead" | "member";
}

export interface User {
  id: string;
  username: string;
  display_name: string;
}

export interface BranchInfo {
  name: string;
  headSha: string;
  lastCommitMessage: string;
  lastCommitAuthorEmail: string;
  lastCommitDate: string;
  /** Whether the signed-in account may push to it, and edit, commit on it in
   * the Local tab: branches belong to the side that created them. */
  canEdit: boolean;
  /** Why not, when it can't. */
  lockedReason: string | null;
  createdBy: { username: string; display_name: string } | null;
}

export type PrStatus = "open" | "rejected" | "merged" | "closed";

export interface PullRequest {
  id: string;
  repo_id: string;
  branch: string;
  target_branch: string;
  status: PrStatus;
  base_branch: string | null;
  author_email: string | null;
  author_id?: string | null;
  turn_email: string | null;
  /** Who pushed the PR's branch (null for older PRs). */
  author?: { username: string; display_name: string } | null;
  /** Whether the signed-in account may accept or reject it: only the side
   * that didn't write it can. */
  canReview?: boolean;
  /** Who decides it, in words. */
  reviewers?: string;
  /** Why the signed-in account can't, when it can't. */
  reviewNote?: string | null;
  /** Whether its reviewer has signed it (and that signature still stands). */
  signed?: boolean;
  head_sha: string;
  base_sha: string;
  created_at: string;
  updated_at: string;
}

export interface PrEvent {
  id: number;
  pr_id: string;
  type: "created" | "pushed" | "approved" | "rejected" | "merged" | "comment" | "signed";
  actor_email: string | null;
  sha: string | null;
  comment: string | null;
  created_at: string;
}

export interface RedlineChange {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export interface FileDiff {
  path: string;
  redline: { changes: RedlineChange[]; stats: { added: number; removed: number } };
  oldHtml: string | null;
  newHtml: string | null;
}

export interface PrDetail {
  pr: PullRequest;
  /** The pull request holding a signature of this one, once it is signed. */
  signature: { id: string; branch: string } | null;
  /** The branch the signed-in account's signature would go on. */
  signBranch: string | null;
  events: PrEvent[];
  diffs: FileDiff[];
  compareBranch: string;
  compareSha: string;
}

export interface TreeEntry {
  path: string;
  size: number;
  lastCommitSha: string;
  lastCommitMessage: string;
  lastCommitDate: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed: ${res.status}`);
  }
  return res.json();
}

export const api = {
  me: () => request<{ user: User | null }>("/auth/me"),
  login: (username: string, password: string) =>
    request<{ user: User }>("/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  signup: (input: { username: string; displayName: string; password: string }) =>
    request<{ user: User }>("/auth/signup", { method: "POST", body: JSON.stringify(input) }),
  logout: () => request<{ ok: true }>("/auth/logout", { method: "POST" }),
  listRepos: () => request<Repo[]>("/repos"),
  addPartyMember: (repoId: string, party: Party, username: string) =>
    request<Repo>(`/repos/${repoId}/parties/${party}`, { method: "POST", body: JSON.stringify({ username }) }),
  removePartyMember: (repoId: string, party: Party, username: string) =>
    request<Repo>(`/repos/${repoId}/parties/${party}/${encodeURIComponent(username)}`, { method: "DELETE" }),
  /** Sends the contract to party B, starting the negotiation. Can't be undone. */
  sendToOtherParty: (repoId: string) => request<Repo>(`/repos/${repoId}/send`, { method: "POST" }),
  createRepo: (name: string, otherParty: string[] = []) =>
    request<Repo>("/repos", { method: "POST", body: JSON.stringify({ name, otherParty }) }),
  getRepo: (repoId: string) => request<Repo>(`/repos/${repoId}`),
  deleteRepo: (repoId: string) => request<{ ok: true; deleted: { id: string; name: string } }>(`/repos/${repoId}`, { method: "DELETE" }),
  getTree: (repoId: string, ref: string) =>
    request<TreeEntry[]>(`/repos/${repoId}/tree?ref=${encodeURIComponent(ref)}`),
  getPreview: (repoId: string, rev: string, path: string) =>
    request<{ html: string }>(
      `/repos/${repoId}/preview?rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}`
    ),
  listPrs: (repoId: string) => request<PullRequest[]>(`/repos/${repoId}/prs`),
  getPr: (repoId: string, prId: string) => request<PrDetail>(`/repos/${repoId}/prs/${prId}`),
  deletePr: (repoId: string, prId: string) =>
    request<{ ok: true; deleted: PullRequest }>(`/repos/${repoId}/prs/${prId}`, { method: "DELETE" }),
  approvePr: (repoId: string, prId: string) =>
    request<PullRequest>(`/repos/${repoId}/prs/${prId}/approve`, { method: "POST" }),
  /** Puts signed copies of the PR's documents on a new branch of the
   * signer's; returns the pull request that opens. */
  signPr: (repoId: string, prId: string, headSha: string, files: { path: string; contentBase64: string }[]) =>
    request<PullRequest>(`/repos/${repoId}/prs/${prId}/sign`, {
      method: "POST",
      body: JSON.stringify({ headSha, files }),
    }),
  rejectPr: (repoId: string, prId: string, comment: string) =>
    request<PullRequest>(`/repos/${repoId}/prs/${prId}/reject`, {
      method: "POST",
      body: JSON.stringify({ comment }),
    }),
  /** Records that `branch` (made locally from this PR) answers it. */
  recordRevisionOrigin: (repoId: string, prId: string, branch: string) =>
    request<{ branch: string }>(`/repos/${repoId}/prs/${prId}/revision-origin`, {
      method: "POST",
      body: JSON.stringify({ branch }),
    }),
  getBranchOrigin: (repoId: string, branch: string) =>
    request<{ pr: PullRequest | null }>(`/repos/${repoId}/branch-origin?branch=${encodeURIComponent(branch)}`),
  addComment: (repoId: string, prId: string, comment: string) =>
    request<{ pr: PullRequest; events: PrEvent[] }>(`/repos/${repoId}/prs/${prId}/comments`, {
      method: "POST",
      body: JSON.stringify({ comment }),
    }),
  blobUrl: (repoId: string, rev: string, path: string) =>
    `/api/repos/${repoId}/blob?rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}`,
  /** The same file, sent for showing in the page rather than downloading. */
  inlineBlobUrl: (repoId: string, rev: string, path: string) =>
    `/api/repos/${repoId}/blob?rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}&inline=1`,
};
