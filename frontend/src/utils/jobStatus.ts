import type { JobStatusResponse } from '../types/echonote';

export function isTerminalJobStatus(status: JobStatusResponse['status'] | undefined): boolean {
  return status === 'done' || status === 'partial' || status === 'failed';
}
