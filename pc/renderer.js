// Phone Remote (PC) - cửa sổ: giải mã H.264 bằng WebCodecs, vẽ lên canvas, gửi chuột/bàn phím về điện thoại
const canvas = document.getElementById('screen');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
const $ = (id) => document.getElementById(id);
const devicesSel = $('devices');
const msgEl = $('msg');

const FLAG_KEY = 1, FLAG_CONFIG = 2;
let decoder = null;
let csd = null;            // SPS/PPS (Annex-B)
let waitKey = true;        // chờ khung hình chính đầu tiên
let connected = false;
let frameCount = 0;
const pendingTs = new Map();   // pts → thời điểm đưa vào bộ giải mã
let lagSum = 0, lagN = 0;

function setMsg(text, isError = true) {
  msgEl.textContent = text || '';
  msgEl.style.color = isError ? 'var(--bad)' : 'var(--muted)';
}
function setState(on) {
  connected = on;
  if (!on && typeof phoneScreenOff !== 'undefined') { phoneScreenOff = false; syncScreenBtn(); }
  $('state').textContent = on ? 'đã kết nối' : 'chưa kết nối';
  $('state').className = on ? 'ok' : 'bad';
  $('connect').textContent = on ? 'Ngắt' : 'Kết nối';
  $('empty').style.display = on ? 'none' : '';
  if (!on) { $('fps').textContent = '–'; }
}

// ---------------- Giải mã video ----------------

function codecFromSps(bytes) {
  // Tìm NAL loại 7 (SPS) sau mã bắt đầu 00 00 01, lấy profile/constraint/level
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1 && (bytes[i + 3] & 0x1f) === 7) {
      const hex = (n) => n.toString(16).padStart(2, '0');
      return 'avc1.' + hex(bytes[i + 4]) + hex(bytes[i + 5]) + hex(bytes[i + 6]);
    }
  }
  return 'avc1.640033';
}

function resetDecoder() {
  if (decoder) { try { decoder.close(); } catch (e) {} }
  decoder = new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        $('res').textContent = `${frame.displayWidth}×${frame.displayHeight}`;
      }
      ctx.drawImage(frame, 0, 0);
      const t0 = pendingTs.get(frame.timestamp);
      if (t0 !== undefined) { pendingTs.delete(frame.timestamp); lagSum += performance.now() - t0; lagN++; }
      frame.close();
      frameCount++;
    },
    error: (e) => {
      setMsg('Lỗi giải mã video: ' + e.message);
      waitKey = true;
      window.remote.cmd({ t: 'keyframe' });
    }
  });
  decoder.configure({
    codec: csd ? codecFromSps(csd) : 'avc1.640033',
    optimizeForLatency: true,
    hardwareAcceleration: 'prefer-hardware'
  });
  waitKey = true;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

window.remote.on('video', (p) => {
  if (p.flags & FLAG_CONFIG) {
    csd = p.data;
    resetDecoder();
    return;
  }
  if (!decoder || decoder.state !== 'configured') {
    if (!csd) return;
    resetDecoder();
  }
  const isKey = (p.flags & FLAG_KEY) !== 0;
  if (waitKey && !isKey) return;
  // Nếu bị dồn khung (máy chậm) thì bỏ tới khung chính kế tiếp để không trễ dần
  if (decoder.decodeQueueSize > 8 && !isKey) { waitKey = true; window.remote.cmd({ t: 'keyframe' }); return; }
  waitKey = false;
  pendingTs.set(p.pts, performance.now());
  if (pendingTs.size > 300) pendingTs.clear();
  try {
    decoder.decode(new EncodedVideoChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: p.pts,
      data: isKey && csd ? concat(csd, p.data) : p.data
    }));
  } catch (e) {
    waitKey = true;
  }
});

window.remote.on('config', () => {});
window.remote.on('input', (s) => {
  $('acc').textContent = s.ready ? 'sẵn sàng' : 'chưa sẵn sàng';
  $('acc').className = s.ready ? 'ok' : 'bad';
  if (!s.ready && s.error) setMsg('Chưa điều khiển được: ' + s.error);
});
window.remote.on('notice', (n) => setMsg(n.msg, !n.ok));
window.remote.on('closed', () => { setState(false); setMsg('Mất kết nối với điện thoại.'); });

