import type { TaskState } from '@craftops/contracts';
import { STATE_META, fontWeight, layout, radius, space, type ThemeColors, type Tone } from '@craftops/design-tokens';
import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type PressableProps, type StyleProp, type TextInputProps, type TextProps, type ViewStyle } from 'react-native';

import { toneColor, type, useColors } from '@/lib/theme';

import { Icon, type IconName } from './Icon';

/** Themed text. Font scaling is left on everywhere; nothing here sets a fixed height. */
export function T({ variant = 'body', color = 'text', weight, style, ...rest }: TextProps & { variant?: keyof typeof type; color?: keyof ThemeColors; weight?: keyof typeof fontWeight }) {
  const c = useColors();
  return <Text {...rest} style={[type[variant], { color: c[color] }, weight && { fontWeight: fontWeight[weight] }, style]} />;
}

export function SectionHeader({ title, detail }: { title: string; detail?: string }) {
  return (
    <View style={styles.sectionHeader}>
      <T variant="caption" color="textMuted" weight="semibold" accessibilityRole="header">
        {title}
      </T>
      {detail ? (
        <T variant="caption" color="textMuted">
          {detail}
        </T>
      ) : null}
    </View>
  );
}

/** A list row with a hairline below it. Pressable (and announced as a button) only when it has an `onPress`. */
export function Row({ children, style, ...rest }: Omit<PressableProps, 'style' | 'children'> & { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  const base = [styles.row, { borderBottomColor: c.border }, style];
  if (!rest.onPress) return <View {...rest} style={base}>{children}</View>;
  return (
    <Pressable accessibilityRole="button" android_ripple={{ color: c.surfaceActive }} {...rest} style={({ pressed }) => [base, pressed && { backgroundColor: c.surfaceRaised }]}>
      {children}
    </Pressable>
  );
}

/** Label on the left, value on the right; the value drops to its own line when the two do not fit. */
export function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <Row accessible accessibilityLabel={`${label}: ${value}`}>
      <T color="textMuted">{label}</T>
      <T variant={mono ? 'mono' : 'body'} style={styles.fieldValue}>
        {value}
      </T>
    </Row>
  );
}

export function Button({
  label,
  onPress,
  variant = 'secondary',
  pending = false,
  disabled = false,
  hint,
  style,
}: {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger';
  /** waiting for the server: shows progress and ignores presses */
  pending?: boolean;
  disabled?: boolean;
  hint?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useColors();
  const inactive = disabled || pending;
  const foreground = variant === 'primary' ? c.onAccent : variant === 'danger' ? c.danger : c.text;
  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled: inactive, busy: pending }}
      style={({ pressed }) => [styles.button, variant === 'primary' ? { backgroundColor: c.accent } : [styles.outlined, { backgroundColor: c.surfaceRaised, borderColor: c.borderStrong }], inactive ? styles.inactive : pressed && styles.pressed, style]}
    >
      {pending ? <ActivityIndicator size="small" color={foreground} /> : null}
      <T weight="semibold" style={[styles.center, { color: foreground }]}>
        {label}
      </T>
    </Pressable>
  );
}

/** A text field whose label is always visible; help and validation text sit under the field. */
export function Input({ label, helper, error, mono, style, ...rest }: TextInputProps & { label: string; helper?: string; error?: string | null; mono?: boolean }) {
  const c = useColors();
  return (
    <View style={styles.input}>
      <T variant="secondary" weight="medium">
        {label}
      </T>
      <TextInput
        accessibilityLabel={label}
        accessibilityHint={helper}
        placeholderTextColor={c.textFaint}
        selectionColor={c.accent}
        {...rest}
        style={[mono ? type.mono : type.body, styles.inputField, { color: c.text, backgroundColor: c.surfaceRaised, borderColor: error ? c.danger : c.borderStrong }, style]}
      />
      {error ? (
        <Note tone="danger" icon="warning">
          {error}
        </Note>
      ) : helper ? (
        <T variant="secondary" color="textMuted">
          {helper}
        </T>
      ) : null}
    </View>
  );
}

