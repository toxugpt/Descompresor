import Unarchive from './NativeUnarchive';

export function unarchive(archivePath: string, outputPath: string, maximumBytes: number) {
  return Unarchive.unarchive(archivePath, outputPath, maximumBytes);
}

export function cancelUnarchive() {
  return Unarchive.cancelUnarchive();
}
