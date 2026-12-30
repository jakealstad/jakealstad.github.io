// What the fingers and buttons change, and the marbles: the web's copy of `Controls` in
// gpu3d/main.blood and of gpu3d/balls.blood. Flying is left out, as it needs a keyboard.
const STEP = 1 / 60, HALF = STEP / 2;
const MAX_STEPS = 2;                    // A phone that can't keep up shows the smoke in slow motion.
const EYE_DISTANCE = 1.75, EYE_HEIGHT = 0.46;
const LEAST_SPREAD = 0.1, MOST_SPREAD = 1.43;
const RING_STEPS = 5, RING_LEAN = Math.PI / 4;
const PAIR_REACH = 0.55, PAIR_HEIGHT = 0.5;
const LAP_TURNS = 1.25, LAP_SECONDS = 15, SPIN_SECONDS = 12;
const SKULL_GATHER = 4.5, SKULL_HOLD = 1.5, SKULL_FADE = 20, SKULL_THIN = 0.3;
const SLOWDOWN = 6;
const MAX_BALLS = 8, BALL_RADIUS = 0.07, THROW_SPEED = 3.2, BALL_GRAVITY = 9.81 / 2, BOUNCE = 0.6;

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
// Half the view's height a unit ahead. A tall screen sees further up and down, so the smoke still fits across.
const homeSpread = aspect => clamp(0.27 / aspect, 0.42, 0.75);

class Controls {
  constructor() {
    Object.assign(this, {
      paused: false, burner: true, clear: false, sweep: false, slow: false, palette: 0, wind: 0,
      held: false, x: 0, y: 0, dx: 0, dy: 0,
      ringX: 0, ringY: 0, aimX: 0, aimY: 1, burst: 0,
      pair: false, pairYaw: 0, circling: false, lapYaw: 0, lap: 0,
      throwing: false, frozen: false, heldStill: false, spin: 0,
      skull: false, skullAge: 0, skullYaw: 0,
      yaw: 0.5, pitch: 0.14, zoom: 1, wantZoom: 1,
    });
  }

  get stopped() { return this.paused || this.frozen || this.heldStill; }
  get viewYaw() { return this.yaw + (this.frozen ? 2 * Math.PI * smoothstep(0, 1, this.spin / SPIN_SECONDS) : 0); }

  // Ends a freeze early, leaving the camera where it has got to.
  thaw() {
    if (!this.frozen) return;
    this.yaw = this.viewYaw;
    this.frozen = false;
    this.circling = false;
  }
  // Sets the smoke moving again. Whatever makes smoke does this first, or it would never show.
  resume() { this.thaw(); this.heldStill = false; this.paused = false; }
  togglePause() { if (this.stopped) this.resume(); else this.paused = true; }
  toggleFreeze() {
    if (this.frozen || this.heldStill) this.resume();
    else { this.frozen = true; this.spin = 0; }
  }

  press(x, y) { this.resume(); this.held = true; this.x = x; this.y = y; }
  drag(x, y) { this.dx += x - this.x; this.dy += y - this.y; this.x = x; this.y = y; }
  turn(dx, dy) {
    if (this.frozen) { this.thaw(); this.heldStill = true; }
    this.circling = false;
    this.yaw += dx * 0.006;
    this.pitch = clamp(this.pitch + dy * 0.004, 0.02, 1.2);
  }
  throwAt(x, y) { this.resume(); this.x = x; this.y = y; this.throwing = true; }
  // Fires a ring from one place towards another, or up for a tap.
  fire(x, y, dx, dy) {
    this.resume();
    const far = Math.hypot(dx, dy);
    [this.aimX, this.aimY] = far < 12 ? [0, 1] : [dx / far, -dy / far];
    this.ringX = x;
    this.ringY = y;
    this.pair = false;
    this.burst = RING_STEPS;
  }
  // Two rings fired at each other, in clear air: a plume would spoil the meeting.
  firePair(circle) {
    this.resume();
    this.clear = true;
    this.burner = this.skull = false;
    this.pair = true;
    this.pairYaw = this.lapYaw = this.yaw;
    this.burst = RING_STEPS;
    this.circling = circle;
    this.lap = 0;
  }
  gatherSkull() {
    this.resume();
    this.clear = true;
    this.burner = this.circling = false;
    this.burst = 0;
    this.skull = true;
    this.skullAge = 0;
    this.skullYaw = this.yaw + 0.4;
  }
  breakSkull() {
    if (this.skull && this.skullAge >= SKULL_GATHER) this.skullAge = Math.max(this.skullAge, SKULL_GATHER + SKULL_HOLD);
  }
  wipe() { this.resume(); this.clear = this.sweep = true; this.skull = false; this.burst = 0; }
  home() {
    this.thaw();
    this.heldStill = this.circling = false;
    this.yaw = 0.5;
    this.pitch = 0.14;
    this.wantZoom = 1;
  }

