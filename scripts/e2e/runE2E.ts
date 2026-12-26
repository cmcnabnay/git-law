/**
 * End-to-end acceptance test for Git Law's core workflow, run against a
 * scratch GITLAW_HOME so it never touches a real ~/.git-law. Exercises the
 * full loop: initial push, branch+push -> auto-created PR, redline diff,
 * approve -> merge (-X theirs), and reject -> re-edit-same-branch -> same
 * PR re-opened. Also checks the negotiation rules: browsing works signed
 * out; each branch can only be pushed by its creator's side; a PR is
 * decided by the side that didn't write it.
 *
 * Run with: npm run e2e
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { genFixture } from "./fixtures/genDocx.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, "..", "..");
const PORT = 4599;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "gitlaw-e2e-"));

const env = { ...process.env, GITLAW_HOME: HOME };
const tsx = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
const cliEntry = path.join(REPO_ROOT, "packages", "cli", "src", "bin.ts");

function gitlaw(...args: string[]): string {
  return execFileSync(tsx, [cliEntry, ...args], { env, encoding: "utf8" });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

async function apiGet(path: string, cookie?: string): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: cookie ? { cookie } : {} });
  return res.json();
}

async function apiPostRaw(path: string, body: unknown, cookie?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

async function apiPost(path: string, body: unknown, cookie?: string): Promise<any> {
  return (await apiPostRaw(path, body, cookie)).json();
}

/** Signs in and returns the session cookie to send on later requests. */
async function signIn(username: string, password: string): Promise<string> {
  const res = await apiPostRaw("/api/auth/login", { username, password });
  assert.equal(res.status, 200, `sign-in as ${username} failed`);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "sign-in must set a session cookie");
  return setCookie!.split(";")[0];
}

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy in time");
}

async function waitForOpenPr(repoId: string, branch: string): Promise<any> {
  for (let i = 0; i < 50; i++) {
    const prs = await apiGet(`/api/repos/${repoId}/prs`);
    const pr = prs.find((p: any) => p.branch === branch);
    if (pr) return pr;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`PR for branch ${branch} never appeared`);
}

let server: ChildProcess | undefined;

