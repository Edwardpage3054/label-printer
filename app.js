import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';

const vendor = new URL('./vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor + 'pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const DPI = 203;
const CHANNELS = [
  ['49535343-fe7d-4ae5-8fa9-9fafd205e455', '49535343-8841-43f4-a8d4-ecbe34729bb3'],
  ['000018f0-0000-1000-8000-00805f9b34fb', '00002af1-0000-1000-8000-00805f9b34fb'],
];
const SAVED = { size: '4,6', style: 'sharp', speed: '100', density: '', light: '1.5' };

let device, channel, source, page = 1, turn = 0, label;
let busy = false, cancelled = false, drawing = 0;

const status = text => { $('status').textContent = text; };
const encode = text => new TextEncoder().encode(text);

function refresh() {
  for (const el of document.querySelectorAll('button,select,input')) el.disabled = busy;
  $('cancel').disabled = cancelled;
  $('cancel').hidden = $('progress').hidden = !busy;
  $('work').hidden = !source;
  $('connect').textContent = channel ? 'Connected' : 'Connect';
  const pages = source?.pages ?? 1;
  $('pager').hidden = $('printall').hidden = pages < 2;
  $('pageno').textContent = `Page ${page} of ${pages}`;
  $('print').textContent = pages < 2 ? 'Print' : 'Print this page';
  if (!label) $('print').disabled = $('printall').disabled = true;
  if (page <= 1) $('prev').disabled = true;
  if (page >= pages) $('next').disabled = true;
}

// ---- Reading files ----

function blank(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  return [canvas, g];
}

// A source draws any rectangle of a page straight at the final print size,
// so barcodes are never scaled twice.
async function openFile(file) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    const doc = await pdfjs.getDocument({
      data: await file.arrayBuffer(),
      cMapUrl: vendor + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: vendor + 'standard_fonts/',
      isEvalSupported: false,
    }).promise;
    return {
      pages: doc.numPages,
      close: () => doc.destroy(),
      async size(n) {
        const v = (await doc.getPage(n)).getViewport({ scale: 1 });
        return [v.width, v.height];
      },
      async draw(n, r, scale) {
        const [canvas, g] = blank(r.w * scale, r.h * scale);
        const viewport = (await doc.getPage(n)).getViewport({ scale, offsetX: -r.x * scale, offsetY: -r.y * scale });
        await (await doc.getPage(n)).render({ canvasContext: g, viewport, intent: 'print' }).promise;
        return canvas;
      },
    };
  }
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.src = url;
  try { await img.decode(); } catch (e) { URL.revokeObjectURL(url); throw e; }
  return {
    pages: 1,
    close: () => URL.revokeObjectURL(url),
    size: async () => [img.naturalWidth, img.naturalHeight],
    async draw(n, r, scale) {
      const [canvas, g] = blank(r.w * scale, r.h * scale);
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, -r.x * scale, -r.y * scale, img.naturalWidth * scale, img.naturalHeight * scale);
      return canvas;
    },
  };
}

// ---- Turning a page into black and white dots ----

async function trim(src, n, r) {
  const scale = 1000 / Math.max(r.w, r.h);
  const canvas = await src.draw(n, r, scale);
  const { width: w, height: h } = canvas;
  const px = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (px[i] + px[i + 1] + px[i + 2] < 690) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return r;
  x0 = Math.max(0, x0 - 2); y0 = Math.max(0, y0 - 2);
  x1 = Math.min(w, x1 + 3); y1 = Math.min(h, y1 + 3);
  return { x: r.x + x0 / scale, y: r.y + y0 / scale, w: (x1 - x0) / scale, h: (y1 - y0) / scale };
}

