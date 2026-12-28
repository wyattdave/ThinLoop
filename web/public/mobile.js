const databaseName = 'thinloop-mobile';
let database;
function openDatabase() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('outbox', { keyPath: 'key' });
      request.result.createObjectStore('metadata');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => { database = null; throw error; });
}
async function storage(store, mode, operate) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = operate(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('Mobile storage is unavailable.'));
  });
}
export const readOutbox = () => storage('outbox', 'readonly', store => store.getAll());
export const removeFromOutbox = key => storage('outbox', 'readwrite', store => store.delete(key));
export const readProjects = () => storage('metadata', 'readonly', store => store.get('projects'));
export const rememberProjects = state => storage('metadata', 'readwrite', store => store.put({
  projects: state.projects, projectNames: state.projectNames
}, 'projects'));
export async function addToOutbox(fields, replaceKey) {
  // getRandomValues also works for an open legacy HTTP LAN page.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const key = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const record = { ...fields, key, updated: Date.now() };
  await storage('outbox', 'readwrite', store => {
    if (replaceKey) store.delete(replaceKey);
    return store.add(record);
  });
  return record;
}
export const markOutboxError = (key, error) => storage('outbox', 'readwrite', store => {
  // Do not resurrect an entry discarded or already synced in another tab.
  const request = store.get(key);
  request.onsuccess = () => { if (request.result) store.put({ ...request.result, error }); };
  return request;
});

export function canShowPairingCamera(isMobileApp, protocol, isSecureContext) {
  return isMobileApp && protocol === 'https:' && isSecureContext;
}

export function pairingTarget(value) {
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  const code = url.searchParams.get('code');
  if (url.protocol !== 'https:' || !/^\d+(?:\.\d+){3}$/.test(url.hostname) ||
      Number(url.port) < 4322 || Number(url.port) > 4341 || url.username || url.password ||
      !['/pair', '/mobile/pair'].includes(url.pathname) || !/^[A-Za-z0-9_-]{16}$/.test(code ?? '')) return null;
  return { origin: url.origin, url: `${url.origin}/mobile/pair?${new URLSearchParams({ code })}` };
}
function loadDecoder() {
  if (globalThis.jsQR) return Promise.resolve(globalThis.jsQR);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/mobile-qr.js';
    script.onload = () => { script.remove(); resolve(globalThis.jsQR); };
    script.onerror = () => { script.remove(); reject(new Error('The QR decoder is unavailable. Open the pairing URL in your browser instead.')); };
    document.head.append(script);
  });
}
export function pairWithCamera({ dialog, element, button, closeDialog }) {
  const video = element('video');
  video.className = 'mobileCamera';
  video.playsInline = video.muted = video.hidden = true;
  const status = element('p', 'Point your camera at the QR in Settings → Remote / LAN.');
  status.setAttribute('role', 'status');
  const photo = element('input');
  photo.type = 'file';
  photo.accept = 'image/*';
  photo.setAttribute('capture', 'environment');
  const label = element('label', 'Take or choose a QR photo ');
  label.append(photo);
  const result = element('div');
  const canvas = element('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let stream, timer, stopped = false;
  const dialogElement = document.getElementById('dialog');
  function stopCamera() {
    clearInterval(timer);
    stream?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    video.hidden = true;
  }
  function closeScanner() { stopped = true; stopCamera(); }
  function decodeImage(decode, image, width, height) {
    const scale = Math.min(1, 1024 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return decode(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data;
  }
  function showResult(text) {
    if (!text || stopped) return false;
    const target = pairingTarget(text);
    if (!target) { status.textContent = 'That is not a ThinLoop pairing QR. Try the code shown on your workbench.'; return false; }
    stopCamera();
    status.textContent = `Workbench found at ${target.origin}. Only continue if this is your workbench.`;
    result.replaceChildren(button('Connect to workbench', () => { closeDialog(); location.assign(target.url); }));
    return true;
  }
  const decoder = loadDecoder();
  photo.onchange = async () => {
    if (!photo.files[0]) return;
    try {
      const image = await createImageBitmap(photo.files[0]);
      try { if (!showResult(decodeImage(await decoder, image, image.width, image.height))) status.textContent = 'No ThinLoop pairing QR found in that photo.'; }
      finally { image.close(); }
    } catch { status.textContent = 'Could not read that photo. Try another photo or use your device camera app.'; }
    photo.value = '';
  };
  dialog('Scan pairing QR', status, video, label, result);
  dialogElement.addEventListener('close', closeScanner, { once: true });
  window.addEventListener('pagehide', closeScanner, { once: true });
  dialogElement.addEventListener('close', () => window.removeEventListener('pagehide', closeScanner), { once: true });
  void (async () => {
    try {
      const decode = await decoder;
      if (!navigator.mediaDevices?.getUserMedia) {
        status.textContent = 'Live camera needs trusted HTTPS. Take or choose a QR photo below, or scan with your device camera app.';
        return;
      }
      if (stopped) return;
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (stopped || result.childElementCount) { stopCamera(); return; }
      video.srcObject = stream;
      video.hidden = false;
      await video.play();
      if (!stopped && !result.childElementCount) timer = setInterval(() => {
        if (!video.isConnected || !dialogElement.open) { closeScanner(); return; }
        if (video.videoWidth && video.readyState >= 2) showResult(decodeImage(decode, video, video.videoWidth, video.videoHeight));
      }, 250);
    } catch {
      stopCamera();
      if (!stopped && !result.childElementCount) status.textContent = 'Live camera unavailable. Take or choose a QR photo below, or use your device camera app.';
    }
  })();
}
