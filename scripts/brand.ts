import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "playwright";

const root = join(import.meta.dir, "..");
const CHANNEL = process.env.BROWSER_CHANNEL ?? "chrome";
const INK = "#0f172a";

const read = (path: string) => readFileSync(join(root, path));
const dataUrl = (path: string, type: string) =>
  `data:${type};base64,${read(path).toString("base64")}`;

const MARK = dataUrl("brand/mark.svg", "image/svg+xml");
const MASKABLE = dataUrl("brand/mark-maskable.svg", "image/svg+xml");
const LOGO = dataUrl("brand/logo.svg", "image/svg+xml");
const LOGO_DARK = dataUrl("brand/logo-dark.svg", "image/svg+xml");
const SCREENSHOT = dataUrl(".github/route.jpg", "image/jpeg");

const PAGE_STYLE = `<style>html,body{margin:0;background:transparent}img{display:block}</style>`;

const render = async (width: number, height: number, body: string) => {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  await page.setContent(`<!doctype html>${PAGE_STYLE}${body}`);
  await page.evaluate(() =>
    Promise.all(Array.from(document.images, (image) => image.decode())),
  );
  const shot = await page.screenshot({ omitBackground: true, type: "png" });
  await page.close();
  return shot;
};

const image = (src: string, width: number, height = width) =>
  render(
    width,
    height,
    `<img src="${src}" width="${width}" height="${height}">`,
  );

const card = (width: number, height: number) => {
  const pad = Math.round(height * 0.11);
  return `<div style="position:relative;width:${width}px;height:${height}px;overflow:hidden;background:${INK};font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
  <div style="position:absolute;left:${pad}px;top:${pad}px;bottom:${pad}px;width:${Math.round(width * 0.5)}px;display:flex;flex-direction:column">
    <img src="${LOGO_DARK}" height="64" style="width:auto;align-self:flex-start">
    <div style="margin-top:auto;color:#fff;font-size:58px;font-weight:800;line-height:1.05;letter-spacing:-0.02em">See traffic<br>before you leave.</div>
    <div style="margin-top:22px;color:#cbd5e1;font-size:26px;line-height:1.35">The fastest driving route across Malang, and the city's public CCTV cameras along it.</div>
    <div style="margin-top:28px;color:#94a3b8;font-size:20px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase">Open source · Run it yourself</div>
  </div>
  <img src="${SCREENSHOT}" style="position:absolute;left:${Math.round(width * 0.6)}px;top:${pad}px;height:${height - pad}px;width:auto;border-top-left-radius:20px;box-shadow:0 0 0 1px rgba(255,255,255,0.12),0 30px 80px rgba(0,0,0,0.5)">
</div>`;
};

const browser = await chromium.launch({ channel: CHANNEL, headless: true });

const ico = (pngs: { size: number; data: Buffer }[]) => {
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach(({ size, data }, index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...pngs.map(({ data }) => data)]);
};

const outputs: [string, Buffer][] = [
  ["apps/app/public/icon-192.png", await image(MARK, 192)],
  ["apps/app/public/icon-512.png", await image(MARK, 512)],
  ["apps/app/public/icon-maskable-512.png", await image(MASKABLE, 512)],
  ["apps/app/public/apple-touch-icon.png", await image(MASKABLE, 180)],
  [
    "apps/app/public/favicon.ico",
    ico([
      { size: 16, data: await image(MARK, 16) },
      { size: 32, data: await image(MARK, 32) },
      { size: 48, data: await image(MARK, 48) },
    ]),
  ],
  ["brand/logo.png", await image(LOGO, 580, 128)],
  ["brand/logo-dark.png", await image(LOGO_DARK, 580, 128)],
  ["apps/app/public/og.png", await render(1200, 630, card(1200, 630))],
  ["brand/social-preview.png", await render(1280, 640, card(1280, 640))],
];

await browser.close();

for (const [path, data] of outputs) {
  writeFileSync(join(root, path), data);
  console.log(`wrote ${path} (${data.length} bytes)`);
}
copyFileSync(
  join(root, "brand/mark.svg"),
  join(root, "apps/app/public/favicon.svg"),
);
console.log("wrote public/favicon.svg");
