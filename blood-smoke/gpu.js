// The solver and the picture, on WebGPU: the web's copy of gpu3d/gpu.blood.

// The box, in cells of flow. Every size keeps it 1.875 x 1.5 x 1.875 units.
const DETAILS = {
  low: { grid: [80, 64, 80], cells: 128 / 3, levels: 5 },
  medium: { grid: [120, 96, 120], cells: 64, levels: 4 },
  high: { grid: [160, 128, 160], cells: 256 / 3, levels: 5 },
};
const GATHERS = 6, FIRST_HOP = 0.01;
const SLOT = 768, SLOTS = 48;

// What each pass is given, by binding number: t a texture, o one it writes, r a buffer it reads,
// w one it writes, u a uniform.
const PASSES = {
  empty: "5o",
  listBricks: "4r 14w 17w",
  traceGas: "0t 1t 4r 5o 15r",
  refineGas: "0t 1t 3t 4r 5o 10w 15r",
  spreadBricks: "11r 12r 13w",
  reachBricks: "11r 13w",
  traceFlow: "0t 5o",
  refineFlow: "0t 1t 2t 4r 5o",
  divergence: "0t 16w",
  relaxRed: "6w 7r 9u",
  relaxBlack: "6w 7r 9u",
  coarsen: "6w 7r 8r 9u 16w",
  prolong: "6w 8r 9u",
  project: "0t 5o 7r",
  startLight: "1t 3t 4r 5o",
  gather: "2t 5o",
  light: "2t 5o",
};
const SHOW = "1t 2t 3t 4r";

class Gpu {
  static async open(canvas) {
    if (!navigator.gpu) throw new Error("no-webgpu");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no-webgpu");
    const g = new Gpu();
    g.dev = await adapter.requestDevice();
    g.canvas = canvas;
    g.context = canvas.getContext("webgpu");
    g.format = navigator.gpu.getPreferredCanvasFormat();
    g.context.configure({ device: g.dev, format: g.format, alphaMode: "opaque" });
    await g.makePasses();
    g.makeFixed();
    return g;
  }

