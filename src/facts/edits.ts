/**
 * The lines an edit adds and removes, per file: the diff facts the edit-scoped rules judge.
 */

/** A file's added line numbers, ascending; `'whole'` when the file is new to git. */
export type AddedLines = readonly number[] | 'whole';

/** The edit's added lines per absolute file path, or why there are none to judge. */
export type EditLines =
  | { readonly kind: 'known'; readonly base: string; readonly byFile: Readonly<Record<string, AddedLines>> }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** A file's removed (old side) and added (new side) lines in an edit. */
export interface FileDiff {
  file: string;
  removed: DiffLine[];
  added: DiffLine[];
  /** The edit deletes the file: `file` is its old path and nothing is added. */
  deleted?: boolean;
  /** The edit creates the file: it is untracked, or staged with no old side
   *  (`--- /dev/null`). Everything in it is new, so nothing in it was weakened. */
  created?: boolean;
  /** The file's whole text after the edit ('' when the edit deleted it or it
   *  can't be read), filled by the diff producer so a rule judging the edit
   *  reads the file from the diff, never from the disk. */
  after?: string;
  /** Why the file's text after the edit could not be read (`after` is then
   *  ''): the edit-scoped rules withhold judgment on it and say so. */
  unreadable?: string;
}

/** What an edit removed from and added to a source file, without its text after the edit. */
export interface SourceEdit {
  removed: readonly DiffLine[];
  added: readonly DiffLine[];
}

/** One line of a diff: its line number on its own side and its text. */
export interface DiffLine {
  line: number;
  text: string;
}
