import { Reader, ZipReader, ZipWriter, configure } from '@zip.js/zip.js/index-native.js';
import utils from './extractionUtils.js';

const { CHUNK_BYTES, EntryPaths, MAX_PREVIEW_ENTRIES, checkSize } = utils;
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
 * @param {WritableStream<Uint8Array>} output
 * @param {AbortSignal} signal
 * @param {(done: number, total: number) => void} [onProgress]
 */
export async function writeZip(entries, output, signal, onProgress) {
  const paths = new EntryPaths();
  for (const { name, source } of entries) paths.add(name, !source);
  const writer = new ZipWriter(output, { bufferedWrite: false });
  for (const [index, { name, source }] of entries.entries()) {
    signal.throwIfAborted();
    if (source) {
      try {
        await writer.add(name, new StreamReader(source), { signal });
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

/** @typedef {{id: number, name: string, directory: boolean, size: number, encrypted: boolean}} ArchiveEntry */
/** @typedef {{written: number, total: number, completed: number, entries: number, name?: string}} ArchiveProgress */

/** @param {ArchiveReader} source */
function openZip(source) {
  return new ZipReader(new StreamReader(source), {
    strictness: 'strict',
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

/** @param {ArchiveReader} source @param {AbortSignal} signal @returns {Promise<ArchiveEntry[]>} */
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
 */
async function writeVerifiedEntry(entry, signal, write, onProgress) {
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
  await entry.getData(output, { signal });
  if (written !== entry.uncompressedSize) throw new Error('Una entrada quedó incompleta.');
}

/**
 * @param {ArchiveReader} source
 * @param {number} id
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {(bytes: Uint8Array) => Promise<void>} write
 * @param {number} [prefixBytes]
 */
export async function previewZipEntry(source, id, limit, signal, write, prefixBytes = 0) {
  const reader = openZip(source);
  try {
    const match = (await readEntries(reader, signal, MAX_PREVIEW_ENTRIES))[id];
    if (!match || match.entry.directory === true) throw new Error('No se encontró el archivo en el ZIP.');
    if (match.entry.encrypted) throw new Error('La vista previa de archivos ZIP cifrados no está disponible.');
    checkSize(prefixBytes, Number.MAX_SAFE_INTEGER, 'El extracto solicitado no es válido.');
    const previewSize = prefixBytes ? Math.min(match.info.size, prefixBytes) : match.info.size;
    checkSize(previewSize, limit, 'No hay espacio libre para preparar la vista previa.');
    if (previewSize === match.info.size) {
      await writeVerifiedEntry(match.entry, signal, write);
    } else {
      const prefixComplete = new Error('Extracto listo.');
      let remaining = previewSize;
      try {
        await writeVerifiedEntry(match.entry, signal, async (bytes) => {
          const part = bytes.subarray(0, remaining);
          await write(part);
          remaining -= part.length;
          if (!remaining) throw prefixComplete;
        });
      } catch (error) {
        if (error !== prefixComplete || signal.aborted) throw error;
      }
    }
  } finally {
    await reader.close();
  }
}

/**
 * @param {ArchiveReader} source
 * @param {number} outputLimit
 * @param {AbortSignal} signal
 * @param {(target: ExtractionTarget, extract?: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>) => Promise<void>} createTarget
 * @param {(progress: ArchiveProgress) => void} [onProgress]
 */
export async function extractZip(source, outputLimit, signal, createTarget, onProgress) {
  checkSize(outputLimit, Number.MAX_SAFE_INTEGER, 'El límite de extracción no es válido.');
  const reader = openZip(source);
  try {
    const entries = await readEntries(reader, signal);
    let total = 0;
    for (const { info } of entries) {
      if (info.encrypted) throw new Error('El ZIP contiene entradas cifradas.');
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
        }));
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
