import { byId } from './dom.ts';
import { type Playback, timeline } from './playback.ts';

/** A whole query plays in about this long, however many events it has. */
const TARGET_MS = 9000;
/** Short queries would be over too soon at that rate, so no event is on screen longer. */
const MAX_EVENT_MS = 550;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Play, pause, step and scrub. Owns the position; everything else follows `onChange`. */
export class Transport {
  private readonly play = byId<HTMLButtonElement>('play');
  private readonly back = byId<HTMLButtonElement>('back');
  private readonly forward = byId<HTMLButtonElement>('forward');
  private readonly scrub = byId<HTMLInputElement>('scrub');
  private readonly speed = byId<HTMLSelectElement>('speed');
  private readonly canvas = byId<HTMLCanvasElement>('timeline');
  private readonly onChange: () => void;
  private playback: Playback | null = null;
  private frame = 0;
  /** Fractional position, so that slow playback does not round down to a standstill. */
  private exact = 0;

  constructor(onChange: () => void) {
    this.onChange = onChange;
    this.play.addEventListener('click', () => (this.frame ? this.pause() : this.start()));
    this.back.addEventListener('click', () => this.step(-1));
    this.forward.addEventListener('click', () => this.step(1));
    this.scrub.addEventListener('input', () => {
      this.pause();
      this.go(Number(this.scrub.value));
    });
    this.scrub.addEventListener('keydown', (e) => {
      if (e.key !== ' ') return;
      e.preventDefault();
      this.play.click();
    });
    const observer = new ResizeObserver(() => this.draw());
    observer.observe(this.canvas);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.draw());
    new MutationObserver(() => this.draw()).observe(document.documentElement, {
      attributeFilter: ['data-theme'],
    });
  }

  load(playback: Playback | null): void {
    this.pause();
    this.playback = playback;
    const length = playback?.length ?? 0;
    this.scrub.max = String(length);
    for (const el of [this.play, this.back, this.forward, this.scrub]) el.disabled = length === 0;
    if (!playback) {
      this.draw();
      this.onChange();
    } else if (reducedMotion.matches) {
      this.go(length);
    } else {
      this.go(0);
      this.start();
    }
  }

  private start(): void {
    const p = this.playback;
    if (!p) return;
    if (p.at === p.length) this.go(0);
    const perEvent = Math.min(TARGET_MS / p.length, MAX_EVENT_MS);
    let last = performance.now();
    const tick = (now: number) => {
      const speed = Number(this.speed.value);
      this.exact += ((now - last) / perEvent) * speed;
      last = now;
      if (Math.floor(this.exact) !== p.at) this.show(Math.floor(this.exact));
      if (p.at >= p.length) this.pause();
      else this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
    this.play.textContent = 'Pause';
  }

  private pause(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.play.textContent = this.playback?.at === this.playback?.length ? 'Replay' : 'Play';
  }

  private step(by: number): void {
    this.pause();
    this.go((this.playback?.at ?? 0) + by);
  }

  private go(to: number): void {
    this.show(to);
    this.exact = this.playback?.at ?? 0;
    if (!this.frame) this.pause(); // refreshes the button's label
  }

  private show(to: number): void {
    const p = this.playback;
    if (!p) return;
    p.seek(to);
    this.scrub.value = String(p.at);
    this.draw();
    this.onChange();
  }

  /** Page reads hang from the top and rows stand on the bottom, both to their own scale. */
  private draw(): void {
    const { canvas } = this;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (width === 0) return;
    const scale = devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const g = canvas.getContext('2d')!;
    g.scale(scale, scale);
    const p = this.playback;
    if (!p || p.length === 0) return;
    const style = getComputedStyle(canvas);
    const color = (name: string) => style.getPropertyValue(name).trim();

    const bins = timeline(p.events, Math.floor(width / 3));
    const w = width / bins.length;
    const tallest = (of: (b: (typeof bins)[number]) => number) => Math.max(1, ...bins.map(of));
    const perRead = (height / 2 - 1) / tallest((b) => b.misses + b.hits);
    const perRow = (height / 2 - 1) / tallest((b) => b.rows);
    const [miss, hit, row] = [color('--read-3'), color('--read-1'), color('--soft')];
    bins.forEach((b, i) => {
      const x = i * w;
      const bar = Math.max(w - 1, 1);
      g.fillStyle = miss;
      g.fillRect(x, 0, bar, b.misses * perRead);
      g.fillStyle = hit;
      g.fillRect(x, b.misses * perRead, bar, b.hits * perRead);
      g.fillStyle = row;
      g.fillRect(x, height - b.rows * perRow, bar, b.rows * perRow);
    });
    const x = (p.at / p.length) * width;
    g.fillStyle = color('--veil');
    g.fillRect(x, 0, width - x, height);
    g.fillStyle = color('--now');
    g.fillRect(Math.min(Math.max(x - 1.5, 0), width - 3), 0, 3, height);
  }
}
