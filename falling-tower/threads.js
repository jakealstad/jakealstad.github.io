// GitHub Pages cannot send the two headers that let a page share memory between threads. This worker adds them, so that the physics gets
// its helpers. The page loads once more on the first visit; where a browser refuses, the game runs on one thread.
if (typeof document === "undefined") {
  addEventListener("install", () => skipWaiting());
  addEventListener("activate", (e) => e.waitUntil(clients.claim()));
  addEventListener("fetch", (e) => {
    if (e.request.mode !== "navigate") return;
    e.respondWith(fetch(e.request).then((r) => {
      if (r.type === "opaqueredirect" || !r.ok) return r;
      const headers = new Headers(r.headers); headers.set("Cross-Origin-Opener-Policy", "same-origin"); headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
    }));
  });
} else if (!crossOriginIsolated && navigator.serviceWorker) {
  const once = () => { try { if (sessionStorage.getItem("threads")) return; sessionStorage.setItem("threads", "1"); } catch { return; } location.reload(); };
  if (navigator.serviceWorker.controller) once(); else navigator.serviceWorker.addEventListener("controllerchange", once);
  navigator.serviceWorker.register(document.currentScript.src).catch(() => {});
}
