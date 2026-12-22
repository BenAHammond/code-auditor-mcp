/**
 * `solid/single-responsibility` does not count a call through an injected
 * collaborator (a field whose declared type is an interface) as a concern of
 * the calling method: the method composes the jobs, as the rule's own advice
 * asks. A method that does the job itself is still reported.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { solidViolations } from '../../__tests__/helpers/solidFindings.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const SRP = 'solid/single-responsibility';

async function srpFindings(code: string, file: string) {
  return (await solidViolations(code, file)).filter((v) => v.rule === SRP);
}

const GO_HEADER = `package docs

import "context"

// Input is what a caller retains.
type Input struct{ Text string }

// Store writes rows.
type Store struct{}

// Insert writes one row.
func (*Store) Insert(ctx context.Context, row []byte) error { return nil }
`;

describe('single-responsibility counts no concern for a call through an injected interface', () => {
  it('a Go method that renders through an interface field and then writes the row is not reported', async () => {
    const code = `${GO_HEADER}
// Renderer turns input into a PDF.
type Renderer interface{ Render(in Input) ([]byte, error) }

// Docs stores documents.
type Docs struct {
	Renderer Renderer
	repository *Store
}

// Retain renders the input and stores it.
func (d *Docs) Retain(ctx context.Context, in Input) error {
	pdf, err := d.Renderer.Render(in)
	if err != nil {
		return err
	}
	return d.repository.Insert(ctx, pdf)
}
`;
    expect(await srpFindings(code, 'docs.go')).toHaveLength(0);
  });

  it('a pointer-typed interface field is delegation too', async () => {
    const code = `${GO_HEADER}
// Renderer turns input into a PDF.
type Renderer interface{ Render(in Input) ([]byte, error) }

// Docs stores documents.
type Docs struct {
	renderer *Renderer
	repository *Store
}

// Retain renders the input and stores it.
func (d *Docs) Retain(ctx context.Context, in Input) error {
	pdf, _ := (*d.renderer).Render(in)
	return d.repository.Insert(ctx, pdf)
}
`;
    expect(await srpFindings(code, 'docs.go')).toHaveLength(0);
  });

  it('a Go method that renders on a concrete field and writes the row is still reported', async () => {
    const code = `${GO_HEADER}
// PDFWriter turns input into a PDF.
type PDFWriter struct{}

// Render writes the PDF.
func (PDFWriter) Render(in Input) ([]byte, error) { return []byte(in.Text), nil }

// Docs stores documents.
type Docs struct {
	Renderer PDFWriter
	repository *Store
}

// Retain renders the input and stores it.
func (d *Docs) Retain(ctx context.Context, in Input) error {
	pdf, err := d.Renderer.Render(in)
	if err != nil {
		return err
	}
	return d.repository.Insert(ctx, pdf)
}
`;
    const findings = await srpFindings(code, 'docs.go');
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain('data access');
    expect(findings[0].message).toContain('rendering');
  });

  it('a TypeScript method that renders through an interface-typed field is not reported', async () => {
    const code = `interface Renderer { render(input: string): string }

export class Docs {
  private renderer: Renderer;
  private db: { save(row: string): void };

  retain(input: string): void {
    const html = this.renderer.render(input);
    this.db.save(html);
  }
}
`;
    expect(await srpFindings(code, 'docs.ts')).toHaveLength(0);
  });
});
