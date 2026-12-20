import { getDb } from "./db/client.js";
import {
  collaboratorsRepo,
  usersRepo,
  type Party,
  type PartyMember,
  type PullRequest,
  type Repo,
  type User,
} from "./db/repositories.js";

/**
 * Who may do what in a contract negotiation.
 *
 * A repo has two parties. Party A is its owner and the people the owner
 * adds. Party B is the other side: people the owner designates as its
 * leads, plus the team a lead adds. Nobody else can push, propose, or
 * decide anything (anyone may still read).
 *
 * - While the repo is a draft, party A can push to the default branch, to
 *   upload and polish the contract. Party B can't push yet.
 * - Once the owner sends it, negotiation starts: the default branch is the
 *   agreed contract and nobody can push to it. It changes only when a pull
 *   request is accepted. Sending can't be undone.
 * - Every other branch belongs to the party of the account that created it
 *   on the server: only that party may push to it or delete it, or edit,
 *   commit and push it from the browser. To answer the other side, branch
 *   off their branch.
 * - A pull request is decided by the party that didn't write it.
 *
 * Branches from before creators were recorded, or whose creator is no
 * longer a party, count as party A's.
 */

export const branchCreatorsRepo = {
  get(repoId: string, branch: string): string | undefined {
    const row = getDb()
      .prepare(`SELECT user_id FROM branch_creators WHERE repo_id = ? AND branch = ?`)
      .get(repoId, branch) as { user_id: string } | undefined;
    return row?.user_id;
  },
  /** A branch deleted and made again belongs to whoever made it again. */
  set(repoId: string, branch: string, userId: string): void {
    getDb()
      .prepare(
        `INSERT INTO branch_creators (repo_id, branch, user_id) VALUES (?, ?, ?)
         ON CONFLICT(repo_id, branch) DO UPDATE SET user_id = excluded.user_id, created_at = datetime('now')`
      )
      .run(repoId, branch, userId);
  },
  delete(repoId: string, branch: string): void {
    getDb().prepare(`DELETE FROM branch_creators WHERE repo_id = ? AND branch = ?`).run(repoId, branch);
  },
  /** Everyone who has created a branch in the repo. */
  creators(repoId: string): string[] {
    return (
      getDb().prepare(`SELECT DISTINCT user_id FROM branch_creators WHERE repo_id = ?`).all(repoId) as {
        user_id: string;
      }[]
    ).map((r) => r.user_id);
  },
};

export function partyOf(repo: Repo, userId: string | null | undefined): Party | null {
  if (!userId) return null;
  if (repo.owner_id === userId) return "A";
  return collaboratorsRepo.get(repo.id, userId)?.party ?? null;
}

export function isSent(repo: Repo): boolean {
  return !!repo.sent_at;
}

const other = (p: Party): Party => (p === "A" ? "B" : "A");

/** Both parties' people: party A's owner first, then everyone added. */
export function partyMembers(repo: Repo): { A: PartyMember[]; B: PartyMember[] } {
  const owner = repo.owner_id ? usersRepo.get(repo.owner_id) : undefined;
  const all = collaboratorsRepo.list(repo.id);
  return {
    A: [...(owner ? [{ ...owner, party: "A" as const, role: "lead" as const }] : []), ...all.filter((m) => m.party === "A")],
    B: all.filter((m) => m.party === "B"),
  };
}

/** "party B (Dana)": a party named by its leads. */
export function partyLabel(repo: Repo, party: Party): string {
  const members = partyMembers(repo)[party];
  const leads = members.filter((m) => m.role === "lead");
  const names = (leads.length ? leads : members).map((m) => m.display_name);
  return names.length ? `party ${party} (${names.join(", ")})` : `party ${party}`;
}

/** Why `user` can't push anything to this repo, or null when they can. */
export function pushBlockedReason(user: User | undefined, repo: Repo): string | null {
  if (!user) return "Sign in to push: pushing needs a Git Law account.";
  const party = partyOf(repo, user.id);
  if (!party) {
    return `You aren't a party to this negotiation. Ask ${partyLabel(repo, "A")} to add you, or, if you're with the other side, ask your lead to add you to party B.`;
  }
  if (party === "B" && !isSent(repo)) {
    return `${partyLabel(repo, "A")} hasn't sent this contract yet. Party B can push once it's sent and the negotiation starts.`;
  }
  return null;
}

/** Why no new branches can be made yet, or null once they can: branches
 * are for proposing changes, which starts when the contract is sent. */
export function branchCreateBlockedReason(repo: Repo): string | null {
  return isSent(repo)
    ? null
    : `The negotiation hasn't started: no branches can be made until ${partyLabel(repo, "A")} sends the contract to the other party. Until then, party A works directly on ${repo.default_branch}.`;
}

