interface TestResultLike { name?: string; startTime?: number; endTime?: number; status?: string; assertionResults?: { status: string }[] }
export function fileStatus(t: TestResultLike): string;
export function fileRows(report: { testResults: TestResultLike[] }, shard: number, root?: string): { file: string; shard: number; seconds: number; status: string }[];
export function fmt(s: number | null | undefined): string;
