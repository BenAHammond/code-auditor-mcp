package security

import (
	"context"
	"os/exec"
)

// pdfText and ocrTool name the code-owned programs this package runs.
const (
	pdfText = "pdftotext"
	ocrTool = "tesseract"
)

// runTool runs a program every caller names with a constant.
func runTool(ctx context.Context, tool string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, tool, args...) // want-not: command-injection-risk
}

// runNamed runs whatever program its one caller passes through from its own caller.
func runNamed(ctx context.Context, tool string) *exec.Cmd {
	return exec.CommandContext(ctx, tool) // want: command-injection-risk
}

// ExtractPages runs both code-owned tools.
func ExtractPages(ctx context.Context, path string) []*exec.Cmd {
	return []*exec.Cmd{runTool(ctx, pdfText, path), runTool(ctx, ocrTool, path, "stdout")}
}

// Launch runs a program its caller chooses.
func Launch(ctx context.Context, program string) *exec.Cmd { return runNamed(ctx, program) }
