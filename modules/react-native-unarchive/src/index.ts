import Unarchive from './NativeUnarchive';

export function unarchive(archivePath: string, outputPath: string, maximumBytes: number, password: string) {
  return Unarchive.unarchive(archivePath, outputPath, maximumBytes, password);
}

export function cancelUnarchive() {
  return Unarchive.cancelUnarchive();
}
