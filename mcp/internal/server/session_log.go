package server

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"bw-mcp/internal/telemetry"
)

const sessionFailureCapture = 8 << 10

// The SDK logger is discarded because it can carry request bodies. These
// failures are recognized from the response instead: a JSON-RPC error for an
// uninitialized call, and the plain 404 body for a missing session.
var uninitializedMethodPattern = regexp.MustCompile(`method \\?"([A-Za-z][A-Za-z0-9_./-]*)\\?" is invalid during session initialization`)

func observeSessionFailures(logger *slog.Logger, next http.Handler) http.Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		spy := &sessionSpy{ResponseWriter: w, logger: logger, ctx: r.Context()}
		next.ServeHTTP(spy, r)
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
	if s.logged {
		return
	}
	body := s.buf.Bytes()
	if s.status == http.StatusNotFound && strings.TrimSpace(string(body)) == "session not found" {
		s.logMissing()
		return
	}
	if method, ok := uninitializedMethod(body); ok {
		s.logger.Error("mcp: method invalid during initialization (" + method + ")")
		telemetry.RecordSessionFailure(s.ctx, telemetry.SessionUninitialized)
		s.logged = true
	}
}

func (s *sessionSpy) logMissing() {
	s.logger.Error("mcp: session not found")
	telemetry.RecordSessionFailure(s.ctx, telemetry.SessionMissing)
	s.logged = true
}

func uninitializedMethod(body []byte) (string, bool) {
	match := uninitializedMethodPattern.FindSubmatch(body)
	if match == nil {
		return "", false
	}
	return string(match[1]), true
}
