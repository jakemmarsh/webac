/**
 * BUG.fellow-update-rebuilds-social-panel (sweep): a console line for a server message that arrives for every
 * object around the player (a property, a sound, a script, an object's create, an own vital). In a crowd those
 * come hundreds a second, and a line is not free: its text is built and the browser keeps it, console closed or
 * not. The dev server prints them, where the probes read them (tools/*.ts); a production build neither builds
 * nor prints the text. Anything worth having from production belongs in telemetry, not here.
 */
export const CROWD_LOG_ON: boolean = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;

export function crowdLog(line: () => string, on: boolean = CROWD_LOG_ON): void {
  if (on) console.log(line());
}