setInterval(() => {
  if (connected) {
    $('fps').textContent = frameCount + ' khung/giây';
    $('lag').textContent = lagN ? (lagSum / lagN).toFixed(1) + ' ms' : '–';
  }
  frameCount = 0; lagSum = 0; lagN = 0;
}, 1000);

// ---------------- Thiết bị ----------------

async function refreshDevices() {
  try {
    const list = await window.remote.devices();
    devicesSel.innerHTML = '';
    for (const d of list) {
      const o = document.createElement('option');
      o.value = d.id;
      o.textContent = `${d.model || d.id} (${d.state === 'device' ? 'sẵn sàng' : d.state})`;
      o.disabled = d.state !== 'device';
      devicesSel.appendChild(o);
    }
    if (!list.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = 'Không thấy điện thoại';
      devicesSel.appendChild(o);
      setMsg('Cắm cáp USB, bật "Gỡ lỗi USB" và bấm "Cho phép" trên điện thoại.');
    } else if (list.some(d => d.state === 'unauthorized')) {
      setMsg('Điện thoại chưa cho phép gỡ lỗi USB. Hãy bấm "Cho phép" trên điện thoại.');
    } else {
      setMsg('');
    }
  } catch (e) {
    setMsg('Không chạy được ADB: ' + e.message);
  }
}

$('refresh').addEventListener('click', refreshDevices);
$('connect').addEventListener('click', async (ev) => {
  if (connecting) return;
  if (connected) {
    userDisconnected = true;          // bấm Ngắt → không tự nối lại cho tới khi bấm Kết nối
    await window.remote.disconnect();
    setState(false);
    return;
  }
  if (ev.isTrusted) userDisconnected = false;
  connecting = true;
  setMsg('Đang kết nối...', false);
  try { await initAudio(); } catch (e) { console.warn('audio init', e); }
  try {
    csd = null;
    await window.remote.connect(devicesSel.value, readSettings());
    setState(true);
    setMsg('');
    canvas.focus();
  } catch (e) {
    setState(false);
    setMsg(e.message.replace(/^Error invoking remote method '[^']+': Error: /, ''));
  } finally {
    connecting = false;
  }
});

// ---------------- Chuột ----------------

function norm(ev) {
  const r = canvas.getBoundingClientRect();
  const clamp = (v) => Math.max(0, Math.min(1, v));
  return { x: clamp((ev.clientX - r.left) / r.width), y: clamp((ev.clientY - r.top) / r.height) };
}

let pressing = false;
let pendingMove = null;

canvas.addEventListener('pointerdown', (e) => {
  canvas.focus();
  if (!connected) return;
  if (e.button === 2) { window.remote.cmd({ t: 'key', k: 'back' }); return; }
  if (e.button !== 0) return;
  pressing = true;
  canvas.setPointerCapture(e.pointerId);
  window.remote.cmd({ t: 'down', ...norm(e) });
});
canvas.addEventListener('pointermove', (e) => {
  if (!pressing) return;
  // Gom các lần di chuyển trong cùng một khung vẽ
  const first = pendingMove === null;
  pendingMove = norm(e);
  if (first) {
    requestAnimationFrame(() => {
      if (pendingMove && pressing) window.remote.cmd({ t: 'move', ...pendingMove });
      pendingMove = null;
    });
  }
});
function release(e) {
  if (!pressing) return;
  pressing = false;
  pendingMove = null;
  window.remote.cmd({ t: 'up', ...norm(e) });
}
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

// Lăn chuột → sự kiện cuộn thật trên điện thoại (gom theo khung vẽ)
let wheelAcc = 0;
let wheelPos = null;
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!connected || pressing) return;
  const first = wheelAcc === 0;
  wheelAcc += -e.deltaY / 100;
  wheelPos = norm(e);
  if (first) {
    requestAnimationFrame(() => {
      if (wheelAcc !== 0 && wheelPos) window.remote.cmd({ t: 'scroll', x: wheelPos.x, y: wheelPos.y, v: Math.max(-8, Math.min(8, wheelAcc)) });
      wheelAcc = 0;
    });
  }
}, { passive: false });

// ---------------- Bàn phím ----------------

// Dán: đưa clipboard PC (chữ hoặc ảnh) sang điện thoại rồi bấm Dán trên điện thoại
async function pasteFromPc() {
  await window.remote.paste();
}
$('paste').addEventListener('click', pasteFromPc);

