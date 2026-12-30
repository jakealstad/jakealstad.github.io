// The page: fingers, buttons, and the loop that keeps the smoke moving at its own pace.
{
  const $ = id => document.getElementById(id);
  const canvas = $("view");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const c = new Controls();
  let balls = new Balls(), gpu = null, tool = "smoke";

  // ---- What is remembered on this phone.
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("smoke") ?? "{}") ?? {}; } catch {}
  const save = () => { try { localStorage.setItem("smoke", JSON.stringify(saved)); } catch {} };
  c.palette = [0, 1, 2, 3].includes(saved.palette) ? saved.palette : 0;
  let choice = saved.detail in DETAILS ? saved.detail : "auto";

  // ---- Fingers. One uses the tool; two turn and zoom.
  const fingers = new Map();
  let start = null, pinch = null;
  const spot = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, far: Math.max(Math.hypot(a[0] - b[0], a[1] - b[1]), 20) };
  };

  canvas.addEventListener("pointerdown", e => {
    if (fingers.size >= 2) return;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    const at = spot(e);
    fingers.set(e.pointerId, at);
    sheet(false);
    if (fingers.size === 2 || e.button === 2) {
      // The first finger was not using the tool after all.
      c.held = false;
      start = null;
      pinch = fingers.size === 2 ? spread() : { x: at[0], y: at[1], far: 1 };
      return;
    }
    start = at;
    if (tool === "smoke") c.press(...at);
  });
  canvas.addEventListener("pointermove", e => {
    if (!fingers.has(e.pointerId)) return;
    const at = spot(e);
    fingers.set(e.pointerId, at);
    if (pinch) {
      const now = fingers.size === 2 ? spread() : { x: at[0], y: at[1], far: 1 };
      c.turn(now.x - pinch.x, now.y - pinch.y);
      c.wantZoom = clamp(c.wantZoom * pinch.far / now.far, 0.25, 2.5);
      pinch = now;
    } else if (start && tool === "smoke") c.drag(...at);
  });
  const lift = done => e => {
    if (!fingers.delete(e.pointerId)) return;
    c.held = false;
    if (done && start) {
      const at = spot(e);
      if (tool === "ring") c.fire(...start, at[0] - start[0], at[1] - start[1]);
      if (tool === "marble") c.throwAt(...at);
      if (tool !== "smoke") $("hint").classList.add("gone");
    }
    start = null;
    // The finger left after a pinch does nothing until it is lifted too.
    pinch = null;
    showState();
  };
  canvas.addEventListener("pointerup", lift(true));
  canvas.addEventListener("pointercancel", lift(false));
  canvas.addEventListener("contextmenu", e => e.preventDefault());
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    c.wantZoom = clamp(c.wantZoom * Math.exp(e.deltaY * 0.001), 0.25, 2.5);
  }, { passive: false });
  // Or the browser takes a swipe for a scroll, and swallows the next tap on a button.
  for (const kind of ["touchstart", "touchmove"]) canvas.addEventListener(kind, e => e.preventDefault(), { passive: false });
  // Safari zooms the page for a pinch unless told not to.
  document.addEventListener("gesturestart", e => e.preventDefault());

  // ---- Buttons.
  const HINTS = {
    smoke: "Drag to paint smoke. Two fingers turn and zoom.",
    ring: "Swipe to fire a smoke ring.",
    marble: "Tap to throw a marble.",
  };
  let hinting = 0;
  function hint(text) {
    $("hint").textContent = text;
    $("hint").classList.remove("gone");
    clearTimeout(hinting);
    hinting = setTimeout(() => $("hint").classList.add("gone"), 5000);
  }
  function sheet(open) {
    $("sheet").hidden = !open;
    $("more").setAttribute("aria-expanded", open);
  }
  const press = (id, on) => $(id).setAttribute("aria-pressed", on);
  function showState() {
    for (const b of document.querySelectorAll("[data-tool]")) b.setAttribute("aria-pressed", b.dataset.tool === tool);
    for (const b of document.querySelectorAll("[data-palette]")) b.setAttribute("aria-pressed", +b.dataset.palette === c.palette);
    press("freeze", c.frozen || c.heldStill);
    press("pause", c.paused);
    press("burner", c.burner);
    press("slow", c.slow);
    $("wind").value = c.wind;
    $("windNow").textContent = c.wind === 0 ? "Still" : `${Math.abs(c.wind)} ${c.wind < 0 ? "left" : "right"}`;
    $("detail").value = choice;
  }
  const on = (id, act) => $(id).addEventListener("click", () => { act(); showState(); });
  for (const b of document.querySelectorAll("[data-tool]")) b.addEventListener("click", () => { tool = b.dataset.tool; hint(HINTS[tool]); showState(); });
  for (const b of document.querySelectorAll("[data-palette]")) b.addEventListener("click", () => { c.palette = saved.palette = +b.dataset.palette; save(); showState(); });
  on("skull", () => { c.gatherSkull(); hint("Throw a marble through it once it has formed."); });
  on("pair", () => c.firePair(!calm));
  on("freeze", () => c.toggleFreeze());
  on("more", () => sheet($("sheet").hidden));
  on("pause", () => c.togglePause());
  on("burner", () => { c.burner = !c.burner; if (c.burner) c.resume(); });
  on("slow", () => { c.slow = !c.slow; });
  on("clear", () => c.wipe());
  on("home", () => c.home());
  $("wind").addEventListener("input", e => { c.wind = +e.target.value; showState(); });
  $("detail").addEventListener("change", async e => {
    choice = saved.detail = e.target.value;
    save();
    sheet(false);
    if (gpu) await settle();
  });

  // ---- The loop.
  const SCALES = [0.5, 0.65, 0.8, 1, 1.25, 1.5];
  let size = 3, load = 0, hurry = 0, frames = 0, changed = 0, slowFor = 0;
  let last = 0, owed = 0, midway = false, taken = 0, halves = 0;
  let waiting = 0, lastDone = 0, ready = false, turn = 0;

  function fit() {
    const w = Math.max(16, Math.round(canvas.clientWidth * SCALES[size])), h = Math.max(16, Math.round(canvas.clientHeight * SCALES[size]));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }

  // Trades detail for speed by how long the GPU takes over a frame, in milliseconds.
  function pace(ms) {
    load = Math.max(ms, load * 0.95);
    hurry = clamp(hurry + clamp((load - 13) * 0.03, -0.02, 0.08), 0, 1);
    if (frames - changed < 45) return;
    if (load > 18 && hurry >= 1 && size > 0) { size--; changed = frames; load = 0; }
    else if (load < 8 && hurry === 0 && size < SCALES.length - 1) { size++; changed = frames; load = 0; }
    slowFor = load > 26 && size === 0 ? slowFor + 1 : 0;
    if (slowFor > 90 && choice === "auto" && gpu.detail !== "low") { slowFor = 0; useDetail("low"); }
  }

  function halfStep(p) {
    if (midway) { balls.step(p.dt); balls.place(p, 1); }
    gpu.setParams(p);
    if (midway) gpu.finishStep(); else gpu.startStep(p.skull > 0);
    midway = !midway;
  }

  function frame(now) {
    requestAnimationFrame(frame);
    // Never more than two frames behind, or fingers would feel late.
    if (!ready || waiting >= 2) return;
    const passed = Math.max((now - last) / 1000, 0), still = c.stopped, was = c.frozen;
    last = now;
    if (!still) owed = Math.min(owed + passed / (c.slow ? SLOWDOWN : 1), STEP * MAX_STEPS);
    c.pass(Math.min(passed, 0.1));
    if (was !== c.frozen) showState();
    halves = Math.floor(owed / HALF + 1e-6);
    owed = Math.max(owed - halves * HALF, 0);
    const steps = (halves + midway) >> 1;
    taken = (taken + steps) % 1_000_000;
    if (c.clear) { c.clear = false; gpu.setParams(c.params(1, 1, 0, 0)); gpu.clear(); }
    if (c.sweep) { c.sweep = false; balls = new Balls(); }
    const p = c.params(canvas.clientWidth, canvas.clientHeight, steps, taken);
    p.hurry = hurry;
    if (c.throwing) { c.throwing = false; balls.throwAt(p); }
    balls.place(p, 1);
    for (let i = 0; i < halves; i++) halfStep(p);
    // Shown part way between the last two steps, so motion is smooth at any frame rate.
    p.blend = (owed + (midway ? HALF : 0)) / STEP;
    if (balls.near(0.5, 0.45)) c.breakSkull();
    balls.place(p, p.blend);
    if (halves > 1 || (halves === 1 && midway === p.skull > 0) || still || c.slow) gpu.castLight(p);
    fit();
    gpu.setParams(p);
    gpu.show();
    send();
    frames++;
  }

  function send() {
    const sent = performance.now(), mine = turn;
    gpu.submit();
    waiting++;
    gpu.dev.queue.onSubmittedWorkDone().then(() => {
      if (mine !== turn) return;
      waiting--;
      const done = performance.now();
      pace(done - Math.max(sent, lastDone));
      lastDone = done;
    }, () => {});
  }

  // Runs the burner unseen for a moment, so there is a plume from the first frame. Returns the
  // milliseconds a step took.
  async function warmUp(steps) {
    let from = 0;
    for (let i = 0; i < steps; i++) {
      const p = c.params(1, 1, 1, i);
      balls.place(p, 1);
      halfStep(p);
      halfStep(p);
      if (i % 5 === 4) {
        gpu.submit();
        await gpu.dev.queue.onSubmittedWorkDone();
        if (i === 9) from = performance.now();
      }
    }
    return (performance.now() - from) / (steps - 10);
  }

  async function useDetail(name) {
    ready = false;
    turn++;
    waiting = 0;
    midway = false;
    owed = 0;
    let fits = await gpu.setDetail(name);
    while (!fits && name !== "low") {
      name = name === "high" ? "medium" : "low";
      fits = await gpu.setDetail(name);
    }
    if (!fits) throw new Error("memory");
    const ms = c.burner ? await warmUp(40) : 0;
    Object.assign(window, { smokeState: { detail: name, stepMs: ms } });
    load = 0;
    changed = frames;
    last = performance.now();
    ready = true;
    return ms;
  }

  // A medium grid is about 3.4 times the work of a low one, and must leave time for the picture.
  async function settle() {
    if (choice !== "auto") return useDetail(choice);
    if (await useDetail("low") < 1.8) await useDetail("medium");
  }

  function fail(why) {
    ready = false;
    $("start").hidden = false;
    $("start").classList.add("bad");
    $("startTitle").textContent = why === "no-webgpu" ? "This browser can't run the smoke" : "The smoke stopped";
    $("startText").textContent = why === "no-webgpu"
      ? "It needs WebGPU. On an iPhone or iPad, use iOS 26 or later and open this page in Safari. On Android, open it in an up-to-date Chrome."
      : "Your phone may be short of graphics memory. Close some other apps, then reload the page.";
  }

  let tries = 0;
  async function boot() {
    try {
      gpu = await Gpu.open(canvas);
      gpu.dev.addEventListener("uncapturederror", e => console.error(e.error.message));
      // Phones take the GPU back from pages left in the background.
      gpu.dev.lost.then(() => { ready = false; turn++; if (tries++ < 3) boot(); else fail("lost"); });
      await settle();
      $("start").hidden = true;
      hint(HINTS[tool]);
    } catch (e) {
      console.error(e);
      fail(e.message);
    }
  }

  showState();
  requestAnimationFrame(frame);
  boot();
}
