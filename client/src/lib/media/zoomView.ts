// Where a picture sits in the media viewer's stage and how large: the math
// behind pinch, wheel and drag zoom, with no DOM of its own so every edge
// (the fitted floor, the ceiling, keeping a zoomed picture over the stage)
// is a plain function of sizes.

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** The picture's top-left corner in stage pixels, and how many of them one
 * of its own pixels takes. */
export interface ZoomView {
  scale: number;
  x: number;
  y: number;
}

/** Room kept between a picture and the stage's edge. */
export const STAGE_PAD = 16;
/** The deepest zoom, in the picture's own pixels: enough to read one. */
export const MAX_SCALE = 8;

/** The size that shows the whole picture: the stage less its margin, and
 * never past the picture's own pixels (a small one isn't blown up). */
export function fitScale(image: Size, stage: Size): number {
  if (image.width <= 0 || image.height <= 0) return 1;
  const room = Math.min((stage.width - 2 * STAGE_PAD) / image.width, (stage.height - 2 * STAGE_PAD) / image.height);
  return Math.min(1, Math.max(room, Number.EPSILON));
}

/** Fitted is the floor (smaller only shrinks the picture into a corner of
 * empty stage); the ceiling never sits below it. */
export function scaleBounds(image: Size, stage: Size): { min: number; max: number } {
  const min = fitScale(image, stage);
  return { min, max: Math.max(MAX_SCALE, min) };
}

/** Keeps a picture over the stage: an axis it fits on is centred, one it
 * overflows can't be dragged past its edge (plus the margin). */
export function clampView(view: ZoomView, image: Size, stage: Size): ZoomView {
  const { min, max } = scaleBounds(image, stage);
  const scale = Math.min(Math.max(view.scale, min), max);
  const axis = (pos: number, length: number, room: number): number => {
    const shown = length * scale;
    if (shown + 2 * STAGE_PAD <= room) return (room - shown) / 2;
    return Math.min(Math.max(pos, room - STAGE_PAD - shown), STAGE_PAD);
  };
  return { scale, x: axis(view.x, image.width, stage.width), y: axis(view.y, image.height, stage.height) };
}

/** The whole picture, centred. */
export function fitView(image: Size, stage: Size): ZoomView {
  return clampView({ scale: fitScale(image, stage), x: 0, y: 0 }, image, stage);
}

/** Whether the view is (as good as) the fitted one: nothing to pan, and a
 * swipe turns the page. */
export function isFitted(view: ZoomView, image: Size, stage: Size): boolean {
  return view.scale <= fitScale(image, stage) * 1.001;
}

/** Zooms to `scale`, keeping the picture's pixel under `point` where it is —
 * what makes a pinch or a wheel zoom into what is under the fingers. */
export function zoomAt(view: ZoomView, scale: number, point: Point, image: Size, stage: Size): ZoomView {
  const { min, max } = scaleBounds(image, stage);
  const next = Math.min(Math.max(scale, min), max);
  const k = next / view.scale;
  return clampView({ scale: next, x: point.x - (point.x - view.x) * k, y: point.y - (point.y - view.y) * k }, image, stage);
}

/** Moves the picture by a drag or a scroll, within its bounds. */
export function panBy(view: ZoomView, dx: number, dy: number, image: Size, stage: Size): ZoomView {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, image, stage);
}

/** What a click, a double tap or the zoom level does: a fitted picture goes
 * to its own pixels (twice that if it already fits at them), anything else
 * back to fitted. */
export function toggleView(view: ZoomView, point: Point, image: Size, stage: Size): ZoomView {
  if (!isFitted(view, image, stage)) return fitView(image, stage);
  const fit = fitScale(image, stage);
  return zoomAt(view, fit < 1 ? 1 : 2 * fit, point, image, stage);
}

/** How much a wheel event zooms by. A trackpad pinch arrives as many small
 * ctrl+wheel deltas, a mouse wheel notch as one large one: each tick is
 * capped so a notch is a step, not a jump to the ceiling. */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-Math.min(Math.max(px, -25), 25) * 0.01);
}

/** What the zoom buttons and the + − keys step by. */
export const ZOOM_STEP = Math.SQRT2;