let typeBuf = '';
let typeTimer = null;
function flushType() {
  clearTimeout(typeTimer);
  if (!typeBuf) return;
  window.remote.cmd({ t: 'text', s: typeBuf });
  typeBuf = '';
}

canvas.addEventListener('keydown', (e) => {
  if (!connected) return;
  if (e.ctrlKey || e.metaKey) {
    const k = e.key.toLowerCase();
    if (k === 'v') { e.preventDefault(); flushType(); pasteFromPc(); }
    else if (k === 'c') { e.preventDefault(); flushType(); window.remote.cmd({ t: 'keycode', code: 278 }); }  // Copy trên điện thoại
    else if (k === 'x') { e.preventDefault(); flushType(); window.remote.cmd({ t: 'keycode', code: 277 }); }  // Cut trên điện thoại
    return;
  }
  if (e.altKey) return;
  if (e.key === 'Backspace') {
    e.preventDefault();
    // Bộ gõ (Unikey) xoá rồi gõ lại ký tự có dấu: nếu ký tự còn trong bộ đệm thì chỉ cần bỏ khỏi bộ đệm
    if (typeBuf) { typeBuf = Array.from(typeBuf).slice(0, -1).join(''); return; }
    window.remote.cmd({ t: 'bksp' });
    return;
  }
  if (e.key === 'Enter') { e.preventDefault(); flushType(); window.remote.cmd({ t: 'enter' }); return; }
  if (e.key === 'Escape') { e.preventDefault(); flushType(); window.remote.cmd({ t: 'key', k: 'back' }); return; }
  if (e.key === 'Tab') { e.preventDefault(); return; }
  if (e.key.length >= 1 && Array.from(e.key).length === 1) {
    e.preventDefault();
    typeBuf += e.key;
    clearTimeout(typeTimer);
    typeTimer = setTimeout(flushType, 60);
  }
});

document.querySelectorAll('button[data-key]').forEach(b => {
  b.addEventListener('click', () => { window.remote.cmd({ t: 'key', k: b.dataset.key }); canvas.focus(); });
});
document.querySelectorAll('button[data-vol]').forEach(b => {
  b.addEventListener('click', () => { window.remote.cmd({ t: 'vol', d: +b.dataset.vol }); canvas.focus(); });
});

// Bật màn hình và mở bàn phím nhập mật khẩu (phím WAKEUP rồi MENU)
$('wake').addEventListener('click', () => {
  window.remote.cmd({ t: 'keycode', code: 224 });
  setTimeout(() => window.remote.cmd({ t: 'keycode', code: 82 }), 300);
  canvas.focus();
});

// Tắt / bật tấm nền màn hình điện thoại (máy vẫn chạy, PC vẫn xem và điều khiển)
let phoneScreenOff = false;
function syncScreenBtn() {
  $('screenoff').textContent = phoneScreenOff ? 'Bật màn hình ĐT' : 'Tắt màn hình ĐT';
  $('screenoff').classList.toggle('primary', phoneScreenOff);
}
// Có người chạm vào màn hình thật của điện thoại → app đã tự bật màn hình lại
window.remote.on('screenState', (s) => {
  phoneScreenOff = !!s.off;
  syncScreenBtn();
  setMsg('Có chạm vào điện thoại nên màn hình đã bật lại.', false);
});

$('screenoff').addEventListener('click', async () => {
  if (!connected) return;
  phoneScreenOff = await window.remote.screen(!phoneScreenOff);
  syncScreenBtn();
  canvas.focus();
});

// ---------------- Âm thanh: phát tiếng của điện thoại trên loa PC ----------------
let audioCtx = null;
let audioNode = null;
let audioOn = true;
let audioTail = null;   // byte lẻ còn lại của khối trước (mỗi khung = 4 byte)

async function initAudio() {
  if (audioCtx) { if (audioCtx.state === 'suspended') await audioCtx.resume(); return; }
  audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  await audioCtx.audioWorklet.addModule('audio-worklet.js');
  audioNode = new AudioWorkletNode(audioCtx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  audioNode.connect(audioCtx.destination);
}

window.remote.on('audio', (chunk) => {
  if (!audioNode || !audioOn) return;
  let bytes = chunk;
  if (audioTail && audioTail.length) {
    const joined = new Uint8Array(audioTail.length + chunk.length);
    joined.set(audioTail, 0); joined.set(chunk, audioTail.length);
    bytes = joined;
  }
  const usable = bytes.length - (bytes.length % 4);
  audioTail = usable < bytes.length ? bytes.slice(usable) : null;
  if (!usable) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, usable);
  const f32 = new Float32Array(usable / 2);
  for (let i = 0; i < f32.length; i++) f32[i] = view.getInt16(i * 2, true) / 32768;
  audioNode.port.postMessage(f32, [f32.buffer]);
});