  // Moves everything that goes by real time on by `seconds`.
  pass(seconds) {
    if (this.frozen) {
      this.spin += seconds;
      if (this.spin >= SPIN_SECONDS) this.frozen = false;
    } else if (this.circling) {
      this.lap += seconds;
      this.yaw = this.lapYaw + 2 * Math.PI * LAP_TURNS * smoothstep(0, 1, this.lap / LAP_SECONDS);
      if (this.lap >= LAP_SECONDS) this.circling = false;
    }
    this.zoom += (this.wantZoom - this.zoom) * (1 - Math.exp(-14 * seconds));
    if (this.skull && !this.stopped) {
      const held = this.skullAge >= SKULL_GATHER && this.skullAge < SKULL_GATHER + SKULL_HOLD;
      this.skullAge += this.slow && !held ? seconds / SLOWDOWN : seconds;
      if (this.skullAge > SKULL_GATHER + SKULL_HOLD + SKULL_FADE) this.skull = false;
    }
  }

  // The shaders' parameters for a `w` by `h` view, ahead of `steps` time steps. Fingers act on the
  // plane through the middle of the view that faces the eye.
  params(w, h, steps, seed) {
    const yaw = this.viewYaw, sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(this.pitch), cp = Math.cos(this.pitch);
    const aspect = w / h, spread = clamp(homeSpread(aspect) * this.zoom, LEAST_SPREAD, MOST_SPREAD);
    const right = [cy, 0, sy], up = [-sy * sp, cp, cy * sp], ahead = [-sy * cp, -sp, cy * cp];
    const eye = [sy * EYE_DISTANCE * cp, EYE_HEIGHT + EYE_DISTANCE * sp, -cy * EYE_DISTANCE * cp];
    const scale = 2 * spread * EYE_DISTANCE / h;        // Units to a pixel at the middle of the smoke.
    const along = (a, b) => right.map((r, k) => r * a + up[k] * b);
    const place = (x, y) => along((x - w / 2) * scale, (h / 2 - y) * scale).map((v, k) => v + eye[k] + ahead[k] * EYE_DISTANCE);
    const p = {
      dt: STEP, eye, right, up, ahead, aspect, spread, seed,
      wind: this.wind * 0.12, burner: +this.burner, held: +this.held, palette: this.palette,
      mouse: place(this.x, this.y), push: [0, 0, 0], ringAt: [0, 0, 0], ring: 0, aim: [0, 1, 0],
      blend: 1, skull: 0, skullYaw: 0, thin: 0, hollow: 0, hop: 0, hurry: 0,
      balls: 0, ballAt: [], ballSpeed: [], ballTurn: [],
    };
    if (this.skull) {
      p.hollow = 1 - smoothstep(SKULL_GATHER + SKULL_HOLD, SKULL_GATHER + SKULL_HOLD + 4, this.skullAge);
      if (this.skullAge < SKULL_GATHER + SKULL_HOLD) {
        p.skull = clamp(this.skullAge / SKULL_GATHER, 0.001, 1);
        p.skullYaw = this.skullYaw;
      } else if (!this.burner) p.thin = SKULL_THIN;
    }
    if (this.burst > 0) {
      const lean = Math.sin(RING_LEAN), flat = Math.cos(RING_LEAN);
      if (this.pair) {
        // The shaders add the second one, opposite.
        p.ring = 2;
        p.aim = [Math.cos(this.pairYaw - RING_LEAN), 0, Math.sin(this.pairYaw - RING_LEAN)];
        p.ringAt = [-p.aim[0] * PAIR_REACH, PAIR_HEIGHT, -p.aim[2] * PAIR_REACH];
      } else {
        p.ring = 1;
        p.ringAt = place(this.ringX, this.ringY);
        p.aim = along(this.aimX * flat, this.aimY * flat).map((v, k) => v - ahead[k] * lean);
      }
      this.burst -= Math.min(steps, this.burst);
    }
    if (steps > 0) {
      const rate = scale / (STEP * steps * (this.slow ? SLOWDOWN : 1));
      p.push = along(clamp(this.dx * rate, -4, 4), clamp(-this.dy * rate, -4, 4));
      this.dx = this.dy = 0;
    }
    return p;
  }
}

