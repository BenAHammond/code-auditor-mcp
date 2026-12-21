import { describe, it, expect } from 'vitest';
import { isGoValueType, goJsonWireField } from './wireSchemas.js';

describe('isGoValueType — required = non-nilable value type (pointer-vs-value, not exportedness)', () => {
  it('treats value types as required', () => {
    expect(isGoValueType('string')).toBe(true);
    expect(isGoValueType('int64')).toBe(true);
    expect(isGoValueType('bool')).toBe(true);
    expect(isGoValueType('time.Time')).toBe(true);
    expect(isGoValueType('[4]byte')).toBe(true);
  });

  it('treats nilable reference types as optional', () => {
    expect(isGoValueType('*string')).toBe(false);
    expect(isGoValueType('[]string')).toBe(false);
    expect(isGoValueType('map[string]int')).toBe(false);
    expect(isGoValueType('chan int')).toBe(false);
    expect(isGoValueType('func()')).toBe(false);
    expect(isGoValueType('interface{}')).toBe(false);
    expect(isGoValueType('any')).toBe(false);
    expect(isGoValueType('error')).toBe(false);
  });

  it('treats an absent type as optional (unknown, cannot prove presence)', () => {
    expect(isGoValueType(undefined)).toBe(false);
    expect(isGoValueType('')).toBe(false);
  });
});

describe('goJsonWireField — a Go field as encoding/json names it', () => {
  it('uses the json tag name', () => {
    expect(goJsonWireField('ID', '`json:"id"`')).toEqual({ name: 'id', omitEmpty: false });
  });
  it('omitempty makes the field optional on the wire', () => {
    expect(goJsonWireField('Email', '`json:"email,omitempty"`')).toEqual({ name: 'email', omitEmpty: true });
  });
  it('an option-only tag keeps the Go name', () => {
    expect(goJsonWireField('Email', '`json:",omitempty"`')).toEqual({ name: 'Email', omitEmpty: true });
  });
  it('no json tag: the Go field name', () => {
    expect(goJsonWireField('Email', '`db:"email"`')).toEqual({ name: 'Email', omitEmpty: false });
  });
  it('json:"-" and unexported fields never reach the wire', () => {
    expect(goJsonWireField('Hidden', '`json:"-"`')).toBeNull();
    expect(goJsonWireField('internal', undefined)).toBeNull();
  });
  it('json:"-," is the field literally named "-"', () => {
    expect(goJsonWireField('Dash', '`json:"-,"`')).toEqual({ name: '-', omitEmpty: false });
  });
});
