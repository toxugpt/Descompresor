import { ERR_INVALID_PASSWORD, Reader, SplitDataReader, SplitDataWriter, ZipReader, ZipWriter, configure } from '@zip.js/zip.js/index-native.js';
import utils from './extractionUtils.js';

const { CHUNK_BYTES, EntryPaths, MAX_PREVIEW_ENTRIES, checkSize } = utils;

export function passwordChallenge(error) {
  if (['ZIP_PASSWORD_REQUIRED', 'RAR_PASSWORD_REQUIRED'].includes(error?.code)) return 'required';
  if (['ZIP_WRONG_PASSWORD', 'RAR_WRONG_PASSWORD'].includes(error?.code)) return 'incorrect';
  return null;
}

function requirePassword(entry, password) {
  if (entry.encrypted && !password) {
    throw Object.assign(new Error('El ZIP necesita una contraseña.'), { code: 'ZIP_PASSWORD_REQUIRED' });
  }
}
configure({ chunkSize: CHUNK_BYTES, useWebWorkers: false, useCompressionStream: false });

/** @typedef {{size: number, readUint8Array(offset: number, length: number): Promise<Uint8Array>}} ArchiveReader */
/** @typedef {{name: string, source?: ArchiveReader & {close?: () => void}}} ZipSource */
/** @typedef {{parts: string[], directory: boolean}} ExtractionTarget */

/** @extends {Reader<ArchiveReader>} */
class StreamReader extends Reader {
  /** @param {ArchiveReader} source */
  constructor(source) {
    super(source);
    this.source = source;
    this.size = source.size;
  }

  /** @param {number} offset @param {number} length */
  readUint8Array(offset, length) {
    return this.source.readUint8Array(offset, length);
  }
}

/**
 * @param {ZipSource[]} entries
 * @param {WritableStream<Uint8Array> | SplitDataWriter} output
 * @param {AbortSignal} signal
 * @param {(done: number, total: number) => void} [onProgress]
 * @param {{level?: number, password?: string}} [options]
 */
export async function writeZip(entries, output, signal, onProgress, { level = 6, password = '' } = {}) {
  const paths = new EntryPaths();
  for (const { name, source } of entries) paths.add(name, !source);
  const writer = new ZipWriter(output, { bufferedWrite: false, level });
  for (const [index, { name, source }] of entries.entries()) {
    signal.throwIfAborted();
    if (source) {
      try {
        await writer.add(name, new StreamReader(source), { signal, password: password || undefined, encryptionStrength: 3 });
      } finally {
        source.close?.();
      }
    } else {
      await writer.add(name, undefined, { directory: true, signal });
    }
    onProgress?.(index + 1, entries.length);
  }
  signal.throwIfAborted();
  await writer.close();
}

/** @typedef {{id: number, name: string, directory: boolean, size: number, encrypted: boolean, solid?: boolean}} ArchiveEntry */
/** @typedef {{written: number, total: number, completed: number, entries: number, name?: string}} ArchiveProgress */

export { SplitDataWriter };

/** @param {ArchiveReader | ArchiveReader[]} source @param {boolean} [repair] */
function openZip(source, repair = false) {
  const input = Array.isArray(source) ? new SplitDataReader(source.map((part) => new StreamReader(part))) : new StreamReader(source);
  return new ZipReader(input, {
    strictness: repair ? 'tolerant' : 'strict',
    checkSignature: true,
    checkOverlappingEntry: true,
  });
}

/** @param {ReturnType<typeof openZip>} reader @param {AbortSignal} signal @param {number} [maxEntries] */
async function readEntries(reader, signal, maxEntries) {
  const paths = new EntryPaths(maxEntries);
  const entries = [];
  for await (const entry of reader.getEntriesGenerator({ signal })) {
    signal.throwIfAborted();
    const parts = paths.add(entry.filename, entry.directory);
    const fileType = (entry.unixMode ?? 0) & 0o170000;
    if (entry.symlink || (fileType && fileType !== (entry.directory ? 0o040000 : 0o100000))) {
      throw new Error('El ZIP contiene enlaces o archivos especiales.');
    }
    const size = entry.uncompressedSize;
    checkSize(size, entry.directory ? 0 : Number.MAX_SAFE_INTEGER, 'Una entrada tiene un tamaño inválido.');
    entries.push({
      parts,
      entry,
      info: { id: entries.length, name: parts.join('/'), directory: entry.directory, size, encrypted: entry.encrypted },
    });
  }
  return entries;
}

/** @param {ArchiveReader | ArchiveReader[]} source @param {AbortSignal} signal @returns {Promise<ArchiveEntry[]>} */
export async function inspectZip(source, signal) {
  const reader = openZip(source);
  try {
    return (await readEntries(reader, signal, MAX_PREVIEW_ENTRIES)).map(({ info }) => info);
  } finally {
    await reader.close();
  }
}

/**
 * @param {import('@zip.js/zip.js').FileEntry} entry
 * @param {AbortSignal} signal
 * @param {(bytes: Uint8Array) => Promise<void>} write
 * @param {(written: number) => void} [onProgress]
 * @param {string} [password]
 */
