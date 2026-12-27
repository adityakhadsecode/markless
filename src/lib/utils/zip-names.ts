/**
 * Builds one output filename per source file: "photo.jpg" -> "photo-clean.png".
 * Sources that would collide ("photo.png" and "photo.jpg", or several pasted
 * "image.png") get a numeric suffix, because JSZip silently overwrites
 * duplicates. Comparison ignores case so archives extract safely on Windows and
 * macOS.
 */
export function uniqueCleanNames(sourceNames: string[], extension: string): string[] {
  const used = new Set<string>();

  return sourceNames.map((sourceName) => {
    const base = `${sourceName.replace(/\.[^/.]+$/, "")}-clean`;
    let name = `${base}.${extension}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      name = `${base}-${n}.${extension}`;
    }
    used.add(name.toLowerCase());
    return name;
  });
}
