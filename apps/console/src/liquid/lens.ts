// The springs and the lens of UiUi (github.com/ktiays/UiUi, MIT, cc7b613), which redraws
// UIKit in C++ on a canvas. A canvas takes no typing and no screen reader, so only its numbers and
// its motion are here, on elements of the page.

/** A value on a spring, exact at any frame rate. */
export class Sprung {
  value: number;
  velocity = 0;
  target: number;
  constructor(at: number) {
    this.value = this.target = at;
  }
  set(at: number): void {
    this.value = this.target = at;
    this.velocity = 0;
  }
  /** `response` in seconds; a push of `impulse` at each new target starts it faster. */
  aim(target: number, response: number, impulse = 0): void {
    this.velocity += (target - this.target) * ((2 * Math.PI) / response) ** 2 * impulse;
    this.target = target;
  }
  /** Returns whether it still moves. */
  step(dt: number, response: number, damping: number): boolean {
    const decay = (2 * Math.PI * damping) / response;
    const turn = (2 * Math.PI * Math.sqrt(1 - damping * damping)) / response;
    const x = this.value - this.target;
    const v = this.velocity;
    const push = v + decay * x;
    const fade = Math.exp(-decay * dt);
    const [c, s] = turn ? [Math.cos(turn * dt), Math.sin(turn * dt) / turn] : [1, dt];
    this.value = this.target + fade * (x * c + push * s);
    this.velocity = fade * (v * c - (decay * push + turn * turn * x) * s);
    if (Math.abs(this.value - this.target) > 1e-3 || Math.abs(this.velocity) > 1e-2) return true;
    this.set(this.target);
    return false;
  }
}

/** How fast a lens grows and shrinks, by its size: [response, damping, impulse]. All times here are
 * some four fifths of UiUi's, by the owner's wish. */
const GROW = {
  large: { up: [0.2, 1, 0], down: [0.22, 1, 0] },
  small: { up: [0.22, 0.66, 0.026], down: [0.4, 0.75, 0.013] },
} as const;
/** It stays up at least this long, so that a tap is seen too. */
const HANG = 160;
/** What it follows, and how: under a finger, on its way after one, and the knob of a switch. */
const FOLLOW = { dragged: [0.16, 0.87], released: [0.33, 0.85], knob: [0.25, 1] } as const;

/** A drop that lies flat on what is chosen, rises under a finger and follows it. */
export class Lens {
  readonly at = new Sprung(0);
  /** 0 flat, 1 risen. */
  readonly up = new Sprung(0);
  private follow: keyof typeof FOLLOW = "released";
  private frame = 0;
  private last = 0;
  private rose = 0;
  private fall = 0;
  private readonly size: keyof typeof GROW;
  private readonly draw: (at: number, up: number, speed: number) => void;
  constructor(size: keyof typeof GROW, draw: (at: number, up: number, speed: number) => void) {
    this.size = size;
    this.draw = draw;
  }
  /** There at once: the first time, and for who asked for less motion. */
  jump(to: number): void {
    this.at.set(to);
    this.up.set(0);
    this.draw(to, 0, 0);
  }
  move(to: number, follow: keyof typeof FOLLOW): void {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return this.jump(to);
    this.follow = follow;
    this.at.target = to;
    this.run();
  }
  lift(up: boolean): void {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    clearTimeout(this.fall);
    const wait = up ? 0 : HANG - (performance.now() - this.rose);
    if (wait > 0) {
      this.fall = window.setTimeout(() => this.lift(false), wait);
      return;
    }
    if (up) this.rose = performance.now();
    const [response, , impulse] = GROW[this.size][up ? "up" : "down"];
    this.up.aim(up ? 1 : 0, response, impulse);
    this.run();
  }
  stop(): void {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.fall);
    this.frame = 0;
  }
  private run(): void {
    if (this.frame) return;
    this.last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
      this.last = now;
      const moves = this.at.step(dt, FOLLOW[this.follow][0], FOLLOW[this.follow][1]);
      const [response, damping] = GROW[this.size][this.up.target ? "up" : "down"];
      const grows = this.up.step(dt, response, damping);
      this.draw(this.at.value, this.up.value, this.at.velocity);
      this.frame = moves || grows ? requestAnimationFrame(tick) : 0;
    };
    this.frame = requestAnimationFrame(tick);
  }
}
/** Pulled past its end, it goes on ever slower. */
export const band = (past: number, reach: number): number =>
  Math.sign(past) * reach * (1 - 1 / ((0.55 * Math.abs(past)) / reach + 1));
/** A quick drop stretches along its way and thins across it. */
export const stretch = (speed: number): [along: number, across: number] => {
  const s = Math.min(0.16, Math.abs(speed) / 9000);
  return [1 + s, 1 - s * 0.7];
};
