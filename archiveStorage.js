import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import utils from './extractionUtils.js';
import { SplitDataWriter, extractZip, inspectZip, previewZipEntry, recoverZip, verifyZip, writeZip } from './zipArchives.js';
import { directArchiveReader } from './previewSource.js';
import { readRarPreviewIndex } from './rarPreview.js';

const {
  CHUNK_BYTES, MAX_ENTRIES, checkSize, getOutputLimit, getSafeFileName, getSafeFolderName,
} = utils;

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
  if (!picked.some(({ uri }) => uri.startsWith('file://'))) return;
  const pickerRoot = new Directory(Paths.cache, 'DocumentPicker').uri.replace(/\/?$/, '/');
  for (const { uri } of picked) {
    if (uri.startsWith(pickerRoot)) removeTemporary(new File(uri));
  }
}

export function createWorkspace() {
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
export function fileReader(file, maxRead = MAX_ZIP_READ_BYTES) {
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
 * @param {{onProgress?: (done: number, total: number) => void, level?: number, password?: string, partSize?: number}} [options]
 */
async function createZip(temporary, sources, signal, { onProgress, level, password, partSize = 0 } = {}) {
  checkSize(sources.length, MAX_ENTRIES, 'Se seleccionaron demasiados archivos.');
  const entries = sources.map(({ name, file }) => ({ name, source: file ? fileReader(file) : undefined }));
  const total = entries.reduce((sum, entry) => sum + (entry.source?.size ?? 0), 0);
  checkSize(total, Number.MAX_SAFE_INTEGER, 'El tamaño de la selección no se puede representar.');
  const limit = getOutputLimit(Paths.availableDiskSpace);
  const parts = [];
  let written = 0;
  /** @type {ReturnType<File['open']> | undefined} */
  let handle;

  /** @param {File} file */
  function openPart(file) {
    file.create({ overwrite: false });
    handle = file.open(FileMode.WriteOnly);
    parts.push(file);
    return new WritableStream({
      async write(bytes) {
        signal.throwIfAborted();
        checkSize(bytes.length, limit - written, 'El ZIP supera el límite de espacio disponible.');
        await handle.writeBytes(bytes);
        written += bytes.length;
      },
      close() {
        handle.close();
        handle = undefined;
      },
    });
  }

  async function* volumes() {
    while (true) {
      checkSize(parts.length + 1, MAX_ENTRIES, 'El ZIP tendría demasiadas partes.');
      yield openPart(new File(temporary.parentDirectory, `volumen-${parts.length + 1}`));
    }
  }

  try {
    const output = partSize ? new SplitDataWriter(volumes(), partSize) : openPart(temporary);
    await writeZip(entries, output, signal, onProgress, { level, password });
    return parts;
  } finally {
    handle?.close();
  }
}

/**
 * @param {{name: string, uri: string}[]} assets
 * @param {AbortSignal} signal
 * @param {(done: number, total: number) => void} onProgress
 * @param {{level: number, password: string, partSize: number, archiveName?: string}} options
 */
export async function compressSelectedFiles(assets, signal, onProgress, options) {
  if (options.password && (Array.from(options.password.trim()).length < 12 ||
      new Set(options.password).size < 6 || [...options.password].some((char) => /\p{Cc}/u.test(char)))) {
    throw new Error('Usa al menos 12 caracteres y combina letras, números o símbolos.');
  }
  const { directory, id } = createWorkspace();
  try {
    const temporary = new File(directory, 'resultado.zip');
    const files = assets.map(({ name, uri }, index) => {
      const file = new File(uri);
      if (!file.exists) throw new Error('No se pudo leer uno de los archivos seleccionados.');
      return { name: `${index + 1}_${getSafeFileName(name)}`, file };
    });
    const parts = await createZip(temporary, files, signal, { ...options, onProgress });
    const requested = options.archiveName?.trim().replace(/\.zip$/i, '');
    const name = requested ? getSafeFileName(requested) : `ZipCat-${id}`;
    const root = new Directory(Paths.document, 'Extracciones');
    const taken = new File(Paths.document, name + '.zip').exists || new Directory(root, name).exists;
    const base = taken ? name + '-' + id.slice(0, 8) : name;
    signal.throwIfAborted();
    if (parts.length === 1) {
      const target = new File(Paths.document, base + '.zip');
      await parts[0].move(target, { overwrite: false });
      return [target];
    }
    root.create({ intermediates: true, idempotent: true });
    const pending = new Directory(directory, 'partes');
    pending.create();
    const names = [];
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      const extension = index + 1 === parts.length ? '.zip' : '.z' + String(index + 1).padStart(2, '0');
      const name = base + extension;
      names.push(name);
      await part.move(new File(pending, name), { overwrite: false });
    }
    const destination = new Directory(root, base);
    signal.throwIfAborted();
    await pending.move(destination, { overwrite: false });
    notifyFiles(await loadNative());
    return names.map((name) => new File(destination, name));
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

/** @typedef {import('./zipArchives').ArchiveReader & {close?: () => void}} ReadableArchive */
/** @typedef {{uri: string, direct?: boolean, size?: number, parts?: string[], openReader?: (signal: AbortSignal) => Promise<ReadableArchive>}} ArchiveSource */

/** @param {ArchiveSource} asset @param {AbortSignal} signal */
async function openArchive(asset, signal) {
  if (asset.openReader) {
    const reader = await asset.openReader(signal);
    return { reader, path: '', native: await loadNative(), close: () => reader.close?.() };
  }
  if (asset.parts) {
    const parts = asset.parts.map((uri) => {
      const file = new File(uri);
      checkArchive(file);
      return fileReader(file);
    });
    return { reader: parts, path: '', native: await loadNative(), close: () => parts.forEach((part) => part.close()) };
  }
  if (asset.direct) {
    const native = await loadNative();
    if (!native) throw new Error('Instala una compilación nativa para abrir esta vista previa.');
    const reader = directArchiveReader(native, asset.size, signal);
    return { path: asset.uri, reader, native, close: () => reader.close() };
  }
  const file = new File(asset.uri);
  checkArchive(file);
  const reader = fileReader(file, 16 * 1024 * 1024);
  return { path: nativePath(file.uri), reader, native: await loadNative(), close: () => reader.close() };
}

/**
 * @param {ArchiveSource} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {string} [password]
 * @returns {Promise<ArchiveEntry[]>}
 */
export async function inspectSelectedArchive(asset, format, signal, password = '') {
  const { reader, path, native, close } = await openArchive(asset, signal);
  try {
    if (format === 'rar') {
      if (!native) throw new Error('Para abrir RAR instala una compilación nativa de ZipCat.');
      const result = await cancelNativeWithSignal(native, signal, () => native.inspect(path, password));
      return JSON.parse(result);
    }
    return await inspectZip(reader, signal);
  } finally {
    close();
  }
}

/**
 * @param {ArchiveSource} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {string} password
 * @returns {Promise<ArchiveEntry[]>}
 */
export async function inspectArchiveForPreview(asset, format, signal, password) {
  if (format !== 'rar') return inspectSelectedArchive(asset, format, signal, password);
  const { path, native, close } = await openArchive(asset, signal);
  try {
    if (!native) throw new Error('Para abrir RAR instala una compilación nativa de ZipCat.');
    return await readRarPreviewIndex(
      async (candidate) => JSON.parse(await cancelNativeWithSignal(native, signal, () => native.inspect(path, candidate))),
      (entryId, candidate) => cancelNativeWithSignal(native, signal, () => native.verifyRarEntry(path, candidate, entryId)),
      password,
    );
  } finally {
    close();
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
 * @param {Directory} work
 * @param {Directory} visible
 * @param {AbortSignal} signal
 * @param {() => void} checkBackground
 * @param {NativeArchive|null} native
 */
function saveZipEntries(work, visible, signal, checkBackground, native) {
  /**
   * @param {import('./zipArchives').ExtractionTarget} target
   * @param {(write: (chunk: Uint8Array) => Promise<void>) => Promise<void | boolean>} [extract]
   */
  return async ({ parts, directory }, extract) => {
    checkBackground();
    if (directory) {
      new Directory(visible, ...parts).create({ intermediates: true, idempotent: true });
    } else {
      const temporary = new File(work, 'entrada');
      let valid;
      await writeTemporaryFile(temporary, signal, async (write) => {
        valid = await extract(async (bytes) => {
          checkBackground();
          await write(bytes);
        });
      });
      if (valid === false) {
        temporary.delete();
        return;
      }
      const destination = new File(visible, ...parts);
      new Directory(visible, ...parts.slice(0, -1)).create({ intermediates: true, idempotent: true });
      signal.throwIfAborted();
      await temporary.move(destination, { overwrite: false });
    }
    notifyFiles(native);
  };
}

/**
 * @param {ArchiveSource & {name: string}} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {(progress: ArchiveProgress) => void} onProgress
 * @param {string} [password]
 * @param {(location: string) => void} [onLocation]
 * @param {Directory} [vault]
 */
export async function extractSelectedArchive(asset, format, signal, onProgress, password = '', onLocation, vault) {
  const { reader, path, native, close } = await openArchive(asset, signal);
  try {
    return await extractOpenArchive(asset, format, signal, onProgress, password, onLocation, vault, reader, path, native);
  } finally {
    close();
  }
}

/**
 * @param {ArchiveSource & {name: string}} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {(progress: ArchiveProgress) => void} onProgress
 * @param {string} password
 * @param {(location: string) => void} onLocation
 * @param {Directory | undefined} vault
 * @param {ReadableArchive | ReadableArchive[]} reader
 * @param {string} path
 * @param {NativeArchive|null} native
 */
async function extractOpenArchive(asset, format, signal, onProgress, password, onLocation, vault, reader, path, native) {
  let total = 0;
  let entries = 0;
  if (format === 'rar') {
    if (!native) throw new Error('Para extraer RAR instala una compilación nativa de ZipCat.');
    const index = JSON.parse(await cancelNativeWithSignal(native, signal, () => native.inspect(path, password)));
    if (!password && index.some((entry) => entry.encrypted)) {
      throw Object.assign(new Error('El RAR necesita una contraseña.'), { code: 'RAR_PASSWORD_REQUIRED' });
    }
    total = index.reduce((sum, entry) => sum + entry.size, 0);
    entries = index.length;
  }
  signal.throwIfAborted();
  const { directory, id } = createWorkspace();
  const root = vault ?? new Directory(Paths.document, 'Extracciones');
  const visible = vault ? new Directory(vault, `.en-curso-${id}`) : new Directory(root, `En curso ${id}`);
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
    if (!vault || format === 'zip') {
      visible.create({ overwrite: false });
      visibleCreated = true;
    }
    if (!vault) {
      onLocation?.(visible.name);
      notifyFiles(native);
    }
    if (native && !vault) background = await native.beginBackgroundExtraction(total, entries).then(() => true, () => false);
    timer = setInterval(() => { void poll(); }, 350);

    let count;
    if (format === 'rar' && native) {
      report({ written: 0, total, completed: 0, entries });
      const result = new Directory(directory, 'resultado');
      count = await cancelNativeWithSignal(native, signal, () => {
        nativeStarted = true;
        return native.unarchive(path, nativePath(result.uri), limit, password, -1, vault ? '' : nativePath(visible.uri));
      });
      if (vault) {
        await result.move(visible, { overwrite: false });
        visibleCreated = true;
      }
    } else {
      count = await extractZip(reader, limit, signal, saveZipEntries(directory, visible, signal, checkBackground, vault ? null : native), report, password);
    }
    signal.throwIfAborted();
    if (background && native) {
      checkBackground();
      if (JSON.parse(await native.extractionProgress()).expired) {
        throw new Error('El sistema detuvo la extracción en segundo plano.');
      }
    }
    const destination = new Directory(root, `${getSafeFolderName(asset.name)}-${id}`);
    if (vault && native) await native.protectVaultContents(nativePath(visible.uri));
    signal.throwIfAborted();
    await visible.move(destination, { overwrite: false });
    published = true;
    return { directory: destination, count };
  } finally {
    stopUpdates = true;
    if (timer !== undefined) clearInterval(timer);
    if (visibleCreated && !published) removeTemporary(visible);
    if (!vault) notifyFiles(native);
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
  const { reader, path, native, close } = await openArchive(asset, signal);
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
      if (!native) throw new Error('Para abrir RAR instala una compilación nativa de ZipCat.');
      const root = new Directory(work, 'resultado');
      await cancelNativeWithSignal(native, signal, () =>
        native.unarchive(path, nativePath(root.uri), limit, password, entry.id, '', prefixBytes));
      file = new File(root, ...parts);
    } else {
      file = new File(work, parts.at(-1));
      await writeTemporaryFile(file, signal, (write) => previewZipEntry(reader, entry.id, limit, signal, write, prefixBytes, password));
    }
    signal.throwIfAborted();
    if (!file.exists || file.size !== previewSize) throw new Error('No se pudo completar la vista previa.');
    const directory = work;
    return { file, truncated: previewSize < entry.size, dispose: () => removeTemporary(directory) };
  } catch (error) {
    if (work) removeTemporary(work);
    throw error;
  } finally {
    close();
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
    await createZip(output, sources, signal);
    return output.uri;
  } catch (error) {
    removeTemporary(directory);
    throw error;
  }
}

/** @param {ArchiveSource} asset @param {'zip' | 'rar'} format @param {AbortSignal} signal @param {string} password
 * @param {(progress: ArchiveProgress) => void} onProgress */
export async function verifySelectedArchive(asset, format, signal, password, onProgress) {
  const { reader, path, native, close } = await openArchive(asset, signal);
  try {
    if (format === 'zip') return await verifyZip(reader, signal, password, onProgress);
    if (!native) throw new Error('Instala una compilación nativa para verificar RAR.');
    return await cancelNativeWithSignal(native, signal, () => native.verifyRar(path, password));
  } finally {
    close();
  }
}

/** @param {ArchiveSource & {name: string}} asset @param {AbortSignal} signal @param {string} password */
export async function recoverSelectedZip(asset, signal, password) {
  const { reader, native, close } = await openArchive(asset, signal);
  let work;
  try {
    work = createWorkspace();
    const staged = new Directory(work.directory, 'recuperado');
    staged.create();
    const result = await recoverZip(reader, getOutputLimit(Paths.availableDiskSpace), signal, password,
      saveZipEntries(work.directory, staged, signal, () => {}, null));
    if (!result.recovered) throw new Error('No se recuperó ningún archivo válido.');
    const root = new Directory(Paths.document, 'Extracciones');
    root.create({ intermediates: true, idempotent: true });
    const destination = new Directory(root, `Recuperado-${getSafeFolderName(asset.name)}-${work.id}`);
    signal.throwIfAborted();
    await staged.move(destination, { overwrite: false });
    notifyFiles(native);
    return { ...result, directory: destination };
  } finally {
    close();
    if (work) removeTemporary(work.directory);
  }
}

export async function getPrivateVault() {
  const native = await loadNative();
  if (!native) throw new Error('Instala una compilación nativa para abrir la bóveda.');
  const vault = new Directory(await native.privateVaultPath());
  for (const child of vault.list()) {
    if (child instanceof Directory && /^\.en-curso-[0-9a-f-]{36}$/.test(child.name)) removeTemporary(child);
  }
  return vault;
}

export function listPublicResults() {
  try {
    const extracts = new Directory(Paths.document, 'Extracciones');
    const files = Paths.document.list().filter((item) => item instanceof File && /\.zip$/i.test(item.name));
    const visible = extracts.exists ? extracts.list().filter((item) => !item.name.startsWith('En curso ')) : [];
    return [...files, ...visible].map((item) => {
      const info = item.info();
      return {
        uri: item.uri,
        name: item.name,
        directory: item instanceof Directory ? item : undefined,
        detail: item instanceof Directory ? 'Carpeta' : Math.max(0.1, item.size / 1024 ** 2).toLocaleString('es', {
          maximumFractionDigits: 1,
        }) + ' MB',
        modified: info.modificationTime ?? 0,
      };
    }).sort((left, right) => right.modified - left.modified);
  } catch {
    return [];
  }
}
