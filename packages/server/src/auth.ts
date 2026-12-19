import type { NextFunction, Request, Response } from "express";
import { canWriteDefaultBranch, sessionsRepo, type Repo, type User } from "@gitlaw/core";

export const SESSION_COOKIE = "gitlaw_session";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The signed-in account, if the request carries a live session cookie. */
      user?: User;
      sessionToken?: string;
    }
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Attaches req.user when the request has a valid session. Never rejects:
 * browsing and cloning work signed out; individual routes decide what needs
 * an account (requireUser) or ownership (requireOwner). */
export function loadSession(req: Request, _res: Response, next: NextFunction) {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) {
    const user = sessionsRepo.userForToken(token);
    if (user) {
      req.user = user;
      req.sessionToken = token;
    }
  }
  next();
}

/** HttpOnly so page scripts can't read it; SameSite=Lax so another site
 * can't make a signed-in browser send it on a cross-site POST. Secure when
 * the request reached nginx over HTTPS. */
export function setSessionCookie(req: Request, res: Response, token: string, maxAgeMs: number) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
    maxAge: maxAgeMs,
    path: "/",
  });
}

export function clearSessionCookie(req: Request, res: Response) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });
}

/** Sends 401 and returns null when signed out. */
export function requireUser(req: Request<any>, res: Response): User | null {
  if (!req.user) {
    res.status(401).json({ error: "Sign in to do that." });
    return null;
  }
  return req.user;
}

export function isOwner(user: User | undefined, repo: Repo): boolean {
  return !!user && repo.owner_id === user.id;
}

/** Sends 401/403 and returns null unless the requester is the owner or a
 * collaborator (who may push to the default branch and approve PRs). */
export function requireWriter(req: Request<any>, res: Response, repo: Repo): User | null {
  const user = requireUser(req, res);
  if (!user) return null;
  if (!canWriteDefaultBranch(user, repo)) {
    res.status(403).json({ error: "Only the repo's owner and collaborators can do that." });
    return null;
  }
  return user;
}

/** Sends 401 when signed out, or 403 when signed in as someone other than
 * the repo's owner, and returns null; returns the owner otherwise. */
export function requireOwner(req: Request<any>, res: Response, repo: Repo): User | null {
  const user = requireUser(req, res);
  if (!user) return null;
  if (!isOwner(user, repo)) {
    res.status(403).json({ error: "Only the repo's owner can do that." });
    return null;
  }
  return user;
}
