import { useRef, useState } from 'react';
import { useEvent } from 'expo';
import { Image } from 'expo-image';
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { VideoView, useVideoPlayer } from 'expo-video';
import { inspectSelectedArchive, prepareEntryPreview } from './archiveStorage';
import utils from './extractionUtils';
import { passwordChallenge } from './zipArchives';

const { getArchiveExtension, TEXT_PREVIEW_BYTES } = utils;
const MIB = 1024 ** 2;

/** @param {string} name */
export function previewType(name) {
  const extension = getArchiveExtension(name);
  if (/^(jpe?g|png|gif|webp|bmp|heic|heif)$/.test(extension)) return 'image';
  if (/^(mp4|mov|m4v|webm|mkv|3gp)$/.test(extension)) return 'video';
  if (/^(txt|md|log|csv|tsv|json|xml|ya?ml|html?|ini|toml|srt|vtt|js|ts|css|py|sql|sh)$/.test(extension)) {
    return 'text';
  }
  return null;
}

/** @param {number} size */
export function fileSize(size) {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GiB`;
  if (size >= MIB) return `${(size / MIB).toFixed(1)} MiB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${size} B`;
}

/** @param {{uri: string}} props */
export function VideoPreview({ uri }) {
  const player = useVideoPlayer({ uri });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  if (status === 'error') return <Text style={styles.error}>Este dispositivo no pudo reproducir el vídeo.</Text>;
  return <VideoView style={styles.media} player={player} nativeControls contentFit="contain" />;
}

/** @typedef {import('./zipArchives').ArchiveEntry} ArchiveEntry */
/** @typedef {{entry: ArchiveEntry, kind?: string, uri?: string, text?: string, truncated?: boolean}} Preview */

/** @param {{asset: import('./previewSource').PreviewSource, format: 'zip'|'rar', onClose: () => void}} props */
export default function ArchivePreview({ asset, format, onClose }) {
  const [entries, setEntries] = useState(/** @type {ArchiveEntry[]|null} */ (null));
  const [preview, setPreview] = useState(/** @type {Preview|null} */ (null));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [challenge, setChallenge] = useState(/** @type {{entry: ArchiveEntry|null, incorrect: boolean}|null} */ (null));
  const [passwordInput, setPasswordInput] = useState('');
  const [query, setQuery] = useState('');
  const password = useRef('');
  const opened = useRef(false);
  const closing = useRef(false);
  const active = useRef(/** @type {AbortController|null} */ (null));
  const pending = useRef(/** @type {Promise<void>|null} */ (null));
  const dispose = useRef(/** @type {(() => void)|null} */ (null));

  function releasePreview() {
    dispose.current?.();
    dispose.current = null;
  }

  /** @param {ArchiveEntry|null} entry @param {string} candidate */
  function open(entry, candidate) {
    if (active.current || closing.current) return;
    if (entry?.directory) return;
    const type = entry && previewType(entry.name);
    releasePreview();
    setError('');
    setChallenge(null);
    setPasswordInput('');
    if (entry && !type) {
      setPreview({ entry });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    pending.current = (async () => {
      try {
        if (entry && type) {
          const prepared = await prepareEntryPreview(asset, format, entry, controller.signal, candidate,
            type === 'text' ? TEXT_PREVIEW_BYTES : 0);
          dispose.current = prepared.dispose;
          const text = type === 'text' ? await prepared.file.text() : undefined;
          controller.signal.throwIfAborted();
          setPreview({ entry, kind: type, uri: prepared.file.uri, text, truncated: prepared.truncated });
        } else {
          const index = await inspectSelectedArchive(asset, format, controller.signal, candidate);
          controller.signal.throwIfAborted();
          setEntries(index);
        }
        password.current = candidate;
      } catch (failure) {
        releasePreview();
        if (controller.signal.aborted) return;
        const challenge = passwordChallenge(failure);
        if (challenge) {
          setChallenge({ entry, incorrect: challenge === 'incorrect' });
        } else {
          setError(failure instanceof Error ? failure.message : 'No se pudo abrir el archivo.');
        }
      } finally {
        active.current = null;
        if (!closing.current) setLoading(false);
      }
    })();
  }

  async function close() {
    if (closing.current) return;
    closing.current = true;
    active.current?.abort();
    await pending.current;
    releasePreview();
    await asset.release().catch(() => undefined);
    password.current = '';
    onClose();
  }

  function goBack() {
    setPreview(null);
    setChallenge(null);
    setPasswordInput('');
    setError('');
    releasePreview();
  }

  const match = query.trim().toLowerCase();
  const shown = entries?.filter(({ name }) => name.toLowerCase().includes(match)) ?? [];
  const heading = preview?.entry.name ?? asset.name;

  return (
    <Modal
      visible
      animationType="none"
      onShow={() => {
        if (!opened.current) {
          opened.current = true;
          open(null, '');
        }
      }}
      onRequestClose={() => {
        if (preview || (challenge && entries)) goBack();
        else void close();
      }}
    >
      <SafeAreaView style={styles.surface}>
        <KeyboardAvoidingView style={styles.surface} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.toolbar}>
            {preview || (challenge && entries) ? (
              <Pressable onPress={goBack} accessibilityRole="button" style={styles.toolbarButton}>
                <Text style={styles.action}>Volver</Text>
              </Pressable>
            ) : null}
            <Text numberOfLines={1} accessibilityRole="header" style={styles.title}>{heading}</Text>
            <Pressable onPress={close} accessibilityRole="button" style={styles.toolbarButton}>
              <Text style={styles.action}>Cerrar</Text>
            </Pressable>
          </View>
          {loading && (
            <View style={styles.notice}>
              <ActivityIndicator color="#000" accessibilityLabel="Leyendo archivo" />
              <Text style={styles.detail}>Leyendo el comprimido…</Text>
            </View>
          )}
          {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
          {challenge && (
            <View style={styles.notice}>
              <Text style={styles.detail}>
                {challenge.incorrect ? 'La contraseña no abrió este archivo. Inténtalo de nuevo.' : 'Introduce la contraseña del comprimido.'}
              </Text>
              <TextInput
                accessibilityLabel="Contraseña del comprimido"
                autoFocus secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off"
                textContentType="none" maxLength={127} returnKeyType="go" value={passwordInput}
                onChangeText={setPasswordInput}
                onSubmitEditing={() => passwordInput && open(challenge.entry, passwordInput)}
                style={styles.field}
              />
              <Pressable accessibilityRole="button" disabled={!passwordInput}
                onPress={() => open(challenge.entry, passwordInput)}
                style={[styles.button, !passwordInput && styles.disabled]}>
                <Text style={styles.buttonText}>Abrir</Text>
              </Pressable>
            </View>
          )}
          {preview?.kind === 'image' && (
            <Image source={{ uri: preview.uri }} style={styles.media} contentFit="contain" allowDownscaling cachePolicy="none" accessibilityLabel={preview.entry.name}
              onError={() => setError('Este dispositivo no pudo mostrar la imagen.')} />
          )}
          {preview?.kind === 'video' && <VideoPreview uri={preview.uri} />}
          {preview?.kind === 'text' && (
            <ScrollView contentContainerStyle={styles.notice}>
              {preview.truncated && <Text style={styles.detail}>Vista parcial · primer MiB del archivo.</Text>}
              <Text selectable style={styles.textPreview}>{preview.text || 'Archivo de texto vacío.'}</Text>
            </ScrollView>
          )}
          {preview && !preview.kind && (
            <View style={styles.notice}>
              <Text style={styles.detail}>{fileSize(preview.entry.size)}</Text>
              <Text style={styles.detail}>Este formato no tiene vista previa integrada.</Text>
            </View>
          )}
          {!preview && !challenge && entries && (
            <>
              <TextInput
                accessibilityLabel="Buscar dentro del comprimido" placeholder="Buscar por nombre"
                placeholderTextColor="#666" value={query} onChangeText={setQuery} autoCorrect={false}
                style={[styles.field, styles.search]}
              />
              <FlatList
                data={shown}
                keyExtractor={(item) => String(item.id)}
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={<Text style={styles.notice}>{match ? 'Sin coincidencias.' : 'El comprimido está vacío.'}</Text>}
                renderItem={({ item }) => {
                  const content = (
                    <>
                      <Text style={styles.entry}>{item.name}</Text>
                      <Text style={styles.detail}>{item.directory ? 'Carpeta' : fileSize(item.size)}</Text>
                    </>
                  );
                  return item.directory
                    ? <View style={styles.row}>{content}</View>
                    : <Pressable style={styles.row} accessibilityRole="button" disabled={loading}
                        onPress={() => open(item, password.current)}>{content}</Pressable>;
                }}
              />
            </>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  surface: { flex: 1, backgroundColor: '#fff' },
  toolbar: { minHeight: 56, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12, borderBottomWidth: 1, borderColor: '#ddd' },
  toolbarButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  title: { flex: 1, fontSize: 17, fontWeight: '700', color: '#000' },
  action: { fontWeight: '700', color: '#111' },
  notice: { padding: 20, gap: 12 },
  error: { padding: 16, color: '#9b1c1c' },
  field: { minHeight: 46, borderWidth: 1, borderColor: '#777', borderRadius: 8, paddingHorizontal: 12, fontSize: 16, color: '#000' },
  search: { margin: 16 },
  button: { minHeight: 46, backgroundColor: '#000', borderRadius: 8, justifyContent: 'center', alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '700' },
  disabled: { opacity: 0.6 },
  row: { paddingHorizontal: 20, paddingVertical: 12, borderBottomWidth: 1, borderColor: '#eee' },
  entry: { fontWeight: '600', color: '#111' },
  detail: { color: '#555', marginTop: 4 },
  textPreview: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', color: '#111', lineHeight: 21 },
  media: { flex: 1, width: '100%', backgroundColor: '#111' },
});