/** Party A while it's a draft; nobody once it's been sent. */
export function canPushDefault(user: User | undefined, repo: Repo): boolean {
  return !!user && partyOf(repo, user.id) === "A" && !isSent(repo);
}

/** Who a branch belongs to: its recorded creator; the owner for the default
 * branch; null when unknown (a branch from before creators were recorded). */
export function branchCreator(repo: Repo, branch: string): string | null {
  if (branch === repo.default_branch) return repo.owner_id;
  return branchCreatorsRepo.get(repo.id, branch) ?? null;
}

/** The party a (non-default) branch belongs to. */
function branchParty(repo: Repo, branch: string): Party {
  return partyOf(repo, branchCreator(repo, branch)) ?? "A";
}

export interface BranchAccess {
  canEdit: boolean;
  /** The creator, for showing who a locked branch belongs to. */
  createdBy: User | null;
  /** Why the branch is locked, when it is. */
  reason: string | null;
}

/** Whether `user` may push to (and edit, commit on) an existing branch. A
 * branch that doesn't exist on the server yet is theirs to make, if they
 * may push at all. */
export function branchAccess(user: User | undefined, repo: Repo, branch: string): BranchAccess {
  const creatorId = branchCreator(repo, branch);
  const createdBy = creatorId ? usersRepo.get(creatorId) ?? null : null;
  const blocked = pushBlockedReason(user, repo);
  if (blocked) return { canEdit: false, createdBy, reason: blocked };
  const party = partyOf(repo, user!.id)!;

  if (branch === repo.default_branch) {
    if (isSent(repo)) {
      return {
        canEdit: false,
        createdBy,
        reason: `${branch} is the agreed contract. Since it was sent to ${partyLabel(repo, "B")}, it only changes when a pull request is accepted. Make your own branch from it to propose changes.`,
      };
    }
    return party === "A"
      ? { canEdit: true, createdBy, reason: null }
      : { canEdit: false, createdBy, reason: `Only ${partyLabel(repo, "A")} can change ${branch}.` };
  }

  const owner = branchParty(repo, branch);
  if (owner === party) return { canEdit: true, createdBy, reason: null };
  const who = createdBy ? `${createdBy.display_name} (${createdBy.username})` : partyLabel(repo, owner);
  return {
    canEdit: false,
    createdBy,
    reason: `${branch} belongs to the other side of this negotiation, ${partyLabel(repo, owner)}: it was created by ${who}. Make your own branch from it to answer it; pushing that opens a pull request.`,
  };
}

/** The account a PR is by: recorded when its branch was pushed, else its
 * branch's creator; null for PRs from before either was recorded. */
export function prAuthorId(repo: Repo, pr: PullRequest): string | null {
  return pr.author_id ?? branchCreatorsRepo.get(repo.id, pr.branch) ?? null;
}

export interface ReviewAccess {
  canReview: boolean;
  /** Who decides this PR, in words. */
  reviewers: string;
  /** Why `user` can't, when they can't. */
  reason: string | null;
}

/** Whether `user` may approve (merge) or reject `pr`: only the party that
 * didn't write it. A PR whose author is unknown (from before authors were
 * recorded) or no longer a party is decided by party A, as before. */
export function reviewAccess(user: User | undefined, repo: Repo, pr: PullRequest): ReviewAccess {
  const authorId = prAuthorId(repo, pr);
  const authorParty = authorId ? partyOf(repo, authorId) : null;
  // Unknown author or one who's no longer a party: party A decides, as
  // before parties existed.
  const deciding: Party = authorParty ? other(authorParty) : "A";
  const reviewers = partyLabel(repo, deciding);
  if (!user) return { canReview: false, reviewers, reason: "Sign in to review." };
  if (authorId && user.id === authorId) {
    return { canReview: false, reviewers, reason: `You submitted this, so ${reviewers} decides it.` };
  }
  const mine = partyOf(repo, user.id);
  if (mine === deciding) return { canReview: true, reviewers, reason: null };
  if (mine && mine === authorParty) {
    return { canReview: false, reviewers, reason: `Your side wrote this, so ${reviewers} decides it.` };
  }
  return { canReview: false, reviewers, reason: `Only ${reviewers} can accept or reject this.` };
}

/** Whether `actor` may add or remove `party`'s people. Party A's: the owner,
 * any time. Party B's leads: the owner, until the contract is sent (after
 * that the owner can't swap out their counterparty). Party B's team: the
 * owner before sending, and party B's leads. */
export function canManageParty(actor: User | undefined, repo: Repo, party: Party, role: "lead" | "member"): boolean {
  if (!actor) return false;
  const isOwner = repo.owner_id === actor.id;
  if (party === "A") return isOwner;
  if (isOwner && !isSent(repo)) return true;
  if (role === "lead") return false;
  const mine = collaboratorsRepo.get(repo.id, actor.id);
  return mine?.party === "B" && mine.role === "lead";
}
