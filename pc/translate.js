// Quét chữ trên ảnh màn hình (OCR bằng Tesseract, chạy trên máy) rồi dịch bằng Google Translate.
const path = require('path');
const { createWorker } = require('tesseract.js');

let worker = null;
let workerLang = '';
let queue = Promise.resolve();

const CJK = /[぀-ヿ㐀-鿿가-힯]/;

async function getWorker(lang, cachePath) {
  if (worker && workerLang === lang) return worker;
  if (worker) { try { await worker.terminate(); } catch (e) {} worker = null; }
  // Lần đầu dùng mỗi ngôn ngữ sẽ tải dữ liệu nhận dạng về cachePath (cần mạng)
  worker = await createWorker(lang, 1, { cachePath });
  workerLang = lang;
  return worker;
}

// Tesseract chèn dấu cách giữa các chữ Trung/Nhật/Hàn → bỏ đi
function cleanLine(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (CJK.test(t)) t = t.replace(/(?<=[　-鿿＀-￯])\s+(?=[　-鿿＀-￯])/g, '');
  return t;
}

async function googleTranslate(text, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl='
    + encodeURIComponent(to) + '&dt=t&q=' + encodeURIComponent(text);
  // Trong Electron phải dùng net.fetch (mạng của Chromium); fetch của Node bị Google trả 429
  let doFetch = fetch;
  try { const { net } = require('electron'); if (net && net.fetch) doFetch = net.fetch.bind(net); } catch (e) {}
  const res = await doFetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Google Translate trả về lỗi ' + res.status);
  const data = await res.json();
  return (data[0] || []).map(seg => seg[0] || '').join('');
}

// Dịch nhiều dòng: gộp thành từng gói ~1200 ký tự để ít lần gọi mạng
async function translateLines(lines, to) {
  const out = new Array(lines.length).fill('');
  let start = 0;
  while (start < lines.length) {
    let end = start, len = 0;
    while (end < lines.length && (end === start || len + lines[end].length < 1200)) { len += lines[end].length + 1; end++; }
    const chunk = lines.slice(start, end);
    let parts = (await googleTranslate(chunk.join('\n'), to)).split('\n').map(s => s.trim());
    if (parts.length !== chunk.length) {
      // Google gộp/tách dòng khác đi → dịch riêng từng dòng cho khớp vị trí
      parts = [];
      for (const l of chunk) parts.push((await googleTranslate(l, to)).trim());
    }
    for (let i = 0; i < chunk.length; i++) out[start + i] = parts[i] || '';
    start = end;
  }
  return out;
}

// Tách một dòng OCR thành từng cụm chữ liền nhau (mỗi nút/nhãn trên cùng một hàng là một cụm riêng)
function splitLine(line) {
  const words = (line.words || []).filter(w => w.text && w.text.trim());
  if (!words.length) return [];
  const lh = line.bbox.y1 - line.bbox.y0;
  const groups = [[words[0]]];
  for (let i = 1; i < words.length; i++) {
    const gap = words[i].bbox.x0 - words[i - 1].bbox.x1;
    if (gap > lh * 0.7) groups.push([words[i]]); else groups[groups.length - 1].push(words[i]);
  }
  return groups.map(g => {
    const x0 = Math.min(...g.map(w => w.bbox.x0)), x1 = Math.max(...g.map(w => w.bbox.x1));
    const y0 = Math.min(...g.map(w => w.bbox.y0)), y1 = Math.max(...g.map(w => w.bbox.y1));
    const conf = g.reduce((s, w) => s + w.confidence, 0) / g.length;
    const text = cleanLine(g.map(w => w.text).join(' '));
    // Tesseract hay trả khung cao hơn chữ thật (dính cả nền nút). Chữ Trung/Nhật/Hàn gần vuông,
    // nên ước lượng chiều cao chữ từ chiều rộng rồi thu khung lại quanh tâm.
    let ty0 = y0, ty1 = y1;
    if (CJK.test(text)) {
      const t = text.replace(/\s/g, '');
      const cjk = (t.match(/[　-鿿가-힯＀-￯]/g) || []).length;
      const units = cjk + (t.length - cjk) * 0.55;
      const est = (x1 - x0) / Math.max(1, units) * 1.15;
      if (units >= 2 && (y1 - y0) > est * 1.2) { const c = (y0 + y1) / 2; ty0 = Math.round(c - est / 2); ty1 = Math.round(c + est / 2); }
    }
    return { x: x0, y: ty0, w: x1 - x0, h: ty1 - ty0, conf, text, alone: groups.length === 1 };
  }).map((s, i, all) => { s.last = i === all.length - 1; return s; });
}

