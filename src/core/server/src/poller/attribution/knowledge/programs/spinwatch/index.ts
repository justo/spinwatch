// SpinWatch's own containers, recognised by image so its I/O never reads as an unknown app.

import type { Program } from '../../types';
import { spinwatch } from './spinwatch';

export const spinwatchPrograms: Program[] = [spinwatch];
