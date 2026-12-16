import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { useRef, useState } from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  compressSelectedFiles,
  extractSelectedArchive,
  prepareExtractionForSharing,
  removePickerCopies,
} from './archiveStorage';
import extractionUtils from './extractionUtils';
import ArchivePreview from './ArchivePreview';
import { pickArchiveForPreview } from './previewSource';

const { getArchiveExtension } = extractionUtils;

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
  preview: {
    label: 'VISTA PREVIA',
    title: 'Ver contenido',
    description: 'Abre fotos, vídeos o texto de un comprimido y consulta su lista de archivos.',
    action: 'Abrir comprimido',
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

const INITIAL_STATUS = {
  type: 'idle',
  title: 'Listo para empezar',
  detail: 'Elige una opción para trabajar con tus archivos.',
};

export default function App() {
  const [mode, setMode] = useState(/** @type {'compress'|'extract'|'preview'} */ ('compress'));
  const [busy, setBusy] = useState(false);
  const [canCancel, setCanCancel] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [progress, setProgress] = useState(/** @type {number|null} */ (null));
  const [status, setStatus] = useState(INITIAL_STATUS);
  const [output, setOutput] = useState(
    /** @type {{uri: string, directory?: import('expo-file-system').Directory}|null} */ (null)
  );
  const operation = useRef(/** @type {AbortController|null} */ (null));
  const [passwordPrompt, setPasswordPrompt] = useState(/** @type {string|null} */ (null));
  const [passwordInput, setPasswordInput] = useState('');
  const passwordResponse = useRef(/** @type {((password: string|null) => void)|null} */ (null));
  const [preview, setPreview] = useState(
    /** @type {{asset: import('./previewSource').PreviewSource, format: 'zip'|'rar'}|null} */ (null)
  );
  const [extractionLocation, setExtractionLocation] = useState('');
  const currentMode = MODES[mode];

  /** @param {'compress'|'extract'|'preview'} nextMode */
  function changeMode(nextMode) {
    if (operation.current) return;
    setMode(nextMode);
    setStatus(INITIAL_STATUS);
    setOutput(null);
    setProgress(null);
    setExtractionLocation('');
  }

  function cancelOperation() {
    setCancelRequested(true);
    operation.current?.abort();
  }

  /** @param {string} message */
  function requestPassword(message) {
    return new Promise((resolve) => {
      passwordResponse.current = resolve;
      setPasswordInput('');
      setPasswordPrompt(message);
    });
  }

  /** @param {string|null} password */
  function closePasswordPrompt(password) {
    const resolve = passwordResponse.current;
    if (!resolve) return;
    passwordResponse.current = null;
    setPasswordInput('');
    setPasswordPrompt(null);
    resolve(password);
  }

  /**
   * @param {import('expo-document-picker').DocumentPickerAsset} asset
   * @param {'zip'|'rar'} format
   * @param {AbortController} controller
   * @param {(progress: import('./zipArchives').ArchiveProgress) => void} onProgress
   */
  async function extractWithPassword(asset, format, controller, onProgress) {
    let password = '';
    for (;;) {
      try {
        return await extractSelectedArchive(asset, format, controller.signal, onProgress, password, setExtractionLocation);
      } catch (error) {
        controller.signal.throwIfAborted();
        const code = error?.code;
        if (format !== 'rar' || (code !== 'RAR_PASSWORD_REQUIRED' && code !== 'RAR_WRONG_PASSWORD')) {
          throw error;
        }
        setExtractionLocation('');
        setProgress(null);
        password = await requestPassword(code === 'RAR_WRONG_PASSWORD'
          ? 'La contraseña es incorrecta. Inténtalo de nuevo.'
          : 'Introduce la contraseña para extraer este RAR.');
        if (password === null) {
          controller.abort();
          controller.signal.throwIfAborted();
        }
      }
    }
  }

  async function startOperation() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setProgress(null);
    setOutput(null);
    setExtractionLocation('');
    setStatus({
      type: 'working',
      title: 'Selecciona el contenido',
      detail: currentMode.description,
    });
    let assets = /** @type {import('expo-document-picker').DocumentPickerAsset[]} */ ([]);
    /** @type {import('./previewSource').PreviewSource|null} */
    let pendingPreview = null;
    try {
      if (mode === 'preview') {
        pendingPreview = await pickArchiveForPreview(controller.signal);
        if (!pendingPreview) {
          setStatus({ type: 'idle', title: 'Operación cancelada', detail: 'No se seleccionó ningún archivo.' });
          return;
        }
        const extension = getArchiveExtension(pendingPreview.name);
        if (!['zip', 'cbz', 'rar', 'cbr'].includes(extension)) {
          throw new Error('Selecciona un archivo ZIP, CBZ, RAR o CBR.');
        }
        setPreview({ asset: pendingPreview, format: ['zip', 'cbz'].includes(extension) ? 'zip' : 'rar' });
        pendingPreview = null;
        setStatus(INITIAL_STATUS);
        return;
      }
      const selection = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        multiple: mode === 'compress',
        copyToCacheDirectory: true,
      });
      if (selection.canceled) {
        setStatus({ type: 'idle', title: 'Operación cancelada', detail: 'No se seleccionó ningún archivo.' });
        return;
      }
      assets = selection.assets;
      setCanCancel(true);
      if (mode === 'compress') {
        setStatus({ type: 'working', title: 'Comprimiendo archivos', detail: 'Creando el archivo ZIP.' });
        const file = await compressSelectedFiles(assets, controller.signal,
          (done, total) => setProgress(Math.floor(done / total * 99)));
        setOutput({ uri: file.uri });
        setStatus({
          type: 'success',
          title: 'Archivo ZIP creado',
          detail: Platform.OS === 'ios'
            ? `Disponible en Archivos > En mi iPhone > Descompresor como ${file.name}.`
            : 'Abre «Compartir resultado» para guardar o enviar el ZIP.',
        });
      } else {
        const asset = assets[0];
        const extension = getArchiveExtension(asset.name);
        const format = ['zip', 'cbz'].includes(extension) ? 'zip' : 'rar';
        if (!['zip', 'cbz', 'rar', 'cbr'].includes(extension)) {
          throw new Error('Selecciona un archivo ZIP, CBZ, RAR o CBR.');
        }
        setStatus({ type: 'working', title: 'Preparando extracción', detail: asset.name });
        let lastProgressUpdate = Date.now();
        const { directory, count } = await extractWithPassword(asset, format, controller, (progress) => {
          const now = Date.now();
          if (now - lastProgressUpdate < 250 && progress.completed !== progress.entries) return;
          lastProgressUpdate = now;
          const fraction = progress.total > 0
            ? progress.written / progress.total
            : progress.completed / Math.max(progress.entries, 1);
          setProgress(Math.min(99, Math.floor(fraction * 100)));
          const mib = progress.written / (1024 * 1024);
          const size = mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.floor(mib)} MiB`;
          setStatus({
            type: 'working',
            title: 'Extrayendo archivos',
            detail: `${size} · ${progress.completed} de ${progress.entries} entradas` +
              (progress.name ? `\n${progress.name}` : ''),
          });
        });
        setOutput({ uri: directory.uri, directory });
        setStatus({
          type: 'success',
          title: 'Archivo extraído',
          detail: `${count} ${count === 1 ? 'archivo extraído' : 'archivos extraídos'}. ` +
            (Platform.OS === 'ios'
              ? `Disponible en Archivos > En mi iPhone > Descompresor > Extracciones > ${directory.name}.`
              : `Disponible en Archivos > Descompresor > ${directory.name}. También puedes compartirla como ZIP.`),
        });
      }
      setProgress(100);
    } catch (error) {
      setStatus(controller.signal.aborted
        ? { type: 'idle', title: 'Operación cancelada', detail: 'Se descartó el resultado pendiente.' }
        : {
          type: 'error',
          title: mode === 'compress' ? 'No se pudo comprimir'
            : mode === 'preview' ? 'No se pudo abrir el comprimido' : 'No se pudo extraer',
          detail: getErrorMessage(error),
        });
    } finally {
      if (pendingPreview) await pendingPreview.release().catch(() => undefined);
      removePickerCopies(assets);
      setExtractionLocation('');
      operation.current = null;
      setBusy(false);
      setCanCancel(false);
      setCancelRequested(false);
    }
  }

  async function shareOutput() {
    if (!output || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      if (!(await Sharing.isAvailableAsync())) throw new Error('Compartir no está disponible en este dispositivo.');
      if (output.directory) {
        setCanCancel(true);
        setProgress(null);
        setStatus({ type: 'working', title: 'Preparando el ZIP', detail: 'Empaquetando la carpeta extraída.' });
      }
      const uri = output.directory
        ? await prepareExtractionForSharing(output.directory, controller.signal)
        : output.uri;
      if (controller.signal.aborted) {
        setStatus({ type: 'idle', title: 'Exportación cancelada', detail: 'Puedes volver a compartir el resultado.' });
        return;
      }
      setCanCancel(false);
      await Sharing.shareAsync(uri, { mimeType: 'application/zip' });
      setProgress(100);
      setStatus({ type: 'success', title: 'Resultado disponible', detail: 'Puedes volver a compartirlo en cualquier momento.' });
    } catch (error) {
      setStatus(controller.signal.aborted
        ? { type: 'idle', title: 'Exportación cancelada', detail: 'Puedes volver a compartir el resultado.' }
        : { type: 'error', title: 'No se pudo compartir', detail: getErrorMessage(error) });
    } finally {
      operation.current = null;
      setBusy(false);
      setCanCancel(false);
      setCancelRequested(false);
    }
  }

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.safeArea}>
        <StatusBar style="dark" />
        {preview && <ArchivePreview asset={preview.asset} format={preview.format} onClose={() => setPreview(null)} />}
        {passwordPrompt !== null && (
          <Modal
            visible
            transparent
            animationType="none"
            onRequestClose={() => closePasswordPrompt(null)}
          >
            <KeyboardAvoidingView
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
              style={styles.passwordBackdrop}
            >
              <View style={[styles.statusCard, styles.passwordCard]} accessibilityViewIsModal>
                <Text accessibilityRole="header" style={styles.statusTitle}>Contraseña del RAR</Text>
                <Text style={styles.statusDetail} accessibilityLiveRegion="polite">{passwordPrompt}</Text>
                <TextInput
                  accessibilityLabel="Contraseña del RAR"
                  autoFocus
                  secureTextEntry
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="none"
                  maxLength={127}
                  returnKeyType="go"
                  value={passwordInput}
                  onChangeText={setPasswordInput}
                  onSubmitEditing={() => passwordInput && closePasswordPrompt(passwordInput)}
                  style={styles.passwordInput}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={!passwordInput}
                  onPress={() => closePasswordPrompt(passwordInput)}
                  style={[styles.shareButton, !passwordInput && styles.buttonDisabled]}
                >
                  <Text style={styles.shareButtonText}>Extraer</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => closePasswordPrompt(null)}
                  style={styles.passwordCancel}
                >
                  <Text style={styles.primaryButtonText}>Cancelar</Text>
                </Pressable>
              </View>
            </KeyboardAvoidingView>
          </Modal>
        )}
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
          {/** @type {Array<'compress'|'extract'|'preview'>} */ (
            ['compress', 'extract', 'preview']
          ).map((key) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected: mode === key, disabled: busy }}
              disabled={busy}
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
          {extractionLocation && (
            <Text style={styles.statusDetail}>
              {Platform.OS === 'ios' ? 'Archivos › En mi iPhone › Descompresor › Extracciones' : 'Archivos › Descompresor'}
              {' › '}{extractionLocation}
            </Text>
          )}

          {status.type === 'working' || status.type === 'success' ? (
            <View style={styles.progressContainer} accessibilityLiveRegion="polite">
              {progress === null ? (
                <ActivityIndicator color="#000" />
              ) : (
                <>
                  <View
                    accessibilityRole="progressbar"
                    accessibilityValue={{ min: 0, max: 100, now: progress }}
                    style={styles.progressTrack}
                  >
                    <View style={[styles.progressFill, { width: `${progress}%` }]} />
                  </View>
                  <Text style={styles.progressPercent}>{progress}%</Text>
                </>
              )}
            </View>
          ) : null}

          {canCancel ? (
            <Pressable
              accessibilityRole="button"
              disabled={cancelRequested}
              onPress={cancelOperation}
              style={[styles.shareButton, cancelRequested && styles.buttonDisabled]}
            >
              <Text style={styles.shareButtonText}>{cancelRequested ? 'Cancelando…' : 'Cancelar'}</Text>
            </Pressable>
          ) : null}

          {output && !busy ? (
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
  passwordBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
    backgroundColor: '#0008',
  },
  passwordCard: {
    backgroundColor: '#fff',
  },
  passwordInput: {
    color: '#000',
    fontSize: 16,
    minHeight: 48,
    marginTop: 16,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#777',
    borderRadius: 8,
  },
  passwordCancel: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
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
