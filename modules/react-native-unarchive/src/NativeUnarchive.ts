import { TurboModuleRegistry, type TurboModule } from 'react-native';

export interface Spec extends TurboModule {
  inspect(archivePath: string, password: string): Promise<string>;
  unarchive(
    archivePath: string, outputPath: string, maximumBytes: number,
    password: string, entryIndex: number, visiblePath: string
  ): Promise<number>;
  cancelUnarchive(): Promise<void>;
  extractionProgress(): Promise<string>;
  beginBackgroundExtraction(totalBytes: number, totalEntries: number): Promise<void>;
  endBackgroundExtraction(success: boolean): Promise<void>;
  updateBackgroundProgress(percent: number): Promise<void>;
  notifyFilesChanged(): Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('Unarchive');
