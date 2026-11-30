import { homedir } from 'node:os';
import { join } from 'node:path';

export const LIMITS = { days: 30, sessions: 100, bytes: 128 * 1024 ** 2, fileBytes: 16 * 1024 ** 2, lineBytes: 1024 ** 2, entries: 10000, calls: 25000, ms: 10000 };
export type Options = { days: number; sessions: number; agentDir: string; now?: number; sessionDir?: string };

export function parseArgs(args: string): Options {
 const result: Options = { days: LIMITS.days, sessions: LIMITS.sessions, agentDir: process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent') };
 const words = args.trim() ? args.trim().split(/\s+/) : [];
 for (let i = 0; i < words.length; i += 2) {
  const key = words[i], value = Number(words[i + 1]);
  if (!['--days', '--sessions'].includes(key) || !Number.isInteger(value) || value < 1 || value > (key === '--days' ? 90 : 200))
   throw new Error('Usage: /tune [--days 1..90] [--sessions 1..200]');
  if (key === '--days') result.days = value; else result.sessions = value;
 }
 return result;
}