function toDots(canvas, shaded) {
  const { width: w, height: h } = canvas;
  const px = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const grey = new Float32Array(w * h);
  for (let i = 0; i < grey.length; i++) grey[i] = px[i * 4] * .299 + px[i * 4 + 1] * .587 + px[i * 4 + 2] * .114;
  const stride = Math.ceil(w / 8);
  const bits = new Uint8Array(stride * h).fill(255); // TSPL: 0 bit = black
  if (shaded) {
    // Printed dots spread and darken the picture, so lighten it first.
    const gamma = 1 / Number($('light').value);
    for (let i = 0; i < grey.length; i++) grey[i] = 255 * (grey[i] / 255) ** gamma;
  }
  let seed = 1; // fixed, so the print always matches the preview
  for (let y = 0; y < h; y++) {
    // Photos: Floyd-Steinberg, alternating direction and with a slightly
    // random threshold, so the dots do not line up into visible rows.
    const step = shaded && y % 2 ? -1 : 1;
    for (let x = step > 0 ? 0 : w - 1; x >= 0 && x < w; x += step) {
      const i = y * w + x;
      let limit = 160;
      if (shaded) {
        seed = (seed * 48271) % 2147483647;
        limit = 128 + (seed / 2147483647 - .5) * 90;
      }
      const black = grey[i] < limit;
      if (black) bits[y * stride + (x >> 3)] &= ~(128 >> (x & 7));
      if (!shaded) continue;
      const err = grey[i] - (black ? 0 : 255);
      const ahead = x + step >= 0 && x + step < w, behind = x - step >= 0 && x - step < w;
      if (ahead) grey[i + step] += err * 7 / 16;
      if (y + 1 < h) {
        if (behind) grey[i + w - step] += err * 3 / 16;
        grey[i + w] += err * 5 / 16;
        if (ahead) grey[i + w + step] += err / 16;
      }
    }
  }
  return { w, h, stride, bits };
}

async function makeLabel(src, n) {
  const [inW, inH] = $('size').value.split(',').map(Number);
  const W = Math.floor(inW * DPI), H = Math.floor(inH * DPI);
  const area = $('area').value;
  const [pw, ph] = await src.size(n);
  let r = { x: 0, y: 0, w: pw, h: ph };
  if (area === 'top' || area === 'bottom') r = { x: 0, y: area === 'top' ? 0 : ph / 2, w: pw, h: ph / 2 };
  if (area === 'left' || area === 'right') r = { x: area === 'left' ? 0 : pw / 2, y: 0, w: pw / 2, h: ph };

  // A page already shaped like the label keeps its own margins.
  const ratio = Math.max(pw, ph) / Math.min(pw, ph) / (Math.max(W, H) / Math.min(W, H));
  const whole = area === 'full' || (area === 'auto' && Math.abs(ratio - 1) < .03);
  if (!whole) r = await trim(src, n, r);
  const margin = whole ? 0 : 16;

  const turns = ((r.w > r.h) !== (W > H) && r.w !== r.h && W !== H ? 1 : 0) + turn;
  const sideways = turns % 2 === 1;
  const scale = Math.min((W - 2 * margin) / (sideways ? r.h : r.w), (H - 2 * margin) / (sideways ? r.w : r.h));
  const art = await src.draw(n, r, scale);
  const [canvas, g] = blank(W, H);
  const aw = sideways ? art.height : art.width, ah = sideways ? art.width : art.height;
  g.translate(Math.floor((W - aw) / 2), Math.floor((H - ah) / 2));
  if (turns % 4 === 1) g.translate(aw, 0);
  if (turns % 4 === 2) g.translate(aw, ah);
  if (turns % 4 === 3) g.translate(0, ah);
  g.rotate(turns % 4 * Math.PI / 2);
  g.imageSmoothingEnabled = false;
  g.drawImage(art, 0, 0);
  return { ...toDots(canvas, $('style').value === 'photo'), inW, inH };
}

