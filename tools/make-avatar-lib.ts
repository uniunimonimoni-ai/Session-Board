// 標準アイコン (ドット絵の似顔絵) を作る。32x32 のドットを 8 倍して 256px の PNG にする
// usage: bun tools/make-avatar-lib.ts   → avatar-lib/*.png と avatar-lib/index.json を作り直す
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const N = 32, S = 8
type RGB = [number, number, number]
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const shade = (c: RGB, f: number): RGB => c.map(v => Math.max(0, Math.min(255, Math.round(v * f)))) as RGB

// ---- PNG ----
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer)
  dv.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length))); return out
}
function png(px: RGB[][]) {
  const W = N * S, raw = new Uint8Array(W * (W * 3 + 1))
  for (let y = 0; y < W; y++) { raw[y * (W * 3 + 1)] = 0; for (let x = 0; x < W; x++) raw.set(px[Math.floor(y / S)][Math.floor(x / S)], y * (W * 3 + 1) + 1 + x * 3) }
  const ih = new Uint8Array(13), dv = new DataView(ih.buffer); dv.setUint32(0, W); dv.setUint32(4, W); ih[8] = 8; ih[9] = 2
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]
  const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length }
  return all
}

// ---- 似顔絵 ----
type Spec = {
  name: string; bg: string; skin: string; hair: string; shirt: string
  style: 'spiky' | 'short' | 'long' | 'bob' | 'bald' | 'mohawk' | 'bun' | 'cap' | 'beanie' | 'afro' | 'side'
  extra?: ('glasses' | 'shades' | 'beard' | 'mustache' | 'earring' | 'headphones' | 'blush' | 'mask' | 'cig')[]
  acc?: string // 帽子・ヘッドホンなどの色
}
const OUT: RGB = hex('#1b1b1b')

