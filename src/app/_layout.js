import { Stack } from 'expo-router';
import { useFonts } from 'expo-font';
import { Manrope_400Regular } from '@expo-google-fonts/manrope/400Regular';
import { Manrope_700Bold } from '@expo-google-fonts/manrope/700Bold';
import { Manrope_800ExtraBold } from '@expo-google-fonts/manrope/800ExtraBold';
import { AppThemeProvider, useAppTheme } from '../../Appearance';

export default function Layout() {
  const [ready, error] = useFonts({ Manrope_400Regular, Manrope_700Bold, Manrope_800ExtraBold });
  if (!ready && !error) return null;
  return <AppThemeProvider><ThemedStack /></AppThemeProvider>;
}

function ThemedStack() {
  const { colors } = useAppTheme();
  return <Stack id="zipcat" screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.canvas } }} />;
}
