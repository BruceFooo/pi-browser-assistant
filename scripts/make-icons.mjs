// Generates icons/icon{16,32,48,128}.png for pi Browser Assistant.
// Dependency-free PNG writer (RGBA, filter 0 per scanline, zlib deflate).
// Art: rounded square, a "pi" glyph, and a small link dot.

import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'chrome-extension', 'icons')
mkdirSync(outDir, { recursive: true })

const BG = [31, 111, 235, 255]      // #1f6feb
const FG = [255, 255, 255, 255]
const DOT = [63, 185, 80, 255]      // #3fb950

const crcTable = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(bytes) {
  let c = 0 ^ -1
  for (const byte of bytes) c = (c >>> 8) ^ crcTable[(c ^ byte) & 0xff]
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

function encodePng(size, pixels) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // truecolour with alpha
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y += 1) {
    const offset = y * (size * 4 + 1)
    raw[offset] = 0
    pixels.copy(raw, offset + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

function insideRounded(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius)
  const cy = Math.min(Math.max(y, radius), size - radius)
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius
}

function rect(x, y, x0, y0, x1, y1) {
  return x >= x0 && x < x1 && y >= y0 && y < y1
}

function draw(size) {
  const pixels = Buffer.alloc(size * size * 4)
  const radius = Math.max(2, Math.round(size * 0.18))
  // A "pi": a wide bar with a serif drop at each end, then two stems below it.
  const bar = { x0: Math.round(size * 0.14), x1: Math.round(size * 0.86), y0: Math.round(size * 0.22), y1: Math.round(size * 0.33) }
  const serif = Math.round(size * 0.05)
  const stems = { y0: bar.y1 - 1, y1: Math.round(size * 0.78) }
  const left = { x0: Math.round(size * 0.27), x1: Math.round(size * 0.37), ...stems }
  const right = { x0: Math.round(size * 0.56), x1: Math.round(size * 0.66), ...stems }
  const dotR = Math.max(1.5, size * 0.11)
  const dotX = size * 0.80
  const dotY = size * 0.78
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4
      if (!insideRounded(x + 0.5, y + 0.5, size, radius)) continue
      let colour = BG
      if (rect(x, y, bar.x0, bar.y0, bar.x1, bar.y1)) colour = FG
      else if (rect(x, y, bar.x0, bar.y1, bar.x0 + serif, bar.y1 + serif)) colour = FG
      else if (rect(x, y, bar.x1 - serif, bar.y1, bar.x1, bar.y1 + serif)) colour = FG
      else if (rect(x, y, left.x0, left.y0, left.x1, left.y1)) colour = FG
      else if (rect(x, y, right.x0, right.y0, right.x1, right.y1)) colour = FG
      else if ((x + 0.5 - dotX) ** 2 + (y + 0.5 - dotY) ** 2 <= dotR * dotR) colour = DOT
      pixels[offset] = colour[0]
      pixels[offset + 1] = colour[1]
      pixels[offset + 2] = colour[2]
      pixels[offset + 3] = colour[3]
    }
  }
  return pixels
}

for (const size of [16, 32, 48, 128]) {
  const path = join(outDir, `icon${size}.png`)
  writeFileSync(path, encodePng(size, draw(size)))
  console.log(`wrote ${path}`)
}
