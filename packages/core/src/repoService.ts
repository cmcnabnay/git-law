import { customAlphabet } from "nanoid";
import fs from "node:fs";

// Alphanumeric only — repo ids end up in filesystem paths, URLs, and (via
// bareRepoPath) directory names, so avoid characters that are awkward in
// any of those contexts (e.g. a leading '-' from the default nanoid alphabet).
const nanoid = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 10);
import { reposRepo, type Repo } from "./db/repositories.js";
import { createBareRepo, installPostReceiveHook, installPreReceiveHook, setBareHead } from "./git/bareRepo.js";
import { branchExists, listBranches } from "./git/branches.js";
import { bareRepoPath } from "./git/paths.js";
import { apiBaseUrl, loadConfig } from "./config.js";

export interface CreateRepoInput {
  name: string;
  /** The account that owns the repo (only it can change settings, approve
   * PRs or delete). Omitted only by CLI/test callers, leaving it unowned. */
  ownerId?: string | null;
}

/** Shared by the CLI (in-process) and the server (behind REST) so repo
 * creation logic never diverges between the two callers. */
export function createRepo(input: CreateRepoInput): Repo {
  const id = nanoid(10);
  const barePath = bareRepoPath(id);

  createBareRepo(barePath);
  const repo = reposRepo.create({ id, name: input.name, barePath, ownerId: input.ownerId ?? null });

  const config = loadConfig();
  installPostReceiveHook(barePath, repo.id, apiBaseUrl(config));
  installPreReceiveHook(barePath);

  return repo;
}

/** Permanently deletes a repo: its DB row (pull requests and
 * pr_events cascade via ON DELETE CASCADE) and its bare git repo on disk —
 * unrecoverable, there is no soft-delete/undo. */
export function deleteRepo(repoIdOrName: string): Repo {
  const repo = reposRepo.get(repoIdOrName) ?? reposRepo.findByName(repoIdOrName);
  if (!repo) throw new Error(`No repo found matching "${repoIdOrName}"`);
  reposRepo.delete(repo.id);
  fs.rmSync(repo.bare_path, { recursive: true, force: true });
  return repo;
}

export function repairHooks(): void {
  const config = loadConfig();
  for (const repo of reposRepo.list()) {
    installPostReceiveHook(repo.bare_path, repo.id, apiBaseUrl(config));
    installPreReceiveHook(repo.bare_path);
  }
}

/**
 * Repos are created expecting `main`, but a first push of some other branch
 * (e.g. `master`) leaves that default pointing at nothing. Like GitHub, adopt
 * the first branch that actually lands as the default — `pushedBranch` when
 * called from a push, otherwise an existing branch (preferring `master`) to
 * heal repos that were pushed before this existed. No-op once the default
 * branch exists, or while the repo has no branches at all.
 */
export function ensureDefaultBranch(repo: Repo, pushedBranch?: string): Repo {
  if (branchExists(repo.bare_path, repo.default_branch)) return repo;
  let branch = pushedBranch;
  if (!branch) {
    const names = listBranches(repo.bare_path).map((b) => b.name);
    branch = names.includes("master") ? "master" : names[0];
  }
  if (!branch) return repo;
  reposRepo.setDefaultBranch(repo.id, branch);
  setBareHead(repo.bare_path, branch);
  return reposRepo.get(repo.id)!;
}