async function writeVerifiedEntry(entry, signal, write, onProgress, password = '') {
  requirePassword(entry, password);
  let written = 0;
  const output = new WritableStream({
    async write(chunk) {
      signal.throwIfAborted();
      checkSize(chunk.byteLength, entry.uncompressedSize - written, 'El tamaño real descomprimido excede el declarado.');
      await write(chunk);
      written += chunk.byteLength;
      onProgress?.(written);
    },
  });
  try {
    await entry.getData(output, { signal, password: password || undefined, checkSignature: true });
  } catch (error) {
    if (error?.message === ERR_INVALID_PASSWORD && entry.encrypted) {
      throw Object.assign(new Error('La contraseña del ZIP es incorrecta.', { cause: error }), { code: 'ZIP_WRONG_PASSWORD' });
    }
    throw error;
  }
  if (written !== entry.uncompressedSize) throw new Error('Una entrada quedó incompleta.');
}

/**
 * @param {ArchiveReader | ArchiveReader[]} source
 * @param {number} id
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {(bytes: Uint8Array) => Promise<void>} write
 * @param {number} [prefixBytes]
 * @param {string} [password]
 */
export async function previewZipEntry(source, id, limit, signal, write, prefixBytes = 0, password = '') {
  const reader = openZip(source);
  try {
    const match = (await readEntries(reader, signal, MAX_PREVIEW_ENTRIES))[id];
    if (!match || match.entry.directory === true) throw new Error('No se encontró el archivo en el ZIP.');
    requirePassword(match.entry, password);
    checkSize(prefixBytes, Number.MAX_SAFE_INTEGER, 'El extracto solicitado no es válido.');
    const previewSize = prefixBytes ? Math.min(match.info.size, prefixBytes) : match.info.size;
    checkSize(previewSize, limit, 'No hay espacio libre para preparar la vista previa.');
    if (previewSize === match.info.size) {
      await writeVerifiedEntry(match.entry, signal, write, undefined, password);
    } else {
      const prefixComplete = new Error('Extracto listo.');
      let remaining = previewSize;
      try {
        await writeVerifiedEntry(match.entry, signal, async (bytes) => {
          const part = bytes.subarray(0, remaining);
          if (part.length) await write(part);
          remaining -= part.length;
          if (!remaining && !match.entry.encrypted) throw prefixComplete;
        }, undefined, password);
      } catch (error) {
        if (error !== prefixComplete || signal.aborted) throw error;
      }
    }
  } finally {
    await reader.close();
  }
}

/**
 * @param {ArchiveReader | ArchiveReader[]} source
 * @param {number} outputLimit
 * @param {AbortSignal} signal
 * @param {(target: ExtractionTarget, extract?: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>) => Promise<void>} createTarget
 * @param {(progress: ArchiveProgress) => void} [onProgress]
 * @param {string} [password]
 */
export async function extractZip(source, outputLimit, signal, createTarget, onProgress, password = '') {
  checkSize(outputLimit, Number.MAX_SAFE_INTEGER, 'El límite de extracción no es válido.');
  const reader = openZip(source);
  try {
    const entries = await readEntries(reader, signal);
    let total = 0;
    for (const { info } of entries) {
      requirePassword(info, password);
      checkSize(info.size, outputLimit - total, 'La extracción supera el límite de espacio disponible.');
      total += info.size;
    }
    let written = 0;
    let count = 0;
    for (const [completed, { parts, entry, info }] of entries.entries()) {
      signal.throwIfAborted();
      const report = (bytes, items) => onProgress?.({
        written: bytes, total, completed: items, entries: entries.length, name: info.name,
      });
      report(written, completed);
      const target = { parts, directory: info.directory };
      if (entry.directory === true) {
        await createTarget(target);
      } else {
        const file = entry;
        await createTarget(target, (write) => writeVerifiedEntry(file, signal, write, (bytes) => {
          report(written + bytes, completed);
        }, password));
        written += info.size;
        count++;
      }
      report(written, completed + 1);
    }
    return count;
  } finally {
    await reader.close();
  }
}

/**
 * @param {ArchiveReader | ArchiveReader[]} source
 * @param {AbortSignal} signal
 * @param {string} password
 * @param {(progress: ArchiveProgress) => void} [onProgress]
 */
export function verifyZip(source, signal, password, onProgress) {
  return extractZip(source, Number.MAX_SAFE_INTEGER, signal, async (_target, extract) => {
    await extract?.(async () => {});
  }, onProgress, password);
}

/**
 * @param {ArchiveReader | ArchiveReader[]} source
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {string} password
 * @param {(target: ExtractionTarget, extract?: (write: (chunk: Uint8Array) => Promise<void>) => Promise<boolean>) => Promise<void>} save
 */
export async function recoverZip(source, limit, signal, password, save) {
  const reader = openZip(source, true);
  let recovered = 0;
  let skipped = 0;
  try {
    const entries = await readEntries(reader, signal);
    for (const { info } of entries) requirePassword(info, password);
    for (const { parts, entry, info } of entries) {
      signal.throwIfAborted();
      const target = { parts, directory: info.directory };
      if (entry.directory === true) {
        await save(target);
      } else {
        checkSize(info.size, limit, 'No hay espacio libre para recuperar el ZIP.');
        let damaged = false;
        await save(target, async (write) => {
          let writeFailed = false;
          try {
            await writeVerifiedEntry(entry, signal, async (bytes) => {
              try {
                await write(bytes);
              } catch (error) {
                writeFailed = true;
                throw error;
              }
            }, undefined, password);
          } catch (error) {
            signal.throwIfAborted();
            if (writeFailed || passwordChallenge(error)) throw error;
            damaged = true;
            return false;
          }
          return true;
        });
        if (damaged) skipped++;
        else {
          recovered++;
          limit -= info.size;
        }
      }
    }
    return { recovered, skipped };
  } finally {
    await reader.close();
  }
}