function draw(sp: Spec) {
  const bg = hex(sp.bg), skin = hex(sp.skin), hair = hex(sp.hair), shirt = hex(sp.shirt), acc = hex(sp.acc ?? '#c0392b')
  const g: (RGB | null)[][] = Array.from({ length: N }, () => Array(N).fill(null))
  const set = (x: number, y: number, c: RGB) => { if (x >= 0 && y >= 0 && x < N && y < N) g[y][x] = c }
  const rect = (x0: number, y0: number, x1: number, y1: number, c: RGB) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y, c) }
  const ex = sp.extra ?? []
  // 体と首
  rect(5, 28, 26, 31, shirt); rect(7, 27, 24, 27, shirt); rect(13, 23, 18, 27, shade(skin, .85))
  rect(14, 27, 17, 27, shade(skin, .85)); set(13, 27, shirt); set(18, 27, shirt)
  // 頭 (角を落とす)
  rect(9, 8, 22, 23, skin); for (const [x, y] of [[9, 8], [22, 8], [9, 23], [22, 23], [9, 22], [22, 22], [10, 23], [21, 23]]) g[y][x] = null
  rect(8, 13, 8, 17, skin); rect(23, 13, 23, 17, skin); set(8, 15, shade(skin, .8)); set(23, 15, shade(skin, .8))
  // 顔の影 (右側)
  rect(21, 10, 21, 21, shade(skin, .92))
  // 眉・目
  const dark = shade(hair, .7)
  rect(11, 13, 13, 13, dark); rect(18, 13, 20, 13, dark)
  set(11, 15, [245, 245, 245]); set(12, 15, OUT); set(18, 15, [245, 245, 245]); set(19, 15, OUT)
  // 鼻・口
  set(15, 17, shade(skin, .8)); set(15, 18, shade(skin, .8)); set(16, 18, shade(skin, .8))
  rect(13, 20, 17, 20, shade(skin, .55)); set(14, 21, shade(skin, .75)); set(15, 21, shade(skin, .75)); set(16, 21, shade(skin, .75))
  if (ex.includes('blush')) { set(11, 17, [232, 140, 140]); set(19, 17, [232, 140, 140]) }
  // 髪
  const H = (x0: number, y0: number, x1: number, y1: number) => rect(x0, y0, x1, y1, hair)
  switch (sp.style) {
    case 'spiky': H(8, 6, 23, 10); H(8, 11, 9, 14); H(22, 11, 23, 13)
      for (const x of [8, 11, 14, 17, 20, 23]) { set(x, 5, hair); set(x + 1, 4, hair) }
      rect(10, 11, 12, 11, hair); break
    case 'short': H(9, 6, 22, 9); H(8, 8, 9, 13); H(22, 8, 23, 13); rect(10, 10, 14, 10, hair); break
    case 'side': H(9, 6, 22, 9); H(8, 8, 9, 14); H(22, 8, 23, 12); rect(9, 10, 17, 11, hair); rect(9, 12, 12, 12, hair); break
    case 'long': H(9, 6, 22, 9); H(7, 8, 9, 26); H(22, 8, 24, 26); rect(10, 10, 12, 10, hair); rect(19, 10, 21, 10, hair); break
    case 'bob': H(9, 6, 22, 10); H(7, 8, 9, 21); H(22, 8, 24, 21); rect(10, 11, 21, 11, hair); break
    case 'bald': rect(9, 9, 22, 9, shade(skin, .9)); H(8, 12, 8, 14); H(23, 12, 23, 14); break
    case 'mohawk': rect(14, 2, 17, 9, hair); rect(9, 9, 22, 9, shade(skin, .9)); break
    case 'bun': H(9, 6, 22, 10); H(8, 8, 9, 15); H(22, 8, 23, 15); rect(13, 2, 18, 5, hair); break
    case 'afro': rect(5, 3, 26, 12, hair); rect(5, 13, 8, 20, hair); rect(23, 13, 26, 20, hair); rect(10, 11, 21, 11, hair); break
    case 'cap': H(8, 10, 9, 14); H(22, 10, 23, 14); rect(8, 5, 23, 10, acc); rect(9, 4, 22, 4, acc); rect(4, 10, 15, 11, shade(acc, .75)); break
    case 'beanie': H(8, 11, 9, 15); H(22, 11, 23, 15); rect(8, 4, 23, 11, acc); rect(8, 10, 23, 11, shade(acc, .8)); rect(14, 2, 17, 3, shade(acc, 1.2)); break
  }
  // 小物
  if (ex.includes('beard')) { rect(10, 19, 21, 23, hair); rect(11, 24, 20, 25, hair); rect(13, 20, 17, 20, shade(skin, .55)); rect(14, 21, 16, 21, shade(hair, 1.3)) }
  if (ex.includes('mustache')) rect(12, 19, 18, 19, hair)
  if (ex.includes('glasses')) { for (const x0 of [10, 17]) { rect(x0, 14, x0 + 3, 14, OUT); rect(x0, 16, x0 + 3, 16, OUT); set(x0, 15, OUT); set(x0 + 3, 15, OUT) } set(14, 14, OUT); set(15, 14, OUT); set(16, 14, OUT); set(9, 14, OUT); set(21, 14, OUT) }
  if (ex.includes('shades')) { rect(10, 14, 21, 14, OUT); rect(10, 15, 13, 16, OUT); rect(17, 15, 20, 16, OUT); set(11, 15, [90, 110, 160]); set(18, 15, [90, 110, 160]) }
  if (ex.includes('earring')) set(8, 18, [240, 200, 60])
  if (ex.includes('headphones')) { rect(9, 4, 22, 5, acc); rect(7, 6, 8, 12, acc); rect(23, 6, 24, 12, acc); rect(6, 12, 9, 18, shade(acc, .8)); rect(22, 12, 25, 18, shade(acc, .8)) }
  if (ex.includes('mask')) { rect(10, 18, 21, 23, [230, 236, 240]); rect(9, 18, 9, 18, [230, 236, 240]); rect(22, 18, 22, 18, [230, 236, 240]); rect(11, 20, 20, 20, [205, 212, 218]) }
  if (ex.includes('cig')) { rect(18, 21, 22, 21, [240, 240, 240]); set(23, 21, [230, 90, 40]); set(23, 19, [180, 180, 180]); set(24, 17, [180, 180, 180]) }
  // 輪郭線: 人物のすぐ外側を黒くする
  const px: RGB[][] = g.map(r => r.map(c => c ?? bg))
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    if (g[y][x]) continue
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => g[y + dy]?.[x + dx])) px[y][x] = OUT
  }
  return px
}

