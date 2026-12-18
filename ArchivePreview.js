import Ionicons from '@expo/vector-icons/Ionicons';
import { useMemo, useRef, useState } from 'react';
import { useEvent } from 'expo';
import { Image } from 'expo-image';
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { VideoView, useVideoPlayer } from 'expo-video';
import { inspectSelectedArchive, prepareEntryPreview } from './archiveStorage';
import utils from './extractionUtils';
import { passwordChallenge } from './zipArchives';
import { type, useAppTheme } from './Appearance';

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
  const { colors } = useAppTheme();
  const player = useVideoPlayer({ uri });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  if (status === 'error') return <Text style={{ color: colors.error, padding: 16 }}>Este dispositivo no pudo reproducir el vídeo.</Text>;
  return <VideoView style={{ flex: 1, width: '100%', backgroundColor: colors.media }} player={player} nativeControls contentFit="contain" />;
}

/** @typedef {import('./zipArchives').ArchiveEntry} ArchiveEntry */
/** @typedef {{entry: ArchiveEntry, kind?: string, uri?: string, text?: string, truncated?: boolean}} Preview */

/** @param {{asset: import('./previewSource').PreviewSource, format: 'zip'|'rar', onClose: () => void}} props */
export default function ArchivePreview({ asset, format, onClose }) {
  const { colors, name } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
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
              <Pressable onPress={goBack} accessibilityLabel="Volver" accessibilityRole="button" style={styles.toolbarButton}>
                <Ionicons name="chevron-back" size={23} color={colors.ink} importantForAccessibility="no" />
              </Pressable>
            ) : null}
            <Text numberOfLines={1} accessibilityRole="header" style={styles.title}>{heading}</Text>
            <Pressable onPress={close} accessibilityLabel="Cerrar vista previa" accessibilityRole="button" style={styles.toolbarButton}>
              <Ionicons name="close" size={23} color={colors.ink} importantForAccessibility="no" />
            </Pressable>
          </View>
          {loading && (
            <View style={styles.notice}>
              <ActivityIndicator color={colors.ink} accessibilityLabel="Leyendo archivo" />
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
                textContentType="none" maxLength={127} returnKeyType="go" value={passwordInput} keyboardAppearance={name}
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
              <View style={styles.search}>
                <Ionicons name="search-outline" size={20} color={colors.muted} importantForAccessibility="no" />
                <TextInput
                  accessibilityLabel="Buscar dentro del comprimido" placeholder="Buscar por nombre"
                  placeholderTextColor={colors.muted} value={query} onChangeText={setQuery} autoCorrect={false}
                  clearButtonMode="while-editing" keyboardAppearance={name} style={styles.searchInput}
                />
              </View>
              <FlatList
                data={shown}
                keyExtractor={(item) => String(item.id)}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.list}
                ListEmptyComponent={<Text style={styles.empty}>{match ? 'Sin coincidencias.' : 'El comprimido está vacío.'}</Text>}
                renderItem={({ item }) => {
                  const type = previewType(item.name);
                  const icon = item.directory ? 'folder-outline'
                    : type === 'image' ? 'image-outline' : type === 'video' ? 'film-outline' : 'document-text-outline';
                  const content = (
                    <>
                      <View style={styles.entryIcon} aria-hidden>
                        <Ionicons name={icon} size={19} color={colors.ink} />
                      </View>
                      <View style={styles.entryCopy}>
                        <Text style={styles.entry}>{item.name}</Text>
                        <Text style={styles.detail}>{item.directory ? 'Carpeta' : fileSize(item.size)}</Text>
                      </View>
                      {!item.directory && <Ionicons name="chevron-forward" size={17} color={colors.muted} importantForAccessibility="no" />}
                    </>
                  );
                  return item.directory
                    ? <View style={styles.row}>{content}</View>
                    : <Pressable style={({ pressed }) => [styles.row, pressed && styles.disabled]} accessibilityRole="button" disabled={loading}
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

/** @param {import('./Appearance').ThemeColors} colors */
function createStyles(colors) {
  return StyleSheet.create({
    surface: { flex: 1, backgroundColor: colors.canvas },
    toolbar: {
      minHeight: 62, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8,
      gap: 10, backgroundColor: colors.surface, borderBottomWidth: 1, borderColor: colors.border,
    },
    toolbarButton: {
      width: 44, height: 44, borderRadius: 16, backgroundColor: colors.inset, justifyContent: 'center', alignItems: 'center',
    },
    title: { flex: 1, fontSize: 17, fontFamily: type.heavy, color: colors.ink, letterSpacing: -0.3 },
    notice: { padding: 19, gap: 12 },
    error: { padding: 16, color: colors.error, backgroundColor: colors.inset },
    field: {
      minHeight: 48, borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 13,
      backgroundColor: colors.surface, paddingHorizontal: 12, fontSize: 16, color: colors.ink, fontFamily: type.regular,
    },
    search: {
      flexDirection: 'row', alignItems: 'center', gap: 8, margin: 16, paddingHorizontal: 12,
      borderRadius: 15, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.inputBorder,
    },
    searchInput: { flex: 1, minHeight: 45, paddingVertical: 6, color: colors.ink, fontSize: 15, fontFamily: type.regular },
    button: { minHeight: 46, backgroundColor: colors.accent, borderRadius: 14, justifyContent: 'center', alignItems: 'center' },
    buttonText: { color: colors.accentText, fontFamily: type.heavy },
    disabled: { opacity: 0.63 },
    list: { paddingHorizontal: 16, paddingBottom: 16, gap: 7 },
    row: {
      flexDirection: 'row', alignItems: 'center', gap: 11, minHeight: 58, padding: 8, borderRadius: 15,
      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
    },
    entryIcon: { width: 36, height: 36, borderRadius: 13, backgroundColor: colors.inset, justifyContent: 'center', alignItems: 'center' },
    entryCopy: { flex: 1, gap: 2 },
    entry: { fontFamily: type.heavy, color: colors.ink, fontSize: 14 },
    detail: { color: colors.muted, fontFamily: type.regular, fontSize: 13, lineHeight: 18 },
    empty: { padding: 12, color: colors.muted },
    textPreview: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', color: colors.ink, lineHeight: 21 },
    media: { flex: 1, width: '100%', backgroundColor: colors.media },
  });
}