class Balls {
  constructor() { this.all = []; this.next = 0; }

  // Throws one from just below the eye so that it falls through the place under the finger.
  throwAt(p) {
    const at = p.eye.map((e, k) => e + p.ahead[k] * 0.25 - p.up[k] * 0.1);
    at[1] = Math.max(at[1], BALL_RADIUS);
    const to = p.mouse.map((m, k) => m - at[k]), time = Math.max(Math.hypot(...to), 0.1) / THROW_SPEED;
    const speed = to.map(d => d / time);
    speed[1] += BALL_GRAVITY * time / 2;
    // The newest takes the place of the oldest.
    this.all[this.next++ % MAX_BALLS] = {
      at, was: [...at], speed, spin: [speed[2] * 2, 1.5, -speed[0] * 2], turn: [0, 0, 0, 1], turned: [0, 0, 0, 1],
    };
  }

  step(dt) {
    for (const b of this.all) {
      b.was = [...b.at];
      b.turned = b.turn;
      b.speed[1] -= BALL_GRAVITY * dt;
      for (let k = 0; k < 3; k++) b.at[k] += b.speed[k] * dt;
      if (b.at[1] < BALL_RADIUS) {
        b.at[1] = BALL_RADIUS;
        const up = -b.speed[1] * BOUNCE, roll = Math.exp(-0.9 * dt);
        b.speed = [b.speed[0] * roll, up > 0.15 ? up : 0, b.speed[2] * roll];
        b.spin = [b.speed[2] / BALL_RADIUS, b.spin[1] * roll, -b.speed[0] / BALL_RADIUS];
      }
      const [x, y, z] = b.spin.map(s => s * dt / 2), q = b.turn;
      const next = [
        q[0] + x * q[3] + y * q[2] - z * q[1],
        q[1] + y * q[3] + z * q[0] - x * q[2],
        q[2] + z * q[3] + x * q[1] - y * q[0],
        q[3] - x * q[0] - y * q[1] - z * q[2],
      ];
      const size = Math.hypot(...next);
      b.turn = next.map(v => v / size);
    }
    this.all.forEach((a, i) => { for (const b of this.all.slice(i + 1)) this.knock(a, b); });
  }

  // Bounces two off each other if they touch. They weigh the same.
  knock(a, b) {
    const apart = b.at.map((v, k) => v - a.at[k]), far = Math.hypot(...apart);
    if (far >= 2 * BALL_RADIUS || far < 1e-4) return;
    const way = apart.map(v => v / far);
    const closing = way.reduce((sum, v, k) => sum + (a.speed[k] - b.speed[k]) * v, 0);
    const swap = Math.max(closing, 0) * (1 + BOUNCE) / 2, push = BALL_RADIUS - far / 2;
    way.forEach((v, k) => {
      a.speed[k] -= v * swap;
      b.speed[k] += v * swap;
      a.at[k] -= v * push;
      b.at[k] += v * push;
    });
  }

  near(y, reach) { return this.all.some(({ at }) => Math.hypot(at[0], at[1] - y, at[2]) < reach); }

  // Tells the shaders where they are, `part` of the way through the last step.
  place(p, part) {
    const mix = (a, b) => a.map((v, k) => v + (b[k] - v) * part);
    p.balls = this.all.length;
    p.ballAt = this.all.flatMap(b => [...mix(b.was, b.at), BALL_RADIUS]);
    p.ballSpeed = this.all.flatMap(b => [...b.speed, 0]);
    p.ballTurn = this.all.flatMap(b => mix(b.turned, b.turn));
  }
}