function syncAudioBtn() {
  $('audio').textContent = audioOn ? 'Âm thanh: PC' : 'Âm thanh: điện thoại';
  $('audio').classList.toggle('primary', audioOn);
}
window.remote.on('audioState', (s) => {
  audioOn = !!s.on;
  syncAudioBtn();
  if (!s.on && s.error) setMsg('Chưa lấy được âm thanh: ' + s.error);
});
$('audio').addEventListener('click', async () => {
  if (!connected) return;
  try {
    if (!audioOn) await initAudio();
    audioOn = await window.remote.audio(!audioOn);
    audioTail = null;
  } catch (e) {
    audioOn = false;
    setMsg('Chưa lấy được âm thanh: ' + e.message);
  }
  syncAudioBtn();
  canvas.focus();
});
syncAudioBtn();

// ---------------- Cài đặt hình: độ phân giải, khung hình/giây, bitrate ----------------
const PRESETS = {
  lowlag:   { maxSize: 1280, fps: 120, bitrate: 12000000 },  // ít điểm ảnh → nén và giải mã nhanh nhất
  balanced: { maxSize: 1920, fps: 120, bitrate: 20000000 },
  sharp:    { maxSize: 0,    fps: 120, bitrate: 32000000 }   // đúng độ phân giải gốc
};
function readSettings() {
  return { maxSize: +$('setSize').value, fps: +$('setFps').value, bitrate: +$('setBitrate').value };
}
function writeSettings(s) {
  $('setSize').value = String(s.maxSize);
  $('setFps').value = String(s.fps);
  $('setBitrate').value = String(s.bitrate);
}
function matchPreset(s) {
  for (const [name, p] of Object.entries(PRESETS)) {
    if (p.maxSize === s.maxSize && p.fps === s.fps && p.bitrate === s.bitrate) return name;
  }
  return 'custom';
}
function applySettings() {
  const s = readSettings();
  $('preset').value = matchPreset(s);
  try { localStorage.setItem('videoSettings', JSON.stringify(s)); } catch (e) {}
  if (connected) {
    window.remote.cmd({ t: 'video', ...s });   // điện thoại dựng lại bộ nén ngay
    waitKey = true;
  }
}
try {
  const saved = JSON.parse(localStorage.getItem('videoSettings') || 'null');
  writeSettings(saved && typeof saved.fps === 'number' ? saved : PRESETS.sharp);
} catch (e) { writeSettings(PRESETS.sharp); }
$('preset').value = matchPreset(readSettings());
$('preset').addEventListener('change', () => {
  const p = PRESETS[$('preset').value];
  if (p) { writeSettings(p); applySettings(); }
});
['setSize', 'setFps', 'setBitrate'].forEach(id => $(id).addEventListener('change', applySettings));

// ---------------- Tự kết nối khi cắm cáp ----------------
// Chỉ tự nối khi có đúng một điện thoại sẵn sàng và người dùng chưa chủ động bấm Ngắt.
let userDisconnected = false;
let connecting = false;
async function autoConnectTick() {
  if (connected || connecting || userDisconnected) return;
  let list = [];
  try { list = await window.remote.devices(); } catch (e) { return; }
  const ready = list.filter(d => d.state === 'device');
  if (ready.length !== 1) { if (!list.length) await refreshDevices(); return; }
  await refreshDevices();
  devicesSel.value = ready[0].id;
  $('connect').click();
}
setInterval(autoConnectTick, 3000);

setState(false);
refreshDevices().then(autoConnectTick);


// ---------------- Quét & dịch màn hình ----------------
const trLayer = $('trLayer');
let trBusy = false;
let trShown = false;

try {
  const saved = JSON.parse(localStorage.getItem('translateSettings') || '{}');
  if (saved.from) $('trFrom').value = saved.from;
  if (saved.to) $('trTo').value = saved.to;
} catch (e) {}
['trFrom', 'trTo'].forEach(id => $(id).addEventListener('change', () => {
  try { localStorage.setItem('translateSettings', JSON.stringify({ from: $('trFrom').value, to: $('trTo').value })); } catch (e) {}
}));

