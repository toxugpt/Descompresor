import Ionicons from '@expo/vector-icons/Ionicons';
import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetch as expoFetch } from 'expo/fetch';
import * as LocalAuthentication from 'expo-local-authentication';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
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
  listPublicResults,
  recoverSelectedZip,
  verifySelectedArchive,
  prepareExtractionForSharing,
  removePickerCopies,
} from './archiveStorage';
import extractionUtils from './extractionUtils';
import ArchivePreview, { fileSize } from './ArchivePreview';
import { pickArchiveForPreview } from './previewSource';
import { CompressionOptions, ToolButton, ToolField, VaultFiles, WebDavOptions, WifiOptions } from './ArchiveTools';
import { passwordChallenge } from './zipArchives';
import { webDavArchive } from './rangeArchive';
import { orderZipVolumes } from './zipVolumes';
import { type, useAppTheme } from './Appearance';
import { CatIllustration, FileRow, ScreenHeader, TABS, WorkspaceFooter, WorkspaceTiles } from './ZipCatUI';

const { getArchiveExtension } = extractionUtils;

const MODES = /** @type {const} */ ({
  compress: {
    label: 'Comprimir',
    icon: 'file-tray-full-outline',
    title: 'Crear un ZIP',
    description: 'Agrupa uno o más archivos en un comprimido.',
    action: 'Comprimir',
  },
  extract: {
    label: 'Descomprimir',
    icon: 'folder-open-outline',
    title: 'Archivo de origen',
    description: 'Abre un ZIP, CBZ, RAR o CBR y guarda su contenido.',
    action: 'Descomprimir',
  },
  preview: {
    label: 'Vista previa',
    icon: 'eye-outline',
    title: 'Ver contenido',
    description: 'Explora el índice y abre fotos, vídeos o texto de un comprimido.',
    action: 'Abrir comprimido',
  },
});

/** @param {any} error */
function getErrorMessage(error) {
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message;
  }

  return 'No se pudo completar la operación. Inténtalo de nuevo.';
}

const TOOLS = /** @type {const} */ ([
  { key: 'vault', icon: 'lock-closed-outline', label: 'Bóveda privada', headline: 'Protege tus archivos importantes', description: 'Guarda y abre archivos extraídos dentro de la app con Face ID o Touch ID.' },
  { key: 'wifi', icon: 'wifi-outline', label: 'Transferencia Wi-Fi', headline: 'Envía y recibe sin cables', description: 'Recibe archivos del ordenador y envía el archivo que elijas.' },
  { key: 'cloud', icon: 'cloud-outline', label: 'WebDAV', headline: 'Conecta un servidor', description: 'Abre un ZIP o CBZ mediante lecturas por rangos del servidor.' },
  { key: 'verify', icon: 'shield-checkmark-outline', label: 'Verificar ZIP o RAR', headline: 'Comprueba la integridad', description: 'Comprueba los datos de las entradas antes de extraer el archivo.' },
  { key: 'recover', icon: 'refresh-outline', label: 'Recuperar ZIP', headline: 'Recupera un archivo dañado', description: 'Recupera entradas verificadas si el índice del ZIP sigue siendo legible.' },
]);

/** @typedef {typeof TOOLS[number]['key']} Tool */
/** @typedef {import('./previewSource').PreviewSource} PreviewSource */
/** @typedef {import('expo-file-system').Directory} Directory */

const MODE_KEYS = /** @type {Array<keyof typeof MODES>} */ (Object.keys(MODES));
const HOME_TILES = [
  ...MODE_KEYS.map((key) => ({ key, title: MODES[key].label, icon: MODES[key].icon })),
  ...TOOLS.map(({ key, label: title, icon }) => ({ key, title, icon })),
];

/** @typedef {keyof typeof MODES | Tool | import('./ZipCatUI').Tab} Screen */
/** @typedef {import('expo-document-picker').DocumentPickerAsset} PickerAsset */

const INITIAL_STATUS = {
  type: 'idle',
  title: 'Listo para empezar',
  detail: 'Elige una opción para trabajar con tus archivos.',
};

