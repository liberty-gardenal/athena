// SQLite storage for accounts, sessions and synced documents.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  github_id INTEGER UNIQUE,
  email TEXT UNIQUE,
  password_hash TEXT,
  login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS documents (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, doc)
);
`

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(SCHEMA)
  return createStore(db)
}

function createStore(db) {
  const q = {
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByGithub: db.prepare('SELECT * FROM users WHERE github_id = ?'),
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    countUsers: db.prepare('SELECT COUNT(*) AS n FROM users'),
    insertGithubUser: db.prepare(
      `INSERT INTO users (github_id, login, name, avatar_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    updateGithubUser: db.prepare(
      'UPDATE users SET login = ?, name = ?, avatar_url = ?, updated_at = ? WHERE id = ?',
    ),
    insertEmailUser: db.prepare(
      `INSERT INTO users (email, password_hash, login, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
    insertSession: db.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
       VALUES (?, ?, ?, ?, ?)`,
    ),
    sessionByHash: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
    touchSession: db.prepare('UPDATE sessions SET last_used_at = ? WHERE token_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
    getDoc: db.prepare('SELECT * FROM documents WHERE user_id = ? AND doc = ?'),
    listDocs: db.prepare(
      'SELECT doc, revision, updated_at FROM documents WHERE user_id = ? ORDER BY doc',
    ),
    upsertDoc: db.prepare(
      `INSERT INTO documents (user_id, doc, payload, revision, updated_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (user_id, doc) DO UPDATE SET
         payload = excluded.payload, revision = documents.revision + 1, updated_at = excluded.updated_at`,
    ),
  }

  return {
    close: () => db.close(),
    userById: (id) => q.userById.get(id),
    userByEmail: (email) => q.userByEmail.get(email),
    countUsers: () => q.countUsers.get().n,
    upsertGithubUser(profile, now) {
      const existing = q.userByGithub.get(profile.id)
      if (existing) {
        q.updateGithubUser.run(profile.login, profile.name, profile.avatarUrl, now, existing.id)
        return q.userById.get(existing.id)
      }
      const result = q.insertGithubUser.run(
        profile.id,
        profile.login,
        profile.name,
        profile.avatarUrl,
        now,
        now,
      )
      return q.userById.get(result.lastInsertRowid)
    },
    createEmailUser(email, passwordHash, name, now) {
      const result = q.insertEmailUser.run(email, passwordHash, email, name, now, now)
      return q.userById.get(result.lastInsertRowid)
    },
    deleteUser: (id) => q.deleteUser.run(id),
    createSession: (hash, userId, now, ttlMs) =>
      q.insertSession.run(hash, userId, now, now + ttlMs, now),
    sessionByHash: (hash) => q.sessionByHash.get(hash),
    touchSession: (hash, now) => q.touchSession.run(now, hash),
    deleteSession: (hash) => q.deleteSession.run(hash),
    purgeSessions: (now) => q.purgeSessions.run(now),
    getDoc: (userId, doc) => q.getDoc.get(userId, doc),
    listDocs: (userId) => q.listDocs.all(userId),
    putDoc(userId, doc, payload, now) {
      q.upsertDoc.run(userId, doc, payload, now)
      return q.getDoc.get(userId, doc)
    },
  }
}