function clearTranslation() {
  trShown = false;
  trLayer.style.display = 'none';
  trLayer.textContent = '';
}

// Lấy màu nền và màu chữ của một ô từ ảnh chụp, để ô dịch trông như chữ gốc được thay tại chỗ
function boxColors(g, x, y, w, h) {
  x = Math.max(0, Math.floor(x)); y = Math.max(0, Math.floor(y));
  w = Math.max(1, Math.min(g.canvas.width - x, Math.ceil(w)));
  h = Math.max(1, Math.min(g.canvas.height - y, Math.ceil(h)));
  const d = g.getImageData(x, y, w, h).data;
  // Nền = màu xuất hiện nhiều nhất (gom theo bước 16)
  const bins = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const key = (d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4);
    let b = bins.get(key);
    if (!b) { b = [0, 0, 0, 0]; bins.set(key, b); }
    b[0]++; b[1] += d[i]; b[2] += d[i + 1]; b[3] += d[i + 2];
  }
  let best = null;
  for (const b of bins.values()) if (!best || b[0] > best[0]) best = b;
  const bg = [best[1] / best[0], best[2] / best[0], best[3] / best[0]];
  // Chữ = trung bình các điểm khác nền nhiều nhất
  let maxD = 0;
  const dist = new Float32Array(d.length / 4);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) {
    const v = Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]);
    dist[j] = v; if (v > maxD) maxD = v;
  }
  let fg = null;
  if (maxD > 90) {
    let n = 0, r = 0, gg = 0, b = 0;
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      if (dist[j] >= maxD * 0.75) { n++; r += d[i]; gg += d[i + 1]; b += d[i + 2]; }
    }
    fg = [r / n, gg / n, b / n];
  }
  const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  if (!fg || Math.abs(lum(fg) - lum(bg)) < 70) fg = lum(bg) > 140 ? [17, 24, 39] : [248, 250, 252];
  const css = (c) => 'rgb(' + c.map(v => Math.round(v)).join(',') + ')';
  return { bg: css(bg), fg: css(fg) };
}

function showTranslation(items, snap) {
  const g = snap.getContext('2d', { willReadFrequently: true });
  const r = canvas.getBoundingClientRect();
  const p = $('stage').getBoundingClientRect();
  trLayer.textContent = '';
  trLayer.style.left = (r.left - p.left) + 'px';
  trLayer.style.top = (r.top - p.top) + 'px';
  trLayer.style.width = r.width + 'px';
  trLayer.style.height = r.height + 'px';
  trLayer.style.display = 'block';
  const k = r.width / snap.width;
  const PAD = 2;
  // Ô trên màn hình (đã đổi sang toạ độ hiển thị)
  const boxes = items.map(it => ({ it, x: it.x * k - PAD, y: it.y * k - PAD, w: it.w * k + PAD * 2, h: it.h * k + PAD * 2 }));
  for (const b of boxes) {
    const it = b.it;
    const col = boxColors(g, it.x - 2, it.y - 2, it.w + 4, it.h + 4);
    const d = document.createElement('div');
    const span = document.createElement('span');
    span.textContent = it.tr;
    d.appendChild(span);
    d.style.left = b.x + 'px';
    d.style.top = b.y + 'px';
    d.style.minWidth = b.w + 'px';
    d.style.maxWidth = b.w + 'px';
    d.style.height = b.h + 'px';
    d.style.background = col.bg;
    d.style.color = col.fg;
    trLayer.appendChild(d);
    const fits = () => span.offsetHeight <= b.h + 0.5 && span.scrollWidth <= span.clientWidth + 1 && d.offsetWidth <= parseFloat(d.style.maxWidth) + 0.5;
    const shrink = (from, to) => {
      for (let fs = from; fs >= to; fs -= 0.5) { d.style.fontSize = fs + 'px'; if (fits()) return true; }
      return false;
    };
    const start = Math.min(26, it.lineH * k * 0.86);
    // 1) Giữ đúng ô gốc, thu chữ vừa phải
    const single = it.lines === 1;
    if (single) span.style.whiteSpace = 'nowrap';     // chữ gốc một dòng thì ưu tiên giữ một dòng
    if (shrink(start, Math.max(9, start * (single ? 0.8 : 0.62)))) continue;
    // 2) Vẫn chật: nới ô sang phải tới ô kế bên hoặc mép màn hình, không đè lên ô khác
    let right = r.width - 3;
    for (const o of boxes) {
      if (o !== b && o.x > b.x && o.y < b.y + b.h && o.y + o.h > b.y) right = Math.min(right, o.x - 3);
    }
    if (right - b.x > b.w) d.style.maxWidth = (right - b.x) + 'px';
    let done = shrink(start, Math.max(9, start * 0.7));
    // Vẫn không vừa một dòng: cho xuống dòng trong ô và thu chữ tiếp
    if (!done) { span.style.whiteSpace = 'normal'; done = shrink(start, 8); }
    b.w = d.offsetWidth;      // ô chỉ rộng vừa đủ chữ
    if (done) continue;
    // 3) Hết chỗ: giữ cỡ nhỏ nhất, phần thừa bị cắt trong ô
    d.style.fontSize = '8px';
    d.style.alignItems = 'flex-start';
  }
  trShown = true;
}

