/** Saved FTP / FTPS / SFTP sessions. Passwords are deliberately not part of a session. */
import { load, save } from "./util";

export interface Session {
  id: string;
  name: string;
  protocol: string;
  host: string;
  port: string;
  user: string;
  keyPath: string;
  /** Remote folder opened after connecting; empty for the server's default. */
  folder: string;
}

export type SessionData = Omit<Session, "id">;

const KEY = "sessions";
/** Version 1.0 kept up to eight unnamed server profiles under this key. */
const OLD_KEY = "servers";

export const defaultName = (s: Pick<Session, "host" | "user" | "port">) =>
  `${s.user ? `${s.user}@` : ""}${s.host}${s.port ? `:${s.port}` : ""}`;

export const sessionUrl = (s: Session) => `${s.protocol}://${defaultName(s)}`;

const sorted = (list: Session[]) => [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

function store(list: Session[]) {
  save(KEY, sorted(list));
}

export function listSessions(): Session[] {
  const stored = load<Session[] | null>(KEY, null);
  if (stored) return sorted(stored);
  const migrated = load<Omit<SessionData, "name" | "folder">[]>(OLD_KEY, []).map((old) => ({
    ...old,
    id: crypto.randomUUID(),
    name: defaultName(old),
    folder: "",
  }));
  if (migrated.length) {
    store(migrated);
    localStorage.removeItem(`commander.${OLD_KEY}`);
  }
  return sorted(migrated);
}

/** Creates a session, or replaces the one with `id`. Returns what was stored. */
export function saveSession(data: SessionData, id?: string): Session {
  const session: Session = { ...data, name: data.name || defaultName(data), id: id ?? crypto.randomUUID() };
  store([...listSessions().filter((s) => s.id !== session.id), session]);
  return session;
}

export function deleteSession(id: string) {
  store(listSessions().filter((s) => s.id !== id));
}

/** A saved session pointing at the same account, to avoid saving it twice. */
export const findSession = (data: SessionData) =>
  listSessions().find((s) => s.protocol === data.protocol && s.host === data.host && s.port === data.port && s.user === data.user);
