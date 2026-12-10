// The Add page's capture ways: a camera photo, a pasted file, and several
// photos combined into one multi-page receipt the reader can still read.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { pdfPageImages, upload } from '../src/receipts';
import { request } from './helpers';

test('Add offers a photo, a paste and combining photos into one receipt', async () => {
  const page = await (await request('/add')).text();
  expect(page).toContain('capture="environment"');
  expect(page).toContain('Take a photo');
  expect(page).toContain('name="combine"');
  expect(page).toContain('Combine photos into one receipt');
  expect(page).toContain('or paste one');
  const script = await (await request('/assets/add.js')).text();
  expect(script).toContain("addEventListener('paste'");
  expect(script).toContain('combinePdf');
  expect(script).toContain('new DataTransfer()');
  expect(script).toContain('f-camera');
});

// The same fixed-shape PDF the browser builder writes, one raw RGB page each.
async function photoPdf(pages: { w: number; h: number }[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const images: Uint8Array[] = [];
  for (const p of pages) {
    const raw = new Uint8Array(p.w * p.h * 3).fill(128);
    const stream = new CompressionStream('deflate');
    const writer = stream.writable.getWriter();
    await writer.write(raw);
    await writer.close();
    images.push(new Uint8Array(await new Response(stream.readable).arrayBuffer()));
  }
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (part: string | Uint8Array) => {
    const b = typeof part === 'string' ? enc.encode(part) : part;
    chunks.push(b);
    size += b.length;
  };
  const obj = (n: number, body: string | (string | Uint8Array)[]) => {
    offsets[n] = size;
    push(`${n} 0 obj\n`);
    if (typeof body === 'string') push(body);
    else body.forEach(push);
    push('\nendobj\n');
  };
  const pageObj = (i: number) => 3 + i * 3;
  push('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  pages.forEach((p, i) => {
    const content = `q ${p.w} 0 0 ${p.h} 0 0 cm /Im${i} Do Q`;
    obj(
      pageObj(i),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.w} ${p.h}] /Contents ${4 + i * 3} 0 R /Resources << /XObject << /Im${i} ${5 + i * 3} 0 R >> >> >>`,
    );
    obj(4 + i * 3, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(5 + i * 3, [
      `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${images[i]!.length} >>\nstream\n`,
      images[i]!,
      '\nendstream',
    ]);
  });
  const xref = size;
  const count = 3 + pages.length * 3;
  let tail = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let n = 1; n < count; n++) tail += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  tail += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  push(tail);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

test('a combined photo PDF hands its pages to the reader as pictures', async () => {
  const pdf = await photoPdf([
    { w: 200, h: 120 },
    { w: 200, h: 120 },
  ]);
  const images = await pdfPageImages(pdf);
  expect(images).toHaveLength(2);
  expect(images[0]!.content_type).toBe('image/png');
  expect(atob(images[0]!.base64.slice(0, 12))).toContain('PNG');
  const receipt = await upload(env, pdf, 'receipt-photos.pdf', 'application/pdf');
  expect(receipt.media_type).toBe('application/pdf');
  // Read with the pages as pictures, not refused for having no words.
  expect(receipt.review_reasons_json).not.toContain('pdf_no_text');
  expect(receipt.ai_json).toContain('deterministic-local-mock-v1');
});
