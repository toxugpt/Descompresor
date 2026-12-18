import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { ImageManipulator } from 'expo-image-manipulator';
import { createVideoPlayer } from 'expo-video';
import { prepareEntryPreview } from './archiveStorage';

const MIB = 1024 ** 2;
const THUMBNAIL_SIZE = { maxWidth: 144, maxHeight: 144 };
const MAX_THUMBNAILS = 64;
const AUTO_IMAGE_BYTES = 8 * MIB;
const AUTO_VIDEO_BYTES = 12 * MIB;
const AUTO_SOLID_RAR_BYTES = 32 * MIB;

/** @typedef {import('./zipArchives').ArchiveEntry} ArchiveEntry */
/** @typedef {import('./previewSource').PreviewSource} PreviewSource */
/** @typedef {import('expo-image-manipulator').ImageRef | import('expo-video').VideoThumbnail} ArchiveThumbnail */
/** @typedef {{entry: ArchiveEntry, kind: 'image' | 'video'}} VisibleMedia */

/** @param {string} uri */
export async function makeImageThumbnail(uri) {
  const context = ImageManipulator.manipulate(uri, THUMBNAIL_SIZE);
  try {
    return await context.renderAsync();
  } finally {
    context.release();
  }
}

/** @param {import('expo-video').VideoPlayer} player */
export async function makeVideoThumbnail(player) {
  if (Platform.OS === 'web') return;
  const time = Math.min(0.5, player.duration > 0 ? player.duration / 2 : 0);
  const [thumbnail] = await player.generateThumbnailsAsync([time], THUMBNAIL_SIZE);
  return thumbnail;
}

/** @param {import('expo-video').VideoPlayer} player @param {AbortSignal} signal @returns {Promise<boolean>} */
function waitForVideo(player, signal) {
  return new Promise((resolve) => {
    /** @param {boolean} ready */
    function finish(ready) {
      subscription.remove();
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(ready);
    }
    function cancel() { finish(false); }
    /** @param {import('expo-video').VideoPlayerStatus} status */
    function check(status) {
      if (status === 'readyToPlay') finish(true);
      else if (status === 'error') finish(false);
    }
    const subscription = player.addListener('statusChange', ({ status }) => check(status));
    const timer = setTimeout(cancel, 3000);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else check(player.status);
  });
}

/** @param {string} uri @param {AbortSignal} signal */
async function thumbnailFromVideoFile(uri, signal) {
  const player = createVideoPlayer(null);
  try {
    await player.replaceAsync({ uri });
    if (await waitForVideo(player, signal)) return await makeVideoThumbnail(player);
  } finally {
    player.release();
  }
}

/** @param {PreviewSource} asset @param {'zip' | 'rar'} format @param {string} password @param {boolean} enabled */
export function useArchiveThumbnails(asset, format, password, enabled) {
  const [visibleMedia, setVisibleMedia] = useState(/** @type {VisibleMedia[]} */ ([]));
  const [thumbnails, setThumbnails] = useState(/** @type {Map<number, ArchiveThumbnail>} */ (new Map()));
  const cache = useRef(thumbnails);
  const failed = useRef(new Set());
  const current = useRef(/** @type {AbortController | null} */ (null));
  const pending = useRef(Promise.resolve());

  /** @param {number} id @param {ArchiveThumbnail} thumbnail */
  const remember = useCallback((id, thumbnail) => {
    const next = new Map(cache.current);
    next.delete(id);
    next.set(id, thumbnail);
    if (next.size > MAX_THUMBNAILS) next.delete(next.keys().next().value);
    cache.current = next;
    setThumbnails(next);
  }, []);

  const stop = useCallback(() => {
    current.current?.abort();
    return pending.current;
  }, []);

  useEffect(() => {
    if (!enabled || asset.openReader || !visibleMedia.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    const previous = pending.current;
    pending.current = (async () => {
      // Only one task can read from the archive and use the native RAR decoder at a time.
      await previous;
      for (const { entry, kind } of visibleMedia) {
        if (signal.aborted) break;
        if (cache.current.has(entry.id) || failed.current.has(entry.id) || (entry.encrypted && !password)) continue;
        if (entry.size > (kind === 'image' ? AUTO_IMAGE_BYTES : AUTO_VIDEO_BYTES)) continue;
        if (kind === 'video' && Platform.OS === 'web') continue;
        if (format === 'rar' && entry.solid !== false && !(asset.size <= AUTO_SOLID_RAR_BYTES)) continue;

        let prepared;
        try {
          prepared = await prepareEntryPreview(asset, format, entry, signal, password);
          signal.throwIfAborted();
          const thumbnail = kind === 'image' ? await makeImageThumbnail(prepared.file.uri)
            : await thumbnailFromVideoFile(prepared.file.uri, signal);
          if (signal.aborted) thumbnail?.release();
          else if (thumbnail) remember(entry.id, thumbnail);
          else failed.current.add(entry.id);
        } catch {
          if (!signal.aborted) failed.current.add(entry.id);
        } finally {
          prepared?.dispose();
        }
      }
    })();
    return () => controller.abort();
  }, [asset, enabled, format, password, remember, visibleMedia]);

  return { thumbnails, setVisibleMedia, remember, stop };
}
