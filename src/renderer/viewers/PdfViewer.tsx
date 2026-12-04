import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import type { Rect } from '../../core/link';
import { Icon } from '../icons';
import { Loading } from '../Loading';
import { CiteButton } from './CiteButton';
import { openPdf, pdfjs, textInRect } from './pdf';
import { centred, glide, isGliding, pulse, settled, showTravel } from './travel';
import type { CiteMark, ViewerProps } from './types';

interface Size {
  w: number;
  h: number;
}

const GAP = 14;
const PAD = 16;
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export function PdfViewer({ data, path, reveal, onCite, handle, marks, onMark, onPlace, children }: ViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [labels, setLabels] = useState<string[] | null>(null);
  const [fit, setFit] = useState<'width' | 'page' | null>('width');
  const [scale, setScale] = useState(1);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [areaMode, setAreaMode] = useState(false);
  const [area, setArea] = useState<{ page: number; rect: Rect } | null>(null);
  /** The words inside the drawn box, ready for the link to quote when it is cited. */
  const [areaText, setAreaText] = useState<string | null>(null);
  const [cited, setCited] = useState<{ page: number; rect?: Rect } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<{ page: number; y?: number; h?: number; until: number } | null>(null);
  /** When the pages were first laid out on screen (0 until then): later jumps glide. */
  const readySince = useRef(0);

  useEffect(() => {
    let cancelled = false;
    // The file changed on disk (or another version was picked) while it is open: the pages stay on
    // screen until the new ones are ready, and the view comes back to the same spot on the same page.
    const keep = doc ? placeNow() : null;
    setError(null);
    openPdf(data)
      .then(async (d) => {
        if (cancelled) return;
        const first = (await d.getPage(1)).getViewport({ scale: 1 });
        const labels = await d.getPageLabels().catch(() => null);
        if (cancelled) return;
        if (keep) pendingScroll.current = { page: Math.min(keep.page, d.numPages), y: keep.y, until: Date.now() + 1500 };
        setSizes(Array.from({ length: d.numPages }, () => ({ w: first.width, h: first.height })));
        setLabels(labels);
        setDoc(d);
        // Every page is first laid out at page 1's size, and learns its own when drawn. A PDF whose
        // pages differ (a cover, a landscape table, scans) would then shift under a long jump, so
        // the real sizes are read in the background straight away, a batch at a time.
        let found: { i: number; w: number; h: number }[] = [];
        const flush = () => {
          if (cancelled || !found.length) return;
          const batch = found;
          found = [];
          setSizes((prev) => {
            const next = prev.slice();
            let changed = false;
            for (const f of batch)
              if (next[f.i] && (Math.abs(next[f.i].w - f.w) > 0.5 || Math.abs(next[f.i].h - f.h) > 0.5)) {
                next[f.i] = { w: f.w, h: f.h };
                changed = true;
              }
            return changed ? next : prev;
          });
        };
        let last = performance.now();
        for (let i = 2; i <= d.numPages && !cancelled; i++) {
          const v = await d
            .getPage(i)
            .then((p) => p.getViewport({ scale: 1 }))
            .catch(() => null);
          if (v && (Math.abs(v.width - first.width) > 0.5 || Math.abs(v.height - first.height) > 0.5)) found.push({ i: i - 1, w: v.width, h: v.height });
          if (performance.now() - last > 250) {
            flush();
            last = performance.now();
          }
        }
        flush();
      })
      .catch((e) => !cancelled && setError(String(e?.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [data]);

  // Fit to width / page when the pane resizes.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !sizes.length || !fit) return;
    const apply = () => {
      if (el.clientWidth === 0) return; // hidden tab
      const s = sizes[Math.max(0, page - 1)] ?? sizes[0];
      const byWidth = (el.clientWidth - PAD * 2 - 4) / s.w;
      const byPage = (el.clientHeight - PAD * 2) / s.h;
      setScale(Math.max(0.2, fit === 'width' ? byWidth : Math.min(byWidth, byPage)));
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit, sizes, doc]);

  const offsets = useMemo(() => {
    const out: number[] = [];
    let y = PAD;
    for (const s of sizes) {
      out.push(y);
      y += s.h * scale + GAP;
    }
    return out;
  }, [sizes, scale]);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const pageRef = useRef(page);
  pageRef.current = page;

  // A cited area (y and height h) is centred in the view; a position alone (y) goes near the top;
  // a page alone shows the top of the page.
  const targetTop = (p: number, y?: number, h?: number) => {
    const offs = offsetsRef.current;
    const idx = Math.min(Math.max(1, p), offs.length) - 1;
    const s = scaleRef.current;
    if (y !== undefined && h) return centred(scrollRef.current?.clientHeight ?? 0, offs[idx] + y * s, offs[idx] + (y + h) * s);
    return offs[idx] + (y !== undefined ? Math.max(0, y * s - 60) : -8);
  };
  /** The page at the top of the view and how far down it is, in the units links use (as targetTop reads them). */
  function placeNow(): { page: number; y: number } | null {
    const el = scrollRef.current;
    const offs = offsetsRef.current;
    if (!el || !offs.length || el.clientHeight === 0) return null;
    let i = 0;
    while (i + 1 < offs.length && offs[i + 1] <= el.scrollTop) i++;
    return { page: i + 1, y: Math.max(0, (el.scrollTop - offs[i] + 60) / scaleRef.current) };
  }
  const applyScroll = (p: number, y?: number, h?: number) => {
    const el = scrollRef.current;
    if (!el || !offsetsRef.current.length || el.clientHeight === 0) return;
    el.scrollTop = targetTop(p, y, h);
  };

  // Hidden tabs lose their scroll position; restore the page when shown again.
  const hiddenRef = useRef(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    hiddenRef.current = el.clientWidth === 0;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === 0) hiddenRef.current = true;
      else if (hiddenRef.current) {
        hiddenRef.current = false;
        const pending = pendingScroll.current;
        if (pending && Date.now() < pending.until) applyScroll(pending.page, pending.y, pending.h);
        else applyScroll(pageRef.current);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A jump stays "pending" briefly so layout changes right after it (fit-to-width, page
  // sizes arriving) re-apply it instead of losing it.
  const scrollToPage = (p: number, y?: number, h?: number) => {
    pendingScroll.current = { page: p, y, h, until: Date.now() + 1500 };
    applyScroll(p, y, h);
  };

  /** True while a glide is travelling: it aims at its target itself, and nothing else may move the view. */
  const gliding = useRef(false);
  /** The layout the view was last placed in, so a change keeps the same spot on the same page. */
  const laidOut = useRef<{ offsets: number[]; scale: number } | null>(null);

  useLayoutEffect(() => {
    const pending = pendingScroll.current;
    const el = scrollRef.current;
    const before = laidOut.current;
    laidOut.current = { offsets, scale };
    if (gliding.current && el && isGliding(el)) return;
    gliding.current = false;
    if (pending && Date.now() < pending.until) applyScroll(pending.page, pending.y, pending.h);
    else if (doc && offsets.length && el && el.clientHeight > 0 && before && before.offsets.length === offsets.length) {
      // Page sizes learnt later (or a new scale): the same spot on the same page stays in view.
      let i = 0;
      while (i + 1 < before.offsets.length && before.offsets[i + 1] <= el.scrollTop) i++;
      el.scrollTop = offsets[i] + ((el.scrollTop - before.offsets[i]) / before.scale) * scale;
    } else if (doc && offsets.length) applyScroll(page);
    if (doc && offsets.length && !readySince.current && (el?.clientHeight ?? 0) > 0) readySince.current = performance.now();
  }, [offsets]);
  useEffect(() => {
    readySince.current = 0;
  }, [doc]);

  // A link is followed once. The document reopening (changed on disk, another version) leaves the
  // view where the reader has taken it since, not back at the last link.
  const revealDone = useRef<typeof reveal>(undefined);
  useEffect(() => {
    if (!reveal || !doc || reveal === revealDone.current) return;
    revealDone.current = reveal;
    const { loc } = reveal;
    if (loc.page && reveal.follow) {
      // Keeping the sides of a comparison together: the same page and position, nothing marked.
      scrollToPage(loc.page, loc.viewrect?.y);
    } else if (loc.page) {
      if (reveal.draw) {
        // Picking the place again: the box it has now is drawn, ready to be replaced.
        setCited(null);
        setArea(loc.viewrect ? { page: loc.page, rect: loc.viewrect } : null);
        setAreaMode(true);
      } else {
        setCited({ page: loc.page, rect: loc.viewrect });
        setArea(null);
      }
      const el = scrollRef.current;
      // A tab just brought to the front has lost its scroll place, so there is nowhere to glide
      // from: it jumps, the same way as a first open.
      if (el && !hiddenRef.current && settled(el, readySince.current) && offsetsRef.current.length) {
        // Already reading this PDF: glide to the new place and show where it is.
        pendingScroll.current = null;
        const to = targetTop(loc.page, loc.viewrect?.y, loc.viewrect?.h);
        const mid = el.clientHeight / 2;
        const name = (n: number) => `p ${labels?.[n - 1] ?? n}`;
        // The target is worked out afresh on every frame: pages passed on the way report their real
        // sizes, which moves everything below them. Arrived, it stays pending for a moment, so sizes
        // that report late (or the scale changing with them) still land it on the place.
        const at = { page: loc.page, y: loc.viewrect?.y, h: loc.viewrect?.h };
        gliding.current = true;
        const ms = glide(
          el,
          { top: () => targetTop(at.page, at.y, at.h) },
          () => {
            gliding.current = false;
            scrollToPage(at.page, at.y, at.h);
          },
        );
        if (!ms) gliding.current = false;
        // Already there: no travel to show, just a pulse on what is cited.
        if (ms === null) pulse(el);
        else showTravel(el.parentElement!, (el.scrollTop + mid) / el.scrollHeight, (to + mid) / el.scrollHeight, name(pageRef.current), name(loc.page), ms);
      } else scrollToPage(loc.page, loc.viewrect?.y, loc.viewrect?.h);
    }
  }, [reveal, doc]);

  useEffect(() => setPageInput(labels?.[page - 1] ?? String(page)), [page, labels]);

  const placeTimer = useRef<number | undefined>(undefined);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0) return;
    if (onPlace) {
      clearTimeout(placeTimer.current);
      placeTimer.current = window.setTimeout(() => {
        // The page at the top of the view, and how far down it is (in the units links use).
        const offs = offsetsRef.current;
        let i = 0;
        while (i + 1 < offs.length && offs[i + 1] <= el.scrollTop) i++;
        const y = Math.max(0, (el.scrollTop - offs[i] + 60) / scaleRef.current);
        onPlace({ page: i + 1, viewrect: { x: 0, y: Math.round(y), w: 0, h: 0 } });
      }, 120);
    }
    const mark = el.scrollTop + el.clientHeight * 0.3;
    let p = 1;
    for (let i = 0; i < offsets.length; i++) if (offsets[i] <= mark) p = i + 1;
    if (p !== page) setPage(p);
  };

  const goToInput = () => {
    const v = pageInput.trim();
    let target: number | undefined;
    if (v.startsWith('#')) target = parseInt(v.slice(1), 10);
    else if (labels) {
      const i = labels.indexOf(v);
      if (i >= 0) target = i + 1;
    }
    if (target === undefined && /^\d+$/.test(v)) target = parseInt(v, 10);
    if (target && doc) scrollToPage(Math.min(target, doc.numPages));
  };

  const zoom = (dir: 1 | -1 | 0) => {
    const next = dir === 0 ? 1 : dir > 0 ? ZOOMS.find((z) => z > scale + 0.01) : [...ZOOMS].reverse().find((z) => z < scale - 0.01);
    if (next) {
      setFit(null);
      setScale(next);
    }
  };
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  useEffect(() => {
    if (!area) return setAreaText(null);
    let cancelled = false;
    void textInRect(data, area.page, area.rect).then((t) => !cancelled && setAreaText(t || null));
    return () => {
      cancelled = true;
    };
  }, [area, data]);

  const selectionQuote = (): { text: string; page?: number } | null => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !scrollRef.current?.contains(sel.anchorNode)) return null;
    const pageEl = (sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement)?.closest('[data-page]');
    return { text: sel.toString(), page: pageEl ? Number(pageEl.getAttribute('data-page')) : undefined };
  };

  useEffect(() => {
    handle({
      zoom: (dir) => zoomRef.current(dir),
      citeTarget: () => {
        if (!doc) return null;
        const q = selectionQuote();
        const p = area?.page ?? q?.page ?? page;
        return {
          loc: area ? { page: area.page, viewrect: area.rect } : { page: p },
          // Selected text wins; a box with nothing selected quotes what it was drawn around.
          quote: q?.text ?? (area ? areaText ?? undefined : undefined),
          pageLabel: labels?.[p - 1] && labels[p - 1] !== String(p) ? labels[p - 1] : undefined,
        };
      },
    });
    return () => handle(null);
  }, [doc, area, areaText, page, labels]);

  useEffect(() => {
    if (!areaMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAreaMode(false);
        setArea(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [areaMode]);

  if (error) return <div className="empty"><h3>This PDF couldn't be opened</h3><div>{error}</div></div>;

  return (
    <>
      <div className="toolbar">
        {children}
        <button className="icon" title="Previous page" onClick={() => scrollToPage(page - 1)}><Icon name="chevLeft" /></button>
        <input
          className="page-input"
          value={pageInput}
          onChange={(e) => setPageInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && goToInput()}
          onFocus={(e) => e.target.select()}
          title="Type a printed page (66) or a file page (#82)"
        />
        <span className="muted">of {doc?.numPages ?? '…'}</span>
        <button className="icon" title="Next page" onClick={() => scrollToPage(page + 1)}><Icon name="chevRight" /></button>
        <div className="sep" />
        <button className="icon" title="Zoom out" onClick={() => zoom(-1)}><Icon name="zoomOut" /></button>
        <select
          value={fit ?? String(scale)}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'width' || v === 'page') setFit(v);
            else {
              setFit(null);
              setScale(Number(v));
            }
          }}
        >
          <option value="width">Fit width</option>
          <option value="page">Fit page</option>
          {ZOOMS.map((z) => <option key={z} value={String(z)}>{Math.round(z * 100)}%</option>)}
          {!fit && !ZOOMS.includes(scale) && <option value={String(scale)}>{Math.round(scale * 100)}%</option>}
        </select>
        <button className="icon" title="Zoom in" onClick={() => zoom(1)}><Icon name="zoomIn" /></button>
        <div className="sep" />
        <button
          className={'icon' + (areaMode ? ' active' : '')}
          title="Highlight an area (drag a box over a figure or table)"
          onClick={() => setAreaMode(!areaMode)}
        >
          <Icon name="area" /> Area
        </button>
        {area && <button className="icon" title="Clear the box" onClick={() => setArea(null)}><Icon name="x" /></button>}
        <div className="spacer" />
        <CiteButton
          icon="pdf"
          label={area ? 'Cite area' : 'Cite page'}
          onCite={onCite}
          embed={{ label: 'Insert picture', icon: 'image', title: area ? 'Show a picture of this box in the note' : 'Show a picture of this page in the note (draw a box with Area for part of it)' }}
        />
      </div>
      <div className="pdf-scroll" ref={scrollRef} onScroll={onScroll}>
        {!doc && <Loading name={path.split(/[\\/]/).pop() || 'the PDF'} opening />}
        <div className="pdf-pages">
          {doc &&
            sizes.map((s, i) => (
              <PdfPage
                key={i}
                doc={doc}
                index={i + 1}
                size={s}
                scale={scale}
                onSize={(size) =>
                  setSizes((prev) => (prev[i].w === size.w && prev[i].h === size.h ? prev : prev.map((p, j) => (j === i ? size : p))))
                }
                areaMode={areaMode}
                area={area?.page === i + 1 ? area.rect : undefined}
                cited={cited?.page === i + 1 ? cited.rect ?? 'page' : undefined}
                marks={marks?.filter((m) => m.loc.page === i + 1)}
                onMark={onMark}
                onArea={(rect) => {
                  setArea({ page: i + 1, rect });
                  setCited(null);
                  setAreaMode(false);
                }}
              />
            ))}
        </div>
      </div>
    </>
  );
}

interface PageProps {
  doc: PDFDocumentProxy;
  index: number;
  size: Size;
  scale: number;
  onSize(s: Size): void;
  areaMode: boolean;
  area?: Rect;
  cited?: Rect | 'page';
  onArea(r: Rect): void;
  marks?: CiteMark[];
  onMark?(m: CiteMark): void;
}

function PdfPage({ doc, index, size, scale, onSize, areaMode, area, cited, onArea, marks, onMark }: PageProps) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const pageRef = useRef<PDFPageProxy | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    (async () => {
      const page = pageRef.current ?? (await doc.getPage(index));
      pageRef.current = page;
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      if (Math.abs(base.width - size.w) > 0.5 || Math.abs(base.height - size.h) > 0.5) onSize({ w: base.width, h: base.height });
      const viewport = page.getViewport({ scale });
      const dpr = window.devicePixelRatio || 1;
      const canvas = canvasRef.current!;
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      task = page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
      await task.promise.catch(() => undefined);
      if (cancelled) return;
      const text = textRef.current!;
      text.replaceChildren();
      const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
      await layer.render().catch(() => undefined);
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [visible, scale, doc, index]);

  const toPage = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  };

  const boxStyle = (r: Rect) => ({ left: r.x * scale, top: r.y * scale, width: r.w * scale, height: r.h * scale });

  return (
    <div
      ref={ref}
      data-page={index}
      className={'pdf-page' + (areaMode ? ' area-mode' : '')}
      style={{ width: size.w * scale, height: size.h * scale, ['--scale-factor' as string]: scale, ['--total-scale-factor' as string]: scale }}
      onMouseDown={(e) => {
        if (!areaMode || e.button !== 0) return;
        e.preventDefault();
        const p = toPage(e);
        setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
      }}
      onMouseMove={(e) => {
        if (!drag) return;
        const p = toPage(e);
        setDrag({ ...drag, x1: p.x, y1: p.y });
      }}
      onMouseUp={() => {
        if (!drag) return;
        const rect = { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) };
        setDrag(null);
        if (rect.w > 4 && rect.h > 4) onArea(rect);
      }}
    >
      <canvas ref={canvasRef} />
      <div className="textLayer" ref={textRef} />
      {drag && <div className="area-box" style={boxStyle({ x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) })} />}
      {area && <div className="area-box" style={boxStyle(area)} />}
      {cited && cited !== 'page' && <div className="area-box cited" style={boxStyle(cited)} />}
      {cited === 'page' && <div className="area-box cited" style={{ inset: 0, background: 'transparent', borderWidth: 3 }} />}
      {marks?.map((m, i) => (
        <div key={i}>
          {m.loc.viewrect && <div className="cite-outline" style={boxStyle(m.loc.viewrect)} />}
          <div
            className="cite-marker"
            style={{ right: 6, top: (m.loc.viewrect ? m.loc.viewrect.y * scale : 6) + i * 2 }}
            title={`Cited in ${m.note.slice(1)}: ${m.label}`}
            onMouseDown={(e) => {
              e.stopPropagation();
              onMark?.(m);
            }}
          >
            <Icon name="bookmark" size={15} />
          </div>
        </div>
      ))}
    </div>
  );
}
