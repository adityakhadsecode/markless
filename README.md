# Markless

**Remove the visible Gemini and Veo watermark from your images and videos, entirely in your browser.**

[![Deploy](https://github.com/adityakhadsecode/markless/actions/workflows/deploy.yml/badge.svg)](https://github.com/adityakhadsecode/markless/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Open the app](https://adityakhadsecode.github.io/markless/) · [How it works](#how-it-works) · [Development](#development) · [Report an issue](https://github.com/adityakhadsecode/markless/issues/new)

![Markless Image Studio with a before and after slider over a Gemini image](.github/images/image-studio.webp)

Google adds a semi-transparent sparkle to the corner of Gemini images and Veo videos. Markless calculates the pixels underneath it by reversing the blend that put it there. It does not use generative fill, and your files are never uploaded.

| Before | After |
| :---: | :---: |
| ![Corner of a Gemini image with the sparkle watermark](.github/images/before.webp) | ![The same corner with the watermark removed](.github/images/after.webp) |

## Features

**Image Studio**

- Detects current (V2) and legacy (V1) Gemini watermarks automatically, and leaves images without one unchanged.
- Finds the watermark on resized images too, and smooths the faint traces that JPEG or WebP compression leaves behind.
- Compares before and after with a slider, zoom, and a hold-to-peek button.
- Cleans many images at once and exports them as a ZIP.
- Offers manual controls for the watermark profile, detection threshold and edge smoothing.

**Video Studio**

- Checks each video for a watermark first and skips those without one.
- Previews the result live while you adjust strength, size and position.
- Copies the original audio without re-encoding it, and warns you if that isn't possible.
- Processes several videos in a queue and exports them as a ZIP.

![Markless Video Studio with the live watermark tuner](.github/images/video-studio.webp)

## Usage

1. Open [Markless](https://adityakhadsecode.github.io/markless/) and choose **Image Studio** or **Video Studio**.
2. Drop your files, or browse for them. In Image Studio you can also paste an image.
3. Images are processed right away. For videos, check the preview and select **Process all videos**.
4. Compare the result with the original, then download one file or export everything as a ZIP.

For the best result, use the original file you downloaded from Google. Resized and compressed images usually work too, but a cropped image may not.

If a watermark is missed, you can still remove it. For images, open **Tuning & Profile**, turn on **Force removal** and select **Re-run**. For videos, select **Process anyway**.

## Supported files

| | Input | Output |
| --- | --- | --- |
| Images | PNG, JPG, WebP | PNG at the original resolution |
| Videos | MP4, WebM, MOV | MP4 (H.264) at the original resolution |

## How it works

### Mathematical foundation

The watermark is a white logo blended over the image. For each pixel, `α` is how opaque the logo is at that point:

```math
\text{Watermarked} = \alpha \times 255 + (1 - \alpha) \times \text{Original}
```

The logo's shape and opacity are known, so the equation can be solved for the original pixel:

```math
\text{Original} = \text{clamp}\left(\frac{\text{Watermarked} - \alpha \times 255}{1 - \alpha},\ 0,\ 255\right)
```

Only the watermark area changes. On an uncompressed image the result is accurate to within rounding, because pixels are stored as whole numbers.

JPEG, WebP and resizing alter pixels after the logo was added, so the formula alone can leave a faint outline or tint. Markless measures this on images and smooths it by comparing each affected pixel with similar ones around it. The status badge tells you when this step ran.

### Finding the watermark

- **Images:** the expected corner is compared with the known logo shape using normalised cross-correlation. A second check confirms that the pixels are bright enough to have had the logo blended over them. V2 and V1 are both tested, and the stronger match is used. If the logo isn't clearly where it should be, Markless searches the corner at every size.
- **Videos:** the watermark stays still while the scene moves, so Markless averages 12 frames across the video and looks for the logo in the result.

### Processing videos

Frames are decoded and encoded with the browser's WebCodecs API through [mediabunny](https://github.com/Vanilagy/mediabunny). The watermark area is corrected in every frame, the video is re-encoded as H.264, and the original audio is copied across.

## Limitations

- Only the visible sparkle is removed. Invisible watermarks such as SynthID are not affected.
- Cropped images can be missed, because cropping changes the distance between the watermark and the edge.
- Very busy or low-contrast corners can hide the watermark from the detector.
- Strong compression can leave a faint trace that shows when you zoom in. For images, **Residual edge smoothing** can reduce it further.
- Detection is not perfect. A file without a watermark can occasionally be flagged as having one, so check the result before you use it.
- Audio in a format that MP4 cannot hold is left out of the export. Markless tells you when this happens.

## Browser support

Current desktop versions of Chrome and Edge are recommended. Video Studio needs WebCodecs with H.264 encoding, and shows a message if your browser doesn't support it.

Markless is tested in Chromium, including phone-sized screens. Firefox and Safari have not been tested yet.

## Development

Markless is a static [Next.js](https://nextjs.org/) app written in TypeScript, with Tailwind CSS and shadcn/ui components. It has no backend.

### Setup

You need Node.js 20.9 or later.

```bash
git clone https://github.com/adityakhadsecode/markless.git
cd markless
npm install
npm run dev
```

Then open [http://localhost:3000](http://localhost:3000).

### Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Create the static site in `out/` |
| `npm test` | Run the engine, detector and export tests |
| `npm run lint` | Run ESLint |

### Project structure

```text
src/
├── app/                  Page, layout and global styles
├── components/
│   ├── ui/               Shared UI components
│   └── workspace/        Image Studio, Video Studio and their controls
└── lib/
    ├── watermark/        Image detection, alpha masks and pixel restoration
    ├── video/            Video detection, tuning and export
    └── utils/            Asset paths and ZIP file names
tests/                    Automated tests
scripts/                  Mask generator and engine test
docs/                     Architecture, standards and progress notes
```

### Deployment

Every push to `main` builds the site and publishes it to GitHub Pages through [`deploy.yml`](.github/workflows/deploy.yml).

Production builds expect to be served from `/markless`. Set `NEXT_PUBLIC_BASE_PATH` to use another path, for example `/my-fork`.

## Contributing

Bug reports and pull requests are welcome. For a detection problem, [open an issue](https://github.com/adityakhadsecode/markless/issues/new) with the file's dimensions and, if you can share it, the original file.

Before you open a pull request:

1. Read [`docs/architecture.md`](docs/architecture.md) and [`docs/code-standards.md`](docs/code-standards.md).
2. Add or update tests for changes to detection or processing.
3. Make sure `npm test` and `npm run build` pass.

## Responsible use

Use Markless on images and videos that you created or have the right to edit, and don't use it to pass off AI-generated media as real. You are responsible for following the terms of the service you used and the laws that apply to you.

Markless is an independent project and is not affiliated with or endorsed by Google. Gemini and Veo are trademarks of Google LLC.

## Acknowledgements

- [GeminiWatermarkTool](https://github.com/allenk/GeminiWatermarkTool) by AllenK (Kwyshell), MIT: the restoration method, detection approach and calibrated alpha masks. The image engine in `src/lib/watermark/` is a TypeScript port of this project.
- [VeoWatermarkRemover](https://github.com/allenk/VeoWatermarkRemover) by AllenK: concepts for removing video watermarks.
- [gemini-watermark-remover](https://github.com/dearabhin/gemini-watermark-remover) by dearabhin: Veo watermark geometry and the idea for the live tuner.

The required license texts are in [`public/third-party-notices.txt`](public/third-party-notices.txt).

## License

Markless is released under the [MIT License](LICENSE).