async function main() {
  console.log(`[e2e] GITLAW_HOME=${HOME}`);

  gitlaw("init", "--port", String(PORT));

  gitlaw("user", "create", "alice", "--password", "alice-password");
  gitlaw("user", "create", "bob", "--password", "bob-password");
  gitlaw("user", "create", "carol", "--password", "carol-password");
  const createOut = gitlaw("repo", "create", "nda", "--owner", "alice");
  const repoIdMatch = createOut.match(/id: (\w+)/);
  assert.ok(repoIdMatch, "expected repo id in create output");
  const repoId = repoIdMatch![1];
  const cloneUrlMatch = createOut.match(/git clone (\S+) nda/);
  const cloneUrl = cloneUrlMatch![1];
  // The repo's folder on the server, for inspecting it directly with git.
  const barePath = path.join(HOME, "repos", `${repoId}.git`);
  console.log(`[e2e] created repo ${repoId} at ${cloneUrl}`);

  server = spawn(tsx, [cliEntry, "serve"], { env, stdio: "inherit" });
  await waitForHealth();
  console.log("[e2e] server healthy");

  const aliceDir = path.join(HOME, "workdir-alice");
  const bobDir = path.join(HOME, "workdir-bob");

  // --- Party 1 (Alice): initial push to main ---
  // Pushing needs an account; each party's credentials ride in their URL.
  const withLogin = (user: string, password: string) => cloneUrl.replace("://", `://${user}:${password}@`);

  // Signed out, a push is refused before git even sends anything.
  const anonPush = await fetch(`${cloneUrl}/info/refs?service=git-receive-pack`);
  assert.equal(anonPush.status, 401, "pushing without an account must be refused");
  git(HOME, "clone", withLogin("alice", "alice-password"), aliceDir);
  git(aliceDir, "config", "user.email", "alice@example.com");
  git(aliceDir, "config", "user.name", "Alice");
  await genFixture(path.join(aliceDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is one year.",
  ]);
  git(aliceDir, "add", "contract.docx");
  git(aliceDir, "commit", "-m", "initial draft");
  git(aliceDir, "push", "origin", "main");

  let prs = await apiGet(`/api/repos/${repoId}/prs`);
  assert.equal(prs.length, 0, "pushing to main must not create a PR");
  console.log("[e2e] initial push to main created no PR (expected)");

  // --- Alice names Bob as the other party (party B), still a draft ---
  const aliceCookie = await signIn("alice", "alice-password");
  const bobCookie = await signIn("bob", "bob-password");
  const withB = await apiPost(`/api/repos/${repoId}/parties/B`, { username: "bob" }, aliceCookie);
  assert.deepEqual(withB.parties.B.map((p: any) => [p.username, p.role]), [["bob", "lead"]]);
  assert.equal(withB.sent_at, null);

  git(HOME, "clone", withLogin("bob", "bob-password"), bobDir);
  git(bobDir, "config", "user.email", "bob@example.com");
  git(bobDir, "config", "user.name", "Bob");
  git(bobDir, "checkout", "-b", "party2-edits");
  await genFixture(path.join(bobDir, "contract.docx"), ["Bob jumps the gun."]);
  git(bobDir, "add", "contract.docx");
  git(bobDir, "commit", "-m", "too early");
  assert.throws(
    () => execFileSync("git", ["-C", bobDir, "push", "origin", "party2-edits"], { stdio: "pipe" }),
    /hasn't sent this contract yet/i,
    "party B can't push before the contract is sent"
  );
  git(bobDir, "reset", "--hard", "origin/main");

  // A draft: Alice can still revise main directly.
  await genFixture(path.join(aliceDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is one year.",
  ]);
  git(aliceDir, "commit", "--allow-empty", "-am", "polish before sending");
  git(aliceDir, "push", "origin", "main");

  // No branches until the negotiation starts, even for the owner.
  git(aliceDir, "checkout", "-q", "-b", "early-branch");
  assert.throws(
    () => execFileSync("git", ["-C", aliceDir, "push", "origin", "early-branch"], { stdio: "pipe" }),
    /negotiation hasn't started/i,
    "no branches can be created while the contract is a draft"
  );
  git(aliceDir, "checkout", "-q", "main");
  git(aliceDir, "branch", "-q", "-D", "early-branch");

  // --- Alice sends it: main is now the agreed contract ---
  const bobSend = await apiPostRaw(`/api/repos/${repoId}/send`, {}, bobCookie);
  assert.equal(bobSend.status, 403, "only the owner can send");
  const sent = await apiPost(`/api/repos/${repoId}/send`, {}, aliceCookie);
  assert.ok(sent.sent_at, "send must record when it was sent");
  assert.equal(sent.canPush, false, "after sending, the owner can't push to main");
  git(aliceDir, "commit", "--allow-empty", "-m", "sneak a change in");
  assert.throws(
    () => execFileSync("git", ["-C", aliceDir, "push", "origin", "main"], { stdio: "pipe" }),
    /agreed contract/i,
    "after sending, nobody can push to main"
  );
  git(aliceDir, "reset", "--hard", "origin/main");
  console.log("[e2e] draft -> send: party B waits until sent; then main is closed to direct pushes");

  // Carol isn't a party: she can read, but not push anything.
  const carolDir = path.join(HOME, "workdir-carol");
  git(HOME, "clone", withLogin("carol", "carol-password"), carolDir);
  git(carolDir, "checkout", "-b", "carol-idea");
  git(carolDir, "-c", "user.name=Carol", "-c", "user.email=c@example.com", "commit", "--allow-empty", "-m", "hi");
  assert.throws(
    () => execFileSync("git", ["-C", carolDir, "push", "origin", "carol-idea"], { stdio: "pipe" }),
    /aren't a party/i,
    "a non-party can't push a branch"
  );
  console.log("[e2e] a non-party can read but not push");

  // --- Party B (Bob): branch, edit, push ---
  git(bobDir, "pull", "-q", "origin", "main");
  await genFixture(path.join(bobDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is TWO years.",
    "Party B shall pay a deposit of $500.",
  ]);
  git(bobDir, "add", "contract.docx");
  git(bobDir, "commit", "-m", "propose changes");
  git(bobDir, "push", "origin", "party2-edits");

  // Bob isn't a collaborator: his push straight to main must be refused,
  // and main must be left as it was.
  const mainBefore = git(barePath, "rev-parse", "main").trim();
  assert.throws(
    () => execFileSync("git", ["-C", bobDir, "push", "origin", "party2-edits:main"], { stdio: "pipe" }),
    /agreed contract/i,
    "party B's push to main must be refused"
  );
  assert.equal(git(barePath, "rev-parse", "main").trim(), mainBefore, "main must be unchanged");
  console.log("[e2e] push to main refused for party B; branch push allowed");

  const pr1 = await waitForOpenPr(repoId, "party2-edits");
  console.log(`[e2e] PR auto-created for party2-edits: ${pr1.id}`);
  assert.equal(pr1.status, "open");

  const detail1 = await apiGet(`/api/repos/${repoId}/prs/${pr1.id}`);
  const redline1 = detail1.diffs[0].redline;
  const addedText = redline1.changes.filter((c: any) => c.added).map((c: any) => c.value).join("");
  const removedText = redline1.changes.filter((c: any) => c.removed).map((c: any) => c.value).join("");
  assert.match(addedText, /TWO/);
  assert.match(addedText, /deposit of \$500/);
  assert.match(removedText, /one/);
  console.log("[e2e] redline diff contains expected additions/removals");

  // --- Ownership: only Alice (the owner) may approve ---
  const anonRepo = await apiGet(`/api/repos/${repoId}`);
  assert.equal(anonRepo.isOwner, false, "a signed-out visitor can view the repo but does not own it");
  assert.equal(anonRepo.owner.username, "alice");
  const anonApprove = await apiPostRaw(`/api/repos/${repoId}/prs/${pr1.id}/approve`, {});
  assert.equal(anonApprove.status, 401, "signed-out approve must be refused");
  const bobApprove = await apiPostRaw(`/api/repos/${repoId}/prs/${pr1.id}/approve`, {}, bobCookie);
  assert.equal(bobApprove.status, 403, "the author's own approve must be refused");
  const carolCookie = await signIn("carol", "carol-password");
  const carolApprove = await apiPostRaw(`/api/repos/${repoId}/prs/${pr1.id}/approve`, {}, carolCookie);
  assert.equal(carolApprove.status, 403, "a non-party's approve must be refused");
  const carolComment = await apiPostRaw(`/api/repos/${repoId}/prs/${pr1.id}/comments`, { comment: "hi" }, carolCookie);
  assert.equal(carolComment.status, 403, "a non-party can't comment");
  assert.equal((await apiGet(`/api/repos/${repoId}`, aliceCookie)).isOwner, true);
  console.log("[e2e] only party A can approve party B's PR; anyone can view");

  // --- Approve: merge should take Bob's content via -X theirs ---
  const approved = await apiPost(`/api/repos/${repoId}/prs/${pr1.id}/approve`, {}, aliceCookie);
  assert.equal(approved.status, "merged");
  // Compare raw bytes (not the text-decoding `git()` helper) since .docx is binary.
  const mainContent = execFileSync("git", ["-C", barePath, "show", "main:contract.docx"]);
  const bobContent = fs.readFileSync(path.join(bobDir, "contract.docx"));
  assert.ok(mainContent.equals(bobContent), "main must now byte-equal Bob's approved version");
  console.log("[e2e] approve merged branch into main (content matches)");

  // --- Reject, then the author revises their own branch ---
  git(bobDir, "checkout", "-b", "party2-edits-2");
  await genFixture(path.join(bobDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is TWO years.",
    "Party B shall pay a deposit of $500.",
    "Party B may terminate with 30 days notice.",
  ]);
  git(bobDir, "add", "contract.docx");
  git(bobDir, "commit", "-m", "add termination clause");
  git(bobDir, "push", "origin", "party2-edits-2");

  const pr2 = await waitForOpenPr(repoId, "party2-edits-2");
  assert.equal(pr2.author?.username, "bob", "the PR records who pushed it");
  const rejected = await apiPost(
    `/api/repos/${repoId}/prs/${pr2.id}/reject`,
    { comment: "30 days is too short, needs to be 60." },
    aliceCookie
  );
  assert.equal(rejected.status, "rejected");
  console.log("[e2e] PR rejected with comment");

  // Bob's branch is Bob's: Alice (the other side) may not push to it.
  git(aliceDir, "fetch", "origin", "party2-edits-2:party2-edits-2");
  git(aliceDir, "checkout", "party2-edits-2");
  await genFixture(path.join(aliceDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is TWO years.",
    "Party B shall pay a deposit of $500.",
    "Party B may terminate with 60 days notice.",
  ]);
  git(aliceDir, "add", "contract.docx");
  git(aliceDir, "commit", "-m", "counter: 60 days notice");
  const bobBranchBefore = git(barePath, "rev-parse", "party2-edits-2").trim();
  assert.throws(
    () => execFileSync("git", ["-C", aliceDir, "push", "origin", "party2-edits-2"], { stdio: "pipe" }),
    /belongs to the other side/i,
    "pushing to the other side's branch must be refused"
  );
  assert.throws(
    () => execFileSync("git", ["-C", aliceDir, "push", "origin", "--delete", "party2-edits-2"], { stdio: "pipe" }),
    /belongs to the other side/i,
    "deleting the other side's branch must be refused"
  );
  assert.equal(git(barePath, "rev-parse", "party2-edits-2").trim(), bobBranchBefore, "Bob's branch must be unchanged");
  const aliceView = await apiGet(`/api/repos/${repoId}`, aliceCookie);
  const lockedForAlice = aliceView.branches.find((b: any) => b.name === "party2-edits-2");
  assert.equal(lockedForAlice.canEdit, false, "the API must report Bob's branch as read-only for Alice");
  assert.equal(lockedForAlice.createdBy.username, "bob");
  console.log("[e2e] the other side's branch can't be pushed to or deleted");

  // Bob revises his own branch: the same PR re-opens.
  await genFixture(path.join(bobDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is TWO years.",
    "Party B shall pay a deposit of $500.",
    "Party B may terminate with 45 days notice.",
  ]);
  git(bobDir, "add", "contract.docx");
  git(bobDir, "commit", "-m", "meet in the middle: 45 days");
  git(bobDir, "push", "origin", "party2-edits-2");
  let reopened: any;
  for (let i = 0; i < 50; i++) {
    reopened = await apiGet(`/api/repos/${repoId}/prs/${pr2.id}`);
    if (reopened.pr.status === "open") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(reopened.pr.status, "open", "rejected PR must flip back to open on new push");
  assert.equal(reopened.pr.id, pr2.id, "must be the same PR id, not a duplicate");
  const allPrsForBranch = (await apiGet(`/api/repos/${repoId}/prs`)).filter(
    (p: any) => p.branch === "party2-edits-2"
  );
  assert.equal(allPrsForBranch.length, 1, "no duplicate PR row for the same branch");
  assert.deepEqual(
    reopened.events.map((e: any) => e.type),
    ["created", "rejected", "pushed"]
  );
  console.log("[e2e] reject -> author re-edits -> same PR re-opened, event log correct");

  // --- Party A answers on a branch of its own; Party B decides it ---
  git(aliceDir, "checkout", "-b", "party1-counter");
  git(aliceDir, "reset", "--hard", "origin/party2-edits-2");
  await genFixture(path.join(aliceDir, "contract.docx"), [
    "This agreement is between Party A and Party B.",
    "The term of this agreement is TWO years.",
    "Party B shall pay a deposit of $500.",
    "Party B may terminate with 60 days notice.",
  ]);
  git(aliceDir, "add", "contract.docx");
  git(aliceDir, "commit", "-m", "counter: 60 days notice");
  git(aliceDir, "push", "-u", "origin", "party1-counter");
  const pr3 = await waitForOpenPr(repoId, "party1-counter");
  assert.equal(pr3.author?.username, "alice");

  const pr3ForAlice = (await apiGet(`/api/repos/${repoId}/prs/${pr3.id}`, aliceCookie)).pr;
  assert.equal(pr3ForAlice.canReview, false, "the side that wrote a PR can't decide it");
  const aliceApprove3 = await apiPostRaw(`/api/repos/${repoId}/prs/${pr3.id}/approve`, {}, aliceCookie);
  assert.equal(aliceApprove3.status, 403, "the owner can't approve their own side's PR");
  const pr3ForBob = (await apiGet(`/api/repos/${repoId}/prs/${pr3.id}`, bobCookie)).pr;
  assert.equal(pr3ForBob.canReview, true, "the party it answers decides it");
  assert.match(pr3ForBob.reviewers, /bob/);

  // Alice's branch is Alice's: Bob may not push to it.
  git(bobDir, "fetch", "origin", "party1-counter:party1-counter");
  git(bobDir, "checkout", "party1-counter");
  git(bobDir, "commit", "--allow-empty", "-m", "sneaky edit");
  assert.throws(
    () => execFileSync("git", ["-C", bobDir, "push", "origin", "party1-counter"], { stdio: "pipe" }),
    /belongs to the other side/i
  );

  const approved3 = await apiPost(`/api/repos/${repoId}/prs/${pr3.id}/approve`, {}, bobCookie);
  assert.equal(approved3.status, "merged", "Party B accepts Party A's counter");
  const mainAfter = execFileSync("git", ["-C", barePath, "show", "main:contract.docx"]);
  const aliceCounter = fs.readFileSync(path.join(aliceDir, "contract.docx"));
  assert.ok(mainAfter.equals(aliceCounter), "main must now byte-equal Alice's accepted counter");
  console.log("[e2e] Party A's counter-branch PR is decided by Party B, not by Party A");

  // --- An old, merged PR still shows its own changes after later merges ---
  const pr1Later = await apiGet(`/api/repos/${repoId}/prs/${pr1.id}`);
  const laterChanges = pr1Later.diffs[0].redline.changes;
  const laterAdded = laterChanges.filter((c: any) => c.added).map((c: any) => c.value).join("");
  const laterRemoved = laterChanges.filter((c: any) => c.removed).map((c: any) => c.value).join("");
  assert.match(laterAdded, /TWO/, "the merged PR's redline must still show its own additions");
  assert.match(laterAdded, /deposit of \$500/);
  assert.match(laterRemoved, /one/);
  assert.doesNotMatch(laterAdded + laterRemoved, /60 days|45 days|terminate/, "later PRs' changes must not leak in");
  assert.deepEqual(laterChanges, redline1.changes, "same redline as before it merged");
  console.log("[e2e] a merged PR keeps showing its own redline after later PRs merge");

  // Bob's PR was never merged, but main now holds its commits (Alice's
  // counter was built on top of it): it must still show its own changes.
  const pr2Later = await apiGet(`/api/repos/${repoId}/prs/${pr2.id}`);
  const pr2Added = pr2Later.diffs[0]?.redline.changes.filter((c: any) => c.added).map((c: any) => c.value).join("") ?? "";
  assert.match(pr2Added, /45 days/, "a PR whose commits reached main another way must not show an empty redline");
  console.log("[e2e] a PR built on by a merged counter still shows its own redline");

  // Alice's counter was branched off Bob's branch (from a copy fetched
  // before his 45-day revision): it's compared with that branch as she
  // branched it (30 days -> 60 days), not with main or his later version.
  const pr3Later = await apiGet(`/api/repos/${repoId}/prs/${pr3.id}`);
  assert.equal(pr3Later.compareBranch, "party2-edits-2");
  const pr3Changes = pr3Later.diffs[0].redline.changes;
  const pr3Text = (k: string) => pr3Changes.filter((c: any) => c[k]).map((c: any) => c.value).join("");
  assert.match(pr3Text("added"), /60/);
  assert.match(pr3Text("removed"), /30/);
  assert.doesNotMatch(pr3Text("added") + pr3Text("removed"), /TWO|deposit/, "only the counter's own change");
  console.log("[e2e] a counter-branch PR is compared with the branch it came off, as it was then");

  // --- Signing: Alice signs Bob's PR, Bob countersigns, Alice merges ---
  git(bobDir, "fetch", "-q", "origin");
  git(bobDir, "checkout", "-q", "-b", "final-terms", "origin/main");
  const finalTerms = ["This agreement is between Party A and Party B.", "The final terms.", "Party A: ____", "Party B: ____"];
  const contract = path.join(bobDir, "contract.docx");
  await genFixture(contract, finalTerms);
  git(bobDir, "commit", "-qam", "final terms");
  git(bobDir, "push", "-q", "origin", "final-terms");
  const finalPr = await waitForOpenPr(repoId, "final-terms");

  const signedFile = path.join(HOME, "contract-signed.docx");
  const signBody = async (headSha: string, paragraphs: string[], filePath = "contract.docx") => {
    await genFixture(signedFile, paragraphs);
    return { headSha, files: [{ path: filePath, contentBase64: fs.readFileSync(signedFile).toString("base64") }] };
  };
  const signUrl = (prId: string) => `/api/repos/${repoId}/prs/${prId}/sign`;
  const aliceSigned = [...finalTerms.slice(0, 2), "Party A: /s/ Alice", "Party B: ____"];
  const aliceBody = await signBody(finalPr.head_sha, aliceSigned);
  assert.equal((await apiPostRaw(signUrl(finalPr.id), aliceBody)).status, 401);
  assert.equal((await apiPostRaw(signUrl(finalPr.id), aliceBody, bobCookie)).status, 403, "the author can't sign their own PR");
  assert.equal((await apiPostRaw(signUrl(finalPr.id), aliceBody, carolCookie)).status, 403);
  const stale = { ...aliceBody, headSha: finalPr.base_sha };
  assert.equal((await apiPostRaw(signUrl(finalPr.id), stale, aliceCookie)).status, 409, "can't sign an outdated version");
  const newFile = await signBody(finalPr.head_sha, aliceSigned, "other.docx");
  assert.equal((await apiPostRaw(signUrl(finalPr.id), newFile, aliceCookie)).status, 422, "can't add files by signing");
  // Over express's default 100kb JSON limit, as real contracts are.
  const big = { ...aliceBody, padding: "x".repeat(300_000) };
  const aliceRes = await apiPostRaw(signUrl(finalPr.id), big, aliceCookie);
  assert.equal(aliceRes.status, 201);
  const aliceSignPr: any = await aliceRes.json();
  assert.equal(aliceSignPr.branch, "alice_sign");
  assert.equal((await apiPostRaw(signUrl(finalPr.id), aliceBody, aliceCookie)).status, 409, "can't sign the same PR twice");

  const aliceSignDetail = await apiGet(`/api/repos/${repoId}/prs/${aliceSignPr.id}`, bobCookie);
  assert.equal(aliceSignDetail.pr.canReview, true, "the other party reviews the signature");
  assert.equal(aliceSignDetail.pr.author.username, "alice");
  assert.equal(aliceSignDetail.compareBranch, "final-terms", "only the signature shows as changed");
  assert.equal(aliceSignDetail.signBranch, "bob_sign");
  const signedSource = await apiGet(`/api/repos/${repoId}/prs/${finalPr.id}`);
  assert.equal(signedSource.signature.id, aliceSignPr.id);
  const signedInList = (await apiGet(`/api/repos/${repoId}/prs`)).filter((p: any) => p.signed).map((p: any) => p.branch);
  assert.deepEqual(signedInList, ["final-terms"], "the list marks the signed PR, and only it");

  const bobBody = await signBody(aliceSignPr.head_sha, [...aliceSigned.slice(0, 3), "Party B: /s/ Bob"]);
  const bobSignPr = await apiPost(signUrl(aliceSignPr.id), bobBody, bobCookie);
  assert.equal(bobSignPr.branch, "bob_sign");
  const bothMerged = await apiPost(`/api/repos/${repoId}/prs/${bobSignPr.id}/approve`, {}, aliceCookie);
  assert.equal(bothMerged.status, "merged");
  const signedMain = execFileSync("git", ["-C", barePath, "show", "main:contract.docx"]);
  assert.ok(signedMain.equals(fs.readFileSync(signedFile)), "main must hold the contract with both signatures");

  // A later signature by the same person gets a branch of its own.
  const later = await apiGet(`/api/repos/${repoId}/prs/${finalPr.id}`, aliceCookie);
  assert.equal(later.signBranch, "alice_sign_2");
  console.log("[e2e] sign -> countersign -> merge puts both signatures on main");

  // --- The hook endpoint only takes notifications from the server's own pushes ---
  const aliceId = (await apiGet("/api/auth/me", aliceCookie)).user.id;
  const spoof = await apiPostRaw(`/api/repos/${repoId}/hook-notify`, {
    branch: "spoofed",
    oldSha: "0".repeat(40),
    newSha: git(barePath, "rev-parse", "main").trim(),
    pusherId: aliceId,
  });
  assert.equal(spoof.status, 403, "a notify without the hook token must be refused");
  const spoofed = (await apiGet(`/api/repos/${repoId}/prs`)).find((p: any) => p.branch === "spoofed");
  assert.equal(spoofed, undefined, "a refused notify must not open a PR");
  console.log("[e2e] hook-notify refuses notifications that didn't come from the server's own pushes");

  console.log("\n[e2e] ALL CHECKS PASSED");
}

main()
  .catch((err) => {
    console.error("[e2e] FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    server?.kill();
  });
