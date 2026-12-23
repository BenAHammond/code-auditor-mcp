/** Facts about code that tampers with the test harness. */

/** One tampering construct. */
export interface Tampering {
  kind: 'process-exit' | 'builtin-assign' | 'import-assign';
  line: number;
  column: number;
  /** The call or assignment target as written. */
  construct: string;
  /** True when the file declares itself an entry (shebang or worker_threads); the rule adds `bin` targets. */
  entryFile: boolean;
}
