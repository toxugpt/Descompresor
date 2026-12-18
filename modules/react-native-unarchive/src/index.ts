import Unarchive from './NativeUnarchive';

export const pickPreviewSource = () => Unarchive.pickPreviewSource();
export const openPreviewSource = (uri: string) => Unarchive.openPreviewSource(uri);
export const readPreviewSource = (offset: number, length: number) => Unarchive.readPreviewSource(offset, length);
export const closePreviewSource = () => Unarchive.closePreviewSource();
export const inspect = (archivePath: string, password: string) => Unarchive.inspect(archivePath, password);
export const summarizeRar = (archivePath: string, password: string) => Unarchive.summarizeRar(archivePath, password);
export const verifyRar = (archivePath: string, password: string) => Unarchive.verifyRar(archivePath, password);
export const verifyRarEntry = (archivePath: string, password: string, entryIndex: number) =>
  Unarchive.verifyRarEntry(archivePath, password, entryIndex);
export const privateVaultPath = () => Unarchive.privateVaultPath();
export const protectVaultContents = (path: string) => Unarchive.protectVaultContents(path);
export const unarchive = (
  archivePath: string, outputPath: string, maximumBytes: number,
  password: string, entryIndex: number, visiblePath: string, prefixBytes = 0
) => Unarchive.unarchive(archivePath, outputPath, maximumBytes, password, entryIndex, visiblePath, prefixBytes);
export const cancelUnarchive = () => Unarchive.cancelUnarchive();
export const extractionProgress = () => Unarchive.extractionProgress();
export const beginBackgroundExtraction = (totalBytes: number, totalEntries: number) =>
  Unarchive.beginBackgroundExtraction(totalBytes, totalEntries);
export const endBackgroundExtraction = (success: boolean) => Unarchive.endBackgroundExtraction(success);
export const updateBackgroundProgress = (percent: number) => Unarchive.updateBackgroundProgress(percent);
export const notifyFilesChanged = () => Unarchive.notifyFilesChanged();
