import { TurboModuleRegistry, type TurboModule } from 'react-native';

export interface Spec extends TurboModule {
  unarchive(archivePath: string, outputPath: string, maximumBytes: number, password: string): Promise<number>;
  cancelUnarchive(): Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('Unarchive');
