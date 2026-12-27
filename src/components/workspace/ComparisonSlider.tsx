"use client";

import React, { useState, useRef, useEffect } from "react";
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  SplitSquareVertical,
  Eye,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { Rect } from "@/lib/watermark/types";

interface ComparisonSliderProps {
  originalUrl: string;
  cleanedUrl: string;
  /** Full-resolution image size, which `watermarkRegion` is measured in */
  dimensions: { width: number; height: number };
  watermarkRegion?: Rect | null;
}

/**
 * Zoom level and image position. `x` and `y` are the distance from the viewport
 * centre to the image centre, in percent of the unzoomed preview size, so the
 * view survives a window resize.
 */
interface View {
  zoom: number;
  x: number;
  y: number;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 5;
const FOCUS_ZOOM = 4;
const MAX_PREVIEW_HEIGHT = 500;
const FIT_VIEW: View = { zoom: 1, x: 0, y: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Keeps the image under the viewport centre so it cannot be dragged away. */
function clampView({ zoom, x, y }: View): View {
  if (zoom <= 1) return { zoom, x: 0, y: 0 };
  const limit = 50 * zoom;
  return { zoom, x: clamp(x, -limit, limit), y: clamp(y, -limit, limit) };
}

/** Changes the zoom while the image point at `anchor` stays where it is. */
function zoomAt(view: View, nextZoom: number, anchor = { x: 0, y: 0 }): View {
  const zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
  const ratio = zoom / view.zoom;
  return clampView({
    zoom,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  });
}

export function ComparisonSlider({
  originalUrl,
  cleanedUrl,
  dimensions,
  watermarkRegion,
}: ComparisonSliderProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<
    { kind: "divider" } | { kind: "pan"; startX: number; startY: number; view: View } | null
  >(null);
  const [sliderPos, setSliderPos] = useState(50); // percentage of the viewport, 0..100
  const [isPeekingOriginal, setIsPeekingOriginal] = useState(false);
  const [view, setView] = useState<View>(FIT_VIEW);
  const [isPanning, setIsPanning] = useState(false);

  // Keyboard shortcut: hold V or Space to peek original
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ctrl+V / Cmd+V is paste
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : null;
      const isSpace = e.code === "Space";
      if (!isSpace && e.key.toLowerCase() !== "v") return;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      // Space activates a focused control
      if (isSpace && target?.closest("button, a, [role=button], [role=slider]")) return;

      e.preventDefault(); // Space would scroll the page, also while it repeats
      setIsPeekingOriginal(true);
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" || e.key.toLowerCase() === "v") setIsPeekingOriginal(false);
    };
    // The key-up is never delivered if the window loses focus while peeking
    const handleBlur = () => setIsPeekingOriginal(false);

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  // React registers wheel listeners as passive, where preventDefault is ignored
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const handleWheel = (e: WheelEvent) => {
      const stage = stageRef.current;
      if (!stage) return;
      // Stop at fit when zooming out, then let the page scroll past the preview
      const minZoom = Math.min(1, view.zoom);
      const nextZoom = clamp(view.zoom - e.deltaY * 0.0015, minZoom, MAX_ZOOM);
      if (nextZoom === view.zoom && !e.ctrlKey) return;

      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const anchor = {
        x: ((e.clientX - rect.left - rect.width / 2) / stage.offsetWidth) * 100,
        y: ((e.clientY - rect.top - rect.height / 2) / stage.offsetHeight) * 100,
      };
      setView((prev) => zoomAt(prev, nextZoom, anchor));
    };

    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [view.zoom]);

  const moveDivider = (clientX: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    setSliderPos(clamp(((clientX - rect.left) / rect.width) * 100, 0, 100));
  };

  // At fit a drag anywhere moves the divider. Zoomed in, dragging the image
  // pans it and the divider is moved by its own handle.
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const isOnDivider = (e.target as Element).closest("[data-divider]") !== null;

    if (view.zoom <= 1 || isOnDivider) {
      dragRef.current = { kind: "divider" };
      moveDivider(e.clientX);
    } else {
      dragRef.current = { kind: "pan", startX: e.clientX, startY: e.clientY, view };
      setIsPanning(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage) return;

    if (drag.kind === "divider") {
      moveDivider(e.clientX);
      return;
    }
    setView(
      clampView({
        zoom: drag.view.zoom,
        x: drag.view.x + ((e.clientX - drag.startX) / stage.offsetWidth) * 100,
        y: drag.view.y + ((e.clientY - drag.startY) / stage.offsetHeight) * 100,
      }),
    );
  };

