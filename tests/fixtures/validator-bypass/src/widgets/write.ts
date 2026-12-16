/** Widget writers: four validate their input first, one does not. */
import { db } from '../db.js';
import { validate } from './validate.js';

/** Validates, then writes. */
export function createA(name: string): void {
  validate(name);
  db.prepare('INSERT INTO widgets (name) VALUES (?)').bind(name).run();
}

/** Validates, then writes. */
export function createB(name: string): void {
  validate(name);
  db.prepare('INSERT INTO widgets (name) VALUES (?)').bind(name).run();
}

/** Validates, then writes. */
export function createC(name: string): void {
  validate(name);
  db.prepare('INSERT INTO widgets (name) VALUES (?)').bind(name).run();
}

/** Validates, then writes. */
export function createD(name: string): void {
  validate(name);
  db.prepare('INSERT INTO widgets (name) VALUES (?)').bind(name).run();
}

/** Writes what it was given. */
export function createE(name: string): void {
  db.prepare('INSERT INTO widgets (name) VALUES (?)').bind(name).run();
}

/** Reads the widgets back. */
export function listWidgets(): unknown {
  return db.prepare('SELECT name FROM widgets').all();
}
