/** What a synchronization does with each difference. No imports at run time: it is tested on its own. */
import type { Difference, SyncAction } from "./api";

export type Mode = "both" | "toRight" | "toLeft";
export type Choice = "skip" | "toRight" | "toLeft" | "deleteLeft" | "deleteRight";

/** The choices that make sense for a difference, starting with the safest. */
export function choices(d: Difference): Choice[] {
  switch (d.state) {
    case "leftOnly":
      return ["skip", "toRight", "deleteLeft"];
    case "rightOnly":
      return ["skip", "toLeft", "deleteRight"];
    case "newerLeft":
    case "newerRight":
    case "different":
      return ["skip", "toRight", "toLeft"];
    default:
      return ["skip"];
  }
}

/**
 * What is proposed for a difference. Without `mirror` nothing is deleted and a newer
 * file is never replaced by an older one; with it, the destination ends up identical.
 */
export function propose(d: Difference, mode: Mode, mirror: boolean): Choice {
  if (choices(d).length === 1) return "skip";
  if (mode === "both") {
    if (d.state === "leftOnly" || d.state === "newerLeft") return "toRight";
    if (d.state === "rightOnly" || d.state === "newerRight") return "toLeft";
    return "skip";
  }
  const right = mode === "toRight";
  if (d.state === (right ? "rightOnly" : "leftOnly")) return mirror ? (right ? "deleteRight" : "deleteLeft") : "skip";
  if (d.state === (right ? "newerRight" : "newerLeft") && !mirror) return "skip";
  return right ? "toRight" : "toLeft";
}

/** `permanent` tells whether each side lacks a Recycle Bin. */
export function toAction(d: Difference, choice: Choice, permanent: { left: boolean; right: boolean }): SyncAction | null {
  const seen = (e: { size: number; modified: number } | null) => e && { size: e.size, modified: e.modified };
  const copy = (from: Difference["left"], dir: string, target: Difference["left"]): SyncAction | null =>
    from && { op: "copy", source: from.path, dir, name: target?.name ?? from.name, target: seen(target) };
  const erase = (e: Difference["left"], forever: boolean): SyncAction | null =>
    e && { op: "delete", path: e.path, seen: seen(e)!, permanent: forever };
  switch (choice) {
    case "toRight":
      return copy(d.left, d.rightDir, d.right);
    case "toLeft":
      return copy(d.right, d.leftDir, d.left);
    case "deleteLeft":
      return erase(d.left, permanent.left);
    case "deleteRight":
      return erase(d.right, permanent.right);
    default:
      return null;
  }
}
