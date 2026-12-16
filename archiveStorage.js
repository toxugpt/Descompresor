import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import utils from './extractionUtils.js';
import { extractZip, writeZip } from './zipArchives.js';

const {
  CHUNK_BYTES, DISK_RESERVE_BYTES, MAX_ENTRIES, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES,
  checkSize, getSafeFileName, getSafeFolderName,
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

function outputLimit() {
  const available = Paths.availableDiskSpace - DISK_RESERVE_BYTES;
  if (available <= 0) throw new Error('No hay suficiente espacio libre.');
  return Math.min(available, MAX_OUTPUT_BYTES);
}

/** @param {File} file */
function fileReader(file) {
  /** @type {ReturnType<File['open']> | undefined} */
  let handle;
  return {
    size: file.size,
    /** @param {number} offset @param {number} length */
    async readUint8Array(offset, length) {
      checkSize(length, MAX_ZIP_READ_BYTES, 'El índice del ZIP excede el límite permitido.');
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
 * @param {(done: number, total: number) => void} [onProgress]
 */
async function createZip(temporary, sources, signal, onProgress) {
  checkSize(sources.length, MAX_ENTRIES, 'Se seleccionaron demasiados archivos.');
  const entries = sources.map(({ name, file }) => ({ name, source: file ? fileReader(file) : undefined }));
  const total = entries.reduce((sum, entry) => sum + (entry.source?.size ?? 0), 0);
  checkSize(total, MAX_INPUT_BYTES, 'Los archivos seleccionados superan 512 MB en total.');
  const limit = outputLimit();
  temporary.create({ overwrite: false });
  const handle = temporary.open(FileMode.WriteOnly);
  let written = 0;
  try {
    await writeZip(entries, new WritableStream({
      async write(bytes) {
        signal.throwIfAborted();
        written += bytes.length;
        checkSize(written, limit, 'El ZIP supera el límite de espacio disponible.');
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
    await createZip(temporary, files, signal, onProgress);
    signal.throwIfAborted();
    const destination = new File(Paths.document, `descompresor-${id}.zip`);
    await temporary.move(destination, { overwrite: false });
    return destination;
  } finally {
    removeTemporary(directory);
  }
}

/**
 * @param {File} source
 * @param {Directory} result
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {(written: number) => void} onProgress
 */
async function extractZipToDirectory(source, result, limit, signal, onProgress) {
  result.create({ overwrite: false });
  const reader = fileReader(source);
  try {
    return await extractZip(reader, limit, signal, async ({ parts, directory }, extract) => {
      if (directory) {
        new Directory(result, ...parts).create({ intermediates: true, idempotent: true });
        return;
      }
      const destination = new File(result, ...parts);
      destination.create({ intermediates: true, overwrite: false });
      const handle = destination.open(FileMode.WriteOnly);
      try {
        await extract?.(async (bytes) => {
          for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
            signal.throwIfAborted();
            await handle.writeBytes(bytes.subarray(offset, offset + CHUNK_BYTES));
          }
        });
      } finally {
        handle.close();
      }
    }, onProgress);
  } finally {
    reader.close();
  }
}

/** @param {string} uri */
function nativePath(uri) {
  if (!uri.startsWith('file:///')) throw new Error('Se necesita una copia local del archivo.');
  return decodeURIComponent(uri.slice('file://'.length));
}

/** @param {File} source @param {Directory} result @param {number} limit @param {AbortSignal} signal @param {string} password */
async function extractRarToDirectory(source, result, limit, signal, password) {
  /** @type {typeof import('react-native-unarchive')} */
  let native;
  try {
    native = await import('react-native-unarchive');
  } catch {
    throw new Error('Para extraer RAR instala una compilación nativa de Descompresor.');
  }
  signal.throwIfAborted();
  const cancel = () => { void native.cancelUnarchive().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await native.unarchive(nativePath(source.uri), nativePath(result.uri), limit, password);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/**
 * @param {{uri: string, name: string}} asset
 * @param {'zip' | 'rar'} format
 * @param {AbortSignal} signal
 * @param {(written: number) => void} onProgress
 * @param {string} [password]
 */
export async function extractSelectedArchive(asset, format, signal, onProgress, password = '') {
  const source = new File(asset.uri);
  if (!source.exists || source.size <= 0) throw new Error('El archivo está vacío o no se puede leer.');
  checkSize(source.size, MAX_INPUT_BYTES, 'El archivo supera 512 MB.');
  const limit = outputLimit();
  const { directory, id } = createWorkspace();
  try {
    const result = new Directory(directory, 'resultado');
    const count = format === 'zip'
      ? await extractZipToDirectory(source, result, limit, signal, onProgress)
      : await extractRarToDirectory(source, result, limit, signal, password);
    signal.throwIfAborted();
    const destination = new Directory(Paths.document, `${getSafeFolderName(asset.name)}-${id}`);
    await result.move(destination, { overwrite: false });
    return { directory: destination, count };
  } finally {
    removeTemporary(directory);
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
      for (const child of folder.list()) {
        const name = prefix + child.name;
        checkSize(sources.length + 1, MAX_ENTRIES, 'La carpeta contiene demasiados archivos para compartir.');
        if (child instanceof Directory) {
          sources.push({ name: name + '/' });
          visit(child, name + '/');
        } else {
          sources.push({ name, file: child });
        }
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
