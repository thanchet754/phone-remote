// Google Lens trong bảng bên trái: tải ảnh màn hình lên Lens và hiện trang kết quả ngay trong cửa sổ app.
const { WebContentsView } = require('electron');

const PANEL_WIDTH = 440;
let view = null;
let hasPage = false;
let bounds = null;
let grown = false;

function setup(getWin, ipcMain, send) {
  function ensureView() {
    const win = getWin();
    if (view || !win || win.isDestroyed()) return view;
    // Phiên riêng, lưu lại cookie để lần sau không phải xác minh lại với Google
    view = new WebContentsView({ webPreferences: { partition: 'persist:lens' } });
    const wc = view.webContents;
    wc.setUserAgent(wc.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ phone-remote-pc\/\S+/, ''));
    // Liên kết mở tab mới → mở ngay trong bảng, không bật trình duyệt ngoài
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) wc.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    const state = () => send('lensState', { canBack: wc.navigationHistory.canGoBack(), loading: wc.isLoading() });
    wc.on('did-start-loading', state);
    wc.on('did-stop-loading', state);
    wc.on('did-navigate', state);
    wc.on('did-navigate-in-page', state);
    view.setVisible(false);
    win.contentView.addChildView(view);
    win.once('closed', () => { view = null; hasPage = false; grown = false; });
    return view;
  }

  function place() {
    if (!view) return;
    const show = !!bounds && hasPage;
    if (show) view.setBounds(bounds);
    view.setVisible(show);
  }

  // Mở/đóng bảng: nới hoặc thu cửa sổ để khung điện thoại không bị bóp nhỏ
  ipcMain.handle('lensOpen', (_e, open) => {
    const win = getWin();
    if (!win || win.isDestroyed()) return false;
    if (!win.isMaximized() && !win.isFullScreen() && !!open !== grown) {
      const [w, h] = win.getSize();
      win.setSize(Math.max(520, w + (open ? PANEL_WIDTH : -PANEL_WIDTH)), h);
      grown = !!open;
    }
    if (!open) { bounds = null; place(); }
    return true;
  });

  // Vị trí vùng hiển thị kết quả trong cửa sổ (px)
  ipcMain.on('lensBounds', (_e, b) => {
    if (b && b.width > 20 && b.height > 20) {
      bounds = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
    } else bounds = null;
    place();
  });

  // Gửi ảnh PNG lên Google Lens
  ipcMain.handle('lensScan', async (_e, png) => {
    const v = ensureView();
    if (!v) return false;
    const body = Buffer.from(png);
    if (body.length < 100 || body.length > 20 * 1024 * 1024) throw new Error('Ảnh không hợp lệ');
    const boundary = '----PhoneRemote' + Date.now().toString(16);
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="encoded_image"; filename="screen.png"\r\nContent-Type: image/png\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    hasPage = true;
    place();
    v.webContents.loadURL(`https://lens.google.com/v3/upload?hl=vi&re=df&st=${Date.now()}&ep=gsbubb`, {
      postData: [{ type: 'rawData', bytes: Buffer.concat([head, body, tail]) }],
      extraHeaders: `Content-Type: multipart/form-data; boundary=${boundary}`
    }).catch((e) => {
      if (!/ERR_ABORTED/.test(String(e))) send('notice', { ok: false, msg: 'Không mở được Google Lens: ' + e.message });
    });
    return true;
  });

  ipcMain.handle('lensBack', () => {
    if (view && view.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack();
    return true;
  });
}

module.exports = { setup, PANEL_WIDTH };
