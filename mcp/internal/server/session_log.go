package server

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"regexp"

	"bw-mcp/internal/telemetry"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
)

const sessionFailureCapture = 8 << 10

// The SDK logger is discarded because it can carry request bodies. A failed
// exchange is an HTTP error, or a 200 whose body is the uninitialized-call
// JSON-RPC error. The log carries status, a safe RPC method, and the trace id.
var uninitializedCallPattern = regexp.MustCompile(`method \\?"([A-Za-z][A-Za-z0-9_./-]*)\\?" is invalid during session initialization`)

func observeSessionFailures(logger *slog.Logger, next http.Handler) http.Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := otel.GetTextMapPropagator().Extract(r.Context(), propagation.HeaderCarrier(r.Header))
		spy := &sessionSpy{ResponseWriter: w, logger: logger, ctx: ctx}
		next.ServeHTTP(spy, r.WithContext(ctx))
		spy.finish()
	})
}

type sessionSpy struct {
	http.ResponseWriter
	logger *slog.Logger
	ctx    context.Context
	status int
	wrote  bool
	buf    bytes.Buffer
	logged bool
}

func (s *sessionSpy) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func (s *sessionSpy) WriteHeader(code int) {
	if !s.wrote {
		s.status = code
		s.wrote = true
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *sessionSpy) Write(p []byte) (int, error) {
	if !s.wrote {
		s.status = http.StatusOK
		s.wrote = true
	}
	if s.buf.Len() < sessionFailureCapture {
		remain := sessionFailureCapture - s.buf.Len()
		if len(p) > remain {
			s.buf.Write(p[:remain])
		} else {
			s.buf.Write(p)
		}
	}
	return s.ResponseWriter.Write(p)
}

func (s *sessionSpy) finish() {
	if s.logged || !s.wrote {
		return
	}
	method := uninitializedMethod(s.buf.Bytes())
	if s.status < http.StatusBadRequest && method == "" {
		return
	}
	attrs := []any{"status", s.status}
	if traceID := telemetry.RecordCommunicationFailure(s.ctx); traceID != "" {
		attrs = append(attrs, "trace_id", traceID)
	}
	if method != "" {
		attrs = append(attrs, "method", method)
	}
	s.logger.Error("mcp: communication failed", attrs...)
	s.logged = true
}

func uninitializedMethod(body []byte) string {
	match := uninitializedCallPattern.FindSubmatch(body)
	if match == nil {
		return ""
	}
	return string(match[1])
}