async function scanTranslate() {
  if (trBusy) return;
  if (trShown) { clearTranslation(); return; }
  if (!connected || canvas.width < 16) { setMsg('Chưa có hình để quét.'); return; }
  trBusy = true;
  $('trBtn').textContent = 'Đang quét…';
  setMsg('Đang quét chữ và dịch… (lần đầu của mỗi ngôn ngữ phải tải dữ liệu nhận dạng, hơi lâu)', false);
  try {
    // Chụp khung hình hiện tại; thu nhỏ bớt nếu quá lớn để quét nhanh hơn
    const scale = Math.min(1, 2800 / Math.max(canvas.width, canvas.height));
    const snap = document.createElement('canvas');
    snap.width = Math.round(canvas.width * scale);
    snap.height = Math.round(canvas.height * scale);
    snap.getContext('2d').drawImage(canvas, 0, 0, snap.width, snap.height);
    const blob = await new Promise(res => snap.toBlob(res, 'image/png'));
    const png = new Uint8Array(await blob.arrayBuffer());
    const items = await window.remote.translate(png, $('trFrom').value, $('trTo').value);
    if (!items.length) { setMsg('Không thấy chữ nào cần dịch.'); }
    else { showTranslation(items, snap); setMsg('Đã dịch ' + items.length + ' ô chữ. F2 hoặc Esc để tắt.', false); }
  } catch (e) {
    setMsg('Không quét/dịch được: ' + String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  } finally {
    trBusy = false;
    $('trBtn').textContent = 'Quét & dịch (F2)';
    canvas.focus();
  }
}

$('trBtn').addEventListener('click', scanTranslate);
window.addEventListener('keydown', (e) => {
  if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); scanTranslate(); }
  else if (e.key === 'Escape' && trShown) { e.preventDefault(); e.stopPropagation(); clearTranslation(); }
}, true);
// Màn hình đổi nội dung thì bản dịch hết đúng → tắt khi người dùng thao tác
canvas.addEventListener('pointerdown', () => { if (trShown) clearTranslation(); }, true);
canvas.addEventListener('wheel', () => { if (trShown) clearTranslation(); }, { capture: true, passive: true });
window.addEventListener('resize', () => { if (trShown) clearTranslation(); });


// ---------------- Google Lens (bảng bên trái) ----------------
const lensPanel = $('lensPanel');
const lensHost = $('lensHost');
const pickLayer = $('pickLayer');
const pickRect = $('pickRect');
let lensOpen = false;
let lensScanned = false;
let picking = false;

function reportLensBounds() {
  if (!lensOpen) { window.remote.lensBounds(null); return; }
  const r = lensHost.getBoundingClientRect();
  window.remote.lensBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
}

async function setLensOpen(open) {
  if (open === lensOpen) return;
  lensOpen = open;
  if (!open) stopPicking();
  if (trShown) clearTranslation();
  $('lensTab').classList.toggle('on', open);
  lensPanel.style.display = open ? 'flex' : 'none';
  await window.remote.lensOpen(open);
  reportLensBounds();
}
new ResizeObserver(reportLensBounds).observe(lensHost);
window.addEventListener('resize', reportLensBounds);

