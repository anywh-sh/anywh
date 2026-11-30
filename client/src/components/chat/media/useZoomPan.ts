import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  clampView,
  fitView,
  isFitted,
  panBy,
  toggleView,
  wheelZoomFactor,
  zoomAt,
  ZOOM_STEP,
  type Point,
  type Size,
  type ZoomView,
} from "@/lib/media/zoomView";

/** A horizontal swipe at least this long, and mostly sideways, turns the page. */
const SWIPE_MIN_PX = 60;
/** Movement under this is still a tap or a click, not a drag. */
const TAP_SLOP_PX = 6;
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

/** Safari's own pinch event (macOS trackpad, iOS): not in the DOM typings. */
type GestureEvent = Event & { scale: number; clientX: number; clientY: number };

interface Drag {
  pointerType: string;
  origin: Point;
  last: Point;
  startedAt: number;
  /** Fitted when the finger went down: nothing to pan, a swipe turns the page. */
  fittedAtStart: boolean;
  moved: boolean;
  /** A second finger joined at some point: no tap, no swipe. */
  pinched: boolean;
}

interface Pinch {
  view: ZoomView;
  mid: Point;
  distance: number;
}

export interface ZoomPan {
  /** Attach to the stage: the box the picture is laid out in. */
  stageRef: (element: HTMLDivElement | null) => void;
  /** The pointer handlers for the stage. */
  stageHandlers: {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
  };
  /** The file's picture loaded: its own pixels. */
  setImage: (fileKey: string, size: Size | null) => void;
  /** The picture's own pixels, once it loaded. */
  image: Size | null;
  /** Where the picture is drawn, once both it and the stage are measured. */
  view: ZoomView | null;
  fitted: boolean;
  dragging: boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  /** Fitted ↔ the picture's own pixels, about the stage's centre. */
  toggle: () => void;
  fit: () => void;
}

/**
 * Pinch, wheel and drag zoom for the media viewer's stage. Every way a
 * platform says "zoom" lands here: a touch pinch (pointer events, iOS and
 * touch screens), a trackpad pinch (ctrl+wheel in Chromium/WebView2 and
 * Firefox, Safari's gesture events in WKWebView), ctrl+wheel on a mouse, a
 * double tap, a click. Zoomed in, one finger or the mouse drags the picture
 * and a two-finger scroll pans it; fitted, a sideways swipe calls `onSwipe`.
 *
 * Everything is kept per `fileKey`: the next file starts fitted, and isn't
 * drawn at the last one's size while it loads.
 *
 * `enabled` is false for anything but a loaded picture: the stage then only
 * turns pages on a swipe and leaves every other gesture (a video's own
 * controls) alone.
 */
