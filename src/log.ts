/**
 * Metadata-only structured logging. Callers must never pass tool arguments,
 * upstream responses, tokens, preimages or keys.
 */
type LogFields = {
  event: string;
  tool?: string;
  product?: string;
  outcome?: string;
  status?: number;
  ms?: number;
};

export function log(fields: LogFields): void {
  console.log(JSON.stringify(fields));
}
