import { writeFileSync } from 'node:fs';
import { toCss } from './index';

writeFileSync(new URL('../tokens.css', import.meta.url), toCss());
