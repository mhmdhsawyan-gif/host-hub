// Secrets are stored encrypted with the Windows account (Electron safeStorage). Outside the desktop app they stay as they are.
const SECRET = new Set(['token', 'ngrok_token', 'key']);
export const toDisk = obj => JSON.stringify(obj, (k, v) => (SECRET.has(k) && v && globalThis.hubCrypto && !String(v).startsWith('enc:') ? 'enc:' + globalThis.hubCrypto.enc(v) : v));
export const fromDisk = json => JSON.parse(json, (k, v) => {
  if (!SECRET.has(k) || typeof v !== 'string' || !v.startsWith('enc:') || !globalThis.hubCrypto) return v;
  try { return globalThis.hubCrypto.dec(v.slice(4)); } catch { return v; }   // keep it rather than lose it
});
