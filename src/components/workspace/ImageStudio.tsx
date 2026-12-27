"use client";

import React, { useState, useCallback, useRef } from "react";
import { AlertTriangle, Download, RefreshCw, Sliders, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { MediaDropzone } from "./MediaDropzone";
import { ComparisonSlider } from "./ComparisonSlider";
import { TuningDrawer } from "./TuningDrawer";
import { TelemetryBadge } from "./TelemetryBadge";
import { BatchDrawer, type BatchItem } from "./BatchDrawer";
import { processImageData } from "@/lib/watermark/engine";
import type { ProcessOptions, ProcessResult } from "@/lib/watermark/types";
import { DEFAULT_PROCESS_OPTIONS } from "@/lib/watermark/types";

/** Decodes, cleans and re-encodes one image. Errors carry a message for the user. */
async function processFile(
  file: File,
  opts: ProcessOptions,
): Promise<{ cleanedUrl: string; blob: Blob; result: ProcessResult; width: number; height: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () =>
        reject(new Error("This file could not be opened as an image. It may be damaged."));
      image.src = objectUrl;
    });

    try {
      const width = img.naturalWidth;
      const height = img.naturalHeight;

      // Create canvas matching image dimensions
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Failed to create canvas 2D context");

      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, width, height);

      // Apply mathematical reverse alpha blending
      const result = processImageData(imageData, opts);

      // Write restored pixels back to canvas
      ctx.putImageData(imageData, 0, 0);

      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("Failed to export canvas blob");

      return { cleanedUrl: URL.createObjectURL(blob), blob, result, width, height };
    } catch (cause) {
      // Mostly canvas or memory limits, which browsers report in many ways
      throw new Error(
        "This image could not be processed. It may be too large for this browser.",
        { cause },
      );
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ImageStudio() {
  const [items, setItems] = useState<BatchItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [options, setOptions] = useState<ProcessOptions>(DEFAULT_PROCESS_OPTIONS);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [isRerunning, setIsRerunning] = useState(false);
  const isProcessing = isBatchRunning || isRerunning;
  const [showTuning, setShowTuning] = useState(false);

  // Ids still in the queue. Async work checks this so that a result for an item
  // removed mid-run is discarded instead of landing on another image.
  const liveIdsRef = useRef(new Set<string>());
  // Batches in flight; "Add more" can start one while another is running
  const activeRunsRef = useRef(0);

  const updateItem = useCallback((id: string, changes: Partial<BatchItem>) => {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...changes } : item)));
  }, []);

  // Handle newly selected/dropped files
  const handleFilesSelected = async (files: File[]) => {
    if (files.length === 0) return;
    activeRunsRef.current++;
    setIsBatchRunning(true);

    const newItems: BatchItem[] = files.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${file.name}`,
      name: file.name,
      originalUrl: URL.createObjectURL(file),
      cleanedUrl: null,
      status: "pending",
      blob: null,
    }));

    newItems.forEach((item) => liveIdsRef.current.add(item.id));
    setItems((prev) => [...prev, ...newItems]);
    setActiveId(newItems[0].id);

    // Automatically detect hardware cores (clamped between 2 and 6 parallel workers)
    const detectedCores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
    const CONCURRENCY = Math.min(6, Math.max(2, detectedCores));
    let nextIdx = 0;

    const worker = async () => {
      while (nextIdx < files.length) {
        const i = nextIdx++;
        const file = files[i];
        const { id } = newItems[i];
        if (!liveIdsRef.current.has(id)) continue;

        updateItem(id, { status: "processing" });

        try {
          const { cleanedUrl, blob, result, width, height } = await processFile(file, options);
          if (!liveIdsRef.current.has(id)) {
            URL.revokeObjectURL(cleanedUrl);
            continue;
          }

          updateItem(id, {
            cleanedUrl,
            blob,
            status: result.status === "removed" ? "completed" : "skipped",
            result,
            dimensions: { width, height },
          });
        } catch (err) {
          console.error("Processing failed for", file.name, err);
          updateItem(id, { status: "error", error: errorMessage(err) });
        }
      }
    };

    const workerPool = Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker());
    await Promise.all(workerPool);

    activeRunsRef.current--;
    if (activeRunsRef.current === 0) setIsBatchRunning(false);
  };

  // Re-process active item when tuning options change
  const activeItem = items.find((item) => item.id === activeId) ?? items[0];

  const reprocessActiveItem = useCallback(async () => {
    if (!activeItem) return;
    setIsRerunning(true);

    try {
      // Fetch original blob
      const res = await fetch(activeItem.originalUrl);
      const blob = await res.blob();
      const file = new File([blob], activeItem.name, { type: blob.type });

      const { cleanedUrl, blob: newBlob, result, width, height } = await processFile(file, options);
      if (!liveIdsRef.current.has(activeItem.id)) {
        URL.revokeObjectURL(cleanedUrl);
        return;
      }

      // Clean up previous blob URL
      if (activeItem.cleanedUrl) URL.revokeObjectURL(activeItem.cleanedUrl);

      updateItem(activeItem.id, {
        cleanedUrl,
        blob: newBlob,
        status: result.status === "removed" ? "completed" : "skipped",
        result,
        dimensions: { width, height },
        error: undefined,
      });
    } catch (err) {
      console.error("Reprocessing failed", err);
      // The previous result, if there is one, is still valid and stays on screen
      if (liveIdsRef.current.has(activeItem.id)) {
        toast.error(`Could not re-run ${activeItem.name}. ${errorMessage(err)}`);
      }
    } finally {
      setIsRerunning(false);
    }
  }, [activeItem, options, updateItem]);

  // Download active restored file
  const downloadActive = () => {
    if (!activeItem?.cleanedUrl) return;
    const a = document.createElement("a");
    a.href = activeItem.cleanedUrl;
    const baseName = activeItem.name.replace(/\.[^/.]+$/, "");
    a.download = `${baseName}-clean.png`;
    a.click();
  };

  const handleClear = () => {
    items.forEach((item) => {
      URL.revokeObjectURL(item.originalUrl);
      if (item.cleanedUrl) URL.revokeObjectURL(item.cleanedUrl);
    });
    liveIdsRef.current.clear();
    setItems([]);
    setActiveId(null);
  };

  const handleRemoveItem = (id: string) => {
    const index = items.findIndex((i) => i.id === id);
    if (index === -1) return;
    const item = items[index];

    liveIdsRef.current.delete(id);
    URL.revokeObjectURL(item.originalUrl);
    if (item.cleanedUrl) URL.revokeObjectURL(item.cleanedUrl);
    setItems((prev) => prev.filter((i) => i.id !== id));

    // Keep the current selection unless it is the image being removed
    if (activeItem?.id === id) {
      setActiveId((items[index + 1] ?? items[index - 1])?.id ?? null);
    }
  };

  return (
    <div className="flex flex-col gap-6 w-full max-w-6xl mx-auto py-6 px-4">
      {/* If no items loaded, show the primary Dropzone */}
      {items.length === 0 ? (
        <div className="flex flex-col gap-4">
          <MediaDropzone mode="image" onFilesSelected={handleFilesSelected} disabled={isProcessing} />
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/* Top Actions & Telemetry Strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b-[1.5px] border-[#c0c2a9] pb-4">
            <TelemetryBadge
              result={activeItem?.result ?? null}
              dimensions={activeItem?.dimensions ?? null}
            />

            <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowTuning((s) => !s)}
                className={`text-xs gap-1.5 h-8 font-mono border-[1.5px] max-sm:grow ${
                  showTuning
                    ? "bg-[#aafdc0] text-[#003d21] border-[#000000]"
                    : "border-[#c0c2a9] bg-[#ffffff] text-[#202020] hover:border-[#000000]"
                }`}
              >
                <Sliders className="h-3.5 w-3.5" />
                <span>Tuning & Profile</span>
              </Button>

              <Button
                variant="outline"
                size="sm"
                onClick={reprocessActiveItem}
                disabled={isProcessing}
                className="text-xs gap-1.5 h-8 font-mono border-[1.5px] border-[#c0c2a9] bg-[#ffffff] text-[#202020] hover:border-[#000000] max-sm:grow"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isProcessing ? "animate-spin" : ""}`} />
                <span>Re-run</span>
              </Button>

              <Button
                variant="default"
                size="sm"
                onClick={downloadActive}
                disabled={activeItem?.status !== "completed"}
                className="text-xs bg-[#202020] hover:bg-[#2e2e2e] text-[#ffffff] gap-1.5 h-8 rounded-[13px] font-mono max-sm:grow"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download Clean PNG</span>
              </Button>
            </div>
          </div>

          {/* Main Comparison Stage */}
          <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 items-start">
            <div className={`${showTuning ? "lg:col-span-3" : "lg:col-span-4"} flex flex-col gap-4`}>
              {activeItem?.cleanedUrl && activeItem.dimensions ? (
                <ComparisonSlider
                  originalUrl={activeItem.originalUrl}
                  cleanedUrl={activeItem.cleanedUrl}
                  dimensions={activeItem.dimensions}
                  watermarkRegion={activeItem.result?.region}
                />
              ) : activeItem?.status === "error" ? (
                <div
                  role="alert"
                  className="flex h-[480px] w-full flex-col items-center justify-center gap-3 rounded-[22px] border-[1.5px] border-[#000000] bg-[#ffffff] p-6 text-center"
                >
                  <div className="flex h-10 w-10 items-center justify-center rounded-full border border-[#3f0929]/40 bg-[#ffc0e6] text-[#3f0929]">
                    <AlertTriangle className="h-5 w-5" />
                  </div>
                  <p className="max-w-full truncate font-mono text-sm font-semibold text-[#000000]">
                    {activeItem.name}
                  </p>
                  <p className="max-w-md text-sm text-[#5a5a4f]">{activeItem.error}</p>
                  <Button variant="outline" size="sm" onClick={() => handleRemoveItem(activeItem.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                    Remove image
                  </Button>
                </div>
              ) : (
                <div className="flex h-[480px] w-full items-center justify-center rounded-xl border border-white/[0.08] bg-card">
                  <div className="flex flex-col items-center gap-2 text-muted-foreground text-xs">
                    <RefreshCw className="h-6 w-6 animate-spin text-indigo-400" />
                    <span>Inverting watermark pixels...</span>
                  </div>
                </div>
              )}
            </div>

            {/* Collapsible Tuning Drawer */}
            {showTuning && (
              <div className="lg:col-span-1 flex flex-col gap-4">
                <TuningDrawer
                  options={options}
                  onChange={(newOpts) => {
                    setOptions(newOpts);
                  }}
                  onReset={() => {
                    setOptions(DEFAULT_PROCESS_OPTIONS);
                  }}
                  detectedConfidence={activeItem?.result?.detection?.confidence}
                  detectedVariant={activeItem?.result?.variant ?? undefined}
                  isProcessing={isProcessing}
                />
              </div>
            )}
          </div>

          {/* Batch Drawer */}
          <BatchDrawer
            items={items}
            activeId={activeItem?.id ?? null}
            onSelectActive={setActiveId}
            onClear={handleClear}
            onRemoveItem={handleRemoveItem}
            onAddFiles={handleFilesSelected}
            isProcessing={isProcessing}
            isBatchRunning={isBatchRunning}
          />
        </div>
      )}
    </div>
  );
}
