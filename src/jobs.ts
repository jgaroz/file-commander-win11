/** Copies, moves and deletions: progress, conflicts and work in the background. */
import { listen } from "@tauri-apps/api/event";
import { api, nextId, type Conflict, type ConflictAction, type JobDone, type JobRequest, type Progress } from "./api";
import { alertBox, errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { formatDate, formatDuration, formatSize, h, itemCount } from "./util";

interface Running {
  progress: (p: Progress) => void;
  conflict: (c: Conflict) => void;
  done: (d: JobDone) => void;
}

const running = new Map<number, Running>();

/** Operations sent to the background, shown above the command line. */
export const jobTray = h("div", { class: "jobs", role: "status" });

export const jobsRunning = () => running.size > 0;

export async function initJobs() {
  await listen<Progress>("job-progress", (e) => running.get(e.payload.id)?.progress(e.payload));
  await listen<Conflict>("job-conflict", (e) => running.get(e.payload.id)?.conflict(e.payload));
  await listen<JobDone>("job-done", (e) => running.get(e.payload.id)?.done(e.payload));
}

async function askConflict(c: Conflict) {
  const all = h("input", { type: "checkbox" });
  const describe = (label: string, size: number, modified: number) =>
    h("tr", {}, h("th", {}, label), h("td", {}, formatSize(size)), h("td", {}, formatDate(modified)));
  const body = h(
    "div",
    {},
    h("p", { class: "break" }, t("job.exists")),
    h("p", { class: "break strong" }, c.name),
    h(
      "table",
      { class: "compare-table" },
      describe(t("job.source"), c.sourceSize, c.sourceModified),
      describe(t("job.destination"), c.destSize, c.destModified),
    ),
    h("label", { class: "check" }, all, t("job.applyToAll")),
  );
  const action = await modal<ConflictAction>({
    title: t("job.existsTitle"),
    body,
    buttons: [
      { label: t("job.overwrite"), value: "overwrite" },
      { label: t("job.ifNewer"), value: "newer" },
      { label: t("job.keepBoth"), value: "rename" },
      { label: t("job.skip"), value: "skip", primary: true },
      { label: t("job.cancelAll"), value: "cancel" },
    ],
  }).result;
  await api.answerConflict(c.id, action ?? "cancel", all.checked);
}

/** Speed over the last few seconds, which follows changes better than the average. */
function speedometer() {
  let samples: [number, number][] = [];
  return (bytes: number) => {
    const now = performance.now();
    // A new phase starts counting again.
    if (samples.length && bytes < samples[samples.length - 1][1]) samples = [];
    samples.push([now, bytes]);
    while (samples.length > 2 && now - samples[0][0] > 4000) samples.shift();
    const [time, start] = samples[0];
    return now - time > 800 ? ((bytes - start) * 1000) / (now - time) : 0;
  };
}

function describeProgress(p: Progress, speed: number) {
  const files = p.totalFiles ? t("job.files", { done: p.doneFiles, total: p.totalFiles }) : itemCount(p.doneFiles);
  const parts = p.phase === "extracting" ? [] : [files];
  if (p.totalBytes) parts.push(t("job.bytes", { done: formatSize(p.doneBytes), total: formatSize(p.totalBytes) }));
  if (speed > 0 && p.totalBytes) {
    parts.push(`${formatSize(Math.round(speed))}/s`);
    const left = (p.totalBytes - p.doneBytes) / speed;
    if (left > 1) parts.push(t("job.left", { time: formatDuration(left) }));
  }
  return parts.join(" · ") || " ";
}

/** Starts an operation and shows its progress. Resolves when the operation ends. */
export async function runJob(request: JobRequest): Promise<JobDone> {
  const id = nextId();
  const title = t(`verb.${request.op}`);
  const phase = h("div", { class: "strong" }, t("job.preparing"));
  const current = h("div", { class: "current" }, " ");
  const bar = h("div", { class: "bar" });
  const detail = h("div", { class: "detail" }, " ");
  const stopping = () => {
    for (const b of [cancel, trayCancel]) b.disabled = true;
    cancel.textContent = t("job.cancelling");
    void api.cancelJob(id);
  };
  const cancel = h("button", { class: "btn", "data-autofocus": true, onclick: stopping }, t("common.cancel"));
  const background = h("button", { class: "btn", onclick: () => hide() }, t("job.background"));
  const view = modal({
    title,
    body: h("div", { class: "progress" }, phase, current, h("div", { class: "track" }, bar), detail),
    className: "delayed",
    // The dialog closes once the operation confirms it stopped.
    canClose: () => {
      stopping();
      return false;
    },
  });
  view.element.append(h("div", { class: "modal-buttons" }, background, cancel));

  const trayBar = h("div", { class: "bar" });
  const trayText = h("span", { class: "job-text" });
  const trayCancel = h("button", { class: "btn small", title: t("common.cancel"), onclick: stopping }, "✕");
  const row = h("div", { class: "job" }, h("span", { class: "strong" }, title), h("div", { class: "track" }, trayBar), trayText, trayCancel);
  const hide = () => {
    jobTray.append(row);
    view.close(null);
  };

  const speed = speedometer();
  const finished = new Promise<JobDone>((resolve) => {
    running.set(id, {
      progress: (p) => {
        phase.textContent = t(`job.${p.phase}`);
        current.textContent = p.current || " ";
        const ratio = p.totalBytes ? p.doneBytes / p.totalBytes : p.totalFiles ? p.doneFiles / p.totalFiles : 0;
        const width = `${Math.min(100, ratio * 100)}%`;
        const unknown = p.phase === "extracting";
        for (const b of [bar, trayBar]) {
          b.classList.toggle("unknown", unknown);
          b.style.width = unknown ? "" : width;
        }
        detail.textContent = describeProgress(p, speed(p.doneBytes));
        trayText.textContent = [p.current, detail.textContent.trim()].filter(Boolean).join(" — ");
      },
      conflict: (c) => void askConflict(c),
      done: resolve,
    });
  });

  const end = () => {
    running.delete(id);
    row.remove();
    view.close(null);
  };
  try {
    await api.startJob(id, request);
  } catch (e) {
    end();
    await errorBox(e);
    return { id, errors: [String(e)], cancelled: false };
  }
  const result = await finished;
  end();
  if (result.errors.length) {
    const list = h("ul", { class: "errors" }, ...result.errors.slice(0, 200).map((m) => h("li", {}, m)));
    await alertBox(`${title}: ${t("job.problems", { n: result.errors.length })}`, list);
  }
  return result;
}
