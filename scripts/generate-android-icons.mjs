/**
 * Builds the Android launcher icons from the brand orbit mark.
 *
 *   node scripts/generate-android-icons.mjs
 *
 * Writes legacy square/round icons for every density, the adaptive-icon
 * foreground layers, and the mipmap-anydpi-v26 XML. Run it again whenever
 * public/brand/clgwalamatch-orbit-512.png changes.
 */
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const src = path.resolve("public/brand/clgwalamatch-orbit-512.png");
const res = path.resolve("android/app/src/main/res");

// Sample the artwork's corner so the adaptive background matches seamlessly.
const { data, info } = await sharp(src).raw().toBuffer({ resolveWithObject: true });
const i = (2 * info.width + 2) * info.channels;
const corner = { r: data[i], g: data[i + 1], b: data[i + 2] };
const cornerHex =
  "#" + [corner.r, corner.g, corner.b].map((v) => v.toString(16).padStart(2, "0")).join("");

const legacySizes = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
const adaptiveSizes = { mdpi: 108, hdpi: 162, xhdpi: 216, xxhdpi: 324, xxxhdpi: 432 };

for (const [density, size] of Object.entries(legacySizes)) {
  const dir = path.join(res, `mipmap-${density}`);
  await fs.mkdir(dir, { recursive: true });
  await sharp(src).resize(size, size).png().toFile(path.join(dir, "ic_launcher.png"));
  const circle = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#fff"/></svg>`,
  );
  await sharp(src)
    .resize(size, size)
    .composite([{ input: circle, blend: "dest-in" }])
    .png()
    .toFile(path.join(dir, "ic_launcher_round.png"));
}

for (const [density, size] of Object.entries(adaptiveSizes)) {
  const dir = path.join(res, `mipmap-${density}`);
  await fs.mkdir(dir, { recursive: true });
  // Keep the mark inside the 66dp safe zone of the 108dp adaptive canvas.
  const art = Math.round(size * 0.62);
  const artBuffer = await sharp(src).resize(art, art).png().toBuffer();
  const offset = Math.round((size - art) / 2);
  await sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: artBuffer, left: offset, top: offset }])
    .png()
    .toFile(path.join(dir, "ic_launcher_foreground.png"));
}

const anydpi = path.join(res, "mipmap-anydpi-v26");
await fs.mkdir(anydpi, { recursive: true });
const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/icon_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`;
await fs.writeFile(path.join(anydpi, "ic_launcher.xml"), adaptiveXml);
await fs.writeFile(path.join(anydpi, "ic_launcher_round.xml"), adaptiveXml);

console.log(JSON.stringify({ cornerHex }));
