import type { TaskState, TaskWait } from '@craftops/contracts';
import { statusMeta, fontWeight, layout, radius, space, type ThemeColors, type Tone } from '@craftops/design-tokens';
import { useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { ActivityIndicator, FlatList, Modal, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View, type PressableProps, type StyleProp, type TextInputProps, type TextProps, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAnnounce } from '@/lib/announce';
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

/** An icon-only control with a full-size touch target; `label` is what a screen reader says. `filled` is the one main action of a view. */
export function IconButton({ icon, label, onPress, disabled = false, pending = false, filled = false, hint }: { icon: IconName; label: string; onPress: () => void; disabled?: boolean; pending?: boolean; filled?: boolean; hint?: string }) {
  const c = useColors();
  const inactive = disabled || pending;
  const foreground = filled ? c.onAccent : c.textMuted;
  return (
    <Pressable onPress={onPress} disabled={inactive} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint} accessibilityState={{ disabled: inactive, busy: pending }} style={({ pressed }) => [styles.iconButton, inactive ? styles.inactive : pressed && styles.pressed]}>
      <View style={[styles.iconDisc, filled && { backgroundColor: c.accent }]}>{pending ? <ActivityIndicator size="small" color={foreground} /> : <Icon name={icon} color={foreground} />}</View>
    </Pressable>
  );
}

/** A setting that is on or off. One element for screen readers: the whole row is the switch, and the control inside it is hidden from them. */
export function SwitchRow({ label, description, value, onChange, disabled = false }: { label: string; description?: string; value: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const c = useColors();
  return (
    <Row accessible style={styles.nowrap} onPress={disabled ? undefined : () => onChange(!value)} accessibilityRole="switch" accessibilityState={{ checked: value, disabled }} accessibilityLabel={label} accessibilityHint={description}>
      <View style={styles.fill}>
        <T>{label}</T>
        {description ? (
          <T variant="secondary" color="textMuted">
            {description}
          </T>
        ) : null}
      </View>
      <Switch value={value} disabled={disabled} onValueChange={onChange} trackColor={{ true: c.accent }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
    </Row>
  );
}

/** A row that opens another screen. */
export function NavRow({ label, description, onPress }: { label: string; description?: string; onPress: () => void }) {
  const c = useColors();
  return (
    <Row style={styles.nowrap} onPress={onPress} accessibilityLabel={label} accessibilityHint={description}>
      <View style={styles.fill}>
        <T>{label}</T>
        {description ? (
          <T variant="secondary" color="textMuted">
            {description}
          </T>
        ) : null}
      </View>
      <Icon name="chevron-right" color={c.textMuted} size={16} />
    </Row>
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

/**
 * An inline explanation: why something is disabled, stale or failed. A result (danger or success) is spoken to
 * screen readers when it appears; `quiet` is for a note that describes standing state rather than a result.
 */
export function Note({ children, tone = 'neutral', icon = 'info', quiet = false, style }: { children: string; tone?: Tone; icon?: IconName; quiet?: boolean; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  const spoken = !quiet && (tone === 'danger' || tone === 'success');
  useAnnounce(spoken ? children : null);
  return (
    <View style={[styles.note, style]} accessible accessibilityRole={spoken && tone === 'danger' ? 'alert' : 'text'}>
      <Icon name={icon} color={toneColor(c, tone)} size={16} />
      <T variant="secondary" color="textMuted" style={styles.fill}>
        {children}
      </T>
    </View>
  );
}

/** A thin bar across the bottom of a row: how much of a limit is used. */
export function Bar({ percent, tone }: { percent: number; tone: Tone }) {
  const c = useColors();
  return (
    <View style={[styles.track, { backgroundColor: c.surfaceActive }]}>
      <View style={[styles.bar, { width: `${Math.max(0, Math.min(percent, 100))}%`, backgroundColor: toneColor(c, tone) }]} />
    </View>
  );
}

/** Status as icon + label, never color alone. */
export function StatusBadge({ state, wait, plan }: { state: TaskState; wait?: TaskWait; plan?: boolean }) {
  const c = useColors();
  const meta = statusMeta(state, wait, plan);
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
  const strip = useRef<ComponentRef<typeof ScrollView>>(null);
  const active = useRef<ComponentRef<typeof View>>(null);

  // Overview shortcuts can select an offscreen chip. Leave the strip alone on live count changes.
  useLayoutEffect(() => {
    const viewport = strip.current?.getNativeScrollRef();
    const chip = active.current?.getBoundingClientRect();
    if (!viewport || !chip) return;
    const bounds = viewport.getBoundingClientRect();
    if (chip.left >= bounds.left && chip.right <= bounds.right) return;
    const x = viewport.scrollLeft + chip.left - bounds.left - Math.max(0, (bounds.width - chip.width) / 2);
    strip.current?.scrollTo({ x: Math.max(0, x), animated: false });
  }, [value]);

  return (
    <ScrollView ref={strip} horizontal scrollsToTop={false} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.chips} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id}
            ref={selected ? active : undefined}
            onPress={() => onChange(option.id)}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled }}
            accessibilityLabel={option.count === undefined ? option.label : `${option.label}, ${option.count}`}
            style={[styles.chipTarget, disabled && styles.inactive]}
          >
            <View style={[styles.chip, { backgroundColor: selected ? c.accentSubtle : c.surfaceRaised }]}>
              <T variant="secondary" color={selected ? 'accent' : 'textMuted'} weight="medium">
                {option.label}
              </T>
              {option.count === undefined ? null : (
                <T variant="secondary" color={selected ? 'accent' : 'textMuted'} style={styles.tabular}>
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

/** Pull-to-refresh whose spinner always ends: also when `run` rejects, or settles before the spinner was drawn. */
export function useRefresh(run: () => Promise<unknown>) {
  const c = useColors();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = () => {
    setRefreshing(true);
    void run()
      .catch(() => {})
      .finally(() => setRefreshing(false));
  };
  return { refreshing, refreshControl: <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.textMuted} /> };
}

export interface Choice {
  id: string;
  label: string;
  destructive?: boolean;
  onPress: () => void;
}

/** A bottom sheet of choices, for platforms without a native context menu (a system alert holds three buttons at most). */
export function ActionSheet({ title, message, choices, onClose }: { title: string; message?: string | null; choices: Choice[]; onClose: () => void }) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.sheetLayer}>
        <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: c.overlay }]} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" />
        <View style={[styles.sheet, { backgroundColor: c.surface, paddingBottom: insets.bottom }]}>
          <View style={styles.sheetHeader}>
            <T weight="semibold" accessibilityRole="header">
              {title}
            </T>
            {message ? <Note>{message}</Note> : null}
          </View>
          {[...choices, { id: 'close', label: 'Close', onPress: () => {} }].map((choice: Choice) => (
            <Row
              key={choice.id}
              accessibilityLabel={choice.label}
              onPress={() => {
                onClose();
                choice.onPress();
              }}
            >
              <T color={choice.destructive ? 'danger' : 'text'}>{choice.label}</T>
            </Row>
          ))}
        </View>
      </View>
    </Modal>
  );
}

