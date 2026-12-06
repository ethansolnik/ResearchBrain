import { init } from '@embedpdf/pdfium';
import wasm from '@embedpdf/pdfium/pdfium.wasm';

let ready: Promise<any> | null = null;
function pdfium() {
  ready ??= init({
    instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
      WebAssembly.instantiate(wasm as WebAssembly.Module, imports).then(i => done(i, wasm as WebAssembly.Module));
      return {};
    },
  } as any).then((P: any) => { P.PDFiumExt_Init(); return P; }).catch((e: unknown) => { ready = null; throw e; });
  return ready;
}

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type: string, data: Uint8Array) {
  const o = new Uint8Array(12 + data.length), dv = new DataView(o.buffer);
  dv.setUint32(0, data.length); o.set(new TextEncoder().encode(type), 4); o.set(data, 8);
  dv.setUint32(8 + data.length, crc32(o.subarray(4, 8 + data.length)));
  return o;
}
async function png(rgb: Uint8Array, W: number, H: number) {
  const raw = new Uint8Array((W * 3 + 1) * H);   // filter byte 0 per row
  for (let y = 0; y < H; y++) raw.set(rgb.subarray(y * W * 3, (y + 1) * W * 3), y * (W * 3 + 1) + 1);
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W); dv.setUint32(4, H); ihdr.set([8, 2, 0, 0, 0], 8);   // 8-bit RGB
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** page is 1-based, as everywhere in the library */
export async function renderPage(pdf: ArrayBuffer, page: number, size: number): Promise<{ png: Uint8Array; width: number; height: number; pages: number }> {
  const P = await pdfium();
  const bytes = new Uint8Array(pdf);
  const ptr = P.pdfium.wasmExports.malloc(bytes.length);
  let doc = 0, pg = 0, bmp = 0;
  try {
    P.pdfium.HEAPU8.set(bytes, ptr);
    doc = P.FPDF_LoadMemDocument(ptr, bytes.length, '');
    if (!doc) throw new Error(`PDFium could not open the file (error ${P.FPDF_GetLastError()})`);
    const pages = P.FPDF_GetPageCount(doc);
    if (page < 1 || page > pages) throw new Error(`page ${page} is outside 1-${pages}`);
    pg = P.FPDF_LoadPage(doc, page - 1);
    const w = P.FPDF_GetPageWidthF(pg), h = P.FPDF_GetPageHeightF(pg);
    const k = size / Math.max(w, h), W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
    bmp = P.FPDFBitmap_Create(W, H, 0);
    P.FPDFBitmap_FillRect(bmp, 0, 0, W, H, 0xffffffff);
    P.FPDF_RenderPageBitmap(bmp, pg, 0, 0, W, H, 0, 0x01 | 0x10);   // FPDF_ANNOT | FPDF_LCD_TEXT
    const buf = P.FPDFBitmap_GetBuffer(bmp), stride = P.FPDFBitmap_GetStride(bmp);
    const src = P.pdfium.HEAPU8.subarray(buf, buf + stride * H), rgb = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {   // PDFium BGRx -> RGB
      const s = y * stride + x * 4, d = (y * W + x) * 3; rgb[d] = src[s + 2]; rgb[d + 1] = src[s + 1]; rgb[d + 2] = src[s];
    }
    return { png: await png(rgb, W, H), width: W, height: H, pages };
  } finally {
    if (bmp) P.FPDFBitmap_Destroy(bmp);
    if (pg) P.FPDF_ClosePage(pg);
    if (doc) P.FPDF_CloseDocument(doc);
    P.pdfium.wasmExports.free(ptr);
  }
}
