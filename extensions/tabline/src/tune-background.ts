import { Worker } from 'node:worker_threads';
import type { Options } from './tune-options.ts';
import type { Report } from './tune-scan.ts';

type ScanResult = { report: Report } | { error: string };

/** A short-lived worker keeps session parsing and replay off Pi's TUI thread. */
export function scanInWorker(options: Options): Promise<Report> {
 return new Promise((resolve, reject) => {
  const fail = () => reject(new Error('Tuning scan worker stopped before returning a report.'));
  let worker: Worker;
  try {
   worker = new Worker(new URL('./tune-worker.ts', import.meta.url), { workerData: options, execArgv: [] });
  } catch {
   fail();
   return;
  }
  let result: ScanResult | undefined;
  worker.once('message', (message: ScanResult) => { result = message; });
  worker.once('error', fail);
  worker.once('exit', (code) => {
   if (code !== 0 || !result) fail();
   else if ('error' in result) reject(new Error(result.error));
   else resolve(result.report);
  });
 });
}
