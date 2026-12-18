import { TurboModuleRegistry, type TurboModule } from 'react-native';

export interface Spec extends TurboModule {
  pickPreviewSource(): Promise<string>;
  openPreviewSource(uri: string): Promise<number>;
  readPreviewSource(offset: number, length: number): Promise<string>;
  closePreviewSource(): Promise<void>;
  inspect(archivePath: string, password: string): Promise<string>;
  summarizeRar(archivePath: string, password: string): Promise<string>;
  verifyRar(archivePath: string, password: string): Promise<number>;
  verifyRarEntry(archivePath: string, password: string, entryIndex: number): Promise<number>;
  privateVaultPath(): Promise<string>;
  protectVaultContents(path: string): Promise<void>;
  unarchive(
    archivePath: string, outputPath: string, maximumBytes: number,
    password: string, entryIndex: number, visiblePath: string, prefixBytes: number
  ): Promise<number>;
  cancelUnarchive(): Promise<void>;
  extractionProgress(): Promise<string>;
  beginBackgroundExtraction(totalBytes: number, totalEntries: number): Promise<void>;
  endBackgroundExtraction(success: boolean): Promise<void>;
  updateBackgroundProgress(percent: number): Promise<void>;
  notifyFilesChanged(): Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('Unarchive');
