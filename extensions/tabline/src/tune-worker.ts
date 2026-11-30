import { parentPort, workerData } from 'node:worker_threads';
import { scan } from './tune-scan.ts';

if (parentPort) {
 try {
  parentPort.postMessage({ report: await scan(workerData) });
 } catch (error) {
  const message = error instanceof Error ? error.message : '';
  const safe = /^Cannot read valid configuration: (models|settings)\.json$/.test(message);
  parentPort.postMessage({ error: safe ? message : 'Tuning scan failed.' });
 }
}
