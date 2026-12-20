import { parseArgs } from 'node:util';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { syncProductionCall } from './crm.mjs';
import { analyzeCall } from './analysis.mjs';
import { loadConfig } from './config.mjs';

// Retry CRM synchronization only. This module never creates or updates a phone call.
async function main() {
  const { values } = parseArgs({ options: { run: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) { console.log('node --env-file=.env sync-crm.mjs --run <production call output directory>'); return; }
  if (!values.run) throw new Error('--run is required');
  const directory = resolve(values.run);
  const receipt = JSON.parse(await readFile(join(directory, 'call.json'), 'utf8'));
  if (receipt.mode !== 'production' || !receipt.crmDocument) throw new Error('Only production call artifacts can synchronize to CRM. Test calls stay local.');
  const config = loadConfig(['--recover', receipt.callSid, '--crm-type', receipt.crmDocType, '--crm-document', receipt.crmDocument], { ...process.env, CRM_OWNER: receipt.crmOwner || process.env.CRM_OWNER });
  config.mode = "production";
  config.to = receipt.to; config.from = receipt.from;
  const transcript = await readFile(join(directory, 'transcript.txt'), 'utf8');
  let analysis;
  try { analysis = JSON.parse(await readFile(join(directory, 'analysis.json'), 'utf8')); }
  catch { try { analysis = await analyzeCall(config, { transcript, receipt }); await writeFile(join(directory, 'analysis.json'), JSON.stringify(analysis, null, 2), { mode: 0o600 }); } catch { analysis = null; } }
  let recordingPath;
  try { await readFile(join(directory, 'recording.wav')); recordingPath = join(directory, 'recording.wav'); } catch { recordingPath = null; }
  const result = await syncProductionCall(config, { receipt, transcript, recordingPath, analysis, directory });
  await writeFile(join(directory, 'call.json'), JSON.stringify({ ...receipt, crm: result }, null, 2), { mode: 0o600 });
  await unlink(join(directory, 'crm-pending.json')).catch(() => {});
  console.log(JSON.stringify({ synced: true, call: result.call, tasks: result.tasks, suppressed: result.suppressed }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
