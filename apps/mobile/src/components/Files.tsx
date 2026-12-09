import { CHAT_IMAGE, CHAT_LIMITS, chatFilesProblem, type ChatAttachment } from '@craftops/contracts';
import { layout, radius, space } from '@craftops/design-tokens';
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';
import { Alert, Image, Modal, Pressable, StyleSheet, View, type ImageSourcePropType } from 'react-native';

import { Icon } from './Icon';
import { IconButton, T } from './ui';
import { formatBytes } from '@/lib/format';
import { useColors } from '@/lib/theme';

/** A file chosen on this phone, not sent yet. */
export interface Picked extends ChatAttachment {
  uri: string;
}

/** One attached file: the picture when it is one and there is a source for it, otherwise its name and size. */
export function FileChip({ file, source, onRemove }: { file: ChatAttachment; source?: ImageSourcePropType; onRemove?: () => void }) {
  const c = useColors();
  const picture = source && CHAT_IMAGE.test(file.mime);
  return (
    <View style={[styles.chip, { backgroundColor: c.surfaceRaised, borderColor: c.border }]}>
      <View accessible accessibilityRole={picture ? 'image' : 'text'} accessibilityLabel={`${file.name}, ${formatBytes(file.size)}`} style={styles.chipBody}>
        {picture ? (
          <Image source={source} resizeMode="cover" accessibilityIgnoresInvertColors style={styles.thumb} />
        ) : (
          <>
            <Icon name="file" color={c.textMuted} size={16} />
            <View style={styles.shrink}>
              <T variant="secondary" numberOfLines={1}>
                {file.name}
              </T>
              <T variant="caption" color="textMuted">
                {formatBytes(file.size)}
              </T>
            </View>
          </>
        )}
      </View>
      {onRemove ? <IconButton icon="close" label={`Remove ${file.name}`} onPress={onRemove} /> : null}
    </View>
  );
}

/** A picture of a sent message: large enough to make out in the thread, whole over the screen on a tap. */
export function Picture({ file, source }: { file: ChatAttachment; source: ImageSourcePropType }) {
  const c = useColors();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={`${file.name}, ${formatBytes(file.size)}`} accessibilityHint="Shows the whole picture." onPress={() => setOpen(true)}>
        <Image source={source} resizeMode="cover" accessibilityIgnoresInvertColors style={[styles.picture, { backgroundColor: c.surfaceRaised }]} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setOpen(false)}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close the picture" onPress={() => setOpen(false)} style={styles.viewer}>
          <Image source={source} resizeMode="contain" accessibilityIgnoresInvertColors style={styles.whole} />
        </Pressable>
      </Modal>
    </>
  );
}

/** The files picked for one message that is not sent yet, and the two system pickers that add to them. */
export function useFiles() {
  const [files, setFiles] = useState<Picked[]>([]);
  const attach = (picked: Picked[]) => {
    const next = [...files, ...picked];
    const problem = chatFilesProblem(next);
    if (problem) Alert.alert('These files were not attached', problem);
    else setFiles(next);
  };
  /** Opens a system picker and attaches what was chosen there. */
  const pick = (choose: () => Promise<Picked[]>) => () => void choose().then(attach, (err: unknown) => Alert.alert('The files could not be opened', err instanceof Error ? err.message : undefined));
  return {
    files,
    full: files.length >= CHAT_LIMITS.files,
    clear: () => setFiles([]),
    remove: (file: Picked) => setFiles(files.filter((other) => other !== file)),
    /** what the server takes: each file's bytes in base64 */
    encoded: () => Promise.all(files.map(async (file) => ({ name: file.name, mime: file.mime, data: await new File(file.uri).base64() }))),
    pickPhotos: pick(async () => {
      // quality below 1 re-encodes to JPEG, which every agent can read (a phone's own HEIC is not)
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: CHAT_LIMITS.files - files.length, quality: 0.8 });
      return result.canceled ? [] : result.assets.map((asset) => ({ name: asset.fileName ?? 'photo.jpg', mime: asset.mimeType ?? 'image/jpeg', size: asset.fileSize ?? 0, uri: asset.uri }));
    }),
    pickFiles: pick(async () => {
      const result = await File.pickFileAsync({ multipleFiles: true });
      return result.canceled ? [] : result.result.map((file) => ({ name: file.name, mime: file.type || 'application/octet-stream', size: file.size, uri: file.uri }));
    }),
  };
}

/** The picked files, each with a way to take it out again. Nothing when there are none. */
export function FileTray({ files }: { files: Pick<ReturnType<typeof useFiles>, 'files' | 'remove'> }) {
  if (files.files.length === 0) return null;
  return (
    <View style={styles.files}>
      {files.files.map((file) => (
        <FileChip key={file.uri} file={file} source={{ uri: file.uri }} onRemove={() => files.remove(file)} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  shrink: { flexShrink: 1 },
  chip: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, overflow: 'hidden' },
  chipBody: { flexDirection: 'row', alignItems: 'center', gap: space[3], flexShrink: 1, minHeight: layout.touchTarget, paddingHorizontal: space[4] },
  thumb: { width: 96, height: 72, marginHorizontal: -space[4] },
  files: { flexDirection: 'row', flexWrap: 'wrap', gap: space[3] },
  picture: { width: 160, height: 160, borderRadius: radius.lg },
  // a picture is looked at on black, in either theme
  viewer: { flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.92)' },
  whole: { width: '100%', height: '100%' },
});
