// Text the CLI prints can come from a pack, a journal note, a crawled page
// or a server's reply, none of which the user wrote. An ESC or C1 byte
// reaching a terminal can retitle the window, move the cursor, erase lines
// or recolour what follows, so everything printed passes through here:
// C0 controls other than tab and newline, DEL and C1 controls are dropped,
// and CRLF becomes LF (a lone CR could overwrite the line it ends).

const UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

export function terminalSafe(text) {
  return String(text).replace(/\r\n/g, '\n').replace(UNSAFE, '');
}

export const printLine = (line) => console.log(terminalSafe(line));
export const printError = (line) => console.error(terminalSafe(line));
