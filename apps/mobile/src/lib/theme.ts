import { fontSize, fontWeight, themes, type ThemeColors, type Tone } from '@craftops/design-tokens';
import { DarkTheme, DefaultTheme, type Theme } from 'expo-router';
import { Platform, useColorScheme, type TextStyle } from 'react-native';

/** Light or dark tokens, following the system setting. */
export function useColors(): ThemeColors {
  return themes[useColorScheme() === 'dark' ? 'dark' : 'light'];
}

export const toneColor = (c: ThemeColors, tone: Tone) => (tone === 'neutral' ? c.textMuted : c[tone]);

/** Mobile type roles. Sizes are the starting point; every Text scales with Dynamic Type. */
export const type = {
  title: { fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  body: { fontSize: fontSize.lg },
  secondary: { fontSize: fontSize.md },
  caption: { fontSize: fontSize.base },
  mono: { fontSize: fontSize.md, fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
} satisfies Record<string, TextStyle>;

/** Native headers, tab bar and screen backgrounds take their colors from here. */
export function navigationTheme(c: ThemeColors, dark: boolean): Theme {
  const base = dark ? DarkTheme : DefaultTheme;
  return { ...base, colors: { ...base.colors, primary: c.accentText, background: c.bg, card: c.bg, text: c.text, border: c.border, notification: c.danger } };
}