async function redraw() {
  if (!source) return;
  const job = ++drawing;
  label = null;
  refresh();
  try {
    const made = await makeLabel(source, page);
    if (job !== drawing) return;
    label = made;
    const canvas = $('preview');
    canvas.width = made.w;
    canvas.height = made.h;
    const g = canvas.getContext('2d'), out = g.createImageData(made.w, made.h);
    for (let y = 0; y < made.h; y++) for (let x = 0; x < made.w; x++) {
      const i = (y * made.w + x) * 4;
      out.data[i] = out.data[i + 1] = out.data[i + 2] = made.bits[y * made.stride + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0;
      out.data[i + 3] = 255;
    }
    g.putImageData(out, 0, 0);
  } catch (e) {
    if (job === drawing) status('Could not draw this page: ' + e.message);
  }
  refresh();
}

// ---- Printing ----

// The 420B keeps only the last 32 drawing commands of a label and drops the
// earlier ones, so stay well below that.
const MAX_BLOCKS = 12;
const bytes = b => (b.x1 - b.x0) * (b.y1 - b.y0);
const union = (a, b) => ({
  x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
});

// Finds a few rectangles (x in bytes, y in dots) that cover all the ink, with
// as little blank space as possible.
function findBlocks(l) {
  const STRIP = 24;
  let blocks = [];
  for (let y0 = 0; y0 < l.h; y0 += STRIP) {
    const y1 = Math.min(l.h, y0 + STRIP);
    const inked = x => {
      for (let y = y0; y < y1; y++) if (l.bits[y * l.stride + x] !== 255) return true;
      return false;
    };
    let last;
    for (let x = 0; x < l.stride; x++) {
      if (!inked(x)) continue;
      if (last && x - last.x1 <= 2) last.x1 = x + 1;
      else blocks.push(last = { x0: x, x1: x + 1, y0, y1 });
    }
  }
  // Join the pair that adds the least blank space until few enough remain.
  const nearest = i => {
    const best = { cost: Infinity };
    blocks.forEach((b, j) => {
      if (j === i || !b) return;
      const cost = bytes(union(blocks[i], b)) - bytes(blocks[i]) - bytes(b);
      if (cost < best.cost) { best.cost = cost; best.j = j; }
    });
    return best;
  };
  const best = blocks.map((_, i) => nearest(i));
  for (let left = blocks.length; left > MAX_BLOCKS; left--) {
    let i = -1;
    blocks.forEach((b, k) => { if (b && (i < 0 || best[k].cost < best[i].cost)) i = k; });
    const j = best[i].j;
    blocks[i] = union(blocks[i], blocks[j]);
    blocks[j] = null;
    blocks.forEach((b, k) => { if (b && (k === i || best[k].j === i || best[k].j === j)) best[k] = nearest(k); });
  }
  blocks = blocks.filter(Boolean);
  // Use spare blocks to split big ones, so Cancel does not wait long.
  while (blocks.length && blocks.length < MAX_BLOCKS) {
    const big = blocks.reduce((a, b) => bytes(b) > bytes(a) ? b : a);
    if (bytes(big) < 8000) break;
    const middle = (big.y0 + big.y1) >> 1;
    blocks.push({ ...big, y0: middle });
    big.y1 = middle;
  }
  return blocks;
}

function commands(l, copies) {
  const density = $('density').value;
  const parts = [encode(`\r\nSIZE ${l.inW},${l.inH}\r\nGAP 0.12,0\r\nDIRECTION 0\r\n${density && `DENSITY ${density}\r\n`}CLS\r\n`)];
  for (const { x0, y0, x1, y1 } of findBlocks(l)) {
    const w = x1 - x0, h = y1 - y0;
    const head = encode(`BITMAP ${x0 * 8},${y0},${w},${h},0,`);
    const part = new Uint8Array(head.length + w * h + 2);
    part.set(head);
    for (let y = 0; y < h; y++) {
      const from = (y0 + y) * l.stride + x0;
      part.set(l.bits.subarray(from, from + w), head.length + y * w);
    }
    part.set([13, 10], part.length - 2);
    parts.push(part);
  }
  parts.push(encode(`PRINT 1,${copies}\r\n`));
  return parts;
}

async function connect() {
  if (channel && device?.gatt.connected) return;
  if (!navigator.bluetooth) throw new Error('This browser has no Bluetooth. Open this page in the Bluefy app.');
  if (!device) {
    const picked = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: CHANNELS.map(c => c[0]) });
    picked.addEventListener('gattserverdisconnected', () => {
      if (picked !== device) return;
      channel = null;
      if (!busy) status('Printer disconnected.');
      refresh();
    });
    device = picked;
  }
  status('Connecting...');
  channel = null;
  try {
    const server = await device.gatt.connect();
    for (const [service, characteristic] of CHANNELS) {
      try {
        channel = await (await server.getPrimaryService(service)).getCharacteristic(characteristic);
        break;
      } catch { /* try the next channel */ }
    }
    if (!channel) throw new Error('That device is not a supported printer.');
  } catch (e) {
    device = null; // let the user pick again
    throw e;
  }
}

