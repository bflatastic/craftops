import type { StateIcon } from '@craftops/design-tokens';
import { SymbolView, type AndroidSymbol, type SFSymbol } from 'expo-symbols';
import { useWindowDimensions } from 'react-native';

interface Glyph {
  ios: SFSymbol;
  android: AndroidSymbol;
}

/**
 * The one icon mapping: every `StateIcon` from the design tokens plus the few glyphs the app chrome needs.
 * SF Symbols on iOS, Material Symbols (bundled with expo-symbols) everywhere else.
 */
const SYMBOLS = {
  'circle-dashed': { ios: 'circle.dashed', android: 'pending' },
  'circle-dot': { ios: 'smallcircle.filled.circle', android: 'adjust' },
  circle: { ios: 'circle', android: 'radio_button_unchecked' },
  loader: { ios: 'circle.lefthalf.filled', android: 'clock_loader_40' },
  'flask-conical': { ios: 'flask', android: 'science' },
  'scan-eye': { ios: 'eye', android: 'visibility' },
  'pencil-line': { ios: 'pencil.line', android: 'edit' },
  'git-pull-request-draft': { ios: 'arrow.triangle.pull', android: 'call_split' },
  clock: { ios: 'clock', android: 'schedule' },
  'git-pull-request-arrow': { ios: 'arrow.triangle.merge', android: 'merge' },
  'message-square-warning': { ios: 'exclamationmark.bubble', android: 'feedback' },
  'circle-check': { ios: 'checkmark.circle', android: 'check_circle' },
  link: { ios: 'link', android: 'link' },
  lock: { ios: 'lock', android: 'lock' },
  pause: { ios: 'pause.circle', android: 'pause_circle' },
  hourglass: { ios: 'hourglass', android: 'hourglass_empty' },
  'octagon-alert': { ios: 'exclamationmark.octagon', android: 'report' },
  'circle-x': { ios: 'xmark.circle', android: 'cancel' },
  ban: { ios: 'nosign', android: 'block' },
  'copy-minus': { ios: 'rectangle.on.rectangle.slash', android: 'layers_clear' },
  archive: { ios: 'archivebox', android: 'archive' },
  'message-circle-question': { ios: 'questionmark.bubble', android: 'contact_support' },
  'circle-minus': { ios: 'minus.circle', android: 'do_not_disturb_on' },
  'chevron-right': { ios: 'chevron.right', android: 'chevron_right' },
  'chevron-down': { ios: 'chevron.down', android: 'expand_more' },
  repository: { ios: 'folder', android: 'folder' },
  external: { ios: 'arrow.up.right.square', android: 'open_in_new' },
  offline: { ios: 'wifi.slash', android: 'wifi_off' },
  info: { ios: 'info.circle', android: 'info' },
  warning: { ios: 'exclamationmark.triangle', android: 'warning' },
  agent: { ios: 'cpu', android: 'memory' },
  skipped: { ios: 'minus.circle', android: 'do_not_disturb_on' },
  attach: { ios: 'paperclip', android: 'attach_file' },
  photo: { ios: 'photo', android: 'image' },
  file: { ios: 'doc', android: 'description' },
  send: { ios: 'arrow.up', android: 'arrow_upward' },
  close: { ios: 'xmark', android: 'close' },
  check: { ios: 'checkmark', android: 'check' },
  chat: { ios: 'bubble.left', android: 'chat_bubble' },
} satisfies Record<StateIcon, Glyph> & Record<string, Glyph>;

export type IconName = keyof typeof SYMBOLS;

const BASE_SIZE = 18;
/** Icons grow with Dynamic Type, but not without limit: beyond this the label carries the meaning. */
const MAX_ICON_SCALE = 1.5;

export function Icon({ name, color, size = BASE_SIZE }: { name: IconName; color: string; size?: number }) {
  const { fontScale } = useWindowDimensions();
  const { ios, android } = SYMBOLS[name];
  // decorative: the adjacent text always says what the icon shows
  return <SymbolView name={{ ios, android, web: android }} size={Math.round(size * Math.min(fontScale, MAX_ICON_SCALE))} tintColor={color} importantForAccessibility="no" accessibilityElementsHidden />;
}
