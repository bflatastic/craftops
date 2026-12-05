import { useEffect } from 'react';
import { AccessibilityInfo } from 'react-native';

/**
 * The one way the app speaks to VoiceOver and TalkBack: errors, results of actions, and the connection going
 * away or coming back. Queued, so it is not cut off by the control that was just pressed.
 */
export const announce = (message: string) => AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });

/** Speaks `message` when it appears or changes; null is silence. */
export function useAnnounce(message: string | null) {
  useEffect(() => {
    if (message) announce(message);
  }, [message]);
}
