import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import utils from './extractionUtils.js';
import { extractZip, inspectZip, previewZipEntry, writeZip } from './zipArchives.js';
import { directArchiveReader } from './previewSource.js';

const {
  CHUNK_BYTES, MAX_ENTRIES, checkSize, getOutputLimit, getSafeFileName, getSafeFolderName,
} = utils;

const MAX_COMPRESSION_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_READ_BYTES = 8 * 1024 * 1024;
const WORKSPACE_PREFIX = 'descompresor-';

/** @param {Directory | File} item */
function removeTemporary(item) {
  try {
    if (item.exists) item.delete();
  } catch (error) {
    console.warn('No se pudo eliminar un archivo temporal.', error instanceof Error ? error.name : '');
  }
}

/** @param {{uri: string}[]} picked */
export function removePickerCopies(picked) {
  const pickerRoot = new Directory(Paths.cache, 'DocumentPicker').uri.replace(/\/?$/, '/');
  for (const { uri } of picked) {
    if (uri.startsWith(pickerRoot)) removeTemporary(new File(uri));
  }
}

function createWorkspace() {
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  for (const item of Paths.cache.list()) {
    if (item instanceof Directory && item.name.startsWith(WORKSPACE_PREFIX) &&
        (item.info().modificationTime ?? Infinity) < staleBefore) {
      removeTemporary(item);
    }
  }
  const id = randomUUID();
  const directory = new Directory(Paths.cache, WORKSPACE_PREFIX + id);
  directory.create({ overwrite: false });
  return { id, directory };
}

/** @param {File} file @param {number} [maxRead] */
function fileReader(file, maxRead = MAX_ZIP_READ_BYTES) {
  /** @type {ReturnType<File['open']> | undefined} */
  let handle;
  return {
    size: file.size,
    /** @param {number} offset @param {number} length */
    async readUint8Array(offset, length) {
      checkSize(length, maxRead, 'El índice del ZIP excede el límite permitido.');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.size) {
        throw new Error('El archivo referencia una posición inválida.');
      }
      const wanted = Math.min(length, this.size - offset);
      if (!wanted) return new Uint8Array(0);
      handle ??= file.open(FileMode.ReadOnly);
      handle.offset = offset;
      const bytes = await handle.readBytes(wanted);
      if (bytes.length !== wanted) throw new Error('La lectura del archivo quedó incompleta.');
      return bytes;
    },
    close() {
      handle?.close();
      handle = undefined;
    },
  };
}

/**
 * @param {File} temporary
 * @param {{name: string, file?: File}[]} sources
 * @param {AbortSignal} signal
 * @param {{allowLargeFiles?: boolean, onProgress?: (done: number, total: number) => void}} [options]
 */
async function createZip(temporary, sources, signal, { allowLargeFiles = false, onProgress } = {}) {
  checkSize(sources.length, MAX_ENTRIES, 'Se seleccionaron demasiados archivos.');
  const entries = sources.map(({ name, file }) => ({ name, source: file ? fileReader(file) : undefined }));
  const total = entries.reduce((sum, entry) => sum + (entry.source?.size ?? 0), 0);
  const compressionLimit = allowLargeFiles ? Number.MAX_SAFE_INTEGER : MAX_COMPRESSION_BYTES;
  checkSize(total, compressionLimit, allowLargeFiles
    ? 'El tamaño de la carpeta no se puede representar.'
    : 'Los archivos seleccionados superan 512 MB en total.');
  const limit = Math.min(getOutputLimit(Paths.availableDiskSpace), compressionLimit);
  temporary.create({ overwrite: false });
  const handle = temporary.open(FileMode.WriteOnly);
  let written = 0;
  try {
    await writeZip(entries, new WritableStream({
      async write(bytes) {
        signal.throwIfAborted();
        checkSize(bytes.length, limit - written, 'El ZIP supera el límite de espacio disponible.');
        written += bytes.length;
        await handle.writeBytes(bytes);
      },
    }), signal, onProgress);
  } finally {
    handle.close();
  }
}