/** @param {boolean} split @param {AbortSignal} signal */
async function selectArchiveSource(split, signal) {
  if (!split) return pickArchiveForPreview(signal);
  const picked = await DocumentPicker.getDocumentAsync({
    type: '*/*', multiple: true, copyToCacheDirectory: true,
  });
  if (picked.canceled) return null;
  try {
    signal.throwIfAborted();
    const volumes = orderZipVolumes(picked.assets);
    return { ...volumes.at(-1), parts: volumes.map(({ uri }) => uri), async release() { removePickerCopies(picked.assets); } };
  } catch (error) {
    removePickerCopies(picked.assets);
    throw error;
  }
}

export default function App() {
  const { colors, name, preference, change } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const params = useLocalSearchParams();
  const scroll = useRef(/** @type {import('react').ComponentRef<typeof ScrollView> | null} */ (null));
  const mode = MODE_KEYS.find((key) => key === params.screen);
  const activeTool = TOOLS.find(({ key }) => key === params.screen);
  const tool = activeTool?.key ?? null;
  const tab = TABS.find(({ id }) => id === params.screen)?.id;
  const screen = mode ?? tool ?? tab ?? 'home';
  const workScreen = !!(mode || tool);
  const stagedScreen = mode === 'extract' || tool === 'verify' || tool === 'recover';
  const currentMode = mode ? MODES[mode] : null;
  const title = activeTool?.label ?? currentMode?.label ?? TABS.find(({ id }) => id === screen)?.title;
  const [compressionExpanded, setCompressionExpanded] = useState(false);
  const [compressionAssets, setCompressionAssets] = useState(/** @type {PickerAsset[]} */ ([]));
  const storedSelection = useRef(/** @type {PickerAsset[]} */ ([]));
  const [archiveName, setArchiveName] = useState('');
  const [selectedArchive, setSelectedArchive] = useState(/** @type {PreviewSource | null} */ (null));
  const storedSource = useRef(/** @type {PreviewSource | null} */ (null));
  const closingSource = useRef(Promise.resolve());
  const [activity, setActivity] = useState(/** @type {{title: string, detail: string, type: string, date: number}[]} */ ([]));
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
  const localFiles = screen === 'home' || screen === 'files' ? listPublicResults() : [];

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [screen]);

  useEffect(() => () => {
    removePickerCopies(storedSelection.current);
    void storedSource.current?.release().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!['success', 'error'].includes(status.type)) return;
    const date = Date.now();
    const detail = tool === 'vault' ? '' : status.detail;
    setActivity((events) => [
      { title: status.title, type: status.type, detail, date }, ...events,
    ].slice(0, 20));
  }, [status, tool]);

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

  /** @param {Screen} next */
  function navigate(next) {
    if (operation.current || next === screen) return;
    if (tool === 'vault') lockVault();
    if (storedSource.current) void clearArchiveSource();
    if (mode === 'compress') {
      removePickerCopies(storedSelection.current);
      storedSelection.current = [];
      setCompressionAssets([]);
      setCompressionPassword('');
    }
    resetResult();
    router.setParams({ screen: next });
  }

  function clearArchiveSource() {
    const source = storedSource.current;
    storedSource.current = null;
    setSelectedArchive(null);
    if (source) closingSource.current = source.release().catch(() => undefined);
    return closingSource.current;
  }

  /** @param {boolean} [split] */
  async function chooseArchive(split = false) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    resetResult();
    try {
      await clearArchiveSource();
      const source = await selectArchiveSource(split, controller.signal);
      if (source && !['zip', 'cbz', 'rar', 'cbr'].includes(getArchiveExtension(source.name))) {
        await source.release();
        throw new Error('Selecciona un archivo ZIP, CBZ, RAR o CBR.');
      }
      storedSource.current = source;
      setSelectedArchive(source);
    } catch (error) {
      setStatus({ type: 'error', title: 'No se pudo seleccionar el comprimido', detail: getErrorMessage(error) });
    } finally {
      operation.current = null;
      setBusy(false);
    }
  }

  async function selectCompressionFiles() {
    if (operation.current) return;
    operation.current = new AbortController();
    setBusy(true);
    resetResult();
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: '*/*', multiple: true, copyToCacheDirectory: true,
      });
      if (!picked.canceled) {
        storedSelection.current = [...storedSelection.current, ...picked.assets];
        setCompressionAssets(storedSelection.current);
      }
    } catch (error) {
      setStatus({ type: 'error', title: 'No se pudieron seleccionar los archivos', detail: getErrorMessage(error) });
    } finally {
      operation.current = null;
      setBusy(false);
    }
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

    const compressing = mode === 'compress';
    const previewing = remote ? remotePreview : !tool && mode === 'preview';
    setStatus({ type: 'working', title: remote ? 'Abriendo archivo remoto' : 'Selecciona el contenido',
      detail: activeTool?.description ?? currentMode?.description ?? 'Leyendo el comprimido.' });
    const assets = compressing ? storedSelection.current : [];
    /** @type {PreviewSource|null} */
    let pending = remote ?? storedSource.current;
    if (storedSource.current) {
      storedSource.current = null;
      setSelectedArchive(null);
    }
    try {
      if (!compressing && !pending) {
        await closingSource.current;
        pending = await selectArchiveSource(split, controller.signal);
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
          (done, total) => setProgress(Math.floor(done / total * 99)), { level, password: compressionPassword, partSize, archiveName });
        setCompressionPassword('');
        setArchiveName('');
        removePickerCopies(assets);
        storedSelection.current = [];
        setCompressionAssets([]);
        setOutput(files.length > 1 ? { parts: files } : { uri: files[0].uri });
        setStatus({
          type: 'success',
          title: files.length > 1 ? 'ZIP dividido creado' : 'Archivo ZIP creado',
          detail: files.length > 1 ? `${files.length} partes guardadas en Extracciones. Selecciona cada parte para compartirla.`
            : Platform.OS === 'ios'
              ? `Disponible en Archivos > En mi iPhone > ZipCat como ${files[0].name}.`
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
              (privateDirectory ? '' : ` Disponible en Archivos > ZipCat > ${directory.name}.`),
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

  /** @param {string} [part] @param {{uri?: string, directory?: Directory}} [source] */
  async function shareOutput(part, source = output) {
    if (!source || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      if (!(await Sharing.isAvailableAsync())) throw new Error('Compartir no está disponible en este dispositivo.');
      if (source.directory) {
        setCanCancel(true);
        setProgress(null);
        setStatus({ type: 'working', title: 'Preparando el ZIP', detail: 'Empaquetando la carpeta extraída.' });
      }
      const uri = source.directory
        ? await prepareExtractionForSharing(source.directory, controller.signal)
        : part ?? source.uri;
      if (controller.signal.aborted) {
        setStatus({ type: 'idle', title: 'Exportación cancelada', detail: 'Puedes volver a compartir el resultado.' });
        return;
      }
      setCanCancel(false);
      await Sharing.shareAsync(uri, {
        mimeType: part || (!source.directory && !/\.zip$/i.test(uri)) ? 'application/octet-stream' : 'application/zip',
      });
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
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style={name === 'dark' ? 'light' : 'dark'} />
      {preview && <ArchivePreview asset={preview.asset} format={preview.format} onClose={() => setPreview(null)} />}
      {passwordPrompt !== null && (
        <Modal visible transparent animationType="none" onRequestClose={() => closePasswordPrompt(null)}>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.passwordBackdrop}>
            <View style={[styles.statusCard, styles.passwordCard]} accessibilityViewIsModal>
              <View style={styles.actionIcon} aria-hidden>
                <Ionicons name="lock-closed-outline" size={21} color={colors.ink} />
              </View>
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
                keyboardAppearance={name}
              />
              <Pressable
                accessibilityRole="button"
                disabled={!passwordInput}
                onPress={() => closePasswordPrompt(passwordInput)}
                style={[styles.primaryButton, !passwordInput && styles.buttonDisabled]}
              >
                <Text style={styles.primaryButtonText}>Continuar</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => closePasswordPrompt(null)} style={styles.passwordCancel}>
                <Text style={styles.actionText}>Cancelar</Text>
              </Pressable>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      )}

      <View style={styles.headerShell}>
        <ScreenHeader title={screen === 'home' ? 'ZipCat' : title} disabled={busy}
          onBack={workScreen ? () => navigate('home') : undefined} />
      </View>
      <ScrollView ref={scroll} style={styles.scroll} contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {screen === 'home' && (
          <>
            <CatIllustration home />
            <WorkspaceTiles tiles={HOME_TILES} disabled={busy} onSelect={(key) => navigate(/** @type {Screen} */ (key))} />
          </>
        )}

        {workScreen && (
          <>
            <CatIllustration icon={activeTool?.icon ?? currentMode?.icon} />
            {mode === 'compress' ? (
              <>
                <Text accessibilityRole="header" style={styles.sectionTitle}>
                  Archivos seleccionados{compressionAssets.length ? ` (${compressionAssets.length})` : ''}
                </Text>
                {compressionAssets.map((item, index) => (
                  <FileRow key={item.uri + index} title={item.name} icon="document-outline"
                    detail={typeof item.size === 'number' ? fileSize(item.size) : undefined} />
                ))}
                <Pressable accessibilityRole="button" accessibilityLabel="Añadir archivos" disabled={busy} onPress={selectCompressionFiles}
                  style={({ pressed }) => [styles.softButton, (pressed || busy) && styles.buttonDisabled]}>
                  <Ionicons name="add" size={18} color={colors.ink} importantForAccessibility="no" />
                  <Text style={styles.actionText}>Añadir archivos</Text>
                </Pressable>
                <ToolField label="Nombre del archivo" value={archiveName} onChangeText={setArchiveName}
                  placeholder="Nombre del ZIP" editable={!busy} maxLength={70} />
                <FileRow title="Formato" detail="ZIP" icon="file-tray-outline" />
                <Pressable accessibilityRole="button" accessibilityLabel="Opciones de compresión" accessibilityState={{ expanded: compressionExpanded, disabled: busy }}
                  disabled={busy} onPress={() => setCompressionExpanded(!compressionExpanded)} style={styles.options}>
                  <Ionicons name="options-outline" size={19} color={colors.ink} importantForAccessibility="no" />
                  <Text style={[styles.actionText, styles.optionsLabel]}>Opciones de compresión</Text>
                  <Ionicons name={compressionExpanded ? 'chevron-up' : 'chevron-down'} size={17} color={colors.muted} importantForAccessibility="no" />
                </Pressable>
                {compressionExpanded && (
                  <CompressionOptions level={level} partSize={partSize} password={compressionPassword} disabled={busy}
                    onLevel={setLevel} onPartSize={setPartSize} onPassword={setCompressionPassword} />
                )}
                <Pressable accessibilityRole="button" accessibilityLabel="Comprimir" disabled={busy || !compressionAssets.length} onPress={() => startOperation()}
                  style={({ pressed }) => [styles.primaryButton, (pressed || busy || !compressionAssets.length) && styles.buttonDisabled]}>
                  <Ionicons name="file-tray-full-outline" size={18} color={colors.strongText} importantForAccessibility="no" />
                  <Text style={styles.primaryButtonText}>Comprimir</Text>
                </Pressable>
              </>
            ) : (
              <>
                <View style={styles.actionCopy}>
                  <Text accessibilityRole="header" style={styles.sectionTitle}>{currentMode?.title ?? activeTool?.headline}</Text>
                  <Text style={styles.cardDescription}>{currentMode?.description ?? activeTool?.description}</Text>
                </View>
                {stagedScreen && (
                  <>
                    {selectedArchive && <FileRow title={selectedArchive.name} icon="file-tray-outline"
                      detail={typeof selectedArchive.size === 'number' ? fileSize(selectedArchive.size) : undefined}
                      disabled={busy} onPress={() => chooseArchive()} />}
                    <Pressable accessibilityRole="button" disabled={busy} onPress={() => chooseArchive()}
                      style={({ pressed }) => [styles.softButton, (pressed || busy) && styles.buttonDisabled]}>
                      <Text style={styles.actionText}>{selectedArchive ? 'Elegir otro archivo' : 'Seleccionar comprimido'}</Text>
                    </Pressable>
                  </>
                )}
                {mode === 'extract' && <FileRow title="Extraer en" detail="ZipCat › Extracciones" icon="folder-outline" />}
                {tool === 'cloud' && <WebDavOptions busy={busy} onOpen={openWebDav} />}
                {tool === 'wifi' && <WifiOptions />}
                {tool === 'vault' && (vault ? (
                  <>
                    <ToolButton label="Bloquear bóveda" onPress={lockVault} />
                    <VaultFiles root={vault} />
                  </>
                ) : <ToolButton label="Desbloquear bóveda" selected disabled={busy} onPress={unlockVault} />)}
                {(!!mode || tool === 'verify' || tool === 'recover' || (tool === 'vault' && vault)) && (
                  <Pressable accessibilityRole="button" disabled={busy || (stagedScreen && !selectedArchive)} onPress={() => startOperation()}
                    style={({ pressed }) => [styles.primaryButton, (pressed || busy || (stagedScreen && !selectedArchive)) && styles.buttonDisabled]}>
                    <Text style={styles.primaryButtonText}>
                      {tool === 'vault' ? 'Extraer en la bóveda' : tool === 'verify' ? 'Verificar archivo'
                        : tool === 'recover' ? 'Recuperar archivo' : currentMode?.action}
                    </Text>
                  </Pressable>
                )}
                {(!!mode || tool === 'verify' || tool === 'recover' || (tool === 'vault' && vault)) && (
                  <ToolButton label="Seleccionar todos los volúmenes ZIP" disabled={busy}
                    onPress={() => stagedScreen ? chooseArchive(true) : startOperation({ split: true })} />
                )}
              </>
            )}
          </>
        )}

        {(screen === 'home' || screen === 'files') && (
          <>
            {screen === 'home' && <Text accessibilityRole="header" style={styles.sectionTitle}>Recientes</Text>}
            {localFiles.length ? localFiles.slice(0, screen === 'home' ? 2 : undefined).map((item) => (
              <FileRow key={item.uri} title={item.name} detail={item.detail} icon={item.directory ? 'folder-outline' : 'file-tray-outline'}
                disabled={busy} onPress={() => shareOutput(undefined, item.directory ? { directory: item.directory } : { uri: item.uri })} />
            )) : <Text style={styles.cardDescription}>Aquí aparecerán tus archivos guardados en ZipCat.</Text>}
            {screen === 'files' && <ToolButton label="Abrir desde Archivos" disabled={busy} onPress={() => navigate('preview')} />}
          </>
        )}

        {screen === 'activity' && (
          activity.length ? activity.map((item, index) => (
            <FileRow key={item.date + ':' + index} title={item.title} detail={item.detail}
              icon={item.type === 'success' ? 'checkmark-circle-outline' : 'alert-circle-outline'} />
          )) : <Text style={styles.cardDescription}>Las operaciones de esta sesión aparecerán aquí.</Text>
        )}

        {screen === 'settings' && (
          <>
            <Text accessibilityRole="header" style={styles.sectionTitle}>Apariencia</Text>
            <View style={styles.themeRow}>
              <ToolButton label="Sistema" selected={preference === 'system'} onPress={() => change('system')} />
              <ToolButton label="Claro" selected={preference === 'light'} onPress={() => change('light')} />
              <ToolButton label="Oscuro" selected={preference === 'dark'} onPress={() => change('dark')} />
            </View>
            <CatIllustration home />
          </>
        )}

        {status !== INITIAL_STATUS && (
          <View style={[styles.statusCard, status.type === 'error' && { borderColor: colors.error }]}>
            <View style={styles.statusHeader}>
              <Ionicons
                name={status.type === 'success' ? 'checkmark-circle-outline' : status.type === 'error' ? 'alert-circle-outline' : 'time-outline'}
                size={23}
                color={status.type === 'success' ? colors.success : status.type === 'error' ? colors.error : colors.ink}
                importantForAccessibility="no"
              />
              <Text style={[styles.statusTitle, styles.statusHeading]} accessibilityLiveRegion="polite">{status.title}</Text>
            </View>
            <Text style={styles.statusDetail}>{status.detail}</Text>
            {extractionLocation && (
              <Text style={styles.statusDetail}>
                {Platform.OS === 'ios' ? 'Archivos › En mi iPhone › ZipCat › Extracciones' : 'Archivos › ZipCat'}
                {' › '}{extractionLocation}
              </Text>
            )}

            {(status.type === 'working' || status.type === 'success') && (
              <View style={styles.progressContainer}>
                {progress === null ? (
                  <ActivityIndicator color={colors.ink} accessibilityLabel="Operación en curso" />
                ) : (
                  <>
                    <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: progress }} style={styles.progressTrack}>
                      <View style={[styles.progressFill, { width: `${progress}%` }]} />
                    </View>
                    <Text style={styles.progressPercent}>{progress}%</Text>
                  </>
                )}
              </View>
            )}

            {canCancel && (
              <ToolButton label={cancelRequested ? 'Cancelando…' : 'Cancelar'} disabled={cancelRequested} onPress={cancelOperation} />
            )}
            {output?.parts && !busy && output.parts.map((part) => (
              <ToolButton key={part.uri} label={'Compartir ' + part.name} onPress={() => shareOutput(part.uri)} />
            ))}
            {output && !output.parts && !busy && (
              <ToolButton label="Compartir resultado" selected onPress={() => shareOutput()} />
            )}
          </View>
        )}

      </ScrollView>
      {!workScreen && (
        <View style={styles.footerShell}>
          <WorkspaceFooter selected={tab ?? 'home'} onSelect={navigate} disabled={busy} />
        </View>
      )}
    </SafeAreaView>
  );
}

