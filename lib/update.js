// Is there a newer release on GitHub? Extensions loaded from a folder are not updated by Chrome.
const REPO = '404mahmud/swiftget-download-manager';
export const RELEASE_PAGE = `https://github.com/${REPO}/releases/latest`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;

/** Is version a newer than version b? "1.10.0" is newer than "1.9.3". */
export function isNewer(a, b) {
  const [x, y] = [a, b].map(v => String(v).split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/** The newest released version, such as "1.2.0". Nothing about this computer is sent. */
export async function latestVersion(url = API) {
  const r = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Server responded ${r.status}`);
  const m = /^v?(\d+(?:\.\d+){1,3})$/.exec((await r.json()).tag_name || '');
  if (!m) throw new Error('The answer could not be read');
  return m[1];
}
