const BLOCK_BYTES = 1024 * 1024;
const MAX_READ = 16 * BLOCK_BYTES;

/**
 * @param {typeof fetch} request
 * @param {string} address
 * @param {{user?: string, password?: string}} credentials
 */
export function webDavArchive(request, address, { user, password }) {
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(address.trim());
  if (!match || match[1].includes('@') || /[\s\\#]/.test(address.trim())) {
    throw new Error('Introduce un enlace HTTPS directo al archivo ZIP.');
  }
  let name;
  try {
    name = decodeURIComponent((match[2] ?? '').split('/').pop());
  } catch {
    throw new Error('El nombre del archivo en el enlace no es válido.');
  }
  if (!/\.(zip|cbz)$/i.test(name) || /[/\\]/.test(name)) {
    throw new Error('Introduce un enlace WebDAV directo a un ZIP o CBZ.');
  }
  if (user?.includes(':')) throw new Error('El usuario WebDAV no puede contener dos puntos.');
  const url = address.trim();
  const authBytes = user ? new TextEncoder().encode(user + ':' + (password ?? '')) : null;
  const authorization = authBytes ? 'Basic ' + btoa(Array.from(authBytes, (byte) => String.fromCharCode(byte)).join('')) : '';
  let size = 0;
  let etag = '';
  let modified = '';

  /** @param {number} start @param {number} end @param {AbortSignal} signal */
  async function readRange(start, end, signal) {
    signal.throwIfAborted();
    /** @type {Record<string, string>} */
    const headers = { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' };
    if (authorization) headers.Authorization = authorization;
    if (etag) headers['If-Match'] = etag;
    else if (modified) headers['If-Unmodified-Since'] = modified;
    const response = await request(url, { headers, signal, redirect: 'error', credentials: 'omit' });
    const body = response.body;
    if (!body) throw new Error('El servidor no devolvió datos del archivo.');
    const stream = body.getReader();
    try {
      if (response.status === 401 || response.status === 403) throw new Error('Revisa el usuario y la contraseña de WebDAV.');
      if (response.status === 412) throw new Error('El archivo cambió en el servidor. Vuelve a abrirlo.');
      if (response.status !== 206) throw new Error('El servidor debe permitir solicitudes por rangos HTTP (206).');
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
      const total = Number(range?.[3]);
      const encoding = response.headers.get('Content-Encoding');
      if (!Number.isSafeInteger(total) || total <= end || Number(range?.[1]) !== start ||
          Number(range?.[2]) !== end || (encoding && encoding !== 'identity')) {
        throw new Error('El servidor devolvió un rango de bytes distinto al solicitado.');
      }
      const currentTag = response.headers.get('ETag') ?? '';
      const currentModified = response.headers.get('Last-Modified') ?? '';
      if (!size) {
        size = total;
        if (/^"[^"]*"$/.test(currentTag)) etag = currentTag;
        else if (Number.isFinite(Date.parse(currentModified))) modified = currentModified;
        else throw new Error('El servidor debe indicar una versión del archivo mediante ETag o Last-Modified.');
      } else if (total !== size || (etag && currentTag !== etag) || (modified && currentModified !== modified)) {
        throw new Error('El archivo cambió en el servidor. Vuelve a abrirlo.');
      }
      const result = new Uint8Array(end - start + 1);
      let offset = 0;
      for (;;) {
        const { value, done } = await stream.read();
        if (done) break;
        if (value.length > result.length - offset) throw new Error('El servidor devolvió demasiados datos.');
        result.set(value, offset);
        offset += value.length;
      }
      if (offset !== result.length) throw new Error('El servidor devolvió un rango incompleto.');
      return result;
    } finally {
      await stream.cancel().catch(() => undefined);
      stream.releaseLock();
    }
  }

  return {
    name,
    uri: 'webdav',
    async release() {},
    /** @param {AbortSignal} signal */
    async openReader(signal) {
      await readRange(0, 0, signal);
      /** @type {Map<number, Uint8Array>} */
      const cached = new Map();
      return {
        size,
        /** @param {number} offset @param {number} length */
        async readUint8Array(offset, length) {
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > size ||
              !Number.isSafeInteger(length) || length < 0 || length > MAX_READ) {
            throw new Error('La lectura solicitada del archivo remoto no es válida.');
          }
          const result = new Uint8Array(Math.min(length, size - offset));
          for (let copied = 0; copied < result.length;) {
            signal.throwIfAborted();
            const position = offset + copied;
            const start = Math.floor(position / BLOCK_BYTES) * BLOCK_BYTES;
            let block = cached.get(start);
            if (!block) {
              block = await readRange(start, Math.min(size, start + BLOCK_BYTES) - 1, signal);
              if (cached.size === 2) cached.delete(cached.keys().next().value);
              cached.set(start, block);
            }
            const from = position - start;
            const count = Math.min(block.length - from, result.length - copied);
            result.set(block.subarray(from, from + count), copied);
            copied += count;
          }
          return result;
        },
        close() { cached.clear(); },
      };
    },
  };
}
