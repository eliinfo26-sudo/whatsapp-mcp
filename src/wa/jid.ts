export function isGroup(jid: string): boolean {
  return jid.endsWith("@g.us");
}

export function isLid(jid: string): boolean {
  return jid.endsWith("@lid");
}

/** Digits of a phone-number JID (device suffix removed), or null for non-phone JIDs. */
export function phoneOf(jid: string): string | null {
  const m = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid);
  return m ? m[1] : null;
}

/** Strip the device suffix: "9725...:3@s.whatsapp.net" -> "9725...@s.whatsapp.net". */
export function bareJid(jid: string): string {
  return jid.replace(/:\d+@/, "@");
}
