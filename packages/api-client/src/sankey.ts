import type { SankeyNode, SankeyResponse } from "./types";

export interface SankeyBand extends SankeyNode {
  x: number;
  y: number;
  height: number;
  path: string;
  grouped?: boolean;
}

type Options = {
  width?: number;
  height?: number;
  gap?: number;
  barWidth?: number;
  limit?: number;
};

const cents = (value: number) => Math.round(value * 100);
const sum = (nodes: SankeyNode[]) => nodes.reduce((a, n) => a + cents(n.value), 0);

// One hub joins both sides. Space is reserved for the balancing band even
// when many individually small categories share the final ordinary band.
function side(nodes: SankeyNode[], kind: "income" | "spending", limit: number) {
  const balance = nodes.filter(n => n.kind === (kind === "income" ? "deficit" : "surplus"));
  const rows = nodes.filter(n => n.kind === kind).sort((a, b) => b.value - a.value);
  const slots = limit - balance.length;
  const result: (SankeyNode & { grouped?: boolean })[] = rows.slice(0, slots);
  if (rows.length > slots) {
    result[slots - 1] = {
      id: "group:" + kind,
      kind,
      label: "Other " + kind,
      value: sum(rows.slice(slots - 1)) / 100,
      grouped: true,
    };
  }
  return result.concat(balance);
}

export function sankeyLayout(data: SankeyResponse, options: Options = {}) {
  const { width = 600, height = 300, barWidth = 8 } = options;
  const limit = Math.max(2, Math.floor(options.limit ?? 6));
  const left = side(data.nodes, "income", limit);
  const right = side(data.nodes, "spending", limit);
  const total = sum(left);
  if (total !== sum(right) || total !== Math.max(cents(data.income_total), cents(data.spending_total))) {
    throw new Error("Cash flow totals are inconsistent.");
  }
  const count = Math.max(1, left.length, right.length);
  const gap = Math.min(options.gap ?? 16, height / count / 2);
  const scale = total ? (height - (count - 1) * gap) / total : 0;
  const hub = { x: (width - barWidth) / 2, y: (height - total * scale) / 2, height: total * scale };

  function bands(rows: typeof left, incoming: boolean): SankeyBand[] {
    const x = incoming ? 0 : width - barWidth;
    const start = incoming ? barWidth : x;
    const end = incoming ? hub.x : hub.x + barWidth;
    const mid = (start + end) / 2;
    let offset = 0;
    return rows.map((row, index) => {
      const h = cents(row.value) * scale;
      const join = hub.y + offset * scale;
      const y = join + (index - (rows.length - 1) / 2) * gap;
      offset += cents(row.value);
      const path = [
        "M", start, y, "C", mid, y, mid, join, end, join,
        "V", join + h, "C", mid, join + h, mid, y + h, start, y + h, "Z",
      ].join(" ");
      return { ...row, x, y, height: h, path };
    });
  }
  return { width, height, barWidth, hub, left: bands(left, true), right: bands(right, false) };
}
