// Incremental reader for Koito's regular JSON export. It extracts one object
// from the top-level `listens` array at a time; the complete file is never
// parsed or retained in memory.
export class KoitoHistoryJsonReader {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private token = '';
  private lastRootString = '';
  private waitingForList = false;
  private inList = false;
  private record = '';
  private recordObjects = 0;
  private recordArrays = 0;
  private recordString = false;
  private recordEscape = false;
  foundList = false;
  listClosed = false;
  records = 0;

  constructor(private readonly onRecord: (record: unknown) => void, private readonly maxRecordChars = 2 * 1024 * 1024) {}

  push(text: string) {
    for (const char of text) {
      if (!this.inList) { this.scanRoot(char); continue; }
      this.scanList(char);
    }
  }

  finish() {
    if (!this.foundList) throw new Error('Koito JSON has no listens array');
    if (this.record) throw new Error('truncated Koito listen record');
    if (!this.listClosed) throw new Error('truncated Koito listens array');
  }

  private scanRoot(char: string) {
    if (this.inString) {
      this.token += char;
      if (this.escaped) this.escaped = false;
      else if (char === '\\') this.escaped = true;
      else if (char === '"') {
        this.inString = false;
        if (this.depth === 1) {
          try { this.lastRootString = JSON.parse(this.token); } catch { this.lastRootString = ''; }
        }
        this.token = '';
      }
      return;
    }
    if (char === '"') { this.inString = true; this.token = '"'; return; }
    if (char === ':' && this.depth === 1 && this.lastRootString === 'listens') { this.waitingForList = true; return; }
    if (this.waitingForList && /\s/.test(char)) return;
    if (this.waitingForList) {
      this.waitingForList = false;
      if (char === '[') { this.inList = true; this.foundList = true; return; }
    }
    if (char === '{' || char === '[') this.depth++;
    else if (char === '}' || char === ']') this.depth--;
  }

  private scanList(char: string) {
    if (!this.record) {
      if (/\s|,/.test(char)) return;
      if (char === ']') { this.inList = false; this.listClosed = true; return; }
      if (char !== '{') throw new Error('invalid Koito listens array');
      this.record = '{'; this.recordObjects = 1; this.recordArrays = 0; this.recordString = false; this.recordEscape = false;
      return;
    }
    this.record += char;
    if (this.record.length > this.maxRecordChars) throw new Error('Koito listen record exceeds the 2 MiB limit');
    if (this.recordString) {
      if (this.recordEscape) this.recordEscape = false;
      else if (char === '\\') this.recordEscape = true;
      else if (char === '"') this.recordString = false;
      return;
    }
    if (char === '"') this.recordString = true;
    else if (char === '{') this.recordObjects++;
    else if (char === '}') this.recordObjects--;
    else if (char === '[') this.recordArrays++;
    else if (char === ']') this.recordArrays--;
    if (this.recordObjects === 0 && this.recordArrays === 0) {
      let value: unknown;
      try { value = JSON.parse(this.record); } catch { throw new Error('invalid Koito listen JSON'); }
      this.records++;
      this.onRecord(value);
      this.record = '';
    }
  }
}
