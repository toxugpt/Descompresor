import { useEffect, useMemo, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { Directory, FileMode } from 'expo-file-system';
import { getIpAddressAsync, getNetworkStateAsync, NetworkStateType } from 'expo-network';
import { AppState, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { VideoPreview, fileSize, previewType } from './ArchivePreview';
import { pickArchiveForPreview } from './previewSource';
import utils from './extractionUtils';
import { type, useAppTheme } from './Appearance';

const { TEXT_PREVIEW_BYTES } = utils;

/** @param {{label: string, onPress: () => void, disabled?: boolean, selected?: boolean}} props */
export function ToolButton({ label, onPress, disabled, selected }) {
  const styles = useToolStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.button, selected && styles.selected, (disabled || pressed) && styles.disabled]}
    >
      <Text style={[styles.buttonLabel, selected && styles.selectedLabel]}>{label}</Text>
    </Pressable>
  );
}

/** @param {import('react-native').TextInputProps & {label: string}} props */
export function ToolField({ label, ...props }) {
  const { colors, name } = useAppTheme();
  const styles = useToolStyles();
  return (
    <View style={styles.fieldGroup}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        placeholderTextColor={colors.muted}
        keyboardAppearance={name}
        style={styles.field}
        {...props}
      />
    </View>
  );
}

/** @param {{level: number, partSize: number, password: string, onLevel: (value: number) => void,
 * onPartSize: (value: number) => void, onPassword: (value: string) => void, disabled: boolean}} props */
export function CompressionOptions({ level, partSize, password, onLevel, onPartSize, onPassword, disabled }) {
  const styles = useToolStyles();
  const levels = /** @type {const} */ ([[1, 'Rápida'], [6, 'Normal'], [9, 'Máxima']]);
  const sizes = /** @type {const} */ ([[0, 'Un ZIP'], [20_000_000, '20 MB'], [25_000_000, '25 MB']]);
  return (
    <View style={styles.group}>
      <Text style={styles.label}>Nivel de compresión</Text>
      <View style={styles.row}>
        {levels.map(([value, name]) => (
          <ToolButton key={value} label={name} selected={level === value} disabled={disabled} onPress={() => onLevel(value)} />
        ))}
      </View>
      <Text style={styles.label}>Tamaño máximo por volumen</Text>
      <View style={styles.row}>
        {sizes.map(([value, name]) => (
          <ToolButton key={value} label={name} selected={partSize === value} disabled={disabled} onPress={() => onPartSize(value)} />
        ))}
      </View>
      {partSize > 0 && <Text style={styles.detail}>Conserva todas las partes. El correo puede añadir tamaño al codificar los adjuntos.</Text>}
      <ToolField label="Contraseña AES-256 (opcional)" placeholder="12 caracteres o más"
        value={password} onChangeText={onPassword} secureTextEntry maxLength={127} editable={!disabled} />
      {!!password && <Text style={styles.detail}>Los nombres de las entradas quedan visibles en el índice ZIP.</Text>}
    </View>
  );
}

/** @param {{busy: boolean, onOpen: (address: string, user: string, password: string, preview: boolean) => void}} props */
export function WebDavOptions({ busy, onOpen }) {
  const styles = useToolStyles();
  const [address, setAddress] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  /** @param {boolean} preview */
  function submit(preview) {
    onOpen(address.trim(), user, password, preview);
    setPassword('');
  }
  return (
    <View style={styles.group}>
      <ToolField label="URL HTTPS del ZIP o CBZ" placeholder="https://servidor/archivo.zip"
        value={address} onChangeText={setAddress} keyboardType="url" editable={!busy} />
      <ToolField label="Usuario WebDAV (opcional)" value={user} onChangeText={setUser} editable={!busy} />
      <ToolField label="Contraseña WebDAV" value={password} onChangeText={setPassword} secureTextEntry editable={!busy} />
      <View style={styles.row}>
        <ToolButton label="Ver contenido" disabled={busy || !address.trim()} onPress={() => submit(true)} />
        <ToolButton label="Extraer ZIP" disabled={busy || !address.trim()} onPress={() => submit(false)} />
      </View>
      <Text style={styles.detail}>Google Drive, Dropbox y OneDrive se pueden elegir en Archivos cuando estén habilitados allí.</Text>
    </View>
  );
}

