import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  Zip,
  ZipDeflate,
} from 'fflate';
import extractionUtils from './extractionUtils';

const {
  getArchiveExtension,
  getSafeFolderName,
  sanitizeZipEntryName,
  verifyExtractionDirectory,
} = extractionUtils;

const MODES = {
  compress: {
    label: 'COMPRIMIR',
    title: 'Crear archivo ZIP',
    description:
      'Selecciona uno o varios archivos y crea un archivo ZIP en tu dispositivo.',
    action: 'Seleccionar archivos',
    formats: ['ZIP'],
  },
  extract: {
    label: 'DESCOMPRIMIR',
    title: 'Extraer archivos',
    description:
      'Selecciona un archivo ZIP, CBZ, RAR o CBR y extrae su contenido.',
    action: 'Seleccionar archivo',
    formats: ['ZIP', 'CBZ', 'RAR', 'CBR'],
  },
};

/** @param {any} error */
function getErrorMessage(error) {
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message;
  }

  return 'No se pudo completar la operación. Inténtalo de nuevo.';
}

function yieldToUI() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export default function App() {
  const [mode, setMode] = useState(
    /** @type {'compress'|'extract'} */ ('compress')
  );
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');
  const [indeterminateProgress, setIndeterminateProgress] = useState(false);
  const [status, setStatus] = useState(
    /** @type {{type:'idle'|'working'|'success'|'error',title:string,detail:string,outputUri:string|null}} */ ({
    type: 'idle',
    title: 'Listo para empezar',
    detail: 'Elige una opción para trabajar con tus archivos.',
    outputUri: null,
    })
  );

  const currentMode = MODES[mode];

  /** @param {'compress'|'extract'} nextMode */
  function changeMode(nextMode) {
    if (busy) {
      return;
    }

    setMode(nextMode);
    setProgress(0);
    setProgressLabel('');
    setIndeterminateProgress(false);
    setStatus({
      type: 'idle',
      title: 'Listo para empezar',
      detail: 'Elige una opción para trabajar con tus archivos.',
      outputUri: null,
    });
  }

  async function compressFiles() {
    try {
      setBusy(true);
      setProgress(0);
      setIndeterminateProgress(false);
      setProgressLabel('Preparando archivos');
      setStatus({
        type: 'working',
        title: 'Selecciona los archivos',
        detail: 'Puedes elegir varios archivos a la vez.',
        outputUri: null,
      });

      const result = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        multiple: true,
        copyToCacheDirectory: true,
      });

      if (result.canceled) {
        setStatus({
          type: 'idle',
          title: 'Operación cancelada',
          detail: 'No se seleccionó ningún archivo.',
          outputUri: null,
        });
        return;
      }

      const sourceFiles = result.assets.map((asset, index) => ({
        asset,
        name: `${index + 1}_${asset.name.replace(/[\\/]/g, '_')}`,
        size: new File(asset.uri).size ?? asset.size ?? 0,
      }));
      const totalBytes = Math.max(
        1,
        sourceFiles.reduce((sum, file) => sum + file.size, 0)
      );
      let processedBytes = 0;
      /** @type {Uint8Array[]} */
      const archiveChunks = [];
      let archiveSize = 0;
      const archive = new Zip((error, chunk) => {
        if (error) throw error;
        if (chunk) {
          archiveChunks.push(chunk);
          archiveSize += chunk.length;
        }
      });

      setStatus({
        type: 'working',
        title: 'Comprimiendo archivos',
        detail: `${sourceFiles.length} archivo${sourceFiles.length === 1 ? '' : 's'} seleccionado${sourceFiles.length === 1 ? '' : 's'}.`,
        outputUri: null,
      });

      for (const [index, source] of sourceFiles.entries()) {
        setProgressLabel(`Comprimiendo ${source.asset.name}`);
        const zipFile = new ZipDeflate(source.name, { level: 6 });
        archive.add(zipFile);
        const input = new File(source.asset.uri).open(FileMode.ReadOnly);
        try {
          while ((input.offset ?? 0) < (input.size ?? 0)) {
            const chunk = await input.readBytes(64 * 1024);
            if (!chunk.length) break;
            processedBytes += chunk.length;
            const isLast = input.offset === input.size;
            zipFile.push(chunk, isLast);
            setProgress(Math.min(0.98, processedBytes / totalBytes));
            await yieldToUI();
          }
          if (source.size === 0) zipFile.push(new Uint8Array(0), true);
        } finally {
          input.close();
        }
        setProgress((index + 1) / sourceFiles.length);
      }
      archive.end();
      const archiveBytes = new Uint8Array(archiveSize);
      let offset = 0;
      for (const chunk of archiveChunks) {
        archiveBytes.set(chunk, offset);
        offset += chunk.length;
      }
      const outputFile = new File(Paths.document, `descompresor_${Date.now()}.zip`);
      outputFile.create({ overwrite: true });
      await outputFile.write(archiveBytes);
      setProgress(1);
      setProgressLabel('Compresión completada');
      setStatus({
        type: 'success',
        title: 'Archivo ZIP creado',
        detail: `${sourceFiles.length} archivo${sourceFiles.length === 1 ? '' : 's'} comprimido${sourceFiles.length === 1 ? '' : 's'} correctamente.`,
        outputUri: outputFile.uri,
      });
    } catch (error) {
      setStatus({
        type: 'error',
        title: 'No se pudo comprimir',
        detail: getErrorMessage(error),
        outputUri: null,
      });
    } finally {
      setBusy(false);
    }
  }

  async function extractArchive() {
    let extractionStartedAt = Date.now();
    let selectedArchiveName = '';
    try {
      setBusy(true);
      setProgress(0);
      setIndeterminateProgress(false);
      setProgressLabel('Leyendo archivo');
      setStatus({
        type: 'working',
        title: 'Selecciona un archivo',
        detail: 'Formatos admitidos: ZIP, CBZ, RAR y CBR.',
        outputUri: null,
      });

      const result = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        multiple: false,
        copyToCacheDirectory: true,
      });

      if (result.canceled) {
        setStatus({
          type: 'idle',
          title: 'Operación cancelada',
          detail: 'No se seleccionó ningún archivo.',
          outputUri: null,
        });
        return;
      }

      const asset = result.assets[0];
      selectedArchiveName = asset.name;
      const extension = getArchiveExtension(asset.name);
      const safeFolderName = getSafeFolderName(asset.name);
      const outputDirectory = new Directory(Paths.document, safeFolderName);
      extractionStartedAt = Date.now();
      console.info('[Descompresor] Inicio de extracción', {
        archive: asset.name,
        format: extension,
        outputUri: outputDirectory.uri,
      });
      if (['rar', 'cbr'].includes(extension)) {
        setStatus({
          type: 'working',
          title: 'Extrayendo archivo RAR',
          detail: `Procesando ${asset.name} en tu dispositivo.`,
          outputUri: null,
        });
        setIndeterminateProgress(true);
        setProgressLabel('El motor nativo está extrayendo los archivos');

        /** @param {string} uri */
        const nativePath = (uri) =>
          decodeURIComponent(uri.replace(/^file:\/\//, ''));
        let unarchive;
        try {
          ({ unarchive } = await import('react-native-unarchive'));
        } catch {
          throw new Error(
            'Para extraer RAR instala el development build de Descompresor. Expo Go no incluye el módulo nativo.'
          );
        }
        const extracted = await unarchive(
          nativePath(asset.uri),
          nativePath(outputDirectory.uri)
        );
        const extractedCount = verifyExtractionDirectory(
          outputDirectory,
          Directory
        );
        if (extracted.files.length !== extractedCount) {
          throw new Error(
            `La extracción declaró ${extracted.files.length} archivos, pero se encontraron ${extractedCount}.`
          );
        }

        setProgress(1);
        setIndeterminateProgress(false);
        setProgressLabel(`Extracción completada en ${safeFolderName}`);
        setStatus({
          type: 'success',
          title: 'Archivo extraído',
          detail: `${extractedCount} archivo${extractedCount === 1 ? '' : 's'} extraído${extractedCount === 1 ? '' : 's'} en ${getExtractionLocation(safeFolderName)}.`,
          outputUri: null,
        });
        console.info('[Descompresor] Extracción completada', {
          archive: asset.name,
          durationMs: Date.now() - extractionStartedAt,
          extractedCount,
          outputUri: outputDirectory.uri,
        });
        return;
      }
      if (!['zip', 'cbz'].includes(extension)) {
        throw new Error('El archivo seleccionado no es ZIP, CBZ, RAR ni CBR.');
      }

      setStatus({
        type: 'working',
        title: 'Extrayendo archivos',
        detail: `Procesando ${asset.name} en tu dispositivo.`,
        outputUri: null,
      });

      const contents = await new File(asset.uri).bytes();
      const archiveSize = Math.max(1, contents.length);
      outputDirectory.create({ intermediates: true, idempotent: true });
      let writtenCount = 0;
      /** @type {Promise<void>[]} */
      const pendingWrites = [];
      let extractionError = null;
      const unzipper = new Unzip((zipEntry) => {
        const safeName = sanitizeZipEntryName(zipEntry.name);
        if (!safeName || zipEntry.name.endsWith('/')) return;
        const outputFile = new File(outputDirectory, safeName);
        outputFile.create({ intermediates: true, overwrite: true });
        const handle = outputFile.open(FileMode.WriteOnly);
        let writeChain = Promise.resolve();
        zipEntry.ondata = (error, chunk, final) => {
          if (error) {
            extractionError = error;
            return;
          }
          if (chunk?.length) {
            writeChain = writeChain.then(() => handle.writeBytes(chunk));
          }
          if (final) {
            writeChain = writeChain.then(() => {
              handle.close();
              writtenCount += 1;
            });
            pendingWrites.push(writeChain);
          }
        };
        zipEntry.start();
      });
      unzipper.register(UnzipInflate);
      unzipper.register(UnzipPassThrough);
      for (let offset = 0; offset < contents.length; offset += 64 * 1024) {
        const end = Math.min(offset + 64 * 1024, contents.length);
        unzipper.push(contents.subarray(offset, end), end === contents.length);
        setProgress(end / archiveSize);
        setProgressLabel(`Descomprimiendo ${Math.round((end / archiveSize) * 100)}%`);
        await yieldToUI();
        if (extractionError) throw extractionError;
      }
      await Promise.all(pendingWrites);
      if (extractionError) throw extractionError;
      const extractedCount = verifyExtractionDirectory(
        outputDirectory,
        Directory
      );
      if (writtenCount !== extractedCount) {
        throw new Error(
          `Se escribieron ${writtenCount} archivos, pero se encontraron ${extractedCount}.`
        );
      }

      setStatus({
        type: 'success',
        title: 'Archivo extraído',
        detail: `${extractedCount} archivo${extractedCount === 1 ? '' : 's'} extraído${extractedCount === 1 ? '' : 's'} en ${getExtractionLocation(safeFolderName)}.`,
        outputUri: null,
      });
      setProgress(1);
      setProgressLabel(`Extracción completada en ${safeFolderName}`);
      console.info('[Descompresor] Extracción completada', {
        archive: asset.name,
        durationMs: Date.now() - extractionStartedAt,
        extractedCount,
        outputUri: outputDirectory.uri,
      });
    } catch (error) {
      console.error('[Descompresor] Extracción fallida', {
        archive: selectedArchiveName,
        durationMs: Date.now() - extractionStartedAt,
        error: getErrorMessage(error),
      });
      setStatus({
        type: 'error',
        title: 'No se pudo extraer',
        detail: getErrorMessage(error),
        outputUri: null,
      });
    } finally {
      setBusy(false);
    }

    /** @param {string} folderName */
    function getExtractionLocation(folderName) {
      return Platform.OS === 'ios'
        ? `Archivos > En mi iPhone > Descompresor > ${folderName}`
        : `Documentos/${folderName}`;
    }
  }

  async function shareOutput() {
    if (!status.outputUri) {
      return;
    }

    try {
      await Sharing.shareAsync(status.outputUri);
    } catch (error) {
      setStatus((current) => ({
        ...current,
        type: 'error',
        title: 'No se pudo compartir',
        detail: getErrorMessage(error),
      }));
    }
  }

  function startOperation() {
    if (mode === 'compress') {
      compressFiles();
    } else {
      extractArchive();
    }
  }

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.safeArea}>
        <StatusBar style="dark" />
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
        <View style={styles.header}>
          <Text style={styles.kicker}>ARCHIVOS EN TU DISPOSITIVO</Text>
          <Text style={styles.title}>DESCOMPRESOR</Text>
          <Text style={styles.subtitle}>
            Comprime y extrae archivos de forma sencilla.
          </Text>
        </View>

        <View style={styles.segmentedControl}>
          {/** @type {Array<'compress'|'extract'>} */ (
            ['compress', 'extract']
          ).map((key) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected: mode === key }}
              onPress={() => changeMode(key)}
              style={[
                styles.segment,
                mode === key && styles.segmentSelected,
              ]}
            >
              <Text
                style={[
                  styles.segmentText,
                  mode === key && styles.segmentTextSelected,
                ]}
              >
                {MODES[key].label}
              </Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.actionCard}>
          <View style={styles.cardTopRow}>
            <Text style={styles.cardNumber}>01</Text>
            <View style={styles.formatRow}>
              {currentMode.formats.map((format) => (
                <View key={format} style={styles.formatTag}>
                  <Text style={styles.formatTagText}>{format}</Text>
                </View>
              ))}
            </View>
          </View>

          <Text style={styles.cardTitle}>{currentMode.title}</Text>
          <Text style={styles.cardDescription}>
            {currentMode.description}
          </Text>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={startOperation}
            style={({ pressed }) => [
              styles.primaryButton,
              pressed && styles.buttonPressed,
              busy && styles.buttonDisabled,
            ]}
          >
            {busy ? (
              <ActivityIndicator color="#000" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {currentMode.action}
              </Text>
            )}
          </Pressable>

        </View>

        <View
          style={[
            styles.statusCard,
            status.type === 'error' && styles.statusCardError,
          ]}
        >
          <Text style={styles.statusEyebrow}>
            {status.type === 'working'
              ? 'EN PROCESO'
              : status.type === 'success'
                ? 'COMPLETADO'
                : status.type === 'error'
                  ? 'AVISO'
                  : 'ESTADO'}
          </Text>
          <Text style={styles.statusTitle}>{status.title}</Text>
          <Text style={styles.statusDetail}>{status.detail}</Text>

      {status.type === 'working' || status.type === 'success' ? (
        <View style={styles.progressContainer} accessibilityLiveRegion="polite">
          {indeterminateProgress ? (
            <ActivityIndicator color="#000" />
          ) : (
            <>
              <View
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: Math.round(progress * 100) }}
                style={styles.progressTrack}
              >
                <View
                  style={[styles.progressFill, { width: `${Math.round(progress * 100)}%` }]}
                />
              </View>
              <Text style={styles.progressPercent}>{Math.round(progress * 100)}%</Text>
            </>
          )}
          <Text style={styles.progressLabel}>{progressLabel}</Text>
        </View>
      ) : null}

          {status.outputUri ? (
            <Pressable
              accessibilityRole="button"
              onPress={shareOutput}
              style={({ pressed }) => [
                styles.shareButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.shareButtonText}>Compartir resultado</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.footer}>
          <View style={styles.footerDot} />
          <Text style={styles.footerText}>
            Procesamiento local · tus archivos no se suben
          </Text>
        </View>
        </ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#fff',
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingTop: 32,
    paddingBottom: 28,
  },
  header: {
    marginBottom: 28,
  },
  kicker: {
    color: '#666',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.4,
    marginBottom: 8,
  },
  title: {
    color: '#000',
    fontSize: 42,
    fontWeight: '900',
    letterSpacing: -1.5,
  },
  subtitle: {
    color: '#555',
    fontSize: 16,
    lineHeight: 23,
    marginTop: 8,
  },
  segmentedControl: {
    flexDirection: 'row',
    borderColor: '#000',
    borderRadius: 14,
    borderWidth: 2,
    marginBottom: 18,
    overflow: 'hidden',
  },
  segment: {
    alignItems: 'center',
    flex: 1,
    paddingVertical: 14,
  },
  segmentSelected: {
    backgroundColor: '#000',
  },
  segmentText: {
    color: '#000',
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  segmentTextSelected: {
    color: '#fff',
  },
  actionCard: {
    backgroundColor: '#000',
    borderRadius: 24,
    padding: 24,
  },
  cardTopRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 28,
  },
  cardNumber: {
    color: '#777',
    fontSize: 12,
    fontWeight: '700',
  },
  formatRow: {
    flexDirection: 'row',
    gap: 6,
  },
  formatTag: {
    backgroundColor: '#fff',
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  formatTagText: {
    color: '#000',
    fontSize: 10,
    fontWeight: '900',
  },
  cardTitle: {
    color: '#fff',
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  cardDescription: {
    color: '#bbb',
    fontSize: 15,
    lineHeight: 22,
    marginTop: 10,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: '#fff',
    borderRadius: 14,
    justifyContent: 'center',
    marginTop: 28,
    minHeight: 56,
    paddingHorizontal: 18,
  },
  primaryButtonText: {
    color: '#000',
    fontSize: 15,
    fontWeight: '800',
  },
  buttonPressed: {
    opacity: 0.72,
  },
  buttonDisabled: {
    opacity: 0.65,
  },
  statusCard: {
    borderColor: '#ddd',
    borderRadius: 18,
    borderWidth: 1,
    marginTop: 18,
    padding: 20,
  },
  statusCardError: {
    borderColor: '#000',
  },
  statusEyebrow: {
    color: '#777',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  statusTitle: {
    color: '#000',
    fontSize: 18,
    fontWeight: '800',
    marginTop: 8,
  },
  statusDetail: {
    color: '#555',
    fontSize: 14,
    lineHeight: 20,
    marginTop: 6,
  },
  progressContainer: {
    marginTop: 16,
  },
  progressTrack: {
    backgroundColor: '#ddd',
    borderRadius: 5,
    height: 8,
    overflow: 'hidden',
  },
  progressFill: {
    backgroundColor: '#000',
    height: '100%',
  },
  progressPercent: {
    color: '#000',
    fontSize: 12,
    fontWeight: '800',
    marginTop: 6,
  },
  progressLabel: {
    color: '#555',
    fontSize: 12,
    marginTop: 3,
  },
  shareButton: {
    alignItems: 'center',
    backgroundColor: '#000',
    borderRadius: 12,
    marginTop: 16,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  shareButtonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '800',
  },
  footer: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 24,
  },
  footerDot: {
    backgroundColor: '#000',
    borderRadius: 4,
    height: 8,
    marginRight: 8,
    width: 8,
  },
  footerText: {
    color: '#777',
    fontSize: 12,
  },
});
