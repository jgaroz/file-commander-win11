/** Connecting the GitHub drive. The token goes straight to the engine, which keeps it in Windows. */
import { api } from "./api";
import { alertBox, confirmBox, errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { h } from "./util";

/** Asks for a token until one works or the user gives up. */
async function askToken(): Promise<boolean> {
  const token = h("input", { type: "password", spellcheck: false, autocomplete: "off", "data-autofocus": true });
  const dialog = modal<boolean>({
    title: t("github.connectTitle"),
    body: h(
      "div",
      { class: "github-connect" },
      h("p", {}, t("github.explain")),
      h("label", { class: "field" }, t("github.token"), token),
      h("p", {}, t("github.howTo")),
      h("p", { class: "mono break" }, "https://github.com/settings/tokens"),
      h("p", {}, t("github.stored")),
    ),
    buttons: [
      { label: t("connect.connect"), value: true, primary: true },
      { label: t("common.cancel"), value: false },
    ],
  });
  if (!(await dialog.result) || !token.value.trim()) return false;
  const wait = modal({
    title: t("connect.connecting"),
    body: t("connect.connectingTo", { host: "GitHub" }),
    className: "delayed",
    canClose: () => false,
  });
  try {
    await api.githubConnect(token.value.trim());
    wait.close(null);
    return true;
  } catch (e) {
    wait.close(null);
    await errorBox(e);
    return askToken();
  }
}

/** `true` when the GitHub drive can be opened. */
export async function githubSession(): Promise<boolean> {
  try {
    if (await api.githubStatus()) return true;
  } catch (e) {
    // A saved token that no longer works, or no network: allow entering another.
    await errorBox(e);
  }
  return askToken();
}

/** Forgets the token after confirming. Returns `true` if it was forgotten. */
export async function githubForget(): Promise<boolean> {
  if (!(await confirmBox(t("panel.disconnect"), t("github.forget"), t("panel.disconnect"), true))) return false;
  await api.githubDisconnect();
  return true;
}

/** Repositories are never deleted, moved or renamed from the application. */
export const githubProtected = () => alertBox("GitHub", t("github.reposProtected"));
