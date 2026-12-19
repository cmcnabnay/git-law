/**
 * Persists the `FileSystemDirectoryHandle` the user picked for a repo, so
 * they don't have to re-browse to the folder on every page load —
 * `FileSystemDirectoryHandle` is structured-cloneable and IndexedDB is the
 * standard place to keep one across sessions. The browser still requires a
 * fresh permission grant (a user gesture) most sessions; only the "which
 * folder" step is skipped.
 */

const DB_NAME = "gitlaw-local-handles";
const STORE = "handles";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

// Each link belongs to one Git Law account: the key is the account's id and
// the repo's id, so two people signing in on the same browser each see only
// the folder they linked. (Older versions keyed by repo id alone; such a
// link is handed to the first account that opens the repo, then removed.)
const linkKey = (userId: string, repoId: string) => `${userId}/${repoId}`;

export async function saveDirHandle(userId: string, repoId: string, handle: FileSystemDirectoryHandle): Promise<void> {
  await withStore("readwrite", (store) => store.put(handle, linkKey(userId, repoId)));
}

export async function loadDirHandle(userId: string, repoId: string): Promise<FileSystemDirectoryHandle | null> {
  const key = linkKey(userId, repoId);
  const handle = await withStore<FileSystemDirectoryHandle | undefined>("readonly", (store) => store.get(key));
  if (handle) return handle;
  const legacy = await withStore<FileSystemDirectoryHandle | undefined>("readonly", (store) => store.get(repoId));
  if (!legacy) return null;
  await saveDirHandle(userId, repoId, legacy);
  await withStore("readwrite", (store) => store.delete(repoId));
  return legacy;
}

export async function clearDirHandle(userId: string, repoId: string): Promise<void> {
  await withStore("readwrite", (store) => store.delete(linkKey(userId, repoId)));
}

export async function queryReadWritePermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  return handle.queryPermission({ mode: "readwrite" });
}

/** Must be called from inside a user gesture (e.g. a click handler) — the
 * browser refuses to show the permission prompt otherwise. */
export async function requestReadWritePermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  return handle.requestPermission({ mode: "readwrite" });
}

// Chrome refuses web pages access to a repo's .git/config (it controls
// commands git runs automatically). The Local tab's own copy of those
// settings lives here instead, one per account and repo, next to the link.
const configKey = (userId: string, repoId: string) => `git-config:${linkKey(userId, repoId)}`;
const legacyConfigKey = (repoId: string) => `git-config:${repoId}`;

export async function loadStoredGitConfig(userId: string, repoId: string): Promise<string | null> {
  const text = await withStore<string | undefined>("readonly", (store) => store.get(configKey(userId, repoId)));
  if (text !== undefined) return text;
  const legacy = await withStore<string | undefined>("readonly", (store) => store.get(legacyConfigKey(repoId)));
  if (legacy === undefined) return null;
  await saveStoredGitConfig(userId, repoId, legacy);
  await withStore("readwrite", (store) => store.delete(legacyConfigKey(repoId)));
  return legacy;
}

export async function saveStoredGitConfig(userId: string, repoId: string, text: string): Promise<void> {
  await withStore("readwrite", (store) => store.put(text, configKey(userId, repoId)));
}
