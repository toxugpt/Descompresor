import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetch as expoFetch } from 'expo/fetch';
import * as LocalAuthentication from 'expo-local-authentication';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  ActivityIndicator,
  AppState,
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
  getPrivateVault,
  recoverSelectedZip,
  verifySelectedArchive,
  prepareExtractionForSharing,
  removePickerCopies,
} from './archiveStorage';
import extractionUtils from './extractionUtils';
import ArchivePreview from './ArchivePreview';
import { pickArchiveForPreview } from './previewSource';
import { CompressionOptions, ToolButton, VaultFiles, WebDavOptions, WifiOptions } from './ArchiveTools';
import { passwordChallenge } from './zipArchives';
import { webDavArchive } from './rangeArchive';
import { orderZipVolumes } from './zipVolumes';

const { getArchiveExtension } = extractionUtils;

const MODES = {
  compress: {
    label: 'COMPRIMIR',
    title: 'Crear archivo ZIP',
    description:
      'Selecciona uno o varios archivos y crea un archivo ZIP en tu dispositivo.',
    action: 'Seleccionar archivos',
  },
  extract: {
    label: 'DESCOMPRIMIR',
    title: 'Extraer archivos',
    description:
      'Selecciona un archivo ZIP, CBZ, RAR o CBR y extrae su contenido.',
    action: 'Seleccionar archivo',
  },
  preview: {
    label: 'VISTA PREVIA',
    title: 'Ver contenido',
    description: 'Abre fotos, vídeos o texto de un comprimido y consulta su lista de archivos.',
    action: 'Abrir comprimido',
  },
};

/** @param {any} error */
function getErrorMessage(error) {
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message;
  }

  return 'No se pudo completar la operación. Inténtalo de nuevo.';
}

const TOOLS = /** @type {const} */ ([
  { key: 'vault', label: 'Bóveda privada', description: 'Guarda y abre archivos extraídos dentro de la app con Face ID o Touch ID.' },
  { key: 'wifi', label: 'Transferencia Wi-Fi', description: 'Recibe archivos del ordenador y envía el archivo que elijas.' },
  { key: 'cloud', label: 'WebDAV', description: 'Abre un ZIP o CBZ mediante lecturas por rangos del servidor.' },
  { key: 'verify', label: 'Verificar ZIP o RAR', description: 'Comprueba los datos de las entradas antes de extraer el archivo.' },
  { key: 'recover', label: 'Recuperar ZIP', description: 'Recupera entradas verificadas si el índice del ZIP sigue siendo legible.' },
]);

/** @typedef {typeof TOOLS[number]['key']} Tool */
/** @typedef {import('./previewSource').PreviewSource} PreviewSource */
/** @typedef {import('expo-file-system').Directory} Directory */

const INITIAL_STATUS = {
  type: 'idle',
  title: 'Listo para empezar',
  detail: 'Elige una opción para trabajar con tus archivos.',
};