/**
 * @param {{name: string, uri: string}[]} assets
 * @param {AbortSignal} signal
 * @param {(done: number, total: number) => void} onProgress
 */
export async function compressSelectedFiles(assets, signal, onProgress) {
  const { directory, id } = createWorkspace();
  try {
    const temporary = new File(directory, 'resultado.zip');
    const files = assets.map(({ name, uri }, index) => ({
      name: `${index + 1}_${getSafeFileName(name)}`,
      file: new File(uri),
    }));
    await createZip(temporary, files, signal, { onProgress });
    signal.throwIfAborted();
    const destination = new File(Paths.document, `descompresor-${id}.zip`);
    await temporary.move(destination, { overwrite: false });
    return destination;
  } finally {
    removeTemporary(directory);
  }
}

/** @typedef {typeof import('react-native-unarchive')} NativeArchive */
/** @typedef {import('./zipArchives').ArchiveEntry} ArchiveEntry */
/** @typedef {import('./zipArchives').ArchiveProgress} ArchiveProgress */

/** @param {string} uri */
function nativePath(uri) {
  if (!uri.startsWith('file:///')) throw new Error('Se necesita una copia local del archivo.');
  return decodeURIComponent(uri.slice('file://'.length));
}

/** @returns {Promise<NativeArchive|null>} */
async function loadNative() {
  return import('react-native-unarchive').catch(() => null);
}

/** @param {File} source */
function checkArchive(source) {
  if (!source.exists || source.size <= 0) throw new Error('El archivo está vacío o no se puede leer.');
  checkSize(source.size, Number.MAX_SAFE_INTEGER, 'El tamaño del archivo no se puede representar.');
}

