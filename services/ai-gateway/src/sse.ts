/**
 * Incremental Server-Sent Events decoder. Used on a side copy of a response stream (usage
 * metering) and to read provider streams in the Flow agent path. It never alters the bytes the
 * client receives.
 */

export interface SseMessage {
  event?: string;
  data: string;
}

export class SseDecoder {
  private text = "";
  private readonly decoder = new TextDecoder();
  private event: string | undefined;
  private data: string[] = [];

  push(chunk: Uint8Array): SseMessage[] {
    this.text += this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** Call once when the stream ends, to emit a final message that had no trailing blank line. */
  end(): SseMessage[] {
    this.text += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): SseMessage[] {
    const out: SseMessage[] = [];
    // Hold back a trailing CR: it may be the first half of a CRLF split across chunks.
    let held = "";
    if (!final && this.text.endsWith("\r")) {
      held = "\r";
      this.text = this.text.slice(0, -1);
    }
    const normalized = this.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    this.text = (final ? "" : (lines.pop() ?? "")) + held;
    if (final && lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    for (const line of lines) {
      if (line === "") {
        if (this.data.length > 0) {
          const message: SseMessage = { data: this.data.join("\n") };
          if (this.event !== undefined) message.event = this.event;
          out.push(message);
        }
        this.event = undefined;
        this.data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") this.event = value;
      else if (field === "data") this.data.push(value);
    }
    if (final && this.data.length > 0) {
      const message: SseMessage = { data: this.data.join("\n") };
      if (this.event !== undefined) message.event = this.event;
      out.push(message);
      this.data = [];
      this.event = undefined;
    }
    return out;
  }
}
