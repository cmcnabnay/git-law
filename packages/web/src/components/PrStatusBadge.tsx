import type { PullRequest } from "../api/client.js";

/** A pull request's status pill. An open one its reviewer has signed says
 * "signed": the signature is on a pull request of its own (see signPr). */
export function PrStatusBadge({ pr }: { pr: PullRequest }) {
  const label = pr.status === "open" && pr.signed ? "signed" : pr.status;
  return <span className={`badge ${label}`}>{label}</span>;
}
