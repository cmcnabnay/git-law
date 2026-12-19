import { Router } from "express";
import { sessionsRepo, toPublicUser, usersRepo } from "@gitlaw/core";
import { clearSessionCookie, setSessionCookie } from "../auth.js";

export const authRouter = Router();

authRouter.get("/me", (req, res) => {
  res.json({ user: req.user ? toPublicUser(req.user) : null });
});

authRouter.post("/signup", (req, res) => {
  const { username, displayName, password } = req.body ?? {};
  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "username and password are required" });
  }
  try {
    const user = usersRepo.create({
      username,
      password,
      displayName: typeof displayName === "string" ? displayName : undefined,
    });
    const { token, maxAgeMs } = sessionsRepo.create(user.id);
    setSessionCookie(req, res, token, maxAgeMs);
    res.status(201).json({ user: toPublicUser(user) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

authRouter.post("/login", (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "username and password are required" });
  }
  const user = usersRepo.authenticate(username, password);
  if (!user) return res.status(401).json({ error: "Incorrect username or password." });
  sessionsRepo.deleteExpired();
  const { token, maxAgeMs } = sessionsRepo.create(user.id);
  setSessionCookie(req, res, token, maxAgeMs);
  res.json({ user: toPublicUser(user) });
});

authRouter.post("/logout", (req, res) => {
  if (req.sessionToken) sessionsRepo.delete(req.sessionToken);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});
