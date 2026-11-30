import { describe, expect, it } from "vitest";
import { clampView, fitScale, fitView, isFitted, MAX_SCALE, panBy, STAGE_PAD, toggleView, wheelZoomFactor, zoomAt } from "@/lib/media/zoomView";

// A phone capture in a landscape stage: fits by height, at a quarter of its pixels.
const capture = { width: 1170, height: 2532 };
const stage = { width: 1200, height: 2532 / 4 + 2 * STAGE_PAD };

describe("zoomView", () => {
  it("fits a large picture inside the margin, centred on the axis it doesn't fill", () => {
    const view = fitView(capture, stage);
    expect(view.scale).toBeCloseTo(0.25);
    expect(view.y).toBeCloseTo(STAGE_PAD);
    expect(view.x).toBeCloseTo((stage.width - capture.width * 0.25) / 2);
  });

  it("never blows a small picture up to fit", () => {
    expect(fitScale({ width: 100, height: 50 }, stage)).toBe(1);
  });

  it("zooms about the point under the fingers: that pixel stays put", () => {
    const fitted = fitView(capture, stage);
    const point = { x: 600, y: 300 };
    const pixel = { x: (point.x - fitted.x) / fitted.scale, y: (point.y - fitted.y) / fitted.scale };
    const zoomed = zoomAt(fitted, 1, point, capture, stage);
    expect(zoomed.scale).toBe(1);
    expect(zoomed.x + pixel.x * zoomed.scale).toBeCloseTo(point.x);
    expect(zoomed.y + pixel.y * zoomed.scale).toBeCloseTo(point.y);
  });

  it("holds the floor at fitted and the ceiling at the max", () => {
    const fitted = fitView(capture, stage);
    expect(zoomAt(fitted, 0.01, { x: 0, y: 0 }, capture, stage)).toEqual(fitted);
    expect(zoomAt(fitted, 100, { x: 0, y: 0 }, capture, stage).scale).toBe(MAX_SCALE);
  });

  it("can't drag a zoomed picture past its edge", () => {
    const zoomed = zoomAt(fitView(capture, stage), 1, { x: 0, y: 0 }, capture, stage);
    const dragged = panBy(zoomed, 10_000, 10_000, capture, stage);
    expect(dragged.x).toBe(STAGE_PAD);
    expect(dragged.y).toBe(STAGE_PAD);
    const other = panBy(zoomed, -10_000, -10_000, capture, stage);
    expect(other.x).toBe(stage.width - STAGE_PAD - capture.width);
    expect(other.y).toBe(stage.height - STAGE_PAD - capture.height);
  });

  it("re-centres an axis the zoomed picture fits on again", () => {
    // Zoomed so it overflows the height but not the width.
    const view = clampView({ scale: 0.5, x: 0, y: -100 }, capture, stage);
    expect(view.x).toBeCloseTo((stage.width - capture.width * 0.5) / 2);
  });

  it("toggles fitted → its own pixels → fitted, and a small picture to twice its size", () => {
    const fitted = fitView(capture, stage);
    const full = toggleView(fitted, { x: 600, y: 300 }, capture, stage);
    expect(full.scale).toBe(1);
    expect(isFitted(full, capture, stage)).toBe(false);
    expect(toggleView(full, { x: 0, y: 0 }, capture, stage)).toEqual(fitted);

    const icon = { width: 64, height: 64 };
    expect(toggleView(fitView(icon, stage), { x: 600, y: 300 }, icon, stage).scale).toBe(2);
  });

  it("zooms in on a pinch apart (wheel up), out on one together, a mouse notch by a capped step", () => {
    expect(wheelZoomFactor(-4, 0)).toBeGreaterThan(1);
    expect(wheelZoomFactor(4, 0)).toBeLessThan(1);
    expect(wheelZoomFactor(-100, 0)).toBeCloseTo(Math.exp(0.25));
    // Firefox reports a notch in lines.
    expect(wheelZoomFactor(-1, 1)).toBeCloseTo(Math.exp(0.16));
  });
});