// Chụp khung hình hiện tại (cả màn hình hoặc một vùng, toạ độ theo điểm ảnh của hình) → PNG
async function grabPng(x, y, w, h) {
  const snap = document.createElement('canvas');
  snap.width = Math.round(w);
  snap.height = Math.round(h);
  snap.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, snap.width, snap.height);
  const blob = await new Promise(res => snap.toBlob(res, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

async function lensScan(x, y, w, h) {
  if (!connected || canvas.width < 16) { setMsg('Chưa có hình để quét.'); return; }
  await setLensOpen(true);
  try {
    const png = await grabPng(x, y, w, h);
    lensScanned = true;
    $('lensEmpty').textContent = 'Đang gửi ảnh lên Google Lens…';
    await window.remote.lensScan(png);
    setMsg('Đã gửi ảnh lên Google Lens.', false);
  } catch (e) {
    setMsg('Không quét được bằng Lens: ' + String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

// Chọn vùng: kéo chuột trên màn hình điện thoại (lúc này không gửi chạm xuống điện thoại)
function startPicking() {
  if (!connected || canvas.width < 16) { setMsg('Chưa có hình để quét.'); return; }
  if (trShown) clearTranslation();
  const r = canvas.getBoundingClientRect();
  const p = $('stage').getBoundingClientRect();
  pickLayer.style.left = (r.left - p.left) + 'px';
  pickLayer.style.top = (r.top - p.top) + 'px';
  pickLayer.style.width = r.width + 'px';
  pickLayer.style.height = r.height + 'px';
  pickLayer.style.display = 'block';
  pickRect.style.display = 'none';
  picking = true;
  $('lensPick').classList.add('on');
  setMsg('Kéo chuột trên màn hình điện thoại để chọn vùng cần quét. Esc để huỷ.', false);
}
function stopPicking() {
  picking = false;
  pickLayer.style.display = 'none';
  $('lensPick').classList.remove('on');
}

let pickStart = null;
function pickPos(e) {
  const r = pickLayer.getBoundingClientRect();
  return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)), W: r.width, H: r.height };
}
pickLayer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  pickStart = pickPos(e);
  pickLayer.setPointerCapture(e.pointerId);
  e.preventDefault();
});
pickLayer.addEventListener('pointermove', (e) => {
  if (!pickStart) return;
  const q = pickPos(e);
  pickRect.style.display = 'block';
  pickRect.style.left = Math.min(pickStart.x, q.x) + 'px';
  pickRect.style.top = Math.min(pickStart.y, q.y) + 'px';
  pickRect.style.width = Math.abs(q.x - pickStart.x) + 'px';
  pickRect.style.height = Math.abs(q.y - pickStart.y) + 'px';
});
pickLayer.addEventListener('pointerup', (e) => {
  if (!pickStart) return;
  const a = pickStart, q = pickPos(e);
  pickStart = null;
  stopPicking();
  const kx = canvas.width / q.W, ky = canvas.height / q.H;
  const w = Math.abs(q.x - a.x) * kx, h = Math.abs(q.y - a.y) * ky;
  if (w < 24 || h < 24) { setMsg('Vùng chọn quá nhỏ, hãy kéo rộng hơn.'); return; }
  lensScan(Math.min(a.x, q.x) * kx, Math.min(a.y, q.y) * ky, w, h);
});
pickLayer.addEventListener('pointercancel', () => { pickStart = null; stopPicking(); });
pickLayer.addEventListener('contextmenu', (e) => { e.preventDefault(); pickStart = null; stopPicking(); });

$('lensTab').addEventListener('click', () => setLensOpen(!lensOpen));
$('lensClose').addEventListener('click', () => setLensOpen(false));
$('lensAll').addEventListener('click', () => { stopPicking(); lensScan(0, 0, canvas.width, canvas.height); });
$('lensPick').addEventListener('click', () => { if (picking) stopPicking(); else startPicking(); });
$('lensBack').addEventListener('click', () => window.remote.lensBack());
window.remote.on('lensState', (s) => {
  $('lensBack').disabled = !s.canBack;
  $('lensLoad').style.visibility = s.loading ? 'visible' : 'hidden';
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && picking) { e.preventDefault(); e.stopPropagation(); pickStart = null; stopPicking(); }
  else if (e.key === 'F3') { e.preventDefault(); e.stopPropagation(); setLensOpen(true).then(startPicking); }
}, true);
