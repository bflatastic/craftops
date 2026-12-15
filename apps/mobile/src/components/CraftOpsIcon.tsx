import { Image } from 'react-native';

/** Decorative where the adjacent label already names CraftOps. */
export function CraftOpsIcon({ size }: { size: number }) {
  return <Image accessible={false} source={require('../../assets/signal.png')} style={{ width: size, height: size }} />;
}