  const endDrag = () => {
    dragRef.current = null;
    setIsPanning(false);
  };

  const resetView = () => {
    setView(FIT_VIEW);
    setSliderPos(50);
  };

  // Centres the watermark, with the divider running through it
  const focusWatermark = () => {
    if (!watermarkRegion) return;
    const centerX = (watermarkRegion.x + watermarkRegion.width / 2) / dimensions.width;
    const centerY = (watermarkRegion.y + watermarkRegion.height / 2) / dimensions.height;
    setView(
      clampView({
        zoom: FOCUS_ZOOM,
        x: (0.5 - centerX) * 100 * FOCUS_ZOOM,
        y: (0.5 - centerY) * 100 * FOCUS_ZOOM,
      }),
    );
    setSliderPos(50);
  };

  // Every layer uses the same box, so percentages inside it are image positions
  const { zoom } = view;
  const stageStyle: React.CSSProperties = {
    width: `min(100%, ${dimensions.width}px, ${(MAX_PREVIEW_HEIGHT * dimensions.width) / dimensions.height}px)`,
    aspectRatio: `${dimensions.width} / ${dimensions.height}`,
    transform: `translate(${view.x}%, ${view.y}%) scale(${zoom})`,
  };
  const imageStyle: React.CSSProperties = { borderRadius: `${13 / zoom}px` };
  const layerClass = "absolute inset-0 flex items-center justify-center pointer-events-none";

