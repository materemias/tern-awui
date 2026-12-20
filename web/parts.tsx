// Chat pieces with their own behavior: image thumbnails, todo lists, and prompts with actions.
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { post, type ChatEntry, type Img, type PromptVia, type TodoPhase } from "./api";
import { clock, todoSummary } from "./lib";

/** A short buzz confirming a tap that reached the desktop (Android; iOS ignores it). */
export function buzz(ms = 12) {
  navigator.vibrate?.(ms);
}

/** Copy: puts `text` on the clipboard and says so for a moment. */
export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }
  return (
    <button type="button" onClick={copy}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/** A status dot: working, blocked, idle; a shell without one. */
export function Dot({ state }: { state: string | undefined }) {
  return <span class={`dot dot-${state ?? "shell"}`} />;
}

/**
 * omp's π from its welcome screen: twelve by five terminal cells (1:2), the left leg's foot shaded.
 * Inside an `.omp-play` element it finishes the foot, stomps it and wiggles on hover (style.css).
 * `plus` puts a plus before it, as on the "+ omp" buttons.
 */
export function PiMark({ plus = false }: { plus?: boolean }) {
  const x = plus ? 9 : 0;
  return (
    <svg class="omp-logo" viewBox={`0 0 ${x + 12} 10`} aria-hidden="true">
      {plus && <path d="M0 4.2h6v1.6H0ZM2.2 2h1.6v6H2.2Z" fill="currentColor" />}
      <path d={`M${x} 0h12v2H${x}ZM${x + 3} 2h2v4h-2ZM${x + 7} 2h2v8h-2Z`} fill="currentColor" />
      <path class="omp-foot" d={`M${x + 3} 6h2v2h-2Z`} fill="currentColor" opacity=".4" />
    </svg>
  );
}

/**
 * Image thumbnails. A tap opens the full-screen view on `gallery`, every image of the turn, so
 * the others are a swipe (touch) or ‹ › and the arrow keys (desktop) away. The view is a history
 * entry holding the image's src: back closes it and stays in the session, forward reopens it.
 * `strip`: a prompt's images, small numbered squares in one row that scrolls sideways, numbered as
 * the prompt's `[Image #N, …]` names them. `showRef` gets the opener, for those names to call.
 */
export function Thumbs({
  images,
  gallery = images,
  strip = false,
  showRef,
}: {
  images: Img[];
  gallery?: Img[];
  strip?: boolean;
  showRef?: { current: ((i: Img) => void) | null };
}) {
  // The open image by src: the chat is rebuilt on every update, so objects and positions change.
  const [open, setOpen] = useState<string | null>(null);
  const start = open === null ? -1 : gallery.findIndex((g) => g.src === open);
  const shown = useRef(false);
  shown.current = open !== null;
  const close = () => {
    setOpen(null);
    if (typeof history.state?.lightbox === "string") history.back();
  };
  useEffect(() => {
    const onPop = () => {
      const src = history.state?.lightbox;
      setOpen(typeof src === "string" && images.some((i) => i.src === src) ? src : null);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [images]);
  // The open image left the turn (the transcript was rewound or rewritten): close, not show another.
  useEffect(() => {
    if (open !== null && start < 0) close();
  }, [open, start]);
  // Gone while open: take the view's history entry back off, or the next back would do nothing.
  useEffect(
    () => () => {
      if (shown.current && typeof history.state?.lightbox === "string") history.back();
    },
    [],
  );
  const show = (i: Img) => {
    history.pushState({ lightbox: i.src }, "");
    setOpen(i.src);
  };
  if (showRef) showRef.current = show;
  return (
    <div class={`thumbs${strip ? " strip" : ""}`} onClick={(e) => e.stopPropagation()}>
      {images.map((i, n) =>
        strip ? (
          <button key={n} type="button" class="thumb-tile" aria-label={`Image ${n + 1}`} onClick={() => show(i)}>
            <img class="thumb" src={i.src} loading="lazy" alt="" />
            {images.length > 1 && <b>{n + 1}</b>}
          </button>
        ) : (
          <img key={n} class="thumb" src={i.src} loading="lazy" alt="" onClick={() => show(i)} />
        ),
      )}
      {start >= 0 && <Lightbox images={gallery} start={start} close={close} />}
    </div>
  );
}

/** Two fingers' midpoint and spread. */
const fingers = (t: TouchList) => ({
  x: (t[0].clientX + t[1].clientX) / 2,
  y: (t[0].clientY + t[1].clientY) / 2,
  d: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
});
const MAX_ZOOM = 5;
// A pinch let go below this looks unzoomed, so it is: a zoomed view stops paging.
const MIN_ZOOM = 1.1;
const DOUBLE_TAP_ZOOM = 2.5;
// A touch that moves less than this is a tap; a second tap this soon and this near is a double tap.
const TAP_SLOP = 10;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 30;

/**
 * The full-screen view: one image per page in a snapping strip. Two fingers zoom the open image
 * (the WebView and the page don't), a double tap zooms in where it lands or back out, one finger
 * pans a zoomed image and the strip stops paging. Back, Escape or a tap beside the image closes it;
 * a tap on the image does nothing, so it can be half of a double tap.
 */
function Lightbox({ images, start, close }: { images: Img[]; start: number; close: () => void }) {
  const strip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  // The page shown or being scrolled to, ahead of the render: a quick second key press reads it.
  const page = useRef(start);
  // Where a ‹ › or arrow-key scroll is heading: the pages it passes on the way don't count.
  const target = useRef<number | null>(null);
  // The open page's zoom: its scale and its offset from the centre in px.
  const zoom = useRef({ s: 1, x: 0, y: 0 });
  const [zoomed, setZoomed] = useState(false);
  // The last touch sequence was no tap (a pinch, a drag, a long press): a click a browser may
  // still fire for it does not close the view.
  const noTap = useRef(false);
  // Mouse presses on the strip since the last touch: a double click counts only with both of its
  // presses here, not when its first one opened the view from a thumbnail, and never for a touch.
  const presses = useRef(0);
  // Kept inside the screen: a zoomed image's edge never pulls in past the strip's.
  const setZoom = (s: number, x: number, y: number, ease = false) => {
    const el = strip.current;
    const img = el?.children[page.current]?.querySelector("img");
    if (!el || !img) return;
    const bx = Math.max(0, (s * img.offsetWidth - el.clientWidth) / 2);
    const by = Math.max(0, (s * img.offsetHeight - el.clientHeight) / 2);
    const z = (zoom.current = { s, x: Math.min(bx, Math.max(-bx, x)), y: Math.min(by, Math.max(-by, y)) });
    img.classList.toggle("easing", ease);
    img.style.transform = s === 1 ? "" : `translate(${z.x}px, ${z.y}px) scale(${s})`;
    setZoomed(s > 1);
  };
  // A double tap or click at (px, py): zoomed in, it zooms out; else in, keeping that point in place.
  const toggleZoom = (px: number, py: number) => {
    const el = strip.current;
    if (!el) return;
    if (zoom.current.s > 1) return setZoom(1, 0, 0, true);
    const r = el.getBoundingClientRect();
    const k = 1 - DOUBLE_TAP_ZOOM;
    setZoom(DOUBLE_TAP_ZOOM, (px - r.left - r.width / 2) * k, (py - r.top - r.height / 2) * k, true);
  };
  useLayoutEffect(() => {
    const el = strip.current;
    if (el) el.scrollLeft = start * el.clientWidth;
  }, []);
  useEffect(() => {
    const el = strip.current!;
    let pinch: { s: number; d: number; cx: number; cy: number; qx: number; qy: number } | null = null;
    let pan: { x: number; y: number; px: number; py: number } | null = null;
    // This touch sequence used two fingers or moved past the slop, so it is no tap; where and when it went down.
    let gestured = false;
    let down = { x: 0, y: 0, t: 0 };
    let lastTap: { t: number; x: number; y: number } | null = null;
    // A pinch keeps the image point under the fingers' midpoint there; a pan follows the finger.
    const begin = (t: TouchList) => {
      pinch = pan = null;
      const z = zoom.current;
      if (t.length >= 2) {
        const f = fingers(t);
        // Two touches at one point have no spread to scale from yet: the next move starts it.
        if (!f.d) return;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        pinch = { s: z.s, d: f.d, cx, cy, qx: (f.x - cx - z.x) / z.s, qy: (f.y - cy - z.y) / z.s };
      } else if (t.length === 1 && z.s > 1) pan = { x: z.x, y: z.y, px: t[0].clientX, py: t[0].clientY };
    };
    const onStart = (e: TouchEvent) => {
      const t = e.touches;
      if (t.length === 1) {
        gestured = false;
        down = { x: t[0].clientX, y: t[0].clientY, t: e.timeStamp };
      } else gestured = true;
      begin(t);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches;
      if (t.length === 1 && Math.hypot(t[0].clientX - down.x, t[0].clientY - down.y) > TAP_SLOP) gestured = true;
      if (!pinch && t.length >= 2) begin(t);
      if (pinch && t.length >= 2) {
        const f = fingers(t);
        const s = Math.min(MAX_ZOOM, Math.max(1, (pinch.s * f.d) / pinch.d));
        setZoom(s, f.x - pinch.cx - s * pinch.qx, f.y - pinch.cy - s * pinch.qy);
      } else if (pan && t.length === 1) {
        // Within the slop it may be half of a double tap: the image stays put.
        if (!gestured) return;
        setZoom(zoom.current.s, pan.x + t[0].clientX - pan.px, pan.y + t[0].clientY - pan.py);
      } else return;
      if (e.cancelable) e.preventDefault();
    };
    const onEnd = (e: TouchEvent) => {
      if (pinch && zoom.current.s < MIN_ZOOM) setZoom(1, 0, 0);
      begin(e.touches);
      if (e.touches.length) return;
      const c = e.changedTouches[0];
      const tapped =
        e.type === "touchend" && !gestured && c && e.timeStamp - down.t < DOUBLE_TAP_MS && Math.hypot(c.clientX - down.x, c.clientY - down.y) <= TAP_SLOP;
      noTap.current = !tapped;
      if (!tapped) return void (lastTap = null);
      if (lastTap && e.timeStamp - lastTap.t < DOUBLE_TAP_MS && Math.hypot(c.clientX - lastTap.x, c.clientY - lastTap.y) < DOUBLE_TAP_SLOP) {
        lastTap = null;
        toggleZoom(c.clientX, c.clientY);
        // No click or dblclick after it where the browser lets it be cancelled; `onDblClick` skips touches anyway.
        if (e.cancelable) e.preventDefault();
      } else lastTap = { t: e.timeStamp, x: c.clientX, y: c.clientY };
    };
    // A turned phone resizes the image: the offset is kept inside the new screen.
    const onResize = () => {
      const z = zoom.current;
      if (z.s > 1) setZoom(z.s, z.x, z.y);
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    addEventListener("resize", onResize);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
      removeEventListener("resize", onResize);
    };
  }, []);
  // A mouse's double click; touch double taps are taken above.
  const onDblClick = (e: MouseEvent) => {
    if (presses.current >= 2) toggleZoom(e.clientX, e.clientY);
  };
  // A tap beside the image closes, zoomed or not; a pan that started there moved, so it is no tap.
  const onBackdrop = (e: MouseEvent) => {
    if (noTap.current || (e.target as Element).closest("img, button")) return;
    close();
  };
  const move = (by: number) => {
    const n = Math.min(images.length - 1, Math.max(0, page.current + by));
    if (n === page.current) return;
    if (zoom.current.s > 1) setZoom(1, 0, 0);
    page.current = target.current = n;
    setAt(n);
    const el = strip.current;
    // `?.`: happy-dom, the test DOM, has no scrollTo.
    el?.scrollTo?.({ left: n * el.clientWidth, behavior: "smooth" });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") move(-1);
      else if (e.key === "ArrowRight") move(1);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [images.length]);
  const onScroll = () => {
    const el = strip.current;
    if (!el?.clientWidth) return;
    const p = Math.round(el.scrollLeft / el.clientWidth);
    if (target.current !== null) {
      if (p !== target.current) return;
      target.current = null;
    }
    // A swipe that a second finger turned into a pinch can still change page: the zoom stays behind.
    if (p !== page.current && zoom.current.s > 1) setZoom(1, 0, 0);
    page.current = p;
    setAt(p);
  };
  // A swipe or a trackpad scroll takes over from a scroll still heading somewhere.
  const takeOver = () => void (target.current = null);
  const onPointerDown = (e: PointerEvent) => {
    takeOver();
    presses.current = e.pointerType === "touch" ? 0 : presses.current + 1;
  };
  return (
    <div class="lightbox" onClick={onBackdrop}>
      <div class={`lightbox-strip${zoomed ? " zoomed" : ""}`} ref={strip} onScroll={onScroll} onPointerDown={onPointerDown} onWheel={takeOver} onDblClick={onDblClick}>
        {images.map((i, n) => (
          <div key={n} class="lightbox-page">
            <img src={i.src} alt="" />
          </div>
        ))}
      </div>
      {images.length > 1 && (
        <>
          <button type="button" class="lightbox-nav prev" aria-label="Previous image" title="Previous image" disabled={at === 0} onClick={() => move(-1)}>
            ‹
          </button>
          <button type="button" class="lightbox-nav next" aria-label="Next image" title="Next image" disabled={at === images.length - 1} onClick={() => move(1)}>
            ›
          </button>
          <div class="lightbox-count">
            {at + 1} / {images.length}
          </div>
        </>
      )}
    </div>
  );
}

const TODO_MARK: Record<string, string> = { completed: "✓", in_progress: "▸", blocked: "!", pending: "○" };

/**
 * omp's todo list as a `todo` call left it. The newest one in the chat shows every task; older
 * ones show one progress line (tap for the list), so a long session isn't a wall of checklists.
 * The newest carries `data-newest`, where the working row's todo progress leads.
 */
export function Todo({ phases, full }: { phases: TodoPhase[]; full: boolean }) {
  // Follows `full` (a newer list collapses this one) until the user taps it.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? full;
  const { done, total, blocked, current } = todoSummary(phases);
  return (
    <div
      class="todo"
      data-newest={full || undefined}
      onClick={(e) => {
        e.stopPropagation();
        setToggled(!open);
      }}
    >
      <div class="todo-head">
        <span class="todo-count">
          {done}/{total}
        </span>
        {blocked > 0 && <span class="todo-blocked">{blocked} blocked</span>}
        <span class="todo-current">{current}</span>
      </div>
      {open &&
        phases.map((p, i) => (
          <div key={i} class="todo-phase">
            {phases.length > 1 && <div class="todo-phase-name">{p.name}</div>}
            {p.tasks.map((t, j) => (
              <div key={j} class={`todo-task st-${t.status}`}>
                <span class="todo-mark">{TODO_MARK[t.status] ?? "·"}</span>
                <span>
                  {t.content}
                  {t.blocker && <span class="todo-blocker"> — {t.blocker}</span>}
                </span>
              </div>
            ))}
          </div>
        ))}
    </div>
  );
}

/**
 * A prompt's text, clamped to six lines (style.css) with a fade when it runs longer. The first tap
 * on a clamped prompt shows all of it and goes no further, so it doesn't also open the actions.
 */
export function PromptText({ children }: { children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  // Measured after every render: streamed edits and late thumbnails change the height.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !all) setLong(el.scrollHeight > el.clientHeight + 1);
  });
  const folded = long && !all;
  return (
    <div
      ref={ref}
      class={`user-text${all ? "" : " clamp"}${folded ? " fade" : ""}`}
      onClick={(e) => {
        if (!folded) return;
        e.stopPropagation();
        setAll(true);
      }}
    >
      {children}
    </div>
  );
}

/** How omp names a pasted image in the prompt: `[Image #2, 990x943]`. */
export const IMAGE_REF = /\[Image #(\d+)(?:, \d+x\d+)?\]/g;

/** A prompt's text with each `[Image #N, …]` that has an image as a chip opening it; others stay text. */
export function withImageChips(text: string, images: Img[], show: (i: Img) => void): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let at = 0;
  for (const m of text.matchAll(IMAGE_REF)) {
    const img = images[Number(m[1]) - 1];
    if (!img) continue;
    out.push(text.slice(at, m.index));
    out.push(
      <button
        key={m.index}
        type="button"
        class="img-chip"
        title={m[0].slice(1, -1)}
        onClick={(e) => {
          e.stopPropagation();
          show(img);
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="3" width="12" height="10" rx="2" />
          <path d="m4 11 3-3 2 2 3-3" />
        </svg>
        {m[1]}
      </button>,
    );
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return out;
}

/** A prompt's lead: omp's `›`, or who sent it when it wasn't typed in the main session (`btw →`, `guest →`). */
export function PromptMark({ via }: { via?: PromptVia }) {
  if (via === "btw")
    return (
      <span class="user-mark via-mark" title="Sent from /btw">
        btw →
      </span>
    );
  if (via === "guest")
    return (
      <span class="user-mark via-mark" title="Sent by a collab guest">
        guest →
      </span>
    );
  return <span class="user-mark">›</span>;
}

/**
 * A prompt, with omp's per-prompt actions: time, Copy, and Rewind (back to before this prompt,
 * its text returning to the composer). They show on hover, or on a tap where there's no hover.
 * `rewind`: the session's omp can rewind (its extension registers the command). A prompt omp
 * wrote as its own row (`via`: a `/btw` steer, a skill, a guest's) has no Rewind: omp returns
 * only a typed prompt to the composer.
 */
export function UserMsg({
  entry,
  block,
  rewind: canRewind,
  gallery,
}: {
  entry: Extract<ChatEntry, { role: "user" }>;
  block: string;
  rewind: boolean;
  gallery?: Img[];
}) {
  const [open, setOpen] = useState(false);
  async function rewind() {
    if (!confirm("Rewind to before this prompt? Later turns leave the conversation (omp keeps them as a branch) and the prompt returns to the composer."))
      return;
    const err = await post(`/api/blocks/${block}/rewind`, { entry: entry.id });
    if (err) alert(`Rewind failed: ${err}`);
  }
  const showRef = useRef<((i: Img) => void) | null>(null);
  return (
    <div class={`msg user${open ? " acts-open" : ""}`} onClick={() => setOpen(!open)}>
      <PromptMark via={entry.via} />
      <div class="user-body">
        <PromptText>{withImageChips(entry.text, entry.images, (i) => showRef.current?.(i))}</PromptText>
        {entry.images.length > 0 && <Thumbs images={entry.images} gallery={gallery} strip showRef={showRef} />}
      </div>
      <div class="user-acts" onClick={(ev) => ev.stopPropagation()}>
        <span class="muted">{clock(entry.ts)}</span>
        {entry.text && <CopyButton text={entry.text} />}
        {entry.id && canRewind && !entry.via && (
          <button type="button" onClick={rewind}>
            Rewind
          </button>
        )}
      </div>
    </div>
  );
}
