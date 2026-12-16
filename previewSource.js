import * as DocumentPicker from 'expo-document-picker';
import { Platform } from 'react-native';
import utils from './extractionUtils';
import { Directory, File, Paths } from 'expo-file-system';

const { checkSize } = utils;
const READ_BLOCK = 256 * 1024;
const MAX_INDEX_READ = 16 * 1024 * 1024;

export const PREVIEW_SOURCE = 'preview-session';

/** @typedef {typeof import('react-native-unarchive')} NativeArchive */
/** @typedef {{name: string, uri: string, size?: number, direct?: boolean, parts?: string[], openReader?: (signal: AbortSignal) => Promise<import('./zipArchives').ArchiveReader & {close?: () => void}>, release: () => Promise<void>}} PreviewSource */

/**
 * @param {AbortSignal} signal
 * @returns {Promise<PreviewSource|null>}
 */
export async function pickArchiveForPreview(signal) {
  const native = await import('react-native-unarchive').catch(() => null);
  signal.throwIfAborted();
  if (native) {
    let source;
    try {
      if (Platform.OS === 'ios') {
        source = JSON.parse(await native.pickPreviewSource());
        if (!source) return null;
      } else {
        const picked = await DocumentPicker.getDocumentAsync({
          type: '*/*', multiple: false, copyToCacheDirectory: false,
        });
        if (picked.canceled) return null;
        const { uri, name } = picked.assets[0];
        signal.throwIfAborted();
        const cancel = () => { void native.cancelUnarchive().catch(() => undefined); };
        signal.addEventListener('abort', cancel, { once: true });
        try {
          source = { name, size: await native.openPreviewSource(uri) };
        } finally {
          signal.removeEventListener('abort', cancel);
        }
      }
      signal.throwIfAborted();
      return {
        ...source, uri: PREVIEW_SOURCE, direct: true,
        release: () => native.closePreviewSource(),
      };
    } catch (error) {
      await native.closePreviewSource().catch(() => undefined);
      throw error;
    }
  }

  const picked = await DocumentPicker.getDocumentAsync({
    type: '*/*', multiple: false, copyToCacheDirectory: true,
  });
  if (picked.canceled) return null;
  const asset = picked.assets[0];
  return { ...asset, async release() {
    const pickerRoot = new Directory(Paths.cache, 'DocumentPicker').uri.replace(/\/?$/, '/');
    if (!asset.uri.startsWith(pickerRoot)) return;
    const file = new File(asset.uri);
    if (file.exists) file.delete();
  } };
}

/** @param {NativeArchive} native @param {number} size @param {AbortSignal} signal */
export function directArchiveReader(native, size, signal) {
  checkSize(size, Number.MAX_SAFE_INTEGER, 'El tamaño del archivo no se puede representar.');
  return {
    size,
    /** @param {number} offset @param {number} length */
    async readUint8Array(offset, length) {
      checkSize(offset, size, 'El archivo referencia una posición inválida.');
      checkSize(length, MAX_INDEX_READ, 'El índice del ZIP es demasiado grande.');
      const wanted = Math.min(length, size - offset);
      const output = new Uint8Array(wanted);
      for (let position = 0; position < wanted; position += READ_BLOCK) {
        signal.throwIfAborted();
        const count = Math.min(READ_BLOCK, wanted - position);
        const block = atob(await native.readPreviewSource(offset + position, count));
        if (block.length !== count) throw new Error('La lectura del archivo quedó incompleta.');
        for (let index = 0; index < count; index++) output[position + index] = block.charCodeAt(index);
      }
      return output;
    },
    close() {},
  };
}
