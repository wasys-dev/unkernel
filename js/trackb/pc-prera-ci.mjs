// SPDX-License-Identifier: MIT
// CI branch only: enable the experiment and select a mode in this file.
// 0 = off, 1 = Pre-RA, 2 = relocation, 3 = both. No frontend session.
// With CI disabled, the existing production relocation policy is unchanged.
export const PC_PRERA_CI_ENABLED = true;
export const PC_PRERA_CI_MODE = 1;
const flags = [0, 1, 0, 1];
if (!Number.isInteger(PC_PRERA_CI_MODE) || PC_PRERA_CI_MODE < 0 ||
    PC_PRERA_CI_MODE >= flags.length) throw Error('Invalid PC Pre-RA CI mode');
export const PC_PRERA_FLAGS = flags[PC_PRERA_CI_MODE];
