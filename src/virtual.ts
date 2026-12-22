/** A list with a cursor that only creates the rows on screen: it may hold many thousands. */
import { h } from "./util";

const HEIGHT = 24;

export class VirtualList {
  readonly element: HTMLElement;
  cursor = 0;
  private count = 0;
  private spacer = h("div", { class: "spacer" });

  constructor(
    private row: (i: number) => HTMLElement,
    className = "",
    private changed: () => void = () => {},
  ) {
    this.element = h("div", { class: `virtual ${className}`, tabIndex: 0 }, this.spacer);
    this.element.addEventListener("scroll", () => this.draw());
    this.element.addEventListener("pointerdown", (e) => {
      const hit = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
      if (hit) this.select(Number(hit.dataset.index));
    });
    this.element.addEventListener("keydown", (e) => {
      const page = Math.max(1, Math.floor(this.element.clientHeight / HEIGHT) - 1);
      const moves: Record<string, number> = {
        ArrowUp: this.cursor - 1,
        ArrowDown: this.cursor + 1,
        PageUp: this.cursor - page,
        PageDown: this.cursor + page,
        Home: 0,
        End: this.count - 1,
      };
      if (!(e.key in moves) || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      this.select(moves[e.key]);
    });
    new ResizeObserver(() => this.draw()).observe(this.element);
  }

  /** Changes how many rows there are. The cursor stays where it was if it can. */
  resize(count: number) {
    this.count = count;
    this.select(this.cursor);
  }

  select(i: number, center = false) {
    this.cursor = Math.max(0, Math.min(i, this.count - 1));
    const top = this.cursor * HEIGHT;
    const view = this.element.clientHeight;
    this.spacer.style.height = `${this.count * HEIGHT}px`;
    if (center) this.element.scrollTop = top - view / 2;
    else if (top < this.element.scrollTop) this.element.scrollTop = top;
    else if (view && top + HEIGHT > this.element.scrollTop + view) this.element.scrollTop = top + HEIGHT - view;
    this.draw();
    this.changed();
  }

  draw() {
    this.spacer.style.height = `${this.count * HEIGHT}px`;
    const first = Math.max(0, Math.floor(this.element.scrollTop / HEIGHT) - 5);
    const last = Math.min(this.count, first + Math.ceil((this.element.clientHeight || 600) / HEIGHT) + 12);
    const nodes: HTMLElement[] = [];
    for (let i = first; i < last; i++) {
      const row = this.row(i);
      row.dataset.index = String(i);
      row.style.top = `${i * HEIGHT}px`;
      row.classList.add("vrow");
      row.classList.toggle("cursor", i === this.cursor);
      nodes.push(row);
    }
    this.spacer.replaceChildren(...nodes);
  }
}