export function WifiOptions() {
  const styles = useToolStyles();
  const [selected, setSelected] = useState(/** @type {import('./previewSource').PreviewSource | null} */ (null));
  const [url, setUrl] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const source = useRef(/** @type {import('./previewSource').PreviewSource | null} */ (null));
  const picker = useRef(/** @type {AbortController | null} */ (null));
  const session = useRef(/** @type {AbortController | null} */ (null));

  function stop() {
    session.current?.abort();
    session.current = null;
    setUrl('');
  }

  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') stop();
    });
    return () => {
      listener.remove();
      picker.current?.abort();
      session.current?.abort();
      void source.current?.release().catch(() => undefined);
    };
  }, []);

  async function pick() {
    if (picker.current || session.current) return;
    const controller = new AbortController();
    picker.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await source.current?.release();
      source.current = null;
      setSelected(null);
      const file = await pickArchiveForPreview(controller.signal);
      if (controller.signal.aborted) {
        await file?.release();
        return;
      }
      source.current = file;
      setSelected(file);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error?.message ?? 'No se pudo elegir el archivo.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      picker.current = null;
    }
  }

  async function start() {
    if (session.current || picker.current) return;
    const controller = new AbortController();
    session.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const network = await getNetworkStateAsync();
      if (network.type !== NetworkStateType.WIFI || !network.isConnected) throw new Error('Conecta el teléfono a Wi-Fi.');
      const [address, { startWifiTransfer }] = await Promise.all([getIpAddressAsync(), import('./wifiTransfer')]);
      const transfer = await startWifiTransfer(address, source.current, controller.signal, (update, ended) => {
        if (controller.signal.aborted && !ended) return;
        if (ended) stop();
        setMessage(update);
      });
      if (!controller.signal.aborted) setUrl(transfer.url);
    } catch (error) {
      if (!controller.signal.aborted) {
        setMessage(error?.message ?? 'No se pudo activar la transferencia Wi-Fi.');
        stop();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.group}>
      <Text style={styles.detail}>Abre el enlace en un ordenador conectado a la misma red Wi-Fi. Úsalo en una red de confianza y mantén la app abierta.</Text>
      {!!url && <Text selectable accessibilityLabel="Enlace de transferencia" style={styles.link}>{url}</Text>}
      <ToolButton label={selected ? 'Cambiar archivo para enviar' : 'Elegir archivo para enviar'} onPress={pick} disabled={busy || !!url} />
      {selected && <Text style={styles.detail}>{selected.name}</Text>}
      <ToolButton label={url ? 'Detener transferencia' : 'Activar enlace Wi-Fi'}
        onPress={url ? stop : start} disabled={busy} selected={!!url} />
      {!!message && <Text style={styles.detail} accessibilityLiveRegion="polite">{message}</Text>}
      <Text style={styles.detail}>Los archivos recibidos se guardan en la carpeta «Recibidos por Wi-Fi», dentro de Extracciones.</Text>
    </View>
  );
}

