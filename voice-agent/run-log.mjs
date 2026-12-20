import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Call sites pass only selected diagnostic fields, never raw headers/provider events.
export function createRunLogger(directory) {
  let started = false;
  let sequence = 0;
  let tail = Promise.resolve();
  let failed = false;
  return {
    async start() {
      await writeFile(join(directory, 'events.jsonl'), '', {mode:0o600, flag:'wx'});
      started = true;
    },
    write(event, data = {}) {
      if (!started) return;
      if (Object.keys(data).some(key => /^(?:api.?key|secret|token|authorization|signature|signed.?url|headers)$/i.test(key))) throw new Error('Credential fields cannot be logged');
      const row = {time:new Date().toISOString(),sequence:++sequence,event,...data};
      tail = tail.then(() => appendFile(join(directory,'events.jsonl'), JSON.stringify(row)+'\n', {mode:0o600})).catch(() => {failed=true;});
    },
    async flush() {await tail; if(failed) throw new Error('Could not save the diagnostic log');}
  };
}