/** @template T @param {NativeArchive} native @param {AbortSignal} signal @param {() => Promise<T>} run */
async function cancelNativeWithSignal(native, signal, run) {
  signal.throwIfAborted();
  const cancel = () => { void native.cancelUnarchive().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await run();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** @typedef {{uri: string, direct?: boolean, size?: number}} ArchiveSource */

/** @param {ArchiveSource} asset @param {AbortSignal} signal */
async function openArchive(asset, signal) {
  if (asset.direct) {
    const native = await loadNative();
    if (!native) throw new Error('Instala una compilación nativa para abrir esta vista previa.');
    return { path: asset.uri, reader: directArchiveReader(native, asset.size, signal), native };
  }
  const file = new File(asset.uri);
  checkArchive(file);
  return { path: nativePath(file.uri), reader: fileReader(file, 16 * 1024 * 1024), native: await loadNative() };
}

/**
 * @param {ArchiveSource} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {string} [password]
 * @returns {Promise<ArchiveEntry[]>}
 */
export async function inspectSelectedArchive(asset, format, signal, password = '') {
  const { reader, path, native } = await openArchive(asset, signal);
  try {
    if (format === 'rar') {
      if (!native) throw new Error('Para abrir RAR instala una compilación nativa de Descompresor.');
      const result = await cancelNativeWithSignal(native, signal, () => native.inspect(path, password));
      return JSON.parse(result);
    }
    return await inspectZip(reader, signal);
  } finally {
    reader.close();
  }
}

/** @param {File} file @param {AbortSignal} signal @param {(write: (bytes: Uint8Array) => Promise<void>) => Promise<void>} extract */
async function writeTemporaryFile(file, signal, extract) {
  file.create({ overwrite: false });
  const handle = file.open(FileMode.WriteOnly);
  try {
    await extract(async (bytes) => {
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        signal.throwIfAborted();
        await handle.writeBytes(bytes.subarray(offset, offset + CHUNK_BYTES));
      }
    });
  } finally {
    handle.close();
  }
}

/** @param {NativeArchive|null} native */
function notifyFiles(native) {
  if (native) void native.notifyFilesChanged().catch(() => undefined);
}

/**
 * @param {File} source
 * @param {Directory} work
 * @param {Directory} visible
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {(progress: ArchiveProgress) => void} onProgress
 * @param {() => void} checkBackground
 * @param {NativeArchive|null} native
 */
async function extractZipToDirectory(source, work, visible, limit, signal, onProgress, checkBackground, native) {
  const reader = fileReader(source);
  try {
    return await extractZip(reader, limit, signal, async ({ parts, directory }, extract) => {
      checkBackground();
      if (directory) {
        new Directory(visible, ...parts).create({ intermediates: true, idempotent: true });
      } else {
        const temporary = new File(work, 'entrada');
        await writeTemporaryFile(temporary, signal, async (write) => {
          await extract(async (bytes) => {
            checkBackground();
            await write(bytes);
          });
        });
        const destination = new File(visible, ...parts);
        new Directory(visible, ...parts.slice(0, -1)).create({ intermediates: true, idempotent: true });
        signal.throwIfAborted();
        await temporary.move(destination, { overwrite: false });
      }
      notifyFiles(native);
    }, onProgress);
  } finally {
    reader.close();
  }
}

/**
 * @param {{uri: string, name: string}} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {(progress: ArchiveProgress) => void} onProgress
 * @param {string} [password]
 * @param {(location: string) => void} [onLocation]
 */
export async function extractSelectedArchive(asset, format, signal, onProgress, password = '', onLocation) {
  const source = new File(asset.uri);
  checkArchive(source);
  const native = await loadNative();
  let total = 0;
  let entries = 0;
  if (format === 'rar') {
    if (!native) throw new Error('Para extraer RAR instala una compilación nativa de Descompresor.');
    const index = await inspectSelectedArchive(asset, format, signal, password);
    if (!password && index.some((entry) => entry.encrypted)) {
      throw Object.assign(new Error('El RAR necesita una contraseña.'), { code: 'RAR_PASSWORD_REQUIRED' });
    }
    total = index.reduce((sum, entry) => sum + entry.size, 0);
    entries = index.length;
  }
  signal.throwIfAborted();
  const { directory, id } = createWorkspace();
  const root = new Directory(Paths.document, 'Extracciones');
  const visible = new Directory(root, `En curso ${id}`);
  let visibleCreated = false;
  let published = false;
  let background = false;
  let expired = false;
  let checking = false;
  let lastPercent = -1;
  let stopUpdates = false;
  let nativeStarted = false;
  const checkBackground = () => {
    if (expired) throw new Error('El sistema detuvo la extracción en segundo plano.');
  };
  /** @param {ArchiveProgress} progress */
  function report(progress) {
    onProgress(progress);
    const fraction = progress.total > 0
      ? progress.written / progress.total
      : progress.completed / Math.max(progress.entries, 1);
    const percent = Math.min(99, Math.floor(fraction * 100));
    if (format === 'zip' && background && native && percent !== lastPercent) {
      lastPercent = percent;
      void native.updateBackgroundProgress(percent).catch(() => undefined);
    }
  }
  async function poll() {
    if (!native || checking || stopUpdates) return;
    checking = true;
    try {
      const current = JSON.parse(await native.extractionProgress());
      if (stopUpdates) return;
      expired = current.expired;
      if (format === 'rar' && nativeStarted) {
        report({ written: current.written, completed: current.completed, total, entries, name: current.name });
      }
    } catch {
      // The next sample can still report progress if the bridge was busy.
    } finally {
      checking = false;
    }
  }

  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  try {
    const limit = getOutputLimit(Paths.availableDiskSpace);
    if (format === 'rar') checkSize(total, limit, 'La extracción supera el límite de espacio disponible.');
    root.create({ intermediates: true, idempotent: true });
    visible.create({ overwrite: false });
    visibleCreated = true;
    onLocation?.(visible.name);
    notifyFiles(native);
    if (native) background = await native.beginBackgroundExtraction(total, entries).then(() => true, () => false);
    timer = setInterval(() => { void poll(); }, 350);

    let count;
    if (format === 'rar' && native) {
      report({ written: 0, total, completed: 0, entries });
      const result = new Directory(directory, 'resultado');
      count = await cancelNativeWithSignal(native, signal, () => {
        nativeStarted = true;
        return native.unarchive(nativePath(source.uri), nativePath(result.uri), limit, password, -1, nativePath(visible.uri));
      });
    } else {
      count = await extractZipToDirectory(source, directory, visible, limit, signal, report, checkBackground, native);
    }
    signal.throwIfAborted();
    if (background && native) {
      checkBackground();
      if (JSON.parse(await native.extractionProgress()).expired) {
        throw new Error('El sistema detuvo la extracción en segundo plano.');
      }
    }
    const destination = new Directory(root, `${getSafeFolderName(asset.name)}-${id}`);
    await visible.move(destination, { overwrite: false });
    published = true;
    return { directory: destination, count };
  } finally {
    stopUpdates = true;
    if (timer !== undefined) clearInterval(timer);
    if (visibleCreated && !published) removeTemporary(visible);
    notifyFiles(native);
    removeTemporary(directory);
    if (background && native) await native.endBackgroundExtraction(published).catch(() => undefined);
  }
}

/**
 * @param {ArchiveSource} asset
 * @param {'zip' | 'rar'} format
 * @param {ArchiveEntry} entry
 * @param {AbortSignal} signal
 * @param {string} [password]
 * @param {number} [prefixBytes]
 */
export async function prepareEntryPreview(asset, format, entry, signal, password = '', prefixBytes = 0) {
  const { reader, path, native } = await openArchive(asset, signal);
  let work;
  try {
    const limit = getOutputLimit(Paths.availableDiskSpace);
    const previewSize = prefixBytes ? Math.min(entry.size, prefixBytes) : entry.size;
    checkSize(previewSize, limit, 'No hay espacio libre para preparar este archivo.');
    signal.throwIfAborted();
    work = createWorkspace().directory;
    const parts = entry.name.split('/');
    let file;
    if (format === 'rar') {
      if (!native) throw new Error('Para abrir RAR instala una compilación nativa de Descompresor.');
      const root = new Directory(work, 'resultado');
      await cancelNativeWithSignal(native, signal, () =>
        native.unarchive(path, nativePath(root.uri), limit, password, entry.id, '', prefixBytes));
      file = new File(root, ...parts);
    } else {
      file = new File(work, parts.at(-1));
      await writeTemporaryFile(file, signal, (write) => previewZipEntry(reader, entry.id, limit, signal, write, prefixBytes));
    }
    signal.throwIfAborted();
    if (!file.exists || file.size !== previewSize) throw new Error('No se pudo completar la vista previa.');
    const directory = work;
    return { file, truncated: previewSize < entry.size, dispose: () => removeTemporary(directory) };
  } catch (error) {
    if (work) removeTemporary(work);
    throw error;
  } finally {
    reader.close();
  }
}

/** @param {Directory} root @param {AbortSignal} signal */
export async function prepareExtractionForSharing(root, signal) {
  const { directory } = createWorkspace();
  try {
    /** @type {{name: string, file?: File}[]} */
    const sources = [];
    /** @param {Directory} folder @param {string} prefix */
    function visit(folder, prefix) {
      signal.throwIfAborted();
      const children = folder.list();
      if (prefix && !children.length) sources.push({ name: prefix });
      for (const child of children) {
        const name = prefix + child.name;
        if (child instanceof Directory) {
          visit(child, name + '/');
        } else {
          sources.push({ name, file: child });
        }
        checkSize(sources.length, MAX_ENTRIES, 'La carpeta contiene demasiados archivos para compartir.');
      }
    }
    visit(root, '');
    const output = new File(directory, `${root.name}.zip`);
    await createZip(output, sources, signal, { allowLargeFiles: true });
    return output.uri;
  } catch (error) {
    removeTemporary(directory);
    throw error;
  }
}
