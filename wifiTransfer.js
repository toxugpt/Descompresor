import { getRandomBytesAsync, randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import TcpSocket from 'react-native-tcp-socket';
import utils from './extractionUtils';
import { createWorkspace, fileReader } from './archiveStorage';
import { directArchiveReader } from './previewSource';
import { HEADER_LIMIT, parseWifiRequest, privateWifiAddress } from './wifiProtocol';

const { CHUNK_BYTES, getOutputLimit, getSafeFileName } = utils;
const SESSION_MINUTES = 20;
const HOME = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Descompresor · Transferencia Wi-Fi</title><link rel="stylesheet" href="style.css">
<main><h1>Transferencia Wi-Fi</h1><p><a href="archivo">Descargar el archivo seleccionado en el teléfono</a></p>
<form><label>Archivos para enviar al teléfono <input type="file" multiple required></label>
<button>Enviar</button></form><progress hidden></progress><p role="status"></p></main><script src="app.js" defer></script></html>`;
const CSS = 'body{font:16px system-ui;color:#161616;background:#f6f7f8;margin:0}main{max-width:38rem;margin:6vh auto;padding:2rem;background:#fff}form,label{display:grid;gap:1rem}button{padding:.75rem;cursor:pointer}progress{width:100%;margin-top:1rem}';
const SCRIPT = `
const form = document.querySelector('form');
const input = form.querySelector('input');
const button = form.querySelector('button');
const status = document.querySelector('[role=status]');
const progress = document.querySelector('progress');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const files = Array.from(input.files);
  input.disabled = button.disabled = true;
  progress.hidden = false;
  try {
    for (const file of files) {
      status.textContent = 'Enviando ' + file.name + '…';
      progress.removeAttribute('value');
      await new Promise((resolve, reject) => {
        const upload = new XMLHttpRequest();
        upload.open('PUT', 'archivo');
        upload.setRequestHeader('X-Descompresor-Name', encodeURIComponent(file.name));
        upload.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            progress.max = event.total;
            progress.value = event.loaded;
          }
        };
        upload.onload = () => upload.status === 201 ? resolve() : reject(new Error(upload.responseText || 'Falló la transferencia.'));
        upload.onerror = () => reject(new Error('Se interrumpió la conexión.'));
        upload.send(file);
      });
    }
    status.textContent = 'Archivos enviados.';
    form.reset();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    input.disabled = button.disabled = false;
    progress.hidden = true;
  }
});
`;

/** @typedef {import('./previewSource').PreviewSource} PreviewSource */

/**
 * @param {string} host
 * @param {PreviewSource | null} outgoing
 * @param {AbortSignal} signal
 * @param {(message: string, ended?: boolean) => void} report
 */
export async function startWifiTransfer(host, outgoing, signal, report) {
  if (!privateWifiAddress(host)) throw new Error('Conéctate a una red Wi-Fi privada con IPv4.');
  const token = Array.from(await getRandomBytesAsync(16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  signal.throwIfAborted();
  const route = '/' + token + '/';
  const root = new Directory(Paths.document, 'Extracciones', 'Recibidos por Wi-Fi');
  const sockets = new Set();
  const native = await import('react-native-unarchive').catch(() => null);
  const transfers = new AbortController();
  signal.throwIfAborted();
  let activeUpload = false;
  let activeDownload = false;
  let timer;

  /** @param {import('react-native-tcp-socket/lib/types/Socket').default} socket */
  function connected(socket) {
    socket.on('error', () => socket.destroy());
    if (transfers.signal.aborted || sockets.size >= 6) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.setTimeout(20_000, () => socket.destroy());
    let prefix = new Uint8Array(0);
    let responded = false;
    let receiving = false;
    let remaining = 0;
    let closed = false;
    /** @type {File | undefined} */
    let pending;
    /** @type {Directory | undefined} */
    let work;
    /** @type {ReturnType<File['open']> | undefined} */
    let sink;

    /** @param {string} status @param {number} size @param {string} type @param {string} [extra] */
    function head(status, size, type, extra = '') {
      return 'HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Type: ' + type +
        '\r\nContent-Length: ' + size + '\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n' +
        "X-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'\r\n" +
        extra + '\r\n';
    }

    /** @param {string} status @param {string} body @param {string} [type] */
    function send(status, body, type = 'text/plain; charset=utf-8') {
      responded = true;
      if (!socket.destroyed) socket.end(head(status, new TextEncoder().encode(body).length, type) + body);
    }

    /** @param {string} status @param {Uint8Array|string} data */
    async function flush(status, data) {
      if (closed || socket.destroyed) throw new Error(status);
      await new Promise((resolve, reject) => {
        const disconnected = () => reject(new Error(status));
        socket.once('close', disconnected);
        try {
          socket.write(data, undefined, (error) => {
            socket.removeListener('close', disconnected);
            if (error) reject(error);
            else resolve(undefined);
          });
        } catch (error) {
          socket.removeListener('close', disconnected);
          reject(error);
        }
      });
    }

    async function download() {
      if (!outgoing) return send('404 Not Found', 'Selecciona un archivo para enviar desde el teléfono.');
      if (activeDownload) return send('409 Conflict', 'Ya hay una descarga en curso.');
      activeDownload = true;
      let reader;
      try {
        reader = outgoing.direct
          ? directArchiveReader(native, outgoing.size, transfers.signal)
          : fileReader(new File(outgoing.uri));
        if (!Number.isSafeInteger(reader.size) || reader.size < 0) throw new Error('Tamaño no válido.');
        responded = true;
        const filename = encodeURIComponent(getSafeFileName(outgoing.name)).replace(/[!'()*]/g, (char) =>
          '%' + char.charCodeAt(0).toString(16));
        const type = 'application/octet-stream';
        const failed = 'Se interrumpió la descarga.';
        await flush(failed, head('200 OK', reader.size, type, "Content-Disposition: attachment; filename*=UTF-8''" + filename + '\r\n'));
        for (let offset = 0; offset < reader.size; offset += CHUNK_BYTES) {
          transfers.signal.throwIfAborted();
          if (closed) throw new Error(failed);
          const data = await reader.readUint8Array(offset, Math.min(CHUNK_BYTES, reader.size - offset));
          await flush(failed, data);
        }
        socket.end();
        report('Enviado ' + outgoing.name);
      } catch {
        if (!responded) send('500 Internal Server Error', 'No se pudo leer el archivo seleccionado.');
        else socket.destroy();
      } finally {
        reader?.close();
        activeDownload = false;
      }
    }

    /** @param {Uint8Array} bytes */
    async function upload(bytes) {
      if (bytes.length > remaining) {
        send('400 Bad Request', 'El tamaño recibido supera el declarado.');
        return;
      }
      if (bytes.length) await sink.writeBytes(bytes);
      if (closed) return;
      remaining -= bytes.length;
      if (remaining > 0) return;
      sink.close();
      sink = undefined;
      const name = finalName;
      await pending.move(new File(root, name), { overwrite: false });
      send('201 Created', 'Archivo recibido.');
      report('Recibido ' + name);
      void native?.notifyFilesChanged().catch(() => undefined);
    }

    let finalName = '';
    /** @param {Uint8Array} data */
    async function consume(data) {
      if (responded || closed) return;
      if (receiving) return upload(data);
      const length = Math.min(data.length, HEADER_LIMIT - prefix.length);
      const parsed = new Uint8Array(prefix.length + length);
      parsed.set(prefix);
      parsed.set(data.subarray(0, length), prefix.length);
      let end = -1;
      for (let index = Math.max(0, prefix.length - 3); index + 3 < parsed.length; index++) {
        if (parsed[index] === 13 && parsed[index + 1] === 10 && parsed[index + 2] === 13 && parsed[index + 3] === 10) {
          end = index;
          break;
        }
      }
      if (end < 0) {
        if (parsed.length >= HEADER_LIMIT) send('431 Request Header Fields Too Large', 'Cabeceras demasiado grandes.');
        else prefix = parsed;
        return;
      }
      let request;
      try {
        request = parseWifiRequest(parsed.subarray(0, end));
      } catch {
        send('400 Bad Request', 'Solicitud inválida.');
        return;
      }
      const expectedHost = host + ':' + server.address()?.port;
      if (request.headers.get('host') !== expectedHost || !request.path.startsWith(route)) {
        send('404 Not Found', 'Abre el enlace que muestra Descompresor.');
        return;
      }
      const path = request.path.slice(route.length);
      const body = data.subarray(end + 4 - prefix.length);
      prefix = new Uint8Array(0);
      if (request.method === 'GET') {
        if (body.length) return send('400 Bad Request', 'Solicitud inválida.');
        if (path === '') return send('200 OK', HOME, 'text/html; charset=utf-8');
        if (path === 'app.js') return send('200 OK', SCRIPT, 'text/javascript; charset=utf-8');
        if (path === 'style.css') return send('200 OK', CSS, 'text/css; charset=utf-8');
        if (path === 'archivo') return download();
      }
      if (request.method !== 'PUT' || path !== 'archivo') return send('404 Not Found', 'Recurso no disponible.');
      const encodedName = request.headers.get('x-descompresor-name');
      const origin = request.headers.get('origin');
      if (!encodedName || (origin && origin !== 'http://' + expectedHost)) {
        return send('403 Forbidden', 'Inicia la transferencia desde la página de Descompresor.');
      }
      if (activeUpload) return send('409 Conflict', 'Ya hay un envío en curso.');
      if (request.size > getOutputLimit(Paths.availableDiskSpace)) return send('413 Content Too Large', 'No hay espacio libre.');
      let name;
      try {
        name = getSafeFileName(decodeURIComponent(encodedName));
      } catch {
        return send('400 Bad Request', 'El nombre del archivo no es válido.');
      }
      remaining = request.size;
      receiving = activeUpload = true;
      root.create({ intermediates: true, idempotent: true });
      const id = randomUUID();
      finalName = new File(root, name).exists ? id + '-' + name : name;
      work = createWorkspace().directory;
      pending = new File(work, 'recibido');
      pending.create();
      sink = pending.open(FileMode.WriteOnly);
      return upload(body);
    }

    let task = Promise.resolve();
    socket.on('data', (data) => {
      if (typeof data === 'string') {
        socket.destroy();
        return;
      }
      socket.pause();
      task = consume(data).catch(() => {
        if (!responded && !closed) send('500 Internal Server Error', 'No se pudo guardar el archivo.');
      }).finally(() => {
        if (!closed && !responded) socket.resume();
      });
    });
    socket.on('close', () => {
      closed = true;
      sockets.delete(socket);
      void task.finally(() => {
        sink?.close();
        if (receiving) activeUpload = false;
        if (work?.exists) work.delete();
      }).catch(() => undefined);
    });
  }

  const server = TcpSocket.createServer(connected);
  function stop() {
    if (transfers.signal.aborted) return;
    transfers.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    for (const socket of sockets) socket.destroy();
    if (server.address()) server.close();
  }
  signal.addEventListener('abort', stop, { once: true });
  const url = await new Promise((resolve, reject) => {
    server.on('error', () => {
      const wasRunning = !transfers.signal.aborted;
      stop();
      if (wasRunning) report('La transferencia Wi-Fi se detuvo.', true);
      reject(new Error('No se pudo iniciar el servidor en esta red.'));
    });
    server.listen({ host, port: 0 }, () => {
      if (transfers.signal.aborted) {
        server.close();
        reject(new Error('Transferencia cancelada.'));
        return;
      }
      resolve('http://' + host + ':' + server.address().port + route);
    });
  });
  timer = setTimeout(() => {
    stop();
    report('El enlace Wi-Fi ha caducado.', true);
  }, SESSION_MINUTES * 60_000);
  return { url: String(url), stop };
}
