/**
 * Нейро-ядро: узлы-нейроны на орбитах, связи с бегущими импульсами,
 * пульсирующее ядро, звуковые кольца при ответе. Чувствительно к состояниям.
 */
import { onStateChange, type CoreState } from "./core";

interface Node {
  orbit: number;      // 0 внутренняя, 1 средняя, 2 внешняя
  angle: number;      // базовый угол на орбите
  wobble: number;     // фаза дрожания
  speed: number;      // скорость по орбите (рад/с)
}

interface Link {
  a: number;
  b: number;
}

interface Pulse {
  link: number;
  t: number;          // 0..1 вдоль связи
  speed: number;
}

interface Ring {
  r: number;
  alpha: number;
}

const ORBIT_SPEED = [0.05, -0.035, 0.02]; // рад/с, разные направления
const NODE_COUNTS = [7, 13, 20];

// Параметры, зависящие от состояния
interface Mood {
  color: [number, number, number];
  pulseRate: number;    // импульсов в секунду
  pulseSpeed: number;
  jitter: number;       // дрожание узлов
  breathe: number;      // амплитуда пульса ядра
  rings: number;        // колец/с (при ответе)
  glow: number;
}

const MOODS: Record<CoreState, Mood> = {
  idle:      { color: hex(0x37c6ff), pulseRate: 3,  pulseSpeed: 0.35, jitter: 0.5, breathe: 0.05, rings: 0,   glow: 14 },
  listening: { color: hex(0xff8a3d), pulseRate: 8,  pulseSpeed: 0.55, jitter: 1.2, breathe: 0.10, rings: 0.6, glow: 20 },
  thinking:  { color: hex(0xffd23f), pulseRate: 16, pulseSpeed: 0.85, jitter: 2.0, breathe: 0.14, rings: 0,   glow: 26 },
  speaking:  { color: hex(0x3ddc97), pulseRate: 5,  pulseSpeed: 0.5,  jitter: 0.8, breathe: 0.10, rings: 1.6, glow: 22 },
  searching: { color: hex(0xc77dff), pulseRate: 12, pulseSpeed: 0.7,  jitter: 1.5, breathe: 0.12, rings: 1.0, glow: 24 },
  error:     { color: hex(0xff5470), pulseRate: 2,  pulseSpeed: 0.3,  jitter: 3.0, breathe: 0.02, rings: 0,   glow: 30 },
};

function hex(h: number): [number, number, number] {
  return [(h >> 16) & 0xff, (h >> 8) & 0xff, h & 0xff];
}

let nodes: Node[] = [];
let links: Link[] = [];
let pulses: Pulse[] = [];
let rings: Ring[] = [];
let curColor: [number, number, number] = MOODS.idle.color;
let mood: Mood = MOODS.idle;
let pulseDebt = 0;
let ringDebt = 0;
let lastTs = 0;
let shakeUntil = 0;

function buildNetwork(): void {
  nodes = [];
  links = [];
  // узлы по орбитам
  for (let orbit = 0; orbit < 3; orbit++) {
    for (let i = 0; i < NODE_COUNTS[orbit]; i++) {
      nodes.push({
        orbit,
        angle: (i / NODE_COUNTS[orbit]) * Math.PI * 2 + orbit * 0.5 + (Math.random() - 0.5) * 0.25,
        wobble: Math.random() * Math.PI * 2,
        speed: 0.6 + Math.random() * 0.8,
      });
    }
  }
  const byOrbit = [0, NODE_COUNTS[0], NODE_COUNTS[0] + NODE_COUNTS[1]];
  // соседние узлы на каждой орбите
  for (let orbit = 0; orbit < 3; orbit++) {
    const start = byOrbit[orbit];
    const count = NODE_COUNTS[orbit];
    for (let i = 0; i < count; i++) {
      links.push({ a: start + i, b: start + ((i + 1) % count) });
    }
  }
  // спицы: внутренняя→средняя, средняя→внешняя (каждый второй узел)
  for (let i = 0; i < NODE_COUNTS[0]; i++) {
    links.push({ a: i, b: byOrbit[1] + Math.floor((i / NODE_COUNTS[0]) * NODE_COUNTS[1]) });
  }
  for (let i = 0; i < NODE_COUNTS[1]; i += 2) {
    links.push({ a: byOrbit[1] + i, b: byOrbit[2] + Math.floor((i / NODE_COUNTS[1]) * NODE_COUNTS[2]) });
  }
  // дальние связи для «сплетения»
  let seeded = 42;
  const rnd = () => {
    seeded = (seeded * 16807) % 2147483647;
    return seeded / 2147483647;
  };
  for (let i = 0; i < 14; i++) {
    const a = Math.floor(rnd() * nodes.length);
    const b = Math.floor(rnd() * nodes.length);
    if (a !== b && Math.abs(nodes[a].angle - nodes[b].angle) > 0.8) {
      links.push({ a, b });
    }
  }
}

interface Point {
  x: number;
  y: number;
}

function nodePos(n: Node, cx: number, cy: number, R: number, t: number, jitter: number): Point {
  const orbitR = [0.42, 0.66, 0.9][n.orbit] * R;
  const angle = n.angle + ORBIT_SPEED[n.orbit] * t * n.speed;
  const wobble = Math.sin(t * 2.2 + n.wobble) * jitter * 4;
  return {
    x: cx + Math.cos(angle) * (orbitR + wobble),
    y: cy + Math.sin(angle) * (orbitR + wobble),
  };
}