/** @param {import('./Appearance').ThemeColors} colors */
function createStyles(colors) {
  return StyleSheet.create({
    safeArea: { flex: 1, backgroundColor: colors.canvas },
    headerShell: { width: '100%', maxWidth: 545, paddingHorizontal: 15, alignSelf: 'center' },
    scroll: { flex: 1 },
    content: { width: '100%', maxWidth: 545, alignSelf: 'center', paddingHorizontal: 24, paddingBottom: 16, gap: 9 },
    footerShell: { width: '100%', maxWidth: 545, alignSelf: 'center', paddingHorizontal: 24, paddingTop: 6, paddingBottom: 5 },
    actionCopy: { gap: 4, paddingBottom: 2 },
    sectionTitle: { color: colors.ink, fontSize: 15, fontFamily: type.heavy },
    cardDescription: { color: colors.muted, fontSize: 14, lineHeight: 20, fontFamily: type.regular },
    options: {
      minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 11, paddingVertical: 8,
      borderWidth: 1, borderRadius: 13, borderColor: colors.border, backgroundColor: colors.surface,
    },
    optionsLabel: { flex: 1 },
    actionText: { color: colors.ink, fontSize: 14, fontFamily: type.bold },
    softButton: {
      minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
      padding: 9, gap: 6, borderWidth: 1, borderRadius: 14, borderColor: colors.border, backgroundColor: colors.inset,
    },
    primaryButton: {
      backgroundColor: colors.strong, borderRadius: 15, minHeight: 48, paddingVertical: 10,
      paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8,
    },
    primaryButtonText: { flexShrink: 1, color: colors.strongText, fontSize: 15, fontFamily: type.heavy, textAlign: 'center' },
    buttonDisabled: { opacity: 0.58 },
    themeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    passwordBackdrop: { flex: 1, justifyContent: 'center', paddingHorizontal: 20, backgroundColor: colors.overlay },
    passwordCard: { maxWidth: 440, width: '100%', alignSelf: 'center' },
    passwordInput: {
      color: colors.ink, backgroundColor: colors.canvas, fontSize: 16, minHeight: 48, paddingHorizontal: 12,
      borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 13, fontFamily: type.regular,
    },
    passwordCancel: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
    actionIcon: { width: 43, height: 43, borderRadius: 15, backgroundColor: colors.inset, alignItems: 'center', justifyContent: 'center' },
    statusCard: { backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 16, borderWidth: 1, padding: 12, gap: 8 },
    statusHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    statusHeading: { flex: 1 },
    statusTitle: { color: colors.ink, fontSize: 17, fontFamily: type.heavy },
    statusDetail: { color: colors.muted, fontSize: 14, lineHeight: 20, fontFamily: type.regular },
    progressContainer: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 26 },
    progressTrack: { flex: 1, backgroundColor: colors.inset, borderRadius: 5, height: 8, overflow: 'hidden' },
    progressFill: { backgroundColor: colors.accentBorder, height: '100%' },
    progressPercent: { color: colors.ink, fontSize: 13, fontFamily: type.bold, fontVariant: ['tabular-nums'] },
  });
}
