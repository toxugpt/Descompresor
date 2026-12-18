import Ionicons from '@expo/vector-icons/Ionicons';
import { Image } from 'expo-image';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { type, useAppTheme } from './Appearance';
import catLight from './assets/cat-light.webp';
import catDark from './assets/cat-dark.webp';

/** @typedef {import('react').ComponentProps<typeof Ionicons>['name']} IconName */

export const TABS = /** @type {const} */ ([
  { id: 'home', title: 'Inicio', icon: 'home-outline' },
  { id: 'files', title: 'Archivos', icon: 'folder-outline' },
  { id: 'activity', title: 'Actividad', icon: 'time-outline' },
  { id: 'settings', title: 'Ajustes', icon: 'sunny-outline' },
]);

/** @typedef {typeof TABS[number]['id']} Tab */

/** @param {{title: string, onBack?: () => void, disabled?: boolean}} props */
export function ScreenHeader({ title, onBack, disabled }) {
  const { colors, name, toggle } = useAppTheme();
  const styles = useStyles();
  return (
    <View style={styles.header}>
      {onBack ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Volver a Inicio" onPress={onBack} disabled={disabled}
          style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}>
          <Ionicons name="chevron-back" size={23} color={colors.ink} importantForAccessibility="no" />
        </Pressable>
      ) : (
        <View style={styles.headerButton} aria-hidden>
          <Ionicons name="folder-outline" size={22} color={colors.ink} />
        </View>
      )}
      <Text accessibilityRole="header" style={styles.screenTitle}>{title}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={name === 'dark' ? 'Activar tema claro' : 'Activar tema oscuro'}
        onPress={toggle} style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}>
        <Ionicons name={name === 'dark' ? 'moon-outline' : 'sunny-outline'} size={21} color={colors.ink} importantForAccessibility="no" />
      </Pressable>
    </View>
  );
}

/** @param {{home?: boolean, icon?: IconName}} props */
export function CatIllustration({ home, icon }) {
  const { name, colors } = useAppTheme();
  const styles = useStyles();
  return (
    <View style={[styles.illustration, home && styles.homeIllustration]} aria-hidden pointerEvents="none">
      <View>
        <Image key={name} source={name === 'dark' ? catDark : catLight} style={styles.cat} contentFit="contain" accessible={false} />
        {icon && <View style={styles.catBadge}><Ionicons name={icon} size={19} color={colors.ink} /></View>}
      </View>
    </View>
  );
}

/** @param {{tiles: {key: string, title: string, icon: IconName}[], onSelect: (key: string) => void, disabled: boolean}} props */
export function WorkspaceTiles({ tiles, onSelect, disabled }) {
  const { colors } = useAppTheme();
  const styles = useStyles();
  const { width, fontScale } = useWindowDimensions();
  const columns = width < 345 || fontScale >= 1.35 ? 2 : 3;
  const rows = [];
  for (let index = 0; index < tiles.length; index += columns) rows.push(tiles.slice(index, index + columns));

  return (
    <View style={styles.tiles}>
      {rows.map((row) => (
        <View style={styles.tileRow} key={row[0].key}>
          {row.map(({ key, title, icon }) => (
            <Pressable accessibilityRole="button" key={key} disabled={disabled} onPress={() => onSelect(key)}
              style={({ pressed }) => [styles.tile, (pressed || disabled) && styles.pressed]}>
              <View style={styles.tileIcon} aria-hidden>
                <Ionicons name={icon} size={20} color={colors.ink} />
              </View>
              <Text style={styles.tileText}>{title}</Text>
            </Pressable>
          ))}
        </View>
      ))}
    </View>
  );
}

/** @param {{selected: Tab, onSelect: (tab: Tab) => void, disabled: boolean}} props */
export function WorkspaceFooter({ selected, onSelect, disabled }) {
  const { colors } = useAppTheme();
  const styles = useStyles();
  return (
    <View style={styles.navBar} accessibilityRole="tablist">
      {TABS.map(({ id, title, icon }) => (
        <Pressable key={id} accessibilityRole="tab" accessibilityLabel={title} accessibilityState={{ selected: id === selected, disabled }}
          disabled={disabled} onPress={() => onSelect(id)}
          style={({ pressed }) => [styles.navItem, id === selected && styles.navSelected, pressed && styles.pressed]}>
          <Ionicons name={icon} size={19} color={colors.ink} importantForAccessibility="no" />
          <Text style={styles.navLabel}>{title}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** @param {{title: string, detail?: string, icon: IconName, onPress?: () => void, disabled?: boolean}} props */
export function FileRow({ title, detail, icon, onPress, disabled }) {
  const { colors } = useAppTheme();
  const styles = useStyles();
  const content = (
    <>
      <View style={styles.rowIcon} aria-hidden>
        <Ionicons name={icon} size={20} color={colors.ink} />
      </View>
      <View style={styles.rowCopy}>
        <Text style={styles.rowTitle}>{title}</Text>
        {!!detail && <Text style={styles.rowDetail}>{detail}</Text>}
      </View>
      {onPress && <Ionicons name="ellipsis-horizontal" size={17} color={colors.ink} importantForAccessibility="no" />}
    </>
  );

  return onPress ? (
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
      {content}
    </Pressable>
  ) : (
    <View style={styles.row}>{content}</View>
  );
}

function useStyles() {
  const { colors } = useAppTheme();
  return useMemo(() => StyleSheet.create({
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 7, minHeight: 44 },
    headerButton: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
    screenTitle: { flex: 1, color: colors.ink, fontSize: 20, fontFamily: type.heavy, textAlign: 'center' },
    pressed: { opacity: 0.62 },
    illustration: { height: 153, justifyContent: 'center', alignItems: 'center' },
    homeIllustration: { height: 180, paddingBottom: 10 },
    cat: { width: 202, height: 139 },
    catBadge: {
      position: 'absolute', right: 3, bottom: 3, width: 34, height: 34, borderRadius: 12,
      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, justifyContent: 'center', alignItems: 'center',
    },
    tiles: { gap: 9 },
    tileRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
    tile: {
      flex: 1, minHeight: 77, paddingHorizontal: 5, paddingVertical: 8, gap: 6, alignItems: 'center', justifyContent: 'center',
      borderWidth: 1, borderColor: colors.border, borderRadius: 13, backgroundColor: colors.surface,
    },
    tileIcon: { width: 30, height: 30, borderRadius: 10, backgroundColor: colors.inset, justifyContent: 'center', alignItems: 'center' },
    tileText: { color: colors.ink, fontFamily: type.bold, textAlign: 'center', fontSize: 12, lineHeight: 15 },
    navBar: {
      flexDirection: 'row', padding: 3, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, borderRadius: 15,
    },
    navItem: { flex: 1, minHeight: 48, borderRadius: 11, gap: 4, padding: 3, justifyContent: 'center', alignItems: 'center' },
    navSelected: { backgroundColor: colors.inset },
    navLabel: { color: colors.ink, fontSize: 10, fontFamily: type.bold, textAlign: 'center' },
    row: {
      minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: colors.surface,
      borderWidth: 1, borderColor: colors.border, borderRadius: 13, paddingHorizontal: 9, paddingVertical: 7,
    },
    rowIcon: { width: 34, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.inset },
    rowCopy: { flex: 1, gap: 2 },
    rowTitle: { color: colors.ink, fontFamily: type.bold, fontSize: 14 },
    rowDetail: { color: colors.muted, fontFamily: type.regular, fontSize: 12, lineHeight: 16 },
  }), [colors]);
}