/** @param {{root: Directory}} props */
export function VaultFiles({ root }) {
  const styles = useToolStyles();
  const [parts, setParts] = useState(/** @type {string[]} */ ([]));
  const [opened, setOpened] = useState(/** @type {{name: string, uri: string, kind: string, text?: string, truncated?: boolean} | null} */ (null));
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const directory = new Directory(root, ...parts);
  let files = [];
  let listingError = '';
  try {
    files = directory.list().filter((file) => parts.length > 0 || !file.name.startsWith('.en-curso-'))
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    listingError = 'No se pudo leer la carpeta privada.';
  }

  /** @param {import('expo-file-system').File} file */
  async function open(file) {
    setMessage('');
    const kind = previewType(file.name);
    if (!kind) {
      setMessage('Este tipo de archivo queda guardado en la bóveda y no tiene vista previa.');
      return;
    }
    const result = { name: file.name, uri: file.uri, kind, text: undefined, truncated: false };
    if (kind === 'text') {
      setLoading(true);
      try {
        const size = file.size;
        const handle = file.open(FileMode.ReadOnly);
        try {
          const buffer = await handle.readBytes(Math.min(size, TEXT_PREVIEW_BYTES));
          result.text = new TextDecoder().decode(buffer);
          result.truncated = size > TEXT_PREVIEW_BYTES;
        } finally {
          handle.close();
        }
      } catch {
        if (mounted.current) setMessage('No se pudo leer el archivo de texto.');
        return;
      } finally {
        if (mounted.current) setLoading(false);
      }
    }
    if (mounted.current) setOpened(result);
  }

  return (
    <View style={styles.group}>
      {(opened || parts.length > 0) && <ToolButton label="Volver" disabled={loading} onPress={() => {
        setMessage('');
        if (opened) setOpened(null);
        else setParts(parts.slice(0, -1));
      }} />}
      {opened ? (
        <View style={styles.group}>
          <Text style={styles.label}>{opened.name}</Text>
          {opened.kind === 'image' && <Image source={{ uri: opened.uri }} cachePolicy="none" style={styles.media} contentFit="contain"
            accessibilityLabel={opened.name} onError={() => setMessage('No se pudo mostrar la imagen.')} />}
          {opened.kind === 'video' && <View style={styles.media}><VideoPreview uri={opened.uri} /></View>}
          {opened.kind === 'text' && <Text selectable style={styles.detail}>{opened.text}</Text>}
          {opened.truncated && <Text style={styles.detail}>Se muestra el primer MiB.</Text>}
        </View>
      ) : (
        <>
          {!files.length && <Text style={styles.detail}>{listingError || 'Esta carpeta está vacía.'}</Text>}
          {files.map((file) => (
            <ToolButton key={file.uri} disabled={loading}
              label={file instanceof Directory ? file.name : file.name + ' · ' + fileSize(file.size)}
              onPress={() => {
                if (file instanceof Directory) setParts([...parts, file.name]);
                else void open(file);
              }} />
          ))}
        </>
      )}
      {!!message && <Text style={styles.detail} accessibilityLiveRegion="polite">{message}</Text>}
    </View>
  );
}

function useToolStyles() {
  const { colors } = useAppTheme();
  return useMemo(() => StyleSheet.create({
    group: { gap: 10, marginVertical: 3 },
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
    button: {
      minHeight: 44, paddingHorizontal: 11, paddingVertical: 8, justifyContent: 'center',
      borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 13,
    },
    selected: { backgroundColor: colors.strong, borderColor: colors.strong },
    buttonLabel: { fontFamily: type.bold, color: colors.ink, fontSize: 13, textAlign: 'center' },
    selectedLabel: { color: colors.strongText },
    disabled: { opacity: 0.62 },
    label: { fontFamily: type.heavy, color: colors.ink },
    detail: { color: colors.muted, fontFamily: type.regular, fontSize: 14, lineHeight: 21 },
    fieldGroup: { gap: 6 },
    field: {
      minHeight: 47, borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 13,
      backgroundColor: colors.canvas, paddingHorizontal: 12, color: colors.ink, fontFamily: type.regular,
    },
    link: { fontFamily: type.heavy, color: colors.ink, lineHeight: 21, padding: 10, backgroundColor: colors.inset, borderRadius: 12 },
    media: { height: 270, width: '100%', backgroundColor: colors.media, borderRadius: 13, overflow: 'hidden' },
  }), [colors]);
}