const write = data => channel.writeValueWithResponse ? channel.writeValueWithResponse(data) : channel.writeValue(data);

async function send(parts, onProgress) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const data = new Uint8Array(total), ends = [];
  let at = 0;
  for (const part of parts) { data.set(part, at); at += part.length; ends.push(at); }
  const beforePrint = ends[ends.length - 2];
  let size = Number($('speed').value), sent = 0;
  while (sent < total) {
    // Stop only after a finished block, and never once PRINT has begun.
    let end = Math.min(total, sent + size);
    if (cancelled && sent < beforePrint) {
      const stop = sent ? ends.find(e => e >= sent) : 0;
      if (stop === sent) return false;
      end = Math.min(end, stop);
    }
    try {
      await write(data.slice(sent, end));
    } catch (e) {
      if (sent || size === 20 || !channel) throw e;
      size = 20; // the first packet was refused, so use small ones
      continue;
    }
    sent = end;
    onProgress(sent / total);
  }
  return true;
}

async function print(pages) {
  const copies = Math.min(99, Math.max(1, Math.floor(Number($('copies').value)) || 1));
  $('copies').value = copies;
  busy = true; cancelled = false;
  $('progress').value = 0;
  refresh();
  let lock, sending = false;
  try {
    await connect();
    try { lock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
    const start = Date.now();
    let done = 0;
    for (const n of pages) {
      status(pages.length > 1 ? `Sending page ${n} of ${source.pages}...` : 'Sending...');
      const parts = commands(n === page ? label : await makeLabel(source, n), copies);
      sending = true;
      const finished = await send(parts, f => { $('progress').value = (done + f) / pages.length; });
      sending = false;
      if (!finished) break;
      done++;
    }
    status(cancelled && done < pages.length
      ? `Cancelled. ${done} of ${pages.length} pages were sent.`
      : `Sent in ${Math.round((Date.now() - start) / 1000)} s.`);
  } catch (e) {
    status(sending
      ? `Printing stopped: ${e.message}. Turn the printer off and on before trying again.`
      : e.message);
  }
  try { await lock?.release(); } catch { /* already released */ }
  busy = false;
  refresh();
}

// ---- Controls ----

$('connect').onclick = async () => {
  busy = true; refresh();
  try { await connect(); status(`Connected to ${device.name || 'printer'}.`); } catch (e) { status(e.message); }
  busy = false; refresh();
};
$('file').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  status('Opening...');
  try {
    const opened = await openFile(file);
    source?.close();
    source = opened;
    page = 1; turn = 0;
    $('area').value = 'auto';
    status(file.name);
    await redraw();
  } catch (err) {
    status(err.name === 'PasswordException' ? 'This PDF is locked with a password.' : 'Could not open that file.');
  }
};
const go = step => { page += step; redraw(); };
$('prev').onclick = () => go(-1);
$('next').onclick = () => go(1);
$('rotate').onclick = () => { turn = (turn + 1) % 4; redraw(); };
$('print').onclick = () => print([page]);
$('printall').onclick = () => print(Array.from({ length: source.pages }, (_, i) => i + 1));
$('cancel').onclick = () => { cancelled = true; refresh(); };
for (const id of ['size', 'area', 'style', 'light']) $(id).addEventListener('change', redraw);
for (const [id, fallback] of Object.entries(SAVED)) {
  let value = null;
  try { value = localStorage.getItem(id); } catch { /* storage is off */ }
  $(id).value = value ?? fallback;
  if ($(id).selectedIndex < 0) $(id).value = fallback;
  $(id).addEventListener('change', () => { try { localStorage.setItem(id, $(id).value); } catch { /* storage is off */ } });
}
if (!navigator.bluetooth) status('To print, open this page in the Bluefy app. You can still preview labels here.');
refresh();
