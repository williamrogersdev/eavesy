/** A Linux computer, rather than the Android phones and Chromebooks that say Linux too. */
export function isLinuxDesktop(userAgent: string): boolean {
  return /Linux/.test(userAgent) && !/Android|CrOS/.test(userAgent);
}

/** A Mac. iPads that ask for the desktop site say so too. */
export function isMacDesktop(userAgent: string): boolean {
  return /Macintosh/.test(userAgent);
}