/** An inline explanation: why something is disabled, stale or failed. Errors are announced. */
export function Note({ children, tone = 'neutral', icon = 'info', style }: { children: string; tone?: Tone; icon?: IconName; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  const alert = tone === 'danger';
  return (
    <View style={[styles.note, style]} accessible accessibilityRole={alert ? 'alert' : 'text'} accessibilityLiveRegion={alert ? 'polite' : 'none'}>
      <Icon name={icon} color={toneColor(c, tone)} size={16} />
      <T variant="secondary" color="textMuted" style={styles.fill}>
        {children}
      </T>
    </View>
  );
}

/** Status as icon + label, never color alone. */
export function StatusBadge({ state }: { state: TaskState }) {
  const c = useColors();
  const meta = STATE_META[state];
  return (
    <View style={styles.badge}>
      <Icon name={meta.icon} color={toneColor(c, meta.tone)} />
      <T variant="secondary" color="textMuted" style={styles.shrink}>
        {meta.label}
      </T>
    </View>
  );
}

export interface ChipOption<V> {
  id: V;
  label: string;
  count?: number;
}

/** Single-choice filter that scrolls sideways, so it never wraps or clips at large text sizes. */
export function Chips<V extends string | number>({ label, options, value, onChange, disabled = false }: { label: string; options: readonly ChipOption<V>[]; value: V; onChange: (id: V) => void; disabled?: boolean }) {
  const c = useColors();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.chips} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id}
            onPress={() => onChange(option.id)}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled }}
            accessibilityLabel={option.count === undefined ? option.label : `${option.label}, ${option.count}`}
            style={[styles.chipTarget, disabled && styles.inactive]}
          >
            <View style={[styles.chip, { backgroundColor: selected ? c.accentSubtle : c.surfaceRaised }]}>
              <T variant="secondary" color={selected ? 'accent' : 'textMuted'} weight={selected ? 'semibold' : 'regular'}>
                {option.label}
              </T>
              {option.count === undefined ? null : (
                <T variant="secondary" color={selected ? 'accent' : 'textFaint'} style={styles.tabular}>
                  {option.count}
                </T>
              )}
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];

/**
 * What a list shows when it has no rows: skeleton rows before the first sync, the real error with Retry when
 * the server cannot be reached, otherwise the caller's one-line explanation and its one action.
 */
export function ListPlaceholder({ phase, error, onRetry, title, actionLabel, onAction }: { phase: 'ready' | 'loading' | 'error'; error?: string | null; onRetry?: () => void; title: string; actionLabel?: string; onAction?: () => void }) {
  const c = useColors();
  if (phase === 'loading') {
    return (
      <View accessible accessibilityRole="progressbar" accessibilityLabel="Loading">
        {SKELETON_ROWS.map((row) => (
          <Row key={row}>
            <View style={[styles.skeleton, styles.skeletonWide, { backgroundColor: c.surfaceRaised }]} />
            <View style={[styles.skeleton, styles.skeletonNarrow, { backgroundColor: c.surfaceRaised }]} />
          </Row>
        ))}
      </View>
    );
  }
  const failed = phase === 'error';
  const label = failed ? 'Retry' : actionLabel;
  const action = failed ? onRetry : onAction;
  return (
    <View style={styles.placeholder}>
      {failed ? (
        <Note tone="danger" icon="warning">
          {error ?? 'The server could not be reached.'}
        </Note>
      ) : (
        <T variant="secondary" color="textMuted">
          {title}
        </T>
      )}
      {label && action ? <Button label={label} onPress={action} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  center: { textAlign: 'center' },
  tabular: { fontVariant: ['tabular-nums'] },
  sectionHeader: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: space[5], paddingHorizontal: space[6], paddingTop: space[8], paddingBottom: space[4] },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space[5], rowGap: space[2], minHeight: layout.touchTarget, paddingHorizontal: space[6], paddingVertical: space[5], borderBottomWidth: StyleSheet.hairlineWidth },
  fieldValue: { flexGrow: 1, flexShrink: 1, textAlign: 'right' },
  button: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space[4], minHeight: layout.touchTarget, paddingHorizontal: space[6], paddingVertical: space[4], borderRadius: radius.md },
  outlined: { borderWidth: StyleSheet.hairlineWidth },
  pressed: { opacity: 0.7 },
  inactive: { opacity: 0.45 },
  input: { gap: space[3] },
  inputField: { minHeight: layout.touchTarget, paddingHorizontal: space[5], paddingVertical: space[4], borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: space[4] },
  badge: { flexDirection: 'row', alignItems: 'center', gap: space[3], flexShrink: 1 },
  chips: { paddingHorizontal: space[5], gap: space[2] },
  chipTarget: { minHeight: layout.touchTarget, justifyContent: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: space[3], paddingHorizontal: space[5], paddingVertical: space[3], borderRadius: radius.full },
  skeleton: { height: space[5], borderRadius: radius.sm },
  skeletonWide: { flexBasis: '100%', maxWidth: '70%' },
  skeletonNarrow: { flexBasis: '100%', maxWidth: '40%' },
  placeholder: { alignItems: 'flex-start', gap: space[5], paddingHorizontal: space[6], paddingVertical: space[8] },
});
