/** Session manager and connection dialog for FTP / FTPS / SFTP. Passwords are not saved. */
import { api, type ConnectParams } from "./api";
import { confirmBox, errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { deleteSession, findSession, listSessions, saveSession, sessionUrl, type Session, type SessionData } from "./sessions";
import { h } from "./util";

export async function connectDialog(open: (path: string, start: string | null) => void) {
  const input = (type: string, placeholder = "") => h("input", { type, placeholder, spellcheck: false, autocomplete: "off" });
  const name = input("text", t("connect.nameHint"));
  const protocol = h(
    "select",
    {},
    h("option", { value: "sftp" }, "SFTP (SSH)"),
    h("option", { value: "ftps" }, t("connect.ftps")),
    h("option", { value: "ftp" }, t("connect.ftp")),
  );
  const host = input("text", t("connect.hostExample"));
  const port = input("number", "22 / 21");
  const user = input("text", t("connect.userHint"));
  const password = input("password", t("connect.passwordHint"));
  const keyPath = input("text", t("connect.keyHint"));
  const folder = input("text", t("connect.folderHint"));
  const saveOnConnect = h("input", { type: "checkbox", checked: true });
  const saveCheck = h("label", { class: "check" }, saveOnConnect, t("connect.saveOnConnect"));
  const warning = h("p", { class: "warn", hidden: true }, t("connect.ftpWarning"));
  const note = h("span", { class: "session-note", role: "status" });
  const field = (label: string, control: HTMLElement) => h("label", { class: "field" }, label, control);
  const keyField = field(t("connect.keyFile"), keyPath);

  const list = h("div", { class: "session-list", role: "listbox", tabIndex: -1 });
  const remove = h("button", { type: "button", class: "btn small" }, t("verb.delete"));
  let selected: Session | null = null;

  const sync = () => {
    warning.hidden = protocol.value !== "ftp";
    keyField.hidden = protocol.value !== "sftp";
    remove.disabled = !selected;
    // A selected session only changes through "Save"; connecting never rewrites it.
    saveCheck.hidden = !!selected;
  };

  const read = (): SessionData => ({
    name: name.value.trim(),
    protocol: protocol.value,
    host: host.value.trim(),
    port: port.value,
    user: user.value.trim(),
    keyPath: protocol.value === "sftp" ? keyPath.value.trim() : "",
    folder: folder.value.trim(),
  });

  const render = () => {
    const sessions = listSessions();
    list.replaceChildren(
      ...(sessions.length
        ? sessions.map((s) => {
            const current = s.id === selected?.id;
            const item = h(
              "button",
              {
                type: "button",
                role: "option",
                class: current ? "session selected" : "session",
                "aria-selected": String(current),
                title: sessionUrl(s),
                onclick: () => select(s),
                ondblclick: () => {
                  select(s);
                  activate();
                },
              },
              h("span", { class: "session-name" }, s.name),
              h("span", { class: "session-url" }, sessionUrl(s)),
            );
            item.dataset.id = s.id;
            return item;
          })
        : [h("p", { class: "session-empty" }, t("connect.empty"))]),
    );
  };

  /** Fills the form with a session, or clears it for a new one. */
  const select = (session: Session | null) => {
    selected = session;
    name.value = session?.name ?? "";
    protocol.value = session?.protocol ?? "sftp";
    host.value = session?.host ?? "";
    port.value = session?.port ?? "";
    user.value = session?.user ?? "";
    keyPath.value = session?.keyPath ?? "";
    folder.value = session?.folder ?? "";
    password.value = "";
    note.textContent = "";
    // Keep the list nodes: a double click needs the clicked button to survive the first click.
    for (const item of list.querySelectorAll<HTMLElement>(".session")) {
      const current = item.dataset.id === session?.id;
      item.classList.toggle("selected", current);
      item.setAttribute("aria-selected", String(current));
    }
    sync();
  };

  const store = () => {
    if (!host.value.trim()) {
      note.textContent = t("connect.needHost");
      host.focus();
      return;
    }
    selected = saveSession(read(), selected?.id);
    name.value = selected.name;
    render();
    sync();
    note.textContent = t("connect.saved");
  };

  const discard = async () => {
    const target = selected;
    if (!target) return;
    const question = t("connect.deleteQuestion", { name: target.name });
    if (!(await confirmBox(t("connect.title"), question, t("verb.delete"), true))) return;
    deleteSession(target.id);
    select(null);
    render();
    name.focus();
  };

  const create = () => {
    select(null);
    name.focus();
  };

  protocol.addEventListener("change", sync);
  remove.addEventListener("click", () => void discard());

  const body = h(
    "div",
    { class: "connect" },
    h(
      "div",
      { class: "session-side" },
      h("span", {}, t("connect.sessions")),
      list,
      h("div", { class: "session-actions" }, h("button", { type: "button", class: "btn small", onclick: create }, t("connect.new")), remove),
    ),
    h(
      "div",
      { class: "session-form" },
      field(t("connect.name"), name),
      field(t("connect.protocol"), protocol),
      h("div", { class: "row-fields" }, field(t("connect.server"), host), field(t("connect.port"), port)),
      field(t("connect.user"), user),
      field(t("connect.password"), password),
      keyField,
      field(t("connect.folder"), folder),
      saveCheck,
      warning,
      h("div", { class: "session-actions" }, h("button", { type: "button", class: "btn", onclick: store }, t("connect.save")), note),
    ),
  );

  const dialog = modal<boolean>({
    title: t("connect.title"),
    body,
    className: "sessions",
    buttons: [
      { label: t("connect.connect"), value: true, primary: true },
      { label: t("common.cancel"), value: false },
    ],
  });

  /** Enter or double click on a session: connect at once, or ask for the password first. */
  function activate() {
    const needsPassword = protocol.value === "sftp" ? !keyPath.value : !!user.value && user.value !== "anonymous";
    if (needsPassword) password.focus();
    else dialog.close(true);
  }

  list.addEventListener("keydown", (e) => {
    const items = [...list.querySelectorAll<HTMLElement>(".session")];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const next = items[Math.max(0, Math.min(items.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)))];
      next?.focus();
      next?.click();
    } else if (e.key === "Enter") {
      (document.activeElement as HTMLElement).click();
      activate();
    } else if (e.key === "Delete" || e.key === "F8") void discard();
    else if (e.key === "F4") name.focus();
    else if (e.key === "Insert" || e.key === "F7") create();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  render();
  const first = listSessions()[0] ?? null;
  select(first);
  // The dialog focuses its primary button on open; the list (or the server field) is more useful.
  queueMicrotask(() => (list.querySelector<HTMLElement>(".session") ?? host).focus());

  if (!(await dialog.result)) return;
  const data = read();
  if (!data.host) return;

  const params: ConnectParams = {
    protocol: data.protocol,
    host: data.host,
    port: data.port ? Number(data.port) : null,
    user: data.user,
    password: password.value,
    keyPath: data.keyPath || null,
    acceptFingerprint: null,
  };
  const shouldSave = !selected && saveOnConnect.checked;
  const waiting = () =>
    modal({
      title: t("connect.connecting"),
      body: t("connect.connectingTo", { host: params.host }),
      className: "delayed",
      canClose: () => false,
    });
  let wait = waiting();
  try {
    let result = await api.connect(params);
    if (result.status === "hostKey") {
      wait.close(null);
      const message = h(
        "div",
        {},
        h("p", { class: result.changed ? "warn" : "" }, t(result.changed ? "connect.keyChanged" : "connect.keyNew")),
        h("p", { class: "mono break" }, result.fingerprint),
      );
      if (!(await confirmBox(t("connect.identity"), message, t("connect.trust"), result.changed))) return;
      wait = waiting();
      result = await api.connect({ ...params, acceptFingerprint: result.fingerprint });
    }
    wait.close(null);
    if (result.status !== "ok") return errorBox(t("connect.keyChangedAgain"));
    if (shouldSave) saveSession(data, findSession(data)?.id);
    const start = data.folder ? await api.resolve(data.folder, result.path) : null;
    open(result.path, start);
  } catch (e) {
    wait.close(null);
    await errorBox(e);
  }
}
