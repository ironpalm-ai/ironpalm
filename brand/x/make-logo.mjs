// Draws the Iron Palm mark as clean vectors: two silver strands braided into a ring, with thorns.
//   node brand/x/make-logo.mjs  -> brand/x/logo.svg
import { writeFileSync } from "node:fs";

const C = 500, R = 292, A = 34, N = 4;           // centre, ring radius, braid amplitude, twists
const TAU = Math.PI * 2, STEPS = 1400;
const f = (n) => n.toFixed(1);
const pt = (r, t) => [C + r * Math.cos(t), C + r * Math.sin(t)];

// centre line and half-width of strand k at angle t
const rad = (k, t) => R + A * Math.sin(N * t + k * Math.PI);
const half = (k, t) => 27 + 6 * Math.cos(N * t + k * Math.PI) + 3 * Math.sin(3 * t + k); // thicker on the outside of the braid

// filled outline of strand k between t0 and t1 (tapered round ends are hidden under the other strand)
function band(k, t0, t1) {
  const n = Math.max(8, Math.round(((t1 - t0) / TAU) * STEPS)), outer = [], inner = [];
  for (let i = 0; i <= n; i++) {
    const t = t0 + ((t1 - t0) * i) / n, r = rad(k, t), h = half(k, t);
    outer.push(pt(r + h, t)); inner.push(pt(r - h, t));
  }
  const o = outer.map((p) => p.map(f).join(" ")).join("L"), i = inner.map((p) => p.map(f).join(" ")).join("L");
  return { fill: "M" + o + "L" + inner.slice().reverse().map((p) => p.map(f).join(" ")).join("L") + "Z", edges: "M" + o + "M" + i };
}
// thin highlight running along the strand
function ridge(k, t0, t1) {
  const n = Math.max(8, Math.round(((t1 - t0) / TAU) * STEPS)), ps = [];
  for (let i = 0; i <= n; i++) { const t = t0 + ((t1 - t0) * i) / n; ps.push(pt(rad(k, t) + half(k, t) * 0.35, t)); }
  return "M" + ps.map((p) => p.map(f).join(" ")).join("L");
}

// a curved thorn growing from strand k at angle t; dir +1 points outward, -1 inward; lean along the ring
function thorn(k, t, len, dir, lean) {
  const r = rad(k, t), h = half(k, t), base = r + dir * (h - 6), w = 0.05;
  const a = pt(base, t - w), b = pt(base, t + w);
  const tipR = base + dir * len, tipT = t + lean * (len / R) * 0.45;
  const tip = pt(tipR, tipT);
  const c1 = pt(base + dir * len * 0.45, t - w * 0.35 + lean * 0.012), c2 = pt(base + dir * len * 0.4, t + w * 0.55 + lean * 0.03);
  return `M${f(a[0])} ${f(a[1])}Q${f(c1[0])} ${f(c1[1])} ${f(tip[0])} ${f(tip[1])}Q${f(c2[0])} ${f(c2[1])} ${f(b[0])} ${f(b[1])}Z`;
}

// crossings are where the strands meet: N t = m*pi. Between two crossings strand k is on top if (m + k) is even.
const segs = [];
for (let m = 0; m < 2 * N; m++) segs.push([((m - 0.5) * Math.PI) / N, ((m + 0.5) * Math.PI) / N, m]);

const thorns = [];
const plan = [ // [strand, angle in turns, length, dir, lean]
  [0, 0.03, 120, 1, 1], [1, 0.08, 55, -1, -1], [1, 0.14, 85, 1, -1], [0, 0.20, 60, 1, 1],
  [0, 0.27, 110, 1, -1], [1, 0.33, 50, -1, 1], [1, 0.39, 95, 1, 1], [0, 0.46, 65, 1, -1],
  [0, 0.52, 125, 1, 1], [1, 0.58, 55, -1, -1], [1, 0.64, 90, 1, -1], [0, 0.70, 60, 1, 1],
  [0, 0.77, 105, 1, -1], [1, 0.83, 50, -1, 1], [1, 0.89, 100, 1, 1], [0, 0.95, 55, 1, -1],
];
for (const [k, turn, len, dir, lean] of plan) thorns.push({ k, d: thorn(k, turn * TAU - Math.PI / 2, len, dir, lean) });

const under = [], over = [];
for (const [t0, t1, m] of segs) for (const k of [0, 1]) ((m + k) % 2 === 0 ? over : under).push({ k, t0, t1 });
// extend each piece a little so the joins at crossings overlap cleanly
const pad = 0.012;
const piece = (s) => { const b = band(s.k, s.t0 - pad, s.t1 + pad); return `<path class="m" d="${b.fill}"/><path class="e" d="${b.edges}"/><path class="hl" d="${ridge(s.k, s.t0 - pad, s.t1 + pad)}"/>`; };

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
<defs>
  <linearGradient id="silver" gradientUnits="userSpaceOnUse" x1="180" y1="160" x2="820" y2="860">
    <stop offset="0" stop-color="#fbfcfd"/><stop offset=".22" stop-color="#c4cbd3"/><stop offset=".42" stop-color="#eef1f4"/>
    <stop offset=".6" stop-color="#8c96a1"/><stop offset=".8" stop-color="#d9dee3"/><stop offset="1" stop-color="#6f7984"/>
  </linearGradient>
  <linearGradient id="thornG" gradientUnits="userSpaceOnUse" x1="150" y1="120" x2="850" y2="900">
    <stop offset="0" stop-color="#f6f8fa"/><stop offset=".5" stop-color="#aab3bc"/><stop offset="1" stop-color="#5f6973"/>
  </linearGradient>
  <filter id="shade" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#0b1a20" flood-opacity=".55"/></filter>
</defs>
<style>.m{fill:url(#silver);stroke:none}.e{fill:none;stroke:#1f262d;stroke-width:3.5;stroke-linejoin:round}.t{fill:url(#thornG);stroke:#1f262d;stroke-width:2.5;stroke-linejoin:round}.hl{fill:none;stroke:#ffffff;stroke-opacity:.42;stroke-width:6;stroke-linecap:butt}</style>
<g filter="url(#shade)">
${thorns.filter((t) => t.k === 1).map((t) => `<path class="t" d="${t.d}"/>`).join("\n")}
${under.map(piece).join("\n")}
${thorns.filter((t) => t.k === 0).map((t) => `<path class="t" d="${t.d}"/>`).join("\n")}
${over.map(piece).join("\n")}
</g>
</svg>
`;
writeFileSync(new URL("./logo.svg", import.meta.url), svg);
console.log("wrote brand/x/logo.svg", svg.length, "bytes");
