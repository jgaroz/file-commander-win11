/** Files from a ZIP, a server or GitHub that another program is editing as a temporary copy. */
import { api } from "./api";
import { confirmBox, errorBox, notice } from "./dialogs";
import { t } from "./i18n";

let watching = false;
let asking = false;

/** A temporary copy was opened: from now on its changes are looked for. */
export function watchCopies() {
  watching = true;
  notice(t("edits.opened"));
}

export const pendingCopies = async () => watching && (await api.changedCopies()).length > 0;

/** Offers to put back what the other program saved. */
export async function offerCopies(refresh: () => Promise<void>) {
  if (!watching || asking) return;
  asking = true;
  try {
    for (const c of await api.changedCopies()) {
      const question = t(c.conflict ? "edits.conflict" : "edits.changed", { name: c.name });
      if (!(await confirmBox(t("edits.title"), question, t("edits.save"), c.conflict))) {
        await api.ignoreCopy(c.copy);
        continue;
      }
      try {
        await api.saveCopy(c.copy);
        notice(t("edits.saved", { name: c.name }));
      } catch (e) {
        await api.ignoreCopy(c.copy);
        await errorBox(e);
      }
      await refresh();
    }
  } finally {
    asking = false;
  }
}
