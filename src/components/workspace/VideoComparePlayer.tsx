"use client";

import React, { useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";

interface VideoComparePlayerProps {
  originalUrl: string;
  cleanedUrl: string;
}

/** Plays the cleaned video and switches to the original at the same moment. */
export function VideoComparePlayer({ originalUrl, cleanedUrl }: VideoComparePlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  // Set while the source is being swapped, which rewinds and pauses the element
  const resumeRef = useRef<{ time: number; playing: boolean } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showOriginal, setShowOriginal] = useState(false);

  // Rejected if the video is paused or swapped before playback starts
  const play = () => videoRef.current?.play().catch(() => setIsPlaying(false));

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) play();
    else video.pause();
  };

  const toggleOriginal = () => {
    const video = videoRef.current;
    // A second toggle before the first has loaded keeps the first position
    if (video && !resumeRef.current) {
      resumeRef.current = { time: video.currentTime, playing: !video.paused };
    }
    setShowOriginal((v) => !v);
  };

  const handleLoadedMetadata = () => {
    const video = videoRef.current;
    if (!video) return;
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);

    const resume = resumeRef.current;
    resumeRef.current = null;
    if (!resume) return;
    video.currentTime = resume.time;
    if (resume.playing) play();
  };

  const handleTimeUpdate = () => {
    if (videoRef.current && !resumeRef.current) setCurrentTime(videoRef.current.currentTime);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    if (videoRef.current) videoRef.current.currentTime = time;
    setCurrentTime(time);
  };

  return (
    <div className="relative flex flex-col rounded-[22px] border-[1.5px] border-[#000000] bg-[#ffffff] overflow-hidden">
      <div className="relative flex h-[480px] w-full items-center justify-center bg-[#202020]">
        <video
          ref={videoRef}
          src={showOriginal ? originalUrl : cleanedUrl}
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          className="max-h-full max-w-full object-contain"
          playsInline
          controls={false}
        />

        {/* Overlay Label */}
        <div className="absolute top-4 left-4 rounded-full bg-[#202020] text-[#f8f9eb] border-[1.5px] border-[#c0c2a9] px-3.5 py-1 font-mono text-[10px] tracking-wider uppercase">
          {showOriginal ? "ORIGINAL (WATERMARKED)" : "CLEANED (WATERMARK REMOVED)"}
        </div>
      </div>

      {/* Video Controls Bar */}
      <div className="flex flex-col gap-2 border-t-[1.5px] border-[#c0c2a9] bg-[#edeee1] p-3.5">
        <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
          <Button
            variant="outline"
            size="icon-xs"
            onClick={togglePlay}
            aria-label={isPlaying ? "Pause" : "Play"}
            className="text-[#000000] bg-[#ffffff]"
          >
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </Button>

          <input
            type="range"
            min={0}
            max={duration || 1}
            step={0.01}
            value={currentTime}
            onChange={handleSeek}
            aria-label="Seek"
            className="w-full h-2 max-sm:order-first accent-[#202020] cursor-pointer bg-[#ffffff] rounded-full border border-[#c0c2a9]"
          />

          <span className="font-mono text-xs text-[#5a5a4f] whitespace-nowrap">
            {currentTime.toFixed(1)}s / {duration.toFixed(1)}s
          </span>

          <Button
            variant={showOriginal ? "default" : "outline"}
            size="xs"
            onClick={toggleOriginal}
            className="text-xs h-7 whitespace-nowrap font-mono rounded-[9px] max-sm:ml-auto"
          >
            {showOriginal ? "Viewing Original" : "Compare Original"}
          </Button>
        </div>
      </div>
    </div>
  );
}
