declare const __EAVESY_LINUX__: boolean | undefined;

/** Whether this is the desktop app built for Linux (set by the launcher's vite.config.ts). */
export const ON_LINUX: boolean = typeof __EAVESY_LINUX__ !== 'undefined' && __EAVESY_LINUX__ === true;
