/**
 * Asking once whether to share anonymous dismissal feedback, and reporting a
 * false positive as a pre-filled GitHub issue.
 *
 * The question is asked the first time a person dismisses a finding at an
 * interactive terminal, and never again: the answer is persisted through the
 * same opt-in file `code-audit telemetry enable|disable` writes. It is never
 * asked when stdin or stderr is not a terminal (hooks, gates, CI), when
 * `CODE_AUDITOR_TELEMETRY` is set, or when the invocation passes
 * `--telemetry` / `--no-telemetry`: those runs already carry a decision, or
 * have no one to ask.
 */
import { createInterface } from 'node:readline';
import { DEFAULT_TELEMETRY_ENDPOINT, hasTelemetryDecision, setTelemetryOptIn } from './installConfig.js';
import type { TelemetryPayload } from './telemetry.js';

/** The longest structural signature an issue link carries. */
const MAX_SIGNATURE = 1500;

/** Where false-positive reports go: package.json `bugs.url`. */
export const ISSUES_URL = 'https://github.com/BenAHammond/code-auditor-mcp/issues';

/** The terminal the question is asked on: whether one is attached, and how to ask. */
export interface ConsentTerminal {
  /** Both stdin and stderr are terminals (someone can see and answer the question). */
  interactive(): boolean;
  /** Write `question` to stderr and resolve with the typed answer. */
  ask(question: string): Promise<string>;
}

/**
 * Ask `question` on `output` and resolve with the line typed on `input`. Input
 * that closes before a line is typed (Ctrl-D, a closed pipe) resolves with an
 * empty answer — a no — so the caller always continues.
 * @param input - Where the answer is read.
 * @param output - Where the question is written.
 * @param question - The prompt text.
 * @returns The typed line, or '' when input closed first.
 */
export function askOn(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });
    let settled = false;
    rl.on('close', () => {
      if (!settled) {
        settled = true;
        resolve('');
      }
    });
    rl.question(question, (answer) => {
      settled = true;
      rl.close();
      resolve(answer);
    });
  });
}

const realTerminal: ConsentTerminal = {
  interactive: () => process.stdin.isTTY === true && process.stderr.isTTY === true,
  ask: (question) => askOn(process.stdin, process.stderr, question),
};

// Held on globalThis, not in a module variable, so an override survives a
// module reload (the in-process CLI test helper loads a fresh cli.ts per call).
const TERMINAL_KEY = Symbol.for('code-auditor.consentTerminal');
type TerminalHolder = { [TERMINAL_KEY]?: ConsentTerminal };

function terminal(): ConsentTerminal {
  return (globalThis as TerminalHolder)[TERMINAL_KEY] ?? realTerminal;
}

/**
 * Replace the terminal the question is asked on (tests); `null` restores the real one.
 * @param next - The terminal to use, or null for process stdin/stderr.
 */
export function setConsentTerminal(next: ConsentTerminal | null): void {
  if (next) (globalThis as TerminalHolder)[TERMINAL_KEY] = next;
  else delete (globalThis as TerminalHolder)[TERMINAL_KEY];
}

/**
 * Whether this dismissal should ask the question.
 * @param opts - The per-invocation flag (`--telemetry` true, `--no-telemetry` false, absent undefined) and an optional config dir.
 * @returns True only when no decision is recorded, nothing overrides it, and someone is at the terminal.
 */
export function shouldAskConsent(opts: { force?: boolean; dir?: string } = {}): boolean {
  if (opts.force !== undefined) return false;
  if (process.env.CODE_AUDITOR_TELEMETRY !== undefined) return false;
  if (hasTelemetryDecision(opts.dir)) return false;
  return terminal().interactive();
}

/** What the question says is sent, and what is never sent. */
export const CONSENT_TEXT = [
  '',
  'Share anonymous dismissal feedback with the code-auditor maintainers?',
  '  Sent with each dismissal: the rule id, its severity, your reason, the tool',
  '  version, the file\'s language, a structural signature of the code shape,',
  '  and a random install ID.',
  '  Never sent: file paths, identifiers, literals or any source text.',
  '  Change it any time: code-audit telemetry enable | disable',
  '',
].join('\n');

/**
 * Ask once and persist the answer. Anything but yes is no.
 * @param dir - Optional config dir (tests).
 * @returns Whether the person opted in.
 */
export async function askDismissalConsent(dir?: string): Promise<boolean> {
  process.stderr.write(CONSENT_TEXT);
  const answer = (await terminal().ask('Share? [y/N] ')).trim().toLowerCase();
  const yes = answer === 'y' || answer === 'yes';
  setTelemetryOptIn({ enabled: yes, endpoint: yes ? DEFAULT_TELEMETRY_ENDPOINT : '' }, dir);
  process.stderr.write(yes ? 'Thanks — dismissal feedback is on.\n' : 'Dismissal feedback stays off. You will not be asked again.\n');
  return yes;
}

/**
 * A pre-filled "new issue" URL for a false positive, built from the
 * telemetry payload's fields only, so it carries no path, identifier,
 * literal or source text: the same fields the telemetry preview shows.
 * @param payload - The finding's payload (rule, level, reason, signature, lang, version).
 * @returns The GitHub new-issue URL.
 */
export function falsePositiveIssueUrl(payload: TelemetryPayload): string {
  const title = `False positive: ${payload.rule}`;
  // The signature grows with the function; capped so the URL stays well under
  // what GitHub accepts for a new-issue link (about 8 KB).
  const signature = payload.signature.length > MAX_SIGNATURE ? `${payload.signature.slice(0, MAX_SIGNATURE)} …` : payload.signature;
  const body = [
    `**Rule:** \`${payload.rule}\` (${payload.level})`,
    `**Version:** ${payload.v}`,
    `**Language:** ${payload.lang}`,
    `**Structural signature:** \`${signature}\``,
    `**Why it is a false positive:** ${payload.reason || '(no reason given)'}`,
    '',
    '<!-- Generated by `code-audit report-fp`. No file paths, identifiers, literals or source text are included. Add a minimal snippet below only if you choose to. -->',
  ].join('\n');
  return `${ISSUES_URL}/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}