export default function App() {
  const [mode, setMode] = useState(/** @type {'compress'|'extract'|'preview'} */ ('compress'));
  const [tool, setTool] = useState(/** @type {Tool | null} */ (null));
  const [level, setLevel] = useState(6);
  const [partSize, setPartSize] = useState(0);
  const [compressionPassword, setCompressionPassword] = useState('');
  const [vault, setVault] = useState(/** @type {Directory | null} */ (null));
  const vaultRoot = useRef(/** @type {Directory | null} */ (null));
  const vaultWriting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [canCancel, setCanCancel] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [progress, setProgress] = useState(/** @type {number|null} */ (null));
  const [status, setStatus] = useState(INITIAL_STATUS);
  const [output, setOutput] = useState(
    /** @type {{uri?: string, directory?: Directory, parts?: import('expo-file-system').File[]}|null} */ (null)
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
  const activeTool = TOOLS.find(({ key }) => tool === key);

  /** @param {string|null} password */
  const closePasswordPrompt = useCallback((password) => {
    const resolve = passwordResponse.current;
    if (!resolve) return;
    passwordResponse.current = null;
    setPasswordInput('');
    setPasswordPrompt(null);
    resolve(password);
  }, []);

  const lockVault = useCallback(() => {
    vaultRoot.current = null;
    setVault(null);
    if (vaultWriting.current) {
      operation.current?.abort();
      closePasswordPrompt(null);
    }
  }, [closePasswordPrompt]);

  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') lockVault();
    });
    return () => listener.remove();
  }, [lockVault]);

  function resetResult() {
    setStatus(INITIAL_STATUS);
    setOutput(null);
    setProgress(null);
    setExtractionLocation('');
  }

  /** @param {Tool} key */
  function changeTool(key) {
    if (operation.current) return;
    if (tool === 'vault') lockVault();
    setTool(tool === key ? null : key);
    resetResult();
  }

  /** @param {'compress'|'extract'|'preview'} nextMode */
  function changeMode(nextMode) {
    if (operation.current) return;
    if (tool === 'vault') lockVault();
    setTool(null);
    setMode(nextMode);
    resetResult();
  }

  function cancelOperation() {
    setCancelRequested(true);
    operation.current?.abort();
    closePasswordPrompt(null);
  }

  /** @param {string} message */
  function requestPassword(message) {
    return new Promise((resolve) => {
      passwordResponse.current = resolve;
      setPasswordInput('');
      setPasswordPrompt(message);
    });
  }

  /** @param {AbortSignal} signal */
  async function authenticateVault(signal) {
    if (vaultRoot.current) return vaultRoot.current;
    if (!(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync())) {
      throw new Error('Configura Face ID o Touch ID en los ajustes del dispositivo.');
    }
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Abrir bóveda privada',
      cancelLabel: 'Cancelar',
      disableDeviceFallback: true,
      biometricsSecurityLevel: 'strong',
    });
    signal.throwIfAborted();
    if (!result.success || AppState.currentState === 'background') throw new Error('La autenticación no se completó.');
    const root = await getPrivateVault();
    signal.throwIfAborted();
    if (AppState.currentState === 'background') throw new Error('Vuelve a activar la app para abrir la bóveda.');
    vaultRoot.current = root;
    setVault(root);
    return root;
  }

  async function unlockVault() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      await authenticateVault(controller.signal);
      resetResult();
    } catch (error) {
      setStatus({ type: 'error', title: 'Bóveda bloqueada', detail: getErrorMessage(error) });
    } finally {
      operation.current = null;
      setBusy(false);
    }
  }

  /**
   * @template T
   * @param {AbortController} controller
   * @param {(password: string) => Promise<T>} run
   */
  async function withPassword(controller, run) {
    let password = '';
    for (;;) {
      try {
        return await run(password);
      } catch (error) {
        controller.signal.throwIfAborted();
        const challenge = passwordChallenge(error);
        if (!challenge) throw error;
        setExtractionLocation('');
        setProgress(null);
        password = await requestPassword(challenge === 'incorrect'
          ? 'La contraseña es incorrecta. Inténtalo de nuevo.'
          : 'Introduce la contraseña de este comprimido.');
        if (password === null) {
          controller.abort();
          controller.signal.throwIfAborted();
        }
      }
    }
  }

  /**
   * @param {{split?: boolean, remote?: PreviewSource, remotePreview?: boolean}} [options]
   */
  async function startOperation({ split = false, remote, remotePreview = false } = {}) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    resetResult();

    const compressing = !tool && mode === 'compress';
    const previewing = remote ? remotePreview : !tool && mode === 'preview';
    setStatus({ type: 'working', title: remote ? 'Abriendo archivo remoto' : 'Selecciona el contenido',
      detail: activeTool?.description ?? currentMode.description });
    let assets = /** @type {import('expo-document-picker').DocumentPickerAsset[]} */ ([]);
    /** @type {PreviewSource|null} */
    let pending = remote ?? null;
    try {
      if (compressing || split) {
        const picked = await DocumentPicker.getDocumentAsync({
          type: '*/*', multiple: true, copyToCacheDirectory: true,
        });
        if (!picked.canceled) {
          assets = picked.assets;
          if (split) {
            const volumes = orderZipVolumes(assets);
            pending = { ...volumes.at(-1), parts: volumes.map(({ uri }) => uri), async release() { removePickerCopies(picked.assets); } };
            assets = [];
          }
        }
      } else if (!pending) {
        pending = await pickArchiveForPreview(controller.signal);
      }
      controller.signal.throwIfAborted();
      if (!assets.length && !pending) {
        setStatus({ type: 'idle', title: 'Operación cancelada', detail: 'No se seleccionó ningún archivo.' });
        return;
      }
      setCanCancel(true);
      if (compressing) {
        setStatus({ type: 'working', title: 'Comprimiendo archivos', detail: 'Creando el archivo ZIP.' });
        const files = await compressSelectedFiles(assets, controller.signal,
          (done, total) => setProgress(Math.floor(done / total * 99)), { level, password: compressionPassword, partSize });
        setCompressionPassword('');
        setOutput(files.length > 1 ? { parts: files } : { uri: files[0].uri });
        setStatus({
          type: 'success',
          title: files.length > 1 ? 'ZIP dividido creado' : 'Archivo ZIP creado',
          detail: files.length > 1 ? `${files.length} partes guardadas en Extracciones. Selecciona cada parte para compartirla.`
            : Platform.OS === 'ios'
              ? `Disponible en Archivos > En mi iPhone > Descompresor como ${files[0].name}.`
              : 'Abre «Compartir resultado» para guardar o enviar el ZIP.',
        });
      } else {
        const asset = pending;
        const extension = getArchiveExtension(asset.name);
        const format = ['zip', 'cbz'].includes(extension) ? 'zip' : 'rar';
        if (!['zip', 'cbz', 'rar', 'cbr'].includes(extension)) throw new Error('Selecciona un archivo ZIP, CBZ, RAR o CBR.');
        if (previewing) {
          setPreview({ asset, format });
          pending = null;
          resetResult();
          return;
        }
        let lastProgressUpdate = 0;
        /** @param {import('./zipArchives').ArchiveProgress} progress */
        function report(progress) {
          const now = Date.now();
          if (now - lastProgressUpdate < 250 && progress.completed !== progress.entries) return;
          lastProgressUpdate = now;
          const fraction = progress.total > 0
            ? progress.written / progress.total
            : progress.completed / Math.max(progress.entries, 1);
          setProgress(Math.min(99, Math.floor(fraction * 100)));
          const mib = progress.written / (1024 * 1024);
          const size = mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.floor(mib)} MiB`;
          setStatus({ type: 'working', title: tool === 'verify' ? 'Verificando entradas' : 'Extrayendo archivos',
            detail: `${size} · ${progress.completed} de ${progress.entries} entradas` +
              (progress.name && tool !== 'vault' ? `
${progress.name}` : '') });
        }

        if (tool === 'verify') {
          setStatus({ type: 'working', title: 'Verificando comprimido', detail: asset.name });
          const count = await withPassword(controller, (password) =>
            verifySelectedArchive(asset, format, controller.signal, password, report));
          setStatus({ type: 'success', title: 'Integridad verificada', detail: `${count} archivos comprobados.` });
        } else if (tool === 'recover') {
          if (format !== 'zip') throw new Error('La recuperación de entradas está disponible para ZIP y CBZ.');
          setStatus({ type: 'working', title: 'Recuperando entradas', detail: asset.name });
          const result = await withPassword(controller, (password) => recoverSelectedZip(asset, controller.signal, password));
          setStatus({ type: 'success', title: 'Resultado de la recuperación',
            detail: `${result.recovered} archivos guardados en Extracciones. ${result.skipped} archivos descartados por errores de lectura o integridad.` });
          setOutput({ directory: result.directory });
        } else {
          const privateDirectory = tool === 'vault' ? await authenticateVault(controller.signal) : undefined;
          vaultWriting.current = !!privateDirectory;
          setStatus({ type: 'working', title: 'Preparando extracción', detail: privateDirectory ? 'Destino privado' : asset.name });
          const { directory, count } = await withPassword(controller, (password) =>
            extractSelectedArchive(asset, format, controller.signal, report, password, setExtractionLocation, privateDirectory));
          if (!privateDirectory) setOutput({ directory });
          setStatus({
            type: 'success',
            title: privateDirectory ? 'Archivos guardados en la bóveda' : 'Archivo extraído',
            detail: `${count} ${count === 1 ? 'archivo extraído' : 'archivos extraídos'}.` +
              (privateDirectory ? '' : ` Disponible en Archivos > Descompresor > ${directory.name}.`),
          });
        }
      }
      setProgress(100);
    } catch (error) {
      setStatus(controller.signal.aborted
        ? { type: 'idle', title: 'Operación cancelada', detail: 'Se descartó el resultado pendiente.' }
        : {
          type: 'error',
          title: compressing ? 'No se pudo comprimir' : 'No se pudo completar la operación',
          detail: tool === 'vault' && !vaultRoot.current ? 'Desbloquea la bóveda para continuar.' : getErrorMessage(error),
        });
    } finally {
      vaultWriting.current = false;
      if (pending) await pending.release().catch(() => undefined);
      removePickerCopies(assets);
      setExtractionLocation('');
      operation.current = null;
      setBusy(false);
      setCanCancel(false);
      setCancelRequested(false);
    }
  }

  /** @param {string} address @param {string} user @param {string} password @param {boolean} remotePreview */
  function openWebDav(address, user, password, remotePreview) {
    try {
      const remote = webDavArchive(/** @type {typeof fetch} */ (expoFetch), address, { user, password });
      void startOperation({ remote, remotePreview });
    } catch (error) {
      setStatus({ type: 'error', title: 'No se pudo abrir la URL', detail: getErrorMessage(error) });
    }
  }

  /** @param {string} [part] */
  async function shareOutput(part) {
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
        : part ?? output.uri;
      if (controller.signal.aborted) {
        setStatus({ type: 'idle', title: 'Exportación cancelada', detail: 'Puedes volver a compartir el resultado.' });
        return;
      }
      setCanCancel(false);
      await Sharing.shareAsync(uri, { mimeType: part ? 'application/octet-stream' : 'application/zip' });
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
                <Text accessibilityRole="header" style={styles.statusTitle}>Contraseña del comprimido</Text>
                <Text style={styles.statusDetail} accessibilityLiveRegion="polite">{passwordPrompt}</Text>
                <TextInput
                  accessibilityLabel="Contraseña del comprimido"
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
                  <Text style={styles.shareButtonText}>Continuar</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => closePasswordPrompt(null)}
                  style={styles.passwordCancel}
                >
                  <Text style={[styles.primaryButtonText, styles.passwordCancelText]}>Cancelar</Text>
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
              accessibilityState={{ selected: !tool && mode === key, disabled: busy }}
              disabled={busy}
              onPress={() => changeMode(key)}
              style={[
                styles.segment,
                !tool && mode === key && styles.segmentSelected,
              ]}
            >
              <Text
                style={[
                  styles.segmentText,
                  !tool && mode === key && styles.segmentTextSelected,
                ]}
              >
                {MODES[key].label}
              </Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.tools}>
          {TOOLS.map(({ key, label }) => (
            <ToolButton key={key} label={label} selected={tool === key} disabled={busy} onPress={() => changeTool(key)} />
          ))}
        </View>

        <View style={styles.actionCard}>
          <Text style={styles.cardTitle}>{activeTool?.label ?? currentMode.title}</Text>
          <Text style={styles.cardDescription}>{activeTool?.description ?? currentMode.description}</Text>

          {!tool && mode === 'compress' && (
            <CompressionOptions level={level} partSize={partSize} password={compressionPassword} disabled={busy}
              onLevel={setLevel} onPartSize={setPartSize} onPassword={setCompressionPassword} />
          )}
          {tool === 'cloud' && <WebDavOptions busy={busy} onOpen={openWebDav} />}
          {tool === 'wifi' && <WifiOptions />}
          {tool === 'vault' && (vault ? (
            <>
              <ToolButton label="Bloquear bóveda" onPress={lockVault} />
              <VaultFiles root={vault} />
            </>
          ) : <ToolButton label="Desbloquear bóveda" disabled={busy} onPress={unlockVault} />)}
          {(!tool || tool === 'verify' || tool === 'recover' || (tool === 'vault' && vault)) && (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => startOperation()}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.buttonPressed, busy && styles.buttonDisabled]}
            >
              <Text style={styles.primaryButtonText}>
                {tool === 'vault' ? 'Extraer en la bóveda' : tool ? 'Seleccionar comprimido' : currentMode.action}
              </Text>
            </Pressable>
          )}
          {((!tool && mode !== 'compress') || tool === 'verify' || tool === 'recover' || (tool === 'vault' && vault)) && (
            <ToolButton label="Seleccionar todos los volúmenes ZIP" disabled={busy} onPress={() => startOperation({ split: true })} />
          )}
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

          {output?.parts && !busy && output.parts.map((part) => (
            <ToolButton key={part.uri} label={'Compartir ' + part.name} onPress={() => shareOutput(part.uri)} />
          ))}
          {output && !output.parts && !busy ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => shareOutput()}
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
            Compresión, extracción y vista previa en el dispositivo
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
  tools: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 18 },
  actionCard: {
    backgroundColor: '#f5f5f5',
    borderColor: '#ddd',
    borderWidth: 1,
    borderRadius: 24,
    padding: 20,
    gap: 12,
  },
  cardTitle: {
    color: '#111',
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  cardDescription: {
    color: '#555',
    fontSize: 15,
    lineHeight: 22,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: '#111',
    borderRadius: 14,
    justifyContent: 'center',
    minHeight: 56,
    paddingHorizontal: 18,
  },
  primaryButtonText: {
    color: '#fff',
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
  passwordCancelText: { color: '#111' },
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