function usable(seg, imgH) {
  const t = seg.text;
  if (!t || seg.conf < 60 || seg.h < 10) return false;
  if (seg.y + seg.h / 2 < imgH * 0.04) return false;        // thanh trạng thái (giờ, pin, sóng)
  if (!/[\p{L}]/u.test(t)) return false;                      // chỉ có số/ký hiệu
  const letters = t.replace(/[^\p{L}]/gu, '');
  if (CJK.test(t)) return letters.length >= 2 || seg.conf >= 85;
  return letters.length >= 3;
}

// Gộp các dòng nối tiếp của cùng một đoạn văn (tiêu đề xuống dòng…) thành một ô để dịch liền mạch
function mergeParagraphs(segs) {
  const out = [];
  for (const s of segs) {
    const p = out[out.length - 1];
    const lh = p ? p.lineH : 0;
    // Dòng đầu có thể thụt vào vì đứng sau một nhãn nhỏ (dòng sau bắt đầu sát lề hơn)
    const indent = p && p.lines === 1 && s.x < p.x && p.x - s.x < lh * 5;
    if (p && p.last && s.alone
      && (Math.abs(s.x - p.x) < lh * 0.6 || indent)
      && s.h > lh * 0.75 && s.h < lh * 1.33
      && s.y - (p.y + p.h) < lh * 0.8 && s.y > p.y + p.h - lh * 0.3
      && p.lastW > p.w * 0.6) {
      const x1 = Math.max(p.x + p.w, s.x + s.w);
      if (indent) {
        // Bỏ các nhãn nhỏ nằm trước dòng đầu, vì ô gộp sẽ phủ lên chúng
        for (let i = out.length - 2; i >= 0 && out[i].y + out[i].h > p.y + lh * 0.3; i--) {
          if (out[i].x < p.x && out[i].y < p.y + lh) out.splice(i, 1);
        }
      }
      p.x = Math.min(p.x, s.x);
      p.w = x1 - p.x;
      p.h = s.y + s.h - p.y;
      p.text += (CJK.test(p.text.slice(-1)) ? '' : ' ') + s.text;
      p.lines++;
      p.lastW = s.w;
    } else {
      out.push({ x: s.x, y: s.y, w: s.w, h: s.h, lineH: s.h, lines: 1, lastW: s.w, alone: s.alone, last: s.last, text: s.text });
    }
  }
  return out;
}

async function run(png, lang, to, cachePath) {
  const w = await getWorker(lang, cachePath);
  const { data } = await w.recognize(Buffer.from(png));
  const imgH = Math.max(1, ...(data.lines || []).map(l => l.bbox.y1));
  const segs = [];
  for (const l of (data.lines || [])) for (const s of splitLine(l)) if (usable(s, imgH)) segs.push(s);
  const items = mergeParagraphs(segs);
  if (!items.length) return [];
  const vi = await translateLines(items.map(i => i.text), to);
  items.forEach((it, i) => { it.tr = vi[i]; });
  // Ô đã là ngôn ngữ đích (dịch ra y nguyên) thì không cần che lên
  return items.filter(it => it.tr && it.tr.toLowerCase() !== it.text.toLowerCase())
    .map(({ x, y, w, h, lineH, lines, text, tr }) => ({ x, y, w, h, lineH, lines, text, tr }));
}

// Mỗi lúc chỉ quét một ảnh
function scanAndTranslate(png, lang, to, cachePath) {
  const job = queue.then(() => run(png, lang, to, cachePath));
  queue = job.catch(() => {});
  return job;
}

module.exports = { scanAndTranslate };
