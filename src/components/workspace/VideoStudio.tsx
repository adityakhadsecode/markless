"use client";

import React, { useState, useRef, useCallback } from "react";
import { AlertTriangle, CheckCircle2, Download, Film, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { MediaDropzone } from "./MediaDropzone";
import { VideoComparePlayer } from "./VideoComparePlayer";
import { VideoTuner } from "./VideoTuner";
import { VideoBatchDrawer, type VideoBatchItem } from "./VideoBatchDrawer";
import { grabPreviewFrame, getSparkleImage, processVeoVideo } from "@/lib/video/engine";
import { getVeoWatermark, VIDEO_DEFAULTS } from "@/lib/video/config";
import type { VideoProgress, VideoTunerSettings, VideoWatermarkBox } from "@/lib/video/types";

const AUDIO_LOST_WARNING =
  "The sound is missing or incomplete: this video's audio could not be copied to MP4.";

function isSameSettings(a: VideoTunerSettings, b: VideoTunerSettings): boolean {
  return (
    a.gain === b.gain &&
    a.sizeScale === b.sizeScale &&
    a.offsetX === b.offsetX &&
    a.offsetY === b.offsetY
  );
}

export function VideoStudio() {
  const [items, setItems] = useState<VideoBatchItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  // True while the queue runs, but not while a single video is re-exported
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [globalProgress, setGlobalProgress] = useState<VideoProgress | null>(null);

  // Tuner & preview frame state (associated with activeId)
  const [activeFrame, setActiveFrame] = useState<{
    width: number;
    height: number;
    imageData: ImageData;
  } | null>(null);
  const [sparkleImg, setSparkleImg] = useState<HTMLImageElement | null>(null);
  const [baseBox, setBaseBox] = useState<VideoWatermarkBox | null>(null);
  const [settings, setSettings] = useState<VideoTunerSettings>({ ...VIDEO_DEFAULTS });

  // Ids still in the queue, so that a video removed mid-run is not processed
  const liveIdsRef = useRef(new Set<string>());

  const updateItem = useCallback((id: string, changes: Partial<VideoBatchItem>) => {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...changes } : item)));
  }, []);

  const activeItem = items.find((i) => i.id === activeId) || items[0] || null;

  // The settings are shared by all videos. Changing them for a new video must not
  // redo finished exports, so those are only offered once nothing else is waiting.
  const isStale = (item: VideoBatchItem) =>
    item.appliedSettings !== undefined && !isSameSettings(item.appliedSettings, settings);
  const waiting = items.filter(
    (i) => i.status === "pending" || (i.status === "skipped" && isStale(i)),
  );
  const staleExports = items.filter((i) => i.status === "completed" && isStale(i));
  const failed = items.filter((i) => i.status === "error");
  const isReexport = waiting.length === 0 && staleExports.length > 0;
  const nextRun = isReexport ? staleExports : [...waiting, ...failed];

  // The item the tuner should show. Frames load concurrently, also for the
  // thumbnails, so only the frame of this item may reach the tuner.
  const tunerItemIdRef = useRef<string | null>(null);

  // Helper to load preview frame for a video item
  const loadPreviewForItem = useCallback(
    async ({ id, file }: Pick<VideoBatchItem, "id" | "file">) => {
      try {
        const [f, bg] = await Promise.all([grabPreviewFrame(file), getSparkleImage()]);
        if (tunerItemIdRef.current === id) {
          setActiveFrame(f);
          setSparkleImg(bg);
          setBaseBox(getVeoWatermark(f.width, f.height));
        }

        // Create small thumbnail for list
        const thumbCanvas = document.createElement("canvas");
        const thumbScale = Math.min(1, 160 / f.width);
        thumbCanvas.width = Math.round(f.width * thumbScale);
        thumbCanvas.height = Math.round(f.height * thumbScale);
        const off = document.createElement("canvas");
        off.width = f.width;
        off.height = f.height;
        off.getContext("2d")?.putImageData(f.imageData, 0, 0);
        thumbCanvas.getContext("2d")?.drawImage(off, 0, 0, thumbCanvas.width, thumbCanvas.height);
        updateItem(id, {
          previewThumbnailUrl: thumbCanvas.toDataURL("image/jpeg", 0.7),
          previewFailed: false,
          width: f.width,
          height: f.height,
        });
      } catch (err) {
        console.error("Failed to extract preview frame:", err);
        updateItem(id, { previewFailed: true });
        // Do not leave the previous video's frame under this video's name
        if (tunerItemIdRef.current === id) {
          setActiveFrame(null);
          setBaseBox(null);
        }
      }
    },
    [updateItem],
  );

  // Handle files selected or dropped
  const handleFilesSelected = async (files: File[]) => {
    if (files.length === 0) return;

    const newItems: VideoBatchItem[] = files.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${file.name}`,
      name: file.name,
      file,
      originalUrl: URL.createObjectURL(file),
      cleanedUrl: null,
      cleanedBlob: null,
      status: "pending",
      progressPercent: 0,
      previewThumbnailUrl: null,
    }));

    newItems.forEach((item) => liveIdsRef.current.add(item.id));
    setItems((prev) => [...prev, ...newItems]);

    // Set first newly added item as active if none is active
    const [firstNew, ...others] = newItems;
    if (!activeId) {
      setActiveId(firstNew.id);
      tunerItemIdRef.current = firstNew.id;
    }

    // The tuner's frame first, then the other thumbnails in the background
    await loadPreviewForItem(firstNew);
    others.forEach((item) => void loadPreviewForItem(item));
  };

  // Switch active item for tuning / preview
  const handleSelectActive = async (id: string) => {
    setActiveId(id);
    tunerItemIdRef.current = id;
    const item = items.find((i) => i.id === id);
    if (item) await loadPreviewForItem(item);
  };

  // Process videos sequentially, all with the settings the run started with
  const runVideos = async (
    targets: VideoBatchItem[],
    { isBatch, force = false }: { isBatch: boolean; force?: boolean },
  ) => {
    if (isProcessing || targets.length === 0) return;
    setIsProcessing(true);
    setIsBatchRunning(isBatch);

    for (const { id, name, file, cleanedUrl: previousUrl } of targets) {
      if (!liveIdsRef.current.has(id)) continue;
      updateItem(id, { status: "processing", progressPercent: 0, error: undefined });

      try {
        const res = await processVeoVideo(
          file,
          // An earlier export means the watermark was already found or confirmed
          { settings, force: force || previousUrl !== null },
          (p) => {
            setGlobalProgress(p);
            updateItem(id, { progressPercent: p.percent });
          },
        );

        if (!liveIdsRef.current.has(id)) {
          // Removed while it was being exported
          if (res.status === "removed") URL.revokeObjectURL(res.cleanedUrl);
          continue;
        }

        if (res.status === "skipped") {
          updateItem(id, {
            status: "skipped",
            appliedSettings: settings,
            durationSeconds: res.durationSeconds,
          });
          continue;
        }

        if (previousUrl) URL.revokeObjectURL(previousUrl);
        updateItem(id, {
          status: "completed",
          appliedSettings: settings,
          cleanedUrl: res.cleanedUrl,
          cleanedBlob: res.cleanedBlob,
          progressPercent: 100,
          durationSeconds: res.durationSeconds,
          totalFrames: res.totalFrames,
          warning: res.audio === "lost" ? AUDIO_LOST_WARNING : undefined,
        });
      } catch (err) {
        console.error(`Error processing video ${name}:`, err);
        const message = err instanceof Error ? err.message : String(err);
        updateItem(
          id,
          previousUrl
            ? { status: "completed", error: `Re-export failed, the earlier one was kept. ${message}` }
            : { status: "error", error: message },
        );
      }
    }

    setIsProcessing(false);
    setIsBatchRunning(false);
    setGlobalProgress(null);
  };

  const handleRunQueue = () => runVideos(nextRun, { isBatch: true });

  // Re-export, retry, or process a skipped video anyway
  const handleRunItem = (item: VideoBatchItem) =>
    runVideos([item], { isBatch: false, force: item.status === "skipped" });

  const handleRemoveItem = (id: string) => {
    const item = items.find((i) => i.id === id);
    if (item) {
      URL.revokeObjectURL(item.originalUrl);
      if (item.cleanedUrl) URL.revokeObjectURL(item.cleanedUrl);
    }
    liveIdsRef.current.delete(id);
    setItems((prev) => prev.filter((i) => i.id !== id));
    if (activeId === id) {
      const remaining = items.filter((i) => i.id !== id);
      if (remaining.length > 0) {
        handleSelectActive(remaining[0].id);
      } else {
        setActiveId(null);
        tunerItemIdRef.current = null;
        setActiveFrame(null);
        setBaseBox(null);
      }
    }
  };

  const handleClearAll = () => {
    items.forEach((item) => {
      URL.revokeObjectURL(item.originalUrl);
      if (item.cleanedUrl) URL.revokeObjectURL(item.cleanedUrl);
    });
    liveIdsRef.current.clear();
    setItems([]);
    setActiveId(null);
    tunerItemIdRef.current = null;
    setActiveFrame(null);
    setBaseBox(null);
    setGlobalProgress(null);
    setSettings({ ...VIDEO_DEFAULTS });
  };

  const downloadActiveCleanVideo = () => {
    if (!activeItem?.cleanedUrl) return;
    const a = document.createElement("a");
    a.href = activeItem.cleanedUrl;
    const baseName = activeItem.name.replace(/\.[^/.]+$/, "");
    a.download = `${baseName}-veo-clean.mp4`;
    a.click();
  };

  return (
    <div className="flex flex-col gap-6 w-full max-w-5xl mx-auto py-6 px-4">
      {items.length === 0 ? (
        <MediaDropzone mode="video" onFilesSelected={handleFilesSelected} disabled={isProcessing} />
      ) : (
        <div className="flex flex-col gap-6">
          {/* Top Actions & Telemetry Strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b-[1.5px] border-[#c0c2a9] pb-4">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <Badge variant="outline" className="font-mono text-xs border-[1.5px] border-[#c0c2a9] text-[#202020] bg-[#edeee1]">
                VEO VIDEO BATCH
              </Badge>
              {activeItem && (
                <span className="font-mono text-xs text-[#000000] font-bold truncate max-w-full sm:max-w-xs">
                  {activeItem.name}
                </span>
              )}
              {activeFrame && (
                <Badge variant="outline" className="font-mono text-[11px] border-[1.5px] border-[#c0c2a9] bg-[#ffffff] text-[#5a5a4f]">
                  {activeFrame.width}×{activeFrame.height}
                </Badge>
              )}
              {activeItem?.status === "completed" && (
                <Badge variant="outline" className="font-mono text-[11px] border-[1.5px] border-[#003d21]/30 bg-[#aafdc0] text-[#003d21] font-semibold">
                  <CheckCircle2 className="h-3 w-3 mr-1 inline" />
                  Cleaned
                </Badge>
              )}
            </div>

            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <Button
                variant="outline"
                size="sm"
                onClick={handleClearAll}
                disabled={isProcessing}
                className="text-xs h-8 font-mono border-[1.5px] border-[#c0c2a9] text-[#5a5a4f] hover:border-[#000000] hover:text-[#000000] max-sm:grow"
              >
                <RotateCcw className="h-3.5 w-3.5 mr-1" />
                Reset All
              </Button>

              <Button
                variant="default"
                size="sm"
                onClick={handleRunQueue}
                disabled={isProcessing || nextRun.length === 0}
                className="text-xs bg-[#202020] hover:bg-[#2e2e2e] text-[#ffffff] gap-1.5 h-8 rounded-[13px] font-mono max-sm:grow"
              >
                {isProcessing ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Film className="h-3.5 w-3.5" />
                )}
                <span>
                  {isProcessing
                    ? "Processing queue..."
                    : isReexport
                      ? `Re-export ${nextRun.length} video${nextRun.length === 1 ? "" : "s"}`
                      : "Process all videos"}
                </span>
              </Button>

              {activeItem?.cleanedUrl && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={downloadActiveCleanVideo}
                  className="text-xs text-[#003d21] bg-[#aafdc0] border-[1.5px] border-[#000000] hover:bg-[#97f0af] gap-1.5 h-8 font-mono rounded-[9px] max-sm:grow"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Download MP4</span>
                </Button>
              )}
            </div>
          </div>

          {/* Progress / Status banner during processing */}
          {isProcessing && globalProgress && (
            <div className="flex flex-col gap-2 rounded-[13px] border-[1.5px] border-[#000000] bg-[#aafdc0]/20 p-4 text-xs font-mono">
              <div className="flex items-center justify-between text-[#003d21] font-bold">
                <span className="flex items-center gap-2">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  {globalProgress.message}
                </span>
                <span>{globalProgress.percent}%</span>
              </div>
              <div className="w-full bg-[#edeee1] rounded-full h-2 border border-[#c0c2a9] overflow-hidden">
                <div
                  className="bg-[#202020] h-full transition-all duration-300"
                  style={{ width: `${globalProgress.percent}%` }}
                />
              </div>
            </div>
          )}

          {/* If active item has finished processing, show video player comparison */}
          {activeItem?.status === "completed" && activeItem.cleanedUrl && (
            <VideoComparePlayer
              key={activeItem.cleanedUrl}
              originalUrl={activeItem.originalUrl}
              cleanedUrl={activeItem.cleanedUrl}
            />
          )}

          {activeItem?.previewFailed && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-[13px] border border-[#3f0929]/40 bg-[#ffc0e6] p-4 text-sm text-[#3f0929]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">
                The preview of <span className="font-mono font-semibold">{activeItem.name}</span> could
                not be loaded, so it cannot be tuned here. The file may be damaged or in a format this
                browser cannot play. You can still try to process it.
              </span>
            </div>
          )}

          {/* Interactive Tuner for active video */}
          {activeFrame && (
            <div className="flex flex-col gap-4">
              <VideoTuner
                frame={activeFrame}
                sparkleImg={sparkleImg}
                base={baseBox}
                settings={settings}
                onChange={setSettings}
              />
            </div>
          )}

          {/* Multi-Video Batch Drawer */}
          <VideoBatchDrawer
            items={items}
            activeId={activeId}
            isProcessing={isProcessing}
            isBatchRunning={isBatchRunning}
            isReexport={isReexport}
            runCount={nextRun.length}
            isStale={isStale}
            onSelectActive={handleSelectActive}
            onRemoveItem={handleRemoveItem}
            onClearAll={handleClearAll}
            onAddVideos={handleFilesSelected}
            onRunQueue={handleRunQueue}
            onRunItem={handleRunItem}
          />
        </div>
      )}
    </div>
  );
}
