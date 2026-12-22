/** Properties of the selection (Alt+Enter): sizes, dates, attributes and checksums. */
import { api, nextId, type Entry, type Measure } from "./api";
import { errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { formatDate, formatSize, h, itemCount } from "./util";

/** Returns whether something was changed. */
export async function properties(entries: Entry[]): Promise<boolean> {
  const one = entries.length === 1 ? entries[0] : null;
  const jobs = new Set<number>();
  const cancellable = async <T>(run: (id: number) => Promise<T>): Promise<T> => {
    const id = nextId();
    jobs.add(id);
    try {
      return await run(id);
    } finally {
      jobs.delete(id);
    }
  };

  const rows = h("table", { class: "keys details" });
  const row = (label: string, value: Node | string) => {
    const cell = h("td", { class: "break" }, value);
    rows.append(h("tr", {}, h("th", {}, label), cell));
    return cell;
  };
  const readonly = h("input", { type: "checkbox" });
  const hidden = h("input", { type: "checkbox" });
  let canChange = false;

  if (one) {
    let details;
    try {
      details = await api.details(one.path);
    } catch (e) {
      await errorBox(e);
      return false;
    }
    row(t("search.name"), one.name);
    row(t("props.location"), await api.describe(one.path));
    if (details.target) row(t("props.leadsTo"), details.target);
    if (details.created) row(t("props.created"), formatDate(details.created));
    if (one.modified) row(t("panel.modified"), formatDate(one.modified));
    if (details.accessed) row(t("props.accessed"), formatDate(details.accessed));
    canChange = details.canChange;
    readonly.checked = details.entry.readonly;
    hidden.checked = details.entry.hidden;
    if (canChange) {
      row(
        t("props.attributes"),
        h(
          "div",
          { class: "row-fields" },
          h("label", { class: "check" }, readonly, t("props.readonly")),
          h("label", { class: "check" }, hidden, t("props.hidden")),
        ),
      );
    }
    if (one.offline) row("OneDrive", t("quick.offline"));
  } else {
    row(t("props.selected"), itemCount(entries.length));
  }

  const size = row(t("panel.size"), t("props.measuring"));
  const exact = (bytes: number) => `${formatSize(bytes)} (${t("props.bytes", { n: bytes.toLocaleString() })})`;
  void (async () => {
    const total: Measure = { size: 0, files: 0, dirs: 0 };
    for (const e of entries) {
      if (!e.isDir) {
        total.size += e.size;
        total.files++;
        continue;
      }
      const inner = await cancellable((id) => api.measure(id, e.path));
      if (!inner) return;
      total.size += inner.size;
      total.files += inner.files;
      total.dirs += inner.dirs + (one ? 0 : 1);
      size.textContent = `${exact(total.size)}…`;
    }
    size.textContent = exact(total.size);
    if (!one || one.isDir) row(t("props.contains"), t("props.count", { files: total.files, dirs: total.dirs }));
  })().catch((e) => (size.textContent = String(e)));

  const body = h("div", {}, rows);
  if (one && !one.isDir) {
    const expected = h("input", { type: "text", class: "mono", spellcheck: false, placeholder: t("props.expectedHint") });
    const verdict = h("span", { class: "strong", role: "status" });
    const sums = h("table", { class: "keys mono" });
    let known: string[] = [];
    const compare = () => {
      const wanted = expected.value.trim().toLowerCase();
      const ok = known.includes(wanted);
      verdict.textContent = wanted && known.length ? t(ok ? "props.matches" : "props.differs") : "";
      verdict.className = ok ? "strong good" : "strong warn";
    };
    expected.addEventListener("input", compare);
    const calculate = h(
      "button",
      {
        type: "button",
        class: "btn",
        onclick: async () => {
          calculate.disabled = true;
          calculate.textContent = t("props.calculating");
          try {
            const c = await cancellable((id) => api.checksums(id, one.path));
            known = [c.md5, c.sha1, c.sha256];
            sums.replaceChildren(
              ...(["MD5", "SHA-1", "SHA-256"] as const).map((name, i) => h("tr", {}, h("th", {}, name), h("td", { class: "mono break" }, known[i]))),
            );
            calculate.hidden = true;
            compare();
          } catch (e) {
            calculate.disabled = false;
            calculate.textContent = t("props.checksums");
            if (m.element.isConnected) await errorBox(e);
          }
        },
      },
      t("props.checksums"),
    );
    body.append(calculate, sums, h("label", { class: "field" }, t("props.expected"), expected), verdict);
  }

  const before = [readonly.checked, hidden.checked];
  const m = modal<boolean>({
    title: t("props.title"),
    body,
    className: "properties",
    buttons: canChange
      ? [
          { label: t("common.ok"), value: true, primary: true },
          { label: t("common.cancel"), value: false },
        ]
      : [{ label: t("common.ok"), value: false, primary: true }],
  });
  const accepted = await m.result;
  for (const id of jobs) void api.cancelJob(id);
  if (!accepted || !one || (readonly.checked === before[0] && hidden.checked === before[1])) return false;
  try {
    await api.setAttributes(one.path, readonly.checked, hidden.checked);
  } catch (e) {
    await errorBox(e);
  }
  return true;
}