const SPECS: Spec[] = [
  { name: 'spiky-black', bg: '#6b8fbf', skin: '#f0dcb4', hair: '#1e1e1e', shirt: '#e0b000', style: 'spiky' },
  { name: 'short-brown-glasses', bg: '#8fbf8f', skin: '#e8c39e', hair: '#5a3a22', shirt: '#2f5d8a', style: 'short', extra: ['glasses'] },
  { name: 'long-red', bg: '#d9a0b0', skin: '#f3d6c0', hair: '#a8322a', shirt: '#3b3b58', style: 'long', extra: ['blush'] },
  { name: 'bob-black', bg: '#c2b4e0', skin: '#f0d2b0', hair: '#202030', shirt: '#d05050', style: 'bob' },
  { name: 'bald-beard', bg: '#e0c080', skin: '#c99a6e', hair: '#3a2a20', shirt: '#5a7a3a', style: 'bald', extra: ['beard'] },
  { name: 'mohawk-green', bg: '#404858', skin: '#e9c9a8', hair: '#30c060', shirt: '#222222', style: 'mohawk', extra: ['earring'] },
  { name: 'bun-blonde', bg: '#a0d0d8', skin: '#f6dcc4', hair: '#e8c25a', shirt: '#8a4fa0', style: 'bun', extra: ['blush'] },
  { name: 'cap-red', bg: '#b8d8a0', skin: '#e2b98f', hair: '#3a2618', shirt: '#f0f0f0', style: 'cap', acc: '#c83a32' },
  { name: 'beanie-blue', bg: '#e8b890', skin: '#8d5f3e', hair: '#151515', shirt: '#3d4f6b', style: 'beanie', acc: '#3a6fc0' },
  { name: 'afro', bg: '#f0d070', skin: '#7a4a2c', hair: '#1a1410', shirt: '#2a8a7a', style: 'afro' },
  { name: 'side-gray-shades', bg: '#90a8c8', skin: '#ecd0b0', hair: '#9a9a9a', shirt: '#1f2a44', style: 'side', extra: ['shades'] },
  { name: 'headphones', bg: '#303848', skin: '#f2d8bc', hair: '#6a3f9a', shirt: '#e06030', style: 'short', extra: ['headphones'], acc: '#e8e8e8' },
  { name: 'mustache-glasses', bg: '#d0c0a8', skin: '#e6bf98', hair: '#6a4630', shirt: '#7a2a2a', style: 'side', extra: ['mustache', 'glasses'] },
  { name: 'mask', bg: '#b0d8f0', skin: '#f0d6b8', hair: '#2a2a2a', shirt: '#4a6a8a', style: 'short', extra: ['mask'] },
  { name: 'long-blonde-shades', bg: '#f0a0a0', skin: '#f5dcc6', hair: '#f0d890', shirt: '#202020', style: 'long', extra: ['shades'] },
  { name: 'spiky-white-cig', bg: '#5a6a5a', skin: '#ddb894', hair: '#e8e8e8', shirt: '#6a5a3a', style: 'spiky', extra: ['mustache', 'earring'] },
]

const dir = join(import.meta.dir, '..', 'avatar-lib')
mkdirSync(dir, { recursive: true })
for (const f of readdirSync(dir)) if (f.endsWith('.png')) unlinkSync(join(dir, f))
const list: string[] = []
SPECS.forEach((sp, i) => { const f = `${String(i + 1).padStart(2, '0')}-${sp.name}.png`; writeFileSync(join(dir, f), png(draw(sp))); list.push(f) })
writeFileSync(join(dir, 'index.json'), JSON.stringify(list, null, 1))
console.log(`${list.length} icons -> ${dir}`)
// 確認用の一覧画像: bun tools/make-avatar-lib.ts --sheet <出力.png>
const si = process.argv.indexOf('--sheet')
if (si > 0) {
  const cols = 4, rows = Math.ceil(SPECS.length / cols), gap = 2, W = cols * (N + gap), Hh = rows * (N + gap)
  const sheet: RGB[][] = Array.from({ length: Hh }, () => Array(W).fill([255, 255, 255] as RGB))
  SPECS.forEach((sp, i) => { const p = draw(sp), ox = (i % cols) * (N + gap), oy = Math.floor(i / cols) * (N + gap); p.forEach((r, y) => r.forEach((c, x) => { sheet[oy + y][ox + x] = c })) })
  // png() は N x N 前提なので、ここだけ簡単に書く
  const SS = 6, w = W * SS, h = Hh * SS, raw = new Uint8Array(h * (w * 3 + 1))
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(sheet[Math.floor(y / SS)][Math.floor(x / SS)], y * (w * 3 + 1) + 1 + x * 3)
  const ih = new Uint8Array(13), dv = new DataView(ih.buffer); dv.setUint32(0, w); dv.setUint32(4, h); ih[8] = 8; ih[9] = 2
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]
  writeFileSync(process.argv[si + 1], Buffer.concat(parts))
}
