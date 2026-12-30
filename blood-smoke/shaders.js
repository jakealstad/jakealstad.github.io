// The shaders of gpu3d/shaders.blood in WGSL, pass for pass; the comments there explain the ideas,
// and the ones here only what differs.
//
// WebGPU can't blend 32-bit floats, or read and write most textures at once, so the pressure and the
// brick flags are kept in plain buffers. Gas is only worked on in bricks that can have any: `listBricks`
// finds them, and `traceGas` and `refineGas` run on that list.
const SHADERS = /* wgsl */`
const FINE = 2u;
const BRICK = 8u;

struct Params {
  grid: vec3u, dt: f32,
  eye: vec3f, wind: f32,
  right: vec3f, burnerOn: f32,
  up: vec3f, held: f32,
  ahead: vec3f, aspect: f32,
  mouse: vec3f, palette: u32,
  push: vec3f, seed: u32,
  ringAt: vec3f, ringOn: f32,
  aim: vec3f, cells: f32,
  blend: f32, skull: f32, skullYaw: f32, thin: f32,
  hollow: f32, spread: f32, balls: f32, hop: f32,
  hurry: f32, pad0: f32, pad1: f32, pad2: f32,
  ballAt: array<vec4f, 8>,
  ballSpeed: array<vec4f, 8>,
  ballTurn: array<vec4f, 8>,
}
// The size of the grid a pressure pass works on, and of the one half as fine.
struct Level { size: vec3u, pad: u32, half: vec3u, pad2: u32 }

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var lin: sampler;
@group(0) @binding(2) var bones: texture_3d<f32>;

@group(1) @binding(0) var vel: texture_3d<f32>;
@group(1) @binding(1) var gas: texture_3d<f32>;
@group(1) @binding(2) var velGuess: texture_3d<f32>;            // Or the light.
@group(1) @binding(3) var gasGuess: texture_3d<f32>;            // Or the gas a step ago.
@group(1) @binding(4) var<storage, read> near: array<u32>;      // 2: gas in or beside a brick. 1: it can get there in a step.
@group(1) @binding(5) var fieldOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(6) var<storage, read_write> pressure: array<f32>;
@group(1) @binding(7) var<storage, read> want: array<f32>;
@group(1) @binding(8) var<storage, read> other: array<f32>;
@group(1) @binding(9) var<uniform> level: Level;
@group(1) @binding(10) var<storage, read_write> brickOut: array<atomic<u32>>;
@group(1) @binding(11) var<storage, read> brickNow: array<u32>;
@group(1) @binding(12) var<storage, read> brickBefore: array<u32>;
@group(1) @binding(13) var<storage, read_write> flagOut: array<u32>;
@group(1) @binding(14) var<storage, read_write> listOut: array<u32>;
@group(1) @binding(15) var<storage, read> list: array<u32>;
@group(1) @binding(16) var<storage, read_write> scalarOut: array<f32>;
@group(1) @binding(17) var<storage, read_write> count: atomic<u32>;

const BURNER = vec3f(0, 0.045, 0);
const BURNER_R = 0.042;
const GRAVITY = 4.905;
const SUN = vec3f(0.4607387, 0.8377068, -0.2931974);
const THICKNESS = 34.0;
const HOP = 0.01;
const GLASS = array<vec3f, 4>(vec3f(.95, .16, .14), vec3f(.14, .38, .95), vec3f(.98, .62, .12), vec3f(.12, .80, .42));
const SMOKE = array<vec3f, 4>(vec3f(.80, .80, .84), vec3f(.95, .95, .95), vec3f(.55, .48, .95), vec3f(.40, .85, .62));
const WARM = array<vec3f, 4>(vec3f(1.0, .22, .03), vec3f(1.0, .22, .03), vec3f(.90, .08, .60), vec3f(.20, .90, .08));
const CORE = array<vec3f, 4>(vec3f(1.0, .72, .28), vec3f(1.0, .72, .28), vec3f(.50, .80, 1.0), vec3f(.85, 1.0, .35));
const DYE0 = vec3f(.55, .20, 1.0);
const DYE1 = vec3f(.20, 1.0, .30);

fn sq(x: f32) -> f32 { return x * x; }
// smoothstep, but a may be more than b.
fn ease(a: f32, b: f32, x: f32) -> f32 { let t = saturate((x - a) / (b - a)); return t * t * (3 - 2 * t); }
fn blob(p: vec3f, centre: vec3f, r: f32) -> f32 { let d = (p - centre) / r; return exp(-dot(d, d)); }
fn isInside(uvw: vec3f) -> bool { return all(uvw >= vec3f(0)) && all(uvw <= vec3f(1)); }
fn corner(i: u32) -> vec3i { return vec3i(vec3u(i & 1, (i >> 1) & 1, i >> 2)); }
fn at(t: texture_3d<f32>, uvw: vec3f) -> vec4f { return textureSampleLevel(t, lin, uvw, 0); }
fn cannon(p: vec3f, start: vec3f, way: vec3f) -> vec2f {
  let d = p - start;
  let along = dot(d, way);
  return vec2f(along, length(d - along * way));
}

fn size() -> vec3f { return vec3f(P.grid); }
fn box() -> vec3f { return size() / P.cells; }
fn gasSize() -> vec3f { return size() * f32(FINE); }
fn bricks() -> vec3u { return P.grid * FINE / BRICK; }
fn toUvw(p: vec3f) -> vec3f { return p / box() + vec3f(0.5, 0, 0.5); }
fn toWorld(uvw: vec3f) -> vec3f { return (uvw - vec3f(0.5, 0, 0.5)) * box(); }

fn hash(q: vec3u) -> f32 {
  let x = q.x + P.seed / 6 * 57;
  var n = (x * 1597334677u) ^ (q.y * 3812015801u) ^ (q.z * 2798796415u);
  n = (n ^ (n >> 15)) * 2246822519u;
  return f32((n ^ (n >> 13)) & 0xffff) / 65535.0;
}

fn brickAt(p: vec3u) -> u32 { let n = bricks(); return p.x + n.x * (p.y + n.y * p.z); }
fn nearAt(p: vec3i) -> u32 {
  if (any(p < vec3i(0)) || any(p >= vec3i(bricks()))) { return 0; }
  return near[brickAt(vec3u(p))];
}
fn hasGas(uvw: vec3f) -> bool { return nearAt(vec3i(floor(uvw * vec3f(bricks())))) == 2; }

fn flowNear(uvw: vec3f) -> vec3f {
  let h = 0.5 / size();
  return vec3f(at(vel, uvw + vec3f(h.x, 0, 0)).x, at(vel, uvw + vec3f(0, h.y, 0)).y, at(vel, uvw + vec3f(0, 0, h.z)).z);
}
fn faceShift(k: i32) -> vec3f { return vec3f(f32(k == 0), f32(k == 1), f32(k == 2)) * 0.5 / size(); }
fn origin(uvw: vec3f, shift: vec3f) -> vec3f { var back = uvw - shift; back.y = max(back.y, 0); return back; }

fn skullAt(p: vec3f) -> f32 {
  let cells = vec3f(textureDimensions(bones));
  let uvw = vec3f(p.z + 0.925, p.y + 1.035, abs(p.x)) * 51 / cells;
  var bone = 0.0;
  if (isInside(uvw)) {
    for (var i = 0u; i < 8; i++) { bone += at(bones, uvw + (vec3f(corner(i)) - 0.5) * 1.2 / cells).x / 8; }
  }
  return bone;
}
fn toSkull(q: vec3f) -> vec3f {
  let s = sin(P.skullYaw);
  let c = cos(P.skullYaw);
  let p = q - vec3f(0, 0.50, 0);
  return vec3f(p.x * c + p.z * s, p.y, p.x * s - p.z * c) / 0.40;
}
fn settled() -> f32 { return ease(0.55, 0.95, P.skull); }

fn inBall(b: i32, off: vec3f, cell: f32) -> f32 { return saturate((P.ballAt[b].w - length(off)) / cell + 0.5); }
fn glassOf(b: i32) -> vec3f { var g = GLASS; return g[b % 4]; }
fn warm() -> vec3f { var w = WARM; return w[P.palette]; }
fn pastBalls(p: vec3f) -> vec3f {
  var sun = vec3f(1);
  for (var b = 0; b < i32(P.balls); b++) {
    let to = P.ballAt[b].xyz - p;
    let along = dot(to, SUN);
    let off = length(to - along * SUN) / P.ballAt[b].w;
    if (along > 0) { sun *= mix(glassOf(b) * (0.2 + 1.6 * exp(-off * off * 7)), vec3f(1), ease(0.85, 1.1, off)); }
  }
  return sun;
}

@compute @workgroup_size(4, 4, 4)
fn empty(@builtin(global_invocation_id) id: vec3u) { textureStore(fieldOut, id, vec4f(0)); }

// Whether the brick around p, reach from its middle to its corners, has something in it that makes smoke.
fn bySource(p: vec3f, reach: f32) -> bool {
  let a = p - BURNER;
  let b = p - P.mouse;
  let c = p - P.ringAt;
  let d = p - P.ringAt * vec3f(-1, 1, -1);
  return P.skull > 0 || (P.burnerOn > 0 && length(a) < 0.19 + reach) || (P.held > 0 && length(b) < 0.15 + reach)
    || (P.ringOn > 0 && length(c) < 0.18 + reach) || (P.ringOn > 1 && length(d) < 0.18 + reach);
}
@compute @workgroup_size(4, 4, 4)
fn listBricks(@builtin(global_invocation_id) id: vec3u) {
  let n = bricks();
  if (any(id >= n)) { return; }
  let i = brickAt(id);
  let side = f32(BRICK) / (P.cells * f32(FINE));
  if (near[i] > 0 || bySource(toWorld((vec3f(id) + 0.5) / vec3f(n)), side * 0.87)) { listOut[atomicAdd(&count, 1)] = i; }
}
// Half a brick to a group, as a phone may allow only 256 threads in one.
fn gasCell(group: vec3u, local: vec3u) -> vec3u {
  let i = list[group.x];
  let n = bricks();
  return vec3u(i % n.x, i / n.x % n.y, i / (n.x * n.y)) * BRICK + local + vec3u(0, 0, group.y * 4);
}

@compute @workgroup_size(8, 8, 4)
fn traceGas(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u) {
  let id = gasCell(group, local);
  let uvw = (vec3f(id) + 0.5) / gasSize();
  let back = origin(uvw, flowNear(uvw) * P.dt / box());
  var g = vec4f(0);
  if (isInside(back) && hasGas(back)) { g = at(gas, back); }
  textureStore(fieldOut, id, g);
}

@compute @workgroup_size(8, 8, 4)
fn refineGas(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u) {
  let id = gasCell(group, local);
  var g = moveGas(id);
  if (g.x + g.y < 0.0005) { g = vec4f(0); }
  else {
    let i = list[group.x];
    if (atomicLoad(&brickOut[i]) == 0) { atomicStore(&brickOut[i], 1); }
  }
  textureStore(fieldOut, id, g);
}

fn moveGas(id: vec3u) -> vec4f {
  let uvw = (vec3f(id) + 0.5) / gasSize();
  var g = textureLoad(gasGuess, id, 0);
  if (P.skull == 0 && hasGas(uvw)) {
    let shift = flowNear(uvw) * P.dt / box();
    let back = origin(uvw, shift);
    let fore = uvw + shift;
    if (isInside(back) && isInside(fore)) {
      let better = g + 0.5 * (textureLoad(gas, id, 0) - at(gasGuess, fore));
      var low = vec4f(1e9);
      var high = vec4f(-1e9);
      let base = vec3i(floor(back * gasSize() - 0.5));
      let top = vec3i(gasSize()) - 1;
      for (var i = 0u; i < 8; i++) {
        let a = textureLoad(gas, clamp(base + corner(i), vec3i(0), top), 0);
        low = min(low, a);
        high = max(high, a);
      }
      g = select(g, better, (better >= low) & (better <= high));
    }
  }
  let p = toWorld(uvw);
  let dt = P.dt;
  let fire = blob(p, BURNER, BURNER_R) * P.burnerOn;
  // The flame's patches are as big as on a PC, however coarse the grid.
  g += vec4f(fire * vec2f(4, 5) * dt * (0.3 + 1.4 * hash(vec3u(p * 32 + 64))), 0, 0);
  g += vec4f(blob(p, P.mouse, 0.035) * P.held * vec2f(9, 4) * dt, 0, 0);
  g.y *= exp(-(0.25 + 0.9 * g.y * g.y) * dt);
  for (var n = 0; n < 2; n++) {
    if (f32(n) < P.ringOn) {
      let turned = select(vec3f(-1, 1, -1), vec3f(1), n == 0);
      let m = cannon(p, P.ringAt * turned, P.aim * turned);
      let puff = 14 * dt * exp(-sq(m.x / 0.02) - sq((m.y - 0.088) / 0.014));
      g.x += puff;
      if (P.ringOn > 1) { g[2 + n] += puff; }
    }
  }
  let drawn = exp(-7 * ease(box().y - 0.2, box().y, p.y) * dt);
  g = min(g * vec4f(drawn, 1, drawn, drawn), vec4f(2, 2.5, 2, 2));
  let faded = exp(-P.thin * dt);
  g *= vec4f(faded, 1, faded, faded);
  if (P.skull > 0) {
    let q = toSkull(p);
    let bone = skullAt(q);
    let far = length(p - vec3f(0, clamp(p.y, 0.25, 0.70), 0));
    let ring = ease(0.55, 0.70, far) * (1 - ease(0.75, 0.90, far)) * ease(0, 0.15, P.skull) * (1 - ease(0.3, 0.7, P.skull));
    if (ring > 0) {
      let time = P.skull * 5;
      let a = normalize(p - vec3f(0, 0.45, 0)) * 11 + sin(p.zxy * 9 + time * vec3f(1.5, 2, 2.5));
      let wave = sin(a + 1.5 * sin(a.yzx * 1.7 + time));
      g.x = max(g.x, 0.10 * ease(0.4, 0.95, wave.x * wave.y * wave.z) * ring);
    }
    var uneven = 0.0;
    if (bone > 0) {
      g.x = mix(g.x, max(g.x, textureLoad(gas, id, 0).x) + 6 * g.x * dt, bone);
      uneven = sin(q.x * 9 + 2 * sin(q.y * 6)) * sin(q.y * 8 + 2 * sin(q.z * 6)) * sin(q.z * 9 + 2 * sin(q.x * 6));
    }
    g.x = min(g.x, max(0.10, 1.6 * bone));
    g.x = mix(g.x, 1.6 * bone, 5 * dt * settled());
    g = vec4f(g.x, (0.045 + 0.04 * uneven) * bone, 0, 0);
  }
  for (var b = 0; b < i32(P.balls); b++) { g *= 1 - inBall(b, p - P.ballAt[b].xyz, 1 / (P.cells * f32(FINE))); }
  return g;
}

@compute @workgroup_size(4, 4, 4)
fn spreadBricks(@builtin(global_invocation_id) id: vec3u) {
  let n = vec3i(bricks());
  if (any(vec3i(id) >= n)) { return; }
  var found = 0u;
  for (var i = 0u; i < 27; i++) {
    let p = vec3i(id) + vec3i(vec3u(i % 3, i / 3 % 3, i / 9)) - 1;
    if (any(p < vec3i(0)) || any(p >= n)) { continue; }
    let b = brickAt(vec3u(p));
    found = max(found, max(brickNow[b], brickBefore[b]));
  }
  flagOut[brickAt(id)] = found * 2;
}
@compute @workgroup_size(4, 4, 4)
fn reachBricks(@builtin(global_invocation_id) id: vec3u) {
  let n = vec3i(bricks());
  if (any(vec3i(id) >= n)) { return; }
  var found = 0u;
  for (var i = 0u; i < 27; i++) {
    let p = vec3i(id) + vec3i(vec3u(i % 3, i / 3 % 3, i / 9)) * 2 - 2;
    if (any(p < vec3i(0)) || any(p >= n)) { continue; }
    found = max(found, brickNow[brickAt(vec3u(p))]);
  }
  let b = brickAt(id);
  flagOut[b] = max(brickNow[b], found / 2);
}

@compute @workgroup_size(4, 4, 4)
fn traceFlow(@builtin(global_invocation_id) id: vec3u) {
  let uvw = (vec3f(id) + 0.5) / size();
  var v = vec4f(P.wind, 0, 0, 0);
  for (var k = 0; k < 3; k++) {
    let face = uvw - faceShift(k);
    let back = origin(face, flowNear(face) * P.dt / box());
    if (isInside(back)) { v[k] = at(vel, back + faceShift(k))[k]; }
  }
  textureStore(fieldOut, id, v);
}

@compute @workgroup_size(4, 4, 4)
fn refineFlow(@builtin(global_invocation_id) id: vec3u) {
  let uvw = (vec3f(id) + 0.5) / size();
  let p = toWorld(uvw);
  let dt = P.dt;
  var v = textureLoad(velGuess, id, 0).xyz;
  if (P.skull == 0) {
    let old = textureLoad(vel, id, 0);
    let top = vec3i(P.grid) - 1;
    for (var k = 0; k < 3; k++) {
      let face = uvw - faceShift(k);
      let shift = flowNear(face) * dt / box();
      let back = origin(face, shift);
      let fore = face + shift;
      if (isInside(back) && isInside(fore)) {
        let better = v[k] + 0.5 * (old[k] - at(velGuess, fore + faceShift(k))[k]);
        var low = 1e9;
        var high = -1e9;
        let base = vec3i(floor((back + faceShift(k)) * size() - 0.5));
        for (var i = 0u; i < 8; i++) {
          let a = textureLoad(vel, clamp(base + corner(i), vec3i(0), top), 0)[k];
          low = min(low, a);
          high = max(high, a);
        }
        if (better >= low && better <= high) { v[k] = better; }
      }
    }
  }
  let fire = blob(p, BURNER, BURNER_R) * P.burnerOn;
  let patch3 = vec3u(p * 32 + 64);
  v += vec3f(hash(patch3 + 99) - 0.5, 0, hash(patch3 + 199) - 0.5) * fire * 9 * dt;
  for (var n = 0; n < 2; n++) {
    if (f32(n) < P.ringOn) {
      let turned = select(vec3f(-1, 1, -1), vec3f(1), n == 0);
      let way = P.aim * turned;
      for (var j = 0; j < 3; j++) {
        var face = p;
        face[j] -= 0.5 / P.cells;
        let c = cannon(face, P.ringAt * turned, way);
        v[j] = mix(v[j], way[j] * 2.4, exp(-sq(c.x / 0.03)) * (1 - ease(0.075, 0.095, c.y)));
      }
    }
  }
  var hot = 0.0;
  if (hasGas(uvw)) { hot = at(gas, uvw - faceShift(1)).y; }
  v.y += GRAVITY * hot / (1 + hot) * dt;
  if (P.wind != 0) { v.x += (P.wind * ease(0, 0.3, p.y) - v.x) * 1.5 * dt; }
  v += blob(p, P.mouse, 0.07) * P.push * min(dt * 14, 1);
  if (P.skull > 0) {
    let off = p - vec3f(0, clamp(p.y, 0.25, 0.70), 0);
    let far = length(off);
    let time = P.skull * 5;
    let way = off / max(far, 1e-3);
    v = (-way * 0.65 + vec3f(-way.z, 0, way.x) * 0.55) * ease(0, 0.12, far)
      + 0.20 * sin(p.yzx * 14 + 2 * sin(p.zxy * 11 + time * 2))
      + 0.16 * sin(p.zxy * 33 + 2 * sin(p.yzx * 27 - time * 3));
    v *= (1 - settled()) * (1 - skullAt(toSkull(p)) * ease(0.3, 0.6, P.skull));
  }
  for (var b = 0; b < i32(P.balls); b++) {
    for (var j = 0; j < 3; j++) {
      var face = p - P.ballAt[b].xyz;
      face[j] -= 0.5 / P.cells;
      v[j] = mix(v[j], P.ballSpeed[b][j], inBall(b, face, 1 / P.cells));
    }
  }
  textureStore(fieldOut, id, vec4f(clamp(v, vec3f(-5.5), vec3f(5.5)), 0));
}

fn cellIn(p: vec3u, n: vec3u) -> u32 { return p.x + n.x * (p.y + n.y * p.z); }
fn isEdge(p: vec3u, n: vec3u) -> bool { return any(p >= n - 1) || p.x < 1 || p.z < 1; }

@compute @workgroup_size(4, 4, 4)
fn divergence(@builtin(global_invocation_id) id: vec3u) {
  if (any(id >= P.grid)) { return; }
  let top = P.grid - 1;
  let v = textureLoad(vel, id, 0).xyz;
  scalarOut[cellIn(id, P.grid)] = textureLoad(vel, min(id + vec3u(1, 0, 0), top), 0).x + textureLoad(vel, min(id + vec3u(0, 1, 0), top), 0).y
    + textureLoad(vel, min(id + vec3u(0, 0, 1), top), 0).z - v.x - v.y - v.z;
}

fn relax(id: vec3u, colour: u32) {
  let n = level.size;
  let p = vec3u(id.x * 2 + ((id.y + id.z + colour) & 1), id.yz);
  if (isEdge(p, n)) { return; }
  let i = cellIn(p, n);
  let row = n.x;
  let layer = n.x * n.y;
  let old = pressure[i];
  var below = old;
  if (p.y > 0) { below = pressure[i - row]; }
  let sum = pressure[i + 1] + pressure[i - 1] + pressure[i + row] + below + pressure[i + layer] + pressure[i - layer];
  pressure[i] = mix(old, (sum - want[i]) / 6, 1.15);
}
@compute @workgroup_size(4, 4, 4) fn relaxRed(@builtin(global_invocation_id) id: vec3u) { relax(id, 0); }
@compute @workgroup_size(4, 4, 4) fn relaxBlack(@builtin(global_invocation_id) id: vec3u) { relax(id, 1); }

// What is left over for the coarser grid, whose own answer starts again from 0.
@compute @workgroup_size(4, 4, 4)
fn coarsen(@builtin(global_invocation_id) id: vec3u) {
  let n = level.size;
  if (any(id >= level.half)) { return; }
  let row = n.x;
  let layer = n.x * n.y;
  var left = 0.0;
  for (var c = 0u; c < 8; c++) {
    let p = id * 2 + vec3u(corner(c));
    if (isEdge(p, n)) { continue; }
    let i = cellIn(p, n);
    let here = other[i];
    var below = here;
    if (p.y > 0) { below = other[i - row]; }
    left += want[i] + 6 * here - other[i + 1] - other[i - 1] - other[i + row] - below - other[i + layer] - other[i - layer];
  }
  let o = cellIn(id, level.half);
  scalarOut[o] = left * 0.5;
  pressure[o] = 0;
}

@compute @workgroup_size(4, 4, 4)
fn prolong(@builtin(global_invocation_id) id: vec3u) {
  let n = level.size;
  if (isEdge(id, n)) { return; }
  let top = vec3i(level.half) - 1;
  let spot = (vec3f(id) + 0.5) * 0.5 - 0.5;
  let base = floor(spot);
  let part = spot - base;
  var sum = 0.0;
  for (var i = 0u; i < 8; i++) {
    let share = mix(1 - part, part, vec3f(corner(i)));
    sum += share.x * share.y * share.z * other[cellIn(vec3u(clamp(vec3i(base) + corner(i), vec3i(0), top)), level.half)];
  }
  pressure[cellIn(id, n)] += sum;
}

@compute @workgroup_size(4, 4, 4)
fn project(@builtin(global_invocation_id) id: vec3u) {
  let n = P.grid;
  if (any(id >= n)) { return; }
  let i = cellIn(id, n);
  var v = textureLoad(vel, id, 0).xyz - want[i];
  if (id.x > 0) { v.x += want[i - 1]; }
  if (id.y > 0) { v.y += want[i - n.x]; } else { v.y = 0; }
  if (id.z > 0) { v.z += want[i - n.x * n.y]; }
  textureStore(fieldOut, id, vec4f(v, 0));
}

fn gasNow(uvw: vec3f) -> vec4f { return mix(at(gasGuess, uvw), at(gas, uvw), P.blend); }
fn smokeAt(uvw: vec3f) -> f32 {
  if (isInside(uvw) && hasGas(uvw)) { return gasNow(uvw).x; }
  return 0;
}
@compute @workgroup_size(4, 4, 4)
fn startLight(@builtin(global_invocation_id) id: vec3u) {
  textureStore(fieldOut, id, vec4f(smokeAt((vec3f(id) + 0.5) / size()) * HOP));
}
fn gathered(id: vec3u) -> vec2f {
  let uvw = (vec3f(id) + 0.5) / size();
  let sun = uvw + SUN * P.hop / box();
  let sky = uvw + vec3f(0, P.hop, 0) / box();
  var sum = textureLoad(velGuess, id, 0).xy;
  if (isInside(sun)) { sum.x += at(velGuess, sun).x; }
  if (isInside(sky)) { sum.y += at(velGuess, sky).y; }
  return sum;
}
@compute @workgroup_size(4, 4, 4)
fn gather(@builtin(global_invocation_id) id: vec3u) { textureStore(fieldOut, id, vec4f(gathered(id), 0, 0)); }
@compute @workgroup_size(4, 4, 4)
fn light(@builtin(global_invocation_id) id: vec3u) {
  let through = exp(-gathered(id) * THICKNESS * vec2f(0.6, 0.12));
  let sun = min(dot(pastBalls(toWorld((vec3f(id) + 0.5) / size())), vec3f(1.0 / 3)), 1);
  textureStore(fieldOut, id, vec4f(through.x * sun, through.y, 0, 0));
}

fn fireLight(p: vec3f) -> vec3f {
  let d = p - vec3f(0, 0.12, 0);
  return warm() * P.burnerOn * 0.009 / (dot(d, d) + 0.012);
}
fn crossBox(start: vec3f, dir: vec3f) -> vec2f {
  let a = (toWorld(vec3f(0)) - start) / dir;
  let b = (toWorld(vec3f(1)) - start) / dir;
  let low = min(a, b);
  let high = max(a, b);
  return vec2f(max(max(low.x, low.y), max(low.z, 0)), min(high.x, min(high.y, high.z)));
}
fn pastSmoke(p: vec3f, noise: f32) -> f32 {
  let span = crossBox(p + SUN * 0.001, SUN);
  let len = max(span.y - span.x, 0) / 24;
  var shade = 0.0;
  if (len > 0) {
    for (var i = 0; i < 24; i++) { shade += smokeAt(toUvw(p + SUN * (span.x + (f32(i) + noise) * len))); }
  }
  return exp(-shade * len * THICKNESS * 0.6);
}
fn backdrop(start: vec3f, dir: vec3f, noise: f32) -> vec3f {
  let c = mix(vec3f(.004, .005, .008), vec3f(.001, .0015, .003), saturate(dir.y * 2 + 0.4));
  if (dir.y > -0.001) { return c; }
  let p = start - dir * start.y / dir.y;
  let lit = 0.55 * pastSmoke(p, noise) * pastBalls(p) + 0.06 + fireLight(p);
  return mix(c, lit * 0.04, exp(-dot(p.xz, p.xz) * 0.35));
}

fn smokeAlong(start: vec3f, way: vec3f, end: f32, noise: f32) -> vec4f {
  // No part of a direction may be 0, as it is divided by.
  let dir = select(way, vec3f(1e-6), abs(way) < vec3f(1e-6));
  var span = crossBox(start, dir);
  span.y = min(span.y, end);
  // On a coarse grid, steps as long as its cells would show as stipple.
  let stride = (1.2 + 0.2 * P.hurry) / (max(P.cells, 85) * f32(FINE));
  let haze = select(2 * P.hurry, 2, P.skull > 0);
  let many = vec3f(bricks());
  let pace = many * dir / box();
  var smokes = SMOKE;
  var cores = CORE;
  let smoke = smokes[P.palette];
  let core = cores[P.palette];
  let fire = warm();
  var clear = 1.0;
  var glow = vec3f(0);
  var n = 0.0;
  for (var turn = 0; turn < 1200 && clear > 0.02; turn++) {
    let t = span.x + (n + noise) * stride;
    if (!(t < span.y)) { break; }
    n += 1;
    let p = start + dir * t;
    let uvw = toUvw(p);
    let spot = uvw * many;
    if (nearAt(vec3i(floor(spot))) < 2) {
      let exits = (floor(spot) + select(vec3f(0), vec3f(1), dir > vec3f(0)) - spot) / pace;
      n = floor(n - 1 + max(min(exits.x, min(exits.y, exits.z)), 0) / stride) + 1;
      continue;
    }
    let g = gasNow(uvw) * ease(0, 0.25, min(uvw.x, 1 - uvw.x)) * ease(0, 0.25, min(uvw.z, 1 - uvw.z));
    if (g.x + g.y < 0.004) { n += P.hurry; continue; }
    let leap = 1 + (1 + P.hurry) * (1 - clear) + haze * ease(0.16, 0.06, g.x + g.y);
    n += leap - 1;
    let soot = g.x * (1 - 0.93 * ease(0.1, 0.7, g.y));
    let cover = 1 - exp(-soot * THICKNESS * stride * leap);
    let through = at(velGuess, uvw).xy;
    let sun = through.x;
    let lit = sun * vec3f(1.0, .95, .88) + vec3f(.09, .11, .15) * mix(1.25 * through.y, 0.1 + sun, P.hollow) + fireLight(p);
    let hot = max(g.y - 0.15, 0);
    let dyed = g.zw / max(g.x, 1e-4);
    let colour = smoke * saturate(1 - dyed.x - dyed.y) + DYE0 * dyed.x + DYE1 * dyed.y;
    glow += clear * cover * colour * lit * 0.8;
    glow += clear * mix(fire, core, ease(0.5, 1.8, hot)) * hot * hot * 34 * stride * leap;
    clear *= 1 - cover;
  }
  return vec4f(glow, clear);
}

fn wisps(b: i32, inside: vec3f) -> f32 {
  let q = P.ballTurn[b];
  let p = inside + 2 * cross(-q.xyz, cross(-q.xyz, inside) + q.w * inside);
  let turn = p.y * 2.6 + f32(b) * 1.7;
  let s = sin(turn);
  let c = cos(turn);
  var a = vec3f(p.x * c - p.z * s, p.y, p.x * s + p.z * c);
  a += 0.22 * sin(a.yzx * 5 + f32(b) * 2.1) + 0.10 * sin(a.zxy * 11 + f32(b));
  let sheet = abs(a.x + 0.35 * sin(a.z * 3 + a.y * 2));
  let fine = 0.55 + 0.45 * sin(a.y * 9 + 3 * sin(a.z * 6));
  return (exp(-sheet * sheet * 260) * fine + 0.12 * exp(-sq(abs(a.z - 0.3) * 7)) * (1 - fine)) * (1 - ease(0.7, 0.95, length(p)));
}

struct Seen { @builtin(position) at: vec4f, @location(0) spot: vec2f }
@vertex
fn cover(@builtin(vertex_index) i: u32) -> Seen {
  let p = vec2f(f32(i & 1) * 4 - 1, f32(i >> 1) * 4 - 1);
  return Seen(vec4f(p, 0, 1), p);
}

@fragment
fn show(seen: Seen) -> @location(0) vec4f {
  let eye = P.eye;
  let dir = normalize(P.ahead + (seen.spot.x * P.aspect * P.right + seen.spot.y * P.up) * P.spread);
  let noise = fract(52.9829189 * fract(dot(floor(seen.at.xy), vec2f(0.06711056, 0.00583715))));
  let tall = P.pad0;                                    // The picture's height, in pixels.

  var hit = 1e9;
  var on = 0.0;
  var b = 0;
  for (var n = 0; n < i32(P.balls); n++) {
    let to = P.ballAt[n].xyz - eye;
    let along = dot(to, dir);
    let r = P.ballAt[n].w;
    let off = length(to - along * dir);
    let edge = saturate((r - off) * tall / (2 * P.spread * max(along, 0.01)) + 0.5);
    let t = along - sqrt(max(r * r - off * off, 0));
    if (along > 0 && edge > 0 && t < hit) { hit = t; on = edge; b = n; }
  }

  var front = vec4f(0, 0, 0, 1);
  var starts = array<vec3f, 3>(eye, eye, eye);
  var ways = array<vec3f, 3>(dir, dir, dir);
  var shares = array<vec3f, 3>(vec3f(1), vec3f(0), vec3f(0));
  var c = vec3f(0);
  if (on > 0) {
    front = smokeAlong(eye, dir, hit, noise);
    let r = P.ballAt[b].w;
    let middle = P.ballAt[b].xyz;
    let glass = glassOf(b);
    let p = eye + dir * hit;
    let normal = normalize(p - middle);
    let facing = saturate(-dot(normal, dir));
    let mirror = 0.04 + 0.96 * pow(1 - facing, 5);
    let inside = refract(dir, normal, 1 / 1.5);
    let path = 2 * r * saturate(-dot(normal, inside));
    let leaves = p + inside * path;
    let out = normalize(leaves - middle);
    let bent = refract(inside, -out, 1.5);
    let sun = pastSmoke(p, noise) * vec3f(1.0, .95, .88);
    let low = fireLight(p) + vec3f(.09, .11, .15);
    var clear = 1.0;
    var glow = vec3f(0);
    for (var i = 0; i < 32; i++) {
      let q = (p + inside * path * (f32(i) + noise) / 32 - middle) / r;
      let wisp = wisps(b, q);
      let cover = 1 - exp(-wisp * 5 * path / r / 32);
      let caught = 0.35 + 1.1 * sq(saturate(0.5 - 0.5 * dot(q, SUN)));
      glow += clear * cover * mix(glass, vec3f(1), 0.3 * wisp) * (sun * caught + low) * 0.45;
      clear *= 1 - cover;
    }
    let tint = pow(glass, vec3f(0.9 * path / r));
    let rim = pow(saturate(dot(out, -SUN)), 6);
    glow += clear * glass * (sun * (0.015 + 0.35 * rim) + low * 0.05);
    glow = glow * (1 - mirror) + sun * 3 * pow(saturate(dot(normal, normalize(SUN - dir))), 500);
    c = on * glow;
    starts[0] = p;
    shares[0] = vec3f(1 - on);
    starts[1] = leaves;
    ways[1] = bent;
    shares[1] = on * (1 - mirror) * clear * tint;
    starts[2] = p;
    ways[2] = reflect(dir, normal);
    shares[2] = vec3f(on * mirror);
  }
  for (var k = 0; k < 3; k++) {
    if (all(shares[k] < vec3f(0.004))) { continue; }
    let smoke = smokeAlong(starts[k], ways[k], 1e9, noise);
    c += shares[k] * smoke.rgb;
    if (smoke.a > 0.03) { c += shares[k] * smoke.a * backdrop(starts[k], ways[k], noise); }
  }
  c = c * front.a + front.rgb;
  c = pow(saturate(1 - exp(-1.5 * c)), vec3f(1 / 2.2));
  return vec4f(saturate(c + (noise - 0.5) / 255), 1);
}
`;
