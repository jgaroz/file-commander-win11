/** Line by line comparison of two texts. No imports at run time: it is tested on its own. */

export interface Pair {
  /** Line numbers from 0, or `null` where the other side has something extra. */
  left: number | null;
  right: number | null;
  same: boolean;
}

/** Beyond this many changes the middle part is shown as entirely different. */
const MAX_CHANGES = 3000;

/** Myers' algorithm: the shortest list of removed and added lines. */
function shortest(a: string[], b: string[]): [number, number][] | null {
  const size = a.length + b.length;
  const limit = Math.min(size, MAX_CHANGES);
  // Furthest line of `a` reached on each diagonal; one copy is kept per step.
  let reach = new Int32Array(2 * limit + 3);
  const middle = limit + 1;
  const steps: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    steps.push(reach.slice(middle - d - 1, middle + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && reach[middle + k - 1] < reach[middle + k + 1]);
      let x = down ? reach[middle + k + 1] : reach[middle + k - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++;
        y++;
      }
      reach[middle + k] = x;
      if (x >= a.length && y >= b.length) return walkBack(steps, a.length, b.length);
    }
  }
  return null;
}

/** Pairs of equal lines, from the first to the last. */
function walkBack(steps: Int32Array[], x: number, y: number): [number, number][] {
  const equal: [number, number][] = [];
  for (let d = steps.length - 1; d >= 0; d--) {
    const at = (k: number) => steps[d][k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const from = down ? k + 1 : k - 1;
    const startX = d ? at(from) : 0;
    const startY = d ? startX - from : 0;
    while (x > startX && y > startY) equal.push([--x, --y]);
    x = startX;
    y = startY;
  }
  return equal.reverse();
}

export function compareLines(a: string[], b: string[]): Pair[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const equal = shortest(a.slice(head, a.length - tail), b.slice(head, b.length - tail)) ?? [];
  const out: Pair[] = [];
  for (let i = 0; i < head; i++) out.push({ left: i, right: i, same: true });
  let [x, y] = [head, head];
  /** Removed and added lines share rows, so that a changed line faces its new version. */
  const gap = (toX: number, toY: number) => {
    while (x < toX || y < toY) out.push({ left: x < toX ? x++ : null, right: y < toY ? y++ : null, same: false });
  };
  for (const [i, j] of equal) {
    gap(head + i, head + j);
    out.push({ left: x++, right: y++, same: true });
  }
  gap(a.length - tail, b.length - tail);
  while (x < a.length) out.push({ left: x++, right: y++, same: true });
  return out;
}

/** Rows where each block of differences starts. */
export function blocks(pairs: Pair[]): number[] {
  return pairs.flatMap((p, i) => (!p.same && (i === 0 || pairs[i - 1].same) ? [i] : []));
}