  return (
    <div className="relative flex flex-col w-full rounded-[22px] border-[1.5px] border-[#000000] bg-[#ffffff] overflow-hidden">
      {/* Top Studio Control Bar: Bone (#edeee1) background with Sage Mist border */}
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-[#c0c2a9] bg-[#edeee1] px-3 py-1.5 text-xs sm:px-4">
        {/* On phones the groups dissolve so their controls share the rows */}
        <div className="flex flex-wrap items-center gap-2 max-sm:contents">
          <Badge variant="outline" className="font-mono text-[11px] bg-[#ffffff] text-[#000000] border-[#c0c2a9] tabular-nums">
            {Math.round(zoom * 100)}%
          </Badge>
          <div className="flex items-center gap-1 border-l border-[#c0c2a9] pl-2">
            <Button
              variant="outline"
              size="icon-xs"
              onClick={() => setView((v) => zoomAt(v, v.zoom + 0.25))}
              title="Zoom in"
              className="bg-[#ffffff]"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="outline"
              size="icon-xs"
              onClick={() => setView((v) => zoomAt(v, v.zoom - 0.25))}
              title="Zoom out"
              className="bg-[#ffffff]"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="outline"
              size="icon-xs"
              onClick={resetView}
              title="Reset view"
              className="bg-[#ffffff]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Button>
          </div>

          {watermarkRegion && (
            <Button
              variant="outline"
              size="xs"
              onClick={focusWatermark}
              className="text-[11px] font-mono h-7 border border-[#000000] bg-[#aafdc0] text-[#003d21] hover:bg-[#96f2af]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 mr-1" />
              Focus watermark
            </Button>
          )}
        </div>

        {/* Peek Original Button */}
        <div className="flex items-center gap-2">
          <Button
            variant={isPeekingOriginal ? "default" : "outline"}
            size="xs"
            onPointerDown={(e) => {
              // Captured so that releasing outside the button still ends the peek
              e.currentTarget.setPointerCapture(e.pointerId);
              setIsPeekingOriginal(true);
            }}
            onPointerUp={() => setIsPeekingOriginal(false)}
            onPointerCancel={() => setIsPeekingOriginal(false)}
            className="text-[11px] h-7 gap-1.5 font-mono touch-none"
          >
            <Eye className="h-3.5 w-3.5" />
            <span>Hold to peek original</span>
            <kbd className="hidden sm:inline-block rounded-[4px] border border-[#c0c2a9] bg-[#ffffff] px-1 text-[9px] font-mono text-[#000000]">
              V
            </kbd>
          </Button>
        </div>
      </div>

      {/* Main Viewport */}
      <div
        ref={viewportRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`relative h-[540px] w-full select-none overflow-hidden bg-[#202020] ${
          zoom <= 1
            ? "cursor-crosshair touch-pan-y"
            : `touch-none ${isPanning ? "cursor-grabbing" : "cursor-grab"}`
        }`}
      >
        {/* Cleaned image, right of the divider */}
        <div
          className={layerClass}
          style={{ clipPath: `inset(0 0 0 ${isPeekingOriginal ? 100 : sliderPos}%)` }}
        >
          <div ref={stageRef} className="shrink-0" style={stageStyle}>
            <img
              src={cleanedUrl}
              alt="Cleaned preview"
              className="h-full w-full"
              style={imageStyle}
              draggable={false}
            />
          </div>
        </div>

        {/* Original image, left of the divider */}
        <div
          className={layerClass}
          style={{ clipPath: `inset(0 ${isPeekingOriginal ? 0 : 100 - sliderPos}% 0 0)` }}
        >
          <div className="shrink-0" style={stageStyle}>
            <img
              src={originalUrl}
              alt="Original watermarked"
              className="h-full w-full"
              style={imageStyle}
              draggable={false}
            />
          </div>
        </div>

        {/* Watermark outline: drawn around the region and never over its pixels */}
        {watermarkRegion && (
          <div className={layerClass}>
            <div className="relative shrink-0" style={stageStyle}>
              <div
                data-testid="watermark-outline"
                className="absolute"
                style={{
                  left: `${(watermarkRegion.x / dimensions.width) * 100}%`,
                  top: `${(watermarkRegion.y / dimensions.height) * 100}%`,
                  width: `${(watermarkRegion.width / dimensions.width) * 100}%`,
                  height: `${(watermarkRegion.height / dimensions.height) * 100}%`,
                }}
              >
                {/* Undoes the zoom so the line and label keep their size on screen */}
                <div
                  className="absolute top-0 left-0 origin-top-left outline-[1.5px] outline-offset-2 outline-[#aafdc0]"
                  style={{
                    width: `${100 * zoom}%`,
                    height: `${100 * zoom}%`,
                    transform: `scale(${1 / zoom})`,
                  }}
                >
                  <span className="absolute right-0 bottom-full mb-1.5 whitespace-nowrap font-mono text-[9px] text-[#003d21] bg-[#aafdc0] px-1 py-0.5 rounded-[4px] border border-[#003d21]/30">
                    {watermarkRegion.width}×{watermarkRegion.height}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Split Slider Divider Line & Handle, with a wider invisible grab area */}
        {!isPeekingOriginal && (
          <div
            data-divider
            className="absolute inset-y-0 w-6 -translate-x-1/2 cursor-ew-resize"
            style={{ left: `${sliderPos}%` }}
          >
            {/* Divider vertical rule: 2px solid white */}
            <div className="absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 bg-[#ffffff]" />

            {/* Floating handle: 28px circular with black border and white fill */}
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full bg-[#ffffff] text-[#000000] border-[1.5px] border-[#000000] hover:scale-110 active:scale-95 transition-transform">
              <SplitSquareVertical className="h-3.5 w-3.5" />
            </div>
          </div>
        )}

        {/* Labels: Before & After Pill Badges */}
        {!isPeekingOriginal && (
          <>
            <div className="absolute top-4 left-4 pointer-events-none rounded-full bg-[#202020] text-[#f8f9eb] border-[1.5px] border-[#c0c2a9] px-3 py-1 font-mono text-[10px] tracking-wider uppercase">
              ORIGINAL
            </div>
            <div className="absolute top-4 right-4 pointer-events-none rounded-full bg-[#aafdc0] text-[#003d21] border-[1.5px] border-[#003d21]/30 px-3 py-1 font-mono text-[10px] tracking-wider uppercase font-semibold">
              RESTORED
            </div>
          </>
        )}

        {isPeekingOriginal && (
          <div className="absolute top-4 left-1/2 -translate-x-1/2 pointer-events-none rounded-full bg-[#ffc0e6] text-[#3f0929] border-[1.5px] border-[#3f0929]/40 px-4 py-1 font-mono text-xs font-semibold tracking-wider uppercase">
            PEEKING ORIGINAL (V / SPACE)
          </div>
        )}
      </div>
    </div>
  );
}