  layout(spec, visibility) {
    const kinds = {
      t: { texture: { sampleType: "float", viewDimension: "3d" } },
      o: { storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
      r: { buffer: { type: "read-only-storage" } },
      w: { buffer: { type: "storage" } },
      u: { buffer: { type: "uniform" } },
    };
    return this.dev.createBindGroupLayout({
      entries: spec.split(" ").map(s => ({ binding: parseInt(s), visibility, ...kinds[s.at(-1)] })),
    });
  }

  async makePasses() {
    const { dev } = this, both = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    const module = dev.createShaderModule({ code: SHADERS });
    this.shared = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: both, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 576 } },
        { binding: 1, visibility: both, sampler: { type: "filtering" } },
        { binding: 2, visibility: both, texture: { sampleType: "float", viewDimension: "3d" } },
      ],
    });
    this.pass = {};
    const jobs = Object.entries(PASSES).map(async ([name, spec]) => {
      const layout = this.layout(spec, GPUShaderStage.COMPUTE);
      const pipeline = await dev.createComputePipelineAsync({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [this.shared, layout] }),
        compute: { module, entryPoint: name },
      });
      this.pass[name] = { name, layout, pipeline, slots: spec.split(" ").map(s => parseInt(s)) };
    });
    const layout = this.layout(SHOW, GPUShaderStage.FRAGMENT);
    jobs.push(dev.createRenderPipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [this.shared, layout] }),
      vertex: { module, entryPoint: "cover" },
      fragment: { module, entryPoint: "show", targets: [{ format: this.format }] },
    }).then(pipeline => { this.pass.show = { name: "show", layout, pipeline, slots: SHOW.split(" ").map(s => parseInt(s)) }; }));
    await Promise.all(jobs);
  }

  makeFixed() {
    const { dev } = this;
    this.params = dev.createBuffer({ size: SLOT * SLOTS, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.staged = new ArrayBuffer(SLOT * SLOTS);
    this.slot = -1;
    const bones = dev.createTexture({ size: SKULL_SIZE, dimension: "3d", format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    dev.queue.writeTexture({ texture: bones }, unpackSkull(), { bytesPerRow: SKULL_SIZE[0], rowsPerImage: SKULL_SIZE[1] }, SKULL_SIZE);
    this.sharedGroup = dev.createBindGroup({
      layout: this.shared,
      entries: [
        { binding: 0, resource: { buffer: this.params, size: 576 } },
        { binding: 1, resource: dev.createSampler({ magFilter: "linear", minFilter: "linear" }) },
        { binding: 2, resource: bones.createView() },
      ],
    });
    // Half a brick to a group, so two groups a brick, and no bricks yet.
    this.noBricks = this.buffer(12, GPUBufferUsage.COPY_SRC);
    dev.queue.writeBuffer(this.noBricks, 0, new Uint32Array([0, 2, 1]));
    this.count = this.buffer(12, GPUBufferUsage.INDIRECT);
  }

  buffer(size, more = 0) {
    return this.dev.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | more });
  }

  // Makes every field, empty. False if there isn't the memory.
  async setDetail(name) {
    const { dev } = this, { grid, cells, levels } = DETAILS[name];
    for (const old of this.made ?? []) old.destroy();
    this.made = [];
    this.groups = new Map();
    this.ids = new Map();
    this.detail = name;
    this.grid = grid;
    this.cells = cells;
    dev.pushErrorScope("out-of-memory");
    const keep = x => (this.made.push(x), x);
    const field = size => {
      const t = keep(dev.createTexture({ size, dimension: "3d", format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING }));
      return { view: t.createView(), size };
    };
    const buf = n => keep(this.buffer(n * 4));
    const fine = grid.map(n => n * 2), many = this.bricksOf = grid.map(n => n / 4);
    const all = many[0] * many[1] * many[2];
    this.vel = [field(grid), field(grid)];
    this.velGuess = field(grid);
    this.light = [field(grid), field(grid)];
    this.gas = [field(fine), field(fine)];
    this.gasGuess = field(fine);
    this.bricks = [buf(all), buf(all)];
    this.beside = buf(all);
    this.near = buf(all);
    this.list = buf(all);
    this.levels = [];
    for (let i = 0; i < levels; i++) {
      const size = grid.map(n => n >> i), n = size[0] * size[1] * size[2];
      const info = keep(dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
      dev.queue.writeBuffer(info, 0, new Uint32Array([...size, 0, ...size.map(s => s >> 1), 0]));
      this.levels.push({ size, info, p: buf(n), div: buf(n) });
    }
    return !(await dev.popErrorScope());
  }

  idOf(x) {
    if (!this.ids.has(x)) this.ids.set(x, this.ids.size);
    return this.ids.get(x);
  }
  group(pass, given) {
    const key = pass.name + given.map(x => this.idOf(x)).join();
    let made = this.groups.get(key);
    if (!made) {
      made = this.dev.createBindGroup({
        layout: pass.layout,
        entries: given.map((x, i) => ({ binding: pass.slots[i], resource: x.view ?? { buffer: x } })),
      });
      this.groups.set(key, made);
    }
    return made;
  }

  // Commands. `given` has what a pass is given, in the order of its bindings.
  begin() { this.encoder ??= this.dev.createCommandEncoder(); }
  writer() { this.begin(); return (this.open ??= this.encoder.beginComputePass()); }
  pause() { this.open?.end(); this.open = null; this.begin(); }
  setup(name, given) {
    const pass = this.pass[name], w = this.writer();
    w.setPipeline(pass.pipeline);
    w.setBindGroup(0, this.sharedGroup, [this.slot * SLOT]);
    w.setBindGroup(1, this.group(pass, given));
    return w;
  }
  fill(name, size, ...given) { this.setup(name, given).dispatchWorkgroups(...size.map(n => Math.ceil(n / 4))); }
  zero(buffer) { this.pause(); this.encoder.clearBuffer(buffer); }

  setParams(p) {
    this.slot++;
    if (this.slot >= SLOTS) throw new Error("too many steps at once");
    const f = new Float32Array(this.staged, this.slot * SLOT, 144), u = new Uint32Array(this.staged, this.slot * SLOT, 144);
    u.set(this.grid, 0);
    f[3] = p.dt;
    const put = (at, v, last) => { f.set(v, at); f[at + 3] = last; };
    put(4, p.eye, p.wind);
    put(8, p.right, p.burner);
    put(12, p.up, p.held);
    put(16, p.ahead, p.aspect);
    put(20, p.mouse, 0);
    u[23] = p.palette;
    put(24, p.push, 0);
    u[27] = p.seed;
    put(28, p.ringAt, p.ring);
    put(32, p.aim, this.cells);
    f.set([p.blend, p.skull, p.skullYaw, p.thin, p.hollow, p.spread, p.balls, p.hop, p.hurry, this.canvas.height, 0, 0], 36);
    f.set(p.ballAt, 48);
    f.set(p.ballSpeed, 80);
    f.set(p.ballTurn, 112);
  }

  submit() {
    this.pause();
    this.dev.queue.writeBuffer(this.params, 0, this.staged, 0, (this.slot + 1) * SLOT);
    this.dev.queue.submit([this.encoder.finish()]);
    this.encoder = null;
    this.slot = -1;
  }

  clear() {
    for (const f of [this.vel[0], ...this.gas, this.gasGuess, this.velGuess]) this.fill("empty", f.size, f);
    for (const b of [...this.bricks, this.near, this.levels[0].p]) this.zero(b);
  }

  findBricks() {
    this.pause();
    this.encoder.copyBufferToBuffer(this.noBricks, 0, this.count, 0, 12);
    this.fill("listBricks", this.bricksOf, this.near, this.list, this.count);
  }
  onBricks(name, ...given) { this.setup(name, given).dispatchWorkgroupsIndirect(this.count, 0); }

  startStep(steered) {
    const { grid, vel, levels: [top] } = this;
    if (steered) this.zero(top.p);
    else {
      this.fill("divergence", grid, vel[0], top.div);
      this.solve();
      this.fill("project", grid, vel[0], vel[1], top.p);
      vel.reverse();
    }
    this.findBricks();
    this.onBricks("traceGas", vel[0], this.gas[0], this.near, this.gasGuess, this.list);
    this.fill("traceFlow", grid, vel[0], this.velGuess);
  }

  finishStep() {
    const { grid, vel, gas, bricks, near } = this;
    this.zero(bricks[1]);
    this.findBricks();
    this.onBricks("refineGas", vel[0], gas[0], this.gasGuess, near, gas[1], bricks[1], this.list);
    gas.reverse();
    bricks.reverse();
    this.fill("spreadBricks", this.bricksOf, bricks[0], bricks[1], this.beside);
    this.fill("reachBricks", this.bricksOf, this.beside, near);
    this.fill("refineFlow", grid, vel[0], gas[0], this.velGuess, near, vel[1]);
    vel.reverse();
  }

  solve() {
    const { levels } = this, last = levels.length - 1;
    for (let i = 0; i < last; i++) {
      const a = levels[i], b = levels[i + 1];
      this.relax(a, 1);
      this.fill("coarsen", b.size, b.p, a.div, a.p, a.info, b.div);
    }
    this.relax(levels[last], 8);
    for (let i = last - 1; i >= 0; i--) {
      this.fill("prolong", levels[i].size, levels[i].p, levels[i + 1].p, levels[i].info);
      this.relax(levels[i], 2);
    }
  }
  relax({ size: [w, h, d], p, div, info }, times) {
    for (let i = 0; i < times; i++) for (const name of ["relaxRed", "relaxBlack"]) this.fill(name, [Math.ceil(w / 2), h, d], p, div, info);
  }

  castLight(p) {
    const { grid, light } = this;
    this.fill("startLight", grid, this.gas[0], this.gas[1], this.near, light[0]);
    for (let i = 0, hop = FIRST_HOP; i < GATHERS; i++, hop *= 2) {
      this.setParams({ ...p, hop });
      this.fill(i + 1 === GATHERS ? "light" : "gather", grid, light[0], light[1]);
      light.reverse();
    }
  }

  show() {
    this.pause();
    const pass = this.pass.show;
    const r = this.encoder.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" }],
    });
    r.setPipeline(pass.pipeline);
    r.setBindGroup(0, this.sharedGroup, [this.slot * SLOT]);
    r.setBindGroup(1, this.group(pass, [this.gas[0], this.light[0], this.gas[1], this.near]));
    r.draw(3);
    r.end();
  }
}
