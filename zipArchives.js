import { Reader, ZipReader, ZipWriter, configure } from '@zip.js/zip.js/index-native.js';
import utils from './extractionUtils.js';

const { CHUNK_BYTES, EntryPaths, checkSize } = utils;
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

/**
 * @param {ArchiveReader} source
 * @param {number} outputLimit
 * @param {AbortSignal} signal
 * @param {(target: ExtractionTarget, extract?: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>) => Promise<void>} createTarget
 * @param {(written: number) => void} [onProgress]
 */
export async function extractZip(source, outputLimit, signal, createTarget, onProgress) {
  checkSize(outputLimit, Number.MAX_SAFE_INTEGER, 'El límite de extracción no es válido.');
  const reader = new ZipReader(new StreamReader(source), {
    strictness: 'strict',
    checkSignature: true,
    checkOverlappingEntry: true,
  });
  const paths = new EntryPaths();
  let totalDeclared = 0;
  let totalWritten = 0;
  let count = 0;
  try {
    for await (const entry of reader.getEntriesGenerator({ signal })) {
      signal.throwIfAborted();
      const parts = paths.add(entry.filename, entry.directory);
      const fileType = (entry.unixMode ?? 0) & 0o170000;
      if (entry.encrypted || entry.symlink ||
          (fileType && fileType !== (entry.directory ? 0o040000 : 0o100000))) {
        throw new Error('El ZIP contiene entradas cifradas, enlaces o archivos especiales.');
      }
      const target = { parts, directory: entry.directory };
      if (entry.directory === true) {
        if (entry.uncompressedSize !== 0) throw new Error('El ZIP contiene una carpeta inválida.');
        await createTarget(target);
        continue;
      }

      checkSize(entry.uncompressedSize, outputLimit - totalDeclared, 'La extracción supera el límite de espacio disponible.');
      totalDeclared += entry.uncompressedSize;
      await createTarget(target, async (write) => {
        let written = 0;
        const output = new WritableStream({
          async write(chunk) {
            signal.throwIfAborted();
            if (chunk.byteLength > entry.uncompressedSize - written || chunk.byteLength > outputLimit - totalWritten) {
              throw new Error('El tamaño real descomprimido excede el límite permitido.');
            }
            written += chunk.byteLength;
            totalWritten += chunk.byteLength;
            await write(chunk);
            onProgress?.(totalWritten);
          },
        });
        await entry.getData(output, { signal });
        if (written !== entry.uncompressedSize) throw new Error('Una entrada quedó incompleta.');
      });
      count++;
    }
    return count;
  } finally {
    await reader.close();
  }
}
