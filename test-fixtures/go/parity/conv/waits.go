package conv

import (
	"context"
	"os"
	"os/signal"
	"time"
)

type job struct{ stop chan struct{} }

// cancel stops the job.
func (j *job) cancel() { close(j.stop) }

// Halt stops a job.
func Halt(j *job) { j.cancel() }

// WaitA waits up to a second.
func WaitA(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	<-ctx.Done()
}

// WaitB waits up to two seconds.
func WaitB(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	<-ctx.Done()
}

// WaitC waits up to three seconds.
func WaitC(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	<-ctx.Done()
}

// WaitD waits up to four seconds.
func WaitD(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	<-ctx.Done()
}

// Serve runs until interrupted: its cancel comes from NotifyContext.
func Serve() { // want-not: conventions/usage-pair
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	<-ctx.Done()
}
