// The Render overlay: path-traces the current view (web/render.ts, a separate bundle loaded on
// first use) and lets you download the PNG. While it's open it owns the keyboard.
import type { RenderJob, RenderProgress, RenderSession } from "./render";
import { escapeHtml } from "./shared";

type RenderModule = typeof import("./render");
let mod: Promise<RenderModule> | null = null;
const RENDER_JS = "/js/render.js";
const load = () => (mod ??= import(RENDER_JS) as Promise<RenderModule>);

const MAX_SAMPLES = 256;

export function openRender(job: RenderJob, file: string, onClose: () => void) {
  const el = document.createElement("div");
  el.className = "render-view";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-label", "Render");
  el.tabIndex = -1;
  el.innerHTML = `<div class="render-stage"><canvas width="${job.width}" height="${job.height}"></canvas></div>
<div class="render-bar"><span class="render-status">Loading the renderer…</span>
<button class="btn primary" data-act="save" disabled title="Download the image as it is now (Enter)">Download PNG <kbd>↵</kbd></button>
<button class="btn" data-act="close" title="Close (Esc)">Close <kbd>Esc</kbd></button></div>`;
  // the page behind can't take focus or clicks while this is open
  const behind = [...document.body.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !c.inert);
  for (const c of behind) c.inert = true;
  document.body.append(el);
  const canvas = el.querySelector("canvas")!;
  const status = el.querySelector<HTMLElement>(".render-status")!;
  const saveBtn = el.querySelector<HTMLButtonElement>('[data-act="save"]')!;
  let session: RenderSession | null = null;
  let closed = false;

  const secs = (ms: number) => (ms < 10000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + " s";
  const show = (p: RenderProgress) => {
    if (closed) return;
    status.textContent =
      p.done ? `Done · ${MAX_SAMPLES} samples in ${secs(p.ms)}`
      : p.stage === "building" ? "Preparing the scene…"
      : p.stage === "compiling" ? "Compiling shaders (first render only takes a moment)…"
      : `Rendering · ${Math.floor(p.samples)} / ${MAX_SAMPLES} samples · ${secs(p.ms)}`;
    if (p.stage === "rendering" || p.done) saveBtn.disabled = false;
  };

  async function save() {
    if (!session || saveBtn.disabled) return;
    let blob: Blob;
    try {
      blob = await session.snapshot();
    } catch (err) {
      console.error(err);
      status.textContent = "Couldn't save the image. Try again.";
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function close() {
    if (closed) return;
    closed = true;
    session?.dispose();
    window.removeEventListener("keydown", onKey, true);
    for (const c of behind) c.inert = false;
    el.remove();
    onClose();
  }
  function onKey(e: KeyboardEvent) {
    e.stopImmediatePropagation(); // the viewer behind doesn't react
    const onOtherButton = document.activeElement instanceof HTMLButtonElement && document.activeElement !== saveBtn;
    if (e.key === "Escape") close();
    else if ((e.key === "Enter" && !onOtherButton) || ((e.metaKey || e.ctrlKey) && e.key === "s")) {
      if (!e.repeat) save();
    } else return;
    e.preventDefault();
  }
  window.addEventListener("keydown", onKey, true);
  el.addEventListener("click", (e) => {
    const act = (e.target as Element).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "save") save();
    else if (act === "close") close();
  });
  el.focus();

  load()
    .then(async (m) => {
      if (closed) return;
      if (!m.webgpuAvailable()) throw new Error("this browser has no WebGPU");
      const s = await m.startRender(canvas, job, MAX_SAMPLES, show);
      if (closed) s.dispose();
      else session = s;
    })
    .catch((err: unknown) => {
      console.error(err);
      if (closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      status.innerHTML = /WebGPU/.test(msg)
        ? "Rendering needs WebGPU: use a recent Chrome, Edge or Safari."
        : `Couldn't render (${escapeHtml(msg)}).`;
    });
}
