package server

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bw-mcp/internal/telemetry"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestUninitializedMethodReadsRPCMethodOnly(t *testing.T) {
	body := []byte(`{"error":{"message":"method \"tools/call\" is invalid during session initialization"}}`)
	method, ok := uninitializedMethod(body)
	if !ok || method != "tools/call" {
		t.Fatalf("method = %q, %v", method, ok)
	}
	raw := []byte(`method "tools/list" is invalid during session initialization`)
	method, ok = uninitializedMethod(raw)
	if !ok || method != "tools/list" {
		t.Fatalf("raw method = %q, %v", method, ok)
	}
	unsafe := []byte(`method "tools/call secret-session" is invalid during session initialization`)
	if _, ok := uninitializedMethod(unsafe); ok {
		t.Fatal("unsafe method was accepted")
	}
}

func TestSessionFailureLogsUninitializedCall(t *testing.T) {
	logs, spans := serveSessionFailure(t, nil, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"secret-tool"}}`)
	if !strings.Contains(logs, "mcp: method invalid during initialization (tools/call)") {
		t.Fatalf("log = %q", logs)
	}
	if strings.Contains(logs, "secret-tool") {
		t.Fatalf("log included tool name: %s", logs)
	}
	assertSessionSpan(t, spans, telemetry.SessionUninitialized, "secret-tool")
}

func TestSessionFailureLogsMissingSession(t *testing.T) {
	secret := "secret-session-id"
	logs, spans := serveSessionFailure(t, map[string]string{"Mcp-Session-Id": secret}, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_items"}}`)
	if !strings.Contains(logs, "mcp: session not found") {
		t.Fatalf("log = %q", logs)
	}
	if strings.Contains(logs, secret) || strings.Contains(logs, "list_items") {
		t.Fatalf("log included request content: %s", logs)
	}
	assertSessionSpan(t, spans, telemetry.SessionMissing, secret)
}

func TestSessionFailureIgnoresOrdinaryResponses(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/missing-page":
			http.NotFound(w, r)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"name":"session not found"}`))
		}
	})
	handler := observeSessionFailures(logger, next)

	ok := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	okRec := httptest.NewRecorder()
	handler.ServeHTTP(okRec, ok)
	missing := httptest.NewRequest(http.MethodGet, "/missing-page", nil)
	missingRec := httptest.NewRecorder()
	handler.ServeHTTP(missingRec, missing)
	if logs.Len() != 0 {
		t.Fatalf("log = %q", logs.String())
	}
}

func serveSessionFailure(t *testing.T, headers map[string]string, body string) (string, tracetest.SpanStubs) {
	t.Helper()
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		if err := provider.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown provider: %v", err)
		}
	})

	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	sdkLogger := slog.New(slog.DiscardHandler)
	mcpServer := New(sdkLogger, nil)
	inner := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		return mcpServer
	}, &mcp.StreamableHTTPOptions{Logger: sdkLogger})
	handler := observeSessionFailures(logger, inner)

	req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if logs.Len() == 0 {
		t.Fatalf("no log; status=%d body=%q", rec.Code, rec.Body.String())
	}
	return logs.String(), exporter.GetSpans()
}

func assertSessionSpan(t *testing.T, spans tracetest.SpanStubs, failure telemetry.SessionFailure, secret string) {
	t.Helper()
	if len(spans) != 1 {
		t.Fatalf("spans = %d, want 1", len(spans))
	}
	span := spans[0]
	if span.Name != "mcp.session" {
		t.Fatalf("span name = %q", span.Name)
	}
	if span.Status.Code != codes.Error || span.Status.Description != string(failure) {
		t.Fatalf("span status = %#v", span.Status)
	}
	if len(span.Attributes) != 0 || len(span.Events) != 0 {
		t.Fatalf("span recorded content: attributes=%v events=%v", span.Attributes, span.Events)
	}
	recorded := span.Name + span.Status.Description
	if strings.Contains(recorded, secret) {
		t.Fatalf("span included %q", secret)
	}
}
