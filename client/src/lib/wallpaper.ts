export const WALLPAPERS = ["smoke", "aurora", "iris"] as const;
export type WallpaperPreset = typeof WALLPAPERS[number];
export type Wallpaper = WallpaperPreset | Blob;

/** 桌面版只传预设名或 localImage 重新编码后的位图，不传原始文件或路径。 */
export async function wallpaperBytes(value: Wallpaper): Promise<ArrayBuffer> {
  return typeof value === "string" ? new TextEncoder().encode(value).buffer : value.arrayBuffer();
}

/** Rust 已检查大小和文件签名。部分 WebView 不支持输出 WebP，canvas 会改用 PNG。 */
export function desktopWallpaper(data: ArrayBuffer): Wallpaper {
  const bytes = new Uint8Array(data);
  if (bytes[0] === 0x89) return new Blob([bytes], { type: "image/png" });
  if (bytes[0] === 0x52) return new Blob([bytes], { type: "image/webp" }); // RIFF
  const name = new TextDecoder().decode(bytes);
  return WALLPAPERS.find((p) => p === name) ?? "smoke";
}
