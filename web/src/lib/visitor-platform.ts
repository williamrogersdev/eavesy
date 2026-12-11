/** A Linux computer, rather than the Android phones and Chromebooks that say Linux too. */
export function isLinuxDesktop(userAgent: string): boolean {
  return /Linux/.test(userAgent) && !/Android|CrOS/.test(userAgent);
}
