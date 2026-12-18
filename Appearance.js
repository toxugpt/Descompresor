import { createContext, useContext, useEffect, useState } from 'react';
import { Appearance, Platform, useColorScheme } from 'react-native';
import { File, Paths } from 'expo-file-system';

export const type = {
  regular: 'Manrope_400Regular',
  bold: 'Manrope_700Bold',
  heavy: 'Manrope_800ExtraBold',
};

const palettes = {
  light: {
    canvas: '#f5f8fc', surface: '#ffffff', ink: '#202436', muted: '#4e6078',
    border: '#aec2dc', inputBorder: '#879bb7', inset: '#dcebf6',
    accent: '#dcebf6', accentText: '#202436', accentBorder: '#879bb7',
    strong: '#202436', strongText: '#ffffff',
    success: '#245b46', error: '#9b2c47', overlay: '#20243677', media: '#151923',
  },
  dark: {
    canvas: '#191d2b', surface: '#252d40', ink: '#f1f6fc', muted: '#b8c8db',
    border: '#536782', inputBorder: '#7187a4', inset: '#35465e',
    accent: '#bdd8ec', accentText: '#202436', accentBorder: '#a4c4df',
    strong: '#bdd8ec', strongText: '#202436',
    success: '#a3d8bb', error: '#ffacbd', overlay: '#090c14bb', media: '#10141e',
  },
};

/** @typedef {keyof typeof palettes} ThemeName */
/** @typedef {ThemeName | 'system'} ThemePreference */
/** @typedef {typeof palettes.light} ThemeColors */

const PREF_KEY = '.zipcat-appearance';
const ThemeContext = createContext(/** @type {{
  name: ThemeName,
  preference: ThemePreference,
  colors: ThemeColors,
  change: (choice: ThemePreference) => void,
  toggle: () => void
}} */ ({
  name: 'light', preference: 'system', colors: palettes.light, change: () => {}, toggle: () => {},
}));

/** @returns {ThemePreference} */
function readPreference() {
  try {
    let value;
    if (Platform.OS === 'web') {
      value = globalThis.localStorage?.getItem(PREF_KEY);
    } else {
      const file = new File(Paths.document, PREF_KEY);
      value = file.exists ? file.textSync() : undefined;
    }
    if (value === 'light' || value === 'dark') return value;
  } catch {
    // Appearance can still follow the device when storage is unavailable.
  }
  return 'system';
}

/** @param {{children: import('react').ReactNode}} props */
export function AppThemeProvider({ children }) {
  const system = useColorScheme();
  const [preference, setPreference] = useState(readPreference);
  const name = preference === 'system' ? (system === 'dark' ? 'dark' : 'light') : preference;

  useEffect(() => {
    if (Platform.OS !== 'web') Appearance.setColorScheme(preference === 'system' ? 'unspecified' : preference);
  }, [preference]);

  /** @param {ThemePreference} choice */
  function change(choice) {
    setPreference(choice);
    try {
      if (Platform.OS === 'web') {
        globalThis.localStorage?.setItem(PREF_KEY, choice);
      } else {
        const file = new File(Paths.document, PREF_KEY);
        if (!file.exists) file.create();
        file.writeSync(choice);
      }
    } catch {
      // The selected theme remains active for this session.
    }
  }

  return (
    <ThemeContext.Provider value={{
      name, preference, colors: palettes[name], change, toggle: () => change(name === 'dark' ? 'light' : 'dark'),
    }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useAppTheme() {
  return useContext(ThemeContext);
}