export function useZoomPan({ fileKey, enabled, onSwipe }: { fileKey: string; enabled: boolean; onSwipe: (delta: number) => void }): ZoomPan {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<Size | null>(null);
  const [loaded, setLoaded] = useState<{ fileKey: string; size: Size | null }>({ fileKey, size: null });
  // null: fitted, and following the stage as it resizes.
  const [zoomed, setZoomed] = useState<{ fileKey: string; view: ZoomView | null }>({ fileKey, view: null });
  const image = loaded.fileKey === fileKey ? loaded.size : null;
  const view = zoomed.fileKey === fileKey ? zoomed.view : null;
  const [dragging, setDragging] = useState(false);

  // What gesture handlers read: events can arrive faster than renders, so
  // the latest values live here, written as they change.
  const live = useRef({ stage: null as Size | null, image: null as Size | null, view: null as ZoomView | null, enabled, onSwipe });
  useEffect(() => {
    live.current.enabled = enabled;
    live.current.onSwipe = onSwipe;
  }, [enabled, onSwipe]);
  const keyRef = useRef(fileKey);
  useEffect(() => {
    if (keyRef.current === fileKey) return;
    keyRef.current = fileKey;
    live.current.view = null;
  }, [fileKey]);
  // Back on a file whose size is still known, gestures work before (or
  // without) another load.
  useEffect(() => {
    live.current.image = image;
  }, [image]);

  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<Drag | null>(null);
  const pinch = useRef<Pinch | null>(null);
  const lastTap = useRef<{ at: number; point: Point } | null>(null);

  // A new stage is a new file or a reopened viewer: it opens fitted, not
  // at a zoom left from the last time this file was shown. The picture's
  // size stays: it is the same file's (and its load may already be in).
  const stageRef = useCallback((element: HTMLDivElement | null): void => {
    setStage(element);
    if (!element) return;
    live.current.view = null;
    setZoomed({ fileKey: "", view: null });
  }, []);

  /** The view as drawn now, or null before anything is measured. */
  const shown = useCallback((): ZoomView | null => {
    const { stage, image, view } = live.current;
    if (!stage || !image) return null;
    return view ? clampView(view, image, stage) : fitView(image, stage);
  }, []);

  const apply = useCallback((next: ZoomView): void => {
    const { stage, image } = live.current;
    const settled = stage && image && isFitted(next, image, stage) ? null : next;
    live.current.view = settled;
    setZoomed({ fileKey: keyRef.current, view: settled });
  }, []);

  const setImage = useCallback((key: string, size: Size | null): void => {
    live.current.image = size;
    live.current.view = null;
    setLoaded({ fileKey: key, size });
    setZoomed({ fileKey: key, view: null });
  }, []);

  const zoomAround = useCallback(
    (factor: number, point?: Point): void => {
      const current = shown();
      const { stage, image } = live.current;
      if (!current || !stage || !image) return;
      apply(zoomAt(current, current.scale * factor, point ?? { x: stage.width / 2, y: stage.height / 2 }, image, stage));
    },
    [apply, shown],
  );

  const toggleAt = useCallback(
    (point?: Point): void => {
      const current = shown();
      const { stage, image } = live.current;
      if (!current || !stage || !image) return;
      apply(toggleView(current, point ?? { x: stage.width / 2, y: stage.height / 2 }, image, stage));
    },
    [apply, shown],
  );

  // The stage's size, and the gestures that need a listener React can't
  // give: a wheel or a Safari gesture is only cancellable from a
  // non-passive listener, and cancelling it is what keeps the webview from
  // zooming or scrolling the whole page instead.
  useEffect(() => {
    if (!stage) return;
    const measure = (): void => {
      const size = { width: stage.clientWidth, height: stage.clientHeight };
      live.current.stage = size;
      setStageSize(size);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(stage);

    const at = (event: { clientX: number; clientY: number }): Point => {
      const rect = stage.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    let gesture: { view: ZoomView; point: Point } | null = null;

    const onWheel = (event: WheelEvent): void => {
      if (!live.current.enabled) return;
      const current = shown();
      const { stage: size, image } = live.current;
      if (!current || !size || !image) return;
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        // Safari reports the same pinch as a gesture; don't count it twice.
        if (gesture) return;
        apply(zoomAt(current, current.scale * wheelZoomFactor(event.deltaY, event.deltaMode), at(event), image, size));
        return;
      }
      if (isFitted(current, image, size)) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1;
      // A mouse wheel held with shift scrolls sideways where the platform
      // doesn't already swap the axes.
      const dx = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX;
      const dy = event.shiftKey && event.deltaX === 0 ? 0 : event.deltaY;
      apply(panBy(current, -dx * unit, -dy * unit, image, size));
    };

    const onGestureStart = (event: Event): void => {
      if (!live.current.enabled) return;
      event.preventDefault();
      // On iOS the fingers are pointers too, and the pinch is theirs.
      const current = shown();
      if (pointers.current.size > 0 || !current) return;
      gesture = { view: current, point: at(event as GestureEvent) };
    };
    const onGestureChange = (event: Event): void => {
      if (!live.current.enabled) return;
      event.preventDefault();
      const { stage: size, image } = live.current;
      if (!gesture || !size || !image) return;
      apply(zoomAt(gesture.view, gesture.view.scale * (event as GestureEvent).scale, gesture.point, image, size));
    };
    const onGestureEnd = (event: Event): void => {
      if (live.current.enabled) event.preventDefault();
      gesture = null;
    };

    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart);
    stage.addEventListener("gesturechange", onGestureChange);
    stage.addEventListener("gestureend", onGestureEnd);
    return () => {
      observer?.disconnect();
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
      stage.removeEventListener("gestureend", onGestureEnd);
    };
  }, [stage, apply, shown]);

  function localPoint(event: ReactPointerEvent<HTMLDivElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function beginPinch(): void {
    const [a, b] = [...pointers.current.values()];
    const current = shown();
    if (!a || !b || !current) return;
    pinch.current = { view: current, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1) };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const point = localPoint(event);
    pointers.current.set(event.pointerId, point);
    if (live.current.enabled) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // A pointer the platform already released: nothing to capture.
      }
    }
    if (pointers.current.size === 1) {
      const current = shown();
      const { stage: size, image } = live.current;
      drag.current = {
        pointerType: event.pointerType,
        origin: point,
        last: point,
        startedAt: event.timeStamp,
        fittedAtStart: !current || !size || !image || isFitted(current, image, size),
        moved: false,
        pinched: false,
      };
    } else if (pointers.current.size === 2 && live.current.enabled) {
      if (drag.current) drag.current.pinched = true;
      beginPinch();
    }
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!pointers.current.has(event.pointerId)) return;
    const point = localPoint(event);
    pointers.current.set(event.pointerId, point);
    const { stage: size, image, enabled: zoomable } = live.current;
    const gesture = drag.current;
    if (!gesture) return;
    if (Math.hypot(point.x - gesture.origin.x, point.y - gesture.origin.y) > TAP_SLOP_PX) gesture.moved = true;
    if (!zoomable || !size || !image) return;

    if (pinch.current && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const start = pinch.current;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scaled = zoomAt(start.view, start.view.scale * (Math.hypot(a.x - b.x, a.y - b.y) / start.distance), start.mid, image, size);
      // The fingers moving together carry the picture with them.
      apply(panBy(scaled, mid.x - start.mid.x, mid.y - start.mid.y, image, size));
      return;
    }

    if (pointers.current.size === 1 && !gesture.fittedAtStart) {
      const current = shown();
      if (current) apply(panBy(current, point.x - gesture.last.x, point.y - gesture.last.y, image, size));
      if (gesture.moved) setDragging(true);
    }
    gesture.last = point;
  }

  function onPointerEnd(event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void {
    if (!pointers.current.has(event.pointerId)) return;
    const point = pointers.current.get(event.pointerId)!;
    pointers.current.delete(event.pointerId);
    const gesture = drag.current;

    if (pointers.current.size === 1) {
      // A pinch lost a finger: the one left goes on dragging from where it is.
      pinch.current = null;
      const [rest] = [...pointers.current.values()];
      if (gesture && rest) {
        const current = shown();
        const { stage: size, image } = live.current;
        gesture.last = rest;
        gesture.fittedAtStart = !current || !size || !image || isFitted(current, image, size);
      }
      return;
    }
    if (pointers.current.size > 1) {
      beginPinch();
      return;
    }

    pinch.current = null;
    drag.current = null;
    setDragging(false);
    if (!gesture || cancelled || gesture.pinched) return;

    if (gesture.moved) {
      if (gesture.pointerType === "mouse" || !gesture.fittedAtStart) return;
      const dx = point.x - gesture.origin.x;
      const dy = point.y - gesture.origin.y;
      if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy) * 1.5) live.current.onSwipe(dx < 0 ? 1 : -1);
      return;
    }

    if (!live.current.enabled) return;
    // A click zooms in and out, as the cursor says; a finger needs two taps,
    // so one tap stays free (and a page turn isn't mistaken for a zoom).
    if (gesture.pointerType === "mouse") {
      toggleAt(point);
      return;
    }
    const previous = lastTap.current;
    if (previous && event.timeStamp - previous.at <= DOUBLE_TAP_MS && Math.hypot(point.x - previous.point.x, point.y - previous.point.y) <= DOUBLE_TAP_PX) {
      lastTap.current = null;
      toggleAt(point);
    } else {
      lastTap.current = { at: event.timeStamp, point };
    }
  }

  const shownView = stageSize && image ? (view ? clampView(view, image, stageSize) : fitView(image, stageSize)) : null;

  return {
    stageRef,
    stageHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event) => onPointerEnd(event, false),
      onPointerCancel: (event) => onPointerEnd(event, true),
      // The window losing the pointer mid-drag (alt-tab) sends no pointerup.
      onLostPointerCapture: (event) => onPointerEnd(event, true),
    },
    setImage,
    image,
    view: shownView,
    fitted: !shownView || !stageSize || !image || isFitted(shownView, image, stageSize),
    dragging,
    zoomIn: () => zoomAround(ZOOM_STEP),
    zoomOut: () => zoomAround(1 / ZOOM_STEP),
    toggle: () => toggleAt(),
    fit: () => {
      live.current.view = null;
      setZoomed({ fileKey: keyRef.current, view: null });
    },
  };
}