export function initNeural(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  buildNetwork();
  onStateChange((s, color) => {
    mood = MOODS[s];
    if (s === "error") shakeUntil = performance.now() + 450;
    void color; // переход цвета делаем плавным через curColor
  });

  // размеры кэшируем: раньше getBoundingClientRect() звался каждый кадр
  let viewW = 0;
  let viewH = 0;
  const resize = (): void => {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    viewW = rect.width;
    viewH = rect.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  new ResizeObserver(resize).observe(canvas);
  resize();

  const rgba = (c: [number, number, number], a: number): string =>
    `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

  requestAnimationFrame(function frame(ts) {
    requestAnimationFrame(frame);
    // скрытое/свёрнутое окно не рисуем: анимация всё равно не видна
    if (document.hidden) {
      lastTs = ts;
      return;
    }
    const dt = Math.min(0.05, (ts - lastTs) / 1000 || 0.016);
    lastTs = ts;
    const t = ts / 1000;

    // плавный переход цвета
    for (let i = 0; i < 3; i++) {
      curColor[i] += (mood.color[i] - curColor[i]) * Math.min(1, dt * 4);
    }

    const W = viewW;
    const H = viewH;
    const cx = W / 2;
    const cy = H / 2 * 0.92;
    const R = Math.min(W, H) * 0.44;

    const shaking = ts < shakeUntil;
    const sx = shaking ? (Math.random() - 0.5) * 6 : 0;
    const sy = shaking ? (Math.random() - 0.5) * 6 : 0;

    ctx.clearRect(0, 0, W, H);

    const pos = nodes.map((n) => nodePos(n, cx + sx, cy + sy, R, t, mood.jitter));

    // ── связи ──
    ctx.lineWidth = 1;
    for (const l of links) {
      const a = pos[l.a];
      const b = pos[l.b];
      const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      grad.addColorStop(0, rgba(curColor, 0.05));
      grad.addColorStop(0.5, rgba(curColor, 0.16));
      grad.addColorStop(1, rgba(curColor, 0.05));
      ctx.strokeStyle = grad;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // ── бегущие импульсы ──
    pulseDebt += mood.pulseRate * dt;
    while (pulseDebt >= 1 && links.length > 0) {
      pulseDebt -= 1;
      pulses.push({
        link: Math.floor(Math.random() * links.length),
        t: 0,
        speed: mood.pulseSpeed * (0.7 + Math.random() * 0.6),
      });
    }
    if (pulses.length > 60) pulses.splice(0, pulses.length - 60);
    pulses = pulses.filter((p) => p.t <= 1);
    for (const p of pulses) {
      p.t += p.speed * dt;
      const l = links[p.link];
      if (!l) continue;
      const a = pos[l.a];
      const b = pos[l.b];
      const x = a.x + (b.x - a.x) * p.t;
      const y = a.y + (b.y - a.y) * p.t;
      ctx.fillStyle = rgba(curColor, 0.9);
      ctx.beginPath();
      ctx.arc(x, y, 1.8, 0, Math.PI * 2);
      ctx.fill();
      // хвост
      const tx = a.x + (b.x - a.x) * Math.max(0, p.t - 0.06);
      const ty = a.y + (b.y - a.y) * Math.max(0, p.t - 0.06);
      const tail = ctx.createLinearGradient(tx, ty, x, y);
      tail.addColorStop(0, rgba(curColor, 0));
      tail.addColorStop(1, rgba(curColor, 0.5));
      ctx.strokeStyle = tail;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    // ── звуковые кольца (ответ) ──
    ringDebt += mood.rings * dt;
    while (ringDebt >= 1) {
      ringDebt -= 1;
      rings.push({ r: R * 0.24, alpha: 0.5 });
    }
    rings = rings.filter((r) => r.alpha > 0.01);
    for (const r of rings) {
      r.r += 120 * dt;
      r.alpha *= 1 - 1.6 * dt;
      ctx.strokeStyle = rgba(curColor, r.alpha);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx + sx, cy + sy, r.r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // ── узлы ──
    nodes.forEach((n, i) => {
      const p = pos[i];
      const pulse = 0.5 + 0.5 * Math.sin(t * 2 + n.wobble);
      const radius = 1.5 + pulse * 1.5;
      ctx.fillStyle = rgba(curColor, 0.35 + pulse * 0.4);
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fill();
    });

    // ── ядро ──
    const breathe = 1 + Math.sin(t * 1.9) * mood.breathe;
    const coreR = R * 0.2 * breathe;
    const glow = ctx.createRadialGradient(cx + sx, cy + sy, 0, cx + sx, cy + sy, coreR * 2.4);
    glow.addColorStop(0, rgba(curColor, 0.55));
    glow.addColorStop(0.35, rgba(curColor, 0.18));
    glow.addColorStop(1, rgba(curColor, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx + sx, cy + sy, coreR * 2.4, 0, Math.PI * 2);
    ctx.fill();

    const core = ctx.createRadialGradient(cx + sx - coreR * 0.3, cy + sy - coreR * 0.35, 0, cx + sx, cy + sy, coreR);
    core.addColorStop(0, "rgba(255,255,255,0.95)");
    core.addColorStop(0.4, rgba(curColor, 0.85));
    core.addColorStop(1, rgba(curColor, 0.25));
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx + sx, cy + sy, coreR, 0, Math.PI * 2);
    ctx.fill();

    // вращающиеся дуги-орбиты вокруг ядра
    for (let k = 0; k < 2; k++) {
      const rr = coreR * (1.45 + k * 0.4);
      const a0 = t * (0.7 + k * 0.5) * (k % 2 ? -1 : 1);
      ctx.strokeStyle = rgba(curColor, 0.5 - k * 0.18);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx + sx, cy + sy, rr, a0, a0 + Math.PI * (0.6 + k * 0.25));
      ctx.stroke();
    }
  });
}