/** A full-height sheet for one choice out of a list too long to scroll: a search field, then what matches it. */
export function PickerSheet<V extends string>({ title, options, value, onChange, onClose }: { title: string; options: readonly ChipOption<V>[]; value: V; onChange: (id: V) => void; onClose: () => void }) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = options.filter((option) => terms.every((term) => option.label.toLowerCase().includes(term)));
  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {/* an iOS page sheet already starts below the status bar */}
      <View style={[styles.fill, { backgroundColor: c.bg, paddingTop: Platform.OS === 'ios' ? 0 : insets.top }]}>
        <View style={styles.pickerHeader}>
          <T weight="semibold" accessibilityRole="header" style={styles.fill}>
            {title}
          </T>
          <IconButton icon="close" label="Close" onPress={onClose} />
        </View>
        <View style={styles.pickerSearch}>
          <TextInput
            autoFocus
            accessibilityLabel={`Search ${title}`}
            placeholder="Search"
            placeholderTextColor={c.textFaint}
            selectionColor={c.accent}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            returnKeyType="search"
            value={query}
            onChangeText={setQuery}
            style={[type.body, styles.inputField, { color: c.text, backgroundColor: c.surfaceRaised, borderColor: c.borderStrong }]}
          />
        </View>
        <FlatList
          data={matches}
          keyExtractor={(option) => option.id}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={{ paddingBottom: insets.bottom }}
          renderItem={({ item }) => (
            <Row
              accessibilityState={{ selected: item.id === value }}
              style={styles.nowrap}
              onPress={() => {
                onChange(item.id);
                onClose();
              }}
            >
              <T numberOfLines={1} ellipsizeMode="middle" style={styles.fill}>
                {item.label}
              </T>
              {item.id === value ? <Icon name="check" color={c.accentText} /> : null}
            </Row>
          )}
          ListEmptyComponent={
            <View style={styles.placeholder}>
              <T variant="secondary" color="textMuted">
                Nothing matches.
              </T>
            </View>
          }
        />
      </View>
    </Modal>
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
  track: { flexBasis: '100%', height: space[2], borderRadius: radius.full, overflow: 'hidden' },
  bar: { height: space[2], borderRadius: radius.full },
  sectionHeader: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: space[5], paddingHorizontal: space[6], paddingTop: space[8], paddingBottom: space[4] },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space[5], rowGap: space[2], minHeight: layout.touchTarget, paddingHorizontal: space[6], paddingVertical: space[5], borderBottomWidth: StyleSheet.hairlineWidth },
  fieldValue: { flexGrow: 1, flexShrink: 1, textAlign: 'right' },
  button: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space[4], minHeight: layout.touchTarget, paddingHorizontal: space[6], paddingVertical: space[4], borderRadius: radius.md },
  iconButton: { minWidth: layout.touchTarget, minHeight: layout.touchTarget, alignItems: 'center', justifyContent: 'center' },
  iconDisc: { padding: space[3], borderRadius: radius.full },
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
  nowrap: { flexWrap: 'nowrap' },
  pickerHeader: { flexDirection: 'row', alignItems: 'center', gap: space[4], paddingLeft: space[6], paddingRight: space[2], paddingTop: space[4] },
  pickerSearch: { paddingHorizontal: space[6], paddingBottom: space[4] },
  sheetLayer: { flex: 1, justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg },
  sheetHeader: { gap: space[4], paddingHorizontal: space[6], paddingTop: space[7], paddingBottom: space[4] },
  skeleton: { height: space[5], borderRadius: radius.sm },
  skeletonWide: { flexBasis: '100%', maxWidth: '70%' },
  skeletonNarrow: { flexBasis: '100%', maxWidth: '40%' },
  placeholder: { alignItems: 'flex-start', gap: space[5], paddingHorizontal: space[6], paddingVertical: space[8] },
});
