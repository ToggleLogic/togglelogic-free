// Listing guard (2.6.0): assets/icon.png is a square 512x512 RGBA PNG of at most
// 512 KiB, and its artwork keeps clear of the edges, so a listing tile with
// rounded corners or an inner crop shows the whole logo.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iconPath = path.join(root, "assets/icon.png");

function decodeRgba(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "PNG signature");
  let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat = [];
  for (let i = 8; i < buf.length;) {
    const len = buf.readUInt32BE(i), type = buf.toString("latin1", i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  assert.equal(depth, 8, "8-bit samples"); assert.equal(colorType, 6, "RGBA"); assert.equal(interlace, 0, "not interlaced");
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * 4;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[y * stride + x - 4] : 0, b = y ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y ? out[(y - 1) * stride + x - 4] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, pixels: out };
}

test("listing icon: square 512x512 RGBA PNG of at most 512 KiB", () => {
  const buf = fs.readFileSync(iconPath);
  assert.ok(buf.length <= 512 * 1024, `icon is ${buf.length} bytes`);
  const { width, height } = decodeRgba(buf);
  assert.equal(width, 512); assert.equal(height, 512);
});

test("listing icon: artwork keeps a 10% transparent margin and is centred", () => {
  const { width, height, pixels } = decodeRgba(fs.readFileSync(iconPath));
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 8) {
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
  }
  const margin = Math.floor(width * 0.1);
  assert.ok(left >= margin && top >= margin && width - 1 - right >= margin && height - 1 - bottom >= margin,
    `artwork bbox ${left},${top}-${right},${bottom} enters the ${margin}px margin`);
  assert.ok(Math.abs((left + right) / 2 - (width - 1) / 2) <= 4, "centred horizontally");
  assert.ok(Math.abs((top + bottom) / 2 - (height - 1) / 2) <= 4, "centred vertically");
});
