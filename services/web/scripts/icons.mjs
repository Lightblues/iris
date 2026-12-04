// Renders the web app's icons from public/icon.svg with headless Chromium (Playwright), and copies icon.svg to the
// repository-root public/, where Paseo's project-icon resolver looks before services/ and would otherwise pick the
// extension's icon-16.png. The SVG is a trace of the rose dolphin tile, the mark since 2026-11-06.
//
// - icon-192, icon-512, apple-touch-icon (180): full-bleed opaque squares; iOS and desktops round them themselves.
// - icon-maskable-{192,512}: the glyph scaled by MASK_K around the centre, so it stays inside the 40 % safe circle.
//
//   node scripts/icons.mjs      # from services/web; playwright comes from the root devDependencies
//   First run on a machine: pnpm exec playwright install chromium
import { copyFileSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const pub = fileURLToPath(new URL('../public/', import.meta.url))
const rootPub = fileURLToPath(new URL('../../../public/', import.meta.url))
const MASK_K = 0.8
const src = readFileSync(`${pub}icon.svg`, 'utf8')
const square = src.replace(/ rx="[^"]*"/, '')
const masked = square.replace(/(<rect [^>]*\/>)([\s\S]*)(<\/svg>)/, (_, tile, glyph, end) =>
  `${tile}<g transform="translate(256 256) scale(${MASK_K}) translate(-256 -256)">${glyph}</g>${end}`)
const outputs = {
  'icon-192.png': [square, 192],
  'icon-512.png': [square, 512],
  'apple-touch-icon.png': [square, 180],
  'icon-maskable-192.png': [masked, 192],
  'icon-maskable-512.png': [masked, 512],
}

const browser = await chromium.launch()
const page = await browser.newPage()
for (const [name, [svg, size]] of Object.entries(outputs)) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<body style="margin:0">${svg.replace('<svg ', `<svg width="${size}" height="${size}" style="display:block" `)}</body>`)
  await page.locator('svg').screenshot({ path: `${pub}${name}` })
  console.log(`${name.padEnd(24)} ${size}x${size}`)
}
// Farthest glyph pixel from the centre of the maskable tile, as a share of the width (the safe circle is 40 %).
const reach = await page.evaluate(async () => {
  const svg = document.querySelector('svg')
  const img = new Image()
  img.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`
  await img.decode()
  const n = 512, ctx = Object.assign(document.createElement('canvas'), { width: n, height: n }).getContext('2d')
  ctx.drawImage(img, 0, 0, n, n)
  const px = ctx.getImageData(0, 0, n, n).data
  let max = 0
  for (let i = 0; i < px.length; i += 4) {
    if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) < 60) continue
    const p = i / 4
    max = Math.max(max, Math.hypot((p % n) + 0.5 - n / 2, Math.floor(p / n) + 0.5 - n / 2))
  }
  return max / n
})
console.log(`maskable glyph reach     ${(reach * 100).toFixed(1)} % (safe circle 40 %)`)
await browser.close()

copyFileSync(`${pub}icon.svg`, `${rootPub}icon.svg`)
console.log(`icon.svg                 ${statSync(`${pub}icon.svg`).size} bytes, copied to the repository-root public/`)
